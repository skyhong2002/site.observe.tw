import { readFile } from 'node:fs/promises';
import { load } from 'cheerio';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, siteData } from '../src/app.ts';
import { loadCollection } from '../src/collection.ts';
import { continueCollectorDispatch } from '../src/collector-continuation.ts';
import { collectorForecastStatus } from '../src/collector-forecast.ts';
import { collectorSchedule } from '../src/collector-schedule.ts';
import { reviewLegacyScope } from '../src/collector-scope-review.ts';
import { createContributorPayload, saveContributorPayload } from '../src/contributor.ts';
import { claimContributorJob } from '../src/contributor-jobs.ts';
import { expirePendingSends, recoverContributorRefusals } from '../src/contributor-recovery.ts';
import { createPool, migrate, type Pool, rows } from '../src/db.ts';
import { advanceCollectorMode, collectorGate, collectorPermit, distributedStatus, reserveDomain } from '../src/distributed-collectors.ts';
import { fetchPolicy } from '../src/fetch-policy.ts';
import { statusPage } from '../src/pages.ts';
import { encodePanel, PANEL_AGENT } from '../src/panel-wire.ts';
import { backoffState, finishRecovery, refuseProvider } from '../src/provider-backoff.ts';
import { fetchProblems, loadCandidates, runConfig, runOnce } from '../src/scheduler.ts';
import { TrafficFetchError, trafficChannels } from '../src/similarweb.ts';
import { serviceStatus } from '../src/status.ts';
import { backfillPanel } from '../tools/backfill-panel.ts';
import { panelShares, panelText } from '../tools/xvfb-panel.ts';

const url = process.env.SITE_TEST_DB_URL;
const at = new Date('2026-11-20T00:00:00Z');
const base = () =>
  runConfig({
    SITE_RUN_BUDGET: '1',
    SITE_WEEKLY_BUDGET: 'auto',
    SITE_ADAPTIVE_BACKOFF: '1',
    SITE_DISTRIBUTED_COLLECTORS: '1',
    SITE_HOURLY_BUDGET: '2',
    SITE_MIN_INTERVAL_SECONDS: '2000',
    SITE_RECOVERY_DAILY_BUDGET: '5',
  });
const config = (node: string) => ({ ...base(), collectorNode: node });
const answer = (domain: string) =>
  JSON.stringify({ SiteName: domain, EstimatedMonthlyVisits: { '2026-10-01': 12345 }, Engagments: { Year: '2026', Month: '10' } });
