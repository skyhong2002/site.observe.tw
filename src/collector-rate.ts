import { type Pool, rows } from './db.ts';
import { PROFILE_IDS } from './panel-wire.ts';
import type { RunConfig } from './scheduler.ts';

const HOUR = 3600000;
export const COLLECTOR_MAX_HOURLY = 4;
export const COLLECTOR_MIN_SPACING = 1000;
export const RATE_STAGES = [
  { hourly: 2, spacing: 2000, hours: 4, useful: 6 },
  { hourly: 3, spacing: 1300, hours: 4, useful: 8 },
  { hourly: COLLECTOR_MAX_HOURLY, spacing: COLLECTOR_MIN_SPACING, hours: 6, useful: 16 },
] as const;
type Trial = { trial_id: string; started_at: Date; expires_at: Date; production_at?: Date | null };
const trialSql = 'SELECT trial_id,started_at,expires_at,production_at FROM collector_rate_trials WHERE trial_id=?';
type NodeState = {
  node_id: string;
  phase: string;
  stage: number;
  stage_started_at: Date;
  stage_start_send_id: number;
  baseline_hourly: number;
  baseline_spacing: number;
  request_limit: number;
  previous_useful_per_hour: number | null;
  reason: string | null;
  ended_at: Date | null;
  observation_paused_at: Date | null;
  observation_paused_ms: number;
};
type Sample = {
  id: number;
  domain: string;
  at: Date;
  outcome: string;
  http_status: number | null;
  trial: string | null;
  stage: string | null;
  added: string | null;
  complete: string | null;
  reason: string | null;
  quota: string | null;
  exceeded: string | null;
};
const truth = (v: unknown) => [true, 1, 'true', '1'].includes(v as string);
const refused = (s: Sample) =>
  s.outcome === 'refused' ||
  [401, 403, 429].includes(s.http_status ?? 0) ||
  s.reason === 'quota-exceeded' ||
  truth(s.quota) ||
  truth(s.exceeded);
const useful = (s: Sample) => s.outcome === 'ok' && !refused(s) && (Number(s.added ?? 0) > 0 || truth(s.complete));
const stateSql =
  'SELECT node_id,phase,stage,stage_started_at,stage_start_send_id,baseline_hourly,baseline_spacing,request_limit,previous_useful_per_hour,reason,ended_at,observation_paused_at,observation_paused_ms FROM collector_rate_nodes WHERE trial_id=?';

/** Only restrictions applying to this source pause its observation clock. */
async function observationBlock(pool: Pick<Pool, 'query'>, node: string, now: Date) {
  const holds = await rows<{ created_at: Date }>(
    pool,
    `SELECT created_at FROM collector_holds WHERE cleared_at IS NULL AND
    (scope_id='all' OR scope_id IN (SELECT CONCAT('group:',group_id) FROM collector_groups WHERE node_id=?))`,
    [node],
  );
  const [backoff] = await rows<{ phase: string; updated_at: Date }>(
    pool,
    'SELECT phase,updated_at FROM collector_backoff WHERE node_id=?',
    [node],
  );
  const online =
    node === 'local' ||
    (
      await rows(pool, 'SELECT source_node FROM contributor_nodes WHERE source_node=? AND last_seen_at>?', [
        node,
        new Date(now.getTime() - 60000),
      ])
    ).length > 0;
  const starts = [...holds.map((h) => h.created_at), ...(backoff && backoff.phase !== 'closed' ? [backoff.updated_at] : [])];
  return { blocked: starts.length > 0 || !online, since: starts.length ? new Date(Math.min(...starts.map((d) => d.getTime()))) : now };
}

const observationHours = (state: NodeState, now: Date) =>
  Math.max(
    0,
    (now.getTime() -
      state.stage_started_at.getTime() -
      Number(state.observation_paused_ms) -
      (state.observation_paused_at ? now.getTime() - state.observation_paused_at.getTime() : 0)) /
      HOUR,
  );
const sampleSql = `SELECT id,domain,at,outcome,http_status,
 JSON_VALUE(response_meta,'$.rateTrialId') AS trial,JSON_VALUE(response_meta,'$.rateStage') AS stage,
 JSON_VALUE(response_meta,'$.targetFieldsAdded') AS added,JSON_VALUE(response_meta,'$.targetBecameComplete') AS complete,
 JSON_VALUE(response_meta,'$.reason') AS reason,JSON_VALUE(response_meta,'$.quotaExceeded') AS quota,
 JSON_VALUE(response_meta,'$.exceeded') AS exceeded FROM sends WHERE node_id=? AND at>=? ORDER BY id`;

