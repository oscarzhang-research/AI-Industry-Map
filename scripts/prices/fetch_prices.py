#!/usr/bin/env python3
"""Fetch daily market data for every listed company in the AI Industry Map.

Runs in GitHub Actions (see .github/workflows/market-data.yml). Writes, under data/:
  prices/<SAFE_SYMBOL>.csv   date,close,high,low  (split-adjusted closes, full history since START)
  splits.json                {symbol: [[date, ratio], ...]}
  fundamentals.json          {symbol: {...}}  market cap, valuation, consensus targets, next earnings
  valuation/<SAFE>.csv       one row per day of the valuation snapshot (P/E, EV/EBITDA, targets...), so
                             the history survives; Yahoo only serves today's values
  earnings.json              {symbol: {next, history}}  report dates, consensus EPS and revenue, results
  fx.json                    {asOf, rates: {CCY: units per 1 USD}}
  status.json                run summary

The full history is re-downloaded on every run. That keeps split adjustments consistent, and because
past rows do not change, git diffs stay small (one new line per symbol per day).

Usage:
  python scripts/prices/fetch_prices.py                 # all symbols + fundamentals
  python scripts/prices/fetch_prices.py --markets asia  # only Asia-Pacific listings (morning run)
  python scripts/prices/fetch_prices.py --no-fundamentals --only NVDA,MU
"""
from __future__ import annotations

import argparse
import glob
import json
import math
import os
import re
import sys
import time
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import yaml

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
DATA = os.path.join(ROOT, "data")
PRICES = os.path.join(DATA, "prices")
VALUATION = os.path.join(DATA, "valuation")
# Valuation history columns -> keys of the cleaned fundamentals record.
VAL_COLUMNS = {
    "pe": "trailingPE",
    "fpe": "forwardPE",
    "ev_ebitda": "evToEbitda",
    "ps": "priceToSales",
    "mcap": "marketCap",
    "tgt": "targetMean",
    "tgt_hi": "targetHigh",
    "tgt_lo": "targetLow",
    "analysts": "analysts",
    "rec": "recommendation",
}
# Earnings: only names reporting within this window get the extra (slower) Yahoo calls.
EARN_DAYS_BACK = 10
EARN_DAYS_AHEAD = 21
EARN_MAX_SYMBOLS = 160
EARN_HISTORY = 8
EARN_REFRESH_HOURS = 8  # several runs a day: refresh a name at most this often unless it reports around now
EARN_PENDING_DAYS = 30  # keep asking for a report this long after its date
EARN_STALE_DAYS = 100  # a record whose newest report is older has missed one
EARN_CATCH_UP = 30  # names without a current record refreshed per run, core companies first
EARN_RETRY_DAYS = 7  # ask again about a catch-up name that had nothing new
EARN_REVENUE_DAYS = 30  # keep asking this long after a report for the revenue Yahoo posts days later
EARN_REVENUE_LAG_DAYS = 100  # a report's quarter ended at most this long before it
EARN_REPAIR = 30  # names per run whose newest report repeats the previous quarter's revenue
EARN_FAILING_DAYS = 3  # a name whose calls failed this recently waits behind the other catch-up names
EARN_SPLIT_DAYS = 2  # a name is still asked about this many days after a split
EARN_ANNUAL_LAG_DAYS = 125  # mainland annual reports come up to four months after the year ends
EARN_FOLLOWED_DAYS = 45  # and the first quarter's report within this many days of them
START = "2022-10-01"  # a few weeks before ChatGPT's launch: covers the whole AI cycle
ASIA_SUFFIXES = (".T", ".KS", ".KQ", ".HK", ".SS", ".SZ", ".TW", ".TWO", ".AX")
ASIA_INDICES = {"^TWII", "^KS11", "^N225", "^HSI"}
BATCH = 40
INFO_FIELDS = {
    "marketCap": "marketCap",
    "currency": "currency",
    "financialCurrency": "financialCurrency",
    "trailingPE": "trailingPE",
    "forwardPE": "forwardPE",
    "priceToSalesTrailing12Months": "priceToSales",
    "enterpriseToEbitda": "evToEbitda",
    "targetMeanPrice": "targetMean",
    "targetHighPrice": "targetHigh",
    "targetLowPrice": "targetLow",
    "numberOfAnalystOpinions": "analysts",
    "recommendationKey": "recommendation",
    "sharesOutstanding": "sharesOutstanding",
    "fiftyTwoWeekHigh": "high52",
    "fiftyTwoWeekLow": "low52",
    "dividendYield": "dividendYield",
}


def safe_symbol(symbol: str) -> str:
    """File-system safe name; must match safeSymbol() in src/lib/symbols.ts."""
    return re.sub(r"[^A-Za-z0-9.\-]", "_", symbol)


def load_yaml(path: str):
    with open(path, encoding="utf-8") as f:
        return yaml.safe_load(f) or {}


