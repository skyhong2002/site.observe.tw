import {
  type Collection,
  type CollectionEntry,
  canExpedite,
  coverageFields,
  FIELD_LABELS,
  hasParseError,
  PRIORITY_LABELS,
} from './collection.ts';
import { collectionTags, comparisonNeeds, matchesComparison, splitTags } from './collection-filters.ts';
import type { CollectionReport } from './collection-report.ts';
import { cruxLabel } from './crux.ts';
import { displayDomainText } from './domain-display.ts';
import type { FetchPolicy } from './fetch-policy.ts';
import { shiftMonth } from './metrics.ts';
import { CHANNELS, domainSearch, emptyState, favicon, fieldScope, html, layout, notice, table, tw, unupdatedFilter, vol } from './pages.ts';
import { publicDomain } from './similarweb.ts';
import { limitedTraffic } from './traffic-access.ts';

// The same link works without JavaScript. With it, tables.js fetches the next batch in place.
export const collectionMore = (url: string) => `<a class="collection-more" rel="next" href="${html(url)}">繼續瀏覽</a>`;

// Server sorting applies to the entire result, not just the rows loaded on this page.
// Move the original control on phones so there is still exactly one GET parameter.
export const collectionLine = (
  id: string,
  count: string,
) => `<div class="list-line collection-line"><p class="results-line" role="status" data-table-count="${id}">${count}</p><div class="stack-sort"></div></div>
<script>
(() => {
  const line = document.currentScript.previousElementSibling;
  const order = document.querySelector('.manage-filter select[name=sort]');
  if (!order) return;
  const label = order.closest('label');
  const marker = document.createComment('sort');
  label.before(marker);
  const phone = matchMedia('(max-width: 640px)');
  const move = () => {
    if (phone.matches) line.lastElementChild.append(label);
    else marker.after(label);
  };
  order.setAttribute('form', order.form.id);
  order.addEventListener('change', () => { if (phone.matches) order.form.requestSubmit(); });
  phone.addEventListener('change', move);
  move();
})();
</script>`;
const STATUS: Record<string, string> = {
  complete: '已齊',
  unavailable: '完成 · 來源未提供',
  pending: '待收集',
  'no-estimate-final': '本月無估算',
  partial: '部分資料已存',
  collecting: '收集中',
  refused: '上游拒絕',
  inactive: '未排程',
  deferred: '等候下期',
  retry: '可立即重試',
  'retry-wait': '等待重試時間',
  'manual-needed': '需要補登',
};
export const validCollectionState = (state = '') => (state === 'missing' || Object.hasOwn(STATUS, state) ? state : 'all');
const SOURCES = [
  ['all', '全部來源'],
  ['automatic', '含自動資料'],
  ['manual', '含人工補登'],
  ['community', '含可信社群'],
  ['none', '尚無當月資料'],
];
export const validCollectionSource = (value = '') => (SOURCES.some(([key]) => value === key) ? value : 'all');
const SORTS = [
  ['updated-desc', '更新時間：新到舊'],
  ['previous-desc', '上月台灣造訪：高到低'],
  ['previous-asc', '上月台灣造訪：低到高'],
  ['current-desc', '本月台灣造訪：高到低'],
  ['current-asc', '本月台灣造訪：低到高'],
  ['tags-asc', '標籤：升冪'],
  ['tags-desc', '標籤：降冪'],
  ['updated-asc', '更新時間：舊到新'],
  ['request-desc', '抓取時間：新到舊'],
  ['request-asc', '抓取時間：舊到新'],
  ['retry-asc', '最早可重試時間'],
  ['priority', '收集優先順序'],
  ['crux', 'Chrome 台灣熱門度：高到低'],
];
export const validCollectionSort = (value = '') => (SORTS.some(([key]) => value === key) ? value : 'updated-desc');
export const collectionSearchText = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 500) : '');
const NEEDS = [
  ['all', '全部狀況'],
  ['empty', '完全無資料'],
  ['resolved', '收集完成'],
  ['unresolved', '待確認'],
  ['panel-wait', '暫時跳過'],
  ['panel-error', '最近一次收集失敗'],
  ['panel-parse', '面板解析失敗'],
  ['partial', '缺部分欄位'],
  ...comparisonNeeds.map(([value, label]) => [value, label.replace('比較月', '上月')]),
];
export const comparisonParams = (input: { topic?: string; exclude?: string; needs?: string }) => {
  const params: Record<string, string> = {};
  const wanted = splitTags(input.topic);
  const excluded = splitTags(input.exclude).filter((tag) => !wanted.includes(tag));
  if (wanted.length) params.topic = wanted.join(',');
  if (excluded.length) params.exclude = excluded.join(',');
  if (input.needs && input.needs !== 'all' && NEEDS.some(([k]) => k === input.needs)) params.needs = input.needs;
  return params;
};
type ReportMap = Map<string, CollectionReport['entries'][number]>;
const updatedAt = (e: CollectionEntry) =>
  [e.automaticVisitsAt, e.automaticProfileAt, e.manualUpdatedAt, e.communityProvenance?.fetchedAt].filter(Boolean).sort().at(-1) ?? null;
