import '../src/env.ts';
import { reviewIndependentPacing } from '../src/collector-pacing-review.ts';
import { createPool } from '../src/db.ts';
import { runConfig } from '../src/scheduler.ts';

const args = process.argv.slice(2),
  id = Number(args.find((a) => a.startsWith('--expected-last-send='))?.split('=')[1]),
  hold = args.find((a) => a.startsWith('--expected-hold='))?.slice('--expected-hold='.length);
if (!Number.isSafeInteger(id) || !hold) throw Error('Use --expected-last-send=id --expected-hold=ISO [--apply]');
const pool = createPool();
try {
  console.log(
    JSON.stringify(
      await reviewIndependentPacing(pool, runConfig(), { expectedLastSendId: id, expectedHoldAt: hold, apply: args.includes('--apply') }),
      null,
      2,
    ),
  );
} finally {
  await pool.end();
}
