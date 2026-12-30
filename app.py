import os
import sys
import gc
import functools
import json
import glob
import hashlib
import asyncio
import argparse
import re
import threading
import tempfile
from collections import OrderedDict
from typing import Optional, Dict, Any, List, Tuple, Set
try:
    import orjson as _orjson
except ImportError:
    _orjson = None


def _fast_json_load_file(filepath: str) -> Any:
    if _orjson is not None:
        with open(filepath, "rb") as f:
            return _orjson.loads(f.read())
    with open(filepath, "r", encoding="utf-8") as f:
        return json.load(f)


def _fast_json_dumps_bytes(payload: Any) -> bytes:
    if _orjson is not None:
        return _orjson.dumps(payload)
    return json.dumps(payload, separators=(",", ":")).encode("utf-8")
from datetime import datetime, timezone, timedelta
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware

IST = timezone(timedelta(hours=5, minutes=30))

def get_now_ist() -> datetime:
    return datetime.now(IST)

# Add scripts directory to path to import helpers
PROJECT_ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path.append(os.path.join(PROJECT_ROOT, "scripts"))

from reconciler import (
    reconcile_permits,
    clean_permit_records,
    normalize_pack_size,
    get_reconciliation_summary,
    parse_date_str,
    get_unique_permit_key,
    get_unique_indent_id,
    get_record_effective_date_key,
    normalize_brand_key,
    normalize_size,
    build_historical_sku_rates,
    is_form34_verified_indent,
    has_bl_quantity_mismatch,
    detect_corrupted_indents,
)
import automation_utils
import auth
import datastore_sync
import cost_catalog as cost_cat

# Lazy-loaded heavy modules (pdf_report / ReportLab, sheets_sync / gspread)
# Keeps cold-start VM boot fast and memory footprint minimal on 512MB instances.
def _get_sheets_sync():
    import sheets_sync as _ss
    return _ss

def _get_generate_report_pdf():
    from pdf_report import generate_report_pdf as _grp
    return _grp

import html as _html_mod

_BRAND_ALIAS_CACHE: Dict[str, Any] = {"sig": None, "map": {}}


def base_canonical_brand_key(raw_name: Any) -> str:
    """
    Deterministic canonical key for exact-same physical products split ONLY by
    Assam Excise portal punctuation/backticks/HTML entities/known typo quirks.
    NEVER drops or merges distinct product words (e.g. LUXURY vs RESERVE, SPECIAL, PET, CLASSIC).
    """
    s = _html_mod.unescape(str(raw_name or "")).strip().upper()
    if not s:
        return ""
    s = s.replace("`", "").replace("'", "").replace("\u2019", "")
    s = re.sub(r"\bSEAGRAMSS\b", "SEAGRAMS", s)
    s = re.sub(r"\bWHISKEY\b", "WHISKY", s)
    s = re.sub(r"\bBLENDED\s+SW\b", "BLENDED SCOTCH WHISKY", s)
    return re.sub(r"[^A-Z0-9]", "", s)


def clean_brand_display_name(raw_name: Any) -> str:
    """Unescapes HTML entities (e.g. &amp; -> &) and replaces stray portal backticks with apostrophes."""
    s = _html_mod.unescape(str(raw_name or "")).strip()
    if not s:
        return "Unknown Brand"
    return s.replace("`", "'")


def _load_brand_aliases(config_dir: Optional[str] = None) -> Dict[str, str]:
    """
    Loads curated Brand Family aliases from config/brand_aliases.json (and optional DATA_DIR override).
    Returns mapping: base_canonical_brand_key(member) -> family_display_name.
    """
    paths = [os.path.join(PROJECT_ROOT, "config", "brand_aliases.json")]
    if config_dir:
        cand = os.path.join(config_dir, "brand_aliases.json")
        if os.path.abspath(cand) != os.path.abspath(paths[0]):
            paths.append(cand)
    sig = tuple((p, os.path.getmtime(p) if os.path.exists(p) else 0) for p in paths)
    if _BRAND_ALIAS_CACHE["sig"] == sig:
        return _BRAND_ALIAS_CACHE["map"]

    alias_map: Dict[str, str] = {}
    for p in paths:
        if not os.path.exists(p):
            continue
        try:
            with open(p, "r", encoding="utf-8") as f:
                cfg = json.load(f) or {}
            for fam_display, members in (cfg.get("families") or {}).items():
                fam_clean = clean_brand_display_name(fam_display)
                alias_map[base_canonical_brand_key(fam_clean)] = fam_clean
                for m in (members or []):
                    mk = base_canonical_brand_key(m)
                    if mk:
                        alias_map[mk] = fam_clean
        except Exception as e:
            print(f"⚠️ Failed loading brand_aliases.json ({p}): {e}")

    _BRAND_ALIAS_CACHE["sig"] = sig
    _BRAND_ALIAS_CACHE["map"] = alias_map
    return alias_map


def resolve_canonical_brand(raw_name: Any, alias_map: Optional[Dict[str, str]] = None) -> Tuple[str, Optional[str]]:
    """
    Returns (canonical_key, curated_family_display_name_or_None).
    """
    bk = base_canonical_brand_key(raw_name)
    if not bk:
        return ("UNKNOWNBRAND", None)
    if alias_map and bk in alias_map:
        fam = alias_map[bk]
        return ("FAM:" + base_canonical_brand_key(fam), fam)
    return (bk, None)


app = FastAPI(title="PermTrack - Assam Excise Revenue Tracker")

# Enable CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(GZipMiddleware, minimum_size=1000)

def sync_bundled_data(force: bool = False) -> dict:
    """
    Synchronizes bundled repository configuration and historical datasets
    into the active runtime DATA_DIR (e.g. Fly.io persistent storage /data).
    Preserves data integrity:
    1. Copies missing files.
    2. Overwrites/repairs corrupted or truncated files (e.g. if bundled version has more dispatches/cases).
    3. Merges physical godown counts without overwriting newer live counts.
    """
    bundled_dir = os.path.join(PROJECT_ROOT, "config")
    target_dir = automation_utils.get_data_dir()
    os.makedirs(target_dir, exist_ok=True)
    
    if os.path.abspath(bundled_dir) == os.path.abspath(target_dir):
        return {"status": "skipped", "message": "bundled_dir equals target_dir"}
        
    synced_files = []
    diagnostics = {}
    import shutil
    
    # 1. Sync godown_reconciliation.json
    bundled_recon_path = os.path.join(bundled_dir, "godown_reconciliation.json")
    target_recon_path = os.path.join(target_dir, "godown_reconciliation.json")
    if os.path.exists(bundled_recon_path):
        if not os.path.exists(target_recon_path) or force:
            shutil.copy2(bundled_recon_path, target_recon_path)
            synced_files.append("godown_reconciliation.json (copied)")
        else:
            try:
                with open(bundled_recon_path, "r", encoding="utf-8") as bf:
                    b_data = json.load(bf) or {}
                with open(target_recon_path, "r", encoding="utf-8") as tf:
                    t_data = json.load(tf) or {}
                updated = False
                for k, v in b_data.items():
                    if k not in t_data or (isinstance(v, dict) and t_data.get(k) is None):
                        t_data[k] = v
                        updated = True
                if updated:
                    with open(target_recon_path, "w", encoding="utf-8") as tf:
                        json.dump(t_data, tf, indent=4)
                    synced_files.append("godown_reconciliation.json (merged)")
            except Exception as e_recon:
                print(f"⚠️ Error syncing godown reconciliation: {e_recon}")

    # 2. Sync config.json
    bundled_cfg = os.path.join(bundled_dir, "config.json")
    target_cfg = os.path.join(target_dir, "config.json")
    if os.path.exists(bundled_cfg) and (not os.path.exists(target_cfg) or force):
        shutil.copy2(bundled_cfg, target_cfg)
        synced_files.append("config.json (copied)")

    # 2b. Sync sku_cost_catalog.json (non-destructive merge into DATA_DIR)
    bundled_cc = os.path.join(bundled_dir, "sku_cost_catalog.json")
    target_cc = os.path.join(target_dir, "sku_cost_catalog.json")
    if os.path.exists(bundled_cc):
        if not os.path.exists(target_cc):
            shutil.copy2(bundled_cc, target_cc)
            synced_files.append("sku_cost_catalog.json (copied)")
        else:
            try:
                b_cat = cost_cat.load_cost_catalog(bundled_dir)
                t_cat = cost_cat.load_cost_catalog(target_dir)
                before_n = len(t_cat.get("skus", {}))
                added_n = 0
                for sk, item in (b_cat.get("skus") or {}).items():
                    if sk not in t_cat.get("skus", {}):
                        added_n += cost_cat.upsert_print_indent_lines(t_cat, [item], source=item.get("source", "printindent"))
                if added_n > 0 and len(t_cat.get("skus", {})) > before_n:
                    cost_cat.save_cost_catalog(target_dir, t_cat)
                    synced_files.append(f"sku_cost_catalog.json (+{added_n} bundled)")
            except Exception as e_cc_sync:
                print(f"⚠️ Error syncing sku_cost_catalog.json: {e_cc_sync}")

    # 3. Sync backup_permits_*.json
    bundled_backups = glob.glob(os.path.join(bundled_dir, "backup_permits_*.json"))
    for b_path in bundled_backups:
        fname = os.path.basename(b_path)
        t_path = os.path.join(target_dir, fname)
        if not os.path.exists(t_path) or force:
            shutil.copy2(b_path, t_path)
            synced_files.append(f"{fname} (copied new or forced)")
        else:
            try:
                with open(b_path, "r", encoding="utf-8") as bf:
                    b_records = json.load(bf) or []
                with open(t_path, "r", encoding="utf-8") as tf:
                    t_records = json.load(tf) or []
                    
                b_comp = [r for r in b_records if str(r.get("Status", "")).upper() == "COMPLETED"]
                t_comp = [r for r in t_records if str(r.get("Status", "")).upper() == "COMPLETED"]
                
                b_cases = sum(float(r.get("Cases") or 0) for r in b_comp)
                t_cases = sum(float(r.get("Cases") or 0) for r in t_comp)
                
                diagnostics[fname] = {
                    "b_len": len(b_records), "t_len": len(t_records),
                    "b_comp": len(b_comp), "t_comp": len(t_comp),
                    "b_cases": b_cases, "t_cases": t_cases
                }
                
                # If bundled has more completed records or cases (e.g. Oct 26 has 1453 vs 0 on Fly volume)
                if len(b_comp) > len(t_comp) or (b_cases > t_cases + 1.0):
                    shutil.copy2(b_path, t_path)
                    synced_files.append(f"{fname} (repaired: {len(b_comp)} comp vs {len(t_comp)})")
                elif len(t_comp) > len(b_comp) and len(b_comp) > 0:
                    t_keys = {get_unique_permit_key(r) for r in t_records}
                    merged = list(t_records)
                    added = 0
                    for br in b_records:
                        bk = get_unique_permit_key(br)
                        if bk not in t_keys:
                            merged.append(br)
                            t_keys.add(bk)
                            added += 1
                    if added > 0:
                        with open(t_path, "w", encoding="utf-8") as wf:
                            json.dump(merged, wf, indent=4)
                        synced_files.append(f"{fname} (merged {added} records)")
            except Exception as e_sync:
                diagnostics[fname] = {"error": str(e_sync)}
                print(f"⚠️ Error comparing backup {fname}: {e_sync}")

    # Ensure backup_permits_latest.json exists
    t_latest = os.path.join(target_dir, "backup_permits_latest.json")
    b_latest = os.path.join(bundled_dir, "backup_permits_latest.json")
    if os.path.exists(b_latest) and (not os.path.exists(t_latest) or force):
        shutil.copy2(b_latest, t_latest)
        synced_files.append("backup_permits_latest.json (copied)")
        
    print(f"✅ Bundled data sync completed. Synced files: {len(synced_files)}")
    return {"status": "success", "synced_files": synced_files, "diagnostics": diagnostics}

@app.get("/healthz")
async def healthz():
    """Lightweight liveness probe for Fly.io HTTP health checks (zero I/O)."""
    return {"status": "ok"}

def _get_bundled_sig(bundled_dir: str) -> str:
    files = sorted(glob.glob(os.path.join(bundled_dir, "backup_permits_*.json")))
    total_size = 0
    for fp in files:
        try:
            total_size += os.path.getsize(fp)
        except Exception:
            pass
    return f"{len(files)}:{total_size}"

def _run_background_startup_sync():
    """Runs bundled sync, GitHub data-store pull, and day-horizon pre-warm without blocking port 8080."""
    target_dir = automation_utils.get_data_dir()
    bundled_dir = os.path.join(PROJECT_ROOT, "config")
    sig_file = os.path.join(target_dir, ".bundled_sync_sig")
    try:
        current_sig = _get_bundled_sig(bundled_dir)
        prev_sig = ""
        if os.path.exists(sig_file):
            try:
                with open(sig_file, "r", encoding="utf-8") as sf:
                    prev_sig = sf.read().strip()
            except Exception:
                pass
        if prev_sig != current_sig:
            sync_bundled_data()
            try:
                os.makedirs(target_dir, exist_ok=True)
                with open(sig_file, "w", encoding="utf-8") as sf:
                    sf.write(current_sig)
            except Exception:
                pass
        else:
            print("⚡ Bundled data already synced for this image; skipping 55-file scan.")
    except Exception as e:
        print(f"⚠️ Startup bundled sync failed: {e}")

    # Pre-warm the default lightweight Day view BEFORE remote GitHub network I/O
    # so the very first user request after Fly cold-start hits RAM/disk cache in milliseconds.
    try:
        _ensure_lite_index_loaded(target_dir)
        _compute_movement_analytics_sync(mode="day", include_permits=False)
        print("⚡ Startup pre-warm completed for default Day horizon.")
    except Exception as e_pw:
        print(f"⚠️ Startup pre-warm warning: {e_pw}")

    # Yield CPU briefly so any incoming HTTP request that triggered cold-wake completes first
    # before running remote GitHub data-store checks.
    time.sleep(2.0)

    try:
        res = datastore_sync.sync_from_github_datastore(target_dir, force=True)
        if res.get("updated_files"):
            with _FILE_RECORDS_LOCK:
                _FILE_RECORDS_CACHE.clear()
            _FILE_COMPLETED_IIDS_CACHE.clear()
            _RECONCILED_PENDING_CACHE.clear()
            _MOVEMENT_RESPONSE_CACHE.clear()
            _compute_movement_analytics_sync(mode="day", include_permits=False)
    except Exception as e_ds:
        print(f"⚠️ Startup GitHub data-store sync warning: {e_ds}")


_BG_DS_SYNC_LOCK = threading.Lock()
_BG_DS_SYNC_RUNNING = False


def _trigger_async_datastore_sync(config_dir: str) -> None:
    """Triggers a non-blocking GitHub data-store check in a background thread so HTTP requests never stall."""
    global _BG_DS_SYNC_RUNNING
    if _BG_DS_SYNC_RUNNING:
        return
    if not _BG_DS_SYNC_LOCK.acquire(blocking=False):
        return
    _BG_DS_SYNC_RUNNING = True

    def _worker():
        global _BG_DS_SYNC_RUNNING
        try:
            ds_res = datastore_sync.sync_from_github_datastore(config_dir, force=False)
            if ds_res.get("updated_files"):
                with _FILE_RECORDS_LOCK:
                    _FILE_RECORDS_CACHE.clear()
                _FILE_COMPLETED_IIDS_CACHE.clear()
                _RECONCILED_PENDING_CACHE.clear()
                with _MOVEMENT_CACHE_LOCK:
                    _MOVEMENT_RESPONSE_CACHE.clear()
        except Exception as e_ds:
            print(f"⚠️ Background data-store check warning: {e_ds}")
        finally:
            _BG_DS_SYNC_RUNNING = False
            try:
                _BG_DS_SYNC_LOCK.release()
            except Exception:
                pass

    threading.Thread(target=_worker, daemon=True).start()

@app.on_event("startup")
async def on_startup():
    # Launch sync in background thread so uvicorn binds port 8080 immediately (~1.5s vs 8.5s)
    asyncio.create_task(run_in_threadpool(_run_background_startup_sync))

# -------------------------------------------------------------
# Authentication & Access Control Endpoints
# -------------------------------------------------------------
@app.post("/api/auth/login")
async def auth_login(request: Request):
    """
    Validates executive credentials and creates an HMAC-SHA256 session cookie.
    """
    try:
        body = await request.json()
        username = body.get("username", "").strip()
        password = body.get("password", "")
        remember_me = bool(body.get("remember_me", False))

        user = auth.authenticate_user(username, password)
        if not user:
            return JSONResponse(
                status_code=401,
                content={"status": "error", "error": "Invalid username or password"}
            )

        token = auth.create_session_token(user["username"], remember_me=remember_me)
        max_age = (30 * 24 * 3600) if remember_me else (24 * 3600)

        response = JSONResponse(content={
            "status": "success",
            "token": token,
            "user": user
        })

        is_https = request.url.scheme == "https" or request.headers.get("x-forwarded-proto", "").lower() == "https"
        response.set_cookie(
            key="permtrack_session",
            value=token,
            max_age=max_age,
            httponly=True,
            samesite="lax",
            secure=is_https
        )
        return response
    except Exception as e:
        return JSONResponse(status_code=500, content={"error": f"Login failed: {str(e)}"})

@app.get("/api/auth/status")
async def auth_status(request: Request):
    """
    Returns authentication state for current browser session.
    """
    user = auth.get_current_user(request)
    if user:
        return JSONResponse(content={"authenticated": True, "user": user})
    return JSONResponse(content={"authenticated": False})

@app.post("/api/auth/logout")
async def auth_logout():
    """
    Clears the session cookie.
    """
    response = JSONResponse(content={"status": "success", "message": "Logged out successfully"})
    response.delete_cookie("permtrack_session")
    return response

# Serve static frontend files with aggressive immutable caching for versioned (?v=...) assets
STATIC_DIR = os.path.join(PROJECT_ROOT, "static")

class CachedStaticFiles(StaticFiles):
    async def get_response(self, path: str, scope):
        response = await super().get_response(path, scope)
        if response.status_code == 200:
            qs = scope.get("query_string", b"")
            if b"v=" in qs:
                response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
            else:
                response.headers["Cache-Control"] = "public, max-age=3600"
        return response

app.mount("/static", CachedStaticFiles(directory=STATIC_DIR), name="static")

_INDEX_HTML_CACHE = {"mtime": 0.0, "content": None}

@app.get("/", response_class=HTMLResponse)
async def read_root():
    index_path = os.path.join(STATIC_DIR, "index.html")
    if os.path.exists(index_path):
        try:
            mtime = os.path.getmtime(index_path)
            if _INDEX_HTML_CACHE["content"] is None or _INDEX_HTML_CACHE["mtime"] != mtime:
                with open(index_path, "r", encoding="utf-8") as f:
                    _INDEX_HTML_CACHE["content"] = f.read()
                    _INDEX_HTML_CACHE["mtime"] = mtime
            return HTMLResponse(
                content=_INDEX_HTML_CACHE["content"],
                headers={"Cache-Control": "no-cache, must-revalidate"}
            )
        except Exception:
            with open(index_path, "r", encoding="utf-8") as f:
                return HTMLResponse(content=f.read(), headers={"Cache-Control": "no-cache, must-revalidate"})
    return HTMLResponse(content="<h1>Permit Tracker Dashboard</h1><p>Static index.html not found.</p>", status_code=404)

@app.get("/sw.js")
async def serve_service_worker():
    sw_path = os.path.join(STATIC_DIR, "sw.js")
    if os.path.exists(sw_path):
        with open(sw_path, "r", encoding="utf-8") as f:
            return Response(
                content=f.read(),
                media_type="application/javascript",
                headers={
                    "Cache-Control": "no-cache, must-revalidate",
                    "Service-Worker-Allowed": "/"
                }
            )
    return Response(status_code=404)

def get_sorted_backup_files(config_dir):
    """
    Returns backup files sorted chronologically by date key (YYYYMMDD) descending,
    with mtime as secondary tiebreaker.
    """
    files = glob.glob(os.path.join(config_dir, "backup_permits_*.json"))
    files = [f for f in files if "latest.json" not in f]
    
    def sort_key(filepath):
        basename = os.path.basename(filepath)
        ts = basename.replace("backup_permits_", "").replace(".json", "")
        date_key = ts.split("_")[0]
        try:
            mtime = os.path.getmtime(filepath)
        except:
            mtime = 0
        return (date_key if date_key.isdigit() and len(date_key) == 8 else "00000000", mtime)
        
    files.sort(key=sort_key, reverse=True)
    return files

@app.get("/api/today-permits")
async def get_today_permits(request: Request, filename: str = None, lookback_days: int = 7):
    """
    Returns latest scraped permits or specified backup file with 7-day carry-over reconciliation.
    Requires authenticated executive session.
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})

    global LATEST_WEBHOOK_DATA
    config_dir = automation_utils.get_data_dir()
    latest_backup = None
    
    if not filename and LATEST_WEBHOOK_DATA:
        data = LATEST_WEBHOOK_DATA
        latest_backup_name = "latest_webhook.json"
    else:
        if filename:
            filename = os.path.basename(filename)
            target_path = os.path.join(config_dir, filename)
            if not os.path.exists(target_path) or not filename.startswith("backup_permits_"):
                return JSONResponse(status_code=404, content={"error": "Backup file not found"})
            latest_backup = target_path
        else:
            backup_files = get_sorted_backup_files(config_dir)
            
            if not backup_files:
                fallback = os.path.join(config_dir, "backup_permits_latest.json")
                if os.path.exists(fallback):
                    latest_backup = fallback
                else:
                    return JSONResponse(content={"date": None, "pending": [], "completed": [], "summary": {}})
            else:
                latest_backup = backup_files[0]
            
        try:
            with open(latest_backup, "r") as f:
                data = json.load(f)
            latest_backup_name = os.path.basename(latest_backup)
        except Exception as e:
            return JSONResponse(
                status_code=500,
                content={"error": f"Failed to read latest backup data: {str(e)}"}
            )
            
    target_date = None
    target_date_key = None
    
    # Try extracting target_date_key from filename first
    if latest_backup_name:
        import re
        m = re.search(r'backup_permits_(\d{8})', latest_backup_name)
        if m:
            target_date_key = m.group(1)
            try:
                from reconciler import parse_date_str
                target_dt = datetime.strptime(target_date_key, "%Y%m%d")
                target_date = target_dt.strftime("%d-%b-%Y")
            except Exception:
                pass

    if not target_date:
        for item in data:
            if item.get("Date"):
                target_date = item.get("Date")
                break
        if target_date:
            from reconciler import parse_date_str
            dt = parse_date_str(target_date)
            if dt:
                target_date_key = dt.strftime("%Y%m%d")
            
    # Apply reconciliation across past lookback_days
    reconciled_data = reconcile_permits(data, target_date, config_dir, lookback_days=lookback_days)
    
    pending = []
    completed = []
    
    all_completed_indents_global = set()
    for bf in glob.glob(os.path.join(config_dir, "backup_permits_*.json")):
        if "latest.json" in bf:
            continue
        try:
            with open(bf, "r", encoding="utf-8") as fp:
                bdata = json.load(fp) or []
            for it in bdata:
                if str(it.get("Status", "")).upper() == "COMPLETED" or str(it.get("Transit Pass", "")).upper().startswith("TP"):
                    all_completed_indents_global.add(get_unique_indent_id(it))
        except Exception:
            pass

    for item in reconciled_data:
        status = item.get("Status", "").upper()
        iid = get_unique_indent_id(item)
        if status == "PENDING":
            if iid in all_completed_indents_global:
                continue
            pending.append(item)
        elif status == "COMPLETED":
            # Strict date partition guard: completed dispatches must strictly match target date
            if target_date_key:
                from reconciler import get_record_effective_date_key
                eff_k = get_record_effective_date_key(item, default_date_key=target_date_key)
                if eff_k != target_date_key:
                    continue
            completed.append(item)

    summary_metrics = get_reconciliation_summary(pending + completed)
    
    last_updated_str = "Live (Updated)"
    last_updated_ts = None
    if latest_backup and os.path.exists(latest_backup):
        try:
            mtime = os.path.getmtime(latest_backup)
            last_updated_ts = mtime
            from datetime import datetime, timezone, timedelta
            ist = timezone(timedelta(hours=5, minutes=30))
            dt_ist = datetime.fromtimestamp(mtime, tz=ist)
            last_updated_str = dt_ist.strftime("%d-%b-%Y, %I:%M %p")
        except Exception:
            pass

    no_cache_headers = {
        "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0",
        "Pragma": "no-cache",
        "Expires": "0"
    }

    return JSONResponse(content={
        "date": target_date,
        "filename": latest_backup_name,
        "last_updated": last_updated_str,
        "last_updated_ts": last_updated_ts,
        "pending": pending,
        "completed": completed,
        "summary": summary_metrics
    }, headers=no_cache_headers)

@app.get("/api/download-pdf")
async def download_pdf_report(request: Request, filename: str = None):
    """
    Retrieves selected permit JSON file and returns PDF report.
    Requires authenticated executive session.
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})

    config_dir = automation_utils.get_data_dir()
    
    if filename:
        filename = os.path.basename(filename)
        target_path = os.path.join(config_dir, filename)
        if not os.path.exists(target_path) or not filename.startswith("backup_permits_"):
            return JSONResponse(status_code=404, content={"error": "Backup file not found"})
        latest_backup = target_path
    else:
        backup_files = get_sorted_backup_files(config_dir)
        if not backup_files:
            fallback = os.path.join(config_dir, "backup_permits_latest.json")
            if os.path.exists(fallback):
                latest_backup = fallback
            else:
                return JSONResponse(
                    status_code=404,
                    content={"error": "No cached permit files found to generate PDF report."}
                )
        else:
            latest_backup = backup_files[0]
        
    try:
        with open(latest_backup, "r") as f:
            data = json.load(f)
            
        pdf_bytes = _get_generate_report_pdf()(data)
        
        target_date = "report"
        for item in data:
            if item.get("Date"):
                target_date = item.get("Date").replace("-", "_")
                break
                
        headers = {
            "Content-Disposition": f"attachment; filename=permit_report_{target_date}.pdf"
        }
        
        return Response(content=pdf_bytes, media_type="application/pdf", headers=headers)
    except Exception as e:
        return JSONResponse(
            status_code=500,
            content={"error": f"Failed to generate PDF: {str(e)}"}
        )

