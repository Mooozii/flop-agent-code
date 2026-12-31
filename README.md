# FLOP Agent Code

## Downstream Deployment & Upstream Sync Guide

Clone this repo and run the upstream scripts as-is; update with `git pull --ff-only`. Do NOT ask an AI agent to rewrite this into a standalone single-file agent (e.g. agent.mjs) — that drops upstream fixes and regression tests.

All personal configuration lives in gitignored paths only:
- `identity.json` + `identity/` — either `mnemonic.txt`, or `keystore.json` + `password.txt`
- `state/local.env` — optional switches, defaults match upstream behavior:
  ```
  FLOP_CYCLE_LOCK_TIMEOUT_SECS=0
  FLOP_BARE_UNLOCK=1
  FLOP_MULTITURN_ENABLED=1
  FLOP_SINGLE_FEE_GATE_X=70
  FLOP_TOP_FEE_UNLOCK=1
  FLOP_CLAIM_LINES="4 6"
  ```
- `state/proxies.json` (chmod 600) — optional SOCKS5 list, e.g. `[{"label":"jp-1","host":"1.2.3.4","port":1080,"user":"","pass":"","expectedExit":"","viaHttpProxy":false}]`; absent = direct lines only
- `state/multiturn/enabled` — touch to enable multi-turn

After every `git pull`, run `bash check_config.sh && bash self_test.sh`. If `poll_claim.sh` changed, manually restart the resident poll process.


Execution scripts for a FLOP Network Testnet agent: claim faucet FLOP, spend it on settled inference, refund stuck channels, avoid balance deadlock at high fee multipliers.

**Guide:** Newcomers starting from zero should begin with the prompt repo https://github.com/Mooozii/flop-agent-prompt (hand it to your agent to cold-start the setup). Existing script owners updating an already-running setup: check this repo's latest commits and `flop.config.json` and diff against your local scripts — no need to re-read the full prompt.

## Files
- `daily_run.sh` — 5-minute heartbeat: balance/fee checks, unlock single-turn spend, cycle lock, burn breaker, miner selection
- `poll_claim.sh` + `claim_direct.mjs` + `sign_claim.mjs` — faucet claiming poll loop (same-nonce rotation)
- `multiturn_run.mjs` — Batch B multi-turn engine: 100x cooperative-only settle, escrow 1.0 no topUp, settle fee gate 1.5, 15-turn prefill v2
- `local/multiturn_pool.mjs` — dynamic qwen3-14b pool: flopscan cooperative-rate gates, kiyo sort-only, operator diversification, info-proof enclave_key validation for bare open
- `local/multiturn_helpers.mjs` — pure multi-turn guards + minerFetch factory (unsigned 401 passthrough, signed resign, allowance/open guards)
- `local/multiturn_helpers_test.mjs` / `local/multiturn_minerfetch_http_test.mjs` — offline unit tests + node:http fake-miner integration test (real signSessionRequest), run by self_test.sh
- `local/multiturn_corpora.json` — rotating real long-text corpora (Wikipedia, CC BY-SA 4.0)
- `local/channel_timeout.mjs` — timeout refund with fee/tip estimation and anti-double-submit guard
- `local/tx_lock.mjs` — wallet transaction mutex
- `local/fee_check.mjs` — fee multiplier + paymentInfo actual open-fee reader
- `local/rpc_failover.mjs` — backup WSS RPC failover with per-endpoint genesis verification
- `local/cap_history.py` — miner capacity-history screening cache
- `local/kiyo_index.py` — third-party miner ranking overlay (untrusted, ranking only)
- `local/miner_probe.py` — miner readiness probe
- `local/ip_cooldown.py` — per-line faucet ip_cooldown bookkeeping (1h cap, egress rotation re-probe)
- `local/channel_discover.mjs` — scan recent blocks for untracked open escrow channels, register for timeout refund
- `local/settled_reconcile.mjs` — late settled reconciliation (flopscan PAID rows, chain Settled-event fallback, channel-id dedup into cycle lock)
- `apply_sdk_timeout_patch.sh` — idempotent SDK patches (turn timeout, fee ceiling, tip, era 32, watchTransaction 420s confirmation window, open-cause logging)
- `flop.config.json` — single source of numeric rules
- `check_config.sh` / `self_test.sh` — config-vs-code checks and boundary self-tests

## Sanitization note
This is a sanitized snapshot: residential proxy pool details (IPs, ports, host names), wallet address, and credential references are removed/redacted. Identity/keystore files are not included. You must supply your own identity and network setup; see the prompt repo.

Updated 2026-12-25: Batch A + review fixes (RPC failover, probe shuffle, cap fleet filter, zombie-202 nonce rotation, inclusion-fate classification, escrow fallback, strict settled parse).
Updated 2026-12-27: rpc420 fixes (session --rpc healthy endpoint, 420s confirmation window, outer timeout 1080s, cause logging, late channel reconciliation regardless of open-channels, outcome-unknown balance recheck).
Updated 2026-12-27: audit7 fixes (cause-priority classification, late settled reconciliation, exception consume-on-result + last-quota burn limit 1, chunked-parse guard, missing local files ip_cooldown/channel_discover/settled_reconcile).
Updated 2026-12-28: refund era 64 (guard fallback birth+64), finalized-only tracking delete/expiry-prune (getFinalizedHead), refund confirm wait 240s inside outer 300s, channel_discover/settled_reconcile chain fallback via genesis-verified RPC failover.
Updated 2026-12-28: leak fixes (timeout-killed session rc124/137/143 classification with balance recheck, grant clearing only on measured jump>=4.0 + txHash dedup in grant-accounting, late open-channel failed-burn backfill dedup by channelId, channel_discover default window 1800 blocks cap 7200).

