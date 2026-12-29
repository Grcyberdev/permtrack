import os
import sys
import json
import tempfile
from unittest.mock import patch

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PROJECT_ROOT)
sys.path.insert(0, os.path.join(PROJECT_ROOT, "scripts"))

import cost_catalog as cc


SCREENSHOT_1_MATRIX = [
    [
        "S. No", "Brand Code", "Product Description", "Category", "Product Type",
        "Size Code", "Pack Quantity / Size In ml", "Pack Type",
        "Indented Quantity Cases", "Indented Quantity Bottles",
        "Modified Quantity Cases", "Modified Quantity Bottles",
        "Basic (Rs)", "Ad valorem Levy (Rs)", "VAT Amount(R s)",
        "TPF Amount(R s)", "MRP( Rs)", "Total MRP(Rs)",
    ],
    [
        "1", "1534", "CHERRAPUNJI EASTERN CRAFT GIN", "Classic Premium Brand", "Import",
        "QQ", "12 / 750 ml", "S", "0", "3", "0", "3",
        "3839.6\n4", "2148.30", "1790.25", "60.00", "3100.0\n0", "9300.00",
    ],
    [
        "2", "1816", "CHERRAPUNJI EASTERN CRAFT GIN WITH SOHIONG BERRIES", "Classic Premium Brand", "Import",
        "QQ", "12 / 750 ml", "S", "0", "3", "0", "3",
        "4554.3\n9", "2564.10", "2136.75", "60.00", "3700.0\n0", "11100.00",
    ],
    [
        "3", "1289", "ROYAL RANTHAMBORE HERITAGE COLLECTION ROYAL CRAFTED RESERVE WHISKY", "Classic Premium Brand", "Import",
        "QQ", "12 / 750 ml", "G", "0", "6", "0", "6",
        "4275.3\n6", "3180.00", "2148.30", "120.00", "1860.0\n0", "11160.00",
    ],
    [
        "IMFL: 12 BEER: 0", "", "", "", "", "", "", "", "", "", "Total Bottles 12", "",
        "12669.\n39", "7892.4", "6075.3", "240", "", "31560",
    ],
]


def test_parse_print_indent_exact_screenshot_math_and_wrapped_numbers():
    parsed = cc.parse_print_indent_table_rows(
        SCREENSHOT_1_MATRIX,
        bond_type="IMFL",
        indent_number="IND2026DEPOLD309780187",
        indent_date="15-Dec-2026",
    )
    assert len(parsed) == 3

    r1, r2, r3 = parsed
    # Cherrapunji Eastern Craft Gin: 3839.64 / 3 = 1279.88 per bottle, 15358.56 per case
    assert r1["brand_code"] == "1534"
    assert r1["bpc"] == 12 and r1["Size"] == "750" and r1["Pack Size"] == "750/12"
    assert r1["Total Bottles"] == 3
    assert r1["Basic Amount"] == 3839.64
    assert r1["Basic Per Bottle"] == 1279.88
    assert r1["Basic Per Case"] == 15358.56
    assert r1["Ad Valorem Per Bottle"] == 716.10
    assert r1["VAT Per Bottle"] == 596.75
    assert r1["TPF Per Bottle"] == 20.00
    assert r1["Landed Per Bottle"] == 2612.73
    assert r1["Unit MRP"] == 3100.0
    assert r1["True Total MRP"] == 9300.0
    assert r1["MRP Per Case"] == 37200.0
    assert r1["verified_math"] is True

    # Cherrapunji Sohiong Berries: 4554.39 / 3 = 1518.13 per bottle
    assert r2["brand_code"] == "1816"
    assert r2["Basic Per Bottle"] == 1518.13
    assert r2["Unit MRP"] == 3700.0
    assert r2["verified_math"] is True

    # Royal Ranthambore: 4275.36 / 6 = 712.56 per bottle
    assert r3["brand_code"] == "1289"
    assert r3["Total Bottles"] == 6
    assert r3["Basic Per Bottle"] == 712.56
    assert r3["Basic Per Case"] == 8550.72
    assert r3["Unit MRP"] == 1860.0
    assert r3["verified_math"] is True