async function event(
  pool: Pick<Pool, 'query'>,
  trial: string,
  node: string,
  now: Date,
  from: number,
  to: number,
  action: string,
  reason: string,
  metrics: unknown = null,
) {
  await pool.query(
    'INSERT INTO collector_rate_events(trial_id,node_id,at,from_stage,to_stage,action,reason,metrics) VALUES (?,?,?,?,?,?,?,?)',
    [trial, node, now, from, to, action, reason, metrics ? JSON.stringify(metrics) : null],
  );
}

/** Persisted reductions only; never clears provider backoff, permits or rolling usage. */
export async function freezeRateNode(pool: Pick<Pool, 'query'>, config: RunConfig, reason: string, now = new Date()) {
  if (!config.rateTrial || !config.collectorNode) return;
  const [state] = await rows<NodeState>(pool, stateSql + ' AND node_id=?', [config.rateTrial, config.collectorNode]);
  if (!state || !['observing', 'reduced'].includes(state.phase)) return;
  const [update] = await pool.query(
    "UPDATE collector_rate_nodes SET phase='frozen',stage=0,reason=?,ended_at=? WHERE trial_id=? AND node_id=? AND phase IN ('observing','reduced')",
    [reason, now, config.rateTrial, config.collectorNode],
  );
  if ((update as { affectedRows: number }).affectedRows)
    await event(pool, config.rateTrial, config.collectorNode, now, state.stage, 0, 'freeze', reason);
}