def load_universe() -> tuple[list[str], set[str], list[str], list[str]]:
    """Return (all symbols, default symbols that get fundamentals, benchmark symbols, fx currencies)."""
    symbols: list[str] = []
    defaults: set[str] = set()
    for path in sorted(glob.glob(os.path.join(ROOT, "content", "companies", "*.yaml"))):
        doc = load_yaml(path)
        for cid, rec in (doc.get("companies") or {}).items():
            if not isinstance(rec, dict) or rec.get("listing") != "listed":
                continue
            for i, t in enumerate(rec.get("tickers") or []):
                sym = (t or {}).get("symbol")
                if not sym:
                    continue
                if sym not in symbols:
                    symbols.append(sym)
                if i == 0:
                    defaults.add(sym)
    bench = load_yaml(os.path.join(ROOT, "content", "benchmarks.yaml"))
    bench_syms = [b["symbol"] for b in bench.get("benchmarks", []) if b.get("symbol")]
    extra = [s for s in bench.get("extraSymbols", []) or []]
    for s in bench_syms + extra:
        if s not in symbols:
            symbols.append(s)
    fx = [c for c in bench.get("fx", []) if c and c != "USD"]
    return symbols, defaults, bench_syms, fx


def is_asia(symbol: str) -> bool:
    return symbol.endswith(ASIA_SUFFIXES) or symbol in ASIA_INDICES


# Exchange time zone and closing time, by symbol suffix (no suffix: US). A run during a session would
# otherwise store the day's price so far as its close; that row is left for the run after the close.
SESSIONS = [
    ((".T",), "Asia/Tokyo", (15, 30)),
    ((".KS", ".KQ"), "Asia/Seoul", (15, 30)),
    ((".TW", ".TWO"), "Asia/Taipei", (13, 30)),
    ((".HK",), "Asia/Hong_Kong", (16, 10)),
    ((".SS", ".SZ"), "Asia/Shanghai", (15, 0)),
    ((".AX",), "Australia/Sydney", (16, 10)),
    ((".L",), "Europe/London", (16, 35)),
    ((".AS", ".PA", ".DE", ".MI", ".MC", ".BR", ".VI", ".SW", ".CO", ".HE", ".ST", ".OL"), "Europe/Berlin", (17, 35)),
    ((".TO",), "America/Toronto", (16, 0)),
]
SESSION_INDICES = {"^TWII": "Asia/Taipei", "^KS11": "Asia/Seoul", "^N225": "Asia/Tokyo", "^HSI": "Asia/Hong_Kong"}


def session_of(symbol: str) -> tuple[str, tuple[int, int]]:
    if symbol in SESSION_INDICES:
        tz = SESSION_INDICES[symbol]
        return tz, next(close for _, z, close in SESSIONS if z == tz)
    for suffixes, tz, close in SESSIONS:
        if symbol.endswith(suffixes):
            return tz, close
    return "America/New_York", (16, 0)


def session_open_day(symbol: str, now: datetime | None = None) -> str | None:
    """The exchange's local date while its session for that date has not closed (plus 15 minutes), else None."""
    tz, (h, m) = session_of(symbol)
    local = (now or datetime.now(timezone.utc)).astimezone(ZoneInfo(tz))
    close = local.replace(hour=h, minute=m, second=0, microsecond=0) + timedelta(minutes=15)
    return local.strftime("%Y-%m-%d") if local < close else None


def fmt(x: float) -> str:
    if x is None or (isinstance(x, float) and (math.isnan(x) or math.isinf(x))):
        return ""
    s = f"{float(x):.4f}".rstrip("0").rstrip(".")
    return s if s not in ("", "-0") else "0"


def frame_for(df, symbol: str, multi: bool):
    """Pull one symbol's OHLC frame out of a yf.download result."""
    import pandas as pd

    if df is None or len(df) == 0:
        return None
    if multi:
        if isinstance(df.columns, pd.MultiIndex):
            lv0 = df.columns.get_level_values(0)
            lv1 = df.columns.get_level_values(1)
            if symbol in set(lv0):
                sub = df[symbol]
            elif symbol in set(lv1):
                sub = df.xs(symbol, axis=1, level=1)
            else:
                return None
        else:
            return None
    else:
        sub = df
        if isinstance(sub.columns, pd.MultiIndex):
            sub = sub.droplevel(1 if symbol in set(sub.columns.get_level_values(1)) else 0, axis=1)
    if "Close" not in sub.columns:
        return None
    sub = sub.dropna(subset=["Close"])
    return sub if len(sub) else None


def download_batch(symbols: list[str], attempts: int = 4):
    import yfinance as yf

    delay = 5.0
    for attempt in range(1, attempts + 1):
        try:
            return yf.download(
                tickers=symbols,
                start=START,
                interval="1d",
                auto_adjust=False,
                actions=True,
                group_by="ticker",
                threads=True,
                progress=False,
                multi_level_index=True,
            )
        except Exception as exc:  # rate limits and transient network errors
            print(f"  batch attempt {attempt} failed: {exc}", file=sys.stderr)
            if attempt == attempts:
                return None
            time.sleep(delay)
            delay *= 2
    return None


