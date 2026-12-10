import '../src/env.ts';
import { reduceRateAfter429 } from '../src/collector-rate-reduction.ts';
import { createPool } from '../src/db.ts';
import { runConfig } from '../src/scheduler.ts';

const args = process.argv.slice(2);
const entries = args.filter((a) => a.startsWith('--refusal=')).map((a) => a.slice('--refusal='.length).split(':'));
const expectedLastSendId = Number(args.find((a) => a.startsWith('--expected-last-send='))?.split('=')[1]);
if (
  !entries.length ||
  !Number.isSafeInteger(expectedLastSendId) ||
  entries.some(([node, id]) => !node || !Number.isSafeInteger(Number(id)))
)
  throw Error('Usage: --refusal=node:sendId [--refusal=node:sendId] --expected-last-send=id [--apply]');
const pool = createPool();
try {
  console.log(
    JSON.stringify(
      await reduceRateAfter429(pool, runConfig(), {
        refusals: entries.map(([node, id]) => ({ node, sendId: Number(id) })),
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
