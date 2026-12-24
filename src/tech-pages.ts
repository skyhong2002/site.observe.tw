import {
  chipRow,
  displayHtml,
  emptyState,
  favicon,
  html,
  layout,
  methodPart,
  notice,
  pills,
  SOURCE_LABEL,
  section,
  siteCell,
  siteCrumbs,
  siteTabs,
  sortCell,
  table,
  tableDescription,
  tw,
  twDate,
} from './pages.ts';
import { CATEGORIES, CATEGORY_LABEL, PRODUCTS, type TechCategory, type TechErrorCode, type TechStatus } from './tech.ts';
import { type DnsMail, MAIL_PROVIDER_LABEL } from './tech-mail.ts';
import type { ManualTech } from './tech-manual.ts';
import { type TechRecord, techConfig } from './tech-scan.ts';

// /tech/ (every known site's technologies), /tech/<domain>/ (one domain, any domain) and the site page's 網站技術
// block. The overview is computed once here for the page and /api/v1/tech alike.

export const STATUS_LABEL: Record<TechStatus, string> = { detected: '偵測到', unknown: '未辨識', failed: '無法讀取', blocked: '被阻擋' };
export const ERROR_LABEL: Record<TechErrorCode, string> = {
  robots: 'robots.txt 不允許',
  waf: '防火牆或驗證頁',
  'rate-limit': '請求過多（429）',
  'http-error': 'HTTP 錯誤',
  'not-html': '首頁不是網頁',
  timeout: '逾時',
  network: '連不上',
  dns: '網域不存在（查不到 DNS）',
  address: '網域指向非公開位址',
};
const EVIDENCE_LABEL: Record<string, string> = {
  'URL rule': '網址',
  'page markup rule': '頁面標記',
  'inline script rule': '內嵌 script',
  'script URL rule': '載入的 script',
  'meta tag rule': 'meta 標籤',
  'response header rule': '回應標頭',
};

const techMethod = (
  count: number,
) => `<p>本頁與 JSON 只讀已儲存的資料。<a href="/status/">查看更新狀態</a>。手動掃描同一網域至少間隔 ${techConfig().manualCacheHours} 小時。</p><p>自動掃描每 ${techConfig().intervalHours} 小時最多一批、每批最多 ${techConfig().budget} 個網域，網域之間至少等 ${techConfig().pauseSeconds} 秒；成功的首頁 30 天後才再掃描（網站雷達自己抓，和一般瀏覽器一樣讀首頁，不使用 Similarweb 額度），比對 <a href="https://github.com/enthec/webappanalyzer" rel="noopener">Wappalyzer 社群版規則</a>裡本站列出的 ${count} 項技術：網址、HTML、script、meta、回應標頭與頁面元素。需要執行 JavaScript、讀 cookie 或另外發請求的規則不採用，所以只靠前端程式載入的技術可能看不到。</p>
<p>一頁只能證明它帶了什麼，不能證明網站沒用什麼：「未辨識」表示首頁沒有清單內任何技術的痕跡，不是沒有技術。版本只來自網頁明寫的 <code>meta generator</code>，互相矛盾時標「不明」；CDN 與主機只是提示，信心最多 40%。抓取失敗時保留上一次成功的結果。部落格原本在 blog.observe.tw 由文章頁偵測的結果已併入，等本站自己抓過後取代。</p>`;

export interface TechSite {
  domain: string;
  name: string;
  status: TechStatus | null;
  errorCode: TechErrorCode | null;
  observedAt: string | null;
  lastAttemptAt: string | null;
  origin: string | null;
  dnsMail: DnsMail | null;
  manual: ManualTech[];
  detections: Array<{ id: string; name: string; category: TechCategory; version: string; source?: string }>;
}
export interface TechOverview {
  generatedAt: string;
  coverage: {
    sites: number;
    checked: number;
    withSnapshot: number;
    detected: number;
    unknown: number;
    failed: number;
    blocked: number;
    withEvidence: number;
  };
  technologies: Array<{ id: string; name: string; category: TechCategory; sites: number }>;
  sites: TechSite[];
  filters: { source: string | null; category: TechCategory | null; technology: string | null; status: TechStatus | 'unchecked' | null };
  sources: Array<{ source: string; sites: number }>;
}

