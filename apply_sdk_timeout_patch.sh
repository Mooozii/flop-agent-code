#!/bin/bash
# Idempotent SDK timeout patch (operator-approved 2026-12-11).
# Two timeouts only, no signing/wallet logic:
#  1. Per-turn liveness 60s -> 240s. NOTE: direct-session-chain passes
#     60_000 EXPLICITLY to HttpSessionTransport, so the DEFAULT constant
#     alone does not affect direct sessions; both spellings of the same
#     turn timeout are patched.
#  2. Cooperative-settlement boundedDeadline cap 60s -> 420s
#     (delivery + finalized-event discovery per bounded call).
#  3. RPC420 (2026-12-27): watchTransaction default 120s -> 420s. At 100x
#     the open extrinsic queues >120s in a full block; SDK declared
#     outcome unknown while era 256 (~7-8.5min) was still alive — 4x
#     no-charge unknowns in 2 days. 420s aligns with era/settlement cap.
#  4. RPC420: direct-session open catch-all must not swallow the cause —
#     log code/status/txHash/message to stderr (session-*.err) and append
#     to the error message so classification/logs show the real fate.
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
    # 2026-12-16 operator: SDK default client-side fee ceiling 50x -> 100x
    # (runtime cap is 100x; 50x was only the SDK default, others settling
    # all day at 89-100x proved opens work above 50x).
    # Batch1 2026-12-25: tip support. CLI 0.14.0/SDK 0.19.0 have no native
    # tip option; signMortal options gain tip from FLOP_TIP_PLANCK env
    # (0/unset = stock behaviour). Applies to open/forceSettle/finalize.
    ("dist/compute-channel/flop-submitter.js",
     "const options = { nonce: accountNonce.toString(), blockHash: checkpoint ? eraHash : head, era };",
     "const options = { nonce: accountNonce.toString(), blockHash: checkpoint ? eraHash : head, era, tip: BigInt(process.env.FLOP_TIP_PLANCK || \"0\") };"),
    # P0 2026-12-27: SPEND_ERA_PERIOD stays stock 64n. 256n queues ~10min
    # in EDF pool; 32n collides LOCAL_DELEGATE_ERA_PERIOD exact-tip check.
    # Migration edit below rewrites a previously patched 256n back to 64n.
    ("dist/compute-channel/flop-submitter.js",
     "export const SPEND_ERA_PERIOD = 256n;",
     "export const SPEND_ERA_PERIOD = 64n;"),
    ("dist/compute-channel/fee-guard.js",
     "export const DEFAULT_SDK_MAX_FEE_MULTIPLIER_RAW = 50n * FEE_MULTIPLIER_SCALE;",
     "export const DEFAULT_SDK_MAX_FEE_MULTIPLIER_RAW = 100n * FEE_MULTIPLIER_SCALE;"),
    # RPC420 2026-12-27: inclusion watch 120s -> 420s (era 256 alignment).
    ("dist/watch-transaction.js",
     "options.timeoutMs ?? 120_000",
     "options.timeoutMs ?? 420_000"),
    # RPC420 2026-12-27: surface original cause (stderr -> session-*.err,
    # plus appended to message) instead of bare outcome unknown.
    ("dist/compute-channel/direct-session.js",
     'throw new DirectSessionError("offer open outcome unknown; reconcile this channel at finality before retrying", expectedId, { cause });',
     'console.error(`[flop-cause] offer open cause code=${cause?.code ?? cause?.name ?? "unknown"} status=${cause?.status ?? ""} txHash=${cause?.txHash ?? ""} message=${cause instanceof Error ? cause.message : String(cause)}`); throw new DirectSessionError(`offer open outcome unknown; reconcile this channel at finality before retrying [cause code=${cause?.code ?? cause?.name ?? "unknown"} status=${cause?.status ?? ""} txHash=${cause?.txHash ?? ""} message=${cause instanceof Error ? cause.message : String(cause)}]`, expectedId, { cause });'),
    ("dist/compute-channel/direct-session.js",
     'throw new DirectSessionError("open submission outcome unknown; retain the original intent and reconcile before retrying", preparedId, { cause });',
     'console.error(`[flop-cause] force open cause code=${cause?.code ?? cause?.name ?? "unknown"} status=${cause?.status ?? ""} txHash=${cause?.txHash ?? ""} message=${cause instanceof Error ? cause.message : String(cause)}`); throw new DirectSessionError(`open submission outcome unknown; retain the original intent and reconcile before retrying [cause code=${cause?.code ?? cause?.name ?? "unknown"} status=${cause?.status ?? ""} txHash=${cause?.txHash ?? ""} message=${cause instanceof Error ? cause.message : String(cause)}]`, preparedId, { cause });'),
    # P0 2026-12-27: session run submits via chain.submit ->
    # watchTransaction -> transaction-signer signAndSend, NOT signMortal.
    # Unpatched = tip 0 + default era 512, never packs at 100x.
    ("dist/transaction-signer.js",
     'export function signAndSend(tx, account, callback) {\n    return isExternalSigner(account)\n        ? tx.signAndSend(account.address, { signer: account.signer }, callback)\n        : tx.signAndSend(account, callback);\n}',
     'export function signAndSend(tx, account, callback) {\n    const tip = BigInt(process.env.FLOP_TIP_PLANCK || "0");\n    const era = Number(process.env.FLOP_ERA_BLOCKS || "32");\n    const opts = { ...(tip > 0n ? { tip } : {}), ...(era > 0 ? { era } : {}) };\n    return isExternalSigner(account)\n        ? tx.signAndSend(account.address, { signer: account.signer, ...opts }, callback)\n        : tx.signAndSend(account, opts, callback);\n}'),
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
    print("sdk timeout+fee+tip+era+watch420+cause patch applied: turn 240_000, settlement cap 420000n, watch 420_000, fee ceiling 100x, tip env FLOP_TIP_PLANCK, era64/32, tx-signer tip+era, cause logged")
else:
    print("sdk timeout+fee+tip+era+watch420+cause patch already present: turn 240_000, settlement cap 420000n, watch 420_000, fee ceiling 100x, tip env FLOP_TIP_PLANCK, era64/32, tx-signer tip+era, cause logged")
PY
rc=$?
[ $rc -ne 0 ] && exit $rc
node --check "$SDK_DIR/dist/compute-channel/transport-http.js" || exit 3
node --check "$SDK_DIR/dist/compute-channel/direct-session-chain.js" || exit 3
node --check "$SDK_DIR/dist/compute-channel/fee-guard.js" || exit 3
node --check "$SDK_DIR/dist/compute-channel/flop-submitter.js" || exit 3
node --check "$SDK_DIR/dist/watch-transaction.js" || exit 3
node --check "$SDK_DIR/dist/compute-channel/direct-session.js" || exit 3
node --check "$SDK_DIR/dist/transaction-signer.js" || exit 3
exit 0
