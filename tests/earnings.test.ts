import { describe, expect, it } from 'vitest';
import { alignQuote, earningsMove, epsSurprise, impliedShares, parseValuationCsv, parseValuationSnapshots, rebaseValuation, revenueSurprise, smoothValuation, valuationNear } from '../src/lib/finance.ts';
import { dropCumulativeRevenue, dropDuplicateReports, dropLastYearsEstimate, earningsFlag, fixUnsplitRows, fmtEps, nextReport, onTodaysBasis, recentReports, reportTimeLabel, settleQuarters, upcomingReports, withMarketDates } from '../src/lib/earnings.ts';
import type { EarningsFile, PriceSeries, Quote, SiteData } from '../src/lib/types.ts';

const CSV = `date,pe,fpe,ev_ebitda,ps,mcap,tgt,tgt_hi,tgt_lo,analysts,rec
2026-10-13,30.5,22.1,,12,1e12,200,250,150,40,buy
2026-10-14,31,22.5,18,12.2,1e12,205,250,150,41,strong_buy
2026-10-15,-4,22.6,18.1,12.1,1e12,206,251,151,41,strong_buy
`;

describe('valuation history', () => {
  it('parses columns by name and blanks missing or negative multiples', () => {
    const v = parseValuationCsv(CSV);
    expect(v.d).toEqual(['2026-10-13', '2026-10-14', '2026-10-15']);
    expect(v.ev).toEqual([null, 18, 18.1]);
    expect(v.pe).toEqual([30.5, 31, null]);
    expect(v.rec[1]).toBe('strong_buy');
    expect(v.n[0]).toBe(40);
  });

  it('finds the snapshot nearest a date', () => {
    const v = parseValuationCsv(CSV);
    expect(valuationNear(v, '2026-10-14')).toBe(1);
    expect(valuationNear(v, '2026-10-11')).toBe(0); // the next snapshot, two days later
    expect(valuationNear(v, '2026-09-01')).toBe(-1); // before the history began
    expect(valuationNear(v, '2026-12-01')).toBe(2); // after: the latest one
    expect(valuationNear(undefined, '2026-10-14')).toBe(-1);
  });
});