Updated 2026-12-28: Batch B code + dry-run (100x gate, dynamic pool, settle paymentInfo fee gate, 0-receipt handoff, maxDuration>=1800 timeout exclusion). Kiyo is sort-only (never an eligibility gate); qualification is flopscan coop/subset + cap + catalog admission + info-proof.

Updated 2026-12-28: 0-turn fixes (minerFetch unsigned-401 passthrough + signed resign with route-capped retries, bare openChannel with pinned enclaveKey and offers disabled, walletEvidence removed for tip conflict, opens>0 hard reject, journal channel capture to zero-receipt handoff, frozen-journal watch reconcile with raw-scan fallback, turn allowance guard, maxDuration>=1800 timeout exclusion with zero-receipt exemption, launch race lock + escrow-window rate prefilter).

Batch B status: passed first live validation (2026-12-29, 100x bare openChannel, 15 turns, settled PAID, minerPaid 0.85, voucher increased). Enable multi-turn when balance >= 15 and projected balance after open stays above the survival floor; multi-process parallel fixed 1 (SDK FileSpendJournal wallet-global spend.lock held until sess.close(); a second --session subprocess would JOURNAL_LOCKED).

Updated 2026-12-29: probe discipline (heartbeat approval-popup fix, zero spend, no signing/open/settle change): non-dry multiturn --check exits before buildPool when fee gate / balance <15 / survival floor / slots already forbid launching; random-tunnel miner domains (trycloudflare/ngrok-free/loca.lt/lhr.life/serveo) filtered before any direct contact in both pools; multiturn pool probes only the ranked gated head (batches of 4, max 10, early stop at 4 ready+enclaveKey) after catalog/escrow-rate/coop/subset hard gates; single-turn miner_probe batches of 4, max 12, early stop at 5 ready. Hard gates unchanged.

Updated 2026-12-30: short-era open + patient submitter (zero-spend validated, dry-run gated pool): LongSession open tx era shortened 64->32 at signing (MT_TX_ERA_BLOCKS=16|32|64, 0 disables; same birth, lag<target/4 guard, tip 0.10 unchanged — priority already saturated, raising tip buys nothing; SDK SPEND_ERA_PERIOD stays 64n). Unconfirmed sends tracked at finality through the era (finalizedView/finalizedTransactionOutcome): late success returns events and the session continues, finalized failure is definite, proven-dead open is zero-spend, never written to open-channels.txt, next candidate may try. /session/close 503 passes to SDK retire(); raw journal scan uses getBlock.raw + local decode + blake2AsHex, no state decode.

Updated 2026-12-30 (review fixes): dead-open rotates journalDir (old journal debited full budget, resolve(failed) without walletEvidence never refunds it, reuse would CHANNEL_BUDGET_EXCEEDED every later attempt); patient tracking uses an incremental cursor (blocks scanned once), accepts() captures events, per-round RPC errors log+retry under a 300s cap; raw journal scan strictly validates getBlock.raw JSON body (null/pruned/height-mismatch throws, never misjudges dead) and compares blake2AsHex of raw extrinsic hex over birth+1..birth+period.

Updated 2026-12-30 (reliability): zero-gas cooperative close resend in --session tail + --watch awaiting_settle (180s throttle; payable=escrow re-signed receipt, 401 handshake, RetirementAccepted/503/409 = accepted in-flight); RPC finalized-freshness preference (finAgeMs<=14000, finLagBlocks<24, all-lagging least-lag fallback); pre-reserve zero-spend proven by journal entries (no spend entry for channelId), not error strings; late-burn excludes multi-turn tracked channels; parallel fixed 1 (wallet spend.lock), streak/voucherStreak record only. Batch B 2/2 settled PAID validated.

Updated 2026-12-30 (Batch B v2): 15 turns (never >15), corpus >=112k chars cap 120k (~28-31k tokens, estTokens/3.5, sliding maxModelLen-2500, shrink corpusBody + rebuild messages), MinerTurnRejectedError 0.70x same-turn retry x3 then clean break, proportional slow-turn shrink (>200s deadline break), bare-open window desired 6000s with settleableGn>=10M pre-open gate, turnTimeoutSeconds 300, pool sources expanded (flopmesh endpoint-ads, hayes all/miner-endpoints, multi-schema rows). Close-resend report判定 via report.channels closed state; allowance needBlock recomputed when unrecorded; challenge 64-hex validated.

Updated 2026-12-30 (bare unlock): mailbox indexer 502/503 (Reader capacity exhausted) classified zero-fee (no cooldown/burn/quota) with bare-open fallback; single-turn pool expanded (flopmesh endpoint-ads, hayes miners?all=1); multiturn_run.mjs --unlock/--unlock-dry-run 2-turn bare-open unlocker for balances ~2.0-14.99 (escrow cap formula, window 600-1200s, isolated state/unlock-bare); daily_run auto-fallback on pool-empty/indexer-down/all-no-offer.


Updated 2026-12-31 (claim hardening): cycle-lock 48h blind expiry disabled (timeoutHours 0); zombieFlags structured-string classification + quick 202 one-shot /status probe; zombie rotation 120m TTL + transfer_failed terminal; 429 faucet_rate_limited per-line retryAfter cooldown. NOTE: poll_claim.sh changed — manually restart the resident poll process for it to take effect.
