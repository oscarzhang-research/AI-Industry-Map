import { dayISO, quotedIn } from './format.ts';
import type { EarningsReport, PriceSeries, Quote, Returns, ThesisRecord, ThesisStatus, ValuationSeries } from './types.ts';

export const AI_BASE_DATE = '2022-12-30'; // last close before the 2023 AI rally; ChatGPT launched 2022-11-30

export interface Fundamentals {
  marketCap?: number;
  currency?: string;
  financialCurrency?: string; // currency of the financial statements and estimates
  trailingPE?: number;
  forwardPE?: number;
  priceToSales?: number;
  evToEbitda?: number;
  targetMean?: number;
  targetHigh?: number;
  targetLow?: number;
  analysts?: number;
  recommendation?: string;
  nextEarnings?: string;
  earningsEstimated?: boolean;
  high52?: number;
  low52?: number;
  asOf?: string;
}

/** Parse a data/prices CSV (date,close,high,low). Rows with a missing close are skipped. */
export function parsePriceCsv(symbol: string, text: string): PriceSeries {
  const d: string[] = [];
  const c: number[] = [];
  const h: number[] = [];
  const l: number[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const [date, close, high, low] = line.split(',');
    const cv = Number(close);
    if (!date || !close || !Number.isFinite(cv) || cv <= 0) continue;
    const hv = Number(high);
    const lv = Number(low);
    d.push(date);
    c.push(cv);
    h.push(Number.isFinite(hv) && hv > 0 ? hv : cv);
    l.push(Number.isFinite(lv) && lv > 0 ? lv : cv);
  }
  return { s: symbol, d, c, h, l };
}

/** Ranges outside which a multiple is a data error (or meaningless, as for a company with almost no earnings). */
const MULTIPLE_BOUNDS = { pe: [1, 1000], fpe: [1, 1000], ps: [0.05, 500], ev: [1, 500] } as const;

export function plausibleMultiple(kind: keyof typeof MULTIPLE_BOUNDS, v: number | null | undefined): number | undefined {
  const [lo, hi] = MULTIPLE_BOUNDS[kind];
  return v !== null && v !== undefined && Number.isFinite(v) && v >= lo && v <= hi ? v : undefined;
}

/**
 * True when a listing trades in one currency and reports in another (ADRs, Hong Kong listings of mainland
 * companies). Yahoo's price/sales and EV/EBITDA then often divide across the two currencies, so they are dropped;
 * per-share earnings are converted, so P/E stays.
 */
export function mixedCurrency(f: Pick<Fundamentals, 'currency' | 'financialCurrency'> | undefined, ccy?: string): boolean {
  const a = (ccy ?? f?.currency)?.toUpperCase();
  const b = f?.financialCurrency?.toUpperCase();
  return !!a && !!b && a !== b;
}

