import { BRAND, BRAND_HEAD } from './brand.ts';
import type { MonthCoverage } from './coverage.ts';
import { TAG_LIMIT, type TagItem } from './crowd.ts';
import { type CruxRank, cruxLabel } from './crux.ts';
import { DOMAIN_DISPLAY_SCRIPT, displayDomainText } from './domain-display.ts';
import { proUrl } from './manual.ts';
import { breakdownFields, breakdownTotals, reportedPercentText } from './manual-breakdowns.ts';
import { type ranking, shiftMonth } from './metrics.ts';
import type { RadarPeriod } from './radar.ts';
import type { WatchRow } from './requests.ts';
import { type Candidate, type SimilarListing, taiwanClue } from './similarsites.ts';
import type { TrafficChannel, TrafficProfile } from './similarweb.ts';
import type { QueueEntry, serviceStatus } from './status.ts';
import { STYLE_HREF, TABLES_HREF } from './style.ts';
import { taiwanVisits } from './taiwan-estimate.ts';
import { THEME_SCRIPT, THEME_TOGGLE } from './theme.ts';
import type { TopicOverview, TopicTraffic } from './topics.ts';
import { limitedTraffic, limitRows, trafficNumber, twoDigits, visibleChannel } from './traffic-access.ts';
import { verificationText, type WatchRequests } from './watch-requests.ts';

// Server-rendered pages in the report's design (style.css). Every page has the
// same shape: the site header, a page head (title, one-line description, page
// actions), an optional toolbar of filters, then sections of sortable tables
// (tables.js). No client framework.

export const html = (value: unknown) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

export const displayHtml = (value: unknown) => html(displayDomainText(value));

const monthLabel = (m: string) => `${m.slice(0, 4)}/${m.slice(4)}`;
const monthLong = (m: string) => `${m.slice(0, 4)} 年 ${Number(m.slice(4))} 月`;
const pct = (n: number | null, digits = 1) => (n === null ? '' : `${trafficNumber(n * 100, digits)}%`);
/** Up/down carry ▲▼ as well as color. */
const signed = (n: number | null) =>
  n === null
    ? ''
    : Math.abs(n) <= 0.0005
      ? '<span class="delta na">持平</span>'
      : `<span class="delta ${n < 0 ? 'down' : 'up'}">${n < 0 ? '▼' : '▲'}${pct(Math.abs(n))}</span>`;
/** A figure nobody has reported: never blank, which could pass for zero or for a page still loading. */
export const UNKNOWN = '<span class="unknown" title="未知，不是 0">—</span>';
/** A cell whose sort value differs from what it shows (tables.js sorts by data-v). */
export const sortCell = (cls: string, value: number | string | null, shown: string) =>
  `<td class="${cls}"${value === null ? '' : ` data-v="${html(value)}"`}>${shown || (/\bnum\b/.test(cls) ? UNKNOWN : '')}</td>`;
/**
 * Visits at four significant digits: a whole number under a thousand, then k
 * below a million, m below ten billion and b beyond (437, 12.34k, 757.3m,
 * 4031m, 12.34b). Takes millions, as visits are stored.
 */
export function visitParts(millions: number): [string, string] {
  const n = limitedTraffic() ? twoDigits(millions * 1e6) : millions * 1e6;
  const [v, unit] = n >= (limitedTraffic() ? 1e9 : 1e10) ? [n / 1e9, 'b'] : n >= 1e6 ? [n / 1e6, 'm'] : n >= 1e3 ? [n / 1e3, 'k'] : [n, ''];
  if (limitedTraffic()) return [String(twoDigits(v)), unit];
  if (!unit) return [String(Math.round(v)), ''];
  const r = Number(v.toPrecision(4));
  return [r.toFixed(r >= 1000 ? 0 : 3 - Math.floor(Math.log10(r))), unit];
}
/** Visits with a muted unit, for tables and cards; empty when unknown. */
export const vol = (millions: number | null) => {
  if (millions === null) return '';
  const [v, unit] = visitParts(millions);
  return unit ? `${v}<span class="unit">${unit}</span>` : v;
};
/** Visits as plain text, for titles, tooltips and form values. */
export const volText = (millions: number | null) => (millions === null ? '' : visitParts(millions).join(''));
/**
 * 台灣造訪量, marked where it is not Similarweb's own figure: 「≈」 an estimate (the editors' 1/N or an earlier
 * month's share), 「<」 a ceiling from Similarweb's other top countries.
 */
