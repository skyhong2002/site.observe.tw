import { describe, expect, it } from 'vitest';
import type { FetchPolicy } from '../src/fetch-policy.ts';
import { runConfig } from '../src/scheduler.ts';
import { idlePanelWake, nextNodeWake, nextPacedRun } from '../src/worker-timing.ts';

const now = new Date('2026-11-10T10:35:00Z');
const config = runConfig({ SITE_RUN_BUDGET: '15', SITE_MIN_INTERVAL_SECONDS: '240' });
const policy = (reason: FetchPolicy['reason'], resumeAt: string | null = null) => ({ reason, resumeAt }) as FetchPolicy;

describe('Similarweb worker wakeups', () => {
  it('wakes idle panels for earlier retries or the next Taipei cycle, unless the month is pinned', () => {
    const before = new Date('2027-01-06T15:45:00Z');
    const heartbeat = new Date('2027-01-06T16:35:00Z');
    expect(idlePanelWake(config, before, heartbeat, null)).toBe(Date.parse('2027-01-06T16:00:00Z'));
    expect(idlePanelWake({ ...config, targetMonth: '202611' }, before, heartbeat, null)).toBe(+heartbeat);
    expect(idlePanelWake(config, before, heartbeat, '2027-01-06T15:59:00Z')).toBe(Date.parse('2027-01-06T15:59:00Z'));
    expect(idlePanelWake({ ...config, similarwebReleaseDay: 1 }, new Date('2026-12-31T15:59:00Z'), heartbeat, null)).toBe(
      Date.parse('2026-12-31T16:00:00Z'),
    );
  });
  it('preserves a spacing or hourly deadline after a skipped heartbeat on all collectors', () => {
    const heartbeat = new Date('2026-11-10T11:35:00Z');
    const resume = '2026-11-10T10:47:00.000Z';
    for (const cfg of [config, { ...config, xvfbDir: '/test' }]) {
      expect(nextNodeWake(cfg, now, heartbeat, resume, true)?.toISOString()).toBe(resume);
      expect(nextNodeWake(cfg, now, heartbeat, now.toISOString(), true)).toEqual(heartbeat);
      expect(nextNodeWake(cfg, now, heartbeat, null, true)).toBeNull();
    }
    expect(nextNodeWake(config, now, heartbeat, resume, true, null)).toEqual(heartbeat);
    expect(nextNodeWake(config, now, heartbeat, resume, true, '2026-11-10T10:37:00Z')?.toISOString()).toBe(resume);
  });
  it('leaves long waits to the hourly heartbeat instead of scheduling four-minute checks', () => {
    for (const reason of ['provider-cooldown', 'waiting-for-month', 'weekly-limit', 'disabled'] as const)
      expect(nextPacedRun(config, policy(reason, '2026-11-17T08:35:43Z'), now)).toBeNull();
    expect(nextPacedRun({ ...config, minIntervalSeconds: 0 }, policy(null), now)).toBeNull();
  });
  it('paces eligible requests and waits for spacing or hourly capacity before waking', () => {
    expect(nextPacedRun(config, policy(null), now)?.toISOString()).toBe('2026-11-10T10:36:00.000Z');
    expect(nextPacedRun(config, policy('request-spacing', '2026-11-10T10:39:01Z'), now)?.toISOString()).toBe('2026-11-10T10:40:00.000Z');
    expect(nextPacedRun(config, policy('hourly-limit', '2026-11-10T11:03:00Z'), now)?.toISOString()).toBe('2026-11-10T11:04:00.000Z');
  });
});
