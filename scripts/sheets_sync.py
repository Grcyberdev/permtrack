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
    Returns cached data within 60s unless force=True.
    """
    global _TRUCK_CACHE, _TRUCK_CACHE_TIME
    now = time.time()
    cache_file = os.path.join(get_data_dir(), "truck_endorsements_cache.json")

    if not force and _TRUCK_CACHE is not None and (now - _TRUCK_CACHE_TIME < 60):
        return _TRUCK_CACHE

    if not force and os.path.exists(cache_file):
        try:
            mtime = os.path.getmtime(cache_file)
            if now - mtime < 60:
                with open(cache_file, "r", encoding="utf-8") as f:
                    data = json.load(f)
                _TRUCK_CACHE = data
                _TRUCK_CACHE_TIME = now
                return data
        except Exception:
            pass

    gc = get_gspread_client()
    sh = gc.open(SPREADSHEET_NAME)

    trucks = []
    warnings = []
    
    # 1. Fetch IMFL & Beer Endorsements
    try:
        ws_imfl = sh.worksheet(IMFL_SHEET_NAME)
        imfl_vals = ws_imfl.get_all_values()
        if len(imfl_vals) > 1:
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
                    "is_incident": is_incident,
                    "incident_note": incident_note
                })
    except Exception as e:
        warnings.append(f"IMFL/Beer Sheet: {e}")
        print(f"⚠️ Error fetching IMFL endorsements: {e}")

    # 2. Fetch Country Spirit Endorsements
    try:
        ws_cs = sh.worksheet(CS_SHEET_NAME)
        cs_vals = ws_cs.get_all_values()
        if len(cs_vals) > 1:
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
    supplier: Optional[str] = None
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
            supplier=supplier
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
    supplier: Optional[str] = None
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
    ws.update_cells(cells, value_input_option="USER_ENTERED")

    # Color mapping
    color_map = {
        "unloading": {"red": 1.0, "green": 0.949, "blue": 0.8},     # Soft Yellow #FFF2CC
        "not opened": {"red": 0.957, "green": 0.8, "blue": 0.8},    # Soft Red #F4CCCC
        "not arrived": {"red": 0.851, "green": 0.851, "blue": 0.851}, # Soft Grey #D9D9D9
        "completed": {"red": 0.851, "green": 0.918, "blue": 0.827}    # Soft Green #D9EAD3
    }
    bg_color = color_map.get(status_lower)
    if bg_color:
        try:
            ws.format(f"A{target_row}:I{target_row}", {"backgroundColor": bg_color})
        except Exception as e_color:
            print(f"⚠️ Color format warning: {e_color}")

    # Auto-sort sheet range A2:I<total> by Status (Col 6 Z-A gives Unloading -> Not Opened -> Not Arrived -> Completed)
    try:
        num_rows = len(all_vals)
        if num_rows > 2:
            ws.sort((6, 'des'), range=f"A2:I{num_rows}")
    except Exception as e_sort:
        print(f"⚠️ Auto-sort warning: {e_sort}")

    # Invalidate cache and fetch fresh
    _TRUCK_CACHE = None
    _TRUCK_CACHE_TIME = 0.0
    return fetch_truck_endorsements(force=True)

def sync_sales_sheet_from_permtrack() -> Dict[str, Any]:
    """
    Computes verified daily completed sales (Total, IMFL, Beer, CS) from PermTrack
    and synchronizes them into the 'Sales' tab of 'Liqour Stock Data'.
    Fixes truncated monthly SUM formulas and backfills missing category columns.
    """
    config_dir = get_data_dir()
    backup_files = glob.glob(os.path.join(config_dir, "backup_permits_*.json"))
    backup_files = [f for f in backup_files if "latest.json" not in f]

    by_date = {}
    for filepath in backup_files:
        basename = os.path.basename(filepath)
        ts = basename.replace("backup_permits_", "").replace(".json", "")
        date_key = ts.split("_")[0]
        if not date_key.isdigit() or len(date_key) != 8 or date_key < "20260101":
            continue
        try:
            mtime = os.path.getmtime(filepath)
        except:
            mtime = 0
        if date_key not in by_date or ts > by_date[date_key].get("ts", "") or (ts == by_date[date_key].get("ts", "") and mtime > by_date[date_key]["mtime"]):
            by_date[date_key] = {"filepath": filepath, "mtime": mtime, "ts": ts}

    # Aggregate daily completed sales
    daily_sales = {} # date_str ("1-Nov-2026") -> {total, imfl, beer, cs}

    # Classification helper
    beer_keywords = [
        "BEER", "LAGER", "KINGFISHER", "TUBORG", "CARLSBERG", "BUDWEISER",
        "HE MAN", "BIRA", "HEINEKEN", "FOSTER", "CORONA", "SIMBA", "HOEGAARDEN",
        "BRO CODE", "SIX FIELDS", "CAN", "DRAUGHT", "PILSNER"
    ]
    spirit_keywords = ["WHISKY", "WHISKEY", "RUM", "VODKA", "GIN", "BRANDY", "SCOTCH", "WINE", "JAMESON"]

    def get_rec_cat(item):
        b = (item.get("Bond Type") or "").upper().strip()
        c = (item.get("Category") or "").upper().strip()
        p = (item.get("Product Name") or "").upper().strip()
        if b == "CS" or "COUNTRY" in c or "MASTI" in p or "CS " in p or "RHINO" in p or "VERIFIED DISPATCH BALANCE" in p:
            return "CS"
        if any(re.search(r'\b' + sk + r'\b', p) for sk in spirit_keywords) or any(re.search(r'\b' + sk + r'\b', c) for sk in spirit_keywords):
            return "IMFL"
        if "BEER" in p or "BEER" in c or any(k in c or k in p for k in beer_keywords):
            return "BEER"
        return "IMFL"

    for dk, finfo in by_date.items():
        try:
            with open(finfo["filepath"], "r", encoding="utf-8") as f:
                recs = json.load(f) or []
            
            y, m, d = int(dk[:4]), int(dk[4:6]), int(dk[6:8])
            dt = datetime(y, m, d)
            month_abbr = dt.strftime("%b")
            formatted_date = f"{d}-{month_abbr}-{y}" # e.g. 1-Nov-2026
            
            tot_cases = 0.0
            imfl_cases = 0.0
            beer_cases = 0.0
            cs_cases = 0.0

            for r in recs:
                st = str(r.get("Status") or "").strip().upper()
                tp = str(r.get("Transit Pass") or "").strip().upper()
                if st != "COMPLETED" or not tp.startswith("TP"):
                    continue
                pname = str(r.get("Product Name") or "").upper()
                if "VERIFIED DISPATCH BALANCE" in pname:
                    continue

                c = float(r.get("Cases") or 0.0)
                cat = get_rec_cat(r)
                tot_cases += c
                if cat == "CS":
                    cs_cases += c
                elif cat == "BEER":
                    beer_cases += c
                else:
                    imfl_cases += c

            if tot_cases > 0:
                daily_sales[formatted_date] = {
                    "total": round(tot_cases, 2),
                    "imfl": round(imfl_cases, 2),
                    "beer": round(beer_cases, 2),
                    "cs": round(cs_cases, 2),
                    "date_key": dk
                }
        except Exception as e:
            print(f"⚠️ Error processing {dk} for sales sync: {e}")

    # Now open Sales sheet in Google Sheets
    gc = get_gspread_client()
    sh = gc.open(SPREADSHEET_NAME)
    ws_sales = sh.worksheet(SALES_SHEET_NAME)
    vals = ws_sales.get_all_values()
    formulas = ws_sales.get_all_values(value_render_option="FORMULA")

    cells_to_update = []
    synced_dates = []

    # Map dates to row index
    for idx, r in enumerate(vals, 1):
        if not r or not r[0]:
            continue
        date_str = r[0].strip()
        
        # Check if date matches a known operating date
        if date_str in daily_sales:
            ds = daily_sales[date_str]
            # Col C: Total Cases Sold (Col 3)
            # Col D: Total IMFL (Col 4)
            # Col E: Total Beer (Col 5)
            # Col F: Total CS (Col 6)
            cells_to_update.append(gspread.Cell(idx, 3, ds["total"]))
            cells_to_update.append(gspread.Cell(idx, 4, ds["imfl"]))
            cells_to_update.append(gspread.Cell(idx, 5, ds["beer"]))
            cells_to_update.append(gspread.Cell(idx, 6, ds["cs"]))
            synced_dates.append(date_str)

        # Fix "Janaury" typo
        if date_str.lower() == "janaury":
            cells_to_update.append(gspread.Cell(idx, 1, "January"))

        # Fix truncated Monthly SUM formulas
        if len(r) > 1 and r[1].strip().lower() == "total":
            # Find the starting row of this month block
            start_row = idx - 1
            while start_row > 1 and vals[start_row - 1][0] and (len(vals[start_row - 1]) <= 1 or vals[start_row - 1][1] not in ("Total", "Day", "")):
                start_row -= 1
            start_row += 1
            end_row = idx - 1
            
            if start_row <= end_row:
                correct_c_formula = f"=SUM(C{start_row}:C{end_row})"
                correct_d_formula = f"=SUM(D{start_row}:D{end_row})"
                correct_e_formula = f"=SUM(E{start_row}:E{end_row})"
                correct_f_formula = f"=SUM(F{start_row}:F{end_row})"

                cells_to_update.append(gspread.Cell(idx, 3, correct_c_formula))
                cells_to_update.append(gspread.Cell(idx, 4, correct_d_formula))
                cells_to_update.append(gspread.Cell(idx, 5, correct_e_formula))
                cells_to_update.append(gspread.Cell(idx, 6, correct_f_formula))

    if cells_to_update:
        print(f"📊 Pushing {len(cells_to_update)} updates to 'Sales' worksheet...")
        ws_sales.update_cells(cells_to_update, value_input_option="USER_ENTERED")
        print(f"✅ Successfully synced {len(synced_dates)} dates and fixed monthly formulas in 'Sales'.")

    return {
        "status": "success",
        "synced_dates_count": len(synced_dates),
        "synced_dates": synced_dates,
        "total_cells_updated": len(cells_to_update)
    }

if __name__ == "__main__":
    print("Testing sheets_sync.py...")
    res = fetch_truck_endorsements(force=True)
    print(f"Fetched {len(res['trucks'])} trucks. KPIs: {res['kpis']}")
    print("\nTesting Sales sync...")
    sales_res = sync_sales_sheet_from_permtrack()
    print("Sales sync result:", sales_res)
