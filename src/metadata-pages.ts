import {
  type ManualMonth,
  manualChannels,
  manualDesktopChannels,
  manualDetailFields,
  manualDetailValues,
  proUrl,
  recentMonths,
  validManualMonth,
} from './manual.ts';
import { breakdownFields, breakdownTotals } from './manual-breakdowns.ts';
import { MANUAL_FORM_SCRIPT } from './manual-form-script.ts';
import { OCR_IMPORTER, OCR_STYLE } from './manual-ocr.ts';
import type { ManagedSite } from './metadata.ts';
import { shiftMonth } from './metrics.ts';
import { displayHtml, emptyState, favicon, html, layout, notice, siteCrumbs, siteTabs, vol, volText } from './pages.ts';

export interface ManualForm {
  months: ManualMonth[];
  /** Months that can be entered, newest first. */
  choices: string[];
  /** What the free endpoint last answered for the domain, oldest first; estimated is false when it said 0. */
  free: Array<{ month: string; estimated: boolean }>;
  sheetMonths?: Array<{ month: string; records: number; visits: number | null }>;
  sheetMessage?: string;
  overrides?: Array<{ month: string; share: number }>;
  references?: Array<{ month: string; share: number | null; visits: number | null }>;
  message?: string;
  error?: string;
  errorFields?: string[];
  selectedMonth?: string;
  completedMonth?: string;
  draft?: Record<string, string | undefined>;
}

const monthLabel = (m: string) => `${m.slice(0, 4)}/${m.slice(4)}`;
const percent = (n: number | null, digits: number) => (n === null ? '—' : `${(n * 100).toFixed(digits)}%`);
/** Visits (a count) as the platform writes them, which the form reads back. */
const millions = (n: number) => volText(n / 1e6);
/** How a share is written back into the form: 0.3645 → "36.45". */
const percentInput = (n: number | null) => (n === null ? '' : String(Math.round(n * 1e4) / 100));
const flash = (error?: string, message?: string) =>
  error ? notice('error', displayHtml(error)) : message ? notice('ok', displayHtml(message)) : '';
/** The site's own head on every page of it, with the sub-pages as tabs. */
const siteHead = (site: Pick<ManagedSite, 'domain' | 'name'>, tab: 'edit' | 'manual', actions = '') => ({
  title: site.name,
  dek: `${favicon(site.domain, site.name)}<a href="https://${html(site.domain)}/" rel="noopener">${displayHtml(site.domain)} ↗</a>`,
  tabs: siteTabs(site.domain, tab),
  breadcrumbs: siteCrumbs(site, tab === 'edit' ? '名稱與標籤' : '人工補登'),
  actions,
});

/** Known tags, most used first; the tag editor offers them in this order. */
const options = (topics: string[]) =>
  `<datalist id="tag-suggestions">${[...new Set(topics)].map((t) => `<option value="${html(t)}"></option>`).join('')}</datalist>`;
/** Without JavaScript this is a comma-separated text box; TAG_SCRIPT turns it into chips and a search. */
const tagInput = (name: string, title: string, value: string, hint: string) =>
  `<div class="field tag-editor" data-tag-editor><label for="tags-${name}">${title}</label><textarea id="tags-${name}" name="${name}" rows="2" maxlength="8000">${html(value)}</textarea><small>${hint}</small></div>`;

