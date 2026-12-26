import { randomUUID } from 'node:crypto';
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { domainToUnicode, pathToFileURL } from 'node:url';
import { type BrowserContext, chromium, type Request } from 'playwright-core';
import { parsePanelFields } from '../src/extension-panel.js';
import { PANEL_MARKER_ERROR, PANEL_VERSION, type PanelReply, PROFILE_IDS, parsePanelJob, validPanelMetrics } from '../src/panel-wire.ts';
import { publicDomain, retryAfter, trafficProfile } from '../src/similarweb.ts';

const id = 'hoklmmgfnpapgjgcpechhaamimifchmp';
const origin = 'chrome-extension://' + id;
const extension = resolve('extension');

export async function preparePanelTab(context: BrowserContext, target: string) {
  const page = await context.newPage();
  const tabSession = await context.newCDPSession(page);
  await tabSession.send('Network.enable');
  await tabSession.send('Network.setBypassServiceWorker', { bypass: true });
  // The extension needs only a tab URL. Do not execute publisher content, follow
  // redirects, or filter the extension's own feature configuration and quota requests.
  await page.route(target, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Panel</title><link rel="icon" href="data:,">' }),
  );
  return page;
}

// Missing / blank engagement fields must never coerce to measured zero.
const decimal = (value: unknown) =>
  typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) ? Number(value) : NaN;

const optionalDecimal = (value: unknown) => (value == null || value === '' || value === 'N/A' ? undefined : decimal(value));

function responseMetrics(data: Record<string, unknown>, month: string) {
  const e = data.Engagments as Record<string, unknown>;
  const visits = decimal(e.Visits);
  const date = month.slice(0, 4) + '-' + month.slice(4) + '-01';
  const monthly = Object.entries(data.EstimatedMonthlyVisits ?? {}).filter(
    ([key]) => key === date || key === date + 'T00:00:00Z' || key === date + 'T00:00:00.000Z',
  );
  if (
    data.exceeded ||
    decimal(e.Year) !== Number(month.slice(0, 4)) ||
    decimal(e.Month) !== Number(month.slice(4)) ||
    monthly.length !== 1 ||
    monthly[0][1] !== visits
  )
    return;
  if (visits === 0) return null;
  return validPanelMetrics({
    visits,
    bounceRate: optionalDecimal(e.BounceRate),
    pagesPerVisit: optionalDecimal(e.PagePerVisit),
    timeOnSite: optionalDecimal(e.TimeOnSite),
  });
}

// The extension uses Unicode in the request, SiteName and visible label for IDNs.
function matchesSite(value: unknown, domain: string) {
  if (typeof value !== 'string') return false;
  const name = value.toLowerCase();
  return name === domain || (domain.includes('xn--') && name === domainToUnicode(domain));
}

// The extension owns the request. Only pass the monthly collection fields across IPC.
export function panelShares(data: Record<string, unknown>, domain: string, now = new Date()): PanelReply['shares'] {
  if (typeof data?.SiteName !== 'string' || !matchesSite(data.SiteName.replace(/^www\./i, ''), domain)) return;
  const profile = trafficProfile(data, now.toISOString().slice(0, 7).replace('-', ''));
  if (!profile) return;
  const { month, countries, channels } = profile;
  const fallback = responseMetrics(data, month);
  return { domain, month, countries, channels, ...(fallback === null ? { noEstimate: true } : fallback ? { fallback } : {}) };
}

// Never turn a truncated promo or error into a confirmed empty result.
export function panelText(text: string, domain: string) {
  if (domain.includes('xn--')) {
    text = text.replace(/(^|\s)([\p{L}\p{M}\p{N}.-]+)(?=\s+(?:Similarweb platform\s+)?Visits Over Time\b)/iu, (raw, space, site) =>
      matchesSite(site, domain) ? space + domain : raw,
    );
  }
  const head = text.split(/(?:^|\s)(?:Go to traffic and engagement|Top Keywords|Geography|Traffic Sources)(?=\s|$)/i)[0];
  const normalized = text.normalize('NFKC').replace(/\s+/g, ' ');
  // Only a validated summary can separate arbitrary keyword text from an actual quota notice.
  if (/\b(?:limit reached|quota exceeded|weekly (?:usage )?limit)\b/i.test(normalized)) {
    try {
      if (!parsePanelFields(head, domain).payload.visits) return 'quota exceeded';
    } catch {
      return 'quota exceeded';
    }
  }
  if ((head !== text || head.length > 4096) && /Visits Over Time No data available/i.test(normalized)) {
    // Never send keyword rows. The worker still requires an exact caption and a verified response for the same month.
    if (
      head !== text &&
      head.length <= 4000 &&
      !/\b(?:Oops|I agree|Monthly Visits)\b/i.test(normalized) &&
      normalized.match(/\bVisits Over Time\b/gi)?.length === 1
    )
      return head.trimEnd() + ' [sections]';
    return (text.match(/Weekly usage:\s*\d+\s*\/\s*\d+/i)?.[0] ?? '') + ' Unrecognized panel';
  }
  return head.slice(0, 4096);
}

