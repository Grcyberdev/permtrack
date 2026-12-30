#!/usr/bin/env python3
"""
OCI Always Free Static Indian Proxy Provisioner & IP Auto-Discovery
-------------------------------------------------------------------
Strictly uses Oracle Cloud Infrastructure Always Free shapes only:
  1. VM.Standard.E2.1.Micro (x86_64, 1/8 OCPU, 1 GB RAM)
  2. VM.Standard.A1.Flex    (aarch64, 1 OCPU, 6 GB RAM)

Zero hardcoded credentials or OCIDs. Reads configuration from environment
variables (OCI_USER_OCID, OCI_TENANCY_OCID, OCI_FINGERPRINT, OCI_REGION,
OCI_PRIVATE_KEY / OCI_PRIVATE_KEY_FILE) with fallback to ~/.oci/config.

Modes:
  --mode provision   : Idempotently checks if `permtrack-proxy` already exists;
                       if not, attempts Always Free LaunchInstance across both
                       shapes. On launch, waits for RUNNING, retrieves public IP,
                       optionally verifies SSH SOCKS5 + updates GitHub Secret.
  --mode discover-ip : Fast read-only lookup of the RUNNING `permtrack-proxy`
                       public IP (used by scraper.yml before ORACLE_PROXY_HOST
                       is pinned manually).
"""

import argparse
import base64
import configparser
import email.utils
import hashlib
import json
import os
import subprocess
import sys
import time
from typing import Any, Dict, List, Optional, Tuple

import requests
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding

ALWAYS_FREE_SHAPES: List[Dict[str, Any]] = [
    {
        "shape": "VM.Standard.E2.1.Micro",
        "shape_config": None,
        "arch": "x86_64",
    },
    {
        "shape": "VM.Standard.A1.Flex",
        "shape_config": {"ocpus": 1.0, "memoryInGBs": 6.0},
        "arch": "aarch64",
    },
]

ACTIVE_LIFECYCLE_STATES = {"PROVISIONING", "RUNNING", "STARTING", "STOPPING", "STOPPED"}
GH_ACTIONS = os.environ.get("GITHUB_ACTIONS", "").lower() == "true"


def mask_in_ci(value: str) -> None:
    if GH_ACTIONS and value:
        print(f"::add-mask::{value}", flush=True)


def log(msg: str) -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{ts}] {msg}", flush=True)


