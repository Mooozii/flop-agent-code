# FLOP Agent Code

Execution scripts for a FLOP Network Testnet agent: claim faucet FLOP, spend it on settled inference, refund stuck channels, avoid balance deadlock at high fee multipliers.

**Guide:** Newcomers starting from zero should begin with the prompt repo https://github.com/Mooozii/flop-agent-prompt (hand it to your agent to cold-start the setup). Existing script owners updating an already-running setup: check this repo's latest commits and `flop.config.json` and diff against your local scripts — no need to re-read the full prompt.

## Files
- `daily_run.sh` — 5-minute heartbeat: balance/fee checks, unlock single-turn spend, cycle lock, burn breaker, miner selection
- `poll_claim.sh` + `claim_direct.mjs` + `sign_claim.mjs` — faucet claiming poll loop (same-nonce rotation)
- `multiturn_run.mjs` — Batch B multi-turn engine: 100x cooperative-only settle, escrow 1.0 no topUp, settle fee gate 1.5, 12-turn prefill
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

Updated 2026-12-28: Batch B code + dry-run (100x gate, dynamic pool, settle paymentInfo fee gate, 0-receipt handoff, maxDuration>=1800 timeout exclusion). Dry-run note: kiyo success >=0.80 gate emptied the live pool (near-miss coop rates 0.94-1.0, kiyo 0.31-0.64); gate kept, decision pending before enabling.

Updated 2026-12-28: 0-turn fixes (minerFetch unsigned-401 passthrough + signed resign with route-capped retries, bare openChannel with pinned enclaveKey and offers disabled, walletEvidence removed for tip conflict, opens>0 hard reject, journal channel capture to zero-receipt handoff, frozen-journal watch reconcile with raw-scan fallback, turn allowance guard, maxDuration>=1800 timeout exclusion with zero-receipt exemption, launch race lock + escrow-window rate prefilter).
