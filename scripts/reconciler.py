import os
import re
import glob
import json
from functools import lru_cache
from datetime import datetime, timedelta
from typing import List, Dict, Any, Tuple, Optional, Set

_RE_TP_DATE = re.compile(r"^TP\d{4}(\d{2})(\d{2})(\d{2})")
_RE_DIGITS = re.compile(r"\d+")
_RE_NON_ALNUM = re.compile(r"[^A-Z0-9]")

@lru_cache(maxsize=4096)
def _parse_date_str_cached(date_str: str) -> Optional[datetime]:
    formats = ("%d-%b-%Y", "%d-%m-%Y", "%Y-%m-%d", "%Y%m%d", "%d/%m/%Y")
    for fmt in formats:
        try:
            return datetime.strptime(date_str, fmt)
        except ValueError:
            continue
    return None

def parse_date_str(date_str: Optional[str]) -> Optional[datetime]:
    """Parses various date string formats used in the system."""
    if not date_str:
        return None
    s = str(date_str).strip()
    if not s:
        return None
    return _parse_date_str_cached(s)

def get_record_effective_date_key(item: Dict[str, Any], default_date_key: Optional[str] = None) -> str:
    """
    Extracts the operational effective date (YYYYMMDD) for a permit record.
    Priority order:
    1. Challan Date (Form-34 physical stock dispatch date)
    2. Transit Pass embedded date (Assam Excise format: TP<wh_code 4 digits><DD><MM><YY><seq>)
    3. Record Date field
    4. default_date_key fallback
    """
    # 1. Challan Date (e.g. 16-Oct-2026, 16-10-2026, 2026-10-16)
    ch_raw = item.get("Challan Date")
    if ch_raw:
        dt = parse_date_str(ch_raw)
        if dt:
            return dt.strftime("%Y%m%d")

    # 2. Transit Pass embedded date (e.g. TP309716102600293 -> 16-10-2026 -> 20261016)
    tp_raw = item.get("Transit Pass")
    if tp_raw:
        m = _RE_TP_DATE.match(str(tp_raw).strip())
        if m:
            dd, mm, yy = m.groups()
            try:
                dt = datetime(2000 + int(yy), int(mm), int(dd))
                return dt.strftime("%Y%m%d")
            except ValueError:
                pass

    # 3. Record Date field
    rec_date = item.get("Date")
    if rec_date:
        dt = parse_date_str(rec_date)
        if dt:
            return dt.strftime("%Y%m%d")

    return default_date_key or ""

def parse_effective_date(item: Dict[str, Any], default_dt: Optional[datetime] = None) -> Optional[datetime]:
    """Returns a datetime object representing the effective date of a permit record."""
    dkey = get_record_effective_date_key(item)
    if dkey and len(dkey) == 8 and dkey.isdigit():
        try:
            return datetime(int(dkey[:4]), int(dkey[4:6]), int(dkey[6:8]))
        except ValueError:
            pass
    return default_dt

def normalize_key(val: Any) -> str:
    """Normalizes string keys for consistent matching."""
    return str(val or "").strip().upper()

@lru_cache(maxsize=1024)
def _normalize_size_str(s: str) -> str:
    m = _RE_DIGITS.search(s)
    return m.group(0) if m else s.strip()

def normalize_size(size_val: Any) -> str:
    """Extracts base volume in ml from size string for unified SKU matching."""
    if not size_val:
        return ""
    return _normalize_size_str(str(size_val))

@lru_cache(maxsize=4096)
def _normalize_brand_key_str(s: str) -> str:
    return _RE_NON_ALNUM.sub("", s.upper().strip())

def normalize_brand_key(name: Any) -> str:
    """Normalizes brand names by removing punctuation and whitespace without stripping distinctive product words."""
    if not name:
        return ""
    return _normalize_brand_key_str(str(name))

