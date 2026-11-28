import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { iconStore } from '../src/icons.ts';
import { rasterIcon, siteIconFetcher } from '../src/site-icon.ts';
import type { Hop, HopGet } from '../src/tech-scan.ts';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGqkAAAAASUVORK5CYII=', 'base64');
const noDirect = async () => null;
let dir = '';
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});
const real = Buffer.concat([png, Buffer.alloc(128)]);
/** Google answers per `answers`; Yandex (the second try) answers per `yandex`: a real icon, its 70-byte blank, or 404. */
const fakeGoogle = (answers: Record<string, number>, yandex: Record<string, 'icon' | 'blank'> = {}) => {
  const asked: string[] = [];
  const request = (async (url: string) => {
    const u = new URL(url);
    if (u.hostname === 'favicon.yandex.net') {
      const domain = decodeURIComponent(u.pathname.split('/').pop() as string);
      asked.push(`yandex:${domain}`);
      const kind = yandex[domain];
      return new Response(kind === 'icon' ? real : png, { headers: { 'content-type': 'image/png' } });
    }
    const domain = u.searchParams.get('domain') as string;
    asked.push(domain);
    const status = answers[domain] ?? 404;
    return new Response(png, { status, headers: { 'content-type': 'image/png' } });
  }) as unknown as typeof fetch;
  return { request, asked };
};

describe('site icons', () => {
  it('fetches each icon once, keeps it on disk and remembers domains without one', async () => {
    dir = await mkdtemp(join(tmpdir(), 'icons-'));
    const { request, asked } = fakeGoogle({ 'udn.com': 200 });
    const icons = iconStore(pathToFileURL(`${dir}/`), request, Date.now, noDirect);
    const [first, again] = await Promise.all([icons('udn.com'), icons('udn.com')]);
    expect(first?.body.equals(png)).toBe(true);
    expect(again?.type).toBe('image/png');
    expect(await icons('none.example.tw')).toBeNull();
    // A second store over the same folder answers from disk without asking again.
    const later = iconStore(pathToFileURL(`${dir}/`), request, Date.now, noDirect);
    expect((await later('udn.com'))?.body.equals(png)).toBe(true);
    expect(await later('none.example.tw')).toBeNull();
    expect(asked).toEqual(['udn.com', 'none.example.tw', 'yandex:none.example.tw']);
    expect((await readdir(dir)).sort()).toEqual(['none.example.tw.miss', 'udn.com.png']);
  });

  it("falls back to Yandex when Google has no icon, and ignores Yandex's blank placeholder", async () => {
    dir = await mkdtemp(join(tmpdir(), 'icons-'));
    const { request } = fakeGoogle({ 'udn.com': 200 }, { 'ecpay.com.tw': 'icon', 'blank.tw': 'blank' });
    const icons = iconStore(pathToFileURL(`${dir}/`), request, Date.now, noDirect);
    expect((await icons('ecpay.com.tw'))?.body.equals(real)).toBe(true);
    expect(await icons('blank.tw')).toBeNull();
    // Google's answer wins when it has one.
    expect((await icons('udn.com'))?.body.equals(png)).toBe(true);
    expect((await readdir(dir)).sort()).toEqual(['blank.tw.miss', 'ecpay.com.tw.png', 'udn.com.png']);
  });

  it('asks again once a stored icon is a month old', async () => {
    dir = await mkdtemp(join(tmpdir(), 'icons-'));
    const { request, asked } = fakeGoogle({ 'udn.com': 200 });
    let now = Date.now();
    const icons = iconStore(pathToFileURL(`${dir}/`), request, () => now, noDirect);
    await icons('udn.com');
    now += 31 * 24 * 3600_000;
    await icons('udn.com');
    expect(asked).toEqual(['udn.com', 'udn.com']);
  });

  it('retries legacy negatives, uses the origin after a provider error, and serves cached JPEG with its real type', async () => {
    dir = await mkdtemp(join(tmpdir(), 'icons-'));
    const cache = pathToFileURL(`${dir}/`);
    await writeFile(new URL('restore.tw.none', cache), '');
    const jpeg = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(28)]);
    const called: string[] = [];
    const icons = iconStore(
      cache,
      async (url) => {
        if (String(url).includes('google.com')) throw new Error('timeout');
        return new Response('<html>not an image</html>', { headers: { 'content-type': 'image/png' } });
      },
      Date.now,
      async (domain) => {
        called.push(domain);
        return rasterIcon(jpeg);
      },
    );
    expect(await icons.missing('restore.tw')).toBe(true);
    expect((await icons('restore.tw'))?.type).toBe('image/jpeg');
    expect(await icons.missing('restore.tw')).toBe(false);
    const cacheOnly = iconStore(
      cache,
      async () => {
        throw new Error('unexpected');
      },
      Date.now,
      noDirect,
    );
    expect((await cacheOnly('restore.tw'))?.type).toBe('image/jpeg');
    expect(called).toEqual(['restore.tw']);
  });

  it('does not follow provider redirects to unrelated hosts', async () => {
    dir = await mkdtemp(join(tmpdir(), 'icons-'));
    const called: string[] = [];
    const icons = iconStore(
      pathToFileURL(`${dir}/`),
      async (url) => {
        called.push(new URL(String(url)).hostname);
        return new Response(null, { status: 302, headers: { location: 'https://other.invalid/favicon.png' } });
      },
      Date.now,
      noDirect,
    );
    expect(await icons('redirect.tw')).toBeNull();
    expect(called).toEqual(['www.google.com', 'favicon.yandex.net']);
  });
});

const response = (status: number, body: Buffer | string = '', headers: Hop['headers'] = {}): Hop => ({
  status,
  body: typeof body === 'string' ? Buffer.from(body) : body,
  headers,
  truncated: false,
});

it('finds a relative declared favicon after a homepage redirect', async () => {
  const called: string[] = [];
  const files = new Map([
    ['https://source.tw/', response(301, '', { location: 'https://www.source.tw/some/page' })],
    [
      'https://www.source.tw/some/page',
      response(200, '<head><base href="/assets/"></head><body><link rel="apple-touch-icon" href="brand.png"></body>'),
    ],
    ['https://www.source.tw/assets/brand.png', response(200, png)],
  ]);
  const get: HopGet = async (url) => {
    called.push(url.href);
    return files.get(url.href) ?? response(404);
  };
  expect(await siteIconFetcher(get)('source.tw')).toEqual({ body: png, type: 'image/png' });
  expect(called).toEqual([...files.keys()]);
});

it('only accepts bounded raster images and ignores private or non-web icon URLs', async () => {
  const called: string[] = [];
  const get: HopGet = async (url) => {
    called.push(url.href);
    if (url.pathname === '/')
      return response(
        200,
        '<link rel="icon" href="http://127.0.0.1/icon.png"><link rel="icon" href="file:///icon.png"><link rel="icon" href="/too-big.png">',
      );
    if (url.pathname === '/too-big.png') return { ...response(200, png), truncated: true };
    return response(200, png);
  };
  expect(await siteIconFetcher(get)('source.tw')).toEqual({ body: png, type: 'image/png' });
  expect(called).toEqual(['https://source.tw/', 'https://source.tw/too-big.png', 'https://source.tw/favicon.ico']);
  expect(rasterIcon(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
});
