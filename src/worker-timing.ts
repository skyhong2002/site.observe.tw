import { collectionCycle } from './collection.ts';
import type { FetchPolicy } from './fetch-policy.ts';
import type { RunConfig } from './scheduler.ts';

/** Long waits need only the hourly heartbeat, never four-minute zero-request runs. */
export function nextPacedRun(config: RunConfig, policy: FetchPolicy, now = new Date()) {
  if (!config.minIntervalSeconds) return null;
  const recoveryWake = policy.recovery && policy.resumeAt && ['provider-cooldown', 'recovery-probe-limit'].includes(policy.reason ?? '');
  if (policy.reason && !recoveryWake && !['request-spacing', 'hourly-limit'].includes(policy.reason)) return null;
  const interval = config.minIntervalSeconds * 1000;
  const from = Math.max(now.getTime() + 1, policy.resumeAt ? Date.parse(policy.resumeAt) : 0);
  return new Date(Math.ceil(from / interval) * interval);
}

// The hourly heartbeat still checks new watches. Wake earlier for a due retry
// or the Taipei release boundary, always behind the collector's own gate.
export function idlePanelWake(config: RunConfig, now: Date, hourly: Date, retry: string | null) {
  return Math.min(
    hourly.getTime(),
    retry ? Date.parse(retry) : Infinity,
    config.targetMonth ? Infinity : collectionCycle(now, config.similarwebReleaseDay).nextStart.getTime(),
  );
}

// A policy skip also has zero due work. Only an explicit empty queue can
// postpone a future policy wake. Offline nodes without a deadline wait for the heartbeat.
export function nextNodeWake(config: RunConfig, now: Date, hourly: Date, restartAt: string | null, idle: boolean, retry?: string | null) {
  if (!restartAt) return null;
  const allowed = Date.parse(restartAt);
  let wake = allowed;
  if (idle && retry !== undefined) wake = Math.max(allowed, idlePanelWake(config, now, hourly, retry));
  else if (idle && allowed <= now.getTime()) wake = hourly.getTime();
  return new Date(Math.max(now.getTime() + 1000, wake));
}
