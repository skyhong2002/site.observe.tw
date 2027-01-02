import { domainToUnicode } from 'node:url';
import { type PanelReply, validPanelMetrics } from './panel-wire.ts';
import { publicDomain, trafficChannels, trafficProfile } from './similarweb.ts';

// Missing / blank engagement fields must never coerce to measured zero.
const decimal = (value: unknown) =>
  typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) ? Number(value) : NaN;

const optionalDecimal = (value: unknown) => (value == null || value === '' || value === 'N/A' ? undefined : decimal(value));

function responseMetrics(data: Record<string, unknown>, month: string) {
  const e = data.Engagments as Record<string, unknown>;
  const visits = decimal(e.Visits);
  const date = month.slice(0, 4) + '-' + month.slice(4) + '-01';
  const monthly = Object.entries(data.EstimatedMonthlyVisits ?? {}).filter(
    ([key]) => key === date || key === date + 'T00:00:00Z' || key === date + 'T00:00:00.000Z',
  );
  if (
    data.exceeded ||
    decimal(e.Year) !== Number(month.slice(0, 4)) ||
    decimal(e.Month) !== Number(month.slice(4)) ||
    monthly.length !== 1 ||
    monthly[0][1] !== visits
  )
    return;
  if (visits === 0) return null;
  return validPanelMetrics({
    visits,
    bounceRate: optionalDecimal(e.BounceRate),
    pagesPerVisit: optionalDecimal(e.PagePerVisit),
    timeOnSite: optionalDecimal(e.TimeOnSite),
  });
}

// The extension uses Unicode in the request, SiteName and visible label for IDNs.
export function matchesSite(value: unknown, domain: string) {
  if (typeof value !== 'string') return false;
  const name = value.toLowerCase();
  return name === domain || (domain.includes('xn--') && name === domainToUnicode(domain));
}

// The extension owns the request. Only pass the monthly collection fields across IPC.
export function panelShares(data: Record<string, unknown>, domain: string, now = new Date()): PanelReply['shares'] {
  if (typeof data?.SiteName !== 'string' || !matchesSite(data.SiteName.replace(/^www\./i, ''), domain)) return;
  const profile = trafficProfile(data, now.toISOString().slice(0, 7).replace('-', ''));
  if (!profile) return;
  const { month, countries, channels } = profile;
  const fallback = responseMetrics(data, month);
  const evidence =
    fallback !== undefined &&
    (data.SnapshotDate == null || String(data.SnapshotDate).slice(0, 10) === month.slice(0, 4) + '-' + month.slice(4) + '-01')
      ? extract(data, domain, month)
      : undefined;
  return { domain, month, countries, channels, evidence, ...(fallback === null ? { noEstimate: true } : fallback ? { fallback } : {}) };
}

type Row = Record<string, unknown>;
const object = (v: unknown): Row => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, 20) : []);
const label = (v: unknown, max: number) => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined);
const number = (v: unknown, max = Number.MAX_SAFE_INTEGER, min = 0) => (typeof v === 'number' && v >= min && v <= max ? v : undefined);
const rank = (v: unknown) => (Number.isSafeInteger(decimal(v)) && decimal(v) > 0 ? decimal(v) : undefined);
const change = (v: unknown) => number(v, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER);