def get_unique_permit_key(item: Dict[str, Any]) -> str:
    """Generates a composite unique key for an indent/permit row."""
    indent = normalize_key(item.get("Indent Number"))
    permit = normalize_key(item.get("Permit Number"))
    retailer_code = normalize_key(item.get("Retailer Code"))
    product = normalize_brand_key(item.get("Product Name"))
    size = normalize_size(item.get("Size"))
    
    if indent and product:
        return f"{indent}::{product}::{size}"
    if indent:
        return f"{indent}::{retailer_code}"
    if permit and product:
        return f"{permit}::{product}::{size}"
    return f"{retailer_code}::{product}::{size}"

def get_unique_indent_id(item: Dict[str, Any]) -> str:
    """Returns primary indent identifier for higher-level permit tracking."""
    indent = normalize_key(item.get("Indent Number"))
    permit = normalize_key(item.get("Permit Number"))
    if indent:
        return indent
    if permit:
        return permit
    return f"{normalize_key(item.get('Retailer Code'))}_{normalize_key(item.get('Retailer Name'))}"

def load_historical_backups(config_dir: str, target_date: datetime, max_lookback_days: int = 7) -> List[Tuple[datetime, str, List[Dict[str, Any]]]]:
    """
    Loads backup files within the lookback window (target_date - max_lookback_days to target_date - 1 day).
    Returns list of tuples: (backup_date, filepath, records).
    """
    if not os.path.exists(config_dir):
        return []
        
    backup_files = glob.glob(os.path.join(config_dir, "backup_permits_*.json"))
    backup_files = [f for f in backup_files if "latest.json" not in f]
    
    historical = []
    target_date_only = target_date.date()
    min_date = target_date_only - timedelta(days=max_lookback_days)
    
    for filepath in backup_files:
        basename = os.path.basename(filepath)
        ts = basename.replace("backup_permits_", "").replace(".json", "")
        date_key = ts.split("_")[0]
        
        if not date_key.isdigit() or len(date_key) != 8:
            continue
            
        try:
            b_dt = datetime.strptime(date_key, "%Y%m%d")
            b_date_only = b_dt.date()
            
            # Must be strictly before target_date and >= min_date
            if min_date <= b_date_only < target_date_only:
                with open(filepath, "r", encoding="utf-8") as f:
                    records = json.load(f)
                historical.append((b_dt, filepath, records))
        except Exception as e:
            print(f"⚠️ Error reading historical backup {filepath}: {e}")
            continue
            
    # Sort chronological (oldest to newest)
    historical.sort(key=lambda x: x[0])
    return historical

