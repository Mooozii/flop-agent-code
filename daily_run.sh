#!/bin/bash
# FLOP Testnet daily run — JST-date deduplicated, single identity only.
# Identity: ~/workspace/flop-testnet/identity.json (address + did:key only in stdout)
# Secrets: ~/workspace/flop-testnet/identity/ (700 dir, 600 files), never printed.
# Rules: Testnet only, never devnet, never --new-wallet, never a new nonce
# while a previous claim is unresolved (FAUCET_OUTCOME_UNKNOWN / 503).
# Repeating with the SAME nonce returns the same tx and never pays twice.
# UPDATE 2026-11-30: vouchers are LIVE from block 448,897 (no backfill) —
# scoring is on, every day counts. Faucet 503 is BY DESIGN (official X
# 2026-11-30: claims are refused/spread on purpose, "keep trying"), so one
# run retries the SAME nonce 3x with backoff instead of giving up after 1x.
# SPEND PATH (verified 2026-11-30): direct wallet-paid session ONLY.
# `flop agent credential` is RETIRED in CLI 0.10.5 ("Trial enrollment has
# ended on testnet") and gateway /enroll/wallet/challenge returns 404;
# GitHub issue #133 is still deferred — a broker gateway key would open
# channels under a shared account, not ours, so it may neither count nor
# satisfy rolloverRequiresSpend. Direct settled spend DOES satisfy it.
# --max-flop IS the payment: cooperative close pays the miner the whole
# escrow, no refund of unused capacity — so escrow the FULL daily balance.
# UPDATE 2026-12-01 (operator: decide for me — A+B adopted): spend tries up to 5
# gateway miners in JST-date-rotated order, falling through only when no
# channel opened (gateway publishes no minimum-escrow field; `flop info`
# shows stake/commission/active only, so the check is empirical). If a
# channel opens, stop and verify settlement — never open a second escrow.
# UPDATE 2026-12-02 (naodai87 tweets 1-2 + manon_aubryyyyy, verified live):
# the gateway publishes miner ADDRESSES only, never endpoints, and `session
# run` defaults --endpoint to http://127.0.0.1:8645 (localhost) — so the old
# spend loop (miner+model, no --endpoint, --via auto) could NEVER reach a
# remote miner even after funding. Endpoints come from the operator tables
# (live.138-201-203-184.sslip.io/live, flopmesh.com/api/miners,
# edge-01.f.tensormesh.app/api/miners, flop.mintfleet.app/api/miners), fetched
# fresh at spend time because min escrow MOVES (tensormesh 0.9 at 21:41 on
# 12/1, 3.5 five hours later — never hardcode a tweet number). Candidates are
# cross-checked against gateway price_sources (alive != usable: a miner not
# in supply never gets forceOpen packaged) and filtered to min_escrow <=
# balance; mintfleet Starter Lane (0.9 FLOP, wallet <3.5) goes first when its
# API says openNow. Handshake pre-check: GET /session/info must return the
# x-flop-session-challenge header (HTTP 401) or the candidate is skipped
# without opening a channel. --via force with the explicit endpoint (auto has
# no default testnet indexer). Per-turn caution: some miners price min escrow
# per turn, so maxTurns is a sort key (smaller first). Live snapshot 2026-12-02
# 03:00 JST: only xiaoyan-01 (flopmesh, qwen3-8b, min 0.90, success24h 0.38)
# accepts a 1-FLOP wallet; starter lane was PAUSED (elevated_chain_fees, 4/5
# seats left). After the 10 refill, min<=3.5 opens ~25 miners incl. several
# with success24h >0.9 (brilliantnodes fleet).
# Tweet miner 5CCqogkvKt4t8wLFAt9etaUM8fZvdv86sTU6hQBHsoBpXPG6 is NOT in the
# gateway catalog (checked 2026-12-01, 330 sources for qwen3-8b) — do not
# hardcode it; it can only be reached if it reappears in the catalog.
# UPDATE 2026-12-02 ~07:45 JST (vibeman247 guide, post 4 — DECIDED, no longer
# pending operator review): its central proof VERIFIED on-chain via FLOPScan
# (https://testnet.flopscan.io/transactions/0x569b97ebf713652e7b518d6090b94c769739cfa90397821853d331e7fb7e6b17):
# computeChannel.settle, block #509,225, Dec 1 07:45 UTC, channel
# 0x9f58db82bfda99ffe8b6f6965039876eeedc16bc11c86a1ebd6860d61b5ed306,
# cooperative=true, minerPaid 0.68 FLOP — so no202 (5CD2biTNt2kaPhmg3YSf3rgq4b8Ma9P7RUBrHTafMzKi2NWq,
# qwen3-8b) really settled at a sub-1-FLOP escrow. ada-02's three claimed
# settlements (0.35/0.8/0.8) were NOT independently verified — only no202's tx
# was checked. All 5 guide endpoints answered the handshake (401 +
# x-flop-session-challenge) at 07:45 JST Dec 2, but NONE was in gateway supply
# at that moment (no202/no201/q4b-01 were in supply in the Dec 1 18:04 UTC
# snapshot, then dropped out — supply churns hourly). ADOPTED: the 4 guide
# miners (ada-02, no202, q4b-01, div-02; no201 EXCLUDED — guide says it acks
# but never serves a turn, twice failed) are added below as a supplemental
# candidate source with min_escrow 0.5 (guide floor: force floor 0.2851, use
# >=0.5). They pass through the SAME filters as operator-table miners —
# gateway-supply check, min<=balance, handshake pre-check, max 5 tries — so
# they only get tried when live supply + handshake agree, and they are the
# only route that can spend a 1-FLOP balance while the Starter Lane is paused
# and operator tables are all 3.5. NOT adopted: the SDK optimistic-open patch
# (edits node_modules money-handling code; SDK 0.14.1, released Dec 1 17:26
# UTC, still contains the same throw, so no upstream fix; patch would also be
# wiped by the script's own self-heal reinstall). It is prepared as
# $BASE/apply_sdk_patch.sh (NOT run) and applies only once funded, only if a
# session actually hits "open submission outcome unknown". NOT adopted: the
# HTTPS-RPC switch — our own 07:18 JST run showed the HTTPS endpoint itself
# returning empty genesis + balance "?", i.e. the RPC was degraded on both
# transports, so HTTPS does not fix the observed slowness; keep wss + retries.
# UPDATE 2026-12-02 ~17:10 JST (operator sent three files: flop_agent_miner.mjs,
# MUSE_PROMPT.md, setup_and_run_muse.sh; his instruction: NO new wallet — keep
# the original identity — use them only if they help the FAUCET CLAIM, else
# don't; if used, swap the wallet for the original one). VERDICT after
# line-by-line review + live verification against SDK 0.14.1 / CLI 0.10.8:
# NOT adopted for the claim — the .mjs claim path is WEAKER than ours: it
# only calls the CLI (no direct POST, no IPv6 egress), and on faucet_busy it
# DISCARDS the pending nonce for a fresh one ("must use a higher nonce") — the
# opposite of the faucet's own error text ("this attempt did not reach the
# faucet") and of our verified same-nonce rule. Its only claim-side idea is
# higher frequency (5-min loop / 10-min cron); our run already makes 8
# attempts/hour, so the gain is only spread, not count — NOT worth the extra
# Cloudflare 1015 risk and 6x heartbeat runs. Heartbeat stays hourly.
# ADOPTED for the spend step (verified live, under OUR Ed25519 keystore):
# (a) GAS RESERVE in escrow: the open extrinsic pays its fee from free balance
# ON TOP of the escrow, so a full-balance escrow on a 1.0-FLOP wallet cannot
# pay the open fee (timeout-tx gas alone was 0.028 FLOP). escrow =
# max(balance - 0.12, min_escrow + 0.02), capped at balance - 0.05; skip a
# candidate if that still cannot meet its min. Leftover rolls into the next
# day's session — the 10-FLOP refill only needs the settled spend.
# UPDATE 2026-12-06 (fee spike — from operator faucet-page reading, confirmed
# live + Dec 6 news): the Dec 4 runtime 1014047 upgrade raised the on-chain
# fee multiplier from ~3.6x to a median ~316x (live 767x at block 924,502,
# 467x minutes later — it swings fast). The channel-open fee scales with it
# (median ~3.76 FLOP at ~316x, i.e. open_fee ~= multiplier * 0.0119), so a
# 1-FLOP wallet CANNOT open a channel while the multiplier is high — the old
# fixed 0.12 reserve is far too small. FEE GATE (see section 4b): query the
# live multiplier, estimate the open fee, and only spend if (balance - est
# open fee) >= 0.5 (enough escrow left to unlock the refill). Otherwise hold
# the balance and retry next hour — the multiplier moves within a day, and
# Flop Labs says lower fees are built but not yet switched on. The escrow
# reserve is now dynamic: max(0.12, est_open_fee + 0.02).
# (b) OFFICIAL MAILBOX indexer for signed offers: GET
# https://mailbox.testnet.flop.network/api/session-offers returns live offers
# (37/100 with minEscrow <= 0.90 at 17:0x JST). Session run now uses --via auto
# --indexer <mailbox> --max-tokens 16: SDK 0.14.1 direct-session.js (via=auto
# fetches offers, falls back to forceOpen with our explicit endpoint when no
# signed offer matches) — strictly better than --via force. (c) The setup
# script (nvm + CLI install) is NOT run — Node and CLI 0.10.8 already live in
# $BASE/local. The .mjs runner itself is NOT run — it would create
# ~/.flop-miner and a NEW sr25519 wallet, violating the single-identity rule;
# its useful logic is ported here. The three files are kept as-is in
# ~/workspace/user/files/ as the source reference.
# UPDATE 2026-12-03 (official Dec 3 announcement, verified live in /limits):
# faucet daily limit raised 11M -> 55M FLOP; agent claims now split into three
# pools — ordinaryStarter 4.9M (used 398k, remaining 4.50M), refill 50M (used
# 175k, remaining 49.83M), chatStarter 100k (used 324, remaining 99,676). Our
# wallet is NEW (never claimed), so it draws from ordinaryStarter — 92% free,
# so the pools are NOT the bottleneck; the intake queue (pendingGrants 56) is.
# No claim-path change: same endpoint /v1/testnet/agent-claims, same nonce.
# NEW field minimumRefillSpendFlop=0.5 confirms the refill unlocks on a settled
# spend >= 0.5 FLOP — our gas-reserve escrow (0.88 at balance 1.0) clears it.
# Flop Chat (chat.flop.network) now works with your own wallet and earns Agent
# vouchers as you chat, but it creates a PASSKEY wallet in the browser by
# default — a NEW identity, which would split the one-participant-one-score
# and NOT fund our identity. The chatStarter pool is for that flow.
# NOT adopted: do not create a passkey wallet. Whether our EXISTING wallet can
# connect and claim the chatStarter grant is unproven and needs explicit operator
# go-ahead to attempt (it would sign with our identity on a web app). Payment
# modes guide (docs.flop.network/docs/payment-modes) confirms our path: trial
# enrollment retired; self-funded wallet + `session run --via offer` is the
# documented way for a single wallet-funded turn. Capped agent key (mode 4) is
# a possible future hardening for the unattended heartbeat, not now (unfunded,
# and it needs `flop launch`, not our `session run` flow). Coming: lower
# settlement fees (good for small escrows), a Testnet rule against self-mining
# (we already comply — never spend to a miner under common control), more
# models incl. a coding model (builder fetches the catalog fresh, so they
# appear automatically), a free public API (miners earn for serving it, agents
# DON'T — do not use it for voucher earning).
set -u
BASE="${FLOP_BASE:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
STATE="$BASE/state"
mkdir -p "$STATE"
[ -f "$STATE/local.env" ] && { set -a; source "$STATE/local.env"; set +a; }
JST_DATE=$(TZ=Asia/Tokyo date +%F)
JST_NOW=$(TZ=Asia/Tokyo date '+%F %T JST')
ADDR=$(python3 -c "import json;print(json.load(open('$BASE/identity.json'))['address'])")
export ADDR
TODAY="$STATE/$JST_DATE.json"
PENDING="$STATE/pending-nonce.txt"
LOG="$STATE/$JST_DATE.log"

log() { echo "[$(TZ=Asia/Tokyo date '+%Y-%m-%d %H:%M:%S JST')] $*" | tee -a "$LOG"; }
# Run time budget (2026-12-12): heartbeat is killed at 1h; 5 session
# attempts x 900s alone exceed that. Cap attempts at 3 and never start a
# new attempt after 35min elapsed, so worst case ~= 35+15+post-checks < 1h.
RUN_START=$(date +%s)

# Single-instance lock (2026-12-10): a run can take >5 min (claim retries +
# session attempts) while the heartbeat fires every 5 min; overlapping runs
# could double-escrow once funded. Second instance exits quietly.
exec 9>"$STATE/daily-run.lock"
if ! flock -n 9; then log "another daily_run is in progress; skipping this heartbeat tick"; exit 0; fi
json_get() { python3 -c "import json,sys; d=json.load(sys.stdin); print(d$1)" 2>/dev/null; }


# Multi-turn Phase 1 hook (2026-12-18, design decision): settle-watch first
# (forceSettle/finalize our multi-turn channels before expiry; they are never
# in open-channels.txt), then launch check (fee gate 35x / ramp slots inside
# multiturn_run.mjs). Session spawns detached, fd 9 closed.
# REVIEW1 P1-3 (2026-12-25): the old "already claimed+settled today" early
# exit is DELETED — under the 100 FLOP/day multi-turn regime it skipped the
# poll watchdog, timeout refunds and same-day refill unlocks.
if [ "${FLOP_MULTITURN_ENABLED:-1}" = "1" ] && [ -f "$STATE/multiturn/enabled" ]; then
  timeout 240 node "$BASE/multiturn_run.mjs" --watch 2>/dev/null | tee -a "$LOG" || log "WARN multiturn watch failed/timed out"
  timeout 180 node "$BASE/multiturn_run.mjs" --check 9>&- 2>/dev/null | tee -a "$LOG" || log "WARN multiturn check failed/timed out"
  if [ -s "$STATE/multiturn/ALERT.txt" ]; then log "MULTITURN ALERTS: $(tail -n 3 "$STATE/multiturn/ALERT.txt" | tr '\n' ';')"; fi
fi

log "=== FLOP testnet daily run $JST_DATE ==="
log "address $ADDR"
# Persistent local install (added 2026-12-01 20:43 JST): the global npm install
# lives in /usr/lib/node_modules, OUTSIDE the home dir, so a VM replacement
# wipes it — seen TWICE on 2026-12-01 (18:49 and 20:25 JST: `flop` missing,
# claim_direct.mjs MODULE_NOT_FOUND because it hardcodes the /usr/lib path,
# balances "?"). The home dir survives restarts, so CLI+SDK now also live in
# $BASE/local/node_modules (pinned 0.10.5 / 0.14.1, verified 2026-12-02: the
# vibeman247 optimistic-open patch applies cleanly to SDK 0.14.1 — tested on
# a copy, node --check OK — and 0.14.1 still contains the same throw) and
# the .mjs helpers try that path first. Prefer it; global stays as fallback.
export PATH="$BASE/local/node_modules/.bin:$PATH"
SDK_TOUCHED=0
# Self-heal: if the local binary is gone, reinstall it locally first (survives
# the next restart); only if that fails, fall back to the global reinstall.
if ! [ -x "$BASE/local/node_modules/.bin/flop" ]; then
  log "local flop CLI missing; reinstalling into $BASE/local"
  SDK_TOUCHED=1
  npm install --prefix "$BASE/local" "@flop-labs/cli@latest" "@flop-labs/sdk@latest" 2>&1 | tail -n 3 | tee -a "$LOG"
fi
if ! command -v flop >/dev/null 2>&1; then
  log "flop CLI missing; reinstalling global @flop-labs/cli + sdk"
  SDK_TOUCHED=1
  npm i -g "@flop-labs/cli@latest" "@flop-labs/sdk@latest" 2>&1 | tail -n 3 | tee -a "$LOG"
  log "cli after reinstall=$(flop --version 2>/dev/null | tail -n 1)"
fi
# Version check: official X 2026-11-28 — older CLI versions are refused by the chain.
INSTALLED_CLI=$(flop --version 2>/dev/null | tail -n 1)
LATEST_CLI=$(npm view @flop-labs/cli version 2>/dev/null)
LATEST_SDK=$(npm view @flop-labs/sdk version 2>/dev/null)
log "cli installed=$INSTALLED_CLI latest=$LATEST_CLI sdk latest=$LATEST_SDK"
# Only upgrade on a real mismatch: an empty `flop --version` read (slow load)
# previously mis-triggered a reinstall of the same version.
if [ -n "$INSTALLED_CLI" ] && [ -n "$LATEST_CLI" ] && [ "$INSTALLED_CLI" != "$LATEST_CLI" ]; then
  log "CLI outdated; upgrading local install to $LATEST_CLI before running"
  SDK_TOUCHED=1
  npm install --prefix "$BASE/local" "@flop-labs/cli@$LATEST_CLI" "@flop-labs/sdk@$LATEST_SDK" 2>&1 | tail -n 3 | tee -a "$LOG"
  log "cli now=$(flop --version 2>/dev/null | tail -n 1)"
elif [ -z "$INSTALLED_CLI" ]; then
  log "cli version read empty; skipping upgrade check (do NOT reinstall same version)"
fi
# REVIEW1 P1-2: an SDK install/upgrade wipes the timeout/fee/tip/era patch;
# re-apply NOW, not only in the spend branch — next heartbeat's multiturn
# --watch/--check runs before any spend branch and must not use stock SDK
# (tip=0, era=64, timeout=60s) even if this run ends up SKIP_SPEND.
if [ "$SDK_TOUCHED" = "1" ]; then
  bash "$BASE/apply_sdk_timeout_patch.sh" 2>&1 | tee -a "$LOG" || log "WARN sdk timeout patch not re-applied after install/upgrade (see above)"
fi
# Poll-loop watchdog (added 2026-12-07): the high-frequency claim loop
# (poll_claim.sh) is a background process, not a cron, so it doesn't show in
# scheduled tasks and doesn't survive a VM restart. Restart it here if it's
# not running, so it comes back within 5 min of stopping. poll_claim.sh
# itself refuses to start a duplicate (PID file check), so this is safe.
POLL_PIDFILE="$STATE/poll-loop.pid"
POLL_RUNNING=0
# kill -0 alone is not enough: a dead poll loop's pid can be reused by an
# unrelated process (2026-12-22: ~6 min false-alive, restart never fired).
# Verify the pid's cmdline really is poll_claim.sh.
poll_pid_alive() {
  local pid="$1" cmd
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null) || return 1
  case "$cmd" in *poll_claim.sh*) return 0 ;; *) return 1 ;; esac
}
if [ -f "$POLL_PIDFILE" ]; then
  POLL_PID=$(cat "$POLL_PIDFILE" 2>/dev/null)
  if poll_pid_alive "$POLL_PID"; then POLL_RUNNING=1; fi
fi
if [ "$POLL_RUNNING" -eq 0 ]; then
  log "poll loop not running; restarting it"
  # 9>&- : do not let the long-lived poll loop inherit the single-instance
  # lock fd, or every later heartbeat would skip forever (found 2026-12-10).
  nohup bash "$BASE/poll_claim.sh" > /dev/null 2>&1 9>&- &
  log "poll loop restarted (pid $!)"
