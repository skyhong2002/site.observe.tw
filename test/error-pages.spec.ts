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