def test_parse_mixed_cases_and_modified_quantity_precedence():
    rows = [
        SCREENSHOT_1_MATRIX[0],
        # Indented 5 cs, Modified to 2 cs + 3 btls = 27 bottles of 12/750ml
        [
            "1", "2001", "TUBORG STRONG BEER", "Strong Beer", "Domestic",
            "BB", "12 / 650 ml", "G", "5", "0", "2", "3",
            "1890.00", "540.00", "405.00", "54.00", "145.00", "3915.00",
        ],
    ]
    parsed = cc.parse_print_indent_table_rows(rows, bond_type="IMFL")
    assert len(parsed) == 1
    row = parsed[0]
    assert row["Category"] == "BEER"
    assert row["Total Bottles"] == 27
    assert row["Basic Per Bottle"] == 70.00
    assert row["Basic Per Case"] == 840.00
    assert row["Unit MRP"] == 145.00
    assert row["verified_math"] is True


def test_parse_cs_single_total_mrp_column():
    """CS printindent exposes a single MRP column holding line total MRP (e.g. 84,000 for 1,400 btls @ Rs 60)."""
    cs_headers = [
        "S. No", "Brand Code", "Product Description", "Category", "Product Type",
        "Size Code", "Pack Quantity / Size In ml", "Pack Type",
        "Indented Quantity Cases", "Indented Quantity Bottles",
        "Modified Quantity Cases", "Modified Quantity Bottles",
        "Basic (Rs)", "Ad valorem Levy (Rs)", "VAT Amount(Rs)",
        "TPF Amount(Rs)", "MRP(Rs)"
    ]
    rows = [
        cs_headers,
        ["1", "0958", "MASTI", "Country Spirit", "Domestic", "600", "20 / 600 ml", "G", "70", "0", "70", "0", "36680.00", "20000.00", "12466.00", "1400.00", "84000.00"],
        ["2", "0960", "MASTI NO. 1", "Country Spirit", "Domestic", "300", "40 / 300 ml", "G", "2", "0", "2", "0", "1222.40", "680.00", "402.40", "80.00", "2800.00"],
    ]
    parsed = cc.parse_print_indent_table_rows(rows, bond_type="CS")
    assert len(parsed) == 2
    assert parsed[0]["Category"] == "CS"
    assert parsed[0]["Basic Per Bottle"] == 26.20
    assert parsed[0]["Unit MRP"] == 60.00
    assert parsed[0]["True Total MRP"] == 84000.00
    assert parsed[1]["Basic Per Bottle"] == 15.28
    assert parsed[1]["Unit MRP"] == 35.00
    assert parsed[1]["True Total MRP"] == 2800.00


