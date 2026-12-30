// Signs that the hand-kept facts have fallen behind the news: used by scripts/validate.ts.
// Both checks are hints for the weekly facts check, so they are warnings and never errors.
import type { Company, EventItem, NewsItem } from '../../src/lib/types.ts';

const DAY = 864e5;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);

/**
 * Past events that still carry `tentative: true`. An event that has happened has a known date, so it is
 * either confirmed or wrong. Earnings entries are left out: the site replaces their date from market data.
 */
export function staleTentativeEvents(events: EventItem[], now: Date, graceDays = 7, windowDays = 60): EventItem[] {
  const from = iso(now.getTime() - windowDays * DAY);
  const to = iso(now.getTime() - graceDays * DAY);
  return events.filter((e) => e.tentative && e.kind !== 'earnings' && (e.end ?? e.start) >= from && (e.end ?? e.start) <= to);
}

const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// What a headline says about a company once it trades: "X prices its IPO", "X debuts on Nasdaq",
// "X closes its first trading day", "X shares fall", "X to join the Nasdaq-100".
const LISTED = '(prices?( its)? (ipo|initial public offering)|ipo (is )?priced|debuts? on|(starts?|begins?) trading|(first|second) (trading day|day of trading)|shares (close|closed|rise|rose|fall|fell|jump|jumped|drop|dropped|slide|slid)|lists? on|to join the (nasdaq|s&p))';

/**
 * Private companies that recent headlines describe as listed or as taken over. A headline counts only
 * when it names the company as the one that listed ("Anthropic prices its IPO") or the one that was
 * bought ("AMD completes its $8.2 billion acquisition of World Labs"); a hit still means "look", not
 * "this is wrong".
 */
export function privateInListingNews(companies: Record<string, Pick<Company, 'listing' | 'name'>>, news: NewsItem[], now: Date, windowDays = 90): { company: string; item: NewsItem }[] {
  const from = iso(now.getTime() - windowDays * DAY);
  const out: { company: string; item: NewsItem }[] = [];
  const seen = new Set<string>();
  for (const item of news) {
    if (item.date < from) continue;
    for (const id of item.companies) {
      const c = companies[id];
      if (c?.listing !== 'private' || seen.has(id)) continue;
      const name = esc(c.name.split(' (')[0]);
      const listed = new RegExp(`\\b${name}\\b[^.;:]{0,12}\\b${LISTED}\\b`, 'i');
      const bought = new RegExp(`\\b(completes?|closes?)\\b[^;:]{0,40}\\b(acquisition|purchase|takeover|buyout) of ${name}\\b`, 'i');
      if (!listed.test(item.title) && !bought.test(item.title)) continue;
      seen.add(id);
      out.push({ company: id, item });
    }
  }
  return out;
}
