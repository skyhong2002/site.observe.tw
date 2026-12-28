import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { collectionMonth } from '../src/collection.ts';
import { createContributorPayload, saveContributorPayload } from '../src/contributor.ts';
import { completeContributorJob, type JobResult } from '../src/contributor-jobs.ts';
import { recoverContributorRefusals } from '../src/contributor-recovery.ts';
import { contributorStatus } from '../src/contributor-status.ts';
import { contributorTransport } from '../src/contributor-transport.ts';
import { createPool, migrate, type Pool, rows } from '../src/db.ts';
import { fetchPolicy } from '../src/fetch-policy.ts';
import { localCollectorStatus } from '../src/local-collector-status.ts';
import { statusPage } from '../src/pages.ts';
import { encodePanel, PANEL_AGENT } from '../src/panel-wire.ts';
import { recentRequestDiagnostics } from '../src/request-diagnostics.ts';
import { runConfig, runOnce } from '../src/scheduler.ts';
import { serviceStatus } from '../src/status.ts';

const url = process.env.SITE_TEST_DB_URL;
const token = `cn1:sky-mini:${'x'.repeat(43)}`;
const month = collectionMonth(runConfig({}));
const fixture = (domain: string) => ({
  SiteName: domain,
  EstimatedMonthlyVisits: { [`${month.slice(0, 4)}-${month.slice(4)}-01`]: 123456 },
  Engagments: { Year: month.slice(0, 4), Month: month.slice(4), BounceRate: '0.4', PagePerVisit: '2', TimeOnSite: '100' },
  TrafficSources: { Direct: 0.4, SearchOrganic: 0.3, GenAi: 0.01 },
  TopCountryShares: [{ CountryCode: 'TW', Value: 0.9 }],
});