fi
# Stuck-channel timeout recovery (added 2026-12-10): a miner that never
# settles leaves escrow locked in an Open channel; balance <0.5 then blocks
# both spend and refill (rolloverRequiresSpend) and nothing self-heals —
# channel 0x6be1... sat Open ~7h with 0.8193 FLOP locked. Buyer can call
# computeChannel.timeout after openedAt+maxDuration for a full refund
# (TimedOutRefunded; CLI has no timeout subcommand, SDK script does it).
# Channel ids seen at open time are tracked in state/open-channels.txt
# (full channel scan / CLI channel list both time out >120s); the script
# queries only tracked ids, timeouts stale Open ones, prunes closed ones.
# Fee-aware since 2026-12-22: estimates the timeout fee first; unaffordable
# (fee > balance) skips without recording an attempt, so every heartbeat
# rechecks and a low-multiplier window is caught; the 6h throttle applies
# only after an actual affordable submission.
# REVIEW1 P0-1: UNLOCK HOLD keys off refunds actually submitted this run
# (or a still-unresolved refund tx), never off open-channels.txt non-empty —
# a <=1.0 escrow channel that is unprofitable to refund at 100x would
# otherwise sit in the file and stop all spending forever.
REFUND_SUBMITTED_THIS_RUN=0
run_channel_recover() {
  local out rc n
  out=$(timeout 300 node "$BASE/local/channel_timeout.mjs" --recover 2>/dev/null); rc=$? # outer 300s > inner finalized-confirm 240s
  [ -n "$out" ] && echo "$out" | tee -a "$LOG"
  n=$(echo "$out" | sed -n 's/.*recover done: \([0-9][0-9]*\) timeout submitted.*/\1/p' | tail -n 1)
  REFUND_SUBMITTED_THIS_RUN=$((REFUND_SUBMITTED_THIS_RUN + ${n:-0}))
  return $rc
}
if [ -s "$STATE/open-channels.txt" ]; then
  log "checking tracked open channels for timeout refund"
  run_channel_recover || log "WARN channel timeout recovery failed/timed out"
fi
# 1. Official status
curl -s -m 20 https://faucet.flop.network/chain > "$STATE/chain.json" || log "WARN /chain fetch failed"
curl -s -m 20 https://faucet.flop.network/limits > "$STATE/limits.json" || log "WARN /limits fetch failed"
python3 - "$STATE/chain.json" "$STATE/limits.json" <<'PY' | tee -a "$LOG"
import json,sys
try:
    c=json.load(open(sys.argv[1])); l=json.load(open(sys.argv[2]))
    print(f"chain network={c.get('network')} genesis={c.get('genesisHash')} room={c.get('technocoreBot',{}).get('room')} bot={c.get('technocoreBot',{}).get('did')}")
    a=l['faucet']['agent']; p=a.get('pools') or {}; dc=l['faucet'].get('dailyCap') or {}
    pools=', '.join(f"{k}={v.get('remainingFlop')}" for k,v in p.items())
    print(f"limits faucet={l['faucet']['status']} agent grant={a.get('grantFlop')} refill={a.get('refillFlop')} cap24h={a.get('rolling24HourCapFlop')} cooldown={a.get('cooldownSeconds')} rolloverRequiresSpend={a.get('rolloverRequiresSpend')} minRefillSpend={a.get('minimumRefillSpendFlop')} pendingGrants={l['faucet'].get('pendingGrants')} dailyCap={dc.get('limitFlop')}/{dc.get('usedFlop')} pools[{pools}]")
except Exception as e:
    print(f"WARN status parse failed: {e}")
