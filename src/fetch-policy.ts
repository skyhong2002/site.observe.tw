import { collectionCycle, collectionMonth } from './collection.ts';
import { collectorRatePolicy } from './collector-rate.ts';
import { latestCommunityMonths } from './contributor.ts';
import { type Pool, rows } from './db.ts';
import { PROFILE_IDS } from './panel-wire.ts';
import { backoffState, recoveryAllowance } from './provider-backoff.ts';
import type { RunConfig } from './scheduler.ts';

export const usesPanel = (config: RunConfig) =>
  !!config.xvfbDir && !!config.collectorNode && (config.collectorNode === 'local' || config.xvfbContributors);

const DAY = 86_400_000;

/** The extension's local counter uses ISO weeks in UTC, starting Monday. */
export function utcWeek(now: Date) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  return { start, end: new Date(start.getTime() + 7 * DAY) };
}

/** Respect a provider's retry time across restarts, as well as the ordinary refusal cooldown. */
export async function coolingDown(pool: Pool, config: RunConfig, now = new Date()) {
  const [r] = config.collectorNode
    ? [{ refused: null, retry: null }]
    : await rows<{ refused: Date | null; retry: Date | null }>(
        pool,
        'SELECT MAX(refused_at) AS refused, MAX(retry_after_at) AS retry FROM fetch_state',
      );
  const adaptive = await backoffState(pool, config);
  const until = Math.max(
    adaptive?.phase !== 'closed' ? (adaptive?.next_attempt_at?.getTime() ?? 0) : 0,
    r?.refused ? r.refused.getTime() + config.cooldownMinutes * 60_000 : 0,
    r?.retry?.getTime() ?? 0,
  );
  return until > now.getTime() ? new Date(until) : null;
}

type PanelSend = { profile: string | null; remaining: string | null; outcome: string; limited: string | null };

// Newest first. A displayed balance is already net of its own reservation.
// Every subsequent reservation consumes one, even if it never returned a result.
function panelBudget(sends: PanelSend[]) {
  const limit = 15;
  let remaining = limit - sends.length;
  for (const [later, send] of sends.entries()) {
    if (send.remaining === null) continue;
    const value = Number(send.remaining);
    remaining = Math.min(remaining, Number.isSafeInteger(value) ? value - later : 0);
  }
  return { limit, used: sends.length, remaining: Math.max(0, remaining) };
}

function profileBudgets(sends: PanelSend[], count: number) {
  const ids = PROFILE_IDS.slice(0, count);
  const profiles: Record<string, ReturnType<typeof panelBudget>> = {};
  // Unknown history counts against every possible profile. Verified retired
  // profiles still consume the node cap, never an active profile's balance.
  const known = new Set([...ids, 'retired']);
  let remaining = 0;
  for (const id of ids) {
    profiles[id] = panelBudget(sends.filter((s) => s.profile === id || !known.has(s.profile ?? '')));
    remaining += profiles[id].remaining;
  }
  // Rotate only after success. Errors never cause an immediate second attempt.
  const last = sends.find((s) => s.outcome === 'ok' && s.profile && ids.includes(s.profile));
  const start = last?.profile ? ids.indexOf(last.profile) + 1 : 1;
  const next = [...ids.slice(start), ...ids.slice(0, start)].find((id) => profiles[id].remaining > 0);
  return { profiles, next, remaining };
}

