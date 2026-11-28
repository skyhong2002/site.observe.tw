import { isIP } from 'node:net';
import { load } from 'cheerio';
import { type HopGet, homepageUrls, httpGet, isPublicAddress } from './tech-scan.ts';

export interface Icon {
  body: Buffer;
  type: string;
}

export const ICON_MAX_BYTES = 200_000;
const MAX_HTML_BYTES = 192 * 1024;
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

export function rasterIcon(body: Buffer): Icon | null {
  if (!body.length || body.length > ICON_MAX_BYTES) return null;
  if (body.length >= 33 && body.subarray(0, 8).equals(PNG)) return { body, type: 'image/png' };
  if (body.length >= 16 && body.subarray(0, 3).toString('hex') === 'ffd8ff') return { body, type: 'image/jpeg' };
  if (body.length >= 14 && /^GIF8[79]a$/.test(body.toString('ascii', 0, 6))) return { body, type: 'image/gif' };
  if (body.length >= 22 && body.readUInt32LE(0) === 0x00010000 && body.readUInt16LE(4) > 0) return { body, type: 'image/x-icon' };
  if (body.length >= 20 && body.toString('ascii', 0, 4) === 'RIFF' && body.toString('ascii', 8, 12) === 'WEBP')
    return { body, type: 'image/webp' };
  return null;
}

function webUrl(raw: string, base?: URL) {
  try {
    const url = new URL(raw, base);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port || url.href.length > 2048) return null;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) && !isPublicAddress(host)) return null;
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

export function siteIconFetcher(get: HopGet = httpGet) {
  return async (domain: string): Promise<Icon | null> => {
    const deadline = AbortSignal.timeout(9000);
    const follow = async (start: URL, bytes: number) => {
      const signal = AbortSignal.any([deadline, AbortSignal.timeout(2300)]);
      let url: URL | null = start;
      for (let hop = 0; url && hop <= 3 && !signal.aborted; hop++) {
        try {
          const response = await get(url, bytes, undefined, signal);
          if (response.status >= 300 && response.status < 400 && response.headers.location) {
            url = webUrl(response.headers.location, url);
          } else return response.status >= 200 && response.status < 300 ? { url, response } : null;
        } catch {
          return null;
        }
      }
      return null;
    };

    const tryIcons = async (urls: URL[]) => {
      for (const href of [...new Map(urls.map((url) => [url.href, url])).values()]) {
        if (deadline.aborted) break;
        const fetched = await follow(href, ICON_MAX_BYTES + 1);
        const icon = fetched && !fetched.response.truncated && rasterIcon(fetched.response.body);
        if (icon) return icon;
      }
      return null;
    };

    const homepages = homepageUrls(domain).map((href) => new URL(href));
    for (const origin of homepages) {
      if (deadline.aborted) break;
      const page = await follow(origin, MAX_HTML_BYTES);
      if (!page) continue;
      const doc = load(page.response.body.toString('utf8'));
      const base = webUrl(doc('base[href]').first().attr('href') ?? '', page.url) ?? page.url;
      const links = doc('link[rel][href]')
        .toArray()
        .flatMap((link) => {
          const rel = (doc(link).attr('rel') ?? '').toLowerCase().split(/\s+/);
          const href = doc(link).attr('href')?.trim();
          if (!href || !(rel.includes('icon') || rel.some((value) => /^apple-touch-icon(?:-precomposed)?$/.test(value)))) return [];
          if (doc(link).attr('type')?.includes('svg') || /\.svg(?:[?#]|$)/i.test(href)) return [];
          const url = webUrl(href, base);
          return url ? [url] : [];
        });
      const icon = await tryIcons([...links.slice(0, 3), new URL('/favicon.ico', page.url), new URL('/favicon.ico', origin)]);
      if (icon) return icon;
    }
    return tryIcons(homepages.slice(0, 2).map((origin) => new URL('/favicon.ico', origin)));
  };
}