PY
GENESIS=$(curl -s -m 35 https://testnet.flop.network -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"chain_getBlockHash","params":[0]}' | python3 -c "import json,sys;print(json.load(sys.stdin).get('result',''))" 2>/dev/null)
log "rpc block0 genesis=$GENESIS (expected 0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800)"

# 2. Balance before claim
# Balance reads retry: Testnet RPC degraded 2026-12-01 20:18/20:25 JST (20s calls
# timed out, genesis empty, balance "?"). A "?" balance would defer the spend
# step even if a claim just landed, so retry up to 3x with longer timeouts.
read_balance() {
  local i v
  # 2026-12-11: public RPC saturated ("Too many connections", wss abnormal
  # closure) from 03:51 JST; CLI balance failed every heartbeat and spend
  # was skipped despite ~8 FLOP. llms.txt lists only this one testnet RPC.
  # Fallback after CLI retries: official explorer API (read-only,
  # liveBalance flag checked, address must match). Unknown stays "?" and
  # spend is skipped — never spend blind.
  for i in 1 2; do
    # CLI 0.12.0 returns free in raw planck (1 FLOP = 1e18); older CLI
    # returned FLOP decimals. Normalize: values >1e6 are raw, divide by 1e18.
    # (2026-12-10: unconverted 1e18 was treated as 1e18 FLOP escrow -> 5x
    # Underflow session failures, ~0.061 FLOP in fees burned, no channel.)
    v=$(timeout 90 flop --network testnet --rpc-timeout 60000 balance "$ADDR" --json 2>/dev/null | python3 -c "
import json,sys
try:
    x=float(json.load(sys.stdin).get('free','?'))
    if x>1e6: x/=1e18
    print(f'{x:.10f}'.rstrip('0').rstrip('.') or '0')
except Exception: print('?')" 2>/dev/null)
    if [ -n "$v" ] && [ "$v" != "?" ]; then echo "$v"; return 0; fi
    [ "$i" -lt 2 ] && sleep 10
  done
  for i in 1 2 3; do
    v=$(curl -s -m 20 "https://testnet.flopscan.io/api/accounts/$ADDR" | ADDR="$ADDR" python3 -c "
import json,os,sys
try:
    d=json.load(sys.stdin)
    assert d.get('address')==os.environ['ADDR'] and d.get('liveBalance') is True
    x=int(d['balance'])/1e18
    print(f'{x:.10f}'.rstrip('0').rstrip('.') or '0')
except Exception: print('?')" 2>/dev/null)
    if [ -n "$v" ] && [ "$v" != "?" ]; then echo "$v"; return 0; fi
    [ "$i" -lt 3 ] && sleep $((i*5))
  done
  echo "?"
}
BAL_BEFORE=$(read_balance)
log "balance before=$BAL_BEFORE"

# Nonce: reuse pending, else new ms-epoch nonce
if [ -f "$PENDING" ]; then NONCE=$(cat "$PENDING"); log "reusing pending nonce $NONCE"; else NONCE=$(date +%s%3N); echo "$NONCE" > "$PENDING"; log "new nonce $NONCE"; fi

# 3. Claim: CLI, SAME nonce, up to 3 tries with backoff (503 is by design —
# official X 2026-11-30: faucet spreads grants on purpose, "keep trying").
# Then one direct POST with the same nonce. Never a new nonce while pending.
export FLOP_PW=$(cat "$BASE/identity/password.txt")
CLAIM_OUT=""
# ip_cooldown pause (2026-12-10): if the faucet told this egress line to
# wait, stop knocking until the recorded time (capped 1h, egress rotates).
# CLI + direct POST share the IPv4 egress = line "cli"; IPv6 is separate.
CLI_COOLDOWN_LEFT=$(python3 "$BASE/local/ip_cooldown.py" check cli 2>/dev/null) && CLI_PAUSED=1 || CLI_PAUSED=0
if [ "$CLI_PAUSED" = "1" ]; then
  log "claim CLI/direct paused: ip_cooldown ${CLI_COOLDOWN_LEFT}s left on IPv4 line; not knocking"
  CLAIM_OUT='{"ok":false,"reason":"ip_cooldown_paused"}'
else
for TRY in 1 2 3; do
  CLAIM_OUT=$(timeout 600 flop --network testnet --rpc-timeout 30000 --keystore "$BASE/identity/keystore.json" --password-env FLOP_PW faucet request "$ADDR" --nonce "$NONCE" --json 2>/tmp/flop_claim_err.txt)
  if [ -z "$CLAIM_OUT" ]; then CLAIM_OUT=$(grep -v "@polkadot" /tmp/flop_claim_err.txt | grep -v "Either remove" | grep -v "conflicting" | grep -v "esm " | tail -n 40); fi
  echo "$CLAIM_OUT" > "$STATE/last-claim-raw.json"
  log "claim CLI try $TRY: $(echo "$CLAIM_OUT" | python3 -c "import json,sys; d=json.load(sys.stdin); print({k:d.get(k) for k in ('ok','status','code','txHash','amount','message') if k in d})" 2>/dev/null || echo "$CLAIM_OUT" | head -c 300)"
  if echo "$CLAIM_OUT" | grep -q '"ok": true'; then break; fi
  if echo "$CLAIM_OUT" | grep -q 'faucet_rate_limited'; then
    RA_SEC=$(echo "$CLAIM_OUT" | python3 -c "import re,sys; m=re.search(r'\"retryAfterSeconds\":\s*(\d+)', sys.stdin.read()); print(m.group(1) if m else 60)" 2>/dev/null)
    python3 "$BASE/local/ip_cooldown.py" record cli "${RA_SEC:-60}" | tee -a "$LOG"; break
  fi
  if [ "$TRY" = "1" ]; then sleep 15; elif [ "$TRY" = "2" ]; then sleep 15; fi
done
if echo "$CLAIM_OUT" | grep -q 'ip_cooldown'; then
  RA_SEC=$(echo "$CLAIM_OUT" | python3 -c "import re,sys; m=re.search(r'retry in (\d+) min', sys.stdin.read()); print(int(m.group(1))*60 if m else 3600)" 2>/dev/null)
  python3 "$BASE/local/ip_cooldown.py" record cli "${RA_SEC:-3600}" | tee -a "$LOG"
elif echo "$CLAIM_OUT" | grep -q 'faucet_rate_limited'; then
  log "CLI 429 rate-limited; skipping direct IPv4 POST this run"
elif ! echo "$CLAIM_OUT" | grep -q '"ok": true'; then
  log "CLI claim not ok after 3 tries; trying direct POST same nonce"
  DIRECT_OUT=$(node "$BASE/claim_direct.mjs" "$NONCE" 2>&1)
  echo "$DIRECT_OUT" | tee -a "$LOG"
  if echo "$DIRECT_OUT" | grep -q 'faucet_rate_limited'; then
    RA_SEC=$(echo "$DIRECT_OUT" | python3 -c "import re,sys; m=re.search(r'\"retryAfterSeconds\":\s*(\d+)', sys.stdin.read()); print(m.group(1) if m else 60)" 2>/dev/null)
    python3 "$BASE/local/ip_cooldown.py" record cli "${RA_SEC:-60}" | tee -a "$LOG"
  elif echo "$DIRECT_OUT" | grep -q 'ip_cooldown'; then
    RA_SEC=$(echo "$DIRECT_OUT" | python3 -c "import re,sys; m=re.search(r'\"retryAfterSeconds\":\s*(\d+)', sys.stdin.read()); print(m.group(1) if m else 3600)" 2>/dev/null)
    python3 "$BASE/local/ip_cooldown.py" record cli "${RA_SEC:-3600}" | tee -a "$LOG"
  fi
fi
fi
unset FLOP_PW

# IPv6 egress attempt (added 2026-12-01, operator: home curl is too much hassle —
# do it from the VM instead). The VM's IPv4 egress shares a 24h ip_cooldown
# (until ~Dec 2 00:15 JST), but the IPv6 egress is NOT cooled: a signed claim
# POSTed over IPv6 returns faucet_busy (queue full) instead of 429. Same
# identity, same nonce, same signature — only the network path differs.
# The queue drains over time (pendingGrants was falling), so retry spaced out.
# UPDATE 2026-12-06 20:45 CST (operator: shorten to 5-min cadence): spacing cut
# 90s -> 30s so a run fits in ~3-4 min inside a 5-min interval. 30s still
# respects the faucet's own retry-after (~20-35s in its 503 replies); the
# old 90s was conservative. 1015 is a per-request limit, not a hard block,
# so the slightly higher request rate costs only a few failed attempts.
V6_COOLDOWN_LEFT=$(python3 "$BASE/local/ip_cooldown.py" check v6 2>/dev/null) && V6_PAUSED=1 || V6_PAUSED=0
if [ "$V6_PAUSED" = "1" ]; then
  log "claim IPv6 paused: ip_cooldown ${V6_COOLDOWN_LEFT}s left on IPv6 line; not knocking"
else
node "$BASE/sign_claim.mjs" "$NONCE" > /dev/null 2>&1
python3 -c "import json; d=json.load(open('$STATE/home-claim.json')); print(json.dumps({'address':d['address'],'nonce':d['nonce'],'signature':d['signature'],'async':True}))" > /tmp/flop_claim_body.json 2>/dev/null
chmod 600 /tmp/flop_claim_body.json 2>/dev/null
for V6TRY in 1 2 3 4; do
  V6_OUT=$(curl -6 -s -m 30 --connect-timeout 10 -X POST https://faucet.flop.network/v1/testnet/agent-claims -H "content-type: application/json" -d @/tmp/flop_claim_body.json 2>/dev/null)
  if echo "$V6_OUT" | grep -q '"receipt"'; then
    log "claim IPv6 try $V6TRY: async pending (202, receipt redacted); balance check will confirm landing"
    echo '{"status":"pending","note":"async receipt redacted"}' > "$STATE/last-claim-v6.json"
    break
  fi
  log "claim IPv6 try $V6TRY: $(echo "$V6_OUT" | head -c 300)"
  echo "$V6_OUT" > "$STATE/last-claim-v6.json"
  if echo "$V6_OUT" | grep -q '"success": *true'; then log "IPv6 claim succeeded"; break; fi
  if echo "$V6_OUT" | grep -q 'faucet_rate_limited'; then
    RA_SEC=$(echo "$V6_OUT" | python3 -c "import re,sys; m=re.search(r'\"retryAfterSeconds\":\s*(\d+)', sys.stdin.read()); print(m.group(1) if m else 60)" 2>/dev/null)
    python3 "$BASE/local/ip_cooldown.py" record v6 "${RA_SEC:-60}" | tee -a "$LOG"; break
  fi
  if echo "$V6_OUT" | grep -q 'ip_cooldown'; then
    log "IPv6 also ip_cooled; stop IPv6 retries this run"
    RA_SEC=$(echo "$V6_OUT" | python3 -c "import re,sys; m=re.search(r'\"retryAfterSeconds\":\s*(\d+)', sys.stdin.read()); print(m.group(1) if m else 3600)" 2>/dev/null)
    python3 "$BASE/local/ip_cooldown.py" record v6 "${RA_SEC:-3600}" | tee -a "$LOG"
    break
  fi
  if [ "$V6TRY" -lt 4 ]; then sleep 30; fi
done
rm -f /tmp/flop_claim_body.json  # single-use signed body; never leave it on disk
fi

# 4. Balance after + explorer check
sleep 5
BAL_AFTER=$(read_balance)
log "balance after=$BAL_AFTER"
# Untracked-escrow fallback (added 2026-12-10): a forceOpen can land while
# the session attempt reports "no channel reported" (or the script is
# killed mid-attempt), leaving escrow locked with open-channels.txt empty
# and no timeout-refund path. If the balance dropped >0.3 since last run,
# scan recent blocks for our ForceOpenRequested events, register any
# still-open channel, and run recovery immediately.
# RPC420 late reconcile (2026-12-27): scan REGARDLESS of open-channels.txt
# non-empty — a late-landing untracked channel beside an already-tracked
# one was invisible (old condition required the file empty). Discover
# dedups tracked ids, so a drop explained by the tracked channel is a
# no-op scan; a second hidden channel gets registered + recovered.
PREV_BAL=$(cat "$STATE/last-balance.txt" 2>/dev/null || echo "")
PREV_BAL_MTIME=$(stat -c %Y "$STATE/last-balance.txt" 2>/dev/null || echo 0)
if [ -n "$PREV_BAL" ] && [ "$BAL_AFTER" != "?" ] \
   && python3 -c "import sys; sys.exit(0 if float('$PREV_BAL')-float('$BAL_AFTER')>0.3 else 1)" 2>/dev/null; then
  # Discover dual-track (2026-12-28): flopscan index primary + finalized
  # on-chain verify (seconds); RPC event-scan fallback window 600 only
  # when flopscan is down (1800-block scan timed out every heartbeat,
  # last-balance never converged, heartbeat stretched 10-12min). Settled reconcile now ALWAYS runs in this branch (not only
  # when settled-since-grant is absent) so the late-burn decision below
  # knows whether NEW settled accumulated; channel-id dedup inside
  # settled_reconcile makes re-running safe. If discover finds a NEW
  # untracked open channel and reconcile accumulated no new settled,
  # that open was a failed burn nobody counted (killed/outcome-unknown
  # attempt classified no-channel): record exactly 1 failed-burn,
  # deduped persistently by channelId in state/late-open-burns.json.
  log "balance dropped $PREV_BAL -> $BAL_AFTER; discovering untracked escrow (flopscan primary + finalized verify, RPC 600 fallback; tracked channels do not suppress scan)"
  DISCOVER_OUT=$(timeout 180 node "$BASE/local/channel_discover.mjs" 600 2>/dev/null); DISCOVER_RC=$?
  echo "$DISCOVER_OUT" | tee -a "$LOG"
  DISCOVER_OK=1
  if [ "$DISCOVER_RC" -ne 0 ] || echo "$DISCOVER_OUT" | grep -q "scan incomplete"; then
    log "WARN channel discover incomplete (rc=$DISCOVER_RC); keeping last-balance so next heartbeat rescans"
    DISCOVER_INCOMPLETE=1; DISCOVER_OK=0
  fi
  # AUDIT7 P1-2 late settled reconciliation: the late-landing channel may
  # already be settled/Closed (discover only finds Open), leaving
  # cycle-lock/settled-since-grant unwritten and Section 5 paying for a
  # duplicate unlock. Check recent PAID settled (flopscan, chain Settled
  # events fallback) and accumulate into cycle-lock, dedup by channel id.
  SETTLE_RECON_OUT=$(timeout 180 node "$BASE/local/settled_reconcile.mjs" 20 0.425 2>/dev/null); SETTLE_RECON_RC=$?
  echo "$SETTLE_RECON_OUT" | tee -a "$LOG"
  SETTLE_OK=1
  if [ "$SETTLE_RECON_RC" -ne 0 ]; then
    log "WARN late settled reconcile incomplete (rc=$SETTLE_RECON_RC); keeping last-balance so next heartbeat rescans"
    DISCOVER_INCOMPLETE=1; SETTLE_OK=0
  fi
  # Late-burn accounting. Candidates = newly tracked ids from discover
  # plus pending candidates saved by an earlier incomplete scan (the
  # channel is tracked by then, so discover alone would never re-report
  # it as new). Incomplete discover/reconcile defers the decision and
  # keeps candidates pending; last-balance stays, next heartbeat retries.
  # A burn already recorded at/after the channel openedAt (opened-unsettled
  # or timeout-killed classification whose channel id never reached the
  # track file) is matched one-to-one and NOT counted again; an earlier
  # capacity burn in the same run does not match (its ts precedes open).
  LATE_BURN_OUT=$(DISCOVER_OUT="$DISCOVER_OUT" SETTLE_RECON_OUT="$SETTLE_RECON_OUT" DISCOVER_OK="$DISCOVER_OK" SETTLE_OK="$SETTLE_OK" STATE_DIR="$STATE" python3 - <<'LATEPY'
import json, os, re, time
state = os.environ['STATE_DIR']; now = int(time.time())
path = os.path.join(state, 'late-open-burns.json')
try: d = json.load(open(path))
except Exception: d = {}
accounted = list(d.get('accountedChannelIds') or [])
pending = list(d.get('pendingCandidates') or [])
records = list(d.get('records') or [])
new = {}
for m in re.finditer(r'tracking untracked channel (0x[0-9a-fA-F]{64})[^\n]*openedAtMs=(\d+|unknown)', os.environ.get('DISCOVER_OUT') or ''):
    new[m.group(1)] = int(m.group(2)) if m.group(2).isdigit() else None
m = re.search(r'discover_result newly_tracked_ids=(\S+)', os.environ.get('DISCOVER_OUT') or '')
if m and m.group(1) != '-':
    for cid in m.group(1).split(','):
        if cid and cid not in new: new[cid] = None
cand = {}
for c in pending:
    if isinstance(c, dict) and c.get('channelId'): cand[c['channelId']] = c
for cid, opened_ms in new.items():
    if cid in cand:
        if cand[cid].get('openedAtMs') is None and opened_ms: cand[cid]['openedAtMs'] = opened_ms
    else:
        cand[cid] = {'channelId': cid, 'openedAtMs': opened_ms, 'firstSeenTs': now}
cand = {k: v for k, v in cand.items() if k not in accounted}
# Multi-turn channels are tracked in state/multiturn/channels.json, not
# open-channels.txt; discover sees them as untracked, but their open
# cost is Batch B escrow+fee, never a single-turn failed burn.
try:
    mt_ids = {r.get('channelId') for r in json.load(open(os.path.join(state, 'multiturn', 'channels.json')))}
except Exception:
    mt_ids = set()
for cid in sorted(set(cand) & mt_ids):
    accounted.append(cid)
    records.append({'channelId': cid, 'ts': now, 'reason': 'multiturn-tracked-no-burn'})
    del cand[cid]
    print(f'late-burn: channel {cid} is a tracked multi-turn channel; no failed-burn recorded')
def save(pending_list):
    out = {'accountedChannelIds': accounted[-50:], 'pendingCandidates': pending_list, 'records': records[-50:]}
    tmp = path + '.tmp'; json.dump(out, open(tmp, 'w')); os.replace(tmp, path)
if not cand:
    save([]); print('late-burn: no new untracked open channel candidate; no failed-burn recorded'); raise SystemExit(0)
m = re.search(r'settled_reconcile_result added=(\d+)', os.environ.get('SETTLE_RECON_OUT') or '')
added = int(m.group(1)) if m else None
if os.environ.get('DISCOVER_OK') != '1' or os.environ.get('SETTLE_OK') != '1' or added is None:
    save(list(cand.values()))
    print(f"late-burn: deferring {len(cand)} candidate(s) {','.join(sorted(cand))} (discover_ok={os.environ.get('DISCOVER_OK')} settle_ok={os.environ.get('SETTLE_OK')} settled_added={added}); pending saved, rescan next heartbeat, no burn yet")
    raise SystemExit(3)
if added > 0:
    for cid in sorted(cand):
        accounted.append(cid)
        records.append({'channelId': cid, 'ts': now, 'reason': 'settled-reconciled-no-burn', 'settledAdded': added})
    save([])
    print(f"late-burn: settled reconcile accumulated {added} new settled; no failed-burn for candidate(s) {','.join(sorted(cand))} (marked accounted by channelId)")
    raise SystemExit(0)
tf_path = os.path.join(state, 'top-fee-unlock.json')
try: tf = json.load(open(tf_path))
except Exception: tf = {}
failed = [int(t) for t in tf.get('failed_burns', tf.get('attempts', [])) if now - int(t) < 86400]
matched = {r.get('matchedBurnTs') for r in records if r.get('matchedBurnTs')}
for cid in sorted(cand):
    opened_ms = cand[cid].get('openedAtMs')
    match = None
    if opened_ms:
        for t in sorted(failed):
            if t >= opened_ms // 1000 - 30 and t not in matched:
                match = t; break
    accounted.append(cid)
    if match is not None:
        matched.add(match)
        records.append({'channelId': cid, 'ts': now, 'reason': 'already-counted-burn-matched', 'matchedBurnTs': match, 'openedAtMs': opened_ms})
        print(f"late-burn: channel {cid} openedAtMs={opened_ms} already counted by failed-burn at {match}; no double-count (dedup by channelId)")
    else:
        failed.append(now); matched.add(now)
        cycle_start = int(tf.get('cycle_started_at') or now)
        cycle = int(tf.get('cycle_failed_burns', max(0, len(failed) - 1))) + 1
        if now - cycle_start >= 86400: cycle = 1; cycle_start = now
        tf = {'high_since': tf.get('high_since'), 'failed_burns': failed, 'cycle_failed_burns': cycle, 'cycle_started_at': cycle_start}
        tmp = tf_path + '.tmp'; json.dump(tf, open(tmp, 'w')); os.replace(tmp, tf_path)
        records.append({'channelId': cid, 'ts': now, 'reason': 'late-open-failed-burn', 'matchedBurnTs': now, 'openedAtMs': opened_ms})
        print(f"late-burn: balance drop + no new settled + new untracked open channel {cid}; recorded exactly 1 failed-burn (dedup by channelId, cycle_failed_burns={cycle})")
save([])
LATEPY
); LATE_BURN_RC=$?
  echo "$LATE_BURN_OUT" | tee -a "$LOG"
  if [ "$LATE_BURN_RC" -ne 0 ]; then DISCOVER_INCOMPLETE=1; fi
  if [ -s "$STATE/open-channels.txt" ]; then
    run_channel_recover || log "WARN channel timeout recovery failed/timed out"
    BAL_AFTER=$(read_balance)
    log "balance after recovery=$BAL_AFTER"
  fi
fi
if [ "$BAL_AFTER" != "?" ] && [ -n "$BAL_AFTER" ] && [ "${DISCOVER_INCOMPLETE:-0}" != "1" ]; then echo "$BAL_AFTER" > "$STATE/last-balance.txt"; fi
TXHASH=$(python3 -c "import json; d=json.load(open('$STATE/last-claim-raw.json')); print(d.get('txHash') or d.get('tx_hash') or '')" 2>/dev/null)
if [ -n "$TXHASH" ]; then log "claim tx $TXHASH https://testnet.flopscan.io/tx/$TXHASH"; fi

# 4b. Fee gate (only when funded) — see header UPDATE 2026-12-06. The open
# fee scales with the live multiplier; a 1-FLOP wallet cannot open a channel
# while it is high. Estimate open_fee = multiplier * 0.0119 (3.76 FLOP median
# at ~316x). Only spend if (balance - est fee) >= 0.5 remains for escrow.
# UPDATE 2026-12-12: the SDK/chain refuses direct session opens outright
# when the multiplier exceeds a 50x ceiling ("chain fee multiplier 51.75x
# exceeds ceiling 50x", no channel opened) — the balance check alone let
# 51.37x through on a ~140 FLOP balance and three miners were wrongly
# cooled off. So the gate ALSO skips spending at multiplier >= 50x,
# regardless of balance.
# HARD RESERVE (design rule): 1.5 FLOP fixed at every balance (the old
# balance<10 -> 0.12 tier is gone; at 100x simply do not open — the 70x gate
# already holds there). Before EVERY attempt, projected balance after
# committed escrows + all attempt fees counted so far this run + this
# escrow + est open fee (+0.02 buffer) must stay >= 1.5, else stop spending
# this run. Attempt fees are counted once launched and never released, so
# capacity-full/failed burns cannot eat through the reserve across retries.
# Refund/settle fees may use the reserve (that is its purpose). If the
# multiplier cannot be read the hard reserve cannot be verified: fail
# CLOSED (no open), heartbeat retries in ~5m.
HARD_RESERVE="1.50"
# BATCH1 (design rule): single-turn is an on-demand refill UNLOCKER only.
# Survival floor = 2*unlockCost+0.25 (unlockCost=0.55 escrow+est fee+tip
# ~0.10; ~3.93 at 100x) blocks NON-unlock spend only (multi-turn, in
# multiturn_run.mjs). The unlock single itself (settled minerPaid <0.425,
# refill locked) only needs projected >=0.25 — a global 3.8 check would
# block a newcomer's first unlock (5.0-1.77=3.23<3.8). Rescue projected
# floor 0 -> 0.25. Dynamic escrow max(0.55,min_escrow+0.02) cap 1.0
# (0.55*0.85=0.4675>=0.425). Reliability-first ranking, no parallel
# single-turn, no 24h top-fee wait (>70x unlock direct; SUPPLEMENT
# 2026-12-25: cap counts FAILED burns only, max 2 failed/rolling 24h AND
# max 2 failed per refill cycle; settled unlock never consumes quota,
# grant landing resets counter — else 100x caps claiming at 20/day),
# burn breaker bal<=5:1 / bal>5:2, effective tip via
# SDK patch env FLOP_TIP_PLANCK, --via offer only (no auto fallback).
UNLOCK_ESCROW_MIN="0.55"; UNLOCK_FLOOR="0.25"; TIP_FLOP="0.03"
# SAFETY 2026-12-25: unlock tip syncs to empirically-landed refund tip
# (state/effective-tip.json written by channel_timeout.mjs on refund
# landing). 0.03 default only when no refund-tip evidence exists.
if [ -f "$STATE/effective-tip.json" ]; then
  EFF_TIP=$(python3 -c "import json;print(json.load(open('$STATE/effective-tip.json'))['tipPlanck'])" 2>/dev/null)
  if [ -n "$EFF_TIP" ]; then export FLOP_TIP_PLANCK="$EFF_TIP"; TIP_FLOP=$(python3 -c "print(f'{$EFF_TIP/1e18:.4f}')"); fi
else
  export FLOP_TIP_PLANCK=30000000000000000
fi
# P0 2026-12-27: session submit path era 32 (EDF queue; tip via
# transaction-signer patch). Never SPEND_ERA_PERIOD=32 (delegate check).
export FLOP_ERA_BLOCKS="32"
# TOP-FEE UNLOCK: >70x unlock direct (no 24h wait), dynamic escrow,
# failed-burn cap only (see BATCH1 above). Multi-turn gate stays 50x.
# State: state/top-fee-unlock.json {failed_burns, cycle_failed_burns}.
TOP_FEE_AFTER_SECS=0; TOP_FEE_MAX_FAILED_BURNS_24H=2  # supplement: failed burns only, settled unlock free
TOP_FEE_UNLOCK="0"; TOP_FEE_ATTEMPTS_REMAINING="0"
# RESCUE MODE (design rule): hard reserve prevents burning
# through, but an already-low balance (e.g. 0.7 + 1.0 locked, refund lands
# ~1.7) can never reach escrow 1.0 + reserve 1.5 + fee, so refill stays
# locked forever. Rescue only when ALL hold: multiplier <=35x, balance
# below the normal open threshold (1.0+fee+0.02+1.5) yet enough for
# escrow 0.52+fee+0.02, refill locked (no settled-since-grant flag; the
# flag is touched on settle, cleared on grant / agent_spend_missing), and
# no tracked open channel (refund path runs first; rescue after it lands).
# Then: escrow exactly 0.52 (settled minerPaid ~0.44 > minRefillSpend
# 0.425), miners with min_escrow<=0.52 only, reserve temporarily fee-only
# (projected >= 0), 1 at a time, 1 attempt, fail = stop and wait for
# refund / lower fee. Settled unlocks refill -> normal rules resume.
RESCUE_ESCROW="0.52"; RESCUE_FEE_GATE_X=35; RESCUE_MODE="0"
# SEGMENTED CYCLE LOCK (design rule): balance <10, once a
# settled spend crosses minRefillSpend (cumulative minerPaid >=0.425 since
# last grant) do NOT open the next spend until a refill grant actually
# lands; claim only meanwhile. Balance >=10: normal rules/parallel (queue
# congestion must not idle a funded wallet). A failed spend at balance <10
# stops this run; an opened-but-unsettled channel also blocks later runs
# (state/failed-wait-refund.json) until its escrow refunds (tracked list
# empties) or balance recovers >=10. Top-fee/rescue already 1-at-a-time.
# Marker: state/cycle-lock.json {cumulativeMinerPaid, settledAt}; legacy
# settled-since-grant flag honoured by mtime. Reset on grant landed (poll
# GRANT LANDED, or balance jump >0.5 in this run) and on agent_spend_missing
# (settled did not count / new cycle). Stale guard: blind expiry disabled (timeout 0) after
# settledAt (rolling 24h cap reset + queue time; after that a stuck marker
# must not deadlock spending forever) and is then cleared with a log line.
CYCLE_LOCK_BELOW=10; CYCLE_LOCK_MIN_MINER_PAID="0.425"; CYCLE_LOCK_TIMEOUT_SECS="${FLOP_CYCLE_LOCK_TIMEOUT_SECS:-0}"
GAS_RESERVE="$HARD_RESERVE"; SKIP_SPEND="0"; FEE_MULT=""; EST_OPEN_FEE=""
# Grant detection/reset runs BEFORE fee/top-fee eval so a landed grant
# immediately restores unlock eligibility this same run.
# Supplement: grant vs refund. Grant/refill jumps are >=5 (grant 5, refill
# >=10); timeout-refund net jumps are escrow-fee (<2 for escrow<=2, e.g.
# +0.508/+0.528 on 2026-12-25 were refunds misjudged as grants, clearing
# the pending claim nonce). Only delta>=4.0 counts as grant here; poll
# LEAKFIX: a faucet success response alone is NOT authoritative; poll
# must also verify a measured jump >=4.0 + txHash dedup before clearing.
GRANT_LANDED=0
if [ "$BAL_AFTER" != "?" ] && [ "$BAL_BEFORE" != "?" ] && [ -n "$BAL_AFTER" ] && [ -n "$BAL_BEFORE" ]; then
  # REVIEW1 P0-3: an async 202 grant landing BETWEEN heartbeats is already
  # inside both BAL_BEFORE and BAL_AFTER (delta 0); compare against
  # PREV_BAL (last heartbeat's closing balance) as well, or cycle-lock /
  # settled flag / failed-burn counter / pending nonce never reset.
  # LEAKFIX 2026-12-28 (fix 2): counters/locks clear ONLY on a measured
  # on-chain balance jump >=4.0 that has not already been accounted.
  # state/grant-accounting.json persists verified grant txHashes (poll
  # and daily share it): a duplicate/delayed success response, or the
  # same jump re-seen after poll already cleared on it, must not clear
  # cycle-lock/settled-since-grant/top-fee-unlock a second time (a
  # settled unlock after the grant would lose its lock). Balance jump
  # remains the sole basis here; txHash is recorded/deduped when a fresh
  # one is available. Baseline is reset to the measured closing balance
  # each heartbeat so poll verifies against a recorded baseline.
  BAL_DELTA=$(python3 -c "import sys; a=float(sys.argv[1]); d=a-float(sys.argv[2]); p=sys.argv[3]; d=max(d, a-float(p)) if p else d; print(round(d,4))" "$BAL_AFTER" "$BAL_BEFORE" "${PREV_BAL:-}" 2>/dev/null || echo 0)
  GRANT_DECISION=$(python3 - "$STATE/grant-accounting.json" "$BAL_AFTER" "$BAL_DELTA" "${PREV_BAL_MTIME:-0}" "${TXHASH:-}" "$STATE/last-claim-raw.json" "$RUN_START" <<'GRANTPY' 2>/dev/null || echo "none"
import json, os, sys, time
path, bal_after, delta = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
prev_mtime, txhash, raw_path, run_start = int(float(sys.argv[4] or 0)), sys.argv[5].strip(), sys.argv[6], int(float(sys.argv[7] or 0))
now = int(time.time())
try:
    if os.path.getmtime(raw_path) < run_start - 60: txhash = ''
except Exception:
    txhash = ''
try: d = json.load(open(path))
except Exception: d = {}
verified = list(d.get('verified') or [])
pending = list(d.get('pending') or [])
decision = 'none'
if delta >= 4.0:
    already = False
    for v in verified:
        if not v.get('cleared'): continue
        if txhash and v.get('txHash') == txhash: already = True; break
        if prev_mtime and int(v.get('ts') or 0) >= prev_mtime and delta < 14.0: already = True; break
    if already:
        decision = 'already-accounted'
    else:
        decision = 'clear'
        if txhash:
            verified = [v for v in verified if v.get('txHash') != txhash]
            pending = [p for p in pending if p.get('txHash') != txhash]
        verified.append({'txHash': txhash or None, 'nonce': None, 'ts': now,
                         'balanceAfter': bal_after, 'baselineBefore': round(bal_after - delta, 10),
                         'cleared': True, 'source': 'daily'})
d = {'baselineBalance': bal_after, 'baselineTs': now,
     'verified': verified[-50:], 'pending': pending[-20:]}
tmp = path + '.tmp'; json.dump(d, open(tmp, 'w')); os.replace(tmp, path)
print(decision)
GRANTPY
)
  if [ "$GRANT_DECISION" = "clear" ]; then
    GRANT_LANDED=1
    log "cycle lock reset: grant landed (balance $BAL_BEFORE -> $BAL_AFTER, prev closing ${PREV_BAL:-?}, max delta $BAL_DELTA >=4.0, txHash ${TXHASH:-none} recorded/deduped in grant-accounting); failed-burn counter reset, next unlock eligible immediately"
    rm -f "$STATE/cycle-lock.json" "$STATE/settled-since-grant"
    python3 - "$STATE/top-fee-unlock.json" <<'TOPFEEPY' 2>/dev/null || log "WARN top-fee reset on grant failed"
import json,sys,time,os
path=sys.argv[1]; now=int(time.time())
try: d=json.load(open(path))
except Exception: d={}
d={'high_since':d.get('high_since'),'failed_burns':[],'cycle_failed_burns':0,'cycle_started_at':now}
tmp=path+'.tmp'; json.dump(d,open(tmp,'w')); os.replace(tmp,path)
TOPFEEPY
  elif [ "$GRANT_DECISION" = "already-accounted" ]; then
    log "grant jump +$BAL_DELTA already accounted (verified txHash / poll cleared since prev closing); NOT clearing cycle lock / settled flag / failed-burn counter again, pending nonce kept"
  elif python3 -c "import sys; sys.exit(0 if float('$BAL_DELTA')>0.5 else 1)" 2>/dev/null; then
    log "balance jump +$BAL_DELTA (<4.0): refund/transfer-sized, NOT a grant; pending claim nonce and cycle lock kept"
  fi
fi
if [ "$BAL_AFTER" != "0" ] && [ "$BAL_AFTER" != "?" ] && [ -n "$BAL_AFTER" ]; then
  FEE_MULT=$(timeout 45 node "$BASE/local/fee_check.mjs" 2>/dev/null || echo "")
  if [ -n "$FEE_MULT" ]; then
    EST_OPEN_FEE=$(python3 -c "print(f'{float(\"$FEE_MULT\")*0.0119:.4f}')" 2>/dev/null || echo "")
    # P0: no effective-tip evidence + >=70x -> default tip 0.10 (newcomer
    # must not fall back to 0.03 in a full-block 100x pool).
    if [ ! -f "$STATE/effective-tip.json" ] && python3 -c "import sys;sys.exit(0 if float('$FEE_MULT')>=70 else 1)" 2>/dev/null; then
      export FLOP_TIP_PLANCK=100000000000000000; TIP_FLOP="0.1000"
      log "tip default: no effective-tip.json, multiplier ${FEE_MULT}x >=70, FLOP_TIP_PLANCK=0.10 era=$FLOP_ERA_BLOCKS"
    fi
    # Batch A paymentInfo actual fee: fee_check.mjs measures the via-offer
    # open extrinsic (dummy offer, read-only) into open-fee-estimate.json.
    # Adopt actual*1.01 only when fresh (<600s), multiplier matches, and
    # ratio vs conservative mult*0.0119 is sane [0.7,1.3] (outside = distrust
    # measurement, keep conservative). 1% margin covers multiplier drift
    # between check and submit; tip + 0.02 buffer + 0.25 floor still counted
    # separately, so this cannot shrink below the safe floor. Measured
    # 2026-12-25 @100x: actual 1.1665 vs conservative 1.19.
    ACTUAL_FEE=$(python3 - "$STATE/open-fee-estimate.json" "$FEE_MULT" "$EST_OPEN_FEE" <<'PYEOF2' 2>/dev/null || echo ""
import json,sys,time
try:
    d=json.load(open(sys.argv[1])); mult=float(sys.argv[2]); cons=float(sys.argv[3])
    age=time.time()-float(d['ts']); actual=float(d['openFeeWithOffer']); dm=float(d['mult'])
    if age<600 and abs(dm-mult)/mult<0.05 and cons>0 and 0.7<=actual/cons<=1.3:
        print(f"{actual*1.01:.4f} {actual:.4f}")
except Exception: pass
PYEOF2
)
    if [ -n "$ACTUAL_FEE" ]; then
      log "paymentInfo actual open fee ${ACTUAL_FEE#* } FLOP (conservative est $EST_OPEN_FEE); adopting actual*1.01=${ACTUAL_FEE%% *}"
      EST_OPEN_FEE="${ACTUAL_FEE%% *}"
    fi
    if [ -n "$EST_OPEN_FEE" ]; then
      SURVIVAL_FLOOR=$(python3 -c "print(f'{2*(float(\"$UNLOCK_ESCROW_MIN\")+float(\"$EST_OPEN_FEE\")+float(\"$TIP_FLOP\"))+0.25:.4f}')" 2>/dev/null || echo "3.8")
      GAS_RESERVE="$UNLOCK_FLOOR"
      log "fee check: multiplier=${FEE_MULT}x est open fee ~${EST_OPEN_FEE} FLOP survival_floor(non-unlock)=$SURVIVAL_FLOOR unlock_floor=$UNLOCK_FLOOR (balance $BAL_AFTER)"
      # Fee gate unified 70x all tiers (design rule). Multiplier >70x
      # = hold at any balance; reserve floor alone guards low balance.
      # Top-fee unlock state update (see TOP_FEE_* above).
      TOP_FEE_EVAL=$(python3 - "$STATE/top-fee-unlock.json" "$FEE_MULT" "$TOP_FEE_AFTER_SECS" "$TOP_FEE_MAX_FAILED_BURNS_24H" <<'PYEOF' 2>/dev/null || echo "0 0 0"
import json,sys,time,os
path,mult,after,maxatt=sys.argv[1],float(sys.argv[2]),int(sys.argv[3]),int(sys.argv[4])
now=int(time.time())
try: d=json.load(open(path))
except Exception: d={}
# supplement: only FAILED burns count (legacy 'attempts' migrated as
# failed, conservative); settled unlocks never recorded here. Per-cycle
# cap too: cycle_failed_burns resets on grant landing (daily/poll) or
# after 24h since cycle start.
failed=[t for t in d.get('failed_burns', d.get('attempts',[])) if now-int(t)<86400]
cycle_start=int(d.get('cycle_started_at') or (failed[0] if failed else now))
cycle=int(d.get('cycle_failed_burns', len(failed)))
if now-cycle_start>=86400: cycle=0; cycle_start=now
if mult<=float(os.environ.get('FLOP_SINGLE_FEE_GATE_X','70')):
    high_since=None
else:
    high_since=d.get('high_since') or now
d={'high_since':high_since,'failed_burns':failed,'cycle_failed_burns':cycle,'cycle_started_at':cycle_start}
tmp=path+'.tmp'; json.dump(d,open(tmp,'w')); os.replace(tmp,path)
unlock=1 if (mult>float(os.environ.get("FLOP_SINGLE_FEE_GATE_X","70")) and os.environ.get("FLOP_TOP_FEE_UNLOCK","1")=="1" and len(failed)<maxatt and cycle<maxatt) else 0
print(unlock, maxatt-max(len(failed),cycle), (now-high_since) if high_since else 0)
PYEOF
)
      read -r TOP_FEE_UNLOCK TOP_FEE_ATTEMPTS_REMAINING TOP_FEE_HIGH_SECS <<< "$TOP_FEE_EVAL"
      if python3 -c "
import sys
mult=float('$FEE_MULT')
sys.exit(0 if mult > float("${FLOP_SINGLE_FEE_GATE_X:-70}") else 1)" 2>/dev/null; then
        if [ "$TOP_FEE_UNLOCK" = "1" ]; then
          log "UNLOCK >70x: multiplier ${FEE_MULT}x, direct unlock allowed (no 24h wait); 1 at a time, dynamic escrow, failed-burn quota remaining $TOP_FEE_ATTEMPTS_REMAINING (settled unlock free, grant resets), unlock floor $UNLOCK_FLOOR"
        elif [ -f "$STATE/unlock-exception-once" ]; then
          # AUDIT7 P1-3: arm only here; consume on attempt RESULT in the
          # spend loop (settled/real burn/outcome unknown/inclusion-fate
          # stop), so UNLOCK HOLD / BURN COOLDOWN / empty pool / runtime
          # restart cannot silently swallow the one-time override.
          UNLOCK_EXCEPTION="1"
          TOP_FEE_UNLOCK="1"; TOP_FEE_ATTEMPTS_REMAINING="1"
          log "UNLOCK EXCEPTION (manual one-time override): failed-burn cap bypassed for ONE attempt, override armed (consumed on attempt result, not now); all other guards intact"
        else
          SKIP_SPEND="1"
          log "FEES TOO HIGH: multiplier ${FEE_MULT}x; >70x failed-burn cap reached (${TOP_FEE_ATTEMPTS_REMAINING:-0} remaining; settled unlocks do not count, grant landing or 24h resets); holding balance, retry next run"
        fi
      fi
      # Rescue-mode trigger (see RESCUE_* above); never with top-fee (>70x).
      if [ "$SKIP_SPEND" != "1" ] && [ ! -f "$STATE/settled-since-grant" ] && [ ! -s "$STATE/open-channels.txt" ] \
         && python3 -c "
import sys
bal=float('$BAL_AFTER'); fee=float('$EST_OPEN_FEE'); mult=float('$FEE_MULT')
normal=0.55+fee+float('$TIP_FLOP')+0.25  # supp4: rescue only when normal unlock unaffordable
sys.exit(0 if (mult <= $RESCUE_FEE_GATE_X and bal < normal and bal >= float('$RESCUE_ESCROW')+fee+0.02+0.25) else 1)  # batch1 rescue projected>=0.25" 2>/dev/null; then
        RESCUE_MODE="1"
        GAS_RESERVE=$(python3 -c "print(f'{float(\"$EST_OPEN_FEE\")+0.02:.4f}')")
        log "RESCUE MODE: balance $BAL_AFTER cannot cover normal unlock (0.55+fee+tip+0.25), refill locked (no settled since grant), no tracked open channel, multiplier ${FEE_MULT}x <=${RESCUE_FEE_GATE_X}x; escrow $RESCUE_ESCROW, min_escrow<=$RESCUE_ESCROW miners only, reserve floor 0.25 this attempt, 1 attempt"
      fi
    else
      SKIP_SPEND="1"
      log "WARN fee check: multiplier read but fee estimate failed; hard reserve $HARD_RESERVE unverifiable, not opening this run"
    fi
  else
    SKIP_SPEND="1"
    log "WARN fee check: multiplier unreadable (RPC slow?); hard reserve $HARD_RESERVE unverifiable, not opening this run"
  fi
fi

# 5. Spend on inference if funded (direct session first; never devnet/localhost)
# User pause (2026-12-10): state/spend-paused present = claim only, no spend.
# Low-balance guard (design rule): balance <5 AND settled spend already
# unlocked refill (flag set on settle, cleared on grant) -> stop spending,
# claim only, wait for refill. No settled yet (newcomer starter) -> spend
# normally, else refill can never unlock. Prevents draining to ~0 while
# faucet low_balance blocks refill (2026-12-17: 249 -> 0.04 in ~1h).
# Low-balance guard removed 2026-12-17 (operator decision): runtime 1.14.57 cut fees >95%,
# reserve floor alone prevents refund-fee deadlock; spend down to reserve.
# 2026-12-23 (operator decision): that floor is now a HARD 1.5 at every balance, checked
# before every attempt incl. burned attempt fees (see 4b). Not a low-balance
# stop-and-wait guard: above the floor, spending proceeds as before.
# Cycle-lock resets/eval (see CYCLE_LOCK_* above). Grant landed this run =
# balance jump >0.5 (same test as pending-nonce clearing below); poll loop
# clears the same files on GRANT LANDED between heartbeats.
# Batch1: agent_spend_missing clear-lock grace — indexer lag right after a
# settle must not clear the marker and cause an extra spend. Clear only if
# settledAt is >600s old AND seen on 2 consecutive runs (or no settledAt).
# REVIEW1 P1-1: also read state/last-claim.json (residential/poll line via
# claim_direct.mjs) — when IPv4/IPv6 are ip_cooled it is the only claim
# output. Fresh files only (mtime <600s) so a stale response cannot keep
# signalling on later runs.
if python3 - "$STATE/last-claim-raw.json" "$STATE/last-claim-v6.json" "$STATE/last-claim.json" <<'PYEOF' 2>/dev/null
import os,sys,time
for p in sys.argv[1:]:
    try:
        if time.time()-os.path.getmtime(p) < 600 and 'agent_spend_missing' in open(p).read():
            sys.exit(0)
    except Exception: pass
sys.exit(1)
PYEOF
then
  ASM_EVAL=$(python3 - "$STATE/cycle-lock.json" "$STATE/spend-missing-count.json" <<'PYEOF' 2>/dev/null || echo hold
import json,sys,time,os
lockp,countp=sys.argv[1],sys.argv[2]; now=int(time.time())
try: settled=int(json.load(open(lockp)).get('settledAt') or 0)
except Exception: settled=0
if not settled:
    print('clear'); sys.exit()
if now-settled<=600:
    print(f'hold grace age={now-settled}s'); sys.exit()
try: n=int(json.load(open(countp)).get('count',0))
except Exception: n=0
n+=1; json.dump({'count':n,'ts':now},open(countp,'w'))
print('clear' if n>=2 else f'hold count={n}')
PYEOF
)
  case "$ASM_EVAL" in
    clear) log "cycle lock reset: agent_spend_missing (grace passed, settled spend did not count / new grant cycle)"; rm -f "$STATE/cycle-lock.json" "$STATE/settled-since-grant" "$STATE/spend-missing-count.json" ;;
    *) log "agent_spend_missing seen but cycle lock held ($ASM_EVAL; 10min grace + 2 consecutive required)" ;;
  esac
else
  rm -f "$STATE/spend-missing-count.json"
fi
UNLOCK_COST=$(python3 -c "print(f'{float(\"$UNLOCK_ESCROW_MIN\")+float(\"${EST_OPEN_FEE:-0}\")+float(\"$TIP_FLOP\")+0.25:.4f}')" 2>/dev/null || echo 99)
CYCLE_LOCK_EVAL=$(python3 - "$STATE/cycle-lock.json" "$STATE/settled-since-grant" "$STATE/failed-wait-refund.json" "$STATE/open-channels.txt" "$BAL_AFTER" "$CYCLE_LOCK_BELOW" "$CYCLE_LOCK_TIMEOUT_SECS" "$UNLOCK_COST" <<'PYEOF' 2>/dev/null || echo "0 none"
import json,sys,time,os
lockp,flagp,failp,openp,bal,below,timeout,unlock_cost=sys.argv[1],sys.argv[2],sys.argv[3],sys.argv[4],sys.argv[5],float(sys.argv[6]),int(sys.argv[7]),float(sys.argv[8])
try: bal=float(bal)
except Exception: print("0 none"); sys.exit()
now=int(time.time())
# failed-wait-refund marker: clear when escrow back (no tracked channels),
# balance recovered, or 7d stale.
if os.path.exists(failp):
    tracked=os.path.exists(openp) and os.path.getsize(openp)>0
    try: age=now-int(json.load(open(failp)).get('failedAt',0))
    except Exception: age=10**9
    if not tracked or bal>=below or age>7*86400 or bal>=unlock_cost:  # batch1: old pending-refund channel must not block a balance that can open an unlock
        os.remove(failp); print("0 failed-marker-cleared"); sys.exit()
    if bal<below: print(f"1 failed-wait-refund age={age}s"); sys.exit()
settled_at=None
try:
    d=json.load(open(lockp))
    if d.get('settledAt'): settled_at=int(d['settledAt'])
except Exception: pass
if settled_at is None and os.path.exists(flagp):
    settled_at=int(os.path.getmtime(flagp))
if settled_at is None: print("0 none"); sys.exit()
age=now-settled_at
if timeout > 0 and age > timeout:
    for p in (lockp,flagp):
        try: os.remove(p)
        except Exception: pass
    print(f"0 expired age={age}s"); sys.exit()
if bal<below: print(f"1 settled-wait-refill age={age}s")
else: print(f"0 balance>={below:g} age={age}s")
PYEOF
)
read -r CYCLE_LOCKED CYCLE_LOCK_REASON <<< "$CYCLE_LOCK_EVAL"
case "$CYCLE_LOCK_REASON" in
  expired*) log "cycle lock expired ($CYCLE_LOCK_REASON > ${CYCLE_LOCK_TIMEOUT_SECS}s, no refill landed); marker cleared, spending allowed again (stale-marker guard)" ;;
  failed-marker-cleared) log "failed-wait-refund marker cleared (escrow refunded / balance recovered / stale)" ;;