/** Display ordering only: never change the worker's priority queue. Missing timestamps always go last. */
export function sortCollectionEntries(entries: CollectionEntry[], sort = 'updated-desc', report: ReportMap = new Map()) {
  const selected = validCollectionSort(sort);
  const [field, direction] = selected.split('-');
  const timestamp = (e: CollectionEntry) => (field === 'retry' ? e.nextAttemptAt : field === 'request' ? e.lastRequestAt : updatedAt(e));
  return [...entries].sort((a, b) => {
    if (['previous', 'current', 'tags'].includes(field)) {
      const value = (domain: string) => {
        const row = report.get(domain);
        if (field === 'tags') return row?.topicText || null;
        return (field === 'previous' ? row?.prevTaiwanVisits : row?.taiwanVisits) ?? null;
      };
      const left = value(a.domain),
        right = value(b.domain);
      if (left === null || right === null) return Number(left === null) - Number(right === null);
      const order = typeof left === 'string' ? left.localeCompare(String(right), 'zh-TW') : left - Number(right);
      return (direction === 'asc' ? order : -order) || a.domain.localeCompare(b.domain);
    }
    if (selected === 'priority') return 0;
    if (selected === 'crux') return (a.cruxRank ?? 1e12) - (b.cruxRank ?? 1e12);
    const left = timestamp(a);
    const right = timestamp(b);
    if (!left || !right) return Number(!left) - Number(!right);
    return (selected.endsWith('-asc') ? 1 : -1) * left.localeCompare(right);
  });
}
const matchesSource = (e: CollectionEntry, source: string) =>
  source === 'manual'
    ? e.hasManual
    : source === 'automatic'
      ? e.hasAutomatic
      : source === 'community'
        ? !!e.hasCommunity
        : source === 'none'
          ? !e.hasManual && !e.hasAutomatic && !e.hasCommunity
          : true;
const fieldLabel = (key: string) =>
  key.startsWith('channels.')
    ? `渠道：${CHANNELS.find(([channel]) => key === `channels.${channel}`)?.[1] ?? key.slice(9)}`
    : (FIELD_LABELS[key] ?? key);
const stamp = (iso: string | null) =>
  iso
    ? `<time datetime="${html(iso)}" title="${html(tw(iso))}（台北時間）">${html(new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }))}</time>`
    : '時間未記錄';

