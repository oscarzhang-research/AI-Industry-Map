import { describe, expect, it } from 'vitest';
import { numOrUndef, numText, numTextOutOfDate } from '../src/editor/fields.tsx';

describe('number boxes in the editors', () => {
  it('keeps what is being typed while it still stands for the same number', () => {
    // Typing 187.25 passes through "187." and "187.2": the box must not be rewritten to "187".
    for (const typed of ['1', '18', '187', '187.', '187.2', '187.25']) {
      expect(numTextOutOfDate(typed, numOrUndef(typed))).toBe(false);
    }
    // 0.05 passes through "0." and "0.0".
    for (const typed of ['0', '0.', '0.0', '0.05']) expect(numTextOutOfDate(typed, numOrUndef(typed))).toBe(false);
    // An empty or unfinished box stands for "no number".
    expect(numTextOutOfDate('', undefined)).toBe(false);
    expect(numTextOutOfDate('-', undefined)).toBe(false);
  });

  it('shows a number the form set from outside', () => {
    expect(numTextOutOfDate('187.', 190)).toBe(true); // "Latest close" filled in another price
    expect(numTextOutOfDate('187.25', undefined)).toBe(true); // the form was reset
    expect(numTextOutOfDate('', 12)).toBe(true);
    expect(numText(187.25)).toBe('187.25');
    expect(numText(undefined)).toBe('');
    expect(numText(Number.NaN)).toBe('');
  });

  it('reads numbers with thousands separators', () => {
    expect(numOrUndef('1,502.5')).toBe(1502.5);
    expect(numOrUndef('  ')).toBeUndefined();
    expect(numOrUndef('abc')).toBeUndefined();
  });
});
