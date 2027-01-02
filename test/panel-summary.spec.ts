import { expect, it } from 'vitest';
import { parseDisplayedPanel } from '../src/extension-panel.js';
import { noEstimateChannels, panelObservation, panelSummary } from '../src/xvfb.ts';
import { panelReady, panelShares, panelText } from '../tools/xvfb-panel.ts';

const domain = 'example.org';
const month = '202611';
const summary =
  'example.org Visits Over Time All Traffic Nov 2026 Bounce Rate 35.76% Pages per Visit 1.02 Monthly Visits 500 Avg. Visit Duration N/A';
const response = (engagement = {}) =>
  panelShares(
    {
      SiteName: domain,
      Engagments: { Year: 2026, Month: 11, Visits: '500', BounceRate: '0.35758', PagePerVisit: '1.021', TimeOnSite: '0', ...engagement },
      EstimatedMonthlyVisits: { '2026-11-01': 500 },
    },
    domain,
    new Date('2026-12-20'),
  );
const read = (text = summary, shares = response()) => panelSummary({ summary: text, shares, status: 200, retryAt: null }, domain, month);

it('fills explicit gaps with matched metrics without changing the displayed values', () => {
  expect(read()).toMatchObject({ source: 'mixed', payload: { visits: 500, bounceRate: 35.76 / 100, pagesPerVisit: 1.02, timeOnSite: 0 } });
  expect(read(summary.replace('500', 'N/A').replace('35.76%', 'N/A').replace('1.02', 'N/A'))?.payload).toEqual(response()?.fallback);
  expect(read(summary.replace('N/A', '00:01:00'))?.payload.timeOnSite).toBe(60);
  expect(read(summary.replace('500', '43'), { ...response()!, fallback: undefined })?.payload).toEqual({
    visits: 43,
    bounceRate: 35.76 / 100,
    pagesPerVisit: 1.02,
  });
  expect(read('', response())?.payload.visits).toBe(500);
  expect(() => parseDisplayedPanel(summary, domain)).toThrow();
});
it('keeps missing values unknown and rejects conflicting or unsafe evidence', () => {
  for (const shares of [response({ TimeOnSite: null }), { ...response()!, month: '202610' }, { ...response()!, domain: 'other.org' }])
    expect(read(summary, shares)?.payload).not.toHaveProperty('timeOnSite');
  expect(read(summary.replace('500', '501'))?.payload).not.toHaveProperty('timeOnSite');
  for (const bad of [
    'I agree ' + summary,
    'Weekly limit reached ' + summary,
    summary + summary,
    summary.replace('Nov', 'Oct'),
    summary.replace('500', '0'),
    summary.replace('500', '<5K'),
    summary.replace('35.76%', '101%'),
    summary.replace('1.02', '0'),
    summary.replace('N/A', '00:62:00'),
  ])
    expect(() => read(bad)).toThrow();
});
it('recognizes only explicit empty panels for the requested site', () => {
  const empty = '孫東寶.tw Similarweb platform Visits Over Time No data available';
  const reply = { status: null, summary: empty, retryAt: null };
  expect(panelSummary(reply, 'xn--98som070a.tw', month)).toBeNull();
  expect(() => panelSummary(reply, domain, month)).toThrow();
  expect(() =>
    panelSummary({ ...reply, summary: panelText(empty + ' Top Keywords quota exceeded', 'xn--98som070a.tw') }, 'xn--98som070a.tw', month),
  ).toThrow();
  expect(() => panelSummary({ ...reply, status: 403 }, 'xn--98som070a.tw', month)).toThrow();
  for (const text of ['Oops! ' + empty, 'Oops ' + empty, empty + ' for this subscription', 'I agree ' + empty]) {
    expect(() => panelSummary({ ...reply, summary: text }, 'xn--98som070a.tw', month)).toThrow();
  }
  expect(read(summary.replace('500', 'N/A').replace('35.76%', 'N/A').replace('1.02', 'N/A'), response({ Visits: '0' }))).toBeNull();
});