def stored_rows(path: str) -> list[str]:
    """Data rows of a stored price file; [] when there is none."""
    try:
        with open(path, encoding="utf-8") as f:
            return [ln for ln in f.read().splitlines()[1:] if ln.strip()]
    except OSError:
        return []


def kept_tail(stored: list[str], rows: list[str], unfinished: str | None) -> list[str]:
    """Stored rows newer than the newest downloaded row.

    For some hours after an exchange's local midnight Yahoo returns the last finished session as an
    empty bar, which frame_for drops; without this a later run removes a close an earlier run stored
    (Asian listings lost their latest day every afternoon, New York time). The rows are kept only when
    the stored file and the download agree on the newest downloaded day: after a split Yahoo rescales
    the whole history, and the stored rows would no longer fit it."""
    if not stored or not rows:
        return []
    day, close = rows[-1].split(",")[:2]
    same = next((ln.split(",") for ln in stored if ln.startswith(day + ",")), None)
    try:
        agree = same is not None and abs(float(same[1]) / float(close) - 1) < 0.005
    except (ValueError, ZeroDivisionError, IndexError):
        agree = False
    if not agree:
        return []
    return [ln for ln in stored if day < ln.split(",")[0] != unfinished]


def write_csv(symbol: str, frame) -> int:
    rows = []
    unfinished = session_open_day(symbol)
    for idx, r in frame.iterrows():
        d = idx.strftime("%Y-%m-%d")
        if d == unfinished:
            continue  # today's session is still open: not a close yet
        rows.append(f"{d},{fmt(r.get('Close'))},{fmt(r.get('High'))},{fmt(r.get('Low'))}")
    path = os.path.join(PRICES, safe_symbol(symbol) + ".csv")
    rows += kept_tail(stored_rows(path), rows, unfinished)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(["date,close,high,low"] + rows) + "\n")
    return len(rows)


def splits_from(frame) -> list[list]:
    if "Stock Splits" not in frame.columns:
        return []
    s = frame["Stock Splits"]
    out = []
    for idx, v in s.items():
        try:
            ratio = float(v)
        except (TypeError, ValueError):
            continue
        if ratio and ratio != 0 and ratio != 1:
            out.append([idx.strftime("%Y-%m-%d"), round(ratio, 6)])
    return out


def clean_info(info: dict, tz: str = "America/New_York") -> dict:
    """The fields the site uses from Yahoo's info. `tz` is the listing's time zone: the next report date is
    the calendar day there (a Seoul report at 8am is still the evening before in New York or UTC)."""
    out = {}
    for src, dst in INFO_FIELDS.items():
        v = info.get(src)
        if v is None:
            continue
        if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
            continue
        if dst in ("currency", "financialCurrency") and not re.fullmatch(r"[A-Za-z]{3}", str(v)):
            continue  # shown on the site: a currency is a three-letter code or nothing
        out[dst] = v
    # Upcoming earnings: Yahoo exposes epoch seconds.
    for key in ("earningsTimestampStart", "earningsTimestamp", "earningsTimestampEnd"):
        ts = info.get(key)
        if isinstance(ts, (int, float)) and ts > 0:
            day = datetime.fromtimestamp(ts, tz=ZoneInfo(tz)).strftime("%Y-%m-%d")
            if day >= datetime.now(ZoneInfo(tz)).strftime("%Y-%m-%d"):
                out["nextEarnings"] = day
                out["earningsEstimated"] = bool(info.get("isEarningsDateEstimate", False))
                break
    return out


def fetch_fundamentals(symbols: list[str], previous: dict) -> tuple[dict, list[str]]:
    import yfinance as yf

    result = dict(previous)
    failed = []
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    for i, sym in enumerate(symbols):
        info = None
        for attempt in range(3):
            try:
                info = yf.Ticker(sym).info or {}
                break
            except Exception as exc:
                print(f"  info {sym} attempt {attempt + 1}: {exc}", file=sys.stderr)
                time.sleep(3 * (attempt + 1))
        if info:
            rec = clean_info(info, session_of(sym)[0])
            if rec:
                rec["asOf"] = today
                result[sym] = rec
            else:
                failed.append(sym)
        else:
            failed.append(sym)
        time.sleep(0.4)
        if (i + 1) % 50 == 0:
            print(f"  fundamentals {i + 1}/{len(symbols)}")
    return result, failed


def fmt_cell(v) -> str:
    """A CSV cell for the valuation history: numbers trimmed, text kept, missing left blank."""
    if v is None:
        return ""
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, (int, float)):
        return fmt(v)
    return re.sub(r"[,\n\r]", " ", str(v)).strip()


def append_valuation(symbol: str, rec: dict, day: str) -> None:
    """Add today's valuation snapshot to data/valuation/<SAFE>.csv (a rerun on the same day replaces the row)."""
    os.makedirs(VALUATION, exist_ok=True)
    path = os.path.join(VALUATION, safe_symbol(symbol) + ".csv")
    header = "date," + ",".join(VAL_COLUMNS)
    rows: list[str] = []
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            lines = [ln.rstrip("\n") for ln in f if ln.strip()]
        if lines and lines[0] == header:
            rows = [ln for ln in lines[1:] if not ln.startswith(day + ",")]
    rows.append(",".join([day] + [fmt_cell(rec.get(key)) for key in VAL_COLUMNS.values()]))
    rows.sort()
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(header + "\n" + "\n".join(rows) + "\n")


