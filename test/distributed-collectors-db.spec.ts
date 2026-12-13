import { load } from 'cheerio';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { continueCollectorDispatch } from '../src/collector-continuation.ts';
import { collectorForecastStatus } from '../src/collector-forecast.ts';
import { collectorSchedule } from '../src/collector-schedule.ts';
import { reviewLegacyScope } from '../src/collector-scope-review.ts';
import { claimContributorJob } from '../src/contributor-jobs.ts';
import { createPool, migrate, type Pool, rows } from '../src/db.ts';
import { advanceCollectorMode, collectorGate, collectorPermit, distributedStatus, reserveDomain } from '../src/distributed-collectors.ts';
import { fetchPolicy } from '../src/fetch-policy.ts';
import { statusPage } from '../src/pages.ts';
import { backoffState, finishRecovery, refuseProvider } from '../src/provider-backoff.ts';
import { loadCandidates, runConfig, runOnce } from '../src/scheduler.ts';
import { TrafficFetchError } from '../src/similarweb.ts';
import { serviceStatus } from '../src/status.ts';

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
