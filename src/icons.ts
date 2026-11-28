import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { ICON_MAX_BYTES, type Icon, rasterIcon, siteIconFetcher } from './site-icon.ts';

const SOURCE = (domain: string) => `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`;
const FALLBACK_SOURCE = (domain: string) => `https://favicon.yandex.net/favicon/${encodeURIComponent(domain)}`;
const FRESH_MS = 30 * 24 * 3600_000;
const MISSING_RETRY_MS = 24 * 3600_000;
const PARALLEL = 6;

export function iconStore(
  dir = new URL(
    process.env.TRAFFIC_ICON_DIR ? `file://${process.env.TRAFFIC_ICON_DIR.replace(/\/?$/, '/')}` : '../data/icons/',
    import.meta.url,
  ),
  request: typeof fetch = fetch,
  now = () => Date.now(),
  direct = siteIconFetcher(),
) {
  const inFlight = new Map<string, Promise<Icon | null>>();
  let running = 0;
  const waiting: Array<() => void> = [];
  const slot = async () => {
    if (running >= PARALLEL) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else running--;
  };
  const file = (domain: string, ext: string) => new URL(`${domain}.${ext}`, dir);
  const age = async (url: URL) => {
    try {
      return now() - (await stat(url)).mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return null;
    }
  };
  const recentlyMissing = async (domain: string) => {
    const missing = await age(file(domain, 'miss'));
    return missing !== null && missing < MISSING_RETRY_MS;
  };

  async function fetchFrom(url: string, minBytes = 1): Promise<Icon | null> {
    try {
      const signal = AbortSignal.timeout(3500);
      let res = await request(url, { signal, redirect: 'manual' });
      for (let hop = 0; res.status >= 300 && res.status < 400 && hop < 3; hop++) {
        const location = res.headers.get('location');
        await res.body?.cancel();
        if (!location) return null;
        const next = new URL(location, url);
        if (
          next.protocol !== 'https:' ||
          next.port ||
          next.username ||
          next.password ||
          (!['www.google.com', 'favicon.yandex.net'].includes(next.hostname) && !next.hostname.endsWith('.gstatic.com'))
        )
          return null;
        url = next.href;
        res = await request(url, { signal, redirect: 'manual' });
      }
      if (!res.ok || !res.headers.get('content-type')?.startsWith('image/') || !res.body) {
        await res.body?.cancel();
        return null;
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > ICON_MAX_BYTES) return null;
        chunks.push(chunk);
      }
      return size >= minBytes ? rasterIcon(Buffer.concat(chunks, size)) : null;
    } catch {
      return null;
    }
  }

  async function fetchIcon(domain: string): Promise<Icon | null> {
    await slot();
    try {
      return (await fetchFrom(SOURCE(domain))) ?? (await fetchFrom(FALLBACK_SOURCE(domain), 100)) ?? (await direct(domain));
    } finally {
      release();
    }
  }

  async function load(domain: string): Promise<Icon | null> {
    const png = file(domain, 'png');
    const pngAge = await age(png);
    const cached = pngAge === null ? null : rasterIcon(await readFile(png));
    if (cached && pngAge !== null && pngAge < FRESH_MS) return cached;
    if (await recentlyMissing(domain)) return cached;
    const found = await fetchIcon(domain);
    await mkdir(dir, { recursive: true });
    if (!found) {
      await writeFile(file(domain, 'miss'), '');
      return cached;
    }
    const temp = new URL(`${randomUUID()}.tmp`, dir);
    try {
      await writeFile(temp, found.body);
      await rename(temp, png);
    } finally {
      await unlink(temp).catch(() => {});
    }
    return found;
  }

  const get = (domain: string) => {
    const pending = inFlight.get(domain) ?? load(domain).finally(() => inFlight.delete(domain));
    inFlight.set(domain, pending);
    return pending;
  };
  return Object.assign(get, {
    missing: async (domain: string) => (await age(file(domain, 'png'))) === null && !(await recentlyMissing(domain)),
  });
}
