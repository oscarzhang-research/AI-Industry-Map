// Earnings calendar and results, combined from the quotes (next report date for every listed company)
// and generated/earnings.json (consensus and results for names reporting around now). Pure functions.
import type { Company, EarningsFile, EarningsNext, EarningsRecord, EarningsReport, EventItem, Quote, SiteData, Tier } from './types.ts';
import { daysBetween } from './finance.ts';
import { marketOf } from './symbols.ts';

export interface UpcomingReport {
  company: Company;
  symbol: string;
  date: string;
  next?: EarningsNext;
  estimated?: boolean;
  ccy?: string;
}

export interface RecentReport {
  company: Company;
  symbol: string;
  report: EarningsReport;
  ccy?: string;
}

const TIER_RANK: Record<Tier, number> = { core: 0, focus: 1, watch: 2 };

function byWeight(quotes: Record<string, Quote>) {
  return (a: { company: Company; symbol: string }, b: { company: Company; symbol: string }) =>
    TIER_RANK[a.company.tier] - TIER_RANK[b.company.tier] || (quotes[b.symbol]?.mcapUsd ?? 0) - (quotes[a.symbol]?.mcapUsd ?? 0);
}

export interface NextReport {
  date: string;
  estimated: boolean;
  next?: EarningsNext; // the earnings record's next report (time, consensus), when it is today or later
}

/**
 * The next report date for a listing, for every page that shows one. The earnings record's calendar entry is
 * preferred when it is today or later; otherwise the quote's. One exception: the record is read less often
 * than the quote, and when its date is only projected while the quote has a confirmed one, the confirmed date
 * wins (Mitsubishi Heavy, 7011.T: an estimated 2027-02-03 read on 2026-11-10, against a confirmed 2027-02-10).
 */
export function nextReport(rec: Pick<EarningsRecord, 'next'> | undefined, quote: Pick<Quote, 'earn' | 'earnEst'> | undefined, today: string): NextReport | undefined {
  const next = rec?.next && rec.next.date >= today ? rec.next : undefined;
  const confirmedQuote = quote?.earn && quote.earn >= today && !quote.earnEst ? quote.earn : undefined;
  if (next && !(next.estimated && confirmedQuote)) return { date: next.date, estimated: !!next.estimated, next };
  if (quote?.earn) return { date: quote.earn, estimated: !!quote.earnEst, next };
  return undefined;
}

/** Reports due between `from` and `to` (inclusive), soonest first, larger and core names first within a day. */
export function upcomingReports(site: SiteData, quotes: Record<string, Quote>, earnings: EarningsFile, from: string, to: string): UpcomingReport[] {
  const out: UpcomingReport[] = [];
  for (const c of Object.values(site.companies)) {
    if (c.listing !== 'listed' || !c.symbol) continue;
    const q = quotes[c.symbol];
    const rec = earnings[c.symbol];
    const due = nextReport(rec, q, from);
    if (!due || due.date < from || due.date > to) continue;
    out.push({ company: c, symbol: c.symbol, date: due.date, next: due.next, estimated: due.estimated, ccy: rec?.ccy });
  }
  const weight = byWeight(quotes);
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : weight(a, b)));
}

/** Results published between `from` and `to` (inclusive), newest first. */
export function recentReports(site: SiteData, quotes: Record<string, Quote>, earnings: EarningsFile, from: string, to: string): RecentReport[] {
  const out: RecentReport[] = [];
  for (const c of Object.values(site.companies)) {
    if (c.listing !== 'listed' || !c.symbol) continue;
    const rec = earnings[c.symbol];
    const report = rec?.history.find((h) => h.date >= from && h.date <= to && (h.epsActual !== undefined || h.revActual !== undefined));
    if (report) out.push({ company: c, symbol: c.symbol, report, ccy: rec.ccy });
  }
  const weight = byWeight(quotes);
  return out.sort((a, b) => (a.report.date < b.report.date ? 1 : a.report.date > b.report.date ? -1 : weight(a, b)));
}

