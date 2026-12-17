import os
import sys
import json
import tempfile
from unittest.mock import patch, MagicMock
import pytest

sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app
import scripts.sheets_sync as sheets_sync


def test_godown_atomic_save_and_note_persistence():
    with tempfile.TemporaryDirectory() as tmp_dir:
        with patch("automation_utils.get_data_dir", return_value=tmp_dir):
            recon_file = os.path.join(tmp_dir, "godown_reconciliation.json")
            assert not os.path.exists(recon_file)

            class DummyRequest:
                async def json(self):
                    return {
                        "date_key": "20261114",
                        "godown_cases": 1250.5,
                        "note": "Physical recount: 5 cases damaged"
                    }

            with patch("auth.get_current_user", return_value={"name": "Auditor", "role": "admin"}):
                import asyncio
                resp = asyncio.run(app.save_godown_reconciliation(DummyRequest()))
                assert resp.status_code == 200
                data = json.loads(resp.body)
                assert data["status"] == "success"
                assert data["entry"]["godown_cases"] == 1250.5
                assert data["entry"]["note"] == "Physical recount: 5 cases damaged"
                assert data["entry"]["updated_by"] == "Auditor"

                assert os.path.exists(recon_file)
                with open(recon_file, "r") as f:
                    saved = json.load(f)
                assert saved["20261114"]["godown_cases"] == 1250.5
                assert saved["20261114"]["note"] == "Physical recount: 5 cases damaged"

                class DummyRequest2:
                    async def json(self):
                        return {
                            "date_key": "20261114",
                            "godown_cases": 1255.0
                        }
                resp2 = asyncio.run(app.save_godown_reconciliation(DummyRequest2()))
                assert resp2.status_code == 200
                with open(recon_file, "r") as f:
                    saved2 = json.load(f)
                assert saved2["20261114"]["godown_cases"] == 1255.0
                assert saved2["20261114"]["note"] == "Physical recount: 5 cases damaged"


def test_truck_status_revert_clears_date_completed():
    with tempfile.TemporaryDirectory() as tmp_dir:
        with patch("scripts.sheets_sync.get_data_dir", return_value=tmp_dir):
            sheets_sync._TRUCK_CACHE = None
            mock_ws = MagicMock()
            mock_ws.id = 1
            mock_ws.get_all_values.return_value = [
                ["Date", "Supplier", "Truck Number", "Brand", "Cases", "Status", "Date Arrived", "Date Completed", "Bifurcation"],
                ["10-Nov-2026", "United Breweries", "AS01EC1234", "Kingfisher", "800", "Completed", "12-Nov-2026", "13-Nov-2026", "Kingfisher (Bottle: 800)"]
            ]
            mock_sh = MagicMock()
            mock_sh.worksheet.return_value = mock_ws
            mock_gc = MagicMock()
            mock_gc.open.return_value = mock_sh

            with patch("scripts.sheets_sync.get_gspread_client", return_value=mock_gc):
                with patch("scripts.sheets_sync._refresh_sheets_in_cache", return_value={"status": "success", "trucks": []}):
                    sheets_sync._update_truck_status_unlocked(
                        sheet_name="Truck Endorsements",
                        truck_number="AS01EC1234",
                        endorsement_date="10-Nov-2026",
                        new_status="Unloading",
                        date_arrived=None,
                        date_completed=None,
                        incident_note=None,
                        row_index=2,
                        supplier="United Breweries"
                    )

            assert mock_ws.update_cells.called
            updated_cells = mock_ws.update_cells.call_args[0][0]
            assert len(updated_cells) == 3
            assert updated_cells[0].value == "Unloading"
            assert updated_cells[1].value == "12-Nov-2026"
            assert updated_cells[2].value == "", "Reverting status to Unloading must clear date_completed"


