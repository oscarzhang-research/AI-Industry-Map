"""Offline tests for fetch_prices.py. From the repository root:

    python3 -m unittest discover -s scripts/prices -p 'test_*.py'

No test touches the network; yfinance and pandas are not needed.
"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fetch_prices as fp  # noqa: E402


class Frame:
    """The part of a pandas frame write_csv uses: iterrows() over (timestamp, row)."""

    def __init__(self, *rows):
        self.rows = rows

    def iterrows(self):
        for day, close in self.rows:
            yield datetime.strptime(day, "%Y-%m-%d"), {"Close": close, "High": close + 1, "Low": close - 1}


def utc(text: str) -> datetime:
    return datetime.strptime(text, "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc)


class SessionTests(unittest.TestCase):
    def test_open_session_is_the_local_day_until_the_close(self):
        self.assertEqual(fp.session_open_day("000660.KS", utc("2026-11-10 03:50")), "2026-11-10")  # 12:50 in Seoul
        self.assertIsNone(fp.session_open_day("000660.KS", utc("2026-11-10 09:45")))  # 18:45 in Seoul
        self.assertEqual(fp.session_open_day("000660.KS", utc("2026-11-10 17:00")), "2026-11-11")  # 02:00 next day
        self.assertEqual(fp.session_open_day("NVDA", utc("2026-11-10 17:00")), "2026-11-10")
        self.assertIsNone(fp.session_open_day("NVDA", utc("2026-11-10 21:30")))


class KeptTailTests(unittest.TestCase):
    stored = ["2026-11-06,1132000,1217000,1089000", "2026-11-09,1136000,1193000,1116000", "2026-11-10,1212000,1242000,1190000"]

    def test_a_stored_close_survives_an_empty_latest_bar(self):
        rows = self.stored[:2]  # Yahoo returned Nov 10 as an empty bar
        self.assertEqual(fp.kept_tail(self.stored, rows, "2026-11-11"), self.stored[2:])

    def test_nothing_is_kept_when_the_download_is_complete(self):
        self.assertEqual(fp.kept_tail(self.stored, list(self.stored), None), [])

    def test_the_open_session_is_never_kept(self):
        stored = self.stored + ["2026-11-11,1250000,1260000,1200000"]  # written before the session rule existed
        self.assertEqual(fp.kept_tail(stored, self.stored[:2], "2026-11-11"), self.stored[2:3])

    def test_rescaled_history_drops_the_stored_tail(self):
        rows = ["2026-11-06,377333.3,405666.7,363000", "2026-11-09,378666.7,397666.7,372000"]  # after a 3-for-1 split
        self.assertEqual(fp.kept_tail(self.stored, rows, None), [])

    def test_no_overlap_or_no_file(self):
        self.assertEqual(fp.kept_tail([], self.stored[:2], None), [])
        self.assertEqual(fp.kept_tail(self.stored[2:], self.stored[:1], None), [])
        self.assertEqual(fp.kept_tail(self.stored, [], None), [])


class WriteCsvTests(unittest.TestCase):
    def run_at(self, when: str, frame: Frame, symbol: str = "000660.KS") -> list[str]:
        real = fp.session_open_day
        with mock.patch.object(fp, "session_open_day", lambda s, now=None: real(s, utc(when))):
            fp.write_csv(symbol, frame)
        with open(os.path.join(fp.PRICES, symbol + ".csv"), encoding="utf-8") as f:
            return f.read().splitlines()

    def test_a_later_run_with_an_empty_bar_keeps_the_close(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(fp, "PRICES", tmp):
            full = Frame(("2026-11-06", 1132000), ("2026-11-09", 1136000), ("2026-11-10", 1212000))
            lines = self.run_at("2026-11-10 09:45", full)
            self.assertEqual(lines[0], "date,close,high,low")
            self.assertEqual(lines[-1], "2026-11-10,1212000,1212001,1211999")
            short = Frame(("2026-11-06", 1132000), ("2026-11-09", 1136000))  # 17:00 UTC: Nov 10 came back empty
            self.assertEqual(self.run_at("2026-11-10 17:00", short), lines)
            # The next morning in Seoul the session is open: its row is dropped and Nov 10 stays.
            live = Frame(("2026-11-06", 1132000), ("2026-11-09", 1136000), ("2026-11-10", 1212000), ("2026-11-11", 1300000))
            self.assertEqual(self.run_at("2026-11-11 03:50", live), lines)


def row(day, est=None, actual=None):
    return {"date": day, "time": "amc", "epsEst": est, "epsActual": actual, "surprise": None}


NO_REVENUE = lambda day, *_: (None, None)  # noqa: E731
ESTIMATES = (120.0, 30, 2.5, 28)  # revenue estimate, analysts, EPS estimate, analysts


class EarningsTests(unittest.TestCase):
    prev = {
        "updatedAt": "2026-10-27",
        "checkedAt": "2026-10-27T21:50+00:00",
        "next": {"date": "2026-10-28", "time": "amc", "epsEst": 2.0, "epsN": 30, "revEst": 100.0, "revN": 28, "asOf": "2026-10-27"},
        "history": [{"date": "2026-07-29", "epsEst": 1.8, "epsActual": 1.9, "revActual": 90.0}],
    }

    def test_a_report_whose_figures_arrive_late_is_still_recorded(self):
        # The day after the report Yahoo lists the next date but not yet the reported EPS.
        rows = [row("2027-01-27", 2.5), row("2026-10-28", 2.0), row("2026-07-29", 1.8, 1.9)]
        rec = fp.earnings_record(self.prev, rows, ESTIMATES, True, utc("2026-10-29 21:50"), NO_REVENUE)
        self.assertEqual(rec["next"]["date"], "2027-01-27")
        self.assertEqual(rec["pending"]["date"], "2026-10-28")
        self.assertEqual(rec["pending"]["revEst"], 100.0)
        self.assertEqual(rec["history"][0]["date"], "2026-07-29")
        # A week later Yahoo's next date is far outside the window, but the name is still asked about.
        fundamentals = {"META": {"nextEarnings": "2027-01-27"}}
        now = utc("2026-11-05 21:50")
        self.assertEqual(fp.earnings_due(["META"], fundamentals, {"META": rec}, {"META": "core"}, now), ["META"])
        rows = [row("2027-01-27", 2.5), row("2026-10-28", 2.0, 2.2), row("2026-07-29", 1.8, 1.9)]
        rec2 = fp.earnings_record(rec, rows, ESTIMATES, True, now, lambda day, *_: (104.0, "2026-09-30") if day == "2026-10-28" else (None, None))
        self.assertNotIn("pending", rec2)
        self.assertEqual(rec2["history"][0], {"date": "2026-10-28", "time": "amc", "epsEst": 2.0, "epsActual": 2.2,
                                              "revEst": 100.0, "revActual": 104.0, "period": "2026-09-30"})
        self.assertEqual(rec2["history"][1]["revActual"], 90.0)

    def test_the_report_day_itself_is_not_pending(self):
        rows = [row("2026-10-28", 2.0), row("2026-07-29", 1.8, 1.9)]
        rec = fp.earnings_record(self.prev, rows, ESTIMATES, False, utc("2026-10-28 12:00"), NO_REVENUE)
        self.assertEqual(rec["next"]["date"], "2026-10-28")
        self.assertNotIn("pending", rec)

    def test_a_report_a_day_off_the_expected_date_gets_the_frozen_consensus(self):
        rows = [row("2026-10-29", 2.0, 2.1), row("2026-07-29", 1.8, 1.9)]
        rec = fp.earnings_record(self.prev, rows, ESTIMATES, False, utc("2026-10-30 12:00"), NO_REVENUE)
        self.assertEqual(rec["history"][0]["revEst"], 100.0)
        self.assertNotIn("pending", rec)

    def test_waiting_ends_after_a_month(self):
        rows = [row("2026-07-29", 1.8, 1.9)]
        rec = fp.earnings_record(self.prev, rows, ESTIMATES, False, utc("2026-11-10 12:00"), NO_REVENUE)
        self.assertEqual(rec["pending"]["date"], "2026-10-28")
        rec = fp.earnings_record(rec, rows, ESTIMATES, False, utc("2026-12-01 12:00"), NO_REVENUE)
        self.assertNotIn("pending", rec)

    def test_catch_up_follows_the_window_and_waits_a_week_between_tries(self):
        now = utc("2026-11-10 21:40")
        previous = {
            "WIN": {"next": {"date": "2026-11-12"}, "history": [{"date": "2026-08-12"}]},
            "OLD": {"history": [{"date": "2026-07-28"}]},  # missed its October report
            "FRESH": {"history": [{"date": "2026-10-20"}]},
            "TRIED": {"history": [], "checkedAt": "2026-11-08T21:40+00:00"},
            "RETRY": {"history": [], "checkedAt": "2026-11-01T21:40+00:00"},
        }
        symbols = ["NEW", "WIN", "OLD", "FRESH", "TRIED", "RETRY", "SOON"]
        fundamentals = {"SOON": {"nextEarnings": "2026-11-20"}}
        tiers = {"OLD": "core", "NEW": "focus", "WIN": "watch", "SOON": "focus", "RETRY": "watch"}
        self.assertEqual(fp.earnings_due(symbols, fundamentals, previous, tiers, now), ["WIN", "SOON", "OLD", "NEW", "RETRY"])
        with mock.patch.object(fp, "EARN_CATCH_UP", 1):
            self.assertEqual(fp.earnings_due(symbols, fundamentals, previous, tiers, now), ["WIN", "SOON", "OLD"])

    def test_a_report_without_revenue_is_asked_about_until_the_revenue_arrives(self):
        # MU reported on 12-17; the day after, Yahoo had the EPS but not the quarter's income statement.
        rows = [row("2027-03-18", 9.0), row("2026-12-17", 4.0, 4.6), row("2026-09-23", 3.0, 3.1)]
        prev = {"checkedAt": "2026-12-16T21:50+00:00", "next": {"date": "2026-12-17", "epsEst": 4.0}, "history": [{"date": "2026-09-23", "epsEst": 3.0, "epsActual": 3.1, "revActual": 11.3}], "dates": "local"}
        rec = fp.earnings_record(prev, rows, ESTIMATES, False, utc("2026-12-18 21:50"), NO_REVENUE)
        self.assertNotIn("revActual", rec["history"][0])
        self.assertEqual(rec["next"]["date"], "2027-03-18")  # outside the window
        now = utc("2026-12-30 21:41")
        self.assertEqual(fp.earnings_due(["MU"], {}, {"MU": rec}, {"MU": "core"}, now), ["MU"])
        self.assertEqual(fp.earnings_due(["MU"], {}, {"MU": dict(rec, checkedAt="2026-12-30T19:41+00:00")}, {}, now), [])  # once per refresh
        rec2 = fp.earnings_record(rec, rows, ESTIMATES, False, now, lambda day, *_: (13.6, "2026-11-27") if day == "2026-12-17" else (None, None))
        self.assertEqual([h["date"] for h in rec2["history"]], ["2026-12-17", "2026-09-23"])
        self.assertEqual((rec2["history"][0]["revActual"], rec2["history"][0]["period"]), (13.6, "2026-11-27"))
        self.assertEqual(fp.earnings_due(["MU"], {}, {"MU": rec2}, {}, now), [])  # nothing left to wait for
        later = utc("2027-01-17 21:41")  # after a month: once a week
        self.assertEqual(fp.earnings_due(["MU"], {}, {"MU": rec}, {}, later), ["MU"])
        self.assertEqual(fp.earnings_due(["MU"], {}, {"MU": dict(rec, checkedAt="2027-01-12T21:41+00:00")}, {}, later), [])

    def test_a_split_since_the_last_check_makes_a_name_due(self):
        # Sandisk split 8-for-1 on 11-20; its record, checked 10-30, still holds pre-split EPS.
        now = utc("2026-12-30 21:41")
        rec = {"checkedAt": "2026-10-30T21:50+00:00", "next": {"date": "2027-01-29"}, "history": [{"date": "2026-10-29", "epsEst": 1.0, "epsActual": 1.2, "revActual": 2.3}], "dates": "local"}
        splits = {"SNDK": [["2026-11-20", 8.0]], "MOD": [["2026-11-20", 1.086]]}
        previous = {"SNDK": rec, "MOD": dict(rec)}
        self.assertEqual(fp.earnings_due(["SNDK", "MOD"], {}, previous, {}, now), [])
        self.assertEqual(fp.earnings_due(["SNDK", "MOD"], {}, previous, {}, now, splits), ["SNDK"])  # a spin-off adjustment does not count
        after = dict(rec, checkedAt="2026-12-29T21:50+00:00")
        self.assertEqual(fp.earnings_due(["SNDK"], {}, {"SNDK": after}, {}, now, splits), [])

    def test_a_report_listed_twice_is_one_row(self):
        # Kioxia: Yahoo lists 10-29 and 11-06 with the same EPS.
        rows = [row("2026-11-06", 1192.56, 836.03), row("2026-10-29", 1192.56, 836.03), row("2026-08-12", 900.0, 950.0)]
        rec = fp.earnings_record({}, rows, ESTIMATES, False, utc("2026-12-30 21:41"), NO_REVENUE)
        self.assertEqual([h["date"] for h in rec["history"]], ["2026-10-29", "2026-08-12"])  # the earlier date
        # A stored row with the revenue keeps its date at the next refresh.
        stored = {"history": [{"date": "2026-11-06", "epsEst": 1192.56, "epsActual": 836.03, "revActual": 2.48e12, "period": "2026-09-30"}]}
        rec = fp.earnings_record(stored, rows, ESTIMATES, False, utc("2026-12-30 21:41"), lambda day, *_: (2.48e12, "2026-09-30"))
        self.assertEqual([(h["date"], h.get("period")) for h in rec["history"]], [("2026-11-06", "2026-09-30"), ("2026-08-12", None)])
        # A different report three weeks later, or with other figures, stays separate.
        rows = [row("2026-11-20", 1192.56, 836.03), row("2026-10-29", 1192.56, 836.03), row("2026-10-25", 1.0, 2.0)]
        rec = fp.earnings_record({}, rows, ESTIMATES, False, utc("2026-12-30 21:41"), NO_REVENUE)
        self.assertEqual([h["date"] for h in rec["history"]], ["2026-11-20", "2026-10-29", "2026-10-25"])

    def test_names_checked_this_morning_do_not_fill_the_cap(self):
        # Earnings season: 200 names inside the window, the first 160 refreshed two hours ago.
        now = utc("2026-10-28 21:41")
        symbols = [f"S{i:03d}" for i in range(200)]
        tiers = {s: "core" if i < 100 else "watch" for i, s in enumerate(symbols)}
        fundamentals = {s: {"nextEarnings": "2026-11-05"} for s in symbols}
        previous = {s: {"next": {"date": "2026-11-05"}, "history": [{"date": "2026-08-05"}], "dates": "local"} for s in symbols}
        for s in symbols[:160]:
            previous[s]["checkedAt"] = "2026-10-28T19:41+00:00"
        previous["S000"] = {"checkedAt": "2026-10-28T19:41+00:00", "next": {"date": "2026-10-29"}, "history": [], "dates": "local"}
        due = fp.earnings_due(symbols, fundamentals, previous, tiers, now)
        # S000 reports tomorrow, so it is asked again; the 40 never asked come next.
        self.assertEqual(due, ["S000"] + symbols[160:])
        fundamentals["S199"] = {"nextEarnings": "2026-10-28"}  # reports today: first, ahead of core names
        self.assertEqual(fp.earnings_due(symbols, fundamentals, previous, tiers, now)[:2], ["S199", "S000"])

    def test_a_failed_name_is_tried_again_at_the_next_refresh_behind_the_ones_that_answer(self):
        class Boom:
            def __init__(self, sym):
                raise RuntimeError("Too Many Requests")

        fake = type(sys)("yfinance")
        fake.Ticker = Boom
        old = {"history": [{"date": "2026-08-05", "epsActual": 1.0}], "dates": "local"}
        with mock.patch.dict(sys.modules, {"yfinance": fake}), mock.patch.object(fp.time, "sleep"):
            result, failed = fp.fetch_earnings(["NEW", "OLD"], {}, {"OLD": old}, {})
        self.assertEqual(failed, ["NEW", "OLD"])
        self.assertEqual(set(result["NEW"]), {"failedAt"})  # not stamped as checked
        self.assertEqual(result["OLD"]["history"], old["history"])
        self.assertNotIn("checkedAt", result["OLD"])
        now = datetime.now(timezone.utc)
        # Not again within the refresh interval, but at the next one: an outage must not cost a week.
        self.assertEqual(fp.earnings_due(["NEW", "OLD"], {}, result, {}, now), [])
        later = now + timedelta(hours=10)
        self.assertEqual(fp.earnings_due(["NEW", "OLD"], {}, result, {}, later), ["NEW", "OLD"])
        # A name that has not failed is asked first, whatever the alphabet says.
        self.assertEqual(fp.earnings_due(["NEW", "OLD", "ZED"], {}, result, {}, later), ["ZED", "NEW", "OLD"])
        # After a few quiet days the failure no longer counts against it.
        self.assertEqual(fp.earnings_due(["NEW", "ZED"], {}, result, {}, now + timedelta(days=4)), ["NEW", "ZED"])

    def test_a_malformed_timestamp_in_one_record_does_not_stop_the_step(self):
        now = datetime(2026, 12, 30, 12, 0, tzinfo=timezone.utc)
        for bad in (None, 20261230, "yesterday", "2026-12-30T11:00"):  # the last one has no time zone
            rec = {"checkedAt": bad, "history": [], "dates": "local"}
            fp.recently_checked(rec, now)
            fp.earnings_due(["X"], {}, {"X": rec}, {}, now)
        self.assertIsNone(fp.parse_time(None))
        self.assertEqual(fp.parse_time("2026-12-30T11:00"), datetime(2026, 12, 30, 11, 0, tzinfo=timezone.utc))
        # A timestamp without a zone is read as UTC: an hour ago is recent.
        self.assertTrue(fp.recently_checked({"checkedAt": "2026-12-30T11:00"}, now))

    def test_a_report_still_awaited_is_not_skipped_as_recently_checked(self):
        now = datetime(2026, 12, 30, 12, 0, tzinfo=timezone.utc)
        hour_ago = "2026-12-30T11:00+00:00"
        self.assertTrue(fp.recently_checked({"checkedAt": hour_ago, "next": {"date": "2027-02-10"}}, now))
        self.assertFalse(fp.recently_checked({"checkedAt": hour_ago, "next": {"date": "2026-12-30"}}, now))
        # The report date passed yesterday and the results have not come: keep asking on every run.
        self.assertFalse(fp.recently_checked({"checkedAt": hour_ago, "pending": {"date": "2026-12-29"}, "next": {"date": "2027-03-01"}}, now))


class Statement:
    """The part of yfinance's quarterly_income_stmt latest_revenue reads: one 'Total Revenue' row by quarter end."""

    def __init__(self, revenue: dict):
        self.index = ["Total Revenue"]
        self.columns = [datetime.strptime(d, "%Y-%m-%d") for d in revenue]
        self.revenue = revenue
        outer = self

        class Loc:
            def __getitem__(self, key):
                return outer.revenue[key[1].strftime("%Y-%m-%d")]

        self.loc = Loc()

    def __len__(self):
        return len(self.columns)