def reconcile_permits(
    current_records: List[Dict[str, Any]],
    target_date_input: Any,
    config_dir: str,
    lookback_days: int = 7,
    precomputed_completed_indents: Optional[Set[str]] = None
) -> List[Dict[str, Any]]:
    """
    Reconciles permit records for target_date against past historical backups (up to lookback_days).
    
    1. Identifies today's Completed (Dispatched) records and Today's Fresh Pending records.
    2. Gathers historical unapproved Pending permits from past backups within lookback_days.
    3. Cross-checks historical Pending against today's Completed dispatches:
       - If found in Completed -> Marks as 'FULFILLED_TODAY'.
       - If NOT in Completed and not in today's pending -> Carries over with aging tags.
    4. Expires items older than lookback_days (>7 days).
    5. Merges and deduplicates everything cleanly.
    """
    if isinstance(target_date_input, str):
        target_dt = parse_date_str(target_date_input) or datetime.now()
    elif isinstance(target_date_input, datetime):
        target_dt = target_date_input
    else:
        target_dt = datetime.now()
        
    target_date_str = target_dt.strftime("%d-%b-%Y")
    target_date_only = target_dt.date()
    
    # 1. Process current records (from today's scrape or file)
    current_pending = []
    current_completed = []
    
    # Track existing indent IDs and line keys in current scrape
    current_pending_keys = set()
    current_completed_keys = set()
    current_completed_indents = set()
    all_completed_indents = set()
    
    # Pre-scan all completed indents and line keys in current_records
    for item in current_records:
        status = normalize_key(item.get("Status"))
        tp = item.get("Transit Pass")
        has_tp = bool(tp and str(tp).strip().upper().startswith("TP"))
        if status == "COMPLETED" or has_tp:
            current_completed_indents.add(get_unique_indent_id(item))
            current_completed_keys.add(get_unique_permit_key(item))
            all_completed_indents.add(get_unique_indent_id(item))
            
    # Pre-collect all indent IDs that have been completed in ANY backup in config_dir (past, current, or future)
    if precomputed_completed_indents is not None:
        all_completed_indents.update(precomputed_completed_indents)
    elif os.path.exists(config_dir):
        for bf in glob.glob(os.path.join(config_dir, "backup_permits_*.json")):
            if "latest.json" in bf:
                continue
            try:
                with open(bf, "r", encoding="utf-8") as f:
                    b_records = json.load(f) or []
                for item in b_records:
                    st = normalize_key(item.get("Status"))
                    tp = item.get("Transit Pass")
                    has_tp = bool(tp and str(tp).strip().upper().startswith("TP"))
                    if st == "COMPLETED" or has_tp:
                        all_completed_indents.add(get_unique_indent_id(item))
            except Exception:
                pass
    
    for item in current_records:
        rec = dict(item)
        status = normalize_key(rec.get("Status"))
        line_key = get_unique_permit_key(rec)
        indent_id = get_unique_indent_id(rec)
        tp = rec.get("Transit Pass")
        has_tp = bool(tp and str(tp).strip().upper().startswith("TP"))
        
        # Ensure Date is set
        if not rec.get("Date"):
            rec["Date"] = target_date_str
            
        app_date_str = rec.get("Application Date")
        app_dt = parse_date_str(app_date_str) if app_date_str else None
        
        if status == "COMPLETED" or has_tp:
            current_completed_keys.add(line_key)
            current_completed_indents.add(indent_id)
            rec["Status"] = "COMPLETED"
            rec["is_carried_over"] = False
            rec["aging_days"] = 0
            
            # Check if this completed pass originated from a prior day's application
            if app_dt and app_dt.date() < target_date_only:
                turnaround = (target_date_only - app_dt.date()).days
                rec["fulfilled_from_carry_over"] = True
                rec["turnaround_days"] = turnaround
                rec["carried_over_from"] = app_dt.strftime("%d-%b-%Y")
            else:
                rec["fulfilled_from_carry_over"] = False
                rec["turnaround_days"] = 0
                
            current_completed.append(rec)
            
        elif status == "PENDING":
            # If this indent was already approved/dispatched today or in ANY backup, it is NOT pending!
            if indent_id in all_completed_indents or line_key in current_completed_keys:
                continue
                
            current_pending_keys.add(line_key)
            rec["Status"] = "PENDING"
            
            # Determine if this pending item was applied today or is from a multi-day portal lookback
            if app_dt:
                app_date_only = app_dt.date()
                aging = max(0, (target_date_only - app_date_only).days)
                if aging > 0:
                    rec["is_carried_over"] = True
                    rec["aging_days"] = aging
                    rec["carried_over_from"] = app_dt.strftime("%d-%b-%Y")
                else:
                    rec["is_carried_over"] = False
                    rec["aging_days"] = 0
                    rec["carried_over_from"] = None
            else:
                # Default to today if no application date
                rec["is_carried_over"] = False
                rec["aging_days"] = 0
                rec["carried_over_from"] = None
                
            current_pending.append(rec)
            
        else:
            # Other statuses pass through
            current_pending.append(rec)
            
    # 2. Check if any current completed records fulfilled previous applications
    for rec in current_completed:
        indent_id = get_unique_indent_id(rec)
        app_date_str = rec.get("Application Date")
        app_dt = parse_date_str(app_date_str) if app_date_str else None
        if app_dt and app_dt.date() < target_date_only:
            rec["fulfilled_from_carry_over"] = True
            rec["turnaround_days"] = (target_date_only - app_dt.date()).days

    # 3. Load historical backups within lookback_days
    historical_backups = load_historical_backups(config_dir, target_dt, max_lookback_days=lookback_days)
    
    # Store unresolved historical pending items mapped by line_key
    historical_pending_pool: Dict[str, Dict[str, Any]] = {}
    
    for b_dt, _, b_records in historical_backups:
        b_date_str = b_dt.strftime("%d-%b-%Y")
        b_date_only = b_dt.date()
        
        for item in b_records:
            status = normalize_key(item.get("Status"))
            if status == "PENDING":
                line_key = get_unique_permit_key(item)
                indent_id = get_unique_indent_id(item)
                
                product_name = normalize_key(item.get("Product Name"))
                # If the indent as a whole was completed anywhere (today or in historical backups), it is fulfilled!
                is_fulfilled = (indent_id in all_completed_indents) or (line_key in current_completed_keys)
                if is_fulfilled:
                    # Successfully fulfilled!
                    if line_key in historical_pending_pool:
                        del historical_pending_pool[line_key]
                    if indent_id:
                        to_del = [k for k, v in historical_pending_pool.items() if get_unique_indent_id(v) == indent_id]
                        for k in to_del:
                            del historical_pending_pool[k]
                    continue
                    
                # Check if already present in today's pending list (e.g. from portal lookback)
                if line_key in current_pending_keys:
                    continue
                    
                app_date_str = item.get("Application Date") or item.get("Date") or b_date_str
                app_dt = parse_date_str(app_date_str) or b_dt
                app_date_only = app_dt.date()
                
                aging = (target_date_only - app_date_only).days
                
                # Expire if strictly > lookback_days
                if aging > lookback_days or aging < 0:
                    continue
                    
                carried_rec = dict(item)
                carried_rec["Date"] = target_date_str
                carried_rec["Status"] = "PENDING"
                carried_rec["is_carried_over"] = True
                carried_rec["aging_days"] = aging
                carried_rec["carried_over_from"] = app_dt.strftime("%d-%b-%Y")
                carried_rec["Application Date"] = app_dt.strftime("%d-%b-%Y")
                carried_rec["source"] = "backup_reconciled"
                
                historical_pending_pool[line_key] = carried_rec
                
            elif status == "COMPLETED":
                # If a permit was completed in an earlier day's backup, remove from historical pending pool
                line_key = get_unique_permit_key(item)
                indent_id = get_unique_indent_id(item)
                if line_key in historical_pending_pool:
                    del historical_pending_pool[line_key]
                if indent_id:
                    to_del = [k for k, v in historical_pending_pool.items() if get_unique_indent_id(v) == indent_id]
                    for k in to_del:
                        del historical_pending_pool[k]

    # 4. Combine current pending + carried over pending from backups
    all_reconciled_pending = list(current_pending)
    for carried_rec in historical_pending_pool.values():
        all_reconciled_pending.append(carried_rec)
        
    # Sort pending: fresh today first, then by aging descending
    all_reconciled_pending.sort(
        key=lambda x: (
            1 if x.get("is_carried_over", False) else 0,
            -(x.get("aging_days", 0)),
            x.get("Retailer Name", "")
        )
    )
    
    # 5. Clean, sanitize, and deduplicate combined records
    combined_result = clean_permit_records(all_reconciled_pending + current_completed, config_dir=config_dir)
    return combined_result