describe.skipIf(!url)('contributor job HTTP pipeline', () => {
  let pool: Pool;
  let app: ReturnType<typeof buildApp>;
  beforeAll(() => {
    pool = createPool(url, { size: 8, multipleStatements: true });
  });
  afterAll(async () => {
    await pool?.end();
  });
  afterEach(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });
  beforeEach(async () => {
    const tables = await rows<{ t: string }>(pool, 'SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE()');
    for (const { t } of tables) await pool.query(`DROP TABLE \`${t}\``);
    await migrate(pool);
    vi.stubEnv('SITE_COMMUNITY_ENABLED', '1');
    vi.stubEnv('SITE_CONTRIBUTOR_NODES', 'sky-mini');
    vi.stubEnv('SITE_CONTRIBUTOR_TRUST', 'sky-mini:10');
    vi.stubEnv('SITE_CONTRIBUTOR_NODE_KEYS', `sky-mini:${createHash('sha256').update(token).digest('hex')}`);
    await pool.query('INSERT INTO watches (requester,domain,kind,requested_at) VALUES ?', [
      [
        ['tag', 'a.tw', 'watch', new Date()],
        ['tag', 'b.tw', 'watch', new Date()],
      ],
    ]);
    app = buildApp(pool, { tokens: new Map(), login: null, logger: false });
  });
  const claim = () =>
    app.inject({
      method: 'POST',
      url: '/api/v1/contributors/jobs/claim',
      headers: { authorization: `Bearer ${token}` },
      payload: { sourceVersion: 'node-v1' },
    });
  async function answer(status = 200) {
    for (let i = 0; i < 100; i++) {
      const response = await claim();
      const job = response.json().job;
      if (job) {
        const payload: JobResult = {
          sourceVersion: 'node-v1',
          reply: {
            domain: job.domain,
            requestId: job.requestId,
            fetchedAt: new Date().toISOString(),
            status,
            headers: status === 429 ? { 'retry-after': '3600' } : {},
            body: JSON.stringify(status === 200 ? fixture(job.domain) : { exceeded: true }),
          },
        };
        const result = await app.inject({
          method: 'POST',
          url: `/api/v1/contributors/jobs/${job.requestId}/result`,
          headers: { authorization: `Bearer ${token}` },
          payload,
        });
        expect(result.statusCode).toBe(200);
        return { job, payload };
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw Error('no contributor job');
  }
  async function replayPanel(paired: boolean, blank = false) {
    vi.stubEnv('SITE_CONTRIBUTOR_TRUST', 'sky-mini:10,xvfb-panel:1');
    vi.stubEnv('SITE_DISTRIBUTED_COLLECTORS', '1');
    await pool.query("UPDATE collector_control SET mode='distributed',promoted_at=UTC_TIMESTAMP(),continuous_at=UTC_TIMESTAMP()");
    const config = {
      ...runConfig({
        SITE_RUN_BUDGET: '1',
        SITE_WEEKLY_BUDGET: 'auto',
        SITE_DISTRIBUTED_COLLECTORS: '1',
        SITE_COLLECTION_ENABLED: '1',
        SITE_ADAPTIVE_BACKOFF: '1',
        SITE_XVFB_DIR: '/local',
        SITE_XVFB_PAIRED: '1',
        SITE_XVFB_PROFILE_COUNT: paired ? '2' : '0',
        SITE_XVFB_CONTRIBUTORS: '1',
      }),
      collectorNode: 'sky-mini',
    };
    const api = (path: string, payload: object) =>
      app.inject({ method: 'POST', url: '/api/v1/contributors/jobs/' + path, headers: { authorization: 'Bearer ' + token }, payload });
    const sourceVersion = PANEL_AGENT + 'test';
    const forbidden = vi.fn(async () => {
      throw Error('unexpected local transport');
    });
    const run = runOnce(pool, { config, request: forbidden, panelReader: forbidden });
    let job: { domain: string; requestId: string; requiresPermit: boolean } | undefined;
    for (let i = 0; i < 100 && !job; i++) {
      job = (await api('claim', { sourceVersion, protocol: 2 })).json().job;
      if (!job) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (!job) throw Error('No remote panel assigned');
    expect(job.requiresPermit).toBe(true);
    expect(job.domain.slice(0, 5)).toBe(paired ? 'xv02:' : 'xvfb:');
    const domain = job.domain.slice(5);
    expect((await api(job.requestId + '/permit', {})).statusCode).toBe(200);
    expect((await api(job.requestId + '/permit', {})).statusCode).toBe(409);
    const label = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')[Number(month.slice(4)) - 1] + ' ' + month.slice(0, 4);
    const summary =
      'Weekly usage: 15/15 ' +
      domain +
      ' Similarweb platform Visits Over Time All Traffic ' +
      label +
      ' Bounce Rate 54.21% Pages per Visit 3.25 Monthly Visits 3.2B Avg. Visit Duration 00:03:04';
    const reply = {
      domain: job.domain,
      requestId: job.requestId,
      fetchedAt: new Date().toISOString(),
      ...encodePanel({
        summary: blank ? '' : summary,
        status: 200,
        retryAt: null,
        ...(paired
          ? {
              shares: {
                domain,
                month,
                countries: [{ code: 'TW', share: 0.85 }],
                channels: { GenAi: 0, Mail: 0.01 },
                fallback: { visits: 12345, bounceRate: 0, pagesPerVisit: 1.2, timeOnSite: 0 },
              },
            }
          : {}),
      }),
    };
    expect((await api(job.requestId + '/result', { sourceVersion, reply })).statusCode).toBe(200);
    expect(await run).toMatchObject({ sent: 1, ok: 1 });
    expect(forbidden).not.toHaveBeenCalled();
    expect(await rows(pool, "SELECT node_id,outcome,JSON_VALUE(response_meta,'$.httpClient') AS client FROM sends")).toEqual([
      { node_id: 'sky-mini', outcome: 'ok', client: 'xvfb' },
    ]);
    expect((await fetchPolicy(pool, config)).weekly).toMatchObject({
      limit: paired ? 30 : 15,
      used: 1,
      remaining: blank ? 29 : paired ? 15 : 0,
    });
    expect(await rows(pool, "SELECT JSON_VALUE(payload,'$.visits') AS visits FROM contributor_observations")).toEqual([
      { visits: blank ? '12345' : '3200000000' },
    ]);
    if (blank)
      expect(await rows(pool, "SELECT JSON_VALUE(response_meta,'$.panelSummarySource') AS src FROM sends")).toEqual([{ src: 'response' }]);
    const local = { ...config, collectorNode: 'local' };
    expect((await fetchPolicy(pool, local)).weekly.remaining).toBe(paired ? 30 : 15);
    await runOnce(pool, { config: local, only: [domain], panelReader: forbidden });
    expect(forbidden).not.toHaveBeenCalled();
    expect(await rows(pool, 'SELECT source_node,target_month FROM contributor_observations')).toEqual([
      { source_node: 'xvfb-panel', target_month: month },
    ]);
    if (paired)
      expect(
        await rows(
          pool,
          "SELECT JSON_VALUE(payload,'$.channels.GenAi') AS ai, JSON_VALUE(payload,'$.countries[0].share') AS tw FROM contributor_observations",
        ),
      ).toEqual([{ ai: '0', tw: '0.85' }]);
    expect(await rows(pool, 'SELECT domain FROM fetch_state')).toEqual([]);
    expect(await rows(pool, 'SELECT attempts FROM collection_domains WHERE attempts>0')).toEqual([]);
    await pool.query("UPDATE sends SET outcome='error',recovery_probe=1,at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 4 MINUTE)");
    await pool.query("INSERT INTO collector_backoff(node_id,phase,updated_at) SELECT node_id,'half-open',at FROM sends");
    await pool.query('UPDATE contributor_jobs SET consumed_at=NULL');
    await recoverContributorRefusals(pool, config);
    expect(await rows(pool, 'SELECT outcome FROM sends')).toEqual([{ outcome: 'ok' }]);
    expect(await rows(pool, 'SELECT id FROM contributor_observations')).toHaveLength(1);
    await recoverContributorRefusals(pool, config);
    expect(await rows(pool, 'SELECT successes FROM collector_backoff')).toEqual([{ successes: 1 }]);
    await pool.query("UPDATE collector_backoff SET phase='open',successes=0,last_refused_at=UTC_TIMESTAMP()");
    await pool.query("UPDATE sends SET outcome='error'");
    await pool.query('UPDATE contributor_jobs SET consumed_at=NULL');
    await recoverContributorRefusals(pool, config);
    expect(await rows(pool, 'SELECT phase,successes FROM collector_backoff')).toEqual([{ phase: 'open', successes: 0 }]);
    await pool.query("UPDATE sends SET outcome='error',permit_at=NULL");
    await pool.query('UPDATE contributor_jobs SET consumed_at=NULL,result=?', [
      JSON.stringify({ sourceVersion, reply: { ...reply, status: 429 } }),
    ]);
    await recoverContributorRefusals(pool, config);
    expect(await rows(pool, 'SELECT outcome FROM sends')).toEqual([{ outcome: 'error' }]);
    expect(await rows(pool, 'SELECT refusals FROM collector_backoff')).toEqual([{ refusals: 0 }]);
    expect(await rows(pool, 'SELECT domain FROM collector_claims')).toEqual([]);
  }
  it('saves and replays the same authorized response once when the panel stayed blank', () => replayPanel(true, true), 10000);
  it.each([false, true])(
    'collects a protocol 2 panel and replays a late result (profile budgets %s)',
    (paired) => replayPanel(paired),
    10000,
  );
  it('saves a node response only as community data, deduplicates retries and preserves shared spacing', async () => {
    await claim();
    const local = vi.fn(async () => new Response('{}')) as unknown as typeof fetch;
    const transport = contributorTransport(pool, ['sky-mini'], 'controller-v1', local);
    const config = runConfig({
      SITE_RUN_BUDGET: '1',
      SITE_WEEKLY_BUDGET: 'auto',
      SITE_HOURLY_BUDGET: '2',
      SITE_MIN_INTERVAL_SECONDS: '2000',
    });
    const running = runOnce(pool, { config, ...transport, only: ['a.tw'] });
    const { job, payload } = await answer();
    expect(await running).toMatchObject({ sent: 1, ok: 1 });
    expect(local).not.toHaveBeenCalled();
    expect(await rows(pool, 'SELECT * FROM traffic_months')).toHaveLength(0);
    expect(await rows(pool, 'SELECT source_node,source_version FROM contributor_observations')).toEqual([
      { source_node: 'sky-mini', source_version: 'node-v1' },
    ]);
    expect(await rows(pool, 'SELECT observation_id FROM contributor_canonical')).toMatchObject([{ observation_id: expect.any(Number) }]);
    expect(await completeContributorJob(pool, 'sky-mini', job.requestId, payload)).toBe(true);
    expect(await rows(pool, 'SELECT id FROM contributor_observations')).toHaveLength(1);
    expect(await runOnce(pool, { config, ...transport, only: ['b.tw'] })).toMatchObject({ skipped: expect.stringContaining('spacing') });
    expect(local).not.toHaveBeenCalled();
    const publicResponse = await app.inject(`/api/v1/contributors/a.tw?month=${month}`);
    expect(publicResponse.statusCode).toBe(200);
    expect(publicResponse.body).toContain('sky-mini');
    const status = await serviceStatus(pool, config);
    expect(status.contributors.nodes[0]).toMatchObject({
      id: 'sky-mini',
      state: 'online',
      last24h: { successfulRequests: 1 },
      contribution: { domains: 1, observations: 1 },
    });
    expect(status.requests[0]).toMatchObject({
      sourceNode: 'sky-mini',
      egressRoute: 'contributor:sky-mini',
      httpClient: 'contributor-docker',
    });
    const page = statusPage(status);
    const $ = load(page);
    expect($('#status-contributors tbody tr[data-node="sky-mini"]')).toHaveLength(1);
    expect($('#status-contributors tbody th[scope="row"] .ns-name').text()).toBe('本機 localsky-mini');
    expect($('#status-contributors thead th')).toHaveLength(6);
    expect($('#status-contributors tbody td')).toHaveLength(12);
    expect($('#status-contributors').attr('data-sortable')).toBeUndefined();
    expect(page).toContain('資料收集節點');
    expect(page).toContain('等待派工');
    expect(
      $('#status-requests .status-executor')
        .map((_, e) => $(e).text())
        .get(),
    ).toContain('sky-mini');
    expect($('.status-technical #status-requests')).toHaveLength(1);
    expect($('details.status-technical')).toHaveLength(0);
    expect($('.status-technical > header').text()).toContain('近 24 小時成功');
    expect($('.status-overview').text()).not.toContain('HTTP');
    expect(page).toContain(`/api/v1/contributors/a.tw?month=${month}`);
    expect(page).not.toContain(token);
    expect(local).not.toHaveBeenCalled();
  });
  it('separates heartbeat state from success, counts domains once across months, and handles disabled or unseen nodes', async () => {
    const at = new Date();
    vi.stubEnv('SITE_CONTRIBUTOR_NODES', 'sky-mini,unseen');
    vi.stubEnv('SITE_CONTRIBUTOR_TRUST', 'sky-mini:10,unseen:5');
    await pool.query('INSERT INTO contributor_nodes (source_node,source_version,last_seen_at) VALUES (?,?,?)', ['sky-mini', 'v1', at]);
    for (const targetMonth of ['202608', '202609', '202610'])
      await saveContributorPayload(
        pool,
        createContributorPayload({
          domain: 'a.tw',
          targetMonth,
          fetchedAt: at.toISOString(),
          sourceNode: 'sky-mini',
          sourceVersion: 'v1',
          responseStatus: 200,
          payload: { visits: 100 },
        }),
      );
    // A failed observation is provenance, not an additional provided website.
    await saveContributorPayload(
      pool,
      createContributorPayload({
        domain: 'b.tw',
        targetMonth: '202610',
        fetchedAt: at.toISOString(),
        sourceNode: 'sky-mini',
        sourceVersion: 'v1',
        responseStatus: 429,
        payload: {},
      }),
    );
    const online = await contributorStatus(pool, at);
    expect(online.nodes.find((node) => node.id === 'sky-mini')).toMatchObject({
      state: 'online',
      last24h: { successfulRequests: 0 },
      contribution: { domains: 1, observations: 3, latest: { domain: 'a.tw', month: '202610', selected: true } },
    });
    expect(online.nodes.find((node) => node.id === 'unseen')).toMatchObject({ state: 'unseen', online: false, lastRequest: null });
    expect((await contributorStatus(pool, new Date(at.getTime() + 60_000))).nodes.find((node) => node.id === 'sky-mini')).toMatchObject({
      state: 'offline',
      contribution: { domains: 1 },
    });
    vi.stubEnv('SITE_COMMUNITY_ENABLED', '0');
    expect((await contributorStatus(pool, at)).nodes.find((node) => node.id === 'sky-mini')).toMatchObject({
      state: 'disabled',
      online: true,
      contribution: { latest: { selected: false } },
    });
    expect(await rows(pool, 'SELECT id FROM contributor_observations')).toHaveLength(4);
  });
  it('shows local worker activity and hides retired rows without removing their API history', async () => {
    const at = new Date('2026-11-18T14:00:00Z');
    const config = runConfig({ SITE_RUN_BUDGET: '1' });
    expect(await localCollectorStatus(pool, config, at)).toMatchObject({ state: 'unseen', lastRequest: null });
    await pool.query('INSERT INTO runs (started_at,budget) VALUES (?,0)', [new Date(at.getTime() - 3_600_000)]);
    for (const [node, domain, outcome, meta] of [
      ['local', 'local.tw', 'ok', { latestMonth: '202610' }],
      ['local', 'local.tw', 'ok', { latestMonth: '202610' }],
      ['local', 'quota.tw', 'ok', { quotaExceeded: true }],
      ['local', 'empty.tw', 'no-data', {}],
      [null, 'unknown.tw', 'ok', {}],
      ['sky-mini', 'remote.tw', 'ok', {}],
    ] as const) {
      await pool.query('INSERT INTO sends (node_id,domain,at,outcome,http_status,response_meta) VALUES (?,?,?,?,200,?)', [
        node,
        domain,
        at,
        outcome,
        JSON.stringify(meta),
      ]);
    }
    const local = await localCollectorStatus(pool, config, at);
    expect(local).toMatchObject({
      state: 'online',
      online: true,
      schedulingEnabled: true,
      lastRequest: { domain: 'empty.tw', outcome: 'no-data' },
      last24h: { requests: 4, successfulRequests: 2, refused: 1, failed: 1 },
      contribution: { domains: 1, latest: { domain: 'local.tw', month: '202610' } },
    });
    expect(await localCollectorStatus(pool, config, new Date(at.getTime() + 3 * 3_600_000))).toMatchObject({ state: 'offline' });
    expect(await localCollectorStatus(pool, { ...config, hourlyBudget: 0 }, at)).toMatchObject({ state: 'disabled' });
    await pool.query('INSERT INTO contributor_nodes (source_node,source_version,last_seen_at) VALUES (?,?,?)', ['skyhong-blog', 'old', at]);
    const status = await serviceStatus(pool, config, at);
    expect(status.contributors.nodes.find((n) => n.id === 'skyhong-blog')).toMatchObject({ state: 'disabled' });
    const $ = load(statusPage(status));
    expect($('#status-contributors tr[data-node="skyhong-blog"]')).toHaveLength(0);
    expect($('#status-contributors tr[data-node="local"]')).toHaveLength(1);
    expect($('#status-contributors tr[data-node="local"] th .ns-name').text()).toBe('本機 local');
    expect(
      $('#status-contributors tr[data-node="local"] td.num')
        .map((_, el) => $(el).text())
        .get(),
    ).toEqual(['2']);
    expect($('#status-contributors tbody[data-node-group="local"] .status-node-source a').attr('href')).toBe('/site/local.tw/');
    expect($('#status-contributors tr[data-node="sky-mini"]')).toHaveLength(1);
  });
  it('keeps expired reservations unconfirmed and does not publish unrecognised node metadata', async () => {
    const at = new Date();
    await pool.query("INSERT INTO sends (id,domain,at,outcome,response_meta) VALUES (1,'a.tw',?,'pending',?)", [
      at,
      JSON.stringify({ sourceNode: '<unsafe>', egressRoute: 'contributor:<unsafe>', httpClient: 'secret-client' }),
    ]);
    await pool.query('INSERT INTO contributor_jobs (send_id,source_node,domain,created_at,expires_at) VALUES (1,?,?,?,?)', [
      'sky-mini',
      'a.tw',
      at,
      new Date(at.getTime() + 45_000),
    ]);
    const state = await contributorStatus(pool, new Date(at.getTime() + 50_000));
    expect(state.nodes.find((node) => node.id === 'sky-mini')).toMatchObject({
      lastRequest: { outcome: 'pending', expired: true, httpStatus: null },
      last24h: { successfulRequests: 0, pending: 1 },
    });
    expect((await recentRequestDiagnostics(pool))[0]).toMatchObject({ sourceNode: null, egressRoute: null, httpClient: null });
  });
  it('preserves Retry-After and stops every node and the local worker after refusal', async () => {
    await claim();
    const local = vi.fn(async () => new Response('{}')) as unknown as typeof fetch;
    const transport = contributorTransport(pool, ['sky-mini'], 'v1', local);
    const config = runConfig({ SITE_RUN_BUDGET: '2', SITE_WEEKLY_BUDGET: 'auto' });
    const running = runOnce(pool, { config, ...transport, only: ['a.tw', 'b.tw'] });
    await answer(429);
    expect(await running).toMatchObject({ sent: 1, refused: true });
    expect(await runOnce(pool, { config, ...transport, only: ['b.tw'] })).toMatchObject({
      skipped: expect.stringContaining('cooling down'),
    });
    expect(local).not.toHaveBeenCalled();
    expect(await rows(pool, 'SELECT * FROM contributor_observations')).toHaveLength(0);
  });
  it('keeps the previous 403 when replaying a timed-out contributor send', async () => {
    const at = new Date('2026-11-15T12:00:00Z');
    const job = JSON.stringify({ reply: { status: 403, headers: {} } });
    await pool.query("INSERT INTO sends(id,domain,at,outcome,http_status) VALUES (1,'a.tw',?,'refused',403),(2,'b.tw',?,'error',NULL)", [
      at,
      at,
    ]);
    await pool.query(
      "INSERT INTO contributor_jobs(send_id,source_node,domain,created_at,expires_at,completed_at,result) VALUES (2,'fixture','b.tw',?,?,?,?)",
      [at, at, at, job],
    );
    const config = runConfig({ SITE_ADAPTIVE_BACKOFF: '1' });
    await recoverContributorRefusals(pool, config, at);
    const { recovery } = await fetchPolicy(pool, config, at);
    expect(recovery).toMatchObject({ consecutive403: 2, source: 'local-403-backoff' });
    expect(Date.parse(recovery!.nextAttemptAt!) - at.getTime()).toBeGreaterThanOrEqual(2 * 3_600_000);
  });
  it('restores a late refusal after a crashed worker before allowing another send', async () => {
    const at = new Date();
    await pool.query("INSERT INTO sends (id,domain,at,outcome) VALUES (1,'a.tw',?,'error')", [at]);
    await pool.query("INSERT INTO fetch_state (domain,last_attempt_at) VALUES ('a.tw',?)", [at]);
    await pool.query('INSERT INTO contributor_jobs (send_id,source_node,domain,created_at,expires_at,claimed_at) VALUES (1,?,?,?,?,?)', [
      'sky-mini',
      'a.tw',
      at,
      new Date(at.getTime() + 45_000),
      at,
    ]);
    const result = {
      sourceVersion: 'v1',
      reply: {
        domain: 'a.tw',
        requestId: '1',
        fetchedAt: at.toISOString(),
        status: 429,
        headers: { 'retry-after': '3600' },
        body: '{"exceeded":true}',
      },
    };
    expect(await completeContributorJob(pool, 'sky-mini', '1', result)).toBe(true);
    const config = runConfig({ SITE_RUN_BUDGET: '1', SITE_WEEKLY_BUDGET: 'auto', SITE_ADAPTIVE_BACKOFF: '1' });
    await recoverContributorRefusals(pool, config);
    await recoverContributorRefusals(pool, config);
    expect(await rows(pool, 'SELECT refusals FROM similarweb_backoff')).toEqual([{ refusals: 1 }]);
    const request = vi.fn() as unknown as typeof fetch;
    expect(await runOnce(pool, { config, request, only: ['b.tw'] })).toMatchObject({ skipped: expect.stringContaining('cooling down') });
    expect(request).not.toHaveBeenCalled();
  });
  it('requires authentication and ownership; accepted late results survive worker restart', async () => {
    expect(
      (await app.inject({ method: 'POST', url: '/api/v1/contributors/jobs/claim', payload: { sourceVersion: 'v1' } })).statusCode,
    ).toBe(401);
    const at = new Date();
    await pool.query('INSERT INTO contributor_jobs (send_id,source_node,domain,created_at,expires_at,claimed_at) VALUES (1,?,?,?,?,?)', [
      'sky-mini',
      'a.tw',
      at,
      new Date(at.getTime() + 45_000),
      at,
    ]);
    const result = {
      sourceVersion: 'v1',
      reply: {
        domain: 'a.tw',
        requestId: '1',
        fetchedAt: at.toISOString(),
        status: 200,
        headers: {},
        body: JSON.stringify(fixture('a.tw')),
      },
    };
    expect(await completeContributorJob(pool, 'other-node', '1', result)).toBe(false);
    expect(await completeContributorJob(pool, 'sky-mini', '1', result, new Date(at.getTime() + 120_000))).toBe(true);
    expect(await rows(pool, 'SELECT source_node FROM contributor_observations')).toEqual([{ source_node: 'sky-mini' }]);
    const changed = { ...result, reply: { ...result.reply, body: JSON.stringify({ ...fixture('a.tw'), EstimatedMonthlyVisits: {} }) } };
    expect(await completeContributorJob(pool, 'sky-mini', '1', changed)).toBe(true);
    expect(await rows(pool, 'SELECT id FROM contributor_observations')).toHaveLength(1);
  });
});
