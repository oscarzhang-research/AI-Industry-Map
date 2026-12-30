# Working on AI Industry Map

A static, English-first site that maps the AI economy by Jensen Huang's five layers (energy, chips, infrastructure, models, applications), prices ~300 listed companies daily, and tracks the owner's views against those prices. The owner (Oscar Zhang) does not write code: they use the site's editors and ask Claude for everything else. They write mostly in Chinese; everything shown publicly must read in English.

## Hard rules

1. **Never put private material in this public repository.** That means sell-side / broker PDFs and their text, anything with `visibility: private`, and reports containing personal details (names of people around the owner, visa or immigration status, school or employer details, contact data). Those belong in the private vault repository `oscarzhang-research/AI-Industry-Map-private` under `vault/`. `npm run validate` fails on private or sell-side records here; `npm run ingest`, the inbox scan and the site's upload dialog run the same privacy check (`src/lib/privacy.ts`) before anything goes public, and a flagged report stays private. The check cannot recognise names: words the owner never wants published (people, a school, an employer) go in the vault's `vault/settings.yaml` as `privateTerms: [..]`, never in this repository.
2. **Never invent the owner's views.** Theses, notes, journal entries and outlooks are the owner's. Claude may translate them, fix formatting, or draft text the owner asked for, but must not create views on their behalf. The preview's placeholder records carry `example: true` and must keep it.
3. **Facts need sources.** Company facts, valuations, news and event dates must come from recent, authoritative sources (company releases, filings, regulators, major outlets). Mark anything unconfirmed with a `# verify` comment (companies) or `tentative: true` (events). Do not fabricate figures.
4. **Branches.** The site deploys from `main` through GitHub Actions. Work on a feature branch, run the checks, and merge only when the owner agrees.
5. **Do not edit `data/`.** The market-data workflow writes it.

## Checks before every commit

```bash
npm run validate     # content files and cross-references (0 errors required)
npm run typecheck
npm test
npm run build        # also regenerates public/generated/ (git-ignored)
```

When you change a fetcher or `content/news-sources.yaml`, also run its offline tests: `python3 -m unittest discover -s scripts/news -p 'test_*.py'` and `python3 -m unittest discover -s scripts/prices -p 'test_*.py'` (CI runs both).

## Where things live

