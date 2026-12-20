import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createContributorPayload, saveContributorPayload, validateContributorPayload } from './contributor.ts';
import type { Pool } from './db.ts';
import { parseExtensionPanel } from './extension-panel.js';
import { publicDomain, TrafficFetchError } from './similarweb.ts';

export const PANEL_NODE = 'xvfb-panel';
export const PANEL_VERSION = '6.12.27';
export interface PanelReply {
  status: number | null;
  retryAt: string | null;
  summary: string;
}
export type PanelReader = (dir: string, domain: string, permit: () => Promise<string | null>) => Promise<PanelReply>;

// The user service bounds the lifetime of the entire Chrome / Xvfb process tree.
// Only send a start deadline after the child has prepared the tab and the allocator grants a permit.
export const readPanel: PanelReader = async (dir, domain, permit) => {
  const child = spawn(
    '/usr/bin/systemd-run',
    [
      '--user',
      '--wait',
      '--quiet',
      '--collect',
      '--pipe',
      '-p',
      'RuntimeMaxSec=75',
      '-p',
      'LimitCORE=0',
      '-p',
      'NoNewPrivileges=yes',
      '--working-directory=' + dir,
      '/usr/bin/env',
      '-i',
      'HOME=' + dir,
      'PATH=/usr/bin:/bin',
      'LANG=C.UTF-8',
      '/usr/bin/xvfb-run',
      '-a',
      '-s',
      '-screen 0 1600x1350x24 -nolisten tcp',
      process.execPath,
      fileURLToPath(new URL('../tools/xvfb-panel.ts', import.meta.url)),
      domain,
    ],
    { stdio: ['pipe', 'pipe', 'ignore'], timeout: 85000 },
  );
  const finished = new Promise<boolean>((resolve) => {
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
  child.stdin.on('error', () => {}); // A browser startup failure may close the pipe first.
  const lines = createInterface({ input: child.stdout });
  let started = false;
  let reply: PanelReply | undefined;
  try {
    for await (const line of lines) {
      if (!started && line === 'ready') {
        const deadline = await permit();
        if (!deadline) throw Error('Xvfb start permit denied');
        started = true;
        child.stdin.end(deadline + '\n');
      } else if (started && !reply) {
        try {
          reply = JSON.parse(line);
        } catch {
          throw Error('Invalid Xvfb reply');
        }
      }
    }
    if (!(await finished) || !reply) throw Error('Xvfb panel unavailable');
    return reply;
  } finally {
    child.stdin.end();
    lines.close();
  }
};

export async function collectPanel(
  pool: Pool,
  sendId: number,
  domain: string,
  month: string,
  dir: string,
  reader: PanelReader,
  permit: () => Promise<string | null>,
  now: () => Date,
) {
  if (publicDomain(domain) !== domain) throw Error('Invalid panel domain');
  const { status, retryAt, summary } = await reader(dir, domain, permit);
  const retry = retryAt ? new Date(retryAt) : null;
  const usage = /Weekly usage:\s*(\d+)\s*\/\s*(\d+)/i.exec(summary);
  const limited = /limit reached|quota exceeded|weekly (?:usage )?limit/i.test(summary) && !/Monthly Visits/i.test(summary);
  const remaining = limited ? 0 : usage ? Math.max(0, Number(usage[2]) - Number(usage[1])) : null;
  await pool.query('UPDATE sends SET http_status=?,response_meta=JSON_MERGE_PATCH(response_meta,?) WHERE id=?', [
    status,
    JSON.stringify({ panelRemaining: remaining }),
    sendId,
  ]);
  if (status === 401 || status === 403 || status === 429 || retry) {
    throw new TrafficFetchError(status === 401 || status === 403 ? status : 429, 'Similarweb panel refused', retry, status ?? 429);
  }
  // A local view limit isn't an upstream 429 and must not freeze other collectors.
  if (remaining === 0 && !/Monthly Visits/i.test(summary)) throw Error('Panel weekly limit');
  if (status !== 200) throw Error('No successful Similarweb panel response');
  const panel = parseExtensionPanel(summary, domain, month);
  const observed = now();
  const checked = validateContributorPayload(
    createContributorPayload({
      sourceNode: PANEL_NODE,
      sourceVersion: 'xvfb-' + PANEL_VERSION,
      domain,
      targetMonth: month,
      fetchedAt: observed.toISOString(),
      responseStatus: status,
      payload: panel.payload,
    }),
    PANEL_NODE,
    observed,
  );
  if (!checked.ok) throw Error('Invalid Similarweb panel observation');
  await saveContributorPayload(pool, checked.payload, observed);
}