it('recognizes same-site older-month zero probes before interpreting empty captions', () => {
  const shares = { domain, month: '202610', noEstimate: true as const, countries: [], channels: {} };
  for (const caption of ['', domain + ' Visits Over Time No data available', domain + ' Visits Over Time No data available [sections]']) {
    expect(() => read(caption, shares)).toThrow('僅有舊月份');
  }
  expect(() => read('other.org Visits Over Time No data available', shares)).not.toThrow('僅有舊月份');
  expect(() => read('', { ...shares, month: '202600' })).not.toThrow('僅有舊月份');
});
it('leaves filtered country and channel values unknown and reports rejected supplied shares', () => {
  const observed = new Date('2026-12-20');
  const shares = panelShares(
    {
      SiteName: domain,
      Engagments: { Year: 2026, Month: 11, Visits: '500' },
      EstimatedMonthlyVisits: { '2026-11-01': 500 },
      TopCountryShares: [{ CountryCode: 'TW', Value: 2 }],
      TrafficSources: { GenAi: -1 },
    },
    domain,
    observed,
  )!;
  expect(shares).toMatchObject({ countries: [], channels: {} });
  const reply = { status: 200, retryAt: null, summary, shares };
  expect(panelObservation(reply, domain, month, observed)?.gaps).toEqual({
    timeOnSite: 'unavailable',
    countries: 'parse-error',
    'channels.GenAi': 'parse-error',
  });
  expect(
    panelObservation({ ...reply, shares: { ...shares, countries: [{ code: 'TW', share: 2 }] } }, domain, month, observed)?.gaps,
  ).toMatchObject({ countries: 'parse-error' });
});

it('keeps keyword text separate from a quota notice in the summary', () => {
  const keyword = panelText(summary + ' Top Keywords quota exceeded', domain);
  expect(read(keyword)?.source).toBe('mixed');
  const missing = summary.replace('500', 'N/A').replace('35.76%', 'N/A').replace('1.02', 'N/A');
  expect(panelText(missing + ' Top Keywords quota exceeded', domain)).toBe('quota exceeded');
  const site = summary.replace(domain, 'geography.tw');
  expect(panelText(site + ' Top Keywords quota exceeded', 'geography.tw').trim()).toBe(site);
  expect(panelText('geography.tw Visits Over Time No data available Top Keywords quota exceeded', 'geography.tw')).toBe('quota exceeded');
  expect(panelText('Top Keywords Weekly limit reached', domain)).toBe('quota exceeded');
  expect(panelText('Weekly usage limit reached Top Keywords', domain)).toBe('quota exceeded');
  expect(panelText(' '.repeat(4100) + 'quota exceeded', domain)).toBe('quota exceeded');
});

it('requires a matching double zero to confirm an empty panel with trailing sections', () => {
  const data = {
    SiteName: '琳.tw',
    Engagments: { Year: 2026, Month: 11, Visits: '0', PagePerVisit: '0' },
    EstimatedMonthlyVisits: { '2026-11-01': 0 },
  };
  const site = 'xn--jgy.tw';
  const empty = 'Weekly usage: 15/15 琳.tw Similarweb platform Visits Over Time No data available';
  const captured = (text: string, patch = {}) =>
    panelSummary(
      {
        status: 200,
        retryAt: null,
        summary: panelText(text, site),
        shares: panelShares({ ...data, ...patch }, site, new Date('2026-12-20')),
      },
      site,
      month,
    );
  const section = empty + ' Top Keywords No data available';
  const pending = { status: null, retryAt: null, summary: panelText(section, site) };
  expect(panelReady(pending)).toBe(false);
  expect(panelReady({ ...pending, status: 200 })).toBe(true);
  expect(panelReady({ ...pending, summary: 'quota exceeded' })).toBe(true);
  expect(captured(section)).toBeNull();
  for (const patch of [
    { SiteName: 'other.tw' },
    { exceeded: true },
    { EstimatedMonthlyVisits: {} },
    { EstimatedMonthlyVisits: { '2026-11-01': 1 } },
    { Engagments: { ...data.Engagments, Visits: null } },
  ])
    expect(() => captured(section, patch)).toThrow();
  for (const text of [
    section.replace('琳.tw', 'other.tw'),
    section + ' I agree',
    section + ' quota exceeded',
    'Oops ' + section,
    empty + ' for this subscription Top Keywords',
  ])
    expect(() => captured(text)).toThrow();
  expect(captured(summary.replace(domain, '琳.tw').replace('500', 'N/A').replace('35.76%', 'N/A').replace('1.02', 'N/A'))).toBeNull();
});