// One stable list of toggle buttons: selected and suggested tags share the same controls.
const TAG_SCRIPT = `<script>
(() => {
  const split = (v) => [...new Set(v.split(/[,，、;；\\n]+/).map((t) => t.trim()).filter(Boolean))];
  const known = [...document.querySelectorAll('#tag-suggestions option')].map((o) => o.value);
  const make = (tag, cls, text) => { const el = document.createElement(tag); if (cls) el.className = cls; if (text != null) el.textContent = text; return el; };
  document.querySelectorAll('[data-tag-editor]').forEach((host, n) => {
    const textarea = host.querySelector('textarea');
    const label = host.querySelector('label');
    const initial = split(textarea.value);
    const saved = split(host.closest('form').dataset.topics ?? textarea.value);
    let tags = [...initial], expanded = false;
    const sources = new Map(JSON.parse(host.closest('form').dataset.sources || '[]'));
    const choices = [...new Set([...initial, ...sources.keys(), ...known])];
    const toolbar = make('div', 'tag-toolbar');
    const input = make('input'); input.type = 'search'; input.maxLength = 64; input.autocomplete = 'off';
    input.id = 'tag-search-' + n; input.placeholder = '搜尋或新增標籤'; input.setAttribute('aria-label', '搜尋或新增' + label.textContent);
    const create = make('button', 'tag-text-button', '新增'); create.type = 'button'; create.hidden = true;
    toolbar.append(input, create);
    const list = make('div', 'tag-options'); list.setAttribute('role', 'group'); list.setAttribute('aria-label', label.textContent);
    const footer = make('div', 'tag-foot');
    const status = make('span', 'note'); status.setAttribute('role', 'status');
    const more = make('button', 'tag-text-button'); more.type = 'button';
    const reset = make('button', 'tag-text-button', '還原'); reset.type = 'button';
    footer.append(status, more, reset);
    const render = (focusTag) => {
      const dirty = tags.length !== initial.length || tags.some((t) => !initial.includes(t));
      textarea.value = (dirty ? tags : initial).join(', ');
      const query = input.value.trim().toLocaleLowerCase();
      const filtered = choices.filter((t) => !query || t.toLocaleLowerCase().includes(query));
      const visible = query || expanded ? filtered : filtered.filter((t, i) => i < 14 || tags.includes(t) || sources.has(t));
      list.replaceChildren(...visible.map((tag) => {
        const selected = tags.includes(tag);
        const button = make('button', 'chip-filter tag-option' + (selected && textarea.name === 'remove' ? ' excluded' : '')); button.type = 'button'; button.dataset.tag = tag;
        button.setAttribute('aria-pressed', String(selected));
        const mark = make('span', 'tag-check', selected ? (textarea.name === 'remove' ? '−' : '✓') : ''); mark.setAttribute('aria-hidden', 'true');
        button.append(mark, make('span', 'tag-label', tag));
        if (textarea.name === 'topics' && selected !== saved.includes(tag)) button.append(make('small', '', selected ? '將顯示' : '將隱藏'));
        else if (sources.has(tag)) button.append(make('small', '', sources.get(tag)));
        button.addEventListener('click', () => {
          tags = tags.includes(tag) ? tags.filter((t) => t !== tag) : [...tags, tag];
          render(tag);
        });
        return button;
      }));
      if (!visible.length) list.append(make('span', 'note', '沒有符合的標籤'));
      const parts = split(input.value);
      create.hidden = !parts.length || parts.every((t) => tags.includes(t));
      create.textContent = parts.length === 1 && choices.includes(parts[0]) ? '加入' : '新增';
      more.hidden = !!query || choices.length <= 14;
      more.textContent = expanded ? '收合' : '全部標籤（' + choices.length + '）';
      more.setAttribute('aria-expanded', String(expanded));
      status.textContent = tags.length + ' 個已選' + (dirty ? '・尚未儲存' : '');
      reset.hidden = !dirty;
      textarea.dispatchEvent(new Event('change', {bubbles:true}));
      if (focusTag) [...list.children].find((el) => el.dataset.tag === focusTag)?.focus();
    };
    const add = () => {
      for (const tag of split(input.value)) {
        if (!choices.includes(tag)) choices.unshift(tag);
        if (!tags.includes(tag)) tags.push(tag);
      }
      input.value = ''; render(); input.focus();
    };
    input.addEventListener('input', () => render());
    input.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'Enter') { event.preventDefault(); if (input.value.trim()) add(); }
      if (event.key === 'Escape') { input.value = ''; render(); }
    });
    create.addEventListener('click', add);
    more.addEventListener('click', () => { expanded = !expanded; render(); });
    reset.addEventListener('click', () => { tags = [...initial]; input.value = ''; render(); input.focus(); });
    textarea.hidden = true;
    label.htmlFor = input.id;
    textarea.after(toolbar, list, footer);
    render();
  });
  const edit = document.querySelector('.edit-form');
  if (!edit) return;
  const dirty = () => {
    const changed = edit.elements.name.value !== edit.dataset.name ||
      edit.elements.topics.value !== edit.dataset.topics;
    edit.toggleAttribute('data-dirty', changed);
    edit.querySelector('[data-edit-state]').textContent = changed ? '尚未儲存' : '尚無變更';
  };
  edit.elements.name.addEventListener('input', dirty);
  edit.elements.topics.addEventListener('change', dirty);
  dirty();
})();
</script>`;

export function editSitePage(
  site: ManagedSite,
  suggestions: string[],
  error = '',
  draft?: { name?: string; topics?: string; original?: string; revision?: string },
  message = '',
) {
  const sources =
    site.tagItems?.map((t) => [
      t.tag,
      !t.visible
        ? t.adminOverride
          ? '已隱藏'
          : '未顯示'
        : { editor: '固定', sheet: '試算表', admin: '管理員', ai: 'AI', community: '社群' }[t.source],
    ]) ?? [];
  const original = site.topics.join(', ');
  return layout(
    `名稱與標籤・${site.name}`,
    siteHead(site, 'edit', '<a href="/sites/">批次管理標籤</a>'),
    `${flash(error, message)}
<form class="form edit-form" data-name="${displayHtml(site.name)}" data-topics="${html(original)}" data-sources="${html(JSON.stringify(sources))}" method="post" action="/site/${html(site.domain)}/edit/">
<input type="hidden" name="original" value="${html(draft?.original ?? original)}">
<input type="hidden" name="revision" value="${html(draft?.revision ?? site.revision)}">
<div class="field edit-name"><label for="site-name">網站名稱</label><input id="site-name" name="name" maxlength="128" value="${displayHtml(draft?.name ?? site.name)}"></div>
${tagInput('topics', '標籤', draft?.topics ?? original, '取消勾選並儲存後，該標籤會持續隱藏。')}
<p class="note edit-votes"><a href="/site/${html(site.domain)}/#tags">查看標籤投票</a></p>
<div class="form-actions"><button type="submit" class="primary">儲存變更</button><span data-edit-state role="status"></span></div><details class="tag-help"><summary>編輯說明</summary><p>名稱留空會沿用試算表。已勾選的是目前公開的標籤。手動加入會固定顯示，移除後可重新勾選，或到標籤投票解除隱藏。</p></details>
</form>${options(suggestions)}${TAG_SCRIPT}`,
    { nav: 'table' },
  );
}

