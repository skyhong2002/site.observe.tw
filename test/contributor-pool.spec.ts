import { afterEach, expect, it, vi } from 'vitest';
import { claimContributorJob } from '../src/contributor-jobs.ts';
import type { Pool } from '../src/db.ts';

afterEach(() => vi.unstubAllEnvs());

it.each([false, true])('completes concurrent claims with a full connection pool (shared hold: %s)', async (held) => {
  vi.stubEnv('TRAFFIC_COMMUNITY_ENABLED', '1');
  vi.stubEnv('TRAFFIC_DISTRIBUTED_COLLECTORS', '1');
  vi.stubEnv('TRAFFIC_CONTRIBUTOR_NODES', 'node-a');
  vi.stubEnv('TRAFFIC_CONTRIBUTOR_TRUST', 'node-a:10');
  const now = new Date('2026-11-21T09:00:00Z');
  const capacity = 4;
  let leased = 0;
  const jobQueries = vi.fn();
  const query = async (sql: string) => {
    if (sql.includes('FROM collector_control'))
      return [[{ mode: 'distributed', promoted_at: now, continuous_at: now, expires_at: now }], []];
    if (sql.includes('FROM collector_groups')) return [[], []];
    if (sql.includes('FROM collector_holds')) return [held ? [{ reason: 'shared-refusal', until_at: null }] : [], []];
    if (sql.includes('FROM contributor_jobs')) {
      jobQueries();
      return [[], []];
    }
    if (sql.startsWith('INSERT INTO contributor_nodes')) return [{ affectedRows: 1 }, []];
    throw Error(`Unexpected test SQL: ${sql}`);
  };
  const outsideQuery = vi.fn(async (sql: string) => {
    if (leased === capacity) throw Error('All pool connections are held by claim transactions');
    return query(sql);
  });
  const connections: Array<{ commit: ReturnType<typeof vi.fn>; rollback: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }> =
    [];
  const pool = {
    query: outsideQuery,
    getConnection: async () => {
      if (leased === capacity) throw Error('Pool exhausted');
      leased++;
      const conn = {
        query,
        beginTransaction: vi.fn(async () => undefined),
        commit: vi.fn(async () => undefined),
        rollback: vi.fn(async () => undefined),
        release: vi.fn(() => {
          leased--;
        }),
      };
      connections.push(conn);
      return conn;
    },
  } as unknown as Pool;

  expect(await Promise.all(Array.from({ length: capacity }, () => claimContributorJob(pool, 'node-a', 'test-v1', now, 2)))).toEqual([
    null,
    null,
    null,
    null,
  ]);
  expect(outsideQuery).not.toHaveBeenCalled();
  expect(jobQueries).toHaveBeenCalledTimes(held ? 0 : capacity);
  expect(leased).toBe(0);
  for (const conn of connections) {
    expect(conn.commit).toHaveBeenCalledOnce();
    expect(conn.rollback).not.toHaveBeenCalled();
    expect(conn.release).toHaveBeenCalledOnce();
  }
});
