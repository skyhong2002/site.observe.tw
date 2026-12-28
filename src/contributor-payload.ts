import { createHash } from 'node:crypto';
import type { TrafficChannel } from './similarweb.ts';
export const CONTRIBUTOR_SCHEMA = 1;
// A manually copied panel has no observed HTTP status. Keep it out of 2xx evidence.
export const PANEL_VERSION = 'manual-panel-v1';
export const isPanel = (r: Pick<ContributorPayload, 'sourceVersion' | 'responseStatus'>) =>
  r.sourceVersion === PANEL_VERSION && r.responseStatus === 0;
export interface ContributorData {
  /** Absolute visits, not millions. Unknown profile fields are omitted. */
  visits?: number;
  channels?: Partial<Record<TrafficChannel, number>>;
  countries?: Array<{ code: string; share: number }>;
  bounceRate?: number;
  pagesPerVisit?: number;
  timeOnSite?: number;
}
export interface ContributorPayload {
  domain: string;
  targetMonth: string;
  fetchedAt: string;
  sourceNode: string;
  sourceVersion: string;
  schemaVersion: number;
  responseStatus: number;
  fields: string[];
  payloadHash: string;
  payload: ContributorData;
}
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, item]) => [key, canonical(item)]),
        )
      : value;
export const contributorHash = (payload: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(payload)))
    .digest('hex');
export const contributorFields = (p: ContributorData) =>
  Object.entries(p)
    .flatMap(([key, value]) =>
      key === 'channels'
        ? Object.keys(value ?? {}).map((c) => `channels.${c}`)
        : value === undefined || (key === 'countries' && Array.isArray(value) && !value.length)
          ? []
          : [key],
    )
    .sort();
export const observationHash = (payload: unknown, panel: boolean) => contributorHash(panel ? { source: PANEL_VERSION, payload } : payload);

export function createContributorPayload(
  input: Omit<ContributorPayload, 'payloadHash' | 'schemaVersion' | 'fields'> & { fields?: string[] },
): ContributorPayload {
  return {
    ...input,
    schemaVersion: CONTRIBUTOR_SCHEMA,
    fields: contributorFields(input.payload),
    payloadHash: observationHash(input.payload, isPanel(input)),
  };
}