/** Counts over the chosen source's sites; the site list is narrowed further by category, technology and status. */
export function techOverview(
  domains: string[],
  names: Map<string, string>,
  records: Map<string, TechRecord>,
  lists: Map<string, Set<string>>,
  query: { source?: unknown; category?: unknown; technology?: unknown; status?: unknown },
  now = new Date(),
  manualRecords = new Map<string, ManualTech[]>(),
): TechOverview {
  const source = typeof query.source === 'string' && lists.has(query.source) ? query.source : null;
  const cohort = source ? domains.filter((d) => lists.get(source)?.has(d)) : domains;
  const sites: TechSite[] = cohort.map((domain) => {
    const r = records.get(domain);
    const manual = manualRecords.get(domain) ?? r?.manual ?? [];
    return {
      domain,
      name: names.get(domain) ?? domain,
      status: r?.status ?? null,
      errorCode: r?.errorCode ?? null,
      observedAt: r?.observedAt ?? null,
      lastAttemptAt: r?.lastAttemptAt ?? null,
      origin: r?.origin ?? null,
      dnsMail: r?.dnsMail ?? null,
      manual,
      detections: [
        ...(r?.detections ?? []).map((d) => ({ id: d.id, name: d.name, category: d.category, version: d.version })),
        ...manual.filter((m) => !r?.detections.some((d) => d.id === m.id)),
      ],
    };
  });
  const counts = new Map<string, TechOverview['technologies'][number]>();
  for (const s of sites)
    for (const d of s.detections) {
      const c = counts.get(d.id) ?? counts.set(d.id, { id: d.id, name: d.name, category: d.category, sites: 0 }).get(d.id);
      if (c) c.sites++;
    }
  const technologies = [...counts.values()].sort((a, b) => b.sites - a.sites || a.name.localeCompare(b.name));
  const category = CATEGORIES.includes(query.category as TechCategory) ? (query.category as TechCategory) : null;
  const technology =
    typeof query.technology === 'string' && (counts.has(query.technology) || PRODUCTS.has(query.technology)) ? query.technology : null;
  const status = ['detected', 'unknown', 'failed', 'blocked', 'unchecked'].includes(query.status as string)
    ? (query.status as TechOverview['filters']['status'])
    : null;
  const shown = sites.filter(
    (s) =>
      (!technology || s.detections.some((d) => d.id === technology)) &&
      (!category || s.detections.some((d) => d.category === category)) &&
      (!status || (status === 'unchecked' ? s.status === null : s.status === status)),
  );
  const tally = (st: TechStatus) => sites.filter((s) => s.status === st).length;
  return {
    generatedAt: now.toISOString(),
    coverage: {
      sites: sites.length,
      checked: sites.filter((s) => s.status !== null).length,
      withSnapshot: sites.filter((s) => s.observedAt !== null).length,
      detected: tally('detected'),
      unknown: tally('unknown'),
      failed: tally('failed'),
      blocked: tally('blocked'),
      withEvidence: sites.filter((s) => s.observedAt !== null || s.manual.length).length,
    },
    technologies,
    sites: shown.sort((a, b) => b.detections.length - a.detections.length || a.name.localeCompare(b.name)),
    filters: { source, category, technology, status },
    sources: [...lists].map(([s, set]) => ({ source: s, sites: domains.filter((d) => set.has(d)).length })),
  };
}

const techChip = (d: { id: string; name: string; version?: string }, escapedHref = `/tech/?technology=${encodeURIComponent(d.id)}`) =>
  `<a class="tag" href="${escapedHref}">${html(d.name)}${d.version && d.version !== 'unknown' ? ` ${html(d.version)}` : ''}</a>`;
const mailNames = (mail: DnsMail | null) => mail?.providers.map((provider) => MAIL_PROVIDER_LABEL[provider]).join('、') ?? '';

