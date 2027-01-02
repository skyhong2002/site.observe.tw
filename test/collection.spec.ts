import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import {
  collectionMonth,
  collectionMonths,
  coverageFields,
  loadCollection,
  publicCollection,
  recordCollectionAttempt,
  setCollectionExpedite,
  setCollectionPriority,
  syncCollections,
} from '../src/collection.ts';
import { createPool, migrate, type Pool, rows } from '../src/db.ts';
import { fetchPolicy } from '../src/fetch-policy.ts';
import { parseManualDetails, setManualMonth } from '../src/manual.ts';
import { statusPage } from '../src/pages.ts';
import { dueDomains, loadCandidates, runConfig, runOnce } from '../src/scheduler.ts';
import { type TrafficProfile, trafficChannels } from '../src/similarweb.ts';
import { serviceStatus } from '../src/status.ts';
import { saveTraffic } from '../src/store.ts';

const at = new Date('2026-11-10T10:00:00Z');
const DAY = 86_400_000;
const profile = (month = '202610'): TrafficProfile => ({
  month,
  countries: [{ code: 'TW', share: 0.9 }],
  channels: Object.fromEntries(trafficChannels.map((c) => [c, 0])),
  bounceRate: 0,
  pagesPerVisit: 2,
  timeOnSite: 0,
  globalRank: null,
  countryRank: null,
  categoryRank: null,
});
const response = (domain: string) => ({
  SiteName: domain,
  EstimatedMonthlyVisits: { '2026-10-01': 200 },
  Engagments: { Year: '2026', Month: '10', BounceRate: 0, PagePerVisit: 2, TimeOnSite: 10 },
  TrafficSources: Object.fromEntries(trafficChannels.map((c) => [c, 0])),
  TopCountryShares: [{ CountryCode: 'TW', Value: 0.9 }],
});
const url = process.env.SITE_TEST_DB_URL;
const config = () => runConfig({ SITE_RUN_BUDGET: '15', SITE_WEEKLY_BUDGET: 'auto', SITE_COLLECTION_ENABLED: '1', SITE_CORE_DOMAINS: '1' });

describe('monthly collection fields', () => {
  it('requires actual fields, treats zero as reported, and combines complementary profiles', () => {
    expect(coverageFields(100, [profile()]).missing).toEqual([]);
    expect(coverageFields(0, [profile()]).missing).toEqual(['visits']);
    const partial = { ...profile(), channels: { SearchOrganic: 0 }, countries: [], timeOnSite: null };
    expect(coverageFields(100, [partial]).missing).toContain('channels.Direct');
    expect(coverageFields(100, [partial]).missing).toContain('channels.GenAi');
    expect(coverageFields(100, [partial]).missing).not.toContain('channels.SearchPaid');
    expect(coverageFields(100, [partial]).missing).not.toContain('channels.SocialPaid');
    expect(coverageFields(100, [partial]).missing).not.toContain('channels.Mail');
    expect(coverageFields(100, [partial]).missing).not.toContain('channels.Affiliate');
    expect(
      coverageFields(100, [partial, { channels: { ...profile().channels }, countries: profile().countries, timeOnSite: 0 }]).missing,
    ).toEqual([]);
  });
  it.each([
    ['2026-12-01T00:00:00+08:00', '202610'],
    ['2026-12-06T23:59:59+08:00', '202610'],
    ['2026-12-07T00:00:00+08:00', '202611'],
    ['2027-01-01T00:00:00+08:00', '202611'],
    ['2027-01-07T00:00:00+08:00', '202612'],
  ])('chooses the automatic target at %s', (date, month) => {
    expect(collectionMonth(config(), new Date(date))).toBe(month);
  });
  it('accepts a configurable release day and validates fixed month overrides', () => {
    const january = new Date('2027-01-01T00:00:00+08:00');
    expect(collectionMonth(runConfig({ SITE_SIMILARWEB_RELEASE_DAY: '1' }), january)).toBe('202612');
    expect(collectionMonth({ ...config(), targetMonth: '202612' }, january)).toBe('202612');
    expect(() => runConfig({ SITE_SIMILARWEB_RELEASE_DAY: '29' })).toThrow('SITE_SIMILARWEB_RELEASE_DAY');
    expect(() => runConfig({ SITE_TARGET_MONTH: '202613' })).toThrow('Invalid SITE_TARGET_MONTH');
    expect(() => collectionMonth({ ...config(), targetMonth: '202701' }, january)).toThrow('past month');
  });
});

