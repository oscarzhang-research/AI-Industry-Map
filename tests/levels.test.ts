import { describe, expect, it } from 'vitest';
import { relativeDays } from '../src/lib/format.ts';
import { levelWarnings } from '../src/lib/levels.ts';

const ok = { direction: 'long' as const, base: 180.5, close: 182, target: 240, stop: 150, horizonMonths: 12, ccy: 'USD', fresh: true };

describe('prices typed into a view', () => {
  it('says nothing about ordinary levels', () => {
    expect(levelWarnings(ok)).toEqual([]);
    expect(levelWarnings({ ...ok, direction: 'short', target: 120, stop: 210 })).toEqual([]);
    expect(levelWarnings({ direction: 'neutral', fresh: true })).toEqual([]);
    expect(levelWarnings({ direction: 'watch', base: 180, target: 100, stop: 300, close: 182, fresh: true })).toEqual([]);
  });

  it('notices a lost decimal point, swapped levels and an endless horizon', () => {
    expect(levelWarnings({ ...ok, base: 1805 }).join(' ')).toMatch(/from the last close \(\$182/);
    expect(levelWarnings({ ...ok, target: 100 })).toEqual(['The target is below the base price of a long view.']);
    expect(levelWarnings({ ...ok, stop: 500 })[0]).toMatch(/^The stop is above the base price of a long view/);
    expect(levelWarnings({ ...ok, direction: 'short', target: 240, stop: 150 })).toHaveLength(2);
    expect(levelWarnings({ ...ok, horizonMonths: 1215 })[0]).toMatch(/1215 months/);
  });

  it('allows a stop raised past the base price once the view is running', () => {
    // Opened at 100, trading at 180, stop moved up to 140 to protect the gain.
    const running = { ...ok, fresh: false, base: 100, close: 180, stop: 140 };
    expect(levelWarnings(running)).toEqual([]);
    expect(levelWarnings({ ...running, stop: 190 })[0]).toMatch(/already past the last close/);
  });
});

describe('relative dates', () => {
  it('uses weeks between days and months', () => {
    const today = '2026-12-30';
    expect(relativeDays('2027-01-14', today)).toBe('in 15 days');
    expect(relativeDays('2027-02-21', today)).toBe('in 8 weeks'); // 53 days
    expect(relativeDays('2026-11-15', today)).toBe('6 weeks ago'); // 45 days
    expect(relativeDays('2027-04-01', today)).toBe('in 3 months');
    expect(relativeDays('2029-12-30', today)).toBe('in 3 years');
    expect(relativeDays('2026-12-31', today)).toBe('tomorrow');
  });
});

describe('a view opened from the header', () => {
  it('starts with the page it is opened on', async () => {
    const { pagePreset } = await import('../src/lib/views.ts');
    const site = { companies: { nvidia: {} }, layers: [{ id: 'chips', industries: [{ path: 'chips/memory' }] }], themes: [{ id: 'hbm' }] } as unknown as Parameters<typeof pagePreset>[1];
    expect(pagePreset('/company/nvidia', site)).toEqual({ subject: { kind: 'company', company: 'nvidia' } });
    expect(pagePreset('/layer/chips', site)).toEqual({ subject: { kind: 'node', node: 'chips' } });
    expect(pagePreset('/industry/chips/memory', site)).toEqual({ subject: { kind: 'node', node: 'chips/memory' } });
    expect(pagePreset('/theme/hbm', site)).toEqual({ subject: { kind: 'theme', theme: 'hbm' } });
    for (const p of ['/', '/news', '/company/unknown', '/industry/chips/nope', '/theme/nope']) expect(pagePreset(p, site)).toBeUndefined();
  });
});
