#!/usr/bin/env python3
"""Miner capGflopsPerSec history cache (2026-12-18 cap screening).

Network-wide recent channels per miner from flopscan
(/api/compute-channels?miner=...&limit=30). Cap varies per channel for the
same miner (offer/reservation-side), so eligibility is ratio-based:
samples>=10, >=50% of recent channels cap>=1000, maxCap>=1000, and
recent-health: last 5 channels at least 3 cap>=1000 (supp4 2026-12-25).
Unknown/no-data miners are NOT eligible (strict, design decision).
Refresh at most hourly; on fetch failure keep stale cache (fail-open to
cache, fail-closed to no-open for unknown miners).
Usage: cap_history.py <state_dir> <candidates_or_miners_json>
Miner list source: ep-*.json tables in state_dir (all known miners), so the
cache covers miners before candidate filtering.
"""
import json, os, re, subprocess, sys, time, concurrent.futures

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
endpoint_of = {}
for f in ('ep-live.json', 'ep-flopmesh.json', 'ep-tensormesh.json', 'ep-mintfleet.json', 'ep-flopmesh-ads.json', 'ep-hayes-all.json'):
    d = load(os.path.join(STATE, f), {})
    rows = d if isinstance(d, list) else (d.get('miners') or d.get('data') or d.get('ads') or d.get('endpoints') or [])
    for m in rows:
        miner = m.get('miner') or m.get('miner_address') or m.get('address')
        ep = m.get('endpoint') or m.get('url')
        if miner:
            miners.add(miner)
            if ep: endpoint_of[miner] = ep
# Batch A source completion: ep-trackingport.json (address field; 1700+
# miners — cap fetch set to top 300 by settled24h so hourly refresh stays
# inside daily_run's 180s timeout; candidate miners beyond that remain
# unknown => cap_ok fail-closed as before), vibeman-guide miners, and
# hayesfloptribe third-party directory (candidates only; daily_run marks
# source and miner_probe info-proof verifies genesis+account downstream).
tp = load(os.path.join(STATE, 'ep-trackingport.json'), {}).get('miners') or []
for m in sorted(tp, key=lambda x: -(x.get('settled24h') or 0))[:300]:
    if m.get('address'):
        miners.add(m['address'])
        if m.get('endpoint'): endpoint_of.setdefault(m['address'], m['endpoint'])
for miner, ep in [
    ('5GeVBuys6RPFED34XjiF2brn4aE6Rphnxu6PVm5N25zysdWh', 'https://ada-02.trenddddd.com'),
    ('5CD2biTNt2kaPhmg3YSf3rgq4b8Ma9P7RUBrHTafMzKi2NWq', 'https://no202.flopnode202.shop'),
    ('5GRRXhGwJHSU73uFDPHSiQHnZFk4yj7qG4a72NYScy5nLr1s', 'https://q4b-01.trenddddd.com'),
    ('5CURWY8CRR5EB7pfkGX7DcLgECKTVhaa9X7KP1fBtwL8Vn14', 'https://div-02.trenddddd.com'),
]:
    miners.add(miner); endpoint_of.setdefault(miner, ep)
try:
    out = subprocess.run(['curl', '-s', '-m', '20',
        'https://hayesfloptribe.com/api/miner-endpoints?includeAlliance=1&limit=500'],
        capture_output=True, text=True, timeout=25).stdout
    hayes = json.loads(out)
    rows = [{'miner': m.get('miner'), 'endpoint': m.get('endpoint'),
             'model': m.get('model'), 'minEscrowFlop': m.get('minEscrowFlop'),
             'account_id': m.get('account_id'), 'source': 'hayesfloptribe'}
            for m in (hayes.get('data') or []) if m.get('miner') and m.get('endpoint')]
    if rows:
        tmp = os.path.join(STATE, 'ep-hayes.json.tmp')
        json.dump({'updatedAt': now, 'genesisHash': hayes.get('genesisHash'), 'miners': rows}, open(tmp, 'w'), indent=1)
        os.replace(tmp, os.path.join(STATE, 'ep-hayes.json'))
        for m in rows:
            # cap-fetch only escrow-affordable hayes miners (unlock escrow
            # cap 2.02); full 500 stay in ep-hayes.json for daily filtering
            if isinstance(m.get('minEscrowFlop'), (int, float)) and m['minEscrowFlop'] <= 2.02:
                miners.add(m['miner'])
            endpoint_of.setdefault(m['miner'], m['endpoint'])
        print(f"hayesfloptribe source: {len(rows)} candidate miners (third-party, info-proof verified downstream)")
except Exception as e:
    print(f"hayesfloptribe source fetch failed ({e}); keeping previous ep-hayes.json if any")
