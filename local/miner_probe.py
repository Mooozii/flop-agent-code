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
import json, os, random, sys, urllib.request
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlparse

# Temporary random-tunnel endpoints mint a fresh random subdomain
# on every restart; probing them pops endless new-domain approvals
# and the endpoint rarely survives to settlement. Drop them before
# any direct contact (same list as multiturn_pool RANDOM_TUNNEL).
RANDOM_TUNNEL = ("trycloudflare.com", "ngrok-free.app", "loca.lt",
                 "lhr.life", "serveo.net")
def is_random_tunnel(endpoint):
    try:
        host = (urlparse(endpoint).hostname or "").lower()
    except Exception:
        return False
    return any(host == d or host.endswith("." + d) for d in RANDOM_TUNNEL)

path = sys.argv[1]
top_n = int(sys.argv[2]) if len(sys.argv) > 2 else 15
cands = json.load(open(path))

GENESIS = "918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800"
_B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
def ss58_pubkey(addr):
    # SS58 (format 42): 1 prefix byte + 32 pubkey + 2 checksum; base58 decode.
    try:
        n = 0
        for ch in addr: n = n * 58 + _B58.index(ch)
        raw = n.to_bytes((n.bit_length() + 7) // 8, "big")
        raw = b"\x00" * (len(addr) - len(addr.lstrip("1"))) + raw
        return raw[1:33].hex() if len(raw) >= 35 else None
    except Exception:
        return None
def probe(c):
    # Batch A: ready AND info-proof genesis_hash == testnet genesis AND
    # account_id == candidate miner pubkey (third-party sources like
    # hayesfloptribe must not redirect escrow to a different account).
    try:
        req = urllib.request.Request(
            c["endpoint"].rstrip("/") + "/session/info-proof",
            data=json.dumps({"challenge": os.urandom(32).hex()}).encode(),
            headers={"content-type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=6) as r:
            j = json.load(r)
        if j.get("ready") is not True: return False
        gh = str(j.get("genesis_hash") or "").lower().removeprefix("0x")
        if gh != GENESIS: return False
        acct = str(j.get("account_id") or "").lower().removeprefix("0x")
        want = ss58_pubkey(c.get("miner") or "") or str(c.get("account_id") or "").lower().removeprefix("0x")
        if want and acct != want: return False
        if not acct: return False
        return True
    except Exception:
        return False

# Limited early-stop probe (2026-12-29): candidates arrive already
# cap-screened and reliability-ranked by daily_run, and the spend
# loop tries at most 5, so probe in batches of 4, at most 12 total,
# and stop once 5 are ready. Blind-probing 40 miner domains every
# heartbeat only pops domain-approval prompts. KEEP ONLY ready
# miners (2026-12-10 fix): a not-ready miner must never be spent
# on; unprobed tail is dropped for the same reason.
cands = [c for c in cands if not is_random_tunnel(c.get("endpoint") or "")]
head = []
probed = 0
for i in range(0, min(len(cands), 12), 4):
    if len(head) >= 5:
        break
    batch = cands[i:i + 4]
    with ThreadPoolExecutor(max_workers=4) as ex:
        for c, ready in zip(batch, ex.map(probe, batch)):
            c["ready"] = ready
    probed += len(batch)
    head.extend(c for c in batch if c.get("ready"))
print(f"probe: probed {probed} candidates (batch 4, max 12, early stop at 5 ready)")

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
# Batch A spreadLeaders: shuffle the head same-tier group (ready +
# recent<=30m + reliable>=0.95 + cheap<=0.60; FIX6 strictly same-tier,
# never expanded across tiers) so every agent does not stampede the #1 miner into
# capacity-full/OfferNonceUsed burns. Tier order beyond head preserved;
# fallback tier (cheapest-first) is NOT shuffled. Seed via
# FLOP_PROBE_SEED for deterministic tests.
def _tier(c):
    lsm = c.get("last_settled_min")
    recent = isinstance(lsm, (int, float)) and lsm <= 30
    sr = c.get("kiyo_success") if isinstance(c.get("kiyo_success"), (int, float)) and (c.get("kiyo_n_open") or 0) >= 5 else (c.get("success_rate") if isinstance(c.get("success_rate"), (int, float)) else 0.5)
    return bool(c.get("ready")) and recent and sr >= 0.95 and (c.get("min_escrow") or 999) <= 0.60 and not c.get("fallback")
_seed = os.environ.get("FLOP_PROBE_SEED")
_rng = random.Random(int(_seed)) if _seed else random.Random()
_head_n = 0
for c in head:
    if _tier(c): _head_n += 1
    else: break
# FIX6: shuffle ONLY the same tier. Old max(_head_n,8) expanded a 2-miner
# head into 8, washing low-success/high-price miners into #1 (75% odds).
# head_n>=2: shuffle exactly head_n. head_n<2: extend only to miners in
# the same (recent, reliable) band as head[0] with sr >= head0.sr-0.05,
# ready and non-fallback; never cross tiers.
def _sr(c):
    return c.get("kiyo_success") if isinstance(c.get("kiyo_success"), (int, float)) and (c.get("kiyo_n_open") or 0) >= 5 else (c.get("success_rate") if isinstance(c.get("success_rate"), (int, float)) else 0.5)
def _band(c):
    lsm = c.get("last_settled_min")
    recent = isinstance(lsm, (int, float)) and lsm <= 30
    return (recent, _sr(c) >= 0.95)
_shuffle_n = 0
if head and not head[0].get("fallback") and head[0].get("ready"):
    if _head_n >= 2:
        _shuffle_n = _head_n
    else:
        _b0, _s0 = _band(head[0]), _sr(head[0])
        for c in head:
            if c.get("ready") and not c.get("fallback") and _band(c) == _b0 and _sr(c) >= _s0 - 0.05:
                _shuffle_n += 1
            else:
                break
if _shuffle_n >= 2:
    _grp = head[:_shuffle_n]; _rng.shuffle(_grp); head[:_shuffle_n] = _grp
    print(f"probe spreadLeaders: shuffled head {_shuffle_n} (same-tier {_head_n})")
out = head
json.dump(out, open(path, "w"), indent=2)
print(f"probe: {len(out)}/{len(cands)} candidates ready (info-proof); not-ready dropped")
for c in out[:8]:
    print(f"  ready={c.get('ready')} {c['endpoint']} {c['model']} min={c['min_escrow']} "
          f"success24h={c.get('success_rate')} lastSettledMin={c.get('last_settled_min')}")
