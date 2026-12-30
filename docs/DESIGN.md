# Design notes

## Goals

A public, English-first map of the AI economy that also works as the owner's research system. Visitors browse the map, the research and the public views. The owner writes views, notes and reviews from the site, keeps private material private, and has every view scored against market prices without manual bookkeeping. The site has to run with no server and no ongoing cost, and be maintainable by someone who does not code, with Claude doing the technical work.

## Architecture

```
content/ (YAML, Markdown, HTML)  ─┐
data/ (daily prices from Actions) ─┼─ scripts/build-data.ts ─→ public/generated/*.json ─→ Vite build ─→ GitHub Pages
site.config.yaml                  ─┘

Owner's browser ── fine-grained token ──→ GitHub API
   ├─ private vault repo: full records, PDFs, private report metadata
   └─ public repo: sanitized copies (content/views/**), public reports (content/reports/**)
```

- **Static single-page app**: React, TypeScript and Vite, hash routing and a relative base so one build runs on GitHub Pages, in a preview and from a folder. ECharts (modular) for charts, MiniSearch for search (with CJK bigrams), TipTap for the Markdown editor, `marked` + DOMPurify for rendering.
- **Build step** (`scripts/build-data.ts`): loads and cross-checks all content, derives company placements and layers, computes quotes and returns from `data/`, builds a market-cap-weighted index for every layer (each company once, in its primary layer; weights from current US-dollar market caps along the price path) plus equal-weight baskets for layers, industries and themes, writes per-symbol price files, shims reports for the reader, and indexes report text for search.
- **Two repositories**: the public repository holds code, the map, market data and anything public; the private vault holds everything else under `vault/`. Visitors never touch the vault.
- **Owner mode**: the owner pastes a fine-grained GitHub token (Contents read/write on both repositories) on the Settings page. The token stays in that browser's storage and is sent only to `api.github.com`. Saves are atomic multi-file commits through the Git Data API, retried on a moving head. The vault is read as one recursive tree; parsed files are cached in the browser by blob SHA, so edits Claude makes in a session are picked up on the next load.
- **Public projection**: saving a public record writes a sanitized copy to `content/views/` in the same action; switching a record to private deletes the copy. Hidden fields (`target`, `stop`, `scenarios`, `plan`, `position` by default) are removed, along with their revisions and translations.
- **Demo mode** lets anyone try the editors; records stay in that browser.
- **Example content**: placeholder records (`example: true`) ship while `site.showExamples` is on. The owner flips it from Settings, which commits `site.config.yaml` and rebuilds the site for everyone.
- **Link previews**: Open Graph and Twitter tags with absolute URLs from `site.url`, and a 1200×630 `public/og.png`. The site uses hash routing, so every page shares one card.
- **Workflows**: `market-data.yml` (started by a routine right after the US close, with scheduled backup slots; on the morning routine's news commit; and on branch pushes that change the universe or the fetchers), `deploy.yml` (on pushes to `main` and after each data update), `ci.yml` (validate, typecheck, test, build and the fetchers' offline tests on every branch), `health.yml` (a daily check that opens a `site-health` issue when something stalls), `news-feed.yml` (every two hours: the RSS and Atom feeds in `content/news-sources.yaml`, from company newsrooms, regulators, SEC 8-K and 6-K filings and trade media, tagged with company ids and layers and published as `news-candidates.json` on the orphan `feeds` branch; branch pushes upload the result as an artifact instead). A Claude routine also runs every morning at about 6:48 New York time, in a session of its own: it starts an agent that adds sourced news for all five layers, translates new Chinese writing, files the vault's inbox and runs the checks (`docs/routines/morning-update.md`), then checks which paths changed, pushes `main` and ends with a summary whose first line goes to the owner's phone as a notification. On Sundays a second agent brings company records and the calendar up to date. The agents keep the session's own conversation short: a session re-reads all of it at every step. A second routine starts the market-data workflow on weekdays at about 4:38pm New York time.
- **Site health** (`scripts/health.ts`, run after every market-data update): checks the age of the market data, failed series, stale tickers, core companies whose prices are behind their market, the newest news item, the feeds branch, the indicators (including SEC figures a quarter behind), whether the refresh after the latest US close started, and any workflow on `main` still failing after its last run. A problem opens an issue labelled `site-health` (GitHub emails the owner), a changed set of problems adds a comment, and the issue closes itself once everything passes.

## Market data

`scripts/prices/fetch_prices.py` uses `yfinance` to download the full daily history since 2022-10-01 for every ticker, benchmark and ETF proxy on each run (so split adjustments stay consistent), plus splits, a fundamentals snapshot (market cap, P/E, consensus target, next earnings date) and FX rates for converting market caps to US dollars. Asian-only runs refresh Asian listings early. A run fails if fewer than half the symbols succeed. Yahoo is not reachable from Claude's sandbox, so the workflow is the only fetcher.

GitHub starts this repository's scheduled runs late (three to nine hours in autumn 2026), so the on-time refreshes come from two Claude routines: one starts the workflow right after the US close, and the morning routine's news commit on `main` triggers a full refresh, Asian closes included, before the New York open. The workflow's own schedule is the backup. A run with nothing new commits nothing.