/** Blank values that fail the plausibility bounds, and the sales and EV multiples of mixed-currency listings. */
export function cleanValuation(val: ValuationSeries, mixed: boolean): ValuationSeries {
  const keep = (kind: keyof typeof MULTIPLE_BOUNDS, xs: (number | null)[]) => xs.map((x) => plausibleMultiple(kind, x) ?? null);
  return {
    ...val,
    pe: keep('pe', val.pe),
    fpe: keep('fpe', val.fpe),
    ps: mixed ? val.ps.map(() => null) : keep('ps', val.ps),
    ev: mixed ? val.ev.map(() => null) : keep('ev', val.ev),
  };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/**
 * Take out figures the feed showed on one day only. Marvell's trailing P/E flipped between about 50 and 100 from
 * one day to the next in December 2026, because the feed had two different earnings figures for it. The median of
 * three neighbouring days is taken through close / multiple, the earnings (or sales, or EBITDA) per share behind
 * the multiple, and put back on each day's close, so a day's share price move always shows. Differences within 3%
 * stay. So do the first and the newest snapshot: a new figure right after a report looks like a flip until the
 * next day.
 */
export function smoothValuation(val: ValuationSeries, closes: Pick<PriceSeries, 'd' | 'c'>): ValuationSeries {
  const closeOn = new Map(closes.d.map((d, i) => [d, closes.c[i]]));
  const smooth = (xs: (number | null)[]) => {
    const per = xs.map((x, i) => {
      const c = closeOn.get(val.d[i]);
      return c && x ? c / x : null;
    });
    return xs.map((x, i) => {
      const [before, own, after] = [per[i - 1], per[i], per[i + 1]];
      if (!before || !own || !after) return x;
      const m = median([before, own, after]);
      return Math.abs(own / m - 1) <= 0.03 ? x : Math.round((closeOn.get(val.d[i])! / m) * 1e4) / 1e4;
    });
  };
  return { ...val, pe: smooth(val.pe), fpe: smooth(val.fpe), ps: smooth(val.ps), ev: smooth(val.ev) };
}

/** The stored snapshots: the multiples plus the market value the feed showed with them (trading currency). */
export interface ValuationSnapshots extends ValuationSeries {
  mcap: (number | null)[];
}

/** Parse a data/valuation CSV (date,pe,fpe,ev_ebitda,ps,mcap,tgt,tgt_hi,tgt_lo,analysts,rec), matching columns by name. */
export function parseValuationCsv(text: string): ValuationSeries {
  const { mcap: _mcap, ...series } = parseValuationSnapshots(text);
  return series;
}

export function parseValuationSnapshots(text: string): ValuationSnapshots {
  const out: ValuationSnapshots = { d: [], pe: [], fpe: [], ev: [], ps: [], tgt: [], hi: [], lo: [], n: [], rec: [], mcap: [] };
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (!lines.length) return out;
  const col = new Map(lines[0].split(',').map((h, i) => [h.trim(), i]));
  const numAt = (cells: string[], name: string, positive = true): number | null => {
    const i = col.get(name);
    if (i === undefined || !cells[i]) return null;
    const v = Number(cells[i]);
    return Number.isFinite(v) && (!positive || v > 0) ? v : null;
  };
  for (const line of lines.slice(1)) {
    const cells = line.split(',');
    const d = cells[col.get('date') ?? 0];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d ?? '')) continue;
    out.d.push(d);
    out.pe.push(numAt(cells, 'pe'));
    out.fpe.push(numAt(cells, 'fpe'));
    out.ev.push(numAt(cells, 'ev_ebitda'));
    out.ps.push(numAt(cells, 'ps'));
    out.mcap.push(numAt(cells, 'mcap'));
    out.tgt.push(numAt(cells, 'tgt'));
    out.hi.push(numAt(cells, 'tgt_hi'));
    out.lo.push(numAt(cells, 'tgt_lo'));
    out.n.push(numAt(cells, 'analysts'));
    const ri = col.get('rec');
    out.rec.push((ri !== undefined && cells[ri]?.trim()) || null);
  }
  return out;
}

/**
 * Shares implied by each snapshot (its market value over the close of its date), smoothed with a rolling
 * median so that snapshots taken at some other price do not count. Null where there is too little to go on.
 */
export function impliedShares(snap: Pick<ValuationSnapshots, 'd' | 'mcap'>, closes: Pick<PriceSeries, 'd' | 'c'>, halfWindow = 10): (number | null)[] {
  const closeOn = new Map(closes.d.map((d, i) => [d, closes.c[i]]));
  const raw = snap.d.map((d, i) => {
    const c = closeOn.get(d);
    const m = snap.mcap[i];
    return c && m && c > 0 ? m / c : null;
  });
  if (raw.filter((x) => x !== null).length < 5) return raw.map(() => null);
  return raw.map((_, i) => {
    const w = raw.slice(Math.max(0, i - halfWindow), i + halfWindow + 1).filter((x): x is number => x !== null).sort((a, b) => a - b);
    if (w.length < 3) return null;
    return w.length % 2 ? w[(w.length - 1) / 2] : (w[w.length / 2 - 1] + w[w.length / 2]) / 2;
  });
}

/**
 * Put every snapshot on the close of its own date.
 *
 * A snapshot is whatever the feed showed when the run happened: often a live price from the next session,
 * or the previous day's figures (one in seven US snapshots repeated the day before although the close had
 * moved). Its market value and its multiples come from that same price, though, so the earnings, sales and
 * EBITDA behind them can be carried over to the day's actual close: each multiple is scaled by
 * close x shares / market value. EV/EBITDA is scaled the same way, which treats net debt as small next to
 * the market value. A snapshot whose market value is more than 40% from close x shares is not scaled, and
 * loses its price/sales.
 */
