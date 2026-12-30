import { describe, expect, it } from 'vitest';
import { addMonths, basketIndex, capWeightIndex, computeQuote, computeReturns, parsePriceCsv, scenarioStats, splitFactorSince, targetSplitBasis, thesisDays, thesisPerformance } from '../src/lib/finance.ts';
import type { PriceSeries, ThesisRecord } from '../src/lib/types.ts';

function series(points: [string, number][], splits?: [string, number][]): PriceSeries {
  return { s: 'TEST', d: points.map((p) => p[0]), c: points.map((p) => p[1]), h: points.map((p) => p[1]), l: points.map((p) => p[1]), splits };
}

const base: Pick<ThesisRecord, 'createdAt' | 'direction' | 'basePrice' | 'target' | 'stop' | 'horizonMonths' | 'targetDate' | 'status' | 'closed'> = {
  createdAt: '2026-01-05T14:00:00.000Z',
  direction: 'long',
  status: 'active',
};

describe('parsePriceCsv', () => {
  it('reads rows and skips missing or non-positive closes', () => {
    const s = parsePriceCsv('X', 'date,close,high,low\n2026-01-02,10,11,9\n2026-01-05,,1,1\n2026-01-06,0,1,1\n2026-01-07,12,,\n');
    expect(s.d).toEqual(['2026-01-02', '2026-01-07']);
    expect(s.c).toEqual([10, 12]);
    expect(s.h).toEqual([11, 12]); // a missing high falls back to the close
  });
});

describe('computeReturns', () => {
  it('measures YTD from the last close of the previous year', () => {
    const s = series([
      ['2022-12-30', 50],
      ['2025-12-30', 90],
      ['2025-12-31', 100],
      ['2026-01-02', 105],
      ['2026-01-05', 110],
    ]);
    const r = computeReturns(s);
    expect(r.ytd).toBeCloseTo(0.1);
    expect(r.d1).toBeCloseTo(110 / 105 - 1);
    expect(r.ai).toBeCloseTo(110 / 50 - 1);
  });
});

describe('basketIndex', () => {
  it('averages daily returns and ignores a bad tick that reverses', () => {
    const a = series([
      ['2026-01-01', 100],
      ['2026-01-02', 110],
      ['2026-01-05', 110],
      ['2026-01-06', 110],
    ]);
    const b = series([
      ['2026-01-01', 50],
      ['2026-01-02', 50],
      ['2026-01-05', 500], // +900% and back the next day: a bad tick, both days skipped
      ['2026-01-06', 50],
    ]);
    const idx = basketIndex([a, b], '2026-01-01');
    expect(idx.d).toEqual(['2026-01-01', '2026-01-02', '2026-01-05', '2026-01-06']);
    expect(idx.v[1]).toBeCloseTo(105);
    expect(idx.v[2]).toBeCloseTo(105);
    expect(idx.v[3]).toBeCloseTo(105);
  });

  it('counts a large move that holds, and one on the last bar', () => {
    // Shaped like Navitas on 2025-05-22: +164% and higher again the next day.
    const jump = series([
      ['2026-01-01', 1],
      ['2026-01-02', 2.64],
      ['2026-01-05', 2.31],
    ]);
    const idx = basketIndex([jump], '2026-01-01');
    expect(idx.v[1]).toBeCloseTo(264);
    expect(idx.v[2]).toBeCloseTo(231);
    const last = basketIndex([series([['2026-01-01', 10], ['2026-01-02', 18.6]])], '2026-01-01'); // Innodata +86%, last bar
    expect(last.v[1]).toBeCloseTo(186);
  });
});