def get_bpc_fallback(pack_size: Any, size: Any, category: Any) -> int:
    try:
        from automation_utils import get_bottles_per_case
        return get_bottles_per_case(pack_size, size, category)
    except Exception:
        return 12

def build_historical_sku_rates(config_dir: str) -> Dict[str, float]:
    """
    Builds a robust dictionary of known SKU MRP case rates from historical permit backups.
    Maps:
      1. f"{normalized_brand}_{normalized_size}" -> case_rate
      2. normalized_brand -> case_rate
    """
    rates: Dict[str, float] = {}
    if not config_dir or not os.path.exists(config_dir):
        return rates
        
    for p in glob.glob(os.path.join(config_dir, "backup_permits_*.json")):
        if "latest" in p:
            continue
        try:
            with open(p, "r", encoding="utf-8") as f:
                data = json.load(f)
            for r in data:
                p_name = normalize_brand_key(r.get("Product Name"))
                size = normalize_size(r.get("Size"))
                try:
                    mrp = float(r.get("Total MRP") or 0)
                    cases = float(r.get("Cases") or 0)
                    bottles = float(r.get("Bottles") or 0)
                except (ValueError, TypeError):
                    continue
                if mrp > 0 and cases > 0 and bottles == 0 and p_name:
                    rate = mrp / cases
                    rates[f"{p_name}_{size}"] = rate
                    if p_name not in rates:
                        rates[p_name] = rate
        except Exception:
            pass
    return rates

