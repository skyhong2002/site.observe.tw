import { loadCrowd, resolveTags, type TagItem, writeOverride } from './crowd.ts';
import { inTransaction, type Pool, rows } from './db.ts';
import { visibleSheetRows } from './sheet-data.ts';
import { displaySiteName } from './site-names.ts';
import { latestTopics, splitTopics } from './tags.ts';

export interface Metadata {
  domain: string;
  name: string | null;
  topics: string[] | null;
  revision: number;
}
export interface ManagedSite {
  domain: string;
  name: string;
  /** What the pages show: the editors' list with readers' and AI tags applied (crowd.ts). */
  topics: string[];
  /** The editors' list, or the sheet's when there is none; what the edit forms change. */
  baseTopics: string[];
  tagItems?: TagItem[];
  revision: number;
  customTopics: boolean;
}
export class EditError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}
export const parseTopics = (value: unknown) => {
  if (typeof value !== 'string' || value.length > 8000) throw new EditError('標籤格式不正確。');
  const topics = splitTopics(value);
  if (topics.length > 100 || topics.some((t) => t.length > 64 || [...t].some((c) => c < ' ' || c.charCodeAt(0) === 127)))
    throw new EditError('最多 100 個標籤，每個標籤最多 64 字。');
  return topics;
};
export async function loadMetadata(pool: Pick<Pool, 'query'>, domains?: string[]) {
  if (domains && !domains.length) return new Map<string, Metadata>();
  const list = await rows<Metadata & { topics: string[] | string | null }>(
    pool,
    `SELECT domain, name, topics, revision FROM site_metadata${domains ? ' WHERE domain IN (?)' : ''}`,
    domains ? [domains] : [],
  );
  return new Map(
    list.map((r) => [r.domain, { ...r, topics: typeof r.topics === 'string' ? (JSON.parse(r.topics) as string[]) : r.topics }]),
  );
}
export async function managedSites(pool: Pick<Pool, 'query'>, only?: string[]): Promise<ManagedSite[]> {
  if (only && !only.length) return [];
  const trackedSources = ['traffic_months', 'watches', `${visibleSheetRows} sheet`, 'radar_ranks', 'site_metadata'];
  const [domains, labels, overrides, crowd] = await Promise.all([
    rows<{ domain: string }>(
      pool,
      trackedSources.map((table) => `SELECT domain FROM ${table} WHERE ${only ? 'domain IN (?)' : 'domain IS NOT NULL'}`).join(' UNION '),
      only ? trackedSources.map(() => only) : [],
    ),
    rows<{ domain: string; month: string; name: string; group: string | null; topics: string | null }>(
      pool,
      `SELECT domain, month, name, group_label AS \`group\`, topics FROM ${visibleSheetRows} sheet WHERE ${only ? 'domain IN (?)' : 'domain IS NOT NULL'} ORDER BY month, row_no`,
      only ? [only] : [],
    ),
    loadMetadata(pool, only),
    loadCrowd(pool, only),
  ]);
  const byDomain = new Map<string, typeof labels>();
  for (const r of labels) {
    if (byDomain.get(r.domain)?.[0]?.month !== r.month) byDomain.set(r.domain, []);
    byDomain.get(r.domain)?.push(r);
  }
  return domains
    .map(({ domain }) => {
      const sheet = byDomain.get(domain) ?? [];
      const manual = overrides.get(domain);
      const base = manual?.topics ?? latestTopics(sheet);
      const tagItems = resolveTags(base, crowd.get(domain), manual?.topics == null ? 'sheet' : 'editor');
      return {
        domain,
        name: displaySiteName(domain, manual?.name, sheet.at(-1)?.name),
        topics: tagItems.filter((t) => t.visible).map((t) => t.tag),
        tagItems,
        baseTopics: base,
        revision: manual?.revision ?? 0,
        customTopics: manual?.topics != null,
      };
    })
    .sort((a, b) => a.domain.localeCompare(b.domain));
}

type Edit = { domain: string; name: string; topics: string; original?: string; revision: number };
type SiteEdits =
  | { single: Edit }
  | { domains: string[]; add: string; remove: string }
  | { defaults: ReadonlyMap<string, string[]>; allowEmpty?: boolean };

export function editSites(pool: Pool, email: string, input: SiteEdits) {
  return inTransaction(pool, (conn) => editSitesInTransaction(conn, email, input));
}