describe('capWeightIndex', () => {
  it('tracks the combined market value when membership is fixed', () => {
    const a = series([
      ['2026-01-01', 10],
      ['2026-01-02', 11],
      ['2026-01-05', 12.1],
    ]);
    const b = series([
      ['2026-01-01', 20],
      ['2026-01-02', 18],
      ['2026-01-05', 18],
    ]);
    // Today: A is worth 121 (10 units at 12.1), B 180 (10 units at 18). At the base both held 10 units: 100 + 200.
    const idx = capWeightIndex([{ series: a, mcap: 121 }, { series: b, mcap: 180 }], '2026-01-01');
    expect(idx.v[1]).toBeCloseTo((110 + 180) / 3, 1);
    expect(idx.v[2]).toBeCloseTo((121 + 180) / 3, 1);
    expect(idx.top[0]).toEqual({ s: 'TEST', w: 0.598 });
  });

  it('adds a newly listed company without moving the level', () => {
    const a = series([
      ['2026-01-01', 10],
      ['2026-01-02', 10],
      ['2026-01-05', 11],
    ]);
    const ipo = series([
      ['2026-01-02', 50],
      ['2026-01-05', 50],
    ]);
    const idx = capWeightIndex([{ series: a, mcap: 110 }, { series: ipo, mcap: 10000 }], '2026-01-01');
    expect(idx.v[1]).toBeCloseTo(100); // the IPO day only sets its starting price
    // Next day: A +10% with weight 100, the IPO flat with weight 10000.
    expect(idx.v[2]).toBeCloseTo(100 * (1 + (100 * 0.1) / (100 + 10000)), 2);
  });

  it('counts a large move that holds and skips a bad tick that reverses', () => {
    const jump = series([
      ['2026-01-01', 10],
      ['2026-01-02', 18.8], // +88%, and it holds (like 9880.HK on 2024-03-06)
      ['2026-01-05', 18.9],
    ]);
    const tick = series([
      ['2026-01-01', 10],
      ['2026-01-02', 1], // -90% for a day
      ['2026-01-05', 10],
    ]);
    const idx = capWeightIndex([{ series: jump, mcap: 189 }, { series: tick, mcap: 100 }], '2026-01-01');
    // Equal weights at the base (both 100): +88% on half the weight; the bad tick counts as no change.
    expect(idx.v[1]).toBeCloseTo(144);
    expect(idx.v[2]).toBeCloseTo(144 * (1 + (188 * (18.9 / 18.8 - 1)) / (188 + 10)), 1);
  });

  it('counts a member that does not trade on a day as unchanged', () => {
    const us = series([
      ['2026-01-01', 10],
      ['2026-01-02', 11],
    ]);
    const asia = series([
      ['2026-01-01', 10],
      ['2026-01-05', 10],
    ]);
    const idx = capWeightIndex([{ series: us, mcap: 110 }, { series: asia, mcap: 100 }], '2026-01-01');
    expect(idx.d).toEqual(['2026-01-01', '2026-01-02', '2026-01-05']);
    expect(idx.v[1]).toBeCloseTo(105); // +10% on half the weight
  });
});

describe('returns left out of the indices', () => {
  const quiet = (n: number, from = 5) => Array.from({ length: n }, (_, i) => [`2026-01-${String(from + i).padStart(2, '0')}`, 100] as [string, number]);
  const others = Array.from({ length: 9 }, () => series(quiet(8)));

  it('takes out a bad tick that lasts more than a day', () => {
    // Ten times the price for two days, then back: the basket must not move for good.
    const bad = series([['2026-01-05', 100], ['2026-01-06', 1000], ['2026-01-07', 1000], ['2026-01-08', 101], ['2026-01-09', 101], ['2026-01-10', 101], ['2026-01-11', 101], ['2026-01-12', 101]]);
    expect(basketIndex([bad, ...others], '2026-01-05').v.at(-1)).toBe(100);
    expect(capWeightIndex([bad, ...others].map((x) => ({ series: x, mcap: 100 })), '2026-01-05').v.at(-1)).toBeCloseTo(100, 0);
  });

  it('takes out a close not yet adjusted for a split recorded that day, and keeps a real fall', () => {
    const points: [string, number][] = [['2026-01-05', 100], ['2026-01-06', 100], ['2026-01-07', 12.6]];
    expect(basketIndex([series(points, [['2026-01-07', 8]]), ...others], '2026-01-05').v.at(-1)).toBe(100);
    expect(basketIndex([series(points), ...others], '2026-01-05').v.at(-1)).toBeCloseTo(91.26, 1);
  });
});

describe('quote target', () => {
  const s = series([['2026-12-28', 160], ['2026-12-29', 161]]);
  it('shows a target within three times the price either way', () => {
    expect(computeQuote(s, { targetMean: 300, analysts: 12 }, {})?.tgt).toBe(300);
    expect(computeQuote(s, { targetMean: 60 }, {})?.tgt).toBe(60);
  });
  it('labels a London listing without fundamentals as pence', () => {
    // RELX (REL.L): no fundamentals, recorded as GBP, closes at 3361 (pence).
    const relx = { ...series([['2026-12-29', 3361]]), s: 'REL.L' };
    expect(computeQuote(relx, undefined, {}, 'GBP')?.ccy).toBe('GBp');
    expect(computeQuote(s, undefined, {}, 'GBP')?.ccy).toBe('GBP');
    expect(computeQuote(relx, { currency: 'GBp' }, {}, 'GBP')?.ccy).toBe('GBp');
  });

  it('keeps a target far above a share price that fell, away from splits', () => {
    // Shaped like 300502.SZ: a mean target of 559.8 against a close of 161 after a long fall.
    expect(computeQuote(s, { targetMean: 559.8, analysts: 12 }, {})?.tgt).toBe(559.8);
    expect(computeQuote({ ...s, splits: [['2026-06-11', 4]] }, { targetMean: 559.8 }, {})?.tgt).toBe(559.8);
  });

  it('drops a target on the wrong side of a recent split', () => {
    const q = computeQuote({ ...s, splits: [['2026-12-28', 8]] }, { targetMean: 1600, analysts: 12 }, {});
    expect(q?.tgt).toBeUndefined();
    expect(q?.tgtN).toBe(12);
    // Already on the new share count while the price is not, before the split is on record.
    expect(computeQuote(s, { targetMean: 25 }, {})?.tgt).toBeUndefined();
  });
});