export function techPage(o: TechOverview, view?: unknown) {
  const { coverage: c, filters: f } = o;
  const chosen = o.technologies.find((t) => t.id === f.technology) ?? PRODUCTS.get(f.technology ?? '');
  const showingSites = !!chosen || view === 'sites' || !!f.status;
  const link = (q: Partial<Record<'source' | 'category' | 'technology' | 'status', string | null>>) => {
    const p = new URLSearchParams();
    for (const key of ['source', 'category', 'technology', 'status'] as const) {
      const value = key in q ? q[key] : f[key];
      if (value) p.set(key, value);
    }
    if (view === 'sites' || (f.status && !chosen)) p.set('view', 'sites');
    const s = p.toString();
    return s ? `/tech/?${html(s)}` : '/tech/';
  };
  const sourceChips = chipRow(
    '來源',
    { href: link({ source: null }), text: '全部來源', on: !f.source },
    o.sources.map((s) => ({
      href: link({ source: s.source }),
      text: SOURCE_LABEL[s.source] ?? html(s.source),
      count: s.sites,
      on: f.source === s.source,
    })),
  );
  const used = new Set(o.technologies.map((t) => t.category));
  const categoryChips = chipRow(
    '類別',
    { href: link({ category: null, technology: null }), text: '全部類別', on: !f.category },
    CATEGORIES.filter((k) => used.has(k)).map((k) => ({
      href: link({ category: f.category === k ? null : k, technology: null }),
      text: CATEGORY_LABEL[k],
      on: f.category === k,
    })),
    8,
  );
  const statusChips = chipRow(
    '檢查結果',
    { href: link({ status: null }), text: '全部結果', on: !f.status },
    (['detected', 'unknown', 'failed', 'blocked', 'unchecked'] as const).map((s) => ({
      href: link({ status: f.status === s ? null : s }),
      text: s === 'unchecked' ? '尚未檢查' : STATUS_LABEL[s],
      on: f.status === s,
    })),
  );
  const technologies = o.technologies.filter((t) => !f.category || t.category === f.category);
  const measured = c.withEvidence ?? c.withSnapshot;
  const techRows = technologies
    .map((t) => {
      const href = link({ technology: t.id, status: null });
      const share = measured ? (t.sites / measured) * 100 : null;
      return `<li data-tech-name="${html(t.name)}" data-tech-count="${t.sites}"><a class="tech-name" href="${href}"><span class="tech-item-label">${html(t.name)}<small>${CATEGORY_LABEL[t.category]}</small></span><span class="tech-share" aria-hidden="true"><i style="width:${share ?? 0}%"></i></span><span class="tech-item-count">${t.sites.toLocaleString('en-US')}<small>${share === null ? '—' : share.toFixed(1) + '%'}</small></span><span aria-hidden="true">→</span></a></li>`;
    })
    .join('');
  const showMail = !chosen && !f.category && o.sites.some((site) => site.dnsMail?.providers.length);
  const mailCell = (site: TechSite) => {
    const names = mailNames(site.dnsMail);
    return showMail ? sortCell('l wide more', names, names ? `MX 指向 ${html(names)}` : '<span class="unknown">—</span>') : '';
  };
  const siteRows = o.sites
    .map((s) => {
      const detections = s.detections
        .filter((d) => !f.category || d.category === f.category)
        .sort((a, b) => Number(b.id === f.technology) - Number(a.id === f.technology));
      const chips = detections
        .map((d) =>
          d.id === f.technology
            ? `<span class="tag tech-selected">${html(d.name)}${d.version !== 'unknown' ? ` ${html(d.version)}` : ''}</span>`
            : techChip(d, link({ technology: d.id, category: null, status: null })),
        )
        .join('');
      const extra = detections.length > 2 ? `<span class="tech-rest">+${detections.length - 2}</span>` : '';
      const lead = siteCell(s.domain, s.name, '', true).replace(` href="/site/${html(s.domain)}/"`, ` href="/tech/${html(s.domain)}/"`);
      return `<tr>${lead}
        <td class="l wide bare more tech-tools"><span class="tags">${s.manual.length ? '<span class="muted">含人工確認</span>' : ''}${chips || (s.manual.length ? '' : `<span class="unknown">${s.observedAt ? '未辨識' : '尚無結果'}</span>`)}${extra}</span></td>
        <td class="l bare compact-state"><span class="tech-state ${s.status ?? 'unchecked'}">${s.status ? STATUS_LABEL[s.status] : '尚未檢查'}</span></td>
        ${sortCell('l wide more', s.observedAt ?? '', s.observedAt ? twDate(s.observedAt) : '<span class="unknown">—</span>')}${mailCell(s)}</tr>`;
    })
    .join('');
  const browseLink = (() => {
    const p = new URLSearchParams();
    if (f.source) p.set('source', f.source);
    if (f.category) p.set('category', f.category);
    return `/tech/${p.size ? `?${html(p.toString())}` : ''}`;
  })();
  const search = (id: string, label: string) =>
    `<label class="search-field tech-search"><input type="search" ${id === 'tech-catalog' ? 'data-tech-search' : `data-table-filter="${id}"`} aria-label="${label}" placeholder="${label}" autocomplete="off"></label>`;
  const filterSummary = [
    f.source && (SOURCE_LABEL[f.source] ?? f.source),
    f.category && CATEGORY_LABEL[f.category],
    f.status && (f.status === 'unchecked' ? '尚未檢查' : STATUS_LABEL[f.status]),
  ]
    .filter(Boolean)
    .join(' · ');
  const filters = `<details class="tech-refine" data-wide-open open><summary>篩選網站與技術${filterSummary ? ' · ' + html(filterSummary) : ''}</summary><div class="tech-filters"><div><span class="tech-filter-label">網站來源</span>${sourceChips}</div>${!chosen ? `<div><span class="tech-filter-label">技術類別</span>${categoryChips}</div>` : ''}${showingSites ? `<div><span class="tech-filter-label">檢查結果</span>${statusChips}</div>` : ''}</div></details>`;
  const heading = chosen ? `用 ${chosen.name} 的網站` : showingSites ? '所有網站的技術' : '網站技術';
  const navigation = pills('技術導覽', [
    [browseLink, '技術總覽', !showingSites],
    [`${browseLink}${browseLink.includes('?') ? '&amp;' : '?'}view=sites`, '所有網站', showingSites],
  ]);
  const lookup =
    '<form method="get" action="/tech/lookup" class="domain-search tech-lookup"><label class="search-field"><input type="text" name="domain" required inputmode="url" aria-label="查詢其他網域的技術" placeholder="例如 example.tw"></label><button type="submit">查詢網域</button></form>';
  const noSites = !c.sites && !f.source;
  const noEvidence = !measured && !f.source && !f.category;
  const emptySites = noSites
    ? emptyState('還沒有追蹤網站', '加入追蹤後，可以在這裡查看各站的技術紀錄。', '<a class="button" href="/watch/">查看追蹤名單</a>')
    : emptyState(
        '沒有符合條件的網站',
        '目前的技術、來源或檢查條件下沒有相符的網站。',
        '<a class="button" href="/tech/?view=sites">查看所有網站</a>',
      );
  const emptyCatalog = noEvidence
    ? emptyState(
        '還沒有技術資料',
        noSites ? '還沒有追蹤網站。' : '追蹤中的網站尚無成功掃描或人工佐證。',
        noSites ? '<a class="button" href="/watch/">查看追蹤名單</a>' : '<a class="button" href="/tech/?view=sites">查看檢查狀態</a>',
      )
    : emptyState('沒有符合條件的技術', '目前的來源、類別或名稱下沒有符合的技術。', '<a class="button" href="/tech/">清除篩選</a>');
  const content = showingSites
    ? `${f.status === 'blocked' && o.sites.length ? '<p class="note blocked-guidance">首頁拒絕讀取時，仍會保留上次成功的結果。點選網站可查看原因與佐證。本站不繞過防護。</p>' : ''}${noSites ? '' : filters}
      ${section('網站清單', `${o.sites.length ? `<div class="tech-results">${search('tech-sites', '搜尋網站名稱或網域')}</div><p class="manage-count" data-table-count="tech-sites" data-total="${o.sites.length}" role="status">${chosen ? CATEGORY_LABEL[chosen.category] + ' · ' : ''}${o.sites.length.toLocaleString('en-US')} 個網站</p>` : ''}${table(`<th class="l">網站</th><th class="l">已知技術</th><th class="l">最近檢查</th><th class="l">結果日期</th>${showMail ? '<th class="l">DNS 郵件線索</th>' : ''}`, siteRows, emptySites, showMail ? 5 : 4, 'tech-sites', { className: 'compact-list', order: '技術總數多到少' })}`)}`
    : !technologies.length
      ? `${noSites ? '' : filters}<section class="tech-guidance" data-tech-empty>${emptyCatalog}</section>`
      : `${filters}${section('技術一覽', `<div class="tech-results"><p data-table-count="tech-catalog" data-total="${technologies.length}" role="status">${technologies.length} 項技術 · 網站數 / 比例</p>${search('tech-catalog', '搜尋技術，例如 WordPress')}<label class="tech-sort">排序 <select data-tech-sort aria-label="技術排序"><option value="count">網站數最多</option><option value="name">名稱 A–Z</option></select></label></div><ul id="tech-catalog" class="tech-catalog" aria-label="技術，依網站數排序">${techRows}</ul><div data-tech-empty hidden>${emptyCatalog}</div>`)}`;
  return layout(
    heading,
    {
      title: heading,
      breadcrumbs: chosen ? [['網站技術', '/tech/'], [chosen.name]] : showingSites ? [['網站技術', '/tech/'], ['所有網站']] : [],
      dek: showingSites ? '點選網站查看技術版本、辨識依據與檢查紀錄。' : '從首頁掃描與人工佐證，查詢各網站使用的技術。',
      json: `/api/v1/tech${link({}).slice('/tech/'.length)}`,
      tabs: navigation,
    },
    `<div class="tech-explorer">${content}<div class="tech-lookup-row"><p class="note">${showingSites ? '找不到網站？也可以直接查詢網域。' : noEvidence ? '也可以直接輸入網域，查看已知技術。' : !measured ? '此來源暫時無法計算比例。' : `比例以有掃描結果或人工佐證的 ${measured} 站為分母。一個網站可使用多項技術。`}</p>${lookup}</div></div>`,
    {
      nav: 'tech',
      method: `${techMethod(PRODUCTS.size)}${methodPart('技術', `<p>每項技術出現在幾個網站的首頁；比例的分母是此來源有成功掃描或人工佐證的 ${(c.withEvidence ?? c.withSnapshot).toLocaleString('en-US')} 個網站。一個網站可能使用多項技術。網站數與比例不受檢查結果篩選影響。</p>`)}`,
    },
  );
}