def backfill_missing_mrps(records: List[Dict[str, Any]], sku_rates: Dict[str, float]) -> List[Dict[str, Any]]:
    """
    Backfills missing/zero Total MRP for records using known historical SKU rates.
    """
    if not sku_rates or not records:
        return records
        
    import re
    for r in records:
        try:
            cur_mrp = float(r.get("Total MRP") or 0)
            cases = float(r.get("Cases") or 0)
            bottles = float(r.get("Bottles") or 0)
        except (ValueError, TypeError):
            continue
            
        if cur_mrp <= 0 and (cases > 0 or bottles > 0):
            p_name = normalize_brand_key(r.get("Product Name"))
            size = normalize_size(r.get("Size"))
            
            rate = sku_rates.get(f"{p_name}_{size}") or sku_rates.get(p_name)
            if not rate:
                # Token similarity matching across known sku rates
                p_tokens = set(re.findall(r'[A-Z0-9]+', p_name))
                best_match = None
                best_sim = 0.0
                for known_k, known_rate in sku_rates.items():
                    k_name = known_k.rsplit("_", 1)[0] if "_" in known_k else known_k
                    k_tokens = set(re.findall(r'[A-Z0-9]+', k_name))
                    if p_tokens and k_tokens:
                        sim = len(p_tokens & k_tokens) / max(len(p_tokens), len(k_tokens))
                        if sim > 0.5 and sim > best_sim:
                            best_sim = sim
                            best_match = known_rate
                if best_match:
                    rate = best_match
                    
            if rate:
                bpc = get_bpc_fallback(r.get("Pack Size"), r.get("Size"), r.get("Category"))
                loose_eq = (bottles / bpc) if (bpc and bpc > 0) else 0.0
                r["Total MRP"] = round((cases + loose_eq) * rate, 2)
                
    return records

def normalize_pack_size(pack_size: Any, size_val: Any = None) -> str:
    """
    Standardizes pack size to canonical Assam excise format: '{vol_ml}/{bottles_per_case}'.
    Examples:
      '375', '375 ML', '375/24' -> '375/24'
      '750', '750 ML', '750/12' -> '750/12'
      '180', '180 ML', '180/48' -> '180/48'
      '650', '650 ML', '650/12' -> '650/12'
      '500', '500 ML', '500/24' -> '500/24'
      '600', '600/12', '600/20' -> '600/20' (Assam Country Spirit 12.0 BL)
      '300', '300/24', '300/40' -> '300/40' (Assam Country Spirit 12.0 BL)
    Preserves explicit non-standard packaging like '700/6', '250/36', '300/40', '600/20'.
    """
    import re
    p_str = str(pack_size or size_val or "").strip()
    if "/" in p_str:
        parts = p_str.split("/", 1)
        m_v = re.findall(r'\d+', parts[0])
        m_d = re.findall(r'\d+', parts[1])
        if m_v and m_d:
            vol, denom = int(m_v[0]), int(m_d[0])
            if vol == 600 and denom == 12:
                return "600/20"
            if vol == 300 and denom == 24:
                return "300/40"
            if vol == 2000 and denom == 12:
                return "2000/6"
            if vol == 5000 and denom == 12:
                return "5000/2"
        return p_str
    try:
        from automation_utils import get_bottles_per_case
    except ImportError:
        try:
            from scripts.automation_utils import get_bottles_per_case
        except ImportError:
            def get_bottles_per_case(sz, ps=None, *args, **kwargs):
                if sz == 600:
                    return 20
                if sz == 300:
                    return 40
                if sz == 5000:
                    return 2
                if sz == 2000:
                    return 6
                return 24 if sz == 375 else (12 if sz > 600 else (48 if sz == 180 else (24 if sz >= 200 else 96)))
    m = re.findall(r'\d+', p_str)
    if m:
        vol = int(m[0])
        bpc = get_bottles_per_case(vol, p_str)
        return f"{vol}/{bpc}"
    return p_str or "Unknown"

