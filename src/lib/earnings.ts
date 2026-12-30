// Earnings calendar and results, combined from the quotes (next report date for every listed company)
// and generated/earnings.json (consensus and results for names reporting around now). Pure functions.
import type { Company, EarningsFile, EarningsNext, EarningsRecord, EarningsReport, EventItem, Quote, SiteData, Tier } from './types.ts';
import { daysBetween, isShareSplit } from './finance.ts';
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
 * The next report date for a listing, for every page that shows one. The quote and the earnings record both carry
 * one. The record's comes with the time and the consensus, so it is used when the two agree or it is as fresh;
 * but it is read less often than the quote, and companies move their dates. So the quote's date wins when the
 * record was read earlier (Kokusai, 6525.T: 2027-02-12 read on 2026-11-11, since moved to 02-09), and when it is
 * confirmed while the record's is only projected. A date that has passed is not a next report.
 */
export function nextReport(
  rec: Pick<EarningsRecord, 'next'> | undefined,
  quote: (Pick<Quote, 'earn' | 'earnEst'> & Partial<Pick<Quote, 'd'>>) | undefined,
  today: string,
): NextReport | undefined {
  const next = rec?.next && rec.next.date >= today ? rec.next : undefined;
  const quoted = quote?.earn && quote.earn >= today ? quote.earn : undefined;
  if (quoted) {
    const older = !!next?.asOf && !!quote?.d && next.asOf < quote.d;
    if (!next || (quoted !== next.date && (older || (!!next.estimated && !quote?.earnEst)))) {
      // The consensus stays with it when the two dates are for the same report.
      const same = next && Math.abs(daysBetween(next.date, quoted)) <= 30 ? next : undefined;
      return { date: quoted, estimated: !!quote?.earnEst, next: same };
    }
  }
  return next ? { date: next.date, estimated: !!next.estimated, next } : undefined;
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
 * next to a share price of about 86. Splits before the check are already reflected, and small ratios are other
 * price adjustments (see isShareSplit).
 */
export function onTodaysBasis(rec: EarningsRecord, splits: [string, number][] | undefined): EarningsRecord {
  const checked = (rec.checkedAt ?? rec.updatedAt ?? '').slice(0, 10);
  if (!checked) return rec;
  const f = (splits ?? []).reduce((acc, [day, r]) => (day > checked && isShareSplit(r) ? acc * r : acc), 1);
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
 * Divide EPS figures that the feed left on the pre-split basis by the split. It adjusts most rows after a split of
 * ratio R, but misses some, in three shapes:
 *
 * - the actual only: LS Electric split 5-for-1 on 2026-04-13, and its row of 05-14 reads 4,052 against an estimate
 *   of 623.86, while the quarters around it are 560, 790 and 949;
 * - the estimate only: SoftBank split 4-for-1 at the end of 2025, and its row of 2026-02-12 sets 42.62 against an
 *   estimate of 215, between estimates of 41 and 54 (SCREEN's of 2026-07-28 is 111.18 against 55.47, after 2-for-1);
 * - a whole row from before the split: Nittobo's of 2026-02-05 reads 155.1 between 18.77 and 36.58, before 5-for-1.
 *
 * The first two need a split in the 120 days before the report, figures that are apart by about R (within a factor
 * of 1.4, and by more than its square root, so an ordinary beat after a small split does not count), and neighbours
 * that fit the divided figure better. The third has no such gap inside the row, so both its actual and its estimate
 * must be at least 0.7 R times those of the reports before and after it, with R of 4 or more: a strong season alone
 * is a factor of two or three (Sumitomo Electric earns 61.64 between 25.41 and 21.29, around a 4-for-1 split).
 */
export function fixUnsplitRows(history: EarningsReport[], splits: [string, number][] | undefined): EarningsReport[] {
  const big = (splits ?? []).filter(([, r]) => r >= 1.5);
  if (!big.length) return history;
  const rows = [...history].sort((a, b) => (a.date < b.date ? -1 : 1));
  const positive = (x: number | undefined): x is number => x !== undefined && x > 0;
  const apart = (a: number, b: number) => Math.abs(Math.log(a / b));
  /** The nearest other rows' figures, older and newer. */
  const around = (h: EarningsReport, k: 'epsActual' | 'epsEst') => {
    const i = rows.indexOf(h);
    return [rows.slice(0, i).reverse(), rows.slice(i + 1)].map((side) => side.find((o) => positive(o[k]))?.[k]).filter(positive);
  };
  const fits = (x: number, r: number, others: number[]) => others.length > 0 && others.every((n) => apart(x / r, n) < apart(x, n));
  let changed = false;
  const out = history.map((h) => {
    const { epsActual: a, epsEst: e } = h;
    if (!positive(a) || !positive(e)) return h;
    for (const [day, r] of big) {
      const gap = daysBetween(day, h.date);
      if (gap >= 0 && gap <= 120) {
        const about = (x: number) => x > Math.sqrt(r) && x > r / 1.4 && x < r * 1.4;
        if (about(a / e) && fits(a, r, around(h, 'epsActual').slice(0, 1))) {
          changed = true;
          return { ...h, epsActual: a / r };
        }
        // An estimate almost exactly R times the result needs no other sign.
        if (about(e / a) && (Math.abs(e / a / r - 1) <= 0.05 || fits(e, r, around(h, 'epsEst')))) {
          changed = true;
          return { ...h, epsEst: e / r };
        }
      } else if (gap < 0 && r >= 4) {
        const far = (x: number, others: number[]) => others.length === 2 && others.every((n) => x / n >= 0.7 * r);
        if (far(a, around(h, 'epsActual')) && far(e, around(h, 'epsEst'))) {
          changed = true;
          return { ...h, epsActual: a / r, epsEst: e / r };
        }
      }
    }
    return h;
  });
  return changed ? out : history;
}

/**
 * Drop an EPS consensus for the next report that is last year's. For Tokyo listings the feed's calendar repeats the
 * estimate of the same quarter a year before: Kioxia's showed 58.93, the estimate of its report of 2026-02-12, after
 * a quarter that earned 836.
 */
export function dropLastYearsEstimate(next: EarningsNext | undefined, history: EarningsReport[], symbol: string): EarningsNext | undefined {
  if (!next || next.epsEst === undefined || marketOf(symbol) !== 'JP') return next;
  const repeated = history.some((h) => h.epsEst === next.epsEst && Math.abs(daysBetween(h.date, next.date) - 365) <= 65);
  if (!repeated) return next;
  const { epsEst: _est, epsN: _n, ...rest } = next;
  return rest;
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

/**
 * Drop revenue the feed gives for nine months as if it were one quarter's. Kioxia's December quarter of 2025 read
 * 1,334.8B yen, the sum of its three quarters so far (342.8, 448.3 and 543.6), and the March quarter 211.7B, what the
 * year's total then left over. Both figures go when moving the two earlier quarters from the one to the other gives
 * a series without the jump.
 */
export function dropCumulativeRevenue(history: EarningsReport[]): EarningsReport[] {
  const quarters = history.filter((h) => h.period && h.revActual).sort((a, b) => (a.period! < b.period! ? -1 : 1));
  const near = (p: number, q: number) => p / q > 0.5 && p / q < 2;
  const wrong = new Set<EarningsReport>();
  for (let i = 2; i + 1 < quarters.length; i++) {
    const run = quarters.slice(i - 2, i + 2);
    if (run.some((h, k) => k > 0 && Math.abs(daysBetween(run[k - 1].period!, h.period!) - 91) > 12)) continue;
    const [a, b, x, c] = run.map((h) => h.revActual!);
    const [alone, rest] = [x - a - b, c + a + b];
    if (x > 1.8 * b && x > 1.8 * c && near(alone, b) && near(rest, alone)) wrong.add(run[2]).add(run[3]);
  }
  if (!wrong.size) return history;
  return history.map((h) => {
    if (!wrong.has(h)) return h;
    const { revActual: _rev, revSurprise: _surprise, ...out } = h;
    return out;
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
 * would invent a surprise. Newest first, a row takes the latest quarter that ended up to 100 days before it and
 * that no other row reports.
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
  for (const h of [...history].sort((a, b) => (a.date < b.date ? 1 : -1))) {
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
 * Leave each quarter's end and revenue with the report they belong to, and drop them from the others.
 *
 * On report day the feed sometimes gives the previous quarter's: SK hynix's row of 2026-10-28 said "quarter to
 * Jun 30" with revenue of 79.3T won, the figures of its 07-29 row, and NVIDIA's of 2026-11-17 repeated 08-26's
 * quarter to Jul 31. A report comes at most 100 days after its quarter ends, so those rows lose them.
 *
 * Mainland companies publish the annual report in April and the first quarter's days later, and the feed gives the
 * annual report the March quarter as well: Inspur's rows of 2026-04-11 and 04-30 both read 35.5B yuan "to Mar 31".
 * That quarter belongs to the later report, whether or not its own row has it. The annual report, 125 days after
 * the year's end at most, is recognised by the next one following within 45 days.
 *
 * A row that loses them keeps its EPS and its revenue consensus; the revenue surprise goes with the revenue.
 */
export function settleQuarters(history: EarningsReport[]): EarningsReport[] {
  const rows = [...history].sort((a, b) => (a.date < b.date ? 1 : -1)); // newest first
  const out = new Map(rows.map((h) => [h, h]));
  const taken = new Set<string>();
  rows.forEach((row, i) => {
    const h = out.get(row)!;
    if (!h.period) return;
    const newer = i ? rows[i - 1] : undefined;
    const followed = !!newer && daysBetween(h.date, newer.date) <= 45;
    const lag = daysBetween(h.period, h.date);
    const next = newer && out.get(newer)!;
    // The quarter had only just ended when this report came, and the report that followed has none of its own.
    const belongsToNext = followed && lag <= 31 && !!next && !next.period && next.epsActual !== undefined;
    if (belongsToNext && !taken.has(h.period)) {
      out.set(newer!, { ...next!, period: h.period, revActual: h.revActual });
      taken.add(h.period);
    } else if (!taken.has(h.period) && lag <= (followed ? 125 : 100)) {
      taken.add(h.period);
      return;
    }
    const { period: _period, revActual: _rev, revSurprise: _surprise, ...rest } = h;
    out.set(row, rest);
  });
  return history.some((h) => out.get(h) !== h) ? history.map((h) => out.get(h)!) : history;
}
