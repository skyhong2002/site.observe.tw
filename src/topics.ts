import type { History } from './history.ts';
import type { ManagedSite } from './metadata.ts';

type Totals = {
  months: number;
  visits: number;
  searchVisits: number;
  searchBase: number;
  aiVisits: number;
  aiBase: number;
};
const empty = (): Totals => ({ months: 0, visits: 0, searchVisits: 0, searchBase: 0, aiVisits: 0, aiBase: 0 });
const metrics = (t: Totals) => ({
  visits: t.months ? t.visits : null,
  searchShare: t.searchBase > 0 ? t.searchVisits / t.searchBase : null,
  aiShare: t.aiBase > 0 ? t.aiVisits / t.aiBase : null,
});

/** Current tag membership, with each domain's known monthly traffic summed once. */
export function aggregateTopics(history: Pick<History, 'sites'>, inventory: Pick<ManagedSite, 'domain' | 'name' | 'topics'>[]) {
  const months = new Set<string>();
  const topics = new Map<string, { sites: number; sitesWithData: number; totals: Totals }>();
  const sites = [...new Map(inventory.map((s) => [s.domain, s])).values()].map((site) => {
    const totals = empty();
    for (const [month, [visits, search, ai]] of Object.entries(history.sites[site.domain]?.m ?? {})) {
      if (visits === null) continue;
      months.add(month);
      totals.months++;
      totals.visits += visits;
      if (search !== null) {
        totals.searchVisits += search;
        totals.searchBase += visits;
      }
      if (ai !== null) {
        totals.aiVisits += ai;
        totals.aiBase += visits;
      }
    }
    const labels = [...new Set(site.topics)];
    for (const tag of labels) {
      const entry = topics.get(tag) ?? { sites: 0, sitesWithData: 0, totals: empty() };
      entry.sites++;
      if (totals.months) entry.sitesWithData++;
      for (const key of Object.keys(totals) as (keyof Totals)[]) entry.totals[key] += totals[key];
      topics.set(tag, entry);
    }
    return { domain: site.domain, name: site.name, topics: labels, months: totals.months, ...metrics(totals) };
  });
  return {
    months: [...months].sort(),
    topics: [...topics]
      .map(([topic, t]) => ({ topic, sites: t.sites, sitesWithData: t.sitesWithData, ...metrics(t.totals) }))
      .sort((a, b) => (b.visits ?? -1) - (a.visits ?? -1) || b.sites - a.sites || a.topic.localeCompare(b.topic)),
    sites: sites.sort((a, b) => (b.visits ?? -1) - (a.visits ?? -1) || a.domain.localeCompare(b.domain)),
  };
}

export type TopicOverview = ReturnType<typeof aggregateTopics>;

type Monthly = History['sites'][string]['m'][string];

// Tag totals include every current member, even when the website list is truncated.
export function topicTraffic(history: Pick<History, 'sites'>, overview: TopicOverview, topic: string, to?: string, from?: string) {
  const members = overview.sites.filter((s) => s.topics.includes(topic)).map((s) => history.sites[s.domain]?.m ?? {});
  const months = overview.months.filter((month) => members.some((m) => m[month]?.[0] != null));
  if (!months.length) return;
  const index = to && months.includes(to) ? months.indexOf(to) : months.length - 1;
  const month = months[index];
  const prior = from && months.includes(from) ? from : months[Math.max(0, index - 1)];
  const comparing = month !== prior;

  const measures = [
    ['台灣搜尋', 1, true],
    ['台灣 AI', 2, true],
    ['台灣造訪', 0, true],
    ['全站造訪', 0, false],
  ] as const;
  const rows = measures.map(([label, column, taiwan]) => {
    const amount = (m?: Monthly) => {
      if (m?.[0] == null || m[column] == null) return null;
      const share = taiwan ? (m[5] ?? m[3]) : 1;
      return share == null ? null : { value: m[column] * share, base: m[0] * share };
    };
    // Each channel uses its own matched cohort for both volumes and denominators.
    let count = 0,
      now = 0,
      before = 0,
      base = 0,
      priorBase = 0;
    for (const m of members) {
      const a = amount(m[month]),
        b = amount(m[prior]);
      if (!a || !b) continue;
      count++;
      now += a.value;
      before += b.value;
      base += a.base;
      priorBase += b.base;
    }
    const points = months.map((month) => {
      let value: number | null = null;
      let sites = 0;
      for (const m of members) {
        const observation = amount(m[month]);
        if (!observation) continue;
        sites++;
        value = (value ?? 0) + observation.value;
      }
      return { month, value, sites };
    });
    return {
      label,
      points,
      count,
      visits: count ? now : null,
      prevVisits: comparing && count ? before : null,
      growth: comparing && before > 0 ? now / before - 1 : null,
      share: column && base > 0 ? now / base : null,
      priorShare: comparing && column && priorBase > 0 ? before / priorBase : null,
    };
  });
  return { topic, months, month, prior, comparing, rows, total: members.length };
}
export type TopicTraffic = NonNullable<ReturnType<typeof topicTraffic>>;