def last_price_date(symbol: str) -> str | None:
    """Date of the newest row in data/prices/<SAFE>.csv."""
    path = os.path.join(PRICES, safe_symbol(symbol) + ".csv")
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 200))
            tail = f.read().decode("utf-8", "ignore").strip().splitlines()
    except OSError:
        return None
    day = tail[-1].split(",")[0] if tail else ""
    return day if re.match(r"^\d{4}-\d{2}-\d{2}$", day) else None


def load_tiers() -> dict[str, str]:
    """Default ticker -> company tier (core, focus, watch), used to order the earnings calls."""
    tiers: dict[str, str] = {}
    for path in sorted(glob.glob(os.path.join(ROOT, "content", "companies", "*.yaml"))):
        for rec in (load_yaml(path).get("companies") or {}).values():
            if isinstance(rec, dict) and rec.get("listing") == "listed" and rec.get("tickers"):
                sym = (rec["tickers"][0] or {}).get("symbol")
                if sym:
                    tiers[sym] = rec.get("tier", "watch")
    return tiers


def num(v):
    """A finite float, or None for NaN, missing or non-numeric values."""
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(x) or math.isinf(x) else x


def local_time(ts, tz: str):
    """A report timestamp in the listing's time zone; None when it carries no zone."""
    try:
        return ts.tz_convert(tz) if getattr(ts, "tzinfo", None) else None
    except Exception:
        return None


def report_time(ts, tz: str = "America/New_York", close: tuple[int, int] = (16, 0)) -> str | None:
    """'bmo' (before the listing's market opens) or 'amc' (after it closes), when the hour says so."""
    local = local_time(ts, tz)
    if local is None or (local.hour == 0 and local.minute == 0):
        return None  # date only
    if local.hour < 9 or (tz == "America/New_York" and local.hour == 9 and local.minute < 30):
        return "bmo"
    if (local.hour, local.minute) >= close:
        return "amc"
    return None


def earnings_rows(ticker, tz: str = "America/New_York", close: tuple[int, int] = (16, 0)) -> list[dict]:
    """Report dates with consensus and reported EPS (Yahoo's earnings calendar), newest first. Dates are
    calendar days where the company is listed: Yahoo's timestamps are in New York time, where an Asian
    morning report is still the day before."""
    df = ticker.get_earnings_dates(limit=12)
    out = []
    if df is None or len(df) == 0:
        return out
    for ts, r in df.iterrows():
        out.append(
            {
                "date": (local_time(ts, tz) or ts).strftime("%Y-%m-%d"),
                "time": report_time(ts, tz, close),
                "epsEst": num(r.get("EPS Estimate")),
                "epsActual": num(r.get("Reported EPS")),
                "surprise": num(r.get("Surprise(%)")),
            }
        )
    out.sort(key=lambda x: x["date"], reverse=True)
    return out


def quarter_estimate(frame) -> tuple[float | None, int | None]:
    """Average estimate and analyst count for the current quarter ('0q') from an estimate table."""
    try:
        row = frame.loc["0q"]
    except Exception:
        return None, None
    n = num(row.get("numberOfAnalysts"))
    return num(row.get("avg")), int(n) if n is not None else None


def latest_revenue(ticker, report_day: str, reach: int | None = None, taken=()) -> tuple[float | None, str | None]:
    """Total revenue of the quarter a report covers: the latest quarter ending at most `reach` days before the
    report (EARN_REVENUE_LAG_DAYS) that is not in `taken`, the quarters of later reports.

    A report comes 2 to 13 weeks after its quarter ends, and the quarter before ended at least 14 weeks
    earlier. On report day Yahoo often has not posted the new quarter yet; a longer reach then took the
    previous quarter's revenue for the new report.
    """
    reach = EARN_REVENUE_LAG_DAYS if reach is None else reach
    try:
        q = ticker.quarterly_income_stmt
    except Exception:
        return None, None
    if q is None or len(q) == 0 or "Total Revenue" not in q.index:
        return None, None
    rd = date.fromisoformat(report_day)
    best = None
    for col in q.columns:
        try:
            end = col.date()
        except AttributeError:
            continue
        lag = (rd - end).days
        if 0 <= lag <= reach and end.isoformat() not in taken and (best is None or end > best[0]):
            v = num(q.loc["Total Revenue", col])
            if v is not None:
                best = (end, v)
    return (best[1], best[0].isoformat()) if best else (None, None)


def parse_day(text) -> date | None:
    try:
        return date.fromisoformat(str(text)[:10])
    except ValueError:
        return None


def parse_time(value) -> datetime | None:
    """A stored timestamp as an aware datetime; None for anything else (a missing, null or malformed value
    in one record must not stop the whole earnings step)."""
    if not isinstance(value, str):
        return None
    try:
        at = datetime.fromisoformat(value)
    except ValueError:
        return None
    return at if at.tzinfo is not None else at.replace(tzinfo=timezone.utc)