def test_catalog_persistence_price_history_and_read_time_enrichment():
    with tempfile.TemporaryDirectory() as tmp_dir:
        cat = cc._empty_catalog()
        parsed = cc.parse_print_indent_table_rows(SCREENSHOT_1_MATRIX, bond_type="IMFL", indent_number="IND1", indent_date="15-Dec-2026")
        assert cc.upsert_print_indent_lines(cat, parsed, indent_number="IND1", indent_date="15-Dec-2026") == 3

        # Simulate price revision next day on 1534
        revised = [dict(parsed[0], **{"Basic Per Bottle": 1350.00, "Unit MRP": 3250.00})]
        cc.upsert_print_indent_lines(cat, revised, indent_number="IND2", indent_date="16-Dec-2026")

        cc.save_cost_catalog(tmp_dir, cat)
        reloaded = cc.load_cost_catalog(tmp_dir)
        entry = cc.lookup_sku_cost(reloaded, "CHERRAPUNJI EASTERN CRAFT GIN", size_val="750")
        assert entry is not None
        assert entry["basic_per_bottle"] == 1350.00
        assert entry["mrp_per_bottle"] == 3250.00
        assert len(entry["price_history"]) == 2
        assert entry["price_history"][0]["basic_per_bottle"] == 1279.88
        assert entry["price_history"][1]["basic_per_bottle"] == 1350.00

        # Lookup by Brand Code alone
        by_code = cc.lookup_sku_cost(reloaded, "Different Spelling", size_val="750", brand_code="1816")
        assert by_code is not None and by_code["basic_per_bottle"] == 1518.13

        # Read-time enrichment on a historical backup record (never mutates original rec)
        hist_rec = {
            "Product Name": "ROYAL RANTHAMBORE HERITAGE COLLECTION ROYAL CRAFTED RESERVE WHISKY",
            "Size": "750",
            "Pack Size": "750/12",
            "Cases": 1,
            "Bottles": 2,
            "Total MRP": 20000.0,
        }
        enriched = cc.enrich_record_with_costs(hist_rec, reloaded)
        assert enriched["has_cost"] is True
        assert enriched["cost_source"] == "catalog"
        assert enriched["total_bottles"] == 14
        assert enriched["basic_per_bottle"] == 712.56
        assert enriched["basic_total"] == round(712.56 * 14, 2)
        assert enriched["true_mrp_total"] == round(1860.0 * 14, 2)
        assert "Basic Amount" not in hist_rec  # Original dict untouched


def test_cost_catalog_api_endpoints_and_bottle_divider():
    from fastapi.testclient import TestClient
    import app as app_mod

    with tempfile.TemporaryDirectory() as tmp_dir:
        # Seed a realistic backup file so the 30-day volume & unpriced SKU scan is exercised too
        sample_backup = [
            {
                "Status": "COMPLETED",
                "Bond Type": "IMFL",
                "Indent Number": "IND2026DEPOLD309780187",
                "Product Name": "CHERRAPUNJI EASTERN CRAFT GIN",
                "Size": "750",
                "Pack Size": "750/12",
                "Cases": 0,
                "Bottles": 3,
                "Total MRP": 8230.20,
            },
            {
                "Status": "COMPLETED",
                "Bond Type": "IMFL",
                "Indent Number": "IND2026DEPOLD309780999",
                "Product Name": "KINGFISHER ORIGINAL STRONG BEER",
                "Size": "650",
                "Pack Size": "650/12",
                "Cases": 10,
                "Bottles": 0,
                "Total MRP": 13866.50,
            },
        ]
        with open(os.path.join(tmp_dir, "backup_permits_20261215_000000.json"), "w", encoding="utf-8") as bf:
            json.dump(sample_backup, bf)

        with patch.object(app_mod.automation_utils, "get_data_dir", return_value=tmp_dir), \
             patch.object(app_mod.auth, "get_current_user", return_value={"username": "admin", "name": "Admin", "role": "admin"}):
            app_mod._COST_CATALOG_CACHE["mtime"] = -1.0
            client = TestClient(app_mod.app)

            # 1. Save SKU via total Basic + bottles_count auto-divider (3839.64 / 3 = 1279.88)
            r_save = client.post("/api/cost-catalog/item", json={
                "product_name": "CHERRAPUNJI EASTERN CRAFT GIN",
                "brand_code": "1534",
                "category": "IMFL",
                "size_ml": "750",
                "bpc": 12,
                "bottles_count": 3,
                "basic_total": 3839.64,
                "ad_valorem_total": 2148.30,
                "vat_total": 1790.25,
                "tpf_total": 60.00,
                "mrp_per_bottle": 3100.00,
                "product_type": "Import",
            })
            assert r_save.status_code == 200, r_save.text
            body = r_save.json()
            assert body["item"]["basic_per_bottle"] == 1279.88
            assert body["item"]["basic_per_case"] == 15358.56
            assert body["item"]["mrp_per_bottle"] == 3100.00

            # 2. Fetch full catalog via GET /api/cost-catalog
            r_get = client.get("/api/cost-catalog")
            assert r_get.status_code == 200
            data = r_get.json()
            assert data["summary"]["total_skus"] >= 1
            found = next((x for x in data["items"] if x["brand_code"] == "1534"), None)
            assert found is not None and found["basic_per_bottle"] == 1279.88