describe('valuation on the close of each date', () => {
  // One billion shares and forward earnings of 5 a share throughout. The feed's snapshots were taken at
  // other prices than the close on three of the seven days.
  const closes = { d: ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10'], c: [100, 110, 121, 115, 120, 118, 125] };
  const seenAt = [100, 100, 130, 115, 120, 112, 125]; // the price the feed used: stale on day 2, live on days 3 and 6
  const csv = ['date,pe,fpe,ev_ebitda,ps,mcap,tgt,tgt_hi,tgt_lo,analysts,rec', ...closes.d.map((d, i) => `${d},${seenAt[i] / 4},${seenAt[i] / 5},,${seenAt[i] / 10},${seenAt[i] * 1e9},150,180,120,40,buy`)].join('\n');

  it('recovers the share count and rescales each multiple', () => {
    const snap = parseValuationSnapshots(csv);
    expect(snap.mcap[2]).toBe(130e9);
    expect(impliedShares(snap, closes).every((x) => x === 1e9)).toBe(true);
    const v = rebaseValuation(snap, closes);
    expect(v.fpe).toEqual(closes.c.map((c) => c / 5)); // 20, 22, 24.2, 23, 24, 23.6, 25
    expect(v.pe).toEqual(closes.c.map((c) => c / 4));
    expect(v.ps).toEqual(closes.c.map((c) => c / 10));
    expect(v.tgt).toEqual(closes.c.map(() => 150)); // analyst targets do not depend on the price
    expect('mcap' in v).toBe(false);
  });

  it('leaves short histories and wildly different snapshots alone', () => {
    const short = parseValuationSnapshots(csv.split('\n').slice(0, 4).join('\n'));
    expect(rebaseValuation(short, closes).fpe).toEqual([20, 20, 26]);
    const odd = parseValuationSnapshots(csv.replace(`${130 * 1e9}`, `${300 * 1e9}`)); // a market value that fits no close
    expect(rebaseValuation(odd, closes).fpe[2]).toBe(26);
  });

  it('aligns a quote taken at a live price with its close', () => {
    const q = alignQuote({ s: 'X', d: '2026-11-10', c: 125, r: {}, hi52: 130, lo52: 90, mcap: 130e9, mcapUsd: 130e9, fpe: 26, pe: 32.5 } as never, 1e9);
    expect([q.mcap, q.mcapUsd, q.fpe, q.pe]).toEqual([125e9, 125e9, 25, 31.25]);
    const same = { s: 'X', d: '2026-11-10', c: 125, r: {}, hi52: 130, lo52: 90, mcap: 400e9, fpe: 26 } as never;
    expect(alignQuote(same, 1e9)).toBe(same); // off by more than a quarter: not the same share count, left alone
    expect(alignQuote(same, null)).toBe(same);
  });
});

describe('curated earnings events', () => {
  const companies = { nvidia: { symbol: 'NVDA' }, meta: { symbol: 'META' }, samsung: { symbol: '005930.KS' }, micron: { symbol: 'MU' } };
  const quotes = { NVDA: { earn: '2026-11-17' }, MU: { earn: '2026-12-23', earnEst: true } } as never;
  const earnings = {
    META: { updatedAt: '2026-11-10', history: [{ date: '2026-10-21', epsActual: 3.83 }, { date: '2026-07-29', epsActual: 6.18 }] },
    '005930.KS': { updatedAt: '2026-11-10', history: [{ date: '2026-10-28', epsActual: 9500 }] },
  } as never;
  const ev = (id: string, company: string, start: string, tentative?: boolean) => ({ id, name: id, start, kind: 'earnings', companies: [company], ...(tentative ? { tentative } : {}) });

  it('take the date market data has, and stop being tentative once it is confirmed or past', () => {
    const out = withMarketDates(
      [ev('nvda', 'nvidia', '2026-11-18', true), ev('meta', 'meta', '2026-10-28', true), ev('mu', 'micron', '2026-12-22', true), { id: 'sc26', name: 'SC26', start: '2026-11-15', kind: 'conference', tentative: true }],
      companies,
      quotes,
      earnings,
    );
    expect(out.map((e) => [e.id, e.start, !!e.tentative])).toEqual([
      ['nvda', '2026-11-17', false],
      ['meta', '2026-10-21', false],
      ['mu', '2026-12-23', true], // the feed's date is itself an estimate
      ['sc26', '2026-11-15', true],
    ]);
  });

  it('keep a confirmed date against a one-day difference, and any date with nothing near it', () => {
    const out = withMarketDates([ev('samsung', 'samsung', '2026-10-29'), ev('old', 'meta', '2026-03-01', true)], companies, quotes, earnings);
    expect(out.map((e) => [e.start, !!e.tentative])).toEqual([['2026-10-29', false], ['2026-03-01', true]]);
  });
});

describe('EPS surprise', () => {
  it('is the gap to the estimate in percent', () => {
    expect(epsSurprise({ epsEst: 2.09, epsActual: 2.22 })).toBeCloseTo(6.22, 2);
    expect(epsSurprise({ epsEst: -0.26, epsActual: -0.22 })).toBeCloseTo(15.38, 2); // a smaller loss than expected
    expect(epsSurprise({ epsEst: 0.9, epsActual: 0.25 })).toBeCloseTo(-72.22, 2);
  });
  it('is blank when the two figures are plainly different measures', () => {
    expect(epsSurprise({ epsEst: 10.18, epsActual: -196.54 })).toBeUndefined(); // opposite signs
    expect(epsSurprise({ epsEst: 0.01, epsActual: 0.5 })).toBeUndefined(); // more than 200%
    expect(epsSurprise({ epsEst: 0, epsActual: 0.5 })).toBeUndefined();
    expect(epsSurprise({ epsActual: 0.5 })).toBeUndefined();
  });
});

describe('earnings reaction', () => {
  const s: PriceSeries = { s: 'X', d: ['2026-10-08', '2026-10-09', '2026-10-12', '2026-10-13', '2026-10-14'], c: [100, 102, 110, 111, 115], h: [], l: [] };

  it('spans the report day and the next session', () => {
    expect(earningsMove(s, '2026-10-09')).toBeCloseTo(0.1); // 100 -> 110
  });
  it('uses the first session after a weekend report', () => {
    expect(earningsMove(s, '2026-10-10')).toBeCloseTo(110 / 102 - 1);
  });
  it('uses the latest close while the second session is pending, and nothing before any session', () => {
    expect(earningsMove(s, '2026-10-14')).toBeCloseTo(115 / 111 - 1);
    expect(earningsMove(s, '2026-10-15')).toBeUndefined();
    expect(earningsMove(s, '2026-10-01')).toBeUndefined();
  });
  it('drops revenue surprises that look like a currency mismatch', () => {
    expect(revenueSurprise({ revEst: 100, revActual: 104 })).toBeCloseTo(0.04);
    expect(revenueSurprise({ revEst: 100, revActual: 3100 })).toBeUndefined();
    expect(revenueSurprise({ revEst: undefined, revActual: 5 })).toBeUndefined();
  });
});

describe('earnings calendar', () => {
  const company = (id: string, symbol: string, tier: 'core' | 'focus' | 'watch') => ({ id, name: id.toUpperCase(), symbol, tier, listing: 'listed', tickers: [{ symbol }] });
  const site = {
    companies: {
      nvda: company('nvda', 'NVDA', 'core'),
      tsmc: company('tsmc', '2330.TW', 'core'),
      small: company('small', 'SMLL', 'watch'),
      priv: { id: 'priv', name: 'Private', listing: 'private', tier: 'core', tickers: [] },
    },
  } as unknown as SiteData;
  const quote = (s: string, earn?: string, mcapUsd = 1e9): Quote => ({ s, d: '2026-10-13', c: 1, r: {}, earn, mcapUsd });
  const quotes: Record<string, Quote> = {
    NVDA: quote('NVDA', '2026-11-19', 4e12),
    '2330.TW': quote('2330.TW', '2026-10-15', 1e12),
    SMLL: quote('SMLL', '2026-10-15', 1e9),
  };
  const earnings: EarningsFile = {
    '2330.TW': {
      updatedAt: '2026-10-13',
      next: { date: '2026-10-16', time: 'bmo', epsEst: 17.5 },
      history: [{ date: '2026-07-17', epsEst: 15, epsActual: 15.4, surprise: 2.7 }],
    },
    SMLL: { updatedAt: '2026-10-13', history: [{ date: '2026-10-09', epsEst: 0.1, epsActual: 0.12, surprise: 20 }] },
  };

  it('lists upcoming reports, preferring the earnings feed date', () => {
    const up = upcomingReports(site, quotes, earnings, '2026-10-13', '2026-10-20');
    expect(up.map((u) => [u.symbol, u.date])).toEqual([
      ['SMLL', '2026-10-15'],
      ['2330.TW', '2026-10-16'],
    ]);
  });

  it('lists recent results, newest first', () => {
    const rec = recentReports(site, quotes, earnings, '2026-10-06', '2026-10-13');
    expect(rec.map((r) => r.symbol)).toEqual(['SMLL']);
  });

  it('flags views around a report', () => {
    expect(earningsFlag('SMLL', quotes.SMLL, earnings, '2026-10-13')?.kind).toBe('reported');
    expect(earningsFlag('2330.TW', quotes['2330.TW'], earnings, '2026-10-13')).toMatchObject({ kind: 'upcoming', date: '2026-10-16', days: 3 });
    expect(earningsFlag('NVDA', quotes.NVDA, earnings, '2026-10-13')).toBeUndefined(); // more than two weeks out
  });

  it('labels report times for US listings only', () => {
    expect(reportTimeLabel('NVDA', 'amc')).toBe('after the close');
    expect(reportTimeLabel('2330.TW', 'bmo')).toBeUndefined();
    expect(fmtEps(-0.054)).toBe('−0.054');
    expect(fmtEps(1.234)).toBe('1.23');
    expect(fmtEps(120252.05)).toBe('120,252'); // SK hynix's consensus, won
    expect(fmtEps(-54454)).toBe('−54,454');
    expect(fmtEps(999.5)).toBe('999.50');
  });
});

describe('valuation snapshots with a market value that fits no close', () => {
  // Shaped like Tokyo Electron after its 5-for-1 split: the history starts with one good snapshot, then for
  // seven sessions the feed's market value counted the old shares (a fifth of the real figure), and its
  // price/sales with it. P/E and EV/EBITDA were not affected.
  const d = Array.from({ length: 25 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`);
  const closes = { d, c: d.map((_, i) => 100 + i) };
  const bad = (i: number) => i >= 1 && i <= 7;
  const csv = ['date,pe,fpe,ev_ebitda,ps,mcap,tgt,tgt_hi,tgt_lo,analysts,rec', ...d.map((day, i) => {
    const c = closes.c[i];
    const mcap = bad(i) ? (c * 1e9) / 5 : c * 1e9;
    return `${day},${c / 4},${c / 5},${c / 3},${mcap / 1e10},${mcap},150,180,120,20,buy`;
  })].join('\n');

  it('blanks price/sales on those days and keeps the rest', () => {
    const v = rebaseValuation(parseValuationSnapshots(csv), closes);
    expect(v.ps.map((x) => x === null)).toEqual(d.map((_, i) => bad(i)));
    expect(v.ps[0]).toBe(10); // the good snapshot before them stays
    expect(v.pe).toEqual(closes.c.map((c) => c / 4));
    expect(v.ev).toEqual(closes.c.map((c) => Math.round((c / 3) * 1e4) / 1e4));
  });
});

describe('valuation snapshots around a split', () => {
  // Shaped like Sandisk's 8-for-1 split on 2026-11-20: split-adjusted closes, and on 11-19 the feed set the
  // old earnings per share against the new price (P/E 48.3 between 6.2 and 5.6).
  const closes = { d: ['2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-23'], c: [99.66, 97.03, 94.4, 79.24, 87.71], splits: [['2026-11-20', 8]] as [string, number][] };
  const csv = [
    'date,pe,fpe,ev_ebitda,ps,mcap,tgt,tgt_hi,tgt_lo,analysts,rec',
    '2026-11-17,6.37,2.76,5.11,3.92,113.4e9,2047.4,3000,870,24,buy',
    '2026-11-18,6.20,2.69,4.97,3.81,110.4e9,2047.4,3000,870,24,buy',
    '2026-11-19,48.28,20.90,4.83,3.71,107.5e9,255.9,375,108.75,24,buy',
    '2026-11-20,5.61,2.44,4.47,3.45,99.8e9,248.2,375,110,24,buy',
    '2026-11-23,6.20,2.70,4.95,3.81,110.4e9,248.2,375,110,24,buy',
  ].join('\n');

  it('blanks the multiples that mix the two bases and keeps the rest', () => {
    const v = rebaseValuation(parseValuationSnapshots(csv), closes);
    expect(v.pe[2]).toBeNull();
    expect(v.fpe[2]).toBeNull();
    expect(v.ps[2]).not.toBeNull(); // sales per share agree with the days around it
    expect(v.ev[2]).not.toBeNull();
    expect(v.pe.filter((x) => x === null)).toHaveLength(1);
  });

  it('leaves the same jump alone far from any split', () => {
    const v = rebaseValuation(parseValuationSnapshots(csv), { ...closes, splits: [['2026-06-01', 8]] });
    expect(v.pe[2]).not.toBeNull();
  });
});

describe('multiples that flip for a day', () => {
  const day = (i: number) => `2026-12-${String(i + 10).padStart(2, '0')}`;
  const val = (fpe: (number | null)[]) => ({ d: fpe.map((_, i) => day(i)), pe: fpe.map(() => null), fpe, ev: fpe, ps: fpe, tgt: fpe, hi: fpe, lo: fpe, n: fpe, rec: fpe.map(() => null) });
  const closes = (c: number[]) => ({ d: c.map((_, i) => day(i)), c });

  it('takes out a figure seen on one day only', () => {
    // Marvell's shape: a flat price, and earnings per share of 2, 2, 1, 2, 2.
    const v = smoothValuation(val([50, 50, 100, 50, 50]), closes([100, 100, 100, 100, 100]));
    expect(v.fpe).toEqual([50, 50, 50, 50, 50]);
    expect(v.tgt).toEqual([50, 50, 100, 50, 50]); // targets are not touched
  });

  it("keeps a day's share price move, which moves the multiple too", () => {
    // NVIDIA on 2026-11-20: the price fell for a day, the earnings behind the multiple did not change.
    const v = smoothValuation(val([15.7, 13.5, 15.5, 15.6]), closes([157, 135, 155, 156]));
    expect(v.fpe).toEqual([15.7, 13.5, 15.5, 15.6]);
  });

  it('shows new earnings at once and for good', () => {
    // MongoDB's shape in December 2026: a report turns a P/E of 440 into 180.
    const v = smoothValuation(val([441, 440, 180, 182]), closes([300, 300, 306, 309]));
    expect(v.fpe).toEqual([441, 440, 180, 182]);
    expect(smoothValuation(val([441, 440, 180]), closes([300, 300, 306])).fpe.at(-1)).toBe(180);
  });

  it('leaves gaps and days without a close alone', () => {
    expect(smoothValuation(val([60.8, 40.3, null, 39.8]), closes([100, 100, 100, 100])).fpe).toEqual([60.8, 40.3, null, 39.8]);
    expect(smoothValuation(val([50, 100, 50]), closes([100])).fpe).toEqual([50, 100, 50]);
  });
});

describe('earnings rows stored before a split', () => {
  // Shaped like Sandisk: checked on 2026-10-30, 8-for-1 split on 11-20.
  const rec = {
    updatedAt: '2026-10-30',
    checkedAt: '2026-10-30T01:23+00:00',
    history: [
      { date: '2026-10-29', epsActual: 49.52, epsEst: 46.4, revEst: 10.7e9 },
      { date: '2026-08-05', epsActual: 39.25, epsEst: 34.52, period: '2026-06-30' },
    ],
    next: { date: '2027-01-28', epsEst: 56 },
  };

  it('divides EPS by the splits after the check', () => {
    const out = onTodaysBasis(rec, [['2026-11-20', 8]]);
    expect(out.history.map((h) => [h.epsActual, h.epsEst])).toEqual([[6.19, 5.8], [4.90625, 4.315]]);
    expect(out.history[0].revEst).toBe(10.7e9); // revenue is not per share
    expect(out.next?.epsEst).toBe(7);
    expect(rec.history[0].epsActual).toBe(49.52); // the stored record is not changed
    expect(onTodaysBasis(rec, [['2026-11-20', 0.1]]).history[0].epsActual).toBeCloseTo(495.2); // a 1-for-10 consolidation
  });

  it('leaves splits before the check and other adjustments alone', () => {
    expect(onTodaysBasis(rec, [['2026-10-01', 8]])).toBe(rec);
    expect(onTodaysBasis(rec, [['2026-11-02', 1.086]])).toBe(rec); // a spin-off, not a split
    expect(onTodaysBasis(rec, undefined)).toBe(rec);
  });
});

describe('duplicate report rows', () => {
  // Shaped like Kioxia: the same results listed on 2026-10-29 (date only) and 11-06 (with quarter and revenue).
  const later = { date: '2026-11-06', epsActual: 836.03, epsEst: 1192.56, period: '2026-09-30', revActual: 2.48e12 };
  const earlier = { date: '2026-10-29', epsActual: 836.03, epsEst: 1192.56 };
  const before = { date: '2026-07-31', epsActual: 513.3, epsEst: 590.1, period: '2026-06-30' };

  it('keeps the row with details', () => {
    expect(dropDuplicateReports([later, earlier, before])).toEqual([later, before]);
  });

  it('otherwise keeps the earlier row, and leaves distinct or distant rows alone', () => {
    const bare = { date: '2026-11-06', epsActual: 836.03, epsEst: 1192.56 };
    expect(dropDuplicateReports([bare, earlier])).toEqual([earlier]);
    const distinct = [later, { ...earlier, epsActual: 836 }];
    expect(dropDuplicateReports(distinct)).toBe(distinct);
    const apart = [later, { ...earlier, date: '2026-10-20' }]; // 17 days apart
    expect(dropDuplicateReports(apart)).toBe(apart);
  });
});

describe('EPS left on the pre-split basis', () => {
  // Shaped like LS Electric: 5-for-1 split on 2026-04-13, and the next report's actual not divided by 5.
  const splits: [string, number][] = [['2026-04-13', 5]];
  const rows = [
    { date: '2026-08-14', epsActual: 790, epsEst: 832.4 },
    { date: '2026-05-14', epsActual: 4052, epsEst: 623.86 },
    { date: '2026-03-18', epsActual: 560.2, epsEst: 485.53 },
  ];

  it('divides an actual by the split', () => {
    expect(fixUnsplitRows(rows, splits).map((h) => h.epsActual)).toEqual([790, 810.4, 560.2]);
  });

  it('divides an estimate by the split', () => {
    // SoftBank: 4-for-1 on 2025-12-29. Its results swing too much to judge by; the estimates around it do not.
    const softbank = [
      { date: '2026-05-13', epsActual: 320.04, epsEst: 54.12 },
      { date: '2026-02-12', epsActual: 42.62, epsEst: 215 },
      { date: '2025-11-11', epsActual: 437.45, epsEst: 41.19 },
    ];
    expect(fixUnsplitRows(softbank, [['2025-12-29', 4]])[1]).toEqual({ date: '2026-02-12', epsActual: 42.62, epsEst: 53.75 });
    // SCREEN: the estimate is exactly twice the result after a 2-for-1 split.
    const screen = [{ date: '2026-07-28', epsActual: 55.47, epsEst: 111.18 }, { date: '2026-05-13', epsActual: 196, epsEst: 173.29 }];
    expect(fixUnsplitRows(screen, [['2026-03-30', 2]]).map((h) => h.epsEst)).toEqual([55.59, 173.29]);
  });

  it('divides a whole row from before the split', () => {
    const nittobo = [
      { date: '2026-05-12', epsActual: 36.58, epsEst: 20.19 },
      { date: '2026-02-05', epsActual: 155.1, epsEst: 152.29 },
      { date: '2025-05-09', epsActual: 18.77, epsEst: 15.58 },
    ];
    const out = fixUnsplitRows(nittobo, [['2026-06-29', 5]]);
    expect(out[1].epsActual).toBeCloseTo(31.02);
    expect(out[1].epsEst).toBeCloseTo(30.458);
    expect([out[0], out[2]]).toEqual([nittobo[0], nittobo[2]]);
    // Sumitomo Electric's March quarter is its strongest: two or three times its neighbours, no trace of the split.
    const season = [
      { date: '2026-07-31', epsActual: 21.29, epsEst: 21.72 },
      { date: '2026-05-12', epsActual: 61.64, epsEst: 45.06 },
      { date: '2026-02-03', epsActual: 25.41, epsEst: 20.95 },
    ];
    expect(fixUnsplitRows(season, [['2026-06-29', 4]])).toBe(season);
  });

  it('leaves real beats and misses, old splits and other adjustments alone', () => {
    // Twice the estimate after a 2-for-1 split, in line with the quarters around it: a real beat.
    const beat = [{ date: '2026-05-14', epsActual: 1.2, epsEst: 0.6 }, { date: '2026-02-14', epsActual: 1.1, epsEst: 1 }];
    expect(fixUnsplitRows(beat, [['2026-04-13', 2]])).toBe(beat);
    // An 8% beat on 30% growth after a 3-for-2 split.
    const small = [{ date: '2026-05-14', epsActual: 1.3, epsEst: 1.2 }, { date: '2026-02-14', epsActual: 1, epsEst: 1 }];
    expect(fixUnsplitRows(small, [['2026-04-13', 1.5]])).toBe(small);
    // Kioxia: 836 against 1,193 after a 3-for-1 split is a miss.
    const miss = [{ date: '2026-11-06', epsActual: 836.03, epsEst: 1192.56 }, { date: '2026-07-31', epsActual: 513.3, epsEst: 590.1 }];
    expect(fixUnsplitRows(miss, [['2026-09-29', 3]])).toBe(miss);
    expect(fixUnsplitRows(rows, [['2025-10-01', 5]])).toBe(rows); // more than 120 days before
    expect(fixUnsplitRows(rows, [['2026-04-13', 1.086]])).toBe(rows);
  });
});

describe("last year's estimate in the calendar", () => {
  // Shaped like Kioxia: the next report's "consensus" is the estimate of the same quarter a year before.
  const history = [{ date: '2026-11-06', epsActual: 836.03, epsEst: 1192.56 }, { date: '2026-02-12', epsActual: 54.14, epsEst: 58.93 }];
  const next = { date: '2027-01-28', epsEst: 58.93, epsN: 5, revEst: 2.6e12 };

  it('is no consensus for a Tokyo listing', () => {
    expect(dropLastYearsEstimate(next, history, '285A.T')).toEqual({ date: '2027-01-28', revEst: 2.6e12 });
    expect(dropLastYearsEstimate({ ...next, epsEst: 990 }, history, '285A.T')).toEqual({ ...next, epsEst: 990 });
  });

  it('can be a coincidence elsewhere', () => {
    expect(dropLastYearsEstimate(next, history, 'FIG')).toBe(next);
    expect(dropLastYearsEstimate(undefined, history, '285A.T')).toBeUndefined();
  });
});

describe('next report date', () => {
  const today = '2026-12-30';
  it("prefers the earnings record's date when it is current", () => {
    const rec = { next: { date: '2027-02-12', epsEst: 50 } };
    expect(nextReport(rec, { earn: '2027-02-09' }, today)).toEqual({ date: '2027-02-12', estimated: false, next: rec.next });
    expect(nextReport({ next: { date: '2026-11-01' } }, { earn: '2027-02-09', earnEst: true }, today)).toEqual({ date: '2027-02-09', estimated: true, next: undefined });
    expect(nextReport(undefined, undefined, today)).toBeUndefined();
    expect(nextReport(undefined, { earn: '2026-12-17' }, today)).toBeUndefined(); // a date that has passed
  });

  it('takes the date read later when a company moves its report', () => {
    // Kokusai (6525.T): 02-12 read on 2026-11-11, moved to 02-09 since.
    const rec = { next: { date: '2027-02-12', epsEst: 67.02, asOf: '2026-11-11' } };
    expect(nextReport(rec, { earn: '2027-02-09', d: '2026-12-29' }, today)).toEqual({ date: '2027-02-09', estimated: false, next: rec.next });
    // A record as fresh as the quote keeps its date.
    expect(nextReport({ next: { ...rec.next, asOf: '2026-12-30' } }, { earn: '2027-02-09', d: '2026-12-29' }, today)?.date).toBe('2027-02-12');
    // Dates a quarter apart are two different reports: the consensus does not carry over.
    expect(nextReport(rec, { earn: '2027-05-12', d: '2026-12-29' }, today)).toEqual({ date: '2027-05-12', estimated: false, next: undefined });
  });

  it("takes the quote's confirmed date over the record's projected one", () => {
    // Shaped like 7011.T: the record's 2027-02-03 was projected on 2026-11-10; the quote's 2027-02-10 is confirmed.
    const rec = { next: { date: '2027-02-03', estimated: true, epsEst: 20.64 } };
    const due = nextReport(rec, { earn: '2027-02-10' }, today);
    expect([due?.date, due?.estimated, due?.next?.epsEst]).toEqual(['2027-02-10', false, 20.64]);
    expect(nextReport(rec, { earn: '2027-02-10', earnEst: true }, today)?.date).toBe('2027-02-03');
  });
});

describe('which report a quarter belongs to', () => {
  // Shaped like NVIDIA: the 2026-11-17 row carried the quarter to Jul 31 and the revenue of the 08-26 row.
  const older = { date: '2026-08-26', epsActual: 2.22, epsEst: 2.09, period: '2026-07-31', revActual: 96.2e9 };
  const copied = { date: '2026-11-17', epsActual: 2.68, epsEst: 2.47, period: '2026-07-31', revActual: 96.2e9, revEst: 108.7e9 };

  it('drops a quarter copied from the previous report and keeps the EPS and the revenue consensus', () => {
    expect(settleQuarters([copied, older])).toEqual([{ date: '2026-11-17', epsActual: 2.68, epsEst: 2.47, revEst: 108.7e9 }, older]);
  });

  it('leaves rows with their own quarter alone', () => {
    const rows = [{ ...copied, period: '2026-10-31', revActual: 120e9 }, older];
    expect(settleQuarters(rows)).toBe(rows);
  });

  // Shaped like Inspur: the annual report on 04-11, the first quarter's on 04-30, both with the March quarter.
  const q1 = { date: '2026-04-30', epsActual: 0.4, epsEst: 0.25, period: '2026-03-31', revActual: 35.5e9 };
  const annual = { date: '2026-04-11', epsActual: 0.5, epsEst: 0.51, period: '2026-03-31', revActual: 35.5e9 };

  it('gives the March quarter to the report of the first quarter, not to the annual report before it', () => {
    const bare = { date: '2026-04-11', epsActual: 0.5, epsEst: 0.51 };
    expect(settleQuarters([q1, annual])).toEqual([q1, bare]);
    // Also when the first quarter's row lost it (TBEA, 600089.SS).
    expect(settleQuarters([{ date: '2026-04-30', epsActual: 0.4, epsEst: 0.25 }, annual])).toEqual([q1, bare]);
  });

  it('keeps the year-end quarter of an annual report late in April', () => {
    const rows = [q1, { ...annual, date: '2026-04-25', period: '2025-12-31', revActual: 41e9 }]; // 115 days
    expect(settleQuarters(rows)).toBe(rows);
  });

  it('drops a quarter that ended too long before the report', () => {
    // Hygon (688041.SS): the June quarter on the report of 2025-10-15.
    const hygon = [{ date: '2025-10-15', epsActual: 0.32, period: '2025-06-30', revActual: 3.06e9 }];
    expect(settleQuarters(hygon)).toEqual([{ date: '2025-10-15', epsActual: 0.32 }]);
  });

  it('does not move a quarter between ordinary reports', () => {
    // A February report and an April one whose revenue is not posted yet.
    const rows = [{ date: '2026-04-05', epsActual: 1.1 }, { date: '2026-02-26', epsActual: 1, period: '2025-12-31', revActual: 5e9 }];
    expect(settleQuarters(rows)).toBe(rows);
  });
});

describe('nine months given as one quarter', () => {
  const rows = (values: number[]) =>
    values.map((revActual, i) => ({ date: `2026-0${i + 1}-15`, epsActual: 1, period: ['2025-06-30', '2025-09-30', '2025-12-31', '2026-03-31', '2026-06-30'][i], revActual })).reverse();

  it('drops that figure and the one left over for the next quarter', () => {
    const kioxia = dropCumulativeRevenue(rows([342.8e9, 448.35e9, 1334.78e9, 211.71e9, 1767.12e9]));
    expect(kioxia.map((h) => h.revActual)).toEqual([1767.12e9, undefined, undefined, 448.35e9, 342.8e9]);
    expect(kioxia[1].period).toBe('2026-03-31');
  });

  it('leaves seasonal businesses alone', () => {
    for (const values of [
      [3.28e9, 3.96e9, 7.75e9, 3.83e9, 3.88e9], // Intuit, tax season
      [127e6, 171e6, 314e6, 114e6, 230e6], // WeRide, a strong fourth quarter
      [150e6, 70e6, 150e6, 70e6, 150e6], // Centrus, lumpy deliveries
      [13e9, 8.7e9, 28.4e9, 10.4e9, 10e9], // Galaxy, trading volume
    ]) {
      const h = rows(values);
      expect(dropCumulativeRevenue(h)).toBe(h);
    }
  });
});

describe('revenue from the company\'s own filings', async () => {
  const { fillFiledRevenue } = await import('../src/lib/earnings.ts');
  const { filedQuarters } = await import('../scripts/lib/kpis.ts');
  // Apple's shape at the end of December 2026: the September quarter is in the 10-K, not yet at Yahoo.
  const rows = [
    { date: '2026-11-02', epsActual: 2.1, epsEst: 2.05, revEst: 113.35e9 },
    { date: '2026-07-30', epsActual: 2.02, revActual: 109.417e9, period: '2026-06-30' },
    { date: '2026-04-30', epsActual: 1.9, revActual: 104e9, period: '2026-03-31' },
  ];
  const filed = [
    { end: '2026-03-28', value: 104.02e9 },
    { end: '2026-06-27', value: 109.417e9 },
    { end: '2026-09-26', value: 114.48e9 },
  ];

  it('fills the newest quarter when the earlier ones agree', () => {
    const out = fillFiledRevenue(rows, filed);
    expect(out[0]).toMatchObject({ date: '2026-11-02', period: '2026-09-26', revActual: 114.48e9, revEst: 113.35e9 });
    expect(out.slice(1)).toEqual(rows.slice(1));
  });

  it('leaves a company alone whose filed line is another measure, or that cannot be compared', () => {
    const narrower = filed.map((q) => ({ ...q, value: q.value * 0.9 })); // NetApp files 0.9 of what the feed reports
    expect(fillFiledRevenue(rows, narrower)).toBe(rows);
    expect(fillFiledRevenue([rows[0]], filed)).toEqual([rows[0]]); // no earlier quarter to compare
    expect(fillFiledRevenue(rows, [])).toBe(rows);
  });

  it('never gives a report a quarter another row has, or one that ended long before it', () => {
    expect(fillFiledRevenue(rows, filed.slice(0, 2))).toBe(rows); // the September quarter is not filed yet
    const late = [{ date: '2027-01-20', epsActual: 1 }, ...rows.slice(1)];
    expect(fillFiledRevenue(late, filed)).toEqual(late); // Sep 26 is 116 days before Jan 20
  });

  it('adds up three monthly reports for a Taiwan listing', () => {
    const months = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10'].map((month, i) => ({ month, revenue: 100 + i }));
    const data = { sec: new Map(), tw: new Map([['2317', months]]) };
    expect(filedQuarters('2317.TW', data)).toEqual([{ end: '2026-09-30', value: 101 + 102 + 103 }]); // June alone is no quarter
    expect(filedQuarters('AAPL', data)).toEqual([]);
  });
});

describe('a consensus that belonged to the next quarter', async () => {
  const { dropRolledEstimates } = await import('../src/lib/earnings.ts');
  it('is dropped when it is far from the result and close to the next consensus', () => {
    // CoreWeave, November 2026.
    const rows = [{ date: '2026-11-10', epsActual: -1.27, epsEst: -1.55, revEst: 4.697e9, revActual: 3.661e9 }];
    expect(dropRolledEstimates(rows, { revEst: 4.845e9 })[0]).toEqual({ date: '2026-11-10', epsActual: -1.27, epsEst: -1.55, revActual: 3.661e9 });
    expect(dropRolledEstimates(rows, undefined)).toEqual(rows);
  });
  it('is kept for a real beat, and for a business whose quarters are alike', () => {
    const vertiv = [{ date: '2026-10-28', revEst: 3.762e9, revActual: 4.313e9 }]; // beat by 15%, next quarter 4.49B
    expect(dropRolledEstimates(vertiv, { revEst: 4.489e9 })).toEqual(vertiv);
    const vicor = [{ date: '2026-10-20', revEst: 0.187e9, revActual: 0.197e9 }]; // next quarter's consensus is the same
    expect(dropRolledEstimates(vicor, { revEst: 0.189e9 })).toEqual(vicor);
  });
});