/** "before the open" / "after the close": only meaningful for US listings, whose times Yahoo reports in New York time. */
export function reportTimeLabel(symbol: string, time: EarningsNext['time']): string | undefined {
  if (!time || marketOf(symbol) !== 'US') return undefined;
  return time === 'bmo' ? 'before the open' : 'after the close';
}

export interface EarningsFlag {
  kind: 'upcoming' | 'reported';
  date: string;
  days: number; // until the report (upcoming) or since it (reported)
  report?: EarningsReport;
}

/** A report that matters for a view now: results in the last `pastDays`, or a report due within `aheadDays`. */
export function earningsFlag(
  symbol: string | undefined,
  quote: Quote | undefined,
  earnings: EarningsFile,
  today: string,
  pastDays = 7,
  aheadDays = 14,
): EarningsFlag | undefined {
  if (!symbol) return undefined;
  const rec = earnings[symbol];
  const last = rec?.history[0];
  if (last && last.date <= today && daysBetween(last.date, today) <= pastDays && (last.epsActual !== undefined || last.revActual !== undefined)) {
    return { kind: 'reported', date: last.date, days: daysBetween(last.date, today), report: last };
  }
  const date = nextReport(rec, quote, today)?.date;
  if (date && date >= today && daysBetween(today, date) <= aheadDays) return { kind: 'upcoming', date, days: daysBetween(today, date) };
  return undefined;
}

/**
 * EPS figures as reported (per share, reporting currency): two decimals, or three below 0.1, and none from
 * 1,000 up, with thousands separators (SK hynix's consensus of 120252.05 won reads 120,252).
 */
export function fmtEps(x: number | undefined): string {
  if (x === undefined || !Number.isFinite(x)) return '—';
  const abs = Math.abs(x);
  const digits = abs >= 1000 ? 0 : abs < 0.1 && x !== 0 ? 3 : 2;
  return x.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }).replace('-', '−');
}

/**
 * Curated earnings events with their dates taken from market data when it has one within twelve days.
 * The calendar is written ahead of time, mostly from last year's timing, and companies move their dates:
 * the feed's date (the confirmed next report, or the day a report actually came out) replaces the curated
 * one, and the event stops being tentative once that date is confirmed or past.
 */
export function withMarketDates(
  events: EventItem[],
  companies: Record<string, Pick<Company, 'symbol'>>,
  quotes: Record<string, Quote>,
  earnings: EarningsFile,
): EventItem[] {
  return events.map((e) => {
    const symbol = e.kind === 'earnings' && e.companies?.length === 1 ? companies[e.companies[0]]?.symbol : undefined;
    if (!symbol) return e;
    const q = quotes[symbol];
    const rec = earnings[symbol];
    const candidates: { date: string; estimated: boolean }[] = [];
    if (q?.earn) candidates.push({ date: q.earn, estimated: !!q.earnEst });
    if (rec?.next?.date) candidates.push({ date: rec.next.date, estimated: !!rec.next.estimated });
    for (const h of rec?.history ?? []) if (h.epsActual !== undefined || h.revActual !== undefined) candidates.push({ date: h.date, estimated: false });
    const near = candidates
      .map((c) => ({ ...c, gap: Math.abs(daysBetween(e.start, c.date)) }))
      .filter((c) => c.gap <= 12)
      .sort((a, b) => a.gap - b.gap || Number(a.estimated) - Number(b.estimated))[0];
    if (!near) return e;
    // A date a person confirmed is not moved by one day: the feed can be a day off across time zones.
    if (!e.tentative && near.gap <= 1) return e;
    const out: EventItem = { ...e, start: near.date };
    if (near.estimated) out.tentative = true;
    else delete out.tentative;
    return out;
  });
}

/**
 * Put a stored earnings record on today's share basis. data/earnings.json keeps the report rows as Yahoo gave
 * them when the record was last checked; a split after that day leaves them on the old basis until the next
 * refresh. Sandisk's record was checked on 2026-10-30, before its 8-for-1 split of 11-20, and read EPS of 49.51
 * next to a share price of about 86. Splits before the check are already reflected. Ratios below 1.5 are other
 * price adjustments (Modine's 1.086 for a spin-off), not share splits, and leave per-share figures alone.
 */
