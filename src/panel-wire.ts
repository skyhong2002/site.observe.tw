import type { FetchReply } from '../tools/contributor-fetch.ts';
import type { TrafficProfile } from './similarweb.ts';

// Protocol 2 has no transport field. A tagged job is deliberately not a valid
// hostname, so an older direct agent rejects it before asking for a permit.
export const PANEL_MARKER_ERROR = 'Unable to persist panel profile selection';
export const PANEL_JOB = 'xvfb:';
// 5 hourly reservations for 7 days, up to 15 per independently authorized profile.
export const PROFILE_IDS = Array.from({ length: 56 }, (_, i) => String(i + 1).padStart(2, '0'));
export function panelTag(profile?: string) {
  if (profile === undefined) return PANEL_JOB;
  if (!PROFILE_IDS.includes(profile)) throw Error('Invalid panel profile');
  return 'xv' + profile + ':';
}
export function parsePanelJob(job: string) {
  const tag = job.slice(0, PANEL_JOB.length);
  const profile = tag === PANEL_JOB ? undefined : tag.slice(2, 4);
  if (profile !== undefined && (!PROFILE_IDS.includes(profile) || tag !== panelTag(profile))) return null;
  return { profile, domain: job.slice(PANEL_JOB.length) };
}
export const PANEL_VERSION = '6.12.27';
export const PANEL_AGENT = 'xvfb-' + PANEL_VERSION + '+';
export const PROFILE_AGENT = PANEL_AGENT + 'profiles.';
interface PanelMetrics {
  visits: number;
  bounceRate?: number;
  pagesPerVisit?: number;
  timeOnSite?: number;
}

export interface PanelReply {
  status: number | null;
  retryAt: string | null;
  summary: string;
  shares?: Pick<TrafficProfile, 'month' | 'countries' | 'channels'> & {
    domain: string;
    fallback?: PanelMetrics;
    evidence?: import('./panel-evidence.ts').PanelEvidence;
    noEstimate?: true;
  };
}

// Validate again after IPC and copy only the four summary fields.
export function validPanelMetrics(metrics?: PanelMetrics): PanelMetrics | undefined {
  if (!metrics) return;
  const { visits, bounceRate, pagesPerVisit, timeOnSite } = metrics;
  if (
    !Number.isSafeInteger(visits) ||
    visits < 1 ||
    visits > 1e12 ||
    (bounceRate !== undefined && !(Number.isFinite(bounceRate) && bounceRate >= 0 && bounceRate <= 1)) ||
    (pagesPerVisit !== undefined && !(Number.isFinite(pagesPerVisit) && pagesPerVisit > 0 && pagesPerVisit <= Number.MAX_SAFE_INTEGER)) ||
    (timeOnSite !== undefined && !(Number.isFinite(timeOnSite) && timeOnSite >= 0 && timeOnSite <= 359999))
  )
    return;
  return {
    visits,
    ...(bounceRate !== undefined && { bounceRate }),
    ...(pagesPerVisit !== undefined && { pagesPerVisit }),
    ...(timeOnSite !== undefined && { timeOnSite }),
  };
}

// Protocol 2 accepts an HTTP envelope. Keep visible text distinct from a raw
// provider JSON response, including on an older web server. 204 means no data.
const prefix = 'Similarweb panel ' + PANEL_VERSION + '\n';
const detailed = 'Similarweb panel ' + PANEL_VERSION + ' shares\n';
export function encodePanel(panel: PanelReply) {
  const headers: Record<string, string> = { 'content-type': 'text/plain' };
  if (panel.retryAt) headers['retry-after'] = panel.retryAt;
  if (panel.status === null) headers['x-panel-no-response'] = '1';
  let body =
    panel.shares && panel.status === 200 && !panel.retryAt
      ? detailed + JSON.stringify({ summary: panel.summary, shares: panel.shares })
      : prefix + panel.summary;
  if (body.length > 32768 && panel.shares?.evidence) {
    body = detailed + JSON.stringify({ summary: panel.summary, shares: { ...panel.shares, evidence: undefined } });
  }
  return { status: panel.status ?? 204, headers, body };
}

export function decodePanel(reply: FetchReply, version: string): PanelReply {
  if (!version.startsWith(PANEL_AGENT)) throw Error('Unexpected contributor panel');
  const retryAt = reply.headers['retry-after'] ?? null;
  if (retryAt && !Number.isFinite(Date.parse(retryAt))) throw Error('Invalid panel retry time');
  if (reply.body.startsWith(detailed) && reply.body.length <= 32768) {
    const { summary, shares } = JSON.parse(reply.body.slice(detailed.length));
    if (typeof summary !== 'string' || summary.length > 4096) throw Error('Unexpected contributor panel');
    return { status: reply.status, retryAt, summary, shares };
  }
  if (!reply.body.startsWith(prefix) || reply.body.length > prefix.length + 4096) throw Error('Unexpected contributor panel');
  return {
    status: reply.status === 204 && reply.headers['x-panel-no-response'] === '1' ? null : reply.status,
    retryAt,
    summary: reply.body.slice(prefix.length),
  };
}
