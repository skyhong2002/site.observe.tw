import {
  type CollectionEntry,
  collectionCycle,
  collectionMonth,
  collectionMonths,
  coverageFields,
  DEFAULT_SIMILARWEB_RELEASE_DAY,
  loadCollection,
  recordCollectionAttempt,
  syncCollections,
  validCollectionMonth,
} from './collection.ts';
import { type Pool, rows } from './db.ts';
import { collectorEnabled, collectorGate, collectorPermit, recordCollectorRefusal, reserveDomain } from './distributed-collectors.ts';
import { fetchPolicy, policyNote, usesPanel } from './fetch-policy.ts';
import { shiftMonth } from './metrics.ts';
import { PANEL_JOB, PROFILE_IDS } from './panel-wire.ts';
import { finishRecovery, refuseProvider, reserveRecovery } from './provider-backoff.ts';
import { statusOutcome } from './request-diagnostics.ts';
import { fetchSummary, isRefusal, parseDomainTraffic, requestSimilarweb, responseMetadata, TrafficFetchError } from './similarweb.ts';
import { saveTraffic } from './store.ts';
import { collectPanel, PANEL_NODE, PANEL_VERSION, readPanel, remotePanel } from './xvfb.ts';

// The one place that sends requests to data.similarweb.com. This machine has
// one IP. Every run shares an optional weekly budget, sends requests 3 s apart,
// and stops at the first 401/403/429. While last month's profile is unavailable,
// probe at most once per day instead of spending the week's allowance hourly.
// Never-attempted domains still get their first fetch, even if only older months are available.

const DAY = 86_400_000;
/** A domain being fetched is held this long, so two runs never send it twice. */
const CLAIM = 15 * 60_000;
/** Failures before a domain only gets retried next month. */
const MAX_FAILURES = 3;
/** A domain that is missing last month's profile is retried this often until it appears. */
const CATCH_UP = 3 * DAY;
/** Domains missing last month sent per run however rarely recent responses have had it, to look for it. */
const PROBES = 1;
/** How far back responses count towards how often the target month is out. */
const SHARE_WINDOW = DAY;
/** A one-off lookup is answered by any response this recent, even one fetched before it was asked. */
export const LOOKUP_FRESH_DAYS = 30;