export function onTodaysBasis(rec: EarningsRecord, splits: [string, number][] | undefined): EarningsRecord {
  const checked = (rec.checkedAt ?? rec.updatedAt ?? '').slice(0, 10);
  if (!checked) return rec;
  const f = (splits ?? []).reduce((acc, [day, r]) => (day > checked && r >= 1.5 ? acc * r : acc), 1);
  if (f === 1) return rec;
  const div = (x: number | undefined) => (x === undefined ? undefined : x / f);
  const row = <T extends { epsActual?: number; epsEst?: number }>(h: T): T => {
    const out = { ...h };
    if (h.epsActual !== undefined) out.epsActual = div(h.epsActual);
    if (h.epsEst !== undefined) out.epsEst = div(h.epsEst);
    return out;
  };
  const out: EarningsRecord = { ...rec, history: rec.history.map(row) };
  if (rec.next) out.next = row(rec.next);
  return out;
}

/**
 * Drop a report row that repeats another: the feed listed Kioxia's results twice, on 2026-10-29 and 11-06,
 * with the same EPS (836.03 against an estimate of 1,192.56). Two rows less than 15 days apart with identical
 * actual and estimated EPS are one report; the row with a quarter end or revenue figures is kept, else the
 * earlier one. Rows stay in their order.
 */
export function dropDuplicateReports(history: EarningsReport[]): EarningsReport[] {
  const detail = (h: EarningsReport) => (h.period || h.revActual !== undefined || h.revEst !== undefined ? 1 : 0);
  const drop = new Set<number>();
  history.forEach((a, i) => {
    history.forEach((b, j) => {
      if (j <= i || drop.has(i) || drop.has(j)) return;
      if (a.epsActual === undefined || a.epsEst === undefined || a.epsActual !== b.epsActual || a.epsEst !== b.epsEst) return;
      if (Math.abs(daysBetween(a.date, b.date)) >= 15) return;
      const keepA = detail(a) !== detail(b) ? detail(a) > detail(b) : a.date <= b.date;
      drop.add(keepA ? j : i);
    });
  });
  return drop.size ? history.filter((_, i) => !drop.has(i)) : history;
}

/**
 * Divide an actual EPS that the feed left on the pre-split basis by the split. LS Electric split 5-for-1 on
 * 2026-04-13; its row of 2026-05-14 reads 4,052 against an estimate of 623.86, while the quarters around it
 * are 560, 790 and 949. A row is changed when a split of ratio R (at least 1.5) took effect in the 120 days
 * before it, actual / estimate is within a factor of 1.4 of R (LS Electric: 6.5 against 5, a beat on top of
 * the split), and the actual divided by R is closer to the nearest other quarter's actual than the figure as
 * given, so that a real beat soon after a split is not mistaken for one.
 */
export function fixUnsplitActuals(history: EarningsReport[], splits: [string, number][] | undefined): EarningsReport[] {
  const big = (splits ?? []).filter(([, r]) => r >= 1.5);
  if (!big.length) return history;
  let changed = false;
  const out = history.map((h, i) => {
    const { epsActual: a, epsEst: e } = h;
    if (a === undefined || e === undefined || !(a > 0) || !(e > 0)) return h;
    const nearest = history
      .filter((o, j) => j !== i && o.epsActual !== undefined && o.epsActual > 0)
      .sort((x, y) => Math.abs(daysBetween(x.date, h.date)) - Math.abs(daysBetween(y.date, h.date)))[0]?.epsActual;
    if (nearest === undefined) return h;
    for (const [day, r] of big) {
      const gap = daysBetween(day, h.date);
      if (gap < 0 || gap > 120) continue;
      const ratio = a / e;
      if (ratio < r / 1.4 || ratio > r * 1.4) continue;
      if (Math.abs(Math.log(a / r / nearest)) >= Math.abs(Math.log(a / nearest))) continue;
      changed = true;
      return { ...h, epsActual: a / r };
    }
    return h;
  });
  return changed ? out : history;
}

