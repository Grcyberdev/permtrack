#!/usr/bin/env python3
"""
Authoritative SKU Costing Catalog & Assam Excise `printindent` Parser for PermTrack.

Parses official `/index.php/TTSVENDORCREDIT/printindent` tables:
  - Basic (Rs)           -> Bond Billing Price (divided by total bottles for per-bottle Basic)
  - Ad valorem Levy (Rs) -> Excise Ad Valorem Levy
  - VAT Amount (Rs)      -> VAT
  - TPF Amount (Rs)      -> Transport Pass Fee
  - MRP (Rs)             -> Official Retail MRP per bottle
  - Total MRP (Rs)       -> Official Retail MRP for the line (also cross-verifies bottle count!)

Persists atomically to `sku_cost_catalog.json` (never modifying historical backup_permits_*.json).
"""

import os
import re
import json
import tempfile
import threading
from datetime import datetime, timezone, timedelta
from typing import Any, Dict, List, Optional, Tuple

try:
    from reconciler import (
        normalize_brand_key,
        normalize_size,
        normalize_pack_size,
        get_bpc_fallback,
    )
except ImportError:
    from scripts.reconciler import (
        normalize_brand_key,
        normalize_size,
        normalize_pack_size,
        get_bpc_fallback,
    )


def resolve_canonical_brand(raw_name: Any, alias_map: Optional[Dict[str, str]] = None) -> Tuple[str, str]:
    bk = normalize_brand_key(raw_name)
    if not bk:
        return ("", str(raw_name or "").strip())
    if alias_map and bk in alias_map:
        fam = str(alias_map[bk]).strip()
        return (normalize_brand_key(fam) or bk, fam)
    return (bk, str(raw_name or "").strip())

IST = timezone(timedelta(hours=5, minutes=30))
COST_CATALOG_FILENAME = "sku_cost_catalog.json"
_CATALOG_LOCK = threading.RLock()

_RE_NUM_CLEAN = re.compile(r"[^0-9.\-]")
_RE_PACK_QTY_SIZE = re.compile(r"(\d+)\s*/\s*(\d+(?:\.\d+)?)\s*(?:ml)?", re.IGNORECASE)


def get_now_ist() -> datetime:
    return datetime.now(IST)


def parse_wrapped_number(val: Any) -> float:
    """
    Parses numbers from narrow HTML print tables where digits can wrap across lines,
    e.g. '3839.6\\n4' -> 3839.64, '3100.0\\n0' -> 3100.0, '12,669.\\n39' -> 12669.39.
    """
    if val is None:
        return 0.0
    if isinstance(val, (int, float)):
        return float(val)
    # Remove all whitespace/newlines/commas/currency symbols
    cleaned = re.sub(r"[\s,₹]+", "", str(val))
    cleaned = re.sub(r"(?i)^rs\.?", "", cleaned)
    cleaned = _RE_NUM_CLEAN.sub("", cleaned)
    if not cleaned or cleaned in ("-", ".", "-."):
        return 0.0
    # Guard against accidental multiple dots
    if cleaned.count(".") > 1:
        parts = cleaned.split(".")
        cleaned = parts[0] + "." + "".join(parts[1:])
    try:
        return float(cleaned)
    except ValueError:
        return 0.0


def parse_pack_qty_and_size(pack_str: Any, category: str = "") -> Tuple[int, str, str]:
    """
    Parses 'Pack Quantity / Size In ml' from printindent, e.g.:
      '12 / 750 ml' -> (12, '750', '750/12')
      '24 / 375 ml' -> (24, '375', '375/24')
      '48 / 180 ml' -> (48, '180', '180/48')
      '20 / 600 ml' -> (20, '600', '600/20')
      '750/12'      -> (12, '750', '750/12')
    Returns (bpc, size_ml_str, canonical_pack_size).
    """
    raw = str(pack_str or "").strip()
    if not raw:
        return 12, "", ""

    m = _RE_PACK_QTY_SIZE.search(raw)
    if m:
        first_num = int(float(m.group(1)))
        second_num = int(float(m.group(2)))
        # In printindent, column is 'Pack Quantity / Size In ml' -> e.g. '12 / 750 ml'
        # Volume in ml is always >= 60 (and usually larger than BPC except rare miniatures like 96/60ml)
        if "ml" in raw.lower() or (first_num <= 96 and second_num >= 90 and second_num > first_num):
            bpc = first_num
            size_ml = str(second_num)
        elif first_num >= 90 and second_num <= 96:
            # Already in '750/12' format
            size_ml = str(first_num)
            bpc = second_num
        else:
            bpc = first_num
            size_ml = str(second_num)
        if bpc <= 0:
            bpc = get_bpc_fallback("", size_ml, category)
        return bpc, size_ml, f"{size_ml}/{bpc}"

    size_ml = normalize_size(raw)
    bpc = get_bpc_fallback(raw, size_ml, category)
    pack = normalize_pack_size(raw, size_ml) if size_ml else ""
    return bpc, size_ml, pack


