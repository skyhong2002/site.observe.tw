import { type Pool, rows } from './db.ts';
import { parseManualMonth, parseShare } from './manual.ts';
import { ManualInputError } from './manual-input.ts';

export async function loadTaiwanOverrides(pool: Pool, filter: { domain: string } | { month: string }) {
  const byDomain = 'domain' in filter;
  return rows<{ domain: string; month: string; share: number }>(
    pool,
    `SELECT domain, month, share FROM taiwan_share_overrides
     WHERE share IS NOT NULL AND id IN (
       SELECT MAX(id) FROM taiwan_share_overrides WHERE ${byDomain ? 'domain' : 'month'} = ? GROUP BY domain, month
     )`,
    [byDomain ? filter.domain : filter.month],
  );
}

export async function setTaiwanOverride(pool: Pool, domain: string, email: string, body: Record<string, unknown>) {
  const month = parseManualMonth(body.month);
  const share = body.action === 'clear' ? null : parseShare(body.share, '台灣占比', 'share');
  if (body.action !== 'clear' && (body.action !== 'save' || share === null))
    throw new ManualInputError('請輸入 0 到 100 的台灣占比。', 'share');
  await pool.query('INSERT INTO taiwan_share_overrides (domain,month,share,updated_by) VALUES (?,?,?,?)', [domain, month, share, email]);
  return month;
}
