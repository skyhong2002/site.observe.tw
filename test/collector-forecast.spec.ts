import { describe, expect, it } from 'vitest';
import { forecastCollectorRequests } from '../src/collector-forecast.ts';
import { collectorSchedule } from '../src/collector-schedule.ts';
import type { FetchPolicy } from '../src/fetch-policy.ts';

const now = new Date('2026-11-20T05:00:00Z');
const at = (hours: number) => new Date(now.getTime() + hours * 3600000);
const node = (name: string, hours = 0, gate: { reason: string; resumeAt: string | null } | null = null, enabled = true) => ({
  node: name,
  enabled,
  schedule: collectorSchedule(
    { reason: hours ? 'provider-cooldown' : null, resumeAt: at(hours).toISOString() } as FetchPolicy,
    gate,
    enabled,
    null,
    now,
    true,
  ),
});

describe('read-only next-domain forecasts', () => {
  it('pairs each ready or cooling node with its legal time and a distinct currently queued domain in time order', () => {
    const forecasts = forecastCollectorRequests([node('local', 3), node('mini'), node('mint', 1)], ['a.tw', 'b.tw', 'c.tw'], [], [], now);
    expect(forecasts.get('mini')).toMatchObject({ domain: 'a.tw', expectedAt: now.toISOString() });
    expect(forecasts.get('mint')).toMatchObject({ domain: 'b.tw', expectedAt: at(1).toISOString() });
    expect(forecasts.get('local')).toMatchObject({ domain: 'c.tw', expectedAt: at(3).toISOString() });
  });
  it('excludes pending work and another source affinity, even after a retired source claim deadline passed', () => {
    const forecasts = forecastCollectorRequests(
      [node('mini')],
      ['pending.tw', 'retired.tw', 'leased.tw', 'next.tw'],
      [
        { domain: 'retired.tw', node_id: 'blog', until_at: at(-1), affinity: 1 },
        { domain: 'leased.tw', node_id: 'local', until_at: at(1), affinity: 0 },
      ],
      [{ domain: 'pending.tw' }],
      now,
    );
    expect(forecasts.get('mini')?.domain).toBe('next.tw');
  });
  it('allows an expired lease at the future legal time without changing the claim or reserving the forecast', () => {
    const claims = [{ domain: 'a.tw', node_id: 'local', until_at: at(1), affinity: 0 }];
    const pending = [{ domain: 'pending.tw' }];
    const before = structuredClone({ claims, pending });
    expect(forecastCollectorRequests([node('mint', 2)], ['a.tw'], claims, pending, now).get('mint')?.domain).toBe('a.tw');
    expect({ claims, pending }).toEqual(before);
  });
  it('does not invent a send time through a review hold or publish work for a disabled node', () => {
    const forecasts = forecastCollectorRequests(
      [node('held', 0, { reason: 'shared-provider-refusal', resumeAt: at(1).toISOString() }), node('retired', 0, null, false)],
      ['a.tw'],
      [],
      [],
      now,
    );
    expect(forecasts.get('held')).toMatchObject({ domain: 'a.tw', expectedAt: null });
    expect(forecasts.has('retired')).toBe(false);
  });
  it('does not invent a domain when the queue is empty or all work belongs to other sources', () => {
    expect(forecastCollectorRequests([node('mini')], [], [], [], now).size).toBe(0);
    expect(
      forecastCollectorRequests([node('mini')], ['a.tw'], [{ domain: 'a.tw', node_id: 'blog', until_at: at(-1), affinity: 1 }], [], now)
        .size,
    ).toBe(0);
  });
  it('leaves an in-flight node on its actual reservation rather than assigning it another preview domain', () => {
    const forecasts = forecastCollectorRequests(
      [node('local'), node('mini')],
      ['a.tw', 'b.tw'],
      [],
      [{ domain: 'reserved.tw', node_id: 'local' }],
      now,
    );
    expect(forecasts.has('local')).toBe(false);
    expect(forecasts.get('mini')?.domain).toBe('a.tw');
  });
});