def test_merge_catalogs_preserves_dates_and_cleans_price_history():
    """merge_catalogs must preserve real last_seen_date/last_indent_number and sort/dedup price_history chronologically."""
    base = {
        "schema_version": 1,
        "skus": {
            "ARAUCOMERLOTREDWINE_750": {
                "sku_key": "ARAUCOMERLOTREDWINE_750",
                "brand_code": "1901",
                "product_name": "ARAUCO MERLOT RED WINE",
                "canonical_brand": "ARAUCO MERLOT RED WINE",
                "category": "IMFL",
                "size_ml": "750",
                "bpc": 12,
                "pack_size": "750/12",
                "basic_per_bottle": 921.67,
                "landed_per_bottle": 1250.0,
                "mrp_per_bottle": 1500.0,
                "last_seen_date": "2026-12-17",
                "last_indent_number": "IND_NEW",
                "observations_count": 3,
                "source": "printindent",
                "price_history": [
                    {"date": "2026-12-17", "basic_per_bottle": 921.67, "mrp_per_bottle": 1500.0, "indent_number": ""},
                    {"date": "2026-12-05", "basic_per_bottle": 853.17, "mrp_per_bottle": 1400.0, "indent_number": "IND_OLD"},
                    {"date": "2026-12-18", "basic_per_bottle": 921.67, "mrp_per_bottle": 1500.0, "indent_number": ""},
                ],
            }
        },
        "brand_code_index": {"1901": "ARAUCOMERLOTREDWINE_750"},
    }
    incoming = {
        "schema_version": 1,
        "skus": {
            "ARAUCOMERLOTREDWINE_750": {
                "sku_key": "ARAUCOMERLOTREDWINE_750",
                "brand_code": "1901",
                "product_name": "ARAUCO MERLOT RED WINE",
                "category": "IMFL",
                "size_ml": "750",
                "bpc": 12,
                "pack_size": "750/12",
                "basic_per_bottle": 853.17,
                "landed_per_bottle": 1150.0,
                "mrp_per_bottle": 1400.0,
                "last_seen_date": "2026-12-05",
                "last_indent_number": "IND_OLD",
                "observations_count": 1,
                "source": "printindent",
                "price_history": [
                    {"date": "2026-12-05", "basic_per_bottle": 853.17, "mrp_per_bottle": 1400.0, "indent_number": "IND_OLD"},
                ],
            }
        },
        "brand_code_index": {"1901": "ARAUCOMERLOTREDWINE_750"},
    }
    cc.merge_catalogs(base, incoming)
    item = base["skus"]["ARAUCOMERLOTREDWINE_750"]
    # Newer date (2026-12-17) and its real indent number must remain untouched (not stamped with today)
    assert item["last_seen_date"] == "2026-12-17"
    assert item["last_indent_number"] == "IND_NEW"
    assert item["mrp_per_bottle"] == 1500.0
    # History must be chronologically ordered oldest -> newest with synthetic blank duplicate removed
    ph = item["price_history"]
    assert len(ph) == 2
    assert ph[0]["date"] == "2026-12-05" and ph[0]["mrp_per_bottle"] == 1400.0
    assert ph[1]["date"] == "2026-12-17" and ph[1]["mrp_per_bottle"] == 1500.0 and ph[1]["indent_number"] == "IND_NEW"