class OCIClient:
    def __init__(self) -> None:
        cfg_file = os.path.expanduser(os.environ.get("OCI_CONFIG_FILE", "~/.oci/config"))
        file_cfg: Dict[str, str] = {}
        if os.path.exists(cfg_file):
            parser = configparser.ConfigParser()
            parser.read(cfg_file)
            if "DEFAULT" in parser:
                file_cfg = dict(parser["DEFAULT"])

        self.user_ocid = (os.environ.get("OCI_USER_OCID") or file_cfg.get("user") or "").strip()
        self.tenancy_ocid = (os.environ.get("OCI_TENANCY_OCID") or file_cfg.get("tenancy") or "").strip()
        self.fingerprint = (os.environ.get("OCI_FINGERPRINT") or file_cfg.get("fingerprint") or "").strip()
        self.region = (os.environ.get("OCI_REGION") or file_cfg.get("region") or "ap-mumbai-1").strip()

        raw_key = os.environ.get("OCI_PRIVATE_KEY", "").strip()
        if raw_key:
            key_bytes = raw_key.encode("utf-8")
        else:
            key_path = os.path.expanduser(
                os.environ.get("OCI_PRIVATE_KEY_FILE") or file_cfg.get("key_file") or "~/.oci/permtrack_oci_api_key.pem"
            )
            if not os.path.exists(key_path):
                raise RuntimeError(f"OCI private key not found at {key_path} and OCI_PRIVATE_KEY is unset.")
            with open(key_path, "rb") as f:
                key_bytes = f.read()

        if not all([self.user_ocid, self.tenancy_ocid, self.fingerprint, self.region]):
            raise RuntimeError("Incomplete OCI config: need user, tenancy, fingerprint, and region.")

        self.private_key = serialization.load_pem_private_key(key_bytes, password=None)
        self.key_id = f"{self.tenancy_ocid}/{self.user_ocid}/{self.fingerprint}"
        self.iam_host = f"identity.{self.region}.oraclecloud.com"
        self.iaas_host = f"iaas.{self.region}.oraclecloud.com"
        self.session = requests.Session()

    def request(
        self,
        method: str,
        host: str,
        path: str,
        params: Optional[Dict[str, Any]] = None,
        body: Optional[Dict[str, Any]] = None,
        timeout: int = 25,
        retries: int = 4,
    ) -> requests.Response:
        method = method.upper()
        last_resp: Optional[requests.Response] = None
        for attempt in range(1, max(1, retries) + 1):
            req = requests.Request(
                method,
                f"https://{host}{path}",
                params=params,
                json=body if method in ("POST", "PUT") else None,
            )
            prep = req.prepare()
            prep.headers["date"] = email.utils.formatdate(usegmt=True)
            prep.headers["host"] = host
            signing_headers = ["(request-target)", "date", "host"]

            if method in ("POST", "PUT") and prep.body is not None:
                body_bytes = prep.body if isinstance(prep.body, bytes) else prep.body.encode("utf-8")
                prep.headers["content-length"] = str(len(body_bytes))
                prep.headers["x-content-sha256"] = base64.b64encode(hashlib.sha256(body_bytes).digest()).decode("ascii")
                signing_headers += ["content-length", "content-type", "x-content-sha256"]

            lines = [
                f"(request-target): {method.lower()} {prep.path_url}"
                if h == "(request-target)"
                else f"{h}: {prep.headers[h]}"
                for h in signing_headers
            ]
            sig = base64.b64encode(
                self.private_key.sign("\n".join(lines).encode("ascii"), padding.PKCS1v15(), hashes.SHA256())
            ).decode("ascii")
            prep.headers["Authorization"] = (
                f'Signature version="1",keyId="{self.key_id}",algorithm="rsa-sha256",'
                f'headers="{" ".join(signing_headers)}",signature="{sig}"'
            )
            last_resp = self.session.send(prep, timeout=timeout)
            if last_resp.status_code not in (401, 502, 503, 504) or attempt == retries:
                return last_resp
            time.sleep(1.5 * attempt)
        return last_resp  # pragma: no cover

    def list_instances(self) -> List[Dict[str, Any]]:
        r = self.request("GET", self.iaas_host, "/20160918/instances", params={"compartmentId": self.tenancy_ocid})
        r.raise_for_status()
        return r.json()

    def get_instance(self, instance_id: str) -> Dict[str, Any]:
        r = self.request("GET", self.iaas_host, f"/20160918/instances/{instance_id}")
        r.raise_for_status()
        return r.json()

    def get_instance_public_ip(self, instance_id: str) -> Optional[str]:
        r = self.request(
            "GET",
            self.iaas_host,
            "/20160918/vnicAttachments",
            params={"compartmentId": self.tenancy_ocid, "instanceId": instance_id},
        )
        r.raise_for_status()
        for att in r.json():
            if att.get("lifecycleState") != "ATTACHED":
                continue
            vnic_id = att.get("vnicId")
            if not vnic_id:
                continue
            vr = self.request("GET", self.iaas_host, f"/20160918/vnics/{vnic_id}")
            if vr.ok:
                ip = (vr.json().get("publicIp") or "").strip()
                if ip:
                    return ip
        return None

    def get_availability_domains(self) -> List[str]:
        r = self.request(
            "GET",
            self.iam_host,
            "/20160918/availabilityDomains",
            params={"compartmentId": self.tenancy_ocid},
        )
        r.raise_for_status()
        return [ad["name"] for ad in r.json()]

    def find_public_subnet_id(self) -> str:
        override = os.environ.get("OCI_SUBNET_OCID", "").strip()
        if override:
            return override
        r = self.request("GET", self.iaas_host, "/20160918/subnets", params={"compartmentId": self.tenancy_ocid})
        r.raise_for_status()
        subnets = r.json()
        for s in subnets:
            if not s.get("prohibitPublicIpOnVnic", True):
                return s["id"]
        raise RuntimeError("No public subnet found in tenancy root compartment.")

    def find_ubuntu_image_id(self, shape: str) -> str:
        r = self.request(
            "GET",
            self.iaas_host,
            "/20160918/images",
            params={
                "compartmentId": self.tenancy_ocid,
                "operatingSystem": "Canonical Ubuntu",
                "operatingSystemVersion": "24.04",
                "shape": shape,
                "sortBy": "TIMECREATED",
                "sortOrder": "DESC",
            },
        )
        r.raise_for_status()
        images = r.json()
        if not images:
            raise RuntimeError(f"No Canonical Ubuntu 24.04 image found for shape {shape}.")
        return images[0]["id"]

    def launch_always_free_instance(
        self,
        display_name: str,
        ad_name: str,
        subnet_id: str,
        shape_spec: Dict[str, Any],
        image_id: str,
        ssh_public_key: str,
    ) -> Tuple[int, Dict[str, Any]]:
        shape_name = shape_spec["shape"]
        if shape_name not in {"VM.Standard.E2.1.Micro", "VM.Standard.A1.Flex"}:
            raise ValueError(f"Refusing non-Always-Free shape: {shape_name}")

        payload: Dict[str, Any] = {
            "availabilityDomain": ad_name,
            "compartmentId": self.tenancy_ocid,
            "displayName": display_name,
            "shape": shape_name,
            "createVnicDetails": {
                "subnetId": subnet_id,
                "assignPublicIp": True,
            },
            "sourceDetails": {
                "sourceType": "image",
                "imageId": image_id,
            },
            "metadata": {
                "ssh_authorized_keys": ssh_public_key.strip(),
            },
        }
        if shape_spec.get("shape_config"):
            payload["shapeConfig"] = shape_spec["shape_config"]

        r = self.request("POST", self.iaas_host, "/20160918/instances", body=payload, timeout=30)
        try:
            data = r.json()
        except Exception:
            data = {"message": r.text[:300]}
        return r.status_code, data