class RevenueTests(unittest.TestCase):
    # SK hynix reported Q3 on 10-28. On report day Yahoo still had only the quarter to Jun 30.
    hynix_rows = [row("2027-01-28", 25000.0), row("2026-10-28", 17000.0, 18500.0), row("2026-07-29", 12000.0, 13000.0)]
    hynix_prev = {
        "checkedAt": "2026-10-29T21:50+00:00",
        "dates": "local",
        "history": [
            {"date": "2026-10-28", "epsEst": 17000.0, "epsActual": 18500.0, "revActual": 79.3e12, "period": "2026-06-30"},
            {"date": "2026-07-29", "epsEst": 12000.0, "epsActual": 13000.0, "revActual": 79.3e12, "period": "2026-06-30"},
        ],
    }

    def test_the_revenue_is_the_quarter_the_report_covers(self):
        old = type("T", (), {"quarterly_income_stmt": Statement({"2026-06-30": 79.3e12, "2026-03-31": 70.0e12})})()
        self.assertEqual(fp.latest_revenue(old, "2026-10-28"), (None, None))  # 120 days: the quarter before
        self.assertEqual(fp.latest_revenue(old, "2026-07-29"), (79.3e12, "2026-06-30"))
        new = type("T", (), {"quarterly_income_stmt": Statement({"2026-09-30": 104.6e12, "2026-06-30": 79.3e12})})()
        self.assertEqual(fp.latest_revenue(new, "2026-10-28"), (104.6e12, "2026-09-30"))

    def test_a_row_repeating_the_previous_quarter_is_repaired(self):
        stale = lambda day, *_: (79.3e12, "2026-06-30")  # noqa: E731  a lookup that still finds only the old quarter
        rec = fp.earnings_record(self.hynix_prev, self.hynix_rows, ESTIMATES, False, utc("2026-12-30 21:41"), stale)
        newest, older = rec["history"]
        self.assertEqual(newest["date"], "2026-10-28")
        self.assertNotIn("revActual", newest)
        self.assertNotIn("period", newest)
        self.assertEqual((older["revActual"], older["period"]), (79.3e12, "2026-06-30"))
        self.assertEqual(self.hynix_prev["history"][0]["period"], "2026-06-30")  # the stored record is not changed in place
        fresh = lambda day, *_: (104.6e12, "2026-09-30") if day == "2026-10-28" else (79.3e12, "2026-06-30")  # noqa: E731
        rec = fp.earnings_record(rec, self.hynix_rows, ESTIMATES, False, utc("2027-01-06 21:41"), fresh)
        self.assertEqual((rec["history"][0]["revActual"], rec["history"][0]["period"]), (104.6e12, "2026-09-30"))

    def test_names_repeating_the_previous_quarter_are_asked_about_a_few_at_a_time(self):
        now = utc("2026-12-30 21:41")  # 63 days after the report, the next one is a month away
        prev = dict(self.hynix_prev, next={"date": "2027-01-28"})
        self.assertEqual(fp.earnings_due(["000660.KS"], {}, {"000660.KS": prev}, {"000660.KS": "core"}, now), ["000660.KS"])
        symbols = [f"R{i:02d}" for i in range(40)]
        tiers = {s: "watch" if i < 20 else "core" for i, s in enumerate(symbols)}
        due = fp.earnings_due(symbols, {}, {s: prev for s in symbols}, tiers, now)
        self.assertEqual(due, symbols[20:] + symbols[:10])  # 30 a run, core and focus first

    def test_a_repaired_row_is_asked_about_weekly_after_a_month(self):
        stale = lambda day, *_: (79.3e12, "2026-06-30")  # noqa: E731
        rec = fp.earnings_record(self.hynix_prev, self.hynix_rows, ESTIMATES, False, utc("2026-12-30 21:41"), stale)
        self.assertEqual(fp.earnings_due(["H"], {}, {"H": rec}, {}, utc("2027-01-02 21:41")), [])  # checked three days ago
        self.assertEqual(fp.earnings_due(["H"], {}, {"H": rec}, {}, utc("2027-01-06 21:41")), ["H"])  # a week later