it('keeps validated shares as diagnostics without attaching zero-estimate shares to displayed visits', () => {
  const shares = { domain, month, noEstimate: true as const, countries: [], channels: { GenAi: 0, Direct: 1 } };
  const reply = { status: 200, retryAt: null, summary, shares };
  expect(noEstimateChannels(reply, domain, month)).toEqual(shares.channels);
  expect(noEstimateChannels(reply, domain, '202610')).toBeUndefined();
  expect(noEstimateChannels({ ...reply, status: 429 }, domain, month)).toBeUndefined();
  expect(noEstimateChannels({ ...reply, shares: { ...shares, channels: { Direct: 0 } } }, domain, month)).toBeUndefined();
  expect(noEstimateChannels({ ...reply, shares: { ...shares, channels: { Direct: 1, GenAi: 0.5 } } }, domain, month)).toBeUndefined();
  expect(panelObservation(reply, domain, month, new Date('2026-12-20'))?.observation.payload).not.toHaveProperty('channels');
});
it('preserves precision only for a verified matching estimate and filters extra fields at both boundaries', () => {
  const data = {
    SiteName: domain,
    Engagments: { Year: 2026, Month: 11, Visits: '3184527', TimeOnSite: '0', PagePerVisit: '1.021', BounceRate: '0.35758' },
    EstimatedMonthlyVisits: { '2026-11-01': 3184527, '2026-10-01': 31, '2026-09-01': 0, '2026-08-01': 88 },
    TopCountryShares: [],
    TrafficSources: { DisplayAds: null, Direct: 0, GenAi: 'bad' },
    Category: 'test',
    Competitors: { TopSimilarityCompetitors: [{ Domain: 'test.org', Similarity: 0.95 }, domain, 'localhost'] },
    TopKeywords: ['private', { Name: 'sample', EstimatedValue: 12, Volume: 0, Cpc: null, extra: 'private' }],
    AiTrafficDetails: { TopPrompts: ['private'] },
  };
  const now = new Date('2026-12-20');
  const shares = panelShares(data, domain, now)!;
  expect(JSON.stringify(shares)).not.toContain('private');
  const make = (visits: string) =>
    panelObservation({ status: 200, retryAt: null, shares, summary: summary.replace('500', visits) }, domain, month, now);
  const result = make('3.2M')!;
  expect(result.observation.payload).toMatchObject({
    visits: 3184527,
    bounceRate: 0.35758,
    pagesPerVisit: 1.021,
    timeOnSite: 0,
    channels: { Direct: 0 },
  });
  expect(result.evidence).toMatchObject({
    display: { visits: 3200000 },
    precision: { visits: 'response' },
    competitors: [{ Domain: 'test.org', Similarity: 0.95 }],
    keywords: [{ Name: 'sample', EstimatedValue: 12, Volume: 0 }],
  });
  expect(result.evidence?.visits).toEqual({ 202611: 3184527, 202610: 31, 202609: 0 });
  expect(result.gaps).toMatchObject({ 'channels.DisplayAds': 'unavailable', 'channels.GenAi': 'parse-error', countries: 'unavailable' });
  expect(make('4.2M')?.evidence).toBeUndefined();
  expect(panelShares({ ...data, SnapshotDate: '2026-10-01' }, domain, now)?.evidence).toBeUndefined();
});

it('keeps identifiable mixed legacy display readings without attributing equal values', () => {
  const result = panelObservation({ status: 200, retryAt: null, summary: '', shares: response() }, domain, month, new Date('2026-12-20'), {
    source: 'mixed',
    gaps: {},
    payload: { visits: 500, bounceRate: 0.3576, pagesPerVisit: 1.02, timeOnSite: 0 },
  });
  expect(result?.evidence?.display).toEqual({ bounceRate: 0.3576, pagesPerVisit: 1.02 });
  expect(result?.observation.payload).toMatchObject({ visits: 500, bounceRate: 0.35758, pagesPerVisit: 1.021, timeOnSite: 0 });
});
