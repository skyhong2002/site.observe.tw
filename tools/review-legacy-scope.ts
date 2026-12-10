import '../src/env.ts';
import { reviewLegacyScope } from '../src/collector-scope-review.ts';
import { createPool } from '../src/db.ts';
import { runConfig } from '../src/scheduler.ts';

const args = process.argv.slice(2);
const value = (key: string) => args[args.indexOf(key) + 1];
const retiredNode = value('--retired-node');
const expectedLastRefusalId = Number(value('--expected-last-refusal'));
const expectedLastSendId = Number(value('--expected-last-send'));
if (
  !args.includes('--retired-node') ||
  !retiredNode ||
  !Number.isSafeInteger(expectedLastRefusalId) ||
  !Number.isSafeInteger(expectedLastSendId)
)
  throw Error('Usage: --retired-node <id> --expected-last-refusal <id> --expected-last-send <id> [--apply]');
const pool = createPool();
try {
  console.log(
    JSON.stringify(
      await reviewLegacyScope(pool, runConfig(), {
        retiredNode,
        expectedLastRefusalId,
        expectedLastSendId,
        apply: args.includes('--apply'),
      }),
      null,
      2,
    ),
  );
} finally {
  await pool.end();
}