/** This form saves independently of the platform figures and their per-tab drafts. */
function shareForm(domain: string, month: string, choices: string[], form: ManualForm) {
  const overrides = new Map(form.overrides?.map((row) => [row.month, row.share]));
  const references = new Map(form.references?.map((row) => [row.month, row]));
  const inputValue = (m: string) => (overrides.has(m) ? String(Number((overrides.get(m)! * 100).toPrecision(12))) : '');
  const options = choices
    .filter((m) => validManualMonth(m))
    .map((m) => {
      const row = references.get(m);
      const original = row?.share == null ? '無資料' : percent(row.share, 3);
      const prior = references.get(shiftMonth(m, -1))?.share;
      const alert = prior != null && row?.share != null && Math.abs(row.share - prior) >= 0.1 - 1e-10;
      const description = `全站造訪 ${row?.visits == null ? '—' : volText(row.visits)}　原始占比 ${original}${prior != null ? '　上月 ' + percent(prior, 3) : ''}${alert ? '　⚠ 相差至少 10 個百分點，請核對' : ''}`;
      return `<option value="${html(m)}" data-value="${inputValue(m)}" data-info="${html(description)}"${m === month ? ' selected' : ''}>${html(monthLabel(m))}${overrides.has(m) ? '（人工）' : ''}</option>`;
    });
  return `<form class="share-form" method="post" action="/site/${html(domain)}/manual/taiwan-share">
    <div><strong>人工設定台灣占比</strong><span class="note">只影響指定月份的台灣流量估算與排名，保留原始資料。可單獨儲存。</span></div>
    <div class="share-controls"><label>月份 <select name="month" required>${options.join('')}</select></label>
    <label>台灣占比 <input name="share" type="number" inputmode="decimal" min="0" max="100" step="any" value="${inputValue(month)}" required placeholder="例如 0.2"> %</label>
    <button type="submit" name="action" value="save">儲存占比</button>
    <button type="submit" class="quiet" name="action" value="clear" formnovalidate>恢復原值</button>
    <span class="share-info" role="status"></span></div>
    </form>
    <script>
    (() => {
      const form = document.currentScript.previousElementSibling;
      const month = form.elements.month;
      const update = () => {
        const option = month.selectedOptions[0];
        form.elements.share.value = option?.dataset.value ?? '';
        form.querySelector('[value=clear]').disabled = !option?.dataset.value;
        form.querySelector('.share-info').textContent = option?.dataset.info ?? '';
      };
      month.addEventListener('change',update);
      update();
    })();
    </script>`;
}