export function runConfig(env: Record<string, string | undefined> = process.env) {
  const num = (name: string, fallback: number) => {
    const value = Number(env[name]);
    return env[name] !== undefined && env[name] !== '' && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
  };
  const xvfbProfileCount = num('SITE_XVFB_PROFILE_COUNT', 0);
  if (xvfbProfileCount && (env.SITE_XVFB_PAIRED !== '1' || xvfbProfileCount < 2 || xvfbProfileCount > PROFILE_IDS.length))
    throw Error('Invalid paired Xvfb profile count');
  const target = env.SITE_TARGET_MONTH;
  if (target && target !== 'auto' && !validCollectionMonth(target)) throw Error('Invalid SITE_TARGET_MONTH');
  const similarwebReleaseDay = Number(env.SITE_SIMILARWEB_RELEASE_DAY || DEFAULT_SIMILARWEB_RELEASE_DAY);
  if (!Number.isInteger(similarwebReleaseDay) || similarwebReleaseDay < 1 || similarwebReleaseDay > 28) {
    throw Error('SITE_SIMILARWEB_RELEASE_DAY must be an integer from 1 to 28');
  }
  return {
    xvfbProfileCount,
    xvfbContributors: env.SITE_XVFB_CONTRIBUTORS === '1',
    xvfbDir: env.SITE_XVFB_DIR?.trim() || null,
    distributedCollectors: env.SITE_DISTRIBUTED_COLLECTORS === '1',
    rateTrial: /^[a-zA-Z0-9_-]{1,64}$/.test(env.SITE_COLLECTOR_RATE_TRIAL ?? '') ? env.SITE_COLLECTOR_RATE_TRIAL! : null,
    collectorNode: undefined as string | undefined,
    legacyDrain: false,
    /** Requests one run may send; 0 sends none. */
    budget: num('SITE_RUN_BUDGET', 0),
    /** Optional local cap; auto uses response-driven backoff, 0 disables requests. */
    weeklyBudget: env.SITE_WEEKLY_BUDGET === 'auto' ? null : num('SITE_WEEKLY_BUDGET', 15),
    collectionEnabled: env.SITE_COLLECTION_ENABLED === '1',
    queueOptimization: env.SITE_QUEUE_OPTIMIZATION === '1',
    queueCanary: /^[a-zA-Z0-9_-]{1,64}$/.test(env.SITE_QUEUE_CANARY ?? '') ? env.SITE_QUEUE_CANARY! : 'default',
    queueCanaryHours: Math.min(24, Math.max(1, num('SITE_QUEUE_CANARY_HOURS', 24))),
    collectionRefreshHours: Math.max(24, num('SITE_COLLECTION_REFRESH_HOURS', 720)),
    targetMonth: target && target !== 'auto' ? target : null,
    similarwebReleaseDay,
    coreDomains: num('SITE_CORE_DOMAINS', 100),
    collectionMaxAttempts: Math.max(1, num('SITE_COLLECTION_MAX_ATTEMPTS', 3)),
    collectionRetryHours: Math.max(1, num('SITE_COLLECTION_RETRY_HOURS', 72)),
    hourlyBudget: num('SITE_HOURLY_BUDGET', 15),
    minIntervalSeconds: num('SITE_MIN_INTERVAL_SECONDS', 0),
    /** Before last month's profile appears, allow at most one request per interval. */
    probeIntervalHours: Math.max(1, num('SITE_PROBE_INTERVAL_HOURS', 24)),
    /** A 429 without Retry-After does not establish when the server will reset. */
    quotaCooldownHours: Math.max(1, num('SITE_QUOTA_COOLDOWN_HOURS', 168)),
    adaptiveBackoff: env.SITE_ADAPTIVE_BACKOFF === '1',
    backoffBaseHours: Math.max(1, num('SITE_BACKOFF_BASE_HOURS', 2)),
    backoffMaxHours: Math.max(1, num('SITE_BACKOFF_BASE_HOURS', 2), num('SITE_BACKOFF_MAX_HOURS', 24)),
    recoveryIntervalMinutes: Math.max(1, num('SITE_RECOVERY_INTERVAL_MINUTES', 15)),
    recoverySuccesses: Math.max(1, num('SITE_RECOVERY_SUCCESSES', 3)),
    recoveryDailyBudget: Math.max(1, num('SITE_RECOVERY_DAILY_BUDGET', 3)),
    /** After a refusal nothing is sent for this long (tag's limit lifted after ~11 minutes). */
    cooldownMinutes: num('SITE_REFUSAL_COOLDOWN_MINUTES', 50),
    /** Requesters in priority order; earlier ones are fetched first. Editors' hand-added domains (manual) come last. */
    priority: (env.SITE_PRIORITY || 'tag,blog,sheet,manual').split(',').map((s) => s.trim()),
    /** One-off lookups a requester may submit per Taipei day. */
    submitPerDay: num('SITE_SUBMIT_PER_DAY', 200),
    /** The worker runs once an hour at this minute (:35 is where tag's job ran). */
    runMinute: num('SITE_RUN_MINUTE', 35) % 60,
  };
}
export type RunConfig = ReturnType<typeof runConfig>;

export interface Candidate {
  domain: string;
  /** Index of the highest-priority requester watching it. */
  tier: number;
  /** On a standing list (refreshed every month), not only one-off lookups. */
  watched: boolean;
  /** Oldest one-off lookup not answered since it was submitted. */
  pendingSince: number | null;
  lastAttempt: number;
  lastSuccess: number;
  nextAttempt: number;
  latestProfile: string | null;
  collection?: CollectionEntry;
}

/** The 1st of `now`'s month (UTC), plus `months`. */
export const monthStart = (now: Date, months = 0) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + months, 1));

/**
 * What is due, in fetch order. Due: an unanswered one-off lookup; a watched
 * domain not fetched successfully since the current collection cycle began; or a watched
 * domain still missing the target month's profile (Similarweb only ever returns the
 * latest month's channels and countries, so a month not caught is lost), tried
 * every three days. Domains in backoff (next_attempt_at) wait. Order: never-tried
 * domains first, then watched domains still missing last month (that month is
 * lost once the next one is out), then the rest; each group by
 * requester priority, then the oldest success. Only `catchUp` of the domains
 * missing last month are kept (catchUpQuota): before Similarweb has it for a
 * site, fetching it again only gets the month before.
 */
export function dueQueue(candidates: Candidate[], now = new Date(), catchUp = Infinity, releaseDay = DEFAULT_SIMILARWEB_RELEASE_DAY) {
  const t = now.getTime();
  const { month: last, startsAt } = collectionCycle(now, releaseDay);
  const reason = (c: Candidate): DueReason | null => {
    if (c.collection) return c.collection.automatic ? 'collection' : null;
    if (c.nextAttempt > t) return null;
    if (c.pendingSince !== null) return 'lookup';
    if (!c.watched) return null;
    if (c.lastSuccess < startsAt.getTime()) return c.lastSuccess ? 'refresh' : 'new';
    return (c.latestProfile ?? '') < last && t - c.lastAttempt >= CATCH_UP ? 'catch-up' : null;
  };
  const group = (c: Candidate) => (!c.lastAttempt ? 0 : c.watched && (c.latestProfile ?? '') < last ? 1 : 2);
  let left = catchUp;
  return candidates
    .map((c) => ({ ...c, reason: reason(c) }))
    .filter((c): c is Candidate & { reason: DueReason } => c.reason !== null)
    .sort((a, b) =>
      a.collection && b.collection
        ? 0
        : a.collection
          ? -1
          : b.collection
            ? 1
            : group(a) - group(b) ||
              a.tier - b.tier ||
              Number(a.lastSuccess > 0) - Number(b.lastSuccess > 0) ||
              a.lastSuccess - b.lastSuccess,
    )
    .filter((c) => c.collection || group(c) !== 1 || left-- > 0);
}
/** Why a domain is due: never fetched, not yet fetched this cycle, missing the target profile, a lookup, or collection work. */
export type DueReason = 'new' | 'refresh' | 'catch-up' | 'lookup' | 'collection';

