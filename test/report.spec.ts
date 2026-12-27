import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

const report = readFileSync(new URL('../src/report.html', import.meta.url), 'utf8');
const rowCode = report.slice(report.indexOf('const twShare ='), report.indexOf('function rowsFor('));
const point = (visits: number, share: number | null, used = share) => [visits, null, null, share, 0, used, 0, null, 0];
const change = (now: unknown[], before?: unknown[], sameMonth = false) =>
  runInNewContext(`${rowCode}; row('example.tw', site).change`, {
    V: 0,
    S: 1,
    A: 2,
    T: 3,
    ORIGIN: 4,
    USED: 5,
    BASIS: 6,
    CAPPED: 8,
    state: { to: '202609', from: sameMonth ? '202609' : '202608', data: { radar: {} } },
    topicsOf: () => [],
    window: { displayDomainText: (value: string) => value },
    site: { m: { '202609': now, ...(before ? { '202608': before } : {}) } },
  });

it('compares Taiwan visits including the adopted share, rather than total visits', () => {
  // Total visits rise 20%, but Taiwan visits fall from 80 to 60.
  expect(change(point(120, 0.5), point(100, 0.8))).toBe(-0.25);
  expect(change(point(120, null, 0.5), point(100, null, 0.8))).toBe(-0.25);
});

it('does not invent Taiwan growth when a share or comparable baseline is missing', () => {
  expect(change(point(120, null), point(100, 0.8))).toBeNull();
  expect(change(point(120, 0.5), point(100, null))).toBeNull();
  expect(change(point(120, 0.5), point(100, 0))).toBeNull();
  expect(change(point(120, 0.5), undefined, true)).toBeNull();
  expect(change(point(120, 0.5))).toBe('new');
  expect(change(point(120, 0), point(100, 0.8))).toBe(-1);
});

it('downloads the comparison month selected on the report instead of defaulting to the nearest month', () => {
  const start = report.indexOf('  const q = new URLSearchParams({ month: state.to, topicMode: state.topicMode });');
  const end = report.indexOf('  renderResults(scoped);', start);
  const anchor = { href: '' };
  runInNewContext(report.slice(start, end), {
    URLSearchParams,
    state: { to: '202610', from: '202608', active: ['電商'], topicMode: 'and', exclude: ['非台灣'], source: 'manual', query: '購物' },
    document: { getElementById: () => anchor },
  });
  const url = new URL(anchor.href, 'https://site.observe.tw');
  expect(url.searchParams.get('from')).toBe('202608');
  expect(url.searchParams.get('month')).toBe('202610');
  expect(url.searchParams.get('topic')).toBe('電商');
  expect(url.searchParams.get('source')).toBe('manual');
  expect(url.searchParams.get('topicMode')).toBe('and');
});

it('pairs each metric by site and weights shares by the matching Taiwan traffic, including explicit zeros', () => {
  const totals = report.slice(report.indexOf('function pairedTotals('), report.indexOf('const totalRange ='));
  const state = {
    to: '202611',
    from: '202610',
    data: {
      sites: {
        a: { m: { 202611: [100, 20, 0, 0.9], 202610: [50, 20, 1, 0.8] } },
        b: { m: { 202611: [20, 10, 2, 0.5], 202610: [10, 2, null, 0.5] } },
        c: { m: { 202611: [50, 20, 3, 0.6] } },
        d: { m: { 202611: [20, null, null, null], 202610: [60, 2, 0, 0.2] } },
      },
    },
  };
  const [search, ai, tw, global] = runInNewContext(
    `${rowCode}\n${totals}; pairedTotals(Object.keys(state.data.sites).map(domain=>({domain})),true)`,
    { state, V: 0, S: 1, A: 2, T: 3, USED: 5 },
  );
  expect(search).toMatchObject({ count: 2, now: 23, before: 17, share: 0.23, priorShare: 17 / 45, change: 23 / 17 - 1 });
  expect(ai).toMatchObject({ count: 1, now: 0, before: 0.8, change: -1, share: 0 });
  expect(ai.missing.map((r: { domain: string }) => r.domain)).toEqual(['b', 'c', 'd']);
  expect(tw).toMatchObject({ count: 2, now: 100, before: 45 });
  expect(global).toMatchObject({ count: 3, now: 140, before: 120 });
});
