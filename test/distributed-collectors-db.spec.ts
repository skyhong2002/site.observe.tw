import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimContributorJob } from '../src/contributor-jobs.ts';
import { createPool, migrate, type Pool, rows } from '../src/db.ts';
import { advanceCollectorMode, collectorGate, collectorPermit, distributedStatus, reserveDomain } from '../src/distributed-collectors.ts';
import { fetchPolicy } from '../src/fetch-policy.ts';
import { backoffState, finishRecovery, refuseProvider } from '../src/provider-backoff.ts';
import { runConfig, runOnce } from '../src/scheduler.ts';
import { TrafficFetchError } from '../src/similarweb.ts';

const url = process.env.TRAFFIC_TEST_DB_URL;
const at = new Date('2026-11-20T00:00:00Z');
const base = () =>
  runConfig({
    TRAFFIC_RUN_BUDGET: '1',
    TRAFFIC_WEEKLY_BUDGET: 'auto',
    TRAFFIC_ADAPTIVE_BACKOFF: '1',
    TRAFFIC_DISTRIBUTED_COLLECTORS: '1',
    TRAFFIC_HOURLY_BUDGET: '2',
    TRAFFIC_MIN_INTERVAL_SECONDS: '2000',
    TRAFFIC_RECOVERY_DAILY_BUDGET: '5',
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
    vi.stubEnv('TRAFFIC_COMMUNITY_ENABLED', '1');
    vi.stubEnv('TRAFFIC_CONTRIBUTOR_NODES', 'node-a,node-b');
    vi.stubEnv('TRAFFIC_CONTRIBUTOR_TRUST', 'node-a:10,node-b:10');
    vi.stubEnv('TRAFFIC_COLLECTOR_CANARY_NODES', 'local,node-a');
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
  it('preserves per-node rolling usage across fresh policy reads', async () => {
    await pool.query("INSERT INTO sends(domain,at,outcome,node_id) VALUES ('x.tw',?,'ok','node-a'),('y.tw',?,'error','node-a')", [at, at]);
    expect((await fetchPolicy(pool, config('node-a'), at)).hourly.remaining).toBe(0);
    expect((await fetchPolicy(pool, config('local'), at)).hourly.remaining).toBe(2);
  });
  it('holds all nodes on correlated refusals, without claiming their root cause', async () => {
    const request = (async () => new Response('', { status: 403 })) as typeof fetch;
    await runOnce(pool, { config: config('node-a'), request, now: () => at });
    await runOnce(pool, { config: config('local'), request, now: () => at });
    expect(await collectorGate(pool, config('local'), at)).toMatchObject({ reason: 'correlated-node-refusals-review', resumeAt: null });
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
  it('requires the new node protocol and a claimed job before granting a contributor start permit', async () => {
    vi.stubEnv('TRAFFIC_DISTRIBUTED_COLLECTORS', '1');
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
  it('blocks unscoped manual runners and leaves the third node staged until observation passes', async () => {
    const request = vi.fn();
    expect(await runOnce(pool, { config: base(), request })).toHaveProperty('skipped');
    expect(request).not.toHaveBeenCalled();
    const status = await distributedStatus(pool, base(), at);
    expect(status?.activeNodes).toEqual(['local', 'node-a']);
  });
});
