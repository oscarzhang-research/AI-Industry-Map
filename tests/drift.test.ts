import { describe, expect, it } from 'vitest';
import { privateInListingNews, staleTentativeEvents } from '../scripts/lib/drift.ts';
import type { EventItem, NewsItem } from '../src/lib/types.ts';

const now = new Date('2026-12-30T12:00:00Z');
const ev = (id: string, start: string, tentative: boolean, kind = 'macro'): EventItem => ({ id, name: id, start, kind, tentative });
const news = (date: string, title: string, companies: string[]): NewsItem => ({ id: `${date}-x`, date, title, companies, nodes: [] });

describe('facts that fall behind the news', () => {
  it('lists past events that are still tentative', () => {
    const events = [
      ev('old-guess', '2026-12-01', true),
      ev('confirmed', '2026-12-01', false),
      ev('last-week', '2026-12-26', true), // inside the grace period
      ev('upcoming', '2027-01-20', true),
      ev('long-ago', '2026-09-01', true), // no longer shown anywhere
      ev('earnings-guess', '2026-12-01', true, 'earnings'), // dated by market data
    ];
    expect(staleTentativeEvents(events, now).map((e) => e.id)).toEqual(['old-guess']);
  });

  it('flags a private company whose own headline says it listed or was bought', () => {
    const companies = {
      anthropic: { listing: 'private' as const, name: 'Anthropic' },
      'world-labs': { listing: 'private' as const, name: 'World Labs' },
      openai: { listing: 'private' as const, name: 'OpenAI' },
      amd: { listing: 'listed' as const, name: 'AMD' },
    };
    const items = [
      news('2026-11-18', 'Anthropic prices its IPO at $83 a share', ['anthropic']),
      news('2026-11-19', 'Anthropic debuts on Nasdaq at $111.50', ['anthropic']),
      news('2026-11-16', 'AMD completes its $8.2 billion acquisition of World Labs', ['amd', 'world-labs']),
      news('2026-11-20', 'BWXT completes C$80 million expansion of its Ontario plant for OpenAI supplier', ['openai']),
      news('2026-12-01', 'OpenAI struggles to close its funding round', ['openai']),
      news('2026-12-02', 'CoreWeave debuts a new region; OpenAI is the anchor tenant', ['openai']),
      news('2026-06-01', 'Anthropic prices its IPO', ['anthropic']), // outside the window
    ];
    expect(privateInListingNews(companies, items, now).map((x) => x.company)).toEqual(['anthropic', 'world-labs']);
    // Once the record says listed, nothing is flagged.
    expect(privateInListingNews({ ...companies, anthropic: { listing: 'listed', name: 'Anthropic' } }, items.slice(0, 2), now)).toEqual([]);
  });
});