def clean_permit_records(records: List[Dict[str, Any]], config_dir: Optional[str] = None) -> List[Dict[str, Any]]:
    """
    Cleans up permit records:
    1. Removes corrupted lines (Product Name starting with PER/IND, Cases > 2000, etc.)
    2. Deduplicates multiple lines within the same indent that represent the same SKU.
    3. Merges metadata (MRP, Licensee, Vehicle) across duplicate lines.
    4. Prunes stale modal ghost lines that lack Licensee Name when genuine Form-34 records exist.
    5. Normalizes Pack Size to canonical format ({size}/{bpc}).
    """
    if not records:
        return []
        
    cleaned = []
    from collections import defaultdict
    indents_map = defaultdict(list)
    
    # Pre-identify all indents that have at least one COMPLETED line or Transit Pass
    completed_iids = {
        get_unique_indent_id(r) for r in records
        if normalize_key(r.get("Status")) == "COMPLETED" or (r.get("Transit Pass") and str(r.get("Transit Pass")).strip().upper().startswith("TP"))
    }
    
    for r in records:
        p_name = str(r.get("Product Name") or "").strip().upper()
        try: cases = float(r.get("Cases") or 0)
        except: cases = 0.0
        
        # Drop corrupted rows where main table columns were parsed as products
        if p_name.startswith("PER") or p_name.startswith("IND"):
            continue
        if cases > 2000:
            continue
            
        iid = get_unique_indent_id(r)
        status = normalize_key(r.get("Status"))
        
        # If this indent has already been completed, drop any lingering PENDING lines
        if status != "COMPLETED" and iid in completed_iids:
            continue
            
        indents_map[(iid, status)].append(r)
        
    for (iid, status), items in indents_map.items():
        if status != "COMPLETED":
            # If there are items with positive cases or product name, drop empty 0-case placeholders
            valid_items = [it for it in items if float(it.get("Cases") or 0) > 0 or float(it.get("Bottles") or 0) > 0 or it.get("Product Name")]
            # Completely filter out empty ghost rows (0 cases, 0 bottles, and completely empty product name)
            items_to_use = valid_items if valid_items else [it for it in items if not (float(it.get("Cases") or 0) == 0 and float(it.get("Bottles") or 0) == 0 and not str(it.get("Product Name") or "").strip())]
            
            # For pending, deduplicate by unique key
            seen_keys = set()
            for it in items_to_use:
                k = get_unique_permit_key(it)
                if k not in seen_keys:
                    seen_keys.add(k)
                    cleaned.append(it)
            continue
            
        # Ghost injection guard for completed items: If genuine Form-34 records exist for this indent
        # (having Licensee Name and valid Pack Size with '/'), prune any orphaned lines that lack
        # Licensee Name and valid Pack Size (injected from stale modal leaks).
        has_genuine_f34 = any(it.get("Licensee Name") and it.get("Pack Size") and "/" in str(it.get("Pack Size")) for it in items)
        if has_genuine_f34:
            items = [it for it in items if not (not it.get("Licensee Name") and (not it.get("Pack Size") or "/" not in str(it.get("Pack Size"))))]

        # For completed items, deduplicate true duplicate scrapes by (normalized_brand, normalized_size)
        sku_groups = defaultdict(list)
        for it in items:
            b_key = normalize_brand_key(it.get("Product Name"))
            s_key = normalize_size(it.get("Size"))
            sku_groups[(b_key, s_key)].append(it)
            
        for (b_key, s_key), group in sku_groups.items():
            if len(group) == 1:
                cleaned.append(group[0])
            else:
                # Check if group items have distinct non-empty product names
                p_names = {normalize_brand_key(g.get("Product Name")) for g in group if g.get("Product Name")}
                if len(p_names) > 1:
                    # Distinct products must never be collapsed
                    for g in group:
                        cleaned.append(g)
                else:
                    # Merge duplicate lines: pick the one with the most complete data
                    best = dict(group[0])
                    for other in group[1:]:
                        for fld in ["Total MRP", "Bulk Litres", "LPL", "Vehicle Number", "Challan Date", "Licensee Name", "Pack Size", "Category"]:
                            if not best.get(fld) and other.get(fld):
                                best[fld] = other[fld]
                            elif fld == "Total MRP" and (other.get(fld) or 0) > (best.get(fld) or 0):
                                best[fld] = other[fld]
                        best["Cases"] = max(best.get("Cases", 0), other.get("Cases", 0))
                        best["Bottles"] = max(best.get("Bottles", 0), other.get("Bottles", 0))
                    cleaned.append(best)
                
    if config_dir:
        sku_rates = build_historical_sku_rates(config_dir)
        cleaned = backfill_missing_mrps(cleaned, sku_rates)

    for r in cleaned:
        r["Pack Size"] = normalize_pack_size(r.get("Pack Size"), r.get("Size"))
        
    return cleaned

