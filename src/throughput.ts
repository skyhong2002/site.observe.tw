import type { Collection } from './collection.ts';
import { type Pool, rows } from './db.ts';
export interface ThroughputEvent {
  domain: string;
  at: string;
  targetMonth: string | null;
  outcome: string;
  saved: boolean;
  complete: boolean;
  lane: string | null;
  httpStatus?: number | null;
  reason?: string | null;
  quotaExceeded?: boolean;
  exceeded?: boolean;
}
export function throughputReport(events: ThroughputEvent[], month: string, remaining: number, missingVisits: number, now = new Date()) {
  const since = (days: number) =>
    events.filter(
      (e) => e.targetMonth === month && Date.parse(e.at) >= now.getTime() - days * 86_400_000 && Date.parse(e.at) <= now.getTime(),
    );
  const refused = (e: ThroughputEvent) =>
    e.outcome === 'refused' ||
    [401, 403, 429].includes(e.httpStatus ?? 0) ||
    (e.httpStatus === 200 && (e.reason === 'quota-exceeded' || e.quotaExceeded === true || e.exceeded === true));
  const usable = (e: ThroughputEvent) => e.outcome === 'ok' && e.saved && !refused(e) && e.reason !== 'no-data';
  const count = (days: number, field: 'saved' | 'complete') =>
    new Set(
      since(days)
        .filter((e) => usable(e) && e[field])
        .map((e) => e.domain),
    ).size;
  const success24h = count(1, 'saved'),
    success7d = count(7, 'saved'),
    complete7d = count(7, 'complete');
  const eta = (left: number, successes: number) =>
    !left ? now.toISOString() : successes ? new Date(now.getTime() + (left / successes) * 86_400_000).toISOString() : null;
  const last = since(1);
  const conversion = (batch: ThroughputEvent[]) => {
    const saved = batch.filter(usable).length;
    return { requests: batch.length, saved, rate: batch.length ? saved / batch.length : null };
  };
  return {
    month,
    remainingDomains: remaining,
    missingVisits,
    success24h,
    complete24h: count(1, 'complete'),
    first7d: conversion(since(7).filter((e) => e.lane === 'missing' || e.lane === 'partial')),
    retry7d: conversion(since(7).filter((e) => e.lane === 'retry')),
    success7d,
    complete7d,
    conditionalCompletionAt: eta(remaining, success24h),
    conditionalVisitsAt: eta(missingVisits, success24h),
    etaWindowHours: 24,
    assumption:
      'remaining domains / rolling 24-hour distinct target-month saved successful domains per day; assumes unchanged throughput and one completed domain per success; unknown target outcomes, refusals and no-data are excluded',
    zeroSuccessMeansUnknown: true,
    refused24h: last.filter(refused).length,
    retryOccupancy24h: last.length ? last.filter((e) => e.lane === 'retry').length / last.length : null,
    lanes: Object.fromEntries(['missing', 'partial', 'retry', 'refresh'].map((lane) => [lane, last.filter((e) => e.lane === lane).length])),
    daily: Array.from({ length: 7 }, (_, i) => {
      const end = now.getTime() - (6 - i) * 86400000;
      const batch = since(7).filter((e) => Date.parse(e.at) > end - 86400000 && Date.parse(e.at) <= end);
      return {
        endingAt: new Date(end).toISOString(),
        requests: batch.length,
        success: new Set(batch.filter(usable).map((e) => e.domain)).size,
        complete: new Set(batch.filter((e) => usable(e) && e.complete).map((e) => e.domain)).size,
        refused: batch.filter(refused).length,
      };
    }),
    hourly: Array.from({ length: 24 }, (_, i) => {
      const end = now.getTime() - (23 - i) * 3_600_000;
      const batch = last.filter((e) => Date.parse(e.at) > end - 3_600_000 && Date.parse(e.at) <= end);
      return {
        endingAt: new Date(end).toISOString(),
        requests: batch.length,
        success: new Set(batch.filter(usable).map((e) => e.domain)).size,
        refused: batch.filter(refused).length,
      };
    }),
  };
}
// Snapshots before the 24-hour ETA used completed domains over seven days.
export function expectedProgress(
  previous: Pick<ReturnType<typeof throughputReport>, 'remainingDomains' | 'success24h' | 'complete7d' | 'conditionalCompletionAt'> & {
    etaWindowHours?: number;
  },
  elapsedDays: number,
) {
  if (previous.conditionalCompletionAt == null || elapsedDays < 0 || !Number.isFinite(elapsedDays)) return null;
  const perDay = previous.etaWindowHours === 24 ? previous.success24h : previous.complete7d / 7;
  return Math.min(previous.remainingDomains, perDay * elapsedDays);
}

export async function loadThroughput(pool: Pool, { month, summary }: Collection, now = new Date()) {
  const { panelMode } = summary;
  const remaining = panelMode ? summary.remainingAutomatic : summary.total - summary.complete;
  const missingVisits = panelMode ? summary.remainingVisits : summary.missingVisits;
  const events = await rows<{
    domain: string;
    at: Date;
    target_month: string | null;
    outcome: string;
    http_status: number | null;
    saved: string | null;
    complete: string | null;
    reason: string | null;
    quota_exceeded: string | null;
    exceeded: string | null;
    lane: string | null;
  }>(
    pool,
    `SELECT domain, at, target_month, outcome, http_status,
    JSON_VALUE(response_meta,'$.targetMonthSaved') AS saved,
    JSON_VALUE(response_meta,'$.targetMonthComplete') AS complete,
    JSON_VALUE(response_meta,'$.reason') AS reason,
    JSON_VALUE(response_meta,'$.quotaExceeded') AS quota_exceeded,
    JSON_VALUE(response_meta,'$.exceeded') AS exceeded,
    ${
      panelMode
        ? `CASE WHEN JSON_VALUE(response_meta,'$.httpClient')='xvfb' THEN
    IF(ROW_NUMBER() OVER (PARTITION BY domain,JSON_VALUE(response_meta,'$.httpClient') ORDER BY at,id)>1,'retry','missing')
    ELSE JSON_VALUE(queue_decision,'$.policy.lane') END`
        : "JSON_VALUE(queue_decision,'$.policy.lane')"
    } AS lane
    FROM sends WHERE target_month=? AND at <= ? ${panelMode ? '' : 'AND at >= ?'}`,
    [month, now, ...(panelMode ? [] : [new Date(now.getTime() - 7 * 86_400_000)])],
  );
  const flag = (value: unknown) => value === true || value === 1 || value === 'true' || value === '1';
  return throughputReport(
    events.map((r) => {
      return {
        domain: r.domain,
        at: r.at.toISOString(),
        targetMonth: r.target_month,
        outcome: r.outcome,
        saved: flag(r.saved),
        complete: flag(r.complete),
        lane: r.lane,
        httpStatus: r.http_status,
        reason: r.reason,
        quotaExceeded: flag(r.quota_exceeded),
        exceeded: flag(r.exceeded),
      };
    }),
    month,
    remaining,
    missingVisits,
    now,
  );
}
