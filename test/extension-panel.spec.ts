import { expect, it } from 'vitest';
import { createContributorPayload, PANEL_VERSION, selectCanonicalContributor, validateContributorPayload } from '../src/contributor.ts';
import { parseExtensionPanel } from '../src/extension-panel.js';
import { parseManualDetails, parseVisits } from '../src/manual.ts';

const text = `Weekly usage: 1/15
www.example.com
Similarweb platform
Visits Over Time
All Traffic
Nov 2026
Sep Oct Nov 0 20K 40K 60K
Bounce Rate
46.91%
Pages per Visit
1.76
Monthly Visits
50.1K
Avg. Visit Duration
00:00:19
Go to traffic and engagement
Top Keywords
Desktop Only
Nov 2026`;
const parse = (input: string) => parseExtensionPanel(input, 'example.com', '202611');
it.each([
  ['500', 500],
  ['50.1K', 50100],
  ['351.6K', 351600],
  ['294.6K', 294600],
  ['234.9K', 234900],
  ['7.4M', 7400000],
  ['2,500', 2500],
  ['2026', 2026],
] as const)('parses rounded all-device estimates %s identically for both entry points', (display, visits) => {
  const { fields, payload } = parse(text.replace('50.1K', display));
  expect(payload).toEqual({ visits, bounceRate: 46.91 / 100, pagesPerVisit: 1.76, timeOnSite: 19 });
  expect(parseVisits(fields.visits)).toBe(visits);
  const { visits: _, ...engagement } = payload;
  expect(parseManualDetails(fields)).toMatchObject(engagement);
});
it.each([
  text + text,
  text.replace('Sep Oct Nov', 'Sep Oct Nov 2025'),
  text.replace('Bounce Rate', 'Bounce Rate 17% Bounce Rate'),
  text.replace('Nov 2026', 'Oct 2026'),
  text.replace('www.example.com', 'another.com'),
  text.replace('All Traffic', 'Desktop Only'),
  text.replace('50.1K', '<5K'),
  text.replace('50.1K', '0K'),
  text.replace('46.91%', '101%'),
  text.replace('00:00:19', '00:62:19'),
  text.replace('1.76', '0'),
  text.replace('50.1K', '50,12'),
])('rejects ambiguous, missing or mismatched evidence', (input) => {
  expect(() => parse(input)).toThrow();
});
it('distinguishes a panel from an identical automatic observation and preserves priority', () => {
  const now = new Date('2026-12-14T13:00:00Z');
  const base = {
    domain: 'example.com',
    targetMonth: '202611',
    fetchedAt: now.toISOString(),
    sourceNode: 'fixture',
    payload: parse(text).payload,
  };
  const panel = createContributorPayload({ ...base, responseStatus: 0, sourceVersion: PANEL_VERSION });
  const auto = createContributorPayload({ ...base, responseStatus: 200, sourceVersion: 'v1' });
  const check = (data: unknown) => validateContributorPayload(data, 'fixture', now).ok;
  expect(panel.payloadHash).not.toBe(auto.payloadHash);
  expect(check(panel)).toBe(true);
  expect(check({ ...panel, responseStatus: 200 })).toBe(false);
  expect(check({ ...auto, responseStatus: 0 })).toBe(false);
  expect(check(createContributorPayload({ ...panel, payload: { visits: 1 } }))).toBe(false);
  expect(selectCanonicalContributor([panel], {})).toBeNull();
  expect(selectCanonicalContributor([panel], { fixture: 1 })).toBe(panel);
  expect(selectCanonicalContributor([panel, { ...auto, sourceNode: 'other' }], { fixture: 10, other: 1 })?.sourceNode).toBe('other');
});