@app.get("/api/backups")
async def get_backups(request: Request):
    """
    Returns deduplicated, hierarchically sorted list of available date backups.
    Requires authenticated executive session.
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})
    config_dir = automation_utils.get_data_dir()
    backup_files = glob.glob(os.path.join(config_dir, "backup_permits_*.json"))
    backup_files = [f for f in backup_files if "latest.json" not in f]
    
    by_date = {}
    today_str = get_now_ist().strftime("%Y%m%d")
    yesterday_str = (get_now_ist() - timedelta(days=1)).strftime("%Y%m%d")
    
    for filepath in backup_files:
        basename = os.path.basename(filepath)
        ts = basename.replace("backup_permits_", "").replace(".json", "")
        date_key = ts.split("_")[0]
        
        if not date_key.isdigit() or len(date_key) != 8 or date_key < "20260101":
            continue
            
        try:
            mtime = os.path.getmtime(filepath)
        except Exception:
            mtime = 0

        ts_val = ts
        if date_key not in by_date or ts_val > by_date[date_key].get("ts", "") or (ts_val == by_date[date_key].get("ts", "") and mtime > by_date[date_key]["mtime"]):
            by_date[date_key] = {
                "filepath": filepath,
                "filename": basename,
                "mtime": mtime,
                "date_key": date_key,
                "ts": ts_val
            }
            
    sorted_dates = sorted(by_date.keys(), reverse=True)
    
    results = []
    for date_key in sorted_dates:
        item = by_date[date_key]
        year = date_key[0:4]
        month = date_key[4:6]
        day = date_key[6:8]
        
        try:
            dt = datetime(int(year), int(month), int(day), tzinfo=IST)
            formatted_date = dt.strftime("%d-%b-%Y")
            day_of_week = dt.strftime("%a")
            month_year = dt.strftime("%B %Y")
        except:
            formatted_date = f"{day}-{month}-{year}"
            day_of_week = ""
            month_year = ""
            
        if date_key == today_str:
            display_name = f"Today ({formatted_date})"
        elif date_key == yesterday_str:
            display_name = f"Yesterday ({formatted_date})"
        else:
            display_name = formatted_date

        total_count = 0
        dispatched_count = 0
        pending_count = 0
        try:
            with open(item["filepath"], "r", encoding="utf-8") as bf:
                bdata = json.load(bf)
                if isinstance(bdata, list):
                    total_count = len(bdata)
                    for rec in bdata:
                        if rec.get("Status") == "PENDING":
                            pending_count += 1
                        else:
                            dispatched_count += 1
                elif isinstance(bdata, dict):
                    comp = bdata.get("completed", [])
                    pend = bdata.get("pending", [])
                    dispatched_count = len(comp)
                    pending_count = len(pend)
                    total_count = dispatched_count + pending_count
        except Exception:
            pass

        # Option B: Closed / No Data if dispatched_count == 0 (no loading occurred that day)
        is_closed = (dispatched_count == 0)
            
        results.append({
            "filename": item["filename"],
            "display": display_name,
            "date_key": date_key,
            "formatted_date": formatted_date,
            "day_of_week": day_of_week,
            "month_year": month_year,
            "total_count": total_count,
            "dispatched_count": dispatched_count,
            "pending_count": pending_count,
            "is_closed": is_closed
        })
        
    return JSONResponse(
        content=results,
        headers={
            "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0",
            "Pragma": "no-cache",
            "Expires": "0"
        }
    )

GODOWN_RECON_FILE = "godown_reconciliation.json"
_GODOWN_LOCK = threading.Lock()

def normalize_recon_date_key(key: Any) -> str:
    """
    Standardizes any date key (e.g. 'backup_permits_20261003_000000.json' or '20261003')
    into a clean 8-digit YYYYMMDD string.
    """
    if not key:
        return ""
    s = str(key).strip()
    m = re.search(r"(\d{8})", s)
    if m:
        return m.group(1)
    return s.replace(".json", "").strip()

def load_normalized_godown_recon(config_dir: str) -> Dict[str, Any]:
    """
    Loads godown_reconciliation.json, safely migrating legacy keys to 8-digit YYYYMMDD format
    without losing any saved counts or notes.
    """
    recon_filepath = os.path.join(config_dir, GODOWN_RECON_FILE)
    if not os.path.exists(recon_filepath):
        return {}
    try:
        with open(recon_filepath, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return {}
        normalized = {}
        has_legacy = False
        for k, v in data.items():
            norm_k = normalize_recon_date_key(k)
            if norm_k != k:
                has_legacy = True
            if norm_k not in normalized:
                normalized[norm_k] = v
            else:
                existing = normalized[norm_k]
                if v.get("godown_cases") is not None and existing.get("godown_cases") is None:
                    normalized[norm_k] = v
                elif str(v.get("updated_at", "")) > str(existing.get("updated_at", "")):
                    normalized[norm_k] = v
        if has_legacy:
            try:
                with open(recon_filepath, "w", encoding="utf-8") as wf:
                    json.dump(normalized, wf, indent=2)
            except Exception:
                pass
        return normalized
    except Exception:
        return {}

_FILE_RECORDS_CACHE: "OrderedDict[str, Tuple[float, List[Dict[str, Any]]]]" = OrderedDict()
_FILE_RECORDS_CACHE_MAX = 2
_FILE_RECORDS_LOCK = threading.Lock()
_FILE_COMPLETED_IIDS_CACHE: Dict[str, Tuple[float, Set[str]]] = {}

# Compact per-file summary index (~1-2 MB RAM total for 100+ backups, persisted to DATA_DIR/.lite_index_v1.json)
# Allows skipping historical files outside the active 35-day window while keeping all-time retailer order counts
# and canonical brand frequencies 100% exact.
_FILE_LITE_INDEX: Dict[str, Dict[str, Any]] = {}
_FILE_LITE_INDEX_LOADED_DIR: Optional[str] = None
_FILE_LITE_INDEX_LOCK = threading.Lock()
_LITE_INDEX_FILENAME = ".lite_index_v1.json"


def _ensure_lite_index_loaded(config_dir: str) -> None:
    global _FILE_LITE_INDEX_LOADED_DIR
    if _FILE_LITE_INDEX_LOADED_DIR == config_dir:
        return
    with _FILE_LITE_INDEX_LOCK:
        if _FILE_LITE_INDEX_LOADED_DIR == config_dir:
            return
        idx_path = os.path.join(config_dir, _LITE_INDEX_FILENAME)
        if os.path.exists(idx_path):
            try:
                with open(idx_path, "r", encoding="utf-8") as f:
                    raw = json.load(f)
                if isinstance(raw, dict):
                    for fname, entry in raw.items():
                        if isinstance(entry, dict) and "mtime" in entry:
                            _FILE_LITE_INDEX[os.path.join(config_dir, fname)] = entry
            except Exception as e:
                print(f"⚠️ Could not load lite index: {e}")
        _FILE_LITE_INDEX_LOADED_DIR = config_dir


def _persist_lite_index(config_dir: str) -> None:
    idx_path = os.path.join(config_dir, _LITE_INDEX_FILENAME)
    try:
        with _FILE_LITE_INDEX_LOCK:
            compact = {}
            for fp, entry in _FILE_LITE_INDEX.items():
                if os.path.dirname(fp) == config_dir and os.path.exists(fp):
                    compact[os.path.basename(fp)] = entry
        tmp_path = idx_path + ".tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(compact, f, separators=(",", ":"))
        os.replace(tmp_path, idx_path)
    except Exception:
        pass


def _build_lite_entry_from_recs(recs: List[Dict[str, Any]], f_date_key: str, mtime: float, fsize: int) -> Dict[str, Any]:
    eff_dates: Set[str] = set()
    completed_iids: Set[str] = set()
    party_pids: Dict[str, Set[str]] = {}
    brand_raw_freq: Dict[str, int] = {}
    seen_pkeys: Set[str] = set()

    for raw_rec in recs:
        st = str(raw_rec.get("Status") or "").strip().upper()
        tp = str(raw_rec.get("Transit Pass") or "").strip().upper()
        if st == "COMPLETED" or tp.startswith("TP"):
            completed_iids.add(get_unique_indent_id(raw_rec))
        if st != "COMPLETED" or not tp.startswith("TP"):
            continue
        pname_up = str(raw_rec.get("Product Name") or "").upper()
        if "VERIFIED DISPATCH BALANCE" in pname_up:
            continue
        pkey = get_unique_permit_key(raw_rec)
        if pkey in seen_pkeys:
            continue
        seen_pkeys.add(pkey)
        eff_k = get_record_effective_date_key(raw_rec, default_date_key=f_date_key)
        eff_dates.add(eff_k)
        pt = raw_rec.get("Retailer Name") or raw_rec.get("Licensee Name") or "Unknown Licensee"
        pid = str(raw_rec.get("Permit Number") or raw_rec.get("Transit Pass") or raw_rec.get("Indent Number") or "").strip()
        if pid:
            party_pids.setdefault(pt, set()).add(pid)
        rb = str(raw_rec.get("Product Name") or "Unknown Brand").strip()
        brand_raw_freq[rb] = brand_raw_freq.get(rb, 0) + 1

    return {
        "mtime": round(mtime, 3),
        "size": fsize,
        "eff_dates": sorted(eff_dates),
        "completed_iids": sorted(completed_iids),
        "party_pids": {k: sorted(v) for k, v in party_pids.items()},
        "brand_raw_freq": brand_raw_freq,
    }


def _get_file_lite_entry(filepath: str, f_date_key: str, config_dir: str) -> Tuple[Dict[str, Any], bool]:
    """Returns (lite_entry, was_newly_built). Zero disk JSON parse if (mtime, size) matches cache."""
    _ensure_lite_index_loaded(config_dir)
    try:
        st = os.stat(filepath)
        mtime = round(st.st_mtime, 3)
        fsize = st.st_size
    except Exception:
        mtime, fsize = 0.0, 0

    existing = _FILE_LITE_INDEX.get(filepath)
    if existing and existing.get("mtime") == mtime and existing.get("size") == fsize:
        return (existing, False)

    recs = get_cached_backup_records(filepath)
    entry = _build_lite_entry_from_recs(recs, f_date_key, mtime, fsize)
    with _FILE_LITE_INDEX_LOCK:
        _FILE_LITE_INDEX[filepath] = entry
    _FILE_COMPLETED_IIDS_CACHE[filepath] = (mtime, set(entry["completed_iids"]))
    return (entry, True)

def _extract_completed_iids(recs: List[Dict[str, Any]]) -> Set[str]:
    completed: Set[str] = set()
    for it in recs:
        st = str(it.get("Status") or "").strip().upper()
        tp = str(it.get("Transit Pass") or "").strip().upper()
        if st == "COMPLETED" or tp.startswith("TP"):
            completed.add(get_unique_indent_id(it))
    return completed

def get_cached_completed_iids(filepath: str) -> Set[str]:
    """
    Lightweight cache of completed indent IDs per backup file (reuses persisted lite index when available).
    """
    try:
        st = os.stat(filepath)
        mtime = round(st.st_mtime, 3)
        fsize = st.st_size
    except Exception:
        mtime, fsize = 0.0, 0
    cached = _FILE_COMPLETED_IIDS_CACHE.get(filepath)
    if cached is not None and cached[0] == mtime:
        return cached[1]
    _ensure_lite_index_loaded(os.path.dirname(filepath))
    lite = _FILE_LITE_INDEX.get(filepath)
    if lite and lite.get("mtime") == mtime and lite.get("size") == fsize:
        iids = set(lite.get("completed_iids") or ())
        _FILE_COMPLETED_IIDS_CACHE[filepath] = (mtime, iids)
        return iids
    if filepath in _FILE_RECORDS_CACHE and round(_FILE_RECORDS_CACHE[filepath][0], 3) == mtime:
        iids = _extract_completed_iids(_FILE_RECORDS_CACHE[filepath][1])
        _FILE_COMPLETED_IIDS_CACHE[filepath] = (mtime, iids)
        return iids
    recs: List[Dict[str, Any]] = []
    try:
        with open(filepath, "r", encoding="utf-8") as f:
            bdata = json.load(f)
        if isinstance(bdata, list):
            recs = bdata
        elif isinstance(bdata, dict):
            recs = (bdata.get("completed") or []) + (bdata.get("pending") or [])
    except Exception:
        recs = []
    iids = _extract_completed_iids(recs)
    _FILE_COMPLETED_IIDS_CACHE[filepath] = (mtime, iids)
    return iids

def get_cached_backup_records(filepath: str) -> List[Dict[str, Any]]:
    """
    Thread-safe bounded LRU cache of parsed JSON records in memory, reloading when mtime changes.
    Keeps RAM low on 512MB Fly.io VMs by evicting least-recently-used backup files.
    """
    try:
        mtime = os.path.getmtime(filepath)
    except Exception:
        mtime = 0
    with _FILE_RECORDS_LOCK:
        cached = _FILE_RECORDS_CACHE.get(filepath)
        if cached is not None and cached[0] == mtime:
            _FILE_RECORDS_CACHE.move_to_end(filepath)
            return cached[1]
    recs = []
    try:
        bdata = _fast_json_load_file(filepath)
        if isinstance(bdata, list):
            recs = bdata
        elif isinstance(bdata, dict):
            recs = (bdata.get("completed") or []) + (bdata.get("pending") or [])
    except Exception:
        recs = []
    iids = _extract_completed_iids(recs)
    with _FILE_RECORDS_LOCK:
        _FILE_RECORDS_CACHE[filepath] = (mtime, recs)
        _FILE_RECORDS_CACHE.move_to_end(filepath)
        _FILE_COMPLETED_IIDS_CACHE[filepath] = (round(mtime, 3), iids)
        while len(_FILE_RECORDS_CACHE) > _FILE_RECORDS_CACHE_MAX:
            _FILE_RECORDS_CACHE.popitem(last=False)
    return recs

_CACHED_SKU_RATES: Optional[Dict[str, float]] = None
_CACHED_SKU_RATES_MTIME: float = 0.0
_CACHED_SKU_RATES_LAST_CHECK: float = 0.0

def get_cached_sku_rates(config_dir: str) -> Dict[str, float]:
    """
    Returns historical SKU case rates, preferring cached config/sku_rates.json if available.
    Invalidates when the newest backup's mtime changes or after 10 minutes.
    """
    global _CACHED_SKU_RATES, _CACHED_SKU_RATES_MTIME, _CACHED_SKU_RATES_LAST_CHECK
    now = time.time()
    
    max_mtime = 0.0
    backup_files = glob.glob(os.path.join(config_dir, "backup_permits_*.json"))
    for bf in backup_files:
        if "latest.json" in bf:
            continue
        try:
            mt = os.path.getmtime(bf)
            if mt > max_mtime:
                max_mtime = mt
        except Exception:
            pass

    if _CACHED_SKU_RATES is not None:
        if max_mtime <= _CACHED_SKU_RATES_MTIME and (now - _CACHED_SKU_RATES_LAST_CHECK < 600):
            return _CACHED_SKU_RATES

    sku_file = os.path.join(config_dir, "sku_rates.json")
    if os.path.exists(sku_file):
        try:
            with open(sku_file, "r", encoding="utf-8") as sf:
                rates = json.load(sf)
                if isinstance(rates, dict) and rates:
                    _CACHED_SKU_RATES = rates
                    _CACHED_SKU_RATES_MTIME = max_mtime
                    _CACHED_SKU_RATES_LAST_CHECK = now
                    return _CACHED_SKU_RATES
        except Exception:
            pass

    _CACHED_SKU_RATES = build_historical_sku_rates(config_dir)
    _CACHED_SKU_RATES_MTIME = max_mtime
    _CACHED_SKU_RATES_LAST_CHECK = now
    return _CACHED_SKU_RATES

_COST_CATALOG_CACHE: Dict[str, Any] = {"mtime": -1.0, "data": None}

def get_cached_cost_catalog(config_dir: str) -> Dict[str, Any]:
    """Loads sku_cost_catalog.json with mtime-based caching (O(1) on steady state)."""
    bundled_dir = os.path.join(PROJECT_ROOT, "config")
    p_primary = cost_cat.get_cost_catalog_path(config_dir)
    p_bundled = cost_cat.get_cost_catalog_path(bundled_dir)
    mt = 0.0
    for p in (p_primary, p_bundled):
        if os.path.exists(p):
            try:
                mt = max(mt, os.path.getmtime(p))
            except Exception:
                pass
    if _COST_CATALOG_CACHE["data"] is not None and mt == _COST_CATALOG_CACHE["mtime"]:
        return _COST_CATALOG_CACHE["data"]
    data = cost_cat.load_cost_catalog(config_dir, fallback_dir=bundled_dir)
    _COST_CATALOG_CACHE["mtime"] = mt
    _COST_CATALOG_CACHE["data"] = data
    return data

_RECONCILED_PENDING_CACHE: "OrderedDict[Tuple[str, float], List[Dict[str, Any]]]" = OrderedDict()
_RECONCILED_PENDING_CACHE_MAX = 12

def get_cached_reconciled_pending(
    target_recon_date_key: str,
    config_dir: str,
    by_date: Dict[str, Dict[str, Any]]
) -> List[Dict[str, Any]]:
    """
    Small in-memory cache for reconciled pending snapshot per
    (target_date_key, max_mtime_of_8_relevant_backups).
    Results are byte-identical to the uncached path.
    """
    global _RECONCILED_PENDING_CACHE
    if target_recon_date_key not in by_date:
        return []

    try:
        t_dt = datetime.strptime(target_recon_date_key, "%Y%m%d")
        t_date_only = t_dt.date()
        min_date_only = t_date_only - timedelta(days=7)
    except Exception:
        t_dt = None
        t_date_only = None
        min_date_only = None

    relevant_mtimes = [by_date[target_recon_date_key].get("mtime", 0.0)]
    if t_date_only and min_date_only:
        for dk, finfo in by_date.items():
            try:
                b_dt = datetime.strptime(dk, "%Y%m%d").date()
                if min_date_only <= b_dt < t_date_only:
                    relevant_mtimes.append(finfo.get("mtime", 0.0))
            except Exception:
                pass

    cache_key = (target_recon_date_key, max(relevant_mtimes) if relevant_mtimes else 0.0)
    if cache_key in _RECONCILED_PENDING_CACHE:
        _RECONCILED_PENDING_CACHE.move_to_end(cache_key)
        return [dict(r) for r in _RECONCILED_PENDING_CACHE[cache_key]]

    # Pre-collect all completed indents across all available backups using lightweight ID cache
    all_completed_iids = set()
    for _, finfo in by_date.items():
        all_completed_iids.update(get_cached_completed_iids(finfo["filepath"]))

    t_finfo = by_date[target_recon_date_key]
    raw_target_records = get_cached_backup_records(t_finfo["filepath"])
    t_date_str = t_dt.strftime("%d-%b-%Y") if t_dt else None
    reconciled_target = reconcile_permits(
        raw_target_records,
        t_date_str,
        config_dir,
        lookback_days=7,
        precomputed_completed_indents=all_completed_iids,
    )

    pending_list = [
        r for r in reconciled_target
        if str(r.get("Status") or "").strip().upper() == "PENDING"
        and get_unique_indent_id(r) not in all_completed_iids
    ]

    _RECONCILED_PENDING_CACHE[cache_key] = pending_list
    _RECONCILED_PENDING_CACHE.move_to_end(cache_key)
    while len(_RECONCILED_PENDING_CACHE) > _RECONCILED_PENDING_CACHE_MAX:
        _RECONCILED_PENDING_CACHE.popitem(last=False)
    return [dict(r) for r in pending_list]

def parse_flexible_date(date_str: Optional[str]) -> Optional[datetime]:
    """
    Parses flexible date formats (YYYY-MM-DD, YYYYMMDD, DD-MM-YYYY, DD-Mon-YYYY) into IST datetime.
    """
    if not date_str:
        return None
    s = str(date_str).strip()
    if not s:
        return None
    for fmt in ("%Y-%m-%d", "%Y%m%d", "%d-%m-%Y", "%d-%b-%Y", "%d/%m/%Y"):
        try:
            return datetime.strptime(s, fmt).replace(tzinfo=IST)
        except Exception:
            pass
    return None

def find_prev_operating_date(sorted_available_dates: List[str], before_key: str, by_date: Dict[str, Any]) -> Optional[str]:
    """
    Finds the latest available date strictly before before_key that has at least one completed TP dispatch.
    Checks the persisted lite index first to avoid unnecessary disk reads on cold boot.
    """
    for dk in reversed([k for k in sorted_available_dates if k < before_key]):
        finfo = by_date.get(dk)
        if not finfo:
            continue
        fpath = finfo["filepath"]
        config_dir = os.path.dirname(fpath)
        _ensure_lite_index_loaded(config_dir)
        lite = _FILE_LITE_INDEX.get(fpath)
        if lite is not None:
            try:
                st = os.stat(fpath)
                if lite.get("mtime") == round(st.st_mtime, 3) and lite.get("size") == st.st_size:
                    if lite.get("eff_dates"):
                        return dk
                    continue
            except Exception:
                pass
        recs = get_cached_backup_records(fpath)
        for r in recs:
            if str(r.get("Status") or "").strip().upper() == "COMPLETED":
                tp = str(r.get("Transit Pass") or "").strip().upper()
                if tp.startswith("TP") and "VERIFIED DISPATCH BALANCE" not in str(r.get("Product Name") or "").upper():
                    return dk
    return None

_RE_SPIRIT_KW = re.compile(r'\b(?:RUM|WHISKY|WHISKEY|SCOTCH|VODKA|BRANDY|GIN|TEQUILA|LIQUEUR|WINE|JAMESON)\b')
_RE_ALE_STOUT = re.compile(r'\b(?:ALE|STOUT)\b')
_BEER_KEYWORDS = (
    "DRAUGHT", "LAGER", "PILSNER", "CIDER", "WHEAT BEER",
    "BIRA", "KINGFISHER", "TUBORG", "CARLSBERG", "BUDWEISER", "HE-MAN",
    "GODFATHER", "SIMBA", "CORONA", "HEINEKEN", "FOSTERS", "FOSTER`S", "BREEZER",
    "BACARDI BREEZER", "HAYWARDS 5000", "KNOCK OUT", "KALYANI", "BLACK FORT",
    "STERREN", "HUNTER", "BROCODE", "WHITE RHINO",
    "LONE WOLF", "SIX FIELDS", "MACH 11", "HOEGAARDEN", "STELLA", "MILLER",
    "PREMIUM LAGER"
)

@functools.lru_cache(maxsize=4096)
def _classify_product_category(b: str, c: str, p: str) -> str:
    # 1. Country Spirit (CS)
    if b == "CS" or "COUNTRY" in c or "MASTI" in p or "CS " in p or "RHINO" in p or "VERIFIED DISPATCH BALANCE" in p:
        return "CS"

    # 2. Guard against spirit names that contain beer substrings (e.g. CALENTER matching ALE, JAMESON STOUT EDITION)
    if _RE_SPIRIT_KW.search(p) or _RE_SPIRIT_KW.search(c):
        return "IMFL"

    # 3. Explicit Beer indicator in name or excise category
    if "BEER" in p or "BEER" in c:
        return "BEER"

    # 4. Known Beer & RTD brands
    if any(k in c or k in p for k in _BEER_KEYWORDS):
        return "BEER"

    # 5. Short beer words using strict word boundaries (\bALE\b, \bSTOUT\b)
    if _RE_ALE_STOUT.search(p) or _RE_ALE_STOUT.search(c):
        return "BEER"

    return "IMFL"

def get_product_category(item: Dict[str, Any]) -> str:
    """
    Canonical liquor category classification preserving exact rules.
    Strictly partitions:
    1. Country Spirit (CS): Bond Type CS, or containing Country, Masti, Rhino, or verified CS balance.
    2. Beer: Explicit BEER in product name or category, or known beer/RTD brands (Breezer, Tuborg, etc.).
       Spirits containing substrings (e.g. 'Calenter' matching 'ale', 'Jameson Stout Edition') are protected via spirit boundaries.
    3. IMFL: All other distilled spirits (Whiskies, Rums, Vodkas, Brandies, Gins, Wines).
    """
    b = (item.get("Bond Type") or "").upper().strip()
    c = (item.get("Category") or "").upper().strip()
    p = (item.get("Product Name") or "").upper().strip()
    return _classify_product_category(b, c, p)

@app.get("/api/godown/monthly-summary")
async def get_godown_monthly_summary(request: Request):
    """
    Returns monthly aggregated reconciliation data comparing PermTrack calculated sales
    vs physical Godown sales, cumulative totals, discrepancies, and month-by-month summaries.
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})
        
    config_dir = automation_utils.get_data_dir()
    recon_data = load_normalized_godown_recon(config_dir)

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
        except Exception:
            mtime = 0

        ts_val = ts
        if date_key not in by_date or ts_val > by_date[date_key].get("ts", "") or (ts_val == by_date[date_key].get("ts", "") and mtime > by_date[date_key]["mtime"]):
            by_date[date_key] = {"filepath": filepath, "filename": basename, "mtime": mtime, "ts": ts_val}

    def get_b_per_cs(size_val, pack_size=None):
        return automation_utils.get_bottles_per_case(size_val, pack_size=pack_size)

    def get_cat(item):
        return get_product_category(item)

    # Extract and deduplicate completed records across all latest backup files,
    # mapping each to its true operational effective date (Challan Date -> Transit Pass -> File Date)
    unique_completed_records = {}
    for f_date_key, finfo in by_date.items():
        fpath = finfo["filepath"]
        try:
            records = get_cached_backup_records(fpath)
            for rec in records:
                status = str(rec.get("Status") or "").strip().upper()
                if status != "COMPLETED":
                    continue
                # Strict validation: Only officially approved Transit Passes (TP...) count toward sales
                tp = str(rec.get("Transit Pass") or "").strip().upper()
                if not tp.startswith("TP"):
                    continue
                pname = str(rec.get("Product Name") or "").upper()
                if "VERIFIED DISPATCH BALANCE" in pname:
                    continue
                pkey = get_unique_permit_key(rec)
                if pkey not in unique_completed_records:
                    eff_k = get_record_effective_date_key(rec, default_date_key=f_date_key)
                    compact_rec = {
                        "Cases": float(rec.get("Cases") or 0),
                        "Bottles": int(rec.get("Bottles") or 0),
                        "Size": str(rec.get("Size") or rec.get("Pack Size") or "Unknown"),
                        "Pack Size": str(rec.get("Pack Size") or ""),
                        "Total MRP": float(rec.get("Total MRP") or 0),
                        "Bond Type": str(rec.get("Bond Type") or ""),
                        "Category": str(rec.get("Category") or ""),
                        "Product Name": str(rec.get("Product Name") or "Unknown Brand"),
                        "Retailer Name": str(rec.get("Retailer Name") or "Unknown Licensee")
                    }
                    unique_completed_records[pkey] = (compact_rec, eff_k, finfo["filename"])
        except Exception:
            pass

    records_by_effective_date = {}
    for pkey, (rec, eff_k, orig_fname) in unique_completed_records.items():
        records_by_effective_date.setdefault(eff_k, []).append((rec, orig_fname))

    # Determine all calendar dates to cover across all active months (ensuring no missing Sundays/holidays)
    all_raw_date_keys = set(by_date.keys()) | set(records_by_effective_date.keys()) | set(recon_data.keys())
    months_span = {}
    for k in all_raw_date_keys:
        if len(k) == 8 and k.isdigit() and k >= "20260101":
            ym = k[:6]
            months_span.setdefault(ym, []).append(int(k[6:8]))

    full_date_keys = set()
    for ym, days_list in months_span.items():
        y, m = int(ym[:4]), int(ym[4:6])
        min_d = min(days_list)
        max_d = max(days_list)
        for d in range(min_d, max_d + 1):
            full_date_keys.add(f"{y:04d}{m:02d}{d:02d}")

    sorted_date_keys = sorted(full_date_keys)
    
    # Group by month
    months = {}
    summary_cost_catalog = get_cached_cost_catalog(config_dir)
    summary_brand_aliases = _load_brand_aliases(config_dir)
    for date_key in sorted_date_keys:
        fallback_filename = by_date.get(date_key, {}).get("filename", f"backup_permits_{date_key}_000000.json")
        year, month, day = int(date_key[:4]), int(date_key[4:6]), int(date_key[6:8])
        try:
            dt = datetime(year, month, day, tzinfo=IST)
            date_str = dt.strftime("%d-%b-%Y")
            day_name = dt.strftime("%A")
            month_key = dt.strftime("%B %Y")
            month_name = dt.strftime("%B")
        except Exception:
            date_str = f"{day:02d}-{month:02d}-{year}"
            day_name = ""
            month_key = f"{month:02d}-{year}"
            month_name = month_key

        dispatched_cases = 0.0
        dispatched_bottles = 0
        dispatched_cs_eq = 0.0
        permits_count = 0
        day_mrp = 0.0
        day_beer_eq = 0.0
        day_imfl_eq = 0.0
        day_cs_eq = 0.0

        if month_key not in months:
            months[month_key] = {
                "month_name": month_name,
                "month_key": month_key,
                "days": [],
                "totals": {
                    "permtrack_cases": 0.0,
                    "cases_only": 0.0,
                    "bottles_only": 0,
                    "godown_cases": 0.0,
                    "has_godown_entries": False,
                    "difference": 0.0,
                    "total_mrp": 0.0,
                    "beer_eq": 0.0,
                    "imfl_eq": 0.0,
                    "cs_eq": 0.0,
                    "beer_mrp": 0.0,
                    "imfl_mrp": 0.0,
                    "cs_mrp": 0.0,
                    "total_permits": 0,
                    "active_days": 0
                },
                "brand_totals": {},
                "party_totals": {},
                "size_totals": {},
                "dow_totals": {d: {"cases": 0.0, "mrp": 0.0, "permits": 0, "active_days": 0, "closed_days": 0} for d in ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]}
            }

        m_dict = months[month_key]

        day_beer_mrp = 0.0
        day_imfl_mrp = 0.0
        day_cs_mrp = 0.0

        day_items = records_by_effective_date.get(date_key, [])
        for item_tuple in day_items:
            rec = item_tuple[0]
            permits_count += 1
            c = float(rec.get("Cases") or 0)
            b = int(rec.get("Bottles") or 0)
            pack_size, b_per_cs = cost_cat.resolve_authoritative_pack_and_bpc(
                rec, summary_cost_catalog, brand_aliases=summary_brand_aliases
            )
            eq = (b / b_per_cs) if b_per_cs > 0 else 0.0
            tot_eq = c + eq
            mrp_val = float(rec.get("Total MRP") or 0)
            cat = get_cat(rec)
            raw_bn = str(rec.get("Product Name") or "Unknown Brand").strip()
            _ck_ms, _fam_ms = resolve_canonical_brand(raw_bn, summary_brand_aliases)
            brand_name = _fam_ms or clean_brand_display_name(raw_bn)
            party_name = rec.get("Retailer Name") or "Unknown Licensee"

            dispatched_cases += c
            dispatched_bottles += b
            dispatched_cs_eq += eq
            day_mrp += mrp_val

            if cat == "BEER":
                day_beer_eq += tot_eq
                day_beer_mrp += mrp_val
            elif cat == "CS":
                day_cs_eq += tot_eq
                day_cs_mrp += mrp_val
            else:
                day_imfl_eq += tot_eq
                day_imfl_mrp += mrp_val

            # Brand SKU tracking
            if brand_name not in m_dict["brand_totals"]:
                m_dict["brand_totals"][brand_name] = {"cases": 0.0, "bottles": 0, "mrp": 0.0, "category": cat}
            m_dict["brand_totals"][brand_name]["cases"] += tot_eq
            m_dict["brand_totals"][brand_name]["bottles"] += b
            m_dict["brand_totals"][brand_name]["mrp"] += mrp_val

            # Party / Licensee tracking
            if party_name not in m_dict["party_totals"]:
                m_dict["party_totals"][party_name] = {"cases": 0.0, "bottles": 0, "mrp": 0.0, "permits": 0}
            m_dict["party_totals"][party_name]["cases"] += tot_eq
            m_dict["party_totals"][party_name]["bottles"] += b
            m_dict["party_totals"][party_name]["mrp"] += mrp_val
            m_dict["party_totals"][party_name]["permits"] += 1

            # Size / Pack format tracking
            s_key = f"{pack_size} ML" if pack_size.isdigit() else pack_size
            if s_key not in m_dict["size_totals"]:
                m_dict["size_totals"][s_key] = {"cases": 0.0, "bottles": 0, "mrp": 0.0}
            m_dict["size_totals"][s_key]["cases"] += tot_eq
            m_dict["size_totals"][s_key]["bottles"] += b
            m_dict["size_totals"][s_key]["mrp"] += mrp_val

        permtrack_total_cases = round(dispatched_cases + dispatched_cs_eq, 2)
        is_closed = (permits_count == 0)

        # Day of week aggregation
        if day_name in m_dict["dow_totals"]:
            dow = m_dict["dow_totals"][day_name]
            if is_closed:
                dow["closed_days"] += 1
            else:
                dow["active_days"] += 1
                dow["cases"] = round(dow["cases"] + permtrack_total_cases, 2)
                dow["mrp"] = round(dow["mrp"] + day_mrp, 2)
                dow["permits"] += permits_count

        if not is_closed:
            m_dict["totals"]["active_days"] += 1

        m_dict["totals"]["cases_only"] += dispatched_cases
        m_dict["totals"]["bottles_only"] += dispatched_bottles
        m_dict["totals"]["total_mrp"] += day_mrp
        m_dict["totals"]["beer_eq"] += day_beer_eq
        m_dict["totals"]["imfl_eq"] += day_imfl_eq
        m_dict["totals"]["cs_eq"] += day_cs_eq
        m_dict["totals"]["beer_mrp"] += day_beer_mrp
        m_dict["totals"]["imfl_mrp"] += day_imfl_mrp
        m_dict["totals"]["cs_mrp"] += day_cs_mrp
        m_dict["totals"]["total_permits"] += permits_count

        # Godown figure from saved reconciliation
        recon_entry = recon_data.get(date_key, {})
        godown_cases = recon_entry.get("godown_cases")
        updated_at = recon_entry.get("updated_at")
        updated_by = recon_entry.get("updated_by")

        difference = None
        if godown_cases is not None:
            try:
                diff_val = float(godown_cases) - permtrack_total_cases
                difference = round(diff_val, 2)
            except (ValueError, TypeError):
                pass

        months[month_key]["days"].append({
            "date_key": date_key,
            "filename": fallback_filename,
            "date_str": date_str,
            "day": day_name,
            "permtrack_cases": permtrack_total_cases,
            "cases_only": round(dispatched_cases, 2),
            "bottles_only": dispatched_bottles,
            "mrp": round(day_mrp, 2),
            "beer_eq": round(day_beer_eq, 2),
            "imfl_eq": round(day_imfl_eq, 2),
            "cs_eq": round(day_cs_eq, 2),
            "beer_mrp": round(day_beer_mrp, 2),
            "imfl_mrp": round(day_imfl_mrp, 2),
            "cs_mrp": round(day_cs_mrp, 2),
            "permits_count": permits_count,
            "godown_cases": godown_cases,
            "difference": difference,
            "is_closed": is_closed,
            "updated_at": updated_at,
            "updated_by": updated_by,
            "note": recon_entry.get("note")
        })

    # Compute cumulative totals and prepare enriched multi-dimensional rankings
    result_months = []
    for month_key, mdata in months.items():
        cum_permtrack = 0.0
        cum_godown = 0.0
        has_godown = False
        tot_godown = 0.0

        for day in mdata["days"]:
            cum_permtrack += day["permtrack_cases"]
            day["cumulative_permtrack"] = round(cum_permtrack, 2)

            if day["godown_cases"] is not None:
                has_godown = True
                g_val = float(day["godown_cases"])
                cum_godown += g_val
                tot_godown += g_val
                day["cumulative_godown"] = round(cum_godown, 2)
                day["cumulative_difference"] = round(cum_godown - cum_permtrack, 2)
            else:
                day["cumulative_godown"] = None
                day["cumulative_difference"] = None

        mdata["totals"]["permtrack_cases"] = round(cum_permtrack, 2)
        mdata["totals"]["cases_only"] = round(mdata["totals"]["cases_only"], 2)
        mdata["totals"]["bottles_only"] = int(mdata["totals"]["bottles_only"])
        mdata["totals"]["godown_cases"] = round(tot_godown, 2) if has_godown else None
        mdata["totals"]["has_godown_entries"] = has_godown
        mdata["totals"]["difference"] = round(tot_godown - cum_permtrack, 2) if has_godown else None
        mdata["totals"]["operating_days"] = mdata["totals"].get("active_days", 0)
        mdata["totals"]["closed_days"] = len(mdata["days"]) - mdata["totals"]["operating_days"]
        mdata["totals"]["total_days"] = len(mdata["days"])
        mdata["totals"]["total_mrp"] = round(mdata["totals"]["total_mrp"], 2)
        mdata["totals"]["beer_eq"] = round(mdata["totals"]["beer_eq"], 2)
        mdata["totals"]["imfl_eq"] = round(mdata["totals"]["imfl_eq"], 2)
        mdata["totals"]["cs_eq"] = round(mdata["totals"]["cs_eq"], 2)
        mdata["totals"]["beer_mrp"] = round(mdata["totals"]["beer_mrp"], 2)
        mdata["totals"]["imfl_mrp"] = round(mdata["totals"]["imfl_mrp"], 2)
        mdata["totals"]["cs_mrp"] = round(mdata["totals"]["cs_mrp"], 2)

        op_days = mdata["totals"]["operating_days"]
        tot_cs = mdata["totals"]["permtrack_cases"]
        tot_rev = mdata["totals"]["total_mrp"]

        mdata["totals"]["avg_case_price"] = round(tot_rev / tot_cs, 2) if tot_cs > 0 else 0.0
        mdata["totals"]["daily_avg_cases"] = round(tot_cs / op_days, 2) if op_days > 0 else 0.0
        mdata["totals"]["daily_avg_mrp"] = round(tot_rev / op_days, 2) if op_days > 0 else 0.0

        # Peak and Lowest Dispatch Days (among operational days)
        active_days_list = [d for d in mdata["days"] if not d["is_closed"] and d["permtrack_cases"] > 0]
        if active_days_list:
            peak_day = max(active_days_list, key=lambda d: d["permtrack_cases"])
            lowest_day = min(active_days_list, key=lambda d: d["permtrack_cases"])
            mdata["totals"]["peak_day"] = {
                "date_str": peak_day["date_str"],
                "day": peak_day["day"],
                "cases": peak_day["permtrack_cases"],
                "mrp": peak_day["mrp"]
            }
            mdata["totals"]["lowest_day"] = {
                "date_str": lowest_day["date_str"],
                "day": lowest_day["day"],
                "cases": lowest_day["permtrack_cases"],
                "mrp": lowest_day["mrp"]
            }
        else:
            mdata["totals"]["peak_day"] = None
            mdata["totals"]["lowest_day"] = None

        # Reconciled operating days count & coverage percentage
        reconciled_count = sum(1 for d in mdata["days"] if not d["is_closed"] and d["godown_cases"] is not None)
        mdata["totals"]["reconciled_days"] = reconciled_count
        mdata["totals"]["coverage_pct"] = round((reconciled_count / op_days) * 100) if op_days > 0 else 0

        # Sort all brands with deep SKU metrics (untruncated full array + top 15)
        all_brands_sorted = sorted(mdata["brand_totals"].items(), key=lambda x: x[1]["cases"], reverse=True)
        mdata["brands_full"] = [
            {
                "name": k,
                "cases": round(v["cases"], 2),
                "bottles": v["bottles"],
                "mrp": round(v["mrp"], 2),
                "category": v["category"],
                "share_pct": round((v["cases"] / tot_cs) * 100, 1) if tot_cs > 0 else 0.0
            }
            for k, v in all_brands_sorted
        ]
        mdata["top_brands"] = mdata["brands_full"][:15]

        # Sort all parties with permit counts and MRP (untruncated full array + top 15)
        all_parties_sorted = sorted(mdata["party_totals"].items(), key=lambda x: x[1]["cases"], reverse=True)
        mdata["parties_full"] = [
            {
                "name": k,
                "cases": round(v["cases"], 2),
                "bottles": v["bottles"],
                "mrp": round(v["mrp"], 2),
                "permits": v["permits"],
                "share_pct": round((v["cases"] / tot_cs) * 100, 1) if tot_cs > 0 else 0.0
            }
            for k, v in all_parties_sorted
        ]
        mdata["top_parties"] = mdata["parties_full"][:15]

        # Retailer concentration Pareto
        all_party_cases = sorted([v["cases"] for v in mdata["party_totals"].values()], reverse=True)
        top5_sum = sum(all_party_cases[:5])
        top10_sum = sum(all_party_cases[:10])
        mdata["retailer_concentration"] = {
            "total_retailers": len(mdata["party_totals"]),
            "top5_cases": round(top5_sum, 2),
            "top5_share_pct": round((top5_sum / tot_cs) * 100, 1) if tot_cs > 0 else 0.0,
            "top10_cases": round(top10_sum, 2),
            "top10_share_pct": round((top10_sum / tot_cs) * 100, 1) if tot_cs > 0 else 0.0
        }

        # Pack size distribution
        sorted_sizes = sorted(mdata["size_totals"].items(), key=lambda x: x[1]["cases"], reverse=True)[:10]
        mdata["pack_sizes"] = [
            {
                "size": k,
                "cases": round(v["cases"], 2),
                "bottles": v["bottles"],
                "mrp": round(v["mrp"], 2),
                "share_pct": round((v["cases"] / tot_cs) * 100, 1) if tot_cs > 0 else 0.0
            }
            for k, v in sorted_sizes
        ]

        # Day of week averages
        for dname, dinfo in mdata["dow_totals"].items():
            act = dinfo["active_days"]
            dinfo["avg_cases"] = round(dinfo["cases"] / act, 2) if act > 0 else 0.0
            dinfo["avg_mrp"] = round(dinfo["mrp"] / act, 2) if act > 0 else 0.0
            dinfo["share_pct"] = round((dinfo["cases"] / tot_cs) * 100, 1) if tot_cs > 0 else 0.0

        mdata["day_of_week"] = mdata["dow_totals"]

        mdata.pop("brand_totals", None)
        mdata.pop("party_totals", None)
        mdata.pop("size_totals", None)
        mdata.pop("dow_totals", None)

        result_months.append(mdata)

    no_cache_headers = {
        "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0",
        "Pragma": "no-cache",
        "Expires": "0"
    }

    # Return in reverse chronological order for recent months first
    return JSONResponse(content={"months": list(reversed(result_months))}, headers=no_cache_headers)