export const dueDomains = (candidates: Candidate[], now = new Date(), catchUp = Infinity, releaseDay = DEFAULT_SIMILARWEB_RELEASE_DAY) =>
  dueQueue(candidates, now, catchUp, releaseDay).map((c) => c.domain);

/**
 * Of the domains answered with visits in the past day since the cycle began, how many came with the target month's profile.
 * Similarweb may not put out a month for every site at once, so this is a share, not a yes or no.
 */
export async function lastMonthShare(pool: Pool, now = new Date(), releaseDay = DEFAULT_SIMILARWEB_RELEASE_DAY) {
  const { month, startsAt } = collectionCycle(now, releaseDay);
  const since = Math.max(now.getTime() - SHARE_WINDOW, startsAt.getTime());
  const [r] = await rows<{ sampled: number; found: number | null }>(
    pool,
    `SELECT COUNT(*) AS sampled,
       SUM(EXISTS (SELECT 1 FROM traffic_profiles p WHERE p.domain = f.domain AND p.month = ?)) AS found
     FROM fetch_state f WHERE f.last_success_at >= ? AND f.last_success_at = f.last_response_at`,
    [month, new Date(since)],
  );
  return { month, sampled: Number(r?.sampled ?? 0), found: Number(r?.found ?? 0) };
}
export type MonthShare = Awaited<ReturnType<typeof lastMonthShare>>;

/** Domains missing last month a run may send: the budget times the share of recent answers that had it, at least PROBES. */
export const catchUpQuota = (share: MonthShare, budget: number) =>
  Math.max(PROBES, share.sampled ? Math.round((budget * share.found) / share.sampled) : 0);

const time = (d: Date | null) => d?.getTime() ?? 0;

export async function loadCandidates(pool: Pool, config: RunConfig, now = new Date()): Promise<Candidate[]> {
  const list = await rows<{
    domain: string;
    requester: string;
    kind: string;
    requested_at: Date;
    last_attempt_at: Date | null;
    last_response_at: Date | null;
    last_success_at: Date | null;
    next_attempt_at: Date | null;
    latest: string | null;
  }>(
    pool,
    `SELECT w.domain, w.requester, w.kind, w.requested_at,
       s.last_attempt_at, s.last_response_at, s.last_success_at, s.next_attempt_at,
       (SELECT MAX(month) FROM traffic_profiles p WHERE p.domain = w.domain) AS latest
     FROM watches w LEFT JOIN fetch_state s ON s.domain = w.domain`,
  );
  const out = new Map<string, Candidate>();
  for (const r of list) {
    const tier = config.priority.includes(r.requester) ? config.priority.indexOf(r.requester) : config.priority.length;
    const c = out.get(r.domain) ?? {
      domain: r.domain,
      tier,
      watched: false,
      pendingSince: null,
      lastAttempt: time(r.last_attempt_at),
      lastSuccess: time(r.last_success_at),
      nextAttempt: time(r.next_attempt_at),
      latestProfile: r.latest,
    };
    c.tier = Math.min(c.tier, tier);
    if (r.kind === 'watch') c.watched = true;
    if (r.kind !== 'watch' && time(r.last_response_at) < r.requested_at.getTime() - LOOKUP_FRESH_DAYS * DAY)
      c.pendingSince = Math.min(c.pendingSince ?? Infinity, r.requested_at.getTime());
    out.set(r.domain, c);
  }
  if (!config.collectionEnabled) return [...out.values()];
  const collection = await loadCollection(pool, config, collectionMonth(config, now), now);
  const enriched: Candidate[] = [];
  // Preserve the collection's importance/first-pass/retry allocation order.
  for (const entry of [...collection.queue, ...collection.entries.filter((e) => !e.automatic)]) {
    const candidate = out.get(entry.domain) ?? {
      domain: entry.domain,
      tier: config.priority.length,
      watched: true,
      pendingSince: null,
      lastAttempt: 0,
      lastSuccess: 0,
      nextAttempt: 0,
      latestProfile: null,
    };
    enriched.push({ ...candidate, collection: entry });
    out.delete(entry.domain);
  }
  // The live response can still fill older visits. Older missing profiles stay
  // visible for manual entry once the provider has advanced to another month.
  const oldest = shiftMonth(collectionCycle(now, config.similarwebReleaseDay).month, -2);
  const months = (await collectionMonths(pool, config, now)).filter((m) => m < collection.month && m >= oldest);
  for (const month of months) {
    const older = await loadCollection(pool, config, month, now);
    for (const entry of older.queue) {
      const index = enriched.findIndex((c) => c.domain === entry.domain);
      if (index >= 0 && !enriched[index].collection?.automatic) {
        enriched[index] = { ...enriched[index], collection: entry };
      } else if (index < 0) {
        enriched.push({
          domain: entry.domain,
          tier: config.priority.length,
          watched: true,
          pendingSince: null,
          lastAttempt: 0,
          lastSuccess: 0,
          nextAttempt: 0,
          latestProfile: null,
          collection: entry,
        });
      }
    }
  }
  return [...enriched, ...out.values()];
}