export interface TechViewer {
  loginEnabled: boolean;
  signedIn: boolean;
  message?: string;
  editor?: boolean;
}
const MESSAGES: Record<string, string> = {
  checked: '已重新檢查。',
  recent: `${techConfig().manualCacheHours} 小時內已掃描過首頁，顯示已儲存的結果，沒有重新連線。`,
  busy: '網站技術掃描進行中，請稍後再試。',
  rate_limited: '檢查太頻繁，請稍後再試（每個帳號每小時 10 次）。',
  no_rules: '偵測規則尚未安裝，暫時無法檢查。',
};

const detectionRows = (r: TechRecord) =>
  [...r.detections]
    .sort((a, b) => CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category) || a.name.localeCompare(b.name))
    .map(
      (d) =>
        `<tr><td class="l" data-v="${html(d.name)}">${techChip({ id: d.id, name: d.name })}</td><td class="l" data-v="${CATEGORIES.indexOf(d.category)}">${CATEGORY_LABEL[d.category] ?? html(d.category)}</td><td class="l">${d.version === 'unknown' ? '<span class="muted">不明</span>' : html(d.version)}</td>${sortCell('num', d.confidence, `${Math.round(d.confidence * 100)}%`)}<td class="l wide more prose-cell">${tableDescription(
          d.evidence.map((e) => (e.kind === 'generator' ? `meta generator：${e.value}` : (EVIDENCE_LABEL[e.value] ?? e.value))).join('、'),
        )}</td></tr>`,
    )
    .join('');

