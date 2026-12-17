#!/usr/bin/env python3
"""
Bidirectional Google Sheets Synchronization Engine for PermTrack
Connects PermTrack to "Liqour Stock Data" spreadsheet:
1. Truck Endorsements (IMFL & Beer) & Country Spirit Endorsements (CS)
2. Full CRUD + batch status updates with stable deterministic IDs, canonical status normalization,
   non-destructive notes/incidents (Col L + local atomic truck_ops_meta.json), and fast single-sheet cache refresh.
3. Backward-compatible with external Autoliq automations and /api/webhook/upload-trucks.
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

def format_ist_date(dt: Optional[datetime] = None) -> str:
    d = dt or get_now_ist()
    return f"{d.day}-{d.strftime('%b-%Y')}"

def normalize_date_key(date_str: Optional[str]) -> str:
    """Converts common date strings into YYYYMMDD for stable IDs and sorting."""
    if not date_str:
        return "00000000"
    s = str(date_str).strip()
    if not s:
        return "00000000"
    for fmt in ("%d-%b-%Y", "%d-%m-%Y", "%Y-%m-%d", "%d/%m/%Y", "%d-%b-%y", "%Y%m%d"):
        try:
            return datetime.strptime(s, fmt).strftime("%Y%m%d")
        except ValueError:
            continue
    digits = re.sub(r'[^0-9]', '', s)
    return digits[:8] if len(digits) >= 8 else re.sub(r'[^A-Za-z0-9]', '', s).lower()[:12] or "00000000"

def format_sheet_date(date_str: Optional[str]) -> str:
    """Formats YYYY-MM-DD or flexible date input into canonical DD-Mon-YYYY (e.g. 16-Dec-2026)."""
    if not date_str:
        return ""
    s = str(date_str).strip()
    if not s:
        return ""
    for fmt in ("%Y-%m-%d", "%d-%b-%Y", "%d-%m-%Y", "%d/%m/%Y", "%d-%b-%y"):
        try:
            dt = datetime.strptime(s, fmt)
            return f"{dt.day}-{dt.strftime('%b-%Y')}"
        except ValueError:
            continue
    return s

def normalize_truck_status(status: Optional[str]) -> str:
    """Normalizes any status casing/alias to canonical Google Sheet values."""
    raw = str(status or "").strip().lower()
    if raw in ("completed", "done", "unloaded"):
        return "Completed"
    if raw in ("unloading", "in bay", "bay"):
        return "Unloading"
    if raw in ("not opened", "at gate", "arrived", "gate"):
        return "Not Opened"
    if raw in ("not arrived", "in transit", "transit", "en route", ""):
        return "Not Arrived"
    return str(status).strip()

def normalize_truck_plate(truck_number: Optional[str]) -> str:
    return re.sub(r'[^A-Z0-9]', '', str(truck_number or "").upper())

def make_truck_id(
    sheet_name: str,
    endorsement_date: str,
    truck_number: str,
    supplier: str = "",
    occurrence: int = 1
) -> str:
    """
    Stable deterministic truck ID immune to Google Sheet row re-sorting.
    Disambiguates identical same-day multi-trip trucks with __2, __3, etc.
    """
    sheet_tag = "cs" if str(sheet_name or "").strip().lower() == CS_SHEET_NAME.lower() else "imfl"
    d_key = normalize_date_key(endorsement_date)
    plate = normalize_truck_plate(truck_number) or "UNKNOWN"
    sup = re.sub(r'[^a-z0-9]', '', str(supplier or "").lower())[:20] or "sup"
    base = f"{sheet_tag}__{d_key}__{plate}__{sup}"
    return base if occurrence <= 1 else f"{base}__{occurrence}"

SPREADSHEET_NAME = "Liqour Stock Data"
IMFL_SHEET_NAME = "Truck Endorsements"
CS_SHEET_NAME = "Country Spirit Endorsements"
SALES_SHEET_NAME = "Sales"
OPS_META_FILENAME = "truck_ops_meta.json"

SCOPES = [
    "https://spreadsheets.google.com/feeds",
    "https://www.googleapis.com/auth/spreadsheets",
    "https://www.googleapis.com/auth/drive"
]

_GSPREAD_CLIENT = None
_LAST_AUTH_TIME = 0.0
_CACHED_SPREADSHEET = None
_CACHED_SPREADSHEET_TIME = 0.0
_CACHED_WORKSHEETS: Dict[str, Any] = {}
_SHEETS_LOCK = threading.RLock()

# Coalescing write-behind queue for instant (<15ms) status transitions
_SYNC_QUEUE_LOCK = threading.Lock()
_SYNC_QUEUE_COND = threading.Condition(_SYNC_QUEUE_LOCK)
_PENDING_SHEET_OPS: Dict[str, Dict[str, Any]] = {}
_SYNC_IN_FLIGHT_COUNT = 0
_SYNC_LAST_ERROR: Optional[str] = None
_SYNC_LAST_FLUSHED_AT: Optional[float] = None
_SYNC_FORCE_FLUSH = False
_SYNC_WORKER_THREAD: Optional[threading.Thread] = None
_COALESCE_WINDOW_SEC = 0.35

def _invalidate_sheet_handles() -> None:
    global _CACHED_SPREADSHEET, _CACHED_SPREADSHEET_TIME, _CACHED_WORKSHEETS
    _CACHED_SPREADSHEET = None
    _CACHED_SPREADSHEET_TIME = 0.0
    _CACHED_WORKSHEETS = {}

def _open_spreadsheet_cached():
    global _CACHED_SPREADSHEET, _CACHED_SPREADSHEET_TIME
    now = time.time()
    if _CACHED_SPREADSHEET is not None and (now - _CACHED_SPREADSHEET_TIME < 600):
        return _CACHED_SPREADSHEET
    gc = get_gspread_client()
    _CACHED_SPREADSHEET = gc.open(SPREADSHEET_NAME)
    _CACHED_SPREADSHEET_TIME = now
    _CACHED_WORKSHEETS.clear()
    return _CACHED_SPREADSHEET

def _get_worksheet_cached(sh, sheet_name: str):
    ws = _CACHED_WORKSHEETS.get(sheet_name)
    if ws is not None:
        return ws
    ws = sh.worksheet(sheet_name)
    _CACHED_WORKSHEETS[sheet_name] = ws
    return ws

def get_sync_status() -> Dict[str, Any]:
    with _SYNC_QUEUE_LOCK:
        return {
            "pending_writes": len(_PENDING_SHEET_OPS),
            "in_flight": _SYNC_IN_FLIGHT_COUNT,
            "last_error": _SYNC_LAST_ERROR,
            "last_flushed_at": _SYNC_LAST_FLUSHED_AT
        }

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

def _atomic_write_json(filepath: str, data: Any) -> None:
    target_dir = os.path.dirname(os.path.abspath(filepath))
    os.makedirs(target_dir, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(dir=target_dir, prefix=".tmp_trucks_", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
        os.replace(tmp_path, filepath)
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except Exception:
                pass
        raise

def _get_ops_meta_path() -> str:
    return os.path.join(get_data_dir(), OPS_META_FILENAME)

def load_truck_ops_meta() -> Dict[str, Dict[str, Any]]:
    path = _get_ops_meta_path()
    if not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}

def _save_truck_ops_meta_map(meta_map: Dict[str, Dict[str, Any]]) -> None:
    _atomic_write_json(_get_ops_meta_path(), meta_map)

def _append_audit_entry(entry: Dict[str, Any], action: str, user_name: str = "") -> None:
    log = list(entry.get("audit_log") or [])
    log.insert(0, {
        "ts": get_now_ist().strftime("%d-%b, %I:%M %p"),
        "user": (user_name or "Operator").strip(),
        "action": action.strip()
    })
    entry["audit_log"] = log[:10]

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

    if "CS" in bif or "CA:" in bif or "MASTI" in liq or "RHINO" in liq:
        if "BEER" not in liq and "WHISKY" not in liq:
            return "CS"

    beer_keywords = [
        "BEER", "LAGER", "KINGFISHER", "TUBORG", "CARLSBERG", "BUDWEISER",
        "HE MAN", "BIRA", "HEINEKEN", "FOSTER", "CORONA", "SIMBA", "HOEGAARDEN",
        "BRO CODE", "SIX FIELDS", "CAN", "BOTTLE"
    ]

    is_beer = any(k in liq for k in beer_keywords)
    spirit_keywords = ["WHISKY", "WHISKEY", "RUM", "VODKA", "GIN", "BRANDY", "SCOTCH", "WINE"]
    has_spirits = any(k in liq for k in spirit_keywords)

    if is_beer and not has_spirits:
        return "BEER"
    elif is_beer and has_spirits:
        return "IMFL"
    return "IMFL"

def _detect_extended_cols(header_row: List[str]) -> Tuple[int, int, int, bool, bool, bool]:
    """
    Detects 0-based column indices for PermitNumber (Col J/9), PassNumber (Col K/10),
    and Notes (Col L/11), along with whether explicit headers exist.
    """
    permit_idx, pass_idx, notes_idx = 9, 10, 11
    has_permit, has_pass, has_notes = False, False, False
    if header_row:
        for i, h in enumerate(header_row):
            norm = re.sub(r'[^a-z0-9]', '', str(h).lower())
            if norm in ("permitnumber", "permitno", "permit", "importpermit", "importpermitno"):
                permit_idx = i
                has_permit = True
            elif norm in ("passnumber", "passno", "pass", "transitpass", "transportpass", "transportpassno"):
                pass_idx = i
                has_pass = True
            elif norm in ("notes", "note", "yardnotes", "remarks", "incidentnote", "incident"):
                notes_idx = i
                has_notes = True
    return permit_idx, pass_idx, notes_idx, has_permit, has_pass, has_notes

def _is_date_like(val: str) -> bool:
    s = str(val or "").strip()
    if not s:
        return False
    return bool(re.search(r'\d{1,2}[-/][A-Za-z0-9]{2,3}[-/]\d{2,4}', s) or re.match(r'^\d{4}-\d{2}-\d{2}$', s))

def _parse_sheet_rows(values: List[List[str]], sheet_name: str) -> List[Dict[str, Any]]:
    """Parses raw Google Sheet rows for one worksheet into normalized truck objects."""
    if not values or len(values) <= 1:
        return []

    is_cs = (sheet_name == CS_SHEET_NAME)
    permit_idx, pass_idx, notes_idx, _, _, _ = _detect_extended_cols(values[0])
    occurrence_counter: Dict[str, int] = {}
    parsed: List[Dict[str, Any]] = []

    for idx, r in enumerate(values[1:], 2):
        if not r or not any(str(c).strip() for c in r):
            continue
        date_end = r[0].strip() if len(r) > 0 else ""
        supplier = r[1].strip() if len(r) > 1 else ""
        truck_no = r[2].strip() if len(r) > 2 else ""
        liq_types = r[3].strip() if len(r) > 3 else ""
        qty_str = r[4].strip() if len(r) > 4 else "0"
        raw_status = r[5].strip() if len(r) > 5 else "Not Arrived"
        status = normalize_truck_status(raw_status)
        date_arr = r[6].strip() if len(r) > 6 else ""
        date_comp = r[7].strip() if len(r) > 7 else ""
        bifurcation = r[8].strip() if len(r) > 8 else ""
        permit_no = r[permit_idx].strip() if len(r) > permit_idx else ""
        pass_no = r[pass_idx].strip() if len(r) > pass_idx else ""
        sheet_notes = r[notes_idx].strip() if len(r) > notes_idx else ""

        if not truck_no or not date_end:
            continue

        try:
            cases = int(float(qty_str.replace(',', '')))
        except Exception:
            cases = 0

        cat = "CS" if is_cs else classify_truck_category(supplier, liq_types, bifurcation, sheet_name)

        # Legacy Sheet incident compatibility: status == "Not Arrived" with non-date text in Col 7 (DateArrived)
        is_incident = False
        incident_note = ""
        if status.lower() == "not arrived" and date_arr and not _is_date_like(date_arr):
            is_incident = True
            incident_note = date_arr

        base_id = make_truck_id(sheet_name, date_end, truck_no, supplier, occurrence=1)
        occ = occurrence_counter.get(base_id, 0) + 1
        occurrence_counter[base_id] = occ
        truck_id = make_truck_id(sheet_name, date_end, truck_no, supplier, occurrence=occ)

        parsed.append({
            "id": truck_id,
            "row_index": idx,
            "sheet_name": sheet_name,
            "bond_type": "CS" if is_cs else "IMFL",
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
            "sheet_notes": sheet_notes,
            "yard_notes": sheet_notes,
            "bay": "",
            "driver_phone": "",
            "received_cases": None,
            "breakage_cases": None,
            "has_shortage": False,
            "audit_log": [],
            "is_incident": is_incident,
            "incident_note": incident_note,
            "legacy_incident": is_incident
        })

    return parsed

def _apply_ops_meta_to_truck(t: Dict[str, Any], meta: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Merges local yard operations metadata into a truck dict non-destructively."""
    sheet_notes = str(t.get("sheet_notes") or "").strip()
    legacy_inc = bool(t.get("legacy_incident"))
    legacy_note = str(t.get("incident_note") or "").strip() if legacy_inc else ""

    if not meta:
        t["bay"] = ""
        t["driver_phone"] = ""
        t["received_cases"] = None
        t["breakage_cases"] = None
        t["yard_notes"] = sheet_notes
        t["audit_log"] = []
        t["is_incident"] = legacy_inc
        t["incident_note"] = legacy_note
        t["has_shortage"] = False
        return t

    t["bay"] = str(meta.get("bay") or "").strip()
    t["driver_phone"] = str(meta.get("driver_phone") or "").strip()

    rec_val = meta.get("received_cases")
    brk_val = meta.get("breakage_cases")
    t["received_cases"] = int(rec_val) if rec_val not in (None, "") else None
    t["breakage_cases"] = int(brk_val) if brk_val not in (None, "") else None

    meta_yard_notes = str(meta.get("yard_notes") or "").strip()
    t["yard_notes"] = meta_yard_notes if "yard_notes" in meta else sheet_notes

    if "is_incident" in meta:
        t["is_incident"] = bool(meta.get("is_incident"))
        t["incident_note"] = str(meta.get("incident_note") or "").strip()
    else:
        t["is_incident"] = legacy_inc
        t["incident_note"] = legacy_note

    if t["is_incident"] and not t["incident_note"]:
        t["incident_note"] = t["yard_notes"] or "Hold / Exception flagged"

    t["audit_log"] = list(meta.get("audit_log") or [])[:10]

    qty = int(t.get("total_quantity") or 0)
    t["has_shortage"] = bool(
        (t["breakage_cases"] is not None and t["breakage_cases"] > 0) or
        (t["received_cases"] is not None and qty > 0 and t["received_cases"] < qty)
    )
    return t