GODOWN_RECON_FILE = "godown_reconciliation.json"

@app.get("/api/godown/reconciliation")
async def get_godown_reconciliation(request: Request, date_key: str = None):
    """
    Returns saved physical godown counts for reconciliation across devices with normalized YYYYMMDD keys.
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})
    
    config_dir = automation_utils.get_data_dir()
    recon_data = load_normalized_godown_recon(config_dir)
            
    no_cache_headers = {
        "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0",
        "Pragma": "no-cache",
        "Expires": "0"
    }

    if date_key:
        clean_key = normalize_recon_date_key(date_key)
        item = recon_data.get(clean_key) or recon_data.get(date_key.replace(".json", "").strip(), {})
        return JSONResponse(content={"date_key": clean_key, "data": item}, headers=no_cache_headers)
        
    return JSONResponse(content=recon_data, headers=no_cache_headers)

@app.post("/api/godown/reconciliation")
async def save_godown_reconciliation(request: Request):
    """
    Saves or clears physical godown count for a specific date dataset using normalized 8-digit YYYYMMDD keys.
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})
        
    try:
        body = await request.json()
    except Exception:
        return JSONResponse(status_code=400, content={"error": "Invalid JSON body"})
        
    raw_date_key = str(body.get("date_key", "")).strip()
    date_key = normalize_recon_date_key(raw_date_key)
    val = body.get("godown_cases")
    
    if not date_key:
        return JSONResponse(status_code=400, content={"error": "Missing date_key"})
        
    config_dir = automation_utils.get_data_dir()
    os.makedirs(config_dir, exist_ok=True)
    filepath = os.path.join(config_dir, GODOWN_RECON_FILE)

    with _GODOWN_LOCK:
        recon_data = load_normalized_godown_recon(config_dir)
                
        if val is None or str(val).strip() == "":
            recon_data.pop(date_key, None)
            if raw_date_key != date_key:
                recon_data.pop(raw_date_key, None)
        else:
            try:
                val_float = float(val)
                entry = {
                    "godown_cases": val_float,
                    "updated_at": get_now_ist().strftime("%d-%b-%Y %I:%M %p"),
                    "updated_by": user.get("name") or user.get("username") or "Supervisor"
                }
                if "note" in body:
                    note_str = str(body.get("note") or "").strip()
                    if note_str:
                        entry["note"] = note_str
                elif date_key in recon_data and recon_data[date_key].get("note"):
                    entry["note"] = recon_data[date_key]["note"]

                recon_data[date_key] = entry
                if raw_date_key != date_key:
                    recon_data.pop(raw_date_key, None)
            except ValueError:
                return JSONResponse(status_code=400, content={"error": "Invalid godown cases number"})
                
        try:
            fd, tmp_filepath = tempfile.mkstemp(dir=config_dir, prefix=".tmp_godown_", suffix=".json")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    json.dump(recon_data, f, indent=2)
                os.replace(tmp_filepath, filepath)
            except Exception:
                if os.path.exists(tmp_filepath):
                    try:
                        os.remove(tmp_filepath)
                    except Exception:
                        pass
                raise
            _MOVEMENT_RESPONSE_CACHE.clear()
        except Exception as e:
            return JSONResponse(status_code=500, content={"error": f"Failed to save reconciliation: {e}"})
        
        saved_entry = recon_data.get(date_key)
        
    return JSONResponse(content={
        "status": "success",
        "date_key": date_key,
        "entry": saved_entry
    })

_MOVEMENT_RESPONSE_CACHE: "OrderedDict[Tuple, bytes]" = OrderedDict()
_MOVEMENT_CACHE_MAX = 8
_MOVEMENT_CACHE_MAX_BYTES = 2_500_000  # Never pin multi-MB Month permit dumps in 512MB VM RAM
_MOVEMENT_CACHE_LOCK = threading.Lock()
_MOVEMENT_INFLIGHT_LOCK = threading.Lock()
_MOVEMENT_INFLIGHT_EVENTS: Dict[Tuple, threading.Event] = {}
_HEAVY_COMPUTE_SEM = threading.Semaphore(1)  # Prevent parallel multi-file JSON scans from OOM-killing 512MB VMs
_DISK_CACHE_DIRNAME = ".movement_cache_v1"
_DISK_CACHE_MAX_FILES = 12

try:
    _APP_CODE_SIG = (round(os.path.getmtime(__file__), 2), os.path.getsize(__file__))
except Exception:
    _APP_CODE_SIG = (0.0, 0)


def _disk_cache_path(config_dir: str, cache_key: Tuple) -> str:
    h = hashlib.sha256(repr((cache_key, _APP_CODE_SIG)).encode("utf-8")).hexdigest()[:24]
    return os.path.join(config_dir, _DISK_CACHE_DIRNAME, f"{h}.json")


def _read_disk_movement_cache(config_dir: str, cache_key: Tuple) -> Optional[bytes]:
    path = _disk_cache_path(config_dir, cache_key)
    try:
        if os.path.exists(path):
            with open(path, "rb") as f:
                data = f.read()
            if data:
                return data
    except Exception:
        pass
    return None


