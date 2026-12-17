#!/usr/bin/env python3
"""
Decoupled GitHub Data-Store Synchronization Engine for PermTrack.

Allows GitHub Actions scheduled scraper runs to read/write permit backups
directly to an orphan `data-store` branch in GitHub WITHOUT ever waking Fly.io.
Fly.io pulls only changed files incrementally on VM boot or on-demand portal Refresh.
"""

import os
import sys
import json
import glob
import time
import hashlib
import tempfile
import threading
from datetime import datetime, timezone, timedelta
from typing import Dict, Any, List, Optional

import requests

IST = timezone(timedelta(hours=5, minutes=30))
DEFAULT_REPO = "Grcyberdev/permtrack"
DEFAULT_BRANCH = "data-store"
MANIFEST_FILENAME = "manifest.json"
STATE_FILENAME = ".datastore_state.json"

_SYNC_LOCK = threading.Lock()
_LAST_CHECK_TS: float = 0.0
_LAST_MANIFEST_ETAG: Optional[str] = None


def _sha256_file(filepath: str) -> str:
    h = hashlib.sha256()
    with open(filepath, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _extract_date_key(filename: str) -> Optional[str]:
    base = os.path.basename(filename)
    parts = base.split("_")
    if len(parts) >= 3 and len(parts[2]) == 8 and parts[2].isdigit():
        return parts[2]
    return None


def build_manifest(data_dir: str, keep_days: int = 35, prune_older: bool = False) -> Dict[str, Any]:
    """
    Builds manifest.json indexing recent backup_permits_*.json files in `data_dir`.
    If `prune_older=True`, removes date backup files older than `keep_days` from `data_dir`
    (used in CI staging dir before pushing to the orphan `data-store` branch so it stays compact).
    """
    os.makedirs(data_dir, exist_ok=True)
    cutoff_key = (datetime.now(IST) - timedelta(days=keep_days)).strftime("%Y%m%d")

    files_meta: Dict[str, Dict[str, Any]] = {}
    max_mtime = 0.0

    for fp in sorted(glob.glob(os.path.join(data_dir, "backup_permits_*.json"))):
        base = os.path.basename(fp)
        dk = _extract_date_key(base)
        if dk and dk < cutoff_key:
            if prune_older:
                try:
                    os.remove(fp)
                except Exception:
                    pass
            continue
        try:
            st = os.stat(fp)
            if st.st_size == 0:
                continue
            sha = _sha256_file(fp)
            files_meta[base] = {
                "sha256": sha,
                "size": st.st_size,
                "mtime": round(st.st_mtime, 3),
            }
            if st.st_mtime > max_mtime:
                max_mtime = st.st_mtime
        except Exception as e:
            print(f"⚠️ Manifest skip {base}: {e}")

    # Also index authoritative SKU Cost Catalog if present (never pruned by date)
    cost_cat_fp = os.path.join(data_dir, "sku_cost_catalog.json")
    if os.path.exists(cost_cat_fp):
        try:
            st = os.stat(cost_cat_fp)
            if st.st_size > 0:
                files_meta["sku_cost_catalog.json"] = {
                    "sha256": _sha256_file(cost_cat_fp),
                    "size": st.st_size,
                    "mtime": round(st.st_mtime, 3),
                }
                if st.st_mtime > max_mtime:
                    max_mtime = st.st_mtime
        except Exception as e:
            print(f"⚠️ Manifest skip sku_cost_catalog.json: {e}")

    now_ts = time.time()
    effective_ts = max_mtime if max_mtime > 0 else now_ts
    dt_ist = datetime.fromtimestamp(effective_ts, tz=IST)

    manifest = {
        "schema_version": 1,
        "updated_at_ts": round(effective_ts, 3),
        "updated_at_iso": dt_ist.isoformat(timespec="seconds"),
        "updated_at_display": dt_ist.strftime("%d %b, %I:%M %p"),
        "file_count": len(files_meta),
        "files": files_meta,
    }

    manifest_path = os.path.join(data_dir, MANIFEST_FILENAME)
    tmp_path = None
    try:
        fd, tmp_path = tempfile.mkstemp(dir=data_dir, prefix=".manifest_", suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(manifest, f, indent=2, sort_keys=True)
        os.replace(tmp_path, manifest_path)
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except Exception:
                pass

    return manifest


def _load_local_state(data_dir: str) -> Dict[str, str]:
    state_path = os.path.join(data_dir, STATE_FILENAME)
    if not os.path.exists(state_path):
        return {}
    try:
        with open(state_path, "r", encoding="utf-8") as f:
            data = json.load(f)
            if isinstance(data, dict):
                return {str(k): str(v) for k, v in data.items()}
    except Exception:
        pass
    return {}


def _save_local_state(data_dir: str, state: Dict[str, str]) -> None:
    state_path = os.path.join(data_dir, STATE_FILENAME)
    tmp_path = None
    try:
        fd, tmp_path = tempfile.mkstemp(dir=data_dir, prefix=".ds_state_", suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f, indent=2, sort_keys=True)
        os.replace(tmp_path, state_path)
    except Exception:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except Exception:
                pass


def sync_from_github_datastore(
    data_dir: str,
    force: bool = False,
    min_interval_sec: int = 45,
    timeout: int = 12,
) -> Dict[str, Any]:
    """
    Incrementally pulls changed permit backup JSONs from the GitHub `data-store` branch
    into `data_dir`. Uses ETag (`If-None-Match`) on `manifest.json` so no-op checks cost ~80ms.
    Never deletes older local historical files in `data_dir`.
    """
    global _LAST_CHECK_TS, _LAST_MANIFEST_ETAG

    if os.environ.get("DISABLE_GITHUB_DATASTORE", "").lower() in ("1", "true", "yes"):
        return {"status": "disabled", "updated_files": []}

    token = (os.environ.get("GITHUB_TOKEN") or "").strip()
    if not token:
        return {"status": "skipped", "reason": "missing_github_token", "updated_files": []}

    repo = (os.environ.get("GITHUB_REPO") or DEFAULT_REPO).strip()
    branch = (os.environ.get("DATA_STORE_BRANCH") or DEFAULT_BRANCH).strip()

    with _SYNC_LOCK:
        now = time.time()
        if not force and (now - _LAST_CHECK_TS) < min_interval_sec:
            return {"status": "throttled", "updated_files": []}

        os.makedirs(data_dir, exist_ok=True)
        base_headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github.raw+json",
            "X-GitHub-Api-Version": "2022-11-28",
        }

        manifest_url = f"https://api.github.com/repos/{repo}/contents/{MANIFEST_FILENAME}?ref={branch}"
        manifest_headers = dict(base_headers)
        if _LAST_MANIFEST_ETAG and not force:
            manifest_headers["If-None-Match"] = _LAST_MANIFEST_ETAG

        try:
            resp = requests.get(manifest_url, headers=manifest_headers, timeout=timeout)
        except Exception as e:
            return {"status": "error", "error": f"manifest fetch failed: {e}", "updated_files": []}

        _LAST_CHECK_TS = time.time()

        if resp.status_code == 304:
            return {"status": "up_to_date", "updated_files": []}
        if resp.status_code == 404:
            return {"status": "not_initialized", "updated_files": []}
        if resp.status_code != 200:
            return {
                "status": "error",
                "error": f"manifest HTTP {resp.status_code}",
                "updated_files": [],
            }

        etag = resp.headers.get("ETag")
        if etag:
            _LAST_MANIFEST_ETAG = etag

        try:
            manifest = resp.json()
        except Exception as e:
            return {"status": "error", "error": f"invalid manifest JSON: {e}", "updated_files": []}

        remote_files = manifest.get("files") or {}
        if not isinstance(remote_files, dict):
            return {"status": "error", "error": "malformed manifest files map", "updated_files": []}

        local_state = _load_local_state(data_dir)
        updated_files: List[str] = []

        for fname, fmeta in remote_files.items():
            # Strictly restrict to safe permit backup filenames and sku_cost_catalog.json
            is_backup = fname.startswith("backup_permits_") and fname.endswith(".json")
            is_cost_cat = (fname == "sku_cost_catalog.json")
            if not ((is_backup or is_cost_cat) and "/" not in fname and "\\" not in fname):
                continue
            remote_sha = str(fmeta.get("sha256") or "")
            remote_mtime = float(fmeta.get("mtime") or 0.0)
            dest_path = os.path.join(data_dir, fname)

            needs_download = False
            if not os.path.exists(dest_path):
                needs_download = True
            elif local_state.get(fname) != remote_sha:
                # Verify actual disk sha once before downloading (avoids re-downloading seeded files)
                try:
                    disk_sha = _sha256_file(dest_path)
                    if disk_sha == remote_sha:
                        local_state[fname] = remote_sha
                        if remote_mtime > 0:
                            try:
                                os.utime(dest_path, (remote_mtime, remote_mtime))
                            except Exception:
                                pass
                    else:
                        needs_download = True
                except Exception:
                    needs_download = True

            if not needs_download:
                continue

            # Use GitHub Contents API first for compact files like sku_cost_catalog.json (zero CDN lag);
            # use raw.githubusercontent.com first for large >1MB permit backups.
            raw_url = f"https://raw.githubusercontent.com/{repo}/{branch}/{fname}"
            raw_headers = {"Authorization": f"Bearer {token}"}
            file_url = f"https://api.github.com/repos/{repo}/contents/{fname}?ref={branch}"
            try:
                if fname == "sku_cost_catalog.json":
                    f_resp = requests.get(file_url, headers=base_headers, timeout=max(timeout, 25))
                    if f_resp.status_code != 200:
                        f_resp = requests.get(raw_url, headers=raw_headers, timeout=max(timeout, 25))
                else:
                    f_resp = requests.get(raw_url, headers=raw_headers, timeout=max(timeout, 25))
                    if f_resp.status_code != 200:
                        f_resp = requests.get(file_url, headers=base_headers, timeout=max(timeout, 25))
                if f_resp.status_code != 200:
                    print(f"⚠️ Datastore download failed for {fname}: HTTP {f_resp.status_code}")
                    continue
                raw_bytes = f_resp.content
                # Validate JSON integrity before replacing live file
                json.loads(raw_bytes.decode("utf-8"))

                tmp_path = None
                try:
                    fd, tmp_path = tempfile.mkstemp(dir=data_dir, prefix=f".{fname}_", suffix=".tmp")
                    with os.fdopen(fd, "wb") as tf:
                        tf.write(raw_bytes)
                    os.replace(tmp_path, dest_path)
                finally:
                    if tmp_path and os.path.exists(tmp_path):
                        try:
                            os.remove(tmp_path)
                        except Exception:
                            pass

                if remote_mtime > 0:
                    try:
                        os.utime(dest_path, (remote_mtime, remote_mtime))
                    except Exception:
                        pass

                local_state[fname] = remote_sha or hashlib.sha256(raw_bytes).hexdigest()
                updated_files.append(fname)
            except Exception as e:
                print(f"⚠️ Error syncing {fname} from GitHub data-store: {e}")

        _save_local_state(data_dir, local_state)

        if updated_files:
            print(f"☁️ Synced {len(updated_files)} updated file(s) from GitHub data-store: {', '.join(updated_files)}")

        return {
            "status": "synced",
            "updated_files": updated_files,
            "manifest_updated_ts": manifest.get("updated_at_ts"),
            "manifest_updated_iso": manifest.get("updated_at_iso"),
        }


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "build-manifest":
        target_dir = sys.argv[2]
        prune = "--prune" in sys.argv[3:]
        m = build_manifest(target_dir, keep_days=35, prune_older=prune)
        print(f"✅ Built {MANIFEST_FILENAME}: {m['file_count']} files, updated_at={m['updated_at_iso']}")
    else:
        print("Usage: python scripts/datastore_sync.py build-manifest <data_dir> [--prune]")
        sys.exit(1)