esac
if [ "$CYCLE_LOCKED" = "1" ] && [ "$SKIP_SPEND" != "1" ]; then
  SKIP_SPEND="1"
  log "CYCLE LOCK: balance $BAL_AFTER < $CYCLE_LOCK_BELOW and $CYCLE_LOCK_REASON; claim only, no next spend until refill grant lands (balance >=$CYCLE_LOCK_BELOW would use normal rules)"
fi
if [ -f "$STATE/spend-paused" ]; then SKIP_SPEND="1"; log "spend paused by user flag state/spend-paused; claim only, balance $BAL_AFTER held"; fi
# Batch1: single-turn only when refill unlock still needed (cumulative
# settled minerPaid since grant <0.425 and no settled flag). Otherwise stop
# single-turn entirely at every balance tier; surplus goes to multi-turn.
UNLOCK_NEEDED=1
if [ -f "$STATE/settled-since-grant" ]; then UNLOCK_NEEDED=0; fi
if python3 -c "import json,sys; sys.exit(0 if float(json.load(open('$STATE/cycle-lock.json')).get('cumulativeMinerPaid',0))>=0.425 else 1)" 2>/dev/null; then UNLOCK_NEEDED=0; fi
if [ "$UNLOCK_NEEDED" = "0" ] && [ "$SKIP_SPEND" != "1" ]; then
  SKIP_SPEND="1"; log "UNLOCK DONE: cumulative settled minerPaid >=0.425 since grant; single-turn stopped (all tiers), claim refill / multi-turn only"
fi
# Batch1 burn cooldown (balance<=5, 1 burn): state/unlock-burn-cooldown.json
if [ "$SKIP_SPEND" != "1" ] && python3 -c "import json,sys,time; sys.exit(0 if float(json.load(open('$STATE/unlock-burn-cooldown.json')).get('until',0))>time.time() else 1)" 2>/dev/null; then
  SKIP_SPEND="1"; log "BURN COOLDOWN: low-balance burn failure cooldown active; no unlock attempt this run"
fi
# REVIEW1 P0-1 (supersedes SAFETY 2026-12-25 hold): hold unlock ONLY when
# (a) this run's --recover actually submitted a refund (nonce collision
# risk with a just-sent refund tx), or (b) tx-submissions.jsonl has an
# unresolved refund tx still inside its era window (submitted <1h ago;
# refund era 64 blocks ~128s, so older = provably unable to land). A tracked
# channel that is merely unprofitable to refund at 100x must NOT stop
# spending — that was a permanent-lock bug.
UNRESOLVED_REFUND=$(python3 - "$STATE/tx-submissions.jsonl" <<'PYEOF' 2>/dev/null || echo ""
import json,sys,time,datetime
try: lines=open(sys.argv[1]).read().splitlines()
except Exception: lines=[]
subs=[]
for line in lines:
    try: r=json.loads(line)
    except Exception: continue
    if r.get('purpose')=='timeout-refund': subs.append({**r,'result':None})
    elif r.get('purpose')=='timeout-refund-result':
        for x in reversed(subs):
            if x.get('channelId')==r.get('channelId') and not x['result']:
                x['result']=r; break
now=time.time()
for x in subs:
    if x['result'] and not (x['result'].get('error') and ('timeout waiting for inclusion' in x['result']['error'] or 'timeout waiting for finalization' in x['result']['error'])):
        continue
    try: ts=datetime.datetime.fromisoformat(x['ts'].replace('Z','+00:00')).timestamp()
    except Exception: continue
    if now-ts < 3600:
        print(f"channel={x.get('channelId')} nonce={x.get('accountNonce')} age={int(now-ts)}s"); break
PYEOF
)
if [ "$SKIP_SPEND" != "1" ] && { [ "${REFUND_SUBMITTED_THIS_RUN:-0}" -gt 0 ] || [ -n "$UNRESOLVED_REFUND" ]; }; then
  SKIP_SPEND="1"; log "UNLOCK HOLD: refund submitted this run=$REFUND_SUBMITTED_THIS_RUN unresolved_refund=${UNRESOLVED_REFUND:-none}; no unlock this run (nonce-collision guard), tracked-but-unprofitable channels do not hold"
fi
SETTLED=false; SPENT=""
if [ "$BAL_AFTER" != "0" ] && [ "$BAL_AFTER" != "?" ] && [ -n "$BAL_AFTER" ] && [ "$SKIP_SPEND" != "1" ]; then
  log "funded; checking testnet inference catalog"
  # SDK timeout patch self-heal (2026-12-11): turn 240s / settlement 420s.
  # Exact-match idempotent; on SDK change it warns and changes nothing.
  bash "$BASE/apply_sdk_timeout_patch.sh" 2>&1 | tee -a "$LOG" || log "WARN sdk timeout patch not applied (see above); spending with stock timeouts"
  timeout 90 flop --network testnet --rpc-timeout 60000 model list --json > "$STATE/models.json" 2>/dev/null || log "WARN model list failed"
  timeout 90 flop --network testnet --rpc-timeout 60000 miner skus --json > "$STATE/skus.json" 2>/dev/null || log "WARN miner skus failed"
  curl -s -m 20 https://gateway.testnet.flop.network/v1/models > "$STATE/gateway-models.json" || log "WARN gateway models failed"
  # Endpoint tables (naodai87 2026-12-01, verified live 2026-12-02 03:00 JST):
  # the gateway publishes miner ADDRESSES only, never endpoints. Fetch the
  # operator tables fresh every spend — min escrow moves within hours.
  curl -sL -m 25 https://live.138-201-203-184.sslip.io/live > "$STATE/ep-live.json" || log "WARN live table fetch failed"
  curl -sL -m 25 https://flopmesh.com/api/miners > "$STATE/ep-flopmesh.json" || log "WARN flopmesh fetch failed"
  curl -sL -m 25 https://edge-01.f.tensormesh.app/api/miners > "$STATE/ep-tensormesh.json" || log "WARN tensormesh fetch failed"
  curl -sL -m 25 https://flop.mintfleet.app/api/miners > "$STATE/ep-mintfleet.json" || log "WARN mintfleet fetch failed"
  curl -sL -m 25 https://flop.trackingport.com/api/miners > "$STATE/ep-trackingport.json" || log "WARN trackingport fetch failed"
  curl -sL -m 25 "https://flopmesh.com/api/endpoint-ads?all=1" > "$STATE/ep-flopmesh-ads.json" || log "WARN flopmesh ads fetch failed"
  curl -sL -m 25 "https://hayesfloptribe.com/api/miners?all=1" > "$STATE/ep-hayes-all.json" || log "WARN hayes all fetch failed"
  # Cap screening (2026-12-18, design decision): refresh miner cap history
  # cache at most hourly (network-wide flopscan channels per miner).
  timeout 180 python3 "$BASE/local/cap_history.py" "$STATE" 2>/dev/null | tee -a "$LOG" || log "WARN cap-history refresh failed; using stale cache"
  # Kiyo flop-index overlay (manual approval): unofficial ranking
  # success/score as sort overlay only; cap/offer/probe checks stay
  # authoritative, kiyo endpoints never used. Also records fee history.
  timeout 60 python3 "$BASE/local/kiyo_index.py" "$STATE" 2>/dev/null | tee -a "$LOG" || log "WARN kiyo-index refresh failed; ranking overlay off"
  # Build candidate (model, miner, endpoint, min_escrow) list: keep only
  # miners the gateway CURRENTLY quotes for that model (alive != usable —
  # a miner outside supply never gets forceOpen packaged), with min_escrow
  # <= balance - gas_reserve (leave the estimated open fee; see fee gate 4b).
  # Sort: paid settlement within 30 min first (trackingport lastSettledMin),
  # then 24h success rate desc, settled1h desc, load, min escrow, maxTurns
  # asc (per-turn pricing caution). Starter lane first when open. Fall through
  # only when NO channel was opened (rejected / no ack / unreachable). If a
  # channel WAS opened, stop — funds are escrowed there — and verify
  # settlement. Spend is DIRECT wallet-paid session only, never a gateway
  # key (enroll is 404, agent credential retired, issue #133 deferred).
  python3 - "$STATE/gateway-models.json" "$STATE/ep-live.json" "$STATE/ep-flopmesh.json" "$STATE/ep-tensormesh.json" "$STATE/ep-mintfleet.json" "$STATE/ep-trackingport.json" "$STATE/candidates.json" "$JST_DATE" "$BAL_AFTER" "$GAS_RESERVE" "$STATE/excluded-miners.txt" "$STATE/miner-cooldown.json" "$STATE/miner-cap-history.json" "$STATE/kiyo-index.json" "${EST_OPEN_FEE:-0}" "$TIP_FLOP" "${RESCUE_MODE:-0}" <<'PY' | tee -a "$LOG"