def _write_disk_movement_cache(config_dir: str, cache_key: Tuple, encoded: bytes) -> None:
    if len(encoded) > _MOVEMENT_CACHE_MAX_BYTES:
        return
    cdir = os.path.join(config_dir, _DISK_CACHE_DIRNAME)
    try:
        os.makedirs(cdir, exist_ok=True)
        target = _disk_cache_path(config_dir, cache_key)
        fd, tmp_path = tempfile.mkstemp(dir=cdir, prefix=".mc_", suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(encoded)
            os.replace(tmp_path, target)
        finally:
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
        # Prune oldest entries beyond _DISK_CACHE_MAX_FILES
        entries = sorted(
            glob.glob(os.path.join(cdir, "*.json")),
            key=lambda p: os.path.getmtime(p) if os.path.exists(p) else 0,
            reverse=True,
        )
        for old_fp in entries[_DISK_CACHE_MAX_FILES:]:
            try:
                os.remove(old_fp)
            except OSError:
                pass
    except Exception:
        pass

def _get_portal_last_updated_meta(config_dir: str, fallback_mtime: float = 0.0) -> Dict[str, Any]:
    """
    Returns exact portal data freshness metadata (epoch ts, IST ISO string, display label)
    derived from the newest permit backup / latest webhook file in DATA_DIR.
    """
    latest_ts = fallback_mtime or 0.0
    latest_path = os.path.join(config_dir, "backup_permits_latest.json")
    try:
        if os.path.exists(latest_path):
            latest_ts = max(latest_ts, os.path.getmtime(latest_path))
    except Exception:
        pass
    if latest_ts > 0:
        dt_ist = datetime.fromtimestamp(latest_ts, tz=IST)
        return {
            "last_updated": dt_ist.strftime("%d %b, %I:%M %p"),
            "last_updated_full": dt_ist.strftime("%d %b %Y, %I:%M:%S %p IST"),
            "last_updated_ts": latest_ts,
            "last_updated_iso": dt_ist.isoformat(timespec="seconds")
        }
    return {
        "last_updated": "Not synced yet",
        "last_updated_full": "No portal backup timestamp available",
        "last_updated_ts": None,
        "last_updated_iso": None
    }

def _get_movement_cache_signature(config_dir: str) -> Tuple:
    recon_path = os.path.join(config_dir, GODOWN_RECON_FILE)
    try:
        recon_mtime = os.path.getmtime(recon_path)
    except Exception:
        recon_mtime = 0.0
    cost_path = os.path.join(config_dir, "sku_cost_catalog.json")
    try:
        cost_mtime = os.path.getmtime(cost_path)
    except Exception:
        cost_mtime = 0.0
    alias_paths = (
        os.path.join(PROJECT_ROOT, "config", "brand_aliases.json"),
        os.path.join(config_dir, "brand_aliases.json"),
    )
    alias_mtime = max((os.path.getmtime(p) for p in alias_paths if os.path.exists(p)), default=0.0)
    backup_files = [
        f for f in glob.glob(os.path.join(config_dir, "backup_permits_*.json"))
        if "latest.json" not in f
    ]
    max_mtime = 0.0
    total_size = 0
    for fp in backup_files:
        try:
            st = os.stat(fp)
            if st.st_mtime > max_mtime:
                max_mtime = st.st_mtime
            total_size += st.st_size
        except Exception:
            pass
    return (len(backup_files), max_mtime, total_size, recon_mtime, cost_mtime, alias_mtime)

@app.get("/api/analytics/movement")
async def get_movement_analytics(
    request: Request,
    mode: str = "day",
    date: Optional[str] = None,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
    refresh: bool = False,
    include_permits: bool = True
):
    """
    Unified multi-horizon (Day / Week / Month / Custom Range) product and sales movement engine.
    Pass include_permits=false on Overview/Products/Retailers/Godown to skip the raw SKU ledger
    (cutting Month payloads from ~27MB to ~180KB and preventing 512MB VM OOM kills).
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})

    no_cache_headers = {
        "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0",
        "Pragma": "no-cache",
        "Expires": "0"
    }

    encoded_json = await run_in_threadpool(
        _compute_movement_analytics_sync, mode, date, start_date, end_date, refresh, include_permits
    )
    return Response(content=encoded_json, media_type="application/json", headers=no_cache_headers)


@app.get("/api/analytics/permits")
async def get_horizon_permits(
    request: Request,
    mode: str = "day",
    date: Optional[str] = None,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None
):
    """
    Lazy-loaded raw permit ledger endpoint used by the Indents workspace and Excel export
    when /api/analytics/movement was fetched with include_permits=false.
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})

    no_cache_headers = {
        "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0",
        "Pragma": "no-cache",
        "Expires": "0"
    }

    encoded_json = await run_in_threadpool(
        _compute_permits_only_sync, mode, date, start_date, end_date
    )
    return Response(content=encoded_json, media_type="application/json", headers=no_cache_headers)


def _compute_movement_analytics_sync(
    mode: str = "day",
    date: Optional[str] = None,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
    force_refresh: bool = False,
    include_permits: bool = True
) -> bytes:
    config_dir = automation_utils.get_data_dir()
    if force_refresh:
        try:
            ds_res = datastore_sync.sync_from_github_datastore(config_dir, force=True)
            if ds_res.get("updated_files"):
                with _FILE_RECORDS_LOCK:
                    _FILE_RECORDS_CACHE.clear()
                _FILE_COMPLETED_IIDS_CACHE.clear()
                _RECONCILED_PENDING_CACHE.clear()
                with _MOVEMENT_CACHE_LOCK:
                    _MOVEMENT_RESPONSE_CACHE.clear()
        except Exception as e_ds:
            print(f"⚠️ On-demand data-store check warning: {e_ds}")
    else:
        # Fast ETag check (0ms within 60s, ~80ms on 304, <=4s cap) so waking from Fly.io
        # suspend immediately serves newly scraped data-store files on the first page load.
        try:
            ds_res = datastore_sync.sync_from_github_datastore(
                config_dir, force=False, min_interval_sec=60, timeout=4
            )
            if ds_res.get("updated_files"):
                with _FILE_RECORDS_LOCK:
                    _FILE_RECORDS_CACHE.clear()
                _FILE_COMPLETED_IIDS_CACHE.clear()
                _RECONCILED_PENDING_CACHE.clear()
                with _MOVEMENT_CACHE_LOCK:
                    _MOVEMENT_RESPONSE_CACHE.clear()
        except Exception as e_ds:
            print(f"⚠️ Quick data-store check warning: {e_ds}")

    cache_sig = _get_movement_cache_signature(config_dir)
    cache_key = ((mode or "day").lower().strip(), date or "", start_date or "", end_date or "", bool(include_permits), cache_sig)

    if not force_refresh:
        with _MOVEMENT_CACHE_LOCK:
            cached_bytes = _MOVEMENT_RESPONSE_CACHE.get(cache_key)
            if cached_bytes is not None:
                _MOVEMENT_RESPONSE_CACHE.move_to_end(cache_key)
                return cached_bytes
        # Fast persistent disk cache hit on /data across cold restarts (0 backup files parsed, ~2ms)
        disk_bytes = _read_disk_movement_cache(config_dir, cache_key)
        if disk_bytes is not None:
            if len(disk_bytes) <= _MOVEMENT_CACHE_MAX_BYTES:
                with _MOVEMENT_CACHE_LOCK:
                    _MOVEMENT_RESPONSE_CACHE[cache_key] = disk_bytes
                    _MOVEMENT_RESPONSE_CACHE.move_to_end(cache_key)
                    while len(_MOVEMENT_RESPONSE_CACHE) > _MOVEMENT_CACHE_MAX:
                        _MOVEMENT_RESPONSE_CACHE.popitem(last=False)
            return disk_bytes
    else:
        with _MOVEMENT_CACHE_LOCK:
            _MOVEMENT_RESPONSE_CACHE.pop(cache_key, None)

    # Single-flight deduplication: if startup pre-warm or another request is already computing
    # this exact key, wait for it instead of duplicating multi-MB JSON parses on a 512MB VM.
    wait_event: Optional[threading.Event] = None
    own_event: Optional[threading.Event] = None
    with _MOVEMENT_INFLIGHT_LOCK:
        existing_ev = _MOVEMENT_INFLIGHT_EVENTS.get(cache_key)
        if existing_ev is not None and not force_refresh:
            wait_event = existing_ev
        else:
            own_event = threading.Event()
            _MOVEMENT_INFLIGHT_EVENTS[cache_key] = own_event

    if wait_event is not None:
        wait_event.wait(timeout=90.0)
        with _MOVEMENT_CACHE_LOCK:
            cached_bytes = _MOVEMENT_RESPONSE_CACHE.get(cache_key)
            if cached_bytes is not None:
                _MOVEMENT_RESPONSE_CACHE.move_to_end(cache_key)
                return cached_bytes
        disk_bytes = _read_disk_movement_cache(config_dir, cache_key)
        if disk_bytes is not None:
            return disk_bytes
        # Fall through and compute if leader failed or key exceeded cache limit
        with _MOVEMENT_INFLIGHT_LOCK:
            own_event = threading.Event()
            _MOVEMENT_INFLIGHT_EVENTS[cache_key] = own_event

    try:
        with _HEAVY_COMPUTE_SEM:
            # Re-check cache after acquiring semaphore in case it was just populated
            if not force_refresh:
                with _MOVEMENT_CACHE_LOCK:
                    cached_bytes = _MOVEMENT_RESPONSE_CACHE.get(cache_key)
                    if cached_bytes is not None:
                        _MOVEMENT_RESPONSE_CACHE.move_to_end(cache_key)
                        return cached_bytes
                disk_bytes = _read_disk_movement_cache(config_dir, cache_key)
                if disk_bytes is not None:
                    if len(disk_bytes) <= _MOVEMENT_CACHE_MAX_BYTES:
                        with _MOVEMENT_CACHE_LOCK:
                            _MOVEMENT_RESPONSE_CACHE[cache_key] = disk_bytes
                            _MOVEMENT_RESPONSE_CACHE.move_to_end(cache_key)
                    return disk_bytes

            encoded = _compute_movement_analytics_core(
                config_dir=config_dir,
                cache_sig=cache_sig,
                mode=mode,
                date=date,
                start_date=start_date,
                end_date=end_date,
                include_permits=include_permits,
            )
            if len(encoded) <= _MOVEMENT_CACHE_MAX_BYTES:
                with _MOVEMENT_CACHE_LOCK:
                    _MOVEMENT_RESPONSE_CACHE[cache_key] = encoded
                    _MOVEMENT_RESPONSE_CACHE.move_to_end(cache_key)
                    while len(_MOVEMENT_RESPONSE_CACHE) > _MOVEMENT_CACHE_MAX:
                        _MOVEMENT_RESPONSE_CACHE.popitem(last=False)
                _write_disk_movement_cache(config_dir, cache_key, encoded)
            return encoded
    finally:
        if own_event is not None:
            own_event.set()
            with _MOVEMENT_INFLIGHT_LOCK:
                if _MOVEMENT_INFLIGHT_EVENTS.get(cache_key) is own_event:
                    _MOVEMENT_INFLIGHT_EVENTS.pop(cache_key, None)


