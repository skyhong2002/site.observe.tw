import { type Pool, rows } from './db.ts';
import { collectorIds } from './distributed-collectors.ts';
import type { RunConfig } from './scheduler.ts';

interface Review {
  retiredNode: string;
  expectedLastRefusalId: number;
  expectedLastSendId: number;
  apply?: boolean;
  now?: Date;
}

/** Explicit operator review only. The automatic legacy drain remains conservative. */
export async function reviewLegacyScope(pool: Pool, config: RunConfig, review: Review) {
  const now = review.now ?? new Date();
  const conn = await pool.getConnection();
  let locked = false;
  try {
    const [lock] = await rows<{ got: number }>(conn, "SELECT GET_LOCK('traffic-similarweb',10) AS got");
    if (lock.got !== 1) throw Error('review: worker lock unavailable');
    locked = true;
    if (!review.apply) await conn.query('SET TRANSACTION READ ONLY');
    await conn.beginTransaction();
    const require = (condition: unknown, reason: string) => {
      if (!condition) throw Error(`review: ${reason}`);
    };
    const activeNodes = (process.env.TRAFFIC_COLLECTOR_CANARY_NODES ?? 'local,sky-mini').split(',').filter(Boolean);
    require(config.distributedCollectors && config.adaptiveBackoff, 'distributed adaptive policy required');
    require(!collectorIds().includes(review.retiredNode), 'refused source must remain retired');
    require(activeNodes.length >= 2 &&
      activeNodes.length <= 3 &&
      new Set(activeNodes).size === activeNodes.length &&
      activeNodes.every((n) => collectorIds().includes(n)), 'explicit registered canary of two or three healthy sources required');
    const [control] = await rows<{ mode: string }>(conn, 'SELECT mode FROM collector_control WHERE id=1');
    require(control?.mode === 'legacy-drain', 'legacy drain required; review cannot reset an active canary');
    const [legacy] = await rows<{
      phase: string;
      refusals: number;
      successes: number;
      http_status: number | null;
      retry_source: string | null;
      next_attempt_at: Date | null;
      provider_retry_at: Date | null;
      last_refused_at: Date | null;
      updated_at: Date;
    }>(
      conn,
      'SELECT phase,refusals,successes,http_status,retry_source,next_attempt_at,provider_retry_at,last_refused_at,updated_at FROM similarweb_backoff WHERE id=1',
    );
    require(legacy &&
      legacy.phase !== 'closed' &&
      legacy.http_status === 403 &&
      !legacy.provider_retry_at &&
      Number(legacy.refusals) === 0, 'only attributable 403 without quota streak or provider deadline is reviewable');
    require(legacy.last_refused_at &&
      now.getTime() - legacy.last_refused_at.getTime() >= 0 &&
      now.getTime() - legacy.last_refused_at.getTime() < 86400000, 'recent refusal evidence required');
    const [last] = await rows<{ id: number }>(conn, 'SELECT MAX(id) AS id FROM sends');
    require(Number(last.id) === review.expectedLastSendId, 'send snapshot changed');
    const [pending] = await rows<{ n: number }>(conn, "SELECT COUNT(*) AS n FROM sends WHERE outcome='pending'");
    require(Number(pending.n) === 0, 'pending sends must drain');
    const [jobs] = await rows<{ n: number }>(
      conn,
      'SELECT COUNT(*) AS n FROM contributor_jobs WHERE consumed_at IS NULL AND expires_at>?',
      [now],
    );
    require(Number(jobs.n) === 0, 'live contributor jobs must drain');
    const [holds] = await rows<{ n: number }>(conn, 'SELECT COUNT(*) AS n FROM collector_holds WHERE cleared_at IS NULL');
    const [groups] = await rows<{ n: number }>(conn, 'SELECT COUNT(*) AS n FROM collector_groups');
    require(Number(holds.n) === 0 && Number(groups.n) === 0, 'shared holds or known groups require separate review');
    const existing = await rows(conn, 'SELECT node_id FROM collector_backoff');
    require(existing.length === 0, 'existing node recovery must not be overwritten');
    const refusals = await rows<{
      id: number;
      domain: string;
      at: Date;
      node_id: string | null;
      job_source: string | null;
      http_status: number;
      reason: string | null;
      quota: string | null;
      exceeded: string | null;
      retry_after: string | null;
    }>(
      conn,
      `SELECT s.id,s.domain,s.at,s.node_id,j.source_node AS job_source,s.http_status,
      JSON_VALUE(s.response_meta,'$.reason') AS reason,JSON_VALUE(s.response_meta,'$.quotaExceeded') AS quota,
      JSON_VALUE(s.response_meta,'$.exceeded') AS exceeded,JSON_VALUE(s.response_meta,'$."retry-after"') AS retry_after
      FROM sends s LEFT JOIN contributor_jobs j ON j.send_id=s.id
      WHERE s.at>=? AND (s.outcome='refused' OR s.http_status IN (401,403,429)
        OR JSON_VALUE(s.response_meta,'$.reason')='quota-exceeded'
        OR JSON_VALUE(s.response_meta,'$.quotaExceeded') IN ('true','1')
        OR JSON_VALUE(s.response_meta,'$.exceeded') IN ('true','1')) ORDER BY s.id`,
      [new Date(legacy.last_refused_at!.getTime() - 86400000)],
    );
    const latest = refusals.at(-1);
    require(latest?.id === review.expectedLastRefusalId &&
      latest.at.getTime() === legacy.last_refused_at!.getTime(), 'legacy state must match reviewed refusal');
    require(refusals.every(
      (r) =>
        r.node_id === review.retiredNode &&
        r.job_source === review.retiredNode &&
        r.http_status === 403 &&
        r.reason !== 'quota-exceeded' &&
        !['true', '1'].includes(String(r.quota)) &&
        !['true', '1'].includes(String(r.exceeded)) &&
        !r.retry_after,
    ), 'unknown, conflicting, quota or multi-source refusal must retain legacy drain');
    const successEvidence = await rows<{ node_id: string; id: number; at: Date }>(
      conn,
      `SELECT node_id,MAX(id) AS id,MAX(at) AS at FROM sends WHERE at>? AND at<=? AND outcome='ok' AND http_status=200
      AND COALESCE(JSON_VALUE(response_meta,'$.reason'),'') NOT IN ('quota-exceeded','no-data')
      AND COALESCE(JSON_VALUE(response_meta,'$.quotaExceeded'),'false') NOT IN ('true','1')
      AND COALESCE(JSON_VALUE(response_meta,'$.exceeded'),'false') NOT IN ('true','1') GROUP BY node_id`,
      [refusals[0].at, now],
    );
    require(activeNodes.every((n) =>
      successEvidence.some((s) => s.node_id === n),
    ), 'every active source needs an actual saved success after this incident began');
    const claims = await rows<{ domain: string; node_id: string }>(
      conn,
      'SELECT domain,node_id FROM collector_claims WHERE domain IN (?)',
      [refusals.map((r) => r.domain)],
    );
    require(claims.every((c) => c.node_id === review.retiredNode), 'refused domain already owned by another source');
    const expiresAt = new Date(now.getTime() + 48 * 3600000);
    const plan = {
      reviewedAt: now,
      applied: !!review.apply,
      retiredNode: review.retiredNode,
      activeNodes,
      legacyPreserved: legacy,
      reviewedRefusals: refusals,
      successEvidence,
      activatedAt: now,
      expiresAt,
      classification: 'attributed-retired-node-403; shared upstream quota remains unconfirmed',
    };
    if (review.apply) {
      // Other sources' successes cannot recover the retired source. Preserve its refusal and deadline.
      await conn.query(
        `INSERT INTO collector_backoff(node_id,phase,refusals,successes,http_status,retry_source,next_attempt_at,provider_retry_at,last_refused_at,updated_at)
        VALUES (?,'open',?,0,403,'scoped-legacy-refusal',?,?,?,?)`,
        [review.retiredNode, legacy.refusals, legacy.next_attempt_at, legacy.provider_retry_at, legacy.last_refused_at, now],
      );
      for (const refusal of refusals)
        await conn.query(
          `INSERT INTO collector_claims(domain,node_id,send_id,until_at,affinity) VALUES (?,?,?,?,1)
          ON DUPLICATE KEY UPDATE node_id=VALUES(node_id),send_id=VALUES(send_id),until_at=GREATEST(until_at,VALUES(until_at)),affinity=1`,
          [
            refusal.domain,
            review.retiredNode,
            refusal.id,
            new Date(Math.max(refusal.at.getTime() + 86400000, legacy.next_attempt_at?.getTime() ?? 0)),
          ],
        );
      await conn.query("UPDATE collector_control SET mode='distributed',activated_at=?,expires_at=? WHERE id=1 AND mode='legacy-drain'", [
        now,
        expiresAt,
      ]);
      // similarweb_backoff and all sends remain untouched as historical evidence and rolling accounting.
    }
    await conn.commit();
    return plan;
  } catch (error) {
    await conn.rollback().catch(() => undefined);
    throw error;
  } finally {
    if (locked) await conn.query("SELECT RELEASE_LOCK('traffic-similarweb')").catch(() => undefined);
    conn.release();
  }
}