for _file, _url in (('ep-flopmesh-ads.json', 'https://flopmesh.com/api/endpoint-ads?all=1'),
                    ('ep-hayes-all.json', 'https://hayesfloptribe.com/api/miners?all=1')):
    try:
        out = subprocess.run(['curl', '-s', '-m', '25', _url], capture_output=True, text=True, timeout=30).stdout
        d = json.loads(out)
        tmp = os.path.join(STATE, _file + '.tmp'); json.dump(d, open(tmp, 'w')); os.replace(tmp, os.path.join(STATE, _file))
        rows = d if isinstance(d, list) else (d.get('data') or d.get('ads') or d.get('endpoints') or d.get('miners') or [])
        for m in rows:
            miner = m.get('miner') or m.get('miner_address') or m.get('address')
            ep = m.get('endpoint') or m.get('url')
            me = m.get('minEscrowFlop', m.get('min_escrow_flop', m.get('minEscrow', m.get('min_escrow'))))
            if miner and ((isinstance(me, (int, float)) and me <= 2.02) or m.get('model') == 'qwen/qwen3-14b'):
                miners.add(miner)
            if miner and ep: endpoint_of.setdefault(miner, ep)
        print(f"{_file} source: {len(rows)} rows")
    except Exception as e:
        print(f"{_file} fetch failed ({e}); keeping previous if any")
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
    # Batch A same-price/fleet rejection filter data: recent channels with
    # escrow (FLOP) + cap + status, newest first (flopscan order).
    recent = []
    for r in rows:
        try: esc = float(r.get('escrow') or 0) / 1e18
        except Exception: esc = 0
        recent.append({'escrow': round(esc, 4), 'cap': r.get('capGflopsPerSec') or 0,
                       'status': r.get('status'), 'openedAt': r.get('openedAt')})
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
        'recent': recent,
        'endpoint': endpoint_of.get(miner),
    }

old = cache.get('miners') or {}
result = dict(old)
ok = fail = 0
with concurrent.futures.ThreadPoolExecutor(24) as ex:
    for miner, stats in ex.map(fetch, sorted(miners)):
        if stats is None:
            fail += 1
        else:
            result[miner] = stats; ok += 1
_SHARED_TUNNEL = ('trycloudflare.com','duckdns.org','runpod.net','ngrok-free.app','serveo.net','loca.lt','lhr.life')
def fleet_key(endpoint):
    # Operator-domain fleet pattern: gc-#.tensormesh.app -> tensormesh-gc;
    # *.sslip.io same IP/host suffix -> sslip:<ip-ish label>; numbered
    # prefix m51.flopmesh.com -> m#.flopmesh.com; else registrable domain.
    # FIX6: shared tunnel/hosting domains return None — unrelated miners
    # there must not merge into one fleet (one bad miner would evict all).
    try:
        host = re.sub(r'^https?://', '', endpoint or '').split('/')[0].split(':')[0].lower()
    except Exception:
        return None
    if not host: return None
    if any(host == s or host.endswith('.' + s) for s in _SHARED_TUNNEL): return None
    if re.match(r'gc-\d+\.', host) and host.endswith('tensormesh.app'): return 'tensormesh-gc'
    if host.endswith('.sslip.io'):
        labels = host[:-len('.sslip.io')].split('.')
        ipish = [l for l in labels if re.fullmatch(r'\d+-\d+-\d+-\d+', l)]
        return 'sslip:' + (ipish[0] if ipish else '.'.join(labels[-1:]))
    parts = host.split('.')
    if len(parts) >= 3:
        return re.sub(r'\d+', '#', parts[0]) + '.' + '.'.join(parts[-2:])
    return '.'.join(parts[-2:]) if len(parts) >= 2 else host
fleets = {}
for miner, stats in result.items():
    fk = fleet_key(stats.get('endpoint') or endpoint_of.get(miner))
    if not fk or not stats.get('recent'): continue
    fleets.setdefault(fk, []).extend(stats['recent'])
for fk in fleets:
    fleets[fk] = sorted(fleets[fk], key=lambda r: -(r.get('openedAt') or 0))[:60]
tmp = CACHE + '.tmp'
json.dump({'updatedAt': now, 'miners': result, 'fleets': fleets}, open(tmp, 'w'), indent=1)
os.replace(tmp, CACHE)
elig = sum(1 for s in result.values()
           if s.get('samples', 0) >= 10 and s.get('maxCap', 0) >= 1000
           and s.get('capPos', 0) * 2 >= s.get('samples', 1)
           and s.get('capPos5', 0) >= 3)
print(f"cap-history refreshed: {ok} ok {fail} failed, {len(result)} miners cached, {elig} cap-eligible")