const glyph = (kind: string) => {
  const paths: Record<string, string> = {
    automatic: '<path d="M3 7a6 6 0 0 1 10-3l2 2M15 2v4h-4M15 11a6 6 0 0 1-10 3l-2-2M3 16v-4h4"/>',
    manual: '<path d="m3 12 9-9 3 3-9 9-4 1 1-4ZM10 5l3 3"/>',
    mixed: '<path d="M3 4h7M3 8h5M3 12h3m2 1 6-6 2 2-6 6-3 1 1-3Z"/>',
    complete: '<circle cx="9" cy="9" r="7"/><path d="m5 9 3 3 5-6"/>',
    pending: '<circle cx="9" cy="9" r="7"/><path d="M9 5v4l3 2"/>',
  };
  return `<svg class="collection-glyph" width="14" height="14" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[kind] ?? paths.pending}</svg>`;
};
function sourceCell(e: CollectionEntry) {
  if (!e.hasManual && !e.hasAutomatic && !e.hasCommunity) return '<span class="collection-muted" title="尚無當月資料">—</span>';
  const labels = [e.hasAutomatic ? '自動抓取' : '', e.hasManual ? '人工補登' : '', e.hasCommunity ? '可信社群' : ''].filter(Boolean);
  const kind = labels.length > 1 ? 'mixed' : e.hasManual ? 'manual' : 'automatic';
  const label = e.hasAutomatic && e.hasManual ? `自動＋人工${e.hasCommunity ? '＋可信社群' : ''}` : labels.join('＋');
  const details = [
    e.automaticVisitsAt ? `<div>自動流量：${stamp(e.automaticVisitsAt)}</div>` : '',
    e.automaticProfileAt ? `<div>自動組成：${stamp(e.automaticProfileAt)}</div>` : '',
    e.manualUpdatedAt ? `<div>人工補登：${stamp(e.manualUpdatedAt)}</div>` : '',
    e.communityProvenance
      ? `<div>可信社群 ${html(e.communityProvenance.sourceNode)}${e.communityProvenance.manualPanel ? '（面板人工補登，概數）' : ''}：${stamp(e.communityProvenance.fetchedAt)} <a href="/api/v1/contributors/${html(e.domain)}?month=${e.month}">來源</a></div>`
      : '',
  ].join('');
  return `<details class="collection-source"><summary><span class="collection-source-label ${e.hasManual ? 'has-manual' : ''}">${glyph(kind)}${label}</span></summary>${details || '<div>更新時間未記錄。</div>'}</details>`;
}

const panelLabels = {
  ok: '已存資料',
  'no-estimate': '無估算',
  'no-data': '無有效資料',
  error: '面板錯誤',
  browser: '瀏覽器失敗',
  'old-month': '僅舊月份',
  refused: '拒絕或額度限制',
  pending: '收集中',
};
function requestCell(e: CollectionEntry) {
  if (!e.lastRequestAt) return '<span class="collection-muted" title="無本月送出紀錄">—</span>';
  const latest = e.panelHistory.at(-1);
  const outcome =
    latest && latest.at === e.lastRequestAt
      ? panelLabels[latest.result]
      : ((
          {
            ok: '已存資料',
            refused: '上游拒絕',
            'old-month': '僅舊月份',
            error: '失敗',
            'no-data': '無可用資料',
            pending: '處理中',
          } as Record<string, string>
        )[e.lastRequestOutcome ?? ''] ??
        e.lastRequestOutcome ??
        '結果未記錄');
  const code = e.lastRequestHttpStatus;
  const badge =
    code && code !== 200
      ? `<span class="collection-http ${e.lastRequestOutcome === 'refused' || e.lastRequestOutcome === 'error' ? 'is-error' : ''}">${code}</span>`
      : '';
  const history = e.panelHistory.length
    ? `<div>面板紀錄（新到舊）</div>${e.panelHistory
        .slice()
        .reverse()
        .map((r) => `<div>${stamp(r.at)} · ${panelLabels[r.result]}${r.httpStatus ? ' · HTTP ' + Number(r.httpStatus) : ''}</div>`)
        .join('')}`
    : '';
  return `<details class="collection-request"><summary title="${html(outcome)}">${stamp(e.lastRequestAt)}${badge}</summary><div>${html(outcome)}${badge ? ` · HTTP ${code}` : ''}</div>${history}</details>`;
}

function missingCell(e: CollectionEntry) {
  if (e.complete) return `<span class="collection-status is-complete">${glyph('complete')}已齊</span>`;
  const reason = e.panelWait && panelLabels[e.panelWait];
  const status =
    reason && e.nextAttemptAt
      ? `<span class="collection-wait"><span class="collection-status">${glyph('pending')}${reason} · 暫時跳過</span><small>${stamp(e.nextAttemptAt)} 後可重試</small></span>`
      : `<span class="collection-status is-${e.status}">${glyph(e.status === 'manual-needed' ? 'manual' : 'pending')}${e.status === 'retry-wait' && e.nextAttemptAt ? `${stamp(e.nextAttemptAt)} 後重試` : STATUS[e.status]}</span>`;
  const count = `<span class="collection-missing-count">${e.status === 'pending' && !Object.values(e.fields).some(Boolean) ? '無資料 · ' : ''}缺 ${e.missing.length}／${Object.keys(e.fields).length}</span>`;
  const reasons: Record<string, string> = {
    unavailable: '來源未提供',
    'parse-error': '解析失敗',
    uncollected: '尚未收集',
    unknown: '原因未確認',
  };
  const fields = e.missing.map(
    (key) => fieldLabel(key) + (e.panelHistory.length ? ' · ' + (reasons[e.fieldStates[key]] ?? '原因未確認') : ''),
  );

  return `<details class="collection-missing"><summary>${status}${count}</summary><ul>${fields.map((name) => `<li>${html(name)}</li>`).join('')}</ul></details>
    <div class="phone-gap">${status}<div>${count}<p>${html(fields.join('、'))}</p></div></div>`;
}

