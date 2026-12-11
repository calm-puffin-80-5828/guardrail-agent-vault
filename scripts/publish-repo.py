#!/usr/bin/env python3
"""Publish the Guardrail build to a public GitHub repo via the Git Data API.
Uses the custom.github-backup registered connection (repo-scope PAT surrogate).
Excludes secrets: wallets.json, .env, node_modules, artifacts, cache.
"""
import base64
import json
import os
import sys
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

OWNER = "calm-puffin-80-5828"
REPO = "guardrail-agent-vault"
ROOT = os.path.expanduser("~/workspace/goals/base-stocks-maxxing/hidden_files/build")
INCLUDE_DIRS = ["contracts", "test", "agent", "scripts", "dashboard"]
INCLUDE_FILES = ["README.md", "package.json", "hardhat.config.js", "deployments.json", "deployments-pyth.json", "demo-beats.json", "index.html", "ethers.umd.min.js"]
EXCLUDE_NAMES = {"wallets.json", ".env", "decisions.jsonl"}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")


def api(method, path, payload=None):
    req = urllib.request.Request("https://api.github.com" + path, method=method)
    add_surrogate_to_request(req, "custom.github-backup", allowed_hosts=["api.github.com"])
    data = json.dumps(payload).encode() if payload is not None else None
    if data:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, data=data, timeout=60) as r:
            return r.status, read_json_response(r)
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode() or "{}")


def collect():
    files = []
    for d in INCLUDE_DIRS:
        for base, dirs, names in os.walk(os.path.join(ROOT, d)):
            dirs[:] = [x for x in dirs if x not in ("node_modules",)]
            for n in names:
                if n in EXCLUDE_NAMES:
                    continue
                p = os.path.join(base, n)
                files.append(os.path.relpath(p, ROOT))
    for f in INCLUDE_FILES:
        if os.path.exists(os.path.join(ROOT, f)):
            files.append(f)
    return sorted(files)


def main():
    status, repo = api("GET", f"/repos/{OWNER}/{REPO}")
    if status == 404:
        status, repo = api("POST", "/user/repos", {
            "name": REPO,
            "description": "Guardrail: the onchain permission layer for tokenized-stock agents (Base Stocks Maxxing, Agentic track). Testnet demo.",
            "private": False,
            "auto_init": False,
        })
        print("create repo:", status)
    print("repo:", repo.get("full_name"), "private:", repo.get("private"))

    # seed initial commit via Contents API (Git Data API refuses empty repos)
    status, _ = api("GET", f"/repos/{OWNER}/{REPO}/git/ref/heads/main")
    if status == 404:
        with open(os.path.join(ROOT, "README.md"), "rb") as fh:
            status, r = api("PUT", f"/repos/{OWNER}/{REPO}/contents/README.md", {
                "message": "initial commit", "content": base64.b64encode(fh.read()).decode()})
        print("seed commit:", status)

    files = collect()
    print("files:", len(files))
    tree_items = []
    for rel in files:
        with open(os.path.join(ROOT, rel), "rb") as fh:
            content = fh.read()
        status, blob = api("POST", f"/repos/{OWNER}/{REPO}/git/blobs", {
            "content": base64.b64encode(content).decode(), "encoding": "base64",
        })
        if status not in (200, 201):
            print("blob failed", rel, status, blob); sys.exit(1)
        tree_items.append({"path": rel, "mode": "100644", "type": "blob", "sha": blob["sha"]})

    status, tree = api("POST", f"/repos/{OWNER}/{REPO}/git/trees", {"tree": tree_items})
    print("tree:", status)
    status, commit = api("POST", f"/repos/{OWNER}/{REPO}/git/commits", {
        "message": "Guardrail v2: permission-layer vault, 47/47 tests, live Base Sepolia demo beats",
        "tree": tree["sha"],
    })
    print("commit:", status, commit.get("sha"))
    status, ref = api("GET", f"/repos/{OWNER}/{REPO}/git/ref/heads/main")
    if status == 200:
        status, ref = api("PATCH", f"/repos/{OWNER}/{REPO}/git/refs/heads/main", {"sha": commit["sha"], "force": True})
    else:
        status, ref = api("POST", f"/repos/{OWNER}/{REPO}/git/refs", {"ref": "refs/heads/main", "sha": commit["sha"]})
    print("ref:", status)
    # enable Pages from main /dashboard
    status, pages = api("POST", f"/repos/{OWNER}/{REPO}/pages", {"source": {"branch": "main", "path": "/"}})
    print("pages:", status, pages.get("html_url") or pages.get("message"))
    print("DONE https://github.com/" + OWNER + "/" + REPO)


if __name__ == "__main__":
    main()
