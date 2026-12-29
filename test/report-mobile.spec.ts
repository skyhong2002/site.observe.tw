import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import type { Pool } from '../src/db.ts';

it.skipIf(!existsSync(chromium.executablePath()))(
  'fits the first three ranking rows at 390px, preserves explicit months, and reopens desktop filters',
  async () => {
    const app = buildApp({} as Pool, { login: null, logger: false });
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(3000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const cov = (month: string, complete: number) => ({
      month,
      scope: 'tracked',
      tracked: 5,
      withVisits: 5,
      complete,
      lastUpdatedAt: '2026-11-01T00:00:00.000Z',
    });
    const data = {
      generatedAt: '2026-11-17T00:00:00Z',
      months: ['202609', '202610'],
      coverage: { 202609: cov('202609', 5), 202610: cov('202610', 1) },
      coverageThreshold: 0.8,
      fields: [],
      topics: ['新聞', '科技', '非台灣'],
      filterTopics: [
        { topic: '新聞', sites: 4 },
        { topic: '非台灣', sites: 1 },
        { topic: '科技', sites: 2 },
        ...['影音', '職場', '地方新聞', '教育', '投資與理財'].map((topic) => ({ topic, sites: 1 })),
      ],
      sources: [{ source: 'manual', domains: 5 }],
      radar: {},
      crux: {},
      sites: Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => [
          `site${i}.tw`,
          {
            name: `測試網站 ${i}`,
            group: null,
            topics: i === 4 ? ['非台灣', '科技'] : i === 0 ? ['新聞', '科技'] : ['新聞'],
            topicsByMonth: i === 0 ? { 202609: ['新聞', '科技', '影音', '舊分類'] } : undefined,
            src: ['sheet'],
            m: { 202609: [10 - i, 1, 0, 1, 0, 1, 0, null, 0], 202610: [10 - i, 1, 0, 1, 3, 1, 0, null, 0] },
          },
        ]),
      ),
    };
    await page.route('**/api/v1/history**', (route) => route.fulfill({ json: data }));
    await page.route('**/icon/**', (route) => route.fulfill({ status: 404, body: '' }));
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      await page.goto(address);
      await page.waitForSelector('.ranking-table tbody tr:nth-child(3)');
      expect(errors).toEqual([]);
      expect(await page.locator('main').innerText()).not.toMatch(/切換單位|點數字看原因|單位：/);
      expect(await page.locator('#to').inputValue()).toBe('202609');
      expect(await page.locator('#coverage-summary').innerText()).toBe('欄位完整 100%');
      expect(await page.locator('.change-compare').count()).toBe(0);
      expect(await page.locator('.mobile-filter-drawer').evaluate((el: unknown) => (el as { open: boolean }).open)).toBe(false);
      const third = await page.locator('.ranking-table tbody tr:nth-child(3)').boundingBox();
      expect(third!.y + third!.height).toBeLessThanOrEqual(844);
      const bounds = await page.locator('.ranking-table').boundingBox();
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
      expect(await page.locator('#show-all-sites').count()).toBe(0);
      await page.locator('.mobile-filter-drawer summary').click();
      await page.locator('[data-pick-topic=""]').click();
      await page.waitForFunction("document.querySelectorAll('.ranking-table tbody tr').length === 5");
      expect(await page.locator('#tag-action').count()).toBe(0);
      const tag = page.locator('[data-pick-topic="新聞"]');
      const tech = page.locator('[data-pick-topic="科技"]');
      const waitForFilter = async (topic: string, label: string, count: number) => {
        await page.waitForFunction(
          `document.querySelector('[data-pick-topic="${topic}"]')?.getAttribute('aria-label') === '${topic}：${label}' && document.querySelectorAll('.ranking-table tbody tr').length === ${count}`,
        );
      };
      // Keyboard and pointer activation cycle through inclusion, exclusion, and neutral.
      await tag.focus();
      await page.keyboard.press('Enter');
      await waitForFilter('新聞', '已包含', 4);
      await tech.click();
      await waitForFilter('科技', '已包含', 5);
      const csv = new URL((await page.locator('#csv').getAttribute('href'))!, address);
      expect(csv.searchParams.get('topicMode')).toBe('or');
      expect(csv.searchParams.get('topic')?.split(',')).toEqual(['新聞', '科技']);
      const mode = page.getByRole('group', { name: '標籤比對方式' });
      const and = mode.getByRole('radio', { name: /^同時/ });
      const or = mode.getByRole('radio', { name: /^任一/ });
      expect(await or.isChecked()).toBe(true);
      const filtered = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname === '/api/v1/history' && url.searchParams.get('topicMode') === 'and';
      });
      await mode.getByText('同時', { exact: true }).click();
      await filtered;
      await waitForFilter('科技', '已包含', 1);
      expect(await page.locator('.ranking-table tbody tr').getAttribute('data-site')).toBe('site0.tw');
      const andCsv = new URL((await page.locator('#csv').getAttribute('href'))!, address);
      expect(andCsv.searchParams.get('topicMode')).toBe('and');
      expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('topicMode')).toBe('and');
      await page.reload();
      await waitForFilter('科技', '已包含', 1);
      await page.locator('.mobile-filter-drawer summary').click();
      expect(await and.isChecked()).toBe(true);
      await and.focus();
      await page.keyboard.press('ArrowRight');
      expect(await or.isChecked()).toBe(true);
      await waitForFilter('科技', '已包含', 5);
      await tag.click();
      await waitForFilter('新聞', '已排除', 1);
      const chipOrder = () =>
        page
          .locator('#topic-strip [data-pick-topic]')
          .evaluateAll((chips) => chips.map((chip) => chip.getAttribute('data-pick-topic')).filter(Boolean));
      const fixedControls = () =>
        page.locator('#topic-strip').evaluate((strip) => [...strip.children].slice(0, 2).map((child) => child.id));
      expect(await fixedControls()).toEqual(['all-topics', 'topic-mode']);
      expect((await chipOrder()).slice(0, 3)).toEqual(['科技', '新聞', '非台灣']);
      await page.getByRole('button', { name: '更多', exact: true }).click();
      expect(await fixedControls()).toEqual(['all-topics', 'topic-mode']);
      expect((await chipOrder()).slice(0, 3)).toEqual(['新聞', '科技', '非台灣']);
      expect(await page.locator('#topic-strip .chip-filter[hidden]').count()).toBe(0);
      await page.getByRole('button', { name: '收合', exact: true }).click();
      expect((await chipOrder()).slice(0, 3)).toEqual(['科技', '新聞', '非台灣']);
      for (const width of [375, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await page.waitForFunction("document.querySelector('#topic-strip').getBoundingClientRect().height <= 33");
      }
      // A chosen tag says what it does and has its own way out, without stepping through the states.
      expect(await tag.innerText()).toContain('不含 新聞');
      expect(await tech.innerText()).toContain('只看 科技');
      expect(await mode.isVisible()).toBe(false);
      await page.getByRole('button', { name: '取消不含 新聞' }).click();
      await waitForFilter('新聞', '未選取', 2);
      expect(await tag.getAttribute('aria-pressed')).toBe('false');
      await tech.click();
      await waitForFilter('科技', '已排除', 3);
      await tech.click();
      await waitForFilter('科技', '未選取', 5);
      expect(await tech.getAttribute('aria-pressed')).toBe('false');
      await page.goto(`${address}/?month=202610`);
      await page.waitForSelector('.ranking-table tbody tr');
      expect(await page.locator('#to').inputValue()).toBe('202610');
      expect(await page.locator('#chips .chip-note').count()).toBe(0);
      expect(await page.locator('#result-count').innerText()).toContain('已收錄 4 個網站');
      expect(await page.locator('#result-count').innerText()).not.toContain('全部網站');
      expect(await page.locator('#result-count').innerText()).not.toContain('對比');
      expect(await page.locator('.change-compare').innerText()).toBe('對比 2026/09');
      const order = page.getByRole('combobox', { name: '排序' });
      expect(await order.inputValue()).toBe('rank:1');
      const comparisonFits = () =>
        page.locator('th.change-cell').evaluate((header) => {
          const date = header.querySelector('.change-compare')!.getBoundingClientRect();
          const title = header.querySelector('button')!.getBoundingClientRect();
          return (
            date.left > title.right &&
            date.top >= title.top &&
            date.bottom <= title.bottom &&
            date.right <= header.getBoundingClientRect().right
          );
        });
      for (const width of [320, 360, 390]) {
        await page.setViewportSize({ width, height: 844 });
        expect(await comparisonFits()).toBe(true);
        await order.selectOption('change:-1');
        expect(await page.locator('th.change-cell .arrow.active').isVisible()).toBe(true);
        expect(await comparisonFits()).toBe(true);
        await order.selectOption('rank:1');
      }
      expect(
        await page
          .locator('#topic-chips')
          .evaluate((chips) =>
            ['#more-columns', '#result-count', '#coverage-note'].every((id) =>
              Boolean(chips.ownerDocument.querySelector(id)!.compareDocumentPosition(chips) & chips.DOCUMENT_POSITION_FOLLOWING),
            ),
          ),
      ).toBe(true);
      // Every column on a phone is a named figure under its site, never a table wider than the screen.
      const allColumns = page.getByRole('checkbox', { name: '全部欄位' });
      const table = page.locator('.ranking-table');
      const row = table.locator('tbody tr').first();
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await allColumns.check();
        expect(await table.evaluate((el) => el.parentElement!.scrollWidth <= el.parentElement!.clientWidth)).toBe(true);
        expect(await row.locator('td').evaluateAll((cells) => cells.every((cell) => cell.getClientRects().length > 0))).toBe(true);
        expect(await row.locator('td').nth(5).getAttribute('data-name')).toBe('全站造訪');
        await allColumns.uncheck();
      }
      expect(await page.locator('.table-scroll-hint').count()).toBe(0);
      // The order is chosen from a list; a column out of sight takes the change's place, and the address keeps the choice.
      const shown = () =>
        table.locator('thead th').evaluateAll((heads) => heads.filter((th) => th.getClientRects().length).map((th) => th.className));
      expect((await shown()).at(-1)).toContain('change-cell');
      await order.selectOption('visits:-1');
      expect(await order.inputValue()).toBe('visits:-1');
      expect((await shown()).at(-1)).toContain('sorted');
      expect(await table.locator('th.sorted').innerText()).toContain('全站造訪');
      expect(await table.locator('th.sorted').getAttribute('aria-sort')).toBe('descending');
      expect(page.url()).toContain('sort=visits');
      // Each choice of tags keeps its own order, and the list says the one in use.
      await page.locator('.mobile-filter-drawer summary').click();
      await tag.click();
      await waitForFilter('新聞', '已包含', 4);
      expect(await order.inputValue()).toBe('rank:1');
      await order.selectOption('name:1');
      expect(await order.inputValue()).toBe('name:1');
      expect(page.url()).toContain('sort=name');
      // A small control's wider touch area never reaches the one beside or above it, however the line breaks.
      for (const width of [320, 360, 390]) {
        await page.setViewportSize({ width, height: 844 });
        expect(
          await page.locator('#reset').evaluate((button) => {
            const box = button.getBoundingClientRect();
            return [0.1, 0.5, 0.9].every((x) =>
              [1, box.height / 2, box.height - 1].every((y) => {
                const hit = button.ownerDocument.elementFromPoint(box.left + box.width * x, box.top + y);
                return hit === button;
              }),
            );
          }),
        ).toBe(true);
      }
      await tag.click();
      await tag.click();
      await waitForFilter('新聞', '未選取', 4);
      expect(await order.inputValue()).toBe('visits:-1');
      await page.locator('.mobile-filter-drawer summary').click();
      await order.selectOption('rank:1');
      expect((await shown()).at(-1)).toContain('change-cell');
      // The list comes first on a phone, in rows no taller than a thumb needs.
      expect(
        await page
          .locator('#sections')
          .evaluate((list) =>
            Boolean(list.compareDocumentPosition(list.ownerDocument.querySelector('#traffic-totals')!) & list.DOCUMENT_POSITION_FOLLOWING),
          ),
      ).toBe(true);
      expect(await page.locator('#highlights, .ranking-table .site-lines .tag, main #total-notes, .page-head .method-link').count()).toBe(
        0,
      );
      expect(await page.locator('#method #total-notes').textContent()).toContain('台灣造訪排名');
      expect((await row.boundingBox())!.height).toBeLessThanOrEqual(47);
      expect(await order.evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el).fontSize)).toBe('16px');
      // An open search has the header to itself, at a size an iPhone does not zoom to; every header control is 44px.
      const header = page.locator('header.site');
      const sizes = await header.locator('button, .login-link').evaluateAll((all) =>
        all
          .map((el) => el.getBoundingClientRect())
          .filter((box) => box.width)
          .map((box) => Math.min(box.width, box.height)),
      );
      expect(Math.min(...sizes)).toBeGreaterThanOrEqual(44);
      await page.getByRole('button', { name: '搜尋網站', exact: true }).click();
      const input = header.locator('input[name=q]');
      expect((await input.boundingBox())!.width).toBeGreaterThan(240);
      expect(await input.evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el).fontSize)).toBe('16px');
      expect(await header.locator('[data-site-menu]').isVisible()).toBe(false);
      await page.keyboard.press('Escape');
      expect(await header.locator('[data-site-menu]').isVisible()).toBe(true);
      const summary = page.locator('#coverage-summary');
      expect(await summary.innerText()).toBe('收集中 · 欄位完整 20%');
      expect((await summary.boundingBox())!.y).toBeLessThan(844);
      expect(await page.locator('#to option:checked').innerText()).toBe('2026/10 *');
      expect(await page.locator('#to option:checked').getAttribute('aria-label')).toContain('欄位完整率低於一半');
      expect(await page.locator('#to option[value="202609"]').innerText()).toBe('2026/09');
      expect(await page.locator('#coverage-detail').isVisible()).toBe(false);
      await page.locator('#coverage-summary').focus();
      await page.keyboard.press('Enter');
      expect(await page.locator('#coverage-detail').isVisible()).toBe(true);
      expect(await page.locator('#coverage-detail').innerText()).toContain('5 / 5');
      expect(await page.locator('#coverage-detail').innerText()).toContain('欄位完整 1 個（20.0%）');
      expect(await page.locator('#coverage-detail').innerText()).toContain('未收錄不代表零流量');
      expect(await page.locator('#coverage-detail a').getAttribute('href')).toBe('/status/collection/?month=202610');
      await page.locator('#coverage-summary').click();
      expect(await page.locator('#coverage-detail').isVisible()).toBe(false);
      expect(await page.locator('#generated').innerText()).not.toContain('2026/11/17');
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.waitForFunction("document.querySelector('.mobile-filter-drawer').open");
      expect(await page.locator('.mobile-filter-drawer').evaluate((el: unknown) => (el as { open: boolean }).open)).toBe(true);
      await page.setViewportSize({ width: 320, height: 844 });
      const topic = '新聞,科技,影音,職場,地方新聞,投資與理財';
      await page.goto(`${address}/#${new URLSearchParams({ topic })}`);
      await page.waitForFunction("!document.querySelector('.mobile-filter-drawer').open");
      await page.locator('.mobile-filter-drawer summary').click();
      const selected = page.locator('#topic-strip button[aria-pressed="true"]');
      await selected.nth(6).waitFor();
      expect(await selected.count()).toBe(7);
      expect(await selected.evaluateAll((chips) => chips.every((chip) => chip.getClientRects().length > 0))).toBe(true);
      const selectionLines = await selected.evaluateAll((chips) => new Set(chips.map((chip) => chip.getBoundingClientRect().top)).size);
      expect(selectionLines).toBeGreaterThan(1);
      const lastSelectedBottom = await selected.evaluateAll((chips) =>
        Math.max(...chips.map((chip) => chip.getBoundingClientRect().bottom)),
      );
      expect(await page.locator('#topic-strip').evaluate((strip) => strip.getBoundingClientRect().bottom)).toBeLessThanOrEqual(
        lastSelectedBottom,
      );
      // The first ranking failing leaves nothing "below" to speak of: say it could not load, and load it on request.
      let requests = 0;
      await page.route('**/api/v1/history**', (route) =>
        ++requests === 2 ? route.fulfill({ status: 503, body: '' }) : route.fulfill({ json: data }),
      );
      await page.goto('about:blank');
      await page.goto(address);
      await page.locator('#retry').waitFor();
      expect(await page.locator('#sections').innerText()).toContain('暫時無法取得流量資料');
      expect(await page.locator('.report-main').innerText()).not.toContain('下方仍是上一次的結果');
      await page.locator('#retry').click();
      await page.waitForSelector('.ranking-table tbody tr:nth-child(3)');
      // The published figure can differ from the product of the rounded inputs.
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.route('**/api/v1/history**', (route) =>
        route.fulfill({ json: { ...data, listed: { 'site0.tw': { rank: 1, taiwanVisits: 9.8, prevTaiwanVisits: 11 } } } }),
      );
      await page.goto(address + '/#to=202610&from=202609');
      expect(await page.locator('main').innerText()).not.toMatch(/切換單位|點數字看原因|單位：/);
      const published = page.locator('.ranking-table tbody tr').first();
      await published.waitFor();
      expect(await page.locator('#highlights, main #total-notes, .name-cell .tag').count()).toBe(0);
      await page.locator('#method > summary').click();
      expect(await page.locator('#total-notes').isVisible()).toBe(true);
      await published.locator('.spark').hover({ position: { x: 61, y: 12 } });
      expect(await published.locator('.traffic-cell').first().textContent()).toBe('9.8m');
      expect(await page.locator('#tip').innerText()).toContain('台灣造訪 9.8m');
      await published.locator('.spark').hover({ position: { x: 3, y: 12 } });
      expect(await page.locator('#tip').innerText()).toContain('台灣造訪 11m');
      expect(await published.locator('.change-cell .delta').textContent()).toBe('▼11%');
      await page.locator('#total-range').selectOption('custom');
      await page.locator('#total-custom').fill('1');
      await page.locator('#total-custom').press('Enter');
      expect(await page.locator('#total-figures tbody tr').count()).toBe(4);
      expect(await page.locator('#total-figures strong').nth(2).textContent()).toBe('9.800m');
      expect(await page.locator('#total-figures .delta').nth(2).textContent()).toBe('▼11%');
      expect(page.url()).toContain('range=1');
      expect(await page.locator('#total-custom').getAttribute('max')).toBe('30');
      await page.reload();
      await page.waitForSelector('#total-custom');
      expect(await page.locator('#total-custom').inputValue()).toBe('1');
      await page.goto(address + '/#to=202609&topic=舊分類');
      const visibleTags = page.locator('.ranking-table tr[data-site="site0.tw"] .tags .tag:visible');
      await visibleTags.first().waitFor();
      expect(await visibleTags.allTextContents()).toEqual(['舊分類', '新聞', '科技', '影音']);
      // An unrestricted list keeps growing, so its controls must stay above it.
      const admin = (await app.inject('/')).body.replace('const limitedTraffic = true;', 'const limitedTraffic = false;');
      await page.route(address + '/', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: admin }));
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto('about:blank');
      await page.goto(address);
      await page.locator('#traffic-totals').waitFor();
      expect(await page.locator('#total-range option[value="all"]').count()).toBe(1);
      expect(await page.locator('#traffic-totals + #sections').count()).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await app.close();
    }
  },
  25000,
);

