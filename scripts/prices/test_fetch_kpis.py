"""Offline tests for fetch_kpis.py. From the repository root:

    python3 -m unittest discover -s scripts/prices -p 'test_*.py'

The fixtures in scripts/prices/fixtures/ are hand-made samples in the real formats, with synthetic
values: companyfacts_fiscal_july.json (SEC companyfacts for a company with a July-June fiscal year),
companyfacts_combined_utility.json (a utility filing a combined report, with a minor capex line),
instance_combined_10q_htm.xml (the XBRL instance of a combined 10-Q, parent and subsidiary),
twse_t187ap05_L.json (TWSE OpenAPI monthly revenue) and mops_t21sc03_115_8_0.html (a MOPS monthly
summary page for 2026-08, Big5-encoded). No test touches the network.
"""
from __future__ import annotations

import contextlib
import gzip
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
from datetime import date, datetime, timedelta, timezone
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fetch_kpis as k  # noqa: E402

FIXTURES = os.path.join(HERE, "fixtures")
NOW = datetime(2026, 10, 13, 21, 40, tzinfo=timezone.utc)
B = 1_000_000_000


def fixture(name: str) -> bytes:
    with open(os.path.join(FIXTURES, name), "rb") as f:
        return f.read()


def load(path: str):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def quiet(*_args) -> None:
    pass


class FakeHttp:
    """Canned responses by URL (bytes or an exception to raise), then fallback(url); else a 404."""

    def __init__(self, routes: dict | None = None, fallback=None):
        self.routes = routes or {}
        self.fallback = fallback or (lambda url: None)
        self.calls: list[str] = []

    def get(self, url, headers=None, group=None):
        self.calls.append(url)
        response = self.routes.get(url)
        if response is None:
            response = self.fallback(url)
        if response is None:
            raise k.HttpError(url, 404)
        if isinstance(response, Exception):
            raise response
        return response


def facts(*rows, form="10-Q", filed="2024-01-01", accn="0000000000-24-000001") -> list[k.Fact]:
    """Facts from (start, end, value) tuples."""
    return [k.Fact(date.fromisoformat(s), date.fromisoformat(e), v, 2024, "Q1", form, filed, accn)
            for s, e, v in rows]


# A foreign-issuer (-KY) page with a one-row header, as an inline Big5 sample.
FOREIGN_PAGE = (
    "<html><head><meta charset='big5'></head><body><table class='hasBorder'>"
    "<tr><th>公司<br>代號</th><th>公司名稱</th><th>當月營收</th><th>上月營收</th><th>去年當月營收</th>"
    "<th>上月比較<br>增減(%)</th><th>去年同月<br>增減(%)</th><th>當月累計營收</th><th>去年累計營收</th>"
    "<th>前期比較<br>增減(%)</th><th>備註</th></tr>"
    "<tr><td>3661</td><td>世芯-KY</td><td>8,000,000</td><td>7,500,000</td><td>5,000,000</td><td>6.67</td>"
    "<td>60.00</td><td>50,000,000</td><td>30,000,000</td><td>66.67</td><td>-</td></tr>"
    "</table></body></html>"
).encode("cp950")


class HelperTests(unittest.TestCase):
    def test_sec_throttle(self):
        recent, key = "2026-10-13T08:00:00+00:00", k.SEC_CONCEPTS_KEY
        self.assertTrue(k.sec_throttled({"at": recent, "concepts": key, "skipped": 1}, NOW, 20))  # 1 company skipped
        self.assertFalse(k.sec_throttled({"at": recent, "concepts": key, "skipped": "needs SEC_USER_AGENT"}, NOW, 20))
        self.assertFalse(k.sec_throttled({"at": recent}, NOW, 20))  # made before the concept key existed
        self.assertFalse(k.sec_throttled({"at": recent, "concepts": "00000000"}, NOW, 20))  # other concept lists
        self.assertFalse(k.sec_throttled({"at": "2026-10-12T21:00:00+00:00", "concepts": key}, NOW, 20))
        self.assertFalse(k.sec_throttled({"at": recent, "concepts": key}, NOW, 0))
        self.assertFalse(k.sec_throttled({}, NOW, 20))

    def test_safe_symbol_matches_the_site(self):
        self.assertEqual(k.safe_symbol("BRK-B"), "BRK-B")
        self.assertEqual(k.safe_symbol("2330.TW"), "2330.TW")
        self.assertEqual(k.safe_symbol("^TWII"), "_TWII")
        self.assertEqual(k.safe_symbol("A/B C"), "A_B_C")

    def test_roc_month_conversion(self):
        self.assertEqual(k.roc_to_month("11509"), "2026-09")
        self.assertEqual(k.roc_to_month(11501), "2026-01")
        self.assertEqual(k.roc_to_month("115/9"), "2026-09")
        self.assertEqual(k.roc_to_month("115年10月"), "2026-10")
        self.assertEqual(k.roc_to_month("9912"), "2010-12")
        self.assertEqual(k.roc_to_month("202609"), "2026-09")
        for bad in ("11513", "11500", "", None, "1151012", "abc"):
            self.assertIsNone(k.roc_to_month(bad), bad)
        self.assertEqual(k.month_to_roc("2026-09"), (115, 9))
        self.assertEqual(k.month_add("2026-01", -1), "2025-12")
        self.assertEqual(k.month_add("2025-12", 13), "2027-01")

    def test_mops_url_uses_roc_year_and_unpadded_month(self):
        self.assertEqual(k.mops_url(k.MOPS_HOSTS[0], "sii", "2026-08", 0),
                         "https://mopsov.twse.com.tw/nas/t21/sii/t21sc03_115_8_0.html")
        self.assertEqual(k.mops_url(k.MOPS_HOSTS[0], "otc", "2025-12", 1),
                         "https://mopsov.twse.com.tw/nas/t21/otc/t21sc03_114_12_1.html")

    def test_expected_latest_month_follows_the_tenth_in_taipei(self):
        self.assertEqual(k.expected_latest_month(NOW), "2026-09")
        self.assertEqual(k.expected_latest_month(datetime(2026, 10, 5, tzinfo=timezone.utc)), "2026-08")
        # 17:00 UTC on the 10th is already the 11th in Taipei.
        self.assertEqual(k.expected_latest_month(datetime(2026, 10, 10, 17, tzinfo=timezone.utc)), "2026-09")

    def test_parse_number(self):
        self.assertEqual(k.parse_number(" 1,234,567 "), 1234567.0)
        self.assertEqual(k.parse_number("\xa0-4.30"), -4.3)
        self.assertEqual(k.parse_number("12.5%"), 12.5)
        for blank in ("", "-", None, "N/A", True):
            self.assertIsNone(k.parse_number(blank))


class SecSeriesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw = json.loads(fixture("companyfacts_fiscal_july.json"))
        cls.doc = k.build_sec_doc(cls.raw, "EXFC", 1234567, "example-fiscal", NOW)

    def by_end(self, series: str) -> dict[str, dict]:
        return {q["end"]: q for q in self.doc[series]}

    def test_document_header(self):
        self.assertEqual(self.doc["symbol"], "EXFC")
        self.assertEqual(self.doc["cik"], "0001234567")
        self.assertEqual(self.doc["name"], "EXAMPLE FISCAL CORP")
        self.assertEqual(self.doc["company"], "example-fiscal")
        self.assertEqual(self.doc["updatedAt"], "2026-10-13T21:40:00+00:00")

    def test_revenue_quarters_direct_and_derived(self):
        revenue = self.doc["revenue"]
        self.assertEqual([q["value"] / B for q in revenue],
                         [9.0, 9.5, 10.0, 10.5, 10.0, 11.2, 12.0, 13.0, 14.0, 15.0, 16.0, 17.0, 18.0])
        self.assertEqual([q["end"] for q in revenue], sorted(q["end"] for q in revenue))
        # Fourth quarters only exist as FY minus nine months.
        self.assertEqual([q["end"] for q in revenue if q["derived"]],
                         ["2023-06-30", "2024-06-30", "2025-06-30"])
        q4 = self.by_end("revenue")["2025-06-30"]
        self.assertEqual((q4["start"], q4["form"], q4["filed"], q4["fy"], q4["fp"]),
                         ("2025-04-01", "10-K", "2025-07-30", 2025, "Q4"))
        self.assertEqual({q["concept"] for q in revenue},
                         {"RevenueFromContractWithCustomerExcludingAssessedTax"})

    def test_restatement_latest_filing_wins_but_label_comes_from_the_original(self):
        q = self.by_end("revenue")["2023-12-31"]
        self.assertEqual(q["value"], int(11.2 * B))  # restated in the FY2025 Q2 10-Q
        self.assertEqual(q["filed"], "2025-01-29")
        self.assertFalse(q["derived"])
        self.assertEqual((q["fy"], q["fp"]), (2024, "Q2"))  # not the comparative filing's fy 2025
        # The derived Q4 of FY2024 uses the restated year and nine months: 46.2 - 33.2.
        self.assertEqual(self.by_end("revenue")["2024-06-30"]["value"], int(13.0 * B))

    def test_comparative_only_quarters_are_labelled_by_counting(self):
        first = self.doc["revenue"][:5]
        self.assertEqual([(q["fy"], q["fp"]) for q in first],
                         [(2023, "Q1"), (2023, "Q2"), (2023, "Q3"), (2023, "Q4"), (2024, "Q1")])

    def test_capex_ytd_differencing_across_a_july_june_year(self):
        capex = self.by_end("capex")
        self.assertEqual(len(capex), 12)
        expected = {"2022-12-31": 1.7, "2023-03-31": 1.8, "2023-06-30": 2.0, "2023-12-31": 2.5,
                    "2024-03-31": 3.0, "2024-06-30": 3.5, "2024-12-31": 4.5, "2025-03-31": 5.0}
        for end, value in expected.items():
            self.assertAlmostEqual(capex[end]["value"] / B, value, places=6, msg=end)
            self.assertTrue(capex[end]["derived"], end)
        self.assertEqual(capex["2023-12-31"]["start"], "2023-10-01")
        self.assertEqual((capex["2024-12-31"]["fy"], capex["2024-12-31"]["fp"]), (2025, "Q2"))
        self.assertFalse(capex["2025-09-30"]["derived"])

    def test_negative_derived_quarter_is_dropped(self):
        # FY2025 capex (12.0) is below the nine-month figure (13.5).
        self.assertNotIn("2025-06-30", self.by_end("capex"))

    def test_annual_only_concept_and_other_forms_are_ignored(self):
        # Revenues has FY totals only (46.5 and 63.5); the S-1 fact for 2021 is not a 10-Q or 10-K.
        self.assertEqual(self.by_end("revenue")["2025-06-30"]["value"], int(17.0 * B))
        self.assertFalse([q for q in self.doc["revenue"] if q["start"] < "2022-07-01"])

    def test_mismatched_start_is_not_differenced(self):
        series = k.quarterly_series(facts(
            ("2024-01-01", "2024-03-31", 10), ("2024-01-01", "2024-06-30", 25),
            ("2024-01-02", "2024-09-30", 40)))  # nine months tagged with a different start
        self.assertEqual([(q.end.isoformat(), q.value, q.derived) for q in series],
                         [("2024-03-31", 10, False), ("2024-06-30", 15, True)])

    def test_direct_quarter_beats_derived_and_latest_filing_wins(self):
        series = k.quarterly_series(
            facts(("2024-01-01", "2024-03-31", 10), ("2024-01-01", "2024-06-30", 25), filed="2024-07-30")
            + facts(("2024-04-01", "2024-06-30", 14), filed="2024-07-30")
            + facts(("2024-04-01", "2024-06-30", 16), filed="2025-07-30", accn="0000000000-25-000001"))
        q2 = series[-1]
        self.assertEqual((q2.value, q2.derived, q2.filed), (16, False, "2025-07-30"))

    def test_53_week_year_and_14_week_quarter(self):
        series = k.quarterly_series(facts(
            ("2022-09-25", "2022-12-31", 117), ("2022-09-25", "2023-04-01", 212),
            ("2022-09-25", "2023-07-01", 294), ("2022-09-25", "2023-09-30", 383)))
        self.assertEqual([(q.start.isoformat(), q.end.isoformat(), q.value) for q in series],
                         [("2022-09-25", "2022-12-31", 117), ("2023-01-01", "2023-04-01", 95),
                          ("2023-04-02", "2023-07-01", 82), ("2023-07-02", "2023-09-30", 89)])

    def test_first_concept_with_data_wins_per_quarter(self):
        concepts = ("A", "B")
        by_concept = {
            "A": facts(("2024-01-01", "2024-03-31", 1), ("2024-04-01", "2024-06-30", 2)),
            "B": facts(("2024-04-01", "2024-06-30", 20), ("2024-07-01", "2024-09-30", 30)),
        }
        series = k.merged_series(by_concept, concepts, {})
        self.assertEqual([(q.value, q.concept) for q in series], [(1, "A"), (2, "A"), (30, "B")])

    def test_net_productive_assets_tag_fills_capex_when_no_gross_tag(self):
        def fact(end, val, fp, form="10-Q"):
            return {"start": "2025-01-01", "end": end, "val": val, "fy": 2025, "fp": fp, "form": form,
                    "filed": "2026-02-20", "accn": "0000000001-26-000001"}
        raw = {"entityName": "Example Utility", "facts": {"us-gaap": {"PaymentsForProceedsFromProductiveAssets": {"units": {"USD": [
            fact("2025-03-31", 3.0 * B, "Q1"), fact("2025-06-30", 6.4 * B, "Q2"),
            fact("2025-09-30", 9.27 * B, "Q3"), fact("2025-12-31", 12.65 * B, "FY", "10-K")]}}}}}
        doc = k.build_sec_doc(raw, "EXU", 1, None, NOW)
        self.assertEqual([(q["end"], round(q["value"] / B, 2)) for q in doc["capex"]],
                         [("2025-03-31", 3.0), ("2025-06-30", 3.4), ("2025-09-30", 2.87), ("2025-12-31", 3.38)])

    def test_zero_and_negative_quarters_are_left_out(self):
        by_concept = {
            "A": facts(("2024-01-01", "2024-03-31", 0), ("2024-04-01", "2024-06-30", -5),
                       ("2024-07-01", "2024-09-30", 7)),
            "B": facts(("2024-01-01", "2024-03-31", 4)),
        }
        series = k.merged_series(by_concept, ("A", "B"), {})
        self.assertEqual([(q.end.isoformat(), q.value, q.concept) for q in series],
                         [("2024-03-31", 4, "B"), ("2024-09-30", 7, "A")])

    def test_keeps_the_last_40_quarters(self):
        rows, start = [], date(2010, 1, 1)
        for i in range(45):
            end = (start + timedelta(days=95)).replace(day=1) - timedelta(days=1)
            rows.append((start.isoformat(), end.isoformat(), i))
            start = end + timedelta(days=1)
        series = k.merged_series({"A": facts(*rows)}, ("A",), {})
        self.assertEqual(len(series), 40)
        self.assertEqual((series[0].value, series[-1].value), (5, 44))

    def test_one_quarter_per_line_and_no_rewrite_for_updated_at_alone(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "sec", "EXFC.json")
            self.assertTrue(k.write_sec_doc(path, self.doc))
            with open(path, encoding="utf-8") as f:
                text = f.read()
            self.assertEqual(json.loads(text), self.doc)
            self.assertEqual(sum(1 for line in text.splitlines() if line.startswith('  {"start"')), 25)
            later = dict(self.doc, updatedAt="2026-10-14T21:40:00+00:00")
            self.assertFalse(k.write_sec_doc(path, later))
            changed = dict(later, revenue=self.doc["revenue"][1:])
            self.assertTrue(k.write_sec_doc(path, changed))
            self.assertEqual(load(path)["updatedAt"], "2026-10-14T21:40:00+00:00")