def recently_checked(prev: dict, now: datetime) -> bool:
    """Asked about in the last EARN_REFRESH_HOURS (answered or failed), with no report due or awaited
    within a day either side."""
    tried = [t for t in (parse_time(prev.get("checkedAt")), parse_time(prev.get("failedAt"))) if t is not None]
    if not tried:
        return False
    days = [parse_day((prev.get(k) or {}).get("date")) for k in ("next", "pending")]
    around = any(d is not None and abs((d - now.date()).days) <= 1 for d in days)
    return not around and now - max(tried) < timedelta(hours=EARN_REFRESH_HOURS)


def share_splits(splits: list | None, least: float = 1.5) -> list[tuple[date, float]]:
    """(day, ratio) of the share splits and consolidations of at least `least` either way.

    data/splits.json also carries small spin-off adjustments (MOD 1.086), which leave EPS comparable.
    """
    out = []
    for day, ratio in splits or []:
        d = parse_day(day)
        try:
            r = float(ratio)
        except (TypeError, ValueError):
            continue
        if d is not None and r > 0 and (r >= least or r <= 1 / least):
            out.append((d, r))
    return out


def split_since(symbol: str, splits: list | None, checked: datetime | None) -> date | None:
    """The newest split a record has not been checked after, with two days to spare: Yahoo can take that long to
    restate the earnings. In mainland China and Taiwan, bonus issues and stock dividends of a few percent restate
    them too."""
    if checked is None:
        return None
    least = 1.04 if symbol.endswith((".SS", ".SZ", ".TW", ".TWO")) else 1.5
    days = [d for d, _ in share_splits(splits, least) if d >= checked.date() - timedelta(days=EARN_SPLIT_DAYS)]
    return max(days, default=None)


def on_todays_basis(prev: dict, splits: list | None) -> dict:
    """A stored record with its EPS figures divided by the splits since it was checked.

    Yahoo's rows replace the stored ones when it answers, but not always all of them, and a row left behind on
    the old share count reads as many times the others.
    """
    checked = parse_time(prev.get("checkedAt"))
    factor = 1.0
    for day, ratio in share_splits(splits):
        if checked is not None and day > checked.date():
            factor *= ratio
    if factor == 1.0:
        return prev

    def row(h: dict | None) -> dict | None:
        return h and {k: (v / factor if k in ("epsActual", "epsEst") and v is not None else v) for k, v in h.items()}

    out = {**prev, "history": [row(h) for h in prev.get("history") or []]}
    for key in ("next", "pending"):
        if prev.get(key):
            out[key] = row(prev[key])
    return out


def earnings_due(symbols: list[str], fundamentals: dict, previous: dict, tiers: dict[str, str], now: datetime, splits: dict | None = None, again: bool = False) -> list[str]:
    """Names to ask Yahoo about, most important first.

    First the names with a report inside the window (by Yahoo's next date or the one stored), and the
    names whose report date has passed without results (`pending`), the nearest report first. A report
    whose EPS is in but whose revenue is not stays due for a month, then weekly up to 100 days: Yahoo posts
    the quarter's income statement days after the EPS, and the next quarter's date moves the name out of the
    window. A split since the last check puts every stored EPS on the old basis, so such a name is due too.
    Then a limited number of names whose newest report repeats the previous quarter's revenue (looked up
    before the new quarter was posted), so the rebuilt record drops it. Then a limited catch-up: names with no record, or whose newest stored report is old, which means a report
    was missed or the name was never inside the window. A catch-up name that still has nothing new is
    asked again a week later. Names refreshed in the last few hours are left out before the caps: in
    earnings season the window holds more names than the cap, and the same ones would otherwise fill it
    on every run while the rest were never asked. `again` asks about them all the same (after a fix here).
    """
    today = now.date()
    lo, hi = today - timedelta(days=EARN_DAYS_BACK), today + timedelta(days=EARN_DAYS_AHEAD)

    def within(day, start: date = lo, end: date = hi) -> bool:
        d = parse_day(day)
        return d is not None and start <= d <= end

    rank = {"core": 0, "focus": 1, "watch": 2}
    order = lambda s: (rank.get(tiers.get(s, "watch"), 3), s)  # noqa: E731
    window, repair, catch_up = [], [], []
    distance: dict[str, int] = {}  # days between today and the name's nearest report inside the window
    for sym in symbols:
        prev = previous.get(sym) or {}
        if not again and recently_checked(prev, now):
            continue
        days = [
            abs((parse_day(d) - today).days)
            for d, start, end in (
                ((fundamentals.get(sym) or {}).get("nextEarnings"), lo, hi),
                ((prev.get("next") or {}).get("date"), lo, hi),
                ((prev.get("pending") or {}).get("date"), today - timedelta(days=EARN_PENDING_DAYS), today),
            )
            if within(d, start, end)
        ]
        checked_at = parse_time(prev.get("checkedAt"))
        newest_row = (prev.get("history") or [{}])[0]
        reported = parse_day(newest_row.get("date"))
        age = (today - reported).days if reported is not None else None
        # The newest report without revenue: at every refresh for a month, then once a week while the quarter
        # can still be looked up (a row that lost a wrong revenue can be older than a month).
        if (
            age is not None
            and newest_row.get("epsActual") is not None
            and newest_row.get("revActual") is None
            and 0 <= age <= EARN_REVENUE_LAG_DAYS
            and (age < EARN_REVENUE_DAYS or checked_at is None or now - checked_at >= timedelta(days=EARN_RETRY_DAYS))
        ):
            days.append(age)
        split_day = split_since(sym, (splits or {}).get(sym), checked_at)
        if split_day is not None:
            days.append(abs((today - split_day).days))
        if days:
            distance[sym] = min(days)
            window.append(sym)
            continue
        hist = prev.get("history") or []
        if len(hist) >= 2 and hist[0].get("period") and hist[0].get("period") == hist[1].get("period"):
            repair.append(sym)  # the newest report holds the previous quarter's revenue: rebuilt, it is asked again
            continue
        newest = parse_day(((prev.get("history") or [{}])[0]).get("date"))
        # Records of listings outside New York written before dates were local carry New York dates: redo them once.
        old_dates = bool(prev.get("history")) and prev.get("dates") != "local" and session_of(sym)[0] != "America/New_York"
        if newest is None or old_dates or (today - newest).days > EARN_STALE_DAYS:
            if checked_at is None or old_dates or now - checked_at >= timedelta(days=EARN_RETRY_DAYS):
                catch_up.append(sym)

    def failing(sym: str) -> bool:
        """Yahoo's calls for this name failed in the last few days: it goes behind the names that answer."""
        failed = parse_time((previous.get(sym) or {}).get("failedAt"))
        return failed is not None and now - failed < timedelta(days=EARN_FAILING_DAYS)

    return (
        sorted(window, key=lambda s: (distance[s], *order(s)))[:EARN_MAX_SYMBOLS]
        + sorted(repair, key=order)[:EARN_REPAIR]
        + sorted(catch_up, key=lambda s: (failing(s), *order(s)))[:EARN_CATCH_UP]
    )


