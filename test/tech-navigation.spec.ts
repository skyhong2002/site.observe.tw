import { existsSync } from 'node:fs';
import { load } from 'cheerio';
import { chromium } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { STYLE } from '../src/style.ts';
import { manualTechPage } from '../src/tech-manual.ts';
import { techDomainPage, techOverview, techPage } from '../src/tech-pages.ts';
import type { TechRecord } from '../src/tech-scan.ts';

const records = new Map<string, TechRecord>([
  [
    'example.tw',
    {
      domain: 'example.tw',
      status: 'detected',
      errorCode: null,
      observedAt: '2026-10-26T00:00:00Z',
      lastAttemptAt: '2026-10-26T00:00:00Z',
      origin: 'traffic',
      ruleVersion: null,
      sourceUrl: 'https://example.tw/',
      httpStatus: 200,
      dnsMail: null,
      detections: [
        {
          id: 'gtm',
          name: 'Google Tag Manager',
          category: 'analytics',
          version: 'unknown',
          confidence: 1,
          ruleId: 'gtm',
          ruleVersion: 'test',
          observedAt: '2026-10-26T00:00:00Z',
          evidence: [],
        },
      ],
    },
  ],
]);
const overview = (query = {}) => techOverview(['example.tw'], new Map(), records, new Map([['empty', new Set<string>()]]), query);

describe('technology navigation', () => {
  it('separates the catalog from its site results and provides a direct drill-down', () => {
    const $ = load(techPage(overview()));
    expect($('#tech-sites').length).toBe(0);
    expect(
      $('.subnav a')
        .map((_, el) => $(el).text())
        .get(),
    ).toEqual(['技術總覽', '所有網站']);
    expect($('.subnav [aria-current=page]').text()).toBe('技術總覽');
    expect($('#tech-catalog a.tech-name').attr('href')).toBe('/tech/?technology=gtm');
    const detail = load(techPage(overview({ technology: 'gtm' })));
    expect(detail('h1').text()).toBe('用 Google Tag Manager 的網站');
    expect(detail('.subnav [aria-current=page]').text()).toBe('所有網站');
    expect(detail('.subnav a').eq(1).attr('href')).toBe('/tech/?view=sites');
    expect(detail('#tech-catalog').length).toBe(0);
    expect(detail('#tech-sites tbody a').first().attr('href')).toBe('/tech/example.tw/');
    expect(detail('.subnav a').first().attr('href')).toBe('/tech/');
    expect(detail('.tech-selected').text()).toBe('Google Tag Manager');
  });
  it('keeps the selected technology when a source has no matching sites', () => {
    const o = overview({ technology: 'gtm', source: 'empty' });
    expect(o.filters.technology).toBe('gtm');
    const $ = load(techPage(o));
    expect($('h1').text()).toContain('Google Tag Manager');
    expect($('.empty').text()).toContain('沒有符合條件');
    expect($('.subnav a').first().attr('href')).toBe('/tech/?source=empty');
  });
  it('offers all sites and keeps that view when clearing result filters', () => {
    expect(load(techPage(overview(), 'sites'))('#tech-sites').length).toBe(1);
    const $ = load(techPage(overview({ status: 'blocked' })));
    const clear = $('a').filter((_, a) => $(a).text() === '全部結果');
    expect(clear.attr('href')).toBe('/tech/?view=sites');
  });

  it('keeps the source and technology together when following a site tag', () => {
    const data = techOverview(['example.tw'], new Map(), records, new Map([['list', new Set(['example.tw'])]]), { source: 'list' });
    const $ = load(techPage(data, 'sites'));
    expect($('#tech-sites a.tag').attr('href')).toBe('/tech/?source=list&technology=gtm&view=sites');
    expect($('a[href="/api/v1/tech?source=list&view=sites"]').length).toBe(1);
  });
  it('offers a lookup when no sites have evidence and avoids an undefined proportion', () => {
    const $ = load(techPage(overview({ source: 'empty' })));
    expect($('.tech-lookup-row').text()).toContain('暫時無法計算比例');
    expect($('.tech-lookup input[name=domain]').length).toBe(1);
  });
  it('distinguishes an empty installation from an empty result and offers a next step', () => {
    const initial = load(techPage(techOverview([], new Map(), new Map(), new Map(), {})));
    expect(initial('[data-tech-empty]').text()).toContain('還沒有技術資料');
    expect(initial('[data-tech-empty] a').attr('href')).toBe('/watch/');
    expect(initial('[data-tech-search]')).toHaveLength(0);
    const filtered = load(techPage(overview({ source: 'empty' })));
    expect(filtered('[data-tech-empty]').text()).toContain('沒有符合條件的技術');
    expect(filtered('[data-tech-empty] a').first().attr('href')).toBe('/tech/');
  });
  it('uses site navigation only for known domains and reserves management tabs for administrators', () => {
    const page = (known: boolean, editor: boolean) =>
      load(techDomainPage('example.tw', '範例', null, known, { loginEnabled: true, signedIn: true, editor }));
    const $ = page(true, false);
    expect($('.breadcrumbs a').last().attr('href')).toBe('/site/example.tw/');
    expect($('.subnav [aria-current=page]').text()).toBe('網站技術');
    expect($('.subnav a')).toHaveLength(3);
    expect(page(true, true)('.subnav a')).toHaveLength(5);
    expect(page(false, false)('.subnav a').first().attr('href')).toBe('/tech/');
  });
  it('distinguishes missing evidence from zero and restricts the editor action', () => {
    const viewer = { loginEnabled: true, signedIn: false };
    const record = records.get('example.tw')!;
    const blocked = load(
      techDomainPage('example.tw', null, { ...record, status: 'blocked', observedAt: null, detections: [] }, true, viewer),
    );
    expect(blocked('.stats b').eq(1).text()).toBe('—');
    expect(blocked('.tech-guidance').text()).toContain('拒絕');
    expect(blocked('.tech-actions a[href$="/manual/"]').length).toBe(0);
    expect(blocked('#tech-detections').length).toBe(0);
    const saved = load(techDomainPage('example.tw', null, { ...record, status: 'blocked' }, true, viewer));
    expect(saved('.tech-detail').text()).toContain('上次成功的結果');
    expect(saved('.stats').text()).not.toContain('HTTP');
    expect(saved('.tech-actions details:not([open])').text()).toContain('HTTP 200');
    expect(saved('#tech-detections').text()).toContain('Google Tag Manager');
    const editor = load(techDomainPage('example.tw', null, null, false, { ...viewer, signedIn: true, editor: true }));
    expect(editor('.tech-guidance').text()).toContain('不會自動檢查');
    expect(editor('.tech-actions a[href$="/manual/"]').length).toBe(1);
    expect(editor('.tech-actions form').attr('action')).toBe('/tech/example.tw/check');
  });
});

