#!/usr/bin/env python3
"""kiyo flop-index overlay (SAI approved 2026-12-24).

Fetches unofficial miner ranking + fee history from flop.kiyo-tech.com,
caches 10 min in state/kiyo-index.json, appends fee multiplier history to
state/fee-multiplier-history.jsonl (dedupe by timestamp) for P3 window
analysis. Ranking is reference only: cap screening, offer checks, cooldowns
and probe remain authoritative; endpoints from kiyo are never used directly.
On fetch failure keeps stale cache; consumers must ignore generatedAt older
than 30 min. Script-level only, never wakes the agent.
Usage: kiyo_index.py <state_dir>
"""
import json, os, sys, time, urllib.request, datetime

BASE = "https://flop.kiyo-tech.com"
CACHE_TTL = 600
STALE_AFTER = 1800

def fetch(path):
    req = urllib.request.Request(BASE + path, headers={"User-Agent": "flop-agent/kiyo-overlay"})
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.load(r)

def main():
    state = sys.argv[1] if len(sys.argv) > 1 else "state"
    cache_f = os.path.join(state, "kiyo-index.json")
    try:
        cache = json.load(open(cache_f))
        if time.time() - cache.get("fetchedAt", 0) < CACHE_TTL:
            print(f"kiyo-index cache fresh ({int(time.time()-cache['fetchedAt'])}s), miners={len(cache.get('miners', {}))}")
            return
    except Exception:
        cache = {}
    miners = {}
    generated = None
    for path in ("/v1/route/best/qwen/qwen3-14b", "/v1/route/best"):
        try:
            d = fetch(path)
            generated = d.get("generatedAt") or generated
            for c in d.get("candidates", []):
                acct = c.get("account")
                if acct and (acct not in miners or (c.get("score") or 0) > (miners[acct].get("score") or 0)):
                    miners[acct] = {k: c.get(k) for k in
                        ("rank", "model", "score", "success", "gn_per_sec", "vs_model", "n_open")}
        except Exception as e:
            print(f"kiyo-index fetch {path} failed: {e}; keeping stale cache")
    # Full ranking for overlay coverage (top-20 alone covers too few candidates)
    try:
        d = fetch("/v1/miners")
        generated = d.get("generatedAt") or generated
        for m in d.get("miners", []):
            acct, s = m.get("account"), m.get("stats") or {}
            if acct and s.get("n_open", 0) >= 5:
                miners[acct] = {"rank": m.get("rank"), "model": m.get("model"),
                    "score": s.get("score"), "success": s.get("success"),
                    "gn_per_sec": s.get("gn_per_sec"), "vs_model": s.get("vs_model"),
                    "n_open": s.get("n_open")}
    except Exception as e:
        print(f"kiyo-index fetch /v1/miners failed: {e}; top-route overlay only")
    fees = None
    try:
        fees = fetch("/v1/fees")
    except Exception as e:
        print(f"kiyo-index fetch /v1/fees failed: {e}")
    if miners:
        cache = {"fetchedAt": time.time(), "generatedAt": generated, "miners": miners}
        json.dump(cache, open(cache_f, "w"), indent=2)
        print(f"kiyo-index updated: miners={len(miners)} generatedAt={generated}")
    # Fee history append (dedupe by 'at')
    if fees:
        hist_f = os.path.join(state, "fee-multiplier-history.jsonl")
        seen = set()
        if os.path.exists(hist_f):
            for line in open(hist_f):
                try: seen.add(json.loads(line)["at"])
                except Exception: pass
        added = 0
        with open(hist_f, "a") as f:
            for h in (fees.get("multiplier") or {}).get("history", []):
                if h.get("at") and h["at"] not in seen:
                    f.write(json.dumps({"at": h["at"], "value": h.get("value"), "source": "kiyo"}) + "\n")
                    added += 1
        print(f"fee history: +{added} points, now={(fees.get('multiplier') or {}).get('now')}")

if __name__ == "__main__":
    main()
