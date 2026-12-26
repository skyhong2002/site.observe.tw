import { randomBytes } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { inTransaction, type Pool, rows } from './db.ts';
import { addWatches, MANUAL } from './requests.ts';
import { publicDomain } from './similarweb.ts';

const dns = new Resolver({ timeout: 2500, tries: 1 });
type Challenge = { domain: string; code: string; expires_at: Date };
type Wish = { id: string; domain: string };
export interface WatchRequests {
  wishes?: Wish[];
  pending?: { domain: string }[];
  challenge?: Challenge;
}
export const verificationText = (code: string) => `site-observe-verification=${code}`;

export async function watchRequests(pool: Pool, email: string, admin: boolean): Promise<WatchRequests> {
  if (admin) {
    const wishes = await rows<Wish>(pool, 'SELECT CAST(id AS CHAR) AS id, domain FROM watch_wishes ORDER BY watch_wishes.id LIMIT 50');
    return { wishes };
  }
  const [challenge] = await rows<Challenge>(
    pool,
    'SELECT domain, code, expires_at FROM watch_challenges WHERE email=? AND expires_at>UTC_TIMESTAMP(3)',
    [email],
  );
  const pending = await rows<{ domain: string }>(pool, 'SELECT domain FROM watch_wishes WHERE email=? ORDER BY id', [email]);
  return { challenge, pending };
}

export const watchMessages = {
  invalid: '請輸入有效的公開網域，例如 example.com.tw。',
  pending: '已收到許願，管理員核准後才會加入追蹤。',
  full: '已有 10 個許願待審，請等管理員處理後再送出。',
  tracked: '已在手動追蹤名單中。',
  expired: '驗證碼已過期或被取代，請重新取得。',
  missing: '尚未查到相符的 TXT 紀錄，請檢查內容，等 DNS 更新後再試。',
  unavailable: '目前無法查詢 DNS，請稍後再試。',
  stale: '這筆許願已處理，請重新整理。',
  approved: '已核准許願並加入追蹤。',
  rejected: '已拒絕許願，未加入追蹤。',
  verified: '已驗證並加入追蹤，可以移除這筆 TXT 紀錄。',
};
type Result = keyof typeof watchMessages | 'challenge';

export async function startRequest(pool: Pool, email: string, raw: unknown, wish: boolean): Promise<Result> {
  const domain = publicDomain(raw);
  // addWatches normalises its input again. Never check one name and enqueue another.
  if (!domain || domain.includes('..') || publicDomain(domain) !== domain) return 'invalid';
  return inTransaction(pool, async (conn) => {
    if ((await rows(conn, "SELECT 1 FROM watches WHERE requester=? AND domain=? AND kind='watch'", [MANUAL, domain])).length)
      return 'tracked';
    if (wish) {
      // Serialize submissions across all logins for this account until commit.
      if (!(await rows(conn, 'SELECT token_hash FROM sessions WHERE email=? FOR UPDATE', [email])).length) return 'expired';
      const [count] = await rows<{ n: number }>(conn, 'SELECT COUNT(*) AS n FROM watch_wishes WHERE email=?', [email]);
      if (count.n >= 10) return 'full';
      await conn.query('INSERT INTO watch_wishes(domain,email,requested_at) VALUES (?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE id=id', [
        domain,
        email,
      ]);
      return 'pending';
    }
    await conn.query('DELETE FROM watch_challenges WHERE expires_at<=UTC_TIMESTAMP(3)');
    await conn.query(
      `INSERT INTO watch_challenges(email,domain,code,expires_at) VALUES (?,?,?,UTC_TIMESTAMP(3)+INTERVAL 1 HOUR)
       ON DUPLICATE KEY UPDATE domain=VALUES(domain),code=VALUES(code),expires_at=VALUES(expires_at)`,
      [email, domain, randomBytes(32).toString('base64url')],
    );
    return 'challenge';
  });
}

export async function verifyWatch(
  pool: Pool,
  email: string,
  code: unknown,
  lookup = (name: string) => dns.resolveTxt(name),
): Promise<Result> {
  if (typeof code !== 'string' || !/^[\w-]{43}$/.test(code)) return 'expired';
  const args = [email, code];
  const active = 'email=? AND code=? AND expires_at>UTC_TIMESTAMP(3)';
  const [row] = await rows<{ domain: string }>(pool, 'SELECT domain FROM watch_challenges WHERE ' + active, args);
  if (!row) return 'expired';
  // Never hold a connection while waiting on DNS. Only a whole TXT record is proof.
  try {
    const records = await lookup(row.domain + '.');
    if (!records.some((parts) => parts.join('') === verificationText(code))) return 'missing';
  } catch (error) {
    return ['ENODATA', 'ENOTFOUND'].includes((error as NodeJS.ErrnoException)?.code ?? '') ? 'missing' : 'unavailable';
  }
  return inTransaction(pool, async (conn) => {
    const [consumed] = await conn.query('DELETE FROM watch_challenges WHERE ' + active + ' AND domain=?', [...args, row.domain]);
    if (!('affectedRows' in consumed) || !consumed.affectedRows) return 'expired';
    await conn.query('DELETE FROM watch_wishes WHERE domain=?', [row.domain]);
    await addWatches(conn, MANUAL, [row.domain], { by: email, verified: true });
    return 'verified';
  });
}

export async function moderateWish(pool: Pool, editor: string, id: unknown, approve: boolean): Promise<Result> {
  if (typeof id !== 'string' || !/^[1-9]\d{0,18}$/.test(id)) return 'stale';
  return inTransaction(pool, async (conn) => {
    const [wish] = await rows<{ domain: string }>(conn, 'SELECT domain FROM watch_wishes WHERE id=? FOR UPDATE', [id]);
    if (!wish) return 'stale';
    await conn.query('DELETE FROM watch_wishes WHERE id=?', [id]);
    if (!approve) return 'rejected';
    await addWatches(conn, MANUAL, [wish.domain], { by: editor });
    return 'approved';
  });
}
