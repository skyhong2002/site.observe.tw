import { RATE_STAGES } from './collector-rate.ts';
import { type Pool, rows } from './db.ts';
import { collectorControl, collectorEnabled, collectorIds } from './distributed-collectors.ts';
import type { RunConfig } from './scheduler.ts';

/** A new operator-authorized trial, never an extension/reset of a previous trial or its protections. */
export async function startCollectorRateTrial(
  pool: Pool,
  config: RunConfig,
  options: { trialId: string; previousTrialId: string; nodes: string[]; expectedLastSendId: number; apply?: boolean; now?: Date },
) {
  const conn = await pool.getConnection();
  let locked = false;
  try {
    const [lock] = await rows<{ got: number }>(conn, "SELECT GET_LOCK('traffic-collector-allocator',10) AS got");
    if (lock.got !== 1) throw Error('rate start: allocator busy');
    locked = true;
    if (!options.apply) await conn.query('SET TRANSACTION READ ONLY');
    await conn.beginTransaction();
    const db = conn as unknown as Pool;
    const now = options.now ?? new Date();
    const require = (ok: unknown, message: string) => {
      if (!ok) throw Error('rate start: ' + message);
    };
    require(config.distributedCollectors &&
      config.adaptiveBackoff &&
      config.rateTrial === options.previousTrialId, 'previous trial configuration changed');
    require(config.budget > 0 &&
      config.hourlyBudget === 2 &&
      config.minIntervalSeconds === 2000 &&
      config.weeklyBudget !== 0, 'reviewed baseline required');
    require(/^[a-zA-Z0-9_-]{1,64}$/.test(options.trialId) && options.trialId !== options.previousTrialId, 'distinct new trial ID required');
    const control = await collectorControl(db);
    require(control?.mode === 'distributed' && control.continuous_at, 'continuous distributed dispatch required');
    const active = [];
    for (const node of collectorIds()) if (await collectorEnabled(db, node)) active.push(node);
    require(options.nodes.length > 0 &&
      options.nodes.length <= 3 &&
      new Set(options.nodes).size === options.nodes.length &&
      [...options.nodes].sort().join(',') === active.sort().join(','), 'exact existing active sources required');
    const [previous] = await rows<{ trial_id: string; started_at: Date; expires_at: Date }>(
      conn,
      'SELECT trial_id,started_at,expires_at FROM collector_rate_trials WHERE trial_id=?',
      [options.previousTrialId],
    );
    require(previous && previous.expires_at <= now, 'previous trial must have expired');
    require((
      await rows(conn, 'SELECT trial_id FROM collector_rate_trials WHERE trial_id=? OR expires_at>? OR production_at IS NOT NULL', [
        options.trialId,
        now,
      ])
    ).length === 0, 'trial already exists or another trial is unexpired');
    const [last] = await rows<{ id: number; pending: number }>(
      conn,
      "SELECT COALESCE(MAX(id),0) AS id,COALESCE(SUM(outcome='pending'),0) AS pending FROM sends",
    );
    require(last.id === options.expectedLastSendId && Number(last.pending) === 0, 'send cursor changed or pending work');
    const [worker] = await rows<{ at: Date | null }>(conn, 'SELECT MAX(started_at) AS at FROM runs WHERE started_at<=?', [now]);
    require(worker.at && now.getTime() - worker.at.getTime() <= 3 * 3600000, 'worker heartbeat stale');
    for (const node of active) {
      if (node !== 'local')
        require((
          await rows(conn, 'SELECT source_node FROM contributor_nodes WHERE source_node=? AND last_seen_at>?', [
            node,
            new Date(now.getTime() - 60000),
          ])
        ).length > 0, 'source heartbeat stale: ' + node);
      const [backoff] = await rows<{ phase: string; provider_retry_at: Date | null; next_attempt_at: Date | null }>(
        conn,
        'SELECT phase,provider_retry_at,next_attempt_at FROM collector_backoff WHERE node_id=?',
        [node],
      );
      require(!backoff ||
        (backoff.phase === 'closed' &&
          (!backoff.provider_retry_at || backoff.provider_retry_at <= now) &&
          (!backoff.next_attempt_at || backoff.next_attempt_at <= now)), 'source recovery still required: ' + node);
      const holds = await rows(
        conn,
        `SELECT scope_id FROM collector_holds WHERE cleared_at IS NULL AND
        (scope_id='all' OR scope_id IN (SELECT CONCAT('group:',group_id) FROM collector_groups WHERE node_id=?))`,
        [node],
      );
      require(!holds.length, 'shared hold still requires review: ' + node);
    }
    const expiresAt = new Date(now.getTime() + 48 * 3600000);
    if (options.apply) {
      await conn.query('INSERT INTO collector_rate_trials(trial_id,started_at,expires_at) VALUES (?,?,?)', [
        options.trialId,
        now,
        expiresAt,
      ]);
      for (const node of active) {
        await conn.query(
          'INSERT INTO collector_rate_nodes(trial_id,node_id,stage_started_at,stage_start_send_id,baseline_hourly,baseline_spacing,request_limit) VALUES (?,?,?,?,2,2000,120)',
          [options.trialId, node, now, last.id],
        );
        await conn.query(
          "INSERT INTO collector_rate_events(trial_id,node_id,at,from_stage,to_stage,action,reason) VALUES (?,?,?,0,0,'start','operator-new-bounded-trial')",
          [options.trialId, node, now],
        );
      }
    }
    await conn.commit();
    return {
      applied: !!options.apply,
      previousTrial: previous,
      trialId: options.trialId,
      startedAt: now,
      expiresAt,
      nodes: active,
      snapshotSendId: last.id,
      stages: RATE_STAGES,
      requestLimitPerSource: 120,
      originalCanaryExpiresAt: control.expires_at,
      continuousAt: control.continuous_at,
      normalDispatchContinuesAfterExpiry: true,
      historyAndProtectionsPreserved: true,
    };
  } catch (e) {
    await conn.rollback().catch(() => undefined);
    throw e;
  } finally {
    if (locked) await conn.query("SELECT RELEASE_LOCK('traffic-collector-allocator')").catch(() => undefined);
    conn.release();
  }
}