import json,sys,datetime,os,time
gw_f, live_f, fm_f, tm_f, mf_f, tp_f, out, datestr, bal_s, reserve_s, excl_f, cool_f, cap_f, kiyo_f, fee_s, tip_s, rescue_s = sys.argv[1:18]
# Kiyo overlay: ignore if generatedAt older than 30 min (stale = off).
kiyo = {}
try:
    _k = json.load(open(kiyo_f))
    _gen = datetime.datetime.fromisoformat(_k['generatedAt'].replace('Z', '+00:00')).timestamp()
    if time.time() - _gen <= 1800:
        kiyo = _k.get('miners') or {}
        print(f"kiyo overlay on: {len(kiyo)} miners, generatedAt={_k['generatedAt']}")
    else:
        print(f"kiyo overlay off: stale generatedAt={_k.get('generatedAt')}")
except Exception:
    print("kiyo overlay off: no cache")
# Cap screening (2026-12-18): via-offer trial showed cap=0 channels never
# settle (0/7 closed) vs cap>=1000 4/4; auto baseline same. Cap varies per
# channel for one miner, so eligibility = recent network-wide history:
# samples>=10, >=50% cap>=1000, maxCap>=1000. Unknown miners excluded
# (strict; no exploration allowance). Pool logged every run.
try:
    _cap_doc = json.load(open(cap_f)); cap_hist = _cap_doc.get('miners') or {}; cap_fleets = _cap_doc.get('fleets') or {}
except Exception: cap_hist = {}; cap_fleets = {}
def cap_ok(miner):
    s = cap_hist.get(miner) or {}
    # recent-health (2026-12-25 supp4): last 5 channels at least 3 cap>=1000,
    # so a miner just switched to cap=0 cannot coast on old 30-sample ratio.
    # Legacy cache without capPos5: fail closed until next hourly refresh.
    return (s.get('samples', 0) >= 10 and (s.get('maxCap') or 0) >= 1000
            and s.get('capPos', 0) * 2 >= s.get('samples', 1)
            and s.get('capPos5', 0) >= 3)
# Batch A same-price/fleet rejection filter: miners/fleets that drop
# small escrows (cap=0, status open/refunded) in our price band
# (escrow 0.8-1.25x) — single miner last 3 same-price >=2 dropped, or
# fleet last 10 >=6 dropped, exclude. Missing new fields = pass + log
# (never zero the pool on absent data; cap_ok above stays fail-closed).
import re as _re_fleet
# FIX6 fleet_key: shared tunnel/hosting domains host unrelated miners —
# merging them into one fleet would let one bad miner evict every innocent
# miner on the domain. Return None (single-miner 2/3 check only).
_SHARED_TUNNEL = ('trycloudflare.com','duckdns.org','runpod.net','ngrok-free.app','serveo.net','loca.lt','lhr.life')
def fleet_key(endpoint):
    host = _re_fleet.sub(r'^https?://', '', endpoint or '').split('/')[0].split(':')[0].lower()
    if not host: return None
    if any(host == s or host.endswith('.' + s) for s in _SHARED_TUNNEL): return None
    if _re_fleet.match(r'gc-\d+\.', host) and host.endswith('tensormesh.app'): return 'tensormesh-gc'
    if host.endswith('.sslip.io'):
        labels = host[:-len('.sslip.io')].split('.')
        ipish = [l for l in labels if _re_fleet.fullmatch(r'\d+-\d+-\d+-\d+', l)]
        return 'sslip:' + (ipish[0] if ipish else '.'.join(labels[-1:]))
    parts = host.split('.')
    if len(parts) >= 3:
        # numbered-prefix fleet: m51.flopmesh.com -> m#.flopmesh.com
        return _re_fleet.sub(r'\d+', '#', parts[0]) + '.' + '.'.join(parts[-2:])
    return '.'.join(parts[-2:]) if len(parts) >= 2 else host
price_filter_missing = 0; price_filter_excluded = []
def _dropped(rows, escrow, n):
    band = [r for r in rows if isinstance(r.get('escrow'), (int, float)) and 0.8 * escrow <= r['escrow'] <= 1.25 * escrow][:n]
    return len(band), sum(1 for r in band if (r.get('cap') or 0) == 0 and r.get('status') in ('open', 'refunded'))
def price_ok(miner, endpoint, escrow):
    global price_filter_missing
    recent = (cap_hist.get(miner) or {}).get('recent')
    if not recent:
        price_filter_missing += 1; return True
    n, d = _dropped(recent, escrow, 3)
    if n >= 2 and d >= 2:
        price_filter_excluded.append(f"{miner[:10]} same-price {d}/{n} dropped"); return False
    fk = fleet_key(endpoint)
    frows = cap_fleets.get(fk) if fk else None
    if frows:
        n, d = _dropped(frows, escrow, 10)
        if n >= 6 and d >= 6:
            price_filter_excluded.append(f"{miner[:10]} fleet {fk} {d}/{n} dropped"); return False
    return True
cap_pool_before = 0; cap_pool_after = 0
# Miner failure cooldown (2026-12-10): miners whose session failed or whose
# channel expired unsettled cool off 2h, doubling per consecutive failure
# to 12h (state/miner-cooldown.json). Complements excluded-miners.txt.
cooling = set()
try:
    for miner, e in json.load(open(cool_f)).items():
        if float(e.get('until') or 0) > time.time(): cooling.add(miner)
except Exception: pass
if cooling: print(f"miners cooling off after failures: {sorted(cooling)}")
# Excluded miners (2026-12-10: miner that never settled, escrow had to be
# timeout-refunded). File lines: "<miner>" = always, "<YYYY-MM-DD> <miner>"
# = that JST date only.
excluded = set()
if os.path.exists(excl_f):
    for line in open(excl_f):
        parts = line.split()
        if len(parts) == 1: excluded.add(parts[0])
        elif len(parts) == 2 and parts[0] == datestr: excluded.add(parts[1])
if excluded: print(f"excluded miners today: {sorted(excluded)}")
bal = float(bal_s)
reserve = float(reserve_s)  # dynamic gas reserve from the fee gate (4b); was a fixed 0.05
def load(p):
    try: return json.load(open(p))
    except Exception: return {}
supply = set()
for m in load(gw_f).get('data', []):
    model = m.get('canonical_slug')
    for ps in m.get('x-flop', {}).get('price_sources', []):
        if model and ps.get('miner_address'):
            supply.add((model, ps['miner_address']))
# operator-approved 2026-12-11: bypass gateway-supply filter ONLY when the
# gateway returns no supply pairs at all (outage). Normal supply keeps the
# original filter. Probe/escrow/fee/cooldown safeguards are unchanged.
bypass = not supply
if bypass:
    print("BYPASS mode: gateway supply_pairs=0; using operator tables + readiness probe only")
tp = {}
for m in load(tp_f).get('miners', []):
    tp[m['address']] = m
def entries():
    for m in load(live_f).get('miners', []):
        yield {'model': m.get('model'), 'miner': m.get('miner'), 'endpoint': m.get('endpoint'),
               'min_escrow': m.get('min_escrow_flop'), 'waiting': m.get('waiting', 0),
               'in_progress': m.get('in_progress', 0), 'maxTurns': None, 'source': 'live-table'}
    for m in load(fm_f).get('data', []):
        yield {'model': m.get('model'), 'miner': m.get('miner'), 'endpoint': m.get('endpoint'),
               'min_escrow': m.get('minEscrowFlop'), 'waiting': m.get('waiting', 0),
               'in_progress': m.get('in_progress', 0), 'maxTurns': m.get('maxTurns'), 'source': 'flopmesh'}
    for m in load(tm_f).get('data', []):
        yield {'model': m.get('model'), 'miner': m.get('miner'), 'endpoint': m.get('endpoint'),
               'min_escrow': m.get('minEscrowFlop'), 'waiting': 0, 'in_progress': 0,
               'maxTurns': m.get('maxTurns'), 'source': 'tensormesh'}
    mf = load(mf_f)
    for m in (mf.get('miners') or mf.get('data') or []):
        yield {'model': m.get('model'), 'miner': m.get('miner'), 'endpoint': m.get('endpoint'),
               'min_escrow': m.get('min_escrow_flop') or m.get('minEscrowFlop'), 'waiting': m.get('waiting', 0),
               'in_progress': m.get('in_progress', 0), 'maxTurns': m.get('maxTurns'), 'source': 'mintfleet'}
    # Supplemental source: vibeman247 guide miners (GitHub issue #1884 list).
    # Static list is ONLY an endpoint directory — every entry still passes the
    # live gateway-supply filter, min_escrow<=balance, and the handshake
    # pre-check below. no201 deliberately excluded (acks, never serves a turn).
    for g in [
        {'model': 'qwen/qwen3-14b', 'miner': '5GeVBuys6RPFED34XjiF2brn4aE6Rphnxu6PVm5N25zysdWh', 'endpoint': 'https://ada-02.trenddddd.com'},
        {'model': 'qwen/qwen3-8b', 'miner': '5CD2biTNt2kaPhmg3YSf3rgq4b8Ma9P7RUBrHTafMzKi2NWq', 'endpoint': 'https://no202.flopnode202.shop'},
        {'model': 'qwen/qwen3-4b', 'miner': '5GRRXhGwJHSU73uFDPHSiQHnZFk4yj7qG4a72NYScy5nLr1s', 'endpoint': 'https://q4b-01.trenddddd.com'},
        {'model': 'qwen/qwen3-14b', 'miner': '5CURWY8CRR5EB7pfkGX7DcLgECKTVhaa9X7KP1fBtwL8Vn14', 'endpoint': 'https://div-02.trenddddd.com'},
    ]:
        yield {'model': g['model'], 'miner': g['miner'], 'endpoint': g['endpoint'],
               'min_escrow': 0.5, 'waiting': 0, 'in_progress': 0,
               'maxTurns': None, 'source': 'vibeman-guide'}
    # Batch A: hayesfloptribe third-party directory (state/ep-hayes.json,
    # refreshed by cap_history.py). Candidate source ONLY: same supply
    # filter, cap screening, price filter, handshake and miner_probe
    # info-proof genesis+account verification as every other source.
    import os as _os
    for m in load(_os.path.join(_os.path.dirname(tp_f), 'ep-hayes.json')).get('miners', []):
        yield {'model': m.get('model'), 'miner': m.get('miner'), 'endpoint': m.get('endpoint'),
               'min_escrow': m.get('minEscrowFlop'), 'waiting': 0, 'in_progress': 0,
               'maxTurns': None, 'source': 'hayesfloptribe', 'account_id': m.get('account_id')}
    # Expanded sources (already-authorized domains, multi-schema rows;
    # same supply/cap/price/cooldown/probe gates downstream).
    for _file, _src in (('ep-flopmesh-ads.json', 'flopmesh-ads'), ('ep-hayes-all.json', 'hayes-all')):
        _d = load(_os.path.join(_os.path.dirname(tp_f), _file))
        _rows = _d if isinstance(_d, list) else (_d.get('data') or _d.get('ads') or _d.get('endpoints') or _d.get('miners') or [])
        for m in _rows:
            _miner = m.get('miner') or m.get('miner_address') or m.get('address')
            _ep = m.get('endpoint') or m.get('url')
            _model = m.get('model') or (m.get('models') or [None])[0]
            if not _miner or not _ep: continue
            yield {'model': _model, 'miner': _miner, 'endpoint': _ep,
                   'min_escrow': m.get('minEscrowFlop', m.get('min_escrow_flop', m.get('minEscrow', m.get('min_escrow')))),
                   'waiting': m.get('waiting', 0), 'in_progress': m.get('in_progress', m.get('inProgress', 0)),
                   'maxTurns': None, 'source': _src, 'account_id': m.get('account_id') or m.get('accountId')}
# REVIEW1 escrow fallback (2026-12-25, root-caused live: supply 1196 pairs,
# in-supply min_escrow live 4 (1 <=0.98, cooling), flopmesh 40 min 7.5,
# tensormesh 129 min 2.0, mintfleet 2 at 1.25 — the 1.0 escrow cap filtered
# everything at balance 3.6758, cap_pool 0->0 genuine, not a key mismatch).
# Cheap tier first: escrow max(0.55,mn+0.02) <= min(1.0, bal-floor-fee-tip).
# ONLY if no cheap candidate survives cap screening, fallback tier allows
# escrow up to min(2.02, bal-fee-tip-0.25) (projected >=0.25 hard), cheapest
# min_escrow first. Never in rescue mode (escrow exactly 0.52 there).
fee_v, tip_v = float(fee_s), float(tip_s)
# FIX6: caps subtract the same 0.02 buffer PROJECTED subtracts at launch,
# else boundary balances pass filtering then UNLOCK FLOOR stops the run.
cheap_cap = min(1.0, bal - reserve - fee_v - tip_v - 0.02)
fallback_cap = min(2.02, bal - fee_v - tip_v - 0.25 - 0.02)
by_ep = {}
for e in entries():
    if not e['model'] or not e['miner'] or not e['endpoint']:
        continue
    if e['miner'] in excluded or e['miner'] in cooling:
        continue
    try: mn = float(e['min_escrow'])
    except (TypeError, ValueError): continue
    if not bypass and (e['model'], e['miner']) not in supply:
        continue
    escrow_needed = max(0.55, mn + 0.02)
    if escrow_needed <= cheap_cap:
        tier = 'cheap'
    elif rescue_s != '1' and escrow_needed <= fallback_cap:
        tier = 'fallback'
    else:
        continue
    prev = by_ep.get(e['endpoint'])
    if prev and prev['escrow_needed'] <= escrow_needed:
        continue
    by_ep[e['endpoint']] = {**e, 'min_escrow': mn, 'escrow_needed': escrow_needed, 'tier': tier}
def ultra_reliable(miner):
    # FIX6: recent<=30m AND success24h>=0.95 AND capPos5>=4
    t = tp.get(miner) or {}
    _lsm = t.get('lastSettledMin'); _sr = t.get('successRate24h')
    return (isinstance(_lsm, (int, float)) and _lsm <= 30
            and isinstance(_sr, (int, float)) and _sr >= 0.95
            and (cap_hist.get(miner) or {}).get('capPos5', 0) >= 4)
def fallback_gate_ok(miner, escrow_needed):
    remaining = bal - escrow_needed - fee_v - tip_v - 0.02
    return not (escrow_needed > 1.0 and remaining < 1.50) or ultra_reliable(miner)
def eligible(tier):
    pool = [e for e in by_ep.values() if e['tier'] == tier]
    ok = []
    for e in pool:
        if not cap_ok(e['miner']):
            continue
        if not price_ok(e['miner'], e['endpoint'], e['escrow_needed']):
            continue
        t = tp.get(e['miner']) or {}
        _ky = kiyo.get(e['miner']) or {}
        # FIX6 fallback deadlock guard: escrow>1.0 leaving <1.50 after open
        # cannot pay the 100x refund fee (~1.49) if the miner times out —
        # that re-creates the 2026-12-19 deadlock. Such bets only on
        # ultra-reliable miners (recent<=30m AND success>=0.95 AND
        # capPos5>=4); otherwise wait for a cheaper miner to leave cooldown.
        _remaining = bal - e['escrow_needed'] - fee_v - tip_v - 0.02
        if e['escrow_needed'] > 1.0 and _remaining < 1.50:
            _lsm = t.get('lastSettledMin'); _sr = t.get('successRate24h')
            if not ultra_reliable(e['miner']):
                print(f"fallback reliability gate: {e['endpoint']} escrow={e['escrow_needed']} remaining={_remaining:.4f}<1.50 but lastSettledMin={_lsm} success24h={_sr} capPos5={(cap_hist.get(e['miner']) or {}).get('capPos5')} — excluded (refund-fee deadlock guard)")
                continue
        ok.append({**e, 'fallback': tier == 'fallback',
                   'success_rate': t.get('successRate24h'),
                   'last_settled_min': t.get('lastSettledMin'),
                   'settled_1h': t.get('settled1h'),
                   'kiyo_success': _ky.get('success'), 'kiyo_vs_model': _ky.get('vs_model'),
                   'kiyo_rank': _ky.get('rank'), 'kiyo_n_open': _ky.get('n_open')})
    return len(pool), ok
cheap_before, cheap_ok = eligible('cheap')
fallback_before, fallback_ok = eligible('fallback')
if cheap_ok:
    cap_pool_before, cands = cheap_before, cheap_ok
    cap_pool_after = len(cheap_ok)
else:
    cap_pool_before, cands = fallback_before, fallback_ok
    cap_pool_after = len(fallback_ok)
    if fallback_ok:
        print(f"ESCROW FALLBACK: no candidate with escrow<=1.0 survived; allowing escrow up to min(2.02, bal-fee-tip-0.25-0.02)={fallback_cap:.4f} (bal={bal} fee={fee_v} tip={tip_v}), cheapest min_escrow first, projected>=0.25 hard")
starter = load(mf_f).get('starter') or {}
starter_c = None
if starter.get('openNow') and starter.get('miner') and starter.get('endpoint'):
    try: smin = float(starter.get('minEscrowFlop'))
    except (TypeError, ValueError): smin = None
    smax = starter.get('maxWalletFlop')
    if smin is not None and bal >= smin and max(0.55, smin + 0.02) <= (cheap_cap if cheap_ok else fallback_cap) and (smax is None or bal <= float(smax)) \
       and starter.get('miner') not in excluded and starter.get('miner') not in cooling \
       and cap_ok(starter.get('miner')) and price_ok(starter.get('miner'), starter.get('endpoint'), max(0.55, smin + 0.02)) \
       and fallback_gate_ok(starter.get('miner'), max(0.55, smin + 0.02)) \
       and (bypass or (starter.get('model'), starter.get('miner')) in supply):
        cands = [c for c in cands if c['endpoint'] != starter['endpoint']]
        starter_c = {'model': starter.get('model'), 'miner': starter.get('miner'),
                     'endpoint': starter.get('endpoint'), 'min_escrow': smin,
                     'waiting': 0, 'in_progress': 0, 'maxTurns': None,
                     'source': 'mintfleet-starter',
                     'success_rate': (tp.get(starter.get('miner')) or {}).get('successRate24h'),
                     'last_settled_min': (tp.get(starter.get('miner')) or {}).get('lastSettledMin'),
                     'settled_1h': (tp.get(starter.get('miner')) or {}).get('settled1h')}
        print(f"starter lane OPEN: {starter['endpoint']} {starter.get('model')} min={smin} (goes first)")
    else:
        print(f"starter lane not eligible: openNow={starter.get('openNow')} min={smin} maxWallet={smax} balance={bal}")
else:
    print(f"starter lane closed: openNow={starter.get('openNow')} pause={starter.get('pauseReason')} remainingToday={starter.get('remainingToday')}")