export function panelReady({ status, summary }: PanelReply) {
  // A sectioned empty caption needs the in-flight response, which may also be a refusal.
  if (status === null && summary.endsWith(' [sections]')) return false;
  return /Avg\. Visit Duration\s+(?:\d\d:\d\d:\d\d|N\/A)|Oops!|I agree|limit reached|quota exceeded|no data/i.test(summary);
}

export async function openPanel(context: BrowserContext, domain: string, permit: () => Promise<string>): Promise<PanelReply> {
  const cdp = await context.browser()!.newBrowserCDPSession();
  const workerUrl = origin + '/background/background.js';
  if (!context.serviceWorkers().some((w) => w.url() === workerUrl))
    await context.waitForEvent('serviceworker', { predicate: (w) => w.url() === workerUrl, timeout: 10000 });
  const info = (await cdp.send('Extensions.getExtensions')).extensions.find((e) => e.id === id && e.enabled);
  if (!info || info.path !== extension || info.version !== PANEL_VERSION) throw Error('Unexpected extension');
  const target = 'https://' + domain + '/';
  const page = await preparePanelTab(context, target);
  const result: PanelReply = { status: null, retryAt: null, summary: '' };
  let shares: Promise<PanelReply['shares']> | undefined;
  let started = false;
  const actionRequests = new WeakSet<Request>();
  let matchingResponses = 0;
  let canRecover = false;
  context.on('response', (response) => {
    const url = new URL(response.url());
    if (url.origin !== 'https://data.similarweb.com' || !matchesSite(url.searchParams.get('domain'), domain)) return;
    if ([401, 403, 429].includes(result.status ?? 0) || result.retryAt) return;
    matchingResponses++;
    result.status = response.status();
    result.retryAt = retryAfter(response.headers()['retry-after'] ?? null, new Date())?.toISOString() ?? null;
    if (
      started &&
      result.status === 200 &&
      !result.retryAt &&
      url.pathname === '/api/v1/data' &&
      url.searchParams.getAll('domain').length === 1
    ) {
      canRecover = actionRequests.has(response.request()) && !('retry-after' in response.headers());
      shares = response
        .json()
        .then((data) => panelShares(data, domain))
        .catch(() => undefined);
    }
  });
  const deadline = Date.parse(await permit());
  if (!(Date.now() < deadline)) throw Error('Panel permit expired');
  started = true;
  await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 5000 });
  await page.waitForLoadState('networkidle', { timeout: 5000 });
  await page.bringToFront();
  const tabs = (await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] })).targetInfos;
  const tab = tabs.find((t) => t.url === target);
  if (!tab || Date.now() >= deadline || page.url() !== target) throw Error('Panel permit expired');
  // Only the extension's own request started by this action can replace a blank panel.
  context.on('request', (request) => {
    if (request.method() !== 'GET' || !request.url().startsWith('https://data.similarweb.com/api/v1/data?')) return;
    try {
      const initiator = request.serviceWorker()?.url() ?? request.frame().url();
      if (initiator.startsWith(origin + '/')) actionRequests.add(request);
    } catch {
      // A detached or unidentifiable frame is not evidence for fallback.
    }
  });
  await cdp.send('Extensions.triggerAction', { id, targetId: tab.targetId });
  const panelUrl = (url: URL) => url.href.split(/[?#]/)[0] === origin + '/panel/panel.html';
  let sawText = false;
  let blocked = false;
  let warning = false;
  const samplePanel = async () => {
    const frame = page.frame({ url: panelUrl });
    if (!frame) return true;
    const text = await frame
      .locator('body')
      .innerText({ timeout: 1000 })
      .catch(() => null);
    if (text === null) return false;
    if (text.trim()) sawText = true;
    result.summary = panelText(text, domain);
    if (result.summary === 'quota exceeded' || /\b(?:Oops|I agree)\b/i.test(text)) warning = true;
    if (warning || /\bno data available\b/i.test(text)) blocked = true;
    return true;
  };
  const until = Date.now() + 25000;
  while (Date.now() < until && !result.retryAt && ![401, 403, 429].includes(result.status ?? 0)) {
    await page.waitForTimeout(300);
    if (!(await samplePanel())) continue;
    if (panelReady(result)) break;
  }
  if (result.status === 200 && !result.retryAt && shares) {
    const details = await Promise.race([shares, page.waitForTimeout(2000).then(() => undefined)]);
    // A consent or limit screen can arrive while the response body is resolving.
    if ((details?.fallback || details?.noEstimate) && !warning && !(await samplePanel())) warning = true;
    if (details && result.status === 200 && !result.retryAt) {
      // Never substitute over a consent, limit, error or conflicting visible panel.
      if (warning || !canRecover || matchingResponses !== 1) {
        delete details.fallback;
        delete details.noEstimate;
      }
      if (blocked) delete details.fallback;
      if (sawText && details.fallback) {
        try {
          const panel = parsePanelFields(result.summary, domain);
          if (panel.month !== details.month || Object.keys(panel.payload).length === 4) delete details.fallback;
        } catch {
          delete details.fallback;
        }
      }
      result.shares = details;
    }
  }
  return result;
}

// The local worker serializes dispatch per node. The Docker panel accepts one socket at a time.
// A refusal, limit screen or failed launch never triggers a second attempt or advances the turn.
export async function withPanelProfile(
  dir: string,
  paired: boolean,
  domain: string,
  read: (profile: string) => Promise<PanelReply>,
  assigned?: string,
  count = Number(process.env.SITE_XVFB_PROFILE_COUNT || 0),
) {
  if (assigned && !paired) throw Error('Paired panel required');
  const primary = resolve(dir, 'profile');
  if (!paired) return read(primary);
  const paths = ['profile', 'profile-b', ...PROFILE_IDS.slice(2).map((id) => 'profiles/' + id)];
  if (assigned && (!Number.isInteger(count) || count < 2 || count > paths.length || !PROFILE_IDS.slice(0, count).includes(assigned)))
    throw Error('Unconfigured panel profile');
  const names = paths.slice(0, assigned ? count : 2);
  const files = await Promise.all(names.map((p) => stat(resolve(dir, p, 'Default', 'Preferences'))));
  if (files.some((f) => !f.isFile()) || new Set(files.map((f) => f.dev + ':' + f.ino)).size !== names.length)
    throw Error('Expected distinct dedicated panel profiles');
  const marker = resolve(primary, '.last-panel-profile');
  let next: string;
  if (assigned) next = paths[PROFILE_IDS.indexOf(assigned)];
  else {
    const last = await readFile(marker, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return 'profile';
      throw error;
    });
    if (!paths.includes(last)) throw Error('Invalid panel profile marker');
    next = last === 'profile' ? 'profile-b' : 'profile';
  }
  const reply = await read(resolve(dir, next));
  if (reply.status !== 200 || reply.retryAt) return reply;
  try {
    if (!parsePanelFields(reply.summary, domain).payload.visits) return reply;
  } catch {
    return reply;
  }
  const tmp = marker + '.' + randomUUID();
  try {
    await writeFile(tmp, next, { flag: 'wx', mode: 0o600 });
    await rename(tmp, marker);
  } catch {
    // A local disk error must not discard provider quota information or a collected observation.
    console.error(PANEL_MARKER_ERROR);
  }
  return reply;
}