/** Only the worker advances stages. Read-only status and permits never mutate a trial. */
export async function advanceRateTrial(pool: Pool, config: RunConfig, nodes: string[], now = new Date()) {
  if (!config.rateTrial || !config.distributedCollectors || !nodes.length) return;
  const conn = await pool.getConnection();
  let locked = false;
  try {
    const [lock] = await rows<{ got: number }>(conn, "SELECT GET_LOCK('traffic-collector-allocator',10) AS got");
    if (lock.got !== 1) return;
    locked = true;
    await conn.beginTransaction();
    const [control] = await rows<{ mode: string; expires_at: Date | null }>(
      conn,
      'SELECT mode,expires_at FROM collector_control WHERE id=1',
    );
    if (control?.mode !== 'distributed' || !control.expires_at) {
      await conn.commit();
      return;
    }
    let [trial] = await rows<Trial>(conn, trialSql, [config.rateTrial]);
    if (!trial) {
      if (control.expires_at <= now) {
        await conn.commit();
        return;
      }
      if (config.hourlyBudget !== 2 || config.minIntervalSeconds !== 2000 || nodes.length > 3)
        throw Error('Rate trial requires the reviewed 2/h,2000s baseline and at most three existing nodes');
      trial = {
        trial_id: config.rateTrial,
        started_at: now,
        expires_at: new Date(Math.min(control.expires_at.getTime(), now.getTime() + 48 * HOUR)),
      };
      await conn.query('INSERT INTO collector_rate_trials(trial_id,started_at,expires_at) VALUES (?,?,?)', [
        trial.trial_id,
        now,
        trial.expires_at,
      ]);
      const [last] = await rows<{ id: number }>(conn, 'SELECT COALESCE(MAX(id),0) AS id FROM sends');
      for (const node of nodes) {
        await conn.query(
          'INSERT INTO collector_rate_nodes(trial_id,node_id,stage_started_at,stage_start_send_id,baseline_hourly,baseline_spacing) VALUES (?,?,?,?,?,?)',
          [trial.trial_id, node, now, last.id, config.hourlyBudget, config.minIntervalSeconds],
        );
        await event(conn, trial.trial_id, node, now, 0, 0, 'start', 'bounded-rate-trial');
      }
    }
    const states = await rows<NodeState>(conn, stateSql, [config.rateTrial]);
    for (const state of states) {
      if (!['observing', 'reduced'].includes(state.phase)) continue;
      const block = await observationBlock(conn, state.node_id, now);
      if (block.blocked && !state.observation_paused_at) {
        state.observation_paused_at = new Date(Math.max(state.stage_started_at.getTime(), Math.min(now.getTime(), block.since.getTime())));
        await conn.query('UPDATE collector_rate_nodes SET observation_paused_at=? WHERE trial_id=? AND node_id=?', [
          state.observation_paused_at,
          trial.trial_id,
          state.node_id,
        ]);
      } else if (!block.blocked && state.observation_paused_at) {
        state.observation_paused_ms =
          Number(state.observation_paused_ms) + Math.max(0, now.getTime() - state.observation_paused_at.getTime());
        state.observation_paused_at = null;
        await conn.query(
          'UPDATE collector_rate_nodes SET observation_paused_ms=?,observation_paused_at=NULL WHERE trial_id=? AND node_id=?',
          [state.observation_paused_ms, trial.trial_id, state.node_id],
        );
      }
      const samples = await rows<Sample>(conn, sampleSql, [state.node_id, trial.started_at]);
      const tagged = samples.filter((s) => s.trial === trial.trial_id);
      // An explicit reduction acknowledges only the incident before its saved cursor.
      const assessed = state.phase === 'reduced' ? samples.filter((s) => s.id > state.stage_start_send_id) : samples;
      const cohort = tagged.filter((s) => s.id > state.stage_start_send_id && Number(s.stage) === state.stage);
      const completed = cohort.filter((s) => s.outcome !== 'pending');
      const usefulDomains = new Set(completed.filter(useful).map((s) => s.domain)).size;
      const elapsed = observationHours(state, now);
      const effectiveYield = completed.length ? usefulDomains / completed.length : 0;
      const usefulPerHour = elapsed > 0 ? usefulDomains / elapsed : 0;
      const metrics = {
        attempts: cohort.length,
        completed: completed.length,
        pending: cohort.length - completed.length,
        usefulDomains,
        effectiveYield,
        usefulPerHour,
        elapsedHours: elapsed,
        trialRequests: tagged.length,
      };
      let reason: string | null = null;
      if (assessed.some(refused)) reason = 'provider-refusal';
      else if (
        assessed.filter((s) => s.outcome !== 'pending').slice(-3).length === 3 &&
        assessed
          .filter((s) => s.outcome !== 'pending')
          .slice(-3)
          .every((s) => s.outcome === 'error')
      )
        reason = 'three-consecutive-errors';
      else if (!trial.production_at && now >= trial.expires_at) reason = 'trial-expired';
      else if (!trial.production_at && tagged.length >= state.request_limit) reason = 'trial-request-budget';
      else if (
        state.stage > 0 &&
        state.stage < RATE_STAGES.length &&
        !block.blocked &&
        elapsed >= RATE_STAGES[Math.min(state.stage, RATE_STAGES.length - 1)].hours &&
        completed.length >= 6 &&
        (effectiveYield < 0.5 || usefulPerHour < Number(state.previous_useful_per_hour ?? 0) * 0.9)
      )
        reason = 'effective-output-declined';
      if (reason) {
        await conn.query("UPDATE collector_rate_nodes SET phase='frozen',stage=0,reason=?,ended_at=? WHERE trial_id=? AND node_id=?", [
          reason,
          now,
          trial.trial_id,
          state.node_id,
        ]);
        await event(conn, trial.trial_id, state.node_id, now, state.stage, 0, 'freeze', reason, metrics);
        continue;
      }
      // Old stage 3 remains in sends/events only. Start a fresh stage-2 cohort so
      // its former 5/h samples and clock cannot trigger a false output decline.
      if (state.stage >= RATE_STAGES.length && nodes.includes(state.node_id)) {
        const [last] = await rows<{ id: number }>(conn, 'SELECT COALESCE(MAX(id),0) AS id FROM sends');
        const cappedStage = RATE_STAGES.length - 1;
        await conn.query(
          'UPDATE collector_rate_nodes SET stage=?,stage_started_at=?,stage_start_send_id=?,previous_useful_per_hour=NULL,observation_paused_at=NULL,observation_paused_ms=0 WHERE trial_id=? AND node_id=?',
          [cappedStage, now, last.id, trial.trial_id, state.node_id],
        );
        await event(conn, trial.trial_id, state.node_id, now, state.stage, cappedStage, 'cap', 'operator-maximum-four-per-hour', {
          ...metrics,
          previousStageStartedAt: state.stage_started_at,
          previousStageStartSendId: state.stage_start_send_id,
          previousPausedMs: state.observation_paused_ms,
          previousPausedAt: state.observation_paused_at,
        });
        continue;
      }
      if (state.phase === 'reduced' || state.stage >= RATE_STAGES.length - 1 || !nodes.includes(state.node_id)) continue;
      const [pending] = await rows<{ n: number }>(conn, "SELECT COUNT(*) AS n FROM sends WHERE node_id=? AND outcome='pending'", [
        state.node_id,
      ]);
      const stage = RATE_STAGES[state.stage];
      if (
        elapsed < stage.hours ||
        usefulDomains < stage.useful ||
        effectiveYield < 0.8 ||
        completed.filter((s) => s.outcome === 'error').length / Math.max(1, completed.length) > 0.1 ||
        Number(pending.n) > 0 ||
        block.blocked
      )
        continue;
      const [last] = await rows<{ id: number }>(conn, 'SELECT COALESCE(MAX(id),0) AS id FROM sends');
      const [promoted] = await conn.query(
        "UPDATE collector_rate_nodes SET stage=stage+1,stage_started_at=?,stage_start_send_id=?,previous_useful_per_hour=?,reason=NULL,observation_paused_at=NULL,observation_paused_ms=0 WHERE trial_id=? AND node_id=? AND phase='observing' AND stage=?",
        [now, last.id, usefulPerHour, trial.trial_id, state.node_id, state.stage],
      );
      if (!(promoted as { affectedRows: number }).affectedRows) continue;
      await event(
        conn,
        trial.trial_id,
        state.node_id,
        now,
        state.stage,
        state.stage + 1,
        'promote',
        'elapsed-and-effective-output-qualified',
        metrics,
      );
    }
    await conn.commit();
  } catch (error) {
    await conn.rollback().catch(() => undefined);
    throw error;
  } finally {
    if (locked) await conn.query("SELECT RELEASE_LOCK('traffic-collector-allocator')").catch(() => undefined);
    conn.release();
  }
}

