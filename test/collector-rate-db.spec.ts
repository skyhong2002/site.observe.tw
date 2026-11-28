import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { continueCollectorDispatch } from '../src/collector-continuation.ts';
import { reviewIndependentPacing } from '../src/collector-pacing-review.ts';
import { advanceRateTrial, collectorRatePolicy, freezeRateNode, rateTrialStatus } from '../src/collector-rate.ts';
import { enrollProductionCollector } from '../src/collector-rate-enrollment.ts';
import { adoptCollectorRateProduction } from '../src/collector-rate-production.ts';
import { reduceRateAfter429 } from '../src/collector-rate-reduction.ts';
import { startCollectorRateTrial } from '../src/collector-rate-start.ts';
import { createPool, migrate, type Pool, rows } from '../src/db.ts';
import { collectorGate, collectorPermit, recordCollectorRefusal } from '../src/distributed-collectors.ts';
import { fetchPolicy } from '../src/fetch-policy.ts';
import { statusPage } from '../src/pages.ts';
import { backoffState, finishRecovery, refuseProvider } from '../src/provider-backoff.ts';
import { runConfig, runOnce } from '../src/scheduler.ts';
import { TrafficFetchError } from '../src/similarweb.ts';
import { serviceStatus } from '../src/status.ts';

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
  const adopt = async (apply = true) => {
    await pool.query('UPDATE collector_control SET continuous_at=?', [at]);
    const [last] = await rows<{ id: number }>(pool, 'SELECT COALESCE(MAX(id),0) AS id FROM sends');
    return adoptCollectorRateProduction(pool, base(), {
      trialId: 'rate-test',
      expectedLastSendId: last.id,
      nodes: ['local', 'node-a'],
      apply,
      now: later(2),
    });
  };
  it('never promotes a fully qualified maximum stage beyond stage 2', async () => {
    await adopt();
    await pool.query("UPDATE collector_rate_nodes SET stage=2 WHERE node_id='local'");
    await sample('local', 2, 24, later(3));
    await advanceRateTrial(pool, base(), ['local'], later(7));
    expect(await collectorRatePolicy(pool, config(), later(7))).toMatchObject({
      hourlyBudget: 4,
      minIntervalSeconds: 1000,
      experiment: { stage: 2, nextStage: null, maxHourly: 4, minimumSpacingSeconds: 1000 },
    });
    expect((await rateTrialStatus(pool, base(), later(7)))?.stages.map((s) => s.hourly)).toEqual([2, 3, 4]);
    expect(await rows(pool, "SELECT id FROM collector_rate_events WHERE action='promote' AND to_stage>2")).toHaveLength(0);
  });
  it('caps a legacy stage 3 once without unfreezing refusals or changing stored protections and history', async () => {
    await adopt();
    await pool.query("UPDATE collector_rate_nodes SET stage=3 WHERE node_id='local'");
    await sample('local', 3, 7, later(3));
    await pool.query("UPDATE collector_rate_nodes SET phase='frozen',reason='provider-refusal',ended_at=? WHERE node_id='node-a'", [
      later(2),
    ]);
    await pool.query(
      "INSERT INTO collector_backoff(node_id,phase,provider_retry_at,next_attempt_at,updated_at) VALUES ('node-a','open',?,?,?)",
      [later(10), later(10), later(2)],
    );
    await pool.query("INSERT INTO collector_holds VALUES ('all','review',NULL,?,NULL)", [later(2)]);
    await pool.query("INSERT INTO collector_claims(domain,node_id,until_at,affinity) VALUES ('blocked.tw','node-a',?,1)", [later(10)]);
    const protectedTables = [
      'collector_control',
      'collector_rate_trials',
      'collector_backoff',
      'collector_holds',
      'collector_groups',
      'collector_claims',
      'sends',
    ];
    const before = await Promise.all(protectedTables.map((t) => rows(pool, `SELECT * FROM ${t}`)));
    const frozen = await rows(pool, "SELECT * FROM collector_rate_nodes WHERE node_id='node-a'");
    // The read path immediately clamps reservations and permits before normalization.
    expect(await collectorRatePolicy(pool, config(), later(4))).toMatchObject({
      hourlyBudget: 4,
      minIntervalSeconds: 1000,
      experiment: { stage: 2, storedStage: 3 },
    });
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(4));
    expect(await rows(pool, "SELECT stage,stage_started_at,stage_start_send_id FROM collector_rate_nodes WHERE node_id='local'")).toEqual([
      { stage: 2, stage_started_at: later(4), stage_start_send_id: 7 },
    ]);
    expect(await rows(pool, "SELECT * FROM collector_rate_nodes WHERE node_id='node-a'")).toEqual(frozen);
    expect(await Promise.all(protectedTables.map((t) => rows(pool, `SELECT * FROM ${t}`)))).toEqual(before);
    expect(await rows(pool, "SELECT from_stage,to_stage,action,reason FROM collector_rate_events WHERE action='cap'")).toEqual([
      { from_stage: 3, to_stage: 2, action: 'cap', reason: 'operator-maximum-four-per-hour' },
    ]);
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(5));
    expect(await rows(pool, "SELECT id FROM collector_rate_events WHERE action='cap'")).toHaveLength(1);
    expect(await collectorGate(pool, config(), later(5))).toMatchObject({ reason: 'review', resumeAt: null });
  });
  it('adopts the current stages and samples without changing deadlines, budgets, history, affinity or recovery', async () => {
    await sample('local', 0, 6, later(1));
    await pool.query('UPDATE collector_control SET continuous_at=?', [at]);
    await pool.query("INSERT INTO collector_claims(domain,node_id,until_at,affinity) VALUES ('retired.tw','retired',?,1)", [later(47)]);
    const tables = [
      'collector_control',
      'collector_rate_nodes',
      'collector_backoff',
      'collector_claims',
      'collector_holds',
      'collector_groups',
      'sends',
    ];
    const before = await Promise.all(tables.map((t) => rows(pool, `SELECT * FROM ${t}`)));
    expect(await adopt(false)).toMatchObject({ applied: false, requestLimitPerSource: null, expiresAt: null });
    expect((await rateTrialStatus(pool, base(), later(2)))?.mode).toBe('trial');
    expect(await adopt()).toMatchObject({ applied: true, policyId: 'rate-test' });
    expect(await Promise.all(tables.map((t) => rows(pool, `SELECT * FROM ${t}`)))).toEqual(before);
    expect(await collectorRatePolicy(pool, config(), later(2))).toMatchObject({
      hourlyBudget: 2,
      minIntervalSeconds: 2000,
      experiment: { mode: 'production', requests: 6, remaining: null, requestLimit: null, progress: { usefulDomains: 6 } },
    });
    await advanceRateTrial(pool, base(), ['local'], later(4));
    expect((await collectorRatePolicy(pool, config(), later(4))).hourlyBudget).toBe(3);
    const page = statusPage(await serviceStatus(pool, base(), later(4)));
    expect(page).toContain('此節點自動調速');
    expect(page).not.toContain('試行剩餘');
  });
  it('keeps production at its qualified rate after 120 requests and the former 48-hour expiry', async () => {
    await pool.query("UPDATE collector_rate_nodes SET stage=2 WHERE node_id='local'");
    await sample('local', 2, 121, later(1));
    await adopt();
    await advanceRateTrial(pool, base(), ['local'], later(49));
    expect(await collectorRatePolicy(pool, config(), later(49))).toMatchObject({
      hourlyBudget: 4,
      minIntervalSeconds: 1000,
      experiment: {
        mode: 'production',
        expiresAt: null,
        originalTrialExpiresAt: later(48),
        requests: 121,
        remaining: null,
        requestLimit: null,
        stage: 2,
        tagRequests: true,
      },
    });
    expect(await rateTrialStatus(pool, base(), later(49))).toMatchObject({
      mode: 'production',
      phase: 'running',
      expires_at: null,
      originalTrialExpiresAt: later(48),
      requestLimitPerSource: null,
    });
    expect(await collectorGate(pool, config(), later(49))).toBeNull();
    expect(await rows(pool, "SELECT id FROM collector_rate_events WHERE action='freeze'")).toHaveLength(0);
    await expect(
      startCollectorRateTrial(pool, base(), {
        trialId: 'other',
        previousTrialId: 'rate-test',
        nodes: ['local', 'node-a'],
        expectedLastSendId: 121,
        apply: true,
        now: later(49),
      }),
    ).rejects.toThrow('another trial is unexpired');
  });
  it('enrolls exactly one new production source at baseline without resetting existing clocks, history or restrictions', async () => {
    await adopt();
    await pool.query('UPDATE collector_control SET promoted_at=?', [at]);
    await pool.query(
      "INSERT INTO collector_rate_nodes(trial_id,node_id,stage_started_at,stage_start_send_id,baseline_hourly,baseline_spacing) VALUES ('rate-test','node-b',?,0,2,2000)",
      [at],
    );
    await sample('local', 0, 6, later(1));
    await pool.query("UPDATE collector_rate_nodes SET stage=2 WHERE node_id='local'");
    vi.stubEnv('TRAFFIC_CONTRIBUTOR_NODES', 'node-a,node-b,new-node');
    vi.stubEnv('TRAFFIC_CONTRIBUTOR_TRUST', 'node-a:10,node-b:10,new-node:10');
    const opts = { node: 'new-node', existingNodes: ['local', 'node-a', 'node-b'], expectedLastSendId: 6, now: later(3) };
    const oldStates = await rows(pool, 'SELECT * FROM collector_rate_nodes');
    const tables = [
      'collector_control',
      'collector_rate_trials',
      'collector_backoff',
      'collector_holds',
      'collector_groups',
      'collector_claims',
      'sends',
    ];
    const before = await Promise.all(tables.map((t) => rows(pool, `SELECT * FROM ${t}`)));
    expect(await enrollProductionCollector(pool, base(), opts)).toMatchObject({ applied: false, hourly: 2 });
    expect(await rows(pool, "SELECT node_id FROM collector_rate_nodes WHERE node_id='new-node'")).toHaveLength(0);
    await enrollProductionCollector(pool, base(), { ...opts, apply: true });
    expect(await rows(pool, "SELECT * FROM collector_rate_nodes WHERE node_id<>'new-node'")).toEqual(oldStates);
    expect(await Promise.all(tables.map((t) => rows(pool, `SELECT * FROM ${t}`)))).toEqual(before);
    expect(await collectorRatePolicy(pool, config('new-node'), later(3))).toMatchObject({
      hourlyBudget: 2,
      minIntervalSeconds: 2000,
      experiment: { mode: 'production', stage: 0, requests: 0, remaining: null, progress: { usefulDomains: 0 } },
    });
    expect((await collectorRatePolicy(pool, config(), later(3))).hourlyBudget).toBe(4);
    expect(await rateTrialStatus(pool, base(), later(3))).toHaveProperty('maximumSources', 4);
    await expect(enrollProductionCollector(pool, base(), { ...opts, apply: true })).rejects.toThrow('snapshot changed');
  });
  it('rejects unconfigured, retired, historical or changed enrollment inputs without writing a new policy state', async () => {
    await adopt();
    await pool.query('UPDATE collector_control SET promoted_at=?', [at]);
    const opts = { node: 'new-node', existingNodes: ['local', 'node-a'], expectedLastSendId: 0, apply: true, now: later(3) };
    await expect(enrollProductionCollector(pool, base(), opts)).rejects.toThrow('newly configured');
    vi.stubEnv('TRAFFIC_CONTRIBUTOR_NODES', 'node-a,new-node');
    vi.stubEnv('TRAFFIC_CONTRIBUTOR_TRUST', 'node-a:10,new-node:10');
    await expect(enrollProductionCollector(pool, base(), { ...opts, existingNodes: ['local'] })).rejects.toThrow('snapshot changed');
    await expect(enrollProductionCollector(pool, base(), { ...opts, expectedLastSendId: 1 })).rejects.toThrow('cursor changed');
    await pool.query("INSERT INTO collector_backoff(node_id,phase,updated_at) VALUES ('new-node','open',?)", [later(1)]);
    await expect(enrollProductionCollector(pool, base(), opts)).rejects.toThrow('historical activity');
    expect(await rows(pool, "SELECT node_id FROM collector_rate_nodes WHERE node_id='new-node'")).toHaveLength(0);
    expect(await rows(pool, "SELECT id FROM collector_rate_events WHERE action='enroll'")).toHaveLength(0);
  });
  it('still freezes only a refused production source and preserves Retry-After and shared holds', async () => {
    await pool.query('UPDATE collector_rate_nodes SET stage=2');
    await adopt();
    const error = new TrafficFetchError(429, 'refused', later(60));
    await recordCollectorRefusal(pool, config(), 'blocked.tw', error, later(49));
    await refuseProvider(pool, config(), error, later(49));
    expect(await collectorRatePolicy(pool, config(), later(49))).toMatchObject({
      hourlyBudget: 2,
      experiment: { mode: 'production', phase: 'frozen', reason: 'provider-refusal', tagRequests: false },
    });
    expect((await collectorRatePolicy(pool, config('node-a'), later(49))).hourlyBudget).toBe(4);
    expect((await fetchPolicy(pool, config(), later(49))).resumeAt).toBe(later(60).toISOString());
    await pool.query("INSERT INTO collector_holds VALUES ('all','review',NULL,?,NULL)", [later(49)]);
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(60));
    expect(await collectorGate(pool, config('node-a'), later(60))).toMatchObject({ reason: 'review' });
    expect((await collectorRatePolicy(pool, config(), later(60))).experiment).toHaveProperty('phase', 'frozen');
  });
  it('retains production error and ineffective-output reductions after the former expiry', async () => {
    await adopt();
    await pool.query("UPDATE collector_rate_nodes SET stage=1,previous_useful_per_hour=2 WHERE node_id='local'");
    await sample('local', 1, 3, later(49));
    await sample('local', 1, 3, later(49), { outcome: 'no-data' });
    await sample('node-a', 0, 3, later(49), { outcome: 'error' });
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(50));
    expect((await collectorRatePolicy(pool, config(), later(50))).experiment).toHaveProperty('reason', 'effective-output-declined');
    expect((await collectorRatePolicy(pool, config('node-a'), later(50))).experiment).toHaveProperty('reason', 'three-consecutive-errors');
  });
  it('rejects changed production-adoption snapshots, source lists, missing authorization and duplicate adoption', async () => {
    const opts = { trialId: 'rate-test', expectedLastSendId: 0, nodes: ['local', 'node-a'], apply: true, now: later(2) };
    await expect(adoptCollectorRateProduction(pool, base(), opts)).rejects.toThrow('continuous distributed dispatch required');
    await pool.query('UPDATE collector_control SET continuous_at=?', [at]);
    await expect(adoptCollectorRateProduction(pool, base(), { ...opts, expectedLastSendId: 1 })).rejects.toThrow('cursor changed');
    await expect(adoptCollectorRateProduction(pool, base(), { ...opts, nodes: ['local', 'retired'] })).rejects.toThrow('exact existing');
    await expect(adoptCollectorRateProduction(pool, base(), { ...opts, trialId: 'wrong' })).rejects.toThrow('exact selected');
    await expect(adoptCollectorRateProduction(pool, base(), { ...opts, now: later(49) })).rejects.toThrow('unexpired trial');
    await sample('local', 0, 1, later(1), { outcome: 'pending' });
    await expect(adoptCollectorRateProduction(pool, base(), { ...opts, expectedLastSendId: 1 })).rejects.toThrow('pending work');
    await pool.query("UPDATE sends SET outcome='ok'");
    await adopt();
    await expect(adopt()).rejects.toThrow('already adopted');
    expect(await rows(pool, "SELECT id FROM collector_rate_events WHERE action='adopt'")).toHaveLength(2);
  });
  it('ends the bounded trial while explicitly continued normal dispatch stays at baseline without trial tagging', async () => {
    await sample('local', 0, 6, later(1));
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(4));
    const before = await rows(pool, 'SELECT trial_id,started_at,expires_at FROM collector_rate_trials');
    await continueCollectorDispatch(pool, { expectedExpiresAt: later(48).toISOString(), apply: true, now: later(47) });
    expect(await rows(pool, 'SELECT trial_id,started_at,expires_at FROM collector_rate_trials')).toEqual(before);
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(49));
    expect(await collectorGate(pool, config(), later(49))).toBeNull();
    expect(await collectorRatePolicy(pool, config(), later(49))).toMatchObject({
      hourlyBudget: 2,
      minIntervalSeconds: 2000,
    });
    await pool.query("INSERT INTO watches(requester,domain,kind,requested_at) VALUES ('tag','continued.tw','watch',?)", [later(49)]);
    const request = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            SiteName: 'continued.tw',
            EstimatedMonthlyVisits: { '2026-10-01': 12345 },
            Engagments: { Year: '2026', Month: '10' },
          }),
        ),
    ) as typeof fetch;
    expect(await runOnce(pool, { config: config(), request, now: () => later(49) })).toMatchObject({ sent: 1, ok: 1 });
    const [send] = await rows<{ trial: string | null }>(
      pool,
      "SELECT JSON_VALUE(response_meta,'$.rateTrialId') AS trial FROM sends WHERE domain='continued.tw'",
    );
    expect(send.trial).toBeNull();
    expect(await rows(pool, 'SELECT trial_id,started_at,expires_at FROM collector_rate_trials')).toEqual(before);
  });
  const prepareNextTrial = async () => {
    await sample('local', 0, 6, later(1));
    await pool.query('UPDATE collector_control SET continuous_at=?', [later(48)]);
    await pool.query("UPDATE collector_rate_nodes SET phase='frozen',stage=0,reason='trial-expired',ended_at=?", [later(48)]);
    await pool.query('INSERT INTO runs(started_at,finished_at,budget) VALUES (?,?,1)', [later(49), later(49)]);
    await pool.query("INSERT INTO contributor_nodes(source_node,source_version,last_seen_at) VALUES ('node-a','v2',?)", [later(49)]);
    await pool.query("INSERT INTO sends(domain,at,outcome,http_status,node_id) VALUES ('rolling.tw',?,'ok',200,'local')", [later(48.9)]);
    await pool.query("INSERT INTO collector_claims(domain,node_id,until_at,affinity) VALUES ('retired.tw','retired',?,1)", [later(47)]);
    const [last] = await rows<{ id: number }>(pool, 'SELECT MAX(id) AS id FROM sends');
    return { trialId: 'rate-next', previousTrialId: 'rate-test', nodes: ['local', 'node-a'], expectedLastSendId: last.id, now: later(49) };
  };
  it('starts a separately bounded operator-authorized trial without resetting prior history, affinity or rolling limits', async () => {
    const options = await prepareNextTrial();
    const protectedTables = ['collector_control', 'collector_backoff', 'collector_claims', 'collector_holds', 'collector_groups', 'sends'];
    const before = await Promise.all(protectedTables.map((t) => rows(pool, `SELECT * FROM ${t}`)));
    const oldNodes = await rows(pool, "SELECT * FROM collector_rate_nodes WHERE trial_id='rate-test'");
    expect(await startCollectorRateTrial(pool, base(), options)).toMatchObject({ applied: false, expiresAt: later(97) });
    expect(await rows(pool, "SELECT trial_id FROM collector_rate_trials WHERE trial_id='rate-next'")).toHaveLength(0);
    await startCollectorRateTrial(pool, base(), { ...options, apply: true });
    expect(await Promise.all(protectedTables.map((t) => rows(pool, `SELECT * FROM ${t}`)))).toEqual(before);
    expect(await rows(pool, "SELECT * FROM collector_rate_nodes WHERE trial_id='rate-test'")).toEqual(oldNodes);
    expect((await rateTrialStatus(pool, base()))?.expires_at).toEqual(later(48));
    const next = { ...config(), rateTrial: 'rate-next' };
    expect(await collectorRatePolicy(pool, next, later(49))).toMatchObject({
      hourlyBudget: 2,
      minIntervalSeconds: 2000,
      experiment: { phase: 'observing', stage: 0, requests: 0, remaining: 120, tagRequests: true, progress: { usefulDomains: 0 } },
    });
    expect(await fetchPolicy(pool, next, later(49))).toMatchObject({ maxPerRun: 0, hourly: { used: 1 } });
    expect(Date.parse((await fetchPolicy(pool, next, later(49))).resumeAt!)).toBeGreaterThanOrEqual(later(48.9).getTime() + 2000000);
    await advanceRateTrial(pool, { ...base(), rateTrial: 'rate-next' }, options.nodes, later(49));
    expect((await collectorRatePolicy(pool, next, later(49))).hourlyBudget).toBe(2);
    await pool.query(
      "INSERT INTO sends(domain,at,outcome,http_status,node_id,response_meta) VALUES ('new-round.tw',?,'ok',200,'local',?)",
      [later(50), JSON.stringify({ rateTrialId: 'rate-next', rateStage: 0, targetFieldsAdded: 1 })],
    );
    await advanceRateTrial(pool, { ...base(), rateTrial: 'rate-next' }, options.nodes, later(53));
    expect((await collectorRatePolicy(pool, next, later(53))).experiment).toMatchObject({
      stage: 0,
      requests: 1,
      progress: { usefulDomains: 1 },
    });
    expect(await rateTrialStatus(pool, { ...base(), rateTrial: 'rate-next' }, later(53))).toMatchObject({
      expires_at: later(97),
      phase: 'running',
    });
    expect((await rateTrialStatus(pool, { ...base(), rateTrial: 'rate-next' }, later(97)))?.phase).toBe('expired');
    expect((await collectorRatePolicy(pool, next, later(97))).experiment).toMatchObject({ tagRequests: false, stage: 0 });
    expect(await collectorGate(pool, next, later(97))).toBeNull();
    await expect(startCollectorRateTrial(pool, base(), { ...options, apply: true })).rejects.toThrow('already exists');
  });
  it.each([
    ['pending request', "UPDATE sends SET outcome='pending' WHERE domain='rolling.tw'"],
    ['unresolved shared hold', "INSERT INTO collector_holds VALUES ('all','review',NULL,'2026-11-22 00:00:00',NULL)"],
    ['offline source', "UPDATE contributor_nodes SET last_seen_at='2026-11-20 00:00:00'"],
    ['stale worker', 'DELETE FROM runs'],
    ['unexpired old trial', "UPDATE collector_rate_trials SET expires_at='2026-12-01 00:00:00'"],
    ['continuous mode not authorized', 'UPDATE collector_control SET continuous_at=NULL'],
  ])('does not start another trial with %s', async (_reason, sql) => {
    const options = await prepareNextTrial();
    await pool.query(sql);
    await expect(startCollectorRateTrial(pool, base(), { ...options, apply: true })).rejects.toThrow('rate start:');
    expect(await rows(pool, "SELECT trial_id FROM collector_rate_trials WHERE trial_id='rate-next'")).toHaveLength(0);
  });
  it('retains provider cooldown and refuses a new trial until that exact source actually recovers', async () => {
    const options = await prepareNextTrial();
    await refuseProvider(pool, config(), new TrafficFetchError(429, 'refused', later(60)), later(48.5));
    const before = await rows(pool, 'SELECT * FROM collector_backoff');
    await expect(startCollectorRateTrial(pool, base(), { ...options, apply: true })).rejects.toThrow('source recovery still required');
    expect(await rows(pool, 'SELECT * FROM collector_backoff')).toEqual(before);
    expect((await backoffState(pool, config()))?.provider_retry_at).toEqual(later(60));
    expect(Date.parse((await fetchPolicy(pool, config(), later(49))).resumeAt!)).toBeGreaterThanOrEqual(later(60).getTime());
  });
  it('rejects a retired source, old ID reuse, a changed snapshot and a changed selected trial', async () => {
    const options = await prepareNextTrial();
    await expect(startCollectorRateTrial(pool, base(), { ...options, nodes: ['local', 'retired'], apply: true })).rejects.toThrow(
      'exact existing active sources',
    );
    await expect(startCollectorRateTrial(pool, base(), { ...options, trialId: 'rate-test', apply: true })).rejects.toThrow(
      'distinct new trial',
    );
    await expect(startCollectorRateTrial(pool, base(), { ...options, expectedLastSendId: 0, apply: true })).rejects.toThrow(
      'cursor changed',
    );
    await expect(startCollectorRateTrial(pool, { ...base(), rateTrial: 'changed' }, { ...options, apply: true })).rejects.toThrow(
      'configuration changed',
    );
    expect(await rows(pool, "SELECT trial_id FROM collector_rate_trials WHERE trial_id='rate-next'")).toHaveLength(0);
  });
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
  it('does not let an unrelated group pause this source or block its promotion', async () => {
    await sample('local', 0, 6, later(1));
    await pool.query("INSERT INTO collector_groups VALUES ('node-a','other',2)");
    await pool.query("INSERT INTO collector_holds VALUES ('group:other','shared-provider-refusal',NULL,?,NULL)", [later(1)]);
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(4));
    expect((await collectorRatePolicy(pool, config(), later(4))).hourlyBudget).toBe(3);
  });
  it('excludes blocked time from this source observation without extending the trial deadline', async () => {
    await sample('local', 0, 6, later(1));
    await pool.query("INSERT INTO collector_holds VALUES ('all','review',NULL,?,NULL)", [later(1)]);
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(3));
    expect((await collectorRatePolicy(pool, config(), later(3))).experiment).toMatchObject({
      progress: { observationPaused: true, elapsedHours: 1, pausedHours: 2 },
    });
    await pool.query('UPDATE collector_holds SET cleared_at=?', [later(5)]);
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(5));
    expect((await collectorRatePolicy(pool, config(), later(5))).hourlyBudget).toBe(2);
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(8));
    expect((await collectorRatePolicy(pool, config(), later(8))).hourlyBudget).toBe(3);
    expect((await rateTrialStatus(pool, base()))?.expires_at).toEqual(later(48));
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
    await pool.query("UPDATE collector_rate_nodes SET stage=2 WHERE node_id='local'");
    await sample('local', 2, 120, later(1));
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
  it('clamps at four per hour and preserves existing rolling usage on promotion and rollback', async () => {
    await pool.query("UPDATE collector_rate_nodes SET stage=2 WHERE node_id='local'");
    await sample('local', 2, 2, later(2));
    const elevated = await fetchPolicy(pool, config(), later(2.5));
    expect(elevated.hourly).toMatchObject({ limit: 4, used: 2 });
    expect(elevated.minIntervalSeconds).toBe(1000);
    expect(elevated.rateExperiment).toMatchObject({
      maxHourly: 4,
      minimumSpacingSeconds: 1000,
      requestLimit: 120,
      requests: 2,
      remaining: 118,
    });
    await freezeRateNode(pool, config(), 'review', later(2.5));
    const baseline = await fetchPolicy(pool, config(), later(2.5));
    expect(baseline.hourly).toMatchObject({ limit: 2, used: 2, remaining: 0 });
    expect(baseline.maxPerRun).toBe(0);
  });
  it('applies the actual elevated spacing at permits and the baseline spacing after a freeze', async () => {
    await pool.query("UPDATE collector_rate_nodes SET stage=2 WHERE node_id='local'");
    await sample('local', 2, 1, new Date(later(1).getTime() - 1050000));
    const [insert] = await pool.query("INSERT INTO sends(domain,at,outcome,node_id) VALUES ('pending.tw',?,'pending','local')", [later(1)]);
    const id = (insert as { insertId: number }).insertId;
    expect(await collectorPermit(pool, 'local', id, base(), later(1))).toHaveProperty('startBy');
    await pool.query('UPDATE sends SET permit_at=NULL WHERE id=?', [id]);
    await freezeRateNode(pool, config(), 'review', later(1));
    expect(await collectorPermit(pool, 'local', id, base(), later(1))).toBeNull();
  });
  it('keeps the four-per-hour ceiling without a trial and blocks a permit until the new spacing elapses', async () => {
    expect(
      await collectorRatePolicy(pool, { ...config(), rateTrial: null, hourlyBudget: 20, minIntervalSeconds: 1 }, later(1)),
    ).toMatchObject({ hourlyBudget: 4, minIntervalSeconds: 1000 });
    await pool.query("UPDATE collector_rate_nodes SET stage=2 WHERE node_id='local'");
    await sample('local', 2, 1, new Date(later(1).getTime() - 980000));
    const [insert] = await pool.query("INSERT INTO sends(domain,at,outcome,node_id) VALUES ('new-spacing.tw',?,'pending','local')", [
      later(1),
    ]);
    expect(await collectorPermit(pool, 'local', (insert as { insertId: number }).insertId, base(), later(1))).toBeNull();
    expect(
      await collectorPermit(pool, 'local', (insert as { insertId: number }).insertId, base(), new Date(later(1).getTime() + 25000)),
    ).toHaveProperty('startBy');
  });
  it('does not bypass an operator zero budget or extend the existing canary deadline', async () => {
    await pool.query('UPDATE collector_rate_nodes SET stage=2');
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
  const frozen429 = async () => {
    await pool.query("UPDATE collector_rate_nodes SET stage=3 WHERE node_id='local'");
    await sample('local', 3, 1, later(0.5));
    await sample('local', 3, 1, later(1), { outcome: 'refused', http: 429 });
    const error = new TrafficFetchError(429, 'refused', later(10));
    await recordCollectorRefusal(pool, config(), 'blocked.tw', error, later(1));
    await refuseProvider(pool, config(), error, later(1));
    await pool.query("INSERT INTO collector_holds VALUES ('all','correlated-node-refusals-review',NULL,?,NULL)", [later(1)]);
    const [last] = await rows<{ id: number }>(pool, 'SELECT MAX(id) AS id FROM sends');
    return { refusals: [{ node: 'local', sendId: last.id }], expectedLastSendId: last.id, now: later(2) };
  };
  it('reviews only the exact old correlation hold and preserves node backoff, usage, expiry and refusal history', async () => {
    await frozen429();
    await sample('node-a', 0, 1, later(1), { outcome: 'refused', http: 429 });
    await refuseProvider(pool, config('node-a'), new TrafficFetchError(429, 'refused', later(10)), later(1));
    const [last] = await rows<{ id: number }>(pool, 'SELECT MAX(id) AS id FROM sends');
    const before = await rows(pool, 'SELECT node_id,phase,provider_retry_at,next_attempt_at FROM collector_backoff');
    const beforePolicy = await fetchPolicy(pool, config(), later(2));
    const args = { expectedLastSendId: last.id, expectedHoldAt: later(1).toISOString(), now: later(2) };
    expect((await reviewIndependentPacing(pool, base(), args)).applied).toBe(false);
    expect(await collectorGate(pool, config(), later(2))).not.toBeNull();
    await reviewIndependentPacing(pool, base(), { ...args, apply: true });
    expect(await collectorGate(pool, config(), later(2))).toBeNull();
    expect(await rows(pool, 'SELECT node_id,phase,provider_retry_at,next_attempt_at FROM collector_backoff')).toEqual(before);
    expect((await rows<{ n: number }>(pool, 'SELECT COUNT(*) AS n FROM sends'))[0].n).toBe(last.id);
    expect((await rateTrialStatus(pool, base()))?.expires_at).toEqual(later(48));
    expect((await fetchPolicy(pool, config(), later(2))).resumeAt).toBe(beforePolicy.resumeAt);
  });
  it('corrects an output freeze caused only by blocked time without resetting its samples or budget', async () => {
    await frozen429();
    await sample('node-a', 0, 1, later(1), { outcome: 'refused', http: 429 });
    await refuseProvider(pool, config('node-a'), new TrafficFetchError(429, 'refused', later(10)), later(1));
    await pool.query(
      `INSERT INTO collector_rate_nodes(trial_id,node_id,phase,stage,stage_started_at,stage_start_send_id,baseline_hourly,baseline_spacing,previous_useful_per_hour,reason,ended_at) VALUES ('rate-test','node-b','frozen',0,?,0,2,2000,2,'effective-output-declined',?)`,
      [at, later(2)],
    );
    await sample('node-b', 1, 6, later(0.5));
    await pool.query(
      "INSERT INTO collector_rate_events(trial_id,node_id,at,from_stage,to_stage,action,reason) VALUES ('rate-test','node-b',?,1,0,'freeze','effective-output-declined')",
      [later(2)],
    );
    const [last] = await rows<{ id: number }>(pool, 'SELECT MAX(id) AS id FROM sends');
    const result = await reviewIndependentPacing(pool, base(), {
      expectedLastSendId: last.id,
      expectedHoldAt: later(1).toISOString(),
      now: later(3),
      apply: true,
    });
    expect(result.corrections).toContainEqual({ node: 'node-b', pausedAt: later(1), restoreStage: 1 });
    expect((await collectorRatePolicy(pool, config('node-b'), later(3))).experiment).toMatchObject({
      phase: 'observing',
      stage: 1,
      remaining: 114,
      progress: { elapsedHours: 1, pausedHours: 2 },
    });
  });
  it('prepares one-stage reduction without releasing Retry-After, shared holds, history, usage or expiry', async () => {
    const review = await frozen429();
    const backoff = await backoffState(pool, config());
    const holds = await rows(pool, 'SELECT scope_id,reason,until_at,created_at,cleared_at FROM collector_holds');
    const expires = (await rateTrialStatus(pool, base()))?.expires_at;
    expect(await reduceRateAfter429(pool, base(), review)).toMatchObject({
      applied: false,
      reductions: [{ fromStage: 3, toStage: 2, hourly: 4, spacing: 1000, requests: 2 }],
    });
    expect((await collectorRatePolicy(pool, config(), later(2))).experiment).toHaveProperty('phase', 'frozen');
    await reduceRateAfter429(pool, base(), { ...review, apply: true });
    expect(await backoffState(pool, config())).toEqual(backoff);
    expect(await rows(pool, 'SELECT scope_id,reason,until_at,created_at,cleared_at FROM collector_holds')).toEqual(holds);
    expect((await rateTrialStatus(pool, base()))?.expires_at).toEqual(expires);
    expect(await fetchPolicy(pool, config(), later(2))).toMatchObject({
      reason: 'provider-cooldown',
      coolingDownUntil: later(10).toISOString(),
      hourly: { limit: 2 },
      rateExperiment: { phase: 'recovery-required', plannedStage: 2, promotionFrozen: true, requests: 2, tagRequests: true },
    });
    expect(Date.parse((await fetchPolicy(pool, config(), later(2))).resumeAt!)).toBeGreaterThanOrEqual(later(10).getTime());
    expect(await collectorGate(pool, config(), later(11))).toMatchObject({ reason: 'correlated-node-refusals-review', resumeAt: null });
    for (const time of [10, 10.25, 10.5]) await finishRecovery(pool, config(), later(time), true);
    expect(await collectorRatePolicy(pool, config(), later(11))).toMatchObject({
      hourlyBudget: 4,
      minIntervalSeconds: 1000,
      experiment: { phase: 'reduced', nextStage: null, requests: 2 },
    });
    expect(await collectorGate(pool, config(), later(11))).toMatchObject({ reason: 'correlated-node-refusals-review' });
    await sample('local', 2, 20, later(12));
    await advanceRateTrial(pool, base(), ['local', 'node-a'], later(20));
    expect(await collectorRatePolicy(pool, config(), later(20))).toMatchObject({
      hourlyBudget: 4,
      experiment: { phase: 'reduced', promotionFrozen: true, requests: 22 },
    });
    expect((await rows<{ n: number }>(pool, 'SELECT COUNT(*) AS n FROM sends'))[0].n).toBe(22);
  });
  it('falls back to baseline on any new refusal after an explicit reduction', async () => {
    const review = await frozen429();
    await reduceRateAfter429(pool, base(), { ...review, apply: true });
    for (const time of [10, 10.25, 10.5]) await finishRecovery(pool, config(), later(time), true);
    await sample('local', 2, 1, later(11), { outcome: 'refused', http: 429 });
    expect((await collectorRatePolicy(pool, config(), later(11))).hourlyBudget).toBe(2);
    await freezeRateNode(pool, config(), 'provider-refusal', later(11));
    expect((await collectorRatePolicy(pool, config(), later(11))).experiment).toMatchObject({
      phase: 'frozen',
      stage: 0,
      tagRequests: false,
    });
  });
  it('counts recovery/no-data against the original budget and cannot extend a reduced trial', async () => {
    const review = await frozen429();
    await pool.query("UPDATE collector_rate_nodes SET request_limit=3 WHERE node_id='local'");
    await reduceRateAfter429(pool, base(), { ...review, apply: true });
    await sample('local', 0, 1, later(3), { outcome: 'no-data' });
    expect(await collectorRatePolicy(pool, config(), later(3))).toMatchObject({
      hourlyBudget: 2,
      experiment: { requests: 3, remaining: 0, tagRequests: false },
    });
    await advanceRateTrial(pool, base(), ['local'], later(3));
    expect((await collectorRatePolicy(pool, config(), later(3))).experiment).toHaveProperty('reason', 'trial-request-budget');
    expect((await collectorRatePolicy(pool, config(), later(49))).hourlyBudget).toBe(2);
    expect((await rateTrialStatus(pool, base()))?.expires_at).toEqual(later(48));
  });
  it('rejects changed snapshots or an unconfirmed incident without changing a frozen node', async () => {
    const review = await frozen429();
    await expect(
      reduceRateAfter429(pool, base(), { ...review, expectedLastSendId: review.expectedLastSendId + 1, apply: true }),
    ).rejects.toThrow('snapshot changed');
    await expect(
      reduceRateAfter429(pool, base(), { ...review, refusals: [{ node: 'node-a', sendId: review.expectedLastSendId }], apply: true }),
    ).rejects.toThrow('confirmed trial HTTP429');
    expect((await collectorRatePolicy(pool, config(), later(2))).experiment).toHaveProperty('phase', 'frozen');
    expect(await rows(pool, "SELECT id FROM collector_rate_events WHERE action='reduce'")).toHaveLength(0);
  });
});