describe('analyst targets across a split', () => {
  // Shaped like Sandisk's 8-for-1 split on 2026-11-20: the feed already showed the new target on 11-19.
  const splits: [string, number][] = [['2026-11-20', 8]];
  const d = ['2026-11-10', '2026-11-18', '2026-11-19', '2026-11-20', '2026-12-01'];

  it('leaves a target that is already on the new basis as it is', () => {
    expect(targetSplitBasis({ d, tgt: [2040, 2047.4, 255.9, 248.2, 247.1] }, splits)).toEqual([8, 8, 1, 1, 1]);
  });

  it('divides a target still on the old basis after the split, and only that one', () => {
    expect(targetSplitBasis({ d, tgt: [2040, 2047.4, 2047.4, 2047.4, 247.1] }, splits)).toEqual([8, 8, 8, 8, 1]);
    // On the evening of the split nothing later is known: the earlier targets decide.
    expect(targetSplitBasis({ d: d.slice(0, 4), tgt: [2040, 2047.4, 2047.4, 2047.4] }, splits)).toEqual([8, 8, 8, 8]);
  });

  it('divides pre-split targets by the split, including a target change on the day', () => {
    expect(targetSplitBasis({ d, tgt: [2047.4, 2047.4, 2100, 248.2, 247.1] }, splits)).toEqual([8, 8, 8, 1, 1]);
    expect(targetSplitBasis({ d, tgt: [2047.4, null, 2047.4, 255.9, 247.1] }, splits)).toEqual([8, 8, 8, 1, 1]);
    expect(targetSplitBasis({ d, tgt: [2047.4, 2047.4, 255.9, 248.2, 247.1] }, undefined)).toEqual([1, 1, 1, 1, 1]);
  });
});

describe('splits', () => {
  it('multiplies ratios of splits after the date', () => {
    expect(splitFactorSince([['2024-06-10', 10]], '2024-01-01')).toBe(10);
    expect(splitFactorSince([['2024-06-10', 10]], '2024-06-10')).toBe(1);
    expect(splitFactorSince(undefined, '2024-01-01')).toBe(1);
  });
});

