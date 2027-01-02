import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { coverageFields, validCollectionMonth } from './collection.ts';
import { type ContributorData, createContributorPayload, validateContributorPayload } from './contributor.ts';
import { type JobResult, waitForContributor } from './contributor-jobs.ts';
import { type Pool, rows } from './db.ts';
import { parsePanelFields } from './extension-panel.js';
import { recordFor, savePanelMonths } from './panel-record.ts';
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
import { publicDomain, TrafficFetchError, type TrafficProfile, trafficChannels } from './similarweb.ts';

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

// A rounded display estimate can differ from the response by half a display unit.
function matchesVisits(raw: string, visits: number, exact: number) {
  const scale = { K: 1e3, M: 1e6, B: 1e9 }[raw.slice(-1).toUpperCase()];
  if (!scale) return visits === exact;
  const decimals = raw.slice(0, -1).split('.')[1]?.length ?? 0;
  return Math.abs(visits - exact) <= scale / (2 * 10 ** decimals);
}

function confirmedZero({ status, retryAt, shares }: PanelReply, domain: string, month: string) {
  return (
    status === 200 && !retryAt && shares?.domain === domain && shares.month === month && shares.noEstimate === true && !shares.fallback
  );
}

class EarlierPanelMonth extends Error {}

export function panelSummary(reply: PanelReply, domain: string, month: string) {
  const { status, retryAt, summary, shares } = reply;
  if (retryAt || (status !== null && status !== 200)) throw Error('No successful Similarweb panel response');
  // The extension may display a domain-specific empty state without a data request.
  const text = summary.normalize('NFKC').trim().replace(/\s+/g, ' ');
  const empty =
    /^(?:Weekly usage: \d+\/\d+ )?(?:Sign up to get an extra \d+ per week )?([\p{L}\p{N}.-]+) (?:Similarweb platform )?Visits Over Time No data available(?: Get the full picture of your competitive landscape\. Get started with Similarweb Web Intelligence\. Try it now)?( \[sections\])?$/iu.exec(
      text,
    );
  const matchedEmpty = empty && publicDomain(empty[1]) === domain;
  if (
    status === 200 &&
    (!text || matchedEmpty) &&
    shares?.domain === domain &&
    validCollectionMonth(shares.month) &&
    shares.month < month &&
    (confirmedZero(reply, domain, shares.month) || (!shares.noEstimate && validPanelMetrics(shares.fallback)))
  )
    throw new EarlierPanelMonth('面板回應僅有舊月份。');
  if (matchedEmpty) {
    if (!empty[2] || confirmedZero(reply, domain, month)) return null;
    throw Error('Unconfirmed empty panel');
  }
  if (status !== 200) throw Error('No successful Similarweb panel response');
  const fallback = shares?.domain === domain && shares.month === month ? validPanelMetrics(shares.fallback) : undefined;
  if (!text && fallback) return { payload: fallback, source: 'response' };
  const panel = parsePanelFields(summary, domain);
  if (panel.month < month) throw new EarlierPanelMonth('面板月份為 ' + panel.month + '，請確認目標月份。');
  if (panel.month !== month) throw Error('面板月份為 ' + panel.month + '，請確認目標月份。');
  const shown = panel.payload;
  if (fallback && (!shown.visits || matchesVisits(panel.fields.visits!, shown.visits, fallback.visits))) {
    // Keep the displayed readings for comparison before choosing precision in panelObservation.
    const payload = { ...fallback, ...shown };
    if (Object.keys(payload).length > Object.keys(shown).length)
      return { payload, source: Object.keys(shown).length ? 'mixed' : 'response' };
  }
  if (!shown.visits) return null;
  return { payload: shown, source: 'display' };
}