def _compute_movement_analytics_core(
    config_dir: str,
    cache_sig: Tuple,
    mode: str = "day",
    date: Optional[str] = None,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
    include_permits: bool = True
) -> bytes:
    recon_data = load_normalized_godown_recon(config_dir)
    sku_rates = get_cached_sku_rates(config_dir)
    cost_catalog_data = get_cached_cost_catalog(config_dir)

    # 1. Index all latest backups by date
    backup_files = glob.glob(os.path.join(config_dir, "backup_permits_*.json"))
    backup_files = [f for f in backup_files if "latest.json" not in f]

    by_date: Dict[str, Dict[str, Any]] = {}
    for filepath in backup_files:
        basename = os.path.basename(filepath)
        ts = basename.replace("backup_permits_", "").replace(".json", "")
        date_key = ts.split("_")[0]
        if not date_key.isdigit() or len(date_key) != 8 or date_key < "20260101":
            continue
        try:
            mtime = os.path.getmtime(filepath)
        except Exception:
            mtime = 0

        ts_val = ts
        if date_key not in by_date or ts_val > by_date[date_key].get("ts", "") or (ts_val == by_date[date_key].get("ts", "") and mtime > by_date[date_key]["mtime"]):
            by_date[date_key] = {"filepath": filepath, "filename": basename, "mtime": mtime, "ts": ts_val}

    sorted_available_dates = sorted(by_date.keys())
    latest_avail_key = sorted_available_dates[-1] if sorted_available_dates else get_now_ist().strftime("%Y%m%d")

    # 2. Determine target anchor and horizon ranges
    mode = (mode or "day").lower().strip()
    if mode not in ("day", "week", "month", "range"):
        mode = "day"

    anchor_dt = parse_flexible_date(date)
    if not anchor_dt:
        anchor_dt = parse_flexible_date(latest_avail_key) or get_now_ist()

    if mode == "day":
        h_start_dt = anchor_dt
        h_end_dt = anchor_dt
        display_label = h_start_dt.strftime("%d-%b-%Y")
        anchor_key = anchor_dt.strftime("%Y%m%d")
        prior_op_key = find_prev_operating_date(sorted_available_dates, anchor_key, by_date)
        if prior_op_key:
            p_start_dt = parse_flexible_date(prior_op_key) or (h_start_dt - timedelta(days=1))
            p_end_dt = p_start_dt
        else:
            p_end_dt = h_start_dt - timedelta(days=1)
            p_start_dt = p_end_dt
        prev_display_label = p_start_dt.strftime("%d-%b-%Y")
    elif mode == "week":
        # 7-day rolling period ending on anchor_dt
        h_end_dt = anchor_dt
        h_start_dt = h_end_dt - timedelta(days=6)
        p_end_dt = h_start_dt - timedelta(days=1)
        p_start_dt = p_end_dt - timedelta(days=6)
        display_label = f"{h_start_dt.strftime('%d-%b')} – {h_end_dt.strftime('%d-%b-%Y')} (7D)"
        prev_display_label = f"{p_start_dt.strftime('%d-%b')} – {p_end_dt.strftime('%d-%b-%Y')}"
    elif mode == "month":
        h_start_dt = anchor_dt.replace(day=1)
        next_m = (h_start_dt.replace(day=28) + timedelta(days=4)).replace(day=1)
        h_end_dt = next_m - timedelta(days=1)
        last_day_of_month = h_end_dt.day

        anchor_ym = anchor_dt.strftime("%Y%m")
        latest_ym = latest_avail_key[:6]
        prev_m_end = h_start_dt - timedelta(days=1)
        prev_m_start = prev_m_end.replace(day=1)

        is_partial = False
        elapsed_days = last_day_of_month
        if anchor_ym >= latest_ym:
            latest_day = int(latest_avail_key[6:8])
            if latest_day < last_day_of_month:
                is_partial = True
                elapsed_days = min(latest_day, anchor_dt.day)

        if is_partial:
            p_start_dt = prev_m_start
            p_end_dt = min(prev_m_end, prev_m_start + timedelta(days=elapsed_days - 1))
            display_label = h_start_dt.strftime("%B %Y")
            prev_display_label = f"vs {p_start_dt.day}–{p_end_dt.day} {p_start_dt.strftime('%b')}"
        else:
            p_start_dt = prev_m_start
            p_end_dt = prev_m_end
            display_label = h_start_dt.strftime("%B %Y")
            prev_display_label = p_start_dt.strftime("%B %Y")
    else:  # range
        parsed_s = parse_flexible_date(start_date)
        parsed_e = parse_flexible_date(end_date)
        if not parsed_s or not parsed_e:
            parsed_e = anchor_dt
            parsed_s = parsed_e - timedelta(days=6)
        if parsed_s > parsed_e:
            parsed_s, parsed_e = parsed_e, parsed_s
        h_start_dt = parsed_s
        h_end_dt = parsed_e
        span = (h_end_dt.date() - h_start_dt.date()).days + 1
        p_end_dt = h_start_dt - timedelta(days=1)
        p_start_dt = p_end_dt - timedelta(days=max(0, span - 1))
        display_label = f"{h_start_dt.strftime('%d-%b-%Y')} – {h_end_dt.strftime('%d-%b-%Y')}"
        prev_display_label = f"{p_start_dt.strftime('%d-%b-%Y')} – {p_end_dt.strftime('%d-%b-%Y')}"

    start_key = h_start_dt.strftime("%Y%m%d")
    end_key = h_end_dt.strftime("%Y%m%d")
    prev_start_key = p_start_dt.strftime("%Y%m%d")
    prev_end_key = p_end_dt.strftime("%Y%m%d")
    month_start_key = anchor_dt.strftime("%Y%m01")
    anchor_key = anchor_dt.strftime("%Y%m%d")
    c30_start_key = (h_end_dt - timedelta(days=29)).strftime("%Y%m%d")
    c14_start_key = (h_end_dt - timedelta(days=13)).strftime("%Y%m%d")
    latest_avail_dt = parse_flexible_date(latest_avail_key) if latest_avail_key else None
    rolling_end_dt = min(h_end_dt, latest_avail_dt) if latest_avail_dt else h_end_dt
    rolling_start_key = (rolling_end_dt - timedelta(days=35)).strftime("%Y%m%d")
    rolling_end_key = rolling_end_dt.strftime("%Y%m%d")
    monthly_ref_dt = h_end_dt if mode == "range" else anchor_dt
    monthly_ym = monthly_ref_dt.strftime("%Y%m")
    monthly_orders_label = monthly_ref_dt.strftime("%b %Y")
    monthly_orders_short = monthly_ref_dt.strftime("%b")
    try:
        total_orders_since = datetime.strptime(sorted_available_dates[0], "%Y%m%d").strftime("%b %Y")
    except Exception:
        total_orders_since = ""

    # 3. Deduplicate completed dispatches across backups using persisted lite index
    # Files completely outside [min_full_key, max_full_key] are served from _FILE_LITE_INDEX
    # without reading/parsing multi-MB JSON from disk, preserving 100% exact all-time counts and canonical spellings.
    month_ym_start = monthly_ym + "01"
    month_ym_end = monthly_ym + "31"
    min_full_key = min(start_key, prev_start_key, month_start_key, month_ym_start, c30_start_key, rolling_start_key)
    max_full_key = max(end_key, prev_end_key, anchor_key, month_ym_end, rolling_end_key)

    brand_alias_map = _load_brand_aliases(config_dir)
    canonical_raw_freq: Dict[str, Dict[str, int]] = {}
    completed_in_horizon: List[Tuple[Dict[str, Any], str]] = []
    # Stream MTD & previous-period scalars on the fly instead of retaining full raw dict lists
    # across 35+ files (cuts peak RAM by >150MB on 512MB Fly VMs with byte-identical math).
    mtd_tot_cases = 0.0
    mtd_tot_mrp = 0.0
    mtd_days_set = set()
    mtd_permits_set = set()
    prev_tot_cases = 0.0
    prev_tot_mrp = 0.0
    prev_permits_set = set()
    prev_parties_set = set()
    party_cadence_map: Dict[str, Dict[str, Any]] = {}
    party_month_order_ids: Dict[str, set] = {}
    party_month_dispatched_ids: Dict[str, set] = {}
    party_total_order_ids: Dict[str, set] = {}
    rolling_brand_by_day: Dict[str, Dict[str, float]] = {}
    rolling_cat_by_day: Dict[str, Dict[str, float]] = {}
    unique_completed_pkeys = set()
    lite_index_dirty = False
    full_files_read = 0

    for f_date_key, finfo in by_date.items():
        fpath = finfo["filepath"]
        lite, was_new = _get_file_lite_entry(fpath, f_date_key, config_dir)
        if was_new:
            lite_index_dirty = True

        # Always merge all-time retailer order IDs and canonical brand frequencies from lite entry
        for pt_n, pids in (lite.get("party_pids") or {}).items():
            party_total_order_ids.setdefault(pt_n, set()).update(pids)
        for rb_n, cnt in (lite.get("brand_raw_freq") or {}).items():
            ck_l, _ = resolve_canonical_brand(rb_n, brand_alias_map)
            fb_l = canonical_raw_freq.setdefault(ck_l, {})
            fb_l[rb_n] = fb_l.get(rb_n, 0) + cnt

        # Skip full JSON read if no effective date in this file falls inside any active analytics window
        eff_dates_in_file = lite.get("eff_dates") or ()
        if not any(min_full_key <= ed <= max_full_key for ed in eff_dates_in_file):
            continue

        full_files_read += 1
        records = get_cached_backup_records(fpath)
        for raw_rec in records:
            if str(raw_rec.get("Status") or "").strip().upper() != "COMPLETED":
                continue
            tp = str(raw_rec.get("Transit Pass") or "").strip().upper()
            if not tp.startswith("TP"):
                continue
            pname = str(raw_rec.get("Product Name") or "").upper()
            if "VERIFIED DISPATCH BALANCE" in pname:
                continue
            pkey = get_unique_permit_key(raw_rec)
            if pkey in unique_completed_pkeys:
                continue
            unique_completed_pkeys.add(pkey)
            eff_k = get_record_effective_date_key(raw_rec, default_date_key=f_date_key)

            in_horizon = start_key <= eff_k <= end_key
            in_prev = (not in_horizon) and (prev_start_key <= eff_k <= prev_end_key)
            in_mtd = month_start_key <= eff_k <= anchor_key
            in_rolling = rolling_start_key <= eff_k <= rolling_end_key

            if in_horizon:
                completed_in_horizon.append((dict(raw_rec), eff_k))

            # Resolve authoritative bpc once per record when needed by prev, MTD, or rolling windows
            if in_prev or in_mtd or in_rolling:
                rc_cases = float(raw_rec.get("Cases") or 0)
                rc_btls = int(raw_rec.get("Bottles") or 0)
                _, rc_bpc = cost_cat.resolve_authoritative_pack_and_bpc(
                    raw_rec, cost_catalog_data, brand_aliases=brand_alias_map
                )
                rc_eq = rc_cases + ((rc_btls / rc_bpc) if rc_bpc > 0 else 0.0)

                if in_prev:
                    prev_tot_cases += rc_eq
                    prev_tot_mrp += float(raw_rec.get("Total MRP") or 0)
                    p_id_prev = raw_rec.get("Permit Number") or raw_rec.get("Transit Pass") or raw_rec.get("Indent Number")
                    if p_id_prev:
                        prev_permits_set.add(p_id_prev)
                    pt_name_prev = raw_rec.get("Retailer Name") or raw_rec.get("Licensee Name")
                    if pt_name_prev:
                        prev_parties_set.add(pt_name_prev)

                if in_mtd:
                    curr_mrp_mtd = float(raw_rec.get("Total MRP") or 0)
                    if curr_mrp_mtd <= 0:
                        p_name_mtd = normalize_brand_key(raw_rec.get("Product Name"))
                        sz_mtd = normalize_size(raw_rec.get("Size"))
                        rate_mtd = sku_rates.get(f"{p_name_mtd}_{sz_mtd}") or sku_rates.get(p_name_mtd, 0.0)
                        if rate_mtd > 0 and rc_cases > 0:
                            curr_mrp_mtd = round(rc_cases * rate_mtd, 2)
                    mtd_tot_cases += rc_eq
                    mtd_tot_mrp += curr_mrp_mtd
                    mtd_days_set.add(eff_k)
                    p_id_mtd = raw_rec.get("Permit Number") or raw_rec.get("Transit Pass") or raw_rec.get("Indent Number")
                    if p_id_mtd:
                        mtd_permits_set.add(p_id_mtd)

                if in_rolling and rc_eq > 0:
                    raw_b_all = str(raw_rec.get("Product Name") or "Unknown Brand").strip()
                    ck_all, _ = resolve_canonical_brand(raw_b_all, brand_alias_map)
                    rc_cat = get_product_category(raw_rec)
                    day_bmap = rolling_brand_by_day.setdefault(eff_k, {})
                    day_bmap[ck_all] = day_bmap.get(ck_all, 0.0) + rc_eq
                    day_cmap = rolling_cat_by_day.setdefault(eff_k, {})
                    day_cmap[rc_cat] = day_cmap.get(rc_cat, 0.0) + rc_eq

            if eff_k[:6] == monthly_ym:
                pt_name_all = raw_rec.get("Retailer Name") or raw_rec.get("Licensee Name") or "Unknown Licensee"
                pt_pid_all = str(raw_rec.get("Permit Number") or raw_rec.get("Transit Pass") or raw_rec.get("Indent Number") or "").strip()
                if pt_pid_all:
                    party_month_order_ids.setdefault(pt_name_all, set()).add(pt_pid_all)
                    party_month_dispatched_ids.setdefault(pt_name_all, set()).add(pt_pid_all)

            if c30_start_key <= eff_k <= end_key:
                pt_name = raw_rec.get("Retailer Name") or raw_rec.get("Licensee Name") or "Unknown Licensee"
                if pt_name not in party_cadence_map:
                    party_cadence_map[pt_name] = {"days": set(), "last_order": ""}
                party_cadence_map[pt_name]["days"].add(eff_k)
                if eff_k > party_cadence_map[pt_name]["last_order"]:
                    party_cadence_map[pt_name]["last_order"] = eff_k

    if lite_index_dirty:
        _persist_lite_index(config_dir)
    if full_files_read >= 8:
        gc.collect()

    # Backfill missing MRPs using SKU rates lookup
    for rec, _ in completed_in_horizon:
        curr_mrp = float(rec.get("Total MRP") or 0)
        if curr_mrp <= 0:
            p_name = normalize_brand_key(rec.get("Product Name"))
            sz = normalize_size(rec.get("Size"))
            rate = sku_rates.get(f"{p_name}_{sz}") or sku_rates.get(p_name, 0.0)
            cs = float(rec.get("Cases") or 0)
            if rate > 0 and cs > 0:
                rec["Total MRP"] = round(cs * rate, 2)
                rec["MRP_Estimated"] = True

    # 4. Handle Pending indents in the current horizon (Fix 42: in-memory cache)
    pending_in_horizon: List[Dict[str, Any]] = []
    target_recon_date_key = end_key if end_key in by_date else (
        max([k for k in sorted_available_dates if k <= end_key], default=latest_avail_key)
    )
    if target_recon_date_key in by_date:
        pending_in_horizon = get_cached_reconciled_pending(target_recon_date_key, config_dir, by_date)

    # 5. Build daily series across all calendar days in [start_key, end_key]
    cur_date = h_start_dt.date()
    end_date_obj = h_end_dt.date()
    daily_series_map: Dict[str, Dict[str, Any]] = {}
    while cur_date <= end_date_obj:
        dk = cur_date.strftime("%Y%m%d")
        daily_series_map[dk] = {
            "date_key": dk,
            "date_str": cur_date.strftime("%d-%b-%Y"),
            "day": cur_date.strftime("%A"),
            "cases": 0.0,
            "cases_only": 0.0,
            "bottles_only": 0,
            "beer_cases": 0.0,
            "imfl_cases": 0.0,
            "cs_cases": 0.0,
            "mrp": 0.0,
            "beer_mrp": 0.0,
            "imfl_mrp": 0.0,
            "cs_mrp": 0.0,
            "permits_count": 0,
            "pending_count": 0,
            "godown_cases": recon_data.get(dk, {}).get("godown_cases"),
            "updated_at": recon_data.get(dk, {}).get("updated_at"),
            "updated_by": recon_data.get(dk, {}).get("updated_by"),
            "note": recon_data.get(dk, {}).get("note"),
            "difference": None,
            "is_closed": True
        }
        cur_date += timedelta(days=1)

    # 6. Aggregate completed dispatches
    summary_tot_cases = 0.0
    summary_cases_only = 0.0
    summary_bottles_only = 0
    summary_dispatched_cs_eq = 0.0
    summary_mrp = 0.0
    summary_bond_basic = 0.0
    summary_true_mrp = 0.0
    summary_excise_tax = 0.0
    summary_priced_cases = 0.0
    summary_bl = 0.0
    summary_lpl = 0.0

    cat_breakdown = {
        "BEER": {"cases": 0.0, "cases_only": 0.0, "bottles": 0, "pending_cases": 0.0, "mrp": 0.0, "pending_mrp": 0.0, "bulk_litres": 0.0, "lpl": 0.0, "permits": 0},
        "IMFL": {"cases": 0.0, "cases_only": 0.0, "bottles": 0, "pending_cases": 0.0, "mrp": 0.0, "pending_mrp": 0.0, "bulk_litres": 0.0, "lpl": 0.0, "permits": 0},
        "CS":   {"cases": 0.0, "cases_only": 0.0, "bottles": 0, "pending_cases": 0.0, "mrp": 0.0, "pending_mrp": 0.0, "bulk_litres": 0.0, "lpl": 0.0, "permits": 0}
    }

    brand_map: Dict[str, Dict[str, Any]] = {}
    pack_map: Dict[str, Dict[str, Any]] = {}
    party_map: Dict[str, Dict[str, Any]] = {}
    permits_set = set()
    cat_permits_sets = {"BEER": set(), "IMFL": set(), "CS": set()}
    cat_pending_permits_sets = {"BEER": set(), "IMFL": set(), "CS": set()}

    canonical_display_cache: Dict[str, str] = {}

    def get_canonical_brand_info(raw_prod_name: Any) -> Tuple[str, str, bool]:
        raw_str = str(raw_prod_name or "Unknown Brand").strip() or "Unknown Brand"
        ck, fam_disp = resolve_canonical_brand(raw_str, brand_alias_map)
        if fam_disp:
            return (ck, fam_disp, True)
        if ck not in canonical_display_cache:
            freqs = canonical_raw_freq.get(ck)
            if freqs:
                best_raw = max(freqs.items(), key=lambda kv: kv[1])[0]
                canonical_display_cache[ck] = clean_brand_display_name(best_raw)
            else:
                canonical_display_cache[ck] = clean_brand_display_name(raw_str)
        return (ck, canonical_display_cache[ck], False)

    for rec, eff_k in completed_in_horizon:
        c = float(rec.get("Cases") or 0)
        b = int(rec.get("Bottles") or 0)
        pack_size, bpc = cost_cat.resolve_authoritative_pack_and_bpc(
            rec, cost_catalog_data, brand_aliases=brand_alias_map
        )
        eq = (b / bpc) if bpc > 0 else 0.0
        tot_eq = c + eq
        mrp_val = float(rec.get("Total MRP") or 0)
        bl_val = float(rec.get("Bulk Litres") or 0)
        lpl_val = float(rec.get("LPL") or 0)
        cat = get_product_category(rec)
        raw_b_name = str(rec.get("Product Name") or "Unknown Brand").strip() or "Unknown Brand"
        b_key, b_name, b_is_family = get_canonical_brand_info(raw_b_name)
        p_name = rec.get("Retailer Name") or rec.get("Licensee Name") or "Unknown Licensee"
        dist = rec.get("District") or rec.get("Destination District") or ""

        summary_tot_cases += tot_eq
        summary_cases_only += c
        summary_bottles_only += b
        summary_dispatched_cs_eq += eq
        summary_mrp += mrp_val
        summary_bl += bl_val
        summary_lpl += lpl_val

        # Read-time official printindent / catalog cost enrichment (never mutates backup files)
        rec_cost = cost_cat.enrich_record_with_costs(rec, cost_catalog_data, brand_aliases=brand_alias_map)
        if rec_cost["has_cost"]:
            summary_bond_basic += rec_cost["basic_total"]
            summary_true_mrp += rec_cost["true_mrp_total"]
            summary_excise_tax += rec_cost["total_tax"]
            summary_priced_cases += tot_eq

        p_id = rec.get("Permit Number") or rec.get("Transit Pass") or rec.get("Indent Number")
        if p_id:
            permits_set.add(p_id)
            if cat in cat_permits_sets:
                cat_permits_sets[cat].add(p_id)

        # Update daily series (accumulate at full float precision; round once after loop)
        if eff_k in daily_series_map:
            ds = daily_series_map[eff_k]
            ds["cases"] += tot_eq
            ds["cases_only"] += c
            ds["bottles_only"] += b
            ds["mrp"] += mrp_val
            ds["permits_count"] += 1
            ds["is_closed"] = False
            if cat == "BEER":
                ds["beer_cases"] += tot_eq
                ds["beer_mrp"] += mrp_val
            elif cat == "CS":
                ds["cs_cases"] += tot_eq
                ds["cs_mrp"] += mrp_val
            else:
                ds["imfl_cases"] += tot_eq
                ds["imfl_mrp"] += mrp_val

        # Update category breakdown
        if cat in cat_breakdown:
            cb = cat_breakdown[cat]
            cb["cases"] += tot_eq
            cb["cases_only"] += c
            cb["bottles"] += b
            cb["mrp"] += mrp_val
            cb["bulk_litres"] += bl_val
            cb["lpl"] += lpl_val

        # Update brand map (keyed by canonical brand key; retains per-variant portal breakdown)
        if b_key not in brand_map:
            brand_map[b_key] = {
                "name": b_name,
                "canonical_key": b_key,
                "is_family": b_is_family,
                "category": cat,
                "dispatched_cases": 0.0,
                "cases_only": 0.0,
                "bottles": 0,
                "pending_cases": 0.0,
                "pending_bottles": 0,
                "total_mrp": 0.0,
                "bond_basic_total": 0.0,
                "true_mrp_total": 0.0,
                "excise_tax_total": 0.0,
                "priced_bottles": 0.0,
                "bulk_litres": 0.0,
                "lpl": 0.0,
                "pack_breakdown": {},
                "variants": {},
                "top_buyers_dict": {},
                "daily_cases": {dk: 0.0 for dk in daily_series_map.keys()}
            }
        bm = brand_map[b_key]
        bm["dispatched_cases"] += tot_eq
        bm["cases_only"] += c
        bm["bottles"] += b
        bm["total_mrp"] += mrp_val
        if rec_cost["has_cost"]:
            bm["bond_basic_total"] += rec_cost["basic_total"]
            bm["true_mrp_total"] += rec_cost["true_mrp_total"]
            bm["excise_tax_total"] += rec_cost["total_tax"]
            bm["priced_bottles"] += rec_cost["total_bottles"]
        bm["bulk_litres"] += bl_val
        bm["lpl"] += lpl_val
        if eff_k in bm["daily_cases"]:
            bm["daily_cases"][eff_k] += tot_eq

        # Pack breakdown under brand
        s_clean = normalize_pack_size(pack_size, rec.get("Size"))
        if s_clean not in bm["pack_breakdown"]:
            bm["pack_breakdown"][s_clean] = {
                "cases": 0.0, "bottles": 0, "mrp": 0.0, "pending_cases": 0.0, "pending_bottles": 0,
                "has_cost": False, "basic_per_bottle": 0.0, "basic_per_case": 0.0,
                "mrp_per_bottle": 0.0, "mrp_per_case": 0.0, "bond_basic_total": 0.0,
                "true_mrp_total": 0.0, "brand_code": ""
            }
        pb = bm["pack_breakdown"][s_clean]
        pb["cases"] += tot_eq
        pb["bottles"] += b
        pb["mrp"] += mrp_val
        if rec_cost["has_cost"]:
            pb["has_cost"] = True
            pb["basic_per_bottle"] = rec_cost["basic_per_bottle"]
            pb["basic_per_case"] = rec_cost["basic_per_case"]
            pb["mrp_per_bottle"] = rec_cost["mrp_per_bottle"]
            pb["mrp_per_case"] = rec_cost["mrp_per_case"]
            pb["bond_basic_total"] += rec_cost["basic_total"]
            pb["true_mrp_total"] += rec_cost["true_mrp_total"]
            if rec_cost["brand_code"]:
                pb["brand_code"] = rec_cost["brand_code"]

        # Track exact raw portal variant breakdown inside this canonical brand
        vinfo = bm["variants"].get(raw_b_name)
        if vinfo is None:
            vinfo = {
                "raw_name": raw_b_name,
                "display_name": clean_brand_display_name(raw_b_name),
                "dispatched_cases": 0.0,
                "pending_cases": 0.0,
                "bottles": 0,
                "pending_bottles": 0,
                "mrp": 0.0,
                "packs": set(),
            }
            bm["variants"][raw_b_name] = vinfo
        vinfo["dispatched_cases"] += tot_eq
        vinfo["bottles"] += b
        vinfo["mrp"] += mrp_val
        vinfo["packs"].add(s_clean)

        # Top buyers under brand
        if p_name not in bm["top_buyers_dict"]:
            bm["top_buyers_dict"][p_name] = {"cases": 0.0, "mrp": 0.0}
        bm["top_buyers_dict"][p_name]["cases"] += tot_eq
        bm["top_buyers_dict"][p_name]["mrp"] += mrp_val

        # Global pack size tracking (Fix 22: key by (s_clean, cat))
        pack_key = (s_clean, cat)
        if pack_key not in pack_map:
            pack_map[pack_key] = {"size": s_clean, "category": cat, "cases": 0.0, "bottles": 0, "mrp": 0.0}
        pack_map[pack_key]["cases"] += tot_eq
        pack_map[pack_key]["bottles"] += b
        pack_map[pack_key]["mrp"] += mrp_val

        # Global party / retailer tracking
        if p_name not in party_map:
            party_map[p_name] = {
                "name": p_name,
                "district": dist,
                "dispatched_cases": 0.0,
                "pending_cases": 0.0,
                "beer_cases": 0.0,
                "imfl_cases": 0.0,
                "cs_cases": 0.0,
                "mrp": 0.0,
                "dispatched_pids": set(),
                "pending_pids": set(),
                "active_days_set": set(),
                "last_order_date": eff_k,
                "brands_dict": {}
            }
        pm = party_map[p_name]
        pm["dispatched_cases"] += tot_eq
        pm["mrp"] += mrp_val
        p_id_clean = str(p_id or "").strip()
        if p_id_clean:
            pm["dispatched_pids"].add(p_id_clean)
        pm["active_days_set"].add(eff_k)
        if not pm["district"] and dist:
            pm["district"] = dist
        if eff_k > pm["last_order_date"]:
            pm["last_order_date"] = eff_k
        if cat == "BEER":
            pm["beer_cases"] += tot_eq
        elif cat == "CS":
            pm["cs_cases"] += tot_eq
        else:
            pm["imfl_cases"] += tot_eq
        if b_name not in pm["brands_dict"]:
            pm["brands_dict"][b_name] = 0.0
        pm["brands_dict"][b_name] += tot_eq

    # 7. Aggregate pending indents
    summary_pending_cases = 0.0
    summary_pending_bottles = 0
    summary_pending_mrp = 0.0
    pending_permits_set = set()
    pending_pick_dict: Dict[Tuple[str, str, str], Dict[str, Any]] = {}

    for prec in pending_in_horizon:
        c = float(prec.get("Cases") or 0)
        b = int(prec.get("Bottles") or 0)
        pack_size, bpc = cost_cat.resolve_authoritative_pack_and_bpc(
            prec, cost_catalog_data, brand_aliases=brand_alias_map
        )
        eq = (b / bpc) if bpc > 0 else 0.0
        tot_eq = c + eq
        mrp_val = float(prec.get("Total MRP") or 0)
        cat = get_product_category(prec)
        raw_b_name = str(prec.get("Product Name") or "Unknown Brand").strip() or "Unknown Brand"
        b_key, b_name, b_is_family = get_canonical_brand_info(raw_b_name)
        p_name = prec.get("Retailer Name") or prec.get("Licensee Name") or "Unknown Licensee"
        dist = prec.get("District") or prec.get("Destination District") or ""

        summary_pending_cases += tot_eq
        summary_pending_bottles += b
        summary_pending_mrp += mrp_val

        p_id = prec.get("Permit Number") or prec.get("Indent Number")
        if p_id:
            pending_permits_set.add(p_id)
            if cat in cat_pending_permits_sets:
                cat_pending_permits_sets[cat].add(p_id)

        if cat in cat_breakdown:
            cat_breakdown[cat]["pending_cases"] += tot_eq
            cat_breakdown[cat]["pending_mrp"] += mrp_val

        # Update brand pending
        if b_key not in brand_map:
            brand_map[b_key] = {
                "name": b_name,
                "canonical_key": b_key,
                "is_family": b_is_family,
                "category": cat,
                "dispatched_cases": 0.0,
                "cases_only": 0.0,
                "bottles": 0,
                "pending_cases": 0.0,
                "pending_bottles": 0,
                "total_mrp": 0.0,
                "bond_basic_total": 0.0,
                "true_mrp_total": 0.0,
                "excise_tax_total": 0.0,
                "priced_bottles": 0.0,
                "bulk_litres": 0.0,
                "lpl": 0.0,
                "pack_breakdown": {},
                "variants": {},
                "top_buyers_dict": {},
                "daily_cases": {dk: 0.0 for dk in daily_series_map.keys()}
            }
        bm_p = brand_map[b_key]
        bm_p["pending_cases"] += tot_eq
        bm_p["pending_bottles"] += b

        # Also track pending volume per pack size under brand_map for complete bifurcation
        s_clean_pending = normalize_pack_size(pack_size, prec.get("Size"))
        if s_clean_pending not in bm_p["pack_breakdown"]:
            bm_p["pack_breakdown"][s_clean_pending] = {
                "cases": 0.0, "bottles": 0, "mrp": 0.0, "pending_cases": 0.0, "pending_bottles": 0
            }
        bm_p["pack_breakdown"][s_clean_pending]["pending_cases"] += tot_eq
        bm_p["pack_breakdown"][s_clean_pending]["pending_bottles"] += b

        # Track pending volume per raw portal variant
        pvinfo = bm_p["variants"].get(raw_b_name)
        if pvinfo is None:
            pvinfo = {
                "raw_name": raw_b_name,
                "display_name": clean_brand_display_name(raw_b_name),
                "dispatched_cases": 0.0,
                "pending_cases": 0.0,
                "bottles": 0,
                "pending_bottles": 0,
                "mrp": 0.0,
                "packs": set(),
            }
            bm_p["variants"][raw_b_name] = pvinfo
        pvinfo["pending_cases"] += tot_eq
        pvinfo["pending_bottles"] += b
        pvinfo["packs"].add(s_clean_pending)

        # Update party pending
        if p_name not in party_map:
            party_map[p_name] = {
                "name": p_name,
                "district": dist,
                "dispatched_cases": 0.0,
                "pending_cases": 0.0,
                "beer_cases": 0.0,
                "imfl_cases": 0.0,
                "cs_cases": 0.0,
                "mrp": 0.0,
                "dispatched_pids": set(),
                "pending_pids": set(),
                "active_days_set": set(),
                "last_order_date": "",
                "brands_dict": {}
            }
        party_map[p_name]["pending_cases"] += tot_eq
        p_id_pending_clean = str(p_id or "").strip()
        if p_id_pending_clean:
            party_map[p_name]["pending_pids"].add(p_id_pending_clean)
            party_total_order_ids.setdefault(p_name, set()).add(p_id_pending_clean)
            prec_eff_k = get_record_effective_date_key(prec, default_date_key=target_recon_date_key or end_key)
            if prec_eff_k[:6] == monthly_ym:
                party_month_order_ids.setdefault(p_name, set()).add(p_id_pending_clean)

        # Warehouse pick-list aggregation (keyed by canonical brand so same physical carton is not split)
        s_clean = normalize_pack_size(pack_size, prec.get("Size"))
        pick_k = (b_key, s_clean, cat)
        if pick_k not in pending_pick_dict:
            pending_pick_dict[pick_k] = {
                "brand_name": b_name,
                "canonical_key": b_key,
                "raw_names_set": set(),
                "pack_size": s_clean,
                "category": cat,
                "cases": 0.0,
                "bottles": 0,
                "total_cases_eq": 0.0,
                "permits_count": 0,
                "licensees_set": set()
            }
        pp = pending_pick_dict[pick_k]
        pp["raw_names_set"].add(raw_b_name)
        pp["cases"] += c
        pp["bottles"] += b
        pp["total_cases_eq"] += tot_eq
        pp["permits_count"] += 1
        pp["licensees_set"].add(p_name)

    # Convert pending pick-list to sorted list
    pending_pick_list = []
    for (b_key_p, s_clean, cat), pinfo in pending_pick_dict.items():
        pending_pick_list.append({
            "brand_name": pinfo["brand_name"],
            "canonical_key": b_key_p,
            "raw_names": sorted(pinfo["raw_names_set"]),
            "pack_size": s_clean,
            "category": cat,
            "cases": round(pinfo["cases"], 2),
            "bottles": pinfo["bottles"],
            "total_cases_eq": round(pinfo["total_cases_eq"], 2),
            "permits_count": pinfo["permits_count"],
            "licensees": sorted(list(pinfo["licensees_set"]))
        })
    pending_pick_list.sort(key=lambda x: x["total_cases_eq"], reverse=True)

    # 8. Compute active days and daily velocity
    daily_series = sorted(daily_series_map.values(), key=lambda d: d["date_key"])
    for d in daily_series:
        d["cases"] = round(d["cases"], 2)
        d["cases_only"] = round(d["cases_only"], 2)
        d["mrp"] = round(d["mrp"], 2)
        d["beer_cases"] = round(d["beer_cases"], 2)
        d["beer_mrp"] = round(d["beer_mrp"], 2)
        d["imfl_cases"] = round(d["imfl_cases"], 2)
        d["imfl_mrp"] = round(d["imfl_mrp"], 2)
        d["cs_cases"] = round(d["cs_cases"], 2)
        d["cs_mrp"] = round(d["cs_mrp"], 2)

    active_days_count = sum(1 for d in daily_series if not d["is_closed"])
    effective_days = max(1, active_days_count)

    # Update godown variance per day
    for d in daily_series:
        if d["godown_cases"] is not None:
            try:
                diff_val = float(d["godown_cases"]) - d["cases"]
                d["difference"] = round(diff_val, 2)
            except Exception:
                d["difference"] = None

    # Totals for physical godown
    godown_cases_sum = 0.0
    has_godown_entries = False
    for d in daily_series:
        if d["godown_cases"] is not None:
            has_godown_entries = True
            godown_cases_sum += float(d["godown_cases"])

    net_godown_difference = round(godown_cases_sum - summary_tot_cases, 2) if has_godown_entries else None

    # Last 10 operating days (up to end_key) for rolling moving-average velocity & trend
    rolling_op_keys = sorted(rolling_brand_by_day.keys())[-10:]
    rolling_window_days = len(rolling_op_keys)
    rolling_date_labels = []
    for rdk in rolling_op_keys:
        try:
            rolling_date_labels.append(datetime.strptime(rdk, "%Y%m%d").strftime("%d %b"))
        except Exception:
            rolling_date_labels.append(rdk)

    # Finalize category breakdown
    for cat_k, cinfo in cat_breakdown.items():
        cinfo["permits"] = len(cat_permits_sets.get(cat_k, set()))
        cinfo["dispatched_permits"] = len(cat_permits_sets.get(cat_k, set()))
        cinfo["pending_permits"] = len(cat_pending_permits_sets.get(cat_k, set()))
        cinfo["cases"] = round(cinfo["cases"], 2)
        cinfo["cases_only"] = round(cinfo["cases_only"], 2)
        cinfo["pending_cases"] = round(cinfo["pending_cases"], 2)
        cinfo["mrp"] = round(cinfo["mrp"], 2)
        cinfo["pending_mrp"] = round(cinfo["pending_mrp"], 2)
        cinfo["bulk_litres"] = round(cinfo["bulk_litres"], 2)
        cinfo["lpl"] = round(cinfo["lpl"], 2)
        cinfo["share_pct"] = round((cinfo["cases"] / summary_tot_cases) * 100, 1) if summary_tot_cases > 0 else 0.0
        cinfo["velocity_per_day"] = round(cinfo["cases"] / effective_days, 1) if effective_days > 0 else 0.0
        cat_roll_cases = sum(rolling_cat_by_day.get(rdk, {}).get(cat_k, 0.0) for rdk in rolling_op_keys)
        cinfo["rolling_velocity_10d"] = round(cat_roll_cases / rolling_window_days, 1) if rolling_window_days > 0 else 0.0
        cinfo["rolling_window_days"] = rolling_window_days

    # Finalize brands_full
    brands_full = []
    for b_key, binfo in brand_map.items():
        b_name = binfo["name"]
        c_eq = round(binfo["dispatched_cases"], 2)
        p_eq = round(binfo["pending_cases"], 2)
        top_buyers_list = [
            {"name": k, "cases": round(v["cases"], 2), "mrp": round(v["mrp"], 2)}
            for k, v in sorted(binfo["top_buyers_dict"].items(), key=lambda x: x[1]["cases"], reverse=True)[:5]
        ]
        sorted_packs = sorted(
            binfo["pack_breakdown"].items(),
            key=lambda kv: (kv[1].get("cases", 0.0), kv[1].get("pending_cases", 0.0)),
            reverse=True
        )
        pack_bd_formatted = {
            k: {
                "cases": round(v.get("cases", 0.0), 2),
                "bottles": v.get("bottles", 0),
                "mrp": round(v.get("mrp", 0.0), 2),
                "pending_cases": round(v.get("pending_cases", 0.0), 2),
                "pending_bottles": v.get("pending_bottles", 0),
                "has_cost": bool(v.get("has_cost", False)),
                "basic_per_bottle": round(v.get("basic_per_bottle", 0.0), 2),
                "basic_per_case": round(v.get("basic_per_case", 0.0), 2),
                "mrp_per_bottle": round(v.get("mrp_per_bottle", 0.0), 2),
                "mrp_per_case": round(v.get("mrp_per_case", 0.0), 2),
                "bond_basic_total": round(v.get("bond_basic_total", 0.0), 2),
                "true_mrp_total": round(v.get("true_mrp_total", 0.0), 2),
                "brand_code": v.get("brand_code", "")
            }
            for k, v in sorted_packs
        }
        sorted_variants = sorted(
            binfo["variants"].values(),
            key=lambda v: (v.get("dispatched_cases", 0.0), v.get("pending_cases", 0.0)),
            reverse=True
        )
        variant_breakdown = [
            {
                "name": v["raw_name"],
                "display_name": v["display_name"],
                "dispatched_cases": round(v["dispatched_cases"], 2),
                "pending_cases": round(v["pending_cases"], 2),
                "bottles": v["bottles"],
                "pending_bottles": v["pending_bottles"],
                "mrp": round(v["mrp"], 2),
                "share_pct": round((v["dispatched_cases"] / c_eq) * 100, 1) if c_eq > 0 else 0.0,
                "packs": sorted(v["packs"]),
            }
            for v in sorted_variants
        ]
        raw_names_list = [v["name"] for v in variant_breakdown]
        sparkline = [round(binfo["daily_cases"][d["date_key"]], 1) for d in daily_series]
        period_vel = round(c_eq / effective_days, 1) if effective_days > 0 else 0.0
        roll_series = [round(rolling_brand_by_day.get(rdk, {}).get(b_key, 0.0), 1) for rdk in rolling_op_keys]
        roll_cases_total = round(sum(rolling_brand_by_day.get(rdk, {}).get(b_key, 0.0) for rdk in rolling_op_keys), 2)
        roll_vel = round(roll_cases_total / rolling_window_days, 1) if rolling_window_days > 0 else 0.0
        vel_vs_avg_pct = round(((period_vel - roll_vel) / roll_vel) * 100, 1) if roll_vel > 0 else None

        brands_full.append({
            "name": b_name,
            "canonical_key": b_key,
            "is_family": bool(binfo.get("is_family", False)),
            "raw_names": raw_names_list,
            "variant_count": len(variant_breakdown),
            "variant_breakdown": variant_breakdown,
            "category": binfo["category"],
            "dispatched_cases": c_eq,
            "cases_only": round(binfo["cases_only"], 2),
            "bottles": binfo["bottles"],
            "pending_cases": p_eq,
            "pending_bottles": binfo["pending_bottles"],
            "total_mrp": round(binfo["total_mrp"], 2),
            "bond_basic_total": round(binfo.get("bond_basic_total", 0.0), 2),
            "true_mrp_total": round(binfo.get("true_mrp_total", 0.0), 2),
            "excise_tax_total": round(binfo.get("excise_tax_total", 0.0), 2),
            "has_cost": bool(binfo.get("priced_bottles", 0.0) > 0),
            "avg_basic_per_bottle": round(binfo.get("bond_basic_total", 0.0) / binfo["priced_bottles"], 2) if binfo.get("priced_bottles", 0.0) > 0 else 0.0,
            "avg_mrp_per_bottle": round(binfo.get("true_mrp_total", 0.0) / binfo["priced_bottles"], 2) if binfo.get("priced_bottles", 0.0) > 0 else 0.0,
            "bulk_litres": round(binfo["bulk_litres"], 2),
            "lpl": round(binfo["lpl"], 2),
            "velocity_per_day": period_vel,
            "rolling_velocity_10d": roll_vel,
            "rolling_window_days": rolling_window_days,
            "rolling_10d_cases": roll_cases_total,
            "rolling_sparkline_10d": roll_series,
            "rolling_sparkline_dates": rolling_date_labels,
            "velocity_vs_avg_pct": vel_vs_avg_pct,
            "share_pct": round((c_eq / summary_tot_cases) * 100, 1) if summary_tot_cases > 0 else 0.0,
            "pack_breakdown": pack_bd_formatted,
            "top_buyers": top_buyers_list,
            "daily_sparkline": sparkline
        })
    brands_full.sort(key=lambda x: (x["dispatched_cases"], x["pending_cases"]), reverse=True)

    # Finalize pack_sizes_full (Fix 22: keyed by (size, category))
    pack_sizes_full = []
    for (s_clean, pcat), sinfo in pack_map.items():
        scs = round(sinfo["cases"], 2)
        pack_sizes_full.append({
            "size": sinfo["size"],
            "pack_size": sinfo["size"],
            "category": sinfo["category"],
            "cases": scs,
            "bottles": sinfo["bottles"],
            "mrp": round(sinfo["mrp"], 2),
            "share_pct": round((scs / summary_tot_cases) * 100, 1) if summary_tot_cases > 0 else 0.0
        })
    pack_sizes_full.sort(key=lambda x: x["cases"], reverse=True)

    # Finalize parties_full (Fix 21: 30-day lookback cadence)
    parties_full = []
    for p_name, pinfo in party_map.items():
        pcs = round(pinfo["dispatched_cases"], 2)
        p_pending = round(pinfo["pending_cases"], 2)
        top_brands_bought = [
            {"name": k, "cases": round(v, 2)}
            for k, v in sorted(pinfo["brands_dict"].items(), key=lambda x: x[1], reverse=True)[:4]
        ]
        cad_info = party_cadence_map.get(p_name, {"days": set(), "last_order": ""})
        act_cnt = len(cad_info["days"])
        last_ord_key = cad_info["last_order"] or pinfo.get("last_order_date", "")

        if not last_ord_key or act_cnt == 0:
            cadence = "dormant"
        elif last_ord_key < c14_start_key:
            cadence = "dormant"
        elif act_cnt >= 4:
            cadence = "regular"
        else:
            cadence = "active"

        last_ord_str = ""
        if last_ord_key:
            try:
                last_ord_str = datetime.strptime(last_ord_key, "%Y%m%d").strftime("%d-%b-%Y")
            except Exception:
                last_ord_str = last_ord_key

        disp_pids = pinfo["dispatched_pids"]
        pend_pids = pinfo["pending_pids"]
        period_orders_cnt = len(disp_pids | pend_pids)
        monthly_orders_cnt = len(party_month_order_ids.get(p_name, set()))
        monthly_dispatched_cnt = len(party_month_dispatched_ids.get(p_name, set()))
        total_orders_cnt = len(party_total_order_ids.get(p_name, set()))

        parties_full.append({
            "name": p_name,
            "district": pinfo["district"] or "ASSAM",
            "dispatched_cases": pcs,
            "pending_cases": p_pending,
            "beer_cases": round(pinfo["beer_cases"], 2),
            "imfl_cases": round(pinfo["imfl_cases"], 2),
            "cs_cases": round(pinfo["cs_cases"], 2),
            "mrp": round(pinfo["mrp"], 2),
            "indent_count": period_orders_cnt,
            "dispatched_permits": len(disp_pids),
            "pending_permits": len(pend_pids),
            "monthly_orders": monthly_orders_cnt,
            "monthly_dispatched_orders": monthly_dispatched_cnt,
            "monthly_orders_label": monthly_orders_label,
            "monthly_orders_short": monthly_orders_short,
            "total_orders": total_orders_cnt,
            "total_orders_since": total_orders_since,
            "active_days": act_cnt,
            "last_order_date": last_ord_str,
            "cadence_status": cadence,
            "brands_bought": top_brands_bought
        })
    parties_full.sort(key=lambda x: (x["dispatched_cases"], x["pending_cases"]), reverse=True)

    # 9. Compute Previous Period Summary and Delta Badges (streamed during file pass)
    prev_tot_cases = round(prev_tot_cases, 2)
    prev_tot_mrp = round(prev_tot_mrp, 2)
    # Fix 10: return None (null in JSON) if previous period value is 0
    delta_cases_pct = round(((summary_tot_cases - prev_tot_cases) / prev_tot_cases) * 100, 1) if prev_tot_cases > 0 else None
    delta_mrp_pct = round(((summary_mrp - prev_tot_mrp) / prev_tot_mrp) * 100, 1) if prev_tot_mrp > 0 else None
    delta_permits_pct = round(((len(permits_set) - len(prev_permits_set)) / len(prev_permits_set)) * 100, 1) if len(prev_permits_set) > 0 else None

    # 10. Compile raw permit items for ledger (skipped when include_permits=False to save ~27MB RAM & bandwidth)
    all_permits_raw = []
    if include_permits:
        for raw_item in ([r for r, _ in completed_in_horizon] + pending_in_horizon):
            item_copy = dict(raw_item)
            resolved_pack, _ = cost_cat.resolve_authoritative_pack_and_bpc(
                item_copy, cost_catalog_data, brand_aliases=brand_alias_map
            )
            item_copy["Pack Size"] = resolved_pack
            p_ck, p_disp, _ = get_canonical_brand_info(item_copy.get("Product Name"))
            item_copy["Canonical Brand"] = p_disp
            item_copy["Canonical Brand Key"] = p_ck
            rc = cost_cat.enrich_record_with_costs(item_copy, cost_catalog_data, brand_aliases=brand_alias_map)
            if rc["has_cost"]:
                item_copy["Basic Per Bottle"] = rc["basic_per_bottle"]
                item_copy["Basic Per Case"] = rc["basic_per_case"]
                item_copy["Basic Amount"] = rc["basic_total"]
                item_copy["Ad Valorem Levy"] = rc["ad_valorem_total"]
                item_copy["VAT Amount"] = rc["vat_total"]
                item_copy["TPF Amount"] = rc["tpf_total"]
                item_copy["Unit MRP"] = rc["mrp_per_bottle"]
                item_copy["True Total MRP"] = rc["true_mrp_total"]
                item_copy["Brand Code"] = rc["brand_code"]
                item_copy["Cost Source"] = rc["cost_source"]
            all_permits_raw.append(item_copy)

    portal_meta = _get_portal_last_updated_meta(config_dir, fallback_mtime=cache_sig[1])

    result_payload = {
        "last_updated": portal_meta["last_updated"],
        "last_updated_full": portal_meta["last_updated_full"],
        "last_updated_ts": portal_meta["last_updated_ts"],
        "last_updated_iso": portal_meta["last_updated_iso"],
        "permits_omitted": not include_permits,
        "horizon": {
            "mode": mode,
            "anchor_date": anchor_dt.strftime("%Y-%m-%d"),
            "start_date": h_start_dt.strftime("%Y-%m-%d"),
            "end_date": h_end_dt.strftime("%Y-%m-%d"),
            "start_date_key": start_key,
            "end_date_key": end_key,
            "display_label": display_label,
            "prev_start_date": p_start_dt.strftime("%Y-%m-%d"),
            "prev_end_date": p_end_dt.strftime("%Y-%m-%d"),
            "prev_display_label": prev_display_label,
            "available_dates": sorted_available_dates
        },
        "summary": {
            "total_cases": round(summary_tot_cases, 2),
            "cases_only": round(summary_cases_only, 2),
            "bottles_only": summary_bottles_only,
            "dispatched_cs_eq": round(summary_dispatched_cs_eq, 2),
            "pending_cases": round(summary_pending_cases, 2),
            "pending_bottles": summary_pending_bottles,
            "pending_permits_count": len(pending_permits_set),
            "permits_count": len(permits_set),
            "active_parties_count": len(party_map),
            "total_mrp": round(summary_mrp, 2),
            "pending_mrp": round(summary_pending_mrp, 2),
            "bond_basic_total": round(summary_bond_basic, 2),
            "true_mrp_total": round(summary_true_mrp, 2),
            "total_excise_tax": round(summary_excise_tax, 2),
            "priced_cases": round(summary_priced_cases, 2),
            "cost_coverage_pct": round((summary_priced_cases / summary_tot_cases) * 100, 1) if summary_tot_cases > 0 else 0.0,
            "bulk_litres": round(summary_bl, 2),
            "lpl": round(summary_lpl, 2),
            "avg_case_price": round(summary_mrp / summary_tot_cases, 2) if summary_tot_cases > 0 else 0.0,
            "active_days": active_days_count,
            "total_days": len(daily_series),
            "cases_per_day": round(summary_tot_cases / effective_days, 1) if effective_days > 0 else 0.0,
            "mrp_per_day": round(summary_mrp / effective_days, 1) if effective_days > 0 else 0.0,
            "godown_cases": round(godown_cases_sum, 2) if has_godown_entries else None,
            "difference": net_godown_difference,
            "mtd_cases": round(mtd_tot_cases, 2),
            "mtd_mrp": round(mtd_tot_mrp, 2),
            "mtd_active_days": len(mtd_days_set),
            "mtd_permits_count": len(mtd_permits_set),
            "mtd_label": anchor_dt.strftime("%B %Y") if mode == "month" else (anchor_dt.strftime("%b %Y") + " MTD")
        },
        "previous_period_summary": {
            "total_cases": prev_tot_cases,
            "total_mrp": prev_tot_mrp,
            "permits_count": len(prev_permits_set),
            "active_parties_count": len(prev_parties_set),
            "delta_cases_pct": delta_cases_pct,
            "delta_mrp_pct": delta_mrp_pct,
            "delta_permits_pct": delta_permits_pct
        },
        "category_breakdown": cat_breakdown,
        "brands_full": brands_full,
        "pack_sizes_full": pack_sizes_full,
        "parties_full": parties_full,
        "daily_series": daily_series,
        "pending_pick_list": pending_pick_list,
        "permits": all_permits_raw
    }

    encoded = _fast_json_dumps_bytes(result_payload)
    return encoded