def test_stable_deterministic_ids_and_status_normalization():
    assert sheets_sync.normalize_truck_status("completed") == "Completed"
    assert sheets_sync.normalize_truck_status("  UNLOADING ") == "Unloading"
    assert sheets_sync.normalize_truck_status("not opened") == "Not Opened"
    assert sheets_sync.normalize_truck_status("") == "Not Arrived"

    id1 = sheets_sync.make_truck_id("Truck Endorsements", "10-Dec-2026", "AS 01 MC 8134", "BBBPL")
    id2 = sheets_sync.make_truck_id("Truck Endorsements", "2026-12-10", "as01mc8134", "bbbpl")
    assert id1 == id2
    assert id1 == "imfl__20261210__AS01MC8134__bbbpl"

    # Same-day duplicate disambiguation in _parse_sheet_rows
    rows = [
        ["DateofEndorsement", "Supplier", "TruckNo", "Liquor", "Qty", "Status", "DateArrived", "DateCompleted", "Bifurcation"],
        ["10-Dec-2026", "BBBPL", "AS01MC8134", "Rum", "500", "completed", "11-Dec-2026", "12-Dec-2026", "Rum (Full: 500)"],
        ["10-Dec-2026", "BBBPL", "AS01MC8134", "Rum", "400", "unloading", "11-Dec-2026", "", "Rum (Half: 400)"],
    ]
    parsed = sheets_sync._parse_sheet_rows(rows, "Truck Endorsements")
    assert len(parsed) == 2
    assert parsed[0]["id"] == "imfl__20261210__AS01MC8134__bbbpl"
    assert parsed[1]["id"] == "imfl__20261210__AS01MC8134__bbbpl__2"
    assert parsed[0]["status"] == "Completed"
    assert parsed[1]["status"] == "Unloading"


def test_create_truck_endorsement():
    with tempfile.TemporaryDirectory() as tmp_dir:
        with patch("scripts.sheets_sync.get_data_dir", return_value=tmp_dir):
            sheets_sync._TRUCK_CACHE = {"trucks": [], "warnings": []}
            mock_ws = MagicMock()
            mock_ws.id = 10
            mock_ws.row_count = 100
            mock_ws.get_all_values.return_value = [
                ["Date", "Supplier", "TruckNo", "Liquor", "Qty", "Status", "DateArrived", "DateCompleted", "Bifurcation", "PermitNumber", "PassNumber", "Notes"]
            ]
            mock_sh = MagicMock()
            mock_sh.worksheet.return_value = mock_ws
            mock_sh.values_batch_get.return_value = {
                "valueRanges": [{
                    "values": [
                        ["Date", "Supplier", "TruckNo", "Liquor", "Qty", "Status", "DateArrived", "DateCompleted", "Bifurcation", "PermitNumber", "PassNumber", "Notes"],
                        ["16-Dec-2026", "United Spirits", "AS01ZZ9999", "McDowell's Rum", "750", "Not Opened", "16-Dec-2026", "", "McDowell's Rum (Full: 250, Half: 500)", "IP/101", "TP/202", "Gate priority"]
                    ]
                }]
            }
            mock_gc = MagicMock()
            mock_gc.open.return_value = mock_sh

            with patch("scripts.sheets_sync.get_gspread_client", return_value=mock_gc):
                res = sheets_sync.create_truck_endorsement(
                    sheet_name="Truck Endorsements",
                    endorsement_date="2026-12-16",
                    supplier="United Spirits",
                    truck_number="as 01 zz 9999",
                    liquor_types="McDowell's Rum",
                    total_quantity=750,
                    status="Not Opened",
                    bifurcation="McDowell's Rum (Full: 250, Half: 500)",
                    permit_number="IP/101",
                    pass_number="TP/202",
                    notes="Gate priority",
                    bay="Bay 2",
                    driver_phone="9864011223",
                    user_name="Rajdeep"
                )

            assert mock_ws.update_cells.called
            assert res["created_id"] == "imfl__20261216__AS01ZZ9999__unitedspirits"
            trucks = res["data"]["trucks"]
            assert len(trucks) == 1
            t = trucks[0]
            assert t["bay"] == "Bay 2"
            assert t["driver_phone"] == "9864011223"
            assert t["permit_number"] == "IP/101"
            assert t["pass_number"] == "TP/202"
            assert len(t["audit_log"]) == 1


