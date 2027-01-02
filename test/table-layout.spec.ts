import { existsSync } from 'node:fs';
import { load } from 'cheerio';
import Fastify from 'fastify';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { apiDocsPage } from '../src/api-docs.ts';
import { type Collection, coverageFields } from '../src/collection.ts';
import { collectionPage, sortCollectionEntries } from '../src/collection-pages.ts';
import { editSitePage, manageSitesPage } from '../src/metadata-pages.ts';
import { ranking } from '../src/metrics.ts';
import { layout, rankingPage, section, table, tableDescription } from '../src/pages.ts';
import { STYLE, TABLES_SCRIPT } from '../src/style.ts';

const coverage = coverageFields(null, []);
const entries: Collection['entries'] = Array.from({ length: 121 }, (_, i) => ({
  domain: `site-${i}.example.tw`,
  month: '202610',
  name: i === 0 ? '測試網站名稱非常長也必須維持單行顯示以便瀏覽更多筆資料' : `測試網站 ${i}`,
  sources: [],
  priority: 2,
  priorityLabel: '核心',
  priorityOverride: 0,
  score: 121 - i,
  cruxRank: null,
  rareTags: [],
  queueScore: 0,
  expeditedAt: null,
  ...coverage,
  fieldStates: {},
  panelHistory: [],
  resolved: false,
  complete: false,
  status: 'retry-wait',
  attempts: 10,
  budgetAttempts: 2,
  lastAttemptAt: null,
  lastResult: null,
  nextAttemptAt: '2026-11-11T01:30:00Z',
  automatic: false,
  hasAutomatic: false,
  hasManual: false,
  hasCommunity: false,
  communityProvenance: null,
  decision: null,
  enrolledAt: '2026-11-01T00:00:00Z',
  automaticVisitsAt: null,
  automaticProfileAt: null,
  manualUpdatedAt: null,
  lastRequestAt: null,
  lastRequestOutcome: null,
  lastRequestHttpStatus: null,
}));
const collection: Collection = {
  month: '202610',
  entries,
  queue: [],
  settings: { coreDomains: 100, maxAttempts: 3, retryHours: 48 },
  summary: {
    panelMode: false,
    nextCycle: null,
    deferred: 0,
    attempted: 0,
    collecting: 0,
    pending: 0,
    noEstimateFinal: 0,
    partialFinal: 0,
    finished: 0,
    resolved: 0,
    unavailable: 0,
    errors: 0,
    parseErrors: 0,
    remainingAutomatic: 121,
    remainingVisits: 121,
    total: 121,
    complete: 0,
    withVisits: 0,
    partial: 0,
    missingVisits: 121,
    manualNeeded: 0,
    waitingRetry: 121,
    eligible: 0,
    priorities: [2, 100, 10, 9].map((total, i) => ({
      priority: i + 1,
      label: ['必抓', '核心', '台灣', '其他'][i],
      total,
      resolved: 0,
      complete: 0,
    })),
  },
};

