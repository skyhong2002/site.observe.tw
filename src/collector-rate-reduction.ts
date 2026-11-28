import { RATE_STAGES } from './collector-rate.ts';
import { type Pool, rows } from './db.ts';
import { collectorIds } from './distributed-collectors.ts';
import type { RunConfig } from './scheduler.ts';

/** Explicit operator action: lower the incident rate one stage, never release any gate or backoff. */
export async function reduceRateAfter429(
  pool: Pool,
  config: RunConfig,
  review: { refusals: { node: string; sendId: number }[]; expectedLastSendId: number; apply?: boolean; now?: Date },
) {
  const now = review.now ?? new Date();
  const conn = await pool.getConnection();
  let locked = false;
  try {
    const [lock] = await rows<{ got: number }>(conn, "SELECT GET_LOCK('traffic-collector-allocator',10) AS got");
    if (lock.got !== 1) throw Error('rate reduction: allocator busy');
    locked = true;
    if (!review.apply) await conn.query('SET TRANSACTION READ ONLY');
    await conn.beginTransaction();
    const require = (ok: unknown, reason: string) => {
      if (!ok) throw Error(`rate reduction: ${reason}`);
    };
    require(config.distributedCollectors && config.rateTrial, 'active trial required');
    require(review.refusals.length > 0 &&
      new Set(review.refusals.map((r) => r.node)).size === review.refusals.length, 'unique sources required');
    const [control] = await rows<{ mode: string; expires_at: Date }>(conn, 'SELECT mode,expires_at FROM collector_control WHERE id=1');
    const [trial] = await rows<{ trial_id: string; started_at: Date; expires_at: Date }>(
      conn,
      'SELECT trial_id,started_at,expires_at FROM collector_rate_trials WHERE trial_id=?',
      [config.rateTrial],
    );
    require(control?.mode === 'distributed' && control.expires_at > now && trial?.expires_at > now, 'trial expired or mode changed');
    const [last] = await rows<{ id: number; pending: number }>(
      conn,
      "SELECT COALESCE(MAX(id),0) AS id,COALESCE(SUM(outcome='pending'),0) AS pending FROM sends",
    );
    require(last.id === review.expectedLastSendId && Number(last.pending) === 0, 'send snapshot changed or pending work exists');
    const reductions = [];
    for (const input of review.refusals) {
      require(collectorIds().includes(input.node), 'source is retired or unavailable');
      const [send] = await rows<{
        id: number;
        node_id: string;
        http_status: number;
        outcome: string;
        at: Date;
        trial: string;
        stage: string;
      }>(
        conn,
        `SELECT id,node_id,http_status,outcome,at,JSON_VALUE(response_meta,'$.rateTrialId') AS trial,JSON_VALUE(response_meta,'$.rateStage') AS stage FROM sends WHERE id=?`,
        [input.sendId],
      );
      require(send?.node_id === input.node &&
        send.http_status === 429 &&
        send.outcome === 'refused' &&
        send.trial === trial.trial_id, 'confirmed trial HTTP429 required');
      const [latest] = await rows<{ id: number }>(
        conn,
        "SELECT MAX(id) AS id FROM sends WHERE node_id=? AND (outcome='refused' OR http_status IN (401,403,429) OR JSON_VALUE(response_meta,'$.reason')='quota-exceeded' OR JSON_VALUE(response_meta,'$.quotaExceeded') IN ('true','1') OR JSON_VALUE(response_meta,'$.exceeded') IN ('true','1'))",
        [input.node],
      );
      require(latest?.id === send.id, 'newer refusal requires another review');
      const from = Number(send.stage),
        to = from - 1;
      require(Number.isInteger(from) && from > 0 && from <= RATE_STAGES.length, 'incident stage must be above baseline');
      const [state] = await rows<{ phase: string; stage: number; reason: string; request_limit: number }>(
        conn,
        'SELECT phase,stage,reason,request_limit FROM collector_rate_nodes WHERE trial_id=? AND node_id=?',
        [trial.trial_id, input.node],
      );
      require(state?.phase === 'frozen' && state.stage === 0 && state.reason === 'provider-refusal', 'expected refusal freeze changed');
      const [usage] = await rows<{ n: number }>(
        conn,
        "SELECT COUNT(*) AS n FROM sends WHERE node_id=? AND JSON_VALUE(response_meta,'$.rateTrialId')=?",
        [input.node, trial.trial_id],
      );
      require(Number(usage.n) < state.request_limit, 'trial budget exhausted');
      reductions.push({
        node: input.node,
        refusalSendId: send.id,
        fromStage: from,
        toStage: to,
        ...RATE_STAGES[to],
        requests: Number(usage.n),
        remaining: state.request_limit - Number(usage.n),
      });
    }
    if (review.apply)
      for (const r of reductions) {
        await conn.query(
          "UPDATE collector_rate_nodes SET phase='reduced',stage=?,stage_started_at=?,stage_start_send_id=?,previous_useful_per_hour=NULL,reason='operator-429-step-down',ended_at=NULL,observation_paused_at=NULL,observation_paused_ms=0 WHERE trial_id=? AND node_id=?",
          [r.toStage, now, last.id, trial.trial_id, r.node],
        );
        await conn.query(
          'INSERT INTO collector_rate_events(trial_id,node_id,at,from_stage,to_stage,action,reason,metrics) VALUES (?,?,?,?,?,?,?,?)',
          [
            trial.trial_id,
            r.node,
            now,
            r.fromStage,
            r.toStage,
            'reduce',
            'operator-429-step-down',
            JSON.stringify({ refusalSendId: r.refusalSendId, trialRequests: r.requests, remaining: r.remaining }),
          ],
        );
      }
    await conn.commit();
    return {
      applied: !!review.apply,
      at: now,
      trialId: trial.trial_id,
      expiresAt: trial.expires_at,
      snapshotSendId: last.id,
      reductions,
      backoffAndHoldsPreserved: true,
      recoveryRequired: true,
      promotionFrozen: true,
    };
  } catch (e) {
    await conn.rollback().catch(() => undefined);
    throw e;
  } finally {
    if (locked) await conn.query("SELECT RELEASE_LOCK('traffic-collector-allocator')").catch(() => undefined);
    conn.release();
  }
}