export function rebaseValuation(snap: ValuationSnapshots, closes: Pick<PriceSeries, 'd' | 'c'> & Pick<Partial<PriceSeries>, 'splits'>): ValuationSeries {
  const { mcap, ...series } = snap;
  const shares = impliedShares(snap, closes);
  // A wider window to tell a market value that fits no close: Tokyo Electron's history starts with one good
  // snapshot followed by seven bad ones, which outvote it within ten snapshots either side.
  const wide = impliedShares(snap, closes, 30);
  const closeOn = new Map(closes.d.map((d, i) => [d, closes.c[i]]));
  const fits = (f: number) => f > 0.6 && f < 1 / 0.6;
  const off = snap.d.map((d, i) => {
    const c = closeOn.get(d);
    const sh = wide[i];
    const m = mcap[i];
    return !!(c && sh && m) && !fits((c * sh) / m);
  });
  const factor = snap.d.map((d, i) => {
    const c = closeOn.get(d);
    const sh = shares[i];
    const m = mcap[i];
    if (!c || !sh || !m || off[i]) return 1;
    const f = (c * sh) / m;
    return fits(f) ? f : 1;
  });
  const scale = (xs: (number | null)[]) => xs.map((x, i) => (x === null ? null : Math.round(x * factor[i] * 1e4) / 1e4));
  // Yahoo's price/sales is its market value over sales, so a market value that fits no close makes it wrong:
  // Tokyo Electron's from 2026-10-14 to 10-22 counted the shares before its 5-for-1 split (4.8T yen between
  // 26.5T and 21.5T), and its P/S read 1.6 to 2.0 instead of about 8 to 10. P/E (price over earnings per share)
  // and EV/EBITDA (Yahoo's own enterprise value) stayed in line on those days, so they are kept.
  const ps = scale(snap.ps).map((x, i) => (off[i] ? null : x));
  return blankMixedSplitRows({ ...series, pe: scale(snap.pe), fpe: scale(snap.fpe), ps, ev: scale(snap.ev) }, closes);
}

/**
 * Blank a multiple in a snapshot taken within one session of a split when it mixes the two bases. Sandisk's
 * snapshot of 2026-11-19, the day before its 8-for-1 split, set the old earnings per share against the new
 * price: a P/E of 48.3 between 6.2 and 5.6. The figure behind each multiple (close / multiple: earnings, sales
 * or EBITDA per share) then differs from both neighbouring snapshots by about the split ratio.
 */
function blankMixedSplitRows(val: ValuationSeries, closes: Pick<PriceSeries, 'd' | 'c'> & Pick<Partial<PriceSeries>, 'splits'>): ValuationSeries {
  const splits = (closes.splits ?? []).filter(([, r]) => isShareSplit(r));
  if (!splits.length) return val;
  const closeOn = new Map(closes.d.map((d, i) => [d, closes.c[i]]));
  const near = new Set<string>(); // the sessions before, on and after each split
  for (const [day] of splits) {
    const j = closes.d.findIndex((d) => d >= day);
    if (j < 0) continue;
    for (const k of [j - 1, j, j + 1]) if (k >= 0 && k < closes.d.length) near.add(closes.d[k]);
  }
  const ratios = splits.map(([, r]) => (r >= 1 ? r : 1 / r));
  const aboutSplit = (a: number, b: number) => {
    const r = a > b ? a / b : b / a;
    return ratios.some((x) => r > x / 1.25 && r < x * 1.25);
  };
  const out = { ...val };
  for (const k of ['pe', 'fpe', 'ps', 'ev'] as const) {
    const xs = val[k];
    const per = val.d.map((d, i) => {
      const c = closeOn.get(d);
      const x = xs[i];
      return c && x ? c / x : null;
    });
    out[k] = xs.map((x, i) => {
      if (x === null || per[i] === null || !near.has(val.d[i])) return x;
      const others = [per[i - 1], per[i + 1]].filter((p): p is number => p != null);
      return others.length && others.every((p) => aboutSplit(per[i]!, p)) ? null : x;
    });
  }
  return out;
}

/**
 * Bring a quote's market value and multiples onto its close, with the shares implied by the valuation
 * history. The fundamentals snapshot can be from a live session while the quote shows the last close.
 */
export function alignQuote(q: Quote, shares: number | null | undefined): Quote {
  if (!shares || !q.mcap || !(q.c > 0)) return q;
  const f = (q.c * shares) / q.mcap;
  if (!(f > 0.75 && f < 1 / 0.75) || Math.abs(f - 1) < 1e-6) return q;
  const out: Quote = { ...q, mcap: q.c * shares };
  if (q.mcapUsd) out.mcapUsd = q.mcapUsd * f;
  for (const k of ['pe', 'fpe', 'ps'] as const) {
    if (q[k] !== undefined) {
      const v = plausibleMultiple(k, q[k]! * f);
      if (v === undefined) delete out[k];
      else out[k] = Math.round(v * 1e4) / 1e4;
    }
  }
  return out;
}