/** Copying months from Similarweb's platform for a domain its free data does not estimate. */
export function manualPage(site: Pick<ManagedSite, 'domain' | 'name'>, form: ManualForm) {
  const d = form.draft ?? {};
  const byMonth = new Map(form.months.map((m) => [m.month, m]));
  const selected = d.month ?? form.selectedMonth;
  const choices = [
    ...new Set([
      ...form.choices,
      ...byMonth.keys(),
      ...(form.overrides ?? []).map((row) => row.month),
      ...(form.references ?? []).map((row) => row.month),
      ...(selected ? [selected] : []),
    ]),
  ]
    .filter((month) => validManualMonth(month))
    .sort()
    .reverse();
  // Keep rejected months attached to their own values, including malformed submissions.
  if (form.draft && !choices.includes(d.month ?? '')) choices.unshift(d.month ?? '');
  const month = selected && choices.includes(selected) ? selected : choices[0];
  const latestMonth = recentMonths()[0];
  const invalid = (key: string) => (form.errorFields?.includes(key) ? ' aria-invalid="true" aria-describedby="manual-error"' : '');
  // A month already entered starts filled in, so correcting it is just editing the numbers.
  const saved = byMonth.get(month);
  const detailValues = manualDetailValues(saved);
  const value = (key: keyof NonNullable<ManualForm['draft']>, fromSaved: string) => html(form.draft ? (d[key] ?? '') : fromSaved);
  const field = (key: string, label: string, where: string, placeholder: string, fromSaved: string, unit = '') =>
    `<div class="field"><label for="manual-${key}">${label.replace(/（[^）]+）/g, '')}</label><span class="input-unit"><input id="manual-${key}" name="${key}"${invalid(key)} value="${value(key, fromSaved)}" placeholder="${placeholder ? `例如 ${placeholder}` : ''}" inputmode="${['visits', 'countryCode', 'category', 'duration', ...breakdownTotals.map(([key]) => key)].includes(key) ? 'text' : 'decimal'}" autocomplete="off"${key === 'visits' ? ' required' : ''}>${unit ? `<span>${unit}</span>` : ''}</span><small>${where}</small></div>`;
  const free = form.free.length
    ? form.free.map((f) => `${monthLabel(f.month)} ${f.estimated ? '有估算' : '<b>無估算</b>'}`).join('・')
    : '還沒有向 Similarweb 抓過';
  const needed = form.free.some((f) => !f.estimated);
  const rows = [...form.months]
    .reverse()
    .map(
      (m) =>
        `<tr><td class="l" data-v="${m.month}"><a href="/site/${html(site.domain)}/manual/?month=${m.month}">${monthLabel(m.month)}</a></td><td class="num" data-v="${m.visits}">${vol(m.visits / 1e6)}</td><td class="num">${percent(m.searchShare, 2)}</td><td class="num">${percent(m.aiShare, 2)}</td><td class="num">${percent(m.taiwanShare, 2)}</td>${manualChannels.map(([key]) => `<td class="num more">${percent(m.channels[key] ?? null, 2)}</td>`).join('')}<td class="l wide"><span class="site-identity"><span>${html(m.updatedBy)}</span><span class="site-domain">${html(new Date(m.updatedAt).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false, dateStyle: 'short', timeStyle: 'short' }))}</span></span></td><td class="wide bare"><form class="inline" method="post" action="/site/${html(site.domain)}/manual/" onsubmit="return confirm('刪除 ${monthLabel(m.month)} 的補登數字？')"><input type="hidden" name="month" value="${m.month}"><input type="hidden" name="action" value="delete"><button type="submit" class="quiet">刪除</button></form></td></tr>`,
    )
    .join('');
  const savedData = (m: string) => {
    const r = byMonth.get(m);
    return r
      ? ` data-visits="${millions(r.visits)}" data-search="${percentInput(r.searchShare)}" data-ai="${percentInput(r.aiShare)}" data-taiwan="${percentInput(r.taiwanShare)}"${manualChannels.map(([key]) => ` data-${key.toLowerCase()}="${percentInput(r.channels[key] ?? null)}"`).join('')}${Object.entries(
          manualDetailValues(r),
        )
          .map(([key, v]) => ` data-${key.toLowerCase()}="${html(v)}"`)
          .join('')}`
      : '';
  };
  return layout(
    `人工補登・${site.name}`,
    siteHead(site, 'manual', form.sheetMonths?.length ? '<a href="#sheet-months">管理試算表匯入資料</a>' : ''),
    `${form.error ? notice('error', `<b>尚未儲存。</b>${html(form.error)} 已填內容仍保留，請修正後再按儲存。${(form.errorFields ?? []).map((key) => `<a href="#manual-${html(key)}">前往欄位</a>`).join('　')}`, ' id="manual-error" tabindex="-1"') : flash(undefined, form.message)}
<link rel="stylesheet" href="${OCR_STYLE}">
<section class="block manual-workspace">
${shareForm(site.domain, month, choices, form)}
<div class="manual-intro"><div><h2>對照截圖補登</h2><p class="note">可直接填寫，或選取截圖後核對辨識結果。</p></div><a href="${html(proUrl(site.domain))}" rel="noopener">開啟 Similarweb ↗</a></div>
<dialog class="manual-earlier" open aria-labelledby="earlier-title">
<form id="manual-month-picker" class="manual-month-picker" method="get" action="/site/${html(site.domain)}/manual/">
<label id="earlier-title" for="manual-other-month">輸入更早月份</label><input id="manual-other-month" type="month" name="month" min="2000-01" max="${latestMonth.slice(0, 4)}-${latestMonth.slice(4)}" value="${validManualMonth(month) ? `${month.slice(0, 4)}-${month.slice(4)}` : ''}" required><button type="button" class="quiet" data-month-cancel hidden>取消</button><button type="submit" class="primary">切換月份</button>
</form></dialog>
<details class="panel-paste">
<summary>貼上 Similarweb 擴充功能文字</summary>
<label for="panel-text">從英文版面板的網域複製到 Avg. Visit Duration 的數值，包含 All Traffic 與月份。</label>
<textarea id="panel-text" rows="4" maxlength="32768" autocomplete="off" spellcheck="false" placeholder="例如 ${html(site.domain)}、Visits Over Time、All Traffic…"></textarea>
<p class="note" id="panel-preview" role="status" aria-live="polite">只在本機解析。造訪量為面板顯示的概數，僅填入空白欄位。</p>
<button type="button" class="quiet" id="panel-apply" disabled>填入空白欄位</button>
</details>
<div class="manual-columns">
<section id="manual-import" class="manual-import" data-domain="${html(site.domain)}" aria-labelledby="manual-import-heading">
<div class="ocr-upload" data-dropzone><div><h3 id="manual-import-heading">原始截圖</h3><p class="note">同站同月，最多 4 張。圖片只在瀏覽器內辨識。</p></div><label class="ocr-choose" for="manual-screenshots">＋ 加入截圖</label><input type="file" id="manual-screenshots" aria-label="加入截圖" accept="image/png,image/jpeg,image/webp" multiple></div>
<div class="ocr-source-toolbar"><div data-files class="ocr-files" aria-label="已加入的截圖"></div><div class="ocr-zoom" hidden data-zoom><button type="button" data-zoom-out aria-label="縮小截圖">−</button><button type="button" data-zoom-reset>完整圖片</button><button type="button" data-zoom-in aria-label="放大截圖">＋</button></div></div>
<div class="ocr-source-view" tabindex="0" role="region" aria-label="原始截圖，可捲動查看" data-source-view><p class="ocr-empty">加入截圖後，在這裡核對原圖<small>PNG / JPG / WebP · 最多 4 張 · 每張 10 MB</small></p><div class="ocr-source-sheet" hidden><img alt="" data-source-image><span class="ocr-source-marker" hidden aria-hidden="true"></span></div></div>
<div class="ocr-source-status"><p role="status" aria-live="polite" data-progress>加入截圖後會自動辨識。</p><button type="button" data-recognize hidden>重新辨識</button></div>
<details class="ocr-help"><summary>使用說明</summary><p>可加入概況、國家或流量來源截圖。支援 PNG、JPG、WebP，每張最多 10 MB。點選欄位可在原圖查看對應位置。Desktop Only 只填入桌面限定欄位；已有內容與手動修改會保留。</p><p>${free}。${needed ? '沒有估算的月份可在這裡補登。' : '免費資料有估算的月份仍優先使用免費資料。'}</p></details>
<noscript><p>截圖辨識需要 JavaScript，也可以直接在表單手動補登。</p></noscript>
</section>
<form class="form manual-form" method="post" action="/site/${html(site.domain)}/manual/" data-has-error="${Boolean(form.error)}" data-selected-month="${html(form.selectedMonth ?? '')}" data-completed-month="${html(form.completedMonth ?? '')}">
<div class="manual-form-title"><h3>補登資料</h3><div class="manual-header-actions"><div class="field manual-month-field"><label for="manual-month">月份</label><select id="manual-month" name="month"${invalid('month')}>${choices
      .map(
        (m) =>
          `<option value="${html(m)}"${m === month ? ' selected' : ''}${savedData(m)}>${validManualMonth(m) ? monthLabel(m) : `${html(m) || '未選擇月份'}（月份不正確）`}${byMonth.has(m) ? '（已補登）' : ''}</option>`,
      )
      .join(
        '',
      )}</select><small>平台上方日期選單顯示的月份</small></div><button type="submit" class="primary">儲存此月份</button></div></div>
<p id="manual-draft-status" role="status" aria-live="polite" class="note"></p>
<div class="manual-save-bar" hidden><span></span></div>
<section class="manual-form-section" aria-labelledby="manual-overview-heading"><div class="manual-section-heading"><h3 id="manual-overview-heading">概況與互動</h3></div><div class="field-grid manual-basics">
${field('visits', '月造訪量', 'Traffic &amp; engagement → Total visits', '60.10M', saved ? millions(saved.visits) : '')}
${manualDetailFields
  .filter(([key]) => ['bounce', 'pages', 'duration'].includes(key))
  .map(([key, label, hint, unit]) => field(key, label, hint, key === 'duration' ? '2:05' : '', detailValues[key], unit))
  .join('')}
</div></section>
<section class="manual-form-section" aria-labelledby="manual-geography-heading"><div class="manual-section-heading"><h3 id="manual-geography-heading">國家分布</h3><div class="manual-section-actions"><button type="button" data-country-add hidden>＋ 新增</button><button type="button" data-country-code hidden>代碼</button></div></div><div class="field manual-country-field"><label class="sr-only" for="manual-countries">各國占比</label><div class="manual-country-values">${field('taiwan', '台灣占比', 'Geography → Taiwan', '61.57', saved ? percentInput(saved.taiwanShare) : '', '%')}<textarea id="manual-countries" name="countries"${invalid('countries')} rows="5" placeholder="例如：&#10;TW 61.57&#10;US 12.34">${value('countries', detailValues.countries)}</textarea><small>每行一個兩碼國家代碼與百分比。可填平台列出的所有國家，未列出的國家不推定為 0%。TW 如有填寫須與台灣占比一致。</small></div></div></section>
<details class="manual-breakdowns manual-form-section" data-all-channels open><summary><span>流量來源</span><span class="manual-scope-label">全裝置</span></summary><div class="field-grid">
${field('search', '自然搜尋', 'Marketing channels → Org. Search', '36.45', saved ? percentInput(saved.searchShare) : '', '%')}
${field('ai', 'AI 工具', 'Marketing channels → Gen AI', '0.37', saved ? percentInput(saved.aiShare) : '', '%')}
${manualChannels.map(([key, label]) => field(key, label, 'Marketing channels → ' + label, '0.00', percentInput(saved?.channels[key] ?? null), '%')).join('')}
</div></details>

<details class="manual-breakdowns manual-form-section" data-desktop-channels${form.error || Object.entries({ ...detailValues, ...d }).some(([key, v]) => key.startsWith('desktop_') && v) ? ' open' : ''}><summary><span>流量來源</span><span class="manual-scope-label">Desktop Only・桌面限定</span></summary>
<p class="note manual-scope-note">占桌面造訪的比例；與全裝置資料分開保存。</p>
<div class="field-grid">${manualDesktopChannels.map(([key, label]) => field(`desktop_${key}`, label, 'Traffic Sources → Worldwide／Desktop Only', '0.00', detailValues[`desktop_${key}`] ?? '', '%')).join('')}</div>
</details>
<details class="manual-extra-fields"${form.error ? ' open' : ''}><summary>其他補登欄位<span>排名、平台詳細分布</span></summary><details class="manual-breakdowns"><summary>排名（選填）</summary><div class="field-grid">${manualDetailFields
      .filter(([key]) => !['bounce', 'pages', 'duration'].includes(key))
      .map(([key, label, hint, unit]) => field(key, label, hint, '', detailValues[key], unit))
      .join('')}</div></details>
<details class="manual-breakdowns"${form.error ? ' open' : ''}><summary>平台詳細分布（選填）</summary>
<p class="note">請確認各表使用相同月份、Worldwide 與 All traffic 範圍。各表的占比分母不同。每行填「名稱 | 占比 | 變化」，變化可省略；名稱未提供時填 ?。保留平台的 &lt;0.01%、&gt;5000%、New，不自行換算。</p>
<div class="field-grid manual-basics">${breakdownTotals.map(([key, label]) => field(key, label, key === 'socialTotal' ? '占全站造訪；不等同自然社群' : '占全站造訪', '<0.01%', detailValues[key] ?? '')).join('')}</div>
<div class="manual-detail-grid">${breakdownFields.map(([key, label, hint]) => `<div class="field"><label for="manual-${key}">${html(label)}</label><textarea id="manual-${key}" name="${key}"${invalid(key)} rows="3" maxlength="20000" placeholder="${html(hint.split('；')[0])}">${value(key, detailValues[key] ?? '')}</textarea><small>${html(hint)}</small></div>`).join('')}</div>
</details>
</details>
<div class="form-actions"><button type="button" id="manual-discard" class="quiet" hidden>放棄此月份草稿</button><span class="note">造訪量可直接貼平台的寫法（60.10M、950K）；占比不知道可以留空。同一月份再存一次會覆蓋。</span></div>
</form></div></section>
<section class="block"><h2>已補登的月份</h2>${
      rows
        ? `<div class="scroll"><table class="stack manual-history" data-sortable><thead><tr><th class="l" aria-sort="descending">月份</th><th class="num">全站造訪</th><th class="num">自然搜尋</th><th class="num">Gen AI</th><th class="num">台灣</th>${manualChannels.map(([, label]) => `<th class="num">${html(label)}</th>`).join('')}<th class="l">補登者</th><th data-nosort><span class="sr-only">操作</span></th></tr></thead><tbody>${rows}</tbody></table></div>`
        : '<p class="note">還沒有補登的月份。</p>'
    }</section>
${sheetMonthsSection(site.domain, form)}
${MANUAL_FORM_SCRIPT}<script type="module" src="${OCR_IMPORTER}"></script>`,
    { nav: 'table' },
  );
}

