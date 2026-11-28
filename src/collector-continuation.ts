import { type Pool, rows } from './db.ts';

/** Explicit authorization for ongoing baseline dispatch; bounded trials keep their original expiry. */
export async function continueCollectorDispatch(pool: Pool, options: { expectedExpiresAt: string; apply?: boolean; now?: Date }) {
  const conn = await pool.getConnection();
  let locked = false;
  try {
    const [lock] = await rows<{ got: number }>(conn, "SELECT GET_LOCK('traffic-collector-allocator',10) AS got");
    if (lock.got !== 1) throw Error('continuation: allocator busy');
    locked = true;
    if (!options.apply) await conn.query('SET TRANSACTION READ ONLY');
    await conn.beginTransaction();
    const [control] = await rows<{
      mode: string;
      activated_at: Date | null;
      expires_at: Date | null;
      promoted_at: Date | null;
      continuous_at: Date | null;
    }>(conn, 'SELECT mode,activated_at,expires_at,promoted_at,continuous_at FROM collector_control WHERE id=1');
    if (control?.mode !== 'distributed' || control.expires_at?.toISOString() !== options.expectedExpiresAt)
      throw Error('continuation: distributed mode and exact original expiry required');
    const continuousAt = control.continuous_at ?? options.now ?? new Date();
    if (options.apply && !control.continuous_at)
      await conn.query('UPDATE collector_control SET continuous_at=? WHERE id=1 AND continuous_at IS NULL', [continuousAt]);
    await conn.commit();
    return {
      applied: !!options.apply,
      previous: control,
      continuousAt,
      dispatchExpiresAt: null,
      originalExpiresAt: control.expires_at,
      trialExpiryPreserved: true,
      protectionsPreserved: true,
    };
  } catch (e) {
    await conn.rollback().catch(() => undefined);
    throw e;
  } finally {
    if (locked) await conn.query("SELECT RELEASE_LOCK('traffic-collector-allocator')").catch(() => undefined);
    conn.release();
  }
}
