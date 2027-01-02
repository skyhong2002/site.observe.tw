import './env.ts';
import { collectionMonth } from './collection.ts';
import { CollectorClocks } from './collector-clocks.ts';
import { advanceRateTrial } from './collector-rate.ts';
import { collectorSchedule } from './collector-schedule.ts';
import { communityEnabled, contributorTrust } from './contributor.ts';
import { configuredNodes } from './contributor-jobs.ts';
import { expirePendingSends, recoverContributorRefusals } from './contributor-recovery.ts';
import { contributorTransport } from './contributor-transport.ts';
import { cruxConfig, runCrux } from './crux.ts';
import { createPool, rows } from './db.ts';
import { advanceCollectorMode, collectorControl, collectorEnabled, collectorGate, collectorIds } from './distributed-collectors.ts';
import { experimentalRequest } from './egress-experiment.ts';
import { fetchPolicy } from './fetch-policy.ts';
import { PANEL_AGENT, PROFILE_AGENT } from './panel-wire.ts';
import { runRadar } from './radar.ts';
import { releaseRevision } from './release.ts';
import { runConfig, runOnce } from './scheduler.ts';
import { browserFetcher } from './tech-browser.ts';
import { runTech, techConfig } from './tech-scan.ts';
import { nextNodeWake, nextPacedRun } from './worker-timing.ts';
import { PANEL_NODE } from './xvfb.ts';

// Similarweb sends are paced only while eligible; long waits keep an hourly database-only heartbeat.
// Homepage scans have their own persisted daily interval. Radar retains its daily schedule.
// CrUX checks BigQuery once a day for a new month (metadata only) and downloads it whole.

const pool = createPool(undefined, { size: 12 });
const contributorNodes = communityEnabled() ? configuredNodes() : [];
if (contributorNodes.some((node) => !contributorTrust()[node])) throw Error('Automatic contributors require explicit contributor trust');
const contributors = contributorTransport(pool, contributorNodes, releaseRevision() ?? 'development', experimentalRequest(pool));
const initial = runConfig();
if (initial.xvfbContributors && !initial.xvfbDir) throw Error('Xvfb contributors require local Xvfb configuration');
if (initial.distributedCollectors && !initial.adaptiveBackoff) throw Error('Distributed collectors require persistent adaptive backoff');
if (
  initial.xvfbDir &&
  (!initial.distributedCollectors || !initial.collectionEnabled || !communityEnabled() || !contributorTrust()[PANEL_NODE])
)
  throw Error('Xvfb requires distributed collection and trusted xvfb-panel observations');
const minute = initial.runMinute;
const radarHour = Number(process.env.SITE_RADAR_HOUR ?? 3);
const cruxHour = cruxConfig().hour;
const taipeiHour = (now: Date) => (now.getUTCHours() + 8) % 24;
let timer: NodeJS.Timeout | undefined;
let running: Promise<unknown> | null = null;
let pacedTimer: NodeJS.Timeout | undefined;
let pacedRunning: Promise<unknown> | null = null;
let pacedGeneration = 0;
let stopping = false;

const nextRun = (now = new Date()) => {
  const at = new Date(now);
  at.setUTCSeconds(0, 0);
  at.setUTCMinutes(minute);
  if (at <= now) at.setUTCHours(at.getUTCHours() + 1);
  return at;
};
const schedule = () => {
  const at = nextRun();
  timer = setTimeout(tick, at.getTime() - Date.now());
};
const log = <T>(job: string, work: Promise<T>) =>
  work
    .then((result) => {
      const sent = Number((result as { sent?: number }).sent ?? 0);
      console.log(
        JSON.stringify({
          at: new Date().toISOString(),
          sourceCommit: releaseRevision(),
          job,
          activity: sent ? 'upstream-fetch' : 'schedule-check',
          destination: !sent
            ? 'local-database'
            : job.startsWith('similarweb')
              ? 'data.similarweb.com'
              : job === 'radar'
                ? 'api.cloudflare.com'
                : job === 'crux'
                  ? 'bigquery.googleapis.com'
                  : 'website-homepages',
          usesSimilarwebQuota: job.startsWith('similarweb') && sent > 0,
          result,
        }),
      );
      return result;
    })
    .catch((error) => console.error(JSON.stringify({ at: new Date().toISOString(), job, error: String(error?.stack ?? error) })));

