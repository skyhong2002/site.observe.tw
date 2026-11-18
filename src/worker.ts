import { advanceRateTrial } from './collector-rate.ts';
import { communityEnabled, contributorTrust } from './contributor.ts';
import { configuredNodes } from './contributor-jobs.ts';
import { recoverContributorRefusals } from './contributor-recovery.ts';
import { contributorTransport } from './contributor-transport.ts';
import { cruxConfig, runCrux } from './crux.ts';
import { createPool } from './db.ts';
import { advanceCollectorMode, collectorEnabled, collectorGate, collectorIds, distributedStatus } from './distributed-collectors.ts';
import { experimentalRequest } from './egress-experiment.ts';
import { fetchPolicy } from './fetch-policy.ts';
import { runRadar } from './radar.ts';
import { releaseRevision } from './release.ts';
import { runConfig, runOnce } from './scheduler.ts';
import { browserFetcher } from './tech-browser.ts';
import { runTech, techConfig } from './tech-scan.ts';
import { nextPacedRun } from './worker-timing.ts';

// Similarweb sends are paced only while eligible; long waits keep an hourly database-only heartbeat.
// Homepage scans have their own persisted daily interval. Radar retains its daily schedule.
// CrUX checks BigQuery once a day for a new month (metadata only) and downloads it whole.

const pool = createPool(undefined, { size: 12 });
const contributorNodes = communityEnabled() ? configuredNodes() : [];
if (contributorNodes.some((node) => !contributorTrust()[node])) throw Error('Automatic contributors require explicit contributor trust');
const contributors = contributorTransport(pool, contributorNodes, releaseRevision() ?? 'development', experimentalRequest(pool));
if (runConfig().distributedCollectors && !runConfig().adaptiveBackoff)
  throw Error('Distributed collectors require persistent adaptive backoff');
const minute = runConfig().runMinute;
const radarHour = Number(process.env.TRAFFIC_RADAR_HOUR ?? 3);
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
            : job === 'similarweb'
              ? 'data.similarweb.com'
              : job === 'radar'
                ? 'api.cloudflare.com'
                : job === 'crux'
                  ? 'bigquery.googleapis.com'
                  : 'website-homepages',
          usesSimilarwebQuota: job === 'similarweb' && sent > 0,
          result,
        }),
      );
      return result;
    })
    .catch((error) => console.error(JSON.stringify({ at: new Date().toISOString(), job, error: String(error?.stack ?? error) })));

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
      const status = await distributedStatus(pool, config);
      if (status?.mode === 'distributed') {
        const times = status.policies
          .filter((p) => p.enabled && (!p.gate || p.gate.resumeAt))
          .flatMap((p) => {
            if (p.gate?.resumeAt) return [Date.parse(p.gate.resumeAt)];
            if ((idle && !p.policy.reason) || (p.policy.reason && !p.policy.resumeAt)) return [];
            return [Math.max(Date.now() + 1000, p.policy.resumeAt ? Date.parse(p.policy.resumeAt) : Date.now() + 1000)];
          });
        next = times.length ? new Date(Math.max(Date.now() + 1000, Math.min(...times))) : null;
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
      // A crashed pending send remains charged and its domain waits a day, never instant fallback.
      await pool.query(
        `UPDATE collector_claims c JOIN sends s ON c.send_id=s.id SET c.until_at=GREATEST(c.until_at,DATE_ADD(s.at,INTERVAL 1 DAY)) WHERE s.outcome='pending' AND s.at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL 15 MINUTE)`,
      );
      await pool.query(`UPDATE sends SET outcome='error' WHERE outcome='pending' AND at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL 15 MINUTE)`);
      const control = await advanceCollectorMode(pool, config);
      if (control.mode === 'legacy-drain')
        return runOnce(pool, { config: { ...config, legacyDrain: true }, request: contributors.request, save: contributors.save });
      const activeNodes = [];
      for (const node of collectorIds()) if (await collectorEnabled(pool, node)) activeNodes.push(node);
      await advanceRateTrial(pool, config, activeNodes);
      const results = await Promise.allSettled(
        collectorIds().map(async (node) => {
          if (!(await collectorEnabled(pool, node))) return { sent: 0, ok: 0, failed: 0, due: 0 };
          if (node !== 'local') {
            const [heartbeat] = await pool.query(
              'SELECT source_node FROM contributor_nodes WHERE source_node=? AND last_seen_at>DATE_SUB(UTC_TIMESTAMP(),INTERVAL 60 SECOND)',
              [node],
            );
            if (!(heartbeat as unknown[]).length) return { sent: 0, ok: 0, failed: 0, due: 0 };
          }
          const scoped = { ...config, collectorNode: node, budget: Math.min(1, config.budget) };
          if (await collectorGate(pool, scoped)) return { sent: 0, ok: 0, failed: 0, due: 0 };
          const transport = contributorTransport(pool, node === 'local' ? [] : [node], releaseRevision() ?? 'development', fetch, node);
          return runOnce(pool, { config: scoped, request: transport.request, save: transport.save });
        }),
      );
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

const stop = async () => {
  stopping = true;
  clearTimeout(timer);
  clearTimeout(pacedTimer);
  pacedGeneration++;
  await running;
  await pacedRunning;
  await pool.end();
  process.exit(0);
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
console.log(
  JSON.stringify({ worker: 'traffic-observe', budget: runConfig().budget, techBudget: techConfig().budget, next: nextRun().toISOString() }),
);
schedule();
schedulePaced();
