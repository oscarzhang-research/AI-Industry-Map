// Display formatting. Pure functions; safe in Node tests.

const nf = (opts: Intl.NumberFormatOptions) => new Intl.NumberFormat('en-US', opts);
const pct1 = nf({ style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: 'exceptZero' });
const pct0 = nf({ style: 'percent', maximumFractionDigits: 0, signDisplay: 'exceptZero' });

export function fmtPct(x: number | undefined | null, digits: 0 | 1 = 1): string {
  if (x === undefined || x === null || !Number.isFinite(x)) return '—';
  if (digits === 1 && Math.abs(x) >= 10) return pct0.format(x); // +1,234% is noise at one decimal
  return (digits === 0 ? pct0 : pct1).format(x).replace('-', '−');
}

export function dirClass(x: number | undefined | null): 'up' | 'down' | 'flat' {
  if (x === undefined || x === null || !Number.isFinite(x) || Math.abs(x) < 0.0005) return 'flat';
  return x > 0 ? 'up' : 'down';
}

const CCY_SYMBOL: Record<string, string> = {
  USD: '$', EUR: '€', GBP: '£', JPY: '¥', CNY: '¥', HKD: 'HK$', TWD: 'NT$', KRW: '₩', CHF: 'CHF ', DKK: 'DKK ',
  AUD: 'A$', CAD: 'C$', SEK: 'SEK ',
};

/**
 * A currency prefix for a three-letter code, and nothing for anything else. Codes arrive from the market
 * data feed and these strings end up inside chart tooltips, which are HTML: a value that is not a plain
 * code must never be printed.
 */
function ccySymbol(ccy: string | undefined): string {
  if (!ccy || !/^[A-Za-z]{3}$/.test(ccy)) return '';
  const code = ccy.toUpperCase();
  return CCY_SYMBOL[code] ?? `${code} `;
}

/**
 * London listings are quoted in pence: Yahoo's code for them is GBp (or GBX). Rolls-Royce's close of 1502.2 is
 * 1,502p, not £1,502. Market values stay in pounds, so fmtCompact keeps the £.
 */
export function isPence(ccy: string | undefined): boolean {
  return ccy === 'GBp' || ccy?.toUpperCase() === 'GBX';
}

/** The currency a listing is quoted in: pence for a London listing recorded in pounds. */
export function quotedIn(symbol: string | undefined, ccy: string | undefined): string | undefined {
  return symbol?.endsWith('.L') && ccy === 'GBP' ? 'GBp' : ccy;
}

export function fmtPrice(x: number | undefined | null, ccy?: string): string {
  if (x === undefined || x === null || !Number.isFinite(x)) return '—';
  const pence = isPence(ccy);
  const sym = pence ? '' : ccySymbol(ccy);
  const unit = pence ? 'p' : '';
  const abs = Math.abs(x);
  if (abs === 0) return `${sym}0${unit}`;
  const digits = abs >= 1000 ? 0 : abs >= 1 ? 2 : 3;
  return `${sym}${nf({ minimumFractionDigits: digits, maximumFractionDigits: digits }).format(x)}${unit}`;
}

/** Compact money in a currency: $1.23T, $845B, ₩1,095T. */
export function fmtCompact(x: number | undefined | null, ccy = 'USD'): string {
  if (x === undefined || x === null || !Number.isFinite(x)) return '—';
  const sym = ccySymbol(ccy);
  const abs = Math.abs(x);
  const units: [number, string][] = [
    [1e12, 'T'],
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ];
  for (const [v, u] of units) {
    if (abs >= v) {
      const n = x / v;
      const digits = Math.abs(n) >= 100 ? 0 : Math.abs(n) >= 10 ? 1 : 2;
      return `${sym}${n.toFixed(digits)}${u}`;
    }
  }
  return `${sym}${x.toFixed(0)}`;
}

export function fmtMultiple(x: number | undefined | null): string {
  if (x === undefined || x === null || !Number.isFinite(x) || x <= 0) return '—';
  return `${x >= 100 ? x.toFixed(0) : x.toFixed(1)}×`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Oct 9, 2026" from an ISO date or datetime (calendar date, no timezone shift). */
/** "Oct 9, 2026" for a day, or for a moment (a timestamp): its day in the site's time zone, not in UTC. */
export function fmtDate(iso: string | undefined | null, withYear = true): string {
  if (!iso) return '—';
  const [y, m, d] = (/^\d{4}-\d{2}-\d{2}T/.test(iso) ? dayISO(iso) : iso.slice(0, 10)).split('-').map(Number);
  if (!y || !m || !d) return iso.replace(/[^\w\s,.:/+-]/g, ''); // not a date: print it, but only plain characters
  return withYear ? `${MONTHS[m - 1]} ${d}, ${y}` : `${MONTHS[m - 1]} ${d}`;
}

export function fmtMonth(iso: string): string {
  const [y, m] = iso.slice(0, 7).split('-').map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

/** "Oct 9, 2026, 5:41 PM ET" for timestamps, in the site timezone. */
export function fmtDateTime(iso: string | undefined | null, timeZone = 'America/New_York'): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  const s = new Intl.DateTimeFormat('en-US', {
    timeZone,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(dt);
  const tz = timeZone === 'America/New_York' ? 'ET' : timeZone;
  return `${s} ${tz}`;
}

export function relativeDays(iso: string, today = new Date().toISOString().slice(0, 10)): string {
  const days = Math.round((Date.parse(iso.slice(0, 10)) - Date.parse(today)) / 86400000);
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  const n = Math.abs(days);
  // Weeks between six and twelve of them: calling 45 days "2 months" puts a date two weeks off.
  const span = n < 45 ? `${n} days` : n < 84 ? `${Math.round(n / 7)} weeks` : n < 730 ? `${Math.round(n / 30.44)} months` : `${Math.round(n / 365.25)} years`;
  return days > 0 ? `in ${span}` : `${span} ago`;
}

export function todayISO(timeZone = 'America/New_York'): string {
  return dayISO(new Date(), timeZone);
}

/** The calendar day of a moment in a time zone. A bare date (YYYY-MM-DD) is a day already and is kept as written. */
export function dayISO(at: Date | string, timeZone = 'America/New_York'): string {
  if (typeof at === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(at)) return at;
  const d = typeof at === 'string' ? new Date(at) : at;
  if (Number.isNaN(d.getTime())) return String(at).slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); // en-CA formats as YYYY-MM-DD
}

export function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n} ${n === 1 ? word : pluralWord}`;
}

export const DIRECTION_LABEL = { long: 'Long', short: 'Short', neutral: 'Neutral', watch: 'Watching' } as const;
export const STATUS_LABEL: Record<string, string> = {
  active: 'Active',
  'target-hit': 'Target hit',
  stopped: 'Stopped out',
  invalidated: 'Invalidated',
  expired: 'Expired',
  closed: 'Closed',
  withdrawn: 'Withdrawn',
};
export const POSITION_LABEL = { upstream: 'Upstream', midstream: 'Midstream', downstream: 'Downstream' } as const;
export const TIER_LABEL = { core: 'Core', focus: 'Focus', watch: 'Watchlist' } as const;
export const LAYER_CODE: Record<string, string> = { energy: 'L1', chips: 'L2', infrastructure: 'L3', models: 'L4', applications: 'L5' };
