import { type Pool, rows } from './db.ts';
import type { RunConfig } from './scheduler.ts';
import type { TrafficFetchError } from './similarweb.ts';

const storage = (config: RunConfig) =>
  config.collectorNode
    ? { table: 'collector_backoff', key: 'node_id', value: config.collectorNode }
    : { table: 'similarweb_backoff', key: 'id', value: 1 };
const HOUR = 3_600_000;
export interface BackoffState {
  phase: 'open' | 'half-open' | 'recovering' | 'closed';
  refusals: number;
  successes: number;
  http_status: number | null;
  retry_source: string | null;
  next_attempt_at: Date | null;
  provider_retry_at: Date | null;
  last_refused_at: Date | null;
}

// Keep HTTP 403 separate from the quota counter. Include pre-upgrade refusals,
// excluding the still-pending reservation when deciding the next wait.
async function forbiddenStreak(pool: Pool, config: RunConfig, replayId?: number) {
  const scope = config.collectorNode ? ' AND node_id=?' : '';
  const params = config.collectorNode ? [config.collectorNode] : [];
  // A timed-out reservation being replayed is still marked as an error.
  const exclude = replayId === undefined ? '' : ' AND id<>?';
  const [row] = await rows<{ n: number }>(
    pool,
    `SELECT COUNT(*) AS n FROM sends WHERE outcome='refused' AND http_status=403${scope}
     AND id > COALESCE((SELECT MAX(id) FROM sends WHERE outcome<>'pending'${scope}${exclude}
       AND (outcome<>'refused' OR COALESCE(http_status,0)<>403)),0)`,
    [...params, ...params, ...(replayId === undefined ? [] : [replayId])],
  );
  return Number(row.n);
}

export async function backoffState(pool: Pool, config: RunConfig) {
  if (!config.adaptiveBackoff) return null;
  const db = storage(config);
  const [state] = await rows<BackoffState>(pool, `SELECT * FROM ${db.table} WHERE ${db.key} = ?`, [db.value]);
  if (!state) return null;
  const forbidden = state.phase === 'open' && state.http_status === 403 ? await forbiddenStreak(pool, config) : 0;
  // An older refusal already has an agreed deadline. Do not retroactively
  // turn it into a day-long hold on deployment or on a status read.
  return { ...state, forbidden };
}

/** Positive jitter never shortens the minimum wait; its sampled result is persisted once. */
export function backoffDelay(config: RunConfig, refusals: number, random = Math.random) {
  const hours = Math.min(config.backoffMaxHours, config.backoffBaseHours * 2 ** Math.min(30, Math.max(0, refusals - 1)));
  return Math.round(hours * HOUR * (1 + Math.max(0, Math.min(1, random())) * 0.1));
}

/** Spread persistent 403 probes over the existing rolling budget. A full
 * budget still blocks dispatch independently, as does a later Retry-After. */
export function forbiddenDelay(config: RunConfig, count: number, random = Math.random) {
  if (count < 2) return 0;
  const interval = Math.ceil((24 * HOUR) / config.recoveryDailyBudget);
  return Math.min(interval, backoffDelay(config, count - 1, random));
}

