import { load } from 'cheerio';
import { expect, it } from 'vitest';
import { layout, SOURCE_LABEL, sectionTabs, siteCrumbs, siteHeader, watchPage } from '../src/pages.ts';

it('keeps the traffic views separate from status and missing data', () => {
  for (const [view, label] of [
    ['report', '流量總覽'],
    ['table', '完整數據'],
  ] as const) {
    const $ = load(sectionTabs(view));
    expect(
      $('.subnav a')
        .map((_, el) => $(el).text())
        .get(),
    ).toEqual(['流量總覽', '完整數據']);
    expect($('[aria-current=page]').text()).toBe(label);
  }
  for (const [view, label] of [
    ['status', '總覽'],
    ['collection', '逐站進度'],
    ['missing', '待補資料'],
  ] as const) {
    const $ = load(sectionTabs(view));
    expect(
      $('.subnav a')
        .map((_, el) => $(el).text())
        .get(),
    ).toEqual(['總覽', '逐站進度', '待補資料']);
    expect($('[aria-current=page]').text()).toBe(label);
    const url = new URL($('.subnav a').last().attr('href')!, 'https://site.observe.tw');
    expect(url.searchParams.get('source')).toBe('all');
    expect(url.searchParams.get('needs')).toBe('report');
    const header = load(siteHeader(view));
    expect(header('.site-nav [aria-current=true]').text()).toBe('資料更新狀態');
  }
});

it('renders the shared search and mobile navigation controls, and puts the site trail above its title', () => {
  const $ = load(
    layout(
      'Example',
      {
        title: 'Example',
        breadcrumbs: siteCrumbs({ domain: 'example.com', name: 'Example' }, '相似網站'),
      },
      '',
      { nav: 'watch', search: 'a & b' },
    ),
  );
  expect($('[data-site-menu]').attr('aria-controls')).toBe('site-navigation');
  expect($('[data-site-search]').attr('aria-controls')).toBe('header-search');
  expect($('#header-search input').val()).toBe('a & b');
  expect($('.breadcrumbs a').last().attr('href')).toBe('/site/example.com/');
  expect($('.breadcrumbs [aria-current=page]').text()).toBe('相似網站');
  expect($('#main').children().first().attr('class')).toBe('breadcrumbs');
  expect($('.page-head').next().attr('class')).toBe('subnav');
});

it('shows the full watch totals, labels the public subset and safely lists skipped lines', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({
    domain: 'site' + i + '.tw',
    requester: 'manual',
    addedBy: null,
    note: null,
    requestedAt: new Date(0),
    lastSuccessAt: null,
    lastAttemptAt: null,
    lastResponseAt: null,
    failures: 0,
    lastError: null,
    latestMonth: null,
    latestVisits: null,
  }));
  const $ = load(
    watchPage({
      editor: null,
      loginEnabled: true,
      manual: rows,
      targetMonth: '202611',
      others: [
        { requester: 'blog', domains: 19 },
        { requester: 'tag', domains: 48 },
      ],
      list: {
        requester: 'tag',
        rows: rows.map((row, i) => ({
          ...row,
          latestMonth: ['202611', '202610', '202512'][i] ?? null,
          latestVisits: i < 3 ? 100 : null,
          lastSuccessAt: new Date(),
        })),
      },
      totals: { manual: 57, list: 48 },
      flash: '已加入 2 個網域，1 行略過。',
      skipped: ['bad <img>'],
    }),
  );
  expect(
    $('.manage-sources a')
      .toArray()
      .map((a) => $(a).text()),
  ).toEqual(['手動追蹤 57', '媒體 48', '部落格 19']);
  expect($('.manage-sources [aria-current]').attr('href')).toBe('/watch/?list=tag');
  expect($('#manual-watches')).toHaveLength(0);
  expect(
    $('#source-watches .compact-state')
      .slice(0, 4)
      .toArray()
      .map((c) => $(c).text()),
  ).toEqual(['已有 11 月', '仍為 10 月', '仍為 2025/12', '尚無資料']);
  expect($('#source-watches .watch-brief.late')).toHaveLength(2);
  expect($('#source-watches').text()).not.toContain('已更新');
  expect($('#list [href*="unupdated"]').attr('href')).toBe('/status/collection/?unupdated=1');
  expect($('.watch-scope').first().text()).toContain('公開頁顯示前 30 個');
  expect($('.watch-skipped li').text()).toBe('bad <img>');
  expect($('.watch-skipped img')).toHaveLength(0);
  expect($('.flash.is-warn')).toHaveLength(1);
  expect(SOURCE_LABEL.blog).toBe('部落格');
});