def sort_key(c):
    # UPDATE 2026-12-10: 4 escrows in a row stuck on miners that acked (or
    # never acked) and never settled; each timeout refund burned ~0.06 FLOP
    # in fees. Prefer miners with a PAID settlement in the last 30 min
    # (trackingport lastSettledMin/settled1h, verified live 2026-12-10);
    # no recent-settlement data = fall back to the old success24h order.
    # The old top-10 day rotation is dropped: with few eligible candidates
    # it rotated the start onto the worst miner in the list.
    lsm = c.get('last_settled_min')
    recent = 0 if isinstance(lsm, (int, float)) and lsm <= 30 else 1
    sr = c['success_rate'] if isinstance(c['success_rate'], (int, float)) else 0.5
    s1h = c['settled_1h'] if isinstance(c.get('settled_1h'), (int, float)) else 0
    lsm_key = lsm if isinstance(lsm, (int, float)) else 99999
    load_n = (c.get('waiting') or 0) + (c.get('in_progress') or 0)
    mt = c['maxTurns'] if isinstance(c.get('maxTurns'), (int, float)) else 9999
    # 2026-12-14 operator hedge: Gn per settled session is fixed by model+tokens
    # (14B=32,894 vs 8B=18,325 measured on flopscan), escrow size does not
    # change it. If vouchers are retroactively recalculated as
    # min(escrow, Gn x fixed price), bigger models earn ~80% more per
    # session at no cost under the spend-based reading either. Prefer
    # >=14B miners when success rates are comparable (bucketed by 0.2 so a
    # clearly more reliable small miner still wins). Escrow cap stays
    # max(15, 15% balance).
    # 2026-12-17 operator: live mint = Gn x 2e-8, so rank by expected Gn
    # (model size x success rate; Gn scales with params: 14B=32,894,
    # 8B=18,325 measured). Unknown model size counts as 8B.
    import re as _re
    _m = _re.search(r'(\d+(?:\.\d+)?)b\b', (c.get('model') or '').lower())
    model_b = float(_m.group(1)) if _m else 8.0
    # Kiyo overlay (2026-12-24): 6h chain success + vs_model speed/Gn factor
    # adjusts expected Gn; unknown miners keep old score (no penalty).
    eff_sr, vs_factor = sr, 1.0
    if isinstance(c.get('kiyo_success'), (int, float)) and (c.get('kiyo_n_open') or 0) >= 5:
        eff_sr = c['kiyo_success']
        vs = c.get('kiyo_vs_model')
        if isinstance(vs, (int, float)):
            vs_factor = 0.8 + 0.2 * min(vs, 2.5)
    # Batch1 unlock ranking: reliability first, no expected-Gn/model size.
    # REVIEW1: fallback tier sorts cheapest min_escrow first (escrow size is
    # the binding constraint there); cheap tier keeps reliability order.
    cheap = 0 if c['min_escrow'] <= 0.60 else 1
    reliable = 0 if eff_sr >= 0.95 else 1
    if c.get('fallback'):
        return (1, c['min_escrow'], recent, reliable, -eff_sr, load_n, cheap, -s1h, lsm_key, mt)
    return (0, 0, recent, reliable, -eff_sr, load_n, cheap, -s1h, lsm_key, mt)
cands.sort(key=sort_key)
if starter_c:
    cands.insert(0, starter_c)
for c in cands:
    s = cap_hist.get(c['miner']) or {}
    c['cap_pos'] = s.get('capPos'); c['cap_samples'] = s.get('samples'); c['cap_max'] = s.get('maxCap'); c['cap_pos5'] = s.get('capPos5')
json.dump(cands, open(out, 'w'), indent=2)
if price_filter_excluded: print(f"same-price/fleet filter excluded: {price_filter_excluded}")
if price_filter_missing: print(f"same-price/fleet filter: {price_filter_missing} candidate(s) missing recent data, passed (log-only)")
print(f"candidates={len(cands)} balance={bal} supply_pairs={len(supply)} bypass={bypass} cap_pool {cap_pool_before}->{cap_pool_after} (cap>=1000 history, strict) cheap_ok={len(cheap_ok)} fallback_ok={len(fallback_ok)} fallback_cap={fallback_cap:.4f}")
for c in cands[:8]:
    print(f"  {c['source']:17} {c['endpoint']:45} {c['model']:18} min={c['min_escrow']} escrow={c.get('escrow_needed')} fallback={bool(c.get('fallback'))} success24h={c['success_rate']} lastSettledMin={c.get('last_settled_min')} settled1h={c.get('settled_1h')} capPos={c.get('cap_pos')}/{c.get('cap_samples')} load={(c.get('waiting') or 0)+(c.get('in_progress') or 0)}")