it('separates a confirmed deletion from saving and hides it before a manual record exists', () => {
  expect(load(manualTechPage('example.tw', []))('[value=delete]')).toHaveLength(0);
  const $ = load(
    manualTechPage('example.tw', [
      {
        id: 'gtm',
        name: 'Google Tag Manager',
        category: 'analytics',
        observedAt: '2026-10-26T00:00:00Z',
        sourceUrl: 'https://example.tw/',
        source: 'manual',
        version: 'unknown',
      },
    ]),
  );
  expect($('.tech-manual [value=delete]')).toHaveLength(0);
  expect($('.tech-manual + form [name=action][value=delete]').closest('form').attr('onsubmit')).toContain('confirm');
});

it.skipIf(!existsSync(chromium.executablePath()))(
  'gives a site’s technologies a line of their own on a tablet, with or without the mail column',
  async () => {
    const all = overview();
    const mailed = { ...all, sites: all.sites.map((site) => ({ ...site, dnsMail: { providers: ['google'] } })) } as unknown as typeof all;
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 768, height: 1024 } });
      for (const [html, columns] of [
        [techPage(mailed, 'sites'), 5],
        [techPage(overview({ technology: 'gtm' })), 4],
      ] as const) {
        await page.setContent(html.replace(/<link rel="stylesheet"[^>]*>/, `<style>${STYLE}</style>`));
        expect(await page.locator('#tech-sites th').count()).toBe(columns);
        const layout = await page.locator('#tech-sites').evaluate((table) => {
          const box = (selector: string) => table.querySelector(selector)!.getBoundingClientRect();
          return {
            fits: table.scrollWidth <= table.parentElement!.clientWidth,
            below: box('td.tech-tools').top >= box('td:first-child').bottom - 1,
            across: box('td.tech-tools').width / box('tbody tr').width,
            headed: box('thead').right - box('th:last-child').right,
          };
        });
        expect(layout).toMatchObject({ fits: true, below: true });
        expect(layout.across).toBeGreaterThan(0.95);
        expect(layout.headed).toBeLessThan(2);
      }
    } finally {
      await browser.close();
    }
  },
);