def earnings_record(prev: dict, rows: list[dict], estimates: tuple, estimated: bool, now: datetime, revenue_of, symbol: str = "") -> dict:
    """The stored record for one name, from Yahoo's report rows and what the last run stored.

    Yahoo's quarter estimates roll forward once a company reports, so the consensus is frozen from the
    last run before the report date and paired with the reported figures afterwards. The figures can
    arrive days after the date: until they do, the expected report stays in `pending` so the name keeps
    being asked about (it used to drop out of the window, and the report was never recorded).
    """
    rev_est, rev_n, eps_est0, eps_n = estimates
    today = now.date()
    today_s = today.isoformat()
    future = sorted((r for r in rows if r["date"] >= today_s and r["epsActual"] is None), key=lambda r: r["date"])
    past = [r for r in rows if r["epsActual"] is not None]
    rec: dict = {"updatedAt": today_s, "checkedAt": now.isoformat(timespec="minutes"), "dates": "local"}
    if future:
        nxt = dict(future[0])
        nxt.pop("epsActual", None)
        nxt.pop("surprise", None)
        # For Tokyo listings Yahoo's calendar repeats the estimate of the same quarter a year before.
        if nxt.get("epsEst") is None or symbol.endswith(".T"):
            nxt["epsEst"] = eps_est0
        nxt.update({"epsN": eps_n, "revEst": rev_est, "revN": rev_n, "asOf": today_s, "estimated": estimated})
        rec["next"] = {k: v for k, v in nxt.items() if v is not None}

    # The report we are waiting for: the stored next date once it is not the upcoming one any more.
    expected = None
    for cand in (prev.get("pending"), prev.get("next")):
        day = parse_day((cand or {}).get("date"))
        if day is not None and day <= today and cand["date"] != (rec.get("next") or {}).get("date"):
            expected = cand
    exp_day = parse_day(expected["date"]) if expected else None

    history = {h["date"]: h for h in prev.get("history") or []}
    fresh = {r["date"] for r in past}
    matched = False
    for r in past[:EARN_HISTORY]:
        day = parse_day(r["date"])
        # The same report stored under a neighbouring date (New York time, before dates were local): take over
        # what was recorded with it, and drop the old row.
        twins = [d for d in history if d not in fresh and abs((parse_day(d) - day).days) <= 2]
        h = {}
        for d in twins:
            h.update(history.pop(d))
        h.update(history.get(r["date"]) or {})
        h.update({k: v for k, v in r.items() if v is not None})
        if r["time"] is None:
            h.pop("time", None)
        if exp_day is not None and abs((parse_day(r["date"]) - exp_day).days) <= 3:
            matched = True
            if expected.get("revEst") is not None and "revEst" not in h:
                h["revEst"] = expected["revEst"]  # the consensus Yahoo showed before this report
        history[r["date"]] = h
    if exp_day is not None and not matched and (today - exp_day).days <= EARN_PENDING_DAYS:
        rec["pending"] = {k: expected[k] for k in ("date", "time", "epsEst", "epsN", "revEst", "revN", "asOf") if k in expected}
    rec["history"] = with_revenue(merge_repeated_reports(list(history.values())), revenue_of)[:EARN_HISTORY]
    return rec


