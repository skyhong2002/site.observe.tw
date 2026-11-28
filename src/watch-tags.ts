import { loadCrowd } from './crowd.ts';
import { type Pool, rows } from './db.ts';
import { loadMetadata, type ManagedSite } from './metadata.ts';

const categories = new Map<string, string[]>([
  ['adult', ['成人']],
  ['arts_and_entertainment', ['娛樂']],
  ['arts_and_entertainment/animation_and_comics', ['動漫', '娛樂']],
  ['arts_and_entertainment/books_and_literature', ['閱讀']],
  ['arts_and_entertainment/music', ['音樂']],
  ['arts_and_entertainment/tv_movies_and_streaming', ['OTT', '娛樂']],
  ['arts_and_entertainment/visual_arts_and_design', ['藝術', '設計']],
  ['business_and_consumer_services/real_estate', ['房產']],
  ['community_and_society/faith_and_beliefs', ['宗教']],
  ['computers_electronics_and_technology', ['科技']],
  ['computers_electronics_and_technology/computer_hardware', ['3C', '科技']],
  ['computers_electronics_and_technology/consumer_electronics', ['3C', '科技']],
  ['computers_electronics_and_technology/graphics_multimedia_and_web', ['設計', '科技']],
  ['computers_electronics_and_technology/programming_and_developer_s', ['程式開發', '科技']],
  ['computers_electronics_and_technology/search_engines', ['搜尋', '工具']],
  ['computers_electronics_and_technology/social_networks_and_online_', ['社群']],
  ['computers_electronics_and_technology/telecommunications', ['交通電信', '科技']],
  ['e-commerce_and_shopping', ['電商']],
  ['e-commerce_and_shopping/marketplace', ['電商', '通路']],
  ['e-commerce_and_shopping/tickets', ['課程票卷', '電商']],
  ['finance', ['財經']],
  ['finance/banking_credit_and_lending', ['金融', '財經']],
  ['finance/financial_planning_and_management', ['金融', '財經']],
  ['food_and_drink', ['美食']],
  ['games', ['遊戲']],
  ['health', ['健康']],
  ['hobbies_and_leisure/photography', ['攝影']],
  ['home_and_garden', ['居家']],
  ['jobs_and_career', ['工作']],
  ['law_and_government/legal', ['法律']],
  ['lifestyle', ['生活']],
  ['lifestyle/fashion_and_apparel', ['時尚']],
  ['law_and_government/government', ['公家']],
  ['news_and_media', ['新聞', '媒體']],
  ['pets_and_animals', ['寵物']],
  ['science_and_education/education', ['教育']],
  ['science_and_education/science', ['科學']],
  ['sports', ['運動']],
  ['travel_and_tourism', ['旅遊']],
  ['travel_and_tourism/air_travel', ['旅遊', '交通']],
  ['travel_and_tourism/ground_transportation', ['旅遊', '交通']],
  ['vehicles', ['汽機車']],
]);

export function inferWatchTags(domain: string, category?: string | null, description?: string | null): string[] {
  const key = category?.trim().toLowerCase().slice(0, 64) ?? '';
  const classified = categories.get(key) ?? categories.get(key.split('/')[0] ?? '') ?? [];
  const government = domain.endsWith('.gov.tw');
  const blurb = description ?? '';
  let refined = classified;
  if (key.startsWith('law_and_government') && /法律網|法規資料庫/.test(blurb)) refined = ['法律'];
  if (government && key.startsWith('computers_electronics_and_technology')) refined = [];
  const tags = [...new Set([...refined, ...(government ? ['公家'] : []), ...(domain.endsWith('.edu.tw') ? ['教育'] : [])])];
  return tags.length ? tags : ['其他'];
}

export async function watchTagSuggestions(pool: Pick<Pool, 'query'>, domains: string[], sites: ReadonlyMap<string, ManagedSite>) {
  if (!domains.length) return new Map<string, string[]>();
  const [edges, fetched, meta, crowd] = await Promise.all([
    rows<{ domain: string; category: string | null; description: string | null }>(
      pool,
      `SELECT similar AS domain, category, MAX(description) AS description
       FROM similarsites_edges WHERE similar IN (?) GROUP BY similar, category
       ORDER BY similar, category IS NULL, COUNT(*) DESC, MAX(grade) DESC, category`,
      [domains],
    ),
    rows<{ domain: string; category: string | null }>(
      pool,
      "SELECT domain, NULLIF(JSON_UNQUOTE(JSON_EXTRACT(result, '$.category')), 'null') AS category FROM fetch_state WHERE domain IN (?) AND result IS NOT NULL",
      [domains],
    ),
    loadMetadata(pool, domains),
    loadCrowd(pool, domains),
  ]);
  const evidence = new Map<string, (typeof edges)[number]>();
  const fetchedCategories = new Map(fetched.map(({ domain, category }) => [domain, category]));
  for (const edge of edges) if (!evidence.has(edge.domain)) evidence.set(edge.domain, edge);
  return new Map(
    domains.map((domain) => {
      const site = sites.get(domain);
      if (site && (meta.get(domain)?.topics != null || site.baseTopics.length || site.topics.length)) return [domain, site.topics];
      const edge = evidence.get(domain);
      const hidden = new Set(
        crowd
          .get(domain)
          ?.filter((tag) => tag.admin === 'hide')
          .map((tag) => tag.tag),
      );
      return [
        domain,
        inferWatchTags(domain, fetchedCategories.get(domain) ?? edge?.category, edge?.description).filter((tag) => !hidden.has(tag)),
      ];
    }),
  );
}
