import './env.ts';
import { buildApp } from './app.ts';
import { createPool } from './db.ts';
import { refreshMissingIcons } from './icon-catalog.ts';
import { iconStore } from './icons.ts';

const pool = createPool();
const icons = iconStore();
const app = buildApp(pool, { icons });
const interval = 5 * 60_000;
let stopping = false;
let iconTimer: NodeJS.Timeout;
const warmIcons = async () => {
  try {
    const result = await refreshMissingIcons(pool, icons, 60);
    if (result.tried) app.log.info(result, 'filled missing site icons');
  } catch (error) {
    app.log.warn({ err: error }, 'could not fill missing site icons');
  } finally {
    if (!stopping) iconTimer = setTimeout(warmIcons, interval).unref();
  }
};
const close = async () => {
  stopping = true;
  clearTimeout(iconTimer);
  await app.close();
  await pool.end();
  process.exit(0);
};
process.once('SIGTERM', close);
process.once('SIGINT', close);
await app.listen({ host: process.env.SITE_HOST || '127.0.0.1', port: Number(process.env.SITE_PORT || 18150) });
iconTimer = setTimeout(warmIcons, 5000).unref();