def classify_cost_category(product_name: str, excise_category: str = "", bond_type: str = "") -> str:
    """Matches app.py's exact IMFL / BEER / CS category classification rules."""
    if str(bond_type or "").strip().upper() == "CS":
        return "CS"
    name_u = str(product_name or "").upper()
    cat_u = str(excise_category or "").upper()

    if (
        "COUNTRY SPIRIT" in cat_u
        or "CS" in cat_u.split()
        or "MASTI" in name_u
        or "RHINO" in name_u
        or "VERIFIED DISPATCH BALANCE" in name_u
    ):
        return "CS"

    spirit_keywords = [
        "WHISKY", "WHISKEY", "SCOTCH", "RUM", "BRANDY", "VODKA", "GIN", "TEQUILA", "LIQUEUR", "WINE"
    ]
    if any(k in name_u for k in spirit_keywords):
        return "IMFL"

    beer_keywords = [
        "BEER", "LAGER", "STRONG", "CARLSBERG", "TUBORG", "KINGFISHER", "HEINEKEN",
        "BUDWEISER", "BIRA", "SIMBA", "GODFATHER", "HAYWARDS", "KNOCKOUT", "FOSTERS",
        "CORONA", "HOEGAARDEN", "BREEZER", "HE MAN", "BRO CODE", "DABANG", "GOLD FLOW"
    ]
    if "BEER" in cat_u or any(k in name_u for k in beer_keywords):
        return "BEER"

    return "IMFL"


def make_sku_cost_key(product_name: Any, size_val: Any = "") -> str:
    """Canonical key for sku_cost_catalog.json: '{NORMALIZED_BRAND}_{SIZE_ML}'."""
    bkey = normalize_brand_key(product_name)
    skey = normalize_size(size_val)
    if not bkey:
        return ""
    return f"{bkey}_{skey}" if skey else bkey