def _finalize_trucks_payload(trucks: List[Dict[str, Any]], warnings: List[str], ops_meta: Optional[Dict[str, Dict[str, Any]]] = None) -> Dict[str, Any]:
    """Merges ops_meta, sorts canonically, computes KPIs, and returns full API payload."""
    meta_map = ops_meta if ops_meta is not None else load_truck_ops_meta()
    for t in trucks:
        _apply_ops_meta_to_truck(t, meta_map.get(t["id"]))

    status_rank = {
        "UNLOADING": 4,
        "NOT OPENED": 3,
        "NOT ARRIVED": 2,
        "COMPLETED": 1
    }

    def parse_dt(s):
        if not s:
            return 0
        for fmt in ("%d-%b-%Y", "%d-%m-%Y", "%Y-%m-%d", "%d/%m/%Y"):
            try:
                return datetime.strptime(str(s).strip(), fmt).timestamp()
            except Exception:
                pass
        return 0

    def truck_sort_key(t):
        st = normalize_truck_status(t.get("status")).upper()
        rank = status_rank.get(st, 0)
        arr_ts = parse_dt(t.get("date_arrived"))
        if t.get("is_incident") and st == "NOT ARRIVED":
            arr_ts = 9999999999
        end_ts = parse_dt(t.get("endorsement_date"))
        return (rank, arr_ts, end_ts)

    trucks.sort(key=truck_sort_key, reverse=True)

    today_key = get_now_ist().strftime("%Y%m%d")

    unloading_trucks = [t for t in trucks if t["status"].lower() == "unloading"]
    not_opened_trucks = [t for t in trucks if t["status"].lower() == "not opened"]
    in_transit_trucks = [t for t in trucks if t["status"].lower() == "not arrived" and not t["is_incident"]]
    incident_trucks = [t for t in trucks if t["is_incident"]]
    completed_trucks = [t for t in trucks if t["status"].lower() == "completed"]
    completed_today = [
        t for t in completed_trucks
        if normalize_date_key(t.get("date_completed")) == today_key
    ]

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
        "completed_today_count": len(completed_today),
        "completed_today_cases": sum(t["total_quantity"] for t in completed_today),
        "total_trucks": len(trucks)
    }

    now = time.time()
    return {
        "status": "success",
        "last_updated": get_now_ist().strftime("%d-%b-%Y, %I:%M %p"),
        "cached_at": now,
        "warnings": warnings,
        "sync_status": get_sync_status(),
        "kpis": kpis,
        "trucks": trucks
    }

