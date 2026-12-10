import '../src/env.ts';
import { continueCollectorDispatch } from '../src/collector-continuation.ts';
import { createPool } from '../src/db.ts';

const args = process.argv.slice(2);
const expectedExpiresAt = args.find((a) => a.startsWith('--expected-expiry='))?.slice('--expected-expiry='.length);
if (!expectedExpiresAt || !Number.isFinite(Date.parse(expectedExpiresAt))) throw Error('Use --expected-expiry=original-ISO [--apply]');
const pool = createPool();
try {
  console.log(JSON.stringify(await continueCollectorDispatch(pool, { expectedExpiresAt, apply: args.includes('--apply') }), null, 2));
} finally {
  await pool.end();
}
