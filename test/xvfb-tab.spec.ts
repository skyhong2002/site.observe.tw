import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { trafficChannels } from '../src/similarweb.ts';
import { panelShares, preparePanelTab } from '../tools/xvfb-panel.ts';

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

it('extracts only the requested site and all reported collection shares, including zeros', () => {
  const channels = Object.fromEntries(trafficChannels.map((c) => [c, 0]));
  const data = {
    SiteName: 'www.example.org',
    Engagments: { Year: '2026', Month: '9' },
    TopCountryShares: [{ CountryCode: 'TW', Value: 0.85, Country: 158 }],
    TrafficSources: { ...channels, Unknown: 1 },
    TopKeywords: ['private'],
  };
  const now = new Date('2026-10-01');
  expect(panelShares(data, 'example.org', now)).toEqual({
    domain: 'example.org',
    month: '202609',
    countries: [{ code: 'TW', share: 0.85 }],
    channels,
  });
  const TopCountryShares = [
    { CountryCode: 'TW', Value: 1 + 2 * Number.EPSILON },
    { CountryCode: 'US', Value: 1.01 },
  ];
  expect(panelShares({ ...data, TopCountryShares }, 'example.org', now)?.countries).toEqual([{ code: 'TW', share: 1 }]);
  expect(panelShares(data, 'other.org', now)).toBeUndefined();
  expect(panelShares({ ...data, Engagments: {} }, 'example.org', now)).toBeUndefined();
  expect(panelShares({ ...data, TrafficSources: { Mail: null, GenAi: 0, Direct: -1 } }, 'example.org', now)?.channels).toEqual({
    GenAi: 0,
  });
});

it('requires matching monthly visits without coercing absent engagement to zero', () => {
  const engagement = { Year: '2026', Month: '9', Visits: '12345', BounceRate: '0', PagePerVisit: '1.21', TimeOnSite: '0' };
  const response = { SiteName: 'example.org', Engagments: engagement, EstimatedMonthlyVisits: { '2026-09-01': 12345 } };
  const fallback = (patch: Record<string, unknown>) =>
    panelShares({ ...response, ...patch }, 'example.org', new Date('2026-10-01'))?.fallback;
  expect(fallback({})).toEqual({ visits: 12345, bounceRate: 0, pagesPerVisit: 1.21, timeOnSite: 0 });
  expect(fallback({ EstimatedMonthlyVisits: { '2026-09-01T00:00:00.000Z': 12345 } })).toEqual(fallback({}));
  expect(fallback({ EstimatedMonthlyVisits: { '2026-09-01': 12345, '2026-09-01T00:00:00Z': 12345 } })).toBeUndefined();
  expect(fallback({ exceeded: true })).toBeUndefined();
  expect(fallback({ EstimatedMonthlyVisits: { '2026-08-01': 12345 } })).toBeUndefined();
  for (const missing of [null, '', undefined, 'N/A']) {
    expect(fallback({ Engagments: { ...engagement, BounceRate: missing } })).toEqual({ visits: 12345, pagesPerVisit: 1.21, timeOnSite: 0 });
  }
  for (const change of [
    { Visits: '12346' },
    { BounceRate: '1.2' },
    { PagePerVisit: 0 },
    { TimeOnSite: false },
    { TimeOnSite: -1 },
    { Month: [9] },
  ])
    expect(fallback({ Engagments: { ...engagement, ...change } })).toBeUndefined();
});
