import { existsSync } from 'node:fs';
import Fastify from 'fastify';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { layout, siteCell, sortCell, table } from '../src/pages.ts';
import { STYLE, TABLES_SCRIPT } from '../src/style.ts';

it.skipIf(!existsSync(chromium.executablePath()))(
  'turns a table into a labelled, sortable list on phones without sideways scrolling, and leaves it a table on desktops',
  async () => {
    const server = Fastify();
    server.get('/style.css', async (_, reply) => reply.type('text/css').send(STYLE));
    server.get('/tables.js', async (_, reply) => reply.type('text/javascript').send(TABLES_SCRIPT));
    const rows = [
      ['a.tw', 30, 5],
      ['b.tw', 10, 9],
      ['c.tw', 20, null],
      ['d.tw', 40, 1],
      ['e.tw', 50, 1],
      ['f.tw', 60, 1],
    ] as const;
    server.get('/', async (_, reply) =>
      reply
        .type('text/html')
        .send(
          layout(
            '清單',
            { title: '清單' },
            table(
              '<th class="rank" aria-sort="ascending">#</th><th class="l">網站</th><th class="num">流量</th><th class="num">占比</th>',
              rows
                .map(
                  ([domain, visits, share], i) =>
                    `<tr><td class="rank">${i + 1}</td>${siteCell(domain, domain)}${sortCell('num', visits, String(visits))}<td class="num more">${share ?? ''}</td></tr>`,
                )
                .join(''),
              '',
              4,
              'sites',
            ),
          ),
        ),
    );
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.goto(origin);
      const list = page.locator('#sites tbody tr');
      await page.locator('.stack-sort select').waitFor();
      expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
      expect(await page.locator('#sites').evaluate((t) => t.scrollWidth <= t.parentElement!.clientWidth)).toBe(true);
      expect(await list.first().locator('td').nth(2).getAttribute('data-label')).toBe('流量');
      expect(await page.locator('.stack-sort option:checked').innerText()).toBe('名次：順序');
      await page.locator('.stack-sort select').selectOption({ label: '流量：低到高' });
      expect(await list.evaluateAll((all) => all.map((row) => row.querySelector('.site-name')!.textContent))).toEqual([
        'b.tw',
        'c.tw',
        'a.tw',
        'd.tw',
        'e.tw',
        'f.tw',
      ]);
      // Secondary values open per row; a row with nothing more to show has no button.
      const more = list.first().locator('.row-more');
      const share = list.first().locator('td.more');
      expect(await share.isVisible()).toBe(false);
      await more.click();
      expect(await more.getAttribute('aria-expanded')).toBe('true');
      expect(await share.isVisible()).toBe(true);
      expect(await page.locator('.row-more').count()).toBe(5);
      await page.setViewportSize({ width: 1280, height: 800 });
      expect(await page.locator('#sites thead').isVisible()).toBe(true);
      expect(await page.locator('.stack-sort').isVisible()).toBe(false);
      expect(await page.locator('.row-more').first().isVisible()).toBe(false);
      expect(await page.locator('#sites th[aria-sort=ascending]').innerText()).toContain('流量');
    } finally {
      await browser.close();
      await server.close();
    }
  },
  15_000,
);