export function panelObservation(
  reply: PanelReply & { fetchedAt?: string },
  domain: string,
  month: string,
  observed: Date,
  prior?: { payload: ContributorData; gaps: Record<string, string>; source: string },
) {
  const metrics = panelSummary(reply, domain, month);
  if (!metrics) return null;
  const { shares, fetchedAt } = reply;
  const matched = shares?.domain === domain && shares.month === month;
  const payload = { ...metrics.payload };
  const exact = validPanelMetrics(shares?.fallback);
  const display = reply.summary.trim() ? parsePanelFields(reply.summary, domain) : undefined;
  const evidence =
    exact && (!display?.payload.visits || matchesVisits(display.fields.visits!, display.payload.visits, exact.visits))
      ? recordFor(shares, domain, month, false)
      : undefined;
  if (evidence && exact) {
    evidence.display = display?.payload;
    const precision: Record<string, string> = {};
    for (const key of ['visits', 'bounceRate', 'pagesPerVisit', 'timeOnSite'] as const) {
      const shown = display?.payload[key],
        value = exact[key];
      const raw = key === 'bounceRate' ? display?.fields.bounce : display?.fields.pages;
      const tolerance = key === 'timeOnSite' ? 1 : (0.5 * 10 ** -(raw?.split('.')[1]?.length ?? 0)) / (key === 'bounceRate' ? 100 : 1);
      if (value !== undefined && (key === 'visits' || shown === undefined || Math.abs(shown - value) <= tolerance + Number.EPSILON)) {
        payload[key] = value;
        precision[key] = 'response';
      } else if (shown !== undefined) precision[key] = 'display';
    }
    if (prior) {
      const { visits, bounceRate, pagesPerVisit, timeOnSite } = prior.payload;
      if (!prior.source || prior.source === 'display') evidence.display = { visits, bounceRate, pagesPerVisit, timeOnSite };
      for (const key of ['visits', 'bounceRate', 'pagesPerVisit', 'timeOnSite'] as const) {
        const original = prior.payload[key];
        if (original === undefined) continue;
        // A legacy mixed record retained no per-field labels. Equal values could be from either source.
        if (prior.source === 'mixed' && original !== exact[key]) {
          evidence.display ??= {};
          evidence.display[key] = original;
        }
        if (payload[key] === undefined) {
          payload[key] = original;
          precision[key] = prior.source === 'response' ? 'response' : 'display';
        }
      }
    }
    evidence.precision = precision;
  }

  const observation = {
    sourceNode: PANEL_NODE,
    sourceVersion: evidence ? 'xvfb-response' : 'xvfb-' + PANEL_VERSION,
    domain,
    targetMonth: month,
    fetchedAt: fetchedAt ?? observed.toISOString(),
    responseStatus: 200,
  };
  const validate = (data: typeof payload) =>
    validateContributorPayload(createContributorPayload({ ...observation, payload: data }), PANEL_NODE, observed);
  let checked = validate(payload);
  if (matched && !shares.noEstimate) {
    // Validate the two independent groups separately. One bad share must not
    // discard the summary or the other group. Never spread the wire envelope.
    for (const key of ['countries', 'channels'] as const) {
      if (!checked.ok) continue;
      const supplied = shares[key];
      const previous = prior?.payload[key];
      const group =
        key === 'channels' ? { ...prior?.payload.channels, ...shares.channels } : shares.countries?.length ? supplied : previous;
      if (!group || (key === 'countries' && Array.isArray(group) && group.length > 5)) continue;
      const richer = validate({ ...payload, ...checked.payload.payload, [key]: group });
      if (richer.ok && richer.payload.fields.length > checked.payload.fields.length) checked = richer;
    }
  }
  if (!checked.ok) throw Error('Invalid Similarweb panel observation');
  const accepted = checked.payload.payload;
  const { missing } = coverageFields(accepted.visits ?? null, [accepted as Partial<TrafficProfile>]);
  const gaps: Record<string, string> = {};
  // Agents filter malformed shares before sending them. Absent keys alone
  // cannot distinguish a provider omission from a value rejected upstream.
  for (const key of missing) {
    if (prior?.gaps[key]) gaps[key] = prior.gaps[key];
    if (evidence?.gaps[key]) gaps[key] = evidence.gaps[key];
    if (key === 'countries') {
      if (matched && !shares.noEstimate && shares.countries?.length) gaps[key] = 'parse-error';
    } else if (key.startsWith('channels.')) {
      if (matched && !shares.noEstimate && shares.channels && Object.hasOwn(shares.channels, key.slice(9))) gaps[key] = 'parse-error';
    } else if (display && !gaps[key]) gaps[key] = 'unavailable';
  }
  if (evidence) {
    evidence.payloadHash = checked.payload.payloadHash;
    for (const key of checked.payload.fields) {
      delete evidence.gaps[key];
      evidence.precision![key] ??= 'response';
    }
    Object.assign(evidence.gaps, gaps);
  }
  const source = evidence ? (Object.values(evidence.precision!).some((p) => p !== 'response') ? 'mixed' : 'response') : metrics.source;
  return { observation: checked.payload, source, gaps, complete: !missing.length, evidence };
}

// A zero estimate cannot be published as traffic. Keep measured channel shares on the charged send only.
export function noEstimateChannels(reply: PanelReply, domain: string, month: string) {
  if (!confirmedZero(reply, domain, month)) return;
  const channels = Object.fromEntries(
    trafficChannels.flatMap((key) => {
      const v = reply.shares?.channels?.[key];
      return typeof v === 'number' && v >= 0 && v <= 1 ? [[key, v]] : [];
    }),
  );
  const sum = Object.values(channels).reduce((a, b) => a + b, 0);
  return sum > 0 && sum <= 1.001 ? channels : undefined;
}