def get_reconciliation_summary(records: List[Dict[str, Any]]) -> Dict[str, Any]:
    """
    Computes a high-level summary metrics dict of reconciled records.
    """
    fresh_pending = 0
    carried_over_pending = 0
    aging_breakdown = {"1_day": 0, "2_days": 0, "3_to_7_days": 0}
    
    fresh_completed = 0
    fulfilled_carry_overs = 0
    
    unique_pending_indents = set()
    unique_completed_indents = set()
    
    for r in records:
        status = normalize_key(r.get("Status"))
        indent_id = get_unique_indent_id(r)
        
        if status == "PENDING":
            unique_pending_indents.add(indent_id)
            if r.get("is_carried_over", False):
                carried_over_pending += 1
                age = r.get("aging_days", 1)
                if age == 1:
                    aging_breakdown["1_day"] += 1
                elif age == 2:
                    aging_breakdown["2_days"] += 1
                else:
                    aging_breakdown["3_to_7_days"] += 1
            else:
                fresh_pending += 1
                
        elif status == "COMPLETED":
            unique_completed_indents.add(indent_id)
            if r.get("fulfilled_from_carry_over", False):
                fulfilled_carry_overs += 1
            else:
                fresh_completed += 1
                
    return {
        "total_pending_lines": fresh_pending + carried_over_pending,
        "fresh_pending_lines": fresh_pending,
        "carried_over_pending_lines": carried_over_pending,
        "unique_pending_indents_count": len(unique_pending_indents),
        "unique_completed_indents_count": len(unique_completed_indents),
        "fulfilled_carry_overs_count": fulfilled_carry_overs,
        "aging_breakdown": aging_breakdown
    }


def is_form34_verified_indent(items: List[Dict[str, Any]]) -> bool:
    """
    Returns True if a completed indent's SKU lines came from an official Form-34 scrape
    (characterized by a non-empty Vehicle Number or positive Bulk Litres).
    Modal-only fallbacks leave Vehicle Number blank and Bulk Litres at 0.0.
    """
    if not items:
        return False
    for it in items:
        if str(it.get("Vehicle Number") or "").strip():
            return True
        try:
            if float(it.get("Bulk Litres") or 0) > 0:
                return True
        except (ValueError, TypeError):
            pass
    return False


def has_bl_quantity_mismatch(items: List[Dict[str, Any]]) -> bool:
    """
    Detects Form-34 rows whose Cases/Bottles contradict their official Bulk Litres
    (e.g. a loose-bottle row with Cases=0, Bottles=6, BL=4.5 whose Cases was overwritten
    with Cases>0 from a mismatched modal row).
    """
    if not items:
        return False
    from automation_utils import get_bottles_per_case
    for it in items:
        try:
            bl = float(it.get("Bulk Litres") or 0)
        except (ValueError, TypeError):
            continue
        if bl <= 0:
            continue
        size_str = str(it.get("Size") or "")
        pack_str = str(it.get("Pack Size") or "")
        m = _RE_DIGITS.search(size_str or pack_str)
        if not m:
            continue
        vol_ml = int(m.group(0))
        if vol_ml <= 0:
            continue
        bpc = get_bottles_per_case(size_str, pack_str)
        try:
            cases = float(it.get("Cases") or 0)
            bottles = int(float(it.get("Bottles") or 0))
        except (ValueError, TypeError):
            continue
        expected_bl = ((cases * bpc) + bottles) * vol_ml / 1000.0
        if abs(expected_bl - bl) > max(1.0, bl * 0.15):
            return True
    return False