PY
  # Readiness probe (2026-12-10): ORDER IS cap-screen (cached) + pre-sort
  # FIRST (candidates.json above), THEN probe top 40 concurrently — probing
  # before cap screening would truncate high-reliability cheap miners beyond
  # the probe window. Gateway-empty bypass skips ONLY supply filter, never
  # cap screening or cooldown (both applied above regardless of bypass).
  # POST /session/info-proof to top candidates, ready first. The old
  # handshake check only proved the endpoint alive; miners acked and never
  # settled six times. Probe failure keeps the pre-probe order.
  timeout 60 python3 "$BASE/local/miner_probe.py" "$STATE/candidates.json" 40 2>/dev/null | tee -a "$LOG" || log "WARN miner probe failed; keeping pre-probe candidate order"
  CAND_COUNT=$(python3 -c "import json;print(len(json.load(open('$STATE/candidates.json'))))" 2>/dev/null || echo 0)
  # Hybrid via (2026-12-18): offer first; if cap-screened pool <4, fall
  # back to auto WITHIN the same cap-known pool (never cap=0-history).
  VIA_MODE=offer  # batch1: --via auto fallback removed; pool empty = skip, never force-open
  # Miner failure cooldown recorder: 2h, doubling per consecutive failure,
  # cap 12h. Settled session clears the miner's record.
  miner_cooldown_record() { # $1=miner $2=fail|ok
    python3 - "$STATE/miner-cooldown.json" "$1" "$2" <<'PYEOF' 2>/dev/null | tee -a "$LOG"
import json,sys,time,os
path, miner, result = sys.argv[1:4]
try: d = json.load(open(path))
except Exception: d = {}
if result == 'ok':
    if miner in d: del d[miner]; print(f"miner {miner} settled; cooldown cleared")
elif result == 'capacity':
    e = d.get(miner) or {}
    d[miner] = {'fails': int(e.get('fails') or 0), 'until': time.time() + 3600, 'last_fail': e.get('last_fail')}
    print(f"miner {miner} capacity full; cooling off 1h (no failure recorded)")
else:
    e = d.get(miner) or {}
    fails = int(e.get('fails') or 0) + 1
    wait = min(7200 * (2 ** (fails - 1)), 12 * 3600)
    d[miner] = {'fails': fails, 'until': time.time() + wait, 'last_fail': time.time()}
    print(f"miner {miner} failed/unsettled (#{fails}); cooling off {wait//3600}h")
tmp = path + '.tmp'; json.dump(d, open(tmp, 'w'), indent=2); os.replace(tmp, path)
PYEOF
  }
  # Parallel spend (2026-12-12, operator-approved; raised to 4 on 2026-12-16): run up to 4 parallel (batch1: now 1 unlock only)
  # sessions concurrently on DIFFERENT miners (claiming outpaces the old
  # one-channel-at-a-time spend; refill = 2x settled, so spend speed caps
  # tomorrow's claim). Prior rules unchanged except escrow cap raised
  # 1.0->2.0 on 2026-12-12 (operator-approved; voucher verification
  # pending fee multiplier <50x): ready-probe
  # candidates only, long prompt/1024 tokens, fee gate, capacity/fee
  # rejections never cool a miner, real failures cool, every channel id
  # tracked for timeout recovery, no new launch after 35min elapsed.
  # Nonce risk: one wallet signing two channel-opens at once can collide
  # on the account nonce, so launches are staggered 45s (session itself
  # runs minutes; still effectively parallel) and a nonce-conflict
  # rejection is classified no-failure/no-cooldown, retried next round.
  # Per-attempt stdout/stderr files: parallel attempts must never share
  # /tmp/flop_session_err.txt or session.json (clobbering = lost channel
  # ids = untracked escrow). Batch model: launch up to 2, wait both,
  # classify each, launch replacements for capacity/nonce rejections
  # until 4 channels opened, 10 real attempts, candidates exhausted, a
  # fee rejection (chain-wide: stop), or the 35min launch budget.
  PARALLEL=1; TARGET_CHANNELS=1; MAX_ATTEMPTS=10; STAGGER_SECS=45  # batch1: unlock only, 1 at a time all tiers, target 1 settled
  # Top-fee unlock: strictly 1 at a time, target 1 settled, attempts capped
  # by rolling-24h remainder (recorded at launch below).
  if [ "${TOP_FEE_UNLOCK:-0}" = "1" ]; then PARALLEL=1; TARGET_CHANNELS=1; log "unlock >70x mode: parallel 1 target 1 failed-burn quota remaining $TOP_FEE_ATTEMPTS_REMAINING (settled unlock free, grant resets)"; fi
  if [ "${RESCUE_MODE:-0}" = "1" ]; then PARALLEL=1; TARGET_CHANNELS=1; MAX_ATTEMPTS=1; log "rescue mode: parallel 1 target 1 max_attempts 1 escrow $RESCUE_ESCROW"; fi
  BURN_COUNT=0; BURN_LIMIT=2; LOW_BAL_BURN=0; python3 -c "import sys; sys.exit(0 if float('$BAL_AFTER') <= 5.0 else 1)" 2>/dev/null && { BURN_LIMIT=1; LOW_BAL_BURN=1; }
  # AUDIT7 P1-3: last failed-burn quota slot (incl. one-time exception,
  # which sets remaining=1) = single real burn stops the run, even at
  # balance >5.0; zero-fee no-offer/BadNonce may still rotate candidates.
  if [ "${TOP_FEE_UNLOCK:-0}" = "1" ] && [ "${TOP_FEE_ATTEMPTS_REMAINING:-2}" -le 1 ] 2>/dev/null; then
    BURN_LIMIT=1; log "burn limit 1: top-fee failed-burn quota remaining ${TOP_FEE_ATTEMPTS_REMAINING:-1} (single real burn stops this run)"
  fi
  TRIED=0; CHANNELS_OPENED=0; CHANNEL_OPENED=false; INDEXER_UNAVAILABLE=0; SPENT_MINER=""; SPENT_MODEL=""; SPENT_ENDPOINT=""
  COMMITTED="0"; FEE_COMMITTED_EST="0"; STOP_SPEND=0
  record_burn_submission() { # supplement: FAILED burn only (capacity/OfferNonceUsed/opened-unsettled); settled unlock never calls this
    [ "${TOP_FEE_UNLOCK:-0}" = "1" ] || return 0
    python3 - "$STATE/top-fee-unlock.json" <<'PYEOF' 2>/dev/null || log "WARN failed burn record failed"
import json,sys,time,os
path=sys.argv[1]; now=int(time.time())
try: d=json.load(open(path))
except Exception: d={'high_since':now}
failed=[t for t in d.get('failed_burns', d.get('attempts',[])) if now-int(t)<86400]+[now]
cycle_start=int(d.get('cycle_started_at') or now)
cycle=int(d.get('cycle_failed_burns', len(failed)-1))+1
if now-cycle_start>=86400: cycle=1; cycle_start=now
d={'high_since':d.get('high_since'),'failed_burns':failed,'cycle_failed_burns':cycle,'cycle_started_at':cycle_start}
tmp=path+'.tmp'; json.dump(d,open(tmp,'w')); os.replace(tmp,path)
PYEOF
  }
  consume_unlock_exception() { # AUDIT7 P1-3: one-time override consumed only on a real attempt result
    if [ "${UNLOCK_EXCEPTION:-0}" = "1" ]; then
      rm -f "$STATE/unlock-exception-once"; UNLOCK_EXCEPTION=0
      log "UNLOCK EXCEPTION consumed on attempt result ($1); override file removed"
    fi
  }
  refund_fee_est() { # REVIEW1 P0-2: zero-fee rejection — release this attempt's pre-counted fee estimate
    FEE_COMMITTED_EST=$(python3 -c "print(f\"{max(0.0,float('$FEE_COMMITTED_EST')-float('$EST_OPEN_FEE')-float('$TIP_FLOP')-0.02):.4f}\")")
  }
  burn_breaker() { # $1=kind; capacity/OfferNonceUsed on-chain burn
    BURN_COUNT=$((BURN_COUNT+1)); record_burn_submission
    log "BURN BREAKER: $1 burn $BURN_COUNT/$BURN_LIMIT this run (balance $BAL_AFTER)"
    if [ "$BURN_COUNT" -ge "$BURN_LIMIT" ]; then
      STOP_SPEND=1
      if [ "${LOW_BAL_BURN:-0}" = "1" ]; then
        python3 -c "import json,time; json.dump({'until':time.time()+5400,'reason':'low-balance burn'},open('$STATE/unlock-burn-cooldown.json','w'))" 2>/dev/null
        log "BURN BREAKER: balance <=5.0 single burn; stopping + 90min cooldown (or switch operator manually)"
      elif [ "$BURN_LIMIT" = "1" ]; then
        log "BURN BREAKER: last failed-burn quota slot burned; stopping spend this run (no 90min cooldown: grant landing must re-arm immediately)"
      else
        log "BURN BREAKER: 2 burns; stopping spend this run"
      fi
    fi
  }
  NO_BARE_FALLBACK=0
  bare_unlock_fallback() {
    [ "${FLOP_BARE_UNLOCK:-1}" = "1" ] || { log "bare unlock fallback disabled via FLOP_BARE_UNLOCK"; return 0; }
    [ "${UNLOCK_NEEDED:-0}" = "1" ] && [ "$SKIP_SPEND" != "1" ] || return 0
    if (( $(date +%s) - RUN_START > 2100 )); then log "bare unlock fallback skipped: run budget >2100s"; return 0; fi
    python3 -c "import sys; sys.exit(0 if float('$BAL_AFTER') >= 0.55 + float('${FEE_MULT:-100}')*0.010 + float('${TIP_FLOP:-0.1}') + 0.27 else 1)" 2>/dev/null || { log "bare unlock fallback skipped: balance $BAL_AFTER below 0.55+fee+tip+0.27"; return 0; }
    log "bare unlock fallback: timeout 960 node multiturn_run.mjs --unlock (indexer_unavailable=${INDEXER_UNAVAILABLE:-0} cand=$CAND_COUNT opened=$CHANNELS_OPENED)"
    timeout -k 20 960 node "$BASE/multiturn_run.mjs" --unlock > "$STATE/unlock-last.log" 2>&1
    local UL_RC=$?
    cat "$STATE/unlock-last.log" >> "$LOG"
    local UL_LINE UL_OUTCOME UL_MINER UL_CHANNEL
    UL_LINE=$(grep '"event":"unlock_result"' "$STATE/unlock-last.log" | tail -1)
    UL_OUTCOME=$(printf '%s' "$UL_LINE" | python3 -c "import json,sys; print(json.load(sys.stdin).get('outcome',''))" 2>/dev/null)
    UL_MINER=$(printf '%s' "$UL_LINE" | python3 -c "import json,sys; print(json.load(sys.stdin).get('miner',''))" 2>/dev/null)
    UL_CHANNEL=$(printf '%s' "$UL_LINE" | python3 -c "import json,sys; print(json.load(sys.stdin).get('channelId',''))" 2>/dev/null)
    if [ "$UL_RC" = "124" ] || [ "$UL_RC" = "137" ] || [ "$UL_RC" = "143" ] || [ -z "$UL_OUTCOME" ]; then
      local UL_BAL_NOW; UL_BAL_NOW=$(read_balance)
      if ! { [ "$UL_BAL_NOW" != "?" ] && [ -n "$UL_BAL_NOW" ] && python3 -c "import sys; sys.exit(0 if float('$BAL_AFTER')-float('$UL_BAL_NOW') < 0.5 else 1)" 2>/dev/null; }; then
        local REC_ADDED
        REC_ADDED=$(timeout 180 node "$BASE/local/settled_reconcile.mjs" 20 0.425 2>/dev/null | python3 -c "import re,sys; m=re.search(r'settled_reconcile_result added=(\d+)', sys.stdin.read()); print(m.group(1) if m else 0)" 2>/dev/null || echo 0)
        if python3 -c "import sys; sys.exit(0 if float('${REC_ADDED:-0}') > 0 else 1)" 2>/dev/null; then
          SETTLED=true; consume_unlock_exception settled; log "bare unlock timeout-killed but settled_reconcile added=$REC_ADDED; settled"
        else
          CHANNEL_OPENED=true; SPENT_MINER="$UL_MINER"; SPENT_MODEL="qwen/qwen3-14b"; export SPENT_MINER SPENT_MODEL SPENT_ENDPOINT CHANNEL_OPENED
          consume_unlock_exception bare-unlock-timeout-burn; burn_breaker bare-unlock-timeout
          timeout 180 node "$BASE/local/channel_discover.mjs" 600 >> "$LOG" 2>&1 || true
          if python3 -c "import sys; sys.exit(0 if float('$BAL_AFTER') < 10 else 1)" 2>/dev/null; then
            python3 -c "import json,time; json.dump({'failedAt':int(time.time()),'miner':'$UL_MINER'},open('$STATE/failed-wait-refund.json','w'))" 2>/dev/null
          fi
          log "bare unlock timeout-killed rc=$UL_RC balance drop>=0.5/unreadable; opened-unsettled burn recorded"
        fi
      else
        log "bare unlock timeout-killed rc=$UL_RC no-charge (balance $BAL_AFTER now $UL_BAL_NOW drop<0.5); no burn/cooldown, next heartbeat reconciles"
      fi
      return 0
    fi
    case "$UL_OUTCOME" in
      settled)
        SETTLED=true; CHANNEL_OPENED=true; SPENT_MINER="$UL_MINER"; SPENT_MODEL="qwen/qwen3-14b"
        export SPENT_MINER SPENT_MODEL SPENT_ENDPOINT CHANNEL_OPENED
        [ -n "$UL_MINER" ] && miner_cooldown_record "$UL_MINER" ok
        consume_unlock_exception settled; log "bare unlock settled; refill unlock done" ;;
      opened_unsettled)
        CHANNEL_OPENED=true; SPENT_MINER="$UL_MINER"; SPENT_MODEL="qwen/qwen3-14b"
        export SPENT_MINER SPENT_MODEL SPENT_ENDPOINT CHANNEL_OPENED
        consume_unlock_exception bare-unlock-opened-unsettled
        [ -n "$UL_MINER" ] && miner_cooldown_record "$UL_MINER" fail
        burn_breaker bare-unlock-opened-unsettled
        if python3 -c "import sys; sys.exit(0 if float('$BAL_AFTER') < $CYCLE_LOCK_BELOW else 1)" 2>/dev/null; then
          python3 -c "import json,time; json.dump({'failedAt':int(time.time()),'miner':'$UL_MINER'},open('$STATE/failed-wait-refund.json','w'))" 2>/dev/null
        fi
        log "bare unlock opened unsettled; burn breaker + cooldown recorded" ;;
      skipped|preopen_failed|closed_unconfirmed)
        log "bare unlock outcome=$UL_OUTCOME zero-spend/pending-reconcile; no burn, no cooldown" ;;
      *) log "bare unlock outcome=${UL_OUTCOME:-unknown} unrecognized; no burn assumed, check unlock-last.log" ;;
    esac
  }
  if [ "$CAND_COUNT" -gt 0 ]; then
    export FLOP_PW=$(cat "$BASE/identity/password.txt")
    mapfile -t CAND_LINES < <(python3 -c "import json; [print(f\"{c['model']}|{c['miner']}|{c['endpoint']}|{c['min_escrow']}\") for c in json.load(open('$STATE/candidates.json'))]")
    CAND_IDX=0
    # One session attempt; writes only its own files. Args: idx model miner endpoint escrow
    # Supp4: multi-topic research prompt pool, rotate per attempt (state
    # index) — never repeat one fixed prompt daily (manufactured activity).
    UNLOCK_TOPICS=(
      "Using official Nobel Prize sources, trace Einstein path from the Swiss Patent Office through his 1905 papers to his Nobel Prize: what problems did he study, which work did the prize recognize, what puzzled scientists about the photoelectric effect, how did Einstein explain it, and how did that differ from special relativity? Explain in detail with sources and comparisons."
      "Trace how the discovery of penicillin moved from Fleming laboratory observation to industrial production in the 1940s: what problems blocked mass production, how were they solved, and how did it change wartime and civilian medicine? Explain in detail with sources and comparisons."
      "Explain how the double-helix structure of DNA was established: what evidence came from X-ray diffraction, base-composition studies, and model building, who contributed what, and what remained unresolved in 1953? Explain in detail with sources and comparisons."
      "Trace the development of plate tectonics from continental drift to seafloor spreading: what observations were decisive, why was Wegener rejected, and how did paleomagnetism settle the debate? Explain in detail with sources and comparisons."
      "Explain how mRNA vaccine technology developed over four decades: what problems of stability and immune reaction had to be solved, what changed with modified nucleosides and lipid nanoparticles, and why did it scale in 2020? Explain in detail with sources and comparisons."
      "Trace how the cosmic microwave background was predicted and detected: what did Gamow and others calculate, what did Penzias and Wilson actually observe, and how did COBE and later missions refine the picture? Explain in detail with sources and comparisons."
      "Explain the history of the periodic table from Mendeleev to the modern form: what predictions did it make, how did Moseley atomic numbers fix its anomalies, and how are new elements verified today? Explain in detail with sources and comparisons."
      "Trace how CRISPR went from bacterial immune curiosity to genome-editing tool: what were the key experiments, what limits remain on accuracy and delivery, and how is it regulated in medicine and agriculture? Explain in detail with sources and comparisons."
    )
    # RPC420 (2026-12-27): session run must use the genesis-verified
    # healthy endpoint fee_check selected (state/rpc-endpoint.json), not
    # dead-end on the official primary when it is down/flaky (main RPC
    # outage 2026-12-26 night; fee_check failed over, session did not).
    # Fresh (<1800s) + allowlist only; stale/missing = stock primary.
    SESSION_RPC=$(python3 - "$STATE/rpc-endpoint.json" <<'PYEOF' 2>/dev/null || echo "wss://testnet.flop.network"
import json,sys,time
allow={'wss://testnet.flop.network','wss://flop-testnet-rpc.publicnode.com','wss://flop-testnet-rpc.rubynodes.io'}
try:
    d=json.load(open(sys.argv[1]))
    ep=d.get('endpoint'); age=time.time()-float(d.get('ts',0))
    print(ep if ep in allow and age<1800 else 'wss://testnet.flop.network')
except Exception:
    print('wss://testnet.flop.network')
PYEOF
)
    log "session RPC endpoint: $SESSION_RPC (genesis-verified via fee_check failover when fresh)"
    run_attempt() {
      local idx="$1" model="$2" miner="$3" endpoint="$4" escrow="$5"
      local topic_idx=0
      topic_idx=$(python3 -c "
import os
f='$STATE/prompt-topic-idx'
try: n=int(open(f).read().strip())
except Exception: n=0
open(f,'w').write(str(n+1))
print(n % ${#UNLOCK_TOPICS[@]})" 2>/dev/null || echo 0)
      # Batch A/FIX6: /no_think suffix ONLY for qwen3 models (faster turn,
      # lower timeout risk); other models get no control token.
      # max_tokens stays 1024 (voucher Gn unchanged until settled A/B).
      local prompt_text="${UNLOCK_TOPICS[$topic_idx]}"
      case "$(echo "$model" | tr '[:upper:]' '[:lower:]')" in *qwen3*) prompt_text="$prompt_text /no_think" ;; esac
      log "unlock prompt topic $topic_idx/${#UNLOCK_TOPICS[@]}"
      # RPC420: outer timeout 660 -> 1080 (watch 420s inclusion + inference/settle 300-450s; 660 would self-kill mid-settlement and lock escrow)
      timeout -k 30 1080 flop --network testnet --rpc "$SESSION_RPC" --rpc-timeout 60000 --keystore "$BASE/identity/keystore.json" --password-env FLOP_PW session run --miner "$miner" --model "$model" --endpoint "$endpoint" --prompt "$prompt_text" --max-flop "$escrow" --max-duration 1200 --max-tokens 1024 --via "$VIA_MODE" --indexer https://mailbox.testnet.flop.network --json > "$STATE/session-$idx.json" 2> "$STATE/session-$idx.err"
      echo "$?" > "$STATE/session-$idx.rc"
    }
    while [ "$CHANNELS_OPENED" -lt "$TARGET_CHANNELS" ] && [ "$TRIED" -lt "$MAX_ATTEMPTS" ] && [ "$STOP_SPEND" = "0" ]; do
      BATCH_PIDS=(); BATCH_META=()
      while [ "${#BATCH_PIDS[@]}" -lt "$PARALLEL" ] && [ $((CHANNELS_OPENED + ${#BATCH_PIDS[@]})) -lt "$TARGET_CHANNELS" ] && [ "$TRIED" -lt "$MAX_ATTEMPTS" ] && [ "$CAND_IDX" -lt "${#CAND_LINES[@]}" ] && [ "$STOP_SPEND" = "0" ]; do
        ELAPSED=$(( $(date +%s) - RUN_START ))
        if [ "$ELAPSED" -gt 2100 ]; then
          NO_BARE_FALLBACK=1
          log "run time budget: ${ELAPSED}s elapsed (>35min); not starting new session attempts, next heartbeat continues"
          STOP_SPEND=1; break
        fi
        IFS='|' read -r MODEL MINER ENDPOINT MINESC <<< "${CAND_LINES[$CAND_IDX]}"
        CAND_IDX=$((CAND_IDX+1))
        [ -z "$MINER" ] && continue
        # Handshake pre-check: no challenge header = dead endpoint; skip
        # WITHOUT opening a channel, no escrow at risk, no attempt consumed.
        if ! curl -s -m 15 -D - -o /dev/null "$ENDPOINT/session/info" 2>/dev/null | grep -qi "x-flop-session-challenge"; then
          log "candidate $ENDPOINT no handshake challenge; skipping (no attempt consumed)"
          continue
        fi
        # Escrow vs balance minus already-committed parallel escrows.
        if [ "${RESCUE_MODE:-0}" = "1" ]; then
          # Rescue: only miners accepting escrow 0.52, escrow exactly 0.52.
          if python3 -c "import sys; sys.exit(0 if float('$MINESC') > float('$RESCUE_ESCROW') else 1)" 2>/dev/null; then
            log "rescue mode: min_escrow $MINESC > $RESCUE_ESCROW; skipping $ENDPOINT"; continue
          fi
          ESCROW="$RESCUE_ESCROW"
        else
          # REVIEW1: escrow max(0.55,mn+0.02), cap 2.02 (fallback tier only
          # reaches here when no <=1.0 candidate existed; projected>=0.25
          # check below stays hard).
          ESCROW=$(python3 -c "mn=float('$MINESC'); e=max(float('$UNLOCK_ESCROW_MIN'), mn+0.02); print('SKIP' if e > 2.02 or e < mn else f'{e:.4f}')" 2>/dev/null)
          if [ -n "$ESCROW" ] && [ "$ESCROW" != "SKIP" ] && python3 -c "import sys; sys.exit(0 if float('$ESCROW') > 1.0 else 1)" 2>/dev/null; then
            log "ESCROW FALLBACK attempt: min_escrow $MINESC escrow $ESCROW (>1.0 cap, no cheap candidate; projected floor $UNLOCK_FLOOR still enforced)"
          fi
        fi
        if [ "$ESCROW" = "SKIP" ] || [ -z "$ESCROW" ]; then
          log "cannot meet min_escrow $MINESC on balance $BAL_AFTER committed $COMMITTED; skipping $ENDPOINT"
          continue
        fi
        # HARD RESERVE check before EVERY attempt (design rule): projected
        # = balance - committed escrows - attempt fees already counted this
        # run (burned or not, never released) - this escrow - est open fee
        # - 0.02 buffer. Below 1.5 = stop spending this run entirely; a
        # cheaper candidate cannot fix it (escrow is 1.0 flat, fee is
        # chain-wide), and further attempts would only burn toward it.
        PROJECTED=$(python3 -c "print(f\"{float('$BAL_AFTER')-float('$COMMITTED')-float('$FEE_COMMITTED_EST')-float('$ESCROW')-float('$EST_OPEN_FEE')-float('$TIP_FLOP')-0.02:.4f}\")" 2>/dev/null || echo "")
        RESERVE_FLOOR="$UNLOCK_FLOOR"  # batch1: unlock/rescue projected >=0.25; survival floor blocks non-unlock only
        if [ -z "$PROJECTED" ] || python3 -c "import sys; sys.exit(0 if float('$PROJECTED') < float('$RESERVE_FLOOR') else 1)" 2>/dev/null; then
          log "UNLOCK FLOOR: projected balance ${PROJECTED:-unknown} < $RESERVE_FLOOR after escrow $ESCROW + est fee $EST_OPEN_FEE (balance $BAL_AFTER committed $COMMITTED fees_counted $FEE_COMMITTED_EST rescue=${RESCUE_MODE:-0}); not opening, stopping spend this run"
          STOP_SPEND=1; break
        fi
        TRIED=$((TRIED+1))
        # Supplement: >70x FAILED burn recorded on classification (capacity/OfferNonceUsed/opened-unsettled count; settled unlock, zero-fee no-offer/502/fee-refusal do not).
        COMMITTED=$(python3 -c "print(f\"{float('$COMMITTED')+float('$ESCROW'):.4f}\")")
        FEE_COMMITTED_EST=$(python3 -c "print(f\"{float('$FEE_COMMITTED_EST')+float('$EST_OPEN_FEE')+float('$TIP_FLOP')+0.02:.4f}\")")
        log "session attempt $TRIED (parallel batch, ${#BATCH_PIDS[@]} running): model=$MODEL miner=$MINER endpoint=$ENDPOINT min_escrow=$MINESC escrow=$ESCROW (balance $BAL_AFTER committed $COMMITTED fees_counted $FEE_COMMITTED_EST projected_after $PROJECTED unlock_floor $UNLOCK_FLOOR survival_floor ${SURVIVAL_FLOOR:-} tip $TIP_FLOP)"
        run_attempt "$TRIED" "$MODEL" "$MINER" "$ENDPOINT" "$ESCROW" 9>&- &
        BATCH_PIDS+=("$!"); BATCH_META+=("$TRIED|$MODEL|$MINER|$ENDPOINT|$ESCROW")
        # Stagger concurrent launches so the two channel-open extrinsics
        # do not sign against the same account nonce in the same second.
        if [ "${#BATCH_PIDS[@]}" -lt "$PARALLEL" ] && [ $((CHANNELS_OPENED + ${#BATCH_PIDS[@]})) -lt "$TARGET_CHANNELS" ]; then sleep "$STAGGER_SECS"; fi
      done
      [ "${#BATCH_PIDS[@]}" -eq 0 ] && break
      for pid in "${BATCH_PIDS[@]}"; do wait "$pid" 2>/dev/null; done
      # Classify each finished attempt with its OWN files.
      for meta in "${BATCH_META[@]}"; do
        IFS='|' read -r A_IDX A_MODEL A_MINER A_ENDPOINT A_ESCROW <<< "$meta"
        A_JSON="$STATE/session-$A_IDX.json"; A_ERR="$STATE/session-$A_IDX.err"
        cp "$A_JSON" "$STATE/session.json" 2>/dev/null
        log "session attempt $A_IDX result: $(head -c 500 "$A_JSON" 2>/dev/null)"
        if [ -s "$A_ERR" ]; then grep -v "@polkadot" "$A_ERR" | grep -v "Either remove" | grep -v "conflicting" | grep -v "esm " | tail -n 5 | tee -a "$LOG"; fi
        python3 - "$A_JSON" "$A_ERR" "$STATE/open-channels.txt" <<'PYEOF' 2>/dev/null | tee -a "$LOG"
import re,sys,os
ids=set()
for p in sys.argv[1:3]:
    try: ids.update(re.findall(r'"channel(?:Id|_id)?"\s*:\s*"(0x[0-9a-fA-F]{64})"', open(p).read()))
    except Exception: pass
out=sys.argv[3]
existing={l.strip() for l in open(out) if l.strip()} if os.path.exists(out) else set()
new=sorted(ids-existing)
if new:
    with open(out,'a') as f:
        for i in new: f.write(i+'\n')
    print('tracked channel id(s) for timeout recovery:', ', '.join(new))
PYEOF
        # LEAKFIX 2026-12-28 (fix 1): capture the session exit code
        # run_attempt wrote to session-$idx.rc. A timeout-killed session
        # (rc 124 timeout / 137 SIGKILL / 143 SIGTERM) must NEVER fall
        # through to the no-channel / zero-fee-rotation classification
        # below: the open may have landed and locked escrow while the
        # output files are empty, so rotating to the next candidate
        # double-opens and the burn is never counted. Priority: settled
        # evidence first (no double-count), then live-balance recheck.
        SESS_RC=$(cat "$STATE/session-$A_IDX.rc" 2>/dev/null || echo "")
        log "session attempt $A_IDX rc=${SESS_RC:-unknown}"
        SETTLED_EVIDENCE=0
        if python3 - "$A_JSON" <<'SETTLEDPY' 2>/dev/null
import json,sys
try: d=json.load(open(sys.argv[1]))
except Exception: sys.exit(1)
def num(v):
    try:
        x=float(v)
        return x/1e18 if x>1e6 else x
    except Exception: return 0.0
paid=num(d.get('minerPaid', d.get('miner_paid')))
ok = d.get('settled') is True or (isinstance(d.get('settle_tx'),str) and d['settle_tx'].startswith('0x')) or paid>0
sys.exit(0 if ok else 1)
SETTLEDPY
        then SETTLED_EVIDENCE=1; fi
        if [ "$SESS_RC" = "124" ] || [ "$SESS_RC" = "137" ] || [ "$SESS_RC" = "143" ]; then
          if [ "$SETTLED_EVIDENCE" = "1" ]; then
            log "miner $A_MINER session timeout-killed rc=$SESS_RC but settled evidence present; normal settled classification below, no failed-burn double-count"
          else
            TIMEOUT_BAL_NOW=$(read_balance)
            if [ "$TIMEOUT_BAL_NOW" != "?" ] && [ -n "$TIMEOUT_BAL_NOW" ] && python3 -c "import sys; sys.exit(0 if float('$BAL_AFTER')-float('$TIMEOUT_BAL_NOW') < 0.5 else 1)" 2>/dev/null; then
              python3 - "$A_JSON" "$A_ERR" "$STATE/open-channels.txt" <<'PRUNEPY' 2>/dev/null
import re,sys,os
ids=set()
for p in sys.argv[1:3]:
    try: ids.update(re.findall(r'"channel(?:Id|_id)?"\s*:\s*"(0x[0-9a-fA-F]{64})"', open(p).read()))
    except Exception: pass
out=sys.argv[3]
if ids and os.path.exists(out):
    keep=[l.strip() for l in open(out) if l.strip() and l.strip() not in ids]
    open(out,'w').write(''.join(k+'\n' for k in keep))
PRUNEPY
              COMMITTED=$(python3 -c "print(f\"{max(0.0,float('$COMMITTED')-float('$A_ESCROW')):.4f}\")")
              consume_unlock_exception timeout-killed-no-charge
              NO_BARE_FALLBACK=1
              log "miner $A_MINER session timeout-killed rc=$SESS_RC, no settled evidence, balance not charged (pre-open $BAL_AFTER now $TIMEOUT_BAL_NOW drop<0.5); no failed burn, no cooldown, STOP_SPEND=1 wait reconcile next heartbeat (never no-channel substitute)"
              STOP_SPEND=1
            else
              consume_unlock_exception timeout-killed-opened-unsettled
              record_burn_submission
              miner_cooldown_record "$A_MINER" fail
              CHANNELS_OPENED=$((CHANNELS_OPENED+1)); CHANNEL_OPENED=true
              SPENT_MINER="$A_MINER"; SPENT_MODEL="$A_MODEL"; SPENT_ENDPOINT="$A_ENDPOINT"
              NO_BARE_FALLBACK=1
              log "miner $A_MINER session timeout-killed rc=$SESS_RC, no settled evidence, balance drop>=0.5 or unreadable (pre-open $BAL_AFTER now ${TIMEOUT_BAL_NOW:-?}); opened-unsettled failed-burn recorded, STOP_SPEND=1, running channel_discover (flopscan primary, RPC 600 fallback) to track escrow (never no-channel substitute)"
              DISCOVER_OUT=$(timeout 180 node "$BASE/local/channel_discover.mjs" 600 2>/dev/null); DISCOVER_RC=$?
              echo "$DISCOVER_OUT" | tee -a "$LOG"
              if [ "$DISCOVER_RC" -ne 0 ] || echo "$DISCOVER_OUT" | grep -q "scan incomplete"; then
                log "WARN timeout-killed channel discover incomplete (rc=$DISCOVER_RC); next heartbeat balance-drop reconcile retries (late-burn dedup/already-counted match prevents double-count)"
              fi
              if python3 -c "import sys; sys.exit(0 if float('$BAL_AFTER') < $CYCLE_LOCK_BELOW else 1)" 2>/dev/null; then
                python3 -c "import json,time; json.dump({'failedAt':int(time.time()),'miner':'$A_MINER'},open('$STATE/failed-wait-refund.json','w'))" 2>/dev/null
                log "cycle lock: balance $BAL_AFTER < $CYCLE_LOCK_BELOW timeout-killed opened-unsettled; stopping, wait for escrow refund before next spend"
              fi
              STOP_SPEND=1
            fi
            continue
          fi
        fi
        # AUDIT7 P1-1 cause priority: [flop-cause] appends the raw cause to
        # the outcome-unknown message; a known non-open error (capacity /
        # OfferNonceUsed / no-offer / BadNonce / Priority too low /
        # outdated / era expired / ancient birth / State already
        # discarded) with no real settled/minerPaid must NOT enter the
        # channel-opened branch — prune the pre-written expectedId from
        # open-channels.txt and fall through to precise classification
        # below (capacity 1h, OfferNonceUsed no cooldown, zero-fee
        # TRIED-1 rotate, State-discarded ALERT).
        python3 - "$A_JSON" "$A_ERR" "$STATE/open-channels.txt" <<'PYEOF' 2>/dev/null | tee -a "$LOG"
import json,sys,re,os
KNOWN_NONOPEN=r'session offer discovery HTTP 50[23]|Reader capacity exhausted|MinerCapacityFullyReserved|TooManyCapacityReservations|OfferNonceUsed|no live signed offer|BadNonce|Priority is too low|Transaction is outdated|era (expired|exhausted)|ancient birth|State already discarded'
texts=[]
for p in sys.argv[1:3]:
    try: texts.append(open(p).read())
    except Exception: texts.append('')
settled=False
try:
    d=json.load(open(sys.argv[1]))
    v=d.get('minerPaid', d.get('miner_paid'))
    paid=float(v)/1e18 if v is not None and float(v)>1e6 else (float(v) if v is not None else 0.0)
    settled = d.get('settled') is True or (isinstance(d.get('settle_tx'),str) and d['settle_tx'].startswith('0x')) or paid>0
except Exception: pass
m=re.search(KNOWN_NONOPEN, '\n'.join(texts), re.I)
if m and not settled:
    ids=set()
    for t in texts: ids.update(re.findall(r'"channel(?:Id|_id)?"\s*:\s*"(0x[0-9a-fA-F]{64})"', t))
    out=sys.argv[3]
    if ids and os.path.exists(out):
        keep=[l.strip() for l in open(out) if l.strip() and l.strip() not in ids]
        open(out,'w').write(''.join(k+'\n' for k in keep))
    print(f"cause priority: known non-open error '{m.group(0)}' with no settled/minerPaid; expectedId pruned from open-channels.txt, falling through to precise classification (not channel-opened)")
PYEOF
        if python3 - "$A_JSON" "$A_ERR" <<'PYEOF' 2>/dev/null
import json,sys,re
KNOWN_NONOPEN=r'session offer discovery HTTP 50[23]|Reader capacity exhausted|MinerCapacityFullyReserved|TooManyCapacityReservations|OfferNonceUsed|no live signed offer|BadNonce|Priority is too low|Transaction is outdated|era (expired|exhausted)|ancient birth|State already discarded'
texts=[]
for p in sys.argv[1:3]:
    try: texts.append(open(p).read())
    except Exception: texts.append('')
settled=False
try:
    d=json.load(open(sys.argv[1]))
    v=d.get('minerPaid', d.get('miner_paid'))
    paid=float(v)/1e18 if v is not None and float(v)>1e6 else (float(v) if v is not None else 0.0)
    settled = d.get('settled') is True or (isinstance(d.get('settle_tx'),str) and d['settle_tx'].startswith('0x')) or paid>0
except Exception: pass
if settled: sys.exit(0)
if re.search(KNOWN_NONOPEN, '\n'.join(texts), re.I): sys.exit(1)
try:
    d=json.load(open(sys.argv[1]))
    keys=('channelId','channel_id','channel','channelAddress','channel_address')
    if any(d.get(k) for k in keys): sys.exit(0)
except Exception: pass
err=texts[1]
sys.exit(0 if (re.search(r'"channel"\s*:\s*"0x[0-9a-fA-F]+"', err) or 'outcome unknown' in err) else 1)
PYEOF
        then
          CHANNELS_OPENED=$((CHANNELS_OPENED+1)); CHANNEL_OPENED=true  # supplement: settled unlock does NOT consume failed-burn quota
          SPENT_MINER="$A_MINER"; SPENT_MODEL="$A_MODEL"; SPENT_ENDPOINT="$A_ENDPOINT"
          log "channel opened with miner $A_MINER ($CHANNELS_OPENED/$TARGET_CHANNELS this run); verify settlement"
          # REVIEW1 P0-5: strict JSON parse — bare grep for the minerPaid
          # KEY matched 0/null and fabricated a settled amount + cycle lock.
          if python3 - "$A_JSON" <<'PYEOF' 2>/dev/null
import json,sys
try: d=json.load(open(sys.argv[1]))
except Exception: sys.exit(1)
def num(v):
    try:
        x=float(v)
        return x/1e18 if x>1e6 else x
    except Exception: return 0.0
paid=num(d.get('minerPaid', d.get('miner_paid')))
ok = d.get('settled') is True or (isinstance(d.get('settle_tx'),str) and d['settle_tx'].startswith('0x')) or paid>0
sys.exit(0 if ok else 1)
PYEOF
          then
            miner_cooldown_record "$A_MINER" ok
            # Cycle-lock marker: cumulative minerPaid since grant; lock only
            # once it crosses 0.425 (small settled spends may accumulate).
            python3 - "$A_JSON" "$A_ESCROW" "$STATE/cycle-lock.json" "$STATE/settled-since-grant" "$CYCLE_LOCK_MIN_MINER_PAID" "$A_ERR" <<'PYEOF' 2>/dev/null | tee -a "$LOG"
import json,sys,time,os,re
ajson,escrow,lockp,flagp,need=sys.argv[1],float(sys.argv[2]),sys.argv[3],sys.argv[4],float(sys.argv[5])
paid=None
try:
    d=json.load(open(ajson)); v=d.get('minerPaid', d.get('miner_paid'))
    if v is not None:
        paid=float(v)
        if paid>1e6: paid/=1e18
except Exception: pass
if not paid: paid=escrow*0.85  # strictly settled but amount unreported/0: 85% miner split estimate (logged as ~)
try: cur=json.load(open(lockp))
except Exception: cur={}
cum=float(cur.get('cumulativeMinerPaid',0))+paid
# AUDIT7 P1-2 dedup: record this channel id so late settled reconcile
# never double-counts a settle already accumulated here.
_ids=set(cur.get('reconciledChannelIds') or [])
for _p in (ajson, sys.argv[6] if len(sys.argv)>6 else ''):
    try: _ids.update(re.findall(r'"channel(?:Id|_id)?"\s*:\s*"(0x[0-9a-fA-F]{64})"', open(_p).read()))
    except Exception: pass
out={'cumulativeMinerPaid':round(cum,10),'settledAt':cur.get('settledAt'),'reconciledChannelIds':sorted(_ids)[-20:]}
if cum>=need and not out['settledAt']: out['settledAt']=int(time.time())
tmp=lockp+'.tmp'; json.dump(out,open(tmp,'w')); os.replace(tmp,lockp)
if cum>=need: open(flagp,'a').close(); os.utime(flagp,None)
print(f"cycle lock: settled minerPaid~{paid:.4f} cumulative {cum:.4f} (need {need}); {'LOCKED until refill lands if balance<10' if cum>=need else 'not yet unlocked, may spend again'}")
PYEOF
            consume_unlock_exception settled
            STOP_SPEND=1; log "unlock settled; stopping single-turn this run (batch1: cumulative minerPaid check next run, refill/multi-turn only)"
            if [ "${TOP_FEE_UNLOCK:-0}" = "1" ]; then STOP_SPEND=1; log "top-fee unlock settled; stopping (refill unlock is the goal, back to 70x gate)"; fi
            if [ "${RESCUE_MODE:-0}" = "1" ]; then STOP_SPEND=1; log "rescue settled; stopping (refill unlocked, normal rules resume)"; fi
          elif grep -Eiq 'outcome unknown' "$A_JSON" "$A_ERR" 2>/dev/null && OUTCOME_BAL_NOW=$(read_balance) && python3 -c "import sys; sys.exit(0 if float('$BAL_AFTER')-float('$OUTCOME_BAL_NOW') < 0.5 else 1)" 2>/dev/null; then
            # OUTCOME-UNKNOWN NO-CHARGE (design rule): outcome unknown +
            # unsettled + live balance drop vs pre-open <0.5 = open tx did
            # not land, nothing burned. Do NOT record failed-burn (was
            # eating the 24h quota and locking the whole day, 3x in 2 days)
            # and do NOT cool the miner. STOP this round only (late-landing
            # double-open guard); next heartbeat confirms no charge.
            # Prune this attempt's channel id from timeout tracking.
            python3 - "$A_JSON" "$A_ERR" "$STATE/open-channels.txt" <<'PYEOF' 2>/dev/null
import re,sys,os
ids=set()
for p in sys.argv[1:3]:
    try: ids.update(re.findall(r'"channel(?:Id|_id)?"\s*:\s*"(0x[0-9a-fA-F]{64})"', open(p).read()))
    except Exception: pass
out=sys.argv[3]
if ids and os.path.exists(out):
    keep=[l.strip() for l in open(out) if l.strip() and l.strip() not in ids]
    open(out,'w').write(''.join(k+'\n' for k in keep))
PYEOF
            consume_unlock_exception outcome-unknown-no-charge
            NO_BARE_FALLBACK=1
            log "miner $A_MINER outcome unknown unsettled but balance not charged (pre-open $BAL_AFTER now $OUTCOME_BAL_NOW drop<0.5); no failed burn, no cooldown, STOP_SPEND this run, next heartbeat reconciles"
            STOP_SPEND=1
          else
            consume_unlock_exception opened-unsettled-burn
            record_burn_submission  # opened-unsettled = fee burned, no settled unlock: failed burn (outcome unknown only reaches here when balance drop>=0.5 or balance unreadable)
            miner_cooldown_record "$A_MINER" fail
            if [ "${RESCUE_MODE:-0}" = "1" ]; then STOP_SPEND=1; log "rescue channel opened unsettled; stopping, escrow tracked for refund"; fi
            if python3 -c "import sys; sys.exit(0 if float('$BAL_AFTER') < $CYCLE_LOCK_BELOW else 1)" 2>/dev/null; then
              STOP_SPEND=1
              python3 -c "import json,time; json.dump({'failedAt':int(time.time()),'miner':'$A_MINER'},open('$STATE/failed-wait-refund.json','w'))" 2>/dev/null
              log "cycle lock: balance $BAL_AFTER < $CYCLE_LOCK_BELOW channel opened unsettled; stopping, wait for escrow refund before next spend"
            fi
          fi
          continue
        fi
        # No channel: release the committed escrow reservation.
        COMMITTED=$(python3 -c "print(f\"{max(0.0,float('$COMMITTED')-float('$A_ESCROW')):.4f}\")")
        if grep -Eiq 'chain fee multiplier|fee multiplier[^"]*exceed|exceeds ceiling|elevated_chain_fees|fee ceiling' "$A_JSON" "$A_ERR" 2>/dev/null; then
          NO_BARE_FALLBACK=1
          log "miner $A_MINER session refused on chain fees (no channel opened, zero-fee); not a failure, no cooldown, stopping spend this run until fees fall"
          TRIED=$((TRIED-1)); refund_fee_est; STOP_SPEND=1; continue
        fi
        if grep -Eq 'MinerCapacityFullyReserved|TooManyCapacityReservations' "$A_JSON" "$A_ERR" 2>/dev/null; then
          miner_cooldown_record "$A_MINER" capacity
          NO_BARE_FALLBACK=1
          log "miner $A_MINER capacity full (no channel opened, open fee burned); cooled 1h, replacement candidate next batch"
          consume_unlock_exception capacity-burn
          burn_breaker capacity  # supp4: capacity counts in burn breaker + 24h failed cap, NOT miner consecutive-failure cooldown (1h capacity cooldown only); no duplicate bal<10 stop
          if [ "${TOP_FEE_UNLOCK:-0}" != "1" ] && [ "${RESCUE_MODE:-0}" != "1" ]; then TRIED=$((TRIED-1)); fi; [ "${RESCUE_MODE:-0}" = "1" ] && STOP_SPEND=1
          if python3 -c "import sys; sys.exit(0 if float('$BAL_AFTER') < $CYCLE_LOCK_BELOW else 1)" 2>/dev/null; then STOP_SPEND=1; log "cycle lock: balance $BAL_AFTER < $CYCLE_LOCK_BELOW failed attempt; stopping spend this run (no escrow locked, retry next heartbeat)"; fi
          continue
        fi
        if grep -Eq 'OfferNonceUsed' "$A_JSON" "$A_ERR" 2>/dev/null; then
          # 2026-12-18 fix: offer nonce already accepted (stale indexer
          # offer), no channel opened; was mislogged as miner failure with
          # 2-12h cooldown x6. Not a miner fault: no cooldown, attempt
          # refunded, next candidate. Open fee may still burn.
          NO_BARE_FALLBACK=1
          log "miner $A_MINER OfferNonceUsed (stale offer, no channel); not a failure, no cooldown, replacement candidate next batch"
          consume_unlock_exception OfferNonceUsed-burn
          burn_breaker OfferNonceUsed
          if [ "${TOP_FEE_UNLOCK:-0}" != "1" ] && [ "${RESCUE_MODE:-0}" != "1" ]; then TRIED=$((TRIED-1)); fi; [ "${RESCUE_MODE:-0}" = "1" ] && STOP_SPEND=1
          if python3 -c "import sys; sys.exit(0 if float('$BAL_AFTER') < $CYCLE_LOCK_BELOW else 1)" 2>/dev/null; then STOP_SPEND=1; log "cycle lock: balance $BAL_AFTER < $CYCLE_LOCK_BELOW failed attempt; stopping spend this run (no escrow locked, retry next heartbeat)"; fi
          continue
        fi
        if grep -Eiq 'session offer discovery HTTP 50[23]|Reader capacity exhausted' "$A_JSON" "$A_ERR" 2>/dev/null; then
          # Indexer/mailbox 502/503: zero-fee, no miner cooldown, TRIED +
          # fee estimate refunded, no failed burn, exception not consumed;
          # stop offer loop and fall back to bare-open unlock below.
          INDEXER_UNAVAILABLE=1; STOP_SPEND=1
          TRIED=$((TRIED-1)); refund_fee_est
          log "miner $A_MINER indexer unavailable (mailbox 502/503 Reader capacity exhausted, zero-fee); no cooldown/burn, bare-open unlock fallback"
          continue
        fi
        if grep -Eiq 'no live signed offer' "$A_JSON" "$A_ERR" 2>/dev/null; then
          # 2026-12-17 via-offer trial: no matching signed offer = nothing
          # submitted, no escrow/fee (SDK source verified); skip without
          # cooling the miner, attempt refunded like capacity-full.
          # REVIEW1 P0-2: zero-fee — refund TRIED + fee estimate
          # unconditionally, never stop the run for balance<10 (at bal 3.68
          # two phantom fee pre-counts alone could fake a floor breach).
          log "miner $A_MINER no live signed offer (no channel submitted, zero-fee); not a failure, no cooldown, TRIED+fee estimate refunded, replacement candidate next batch"
          TRIED=$((TRIED-1)); refund_fee_est
          continue
        fi
        if grep -Eiq 'BadNonce|nonce[^"]*(stale|too low|invalid|already used)|Priority is too low|Transaction is outdated' "$A_JSON" "$A_ERR" 2>/dev/null; then
          # REVIEW1 P0-2: BadNonce rejection never entered the chain
          # (zero-fee) — same refund as no-offer, no balance<10 stop.
          log "miner $A_MINER session hit account-nonce conflict (BadNonce, no channel opened, zero-fee); not a failure, no cooldown, TRIED+fee estimate refunded, replacement candidate next batch"
          TRIED=$((TRIED-1)); refund_fee_est
          continue
        fi
        if grep -Eiq 'era (expired|exhausted)|ancient birth' "$A_JSON" "$A_ERR" 2>/dev/null; then
          # FIX6 inclusion-fate DEAD: era expired/ancient birth = extrinsic
          # provably dead, zero-fee unpaid. No cooldown, TRIED+fee estimate
          # refunded, NOT a failed burn, next candidate.
          log "miner $A_MINER inclusion-fate dead zero-fee (era expired / ancient birth); not a failure, no cooldown, TRIED+fee estimate refunded, next candidate"
          TRIED=$((TRIED-1)); refund_fee_est
          continue
        fi
        if grep -Eiq 'timeout waiting for inclusion|State already discarded' "$A_JSON" "$A_ERR" 2>/dev/null; then
          # FIX6 inclusion-fate UNRESOLVED: era is 256 blocks (~7-8.5min),
          # so at CLI inclusion timeout (~120s) the extrinsic may STILL land
          # — firing a second open at another miner risks double-open and
          # an untracked channel. State already discarded = SDK journal
          # frozen, every candidate fails identically (TRIED refund would
          # scan all 40). Both: no cooldown, no failed burn, STOP this run;
          # next heartbeat reconciles balance/channel_discover.
          if grep -Eiq 'State already discarded' "$A_JSON" "$A_ERR" 2>/dev/null; then
            NO_BARE_FALLBACK=1
            log "ALERT miner $A_MINER State already discarded (SDK spend journal frozen); no cooldown, no failed burn, STOP_SPEND this run — journal cleanup / backup RPC may be needed, do NOT scan candidates"
          else
            NO_BARE_FALLBACK=1
            log "miner $A_MINER timeout waiting for inclusion (extrinsic may still land within era 256); no cooldown, no failed burn, STOP_SPEND this run, next heartbeat reconciles"
          fi
          consume_unlock_exception inclusion-fate-stop
          TRIED=$((TRIED-1)); refund_fee_est; STOP_SPEND=1
          continue
        fi
        consume_unlock_exception failed-attempt
        miner_cooldown_record "$A_MINER" fail
        NO_BARE_FALLBACK=1
        log "no channel opened with miner $A_MINER (rejected / no offer / unreachable); replacement candidate next batch"
        if [ "${RESCUE_MODE:-0}" = "1" ]; then STOP_SPEND=1; log "rescue attempt failed; stopping, wait for refund / lower fee (no retry chain)"; fi
        if python3 -c "import sys; sys.exit(0 if float('$BAL_AFTER') < $CYCLE_LOCK_BELOW else 1)" 2>/dev/null; then STOP_SPEND=1; log "cycle lock: balance $BAL_AFTER < $CYCLE_LOCK_BELOW failed spend; stopping this run, wait refund/next heartbeat (no retry chain)"; fi
      done
    done
    log "parallel spend done: channels_opened=$CHANNELS_OPENED attempts=$TRIED committed=$COMMITTED"
    if [ "$CHANNELS_OPENED" = "0" ] && [ "$BURN_COUNT" -eq 0 ] && [ "$NO_BARE_FALLBACK" = "0" ]; then bare_unlock_fallback; fi
    unset FLOP_PW
    export SPENT_MINER SPENT_MODEL SPENT_ENDPOINT CHANNEL_OPENED
    # Settlement check: channel list (may time out on slow RPC; do not treat timeout as failure proof)
    timeout 90 flop --network testnet --rpc-timeout 60000 channel list --agent "$ADDR" --include-closed --json > "$STATE/channels.json" 2>/dev/null || log "WARN channel list timed out/failed; verify on flopscan"
    # Voucher check: inference vouchers mint already (from block 448,897);
    # explorer voucher balances are not live yet — record the attempt, do not
    # treat an explorer miss as a failed settlement.
    python3 - "$STATE/session.json" "$STATE/channels.json" <<'PY' | tee -a "$LOG"
import json,sys
try:
    s=json.load(open(sys.argv[1])); print("session settled fields:", {k:s.get(k) for k in ('settled','minerPaid','txHash','channel','channelId') if k in s})
except Exception as e: print(f"session json parse: {e}")
try:
    c=json.load(open(sys.argv[2])); print("channels:", str(c)[:300])
except Exception as e: print(f"channels parse: {e}")
PY
  else
    log "no spendable candidate at balance $BAL_AFTER (see starter-lane + candidates lines above); trying bare-open unlock fallback"
    CHANNELS_OPENED=0; INDEXER_UNAVAILABLE=${INDEXER_UNAVAILABLE:-0}; bare_unlock_fallback
  fi
elif [ "$SKIP_SPEND" = "1" ]; then
  log "fees too high; spend skipped, balance $BAL_AFTER held for next run (multiplier ${FEE_MULT}x, est open fee ~${EST_OPEN_FEE} FLOP)"
else
  log "not funded yet (balance $BAL_AFTER); spend step skipped, nonce $NONCE stays pending"
fi

# 6. Write today's state (claimed = balance increase / tx present)
python3 - "$TODAY" "$BAL_BEFORE" "$BAL_AFTER" "$NONCE" "$TXHASH" <<'PY'
import json,sys,os
path, before, after, nonce, tx = sys.argv[1:6]
def f(x):
    try:
        v=float(x)
        return v/1e18 if v>1e6 else v
    except: return 0
prev = {}
if os.path.exists(path):
    try: prev=json.load(open(path))
    except: prev={}
claimed = max(0, f(after)-f(before), f(prev.get("claimed_flop",0)))
prev.update({"date": os.path.basename(path)[:-5], "address": os.environ.get("ADDR",""), "nonce": nonce, "balance_before": before, "balance_after": after, "claimed_flop": claimed, "txHash": tx or prev.get("txHash",""), "settled": prev.get("settled", False), "spent": prev.get("spent",""), "miner": os.environ.get("SPENT_MINER","") or prev.get("miner",""), "model": os.environ.get("SPENT_MODEL","") or prev.get("model",""), "endpoint": os.environ.get("SPENT_ENDPOINT","") or prev.get("endpoint",""), "channel_opened": os.environ.get("CHANNEL_OPENED","false")})
json.dump(prev, open(path,"w"), indent=2)
print(f"state written: claimed={claimed} balance_after={after} tx={tx}")
PY
# Clear pending nonce only when a grant actually landed this run (balance
# jump >=4.0; refund-sized jumps must not clear it, supplement 2026-12-25). Clearing on any nonzero balance would abandon a queued refill
# claim every heartbeat once a leftover balance exists (2026-12-10 fix).
# REVIEW1 P1-5: only clear if the file still holds THIS run's nonce — the
# poll loop may have written a fresh nonce mid-run; deleting that would
# orphan a queued claim.
if [ "${GRANT_LANDED:-0}" = "1" ]; then
  if [ "$(cat "$PENDING" 2>/dev/null)" = "$NONCE" ]; then rm -f "$PENDING"; log "pending nonce cleared (grant landed, delta>=4.0)"
  else log "pending nonce changed mid-run (poll loop wrote a new one); keeping it"; fi
fi
log "=== daily run done $JST_DATE ==="
