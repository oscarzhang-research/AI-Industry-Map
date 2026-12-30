import { describe, expect, it } from 'vitest';
import { closeRefresh, laggingSymbols, lastUsCloseDay, usCloseOf, type WorkflowRun } from '../scripts/lib/health.ts';

const run = (createdAt: string, event = 'workflow_dispatch', name = 'Market data'): WorkflowRun => ({ name, event, createdAt, conclusion: 'success', url: 'https://example.test/run' });

describe('price refresh after the US close', () => {
  it('finds 4pm New York in winter and in summer', () => {
    expect(usCloseOf('2026-12-29').toISOString()).toBe('2026-12-29T21:00:00.000Z');
    expect(usCloseOf('2026-07-01').toISOString()).toBe('2026-07-01T20:00:00.000Z');
  });

  it('picks the latest weekday whose close is at least three hours old', () => {
    // Wednesday 12:00 UTC: Tuesday's close is the latest one that is old enough.
    expect(lastUsCloseDay(new Date('2026-12-30T12:00:00Z'))).toBe('2026-12-29');
    // Wednesday 23:00 UTC is only two hours after Wednesday's close.
    expect(lastUsCloseDay(new Date('2026-12-30T23:00:00Z'))).toBe('2026-12-29');
    expect(lastUsCloseDay(new Date('2026-12-31T00:30:00Z'))).toBe('2026-12-30');
    // Monday morning looks back to Friday; so do Saturday and Sunday. This Friday is New Year's Day,
    // a market holiday: the routine starts the refresh on holidays too, so it still counts.
    expect(lastUsCloseDay(new Date('2027-01-04T12:00:00Z'))).toBe('2027-01-01');
    expect(lastUsCloseDay(new Date('2027-01-03T12:00:00Z'))).toBe('2027-01-01');
  });

  it('reports the refresh as started, missing, or not knowable', () => {
    const now = new Date('2026-12-30T12:00:00Z');
    const older = run('2026-12-28T11:49:00Z', 'push');
    const started = closeRefresh([run('2026-12-30T11:49:30Z', 'push'), run('2026-12-29T21:38:43Z'), older], now);
    expect(started.day).toBe('2026-12-29');
    expect(started.started?.createdAt).toBe('2026-12-29T21:38:43Z');

    // Only the late scheduled runs and the morning run: nothing within three hours of the close.
    const missed = closeRefresh([run('2026-12-30T11:49:30Z', 'push'), run('2026-12-30T04:39:00Z', 'schedule'), older], now);
    expect(missed.started).toBeUndefined();
    expect(missed.covered).toBe(true);

    // Other workflows in the window do not count.
    expect(closeRefresh([run('2026-12-29T21:40:00Z', 'workflow_run', 'Deploy site'), older], now).started).toBeUndefined();

    // A run list that begins after the close cannot say whether the refresh happened.
    expect(closeRefresh([run('2026-12-30T11:49:30Z', 'push')], now).covered).toBe(false);
    expect(closeRefresh([], now).covered).toBe(false);
  });
});


describe('prices behind their market', () => {
  const market = (s: string) => (s.endsWith('.T') ? 'JP' : 'US');
  it('counts sessions of the same market only', () => {
    const tails = new Map<string, string[]>([
      ['AAA', ['2026-12-24', '2026-12-28', '2026-12-29']],
      ['BBB', ['2026-12-23', '2026-12-24']], // two US sessions behind
      ['CCC', ['2026-12-28']], // one behind: not reported
      ['7000.T', ['2026-12-25', '2026-12-28']], // Japan traded on the 25th and is closed on the 29th here
      ['7001.T', ['2026-12-25', '2026-12-28']],
    ]);
    expect(laggingSymbols(tails, market)).toEqual([{ symbol: 'BBB', last: '2026-12-24', behind: 2 }]);
  });
});
