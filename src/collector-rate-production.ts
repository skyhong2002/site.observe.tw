import { COLLECTOR_MAX_HOURLY, COLLECTOR_MIN_SPACING } from './collector-rate.ts';
import { type Pool, rows } from './db.ts';
import { collectorControl, collectorEnabled, collectorIds } from './distributed-collectors.ts';
import type { RunConfig } from './scheduler.ts';

/** Explicitly adopt the selected policy; never resets samples, stages, usage or recovery. */
export async function adoptCollectorRateProduction(
  pool: Pool,
  config: RunConfig,
  options: { trialId: string; expectedLastSendId: number; nodes: string[]; apply?: boolean; now?: Date },
) {
  const conn = await pool.getConnection();
  let locked = false;
  try {
    const [lock] = await rows<{ got: number }>(conn, "SELECT GET_LOCK('traffic-collector-allocator',10) AS got");
    if (lock.got !== 1) throw Error('rate production: allocator busy');
    locked = true;
    if (!options.apply) await conn.query('SET TRANSACTION READ ONLY');
    await conn.beginTransaction();
    const db = conn as unknown as Pool;
    const now = options.now ?? new Date();
    const require = (ok: unknown, message: string) => {
      if (!ok) throw Error('rate production: ' + message);
    };
    require(config.distributedCollectors &&
      config.adaptiveBackoff &&
      config.rateTrial === options.trialId, 'exact selected policy and adaptive backoff required');
    require(config.budget > 0 &&
      config.hourlyBudget === 2 &&
      config.minIntervalSeconds === 2000 &&
      config.weeklyBudget !== 0, 'reviewed baseline required');
    const control = await collectorControl(db);
    require(control?.mode === 'distributed' && control.continuous_at, 'continuous distributed dispatch required');
    const [trial] = await rows<{ trial_id: string; started_at: Date; expires_at: Date; production_at: Date | null }>(
      conn,
      'SELECT trial_id,started_at,expires_at,production_at FROM collector_rate_trials WHERE trial_id=?',
      [options.trialId],
    );
    require(trial &&
      !trial.production_at &&
      trial.expires_at > now, 'selected unexpired trial required; already adopted policies cannot restart');
    const active = [];
    for (const node of collectorIds()) if (await collectorEnabled(db, node)) active.push(node);
    require(options.nodes.length > 0 &&
      options.nodes.length <= 3 &&
      new Set(options.nodes).size === options.nodes.length &&
      [...options.nodes].sort().join(',') === active.sort().join(','), 'exact existing active sources required');
    const states = await rows<{ node_id: string; stage: number }>(
      conn,
      'SELECT node_id,stage FROM collector_rate_nodes WHERE trial_id=? ORDER BY node_id',
      [trial.trial_id],
    );
    require(states
      .map((s) => s.node_id)
      .sort()
      .join(',') === active.sort().join(','), 'policy sources changed');
    const [last] = await rows<{ id: number; pending: number }>(
      conn,
      "SELECT COALESCE(MAX(id),0) AS id,COALESCE(SUM(outcome='pending'),0) AS pending FROM sends",
    );
    require(last.id === options.expectedLastSendId && Number(last.pending) === 0, 'send cursor changed or pending work');
    if (options.apply) {
      await conn.query('UPDATE collector_rate_trials SET production_at=? WHERE trial_id=? AND production_at IS NULL', [
        now,
        trial.trial_id,
      ]);
      for (const state of states)
        await conn.query(
          "INSERT INTO collector_rate_events(trial_id,node_id,at,from_stage,to_stage,action,reason) VALUES (?,?,?,?,?,'adopt','operator-production-adoption')",
          [trial.trial_id, state.node_id, now, state.stage, state.stage],
        );
    }
    await conn.commit();
    return {
      applied: !!options.apply,
      policyId: trial.trial_id,
      productionAt: now,
      originalTrial: trial,
      nodes: active,
      snapshotSendId: last.id,
      expiresAt: null,
      requestLimitPerSource: null,
      maxHourly: COLLECTOR_MAX_HOURLY,
      minimumSpacingSeconds: COLLECTOR_MIN_SPACING,
      stagesAndSamplesPreserved: true,
      protectionsPreserved: true,
    };
  } catch (error) {
    await conn.rollback().catch(() => undefined);
    throw error;
  } finally {
    if (locked) await conn.query("SELECT RELEASE_LOCK('traffic-collector-allocator')").catch(() => undefined);
    conn.release();
  }
}