describe('thesisPerformance', () => {
  const s = series([
    ['2026-01-02', 100],
    ['2026-01-05', 100],
    ['2026-01-06', 104],
    ['2026-01-07', 121],
    ['2026-01-08', 115],
  ]);

  it('never reports a level as hit on a day before the view was written', () => {
    // The base price is dated a month before the view; the stock crossed the target in between.
    const early = series([
      ['2026-09-01', 100],
      ['2026-09-02', 130],
      ['2026-09-30', 110],
      ['2026-10-01', 112],
      ['2026-10-02', 114],
    ]);
    const view = { ...base, createdAt: '2026-10-01T15:00:00Z', basePrice: { price: 100, date: '2026-09-01' }, target: { price: 120 } };
    expect(thesisPerformance(view, early).suggested).toBeUndefined();
    // A close on or after the day it was written still counts.
    const later = series([
      ['2026-09-01', 100],
      ['2026-09-30', 110],
      ['2026-10-01', 121],
    ]);
    expect(thesisPerformance(view, later)).toMatchObject({ suggested: 'target-hit', suggestedOn: '2026-10-01' });
  });

  it('scores a long from the base price and suggests target hit on the first close above it', () => {
    const p = thesisPerformance({ ...base, basePrice: { price: 100 }, target: { price: 120 }, stop: { price: 90 } }, s);
    expect(p.ret).toBeCloseTo(0.15);
    expect(p.progress).toBeCloseTo(0.75);
    expect(p.maxFavorable).toBeCloseTo(0.21);
    expect(p.suggested).toBe('target-hit');
    expect(p.suggestedOn).toBe('2026-01-07');
  });

  it('signs a short so a falling price is a gain', () => {
    const down = series([
      ['2026-01-05', 100],
      ['2026-01-06', 80],
    ]);
    const p = thesisPerformance({ ...base, direction: 'short', basePrice: { price: 100 }, stop: { price: 110 } }, down);
    expect(p.ret).toBeCloseTo(0.2);
    expect(p.marketRet).toBeCloseTo(-0.2);
    expect(p.suggested).toBeUndefined();
  });

  it('subtracts the benchmark for excess return', () => {
    const bench = series([
      ['2026-01-05', 1000],
      ['2026-01-08', 1050],
    ]);
    const p = thesisPerformance({ ...base, basePrice: { price: 100 } }, s, bench);
    expect(p.benchRet).toBeCloseTo(0.05);
    expect(p.excess).toBeCloseTo(0.1);
  });

  it('adjusts a base price written before a split', () => {
    // A 10-for-1 split after the view opened: the series is already split-adjusted.
    const adj = series(
      [
        ['2026-01-05', 10],
        ['2026-03-02', 12],
      ],
      [['2026-02-01', 10]],
    );
    const p = thesisPerformance({ ...base, basePrice: { price: 100 }, target: { price: 150 } }, adj);
    expect(p.splitFactor).toBe(10);
    expect(p.base).toBeCloseTo(10);
    expect(p.target).toBeCloseTo(15);
    expect(p.ret).toBeCloseTo(0.2);
  });

  it('counts a split between the base price date and the day the view was written', () => {
    // A 10-for-1 split on 06-10; the view is opened that morning with the 06-09 close as traded, 1010.
    const adj = series(
      [
        ['2026-06-08', 100],
        ['2026-06-09', 101],
        ['2026-06-10', 102],
        ['2026-06-11', 103],
      ],
      [['2026-06-10', 10]],
    );
    const p = thesisPerformance({ ...base, createdAt: '2026-06-10T14:00:00.000Z', basePrice: { price: 1010, date: '2026-06-09' }, target: { price: 120 } }, adj);
    expect(p.base).toBeCloseTo(101);
    expect(p.ret).toBeCloseTo(103 / 101 - 1);
    expect(p.target).toBe(120); // entered after the split
  });

  it('suggests expiry once the horizon has passed', () => {
    const p = thesisPerformance({ ...base, basePrice: { price: 100 }, horizonMonths: 1 }, s, undefined, '2026-03-01');
    expect(p.suggested).toBe('expired');
    expect(p.suggestedOn).toBe(addMonths('2026-01-05', 1));
  });

  it('starts a view written in the New York evening on that day, not the next UTC day', () => {
    const eve = series([
      ['2026-12-29', 99],
      ['2026-12-30', 100],
      ['2026-12-31', 106],
      ['2027-01-04', 104],
    ]);
    const bench = series([
      ['2026-12-30', 1000],
      ['2026-12-31', 1100],
      ['2027-01-04', 1100],
    ]);
    // 8:30pm in New York on Dec 30; the editor stores the UTC time.
    const t = { ...base, createdAt: '2026-12-31T01:30:00.000Z', horizonMonths: 1, target: { price: 105 } };
    const p = thesisPerformance({ ...t, basePrice: { price: 100, date: '2026-12-30' } }, eve, bench, '2027-01-04', 'America/New_York');
    expect(p.suggested).toBe('target-hit');
    expect(p.suggestedOn).toBe('2026-12-31');
    expect(p.start).toBe('2026-12-30');
    expect(p.benchRet).toBeCloseTo(0.1);
    expect(p.daysElapsed).toBe(5);
    expect(p.daysTotal).toBe(31);
    // Without a dated base price the day comes from createdAt in the site's zone.
    const q = thesisPerformance({ ...t, basePrice: { price: 100 } }, eve, bench, '2027-01-04', 'America/New_York');
    expect(q.start).toBe('2026-12-30');
    expect(q.suggestedOn).toBe('2026-12-31');
    expect(thesisDays({ createdAt: '2026-10-01' }, 'America/New_York').created).toBe('2026-10-01'); // a bare date is kept
  });

  it('never suggests a status for closed views', () => {
    const p = thesisPerformance({ ...base, status: 'closed', basePrice: { price: 100 }, target: { price: 101 } }, s);
    expect(p.suggested).toBeUndefined();
  });
});

describe('scenarioStats', () => {
  it('weights scenario returns by probability', () => {
    const st = scenarioStats(
      [
        { price: 150, prob: 0.25 },
        { price: 120, prob: 0.5 },
        { price: 80, prob: 0.25 },
      ],
      100,
      'long',
    );
    expect(st.expected).toBeCloseTo(0.25 * 0.5 + 0.5 * 0.2 + 0.25 * -0.2);
    expect(st.payoff).toBeCloseTo(0.5 / 0.2);
  });
});

describe('addMonths', () => {
  it('clamps to the end of shorter months', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2026-08-20', 12)).toBe('2027-08-20');
  });
});