const TAIWAN_BASIS: Record<string, string> = {
  override: '本月設定的台灣占比',
  manual: '管理員在試算表以 1/N 估算的台灣占比',
  history: '沿用這個網站較早月份的台灣占比',
  bound: 'Similarweb 前 5 大國家沒有台灣：台灣占比不會超過第 5 名，也不會超過 100% 減前 5 名，這是上限',
};
export const taiwanVisitsCell = (s: {
  taiwanVisits: number | null;
  taiwanShareUsed: number | null;
  taiwanBasis: string | null;
  taiwanCapped: boolean;
}) => {
  if (s.taiwanVisits === null) return sortCell('num', null, '');
  const basis = s.taiwanBasis ? TAIWAN_BASIS[s.taiwanBasis] : undefined;
  if (!basis) return volCell(s.taiwanVisits);
  const share = s.taiwanShareUsed === null ? '' : `（占比 ${trafficNumber(s.taiwanShareUsed * 100, s.taiwanShareUsed < 0.1 ? 2 : 1)}%）`;
  const note = `${basis}${share}${s.taiwanCapped ? '；原本的估算超過這個上限，已改用上限' : ''}`;
  return sortCell(
    'num',
    s.taiwanVisits,
    `<button type="button" class="estimate" data-why="${html(note)}">${s.taiwanBasis === 'bound' ? '&lt;' : '≈'}${vol(s.taiwanVisits)}</button>`,
  );
};
/** A visits cell, sorted by the number rather than its text. */
const volCell = (millions: number | null, empty = '') => sortCell('num', millions, vol(millions) || empty);
/** 2026/12/07: every date two digits, so columns line up and read alike. */
const FULL_DATE = { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' } as const;
export const tw = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('zh-TW', { ...FULL_DATE, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }) : '';
export const twDate = (iso: string) => new Date(iso).toLocaleDateString('zh-TW', FULL_DATE);

export type Nav = 'report' | 'table' | 'collection' | 'topics' | 'tech' | 'status' | 'watch' | 'discover' | 'sites' | null;
/** The header holds the main pages; the ranking's two views are tabs above its title (sectionTabs). */
const NAV: Array<[string, string, Nav[]]> = [
  ['/', '流量排行', ['report', 'table']],
  ['/tag/', '標籤概況', ['topics']],
  ['/tech/', '網站技術', ['tech']],
  ['/status/', '資料更新狀態', ['status', 'collection']],
  ['/watch/', '追蹤網域', ['watch', 'discover']],
];
const SECTIONS: Array<[string, Array<[Exclude<Nav, null>, string, string]>]> = [
  [
    '追蹤網域',
    [
      ['watch', '/watch/', '追蹤名單'],
      ['discover', '/discover/', '發掘候選'],
    ],
  ],
  [
    '流量排行',
    [
      ['report', '/', '流量總覽'],
      ['table', '/table/', '完整數據'],
    ],
  ],
  [
    '資料更新狀態',
    [
      ['status', '/status/', '總覽'],
      ['collection', '/status/collection/', '逐站資料'],
    ],
  ],
];
const NOTICE_ICON = {
  ok: '<path d="m5 12 4 4L19 6"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8v.01"/>',
  warn: '<path d="M12 4 3 19h18L12 4ZM12 10v4M12 16.5v.01"/>',
  error: '<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6M15 9l-6 6"/>',
};
/** A message about what just happened or what a reader needs to know. `body` is HTML; errors are announced at once. */
export const notice = (kind: keyof typeof NOTICE_ICON, body: string, attributes = '') =>
  `<p class="flash is-${kind}" role="${kind === 'error' ? 'alert' : 'status'}"${attributes}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${NOTICE_ICON[kind]}</svg><span>${body}</span></p>`;
export const pills = (label: string, links: Array<[string, string, boolean]>) =>
  `<nav class="subnav" aria-label="${label}">${links
    .map(([href, text, on]) => `<a href="${href}"${on ? ' aria-current="page"' : ''}>${text}</a>`)
    .join('')}</nav>`;
/** The pages of the section `nav` belongs to, as pills; empty for a page outside the sections. */
export const sectionTabs = (nav: Nav) => {
  const section = SECTIONS.find(([, pages]) => pages.some(([key]) => key === nav));
  return section
    ? pills(
        section[0],
        section[1].map(([key, href, text]) => [href, text, key === nav]),
      )
    : '';
};
const FOOTER_NAV: Array<[string, Array<[Nav, string, string]>]> = [
  [
    '資料與狀態',
    [
      ['status', '/status/', '資料更新狀態'],
      ['watch', '/watch/', '追蹤網域'],
      [null, '/api/', 'API'],
    ],
  ],
  ['管理', [['sites', '/sites/', '網站與標籤管理']]],
];
const SHEET_URL = 'https://docs.google.com/spreadsheets/d/1B5RsSVZSrjKSUFDFZ-2VVlU3-tpTN49J1YzLGOohalM/edit';
export interface Masthead {
  title: string;
  /** One line on what the page is for (HTML). */
  dek?: string;
  /** What a reader does with this page, beside the title: edit, download. */
  actions?: string;
  /** This page's data as JSON (an escaped href), linked beside the method note for developers. */
  json?: string;
  /** Filters under the title, in one row. */
  toolbar?: string;
  /** Tabs under the title; defaults to the page's section. */
  tabs?: string;
  breadcrumbs?: ReadonlyArray<readonly [label: string, href?: string]>;
}

export type SiteTab = 'overview' | 'similar' | 'tech' | 'edit' | 'manual';
/** The pages of one site an editor moves between: its data, its name and tags, and months entered by hand. */
export const siteTabs = (domain: string, current: SiteTab, editor = true) =>
  pills(
    '網站頁面',
    (
      [
        ['overview', '', '流量資料', false],
        ['similar', 'similar/', '相似網站', false],
        ['tech', '', '網站技術', false],
        ['edit', 'edit/', '名稱與標籤', true],
        ['manual', 'manual/', '人工補登', true],
      ] as const
    )
      .filter(([, , , editorOnly]) => editor || !editorOnly)
      .map(([key, path, label]) => [key === 'tech' ? `/tech/${html(domain)}/` : `/site/${html(domain)}/${path}`, label, key === current]),
  );

export function siteCrumbs(site: { domain: string; name: string }, leaf?: string): NonNullable<Masthead['breadcrumbs']> {
  return leaf ? [['流量排行', '/'], [site.name, `/site/${site.domain}/`], [leaf]] : [['流量排行', '/'], [site.name]];
}

function breadcrumbs(crumbs?: Masthead['breadcrumbs']) {
  // A section's own views are its tabs, which already say where the reader is.
  const trail = crumbs ?? [];
  if (!trail.length) return '';
  return `<nav class="breadcrumbs" aria-label="麵包屑"><ol>${trail
    .map(
      ([label, href], index) =>
        `<li>${index ? '<span aria-hidden="true">/</span>' : ''}${href ? `<a href="${html(href)}">${displayHtml(label)}</a>` : `<span aria-current="page">${displayHtml(label)}</span>`}</li>`,
    )
    .join('')}</ol></nav>`;
}

const navLink = (nav: Nav, [key, href, label]: [Nav, string, string]) =>
  `<a href="${href}"${key && key === nav ? ' class="on" aria-current="page"' : ''}>${label}</a>`;

const HEADER_SCRIPT = `<script>
(() => {
  const header = document.currentScript.previousElementSibling;
  const menu = header.querySelector('[data-site-menu]');
  const search = header.querySelector('[data-site-search]');
  const nav = header.querySelector('.site-nav');
  const input = header.querySelector('.site-search input');
  const set = (button, open) => {
    button.setAttribute('aria-expanded', String(open));
    button.setAttribute('aria-label', open ? button.dataset.close : button.dataset.open);
  };
  const open = (button) => button.getAttribute('aria-expanded') === 'true';
  for (const button of [menu, search]) {
    button.hidden = false;
    button.addEventListener('click', () => {
      const next = !open(button);
      set(button === menu ? search : menu, false);
      set(button, next);
      if (button === search && next) input.focus();
    });
  }
  document.addEventListener('pointerdown', (event) => {
    if (!menu.contains(event.target) && !nav.contains(event.target)) set(menu, false);
    if (!search.contains(event.target) && !input.form.contains(event.target)) set(search, false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const button = [menu, search].find(open);
    if (!button) return;
    event.preventDefault();
    set(button, false);
    button.focus();
  });
  matchMedia('(min-width: 1024px)').addEventListener('change', () => {
    for (const button of [menu, search]) set(button, false);
  });
})();
</script>`;

const headerIcon = (path: string) =>
  `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="${path}"/></svg>`;

export function siteHeader(nav: Nav, search = '') {
  const close = headerIcon('M6 6l12 12M6 18L18 6');
  return `<a class="skip-link" href="#main">跳至主要內容</a><header class="site"><div class="wrap site-inner"><a class="brand" href="/" aria-label="網站雷達首頁">${BRAND}</a><nav class="site-nav" id="site-navigation" aria-label="主要導覽"><div>${NAV.map(
    ([href, label, keys]) => `<a href="${href}"${nav && keys.includes(nav) ? ' class="on" aria-current="true"' : ''}>${label}</a>`,
  ).join(
    '',
  )}</div></nav><button class="header-control" data-site-search data-open="搜尋網站" data-close="關閉網站搜尋" type="button" aria-label="搜尋網站" aria-expanded="false" aria-controls="header-search" hidden>${searchIcon}${close}</button>
<form id="header-search" class="site-search search-field" action="/search/" method="get" role="search" aria-label="全站網站搜尋"><input type="search" name="q" value="${html(search)}" aria-label="搜尋網站名稱或網域" placeholder="搜尋網站" autocomplete="off" maxlength="500" required><button type="submit" aria-label="搜尋">${searchIcon}</button></form><div class="site-tools">${THEME_TOGGLE}<span class="who"><!--who--></span></div><button class="header-control" data-site-menu data-open="開啟導覽選單" data-close="關閉導覽選單" type="button" aria-label="開啟導覽選單" aria-expanded="false" aria-controls="site-navigation" hidden>${headerIcon('M4 6h16M4 12h16M4 18h16')}${close}</button></div></header>${HEADER_SCRIPT}`;
}

export const TRAFFIC_METHOD = `<p>流量是 Similarweb 對整個網域的每月造訪估算（公開資料兩位有效數字，管理員可查看完整資料；其他使用者每次篩選最多顯示 30 個網站）；不是 page views 或不重複讀者。搜尋S＝造訪 × 自然搜尋占比（不含付費搜尋），AI＝造訪 × GenAI 導流占比，與 GeneHong「<a href="${SHEET_URL}">Similar Web</a>」試算表的算法相同。</p>
<p>逐站數據來源見<a href="/status/collection/">逐站資料</a>。未知渠道保留空白。Similarweb 回傳 0 代表那個月沒有估算（小網站，或它不單獨計算的子網域如 tw.news.yahoo.com），視同沒有資料，不當成 0 次造訪。搜尋與 AI 占比只提供抓取時最新一個月，缺少的月份不推算；試算表中的 Ahrefs 搜尋數字與 A/S 比值不在本站資料範圍內。</p>
<p>管理員可指定單一網站、單一月份的台灣占比，優先用於台灣造訪與導流估算，原始國家資料保留。排行中 ⚠ 表示兩期採用的台灣占比相差至少 10 個百分點。</p>
<p>Cloudflare Radar 是依 1.1.1.1 DNS 查詢的全球熱門排名：前 100 名才有名次，其餘只有「前 N 名」級距，不能換算成造訪量。</p>
<p>Chrome 台灣是 Google <a href="https://developer.chrome.com/docs/crux">Chrome UX Report</a> 的台灣熱門度級距（前 1 千、5 千、1 萬、5 萬名…），依台灣 Chrome 使用者（開啟使用統計者）的造訪次數排名，每月第二個星期二前後發布上個月的資料。它只有級距、按網址分開計算，同一網域取各子網域中最好的名次；不能換算成造訪量，也不含其他瀏覽器。Similarweb 沒有資料的網站，可先以它比較熱門程度。</p>
`;

/** One part of a page's method note, titled after the section of the page it explains. */
export const methodPart = (title: string, inner: string) => `<h3>${title}</h3>${inner}`;

export function siteFooter(nav: Nav = null, method = '', json = '', plain = false) {
  return `${
    plain
      ? ''
      : `<div class="wrap"><div class="page-foot"><details class="method" id="method"><summary>資料來源與算法</summary>
${method || TRAFFIC_METHOD}
</details>${json ? `<a class="data-link" href="${json}">JSON 格式</a>` : ''}</div></div>`
  }
<footer class="site-footer"><div class="wrap"><div class="footer-main"><div class="footer-about"><a class="brand" href="/">${BRAND}</a><p>台灣網站每月的 Similarweb 造訪估算、搜尋與 AI 導流，以及 Cloudflare Radar 與 Chrome UX Report 熱門度。</p></div><nav class="footer-nav" aria-label="其他頁面">${FOOTER_NAV.filter(
    ([title]) => title !== '管理' || !limitedTraffic(),
  )
    .map(([title, links]) => `<div><h2>${title}</h2>${links.map((n) => navLink(nav, n)).join('')}</div>`)
    .join(
      '',
    )}<div><h2>資料來源</h2><a href="${SHEET_URL}" rel="noopener">GeneHong 試算表 ↗</a><a href="https://radar.cloudflare.com/" rel="noopener">Cloudflare Radar ↗</a><a href="https://developer.chrome.com/docs/crux" rel="noopener">Chrome UX Report ↗</a></div></nav></div><div class="footer-bottom"><span>網站雷達 · 數字為估算值，僅供比較參考</span><a href="#">回到頂端 ↑</a></div></div></footer>`;
}

const TIP_SCRIPT = `<script>
(() => {
  const tip = document.createElement('div');
  tip.className = 'tip';
  document.body.append(tip);
  const show = (e) => {
    const el = e.target.closest && e.target.closest('[data-tip]');
    if (!el) return tip.classList.remove('show');
    tip.textContent = el.dataset.tip;
    tip.classList.add('show');
    tip.style.left = Math.max(8, Math.min(e.clientX + 12, innerWidth - tip.offsetWidth - 8)) + 'px';
    tip.style.top = Math.max(8, e.clientY - tip.offsetHeight - 10) + 'px';
  };
  document.addEventListener('pointermove', show);
  document.addEventListener('pointerdown', show);
  document.addEventListener('scroll', () => tip.classList.remove('show'), { passive: true });
})();
</script>`;

/**
 * The site card, ported from tag.observe.tw's MediaHoverLink: hovering or focusing a [data-card] opens a card under
 * it (above it when there is no room) with the site's name and domain, and leaving closes it. On touch the first tap
 * opens the card with a link to the site's page and a second tap follows the element's own link, so a reader never
 * has to guess. Escape, scrolling, resizing or tapping elsewhere close it.
 */
export const SITE_CARD_SCRIPT = `<script>
(() => {
  const card = document.createElement('div');
  card.className = 'site-card';
  card.id = 'site-card';
  card.hidden = true;
  document.body.append(card);
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  let anchor = null;
  let touch = false;
  const place = () => {
    if (!anchor) return;
    const trigger = anchor.getBoundingClientRect();
    const bounds = card.getBoundingClientRect();
    card.style.left = Math.max(12, Math.min(trigger.left + (trigger.width - bounds.width) / 2, innerWidth - bounds.width - 12)) + 'px';
    card.style.top = Math.max(12, trigger.bottom + bounds.height + 12 <= innerHeight ? trigger.bottom + 6 : trigger.top - bounds.height - 6) + 'px';
  };
  const open = (el, tapped) => {
    const d = el.dataset;
    const name = window.displayDomainText(d.cardName || d.card);
    card.innerHTML = '<strong>' + esc(name) + '</strong>' + (d.cardName ? '<span class="muted">' + esc(window.displayDomainText(d.card)) + '</span>' : '') +
      (d.cardNote ? '<span class="note">' + esc(window.displayDomainText(d.cardNote)) + '</span>' : '') +
      (tapped && d.cardHref ? '<a class="go" href="' + esc(d.cardHref) + '">前往' + esc(name) + '網站頁 →</a>' : '');
    card.setAttribute('role', tapped ? 'dialog' : 'tooltip');
    card.classList.toggle('tapped', tapped);
    if (anchor && anchor !== el) anchor.removeAttribute('aria-describedby');
    anchor = el;
    el.setAttribute('aria-describedby', 'site-card');
    card.hidden = false;
    place();
  };
  const close = () => {
    if (anchor) anchor.removeAttribute('aria-describedby');
    anchor = null;
    card.hidden = true;
  };
  const target = (e) => e.target instanceof Element && e.target.closest('[data-card]');
  document.addEventListener('pointerover', (e) => {
    const el = e.pointerType !== 'touch' && target(e);
    if (el && el !== anchor) open(el, false);
  });
  document.addEventListener('pointerout', (e) => {
    if (e.pointerType !== 'touch' && anchor && !anchor.contains(e.relatedTarget)) close();
  });
  document.addEventListener('focusin', (e) => {
    const el = !touch && target(e);
    if (el) open(el, false);
    else if (!card.contains(e.target)) close();
  });
  document.addEventListener('pointerdown', (e) => {
    touch = e.pointerType === 'touch';
    if (anchor && !anchor.contains(e.target) && !card.contains(e.target)) close();
  });
  document.addEventListener('keydown', (e) => {
    touch = false;
    if (e.key === 'Escape') close();
  });
  // On touch the first tap shows the card and a second tap follows the link.
  document.addEventListener('click', (e) => {
    if (card.contains(e.target)) return close();
    const el = target(e);
    if (!el) return;
    if (touch && anchor !== el && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      open(el, true);
    } else close();
  });
  addEventListener('scroll', (e) => card.contains(e.target) || close(), true);
  addEventListener('resize', close);
})();
</script>`;

/** Lets the stylesheet collapse long chip rows only when the script that expands them will run. */
export const JS_FLAG = "<script>document.documentElement.classList.add('js')</script>" + THEME_SCRIPT + DOMAIN_DISPLAY_SCRIPT;

export function layout(
  title: string,
  head: Masthead,
  body: string,
  {
    nav = null,
    tips = false,
    method = '',
    search = '',
    plain = false,
  }: { nav?: Nav; tips?: boolean; method?: string; search?: string /** A page without data has no method note. */; plain?: boolean } = {},
) {
  return `<!doctype html><html lang="zh-Hant-TW"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${displayHtml(title)}｜網站雷達</title>${BRAND_HEAD}<link rel="stylesheet" href="${STYLE_HREF}">${JS_FLAG}<script src="${TABLES_HREF}" defer></script></head><body>
${siteHeader(nav, search)}
<main class="wrap" id="main">${breadcrumbs(head.breadcrumbs)}<div class="page-head"><div><h1>${displayHtml(head.title)}</h1>${head.dek ? `<p class="dek">${head.dek.replace(/。$/, '')}</p>` : ''}</div>${
    head.actions ? `<div class="page-actions">${head.actions}</div>` : ''
  }</div>${head.tabs ?? sectionTabs(nav)}${head.toolbar ? `<div class="toolbar">${head.toolbar}</div>` : ''}
${body}</main>
${siteFooter(nav, method, head.json, plain)}
${tips ? TIP_SCRIPT : ''}${SITE_CARD_SCRIPT}</body></html>`;
}

export const section = (title: string, inner: string, extra = '') => `<section class="block"${extra}><h2>${title}</h2>${inner}</section>`;

/** Descriptive cells show their full text and wrap inside a `.prose-cell`. */
export const tableDescription = (text: string) => html(text);

/** One list of the month's sites, asked two ways: the four figures a report needs, or every field collection looks for. */
export const fieldScope = (month: string, scope: 'report' | 'all', fields: { report: number; all: number }, q = '') => {
  const search = q ? `&q=${encodeURIComponent(q)}` : '';
  return toggle('檢查', [
    [
      `報表 ${fields.report} 欄`,
      `/status/collection/?month=${month}&view=report&source=all&needs=report${search}`,
      scope === 'report',
      '造訪量、搜尋、AI 與台灣占比',
    ],
    [`全部 ${fields.all} 欄`, `/status/collection/?month=${month}&view=collection${search}`, scope === 'all', '另含其他來源與互動資料'],
  ]);
};
/** Nothing to list: why, and the one or two things that help. `actions` holds links, the main one as `a.button`. */
export const emptyState = (title: string, why = '', actions = '', id = '') =>
  `<div class="empty"${id ? ` id="${id}"` : ''}><strong>${title}</strong>${why ? `<p>${why}</p>` : ''}${actions ? `<p class="empty-actions">${actions}</p>` : ''}</div>`;
/** Server-sorted tables keep their order when the browser appends rows. */
export const table = (
  head: string,
  rows: string,
  empty: string,
  cols: number,
  id = '',
  {
    sortable = true,
    pin = true,
    className = '',
    stack = cols > 2,
    phoneRows,
    order,
  }: {
    sortable?: boolean;
    pin?: boolean;
    className?: string;
    /** On phones, show each row as a list entry instead of scrolling sideways. */ stack?: boolean;
    /** Rows per batch on phones. */ phoneRows?: number;
    /** The page's own order in words, for the phone's sort menu: 「加入時間新到舊」. */ order?: string;
  } = {},
) =>
  // No rows: the reason stands alone, without headings over nothing. `empty` is an emptyState() or one line.
  !rows && empty
    ? empty.startsWith('<div class="empty"')
      ? empty
      : emptyState(empty)
    : `<div class="scroll"><table${order ? ` data-order="${html(order)}"` : ''}${sortable ? ' data-sortable' : ''}${pin ? '' : ' data-pin="none"'}${phoneRows ? ` data-phone-rows="${phoneRows}"` : ''}${stack || className ? ` class="${html([stack ? 'stack' : '', className].filter(Boolean).join(' '))}"` : ''}${id ? ` id="${id}"` : ''}><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
export interface Chip {
  /** Where a click leads: the next state of this chip. */
  href: string;
  text: string;
  count?: number;
  on: boolean;
  /** Left out of the list (tags only); shown in red with a minus sign. */
  excluded?: boolean;
  /** What the next click does, as a tooltip. */
  hint?: string;
  /** Takes a chosen or excluded tag away again; the chip then says 只看 or 不含. */
  drop?: string;
}
/**
 * One row of filter chips like tag.observe.tw/media/: 「全部…」 first, then each
 * value with its count. Past `visible` values the rest fold behind 「更多」
 * (tables.js); chosen and excluded ones move to the front so they always show.
 */
export function chipRow(label: string, all: Omit<Chip, 'count'>, items: Chip[], visible = 15) {
  const chip = (c: Chip | Omit<Chip, 'count'>, extra = false) => {
    if (!c.drop) return plain(c, extra);
    const word = c.excluded ? '不含' : '只看';
    return `<span class="chip-unit chosen${c.excluded ? ' excluded' : ''}"><a class="chip-filter" href="${c.href}" aria-current="true"${c.hint ? ` title="${c.hint}"` : ''}>${word} ${c.text}${'count' in c && c.count !== undefined ? ` <span>${c.count.toLocaleString('en-US')}</span>` : ''}</a><a class="chip-drop" href="${c.drop}" aria-label="取消${word} ${c.text}">✕</a></span>`;
  };
  const plain = (c: Chip | Omit<Chip, 'count'>, extra = false) =>
    `<a class="chip-filter${extra ? ' extra' : ''}${c.excluded ? ' excluded' : ''}" href="${c.href}"${c.on ? ' aria-current="true"' : ''}${
      c.hint ? ` title="${c.hint}"` : ''
    }>${c.excluded ? '−' : ''}${c.text}${'count' in c && c.count !== undefined ? ` <span>${c.count.toLocaleString('en-US')}</span>` : ''}</a>`;
  const hidden = items.length - visible;
  const chosen = (c: Chip) => c.on || !!c.excluded;
  const ordered = hidden > 0 ? [...items.filter(chosen), ...items.filter((c) => !chosen(c))] : items;
  return `<nav class="chip-row" aria-label="${label}">${chip(all)}${ordered.map((c, i) => chip(c, i >= visible && !chosen(c))).join('')}${
    hidden > 0
      ? `<button type="button" class="chip-more" data-chip-more data-more="更多（+${hidden}）" data-less="收合">更多（+${hidden}）</button>`
      : ''
  }</nav>`;
}
/** A two- or three-way switch of plain links (works without JavaScript): [text, href, on, tooltip]. */
export const toggle = (label: string, options: Array<[string, string, boolean, string]>) =>
  `<nav class="seg" aria-label="${label}"><span>${label}</span>${options
    .map(([text, href, on, hint]) => `<a href="${html(href)}" title="${html(hint)}"${on ? ' aria-current="true"' : ''}>${text}</a>`)
    .join('')}</nav>`;

const searchIcon =
  '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>';
/** A search box that hides the rows of one table that do not match. */
const tableSearch = (target: string, label: string) =>
  `<label class="search-field">${searchIcon}<input type="search" data-table-filter="${target}" aria-label="${label}" placeholder="${label}" autocomplete="off"></label>`;
export const domainSearch = (value = '', button = '搜尋') =>
  `<div class="domain-search"><label class="search-field">${searchIcon}<input type="search" name="q" value="${html(value)}" aria-label="搜尋網站名稱或網域" placeholder="搜尋網站名稱或網域" autocomplete="off" maxlength="500"></label><button type="submit">${html(button)}</button></div>`;
export const unupdatedFilter = (checked = false, submitOnChange = false) =>
  `<label class="unupdated-filter" title="所選月份的「最新更新」欄為空白"><input type="checkbox" name="unupdated" value="1"${checked ? ' checked' : ''}${submitOnChange ? ' onchange="this.form.requestSubmit()"' : ''}> 尚未更新</label>`;
export const tagLinks = (topics: string[], href: (t: string) => string, active: string[] = []) =>
  `<span class="tags">${topics
    .toSorted((a, b) => Number(active.includes(b)) - Number(active.includes(a)))
    .map((t) => `<a class="tag" href="${href(t)}">${html(t)}</a>`)
    .join('')}</span>`;
/** A hue from the domain, so sites without an icon get their own colour on the letter tile rather than all looking alike. */
const tileHue = (domain: string) => [...domain].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
/** What the site card (SITE_CARD_SCRIPT) shows for a site: its name, its domain, a note and where its page is. */
const cardData = (domain: string, name = domain, { note = '', href = `/site/${domain}/` }: { note?: string; href?: string } = {}) =>
  ` data-card="${html(domain)}"${name.trim() && name.trim() !== domain ? ` data-card-name="${displayHtml(name.trim())}"` : ''}${
    note ? ` data-card-note="${html(note)}"` : ''
  }${href ? ` data-card-href="${html(href)}"` : ''}`;
/**
 * The site's icon (/icon/), or the first letter of its name where it has none. Hovering it opens the site card with
 * the name and domain; pass `titled: false` where the surrounding element already has its own card or tooltip.
 */
export const favicon = (domain: string, name: string, { titled = true }: { titled?: boolean } = {}) =>
  `<span class="favicon" data-letter="${html([...displayDomainText(name).trim()][0]?.toUpperCase() ?? '')}" style="--hue:${tileHue(domain)}"${
    titled ? cardData(domain, name) : ''
  } aria-hidden="true"><img src="/icon/${html(domain)}?v=2" alt="" width="16" height="16" loading="lazy" onerror="this.remove()"></span>`;
/**
 * A site shown by its logo alone, for places where its name would be too small to read: the name, the domain and
 * any note go in the tooltip. Untracked sites have no page, so they are not links and get a dashed edge.
 */
export const logoChip = (
  domain: string,
  { note = '', tracked = true, name = '' }: { note?: string; tracked?: boolean; name?: string } = {},
) => {
  const title = `${displayDomainText(domain)}${note ? `・${note}` : ''}${tracked ? '' : '（本站尚未追蹤）'}`;
  const card = cardData(domain, domain, {
    note: `${note}${note && !tracked ? '・' : ''}${tracked ? '' : '本站尚未追蹤'}`,
    href: tracked ? undefined : '',
  });
  const inner = `${favicon(domain, name || domain, { titled: false })}${name ? `<span class="logo-name">${displayHtml(name)}</span>` : ''}`;
  return tracked
    ? `<a class="logo-chip" href="/site/${html(domain)}/"${card} aria-label="${displayHtml(title)}">${inner}</a>`
    : `<span class="logo-chip untracked"${card} role="img" aria-label="${displayHtml(title)}">${inner}</span>`;
};
/** The site's logo and name; `stacked` puts the domain under the name instead of beside it. */
export const siteCell = (domain: string, name: string, extra = '', stacked = false) => {
  const link = `<a class="site-name" href="/site/${html(domain)}/" title="${displayHtml(name)} · ${displayHtml(domain)}">${displayHtml(name)}</a>`;
  const domainText = domain !== name ? `<span class="site-domain table-lead-extra">${displayHtml(domain)}</span>` : '';
  return `<td class="l" data-v="${displayHtml(name)}"><span class="site-identity${stacked ? ' stacked' : ''}">${favicon(domain, name)}${
    stacked ? `<span class="site-lines">${link}${domainText}</span>` : `${link}${domainText}`
  }${extra}</span></td>`;
};

export function rankingPage(
  month: string,
  months: string[],
  topics: Array<{ topic: string; sites: number }>,
  topic: string | null,
  list: ReturnType<typeof ranking>,
  source: string | null = null,
  sources: Array<{ requester: string; domains: number }> = [],
  exclude: string[] = [],
  {
    from = null,
    show = 'share',
    unit = 'share',
    coverage,
    total = list.length,
  }: {
    coverage?: MonthCoverage /** Matching sites before the public limit. */;
    total?: number;
    from?: string | null;
    show?: 'share' | 'change';
    unit?: 'share' | 'count' | 'tw';
  } = {},
) {
  // Choosing a value reloads the page; the button is there for browsers without JavaScript.
  const select = (name: string, label: string, options: string) =>
    `<label class="select-field"><span>${label}</span><select form="table-form" name="${name}" onchange="this.form.submit()">${options}</select></label>`;
  // Month and search sit in one row; tags and sources are chip rows of plain links, keeping the other choices.
  const tableHref = (q: {
    topic?: string | null;
    source?: string | null;
    exclude?: string[];
    unit?: 'share' | 'count' | 'tw';
    show?: 'share' | 'change';
  }) => {
    const p = new URLSearchParams({ month });
    if (from) p.set('from', from);
    if ((q.show ?? show) === 'change') p.set('show', 'change');
    if ((q.unit ?? unit) !== 'share') p.set('unit', q.unit ?? unit);
    const t = q.topic === undefined ? topic : q.topic;
    const src = q.source === undefined ? source : q.source;
    const out = q.exclude ?? exclude;
    if (t) p.set('topic', t);
    // Always written, even empty: without it the page falls back to leaving out 非台灣.
    p.set('exclude', out.join(','));
    if (src) p.set('source', src);
    return `/table/?${p}`;
  };
  // A tag chip's next state: off → only this tag → leave it out → off.
  const nextTag = (t: string) =>
    t === topic
      ? { href: tableHref({ topic: null, exclude: [...exclude, t] }), hint: '排除這個標籤' }
      : exclude.includes(t)
        ? { href: tableHref({ exclude: exclude.filter((x) => x !== t) }), hint: '取消排除' }
        : { href: tableHref({ topic: t, exclude: exclude.filter((x) => x !== t) }), hint: '只看這個標籤' };
  const filters = `<form class="toolbar-form" id="table-form" method="get" action="/table/">${tableSearch('ranking', '搜尋網站名稱或網域')}${select(
    'month',
    '月份',
    months.map((m) => `<option value="${m}"${m === month ? ' selected' : ''}>${monthLabel(m)}</option>`).join(''),
  )}${
    from
      ? `${select(
          'from',
          '比較',
          months
            .filter((m) => m < month)
            .map((m) => `<option value="${m}"${m === from ? ' selected' : ''}>${monthLabel(m)}</option>`)
            .join(''),
        )}`
      : ''
  }${show === 'change' ? '<input type="hidden" name="show" value="change">' : ''}${unit !== 'share' ? `<input type="hidden" name="unit" value="${unit}">` : ''}${topic ? `<input type="hidden" name="topic" value="${html(topic)}">` : ''}<input type="hidden" name="exclude" value="${html(exclude.join(','))}"><noscript><button type="submit">套用</button></noscript></form>`;
  const sourceSelect = sources.length
    ? select(
        'source',
        '來源',
        `<option value="">全部</option>${sources.map((o) => `<option value="${html(o.requester)}"${o.requester === source ? ' selected' : ''}>${html(SOURCE_LABEL[o.requester] ?? o.requester)}（${o.domains}）</option>`).join('')}`,
      )
    : '';
  const views = `${toggle('數值', [
    [
      '占比 %',
      tableHref({ unit: 'share' }),
      unit === 'share',
      '全站訪客的導流比例（Similarweb 不分國家）；「台灣」欄是台灣訪客占全站的比例',
    ],
    ['台灣次數', tableHref({ unit: 'tw' }), unit === 'tw', '台灣造訪 × 占比換算的造訪次數（估算：假設台灣訪客的導流組成與全站相同）'],
    ['全站次數', tableHref({ unit: 'count' }), unit === 'count', '流量 × 占比換算的全站造訪次數；搜尋即試算表的「搜尋S」'],
  ])}${
    from
      ? toggle('顯示', [
          ['當月', tableHref({ show: 'share' }), show === 'share', '這個月份的數值'],
          ['差距', tableHref({ show: 'change' }), show === 'change', '與比較月份相差多少'],
        ])
      : ''
  }`;
  const chips = `${chipRow(
    '網站標籤',
    { href: html(tableHref({ topic: null, exclude: [] })), text: '全部標籤', on: !topic && !exclude.length },
    topics.map((t) => {
      const next = nextTag(t.topic);
      return {
        href: html(next.href),
        hint: next.hint,
        text: html(t.topic),
        count: t.sites,
        on: t.topic === topic,
        excluded: exclude.includes(t.topic),
        drop:
          t.topic === topic
            ? html(tableHref({ topic: null }))
            : exclude.includes(t.topic)
              ? html(tableHref({ exclude: exclude.filter((x) => x !== t.topic) }))
              : undefined,
      };
    }),
    12,
  )}`;
  // Every share column at the end, sortable: 搜尋占比 and AI 占比 fall back to the sheet like the rankings,
  // the other channels are Similarweb's only. In 「差距」 mode each shows (and sorts by) the change from `from`.
  type Row = (typeof list)[number];
  const shareCols: Array<{
    head: string;
    title: string;
    digits: number;
    now: (s: Row) => number | null;
    before: (s: Row) => number | null;
  }> = [
    { head: '搜尋', title: '自然搜尋（不含搜尋廣告）', digits: 1, now: (s) => s.searchShare, before: (s) => s.prevSearchShare },
    { head: 'AI', title: 'AI 工具導流', digits: 2, now: (s) => s.aiShare, before: (s) => s.prevAiShare },
    ...(unit === 'tw'
      ? []
      : [
          {
            head: '台灣',
            title: '台灣訪客（若有指定，採用指定占比）',
            digits: 1,
            now: (s: Row) => (s.taiwanBasis === 'override' ? s.taiwanShareUsed : s.taiwanShare),
            before: (s: Row) => (s.prevTaiwanBasis === 'override' ? s.prevTaiwanShareUsed : s.prevTaiwanShare) ?? null,
          },
        ]),
    ...TABLE_CHANNELS.filter(([key]) => visibleChannel(key)).map(([key, head]) => {
      const [, , title] = CHANNELS.find(([k]) => k === key) as (typeof CHANNELS)[number];
      return {
        head,
        title,
        digits: 1,
        // Unentered manual channels stay unknown; fetched channels are normalized by monthView.
        now: (s: Row) => (s.channels ? (s.channels[key] ?? null) : null),
        before: (s: Row) => (s.prevChannels ? (s.prevChannels[key] ?? null) : null),
      };
    }),
  ];
  // % shows the share; 次數 the visits it stands for (visits × share). 差距 shows either's change from `from`.
  const shareCell = (s: Row, c: (typeof shareCols)[number]) => {
    const now = c.now(s);
    const before = c.before(s);
    if (unit !== 'share') {
      // 台灣次數 starts from 台灣造訪 (visits × Taiwan share in use) and keeps its ≈ / < mark.
      const base = unit === 'tw' ? s.taiwanVisits : s.visits;
      const prevBase = unit === 'tw' ? taiwanVisits(s.prevVisits, s.prevTaiwanShareUsed) : s.prevVisits;
      const visits = now !== null && base !== null ? base * now : null;
      if (show === 'share') return unit === 'tw' ? taiwanVisitsCell({ ...s, taiwanVisits: visits }) : volCell(visits);
      const earlier = before !== null && prevBase !== null ? prevBase * before : null;
      const change = visits !== null && earlier !== null ? visits - earlier : null;
      return sortCell(
        'num',
        change,
        change === null ? '' : `<span class="shift">${change < 0 ? '▼' : change > 0 ? '▲' : ''}${vol(Math.abs(change))}</span>`,
      );
    }
    if (show === 'share') return sortCell('num', now, pct(now, now !== null && now > 0 && now < 0.0095 ? 2 : c.digits));
    const change = now !== null && before !== null ? now - before : null;
    // Bare numbers keep the columns narrow; the note below says they are percentage points.
    return sortCell('num', change, points(change, ''));
  };
  // The source column is there only when some figure is not Similarweb's own.
  const sourced = list.some((s) => s.visitsSource === 'sheet');
  const rowsHtml = list
    .map(
      (s) =>
        `<tr><td class="rank">${s.rank ?? '—'}</td>${siteCell(s.domain, s.name, '', true)}${sortCell(
          'l wide bare more',
          s.topics.join('、'),
          tagLinks(s.topics, (t) => `/#to=${month}&amp;topic=${encodeURIComponent(t)}`, topic ? [topic] : []),
        )}
${taiwanVisitsCell(s)}${volCell(s.visits).replace('class="num"', 'class="num more"')}${sourced ? sortCell('l more', s.visitsSource === 'sheet' ? 1 : 0, s.visitsSource === 'sheet' ? '試算表' : 'Similarweb') : ''}${sortCell('num', s.growth, signed(s.growth))}<td class="num more">${s.prevRank ?? UNKNOWN}</td>
${shareCols.map((c, i) => (i < 2 ? shareCell(s, c) : shareCell(s, c).replace('<td class="num"', '<td class="num more"'))).join('')}</tr>`,
    )
    .join('');
  const prevHead = from && from !== shiftMonth(month, -1) ? '比較月名次' : '上月名次';
  const collected = coverage
    ? `<details class="coverage-disclosure"><summary>${coverage.withVisits} / ${coverage.tracked} 個追蹤網站有資料，缺漏不代表零</summary><p>其中 ${coverage.complete} 個網站的欄位完整。以下是已取得資料的排行。<a href="/status/collection/?month=${month}">收集進度</a></p></details>`
    : '';
  const csv = `/api/v1/rankings.csv?month=${month}${from ? `&from=${from}` : ''}${topic ? `&topic=${encodeURIComponent(topic)}` : ''}${
    exclude.length ? `&exclude=${encodeURIComponent(exclude.join(','))}` : ''
  }${source ? `&source=${encodeURIComponent(source)}` : ''}`;
  const sourceNote = source
    ? `${html(SOURCE_LABEL[source] ?? source)}・<a href="/watch/${source === 'manual' ? '' : `?list=${encodeURIComponent(source)}#list`}">查看追蹤清單</a>`
    : '';
  return layout(
    month ? `${monthLabel(month)} ${topic ?? '全部'}・完整數據` : '完整數據',
    {
      title: '完整數據',
      actions: month ? `<a href="${csv}">下載 CSV</a>` : '',
      toolbar: month ? filters : '',
    },
    `${month ? `<details class="refine" data-wide-open open><summary>數值與篩選<span>${[{ share: '占比', tw: '台灣次數', count: '全站次數' }[unit], show === 'change' ? '差距' : '當月', source ? html(SOURCE_LABEL[source] ?? source) : '', topic ? `只看 ${html(topic)}` : '', ...exclude.map((t) => `不含 ${html(t)}`)].filter(Boolean).join('・')}</span></summary><div class="toolbar">${views}${sourceSelect}</div><div class="chip-rows">${chips}</div></details>${collected}` : ''}<section class="block"><p class="results-line" data-table-count="ranking" data-total="${list.length}">${total > list.length ? `前 ${list.length} 站，共 ${total} 站` : `${list.length} 個網站`}${sourceNote ? `・${sourceNote}` : ''}</p>
${table(
  `<th class="rank" aria-sort="ascending" title="名次（依台灣造訪量）">#</th><th class="l">網站</th><th class="l">標籤</th><th class="num" title="台灣造訪 ＝ 全站造訪 × 台灣占比；名次依此排序">台灣造訪</th><th class="num" title="整個網站的造訪，不分國家">全站造訪</th>${sourced ? '<th class="l" title="流量數字不是 Similarweb 自己的時，標出來源">來源</th>' : ''}<th class="num" title="全站造訪與比較月份相比">全站變化</th><th class="num" title="比較月份的名次">${prevHead}</th>${shareCols
    .map((c) => `<th class="num" title="${html(c.title)}">${c.head}${unit === 'share' ? ' %' : ''}${show === 'change' ? ' ±' : ''}</th>`)
    .join('')}`,
  rowsHtml,
  month
    ? emptyState('沒有符合條件的網站', '換一個月份、來源或標籤再看看。', '<a class="button" href="/table/">清除條件</a>')
    : emptyState('還沒有流量資料', '收集到第一個月份後，這裡會列出所有網站的數字。', '<a class="button" href="/status/">查看更新狀態</a>'),
  (sourced ? 8 : 7) + shareCols.length,
  'ranking',
  { className: 'mode-table' },
)}
</section>`,
    {
      nav: 'table',
      method: `${TRAFFIC_METHOD}${methodPart('各欄怎麼算', `<p>「—」表示數值未知。</p><p>名次依「台灣造訪」（全站造訪 × 台灣占比；沒有台灣占比的網站排在最後）。台灣造訪、全站造訪與次數都是每月造訪次數。全站變化與「${prevHead}」都與${from ? ` ${monthLong(from)} ` : '前一個月'}比較。全站造訪之後各欄是導流來源（台灣是台灣訪客）：「占比 %」是占全站造訪的比例（Similarweb 的導流組成不分國家）；「台灣次數」是台灣造訪 × 比例，屬於估算，假設台灣訪客的導流組成與全站相同，台灣占比低的網站誤差較大；「全站次數」是全站造訪 × 比例（搜尋即試算表的「搜尋S」）${show === 'change' ? `；目前顯示與 ${from ? monthLong(from) : ''} 的差距，${unit === 'share' ? '▲1.2 表示多 1.2 個百分點' : '▲ 為增加的造訪次數'}` : ''}。直接、社群等來源只有 Similarweb 有，搜尋、AI、台灣在 Similarweb 沒有的月份用試算表；Similarweb 每月只給最新一個月的組成。點表頭可排序。</p>`)}`,
    },
  );
}

/**
 * 0–1 by rank among the values, curved so that only the top few come out
 * large; equal values share a size and null stays at 0.
 */
const rankScale = (values: Array<number | null>) => {
  const known = [...new Set(values.filter((v): v is number => v !== null && v > 0))].sort((a, b) => a - b);
  return (v: number | null) => (v === null || v <= 0 || known.length < 2 ? (v ? 1 : 0) : (known.indexOf(v) / (known.length - 1)) ** 2.2);
};
const statCard = (label: string, value: string, sub = '') =>
  `<div><span>${label}</span><b>${value || '—'}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
const CLOUD_SCRIPT = `<script>
(() => {
  const cloud = document.querySelector('.cloud');
  document.querySelectorAll('[data-cloud]').forEach((button) => button.addEventListener('click', () => {
    cloud.dataset.by = button.dataset.cloud;
    document.querySelectorAll('[data-cloud]').forEach((b) => b.setAttribute('aria-pressed', String(b === button)));
  }));
})();
</script>`;

function topicSummary(t: TopicTraffic) {
  const select = (name: string, label: string, chosen: string) =>
    `<label>${label} <select name="${name}">${[...t.months]
      .reverse()
      .map((m) => `<option value="${m}"${m === chosen ? ' selected' : ''}>${monthLabel(m)}</option>`)
      .join('')}</select></label>`;
  const rows = t.rows
    .map((r) => {
      const diff = r.share !== null && r.priorShare !== null ? Number(trafficNumber((r.share - r.priorShare) * 100, 3)) : null;
      return `<tr><th scope="row">${r.label}</th><td><strong>${vol(r.visits) || '—'}</strong></td>
      ${t.comparing ? `<td>${vol(r.prevVisits) || '—'}</td><td>${signed(r.growth) || '—'}</td>` : ''}
      <td>${pct(r.share, 3) || '—'}</td>${t.comparing ? `<td>${pct(r.priorShare, 3) || '—'}</td><td>${diff === null ? '—' : (diff > 0 ? '+' : '') + diff + ' 個百分點'}</td>` : ''}
      <td>${r.count} / ${t.total}</td></tr>`;
    })
    .join('');
  const charts = t.rows
    .map(({ label, points }) => {
      const visible = limitedTraffic() ? points.map((p) => ({ ...p, value: p.value === null ? null : twoDigits(p.value) })) : points;
      return `<div><h3>${label}</h3>${lineChart(visible, { label, fmt: volText, wide: 600, height: 190 })}</div>`;
    })
    .join('');
  return `<section><form class="total-heading" method="get"><h2>整體流量</h2><input type="hidden" name="topic" value="${html(t.topic)}">
    ${select('month', '月份', t.month)}${select('from', '比較', t.prior)}<button type="submit" class="quiet">套用</button><span>共 ${t.total} 站</span></form>
    <div class="traffic-summary"><table aria-label="整體流量"><thead><tr><th>指標</th><th>${monthLabel(t.month)}</th>
    ${t.comparing ? `<th>${monthLabel(t.prior)}</th><th>變化</th>` : ''}<th>本期占比</th>${t.comparing ? '<th>比較期占比</th><th>占比變化</th>' : ''}<th>納入站數</th></tr></thead>
    <tbody>${rows}</tbody></table></div></section>
    <section class="block"><h2>每月流量</h2><div class="charts topic-trends">${charts}</div></section>`;
}

export function topicsPage(data: TopicOverview, topic?: string, trend?: TopicTraffic) {
  const selected = data.topics.find((t) => t.topic === topic);
  const members = selected ? data.sites.filter((s) => s.topics.includes(selected.topic)) : [];
  const months = selected ? (trend?.months ?? []) : data.months;
  const period = months.length
    ? `${monthLong(months[0])} 至 ${monthLong(months.at(-1) as string)}，共 ${months.length} 個有流量資料的月份`
    : '尚無流量資料';
  const topicHref = (t: string) => `/tag/?topic=${encodeURIComponent(t)}`;
  const tagMethod = `${TRAFFIC_METHOD}${methodPart(
    '標籤如何計算',
    '<p>以網站目前的標籤彙整全部歷史流量。每個標籤內，同一網域只計為一個網站，尚無流量資料的網站也列入。累計造訪量加總各網站所有已知月份；各站資料月數可能不同，缺少的月份不補零。搜尋與 AI 占比分別以有該項資料的網站月份加權計算。多標籤網站會計入各個標籤，標籤之間的流量不可直接相加。資料月數不同的網站可用「月平均」比較。標籤雲依累計造訪量或網站數的排名決定字級；「前 5 大網站占比」是這 5 個網站的累計造訪量占標籤總量的比例。</p>',
  )}`;
  if (selected) {
    const known = members.filter((s) => s.visits !== null).map((s) => s.visits as number);
    const total = known.reduce((a, b) => a + b, 0);
    const topShare = (n: number) => (total > 0 ? known.slice(0, n).reduce((a, b) => a + b, 0) / total : null);
    // Members are sorted by cumulative visits, so the first one is the largest.
    const leader = members.find((s) => s.visits !== null);
    const together = new Map<string, number>();
    for (const s of members) for (const t of s.topics) if (t !== selected.topic) together.set(t, (together.get(t) ?? 0) + 1);
    const pairs = [...together].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-TW')).slice(0, 16);
    const memberRows = limitRows(members)
      .map(
        (s) =>
          `<tr>${siteCell(s.domain, s.name)}${sortCell('l', s.topics.join('、'), tagLinks(s.topics, topicHref, [selected.topic])).replace(
            'class="l"',
            'class="l wide bare more"',
          )}<td class="num more">${s.months}</td>${volCell(s.visits, '—')}${volCell(s.visits !== null && s.months ? s.visits / s.months : null, '—')}<td class="num">${total > 0 && s.visits !== null ? pct(s.visits / total) : '—'}</td><td class="num more">${pct(s.searchShare, 2) || '—'}</td><td class="num more">${pct(s.aiShare, 2) || '—'}</td></tr>`,
      )
      .join('');
    return layout(
      `${selected.topic}・標籤概況`,
      {
        title: selected.topic,
        breadcrumbs: [['標籤概況', '/tag/'], [selected.topic]],
        dek: `${selected.sites} 站 · ${period}`,
        actions: `<a href="/#topic=${encodeURIComponent(selected.topic)}">本月排行</a>`,
      },
      `${trend ? topicSummary(trend) : ''}
<section class="block"><h2>歷史累計</h2><p class="results-line">${selected.sitesWithData} / ${selected.sites} 站　造訪 ${vol(selected.visits) || '—'}　搜尋占比 ${pct(selected.searchShare) || '—'}　AI 占比 ${pct(selected.aiShare, 2) || '—'}　前 5 大網站占比 ${pct(topShare(5)) || '—'}${leader ? `　第一名 <a href="/site/${html(leader.domain)}/">${displayHtml(leader.name)}</a> ${pct(topShare(1))}` : ''}</p></section>
${
  pairs.length
    ? section(
        '常一起出現的標籤',
        `<div class="chips">${pairs.map(([t, n]) => `<a href="${topicHref(t)}">${html(t)}<small>${n}</small></a>`).join('')}</div>`,
      )
    : ''
}
<section class="block"><h2>網站清單</h2><div class="toolbar">${tableSearch('members', '搜尋網站名稱或網域')}</div><p class="results-line" data-table-count="members" data-total="${selected.sites}">${selected.sites} 個網站${limitRows(members).length < members.length ? `，公開頁顯示前 ${limitRows(members).length} 個` : ''}・累計造訪量 ${volText(selected.visits) || '—'}</p>${table(
        '<th class="l">網站</th><th class="l">標籤</th><th class="num">有資料月數</th><th class="num" aria-sort="descending">累計造訪量</th><th class="num" title="累計造訪量除以有資料月數；資料月數不同的網站用這欄比較">月平均</th><th class="num">占標籤流量</th><th class="num">搜尋占比</th><th class="num">AI 占比</th>',
        memberRows,
        '尚無網站。',
        8,
        'members',
      )}</section>`,
      {
        nav: 'topics',
        tips: true,
        method: `${methodPart('整體流量與每月流量', '<p>統計標籤下所有網站。整體流量依指標分別加總兩期都有資料的網站，同月只計本期；比較期為零時不計變化率。搜尋與 AI 占比分別以納入網站的台灣造訪總量為分母。折線圖加總各月有資料的網站，站數可能不同，缺資料的月份不補零。</p>')}${tagMethod}${pairs.length ? methodPart('常一起出現的標籤', '<p>這個標籤的網站同時掛著哪些標籤；數字是網站數。</p>') : ''}`,
      },
    );
  }

  // The three largest sites of each tag; data.sites is sorted by cumulative visits.
  const leaders = new Map<string, Array<(typeof data.sites)[number]>>();
  for (const s of data.sites) {
    if (s.visits === null) continue;
    for (const t of s.topics) {
      const list = leaders.get(t) ?? [];
      if (list.length < 3) leaders.set(t, [...list, s]);
    }
  }
  const tagged = data.sites.filter((s) => s.topics.length);
  const byVisits = rankScale(data.topics.map((t) => t.visits));
  const bySites = rankScale(data.topics.map((t) => t.sites));
  const cloud = [...data.topics]
    .sort((a, b) => a.topic.localeCompare(b.topic, 'zh-TW'))
    .map(
      (t) =>
        `<a href="${topicHref(t.topic)}" style="--v:${byVisits(t.visits).toFixed(3)};--s:${bySites(t.sites).toFixed(3)}" title="${html(t.topic)}：${t.sites} 個網站，累計 ${volText(t.visits) || '—'}">${html(t.topic)}<small>${t.sites}</small></a>`,
    )
    .join('');
  const rowsHtml = data.topics
    .map((t) => {
      const top = leaders.get(t.topic) ?? [];
      return `<tr><td class="l"><a class="site-name" href="${topicHref(t.topic)}">${html(t.topic)}</a></td><td class="num">${t.sites}</td><td class="num more">${t.sitesWithData}</td>${volCell(t.visits, '—')}${volCell(t.visits !== null && t.sitesWithData ? t.visits / t.sitesWithData : null, '—')}<td class="num more">${pct(t.searchShare, 2) || '—'}</td><td class="num more">${pct(t.aiShare, 2) || '—'}</td><td class="l wide more"><span class="leaders">${top
        .map(
          (s) =>
            `<a class="with-logo" href="/site/${html(s.domain)}/" title="${displayHtml(s.domain)}・累計 ${volText(s.visits)}">${favicon(s.domain, s.name, { titled: false })}${displayHtml(s.name)}</a>`,
        )
        .join('、')}</span></td></tr>`;
    })
    .join('');
  return layout(
    '標籤概況',
    {
      title: '標籤概況',
      dek: '每個標籤的網站數與累計流量，點標籤看網站清單',
    },
    `<div class="stats">${statCard('標籤', String(data.topics.length))}${statCard('有標籤的網站', tagged.length.toLocaleString('en-US'), `共 ${data.sites.length.toLocaleString('en-US')} 個網站`)}${statCard('每站平均標籤', tagged.length ? (tagged.reduce((a, s) => a + s.topics.length, 0) / tagged.length).toFixed(1) : '', '一個網站可掛多個標籤')}${statCard('統計月份', String(data.months.length), data.months.length ? `${monthLabel(data.months[0])}–${monthLabel(data.months.at(-1) as string)}` : '尚無流量資料')}</div>
${
  data.topics.length
    ? `<section class="block"><header><h2>標籤雲</h2><span class="seg" role="group" aria-label="字的大小依據"><button type="button" data-cloud="visits" aria-pressed="true">累計造訪</button><button type="button" data-cloud="sites" aria-pressed="false">網站數</button></span></header>
<div class="cloud" data-by="visits">${cloud}</div></section>
`
    : `<section class="block">${emptyState('還沒有標籤', '網站加入追蹤並掛上標籤後，這裡會依標籤彙整流量。', '<a class="button" href="/watch/">看追蹤名單</a><a href="/status/">查看更新狀態</a>')}</section>`
}${
  data.topics.length
    ? `<section class="block"><h2>全部標籤</h2><div class="toolbar">${tableSearch('topics', '搜尋標籤')}</div><p class="results-line" data-table-count="topics" data-total="${data.topics.length}">${data.topics.length} 個標籤</p>${table(
        '<th class="l">標籤</th><th class="num">網站數</th><th class="num">有流量資料</th><th class="num" aria-sort="descending">累計造訪量</th><th class="num" title="累計造訪量除以有流量資料的網站數">每站平均</th><th class="num">搜尋占比</th><th class="num">AI 占比</th><th class="l" data-nosort>流量最大的網站</th>',
        rowsHtml,
        '尚無標籤。',
        8,
        'topics',
      )}</section>${CLOUD_SCRIPT}`
    : ''
}`,
    { nav: 'topics', method: `${tagMethod}${methodPart('標籤雲', '<p>字愈大、顏色愈亮，排名愈前面；右上的小數字是網站數。</p>')}` },
  );
}

export interface SitePage {
  panelRecords?: import('./panel-record.ts').PanelRecord[];
  domain: string;
  name: string;
  topics: string[];
  /** Every tag with where it came from and its votes (crowd.ts); topics are the visible ones. */
  tags: TagItem[];
  labels: Array<{ month: string; group: string | null; topics: string | null; name: string; visits: number | null; adjusted: boolean }>;
  months: Array<{
    month: string;
    similarweb: number | null;
    sheet: number | null;
    searchShare: number | null;
    aiShare: number | null;
    taiwanShare: number | null;
    taiwanOverride?: number;
    /** Similarweb answered for this month but had no estimate (0 visits). */
    noEstimate?: boolean;
    /** Millions, entered by hand from Similarweb's platform. */
    manual?: number | null;
    community?: number | null;
    provenance?: { sourceNode: string; fetchedAt: string; payloadHash: string; adopted: boolean } | null;
  }>;
  /** The newest month Similarweb profiled with an estimate (similarweb.ts TrafficProfile), or null. */
  profile: TrafficProfile | null;
  /** Every month Similarweb profiled with an estimate, oldest first. */
  profiles: TrafficProfile[];
  /** Platform-only details are retained even when free traffic estimates take precedence. */
  manualProfiles?: TrafficProfile[];
  /** Similarweb's category for the domain, from the last fetch. */
  category: string | null;
  similarSites: string[];
  /** The similar sites this site already tracks (they have a page); the others are only candidates. Absent: all tracked. */
  trackedSimilar?: string[];
  /** similarsites.com's similarity grade (0..1) per similar site, when it has answered for this site. */
  similarGrades?: Record<string, number>;
  /** Names of the similar sites this site knows; the others go by their domain. */
  similarNames?: Record<string, string>;
  watchers: Array<{ requester: string; kind: string; requestedAt: string }>;
  /** Changes and products worked out on the stored figures (siteFigures); absent: worked out from the months given. */
  figures?: SiteFigures;
  radar: RadarPeriod[];
  /** Chrome UX Report Taiwan rank buckets, oldest first. */
  crux?: CruxRank[];
  state: {
    lastSuccessAt: string | null;
    lastAttemptAt: string | null;
    nextAttemptAt: string | null;
    failures: number;
    lastError: string | null;
  } | null;
}

/** Every calendar month from first to last, so missing months show as gaps. */
const calendar = (first: string, last: string) => {
  const out: string[] = [];
  let y = Number(first.slice(0, 4));
  let m = Number(first.slice(4));
  for (let at = first; at <= last; at = `${y}${String(m).padStart(2, '0')}`) {
    out.push(at);
    m++;
    if (m > 12) {
      y++;
      m = 1;
    }
  }
  return out;
};
/** The axis step that needs four or five gridlines up to `v`; steps of 1, 2 or 5 read exactly even at two digits. */
const niceStep = (v: number) => {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v / 4));
  return ([1, 2, 5, 10].find((f) => f * p * 5 >= v) ?? 10) * p;
};