class MainlandQuarterTests(unittest.TestCase):
    """Annual report in April, first quarter's report days later (Inspur 000977.SZ, TBEA 600089.SS)."""
    ENDS = {"2026-09-30": 44.9e9, "2026-12-31": 50.0e9, "2027-03-31": 38.0e9}

    def lookup(self, posted: list[str]):
        ticker = type("T", (), {"quarterly_income_stmt": Statement({d: self.ENDS[d] for d in posted})})()
        return lambda day, reach, taken: fp.latest_revenue(ticker, day, reach, taken)

    def test_the_march_quarter_goes_to_the_first_quarters_report(self):
        rows = [{"date": "2027-04-15", "epsActual": 0.5, "epsEst": 0.51}, {"date": "2026-10-28", "epsActual": 0.7, "period": "2026-09-30", "revActual": 44.9e9}]
        # The annual report is out, Yahoo has nothing newer than September: no revenue yet (the year ended 105 days ago).
        rows = fp.with_revenue(rows, self.lookup(["2026-09-30"]))
        self.assertNotIn("period", rows[0])
        # Yahoo posts both quarters; the first quarter's report is out as well.
        rows = fp.with_revenue([{"date": "2027-04-29", "epsActual": 0.2, "epsEst": 0.25}] + rows, self.lookup(["2026-09-30", "2026-12-31", "2027-03-31"]))
        self.assertEqual([(h["date"], h.get("period")) for h in rows],
                         [("2027-04-29", "2027-03-31"), ("2027-04-15", "2026-12-31"), ("2026-10-28", "2026-09-30")])
        self.assertEqual(rows[1]["revActual"], 50.0e9)

    def test_a_stored_annual_report_gives_it_back(self):
        annual = {"date": "2026-04-16", "epsActual": 0.12, "period": "2026-03-31", "revActual": 25.0e9}
        for first in ({"date": "2026-04-29", "epsActual": 0.29}, {"date": "2026-04-29", "epsActual": 0.29, "period": "2026-03-31", "revActual": 25.0e9}):
            rows = fp.with_revenue([first, annual], NO_REVENUE)
            self.assertEqual([(h["date"], h.get("period"), h.get("revActual")) for h in rows],
                             [("2026-04-29", "2026-03-31", 25.0e9), ("2026-04-16", None, None)])

    def test_ordinary_reports_keep_their_quarters(self):
        rows = [{"date": "2026-04-05", "epsActual": 1.1}, {"date": "2026-02-26", "epsActual": 1.0, "period": "2025-12-31", "revActual": 5e9}]
        self.assertEqual(fp.with_revenue(rows, NO_REVENUE), rows)


