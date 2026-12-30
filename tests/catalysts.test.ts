// The catalysts list goes by the site's day, not UTC's.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CatalystList, useCatalysts } from '../src/components/lists.tsx';
import { todayISO } from '../src/lib/format.ts';
import type { SiteData } from '../src/lib/types.ts';

const site = {
  config: { site: { timezone: 'America/New_York' } },
  events: [{ id: 'e1', name: 'Fed decision', start: '2026-12-30', kind: 'macro' }],
  companies: {},
} as unknown as SiteData;

function Catalysts() {
  const items = useCatalysts(site, {}, []);
  return createElement(CatalystList, { items, today: todayISO(site.config.site.timezone) });
}

afterEach(() => vi.useRealTimers());

describe('catalysts', () => {
  it("keeps today's events on the list in the New York evening", () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T01:00:00Z')); // 8pm on Dec 30 in New York
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(Catalysts)));
    expect(html).toContain('Fed decision');
    expect(html).toContain('today');
  });
});