describe.skipIf(!url)('distributed collectors isolation and accounting', () => {
  let pool: Pool;
  beforeAll(() => {
    pool = createPool(url, { size: 12, multipleStatements: true });
  });
  afterAll(async () => {
    await pool?.end();
  });
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(async () => {
    const tables = await rows<{ t: string }>(pool, 'SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE()');
    for (const { t } of tables) await pool.query(`DROP TABLE \`${t}\``);
    await migrate(pool);
    vi.stubEnv('SITE_COMMUNITY_ENABLED', '1');
    vi.stubEnv('SITE_CONTRIBUTOR_NODES', 'node-a,node-b');
    vi.stubEnv('SITE_CONTRIBUTOR_TRUST', 'node-a:10,node-b:10');
    vi.stubEnv('SITE_COLLECTOR_CANARY_NODES', 'local,node-a');
    await pool.query("UPDATE collector_control SET mode='distributed',activated_at=?,expires_at=?", [
      at,
      new Date(at.getTime() + 48 * 3600000),
    ]);
    await pool.query("INSERT INTO watches(requester,domain,kind,requested_at) VALUES ('tag','a.tw','watch',?),('tag','b.tw','watch',?)", [
      at,
      at,
    ]);
  });
  it('keeps per-node schedules when no canary is active', async () => {
    vi.stubEnv('SITE_COLLECTOR_CANARY_NODES', '');
    const app = buildApp(pool, { config: { ...base(), collectionEnabled: true }, login: null, logger: false });
    try {
      const response = await app.inject('/status/collection/?month=202610');
      expect(response.statusCode).toBe(200);
      const schedule = load(response.body)('.collection-schedule').text();
      expect(schedule).toContain('各節點分別收集');
      expect(schedule).not.toContain('每小時最多');
    } finally {
      await app.close();
    }
  });
  const panelConfig = () => ({ ...config('local'), collectionEnabled: true, xvfbDir: '/private/panel' });
  const summary = (domain: string, count = 1) =>
    `Weekly usage: ${count}/15
    ${domain} Similarweb platform Visits Over Time All Traffic Oct 2026 Aug Sep Oct
    Bounce Rate 54.21% Pages per Visit 3.25 Monthly Visits 3.2B Avg. Visit Duration 00:03:04`;
  const paired = () => ({ ...panelConfig(), xvfbProfileCount: 2, probeIntervalHours: 1 });
  it('charges the reserved profile through failures and limits both profiles by unassigned history and the node cap', async () => {
    const old = new Date(at.getTime() - 7200000);
    await pool.query(
      `INSERT INTO sends (node_id,domain,at,outcome,response_meta)
        VALUES ('local','old.tw',?,'error','{}'),
               ('local','a1.tw',?,'ok','{"panelProfile":"01","panelRemaining":2}'),
               ('local','b1.tw',?,'ok','{"panelProfile":"02","panelRemaining":12}'),
               ('local','a2.tw',?,'pending','{"panelProfile":"01"}'),
               ('local','a3.tw',?,'error','{"panelProfile":"01"}')`,
      Array(5).fill(old),
    );
    expect((await fetchPolicy(pool, paired(), at)).weekly).toMatchObject({
      limit: 30,
      used: 5,
      remaining: 12,
      profiles: { '01': { used: 4, remaining: 0 }, '02': { used: 2, remaining: 12 } },
    });
    expect((await fetchPolicy(pool, panelConfig(), at)).weekly.remaining).toBe(0);
    expect((await fetchPolicy(pool, { ...paired(), weeklyBudget: 6 }, at)).weekly.remaining).toBe(1);
    expect((await fetchPolicy(pool, { ...paired(), weeklyBudget: 0 }, at)).reason).toBe('disabled');
    const panelReader = vi.fn(async (_dir: string, domain: string, permit: () => Promise<string | null>, profile?: string) => {
      expect(profile).toBe('02');
      expect(await rows(pool, "SELECT JSON_VALUE(response_meta,'$.panelProfile') AS p FROM sends WHERE domain=?", [domain])).toEqual([
        { p: '02' },
      ]);
      expect(await permit()).toBeTruthy();
      return { status: 429, retryAt: '2026-11-21T00:00:00Z', summary: '' };
    });
    const options = { config: paired(), now: () => at, panelReader };
    expect(await runOnce(pool, options)).toMatchObject({ sent: 1, refused: true });
    expect(await fetchPolicy(pool, paired(), at)).toMatchObject({ reason: 'provider-cooldown', weekly: { remaining: 11 } });
    expect(await runOnce(pool, options)).toHaveProperty('skipped');
    expect(panelReader).toHaveBeenCalledTimes(1);
    expect((await fetchPolicy(pool, paired(), new Date('2026-11-23T00:00:00Z'))).weekly.remaining).toBe(30);
  });
  it('alternates after success, keeps spacing shared and stops at both displayed limits', async () => {
    vi.stubEnv('SITE_CONTRIBUTOR_TRUST', 'xvfb-panel:1');
    const panelReader = vi.fn(async (_dir: string, domain: string, permit: () => Promise<string | null>, _profile?: string) => {
      expect(await permit()).toBeTruthy();
      return { status: 200, retryAt: null, summary: summary(domain, 15) };
    });
    const options = { config: paired(), now: () => at, panelReader };
    expect(await runOnce(pool, options)).toMatchObject({ ok: 1 });
    expect(await fetchPolicy(pool, paired(), at)).toMatchObject({ reason: 'request-spacing', weekly: { remaining: 15 } });
    const later = new Date(at.getTime() + 3600000);
    expect(await runOnce(pool, { ...options, now: () => later })).toMatchObject({ ok: 1 });
    expect(panelReader.mock.calls.map((c) => c[3])).toEqual(['02', '01']);
    expect(await fetchPolicy(pool, paired(), later)).toMatchObject({ reason: 'weekly-limit', weekly: { remaining: 0 } });
  });
  const fleet = () => ({ ...paired(), xvfbProfileCount: 56, hourlyBudget: 5, minIntervalSeconds: 720 });
  it('caps a full fleet node at 840, including a retired profile charge, and resets on Monday', async () => {
    const old = new Date(at.getTime() - 7200000);
    const history = Array.from({ length: 838 }, (_, i) => [
      'local',
      'old.tw',
      old,
      'ok',
      JSON.stringify({ panelProfile: String(Math.floor(i / 15) + 1).padStart(2, '0') }),
    ]);
    history.push(['local', 'other.tw', old, 'ok', '{"panelProfile":"retired"}']);
    await pool.query('INSERT INTO sends(node_id,domain,at,outcome,response_meta) VALUES ?', [history]);
    expect(await fetchPolicy(pool, fleet(), at)).toMatchObject({
      panelProfile: '56',
      weekly: { limit: 840, remaining: 1, profiles: { '56': { used: 13, remaining: 2 } } },
    });
    const panelReader = vi.fn(async () => ({ status: null, summary: '', retryAt: null }));
    expect(await runOnce(pool, { config: fleet(), now: () => at, panelReader })).toMatchObject({ sent: 1, failed: 1 });
    expect(await fetchPolicy(pool, fleet(), at)).toMatchObject({ reason: 'weekly-limit', weekly: { used: 840, remaining: 0 } });
    expect((await fetchPolicy(pool, fleet(), new Date('2026-11-23T00:00:00Z'))).weekly.remaining).toBe(840);
  });
  it('applies the same spacing and rolling five-per-hour limit to reservations and permits', async () => {
    const full = { ...fleet(), hourlyBudget: 99, minIntervalSeconds: 0 };
    expect(await fetchPolicy(pool, full, at)).toMatchObject({ minIntervalSeconds: 720, hourly: { limit: 5 } });
    expect(await fetchPolicy(pool, { ...full, xvfbProfileCount: 2 }, at)).toMatchObject({ minIntervalSeconds: 1000, hourly: { limit: 4 } });
    const insert = async (seconds: number) => {
      const [r] = await pool.query(
        `INSERT INTO sends(node_id,domain,at,outcome,response_meta)
        VALUES ('local','old.tw',?,'pending','{"httpClient":"xvfb","panelProfile":"01"}')`,
        [new Date(at.getTime() - seconds * 1000)],
      );
      return (r as { insertId: number }).insertId;
    };
    for (const age of [3590, 2900, 2100, 1450]) await insert(age);
    const fifth = await insert(0);
    expect(await collectorPermit(pool, 'local', fifth, full, at)).toBeTruthy();
    expect(await fetchPolicy(pool, full, at)).toMatchObject({ reason: 'hourly-limit', hourly: { remaining: 0 } });
    expect(await collectorPermit(pool, 'local', await insert(0), full, at)).toBeNull();
  });
  it('does not let a profile start permit straddle the weekly reset', async () => {
    const before = new Date('2026-11-22T23:59:58Z');
    await pool.query('UPDATE collector_control SET continuous_at=?', [at]);
    await pool.query("INSERT INTO sends(id,node_id,domain,at,outcome) VALUES (42,'local','old.tw',?,'pending')", [before]);
    await pool.query(`UPDATE sends SET response_meta='{"httpClient":"xvfb","panelProfile":"01"}' WHERE id=42`);
    expect(await collectorPermit(pool, 'local', 42, fleet(), before)).toBeNull();
    await pool.query(`UPDATE sends SET response_meta='{"httpClient":"node-fetch"}' WHERE id=42`);
    expect(await collectorPermit(pool, 'local', 42, fleet(), before)).toBeTruthy();
  });
  it('never moves to another profile on an explicit quota screen', async () => {
    const panelReader = vi.fn(async () => ({ status: null, summary: 'Quota exceeded', retryAt: null }));
    expect(await runOnce(pool, { config: fleet(), now: () => at, panelReader })).toMatchObject({ sent: 1, failed: 1 });
    expect((await fetchPolicy(pool, fleet(), at)).weekly.remaining).toBe(0);
    expect(panelReader).toHaveBeenCalledTimes(1);
  });
  it('upgrades an old summary only once even if some channels remain unavailable', async () => {
    vi.stubEnv('SITE_CONTRIBUTOR_TRUST', 'xvfb-panel:1');
    const domain = 'a.tw';
    let now = at;
    const options = { config: paired(), only: [domain], now: () => now };
    const read = async () => ({
      status: 200,
      retryAt: null,
      summary: summary(domain),
      shares: { domain, month: '202609', countries: [{ code: 'TW', share: 1 }], channels: { Direct: 0 } },
    });
    expect(await runOnce(pool, { ...options, panelReader: read })).toMatchObject({ ok: 1 });
    expect(await rows(pool, 'SELECT JSON_LENGTH(fields) n FROM contributor_observations')).toEqual([{ n: 4 }]);
    await pool.query("UPDATE sends SET response_meta=JSON_REMOVE(response_meta,'$.panelFields')");
    vi.stubEnv('SITE_CONTRIBUTOR_TRUST', 'xvfb-panel:1,node-a:10');
    await saveContributorPayload(
      pool,
      createContributorPayload({
        domain,
        targetMonth: '202610',
        fetchedAt: at.toISOString(),
        sourceNode: 'node-a',
        sourceVersion: 'test',
        responseStatus: 200,
        payload: { visits: 1, bounceRate: 0, pagesPerVisit: 1, timeOnSite: 0 },
      }),
    );
    now = new Date(at.getTime() + 3600000);
    const panelReader = vi.fn(async () => ({
      ...(await read()),
      shares: { domain, month: '202610', countries: [{ code: 'TW', share: 0.8 }], channels: { Direct: 0 } },
    }));
    expect(await runOnce(pool, { ...options, panelReader })).toMatchObject({ ok: 1 });
    expect(await rows(pool, "SELECT MAX(JSON_LENGTH(fields)) n FROM contributor_observations WHERE source_node='xvfb-panel'")).toEqual([
      { n: 6 },
    ]);
    now = new Date(at.getTime() + 7200000);
    await runOnce(pool, { ...options, panelReader });
    expect(panelReader).toHaveBeenCalledTimes(1);
  });
  it('persists all fifteen fields without replacing the displayed visit estimate', async () => {
    vi.stubEnv('SITE_CONTRIBUTOR_TRUST', 'xvfb-panel:1');
    const channels = Object.fromEntries(trafficChannels.map((c) => [c, 0]));
    const panelReader = async (_: string, domain: string) => ({
      status: 200,
      retryAt: null,
      summary: summary(domain),
      shares: { domain, month: '202610', countries: [{ code: 'TW', share: 0.8 }], channels },
    });
    expect(await runOnce(pool, { config: paired(), now: () => at, panelReader })).toMatchObject({ ok: 1 });
    expect(await rows(pool, "SELECT JSON_LENGTH(fields) n, JSON_VALUE(payload,'$.visits') visits FROM contributor_observations")).toEqual([
      { n: 15, visits: '3200000000' },
    ]);
  });
  it('reserves and permits one Xvfb panel, then saves only a provenance-bearing estimate', async () => {
    vi.stubEnv('SITE_CONTRIBUTOR_TRUST', 'xvfb-panel:1');
    const request = vi.fn();
    const panelReader = vi.fn(async (_dir: string, domain: string, permit: () => Promise<string | null>) => {
      expect(await rows(pool, "SELECT domain FROM sends WHERE outcome='pending' AND node_id='local'")).toEqual([{ domain }]);
      expect(await permit()).toBe(new Date(at.getTime() + 5000).toISOString());
      expect(await permit()).toBeNull();
      return { status: 200, retryAt: null, summary: summary(domain, 15) };
    });
    const options = { config: panelConfig(), now: () => at, request, panelReader };
    expect(await runOnce(pool, options)).toMatchObject({ ok: 1, sent: 1 });
    expect(request).not.toHaveBeenCalled();
    expect(
      await rows(
        pool,
        'SELECT source_node,source_version,target_month,response_status,JSON_VALUE(payload,"$.visits") AS visits FROM contributor_observations',
      ),
    ).toMatchObject([
      { source_node: 'xvfb-panel', source_version: 'xvfb-6.12.27', target_month: '202610', response_status: 200, visits: '3200000000' },
    ]);
    expect(await rows(pool, 'SELECT * FROM traffic_months')).toEqual([]);
    expect(await rows(pool, 'SELECT * FROM traffic_profiles')).toEqual([]);
    expect(await rows(pool, 'SELECT attempts FROM collection_domains WHERE attempts>0')).toEqual([]);
    expect(await rows(pool, 'SELECT * FROM fetch_state')).toEqual([]);
    const later = new Date(at.getTime() + 3600000);
    expect(await fetchPolicy(pool, panelConfig(), later)).toMatchObject({ reason: 'weekly-limit', weekly: { remaining: 0 } });
    expect(await runOnce(pool, { ...options, now: () => later })).toHaveProperty('skipped');
    expect(panelReader).toHaveBeenCalledTimes(1);
    expect((await fetchPolicy(pool, { ...panelConfig(), collectorNode: 'node-a' }, later)).weekly.limit).toBeNull();
    expect((await fetchPolicy(pool, panelConfig(), new Date('2026-11-23T00:00:01Z'))).weekly.remaining).toBe(15);
  });
  it.each(['domain', 'month', 'invalid', 'limit', 'consent', 'conflict', 'retry', 'refused'])(
    'rejects unsafe summary fallback: %s',
    async (reason) => {
      const panelReader = vi.fn(async (_: string, domain: string, permit: () => Promise<string | null>) => {
        expect(await permit()).toBeTruthy();
        return {
          status: reason === 'refused' ? 403 : 200,
          retryAt: reason === 'retry' ? '2026-11-21T00:00:00Z' : null,
          summary:
            reason === 'limit'
              ? 'Weekly limit reached'
              : reason === 'consent'
                ? 'I agree'
                : reason === 'conflict'
                  ? summary('other.tw')
                  : '',
          shares: {
            domain: reason === 'domain' ? 'other.tw' : domain,
            month: reason === 'month' ? '202609' : '202610',
            countries: [],
            channels: {},
            fallback: { visits: 12345, bounceRate: reason === 'invalid' ? 2 : 0, pagesPerVisit: 2, timeOnSite: 0 },
          },
        };
      });
      await runOnce(pool, { config: paired(), now: () => at, panelReader });
      expect(panelReader).toHaveBeenCalledTimes(1);
      expect(await rows(pool, 'SELECT outcome FROM sends')).toEqual([
        { outcome: ['retry', 'refused'].includes(reason) ? 'refused' : 'error' },
      ]);
      expect(await rows(pool, 'SELECT id FROM contributor_observations')).toEqual([]);
    },
  );
  it('keeps malformed or wrong-month panel results out of storage and never falls back to HTTP', async () => {
    const request = vi.fn();
    const options = {
      config: panelConfig(),
      now: () => at,
      request,
      panelReader: async () => ({ status: 200, retryAt: null, summary: summary('a.tw').replace('Oct 2026', 'Sep 2026') }),
    };
    expect(await runOnce(pool, options)).toMatchObject({ sent: 1, failed: 1 });
    expect(await rows(pool, 'SELECT * FROM contributor_observations')).toEqual([]);
    expect(await rows(pool, 'SELECT outcome FROM sends')).toEqual([{ outcome: 'error' }]);
    expect(await rows(pool, 'SELECT attempts FROM collection_domains WHERE attempts>0')).toEqual([]);
    expect(await rows(pool, 'SELECT * FROM fetch_state')).toEqual([]);
    expect(request).not.toHaveBeenCalled();
    const waiting = await loadCollection(pool, options.config, '202610', at);
    expect(waiting.entries.find((e) => e.domain === 'a.tw')).toMatchObject({ attempts: 1, budgetAttempts: 0, panelWait: 'old-month' });
    expect((await fetchPolicy(pool, options.config, at)).reason).toBe('waiting-for-month');
    for (let i = 0; i < 2; i++) await pool.query('INSERT INTO runs(started_at,finished_at,budget,sent,failed) VALUES(?,?,1,1,1)', [at, at]);
    expect(await fetchProblems(pool, options.config, at)).toEqual([]);
    await pool.query("UPDATE sends SET response_meta=JSON_SET(response_meta,'$.panelIssue','parse')");
    expect(await fetchProblems(pool, options.config, at)).toHaveLength(1);
  });
  it('backfills matching permits once and separates resolved omissions from measured values', async () => {
    vi.stubEnv('SITE_CONTRIBUTOR_TRUST', 'xvfb-panel:1');
    const shares = panelShares(
      {
        SiteName: 'a.tw',
        Engagments: { Year: 2026, Month: 10, Visits: '3210000000', TimeOnSite: '184.2' },
        EstimatedMonthlyVisits: { '2026-10-01': 3210000000, '2026-09-01': 143, '2026-08-01': 0 },
        TrafficSources: { ...Object.fromEntries(trafficChannels.map((k) => [k, 0])), DisplayAds: null },
        TopCountryShares: [],
        GlobalRank: { Rank: 17 },
        CountryRank: { CountryCode: 'TW', Rank: 2 },
        CategoryRank: { Category: 'News', Rank: '1' },
        Category: 'News',
        Title: 'Title',
        TopKeywords: [{ Name: 'word', Volume: 42 }],
      },
      'a.tw',
      at,
    )!;
    const options = {
      config: paired(),
      only: ['a.tw'],
      now: () => at,
      panelReader: async () => ({ status: 200, retryAt: null, summary: summary('a.tw').replace('54.21%', 'N/A') }),
    };
    expect(await runOnce(pool, options)).toMatchObject({ ok: 1 });
    await pool.query("UPDATE sends SET permit_at=?,response_meta=JSON_SET(response_meta,'$.panelProfile','01')", [at]);
    const [row] = await rows<{ id: number }>(pool, 'SELECT id FROM sends');
    const hit = { ...row, node: 'local', p: '01', date: at.getTime(), shares };
    expect(await backfillPanel(pool, { ...hit, p: '02' }, true)).toBe('mismatch');
    expect(await backfillPanel(pool, hit)).toBe('enriched');
    expect(await backfillPanel(pool, hit, true)).toBe('enriched');
    expect(await backfillPanel(pool, hit, true)).toBe('existing');
    const site = await siteData(pool, 'a.tw');
    expect(site?.profile).toMatchObject({ globalRank: 17, countryRank: { rank: 2 }, categoryRank: { rank: 1 }, timeOnSite: 184.2 });
    expect(site?.panelRecords?.[0]).toMatchObject({ title: 'Title', display: { visits: 3200000000 }, keywords: [{ Name: 'word' }] });
    expect(site?.profile?.pagesPerVisit).toBe(3.25);
    expect(site?.panelRecords?.[0].precision?.pagesPerVisit).toBe('display');
    expect(site?.months[0].provenance?.adopted).toBe(true);
    expect(site?.months.map((m) => m.community)).toEqual([143 / 1e6, 3210]);
    const collection = await loadCollection(pool, paired(), '202610', at);
    expect(collection.summary).toMatchObject({ unavailable: 1, resolved: 1, complete: 0 });
    expect(collection.entries.find((e) => e.domain === 'a.tw')).toMatchObject({
      automatic: false,
      status: 'unavailable',
      fieldStates: { countries: 'unavailable', 'channels.DisplayAds': 'unavailable', bounceRate: 'unavailable' },
    });
    const happy = await serviceStatus(pool, paired(), at);
    expect(load(statusPage(happy))('.status-progress-number').text()).toContain('50.0%');
  });
  it('saves a low-traffic partial panel once, including genuine zero shares', async () => {
    vi.stubEnv('SITE_CONTRIBUTOR_TRUST', 'xvfb-panel:1');
    const panelReader = vi.fn(async (_: string, domain: string) => ({
      status: 200,
      retryAt: null,
      summary: summary(domain).replace('3.2B', '43').replace('00:03:04', 'N/A'),
      shares: { domain, month: '202610', countries: [{ code: 'TW', share: 1 }], channels: { GenAi: 0 } },
    }));
    const options = { config: paired(), panelReader, only: ['a.tw'] };
    expect(await runOnce(pool, { ...options, now: () => at })).toMatchObject({ ok: 1 });
    expect(
      await rows(
        pool,
        `SELECT JSON_VALUE(payload,'$.visits') visits,JSON_VALUE(payload,'$.channels.GenAi') ai,
      JSON_CONTAINS_PATH(payload,'one','$.timeOnSite') duration, JSON_LENGTH(fields) n FROM contributor_observations`,
      ),
    ).toEqual([{ visits: '43', ai: '0', duration: 0, n: 5 }]);
    await runOnce(pool, { ...options, now: () => new Date(at.getTime() + 3600000) });
    expect(panelReader).toHaveBeenCalledTimes(1);
    const collection = await loadCollection(pool, paired(), '202610', at);
    expect(collection.entries.find((e) => e.domain === 'a.tw')).toMatchObject({
      status: 'partial',
      automatic: false,
      attempts: 1,
      fieldStates: { 'channels.GenAi': 'present', 'channels.DisplayAds': 'unknown', timeOnSite: 'unavailable', visits: 'present' },
    });
    expect(collection.summary).toMatchObject({ finished: 1, partialFinal: 1, remainingAutomatic: 1 });
    const status = await serviceStatus(pool, paired(), at);
    expect(status.throughput).toMatchObject({ remainingDomains: 1, first7d: { requests: 1, saved: 1, rate: 1 } });
    expect(status.queue.map((e) => e.domain)).toEqual(['b.tw']);
  });
  it('shares a confirmed empty result across nodes for the configured retry window only', async () => {
    const config = { ...paired(), collectionRetryHours: 3 };
    const panelReader = vi.fn(async (_: string, domain: string) => ({
      status: null,
      retryAt: null,
      summary: domain + ' Visits Over Time No data available',
    }));
    const options = { config, panelReader, only: ['a.tw'] };
    expect(await runOnce(pool, { ...options, now: () => at })).toMatchObject({ sent: 1, ok: 0, failed: 1 });
    expect(await rows(pool, 'SELECT outcome,http_status FROM sends')).toEqual([{ outcome: 'no-data', http_status: null }]);
    expect(await rows(pool, 'SELECT id FROM contributor_observations')).toEqual([]);
    const request = vi.fn();
    await runOnce(pool, {
      ...options,
      config: { ...config, collectorNode: 'node-a', xvfbContributors: false },
      request,
      now: () => new Date(at.getTime() + 3600000),
    });
    expect(request).not.toHaveBeenCalled();
    expect(await rows(pool, 'SELECT id FROM sends')).toHaveLength(1);
    await pool.query("UPDATE sends SET node_id='node-a'");
    await runOnce(pool, { ...options, now: () => new Date(at.getTime() + 3600000) });
    expect(panelReader).toHaveBeenCalledTimes(1);
    await runOnce(pool, { ...options, now: () => new Date(at.getTime() + 3 * 3600000) });
    expect(panelReader).toHaveBeenCalledTimes(2);
  });
  const afterHours = (hours: number) => new Date(+at + hours * 3600000);
  it('stops verified empty panels across collectors after one recheck and starts fresh at Taipei rollover', async () => {
    await pool.query('UPDATE collector_control SET continuous_at=?', [at]);
    const opts = { ...paired(), xvfbContributors: true };
    const panelReader = vi.fn(async (_: string, domain: string) => ({
      status: 200,
      retryAt: null,
      summary: domain + ' Visits Over Time No data available',
      shares: { domain, month: '202610', countries: [], channels: {}, noEstimate: true as const },
    }));
    const run = (h: number) => runOnce(pool, { config: opts, only: ['a.tw'], panelReader, now: () => afterHours(h) });
    const state = async (h: number) =>
      (await loadCollection(pool, { ...opts, collectorNode: 'node-a' }, '202610', afterHours(h))).entries.find((e) => e.domain === 'a.tw');
    expect(await run(0)).toMatchObject({ sent: 1, failed: 0 });
    expect(await state(1)).toMatchObject({ attempts: 1, status: 'retry-wait', nextAttemptAt: afterHours(168).toISOString() });
    await run(167);
    expect(panelReader).toHaveBeenCalledTimes(1);
    const ready = await loadCollection(pool, opts, '202610', afterHours(168));
    expect(ready.queue.map((e) => e.domain)).toEqual(['b.tw', 'a.tw']);
    expect(await run(168)).toMatchObject({ sent: 1 });
    expect(await state(169)).toMatchObject({ attempts: 2, status: 'no-estimate-final', automatic: false, nextAttemptAt: null });
    await run(336);
    expect(panelReader).toHaveBeenCalledTimes(2);
    expect(await rows(pool, 'SELECT id FROM contributor_observations')).toHaveLength(0);
    const status = await serviceStatus(pool, opts, afterHours(169));
    expect(status.throughput).toMatchObject({ first7d: { requests: 0 }, retry7d: { requests: 1, saved: 0 }, remainingDomains: 1 });
    const next = await loadCollection(pool, opts, '202611', new Date('2026-12-06T16:00:00Z'));
    expect(next.entries.find((e) => e.domain === 'a.tw')).toMatchObject({ status: 'pending', attempts: 0, automatic: true });
    await pool.query("DELETE FROM watches WHERE domain='b.tw'");
    expect(await runOnce(pool, { config: opts, panelReader, now: () => afterHours(337) })).toMatchObject({ idleRetry: null, sent: 0 });
    await pool.query("INSERT INTO watches(requester,domain,kind,requested_at) VALUES ('tag','new.tw','watch',?)", [afterHours(338)]);
    expect(await runOnce(pool, { config: opts, panelReader, now: () => afterHours(338) })).toMatchObject({ sent: 1 });
    expect(panelReader.mock.calls.at(-1)?.[1]).toBe('new.tw');
    expect((await loadCollection(pool, opts, '202610', afterHours(338))).entries.find((e) => e.domain === 'new.tw')).toMatchObject({
      status: 'deferred',
      resolved: true,
      automatic: false,
    });
    expect((await loadCollection(pool, opts, '202610', new Date('2026-12-08'))).entries.find((e) => e.domain === 'new.tw')).toMatchObject({
      status: 'deferred',
      resolved: true,
    });
  });
  it.each([
    ['browser', [0.5, 6, 24]],
    ['parse', [6, 24]],
  ] as const)('bounds %s failures even across nodes', async (issue, delays) => {
    const opts = { ...paired(), xvfbContributors: true };
    const panelReader = async () => {
      if (issue === 'browser') throw Error('timeout');
      return { status: 200, retryAt: null, summary: 'bad caption' };
    };
    await runOnce(pool, { config: opts, only: ['a.tw'], panelReader, now: () => at });
    const state = async (h: number) =>
      (await loadCollection(pool, { ...opts, collectorNode: 'node-a' }, '202610', afterHours(h))).entries.find((e) => e.domain === 'a.tw');
    let elapsed = 0;
    for (const [i, delay] of delays.entries()) {
      expect(await state(elapsed)).toMatchObject({
        status: 'retry-wait',
        attempts: i + 1,
        nextAttemptAt: afterHours(elapsed + delay).toISOString(),
        fieldStates: { visits: issue === 'browser' ? 'unknown' : 'parse-error' },
      });
      elapsed += delay;
      expect(await state(elapsed)).toMatchObject({ automatic: true });
      await pool.query(
        "INSERT INTO sends(domain,node_id,target_month,at,outcome,http_status,response_meta) VALUES('a.tw','node-a','202610',?,'error',?,?)",
        [afterHours(elapsed), issue === 'browser' ? null : 200, JSON.stringify({ httpClient: 'xvfb', panelIssue: issue })],
      );
    }
    expect(await state(100)).toMatchObject({ status: 'manual-needed', nextAttemptAt: null, automatic: false });
  });
  it('uses category delays and the shared error cap for mixed panel failures', async () => {
    for (const [hour, issue] of [
      [0, 'browser'],
      [1, 'browser'],
      [7, 'parse'],
      [13, 'no-data'],
    ] as const) {
      await pool.query(
        "INSERT INTO sends(domain,node_id,target_month,at,outcome,http_status,response_meta) VALUES('a.tw','node-a','202610',?,?,?,?)",
        [
          afterHours(hour),
          issue === 'no-data' ? 'no-data' : 'error',
          issue === 'browser' ? null : 200,
          JSON.stringify({ httpClient: 'xvfb', panelIssue: issue }),
        ],
      );
    }
    const state = async (h: number) =>
      (await loadCollection(pool, paired(), '202610', afterHours(h))).entries.find((e) => e.domain === 'a.tw');
    expect(await state(7)).toMatchObject({ attempts: 3, status: 'retry-wait', nextAttemptAt: afterHours(13).toISOString() });
    expect(await state(13)).toMatchObject({ attempts: 4, status: 'manual-needed', automatic: false });
  });
  it('holds open reservations and counts late replies once without charging refusals or old-month probes', async () => {
    await pool.query(
      `INSERT INTO sends(domain,node_id,target_month,at,outcome,http_status,response_meta) VALUES
      ('a.tw','node-a','202610',?,'error',200,'{"httpClient":"xvfb","panelIssue":"old-month"}'),
      ('a.tw','node-a','202610',?,'refused',429,'{"httpClient":"xvfb"}'),
      ('a.tw','local','202610',?,'pending',null,'{"httpClient":"xvfb"}')`,
      [at, afterHours(2), afterHours(3)],
    );
    const state = async () => (await loadCollection(pool, paired(), '202610', afterHours(4))).entries.find((e) => e.domain === 'a.tw');
    expect(await state()).toMatchObject({ status: 'collecting', automatic: false, attempts: 1, budgetAttempts: 0 });
    await pool.query(
      `UPDATE sends SET outcome='no-data',http_status=200,response_meta='{"httpClient":"xvfb","panelNoEstimate":1}' WHERE outcome='pending'`,
    );
    for (let i = 0; i < 2; i++)
      expect(await state()).toMatchObject({ status: 'retry-wait', attempts: 2, budgetAttempts: 1, panelWait: 'no-estimate' });
  });
  it('closes a month only after repeated confirmed zeros despite caption failures', async () => {
    const meta = { httpClient: 'xvfb', panelIssue: 'parse', panelNoEstimate: 1, panelEvidence: { month: '202610', visits: { 202610: 0 } } };
    const state = async () => (await loadCollection(pool, paired(), '202610', at)).entries.find((e) => e.domain === 'a.tw');
    await pool.query(
      "INSERT INTO sends(domain,at,permit_at,node_id,outcome,http_status,target_month,response_meta) VALUES('a.tw',?,?,'local','error',200,'202610',?)",
      [afterHours(-72), afterHours(-72), JSON.stringify(meta)],
    );
    expect(await state()).toMatchObject({ resolved: false, status: 'retry', automatic: true });
    await pool.query(
      "INSERT INTO sends(domain,at,permit_at,node_id,outcome,http_status,target_month,response_meta) VALUES('a.tw',?,?,'node-a','error',200,'202610',?)",
      [at, at, JSON.stringify(meta)],
    );
    expect(await state()).toMatchObject({
      resolved: true,
      status: 'no-estimate-final',
      automatic: false,
      fieldStates: { visits: 'unavailable' },
      panelHistory: [{ result: 'error' }, { result: 'error' }],
    });
    await pool.query("UPDATE sends SET outcome='no-data' WHERE node_id='local'");
    expect(await state()).toMatchObject({ resolved: true });
    for (const evidence of [null, { month: '202609', visits: { 202610: 0 } }, { month: '202610', visits: { 202610: 99 } }]) {
      await pool.query("UPDATE sends SET response_meta=? WHERE node_id='node-a'", [JSON.stringify({ ...meta, panelEvidence: evidence })]);
      expect(await state()).toMatchObject({ resolved: false });
    }
  });
  it('retains evidence on blank zero panels while preserving the error and only publishing prior positive visits', async () => {
    vi.stubEnv('SITE_CONTRIBUTOR_TRUST', 'xvfb-panel:1');
    const shares = panelShares(
      {
        SiteName: 'a.tw',
        Engagments: { Year: 2026, Month: 10, Visits: '0' },
        EstimatedMonthlyVisits: { '2026-10-01': 0, '2026-09-01': 42 },
        TopCountryShares: [{ CountryCode: 'TW', Value: 1 }],
      },
      'a.tw',
      at,
    );
    await runOnce(pool, {
      config: paired(),
      only: ['a.tw'],
      now: () => at,
      panelReader: async () => ({ summary: '', status: 200, retryAt: null, shares }),
    });
    expect(
      await rows(pool, "SELECT outcome,JSON_VALUE(response_meta,'$.panelEvidence.signals.countries[0].code') code FROM sends"),
    ).toEqual([{ outcome: 'error', code: 'TW' }]);
    expect(await rows(pool, 'SELECT target_month FROM contributor_observations')).toEqual([{ target_month: '202609' }]);
  });
  it('shares a verified zero-estimate wait and preserves only useful shares without publishing zero visits', async () => {
    const panelReader = vi.fn(async (_: string, domain: string) => ({
      status: 200,
      retryAt: null,
      summary: panelText('Weekly usage: 15/15 ' + domain + ' Visits Over Time No data available Geography No data available', domain),
      shares: { domain, month: '202610', countries: [], channels: { Direct: 1, GenAi: 0 }, noEstimate: true as const },
    }));
    const options = { config: paired(), panelReader, only: ['a.tw'] };
    await runOnce(pool, { ...options, now: () => at });
    expect(
      await rows(
        pool,
        `SELECT outcome,JSON_VALUE(response_meta,'$.panelRemaining') remaining,
      JSON_VALUE(response_meta,'$.panelChannels.Direct') direct FROM sends`,
      ),
    ).toEqual([{ outcome: 'no-data', remaining: '0', direct: '1' }]);
    expect(await rows(pool, 'SELECT id FROM contributor_observations')).toEqual([]);
    await pool.query("UPDATE sends SET node_id='node-a'");
    await runOnce(pool, { ...options, now: () => new Date(at.getTime() + 3600000) });
    expect(panelReader).toHaveBeenCalledTimes(1);
  });
  it('accepts only confirmed Xvfb answers for readiness without counting them as saves', async () => {
    const config = paired();
    await pool.query('INSERT INTO runs(started_at,budget,sent,failed) VALUES (?,1,1,1),(?,1,1,1)', [at, at]);
    const panelReader = async (_: string, domain: string) => ({
      status: 200,
      retryAt: null,
      summary: domain + ' Visits Over Time No data available',
      shares: { domain, month: '202610', countries: [], channels: {}, noEstimate: true as const },
    });
    const result = await runOnce(pool, { config, panelReader, only: ['a.tw'], now: () => at });
    expect(await fetchProblems(pool, config, at)).toEqual([]);
    expect(result).toMatchObject({ sent: 1, ok: 0, failed: 0 });
    expect(await fetchProblems(pool, config, new Date(at.getTime() + 4 * 3600000))).toEqual([expect.stringContaining('worker')]);
    for (const invalid of ['refused=1', 'finished_at=NULL']) {
      await pool.query('UPDATE runs SET refused=0, finished_at=?, ' + invalid + ' ORDER BY id DESC LIMIT 1', [at]);
      expect(await fetchProblems(pool, config, at)).toEqual([expect.stringContaining('got no answer')]);
    }
    await pool.query('UPDATE runs SET finished_at=?', [at]);
    await pool.query("UPDATE sends SET http_status=NULL,response_meta=JSON_SET(response_meta,'$.panelCacheHttpStatus',200)");
    expect(await fetchProblems(pool, config, at)).toEqual([expect.stringContaining('got no answer')]);
  });
  it('credits a late verified contributor answer only to its original run', async () => {
    const old = new Date(at.getTime() - 180000);
    for (let i = 0; i < 3; i++)
      await pool.query("INSERT INTO runs(started_at,finished_at,budget,sent,failed,note) VALUES (?,?,1,1,1,'timeout')", [old, old]);
    await pool.query(
      `INSERT INTO sends(id,node_id,domain,target_month,at,outcome,permit_at,response_meta)
      VALUES (101,'node-a','a.tw','202610',?,'error',?,'{"httpClient":"xvfb","panelRunId":1}')`,
      [old, old],
    );
    const reply = {
      domain: 'xvfb:a.tw',
      requestId: '101',
      fetchedAt: old.toISOString(),
      ...encodePanel({
        status: 200,
        retryAt: null,
        summary: 'a.tw Visits Over Time No data available',
        shares: { domain: 'a.tw', month: '202610', countries: [], channels: {}, noEstimate: true },
      }),
    };
    await pool.query(
      `INSERT INTO contributor_jobs(send_id,source_node,domain,created_at,expires_at,claimed_at,completed_at,result)
      VALUES (101,'node-a','xvfb:a.tw',?,?,?,?,?)`,
      [old, old, old, at, JSON.stringify({ sourceVersion: PANEL_AGENT + 'test', reply })],
    );
    expect(await fetchProblems(pool, base(), at)).toEqual([expect.stringContaining('got no answer')]);
    await recoverContributorRefusals(pool, base(), at);
    expect(await rows(pool, 'SELECT outcome FROM sends')).toEqual([{ outcome: 'no-data' }]);
    expect(await fetchProblems(pool, base(), at)).toEqual([]);
    await pool.query('INSERT INTO runs(started_at,finished_at,budget,sent,failed) VALUES (?,?,1,1,1)', [old, old]);
    expect(await fetchProblems(pool, base(), at)).toEqual([expect.stringContaining('got no answer')]);
  });
  it('separates verified live and cached no-estimates across the dashboard and node totals', async () => {
    for (const [node, outcome, status, extra] of [
      ['local', 'no-data', 200, {}],
      ['local', 'no-data', null, {}],
      ['local', 'no-data', 200, { panelNoEstimate: null }],
      ['local', 'error', 200, {}],
      ['local', 'pending', null, {}],
      ['node-a', 'no-data', 429, { panelCacheHttpStatus: 200 }],
      ['node-a', 'no-data', 200, { reason: 'quota-exceeded' }],
      ['node-a', 'no-data', null, { panelCacheHttpStatus: 200 }],
    ] as const) {
      await pool.query("INSERT INTO sends(node_id,domain,at,outcome,http_status,response_meta) VALUES (?,'a.tw',?,?,?,?)", [
        node,
        at,
        outcome,
        status,
        JSON.stringify({ httpClient: 'xvfb', panelNoEstimate: 1, ...extra }),
      ]);
    }
    await pool.query(`INSERT INTO contributor_jobs(send_id,source_node,domain,created_at,expires_at)
      SELECT id,node_id,domain,at,at FROM sends WHERE node_id='node-a'`);
    const status = await serviceStatus(pool, paired(), at);
    expect(status.last24h).toEqual({ 'no-estimate': 2, 'no-data': 2, error: 1, pending: 1, refused: 2 });
    expect(status.contributors.local?.last24h).toEqual({
      requests: 5,
      successfulRequests: 0,
      noEstimate: 1,
      refused: 0,
      failed: 3,
      pending: 1,
    });
    expect(status.contributors.nodes.find((n) => n.id === 'node-a')).toMatchObject({
      lastRequest: { outcome: 'no-estimate', httpStatus: null },
      last24h: { requests: 3, successfulRequests: 0, noEstimate: 1, refused: 2, failed: 0, pending: 0 },
    });
    const $ = load(statusPage(status));
    expect(
      $('.status-counts div')
        .map((_, el) => $(el).text())
        .get(),
    ).toEqual(['近 24 小時已存0', '無估算2', '拒絕2', '其他失敗3', '待確認1']);
    expect($('#status-requests .status-result').first().text()).toContain('無估算');
    expect($('#status-requests .status-result').first().hasClass('down')).toBe(false);
  });
  it('holds ambiguous captions as parse failures across nodes even without a zero flag', async () => {
    const panelReader = vi.fn(async (_: string, domain: string) => ({
      status: 200,
      retryAt: null,
      summary: 'Weekly usage: 7/15 Unrecognized panel',
      shares: { domain, month: '202610', countries: [], channels: {}, noEstimate: true as const },
    }));
    const options = { config: paired(), panelReader, only: ['a.tw'] };
    await runOnce(pool, { ...options, now: () => at });
    expect(await rows(pool, 'SELECT outcome FROM sends')).toEqual([{ outcome: 'error' }]);
    await pool.query("UPDATE sends SET node_id='node-a'");
    const later = () => new Date(at.getTime() + 3600000);
    await runOnce(pool, { ...options, now: later });
    expect(panelReader).toHaveBeenCalledTimes(1);
    await pool.query("UPDATE sends SET response_meta=JSON_REMOVE(response_meta,'$.panelNoEstimate')");
    await runOnce(pool, { ...options, now: later });
    expect(panelReader).toHaveBeenCalledTimes(1);
    await runOnce(pool, { ...options, now: () => new Date(at.getTime() + 6 * 3600000) });
    expect(panelReader).toHaveBeenCalledTimes(2);
  });
  it('does not end recovery with a historical backfill after the current target was published', async () => {
    const direct = { ...config('node-a'), collectionEnabled: true };
    await pool.query("INSERT INTO collection_months (month,created_at) VALUES ('202609',?)", [at]);
    await pool.query("INSERT INTO collection_domains (month,domain,enrolled_at,attempts,last_attempt_at) VALUES ('202610','a.tw',?,1,?)", [
      at,
      at,
    ]);
    await pool.query(
      "INSERT INTO traffic_profiles(domain,month,profile,first_seen_at,fetched_at) VALUES ('published.tw','202610','{}',?,?)",
      [at, at],
    );
    await pool.query("INSERT INTO collector_backoff(node_id,phase,updated_at) VALUES ('node-a','open',?)", [at]);
    const request = async () => new Response(JSON.stringify({ SiteName: 'a.tw', EstimatedMonthlyVisits: { '2026-09-01': 123 } }));
    expect(await runOnce(pool, { config: direct, only: ['a.tw'], request, now: () => at })).toMatchObject({ ok: 1 });
    expect(await rows(pool, 'SELECT target_month FROM sends')).toEqual([{ target_month: '202609' }]);
    expect((await fetchPolicy(pool, direct, at)).recovery).toMatchObject({ phase: 'open', successes: 0 });
  });
  it('matches shared empty waits to the actual older month selected for a direct collector', async () => {
    const direct = { ...config('node-a'), collectionEnabled: true, xvfbDir: '/private/panel' };
    await pool.query("INSERT INTO collection_months (month,created_at) VALUES ('202609',?)", [at]);
    await pool.query("INSERT INTO collection_domains (month,domain,enrolled_at,attempts,last_attempt_at) VALUES ('202610','a.tw',?,1,?)", [
      at,
      at,
    ]);
    const candidate = (await loadCandidates(pool, direct, at)).find((c) => c.domain === 'a.tw');
    expect(candidate?.collection?.month).toBe('202609');
    await pool.query(
      `INSERT INTO sends (node_id,domain,target_month,at,outcome,response_meta)
        VALUES ('local','a.tw','202609',?,'no-data','{"httpClient":"xvfb"}')`,
      [at],
    );
    const request = vi.fn(async () => new Response(answer('a.tw')));
    const options = { config: direct, only: ['a.tw'], request, now: () => at };
    await runOnce(pool, options);
    expect(request).not.toHaveBeenCalled();
    await pool.query("UPDATE sends SET target_month='202610'");
    await runOnce(pool, options);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('keeps another node eligible after a browser error but deduplicates an accepted panel globally', async () => {
    await pool.query(
      `INSERT INTO sends (node_id,domain,target_month,at,outcome,response_meta)
      VALUES ('node-a','a.tw','202610',?,'error','{"httpClient":"xvfb"}'),
             ('node-a','b.tw','202610',?,'ok','{"httpClient":"xvfb"}')`,
      [at, at],
    );
    const panelReader = vi.fn(async (_dir: string, domain: string) => ({ status: 200, retryAt: null, summary: summary(domain) }));
    expect(await runOnce(pool, { config: { ...panelConfig(), xvfbContributors: true }, now: () => at, panelReader })).toMatchObject({
      due: 1,
      sent: 1,
      ok: 1,
    });
    expect(panelReader.mock.calls[0][1]).toBe('a.tw');
  });
  it('releases only a confirmed lost result and retains the charge and any delivered reply', async () => {
    const old = new Date(Date.now() - 3600000);
    await pool.query(
      `INSERT INTO sends (id,node_id,domain,at,outcome,permit_at,response_meta)
       VALUES (101,'node-a','a.tw',?,'error',?,'{"httpClient":"xvfb"}'),(102,'node-a','b.tw',?,'error',?,'{"httpClient":"xvfb"}')`,
      [old, old, old, old],
    );
    await pool.query(
      `INSERT INTO contributor_jobs (send_id,source_node,domain,created_at,expires_at,claimed_at)
       SELECT id,node_id,CONCAT('xvfb:',domain),at,at,at FROM sends`,
    );
    await pool.query(`UPDATE contributor_jobs SET result='{"reply":{"status":403}}',completed_at=? WHERE send_id=102`, [old]);
    const now = new Date();
    expect(await reserveDomain(pool, 'local', ['a.tw'], now)).toBeNull();
    const sql = await readFile(new URL('../tools/reconcile-lost-panel.sql', import.meta.url), 'utf8');
    for (const id of [102, 101]) await pool.query(`SET @lost_node='node-a',@lost_send_id=?;\n${sql}`, [id]);
    expect(await reserveDomain(pool, 'local', ['a.tw'], now)).toBe('a.tw');
    expect(await reserveDomain(pool, 'local', ['b.tw'], now)).toBeNull();
    expect(await rows(pool, "SELECT id FROM sends WHERE permit_at IS NOT NULL AND outcome='error' ORDER BY id")).toEqual([
      { id: 101 },
      { id: 102 },
    ]);
  });
  it('expires failed starts but holds permitted panels through late refusal replay on the original node', async () => {
    const now = new Date();
    const old = new Date(now.getTime() - 3600000);
    await pool.query(
      `INSERT INTO sends (id,node_id,domain,target_month,at,outcome,permit_at,response_meta)
      VALUES (101,'node-a','a.tw','202610',?,'pending',NULL,'{"httpClient":"xvfb"}'),
             (102,'node-a','b.tw','202610',?,'pending',?,'{"httpClient":"xvfb"}')`,
      [old, old, old],
    );
    await pool.query('INSERT INTO collector_claims (domain,node_id,send_id,until_at) SELECT domain,node_id,id,at FROM sends');
    await pool.query(
      "INSERT INTO contributor_jobs (send_id,source_node,domain,created_at,expires_at,claimed_at) VALUES (102,'node-a','xvfb:b.tw',?,?,?)",
      [old, old, old],
    );
    await expirePendingSends(pool);
    expect(await reserveDomain(pool, 'local', ['a.tw'], now)).toBe('a.tw');
    expect(await reserveDomain(pool, 'local', ['b.tw'], now)).toBeNull();
    const reply = {
      domain: 'xvfb:b.tw',
      requestId: '102',
      fetchedAt: old.toISOString(),
      ...encodePanel({ status: 403, summary: '', retryAt: null }),
    };
    await pool.query('UPDATE contributor_jobs SET result=?,completed_at=? WHERE send_id=102', [
      JSON.stringify({ sourceVersion: PANEL_AGENT + 'test', reply }),
      now,
    ]);
    expect(await reserveDomain(pool, 'local', ['b.tw'], now)).toBeNull();
    await pool.query("UPDATE collector_claims SET node_id='local',send_id=NULL WHERE domain='b.tw'");
    await recoverContributorRefusals(pool, base(), now);
    expect(await rows(pool, "SELECT node_id,affinity,send_id FROM collector_claims WHERE domain='b.tw'")).toEqual([
      { node_id: 'node-a', affinity: 1, send_id: 102 },
    ]);
    expect(await reserveDomain(pool, 'local', ['b.tw'], new Date(now.getTime() + 86400000))).toBeNull();
    expect(await rows(pool, 'SELECT outcome FROM sends WHERE id=102')).toEqual([{ outcome: 'refused' }]);
  });
  it('holds other profiles through a late legacy refusal even after historical attribution', async () => {
    const old = new Date(at.getTime() - 3600000);
    const remote = { ...fleet(), collectorNode: 'node-a', xvfbContributors: true };
    await pool.query(
      `INSERT INTO sends(id,node_id,domain,target_month,at,outcome,permit_at,response_meta)
      VALUES (101,'node-a','a.tw','202610',?,'error',?,'{"httpClient":"xvfb","panelProfile":"retired"}'),
             (102,'node-a','b.tw','202610',?,'pending',NULL,'{"httpClient":"xvfb","panelProfile":"03"}')`,
      [old, old, at],
    );
    await pool.query(
      `INSERT INTO contributor_jobs(send_id,source_node,domain,created_at,claimed_at,expires_at)
      VALUES (101,'node-a','xvfb:a.tw',?,?,?),(102,'node-a','xv03:b.tw',?,?,?)`,
      [old, old, old, at, at, new Date(at.getTime() + 45000)],
    );
    expect(await collectorPermit(pool, 'node-a', 102, remote, at)).toBeNull();
    const reply = {
      domain: 'xvfb:a.tw',
      requestId: '101',
      fetchedAt: old.toISOString(),
      ...encodePanel({ status: 429, retryAt: null, summary: '' }),
    };
    await pool.query('UPDATE contributor_jobs SET result=?,completed_at=? WHERE send_id=101', [
      JSON.stringify({ sourceVersion: PANEL_AGENT + 'test', reply }),
      at,
    ]);
    const gate = await collectorGate(pool, remote, at);
    expect(gate).toMatchObject({ reason: 'awaiting-panel-result' });
    expect(collectorSchedule(await fetchPolicy(pool, remote, at), gate, true, null, at, true)).toMatchObject({
      restartAt: null,
      automaticRestart: false,
      reviewRequired: false,
      recheckAt: new Date(at.getTime() + 60000).toISOString(),
    });
    expect(await collectorPermit(pool, 'node-a', 102, remote, at)).toBeNull();
    await recoverContributorRefusals(pool, base(), at);
    expect(await rows(pool, 'SELECT outcome FROM sends WHERE id=101')).toEqual([{ outcome: 'refused' }]);
    expect((await fetchPolicy(pool, remote, at)).reason).toBe('provider-cooldown');
  });
  it('limits only this profile on a weekly limit screen without an upstream refusal', async () => {
    await pool.query("INSERT INTO collector_groups VALUES ('local','shared',2),('node-a','shared',2)");
    const summary = panelText(
      'Weekly usage: 2/15 geography.tw Visits Over Time No data available Top Keywords quota exceeded',
      'geography.tw',
    );
    const panelReader = async () => ({ status: null, retryAt: null, summary });
    expect(await runOnce(pool, { config: panelConfig(), now: () => at, panelReader })).toMatchObject({
      sent: 1,
      failed: 1,
      refused: false,
    });
    expect(await rows(pool, 'SELECT * FROM collector_holds')).toEqual([]);
    expect(await rows(pool, 'SELECT http_status FROM sends')).toEqual([{ http_status: null }]);
    expect((await fetchPolicy(pool, panelConfig(), at)).weekly.remaining).toBe(0);
    expect(await collectorGate(pool, config('node-a'), at)).toBeNull();
  });
  it('honours extension retry deadlines and does not relaunch the browser during cooldown', async () => {
    const retryAt = '2026-11-21T00:00:00.000Z';
    const panelReader = vi.fn(async () => ({ status: 403, retryAt, summary: '' }));
    const options = { config: panelConfig(), now: () => at, panelReader };
    expect(await runOnce(pool, options)).toMatchObject({ sent: 1, refused: true });
    expect((await backoffState(pool, panelConfig()))?.next_attempt_at?.toISOString()).toBe(retryAt);
    expect(await runOnce(pool, { ...options, now: () => new Date('2026-11-20T12:00:00Z') })).toHaveProperty('skipped');
    expect(panelReader).toHaveBeenCalledTimes(1);
    expect(await rows(pool, 'SELECT id FROM contributor_observations')).toEqual([]);
    expect(await rows(pool, 'SELECT * FROM fetch_state')).toEqual([]);
    const [{ domain }] = await rows<{ domain: string }>(pool, 'SELECT domain FROM sends');
    const retry = new Date(retryAt);
    // A refused domain stays with the original node until its successful recovery.
    expect(await reserveDomain(pool, 'node-a', [domain], retry)).toBeNull();
    const recovered = async () => ({ status: 200, retryAt: null, summary: summary(domain) });
    expect(await runOnce(pool, { ...options, now: () => retry, only: [domain], panelReader: recovered })).toMatchObject({ ok: 1 });
    expect(await reserveDomain(pool, 'node-a', [domain], retry)).toBe(domain);
  });
  it('allows another node to dispatch a distinct domain while the first HTTP is still in flight', async () => {
    let release!: () => void;
    const barrier = new Promise<void>((r) => {
      release = r;
    });
    const calls: string[] = [];
    const request = (async (input: string) => {
      const domain = new URL(input).searchParams.get('domain')!;
      calls.push(domain);
      await barrier;
      return new Response(answer(domain));
    }) as typeof fetch;
    const a = runOnce(pool, { config: config('local'), request, now: () => at });
    const b = runOnce(pool, { config: config('node-a'), request, now: () => at });
    try {
      for (let i = 0; i < 150 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
      expect(new Set(calls).size).toBe(2);
    } finally {
      release();
      await Promise.all([a, b]);
    }
    expect(await rows(pool, 'SELECT id FROM sends')).toHaveLength(2);
  });
  it('keeps 403 cooldown and recovery counters local and prevents transferring the refused domain', async () => {
    const refused = (async () => new Response('', { status: 403 })) as typeof fetch;
    expect(await runOnce(pool, { config: config('node-a'), request: refused, now: () => at })).toMatchObject({ refused: true, sent: 1 });
    expect((await fetchPolicy(pool, config('node-a'), at)).maxPerRun).toBe(0);
    expect((await fetchPolicy(pool, config('local'), at)).maxPerRun).toBe(1);
    expect(await reserveDomain(pool, 'local', ['a.tw'], new Date(at.getTime() + 24 * 3600000))).toBeNull();
    const sent: string[] = [];
    const request = (async (input: string) => {
      const d = new URL(input).searchParams.get('domain')!;
      sent.push(d);
      return new Response(answer(d));
    }) as typeof fetch;
    expect(await runOnce(pool, { config: config('local'), request, now: () => at })).toMatchObject({ sent: 1, ok: 1 });
    expect(sent).toEqual(['b.tw']);
    expect(await backoffState(pool, base())).toBeNull();
  });
  it('spaces repeated 403s per node and resumes only after saved responses', async () => {
    await pool.query(
      "INSERT INTO traffic_profiles(domain,month,profile,first_seen_at,fetched_at) VALUES ('published.tw','202610','{}',?,?)",
      [at, at],
    );
    const node = config('local');
    const refusal = (async () => new Response('Request blocked.', { status: 403 })) as typeof fetch;
    const send = (when: Date, request = refusal) => runOnce(pool, { config: node, request, now: () => when });
    await send(at);
    const first = (await backoffState(pool, node))!.next_attempt_at!;
    expect(first.getTime() - at.getTime()).toBe(50 * 60000);
    await send(first);
    const policy = await fetchPolicy(pool, node, first);
    expect(policy.recovery).toMatchObject({ consecutive403: 2, refusals: 0, source: 'local-403-backoff' });
    const next = new Date(policy.resumeAt!);
    expect(next.getTime() - first.getTime()).toBeGreaterThanOrEqual(2 * 3600000);
    expect(next.getTime() - first.getTime()).toBeLessThanOrEqual(2.2 * 3600000);
    expect(await send(new Date(next.getTime() - 1000))).toHaveProperty('skipped');
    expect((await fetchPolicy(pool, config('node-a'), first)).maxPerRun).toBe(1);
    const ok = (async (url: string) => new Response(answer(new URL(url).searchParams.get('domain')!))) as typeof fetch;
    expect(await send(next, ok)).toMatchObject({ sent: 1, ok: 1 });
    expect((await fetchPolicy(pool, node, next)).recovery).toMatchObject({ consecutive403: 0, phase: 'recovering', successes: 1 });
    expect(await rows(pool, 'SELECT domain FROM traffic_months')).toHaveLength(1);
  });
  it('preserves the original 403 deadline and rolling budget across upgrades without counting other nodes', async () => {
    for (const name of ['local', 'node-a']) {
      await pool.query("INSERT INTO sends(domain,at,outcome,http_status,node_id) VALUES ('a.tw',?,'ok',200,?)", [at, name]);
      await pool.query('INSERT INTO sends(domain,at,outcome,http_status,node_id) VALUES ?', [
        Array.from({ length: 25 }, () => ['a.tw', at, 'refused', 403, name]),
      ]);
      await pool.query(
        "INSERT INTO collector_backoff(node_id,phase,http_status,retry_source,next_attempt_at,last_refused_at,updated_at) VALUES (?,'open',403,'local-refusal',?,?,?)",
        [name, new Date(at.getTime() + 50 * 60000), at, at],
      );
    }
    await pool.query('INSERT INTO runs(started_at,finished_at,budget) VALUES (?,?,1)', [at, at]);
    for (const name of ['local', 'node-a']) {
      await pool.query('UPDATE sends SET recovery_probe=1 WHERE node_id=? ORDER BY id DESC LIMIT 5', [name]);
    }
    const before = await rows(pool, 'SELECT * FROM collector_backoff');
    const state = await serviceStatus(pool, base(), new Date(at.getTime() + 60000));
    expect(state.policy.reason).toBe('recovery-probe-limit');
    expect(state.policy.recovery).toMatchObject({
      consecutive403: 25,
      refusals: 0,
      source: 'local-refusal',
      used: 5,
      nextAttemptAt: new Date(at.getTime() + 50 * 60000).toISOString(),
    });
    expect(state.policy.resumeAt).toBe(new Date(at.getTime() + 86400000).toISOString());
    const $ = load(statusPage(state));
    expect($('.status-current').text()).toContain('持續拒絕 · HTTP 403');
    expect($('[data-node="local"]').text()).toContain('連續 25 次 HTTP 403 · 24 小時重試 5 / 5');
    expect($('.status-current').text()).toContain('重試名額');
    expect(await rows(pool, 'SELECT * FROM collector_backoff')).toEqual(before);
    expect(await rows(pool, 'SELECT id FROM sends')).toHaveLength(52);
  });
  it('preserves per-node rolling usage across fresh policy reads', async () => {
    await pool.query("INSERT INTO sends(domain,at,outcome,node_id) VALUES ('x.tw',?,'ok','node-a'),('y.tw',?,'error','node-a')", [at, at]);
    expect((await fetchPolicy(pool, config('node-a'), at)).hourly.remaining).toBe(0);
    expect((await fetchPolicy(pool, config('local'), at)).hourly.remaining).toBe(2);
  });
  it('keeps temporally correlated refusals node-scoped when no shared group is established', async () => {
    const request = (async () => new Response('', { status: 403 })) as typeof fetch;
    await runOnce(pool, { config: config('node-a'), request, now: () => at });
    await runOnce(pool, { config: config('local'), request, now: () => at });
    expect(await collectorGate(pool, config('local'), at)).toBeNull();
    expect(await collectorGate(pool, config('node-b'), at)).toBeNull();
    expect((await backoffState(pool, config('local')))?.phase).toBe('open');
    expect((await backoffState(pool, config('node-a')))?.phase).toBe('open');
  });
  it('blocks the known shared group while leaving unrelated nodes alone', async () => {
    await pool.query("INSERT INTO collector_groups VALUES ('node-a','shared',2),('local','shared',2)");
    await pool.query("INSERT INTO collector_holds VALUES ('group:shared','shared-provider-refusal',?, ?,NULL)", [
      new Date(at.getTime() + 3600000),
      at,
    ]);
    expect(await collectorGate(pool, config('local'), at)).toHaveProperty('reason', 'shared-provider-refusal');
    expect(await collectorGate(pool, config('node-b'), at)).toBeNull();
  });
  it('grants a start permit exactly once and charges its latest possible start for spacing', async () => {
    const [r] = await pool.query("INSERT INTO sends(domain,at,outcome,node_id) VALUES ('a.tw',?,'pending','local')", [at]);
    const id = (r as { insertId: number }).insertId;
    expect(await collectorPermit(pool, 'local', id, base(), at)).toEqual({ startBy: new Date(at.getTime() + 5000).toISOString() });
    expect(await collectorPermit(pool, 'local', id, base(), at)).toBeNull();
    expect((await fetchPolicy(pool, config('local'), at)).resumeAt).toBe(new Date(at.getTime() + 2005000).toISOString());
  });
  it('does not reset legacy recovery to mint independent allowances during migration', async () => {
    await pool.query("UPDATE collector_control SET mode='legacy-drain',activated_at=NULL,expires_at=NULL");
    await refuseProvider(pool, base(), new TrafficFetchError(403, 'refused'), at);
    await finishRecovery(pool, base(), at, true);
    expect((await advanceCollectorMode(pool, base(), new Date(at.getTime() + 86400000))).mode).toBe('legacy-drain');
    await finishRecovery(pool, base(), at, true);
    await finishRecovery(pool, base(), at, true);
    expect((await advanceCollectorMode(pool, base(), new Date(at.getTime() + 86400000))).mode).toBe('distributed');
  });
  const reviewedIncident = async () => {
    vi.stubEnv('SITE_COLLECTOR_CANARY_NODES', 'local,node-a,node-b');
    await pool.query("UPDATE collector_control SET mode='legacy-drain',activated_at=NULL,expires_at=NULL");
    const first = new Date(at.getTime() - 6 * 3600000);
    const last = new Date(at.getTime() - 5 * 3600000);
    await pool.query(
      `INSERT INTO similarweb_backoff(id,phase,refusals,successes,http_status,retry_source,next_attempt_at,last_refused_at,updated_at)
      VALUES (1,'recovering',0,2,403,'local-recovery',?,?,?)`,
      [new Date(at.getTime() + 3600000), last, last],
    );
    for (const [id, domain, time] of [
      [101, 'refused-a.tw', first],
      [102, 'refused-b.tw', last],
    ] as const) {
      await pool.query("INSERT INTO sends(id,domain,at,outcome,http_status,node_id) VALUES (?,?,?,'refused',403,'retired')", [
        id,
        domain,
        time,
      ]);
      await pool.query(
        "INSERT INTO contributor_jobs(send_id,source_node,domain,created_at,expires_at,completed_at) VALUES (?,'retired',?,?,?,?)",
        [id, domain, time, time, time],
      );
    }
    for (const [i, node] of ['local', 'node-a', 'node-b', 'local', 'node-a'].entries())
      await pool.query("INSERT INTO sends(id,domain,at,outcome,http_status,recovery_probe,node_id) VALUES (?,?,?,'ok',200,1,?)", [
        103 + i,
        `saved-${i}.tw`,
        new Date(at.getTime() - 4 * 3600000),
        node,
      ]);
    return { retiredNode: 'retired', expectedLastRefusalId: 102, expectedLastSendId: 107, now: at };
  };
  it('previews an attributable retired-node incident without changing state', async () => {
    const review = await reviewedIncident();
    expect(await reviewLegacyScope(pool, base(), review)).toMatchObject({ applied: false, activeNodes: ['local', 'node-a', 'node-b'] });
    expect((await rows<{ mode: string }>(pool, 'SELECT mode FROM collector_control'))[0].mode).toBe('legacy-drain');
    expect(await rows(pool, 'SELECT node_id FROM collector_backoff')).toHaveLength(0);
  });
  it('scopes reviewed 403s without resetting history, usage, rejected-domain affinity or the retired node', async () => {
    const review = await reviewedIncident();
    const before = await rows(pool, 'SELECT * FROM similarweb_backoff');
    expect(await reviewLegacyScope(pool, base(), { ...review, apply: true })).toHaveProperty('applied', true);
    expect(await rows(pool, 'SELECT * FROM similarweb_backoff')).toEqual(before);
    expect((await rows<{ n: number }>(pool, 'SELECT COUNT(*) AS n FROM sends WHERE recovery_probe=1'))[0].n).toBe(5);
    expect(await backoffState(pool, config('retired'))).toMatchObject({ phase: 'open', successes: 0, http_status: 403 });
    for (const node of ['local', 'node-a', 'node-b']) {
      expect((await fetchPolicy(pool, config(node), at)).maxPerRun).toBe(1);
      expect(await reserveDomain(pool, node, ['refused-a.tw', 'refused-b.tw'], at)).toBeNull();
    }
    expect((await distributedStatus(pool, base(), at))?.activeNodes).toEqual(['local', 'node-a', 'node-b']);
    await expect(reviewLegacyScope(pool, base(), { ...review, apply: true })).rejects.toThrow('legacy drain required');
  });
  it.each([
    ['unknown source', 'UPDATE sends SET node_id=NULL WHERE id=101'],
    ['conflicting source', "UPDATE contributor_jobs SET source_node='node-a' WHERE send_id=101"],
    ['quota refusal', 'UPDATE sends SET http_status=429 WHERE id=101'],
    ['provider deadline', "UPDATE similarweb_backoff SET provider_retry_at='2026-11-21 00:00:00'"],
    ['pending send', "UPDATE sends SET outcome='pending' WHERE id=107"],
    ['missing success evidence', "UPDATE sends SET outcome='no-data' WHERE node_id='node-b'"],
    ['shared hold', "INSERT INTO collector_holds VALUES ('all','review',NULL,'2026-11-20 00:00:00',NULL)"],
    ['changed snapshot', "INSERT INTO sends(id,domain,at,outcome) VALUES (108,'new.tw','2026-11-20 00:00:00','ok')"],
  ])('retains legacy drain on %s', async (_reason, sql) => {
    const review = await reviewedIncident();
    await pool.query(sql);
    await expect(reviewLegacyScope(pool, base(), { ...review, apply: true })).rejects.toThrow('review:');
    expect((await rows<{ mode: string }>(pool, 'SELECT mode FROM collector_control'))[0].mode).toBe('legacy-drain');
    expect(await rows(pool, 'SELECT node_id FROM collector_backoff')).toHaveLength(0);
    expect(await rows(pool, 'SELECT domain FROM collector_claims')).toHaveLength(0);
  });
  it('requires the new node protocol and a claimed job before granting a contributor start permit', async () => {
    vi.stubEnv('SITE_DISTRIBUTED_COLLECTORS', '1');
    const [r] = await pool.query("INSERT INTO sends(domain,at,outcome,node_id) VALUES ('a.tw',?,'pending','node-a')", [at]);
    const id = (r as { insertId: number }).insertId;
    await pool.query("INSERT INTO contributor_jobs(send_id,source_node,domain,created_at,expires_at) VALUES (?,'node-a','a.tw',?,?)", [
      id,
      at,
      new Date(at.getTime() + 45000),
    ]);
    expect(await collectorPermit(pool, 'node-a', id, base(), at)).toBeNull();
    expect(await claimContributorJob(pool, 'node-a', 'v1', at, 1)).toBeNull();
    expect(await claimContributorJob(pool, 'node-a', 'v2', at, 2)).toMatchObject({ requestId: String(id), requiresPermit: true });
    expect(await collectorPermit(pool, 'node-a', id, base(), at)).toHaveProperty('startBy');
  });
  it('does not dispatch after canary expiry or promote a node on no-data results', async () => {
    await pool.query('UPDATE collector_control SET expires_at=?', [at]);
    expect(await collectorGate(pool, config('local'), at)).toMatchObject({ reason: 'distributed-canary-expired' });
    await pool.query('UPDATE collector_control SET expires_at=?,activated_at=?', [
      new Date(at.getTime() + 48 * 3600000),
      new Date(at.getTime() - 25 * 3600000),
    ]);
    for (const node of ['local', 'node-a'])
      for (let i = 0; i < 20; i++)
        await pool.query("INSERT INTO sends(domain,at,outcome,node_id) VALUES (?,?,'no-data',?)", ['x.tw', at, node]);
    expect((await advanceCollectorMode(pool, base(), at)).promoted_at).toBeNull();
  });
  it('continues dispatch after the original expiry only on explicit authorization, preserving protection state', async () => {
    await pool.query('UPDATE collector_control SET expires_at=?', [at]);
    const expectedExpiresAt = at.toISOString();
    expect(await continueCollectorDispatch(pool, { expectedExpiresAt, now: at })).toHaveProperty('applied', false);
    expect(await collectorGate(pool, config('local'), at)).toHaveProperty('reason', 'distributed-canary-expired');
    await pool.query("INSERT INTO sends(domain,at,outcome,node_id) VALUES ('history.tw',?,'ok','local')", [at]);
    const retryAt = new Date(at.getTime() + 8 * 3600000);
    await refuseProvider(pool, config('node-a'), new TrafficFetchError(429, 'refused', retryAt), at);
    await pool.query("INSERT INTO collector_holds VALUES ('all','shared-provider-refusal',NULL,?,NULL)", [at]);
    await pool.query("INSERT INTO collector_claims(domain,node_id,until_at,affinity) VALUES ('retired.tw','retired',?,1)", [retryAt]);
    const before = await Promise.all(
      ['sends', 'collector_backoff', 'collector_holds', 'collector_claims', 'collector_groups'].map((t) =>
        rows(pool, `SELECT * FROM ${t}`),
      ),
    );
    await expect(continueCollectorDispatch(pool, { expectedExpiresAt: retryAt.toISOString(), apply: true })).rejects.toThrow(
      'exact original expiry',
    );
    await continueCollectorDispatch(pool, { expectedExpiresAt, apply: true, now: at });
    const status = await distributedStatus(pool, base(), at);
    expect(status).toMatchObject({ continuousAt: at, expiresAt: at, dispatchExpiresAt: null, activeNodes: ['local', 'node-a'] });
    expect(await collectorGate(pool, config('local'), retryAt)).toHaveProperty('reason', 'shared-provider-refusal');
    expect(
      await Promise.all(
        ['sends', 'collector_backoff', 'collector_holds', 'collector_claims', 'collector_groups'].map((t) =>
          rows(pool, `SELECT * FROM ${t}`),
        ),
      ),
    ).toEqual(before);
    // A continuation authorizes time beyond expiry, never clearing a hold or bypassing provider recovery.
    await pool.query('DELETE FROM collector_holds');
    expect(await collectorGate(pool, config('local'), at)).toBeNull();
    const policy = await fetchPolicy(pool, config('node-a'), at);
    expect(collectorSchedule(policy, null, true, at, at, true)).toMatchObject({
      automaticRestart: true,
      restartAt: retryAt.toISOString(),
      expiresAt: null,
    });
    expect((await distributedStatus(pool, base(), at))?.policies.some((p) => p.node === 'retired')).toBe(false);
    // The original authorization timestamp is idempotent across repeated requests.
    await continueCollectorDispatch(pool, { expectedExpiresAt, apply: true, now: retryAt });
    expect((await distributedStatus(pool, base(), at))?.continuousAt).toEqual(at);
  });
  it('previews cooling and ready nodes without reserving jobs, spending allowance, or changing backoff and affinity', async () => {
    await pool.query("INSERT INTO collector_claims(domain,node_id,until_at,affinity) VALUES ('a.tw','retired',?,1)", [at]);
    await pool.query("INSERT INTO watches(requester,domain,kind,requested_at) VALUES ('tag','c.tw','watch',?)", [at]);
    await refuseProvider(pool, config('local'), new TrafficFetchError(429, 'refused', new Date(at.getTime() + 3600000)), at);
    const tables = ['sends', 'collector_claims', 'collector_backoff', 'contributor_jobs', 'collector_control'];
    const before = await Promise.all(tables.map((t) => rows(pool, `SELECT * FROM ${t}`)));
    const state = (await distributedStatus(pool, base(), at))!;
    const forecast = await collectorForecastStatus(pool, state, await loadCandidates(pool, base(), at), at);
    expect(forecast.policies.find((n) => n.node === 'node-a')?.nextRequest).toMatchObject({ domain: 'b.tw', expectedAt: at.toISOString() });
    expect(forecast.policies.find((n) => n.node === 'local')?.nextRequest).toMatchObject({
      domain: 'c.tw',
      expectedAt: new Date(at.getTime() + 3600000).toISOString(),
    });
    expect(await Promise.all(tables.map((t) => rows(pool, `SELECT * FROM ${t}`)))).toEqual(before);
  });
  it('shows time and a forecast domain during both cooldown and normal waiting, keeping a real reservation explicit', async () => {
    await pool.query('INSERT INTO runs(started_at,finished_at,budget) VALUES (?,?,1)', [at, at]);
    await pool.query("INSERT INTO contributor_nodes(source_node,source_version,last_seen_at) VALUES ('node-a','v2',?)", [at]);
    await refuseProvider(pool, config('local'), new TrafficFetchError(429, 'refused', new Date(at.getTime() + 3600000)), at);
    const state = await serviceStatus(pool, base(), at);
    const $ = load(statusPage(state));
    expect($('[data-node="local"] .ns-domain a').attr('href')).toBe('/site/b.tw/');
    expect($('[data-node="node-a"] .ns-domain a').attr('href')).toBe('/site/a.tw/');
    expect($('[data-node="local"]').text()).toContain('預計抓取');
    expect($('[data-node="node-a"]').text()).toContain('預計抓取');
    expect($('[data-node="local"]').text()).toContain('09:00:00');
    expect($('[data-node="node-a"]').text()).toContain('08:00:00');
    await pool.query("INSERT INTO sends(id,domain,at,outcome,node_id) VALUES (100,'reserved.tw',?,'pending','node-a')", [at]);
    await pool.query(
      "INSERT INTO contributor_jobs(send_id,source_node,domain,created_at,expires_at) VALUES (100,'node-a','reserved.tw',?,?)",
      [at, new Date(at.getTime() + 45000)],
    );
    const inFlight = load(statusPage(await serviceStatus(pool, base(), at)));
    expect(inFlight('[data-node="node-a"] .ns-domain a').attr('href')).toBe('/site/reserved.tw/');
    expect(inFlight('[data-node="node-a"]').text()).toContain('已預留任務');
    expect(inFlight('[data-node="node-a"]').text()).toContain('任務執行中');
  });
  it('blocks unscoped manual runners and leaves the third node staged until observation passes', async () => {
    const request = vi.fn();
    expect(await runOnce(pool, { config: base(), request })).toHaveProperty('skipped');
    expect(request).not.toHaveBeenCalled();
    const status = await distributedStatus(pool, base(), at);
    expect(status?.activeNodes).toEqual(['local', 'node-a']);
  });
});