type NodeResult = { sent: number; ok: number; failed: number; due: number; rechecked?: boolean; idleRetry?: string | null };
const nodeClocks = new CollectorClocks<NodeResult>(
  async (node, recheck) => {
    const work = async (): Promise<NodeResult> => {
      const config = runConfig();
      if (!(await collectorEnabled(pool, node))) return { sent: 0, ok: 0, failed: 0, due: 0 };
      const scoped = { ...config, collectorNode: node, budget: Math.min(1, config.budget) };
      const gate = await collectorGate(pool, scoped);
      if (recheck || gate?.reason === 'awaiting-panel-result') {
        // Process a persisted response even when the contributor has gone offline.
        // Only the next scheduling decision may dispatch another job.
        await recoverContributorRefusals(pool, config);
        return { sent: 0, ok: 0, failed: 0, due: 0, rechecked: true };
      }
      if (gate) return { sent: 0, ok: 0, failed: 0, due: 0 };
      if (node !== 'local') {
        const [heartbeat] = await pool.query(
          'SELECT source_version FROM contributor_nodes WHERE source_node=? AND last_seen_at>DATE_SUB(UTC_TIMESTAMP(),INTERVAL 60 SECOND)',
          [node],
        );
        const version = (heartbeat as { source_version: string }[])[0]?.source_version;
        if (
          !version ||
          version.startsWith(PANEL_AGENT) !== config.xvfbContributors ||
          (config.xvfbContributors && config.xvfbProfileCount && !version.startsWith(PROFILE_AGENT))
        )
          return { sent: 0, ok: 0, failed: 0, due: 0 };
      }
      const transport = contributorTransport(pool, node === 'local' ? [] : [node], releaseRevision() ?? 'development', fetch, node);
      const r = await runOnce(pool, { config: scoped, request: transport.request, save: transport.save });
      return {
        sent: 'sent' in r ? (r.sent ?? 0) : 0,
        ok: 'ok' in r ? (r.ok ?? 0) : 0,
        failed: 'failed' in r ? (r.failed ?? 0) : 0,
        due: 'due' in r ? (r.due ?? 0) : 0,
        idleRetry: 'idleRetry' in r ? r.idleRetry : undefined,
      };
    };
    return (await log('similarweb:' + node, work())) ?? { sent: 0, ok: 0, failed: 0, due: 0 };
  },
  async (node, result) => {
    await advanceRateTrial(pool, runConfig(), collectorIds());
    await scheduleNode(node, result?.due === 0 && !result.rechecked, result?.idleRetry);
  },
);

const idlePanels = new Set<string>();
const scheduleNode = async (node: string, idle = false, retry?: string | null) => {
  if (stopping) return;
  const config = { ...runConfig(), collectorNode: node };
  const now = new Date();
  const [policy, gate, enabled, control] = await Promise.all([
    fetchPolicy(pool, config, now),
    collectorGate(pool, config, now),
    collectorEnabled(pool, node),
    collectorControl(pool),
  ]);
  const schedule = collectorSchedule(policy, gate, enabled, control.expires_at, now, !!control.continuous_at);
  if (idle && retry !== undefined && schedule.restartAt) idlePanels.add(node);
  else idlePanels.delete(node);
  const next = nextNodeWake(config, now, nextRun(now), schedule.restartAt, idle, retry);
  nodeClocks.schedule(node, schedule.recheckAt ? new Date(schedule.recheckAt) : next, !!schedule.recheckAt);
};