it('selects all visible tags and keeps every tag readable in the list', () => {
  const site = {
    domain: 'test.tw',
    name: '測試',
    topics: ['新聞', '科技', '體育', '直播', '影片'],
    baseTopics: ['新聞', '科技', '體育'],
    revision: 1,
    customTopics: true,
  };
  const $ = load(editSitePage(site, site.topics));
  expect($('[name=original]').val()).toEqual(site.topics.join(', '));
  expect($('.edit-votes a').attr('href')).toBe('/site/test.tw/#tags');
  expect($('[name=topics]').text()).toContain('直播');
  const list = load(manageSitesPage([site]));
  expect(list('#managed-sites .tag:not(.over)')).toHaveLength(5);
  expect(list('#managed-sites .tag-rest')).toHaveLength(0);
});
it('lists only sites without automatic or manual data in the selected month', () => {
  const fixture = {
    ...collection,
    entries: [entries[0], { ...entries[1], hasAutomatic: true }, { ...entries[2], hasManual: true }, { ...entries[3], hasCommunity: true }],
  };
  const page = load(collectionPage(fixture, ['202610'], false, 'all', 0, 1, '', 'none'));
  expect(page('h1').text()).toBe('2026/10 逐站資料');
  expect(page('#collection-entries tbody tr')).toHaveLength(1);
  expect(page('#collection-entries th')).toHaveLength(9);
  expect(page('.collection-action, .priority-form, select[name=priority], .collection-overview')).toHaveLength(0);
  expect(page('#collection-entries .collection-site a').attr('href')).toBe('/site/site-0.example.tw/');
  // A visitor arriving from the status page's priority links sees the condition, keeps it on the next search and can clear it.
  const core = load(collectionPage(fixture, ['202610'], false, 'all', 2));
  expect(core('#collection-filter summary').text()).toContain('優先級：核心');
  expect(core('#collection-filter input[name=priority]').val()).toBe('2');
  expect(core('#collection-filter').text()).toContain('清除');
  expect(page('#collection-filter input[name=priority]')).toHaveLength(0);
});

it('sorts the whole collection by saved update time before pagination, keeps unknowns last, and preserves worker ordering', () => {
  const ordered: Collection['entries'] = entries.map((entry, i) => ({
    ...entry,
    automaticVisitsAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
  }));
  ordered[0] = { ...ordered[0], automaticVisitsAt: null, lastRequestAt: '2026-11-12T10:00:00Z', lastRequestOutcome: 'refused' };
  ordered[1] = { ...ordered[1], manualUpdatedAt: '2026-11-11T00:00:00Z' };
  ordered[120] = { ...ordered[120], complete: true, missing: [], status: 'complete' };
  const fixture = { ...collection, entries: ordered };
  const first = load(collectionPage(fixture, ['202610'], true));
  expect(first('#collection-entries tbody tr').first().find('.collection-site a').attr('href')).toBe('/site/site-1.example.tw/');
  expect(first('#collection-entries tbody tr').eq(1).find('.collection-site a').attr('href')).toBe('/site/site-120.example.tw/');
  expect(first('th[aria-sort=descending]').text()).toContain('最新更新');
  expect(first('#collection-entries .favicon img')).toHaveLength(100);
  expect(first('#collection-entries tbody tr').eq(1).find('.manage-action.is-complete').text()).toBe('修改');
  const next = new URL(first('a[rel=next]').attr('href')!, 'https://example.tw');
  expect(next.searchParams.get('sort')).toBe('updated-desc');
  expect(next.searchParams.get('state')).toBe('all');
  expect(sortCollectionEntries(ordered).at(-1)?.domain).toBe(ordered[0].domain);
  expect(sortCollectionEntries(ordered, 'updated-asc').at(-1)?.domain).toBe(ordered[0].domain);
  expect(sortCollectionEntries(ordered, 'request-desc')[0].domain).toBe(ordered[0].domain);
  expect(sortCollectionEntries(ordered, 'priority')).toEqual(ordered);
  expect(ordered[0].domain).toBe('site-0.example.tw');

  const search = (q: string) =>
    load(collectionPage(fixture, ['202610'], true, 'all', 0, 1, '', 'all', undefined, 'updated-desc', { search: q }));
  const byName = search('非常長');
  expect(byName('#header-search input').val()).toBe('');
  expect(byName('.manage-filter input[name=q]').val()).toBe('非常長');
  expect(byName('.pagination')).toHaveLength(0);
  expect(byName('option[value=none]').text()).toContain('（1）');
  expect(byName('#collection-entries tbody tr')).toHaveLength(1);
  expect(byName('#collection-entries .collection-site a').attr('href')).toBe('/site/site-0.example.tw/');
  const matching = search('example.tw');
  expect(new URL(matching('a[rel=next]').attr('href')!, 'https://example.tw').searchParams.get('q')).toBe('example.tw');
  expect(new URL(matching('th[aria-sort=descending] a').attr('href')!, 'https://example.tw').searchParams.get('q')).toBe('example.tw');
});

