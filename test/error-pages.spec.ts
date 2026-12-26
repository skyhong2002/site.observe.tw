import { load } from 'cheerio';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import type { Pool } from '../src/db.ts';

const browser = { accept: 'text/html,application/xhtml+xml' };

it('answers refusals with a page in a browser and with the same JSON to programs', async () => {
  const app = buildApp({} as Pool, { login: null, logger: false });
  try {
    for (const [url, code, title] of [
      ['/nope', 404, '找不到這個頁面'],
      ['/status/collection/?month=2026', 400, '這個要求沒辦法處理'],
    ] as const) {
      const page = await app.inject({ url, headers: browser });
      expect(page.statusCode).toBe(code);
      expect(page.headers['content-type']).toContain('text/html');
      const $ = load(page.body);
      expect($('h1').text()).toBe(title);
      expect($('.gate-actions a').first().attr('href')).toBe('/');
      expect(page.body).not.toContain('<!--who-->');
      const program = await app.inject({ url, headers: { accept: 'application/json' } });
      expect(program.statusCode).toBe(code);
      expect(program.json()).toHaveProperty('error');
    }
    // API addresses stay JSON whoever asks.
    const api = await app.inject({ url: '/api/v1/collection?month=2026', headers: browser });
    expect(api.statusCode).toBe(400);
    expect(api.json()).toEqual({ error: 'invalid month' });
  } finally {
    await app.close();
  }
});

it('still explains itself to a signed-in reader and to a health check when the database is down', async () => {
  let lookups = 0;
  const down = async () => {
    if (lookups-- > 0) return [[]];
    throw Error('db down');
  };
  const app = buildApp({ query: down, execute: down, getConnection: down } as unknown as Pool, {
    login: { clientId: 'id', clientSecret: 'test', origin: 'https://site.observe.tw', admins: new Set<string>() },
    logger: false,
  });
  try {
    const page = await app.inject({ url: '/table/', headers: { ...browser, cookie: 'site_session=reader' } });
    expect(page.statusCode).toBe(500);
    expect(load(page.body)('h1')).toHaveLength(1);
    expect(page.body).not.toContain('db down');
    expect(page.body).not.toContain('<!--who-->');
    // The database may go away after the request began: signed in at first, unknown when the page is dressed.
    lookups = 1;
    const lost = await app.inject({ url: '/nope', headers: { ...browser, cookie: 'site_session=reader' } });
    expect(lost.statusCode).toBe(404);
    expect(load(lost.body)('h1').text()).toBe('找不到這個頁面');
    expect(lost.body).not.toContain('db down');
    const ready = await app.inject({ url: '/readyz', headers: browser });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toHaveProperty('problems');
  } finally {
    await app.close();
  }
});
