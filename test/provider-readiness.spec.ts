import { expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import type { Pool } from '../src/db.ts';
import { runConfig } from '../src/scheduler.ts';

it('keeps liveness independent as Similarweb refusals stall and then stop blocking readiness', async () => {
  const refused = { ok: 0, panel: 0, note: 'Similarweb HTTP 403' };
  const recent = [refused, refused];
  const query = vi.fn(async (sql: string) => {
    if (sql === 'SELECT 1') return [[{ '1': 1 }]];
    if (sql.includes('MAX(started_at)')) return [[{ at: new Date() }]];
    if (sql.includes('FROM runs')) return [recent];
    throw Error('unexpected readiness query');
  });
  const app = buildApp({ query } as unknown as Pool, {
    config: runConfig({ SITE_RUN_BUDGET: '1' }),
    login: null,
    logger: false,
    tokens: new Map(),
  });
  try {
    expect((await app.inject('/readyz')).statusCode).toBe(200);
    recent.unshift(refused);
    const stalled = await app.inject({ url: '/readyz', headers: { accept: 'text/html' } });
    expect(stalled.statusCode).toBe(503);
    expect(stalled.headers['cache-control']).toBe('no-store');
    expect(stalled.json()).toEqual({ status: 'not_ready', problems: ['last 3 Similarweb runs got no answer (Similarweb HTTP 403)'] });

    query.mockClear();
    const live = await app.inject('/healthz');
    expect(live.statusCode).toBe(200);
    expect(live.json().ok).toBe(true);
    expect(query).not.toHaveBeenCalled();

    recent[0] = { ok: 1, panel: 0, note: '' };
    const recovered = await app.inject('/readyz');
    expect(recovered.statusCode).toBe(200);
    expect(recovered.headers['cache-control']).toBe('no-store');
    expect(recovered.json()).toEqual({ status: 'ready' });
  } finally {
    await app.close();
  }
});
