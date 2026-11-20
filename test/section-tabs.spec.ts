import { load } from 'cheerio';
import { expect, it } from 'vitest';
import { layout, sectionTabs, siteCrumbs, siteHeader } from '../src/pages.ts';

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
    ['status', '更新狀態'],
    ['missing', '尚未有資料'],
  ] as const) {
    const $ = load(sectionTabs(view));
    expect(
      $('.subnav a')
        .map((_, el) => $(el).text())
        .get(),
    ).toEqual(['更新狀態', '尚未有資料']);
    expect($('[aria-current=page]').text()).toBe(label);
    const url = new URL($('.subnav a').last().attr('href')!, 'https://site.observe.tw');
    expect(url.searchParams.get('source')).toBe('none');
    expect(url.searchParams.get('state')).toBe('all');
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
