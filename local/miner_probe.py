#!/usr/bin/env python3
"""Probe spend candidates for readiness and re-rank (2026-12-10).

Borrowed logic (not code) from edwarderlick/flop-agent-cli: POST a fresh
challenge to <endpoint>/session/info-proof; ready only if JSON ready==true.
Our previous handshake check (GET /session/info challenge header) only proves
the endpoint is alive — six escrows in a row stuck on miners that acked and
never settled. Probe the top candidates concurrently with a hard timeout so
the 5-min heartbeat is not dragged, then sort: ready first, recent paid
settlement (lastSettledMin<=30), success24h desc, cheapest min_escrow.
Usage: miner_probe.py <candidates.json> [top_n]
Read-only: no keystore, no transactions.
"""
import json, os, sys, urllib.request
from concurrent.futures import ThreadPoolExecutor

path = sys.argv[1]
top_n = int(sys.argv[2]) if len(sys.argv) > 2 else 15
cands = json.load(open(path))

def probe(c):
    try:
        req = urllib.request.Request(
            c["endpoint"].rstrip("/") + "/session/info-proof",
            data=json.dumps({"challenge": os.urandom(32).hex()}).encode(),
            headers={"content-type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=6) as r:
            j = json.load(r)
        return j.get("ready") is True
    except Exception:
        return False

# Probe up to 40 (spend loop tries at most 5; pre-probe order already ranks
# recent settlers first) and KEEP ONLY ready miners. Fix 2026-12-10: the
# first version only re-ranked, so a not-ready miner could still be spent
# on when no candidate was ready — contradicting the approved
# "only pick ready miners" logic. Unprobed tail is dropped for the same
# reason: unprobed is not ready.
head = cands[:max(top_n, 40)]
with ThreadPoolExecutor(max_workers=8) as ex:
    for c, ready in zip(head, ex.map(probe, head)):
        c["ready"] = ready
head = [c for c in head if c.get("ready")]

def key(c):
    # Batch1/supp4: mirror daily_run.sh unlock reliability ranking (single
    # turn is unlock-only; Gn/model size must NOT re-rank after probe).
    lsm = c.get("last_settled_min")
    recent = 0 if isinstance(lsm, (int, float)) and lsm <= 30 else 1
    sr = c.get("kiyo_success") if isinstance(c.get("kiyo_success"), (int, float)) and (c.get("kiyo_n_open") or 0) >= 5 else (c.get("success_rate") if isinstance(c.get("success_rate"), (int, float)) else 0.5)
    reliable = 0 if sr >= 0.95 else 1
    load_n = (c.get("waiting") or 0) + (c.get("in_progress") or 0)
    cheap = 0 if (c.get("min_escrow") or 999) <= 0.60 else 1
    # REVIEW1 escrow fallback: cheapest min_escrow first (mirror daily_run.sh)
    if c.get("fallback"):
        return (0 if c.get("ready") else 1, c.get("min_escrow") or 999, recent,
                reliable, -sr, load_n, cheap)
    return (0 if c.get("ready") else 1, recent, reliable, -sr, load_n, cheap,
            c.get("min_escrow") or 999)

head.sort(key=key)
out = head
json.dump(out, open(path, "w"), indent=2)
print(f"probe: {len(out)}/{len(cands)} candidates ready (info-proof); not-ready dropped")
for c in out[:8]:
    print(f"  ready={c.get('ready')} {c['endpoint']} {c['model']} min={c['min_escrow']} "
          f"success24h={c.get('success_rate')} lastSettledMin={c.get('last_settled_min')}")
