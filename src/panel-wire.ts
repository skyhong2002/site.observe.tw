import type { FetchReply } from '../tools/contributor-fetch.ts';

// Protocol 2 has no transport field. A tagged job is deliberately not a valid
// hostname, so an older direct agent rejects it before asking for a permit.
export const PANEL_MARKER_ERROR = 'Unable to persist panel profile selection';
export const PANEL_JOB = 'xvfb:';
export const PANEL_VERSION = '6.12.27';
export const PANEL_AGENT = 'xvfb-' + PANEL_VERSION + '+';
export interface PanelReply {
  status: number | null;
  retryAt: string | null;
  summary: string;
}

// Protocol 2 accepts an HTTP envelope. Keep visible text distinct from a raw
// provider JSON response, including on an older web server. 204 means no data.
const prefix = 'Similarweb panel ' + PANEL_VERSION + '\n';
export function encodePanel(panel: PanelReply) {
  const headers: Record<string, string> = { 'content-type': 'text/plain' };
  if (panel.retryAt) headers['retry-after'] = panel.retryAt;
  if (panel.status === null) headers['x-panel-no-response'] = '1';
  return { status: panel.status ?? 204, headers, body: prefix + panel.summary };
}

export function decodePanel(reply: FetchReply, version: string): PanelReply {
  if (!version.startsWith(PANEL_AGENT) || !reply.body.startsWith(prefix) || reply.body.length > prefix.length + 4096)
    throw Error('Unexpected contributor panel');
  const retryAt = reply.headers['retry-after'] ?? null;
  if (retryAt && !Number.isFinite(Date.parse(retryAt))) throw Error('Invalid panel retry time');
  return {
    status: reply.status === 204 && reply.headers['x-panel-no-response'] === '1' ? null : reply.status,
    retryAt,
    summary: reply.body.slice(prefix.length),
  };
}
