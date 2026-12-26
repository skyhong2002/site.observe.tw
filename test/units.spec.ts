import { existsSync } from 'node:fs';
import Fastify from 'fastify';
import { type Browser, chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { layout, lineChart, siteCell, sortCell, table, taiwanVisitsCell, vol, volText } from '../src/pages.ts';
import { STYLE, TABLES_SCRIPT } from '../src/style.ts';
import { unitLine } from '../src/units.ts';

const page = () =>
  layout(
    '單位',
    { title: '單位' },
    `${unitLine(true)}${table(
      '<th class="l">網站</th><th class="num">台灣造訪</th><th class="num">全站造訪</th>',
      [
        ['a.tw', 47.21, false],
        ['b.tw', 0.8604, true],
        ['c.tw', 1300, false],
        ['d.tw', 0.000437, false],
      ]
        .map(
          ([domain, visits, estimated]) =>
            `<tr>${siteCell(String(domain), String(domain))}${taiwanVisitsCell({
              taiwanVisits: Number(visits),
              taiwanShareUsed: 0.5,
              taiwanBasis: estimated ? 'history' : 'measured',
              taiwanCapped: false,
            })}${sortCell('num', Number(visits), vol(Number(visits)))}</tr>`,
        )
        .join(''),
      '',
      3,
      'units',
    )}<div class="cloud"><a title="5k：1 個網站，累計 45.00m">5k</a></div><p class="figure-text">上月 45.00m，見 v1.5m-beta</p>${lineChart(
      [
        { month: '202610', value: 40 },
        { month: '202611', value: 53 },
      ],
      { label: '造訪', fmt: volText },
    )}`,
  );

it.skipIf(!existsSync(chromium.executablePath()))(
  'reads figures in 萬 and 億 on request, remembers it, and explains an estimate by click and keyboard',
  async () => {
    const server = Fastify();
    server.get('/style.css', async (_, reply) => reply.type('text/css').send(STYLE));
    server.get('/tables.js', async (_, reply) => reply.type('text/javascript').send(TABLES_SCRIPT));
    server.get('/', async (_, reply) => reply.type('text/html').send(page()));
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch({ headless: true });
      const tab = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      tab.setDefaultTimeout(3000);
      const errors: string[] = [];
      tab.on('pageerror', (error) => errors.push(error.message));
      await tab.goto(origin);
      const figures = () => tab.locator('#units td:nth-child(3)').evaluateAll((cells) => cells.map((cell) => cell.textContent));
      const names = () => tab.locator('#units .site-name').evaluateAll((links) => links.map((link) => link.textContent));
      const english = ['47.21m', '860.4k', '1300m', '437'];
      expect(await figures()).toEqual(english);
      await tab.getByRole('button', { name: '切換單位' }).click();
      const chinese = ['4,721萬', '86.04萬', '13億', '437'];
      expect(await figures()).toEqual(chinese);
      expect(await tab.locator('.figure-text').innerText()).toBe('上月 4,500 萬，見 v1.5m-beta');
      expect(await tab.locator('.chart-wide .tick').allTextContents()).toContain('6,000 萬');
      expect(await tab.locator('.cloud a').getAttribute('title')).toBe('5k：1 個網站，累計 4,500 萬');
      // Sorting keeps working on the stored values.
      await tab.locator('#units').getByRole('button', { name: '全站造訪' }).click();
      expect(await names()).toEqual(['c.tw', 'a.tw', 'b.tw', 'd.tw']);
      await tab.reload();
      expect(await figures()).toEqual(chinese);
      // Figures drawn later follow the reader's choice too, and only they are read again: the full table has thousands.
      await tab.evaluate(
        'window.searched = []; const all = Element.prototype.querySelectorAll; Element.prototype.querySelectorAll = function (s) { window.searched.push(this.tagName); return all.call(this, s); }',
      );
      await tab.evaluate(
        "document.querySelector('#units tbody').insertAdjacentHTML('beforeend', '<tr><td></td><td></td><td>2.5<span class=\"unit\">m</span></td></tr>')",
      );
      await tab.waitForFunction("document.querySelector('#units tbody tr:last-child').textContent === '250萬'");
      expect(await tab.evaluate('[...new Set(window.searched)]')).toEqual(['TR']);
      await tab.getByRole('button', { name: '切換單位' }).click();
      expect((await figures()).slice(0, 4)).toEqual(english);
      expect(await tab.locator('.figure-text').innerText()).toBe('上月 45.00m，見 v1.5m-beta');

      expect(await tab.locator('.cloud a').getAttribute('title')).toBe('5k：1 個網站，累計 45.00m');
      const why = tab.locator('.why');
      const estimate = tab.locator('button.estimate');
      expect(await estimate.count()).toBe(1);
      await estimate.focus();
      await tab.keyboard.press('Enter');
      expect(await why.innerText()).toContain('沿用這個網站較早月份的台灣占比');
      expect(await estimate.getAttribute('aria-expanded')).toBe('true');
      await tab.keyboard.press('Escape');
      expect(await why.isVisible()).toBe(false);
      await estimate.click();
      expect(await why.isVisible()).toBe(true);
      await tab.locator('h1').click();
      expect(await why.isVisible()).toBe(false);
      // In a phone's list the figure keeps one line and its neighbours' left edge, at the narrowest width too.
      for (const width of [390, 320]) {
        await tab.setViewportSize({ width, height: 844 });
        const lines = await estimate.evaluate((button) => {
          const range = button.ownerDocument.createRange();
          range.selectNodeContents(button);
          const boxes = [...range.getClientRects()].filter((box) => box.width > 1);
          const figure = button.closest('tr')!.cells[2].getBoundingClientRect();
          const own = button.closest('td')!.getBoundingClientRect();
          return {
            spread: Math.max(...boxes.map((b) => b.bottom)) - Math.min(...boxes.map((b) => b.bottom)),
            inset: boxes[0].left - own.left,
            right: boxes.at(-1)!.right <= figure.left,
          };
        });
        expect(lines.spread).toBeLessThan(8);
        expect(lines.inset).toBeLessThan(2);
        expect(lines.right).toBe(true);
      }
      expect(errors).toEqual([]);
    } finally {
      await browser?.close();
      await server.close();
    }
  },
  15_000,
);