def test_edit_truck_same_sheet_and_cross_sheet_move():
    with tempfile.TemporaryDirectory() as tmp_dir:
        with patch("scripts.sheets_sync.get_data_dir", return_value=tmp_dir):
            sheets_sync._TRUCK_CACHE = {"trucks": [], "warnings": []}
            old_id = sheets_sync.make_truck_id("Truck Endorsements", "16-Dec-2026", "AS01AB1111", "Pragati")
            sheets_sync._save_truck_ops_meta_map({old_id: {"bay": "CS Bay", "driver_phone": "9999900000"}})

            ws_imfl = MagicMock(id=1, row_count=50)
            ws_imfl.get_all_values.return_value = [
                ["Date", "Supplier", "TruckNo", "Liquor", "Qty", "Status", "DateArrived", "DateCompleted", "Bifurcation", "PermitNumber", "PassNumber", "Notes"],
                ["16-Dec-2026", "Pragati", "AS01AB1111", "Masti", "700", "Not Opened", "16-Dec-2026", "", "Masti (CA: 700)", "", "", ""]
            ]
            ws_cs = MagicMock(id=2, row_count=50)
            ws_cs.get_all_values.return_value = [
                ["Date", "Supplier", "TruckNo", "Liquor", "Qty", "Status", "DateArrived", "DateCompleted", "Bifurcation", "PermitNumber", "PassNumber", "Notes"]
            ]
            mock_sh = MagicMock()
            mock_sh.worksheet.side_effect = lambda name: ws_cs if name == "Country Spirit Endorsements" else ws_imfl
            mock_gc = MagicMock()
            mock_gc.open.return_value = mock_sh

            with patch("scripts.sheets_sync.get_gspread_client", return_value=mock_gc):
                with patch("scripts.sheets_sync._refresh_sheets_in_cache", return_value={"status": "success", "trucks": []}):
                    res = sheets_sync.edit_truck_endorsement(
                        sheet_name="Truck Endorsements",
                        orig_truck_number="AS01AB1111",
                        orig_endorsement_date="16-Dec-2026",
                        orig_supplier="Pragati",
                        row_index=2,
                        updates={
                            "sheet_name": "Country Spirit Endorsements",
                            "total_quantity": 720,
                            "bifurcation": "Masti (CA: 720)"
                        },
                        user_name="Rajdeep"
                    )

            ws_imfl.delete_rows.assert_called_once_with(2)
            assert ws_cs.update_cells.call_count == 1
            new_id = res["truck_id"]
            assert new_id.startswith("cs__20261216__AS01AB1111__pragati")
            meta = sheets_sync.load_truck_ops_meta()
            assert old_id not in meta
            assert meta[new_id]["bay"] == "CS Bay"
            assert meta[new_id]["driver_phone"] == "9999900000"


def test_delete_truck_endorsement_strict_verification():
    with tempfile.TemporaryDirectory() as tmp_dir:
        with patch("scripts.sheets_sync.get_data_dir", return_value=tmp_dir):
            sheets_sync._TRUCK_CACHE = {"trucks": [], "warnings": []}
            ws = MagicMock(id=1)
            ws.get_all_values.return_value = [
                ["Date", "Supplier", "TruckNo", "Liquor", "Qty", "Status", "DateArrived", "DateCompleted", "Bifurcation"],
                ["15-Dec-2026", "United Spirits", "AS01XX4444", "Rum", "500", "Not Arrived", "", "", ""]
            ]
            mock_sh = MagicMock()
            mock_sh.worksheet.return_value = ws
            mock_gc = MagicMock()
            mock_gc.open.return_value = mock_sh

            with patch("scripts.sheets_sync.get_gspread_client", return_value=mock_gc):
                # Wrong supplier must fail strict verification and NEVER delete
                with pytest.raises(ValueError):
                    sheets_sync.delete_truck_endorsement(
                        sheet_name="Truck Endorsements",
                        truck_number="AS01XX4444",
                        endorsement_date="15-Dec-2026",
                        supplier="Wrong Supplier",
                        row_index=2
                    )
                assert ws.delete_rows.call_count == 0

                # Exact verified match succeeds
                with patch("scripts.sheets_sync._refresh_sheets_in_cache", return_value={"status": "success", "trucks": []}):
                    res = sheets_sync.delete_truck_endorsement(
                        sheet_name="Truck Endorsements",
                        truck_number="AS01XX4444",
                        endorsement_date="15-Dec-2026",
                        supplier="United Spirits",
                        row_index=2
                    )
                assert ws.delete_rows.call_count == 1
                ws.delete_rows.assert_called_with(2)
                assert res["deleted_id"] == "imfl__20261215__AS01XX4444__unitedspirits"