const schedulePaced = async (idle = false) => {
  const generation = ++pacedGeneration;
  clearTimeout(pacedTimer);
  if (stopping || (idle && !runConfig().distributedCollectors)) return;
  try {
    const config = runConfig();
    if (!config.minIntervalSeconds) return;
    let next: Date | null;
    if (config.distributedCollectors) {
      if (config.rateTrial) {
        const activeNodes = [];
        for (const node of collectorIds()) if (await collectorEnabled(pool, node)) activeNodes.push(node);
        // Starting/evaluating a trial is database-only; the normal pacing timer still owns requests.
        await advanceRateTrial(pool, config, activeNodes);
      }
      if ((await collectorControl(pool)).mode === 'distributed') {
        if (!idle) await Promise.all(collectorIds().map((node) => scheduleNode(node)));
        return;
      } else next = nextPacedRun(config, await fetchPolicy(pool, config));
    } else next = nextPacedRun(config, await fetchPolicy(pool, config));
    if (!next || stopping || generation !== pacedGeneration) return;
    pacedTimer = setTimeout(
      async () => {
        pacedRunning = similarwebRun();
        await pacedRunning;
        pacedRunning = null;
      },
      Math.max(1, next.getTime() - Date.now()),
    );
  } catch (error) {
    console.error(JSON.stringify({ job: 'similarweb-schedule', error: String(error) }));
  }
};
const similarwebRun = async () => {
  const result = await log(
    'similarweb',
    recoverContributorRefusals(pool, runConfig()).then(async () => {
      const config = runConfig();
      if (!config.distributedCollectors) return runOnce(pool, { config, request: contributors.request, save: contributors.save });
      await expirePendingSends(pool);
      const control = await advanceCollectorMode(pool, config);
      if (control.mode === 'legacy-drain')
        return runOnce(pool, { config: { ...config, legacyDrain: true }, request: contributors.request, save: contributors.save });
      const activeNodes = [];
      for (const node of collectorIds()) if (await collectorEnabled(pool, node)) activeNodes.push(node);
      await advanceRateTrial(pool, config, activeNodes);
      const results = await Promise.allSettled(collectorIds().map((node) => nodeClocks.run(node)));
      let sent = 0,
        ok = 0,
        failed = 0,
        due = 0;
      for (const result of results) {
        if (result.status === 'rejected') {
          console.error(JSON.stringify({ job: 'distributed-node', error: String(result.reason) }));
          failed++;
          continue;
        }
        const r = result.value;
        if ('sent' in r) sent += r.sent ?? 0;
        if ('ok' in r) ok += r.ok ?? 0;
        if ('failed' in r) failed += r.failed ?? 0;
        if ('due' in r) due += r.due ?? 0;
      }
      if (!sent)
        await pool.query('INSERT INTO runs(started_at,finished_at,budget,note) VALUES(UTC_TIMESTAMP(),UTC_TIMESTAMP(),?,?)', [
          config.budget,
          'distributed-v2 schedule check',
        ]);
      return { sent, ok, failed, due: due || (sent ? 1 : 0) };
    }),
  );
  await schedulePaced(!!result && 'due' in result && result.due === 0);
};
/** Homepages for /tech/; only network errors/timeouts may get a browser retry; WAF/429 stop immediately. */
const techRun = async () => {
  const browser = browserFetcher();
  try {
    return await runTech(pool, { stopping: () => stopping, fallback: browser.fetchPage });
  } finally {
    await browser.close();
  }
};
async function tick() {
  const hour = taipeiHour(new Date());
  running = similarwebRun()
    .then(() => (hour === radarHour ? log('radar', runRadar(pool)) : undefined))
    .then(() => (hour === cruxHour && !stopping ? log('crux', runCrux(pool, { stopping: () => stopping })) : undefined))
    .then(() => (stopping ? undefined : log('website-technology', techRun())))
    .finally(() => {
      running = null;
    });
  await running;
  schedule();
}

// A new watch need not wait an hour. Only the allocator may reserve it.
let checkingWatches: Promise<void> | undefined;
const watchTimer = setInterval(() => {
  if (stopping || !idlePanels.size || checkingWatches) return;
  checkingWatches = (async () => {
    const [fresh] = await rows(
      pool,
      `SELECT 1 FROM watches w WHERE w.kind='watch' AND NOT EXISTS
      (SELECT 1 FROM collection_domains d WHERE d.month=? AND d.domain=w.domain) LIMIT 1`,
      [collectionMonth(initial)],
    );
    if (fresh && !stopping) await Promise.all([...idlePanels].map((node) => scheduleNode(node)));
  })()
    .catch(() => console.error('Unable to check new panel watches'))
    .finally(() => {
      checkingWatches = undefined;
    });
}, 60_000);

const stop = async () => {
  clearInterval(watchTimer);
  stopping = true;
  clearTimeout(timer);
  clearTimeout(pacedTimer);
  pacedGeneration++;
  await nodeClocks.stop();
  await running;
  await pacedRunning;
  await checkingWatches;
  await pool.end();
  process.exit(0);
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
console.log(
  JSON.stringify({
    worker: 'site-observe',
    contributorTransport: initial.xvfbContributors ? 'xvfb' : 'fetch',
    localTransport: initial.xvfbDir ? 'xvfb' : 'fetch',
    budget: initial.budget,
    techBudget: techConfig().budget,
    next: nextRun().toISOString(),
  }),
);
schedule();
schedulePaced();