class SecCombinedUtilityTests(unittest.TestCase):
    """companyfacts_combined_utility.json: a utility whose capital spending is tagged
    PaymentsForCapitalImprovements, with a minor line (0, 30.4M, 0) under the higher-priority
    PaymentsToAcquireProductiveAssets, as Entergy's filings have it, and two periods that one filing
    reports twice (parent and subsidiary)."""

    @classmethod
    def setUpClass(cls):
        raw = json.loads(fixture("companyfacts_combined_utility.json"))
        cls.doc = k.build_sec_doc(raw, "EXU", 555555, None, NOW)

    def values(self, series):
        return [(q["end"], round(q["value"] / B, 4)) for q in self.doc[series]]

    def test_minor_line_does_not_replace_the_capex_line(self):
        self.assertEqual(self.values("capex"), [
            ("2024-03-31", 1.0), ("2024-06-30", 1.1), ("2024-09-30", 1.05), ("2024-12-31", 1.2),
            ("2025-03-31", 1.1), ("2025-06-30", 1.15)])
        self.assertEqual({q["concept"] for q in self.doc["capex"]}, {"PaymentsForCapitalImprovements"})

    def test_a_period_reported_twice_in_one_filing_is_not_used(self):
        # The Q2 10-Q gives Q2 revenue as 3.33B and 0.91B: Q2 comes from the six months in the Q3 10-Q.
        q2 = {q["end"]: q for q in self.doc["revenue"]}["2025-06-30"]
        self.assertEqual((q2["value"], q2["derived"], q2["filed"]), (int(3.33 * B), True, "2025-10-31"))
        # Nine-month capex is reported twice and nothing else gives Q3: the quarter is missing.
        self.assertNotIn("2025-09-30", {q["end"] for q in self.doc["capex"]})

    def test_a_concept_that_only_holds_a_minor_line_gives_no_capex(self):
        # AEP-like: the only capex concept is zero in two quarters of a large business.
        def fact(start, end, val, fp, accn, filed, form="10-Q"):
            return {"start": start, "end": end, "val": val, "fy": 2025, "fp": fp, "form": form,
                    "filed": filed, "accn": accn}
        revenue = [fact(s, e, 5 * B, fp, f"0000000004-25-00000{i}", filed) for i, (s, e, fp, filed) in enumerate([
            ("2025-01-01", "2025-03-31", "Q1", "2025-05-01"), ("2025-04-01", "2025-06-30", "Q2", "2025-07-30"),
            ("2025-07-01", "2025-09-30", "Q3", "2025-10-29")])]
        productive = [
            fact("2025-01-01", "2025-03-31", 0, "Q1", "0000000004-25-000000", "2025-05-01"),
            fact("2025-01-01", "2025-06-30", 1.36 * B, "Q2", "0000000004-25-000001", "2025-07-30"),
            fact("2025-01-01", "2025-09-30", 1.36 * B, "Q3", "0000000004-25-000002", "2025-10-29")]
        raw = {"entityName": "Example Power", "facts": {"us-gaap": {
            "Revenues": {"units": {"USD": revenue}},
            "PaymentsToAcquireProductiveAssets": {"units": {"USD": productive}}}}}
        doc = k.build_sec_doc(raw, "EXP", 4, None, NOW)
        self.assertEqual(len(doc["revenue"]), 3)
        self.assertEqual(doc["capex"], [])
        # The same line at a small company (revenue below 500M a quarter) is taken as it is.
        for f in revenue:
            f["val"] = 50_000_000
        small = k.build_sec_doc(raw, "EXP", 4, None, NOW)
        self.assertEqual([q["value"] for q in small["capex"]], [int(1.36 * B)])

    def test_a_single_zero_loses_only_its_quarter(self):
        quarters = [k.Quarter(date(2022, m, 1), date(2022, m + 2, 28), v, "10-Q", "2022-06-01", False)
                    for m, v in ((1, 5.0), (4, 0.0), (7, 6.0))]
        revenue = {q.end: 2 * B for q in quarters}
        self.assertEqual(len(k.minor_line_runs(quarters, revenue)), 3)
        quarters.append(k.Quarter(date(2022, 10, 1), date(2022, 12, 28), 0.0, "10-K", "2023-02-01", True))
        revenue[quarters[-1].end] = 2 * B
        self.assertEqual(k.minor_line_runs(quarters, revenue), [])
        # Two slips in five years of real figures lose only their quarters.
        long = [k.Quarter(date(2017 + i // 4, 1 + 3 * (i % 4), 1), date(2017 + i // 4, 3 + 3 * (i % 4), 28), 0.0 if i in (2, 3) else 5.0, "10-Q", "2022-01-01", False)
                for i in range(20)]
        self.assertEqual(len(k.minor_line_runs(long, {q.end: 2 * B for q in long})), 20)
        # A stretch after a gap of more than a year is judged on its own.
        later = k.Quarter(date(2024, 1, 1), date(2024, 3, 31), 7.0, "10-Q", "2024-05-01", False)
        self.assertEqual(k.minor_line_runs(quarters + [later], revenue), [later])


class RoundedFigureTests(unittest.TestCase):
    def test_a_figure_repeated_in_round_numbers_is_one_figure(self):
        self.assertEqual(k.unrounded({8_945_000_000, 8_900_000_000}), 8_945_000_000)
        self.assertEqual(k.unrounded({1_244_000_000, 1_200_000_000}), 1_244_000_000)
        self.assertEqual(k.unrounded({5_000_000_000}), 5_000_000_000)
        self.assertIsNone(k.unrounded({8_945_000_000, 1_400_000_000}))  # a parent and its subsidiary
        self.assertIsNone(k.unrounded({8_945_000_000, 8_500_000_000}))
        fact = lambda val: k.Fact(date(2026, 7, 1), date(2026, 9, 30), val, 2026, "Q3", "10-Q", "2026-11-05", "a-1")  # noqa: E731
        self.assertEqual([q.value for q in k.quarterly_series([fact(8_945_000_000), fact(8_900_000_000)])], [8_945_000_000])
        self.assertEqual(k.quarterly_series([fact(8_945_000_000), fact(1_400_000_000)]), [])


def submissions(*rows) -> dict:
    """A submissions document (filings.recent as parallel arrays) from (accn, form, period, filed)."""
    keys = ("accessionNumber", "form", "reportDate", "filingDate")
    return {"cik": "555555", "name": "EXAMPLE UTILITY HOLDINGS",
            "filings": {"recent": {key: [r[i] for r in rows] for i, key in enumerate(keys)}, "files": []}}


# The fixture's filings as the SEC's filing index lists them, with an 8-K that must be ignored.
UTILITY_FILINGS = [
    ("0000555555-25-000070", "10-Q", "2025-09-30", "2025-10-31"),
    ("0000555555-25-000065", "8-K", "", "2025-10-30"),
    ("0000555555-25-000060", "10-Q", "2025-06-30", "2025-08-01"),
    ("0000555555-25-000050", "10-Q", "2025-03-31", "2025-05-01"),
    ("0000555555-25-000040", "10-K", "2024-12-31", "2025-02-20"),
]


class SecFilingIndexTests(unittest.TestCase):
    def setUp(self):
        self.raw = json.loads(fixture("companyfacts_combined_utility.json"))

    def test_parse_reports_keeps_10q_and_10k(self):
        reports = k.parse_reports(submissions(*UTILITY_FILINGS))
        self.assertEqual(sorted(r.form for r in reports.values()), ["10-K", "10-Q", "10-Q", "10-Q"])
        self.assertEqual(reports["0000555555-25-000070"].period, date(2025, 9, 30))
        self.assertEqual(k.parse_reports({"error": "x"}), {})

    def test_gap_when_no_quarter_comes_out_of_the_newest_filing(self):
        reports = k.parse_reports(submissions(*UTILITY_FILINGS))
        doc = k.build_sec_doc(self.raw, "EXU", 555555, None, NOW, reports)
        gaps = k.report_gaps(self.raw, reports, doc)
        self.assertEqual([(g["metric"], g["through"], g["period"]) for g in gaps],
                         [("capex", "2025-06-30", "2025-09-30")])  # revenue is current
        self.assertIn("reports PaymentsForCapitalImprovements, but no quarter could be derived", gaps[0]["reason"])

    def test_gap_when_the_newest_filing_is_not_in_company_facts(self):
        # A 10-K the index lists but company facts lack (Duke, Dominion and NextEra in October 2026).
        reports = k.parse_reports(submissions(("0000555555-26-000080", "10-K", "2025-12-31", "2026-02-19"),
                                              *UTILITY_FILINGS))
        gaps = k.report_gaps(self.raw, reports, k.build_sec_doc(self.raw, "EXU", 555555, None, NOW, reports))
        self.assertEqual([(g["metric"], g["through"], g["form"]) for g in gaps],
                         [("revenue", "2025-09-30", "10-K"), ("capex", "2025-06-30", "10-K")])
        self.assertEqual({g["reason"] for g in gaps}, {"the filing is not in the SEC's company facts"})

    def test_gap_names_the_concepts_the_newest_filing_uses(self):
        # Equinix and Freeport: newer 10-Qs in company facts, but capex under a concept we do not read.
        other = {"start": "2025-01-01", "end": "2025-09-30", "val": 3_600_000_000, "accn": "0000555555-25-000070",
                 "fy": 2025, "fp": "Q3", "form": "10-Q", "filed": "2025-10-31"}
        facts = self.raw["facts"]["us-gaap"]
        del facts["PaymentsForCapitalImprovements"]
        facts["PaymentsToAcquireOtherProductiveAssets"] = {"units": {"USD": [other]}}
        facts["PaymentsToAcquireBusinessesNetOfCashAcquired"] = {"units": {"USD": [dict(other, val=5_000_000)]}}
        reports = k.parse_reports(submissions(*UTILITY_FILINGS))
        gaps = k.report_gaps(self.raw, reports, k.build_sec_doc(self.raw, "EXU", 555555, None, NOW, reports))
        self.assertEqual(gaps[0]["through"], None)
        self.assertEqual(gaps[0]["concepts"], {"PaymentsToAcquireOtherProductiveAssets": 3_600_000_000,
                                               "PaymentsToAcquireBusinessesNetOfCashAcquired": 5_000_000})

    def test_filing_index_form_overrides_the_company_facts_label(self):
        for concept in self.raw["facts"]["us-gaap"].values():
            for f in concept["units"]["USD"]:
                if f["accn"] == "0000555555-25-000070":
                    f["form"] = "10-Q-COMBINED"  # any label other than 10-Q: these facts were skipped
        plain = k.build_sec_doc(self.raw, "EXU", 555555, None, NOW)
        self.assertEqual(plain["revenue"][-1]["end"], "2025-03-31")  # Q2 also needs that filing's six months
        reports = k.parse_reports(submissions(*UTILITY_FILINGS))
        indexed = k.build_sec_doc(self.raw, "EXU", 555555, None, NOW, reports)
        self.assertEqual((indexed["revenue"][-1]["end"], indexed["revenue"][-1]["form"]), ("2025-09-30", "10-Q"))

    def test_run_records_series_behind_their_filings(self):
        tickers = json.dumps({"0": {"cik_str": 555555, "ticker": "EXU", "title": "EXAMPLE UTILITY HOLDINGS"}})
        routes = {k.SEC_TICKERS_URL: tickers.encode(),
                  k.SEC_FACTS_URL.format(cik="0000555555"): fixture("companyfacts_combined_utility.json"),
                  k.SEC_SUBMISSIONS_URL.format(cik="0000555555"): json.dumps(submissions(*UTILITY_FILINGS)).encode()}
        lines: list[str] = []
        with tempfile.TemporaryDirectory() as tmp:
            status, healthy = k.run_sec([k.SecTarget("EXU")], FakeHttp(routes), tmp, NOW, log=lines.append)
        self.assertTrue(healthy)
        self.assertEqual(list(status["lagging"]), ["EXU"])
        self.assertEqual(status["lagging"]["EXU"][0]["metric"], "capex")
        self.assertTrue(any(line.startswith("  ! EXU capex ends 2025-06-30; newest 10-Q (period 2025-09-30")
                            for line in lines), lines)
        # Without the filing index the run goes on as before, with nothing to compare against.
        del routes[k.SEC_SUBMISSIONS_URL.format(cik="0000555555")]
        with tempfile.TemporaryDirectory() as tmp:
            status, _ = k.run_sec([k.SecTarget("EXU")], FakeHttp(routes), tmp, NOW, log=quiet)
        self.assertEqual((status["ok"], "lagging" in status), (1, False))


class SecRetaggedCapexTests(unittest.TestCase):
    """Equinix and Applied Optoelectronics moved their capex line to another concept in mid-2026."""
    NEW = "PaymentsToAcquireOtherPropertyPlantAndEquipment"

    def doc(self, symbol, old):
        def row(start, end, val, accn, filed, fp):
            return {"start": start, "end": end, "val": val, "accn": accn, "fy": 2026, "fp": fp, "form": "10-Q",
                    "filed": filed}
        return k.build_sec_doc({"entityName": "X", "facts": {"us-gaap": {
            old: {"units": {"USD": [
                row("2025-01-01", "2025-03-31", 750, "a-25-1", "2025-04-30", "Q1"),
                row("2026-01-01", "2026-03-31", 1256, "a-26-1", "2026-04-29", "Q1")]}},
            self.NEW: {"units": {"USD": [
                # Before the change the new concept held a minor line next to the old one, or on its own.
                row("2025-01-01", "2025-03-31", 9, "a-25-1", "2025-04-30", "Q1"),
                row("2025-01-01", "2025-06-30", 1001, "a-25-2", "2025-07-30", "Q2"),
                row("2026-01-01", "2026-06-30", 2700, "a-26-2", "2026-07-29", "Q2"),
                row("2026-01-01", "2026-09-30", 4392, "a-26-3", "2026-10-28", "Q3")]}},
        }}}, symbol, 1, None, NOW)

    def test_the_new_concept_continues_the_old_line(self):
        for symbol, old in (("EQIX", "PaymentsToAcquireProductiveAssets"),
                            ("AAOI", "PaymentsToAcquirePropertyPlantAndEquipment")):
            self.assertEqual([(q["end"], q["value"]) for q in self.doc(symbol, old)["capex"]],
                             [("2025-03-31", 750), ("2026-03-31", 1256), ("2026-06-30", 1444), ("2026-09-30", 1692)])

    def test_other_companies_do_not_get_it(self):
        self.assertEqual([q["end"] for q in self.doc("EXU", "PaymentsToAcquireProductiveAssets")["capex"]],
                         ["2025-03-31", "2026-03-31"])


class SecInstanceTests(unittest.TestCase):
    """Combined reports that company facts lack, read from the filing's own XBRL instance."""
    PPE = "PaymentsToAcquirePropertyPlantAndEquipment"
    Q1 = ("0000555555-26-000010", "10-Q", "2026-03-31", "2026-05-05")
    Q2 = ("0000555555-26-000020", "10-Q", "2026-06-30", "2026-08-05")
    Q3 = ("0000555555-26-000030", "10-Q", "2026-09-30", "2026-11-05")
    FOLDER = "https://www.sec.gov/Archives/edgar/data/555555/"

    def setUp(self):
        self.june = fixture("instance_combined_10q_htm.xml")
        # The September report: the same document three months on, nine months of capex 3.9B.
        text = self.june.decode()
        for old, new in (("2026-04-01", "2026-07-01"), ("2026-06-30", "2026-09-30"), ("2025-06-30", "2025-09-30"),
                         (">Q2<", ">Q3<"), (">2500000000<", ">3900000000<"), (">2200000000<", ">3400000000<"),
                         (">3512000000<", ">3812000000<"), (">3500000000<", ">3800000000<"),
                         (">6712000000<", ">10524000000<")):
            text = text.replace(old, new)
        self.september = text.encode()

    def company_facts(self, concept=PPE, capex=1_200_000_000):
        def row(val):
            return {"start": "2026-01-01", "end": "2026-03-31", "val": val, "accn": self.Q1[0], "fy": 2026,
                    "fp": "Q1", "form": "10-Q", "filed": self.Q1[3]}
        return {"cik": 555555, "entityName": "EXAMPLE UTILITY", "facts": {"us-gaap": {
            "Revenues": {"units": {"USD": [row(3_200_000_000)]}}, concept: {"units": {"USD": [row(capex)]}}}}}

    def routes(self, *filings, facts=None):
        index = submissions(*filings)
        index["filings"]["recent"]["primaryDocument"] = [f"exu-{f[2].replace('-', '')}.htm" for f in filings]
        return {
            k.SEC_TICKERS_URL: json.dumps({"0": {"cik_str": 555555, "ticker": "EXU", "title": "X"}}).encode(),
            k.SEC_FACTS_URL.format(cik="0000555555"): json.dumps(facts or self.company_facts()).encode(),
            k.SEC_SUBMISSIONS_URL.format(cik="0000555555"): json.dumps(index).encode(),
            self.FOLDER + "000055555526000020/exu-20260630_htm.xml": self.june,
            self.FOLDER + "000055555526000030/exu-20260930_htm.xml": self.september,
        }

    def run_once(self, tmp, routes):
        http, lines = FakeHttp(routes), []
        status, _ = k.run_sec([k.SecTarget("EXU")], http, tmp, NOW, log=lines.append)
        return (status, load(os.path.join(tmp, "sec", "EXU.json")),
                [c for c in http.calls if "/Archives/" in c], lines)

    @staticmethod
    def values(doc, metric):
        return [(q["end"], q["value"] / B, q["fp"]) for q in doc[metric]]

    def test_only_the_parents_own_usd_figures_are_read(self):
        out = k.parse_instance(self.june, 555555, date(2026, 6, 30), k.SEC_CONCEPTS)
        self.assertEqual((out["fy"], out["fp"]), (2026, "Q2"))
        self.assertEqual([(f["concept"], f["start"], f["end"], f["val"]) for f in out["facts"]], [
            (self.PPE, "2025-01-01", "2025-06-30", 2_200_000_000),  # the prior-year comparative
            (self.PPE, "2026-01-01", "2026-06-30", 2_500_000_000),  # not the subsidiary's 0.9B
            ("Revenues", "2026-01-01", "2026-06-30", 6_712_000_000),
            ("Revenues", "2026-04-01", "2026-06-30", 3_512_000_000)])  # not the rounded 3.5B, nor euros
        self.assertEqual(out["candidates"], {"capex": {"exu:ConstructionExpendituresIncludingFuel": 2_600_000_000}})
        self.assertEqual(k.parse_instance(self.june, 777, date(2026, 6, 30), k.SEC_CONCEPTS)["facts"], [])
        with self.assertRaises(ValueError):
            k.parse_instance(b"<html><body>Request rate exceeded</body></html>", 555555, date(2026, 6, 30), k.SEC_CONCEPTS)

    def test_duplicates_must_agree_within_their_rounding(self):
        self.assertEqual(k.one_value([(8.9e9, -8), (8_945e6, -6)]), [8_945e6])
        self.assertEqual(k.one_value([(3.3e9, -6), (0.9e9, -6)]), [0.9e9, 3.3e9])  # left to quarterly_series to drop
        self.assertEqual(k.one_value([(5.0, float("inf")), (5.0, float("inf"))]), [5.0])

    def test_missing_quarters_come_from_the_filings_and_each_is_downloaded_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            routes = self.routes(self.Q3, self.Q2, self.Q1)
            status, doc, archive, _ = self.run_once(tmp, routes)
            self.assertEqual([c.rsplit("/", 1)[1] for c in archive], ["exu-20260630_htm.xml", "exu-20260930_htm.xml"])
            self.assertEqual(self.values(doc, "revenue"),
                             [("2026-03-31", 3.2, "Q1"), ("2026-06-30", 3.512, "Q2"), ("2026-09-30", 3.812, "Q3")])
            # Capex is year to date: 2.5 - 1.2, then 3.9 - 2.5. 2025 has nine and six months, so its Q3 too.
            self.assertEqual(self.values(doc, "capex"),
                             [("2025-09-30", 1.2, "Q3"), ("2026-03-31", 1.2, "Q1"), ("2026-06-30", 1.3, "Q2"),
                              ("2026-09-30", 1.4, "Q3")])
            self.assertNotIn("lagging", status)
            self.assertEqual([f["accn"] for f in doc["filings"]], [self.Q2[0], self.Q3[0]])

            _, again, archive, _ = self.run_once(tmp, routes)
            self.assertEqual((archive, again), ([], doc))
            # Without the filing index the stored figures still count.
            del routes[k.SEC_SUBMISSIONS_URL.format(cik="0000555555")]
            self.assertEqual(self.run_once(tmp, routes)[1], doc)
            # New concept lists or rules read the filings again.
            with mock.patch.object(k, "SEC_CONCEPTS_KEY", "other"):
                self.assertEqual(len(self.run_once(tmp, self.routes(self.Q3, self.Q2, self.Q1))[2]), 2)

            # Company facts catch up with June: that record goes, September's stays.
            facts = self.company_facts()
            facts["facts"]["us-gaap"][self.PPE]["units"]["USD"].append(
                {"start": "2026-01-01", "end": "2026-06-30", "val": 2_500_000_000, "accn": self.Q2[0], "fy": 2026,
                 "fp": "Q2", "form": "10-Q", "filed": self.Q2[3]})
            _, caught, _, _ = self.run_once(tmp, self.routes(self.Q3, self.Q2, self.Q1, facts=facts))
            self.assertEqual([f["accn"] for f in caught["filings"]], [self.Q3[0]])
            self.assertEqual(self.values(caught, "capex")[-1], ("2026-09-30", 1.4, "Q3"))

    def test_a_backlog_is_read_three_filings_a_run_oldest_first(self):
        more = [(f"0000555555-27-0000{n}0", "10-Q", f"2027-0{n}-28", f"2027-0{n}-28") for n in (1, 2)]
        with tempfile.TemporaryDirectory() as tmp:
            routes = self.routes(*more, self.Q3, self.Q2, self.Q1)
            _, _, archive, _ = self.run_once(tmp, routes)
        periods = [c.split("/")[-2] for c in archive if c.endswith("_htm.xml")]
        self.assertEqual(periods, ["000055555526000020", "000055555526000030", "000055555527000010"])

    def test_a_line_under_the_filers_own_concept_continues_the_series(self):
        """Dominion's shape: the September 10-Q moves the capital-spending line to the filer's own concept."""
        text = self.september.decode()
        lines = [x for x in text.splitlines() if "PaymentsToAcquirePropertyPlantAndEquipment" not in x]
        self.september = "\n".join(lines).replace(">2600000000<", ">4000000000<").encode()
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(
                k.FILER_CAPEX, {"EXU": {"ConstructionExpendituresIncludingFuel": self.PPE}}):
            _, out, _, _ = self.run_once(tmp, self.routes(self.Q3, self.Q2, self.Q1))
        self.assertEqual([(q["end"], q["value"]) for q in out["capex"]][-3:],
                         [("2026-03-31", 1_200_000_000), ("2026-06-30", 1_300_000_000), ("2026-09-30", 1_500_000_000)])
        # Without the mapping the figure is only a candidate for the log.
        parsed = k.parse_instance(self.september, 555555, date(2026, 9, 30), k.SEC_CONCEPTS)
        self.assertNotIn(self.PPE, {f["concept"] for f in parsed["facts"]})
        self.assertEqual(parsed["candidates"]["capex"], {"exu:ConstructionExpendituresIncludingFuel": 4_000_000_000})

    def test_a_companys_own_us_gaap_line_comes_first(self):
        """American Electric Power's shape: construction spending under a concept that is minor elsewhere."""
        doc = self.company_facts(concept="PaymentsToAcquireProductiveAssets", capex=300_000_000)
        rows = doc["facts"]["us-gaap"]["PaymentsToAcquireProductiveAssets"]["units"]["USD"]
        doc["facts"]["us-gaap"]["PaymentsForConstructionInProcess"] = {"units": {"USD": [dict(rows[0], val=2_900_000_000)]}}
        build = lambda symbol: [q["value"] for q in k.build_sec_doc(doc, symbol, 555555, None, NOW)["capex"]]  # noqa: E731
        self.assertEqual(build("AEP"), [2_900_000_000])
        self.assertEqual(build("EXU"), [300_000_000])

    def test_the_folder_index_names_the_instance_when_the_usual_name_is_missing(self):
        routes = self.routes(self.Q2, self.Q1)
        folder = self.FOLDER + "000055555526000020/"
        del routes[folder + "exu-20260630_htm.xml"]
        routes[folder + "index.json"] = json.dumps({"directory": {"item": [
            {"name": "exu-20260630.htm"}, {"name": "../x_htm.xml"}, {"name": "form10-q_htm.xml"}]}}).encode()
        routes[folder + "form10-q_htm.xml"] = self.june
        with tempfile.TemporaryDirectory() as tmp:
            _, doc, _, _ = self.run_once(tmp, routes)
        self.assertEqual(doc["revenue"][-1]["end"], "2026-06-30")

    def test_an_unreadable_filing_is_noted_and_tried_again(self):
        routes = self.routes(self.Q2, self.Q1)
        url = self.FOLDER + "000055555526000020/exu-20260630_htm.xml"
        for bad in (k.HttpError(url, 503), self.june[:3000]):  # an outage; a file cut short
            with tempfile.TemporaryDirectory() as tmp:
                status, doc, _, _ = self.run_once(tmp, {**routes, url: bad})
                self.assertEqual((status["ok"], doc["revenue"][-1]["end"], "filings" in doc), (1, "2026-03-31", False))
                self.assertIn(f"could not read {self.Q2[0]}: ", status["lagging"]["EXU"][0]["reason"])
                self.assertEqual(self.run_once(tmp, routes)[1]["revenue"][-1]["end"], "2026-06-30")

    def test_a_minor_line_stays_out_and_the_main_line_is_named(self):
        # AEP: the concept we read is zero in two quarters; construction is under the company's own concept.
        minor = "PaymentsToAcquireProductiveAssets"
        june = self.june.replace(self.PPE.encode(), minor.encode()).replace(b">2500000000<", b">0<")
        routes = self.routes(self.Q2, self.Q1, facts=self.company_facts(minor, 0))
        routes[self.FOLDER + "000055555526000020/exu-20260630_htm.xml"] = june
        with tempfile.TemporaryDirectory() as tmp:
            status, doc, _, _ = self.run_once(tmp, routes)
        self.assertEqual(doc["capex"], [])
        gap = status["lagging"]["EXU"][0]
        self.assertEqual((gap["metric"], gap["concepts"]),
                         ("capex", {"exu:ConstructionExpendituresIncludingFuel": 2_600_000_000}))


class SecRunTests(unittest.TestCase):
    TICKERS = json.dumps({
        "0": {"cik_str": 1234567, "ticker": "EXFC", "title": "EXAMPLE FISCAL CORP"},
        "1": {"cik_str": 7654321, "ticker": "NODATA", "title": "NO DATA INC"},
        "2": {"cik_str": 1111111, "ticker": "BRK-B", "title": "BROKEN INC"},
    }).encode()

    def routes(self):
        return {
            k.SEC_TICKERS_URL: self.TICKERS,
            k.SEC_FACTS_URL.format(cik="0001234567"): fixture("companyfacts_fiscal_july.json"),
            k.SEC_FACTS_URL.format(cik="0001111111"): k.HttpError("facts", 500),
        }

    def test_run_writes_files_and_counts_outcomes(self):
        targets = [k.SecTarget("EXFC", "example-fiscal"), k.SecTarget("NODATA"), k.SecTarget("BRK.B"),
                   k.SecTarget("MISSING")]
        with tempfile.TemporaryDirectory() as tmp:
            http = FakeHttp(self.routes())
            status, healthy = k.run_sec(targets, http, tmp, NOW, keep=["OTHER"], log=quiet)
            self.assertTrue(healthy)
            self.assertEqual(status, {"targets": 4, "ok": 1, "failed": ["BRK.B"], "skipped": 2})
            out = load(os.path.join(tmp, "sec", "EXFC.json"))
            self.assertEqual((len(out["revenue"]), len(out["capex"])), (13, 12))
            cache = load(os.path.join(tmp, "sec", "_tickers.json"))
            self.assertEqual(sorted(cache["tickers"]), ["BRK-B", "EXFC", "NODATA"])

            # A day later: the ticker cache is fresh, and unchanged data leaves the file alone.
            http2 = FakeHttp(self.routes())
            k.run_sec(targets[:1], http2, tmp, NOW + timedelta(days=1), log=quiet)
            self.assertNotIn(k.SEC_TICKERS_URL, http2.calls)
            again = load(os.path.join(tmp, "sec", "EXFC.json"))
            self.assertEqual(again["updatedAt"], out["updatedAt"])

            # After a week the ticker list is fetched again.
            http3 = FakeHttp(self.routes())
            k.run_sec(targets[:1], http3, tmp, NOW + timedelta(days=8), log=quiet)
            self.assertIn(k.SEC_TICKERS_URL, http3.calls)

    def test_goes_on_without_a_filing_index_that_does_not_answer(self):
        """With its retries every try takes half a minute: a hundred companies would run past the step's limit."""
        http = FakeHttp(fallback=lambda url: self.answer(url))
        with tempfile.TemporaryDirectory() as tmp:
            status, healthy = k.run_sec([k.SecTarget(f"T{i}") for i in range(8)], http, tmp, NOW, log=quiet)
        self.assertTrue(healthy)
        self.assertEqual(status["ok"], 8)
        self.assertEqual(sum("/submissions/" in c for c in http.calls), k.SEC_MAX_INDEX_FAILURES)

    @staticmethod
    def answer(url):
        if url == k.SEC_TICKERS_URL:
            return json.dumps({str(i): {"cik_str": 10 + i, "ticker": f"T{i}", "title": "X"} for i in range(8)}).encode()
        if "/submissions/" in url:
            raise k.HttpError(url, 503)
        return fixture("companyfacts_fiscal_july.json")

    def test_stops_after_repeated_403(self):
        targets = [k.SecTarget(s) for s in ("EXFC", "NODATA", "BRK-B", "ZZZ")]
        tickers = json.dumps({str(i): {"cik_str": 10 + i, "ticker": t.symbol, "title": t.symbol}
                              for i, t in enumerate(targets)}).encode()
        refused = {k.SEC_FACTS_URL.format(cik=f"{10 + i:010d}"): k.HttpError("x", 403) for i in range(4)}
        http = FakeHttp({k.SEC_TICKERS_URL: tickers, **refused})
        with tempfile.TemporaryDirectory() as tmp:
            status, healthy = k.run_sec(targets, http, tmp, NOW, log=quiet)
        self.assertFalse(healthy)
        self.assertEqual(status["failed"], sorted(t.symbol for t in targets))
        self.assertEqual(len([c for c in http.calls if "companyfacts" in c]), 3)


class FakeResponse:
    def __init__(self, body: bytes, headers: dict | None = None):
        self.body, self.headers = body, headers or {}

    def read(self):
        return self.body

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


class FakeClock:
    def __init__(self):
        self.now, self.sleeps = 100.0, []

    def clock(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(round(seconds, 3))
        self.now += seconds


class HttpTests(unittest.TestCase):
    def client(self, outcomes, gaps=None):
        clock, requests = FakeClock(), []

        def urlopen(request, timeout=None):
            requests.append(request)
            outcome = outcomes.pop(0)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

        http = k.Http("test-agent", gaps or {"default": 0.0}, urlopen=urlopen, sleep=clock.sleep,
                      clock=clock.clock)
        return http, clock, requests

    def test_retries_429_honouring_retry_after(self):
        busy = urllib.error.HTTPError("u", 429, "Too Many Requests", {"Retry-After": "3"}, None)
        http, clock, requests = self.client([busy, FakeResponse(b"ok")])
        self.assertEqual(http.get("https://example.test/a"), b"ok")
        self.assertEqual(clock.sleeps, [3.0])
        self.assertEqual(requests[0].get_header("User-agent"), "test-agent")

    def test_backs_off_on_5xx_and_network_errors_then_gives_up(self):
        down = urllib.error.HTTPError("u", 503, "Unavailable", {}, None)
        http, clock, _ = self.client([down, urllib.error.URLError("reset"), down, down])
        with self.assertRaises(k.HttpError) as caught:
            http.get("https://example.test/a")
        self.assertEqual(caught.exception.status, 503)
        self.assertEqual(clock.sleeps, [2.0, 4.0, 8.0])

    def test_no_retry_on_404(self):
        http, clock, requests = self.client([urllib.error.HTTPError("u", 404, "Not Found", {}, None)])
        with self.assertRaises(k.HttpError) as caught:
            http.get("https://example.test/a")
        self.assertEqual((caught.exception.status, len(requests), clock.sleeps), (404, 1, []))

    def test_gzip_and_minimum_gap_per_group(self):
        body = gzip.compress(b'{"a": 1}')
        http, clock, _ = self.client([FakeResponse(body, {"Content-Encoding": "gzip"}), FakeResponse(b"2"),
                                      FakeResponse(b"3")], gaps={"sec": 0.125, "default": 0.0})
        self.assertEqual(http.get("https://data.sec.gov/x", group="sec"), b'{"a": 1}')
        http.get("https://www.sec.gov/y", group="sec")
        http.get("https://example.test/z")
        self.assertEqual(clock.sleeps, [0.125])


class TaiwanParseTests(unittest.TestCase):
    def test_openapi_fixture(self):
        rows = k.parse_openapi_rows(json.loads(fixture("twse_t187ap05_L.json")))
        self.assertEqual(rows["2330"],
                         {"month": "2026-09", "revenue": 300000000, "yoy": 20.0, "mom": 7.142857})
        self.assertAlmostEqual(rows["2317"]["yoy"], 16.6667, places=3)  # blank in the feed: from last year
        self.assertEqual(rows["2454"]["month"], "2026-08")  # not reported for September yet
        self.assertEqual(rows["3661"]["revenue"], 9000000)

    def test_openapi_keys_matched_by_substring(self):
        payload = [{" 資料年月 ": "11509", "公司代號": "5274", "營業收入 - 當月營收": "1,200",
                    "營業收入 - 去年當月營收": "1000", "營業收入 - 上月營收": "1100",
                    "累計營業收入 - 當月累計營收": "9000", "營業收入 - 去年同月增減（%）": "20.0"}]
        row = k.parse_openapi_rows(payload)["5274"]
        self.assertEqual((row["month"], row["revenue"], row["yoy"]), ("2026-09", 1200, 20.0))
        self.assertAlmostEqual(row["mom"], 9.0909, places=3)  # no mom key: from 上月營收

    def test_openapi_reports_the_keys_it_saw(self):
        with self.assertRaises(ValueError) as caught:
            k.parse_openapi_rows([{"Code": "2330", "Revenue": "1"}])
        self.assertIn("keys seen: Code, Revenue", str(caught.exception))
        with self.assertRaises(ValueError):
            k.parse_openapi_rows({"error": "maintenance"})

    def test_mops_big5_page(self):
        raw = fixture("mops_t21sc03_115_8_0.html")
        with self.assertRaises(UnicodeDecodeError):
            raw.decode("utf-8")  # the fixture really is Big5
        rows = k.parse_mops_html(k.decode_html(raw), "2026-08")
        self.assertEqual(sorted(rows), ["2303", "2317", "2330", "2454"])  # 合計 rows skipped
        self.assertEqual(rows["2330"], {"month": "2026-08", "revenue": 280000000, "yoy": 21.74, "mom": 7.69})
        self.assertAlmostEqual(rows["2317"]["yoy"], 8.3333, places=3)  # '-' on the page: from last year
        self.assertEqual(rows["2303"]["revenue"], 19000000)  # row with unclosed tags

    def test_mops_one_row_header(self):
        rows = k.parse_mops_html(k.decode_html(FOREIGN_PAGE), "2026-08")
        self.assertEqual(rows, {"3661": {"month": "2026-08", "revenue": 8000000, "yoy": 60.0, "mom": 6.67}})

    def test_csv_merge_new_data_wins(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "2330.csv")
            with open(path, "w", encoding="utf-8") as f:
                f.write("month,revenue,yoy,mom\n2026-07,100,1.00,\n2026-08,110,,\n")
            rows = k.read_tw_csv(path)
            rows["2026-08"] = k.merge_row(rows.get("2026-08"), {"revenue": 110, "yoy": 5.0, "mom": None})
            rows["2026-07"] = k.merge_row(rows.get("2026-07"), {"revenue": 105, "yoy": None, "mom": -0.001})
            rows["2026-09"] = k.merge_row(None, {"revenue": 121, "yoy": None, "mom": None})
            k.fill_changes(rows)
            text = k.format_tw_csv(rows)
            self.assertEqual(text, "month,revenue,yoy,mom\n2026-07,105,,0.00\n2026-08,110,5.00,4.76\n"
                                   "2026-09,121,,10.00\n")
            self.assertTrue(k.write_text_if_changed(path, text))
            self.assertFalse(k.write_text_if_changed(path, text))
            self.assertEqual(k.read_tw_csv(path)["2026-08"], {"revenue": 110, "yoy": 5.0, "mom": 4.76})


class TaiwanRunTests(unittest.TestCase):
    TARGETS = [
        k.TwTarget("2330", "sii", "2330.TW", "tsmc"),
        k.TwTarget("2317", "sii", "2317.TW", "hon-hai"),
        k.TwTarget("3661", "sii", "3661.TW", "alchip"),
        k.TwTarget("5274", "otc", "5274.TWO", "aspeed"),
    ]

    def routes(self):
        host = k.MOPS_HOSTS[0]
        page = fixture("mops_t21sc03_115_8_0.html")
        return {
            k.TWSE_REVENUE_URL: fixture("twse_t187ap05_L.json"),
            k.TPEX_REVENUE_URL: k.HttpError(k.TPEX_REVENUE_URL, 500),
            k.mops_url(host, "sii", "2026-08", 0): page,
            k.mops_url(host, "sii", "2026-08", 1): FOREIGN_PAGE,
            k.mops_url(host, "sii", "2026-06", 0): page,  # same layout; the month comes from the URL
        }

    def read(self, tmp, name):
        with open(os.path.join(tmp, "tw", name), encoding="utf-8") as f:
            return f.read()

    @mock.patch.object(k, "MOPS_MIN_ROWS", 1)  # the fixture page counts as a full page
    def test_latest_month_backfill_and_absent_ledger(self):
        with tempfile.TemporaryDirectory() as tmp:
            http = FakeHttp(self.routes())
            status, healthy = k.run_tw(self.TARGETS, http, tmp, NOW, backfill_months=4, log=quiet)
            self.assertTrue(healthy)
            self.assertEqual(status, {"targets": 4, "latestMonth": "2026-09", "ok": 3, "failed": ["5274"],
                                      "backfilled": 5})
            self.assertEqual(self.read(tmp, "2330.csv"),
                             "month,revenue,yoy,mom\n2026-06,280000000,21.74,7.69\n"
                             "2026-08,280000000,21.74,7.69\n2026-09,300000000,20.00,7.14\n")
            self.assertEqual(self.read(tmp, "3661.csv"), "month,revenue,yoy,mom\n2026-08,8000000,60.00,6.67\n"
                                                         "2026-09,9000000,50.00,12.50\n")
            self.assertIn("2026-09,700000000,16.67,7.69", self.read(tmp, "2317.csv"))
            self.assertFalse(os.path.exists(os.path.join(tmp, "tw", "5274.csv")))
            # 3661 is on neither June page (the foreign one is a 404), and June is settled.
            self.assertEqual(json.loads(self.read(tmp, "_absent.json")), {"3661": ["2026-06"]})

            http2 = FakeHttp(self.routes())
            k.run_tw(self.TARGETS, http2, tmp, NOW, backfill_months=4, log=quiet)
            mops_calls = [c for c in http2.calls if "t21sc03" in c]
            self.assertFalse([c for c in mops_calls if "/sii/" in c and ("_115_6_" in c or "_115_8_" in c)])
            self.assertTrue([c for c in mops_calls if "/sii/t21sc03_115_7_0" in c])

    def test_short_page_never_marks_a_company_absent(self):
        with tempfile.TemporaryDirectory() as tmp:
            k.run_tw(self.TARGETS, FakeHttp(self.routes()), tmp, NOW, backfill_months=4, log=quiet)
            self.assertFalse(os.path.exists(os.path.join(tmp, "tw", "_absent.json")))

    def test_each_market_stops_on_its_own_failures(self):
        page = fixture("mops_t21sc03_115_8_0.html")
        http = FakeHttp({k.TWSE_REVENUE_URL: fixture("twse_t187ap05_L.json")},
                        fallback=lambda url: page if "/sii/" in url and url.endswith("_0.html") else None)
        targets = [self.TARGETS[0], self.TARGETS[3]]  # 2330 (TWSE) and 5274 (TPEx)
        with tempfile.TemporaryDirectory() as tmp:
            status, _ = k.run_tw(targets, http, tmp, NOW, backfill_months=12, log=quiet)
        otc = [c for c in http.calls if "/otc/" in c]
        self.assertEqual(len(otc), 5 * len(k.MOPS_HOSTS))
        self.assertEqual(status["backfilled"], 11)  # TWSE carried on: 2025-10 to 2026-08

    def test_backfill_stops_after_five_failed_pages(self):
        http = FakeHttp({k.TWSE_REVENUE_URL: fixture("twse_t187ap05_L.json")})
        with tempfile.TemporaryDirectory() as tmp:
            status, healthy = k.run_tw(self.TARGETS[:1], http, tmp, NOW, backfill_months=12, log=quiet)
        mops_calls = [c for c in http.calls if "t21sc03" in c]
        self.assertEqual(len(mops_calls), 5 * len(k.MOPS_HOSTS))  # each page is tried on both hosts
        self.assertFalse([c for c in mops_calls if "_115_3_" in c])
        self.assertTrue(healthy)
        self.assertEqual((status["ok"], status["backfilled"]), (1, 0))

    def test_every_request_failing_is_unhealthy(self):
        with tempfile.TemporaryDirectory() as tmp:
            status, healthy = k.run_tw(self.TARGETS, FakeHttp(), tmp, NOW, backfill_months=3, log=quiet)
        self.assertFalse(healthy)
        self.assertEqual((status["latestMonth"], status["ok"]), (None, 0))


COMPANIES = """
companies:
  alpha: {name: Alpha, listing: listed, country: US, tier: watch,
          tickers: [{symbol: ALPH, exchange: NASDAQ, currency: USD}]}
  beta: {name: Beta, listing: listed, country: US, tier: core,
         tickers: [{symbol: BETA, exchange: NYSE, currency: USD}]}
  gamma: {name: Gamma, listing: listed, country: US, tier: focus,
          tickers: [{symbol: GAMM, exchange: NYSE American, currency: USD}]}
  delta: {name: Delta, listing: listed, country: US, tier: watch,
          tickers: [{symbol: DELT, exchange: NASDAQ, currency: USD}]}
  otc-only: {name: Otc, listing: listed, country: US, tier: core,
             tickers: [{symbol: OTCX, exchange: OTC, currency: USD}]}
  london: {name: London, listing: listed, country: US, tier: core,
           tickers: [{symbol: LDN.L, exchange: LSE, currency: GBP}]}
  tsmc: {name: TSMC, listing: listed, country: TW, tier: core,
         tickers: [{symbol: TSM, exchange: NYSE, currency: USD},
                   {symbol: 2330.TW, exchange: TWSE, currency: TWD}]}
  aspeed: {name: ASPEED, listing: listed, country: TW, tier: watch,
           tickers: [{symbol: 5274.TWO, exchange: TPEx, currency: TWD}]}
  startup: {name: Startup, listing: private, country: US, tier: core}
"""


class UniverseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        os.makedirs(os.path.join(self.root, "content", "companies"))
        with open(os.path.join(self.root, "content", "companies", "chips.yaml"), "w", encoding="utf-8") as f:
            f.write(COMPANIES)
        self.companies = k.load_companies(self.root)

    def tearDown(self):
        self.tmp.cleanup()

    def test_sec_universe_order_and_cap(self):
        symbols = lambda targets: [t.symbol for t in targets]  # noqa: E731
        self.assertEqual(symbols(k.sec_universe(self.companies)), ["BETA", "GAMM", "ALPH", "DELT"])
        caps = {"DELT": 2e9, "ALPH": 1e9}
        self.assertEqual(symbols(k.sec_universe(self.companies, market_caps=caps)),
                         ["BETA", "GAMM", "DELT", "ALPH"])
        self.assertEqual(symbols(k.sec_universe(self.companies, market_caps=caps, cap=3)),
                         ["BETA", "GAMM", "DELT"])
        self.assertEqual(k.sec_universe(self.companies)[0], k.SecTarget("BETA", "beta"))

    def test_indicator_members_and_stored_files_stay_beyond_the_cap(self):
        with open(os.path.join(self.root, "content", "kpis.yaml"), "w", encoding="utf-8") as f:
            f.write("indicators:\n"
                    "  - {id: a, kind: stack, metric: capex, companies: [delta, tsmc, startup, nobody]}\n"
                    "  - {id: b, kind: growth-table, frequency: month, companies: [alpha]}\n")
        members = k.load_indicator_symbols(self.companies, self.root)
        self.assertEqual(members, ["DELT", "TSM"])  # Taiwan growth tables and private companies add nothing
        sec_dir = os.path.join(self.root, "data", "kpis", "sec")
        os.makedirs(sec_dir)
        for symbol in ("ALPH", "GONE"):  # GONE no longer belongs to any company
            with open(os.path.join(sec_dir, f"{symbol}.json"), "w", encoding="utf-8") as f:
                json.dump({"symbol": symbol}, f)
        stored = k.stored_sec_symbols(sec_dir)
        self.assertEqual(stored, ["ALPH", "GONE"])
        targets = k.sec_universe(self.companies, cap=1, always=members + stored)
        self.assertEqual(targets, [k.SecTarget("BETA", "beta"), k.SecTarget("DELT", "delta"),
                                   k.SecTarget("TSM", "tsmc"), k.SecTarget("ALPH", "alpha")])

    def test_allow_list_replaces_the_default_universe(self):
        self.assertIsNone(k.load_allow_list(self.root))
        with open(os.path.join(self.root, "content", "kpis.yaml"), "w", encoding="utf-8") as f:
            f.write("sec: [TSM, BETA, TSM]\n")
        allow = k.load_allow_list(self.root)
        self.assertEqual(k.sec_universe(self.companies, allow),
                         [k.SecTarget("TSM", "tsmc"), k.SecTarget("BETA", "beta")])
        self.assertIn("TSM", k.sec_cache_symbols(self.companies, allow))
        self.assertNotIn("LDN.L", k.sec_cache_symbols(self.companies, allow))

    def test_tw_universe_and_only(self):
        tw = k.tw_universe(self.companies)
        self.assertEqual(tw, [k.TwTarget("2330", "sii", "2330.TW", "tsmc"),
                              k.TwTarget("5274", "otc", "5274.TWO", "aspeed")])
        sec, tw_only = k.select_only(k.sec_universe(self.companies), tw, ["BETA", "5274", "IBM", "6488.TWO"])
        self.assertEqual(sec, [k.SecTarget("BETA", "beta"), k.SecTarget("IBM")])
        self.assertEqual([(t.code, t.market) for t in tw_only], [("5274", "otc"), ("6488", "otc")])

    def test_main_status_and_exit_code(self):
        kpis = os.path.join(self.root, "data", "kpis")
        routes: dict = {}
        with mock.patch.object(k, "ROOT", self.root), mock.patch.object(k, "KPIS", kpis), \
                mock.patch.object(k, "Http", lambda *a, **kw: FakeHttp(routes)), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(k.main([]), 1)  # every request fails: both sources down
            first = load(os.path.join(kpis, "status.json"))
            self.assertEqual(first["sec"]["ok"], 0)
            self.assertEqual(first["tw"]["ok"], 0)
            routes[k.TWSE_REVENUE_URL] = fixture("twse_t187ap05_L.json")
            self.assertEqual(k.main(["--tw", "--tw-backfill-months", "0"]), 0)
            second = load(os.path.join(kpis, "status.json"))
            self.assertEqual(second["sec"], first["sec"])  # a source that did not run keeps its status
            self.assertEqual((second["tw"]["latestMonth"], second["tw"]["ok"]), ("2026-09", 1))
            self.assertEqual(k.main(["--only", "NOPE.XX"]), 1)


if __name__ == "__main__":
    unittest.main()