def test_batch_update_truck_status_single_roundtrip_per_sheet():
    with tempfile.TemporaryDirectory() as tmp_dir:
        with patch("scripts.sheets_sync.get_data_dir", return_value=tmp_dir):
            sheets_sync._TRUCK_CACHE = {"trucks": [], "warnings": []}
            ws_imfl = MagicMock(id=1)
            ws_imfl.get_all_values.return_value = [
                ["Date", "Supplier", "TruckNo", "Liquor", "Qty", "Status", "DateArrived", "DateCompleted", "Bifurcation"],
                ["15-Dec-2026", "BBBPL", "AS01AA1111", "Rum", "600", "Not Arrived", "", "", ""],
                ["15-Dec-2026", "Sunit", "AS01BB2222", "Beer", "1200", "Not Arrived", "", "", ""]
            ]
            ws_cs = MagicMock(id=2)
            ws_cs.get_all_values.return_value = [
                ["Date", "Supplier", "TruckNo", "Liquor", "Qty", "Status", "DateArrived", "DateCompleted", "Bifurcation"],
                ["15-Dec-2026", "Pragati", "AS03CC3333", "Masti", "700", "Not Arrived", "", "", ""]
            ]
            mock_sh = MagicMock()
            mock_sh.worksheet.side_effect = lambda name: ws_cs if name == "Country Spirit Endorsements" else ws_imfl
            mock_gc = MagicMock()
            mock_gc.open.return_value = mock_sh

            items = [
                {"sheet_name": "Truck Endorsements", "truck_number": "AS01AA1111", "endorsement_date": "15-Dec-2026", "supplier": "BBBPL", "row_index": 2},
                {"sheet_name": "Truck Endorsements", "truck_number": "AS01BB2222", "endorsement_date": "15-Dec-2026", "supplier": "Sunit", "row_index": 3},
                {"sheet_name": "Country Spirit Endorsements", "truck_number": "AS03CC3333", "endorsement_date": "15-Dec-2026", "supplier": "Pragati", "row_index": 2},
            ]

            with patch("scripts.sheets_sync.get_gspread_client", return_value=mock_gc):
                with patch("scripts.sheets_sync._refresh_sheets_in_cache", return_value={"status": "success", "trucks": []}):
                    res = sheets_sync.batch_update_truck_status(items, new_status="Not Opened", bay="Bay 1", user_name="Rajdeep")

            assert res["updated_count"] == 3
            assert res["failed_items"] == []
            # ONE update_cells per sheet (6 cells for 2 IMFL trucks, 3 cells for 1 CS truck)
            assert ws_imfl.update_cells.call_count == 1
            assert len(ws_imfl.update_cells.call_args[0][0]) == 6
            assert ws_cs.update_cells.call_count == 1
            assert len(ws_cs.update_cells.call_args[0][0]) == 3


def test_non_destructive_notes_and_legacy_incident_compat():
    with tempfile.TemporaryDirectory() as tmp_dir:
        with patch("scripts.sheets_sync.get_data_dir", return_value=tmp_dir):
            # 1. Legacy Sheet incident row (Not Arrived + non-date text in Col 7)
            rows = [
                ["Date", "Supplier", "TruckNo", "Liquor", "Qty", "Status", "DateArrived", "DateCompleted", "Bifurcation"],
                ["10-Dec-2026", "BBBPL", "AS01MC8134", "Rum", "900", "Unloading", "11-Dec-2026", "", "Rum (Full: 900)"],
                ["11-Dec-2026", "Sunit", "AS01JC4755", "Beer", "1400", "Not Arrived", "Vehicle Breakdown", "", "Beer (Bottle: 1400)"]
            ]
            parsed = sheets_sync._parse_sheet_rows(rows, "Truck Endorsements")
            payload = sheets_sync._finalize_trucks_payload(parsed, [])
            sheets_sync._persist_truck_cache(payload)

            by_plate = {t["truck_number"]: t for t in payload["trucks"]}
            assert by_plate["AS01JC4755"]["is_incident"] is True
            assert by_plate["AS01JC4755"]["incident_note"] == "Vehicle Breakdown"

            # 2. Save incident/notes + shortage on UNLOADING truck via ops_meta -> must NEVER alter Status or DateArrived!
            unloading_id = by_plate["AS01MC8134"]["id"]
            res = sheets_sync.save_truck_ops_meta(
                truck_id=unloading_id,
                bay="Bay 2",
                driver_phone="9864012345",
                received_cases=892,
                breakage_cases=8,
                yard_notes="8 cartons wet in rear corner",
                is_incident=True,
                incident_note="Shortage/Breakage: 8 cs",
                sync_note_to_sheet=False,
                user_name="Manager"
            )
            updated = {t["id"]: t for t in res["data"]["trucks"]}[unloading_id]
            assert updated["status"] == "Unloading", "Logging incident/note must preserve Unloading status"
            assert updated["date_arrived"] == "11-Dec-2026", "Logging incident/note must preserve DateArrived"
            assert updated["is_incident"] is True
            assert updated["has_shortage"] is True
            assert updated["received_cases"] == 892
            assert updated["breakage_cases"] == 8
            assert updated["bay"] == "Bay 2"
            assert updated["driver_phone"] == "9864012345"

            # 3. Verify atomic persistence on disk
            meta_file = os.path.join(tmp_dir, "truck_ops_meta.json")
            assert os.path.exists(meta_file)
            saved_meta = json.load(open(meta_file))
            assert saved_meta[unloading_id]["bay"] == "Bay 2"
            assert saved_meta[unloading_id]["breakage_cases"] == 8