def _persist_truck_cache(payload: Dict[str, Any]) -> None:
    global _TRUCK_CACHE, _TRUCK_CACHE_TIME
    _TRUCK_CACHE = payload
    _TRUCK_CACHE_TIME = payload.get("cached_at", time.time())
    cache_file = os.path.join(get_data_dir(), "truck_endorsements_cache.json")
    try:
        _atomic_write_json(cache_file, payload)
    except Exception:
        pass

def _get_existing_cached_trucks() -> Optional[List[Dict[str, Any]]]:
    global _TRUCK_CACHE
    if _TRUCK_CACHE and isinstance(_TRUCK_CACHE.get("trucks"), list):
        return _TRUCK_CACHE["trucks"]
    cache_file = os.path.join(get_data_dir(), "truck_endorsements_cache.json")
    if os.path.exists(cache_file):
        try:
            with open(cache_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict) and isinstance(data.get("trucks"), list):
                _TRUCK_CACHE = data
                return data["trucks"]
        except Exception:
            pass
    return None

def _refresh_sheets_in_cache(sh, mutated_sheets: List[str], warnings: Optional[List[str]] = None) -> Dict[str, Any]:
    """
    Fast single-sheet cache refresh: only re-reads the mutated worksheet(s) instead of both sheets,
    merges with cached entries from untouched sheets + ops_meta, and atomically updates disk cache.
    """
    existing = _get_existing_cached_trucks()
    mutated_set = set(mutated_sheets)
    if existing is None or len(mutated_set) >= 2:
        return fetch_truck_endorsements(force=True)

    # Keep untouched sheets' trucks from cache
    untouched = [dict(t) for t in existing if t.get("sheet_name") not in mutated_set]
    refreshed: List[Dict[str, Any]] = []
    warn_list = list(warnings or [])

    try:
        ranges = [f"'{sname}'!A:M" for sname in mutated_sheets]
        batch_res = sh.values_batch_get(ranges)
        val_ranges = batch_res.get("valueRanges", [])
        for idx, sname in enumerate(mutated_sheets):
            vals = val_ranges[idx].get("values", []) if idx < len(val_ranges) else []
            refreshed.extend(_parse_sheet_rows(vals, sname))
    except Exception:
        # Fallback to direct worksheet read
        for sname in mutated_sheets:
            try:
                ws = sh.worksheet(sname)
                refreshed.extend(_parse_sheet_rows(ws.get_all_values(), sname))
            except Exception as e:
                warn_list.append(f"{sname}: {e}")

    payload = _finalize_trucks_payload(untouched + refreshed, warn_list)
    _persist_truck_cache(payload)
    return payload

def fetch_truck_endorsements(force: bool = False) -> Dict[str, Any]:
    if force:
        flush_pending_sheet_writes(timeout=15.0)
    with _SHEETS_LOCK:
        return _fetch_truck_endorsements_unlocked(force=force)

