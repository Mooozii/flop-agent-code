#!/bin/bash
# Idempotent SDK timeout patch (SAI-approved 2026-12-11).
# Two timeouts only, no signing/wallet logic:
#  1. Per-turn liveness 60s -> 240s. NOTE: direct-session-chain passes
#     60_000 EXPLICITLY to HttpSessionTransport, so the DEFAULT constant
#     alone does not affect direct sessions; both spellings of the same
#     turn timeout are patched.
#  2. Cooperative-settlement boundedDeadline cap 60s -> 420s
#     (delivery + finalized-event discovery per bounded call).
# Exact-match only: if any pattern is neither old nor new (SDK upgraded),
# warn and change nothing.
set -u
BASE="${FLOP_BASE:-$HOME/workspace/flop-testnet}"
SDK_DIR="${1:-$BASE/local/node_modules/@flop-labs/sdk}"
python3 - "$SDK_DIR" <<'PY'
import os, sys
sdk = sys.argv[1]
edits = [
    ("dist/compute-channel/transport-http.js",
     "export const DEFAULT_TURN_TIMEOUT_MS = 60_000;",
     "export const DEFAULT_TURN_TIMEOUT_MS = 240_000;"),
    ("dist/compute-channel/direct-session-chain.js",
     "new HttpSessionTransport(endpoint, 60_000, {",
     "new HttpSessionTransport(endpoint, 240_000, {"),
    ("dist/compute-channel/direct-session-chain.js",
     "left < 60000n ? left : 60000n",
     "left < 420000n ? left : 420000n"),
    # 2026-12-16 SAI: SDK default client-side fee ceiling 50x -> 100x
    # (runtime cap is 100x; 50x was only the SDK default, others settling
    # all day at 89-100x proved opens work above 50x).
    # Batch1 2026-12-25: tip support. CLI 0.14.0/SDK 0.19.0 have no native
    # tip option; signMortal options gain tip from FLOP_TIP_PLANCK env
    # (0/unset = stock behaviour). Applies to open/forceSettle/finalize.
    ("dist/compute-channel/flop-submitter.js",
     "const options = { nonce: accountNonce.toString(), blockHash: checkpoint ? eraHash : head, era };",
     "const options = { nonce: accountNonce.toString(), blockHash: checkpoint ? eraHash : head, era, tip: BigInt(process.env.FLOP_TIP_PLANCK || \"0\") };"),
    # Supp4 2026-12-25: era 256 for all key txs (open/forceSettle/finalize
    # via signMortal). Default SPEND_ERA_PERIOD 64 expired in pool at 100x
    # (ancient birth block on refund; same risk on open/forceSettle).
    ("dist/compute-channel/flop-submitter.js",
     "export const SPEND_ERA_PERIOD = 64n;",
     "export const SPEND_ERA_PERIOD = 256n;"),
    ("dist/compute-channel/fee-guard.js",
     "export const DEFAULT_SDK_MAX_FEE_MULTIPLIER_RAW = 50n * FEE_MULTIPLIER_SCALE;",
     "export const DEFAULT_SDK_MAX_FEE_MULTIPLIER_RAW = 100n * FEE_MULTIPLIER_SCALE;"),
]
files = {}
for rel, old, new in edits:
    p = os.path.join(sdk, rel)
    if p not in files:
        try:
            files[p] = open(p).read()
        except OSError as e:
            print(f"WARN sdk timeout patch: cannot read {rel}: {e}; no changes")
            sys.exit(2)
    s = files[p]
    if s.count(new) == 1 and old not in s:
        continue  # already patched
    if s.count(old) != 1:
        print(f"WARN sdk timeout patch: pattern mismatch in {rel} "
              f"(old x{s.count(old)}, new x{s.count(new)}); SDK may have "
              f"changed - no changes written")
        sys.exit(2)
changed = False
for rel, old, new in edits:
    p = os.path.join(sdk, rel)
    if old in files[p]:
        files[p] = files[p].replace(old, new, 1)
        changed = True
if changed:
    for p, s in files.items():
        tmp = p + ".timeout-patch.tmp"
        open(tmp, "w").write(s)
        os.replace(tmp, p)
    print("sdk timeout+fee+tip+era patch applied: turn 240_000, settlement cap 420000n, fee ceiling 100x, tip env FLOP_TIP_PLANCK, era 256")
else:
    print("sdk timeout+fee+tip+era patch already present: turn 240_000, settlement cap 420000n, fee ceiling 100x, tip env FLOP_TIP_PLANCK, era 256")
PY
rc=$?
[ $rc -ne 0 ] && exit $rc
node --check "$SDK_DIR/dist/compute-channel/transport-http.js" || exit 3
node --check "$SDK_DIR/dist/compute-channel/direct-session-chain.js" || exit 3
node --check "$SDK_DIR/dist/compute-channel/fee-guard.js" || exit 3
node --check "$SDK_DIR/dist/compute-channel/flop-submitter.js" || exit 3
exit 0