export function zeroRecord(reply: PanelReply, domain: string, month: string) {
  if (!confirmedZero(reply, domain, month)) return;
  const evidence = recordFor(reply.shares, domain, month, true);
  if (evidence) {
    const countries = reply.shares?.countries;
    const valid =
      Array.isArray(countries) &&
      countries.length <= 5 &&
      countries.every((c) => typeof c?.code === 'string' && /^[A-Z]{2}$/.test(c.code) && Number.isFinite(c.share) && c.share >= 0) &&
      countries.reduce((s, c) => s + c.share, 0) <= 1.001;
    evidence.signals = {
      channels: noEstimateChannels(reply, domain, month),
      countries: valid ? countries.map(({ code, share }) => ({ code, share })) : undefined,
    };
  }
  return evidence;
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
  const issue = async (reason: string) => {
    await pool.query(
      "UPDATE sends SET response_meta=JSON_SET(response_meta,'$.panelIssue',?) WHERE id=? AND outcome IN ('pending','error')",
      [reason, sendId],
    );
  };
  let reply: Awaited<ReturnType<typeof read>>;
  try {
    reply = await read();
  } catch (error) {
    await issue('browser');
    throw error;
  }
  const { status, retryAt, summary } = reply;
  const retry = retryAt ? new Date(retryAt) : null;
  const usage = /Weekly usage:\s*(\d+)\s*\/\s*(\d+)/i.exec(summary);
  const limited = /limit reached|quota exceeded|weekly (?:usage )?limit/i.test(summary) && !/Monthly Visits/i.test(summary);
  const remaining = limited ? 0 : usage ? Math.max(0, Number(usage[2]) - Number(usage[1])) : null;
  // An ambiguous caption stays an error, but a confirmed empty response warrants the shared wait.
  const noEstimate = !limited && confirmedZero(reply, domain, month);
  await pool.query('UPDATE sends SET http_status=?,response_meta=JSON_MERGE_PATCH(response_meta,?) WHERE id=?', [
    status,
    JSON.stringify({
      panelIssue: null,
      panelRemaining: remaining,
      panelLimit: limited ? 1 : undefined,
      panelNoEstimate: noEstimate ? 1 : undefined,
      panelChannels: noEstimate ? noEstimateChannels(reply, domain, month) : undefined,
    }),
    sendId,
  ]);
  if (status === 401 || status === 403 || status === 429 || retry) {
    throw new TrafficFetchError(status === 401 || status === 403 ? status : 429, 'Similarweb panel refused', retry, status ?? 429);
  }
  // A local view limit isn't an upstream 429 and must not freeze other collectors.
  if (limited || (remaining === 0 && !/Monthly Visits|Visits Over Time\s+No data available/i.test(summary)))
    throw Error('Panel weekly limit');
  const observed = now();
  let result: ReturnType<typeof panelObservation> = null;
  let parseFailure: unknown;
  const zero = noEstimate ? zeroRecord(reply, domain, month) : undefined;
  try {
    result = panelObservation(reply, domain, month, observed);
  } catch (error) {
    await issue(error instanceof EarlierPanelMonth ? 'old-month' : status === null ? 'browser' : status === 200 ? 'parse' : 'http');
    if (!zero) throw error;
    parseFailure = error;
  }
  const evidence = result?.evidence ?? zero;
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
    await savePanelMonths(conn, domain, reply.fetchedAt ?? observed.toISOString(), observed, evidence, result?.observation);
    if (parseFailure) {
      await conn.query('UPDATE sends SET response_meta=JSON_MERGE_PATCH(response_meta,?) WHERE id=?', [
        JSON.stringify({ panelEvidence: evidence }),
        sendId,
      ]);
      await conn.commit();
      throw parseFailure;
    }
    if (send.recovery_probe) {
      const newer = await rows(conn, 'SELECT id FROM sends WHERE node_id=? AND id>? LIMIT 1', [config.collectorNode, sendId]);
      const state = await rows(
        conn,
        'SELECT node_id FROM collector_backoff WHERE node_id=? AND updated_at<=? AND (last_refused_at IS NULL OR last_refused_at<=?) FOR UPDATE',
        [config.collectorNode, send.at, send.at],
      );
      if (!newer.length && state.length) await finishRecovery(conn as unknown as Pool, config, send.at, !!result);
    }
    await conn.query('UPDATE sends SET outcome=?, response_meta=JSON_MERGE_PATCH(response_meta,?) WHERE id=?', [
      result ? 'ok' : 'no-data',
      JSON.stringify(
        result
          ? {
              panelEvidence: evidence,
              targetMonthSaved: true,
              targetMonthComplete: result.complete,
              panelGaps: result.gaps,
              panelSummarySource: result.source,
              panelFields: result.observation.fields.length,
              latestMonth: month,
              latestProfileMonth: month,
            }
          : { reason: 'no-data', targetMonthSaved: false, panelEvidence: evidence },
      ),
      sendId,
    ]);
    await conn.query('DELETE FROM collector_claims WHERE send_id=?', [sendId]);
    await conn.commit();
    return result ? 'saved' : noEstimate ? 'no-estimate' : 'no-data';
  } catch (e) {
    if (e !== parseFailure) await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}
