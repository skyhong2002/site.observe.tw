import { readFile } from 'node:fs/promises';
import { createContributorPayload, PANEL_VERSION } from '../src/contributor-payload.ts';
import { parseExtensionPanel } from '../src/extension-panel.js';

const [domain, month, fetchedAt, option, ...extra] = process.argv.slice(2);
if (!domain || !month || !fetchedAt || (option && option !== '--submit') || extra.length)
  throw Error('Provide domain YYYYMM observation-time-ISO [--submit] and paste the English panel via stdin.');
const chunks: Buffer[] = [];
let bytes = 0;
for await (const chunk of process.stdin) {
  bytes += chunk.length;
  if (bytes > 32768) throw Error('Panel exceeds 32 KiB');
  chunks.push(chunk);
}
const panel = parseExtensionPanel(Buffer.concat(chunks).toString('utf8'), domain, month);
if (!/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(fetchedAt) || !Number.isFinite(Date.parse(fetchedAt)))
  throw Error('Provide an observation timestamp including time zone.');
if (new Date(fetchedAt.slice(0, 10) + 'T00:00:00Z').toISOString().slice(0, 10) !== fetchedAt.slice(0, 10))
  throw Error('Invalid calendar date.');
const submit = option === '--submit';
const token =
  submit && process.env.SITE_CONTRIBUTOR_TOKEN_FILE ? (await readFile(process.env.SITE_CONTRIBUTOR_TOKEN_FILE, 'utf8')).trim() : '';
const sourceNode = submit ? /^cn1:([a-z0-9._-]+):[A-Za-z0-9_-]{43}$/.exec(token)?.[1] : 'preview';
if (!sourceNode) throw Error('Missing node key in the contributor container.');
const record = createContributorPayload({
  domain: panel.domain,
  targetMonth: month,
  fetchedAt: new Date(fetchedAt).toISOString(),
  sourceNode,
  sourceVersion: PANEL_VERSION,
  responseStatus: 0,
  payload: panel.payload,
});
const observed = Date.parse(record.fetchedAt);
if (
  observed < Date.UTC(Number(month.slice(0, 4)), Number(month.slice(4)), 1) ||
  observed > Date.now() + 60000 ||
  month >= new Date().toISOString().slice(0, 7).replace('-', '')
)
  throw Error('Observation must be after the end of the month and not in the future.');
console.log(
  JSON.stringify({ domain: record.domain, month, fetchedAt: record.fetchedAt, sourceNode, display: panel.fields, estimate: panel.payload }),
);
if (submit) {
  const base = new URL(process.env.CONTRIBUTOR_URL ?? '');
  if (base.origin !== 'https://site.observe.tw' || base.username || base.password) throw Error('Expected site.observe.tw');
  const response = await fetch(new URL('/api/v1/contributors/upload', base), {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify(record),
  });
  if (response.status !== 201) throw Error('Upload rejected, HTTP ' + response.status);
  const result = (await response.json()) as { accepted: number; results?: { ok: boolean; duplicate: boolean }[] };
  if (result.accepted !== 1 || !result.results?.[0]?.ok) throw Error('Missing upload acknowledgement');
  console.log(result.results[0].duplicate ? 'Already recorded' : 'Recorded as a manual panel observation');
}
