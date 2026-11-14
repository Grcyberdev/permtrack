import os
import sys
import json
import tempfile
from unittest.mock import patch
import pytest

sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app
import scripts.sheets_sync as sheets_sync

def test_godown_atomic_save_and_note_persistence():
    with tempfile.TemporaryDirectory() as tmp_dir:
        with patch("automation_utils.get_data_dir", return_value=tmp_dir):
            recon_file = os.path.join(tmp_dir, "godown_reconciliation.json")
            
            # Initial state empty
            assert not os.path.exists(recon_file)
            
            # Save an entry with note
            from starlette.requests import Request
            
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
                
                # Check persisted file
                assert os.path.exists(recon_file)
                with open(recon_file, "r") as f:
                    saved = json.load(f)
                assert saved["20261114"]["godown_cases"] == 1250.5
                assert saved["20261114"]["note"] == "Physical recount: 5 cases damaged"
                
                # Update cases without changing note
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
    from unittest.mock import MagicMock
    
    with tempfile.TemporaryDirectory() as tmp_dir:
        with patch("automation_utils.get_data_dir", return_value=tmp_dir):
            mock_ws = MagicMock()
            mock_ws.get_all_values.return_value = [
                ["Date", "Supplier", "Truck Number", "Brand", "Cases", "Status", "Date Arrived", "Date Completed", "Target Sheet"],
                ["10-Nov-2026", "United Breweries", "AS01EC1234", "Kingfisher", "800", "Completed", "12-Nov-2026", "13-Nov-2026", "Sheet1"]
            ]
            mock_sh = MagicMock()
            mock_sh.worksheet.return_value = mock_ws
            mock_gc = MagicMock()
            mock_gc.open.return_value = mock_sh
            
            with patch("scripts.sheets_sync.get_gspread_client", return_value=mock_gc):
                with patch("scripts.sheets_sync.fetch_truck_endorsements", return_value={"status": "ok"}):
                    sheets_sync._update_truck_status_unlocked(
                        sheet_name="Sheet1",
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
            # Col 6 is Status, Col 7 is DateArrived, Col 8 is DateCompleted
            assert len(updated_cells) == 3
            status_cell = updated_cells[0]
            arrived_cell = updated_cells[1]
            completed_cell = updated_cells[2]
            
            assert status_cell.value == "Unloading"
            assert arrived_cell.value == "12-Nov-2026"
            assert completed_cell.value == "", "Reverting status to Unloading must clear date_completed"
