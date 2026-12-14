#!/usr/bin/env python3
"""
Bidirectional Google Sheets Synchronization Engine for PermTrack
Connects PermTrack to "Liqour Stock Data" spreadsheet:
1. Truck Endorsements (IMFL & Beer) & Country Spirit Endorsements (CS)
2. Live status updating (Not Arrived -> Not Opened -> Unloading -> Completed) with auto-sort
3. Automated daily Sales tab synchronization & historical backfill from PermTrack backups
"""

import os
import sys
import json
import time
import glob
import re
import threading
import tempfile
from datetime import datetime, timezone, timedelta
from typing import Optional, Dict, Any, List, Tuple

import gspread
from google.oauth2.service_account import Credentials

IST = timezone(timedelta(hours=5, minutes=30))

def get_now_ist() -> datetime:
    return datetime.now(IST)

SPREADSHEET_NAME = "Liqour Stock Data"
IMFL_SHEET_NAME = "Truck Endorsements"
CS_SHEET_NAME = "Country Spirit Endorsements"
SALES_SHEET_NAME = "Sales"

SCOPES = [
    "https://spreadsheets.google.com/feeds",
    "https://www.googleapis.com/auth/spreadsheets",
    "https://www.googleapis.com/auth/drive"
]

_GSPREAD_CLIENT = None
_LAST_AUTH_TIME = 0.0
_SHEETS_LOCK = threading.RLock()

def get_service_account_credentials():
    """Locates service account credentials from env or local paths."""
    env_json = os.environ.get("GOOGLE_SERVICE_ACCOUNT_JSON")
    if env_json:
        env_json = env_json.strip()
        if env_json.startswith("{") and env_json.endswith("}"):
            info = json.loads(env_json)
            return Credentials.from_service_account_info(info, scopes=SCOPES)
        elif os.path.exists(env_json):
            return Credentials.from_service_account_file(env_json, scopes=SCOPES)

    possible_paths = [
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "../keys/liquorbond-service.json"),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "../config/liquorbond-service.json"),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "../../Liquor_Bond_Automation_VSCode/keys/liquorbond-service.json"),
        "keys/liquorbond-service.json",
        "config/liquorbond-service.json",
    ]
    for p in possible_paths:
        abs_p = os.path.abspath(p)
        if os.path.exists(abs_p):
            return Credentials.from_service_account_file(abs_p, scopes=SCOPES)

    return None

def get_gspread_client():
    global _GSPREAD_CLIENT, _LAST_AUTH_TIME
    with _SHEETS_LOCK:
        now = time.time()
        if _GSPREAD_CLIENT is not None and (now - _LAST_AUTH_TIME < 1800):
            return _GSPREAD_CLIENT

        creds = get_service_account_credentials()
        if not creds:
            raise ValueError("Google Service Account credentials not found.")

        _GSPREAD_CLIENT = gspread.authorize(creds)
        _LAST_AUTH_TIME = now
        return _GSPREAD_CLIENT

def get_data_dir():
    """Returns persistent data directory (/data on Fly.io, else config/)."""
    env_dir = os.environ.get("DATA_DIR")
    if env_dir and os.path.exists(env_dir) and os.path.isdir(env_dir):
        return env_dir
    if os.path.exists("/data") and os.path.isdir("/data"):
        return "/data"
    cfg = os.path.join(os.path.dirname(os.path.abspath(__file__)), "../config")
    os.makedirs(cfg, exist_ok=True)
    return os.path.abspath(cfg)

_TRUCK_CACHE = None
_TRUCK_CACHE_TIME = 0.0
_TRUCK_FRESH_TTL = 90.0
_TRUCK_STALE_TTL = 3600.0
_TRUCK_BG_REFRESHING = False
_TRUCK_BG_LOCK = threading.Lock()

