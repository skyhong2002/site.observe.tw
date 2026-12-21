// Parse only the English, all-device summary. Never infer a month from chart ticks.
const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const normalizeDomain = (name) => name.toLowerCase().replace(/^www\./, '');
export function parseExtensionPanel(text, expectedDomain, expectedMonth) {
  const panel = parseDisplayedPanel(text, expectedDomain);
  if (panel.month !== expectedMonth) throw Error('面板月份為 ' + panel.month + '，請確認目標月份。');
  return panel;
}

// The isolated browser sees the displayed month. Only the Worker knows the scheduled target.
export function parseDisplayedPanel(text, expectedDomain) {
  if (typeof text !== 'string' || text.length > 32768) throw Error('請只貼上單一網域的流量概況。');
  const input = text.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if ((input.match(/\bVisits Over Time\b/gi) || []).length !== 1 || (input.match(/\bMonthly Visits\b/gi) || []).length !== 1)
    throw Error('請貼上單一面板，包含網域、Visits Over Time 和 Monthly Visits。');
  const header = /(?:^| )([a-z0-9.-]+\.[a-z]{2,}) (?:Similarweb platform )?Visits Over Time All Traffic ([a-z]{3}) (20\d{2}) /i.exec(input);
  const index = header ? months.findIndex((m) => m.toLowerCase() === header[2].toLowerCase()) : -1;
  if (!header || index < 0) throw Error('找不到網域、All Traffic 或月份。請複製英文版流量概況。');
  const domain = normalizeDomain(header[1]);
  const month = header[3] + String(index + 1).padStart(2, '0');
  if (
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) ||
    domain.length > 253 ||
    domain !== normalizeDomain(expectedDomain)
  )
    throw Error('面板網域與目標網站不符，請確認轉址後的網域。');
  const summary = input
    .slice(header.index + header[0].length)
    .split(/Go to traffic and engagement|Top Keywords|Geography|Traffic Sources/i)[0];
  const values =
    /(?:^| )Bounce Rate (\d+(?:\.\d+)?)% Pages per Visit (\d+(?:\.\d+)?) Monthly Visits (\d+(?:\.\d+)?[KMB]|\d{1,3}(?:,\d{3})+|\d+) Avg\. Visit Duration (\d{2}:[0-5]\d:[0-5]\d)(?: |$)/i.exec(
      summary,
    );
  if (
    !values ||
    /Desktop Only|Mobile Only|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) 20\d{2}\b|\bAll Traffic\b/i.test(summary) ||
    (summary.match(/\b(?:Bounce Rate|Pages per Visit|Avg\. Visit Duration)\b/gi) || []).length !== 3
  )
    throw Error('請完整貼上 All Traffic 下方四項數值，直到平均停留時間。');
  const [, bounce, pages, raw, duration] = values;
  const unit = raw.slice(-1).toUpperCase();
  const factor = { K: 1e3, M: 1e6, B: 1e9 }[unit];
  const visits = Math.round(factor ? Number(raw.slice(0, -1)) * factor : Number(raw.replace(/,/g, '')));
  if (
    visits < 1 ||
    visits > 1e12 ||
    (!factor && visits < 1000) ||
    Number(bounce) > 100 ||
    !(Number(pages) > 0 && Number(pages) <= Number.MAX_SAFE_INTEGER)
  )
    throw Error('面板數值超出範圍，請核對造訪量、單位及互動數據。');
  return {
    domain,
    month,
    fields: { visits: raw, bounce, pages, duration },
    payload: {
      visits,
      bounceRate: Number(bounce) / 100,
      pagesPerVisit: Number(pages),
      timeOnSite: duration.split(':').reduce((n, part) => n * 60 + Number(part), 0),
    },
  };
}