/** Lock manual records in stable order. Batch modifications use the latest values, not a stale form snapshot. */
export async function editSitesInTransaction(conn: Pick<Pool, 'query'>, email: string, input: SiteEdits) {
  const domains = [
    ...new Set('single' in input ? [input.single.domain] : 'defaults' in input ? input.defaults.keys() : input.domains),
  ].sort();
  if (!domains.length || domains.length > 200) throw new EditError('請選擇 1 至 200 個網站。');
  if ((await managedSites(conn, domains)).length !== domains.length) throw new EditError('包含不存在的網域，請先加入追蹤。');
  for (const domain of domains) {
    await conn.query(
      `INSERT INTO site_metadata (domain, updated_at, updated_by) VALUES (?, NOW(), ?)
        ON DUPLICATE KEY UPDATE domain = VALUES(domain)`,
      [domain, email],
    );
  }
  const sites = new Map((await managedSites(conn, domains)).map((s) => [s.domain, s]));
  const before = await loadMetadata(conn, domains);
  const add = 'add' in input ? parseTopics(input.add) : [];
  const remove = 'remove' in input ? parseTopics(input.remove) : [];
  if (add.some((t) => remove.includes(t))) throw new EditError('同一標籤不能同時新增與移除。');
  if ('add' in input && !add.length && !remove.length) throw new EditError('請填寫要新增或移除的標籤。');

  let updated = 0;
  for (const domain of domains) {
    const site = sites.get(domain) as ManagedSite;
    const old = before.get(domain) as Metadata;
    let name = old.name;
    let topics = old.topics;
    let added = add,
      removed = remove.filter((tag) => site.topics.includes(tag));
    if ('single' in input) {
      if (input.single.revision !== old.revision) throw new EditError('資料已被其他編輯更新，請重新開啟編輯頁後再修改。', 409);
      name = input.single.name.trim() || null;
      if (name && (name.length > 128 || [...name].some((c) => c < ' ' || c.charCodeAt(0) === 127)))
        throw new EditError('網站名稱最多 128 字，不能包含控制字元。');
      // A vote or override can change visibility without bumping the metadata revision.
      if ((input.single.original ?? site.baseTopics.join(', ')) !== site.topics.join(', '))
        throw new EditError('公開標籤已變更，請重新開啟編輯頁後再修改。', 409);
      const selected = parseTopics(input.single.topics);
      added = selected.filter((tag) => !site.topics.includes(tag));
      removed = site.topics.filter((tag) => !selected.includes(tag));
    } else if ('defaults' in input) {
      if (old.topics !== null || site.baseTopics.length || site.topics.length) continue;
      const hidden = new Set(site.tagItems?.filter((t) => t.adminOverride === 'hide').map((t) => t.tag));
      topics = parseTopics((input.defaults.get(domain) ?? []).filter((tag) => !hidden.has(tag)).join(','));
      if (!topics.length && !input.allowEmpty) continue;
    }
    if (added.length || removed.length) {
      // Do not turn untouched AI, vote or admin selections into permanent editorial tags.
      // Hiding an extra tag alone must leave a null sheet-backed list (including its history) intact.
      if (added.length || removed.some((t) => site.baseTopics.includes(t)))
        topics = parseTopics([...site.baseTopics.filter((t) => !removed.includes(t)), ...added].join(','));
      // Removing must also survive future suggestions. Re-adding releases the hide and pins the tag.
      const restore = added.filter((tag) => site.tagItems?.some((t) => t.tag === tag && t.adminOverride === 'hide'));
      for (const tag of [...removed, ...restore]) {
        const action = removed.includes(tag) ? 'hide' : 'release';
        await writeOverride(conn, domain, tag, action, email);
        await conn.query("INSERT INTO tag_log (at, actor, via, action, domain, tag) VALUES (UTC_TIMESTAMP(), ?, 'editor', ?, ?, ?)", [
          email,
          action,
          domain,
          tag,
        ]);
      }
    }
    await conn.query(
      'UPDATE site_metadata SET name = ?, topics = ?, revision = revision + 1, updated_at = NOW(), updated_by = ? WHERE domain = ?',
      [name, topics === null ? null : JSON.stringify(topics), email, domain],
    );
    await conn.query('INSERT INTO site_metadata_log (domain, at, email, before_value, after_value) VALUES (?, NOW(), ?, ?, ?)', [
      domain,
      email,
      JSON.stringify(old),
      JSON.stringify({ domain, name, topics, revision: old.revision + 1 }),
    ]);
    updated++;
  }
  return updated;
}
