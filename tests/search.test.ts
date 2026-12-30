import { describe, expect, it } from 'vitest';
import { buildDocs, buildIndex } from '../src/lib/search.ts';
import type { AnyRecord, NewsItem, SiteData } from '../src/lib/types.ts';

const company = (id: string, name: string, symbol: string, nameZh: string, description: string) => ({ id, name, nameZh, aliases: [symbol], tickers: [{ symbol }], description });
const site = {
  companies: {
    nvidia: company('nvidia', 'NVIDIA', 'NVDA', '英伟达', 'Designs GPUs and rack-scale AI systems.'),
    'sk-hynix': company('sk-hynix', 'SK hynix', '000660.KS', 'SK海力士', 'Makes DRAM, HBM and NAND flash.'),
    'samsung-electronics': company('samsung-electronics', 'Samsung Electronics', '005930.KS', '三星电子', 'Makes memory, foundry wafers and phones.'),
    micron: company('micron', 'Micron', 'MU', '美光', 'Makes DRAM and NAND flash.'),
  },
  layers: [],
  themes: [],
} as unknown as SiteData;

// Headlines that name the companies, as the daily news does, plus enough filler to pass the old 400-item cut.
const headlines = [
  'Nvidia unveils truck-shippable DSX POD AI factories built on Vera Rubin',
  'Cerebras wins a contract as buyers look past Nvidia',
  'Nvidia to join a sovereign AI project; Nvidia shares rise',
  'SK hynix posts record profit on HBM; hynix lifts capex',
  'Samsung agrees to buy a cooling maker; Samsung shares slip',
  'Micron guides above consensus as MU shares jump',
];
const items: NewsItem[] = [
  ...headlines.map((title, i) => ({ id: `2026-12-${String(10 + i)}-h${i}`, date: `2026-12-${10 + i}`, title, summary: title, companies: [], nodes: [] })),
  ...Array.from({ length: 440 }, (_, i) => ({ id: `2026-09-01-f${i}`, date: '2026-09-01', title: `Grid operator files interconnection study ${i}`, summary: 'A utility filing.', companies: [], nodes: [] })),
];

describe('search', () => {
  const note = {
    id: 'nt-2026-10-12-tsmc',
    type: 'note',
    title: '台积电9月营收：先进封装仍是瓶颈',
    body: '先进封装产能仍然紧张。',
    createdAt: '2026-10-12T14:00:00Z',
    updatedAt: '2026-10-12T14:00:00Z',
    visibility: 'public',
    lang: 'zh',
    translation: { lang: 'en', fields: { title: "TSMC's September revenue: advanced packaging is still the bottleneck" } },
  } as unknown as AnyRecord;
  const docs = buildDocs(site, [note], [], items);
  const index = buildIndex(docs);
  const top = (q: string) => index.search(q)[0] as unknown as { kind: string; title: string; id: string };

  it('puts the company first when its name or ticker is searched', () => {
    expect(top('nvidia')).toMatchObject({ kind: 'company', id: 'c:nvidia' });
    expect(top('hynix')).toMatchObject({ kind: 'company', id: 'c:sk-hynix' });
    expect(top('samsung')).toMatchObject({ kind: 'company', id: 'c:samsung-electronics' });
    expect(top('MU')).toMatchObject({ kind: 'company', id: 'c:micron' });
  });

  it('shows the English title of a translated record and still finds it in Chinese', () => {
    const hit = top('台积电 先进封装');
    expect(hit.id).toBe('r:nt-2026-10-12-tsmc');
    expect(hit.title).toBe("TSMC's September revenue: advanced packaging is still the bottleneck");
    expect(docs.find((d) => d.id === 'r:nt-2026-10-12-tsmc')?.sub).toContain('台积电9月营收');
  });

  it('indexes every news item, not only the newest 400', () => {
    expect(docs.filter((d) => d.kind === 'news').length).toBe(items.length);
    expect((index.search('interconnection study 439')[0] as unknown as { id: string }).id).toBe('n:2026-09-01-f439');
  });
});