/** `nodes`: given when collectors each keep their own allowance, even with none active; the single site-wide figures do not apply then. */
function schedulingNote(policy?: FetchPolicy, nodes?: number) {
  if (nodes !== undefined)
    return `<details class="collection-schedule"><summary><strong>Similarweb：${nodes ? `${nodes} 個` : '各'}節點分別收集</strong></summary><p>每個節點有自己的速率與等待時間，沒有單一的全站上限；逐站依收集優先順序分派。各節點現況見<a href="/status/">總覽</a>的技術細節。</p></details>`;
  if (!policy) return '';
  const reason =
    (
      {
        'provider-cooldown': '上游拒絕後冷卻中',
        'hourly-limit': '本機每小時節流',
        'weekly-limit': '本機每週節流',
        'request-spacing': '等待請求間隔',
        'waiting-for-month': '等待新月份',
        'recovery-probe-limit': '等待恢復驗證名額',
        disabled: '自動抓取已停用',
      } as Record<string, string>
    )[policy.reason ?? ''] ?? (policy.recovery ? '低速恢復驗證中' : '自動收集中');
  return `<details class="collection-schedule"><summary><strong>Similarweb：${reason}</strong>${policy.resumeAt ? ` · 全站最早可送出 ${stamp(policy.resumeAt)}` : ''}<span class="collection-rate">每小時最多 ${policy.hourly.limit} 站</span></summary><p>全站共用本機上限、至少間隔 ${policy.minIntervalSeconds} 秒；逐站依收集優先順序安排。此處時間不是每站預約時間。</p></details>`;
}