/** Local policy, not the provider's quota. A runner may supply its own queue's first-fetch count (including manual domains). */
export async function fetchPolicy(pool: Pool, config: RunConfig, now = new Date(), initialPending?: number) {
  const rate = await collectorRatePolicy(pool, config, now);
  config = { ...config, hourlyBudget: rate.hourlyBudget, minIntervalSeconds: rate.minIntervalSeconds };
  const { start, end } = utcWeek(now);
  const { startsAt } = collectionCycle(now, config.similarwebReleaseDay);
  const target = collectionMonth(config, now);
  const scope = config.collectorNode ? ' AND node_id=?' : '';
  const scopeParams = config.collectorNode ? [config.collectorNode] : [];
  const hourStart = new Date(now.getTime() - 3_600_000);
  const [[usage], [latest], [profile], [attempt], [initial], cooling, [hour], [lastSend], recovery, community] = await Promise.all([
    rows<{ used: number }>(pool, `SELECT COUNT(*) AS used FROM sends WHERE at >= ? AND at < ?${scope}`, [start, end, ...scopeParams]),
    rows<{ month: string | null }>(pool, 'SELECT MAX(month) AS month FROM traffic_months'),
    rows<{ month: string | null }>(pool, 'SELECT MAX(month) AS month FROM traffic_profiles'),
    rows<{ at: Date | null }>(pool, `SELECT MAX(at) AS at FROM sends WHERE at >= ? AND at <= ?${scope}`, [startsAt, now, ...scopeParams]),
    initialPending === undefined
      ? rows<{ n: number }>(
          pool,
          `SELECT COUNT(DISTINCT w.domain) AS n FROM watches w LEFT JOIN fetch_state f USING(domain)
           WHERE f.last_attempt_at IS NULL AND (f.next_attempt_at IS NULL OR f.next_attempt_at <= ?)`,
          [now],
        )
      : Promise.resolve([{ n: initialPending }]),
    coolingDown(pool, config, now),
    rows<{ used: number; oldest: Date | null }>(
      pool,
      `SELECT COUNT(*) AS used,MIN(at) AS oldest FROM sends WHERE at > ? AND at <= ?${scope}`,
      [hourStart, now, ...scopeParams],
    ),
    rows<{ at: Date | null }>(pool, `SELECT MAX(GREATEST(at,COALESCE(permit_at,at))) AS at FROM sends WHERE at <= ?${scope}`, [
      now,
      ...scopeParams,
    ]),
    recoveryAllowance(pool, config, now),
    latestCommunityMonths(pool),
  ]);
  const used = Number(usage?.used ?? 0);
  let panelRemaining = Infinity;
  let budgets: ReturnType<typeof profileBudgets> | undefined;
  if (usesPanel(config)) {
    const cap = (config.xvfbProfileCount || 1) * 15;
    config = { ...config, weeklyBudget: Math.min(cap, config.weeklyBudget ?? cap) };
    const recent = await rows<PanelSend>(
      pool,
      `SELECT JSON_VALUE(response_meta,'$.panelProfile') AS profile,
              JSON_VALUE(response_meta,'$.panelLimit') AS limited,
              JSON_VALUE(response_meta,'$.panelRemaining') AS remaining, outcome
       FROM sends WHERE node_id=? AND at>=? AND at<? ORDER BY id DESC LIMIT ?`,
      [config.collectorNode, start, end, cap],
    );
    if (config.xvfbProfileCount) budgets = profileBudgets(recent, config.xvfbProfileCount);
    // An explicit quota screen has no confirmed scope. Never respond by changing profiles.
    panelRemaining = recent.some((s) => s.limited === '1') ? 0 : (budgets?.remaining ?? panelBudget(recent).remaining);
  }
  const remaining = config.weeklyBudget === null ? null : Math.max(0, Math.min(config.weeklyBudget - used, panelRemaining));
  const latestMonth = [latest?.month ?? '', community.latestMonth ?? ''].sort().at(-1) || null;
  const latestProfileMonth = [profile?.month ?? '', community.latestProfileMonth ?? ''].sort().at(-1) || null;
  const waitingForMonth = (latestProfileMonth ?? '') < target;
  const initialDomains = config.collectionEnabled ? 0 : Number(initial?.n ?? 0);
  const hourlyUsed = Number(hour?.used ?? 0);
  const hourlyRemaining = Math.max(0, config.hourlyBudget - hourlyUsed);
  const hourAt = hour?.oldest ? new Date(hour.oldest.getTime() + 3_600_000) : null;
  const spacingAt = lastSend?.at ? new Date(lastSend.at.getTime() + config.minIntervalSeconds * 1000) : null;
  const probeAt = waitingForMonth && attempt?.at ? new Date(attempt.at.getTime() + config.probeIntervalHours * 3_600_000) : null;
  const holds = [
    ...(recovery?.budgetResumesAt ? [{ reason: 'recovery-probe-limit' as const, at: new Date(recovery.budgetResumesAt) }] : []),
    ...(recovery?.spacingUntil && new Date(recovery.spacingUntil) > now
      ? [{ reason: 'request-spacing' as const, at: new Date(recovery.spacingUntil) }]
      : []),
    ...(remaining === 0 ? [{ reason: 'weekly-limit' as const, at: end }] : []),
    ...(hourlyRemaining === 0 && hourAt ? [{ reason: 'hourly-limit' as const, at: hourAt }] : []),
    ...(spacingAt && spacingAt > now ? [{ reason: 'request-spacing' as const, at: spacingAt }] : []),
    ...(cooling ? [{ reason: 'provider-cooldown' as const, at: cooling }] : []),
    ...(probeAt && probeAt > now && !initialDomains ? [{ reason: 'waiting-for-month' as const, at: probeAt }] : []),
  ].sort((a, b) => b.at.getTime() - a.at.getTime());
  const disabled = config.budget === 0 || config.weeklyBudget === 0 || config.hourlyBudget === 0;
  const reason = disabled
    ? 'disabled'
    : holds[0]?.reason === 'recovery-probe-limit'
      ? 'recovery-probe-limit'
      : cooling
        ? 'provider-cooldown'
        : remaining === 0
          ? 'weekly-limit'
          : hourlyRemaining === 0
            ? 'hourly-limit'
            : (holds.at(0)?.reason ?? null);
  return {
    reason,
    rateExperiment: rate.experiment,
    resumeAt: disabled ? null : (holds[0]?.at.toISOString() ?? null),
    maxPerRun: reason
      ? 0
      : Math.min(
          config.budget,
          remaining ?? config.budget,
          hourlyRemaining,
          config.minIntervalSeconds || recovery ? 1 : config.budget,
          waitingForMonth ? initialDomains || 1 : config.budget,
        ),
    recovery,
    panelProfile: !reason ? budgets?.next : undefined,
    weekly: {
      limit: config.weeklyBudget,
      used,
      remaining,
      profiles: budgets?.profiles,
      startsAt: start.toISOString(),
      resetsAt: end.toISOString(),
    },
    hourly: { limit: config.hourlyBudget, used: hourlyUsed, remaining: hourlyRemaining },
    minIntervalSeconds: config.minIntervalSeconds,
    waitingForMonth,
    initialPending: initialDomains,
    nextProbeAt: probeAt?.toISOString() ?? null,
    targetMonth: target,
    latestMonth,
    latestProfileMonth,
    probeIntervalHours: config.probeIntervalHours,
    coolingDownUntil: cooling?.toISOString() ?? null,
  };
}

export type FetchPolicy = Awaited<ReturnType<typeof fetchPolicy>>;

export function policyNote(policy: FetchPolicy) {
  const until = policy.resumeAt ? ` until ${policy.resumeAt}` : '';
  switch (policy.reason) {
    case 'disabled':
      return 'Similarweb fetching is disabled';
    case 'weekly-limit':
      return `weekly request limit reached${until}`;
    case 'recovery-probe-limit':
      return `recovery probe budget reached${until}`;
    case 'hourly-limit':
      return `hourly request limit reached${until}`;
    case 'request-spacing':
      return `request spacing${until}`;
    case 'provider-cooldown':
      return `cooling down${until}`;
    case 'waiting-for-month':
      return `waiting for ${policy.targetMonth}; next probe${until}`;
    default:
      return null;
  }
}
