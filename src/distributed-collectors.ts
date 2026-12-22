import { nextCollectorDomain } from './collector-domain.ts';
import { collectorRatePolicy, freezeRateNode, rateTrialStatus } from './collector-rate.ts';
import { collectorSchedule } from './collector-schedule.ts';
import { communityEnabled, contributorTrust } from './contributor.ts';
import { configuredNodes } from './contributor-jobs.ts';
import { type Pool, rows } from './db.ts';
import { coolingDown, fetchPolicy, usesPanel, utcWeek } from './fetch-policy.ts';
import { backoffState } from './provider-backoff.ts';
import type { RunConfig } from './scheduler.ts';
import type { TrafficFetchError } from './similarweb.ts';

export const distributedEnabled = () => process.env.SITE_DISTRIBUTED_COLLECTORS === '1';
export const collectorIds = () => ['local', ...(communityEnabled() ? configuredNodes().filter((n) => contributorTrust()[n] > 0) : [])];
const initialIds = () => (process.env.SITE_COLLECTOR_CANARY_NODES ?? 'local,sky-mini').split(',').filter((n) => collectorIds().includes(n));
type Control = { mode: string; activated_at: Date | null; expires_at: Date | null; promoted_at: Date | null; continuous_at: Date | null };
export const collectorControl = async (pool: Pick<Pool, 'query'>) =>
  (await rows<Control>(pool, 'SELECT mode,activated_at,expires_at,promoted_at,continuous_at FROM collector_control WHERE id=1'))[0];
export async function collectorEnabled(pool: Pick<Pool, 'query'>, node: string) {
  const control = await collectorControl(pool);
  return control?.mode === 'distributed' && (control.promoted_at ? collectorIds() : initialIds()).includes(node);
}

/** Called by the sole worker, never by status reads. Existing recovery must actually close. */
export async function advanceCollectorMode(pool: Pool, config: RunConfig, now = new Date()) {
  const conn = await pool.getConnection();
  try {
    const [lock] = await rows<{ got: number }>(conn, "SELECT GET_LOCK('traffic-similarweb',0) AS got");
    if (lock.got !== 1) return collectorControl(pool);
    return await advanceModeLocked(pool, config, now);
  } finally {
    await conn.query("SELECT RELEASE_LOCK('traffic-similarweb')").catch(() => undefined);
    conn.release();
  }
}
async function advanceModeLocked(pool: Pool, config: RunConfig, now: Date) {
  const control = await collectorControl(pool);
  if (control.mode === 'legacy-drain') {
    const legacy = { ...config, collectorNode: undefined };
    const backoff = await backoffState(pool, legacy);
    if ((!backoff || backoff.phase === 'closed') && !(await coolingDown(pool, legacy, now))) {
      const [pending] = await rows<{ n: number }>(pool, "SELECT COUNT(*) AS n FROM sends WHERE outcome='pending'");
      if (!Number(pending.n))
        await pool.query("UPDATE collector_control SET mode='distributed',activated_at=?,expires_at=? WHERE id=1 AND mode='legacy-drain'", [
          now,
          new Date(now.getTime() + 48 * 3600000),
        ]);
    }
  } else if (!control.promoted_at && control.activated_at && now.getTime() - control.activated_at.getTime() >= 86400000) {
    const activity = await rows<{ node_id: string; n: number; refused: number; saved: number }>(
      pool,
      "SELECT node_id,COUNT(*) AS n,SUM(outcome='refused') AS refused,COUNT(DISTINCT IF(outcome='ok' AND JSON_VALUE(response_meta,'$.targetMonthSaved') IN ('true','1'),domain,NULL)) AS saved FROM sends WHERE at>=? AND outcome<>'pending' GROUP BY node_id",
      [control.activated_at],
    );
    if (initialIds().every((n) => activity.some((a) => a.node_id === n && Number(a.saved) >= 20 && !Number(a.refused))))
      await pool.query('UPDATE collector_control SET promoted_at=? WHERE id=1 AND promoted_at IS NULL', [now]);
  }
  return collectorControl(pool);
}