export async function runPanel(job: string, permit: () => Promise<string>, executablePath: string) {
  const tagged = parsePanelJob(job);
  const domain = tagged?.domain ?? job;
  if (publicDomain(domain) !== domain || !/^[a-z0-9.-]+$/.test(domain)) throw Error('Invalid domain');
  return withPanelProfile(
    process.cwd(),
    process.env.SITE_XVFB_PAIRED === '1',
    domain,
    async (profile) => {
      const context = await chromium.launchPersistentContext(profile, {
        executablePath,
        chromiumSandbox: true,
        headless: false,
        ignoreDefaultArgs: ['--disable-extensions'],
        acceptDownloads: false,
        viewport: { width: 1440, height: 1120 },
        args: [
          '--window-size=1500,1250',
          '--enable-unsafe-extension-debugging',
          '--disable-extensions-except=' + extension,
          '--load-extension=' + extension,
        ],
      });
      try {
        return await openPanel(context, domain, permit);
      } finally {
        await context.close();
      }
    },
    tagged?.profile,
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runPanel(
    process.argv[2],
    async () => {
      const lines = createInterface({ input: process.stdin });
      console.log('ready');
      for await (const line of lines) return line;
      throw Error('Missing permit');
    },
    '/opt/google/chrome/chrome',
  );
  console.log(JSON.stringify(result));
}
