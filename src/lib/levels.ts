// Plain checks of the prices typed into a view. They only warn: the levels are the owner's decision, and a
// typing slip (a missing decimal point, target and stop swapped) is what they are there to catch.
import { fmtPct, fmtPrice } from './format.ts';
import type { Direction } from './types.ts';

export interface LevelInput {
  direction: Direction;
  base?: number;
  close?: number; // the last close, on the same basis as the typed prices
  target?: number;
  stop?: number;
  horizonMonths?: number;
  ccy?: string;
  /** A view being written now: its base price should be near today's price. */
  fresh: boolean;
}

export function levelWarnings({ direction, base, close, target, stop, horizonMonths, ccy, fresh }: LevelInput): string[] {
  const out: string[] = [];
  const price = (v: number) => fmtPrice(v, ccy);
  if (fresh && base && close && Math.abs(base / close - 1) > 0.5) {
    out.push(`The base price is ${fmtPct(base / close - 1)} from the last close (${price(close)}). Check the digits.`);
  }
  if (direction === 'long' || direction === 'short') {
    const sign = direction === 'short' ? -1 : 1;
    const side = sign > 0 ? { target: 'below', stop: 'above' } : { target: 'above', stop: 'below' };
    if (base && target && sign * (target / base - 1) <= 0) {
      out.push(`The target is ${target === base ? 'equal to' : side.target} the base price of a ${direction} view.`);
    }
    // A stop moved past the base price protects a gain, so a view already running is judged by today's price.
    const against = fresh ? base : close;
    if (against && stop && sign * (stop / against - 1) >= 0) {
      out.push(
        fresh
          ? `The stop is ${stop === against ? 'equal to' : side.stop} the base price of a ${direction} view, so it would count as hit at once.`
          : `The stop is already past the last close (${price(against)}), so it would count as hit at the next close.`,
      );
    }
  }
  if (horizonMonths && horizonMonths > 60) out.push(`A horizon of ${horizonMonths} months is more than five years. Check the digits.`);
  return out;
}
