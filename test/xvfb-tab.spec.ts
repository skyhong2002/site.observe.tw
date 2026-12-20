import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { preparePanelTab } from '../tools/xvfb-panel.ts';

it.skipIf(!existsSync(chromium.executablePath()))('bypasses registered site workers on the panel tab', async () => {
  const browser = await chromium.launch();
  const server = createServer((req, res) => {
    if (req.url === '/sw.js') {
      res.setHeader('Content-Type', 'application/javascript');
      res.end("self.onfetch = e => e.respondWith(new Response('intercepted'))");
    } else res.end('publisher');
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Missing local address');
    const target = 'http://127.0.0.1:' + address.port + '/';
    const context = await browser.newContext();
    const site = await context.newPage();
    await site.goto(target);
    await site.evaluate("navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready)");
    expect((await site.reload())?.fromServiceWorker()).toBe(true);
    const panel = await preparePanelTab(context, target);
    expect((await panel.goto(target))?.fromServiceWorker()).toBe(false);
    expect(await panel.title()).toBe('Panel');
  } finally {
    await browser.close();
    server.close();
  }
});