/** Holds do not mint allowance, and NULL deadlines explicitly require review. */
export async function collectorGate(pool: Pick<Pool, 'query'>, config: RunConfig, now = new Date()) {
  const control = await collectorControl(pool);
  if (control?.mode !== 'distributed') return { reason: 'legacy-recovery-drain', resumeAt: null };
  if (!control.continuous_at && (!control.expires_at || control.expires_at <= now))
    return { reason: 'distributed-canary-expired', resumeAt: null };
  // A timed-out contributor may already have spent its permit and received
  // a refusal. Hold dispatch and permits until the original result is applied.
  if (config.xvfbProfileCount && usesPanel(config) && config.collectorNode !== 'local') {
    const outstanding = await rows(
      pool,
      `SELECT s.id FROM sends s JOIN contributor_jobs j ON j.send_id=s.id
      WHERE s.node_id=? AND s.outcome IN ('pending','error') AND s.permit_at IS NOT NULL
      AND JSON_VALUE(s.response_meta,'$.httpClient')='xvfb' AND j.consumed_at IS NULL
      AND (j.completed_at IS NULL OR JSON_VALUE(j.result,'$.reply.status') IS NOT NULL) LIMIT 1`,
      [config.collectorNode],
    );
    if (outstanding.length) return { reason: 'awaiting-panel-result', resumeAt: null };
  }
  const groups = await rows<{ group_id: string; hourly_limit: number }>(
    pool,
    'SELECT group_id,hourly_limit FROM collector_groups WHERE node_id=?',
    [config.collectorNode],
  );
  const scopes = ['all', ...groups.map((g) => `group:${g.group_id}`)];
  const holds = await rows<{ reason: string; until_at: Date | null }>(
    pool,
    'SELECT reason,until_at FROM collector_holds WHERE scope_id IN (?) AND cleared_at IS NULL',
    [scopes],
  );
  // Shared holds require explicit review after their minimum wait, never a simultaneous multi-node probe.
  const active = holds;
  if (active.length)
    return {
      reason: active[0].reason,
      resumeAt: active.some((h) => !h.until_at || h.until_at <= now)
        ? null
        : new Date(Math.max(...active.map((h) => h.until_at!.getTime()))).toISOString(),
    };
  for (const group of groups) {
    const [usage] = await rows<{ n: number; oldest: Date | null }>(
      pool,
      'SELECT COUNT(*) AS n,MIN(s.at) AS oldest FROM sends s JOIN collector_groups g ON g.node_id=s.node_id WHERE g.group_id=? AND s.at>? AND s.at<=?',
      [group.group_id, new Date(now.getTime() - 3600000), now],
    );
    if (Number(usage.n) >= group.hourly_limit)
      return {
        reason: `group-hourly-limit:${group.group_id}`,
        resumeAt: usage.oldest ? new Date(usage.oldest.getTime() + 3600000).toISOString() : null,
      };
  }
  return null;
}

/** Allocator named lock is held only during selection/reservation, never across HTTP. */
export async function reserveDomain(pool: Pool, node: string, domains: string[], now: Date) {
  const claims = await rows<{ domain: string; node_id: string; until_at: Date; affinity: number }>(
    pool,
    'SELECT domain,node_id,until_at,affinity FROM collector_claims',
  );
  // Keep an issued remote panel's domain reserved through delayed delivery
  // and replay. A terminal browser failure has no provider response to apply.
  const pending = await rows<{ domain: string }>(
    pool,
    `
    SELECT domain FROM sends WHERE outcome='pending'
    UNION ALL
    SELECT s.domain FROM sends s JOIN contributor_jobs j ON j.send_id=s.id
    WHERE s.outcome='error' AND s.permit_at IS NOT NULL AND j.consumed_at IS NULL
      AND JSON_VALUE(s.response_meta,'$.httpClient')='xvfb'
      AND (j.completed_at IS NULL OR JSON_VALUE(j.result,'$.error') IS NULL)`,
  );
  const domain = nextCollectorDomain(node, domains, claims, pending, now);
  if (!domain) return null;
  await pool.query(
    'INSERT INTO collector_claims(domain,node_id,until_at) VALUES (?,?,?) ON DUPLICATE KEY UPDATE node_id=VALUES(node_id),until_at=VALUES(until_at),send_id=NULL',
    [domain, node, new Date(now.getTime() + 15 * 60000)],
  );
  return domain;
}

export async function recordCollectorRefusal(
  pool: Pool,
  config: RunConfig,
  domain: string,
  error: TrafficFetchError,
  now: Date,
  replayedPanelId?: number,
) {
  await freezeRateNode(pool, config, 'provider-refusal', now);
  const until = new Date(Math.max(now.getTime() + config.cooldownMinutes * 60000, error.retryAt?.getTime() ?? 0));
  if (replayedPanelId) {
    // Restore the original owner even if an earlier lease was removed or replaced.
    await pool.query(
      `INSERT INTO collector_claims(domain,node_id,send_id,until_at,affinity) VALUES(?,?,?,?,1)
      ON DUPLICATE KEY UPDATE node_id=VALUES(node_id),send_id=VALUES(send_id),until_at=GREATEST(until_at,VALUES(until_at)),affinity=1`,
      [domain, config.collectorNode, replayedPanelId, until],
    );
  } else
    await pool.query('UPDATE collector_claims SET affinity=1,until_at=? WHERE domain=? AND node_id=?', [
      until,
      domain,
      config.collectorNode,
    ]);
  if ([401, 429].includes(error.status)) {
    const groups = await rows<{ group_id: string }>(pool, 'SELECT group_id FROM collector_groups WHERE node_id=?', [config.collectorNode]);
    for (const g of groups)
      await pool.query(
        'INSERT INTO collector_holds(scope_id,reason,until_at,created_at) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE reason=VALUES(reason),until_at=IF(until_at IS NULL AND cleared_at IS NULL,NULL,GREATEST(COALESCE(until_at,VALUES(until_at)),VALUES(until_at))),created_at=VALUES(created_at),cleared_at=NULL',
        [
          `group:${g.group_id}`,
          'shared-provider-refusal',
          error.retryAt ?? new Date(now.getTime() + config.quotaCooldownHours * 3600000),
          now,
        ],
      );
  }
  // Temporal correlation alone does not establish a shared quota. Each refusal
  // retains its node backoff and domain affinity; known groups above still hold.
}