/** Runs refused in a row, without an answer, before the queue's times stop being a forecast. */
const STALLED_RUNS = 3;

/**
 * When Similarweb started refusing every run, if the last STALLED_RUNS runs that
 * sent anything were all refused before a single answer; null while fetching works.
 */
export async function refusedSince(pool: Pool) {
  const recent = await rows<{ refused: number; ok: number }>(
    pool,
    `SELECT refused, ok FROM runs WHERE sent > 0 ORDER BY id DESC LIMIT ${STALLED_RUNS}`,
  );
  if (recent.length < STALLED_RUNS || recent.some((r) => !r.refused || r.ok)) return null;
  const [r] = await rows<{ at: Date | null }>(
    pool,
    'SELECT MIN(started_at) AS at FROM runs WHERE sent > 0 AND id > COALESCE((SELECT MAX(id) FROM runs WHERE ok > 0), 0)',
  );
  return r?.at ?? null;
}

/** The worker runs hourly; a gap this long means it stopped. */
const WORKER_SILENT = 3 * 3_600_000;

/**
 * What is wrong with fetching, for /readyz and status.skyhong.tw: the worker
 * has not run for WORKER_SILENT, or the last STALLED_RUNS runs that sent
 * anything got no answer (refused or failed). Empty when fine or turned off.
 */
export async function fetchProblems(pool: Pool, config: RunConfig, now = new Date()) {
  if (config.budget <= 0 || config.weeklyBudget === 0 || config.hourlyBudget === 0) return [];
  const problems: string[] = [];
  const [last] = await rows<{ at: Date | null }>(pool, 'SELECT MAX(started_at) AS at FROM runs');
  if (!last?.at || now.getTime() - last.at.getTime() > WORKER_SILENT)
    problems.push(`worker has not run since ${last?.at?.toISOString() ?? 'ever'}`);
  const recent = await rows<{ id: number; started_at: Date; ok: number; panel: number; note: string | null }>(
    pool,
    `SELECT id,started_at,ok,(sent=1 AND finished_at IS NOT NULL AND refused=0) AS panel,note
       FROM runs WHERE sent>0 ORDER BY id DESC LIMIT ${STALLED_RUNS}`,
  );
  if (recent.length === STALLED_RUNS && recent.every((r) => !r.ok)) {
    // Match the exact run even after a late reply. Bound the indexed time range
    // before inspecting JSON and never credit a historical cache repair.
    const candidates = recent.filter((r) => r.panel);
    const [answer] = candidates.length
      ? await rows(
          pool,
          `SELECT id FROM sends WHERE at>=? AND JSON_VALUE(response_meta,'$.panelRunId') IN (?)
             AND http_status=200 AND JSON_VALUE(response_meta,'$.panelCacheHttpStatus') IS NULL
             AND ${statusOutcome}='no-estimate' LIMIT 1`,
          [new Date(Math.min(...candidates.map((r) => r.started_at.getTime()))), candidates.map((r) => r.id)],
        )
      : [];
    if (!answer) problems.push(`last ${STALLED_RUNS} Similarweb runs got no answer (${recent[0].note ?? 'failed'})`);
  }
  return problems;
}

export { coolingDown } from './fetch-policy.ts';

const upsertState = (pool: Pool, domain: string, set: Record<string, unknown>) => {
  const cols = Object.keys(set);
  return pool.query(
    `INSERT INTO fetch_state (domain, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})
     ON DUPLICATE KEY UPDATE ${cols.map((c) => `${c} = VALUES(${c})`).join(', ')}`,
    [domain, ...cols.map((c) => set[c])],
  );
};

/**
 * One run. Holds a MySQL named lock so a manual run and the worker never send
 * at the same time. Returns what it did; a refusal is not an error.
 */
