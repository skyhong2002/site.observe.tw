import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createContributorPayload, saveContributorPayload, validateContributorPayload } from './contributor.ts';
import { type JobResult, waitForContributor } from './contributor-jobs.ts';
import { type Pool, rows } from './db.ts';
import { parseExtensionPanel } from './extension-panel.js';
import {
  decodePanel,
  PANEL_MARKER_ERROR,
  PANEL_VERSION,
  type PanelReply,
  panelTag,
  parsePanelJob,
  validPanelMetrics,
} from './panel-wire.ts';
import { finishRecovery } from './provider-backoff.ts';
import type { RunConfig } from './scheduler.ts';
import { publicDomain, TrafficFetchError } from './similarweb.ts';

export const PANEL_NODE = 'xvfb-panel';
export { PANEL_VERSION };
export type PanelReader = (dir: string, domain: string, permit: () => Promise<string | null>, profile?: string) => Promise<PanelReply>;

// The user service bounds the lifetime of the entire Chrome / Xvfb process tree.
// Only send a start deadline after the child has prepared the tab and the allocator grants a permit.
export const readPanel: PanelReader = async (dir, domain, permit, profile) => {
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
      ...(process.env.SITE_XVFB_PAIRED === '1' ? ['SITE_XVFB_PAIRED=1'] : []),
      ...(profile ? ['SITE_XVFB_PROFILE_COUNT=' + process.env.SITE_XVFB_PROFILE_COUNT] : []),
      '/usr/bin/xvfb-run',
      '-a',
      '-s',
      '-screen 0 1600x1350x24 -nolisten tcp',
      process.execPath,
      fileURLToPath(new URL('../tools/xvfb-panel.ts', import.meta.url)),
      profile ? panelTag(profile) + domain : domain,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'], timeout: 85000 },
  );
  // Forward only the known diagnostic. Chrome's own stderr can contain browsing data.
  createInterface({ input: child.stderr }).on('line', (line) => {
    if (line === PANEL_MARKER_ERROR) console.error(PANEL_MARKER_ERROR);
  });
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

export async function remotePanel(pool: Pool, node: string, domain: string, sendId: number, stored?: JobResult, profile?: string) {
  const result = stored ?? (await waitForContributor(pool, node, panelTag(profile) + domain, sendId));
  const reply = result.reply!;
  // Replay must match the original job even if usage was attributed later.
  const [send] = await rows<{ permit_at: Date | null; job: string }>(
    pool,
    `SELECT s.permit_at,j.domain AS job FROM sends s JOIN contributor_jobs j ON j.send_id=s.id
     WHERE s.id=? AND s.node_id=? AND j.source_node=s.node_id`,
    [sendId, node],
  );
  if (!send?.permit_at || reply.domain !== send.job || parsePanelJob(send.job)?.domain !== domain || reply.requestId !== String(sendId))
    throw Error('Unpermitted contributor panel');
  return { ...decodePanel(reply, result.sourceVersion), fetchedAt: reply.fetchedAt };
}

export async function collectPanel(
  pool: Pool,
  sendId: number,
  domain: string,
  month: string,
  read: () => Promise<PanelReply & { fetchedAt?: string }>,
  now: () => Date,
  config: RunConfig,
) {
  if (publicDomain(domain) !== domain) throw Error('Invalid panel domain');
  const { status, retryAt, summary, fetchedAt, shares } = await read();
  const retry = retryAt ? new Date(retryAt) : null;
  const usage = /Weekly usage:\s*(\d+)\s*\/\s*(\d+)/i.exec(summary);
  const limited = /limit reached|quota exceeded|weekly (?:usage )?limit/i.test(summary) && !/Monthly Visits/i.test(summary);
  const remaining = limited ? 0 : usage ? Math.max(0, Number(usage[2]) - Number(usage[1])) : null;
  await pool.query('UPDATE sends SET http_status=?,response_meta=JSON_MERGE_PATCH(response_meta,?) WHERE id=?', [
    status,
    JSON.stringify({ panelRemaining: remaining, panelLimit: limited ? 1 : undefined }),
    sendId,
  ]);
  if (status === 401 || status === 403 || status === 429 || retry) {
    throw new TrafficFetchError(status === 401 || status === 403 ? status : 429, 'Similarweb panel refused', retry, status ?? 429);
  }
  // A local view limit isn't an upstream 429 and must not freeze other collectors.
  if (remaining === 0 && !/Monthly Visits/i.test(summary)) throw Error('Panel weekly limit');
  if (status !== 200) throw Error('No successful Similarweb panel response');
  const matched = shares?.domain === domain && shares.month === month;
  const fallback = !summary.trim() && matched ? validPanelMetrics(shares.fallback) : undefined;
  const payload = fallback ?? parseExtensionPanel(summary, domain, month).payload;
  const observed = now();
  const observation = {
    sourceNode: PANEL_NODE,
    sourceVersion: 'xvfb-' + PANEL_VERSION,
    domain,
    targetMonth: month,
    fetchedAt: fetchedAt ?? observed.toISOString(),
    responseStatus: status,
  };
  const validate = (data: typeof payload) =>
    validateContributorPayload(createContributorPayload({ ...observation, payload: data }), PANEL_NODE, observed);
  let checked = validate(payload);
  if (matched) {
    // Validate the two independent groups separately. One bad share must not
    // discard the summary or the other group. Never spread the wire envelope.
    for (const key of ['countries', 'channels'] as const) {
      if (!checked.ok || !shares[key] || (key === 'countries' && shares.countries.length > 5)) continue;
      const richer = validate({ ...payload, ...checked.payload.payload, [key]: shares[key] });
      if (richer.ok && richer.payload.fields.length > checked.payload.fields.length) checked = richer;
    }
  }
  if (!checked.ok) throw Error('Invalid Similarweb panel observation');
  await saveContributorPayload(pool, checked.payload, observed);
  // Commit the send and its recovery credit together. An outbox replay must
  // neither double-count a probe nor override a later send or refusal.
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [send] = await rows<{ at: Date; recovery_probe: number; outcome: string }>(
      conn,
      'SELECT at,recovery_probe,outcome FROM sends WHERE id=? AND node_id=? FOR UPDATE',
      [sendId, config.collectorNode],
    );
    if (!send || !['pending', 'error'].includes(send.outcome)) return await conn.rollback();
    if (send.recovery_probe) {
      const newer = await rows(conn, 'SELECT id FROM sends WHERE node_id=? AND id>? LIMIT 1', [config.collectorNode, sendId]);
      const state = await rows(
        conn,
        'SELECT node_id FROM collector_backoff WHERE node_id=? AND updated_at<=? AND (last_refused_at IS NULL OR last_refused_at<=?) FOR UPDATE',
        [config.collectorNode, send.at, send.at],
      );
      if (!newer.length && state.length) await finishRecovery(conn as unknown as Pool, config, send.at, true);
    }
    await conn.query("UPDATE sends SET outcome='ok', response_meta=JSON_MERGE_PATCH(response_meta,?) WHERE id=?", [
      JSON.stringify({
        targetMonthSaved: true,
        panelSummarySource: fallback ? 'response' : 'display',
        panelFields: checked.payload.fields.length,
        latestMonth: month,
        latestProfileMonth: month,
      }),
      sendId,
    ]);
    await conn.query('DELETE FROM collector_claims WHERE send_id=?', [sendId]);
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}
