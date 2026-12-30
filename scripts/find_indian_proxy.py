#!/usr/bin/env python3
"""
Dynamic Indian Proxy Discovery & Pre-Flight Validator
Finds, stability-tests (2 consecutive portal requests), and exports a ranked pool
of working Indian SOCKS5/HTTP/SOCKS4 proxies that can reach the Assam Excise portal.
"""

import sys
import os
import time
import ssl
import random
import subprocess
import urllib.request
import concurrent.futures

PORTAL_URL = "https://stateexcise.assam.gov.in/index.php/site/login"

PROXY_SOURCES = [
    "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/countries/IN/data.txt",
    "https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=8000&country=IN",
    "https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=8000&country=IN&ssl=all&anonymity=all",
    "https://raw.githubusercontent.com/prxchk/proxy-list/main/http.txt",
    "https://raw.githubusercontent.com/prxchk/proxy-list/main/socks5.txt",
]

# Seed candidates mixed into discovery
PRIORITY_SEEDS = [
    "socks4://140.238.243.61:1080",
    "socks5://140.238.243.61:1080",
    "http://103.48.71.166:83",
    "socks4://103.26.10.23:2080",
    "socks4://103.37.82.134:39873",
    "socks4://123.253.124.28:5678",
    "socks4://202.179.88.233:51951",
    "socks5://144.24.111.128:1088",
    "http://139.59.0.200:3128",
    "http://150.107.253.62:1111",
    "http://103.137.85.29:83",
    "http://103.177.235.194:84",
    "http://103.41.97.225:83",
    "http://103.135.70.9:8080",
    "http://103.148.39.10:84",
    "http://203.192.217.6:8080",
]


def check_direct_connectivity():
    print("🔍 Testing direct connectivity to Assam Excise portal...")
    req = urllib.request.Request(
        PORTAL_URL,
        headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}
    )
    ctx = ssl._create_unverified_context()
    try:
        t0 = time.time()
        with urllib.request.urlopen(req, timeout=8, context=ctx) as resp:
            if resp.status == 200:
                print(f"✅ Direct connection to portal succeeded ({time.time() - t0:.2f}s)! No proxy needed.")
                return True
    except Exception as e:
        print(f"⚠️ Direct connection timed out / dropped: {e}")
    return False


def fetch_candidate_proxies():
    candidates = []
    seen = set()
    print("📥 Fetching public Indian proxy candidates...")
    ctx = ssl._create_unverified_context()

    for src in PROXY_SOURCES:
        try:
            req = urllib.request.Request(src, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=6, context=ctx) as r:
                text = r.read().decode("utf-8", errors="ignore")
                for line in text.splitlines():
                    line = line.strip()
                    if not line or line.startswith("#"):
                        continue
                    cleaned = line.replace("https://", "").split()[0].split(",")[0]
                    if not (cleaned.startswith("http://") or cleaned.startswith("socks4://") or cleaned.startswith("socks5://")):
                        cleaned = f"http://{cleaned}"
                    if cleaned not in seen:
                        seen.add(cleaned)
                        candidates.append(cleaned)
        except Exception as e:
            print(f"   ⚠️ Source {src} fetch warning: {e}")

    print(f"📊 Collected {len(candidates)} Indian proxy candidates to test.")
    return candidates


def verify_single_proxy(proxy_url, max_time=7):
    """
    Verifies a proxy by fetching the Assam Excise portal login page via curl.
    Returns (proxy_url, latency_sec) or None.
    """
    cmd = [
        "curl", "-k", "-s", "-L",
        "--connect-timeout", "4",
        "-m", str(max_time),
        "--proxy", proxy_url,
        PORTAL_URL
    ]
    try:
        t0 = time.time()
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=max_time + 1)
        elapsed = time.time() - t0
        body = res.stdout.lower()
        if ("assam" in body or "excise" in body) and ("logincaptcha" in body or "loginform" in body or "username" in body):
            return (proxy_url, elapsed)
    except Exception:
        pass
    return None


def _protocol_penalty(proxy_url):
    # Slightly prefer socks5 & http over socks4 when latencies are close (better HTTPS stability)
    if proxy_url.startswith("socks5://"):
        return 0.0
    if proxy_url.startswith("http://"):
        return 0.2
    return 0.6