/**
 * One measure over calendar months as inline SVG: zero-based y axis, a 2px
 * line broken wherever a month is missing (never interpolated), a dot per
 * month (hollow when the number came from the sheet) and a hover tooltip.
 * Drawn twice, at the width it is shown on a desktop and on a phone (CSS
 * shows one), so tick labels stay at their real size instead of scaling.
 */
export function lineChart(
  points: Array<{ month: string; value: number | null; sheet?: boolean; sites?: number }>,
  { label, fmt, height = 220, wide = 960 }: { label: string; fmt: (v: number) => string; height?: number; wide?: number },
) {
  const known = points.filter((p) => p.value !== null);
  if (!known.length) return '<p class="empty">沒有資料。</p>';
  const range = points[0].sites === undefined ? known : points;
  const months = calendar(range[0].month, range.at(-1)?.month as string);
  const byMonth = new Map(points.map((p) => [p.month, p]));
  const top = Math.max(...known.map((p) => p.value as number)) * 1.02;
  const step = niceStep(top);
  const lines = Math.max(1, Math.ceil(top / step - 1e-9));
  const max = step * lines;
  const draw = (W: number, H: number) => {
    const L = 48;
    const R = 16;
    const T = 10;
    const B = 26;
    const x = (i: number) => (months.length === 1 ? L + (W - L - R) / 2 : L + (i * (W - L - R)) / (months.length - 1));
    const y = (v: number) => T + (H - T - B) * (1 - v / max);
    const grid = Array.from({ length: lines + 1 }, (_, n) => n)
      .map((n) => {
        const v = step * n;
        return `<line class="${n ? 'gridline' : 'baseline'}" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${fmt(v).replace(/\.(\d*?)0+(?=\D|$)/, (_, kept) => (kept ? `.${kept}` : ''))}</text>`;
      })
      .join('');
    // About one month label per 80px; the last month always, and never crowded by the one before it.
    const every = Math.max(1, Math.ceil(months.length / Math.max(2, Math.floor((W - L - R) / 80))));
    const ticks = months
      .map((m, i) => {
        const last = i === months.length - 1;
        if (!last && (i % every !== 0 || months.length - 1 - i < every * 0.6)) return '';
        return `<text class="tick" x="${x(i)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : last ? 'end' : 'middle'}">${m.slice(2, 4)}/${m.slice(4)}</text>`;
      })
      .join('');
    const segments: string[][] = [];
    let run: string[] = [];
    months.forEach((m, i) => {
      const p = byMonth.get(m);
      if (p?.value == null) {
        if (run.length) segments.push(run);
        run = [];
      } else run.push(`${x(i).toFixed(1)},${y(p.value).toFixed(1)}`);
    });
    if (run.length) segments.push(run);
    const paths = segments.map((seg) => `<path class="line" d="M${seg.join('L')}"/>`).join('');
    const half = months.length > 1 ? (W - L - R) / (months.length - 1) / 2 : (W - L - R) / 2;
    const marks = months
      .map((m, i) => {
        const p = byMonth.get(m);
        const tip = `${monthLong(m)}：${p?.value == null ? '沒有資料' : `${fmt(p.value)}${p.sites === undefined ? '' : ' · ' + p.sites + ' 站'}${p.sheet ? '（試算表）' : ''}`}`;
        // Where months sit closer than 18px (phones), only months without a neighbour keep a dot, so the line stays readable.
        const alone = byMonth.get(months[i - 1])?.value == null && byMonth.get(months[i + 1])?.value == null;
        const dot =
          p?.value == null || (half * 2 < 18 && !alone)
            ? ''
            : `<circle class="dot${p.sheet ? ' sheet' : ''}" cx="${x(i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="4"/>`;
        return `${dot}<rect class="hit" x="${(x(i) - half).toFixed(1)}" y="${T}" width="${(half * 2).toFixed(1)}" height="${H - T - B}" data-tip="${html(tip)}"/>`;
      })
      .join('');
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${html(label)}">${grid}${ticks}${paths}${marks}</svg>`;
  };
  return `<div class="chart-wide">${draw(wide, height)}</div><div class="chart-narrow">${draw(340, Math.round(height * 0.85))}</div>`;
}