def _trigger_bg_truck_refresh():
    """Spawns a single deduplicated background refresh thread for Stale-While-Revalidate."""
    global _TRUCK_BG_REFRESHING
    with _TRUCK_BG_LOCK:
        if _TRUCK_BG_REFRESHING:
            return
        _TRUCK_BG_REFRESHING = True

    def _worker():
        global _TRUCK_BG_REFRESHING
        try:
            fetch_truck_endorsements(force=True)
        except Exception as e:
            print(f"⚠️ Background truck refresh failed: {e}")
        finally:
            with _TRUCK_BG_LOCK:
                _TRUCK_BG_REFRESHING = False

    t = threading.Thread(target=_worker, daemon=True, name="trucks-swr-refresh")
    t.start()

def classify_truck_category(supplier: str, liquor_types: str, bifurcation: str, sheet_name: str) -> str:
    """Classifies a truck endorsement as CS, BEER, or IMFL."""
    if sheet_name == CS_SHEET_NAME:
        return "CS"
    
    liq = (liquor_types or "").upper()
    bif = (bifurcation or "").upper()
    sup = (supplier or "").upper()

    if "CS" in bif or "CA:" in bif or "MASTI" in liq or "RHINO" in liq:
        if "BEER" not in liq and "WHISKY" not in liq:
            return "CS"

    beer_keywords = [
        "BEER", "LAGER", "KINGFISHER", "TUBORG", "CARLSBERG", "BUDWEISER",
        "HE MAN", "BIRA", "HEINEKEN", "FOSTER", "CORONA", "SIMBA", "HOEGAARDEN",
        "BRO CODE", "SIX FIELDS", "CAN", "BOTTLE"
    ]
    
    # If all items are beers
    is_beer = any(k in liq for k in beer_keywords)
    spirit_keywords = ["WHISKY", "WHISKEY", "RUM", "VODKA", "GIN", "BRANDY", "SCOTCH", "WINE"]
    has_spirits = any(k in liq for k in spirit_keywords)

    if is_beer and not has_spirits:
        return "BEER"
    elif is_beer and has_spirits:
        return "IMFL" # Mixed truck classified under IMFL
    return "IMFL"

def fetch_truck_endorsements(force: bool = False) -> Dict[str, Any]:
    with _SHEETS_LOCK:
        return _fetch_truck_endorsements_unlocked(force=force)

