import type { JobResult } from './contributor-jobs.ts';
import { type Pool, rows } from './db.ts';
import { collectorControl, recordCollectorRefusal } from './distributed-collectors.ts';
import { refuseProvider } from './provider-backoff.ts';
import type { RunConfig } from './scheduler.ts';
import { retryAfter, TrafficFetchError } from './similarweb.ts';
import { collectPanel, remotePanel } from './xvfb.ts';

// Xvfb startup errors have a per-node cooldown in the scheduler. An issued
// permit with an outstanding result remains protected by reserveDomain.
export async function expirePendingSends(pool: Pool) {
  await pool.query(`UPDATE collector_claims c JOIN sends s ON c.send_id=s.id
    SET c.until_at=GREATEST(c.until_at,DATE_ADD(s.at,INTERVAL 1 DAY))
    WHERE s.outcome='pending' AND s.at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL 15 MINUTE)
      AND COALESCE(JSON_VALUE(s.response_meta,'$.httpClient'),'')<>'xvfb'`);
  await pool.query("UPDATE sends SET outcome='error' WHERE outcome='pending' AND at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL 15 MINUTE)");
}

/** Apply a persisted refusal if the worker exited before consuming the result. */
export async function recoverContributorRefusals(pool: Pool, config: RunConfig, now = new Date()) {
  const connection = await pool.getConnection();
  try {
    const [lock] = await rows<{ got: number }>(connection, "SELECT GET_LOCK('traffic-similarweb',0) AS got");
    if (lock.got !== 1) return;
    const jobs = await rows<{
      send_id: number;
      domain: string;
      node_id: string | null;
      result: string;
      client: string | null;
      target_month: string | null;
    }>(
      pool,
      "SELECT j.send_id,s.domain,s.node_id,s.target_month,JSON_VALUE(s.response_meta,'$.httpClient') AS client,j.result FROM contributor_jobs j JOIN sends s ON s.id=j.send_id WHERE j.completed_at IS NOT NULL AND j.consumed_at IS NULL AND s.outcome IN ('pending','error') AND (?=0 OR s.at<DATE_SUB(?,INTERVAL 2 MINUTE)) ORDER BY j.send_id",
      [config.distributedCollectors ? 1 : 0, now],
    );
    for (const job of jobs) {
      const result: JobResult = JSON.parse(job.result);
      const reply = result.reply;
      if (!reply) continue;
      let status = reply.status;
      const panel = job.client === 'xvfb';
      if (panel) {
        if (!job.node_id || !job.target_month) continue;
        status = 0; // Only a validated panel refusal can change provider state.
        // A durable protocol-2 result can arrive after the worker timed out or restarted.
        try {
          await collectPanel(
            pool,
            job.send_id,
            job.domain,
            job.target_month,
            () => remotePanel(pool, job.node_id!, job.domain, job.send_id, result),
            () => now,
            { ...config, collectorNode: job.node_id },
          );
        } catch (e) {
          if (!(e instanceof TrafficFetchError)) {
            if (e && typeof e === 'object' && 'code' in e) throw e;
            await pool.query("UPDATE sends SET outcome='error' WHERE id=?", [job.send_id]);
          } else status = e.status;
        }
        if (![401, 403, 429].includes(status)) {
          await pool.query('UPDATE contributor_jobs SET consumed_at=? WHERE send_id=?', [now, job.send_id]);
          continue;
        }
      } else if (status === 200) {
        try {
          if (JSON.parse(reply.body)?.exceeded === true) status = 429;
        } catch {
          /* malformed JSON is not a refusal */
        }
      }
      if (![401, 403, 429].includes(status)) continue;
      const error = new TrafficFetchError(
        status,
        `Similarweb HTTP ${status} (recovered contributor result)`,
        retryAfter(reply.headers['retry-after'] ?? null, now),
        reply.status,
      );
      const scoped =
        config.distributedCollectors && (await collectorControl(pool)).mode === 'distributed' && job.node_id
          ? { ...config, collectorNode: job.node_id }
          : config;
      if (scoped.collectorNode && (!panel || [401, 403, 429].includes(reply.status)))
        await recordCollectorRefusal(pool, scoped, job.domain, error, now, panel ? job.send_id : undefined);
      const adaptive = config.adaptiveBackoff ? await refuseProvider(pool, scoped, error, now, job.send_id) : null;
      const until =
        adaptive?.until ??
        error.retryAt ??
        new Date(now.getTime() + (status === 429 ? config.quotaCooldownHours * 3_600_000 : config.cooldownMinutes * 60_000));
      if (!panel)
        await pool.query('UPDATE fetch_state SET refused_at=?,retry_after_at=?,next_attempt_at=?,last_error=? WHERE domain=?', [
          now,
          until,
          scoped.collectorNode ? until : null,
          error.message,
          job.domain,
        ]);
      await pool.query("UPDATE sends SET outcome='refused',http_status=? WHERE id=?", [reply.status, job.send_id]);
      if (config.queueOptimization)
        await pool.query('UPDATE queue_canaries SET rolled_back_at=?,reason=? WHERE id=? AND rolled_back_at IS NULL', [
          now,
          'provider refusal: baseline restored',
          config.queueCanary,
        ]);
      await pool.query('UPDATE contributor_jobs SET consumed_at=? WHERE send_id=?', [now, job.send_id]);
    }
  } finally {
    await connection.query("SELECT RELEASE_LOCK('traffic-similarweb')").catch(() => undefined);
    connection.release();
  }
}
