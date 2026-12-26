import type { RowDataPacket } from 'mysql2/promise';
import { type Pool, rows } from './db.ts';
import { EditError } from './metadata.ts';
import { html, layout, notice, siteTabs, twDate } from './pages.ts';
import { publicDomain } from './similarweb.ts';
import { PRODUCTS, type TechCategory } from './tech.ts';

export interface ManualTech {
  id: string;
  name: string;
  category: TechCategory;
  observedAt: string;
  sourceUrl: string;
  source: 'manual';
  version: 'unknown';
}
/** The driver returns a JSON column parsed or as text, by the server. */
const savedProducts = (value: string | string[]): string[] => (typeof value === 'string' ? JSON.parse(value) : value);
export async function loadManualTech(pool: Pool, domains?: string[]) {
  if (domains && !domains.length) return new Map<string, ManualTech[]>();
  const records = await rows<{ domain: string; products: string | string[]; source_url: string; observed_at: Date }>(
    pool,
    `SELECT domain, products, source_url, observed_at FROM tech_manual${domains ? ' WHERE domain IN (?)' : ''}`,
    domains ? [domains] : [],
  );
  return new Map(
    records.map((r) => [
      r.domain,
      savedProducts(r.products).flatMap((id) => {
        const product = PRODUCTS.get(id);
        return product
          ? [
              {
                ...product,
                source: 'manual' as const,
                sourceUrl: r.source_url,
                observedAt: r.observed_at.toISOString(),
                version: 'unknown' as const,
              },
            ]
          : [];
      }),
    ]),
  );
}
export async function saveManualTech(pool: Pool, domain: string, by: string, body: Record<string, unknown>, now = new Date()) {
  const remove = body.action === 'delete';
  const ids = String(body.products ?? '')
    .split(/[\s,]+/)
    .filter(Boolean);
  const products = [...new Set(ids)];
  let source = '';
  let observed = now;
  if (!remove) {
    if (!products.length || products.length > 100 || products.some((id) => !PRODUCTS.has(id)))
      throw new EditError('請選擇清單中的技術代碼，最多 100 項。');
    try {
      const url = new URL(String(body.sourceUrl ?? ''));
      if (
        url.href.length > 2048 ||
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.port ||
        !publicDomain(url.hostname)
      )
        throw Error();
      source = url.href;
    } catch {
      throw new EditError('請提供公開 HTTPS 佐證網址，不可包含帳密、查詢參數或片段。');
    }
    observed = new Date(String(body.observedAt ?? ''));
    if (!Number.isFinite(observed.getTime()) || observed > now || observed < new Date('2000-01-01'))
      throw new EditError('請填寫有效且非未來的觀察日期。');
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // A deletion is logged with what it removed.
    let logged = products;
    if (remove) {
      const [saved] = await conn.query<RowDataPacket[]>('SELECT products FROM tech_manual WHERE domain = ? FOR UPDATE', [domain]);
      logged = saved.length ? savedProducts(saved[0].products) : [];
    }
    await conn.query(
      'INSERT INTO tech_manual_log (domain, editor, action, products, source_url, observed_at, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [domain, by, remove ? 'delete' : 'save', JSON.stringify(logged), source || null, remove ? null : observed, now],
    );
    if (remove) await conn.query('DELETE FROM tech_manual WHERE domain = ?', [domain]);
    else
      await conn.query(
        'INSERT INTO tech_manual (domain, products, source_url, observed_at, updated_at) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE products = VALUES(products), source_url = VALUES(source_url), observed_at = VALUES(observed_at), updated_at = VALUES(updated_at)',
        [domain, JSON.stringify(products), source, observed, now],
      );
    await conn.commit();
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}
/** `draft` is a refused form, shown again as it was sent. */
export function manualTechPage(domain: string, records: ManualTech[], error = '', draft: Record<string, unknown> = {}, name = domain) {
  const first = records[0];
  const typed = (key: string, saved: string) => (typeof draft[key] === 'string' ? (draft[key] as string).slice(0, 8000) : saved);
  return layout(
    `${domain} 技術補登`,
    {
      title: '人工確認網站技術',
      breadcrumbs: [['流量排行', '/'], [name, `/site/${domain}/`], ['網站技術', `/tech/${domain}/`], ['人工確認']],
      tabs: siteTabs(domain, 'tech'),
      dek: `為 ${html(domain)} 記錄有公開佐證的技術，與首頁自動掃描分開保存。`,
      actions: `<a href="/tech/${html(domain)}/">返回技術資料</a>`,
    },
    `${error ? notice('error', `${html(error)} 填寫的內容還在，修正後再儲存。`) : ''}
<form method="post" class="tech-manual">
<section class="tech-products">
  <h2>選擇技術</h2>
  <label class="search-field" hidden><input type="search" data-product-search placeholder="搜尋名稱或代碼" aria-label="搜尋技術名稱或代碼" autocomplete="off"></label>
  <details><summary>可用技術代碼</summary>
  <div class="tech-choices">${[...PRODUCTS].map(([id, p]) => `<button type="button" disabled data-product="${html(id)}">${html(p.name)}<code>${html(id)}</code></button>`).join('')}</div></details>
  <p class="note" data-product-empty hidden>找不到這項技術，請換個名稱或代碼。</p>
</section>
<section>
  <h2>人工確認紀錄</h2>
  <div class="field"><label for="products">技術代碼 <span role="status" data-product-count></span></label>
  <textarea name="products" id="products" rows="4" required placeholder="例如 wordpress">${html(typed('products', records.map((r) => r.id).join('\n')))}</textarea>
  <small><span data-choose-help hidden>點選清單可加入或移除，</span>可直接貼上代碼。每行一個，最多 100 項。</small></div>
  <div class="field"><label for="tech-source">公開佐證網址</label><input id="tech-source" name="sourceUrl" type="url" required value="${html(typed('sourceUrl', first?.sourceUrl ?? ''))}" placeholder="https://example.com/about/"><small>限公開 HTTPS 網址，請移除帳密、查詢參數與片段。</small></div>
  <div class="field"><label for="observed">觀察日期</label><input id="observed" type="date" name="observedAt" required min="2000-01-01" max="${new Date().toISOString().slice(0, 10)}" value="${html(typed('observedAt', first?.observedAt.slice(0, 10) ?? new Date().toISOString().slice(0, 10)))}"></div>
  <p class="note">只補登已確認的技術。版本保持未知。自動掃描結果與阻擋狀態都會保留。</p>
  <div class="form-actions"><button type="submit" class="primary">儲存人工確認</button>
  </div>
</section></form>
${first ? `<form class="tech-delete" method="post" onsubmit="return confirm('刪除此站全部人工確認紀錄？')"><span>已確認 ${records.length} 項技術 · 觀察日期 ${twDate(first.observedAt)}</span><button type="submit" name="action" value="delete" class="quiet">刪除人工確認</button></form>` : ''}
<script>
(() => {
 const field = document.getElementById('products');
 const search = document.querySelector('[data-product-search]');
 const choices = document.querySelector('.tech-products details');
 const items = [...document.querySelectorAll('[data-product]')];
 const selected = () => new Set(field.value.split(/[\\s,]+/).filter(Boolean));
 const sync = () => {
   const ids = selected();
   for(const item of items) item.setAttribute('aria-pressed', String(ids.has(item.dataset.product)));
   document.querySelector('[data-product-count]').textContent = '已選 ' + ids.size + ' 項';
   field.setCustomValidity(ids.size > 100 ? '最多 100 項。' : [...ids].some(id => !items.some(item => item.dataset.product === id)) ? '請使用清單中的代碼。' : '');
 };
 for(const item of items) {
   item.disabled = false;
   item.addEventListener('click', () => {
     const ids = selected(), id = item.dataset.product;
     if (ids.has(id)) ids.delete(id); else ids.add(id);
     field.value = [...ids].join('\\n');
     sync();
   });
 }
 const source = document.getElementById('tech-source');
 source.addEventListener('input',() => {
   source.setCustomValidity('');
   if (!source.value || !source.validity.valid) return;
   try {
     const url = new URL(source.value);
     if (url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.search && !url.hash && url.href.length <= 2048) return;
   } catch {}
   source.setCustomValidity('請提供公開 HTTPS 網址，不可包含帳密、自訂連接埠、查詢參數或片段。');
 });
 field.addEventListener('input',sync);
 search.parentElement.hidden = false;
 document.querySelector('[data-choose-help]').hidden = false;
 search.addEventListener('keydown',e => {if(e.key === 'Enter' && !e.isComposing)e.preventDefault()});
 search.addEventListener('input',() => {
   choices.open = true;
   const q=search.value.trim().toLowerCase();
   for (const item of items) item.hidden = !item.textContent.toLowerCase().includes(q);
   document.querySelector('[data-product-empty]').hidden = items.some(item => !item.hidden);
 });
 choices.open = true;
 sync();
})();
</script>`,
    { nav: 'table', method: '<p>人工確認只記錄有公開佐證的技術與觀察日期。自動掃描結果、版本及信心分開顯示。</p>' },
  );
}
