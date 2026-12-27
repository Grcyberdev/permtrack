import os
import sys
import json
import tempfile
import unittest
from datetime import datetime
from unittest.mock import patch, MagicMock

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(PROJECT_ROOT, "scripts")
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import main_permits
import automation_utils
from reconciler import (
    is_form34_verified_indent,
    has_bl_quantity_mismatch,
    detect_corrupted_indents,
)


class _FakeElement:
    def __init__(self, text="", displayed=True, children_by_xpath=None):
        self._text = text
        self._displayed = displayed
        self._children = children_by_xpath or {}

    def is_displayed(self):
        return self._displayed

    def get_attribute(self, name):
        if name == "innerText":
            return self._text
        return ""

    def find_elements(self, by, query):
        for k, v in self._children.items():
            if k in query:
                return v
        return []


class TestScraperIntegrityFixes(unittest.TestCase):
    def test_main_permits_imports_glob(self):
        """Bug 1: main_permits must have glob imported so backup_permits_latest.json writes succeed."""
        self.assertTrue(hasattr(main_permits, "glob"))
        self.assertTrue(callable(main_permits.glob.glob))

    def test_merge_brand_data_preserves_loose_bottle_rows(self):
        """
        Bug 5: Form-34 loose-bottle-only rows (Cases=0, Bottles=6, BL=4.5) must NOT have
        Cases overwritten with modal Cases>0, and full-case rows (Cases=1, Bottles=0, BL=9.0)
        must NOT have Bottles overwritten with modal Bottles>0.
        """
        f34_lines = [
            {
                "Product Name": "J & B RARE BLENDED SCOTCH WHISKY",
                "Category": "Scotch",
                "Size": "750",
                "Pack Size": "750/12",
                "Cases": 0,
                "Bottles": 6,
                "Bulk Litres": 4.5,
                "LPL": 1.92,
                "Total MRP": 0.0,
            },
            {
                "Product Name": "SULA VINEYARDS SHIRAZ CABERNET RED WINE",
                "Category": "Wine",
                "Size": "750",
                "Pack Size": "750/12",
                "Cases": 1,
                "Bottles": 0,
                "Bulk Litres": 9.0,
                "LPL": 1.2,
                "Total MRP": 0.0,
            },
        ]
        modal_lines = [
            {
                "Product Name": "J & B RARE BLENDED SCOTCH WHISKY",
                "Size": "750",
                "Cases": 2,
                "Bottles": 6,
                "Total MRP": 12000.0,
            },
            {
                "Product Name": "SULA VINEYARDS SHIRAZ CABERNET RED WINE",
                "Size": "750",
                "Cases": 1,
                "Bottles": 6,
                "Total MRP": 15000.0,
            },
        ]

        merged = main_permits.merge_brand_data(f34_lines, modal_lines)
        jb = next(r for r in merged if "J & B" in r["Product Name"])
        sula = next(r for r in merged if "SULA" in r["Product Name"])

        self.assertEqual(jb["Cases"], 0)
        self.assertEqual(jb["Bottles"], 6)
        self.assertEqual(jb["Total MRP"], 12000.0)

        self.assertEqual(sula["Cases"], 1)
        self.assertEqual(sula["Bottles"], 0)
        self.assertEqual(sula["Total MRP"], 15000.0)

    def test_strict_modal_rejects_stale_dom_without_matching_id(self):
        """
        Bug 3: open_and_parse_strict_modal must NEVER accept a displayed modal containing
        a different retailer's indent/table when indent_num or permit_num is provided.
        """
        stale_table = _FakeElement(text="Brand Name | Size | Cases | Bottles\nOLD MONK | 750 | 150 | 0")
        stale_modal = _FakeElement(
            text="Indent No: IND2026DEPOLD309799999\nBrand Name | Cases\nOLD MONK | 150",
            displayed=True,
            children_by_xpath={"table": [stale_table]},
        )

        col_btn = _FakeElement(text="PER202600001")
        col2 = _FakeElement(children_by_xpath={"a": [col_btn]})
        cols = [_FakeElement(), _FakeElement(), col2]

        fake_driver = MagicMock()
        fake_driver.find_elements.return_value = [stale_modal]

        with patch.object(main_permits.time, "sleep", return_value=None):
            lines, c, b, ok = main_permits.open_and_parse_strict_modal(
                fake_driver,
                wait=None,
                indent_num="IND2026DEPOLD309780555",
                cols=cols,
                target_col_idx=2,
                permit_num="PER2026DEPOLD309780555",
            )

        self.assertFalse(ok)
        self.assertEqual(lines, [])
        self.assertEqual(c, 0)

    def test_strict_modal_rejects_unchanged_headerless_stale_dom(self):
        """
        Bug 3: Even if a modal omits IND/PER headers, open_and_parse_strict_modal must reject
        unchanged pre-click DOM text so Retailer B never inherits Retailer A's table.
        """
        stale_table = _FakeElement(text="Brand Name | Size | Cases | Bottles\nOLD MONK | 750 | 150 | 0")
        stale_modal = _FakeElement(
            text="Brand Name | Cases\nOLD MONK | 150",
            displayed=True,
            children_by_xpath={"table": [stale_table]},
        )

        col_btn = _FakeElement(text="PER202600002")
        col2 = _FakeElement(children_by_xpath={"a": [col_btn]})
        cols = [_FakeElement(), _FakeElement(), col2]

        fake_driver = MagicMock()
        fake_driver.find_elements.return_value = [stale_modal]

        with patch.object(main_permits.time, "sleep", return_value=None):
            lines, c, b, ok = main_permits.open_and_parse_strict_modal(
                fake_driver,
                wait=None,
                indent_num="IND2026DEPOLD309780556",
                cols=cols,
                target_col_idx=2,
                permit_num="PER2026DEPOLD309780556",
                max_attempts=1,
                wait_timeout_sec=2.0,
            )

        self.assertFalse(ok)
        self.assertEqual(lines, [])
        self.assertEqual(c, 0)

    def test_form34_verification_and_corruption_detection(self):
        """Bug 4: Unverified modal fallbacks and BL-corrupted rows must be flagged as corrupted."""
        verified_indent = [
            {
                "Indent Number": "IND_OK",
                "Product Name": "ROYAL STAG",
                "Size": "750",
                "Pack Size": "750/12",
                "Cases": 10,
                "Bottles": 0,
                "Bulk Litres": 90.0,
                "Vehicle Number": "AS01AB1234",
            }
        ]
        modal_fallback_indent = [
            {
                "Indent Number": "IND_MODAL_CLONE",
                "Product Name": "ROYAL STAG",
                "Size": "750",
                "Pack Size": "750/12",
                "Cases": 153,
                "Bottles": 0,
                "Bulk Litres": 0.0,
                "Vehicle Number": "",
            }
        ]
        bl_corrupted_indent = [
            {
                "Indent Number": "IND_BL_BAD",
                "Product Name": "J & B RARE",
                "Size": "750",
                "Pack Size": "750/12",
                "Cases": 2,
                "Bottles": 6,
                "Bulk Litres": 4.5,
                "Vehicle Number": "AS01CD5678",
            }
        ]

        self.assertTrue(is_form34_verified_indent(verified_indent))
        self.assertFalse(is_form34_verified_indent(modal_fallback_indent))
        self.assertFalse(has_bl_quantity_mismatch(verified_indent))
        self.assertTrue(has_bl_quantity_mismatch(bl_corrupted_indent))

        corrupted = detect_corrupted_indents({
            "IND_OK": verified_indent,
            "IND_MODAL_CLONE": modal_fallback_indent,
            "IND_BL_BAD": bl_corrupted_indent,
        })
        self.assertNotIn("IND_OK", corrupted)
        self.assertIn("IND_MODAL_CLONE", corrupted)
        self.assertIn("IND_BL_BAD", corrupted)

    def test_load_completed_cache_skips_unverified_and_bl_corrupted(self):
        """Bug 4: load_completed_cache must exclude modal-fallback clones and BL-corrupted indents."""
        with tempfile.TemporaryDirectory() as tmpdir:
            target_dt = datetime(2026, 12, 22)
            backup_path = os.path.join(tmpdir, "backup_permits_20261222_000000.json")
            records = [
                {
                    "Status": "COMPLETED",
                    "Indent Number": "IND_GOOD",
                    "Permit Number": "PER_GOOD",
                    "Product Name": "KINGFISHER STRONG",
                    "Size": "650",
                    "Pack Size": "650/12",
                    "Cases": 10,
                    "Bottles": 0,
                    "Bulk Litres": 78.0,
                    "Vehicle Number": "AS01XX1111",
                },
                {
                    "Status": "COMPLETED",
                    "Indent Number": "IND_CLONE",
                    "Permit Number": "PER_CLONE",
                    "Product Name": "KINGFISHER STRONG",
                    "Size": "650",
                    "Pack Size": "650/12",
                    "Cases": 153,
                    "Bottles": 0,
                    "Bulk Litres": 0.0,
                    "Vehicle Number": "",
                },
                {
                    "Status": "COMPLETED",
                    "Indent Number": "IND_BL_BAD",
                    "Permit Number": "PER_BL_BAD",
                    "Product Name": "J & B RARE",
                    "Size": "750",
                    "Pack Size": "750/12",
                    "Cases": 2,
                    "Bottles": 6,
                    "Bulk Litres": 4.5,
                    "Vehicle Number": "AS01YY2222",
                },
            ]
            with open(backup_path, "w", encoding="utf-8") as f:
                json.dump(records, f)

            with patch.object(automation_utils, "get_data_dir", return_value=tmpdir), \
                 patch.dict(os.environ, {"SKIP_FLY_SYNC": "1"}):
                cache = main_permits.load_completed_cache(target_dt, lookback_days=0)

            self.assertIn("IND_GOOD", cache)
            self.assertNotIn("IND_CLONE", cache)
            self.assertNotIn("IND_BL_BAD", cache)

    def test_login_to_portal_aborts_fast_on_dead_proxy(self):
        """Bug 6: login_to_portal must abort after 2 consecutive proxy errors instead of 15 attempts."""
        fake_driver = MagicMock()
        fake_driver.current_url = "about:blank"
        fake_driver.find_elements.return_value = []

        nav_calls = []

        def _failing_nav(driver, url, **kwargs):
            nav_calls.append(url)
            raise RuntimeError("ERR_SOCKS_CONNECTION_FAILED")

        with patch.object(automation_utils, "is_logged_in", return_value=False), \
             patch.object(automation_utils, "navigate_to_url_with_retry", side_effect=_failing_nav), \
             patch.object(automation_utils.time, "sleep", return_value=None):
            ok = automation_utils.login_to_portal(
                fake_driver,
                "https://stateexcise.assam.gov.in/index.php/site/login",
                "user",
                "pass",
                max_retries=15,
            )

        self.assertFalse(ok)
        self.assertEqual(len(nav_calls), 2)

    def test_daily_series_exact_rounding_no_per_line_drift(self):
        """
        Bug 7: Summing many fractional bottle lines (e.g. 1/12 = 0.083333...) must not drift
        by 0.01+ cases due to per-line rounding inside daily_series_map.
        """
        import app as app_mod

        with tempfile.TemporaryDirectory() as tmpdir:
            # 12 separate lines of 1 bottle of 750/12 each = exact 1.00 case
            # Per-line round(x + 1/12, 2) produces: 0.08*12 = 0.96 (0.04 drift!)
            records = []
            for idx in range(12):
                records.append({
                    "Date": "22-Dec-2026",
                    "Challan Date": "22-Dec-2026",
                    "Bond Type": "IMFL",
                    "Indent Number": f"IND_TEST_{idx}",
                    "Permit Number": f"PER_TEST_{idx}",
                    "Transit Pass": f"TP3097221226000{idx:02d}",
                    "Vehicle Number": "AS01ZZ9999",
                    "Retailer Name": "TEST WINE SHOP",
                    "Status": "COMPLETED",
                    "Product Name": "ROYAL STAG WHISKY",
                    "Category": "Whisky",
                    "Size": "750",
                    "Pack Size": "750/12",
                    "Cases": 0,
                    "Bottles": 1,
                    "Bulk Litres": 0.75,
                    "LPL": 0.32,
                    "Total MRP": 1000.0,
                })
            with open(os.path.join(tmpdir, "backup_permits_20261222_000000.json"), "w", encoding="utf-8") as f:
                json.dump(records, f)

            with patch.object(automation_utils, "get_data_dir", return_value=tmpdir):
                raw_analytics = app_mod._compute_movement_analytics_sync(
                    mode="day",
                    date="2026-12-22",
                    start_date=None,
                    end_date=None,
                    force_refresh=True,
                )
            analytics = json.loads(raw_analytics.decode("utf-8")) if isinstance(raw_analytics, (bytes, bytearray)) else raw_analytics

            day_row = next(d for d in analytics["daily_series"] if d["date_key"] == "20261222")
            self.assertEqual(day_row["cases"], 1.0)
            self.assertEqual(analytics["summary"]["total_cases"], 1.0)

    def test_self_heal_supersedes_inflated_stale_modal_clone(self):
        """
        Bug 4: When existing backup has a 153-cs unverified stale-modal clone (Veh='' and BL=0)
        and the fresh scrape has a 22-cs Form-34 verified record (Veh='AS01...', BL>0),
        the self-heal merge logic must replace the clone instead of keeping the inflated 153-cs copy.
        """
        from reconciler import get_unique_indent_id, get_unique_permit_key

        existing_completed = [
            {
                "Status": "COMPLETED",
                "Indent Number": "IND_WHARF",
                "Product Name": "CLONED BRAND A",
                "Size": "750",
                "Pack Size": "750/12",
                "Cases": 153,
                "Bottles": 0,
                "Bulk Litres": 0.0,
                "Vehicle Number": "",
            }
        ]
        incoming_completed = [
            {
                "Status": "COMPLETED",
                "Indent Number": "IND_WHARF",
                "Product Name": "TRUE BRAND B",
                "Size": "750",
                "Pack Size": "750/12",
                "Cases": 22,
                "Bottles": 6,
                "Bulk Litres": 202.5,
                "Vehicle Number": "AS01CD1234",
            }
        ]

        existing_by_indent = {}
        existing_indent_cases = {}
        for ex in existing_completed:
            iid = get_unique_indent_id(ex)
            existing_by_indent.setdefault(iid, []).append(ex)
            existing_indent_cases[iid] = existing_indent_cases.get(iid, 0.0) + float(ex.get("Cases") or 0)

        existing_corrupted = detect_corrupted_indents(existing_by_indent)
        self.assertIn("IND_WHARF", existing_corrupted)

        current_by_indent = {}
        current_indent_cases = {}
        current_valid = set()
        for c in incoming_completed:
            iid = get_unique_indent_id(c)
            current_by_indent.setdefault(iid, []).append(c)
            current_indent_cases[iid] = current_indent_cases.get(iid, 0.0) + float(c.get("Cases") or 0)
            current_valid.add(iid)

        incoming_verified = {
            iid for iid, items in current_by_indent.items()
            if is_form34_verified_indent(items) and not has_bl_quantity_mismatch(items)
        }
        healed = existing_corrupted.intersection(incoming_verified)
        self.assertIn("IND_WHARF", healed)

        degraded = set()
        for iid, ex_c in existing_indent_cases.items():
            if iid in healed:
                continue
            if iid not in current_valid or current_indent_cases.get(iid, 0.0) < (ex_c - 0.01):
                degraded.add(iid)

        self.assertNotIn("IND_WHARF", degraded)

        final_completed = [c for c in incoming_completed if get_unique_indent_id(c) not in degraded]
        cur_keys = {get_unique_permit_key(c) for c in final_completed}
        for ex in existing_completed:
            if get_unique_indent_id(ex) in healed:
                continue
            if get_unique_permit_key(ex) not in cur_keys:
                final_completed.append(ex)

        self.assertEqual(len(final_completed), 1)
        self.assertEqual(final_completed[0]["Product Name"], "TRUE BRAND B")
        self.assertEqual(final_completed[0]["Cases"], 22)

    def test_detect_corrupted_indents_flags_pass2_hybrid_stale_modal_injection(self):
        """
        Hybrid Pass-2 stale-modal corruption: Retailer B succeeded on Form-34 (has Vehicle Number
        and 'Elegant Brand' rows) AND merge_brand_data Pass 2 appended Retailer A's stale modal
        rows with synthetic Category='IMFL'/'Beer' and LPL=round(BL*0.75, 2).
        """
        donor_indent = [
            {
                "Indent Number": "IND_DONOR_A",
                "Product Name": "KINGFISHER ORIGINAL STRONG BEER",
                "Category": "Strong Beer",
                "Size": "650",
                "Pack Size": "650/12",
                "Cases": 20,
                "Bottles": 0,
                "Bulk Litres": 156.0,
                "LPL": 0.0,
                "Vehicle Number": "AS01AA1111",
            },
            {
                "Indent Number": "IND_DONOR_A",
                "Product Name": "ROYAL STAG WHISKY",
                "Category": "Elegant Brand",
                "Size": "750",
                "Pack Size": "750/12",
                "Cases": 10,
                "Bottles": 0,
                "Bulk Litres": 90.0,
                "LPL": 67.5,
                "Vehicle Number": "AS01AA1111",
            },
        ]
        victim_indent = [
            {
                "Indent Number": "IND_VICTIM_B",
                "Product Name": "OLD MONK RUM",
                "Category": "General Brand",
                "Size": "750",
                "Pack Size": "750/12",
                "Cases": 5,
                "Bottles": 0,
                "Bulk Litres": 45.0,
                "LPL": 33.75,
                "Vehicle Number": "AS01BB2222",
            },
            # Injected via Pass 2 from IND_DONOR_A stale modal:
            {
                "Indent Number": "IND_VICTIM_B",
                "Product Name": "KINGFISHER ORIGINAL STRONG BEER",
                "Category": "Beer",
                "Size": "650",
                "Pack Size": "650/12",
                "Cases": 20,
                "Bottles": 0,
                "Bulk Litres": 156.0,
                "LPL": 117.0,
                "Vehicle Number": "AS01BB2222",
            },
            {
                "Indent Number": "IND_VICTIM_B",
                "Product Name": "ROYAL STAG WHISKY",
                "Category": "IMFL",
                "Size": "750",
                "Pack Size": "750/12",
                "Cases": 10,
                "Bottles": 0,
                "Bulk Litres": 90.0,
                "LPL": 67.5,
                "Vehicle Number": "AS01BB2222",
            },
        ]
        corrupted = detect_corrupted_indents({
            "IND_DONOR_A": donor_indent,
            "IND_VICTIM_B": victim_indent,
        })
        self.assertNotIn("IND_DONOR_A", corrupted)
        self.assertIn("IND_VICTIM_B", corrupted)


if __name__ == "__main__":
    unittest.main()