function sheetMonthsSection(domain: string, { sheetMonths: months, sheetMessage }: ManualForm) {
  if (!months?.length && !sheetMessage) return '';
  const rows = (months ?? []).map(
    ({ month, visits, records }) =>
      `<tr><td class="l">${monthLabel(month)}</td><td class="num">${visits === null ? '—' : vol(visits)}</td><td class="num">${records}</td>
<td class="wide bare"><form class="inline" method="post" action="/site/${html(domain)}/manual/delete-sheet-month" onsubmit="return confirm('刪除 ${monthLabel(month)} 的試算表匯入資料？')">
<input type="hidden" name="month" value="${month}"><button type="submit" class="quiet" aria-label="刪除 ${monthLabel(month)} 的試算表匯入資料">刪除</button></form></td></tr>`,
  );
  return `<section class="block" id="sheet-months"><h2>試算表匯入資料</h2>${flash(undefined, sheetMessage)}
${
  rows.length
    ? `<p class="note">刪除會移除本站該月份的所有試算表匯入列，重新匯入後仍然有效。</p>
<div class="scroll"><table class="stack manual-history"><thead><tr><th class="l">月份</th><th class="num">月造訪量</th><th class="num">匯入筆數</th><th><span class="sr-only">操作</span></th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`
    : '<p class="note">目前沒有試算表匯入資料。</p>'
}</section>`;
}