/**
 * Drop a revenue consensus that belonged to the following quarter. The feed's "current quarter" can roll over
 * before a company reports: CoreWeave's report of 2026-11-10 (revenue $3.66B) was paired with $4.70B, which was
 * the December quarter's consensus, and read as a 22% miss. The sign is an estimate far from the result and
 * within 5% of the consensus for the next report. `history` is newest first.
 */
export function dropRolledEstimates(history: EarningsReport[], next: Pick<EarningsNext, 'revEst'> | undefined): EarningsReport[] {
  return history.map((h, i) => {
    const following = i === 0 ? next?.revEst : history[i - 1].revEst;
    if (!h.revEst || !h.revActual || !following) return h;
    if (Math.abs(h.revActual / h.revEst - 1) <= 0.1 || Math.abs(h.revEst / following - 1) >= 0.05) return h;
    const { revEst: _est, ...rest } = h;
    return rest;
  });
}

/** A quarter's revenue as the company itself reported it: an SEC filing, or three monthly reports in Taiwan. */
export interface FiledQuarter {
  end: string;
  value: number;
}

/**
 * Give report rows the feed has no revenue for the figure the company filed. Yahoo posts a quarter's income
 * statement long after the report: at the end of December 2026 it still had no September quarter for Apple,
 * Amazon or Broadcom, whose filings were out within days.
 *
 * Only for a company whose filed figures match the feed's in every earlier quarter both have, within 1.5%. For
 * a few the filed line is a narrower measure (Duke Energy, NetApp, Talen), and set against the consensus it
 * would invent a surprise. A row takes the latest quarter that ended up to 100 days before it and that no
 * other row reports.
 */
export function fillFiledRevenue(history: EarningsReport[], filed: FiledQuarter[]): EarningsReport[] {
  if (!filed.length) return history;
  const near = (a: string, b: string) => Math.abs(daysBetween(a, b)) <= 10; // fiscal quarters end a few days off month ends
  const pairs = history.flatMap((h) => {
    const q = h.period && h.revActual ? filed.find((x) => near(x.end, h.period!)) : undefined;
    return q ? [q.value / h.revActual!] : [];
  });
  if (!pairs.length || pairs.some((r) => Math.abs(r - 1) > 0.015)) return history;
  const taken = history.flatMap((h) => (h.period ? [h.period] : []));
  const filledIn = new Map<string, FiledQuarter>();
  for (const h of [...history].sort((a, b) => (a.date < b.date ? -1 : 1))) {
    if (h.epsActual === undefined || h.revActual !== undefined || h.period) continue;
    const q = filed
      .filter((x) => x.value > 0 && daysBetween(x.end, h.date) >= 0 && daysBetween(x.end, h.date) <= 100 && !taken.some((p) => near(p, x.end)))
      .sort((a, b) => (a.end < b.end ? 1 : -1))[0];
    if (!q) continue;
    taken.push(q.end);
    filledIn.set(h.date, q);
  }
  return filledIn.size ? history.map((h) => (filledIn.has(h.date) ? { ...h, period: filledIn.get(h.date)!.end, revActual: filledIn.get(h.date)!.value } : h)) : history;
}

/**
 * Drop the quarter end and reported revenue a row copied from an older row. On report day the feed sometimes
 * gives the previous quarter's: SK hynix's row of 2026-10-28 said "quarter to Jun 30" with revenue of 79.3T won,
 * the figures of its 2026-07-29 row, and NVIDIA's 2026-11-17 row repeated 2026-08-26's quarter to Jul 31. Such a
 * row keeps its EPS and its revenue consensus; the revenue surprise, worked out from the revenue, goes with it.
 */
export function dropCopiedPeriods(history: EarningsReport[]): EarningsReport[] {
  let changed = false;
  const out = history.map((h) => {
    if (!h.period || !history.some((o) => o.date < h.date && o.period === h.period)) return h;
    changed = true;
    const { period: _period, revActual: _rev, revSurprise: _surprise, ...rest } = h;
    return rest;
  });
  return changed ? out : history;
}