def _fetch_truck_endorsements_unlocked(force: bool = False) -> Dict[str, Any]:
    """
    Fetches all truck endorsements from 'Truck Endorsements' (IMFL/Beer)
    and 'Country Spirit Endorsements' (CS) with Stale-While-Revalidate caching
    and local truck_ops_meta.json merge.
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
                # Ensure stable IDs and latest ops_meta are applied even when reading older cache files
                trucks = data.get("trucks") or []
                needs_upgrade = any(not str(t.get("id", "")).startswith(("imfl__", "cs__")) for t in trucks[:5])
                if not needs_upgrade:
                    ops_meta = load_truck_ops_meta()
                    data = _finalize_trucks_payload(trucks, data.get("warnings") or [], ops_meta=ops_meta)
                    data["cached_at"] = mtime
                    _TRUCK_CACHE = data
                    _TRUCK_CACHE_TIME = mtime
                    if file_age >= _TRUCK_FRESH_TTL:
                        _trigger_bg_truck_refresh()
                    return data
        except Exception:
            pass

    gc = get_gspread_client()
    sh = gc.open(SPREADSHEET_NAME)

    trucks: List[Dict[str, Any]] = []
    warnings: List[str] = []
    imfl_vals = None
    cs_vals = None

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

    try:
        if imfl_vals is None:
            ws_imfl = sh.worksheet(IMFL_SHEET_NAME)
            imfl_vals = ws_imfl.get_all_values()
        trucks.extend(_parse_sheet_rows(imfl_vals, IMFL_SHEET_NAME))
    except Exception as e:
        warnings.append(f"IMFL/Beer Sheet: {e}")
        print(f"⚠️ Error fetching IMFL endorsements: {e}")

    try:
        if cs_vals is None:
            ws_cs = sh.worksheet(CS_SHEET_NAME)
            cs_vals = ws_cs.get_all_values()
        trucks.extend(_parse_sheet_rows(cs_vals, CS_SHEET_NAME))
    except Exception as e:
        warnings.append(f"Country Spirit Sheet: {e}")
        print(f"⚠️ Error fetching CS endorsements: {e}")

    payload = _finalize_trucks_payload(trucks, warnings)
    _persist_truck_cache(payload)
    return payload

def _find_target_row(
    all_vals: List[List[str]],
    truck_number: str,
    endorsement_date: Optional[str] = None,
    row_index: Optional[int] = None,
    supplier: Optional[str] = None,
    strict_verify: bool = False
) -> Optional[int]:
    """Locates the exact 1-based row index in a worksheet, verifying plate + date + supplier."""
    clean_truck = normalize_truck_plate(truck_number)
    target_dkey = normalize_date_key(endorsement_date) if endorsement_date else ""
    clean_sup = (supplier or "").strip().lower()

    def _row_matches(r: List[str], check_supplier: bool) -> bool:
        if len(r) <= 2:
            return False
        if normalize_truck_plate(r[2]) != clean_truck:
            return False
        if target_dkey and target_dkey != "00000000":
            r_dkey = normalize_date_key(r[0] if len(r) > 0 else "")
            if r_dkey != target_dkey:
                return False
        if check_supplier and clean_sup:
            r_sup = (r[1] if len(r) > 1 else "").strip().lower()
            if clean_sup != r_sup and clean_sup not in r_sup and r_sup not in clean_sup:
                return False
        return True

    # 1. Fast hint check
    if row_index is not None and isinstance(row_index, int) and 1 < row_index <= len(all_vals):
        r_cand = all_vals[row_index - 1]
        if _row_matches(r_cand, check_supplier=strict_verify):
            return row_index

    # 2. Full scan
    candidates = []
    for idx, r in enumerate(all_vals[1:], 2):
        if _row_matches(r, check_supplier=False):
            r_sup = (r[1] if len(r) > 1 else "").strip()
            candidates.append((idx, r_sup))

    if not candidates:
        return None

    if clean_sup:
        exact_sup = [c[0] for c in candidates if c[1].lower() == clean_sup]
        if exact_sup:
            return exact_sup[0]
        partial_sup = [c[0] for c in candidates if clean_sup in c[1].lower() or c[1].lower() in clean_sup]
        if partial_sup:
            return partial_sup[0]
        if strict_verify:
            return None

    return candidates[0][0]

def _clear_rows_static_fill(sh, ws, row_indices: List[int], max_col_idx: int) -> None:
    if not row_indices:
        return
    try:
        requests = [{
            "repeatCell": {
                "range": {
                    "sheetId": ws.id,
                    "startRowIndex": r_idx - 1,
                    "endRowIndex": r_idx,
                    "startColumnIndex": 0,
                    "endColumnIndex": max_col_idx
                },
                "cell": {"userEnteredFormat": {}},
                "fields": "userEnteredFormat.backgroundColor"
            }
        } for r_idx in row_indices]
        sh.batch_update({"requests": requests})
    except Exception as e_color:
        print(f"⚠️ Color clear warning: {e_color}")

def _auto_sort_worksheet(ws, num_rows: int, max_col_idx: int) -> None:
    try:
        if num_rows > 2:
            end_col_letter = gspread.utils.rowcol_to_a1(1, max_col_idx).rstrip("0123456789")
            ws.sort((6, 'des'), (7, 'des'), (1, 'des'), range=f"A2:{end_col_letter}{num_rows}")
    except Exception as e_sort:
        print(f"⚠️ Auto-sort warning: {e_sort}")

def _flush_batch_ops_to_sheets(batch_ops: Dict[str, Dict[str, Any]]) -> None:
    """Applies a coalesced batch of truck status ops to Google Sheets (1 update_cells + 1 sort per sheet)."""
    by_sheet: Dict[str, List[Dict[str, Any]]] = {}
    for op in batch_ops.values():
        by_sheet.setdefault(op["sheet_name"], []).append(op)

    last_exc = None
    for attempt in range(3):
        try:
            with _SHEETS_LOCK:
                sh = _open_spreadsheet_cached()
                for sname, ops in by_sheet.items():
                    ws = _get_worksheet_cached(sh, sname)
                    all_vals = ws.get_all_values()
                    header_row = all_vals[0] if all_vals else []
                    p_idx, pass_idx, notes_idx, has_p, has_pass, has_notes = _detect_extended_cols(header_row)
                    permit_col, pass_col, notes_col = p_idx + 1, pass_idx + 1, notes_idx + 1
                    cells: List[gspread.Cell] = []
                    matched_rows: List[int] = []
                    added_p_hdr = False
                    added_pass_hdr = False
                    added_notes_hdr = False

                    for op in ops:
                        target_row = _find_target_row(
                            all_vals,
                            op["truck_number"],
                            op.get("endorsement_date"),
                            row_index=op.get("row_index"),
                            supplier=op.get("supplier")
                        )
                        if not target_row:
                            continue
                        cells.append(gspread.Cell(target_row, 6, op["status_clean"]))
                        cells.append(gspread.Cell(target_row, 7, op["final_arrived"]))
                        cells.append(gspread.Cell(target_row, 8, op["final_completed"]))
                        if op.get("permit_number") is not None:
                            if not has_p and not added_p_hdr:
                                cells.append(gspread.Cell(1, permit_col, "PermitNumber"))
                                added_p_hdr = True
                            cells.append(gspread.Cell(target_row, permit_col, str(op["permit_number"]).strip()))
                        if op.get("pass_number") is not None:
                            if not has_pass and not added_pass_hdr:
                                cells.append(gspread.Cell(1, pass_col, "PassNumber"))
                                added_pass_hdr = True
                            cells.append(gspread.Cell(target_row, pass_col, str(op["pass_number"]).strip()))
                        if op.get("incident_note") is not None:
                            if not has_notes and not added_notes_hdr:
                                cells.append(gspread.Cell(1, notes_col, "Notes"))
                                added_notes_hdr = True
                            cells.append(gspread.Cell(target_row, notes_col, str(op["incident_note"]).strip()))
                        matched_rows.append(target_row)

                    if cells:
                        ws.update_cells(cells, value_input_option="USER_ENTERED")
                        max_col_idx = max(
                            9,
                            len(header_row),
                            permit_col if (has_p or added_p_hdr) else 9,
                            pass_col if (has_pass or added_pass_hdr) else 9,
                            notes_col if (has_notes or added_notes_hdr) else 9
                        )
                        _clear_rows_static_fill(sh, ws, matched_rows, max_col_idx)
                        _auto_sort_worksheet(ws, len(all_vals), max_col_idx)
            return
        except Exception as e:
            last_exc = e
            _invalidate_sheet_handles()
            if attempt < 2:
                time.sleep(1.0 * (attempt + 1))
    if last_exc:
        raise last_exc

def _sheet_sync_worker_loop() -> None:
    global _SYNC_IN_FLIGHT_COUNT, _SYNC_LAST_ERROR, _SYNC_LAST_FLUSHED_AT, _SYNC_FORCE_FLUSH
    while True:
        with _SYNC_QUEUE_LOCK:
            while not _PENDING_SHEET_OPS:
                _SYNC_FORCE_FLUSH = False
                _SYNC_QUEUE_COND.wait()
            # True coalesce window: do not wake early on incoming burst notifications unless force-flushed
            if _COALESCE_WINDOW_SEC > 0 and not _SYNC_FORCE_FLUSH:
                deadline = time.monotonic() + _COALESCE_WINDOW_SEC
                while not _SYNC_FORCE_FLUSH:
                    rem = deadline - time.monotonic()
                    if rem <= 0:
                        break
                    _SYNC_QUEUE_COND.wait(timeout=rem)
            _SYNC_FORCE_FLUSH = False
            batch_ops = dict(_PENDING_SHEET_OPS)
            _PENDING_SHEET_OPS.clear()
            _SYNC_IN_FLIGHT_COUNT = len(batch_ops)

        try:
            _flush_batch_ops_to_sheets(batch_ops)
            with _SYNC_QUEUE_LOCK:
                _SYNC_LAST_ERROR = None
                _SYNC_LAST_FLUSHED_AT = time.time()
        except Exception as e:
            print(f"⚠️ Background Sheets sync batch failed: {e}")
            with _SYNC_QUEUE_LOCK:
                _SYNC_LAST_ERROR = str(e)
        finally:
            with _SYNC_QUEUE_LOCK:
                _SYNC_IN_FLIGHT_COUNT = 0
                _SYNC_QUEUE_COND.notify_all()

def _ensure_sync_worker_started() -> None:
    global _SYNC_WORKER_THREAD
    if _SYNC_WORKER_THREAD is None or not _SYNC_WORKER_THREAD.is_alive():
        _SYNC_WORKER_THREAD = threading.Thread(target=_sheet_sync_worker_loop, daemon=True, name="trucks-sheet-sync-worker")
        _SYNC_WORKER_THREAD.start()

def flush_pending_sheet_writes(timeout: float = 15.0) -> bool:
    """Blocks until all queued background status writes have finished syncing to Google Sheets."""
    global _SYNC_FORCE_FLUSH
    deadline = time.time() + timeout
    with _SYNC_QUEUE_LOCK:
        if not _PENDING_SHEET_OPS and _SYNC_IN_FLIGHT_COUNT == 0:
            _SYNC_FORCE_FLUSH = False
            return True
        _SYNC_FORCE_FLUSH = True
        _SYNC_QUEUE_COND.notify_all()
        while _PENDING_SHEET_OPS or _SYNC_IN_FLIGHT_COUNT > 0:
            rem = deadline - time.time()
            if rem <= 0:
                _SYNC_FORCE_FLUSH = False
                return False
            _SYNC_QUEUE_COND.wait(timeout=min(0.25, rem))
        _SYNC_FORCE_FLUSH = False
    return True

def update_truck_status_fast(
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
    pass_number: Optional[str] = None,
    user_name: str = "",
    truck_id: Optional[str] = None
) -> Dict[str, Any]:
    """
    Zero-delay (<15ms) optimistic status update:
    1. Immediately commits status/dates/audit to in-memory cache + atomic disk JSON.
    2. Queues Google Sheets sync in a coalescing background worker (rapid clicks merge into 1 API batch).
    3. Falls back to synchronous update if local cache isn't warmed yet.
    """
    with _SHEETS_LOCK:
        existing = _get_existing_cached_trucks()
        if not existing:
            return _update_truck_status_unlocked(
                sheet_name=sheet_name, truck_number=truck_number, endorsement_date=endorsement_date,
                new_status=new_status, date_arrived=date_arrived, date_completed=date_completed,
                incident_note=incident_note, row_index=row_index, supplier=supplier,
                permit_number=permit_number, pass_number=pass_number, user_name=user_name
            )

        clean_plate = normalize_truck_plate(truck_number)
        target_dkey = normalize_date_key(endorsement_date) if endorsement_date else ""
        clean_sup = (supplier or "").strip().lower()

        matched = None
        if truck_id:
            matched = next((t for t in existing if t.get("id") == truck_id), None)
        if matched is None:
            for t in existing:
                if t.get("sheet_name") != sheet_name:
                    continue
                if normalize_truck_plate(t.get("truck_number")) != clean_plate:
                    continue
                if target_dkey and target_dkey != "00000000" and normalize_date_key(t.get("endorsement_date")) != target_dkey:
                    continue
                if clean_sup and clean_sup not in (t.get("supplier") or "").lower() and (t.get("supplier") or "").lower() not in clean_sup:
                    continue
                matched = t
                break

        if matched is None:
            return _update_truck_status_unlocked(
                sheet_name=sheet_name, truck_number=truck_number, endorsement_date=endorsement_date,
                new_status=new_status, date_arrived=date_arrived, date_completed=date_completed,
                incident_note=incident_note, row_index=row_index, supplier=supplier,
                permit_number=permit_number, pass_number=pass_number, user_name=user_name
            )

        today_str = format_ist_date()
        current_arrived = str(matched.get("date_arrived") or "").strip()
        base_arr = current_arrived if _is_date_like(current_arrived) else ""

        status_clean = normalize_truck_status(new_status)
        status_lower = status_clean.lower()

        if status_lower in ("not opened", "unloading"):
            final_arrived = format_sheet_date(date_arrived) if date_arrived else (base_arr or today_str)
            final_completed = format_sheet_date(date_completed) if date_completed else ""
        elif status_lower == "completed":
            final_completed = format_sheet_date(date_completed) if date_completed else today_str
            final_arrived = format_sheet_date(date_arrived) if date_arrived else (base_arr or today_str)
        elif status_lower == "not arrived":
            final_arrived = ""
            final_completed = ""
        else:
            final_arrived = format_sheet_date(date_arrived) if date_arrived else current_arrived
            final_completed = format_sheet_date(date_completed) if date_completed else ""

        resolved_id = matched["id"]
        updated_trucks = []
        for t in existing:
            tc = dict(t)
            if tc.get("id") == resolved_id:
                tc["status"] = status_clean
                tc["date_arrived"] = final_arrived
                tc["date_completed"] = final_completed
                if permit_number is not None:
                    tc["permit_number"] = str(permit_number).strip()
                if pass_number is not None:
                    tc["pass_number"] = str(pass_number).strip()
                if incident_note is not None:
                    tc["sheet_notes"] = str(incident_note).strip()
            updated_trucks.append(tc)

        meta_map = load_truck_ops_meta()
        entry = dict(meta_map.get(resolved_id) or {})
        if incident_note is not None:
            note_clean = str(incident_note).strip()
            entry["incident_note"] = note_clean
            entry["is_incident"] = bool(note_clean)
            if note_clean:
                entry["yard_notes"] = note_clean
            _append_audit_entry(entry, f"Incident {'flagged' if note_clean else 'cleared'} ({status_clean})", user_name)
        else:
            _append_audit_entry(entry, f"Status -> {status_clean}", user_name)
        meta_map[resolved_id] = entry
        try:
            _save_truck_ops_meta_map(meta_map)
        except Exception:
            pass

        # Enqueue coalesced background Google Sheets write BEFORE building payload so sync_status reflects pending write
        op = {
            "truck_id": resolved_id,
            "sheet_name": sheet_name,
            "truck_number": matched.get("truck_number") or truck_number,
            "endorsement_date": matched.get("endorsement_date") or endorsement_date,
            "supplier": matched.get("supplier") or supplier,
            "row_index": matched.get("row_index") or row_index,
            "status_clean": status_clean,
            "final_arrived": final_arrived,
            "final_completed": final_completed,
            "permit_number": permit_number,
            "pass_number": pass_number,
            "incident_note": incident_note,
        }
        with _SYNC_QUEUE_LOCK:
            prev_op = _PENDING_SHEET_OPS.get(resolved_id)
            if prev_op:
                for opt_key in ("permit_number", "pass_number", "incident_note"):
                    if op[opt_key] is None and prev_op.get(opt_key) is not None:
                        op[opt_key] = prev_op[opt_key]
            _PENDING_SHEET_OPS[resolved_id] = op
            _ensure_sync_worker_started()
            _SYNC_QUEUE_COND.notify_all()

        payload = _finalize_trucks_payload(updated_trucks, (_TRUCK_CACHE or {}).get("warnings") or [], ops_meta=meta_map)
        _persist_truck_cache(payload)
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
    pass_number: Optional[str] = None,
    user_name: str = ""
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
            pass_number=pass_number,
            user_name=user_name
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
    pass_number: Optional[str] = None,
    user_name: str = ""
) -> Dict[str, Any]:
    """
    Updates truck status in Google Sheet with canonical status normalization:
    - Auto-stamps DateArrived / DateCompleted in IST
    - Non-destructive incident/notes handling (never corrupts DateArrived on arrived/unloading/completed trucks)
    - Clears static row fill and re-sorts sheet (Status Z-A)
    - Fast single-sheet cache refresh
    """
    gc = get_gspread_client()
    sh = gc.open(SPREADSHEET_NAME)
    ws = sh.worksheet(sheet_name)
    all_vals = ws.get_all_values()

    today_str = format_ist_date()
    target_row = _find_target_row(all_vals, truck_number, endorsement_date, row_index=row_index, supplier=supplier)
    if not target_row:
        raise ValueError(f"Truck {truck_number} on {endorsement_date} not found in '{sheet_name}'.")

    row_vals = all_vals[target_row - 1]
    current_date_end = row_vals[0].strip() if len(row_vals) > 0 else (endorsement_date or "")
    current_supplier = row_vals[1].strip() if len(row_vals) > 1 else (supplier or "")
    current_arrived = row_vals[6].strip() if len(row_vals) > 6 else ""
    current_arrived_is_date = _is_date_like(current_arrived)

    status_clean = normalize_truck_status(new_status)
    status_lower = status_clean.lower()

    if status_lower in ("not opened", "unloading"):
        base_arr = current_arrived if current_arrived_is_date else ""
        final_arrived = format_sheet_date(date_arrived) if date_arrived else (base_arr or today_str)
        final_completed = format_sheet_date(date_completed) if date_completed else ""
    elif status_lower == "completed":
        base_arr = current_arrived if current_arrived_is_date else ""
        final_completed = format_sheet_date(date_completed) if date_completed else today_str
        final_arrived = format_sheet_date(date_arrived) if date_arrived else (base_arr or today_str)
    elif status_lower == "not arrived":
        # Keep DateArrived clean (no longer stuffing incident text into Col 7!)
        final_arrived = ""
        final_completed = ""
    else:
        final_arrived = format_sheet_date(date_arrived) if date_arrived else current_arrived
        final_completed = format_sheet_date(date_completed) if date_completed else ""

    cells = [
        gspread.Cell(target_row, 6, status_clean),
        gspread.Cell(target_row, 7, final_arrived),
        gspread.Cell(target_row, 8, final_completed)
    ]

    header_row = all_vals[0] if all_vals else []
    p_idx, pass_idx, notes_idx, has_p, has_pass, has_notes = _detect_extended_cols(header_row)
    permit_col = p_idx + 1
    pass_col = pass_idx + 1
    notes_col = notes_idx + 1

    if permit_number is not None:
        if not has_p:
            cells.append(gspread.Cell(1, permit_col, "PermitNumber"))
        cells.append(gspread.Cell(target_row, permit_col, str(permit_number).strip()))

    if pass_number is not None:
        if not has_pass:
            cells.append(gspread.Cell(1, pass_col, "PassNumber"))
        cells.append(gspread.Cell(target_row, pass_col, str(pass_number).strip()))

    if incident_note is not None:
        if not has_notes:
            cells.append(gspread.Cell(1, notes_col, "Notes"))
        cells.append(gspread.Cell(target_row, notes_col, str(incident_note).strip()))

    ws.update_cells(cells, value_input_option="USER_ENTERED")

    max_col_idx = max(
        9,
        len(header_row),
        permit_col if (has_p or permit_number is not None) else 9,
        pass_col if (has_pass or pass_number is not None) else 9,
        notes_col if (has_notes or incident_note is not None) else 9
    )

    _clear_rows_static_fill(sh, ws, [target_row], max_col_idx)
    _auto_sort_worksheet(ws, len(all_vals), max_col_idx)

    # Update local ops_meta non-destructively (audit log + incident flag if passed)
    truck_id = make_truck_id(sheet_name, current_date_end, truck_number, current_supplier)
    meta_map = load_truck_ops_meta()
    entry = dict(meta_map.get(truck_id) or {})
    if incident_note is not None:
        note_clean = str(incident_note).strip()
        entry["incident_note"] = note_clean
        entry["is_incident"] = bool(note_clean)
        if note_clean:
            entry["yard_notes"] = note_clean
        _append_audit_entry(entry, f"Incident {'flagged' if note_clean else 'cleared'} ({status_clean})", user_name)
    else:
        _append_audit_entry(entry, f"Status -> {status_clean}", user_name)
    meta_map[truck_id] = entry
    try:
        _save_truck_ops_meta_map(meta_map)
    except Exception:
        pass

    return _refresh_sheets_in_cache(sh, [sheet_name])

def create_truck_endorsement(
    sheet_name: str,
    endorsement_date: str,
    supplier: str,
    truck_number: str,
    liquor_types: str = "",
    total_quantity: int = 0,
    status: str = "Not Arrived",
    date_arrived: str = "",
    date_completed: str = "",
    bifurcation: str = "",
    permit_number: str = "",
    pass_number: str = "",
    notes: str = "",
    bay: str = "",
    driver_phone: str = "",
    user_name: str = ""
) -> Dict[str, Any]:
    flush_pending_sheet_writes(timeout=10.0)
    with _SHEETS_LOCK:
        target_sheet = CS_SHEET_NAME if str(sheet_name or "").strip().lower() in ("cs", CS_SHEET_NAME.lower()) else IMFL_SHEET_NAME
        clean_plate = re.sub(r'\s+', '', str(truck_number or "").upper())
        clean_supplier = str(supplier or "").strip()
        if not clean_plate or not clean_supplier:
            raise ValueError("truck_number and supplier are required.")

        end_date_fmt = format_sheet_date(endorsement_date) or format_ist_date()
        status_clean = normalize_truck_status(status)
        today_str = format_ist_date()

        arr_fmt = format_sheet_date(date_arrived)
        comp_fmt = format_sheet_date(date_completed)
        if status_clean in ("Not Opened", "Unloading") and not arr_fmt:
            arr_fmt = today_str
        elif status_clean == "Completed":
            arr_fmt = arr_fmt or today_str
            comp_fmt = comp_fmt or today_str
        elif status_clean == "Not Arrived":
            arr_fmt = ""
            comp_fmt = ""

        qty_int = int(float(total_quantity or 0))
        gc = get_gspread_client()
        sh = gc.open(SPREADSHEET_NAME)
        ws = sh.worksheet(target_sheet)
        all_vals = ws.get_all_values()
        header_row = all_vals[0] if all_vals else []
        p_idx, pass_idx, notes_idx, has_p, has_pass, has_notes = _detect_extended_cols(header_row)

        new_row_idx = len(all_vals) + 1
        max_col = max(12, len(header_row), p_idx + 1, pass_idx + 1, notes_idx + 1)

        header_cells = []
        if not has_p and str(permit_number or "").strip():
            header_cells.append(gspread.Cell(1, p_idx + 1, "PermitNumber"))
        if not has_pass and str(pass_number or "").strip():
            header_cells.append(gspread.Cell(1, pass_idx + 1, "PassNumber"))
        if not has_notes and str(notes or "").strip():
            header_cells.append(gspread.Cell(1, notes_idx + 1, "Notes"))

        row_cells = [
            gspread.Cell(new_row_idx, 1, end_date_fmt),
            gspread.Cell(new_row_idx, 2, clean_supplier),
            gspread.Cell(new_row_idx, 3, clean_plate),
            gspread.Cell(new_row_idx, 4, str(liquor_types or "").strip()),
            gspread.Cell(new_row_idx, 5, str(qty_int)),
            gspread.Cell(new_row_idx, 6, status_clean),
            gspread.Cell(new_row_idx, 7, arr_fmt),
            gspread.Cell(new_row_idx, 8, comp_fmt),
            gspread.Cell(new_row_idx, 9, str(bifurcation or "").strip()),
            gspread.Cell(new_row_idx, p_idx + 1, str(permit_number or "").strip()),
            gspread.Cell(new_row_idx, pass_idx + 1, str(pass_number or "").strip()),
            gspread.Cell(new_row_idx, notes_idx + 1, str(notes or "").strip()),
        ]

        # Ensure worksheet has enough rows before writing
        if hasattr(ws, "row_count") and isinstance(ws.row_count, int) and new_row_idx > ws.row_count:
            ws.add_rows(max(10, new_row_idx - ws.row_count))

        ws.update_cells(header_cells + row_cells, value_input_option="USER_ENTERED")
        _clear_rows_static_fill(sh, ws, [new_row_idx], max_col)
        _auto_sort_worksheet(ws, new_row_idx, max_col)

        truck_id = make_truck_id(target_sheet, end_date_fmt, clean_plate, clean_supplier)
        meta_map = load_truck_ops_meta()
        entry = dict(meta_map.get(truck_id) or {})
        if bay:
            entry["bay"] = str(bay).strip()
        if driver_phone:
            entry["driver_phone"] = str(driver_phone).strip()
        if str(notes or "").strip():
            entry["yard_notes"] = str(notes).strip()
        _append_audit_entry(entry, f"Created ({status_clean}, {qty_int} cs)", user_name)
        meta_map[truck_id] = entry
        try:
            _save_truck_ops_meta_map(meta_map)
        except Exception:
            pass

        dataset = _refresh_sheets_in_cache(sh, [target_sheet])
        return {"created_id": truck_id, "data": dataset}

def edit_truck_endorsement(
    sheet_name: str,
    orig_truck_number: str,
    orig_endorsement_date: str,
    updates: Dict[str, Any],
    orig_supplier: Optional[str] = None,
    row_index: Optional[int] = None,
    orig_truck_id: Optional[str] = None,
    user_name: str = ""
) -> Dict[str, Any]:
    flush_pending_sheet_writes(timeout=10.0)
    with _SHEETS_LOCK:
        gc = get_gspread_client()
        sh = gc.open(SPREADSHEET_NAME)
        ws = sh.worksheet(sheet_name)
        all_vals = ws.get_all_values()

        target_row = _find_target_row(
            all_vals,
            orig_truck_number,
            orig_endorsement_date,
            row_index=row_index,
            supplier=orig_supplier
        )
        if not target_row:
            raise ValueError(f"Truck {orig_truck_number} on {orig_endorsement_date} not found in '{sheet_name}'.")

        header_row = all_vals[0] if all_vals else []
        p_idx, pass_idx, notes_idx, has_p, has_pass, has_notes = _detect_extended_cols(header_row)
        cur = all_vals[target_row - 1]

        def _cur(i: int) -> str:
            return cur[i].strip() if len(cur) > i else ""

        new_sheet_raw = updates.get("sheet_name") or sheet_name
        new_sheet = CS_SHEET_NAME if str(new_sheet_raw).strip().lower() in ("cs", CS_SHEET_NAME.lower()) else IMFL_SHEET_NAME

        new_date_end = format_sheet_date(updates["endorsement_date"]) if "endorsement_date" in updates and updates["endorsement_date"] else _cur(0)
        new_supplier = str(updates["supplier"]).strip() if "supplier" in updates and updates["supplier"] is not None else _cur(1)
        new_plate = re.sub(r'\s+', '', str(updates["truck_number"]).upper()) if "truck_number" in updates and updates["truck_number"] else _cur(2)
        new_liq = str(updates["liquor_types"]).strip() if "liquor_types" in updates and updates["liquor_types"] is not None else _cur(3)
        new_qty = int(float(updates["total_quantity"])) if "total_quantity" in updates and updates["total_quantity"] is not None else int(float((_cur(4) or "0").replace(',', '')))
        new_status = normalize_truck_status(updates["status"]) if "status" in updates and updates["status"] is not None else normalize_truck_status(_cur(5))

        cur_arr = _cur(6)
        cur_comp = _cur(7)
        if "date_arrived" in updates and updates["date_arrived"] is not None:
            new_arr = format_sheet_date(updates["date_arrived"]) if str(updates["date_arrived"]).strip() else ""
        else:
            new_arr = cur_arr if _is_date_like(cur_arr) else ""

        if "date_completed" in updates and updates["date_completed"] is not None:
            new_comp = format_sheet_date(updates["date_completed"]) if str(updates["date_completed"]).strip() else ""
        else:
            new_comp = cur_comp

        # Auto-populate dates if status changed without explicit dates
        today_str = format_ist_date()
        if new_status in ("Not Opened", "Unloading") and not new_arr:
            new_arr = today_str
        if new_status == "Completed":
            new_arr = new_arr or today_str
            new_comp = new_comp or today_str
        if new_status == "Not Arrived" and "date_arrived" not in updates:
            new_arr = ""
            new_comp = ""

        new_bif = str(updates["bifurcation"]).strip() if "bifurcation" in updates and updates["bifurcation"] is not None else _cur(8)
        new_pmt = str(updates["permit_number"]).strip() if "permit_number" in updates and updates["permit_number"] is not None else _cur(p_idx)
        new_pass = str(updates["pass_number"]).strip() if "pass_number" in updates and updates["pass_number"] is not None else _cur(pass_idx)
        new_notes = str(updates["notes"]).strip() if "notes" in updates and updates["notes"] is not None else (
            str(updates["yard_notes"]).strip() if "yard_notes" in updates and updates["yard_notes"] is not None else _cur(notes_idx)
        )

        old_id = orig_truck_id or make_truck_id(sheet_name, _cur(0), _cur(2), _cur(1))
        new_id = make_truck_id(new_sheet, new_date_end, new_plate, new_supplier)

        # Cross-sheet move (IMFL <-> CS)
        if new_sheet != sheet_name:
            ws.delete_rows(target_row)
            dest_ws = sh.worksheet(new_sheet)
            dest_vals = dest_ws.get_all_values()
            dest_hdr = dest_vals[0] if dest_vals else []
            dp_idx, dpass_idx, dnotes_idx, dhas_p, dhas_pass, dhas_notes = _detect_extended_cols(dest_hdr)
            new_r = len(dest_vals) + 1
            max_c = max(12, len(dest_hdr), dp_idx + 1, dpass_idx + 1, dnotes_idx + 1)
            if hasattr(dest_ws, "row_count") and isinstance(dest_ws.row_count, int) and new_r > dest_ws.row_count:
                dest_ws.add_rows(max(10, new_r - dest_ws.row_count))

            hdr_cells = []
            if not dhas_p and new_pmt:
                hdr_cells.append(gspread.Cell(1, dp_idx + 1, "PermitNumber"))
            if not dhas_pass and new_pass:
                hdr_cells.append(gspread.Cell(1, dpass_idx + 1, "PassNumber"))
            if not dhas_notes and new_notes:
                hdr_cells.append(gspread.Cell(1, dnotes_idx + 1, "Notes"))

            move_cells = [
                gspread.Cell(new_r, 1, new_date_end),
                gspread.Cell(new_r, 2, new_supplier),
                gspread.Cell(new_r, 3, new_plate),
                gspread.Cell(new_r, 4, new_liq),
                gspread.Cell(new_r, 5, str(new_qty)),
                gspread.Cell(new_r, 6, new_status),
                gspread.Cell(new_r, 7, new_arr),
                gspread.Cell(new_r, 8, new_comp),
                gspread.Cell(new_r, 9, new_bif),
                gspread.Cell(new_r, dp_idx + 1, new_pmt),
                gspread.Cell(new_r, dpass_idx + 1, new_pass),
                gspread.Cell(new_r, dnotes_idx + 1, new_notes),
            ]
            dest_ws.update_cells(hdr_cells + move_cells, value_input_option="USER_ENTERED")
            _clear_rows_static_fill(sh, dest_ws, [new_r], max_c)
            _auto_sort_worksheet(dest_ws, new_r, max_c)
            mutated = [sheet_name, new_sheet]
        else:
            cells = [
                gspread.Cell(target_row, 1, new_date_end),
                gspread.Cell(target_row, 2, new_supplier),
                gspread.Cell(target_row, 3, new_plate),
                gspread.Cell(target_row, 4, new_liq),
                gspread.Cell(target_row, 5, str(new_qty)),
                gspread.Cell(target_row, 6, new_status),
                gspread.Cell(target_row, 7, new_arr),
                gspread.Cell(target_row, 8, new_comp),
                gspread.Cell(target_row, 9, new_bif),
            ]
            if new_pmt or has_p:
                if not has_p:
                    cells.append(gspread.Cell(1, p_idx + 1, "PermitNumber"))
                cells.append(gspread.Cell(target_row, p_idx + 1, new_pmt))
            if new_pass or has_pass:
                if not has_pass:
                    cells.append(gspread.Cell(1, pass_idx + 1, "PassNumber"))
                cells.append(gspread.Cell(target_row, pass_idx + 1, new_pass))
            if new_notes or has_notes:
                if not has_notes:
                    cells.append(gspread.Cell(1, notes_idx + 1, "Notes"))
                cells.append(gspread.Cell(target_row, notes_idx + 1, new_notes))

            ws.update_cells(cells, value_input_option="USER_ENTERED")
            max_col_idx = max(12 if (new_notes or has_notes) else 11, len(header_row))
            _clear_rows_static_fill(sh, ws, [target_row], max_col_idx)
            _auto_sort_worksheet(ws, len(all_vals), max_col_idx)
            mutated = [sheet_name]

        # Migrate & update ops_meta
        meta_map = load_truck_ops_meta()
        entry = dict(meta_map.pop(old_id, {}) if old_id != new_id else (meta_map.get(new_id) or {}))
        if "notes" in updates or "yard_notes" in updates:
            entry["yard_notes"] = new_notes
        if "bay" in updates and updates["bay"] is not None:
            entry["bay"] = str(updates["bay"]).strip()
        if "driver_phone" in updates and updates["driver_phone"] is not None:
            entry["driver_phone"] = str(updates["driver_phone"]).strip()
        if "is_incident" in updates and updates["is_incident"] is not None:
            entry["is_incident"] = bool(updates["is_incident"])
        if "incident_note" in updates and updates["incident_note"] is not None:
            entry["incident_note"] = str(updates["incident_note"]).strip()
            if "is_incident" not in updates:
                entry["is_incident"] = bool(entry["incident_note"])
        _append_audit_entry(entry, f"Edited endorsement ({new_status}, {new_qty} cs)", user_name)
        meta_map[new_id] = entry
        try:
            _save_truck_ops_meta_map(meta_map)
        except Exception:
            pass

        dataset = _refresh_sheets_in_cache(sh, mutated)
        return {"truck_id": new_id, "data": dataset}

def delete_truck_endorsement(
    sheet_name: str,
    truck_number: str,
    endorsement_date: str,
    supplier: Optional[str] = None,
    row_index: Optional[int] = None,
    truck_id: Optional[str] = None
) -> Dict[str, Any]:
    flush_pending_sheet_writes(timeout=10.0)
    with _SHEETS_LOCK:
        gc = get_gspread_client()
        sh = gc.open(SPREADSHEET_NAME)
        ws = sh.worksheet(sheet_name)
        all_vals = ws.get_all_values()

        target_row = _find_target_row(
            all_vals,
            truck_number,
            endorsement_date,
            row_index=row_index,
            supplier=supplier,
            strict_verify=True
        )
        if not target_row:
            raise ValueError(f"Verified match for {truck_number} ({endorsement_date}, {supplier or ''}) not found in '{sheet_name}'.")

        row_vals = all_vals[target_row - 1]
        resolved_id = truck_id or make_truck_id(
            sheet_name,
            row_vals[0] if len(row_vals) > 0 else endorsement_date,
            row_vals[2] if len(row_vals) > 2 else truck_number,
            row_vals[1] if len(row_vals) > 1 else (supplier or "")
        )

        ws.delete_rows(target_row)

        meta_map = load_truck_ops_meta()
        if resolved_id in meta_map:
            meta_map.pop(resolved_id, None)
            try:
                _save_truck_ops_meta_map(meta_map)
            except Exception:
                pass

        dataset = _refresh_sheets_in_cache(sh, [sheet_name])
        return {"deleted_id": resolved_id, "data": dataset}

def batch_update_truck_status(
    items: List[Dict[str, Any]],
    new_status: Optional[str] = None,
    bay: Optional[str] = None,
    user_name: str = ""
) -> Dict[str, Any]:
    """
    Updates multiple trucks in one action with ONE update_cells() + ONE sort per affected sheet.
    Supports status change, bay assignment, or both.
    """
    if new_status:
        flush_pending_sheet_writes(timeout=10.0)
    with _SHEETS_LOCK:
        if not items:
            raise ValueError("No trucks provided for batch update.")

        status_clean = normalize_truck_status(new_status) if new_status else None
        today_str = format_ist_date()
        meta_map = load_truck_ops_meta()
        updated_count = 0
        failed_items: List[str] = []

        # Fast path: bay-only assignment requires zero Google Sheets roundtrips!
        if not status_clean and bay is not None:
            for it in items:
                tid = it.get("id") or make_truck_id(
                    it.get("sheet_name", IMFL_SHEET_NAME),
                    it.get("endorsement_date", ""),
                    it.get("truck_number", ""),
                    it.get("supplier", "")
                )
                entry = dict(meta_map.get(tid) or {})
                entry["bay"] = str(bay).strip()
                _append_audit_entry(entry, f"Bay -> {entry['bay'] or 'Unassigned'}", user_name)
                meta_map[tid] = entry
                updated_count += 1
            _save_truck_ops_meta_map(meta_map)
            existing = _get_existing_cached_trucks()
            if existing is not None:
                payload = _finalize_trucks_payload([dict(t) for t in existing], (_TRUCK_CACHE or {}).get("warnings") or [], ops_meta=meta_map)
                _persist_truck_cache(payload)
                return {"updated_count": updated_count, "failed_items": failed_items, "data": payload}
            return {"updated_count": updated_count, "failed_items": failed_items, "data": fetch_truck_endorsements(force=False)}

        # Group by worksheet
        by_sheet: Dict[str, List[Dict[str, Any]]] = {}
        for it in items:
            sname = it.get("sheet_name") or IMFL_SHEET_NAME
            by_sheet.setdefault(sname, []).append(it)

        gc = get_gspread_client()
        sh = gc.open(SPREADSHEET_NAME)
        mutated_sheets: List[str] = []

        for sname, s_items in by_sheet.items():
            ws = sh.worksheet(sname)
            all_vals = ws.get_all_values()
            header_row = all_vals[0] if all_vals else []
            max_col_idx = max(11, len(header_row))
            cells: List[gspread.Cell] = []
            matched_rows: List[int] = []

            for it in s_items:
                t_plate = it.get("truck_number", "")
                t_date = it.get("endorsement_date", "")
                t_sup = it.get("supplier", "")
                t_ridx = it.get("row_index")
                target_row = _find_target_row(all_vals, t_plate, t_date, row_index=t_ridx, supplier=t_sup)
                if not target_row:
                    failed_items.append(t_plate or str(it.get("id", "unknown")))
                    continue

                row_vals = all_vals[target_row - 1]
                cur_arr = row_vals[6].strip() if len(row_vals) > 6 else ""
                base_arr = cur_arr if _is_date_like(cur_arr) else ""

                st_lower = status_clean.lower()
                if st_lower in ("not opened", "unloading"):
                    f_arr = base_arr or today_str
                    f_comp = ""
                elif st_lower == "completed":
                    f_arr = base_arr or today_str
                    f_comp = today_str
                else:
                    f_arr = ""
                    f_comp = ""

                cells.append(gspread.Cell(target_row, 6, status_clean))
                cells.append(gspread.Cell(target_row, 7, f_arr))
                cells.append(gspread.Cell(target_row, 8, f_comp))
                matched_rows.append(target_row)
                updated_count += 1

                tid = it.get("id") or make_truck_id(
                    sname,
                    row_vals[0] if len(row_vals) > 0 else t_date,
                    row_vals[2] if len(row_vals) > 2 else t_plate,
                    row_vals[1] if len(row_vals) > 1 else t_sup
                )
                entry = dict(meta_map.get(tid) or {})
                if bay is not None:
                    entry["bay"] = str(bay).strip()
                _append_audit_entry(entry, f"Batch -> {status_clean}" + (f" ({bay})" if bay else ""), user_name)
                meta_map[tid] = entry

            if cells:
                ws.update_cells(cells, value_input_option="USER_ENTERED")
                _clear_rows_static_fill(sh, ws, matched_rows, max_col_idx)
                _auto_sort_worksheet(ws, len(all_vals), max_col_idx)
                mutated_sheets.append(sname)

        try:
            _save_truck_ops_meta_map(meta_map)
        except Exception:
            pass

        if mutated_sheets:
            dataset = _refresh_sheets_in_cache(sh, mutated_sheets)
        else:
            dataset = fetch_truck_endorsements(force=False)

        return {"updated_count": updated_count, "failed_items": failed_items, "data": dataset}

def save_truck_ops_meta(
    truck_id: str,
    bay: Optional[str] = None,
    driver_phone: Optional[str] = None,
    received_cases: Any = ...,
    breakage_cases: Any = ...,
    yard_notes: Optional[str] = None,
    is_incident: Optional[bool] = None,
    incident_note: Optional[str] = None,
    sync_note_to_sheet: bool = False,
    sheet_name: Optional[str] = None,
    truck_number: Optional[str] = None,
    endorsement_date: Optional[str] = None,
    supplier: Optional[str] = None,
    row_index: Optional[int] = None,
    user_name: str = ""
) -> Dict[str, Any]:
    """
    Instant local persistence (<20ms) of yard-floor metadata in config/truck_ops_meta.json.
    Never modifies truck Status or DateArrived. Optionally mirrors summary note to Sheet Col L.
    """
    with _SHEETS_LOCK:
        if not truck_id:
            raise ValueError("truck_id is required.")

        meta_map = load_truck_ops_meta()
        entry = dict(meta_map.get(truck_id) or {})
        changes = []

        if bay is not None:
            entry["bay"] = str(bay).strip()
            changes.append(f"Bay: {entry['bay'] or 'None'}")
        if driver_phone is not None:
            entry["driver_phone"] = str(driver_phone).strip()
            changes.append("Driver phone updated")
        if received_cases is not ...:
            entry["received_cases"] = int(float(received_cases)) if received_cases not in (None, "") else None
            changes.append(f"Received: {entry['received_cases']} cs" if entry["received_cases"] is not None else "Received cleared")
        if breakage_cases is not ...:
            entry["breakage_cases"] = int(float(breakage_cases)) if breakage_cases not in (None, "") else None
            changes.append(f"Short/Break: {entry['breakage_cases']} cs" if entry["breakage_cases"] is not None else "Short/Break cleared")
        if yard_notes is not None:
            entry["yard_notes"] = str(yard_notes).strip()
            changes.append("Notes saved")
        if incident_note is not None:
            entry["incident_note"] = str(incident_note).strip()
            if is_incident is None:
                entry["is_incident"] = bool(entry["incident_note"])
            changes.append("Incident updated" if entry["incident_note"] else "Incident cleared")
        if is_incident is not None:
            entry["is_incident"] = bool(is_incident)
            if not entry["is_incident"]:
                entry["incident_note"] = ""
            elif not entry.get("incident_note") and entry.get("yard_notes"):
                entry["incident_note"] = entry["yard_notes"]
            if "Incident updated" not in changes and "Incident cleared" not in changes:
                changes.append("Incident flagged" if entry["is_incident"] else "Incident cleared")

        if changes:
            _append_audit_entry(entry, ", ".join(changes[:3]), user_name)

        meta_map[truck_id] = entry
        _save_truck_ops_meta_map(meta_map)

        # Optional non-destructive mirror of summary note to Sheet Col L (Notes)
        sheet_sync_warning = None
        if sync_note_to_sheet and sheet_name and truck_number:
            summary_note = entry.get("incident_note") or entry.get("yard_notes") or ""
            try:
                gc = get_gspread_client()
                sh = gc.open(SPREADSHEET_NAME)
                ws = sh.worksheet(sheet_name)
                all_vals = ws.get_all_values()
                target_row = _find_target_row(all_vals, truck_number, endorsement_date, row_index=row_index, supplier=supplier)
                if target_row:
                    header_row = all_vals[0] if all_vals else []
                    _, _, notes_idx, _, _, has_notes = _detect_extended_cols(header_row)
                    cells = []
                    if not has_notes:
                        cells.append(gspread.Cell(1, notes_idx + 1, "Notes"))
                    cells.append(gspread.Cell(target_row, notes_idx + 1, summary_note))
                    ws.update_cells(cells, value_input_option="USER_ENTERED")
            except Exception as e_note:
                sheet_sync_warning = str(e_note)

        # Update cached dataset in-memory + disk immediately (<15ms)
        existing = _get_existing_cached_trucks()
        if existing is not None:
            updated_trucks = [dict(t) for t in existing]
            for t in updated_trucks:
                if t.get("id") == truck_id and sync_note_to_sheet and sheet_sync_warning is None:
                    t["sheet_notes"] = entry.get("incident_note") or entry.get("yard_notes") or ""
            payload = _finalize_trucks_payload(updated_trucks, (_TRUCK_CACHE or {}).get("warnings") or [], ops_meta=meta_map)
            _persist_truck_cache(payload)
        else:
            payload = fetch_truck_endorsements(force=False)

        res = {"status": "success", "truck_id": truck_id, "ops_meta": entry, "data": payload}
        if sheet_sync_warning:
            res["sheet_sync_warning"] = sheet_sync_warning
        return res

if __name__ == "__main__":
    print("Testing sheets_sync.py...")
    res = fetch_truck_endorsements(force=True)
    print(f"Fetched {len(res['trucks'])} trucks. KPIs: {res['kpis']}")