export function collectionPage(
  collection: Collection,
  months: string[],
  editor: boolean,
  filter = 'all',
  priority = 0,
  page = 1,
  saved = '',
  source = 'all',
  policy?: FetchPolicy,
  sort = 'updated-desc',
  {
    expedite = { enabled: false },
    search = '',
    unupdated = false,
    nodes,
    report = [],
    topic,
    exclude,
    needs,
  }: {
    report?: CollectionReport['entries'];
    topic?: string;
    exclude?: string;
    needs?: string;
    expedite?: { enabled: boolean; notice?: 'add' | 'remove' };
    search?: string;
    unupdated?: boolean;
    nodes?: number;
  } = {},
) {
  const { month, summary } = collection;
  source = validCollectionSource(source);
  sort = validCollectionSort(sort);
  const text = search.toLocaleLowerCase();
  const domain = publicDomain(search);
  const byDomain = new Map(report.map((row) => [row.domain, row]));
  const params = comparisonParams({ topic, exclude, needs });
  const wanted = splitTags(params.topic),
    excluded = splitTags(params.exclude);
  const topics = new Map<string, number>();
  for (const row of report) for (const tag of row.topics) topics.set(tag, (topics.get(tag) ?? 0) + 1);
  for (const tag of [...wanted, ...excluded]) if (!topics.has(tag)) topics.set(tag, 0);
  const matches = (e: CollectionEntry) => {
    const row = byDomain.get(e.domain);
    if (!wanted.every((tag) => row?.topics.includes(tag)) || excluded.some((tag) => row?.topics.includes(tag))) return false;
    if (!params.needs) return true;
    const empty = !Object.values(e.fields).some(Boolean);
    if (params.needs === 'resolved') return e.resolved;
    if (params.needs === 'unresolved') return !e.resolved;
    if (params.needs === 'panel-parse') return hasParseError(e);
    if (params.needs === 'panel-error') return !e.complete && ['error', 'browser', 'no-data'].includes(e.panelHistory.at(-1)?.result ?? '');
    if (params.needs === 'panel-wait') return !!e.panelWait;
    if (params.needs === 'empty') return empty;
    if (params.needs === 'partial') return !empty && !e.complete;
    return !!row && matchesComparison(row, params.needs);
  };
  const eligible = collection.entries.filter(
    (e) =>
      matches(e) &&
      (filter === 'all' || (filter === 'missing' ? !e.complete : e.status === filter)) &&
      (!priority || e.priority === priority) &&
      (!unupdated || !updatedAt(e)) &&
      (!text ||
        (domain !== null && e.domain.includes(domain)) ||
        e.domain.includes(text) ||
        displayDomainText(`${byDomain.get(e.domain)?.name ?? e.name} ${e.domain}`)
          .toLocaleLowerCase()
          .includes(text)),
  );
  const filtered = sortCollectionEntries(
    eligible.filter((e) => matchesSource(e, source)),
    sort,
    byDomain,
  );
  const count = 100;
  const totalPages = Math.max(1, Math.ceil(filtered.length / count));
  const at = Math.min(Math.max(1, Math.floor(page) || 1), totalPages);
  const searchParams: Record<string, string> = search ? { q: search } : {};
  if (unupdated) searchParams.unupdated = '1';
  Object.assign(searchParams, params);
  const extraFields = (includeNeeds = true) =>
    Object.entries(params)
      .filter(([key]) => includeNeeds || key !== 'needs')
      .map(([k, v]) => `<input type="hidden" name="${k}" value="${html(v)}">`)
      .join('');
  const explicitView: Record<string, string> = source === 'none' ? { view: 'collection' } : {};
  const query = (p: number, order = sort, changes: Record<string, string> = {}) =>
    `/status/collection/?${new URLSearchParams({ month, state: filter, priority: String(priority), source, sort: order, page: String(p), ...explicitView, ...searchParams, ...changes })}`;
  const sortHeader = (key: string, label: string) => {
    const active = sort.startsWith(`${key}-`);
    const ascending = sort === `${key}-asc`;
    return `<th class="l"${active ? ` aria-sort="${ascending ? 'ascending' : 'descending'}"` : ''}><a class="collection-sort${active ? ' active' : ''}" href="${html(query(1, `${key}-${active && !ascending ? 'asc' : 'desc'}`))}">${label}<span class="arrow${active ? ' active' : ''}" aria-hidden="true">${active ? (ascending ? '▲' : '▼') : '↕'}</span></a></th>`;
  };
  const rows = filtered
    .slice((at - 1) * count, at * count)
    .map((e, index) => {
      const data = byDomain.get(e.domain);
      const name = data?.name ?? e.name;
      const tags = (data?.topics ?? [])
        .map(
          (tag) =>
            `<a class="tag" href="${html(query(1, sort, { topic: tag, exclude: excluded.filter((t) => t !== tag).join(',') }))}">${html(tag)}</a>`,
        )
        .join('');
      const traffic = (v: number | null | undefined) =>
        limitedTraffic() && (at - 1) * count + index >= 30
          ? '<span title="公開流量僅顯示前 30 站">⋯</span>'
          : v == null
            ? '<span class="muted">—</span>'
            : vol(v);
      const fields = `${extraFields()}<input type="hidden" name="domain" value="${html(e.domain)}"><input type="hidden" name="month" value="${month}"><input type="hidden" name="state" value="${html(filter)}"><input type="hidden" name="filterPriority" value="${priority}"><input type="hidden" name="source" value="${source}"><input type="hidden" name="sort" value="${sort}">${search ? `<input type="hidden" name="q" value="${html(search)}">` : ''}${unupdated ? '<input type="hidden" name="unupdated" value="1">' : ''}${filtered.length && source === 'none' ? '<input type="hidden" name="view" value="collection">' : ''}`;
      const expediteLabel = e.expeditedAt ? '取消插隊' : '插隊';
      const expediteButton =
        editor && expedite.enabled && (e.expeditedAt || canExpedite(e))
          ? `<form method="post" action="/status/collection/priority">${fields}<button type="submit" name="expedite" value="${e.expeditedAt ? 'remove' : 'add'}" aria-label="${html(e.domain)} ${expediteLabel}">${expediteLabel}</button></form>`
          : '';
      const edit = editor
        ? `<details class="collection-edit"><summary title="調整優先級" aria-label="${html(e.domain)} 調整優先級，目前為${html(e.priorityLabel)}">${html(e.priorityLabel)}</summary><form class="priority-form" method="post" action="/status/collection/priority">${fields}<select name="priority" aria-label="${html(e.domain)} 優先級">${PRIORITY_LABELS.map((label, i) => `<option value="${i}"${e.priorityOverride === i ? ' selected' : ''}>${label}</option>`).join('')}</select><button type="submit" aria-label="${html(e.domain)} 儲存優先級">儲存</button></form></details>`
        : '';
      const priorGap = data?.previousMissing.length && (params.needs === 'currentOnly' || params.needs === 'unpaired');
      const fixPrevious = priorGap && !data?.missing.length;
      const action = editor
        ? `<td class="l wide more">${edit}</td><td class="l bare compact-extra"><div class="collection-actions">${expediteButton}<a class="collection-action manage-action${e.complete ? ' is-complete' : ''}" href="/site/${html(e.domain)}/manual/?month=${fixPrevious ? shiftMonth(month, -1) : month}">${glyph('manual')}${fixPrevious ? '補上月' : e.complete || e.hasManual ? '修改' : '補登'}</a></div></td>`
        : '';
      return `<tr data-domain="${html(e.domain)}"><td class="l"><div class="collection-site" title="${html(`${e.name} · ${e.domain}`)}">${favicon(e.domain, e.name)}<a href="/site/${html(e.domain)}/" title="${html(`${e.name} · ${e.domain}`)}">${html(name)}</a></div></td>
        <td class="l bare compact-state">${missingCell(e)}${priorGap ? `<small class="prior-gap">上月缺${html(data.previousMissing.join('、'))}</small>` : ''}</td>
        <td class="num more">${traffic(data?.prevTaiwanVisits)}</td><td class="num more">${traffic(data?.taiwanVisits)}</td>
        <td class="l more bare"><div class="collection-tags" title="${html(data?.topicText ?? '')}">${tags || '—'}</div></td>
        <td class="l more">${e.cruxRank ? cruxLabel(e.cruxRank) : '<span class="collection-muted">—</span>'}</td>
        <td class="l more wide">${sourceCell(e)}</td>
        <td class="l compact-metric">${updatedAt(e) ? stamp(updatedAt(e)) : '<span class="collection-muted">尚未更新</span>'}</td>
        <td class="l more wide">${requestCell(e)}</td>${action}</tr>`;
    })
    .join('');
  // A search or filter that finds nothing keeps its controls, so it can be corrected on the spot.
  const orderControl = !collection.entries.length
    ? ''
    : `<label class="select-field"><span>排序</span><select name="sort">${SORTS.filter(([key]) => editor || key !== 'priority')
        .map(([value, label]) => `<option value="${value}"${sort === value ? ' selected' : ''}>${label}</option>`)
        .join('')}</select></label>`;
  const otherFilters = `<label class="select-field"><span>月份</span><select name="month">${months.map((m) => `<option value="${m}"${m === month ? ' selected' : ''}>${m.slice(0, 4)}/${m.slice(4)}</option>`).join('')}</select></label><label class="select-field"><span>狀態</span><select name="state">${[['missing', '還缺欄位'], ['all', '全部'], ...Object.entries(STATUS)].map(([value, label]) => `<option value="${value}"${filter === value ? ' selected' : ''}>${label}</option>`).join('')}</select></label><label class="select-field"><span>來源</span><select name="source">${SOURCES.map(([value, label]) => `<option value="${value}"${source === value ? ' selected' : ''}>${label}（${eligible.filter((e) => matchesSource(e, value)).length}）</option>`).join('')}</select></label>${editor ? `<label class="select-field"><span>優先級</span><select name="priority">${['全部', ...PRIORITY_LABELS.slice(1)].map((label, i) => `<option value="${i}"${priority === i ? ' selected' : ''}>${label}</option>`).join('')}</select></label>` : priority ? `<input type="hidden" name="priority" value="${priority}">` : ''}`;
  const gapControl = `<label class="select-field"><span>缺漏</span><select name="needs">${NEEDS.map(([key, label]) => `<option value="${key}"${params.needs === key ? ' selected' : ''}>${label}</option>`).join('')}</select></label>`;
  const tagControls = collectionTags(topics, wanted, excluded, (changes) => query(1, sort, changes));
  const selected = [
    filter === 'missing' ? '還缺欄位' : STATUS[filter],
    source !== 'all' && SOURCES.find(([key]) => key === source)?.[1],
    priority ? `優先級：${PRIORITY_LABELS[priority]}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const controls = !collection.entries.length
    ? ''
    : `<form id="collection-filter" class="manage-filter" method="get"><input type="hidden" name="view" value="collection">${domainSearch(search)}${orderControl}${gapControl}<button type="submit">套用</button>${unupdatedFilter(unupdated, true)}<details><summary>進階篩選${selected ? ' · ' + html(selected) : ''}</summary><div class="toolbar">${otherFilters}<button type="submit">套用進階條件</button></div></details>${selected || sort !== 'updated-desc' || search || unupdated || extraFields() ? `<a href="/status/collection/?month=${month}">清除條件</a>` : ''}${extraFields(false)}<div class="chip-rows">${tagControls}</div></form>`;
  const empty = collection.entries.length
    ? emptyState(
        '沒有符合條件的網域',
        '這個月的網站都不符合目前的搜尋或篩選條件。',
        `<a class="button" href="/status/collection/?month=${month}&amp;state=all">查看本月全部網站</a>`,
      )
    : emptyState('這個月還沒有追蹤網站', '尚未建立本月的收集名單。', '<a class="button" href="/watch/">查看追蹤名單</a>');
  const priorities = `<details class="collection-overview"><summary>各優先級進度</summary>${table('<th class="l">優先級</th><th class="num">收集完成</th><th class="num">數值已齊</th><th class="num">追蹤</th>', summary.priorities.map((p) => `<tr><td class="l" data-v="${p.priority}">${p.label}</td><td class="num">${p.resolved}</td><td class="num">${p.complete}</td><td class="num">${p.total}</td></tr>`).join(''), '', 4, 'collection-summary', { pin: false, order: '優先級高到低' })}</details>`;
  const monthTools = editor
    ? `<details class="collection-tools"><summary>管理月份清單</summary><form class="month-form" method="post" action="/status/collection/month"><label>月份 <input name="month" pattern="20[0-9]{2}(0[1-9]|1[0-2])" inputmode="numeric" minlength="6" maxlength="6" size="8" placeholder="YYYYMM" required></label><button type="submit">建立</button></form></details>`
    : '';
  const progress = collection.entries.length
    ? `<div class="collection-info"><details class="collection-counts"><summary>進度說明</summary><p>統計當月全部追蹤網站。收集完成包含必填數值已齊、其餘必填項確認未提供、本月確認無估算或因無估算等候下期。來源未提供不填 0，原因未確認和解析失敗不算完成。還缺欄位的 ${summary.total - summary.complete} 站中，${summary.missingVisits} 站缺造訪量，${summary.partial} 站有造訪量但缺其他欄位。需人工補登是指無法再自動補齊的網站，可能已有部分資料。時間均為台北時間。</p></details>${editor ? priorities : ''}${schedulingNote(policy, nodes)}</div>`
    : '';
  const method = `${monthTools}${progress}<p>上月台灣、本月台灣為 ${shiftMonth(month, -1)} 和 ${month} 的台灣造訪估算。公開版僅顯示每次篩選前 30 站的流量。完全無資料與部分缺漏依全部 11 欄判定，兩期比較依報表 4 欄判定。</p><h3>資料來源與時間</h3><p>自動抓取與人工補登皆為 Similarweb 資料。來源筆數套用目前的月份、搜尋與其他篩選。來源依該月已存紀錄判定。含人工補登也包含自動與人工都有資料的網域，兩類數字不可相加。點開來源可分別查看自動流量、自動組成、人工與社群更新時間。最近送出只列明確記有目標月份的請求，包含拒絕；無紀錄不等於從未抓過。預設依最新更新時間由新到舊排列，取當月自動流量、自動組成、人工補登與可信社群的最近更新；最近抓取則只看實際請求時間，失敗不算資料更新。未記錄時間的網域排在最後。畫面排序不影響抓取優先順序。所有時間為台北時間。</p><h3>完整資料與收集順序</h3><p>完整需有正數造訪量、Direct／Search Organic／Social Organic／Referrals／Display Ads／AI 六個渠道的明確值、國家占比及跳出率／每次頁數／停留時間；搜尋廣告、社群廣告、電子郵件、聯盟行銷常在小網站沒有可測值，因此不列為缺漏。未知不當作零。自動資料與人工補登可合併滿足不同欄位，原始資料各自保留。</p><p>平台若顯示 &lt;0.1%，渠道欄位請留白表示未知；若要保存界線值，可在平台詳細分布填寫 &lt;0.1%，不把它誤記成確切的 0。</p><p>核心名單依上月台灣流量取前 ${collection.settings.coreDomains} 個${editor ? '，管理員可指定必抓或調整優先級' : ''}。${summary.panelMode ? '同級優先收集新站。確認無估算後等 7 天，連續兩次就停止當月重試。解析失敗依序等待 6、24 小時，瀏覽器失敗等待 30 分鐘、6、24 小時，仍失敗再人工檢查。已存部分資料的站只在有可補欄位時升級。' : `同級先擴大覆蓋，每五個可送名額保留一個重試；一般重試間隔 ${collection.settings.retryHours} 小時，最多計入 ${collection.settings.maxAttempts} 次後列為需補登。`}</p>${editor && expedite.enabled ? '<p>管理員可為本期尚待自動收集的網站插隊。已插隊的網站依登記先後優先抓取，仍受重試間隔與收集限速約束。一次非拒絕的抓取完成後，網站回到一般收集順序。</p>' : ''}<p>只收到舊月份的回應不耗目標月份重試次數，尚未取得新月份資料時依探查間隔等候。舊月份缺漏不刪除，端點已不再提供的組成列為需補登。最早可重試僅反映逐站等待，仍受全域冷卻及限速約束；不是預約時間。實際送出結果請看<a href="/status/">資料更新狀態</a>。</p>`;
  const feedback =
    expedite.notice === 'add'
      ? `已將 ${html(saved)} 加入優先抓取。`
      : expedite.notice === 'remove'
        ? `已取消 ${html(saved)} 的插隊。`
        : `已儲存 ${html(saved)} 的優先級。`;
  return layout(
    '逐站資料',
    {
      title: `${month.slice(0, 4)}/${month.slice(4)} 逐站資料`,
      json: `/api/v1/collection?month=${month}`,
    },
    `${editor && saved ? notice('ok', feedback) : ''}${
      collection.entries.length
        ? `${fieldScope(month, 'all', { report: 4, all: Object.keys(coverageFields(null, []).fields).length }, search)}<div class="collection-totals">
      ${summary.panelMode ? `<a href="/status/collection/?month=${month}&needs=resolved">收集完成<strong>${summary.resolved} <small>/ ${summary.total} 站</small></strong></a>` : ''}
      <a href="/status/collection/?month=${month}&state=complete">數值已齊<strong>${summary.complete} <small>/ ${summary.total} 站</small></strong></a>
      ${summary.panelMode ? '' : `<a href="/status/collection/?month=${month}&state=missing">還缺欄位<strong>${summary.total - summary.complete}</strong></a>`}
      <span>有造訪量<strong>${summary.withVisits}</strong></span>
      <a href="/status/collection/?month=${month}&state=manual-needed">需人工補登<strong>${summary.manualNeeded}</strong></a>
    </div>`
        : ''
    }
    <section class="collection-list" aria-label="逐站缺漏">${controls}${filtered.length ? collectionLine('collection-entries', `${filtered.length} 站`) : ''}${table(`<th class="l">網站</th><th class="l">狀態／缺漏</th>${sortHeader('previous', '上月台灣')}${sortHeader('current', '本月台灣')}${sortHeader('tags', '標籤')}<th class="l"${sort === 'crux' ? ' aria-sort="ascending"' : ''}><a class="collection-sort${sort === 'crux' ? ' active' : ''}" href="${html(query(1, 'crux'))}" title="Chrome UX Report 最新一期的台灣級距">Chrome 台灣<span class="arrow${sort === 'crux' ? ' active' : ''}" aria-hidden="true">${sort === 'crux' ? '▲' : '↕'}</span></a></th><th class="l">資料來源</th>${sortHeader('updated', '最新更新')}${sortHeader('request', '最近抓取')}${editor ? '<th class="l">優先級</th><th class="l">操作</th>' : ''}`, rows, empty, editor ? 11 : 9, 'collection-entries', { sortable: false, className: 'collection-table compact-list' })}${at < totalPages ? collectionMore(query(at + 1)) : ''}</section>`,
    { nav: 'collection', method },
  );
}
