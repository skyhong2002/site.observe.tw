import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { advanceRateTrial, collectorRatePolicy, freezeRateNode, rateTrialStatus } from '../src/collector-rate.ts';
import { createPool, migrate, type Pool, rows } from '../src/db.ts';
import { collectorGate, collectorPermit, recordCollectorRefusal } from '../src/distributed-collectors.ts';
import { fetchPolicy } from '../src/fetch-policy.ts';
import { backoffState, refuseProvider } from '../src/provider-backoff.ts';
import { runConfig, runOnce } from '../src/scheduler.ts';
import { TrafficFetchError } from '../src/similarweb.ts';

const url = process.env.TRAFFIC_TEST_DB_URL;
const at = new Date('2026-11-20T00:00:00Z');
const hour = 3600000;
const base = () =>
  runConfig({
    TRAFFIC_RUN_BUDGET: '1',
    TRAFFIC_WEEKLY_BUDGET: 'auto',
    TRAFFIC_DISTRIBUTED_COLLECTORS: '1',
    TRAFFIC_COLLECTOR_RATE_TRIAL: 'rate-test',
    TRAFFIC_ADAPTIVE_BACKOFF: '1',
    TRAFFIC_HOURLY_BUDGET: '2',
    TRAFFIC_MIN_INTERVAL_SECONDS: '2000',
    TRAFFIC_RECOVERY_DAILY_BUDGET: '5',
    TRAFFIC_TARGET_MONTH: '202610',
  });