function extract(data: Row, domain: string, month: string) {
  const visits: Row = {};
  for (const [date, value] of Object.entries(object(data.EstimatedMonthlyVisits))) {
    const key = /^(20\d\d)-(0[1-9]|1[0-2])-01(?:T00:00:00(?:\.000)?Z)?$/.exec(date);
    if (key) {
      const m = key[1] + key[2];
      visits[m] = Object.hasOwn(visits, m) ? null : value;
    }
  }
  const gaps: Row = {};
  const sources = object(data.TrafficSources);
  for (const key of trafficChannels) {
    if (Object.hasOwn(sources, key)) {
      if (sources[key] === null) gaps['channels.' + key] = 'unavailable';
      else if (number(sources[key], 1 + 2 * Number.EPSILON) === undefined) gaps['channels.' + key] = 'parse-error';
    }
  }
  const countries = data.TopCountryShares;
  if (countries === null || (Array.isArray(countries) && !countries.length)) gaps.countries = 'unavailable';
  else if (
    countries !== undefined &&
    (!Array.isArray(countries) ||
      !countries.some(
        (c) =>
          typeof c?.CountryCode === 'string' && /^[A-Z]{2}$/.test(c.CountryCode) && number(c.Value, 1 + 2 * Number.EPSILON) !== undefined,
      ))
  )
    gaps.countries = 'parse-error';
  const e = object(data.Engagments);
  for (const [field, key] of Object.entries({ bounceRate: 'BounceRate', timeOnSite: 'TimeOnSite', pagesPerVisit: 'PagePerVisit' }))
    if (e[key] === null || e[key] === 'N/A') gaps[field] = 'unavailable';
  return validateEvidence(
    {
      title: data.Title,
      description: data.Description,
      category: data.Category,
      global: data.GlobalRank,
      country: data.CountryRank,
      industry: data.CategoryRank,
      competitors: object(data.Competitors).TopSimilarityCompetitors,
      keywords: data.TopKeywords,
      visits,
      gaps,
      countryChanges: Object.fromEntries(list(countries).map((c) => [String(object(c).CountryCode), object(c).Change])),
    },
    domain,
    month,
  );
}

// Rebuild at both trust boundaries. No raw response, browsing history or prompts cross IPC.
export function validateEvidence(value: unknown, domain: string, month: string) {
  const v = object(value);
  const global = object(v.global),
    country = object(v.country),
    industry = object(v.industry);
  const ranking = (r: Row) => ({ Rank: rank(r.Rank), Change: change(r.Change) });
  const visits: Record<string, number> = {};
  for (let i = 0; i < 3; i++) {
    const key = new Date(Date.UTC(+month.slice(0, 4), +month.slice(4) - 1 - i, 1)).toISOString().slice(0, 7).replace('-', '');
    const n = number(object(v.visits)[key], 1e12);
    if (n !== undefined && Number.isInteger(n)) visits[key] = n;
  }
  const gaps: Record<string, string> = {};
  for (const key of ['countries', 'bounceRate', 'timeOnSite', 'pagesPerVisit', ...trafficChannels.map((c) => 'channels.' + c)]) {
    const reason = object(v.gaps)[key];
    if (reason === 'parse-error' || reason === 'unavailable') gaps[key] = reason;
  }
  return {
    title: label(v.title, 512),
    description: label(v.description, 2048),
    category: label(v.category, 256),
    global: ranking(global),
    country: {
      ...ranking(country),
      CountryCode: typeof country.CountryCode === 'string' && /^[A-Z]{2}$/.test(country.CountryCode) ? country.CountryCode : undefined,
    },
    industry: { ...ranking(industry), Category: label(industry.Category, 256) },
    competitors: list(v.competitors).flatMap((c) => {
      const r = object(c),
        d = publicDomain(typeof c === 'string' ? c : (r.Domain ?? r.domain));
      return d && d !== domain ? [{ Domain: d, Similarity: number(r.Similarity, 100) }] : [];
    }),
    keywords: list(v.keywords).flatMap((k) => {
      const row = object(k),
        Name = label(row.Name, 160);
      const EstimatedValue = number(row.EstimatedValue),
        Volume = number(row.Volume),
        Cpc = number(row.Cpc),
        Share = number(row.Share, 1);
      return Name && [EstimatedValue, Volume, Cpc, Share].some((n) => n !== undefined)
        ? [{ Name, EstimatedValue, Volume, Cpc, Share }]
        : [];
    }),
    countryChanges: Object.fromEntries(
      Object.entries(object(v.countryChanges))
        .filter(([k, x]) => /^[A-Z]{2}$/.test(k) && change(x) !== undefined)
        .slice(0, 5),
    ),
    visits,
    gaps,
  };
}
export type PanelEvidence = ReturnType<typeof validateEvidence>;