def _fetch_truck_endorsements_unlocked(force: bool = False) -> Dict[str, Any]:
    """
    Fetches all truck endorsements from 'Truck Endorsements' (IMFL/Beer)
    and 'Country Spirit Endorsements' (CS).
    Uses Stale-While-Revalidate:
    - Fresh (<90s): instant return from memory or disk cache.
    - Stale (90s..3600s): instant return + single background refresh thread.
    - Force=True or expired/missing: synchronous Google Sheets batch fetch.
    """
    global _TRUCK_CACHE, _TRUCK_CACHE_TIME
    now = time.time()
    cache_file = os.path.join(get_data_dir(), "truck_endorsements_cache.json")

    if not force and _TRUCK_CACHE is not None:
        age = now - _TRUCK_CACHE_TIME
        if age < _TRUCK_FRESH_TTL:
            return _TRUCK_CACHE
        if age < _TRUCK_STALE_TTL:
            _trigger_bg_truck_refresh()
            return _TRUCK_CACHE

    if not force and os.path.exists(cache_file):
        try:
            mtime = os.path.getmtime(cache_file)
            file_age = now - mtime
            if file_age < _TRUCK_STALE_TTL:
                with open(cache_file, "r", encoding="utf-8") as f:
                    data = json.load(f)
                _TRUCK_CACHE = data
                _TRUCK_CACHE_TIME = mtime
                if file_age >= _TRUCK_FRESH_TTL:
                    _trigger_bg_truck_refresh()
                return data
        except Exception:
            pass

    gc = get_gspread_client()
    sh = gc.open(SPREADSHEET_NAME)

    trucks = []
    warnings = []
    imfl_vals = None
    cs_vals = None

    # Single roundtrip batch fetch for both sheets (A:M covers PermitNumber/PassNumber cols too)
    try:
        batch_res = sh.values_batch_get([
            f"'{IMFL_SHEET_NAME}'!A:M",
            f"'{CS_SHEET_NAME}'!A:M"
        ])
        ranges = batch_res.get("valueRanges", [])
        if len(ranges) >= 1:
            imfl_vals = ranges[0].get("values", [])
        if len(ranges) >= 2:
            cs_vals = ranges[1].get("values", [])
    except Exception:
        imfl_vals = None
        cs_vals = None

    def _detect_doc_cols(header_row):
        permit_idx, pass_idx = 9, 10
        if header_row:
            for i, h in enumerate(header_row):
                norm = re.sub(r'[^a-z0-9]', '', str(h).lower())
                if norm in ("permitnumber", "permitno", "permit", "importpermit", "importpermitno"):
                    permit_idx = i
                elif norm in ("passnumber", "passno", "pass", "transitpass", "transportpass", "transportpassno"):
                    pass_idx = i
        return permit_idx, pass_idx
    
    # 1. Fetch IMFL & Beer Endorsements
    try:
        if imfl_vals is None:
            ws_imfl = sh.worksheet(IMFL_SHEET_NAME)
            imfl_vals = ws_imfl.get_all_values()
        if len(imfl_vals) > 1:
            imfl_permit_idx, imfl_pass_idx = _detect_doc_cols(imfl_vals[0])
            for idx, r in enumerate(imfl_vals[1:], 2):
                if not r or not any(r):
                    continue
                date_end = r[0].strip() if len(r) > 0 else ""
                supplier = r[1].strip() if len(r) > 1 else ""
                truck_no = r[2].strip() if len(r) > 2 else ""
                liq_types = r[3].strip() if len(r) > 3 else ""
                qty_str = r[4].strip() if len(r) > 4 else "0"
                status = r[5].strip() if len(r) > 5 else "Not Arrived"
                date_arr = r[6].strip() if len(r) > 6 else ""
                date_comp = r[7].strip() if len(r) > 7 else ""
                bifurcation = r[8].strip() if len(r) > 8 else ""
                permit_no = r[imfl_permit_idx].strip() if len(r) > imfl_permit_idx else ""
                pass_no = r[imfl_pass_idx].strip() if len(r) > imfl_pass_idx else ""

                if not truck_no or not date_end:
                    continue

                try:
                    cases = int(qty_str.replace(',', ''))
                except:
                    cases = 0

                cat = classify_truck_category(supplier, liq_types, bifurcation, IMFL_SHEET_NAME)
                
                # Incident detection: status is Not Arrived but DateArrived has an incident note
                is_incident = False
                incident_note = ""
                if status.lower() == "not arrived" and date_arr:
                    # check if date_arr is NOT a date format
                    is_date = bool(re.search(r'\d{1,2}[-/][A-Za-z0-9]{3}[-/]\d{2,4}', date_arr))
                    if not is_date:
                        is_incident = True
                        incident_note = date_arr

                safe_truck_id = re.sub(r'[^A-Za-z0-9_-]', '_', truck_no)
                trucks.append({
                    "id": f"imfl_{idx}_{safe_truck_id}",
                    "row_index": idx,
                    "sheet_name": IMFL_SHEET_NAME,
                    "bond_type": "IMFL",
                    "category": cat,
                    "endorsement_date": date_end,
                    "supplier": supplier,
                    "truck_number": truck_no,
                    "liquor_types": liq_types,
                    "total_quantity": cases,
                    "status": status,
                    "date_arrived": date_arr,
                    "date_completed": date_comp,
                    "bifurcation": bifurcation,
                    "permit_number": permit_no,
                    "pass_number": pass_no,
                    "is_incident": is_incident,
                    "incident_note": incident_note
                })
    except Exception as e:
        warnings.append(f"IMFL/Beer Sheet: {e}")
        print(f"⚠️ Error fetching IMFL endorsements: {e}")

    # 2. Fetch Country Spirit Endorsements
    try:
        if cs_vals is None:
            ws_cs = sh.worksheet(CS_SHEET_NAME)
            cs_vals = ws_cs.get_all_values()
        if len(cs_vals) > 1:
            cs_permit_idx, cs_pass_idx = _detect_doc_cols(cs_vals[0])
            for idx, r in enumerate(cs_vals[1:], 2):
                if not r or not any(r):
                    continue
                date_end = r[0].strip() if len(r) > 0 else ""
                supplier = r[1].strip() if len(r) > 1 else ""
                truck_no = r[2].strip() if len(r) > 2 else ""
                liq_types = r[3].strip() if len(r) > 3 else ""
                qty_str = r[4].strip() if len(r) > 4 else "0"
                status = r[5].strip() if len(r) > 5 else "Not Arrived"
                date_arr = r[6].strip() if len(r) > 6 else ""
                date_comp = r[7].strip() if len(r) > 7 else ""
                bifurcation = r[8].strip() if len(r) > 8 else ""
                permit_no = r[cs_permit_idx].strip() if len(r) > cs_permit_idx else ""
                pass_no = r[cs_pass_idx].strip() if len(r) > cs_pass_idx else ""

                if not truck_no or not date_end:
                    continue

                try:
                    cases = int(qty_str.replace(',', ''))
                except:
                    cases = 0

                is_incident = False
                incident_note = ""
                if status.lower() == "not arrived" and date_arr:
                    is_date = bool(re.search(r'\d{1,2}[-/][A-Za-z0-9]{3}[-/]\d{2,4}', date_arr))
                    if not is_date:
                        is_incident = True
                        incident_note = date_arr

                safe_truck_id = re.sub(r'[^A-Za-z0-9_-]', '_', truck_no)
                trucks.append({
                    "id": f"cs_{idx}_{safe_truck_id}",
                    "row_index": idx,
                    "sheet_name": CS_SHEET_NAME,
                    "bond_type": "CS",
                    "category": "CS",
                    "endorsement_date": date_end,
                    "supplier": supplier,
                    "truck_number": truck_no,
                    "liquor_types": liq_types,
                    "total_quantity": cases,
                    "status": status,
                    "date_arrived": date_arr,
                    "date_completed": date_comp,
                    "bifurcation": bifurcation,
                    "permit_number": permit_no,
                    "pass_number": pass_no,
                    "is_incident": is_incident,
                    "incident_note": incident_note
                })
    except Exception as e:
        warnings.append(f"Country Spirit Sheet: {e}")
        print(f"⚠️ Error fetching CS endorsements: {e}")

    # Canonical Sort: Status Z-A (Unloading -> Not Opened -> Not Arrived -> Completed),
    # then DateArrived Z-A, then Endorsement Date Z-A
    status_rank = {
        "UNLOADING": 4,
        "NOT OPENED": 3,
        "NOT ARRIVED": 2,
        "COMPLETED": 1
    }

    def parse_dt(s):
        if not s: return 0
        for fmt in ("%d-%b-%Y", "%d-%m-%Y", "%Y-%m-%d"):
            try:
                return datetime.strptime(s.strip(), fmt).timestamp()
            except: pass
        return 0

    def truck_sort_key(t):
        st = t["status"].strip().upper()
        rank = status_rank.get(st, 0)
        # Incident notes sort above blank date_arrived in Not Arrived
        arr_ts = parse_dt(t["date_arrived"])
        if t["is_incident"]:
            arr_ts = 9999999999 # Top of Not Arrived section
        end_ts = parse_dt(t["endorsement_date"])
        return (rank, arr_ts, end_ts)

    trucks.sort(key=truck_sort_key, reverse=True)

    # Compute KPI metrics
    unloading_trucks = [t for t in trucks if t["status"].lower() == "unloading"]
    not_opened_trucks = [t for t in trucks if t["status"].lower() == "not opened"]
    in_transit_trucks = [t for t in trucks if t["status"].lower() == "not arrived" and not t["is_incident"]]
    incident_trucks = [t for t in trucks if t["is_incident"]]
    completed_trucks = [t for t in trucks if t["status"].lower() == "completed"]

    kpis = {
        "unloading_count": len(unloading_trucks),
        "unloading_cases": sum(t["total_quantity"] for t in unloading_trucks),
        "not_opened_count": len(not_opened_trucks),
        "not_opened_cases": sum(t["total_quantity"] for t in not_opened_trucks),
        "in_transit_count": len(in_transit_trucks),
        "in_transit_cases": sum(t["total_quantity"] for t in in_transit_trucks),
        "incident_count": len(incident_trucks),
        "incident_cases": sum(t["total_quantity"] for t in incident_trucks),
        "completed_count": len(completed_trucks),
        "completed_cases": sum(t["total_quantity"] for t in completed_trucks),
        "total_trucks": len(trucks)
    }

    payload = {
        "status": "success",
        "last_updated": get_now_ist().strftime("%d-%b-%Y, %I:%M %p"),
        "cached_at": now,
        "warnings": warnings,
        "kpis": kpis,
        "trucks": trucks
    }

    _TRUCK_CACHE = payload
    _TRUCK_CACHE_TIME = now

    try:
        cache_dir = os.path.dirname(os.path.abspath(cache_file))
        os.makedirs(cache_dir, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(dir=cache_dir, prefix=".tmp_trucks_", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
            os.replace(tmp_path, cache_file)
        except Exception:
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except Exception:
                    pass
            raise
    except Exception:
        pass

    return payload

def update_truck_status(
    sheet_name: str,
    truck_number: str,
    endorsement_date: str,
    new_status: str,
    date_arrived: Optional[str] = None,
    date_completed: Optional[str] = None,
    incident_note: Optional[str] = None,
    row_index: Optional[int] = None,
    supplier: Optional[str] = None,
    permit_number: Optional[str] = None,
    pass_number: Optional[str] = None
) -> Dict[str, Any]:
    with _SHEETS_LOCK:
        return _update_truck_status_unlocked(
            sheet_name=sheet_name,
            truck_number=truck_number,
            endorsement_date=endorsement_date,
            new_status=new_status,
            date_arrived=date_arrived,
            date_completed=date_completed,
            incident_note=incident_note,
            row_index=row_index,
            supplier=supplier,
            permit_number=permit_number,
            pass_number=pass_number
        )

def _update_truck_status_unlocked(
    sheet_name: str,
    truck_number: str,
    endorsement_date: str,
    new_status: str,
    date_arrived: Optional[str] = None,
    date_completed: Optional[str] = None,
    incident_note: Optional[str] = None,
    row_index: Optional[int] = None,
    supplier: Optional[str] = None,
    permit_number: Optional[str] = None,
    pass_number: Optional[str] = None
) -> Dict[str, Any]:
    """
    Updates truck status in Google Sheet with 1-tap workflow:
    - Auto-stamps DateArrived / DateCompleted in IST
    - Applies background row color
    - Automatically re-sorts sheet (Status Z-A)
    - Updates local cache
    """
    global _TRUCK_CACHE, _TRUCK_CACHE_TIME
    gc = get_gspread_client()
    sh = gc.open(SPREADSHEET_NAME)
    ws = sh.worksheet(sheet_name)
    all_vals = ws.get_all_values()

    now_ist = get_now_ist()
    today_str = f"{now_ist.day}-{now_ist.strftime('%b-%Y')}" # e.g. 14-Nov-2026

    # Normalize target truck and date
    clean_truck = "".join(truck_number.split()).upper()
    target_row = None

    # 1. Try row_index if provided and valid
    if row_index is not None and isinstance(row_index, int) and 1 < row_index <= len(all_vals):
        r_candidate = all_vals[row_index - 1]
        if len(r_candidate) > 2:
            r_truck = "".join(r_candidate[2].split()).upper()
            if r_truck == clean_truck:
                target_row = row_index

    # 2. Fallback to scanning rows
    if not target_row:
        candidates = []
        for idx, r in enumerate(all_vals[1:], 2):
            if len(r) > 2:
                r_truck = "".join(r[2].split()).upper()
                r_date = r[0].strip()
                r_sup = r[1].strip() if len(r) > 1 else ""
                if r_truck == clean_truck and (r_date == endorsement_date or not endorsement_date):
                    candidates.append((idx, r_sup))
        
        if candidates:
            if supplier:
                clean_sup = supplier.strip().lower()
                sup_matches = [c[0] for c in candidates if clean_sup in c[1].lower() or c[1].lower() in clean_sup]
                target_row = sup_matches[0] if sup_matches else candidates[0][0]
            else:
                target_row = candidates[0][0]

    if not target_row:
        raise ValueError(f"Truck {truck_number} on {endorsement_date} not found in '{sheet_name}'.")

    # Current cell values
    current_status = all_vals[target_row - 1][5] if len(all_vals[target_row - 1]) > 5 else ""
    current_arrived = all_vals[target_row - 1][6] if len(all_vals[target_row - 1]) > 6 else ""
    current_completed = all_vals[target_row - 1][7] if len(all_vals[target_row - 1]) > 7 else ""

    status_clean = new_status.strip()
    status_lower = status_clean.lower()

    if status_lower in ("not opened", "unloading"):
        final_arrived = date_arrived or current_arrived or today_str
        final_completed = date_completed or ""
    elif status_lower == "completed":
        final_completed = date_completed or today_str
        final_arrived = date_arrived or current_arrived or today_str
    elif status_lower == "not arrived":
        final_arrived = incident_note if incident_note else ""
        final_completed = ""
    else:
        final_arrived = date_arrived or current_arrived
        final_completed = date_completed or ""

    # Cells to update: Col 6 (Status), Col 7 (DateArrived), Col 8 (DateCompleted)
    cells = [
        gspread.Cell(target_row, 6, status_clean),
        gspread.Cell(target_row, 7, final_arrived),
        gspread.Cell(target_row, 8, final_completed)
    ]

    # Detect or assign PermitNumber (Col 10 / J) and PassNumber (Col 11 / K)
    header_row = all_vals[0] if all_vals else []
    permit_col = 10
    pass_col = 11
    has_permit_hdr = False
    has_pass_hdr = False
    for i, h in enumerate(header_row):
        norm = re.sub(r'[^a-z0-9]', '', str(h).lower())
        if norm in ("permitnumber", "permitno", "permit", "importpermit", "importpermitno"):
            permit_col = i + 1
            has_permit_hdr = True
        elif norm in ("passnumber", "passno", "pass", "transitpass", "transportpass", "transportpassno"):
            pass_col = i + 1
            has_pass_hdr = True

    if permit_number is not None:
        if not has_permit_hdr:
            cells.append(gspread.Cell(1, permit_col, "PermitNumber"))
        cells.append(gspread.Cell(target_row, permit_col, str(permit_number).strip()))

    if pass_number is not None:
        if not has_pass_hdr:
            cells.append(gspread.Cell(1, pass_col, "PassNumber"))
        cells.append(gspread.Cell(target_row, pass_col, str(pass_number).strip()))

    ws.update_cells(cells, value_input_option="USER_ENTERED")

    max_col_idx = max(9, len(header_row), permit_col if (has_permit_hdr or permit_number is not None) else 9, pass_col if (has_pass_hdr or pass_number is not None) else 9)

    # Clear any static backgroundColor so Google Sheets Conditional Formatting drives row colors dynamically
    try:
        sh.batch_update({
            "requests": [{
                "repeatCell": {
                    "range": {
                        "sheetId": ws.id,
                        "startRowIndex": target_row - 1,
                        "endRowIndex": target_row,
                        "startColumnIndex": 0,
                        "endColumnIndex": max_col_idx
                    },
                    "cell": {"userEnteredFormat": {}},
                    "fields": "userEnteredFormat.backgroundColor"
                }
            }]
        })
    except Exception as e_color:
        print(f"⚠️ Color clear warning: {e_color}")

    # Auto-sort sheet range A2:<end_col><total> by Status Z-A, DateArrived Z-A, DateofEndorsement Z-A
    try:
        num_rows = len(all_vals)
        if num_rows > 2:
            end_col_letter = gspread.utils.rowcol_to_a1(1, max_col_idx).rstrip("0123456789")
            ws.sort((6, 'des'), (7, 'des'), (1, 'des'), range=f"A2:{end_col_letter}{num_rows}")
    except Exception as e_sort:
        print(f"⚠️ Auto-sort warning: {e_sort}")

    # Invalidate cache and fetch fresh
    _TRUCK_CACHE = None
    _TRUCK_CACHE_TIME = 0.0
    return fetch_truck_endorsements(force=True)

if __name__ == "__main__":
    print("Testing sheets_sync.py...")
    res = fetch_truck_endorsements(force=True)
    print(f"Fetched {len(res['trucks'])} trucks. KPIs: {res['kpis']}")
