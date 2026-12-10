import '../src/env.ts';
import { createPool } from '../src/db.ts';
import { backfillDnsMail } from '../src/tech-scan.ts';

const pool = createPool();
try {
  console.log(await backfillDnsMail(pool));
} finally {
  await pool.end();
}