class SplitTests(unittest.TestCase):
    SPLITS = {"SNDK": [["2026-11-20", 8.0]]}
    PREV = {"checkedAt": "2026-10-30T01:23+00:00", "dates": "local", "next": {"date": "2027-01-28", "epsEst": 56.0},
            "history": [{"date": "2026-10-29", "epsActual": 49.52, "epsEst": 46.4, "revEst": 10.7e9}, {"date": "2023-08-05", "epsActual": 8.0}]}

    def fetch(self, rows, prev):
        fake = type(sys)("yfinance")
        fake.Ticker = lambda sym: type("T", (), {"revenue_estimate": None, "earnings_estimate": None, "quarterly_income_stmt": None})()
        with mock.patch.dict(sys.modules, {"yfinance": fake}), mock.patch.object(fp.time, "sleep"), mock.patch.object(fp, "earnings_rows", lambda *_: rows):
            return fp.fetch_earnings(["SNDK"], {}, {"SNDK": prev}, {}, self.SPLITS)

    def test_rows_yahoo_leaves_out_are_put_on_the_new_basis(self):
        result, failed = self.fetch([row("2026-10-29", 5.8, 6.19)], self.PREV)
        self.assertEqual(failed, [])
        self.assertEqual([h["epsActual"] for h in result["SNDK"]["history"]], [6.19, 1.0])
        self.assertEqual(self.PREV["history"][1]["epsActual"], 8.0)

    def test_an_empty_answer_leaves_the_record_and_its_check_date(self):
        result, failed = self.fetch([], self.PREV)
        self.assertEqual(failed, ["SNDK"])
        self.assertEqual(result["SNDK"]["checkedAt"], self.PREV["checkedAt"])
        self.assertEqual(result["SNDK"]["history"], self.PREV["history"])
        later = datetime.now(timezone.utc) + timedelta(hours=10)
        self.assertEqual(fp.earnings_due(["SNDK"], {}, result, {}, later, self.SPLITS), ["SNDK"])  # still due for the split

    def test_an_answer_that_cannot_be_read_costs_only_its_own_name(self):
        good = [row("2026-10-29", 5.8, 6.19)]
        fake = type(sys)("yfinance")
        fake.Ticker = lambda sym: type("T", (), {"revenue_estimate": None, "earnings_estimate": None, "quarterly_income_stmt": None, "sym": sym})()
        rows = lambda t, *_: good if t.sym == "GOOD" else [{"date": None, "time": None, "epsEst": 1, "epsActual": 1, "surprise": None}]  # noqa: E731
        with mock.patch.dict(sys.modules, {"yfinance": fake}), mock.patch.object(fp.time, "sleep"), mock.patch.object(fp, "earnings_rows", rows):
            result, failed = fp.fetch_earnings(["BAD", "GOOD"], {}, {}, {})
        self.assertEqual(failed, ["BAD"])
        self.assertEqual(result["GOOD"]["history"][0]["epsActual"], 6.19)
        # Asked in the last hours: left out, unless asked again on purpose.
        now = datetime.now(timezone.utc)
        self.assertEqual(fp.earnings_due(["GOOD"], {}, result, {}, now), [])
        self.assertEqual(fp.earnings_due(["GOOD"], {}, {"GOOD": dict(result["GOOD"], pending={"date": now.date().isoformat()})}, {}, now, None, True), ["GOOD"])

    def test_a_name_stays_due_for_two_days_after_a_split(self):
        day = lambda text: fp.split_since("SNDK", self.SPLITS["SNDK"], utc(text))  # noqa: E731
        self.assertEqual(day("2026-11-21 02:00"), fp.date(2026, 11, 20))
        self.assertIsNone(day("2026-11-23 02:00"))

    def test_bonus_issues_count_in_mainland_china_and_taiwan(self):
        issue = [["2027-05-20", 1.2]]
        checked = utc("2027-05-01 02:00")
        self.assertIsNotNone(fp.split_since("688012.SS", issue, checked))
        self.assertIsNotNone(fp.split_since("2449.TW", issue, checked))
        self.assertIsNone(fp.split_since("MOD", issue, checked))
        # They only bring the refresh forward: Yahoo's own figures are taken as they come.
        self.assertEqual(fp.on_todays_basis(self.PREV, [["2026-12-20", 1.2]]), self.PREV)