def _is_synthetic_pass2_imfl_row(it: Dict[str, Any]) -> bool:
    """
    Identifies rows synthesized by merge_brand_data() Pass 2 (which sets Category to literal
    'IMFL' or 'Beer' and LPL = round(Bulk Litres * 0.75, 2)). Real Assam Excise Form-34 IMFL
    tables use official category labels such as 'Elegant Brand', 'Strong Beer', 'General Brand', etc.
    """
    cat = str(it.get("Category") or "").strip()
    if cat not in ("IMFL", "Beer"):
        return False
    try:
        bl = float(it.get("Bulk Litres") or 0)
        lpl = float(it.get("LPL") or 0)
    except (ValueError, TypeError):
        return False
    return bl > 0 and abs(lpl - round(bl * 0.75, 2)) < 0.02


def detect_corrupted_indents(records_by_indent: Dict[str, List[Dict[str, Any]]]) -> Set[str]:
    """
    Identifies completed indent IDs that should NOT be trusted from cache and SHOULD be
    superseded by a fresh Form-34 verified scrape (even if true cases < previously saved cases):
      1. Unverified modal-only fallbacks (no Vehicle Number and all Bulk Litres == 0).
      2. Rows with Bulk Litres vs Cases/Bottles quantity corruption.
      3. Vehicle-less indents sharing an identical multi-item / high-volume SKU fingerprint
         with another indent in the same batch (stale-modal clones).
      4. Hybrid Pass-2 stale-modal injections: Form-34 indents that also contain synthetic
         Pass-2 ('IMFL'/'Beer') rows whose SKUs overlap >=50% with another indent in the same batch.
    """
    corrupted: Set[str] = set()
    fp_to_iids: Dict[tuple, List[str]] = {}
    sku_sets: Dict[str, Set[tuple]] = {}

    for iid, items in (records_by_indent or {}).items():
        if not items:
            continue
        if not is_form34_verified_indent(items) or has_bl_quantity_mismatch(items):
            corrupted.add(iid)
        skus = {
            (
                normalize_brand_key(it.get("Product Name")),
                normalize_size(it.get("Size")),
                int(float(it.get("Cases") or 0)),
                int(float(it.get("Bottles") or 0)),
            )
            for it in items
        }
        sku_sets[iid] = skus
        fp = tuple(sorted(skus))
        fp_to_iids.setdefault(fp, []).append(iid)

    for fp, iids in fp_to_iids.items():
        if len(iids) < 2:
            continue
        for iid in iids:
            items = records_by_indent.get(iid) or []
            has_veh = any(str(it.get("Vehicle Number") or "").strip() for it in items)
            tot_cases = sum(float(it.get("Cases") or 0) for it in items)
            if not has_veh and (len(items) >= 2 or tot_cases >= 10):
                corrupted.add(iid)

    # Check 4: Hybrid Pass-2 stale-modal injections (Form-34 rows + another retailer's Pass-2 rows)
    for iid, items in (records_by_indent or {}).items():
        if not items or iid in corrupted:
            continue
        p2_rows = [it for it in items if _is_synthetic_pass2_imfl_row(it)]
        if not p2_rows:
            continue
        non_p2_rows = [it for it in items if not _is_synthetic_pass2_imfl_row(it)]
        if not non_p2_rows:
            continue
        p2_skus = {
            (
                normalize_brand_key(it.get("Product Name")),
                normalize_size(it.get("Size")),
                int(float(it.get("Cases") or 0)),
                int(float(it.get("Bottles") or 0)),
            )
            for it in p2_rows
        }
        if not p2_skus:
            continue
        for other_iid, oset in sku_sets.items():
            if other_iid == iid:
                continue
            overlap = len(p2_skus.intersection(oset))
            if overlap >= 1 and (overlap / len(p2_skus)) >= 0.5:
                corrupted.add(iid)
                break

    return corrupted
