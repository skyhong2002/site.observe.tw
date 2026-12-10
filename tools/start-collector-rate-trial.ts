import '../src/env.ts';
import { startCollectorRateTrial } from '../src/collector-rate-start.ts';
import { createPool } from '../src/db.ts';
import { runConfig } from '../src/scheduler.ts';

const args = process.argv.slice(2);
const value = (name: string) => args.find((a) => a.startsWith(name + '='))?.slice(name.length + 1);
const trialId = value('--trial'),
  previousTrialId = value('--previous-trial'),
  expectedLastSendId = Number(value('--expected-last-send'));
const nodes = args.filter((a) => a.startsWith('--node=')).map((a) => a.slice(7));
if (!trialId || !previousTrialId || !Number.isSafeInteger(expectedLastSendId) || !nodes.length)
  throw Error('Use --trial=new-id --previous-trial=old-id --expected-last-send=id --node=node [--node=node] [--apply]');
const pool = createPool();
try {
  console.log(
    JSON.stringify(
      await startCollectorRateTrial(pool, runConfig(), {
        trialId,
        previousTrialId,
        expectedLastSendId,
        nodes,
        apply: args.includes('--apply'),
      }),
      null,
      2,
    ),
  );
} finally {
  await pool.end();
}