const DUE_LABEL: Record<string, string> = {
  new: '新網域，還沒抓過',
  refresh: '本月還沒更新',
  'catch-up': '還缺目標月份的資料',
  lookup: '單次查詢',
  collection: '月份資料缺漏',
};
const KIND_LABEL: Record<string, string> = { watch: '定期追蹤', traffic: '單次查詢（流量）', similar_sites: '單次查詢（相似網站）' };

// Similarweb's channels and categories in plain words. Categories missing here read as Similarweb writes them.
export const CHANNELS: Array<[TrafficChannel, string, string]> = [
  ['Direct', '直接造訪', '輸入網址、書籤或 App 開啟'],
  ['SearchOrganic', '自然搜尋', 'Google 等搜尋結果，不含廣告'],
  ['SearchPaid', '搜尋廣告', '搜尋結果上的付費廣告'],
  ['SocialOrganic', '社群', 'Facebook、Threads、LINE 等貼文連結'],
  ['SocialPaid', '社群廣告', '社群平台上的付費廣告'],
  ['Referrals', '其他網站連入', '從其他網站的連結點進來'],
  ['Mail', '電子郵件', '電子報與郵件中的連結'],
  ['DisplayAds', '展示型廣告', '橫幅等網頁廣告'],
  ['GenAi', 'AI 工具', 'ChatGPT、Perplexity 等 AI 助理的連結'],
  ['Affiliate', '聯盟行銷', '導購與分潤連結'],
];
/** The channels the full table adds after 搜尋占比 and AI 占比 (which cover SearchOrganic and GenAi), with short heads. */
const TABLE_CHANNELS: Array<[TrafficChannel, string]> = [
  ['Direct', '直接'],
  ['SocialOrganic', '社群'],
  ['SocialPaid', '社群廣告'],
  ['Referrals', '其他網站'],
  ['Mail', '郵件'],
  ['DisplayAds', '展示廣告'],
  ['SearchPaid', '搜尋廣告'],
  ['Affiliate', '聯盟'],
];
const CATEGORY: Record<string, string> = {
  News_and_Media: '新聞與媒體',
  Computers_Electronics_and_Technology: '電腦、電子與科技',
  Programming_and_Developer_Software: '程式與開發工具',
  Social_Networks_and_Online_Communities: '社群網路與論壇',
  Consumer_Electronics: '消費電子',
  Graphics_Multimedia_and_Web_Design: '設計與多媒體',
  Computer_Hardware: '電腦硬體',
  Food_and_Drink: '餐飲',
  Restaurants_and_Delivery: '餐廳與外送',
  Cooking_and_Recipes: '料理與食譜',
  Finance: '金融',
  Investing: '投資',
  Financial_Planning_and_Management: '理財',
  Lifestyle: '生活風格',
  Fashion_and_Apparel: '時尚服飾',
  Beauty_and_Cosmetics: '美妝',
  Travel_and_Tourism: '旅遊',
  Tourist_Attractions: '景點',
  Accommodation_and_Hotels: '住宿',
  'E-commerce_and_Shopping': '電商購物',
  Coupons_and_Rebates: '優惠與回饋',
  Marketplace: '購物平台',
  Business_and_Consumer_Services: '商業與消費服務',
  Real_Estate: '房地產',
  Law_and_Government: '法律與政府',
  Government: '政府',
  Arts_and_Entertainment: '藝術與娛樂',
  TV_Movies_and_Streaming: '影視與串流',
  Animation_and_Comics: '動畫與漫畫',
  Music: '音樂',
  Games: '遊戲',
  Video_Games_Consoles_and_Accessories: '電玩',
  Health: '健康',
  Jobs_and_Career: '求職與職涯',
  Jobs_and_Employment: '求職',
  Community_and_Society: '社區與社會',
  Faith_and_Beliefs: '宗教信仰',
  Pets_and_Animals: '寵物與動物',
  Pets: '寵物',
  Vehicles: '汽機車',
  Sports: '運動',
  Science_and_Education: '科學與教育',
  Education: '教育',
  Hobbies_and_Leisure: '嗜好與休閒',
  Home_and_Garden: '居家與園藝',
  Gambling: '博弈',
  Adult: '成人',
};
/** "Finance/Investing" → 金融 › 投資; a repeated level ("Health/Health") is shown once. */
export const categoryLabel = (raw: string) =>
  [...new Set(raw.split('/'))].map((part) => CATEGORY[part] ?? part.replace(/_/g, ' ')).join(' › ');
const REGION = new Intl.DisplayNames(['zh-TW'], { type: 'region' });
const REGION_SHORT: Record<string, string> = { HK: '香港', MO: '澳門', CN: '中國' };
const regionName = (code: string) => REGION_SHORT[code] ?? REGION.of(code) ?? code;
const duration = (seconds: number) => {
  const s = Math.round(seconds);
  return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`;
};
/** One row per share: name and what it means, a bar, the percentage and, given visits, the visits it stands for. */
/** `count`: visits already worked out for one row; the others are the share of all visits. */
const shareRows = (items: Array<{ label: string; hint?: string; share: number; count?: number | null }>, visits: number | null) =>
  `<ul class="share-list">${items
    .map(
      (i) =>
        `<li${i.share ? '' : ' class="zero"'}><span class="share-name">${displayHtml(i.label)}${i.hint ? `<small>${html(i.hint)}</small>` : ''}</span><span class="share-bar" aria-hidden="true"><i style="width:${Math.max(0, Math.min(100, i.share * 100)).toFixed(1)}%"></i></span><b>${pct(i.share, i.share && i.share < 0.0095 ? 2 : 1)}</b>${visits === null ? '' : `<small class="share-visits">${i.share ? `約 ${volText(i.count ?? visits * i.share)}` : ''}</small>`}</li>`,
    )
    .join('')}</ul>`;

/** Everything Similarweb said about the newest profiled month: ranks, engagement, every channel, the top countries. */
export function similarwebSection(
  site: Pick<
    SitePage,
    'domain' | 'profile' | 'category' | 'similarSites' | 'trackedSimilar' | 'similarGrades' | 'similarNames' | 'months'
  > & { profiles?: TrafficProfile[]; figures?: SiteFigures },
) {
  const p = site.profile;
  if (!p) return '';
  const month = site.months.find((m) => m.month === p.month);
  const visits = month?.similarweb ?? month?.manual ?? month?.community ?? null;
  const card = (label: string, value: string, sub = '') =>
    `<div><span>${label}</span><b>${value || '—'}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
  const rankText = (n: number | null | undefined) => (n ? `#${n.toLocaleString('en-US')}` : '');
  const category = p.categoryRank?.category ?? site.category;
  const cards = `<div class="stats figures">${card(
    p.countryRank ? `${html(regionName(p.countryRank.code))}排名` : '國家排名',
    rankText(p.countryRank?.rank),
    p.countryRank ? `在${html(regionName(p.countryRank.code))}所有網站中` : '',
  )}${card('類別排名', rankText(p.categoryRank?.rank), category ? html(categoryLabel(category)) : '')}${card(
    '全球排名',
    rankText(p.globalRank),
    '在全世界所有網站中',
  )}${card('平均停留', p.timeOnSite !== null ? duration(p.timeOnSite) : '', '每次造訪')}${card(
    '每次造訪頁數',
    p.pagesPerVisit ? trafficNumber(p.pagesPerVisit, 2) : '',
    '平均看幾頁',
  )}${card('跳出率', p.bounceRate === null ? '' : pct(p.bounceRate), '只看一頁就離開')}</div>`;
  const history = site.profiles?.length ? site.profiles : [p];
  const countryTotal = p.countries.reduce((a, c) => a + c.share, 0);
  const countries = [
    ...p.countries.map((c) => ({
      label: regionName(c.code),
      share: c.share,
      // The same figure as at the top of the page, when it is the same month's.
      count:
        c.code === 'TW' && site.figures?.month === p.month && month?.taiwanOverride == null && month?.taiwanShare === c.share
          ? site.figures.taiwanVisits
          : null,
    })),
    ...(!limitedTraffic() && !p.source && countryTotal < 0.999 ? [{ label: '其他國家', share: 1 - countryTotal }] : []),
  ];
  const tracked = site.trackedSimilar ? new Set(site.trackedSimilar) : null;
  const similarChip = (d: string) => {
    const g = site.similarGrades?.[d];
    return logoChip(d, {
      note: g === undefined ? '' : `相似度 ${Math.round(g * 100)}%`,
      tracked: !tracked || tracked.has(d),
      name: site.similarNames?.[d] ?? d,
    });
  };
  const similar = site.similarSites.length
    ? `<h3>相似網站</h3><p class="logos named">${site.similarSites.map(similarChip).join('')}</p><p class="note"><a href="/site/${html(site.domain)}/similar/">查看全部相似網站與簡介 →</a></p>`
    : '';
  return section(
    `流量組成 <small>Similarweb・${monthLong(p.month)}</small>`,
    `<div class="composition"><div class="chart-box"><h3>訪客從哪裡來${history.length > 1 ? '<small>點一列看各月走勢</small>' : ''}</h3>${channelRows(
      history.map((h) => ({ month: h.month, shares: h.channels, source: h.source })),
      visits,
      site.figures?.channelChanges,
    )}</div><div class="chart-box"><h3>訪客在哪個國家</h3>${shareRows(countries, visits)}<h3 class="figures-title">排名與互動</h3>${
      p.globalRank || p.countryRank || p.categoryRank || p.timeOnSite !== null || p.pagesPerVisit || p.bounceRate !== null
        ? cards
        : '<p class="note">這個月份沒有排名與停留資料。</p>'
    }</div></div>${similar}`,
    ' id="composition"',
  );
}

/** How the composition section's numbers come about, for the method note at the foot of the site page. */
function similarwebMethod(site: Pick<SitePage, 'profile' | 'category' | 'similarSites' | 'trackedSimilar'>) {
  const p = site.profile;
  if (!p) return '';
  const category = p.categoryRank?.category ?? site.category;
  const tracked = site.trackedSimilar ? new Set(site.trackedSimilar) : null;
  const similar = site.similarSites.length
    ? `<li>相似網站依相似程度排列，滑過 logo 看網域與相似度${
        tracked && site.similarSites.some((d) => !tracked.has(d)) ? '；虛線外框是本站尚未追蹤的網站' : ''
      }。</li>`
    : '';
  return methodPart(
    '流量組成',
    `<ul>
<li>這裡顯示 ${monthLong(p.month)} 的流量組成。各項為占全部造訪的比例，「約」是依比例換算的造訪次數。未提供的資料不視為零。</li>
<li>排名：全球與國家排名依 Similarweb 估算的造訪量；類別排名只和同一類別（${category ? html(categoryLabel(category)) : 'Similarweb 的分類'}）的網站比較。</li>
<li>平均停留、每次造訪頁數、跳出率都是所有造訪的平均；跳出率是只看一頁就離開的造訪比例。</li>
<li>導流來源的「自然搜尋」不含搜尋廣告；「AI 工具」是從 ChatGPT 等 AI 助理點進來的造訪。排行上的搜尋占比、AI 占比用的就是這兩項。</li>
<li>${limitedTraffic() ? '公開資料只列台灣占比。' : p.source === 'manual' ? '只列出已補登的國家占比。' : '免費資料提供前 5 名國家，可由同月份平台補登補足；「其他國家」是其餘合計。'}</li>
${similar}
</ul>`,
  );
}

/**
 * A change in share as percentage points, with ▲▼. Neutral ink: a source gaining share is neither good nor bad,
 * so the status colors stay out of it. Under 0.005 points reads as 持平.
 */
const points = (change: number | null, unit = ' 個百分點') =>
  change === null
    ? ''
    : Math.abs(change) < 0.00005
      ? '<span class="shift">持平</span>'
      : `<span class="shift">${change < 0 ? '▼' : '▲'}${trafficNumber(Math.abs(change * 100), Math.abs(change) < 0.001 ? 2 : 1)}${unit}</span>`;
/**
 * Where visitors come from: one row per source, largest first, that opens to its months. A desktop shows the charts of the
 * three largest at once. Sources that never reached 1% wait behind a line, and ones with no figure are named as unknown.
 */
export function channelRows(
  months: Array<{ month: string; shares: Partial<Record<TrafficChannel, number>>; source?: 'manual' | 'community' }>,
  visits: number | null = null,
  /** From the month before, on the stored figures. */
  changes = channelChanges(months.at(-2)?.shares, months.at(-1)?.shares),
) {
  if (!months.length) return '<p class="note muted">還沒有 Similarweb 的導流來源資料。</p>';
  const last = months.at(-1) as (typeof months)[number];
  const reported = (key: TrafficChannel) => months.some((m) => m.shares[key] !== undefined);
  const unknown = CHANNELS.filter(([key]) => visibleChannel(key) && !reported(key)).map(([, label]) => label);
  // AI tools are followed however small they are.
  const minor = (key: TrafficChannel) => key !== 'GenAi' && months.every((m) => (m.shares[key] ?? 0) < 0.01);
  const digits = (v: number) => (v && v < 0.0095 ? 2 : 1);
  const drawn = CHANNELS.filter(([key]) => visibleChannel(key) && reported(key))
    .map(([key, label, hint]) => ({ key, label, hint, now: last.shares[key] ?? null }))
    .sort((a, b) => (b.now ?? -1) - (a.now ?? -1))
    .map(({ key, label, hint, now }) => {
      const change = points(changes[key] ?? null);
      const head = `<span class="share-name">${html(label)}<small>${html(hint)}</small></span><span class="share-bar" aria-hidden="true"><i style="width:${Math.max(0, Math.min(100, (now ?? 0) * 100)).toFixed(1)}%"></i></span><b>${now === null ? '—' : pct(now, digits(now))}</b><small class="share-visits">${visits !== null && now ? `約 ${volText(visits * now)}` : ''}</small>`;
      const row =
        months.length < 2
          ? `<li class="share-row${now ? '' : ' zero'}"><div>${head}</div></li>`
          : `<li class="share-row${now ? '' : ' zero'}"><details><summary>${head}</summary><p class="note">${change ? `比前一次 ${change}。` : ''}各來源刻度不同，都從 0 開始。</p>${lineChart(
              months.map((m) => ({ month: m.month, value: m.shares[key] ?? null })),
              {
                label: `${label}占比`,
                fmt: (v) => `${trafficNumber(v * 100, !v ? 0 : v < 0.01 ? 2 : v < 0.1 ? 1 : 0)}%`,
                height: 150,
                wide: 620,
              },
            )}</details></li>`;
      return { label, row, minor: minor(key) };
    });
  const main = drawn.filter((d) => !d.minor);
  const rest = main.length ? drawn.filter((d) => d.minor) : [];
  return `<ul class="share-list channels">${(main.length ? main : drawn).map((d) => d.row).join('')}</ul>${
    rest.length
      ? `<details class="minor-channels"><summary>一直不到 1%：${rest.map((d) => html(d.label)).join('、')}</summary><ul class="share-list channels">${rest.map((d) => d.row).join('')}</ul></details>`
      : ''
  }${unknown.length ? `<p class="note">沒有資料的來源：${unknown.join('、')}。未知不等於 0。</p>` : ''}`;
}
const monthsNote = (n: number, first: string) =>
  n < 2
    ? `目前只有 ${monthLong(first)} 一個月；Similarweb 每月只給最新一個月，之後每個月抓到就會連成折線。`
    : `${monthLong(first)} 起共 ${n} 個月。`;

/** Whether a tag shows and the one reason that decided it, by the order crowd.ts applies them. */
const tagOutcome = (t: TagItem) => {
  if (t.adminOverride) return t.visible ? '顯示中：管理員指定' : '未顯示：管理員隱藏';
  if (t.source === 'editor' || t.source === 'sheet') return '固定顯示';
  if (t.source === 'ai') return t.visible ? '顯示中：AI 初判' : '未顯示：不同意較多';
  return t.visible ? '顯示中：同意較多' : '未顯示：同意還不夠多';
};
const TAG_SOURCE: Record<TagItem['source'], string> = {
  editor: '編輯',
  sheet: '試算表',
  ai: 'AI 初判',
  community: '讀者',
  admin: '管理員',
};
export const TAG_MESSAGES: Record<string, string> = {
  done: '已更新標籤。',
  invalid_tag: `標籤需含文字或數字，最多 ${TAG_LIMIT} 字，不能有逗號、頓號或斜線。`,
  invalid_vote: '投票只能是同意、不同意或收回。',
  invalid_action: '管理動作只能是指定顯示、隱藏或解除覆寫。',
  not_admin: '只有管理員可以覆寫標籤。',
  rate_limited: '操作太頻繁，請一分鐘後再試。',
  unknown_tag: '這個網站沒有這個標籤。',
  reserved_tag: '政治傾向不是標籤，由 tag.observe.tw 另外處理。',
};
/** Who is looking at a site page, for its tag block. */
export interface TagViewer {
  loginEnabled: boolean;
  signedIn: boolean;
  admin: boolean;
  /** This viewer's votes: tag → 1 or -1. */
  votes: Record<string, number>;
  /** A key of TAG_MESSAGES after a vote or an edit. */
  message?: string;
}
/** The tag block: every tag with its source and votes; signed-in readers vote and add, admins override one tag. */
export function tagPanel(domain: string, tags: TagItem[], viewer: TagViewer) {
  const action = `/site/${html(domain)}/tags/`;
  const form = (kind: string, tag: string, buttons: string) =>
    `<form class="inline" method="post" action="${action}"><input type="hidden" name="kind" value="${kind}"><input type="hidden" name="tag" value="${html(tag)}">${buttons}</form>`;
  const button = (value: string | number, label: string, pressed: boolean, title: string, choice: string) =>
    `<button type="submit" class="tag-text-button" name="value" value="${value}" aria-pressed="${pressed}" title="${displayHtml(title)}" data-choice="${choice}">${pressed ? '<span aria-hidden="true">✓ </span>' : ''}${label}</button>`;
  const items = tags
    .map((t) => {
      const mine = viewer.votes[t.tag] ?? 0;
      const votes =
        viewer.signedIn && !viewer.admin
          ? form(
              'vote',
              t.tag,
              button(
                mine === 1 ? 0 : 1,
                `同意 <b>${t.agrees}</b>`,
                mine === 1,
                mine === 1 ? '再次點選收回同意' : `同意「${t.tag}」`,
                'agree',
              ) +
                button(
                  mine === -1 ? 0 : -1,
                  `不同意 <b>${t.disagrees}</b>`,
                  mine === -1,
                  mine === -1 ? '再次點選收回不同意' : `不同意「${t.tag}」`,
                  'disagree',
                ),
            )
          : `<span class="tag-tally">同意 ${t.agrees} <span>／</span> 不同意 ${t.disagrees}</span>`;
      const admin = viewer.admin
        ? form(
            'admin',
            t.tag,
            button(
              t.adminOverride === 'set' ? 'release' : 'set',
              '顯示',
              t.adminOverride === 'set',
              t.adminOverride === 'set' ? '取消指定顯示' : '指定顯示',
              'show',
            ) +
              button(
                t.adminOverride === 'hide' ? 'release' : 'hide',
                '隱藏',
                t.adminOverride === 'hide',
                t.adminOverride === 'hide' ? '取消指定隱藏' : '指定隱藏',
                'hide',
              ),
          )
        : '';
      const state = viewer.admin
        ? t.adminOverride === 'hide'
          ? 'excluded'
          : t.adminOverride === 'set'
            ? 'selected'
            : ''
        : mine === -1
          ? 'excluded'
          : mine === 1
            ? 'selected'
            : '';
      return `<li class="tag-vote-chip ${state}"><span class="tag-identity"><a class="tag-name" href="/#topic=${encodeURIComponent(t.tag)}&hl=${encodeURIComponent(domain)}" title="${TAG_SOURCE[t.source]}">${html(t.tag)}</a><small>${tagOutcome(t)}</small></span><span class="tag-vote-actions">${viewer.admin ? admin : votes}</span></li>`;
    })
    .join('');
  const add = viewer.signedIn
    ? `<form class="tag-propose" method="post" action="${action}"><input type="hidden" name="kind" value="propose"><input name="tag" aria-label="新增標籤" placeholder="新增標籤…" maxlength="${TAG_LIMIT * 2}" autocomplete="off" required><button type="submit" class="tag-text-button">新增 →</button></form>`
    : viewer.loginEnabled
      ? `<p class="note"><a href="/auth/google?next=${encodeURIComponent(`/site/${domain}/#tags`)}">登入參與標籤投票 →</a></p>`
      : '';
  const message = viewer.message ? TAG_MESSAGES[viewer.message] : '';
  return section(
    '標籤',
    `<p class="tag-feedback" role="${viewer.message && viewer.message !== 'done' ? 'alert' : 'status'}" aria-live="polite">${html(message)}</p>${
      viewer.signedIn
        ? `<p class="note tag-instruction">${viewer.admin ? '直接指定顯示或隱藏，再點一次取消指定。' : '這些標籤適合這個網站嗎？再點一次可收回。'}</p>`
        : ''
    }${items ? `<ul class="tag-votes">${items}</ul>` : '<p class="note muted">還沒有標籤。</p>'}${add}
<details class="tag-help"><summary>標籤如何決定</summary><p>編輯清單的標籤固定顯示。AI 初判在不同意比同意多 2 票時隱藏；讀者新增的標籤在不同意追上同意時隱藏。管理員的指定優先於投票。</p></details>`,
    ' id="tags"',
  );
}