/** One domain's result; `known` when it is on a list (then it also has a site page). */
export function techDomainPage(
  domain: string,
  name: string | null,
  record: TechRecord | null,
  known: boolean,
  viewer: TechViewer,
  manual: ManualTech[] = record?.manual ?? [],
) {
  const title = name ?? domain;
  const check = viewer.signedIn
    ? `<form class="inline" method="post" action="/tech/${html(domain)}/check"><button class="primary" type="submit">${record ? '重新掃描首頁' : '掃描首頁'}</button></form>`
    : viewer.loginEnabled
      ? `<a href="/auth/google?next=${encodeURIComponent(`/tech/${domain}/`)}">登入後${record ? '重新檢查' : '立即檢查'}</a>`
      : '';
  const flash =
    viewer.message && MESSAGES[viewer.message]
      ? notice(
          viewer.message === 'checked' ? 'ok' : viewer.message === 'recent' ? 'info' : viewer.message === 'no_rules' ? 'error' : 'warn',
          MESSAGES[viewer.message],
        )
      : '';
  const stat = (label: string, value: string, sub = '') =>
    `<div><span>${label}</span><b>${value || '—'}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
  const mail = record?.dnsMail;
  const mailSection = mail?.providers.length
    ? section(
        'DNS 郵件線索',
        `<p class="body">公開 DNS 的 MX 紀錄指向 ${html(mailNames(mail))}。</p><p class="note">${tw(mail.checkedAt)} 查詢；可能另有其他收信主機。這不是首頁偵測的結果。</p>`,
      )
    : '';
  const manualAction = viewer.editor ? `<a class="manage-action" href="/tech/${html(domain)}/manual/">人工確認技術</a>` : '';
  const nextStep =
    record?.status === 'blocked'
      ? '網站拒絕讀取首頁。本站不繞過防護。若有公開佐證，可交由管理員補登。'
      : record?.status === 'failed'
        ? '這次未能讀取首頁。請稍後再試，或查看其他網站的技術。'
        : !record
          ? known
            ? '此站在追蹤清單中，尚無自動檢查紀錄。'
            : '這個網域不在任何追蹤清單裡，不會自動檢查。'
          : !record.detections.length
            ? '首頁未出現清單內的技術特徵，仍可能使用其他工具。'
            : '';
  const diagnostics = record?.httpStatus
    ? `<details><summary>技術細節</summary>最近嘗試 ${tw(record.lastAttemptAt)} · HTTP ${record.httpStatus}</details>`
    : '';
  const actions = `<div class="tech-actions">${check}${manualAction}${diagnostics}</div>`;
  const evidence = record?.observedAt
    ? `<p class="note">${record.status === 'failed' || record.status === 'blocked' ? '以下為上次成功的結果。' : ''}${tw(record.observedAt)}${record.sourceUrl ? ` · <a href="${html(record.sourceUrl)}" rel="noopener nofollow">${displayHtml(record.sourceUrl)}</a>` : ''}</p>`
    : '';
  const body = `<div class="tech-detail">
    ${
      record
        ? `<div class="stats">${stat('檢查結果', STATUS_LABEL[record.status], record.errorCode ? (ERROR_LABEL[record.errorCode] ?? html(record.errorCode)) : '')}${stat('自動辨識技術', record.observedAt ? `${record.detections.length} 項` : '')}${
            record.observedAt && twDate(record.observedAt) === twDate(record.lastAttemptAt)
              ? stat('檢查日期', twDate(record.observedAt), record.origin === 'blog' ? '來自 blog.observe.tw' : '')
              : `${stat('結果取得於', record.observedAt ? twDate(record.observedAt) : '還沒有', record.origin === 'blog' ? '來自 blog.observe.tw' : '')}${stat('最近一次嘗試', twDate(record.lastAttemptAt))}`
          }</div>`
        : ''
    }
    ${nextStep && !record?.detections.length ? `<div class="tech-guidance">${emptyState(!record ? '還沒檢查過' : '尚無自動辨識的技術', nextStep, '<a class="button" href="/tech/?view=sites">查看其他網站</a>')}</div>` : nextStep ? `<p class="tech-guidance">${nextStep}</p>` : ''}${actions}
    ${
      record?.detections.length
        ? section(
            '偵測到的技術',
            evidence +
              table(
                '<th class="l">技術</th><th class="l" aria-sort="ascending">類別</th><th class="l">版本</th><th class="num">信心</th><th class="l">依據</th>',
                detectionRows(record),
                '',
                5,
                'tech-detections',
                { order: '類別、技術名稱' },
              ),
          )
        : evidence
    }
  </div>`;
  return layout(
    `${title} 的網站技術`,
    {
      title,
      breadcrumbs: known
        ? siteCrumbs({ domain, name: title }, '網站技術')
        : [['網站技術', '/tech/'], ['所有網站', '/tech/?view=sites'], [title]],
      tabs: known
        ? siteTabs(domain, 'tech', !!viewer.editor)
        : pills('技術導覽', [
            ['/tech/', '技術總覽', false],
            ['/tech/?view=sites', '所有網站', true],
          ]),
      dek: `${favicon(domain, title)}<a href="https://${html(domain)}/" rel="noopener">${displayHtml(domain)} ↗</a>`,
      json: `/api/v1/tech/${html(domain)}`,
    },
    `${flash}${body}${mailSection}${manual.length ? section('人工確認的技術', `<p class="note">管理員依公開佐證確認，與自動掃描分開；版本與信心不由自動規則推定。</p><ul>${manual.map((r) => `<li>${html(r.name)} · ${twDate(r.observedAt)} · <a href="${html(r.sourceUrl)}" rel="noopener nofollow">公開佐證</a></li>`).join('')}</ul>`) : ''}`,
    {
      nav: known ? 'table' : 'tech',
      method: `${techMethod(PRODUCTS.size)}${record ? methodPart('偵測到的技術', '<p>「依據」是哪一類規則比對到，不是頁面內容。</p>') : ''}`,
    },
  );
}

/** The site page's block: the technologies by category, linking to /tech/<domain>/. */
export function techSection(domain: string, record: TechRecord | null, manual: ManualTech[] = record?.manual ?? []) {
  const manualList = manual.length
    ? `<p class="note">人工確認（公開佐證，版本未知）：${manual.map((r) => `<a href="${html(r.sourceUrl)}" rel="noopener nofollow">${html(r.name)}</a> · ${twDate(r.observedAt)}`).join('、')}。<a href="/tech/${html(domain)}/">查看來源</a></p>`
    : '';
  if (!record)
    return section(
      '網站技術',
      `${manualList}<p class="note">還沒檢查過這個網站的首頁，排程輪到時會檢查。<a href="/tech/${html(domain)}/">技術頁</a></p>`,
      ' id="tech"',
    );
  const byCategory = CATEGORIES.map((k) => [k, record.detections.filter((d) => d.category === k)] as const).filter(
    ([, list]) => list.length,
  );
  const list = byCategory.length
    ? `<dl class="tech-list">${byCategory.map(([k, items]) => `<dt>${CATEGORY_LABEL[k]}</dt><dd><span class="tags">${items.map((d) => techChip(d)).join('')}</span></dd>`).join('')}</dl>`
    : `<p class="body">${record.observedAt ? '首頁沒有清單內任何技術的痕跡（未辨識）。' : `還沒有成功讀到首頁（${ERROR_LABEL[record.errorCode as TechErrorCode] ?? STATUS_LABEL[record.status]}）。`}</p>`;
  return section(
    '網站技術',
    `${list}${manualList}<p class="note">${record.observedAt ? `${twDate(record.observedAt)} 從首頁偵測${record.origin === 'blog' ? '（blog.observe.tw 的結果）' : ''}。` : ''}<a href="/tech/${html(domain)}/">版本、依據與檢查紀錄</a></p>`,
    ' id="tech"',
  );
}