const config = (node = 'local') => ({ ...base(), collectorNode: node });
const later = (hours: number) => new Date(at.getTime() + hours * hour);
describe.skipIf(!url)('bounded collector rate trial', () => {
  let pool: Pool,
    ordinal = 0;
  beforeAll(() => {
    pool = createPool(url, { size: 12, multipleStatements: true });
  });
  afterAll(async () => {
    await pool?.end();
  });
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(async () => {
    for (const { t } of await rows<{ t: string }>(
      pool,
      'SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE()',
    ))
      await pool.query(`DROP TABLE \`${t}\``);
    await migrate(pool);
    ordinal = 0;
    vi.stubEnv('TRAFFIC_COMMUNITY_ENABLED', '1');
    vi.stubEnv('TRAFFIC_CONTRIBUTOR_NODES', 'node-a');
    vi.stubEnv('TRAFFIC_CONTRIBUTOR_TRUST', 'node-a:10');
    vi.stubEnv('TRAFFIC_COLLECTOR_CANARY_NODES', 'local,node-a');
    await pool.query("UPDATE collector_control SET mode='distributed',activated_at=?,expires_at=?", [at, later(48)]);
    await advanceRateTrial(pool, base(), ['local', 'node-a'], at);
  }, 60000);
  const sample = async (
    node: string,
    stage: number,
    n: number,
    time: Date,
    options: { outcome?: string; added?: number; domain?: string; http?: number; extra?: Record<string, unknown> } = {},
  ) => {
    for (let i = 0; i < n; i++)
      await pool.query('INSERT INTO sends(domain,at,outcome,http_status,node_id,response_meta) VALUES (?,?,?,?,?,?)', [
        options.domain ?? `sample-${ordinal++}.tw`,
        time,
        options.outcome ?? 'ok',
        options.http ?? 200,
        node,
        JSON.stringify({ rateTrialId: 'rate-test', rateStage: stage, targetFieldsAdded: options.added ?? 1, ...options.extra }),
      ]);
  };
  it('does not promote on time alone, zero-request heartbeats or HTTP 200 without observed progress', async () => {
    await sample('local', 0, 8, later(1), { added: 0 });
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(5));
    expect((await collectorRatePolicy(pool, config(), later(5))).hourlyBudget).toBe(2);
    expect((await collectorRatePolicy(pool, config('node-a'), later(5))).hourlyBudget).toBe(2);
  });
  it('requires elapsed time and distinct useful domains, then promotes only the qualified source', async () => {
    await sample('local', 0, 6, later(1));
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(3.99));
    expect((await collectorRatePolicy(pool, config(), later(4))).hourlyBudget).toBe(2);
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(4));
    expect(await collectorRatePolicy(pool, config(), later(4))).toMatchObject({
      hourlyBudget: 3,
      minIntervalSeconds: 1300,
      experiment: { stage: 1 },
    });
    expect((await collectorRatePolicy(pool, config('node-a'), later(4))).hourlyBudget).toBe(2);
  });
  it('does not use duplicate domains, no-data or old missing instrumentation as useful samples', async () => {
    await sample('local', 0, 8, later(1), { domain: 'one.tw' });
    await sample('local', 0, 2, later(1), { outcome: 'no-data' });
    await pool.query("INSERT INTO sends(domain,at,outcome,http_status,node_id) VALUES ('unknown.tw',?,'ok',200,'node-a')", [later(1)]);
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(5));
    expect((await collectorRatePolicy(pool, config(), later(5))).experiment).toMatchObject({
      stage: 0,
      phase: 'observing',
      progress: { usefulDomains: 1 },
    });
  });
  it('does not promote with pending results or a shared hold', async () => {
    await sample('local', 0, 6, later(1));
    await sample('local', 0, 1, later(1), { outcome: 'pending' });
    await advanceRateTrial(pool, base(), ['local'], later(4));
    expect((await collectorRatePolicy(pool, config(), later(4))).hourlyBudget).toBe(2);
    await pool.query("UPDATE sends SET outcome='ok' WHERE outcome='pending'");
    await pool.query("INSERT INTO collector_holds VALUES ('all','review',NULL,?,NULL)", [later(4)]);
    await advanceRateTrial(pool, base(), ['local'], later(4));
    expect((await collectorRatePolicy(pool, config(), later(4))).hourlyBudget).toBe(2);
    expect(await collectorGate(pool, config(), later(4))).toMatchObject({ reason: 'review' });
  });
  it('keeps read-only policy/status calls from advancing or restarting a trial', async () => {
    await sample('local', 0, 6, later(1));
    const before = await rows(pool, 'SELECT * FROM collector_rate_nodes');
    await collectorRatePolicy(pool, config(), later(8));
    await rateTrialStatus(pool, base());
    expect(await rows(pool, 'SELECT * FROM collector_rate_nodes')).toEqual(before);
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(4));
    const started = (await rateTrialStatus(pool, base()))?.started_at;
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(4.1));
    expect((await rateTrialStatus(pool, base()))?.started_at).toEqual(started);
    expect((await collectorRatePolicy(pool, config(), later(4.1))).experiment).toHaveProperty('stage', 1);
  });
  it('freezes only the refused source, preserving Retry-After, rolling counts and existing domain affinity', async () => {
    await pool.query('UPDATE collector_rate_nodes SET stage=2');
    const error = new TrafficFetchError(403, 'refused', later(10));
    await recordCollectorRefusal(pool, config(), 'blocked.tw', error, later(1));
    await refuseProvider(pool, config(), error, later(1));
    expect(await collectorRatePolicy(pool, config(), later(1))).toMatchObject({
      hourlyBudget: 2,
      experiment: { phase: 'frozen', reason: 'provider-refusal' },
    });
    expect((await collectorRatePolicy(pool, config('node-a'), later(1))).hourlyBudget).toBe(4);
    expect(await backoffState(pool, config())).toMatchObject({ phase: 'open', provider_retry_at: later(10) });
    expect((await fetchPolicy(pool, config(), later(1))).resumeAt).toBe(later(10).toISOString());
  });
  it('treats HTTP200 quota as refusal even before the worker persists a freeze', async () => {
    await pool.query("UPDATE collector_rate_nodes SET stage=2 WHERE node_id='local'");
    await sample('local', 2, 1, later(1), { extra: { exceeded: true } });
    expect((await collectorRatePolicy(pool, config(), later(1))).hourlyBudget).toBe(2);
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(1));
    expect((await collectorRatePolicy(pool, config(), later(1))).experiment).toMatchObject({ phase: 'frozen', reason: 'provider-refusal' });
  });
  it('returns to baseline after repeated errors or ineffective faster output', async () => {
    await pool.query("UPDATE collector_rate_nodes SET stage=1,previous_useful_per_hour=2 WHERE node_id='local'");
    await sample('local', 1, 3, later(1));
    await sample('local', 1, 3, later(2), { outcome: 'no-data' });
    await sample('node-a', 0, 3, later(1), { outcome: 'error' });
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(5));
    expect((await collectorRatePolicy(pool, config(), later(5))).experiment).toHaveProperty('reason', 'effective-output-declined');
    expect((await collectorRatePolicy(pool, config('node-a'), later(5))).experiment).toHaveProperty('reason', 'three-consecutive-errors');
  });
  it('enforces the 120-request experiment budget without erasing or resetting sends', async () => {
    await pool.query("UPDATE collector_rate_nodes SET stage=3 WHERE node_id='local'");
    await sample('local', 3, 120, later(1));
    expect((await collectorRatePolicy(pool, config(), later(2))).hourlyBudget).toBe(2);
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(2));
    expect((await collectorRatePolicy(pool, config(), later(2))).experiment).toMatchObject({
      phase: 'frozen',
      reason: 'trial-request-budget',
      requests: 120,
      tagRequests: false,
    });
    expect((await rows<{ n: number }>(pool, 'SELECT COUNT(*) AS n FROM sends'))[0].n).toBe(120);
  });
  it('clamps at six per hour and preserves existing rolling usage on promotion and rollback', async () => {
    await pool.query("UPDATE collector_rate_nodes SET stage=3 WHERE node_id='local'");
    await sample('local', 3, 2, later(2));
    const elevated = await fetchPolicy(pool, config(), later(2.5));
    expect(elevated.hourly).toMatchObject({ limit: 6, used: 2 });
    expect(elevated.minIntervalSeconds).toBe(650);
    await freezeRateNode(pool, config(), 'review', later(2.5));
    const baseline = await fetchPolicy(pool, config(), later(2.5));
    expect(baseline.hourly).toMatchObject({ limit: 2, used: 2, remaining: 0 });
    expect(baseline.maxPerRun).toBe(0);
  });
  it('applies the actual elevated spacing at permits and the baseline spacing after a freeze', async () => {
    await pool.query("UPDATE collector_rate_nodes SET stage=3 WHERE node_id='local'");
    await sample('local', 3, 1, new Date(later(1).getTime() - 700000));
    const [insert] = await pool.query("INSERT INTO sends(domain,at,outcome,node_id) VALUES ('pending.tw',?,'pending','local')", [later(1)]);
    const id = (insert as { insertId: number }).insertId;
    expect(await collectorPermit(pool, 'local', id, base(), later(1))).toHaveProperty('startBy');
    await pool.query('UPDATE sends SET permit_at=NULL WHERE id=?', [id]);
    await freezeRateNode(pool, config(), 'review', later(1));
    expect(await collectorPermit(pool, 'local', id, base(), later(1))).toBeNull();
  });
  it('does not bypass an operator zero budget or extend the existing canary deadline', async () => {
    await pool.query('UPDATE collector_rate_nodes SET stage=3');
    expect((await fetchPolicy(pool, { ...config(), hourlyBudget: 0 }, later(1))).maxPerRun).toBe(0);
    const before = (await rateTrialStatus(pool, base()))?.expires_at;
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(49));
    expect((await rateTrialStatus(pool, base()))?.expires_at).toEqual(before);
    expect((await collectorRatePolicy(pool, config(), later(49))).hourlyBudget).toBe(2);
    expect(await collectorGate(pool, config(), later(49))).toHaveProperty('reason', 'distributed-canary-expired');
  });
  it('records observed collection field gains on an ordinary saved request', async () => {
    await pool.query("INSERT INTO watches(requester,domain,kind,requested_at) VALUES ('tag','fresh.tw','watch',?)", [at]);
    const request = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            SiteName: 'fresh.tw',
            EstimatedMonthlyVisits: { '2026-10-01': 1234 },
            Engagments: { Year: '2026', Month: '10' },
          }),
        ),
    ) as unknown as typeof fetch;
    expect(await runOnce(pool, { config: { ...config(), collectionEnabled: true }, request, now: () => later(0.1) })).toMatchObject({
      sent: 1,
      ok: 1,
    });
    const [send] = await rows<{ added: string; visits: string; trial: string }>(
      pool,
      "SELECT JSON_VALUE(response_meta,'$.targetFieldsAdded') AS added,JSON_VALUE(response_meta,'$.targetVisitsAdded') AS visits,JSON_VALUE(response_meta,'$.rateTrialId') AS trial FROM sends",
    );
    expect(Number(send.added)).toBeGreaterThan(0);
    expect(send.visits).toBe('1');
    expect(send.trial).toBe('rate-test');
  });
});
