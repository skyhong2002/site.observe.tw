import { type Pool, rows } from './db.ts';
import type { RunConfig } from './scheduler.ts';

/** Explicit review of the old correlation heuristic; never clears provider/node/group backoff. */
export async function reviewIndependentPacing(
  pool: Pool,
  config: RunConfig,
  review: { expectedLastSendId: number; expectedHoldAt: string; apply?: boolean; now?: Date },
) {
  const now = review.now ?? new Date(),
    conn = await pool.getConnection();
  let locked = false;
  try {
    const [lock] = await rows<{ got: number }>(conn, "SELECT GET_LOCK('traffic-collector-allocator',10) AS got");
    if (lock.got !== 1) throw Error('pacing review: allocator busy');
    locked = true;
    if (!review.apply) await conn.query('SET TRANSACTION READ ONLY');
    await conn.beginTransaction();
    const require = (ok: unknown, message: string) => {
      if (!ok) throw Error('pacing review: ' + message);
    };
    const [control] = await rows<{ mode: string; expires_at: Date }>(conn, 'SELECT mode,expires_at FROM collector_control WHERE id=1');
    require(config.distributedCollectors &&
      config.rateTrial &&
      control?.mode === 'distributed' &&
      control.expires_at > now, 'active unexpired trial required');
    const [last] = await rows<{ id: number; pending: number }>(
      conn,
      "SELECT COALESCE(MAX(id),0) AS id,SUM(outcome='pending') AS pending FROM sends",
    );
    require(last.id === review.expectedLastSendId && !Number(last.pending), 'send cursor changed or pending work');
    const [hold] = await rows<{ scope_id: string; reason: string; until_at: Date | null; created_at: Date }>(
      conn,
      "SELECT scope_id,reason,until_at,created_at FROM collector_holds WHERE scope_id='all' AND cleared_at IS NULL",
    );
    require(hold?.reason === 'correlated-node-refusals-review' &&
      hold.created_at.toISOString() === review.expectedHoldAt, 'exact correlation hold required');
    const [groups] = await rows<{ n: number }>(conn, 'SELECT COUNT(*) AS n FROM collector_groups');
    require(Number(groups.n) === 0, 'known shared groups require their own review');
    const evidence = await rows<{ id: number; node_id: string; http_status: number }>(
      conn,
      "SELECT id,node_id,http_status FROM sends WHERE outcome='refused' AND at>=? AND at<=?",
      [new Date(hold.created_at.getTime() - 3600000), new Date(hold.created_at.getTime() + 1000)],
    );
    require(new Set(evidence.map((e) => e.node_id)).size >= 2 &&
      evidence.every((e) => e.node_id && e.http_status === 429), 'node-attributed HTTP429 evidence required');
    const backoffs = await rows<{ node_id: string; phase: string; provider_retry_at: Date | null; next_attempt_at: Date | null }>(
      conn,
      'SELECT node_id,phase,provider_retry_at,next_attempt_at FROM collector_backoff',
    );
    require(evidence.every((e) =>
      backoffs.some((b) => b.node_id === e.node_id && b.phase !== 'closed'),
    ), 'each refused source must retain recovery');
    const states = await rows<{
      node_id: string;
      phase: string;
      stage: number;
      stage_started_at: Date;
      stage_start_send_id: number;
      ended_at: Date | null;
      reason: string;
      previous_useful_per_hour: number | null;
    }>(
      conn,
      'SELECT node_id,phase,stage,stage_started_at,stage_start_send_id,ended_at,reason,previous_useful_per_hour FROM collector_rate_nodes WHERE trial_id=?',
      [config.rateTrial],
    );
    const corrections = [];
    for (const s of states) {
      let restoreStage: number | null = null;
      if (s.phase === 'frozen' && s.reason === 'effective-output-declined' && s.ended_at && s.ended_at > hold.created_at) {
        require(!evidence.some((e) => e.node_id === s.node_id) &&
          !backoffs.some(
            (b) => b.node_id === s.node_id && b.phase !== 'closed',
          ), 'a refused source cannot use an observation correction to skip its recovery');
        const [event] = await rows<{ from_stage: number }>(
          conn,
          "SELECT from_stage FROM collector_rate_events WHERE trial_id=? AND node_id=? AND action='freeze' AND reason='effective-output-declined' ORDER BY id DESC LIMIT 1",
          [config.rateTrial, s.node_id],
        );
        const [sample] = await rows<{ completed: number; useful: number; after_hold: number }>(
          conn,
          `SELECT COUNT(*) AS completed,COUNT(DISTINCT IF(outcome='ok' AND (JSON_VALUE(response_meta,'$.targetFieldsAdded')>0 OR JSON_VALUE(response_meta,'$.targetBecameComplete') IN ('true','1')),domain,NULL)) AS useful,SUM(at>?) AS after_hold FROM sends WHERE node_id=? AND id>? AND outcome<>'pending' AND JSON_VALUE(response_meta,'$.rateTrialId')=?`,
          [hold.created_at, s.node_id, s.stage_start_send_id, config.rateTrial],
        );
        const hours = (hold.created_at.getTime() - s.stage_started_at.getTime()) / 3600000;
        require(sample &&
          sample.completed >= 6 &&
          !Number(sample.after_hold) &&
          sample.useful / sample.completed >= 0.8 &&
          hours > 0 &&
          sample.useful / hours >= Number(s.previous_useful_per_hour) * 0.9, 'frozen source does not qualify for blocked-clock correction');
        require(event && event.from_stage > 0 && event.from_stage <= 3, 'original stage evidence missing');
        restoreStage = event.from_stage;
      }
      if (['observing', 'reduced'].includes(s.phase) || restoreStage !== null) {
        const pausedAt = new Date(Math.max(s.stage_started_at.getTime(), hold.created_at.getTime()));
        corrections.push({ node: s.node_id, pausedAt, restoreStage });
        if (review.apply) {
          await conn.query(
            'UPDATE collector_rate_nodes SET observation_paused_at=? WHERE trial_id=? AND node_id=? AND observation_paused_at IS NULL',
            [pausedAt, config.rateTrial, s.node_id],
          );
          if (restoreStage !== null)
            await conn.query(
              "UPDATE collector_rate_nodes SET phase='observing',stage=?,ended_at=NULL,reason='blocked-clock-corrected' WHERE trial_id=? AND node_id=?",
              [restoreStage, config.rateTrial, s.node_id],
            );
          await conn.query(
            'INSERT INTO collector_rate_events(trial_id,node_id,at,from_stage,to_stage,action,reason,metrics) VALUES (?,?,?,?,?,?,?,?)',
            [
              config.rateTrial,
              s.node_id,
              now,
              s.stage,
              restoreStage ?? s.stage,
              'review',
              'independent-node-pacing',
              JSON.stringify({ excludedBlockedSeconds: Math.floor((now.getTime() - pausedAt.getTime()) / 1000), holdCleared: 1 }),
            ],
          );
        }
      }
    }
    if (review.apply)
      await conn.query(
        "UPDATE collector_holds SET cleared_at=? WHERE scope_id='all' AND reason='correlated-node-refusals-review' AND cleared_at IS NULL AND created_at=?",
        [now, hold.created_at],
      );
    await conn.commit();
    return {
      applied: !!review.apply,
      at: now,
      hold,
      evidence,
      corrections,
      backoffsPreserved: true,
      trialId: config.rateTrial,
      expiresAt: control.expires_at,
    };
  } catch (e) {
    await conn.rollback().catch(() => undefined);
    throw e;
  } finally {
    if (locked) await conn.query("SELECT RELEASE_LOCK('traffic-collector-allocator')").catch(() => undefined);
    conn.release();
  }
}