def with_revenue(rows: list[dict], revenue_of) -> list[dict]:
    """Rows with the revenue of the quarter each report covers, newest first.

    revenue_of(day, reach, taken) looks it up: the latest quarter ending at most `reach` days before the report
    that no later report has.

    Two kinds of wrong quarter are taken away first (settleQuarters in src/lib/earnings.ts does the same for the
    site). A row looked up before Yahoo had the new quarter carries the previous one, which ended more than 100
    days before it. And mainland companies publish the annual report in April and the first quarter's days later:
    by the time Yahoo has the March quarter it is the latest one before both, and it belongs to the later report.
    """
    out = [dict(h) for h in sorted(rows, key=lambda h: h["date"], reverse=True)]
    taken: set[str] = set()
    for i, h in enumerate(out):
        day = parse_day(h["date"])
        newer = out[i - 1] if i else None
        followed = newer is not None and (parse_day(newer["date"]) - day).days <= EARN_FOLLOWED_DAYS
        reach = EARN_ANNUAL_LAG_DAYS if followed else EARN_REVENUE_LAG_DAYS
        end = parse_day(h.get("period"))
        if end is not None:
            lag = (day - end).days
            if followed and lag <= 31 and not newer.get("period") and newer.get("epsActual") is not None and h["period"] not in taken:
                newer["period"], newer["revActual"] = h["period"], h.get("revActual")
                taken.add(h["period"])
            if h["period"] in taken or lag > reach:
                h.pop("period", None)
                h.pop("revActual", None)
        if "revActual" not in h and h.get("epsActual") is not None:
            rev, period = revenue_of(h["date"], reach, taken)
            end = parse_day(period)
            if rev is not None and end is not None and period not in taken and 0 <= (day - end).days <= reach:
                h["revActual"], h["period"] = rev, period
        if h.get("period"):
            taken.add(h["period"])
    return out


def merge_repeated_reports(rows: list[dict]) -> list[dict]:
    """One row per report: Yahoo sometimes lists a report twice, days apart, with the same EPS figures.

    Rows less than 15 days apart with identical actual and estimated EPS are the same report. The row with a
    period or revenue figures is kept (else the earlier date), with anything only the other row has.
    """
    def has_revenue(h: dict) -> bool:
        return any(h.get(k) is not None for k in ("period", "revActual", "revEst"))

    out: list[dict] = []
    for h in sorted(rows, key=lambda h: h["date"]):
        last = out[-1] if out else None
        if (
            last is not None
            and h.get("epsActual") is not None
            and h.get("epsEst") is not None
            and h.get("epsActual") == last.get("epsActual")
            and h.get("epsEst") == last.get("epsEst")
            and parse_day(h["date"]) is not None
            and parse_day(last["date"]) is not None
            and (parse_day(h["date"]) - parse_day(last["date"])).days < 15
        ):
            keep, other = (h, last) if has_revenue(h) and not has_revenue(last) else (last, h)
            out[-1] = {**other, **keep}
        else:
            out.append(h)
    return out


def fetch_earnings(symbols: list[str], fundamentals: dict, previous: dict, tiers: dict[str, str], splits: dict | None = None, again: bool = False) -> tuple[dict, list[str]]:
    """Consensus before each report and results after it; see earnings_due and earnings_record."""
    import yfinance as yf

    now = datetime.now(timezone.utc)
    result = {s: v for s, v in previous.items() if s in symbols}
    failed = []
    due = earnings_due(symbols, fundamentals, previous, tiers, now, splits, again)
    print(f"  earnings: asking about {len(due)} names", flush=True)
    for sym in due:
        prev = previous.get(sym) or {}
        try:
            t = yf.Ticker(sym)
            rows = earnings_rows(t, *session_of(sym))
            if not rows and prev.get("history"):
                # It had reports before, so an empty answer is a failure and not news: the record stays as it is.
                raise ValueError("no report rows")
            estimates = quarter_estimate(t.revenue_estimate) + quarter_estimate(t.earnings_estimate)
            estimated = bool((fundamentals.get(sym) or {}).get("earningsEstimated", False))
            stored = on_todays_basis(prev, (splits or {}).get(sym))
            result[sym] = earnings_record(stored, rows, estimates, estimated, now, lambda day, reach, taken, t=t: latest_revenue(t, day, reach, taken), sym)
        except Exception as exc:  # one name's odd answer must not cost the others their refresh
            print(f"  earnings {sym}: {exc}", file=sys.stderr)
            failed.append(sym)
            # Note the failure without calling the name checked: it is tried again at the next refresh and,
            # among catch-up names, after the ones that answer. Stamping it as checked made one Yahoo
            # outage push every catch-up name back a week. A record with no report is not shown on the site.
            result[sym] = {**prev, "failedAt": now.isoformat(timespec="minutes")}
            time.sleep(1.0)
            continue
        time.sleep(0.6)
    return result, failed


