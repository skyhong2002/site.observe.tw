import { type Pool, rows } from './db.ts';
import { collectorControl, collectorEnabled, collectorIds } from './distributed-collectors.ts';
import type { RunConfig } from './scheduler.ts';

/** Explicit one-source enrollment; existing production samples and all dispatch restrictions survive. */
export async function enrollProductionCollector(
  pool: Pool,
  config: RunConfig,
  options: { node: string; existingNodes: string[]; expectedLastSendId: number; apply?: boolean; now?: Date },
) {
  const conn = await pool.getConnection();
  let locked = false;
  try {
    const [lock] = await rows<{ got: number }>(conn, "SELECT GET_LOCK('traffic-collector-allocator',10) AS got");
    if (lock.got !== 1) throw Error('collector enrollment: allocator busy');
    locked = true;
    if (!options.apply) await conn.query('SET TRANSACTION READ ONLY');
    await conn.beginTransaction();
    const require = (ok: unknown, message: string) => {
      if (!ok) throw Error('collector enrollment: ' + message);
    };
    require(config.distributedCollectors &&
      config.adaptiveBackoff &&
      config.rateTrial &&
      config.hourlyBudget === 2 &&
      config.minIntervalSeconds === 2000, 'production configuration and reviewed baseline required');
    require(/^[a-z0-9][a-z0-9._-]{0,63}$/.test(options.node) &&
      options.node !== 'local' &&
      !options.existingNodes.includes(options.node), 'a distinct contributor source required');
    const db = conn as unknown as Pool;
    const control = await collectorControl(db);
    require(control?.mode === 'distributed' && control.continuous_at && control.promoted_at, 'continuous distributed production required');
    const [policy] = await rows<{ production_at: Date | null }>(conn, 'SELECT production_at FROM collector_rate_trials WHERE trial_id=?', [
      config.rateTrial,
    ]);
    require(policy?.production_at, 'selected policy must already be production');
    const states = await rows<{ node_id: string }>(conn, 'SELECT node_id FROM collector_rate_nodes WHERE trial_id=? ORDER BY node_id', [
      config.rateTrial,
    ]);
    const same = (a: string[], b: string[]) => [...a].sort().join(',') === [...b].sort().join(',');
    require(options.existingNodes.length > 0 &&
      new Set(options.existingNodes).size === options.existingNodes.length &&
      same(
        states.map((s) => s.node_id),
        options.existingNodes,
      ), 'existing policy source snapshot changed');
    const active: string[] = [];
    for (const node of collectorIds()) if (await collectorEnabled(db, node)) active.push(node);
    require(same(active, [...options.existingNodes, options.node]), 'exactly one newly configured active source required');
    const [history] = await rows<{ n: number }>(
      conn,
      `SELECT (SELECT COUNT(*) FROM collector_rate_nodes WHERE node_id=?) +
       (SELECT COUNT(*) FROM sends WHERE node_id=?) +
       (SELECT COUNT(*) FROM contributor_jobs WHERE source_node=?) +
       (SELECT COUNT(*) FROM collector_backoff WHERE node_id=?) AS n`,
      [options.node, options.node, options.node, options.node],
    );
    require(Number(history.n) === 0, 'source has historical activity; cannot reset or reuse a retired source');
    const [last] = await rows<{ id: number; pending: number }>(
      conn,
      "SELECT COALESCE(MAX(id),0) AS id,COALESCE(SUM(outcome='pending'),0) AS pending FROM sends",
    );
    require(last.id === options.expectedLastSendId && Number(last.pending) === 0, 'send cursor changed or pending work');
    const now = options.now ?? new Date();
    if (options.apply) {
      await conn.query(
        'INSERT INTO collector_rate_nodes(trial_id,node_id,stage_started_at,stage_start_send_id,baseline_hourly,baseline_spacing) VALUES (?,?,?,?,2,2000)',
        [config.rateTrial, options.node, now, last.id],
      );
      await conn.query(
        "INSERT INTO collector_rate_events(trial_id,node_id,at,from_stage,to_stage,action,reason) VALUES (?,?,?,0,0,'enroll','operator-new-production-source')",
        [config.rateTrial, options.node, now],
      );
    }
    await conn.commit();
    return {
      applied: !!options.apply,
      policyId: config.rateTrial,
      node: options.node,
      at: now,
      stage: 0,
      hourly: 2,
      minIntervalSeconds: 2000,
      snapshotSendId: last.id,
      existingNodes: options.existingNodes,
      existingSamplesAndProtectionsPreserved: true,
    };
  } catch (error) {
    await conn.rollback().catch(() => undefined);
    throw error;
  } finally {
    if (locked) await conn.query("SELECT RELEASE_LOCK('traffic-collector-allocator')").catch(() => undefined);
    conn.release();
  }
}