it.skipIf(!existsSync(chromium.executablePath()))(
  'keeps ranking headings directly below the navigation during rapid scroll and horizontal overflow',
  async () => {
    const app = buildApp({} as Pool, { login: null, logger: false });
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 650 } });
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const sites = Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [
          `site${i}.tw`,
          {
            name: '測試網站 ' + i,
            group: null,
            topics: ['新聞'],
            src: ['sheet'],
            m: { 202609: [10, 1, 0, 1, 0], 202610: [30 - i, 1, i / 100, 1, 0] },
          },
        ]),
      );
      await page.route('**/api/v1/history**', (route) =>
        route.fulfill({
          json: {
            generatedAt: '2026-11-17T00:00:00Z',
            months: ['202609', '202610'],
            fields: [],
            topics: ['新聞'],
            sources: [],
            coverage: {},
            radar: {},
            crux: {},
            sites,
          },
        }),
      );
      await page.route('**/icon/**', (route) => route.abort());
      await page.goto(address + '/#to=202610&from=202609');
      const table = page.locator('.ranking-table');
      await table.locator('tbody tr').last().waitFor({ state: 'attached', timeout: 4000 });
      for (const width of [1440, 820, 390, 1280]) {
        await page.setViewportSize({ width, height: 650 });
        await page.evaluate('document.fonts.ready');
        await page.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
        // Sample synchronously, before a scroll event or rAF can reposition a header.
        const gaps = await table.evaluate((table) => {
          const doc = table.ownerDocument,
            win = doc.defaultView!;
          const nav = doc.querySelector('header.site')!;
          return [240, 740, 410, 620].map((offset) => {
            win.scrollBy(0, table.getBoundingClientRect().top + offset);
            const top = nav.getBoundingClientRect().bottom;
            const th = doc.elementFromPoint(win.innerWidth / 2, top + 6)?.closest('th');
            return th ? Math.abs(th.getBoundingClientRect().top - top) : -1;
          });
        });
        expect(gaps).toEqual([0, 0, 0, 0]);
        if (width === 820) {
          // A scroll event from the last mirrored position must not undo the next gesture.
          const positions = await table.evaluate(async (t) => {
            const body = t.parentElement!,
              header = body.parentElement!.querySelector('.ranking-rail')!;
            const frame = () => new Promise<void>((resolve) => t.ownerDocument.defaultView!.requestAnimationFrame(() => resolve()));
            for (const source of [body, header]) {
              for (const left of [20, 40, 60, 80, 0]) {
                source.scrollLeft = left;
                await frame();
                if (body.scrollLeft !== left || header.scrollLeft !== left) return false;
              }
            }
            return true;
          });
          expect(positions).toBe(true);
          await table.evaluate((t) => {
            t.parentElement!.scrollLeft = t.parentElement!.scrollWidth;
          });
          await page.waitForFunction(`document.querySelector('.ranking-section .scroll').dataset.scrollX==='end'`);
          const alignment = await table.evaluate((t) => {
            const doc = t.ownerDocument,
              top = doc.querySelector('header.site')!.getBoundingClientRect().bottom;
            const row = t.querySelector('tbody tr')!;
            return [0, 1, 10].map((i) => {
              const rect = row.children[i].getBoundingClientRect();
              const th = doc.elementFromPoint(rect.left + rect.width / 2, top + 8)?.closest('th');
              return th ? Math.abs(rect.right - th.getBoundingClientRect().right) : 1000;
            });
          });
          expect(Math.max(...alignment)).toBeLessThan(1);
          await page.locator('.ranking-rail th:last-child button').click();
          expect(await table.locator('th:last-child').getAttribute('aria-sort')).toBe('ascending');
          await page.waitForFunction("document.querySelector('.ranking-section .scroll').dataset.scrollX==='end'", null, { timeout: 1500 });
        }
      }
      await page.getByRole('button', { name: '台灣 AI', exact: true }).click();
      expect(await table.locator('tbody tr').first().getAttribute('data-site')).toBe('site29.tw');
      expect(await table.locator('th[aria-sort="descending"]').textContent()).toContain('台灣 AI');
      await page.setViewportSize({ width: 1440, height: 360 });
      const left = await table.evaluate((t) => {
        const doc = t.ownerDocument;
        doc.defaultView!.scrollBy(0, t.getBoundingClientRect().bottom - 40);
        return doc.elementFromPoint(600, 70)?.closest('th') === null;
      });
      expect(left).toBe(true);
    } finally {
      await browser.close();
      await app.close();
    }
  },
  20000,
);