def parse_print_indent_table_rows(
    rows_matrix: List[List[str]],
    bond_type: str = "",
    indent_number: str = "",
    indent_date: str = "",
) -> List[Dict[str, Any]]:
    """
    Parses extracted cell matrix from `/index.php/TTSVENDORCREDIT/printindent`.

    Expected columns on Assam Excise AERMS printindent:
      S. No | Brand Code | Product Description | Category | Product Type | Size Code |
      Pack Quantity / Size In ml | Pack Type | Indented Quantity Cases | Indented Quantity Bottles |
      Modified Quantity Cases | Modified Quantity Bottles | Basic (Rs) | Ad valorem Levy (Rs) |
      VAT Amount (Rs) | TPF Amount (Rs) | MRP (Rs) | Total MRP (Rs)

    Dynamically maps headers so column shifts or minor label changes never break parsing.
    """
    if not rows_matrix:
        return []

    # Default column indices matching official printindent layout
    col_map: Dict[str, Optional[int]] = {
        "brand_code": 1,
        "product_name": 2,
        "excise_category": 3,
        "product_type": 4,
        "size_code": 5,
        "pack_qty_size": 6,
        "pack_type": 7,
        "ind_cases": 8,
        "ind_bottles": 9,
        "mod_cases": 10,
        "mod_bottles": 11,
        "basic": 12,
        "ad_valorem": 13,
        "vat": 14,
        "tpf": 15,
        "mrp_unit": 16,
        "mrp_total": 17,
    }

    header_row_idx = -1
    for r_idx, row in enumerate(rows_matrix[:5]):
        norm_cells = [re.sub(r"\s+", " ", str(c or "")).strip().lower() for c in row]
        joined = " | ".join(norm_cells)
        if ("basic" in joined or "ad valorem" in joined) and ("mrp" in joined or "product" in joined or "brand" in joined):
            header_row_idx = r_idx
            # Reset optional cols so dynamic match is authoritative
            for k in list(col_map.keys()):
                col_map[k] = None
            for idx, txt in enumerate(norm_cells):
                compact = txt.replace(" ", "")
                if "brand code" in txt or "brandcode" in compact:
                    col_map["brand_code"] = idx
                elif "product description" in txt or "brand name" in txt or ("product" in txt and "type" not in txt):
                    col_map["product_name"] = idx
                elif "category" in txt:
                    col_map["excise_category"] = idx
                elif "product type" in txt:
                    col_map["product_type"] = idx
                elif "size code" in txt:
                    col_map["size_code"] = idx
                elif "pack quantity" in txt or "size in ml" in txt or ("pack" in txt and "size" in txt):
                    col_map["pack_qty_size"] = idx
                elif "pack type" in txt:
                    col_map["pack_type"] = idx
                elif "modified" in txt and "case" in txt:
                    col_map["mod_cases"] = idx
                elif "modified" in txt and "bottle" in txt:
                    col_map["mod_bottles"] = idx
                elif ("indented" in txt or "applied" in txt) and "case" in txt:
                    col_map["ind_cases"] = idx
                elif ("indented" in txt or "applied" in txt) and "bottle" in txt:
                    col_map["ind_bottles"] = idx
                elif "basic" in txt:
                    col_map["basic"] = idx
                elif "ad valorem" in txt or "advalorem" in compact or "levy" in txt:
                    col_map["ad_valorem"] = idx
                elif "vat" in txt:
                    col_map["vat"] = idx
                elif "tpf" in txt:
                    col_map["tpf"] = idx
                elif "total" in txt and "mrp" in txt:
                    col_map["mrp_total"] = idx
                elif "mrp" in txt:
                    col_map["mrp_unit"] = idx
            break

    data_rows = rows_matrix[header_row_idx + 1:] if header_row_idx >= 0 else rows_matrix

    def _cell(row: List[str], key: str) -> str:
        idx = col_map.get(key)
        if idx is None or idx >= len(row):
            return ""
        return str(row[idx] or "").strip()

    parsed_lines: List[Dict[str, Any]] = []
    for row in data_rows:
        if not row or len(row) < 6:
            continue
        first_clean = re.sub(r"\s+", " ", str(row[0] or "")).strip().lower()
        row_joined = " ".join(str(c or "").strip().lower() for c in row)
        # Skip footer/summary/header rows
        if (
            "total bottles" in row_joined
            or first_clean.startswith("imfl:")
            or first_clean.startswith("total")
            or first_clean in ("s. no", "s.no", "sl.no", "#")
        ):
            continue

        prod_name = re.sub(r"\s+", " ", _cell(row, "product_name")).strip()
        if not prod_name or prod_name.lower() in ("total", "product description", "brand name"):
            continue
        if prod_name.upper().startswith(("PER", "IND", "TP")):
            continue

        brand_code = re.sub(r"\s+", "", _cell(row, "brand_code"))
        excise_cat = re.sub(r"\s+", " ", _cell(row, "excise_category")).strip()
        prod_type = re.sub(r"\s+", " ", _cell(row, "product_type")).strip()
        size_code = re.sub(r"\s+", "", _cell(row, "size_code"))
        pack_raw = re.sub(r"\s+", " ", _cell(row, "pack_qty_size")).strip()
        pack_type = re.sub(r"\s+", "", _cell(row, "pack_type"))

        bpc, size_ml, pack_size = parse_pack_qty_and_size(pack_raw, excise_cat)

        ind_cases = int(round(parse_wrapped_number(_cell(row, "ind_cases"))))
        ind_bottles = int(round(parse_wrapped_number(_cell(row, "ind_bottles"))))
        mod_cases = int(round(parse_wrapped_number(_cell(row, "mod_cases"))))
        mod_bottles = int(round(parse_wrapped_number(_cell(row, "mod_bottles"))))

        # Use Modified qty when present (>0), else Indented qty
        if mod_cases > 0 or mod_bottles > 0:
            eff_cases, eff_bottles = mod_cases, mod_bottles
        else:
            eff_cases, eff_bottles = ind_cases, ind_bottles

        basic_total = round(parse_wrapped_number(_cell(row, "basic")), 2)
        ad_valorem_total = round(parse_wrapped_number(_cell(row, "ad_valorem")), 2)
        vat_total = round(parse_wrapped_number(_cell(row, "vat")), 2)
        tpf_total = round(parse_wrapped_number(_cell(row, "tpf")), 2)
        mrp_unit = round(parse_wrapped_number(_cell(row, "mrp_unit")), 2)
        mrp_total = round(parse_wrapped_number(_cell(row, "mrp_total")), 2)

        total_bottles = eff_cases * bpc + eff_bottles
        implied_bottles = int(round(mrp_total / mrp_unit)) if (mrp_unit > 0 and mrp_total > 0) else 0

        if total_bottles <= 0 and implied_bottles > 0:
            total_bottles = implied_bottles

        if total_bottles <= 0:
            continue

        # Cross-verify bottle count against Total MRP / Unit MRP
        verified_math = True
        if implied_bottles > 0:
            verified_math = (implied_bottles == total_bottles) or (abs(mrp_unit * total_bottles - mrp_total) <= 1.0)
            # If bpc parse was somehow off but Total MRP / Unit MRP clearly reveals exact bottle count:
            if not verified_math and eff_cases > 0 and eff_bottles == 0 and implied_bottles % eff_cases == 0:
                inferred_bpc = implied_bottles // eff_cases
                if 1 <= inferred_bpc <= 96:
                    bpc = inferred_bpc
                    total_bottles = implied_bottles
                    pack_size = f"{size_ml}/{bpc}" if size_ml else pack_size
                    verified_math = True

        if mrp_unit <= 0 and mrp_total > 0:
            mrp_unit = round(mrp_total / total_bottles, 2)
        if mrp_total <= 0 and mrp_unit > 0:
            # Country Spirit (CS) printindent tables expose a single MRP column holding LINE TOTAL MRP
            # (e.g. 84,000 for 1,400 bottles @ Rs 60/btl). Detect via landed cost sanity ratio!
            est_landed_btl = (basic_total + ad_valorem_total + vat_total + tpf_total) / total_bottles
            if total_bottles > 1 and est_landed_btl > 0 and mrp_unit > (est_landed_btl * 4.5):
                mrp_total = mrp_unit
                mrp_unit = round(mrp_total / total_bottles, 2)
            else:
                mrp_total = round(mrp_unit * total_bottles, 2)

        basic_per_btl = round(basic_total / total_bottles, 2) if basic_total > 0 else 0.0
        basic_per_case = round(basic_per_btl * bpc, 2) if basic_per_btl > 0 else 0.0

        ad_val_per_btl = round(ad_valorem_total / total_bottles, 2) if ad_valorem_total > 0 else 0.0
        ad_val_per_case = round(ad_val_per_btl * bpc, 2) if ad_val_per_btl > 0 else 0.0

        vat_per_btl = round(vat_total / total_bottles, 2) if vat_total > 0 else 0.0
        vat_per_case = round(vat_per_btl * bpc, 2) if vat_per_btl > 0 else 0.0

        tpf_per_btl = round(tpf_total / total_bottles, 2) if tpf_total > 0 else 0.0
        tpf_per_case = round(tpf_per_btl * bpc, 2) if tpf_per_btl > 0 else 0.0

        total_tax_total = round(ad_valorem_total + vat_total + tpf_total, 2)
        total_tax_per_btl = round(total_tax_total / total_bottles, 2) if total_tax_total > 0 else 0.0
        total_tax_per_case = round(total_tax_per_btl * bpc, 2) if total_tax_per_btl > 0 else 0.0

        landed_per_btl = round(basic_per_btl + total_tax_per_btl, 2)
        landed_per_case = round(landed_per_btl * bpc, 2)

        mrp_per_case = round(mrp_unit * bpc, 2) if mrp_unit > 0 else 0.0
        margin_per_btl = round(mrp_unit - landed_per_btl, 2) if (mrp_unit > 0 and landed_per_btl > 0) else 0.0
        margin_pct = round((margin_per_btl / mrp_unit) * 100.0, 1) if (mrp_unit > 0 and landed_per_btl > 0) else 0.0

        category = classify_cost_category(prod_name, excise_cat, bond_type)
        sku_key = make_sku_cost_key(prod_name, size_ml)

        parsed_lines.append({
            "sku_key": sku_key,
            "brand_code": brand_code,
            "Product Name": prod_name,
            "Excise Category": excise_cat,
            "Category": category,
            "Product Type": prod_type,
            "Size Code": size_code,
            "Size": size_ml,
            "Pack Size": pack_size,
            "Pack Type": pack_type,
            "bpc": bpc,
            "Cases": eff_cases,
            "Bottles": eff_bottles,
            "Total Bottles": total_bottles,
            "Indented Cases": ind_cases,
            "Indented Bottles": ind_bottles,
            "Modified Cases": mod_cases,
            "Modified Bottles": mod_bottles,
            "Basic Amount": basic_total,
            "Basic Per Bottle": basic_per_btl,
            "Basic Per Case": basic_per_case,
            "Ad Valorem Levy": ad_valorem_total,
            "Ad Valorem Per Bottle": ad_val_per_btl,
            "Ad Valorem Per Case": ad_val_per_case,
            "VAT Amount": vat_total,
            "VAT Per Bottle": vat_per_btl,
            "VAT Per Case": vat_per_case,
            "TPF Amount": tpf_total,
            "TPF Per Bottle": tpf_per_btl,
            "TPF Per Case": tpf_per_case,
            "Total Tax Amount": total_tax_total,
            "Total Tax Per Bottle": total_tax_per_btl,
            "Total Tax Per Case": total_tax_per_case,
            "Landed Per Bottle": landed_per_btl,
            "Landed Per Case": landed_per_case,
            "Unit MRP": mrp_unit,
            "MRP Per Case": mrp_per_case,
            "True Total MRP": mrp_total,
            "Retail Margin Per Bottle": margin_per_btl,
            "Retail Margin Pct": margin_pct,
            "verified_math": verified_math,
            "indent_number": indent_number,
            "indent_date": indent_date,
        })

    return parsed_lines