def test_teachers_blended_sw_alias_lookup():
    """TEACHER'S HIGHLAND CREAM BLENDED SW must match TEACHER'S HIGHLAND CREAM BLENDED SCOTCH WHISKY."""
    aliases = cc.load_brand_aliases_file()
    cat = cc._empty_catalog()
    cc.upsert_print_indent_lines(
        cat,
        [{
            "Product Name": "TEACHER'S HIGHLAND CREAM BLENDED SCOTCH WHISKY",
            "Size": "750",
            "Pack Size": "750/12",
            "bpc": 12,
            "Category": "IMFL",
            "Basic Per Bottle": 780.00,
            "Unit MRP": 2100.00,
        }],
        indent_number="IND_T1",
        indent_date="15-Dec-2026",
        brand_aliases=aliases,
    )
    hit = cc.lookup_sku_cost(
        cat,
        "TEACHER`S HIGHLAND CREAM BLENDED SW",
        size_val="750",
        brand_aliases=aliases,
    )
    assert hit is not None
    assert hit["basic_per_bottle"] == 780.00
    assert hit["mrp_per_bottle"] == 2100.00


def test_2000ml_and_5000ml_and_catalog_bpc_resolution():
    """2000ml -> 6 b/cs, 5000ml -> 2 b/cs, and SKU-specific 750/6 or 700/6 resolve from cost catalog."""
    from automation_utils import get_bottles_per_case
    from reconciler import normalize_pack_size

    assert get_bottles_per_case("2000") == 6
    assert get_bottles_per_case("2000", "2000/12") == 6
    assert get_bottles_per_case("2000", "2000/6") == 6
    assert get_bottles_per_case("5000") == 2
    assert get_bottles_per_case("5000", "5000/12") == 2
    assert normalize_pack_size("2000") == "2000/6"
    assert normalize_pack_size("2000/12", "2000") == "2000/6"
    assert normalize_pack_size("5000/12", "5000") == "5000/2"

    cat = cc._empty_catalog()
    cc.upsert_print_indent_lines(
        cat,
        [
            {
                "Product Name": "COLONEL SCOT BLENDED SCOTCH WHISKY",
                "Size": "2000",
                "Pack Size": "2000/6",
                "bpc": 6,
                "Category": "IMFL",
                "Basic Per Bottle": 2351.35,
                "Unit MRP": 5800.0,
            },
            {
                "Product Name": "CHIVAS REGAL BLENDED SCOTCH WHISKY AGED 18 YRS",
                "Size": "750",
                "Pack Size": "750/6",
                "bpc": 6,
                "Category": "IMFL",
                "Basic Per Bottle": 3200.0,
                "Unit MRP": 7500.0,
            },
            {
                "Product Name": "ROYAL STAG DELUXE WHISKY",
                "Size": "750",
                "Pack Size": "750/12",
                "bpc": 12,
                "Category": "IMFL",
                "Basic Per Bottle": 350.0,
                "Unit MRP": 800.0,
            },
        ],
        indent_number="IND_PACK_1",
        indent_date="28-Dec-2026",
    )

    # Synthetic 2000/12 modal record heals to 2000/6 (bpc=6)
    p1, b1 = cc.resolve_authoritative_pack_and_bpc(
        {"Product Name": "COLONEL SCOT BLENDED SCOTCH WHISKY", "Size": "2000", "Pack Size": "2000/12"},
        cat,
    )
    assert (p1, b1) == ("2000/6", 6)

    # Synthetic 750/12 modal record for a 6-pack whisky heals to 750/6 (bpc=6)
    p2, b2 = cc.resolve_authoritative_pack_and_bpc(
        {"Product Name": "CHIVAS REGAL BLENDED SCOTCH WHISKY AGED 18 YRS", "Size": "750", "Pack Size": "750/12"},
        cat,
    )
    assert (p2, b2) == ("750/6", 6)

    # Standard 750/12 remains 750/12 (bpc=12)
    p3, b3 = cc.resolve_authoritative_pack_and_bpc(
        {"Product Name": "ROYAL STAG DELUXE WHISKY", "Size": "750", "Pack Size": "750/12"},
        cat,
    )
    assert (p3, b3) == ("750/12", 12)