/** Applies both at reservation and at the one-time start permit, including after a rollback. */
export async function collectorRatePolicy(pool: Pick<Pool, 'query'>, config: RunConfig, now = new Date()) {
  // A fully provisioned panel fleet has a separate, explicit pacing policy.
  // Legacy transports and active rate trials keep their original ceilings.
  const fullPanel =
    !config.rateTrial &&
    config.xvfbDir &&
    config.xvfbProfileCount === PROFILE_IDS.length &&
    (config.collectorNode === 'local' || config.xvfbContributors);
  const baseline = {
    hourlyBudget:
      config.distributedCollectors && config.collectorNode
        ? Math.min(config.hourlyBudget, fullPanel ? 5 : COLLECTOR_MAX_HOURLY)
        : config.hourlyBudget,
    minIntervalSeconds:
      config.distributedCollectors && config.collectorNode
        ? Math.max(config.minIntervalSeconds, fullPanel ? 720 : COLLECTOR_MIN_SPACING)
        : config.minIntervalSeconds,
    experiment: null as null | Record<string, unknown>,
  };
  if (!config.rateTrial || !config.distributedCollectors || !config.collectorNode) return baseline;
  const [trial] = await rows<Trial>(pool, trialSql, [config.rateTrial]);
  if (!trial) return baseline;
  const [state] = await rows<NodeState>(pool, stateSql + ' AND node_id=?', [trial.trial_id, config.collectorNode]);
  if (!state) return baseline;
  const samples = await rows<Sample>(pool, sampleSql, [config.collectorNode, trial.started_at]);
  const count = samples.filter((s) => s.trial === trial.trial_id).length;
  const reduced = state.phase === 'reduced';
  const assessed = reduced ? samples.filter((s) => s.id > state.stage_start_send_id) : samples;
  const [backoff] = await rows<{ phase: string }>(pool, 'SELECT phase FROM collector_backoff WHERE node_id=?', [config.collectorNode]);
  const withinPolicy =
    config.hourlyBudget === state.baseline_hourly &&
    config.minIntervalSeconds === state.baseline_spacing &&
    ['observing', 'reduced'].includes(state.phase) &&
    (!!trial.production_at || (now < trial.expires_at && count < state.request_limit)) &&
    !assessed.some(refused);
  const eligible = withinPolicy && (!backoff || backoff.phase === 'closed');
  const stage = eligible ? Math.max(0, Math.min(RATE_STAGES.length - 1, state.stage)) : 0;
  const setting = RATE_STAGES[stage];
  const cohort = samples.filter((s) => s.trial === trial.trial_id && s.id > state.stage_start_send_id && Number(s.stage) === state.stage);
  const completed = cohort.filter((s) => s.outcome !== 'pending');
  const usefulDomains = new Set(completed.filter(useful).map((s) => s.domain)).size;
  const elapsedHours = observationHours(state, now);
  return {
    hourlyBudget: stage ? setting.hourly : Math.min(config.hourlyBudget, state.baseline_hourly, COLLECTOR_MAX_HOURLY),
    minIntervalSeconds: stage ? setting.spacing : Math.max(config.minIntervalSeconds, state.baseline_spacing, COLLECTOR_MIN_SPACING),
    experiment: {
      id: trial.trial_id,
      mode: trial.production_at ? 'production' : 'trial',
      productionAt: trial.production_at ?? null,
      phase: eligible
        ? reduced
          ? 'reduced'
          : 'observing'
        : withinPolicy && reduced
          ? 'recovery-required'
          : state.phase === 'observing'
            ? 'baseline-only'
            : state.phase,
      stage,
      storedStage: state.stage,
      plannedStage: reduced ? state.stage : null,
      promotionFrozen: reduced,
      startedAt: trial.started_at,
      expiresAt: trial.production_at ? null : trial.expires_at,
      originalTrialExpiresAt: trial.expires_at,
      stageStartedAt: state.stage_started_at,
      stageStartSendId: state.stage_start_send_id,
      reason: state.reason,
      progress: {
        observationPaused: !!state.observation_paused_at,
        pausedHours:
          (Number(state.observation_paused_ms) +
            (state.observation_paused_at ? Math.max(0, now.getTime() - state.observation_paused_at.getTime()) : 0)) /
          HOUR,
        attempts: cohort.length,
        completed: completed.length,
        pending: cohort.length - completed.length,
        usefulDomains,
        completedDomains: new Set(completed.filter((s) => s.outcome === 'ok' && !refused(s) && truth(s.complete)).map((s) => s.domain))
          .size,
        effectiveYield: completed.length ? usefulDomains / completed.length : 0,
        elapsedHours,
        usefulPerHour: elapsedHours ? usefulDomains / elapsedHours : 0,
      },
      earliestPromotionAt:
        reduced || state.observation_paused_at
          ? null
          : new Date(state.stage_started_at.getTime() + Number(state.observation_paused_ms) + RATE_STAGES[stage].hours * HOUR),
      requestLimit: trial.production_at ? null : state.request_limit,
      requests: count,
      remaining: trial.production_at ? null : Math.max(0, state.request_limit - count),
      // Production keeps the existing sample metadata for continuity, without a trial budget.
      tagRequests: reduced ? withinPolicy : eligible,
      maxHourly: COLLECTOR_MAX_HOURLY,
      minimumSpacingSeconds: COLLECTOR_MIN_SPACING,
      nextStage: !reduced && stage < RATE_STAGES.length - 1 ? RATE_STAGES[stage + 1] : null,
      advanceRequirements: RATE_STAGES[stage],
      upstreamQuotaScope: 'unconfirmed',
    },
  };
}

export async function rateTrialStatus(pool: Pool, config: RunConfig, now = new Date()) {
  if (!config.rateTrial) return null;
  const [trial] = await rows<Trial>(pool, trialSql, [config.rateTrial]);
  if (!trial) return { id: config.rateTrial, mode: 'trial', phase: 'not-started', started_at: null, expires_at: null, stages: RATE_STAGES };
  return {
    ...trial,
    mode: trial.production_at ? 'production' : 'trial',
    originalTrialExpiresAt: trial.expires_at,
    expires_at: trial.production_at ? null : trial.expires_at,
    phase: !trial.production_at && now >= trial.expires_at ? 'expired' : 'running',
    stages: RATE_STAGES,
    maximumSources: trial.production_at
      ? Number((await rows<{ n: number }>(pool, 'SELECT COUNT(*) AS n FROM collector_rate_nodes WHERE trial_id=?', [trial.trial_id]))[0].n)
      : 3,
    requestLimitPerSource: trial.production_at ? null : 120,
    events: await rows(
      pool,
      'SELECT node_id,at,from_stage,to_stage,action,reason,metrics FROM collector_rate_events WHERE trial_id=? ORDER BY id DESC LIMIT 24',
      [trial.trial_id],
    ),
  };
}