def test_fast_status_update_coalesces_rapid_clicks_and_flushes():
    import time
    with tempfile.TemporaryDirectory() as tmp_dir:
        with patch("scripts.sheets_sync.get_data_dir", return_value=tmp_dir):
            orig_window = sheets_sync._COALESCE_WINDOW_SEC
            sheets_sync._COALESCE_WINDOW_SEC = 0.08
            sheets_sync._invalidate_sheet_handles()
            try:
                rows = [
                    ["Date", "Supplier", "TruckNo", "Liquor", "Qty", "Status", "DateArrived", "DateCompleted", "Bifurcation"],
                    ["16-Dec-2026", "BBBPL", "AS01AA1111", "Rum", "600", "Not Arrived", "", "", "Rum (Full: 600)"],
                    ["16-Dec-2026", "Sunit", "AS01BB2222", "Beer", "1200", "Not Arrived", "", "", "Beer (Bottle: 1200)"]
                ]
                parsed = sheets_sync._parse_sheet_rows(rows, "Truck Endorsements")
                payload = sheets_sync._finalize_trucks_payload(parsed, [])
                sheets_sync._persist_truck_cache(payload)

                ws = MagicMock(id=1)
                ws.get_all_values.return_value = rows
                mock_sh = MagicMock()
                mock_sh.worksheet.return_value = ws
                mock_gc = MagicMock()
                mock_gc.open.return_value = mock_sh

                with patch("scripts.sheets_sync.get_gspread_client", return_value=mock_gc):
                    t0 = time.perf_counter()
                    # Rapid fire: Truck 1 In Transit -> At Gate -> Unloading, plus Truck 2 -> At Gate
                    r1 = sheets_sync.update_truck_status_fast("Truck Endorsements", "AS01AA1111", "16-Dec-2026", "Not Opened", supplier="BBBPL")
                    r2 = sheets_sync.update_truck_status_fast("Truck Endorsements", "AS01AA1111", "16-Dec-2026", "Unloading", supplier="BBBPL")
                    r3 = sheets_sync.update_truck_status_fast("Truck Endorsements", "AS01BB2222", "16-Dec-2026", "Not Opened", supplier="Sunit")
                    elapsed_ms = (time.perf_counter() - t0) * 1000.0

                    # All 3 API calls must finish almost instantaneously (<250ms total, no Sheets wait)
                    assert elapsed_ms < 250.0, f"Fast status updates took too long: {elapsed_ms:.1f}ms"
                    by_plate = {t["truck_number"]: t for t in r3["trucks"]}
                    assert by_plate["AS01AA1111"]["status"] == "Unloading"
                    assert by_plate["AS01BB2222"]["status"] == "Not Opened"

                    # Flush background worker and verify coalesced into ONE update_cells + ONE sort
                    assert sheets_sync.flush_pending_sheet_writes(timeout=5.0) is True
                    assert ws.update_cells.call_count == 1
                    written = ws.update_cells.call_args[0][0]
                    # 2 trucks x 3 cells each = 6 cells (Truck 1 latest-wins Unloading + Truck 2 Not Opened)
                    assert len(written) == 6
                    vals_by_row = {}
                    for c in written:
                        vals_by_row.setdefault(c.row, {})[c.col] = c.value
                    assert vals_by_row[2][6] == "Unloading"
                    assert vals_by_row[3][6] == "Not Opened"
                    st = sheets_sync.get_sync_status()
                    assert st["pending_writes"] == 0 and st["in_flight"] == 0 and st["last_error"] is None
            finally:
                sheets_sync._COALESCE_WINDOW_SEC = orig_window
                sheets_sync._invalidate_sheet_handles()