/** Preserve platform bounds and section denominators; detailed lists are administrator-only. */
export function platformBreakdownsSection(profiles: TrafficProfile[]) {
  if (limitedTraffic()) return '';
  const available = profiles
    .filter(
      (profile) =>
        profile.breakdowns &&
        (breakdownTotals.some(([key]) => profile.breakdowns?.[key]) || breakdownFields.some(([key]) => profile.breakdowns?.[key]?.length)),
    )
    .sort((a, b) => b.month.localeCompare(a.month));
  if (!available.length) return '';
  return section(
    '平台詳細分布',
    `${available
      .map((profile, i) => {
        const data = profile.breakdowns!;
        const totals = breakdownTotals
          .filter(([key]) => data[key])
          .map(([key, label]) => `<span>${html(label)} <b>${html(reportedPercentText(data[key]))}</b></span>`)
          .join('');
        const lists = breakdownFields
          .filter(([key]) => data[key]?.length)
          .map(([key, label, hint]) => {
            const denominator = hint.split('；')[1] ?? '';
            const rows = data[key]
              .map(
                (row) =>
                  `<tr><td class="l">${displayHtml(row.name ?? '未提供名稱')}</td><td class="num">${html(reportedPercentText(row.share))}</td><td class="num">${html(row.change ?? '—')}</td></tr>`,
              )
              .join('');
            return `<div class="breakdown-list"><h3>${html(label)}</h3><p class="note">${html(denominator)}</p><div class="scroll"><table><thead><tr><th class="l">名稱</th><th class="num">占比</th><th class="num">平台變化</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
          })
          .join('');
        return `<details class="platform-month"${i === 0 ? ' open' : ''}><summary>${monthLong(profile.month)}</summary><div class="breakdown-totals">${totals}</div>${lists}</details>`;
      })
      .join('')}`,
  );
}

/** Desktop shares keep their own denominator; there is no all-device count conversion. */
export function desktopChannelsSection(profiles: TrafficProfile[]) {
  if (limitedTraffic()) return '';
  const available = profiles.filter((p) => Object.keys(p.desktopChannels ?? {}).length).sort((a, b) => b.month.localeCompare(a.month));
  if (!available.length) return '';
  return section(
    '桌面限定流量來源',
    `<p class="note">Worldwide／Desktop Only，占桌面造訪的比例。與全裝置渠道分開顯示；未提供桌面造訪量，不換算造訪次數，未填欄位保持未知。</p>${available
      .map((profile) => {
        const rows = CHANNELS.filter(([key]) => profile.desktopChannels?.[key] !== undefined)
          .map(
            ([key, label]) =>
              `<tr><td class="l">${html(label)}</td><td class="num">${pct(profile.desktopChannels?.[key] ?? null, 2)}</td></tr>`,
          )
          .join('');
        return `<details class="platform-month" open><summary>${monthLong(profile.month)}・Desktop Only</summary><div class="scroll"><table><thead><tr><th class="l">流量來源</th><th class="num">桌面占比</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
      })
      .join('')}`,
  );
}

export interface SiteFigures {
  /** The newest month with visits, which growth and taiwanVisits are about. */
  month: string | null;
  growth: number | null;
  taiwanVisits: number | null;
  /** Each share's change from the month before, in share points. */
  shareChanges: Record<'searchShare' | 'aiShare', number | null>;
  channelChanges: Partial<Record<TrafficChannel, number>>;
}
const visitsAt = (m: SitePage['months'][number]) => m.similarweb ?? m.manual ?? m.community ?? m.sheet;
/**
 * Visits are compared as stored: rounded first, 14.44m → 14.73m would read +7.1% instead of the +2% the full table publishes.
 * Changes in a share are published nowhere else, so they come from the shares `shown` to this reader and tell no more than those.
 */
export function siteFigures(site: Pick<SitePage, 'months' | 'profiles'>, shown = site): SiteFigures {
  const byMonth = (months: SitePage['months']) => [...months].sort((a, b) => a.month.localeCompare(b.month));
  const ordered = byMonth(site.months);
  const shownMonths = byMonth(shown.months);
  const before = (month: string, months = ordered) => months.find((m) => m.month === shiftMonth(month, -1));
  const latest = ordered.findLast((m) => visitsAt(m) !== null);
  const now = latest ? (visitsAt(latest) as number) : null;
  const earlier = latest && before(latest.month);
  const base = earlier ? visitsAt(earlier) : null;
  const shareChange = (key: 'searchShare' | 'aiShare') => {
    const m = shownMonths.findLast((x) => x[key] !== null);
    const prior = m && before(m.month, shownMonths)?.[key];
    return m && prior != null ? (m[key] as number) - prior : null;
  };
  const [prev, last] = shown.profiles.slice(-2).map((p) => p.channels);
  return {
    month: latest?.month ?? null,
    growth: now !== null && base ? now / base - 1 : null,
    taiwanVisits: taiwanVisits(now, latest?.taiwanOverride ?? latest?.taiwanShare),
    shareChanges: { searchShare: shareChange('searchShare'), aiShare: shareChange('aiShare') },
    channelChanges: channelChanges(prev, last),
  };
}
const channelChanges = (prev: Partial<Record<TrafficChannel, number>> = {}, last: Partial<Record<TrafficChannel, number>> = {}) =>
  Object.fromEntries(
    CHANNELS.flatMap(([key]) => {
      const [a, b] = [prev[key], last[key]];
      return a === undefined || b === undefined ? [] : [[key, b - a]];
    }),
  ) as Partial<Record<TrafficChannel, number>>;

/** `tech` is the 網站技術 block (tech-pages.ts techSection). */
export function sitePage(
  site: SitePage,
  canEdit = false,
  viewer?: TagViewer,
  tech = '',
  expedite?: { month?: string; action?: 'add' | 'remove'; nextAttemptAt?: string | null; notice?: 'add' | 'remove' | 'unavailable' },
  /** The month being collected, to say so when this site is still a month behind. */
  currentMonth?: string,
) {
  const ordered = [...site.months].sort((a, b) => a.month.localeCompare(b.month));
  const { growth, taiwanVisits, shareChanges } = site.figures ?? siteFigures(site);
  const noEstimate = site.months.some((m) => m.noEstimate);
  const hasSheet = site.months.some((m) => m.sheet != null);
  const latest = [...ordered].reverse().find((m) => visitsAt(m) !== null);
  const earlier = latest && ordered.find((m) => m.month === shiftMonth(latest.month, -1));
  const now = latest ? (visitsAt(latest) as number) : null;
  const before = earlier ? visitsAt(earlier) : null;
  const latestShare = (key: 'searchShare' | 'aiShare' | 'taiwanShare') => [...ordered].reverse().find((m) => m[key] !== null);
  const radarNow = site.radar.at(-1);
  const crux = site.crux ?? [];
  const cruxNow = crux.at(-1);
  const stat = (label: string, value: string, sub = '') =>
    `<div><span>${label}</span><b>${value || '—'}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
  const shareStat = (label: string, key: 'searchShare' | 'aiShare', digits = 1) => {
    const m = latestShare(key);
    const change = points(shareChanges[key]);
    return stat(label, m ? pct(m[key], digits) : '', m ? `${monthLabel(m.month)}${change ? `　${change}` : ''}` : '還沒有資料');
  };
  const stats = `<div class="stats site-stats">${shareStat('搜尋占比', 'searchShare')}${shareStat('AI 占比', 'aiShare', 2)}${stat('Chrome 台灣熱門度', cruxNow ? cruxLabel(cruxNow.rank) : '', cruxNow ? monthLabel(cruxNow.month) : '不在 Chrome 級距內')}${stat('Radar 全球熱門度', radarNow ? radarLabel(radarNow) : '', radarNow ? twDate(radarNow.dateEnd) : '還沒有資料')}</div>`;
  const shareChart = (key: 'searchShare' | 'aiShare', digits: number, label: string) =>
    lineChart(
      ordered.map((m) => ({ month: m.month, value: m[key] })),
      { label, fmt: (v) => `${trafficNumber(v * 100, digits)}%`, height: 190, wide: 440 },
    );
  const monthRows = [...ordered]
    .reverse()
    .map(
      (m) =>
        `<tr><td class="l" data-v="${m.month}">${monthLabel(m.month)}</td>${volCell(m.similarweb ?? m.manual ?? m.community ?? null, m.noEstimate ? '<span class="muted">無估算</span>' : '')}${hasSheet ? volCell(m.sheet) : ''}<td class="num">${pct(m.searchShare) || UNKNOWN}</td><td class="num">${pct(m.aiShare, 2) || UNKNOWN}</td><td class="num">${m.taiwanOverride != null ? `<span title="原始占比 ${pct(m.taiwanShare) || '未知'}">${pct(m.taiwanOverride, 3)}</span>` : pct(m.taiwanShare) || UNKNOWN}</td></tr>`,
    )
    .join('');
  const radarRows = [...site.radar]
    .reverse()
    .map(
      (r) =>
        `<tr>${sortCell('l', r.dateEnd, twDate(r.dateEnd))}${sortCell('l', radarSort(r), radarLabel(r))}${sortCell('l', r.fetchedAt, tw(r.fetchedAt))}</tr>`,
    )
    .join('');
  const cruxRows = [...crux]
    .reverse()
    .map(
      (r) =>
        `<tr><td class="l" data-v="${r.month}">${monthLabel(r.month)}</td>${sortCell('l', r.rank, cruxLabel(r.rank))}<td class="l"><span class="site-domain">${displayHtml(r.host)}</span></td></tr>`,
    )
    .join('');
  const topics = site.topics;
  const share = latest?.taiwanOverride ?? latest?.taiwanShare ?? null;
  /** The first thing to read: how many visits, whether that is more or less than the month before, and the months behind it. */
  const behind = latest && currentMonth && latest.month < currentMonth;
  const hero = `${
    behind
      ? notice(
          'warn',
          `${monthLabel(currentMonth)} 還沒有這個網站的資料，以下是 ${monthLabel(latest.month)}。<a href="/status/collection/?view=collection&amp;q=${encodeURIComponent(site.domain)}">查看收集狀況</a>${canEdit ? `　<a href="/site/${html(site.domain)}/manual/?month=${currentMonth}">人工補登</a>` : ''}`,
        )
      : ''
  }<section class="site-hero" id="visits" aria-label="每月造訪"><div class="hero-figure">${
    latest
      ? `<p class="hero-label">${monthLong(latest.month)}全站造訪</p><p class="hero-value">${vol(now)}</p>${
          growth === null
            ? '<p class="hero-change muted">沒有前一個月可以比較</p>'
            : `<p class="hero-change">${signed(growth)}<span class="muted">比 ${monthLabel(shiftMonth(latest.month, -1))}（${volText(before as number)}）</span></p>`
        }<dl class="hero-facts"><div><dt>台灣造訪</dt><dd>${taiwanVisits === null ? '—' : `約 ${vol(taiwanVisits)}`}</dd></div><div><dt>台灣占比</dt><dd>${latest.taiwanOverride != null ? pct(share, 3) : pct(share) || '—'}</dd></div></dl>`
      : `<p class="hero-label">全站造訪</p><p class="hero-value">—</p><p class="note">${noEstimate ? 'Similarweb 沒有這個網站的估算。' : '還沒有取得任何月份。'}沒有資料不代表沒有流量。</p>`
  }</div><div class="hero-chart"><h2>每月造訪</h2>${lineChart(
    ordered.map((m) => ({
      month: m.month,
      value: visitsAt(m),
      sheet: m.sheet != null && m.similarweb == null && m.manual == null && m.community == null,
    })),
    { label: '每月造訪', fmt: volText, height: 240, wide: 760 },
  )}</div></section>`;
  const s = site.state;
  const fetchState = s
    ? `最近成功抓取 ${tw(s.lastSuccessAt) || '—'}；最近嘗試 ${tw(s.lastAttemptAt) || '—'}${s.nextAttemptAt ? `；下次最早 ${tw(s.nextAttemptAt)}` : ''}${s.failures ? `；連續失敗 ${s.failures} 次（${displayHtml(s.lastError)}）` : ''}。`
    : '尚未向 Similarweb 抓取。';
  const watchers = site.watchers.length
    ? site.watchers.map((w) => `${requesterLabel(w.requester)}・${KIND_LABEL[w.kind] ?? html(w.kind)}`).join('、')
    : '沒有服務追蹤這個網域。';
  const breakdowns = platformBreakdownsSection(site.manualProfiles ?? site.profiles);
  const expediteButton =
    canEdit && expedite?.month && expedite.action
      ? `<form class="inline site-expedite" method="post" action="/status/collection/priority"><input type="hidden" name="domain" value="${html(site.domain)}"><input type="hidden" name="month" value="${html(expedite.month)}"><input type="hidden" name="returnTo" value="site"><button class="quiet" type="submit" name="expedite" value="${expedite.action}" title="${monthLabel(expedite.month)} Similarweb 收集">${expedite.action === 'add' ? '插隊' : '取消插隊'}</button></form>`
      : '';
  const expediteNotice =
    canEdit && expedite?.notice
      ? {
          add: `已加入優先抓取。${expedite.nextAttemptAt ? `最早可重試時間為 ${tw(expedite.nextAttemptAt)}。` : ''}`,
          remove: '已取消插隊。',
          unavailable: '這個網站目前無法插隊。',
        }[expedite.notice]
      : '';
  const composition = similarwebSection(site);
  const desktop = desktopChannelsSection(site.manualProfiles ?? site.profiles);
  // Similarweb's own months already chart both shares among the sources; months known only from elsewhere need these two.
  const charted = new Set(site.profiles.map((p) => p.month));
  const uncharted = ordered.some((m) => !charted.has(m.month) && (m.searchShare !== null || m.aiShare !== null));
  const trends = `${
    uncharted
      ? section(
          '導流占比',
          `<div class="charts"><div class="chart-box"><h3>搜尋占比</h3>${shareChart('searchShare', 0, '搜尋占比')}</div><div class="chart-box"><h3>AI 占比</h3>${shareChart('aiShare', 2, 'AI 占比')}</div></div>`,
          ' id="trends"',
        )
      : ''
  }`;
  const record = site.panelRecords?.[0];
  const evidence = record
    ? section(
        'Similarweb 回應明細',
        `<p>${monthLabel(record.month)} · ${record.payloadHash ? '有造訪量估算' : '本月無估算，以下資料不換算為造訪量'}</p>
  ${record.title ? `<h3>${html(record.title)}</h3>` : ''}${record.description ? `<p>${html(record.description)}</p>` : ''}
  ${record.display?.visits != null ? `<p>面板顯示 ${record.display.visits.toLocaleString('en-US')} · 回應估算 ${record.visits[record.month].toLocaleString('en-US')}</p>` : ''}
  ${record.keywords.length ? table('<th class="l">熱門搜尋關鍵字</th><th>估計值</th><th>搜尋量</th><th>CPC</th><th>占比</th>', record.keywords.map((k) => `<tr><td class="l">${html(k.Name)}</td><td>${k.EstimatedValue ?? '—'}</td><td>${k.Volume ?? '—'}</td><td>${k.Cpc ?? '—'}</td><td>${k.Share == null ? '—' : pct(k.Share, 2)}</td></tr>`).join(''), '', 5) : ''}`,
      )
    : '';
  const numbers = section(
    '逐月數字',
    `${
      noEstimate
        ? `<p class="note">Similarweb 的免費資料沒有這個網站的造訪量估算（回傳 0），登入 Similarweb 平台後可能查得到：<a href="${html(proUrl(site.domain))}" rel="noopener">在 Similarweb 平台查看 ↗</a>${canEdit ? `・<a href="/site/${html(site.domain)}/manual/">補登數字</a>` : ''}。</p>`
        : ''
    }${table(
      `<th class="l" aria-sort="descending" data-time>月份</th><th class="num">Similarweb</th>${hasSheet ? '<th class="num">試算表</th>' : ''}<th class="num">搜尋占比</th><th class="num">AI 占比</th><th class="num">台灣占比</th>`,
      monthRows,
      '沒有月份資料。',
      5 + Number(hasSheet),
      '',
      // Five short columns fit a phone as a table; more of them read better as a list.
      { phoneRows: 6, className: 'month-table', stack: hasSheet },
    )}`,
    ' id="months"',
  );
  /** The newest place in words, with the earlier ones behind it. */
  const place = (title: string, value: string, at: string, note: string, history: string) =>
    `<div class="chart-box place"><h3>${title}</h3><p class="place-now"><b>${value}</b> <span class="muted">${at}</span></p><p class="note">${note}</p><details data-wide-open open><summary>歷次紀錄</summary>${history}</details></div>`;
  const popularity =
    cruxNow || radarNow
      ? section(
          '其他熱門度',
          `<div class="charts">${
            cruxNow
              ? place(
                  'Chrome 台灣',
                  cruxLabel(cruxNow.rank),
                  monthLabel(cruxNow.month),
                  `依台灣 Chrome 使用者的造訪次數，只有「前 N 名」級距，不能換算成造訪量。取自 ${displayHtml(cruxNow.host.replace(/^https?:\/\//, ''))}。`,
                  table(
                    '<th class="l" aria-sort="descending" data-time>月份</th><th class="l">級距</th><th class="l" title="同一網域取各子網域中最好的名次">取得名次的網址</th>',
                    cruxRows,
                    '',
                    3,
                    '',
                    { className: 'line-table' },
                  ),
                )
              : ''
          }${
            radarNow
              ? place(
                  'Cloudflare Radar 全球',
                  radarLabel(radarNow),
                  twDate(radarNow.dateEnd),
                  '依 DNS 查詢；前 100 名才有名次，其餘只有級距。',
                  table(
                    '<th class="l" aria-sort="descending" data-time>資料日期</th><th class="l">排名</th><th class="l">抓取時間</th>',
                    radarRows,
                    '',
                    3,
                    '',
                    { className: 'line-table' },
                  ),
                )
              : ''
          }</div>`,
          ' id="popularity"',
        )
      : '';
  const tagged = viewer ? tagPanel(site.domain, site.tags, viewer) : '';
  const jump = `<nav class="jump" aria-label="本頁內容">${(
    [
      ['composition', '流量組成', composition],
      ['trends', '導流占比', trends],
      ['months', '逐月數字', numbers],
      ['popularity', '其他熱門度', popularity],
      ['tech', '技術摘要', tech],
      ['tags', '標籤', tagged],
      ['updates', '更新紀錄', 'always'],
    ] as const
  )
    .filter(([, , shown]) => shown)
    .map(([id, label]) => `<a href="#${id}">${label}</a>`)
    .join('')}</nav>`;
  return layout(
    site.name,
    {
      title: site.name,
      dek: `${favicon(site.domain, site.name)}<a href="https://${html(site.domain)}/" rel="noopener">${displayHtml(site.domain)} ↗</a>${topics.length ? tagLinks(topics, (topic) => `/#topic=${encodeURIComponent(topic)}&hl=${encodeURIComponent(site.domain)}`) : ''}`,
      actions: `${expediteButton}${canEdit || viewer?.signedIn || viewer?.loginEnabled === false ? '' : `<a href="/auth/google?next=${encodeURIComponent(`/site/${site.domain}/`)}">登入編輯</a>`}`,
      json: `/api/v1/sites/${html(site.domain)}`,
      tabs: siteTabs(site.domain, 'overview', canEdit),
      breadcrumbs: siteCrumbs(site),
    },
    `${expediteNotice ? notice(expedite?.notice === 'unavailable' ? 'warn' : 'ok', expediteNotice) : ''}${hero}${stats}${jump}
${composition}
${breakdowns}
${desktop}
${trends}
${numbers}
${evidence}
${popularity}
${tech}
${tagged}
${section('更新紀錄', `<p class="body">${watchers}</p><p class="note">${fetchState} · <a href="/status/collection/?q=${encodeURIComponent(site.domain)}">逐站資料</a></p>`, ' id="updates"')}`,
    {
      nav: 'table',
      tips: true,
      method: `${TRAFFIC_METHOD}${methodPart(
        '每月造訪',
        '<p>Similarweb 每月造訪估算；空心點是採用其他來源的月份，斷開處是沒有資料的月份。</p>',
      )}${similarwebMethod(site)}${
        breakdowns ? methodPart('平台詳細分布', '<p>各表分母不同，不能直接加總。變化保留平台顯示值；未列出的項目不推定為零。</p>') : ''
      }${
        site.profiles.length
          ? methodPart(
              '各來源的走勢',
              `<p>各來源占這個網站造訪的比例；各圖刻度不同，從 0 開始。${monthsNote(site.profiles.length, site.profiles[0].month)}</p>`,
            )
          : ''
      }${uncharted ? methodPart('導流占比', '<p>兩張圖各自的刻度：自然搜尋與 GenAI 導流占全部造訪的比例。Similarweb 只給最新一個月的占比，所以點常常不連續。</p>') : ''}`,
    },
  );
}

/** Sites whose name or domain matches, closest first; one exact match goes straight to its page instead (app.ts). */
export function searchPage({
  q,
  month,
  total,
  found,
}: {
  q: string;
  month: string | null;
  total: number;
  found: Array<{ domain: string; name: string; topics: string[]; visits: number | null }>;
}) {
  const rowsHtml = found
    .map(
      (s) =>
        `<tr>${siteCell(s.domain, s.name, '', true)}${sortCell(
          'l wide bare',
          s.topics.join('、'),
          tagLinks(s.topics, (t) => `/#topic=${encodeURIComponent(t)}`),
        )}${volCell(s.visits, '<span class="muted">尚無資料</span>')}</tr>`,
    )
    .join('');
  return layout(
    q ? `搜尋「${q}」` : '搜尋網站',
    {
      title: q ? `搜尋「${q}」` : '搜尋網站',
      dek: q
        ? `名稱或網域符合的網站${total ? `共 ${total} 個${total > found.length ? `，公開頁顯示前 ${found.length} 個` : ''}` : ''}`
        : '輸入網站名稱或網域',
    },
    `<div class="gate">${searchAgain(q)}</div>${
      !q
        ? ''
        : found.length
          ? table(
              `<th class="l">網站</th><th class="l">標籤</th><th class="num">${month ? `${monthLabel(month)} 全站造訪` : '全站造訪'}</th>`,
              rowsHtml,
              '',
              3,
              'search-results',
            )
          : `<div class="empty"><strong>沒有符合「${html(q)}」的網站</strong><p>試試較短的名稱，或直接輸入網域。沒有列出的網站可能還沒開始追蹤。</p><p class="empty-actions"><a class="button primary" href="/">看流量排行</a><a href="/watch/">看追蹤名單</a></p></div>`
    }`,
    { search: q },
  );
}
const searchAgain = (q = '') => `<form class="gate-search" action="/search/" method="get" role="search">${domainSearch(q)}</form>`;
/** A domain this site does not know. */
export function notFoundPage(raw: string) {
  return layout(
    '找不到網站',
    { title: '還沒有這個網站的資料', dek: `${displayHtml(raw)} 不在追蹤清單裡，也沒有抓到過資料` },
    `<div class="gate">${searchAgain(raw)}<p class="gate-actions"><a class="button primary" href="/">看流量排行</a><a href="/watch/?domain=${encodeURIComponent(raw)}">把它加入追蹤（限管理員）</a></p></div>`,
    { plain: true },
  );
}
/** An address without a page, or a request this site cannot act on; `code` is for the reader who reports it. */
export function errorPage(title: string, dek: string, code: number) {
  return layout(
    title,
    { title, dek },
    `<div class="gate">${searchAgain()}<p class="gate-actions"><a class="button primary" href="/">看流量排行</a><a href="/status/">查看更新狀態</a></p><p class="note">錯誤代碼 ${code}</p></div>`,
    { plain: true },
  );
}

export function statusPage(status: Awaited<ReturnType<typeof serviceStatus>>) {
  const policy = status.policy;
  const activity = status.activities;
  const collection = status.collection;
  const collectionHref = `/status/collection/${collection ? `?month=${collection.month}` : ''}`;
  const icon = (kind: 'clock' | 'check' | 'pause' | 'activity' | 'layers' | 'arrow') => {
    const paths = {
      clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
      check: '<path d="m5 12 4 4L19 6"/>',
      pause: '<path d="M9 5v14M15 5v14"/>',
      activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
      layers: '<path d="m3 7 9-4 9 4-9 4-9-4Zm0 5 9 4 9-4M3 17l9 4 9-4"/>',
      arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
    };
    return `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[kind]}</svg>`;
  };
  const time = (at: string | null) =>
    at
      ? `<time datetime="${html(at)}" title="${html(tw(at))}">${html(tw(at).replace(/^\d{4}\//, ''))}</time>`
      : '<span class="muted">尚無紀錄</span>';
  const recovery = policy.recovery;
  const isRecovery = !!recovery;
  const policyMessage =
    policy.reason === 'disabled'
      ? 'Similarweb 自動抓取已暫停，既有資料仍可查詢。'
      : policy.reason === 'weekly-limit'
        ? '本週請求額度已用完（本機設定）。'
        : policy.reason === 'recovery-probe-limit'
          ? '已達本機滾動探查上限，等待名額恢復。'
          : policy.reason === 'hourly-limit'
            ? '已達本機每小時上限，等待較早的請求移出計算區間。'
            : policy.reason === 'request-spacing'
              ? '遵守請求間隔，下一筆由排程自動安排。'
              : policy.reason === 'provider-cooldown'
                ? recovery?.source === 'provider'
                  ? 'Similarweb 拒絕請求，依上游指定的 Retry-After 等待。'
                  : recovery?.source === 'local-recovery'
                    ? '逐筆觀察有效回應，確認穩定後恢復一般限速。'
                    : 'Similarweb 拒絕請求，依本機退避設定等待；這不是官方解封時間。'
                : policy.reason === 'waiting-for-month'
                  ? `尚未取得 ${monthLabel(policy.targetMonth)} 組成資料，等待例行探查。`
                  : isRecovery
                    ? '逐筆觀察有效回應，確認穩定後恢復一般限速。'
                    : '依重要程度補齊缺漏，已完成的網域自動移出月份佇列。';
  const outcomes = status.last24h;
  const requests24 = Object.values(outcomes).reduce((sum, count) => sum + count, 0);
  const saved24 = outcomes.ok ?? 0;
  const refused24 = outcomes.refused ?? 0;
  const pending24 = outcomes.pending ?? 0;
  const errors24 = Object.entries(outcomes).reduce(
    (sum, [key, count]) => sum + (['ok', 'no-estimate', 'refused', 'pending'].includes(key) ? 0 : count),
    0,
  );
  const nextAt = policy.resumeAt ?? status.queue[0]?.expectedAt ?? null;
  const distributed = status.distributed?.mode === 'distributed';
  const nodes = [
    ...(status.contributors.local ? [status.contributors.local] : []),
    ...status.contributors.nodes.filter((node) => node.state !== 'disabled'),
  ];
  const enabled = nodes.filter((node) => node.schedulingEnabled);
  const online = enabled.filter((node) => node.online);
  const active = distributed ? (status.distributed?.policies.filter((p) => p.enabled) ?? []) : [];
  const held = active.filter((p) => p.schedule.reviewRequired || p.schedule.reason === 'distributed-canary-expired');
  const earliestSource = active
    .filter((p) => p.schedule.automaticRestart && online.some((n) => n.id === p.node))
    .map((p) => p.schedule.restartAt)
    .filter((at): at is string => !!at)
    .sort()[0];
  const paused = policy.reason === 'disabled';
  const restarting = active.filter((p) => p.schedule.automaticRestart);
  const repeated403 = distributed
    ? restarting.length > 0 && restarting.every((p) => (p.policy.recovery?.consecutive403 ?? 0) > 1)
    : !paused && (recovery?.consecutive403 ?? 0) > 1;
  const core = collection?.priorities.find((p) => p.priority === 2);
  const refused = policy.reason === 'provider-cooldown' && recovery?.source !== 'local-recovery';
  const noSites = !status.watched && !collection?.total;
  const offline = enabled.length > 0 && online.length === 0;
  const needsReview = distributed && held.length > 0 && !earliestSource;
  const next = distributed ? earliestSource : nextAt;
  const nextTimeNote = next ? `下次最早可在 ${time(next)} 再試。` : '下次收集時間未定。';
  const pauseReason = paused
    ? '已停用自動收集。重新啟用前不會更新。'
    : repeated403
      ? `持續拒絕 · HTTP 403。拒絕原因未確認。${policy.reason === 'recovery-probe-limit' ? '本站近 24 小時的重試名額已用完。' : ''}${nextTimeNote}實際恢復時間未知。${
          core && core.total > core.complete
            ? `<a href="${collectionHref}&amp;state=missing&amp;priority=2">查看可補登的 ${core.total - core.complete} 個核心網站</a>`
            : ''
        }`
      : refused
        ? `Similarweb 拒絕請求，收集暫停。${nextTimeNote}`
        : needsReview || offline
          ? '目前無法自動收集，等待管理員檢查。下次收集時間未定。'
          : policy.reason === 'weekly-limit'
            ? `本週收集額度已用完。${nextTimeNote}`
            : policy.reason === 'waiting-for-month'
              ? `仍在等候新月份資料。${nextTimeNote}`
              : isRecovery
                ? '正逐步恢復收集。'
                : '';
  const latest = policy.latestMonth ? `流量更新至 ${monthLabel(policy.latestMonth)}` : '還沒有流量資料';
  const hero = `<section class="status-current" aria-labelledby="sw-heading">
    <h2 id="sw-heading">${latest}</h2>
    ${pauseReason && (!noSites || paused || refused || repeated403) ? `<p class="attention">${pauseReason}</p>` : ''}
    ${noSites ? '<p>尚未追蹤網站。<a href="/watch/">查看追蹤名單</a></p>' : ''}
    <dl class="status-fresh">${(
      [
        ['流量組成', policy.latestProfileMonth ? monthLabel(policy.latestProfileMonth) : null],
        ['Chrome 台灣熱門度', activity.chromeUxReport.latestMonth ? monthLabel(activity.chromeUxReport.latestMonth) : null],
        ['Cloudflare Radar 最近執行', activity.cloudflareRadar.lastRunAt ? twDate(activity.cloudflareRadar.lastRunAt) : null],
        ['網站技術最近執行', activity.websiteTechnology.lastRunAt ? twDate(activity.websiteTechnology.lastRunAt) : null],
      ] as const
    )
      .map(([label, at]) => `<div><dt>${label}</dt><dd>${at ?? '尚無資料'}</dd></div>`)
      .join('')}</dl>
  </section>`;
  const done = collection ? (collection.panelMode ? collection.resolved : collection.complete) : 0;
  const remaining = collection ? collection.total - done : 0;
  const percent = (n: number, total: number) => (n === total ? '100' : Math.min(99.9, (n * 100) / total).toFixed(1));
  const estimate = () => {
    if (!remaining) return '已全部完成';
    if (collection?.panelMode && !collection.remainingAutomatic)
      return collection.manualNeeded ? '本月自動收集已結束，仍有網站需人工檢查' : '本月自動收集已結束';
    if (remaining === collection?.manualNeeded) return '剩餘網站均需人工補登';
    if (refused || repeated403 || paused || needsReview || offline) return '自動收集暫停，無法估算完成時間';
    if (policy.reason === 'waiting-for-month') return '尚未取得新月份資料，無法估算完成時間';
    const eta = status.throughput?.conditionalCompletionAt;
    if (!eta) return '近 24 小時未存到目標月份資料，無法估算完成時間';
    // The panel ETA already excludes manual work. Older collectors report all incomplete sites.
    const counted = Date.parse(status.throughput!.hourly.at(-1)!.endingAt);
    const automatic = remaining - (collection?.manualNeeded ?? 0);
    const earliest = Math.max(
      collection?.panelMode ? Date.parse(eta) : counted + Math.round(((Date.parse(eta) - counted) * automatic) / remaining),
      collection?.latestRetryAt ? Date.parse(collection.latestRetryAt) : 0,
      next ? Date.parse(next) : 0,
    );
    const at = new Date(Math.ceil(earliest / 60000) * 60000).toISOString();
    if (collection?.nextCycle && at >= collection.nextCycle) return '依目前速度，預估將跨越下次換月';
    return collection?.panelMode ? `本期剩餘任務最快 ${time(at)} 後完成` : `自動收集最快 ${time(at)} 後完成`;
  };
  const wait = collection?.panelWait;
  const waitBreakdown = wait
    ? [
        wait.noEstimate && '無估算 ' + wait.noEstimate,
        wait.errors && '面板錯誤 ' + wait.errors,
        wait.noData && '無有效資料 ' + wait.noData,
        wait.oldMonth && '僅舊月份 ' + wait.oldMonth,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const monthly =
    collection?.panelMode && collection.total
      ? `<div class="status-monthly">
    ${[
      ['已有造訪量', collection.withVisits],
      ['必填數值已齊', collection.complete],
    ]
      .map(([label, n]) => `<div><span>${label}</span><b>${n.toLocaleString('en-US')} · ${percent(Number(n), collection.total)}%</b></div>`)
      .join('')}
    <div class="status-month-links">
      <span>本月已結束自動收集 ${collection.finished} 站 · 自動收集剩 ${collection.remainingAutomatic} 站</span>
      ${(
        [
          ['state=pending', '待收集', collection.pending],
          ['state=collecting', '收集中', collection.collecting],
          ['state=retry-wait', '等待重試', collection.waitingRetry],
          ['state=unavailable', '已完成 · 來源未提供', collection.unavailable],
          ['state=partial', '部分資料待確認', collection.partialFinal],
          ['state=no-estimate-final', '本月無估算', collection.noEstimateFinal],
          ['state=deferred', '等候下期', collection.deferred],
          ['needs=panel-error', '最近失敗', collection.errors],
          ['needs=panel-parse', '解析失敗', collection.parseErrors],
        ] as const
      )
        .map(([key, label, n]) => (n ? `<a href="${collectionHref}&amp;${key}">${label} ${n}</a>` : ''))
        .join('')}
    </div>
    ${status.throughput ? `<small>近 7 天入庫／預留 · 首次 ${status.throughput.first7d.saved}／${status.throughput.first7d.requests} · 重試 ${status.throughput.retry7d.saved}／${status.throughput.retry7d.requests}</small>` : ''}
    ${collection.nextCycle ? `<small>下期切換 ${time(collection.nextCycle)} · 台北時間</small>` : ''}
  </div>`
      : '';
  const progress = collection?.total
    ? `<section class="status-collection" aria-labelledby="collection-heading">
      <header class="status-heading"><h2 id="collection-heading">${monthLabel(collection.month)} 收集進度</h2><a href="${collectionHref}">逐站資料 ${icon('arrow')}</a></header>
      <div class="status-progress-number"><strong>${done.toLocaleString('en-US')}</strong><span> / ${collection.total.toLocaleString('en-US')} 站完成</span><b>${percent(done, collection.total)}%</b></div>
      <progress max="${collection.total}" value="${done}" aria-label="${monthLabel(collection.month)} 已完成網域">${done} / ${collection.total}</progress>
      ${monthly}<div class="status-next"><strong>${estimate()}</strong></div>
      ${wait ? `<div class="status-waits"><a href="${collectionHref}&amp;needs=panel-wait&amp;sort=retry-asc">暫時跳過 ${wait.total} 站 ${icon('arrow')}</a><span>${waitBreakdown}</span><div>最早 ${time(wait.earliestRetryAt)} 可重試 · 無估算等 7 天，連續兩次即停止本月重試</div></div>` : ''}
      ${collection.manualNeeded ? `<a class="status-manual" href="${collectionHref}&state=manual-needed">${collection.manualNeeded} 站需人工補登，不會自動完成 ${icon('arrow')}</a>` : ''}
      <form class="status-find" action="/status/collection/" method="get"><input type="hidden" name="month" value="${collection.month}">${domainSearch()}</form>
      ${remaining ? `<div class="status-links"><a class="manage-action" href="${collectionHref}&${collection.panelMode ? 'needs=unresolved' : 'state=missing'}">查看待確認的 ${remaining} 站 ${icon('arrow')}</a></div>` : ''}
    </section>`
    : `<section><h2>${collection ? monthLabel(collection.month) + ' 尚無收集對象' : '未啟用按月收集'}</h2><p class="status-caption">目前沒有可估算的完成時間。</p><a href="${collectionHref}">查看月份收集 ${icon('arrow')}</a></section>`;
  const counts = `<dl class="status-counts"><div><dt>近 24 小時已存</dt><dd>${saved24}</dd></div><div><dt title="已確認上游未提供造訪量估算，不計入已存或失敗">無估算</dt><dd>${outcomes['no-estimate'] ?? 0}</dd></div><div><dt>拒絕</dt><dd${refused24 ? ' class="down"' : ''}>${refused24}</dd></div><div><dt title="錯誤或無法確認的回應，不含拒絕與已確認無估算">其他失敗</dt><dd>${errors24}</dd></div><div><dt title="已預留，但尚未確認有效回應">待確認</dt><dd>${pending24}</dd></div></dl>`;
  const priorities =
    collection?.priorities
      .filter((p) => p.total > 0)
      .map(
        (p) =>
          `<a href="${collectionHref}&priority=${p.priority}"><span>${html(p.label)}</span><strong>${collection.panelMode ? p.resolved : p.complete} <small>/ ${p.total}</small></strong></a>`,
      )
      .join('') ?? '';
  const nodeTime = (at: string) => {
    const rounded = new Date(Math.ceil(Date.parse(at) / 1000) * 1000);
    return tw(rounded.toISOString()) + ':' + String(rounded.getUTCSeconds()).padStart(2, '0');
  };
  const nodeRows = nodes
    .map((node, index) => {
      const scoped = status.distributed?.policies.find((p) => p.node === node.id),
        p = scoped?.policy,
        s = scoped?.schedule;
      const last = node.lastRequest,
        latest = node.contribution.latest;
      const pending = last?.outcome === 'pending' && !last.expired;
      const forecast = scoped?.nextRequest;
      const nextDomain = pending ? last.domain : forecast?.domain;
      const nextTime = pending ? last.requestedAt : (forecast?.expectedAt ?? s?.restartAt);
      const start =
        !pending && !node.schedulingEnabled
          ? '未啟用'
          : !pending && !node.online
            ? '待連線'
            : nextTime
              ? nodeTime(nextTime)
              : s?.reviewRequired
                ? '待檢視，尚無重啟時間'
                : s?.reason === 'distributed-canary-expired'
                  ? '試行到期，待檢視'
                  : s?.restartAt
                    ? nodeTime(s.restartAt)
                    : s?.reason === 'disabled'
                      ? '未啟用'
                      : '由排程安排';
      const interval = p?.minIntervalSeconds ?? policy.minIntervalSeconds,
        hourly = p?.hourly.limit ?? policy.hourly.limit;
      const rate = p?.rateExperiment as
        | {
            mode?: string;
            stage?: number;
            phase?: string;
            reason?: string;
            remaining?: number;
            progress?: { elapsedHours?: number; pausedHours?: number; observationPaused?: boolean };
          }
        | null
        | undefined;
      const forbidden = p?.recovery?.consecutive403 ?? 0;
      const cooldownNote =
        forbidden > 1
          ? `連續 ${forbidden} 次 HTTP 403 · 延長重試間隔`
          : p?.recovery?.phase === 'recovering'
            ? '恢復觀察中'
            : '拒絕後冷卻 · 到時自動恢復驗證';
      const probeNote =
        p?.reason === 'recovery-probe-limit' && p.recovery
          ? `${forbidden > 1 ? '連續 ' + forbidden + ' 次 HTTP 403 · ' : ''}24 小時重試 ${p.recovery.used} / ${p.recovery.limit}`
          : null;
      const detailId = 'node-detail-' + index;
      const outcome =
        last?.outcome === 'ok'
          ? '已存資料'
          : last?.outcome === 'refused'
            ? '拒絕'
            : last?.outcome === 'pending'
              ? '待確認'
              : last?.outcome === 'no-estimate'
                ? '無估算'
                : last?.outcome === 'no-data'
                  ? '無有效資料'
                  : '錯誤';
      return `<tbody data-node-group="${html(node.id)}"><tr class="status-node ns-row" data-node="${html(node.id)}"><th scope="row" class="ns-node"><span class="ns-name"><i class="ns-dot${node.online && node.schedulingEnabled ? ' online' : ''}" aria-hidden="true"></i>${node.id === 'local' ? '本機 local' : html(node.id)}</span><small class="ns-small">${node.online ? '在線' : '離線'}${node.schedulingEnabled ? '' : ' · 未啟用'}</small></th>
    <td><span class="ns-number">${hourly} 次 / 小時</span><small class="ns-small">至少間隔 ${Math.floor(interval / 60)} 分 ${interval % 60} 秒</small></td>
    <td><span class="${s?.reviewRequired ? 'ns-warning' : 'ns-number'}">${start}</span><small class="ns-small">${pending ? '任務執行中' : !node.schedulingEnabled ? '暫不安排收集' : !node.online ? '最近回報 ' + time(node.lastSeenAt) : s?.automaticRestart ? (probeNote ?? (p?.reason === 'provider-cooldown' ? cooldownNote : p?.reason === 'request-spacing' ? '正常間隔 · 自動排程' : '最早允許，自動依此節點排程')) : s?.notBeforeAt ? '最早等待至 ' + nodeTime(s.notBeforeAt) : '重新開始時間待確認'}</small></td>
    <td class="ns-domain">${nextDomain ? '<a href="/site/' + html(nextDomain) + '/">' + html(nextDomain) + '</a>' : '<span class="ns-muted">等待派工</span>'}<small class="ns-small">${pending ? '已預留任務' : nextDomain ? '預計抓取' : '目前無可預估網域'}</small></td>
    <td class="num ns-total">${node.last24h.successfulRequests}</td><td class="ns-more"><button class="ns-expand" type="button" aria-label="${html(node.id)} 詳細資訊" aria-controls="${detailId}" aria-expanded="false">＋</button></td></tr>
    <tr id="${detailId}" class="ns-detail" hidden><td colspan="6"><div class="ns-detail-grid"><div>最近實際任務<b>${last ? '<a href="/site/' + html(last.domain) + '/">' + html(last.domain) + '</a>' : '尚無任務'}</b>${last ? time(last.requestedAt) + ' · ' + outcome + (last.httpStatus === null ? '' : ' · HTTP ' + last.httpStatus) : ''}<br>最近回報 ${time(node.lastSeenAt)}</div>
    <div>${rate?.mode === 'production' ? '此節點自動調速' : rate ? '此節點試行' : '收集頻率'}<b>${rate ? 'stage ' + rate.stage + ' · ' + html(rate.phase) : '基準速率'}</b>${rate?.mode === 'production' ? '持續運作 · 最高 4 次 / 小時' : rate ? '試行剩餘 ' + rate.remaining + ' / 120 筆' : ''}${rate?.progress ? '<br>有效觀察 ' + rate.progress.elapsedHours?.toFixed(1) + 'h · 暫停 ' + rate.progress.pausedHours?.toFixed(1) + 'h' : ''}${p?.recovery ? '<br>恢復驗證 ' + p.recovery.successes + ' / ' + p.recovery.requiredSuccesses + ' · 24h 探查 ' + p.recovery.used + ' / ' + p.recovery.limit : ''}</div>
    <div class="status-node-source">24h 已存 / 無估算 / 拒絕<b>${node.last24h.successfulRequests} / ${node.last24h.noEstimate} / ${node.last24h.refused}</b>已提供 ${node.contribution.domains} 站${latest ? '<br><a href="' + (node.id === 'local' ? '/site/' + html(latest.domain) + '/' : '/api/v1/contributors/' + html(latest.domain) + '?month=' + latest.month) + '">' + monthLabel(latest.month) + ' · ' + html(latest.domain) + '</a>' : ''}</div></div></td></tr></tbody>`;
    })
    .join('');
  const contributors = `<section class="status-contributors" aria-labelledby="contributors-heading"><header class="status-heading"><h2 id="contributors-heading">${icon('layers')}資料收集節點</h2><span class="status-caption">${online.length} / ${enabled.length} 個節點在線</span><div class="ns-tools"><input type="search" aria-label="搜尋節點" placeholder="搜尋節點" data-node-search></div></header>
  ${
    held.length
      ? '<div class="ns-alert">受影響節點 ' +
        held.map((p) => html(p.node)).join('、') +
        ' · 重新開始：尚無確定時間，須檢視現有限制。' +
        (held.some((p) => p.gate?.resumeAt)
          ? '最低等待至 ' +
            tw(
              held
                .map((p) => p.gate?.resumeAt)
                .filter((d): d is string => !!d)
                .sort()
                .at(-1)!,
            )
          : '') +
        '</div>'
      : ''
  }
  <div class="ns-box"><table id="status-contributors" class="ns-table" data-pin="none"><thead><tr><th>節點 / 連線</th><th>目前頻率上限</th><th>下一次時間 · 台北時間</th><th>下一個網域</th><th>24h 成功</th><th aria-label="詳細資訊"></th></tr></thead>${nodeRows}</table><p class="ns-empty" role="status"${nodes.length ? ' hidden' : ''}>${nodes.length ? '找不到符合的節點。' : '尚無收集節點。'}</p></div>
</section>
  <script>(()=>{const section=document.querySelector('.status-contributors');section?.addEventListener('click',e=>{const b=e.target.closest('.ns-expand');if(!b)return;const detail=document.getElementById(b.getAttribute('aria-controls'));detail.hidden=!detail.hidden;b.setAttribute('aria-expanded',String(!detail.hidden));b.textContent=detail.hidden?'＋':'−';});section?.querySelector('[data-node-search]')?.addEventListener('input',e=>{const term=e.target.value.trim().toLowerCase();section.querySelectorAll('[data-node-group]').forEach(g=>{g.hidden=!g.querySelector('.ns-name').textContent.toLowerCase().includes(term)});section.querySelector('.ns-empty').hidden=!!section.querySelector('[data-node-group]:not([hidden])');});})();</script>`;

  // Keep provider outcomes separate from DB-only scheduler checks. A reservation is not a confirmed request.
  const recent = [...status.requests].sort((a, b) => b.at.localeCompare(a.at) || b.sendId - a.sendId).slice(0, 12);
  const requestRows = recent
    .map((r) => {
      const refused = r.quotaExceeded || r.outcome === 'refused';
      const saved = r.outcome === 'ok' && !refused;
      const outcome = refused
        ? '拒絕'
        : saved
          ? '已存資料'
          : r.outcome === 'pending'
            ? '預留・待確認'
            : r.outcome === 'no-estimate'
              ? '無估算'
              : r.outcome === 'no-data'
                ? '無有效資料'
                : '錯誤';
      const route = r.sourceNode
        ? `社群節點 ${r.sourceNode}`
        : r.egressRoute === 'direct'
          ? '台灣（原出口）'
          : r.egressRoute === 'vessel-tokyo'
            ? '日本'
            : r.egressRoute === 'vessel-singapore'
              ? '新加坡'
              : '未記錄';
      const evidence = [
        ['出口／傳輸', `${route} / ${r.httpClient ?? '未記錄'}`],
        ['Provider', r.provider ?? '未記錄'],
        ['Cache', r.cache ?? '未記錄'],
        ['POP', r.pop ?? '未記錄'],
        ['Content-Type', r.contentType ?? '未記錄'],
        ['Retry-After', r.retryAfter ?? '未記錄'],
        ['退避依據', r.retrySource ?? '未記錄'],
      ]
        .map(([label, value]) => `<div><dt>${label}</dt><dd>${html(value)}</dd></div>`)
        .join('');
      const executor = r.sourceNode ? html(r.sourceNode) : r.egressRoute ? '主站' : '未記錄';
      return `<tr>${siteCell(r.domain, r.domain)}<td class="l bare compact-metric">${time(r.at)}</td><td class="l status-executor bare compact-extra">${executor}</td><td class="l bare compact-state"><span class="status-result${refused || (!saved && r.outcome !== 'pending' && r.outcome !== 'no-estimate') ? ' down' : saved ? ' up' : ''}">${icon(saved ? 'check' : refused ? 'pause' : 'clock')}${outcome}</span>${r.httpStatus !== null ? `<span class="status-http">HTTP ${r.httpStatus}</span>` : ''}${r.quotaExceeded ? '<span class="status-http down">quota exceeded</span>' : ''}</td><td class="l wide more status-months">${r.latestMonth ? monthLabel(r.latestMonth) : '—'}<span class="muted"> / </span>${r.latestProfileMonth ? monthLabel(r.latestProfileMonth) : '—'}</td><td class="l wide bare more"><details class="status-request-detail"><summary aria-label="${html(r.domain)} ${html(tw(r.at))} 回應證據">詳情</summary><dl>${evidence}</dl>${!r.diagnosticsRecorded ? '<p>此筆未保存診斷標頭，無法事後補判。</p>' : ''}</details></td></tr>`;
    })
    .join('');
  const requests = `<section class="status-recent" aria-labelledby="requests-heading"><header class="status-heading"><h2 id="requests-heading">最近 Similarweb 請求</h2></header>${counts}
    ${table('<th class="l">網域</th><th class="l" aria-sort="descending" data-short="送出／預留">送出／預留時間 ↓</th><th class="l">執行節點</th><th class="l">結果</th><th class="l">流量 / 組成月份</th><th class="l">診斷</th>', requestRows, emptyState('尚無請求或預留紀錄', '排程檢查不代表已向 Similarweb 送出請求。', '<a class="button" href="/watch/">查看追蹤名單</a>'), 6, 'status-requests', { sortable: false, className: 'status-table compact-list' })}
</section>`;
  const others = `<section class="status-other" aria-labelledby="other-heading"><header class="status-heading"><h2 id="other-heading">其他資料來源</h2></header>${table(
    '<th class="l">來源</th><th class="l">最近活動</th><th class="l">頻率</th>',
    `<tr><td class="l wide bare"><a href="/tech/">${icon('layers')}網站技術掃描</a></td><td class="l">24h ${activity.websiteTechnology.last24hAutomaticDomainScans} 站次 · ${time(activity.websiteTechnology.lastRunAt)}</td><td class="l">每 ${activity.websiteTechnology.intervalHours} 小時一批</td></tr>
     <tr><td class="l wide bare">${icon('activity')}Cloudflare Radar</td><td class="l">24h ${activity.cloudflareRadar.last24hRequests} 次 · ${time(activity.cloudflareRadar.lastRunAt)}</td><td class="l">每日一次</td></tr>
     <tr><td class="l wide bare">${icon('layers')}Chrome UX Report</td><td class="l">${activity.chromeUxReport.latestMonth ? monthLabel(activity.chromeUxReport.latestMonth) : '尚無月份'} · ${activity.chromeUxReport.latestMonthDomains} 站有級距 · ${time(activity.chromeUxReport.lastRunAt)}</td><td class="l">每日檢查新月份</td></tr>`,
    '',
    3,
    '',
    { sortable: false, pin: false, className: 'status-table' },
  )}</section>`;
  const runs = [...status.runs]
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, 8)
    .map(
      (r) =>
        `<tr><td class="l">${time(r.startedAt)}</td><td class="l wide bare">${r.sent ? 'Similarweb 資料請求' : '排程檢查（只讀本站）'}</td><td class="num">${r.sent}</td><td class="num">${r.ok} / ${r.failed}</td><td class="l wide prose-cell">${html(r.note ?? '')}</td></tr>`,
    )
    .join('');
  const details = `<details class="status-diagnostics"><summary>排程與診斷 <span>本機限速、恢復探查、最近排程檢查</span></summary><div class="status-diagnostics-body">
    <h3>收集安排</h3><p>最近請求／預留 ${time(activity.similarweb.lastRequestAt)} · ${next && !paused && !offline && !needsReview ? '下次最早可送出 ' + time(next) : '下次收集時間未定'}${!status.due ? ' · 目前沒有到期網站' : ''}</p>
    ${collection?.total ? `<p>${collection.withVisits} 站有造訪量 · ${collection.partial} 站仍缺其他欄位 · <a href="${collectionHref}&state=manual-needed">${collection.manualNeeded} 站需補登</a></p>` : ''}
    <p>${distributed ? '各節點分別安排收集時間。' : policyMessage}</p>${priorities ? `<div class="status-priorities">${priorities}</div>` : ''}
    <h3>本機限速</h3><p>${distributed ? '各節點的頻率、使用量與退避分別計算；明確共用範圍的限制仍適用。以下是相容摘要：' : '全站共用'}每小時 ${policy.hourly.limit} 筆，至少間隔 ${policy.minIntervalSeconds} 秒；目前計入 ${policy.hourly.used} 筆。本週已計入 ${policy.weekly.used} 筆${policy.weekly.limit === null ? '，伺服器週額度未確認' : `，本機每週上限 ${policy.weekly.limit} 筆`}。近 24 小時共 ${requests24} 筆請求／預留紀錄。</p>
    <p>最新流量：${policy.latestMonth ? monthLabel(policy.latestMonth) : '尚無資料'}；最新組成：${policy.latestProfileMonth ? monthLabel(policy.latestProfileMonth) : '尚無資料'}。${policy.waitingForMonth ? `新網域先抓目前可用的月份；新月份依既有 ${policy.probeIntervalHours} 小時探查間隔確認。` : ''}追蹤 ${status.watched} 個網域，${status.due} 個到期；逐站安排見<a href="${collectionHref}">月份收集</a>。</p>
    ${recovery ? `<h3>恢復探查</h3><p>狀態 ${html(recovery.phase)} · 連續有效回應 ${recovery.successes} / ${recovery.requiredSuccesses} · 連續 HTTP 403 ${recovery.consecutive403} 次 · 本輪額度拒絕 ${recovery.refusals} 次。滾動 24 小時已用 ${recovery.used} / ${recovery.limit} 次，恢復觀察至少間隔 ${recovery.intervalMinutes} 分鐘。${recovery.budgetResumesAt ? `探查名額最早恢復：${tw(recovery.budgetResumesAt)}。` : ''}${recovery.providerRetryAt ? `上游 Retry-After：${tw(recovery.providerRetryAt)}。` : ''}</p>` : ''}
    <h3>最近排程紀錄</h3>${table('<th class="l">時間 ↓</th><th class="l">活動</th><th class="num">請求／預留</th><th class="num">成功 / 錯誤</th><th class="l">備註</th>', runs, emptyState('尚無排程紀錄', '本站尚未記錄任何收集排程的執行結果。', '<a class="button" href="/watch/">查看追蹤名單</a>'), 5, '', { sortable: false, pin: false, className: 'status-table' })}
  </div></details>`;
  return layout(
    '資料更新狀態',
    {
      title: '資料更新狀態',
      json: '/api/v1/status',
    },
    `<div class="status-dashboard"><div class="status-panel status-overview">${hero}${progress}</div>
    <section class="status-technical"><header><h2>技術細節</h2><span>${online.length} / ${enabled.length} 個節點在線</span><span>近 24 小時成功 ${saved24} 筆 · 拒絕 ${refused24} 筆</span></header>
      <div class="status-sections">${contributors}${requests}${others}${details}</div>
    </section></div>`,
    {
      nav: 'status',
      method: methodPart(
        '如何閱讀本頁',
        '<p>時間均為台北時間。各節點獨立計時，預計網域依目前佇列推算。其他資料來源各自排程，不使用 Similarweb 額度。只讀本站的排程檢查不算抓取成功。</p><p>預留不代表已收到回應，HTTP 200 仍可能被拒絕。Provider、Cache、POP 僅供參考，無法單憑 CloudFront 判斷拒絕原因。舊紀錄缺少的標頭維持未知，完整資料見頁尾 JSON。</p><p>查看本頁只讀取本站資料。月份進度包含自動資料、可信社群與人工補登。先用可自動補齊的未完整站數除以近 24 小時成功儲存目標月份資料的相異站數，假設速度不變、每站一次就能補齊。自動收集的估計完成時間取此推算、各站最早可重試時間與排程可恢復時間中最晚者。實際可能更久，需人工補登的網站另列。</p><p>最近請求列出最新 12 筆 Similarweb 收集紀錄，成功代表程式已解析並保存資料，不代表所有網域都已發布該月份。</p><p>最早可送出時間綜合本機限速、冷卻與探查預算，並非逐站預約時間。等待期間的排程檢查只讀本站資料庫。</p>',
      ),
    },
  );
}

/**
 * The header's sign-in slot (layout leaves <!--who--> for it), the same as tag.observe.tw: a plain 登入 link, or the
 * Google profile picture (first letter when it has none) that opens a menu with name, email, role and 登出.
 */
export function whoSlot(
  user: { email: string; name?: string | null; picture?: string | null } | null,
  loginEnabled: boolean,
  path: string,
  admin = false,
) {
  if (!user) return loginEnabled ? `<a class="login-link" href="/auth/google?next=${encodeURIComponent(path)}">登入</a>` : '';
  const label = user.name || user.email;
  const avatar = (size: number) =>
    `<span class="avatar" style="--size:${size}px" aria-hidden="true">${
      user.picture
        ? `<img src="${html(user.picture)}" alt="" width="${size}" height="${size}" referrerpolicy="no-referrer" onerror="this.remove()">`
        : ''
    }<span>${html([...label][0]?.toUpperCase() ?? '')}</span></span>`;
  const links = admin ? '<a role="menuitem" href="/watch/">追蹤網域</a><a role="menuitem" href="/sites/">網站與標籤管理</a>' : '';
  return `<div class="account" data-account><button type="button" class="account-button" aria-label="帳號：${html(label)}" aria-expanded="false" aria-haspopup="menu">${avatar(32)}</button>
<div class="account-menu" role="menu" hidden><div class="account-who">${avatar(40)}<div><p class="account-name">${html(label)}</p>${
    user.name ? `<p class="account-sub">${html(user.email)}</p>` : ''
  }<p class="account-sub account-role">${admin ? '管理員' : '讀者'}</p></div></div>${links}<form method="post" action="/auth/logout"><button type="submit" role="menuitem">登出</button></form></div></div>${ACCOUNT_SCRIPT}`;
}
/** Opens and closes the account menu: a click on the picture, a click elsewhere or Escape. */
const ACCOUNT_SCRIPT = `<script>
(() => {
  const box = document.querySelector('[data-account]');
  if (!box) return;
  const button = box.querySelector('.account-button');
  const menu = box.querySelector('.account-menu');
  const set = (open) => { menu.hidden = !open; button.setAttribute('aria-expanded', String(open)); };
  button.addEventListener('click', () => set(menu.hidden));
  document.addEventListener('pointerdown', (e) => { if (!menu.hidden && !box.contains(e.target)) set(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') set(false); });
})();
</script>`;

const LOGIN_ERRORS: Record<string, string> = {
  not_editor: '這個 Google 帳號可以投票，但不在管理員名單上。需要權限請聯絡網站管理員。',
  cancelled: '登入已取消。',
  state: '登入逾時或在另一個分頁開始，請再試一次。',
  failed: 'Google 登入失敗，請稍後再試。',
  invalid: 'Google 回傳的資料不正確，請再試一次。',
};
export function loginPage(error: string | undefined, enabled: boolean, user?: { label: string; admin: boolean } | null) {
  const message = error ? (LOGIN_ERRORS[error] ?? '登入失敗，請再試一次。') : null;
  const denied = error === 'not_editor';
  if (user && !error)
    return layout(
      '帳號',
      {
        title: `已登入為 ${user.label}`,
        dek: user.admin ? '管理員，可以管理網域、名稱與標籤，並看到完整數字' : '讀者，可以對標籤投票和提出新標籤',
      },
      `<div class="gate"><p class="gate-actions"><a class="button primary" href="/">回到流量排行</a>${user.admin ? '<a href="/sites/">網站與標籤管理</a>' : ''}<a href="/auth/google?next=/">改用其他帳號</a></p><form method="post" action="/auth/logout"><button type="submit">登出</button></form></div>`,
      { plain: true },
    );
  return layout(
    denied ? '沒有編輯權限' : '登入',
    {
      title: denied ? '這個頁面限管理員使用' : '登入網站雷達',
      dek: '公開資料不需要登入就能看',
    },
    `<div class="gate">${message ? notice(error === 'cancelled' ? 'info' : denied ? 'warn' : 'error', html(message)) : ''}${
      enabled
        ? denied
          ? '<p class="gate-actions"><a class="button primary" href="/">回到流量排行</a><a href="/auth/google?next=/">改用其他帳號登入</a></p>'
          : '<p class="gate-actions"><a class="button primary" href="/auth/google?next=/">用 Google 帳號登入</a><a href="/">先不登入，直接看資料</a></p>'
        : '<p class="body">這個網站還沒有設定登入，目前只能瀏覽資料。</p><p class="gate-actions"><a class="button primary" href="/">回到流量排行</a></p>'
    }<dl class="gate-roles"><div><dt>任何 Google 帳號</dt><dd>對網站標籤投票、提出新標籤，也能要求重新掃描網站技術。</dd></div><div><dt>名單上的管理員</dt><dd>另外可以管理追蹤網域、名稱與標籤、補登月份數字，並看到完整數字與全部網站。</dd></div></dl></div>`,
    { plain: true },
  );
}

export const sourceOf = (requester: string) => (requester === 'sheet' ? 'manual' : requester);
export const SOURCE_LABEL: Record<string, string> = { tag: '媒體', blog: '部落格', manual: '手動追蹤' };
const requesterLabel = (r: string) => html(SOURCE_LABEL[sourceOf(r)] ?? r);

const WATCH_TAG_SCRIPT = `<script>
(() => {
  const form = document.querySelector('.watch-form');
  const search = form.querySelector('[data-tag-search]');
  const status = form.querySelector('[data-tag-count]');
  const empty = form.querySelector('[data-tag-empty]');
  const options = [...form.querySelectorAll('.watch-tag')];
  const wide = matchMedia('(min-width: 900px)');
  const normalize = (value) => value.normalize('NFKC').trim().toLocaleLowerCase();
  const refresh = () => {
    const query = wide.matches ? '' : normalize(search.value);
    let selected = 0, matches = 0;
    for (const option of options) {
      const { checked, value } = option.control;
      const match = normalize(value).includes(query);
      option.hidden = !match && !checked;
      selected += Number(checked);
      matches += Number(match);
    }
    status.textContent = form.elements.tagMode.value === 'auto' ? '加入時自動套用標籤' : '已選 ' + selected + ' 個標籤';
    empty.hidden = !query || matches > 0;
  };
  search.addEventListener('input', refresh);
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) event.preventDefault();
  });
  form.addEventListener('change', refresh);
  wide.addEventListener('change', refresh);
  search.hidden = false;
  status.hidden = false;
  refresh();
})();
</script>`;

function watchRequestForms(requests: WatchRequests, signedIn: boolean) {
  if (!signedIn)
    return '<p class="note quiet-note"><a href="/auth/google?next=/watch/">登入</a>後可驗證自己的網域或許願追蹤。只有管理員可以移除網域。</p>';
  const { wishes, challenge, pending } = requests;
  if (wishes)
    return wishes.length
      ? `<details class="watch-requests" open><summary>待審許願（${wishes.length}${wishes.length === 50 ? '＋' : ''}）</summary>${wishes
          .map(
            (w) => `
<form method="post" action="/watch/request">
<strong>${html(w.domain)}</strong><input type="hidden" name="id" value="${html(w.id)}">
<button name="action" value="approve" class="primary">核准追蹤</button>
<button name="action" value="reject">拒絕</button></form>`,
          )
          .join('')}</details>`
      : '';
  return `<section class="watch-requests" aria-label="申請追蹤">
<form method="post" action="/watch/request">
<label class="watch-url">想追蹤的網域<input type="text" name="domain" inputmode="url" maxlength="253" required placeholder="example.com.tw"></label>
<button name="action" value="challenge" class="primary">取得驗證碼</button>
<button name="action" value="wish">許願追蹤</button></form>
<p class="note">站主可用 DNS 驗證後加入。無法驗證時可許願，管理員核准後才會追蹤。只有管理員能移除網域。</p>
${
  challenge
    ? `<form method="post" action="/watch/request">
<div>在 <strong>${html(challenge.domain)}</strong> 新增以下 DNS TXT 紀錄，再於 ${tw(challenge.expires_at.toISOString())}（台北時間）前驗證。取得新碼會取代舊碼。
<code>${html(verificationText(challenge.code))}</code></div>
<input type="hidden" name="code" value="${html(challenge.code)}">
<button name="action" value="verify" class="primary">驗證並加入追蹤</button></form>`
    : ''
}
${pending?.length ? `<p>我的待審許願：${pending.map((w) => html(w.domain)).join('、')}</p>` : ''}</section>`;
}

export function watchPage({
  requests,
  editor,
  loginEnabled,
  signedIn = false,
  targetMonth,
  manual,
  others,
  flash,
  totals,
  list = null,
  queue = new Map(),
  refused = null,
  topicsByDomain = new Map(),
  tagChoices = [],
  draft = null,
}: {
  editor: { email: string } | null;
  loginEnabled: boolean;
  requests?: WatchRequests | null;
  signedIn?: boolean;
  targetMonth?: string;
  manual: WatchRow[];
  others: Array<{ requester: string; domains: number }>;
  flash: string | null;
  totals?: { manual: number; list?: number };
  /** Another requester's standing list, shown read-only. */
  list?: { requester: string; rows: WatchRow[] } | null;
  /** Where each due domain stands in the fetch queue. */
  queue?: Map<string, QueueEntry>;
  /** Similarweb has refused every run since then, so the queue has no times. */
  refused?: Date | null;
  topicsByDomain?: ReadonlyMap<string, { topics: string[]; name?: string }>;
  tagChoices?: [tag: string, sites: number][];
  draft?: { domain: string; tags: string[]; back: string | null; note: string } | null;
}) {
  const queued = (w: WatchRow) => {
    const e = queue.get(w.domain);
    return e
      ? `<span class="muted" title="${html(DUE_LABEL[e.reason] ?? e.reason)}">排第 ${e.position} 位${e.expectedAt ? `・預計 ${tw(e.expectedAt)}` : refused ? '・Similarweb 拒絕中，時間未定' : ''}</span>`
      : null;
  };
  const state = (w: WatchRow) => {
    if (!w.latestMonth || w.latestVisits === null) return '<span class="muted">尚無資料</span>';
    const late = targetMonth && w.latestMonth < targetMonth;
    const month =
      targetMonth?.slice(0, 4) === w.latestMonth.slice(0, 4) ? Number(w.latestMonth.slice(4)) + ' 月' : monthLabel(w.latestMonth);
    return `<span class="watch-brief${late ? ' late' : ''}">${late ? '仍為' : '已有'} ${month}</span>`;
  };
  const history = (w: WatchRow) => {
    const last = w.lastSuccessAt
      ? `<span class="last-label">最近成功 </span><time datetime="${w.lastSuccessAt.toISOString()}">${tw(w.lastSuccessAt.toISOString())}</time>`
      : '';
    const result = w.failures
      ? `<span class="down" title="${displayHtml(w.lastError)}">失敗 ${w.failures} 次</span>`
      : w.lastResponseAt && !w.latestMonth
        ? '曾收到回應，無造訪量估算'
        : !last && w.lastAttemptAt
          ? '最近嘗試 ' + tw(w.lastAttemptAt.toISOString())
          : '';
    return [last, result, queued(w)].filter(Boolean).join('<br>') || '尚無紀錄';
  };
  const removable = !!editor && !list;
  const showAddedBy = !!editor && !list;
  const rowHtml = (w: WatchRow) => {
    const { topics = [], name } = topicsByDomain.get(w.domain) ?? {};
    return `<tr>${siteCell(w.domain, name || w.domain, '', true)}
${sortCell('l wide bare more', topics.join('、'), topics.length ? tagLinks(topics, (tag) => `/#topic=${encodeURIComponent(tag)}`) : '')}
${sortCell('num compact-metric', w.latestVisits, w.latestVisits === null ? '—' : vol(w.latestVisits / 1e6))}
${sortCell('l bare compact-state', w.latestMonth, state(w))}
${sortCell('l wide more watch-history', w.lastSuccessAt?.toISOString() ?? null, history(w))}
${sortCell('l wide more', w.requestedAt.toISOString(), `<span class="site-domain">${tw(w.requestedAt.toISOString())}</span>`)}${showAddedBy ? `<td class="l wide more"><span class="radar">${html(w.addedBy)}</span></td>` : ''}
${removable ? `<td class="wide bare more"><form class="inline" method="post" action="/watch/remove" onsubmit="return confirm('停止追蹤 ${displayHtml(w.domain)}？')"><input type="hidden" name="domain" value="${html(w.domain)}"><button type="submit" class="quiet" aria-label="停止追蹤 ${html(w.domain)}">移除</button></form></td>` : ''}</tr>`;
  };
  const head = `<th class="l">網站</th><th class="l">標籤</th><th class="num">全站造訪</th><th class="l">資料月份</th><th class="l" data-short="抓取紀錄">最近成功</th><th class="l">加入時間</th>${showAddedBy ? '<th class="l">加入者</th>' : ''}${removable ? '<th data-nosort><span class="sr-only">操作</span></th>' : ''}`;
  const services = others
    .filter((o) => o.requester !== 'sheet')
    .sort((a, b) => Number(b.requester === 'tag') - Number(a.requester === 'tag'));
  const rows = list?.rows ?? manual;
  const total = (list ? totals?.list : totals?.manual) ?? rows.length;
  const id = list ? 'source-watches' : 'manual-watches';
  const sources = [{ requester: 'manual', domains: totals?.manual ?? manual.length }, ...services];
  const tabs = `<nav class="manage-sources" aria-label="追蹤名單">${sources.map(({ requester, domains }) => `<a class="chip-filter" href="/watch/${requester === 'manual' ? '' : '?list=' + encodeURIComponent(requester)}"${requester === (list?.requester ?? 'manual') ? ' aria-current="page"' : ''}>${requesterLabel(requester)} ${requester === list?.requester ? total : domains}</a>`).join('')}</nav>`;
  const form = editor
    ? `<details class="watch-add" open${draft || !manual.length || (flash && !flash.startsWith('已')) ? '' : ' data-wide-open'}><summary>加入追蹤</summary><form class="watch-form" method="post" action="/watch/">
<label class="watch-url">網站網址<input id="watch-domain" name="domain" type="text" inputmode="url" maxlength="253" autocomplete="url" required placeholder="https://example.com.tw/"${draft ? ` value="${html(draft.domain)}" readonly` : ''}></label>
${draft?.back ? `<input type="hidden" name="back" value="${html(draft.back)}">` : ''}${draft?.note ? `<input type="hidden" name="note" value="${html(draft.note)}">` : ''}
<fieldset class="watch-tag-mode"><legend>標籤方式</legend>
<label><input type="radio" name="tagMode" value="auto"${draft ? '' : ' checked'}> 自動加標籤</label>
<label><input type="radio" name="tagMode" value="manual"${draft ? ' checked' : ''}> 手動選擇</label></fieldset>
<fieldset class="watch-tag-picker"><legend>標籤 <small>共 ${tagChoices.length} 個</small></legend>
<input data-tag-search type="search" aria-label="搜尋標籤" placeholder="搜尋標籤" autocomplete="off" hidden>
<div class="watch-tag-options">${tagChoices.map(([tag, count]) => `<label class="chip-filter watch-tag"><input type="checkbox" class="sr-only" name="tag" value="${html(tag)}"${draft?.tags.includes(tag) ? ' checked' : ''}>${html(tag)}<span aria-hidden="true">${count.toLocaleString('zh-TW')}</span></label>`).join('')}</div>
<p class="watch-tag-empty" data-tag-empty hidden>沒有符合的標籤。</p><small>不選就不加新標籤；已有標籤會保留。</small></fieldset>
<div class="watch-submit"><button type="submit" class="primary">加入追蹤</button><span data-tag-count role="status" hidden></span></div></form></details>${WATCH_TAG_SCRIPT}`
    : requests
      ? ''
      : `<p class="note quiet-note">僅限指定管理員加入或移除網域。${loginEnabled && !signedIn ? '管理員請<a href="/auth/google?next=/watch/">登入</a>。' : ''}</p>`;
  const feedback = flash ? notice(flash.startsWith('已') ? (flash.includes('略過') ? 'warn' : 'ok') : 'error', displayHtml(flash)) : '';
  const content = rows.length
    ? `<div class="manage-list-head">
    <a class="manage-action" href="/status/collection/?unupdated=1">查看全部尚未更新的網站 →</a>
    ${tableSearch(id, '搜尋名稱或網域')}</div>
    ${total > rows.length ? `<p class="watch-scope">這裡只能搜尋前 ${rows.length} 站；要找其他網站，請用頁首的搜尋。</p>` : ''}
    <p role="status" class="manage-count" data-table-count="${id}" data-total="${rows.length}">${total > rows.length ? `前 ${rows.length} 站，共 ${total} 站` : `${rows.length} 個網站`}</p>
    ${table(head, rows.map(rowHtml).join(''), '', 6 + Number(showAddedBy) + Number(removable), id, { className: 'watch-table compact-list', order: '加入時間新到舊' })}`
    : list
      ? emptyState('這份名單目前是空的', '這項服務還沒有提供追蹤網域。', '<a class="button" href="/watch/">查看手動追蹤</a>')
      : emptyState(
          '尚無手動追蹤的網站',
          '加入追蹤的網站會列在這裡。',
          editor ? '<a class="button" href="#watch-domain">輸入網站網址</a>' : '<a class="button" href="/discover/">查看候選網站</a>',
        );
  return layout(
    '追蹤網域',
    {
      title: '追蹤網域',
      dek: `追蹤名單與各站最新一個月的全站造訪${targetMonth ? '，目標月份為 ' + monthLabel(targetMonth) : ''}。`,
    },
    `${feedback}${tabs}${requests ? watchRequestForms(requests, signedIn) : ''}${form}<section class="block" id="list" aria-label="${requesterLabel(list?.requester ?? 'manual')}">${content}</section>`,
    {
      nav: 'watch',
      method: `${TRAFFIC_METHOD}${methodPart('更新方式與其他來源', `<p>Similarweb 依缺漏佇列、限速與冷卻決定是否送出資料請求；每小時的排程檢查可完全不送出請求。網站技術掃描與 Cloudflare Radar 使用獨立的每日排程，不使用 Similarweb 額度；Radar 只補尚未嘗試且沒有排名的網域。Similarweb 只提供最新一個月的搜尋與 AI 占比，開始追蹤後才會逐月保存。</p><p>其他來源：${services.map((o) => `<a href="/watch/?list=${encodeURIComponent(o.requester)}#list">${requesterLabel(o.requester)} ${o.domains} 個</a>`).join('、') || '沒有'}。這些清單由各服務自己維護。「資料月份」以本站從 Similarweb 抓到的最新造訪量為準，不含人工補登。</p>`)}`,
    },
  );
}

const discoverHref = (min: number, tw: boolean) => `/discover/?min=${min}${tw ? '&tw=1' : ''}`;
const clueBadge = (clue: Candidate['clue']) =>
  clue
    ? `<span class="tag clue" title="${clue === 'tw' ? '.tw 網域' : '簡介是繁體中文'}">${clue === 'tw' ? '台灣網域' : '繁中簡介'}</span>`
    : '';
const addedFlash = (n: number) => (n > 0 ? notice('ok', `已加入 ${n} 個網域。`) : '');
const candidateWatchAction = (domain: string, back: string, note: string) =>
  `<div class="candidate-watch"><form class="inline add-watch" method="post" action="/watch/"><input type="hidden" name="back" value="${html(back)}"><input type="hidden" name="domain" value="${html(domain)}"><input type="hidden" name="tagMode" value="auto"><input type="hidden" name="note" value="${html(note)}"><button type="submit" class="quiet">加入追蹤</button></form><a href="/watch/?${html(new URLSearchParams({ domain, back, note }).toString())}" aria-label="調整 ${html(domain)} 的標籤">調整標籤</a></div>`;
/** Add buttons post in the background and turn into a note, so the page keeps its place; without JavaScript the form submits and returns here. */
const ADD_WATCH_SCRIPT = `<script>
document.addEventListener('submit', async (e) => {
  const form = e.target.closest && e.target.closest('form.add-watch');
  if (!form) return;
  e.preventDefault();
  const button = form.querySelector('button');
  button.disabled = true;
  button.textContent = '加入中…';
  try {
    const res = await fetch(form.action, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(new FormData(form)), credentials: 'same-origin', redirect: 'manual' });
    if (!res.ok) throw new Error(String(res.status));
    await res.json();
    const done = document.createElement('span');
    done.className = 'muted';
    done.textContent = '已加入 ✓';
    form.closest('.candidate-watch').replaceWith(done);
  } catch {
    HTMLFormElement.prototype.submit.call(form);
  }
});
</script>`;

/** Sites that tracked sites list as similar (similarsites.com) but that are not tracked yet; editors add them from here. */
export function discoverPage({
  added = 0,
  editor,
  loginEnabled,
  found,
  minVotes,
  taiwanOnly = false,
  fetched,
  tracked,
  suggestions = new Map(),
}: {
  /** Domains just added from a form that came back to this page without JavaScript. */
  added?: number;
  editor: { email: string } | null;
  loginEnabled: boolean;
  found: Candidate[];
  minVotes: number;
  /** Only the candidates with a Taiwan clue (a .tw domain or a Traditional Chinese blurb). */
  taiwanOnly?: boolean;
  /** Tracked sites similarsites.com has answered for, of all tracked sites. */
  fetched: { answered: number; tracked: number };
  tracked: Set<string>;
  suggestions?: ReadonlyMap<string, string[]>;
}) {
  const head =
    '<th class="l">候選網站</th><th class="num" title="將它列為相似網站的來源站數">推薦數</th><th class="num">相似度</th><th class="num">全站造訪</th><th class="l" title=".tw 網域，或簡介是繁體中文">台灣線索</th><th class="l">類別</th><th class="l">預設標籤</th><th class="l">推薦它的站</th>' +
    (editor ? '<th data-nosort>操作</th>' : '');
  const self = discoverHref(minVotes, taiwanOnly);
  const row = (c: Candidate) => {
    const add = editor ? candidateWatchAction(c.domain, self, `similarsites 候選（${c.votes} 站推薦）`) : '';
    const tags = suggestions.get(c.domain) ?? [];
    return `<tr><td class="l" data-v="${html(c.domain)}"><span class="site-identity">${favicon(c.domain, c.domain)}<span class="site-name">${displayHtml(c.domain)}</span></span></td>
${sortCell('num', c.votes, `${c.votes} 站`)}${sortCell(
  'num',
  c.avgGrade,
  `<span class="grade" title="平均 ${(c.avgGrade * 100).toFixed(0)}%，最高 ${(c.bestGrade * 100).toFixed(0)}%"><i style="width:${Math.round(c.avgGrade * 100)}%"></i></span> ${(c.avgGrade * 100).toFixed(0)}%`,
)}${volCell(c.totalVisits === null ? null : c.totalVisits / 1e6, '—')}
${sortCell('l more', c.clue ? 1 : 0, clueBadge(c.clue))}<td class="l more">${c.category ? html(categoryLabel(c.category)) : ''}</td>
${sortCell('l wide bare more', tags.join('、'), tags.length ? tagLinks(tags, (tag) => `/tag/?topic=${encodeURIComponent(tag)}`) : '')}
<td class="l wide more"><span class="logos sm">${c.listedBy
      .filter((d) => tracked.has(d))
      .map((d) => logoChip(d))
      .join('')}</span></td>${editor ? `<td class="wide bare">${add}</td>` : ''}</tr>`;
  };
  const levels = [1, 2, 3, 5];
  const toolbar = `<div class="candidate-filters">至少 ${levels
    .map(
      (n) =>
        `<a class="chip-filter" href="${discoverHref(n, taiwanOnly)}" aria-label="至少 ${n} 站推薦"${n === minVotes ? ' aria-current="true"' : ''}>${n}</a>`,
    )
    .join(
      '',
    )} 站推薦</div><a class="chip-filter candidate-tw" href="${discoverHref(minVotes, !taiwanOnly)}"${taiwanOnly ? ' aria-current="true"' : ''} aria-label="只看有台灣線索的網站" title=".tw 網域，或簡介是繁體中文">${taiwanOnly ? '✓ ' : ''}台灣線索</a>`;
  return layout(
    '發掘候選',
    {
      title: '發掘候選',
      dek: '列出尚無自動流量資料、也未手動追蹤的相似網站。',
      toolbar,
    },
    `${addedFlash(added)}${editor || !loginEnabled ? '' : '<p class="note quiet-note">管理員<a href="/auth/google?next=/discover/">登入</a>後可以直接加入追蹤。</p>'}
<section class="block candidate-list" aria-label="候選名單">${
      found.length
        ? `<div class="manage-list-head"><p class="note">全站造訪為 similarsites.com 估算，相似度取平均。${editor ? '加入時套用預設標籤。' : ''}</p>${tableSearch('candidates', '搜尋候選網域')}</div>
<p role="status" class="manage-count" data-table-count="candidates" data-total="${found.length}">${found.length} 個候選網站</p>`
        : ''
    }
${table(head, found.map(row).join(''), !fetched.tracked ? emptyState('還沒有候選網站', '尚無流量資料可用來查找相似網站。', '<a class="button" href="/watch/">查看追蹤名單</a>') : !fetched.answered ? emptyState('還沒有相似網站資料', '尚未取得 similarsites.com 的查詢結果。', '<a class="button" href="/status/">查看更新狀態</a>') : minVotes > 1 || taiwanOnly ? emptyState('沒有符合的候選網站', '目前沒有網站符合這組推薦條件。', '<a class="button" href="/discover/?min=1">放寬條件</a>') : emptyState('尚無新候選網站', '相似網站中尚未找到可新增的網域。', '<a class="button" href="/watch/">查看追蹤名單</a>'), editor ? 9 : 8, 'candidates', { order: '推薦數、相似度高到低' })}</section>${ADD_WATCH_SCRIPT}`,
    {
      nav: 'discover',
      method: `<p>相似網站來自 similarsites.com 每個網站頁面列出的最多 20 個相似網站與相似度，每個追蹤中的網站約每月查一次。候選排除有自動流量資料或已手動追蹤的網域，其他來源可能已在追蹤。最多列出 200 站。「全站造訪」是 similarsites.com 的估算，與本站 Similarweb 數字來源相近但不保證相同。</p>${methodPart(
        '候選名單',
        `<p>similarsites.com 成功回應 ${fetched.answered.toLocaleString('en-US')} 站，本站有自動流量資料的網站共 ${fetched.tracked.toLocaleString('en-US')} 站。被越多追蹤中的站同時列為相似，越可能是同一個圈子的網站；相似度是 similarsites.com 給的 0–100%。標籤線索不足時預設為「其他」。候選不分國家，取得流量組成後可能會有台灣占比，可再決定要不要留。</p>`,
      )}`,
    },
  );
}

/** One site's similar sites in full (blurb, category, similarity, visits) and the tracked sites that list it as similar. */
export function similarPage({
  added = 0,
  site,
  editor,
  loginEnabled,
  listing,
  tracked,
  names,
  suggestions = new Map(),
}: {
  added?: number;
  site: { domain: string; name: string };
  editor: { email: string } | null;
  loginEnabled: boolean;
  listing: SimilarListing;
  tracked: Set<string>;
  names: Map<string, string>;
  suggestions?: ReadonlyMap<string, string[]>;
}) {
  const head =
    '<th class="l">網站</th><th class="l" data-nosort>簡介</th><th class="l">類別</th><th class="l" title=".tw 網域，或簡介是繁體中文">台灣線索</th><th class="num">相似度</th><th class="num">全站造訪</th><th class="num">國內排名</th><th data-nosort><span class="sr-only">操作</span></th>';
  const action = (d: string) =>
    tracked.has(d)
      ? `<a class="quiet" href="/site/${html(d)}/">查看流量</a>`
      : editor
        ? candidateWatchAction(d, `/site/${site.domain}/similar/`, `${site.domain} 的相似網站`)
        : '<span class="muted">尚未追蹤</span>';
  const row = (e: SimilarListing['similar'][number]) => {
    const name = names.get(e.similar);
    const blurb = (e.description ?? '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const clue = taiwanClue(e.similar, [blurb]);
    const label = displayHtml(name ?? e.similar);
    return `<tr><td class="l" data-v="${label}"><span class="site-identity stacked">${favicon(e.similar, name ?? e.similar)}<span class="site-lines">${
      tracked.has(e.similar)
        ? `<a class="site-name" href="/site/${html(e.similar)}/">${label}</a>`
        : `<span class="site-name">${label}</span>`
    }${name && name !== e.similar ? `<span class="site-domain">${displayHtml(e.similar)}</span>` : ''}</span></span></td><td class="l wide bare">${blurb ? `<p class="site-blurb">${displayHtml(blurb)}</p>` : ''}</td>
<td class="l more">${e.category ? html(categoryLabel(e.category)) : ''}${suggestions.get(e.similar)?.length ? tagLinks(suggestions.get(e.similar) ?? [], (tag) => `/tag/?topic=${encodeURIComponent(tag)}`) : ''}</td>${sortCell('l more', clue ? 1 : 0, clueBadge(clue))}${sortCell(
      'num',
      e.grade,
      `<span class="grade" title="相似度 ${(e.grade * 100).toFixed(0)}%"><i style="width:${Math.round(e.grade * 100)}%"></i></span> ${(e.grade * 100).toFixed(0)}%`,
    )}${volCell(e.totalVisits === null ? null : e.totalVisits / 1e6)}${sortCell('num more', e.topCountryRank, e.topCountryRank ? `#${e.topCountryRank.toLocaleString('en-US')}` : '')}<td class="bare row-action">${action(e.similar)}</td></tr>`;
  };
  const fetched = listing.similar.map((e) => e.fetchedAt.getTime()).sort((a, b) => b - a)[0];
  const untracked = listing.similar.filter((e) => !tracked.has(e.similar)).length;
  const reverse = listing.listedBy.length
    ? section(
        `也把 ${displayHtml(site.domain)} 列為相似的網站<small>${listing.listedBy.length} 個</small>`,
        `<p class="logos named">${listing.listedBy
          .map((l) =>
            logoChip(l.domain, {
              note: `相似度 ${Math.round(l.grade * 100)}%`,
              tracked: tracked.has(l.domain),
              name: names.get(l.domain) ?? l.domain,
            }),
          )
          .join('')}</p>`,
      )
    : '';
  return layout(
    `${site.name} 的相似網站`,
    {
      title: site.name,
      dek: `${favicon(site.domain, site.name)}<a href="https://${html(site.domain)}/" rel="noopener">${displayHtml(site.domain)} ↗</a>`,
      tabs: siteTabs(site.domain, 'similar', !!editor),
      breadcrumbs: siteCrumbs(site, '相似網站'),
    },
    `${addedFlash(added)}${section(
      `相似網站<small>${listing.similar.length} 個${untracked ? `，${untracked} 個尚未追蹤` : ''}</small>`,
      `${
        editor || !loginEnabled || !untracked
          ? ''
          : `<p class="note"><a href="/auth/google?next=/site/${html(site.domain)}/similar/">登入</a>後，管理員可以直接加入追蹤。</p>`
      }${table(
        head,
        listing.similar.map(row).join(''),
        emptyState(
          '還沒有相似網站名單',
          'similarsites.com 可能沒有收錄這個網站。有了名單，這裡會列出相似度與流量。',
          `<a class="button" href="/site/${html(site.domain)}/">回到流量資料</a>`,
        ),
        8,
        '',
        { className: 'similar-table' },
      )}`,
    )}${reverse}${ADD_WATCH_SCRIPT}`,
    {
      nav: 'table',
      method: `<p>相似網站名單來自 similarsites.com（Similarweb 旗下），每個網站最多 20 個。簡介、類別、全站造訪與國內排名都是 similarsites.com 的估算，與本站 Similarweb 數字來源相近，但不保證相同。加入追蹤前，這些網站沒有本站的流量資料。</p>${methodPart(
        '相似網站',
        `<p>similarsites.com 依瀏覽行為與內容認定與 ${displayHtml(site.domain)} 相似的網站，${
          fetched ? `${twDate(new Date(fetched).toISOString())} 取得，` : ''
        }相似度 0–100%。</p>`,
      )}${
        listing.listedBy.length
          ? methodPart(
              `也把 ${displayHtml(site.domain)} 列為相似的網站`,
              '<p>這些追蹤中的網站，相似網站名單裡有它；排在前面的相似度最高。</p>',
            )
          : ''
      }`,
    },
  );
}

/** Orders exact places before buckets and buckets before "not in the top N". */
const radarSort = (r: Pick<RadarPeriod, 'rank' | 'bucket' | 'bucketLowerBound'>) =>
  r.rank ?? r.bucket ?? (r.bucketLowerBound === null ? null : r.bucketLowerBound * 10);

/** "第 12 名", "前 20,000 名" or "未入前 200,000 名"; never a guessed place. */
export const radarLabel = (r: Pick<RadarPeriod, 'rank' | 'bucket' | 'bucketLowerBound'>) =>
  r.rank !== null
    ? `第 ${r.rank} 名`
    : r.bucket !== null
      ? cruxLabel(r.bucket)
      : r.bucketLowerBound !== null
        ? `未入${cruxLabel(r.bucketLowerBound)}`
        : '';
