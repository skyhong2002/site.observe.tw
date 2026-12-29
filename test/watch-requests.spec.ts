import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { createPool, migrate, type Pool, rows } from '../src/db.ts';
import { loadCandidates, runConfig } from '../src/scheduler.ts';

const url = process.env.SITE_TEST_DB_URL;
describe.skipIf(!url)('watch requests', () => {
  let pool: Pool;
  const origin = 'https://site.example';
  const login = { origin, clientId: 'demo', clientSecret: 'demo', admins: new Set(['admin@example.com']) };
  const resolveTxt = vi.fn<(name: string) => Promise<string[][]>>();
  const build = (enabled: boolean) => buildApp(pool, { login, logger: false, watchRequestsEnabled: enabled, resolveTxt });
  let app: ReturnType<typeof build>;
  beforeAll(async () => {
    pool = createPool(url, { size: 4, multipleStatements: true });
    const tables = await rows<{ t: string }>(pool, 'SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE()');
    for (const { t } of tables) await pool.query(`DROP TABLE \`${t}\``);
    await migrate(pool);
    for (const user of ['admin', 'reader', 'other'])
      await pool.query(
        'INSERT INTO sessions(token_hash,email,created_at,expires_at) VALUES (?,?,UTC_TIMESTAMP(),UTC_TIMESTAMP()+INTERVAL 1 DAY)',
        [createHash('sha256').update(user).digest('hex'), user + '@example.com'],
      );
    app = build(true);
  });
  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });
  const page = async (user: string) => load((await app.inject({ url: '/watch/', headers: { cookie: 'site_session=' + user } })).body);
  const post = (user: string, action: string, data: Record<string, string> = {}, from = origin, path = '/watch/request') =>
    app.inject({
      method: 'POST',
      url: path,
      headers: { origin: from, cookie: 'site_session=' + user, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ action, ...data }).toString(),
    });
  const queue = async () => (await loadCandidates(pool, runConfig({}))).map((c) => c.domain);
  const challenge = async (domain: string) => {
    expect((await post('reader', 'challenge', { domain })).headers.location).toBe('/watch/');
    const form = await page('reader');
    const code = String(form('.watch-requests [name=code]').val());
    expect(code).toHaveLength(43);
    expect(form('.watch-requests code').text()).toBe('site-observe-verification=' + code);
    return code;
  };
  it('keeps both paths opt-in, signed-in and same-origin', async () => {
    const disabled = build(false);
    expect(
      (
        await disabled.inject({
          method: 'POST',
          url: '/watch/request',
          headers: { origin, cookie: 'site_session=reader' },
          payload: { action: 'wish', domain: 'example.com' },
        })
      ).statusCode,
    ).toBe(404);
    await disabled.close();
    expect((await page(''))('.quiet-note').text()).toContain('登入後可驗證');
    expect((await post('', 'wish', { domain: 'unverified.tw' })).headers.location).toBe('/auth/google?next=/watch/');
    expect((await post('reader', 'wish', { domain: 'unverified.tw' }, 'https://other.example')).statusCode).toBe(403);
    for (const domain of ['127.0.0.1', 'site.ts.net', 'www.www.example.com', 'a.b..tw'])
      expect((await post('reader', 'challenge', { domain })).headers.location).toContain('result=invalid');
    expect(await queue()).toEqual([]);
  });
  it('binds a one-use TXT value to its account and canonical domain, without granting editor access', async () => {
    const code = await challenge('https://www.owner.tw/path');
    expect((await page('other')).html()).not.toContain(code);
    expect((await post('other', 'verify', { code })).headers.location).toContain('result=expired');
    expect(resolveTxt).not.toHaveBeenCalled();
    const value = 'site-observe-verification=' + code;
    resolveTxt.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce([[value + 'extra'], [code]]);
    expect((await post('reader', 'verify', { code })).headers.location).toContain('result=unavailable');
    expect((await post('reader', 'verify', { code })).headers.location).toContain('result=missing');
    expect(await queue()).toEqual([]);
    resolveTxt.mockResolvedValue([[value.slice(0, 10), value.slice(10)]]);
    const attempts = await Promise.all([1, 2].map(() => post('reader', 'verify', { code, domain: 'not-owned.tw' })));
    expect(attempts.map((a) => a.headers.location).sort()).toEqual(['/watch/?result=expired', '/watch/?result=verified']);
    expect(resolveTxt).toHaveBeenLastCalledWith('owner.tw.');
    expect(await queue()).toEqual(['owner.tw']);
    expect(await rows(pool, "SELECT action FROM watch_log WHERE domain='owner.tw'")).toEqual([{ action: 'add:verified' }]);
    expect((await post('reader', 'remove', { domain: 'owner.tw' }, origin, '/watch/remove')).statusCode).toBe(403);
    expect((await post('reader', 'add', { domain: 'other.tw' }, origin, '/watch/')).statusCode).toBe(403);
    expect((await page('')).html()).not.toContain('reader@example.com');
    expect((await post('admin', 'remove', { domain: 'owner.tw' }, origin, '/watch/remove')).statusCode).toBe(303);
    expect((await post('reader', 'verify', { code })).headers.location).toContain('result=expired');
    expect(await queue()).toEqual([]);
  });
  it('rechecks expiry and replacement after DNS resolves', async () => {
    const old = await challenge('old.tw');
    resolveTxt.mockImplementationOnce(async () => {
      await post('reader', 'challenge', { domain: 'new.tw' });
      return [['site-observe-verification=' + old]];
    });
    expect((await post('reader', 'verify', { code: old })).headers.location).toContain('result=expired');
    const code = String((await page('reader'))('[name=code]').val());
    await pool.query('UPDATE watch_challenges SET expires_at=UTC_TIMESTAMP()-INTERVAL 1 HOUR');
    expect((await post('reader', 'verify', { code })).headers.location).toContain('result=expired');
    expect(await queue()).toEqual([]);
  });
  it('limits simultaneous wishes across sessions to ten pending per account', async () => {
    for (let i = 0; i < 9; i++) await post('other', 'wish', { domain: `test${i}.tw` });
    await pool.query(
      "INSERT INTO sessions(token_hash,email,created_at,expires_at) VALUES (?, 'other@example.com', UTC_TIMESTAMP(), UTC_TIMESTAMP()+INTERVAL 1 DAY)",
      [createHash('sha256').update('second').digest('hex')],
    );
    const last = await Promise.all([post('other', 'wish', { domain: 'one.tw' }), post('second', 'wish', { domain: 'two.tw' })]);
    expect(last.map((r) => r.headers.location).sort()).toEqual(['/watch/?result=full', '/watch/?result=pending']);
    expect(await rows(pool, 'SELECT domain FROM watch_wishes')).toHaveLength(10);
    await pool.query('DELETE FROM watch_wishes');
  });
  it('only adds the stored wish after a current admin approves, once', async () => {
    const domain = 'wish.tw';
    for (const user of ['reader', 'reader', 'other'])
      expect((await post(user, 'wish', { domain })).headers.location).toContain('result=pending');
    expect((await page('reader'))('.watch-requests').text()).toContain(domain);
    expect((await page('')).html()).not.toContain(domain);
    const wishes = (await page('admin'))('.watch-requests form');
    expect(wishes).toHaveLength(1);
    const id = String(wishes.find('[name=id]').val());
    for (const action of ['approve', 'reject']) expect((await post('reader', action, { id })).statusCode).toBe(403);
    expect((await post('admin', 'approve', { id }, 'https://other.example')).statusCode).toBe(403);
    expect(await queue()).toEqual([]);
    expect((await post('admin', 'reject', { id })).headers.location).toContain('result=rejected');
    await post('reader', 'wish', { domain });
    expect((await post('admin', 'approve', { id })).headers.location).toContain('result=stale');
    expect(await queue()).toEqual([]);
    const fresh = String((await page('admin'))('.watch-requests [name=id]').val());
    const approvals = await Promise.all([1, 2].map(() => post('admin', 'approve', { id: fresh, domain: 'unapproved.tw' })));
    expect(approvals.map((r) => r.headers.location).sort()).toEqual(['/watch/?result=approved', '/watch/?result=stale']);
    expect(await queue()).toEqual([domain]);
    expect(await rows(pool, 'SELECT email,domain FROM watch_log WHERE domain=?', [domain])).toEqual([
      { email: 'admin@example.com', domain },
    ]);
    expect(await rows(pool, 'SELECT * FROM watch_wishes')).toEqual([]);
    expect(await rows(pool, 'SELECT * FROM sends')).toEqual([]);
  });
  it('allows editors to track observe.tw and its subdomains', async () => {
    for (const domain of ['https://observe.tw', 'https://site.observe.tw/']) {
      const result = await post('admin', 'add', { domain, tagMode: 'manual' }, origin, '/watch/');
      expect(result.headers.location).toBe('/watch/?added=1');
    }
    expect(await queue()).toEqual(expect.arrayContaining(['observe.tw', 'site.observe.tw']));
  });
});
