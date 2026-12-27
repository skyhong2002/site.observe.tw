import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { coverageFields } from '../src/collection.ts';
import { createPool, migrate, type Pool, rows } from '../src/db.ts';
import { recentMonths } from '../src/manual.ts';
import { monthView } from '../src/metrics.ts';
import { saveSheet } from '../src/sheet.ts';

const url = process.env.SITE_TEST_DB_URL;
describe.skipIf(!url)('manual desktop-only channels', () => {
  let pool: Pool;
  beforeAll(async () => {
    pool = createPool(url, { multipleStatements: true });
    const tables = await rows<{ t: string }>(pool, 'SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE()');
    for (const { t } of tables) await pool.query(`DROP TABLE \`${t}\``);
    await migrate(pool);
  }, 60_000);
  afterAll(async () => {
    await pool?.end();
  });

  it('saves, reloads, audits and presents desktop shares without changing all-device metrics', async () => {
    const origin = 'https://traffic.example';
    const server = buildApp(pool, {
      login: { clientId: 'cid', clientSecret: 'secret', origin, admins: new Set(['editor@example.com']) },
      logger: false,
    });
    try {
      const cookie = 'site_session=desktop-editor';
      await pool.query('INSERT INTO sessions (token_hash,email,created_at,expires_at) VALUES (?,?,NOW(),DATE_ADD(NOW(),INTERVAL 1 DAY))', [
        createHash('sha256').update('desktop-editor').digest('hex'),
        'editor@example.com',
      ]);
      const [month] = recentMonths();
      const domain = 's3.example.tw';
      await saveSheet(pool, [
        {
          rowNo: 2,
          month,
          domain,
          name: 'Desktop fixture',
          group: null,
          topics: '',
          url: null,
          visits: 0,
          searchShare: null,
          aiShare: null,
          taiwanShare: null,
          adjusted: false,
          raw: {},
        },
      ]);
      const entry = {
        month,
        visits: '482.4K',
        taiwan: '93.23',
        countries: 'TW 93.23\nUS 2.13\nHK 1.59\nID 0.58\nMY 0.57',
        bounce: '71.01',
        pages: '5.66',
        duration: '00:00:57',
        desktop_SearchOrganic: '38.72',
        desktop_SocialPaid: '20.48',
        desktop_Direct: '13.09',
        desktop_SearchPaid: '8.79',
        desktop_SocialOrganic: '6.08',
        desktop_Affiliate: '4.67',
        desktop_Referrals: '3.47',
        desktop_DisplayAds: '2.36',
        desktop_Mail: '2.07',
        desktop_GenAi: '0.27',
      };
      const post = (payload: Record<string, string>) =>
        server.inject({
          method: 'POST',
          url: `/site/${domain}/manual/`,
          headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' },
          payload: new URLSearchParams(payload).toString(),
        });
      const rejected = await post({ ...entry, desktop_Direct: '101' });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.body).toContain('name="desktop_Direct" aria-invalid="true"');
      expect(rejected.body).toContain('name="desktop_SearchOrganic" value="38.72"');
      expect((await post(entry)).statusCode).toBe(303);
      const form = (await server.inject({ url: `/site/${domain}/manual/`, headers: { cookie } })).body;
      expect(form).toContain('name="desktop_SearchOrganic" value="38.72"');
      expect(form).toContain('data-desktop_socialpaid="20.48"');
      expect(form).toContain('name="search" value=""');
      const detail = (await server.inject({ url: `/api/v1/sites/${domain}`, headers: { cookie } })).json();
      expect(detail.profile.desktopChannels).toMatchObject({ SearchOrganic: 0.3872, SocialPaid: 0.2048, Direct: 0.1309 });
      expect(detail.profile.channels).toEqual({});
      expect(coverageFields(482400, [detail.profile]).missing).toContain('channels.SearchOrganic');
      expect((await monthView(pool, month)).find((site) => site.domain === domain)).toMatchObject({
        searchShare: null,
        aiShare: null,
        channels: {},
      });
      const page = (await server.inject({ url: `/site/${domain}/`, headers: { cookie } })).body;
      expect(page).toContain('桌面限定流量來源');
      expect(page).toContain('38.72%');
      expect(page).toContain('不換算造訪次數');
      const guest = (await server.inject(`/api/v1/sites/${domain}`)).json();
      expect(guest.profile.desktopChannels).toBeUndefined();
      expect(guest.manualProfiles).toBeUndefined();
      // The independent platform data remains available when an automatic estimate wins.
      await pool.query('INSERT INTO traffic_months (domain,month,visits,first_seen_at,fetched_at) VALUES (?,?,1000000,NOW(),NOW())', [
        domain,
        month,
      ]);
      const withFree = (await server.inject({ url: `/api/v1/sites/${domain}`, headers: { cookie } })).json();
      expect(withFree.manualProfiles[0].desktopChannels.SearchOrganic).toBe(0.3872);
      expect((await server.inject({ url: `/site/${domain}/`, headers: { cookie } })).body).toContain('38.72%');
      const logs = await rows<{ after_value: string | { details: unknown } }>(pool, 'SELECT after_value FROM manual_months_log');
      const saved = typeof logs[0].after_value === 'string' ? JSON.parse(logs[0].after_value) : logs[0].after_value;
      expect(saved.details.desktopChannels.SearchOrganic).toBe(0.3872);
      expect(saved.searchShare).toBeNull();
    } finally {
      await server.close();
    }
  }, 30_000);
  it('applies, audits and clears a monthly Taiwan override without creating synthetic traffic', async () => {
    const origin = 'https://traffic.example';
    const server = buildApp(pool, {
      login: { clientId: 'cid', clientSecret: 'secret', origin, admins: new Set(['editor@example.com']) },
      logger: false,
    });
    const domain = 'international.example.tw';
    const [month, prior] = recentMonths();
    const cookie = 'site_session=ratio-editor';
    const url = `/site/${domain}/manual/taiwan-share`;
    const save = (share: string, action = 'save', user = cookie, m = month) =>
      server.inject({
        method: 'POST',
        url,
        headers: { origin, cookie: user, 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({ month: m, share, action }).toString(),
      });
    try {
      await pool.query('INSERT INTO sessions (token_hash,email,created_at,expires_at) VALUES (?,?,NOW(),DATE_ADD(NOW(),INTERVAL 1 DAY))', [
        createHash('sha256').update('ratio-editor').digest('hex'),
        'editor@example.com',
      ]);
      for (const m of [month, prior]) {
        await pool.query('INSERT INTO traffic_months (domain,month,visits,first_seen_at,fetched_at) VALUES (?,?,100000000,NOW(),NOW())', [
          domain,
          m,
        ]);
        await pool.query('INSERT INTO traffic_profiles (domain,month,profile,first_seen_at,fetched_at) VALUES (?,?,?,NOW(),NOW())', [
          domain,
          m,
          JSON.stringify({ month: m, countries: [{ code: 'TW', share: 0.12 }], channels: { GenAi: 0.02, SearchOrganic: 0.2 } }),
        ]);
      }
      const rank = async () =>
        (await server.inject({ url: `/api/v1/rankings?month=${month}&from=${prior}`, headers: { cookie } }))
          .json()
          .sites.find((s: { domain: string }) => s.domain === domain);
      expect((await save('5', 'save', '')).headers.location).toContain('/auth/google');
      for (const invalid of ['101', '-1', '', 'abc']) expect((await save(invalid)).statusCode).toBe(400);
      expect((await save('10', 'save', cookie, '299912')).statusCode).toBe(400);
      expect(await rank()).toMatchObject({ taiwanShareUsed: 0.12 });
      expect((await save('0.2')).statusCode).toBe(303);
      expect(await rank()).toMatchObject({
        taiwanShare: 0.12,
        taiwanShareUsed: 0.002,
        taiwanBasis: 'override',
        taiwanVisits: 0.2,
        prevTaiwanVisits: 12,
        taiwanAiVisits: 0.004,
        taiwanSearchVisits: expect.closeTo(0.04, 12),
      });
      const history = async () => (await server.inject({ url: '/api/v1/history', headers: { cookie } })).json().sites[domain].m[month];
      expect((await history()).slice(3, 7)).toEqual([0.12, 0, 0.002, 4]);
      expect((await server.inject({ url: `/site/${domain}/manual/?month=${month}`, headers: { cookie } })).body).toContain(
        'data-value="0.2"',
      );
      expect((await save('0')).statusCode).toBe(303);
      expect((await history())[5]).toBe(0);
      expect((await save('', 'clear')).statusCode).toBe(303);
      expect(await rank()).toMatchObject({ taiwanShareUsed: 0.12, taiwanBasis: 'measured' });
      expect((await history())[5]).toBe(0.12);
      expect(await rows(pool, 'SELECT share FROM taiwan_share_overrides WHERE domain=? ORDER BY id', [domain])).toEqual([
        { share: 0.002 },
        { share: 0 },
        { share: null },
      ]);
      expect(await rows(pool, 'SELECT * FROM manual_months WHERE domain=?', [domain])).toHaveLength(0);
    } finally {
      await server.close();
    }
  }, 30000);
});
