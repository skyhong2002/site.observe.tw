import type { Collection } from './collection.ts';
import { coverageFields, PRIORITY_LABELS } from './collection.ts';
import { collectionLine } from './collection-pages.ts';
import type { Pool } from './db.ts';
import { type ManagedSite, managedSites } from './metadata.ts';
import { monthView, type SiteMonth } from './metrics.ts';
import {
  chipRow,
  domainSearch,
  emptyState,
  favicon,
  fieldScope,
  html,
  layout,
  notice,
  SOURCE_LABEL,
  sourceOf,
  table,
  vol,
} from './pages.ts';
import { limitRows } from './traffic-access.ts';
import { unitLine } from './units.ts';

export interface CollectionReportQuery {
  month?: string;
  saved?: string;
  from?: string;
  topic?: string;
  exclude?: string;
  watchSource?: string;
  q?: string;
  needs?: string;
  sort?: string;
  source?: string;
  state?: string;
  priority?: string;
  page?: string;
  view?: string;
}
const REPORT_FIELDS = { visits: '造訪量', searchShare: '搜尋造訪', aiShare: 'AI', taiwanShareUsed: '台灣占比' } as const;
const reportKeys = Object.keys(REPORT_FIELDS) as (keyof typeof REPORT_FIELDS)[];
const SORTS = [
  ['prevVisits', '比較月全站造訪'],
  ['prevTaiwanVisits', '比較月台灣造訪量'],
  ['prevSearchVisits', '比較月搜尋造訪'],
  ['prevAiVisits', '比較月 AI'],
  ['visits', '當月全站造訪'],
  ['taiwanVisits', '當月台灣造訪量'],
  ['searchVisits', '當月搜尋造訪'],
  ['aiVisits', '當月 AI'],
  ['taiwanSearchVisits', '當月台灣搜尋'],
  ['taiwanAiVisits', '當月台灣 AI'],
  ['taiwanShare', '當月台灣占比'],
  ['growth', '台灣造訪區間變化'],
  ['topicText', '標籤'],
  ['name', '網站名稱'],
] as const;
const split = (value = '') => [
  ...new Set(
    value
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean),
  ),
];
const label = (month: string) => `${month.slice(0, 4)}/${month.slice(4)}`;

export function prepareCollectionReport(collection: Collection, current: SiteMonth[], previous: SiteMonth[], metadata: ManagedSite[]) {
  const sites = new Map(metadata.map((site) => [site.domain, site]));
  const now = new Map(current.map((site) => [site.domain, site]));
  const before = new Map(previous.map((site) => [site.domain, site]));
  return collection.entries.map((entry) => {
    const site = sites.get(entry.domain);
    const currentRow = now.get(entry.domain);
    const prev = before.get(entry.domain);
    const missing = reportKeys.filter((key) => currentRow?.[key] == null).map((key) => REPORT_FIELDS[key]);
    const metric = (row: SiteMonth | undefined, key: 'searchShare' | 'aiShare') =>
      row?.visits != null && row[key] != null ? row.visits * row[key] : null;
    const taiwan = currentRow?.visits != null && currentRow.taiwanShareUsed != null ? currentRow.visits * currentRow.taiwanShareUsed : null;
    const prevTaiwan = prev?.visits != null && prev.taiwanShareUsed != null ? prev.visits * prev.taiwanShareUsed : null;
    return {
      ...entry,
      topicText: (currentRow?.topics ?? site?.topics ?? prev?.topics ?? []).join('、'),
      taiwanShare: currentRow?.taiwanShareUsed ?? null,
      taiwanSearchVisits: taiwan !== null && currentRow?.searchShare != null ? taiwan * currentRow.searchShare : null,
      taiwanAiVisits: taiwan !== null && currentRow?.aiShare != null ? taiwan * currentRow.aiShare : null,
      growth: taiwan !== null && prevTaiwan !== null && prevTaiwan > 0 ? taiwan / prevTaiwan - 1 : null,
      name: currentRow?.name ?? site?.name ?? prev?.name ?? entry.name,
      topics: currentRow?.topics ?? site?.topics ?? prev?.topics ?? [],
      watchSources: [...new Set(entry.sources.map(sourceOf))],
      missing,
      visits: currentRow?.visits ?? null,
      searchVisits: metric(currentRow, 'searchShare'),
      aiVisits: metric(currentRow, 'aiShare'),
      taiwanVisits:
        currentRow?.visits != null && currentRow.taiwanShareUsed != null ? currentRow.visits * currentRow.taiwanShareUsed : null,
      prevVisits: prev?.visits ?? null,
      prevSearchVisits: metric(prev, 'searchShare'),
      prevAiVisits: metric(prev, 'aiShare'),
      prevTaiwanVisits: prev?.visits != null && prev.taiwanShareUsed != null ? prev.visits * prev.taiwanShareUsed : null,
    };
  });
}
export async function loadCollectionReport(pool: Pool, collection: Collection, from: string) {
  const [current, previous, metadata] = await Promise.all([monthView(pool, collection.month), monthView(pool, from), managedSites(pool)]);
  return { entries: prepareCollectionReport(collection, current, previous, metadata), current, previous };
}
export type CollectionReport = Awaited<ReturnType<typeof loadCollectionReport>>;

