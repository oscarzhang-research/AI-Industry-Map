// Pure helpers for scripts/health.ts, kept apart so they can be tested.

export interface WorkflowRun {
  name: string;
  conclusion: string;
  createdAt: string;
  url: string;
  event: string;
}

const NY = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  weekday: 'short',
});

function newYork(at: Date): { day: string; hour: number; weekday: string } {
  const p = Object.fromEntries(NY.formatToParts(at).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), weekday: p.weekday };
}

/** The instant of 4pm in New York on a calendar day (20:00 UTC in summer, 21:00 UTC in winter). */
export function usCloseOf(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  for (const hourUtc of [20, 21]) {
    const at = new Date(Date.UTC(y, m - 1, d, hourUtc));
    if (newYork(at).hour === 16) return at;
  }
  return new Date(Date.UTC(y, m - 1, d, 21));
}

/**
 * The latest weekday whose US close lies at least `graceHours` before `now`: the session whose
 * after-close price refresh should have started by now. Market holidays count as weekdays here,
 * because the routine starts the refresh on those days too.
 */
export function lastUsCloseDay(now: Date, graceHours = 3): string {
  for (let back = 0; back < 8; back++) {
    const at = new Date(now.getTime() - back * 864e5);
    const { day, weekday } = newYork(at);
    if (weekday === 'Sat' || weekday === 'Sun') continue;
    if (now.getTime() - usCloseOf(day).getTime() >= graceHours * 3.6e6) return day;
  }
  return newYork(now).day;
}

/**
 * Whether the price refresh that a routine starts right after the US close ran for the latest session.
 * `covered` is false when the run list does not reach back that far, so nothing can be said.
 */
export function closeRefresh(runs: WorkflowRun[], now: Date, windowHours = 3): { day: string; covered: boolean; started?: WorkflowRun } {
  const day = lastUsCloseDay(now, windowHours);
  const from = usCloseOf(day).getTime();
  const to = from + windowHours * 3.6e6;
  const times = runs.map((r) => new Date(r.createdAt).getTime()).filter((t) => !Number.isNaN(t));
  const covered = times.length > 0 && Math.min(...times) <= from;
  const started = runs.find((r) => {
    const t = new Date(r.createdAt).getTime();
    return r.name === 'Market data' && t >= from && t <= to;
  });
  return { day, covered, started };
}