def _empty_catalog() -> Dict[str, Any]:
    return {
        "schema_version": 1,
        "updated_at": get_now_ist().isoformat(timespec="seconds"),
        "skus": {},
        "brand_code_index": {},
    }


def _atomic_write_json(filepath: str, data: Dict[str, Any]) -> None:
    target_dir = os.path.dirname(os.path.abspath(filepath))
    os.makedirs(target_dir, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(dir=target_dir, prefix=".tmp_cost_cat_", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, sort_keys=True)
        os.replace(tmp_path, filepath)
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except Exception:
                pass
        raise


def get_cost_catalog_path(data_dir: str) -> str:
    return os.path.join(data_dir, COST_CATALOG_FILENAME)


def load_cost_catalog(data_dir: str, fallback_dir: Optional[str] = None) -> Dict[str, Any]:
    """Loads sku_cost_catalog.json from data_dir (falling back to bundled config_dir if missing)."""
    candidates = [get_cost_catalog_path(data_dir)]
    if fallback_dir and os.path.abspath(fallback_dir) != os.path.abspath(data_dir):
        candidates.append(get_cost_catalog_path(fallback_dir))

    for p in candidates:
        if os.path.exists(p):
            try:
                with open(p, "r", encoding="utf-8") as f:
                    raw = json.load(f)
                if isinstance(raw, dict) and isinstance(raw.get("skus"), dict):
                    raw.setdefault("brand_code_index", {})
                    # Rebuild brand_code_index defensively if missing entries
                    for sk, item in raw["skus"].items():
                        bc = str(item.get("brand_code") or "").strip()
                        if bc and bc not in raw["brand_code_index"]:
                            raw["brand_code_index"][bc] = sk
                    return raw
            except Exception as e:
                print(f"⚠️ Failed to load cost catalog {p}: {e}")
    return _empty_catalog()


def save_cost_catalog(data_dir: str, catalog: Dict[str, Any]) -> str:
    with _CATALOG_LOCK:
        catalog["schema_version"] = 1
        catalog["updated_at"] = get_now_ist().isoformat(timespec="seconds")
        path = get_cost_catalog_path(data_dir)
        _atomic_write_json(path, catalog)
        return path


def _normalize_date_iso(date_str: Optional[str]) -> str:
    if not date_str:
        return get_now_ist().strftime("%Y-%m-%d")
    s = str(date_str).strip()
    for fmt in ("%Y-%m-%d", "%d-%b-%Y", "%d-%m-%Y", "%d/%m/%Y", "%Y%m%d"):
        try:
            return datetime.strptime(s, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    return get_now_ist().strftime("%Y-%m-%d")


def upsert_print_indent_lines(
    catalog: Dict[str, Any],
    lines: List[Dict[str, Any]],
    indent_number: str = "",
    indent_date: str = "",
    source: str = "printindent",
    brand_aliases: Optional[Dict[str, str]] = None,
) -> int:
    """
    Merges parsed printindent lines into `catalog` in-place.
    Tracks price_history whenever Basic/btl or MRP/btl changes by >= ₹0.50.
    Returns count of SKUs upserted.
    """
    if not lines:
        return 0

    skus = catalog.setdefault("skus", {})
    bc_index = catalog.setdefault("brand_code_index", {})
    obs_date = _normalize_date_iso(indent_date)
    count = 0

    for ln in lines:
        prod_name = str(ln.get("Product Name") or ln.get("product_name") or "").strip()
        size_ml = normalize_size(ln.get("Size") or ln.get("size_ml") or "")
        if not prod_name:
            continue

        basic_btl = round(float(ln.get("Basic Per Bottle") or ln.get("basic_per_bottle") or 0.0), 2)
        mrp_btl = round(float(ln.get("Unit MRP") or ln.get("mrp_per_bottle") or 0.0), 2)
        if basic_btl <= 0 and mrp_btl <= 0:
            continue

        bpc = int(ln.get("bpc") or get_bpc_fallback(ln.get("Pack Size") or "", size_ml, ln.get("Category") or ""))
        if bpc <= 0:
            bpc = 12
        pack_size = str(ln.get("Pack Size") or ln.get("pack_size") or (f"{size_ml}/{bpc}" if size_ml else "")).strip()
        sku_key = ln.get("sku_key") or make_sku_cost_key(prod_name, size_ml)
        if not sku_key:
            continue

        brand_code = str(ln.get("brand_code") or ln.get("Brand Code") or "").strip()
        excise_cat = str(ln.get("Excise Category") or ln.get("excise_category") or "").strip()
        prod_type = str(ln.get("Product Type") or ln.get("product_type") or "").strip()
        size_code = str(ln.get("Size Code") or ln.get("size_code") or "").strip()
        pack_type = str(ln.get("Pack Type") or ln.get("pack_type") or "").strip()
        category = str(ln.get("Category") or ln.get("category") or "").strip().upper()
        if category not in ("IMFL", "BEER", "CS"):
            category = classify_cost_category(prod_name, excise_cat)

        _, canonical_brand = resolve_canonical_brand(prod_name, brand_aliases or {})

        ad_val_btl = round(float(ln.get("Ad Valorem Per Bottle") or ln.get("ad_valorem_per_bottle") or 0.0), 2)
        vat_btl = round(float(ln.get("VAT Per Bottle") or ln.get("vat_per_bottle") or 0.0), 2)
        tpf_btl = round(float(ln.get("TPF Per Bottle") or ln.get("tpf_per_bottle") or 0.0), 2)
        tax_btl = round(ad_val_btl + vat_btl + tpf_btl, 2)
        landed_btl = round(basic_btl + tax_btl, 2)

        basic_case = round(basic_btl * bpc, 2)
        ad_val_case = round(ad_val_btl * bpc, 2)
        vat_case = round(vat_btl * bpc, 2)
        tpf_case = round(tpf_btl * bpc, 2)
        tax_case = round(tax_btl * bpc, 2)
        landed_case = round(landed_btl * bpc, 2)
        mrp_case = round(mrp_btl * bpc, 2)
        margin_btl = round(mrp_btl - landed_btl, 2) if (mrp_btl > 0 and landed_btl > 0) else 0.0
        margin_pct = round((margin_btl / mrp_btl) * 100.0, 1) if (mrp_btl > 0 and landed_btl > 0) else 0.0

        prev = skus.get(sku_key)
        history = list((prev or {}).get("price_history") or [])
        # Drop any legacy corrupted CS line-total MRP points (e.g. > 4.5x landed) from history
        if landed_btl > 0:
            history = [
                h for h in history
                if float(h.get("mrp_per_bottle") or 0) <= max(landed_btl * 4.5, 5000.0)
            ]
        obs_count = int((prev or {}).get("observations_count") or 0) + 1

        # Record initial or changed price point into price_history
        if not history:
            history.append({
                "date": obs_date,
                "basic_per_bottle": basic_btl,
                "mrp_per_bottle": mrp_btl,
                "indent_number": indent_number or str(ln.get("indent_number") or ""),
            })
        else:
            last_h = history[-1]
            basic_changed = abs(float(last_h.get("basic_per_bottle") or 0) - basic_btl) >= 0.50
            mrp_changed = abs(float(last_h.get("mrp_per_bottle") or 0) - mrp_btl) >= 0.50
            if basic_changed or mrp_changed:
                history.append({
                    "date": obs_date,
                    "basic_per_bottle": basic_btl,
                    "mrp_per_bottle": mrp_btl,
                    "indent_number": indent_number or str(ln.get("indent_number") or ""),
                })
                history = history[-25:]

        # Keep newer observation if incoming is older than existing (still records history)
        prev_date = str((prev or {}).get("last_seen_date") or "")
        should_update_current = (not prev) or (obs_date >= prev_date) or (source == "manual")

        if should_update_current:
            skus[sku_key] = {
                "sku_key": sku_key,
                "brand_code": brand_code or (prev or {}).get("brand_code", ""),
                "product_name": prod_name,
                "canonical_brand": canonical_brand or prod_name,
                "category": category,
                "excise_category": excise_cat or (prev or {}).get("excise_category", ""),
                "product_type": prod_type or (prev or {}).get("product_type", ""),
                "size_code": size_code or (prev or {}).get("size_code", ""),
                "pack_type": pack_type or (prev or {}).get("pack_type", ""),
                "size_ml": size_ml,
                "bpc": bpc,
                "pack_size": pack_size,
                "basic_per_bottle": basic_btl,
                "basic_per_case": basic_case,
                "ad_valorem_per_bottle": ad_val_btl,
                "ad_valorem_per_case": ad_val_case,
                "vat_per_bottle": vat_btl,
                "vat_per_case": vat_case,
                "tpf_per_bottle": tpf_btl,
                "tpf_per_case": tpf_case,
                "total_tax_per_bottle": tax_btl,
                "total_tax_per_case": tax_case,
                "landed_per_bottle": landed_btl,
                "landed_per_case": landed_case,
                "mrp_per_bottle": mrp_btl,
                "mrp_per_case": mrp_case,
                "retail_margin_per_bottle": margin_btl,
                "retail_margin_pct": margin_pct,
                "last_seen_date": obs_date,
                "last_indent_number": indent_number or str(ln.get("indent_number") or (prev or {}).get("last_indent_number", "")),
                "observations_count": obs_count,
                "source": source,
                "price_history": history,
            }
        else:
            prev["observations_count"] = obs_count
            prev["price_history"] = history
            if brand_code and not prev.get("brand_code"):
                prev["brand_code"] = brand_code

        if brand_code:
            bc_index[brand_code] = sku_key
        count += 1

    return count


def merge_catalogs(base_catalog: Dict[str, Any], incoming_catalog: Dict[str, Any], brand_aliases: Optional[Dict[str, str]] = None) -> int:
    """Safely merges an uploaded/remote cost catalog into base_catalog without dropping existing SKUs."""
    incoming_skus = (incoming_catalog or {}).get("skus") or {}
    if not isinstance(incoming_skus, dict):
        return 0
    lines = []
    for _, item in incoming_skus.items():
        if isinstance(item, dict):
            lines.append(item)
    return upsert_print_indent_lines(
        base_catalog,
        lines,
        source="printindent",
        brand_aliases=brand_aliases,
    )


def lookup_sku_cost(
    catalog: Optional[Dict[str, Any]],
    product_name: Any,
    size_val: Any = "",
    brand_code: Any = "",
    brand_aliases: Optional[Dict[str, str]] = None,
) -> Optional[Dict[str, Any]]:
    """
    Fast multi-tier SKU cost lookup:
      1. Exact Brand Code match (authoritative portal ID)
      2. Exact normalized '{BRAND}_{SIZE_ML}' match
      3. Canonical Brand Alias + '{SIZE_ML}' match (handles backtick typos & Tuborg/Carlsberg renames)
      4. Single-size brand key match if size omitted
    """
    if not catalog or not isinstance(catalog.get("skus"), dict):
        return None
    skus = catalog["skus"]
    if not skus:
        return None

    bc = str(brand_code or "").strip()
    if bc:
        bc_key = (catalog.get("brand_code_index") or {}).get(bc)
        if bc_key and bc_key in skus:
            return skus[bc_key]

    skey = normalize_size(size_val)
    raw_key = make_sku_cost_key(product_name, skey)
    if raw_key and raw_key in skus:
        return skus[raw_key]

    # Try canonical alias key (e.g. backtick typo or price-revision brand name)
    if product_name:
        ckey, canonical_name = resolve_canonical_brand(str(product_name), brand_aliases or {})
        cand_keys = []
        if ckey:
            cand_keys.append(f"{ckey}_{skey}" if skey else ckey)
        if canonical_name:
            cn_key = normalize_brand_key(canonical_name)
            if cn_key:
                cand_keys.append(f"{cn_key}_{skey}" if skey else cn_key)
        for ck in cand_keys:
            if ck in skus:
                return skus[ck]

        # Match any catalog entry sharing canonical_brand + size_ml
        if canonical_name and skey:
            cn_upper = canonical_name.strip().upper()
            for item in skus.values():
                if item.get("size_ml") == skey and str(item.get("canonical_brand") or "").strip().upper() == cn_upper:
                    return item

    return None


def enrich_record_with_costs(
    rec: Dict[str, Any],
    catalog: Optional[Dict[str, Any]],
    brand_aliases: Optional[Dict[str, str]] = None,
) -> Dict[str, Any]:
    """
    Computes authoritative Bond Basic, Excise Taxes, and Retail MRP for any permit record
    in memory WITHOUT modifying historical backup files on disk.
    Prefers per-record scraped `printindent` values when present; falls back to `sku_cost_catalog`.
    """
    try:
        cases = float(rec.get("Cases") or 0)
        bottles = float(rec.get("Bottles") or 0)
    except (ValueError, TypeError):
        cases, bottles = 0.0, 0.0

    size_val = rec.get("Size") or rec.get("Pack Size") or ""
    bpc = get_bpc_fallback(rec.get("Pack Size"), rec.get("Size"), rec.get("Category"))
    if bpc <= 0:
        bpc = 12
    total_bottles = cases * bpc + bottles

    # 1. Exact per-record printindent cost already scraped on this record
    rec_basic_total = float(rec.get("Basic Amount") or 0.0)
    rec_basic_btl = float(rec.get("Basic Per Bottle") or 0.0)
    rec_unit_mrp = float(rec.get("Unit MRP") or 0.0)
    rec_true_mrp = float(rec.get("True Total MRP") or 0.0)

    if rec_basic_total > 0 or rec_basic_btl > 0 or rec_unit_mrp > 0:
        if rec_basic_btl <= 0 and rec_basic_total > 0 and total_bottles > 0:
            rec_basic_btl = round(rec_basic_total / total_bottles, 2)
        if rec_basic_total <= 0 and rec_basic_btl > 0 and total_bottles > 0:
            rec_basic_total = round(rec_basic_btl * total_bottles, 2)
        if rec_unit_mrp <= 0 and rec_true_mrp > 0 and total_bottles > 0:
            rec_unit_mrp = round(rec_true_mrp / total_bottles, 2)
        if rec_true_mrp <= 0 and rec_unit_mrp > 0 and total_bottles > 0:
            rec_true_mrp = round(rec_unit_mrp * total_bottles, 2)

        ad_val = float(rec.get("Ad Valorem Levy") or 0.0)
        vat = float(rec.get("VAT Amount") or 0.0)
        tpf = float(rec.get("TPF Amount") or 0.0)
        tot_tax = round(ad_val + vat + tpf, 2)
        return {
            "has_cost": True,
            "cost_source": "printindent_exact",
            "brand_code": str(rec.get("Brand Code") or ""),
            "bpc": bpc,
            "total_bottles": total_bottles,
            "basic_per_bottle": round(rec_basic_btl, 2),
            "basic_per_case": round(rec_basic_btl * bpc, 2),
            "basic_total": round(rec_basic_total, 2),
            "ad_valorem_total": round(ad_val, 2),
            "vat_total": round(vat, 2),
            "tpf_total": round(tpf, 2),
            "total_tax": tot_tax,
            "mrp_per_bottle": round(rec_unit_mrp, 2),
            "mrp_per_case": round(rec_unit_mrp * bpc, 2),
            "true_mrp_total": round(rec_true_mrp, 2),
        }

    # 2. Dynamic read-time enrichment from authoritative sku_cost_catalog
    entry = lookup_sku_cost(
        catalog,
        rec.get("Product Name"),
        size_val=size_val,
        brand_code=rec.get("Brand Code"),
        brand_aliases=brand_aliases,
    )
    if entry:
        ebpc = int(entry.get("bpc") or bpc) or bpc
        tot_b = cases * ebpc + bottles
        b_btl = float(entry.get("basic_per_bottle") or 0.0)
        av_btl = float(entry.get("ad_valorem_per_bottle") or 0.0)
        v_btl = float(entry.get("vat_per_bottle") or 0.0)
        t_btl = float(entry.get("tpf_per_bottle") or 0.0)
        m_btl = float(entry.get("mrp_per_bottle") or 0.0)

        basic_tot = round(b_btl * tot_b, 2)
        av_tot = round(av_btl * tot_b, 2)
        v_tot = round(v_btl * tot_b, 2)
        t_tot = round(t_btl * tot_b, 2)
        tax_tot = round(av_tot + v_tot + t_tot, 2)
        mrp_tot = round(m_btl * tot_b, 2)

        return {
            "has_cost": True,
            "cost_source": "catalog",
            "brand_code": str(entry.get("brand_code") or ""),
            "bpc": ebpc,
            "total_bottles": tot_b,
            "basic_per_bottle": round(b_btl, 2),
            "basic_per_case": round(b_btl * ebpc, 2),
            "basic_total": basic_tot,
            "ad_valorem_total": av_tot,
            "vat_total": v_tot,
            "tpf_total": t_tot,
            "total_tax": tax_tot,
            "mrp_per_bottle": round(m_btl, 2),
            "mrp_per_case": round(m_btl * ebpc, 2),
            "true_mrp_total": mrp_tot,
        }

    return {
        "has_cost": False,
        "cost_source": "unpriced",
        "brand_code": str(rec.get("Brand Code") or ""),
        "bpc": bpc,
        "total_bottles": total_bottles,
        "basic_per_bottle": 0.0,
        "basic_per_case": 0.0,
        "basic_total": 0.0,
        "ad_valorem_total": 0.0,
        "vat_total": 0.0,
        "tpf_total": 0.0,
        "total_tax": 0.0,
        "mrp_per_bottle": 0.0,
        "mrp_per_case": 0.0,
        "true_mrp_total": 0.0,
    }