export function collectionReportPage(
  collection: Collection,
  months: string[],
  from: string,
  data: CollectionReport,
  query: CollectionReportQuery,
  editor = false,
) {
  const month = collection.month;
  const wanted = split(query.topic);
  const excluded = split(query.exclude ?? '非台灣').filter((tag) => !wanted.includes(tag));
  const watchSource = query.watchSource ?? '';
  const q = (query.q ?? '').trim().toLocaleLowerCase();
  const source = ['none', 'all', 'automatic', 'manual', 'community'].includes(query.source ?? '') ? query.source! : 'none';
  const needs = ['report', 'all', 'visits', 'empty', 'partial'].includes(query.needs ?? '') ? query.needs! : 'all';
  const sort = SORTS.flatMap(([key]) => [`${key}-desc`, `${key}-asc`]).includes(query.sort ?? '') ? query.sort! : 'prevVisits-desc';
  const params = new URLSearchParams({
    month,
    from,
    view: 'report',
    source,
    needs,
    sort,
    topic: wanted.join(','),
    exclude: excluded.join(','),
    watchSource,
    q: query.q ?? '',
  });
  if (query.state) params.set('state', query.state);
  if (query.priority) params.set('priority', query.priority);
  const href = (changes: Record<string, string | number> = {}) => {
    const next = new URLSearchParams(params);
    next.set('page', '1');
    for (const [key, value] of Object.entries(changes)) next.set(key, String(value));
    return `/status/collection/?${next}`;
  };
  const inSource = data.entries.filter((entry) => !watchSource || entry.watchSources.includes(watchSource));
  const topics = new Map<string, number>();
  for (const entry of inSource) for (const tag of entry.topics) topics.set(tag, (topics.get(tag) ?? 0) + 1);
  // Include every tag, including tags without missing sites, to keep the report scope discoverable.
  const beforeExclusions = inSource.filter(
    (entry) =>
      wanted.every((tag) => entry.topics.includes(tag)) &&
      (!q || `${entry.name} ${entry.domain}`.toLocaleLowerCase().includes(q)) &&
      (!query.state || query.state === 'all' || (query.state === 'missing' ? !entry.complete : entry.status === query.state)) &&
      (!Number(query.priority) || entry.priority === Number(query.priority)),
  );
  const omitted = new Set(beforeExclusions.filter((entry) => excluded.some((tag) => entry.topics.includes(tag))));
  const scoped = beforeExclusions.filter((entry) => !omitted.has(entry));
  // Compare the same four report fields in the counts and the links. A site can have a collection record with no report values.
  const gaps = (entry: CollectionReport['entries'][number]) =>
    entry.missing.length === reportKeys.length ? 'empty' : entry.missing.length ? 'partial' : 'complete';
  const empty = scoped.filter((entry) => gaps(entry) === 'empty');
  const partial = scoped.filter((entry) => gaps(entry) === 'partial');
  const matches = scoped.filter(
    (entry) =>
      (source === 'all' ||
        (source === 'none'
          ? !entry.hasAutomatic && !entry.hasManual && !entry.hasCommunity
          : source === 'manual'
            ? entry.hasManual
            : source === 'community'
              ? entry.hasCommunity
              : entry.hasAutomatic)) &&
      (needs === 'all' ||
        (needs === 'visits' ? entry.visits === null : needs === 'report' ? entry.missing.length > 0 : gaps(entry) === needs)),
  );
  const selectedGap =
    source === 'all'
      ? needs
      : source === 'none' && needs === 'all' && matches.length === empty.length && matches.every((e) => gaps(e) === 'empty')
        ? 'empty'
        : '';
  const gapLink = (key: string, label: string, count: number) =>
    `<a href="${html(href({ source: 'all', needs: key }))}"${selectedGap === key ? ' aria-current="true"' : ''}>${label} <b>${count}</b></a>`;
  const gapLinks = `<nav class="report-gaps" aria-label="待補範圍">${gapLink('report', '還缺欄位', empty.length + partial.length)}${gapLink('empty', '完全沒有資料', empty.length)}${gapLink('partial', '缺部分欄位', partial.length)}</nav>`;
  const exclusion =
    excluded.length && omitted.size
      ? `已排除「${html(excluded.join('、'))}」${omitted.size} 站，其中 ${[...omitted].filter((entry) => entry.missing.length).length} 站待補。<a href="${html(href({ exclude: '' }))}">全部納入</a>`
      : excluded.length
        ? `排除「${html(excluded.join('、'))}」不影響目前結果。<a href="${html(href({ exclude: '' }))}">取消排除</a>`
        : '未排除任何標籤。';
  // A full collection can lack a report value (and vice versa). Compare actual overlaps, never subtract unrelated totals.
  const compare = (state: 'missing' | 'manual-needed', label: string) => {
    const incomplete = beforeExclusions.filter((entry) => (state === 'missing' ? !entry.complete : entry.status === state));
    if (!incomplete.length) return '';
    const isGap = (entry: CollectionReport['entries'][number]) => (state === 'missing' ? !!entry.missing.length : gaps(entry) === 'empty');
    const shared = incomplete.filter(isGap);
    const outside = shared.filter((entry) => omitted.has(entry)).length;
    const other = incomplete.length - shared.length;
    const parts = [
      `${state === 'missing' ? '報表還缺' : '完全沒有資料'} ${shared.length - outside} 站`,
      outside ? `被排除的 ${outside} 站` : '',
      other ? `${state === 'missing' ? '報表已齊' : '已有報表數值'} ${other} 站` : '',
    ].filter(Boolean);
    return `<p>${label} ${incomplete.length} 站＝${parts.join('＋')}。</p>`;
  };
  const comparison = compare('missing', '全部欄位還缺') + compare('manual-needed', '需人工補登');
  const scopeNote = `<div class="report-scope"><span>${exclusion}</span>${comparison ? `<details><summary>和「全部欄位」的數量差在哪</summary><div>${comparison}<p>依目前的搜尋、追蹤來源與選取標籤計算，含被排除的網站。需人工補登指自動收集無法再補齊。</p></div></details>` : ''}</div>`;
  const [key, direction] = sort.split('-') as [(typeof SORTS)[number][0], string];
  matches.sort((a, b) => {
    const left = a[key];
    const right = b[key];
    if (left === null || right === null) return Number(left === null) - Number(right === null);
    const order = typeof left === 'string' && typeof right === 'string' ? left.localeCompare(right, 'zh-TW') : Number(left) - Number(right);
    return (direction === 'asc' ? 1 : -1) * order || a.domain.localeCompare(b.domain);
  });
  const visible = limitRows(matches);
  const pages = Math.max(1, Math.ceil(visible.length / 100));
  const page = Math.max(1, Math.min(pages, Math.floor(Number(query.page)) || 1));
  const sources = [...new Set(data.entries.flatMap((entry) => entry.watchSources))];
  const chips =
    chipRow(
      '追蹤來源',
      { href: html(href({ watchSource: '' })), text: '全部來源', on: !watchSource },
      sources.map((value) => ({
        href: html(href({ watchSource: watchSource === value ? '' : value })),
        text: html(SOURCE_LABEL[value] ?? value),
        count: data.entries.filter((entry) => entry.watchSources.includes(value)).length,
        on: watchSource === value,
      })),
    ) +
    chipRow(
      '網站標籤',
      { href: html(href({ topic: '', exclude: '' })), text: '全部標籤', on: !wanted.length && !excluded.length },
      [...topics]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([tag, count]) => {
          const on = wanted.includes(tag);
          const out = excluded.includes(tag);
          return {
            href: html(
              href({
                topic: (on ? wanted.filter((t) => t !== tag) : out ? wanted : [...wanted, tag]).join(','),
                exclude: (on ? [...excluded, tag] : excluded.filter((t) => t !== tag)).join(','),
              }),
            ),
            text: html(tag),
            count,
            on,
            excluded: out,
          };
        }),
      15,
      '按一下選取標籤（可多選，需同時符合），再按一下排除，第三下取消',
    );
  const select = (name: string, text: string, options: Array<[string, string]>, selected: string) =>
    `<label class="select-field"><span>${text}</span><select name="${name}">${options.map(([value, caption]) => `<option value="${html(value)}"${value === selected ? ' selected' : ''}>${html(caption)}</option>`).join('')}</select></label>`;
  const keep = [...params]
    .filter(([name]) => !['month', 'from', 'source', 'needs', 'sort', 'q', 'page'].includes(name))
    .map(([name, value]) => `<input type="hidden" name="${html(name)}" value="${html(value)}">`)
    .join('');
  const scope = [
    source === 'none'
      ? '尚無當月資料'
      : source === 'all'
        ? ''
        : { automatic: '含自動資料', manual: '含人工補登', community: '含可信社群' }[source],
    ({ report: '還缺欄位', empty: '完全沒有資料', partial: '缺部分欄位', visits: '缺造訪量' } as Record<string, string>)[needs],
    SOURCE_LABEL[watchSource] ?? watchSource,
    query.state &&
      query.state !== 'all' &&
      (
        {
          missing: '還缺全部欄位中的任一項',
          complete: '全部欄位已齊',
          pending: '待收集',
          retry: '可立即重試',
          'retry-wait': '等待重試',
          'manual-needed': '需人工補登',
        } as Record<string, string>
      )[query.state],
    PRIORITY_LABELS[Number(query.priority)] && Number(query.priority) ? `優先級：${PRIORITY_LABELS[Number(query.priority)]}` : '',
    ...wanted,
    sort !== 'prevVisits-desc' && SORTS.find(([value]) => value === key)?.[1] + (direction === 'desc' ? '由高到低' : '由低到高'),
  ]
    .filter(Boolean)
    .join(' · ');
  const form = !collection.entries.length
    ? ''
    : `<form id="report-filter" class="manage-filter" method="get">${keep}${domainSearch(query.q)}<details><summary>篩選與排序${scope ? ' · ' + html(scope) : ''}</summary><div class="toolbar">${select(
        'month',
        '報表月份',
        months.map((m) => [m, label(m)]),
        month,
      )}${select(
        'from',
        '比較月份',
        months.filter((m) => m < month).map((m) => [m, label(m)]),
        from,
      )}${select(
        'source',
        '當月資料',
        [
          ['none', '尚無自動、人工或社群資料'],
          ['all', '全部'],
          ['automatic', '含自動資料'],
          ['manual', '含人工補登'],
          ['community', '含可信社群'],
        ],
        source,
      )}${select(
        'needs',
        '報表欄位',
        [
          ['all', '全部狀況'],
          ['report', '還缺欄位'],
          ['empty', '完全沒有資料'],
          ['partial', '缺部分欄位'],
          ['visits', '缺造訪量'],
        ],
        needs,
      )}${select(
        'sort',
        '排序',
        SORTS.flatMap(([value, text]) => [
          [`${value}-desc`, `${text}：${value === 'name' || value === 'topicText' ? '降冪' : '高到低'}`],
          [`${value}-asc`, `${text}：${value === 'name' || value === 'topicText' ? '升冪' : '低到高'}`],
        ]),
        sort,
      )}<button type="submit">套用</button></div><div class="chip-rows">${chips}</div></details>${q || wanted.length || watchSource || query.priority || (query.state && query.state !== 'all') ? `<a href="/status/collection/?month=${month}&amp;view=report&amp;source=all&amp;needs=report">清除條件</a>` : ''}</form>`;
  const numeric = (value: number | null) => (value === null ? '<span class="muted">—</span>' : vol(value));
  const numberHeader = (value: string, text: string) =>
    `<th class="num"${key === value ? ` aria-sort="${direction === 'asc' ? 'ascending' : 'descending'}"` : ''}><a href="${html(href({ sort: `${value}-${key === value && direction === 'desc' ? 'asc' : 'desc'}` }))}">${text}<span class="arrow${key === value ? ' active' : ''}" aria-hidden="true">${key === value ? (direction === 'asc' ? '▲' : '▼') : '↕'}</span></a></th>`;
  const rows = visible
    .slice((page - 1) * 100, page * 100)
    .map((entry) => {
      const tags = entry.topics
        .map(
          (tag, i) =>
            `<a class="tag${i >= 3 ? ' over' : ''}" href="${html(href({ topic: tag, exclude: excluded.filter((t) => t !== tag).join(',') }))}">${html(tag)}</a>`,
        )
        .join('');
      const complete = entry.missing.length === 0;
      const count = `缺 ${entry.missing.length}／${reportKeys.length}`;
      const action = editor
        ? `<td class="l bare compact-extra"><a class="manage-action${complete ? ' is-complete' : ''}" href="/site/${html(entry.domain)}/manual/?month=${month}">${complete || entry.hasManual ? '修改' : '補登'}</a></td>`
        : '';
      return `<tr><td class="l"><div class="report-site">${favicon(entry.domain, entry.name)}<a href="/site/${html(entry.domain)}/" title="${html(`${entry.name} · ${entry.domain}`)}">${html(entry.name)}</a></div></td>
      <td class="l wide bare more"><span class="tags" title="${html(entry.topicText)}">${tags}${entry.topics.length > 3 ? `<span class="tag-rest">+${entry.topics.length - 3}</span>` : ''}</span></td>
      <td class="num compact-metric">${numeric(entry.prevVisits)}</td><td class="num more">${numeric(entry.prevSearchVisits)}</td><td class="num more">${numeric(entry.prevAiVisits)}</td>
      <td class="l bare report-gap compact-state">${!complete ? `<details class="report-missing"><summary>${count}</summary><ul>${entry.missing.map((field) => `<li>${html(field)}</li>`).join('')}</ul></details><div class="phone-gap">${count}<p>${html(entry.missing.join('、'))}</p></div>` : '<span class="muted">已齊</span>'}</td>${action}</tr>`;
    })
    .join('');
  const csvParams = new URLSearchParams({
    month,
    from,
    topic: wanted.join(','),
    exclude: excluded.join(','),
    source: watchSource,
    q: query.q ?? '',
  });
  const reportHash = new URLSearchParams({
    to: month,
    from,
    topic: wanted.join(','),
    exclude: excluded.join(','),
    source: watchSource,
    q: query.q ?? '',
  });
  const emptyResult = !data.entries.length
    ? emptyState('這個月還沒有追蹤網站', '尚未建立本月的收集名單。', '<a class="button" href="/watch/">查看追蹤名單</a>')
    : data.entries.some((e) => e.missing.length)
      ? emptyState(
          '目前沒有符合條件的網站',
          '這組搜尋與篩選條件下沒有符合的報表資料。',
          `<a class="button" href="/status/collection/?month=${month}&amp;view=report&amp;source=all&amp;needs=report&amp;exclude=">查看本月還缺欄位的網站</a>`,
        )
      : emptyState(
          '本月報表欄位已齊全',
          '所有網站都有四項報表資料。',
          `<a class="button" href="/status/collection/?month=${month}&amp;state=all">查看全部欄位</a>`,
        );
  const pager = `<nav class="pagination" aria-label="待補資料分頁"><span>符合條件 ${matches.length} 個 · 第 ${page} / ${pages} 頁</span><span>${page > 1 ? `<a href="${html(href({ page: page - 1 }))}">上一頁</a>` : ''} ${page < pages ? `<a href="${html(href({ page: page + 1 }))}">下一頁</a>` : ''}</span></nav>`;
  return layout(
    '逐站資料',
    {
      title: `${label(month)} 逐站資料`,
      dek: '這個月每個網站收到哪些資料、還缺什麼',
      actions: `<a href="/api/v1/rankings.csv?${html(csvParams.toString())}">下載<span class="report-action-detail">報表</span> CSV</a><a href="/#${html(reportHash.toString())}"><span class="report-action-detail">查看</span>流量報表</a>`,
    },
    `${editor && query.saved ? notice('ok', `已儲存 ${html(query.saved)} 的優先級。`) : ''}${data.entries.length ? fieldScope(month, 'report', { report: reportKeys.length, all: Object.keys(coverageFields(null, []).fields).length }, query.q) : ''}${form}
    ${
      beforeExclusions.length
        ? `${gapLinks}${scopeNote}
    ${matches.length ? collectionLine('report-collection', `${matches.length} 個網站${visible.length < matches.length ? `，公開頁顯示前 ${visible.length} 個` : ''}`) : ''}`
        : ''
    }
    ${pages > 1 ? pager : ''}${matches.length ? unitLine() : ''}${table(`<th class="l">網站</th><th class="l">標籤</th>${numberHeader('prevVisits', `${label(from)} 全站造訪`)}${numberHeader('prevSearchVisits', '搜尋造訪')}${numberHeader('prevAiVisits', 'AI 造訪')}<th class="l">缺漏</th>${editor ? '<th class="l">操作</th>' : ''}`, rows, emptyResult, editor ? 7 : 6, 'report-collection', { sortable: false, className: 'report-collection-table compact-list' })}${pages > 1 ? pager : ''}`,
    {
      nav: 'collection',
      method:
        '<p>造訪量為 Similarweb 估算。k、m、b 分別代表千、百萬、十億次。公開數值以兩位有效數字顯示，每次篩選最多列出 30 站。管理員可查看完整資料。</p><p>標籤與追蹤來源套用於整份待製作報表。報表缺資料指造訪量、搜尋造訪、AI 或台灣占比仍未知。搜尋造訪依自然搜尋占比估算。「全部欄位」還會檢查六個必要渠道與互動資料。四個欄位都未知才算完全沒有資料，明確的零值不算缺漏。上方三種待補範圍以相同的追蹤來源、標籤與搜尋條件計算，不限當月資料來源。</p><p>下載的 CSV 包含所選標籤、來源與搜尋範圍的整份報表，不限目前顯示的缺漏清單；同一列附當月與比較月數值，只有比較月資料的網站也保留。名次與比較月名次依台灣造訪量排列，造訪量排名、搜尋排行與 AI 排行則分別依各自的全站數值排列。各月排名先在所選標籤與來源範圍內計算，再套用名稱搜尋；缺值留白，所有造訪次數以百萬為單位。</p>',
    },
  );
}