| Path | Contents |
| --- | --- |
| `site.config.yaml` | Site name, owner, repositories, privacy defaults (`publicHiddenFields`, `newRecordVisibility`) |
| `content/taxonomy/layers.yaml` | The five layers: tagline, description, what to watch, featured companies |
| `content/taxonomy/<layer>.yaml` | Industries → segments (`position: upstream|midstream|downstream`, `companies: [ids]` or `ref: <node path>`) |
| `content/companies/<layer>.yaml` | Company records keyed by id (schema below); the file is the company's primary layer |
| `content/reports/<id>/` | Public research: `report.html` + `meta.yaml` |
| `content/views/{theses,notes,journal,outlook}/` | Public copies of records (sanitized projections of vault originals, or examples) |
| `content/news/YYYY-MM.yaml` | News items; `content/events.yaml` upcoming events; `themes.yaml`; `ecosystems.yaml`; `benchmarks.yaml` |
| `content/kpis.yaml` | Industry indicators for `/indicators` and the layer pages (SEC, Taiwan monthly revenue, curated points with a source each) |
| `content/news-sources.yaml` | Feeds for the news pipeline; candidates land on the `feeds` branch (`news-candidates.json`) |
| `data/` | Daily prices (`prices/<symbol>.csv`), daily valuation snapshots (`valuation/<symbol>.csv`), `earnings.json`, `kpis/` (SEC and Taiwan figures), `fundamentals.json`, `splits.json`, `fx.json`, `status.json` |
| `scripts/` | `build-data.ts`, `validate.ts`, `ingest-report.ts`, `translate-queue.ts`, `sync-vault.ts`, `health.ts`, `prices/fetch_prices.py`, `prices/fetch_kpis.py`, `news/fetch_feeds.py`; owner tools that read the vault clone: `inbox.ts` (what to do with each inbox file), `fact-pack.ts` (weekly journal draft, facts only), `alerts.ts` (run by the vault's alerts workflow) |
| `src/lib/` | Types, finance math (`finance.ts`), records and translation (`records.ts`), GitHub client, vault sync |
| `src/pages/`, `src/components/`, `src/editor/` | The React app; editors are lazy-loaded |
| `docs/` | `OWNER-GUIDE.zh-CN.md` (the owner's manual), `DESIGN.md` (why things are built this way), `routines/` (the work the daily routine hands to an agent) |

Node paths: a node is `layer`, `layer/industry` or `layer/industry/segment` (for example `chips/memory/dram-hbm`).

## Common tasks

### Add or fix a company
Edit the record in `content/companies/<primary layer>.yaml` and list the id in the right segment(s) of the taxonomy.

```yaml
  credo:
    name: Credo
    nameZh: Credo
    aliases: [CRDO, Credo Technology Group]
    listing: listed                    # listed | private | acquired
    tickers:                           # yfinance symbols; the first one is the default price series
      - { symbol: CRDO, exchange: NASDAQ, currency: USD }
    country: US
    tier: core                         # core | focus | watch
    primary: infrastructure/networking/copper-interconnect
    ecosystems: [aws-trainium]         # only documented relationships
    website: credosemi.com
    description: >-
      One or two factual sentences, at most ~40 words.
```

Private companies: `listing: private`, no tickers, `private: { valuation: { usd, date, round }, proxies: [listed ids], note }`. Acquired: `listing: acquired`, `acquiredBy` (the buyer's id when it is in the universe), no `private` block. When a private company lists: `listing: listed`, add `tickers`, remove the `private` block, take it out of the `model-lab-valuations` list in `content/kpis.yaml` if it is there, and correct its entries in `content/events.yaml`. Symbol suffixes: `.TW`/`.TWO`, `.T`, `.KS`/`.KQ`, `.HK` (4 digits), `.SS`/`.SZ`, `.AS`, `.PA`, `.DE`, `.SW`, `.L`. A new ticker gets prices on the next market-data run (on a `claude/**` branch push touching `content/companies/**`, or the daily schedule on `main`).

### File a research report ("把这份报告归档")
`npm run ingest -- <file.html>` for a public Claude report (`--private` for a private one; PDFs and `--broker` always go to the vault clone at `../AI-Industry-Map-private`). Then complete `meta.yaml`: English `title`, `titleZh`, `date`, `reportType`, `languages`, `companies`, `nodes`, `tags`, 3–5 plain-English `summary.en` points (and `summary.zh` if the report is bilingual), a one-line `stance`, and `priceRef` when the report anchors on a price. For sell-side: `broker`, `analysts`, `rating`, `targetPrice`, `priceAtReport`. Summarize in your own words; never copy broker text into the public repo.

### Translate the owner's Chinese writing ("翻译待翻译的笔记")
1. Clone the vault next to this repository (`../AI-Industry-Map-private`; the scripts also find a lower-case `../ai-industry-map-private` clone).
2. `npm run translate-queue` lists pending records; `npm run translate-queue -- --json /tmp/q.json` writes the source text per field.
3. Translate each field into plain, concise English that keeps the owner's meaning, numbers and hedges. Do not add claims.
4. Save `{ "<record id>": { "<field key>": "English…" } }` and run `npm run translate-queue -- --apply /tmp/a.json`. It stores the translation with a hash of the source (a later edit marks it stale) and refreshes public copies.
5. Commit and push both repositories.

### Edit vault records directly
After changing files under the vault's `vault/`, run `npm run sync-vault` to rewrite the public copies (`--check` to preview). Public copies drop `target`, `stop`, `scenarios`, `plan` and `position` unless the record's `publicShow` turns them on.

### Add news
Start from the feed candidates (company releases, regulators, SEC filings and media): `git fetch origin feeds && git show origin/feeds:news-candidates.json`. The file is refreshed after every market-data update and a few times a day on GitHub's schedule, so it can be many hours old in the morning: when its `generatedAt` is more than three hours old, start a refresh (`gh api -X POST repos/oscarzhang-research/AI-Industry-Map/actions/workflows/news-feed.yml/dispatches -f ref=main`), wait about a minute and fetch `feeds` again. The candidates are leads, not facts: check each number against the source before using it. Append to `content/news/YYYY-MM.yaml`:

```yaml
  - id: 2026-10-08-samsung-q3-preliminary-record-profit   # date + slug, unique
    date: 2026-10-08
    title: "Plain English headline"
    summary: "Two factual sentences with the key numbers."
    source: { name: "Samsung Newsroom", url: "https://…" }   # primary source when possible
    companies: [samsung-electronics]
    nodes: [chips/memory/dram-hbm]
    themes: [memory-cycle]
    impact: positive            # positive | negative | mixed | neutral
    importance: 3               # 3 = key item (dot + brief), 2 = notable, 1 = minor
```

Cover all five layers; energy and infrastructure are easy to under-cover. Prefer items from the last two weeks.

Two rules for every item:
- **Primary source for key items.** An `importance: 3` item links the company's release, the filing or the regulator's page whenever one exists. Link a media report only when it is where the news comes from (a scoop), and say so in the summary ("Bloomberg reported ...").
- **Business only.** Leave out details of anyone's private life (relationships, family, health) even when the source reports them. Say what the company or the regulator did and what it means for the business.

After earnings: for core and focus companies whose latest report in `public/generated/earnings.json` (`history[0].date`, after `npm run build-data`) is from yesterday or today and has no item yet, add one from the company's own release: revenue and EPS against the consensus in that file, and guidance if given. These come on top of the day's other items (up to five a day).

### Events
`content/events.yaml`: `id`, `name`, `start`, optional `end`, `kind` (conference | earnings | policy | product | macro), `nodes`, `companies`, `url`, `tentative`, `note`, kept in date order. Earnings dates also come from market data; add an event only when it adds context. Use `earnings` only for a company's quarterly report: the site moves such an entry to the market-data date when the two are within 12 days. Monthly sales, deal closings, stock splits and other dated company items use `macro`.

### Weekly facts check
News goes in every day, but company records and the calendar are kept by hand and fall behind (Anthropic stayed "private" for six weeks after it listed). Once a week:

1. Run `npm run validate` and read its warnings: it names private companies whose own headlines say they listed or were bought, and past events that are still tentative.
2. Read the last two weeks of `content/news/` for anything that changes a record: an IPO priced or a first trading day, an acquisition agreed or completed, a rename, a ticker change, a stock split, a funding round or a new valuation, a deal that closed or fell through, an event whose date was announced or moved.
3. Confirm each from the company's release, a filing or a major outlet (the news item's source link is a start), then edit `content/companies/<layer>.yaml`, `content/events.yaml` and, for the curated points, `content/kpis.yaml`. Follow "Add or fix a company" for a listing or an acquisition.
4. Calendar: give past events their real date and `tentative: false` once a source confirms it; confirm upcoming dates the organizer has announced; add the dated items a reader would want for the next six months (central bank meetings, confirmed report dates of core companies, policy deadlines, large conferences).
5. Mark anything reported but not confirmed with `# verify` or `tentative: true`, change nothing you cannot source, and list every change with its source in the summary. The owner's views are never part of this.

## Records (owner content)

Markdown files with YAML front matter; keys are typed in `src/lib/types.ts` (`ThesisRecord`, `NoteRecord`, `JournalRecord`, `OutlookRecord`). Ids look like `th-2026-10-02-mu-long`, `nt-…`, `jr-…`, `ol-…`. A thesis keeps `versions` (append-only revisions); a status change to target-hit, stopped or expired is the owner's decision; the site only suggests it. Translations live in `translation.fields` keyed by field path (`summary`, `signals.<id>.text`, `updates.<index>.text`…).

## Writing style for public copy

Plain, specific English. Short sentences, active voice, real numbers with units and dates. No hype, no investment advice, no em-dash chains. Product text stays in English; Chinese appears only in `nameZh`, `titleZh` and the owner's untranslated originals.

## Market data

`.github/workflows/market-data.yml` runs `scripts/prices/fetch_prices.py` (yfinance) for every market. GitHub starts this repository's scheduled runs hours late (five to fifteen in December 2026), so the two on-time runs come from the owner's routines (below): one starts the workflow on weekdays right after the US close, and the morning update's news commit to `main` triggers a run that picks up the Asian closes. The workflow's own schedule (21:41, 23:17 and 02:11 UTC on weekdays) is the backup for the US close. To start a workflow by hand: `gh api -X POST repos/oscarzhang-research/AI-Industry-Map/actions/workflows/market-data.yml/dispatches -f ref=main -f 'inputs[markets]=all'` (the built-in GitHub tools were retired in December 2026; `gh api` is the way to reach GitHub). It also runs on `claude/**` pushes that change companies, benchmarks, `content/kpis.yaml` or the fetchers. Full runs also record valuation snapshots and earnings, and run `scripts/prices/fetch_kpis.py` (SEC part at most every 20 hours). It rewrites `data/` and commits it; `deploy.yml` rebuilds the site afterwards. Yahoo, the SEC and the Taiwan exchanges are not reachable from Claude's sandbox, so checks happen through the workflows. `health.yml` runs after every market-data update: it checks that data, news, feeds and indicators are current, that no workflow is still failing and that the refresh after the latest US close started, and keeps a `site-health` issue open (GitHub emails the owner) while something is wrong. `news-feed.yml` also runs after every market-data update.

## Routines

Two Claude routines (claude.ai, Routines) keep the site current. Each fires into its own session, named like the routine, which keeps its clones between runs.

- **AI Industry Map morning update**, every day at about 6:48am New York time. The session prepares the clones and starts one agent that does the work in `docs/routines/morning-update.md`: news for all five layers, earnings items, translations, the vault's inbox and the Saturday fact pack. On Sundays a second agent does the "Weekly facts check" above. The session then checks that only allowed paths changed, pushes `main` in both repositories and ends with a short summary in Chinese, whose first line also goes to the owner's phone.
- **AI Industry Map US close refresh**, weekdays at about 4:38pm New York time: starts `market-data.yml` on `main`. It was blocked from 1 to 11 December 2026 until the owner approved the action in that routine's conversation; the health check now reports a missed refresh the next morning.

The work runs in an agent because a session re-reads its whole conversation at every step: done in the session itself, seven weeks of mornings had grown to 750,000 tokens and each run cost more than the last. The routines' prompts hold only the schedule, what may be published and the publishing steps; how the work is done belongs in `docs/routines/` and this file, where the next run reads it. A routine that starts a brand-new session on every run has no write access to the repositories and cannot read the vault (tested 2026-11-10 and 2026-12-30), unless the owner adds both repositories to it on claude.ai. The `fire_trigger` tool starts such a blank session even for a routine that belongs to a session; to try one out, create a one-time scheduled task bound to the routine's session.