def load_ssh_public_key() -> str:
    env_key = os.environ.get("OCI_SSH_PUBLIC_KEY", "").strip()
    if env_key:
        return env_key
    pub_path = os.path.expanduser(os.environ.get("OCI_SSH_PUBLIC_KEY_FILE", "~/.ssh/permtrack_oracle_proxy.pub"))
    if not os.path.exists(pub_path):
        raise RuntimeError(f"SSH public key not found at {pub_path} and OCI_SSH_PUBLIC_KEY is unset.")
    with open(pub_path, "r", encoding="utf-8") as f:
        return f.read().strip()


def wait_for_running_and_ip(client: OCIClient, instance_id: str, timeout_sec: int = 180) -> Optional[str]:
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        inst = client.get_instance(instance_id)
        state = inst.get("lifecycleState", "")
        if state == "RUNNING":
            ip = client.get_instance_public_ip(instance_id)
            if ip:
                return ip
        elif state in {"TERMINATING", "TERMINATED"}:
            log(f"Instance entered terminal state: {state}")
            return None
        time.sleep(6)
    return None


def verify_ssh_socks5(public_ip: str, ssh_key_path: str, ssh_user: str = "ubuntu", local_port: int = 1089) -> bool:
    key_path = os.path.expanduser(ssh_key_path)
    if not os.path.exists(key_path):
        log(f"SSH private key not found at {key_path}; skipping local SSH verification.")
        return False

    # Wait up to 90s for cloud-init + sshd to become ready on a freshly booted VM
    ssh_cmd = [
        "ssh",
        "-N",
        "-D",
        f"127.0.0.1:{local_port}",
        "-i",
        key_path,
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ConnectTimeout=10",
        f"{ssh_user}@{public_ip}",
    ]
    for attempt in range(1, 7):
        proc = subprocess.Popen(ssh_cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            time.sleep(4)
            if proc.poll() is not None:
                log(f"SSH tunnel attempt {attempt}/6 not ready yet; retrying in 10s...")
                time.sleep(10)
                continue
            curl = subprocess.run(
                [
                    "curl",
                    "-k",
                    "-s",
                    "-L",
                    "--connect-timeout",
                    "8",
                    "-m",
                    "15",
                    "--proxy",
                    f"socks5h://127.0.0.1:{local_port}",
                    "https://stateexcise.assam.gov.in/index.php/site/login",
                ],
                text=True,
                capture_output=True,
            )
            body = curl.stdout.lower()
            if any(tok in body for tok in ("assam", "excise", "loginform", "logincaptcha")):
                log("SSH SOCKS5 tunnel verified against stateexcise.assam.gov.in.")
                return True
            log(f"Tunnel open on attempt {attempt}/6, waiting for portal response...")
            time.sleep(8)
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
    return False


def get_github_token() -> str:
    env_tok = os.environ.get("GH_SECRETS_TOKEN", "").strip()
    if env_tok:
        return env_tok
    proc = subprocess.run(
        ["git", "credential", "fill"],
        input="protocol=https\nhost=github.com\n\n",
        text=True,
        capture_output=True,
    )
    for line in proc.stdout.splitlines():
        if line.startswith("password="):
            return line.split("=", 1)[1].strip()
    return ""


def upload_github_secret(repo: str, secret_name: str, secret_value: str) -> bool:
    token = get_github_token()
    if not token:
        log("No GitHub token available to update secret.")
        return False
    try:
        from nacl import encoding, public
    except ImportError:
        log("PyNaCl not installed; cannot encrypt GitHub secret.")
        return False

    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
    }
    pk_resp = requests.get(f"https://api.github.com/repos/{repo}/actions/secrets/public-key", headers=headers, timeout=15)
    if not pk_resp.ok:
        log(f"Failed to fetch GitHub public key ({pk_resp.status_code}).")
        return False
    pk_data = pk_resp.json()
    pub_key = public.PublicKey(pk_data["key"].encode("utf-8"), encoding.Base64Encoder())
    encrypted = base64.b64encode(public.SealedBox(pub_key).encrypt(secret_value.encode("utf-8"))).decode("utf-8")
    put_resp = requests.put(
        f"https://api.github.com/repos/{repo}/actions/secrets/{secret_name}",
        headers=headers,
        json={"encrypted_value": encrypted, "key_id": pk_data["key_id"]},
        timeout=15,
    )
    if put_resp.status_code in (201, 204):
        log(f"Updated GitHub Actions secret {secret_name} on {repo}.")
        return True
    log(f"Failed to update GitHub secret {secret_name} ({put_resp.status_code}).")
    return False