def fetch_fx(currencies: list[str], previous: dict) -> dict:
    pairs = [f"{c}=X" for c in currencies]
    df = download_batch(pairs)
    rates = dict((previous or {}).get("rates", {}))
    for c, p in zip(currencies, pairs):
        fr = frame_for(df, p, multi=True)
        if fr is not None and len(fr):
            rates[c] = round(float(fr["Close"].iloc[-1]), 6)
    rates["USD"] = 1.0
    return {"asOf": datetime.now(timezone.utc).strftime("%Y-%m-%d"), "rates": rates}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--markets", choices=["all", "asia"], default="all")
    ap.add_argument("--no-fundamentals", action="store_true")
    ap.add_argument("--only", default="", help="comma-separated symbols")
    ap.add_argument("--refresh-earnings", action="store_true", help="ask about the names due for earnings even if they were asked in the last hours")
    args = ap.parse_args()

    os.makedirs(PRICES, exist_ok=True)
    started = time.time()
    symbols, defaults, bench_syms, fx = load_universe()
    if args.only:
        wanted = [s.strip() for s in args.only.split(",") if s.strip()]
        symbols = [s for s in symbols if s in wanted] or wanted
    if args.markets == "asia":
        symbols = [s for s in symbols if is_asia(s)]
    print(f"{len(symbols)} symbols to fetch ({args.markets})")

    splits_path = os.path.join(DATA, "splits.json")
    splits = load_json(splits_path, {})
    ok, failed = [], []
    for start in range(0, len(symbols), BATCH):
        batch = symbols[start : start + BATCH]
        df = download_batch(batch)
        for sym in batch:
            fr = frame_for(df, sym, multi=True)
            if fr is None:
                failed.append(sym)
                continue
            n = write_csv(sym, fr)
            sp = splits_from(fr)
            if sp:
                splits[sym] = sp
            elif sym in splits and not sp:
                pass  # keep previously recorded splits
            ok.append(sym)
        print(f"  prices {min(start + BATCH, len(symbols))}/{len(symbols)}")
        time.sleep(1.5)

    # Retry failures one by one (batch downloads occasionally drop a symbol).
    retry = list(failed)
    failed = []
    for sym in retry:
        df = download_batch([sym], attempts=2)
        fr = frame_for(df, sym, multi=True) if df is not None else None
        if fr is None and df is not None:
            fr = frame_for(df, sym, multi=False)
        if fr is None:
            failed.append(sym)
            continue
        write_csv(sym, fr)
        sp = splits_from(fr)
        if sp:
            splits[sym] = sp
        ok.append(sym)
        time.sleep(1.0)

    save_json(splits_path, splits)

    fund_failed: list[str] = []
    earn_failed: list[str] = []
    if not args.no_fundamentals and args.markets == "all":
        fpath = os.path.join(DATA, "fundamentals.json")
        targets = [s for s in symbols if s in defaults]
        fund, fund_failed = fetch_fundamentals(targets, load_json(fpath, {}))
        save_json(fpath, fund)
        # Valuation history: only snapshots refreshed in this run (failed names keep yesterday's values),
        # dated by the listing's latest trading day so weekend and early-morning runs do not add rows.
        # Neither this nor the earnings step may stop the run: prices and fundamentals are already saved.
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        try:
            for sym in targets:
                rec = fund.get(sym)
                if rec and rec.get("asOf") == today:
                    append_valuation(sym, rec, last_price_date(sym) or today)
        except Exception as exc:
            print(f"  valuation history: {exc}", file=sys.stderr)
        epath = os.path.join(DATA, "earnings.json")
        try:
            earnings, earn_failed = fetch_earnings(targets, fund, load_json(epath, {}), load_tiers(), splits, args.refresh_earnings)
            save_json(epath, earnings)
        except Exception as exc:
            print(f"  earnings: {exc}", file=sys.stderr)
            earn_failed = ["(all)"]

    if fx and args.markets == "all":
        fxpath = os.path.join(DATA, "fx.json")
        save_json(fxpath, fetch_fx(fx, load_json(fxpath, {})))

    status = {
        "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "markets": args.markets,
        "symbols": len(symbols),
        "ok": len(ok),
        "failed": sorted(failed),
        "fundamentalsFailed": sorted(fund_failed),
        "earningsFailed": sorted(earn_failed),
        "seconds": round(time.time() - started, 1),
    }
    save_json(os.path.join(DATA, "status.json"), status)
    print(json.dumps(status, indent=2))
    # Fail the job only if almost nothing came back (e.g. Yahoo blocked the runner).
    return 0 if len(ok) >= max(1, int(0.5 * len(symbols))) else 1


def load_json(path: str, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save_json(path: str, obj) -> None:
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1, sort_keys=True)
        f.write("\n")


if __name__ == "__main__":
    sys.exit(main())
