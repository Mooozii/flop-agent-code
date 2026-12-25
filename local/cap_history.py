#!/usr/bin/env python3
"""Miner capGflopsPerSec history cache (2026-12-18 cap screening).

Network-wide recent channels per miner from flopscan
(/api/compute-channels?miner=...&limit=30). Cap varies per channel for the
same miner (offer/reservation-side), so eligibility is ratio-based:
samples>=10, >=50% of recent channels cap>=1000, maxCap>=1000, and
recent-health: last 5 channels at least 3 cap>=1000 (supp4 2026-12-25).
Unknown/no-data miners are NOT eligible (strict, SAI delegated 2026-12-18).
Refresh at most hourly; on fetch failure keep stale cache (fail-open to
cache, fail-closed to no-open for unknown miners).
Usage: cap_history.py <state_dir> <candidates_or_miners_json>
Miner list source: ep-*.json tables in state_dir (all known miners), so the
cache covers miners before candidate filtering.
"""
import json, os, subprocess, sys, time, concurrent.futures

STATE = sys.argv[1]
CACHE = os.path.join(STATE, 'miner-cap-history.json')
TTL = 3600

def load(p, default):
    try: return json.load(open(p))
    except Exception: return default

cache = load(CACHE, {})
now = time.time()
if cache.get('updatedAt') and now - cache['updatedAt'] < TTL and cache.get('miners'):
    print(f"cap-history cache fresh ({int(now-cache['updatedAt'])}s old, {len(cache['miners'])} miners)")
    sys.exit(0)

miners = set()
for f in ('ep-live.json', 'ep-flopmesh.json', 'ep-tensormesh.json', 'ep-mintfleet.json'):
    d = load(os.path.join(STATE, f), {})
    for m in (d.get('miners') or d.get('data') or []):
        if m.get('miner'): miners.add(m['miner'])
# also keep previously cached miners
miners.update((cache.get('miners') or {}).keys())
if not miners:
    print("cap-history: no miner tables yet, skipping refresh")
    sys.exit(0)

def fetch(miner):
    url = f"https://testnet.flopscan.io/api/compute-channels?miner={miner}&limit=30"
    for attempt in range(2):
        try:
            out = subprocess.run(['curl', '-s', '-m', '20', url],
                                 capture_output=True, text=True, timeout=25).stdout
            rows = json.loads(out).get('data')
            if rows is None: raise ValueError('no data (Era-T?)')
            break
        except Exception:
            if attempt == 1: return miner, None
            time.sleep(3)
    caps = [r.get('capGflopsPerSec') or 0 for r in rows]
    closed = [r for r in rows if r.get('status') != 'open']
    paid = sum(1 for r in closed if r.get('paymentStatus') == 'PAID')
    return miner, {
        'samples': len(rows),
        'lastCap': caps[0] if caps else None,
        'maxCap': max(caps) if caps else None,
        'capPos': sum(1 for c in caps if c >= 1000),
        'capPos5': sum(1 for c in caps[:5] if c >= 1000),
        'cap0': sum(1 for c in caps if c == 0),
        'closed': len(closed),
        'settledRate': (paid / len(closed)) if closed else None,
        'updatedAt': now,
    }

old = cache.get('miners') or {}
result = dict(old)
ok = fail = 0
with concurrent.futures.ThreadPoolExecutor(6) as ex:
    for miner, stats in ex.map(fetch, sorted(miners)):
        if stats is None:
            fail += 1
        else:
            result[miner] = stats; ok += 1
tmp = CACHE + '.tmp'
json.dump({'updatedAt': now, 'miners': result}, open(tmp, 'w'), indent=1)
os.replace(tmp, CACHE)
elig = sum(1 for s in result.values()
           if s.get('samples', 0) >= 10 and s.get('maxCap', 0) >= 1000
           and s.get('capPos', 0) * 2 >= s.get('samples', 1)
           and s.get('capPos5', 0) >= 3)
print(f"cap-history refreshed: {ok} ok {fail} failed, {len(result)} miners cached, {elig} cap-eligible")