/** Every tag and its site count, most used first. */
export const tagUsage = (sites: Iterable<Pick<ManagedSite, 'topics'>>) => {
  const count = new Map<string, number>();
  for (const s of sites) for (const t of s.topics) count.set(t, (count.get(t) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-TW'));
};
export const tagsByUse = (sites: Iterable<Pick<ManagedSite, 'topics'>>) => tagUsage(sites).map(([tag]) => tag);

export function manageSitesPage(sites: ManagedSite[], message = '', draft?: { domains?: string; add?: string; remove?: string }) {
  const topics = [...new Set(sites.flatMap((s) => s.topics))].sort((a, b) => a.localeCompare(b, 'zh-TW'));
  return layout(
    '網站與標籤管理',
    { title: '網站與標籤管理', dek: '搜尋網站、修改名稱，或一次替多個網站新增與移除標籤。' },
    `${message && !draft ? notice('ok', displayHtml(message)) : ''}
<div class="toolbar manage-sites-tools"${sites.length ? '' : ' data-empty'}><label class="search-field"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></svg><input type="search" id="manage-search" aria-label="搜尋名稱或網域" placeholder="搜尋名稱或網域" autocomplete="off"></label><label class="select-field"><span>標籤</span><select id="manage-topic"><option value="">全部標籤</option>${topics.map((t) => `<option>${html(t)}</option>`).join('')}</select></label><button type="button" id="select-visible">選取搜尋結果</button><a class="manage-action" id="paste-domains" href="#domains">貼上網域</a></div>
<p class="results-line" id="manage-count" data-table-count="managed-sites" role="status">${sites.length} 個網站</p>${sites.length ? `<p class="note">可跨頁勾選。${sites.length > 200 ? '「選取搜尋結果」會改選前 200 站。' : ''}</p>` : ''}
${
  sites.length
    ? `<div class="scroll"><table class="stack" id="managed-sites" data-sortable data-order="網域 A–Z"><thead><tr><th data-nosort><span class="sr-only">選取</span></th><th class="l">網站</th><th class="l" aria-sort="ascending">網域</th><th class="l">標籤</th><th class="l" data-nosort>編輯</th></tr></thead><tbody>${sites.map((s) => `<tr data-domain="${html(s.domain)}" data-name="${displayHtml(s.name)}" data-topics="${html(JSON.stringify(s.topics))}"><td class="bare"><label class="manage-check"><input type="checkbox" class="site-select" aria-label="選取 ${displayHtml(s.domain)}"></label></td><td class="l" data-v="${displayHtml(s.name)}"><span class="site-identity">${favicon(s.domain, s.name)}<a class="site-name" href="/site/${html(s.domain)}/">${displayHtml(s.name)}</a></span></td><td class="l wide bare" data-v="${html(s.domain)}"><span class="site-domain">${displayHtml(s.domain)}</span></td><td class="l wide bare" data-v="${html(s.topics.join('、'))}"><span class="tags" title="${html(s.topics.join('、'))}">${s.topics.map((t) => `<span class="tag">${html(t)}</span>`).join('')}</span></td><td class="bare l"><a class="manage-action" href="/site/${html(s.domain)}/edit/" aria-label="編輯 ${displayHtml(s.name)}">編輯</a></td></tr>`).join('')}</tbody></table></div>
`
    : ''
}
<div id="manage-empty"${sites.length ? ' hidden' : ''}>${sites.length ? emptyState('沒有符合條件的網站', '找不到同時符合名稱、網域搜尋與標籤條件的網站。', '<a class="button" href="/sites/" id="manage-reset">清除條件</a>') : emptyState('還沒有可管理的網站', '加入追蹤後，就能在這裡管理網站名稱與標籤。', '<a class="button" href="/watch/">先加入追蹤</a>')}</div>
<div id="selection-bar" hidden><span id="selection-count" role="status"></span><button type="button" id="clear-selection" class="quiet">清除選取</button><button type="button" class="primary" id="open-bulk">編輯標籤</button></div>
<dialog open id="bulk-dialog" aria-labelledby="bulk-title">
<form method="post" action="/sites/" id="bulk-edit">
<div class="manage-list-head"><h2 id="bulk-title">批次管理標籤</h2><button type="button" class="quiet" data-bulk-close>返回清單</button></div>
${draft && message ? notice('error', displayHtml(message)) : ''}
<div class="bulk-form"><label for="domains">選取網域（每行一個，最多 200 個）</label><textarea id="domains" name="domains" rows="3" required>${displayHtml(draft?.domains ?? '')}</textarea>
${tagInput('add', '要加上的標籤', draft?.add ?? '', '加到每個選取的網站，原有標籤保留。')}${tagInput('remove', '要移除的標籤', draft?.remove ?? '', '從每個選取的網站拿掉，沒有這個標籤的網站不受影響。')}
<p class="note">只加減指定標籤，其他標籤與名稱保持原值。</p>
<div class="bulk-apply"><span id="bulk-count" role="status"></span><button type="submit" class="primary">套用至選取網站</button></div></div>
</form></dialog>${options(tagsByUse(sites))}${TAG_SCRIPT}
<script>
(() => {
 const rows = [...document.querySelectorAll('tr[data-domain]')], field = document.getElementById('domains');
 const selection = () => [...new Set(field.value.split(/[\\s,]+/).filter(Boolean).map(d => { try { return new URL('https://' + d).hostname; } catch { return d; } }))];
 const panel = document.getElementById('bulk-dialog');
 const bar = document.getElementById('selection-bar');
 panel.close();
 const openPanel = (paste = false) => {
   panel.showModal();
   panel.scrollTop = 0;
   (paste ? field : panel.querySelector('.tag-toolbar input')).focus({preventScroll:true});
 };
 document.getElementById('paste-domains').addEventListener('click', event => {event.preventDefault();openPanel(true);});
 document.getElementById('open-bulk').addEventListener('click', () => openPanel());
 panel.querySelector('[data-bulk-close]').addEventListener('click', () => panel.close());
 const sync = () => {
   const selected = new Set(selection());
   for (const row of rows) {
     const box = row.querySelector('input');
     box.checked = selected.has(row.dataset.domain);
     box.disabled = !box.checked && selected.size >= 200;
   }
   bar.hidden = !selected.size;
   const count = '已選 ' + selected.size + ' 站';
   document.getElementById('selection-count').textContent = count;
   document.getElementById('bulk-count').textContent = count;
   field.setCustomValidity(selected.size > 200 ? '最多選取 200 個網站。' : '');
 };
 const search = document.getElementById('manage-search'), topic = document.getElementById('manage-topic');
 const filter = () => { let count = 0; rows.forEach(r => { const out = !window.displayDomainText(r.dataset.name + ' ' + r.dataset.domain).toLowerCase().includes(window.displayDomainText(search.value.trim()).toLowerCase()) || (topic.value && !JSON.parse(r.dataset.topics).includes(topic.value)); r.toggleAttribute('data-out', !!out); if (!out) count++; }); document.getElementById('manage-empty').hidden = count > 0;document.getElementById('select-visible').disabled = !count; document.getElementById('manage-count').textContent = count + ' 個網站'; rows[0]?.closest('table').dispatchEvent(new Event('traffic:rows')); };
 document.getElementById('manage-reset')?.addEventListener('click',event=>{event.preventDefault();search.value='';topic.value='';topic.dispatchEvent(new Event('change'));search.focus();});
 search.addEventListener('input', event => { if (!event.isComposing) filter(); }); search.addEventListener('compositionend', filter); topic.addEventListener('change', () => {
   for (const row of rows) {
     const tags = row.querySelector('.tags');
     if (tags.children.length < 2) continue;
     const order = JSON.parse(row.dataset.topics);
     const index = chip => chip.textContent === topic.value ? -1 : order.indexOf(chip.textContent);
     tags.replaceChildren(...[...tags.children].sort((a,b) => index(a) - index(b)));
   }
   filter();
 });
 rows.forEach(r => r.querySelector('input').addEventListener('change', e => { const selected = new Set(selection()); if(e.target.checked) selected.add(r.dataset.domain); else selected.delete(r.dataset.domain); field.value = [...selected].map(window.displayDomainText).join('\\n'); sync(); }));
 field.addEventListener('input', sync);
 document.getElementById('select-visible').addEventListener('click', () => { field.value = [...document.querySelectorAll('tr[data-domain]')].filter(r => !r.hasAttribute('data-out')).slice(0, 200).map(r => window.displayDomainText(r.dataset.domain)).join('\\n'); sync(); });
 document.getElementById('clear-selection').addEventListener('click', () => { field.value = ''; sync(); search.focus(); });
 sync(); filter();
 if (panel.querySelector('[role=alert]')) openPanel(true);
})();
</script>`,
    { nav: 'sites' },
  );
}
