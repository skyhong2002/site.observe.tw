import { existsSync } from 'node:fs';
import { load } from 'cheerio';
import Fastify from 'fastify';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { type Collection, coverageFields } from '../src/collection.ts';
import { collectionPage } from '../src/collection-pages.ts';
import { type CollectionReportQuery, collectionReportPage, prepareCollectionReport } from '../src/collection-report.ts';
import type { ManagedSite } from '../src/metadata.ts';
import type { SiteMonth } from '../src/metrics.ts';
import { STYLE, TABLES_SCRIPT } from '../src/style.ts';
import { trafficAccess } from '../src/traffic-access.ts';

const site = (domain: string, visits: number, aiShare: number | null = 0): SiteMonth => ({
  domain,
  name: domain,
  topics: ['電商'],
  group: null,
  visits,
  prevVisits: null,
  visitsSource: 'manual',
  searchShare: 0.2,
  aiShare,
  taiwanShare: 0.9,
  taiwanShareUsed: 0.9,
  taiwanBasis: 'measured',
  taiwanShareMax: null,
  taiwanCapped: false,
  prevSearchShare: null,
  prevAiShare: null,
  channels: null,
});
const entries: Collection['entries'] = ['empty.tw', 'partial.tw', 'ready.tw', 'other.tw'].map((domain, i) => ({
  domain,
  name: domain,
  month: '202610',
  sources: [i === 3 ? 'blog' : 'sheet'],
  priority: 2,
  priorityLabel: '核心',
  priorityOverride: 0,
  score: 0,
  cruxRank: null,
  rareTags: [],
  queueScore: 0,
  expeditedAt: null,
  ...coverageFields(null, []),
  fieldStates: {},
  panelHistory: [],
  complete: false,
  status: 'pending',
  attempts: 0,
  budgetAttempts: 0,
  lastAttemptAt: null,
  lastResult: null,
  nextAttemptAt: null,
  automatic: true,
  hasAutomatic: i === 1 || i === 2,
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
    pending: 4,
    noEstimateFinal: 0,
    partialFinal: 0,
    finished: 0,
    errors: 0,
    parseErrors: 0,
    remainingAutomatic: 4,
    remainingVisits: 4,
    total: 4,
    complete: 0,
    withVisits: 0,
    partial: 0,
    missingVisits: 4,
    manualNeeded: 0,
    waitingRetry: 0,
    eligible: 4,
    priorities: [],
  },
};
const metadata: ManagedSite[] = entries.map((entry, i) => ({
  domain: entry.domain,
  name: entry.name,
  topics: i === 3 ? ['部落格'] : ['電商', '購物'],
  baseTopics: [],
  revision: 0,
  customTopics: false,
}));
const current = [site('partial.tw', 10, null), site('ready.tw', 20)];
const previous = [site('empty.tw', 30), site('partial.tw', 15), site('ready.tw', 25)];
const data = { entries: prepareCollectionReport(collection, current, previous, metadata), current, previous };

it('keeps labels and previous volumes for sites with no current data and all tag chips visible', () => {
  const $ = load(
    collectionReportPage(collection, ['202610', '202609'], '202609', data, { source: 'none', topic: '電商', exclude: '' }, true),
  );
  expect($('#report-collection tbody tr')).toHaveLength(1);
  expect($('#report-collection thead th')).toHaveLength(7);
  expect($('#report-collection thead th').eq(2).text()).toContain('2026/09 全站造訪');
  expect($('#report-collection tbody').text()).toContain('empty.tw');
  expect($('#report-collection tbody').text()).toContain('30.00m');
  expect($('[aria-label=網站標籤]').text()).toContain('部落格');
  expect($('a[href="/site/empty.tw/manual/?month=202610"]')).toHaveLength(1);
  const sort = new URL($('th a').last().attr('href')!, 'https://site.observe.tw');
  expect(sort.searchParams.get('topic')).toBe('電商');
  expect(sort.searchParams.get('source')).toBe('none');
  const report = load(collectionReportPage(collection, ['202610', '202609'], '202609', data, { topic: '電商,新聞' }));
  expect(report('a[href^="/#to="]').attr('href')).toContain('topicMode=and');
});
it('includes partially filled report rows, treats zero AI as known and preserves source/search filters', () => {
  const $ = load(
    collectionReportPage(collection, ['202610', '202609'], '202609', data, {
      view: 'report',
      source: 'all',
      needs: 'report',
      watchSource: 'manual',
      q: 'partial',
      exclude: '',
    }),
  );
  expect($('#report-collection tbody tr')).toHaveLength(1);
  expect($('#report-collection tbody').text()).toContain('partial.tw');
  expect($('#report-collection summary').text()).toBe('缺 1／4');
  expect(data.entries.find((entry) => entry.domain === 'ready.tw')?.missing).toEqual([]);
  const csv = new URL(
    $('a')
      .filter((_, a) => $(a).text().includes('下載報表 CSV'))
      .attr('href')!,
    'https://site.observe.tw',
  );
  expect(csv.searchParams.get('from')).toBe('202609');
  expect(csv.searchParams.get('source')).toBe('manual');
  expect(csv.searchParams.get('q')).toBe('partial');
});

it('keeps pasted URLs editable while matching and sharing the public domain in report searches', () => {
  const q = 'https://www.PARTIAL.tw/news?ref=front#top';
  const report = (text: string) =>
    load(collectionReportPage(collection, ['202610', '202609'], '202609', data, { source: 'all', needs: 'report', q: text }));
  const $ = report(q);
  expect(
    $('#report-collection tbody tr')
      .map((_, row) => $(row).attr('data-domain'))
      .get(),
  ).toEqual(['partial.tw']);
  expect($('#report-collection a[href="/site/partial.tw/"]')).toHaveLength(1);
  expect($('#report-filter input[name=q]').val()).toBe(q);
  const link = (selector: string) => new URL($(selector).first().attr('href')!, 'https://site.observe.tw');
  expect(link('th a').searchParams.get('q')).toBe(q);
  expect(link('#report-filter > a').searchParams.has('q')).toBe(false);
  expect(link('a[href^="/api/v1/rankings.csv?"]').searchParams.get('q')).toBe('partial.tw');
  expect(new URLSearchParams(link('a[href^="/#to="]').hash.slice(1)).get('q')).toBe('partial.tw');
  expect(report('https://ready.tw/')('#report-collection tr[data-domain]')).toHaveLength(0);
  expect(report('https://user@partial.tw/')('#report-collection tr[data-domain]')).toHaveLength(0);
});

it('counts missing report values, keeps explicit zero, and omits actions for readers', () => {
  const page = (needs: string) => load(collectionReportPage(collection, ['202610', '202609'], '202609', data, { source: 'all', needs }));
  const $ = page('report');
  expect($('h1').text()).toBe('2026/10 逐站資料');
  expect($('#report-collection th')).toHaveLength(6);
  expect($('#report-collection tbody tr')).toHaveLength(3);
  expect($('#report-collection a[href*="/manual/"]')).toHaveLength(0);
  expect(
    $('.report-gaps a')
      .map((_, e) => $(e).text())
      .get(),
  ).toEqual(['還缺欄位 3', '完全沒有資料 2', '缺部分欄位 1']);
  expect(page('empty')('#report-collection tbody tr')).toHaveLength(2);
  expect(page('partial')('#report-collection tbody').text()).toContain('partial.tw');
  expect(page('partial')('#report-collection tbody tr')).toHaveLength(1);
});
it('reconciles full collection and report gaps using actual overlaps before excluding tags', () => {
  const scoped = {
    ...data,
    entries: data.entries.map((e) => ({
      ...e,
      status: e.visits === null ? ('manual-needed' as const) : e.status,
      topics: e.domain === 'other.tw' ? ['非台灣'] : e.topics,
    })),
  };
  const $ = load(collectionReportPage(collection, ['202610'], '202609', scoped, { source: 'all', needs: 'report' }));
  expect($('main .report-scope, .chip-note, .pagination')).toHaveLength(0);
  expect($('#method .report-scope').text()).toContain('已排除「非台灣」1 站，其中 1 站待補');
  expect($('.report-scope details').text()).toContain('全部欄位還缺 4 站＝報表還缺 2 站＋被排除的 1 站＋報表已齊 1 站');
  expect($('.report-scope details').text()).toContain('需人工補登 2 站＝完全沒有資料 1 站＋被排除的 1 站');
  const all = new URL($('.report-scope a').attr('href')!, 'https://example.tw');
  expect(all.searchParams.get('exclude')).toBe('');
  expect(all.searchParams.get('needs')).toBe('report');
});
it('reports the full count before the public row limit', () => {
  const many = { ...data, entries: Array.from({ length: 37 }, (_, i) => ({ ...data.entries[0], domain: 'example' + i + '.tw' })) };
  const $ = load(
    trafficAccess.run(false, () =>
      collectionReportPage(collection, ['202610', '202609'], '202609', many, { source: 'all', needs: 'empty' }),
    ),
  );
  expect($('#report-collection tbody tr')).toHaveLength(30);
  expect($('.results-line').text()).toContain('37 個網站，公開頁顯示前 30 個');
});

it.skipIf(!existsSync(chromium.executablePath()))(
  'keeps report filters and manual-entry links usable at phone and desktop widths',
  async () => {
    const server = Fastify();
    server.get('/style.css', async (_, reply) => reply.type('text/css').send(STYLE));
    server.get('/tables.js', async (_, reply) => reply.type('text/javascript').send(TABLES_SCRIPT));
    const many = { entries: Array.from({ length: 201 }, (_, i) => ({ ...data.entries[0], domain: 'many' + i + '.tw' })) };
    server.get<{ Querystring: CollectionReportQuery }>('/status/collection/', async (request, reply) =>
      reply
        .type('text/html')
        .send(
          collectionReportPage(collection, ['202610', '202609'], '202609', request.query.q === 'many' ? many : data, request.query, true),
        ),
    );
    server.get('/filters', async (_, reply) => {
      const entry: (typeof data.entries)[number] = {
        ...data.entries[1],
        name: '中華民國政府入口網',
        watchSources: ['manual', 'blog', 'tag', 'English source', '最後來源'],
        topics: Array.from({ length: 20 }, (_, i) => `網站標籤 ${i}`),
        previousMissing: ['造訪量', '搜尋造訪', 'AI', '台灣占比'],
      };
      const query = { source: 'all', watchSource: '最後來源', q: 'https://partial.tw/', exclude: '' };
      return reply.type('text/html').send(collectionReportPage(collection, ['202610', '202609'], '202609', { entries: [entry] }, query));
    });
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      // Fail on the step that is wrong instead of waiting out the whole test.
      page.setDefaultTimeout(3000);
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(origin + '/status/collection/?source=none&exclude=');
      await page.locator('.manage-filter summary').click();
      await page.getByRole('navigation', { name: '網站標籤' }).getByRole('link', { name: /^電商/ }).click();
      expect(await page.locator('#report-collection tbody tr').count()).toBe(1);
      await page.getByRole('link', { name: '還缺欄位 2' }).click();
      expect(await page.locator('#report-collection tbody tr').count()).toBe(2);
      for (const width of [1280, 390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
        const minimum = await page
          .locator('#report-collection :is(a,summary):visible')
          .evaluateAll((links) => Math.min(...links.map((e) => e.getBoundingClientRect().height)));
        expect(minimum).toBeGreaterThanOrEqual(width === 1280 ? 24 : 40);
        if (width !== 1280)
          expect(
            await page
              .locator('#report-collection tbody tr')
              .first()
              .evaluate((e) => e.getBoundingClientRect().height),
          ).toBeLessThanOrEqual(96);
        if (width === 1280) {
          expect(await page.locator('#report-collection').evaluate((table) => table.scrollWidth <= table.parentElement!.clientWidth)).toBe(
            true,
          );
        }
      }
      await page.locator('main').getByRole('searchbox', { name: '搜尋網站名稱或網域' }).fill('partial');
      await page.locator('.manage-filter').getByRole('button', { name: '搜尋', exact: true }).click();
      expect(await page.locator('#report-collection tbody tr').count()).toBe(1);
      expect(await page.locator('#report-collection thead th').count()).toBe(7);
      expect(await page.locator('#report-collection thead th').nth(2).innerText()).toContain('2026/09 全站造訪');
      expect(await page.locator('#header-search input').inputValue()).toBe('');
      expect(await page.locator('.report-missing summary').isVisible()).toBe(false);
      expect(await page.locator('.phone-gap').innerText()).toBe('缺 1／4');
      await page.locator('#report-collection .row-more').click();
      expect(await page.locator('.phone-gap p').innerText()).toBe('AI');
      await page.setViewportSize({ width: 1280, height: 844 });
      expect(await page.locator('.report-missing summary').innerText()).toBe('缺 1／4');
      expect(await page.locator('.report-missing li').isVisible()).toBe(false);
      await page.locator('.report-missing summary').click();
      expect(await page.locator('.report-missing li').innerText()).toBe('AI');
      expect(await page.getByRole('link', { name: '補登', exact: true }).getAttribute('href')).toBe(
        '/site/partial.tw/manual/?month=202610',
      );
      const url = origin + '/status/collection/?view=report&source=all&needs=empty&q=many&sort=name-asc';
      await page.goto(url);
      const rows = page.locator('#report-collection tbody tr');
      expect(await rows.count()).toBe(100);
      await page.route('**/status/collection/**', (route) => route.fulfill({ status: 503 }), { times: 1 });
      await rows.last().scrollIntoViewIfNeeded();
      await page.getByText('載入失敗，重試').click();
      await rows.nth(199).waitFor();
      await rows.last().scrollIntoViewIfNeeded();
      await rows.nth(200).waitFor();
      expect(await rows.evaluateAll((items) => new Set(items.map((row) => row.getAttribute('data-domain'))).size)).toBe(201);
      expect(page.url()).toBe(url);
      expect(await page.locator('.collection-more, .pagination').count()).toBe(0);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(origin + '/filters');
      await page.locator('#report-filter summary').click();

      const filters = page.locator('#report-filter .chip-row');
      const strips = filters.locator('.report-options');
      const singleLine = () =>
        strips.evaluateAll(
          (rows) =>
            rows.length === 2 &&
            rows.every((row) => row.scrollWidth > row.clientWidth && row.scrollHeight <= row.clientHeight && row.clientHeight <= 48),
        );
      expect(await singleLine()).toBe(true);
      expect(await strips.first().locator('a').first().textContent()).toContain('最後來源');
      await page.keyboard.press('Tab');
      const active = filters.locator('a[aria-current]:focus-visible');
      expect(
        await active.evaluate((link) => {
          const style = link.ownerDocument.defaultView!.getComputedStyle(link);
          return style.outlineColor !== style.backgroundColor;
        }),
      ).toBe(true);
      const focusedInside = () =>
        filters.locator('a:focus').evaluate((link) => {
          const box = link.getBoundingClientRect();
          const strip = link.parentElement!.getBoundingClientRect();
          return box.left >= strip.left - 1 && box.right <= strip.right + 1;
        });
      await strips.last().locator('a').nth(2).press('Tab');
      expect(await focusedInside()).toBe(true);
      expect(await page.locator('.report-site a').evaluate((link) => link.scrollWidth <= link.clientWidth)).toBe(true);
      expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
      const more = filters.locator('[data-chip-more]');
      await more.press('Enter');
      expect(await singleLine()).toBe(true);
      expect(await filters.locator('.extra:visible').count()).toBe(5);
      expect(await filters.locator('.extra:focus').count()).toBe(1);
      expect(await focusedInside()).toBe(true);
      await more.click();
      expect(await filters.locator('.extra:visible').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await server.close();
    }
  },
  30000,
);

it('prioritizes the highest previous Taiwan traffic across missing rows and keeps tags on sorting and editing', () => {
  const page = (needs: string, sort = 'previous-desc') =>
    load(
      collectionPage(collection, ['202610'], true, 'missing', 0, 1, '', 'all', undefined, sort, {
        topic: '電商',
        exclude: '部落格',
        needs,
        report: data.entries,
        expedite: { enabled: true },
      }),
    );
  const $ = page('unpaired');
  expect(
    $('#collection-entries .collection-site a')
      .map((_, a) => $(a).text())
      .get(),
  ).toEqual(['empty.tw', 'partial.tw']);
  expect($('#collection-entries tbody tr').first().text()).toContain('27.00m');
  expect($('.priority-form input[name=needs]').first().val()).toBe('unpaired');
  expect($('.priority-form input[name=topic]').first().val()).toBe('電商');
  const sort = new URL($('#collection-entries [aria-sort] a').attr('href')!, 'https://example.tw');
  expect(sort.searchParams.get('exclude')).toBe('部落格');
  expect(page('paired')('.collection-site a').text()).toBe('ready.tw');
  expect(page('previousOnly')('.collection-site a').text()).toBe('empty.tw');
  expect(page('ai')('.collection-site a').text()).toBe('empty.twpartial.tw');
  expect(page('all', 'current-asc')('.collection-site a').last().text()).toBe('empty.tw');
});