it.skipIf(!existsSync(chromium.executablePath()))(
  'keeps collection rows, editing and automatic loading usable at desktop and phone widths',
  async () => {
    const server = Fastify();
    server.get('/style.css', async (_, reply) => reply.type('text/css').send(STYLE));
    server.get('/tables.js', async (_, reply) => reply.type('text/javascript').send(TABLES_SCRIPT));
    server.get<{ Querystring: { page?: string; state?: string; priority?: string; source?: string; sort?: string } }>(
      '/status/collection/',
      async (request, reply) =>
        reply
          .type('text/html')
          .send(
            collectionPage(
              collection,
              ['202610'],
              true,
              request.query.state ?? 'all',
              Number(request.query.priority) || 0,
              Number(request.query.page) || 1,
              '',
              request.query.source ?? 'all',
              undefined,
              request.query.sort,
            ),
          ),
    );
    server.get('/api/', async (_, reply) => reply.type('text/html').send(apiDocsPage('https://site.observe.tw')));
    server.get('/descriptions/', async (_, reply) =>
      reply
        .type('text/html')
        .send(
          layout(
            '說明',
            { title: '說明' },
            section(
              '紀錄',
              table(
                '<th class="l">工作</th><th class="num">次數</th><th class="l">備註</th>',
                [2, 100, 10, 9, 19, 4]
                  .map(
                    (n) =>
                      `<tr><td class="l">工作 ${n}</td><td class="num">${n}</td><td class="l prose-cell">${tableDescription('長篇說明及網址 https://example.tw/'.repeat(20))}</td></tr>`,
                  )
                  .join(''),
                '',
                3,
                '',
                { pin: false },
              ),
            ),
          ),
        ),
    );
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(origin + '/status/collection/?state=all&priority=2');
      await page.locator('#collection-entries.data-table').waitFor();
      expect(await page.locator('#collection-entries tbody tr:visible').count()).toBe(100);
      expect(await page.locator('.table-more:visible, .pagination').count()).toBe(0);
      expect(await page.locator('main').innerText()).not.toMatch(/進度說明|第三下取消|下一頁|上一頁/);
      expect(await page.locator('#collection-entries th button').count()).toBe(0);
      expect(
        await page
          .locator('#collection-entries th a')
          .evaluateAll((links) =>
            links.every((a) => a.getBoundingClientRect().right <= a.closest('th')!.getBoundingClientRect().right + 1),
          ),
      ).toBe(true);
      expect(await page.locator('#collection-entries .favicon').count()).toBe(100);
      expect(await page.locator('th[aria-sort=descending]').innerText()).toContain('最新更新');
      expect(await page.locator('#collection-entries').evaluate((t) => t.scrollWidth <= t.parentElement!.clientWidth)).toBe(true);
      expect(await page.locator('.collection-missing').evaluateAll((cells) => cells.every((c) => c.scrollWidth <= c.clientWidth))).toBe(
        true,
      );
      const toggle = page.getByRole('button', { name: '深色模式', exact: true });
      expect(await toggle.getAttribute('aria-pressed')).toBe('true');
      expect(await toggle.locator('.theme-sun').isVisible()).toBe(true);
      await toggle.click();
      expect(await page.locator('html').getAttribute('data-theme')).toBe('light');
      expect(await toggle.locator('.theme-moon').isVisible()).toBe(true);
      expect(await page.evaluate('getComputedStyle(document.documentElement).backgroundColor')).toBe('rgb(255, 255, 255)');
      await page.reload();
      expect(await toggle.getAttribute('aria-pressed')).toBe('false');
      expect(await page.evaluate("localStorage.getItem('theme')")).toBe('light');
      await page.emulateMedia({ colorScheme: 'light' });
      await page.emulateMedia({ colorScheme: 'dark' });
      expect(await toggle.getAttribute('aria-pressed')).toBe('false');
      await toggle.click();
      expect(await page.evaluate("localStorage.getItem('theme')")).toBe(null);
      expect(await page.evaluate('getComputedStyle(document.documentElement).backgroundColor')).toBe('rgb(10, 10, 10)');
      await page.emulateMedia({ colorScheme: 'light' });
      await page.waitForFunction("document.documentElement.dataset.theme === 'light'");
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.waitForFunction("document.documentElement.dataset.theme === 'dark'");
      const form = page.locator('.priority-form').first();
      await page.locator('.collection-edit > summary').first().click();
      expect(await form.locator('[name=state]').inputValue()).toBe('all');
      expect(await form.locator('[name=filterPriority]').inputValue()).toBe('2');
      expect(
        await form.locator('button').evaluate((b) => b.getBoundingClientRect().right <= b.closest('td')!.getBoundingClientRect().right),
      ).toBe(true);
      expect(await page.locator('main .collection-info, main .collection-tools, .pagination, .chip-note').count()).toBe(0);
      await page.locator('#method > summary').click();
      await page.locator('#method .collection-overview > summary').click();
      await page.locator('#collection-summary').getByRole('button', { name: '追蹤' }).click();
      expect(await page.locator('#collection-summary tbody tr').first().innerText()).toContain('100');
      await page.locator('#method > summary').click();
      const missing = page.locator('.collection-missing').first();
      expect(await missing.innerText()).toContain('缺 11／11');
      expect(await missing.locator('li').first().isVisible()).toBe(false);
      expect(
        await page
          .locator('#collection-entries tbody tr')
          .nth(1)
          .evaluate((r) => r.getBoundingClientRect().height),
      ).toBeLessThanOrEqual(40);
      await missing.locator('summary').click();
      expect(await missing.locator('li').count()).toBe(11);
      expect(await missing.innerText()).toContain('渠道：自然搜尋');
      await missing.locator('summary').click();
      for (const width of [768, 390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
        expect(await page.locator('.collection-missing').evaluateAll((cells) => cells.every((c) => c.scrollWidth <= c.clientWidth))).toBe(
          true,
        );
        const scroller = page.locator('#collection-entries').locator('..');
        const phone = width <= 640;
        if (phone) {
          expect(await scroller.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
          const row = page.locator('#collection-entries tbody tr').first();
          // When it may be tried again is part of the status; the rest of the row opens.
          expect(await row.locator('.phone-gap .collection-status').innerText()).toMatch(/後重試$/);
          const priority = row.locator('td[data-label="優先級"]');
          expect(await priority.isVisible()).toBe(false);
          expect(await row.evaluate((e) => e.getBoundingClientRect().height)).toBeLessThanOrEqual(96);
          await row.locator('.row-more').click();
          expect(await priority.isVisible()).toBe(true);
          expect(await row.locator('.collection-missing summary').isVisible()).toBe(false);
          expect(await row.locator('.phone-gap').innerText()).toContain('渠道：自然搜尋');
          await row.locator('.row-more').click();
          expect(await row.locator('.phone-gap p').isVisible()).toBe(false);
        } else {
          await scroller.evaluate((e) => {
            e.scrollLeft = e.scrollWidth;
          });
          await page.waitForFunction("document.querySelector('#collection-entries').parentElement.dataset.scrollX === 'end'");
        }
        const action = page.locator('#collection-entries tbody tr').first().getByRole('link', { name: '補登', exact: true });
        expect(
          await action.evaluate((e) => {
            const box = e.getBoundingClientRect();
            const viewport = e.closest('.scroll')!.getBoundingClientRect();
            return box.right <= viewport.right && box.left >= viewport.left;
          }),
        ).toBe(true);
        if (phone) expect(await action.evaluate((link) => link.getBoundingClientRect().height)).toBeGreaterThanOrEqual(40);
        expect(await scroller.locator('..').locator('..').locator('.table-scroll-hint:visible').count()).toBe(0);
      }
      const original = page.url();
      await page.locator('#collection-entries tbody tr').last().scrollIntoViewIfNeeded();
      await page.waitForSelector('#collection-entries tbody tr:nth-child(121)');
      expect(page.url()).toBe(original);
      expect(await page.locator('#collection-entries tbody tr:visible').count()).toBe(121);
      const last = page.locator('#collection-entries tbody tr').last();
      await last.locator('.row-more').click();
      expect(await last.locator('.priority-form [name=domain]').inputValue()).toContain('site-');
      expect(await last.locator('.manage-action').isVisible()).toBe(true);
      await page.locator('.collection-line select[name=sort]').selectOption('request-desc');
      await page.waitForURL(/sort=request-desc/);
      expect(new URL(page.url()).searchParams.get('sort')).toBe('request-desc');
      await page.setViewportSize({ width: 1280, height: 844 });
      await page.getByRole('link', { name: '最近抓取', exact: true }).click();
      expect(new URL(page.url()).searchParams.get('sort')).toBe('request-asc');
      await page.getByRole('link', { name: '最近抓取', exact: true }).click();
      expect(new URL(page.url()).searchParams.get('sort')).toBe('request-desc');
      expect(await page.locator('th[aria-sort=descending]').innerText()).toContain('最近抓取');
      await page.getByRole('link', { name: '最近抓取', exact: true }).click();
      expect(new URL(page.url()).searchParams.get('sort')).toBe('request-asc');
      expect(await page.locator('th[aria-sort=ascending]').innerText()).toContain('最近抓取');
      await page.goto(origin + '/status/collection/?state=complete');
      expect(await page.locator('.empty').innerText()).toContain('沒有符合條件的網域');
      expect(await page.locator('.empty a.button').getAttribute('href')).toContain('state=all');
      expect(await page.locator('.collection-line, #collection-entries').count()).toBe(0);
      // The search stays, so a filter that finds nothing can be corrected in place.
      expect(await page.locator('.manage-filter input[name=q]').isVisible()).toBe(true);
      expect(await page.locator('.pagination').count()).toBe(0);
      expect(await page.locator('.pagination a').count()).toBe(0);
      for (const width of [1280, 390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(origin + '/api/');
        const phone = width <= 640;
        expect((await page.locator('.doc-endpoint[open]').count()) === 0).toBe(phone);
        expect(await page.locator('#rules > ul li').count()).toBe(3);
        if (phone) await page.locator('.doc-endpoint > summary').first().click();
        await page.locator('.doc-fields summary').first().click();
        expect(await page.locator('.doc-properties').first().isVisible()).toBe(true);
        expect(
          await page
            .locator('.doc-properties:visible, .doc-main pre:visible')
            .evaluateAll((els) => els.every((e) => e.scrollWidth <= e.clientWidth)),
        ).toBe(true);
        expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
        await page.goto(origin + '/api/#api-status');
        expect(await page.locator('#api-status[open]').count()).toBe(1);
        await page.goto(origin + '/api/?direct=1#api-rankings');
        expect(await page.locator('#api-rankings[open]').count()).toBe(1);
        await page.goto(origin + '/descriptions/');
        await page.locator('.data-table').waitFor();
        expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
        const description = page.locator('.prose-cell').first();
        expect(await description.innerText()).toBe('長篇說明及網址 https://example.tw/'.repeat(20));
        expect(await description.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
        expect(await page.locator('.table-lead').count()).toBe(0);
        if (width > 640) await page.getByRole('button', { name: '次數' }).click();
        else await page.locator('.stack-sort select').selectOption({ label: '次數：高到低' });
        expect(await page.locator('tbody tr td:nth-child(2)').first().innerText()).toBe('100');
      }
      await page.setViewportSize({ width: 320, height: 844 });
      await page.goto(origin + '/status/collection/?source=none');
      expect(await page.locator('.subnav [aria-current=page]').innerText()).toBe('逐站資料');
      expect(await page.locator('.subnav a:visible').count()).toBe(2);
      expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
      const noScript = await browser.newContext({ javaScriptEnabled: false });
      const plainPage = await noScript.newPage();
      await plainPage.goto(origin + '/status/collection/');
      expect(await plainPage.locator('#collection-entries tbody tr:visible').count()).toBe(100);
      await plainPage.locator('.collection-missing > summary').first().click();
      expect(await plainPage.locator('.collection-missing').first().innerText()).toContain('渠道：自然搜尋');
      await plainPage.goto(origin + '/descriptions/');
      expect(await plainPage.locator('.prose-cell').first().isVisible()).toBe(true);
      await noScript.close();
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await server.close();
    }
  },
  30_000,
);

it.skipIf(!existsSync(chromium.executablePath()))(
  'keeps bulk selection across filters and tracks unsaved name and tag changes',
  async () => {
    const sites = entries.map(({ domain, name }) => ({
      domain,
      name,
      topics: ['新聞'],
      baseTopics: ['新聞'],
      revision: 2,
      customTopics: true,
    }));
    sites[0].topics = ['旅遊', '新聞'];
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 320, height: 844 } });
      await page.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/style.css') return route.fulfill({ contentType: 'text/css', body: STYLE });
        if (url.pathname === '/tables.js') return route.fulfill({ contentType: 'text/javascript', body: TABLES_SCRIPT });
        if (url.pathname === '/sites/' || url.pathname === '/edit/')
          return route.fulfill({
            contentType: 'text/html',
            body: url.pathname === '/sites/' ? manageSitesPage(sites) : editSitePage(sites[1], ['新聞', '科技']),
          });
        return route.abort();
      });
      await page.goto('https://example.tw/sites/');
      expect(
        await page
          .locator('.manage-check')
          .first()
          .evaluate((e) => Math.min(e.clientWidth, e.clientHeight)),
      ).toBeGreaterThanOrEqual(40);
      await page.setViewportSize({ width: 1440, height: 900 });
      expect(
        await page
          .locator('.site-select')
          .first()
          .evaluate((e) => Math.min(e.offsetWidth, e.offsetHeight)),
      ).toBeGreaterThanOrEqual(24);
      await page.setViewportSize({ width: 320, height: 844 });
      expect(await page.locator('#selection-bar').isVisible()).toBe(false);
      const order = () =>
        page
          .locator('#managed-sites .tags')
          .first()
          .locator('.tag')
          .evaluateAll((nodes) => nodes.map((n) => n.textContent));
      await page.locator('#manage-topic').selectOption('新聞');
      expect(await order()).toEqual(['新聞', '旅遊']);
      await page.locator('#manage-search').fill('no-matching-domain');
      await page.locator('#manage-reset').click();
      expect(await page.locator('#manage-topic').inputValue()).toBe('');
      expect(await order()).toEqual(['旅遊', '新聞']);
      await page.locator('.site-select').first().check();
      const search = page.locator('#manage-search');
      const start = await search.evaluate((input) => {
        const window = input.ownerDocument.defaultView!;
        window.scrollBy({ top: input.getBoundingClientRect().top - 90, behavior: 'instant' });
        input.focus({ preventScroll: true });
        return window.scrollY;
      });
      expect(start).toBeGreaterThan(0);
      await search.evaluate((input) => {
        const { InputEvent } = input.ownerDocument.defaultView!;
        (input as unknown as { value: string }).value = '注音';
        input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
      });
      expect(await page.locator('.site-select:visible').count()).toBeGreaterThan(1);
      await search.dispatchEvent('compositionend');
      expect(await page.locator('.site-select:visible').count()).toBe(0);
      await search.fill('site-110.');
      expect(await search.evaluate((el) => [el.ownerDocument.defaultView!.scrollY, el === el.ownerDocument.activeElement])).toEqual([
        start,
        true,
      ]);
      await page.locator('.site-select:visible').check();
      await page.locator('#open-bulk').click();
      expect(await page.locator('#tag-search-0').evaluate((e) => e.matches(':focus'))).toBe(true);
      expect(await page.locator('#domains').inputValue()).toBe([sites[0].domain, sites[110].domain].join('\n'));
      await page.locator('#domains').fill(sites[1].domain);
      await page.keyboard.press('Escape');
      await page.locator('#manage-search').fill('');
      expect(await page.locator('.site-select').nth(1).isChecked()).toBe(true);
      await page.locator('#clear-selection').click();
      expect(await page.locator('#selection-bar').isVisible()).toBe(false);
      await page.locator('#paste-domains').click();
      expect(await page.locator('#domains').evaluate((e) => e.matches(':focus'))).toBe(true);
      await page.keyboard.press('Escape');
      await page.goto('https://example.tw/edit/');
      const state = page.locator('[data-edit-state]');
      expect(await state.innerText()).toBe('尚無變更');
      await page.locator('#site-name').fill('改名');
      expect(await state.innerText()).toBe('尚未儲存');
      await page.locator('#site-name').fill(sites[1].name);
      await page.locator('[data-tag="科技"]').click();
      expect(await state.innerText()).toBe('尚未儲存');
      await page.getByRole('button', { name: '還原' }).click();
      expect(await state.innerText()).toBe('尚無變更');
    } finally {
      await browser.close();
    }
  },
  30000,
);