class TokyoEstimateTests(unittest.TestCase):
    def test_the_quarter_estimate_replaces_last_years_figure(self):
        rows = [row("2027-01-28", 58.93), row("2026-11-06", 1192.56, 836.03)]
        rec = lambda sym: fp.earnings_record({}, rows, (2.6e12, 8, 990.0, 5), False, utc("2026-12-30 21:41"), NO_REVENUE, sym)["next"]  # noqa: E731
        self.assertEqual(rec("285A.T")["epsEst"], 990.0)
        self.assertEqual(rec("NVDA")["epsEst"], 58.93)  # elsewhere the calendar's own figure stands


class Stamp(datetime):
    """Enough of a pandas Timestamp for earnings_rows: tz_convert, strftime, hour and minute."""

    def tz_convert(self, tz):
        d = self.astimezone(fp.ZoneInfo(tz))
        return Stamp(d.year, d.month, d.day, d.hour, d.minute, tzinfo=d.tzinfo)


class FakeTicker:
    def __init__(self, rows):
        self.rows = rows

    def get_earnings_dates(self, limit=12):
        rows = self.rows

        class Frame:
            def __len__(self):
                return len(rows)

            def iterrows(self):
                return iter(rows)

        return Frame()


def ny(text: str) -> Stamp:
    d = datetime.strptime(text, "%Y-%m-%d %H:%M").replace(tzinfo=fp.ZoneInfo("America/New_York"))
    return Stamp(d.year, d.month, d.day, d.hour, d.minute, tzinfo=d.tzinfo)