def find_working_indian_proxy_pool(max_candidates=250, max_workers=40, pool_size=10, exclude=None):
    """
    Finds and 2-step stability-verifies up to `pool_size` Indian proxies ranked by latency.
    Returns list of proxy URLs sorted best-first.
    """
    exclude_set = set(exclude or ())
    candidates = [p for p in fetch_candidate_proxies() if p not in exclude_set]
    random.shuffle(candidates)

    shuffled_seeds = [p for p in PRIORITY_SEEDS if p not in exclude_set]
    random.shuffle(shuffled_seeds)
    ordered_candidates = shuffled_seeds + [p for p in candidates if p not in PRIORITY_SEEDS]
    test_batch = ordered_candidates[:max_candidates]

    print(f"⚡ Stage 1: Concurrently testing {len(test_batch)} Indian proxies (timeout=7s)...")
    stage1_hits = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as executor:
        futures = {executor.submit(verify_single_proxy, p, 7): p for p in test_batch}
        for future in concurrent.futures.as_completed(futures):
            res = future.result()
            if res:
                proxy_url, latency = res
                print(f"   🎯 Stage 1 live: {proxy_url} ({latency:.2f}s)")
                stage1_hits.append(res)
                if len(stage1_hits) >= max(12, pool_size + 2):
                    break

    if not stage1_hits:
        print("⚠️ No verified live proxies found in Stage 1.")
        return []

    # Stage 2: Second consecutive check eliminates flaky 1-packet proxies before Chrome starts
    print(f"🔬 Stage 2: Stability-checking {len(stage1_hits)} live proxies with a 2nd consecutive portal fetch...")
    stable = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(16, len(stage1_hits))) as executor:
        fut_map = {executor.submit(verify_single_proxy, p, 7): (p, lat1) for p, lat1 in stage1_hits}
        for fut in concurrent.futures.as_completed(fut_map):
            p, lat1 = fut_map[fut]
            res2 = fut.result()
            if res2:
                avg_lat = (lat1 + res2[1]) / 2.0
                stable.append((p, avg_lat))
                print(f"   ✅ Stable 2/2: {p} (avg latency: {avg_lat:.2f}s)")

    # Fall back to Stage 1 hits only if every Stage 2 check timed out under extreme load
    ranked_source = stable if stable else stage1_hits
    ranked_source.sort(key=lambda item: item[1] + _protocol_penalty(item[0]))
    pool = [p for p, _ in ranked_source[:pool_size]]
    if pool:
        print(f"🏆 Built verified Indian proxy pool ({len(pool)} proxies; top latency: {ranked_source[0][1]:.2f}s)")
    return pool


def find_working_indian_proxy(max_candidates=250, max_workers=40, exclude=None):
    pool = find_working_indian_proxy_pool(max_candidates=max_candidates, max_workers=max_workers, pool_size=10, exclude=exclude)
    if not pool:
        return None
    # Distribute across top 3 fastest stable proxies so parallel IMFL & CS jobs don't collide on 1 IP
    top_tier = pool[:min(3, len(pool))]
    chosen = random.choice(top_tier)
    # Put chosen first in INDIAN_PROXY_POOL env var for instant in-process rotation
    rest = [p for p in pool if p != chosen]
    os.environ["INDIAN_PROXY_POOL"] = ",".join([chosen] + rest)
    print(f"🏆 Distributed Indian proxy selected: {chosen} (pool ready: {len(pool)} proxies)")
    return chosen


def main():
    github_env = os.environ.get("GITHUB_ENV")

    if check_direct_connectivity():
        if github_env:
            with open(github_env, "a") as f:
                f.write("USE_INDIAN_PROXY=false\n")
                f.write("USE_TOR_PROXY=false\n")
        print("ℹ️ Configured workflow for direct connection.")
        return 0

    pool = find_working_indian_proxy_pool()
    if pool:
        top_tier = pool[:min(3, len(pool))]
        chosen = random.choice(top_tier)
        ordered_pool = [chosen] + [p for p in pool if p != chosen]
        if github_env:
            with open(github_env, "a") as f:
                f.write(f"INDIAN_PROXY={chosen}\n")
                f.write(f"INDIAN_PROXY_POOL={','.join(ordered_pool)}\n")
                f.write("USE_INDIAN_PROXY=true\n")
                f.write("USE_TOR_PROXY=false\n")
        print(f"✅ Exported primary proxy {chosen} + pool of {len(ordered_pool)} pre-verified proxies.")
        return 0
    else:
        print("❌ Failed to find a live Indian proxy. Workflow will fail cleanly.")
        if github_env:
            with open(github_env, "a") as f:
                f.write("USE_INDIAN_PROXY=false\n")
                f.write("USE_TOR_PROXY=false\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())