export async function runOnce(
  pool: Pool,
  {
    config = runConfig(),
    request = fetch,
    now = () => new Date(),
    pauseMs = 3000,
    deadlineMs = 5 * 60_000,
    delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    only,
    save = saveTraffic,
    panelReader = readPanel,
  }: {
    config?: RunConfig;
    request?: typeof fetch;
    now?: () => Date;
    pauseMs?: number;
    deadlineMs?: number;
    delay?: (ms: number) => Promise<void>;
    /** Fetch just these domains, still within every shared limit and cooldown. */
    only?: string[];
    /** Alternate persistence for provenance-bearing contributor observations. */
    save?: typeof saveTraffic;
    panelReader?: typeof readPanel;
  } = {},
) {
  if (config.distributedCollectors && !config.collectorNode && !config.legacyDrain)
    return { skipped: 'distributed scheduler owns dispatch' };
  if (config.budget <= 0) return { skipped: 'budget is 0' };
  const panelDir = usesPanel(config) ? config.xvfbDir : null;
  if (config.xvfbDir && !config.collectorNode) return { skipped: 'Xvfb requires distributed local dispatch' };
  const conn = await pool.getConnection();
  const lockName = config.collectorNode ? `traffic-node:${config.collectorNode}` : 'traffic-similarweb';
  let allocator = false;
  let allocationTransaction = false;
  try {
    const [[lock]] = (await conn.query('SELECT GET_LOCK(?, 0) AS got', [lockName])) as unknown as [[{ got: number }]];
    if (lock.got !== 1) return { skipped: 'another run holds the lock' };
    const started = now();
    if (config.collectionEnabled) await syncCollections(pool, config, started);
    const activeMonth = collectionMonth(config, started);
    // Re-read under the allocator lock so different nodes cannot repeat a saved panel.
    const eligible = async (db: Pool, list: Candidate[]) => {
      if (!config.collectorNode) return list;
      const recentPanels = new Set(
        (
          await rows<{ domain: string; target_month: string }>(
            db,
            // An old four-field success may need one upgrade. Cache backfills
            // add richer observations, and new successes record panelFields
            // even when the provider has no shares. Historical repairs annotate
            // the charged error without rewriting the original outcome.
            // Share confirmed no-data waits across nodes, not browser failures.
            `SELECT s.domain,s.target_month FROM sends s WHERE JSON_VALUE(s.response_meta,'$.httpClient')='xvfb'
             AND ((s.at>? AND (s.outcome='no-data' OR (s.outcome='error' AND JSON_VALUE(s.response_meta,'$.panelNoEstimate')=1)))
               OR (s.target_month=? AND (
               JSON_VALUE(s.response_meta,'$.panelBackfilled')=1 OR (s.outcome='ok' AND (JSON_VALUE(s.response_meta,'$.panelFields') IS NOT NULL OR NOT EXISTS (
               SELECT 1 FROM contributor_observations o
               WHERE o.domain=s.domain AND o.target_month=s.target_month AND o.source_node='xvfb-panel'
               GROUP BY o.domain, o.target_month HAVING MAX(JSON_LENGTH(o.fields))=4
             ))) OR (s.node_id=? AND s.outcome IN ('error','pending') AND s.at>?))))`,
            [
              new Date(started.getTime() - config.collectionRetryHours * 3600000),
              panelDir ? activeMonth : null,
              config.collectorNode,
              new Date(started.getTime() - DAY),
            ],
          )
        ).map((r) => r.target_month + ':' + r.domain),
      );
      list = list.filter((c) => !recentPanels.has((c.collection?.month ?? activeMonth) + ':' + c.domain));
      if (!panelDir) return list;
      return list.filter(
        (c) =>
          c.watched &&
          (config.collectorNode === 'local' || c.domain.length + PANEL_JOB.length <= 253) &&
          c.collection?.month === activeMonth &&
          c.collection.sources.length > 0 &&
          c.collection.missing.length > 0,
      );
    };
    let candidates = await eligible(pool, await loadCandidates(pool, config, started));
    const initial = new Set(candidates.filter((c) => !c.lastAttempt && c.nextAttempt <= started.getTime()).map((c) => c.domain));
    if (only?.length) {
      const attempted = new Set(
        (
          await rows<{ domain: string }>(pool, 'SELECT domain FROM fetch_state WHERE domain IN (?) AND last_attempt_at IS NOT NULL', [only])
        ).map((r) => r.domain),
      );
      for (const domain of only) if (!attempted.has(domain)) initial.add(domain);
    }
    const due = only
      ? [...new Set(only)].filter(
          (domain) =>
            !config.collectionEnabled ||
            !candidates.find((c) => c.domain === domain)?.collection ||
            candidates.find((c) => c.domain === domain)?.collection?.automatic,
        )
      : dueDomains(
          candidates,
          started,
          catchUpQuota(await lastMonthShare(pool, started, config.similarwebReleaseDay), config.budget),
          config.similarwebReleaseDay,
        );
    const gate = config.collectorNode ? await collectorGate(pool, config, started) : null;
    if (gate) return { skipped: gate.reason };
    const firstFetches = due.filter((domain) => initial.has(domain));
    const policy = await fetchPolicy(pool, config, started, firstFetches.length);
    const skipped = policyNote(policy);
    if (skipped) {
      // Even an intentional wait is a worker heartbeat for /readyz.
      await pool.query('INSERT INTO runs (started_at, finished_at, budget, note) VALUES (?, ?, ?, ?)', [
        started,
        now(),
        config.budget,
        skipped,
      ]);
      return { skipped };
    }
    // A first fetch also checks for the latest month; do not spend another probe
    // on a known domain while this batch can fill missing history instead.
    const batch = (!config.collectionEnabled && policy.waitingForMonth && firstFetches.length ? firstFetches : due).slice(
      0,
      policy.maxPerRun,
    );
    const targetMonth = activeMonth;
    const [run] = (await pool.query('INSERT INTO runs (started_at, budget) VALUES (?, ?)', [started, config.budget])) as unknown as [
      { insertId: number },
    ];
    const tally = { due: due.length, sent: 0, ok: 0, failed: 0, refused: false, note: null as string | null };
    let consecutive = 0;
    // Wall-clock time, whatever `now` says.
    const deadline = Date.now() + deadlineMs;
    for (const [index, proposedDomain] of batch.entries()) {
      if (Date.now() >= deadline) {
        tally.note = 'time limit reached';
        break;
      }
      if (index) await delay(pauseMs);
      const at = now();
      let domain = proposedDomain;
      let database = pool;
      if (config.collectorNode) {
        const [allocationLock] = await rows<{ got: number }>(conn, "SELECT GET_LOCK('traffic-collector-allocator',10) AS got");
        if (allocationLock.got !== 1) break;
        allocator = true;
        await conn.beginTransaction();
        allocationTransaction = true;
        database = conn as unknown as Pool;
        if (!(await collectorEnabled(database, config.collectorNode)) || (await collectorGate(database, config, at))) break;
        candidates = await eligible(database, await loadCandidates(database, config, at));
        const fresh = only ? candidates.filter((c) => only.includes(c.domain)) : candidates;
        const available = dueDomains(fresh, at, Infinity, config.similarwebReleaseDay);
        const reserved = await reserveDomain(database, config.collectorNode, available, at);
        if (!reserved) break;
        domain = reserved;
      }
      const requestMonth = candidates.find((c) => c.domain === domain)?.collection?.month ?? targetMonth;
      // Recheck under the lock: an interval, week, or month can change mid-run.
      const current = await fetchPolicy(database, config, at, initial.has(domain) ? 1 : 0);
      if (current.targetMonth !== targetMonth) {
        tally.note = 'collection target changed';
        break;
      }
      const hold = policyNote(current);
      if (hold) {
        tally.note = hold;
        break;
      }
      if (!panelDir) await upsertState(database, domain, { last_attempt_at: at, next_attempt_at: new Date(at.getTime() + CLAIM) });
      // Reserve before the network call. A crash/timeout still consumes allowance.
      const [send] = (await database.query(
        'INSERT INTO sends (domain, at, outcome, target_month, recovery_probe, response_meta, node_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [
          domain,
          at,
          'pending',
          config.collectionEnabled ? requestMonth : null,
          current.recovery ? 1 : 0,
          JSON.stringify({
            egressRoute: config.collectorNode && config.collectorNode !== 'local' ? `contributor:${config.collectorNode}` : 'direct',
            httpClient: panelDir ? 'xvfb' : 'node-fetch',
            ...(panelDir ? { panelRunId: run.insertId, sourceNode: PANEL_NODE, sourceVersion: 'xvfb-' + PANEL_VERSION } : {}),
            panelProfile: current.panelProfile,
            ...(current.rateExperiment?.tagRequests
              ? {
                  rateTrialId: current.rateExperiment.id,
                  rateStage: current.rateExperiment.stage,
                  rateHourlyLimit: current.hourly.limit,
                  rateMinIntervalSeconds: current.minIntervalSeconds,
                }
              : {}),
          }),
          config.collectorNode ?? null,
        ],
      )) as unknown as [{ insertId: number }];
      await database.query('UPDATE sends SET queue_decision = ? WHERE id = ?', [
        JSON.stringify({
          policy: candidates.find((c) => c.domain === domain)?.collection?.decision ?? 'baseline',
          missing: candidates.find((c) => c.domain === domain)?.collection?.missing ?? [],
          targetMonth: requestMonth,
        }),
        send.insertId,
      ]);
      if (config.collectorNode)
        await database.query('UPDATE collector_claims SET send_id=? WHERE domain=? AND node_id=?', [
          send.insertId,
          domain,
          config.collectorNode,
        ]);
      if (allocationTransaction) {
        await conn.commit();
        allocationTransaction = false;
      }
      if (allocator) {
        await conn.query("SELECT RELEASE_LOCK('traffic-collector-allocator')");
        allocator = false;
      }
      tally.sent++;
      if (current.recovery) await reserveRecovery(pool, config, at);
      let data: Record<string, unknown>;
      try {
        if (panelDir) {
          const outcome = await collectPanel(
            pool,
            send.insertId,
            domain,
            requestMonth,
            () =>
              config.collectorNode === 'local'
                ? panelReader(
                    panelDir,
                    domain,
                    async () => (await collectorPermit(pool, 'local', send.insertId, config, now()))?.startBy ?? null,
                    current.panelProfile,
                  )
                : remotePanel(pool, config.collectorNode!, domain, send.insertId, undefined, current.panelProfile),
            now,
            config,
          );
          if (outcome === 'saved') tally.ok++;
          else if (outcome === 'no-estimate') tally.note = 'Similarweb panel confirmed no estimate';
          else {
            tally.failed++;
            tally.note = 'Similarweb panel has no visit data';
          }
          break;
        }
        // Record the actual HTTP response before parsing, including success and malformed JSON.
        // Transport adapters may replace the default route/client on this reservation first.
        const observedRequest = (async (input: string, init: RequestInit) => {
          const response = await request(input, init);
          await pool.query("UPDATE sends SET http_status=?,response_meta=JSON_MERGE_PATCH(COALESCE(response_meta,'{}'),?) WHERE id=?", [
            response.status,
            JSON.stringify(responseMetadata(response)),
            send.insertId,
          ]);
          return response;
        }) as typeof fetch;
        data = await requestSimilarweb(domain, observedRequest, at);
      } catch (error) {
        const status = error instanceof TrafficFetchError ? error.status : null;
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 255);
        if (isRefusal(error)) {
          if (config.collectorNode && (!panelDir || [401, 403, 429].includes(error.httpStatus)))
            await recordCollectorRefusal(pool, config, domain, error, at);
          if (config.queueOptimization)
            await pool.query('UPDATE queue_canaries SET rolled_back_at = ?, reason = ? WHERE id = ? AND rolled_back_at IS NULL', [
              at,
              'provider refusal: baseline restored',
              config.queueCanary,
            ]);
          const adaptive = config.adaptiveBackoff ? await refuseProvider(pool, config, error, at) : null;
          await pool.query(
            "UPDATE sends SET outcome = ?, http_status = ?, response_meta = JSON_MERGE_PATCH(COALESCE(response_meta,'{}'),?) WHERE id = ?",
            [
              'refused',
              error.httpStatus,
              JSON.stringify({
                ...error.responseMeta,
                retrySource: adaptive?.source ?? (error.retryAt ? 'provider' : 'local-policy'),
                refusalStreak: status === 403 ? (adaptive?.forbidden ?? null) : (adaptive?.refusals ?? null),
              }),
              send.insertId,
            ],
          );
          // Not this domain's fault: it keeps its place and goes first after the cooldown.
          const retryAt =
            adaptive?.until ??
            error.retryAt ??
            new Date(at.getTime() + (status === 429 ? config.quotaCooldownHours * 3_600_000 : config.cooldownMinutes * 60_000));
          if (!panelDir)
            await upsertState(pool, domain, {
              refused_at: at,
              retry_after_at: retryAt,
              next_attempt_at: config.collectorNode ? retryAt : null,
              last_error: message,
            });
          tally.refused = true;
          tally.note = message;
          break;
        }
        await pool.query('UPDATE sends SET outcome = ?, http_status = COALESCE(?,http_status) WHERE id = ?', [
          'error',
          status,
          send.insertId,
        ]);
        if (panelDir) {
          if (current.recovery) await finishRecovery(pool, config, at, false);
          tally.failed++;
          tally.note = message;
          break;
        }
        await recordFailure(pool, domain, at, message);
        if (current.recovery) await finishRecovery(pool, config, at, false);
        if (config.collectionEnabled) await recordCollectionAttempt(pool, requestMonth, domain, at, 'error');
        tally.failed++;
        // Repeated HTTP/network errors mean the provider is down; stop until the next run.
        if (++consecutive >= 3) {
          tally.note = 'three errors in a row';
          break;
        }
        continue;
      }
      consecutive = 0;
      const summary = fetchSummary(data, domain);
      let collectionOutcome = 'no-data';
      let recovered = false;
      try {
        const traffic = parseDomainTraffic(data, domain, at);
        const beforeCoverage = candidates.find((c) => c.domain === domain)?.collection;
        const saved = await save(pool, [traffic]);
        // Contributors omit months with no estimate. The local store keeps
        // explicit zeros for history, but neither case is a successful probe.
        if (!saved.months || !traffic.monthly.some((m) => Math.round(m.visits) > 0))
          throw Error('Similarweb provided no usable visit estimates');
        const targetMonthSaved = traffic.monthly.some((m) => m.month === requestMonth && Math.round(m.visits) > 0);
        const afterCoverage = config.collectionEnabled
          ? (await loadCollection(pool, config, requestMonth, at)).entries.find((e) => e.domain === domain)
          : undefined;
        await pool.query(
          `UPDATE sends SET outcome = ?, http_status = 200,
           response_meta=JSON_MERGE_PATCH(COALESCE(response_meta,'{}'),?) WHERE id = ?`,
          [
            'ok',
            JSON.stringify({
              targetMonthSaved,
              targetFieldsAdded:
                beforeCoverage && afterCoverage ? beforeCoverage.missing.filter((f) => afterCoverage.fields[f]).length : null,
              targetVisitsAdded: beforeCoverage && afterCoverage ? !beforeCoverage.fields.visits && afterCoverage.fields.visits : null,
              targetBecameComplete: beforeCoverage && afterCoverage ? !beforeCoverage.complete && afterCoverage.complete : null,
              targetMonthComplete:
                coverageFields(traffic.monthly.find((m) => m.month === requestMonth)?.visits ?? null, [
                  traffic.profiles[requestMonth] ?? null,
                ]).missing.length === 0,
              latestMonth:
                traffic.monthly
                  .map((m) => m.month)
                  .sort()
                  .at(-1) ?? null,
              latestProfileMonth: Object.keys(traffic.profiles).sort().at(-1) ?? null,
            }),
            send.insertId,
          ],
        );
        await upsertState(pool, domain, {
          last_response_at: at,
          last_success_at: at,
          failures: 0,
          next_attempt_at: null,
          last_error: null,
          result: JSON.stringify(summary),
        });
        // A saved historical month remains useful. Once the target is published,
        // an old-only answer cannot verify that target collection has recovered.
        recovered = current.waitingForMonth || traffic.monthly.some((m) => m.month === current.targetMonth && Math.round(m.visits) > 0);
        tally.ok++;
        collectionOutcome = traffic.monthly.every((m) => m.month < requestMonth) ? 'old-month' : 'response';
      } catch (error) {
        // Answered without usable visits: normal for small sites.
        await pool.query('UPDATE sends SET outcome = ?, http_status = 200 WHERE id = ?', ['no-data', send.insertId]);
        await upsertState(pool, domain, { last_response_at: at, result: JSON.stringify(summary) });
        await recordFailure(pool, domain, at, (error instanceof Error ? error.message : String(error)).slice(0, 255));
        tally.failed++;
      }
      if (current.recovery) await finishRecovery(pool, config, at, recovered);
      if (config.collectionEnabled) await recordCollectionAttempt(pool, requestMonth, domain, at, collectionOutcome);
    }
    if (config.collectorNode) {
      await pool.query(`DELETE c FROM collector_claims c JOIN sends s ON s.id=c.send_id WHERE c.node_id=? AND s.outcome='ok'`, [
        config.collectorNode,
      ]);
      await pool.query(
        `UPDATE collector_claims c JOIN sends s ON s.id=c.send_id LEFT JOIN fetch_state f ON f.domain=c.domain SET c.until_at=GREATEST(c.until_at,COALESCE(f.next_attempt_at,c.until_at)) WHERE c.node_id=? AND s.outcome IN ('error','no-data')`,
        [config.collectorNode],
      );
    }
    await pool.query('UPDATE runs SET finished_at = ?, sent = ?, ok = ?, failed = ?, refused = ?, note = ? WHERE id = ?', [
      now(),
      tally.sent,
      tally.ok,
      tally.failed,
      tally.refused ? 1 : 0,
      tally.note,
      run.insertId,
    ]);
    return tally;
  } finally {
    if (allocationTransaction) await conn.rollback().catch(() => undefined);
    if (allocator) await conn.query("SELECT RELEASE_LOCK('traffic-collector-allocator')").catch(() => undefined);
    await conn.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => undefined);
    conn.release();
  }
}

/** Retry a day later; after three failures not until next month, when everything watched comes due again. */
async function recordFailure(pool: Pool, domain: string, at: Date, message: string) {
  await pool.query(
    `UPDATE fetch_state SET failures = failures + 1, last_error = ?,
       next_attempt_at = IF(failures >= ?, ?, ?) WHERE domain = ?`,
    [message, MAX_FAILURES, monthStart(at, 1), new Date(at.getTime() + DAY), domain],
  );
}
