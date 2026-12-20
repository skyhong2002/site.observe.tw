import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { type BrowserContext, chromium } from 'playwright-core';
import { publicDomain, retryAfter } from '../src/similarweb.ts';
import { homepageFetcher, httpGet, type Page } from '../src/tech-scan.ts';
import { PANEL_VERSION, type PanelReply } from '../src/xvfb.ts';

const id = 'hoklmmgfnpapgjgcpechhaamimifchmp';
const origin = 'chrome-extension://' + id;
const extension = resolve('extension');

export async function openPanel(context: BrowserContext, domain: string, home: Page, permit: () => Promise<string>): Promise<PanelReply> {
  const cdp = await context.browser()!.newBrowserCDPSession();
  const workerUrl = origin + '/background/background.js';
  if (!context.serviceWorkers().some((w) => w.url() === workerUrl))
    await context.waitForEvent('serviceworker', { predicate: (w) => w.url() === workerUrl, timeout: 10000 });
  const info = (await cdp.send('Extensions.getExtensions')).extensions.find((e) => e.id === id && e.enabled);
  if (!info || info.path !== extension || info.version !== PANEL_VERSION) throw Error('Unexpected extension');
  const page = await context.newPage();
  // Render only the public homepage already checked by the server. No publisher scripts,
  // subresources, redirects or navigations can reach services on the worker's LAN.
  await page.route(/^https?:/, (route) => {
    const req = route.request();
    if (req.isNavigationRequest() && req.url() === home.url && req.frame() === page.mainFrame())
      return route.fulfill({
        contentType: 'text/html',
        body: home.html,
        headers: {
          'content-security-policy': "default-src 'none'; frame-src chrome-extension:; style-src 'unsafe-inline'",
        },
      });
    const frameUrl = req.frame().url();
    if (frameUrl.startsWith(origin + '/') && new URL(req.url()).hostname.endsWith('.similarweb.com')) return route.fallback();
    return route.abort();
  });
  await page.goto(home.url, { waitUntil: 'domcontentloaded', timeout: 10000 });
  await page.waitForLoadState('networkidle', { timeout: 5000 });
  await page.bringToFront();
  const tabs = (await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] })).targetInfos;
  const tab = tabs.find((t) => t.url === home.url);
  if (!tab) throw Error('Missing target tab');
  const result: PanelReply = { status: null, retryAt: null, summary: '' };
  context.on('response', (response) => {
    const url = new URL(response.url());
    if (url.origin !== 'https://data.similarweb.com' || url.searchParams.get('domain') !== domain) return;
    if ([401, 403, 429].includes(result.status ?? 0) || result.retryAt) return;
    result.status = response.status();
    result.retryAt = retryAfter(response.headers()['retry-after'] ?? null, new Date())?.toISOString() ?? null;
  });
  const deadline = Date.parse(await permit());
  if (!(Date.now() < deadline) || page.url() !== home.url) throw Error('Panel permit expired');
  await cdp.send('Extensions.triggerAction', { id, targetId: tab.targetId });
  const panelUrl = (url: URL) => url.href.split(/[?#]/)[0] === origin + '/panel/panel.html';
  const until = Date.now() + 25000;
  while (Date.now() < until && !result.retryAt && ![401, 403, 429].includes(result.status ?? 0)) {
    await page.waitForTimeout(300);
    const frame = page.frame({ url: panelUrl });
    if (!frame) continue;
    const text = await frame
      .locator('body')
      .innerText({ timeout: 1000 })
      .catch(() => '');
    result.summary = text.split(/Go to traffic and engagement|Top Keywords|Geography|Traffic Sources/i)[0].slice(0, 4096);
    if (/Avg\. Visit Duration\s+\d\d:\d\d:\d\d|Oops!|I agree|limit reached|quota exceeded|no data/i.test(result.summary)) break;
  }
  return result;
}

async function run(domain: string) {
  if (publicDomain(domain) !== domain) throw Error('Invalid domain');
  const home = await homepageFetcher((url, ...args) => {
    if (url.protocol !== 'https:' || publicDomain(url.hostname) !== domain) throw Error('Unexpected redirect');
    return httpGet(url, ...args);
  })(domain);
  if (home.status !== 200) throw Error('Homepage unavailable');
  const context = await chromium.launchPersistentContext(resolve('profile'), {
    executablePath: '/opt/google/chrome/chrome',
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
    const result = await openPanel(context, domain, home, async () => {
      const lines = createInterface({ input: process.stdin });
      console.log('ready');
      for await (const line of lines) return line;
      throw Error('Missing permit');
    });
    console.log(JSON.stringify(result));
  } finally {
    await context.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run(process.argv[2]);