def _compute_permits_only_sync(
    mode: str = "day",
    date: Optional[str] = None,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None
) -> bytes:
    """
    Fast, low-RAM permit ledger builder for /api/analytics/permits.
    Uses _FILE_LITE_INDEX to only read backup files whose effective dates intersect [start_key, end_key].
    """
    config_dir = automation_utils.get_data_dir()
    sku_rates = get_cached_sku_rates(config_dir)
    brand_alias_map = _load_brand_aliases(config_dir)

    backup_files = [
        f for f in glob.glob(os.path.join(config_dir, "backup_permits_*.json"))
        if "latest.json" not in f
    ]
    by_date: Dict[str, Dict[str, Any]] = {}
    for filepath in backup_files:
        basename = os.path.basename(filepath)
        ts = basename.replace("backup_permits_", "").replace(".json", "")
        date_key = ts.split("_")[0]
        if not date_key.isdigit() or len(date_key) != 8 or date_key < "20260101":
            continue
        try:
            mtime = os.path.getmtime(filepath)
        except Exception:
            mtime = 0
        if date_key not in by_date or ts > by_date[date_key].get("ts", "") or (ts == by_date[date_key].get("ts", "") and mtime > by_date[date_key]["mtime"]):
            by_date[date_key] = {"filepath": filepath, "filename": basename, "mtime": mtime, "ts": ts}

    sorted_available_dates = sorted(by_date.keys())
    latest_avail_key = sorted_available_dates[-1] if sorted_available_dates else get_now_ist().strftime("%Y%m%d")

    mode = (mode or "day").lower().strip()
    if mode not in ("day", "week", "month", "range"):
        mode = "day"

    anchor_dt = parse_flexible_date(date)
    if not anchor_dt:
        anchor_dt = parse_flexible_date(latest_avail_key) or get_now_ist()

    if mode == "day":
        h_start_dt = anchor_dt
        h_end_dt = anchor_dt
    elif mode == "week":
        h_end_dt = anchor_dt
        h_start_dt = h_end_dt - timedelta(days=6)
    elif mode == "month":
        h_start_dt = anchor_dt.replace(day=1)
        next_m = (h_start_dt.replace(day=28) + timedelta(days=4)).replace(day=1)
        h_end_dt = next_m - timedelta(days=1)
    else:
        parsed_s = parse_flexible_date(start_date)
        parsed_e = parse_flexible_date(end_date)
        if not parsed_s or not parsed_e:
            parsed_e = anchor_dt
            parsed_s = parsed_e - timedelta(days=6)
        if parsed_s > parsed_e:
            parsed_s, parsed_e = parsed_e, parsed_s
        h_start_dt = parsed_s
        h_end_dt = parsed_e

    start_key = h_start_dt.strftime("%Y%m%d")
    end_key = h_end_dt.strftime("%Y%m%d")

    canonical_raw_freq: Dict[str, Dict[str, int]] = {}
    completed_in_horizon: List[Dict[str, Any]] = []
    unique_completed_pkeys: Set[str] = set()
    lite_index_dirty = False

    for f_date_key, finfo in by_date.items():
        fpath = finfo["filepath"]
        lite, was_new = _get_file_lite_entry(fpath, f_date_key, config_dir)
        if was_new:
            lite_index_dirty = True

        for rb_n, cnt in (lite.get("brand_raw_freq") or {}).items():
            ck_l, _ = resolve_canonical_brand(rb_n, brand_alias_map)
            fb_l = canonical_raw_freq.setdefault(ck_l, {})
            fb_l[rb_n] = fb_l.get(rb_n, 0) + cnt

        eff_dates_in_file = lite.get("eff_dates") or ()
        if not any(start_key <= ed <= end_key for ed in eff_dates_in_file):
            continue

        records = get_cached_backup_records(fpath)
        for raw_rec in records:
            if str(raw_rec.get("Status") or "").strip().upper() != "COMPLETED":
                continue
            tp = str(raw_rec.get("Transit Pass") or "").strip().upper()
            if not tp.startswith("TP"):
                continue
            if "VERIFIED DISPATCH BALANCE" in str(raw_rec.get("Product Name") or "").upper():
                continue
            pkey = get_unique_permit_key(raw_rec)
            if pkey in unique_completed_pkeys:
                continue
            unique_completed_pkeys.add(pkey)
            eff_k = get_record_effective_date_key(raw_rec, default_date_key=f_date_key)
            if start_key <= eff_k <= end_key:
                completed_in_horizon.append(dict(raw_rec))

    if lite_index_dirty:
        _persist_lite_index(config_dir)

    for rec in completed_in_horizon:
        curr_mrp = float(rec.get("Total MRP") or 0)
        if curr_mrp <= 0:
            p_name = normalize_brand_key(rec.get("Product Name"))
            sz = normalize_size(rec.get("Size"))
            rate = sku_rates.get(f"{p_name}_{sz}") or sku_rates.get(p_name, 0.0)
            cs = float(rec.get("Cases") or 0)
            if rate > 0 and cs > 0:
                rec["Total MRP"] = round(cs * rate, 2)
                rec["MRP_Estimated"] = True

    pending_in_horizon: List[Dict[str, Any]] = []
    target_recon_date_key = end_key if end_key in by_date else (
        max([k for k in sorted_available_dates if k <= end_key], default=latest_avail_key)
    )
    if target_recon_date_key in by_date:
        pending_in_horizon = get_cached_reconciled_pending(target_recon_date_key, config_dir, by_date)

    canonical_display_cache: Dict[str, str] = {}

    def get_canonical_brand_info(raw_prod_name: Any) -> Tuple[str, str, bool]:
        raw_str = str(raw_prod_name or "Unknown Brand").strip() or "Unknown Brand"
        ck, fam_disp = resolve_canonical_brand(raw_str, brand_alias_map)
        if fam_disp:
            return (ck, fam_disp, True)
        if ck not in canonical_display_cache:
            freqs = canonical_raw_freq.get(ck)
            if freqs:
                best_raw = max(freqs.items(), key=lambda kv: kv[1])[0]
                canonical_display_cache[ck] = clean_brand_display_name(best_raw)
            else:
                canonical_display_cache[ck] = clean_brand_display_name(raw_str)
        return (ck, canonical_display_cache[ck], False)

    all_permits_raw = []
    for raw_item in (completed_in_horizon + pending_in_horizon):
        item_copy = dict(raw_item)
        item_copy["Pack Size"] = normalize_pack_size(item_copy.get("Pack Size"), item_copy.get("Size"))
        p_ck, p_disp, _ = get_canonical_brand_info(item_copy.get("Product Name"))
        item_copy["Canonical Brand"] = p_disp
        item_copy["Canonical Brand Key"] = p_ck
        all_permits_raw.append(item_copy)

    return json.dumps({
        "horizon": {
            "mode": mode,
            "start_date_key": start_key,
            "end_date_key": end_key,
        },
        "permits": all_permits_raw,
    }, separators=(",", ":")).encode("utf-8")

LATEST_WEBHOOK_DATA = None

@app.post("/api/upload-results")
async def upload_results(request: Request):
    """
    Endpoint for GitHub Actions (or remote runners) to POST scraped JSON records to Fly.io.
    """
    global LATEST_WEBHOOK_DATA
    try:
        payload = await request.json()
        secret = payload.get("secret")
        expected_secret = os.environ.get("WEBHOOK_SECRET") or os.environ.get("CRON_SECRET")
        if not expected_secret:
            cron_secret_file = os.path.join(automation_utils.get_data_dir(), ".cron_secret")
            if os.path.exists(cron_secret_file):
                try:
                    with open(cron_secret_file, "r") as cf:
                        k = cf.read().strip()
                        if k: expected_secret = k
                except Exception: pass
        if not expected_secret:
            return JSONResponse(status_code=503, content={"error": "Webhook secret not configured"})
        if secret != expected_secret:
            return JSONResponse(status_code=403, content={"error": "Invalid webhook secret authorization"})
        
        records = payload.get("records", [])
        date_str = payload.get("date")
        has_errors = bool(payload.get("has_errors", False))
        failed_bonds = [str(b).upper() for b in (payload.get("failed_bonds") or [])]
        
        config_dir = automation_utils.get_data_dir()
        os.makedirs(config_dir, exist_ok=True)
        
        from datetime import datetime, timezone, timedelta
        ist = timezone(timedelta(hours=5, minutes=30))
        parsed_date = None
        target_dt = None
        
        if date_str:
            target_dt = parse_date_str(date_str)
            if target_dt:
                parsed_date = target_dt.strftime("%Y%m%d")
                
        if not target_dt:
            for item in records:
                d = item.get("Date")
                if d:
                    target_dt = parse_date_str(d)
                    if target_dt:
                        parsed_date = target_dt.strftime("%Y%m%d")
                        break
                        
        if not target_dt:
            target_dt = datetime.now(ist)
            parsed_date = target_dt.strftime("%Y%m%d")
            
        canonical_filename = f"backup_permits_{parsed_date}_000000.json"
        latest_filename = "backup_permits_latest.json"
        canonical_path = os.path.join(config_dir, canonical_filename)
        
        # Load existing records for this date (if any) to guard against empty/failed or degraded runs
        ex_data = []
        existing_completed = []
        if os.path.exists(canonical_path):
            try:
                with open(canonical_path, "r") as ef:
                    ex_data = json.load(ef) or []
                for it in ex_data:
                    if str(it.get("Status", "")).upper() == "COMPLETED":
                        existing_completed.append(it)
            except Exception: pass

        # Guard against failed runs pushing empty records (or only carried-over records when all bonds failed)
        fresh_incoming = [it for it in records if not it.get("carried_over")]
        if len(fresh_incoming) == 0 and (has_errors or failed_bonds or len(existing_completed) > 0):
            err_msg = f"Rejected empty/failed scrape upload for {date_str} (failed_bonds={failed_bonds}, has_errors={has_errors}, existing_completed={len(existing_completed)})"
            print(f"🚨 {err_msg}")
            JOB_MANAGER.add_log(f"🚨 {err_msg}\n")
            JOB_MANAGER.mark_completed(success=False, error=err_msg)
            return JSONResponse(status_code=422, content={"status": "error", "error": err_msg})

        # Guard against degraded completed indents while allowing verified Form-34 scrapes
        # to self-heal previously unverified modal-fallback / cloned / BL-corrupted indents.
        existing_by_indent = {}
        existing_indent_cases = {}
        for it in existing_completed:
            iid = get_unique_indent_id(it)
            existing_by_indent.setdefault(iid, []).append(it)
            existing_indent_cases[iid] = existing_indent_cases.get(iid, 0.0) + float(it.get("Cases") or 0)

        existing_corrupted_indents = detect_corrupted_indents(existing_by_indent)

        incoming_by_indent = {}
        incoming_indent_cases = {}
        incoming_indent_has_valid_skus = set()
        for it in records:
            pname = str(it.get("Product Name") or "").strip().upper()
            is_err = bool(it.get("extraction_error")) or (pname in ["EXTRACTION_FAILED", "UNKNOWN"]) or (not pname and float(it.get("Cases") or 0) == 0 and int(it.get("Bottles") or 0) == 0 and float(it.get("Total MRP") or 0) == 0)
            if str(it.get("Status", "")).upper() == "COMPLETED" and not is_err:
                iid = get_unique_indent_id(it)
                incoming_by_indent.setdefault(iid, []).append(it)
                incoming_indent_cases[iid] = incoming_indent_cases.get(iid, 0.0) + float(it.get("Cases") or 0)
                if float(it.get("Cases") or 0) > 0 or int(it.get("Bottles") or 0) > 0 or float(it.get("Total MRP") or 0) > 0:
                    incoming_indent_has_valid_skus.add(iid)

        incoming_verified_indents = {
            iid for iid, items in incoming_by_indent.items()
            if is_form34_verified_indent(items) and not has_bl_quantity_mismatch(items)
        }
        healed_indents = existing_corrupted_indents.intersection(incoming_verified_indents)

        degraded_or_missing_indents = set()
        for iid, ex_c in existing_indent_cases.items():
            if iid in healed_indents:
                continue
            inc_c = incoming_indent_cases.get(iid, 0.0)
            if iid not in incoming_indent_has_valid_skus or inc_c < (ex_c - 0.01):
                degraded_or_missing_indents.add(iid)
            elif iid not in existing_corrupted_indents and iid not in incoming_verified_indents:
                degraded_or_missing_indents.add(iid)

        protected_records = [
            it for it in records
            if not (
                (str(it.get("Status", "")).upper() == "COMPLETED" or str(it.get("Transit Pass", "")).upper().startswith("TP"))
                and (
                    get_unique_indent_id(it) in degraded_or_missing_indents
                    or bool(it.get("extraction_error"))
                    or str(it.get("Product Name") or "").strip().upper() in ["EXTRACTION_FAILED", "UNKNOWN"]
                    or (not str(it.get("Product Name") or "").strip() and float(it.get("Cases") or 0) == 0 and int(it.get("Bottles") or 0) == 0 and float(it.get("Total MRP") or 0) == 0)
                )
            )
        ]

        incoming_completed_indents = {get_unique_indent_id(it) for it in protected_records if str(it.get("Status", "")).upper() == "COMPLETED"}
        incoming_completed_bonds = {str(it.get("Bond Type", "")).upper() for it in protected_records if str(it.get("Status", "")).upper() == "COMPLETED" and str(it.get("Bond Type", "")).upper() not in failed_bonds}
        incoming_keys = {get_unique_permit_key(it) for it in protected_records}

        records_to_reconcile = list(protected_records)
        for ex in existing_completed:
            ex_bond = str(ex.get("Bond Type", "")).upper()
            ex_iid = get_unique_indent_id(ex)
            if ex_iid in healed_indents:
                continue
            ex_key = get_unique_permit_key(ex)
            # Preserve existing completed if bond failed/missing, indent missing, or indent was degraded
            if ex_bond in failed_bonds or ex_bond not in incoming_completed_bonds or ex_iid not in incoming_completed_indents or ex_iid in degraded_or_missing_indents:
                if ex_key not in incoming_keys:
                    records_to_reconcile.append(ex)
                    incoming_keys.add(ex_key)

        # If a specific bond failed in a partial run, also preserve existing fresh PENDING records for that bond (unless completed in current run)
        if failed_bonds and ex_data:
            for ex in ex_data:
                if str(ex.get("Status", "")).upper() == "PENDING" and not ex.get("carried_over"):
                    ex_bond = str(ex.get("Bond Type", "")).upper()
                    ex_iid = get_unique_indent_id(ex)
                    ex_key = get_unique_permit_key(ex)
                    if ex_bond in failed_bonds and ex_key not in incoming_keys and ex_iid not in incoming_completed_indents:
                        records_to_reconcile.append(ex)
                        incoming_keys.add(ex_key)
                
        # Reconcile merged records with 7-day backups
        reconciled_records = reconcile_permits(records_to_reconcile, target_dt, config_dir, lookback_days=7)
        
        # Partition target date records vs cross-date completed records
        # Completed records are strictly grouped by eff_k = get_record_effective_date_key(r)
        completed_by_date: Dict[str, List[Dict[str, Any]]] = {}
        pending_records: List[Dict[str, Any]] = []

        for r in reconciled_records:
            st = str(r.get("Status", "")).strip().upper()
            tp = str(r.get("Transit Pass", "")).strip().upper()
            is_comp = (st == "COMPLETED" or tp.startswith("TP"))
            
            if is_comp:
                r["Status"] = "COMPLETED"
                eff_k = get_record_effective_date_key(r, default_date_key=parsed_date)
                if not eff_k or len(eff_k) != 8:
                    eff_k = parsed_date
                completed_by_date.setdefault(eff_k, []).append(r)
            elif st == "PENDING":
                pending_records.append(r)

        # Global completed indent index: newly completed + all existing in config_dir
        all_completed_iids_global = {get_unique_indent_id(r) for recs in completed_by_date.values() for r in recs}
        for bf in glob.glob(os.path.join(config_dir, "backup_permits_*.json")):
            if "latest.json" in bf:
                continue
            try:
                with open(bf, "r", encoding="utf-8") as fp:
                    bdata = json.load(fp) or []
                for it in bdata:
                    if str(it.get("Status", "")).upper() == "COMPLETED" or str(it.get("Transit Pass", "")).upper().startswith("TP"):
                        all_completed_iids_global.add(get_unique_indent_id(it))
            except Exception:
                pass

        # Valid pending: drop any indent that is completed anywhere
        valid_pending = [r for r in pending_records if get_unique_indent_id(r) not in all_completed_iids_global]

        # For canonical_records (the target parsed_date file):
        # 1. Completed dispatches whose effective date strictly matches parsed_date
        target_completed = completed_by_date.get(parsed_date, [])
        # 2. Truly pending indents whose Application Date matches parsed_date
        canonical_pending = []
        for r in valid_pending:
            app_d = parse_date_str(r.get("Application Date") or r.get("Date"))
            app_k = app_d.strftime("%Y%m%d") if app_d else parsed_date
            if app_k == parsed_date:
                canonical_pending.append(r)

        # Cumulative Monotonic Guard: Ensure target_completed never drops verified completed lines from existing_completed
        if existing_completed:
            target_completed_keys = {get_unique_permit_key(it) for it in target_completed}
            for ex in existing_completed:
                eff_k = get_record_effective_date_key(ex, default_date_key=parsed_date)
                if eff_k == parsed_date and get_unique_permit_key(ex) not in target_completed_keys:
                    target_completed.append(ex)
                    target_completed_keys.add(get_unique_permit_key(ex))

        canonical_records = clean_permit_records(canonical_pending + target_completed, config_dir=config_dir)
            
        with open(os.path.join(config_dir, canonical_filename), "w") as f:
            json.dump(canonical_records, f, indent=4)

        # Protect Live Snapshot from Historical Backfills:
        # Only overwrite LATEST_WEBHOOK_DATA and backup_permits_latest.json if the uploaded parsed_date
        # is >= latest date currently in config/backup_permits_*.json (or matches today's IST date)
        existing_backup_dates = []
        for bf_path in glob.glob(os.path.join(config_dir, "backup_permits_*.json")):
            b_name = os.path.basename(bf_path)
            if b_name == latest_filename or b_name == canonical_filename:
                continue
            parts = b_name.split("_")
            if len(parts) >= 3 and len(parts[2]) == 8 and parts[2].isdigit():
                existing_backup_dates.append(parts[2])

        max_existing_date = max(existing_backup_dates) if existing_backup_dates else ""
        today_ist_date = get_now_ist().strftime("%Y%m%d")

        if parsed_date >= max_existing_date or parsed_date == today_ist_date:
            LATEST_WEBHOOK_DATA = canonical_records
            with open(os.path.join(config_dir, latest_filename), "w") as f:
                json.dump(canonical_records, f, indent=4)
            
        # Bidirectional cross-day attribution: for ANY other date where eff_k != parsed_date
        # (both eff_k < parsed_date like prior-day dispatches AND eff_k > parsed_date like permits applied earlier but approved on a later date)
        for o_date, o_recs in completed_by_date.items():
            if o_date == parsed_date:
                continue
            o_filename = f"backup_permits_{o_date}_000000.json"
            o_path = os.path.join(config_dir, o_filename)
            existing_o_data = []
            if os.path.exists(o_path):
                try:
                    with open(o_path, "r", encoding="utf-8") as of:
                        existing_o_data = json.load(of) or []
                except Exception:
                    existing_o_data = []
            
            o_keys = {get_unique_permit_key(it) for it in existing_o_data}
            # Purge any stale pending entries for indents that are now completed!
            existing_o_data = [
                it for it in existing_o_data
                if not (str(it.get("Status", "")).upper() == "PENDING" and get_unique_indent_id(it) in all_completed_iids_global)
            ]
            updated = False
            for nr in o_recs:
                nr_key = get_unique_permit_key(nr)
                if nr_key not in o_keys:
                    existing_o_data.append(nr)
                    o_keys.add(nr_key)
                    updated = True
                    
            if updated or any(str(it.get("Status", "")).upper() == "PENDING" and get_unique_indent_id(it) in all_completed_iids_global for it in existing_o_data):
                cleaned_o = clean_permit_records(existing_o_data, config_dir=config_dir)
                with open(o_path, "w", encoding="utf-8") as of:
                    json.dump(cleaned_o, of, indent=4)
                print(f"🔄 Cross-day sync: Updated {o_filename} with {len(o_recs)} crossover dispatches (eff_k={o_date}) & purged completed pending")

        # Global purge of stale pending indents across ALL backup files:
        # If an indent was completed in this run, ensure NO backup file still lists it as PENDING!
        if all_completed_iids_global:
            for bf in glob.glob(os.path.join(config_dir, "backup_permits_*.json")):
                if "latest.json" in bf or os.path.basename(bf) == canonical_filename:
                    continue
                try:
                    with open(bf, "r", encoding="utf-8") as fp:
                        bdata = json.load(fp) or []
                    has_stale = any(str(it.get("Status", "")).upper() == "PENDING" and get_unique_indent_id(it) in all_completed_iids_global for it in bdata)
                    if has_stale:
                        bdata_purged = [it for it in bdata if not (str(it.get("Status", "")).upper() == "PENDING" and get_unique_indent_id(it) in all_completed_iids_global)]
                        with open(bf, "w", encoding="utf-8") as fp:
                            json.dump(bdata_purged, fp, indent=4)
                        print(f"🧹 Purged stale pending indents from {os.path.basename(bf)}")
                except Exception as e_purge:
                    print(f"⚠️ Error purging stale pending from {bf}: {e_purge}")
            
        # Clean up any extra timestamp files for the same target date
        for old_f in glob.glob(os.path.join(config_dir, f"backup_permits_{parsed_date}_*.json")):
            if os.path.basename(old_f) != canonical_filename:
                try: os.remove(old_f)
                except: pass
                
        print(f"📥 Received & Reconciled {len(reconciled_records)} scraped records via webhook for date {date_str} -> saved to {canonical_filename}")
        
        # Notify Job Manager of completion if cloud run was active
        JOB_MANAGER.mark_completed(success=True)
        JOB_MANAGER.add_log(f"📥 Webhook received & saved {len(reconciled_records)} records for date {date_str} -> {canonical_filename}\n")
        
        # Invalidate in-memory caches and reclaim memory after webhook ingestion
        _FILE_RECORDS_CACHE.clear()
        _FILE_COMPLETED_IIDS_CACHE.clear()
        with _FILE_LITE_INDEX_LOCK:
            _FILE_LITE_INDEX.pop(canonical_path, None)
            for o_date in completed_by_date.keys():
                _FILE_LITE_INDEX.pop(os.path.join(config_dir, f"backup_permits_{o_date}_000000.json"), None)
        _RECONCILED_PENDING_CACHE.clear()
        _MOVEMENT_RESPONSE_CACHE.clear()
        gc.collect()

        return JSONResponse(content={
            "status": "success",
            "message": f"Saved and reconciled {len(reconciled_records)} records for date {date_str}",
            "filename": canonical_filename
        })
    except Exception as e:
        JOB_MANAGER.mark_completed(success=False, error=str(e))
        return JSONResponse(status_code=500, content={"error": f"Failed to save uploaded records: {str(e)}"})

