import type { FetchPolicy } from './fetch-policy.ts';

/** A minimum legal time is a forecast, never an allocated future domain. */
export function collectorSchedule(
  policy: FetchPolicy,
  gate: { reason: string; resumeAt: string | null } | null,
  enabled: boolean,
  expiresAt: Date | null,
  now = new Date(),
  continuous = false,
) {
  const dates = [
    policy.resumeAt,
    policy.coolingDownUntil,
    policy.recovery?.providerRetryAt,
    policy.recovery?.nextAttemptAt,
    policy.recovery?.budgetResumesAt,
    policy.recovery?.spacingUntil,
    gate?.resumeAt,
  ].filter((s): s is string => !!s && Date.parse(s) > now.getTime());
  const notBeforeAt = new Date(Math.max(now.getTime(), ...dates.map((s) => Date.parse(s))));
  const awaitingPanel = gate?.reason === 'awaiting-panel-result';
  const reviewRequired = !!gate && !awaitingPanel && (!gate.resumeAt || !gate.reason.startsWith('group-hourly-limit:'));
  const disabled = !enabled || policy.reason === 'disabled';
  const expired = !continuous && (!expiresAt || expiresAt <= now || notBeforeAt >= expiresAt);
  return {
    scope: 'node' as const,
    notBeforeAt: dates.length ? notBeforeAt.toISOString() : null,
    recheckAt: awaitingPanel && enabled ? new Date(now.getTime() + 60000).toISOString() : null,
    restartAt: disabled || expired || reviewRequired || awaitingPanel ? null : notBeforeAt.toISOString(),
    automaticRestart: !disabled && !expired && !reviewRequired && !awaitingPanel,
    reviewRequired,
    reason: disabled ? 'disabled' : expired ? 'distributed-canary-expired' : (gate?.reason ?? policy.reason),
    expiresAt: continuous ? null : (expiresAt?.toISOString() ?? null),
  };
}