def send_macos_notification(title: str, message: str) -> None:
    if sys.platform != "darwin":
        return
    try:
        safe_title = title.replace('"', "'")
        safe_msg = message.replace('"', "'")
        subprocess.run(
            ["osascript", "-e", f'display notification "{safe_msg}" with title "{safe_title}"'],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
        )
    except Exception:
        pass


def unload_launchagent(label: str) -> None:
    if sys.platform != "darwin" or not label:
        return
    plist = os.path.expanduser(f"~/Library/LaunchAgents/{label}.plist")
    uid = os.getuid()
    subprocess.run(["launchctl", "bootout", f"gui/{uid}/{label}"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if os.path.exists(plist):
        try:
            os.remove(plist)
            log(f"Removed LaunchAgent {plist} after successful provisioning.")
        except OSError:
            pass


def find_existing_proxy_instance(client: OCIClient, display_name: str) -> Optional[Dict[str, Any]]:
    instances = client.list_instances()
    for inst in instances:
        if inst.get("displayName") == display_name and inst.get("lifecycleState") in ACTIVE_LIFECYCLE_STATES:
            return inst
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description="OCI Always Free Indian Proxy Provisioner")
    parser.add_argument("--mode", choices=["provision", "discover-ip"], default="provision")
    parser.add_argument("--name", default="permtrack-proxy")
    parser.add_argument("--passes", type=int, default=1, help="Number of shape sweep passes in one invocation")
    parser.add_argument("--pass-delay", type=int, default=30, help="Seconds between passes")
    parser.add_argument("--allow-out-of-capacity", action="store_true", help="Exit 0 instead of 2 when out of capacity")
    parser.add_argument("--github-env", action="store_true", help="Export ORACLE_PROXY_HOST to $GITHUB_ENV")
    parser.add_argument("--verify-ssh", action="store_true", help="Verify SSH SOCKS5 tunnel against Assam Excise portal")
    parser.add_argument("--ssh-key", default="~/.ssh/permtrack_oracle_proxy")
    parser.add_argument("--update-github-secret", action="store_true", help="Upload ORACLE_PROXY_HOST to GitHub Secrets")
    parser.add_argument("--github-repo", default="Grcyberdev/permtrack")
    parser.add_argument("--notify-macos", action="store_true")
    parser.add_argument("--unload-launchagent", default="")
    args = parser.parse_args()

    client = OCIClient()

    # Fast read-only IP discovery mode for scraper.yml
    if args.mode == "discover-ip":
        existing = find_existing_proxy_instance(client, args.name)
        if not existing or existing.get("lifecycleState") != "RUNNING":
            return 1
        ip = client.get_instance_public_ip(existing["id"])
        if not ip:
            return 1
        if args.github_env and os.environ.get("GITHUB_ENV"):
            mask_in_ci(ip)
            with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as f:
                f.write(f"ORACLE_PROXY_HOST={ip}\n")
        else:
            print(ip, flush=True)
        return 0

    # Provision mode: always check idempotently first so we never create duplicates
    existing = find_existing_proxy_instance(client, args.name)
    created_now = False
    target_instance_id = None

    if existing:
        state = existing.get("lifecycleState")
        shape = existing.get("shape")
        target_instance_id = existing["id"]
        log(f"Found existing instance '{args.name}' (shape={shape}, state={state}).")
    else:
        ads = client.get_availability_domains()
        subnet_id = client.find_public_subnet_id()
        ssh_pub_key = load_ssh_public_key()
        image_cache: Dict[str, str] = {}
        for spec in ALWAYS_FREE_SHAPES:
            image_cache[spec["shape"]] = client.find_ubuntu_image_id(spec["shape"])

        for pass_num in range(1, max(1, args.passes) + 1):
            for ad_name in ads:
                for spec in ALWAYS_FREE_SHAPES:
                    shape = spec["shape"]
                    status, resp = client.launch_always_free_instance(
                        display_name=args.name,
                        ad_name=ad_name,
                        subnet_id=subnet_id,
                        shape_spec=spec,
                        image_id=image_cache[shape],
                        ssh_public_key=ssh_pub_key,
                    )
                    if status == 200 and resp.get("id"):
                        target_instance_id = resp["id"]
                        created_now = True
                        log(f"SUCCESS: Launched Always Free '{args.name}' (shape={shape}).")
                        break
                    msg = resp.get("message") or str(resp)
                    code = resp.get("code") or status
                    if "Out of capacity" in msg or "Out of host capacity" in msg:
                        log(f"Pass {pass_num}/{args.passes} | {shape}: Out of capacity.")
                    elif status == 429 or code == "TooManyRequests":
                        log(f"Pass {pass_num}/{args.passes} | {shape}: Rate limited (429); backing off.")
                        time.sleep(15)
                    elif "LimitExceeded" in str(code) or "limit" in msg.lower():
                        log(f"Pass {pass_num}/{args.passes} | {shape}: Quota/Limit response: {msg}")
                    else:
                        log(f"Pass {pass_num}/{args.passes} | {shape}: HTTP {status} ({code}): {msg}")
                    time.sleep(6)
                if target_instance_id:
                    break
            if target_instance_id:
                break
            if pass_num < args.passes:
                time.sleep(args.pass_delay)

    if not target_instance_id:
        log("No Always Free capacity available right now; will retry on next scheduled run.")
        return 0 if args.allow_out_of_capacity else 2

    public_ip = wait_for_running_and_ip(client, target_instance_id, timeout_sec=180)
    if not public_ip:
        log("Instance exists but has not reached RUNNING with a public IP yet.")
        return 1

    mask_in_ci(public_ip)
    if GH_ACTIONS:
        log("Instance is RUNNING with an assigned public IPv4 (masked in CI logs).")
    else:
        log(f"Instance '{args.name}' is RUNNING at public IP: {public_ip}")

    if args.github_env and os.environ.get("GITHUB_ENV"):
        with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as f:
            f.write(f"ORACLE_PROXY_HOST={public_ip}\n")

    ssh_ok = True
    if args.verify_ssh:
        ssh_ok = verify_ssh_socks5(public_ip, args.ssh_key)

    secret_ok = True
    if args.update_github_secret:
        secret_ok = upload_github_secret(args.github_repo, "ORACLE_PROXY_HOST", public_ip)

    if args.notify_macos and (created_now or (args.update_github_secret and secret_ok)):
        send_macos_notification(
            "PermTrack Oracle Mumbai Proxy LIVE",
            f"VM running at {public_ip}. SSH verified={ssh_ok}, GitHub Secret updated={secret_ok}.",
        )

    if args.unload_launchagent and ssh_ok and secret_ok:
        unload_launchagent(args.unload_launchagent)

    return 0


if __name__ == "__main__":
    sys.exit(main())
