import { afterEach, describe, expect, it, vi } from 'vitest';
import { CollectorClocks } from '../src/collector-clocks.ts';
import { collectorSchedule } from '../src/collector-schedule.ts';
import type { FetchPolicy } from '../src/fetch-policy.ts';

afterEach(() => vi.useRealTimers());
describe('independent collector clocks', () => {
  it('continues one node while another is still waiting for its response, without duplicate work', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-20T00:00:00Z'));
    let release!: () => void;
    const waiting = new Promise<void>((r) => {
      release = r;
    });
    const calls: string[] = [];
    const clocks = new CollectorClocks(
      async (node) => {
        calls.push(node);
        if (node === 'slow') await waiting;
        return 1;
      },
      async (node) => {
        if (node === 'fast') clocks.schedule(node, new Date(Date.now() + 1000));
      },
    );
    const slow = clocks.run('slow');
    expect(clocks.run('slow')).toBe(slow);
    clocks.schedule('fast', new Date(Date.now() + 1000));
    await vi.advanceTimersByTimeAsync(3100);
    expect(calls).toEqual(['slow', 'fast', 'fast', 'fast']);
    release();
    await slow;
    await clocks.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toHaveLength(4);
  });
  it('preserves a scheduled database-only check if the outstanding result clears early', async () => {
    vi.useFakeTimers();
    const work = vi.fn(async (_node: string, _recheck: boolean) => 0);
    const clocks = new CollectorClocks(work, async () => {});
    clocks.schedule('remote', new Date(Date.now() + 60000), true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(work).toHaveBeenLastCalledWith('remote', true);
    await clocks.run('remote');
    expect(work).toHaveBeenLastCalledWith('remote', false);
    await clocks.stop();
  });
  it('reports the latest applicable deadline and never promises a restart through review or expiry', () => {
    const now = new Date('2026-11-20T00:00:00Z'),
      expires = new Date('2026-11-20T07:15:07Z');
    const policy = {
      reason: 'request-spacing',
      resumeAt: '2026-11-20T00:10:00Z',
      coolingDownUntil: null,
      recovery: { nextAttemptAt: '2026-11-19T23:00:00Z', providerRetryAt: '2026-11-20T01:00:00Z' },
    } as FetchPolicy;
    expect(collectorSchedule(policy, null, true, expires, now)).toMatchObject({
      restartAt: '2026-11-20T01:00:00.000Z',
      automaticRestart: true,
    });
    expect(
      collectorSchedule(policy, { reason: 'shared-provider-refusal', resumeAt: '2026-11-20T02:00:00Z' }, true, expires, now),
    ).toMatchObject({ restartAt: null, notBeforeAt: '2026-11-20T02:00:00.000Z', reviewRequired: true });
    expect(collectorSchedule(policy, null, true, new Date('2026-11-20T00:30:00Z'), now).restartAt).toBeNull();
    expect(collectorSchedule(policy, null, true, now, now, true)).toMatchObject({ restartAt: '2026-11-20T01:00:00.000Z', expiresAt: null });
    expect(collectorSchedule(policy, null, false, now, now, true).restartAt).toBeNull();
    expect(collectorSchedule(policy, { reason: 'shared-provider-refusal', resumeAt: null }, true, now, now, true)).toMatchObject({
      restartAt: null,
      reviewRequired: true,
    });
  });
});