/** The valuation snapshot on or after `date` (within `maxDays`), else the latest one before it. */
export function valuationNear(val: ValuationSeries | undefined, date: string, maxDays = 7): number {
  if (!val?.d.length) return -1;
  const i = indexOnOrBefore(val.d, date);
  if (i >= 0 && val.d[i] === date) return i;
  const next = i + 1;
  if (next < val.d.length && daysBetween(date, val.d[next]) <= maxDays) return next;
  return i;
}

/**
 * Share price reaction to a report: from the last close before the report date to the close one
 * session after it. The two sessions cover the reaction whether the company reported before the
 * open or after the close. Uses the latest close when the second session has not happened yet.
 */
export function earningsMove(series: PriceSeries | undefined, date: string): number | undefined {
  if (!series?.d.length) return undefined;
  const i = indexOnOrBefore(series.d, date);
  const onDay = i >= 0 && series.d[i] === date;
  const before = onDay ? i - 1 : i;
  if (before < 0) return undefined;
  // A report on a trading day may come after the close, so the reaction can be the next session.
  const after = Math.min(before + (onDay ? 2 : 1), series.d.length - 1);
  if (after <= before) return undefined;
  return series.c[after] / series.c[before] - 1;
}

/**
 * EPS surprise in percent, or undefined when the comparison means nothing. The feed sometimes sets a
 * GAAP result against an adjusted estimate (a holding company's investment gains, a one-off charge),
 * which produces figures like -2,032%. A result and an estimate of opposite sign, an estimate of zero,
 * or a gap of more than 200% is treated as two different measures and left blank.
 */
export function epsSurprise(r: Pick<EarningsReport, 'epsEst' | 'epsActual'>): number | undefined {
  const { epsEst: est, epsActual: actual } = r;
  if (est === undefined || actual === undefined || !Number.isFinite(est) || !Number.isFinite(actual)) return undefined;
  if (est === 0 || est * actual < 0) return undefined;
  const pct = ((actual - est) / Math.abs(est)) * 100;
  return Math.abs(pct) <= 200 ? Math.round(pct * 100) / 100 : undefined;
}

/** Revenue surprise as a fraction; undefined when the two figures look like different currencies or units. */
export function revenueSurprise(r: Pick<EarningsReport, 'revEst' | 'revActual'>): number | undefined {
  if (!r.revEst || !r.revActual || r.revEst <= 0) return undefined;
  const ratio = r.revActual / r.revEst;
  return ratio > 0.5 && ratio < 2 ? ratio - 1 : undefined;
}

function retOver(c: number[], sessions: number): number | undefined {
  const n = c.length;
  if (n <= sessions) return undefined;
  const past = c[n - 1 - sessions];
  return past > 0 ? c[n - 1] / past - 1 : undefined;
}