/** Called under the runner's shared database lock, before recording the domain's cooldown. */
export async function refuseProvider(pool: Pool, config: RunConfig, error: TrafficFetchError, at: Date, replayId?: number) {
  const db = storage(config);
  const previous = await backoffState(pool, config);
  const refusals = Number(previous?.refusals ?? 0) + (error.status === 429 ? 1 : 0);
  const minimum = at.getTime() + config.cooldownMinutes * 60_000;
  const forbidden = error.status === 403 ? (await forbiddenStreak(pool, config, replayId)) + 1 : 0;
  const delay =
    error.status === 403 ? forbiddenDelay(config, forbidden) : error.status === 429 && !error.retryAt ? backoffDelay(config, refusals) : 0;
  const until = new Date(Math.max(minimum, error.retryAt?.getTime() ?? 0, at.getTime() + delay));
  const source =
    error.retryAt && (forbidden <= 1 || error.retryAt >= until)
      ? 'provider'
      : forbidden > 1
        ? 'local-403-backoff'
        : error.status === 429
          ? 'local-backoff'
          : 'local-refusal';
  await pool.query(
    `INSERT INTO ${db.table} (${db.key},phase,refusals,successes,http_status,retry_source,next_attempt_at,provider_retry_at,last_refused_at,updated_at)
     VALUES (?,'open',?,0,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE phase='open',refusals=VALUES(refusals),successes=0,
     http_status=VALUES(http_status),retry_source=VALUES(retry_source),next_attempt_at=VALUES(next_attempt_at),
     provider_retry_at=VALUES(provider_retry_at),last_refused_at=VALUES(last_refused_at),updated_at=VALUES(updated_at)`,
    [db.value, refusals, error.status, source, until, error.retryAt, at, at],
  );
  return { until, source, refusals, forbidden };
}

export async function recoveryAllowance(pool: Pool, config: RunConfig, now: Date) {
  const state = await backoffState(pool, config);
  if (!state || state.phase === 'closed') return null;
  const [usage] = await rows<{ n: number; oldest: Date | null; latest: Date | null }>(
    pool,
    `SELECT COUNT(*) AS n,MIN(at) AS oldest,MAX(at) AS latest FROM sends WHERE recovery_probe=1 AND at > ? AND at <= ?${config.collectorNode ? ' AND node_id=?' : ''}`,
    [new Date(now.getTime() - 24 * HOUR), now, ...(config.collectorNode ? [config.collectorNode] : [])],
  );
  const used = Number(usage?.n ?? 0);
  return {
    phase: state.phase,
    refusals: Number(state.refusals),
    consecutive403: state.forbidden,
    successes: Number(state.successes),
    requiredSuccesses: config.recoverySuccesses,
    source: state.retry_source,
    providerRetryAt: state.provider_retry_at?.toISOString() ?? null,
    nextAttemptAt: state.next_attempt_at?.toISOString() ?? null,
    intervalMinutes: config.recoveryIntervalMinutes,
    limit: config.recoveryDailyBudget,
    used,
    remaining: Math.max(0, config.recoveryDailyBudget - used),
    budgetResumesAt:
      used >= config.recoveryDailyBudget && usage?.oldest ? new Date(usage.oldest.getTime() + 24 * HOUR).toISOString() : null,
    spacingUntil: usage?.latest ? new Date(usage.latest.getTime() + config.recoveryIntervalMinutes * 60_000).toISOString() : null,
  };
}

export async function reserveRecovery(pool: Pool, config: RunConfig, at: Date) {
  const db = storage(config);
  await pool.query(`UPDATE ${db.table} SET phase='half-open',next_attempt_at=?,updated_at=? WHERE ${db.key}=? AND phase<>'closed'`, [
    new Date(at.getTime() + config.backoffBaseHours * HOUR),
    at,
    db.value,
  ]);
}

/** Only a parsed, saved response counts as recovery. One response never resets a refusal streak. */
export async function finishRecovery(pool: Pool, config: RunConfig, at: Date, success: boolean) {
  const state = await backoffState(pool, config);
  if (!state || state.phase === 'closed') return;
  const db = storage(config);
  const successes = success ? Number(state.successes) + 1 : 0;
  const closed = successes >= config.recoverySuccesses;
  await pool.query(
    `UPDATE ${db.table} SET phase=?,refusals=?,successes=?,retry_source=?,next_attempt_at=?,updated_at=? WHERE ${db.key}=?`,
    [
      closed ? 'closed' : success ? 'recovering' : 'open',
      closed ? 0 : state.refusals,
      successes,
      closed ? null : success ? 'local-recovery' : 'local-error',
      closed ? null : new Date(at.getTime() + (success ? config.recoveryIntervalMinutes * 60_000 : config.backoffBaseHours * HOUR)),
      at,
      db.value,
    ],
  );
}