@app.get("/api/backup/cached-indents")
async def get_cached_indents(request: Request, date: str = None, lookback_days: int = 7, secret: str = None):
    """
    Returns verified completed indent records for fast incremental scraping.
    Allows remote and cloud scrapers to skip already-scraped Form-34 passes.
    """
    expected_secret = (os.environ.get("WEBHOOK_SECRET") or os.environ.get("CRON_SECRET") or "").strip()
    provided_secret = (secret or request.query_params.get("secret") or request.headers.get("x-cron-secret") or "").strip()
    if not expected_secret or provided_secret != expected_secret:
        return JSONResponse(status_code=403, content={"error": "Invalid authorization"})
        
    config_dir = automation_utils.get_data_dir()
    target_dt = parse_date_str(date) if date else get_now_ist()
    if not target_dt:
        target_dt = get_now_ist()
        
    cache = {}
    seen_indents = set()
    for d_offset in range(min(lookback_days + 1, 14)):
        dt = target_dt - timedelta(days=d_offset)
        d_str = dt.strftime("%Y%m%d")
        fpath = os.path.join(config_dir, f"backup_permits_{d_str}_000000.json")
        if not os.path.exists(fpath) and d_offset == 0:
            latest_fpath = os.path.join(config_dir, "backup_permits_latest.json")
            if os.path.exists(latest_fpath):
                fpath = latest_fpath
        if os.path.exists(fpath):
            try:
                with open(fpath, "r", encoding="utf-8") as f:
                    recs = json.load(f)
                file_indents = {}
                for r in recs:
                    if str(r.get("Status", "")).upper() == "COMPLETED" and r.get("Product Name") and not r.get("extraction_error"):
                        ind = (r.get("Indent Number") or "").strip()
                        pmt = (r.get("Permit Number") or "").strip()
                        key = ind or pmt
                        if key:
                            file_indents.setdefault(key, []).append(r)

                for key, items in file_indents.items():
                    ind_k = (items[0].get("Indent Number") or "").strip()
                    pmt_k = (items[0].get("Permit Number") or "").strip()
                    if (ind_k and ind_k in seen_indents) or (pmt_k and pmt_k in seen_indents):
                        continue
                    if ind_k:
                        cache[ind_k] = items
                        seen_indents.add(ind_k)
                    if pmt_k:
                        cache[pmt_k] = items
                        seen_indents.add(pmt_k)
            except Exception: pass
            
    return JSONResponse(content={"status": "success", "cached_indents": cache})

# -------------------------------------------------------------
# Persistent Scraper Job Manager
# -------------------------------------------------------------
from collections import deque
import time

class ScraperJobManager:
    def __init__(self):
        self.status = "idle"  # "idle", "running", "success", "failed"
        self.mode = "local"   # "cloud" or "local"
        self.job_id = None
        self.start_time = None
        self.end_time = None
        self.target_date = ""
        self.bond_type = "BOTH"
        self.lookback_days = 7
        self.stage = "Ready"
        self.progress_pct = 0
        self.progress_curr = 0
        self.progress_total = 0
        self.logs = deque(maxlen=600)
        self.process = None
        self.error_msg = None
        self._lock = asyncio.Lock()

    def add_log(self, text: str):
        if not text:
            return
        lines = text.splitlines(keepends=True)
        for line in lines:
            self.logs.append(line)
            # Parse progress & stages
            if "Scraping Pending Permits" in line:
                self.stage = "Stage 1/4: Scraping Pending Permits"
            elif "IMFL" in line and "Pass Issued" in line:
                self.stage = "Stage 2/4: Scraping IMFL Dispatches"
            elif "CS" in line and "Pass Issued" in line:
                self.stage = "Stage 3/4: Scraping CS Dispatches"
            elif "Form-34" in line:
                self.stage = "Stage 4/4: Extracting Form-34 Data"
            
            import re
            m = re.search(r'\[(\d+)/(\d+)\]', line)
            if m:
                curr = int(m.group(1))
                total = int(m.group(2))
                self.progress_curr = curr
                self.progress_total = total
                if total > 0:
                    self.progress_pct = min(100, int((curr / total) * 100))

    def get_state(self):
        elapsed = 0
        if self.start_time:
            if self.end_time:
                elapsed = int(self.end_time - self.start_time)
            else:
                elapsed = int(time.time() - self.start_time)
        return {
            "status": self.status,
            "success": (True if self.status == "success" else (False if self.status == "failed" else None)),
            "is_running": (self.status == "running"),
            "mode": self.mode,
            "job_id": self.job_id,
            "start_time": self.start_time,
            "end_time": self.end_time,
            "elapsed_seconds": elapsed,
            "target_date": self.target_date,
            "date": self.target_date,
            "bond_type": self.bond_type,
            "lookback_days": self.lookback_days,
            "stage": self.stage,
            "progress": self.progress_pct,
            "progress_percent": self.progress_pct,
            "progress_current": self.progress_curr,
            "progress_total": self.progress_total,
            "logs": "".join(self.logs),
            "error": self.error_msg
        }

    async def start_job(self, target_date="", bond_type="BOTH", lookback_days=7, mode="local"):
        async with self._lock:
            if self.status == "running":
                return False, "A scraper job is already running."
            
            self.status = "running"
            self.mode = mode
            self.job_id = f"job_{int(time.time())}"
            self.start_time = time.time()
            self.end_time = None
            self.target_date = target_date or "Today"
            self.bond_type = bond_type
            self.lookback_days = lookback_days
            self.stage = "Initializing..."
            self.progress_pct = 5
            self.progress_curr = 0
            self.progress_total = 0
            self.logs.clear()
            self.error_msg = None

            self.add_log(f"🚀 [{mode.upper()} SCRAPER] Job {self.job_id} initiated\n")
            self.add_log(f"📅 Target Date: {self.target_date} | Bond: {bond_type} | Lookback: {lookback_days}d\n")
            self.add_log("═" * 60 + "\n")
            return True, self.job_id

    def mark_completed(self, success=True, error=None):
        self.status = "success" if success else "failed"
        self.end_time = time.time()
        self.stage = "✅ Completed!" if success else "❌ Failed"
        self.progress_pct = 100 if success else self.progress_pct
        if error:
            self.error_msg = error
            self.add_log(f"\n❌ Error: {error}\n")
        else:
            self.add_log("\n🎉 SUCCESS: Permit scraping and reconciliation completed successfully!\n")

JOB_MANAGER = ScraperJobManager()

async def run_local_scraper_task(target_date_val, bond_type, headless, lookback_days):
    """Runs local scraper process asynchronously detached from WebSocket connections."""
    try:
        args_list = []
        if target_date_val:
            args_list.extend(["--date", target_date_val])
        if bond_type:
            args_list.extend(["--bond", bond_type])
        if not headless:
            args_list.append("--no-headless")
        if lookback_days is not None:
            args_list.extend(["--lookback-days", str(lookback_days)])
            
        script_path = os.path.join(PROJECT_ROOT, "scripts", "main_permits.py")
        if not os.path.exists(script_path):
            JOB_MANAGER.mark_completed(success=False, error=f"Script not found at {script_path}")
            return
            
        python_exe = sys.executable
        cmd = [python_exe, "-u", script_path] + args_list
        
        JOB_MANAGER.add_log(f"🛠️ Starting Permit Scraper: {' '.join(cmd)}\n")
        
        env = os.environ.copy()
        env["PYTHONUNBUFFERED"] = "1"
        
        process = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            cwd=PROJECT_ROOT,
            env=env
        )
        JOB_MANAGER.process = process
        
        while True:
            line = await process.stdout.readline()
            if not line:
                break
            decoded_line = line.decode("utf-8", errors="ignore")
            JOB_MANAGER.add_log(decoded_line)
            await asyncio.sleep(0.001)
            
        returncode = await process.wait()
        JOB_MANAGER.process = None
        
        if returncode == 0:
            JOB_MANAGER.mark_completed(success=True)
        else:
            JOB_MANAGER.mark_completed(success=False, error=f"Process exited with code {returncode}")
            
    except Exception as e:
        JOB_MANAGER.mark_completed(success=False, error=str(e))

@app.get("/api/scraper/status")
async def get_scraper_status(request: Request):
    """
    Returns the persistent state and latest logs of the scraper job.
    Requires authenticated executive session.
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})
    return JSONResponse(content=JOB_MANAGER.get_state())

@app.post("/api/scraper/start")
async def start_scraper_endpoint(request: Request):
    """
    Starts a scraper run (cloud GitHub dispatch or local background process).
    Requires authenticated executive session.
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})
    try:
        body = await request.json()
        date_val = str(body.get("date") or body.get("target_date") or "").strip()
        bond_val = str(body.get("bond") or body.get("bond_type") or "BOTH").strip()
        lookback_val = int(body.get("lookback_days", 7))
        headless_val = bool(body.get("headless", True))
        
        gh_token = os.environ.get("GITHUB_TOKEN")
        gh_repo = os.environ.get("GITHUB_REPO")
        
        # If GitHub cloud dispatch is available:
        if gh_token and gh_repo:
            ok, job_or_err = await JOB_MANAGER.start_job(date_val, bond_val, lookback_val, mode="cloud")
            if not ok:
                return JSONResponse(status_code=400, content={"error": job_or_err})
                
            import requests
            dispatch_url = f"https://api.github.com/repos/{gh_repo}/dispatches"
            headers = {
                "Authorization": f"Bearer {gh_token}",
                "Accept": "application/vnd.github+json"
            }
            payload = {
                "event_type": "run-scraper",
                "client_payload": {
                    "date": date_val,
                    "target_date": date_val,
                    "bond": bond_val,
                    "bond_type": bond_val,
                    "lookback_days": lookback_val,
                    "notify_fly": True
                }
            }
            res = requests.post(dispatch_url, headers=headers, json=payload, timeout=10)
            if res.status_code in [204, 200]:
                JOB_MANAGER.add_log("🚀 GitHub Actions Cloud Scraper triggered successfully!\nWaiting for background execution and webhook sync...\n")
                return JSONResponse(content={"status": "running", "started": True, "mode": "cloud", "message": "Dispatched to GitHub Actions in cloud."})
            else:
                JOB_MANAGER.mark_completed(success=False, error=f"GitHub API Error: {res.text}")
                return JSONResponse(status_code=res.status_code, content={"error": res.text})
                
        # Local / Server background task
        ok, job_or_err = await JOB_MANAGER.start_job(date_val, bond_val, lookback_val, mode="local")
        if not ok:
            return JSONResponse(status_code=400, content={"error": job_or_err})
            
        asyncio.create_task(run_local_scraper_task(date_val, bond_val, headless_val, lookback_val))
        return JSONResponse(content={"status": "running", "started": True, "mode": "local", "message": "Started local background scraper task."})
        
    except Exception as e:
        return JSONResponse(status_code=500, content={"error": str(e)})

@app.post("/api/scraper/cancel")
async def cancel_scraper(request: Request):
    """
    Cancels any running scraper process.
    Requires authenticated executive session.
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})
    if JOB_MANAGER.process:
        try:
            JOB_MANAGER.process.terminate()
            await asyncio.sleep(0.5)
            if JOB_MANAGER.process:
                JOB_MANAGER.process.kill()
        except: pass
    JOB_MANAGER.mark_completed(success=False, error="Job was cancelled by user.")
    return JSONResponse(content={"status": "cancelled", "message": "Scraper job cancelled."})

@app.get("/api/cron/trigger")
@app.post("/api/cron/trigger")
async def cron_trigger(request: Request, key: str = None):
    """
    Precision cron endpoint for cron-job.org.
    Validates secret key and triggers the scraper pipeline to run.
    Uses IST to determine today's target date.
    """
    secret = (key or request.query_params.get("key") or request.headers.get("x-cron-secret") or "").strip()
    
    valid_keys = set()
    cron_env = os.environ.get("CRON_SECRET", "").strip()
    webhook_env = os.environ.get("WEBHOOK_SECRET", "").strip()
    if cron_env: valid_keys.add(cron_env)
    if webhook_env: valid_keys.add(webhook_env)
    
    cron_secret_file = os.path.join(automation_utils.get_data_dir(), ".cron_secret")
    if os.path.exists(cron_secret_file):
        try:
            with open(cron_secret_file, "r") as cf:
                k = cf.read().strip()
                if k: valid_keys.add(k)
        except Exception: pass
        
    valid_keys = {k for k in valid_keys if k}
    if not valid_keys:
        return JSONResponse(status_code=503, content={"error": "Cron secret not configured"})
    
    if secret not in valid_keys:
        return JSONResponse(status_code=401, content={"error": "Invalid or missing cron key"})

    gh_token = os.environ.get("GITHUB_TOKEN")
    gh_repo = os.environ.get("GITHUB_REPO") or "Grcyberdev/permtrack"

    today_ist = get_now_ist().strftime("%d-%m-%Y")

    if gh_token:
        import requests
        dispatch_url = f"https://api.github.com/repos/{gh_repo}/dispatches"
        headers = {
            "Authorization": f"Bearer {gh_token}",
            "Accept": "application/vnd.github+json"
        }
        payload = {
            "event_type": "run-scraper",
            "client_payload": {
                "date": today_ist,
                "target_date": today_ist,
                "bond": "BOTH",
                "bond_type": "BOTH",
                "lookback_days": 7
            }
        }
        res = requests.post(dispatch_url, headers=headers, json=payload, timeout=10)
        if res.status_code in [204, 200]:
            return JSONResponse(content={"status": "success", "message": f"Dispatched cloud scraper to GitHub Actions for date {today_ist}", "target": gh_repo})
        else:
            return JSONResponse(status_code=res.status_code, content={"error": res.text})
    else:
        # Local background runner fallback
        ok, job_or_err = await JOB_MANAGER.start_job(today_ist, "BOTH", 7, mode="local")
        if ok:
            asyncio.create_task(run_local_scraper_task(today_ist, "BOTH", True, 7))
            return JSONResponse(content={"status": "success", "message": f"Started local background scraper task for date {today_ist}"})
        return JSONResponse(status_code=400, content={"error": job_or_err})

@app.websocket("/ws/run")
async def websocket_run(websocket: WebSocket):
    user = auth.get_current_user(websocket)
    if not user:
        await websocket.close(code=1008)
        return

    await websocket.accept()
    print("🔌 Client connected to logs WebSocket.")
    
    # Stream current logs to newly connected client
    await websocket.send_text(JOB_MANAGER.get_state()["logs"])
    
    last_log_len = len(JOB_MANAGER.logs)
    try:
        while True:
            curr_len = len(JOB_MANAGER.logs)
            if curr_len > last_log_len:
                # Send delta lines
                all_logs = list(JOB_MANAGER.logs)
                delta = all_logs[last_log_len:curr_len]
                await websocket.send_text("".join(delta))
                last_log_len = curr_len
            await asyncio.sleep(0.5)
    except WebSocketDisconnect:
        print("🔌 Client disconnected from WebSocket.")

@app.post("/api/admin/sync-seed-data")
@app.get("/api/admin/sync-seed-data")
async def admin_sync_seed_data(request: Request):
    """
    Manually triggers bundled data sync into active runtime DATA_DIR.
    """
    user = auth.get_current_user(request)
    secret = request.query_params.get("secret") or request.headers.get("x-cron-secret")
    expected_secret = (os.environ.get("WEBHOOK_SECRET") or os.environ.get("CRON_SECRET") or "").strip()
    if not expected_secret:
        cron_secret_file = os.path.join(automation_utils.get_data_dir(), ".cron_secret")
        if os.path.exists(cron_secret_file):
            try:
                with open(cron_secret_file, "r") as cf:
                    k = cf.read().strip()
                    if k: expected_secret = k
            except Exception: pass
    if not user and not expected_secret:
        return JSONResponse(status_code=503, content={"error": "Admin sync secret not configured"})
    if not user and secret != expected_secret:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})
    force = request.query_params.get("force", "").lower() in ["true", "1", "yes"]
    res = sync_bundled_data(force=force)
    return JSONResponse(content=res)

# ==============================================================================
# WORKSPACE 6: TRUCK ENDORSEMENTS & GOOGLE SHEETS LIVE INTEGRATION
# ==============================================================================

@app.get("/api/trucks")
async def get_truck_endorsements_endpoint(request: Request):
    """
    Returns live truck endorsements and KPI metrics from "Liqour Stock Data" Google Sheet.
    Includes IMFL, Beer, and Country Spirit endorsements.
    Cached for 60 seconds unless force=true.
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})

    force = request.query_params.get("force", "").lower() in ["true", "1", "yes"]
    try:
        data = await run_in_threadpool(_get_sheets_sync().fetch_truck_endorsements, force=force)
        return JSONResponse(content=data)
    except Exception as e:
        return JSONResponse(status_code=500, content={"error": f"Failed to fetch truck endorsements: {str(e)}"})

