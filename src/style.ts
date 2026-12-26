import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// The one stylesheet every page links (report.html and pages.ts). The link
// carries a content hash, so a changed file is fetched fresh and the old one
// can be cached for long.
/** style.css holds the shared interface and public reports; manage.css the status, collection, watch, tech and editor pages. */
export const STYLE = ['./style.css', './manage.css'].map((file) => readFileSync(new URL(file, import.meta.url), 'utf8')).join('\n');
export const STYLE_HREF = `/style.css?v=${createHash('sha256').update(STYLE).digest('hex').slice(0, 10)}`;

export const TABLES_SCRIPT = readFileSync(new URL('./tables.js', import.meta.url), 'utf8');
export const TABLES_HREF = `/tables.js?v=${createHash('sha256').update(TABLES_SCRIPT).digest('hex').slice(0, 10)}`;