class LocalDateTests(unittest.TestCase):
    def test_report_dates_are_calendar_days_where_the_company_is_listed(self):
        # Yahoo stamps reports in New York time: 7pm on Oct 28 there is 8am on Oct 29 in Seoul.
        ticker = FakeTicker([(ny("2026-10-28 19:00"), {"EPS Estimate": 9000, "Reported EPS": 9500}), (ny("2026-07-29 02:30"), {"EPS Estimate": 1, "Reported EPS": 2})])
        seoul = fp.earnings_rows(ticker, *fp.session_of("005930.KS"))
        self.assertEqual([(r["date"], r["time"]) for r in seoul], [("2026-10-29", "bmo"), ("2026-07-29", "amc")])  # 8:00 and 15:30 in Seoul
        new_york = fp.earnings_rows(ticker, *fp.session_of("NVDA"))
        self.assertEqual([(r["date"], r["time"]) for r in new_york], [("2026-10-28", "amc"), ("2026-07-29", "bmo")])

    def test_the_next_report_date_is_local_too(self):
        stamp = datetime(2027, 1, 27, 23, 0, tzinfo=timezone.utc).timestamp()  # 8am on Jan 28 in Seoul
        self.assertEqual(fp.clean_info({"earningsTimestamp": stamp}, "Asia/Seoul")["nextEarnings"], "2027-01-28")
        self.assertEqual(fp.clean_info({"earningsTimestamp": stamp})["nextEarnings"], "2027-01-27")
        self.assertNotIn("currency", fp.clean_info({"currency": "<b>"}))
        self.assertEqual(fp.clean_info({"currency": "KRW"})["currency"], "KRW")

    def test_a_row_stored_under_the_new_york_date_is_replaced_not_doubled(self):
        prev = {"history": [{"date": "2026-10-28", "time": "amc", "epsEst": 9000, "epsActual": 9500, "revEst": 100.0, "revActual": 104.0, "period": "2026-09-30"},
                            {"date": "2026-07-29", "epsEst": 1, "epsActual": 2}]}
        rows = [row("2026-10-29", 9000, 9500), row("2026-07-29", 1, 2)]
        rows[0]["time"] = "bmo"
        rec = fp.earnings_record(prev, rows, ESTIMATES, False, utc("2026-11-10 22:00"), NO_REVENUE)
        self.assertEqual([h["date"] for h in rec["history"]], ["2026-10-29", "2026-07-29"])
        self.assertEqual(rec["history"][0], {"date": "2026-10-29", "time": "bmo", "epsEst": 9000, "epsActual": 9500, "revEst": 100.0, "revActual": 104.0, "period": "2026-09-30"})
        self.assertEqual(rec["dates"], "local")

    def test_records_with_new_york_dates_are_redone_once(self):
        now = utc("2026-11-10 22:00")
        fresh = {"history": [{"date": "2026-10-28"}], "checkedAt": "2026-11-09T22:00+00:00"}
        previous = {"005930.KS": dict(fresh), "NVDA": dict(fresh), "6857.T": dict(fresh, dates="local")}
        self.assertEqual(fp.earnings_due(["005930.KS", "NVDA", "6857.T"], {}, previous, {}, now), ["005930.KS"])


if __name__ == "__main__":
    unittest.main()
