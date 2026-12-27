#!/usr/bin/env python3
"""Per-line ip_cooldown bookkeeping (2026-12-10).

When the faucet answers ip_cooldown, stop knocking until retry_after
instead of hammering every poll/heartbeat. Lines are tracked separately
(cli/direct share the IPv4 egress; v6 is its own egress) so cooling one
line does not stop the other. Recorded wait is capped at 1h: the VM egress
IP rotates, so a fresh IP may be uncooled long before the stated
retry_after (~12-24h); after the cap we re-probe once and re-record if
still cooled.
Usage:
  ip_cooldown.py check <line>            exit 0 + print remaining if active
  ip_cooldown.py record <line> <secs>    record cooldown (capped 3600s)
"""
import json, os, sys, time

STATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "state")
FILE = os.path.join(STATE, "ip-cooldown.json")
CAP = 3600

def load():
    try: return json.load(open(FILE))
    except Exception: return {}

def save(d):
    tmp = FILE + ".tmp"
    json.dump(d, open(tmp, "w"), indent=2)
    os.replace(tmp, FILE)

cmd, line = sys.argv[1], sys.argv[2]
d = load()
if cmd == "check":
    until = float((d.get(line) or {}).get("until") or 0)
    remaining = int(until - time.time())
    if remaining > 0:
        print(remaining)
        sys.exit(0)
    sys.exit(1)
elif cmd == "record":
    secs = min(max(int(float(sys.argv[3])), 60), CAP)
    d[line] = {"until": time.time() + secs, "recorded_at": time.time(),
               "stated_retry_after": float(sys.argv[3])}
    save(d)
    print(f"ip_cooldown[{line}] recorded: pausing claims {secs}s "
          f"(stated retry_after {sys.argv[3]}s, capped at {CAP}s for egress rotation)")