/** Claim is not permission to send: new agents obtain a five-second permit immediately before HTTP. */
export async function collectorPermit(pool: Pool, node: string, id: number, config: RunConfig, now = new Date()) {
  const conn = await pool.getConnection();
  try {
    const [lock] = await rows<{ got: number }>(conn, "SELECT GET_LOCK('traffic-collector-allocator',10) AS got");
    if (lock.got !== 1) return null;
    const rate = await collectorRatePolicy(pool, { ...config, collectorNode: node }, now);
    config = { ...config, hourlyBudget: rate.hourlyBudget, minIntervalSeconds: rate.minIntervalSeconds };
    const [send] = await rows<{ profile: string | null; at: Date; permit_at: Date | null }>(
      pool,
      "SELECT JSON_VALUE(response_meta,'$.panelProfile') AS profile,at,permit_at FROM sends WHERE id=? AND node_id=? AND outcome='pending'",
      [id, node],
    );
    if (!send || send.permit_at || now.getTime() - send.at.getTime() > 45000 || !(await collectorEnabled(pool, node))) return null;
    if (node !== 'local') {
      const [job] = await rows<{ claimed_at: Date | null; expires_at: Date }>(
        pool,
        'SELECT claimed_at,expires_at FROM contributor_jobs WHERE send_id=? AND source_node=?',
        [id, node],
      );
      if (!job?.claimed_at || job.expires_at <= now) return null;
    }
    const backoff = await backoffState(pool, { ...config, collectorNode: node });
    if (backoff?.last_refused_at && backoff.last_refused_at > send.at) return null;
    const gate = await collectorGate(pool, { ...config, collectorNode: node }, now);
    // Own reservation can occupy the last group slot; only time/scope holds forbid its permit.
    if (gate && !gate.reason.startsWith('group-hourly-limit:')) return null;
    const [prior] = await rows<{ at: Date | null }>(
      pool,
      'SELECT MAX(GREATEST(at,COALESCE(permit_at,at))) AS at FROM sends WHERE node_id=? AND id<>?',
      [node, id],
    );
    if (prior.at && now.getTime() < prior.at.getTime() + config.minIntervalSeconds * 1000) return null;
    const [usage] = await rows<{ n: number }>(pool, 'SELECT COUNT(*) AS n FROM sends WHERE node_id=? AND at>? AND at<=?', [
      node,
      new Date(now.getTime() - 3600000),
      now,
    ]);
    if (Number(usage.n) > config.hourlyBudget) return null;
    const startBy = new Date(now.getTime() + 5000);
    // A previous week's reservation cannot authorize a start in the new week.
    if (send.profile && startBy >= utcWeek(send.at).end) return null;
    await pool.query('UPDATE sends SET permit_at=? WHERE id=? AND permit_at IS NULL', [startBy, id]);
    return { startBy: startBy.toISOString() };
  } finally {
    await conn.query("SELECT RELEASE_LOCK('traffic-collector-allocator')").catch(() => undefined);
    conn.release();
  }
}

export async function distributedStatus(pool: Pool, config: RunConfig, now = new Date()) {
  if (!config.distributedCollectors) return null;
  const control = await collectorControl(pool);
  const active = control.mode === 'distributed' ? (control.promoted_at ? collectorIds() : initialIds()) : [];
  const policies = [];
  for (const node of collectorIds()) {
    const scoped = { ...config, collectorNode: node };
    const policy = await fetchPolicy(pool, scoped, now);
    const gate = await collectorGate(pool, scoped, now);
    const enabled = active.includes(node);
    policies.push({
      node,
      enabled,
      scope: 'node',
      policy,
      gate,
      schedule: collectorSchedule(policy, gate, enabled, control.expires_at, now, !!control.continuous_at),
    });
  }
  return {
    version: 'distributed-v2',
    mode: control.mode,
    activatedAt: control.activated_at,
    expiresAt: control.expires_at,
    continuousAt: control.continuous_at,
    dispatchExpiresAt: control.continuous_at ? null : control.expires_at,
    promotedAt: control.promoted_at,
    activeNodes: active,
    policies,
    holds: await rows(pool, 'SELECT scope_id,reason,until_at,created_at FROM collector_holds WHERE cleared_at IS NULL'),
    groups: await rows(pool, 'SELECT node_id,group_id,hourly_limit FROM collector_groups'),
    upstreamQuotaScope: 'unconfirmed',
    rateExperiment: await rateTrialStatus(pool, config, now),
  };
}
