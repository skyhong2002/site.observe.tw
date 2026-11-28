import { type Pool, rows } from './db.ts';
import { collectorEnabled } from './distributed-collectors.ts';
import type { RunConfig } from './scheduler.ts';

/** Only explicitly attributed local sends count; legacy unknown sources stay unknown. */
export async function localCollectorStatus(pool: Pool, config: RunConfig, now = new Date()) {
  const refused = `(outcome='refused' OR COALESCE(http_status,0) IN (401,403,429)
    OR COALESCE(JSON_VALUE(response_meta,'$.reason'),'')='quota-exceeded'
    OR COALESCE(JSON_VALUE(response_meta,'$.quotaExceeded'),'') IN ('true','1')
    OR COALESCE(JSON_VALUE(response_meta,'$.exceeded'),'') IN ('true','1'))`;
  const success = `(outcome='ok' AND NOT ${refused}
    AND COALESCE(JSON_VALUE(response_meta,'$.reason'),'')<>'no-data')`;
  const [[heartbeat], [last], [activity], [contribution], [latest]] = await Promise.all([
    rows<{ at: Date | null }>(pool, 'SELECT MAX(started_at) AS at FROM runs WHERE started_at<=?', [now]),
    rows<{ id: number; domain: string; at: Date; outcome: string; http_status: number | null }>(
      pool,
      "SELECT id,domain,at,outcome,http_status FROM sends WHERE node_id='local' AND at<=? ORDER BY id DESC LIMIT 1",
      [now],
    ),
    rows<{ requests: number; successful: number; refused: number; pending: number }>(
      pool,
      `SELECT COUNT(*) AS requests,COALESCE(SUM(${success}),0) AS successful,
        COALESCE(SUM(${refused}),0) AS refused,COALESCE(SUM(outcome='pending'),0) AS pending
        FROM sends WHERE node_id='local' AND at>=? AND at<=?`,
      [new Date(now.getTime() - 86_400_000), now],
    ),
    rows<{ domains: number }>(pool, `SELECT COUNT(DISTINCT domain) AS domains FROM sends WHERE node_id='local' AND at<=? AND ${success}`, [
      now,
    ]),
    rows<{ domain: string; at: Date; month: string | null }>(
      pool,
      `SELECT domain,at,COALESCE(JSON_VALUE(response_meta,'$.latestProfileMonth'),
        JSON_VALUE(response_meta,'$.latestMonth'),target_month) AS month
        FROM sends WHERE node_id='local' AND at<=? AND ${success} ORDER BY id DESC LIMIT 1`,
      [now],
    ),
  ]);
  const schedulingEnabled =
    config.budget > 0 &&
    config.hourlyBudget > 0 &&
    config.weeklyBudget !== 0 &&
    (!config.distributedCollectors || (await collectorEnabled(pool, 'local')));
  // Worker checks may be hourly; contributor agents report every few seconds.
  const online = !!heartbeat?.at && now.getTime() - heartbeat.at.getTime() <= 3 * 3_600_000;
  return {
    id: 'local',
    state: !schedulingEnabled ? 'disabled' : !heartbeat?.at ? 'unseen' : online ? 'online' : 'offline',
    online,
    schedulingEnabled,
    lastSeenAt: heartbeat?.at?.toISOString() ?? null,
    lastRequest: last
      ? {
          sendId: last.id,
          domain: last.domain,
          requestedAt: last.at.toISOString(),
          claimedAt: null,
          outcome: last.outcome,
          httpStatus: last.http_status,
          expired: false,
        }
      : null,
    last24h: {
      requests: Number(activity.requests),
      successfulRequests: Number(activity.successful),
      refused: Number(activity.refused),
      failed: Number(activity.requests) - Number(activity.successful) - Number(activity.refused) - Number(activity.pending),
      pending: Number(activity.pending),
    },
    contribution: {
      domains: Number(contribution.domains),
      latest:
        latest && /^\d{6}$/.test(latest.month ?? '')
          ? {
              domain: latest.domain,
              month: latest.month!,
              fetchedAt: latest.at.toISOString(),
            }
          : null,
    },
  };
}