describe.skipIf(!url)('monthly collection database', () => {
  let pool: Pool;
  beforeAll(() => {
    pool = createPool(url, { size: 4, multipleStatements: true });
  });
  afterAll(async () => {
    await pool?.end();
  });
  beforeEach(async () => {
    for (const { t } of await rows<{ t: string }>(
      pool,
      'SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE()',
    ))
      await pool.query(`DROP TABLE \`${t}\``);
    await migrate(pool);
  });
  const watch = async (...domains: string[]) => {
    await pool.query('INSERT INTO watches (requester,domain,kind,requested_at) VALUES ?', [domains.map((d) => ['sheet', d, 'watch', at])]);
  };
  const save = async (domain: string, month = '202610', visits = 100, p: TrafficProfile | null = profile(month)) =>
    saveTraffic(pool, [{ domain, fetchedAt: at.toISOString(), monthly: [{ month, visits }], profiles: p ? { [month]: p } : {} }]);
  const fetcher = () => {
    const sent: string[] = [];
    const request = (async (input: string) => {
      const domain = new URL(input).searchParams.get('domain')!;
      sent.push(domain);
      return new Response(JSON.stringify(response(domain)));
    }) as unknown as typeof fetch;
    return { sent, request };
  };
  it('prioritises missing reports by comparison traffic and removes a saved report without marking all fields complete', async () => {
    const domains = ['first.tw', 'second.tw', 'third.tw'];
    await watch(...domains);
    await syncCollections(pool, config(), at);
    for (const [i, domain] of domains.entries()) await save(domain, '202609', (3 - i) * 1000000);
    await save('first.tw', '202610', 60100000, null);
    const origin = 'https://example.tw';
    const cookie = 'site_session=report-editor';
    await pool.query('INSERT INTO sessions (token_hash,email,created_at,expires_at) VALUES (?,?,NOW(),DATE_ADD(NOW(),INTERVAL 1 DAY))', [
      createHash('sha256').update('report-editor').digest('hex'),
      'editor@example.tw',
    ]);
    const app = buildApp(pool, {
      config: config(),
      login: { clientId: 'id', clientSecret: 'secret', origin, admins: new Set(['editor@example.tw']) },
      logger: false,
    });
    try {
      const report = async () =>
        load((await app.inject({ url: '/status/collection/?month=202610&view=report&source=all&needs=report', headers: { cookie } })).body);
      const before = await report();
      expect(
        before('.report-site a')
          .map((_, site) => before(site).text())
          .get(),
      ).toEqual(domains);
      const manual = before('#report-collection .manage-action').first().attr('href')!;
      expect(manual).toBe('/site/first.tw/manual/?month=202610');
      const response = await app.inject({
        method: 'POST',
        url: manual.split('?')[0],
        headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({ month: '202610', visits: '60.10M', taiwan: '61.57', search: '25', ai: '0.2' }).toString(),
      });
      expect(response.statusCode).toBe(303);
      const after = await report();
      expect(
        after('.report-site a')
          .map((_, site) => after(site).text())
          .get(),
      ).toEqual(domains.slice(1));
      expect(after('.report-scope').text()).toContain('報表已齊 1 站');
      const progress = load((await app.inject('/status/collection/?month=202610&q=first.tw')).body);
      expect(progress('.collection-missing-count').first().text()).toMatch(/缺 [1-9]／11/);
    } finally {
      await app.close();
    }
  });
  it('filters missing report sites by tags and exports both selected months including prior-only websites', async () => {
    await watch('current.tw', 'missing.tw', 'other.tw');
    await save('current.tw', '202608', 4_000_000);
    await save('missing.tw', '202608', 8_000_000);
    await save('current.tw', '202609', 2_000_000);
    await save('missing.tw', '202609', 6_000_000);
    await save('current.tw', '202610', 3_000_000, { ...profile(), channels: { SearchOrganic: 0.2, GenAi: 0 } });
    await pool.query('INSERT INTO site_metadata (domain,name,topics,updated_at,updated_by) VALUES ?', [
      [
        ['current.tw', '目前購物', JSON.stringify(['電商']), at, 'test'],
        ['missing.tw', '待補購物', JSON.stringify(['電商']), at, 'test'],
        ['other.tw', '其他網站', JSON.stringify(['部落格']), at, 'test'],
      ],
    ]);
    const app = buildApp(pool, { config: config(), login: null, logger: false });
    try {
      const missing = await app.inject('/status/collection/?month=202610&from=202608&source=none&topic=電商&exclude=');
      expect(missing.statusCode).toBe(200);
      expect(missing.body).toContain('id="report-collection"');
      expect(missing.body).toContain('/site/missing.tw/');
      expect(missing.body).not.toContain('/site/other.tw/');
      expect(missing.body).not.toContain('/manual/?month=202610');
      expect(missing.body).toContain('部落格');
      const response = await app.inject('/api/v1/rankings.csv?month=202610&from=202608&topic=電商&exclude=');
      expect(response.statusCode).toBe(200);
      const lines = response.body
        .trim()
        .replace(/^\uFEFF/, '')
        .split('\n')
        .map((line) => line.split(','));
      const header = lines[0];
      const index = (name: string) => {
        const at = header.indexOf(name);
        expect(at).toBeGreaterThanOrEqual(0);
        return at;
      };
      const current = lines.find((row) => row[index('網域')] === 'current.tw')!;
      const previousOnly = lines.find((row) => row[index('網域')] === 'missing.tw')!;
      expect(current[index('比較月份')]).toBe('202608');
      expect(current[index('比較月流量(百萬)')]).toBe('4');
      expect(current[index('上月名次')]).toBe('2');
      expect(current[index('AI排行')]).toBe('1');
      expect(previousOnly[index('流量(百萬)')]).toBe('');
      expect(previousOnly[index('比較月流量(百萬)')]).toBe('8');
      expect(previousOnly[index('名次')]).toBe('');
      expect(previousOnly[index('比較月造訪量排名')]).toBe('1');
      expect(previousOnly[index('當月報表缺漏')]).toContain('造訪量');
      expect(lines).toHaveLength(3);
    } finally {
      await app.close();
    }
  });
  it('uses importance and prior Taiwan traffic ahead of new-domain or source order', async () => {
    await watch('small.tw', 'large.tw', 'foreign.com', 'pinned.com');
    await save('small.tw', '202609', 100);
    await save('large.tw', '202609', 10000);
    await save('foreign.com', '202609', 1_000_000, { ...profile('202609'), countries: [{ code: 'TW', share: 0.01 }] });
    await setCollectionPriority(pool, 'pinned.com', 1, 'editor@example.com');
    const c = await loadCollection(pool, config(), '202610', at);
    expect(c.queue.map((e) => [e.domain, e.priority])).toEqual([
      ['pinned.com', 1],
      ['large.tw', 2],
      ['small.tw', 3],
      ['foreign.com', 4],
    ]);
    expect(dueDomains(await loadCandidates(pool, config(), at), at)).toEqual(c.queue.map((e) => e.domain));
  });
  it('keeps monthly reporting overrides out of the next collection queue', async () => {
    await watch('leader.com', 'next.tw');
    await save('leader.com', '202609', 1_000_000, { ...profile('202609'), countries: [{ code: 'TW', share: 0.6 }] });
    await save('next.tw', '202609', 500_000);
    const priorities = async () => (await loadCollection(pool, config(), '202610', at)).queue.map((e) => [e.domain, e.priority, e.score]);
    const before = await priorities();
    expect(before[0]).toEqual(['leader.com', 2, 0.6]);
    await pool.query("INSERT INTO taiwan_share_overrides(domain,month,share,updated_by) VALUES ('leader.com','202609',0.2,'test')");
    expect(await priorities()).toEqual(before);
  });
  it('lets a site with a rare tag go ahead of a bigger site with only common tags', async () => {
    const common = Array.from({ length: 21 }, (_, i) => `common${i}.tw`);
    await watch('core.tw', 'rare.tw', 'small-rare.tw', ...common);
    await save('core.tw', '202609', 1_000_000);
    await save('rare.tw', '202609', 2000);
    await save('small-rare.tw', '202609', 10);
    for (const [i, d] of common.entries()) await save(d, '202609', 5000 + i);
    await pool.query('INSERT INTO site_metadata (domain,name,topics,updated_at,updated_by) VALUES ?', [
      [
        ['rare.tw', '稀有', JSON.stringify(['宗教', '新聞']), at, 'test'],
        ['small-rare.tw', '小稀有', JSON.stringify(['宗教']), at, 'test'],
        ...common.map((d) => [d, d, JSON.stringify(['新聞', '其他']), at, 'test']),
      ],
    ]);
    const c = await loadCollection(pool, config(), '202610', at);
    const order = c.queue.map((e) => e.domain);
    // core.tw is the single core domain; then 2000 × 10 beats every common site, which in turn beat 10 × 10.
    expect(order.slice(0, 3)).toEqual(['core.tw', 'rare.tw', 'common20.tw']);
    expect(order.at(-1)).toBe('small-rare.tw');
    expect(c.entries.find((e) => e.domain === 'rare.tw')?.rareTags).toEqual(['宗教']);
    expect(c.entries.find((e) => e.domain === 'common0.tw')?.rareTags).toEqual([]);
    expect(dueDomains(await loadCandidates(pool, config(), at), at)).toEqual(order);
    const entry = publicCollection(c).entries.find((e) => e.domain === 'rare.tw');
    expect(entry?.rareTags).toEqual(['宗教']);
    expect(entry).not.toHaveProperty('score');
    expect(entry).not.toHaveProperty('queueScore');
  });
  it('merges manual fields, removes completed work, and reopens deleted data', async () => {
    await watch('done.tw', 'partial.tw', 'zero.tw');
    const p = profile();
    delete p.channels.GenAi;
    await save('done.tw', '202610', 100, p);
    await save('zero.tw', '202610', 0, profile());
    await setManualMonth(pool, 'editor@example.com', 'done.tw', '202610', {
      domain: 'done.tw',
      month: '202610',
      visits: 100,
      searchShare: null,
      aiShare: 0,
      taiwanShare: null,
      channels: { GenAi: 0 },
      details: parseManualDetails({}),
    });
    await setManualMonth(pool, 'editor@example.com', 'partial.tw', '202610', {
      domain: 'partial.tw',
      month: '202610',
      visits: 100,
      searchShare: null,
      aiShare: null,
      taiwanShare: null,
      channels: {},
      details: parseManualDetails({}),
    });
    let c = await loadCollection(pool, config(), '202610', at);
    expect(c.entries.find((e) => e.domain === 'done.tw')).toMatchObject({ complete: true, hasManual: true, hasAutomatic: true });
    expect(c.entries.find((e) => e.domain === 'partial.tw')).toMatchObject({ complete: false, fields: { visits: true } });
    expect(c.entries.find((e) => e.domain === 'zero.tw')?.missing).toContain('visits');
    const f = fetcher();
    await runOnce(pool, { config: config(), only: ['done.tw'], request: f.request, now: () => at });
    expect(f.sent).toEqual([]);
    await pool.query("DELETE FROM manual_months WHERE domain='done.tw'");
    c = await loadCollection(pool, config(), '202610', at);
    expect(c.entries.find((e) => e.domain === 'done.tw')?.missing).toEqual(['channels.GenAi']);
  });
  it('schedules manual entries after untouched work despite pinned priority and reserved retry slots', async () => {
    await watch('fresh.tw', 'retry.tw', 'manual-fresh.tw', 'manual-retry.tw');
    await syncCollections(pool, config(), at);
    for (const domain of ['manual-fresh.tw', 'manual-retry.tw']) {
      await setCollectionPriority(pool, domain, 1, 'editor@example.com');
      await setManualMonth(pool, 'editor@example.com', domain, '202610', {
        domain,
        month: '202610',
        visits: 100,
        searchShare: null,
        aiShare: null,
        taiwanShare: null,
        channels: {},
        details: parseManualDetails({}),
      });
    }
    for (const domain of ['retry.tw', 'manual-retry.tw'])
      await recordCollectionAttempt(pool, '202610', domain, new Date(at.getTime() - 4 * DAY), 'response');
    await pool.query('INSERT INTO sends (domain,at,outcome,target_month) VALUES ?', [
      Array.from({ length: 4 }, () => ['used.tw', at, 'ok', '202610']),
    ]);
    const c = await loadCollection(pool, config(), '202610', at);
    expect(c.queue.map((e) => e.domain)).toEqual(['retry.tw', 'fresh.tw', 'manual-fresh.tw', 'manual-retry.tw']);
    expect(c.entries.map((e) => e.hasManual)).toEqual([false, false, true, true]);
    expect(dueDomains(await loadCandidates(pool, config(), at), at)).toEqual(c.queue.map((e) => e.domain));
  });
  it('automatically saves a target, records first-pass progress and never repeats completed work', async () => {
    await watch('a.tw', 'b.tw');
    const f = fetcher();
    expect(await runOnce(pool, { config: config(), request: f.request, now: () => at, pauseMs: 0 })).toMatchObject({ sent: 1, ok: 1 });
    expect(await runOnce(pool, { config: config(), request: f.request, now: () => at, pauseMs: 0 })).toMatchObject({ sent: 1, ok: 1 });
    expect(await runOnce(pool, { config: config(), request: f.request, now: () => at, pauseMs: 0 })).toMatchObject({ sent: 0 });
    expect(new Set(f.sent).size).toBe(2);
    expect((await loadCollection(pool, config(), '202610', at)).summary.complete).toBe(2);
    expect(await rows(pool, 'SELECT month,attempts FROM collection_domains ORDER BY domain')).toEqual([
      { month: '202610', attempts: 1 },
      { month: '202610', attempts: 1 },
    ]);
  });
  it('reports saved-month provenance separately from the latest sent request, including refusals', async () => {
    await watch('visits.tw', 'mixed.tw', 'empty.tw');
    await save('visits.tw', '202610', 100, null);
    await save('mixed.tw');
    await setManualMonth(pool, 'editor@example.com', 'mixed.tw', '202610', {
      domain: 'mixed.tw',
      month: '202610',
      visits: 100,
      searchShare: null,
      aiShare: null,
      taiwanShare: null,
      channels: {},
      details: parseManualDetails({}),
    });
    const later = new Date(at.getTime() + 3600000);
    await pool.query("UPDATE traffic_profiles SET fetched_at=? WHERE domain='mixed.tw'", [later]);
    await pool.query('INSERT INTO sends (domain, at, outcome, http_status, target_month) VALUES (?,?,?,?,?)', [
      'mixed.tw',
      later,
      'refused',
      429,
      '202610',
    ]);
    await pool.query('INSERT INTO sends (domain, at, outcome, http_status, target_month) VALUES (?,?,?,?,?)', [
      'mixed.tw',
      new Date(later.getTime() + 1000),
      'ok',
      200,
      '202609',
    ]);
    const c = await loadCollection(pool, config(), '202610', later);
    expect(c.entries.find((e) => e.domain === 'visits.tw')).toMatchObject({
      hasAutomatic: true,
      hasManual: false,
      automaticVisitsAt: at.toISOString(),
      automaticProfileAt: null,
      lastRequestAt: null,
    });
    expect(c.entries.find((e) => e.domain === 'mixed.tw')).toMatchObject({
      hasAutomatic: true,
      hasManual: true,
      automaticVisitsAt: at.toISOString(),
      automaticProfileAt: later.toISOString(),
      manualUpdatedAt: expect.any(String),
      lastRequestAt: later.toISOString(),
      lastRequestOutcome: 'refused',
      lastRequestHttpStatus: 429,
    });
    expect(c.entries.find((e) => e.domain === 'empty.tw')).toMatchObject({
      hasAutomatic: false,
      hasManual: false,
      automaticVisitsAt: null,
      automaticProfileAt: null,
      manualUpdatedAt: null,
    });
    const app = buildApp(pool, { config: config(), login: null, logger: false });
    try {
      const manual = await app.inject('/status/collection/?month=202610&state=all&source=manual');
      expect(manual.statusCode).toBe(200);
      expect(manual.body).toContain('/site/mixed.tw/');
      expect(manual.body).toContain('自動＋人工');
      expect(manual.body).toContain('上游拒絕 · HTTP 429');
      expect(manual.body).not.toContain('/site/visits.tw/');
      const automatic = await app.inject('/status/collection/?month=202610&state=all&source=automatic');
      expect(automatic.body).toContain('/site/visits.tw/');
      expect(automatic.body).toContain('/site/mixed.tw/');
      expect(automatic.body).not.toContain('/site/empty.tw/');
      const none = await app.inject('/status/collection/?month=202610&state=all&source=none');
      expect(none.body).toContain('/site/empty.tw/');
      expect(none.body).not.toContain('/site/mixed.tw/');
    } finally {
      await app.close();
    }
  });
  it('keeps old-month missing fields across calendar changes and marks unavailable profiles for manual entry', async () => {
    await watch('old.tw');
    await syncCollections(pool, config(), at);
    await save('old.tw', '202610', 100, null);
    const beforeRelease = new Date('2026-12-06T23:59:59+08:00');
    await syncCollections(pool, config(), beforeRelease);
    expect(await collectionMonths(pool, config(), beforeRelease)).toEqual(['202610']);
    expect(await fetchPolicy(pool, config(), beforeRelease)).toMatchObject({ targetMonth: '202610' });
    const december = new Date('2026-12-07T00:00:00+08:00');
    await syncCollections(pool, config(), december);
    expect(await fetchPolicy(pool, config(), december)).toMatchObject({ targetMonth: '202611', waitingForMonth: true });
    await save('old.tw', '202611', 100);
    expect(await collectionMonths(pool, config(), december)).toEqual(['202611', '202610']);
    const old = await loadCollection(pool, config(), '202610', december);
    expect(old.entries[0]).toMatchObject({ complete: false, status: 'manual-needed', automatic: false, fields: { visits: true } });
    expect(old.entries[0].missing).toContain('countries');
    expect((await loadCollection(pool, config(), '202611', december)).entries[0].complete).toBe(true);
  });
  it('keeps old profiles eligible until this domain advances and fills old visits after the current month completes', async () => {
    await watch('old.tw');
    await syncCollections(pool, config(), at);
    await save('old.tw', '202610', 100, null);
    const december = new Date('2026-12-10T10:00:00Z');
    await save('other.tw', '202611');
    expect((await loadCollection(pool, config(), '202610', december)).entries[0].status).toBe('pending');
    await pool.query("DELETE FROM traffic_months WHERE domain='old.tw'");
    await save('old.tw', '202611');
    const sent: string[] = [];
    const request = (async (input: string) => {
      sent.push(new URL(input).searchParams.get('domain')!);
      return new Response(
        JSON.stringify({
          ...response('old.tw'),
          EstimatedMonthlyVisits: { '2026-10-01': 100, '2026-11-01': 200 },
          Engagments: { Year: '2026', Month: '11', BounceRate: 0, PagePerVisit: 2, TimeOnSite: 10 },
        }),
      );
    }) as unknown as typeof fetch;
    expect(await runOnce(pool, { config: config(), request, now: () => december })).toMatchObject({ sent: 1, ok: 1 });
    expect(sent).toEqual(['old.tw']);
    expect(await rows(pool, 'SELECT target_month FROM sends')).toEqual([{ target_month: '202610' }]);
    expect((await loadCollection(pool, config(), '202610', december)).entries[0].status).toBe('manual-needed');
  });
  it('lets authorized editors persist priorities and register historical months for manual completion without requests', async () => {
    await watch('a.tw');
    const origin = 'https://traffic.example';
    const cookie = 'site_session=collection-editor';
    const readerCookie = 'site_session=collection-reader';
    await pool.query(
      'INSERT INTO sessions (token_hash,email,created_at,expires_at) VALUES (?,?,NOW(),DATE_ADD(NOW(),INTERVAL 1 DAY)),(?,?,NOW(),DATE_ADD(NOW(),INTERVAL 1 DAY))',
      [
        createHash('sha256').update('collection-editor').digest('hex'),
        'editor@example.com',
        createHash('sha256').update('collection-reader').digest('hex'),
        'reader@example.com',
      ],
    );
    const app = buildApp(pool, {
      config: config(),
      login: { clientId: 'id', clientSecret: 'secret', origin, admins: new Set(['editor@example.com']) },
      logger: false,
    });
    const post = (url: string, payload: Record<string, string>, session = cookie) =>
      app.inject({
        method: 'POST',
        url,
        headers: { cookie: session, origin, 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams(payload).toString(),
      });
    try {
      expect((await post('/status/collection/priority', { domain: 'a.tw', priority: '1' })).statusCode).toBe(303);
      expect((await loadCollection(pool, config(), '202610', at)).entries[0].priority).toBe(1);
      const saved = await post('/status/collection/priority', {
        domain: 'a.tw',
        priority: '2',
        month: '202610',
        state: 'all',
        filterPriority: '2',
        page: '3',
        source: 'none',
        sort: 'request-asc',
      });
      const location = new URL(saved.headers.location!, origin);
      expect(Object.fromEntries(location.searchParams)).toEqual({
        month: '202610',
        state: 'all',
        priority: '2',
        source: 'none',
        sort: 'request-asc',
        page: '3',
        saved: 'a.tw',
      });
      const returned = await app.inject({ url: location.pathname + location.search, headers: { cookie } });
      expect(returned.statusCode).toBe(200);
      expect(returned.body).toContain('已儲存 a.tw 的優先級。');
      expect((await post('/status/collection/month', { month: '202501' })).statusCode).toBe(303);
      const page = await app.inject({ url: '/site/a.tw/manual/?month=202501', headers: { cookie } });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain('value="202501" selected');
      expect((await post('/site/a.tw/manual/', { month: '202501', visits: '1K' })).statusCode).toBe(303);
      expect((await loadCollection(pool, config(), '202501', at)).entries[0].fields.visits).toBe(true);
      expect(await rows(pool, 'SELECT * FROM sends')).toEqual([]);
      expect((await post('/status/collection/priority', { domain: 'a.tw', priority: '0' })).statusCode).toBe(303);
      expect(await rows(pool, 'SELECT * FROM collection_priorities')).toEqual([]);

      const month = collectionMonth(config());
      await watch('z.tw');
      await save('z.tw', month, 100, null);
      const watchPage = await app.inject({ url: '/watch/', headers: { cookie } });
      const globalSearch = '<form id="header-search" class="site-search search-field" action="/search/" method="get" role="search"';
      expect(watchPage.body).toContain(globalSearch);
      expect(load(watchPage.body)('#list [href*="unupdated"]')).toHaveLength(0);
      expect((await app.inject('/')).body).toContain(globalSearch);
      expect((await app.inject('/tag/')).body).toContain(globalSearch);
      const q = 'https://www.a.tw/news/';
      const search = await app.inject({ url: `/status/collection/?${new URLSearchParams({ q })}`, headers: { cookie } });
      expect(search.body).toContain('aria-label="a.tw 插隊"');
      expect(search.body).not.toContain('/site/z.tw/');
      expect(search.body).toContain(`type="hidden" name="q" value="${q}"`);
      const waiting = await app.inject({ url: `/status/collection/?month=${month}&unupdated=1`, headers: { cookie } });
      expect(waiting.body).toContain('aria-label="a.tw 插隊"');
      expect(waiting.body).not.toContain('/site/z.tw/');
      const queueChange = { domain: 'a.tw', month, expedite: 'add', q, unupdated: '1' };
      expect((await post('/status/collection/priority', queueChange, readerCookie)).statusCode).toBe(403);
      expect((await loadCollection(pool, config(), month)).entries[0].expeditedAt).toBeNull();
      expect((await post('/status/collection/priority', { ...queueChange, month: '202501' })).statusCode).toBe(400);
      expect((await post('/status/collection/priority', { ...queueChange, domain: 'unknown.tw' })).statusCode).toBe(409);
      const queued = await post('/status/collection/priority', queueChange);
      expect(queued.statusCode).toBe(303);
      const queuedPath = queued.headers.location!;
      expect(new URL(queuedPath, origin).searchParams.get('q')).toBe(q);
      expect(new URL(queuedPath, origin).searchParams.get('unupdated')).toBe('1');
      const editorPage = await app.inject({ url: queuedPath, headers: { cookie } });
      expect(editorPage.body).toContain('已將 a.tw 加入優先抓取');
      expect(editorPage.body).toContain('aria-label="a.tw 取消插隊"');
      expect(editorPage.body).not.toContain('/site/z.tw/');
      expect((await app.inject(queuedPath)).body).not.toContain('name="expedite"');
      expect((await app.inject({ url: queuedPath, headers: { cookie: readerCookie } })).body).not.toContain('name="expedite"');
      expect((await loadCollection(pool, config(), month)).queue[0].domain).toBe('a.tw');
      expect((await post('/status/collection/priority', { ...queueChange, expedite: 'remove' }, readerCookie)).statusCode).toBe(403);
      expect((await loadCollection(pool, config(), month)).entries[0].expeditedAt).not.toBeNull();
      expect((await post('/status/collection/priority', { ...queueChange, expedite: 'remove' })).statusCode).toBe(303);
      expect((await loadCollection(pool, config(), month)).entries[0].expeditedAt).toBeNull();
      await recordCollectionAttempt(pool, month, 'a.tw', new Date(), 'response');
      const sitePath = '/site/a.tw/';
      const siteInput = { domain: 'a.tw', month, expedite: 'add', returnTo: 'site' };
      const sitePage = await app.inject({ url: sitePath, headers: { cookie } });
      expect(sitePage.body).toContain('name="returnTo" value="site"');
      expect(sitePage.body).toContain('name="expedite" value="add"');
      expect((await app.inject({ url: sitePath, headers: { cookie: readerCookie } })).body).not.toContain('name="expedite"');
      expect((await post('/status/collection/priority', siteInput, readerCookie)).statusCode).toBe(403);

      const siteQueued = await post('/status/collection/priority', siteInput);
      expect(siteQueued.statusCode).toBe(303);
      expect(siteQueued.headers.location).toBe(`${sitePath}?expedite=add`);
      const siteQueuedPage = await app.inject({ url: siteQueued.headers.location!, headers: { cookie } });
      expect(siteQueuedPage.body).toContain('已加入優先抓取。最早可重試時間為');
      expect(siteQueuedPage.body).toContain('name="expedite" value="remove"');
      const queuedEntry = (await loadCollection(pool, config(), month)).entries.find((e) => e.domain === 'a.tw')!;
      expect(queuedEntry.expeditedAt).not.toBeNull();
      expect(queuedEntry.status).toBe('retry-wait');

      const siteCancelled = await post('/status/collection/priority', { ...siteInput, expedite: 'remove' });
      expect(siteCancelled.headers.location).toBe(`${sitePath}?expedite=remove`);
      expect((await app.inject({ url: siteCancelled.headers.location!, headers: { cookie } })).body).toContain('已取消插隊。');
      await save('z.tw', month);
      const completePage = await app.inject({ url: '/site/z.tw/', headers: { cookie } });
      expect(completePage.body).not.toContain('name="expedite"');
      const stale = await post('/status/collection/priority', { ...siteInput, domain: 'z.tw' });
      expect(stale.headers.location).toBe('/site/z.tw/?expedite=unavailable');
      expect(await rows(pool, 'SELECT * FROM sends')).toEqual([]);
    } finally {
      await app.close();
    }
  });
  it('dispatches one expedited month ahead of permanent priorities while preserving retry waits', async () => {
    await watch('a.tw', 'b.tw', 'waiting.tw');
    await save('published.tw');
    await setCollectionPriority(pool, 'a.tw', 1, 'editor@example.com');
    await pool.query("UPDATE collector_control SET mode='distributed', activated_at=?, expires_at=?, promoted_at=?", [
      at,
      new Date(at.getTime() + DAY),
      at,
    ]);
    const distributed = { ...config(), distributedCollectors: true, collectorNode: 'local', budget: 1 };
    const earlier = new Date(at.getTime() - DAY);
    const expedited = new Date(at.getTime() - DAY / 2);
    await setCollectionExpedite(pool, '202610', 'waiting.tw', true, expedited);
    await recordCollectionAttempt(pool, '202610', 'waiting.tw', earlier, 'response');
    await setCollectionExpedite(pool, '202610', 'b.tw', true, expedited);
    await setCollectionExpedite(pool, '202610', 'b.tw', true, at);
    await recordCollectionAttempt(pool, '202610', 'b.tw', expedited, 'refused');
    const before = await loadCollection(pool, distributed, '202610', at);
    expect(before.entries.find((e) => e.domain === 'waiting.tw')).toMatchObject({
      status: 'retry-wait',
      expeditedAt: expedited.toISOString(),
    });
    expect(before.queue.map((e) => e.domain)).toEqual(['b.tw', 'a.tw']);
    expect(before.queue[0].expeditedAt).toBe(expedited.toISOString());

    const { request, sent } = fetcher();
    expect(await runOnce(pool, { config: distributed, request, now: () => at })).toMatchObject({ sent: 1, ok: 1 });
    expect(sent).toEqual(['b.tw']);
    const after = await loadCollection(pool, distributed, '202610', at);
    expect(after.entries.find((e) => e.domain === 'b.tw')).toMatchObject({ priorityOverride: 0, expeditedAt: null });
    expect(after.queue.map((e) => e.domain)).toEqual(['a.tw']);
  });
  it('shows only current, shared no-data waits in the progress card and its drill-down', async () => {
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const options = { ...config(), distributedCollectors: true, xvfbDir: '/panel', targetMonth: '202610' };
    const month = collectionMonth(options, now);
    await pool.query("UPDATE collector_control SET mode='distributed',continuous_at=?", [now]);
    await watch('final.tw', 'empty.tw', 'parse.tw', 'uncertain.tw', 'filled.tw', 'expired.tw', 'refused.tw', 'old.tw', 'browser.tw');
    await save('filled.tw', month, 50, null);
    for (const [domain, outcome, age, verified] of [
      ['final.tw', 'no-data', 180, 1],
      ['final.tw', 'no-data', 1, 1],
      ['empty.tw', 'no-data', 1, 1],
      ['parse.tw', 'error', 2, 1],
      ['uncertain.tw', 'no-data', 1, 0],
      ['filled.tw', 'no-data', 1, 1],
      ['expired.tw', 'no-data', 168, 1],
      ['refused.tw', 'refused', 1, 1],
      ['old.tw', 'no-data', 1, 1],
      ['browser.tw', 'error', 1, 0],
    ] as const) {
      await pool.query('INSERT INTO sends(domain,target_month,at,outcome,http_status,response_meta,node_id) VALUES (?,?,?,?,200,?,?)', [
        domain,
        domain === 'old.tw' ? '200001' : month,
        new Date(now.getTime() - age * 3600000),
        outcome,
        JSON.stringify({ httpClient: 'xvfb', panelNoEstimate: verified }),
        age === 1 ? 'local' : 'test-node',
      ]);
    }
    await pool.query(
      `INSERT INTO sends(domain,target_month,at,outcome,http_status,response_meta,node_id)
      VALUES ('filled.tw',?,?,'ok',200,'{"httpClient":"xvfb","panelFields":3,"panelGaps":{"countries":"parse-error"}}','local')`,
      [month, now],
    );
    const app = buildApp(pool, { config: options, logger: false, login: null });
    try {
      const $ = load((await app.inject('/status/')).body);
      const parseLink = $('.status-monthly a[href*="needs=panel-parse"]');
      expect(parseLink.text()).toContain('解析失敗 1');
      const parseList = load((await app.inject(parseLink.attr('href')!)).body);
      expect(parseList('tr[data-domain]')).toHaveLength(1);
      expect(parseList('tr[data-domain="filled.tw"] .collection-missing').text()).toContain('國家占比 · 解析失敗');
      const card = $('.status-collection .status-waits');
      expect(card.text()).toContain('暫時跳過 4 站');
      expect(card.text()).toContain('無估算 1');
      expect(card.text()).toContain('面板錯誤 2');
      expect(card.text()).toContain('無有效資料 1');
      expect(card.find('time').attr('datetime')).toBe(new Date(now.getTime() + 4 * 3600000).toISOString());
      const list = load((await app.inject(card.find('a').attr('href')!)).body);
      const rows = list('#collection-entries tbody tr');
      expect(
        rows
          .map((_, el) => list(el).attr('data-domain'))
          .get()
          .sort(),
      ).toEqual(['browser.tw', 'empty.tw', 'parse.tw', 'uncertain.tw']);
      expect(rows.first().attr('data-domain')).toBe('parse.tw');
      expect(rows.first().find('.collection-status').text()).toContain('面板錯誤');
      expect(list('[data-domain="empty.tw"] .compact-state time').first().attr('datetime')).toBe(
        new Date(now.getTime() + 167 * 3600000).toISOString(),
      );
      expect(list('select[name=needs] option:selected').val()).toBe('panel-wait');
      const status = await serviceStatus(pool, options, now);
      expect(status.watched).toBe(9);
      expect(status.collection?.noEstimateFinal).toBe(1);
      expect(status.queue.map((e) => e.domain)).not.toContain('final.tw');
      const finalList = load((await app.inject($('.status-monthly a[href*="state=no-estimate-final"]').attr('href')!)).body);
      expect(finalList('tr[data-domain="final.tw"] .collection-status').text()).toContain('本月無估算');
      expect(finalList('tr[data-domain]')).toHaveLength(1);
      expect(status.collection?.waitingRetry).toBe(4);
      expect(status.queue.map((entry) => entry.domain)).toContain('expired.tw');
      expect(status.queue.some((entry) => ['parse.tw', 'empty.tw', 'uncertain.tw', 'filled.tw'].includes(entry.domain))).toBe(false);
      const api = (await app.inject('/api/v1/collection')).json();
      expect(api.entries).toContainEqual(
        expect.objectContaining({
          domain: 'empty.tw',
          status: 'retry-wait',
          panelWait: 'no-estimate',
          automatic: false,
          nextAttemptAt: new Date(now.getTime() + 167 * 3600000).toISOString(),
        }),
      );
      expect((await loadCollection(pool, options, month, now)).summary.waitingRetry).toBe(4);
      const later = await serviceStatus(pool, options, new Date(now.getTime() + 167 * 3600000));
      expect(load(statusPage(later))('.status-waits')).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
  it('keeps automatic completion after the last retry and separates manual work', async () => {
    await watch('later.tw', 'sooner.tw', 'manual.tw');
    await syncCollections(pool, config(), at);
    await recordCollectionAttempt(pool, '202610', 'sooner.tw', new Date(at.getTime() - DAY), 'response');
    await recordCollectionAttempt(pool, '202610', 'later.tw', at, 'response');
    for (let i = 0; i < 3; i++) await recordCollectionAttempt(pool, '202610', 'manual.tw', at, 'no-data');
    const base = await serviceStatus(pool, config(), at);
    expect(base.collection).toMatchObject({ manualNeeded: 1, waitingRetry: 2, latestRetryAt: '2026-11-13T10:00:00.000Z' });
    const status = {
      ...base,
      policy: { ...base.policy, reason: null, resumeAt: null },
      contributors: { ...base.contributors, local: null, nodes: [] },
    };
    const next = (eta: string | null) =>
      load(statusPage({ ...status, throughput: { ...base.throughput!, conditionalCompletionAt: eta } }))('.status-collection');
    expect(next(null).text()).toContain('無法估算');
    const early = next('2026-11-10T14:00:00Z');
    expect(early.text().replace(/\s+/g, ' ')).toContain('自動收集最快 11/13 18:00 後完成');
    expect(early.find('.status-manual').text()).toContain('1 站需人工補登，不會自動完成');
    expect(early.find('.status-manual').attr('href')).toContain('state=manual-needed');
    // 150 hours for all three at this rate is 100 for the two that finish by themselves.
    expect(next('2026-11-16T16:00:00Z').text().replace(/\s+/g, ' ')).toContain('最快 11/14 22:00 後完成');
  });
  it('retries missing data with a durable delay and a monthly attempt budget, but does not penalize refusals', async () => {
    await watch('retry.tw');
    await syncCollections(pool, config(), at);
    await recordCollectionAttempt(pool, '202610', 'retry.tw', at, 'refused');
    expect((await loadCollection(pool, config(), '202610', at)).entries[0].attempts).toBe(0);
    await recordCollectionAttempt(pool, '202610', 'retry.tw', at, 'response');
    expect((await loadCollection(pool, config(), '202610', new Date(at.getTime() + DAY))).entries[0].status).toBe('retry-wait');
    expect((await loadCollection(pool, config(), '202610', new Date(at.getTime() + 3 * DAY))).entries[0].status).toBe('retry');
    await recordCollectionAttempt(pool, '202610', 'retry.tw', at, 'no-data');
    await recordCollectionAttempt(pool, '202610', 'retry.tw', at, 'no-data');
    expect((await loadCollection(pool, config(), '202610', new Date(at.getTime() + 4 * DAY))).entries[0].status).toBe('manual-needed');
  });
  it('does not exhaust a month retry budget while daily probes still return only old months', async () => {
    await watch('late.tw');
    await syncCollections(pool, config(), at);
    for (let i = 0; i < 4; i++) await recordCollectionAttempt(pool, '202610', 'late.tw', at, 'old-month');
    const next = new Date(at.getTime() + DAY);
    let e = (await loadCollection(pool, config(), '202610', next)).entries[0];
    expect(e).toMatchObject({ attempts: 4, budgetAttempts: 0, status: 'retry', automatic: true });
    await recordCollectionAttempt(pool, '202610', 'late.tw', next, 'response');
    e = (await loadCollection(pool, config(), '202610', new Date(next.getTime() + 3 * DAY))).entries[0];
    expect(e).toMatchObject({ attempts: 5, budgetAttempts: 1, status: 'retry' });
  });
  it('reserves every fifth send for retry work even when requests are paced one per run', async () => {
    await watch('fresh.tw', 'retry.tw');
    await syncCollections(pool, config(), at);
    await recordCollectionAttempt(pool, '202610', 'retry.tw', new Date(at.getTime() - 4 * DAY), 'response');
    await pool.query('INSERT INTO sends (domain,at,outcome,target_month) VALUES ?', [
      Array.from({ length: 4 }, () => ['used.tw', at, 'ok', '202610']),
    ]);
    expect((await loadCollection(pool, config(), '202610', at)).queue[0].domain).toBe('retry.tw');
  });
  it('shares rolling-hour and spacing controls across runners, pending sends and manual requests', async () => {
    await save('published.tw');
    const c = { ...config(), hourlyBudget: 2, minIntervalSeconds: 240 };
    const f = fetcher();
    expect(await runOnce(pool, { config: c, only: ['a.tw'], request: f.request, now: () => at })).toMatchObject({ sent: 1 });
    expect(await runOnce(pool, { config: c, only: ['b.tw'], request: f.request, now: () => new Date(at.getTime() + 1000) })).toMatchObject({
      skipped: expect.stringContaining('request spacing'),
    });
    const later = new Date(at.getTime() + 240000);
    await pool.query("INSERT INTO sends(domain,at,outcome) VALUES ('pending.tw',?,'pending')", [later]);
    expect(await fetchPolicy(pool, c, later)).toMatchObject({ reason: 'hourly-limit', hourly: { used: 2, remaining: 0 } });
    expect(await runOnce(pool, { config: c, only: ['b.tw'], request: f.request, now: () => later })).toMatchObject({
      skipped: expect.stringContaining('hourly request limit'),
    });
    expect((await fetchPolicy(pool, c, new Date(at.getTime() + 3_600_000))).hourly.used).toBe(1);
    expect(f.sent).toEqual(['a.tw']);
  });
  it('preserves provider Retry-After evidence and cooldown without charging domain retries', async () => {
    await watch('a.tw');
    await save('published.tw');
    let calls = 0;
    const request = (async () => {
      calls++;
      return new Response('', {
        status: 429,
        headers: { 'retry-after': '7200', 'x-ratelimit-remaining': '0', 'set-cookie': 'sensitive' },
      });
    }) as typeof fetch;
    await runOnce(pool, { config: config(), request, now: () => at });
    const [send] = await rows<{ response_meta: unknown }>(pool, 'SELECT response_meta FROM sends');
    const meta = typeof send.response_meta === 'string' ? JSON.parse(send.response_meta) : send.response_meta;
    expect(meta).toMatchObject({ 'retry-after': '7200', 'x-ratelimit-remaining': '0', retrySource: 'provider' });
    expect(JSON.stringify(meta)).not.toContain('sensitive');
    expect((await fetchPolicy(pool, config(), at)).coolingDownUntil).toBe('2026-11-10T12:00:00.000Z');
    expect(await runOnce(pool, { config: config(), request, now: () => new Date(at.getTime() + 240000) })).toMatchObject({
      skipped: expect.stringContaining('cooling down'),
    });
    expect(calls).toBe(1);
    expect((await fetchPolicy(pool, config(), at)).coolingDownUntil).toBe('2026-11-10T12:00:00.000Z');
    expect((await loadCollection(pool, config(), '202610', at)).entries[0].attempts).toBe(0);
  });
  it('serves public missing-field reports and prevents anonymous or cross-origin priority edits', async () => {
    await watch('a.tw');
    const app = buildApp(pool, { config: config(), login: null, logger: false });
    try {
      const report = await app.inject('/api/v1/collection?month=202610');
      expect(report.statusCode).toBe(200);
      expect(report.json().summary.total).toBe(1);
      expect(report.json().entries[0]).toHaveProperty('availableFields');
      expect(report.json().entries[0]).not.toHaveProperty('score');
      const page = await app.inject('/status/collection/?month=202610');
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain('逐站缺漏');
      expect(page.body).not.toContain('儲存優先級');
      expect(page.body).not.toContain('/site/a.tw/manual/');
      expect(page.body).not.toContain('<th class="l">操作</th>');
      expect((await app.inject('/api/v1/collection?month=202613')).statusCode).toBe(400);
      const write = await app.inject({
        method: 'POST',
        url: '/status/collection/priority',
        headers: { origin: 'https://evil.example' },
        payload: { domain: 'a.tw', priority: '1' },
      });
      expect(write.statusCode).toBe(403);
      expect(await rows(pool, 'SELECT * FROM collection_priorities')).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