- **Valuation history**: every full run appends the day's snapshot (trailing and forward P/E, EV/EBITDA, price/sales, market cap, mean, high and low targets, analyst count, rating) to `data/valuation/<symbol>.csv`, dated by the listing's last trading day. Yahoo serves only current values, so this file is the only history. The build sets each day's multiples against that day's close, and blanks figures that mix the two sides of a stock split and price/sales on days when the feed's market cap fits no close. The feed flips between two earnings figures for some names, so a three-day median is taken through the per-share figure behind each multiple (close / multiple); a day's price move always shows, and the newest point is the feed's figure as it is. The build drops implausible multiples, and price/sales and EV/EBITDA for listings whose trading and reporting currencies differ. A page's current multiples are the chart's newest point.
- **Earnings**: for names reporting within ten days back to three weeks ahead (nearest report first, at most 160 per run, each refreshed at most every eight hours unless it reports within a day), names whose newest report still has no revenue (for a month, then weekly), names that split since the last check, and a limited catch-up of stale records, the fetcher reads Yahoo's earnings calendar (dates, EPS consensus and results), the quarter's EPS and revenue consensus and the latest quarterly revenue. Yahoo rolls the consensus forward after a report, so the revenue consensus is frozen from the last run before the report date. Yahoo posts a quarter's revenue weeks or months after the report, so the build takes it from the SEC figures or Taiwan's monthly reports for companies whose filed figures match Yahoo's in the earlier quarters. It also gives each quarter to the report it belongs to (the feed copies the previous one's on report day, and gives a mainland annual report the first quarter's), drops a report listed twice, nine months given as one quarter and a consensus that belonged to the following quarter or to last year, puts EPS from before a split on today's basis, adds the two-session share price reaction and the revenue surprise, and drops revenue figures that look like a different currency from the estimate.
- **Indicators**: `scripts/prices/fetch_kpis.py` reads quarterly revenue and capital spending from SEC company facts for the listings in `content/kpis.yaml → sec`, and monthly revenue of Taiwan listings from the TWSE and TPEx open data (with the MOPS monthly pages for history). Each company's series is compared with its filing index: a 10-Q or 10-K missing from company facts (combined filings of a parent and its subsidiaries, since mid-2026) is read from the filing's own XBRL, and series that still lag are listed with the reason in `data/kpis/status.json`. The build assigns each fiscal quarter to the calendar quarter holding its midpoint and compiles the indicators defined in `content/kpis.yaml` into `generated/kpis.json`; each company's figures also go into its price file for the company page.

## Content model

- **Taxonomy**: 5 layers → 32 industries → segments with a value-chain `position` (upstream, midstream, downstream). A segment lists company ids or points (`ref`) to a node elsewhere in the map, so supply chains cross layers without duplicating companies.
- **Companies**: one record per company with tickers in yfinance form (the first is the default price series), tier (core, focus, watch), primary placement, ecosystems, and private valuations with listed proxies for unlisted companies. Placements are derived from the taxonomy.
- **Reports**: `meta.yaml` with English title, summary points, companies, nodes, tags, stance, the price the report anchors on, and broker fields for sell-side notes.
- **Records**: Markdown with YAML front matter for theses, notes, journal entries and outlooks (`src/lib/types.ts`). Theses carry structured fields and free text side by side, and an append-only revision list.

## Scoring views

Implemented in `src/lib/finance.ts` and documented on the About page: base price set by the owner (with the day's close stored as an objective reference), split adjustment for prices written before a split, direction-signed returns, excess return against a market benchmark, progress to target, best and worst moves, scenario-weighted return and payoff ratio. The site suggests target hit, stopped or expired from daily closes; the owner confirms. Layer views use the market-cap-weighted layer index; industry and theme views use the equal-weight basket of the node, or an ETF the view names.

## Translation

The owner writes in Chinese. Every translatable field has a stable key (`summary`, `signals.<id>.text`, `updates.<index>.text`, …). `translation.fields` stores English per key with an FNV-1a hash of the source text, so the site knows whether a translation is missing, current or stale. Visitors see English when it exists and the original otherwise, marked "EN pending"; a toggle shows the Chinese original. Translations are produced by Claude (`npm run translate-queue`), and the morning routine runs it daily.

## Security and privacy

- No analytics, no third-party scripts beyond Google Fonts; the preview is `noindex`.
- Reports render in a sandboxed `srcdoc` frame without same-origin access; a small shim gives them in-memory storage, a fixed language and working in-page anchors. The built copies are served as `.txt`, never as pages: a report runs its own scripts (and chart libraries from public CDNs), and as a page of this site it could read the owner's token from the browser's storage. "Open full page" is the same sandboxed frame in a window of its own (`#/report/<id>/full`).
- Sell-side research never enters the public repository; validation and ingestion both refuse it. Public ingestion also scans for personal details.
- The token needs only Contents (and optionally Actions) on two repositories. Signing out clears it and the vault cache.

## Visual design

The concept is a geological survey sheet: five pastel strata on paper, with ink-coloured text and hairline rules. The cake on the home page is a cylinder slice whose bands are the layers, bottom to top. Each layer has a fill, edge, ink and line colour, chosen so the line colours pass colour-vision-deficiency separation checks against both surfaces. Type: Newsreader for display, IBM Plex Sans for text, IBM Plex Sans Condensed for labels, IBM Plex Mono for tickers. Light theme by default with a dark theme that follows the system or a toggle. Price colours default to green up / red down for US readers, with a red-up option. All tokens live in `src/styles/tokens.css`.

## Roadmap

- Public track record once enough views have closed.
- Model portfolio (positions, sizing, P&L against benchmarks).
- More indicators: backlog (remaining performance obligations), utility load forecasts, chip equipment orders.
- More companies and segments; confirm the tickers marked `# verify`.