it.skipIf(!existsSync(chromium.executablePath()))(
  'restores the ranking search after visiting a site, sharing the URL and changing months',
  async () => {
    const rows = ranking(
      ['radio', 'news'].map((name) => ({
        domain: name + '.example.tw',
        name,
        group: null,
        topics: [],
        visits: 10,
        prevVisits: null,
        visitsSource: null,
        searchShare: null,
        aiShare: null,
        taiwanShare: null,
        taiwanShareUsed: null,
        taiwanBasis: null,
        taiwanShareMax: null,
        taiwanCapped: false,
        prevSearchShare: null,
        prevAiShare: null,
        channels: null,
      })),
      null,
    );
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/style.css') return route.fulfill({ contentType: 'text/css', body: STYLE });
        if (url.pathname === '/tables.js') return route.fulfill({ contentType: 'text/javascript', body: TABLES_SCRIPT });
        if (url.pathname === '/table/') {
          const month = url.searchParams.get('month')!;
          const body = rankingPage(month, ['202611', '202610', '202609'], [], null, month === '202609' ? [] : rows);
          return route.fulfill({ contentType: 'text/html', body });
        }
        if (url.pathname.startsWith('/site/')) return route.fulfill({ contentType: 'text/html', body: 'news' });
        return route.abort();
      });
      await page.goto('https://example.tw/table/?month=202611');
      const search = page.locator('[data-table-filter=ranking]');
      const names = page.locator('#ranking .site-name:visible');
      await search.fill('news');
      expect(await names.allTextContents()).toEqual(['news']);
      const shared = page.url();
      expect(shared).toBe('https://example.tw/table/?month=202611#q=news');
      await names.click();
      await page.goBack();
      expect(await search.inputValue()).toBe('news');
      await page.goto('about:blank');
      await page.goto(shared);
      expect(await names.allTextContents()).toEqual(['news']);
      await page.getByRole('link', { name: '回到頂端 ↑' }).click();
      expect(page.url()).toBe(shared);
      await page.selectOption('select[name=month]', '202609');
      await page.waitForURL(/month=202609/);
      expect(await names.count()).toBe(0);
      expect(await search.inputValue()).toBe('news');
      await page.selectOption('select[name=month]', '202610');
      await page.waitForURL(/month=202610/);
      expect(await names.allTextContents()).toEqual(['news']);
      expect(new URL(page.url()).searchParams.has('q')).toBe(false);
      await page.locator('.refine summary').click();
      await page.getByRole('link', { name: '台灣次數' }).click();
      await page.waitForURL(/unit=tw/);
      expect(await search.inputValue()).toBe('news');
      await search.fill('');
      expect(await names.count()).toBe(2);
      expect(new URL(page.url()).hash).toBe('');
    } finally {
      await browser.close();
    }
  },
  15_000,
);
