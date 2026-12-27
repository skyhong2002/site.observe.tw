import type { CollectionReport } from './collection-report.ts';
import { chipRow, html } from './pages.ts';

export const splitTags = (value: unknown) => [
  ...new Set(
    (typeof value === 'string' ? value : '')
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean),
  ),
];

export function collectionTags(
  topics: Map<string, number>,
  wanted: string[],
  excluded: string[],
  href: (changes: Record<string, string>) => string,
) {
  return chipRow(
    '網站標籤',
    { href: html(href({ topic: '', exclude: '' })), text: '全部標籤', on: !wanted.length && !excluded.length },
    [...topics]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tag, count]) => {
        const on = wanted.includes(tag);
        const out = excluded.includes(tag);
        return {
          href: html(
            href({
              topic: (on ? wanted.filter((t) => t !== tag) : out ? wanted : [...wanted, tag]).join(','),
              exclude: (on ? [...excluded, tag] : excluded.filter((t) => t !== tag)).join(','),
            }),
          ),
          text: html(tag),
          count,
          on,
          excluded: out,
        };
      }),
    15,
    '按一下選取標籤（可多選，需同時符合），再按一下排除，第三下取消',
  );
}
export const comparisonNeeds = [
  ['search', '本月缺搜尋'],
  ['ai', '本月缺 AI'],
  ['previousOnly', '只有比較月有造訪量'],
  ['currentOnly', '只有本月有造訪量'],
  ['unpaired', '兩期無法完整比較'],
  ['paired', '兩期報表 4 欄皆齊'],
];
export function matchesComparison(entry: CollectionReport['entries'][number], needs: string) {
  switch (needs) {
    case 'search':
      return entry.searchVisits === null;
    case 'ai':
      return entry.aiVisits === null;
    case 'previousOnly':
      return entry.prevVisits !== null && entry.visits === null;
    case 'currentOnly':
      return entry.prevVisits === null && entry.visits !== null;
    case 'paired':
      return !entry.missing.length && !entry.previousMissing.length;
    case 'unpaired':
      return !!entry.missing.length || !!entry.previousMissing.length;
    default:
      return false;
  }
}