/** Index of the last observation on or before `date` (ISO yyyy-mm-dd), or -1. */
export function indexOnOrBefore(d: string[], date: string): number {
  let lo = 0;
  let hi = d.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (d[mid] <= date) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

export function valueOnOrBefore(series: PriceSeries, date: string): { date: string; close: number } | undefined {
  const i = indexOnOrBefore(series.d, date);
  return i >= 0 ? { date: series.d[i], close: series.c[i] } : undefined;
}

export function computeReturns(series: PriceSeries): Returns {
  const { d, c } = series;
  const n = c.length;
  if (!n) return {};
  const last = c[n - 1];
  const lastDate = d[n - 1];
  const r: Returns = {
    d1: retOver(c, 1),
    w1: retOver(c, 5),
    m1: retOver(c, 21),
    m3: retOver(c, 63),
    y1: retOver(c, 252),
  };
  const yearStart = `${lastDate.slice(0, 4)}-01-01`;
  const iy = indexOnOrBefore(d, yearStart) ;
  // ytd: last close of the previous calendar year (strictly before Jan 1)
  const iPrevYear = iy >= 0 && d[iy] === yearStart ? iy - 1 : iy;
  if (iPrevYear >= 0) r.ytd = last / c[iPrevYear] - 1;
  const ia = indexOnOrBefore(d, AI_BASE_DATE);
  if (ia >= 0) r.ai = last / c[ia] - 1;
  return r;
}

export function computeQuote(
  series: PriceSeries,
  fundamentals: Fundamentals | undefined,
  fx: Record<string, number>,
  fallbackCurrency?: string,
): Quote | undefined {
  const n = series.c.length;
  if (!n) return undefined;
  const window = series.c.slice(Math.max(0, n - 252));
  // Without fundamentals the company record's currency is used. London listings are recorded as GBP but
  // quoted in pence (RELX, REL.L, closes at 3361), so the price is labelled as pence.
  const ccy = fundamentals?.currency || quotedIn(series.s, fallbackCurrency);
  const q: Quote = {
    s: series.s,
    d: series.d[n - 1],
    c: series.c[n - 1],
    ccy,
    r: computeReturns(series),
    hi52: Math.max(...window),
    lo52: Math.min(...window),
  };
  if (fundamentals) {
    if (fundamentals.marketCap) {
      q.mcap = fundamentals.marketCap;
      const rate = ccy ? fx[ccy.toUpperCase()] : undefined;
      if (ccy && ccy.toUpperCase() === 'USD') q.mcapUsd = fundamentals.marketCap;
      else if (rate && rate > 0) q.mcapUsd = fundamentals.marketCap / rate;
    }
    q.pe = plausibleMultiple('pe', fundamentals.trailingPE);
    q.fpe = plausibleMultiple('fpe', fundamentals.forwardPE);
    if (!mixedCurrency(fundamentals, ccy)) q.ps = plausibleMultiple('ps', fundamentals.priceToSales);
    // Around a split the feed's target can still be on the old share count (or already on the new one). Away from
    // splits a target far above the price is real: after falls of 70 to 85% analysts cut theirs more slowly.
    const t = fundamentals.targetMean;
    const ratio = t && t > 0 ? t / q.c : undefined;
    const splitLately = (series.splits ?? []).some(([day, r]) => isShareSplit(r) && day <= q.d && daysBetween(day, q.d) <= 30);
    if (ratio !== undefined && ratio >= 1 / 3 && (ratio <= 3 || !splitLately)) q.tgt = t;
    if (fundamentals.analysts) q.tgtN = fundamentals.analysts;
    if (fundamentals.recommendation) q.rec = fundamentals.recommendation;
    if (fundamentals.nextEarnings) {
      q.earn = fundamentals.nextEarnings;
      if (fundamentals.earningsEstimated) q.earnEst = true;
    }
  }
  return q;
}

/** A share split or consolidation, as opposed to the small price adjustments for spin-offs (Modine's 1.086). */
export function isShareSplit(ratio: number): boolean {
  return ratio >= 1.5 || (ratio > 0 && ratio <= 1 / 1.5);
}

const BIG_MOVE = 0.8;
const TICK_DAYS = 5;

/**
 * Session-to-session returns, by index, without those a data error made. A close more than 80% from the one before
 * it is a bad tick when one of the next five closes is back within 25% of that earlier close: the move there and
 * the move back are left out. A large move that holds is real (Navitas +164% on 2025-05-22, Innodata +86% on
 * 2026-05-08), and so is one on the last bar, which nothing has reversed yet, unless a split recorded for that
 * day explains it (a close not yet adjusted for the split).
 */
export function sessionReturns(s: Pick<PriceSeries, 'd' | 'c'> & Partial<Pick<PriceSeries, 'splits'>>): (number | undefined)[] {
  const { d, c } = s;
  const out: (number | undefined)[] = c.map((x, i) => {
    const r = i ? x / c[i - 1] - 1 : undefined;
    return r !== undefined && Number.isFinite(r) ? r : undefined;
  });
  const splitOn = new Map((s.splits ?? []).filter(([, r]) => isShareSplit(r)));
  for (let i = 1; i < c.length; i++) {
    const r = out[i];
    if (r === undefined || (Math.abs(r) <= BIG_MOVE && r > -1 + 1 / (1 + BIG_MOVE))) continue;
    const ratio = splitOn.get(d[i]);
    if (ratio && [ratio, 1 / ratio].some((x) => Math.abs((1 + r) / x - 1) <= 0.25)) {
      out[i] = undefined;
      continue;
    }
    for (let j = i + 1; j <= Math.min(i + TICK_DAYS, c.length - 1); j++) {
      if (Math.abs(c[j] / c[i - 1] - 1) > 0.25) continue;
      out[i] = undefined;
      out[j] = undefined;
      break;
    }
  }
  return out;
}

/**
 * Equal-weighted price index of several series, rebased to 100 at `base` (or the first common date after it).
 * Each member contributes its own session-to-session return on the dates it traded, so markets with
 * different holidays can be mixed. Members join the basket on their first available date.
 */
export function basketIndex(seriesList: PriceSeries[], base: string): { d: string[]; v: number[] } {
  const usable = seriesList.filter((s) => s.c.length > 1);
  if (!usable.length) return { d: [], v: [] };
  const returnsByDate = new Map<string, { sum: number; n: number }>();
  for (const s of usable) {
    const returns = sessionReturns(s);
    for (let i = 1; i < s.d.length; i++) {
      const date = s.d[i];
      if (date <= base) continue;
      const r = returns[i];
      if (r === undefined) continue;
      const cur = returnsByDate.get(date) || { sum: 0, n: 0 };
      cur.sum += r;
      cur.n += 1;
      returnsByDate.set(date, cur);
    }
  }
  const dates = [...returnsByDate.keys()].sort();
  const d = [base];
  const v = [100];
  let level = 100;
  for (const date of dates) {
    const { sum, n } = returnsByDate.get(date)!;
    level *= 1 + sum / n;
    d.push(date);
    v.push(Math.round(level * 100) / 100);
  }
  return { d, v };
}

/**
 * Market-cap-weighted price index, rebased to 100 at `base`. Each member's weight on a day is its market cap
 * at the previous close, approximated from today's market cap (in US dollars) and the price path, so the share
 * count is held constant. A member that does not trade on a day (a local holiday) counts with no change.
 * Members join on the day after their first close and leave after their last one; joining never moves the level.
 */
export function capWeightIndex(members: { series: PriceSeries; mcap: number }[], base: string): { d: string[]; v: number[]; top: { s: string; w: number }[] } {
  const usable = members.filter((m) => m.series.c.length > 1 && m.mcap > 0);
  if (!usable.length) return { d: [], v: [], top: [] };
  // Units held: today's market cap divided by today's (split-adjusted) price.
  const units = usable.map((m) => m.mcap / m.series.c[m.series.c.length - 1]);
  const dates = [...new Set(usable.flatMap((m) => m.series.d.filter((x) => x > base)))].sort();
  const prev: (number | undefined)[] = usable.map((m) => {
    const i = indexOnOrBefore(m.series.d, base);
    return i >= 0 ? m.series.c[i] : undefined;
  });
  const pos = usable.map((m) => indexOnOrBefore(m.series.d, base) + 1);
  const returns = usable.map((m) => sessionReturns(m.series));
  const last = usable.map((m) => m.series.d[m.series.d.length - 1]);
  const d = [base];
  const v = [100];
  let level = 100;
  for (const date of dates) {
    let wSum = 0;
    let wRet = 0;
    const traded: [number, number][] = [];
    usable.forEach((m, k) => {
      const s = m.series;
      const today = s.d[pos[k]] === date ? s.c[pos[k]] : undefined;
      if (today !== undefined) traded.push([k, today]);
      const p = prev[k];
      if (p === undefined || date > last[k]) return; // not listed yet, or no longer trading
      const w = units[k] * p;
      wSum += w;
      if (today !== undefined) {
        const r = returns[k][pos[k]];
        if (r !== undefined) wRet += w * r;
      }
    });
    for (const [k, close] of traded) {
      prev[k] = close;
      pos[k] += 1;
    }
    if (wSum > 0) level *= 1 + wRet / wSum;
    d.push(date);
    v.push(Math.round(level * 100) / 100);
  }
  const total = usable.reduce((a, m) => a + m.mcap, 0);
  const top = usable
    .map((m) => ({ s: m.series.s, w: m.mcap / total }))
    .sort((a, b) => b.w - a.w)
    .slice(0, 3)
    .map((x) => ({ s: x.s, w: Math.round(x.w * 1000) / 1000 }));
  return { d, v, top };
}

/** Cumulative split ratio for splits strictly after `date` (e.g. 10 for a 10-for-1 split). */
export function splitFactorSince(splits: [string, number][] | undefined, date: string): number {
  if (!splits?.length) return 1;
  let f = 1;
  for (const [day, ratio] of splits) {
    if (day > date.slice(0, 10) && ratio > 0) f *= ratio;
  }
  return f;
}

/**
 * What to divide each snapshot's analyst targets by to put them on today's split-adjusted basis. Targets are
 * stored as published, so normally that is the ratio of the splits after the snapshot's date. The feed can switch
 * a few sessions early or late, though: Sandisk's target on 2026-11-19, the day before its 8-for-1 split, was
 * already 255.9 (2,047 the day before), and dividing it by 8 drew a dip to 32. So a snapshot within a week of a
 * split takes whichever side of it brings its target closest to the nearest one further away.
 */
export function targetSplitBasis(val: Pick<ValuationSeries, 'd' | 'tgt'>, splits: [string, number][] | undefined): number[] {
  const own = val.d.map((d) => splitFactorSince(splits, d));
  const big = (splits ?? []).filter(([, r]) => isShareSplit(r));
  if (!big.length) return own;
  const beside = val.d.map((d) => big.filter(([day]) => Math.abs(daysBetween(day, d)) <= 7));
  const known = val.d.flatMap((d, i) => (beside[i].length || !val.tgt[i] ? [] : [{ d, target: val.tgt[i]! / own[i] }]));
  return own.map((f, i) => {
    const t = val.tgt[i];
    if (!t || !beside[i].length || !known.length) return f;
    const ref = known.reduce((a, b) => (Math.abs(daysBetween(b.d, val.d[i])) < Math.abs(daysBetween(a.d, val.d[i])) ? b : a)).target;
    // The other side of each split near by: still to come for this date, or already behind it.
    const sides = [f, ...beside[i].map(([day, r]) => (day > val.d[i] ? f / r : f * r))];
    const off = (x: number) => Math.abs(Math.log(t / x / ref));
    return sides.reduce((a, b) => (off(b) < off(a) ? b : a));
  });
}

export interface ThesisPerformance {
  start?: string; // first trading day used
  base?: number; // split-adjusted base price
  last?: number;
  lastDate?: string;
  ret?: number; // return in the direction of the call (short = profit when price falls)
  marketRet?: number; // raw price change since the start
  benchRet?: number;
  excess?: number; // ret minus benchmark return (direction-adjusted)
  target?: number;
  stop?: number;
  upside?: number; // remaining move to target from the last price, in the direction of the call
  progress?: number; // share of the base->target move achieved (0..1+, may be negative)
  maxFavorable?: number;
  maxAdverse?: number;
  daysElapsed: number;
  daysTotal?: number;
  suggested?: ThesisStatus;
  suggestedOn?: string;
  splitFactor: number;
}

const DAY = 86400000;

export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b.slice(0, 10)) - Date.parse(a.slice(0, 10))) / DAY);
}