@app.post("/api/trucks/update-status")
async def update_truck_status_endpoint(request: Request):
    """
    1-Tap Mobile/Desktop Status Update for Truck Endorsements:
    Updates status in 'Liqour Stock Data', auto-stamps dates in IST, clears static fill, and re-sorts.
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})

    try:
        payload = await request.json()
        sheet_name = payload.get("sheet_name", "Truck Endorsements")
        truck_number = payload.get("truck_number")
        endorsement_date = payload.get("endorsement_date")
        new_status = payload.get("new_status")
        date_arrived = payload.get("date_arrived")
        date_completed = payload.get("date_completed")
        incident_note = payload.get("incident_note")
        row_index = payload.get("row_index")
        supplier = payload.get("supplier")
        permit_number = payload.get("permit_number")
        pass_number = payload.get("pass_number")
        truck_id = payload.get("id") or payload.get("truck_id")
        sync_now = bool(payload.get("sync_now", False))
        user_name = user.get("name") or user.get("username") or "Operator"

        if not truck_number or not new_status:
            return JSONResponse(status_code=400, content={"error": "truck_number and new_status are required"})

        ss = _get_sheets_sync()
        if sync_now:
            res = await run_in_threadpool(
                ss.update_truck_status,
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
        else:
            res = await run_in_threadpool(
                ss.update_truck_status_fast,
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
                user_name=user_name,
                truck_id=truck_id
            )
        return JSONResponse(content={"status": "success", "data": res})
    except ValueError as ve:
        return JSONResponse(status_code=404, content={"error": str(ve)})
    except Exception as e:
        return JSONResponse(status_code=500, content={"error": f"Failed to update truck status: {str(e)}"})

@app.get("/api/trucks/sync-status")
async def get_trucks_sync_status_endpoint(request: Request):
    """Lightweight (~1ms) background Google Sheets write-queue status check."""
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})
    return JSONResponse(content={"status": "success", "sync_status": _get_sheets_sync().get_sync_status()})

@app.post("/api/trucks/create")
async def create_truck_endorsement_endpoint(request: Request):
    """Creates a new truck endorsement directly in Google Sheets and refreshes local cache."""
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})

    try:
        payload = await request.json()
        sheet_name = payload.get("sheet_name", "Truck Endorsements")
        truck_number = (payload.get("truck_number") or "").strip()
        supplier = (payload.get("supplier") or "").strip()
        if not truck_number or not supplier:
            return JSONResponse(status_code=400, content={"error": "truck_number and supplier are required"})

        user_name = user.get("name") or user.get("username") or "Operator"
        res = await run_in_threadpool(
            _get_sheets_sync().create_truck_endorsement,
            sheet_name=sheet_name,
            endorsement_date=payload.get("endorsement_date") or "",
            supplier=supplier,
            truck_number=truck_number,
            liquor_types=payload.get("liquor_types") or "",
            total_quantity=payload.get("total_quantity") or 0,
            status=payload.get("status") or "Not Arrived",
            date_arrived=payload.get("date_arrived") or "",
            date_completed=payload.get("date_completed") or "",
            bifurcation=payload.get("bifurcation") or "",
            permit_number=payload.get("permit_number") or "",
            pass_number=payload.get("pass_number") or "",
            notes=payload.get("notes") or payload.get("incident_note") or "",
            bay=payload.get("bay") or "",
            driver_phone=payload.get("driver_phone") or "",
            user_name=user_name
        )
        return JSONResponse(content={"status": "success", "created_id": res["created_id"], "data": res["data"]})
    except ValueError as ve:
        return JSONResponse(status_code=400, content={"error": str(ve)})
    except Exception as e:
        return JSONResponse(status_code=500, content={"error": f"Failed to create truck endorsement: {str(e)}"})

@app.post("/api/trucks/edit")
async def edit_truck_endorsement_endpoint(request: Request):
    """Edits any fields of an existing truck endorsement (including moving between IMFL and CS sheets)."""
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})

    try:
        payload = await request.json()
        sheet_name = payload.get("sheet_name", "Truck Endorsements")
        orig_truck_number = payload.get("orig_truck_number") or payload.get("truck_number")
        orig_endorsement_date = payload.get("orig_endorsement_date") or payload.get("endorsement_date")
        orig_supplier = payload.get("orig_supplier")
        row_index = payload.get("row_index")
        orig_truck_id = payload.get("orig_truck_id") or payload.get("id")
        updates = payload.get("updates")
        if updates is None:
            # Support flat payloads too
            updates = {
                k: payload[k] for k in (
                    "sheet_name", "endorsement_date", "supplier", "truck_number",
                    "liquor_types", "total_quantity", "status", "date_arrived",
                    "date_completed", "bifurcation", "permit_number", "pass_number",
                    "notes", "yard_notes", "bay", "driver_phone", "is_incident", "incident_note"
                ) if k in payload
            }
            if "new_sheet_name" in payload:
                updates["sheet_name"] = payload["new_sheet_name"]

        if not orig_truck_number:
            return JSONResponse(status_code=400, content={"error": "orig_truck_number is required"})

        user_name = user.get("name") or user.get("username") or "Operator"
        res = await run_in_threadpool(
            _get_sheets_sync().edit_truck_endorsement,
            sheet_name=sheet_name,
            orig_truck_number=orig_truck_number,
            orig_endorsement_date=orig_endorsement_date or "",
            updates=updates,
            orig_supplier=orig_supplier,
            row_index=row_index,
            orig_truck_id=orig_truck_id,
            user_name=user_name
        )
        return JSONResponse(content={"status": "success", "truck_id": res["truck_id"], "data": res["data"]})
    except ValueError as ve:
        return JSONResponse(status_code=404, content={"error": str(ve)})
    except Exception as e:
        return JSONResponse(status_code=500, content={"error": f"Failed to edit truck endorsement: {str(e)}"})

@app.post("/api/trucks/delete")
async def delete_truck_endorsement_endpoint(request: Request):
    """Deletes a verified truck endorsement row from Google Sheets and updates cache."""
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})

    try:
        payload = await request.json()
        sheet_name = payload.get("sheet_name", "Truck Endorsements")
        truck_number = payload.get("truck_number")
        endorsement_date = payload.get("endorsement_date")
        supplier = payload.get("supplier")
        row_index = payload.get("row_index")
        truck_id = payload.get("id") or payload.get("truck_id")

        if not truck_number or not endorsement_date:
            return JSONResponse(status_code=400, content={"error": "truck_number and endorsement_date are required"})

        res = await run_in_threadpool(
            _get_sheets_sync().delete_truck_endorsement,
            sheet_name=sheet_name,
            truck_number=truck_number,
            endorsement_date=endorsement_date,
            supplier=supplier,
            row_index=row_index,
            truck_id=truck_id
        )
        return JSONResponse(content={"status": "success", "deleted_id": res["deleted_id"], "data": res["data"]})
    except ValueError as ve:
        return JSONResponse(status_code=404, content={"error": str(ve)})
    except Exception as e:
        return JSONResponse(status_code=500, content={"error": f"Failed to delete truck endorsement: {str(e)}"})

@app.post("/api/trucks/batch-status")
async def batch_update_truck_status_endpoint(request: Request):
    """Updates multiple trucks in one batched Google Sheets update_cells + single sort per sheet."""
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})

    try:
        payload = await request.json()
        items = payload.get("items") or []
        new_status = payload.get("new_status")
        bay = payload.get("bay")
        if not items or (not new_status and bay is None):
            return JSONResponse(status_code=400, content={"error": "items and either new_status or bay are required"})

        user_name = user.get("name") or user.get("username") or "Operator"
        res = await run_in_threadpool(
            _get_sheets_sync().batch_update_truck_status,
            items=items,
            new_status=new_status,
            bay=bay,
            user_name=user_name
        )
        return JSONResponse(content={
            "status": "success",
            "updated_count": res["updated_count"],
            "failed_items": res["failed_items"],
            "data": res["data"]
        })
    except ValueError as ve:
        return JSONResponse(status_code=400, content={"error": str(ve)})
    except Exception as e:
        return JSONResponse(status_code=500, content={"error": f"Batch truck update failed: {str(e)}"})

@app.post("/api/trucks/ops-meta")
async def save_truck_ops_meta_endpoint(request: Request):
    """Instant local persistence (<20ms) for bay, driver phone, shortage/breakage, and non-destructive notes/incidents."""
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})

    try:
        payload = await request.json()
        truck_id = payload.get("truck_id") or payload.get("id")
        if not truck_id:
            return JSONResponse(status_code=400, content={"error": "truck_id is required"})

        user_name = user.get("name") or user.get("username") or "Operator"
        kwargs = {
            "truck_id": truck_id,
            "sync_note_to_sheet": bool(payload.get("sync_note_to_sheet", False)),
            "sheet_name": payload.get("sheet_name"),
            "truck_number": payload.get("truck_number"),
            "endorsement_date": payload.get("endorsement_date"),
            "supplier": payload.get("supplier"),
            "row_index": payload.get("row_index"),
            "user_name": user_name
        }
        for key in ("bay", "driver_phone", "received_cases", "breakage_cases", "yard_notes", "is_incident", "incident_note"):
            if key in payload:
                kwargs[key] = payload[key]

        res = await run_in_threadpool(_get_sheets_sync().save_truck_ops_meta, **kwargs)
        return JSONResponse(content=res)
    except ValueError as ve:
        return JSONResponse(status_code=400, content={"error": str(ve)})
    except Exception as e:
        return JSONResponse(status_code=500, content={"error": f"Failed to save yard ops metadata: {str(e)}"})

@app.post("/api/webhook/upload-trucks")
async def webhook_upload_trucks(request: Request):
    """
    Webhook endpoint for Autoliq GitHub Actions runners to push fresh truck endorsements or trigger cache invalidation.
    """
    try:
        payload = await request.json()
        secret = payload.get("secret")
        expected_secret = (os.environ.get("WEBHOOK_SECRET") or os.environ.get("CRON_SECRET") or "").strip()
        if not expected_secret:
            cron_secret_file = os.path.join(automation_utils.get_data_dir(), ".cron_secret")
            if os.path.exists(cron_secret_file):
                try:
                    with open(cron_secret_file, "r") as cf:
                        k = cf.read().strip()
                        if k: expected_secret = k
                except Exception: pass
        if not expected_secret:
            return JSONResponse(status_code=503, content={"error": "Webhook secret not configured"})
        if secret != expected_secret:
            return JSONResponse(status_code=403, content={"error": "Invalid webhook secret authorization"})

        res = await run_in_threadpool(_get_sheets_sync().fetch_truck_endorsements, force=True)
        return JSONResponse(content={
            "status": "success",
            "message": "Truck endorsements cache refreshed",
            "total_trucks": res.get("kpis", {}).get("total_trucks", 0)
        })
    except Exception as e:
        return JSONResponse(status_code=500, content={"error": f"Webhook processing error: {str(e)}"})

# =============================================================================
# AUTHORITATIVE SKU COST CATALOG API (printindent Basic Bond Billing + MRP)
# =============================================================================

@app.get("/api/cost-catalog")
async def get_cost_catalog_api(request: Request, refresh: int = 0):
    """
    Returns the complete SKU Cost Catalog (Basic bond billing price, Ad Valorem Levy,
    VAT, TPF, Retail MRP per bottle & per case, price history) enriched with 30-day
    dispatched volume and active unpriced SKU coverage diagnostics.
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})

    config_dir = automation_utils.get_data_dir()
    if refresh:
        try:
            ds_res = await run_in_threadpool(datastore_sync.sync_from_github_datastore, config_dir, True)
            if ds_res.get("updated_files"):
                _COST_CATALOG_CACHE["mtime"] = -1.0
                _FILE_RECORDS_CACHE.clear()
                _MOVEMENT_RESPONSE_CACHE.clear()
        except Exception as e_ds_cc:
            print(f"⚠️ Cost catalog datastore refresh warning: {e_ds_cc}")
    else:
        _trigger_async_datastore_sync(config_dir)

    catalog = get_cached_cost_catalog(config_dir)
    brand_alias_map = _load_brand_aliases(config_dir)
    sku_rates = get_cached_sku_rates(config_dir)

    # Compute 30-day active SKU volume & coverage from cached backup files (read-only)
    backup_files = sorted(
        [f for f in glob.glob(os.path.join(config_dir, "backup_permits_*.json")) if "latest.json" not in f],
        reverse=True
    )[:30]

    active_30d: Dict[str, Dict[str, Any]] = {}
    for fp in backup_files:
        recs = get_cached_backup_records(fp)
        for r in recs:
            if str(r.get("Status", "")).upper() != "COMPLETED":
                continue
            pname = str(r.get("Product Name") or "").strip()
            if not pname or pname.upper() in ("EXTRACTION_FAILED", "UNKNOWN", "VERIFIED DISPATCH BALANCE"):
                continue
            size_ml = normalize_size(r.get("Size") or r.get("Pack Size") or "")
            pack_sz = normalize_pack_size(r.get("Pack Size"), r.get("Size"))
            bpc = automation_utils.get_bottles_per_case(r.get("Size"), pack_size=pack_sz) or 12
            try:
                cs = float(r.get("Cases") or 0)
                btls = int(r.get("Bottles") or 0)
            except (ValueError, TypeError):
                continue
            tot_btls = cs * bpc + btls
            if tot_btls <= 0:
                continue

            cat = get_product_category(r)
            ck, fam_disp = resolve_canonical_brand(pname, brand_alias_map)
            disp_name = fam_disp or clean_brand_display_name(pname)
            sku_k = cost_cat.make_sku_cost_key(pname, size_ml)
            if not sku_k:
                continue

            matched_entry = cost_cat.lookup_sku_cost(
                catalog, pname, size_val=size_ml, brand_code=r.get("Brand Code"), brand_aliases=brand_alias_map
            )
            agg_key = matched_entry["sku_key"] if matched_entry else sku_k

            cur = active_30d.get(agg_key)
            if cur is None:
                cur = {
                    "sku_key": agg_key,
                    "product_name": disp_name,
                    "raw_name": pname,
                    "category": cat,
                    "size_ml": size_ml,
                    "pack_size": pack_sz or (f"{size_ml}/{bpc}" if size_ml else ""),
                    "bpc": bpc,
                    "cases_30d": 0.0,
                    "bottles_30d": 0.0,
                    "sample_indent": str(r.get("Indent Number") or ""),
                    "has_cost": bool(matched_entry),
                }
                active_30d[agg_key] = cur
            cur["cases_30d"] += (tot_btls / bpc) if bpc > 0 else cs
            cur["bottles_30d"] += tot_btls
            if not cur["sample_indent"] and r.get("Indent Number"):
                cur["sample_indent"] = str(r.get("Indent Number"))

    skus_map = catalog.get("skus") or {}
    items = []
    imfl_cnt = beer_cnt = cs_cnt = price_changes_cnt = 0
    basic_vals = []
    mrp_vals = []
    tax_shares = []

    for sk, entry in skus_map.items():
        if not isinstance(entry, dict):
            continue
        cat_v = str(entry.get("category") or "IMFL").upper()
        if cat_v == "BEER":
            beer_cnt += 1
        elif cat_v == "CS":
            cs_cnt += 1
        else:
            imfl_cnt += 1

        ph = entry.get("price_history") or []
        if len(ph) > 1:
            price_changes_cnt += 1

        b_btl = float(entry.get("basic_per_bottle") or 0.0)
        m_btl = float(entry.get("mrp_per_bottle") or 0.0)
        t_btl = float(entry.get("total_tax_per_bottle") or 0.0)
        if b_btl > 0:
            basic_vals.append(b_btl)
        if m_btl > 0:
            mrp_vals.append(m_btl)
            if t_btl > 0:
                tax_shares.append((t_btl / m_btl) * 100.0)

        vol = active_30d.get(sk) or {}
        vol_cs = round(float(vol.get("cases_30d") or 0.0), 2)
        vol_btls = int(round(float(vol.get("bottles_30d") or 0.0)))
        billing_30d = round(b_btl * vol_btls, 2)
        mrp_30d = round(m_btl * vol_btls, 2)

        row = dict(entry)
        row["volume_30d_cases"] = vol_cs
        row["volume_30d_bottles"] = vol_btls
        row["billing_30d_basic"] = billing_30d
        row["mrp_30d_total"] = mrp_30d
        row["has_price_change"] = len(ph) > 1
        items.append(row)

    items.sort(key=lambda x: (-x.get("volume_30d_cases", 0.0), str(x.get("product_name") or "").lower()))

    unpriced_active = []
    priced_active_cnt = 0
    for ak, av in active_30d.items():
        if av["has_cost"]:
            priced_active_cnt += 1
        else:
            legacy_rate = sku_rates.get(f"{normalize_brand_key(av['raw_name'])}_{av['size_ml']}") or sku_rates.get(normalize_brand_key(av["raw_name"]), 0.0)
            unpriced_active.append({
                "sku_key": av["sku_key"],
                "product_name": av["product_name"],
                "raw_name": av["raw_name"],
                "category": av["category"],
                "size_ml": av["size_ml"],
                "pack_size": av["pack_size"],
                "bpc": av["bpc"],
                "volume_30d_cases": round(av["cases_30d"], 2),
                "volume_30d_bottles": int(round(av["bottles_30d"])),
                "sample_indent": av["sample_indent"],
                "legacy_modal_case_rate": round(float(legacy_rate or 0.0), 2),
            })
    unpriced_active.sort(key=lambda x: -x["volume_30d_cases"])

    total_active = len(active_30d)
    coverage_pct = round((priced_active_cnt / total_active) * 100.0, 1) if total_active > 0 else (100.0 if items else 0.0)

    return JSONResponse(content={
        "status": "success",
        "summary": {
            "total_skus": len(items),
            "imfl_count": imfl_cnt,
            "beer_count": beer_cnt,
            "cs_count": cs_cnt,
            "avg_basic_per_bottle": round(sum(basic_vals) / len(basic_vals), 2) if basic_vals else 0.0,
            "avg_mrp_per_bottle": round(sum(mrp_vals) / len(mrp_vals), 2) if mrp_vals else 0.0,
            "avg_tax_share_pct": round(sum(tax_shares) / len(tax_shares), 1) if tax_shares else 0.0,
            "price_changes_count": price_changes_cnt,
            "active_skus_30d": total_active,
            "priced_active_skus_30d": priced_active_cnt,
            "unpriced_active_count": len(unpriced_active),
            "coverage_pct": coverage_pct,
            "last_updated": catalog.get("updated_at") or "",
        },
        "items": items,
        "unpriced_active_skus": unpriced_active[:150],
    })


@app.post("/api/cost-catalog/item")
async def upsert_cost_catalog_item_api(request: Request):
    """
    Adds or updates an SKU's authoritative Bond Billing (Basic), Excise Taxes, and Retail MRP.
    Supports entering either per-bottle Basic OR total Basic amount + bottle count (auto-divides!).
    """
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})

    try:
        body = await request.json()
        prod_name = str(body.get("product_name") or "").strip()
        if not prod_name:
            return JSONResponse(status_code=400, content={"error": "product_name is required"})

        size_ml = normalize_size(body.get("size_ml") or body.get("pack_size") or "")
        category = str(body.get("category") or "").strip().upper()
        bpc = int(body.get("bpc") or automation_utils.get_bottles_per_case(size_ml, pack_size=body.get("pack_size")) or 12)
        if bpc <= 0:
            bpc = 12
        pack_size = str(body.get("pack_size") or (f"{size_ml}/{bpc}" if size_ml else "")).strip()

        # Optional convenience: if user supplies total Basic + bottles count (just like printindent), auto-divide!
        divisor_btls = float(body.get("bottles_count") or 0)
        if divisor_btls > 0 and body.get("basic_total") is not None and body.get("basic_per_bottle") is None:
            basic_btl = round(float(body.get("basic_total") or 0) / divisor_btls, 2)
        else:
            basic_btl = round(float(body.get("basic_per_bottle") or 0), 2)

        if divisor_btls > 0 and body.get("ad_valorem_total") is not None and body.get("ad_valorem_per_bottle") is None:
            av_btl = round(float(body.get("ad_valorem_total") or 0) / divisor_btls, 2)
        else:
            av_btl = round(float(body.get("ad_valorem_per_bottle") or 0), 2)

        if divisor_btls > 0 and body.get("vat_total") is not None and body.get("vat_per_bottle") is None:
            vat_btl = round(float(body.get("vat_total") or 0) / divisor_btls, 2)
        else:
            vat_btl = round(float(body.get("vat_per_bottle") or 0), 2)

        if divisor_btls > 0 and body.get("tpf_total") is not None and body.get("tpf_per_bottle") is None:
            tpf_btl = round(float(body.get("tpf_total") or 0) / divisor_btls, 2)
        else:
            tpf_btl = round(float(body.get("tpf_per_bottle") or 0), 2)

        mrp_btl = round(float(body.get("mrp_per_bottle") or 0), 2)
        if basic_btl <= 0 and mrp_btl <= 0:
            return JSONResponse(status_code=400, content={"error": "Provide Basic per bottle (or Basic total + bottles) or MRP per bottle"})

        config_dir = automation_utils.get_data_dir()
        bundled_dir = os.path.join(PROJECT_ROOT, "config")
        catalog = cost_cat.load_cost_catalog(config_dir, fallback_dir=bundled_dir)
        brand_alias_map = _load_brand_aliases(config_dir)

        line = {
            "brand_code": str(body.get("brand_code") or "").strip(),
            "Product Name": prod_name,
            "Category": category,
            "Excise Category": str(body.get("excise_category") or "").strip(),
            "Product Type": str(body.get("product_type") or "").strip(),
            "Size": size_ml,
            "Pack Size": pack_size,
            "bpc": bpc,
            "Basic Per Bottle": basic_btl,
            "Ad Valorem Per Bottle": av_btl,
            "VAT Per Bottle": vat_btl,
            "TPF Per Bottle": tpf_btl,
            "Unit MRP": mrp_btl,
        }
        cost_cat.upsert_print_indent_lines(
            catalog,
            [line],
            indent_number=str(body.get("indent_number") or "MANUAL"),
            indent_date=get_now_ist().strftime("%Y-%m-%d"),
            source="manual",
            brand_aliases=brand_alias_map,
        )
        cost_cat.save_cost_catalog(config_dir, catalog)
        _COST_CATALOG_CACHE["mtime"] = -1.0
        _MOVEMENT_RESPONSE_CACHE.clear()

        sku_key = cost_cat.make_sku_cost_key(prod_name, size_ml)
        return JSONResponse(content={
            "status": "success",
            "sku_key": sku_key,
            "item": catalog["skus"].get(sku_key),
            "total_skus": len(catalog["skus"]),
        })
    except Exception as e:
        return JSONResponse(status_code=500, content={"error": f"Failed to save SKU cost: {str(e)}"})


@app.post("/api/cost-catalog/upload")
async def upload_cost_catalog_webhook(request: Request):
    """Webhook endpoint for scraper/daemon to merge newly harvested printindent SKU costs into Fly.io."""
    try:
        payload = await request.json()
        secret = (
            payload.get("secret")
            or request.headers.get("X-Cron-Secret")
            or (request.headers.get("Authorization") or "").replace("Bearer ", "").strip()
        )
        expected_secret = (os.environ.get("WEBHOOK_SECRET") or os.environ.get("CRON_SECRET") or "").strip()
        if not expected_secret:
            cron_secret_file = os.path.join(automation_utils.get_data_dir(), ".cron_secret")
            if os.path.exists(cron_secret_file):
                try:
                    with open(cron_secret_file, "r") as cf:
                        expected_secret = cf.read().strip()
                except Exception:
                    pass
        if not expected_secret:
            return JSONResponse(status_code=503, content={"error": "Webhook secret not configured"})
        if secret != expected_secret:
            return JSONResponse(status_code=403, content={"error": "Invalid webhook secret authorization"})

        incoming = payload.get("catalog")
        if not isinstance(incoming, dict) or not isinstance(incoming.get("skus"), dict):
            return JSONResponse(status_code=400, content={"error": "Invalid catalog payload"})

        config_dir = automation_utils.get_data_dir()
        bundled_dir = os.path.join(PROJECT_ROOT, "config")
        base_cat = cost_cat.load_cost_catalog(config_dir, fallback_dir=bundled_dir)
        merged_cnt = cost_cat.merge_catalogs(base_cat, incoming, brand_aliases=_load_brand_aliases(config_dir))
        cost_cat.save_cost_catalog(config_dir, base_cat)
        _COST_CATALOG_CACHE["mtime"] = -1.0
        _MOVEMENT_RESPONSE_CACHE.clear()

        return JSONResponse(content={
            "status": "success",
            "merged_count": merged_cnt,
            "total_skus": len(base_cat.get("skus", {})),
        })
    except Exception as e:
        return JSONResponse(status_code=500, content={"error": f"Cost catalog upload failed: {str(e)}"})


@app.post("/api/cost-catalog/trigger-harvest")
async def trigger_cost_catalog_harvest(request: Request):
    """Triggers a GitHub Actions printindent cost harvest job (zero changes to past/current permit backups)."""
    user = auth.get_current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={"error": "Authentication required"})

    try:
        body = {}
        try:
            body = await request.json()
        except Exception:
            pass
        lookback_days = max(1, min(35, int(body.get("lookback_days", 14))))
        bond = str(body.get("bond") or "BOTH").upper()
        if bond not in ("IMFL", "CS", "BOTH"):
            bond = "BOTH"

        gh_token = (os.environ.get("GITHUB_TOKEN") or "").strip()
        gh_repo = (os.environ.get("GITHUB_REPO") or "Grcyberdev/permtrack").strip()
        if not gh_token:
            return JSONResponse(
                status_code=400,
                content={"error": "GitHub Actions dispatch token is not configured on this instance. Run `python scripts/main_permits.py --cost-catalog-only --lookback-days 14` locally or via GitHub Actions."}
            )

        import requests as _req
        dispatch_url = f"https://api.github.com/repos/{gh_repo}/dispatches"
        headers = {
            "Authorization": f"Bearer {gh_token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        }
        resp = await run_in_threadpool(
            _req.post,
            dispatch_url,
            json={
                "event_type": "run-scraper",
                "client_payload": {
                    "cost_catalog_only": "true",
                    "lookback_days": str(lookback_days),
                    "bond": bond,
                    "notify_fly": "true",
                },
            },
            headers=headers,
            timeout=15,
        )
        if resp.status_code in (200, 201, 204):
            return JSONResponse(content={
                "status": "dispatched",
                "message": f"Triggered cloud Cost Catalog harvest ({bond}, last {lookback_days}d). Zero permit backups will be modified.",
            })
        return JSONResponse(status_code=502, content={"error": f"GitHub dispatch failed (HTTP {resp.status_code}): {resp.text[:200]}"})
    except Exception as e:
        return JSONResponse(status_code=500, content={"error": f"Failed to trigger cost harvest: {str(e)}"})

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("app:app", host="0.0.0.0", port=8080, reload=True)
