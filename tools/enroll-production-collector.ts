import '../src/env.ts';
import { enrollProductionCollector } from '../src/collector-rate-enrollment.ts';
import { createPool } from '../src/db.ts';
import { runConfig } from '../src/scheduler.ts';

const args = process.argv.slice(2);
const value = (name: string) => args.find((a) => a.startsWith(name + '='))?.slice(name.length + 1);
const node = value('--node'),
  expectedLastSendId = Number(value('--expected-last-send'));
const existingNodes = args.filter((a) => a.startsWith('--existing-node=')).map((a) => a.slice('--existing-node='.length));
if (!node || !Number.isSafeInteger(expectedLastSendId) || !existingNodes.length)
  throw Error('Use --node=new-node --existing-node=local [--existing-node=...] --expected-last-send=id [--apply]');
const pool = createPool();
try {
  console.log(
    JSON.stringify(
      await enrollProductionCollector(pool, runConfig(), { node, existingNodes, expectedLastSendId, apply: args.includes('--apply') }),
      null,
      2,
    ),
  );
} finally {
  await pool.end();
}