export function addMonths(date: string, months: number): string {
  const dt = new Date(date.slice(0, 10) + 'T00:00:00Z');
  const day = dt.getUTCDate();
  dt.setUTCMonth(dt.getUTCMonth() + months);
  if (dt.getUTCDate() !== day) dt.setUTCDate(0);
  return dt.toISOString().slice(0, 10);
}

/**
 * The day a thesis was opened, in the site's time zone (createdAt is a UTC timestamp: a view written at
 * 8:30pm in New York is stamped the next day), and the day its tracking starts from: the date of the base
 * price when there is one, since target and stop are checked against the closes after it.
 */
export function thesisDays(t: Pick<ThesisRecord, 'createdAt' | 'basePrice'>, timeZone?: string): { created: string; start: string } {
  const created = dayISO(t.createdAt, timeZone);
  return { created, start: t.basePrice?.date?.slice(0, 10) || created };
}

/** Performance of a price-tracked thesis. `today` is the evaluation date (defaults to the last price date). */
export function thesisPerformance(
  t: Pick<ThesisRecord, 'createdAt' | 'direction' | 'basePrice' | 'target' | 'stop' | 'horizonMonths' | 'targetDate' | 'status' | 'closed'>,
  series: PriceSeries | undefined,
  bench?: PriceSeries,
  today?: string,
  timeZone?: string,
): ThesisPerformance {
  const { created, start } = thesisDays(t, timeZone);
  const end = t.closed?.date?.slice(0, 10);
  const perf: ThesisPerformance = { daysElapsed: 0, splitFactor: 1 };
  const horizonEnd = t.targetDate || (t.horizonMonths ? addMonths(created, t.horizonMonths) : undefined);
  if (horizonEnd) perf.daysTotal = Math.max(1, daysBetween(created, horizonEnd));
  if (!series || !series.c.length) {
    perf.daysElapsed = Math.max(0, daysBetween(created, today || dayISO(new Date(), timeZone)));
    return perf;
  }
  const factor = splitFactorSince(series.splits, created);
  perf.splitFactor = factor;
  const startIdx = indexOnOrBefore(series.d, start);
  const firstIdx = startIdx >= 0 ? startIdx : 0;
  const lastIdx = end ? Math.max(firstIdx, indexOnOrBefore(series.d, end)) : series.c.length - 1;
  const sign = t.direction === 'short' ? -1 : 1;
  // The base price is as traded on its own date, often the session before the view was written: a split
  // between the two must be counted for it. Target and stop are entered at creation.
  const base = t.basePrice?.price ? t.basePrice.price / splitFactorSince(series.splits, start) : series.c[firstIdx];
  perf.base = base;
  perf.start = series.d[firstIdx];
  perf.last = series.c[lastIdx];
  perf.lastDate = series.d[lastIdx];
  perf.daysElapsed = Math.max(0, daysBetween(created, perf.lastDate));
  perf.marketRet = perf.last / base - 1;
  perf.ret = sign * perf.marketRet;
  if (t.target?.price) perf.target = t.target.price / factor;
  if (t.stop?.price) perf.stop = t.stop.price / factor;
  if (perf.target) {
    perf.upside = sign * (perf.target / perf.last - 1);
    const span = perf.target - base;
    if (Math.abs(span) > 1e-9) perf.progress = (perf.last - base) / span;
  }
  let maxF = 0;
  let maxA = 0;
  let hitTarget: string | undefined;
  let hitStop: string | undefined;
  for (let i = firstIdx + 1; i <= lastIdx; i++) {
    const close = series.c[i];
    const move = sign * (close / base - 1);
    if (move > maxF) maxF = move;
    if (move < maxA) maxA = move;
    // Levels are judged on closes after the base date, and never on a day before the view existed:
    // a base price dated earlier by hand must not report a target as hit before it was written.
    if (series.d[i] <= start || series.d[i] < created) continue;
    if (!hitTarget && perf.target && (sign > 0 ? close >= perf.target : close <= perf.target)) hitTarget = series.d[i];
    if (!hitStop && perf.stop && (sign > 0 ? close <= perf.stop : close >= perf.stop)) hitStop = series.d[i];
  }
  perf.maxFavorable = maxF;
  perf.maxAdverse = maxA;
  if (bench && bench.c.length) {
    const b0 = valueOnOrBefore(bench, perf.start!);
    const b1 = valueOnOrBefore(bench, perf.lastDate!);
    if (b0 && b1 && b0.close > 0) {
      perf.benchRet = b1.close / b0.close - 1;
      perf.excess = perf.ret - sign * perf.benchRet;
    }
  }
  if (t.status === 'active' && (t.direction === 'long' || t.direction === 'short')) {
    if (hitTarget && (!hitStop || hitTarget <= hitStop)) {
      perf.suggested = 'target-hit';
      perf.suggestedOn = hitTarget;
    } else if (hitStop) {
      perf.suggested = 'stopped';
      perf.suggestedOn = hitStop;
    } else if (horizonEnd && (today || perf.lastDate) > horizonEnd) {
      perf.suggested = 'expired';
      perf.suggestedOn = horizonEnd;
    }
  }
  return perf;
}

/** Expected return and payoff ratio from scenarios (probabilities normalized if they do not sum to 1). */
export function scenarioStats(
  scenarios: { price: number; prob?: number }[] | undefined,
  last: number | undefined,
  direction: 'long' | 'short' | string,
): { expected?: number; upside?: number; downside?: number; payoff?: number } {
  if (!scenarios?.length || !last) return {};
  const sign = direction === 'short' ? -1 : 1;
  const withProb = scenarios.filter((s) => s.prob && s.prob > 0);
  const total = withProb.reduce((a, s) => a + (s.prob || 0), 0);
  const moves = scenarios.map((s) => sign * (s.price / last - 1));
  const upside = Math.max(...moves);
  const downside = Math.min(...moves);
  const expected = total > 0 ? withProb.reduce((a, s) => a + ((s.prob || 0) / total) * sign * (s.price / last - 1), 0) : undefined;
  const payoff = downside < 0 ? upside / Math.abs(downside) : undefined;
  return { expected, upside, downside, payoff };
}
