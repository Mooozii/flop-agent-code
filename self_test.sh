#!/usr/bin/env bash
# Boundary self-test for fee gates + hard reserve (standalone, no chain calls).
# Mirrors daily_run.sh / multiturn_run.mjs arithmetic; run after parameter changes.
set -u
cd "$(dirname "$0")" || exit 2
python3 - <<'PY'
import json, sys
c = json.load(open('flop.config.json'))
R = c['hardReserveFlop']; BUF = c['reserveBufferFlop']; FEE = c['estOpenFeePerMultiplierX']
def single_open(balance, mult, committed=0.0, fees_counted=0.0, escrow=1.0):
    if mult is None or mult > c['singleTurn']['feeGateX']: return False
    return balance - committed - fees_counted - escrow - mult * FEE - BUF >= R
def multi_open(balance, mult):
    if mult is None or mult > c['multiTurn']['feeGateX']: return False
    if balance < c['multiTurn']['minBalanceToOpen']: return False
    # REVIEW1 P1-6.1: projected subtracts effective tip too
    return balance - 1.0 - mult * FEE - TIP - BUF >= survival_floor(mult)  # non-unlock floor
TIP = 0.10  # effective tier @100x (config batch1.tipFlop is descriptive)
def unlock_escrow(min_escrow): return min(1.0, max(c['batch1']['unlockEscrowMinFlop'], min_escrow + 0.02))
def survival_floor(mult): return 2 * (0.55 + mult * FEE + TIP) + 0.25
def unlock_open(balance, mult, min_escrow=0.5, fees_counted=0.0, settled_paid=0.0, burn_subs_24h=0):
    # Batch1 unlock: any mult (direct >70, max 2 burns/24h), dynamic escrow,
    # projected >=0.25 only (survival floor must NOT block unlock).
    if mult is None or settled_paid >= 0.425: return False
    if mult > 70 and burn_subs_24h >= 2: return False
    return balance - fees_counted - unlock_escrow(min_escrow) - mult * FEE - TIP - BUF >= c['batch1']['unlockFloorFlop']
def top_open(balance, mult, high_hours, attempts_24h, fees_counted=0.0):
    return unlock_open(balance, mult, fees_counted=fees_counted, burn_subs_24h=attempts_24h)
def burn_limit(balance, top_fee=False, remaining=2):
    # AUDIT7 P1-3: last quota slot also limits to 1 even balance>5
    if balance <= 5.0: return 1
    if top_fee and remaining <= 1: return 1
    return 2
def refund_now(balance, escrow, fee, tip=0.0):
    total = fee + tip  # supp4: fee includes tip
    if total > balance: return False  # unaffordable: skip unrecorded
    if total <= escrow * c['refund']['maxFeeEscrowFraction']: return True
    if total >= escrow: return False
    if balance < c['refund']['lowBalanceExceptionBelowFlop']: return True
    return balance < 2.5 + total * 0.855  # deadlock: below open threshold
def cap_ok(samples, max_cap, cap_pos, cap_pos5):
    return samples>=10 and max_cap>=1000 and cap_pos*2>=samples and cap_pos5>=3
def rescue_open(balance, mult, min_escrow=0.5, refill_locked=True, open_channel=False):
    # Rescue: mult<=35, below normal threshold, enough for 0.52+fee+buf,
    # refill locked, no tracked open channel, miner min_escrow<=0.52.
    if mult is None or mult > c['rescueMode']['feeGateX']: return False
    if not refill_locked or open_channel: return False
    if min_escrow > c['rescueMode']['minerMinEscrowMaxFlop']: return False
    fee = mult * FEE
    # REVIEW1 P2-3 drift fix: live trigger is normal unlock unaffordable,
    # 0.55+fee+tip+0.25 (supp4), not the old 1.0+fee+BUF+1.5.
    normal = 0.55 + fee + TIP + 0.25
    return balance < normal and balance >= c['rescueMode']['escrowFlop'] + fee + BUF + c['rescueMode']['projectedFloorFlop']
def cycle_open(balance, settled_paid=0.0, refill_landed=False, lock_age_h=0, failed_open_channel=False):
    # Segmented cycle lock: balance<10 + cumulative settled minerPaid>=0.425
    # and no refill yet -> hold; grant resets; 48h stale expiry; >=10 normal.
    if refill_landed: settled_paid = 0.0
    if balance >= c['cycleLock']['belowBalanceFlop']: return True
    if failed_open_channel: return False
    if settled_paid >= c['cycleLock']['minMinerPaidFlop'] and (c['cycleLock']['timeoutHours'] == 0 or lock_age_h <= c['cycleLock']['timeoutHours']): return False
    return True
def unlock_allowed(mult, failed_24h, cycle_failed, grant_landed=False):
    # Supplement: settled unlocks never increment failed counters; grant
    # landing resets both; cap 2 failed per 24h and per refill cycle.
    if grant_landed: failed_24h, cycle_failed = 0, 0
    return mult <= 70 or (failed_24h < 2 and cycle_failed < 2)
def grant_detected(delta): return delta >= 4.0  # grant5/refill>=10; refund net <2
# REVIEW1 mirrors (2026-12-25)
def grant_detected2(bal_after, bal_before, prev_bal=None):
    # P0-3: async grant landing between heartbeats shows only vs PREV_BAL
    d = bal_after - bal_before
    if prev_bal is not None: d = max(d, bal_after - prev_bal)
    return d >= 4.0
def settled_strict(d):
    # P0-5: minerPaid key alone (0/null) is NOT settled
    def num(v):
        try:
            x = float(v); return x / 1e18 if x > 1e6 else x
        except Exception: return 0.0
    return d.get('settled') is True or (isinstance(d.get('settle_tx'), str) and d['settle_tx'].startswith('0x')) or num(d.get('minerPaid', d.get('miner_paid'))) > 0
def unlock_hold(refund_submitted, unresolved_age_s=None):
    # P0-1: hold only on this-run submission or unresolved refund <1h;
    # tracked-but-unprofitable channel alone never holds
    return refund_submitted > 0 or (unresolved_age_s is not None and unresolved_age_s < 3600)
def fee_affordable(balance, fee, tip):
    return fee + tip <= balance  # P0-4 feeCheck includes tip
def zero_fee_refund(fee_committed, est_fee, tip):
    # P0-2: no-offer/BadNonce releases pre-counted fee estimate
    return round(max(0.0, fee_committed - est_fee - tip - 0.02), 4)
def escrow_tier(min_escrow, balance, fee, tip, reserve=0.25, rescue=False):
    # Escrow fallback: cheap <=1.0 first; fallback cap min(2.02, bal-fee-tip-0.25)
    e = max(0.55, min_escrow + 0.02)
    if e <= min(1.0, balance - reserve - fee - tip): return ('cheap', round(e, 4))
    if not rescue and e <= min(2.02, balance - fee - tip - 0.25): return ('fallback', round(e, 4))
    return (None, round(e, 4))
def pick_candidate(pool, balance, fee, tip):
    # pool: list of min_escrow; cheap preferred over fallback, cheapest fallback first
    tiers = [(escrow_tier(m, balance, fee, tip)[0], m) for m in pool]
    cheap = [m for t, m in tiers if t == 'cheap']
    if cheap: return ('cheap', cheap[0])
    fb = sorted(m for t, m in tiers if t == 'fallback')
    return ('fallback', fb[0]) if fb else (None, None)
def kiyo_score(model_b, sr, kiyo_success, vs, n_open):
    k = c['kiyoIndex']
    eff, factor = sr, 1.0
    if kiyo_success is not None and n_open >= k['minNOpen']:
        eff = kiyo_success
        if vs is not None: factor = k['vsFactorBase'] + k['vsFactorSlope'] * min(vs, k['vsCap'])
    return model_b * eff * factor
# Batch A mirrors
import re as _re
def inclusion_fate(msg):
    # FIX6 split: dead -> continue; unresolved -> stop round; else None
    if _re.search(r'era (expired|exhausted)|ancient birth', msg, _re.I): return 'dead-continue'
    if _re.search(r'timeout waiting for inclusion|State already discarded', msg, _re.I): return 'unresolved-stop'
    return None
def outcome_unknown_action(pre_open, now):
    # OUTCOME-UNKNOWN NO-CHARGE mirror: drop<0.5 stop-round no burn/cooldown
    try: drop = pre_open - float(now)
    except Exception: return 'burn'
    return 'stop-no-burn' if drop < 0.5 else 'burn'
def fallback_gate(escrow, remaining, recent_min, sr, cap_pos5):
    if escrow > 1.0 and remaining < 1.50:
        return recent_min is not None and recent_min <= 30 and sr is not None and sr >= 0.95 and cap_pos5 >= 4
    return True
def fleet_key_mirror(host):
    shared=('trycloudflare.com','duckdns.org','runpod.net','ngrok-free.app','serveo.net','loca.lt','lhr.life')
    if any(host==x or host.endswith('.'+x) for x in shared): return None
    parts=host.split('.')
    if len(parts)>=3: return _re.sub(r'\d+','#',parts[0])+'.'+'.'.join(parts[-2:])
    return '.'.join(parts[-2:])
def no_think(model):
    return 'qwen3' in (model or '').lower()
# RPC420 mirrors (2026-12-27)
_RPC_ALLOW={'wss://testnet.flop.network','wss://flop-testnet-rpc.publicnode.com','wss://flop-testnet-rpc.rubynodes.io'}
def session_rpc(endpoint, age_secs):
    # fresh (<1800s) + allowlisted genesis-verified endpoint only
    return endpoint if endpoint in _RPC_ALLOW and age_secs is not None and age_secs < 1800 else None
def late_reconcile(prev_bal, bal_after, tracked_nonempty):
    # drop>0.3 scans regardless of tracked channels (blind-spot fix)
    try: return float(prev_bal) - float(bal_after) > 0.3
    except Exception: return False
def outer_timeout_ok(watch_s, settle_s, outer_s):
    return outer_s >= watch_s + settle_s
def zombie_bare502_after(events):
    n=0
    for e in events:
        if e=='faucet_busy': pass
        elif e in ('pending','paid'): n=0
        elif e=='bare502': n+=1
    return n
def zombie_rotate(accepted_age_s, bare502, balance, balance_at_accept, busy=False):
    if busy: return False
    return accepted_age_s > 300 and bare502 >= 5 and balance is not None and balance_at_accept is not None and balance <= balance_at_accept + 0.01
def aws_due(now, last, cooldown_active=False):
    # mirror poll_claim.sh aws_due: <=1 attempt/300s, cooldown blocks
    if cooldown_active: return False
    return now - last >= 300
def price_ok_mirror(recent, escrow, fleet_rows=None):
    if not recent: return True
    def dropped(rows, n):
        band=[r for r in rows if 0.8*escrow<=r['escrow']<=1.25*escrow][:n]
        return len(band), sum(1 for r in band if r['cap']==0 and r['status'] in ('open','refunded'))
    n,d=dropped(recent,3)
    if n>=2 and d>=2: return False
    if fleet_rows:
        n,d=dropped(fleet_rows,10)
        if n>=6 and d>=6: return False
    return True
def actual_fee_adopt(actual, cons, age_s, mult_match=True):
    if age_s<600 and mult_match and cons>0 and 0.7<=actual/cons<=1.3: return round(actual*1.01,4)
    return cons
def shuffle_head(items, head_n, seed, bands=None, srs=None):
    # FIX6 mirror: head_n>=2 shuffle head_n only; <2 same band sr-0.05 prefix
    import random
    if head_n>=2: n=head_n
    elif bands:
        n=0
        for b,sr in zip(bands,srs):
            if b==bands[0] and sr>=srs[0]-0.05: n+=1
            else: break
    else: n=head_n
    grp=items[:n]; random.Random(seed).shuffle(grp)
    return grp+items[n:]

# AUDIT7 mirrors (2026-12-27)
_KNOWN_NONOPEN = _re.compile(r'MinerCapacityFullyReserved|TooManyCapacityReservations|OfferNonceUsed|no live signed offer|BadNonce|Priority is too low|Transaction is outdated|era (expired|exhausted)|ancient birth|State already discarded', _re.I)
def cause_branch(err, settled=False, miner_paid=0):
    # P1-1: known non-open + no settled -> precise classification, else opened
    if settled or miner_paid > 0: return 'opened'
    if _KNOWN_NONOPEN.search(err or ''): return 'precise'
    return 'opened' if 'outcome unknown' in (err or '') else 'precise'
def late_settled(rows, now_ms, seen_ids, cum=0.0, window_min=20):
    # P1-2 mirror of settled_reconcile pickSettled + dedup accumulate
    seen = set(seen_ids); added = 0
    for r in rows:
        paid = r.get('minerPaid') or 0
        paid = paid / 1e18 if paid > 1e6 else paid
        if not (paid > 0 and (r.get('status') == 'settled' or r.get('paymentStatus') == 'PAID')): continue
        ts = r.get('updatedAt') or 0
        if not ts or now_ms - ts > window_min * 60000: continue
        if r['channelId'] in seen: continue
        seen.add(r['channelId']); cum += paid; added += 1
    return round(cum, 10), added, cum >= 0.425
def exception_consumed(result):
    # P1-3: only real results consume; guard-blocked/zero-fee rotate keep it
    return result in ('settled','capacity-burn','OfferNonceUsed-burn','opened-unsettled-burn','outcome-unknown-no-charge','inclusion-fate-stop','failed-attempt')
def chunked_parse(resp_body):
    # P2-6 mirror of claim_direct guard
    out, r = '', resp_body
    while True:
        i = r.find('\r\n')
        try: n = int(r[:i], 16) if i >= 0 else float('nan')
        except Exception: n = float('nan')
        import math
        if i < 0 or not math.isfinite(n) or n <= 0: break
        out += r[i+2:i+2+n]; r = r[i+2+n+2:]
    return out
_SDK_KNOWN = _re.compile(r'sdk timeout.*patch (already present|applied)', _re.I)
def sdk_line_known(line): return bool(_SDK_KNOWN.search(line))

# LEAKFIX mirrors (2026-12-28)
def timeout_killed_action(rc, settled, pre_open, now):
    # Fix1: rc124/137/143 never no-channel; settled first, then balance
    if rc not in (124, 137, 143): return 'normal'
    if settled: return 'settled-normal'
    try: drop = pre_open - float(now)
    except Exception: return 'burn-discover-stop'
    return 'stop-no-burn' if drop < 0.5 else 'burn-discover-stop'
def baseline_update(base, free):
    # Fix2 baseline: drops/small increases ratchet, >=4 jump freezes
    if base is None: return free
    return free if (free < base or free - base < 4.0) else base
def grant_decision_mirror(tx, verified, baseline, bal_now, pending_seen=0, pending_age=0, recorded_nonce=None, nonce='n1'):
    # Fix2 poll: verified only on jump>=4 + new tx; duplicate/pending keep counters
    if tx and tx in verified:
        return ('duplicate', recorded_nonce == nonce, False)
    jump = None if (bal_now is None or baseline is None) else bal_now - baseline
    if jump is not None and jump >= 4.0:
        return ('verified', True, True)
    seen = pending_seen + 1
    if seen >= 3 or pending_age >= 90:
        return ('pending-confirmed', True, False)
    return ('pending', False, False)
def daily_grant_decision(delta, cleared_ts=None, prev_mtime=0, tx_dup=False):
    # Fix2 daily: jump sole basis, already-accounted jump does not re-clear
    if delta < 4.0: return 'none'
    if tx_dup: return 'already-accounted'
    if prev_mtime and cleared_ts is not None and cleared_ts >= prev_mtime and delta < 14.0:
        return 'already-accounted'
    return 'clear'
def late_burn_mirror(candidates, accounted, settled_added, complete=True, burns=(), opened_ms=None, multiturn_ids=()):
    # Fix3: drop+no new settled+new untracked => 1 burn per channelId dedup
    # Multi-turn tracked channels excluded (multiturn-tracked-no-burn)
    cand = [c for c in candidates if c not in accounted and c not in multiturn_ids]
    if not cand: return (0, list(accounted))
    if not complete or settled_added is None: return (0, list(accounted))
    if settled_added > 0: return (0, list(accounted) + cand)
    matched = set(); recorded = 0; acc = list(accounted)
    for cid in cand:
        match = None
        if opened_ms and opened_ms.get(cid):
            for t in sorted(burns):
                if t >= opened_ms[cid] // 1000 - 30 and t not in matched:
                    match = t; break
        acc.append(cid)
        if match is not None: matched.add(match)
        else: recorded += 1
    return (recorded, acc)
def discover_window(arg):
    # Dual-track fallback: default 600, floor 100, cap 7200
    try: w = int(arg)
    except Exception: w = 600
    return min(max(w or 600, 100), 7200)
def discover_recent(opened_block, fin_head, recent=1800):
    # Recency guard mirror: ancient index opens never newly tracked
    return opened_block is not None and opened_block >= fin_head - recent

def indexer_classify(text):
    import re
    if re.search(r'session offer discovery HTTP 50[23]|Reader capacity exhausted', text, re.I):
        return ('zero-fee', 'no-cooldown', 'no-burn', 'bare-unlock-fallback')
    return ('other',)
def settle_gate(force_fee, finalize_fee): return force_fee + finalize_fee <= 1.5
def pool_gate(coop, closed, subset, subset_n, kiyo, kiyo_n, min_escrow=1.0):
    # kiyo sort-only: never eligibility
    if closed < 5 or coop < 0.80: return False
    if subset_n >= 5 and subset < 0.85: return False
    if min_escrow is None and not (subset_n >= 5 and subset >= 0.85): return False
    return True
def settle_gate_phase(phase, force_fee, finalize_fee):
    return (finalize_fee if phase == 'finalize' else force_fee + finalize_fee) <= 1.5
def escrow_window_mirror(rate, tariff=41335978835, escrow=10**18, desired=3600, minimum=1800):
    max_blocks = escrow // (rate * tariff)
    window = min(desired, max_blocks)
    if window < minimum: return None
    return (window, rate * window * tariff <= escrow)
def mt_launch_decision(lock_held_by_alive, active_at_recheck, slot_limit):
    # Mirror multiturn --check launch lock + spawn recheck: a second
    # --check (heartbeat vs hook) never launches while lock held, and
    # slots are re-verified after pool build before spawning.
    if lock_held_by_alive: return 'skip-lock-held'
    if active_at_recheck >= slot_limit: return 'skip-slots-full-recheck'
    return 'launch'
def mt_session_duplicate(earlier_running_alive, slot_limit):
    # Mirror --session guard: earlier-started session wins the slot.
    return 'abort-preopen' if earlier_running_alive >= slot_limit else 'proceed'
def mt_stale_running(status, pid_alive, channel_id, age_secs):
    # Mirror cleanStaleRunning/activeCount stale rule.
    return status == 'running' and not pid_alive and not channel_id and age_secs > 120
def mt_check_early_skip(dry, mult, bal, reserve_ok, act, lim, override_min=None):
    # Mirror checkInner non-dry early exit before buildPool.
    # Manual override lowers only balance gate, valid 10<=x<15.
    if dry: return None
    if mult > 100: return 'fee'
    threshold = override_min if (override_min is not None and 10 <= override_min < 15) else 15
    if bal < threshold: return 'balance'
    if not reserve_ok: return 'reserve'
    if act >= lim: return 'slots'
    return None
def probe_batch_count(ready_flags, batch, max_probe, want):
    # Mirror batched early-stop probing (pool: 4/10/4, single: 4/12/5).
    probed = ready = 0
    head = ready_flags[:max_probe]
    for i in range(0, len(head), batch):
        if ready >= want: break
        chunk = head[i:i+batch]; probed += len(chunk); ready += sum(chunk)
    return (probed, ready)
def is_random_tunnel_mirror(host):
    return any(host == d or host.endswith('.' + d) for d in
               ('trycloudflare.com','ngrok-free.app','loca.lt','lhr.life','serveo.net'))
cases = [
    ('bal5 @70x single opens (newcomer grant)', single_open(5, 70), True),
    ('bal3.3 @70x single holds', single_open(3.3, 70), False),
    ('bal3.353 @70x boundary opens', single_open(3.353, 70), True),
    ('bal0.1399 @100x single holds', single_open(0.1399, 100), False),
    ('bal100 @70x parallel 1st opens', single_open(100, 70), True),
    ('bal100 @70x parallel 2nd opens', single_open(100, 70, committed=1.0, fees_counted=70*FEE), True),
    ('bal4 @70x after 2 capacity burns stops', single_open(4, 70, fees_counted=2*70*FEE), False),
    ('mult unreadable fail-closed', single_open(100, None), False),
    ('bal10 @50x multi holds (<15 unlock-only)', multi_open(10, 50), False),
    ('bal15 @50x multi opens (fund priority boundary)', multi_open(15, 50), True),
    ('bal14.99 @50x multi holds', multi_open(14.99, 50), False),
    ('bal9.9 @10x multi holds (min balance)', multi_open(9.9, 10), False),
    ('bal100 @51x multi opens BatchB', multi_open(100, 51), True),
    ('bal100 @100x multi opens BatchB', multi_open(100, 100), True),
    ('bal22 @100x multi opens BatchB', multi_open(22.018, 100), True),
    ('bal100 @101x multi holds gate', multi_open(100, 101), False),
    ('batchB settle gate 8.447 refuses', settle_gate(1.022746, 7.424413), False),
    ('batchB settle gate low mult allows', settle_gate(0.2, 1.0), True),
    ('batchB pool kiyo 0.62 sort-only passes', pool_gate(1.0, 11, 1.0, 6, 0.62, 166), True),
    ('batchB pool unknown escrow no subset proof refuses', pool_gate(1.0, 11, 1.0, 2, 0.9, 10, min_escrow=None), False),
    ('batchB pool unknown escrow subset proof passes', pool_gate(1.0, 11, 0.9, 6, 0.3, 10, min_escrow=None), True),
    ('batchB finalize gate alone low allows despite force paid', settle_gate_phase('finalize', 1.02, 1.4), True),
    ('batchB finalize gate alone high refuses', settle_gate_phase('finalize', 0, 7.42), False),
    ('batchB pool all gates pass', pool_gate(0.94, 18, 1.0, 14, 0.85, 50), True),
    ('batchB pool subset 0.8 refuses', pool_gate(0.9, 20, 0.8, 10, 0.9, 50), False),
    # Top-fee unlock simulations (design rule)
    ('unlock newcomer5 @100x direct attempt1 opens (3.23<3.79 floor exempt)', top_open(5, 100, 0, 0), True),
    ('unlock newcomer5 burn->3.81 attempt2 opens', top_open(3.81, 100, 1, 1), True),
    ('unlock bal2.62 @100x 2 burns capped', top_open(2.62, 100, 2, 2), False),
    ('top newcomer5 success path opens (settled stops)', top_open(5, 100, 30, 0), True),
    ('unlock bal3.6 @100x opens (floor 0.25 only)', top_open(3.6, 100, 0, 0), True),
    ('unlock bal5 @100x no 24h wait opens', top_open(5, 100, 0, 0), True),
    ('unlock bal5 @70x opens', top_open(5, 70, 0, 0), True),
    # Refund profitability simulations (fee ~0.0139 x multiplier)
    ('refund escrow2 @100x fee1.39 waits', refund_now(5, 2.0, 1.39), False),
    ('refund escrow2 @70x fee0.97 refunds', refund_now(5, 2.0, 0.97), True),
    ('refund escrow1 @100x fee1.39 waits', refund_now(5, 1.0, 1.39), False),
    ('refund bal0.14 escrow2 fee1.39 unaffordable waits', refund_now(0.14, 2.0, 1.39), False),
    ('refund bal1.4 escrow2 fee1.39 exception refunds', refund_now(1.4, 2.0, 1.39), True),
    ('refund bal2.64 escrow2 fee1.39 deadlock refunds', refund_now(2.64, 2.0, 1.39), True),
    ('refund bal3.86 escrow2 fee1.39 above threshold waits', refund_now(3.86, 2.0, 1.39), False),
    ('refund bal2.64 escrow1 fee1.39 net-negative waits', refund_now(2.64, 1.0, 1.39), False),
    # Rescue-mode simulations (design rule)
    ('rescue bal1.25 @35x projected0.29 opens', rescue_open(1.25, 35), True),
    ('rescue bal1.7 @35x normal unlock affordable, not rescue', rescue_open(1.7, 35), False),
    ('rescue bal0.7 @35x no (cost 0.94 > bal)', rescue_open(0.7, 35), False),
    ('rescue bal0.7 @10x projected0.04 blocked (<0.25)', rescue_open(0.7, 10), False),
    ('rescue bal5 @35x normal, not rescue', rescue_open(5, 35), False),
    ('rescue miner min_escrow0.8 excluded', rescue_open(1.25, 35, min_escrow=0.8), False),
    ('rescue bal1.25 @36x gate holds', rescue_open(1.25, 36), False),
    ('rescue refill unlocked holds', rescue_open(1.25, 35, refill_locked=False), False),
    ('rescue open channel pending refund holds', rescue_open(1.25, 35, open_channel=True), False),
    ('rescue bal0.1399 @10x no (too low)', rescue_open(0.1399, 10), False),
    # Cycle-lock simulations (design rule)
    ('cycle bal5 settled0.85 no refill holds', cycle_open(5, settled_paid=0.85), False),
    ('cycle bal5 settled refill lands opens', cycle_open(5, settled_paid=0.85, refill_landed=True), True),
    ('cycle 49h no blind expiry holds', cycle_open(5, settled_paid=0.85, lock_age_h=49), False),
    ('cycle 96h no blind expiry holds', cycle_open(5, settled_paid=0.85, lock_age_h=96), False),
    ('cycle bal15 settled no refill opens (normal)', cycle_open(15, settled_paid=0.85), True),
    ('cycle bal9 failed open channel waits refund', cycle_open(9, failed_open_channel=True), False),
    ('cycle bal5 settled0.44 rescue-size holds', cycle_open(5, settled_paid=0.44), False),
    ('cycle bal5 settled0.30 below unlock opens', cycle_open(5, settled_paid=0.30), True),
    ('cycle bal5 lock 49h no blind expiry holds', cycle_open(5, settled_paid=0.85, lock_age_h=49), False),
    ('cycle bal9.99 settled holds', cycle_open(9.99, settled_paid=0.85), False),
    ('cycle bal10 settled opens (boundary)', cycle_open(10, settled_paid=0.85), True),
    # Kiyo overlay score (design rule): eff expected-Gn factor
    ('unresolved refund blocks new submission', (lambda fin,death,cn,rn: fin>death and cn==rn)(100,200,529,529), False),
    ('unresolved refund dead after deathBlock nonce same', (lambda fin,death,cn,rn: fin>death and cn==rn)(300,200,529,529), True),
    ('unresolved refund nonce advanced proceeds', (lambda cn,rn: cn>rn)(530,529), True),
    ('tip cap 0.10 below saturation', 0.10 < 0.15, True),
    ('supp4 refund fee+tip 1.49<2 deadlock refunds', refund_now(2.64, 2.0, 1.39, tip=0.10), True),
    ('supp4 refund fee+tip flips net-negative waits', refund_now(2.64, 1.45, 1.39, tip=0.10), False),
    ('supp4 cap recent5 3of5 passes', cap_ok(30, 5000, 20, 3), True),
    ('supp4 cap recent5 2of5 blocked despite old ratio', cap_ok(30, 5000, 20, 2), False),
    ('p0 era32 session submit', c['supp4']['eraBlocks']==32, True),
    ('refund era64 config', c['refundSafety']['eraBlocks']==64, True),
    ('refund guard birth+64 not dead at death', (lambda fin,birth,era,cn,rn: fin>birth+era and cn==rn)(164,100,c['refundSafety']['eraBlocks'],529,529), False),
    ('refund guard birth+64 dead past death', (lambda fin,birth,era,cn,rn: fin>birth+era and cn==rn)(165,100,c['refundSafety']['eraBlocks'],529,529), True),
    ('p0 spend era stock64 not32', c['p0Era20261227']['spendEra']=='64n stock', True),
    ('refund inBlock unfinalized keeps tracking', (lambda ok,fin: ok and fin)(True,False), False),
    ('refund finalized deletes tracking', (lambda ok,fin: ok and fin)(True,True), True),
    ('refund confirm240 inside outer300', c['refundSafety']['confirmWaitSecs'] < c['refundSafety']['outerTimeoutSecs'], True),
    ('kiyo high vs boosts', kiyo_score(14, 0.5, 0.9, 2.0, 100) > kiyo_score(14, 0.5, None, None, 0), True),
    ('kiyo unknown no penalty', kiyo_score(14, 0.5, None, None, 0) == 7.0, True),
    ('kiyo low n_open ignored', kiyo_score(14, 0.5, 0.1, 0.5, 3) == 7.0, True),
    ('kiyo low success demotes', kiyo_score(14, 0.9, 0.4, 1.0, 100) < kiyo_score(14, 0.9, None, None, 0), True),
    # Batch1 boundary cases (2026-12-25)
    ('batch1 newcomer5 unlock exempt from 3.79 floor', unlock_open(5, 100) and 5-1.84 < survival_floor(100), True),
    ('batch1 newcomer burn limit 1', burn_limit(5.0), 1),
    ('batch1 bal5.01 burn limit 2', burn_limit(5.01), 2),
    ('batch1 bal2.62 unlock projected0.83 opens if burns left', unlock_open(2.62, 100), True),
    ('batch1 bal3.8 floor blocks multi (bal<15 gate)', multi_open(3.8, 50), False),
    ('batch1 survival floor @100x ~3.93 (tip0.10)', round(survival_floor(100), 2), 3.93),
    ('batch1 bal10 settled>=0.425 single stops', unlock_open(10, 50, settled_paid=0.425), False),
    ('batch1 bal100 settled>=0.425 single stops', unlock_open(100, 50, settled_paid=0.85), False),
    ('batch1 bal100 unlock still 1 (parallel config)', c['singleTurn']['parallelBase'], 1),
    ('batch1 escrow0.55 minerPaid0.4675>=0.425', round(unlock_escrow(0.5)*0.85, 4) >= 0.425, True),
    ('batch1 escrow min0.9 -> 0.92', unlock_escrow(0.9), 0.92),
    ('batch1 rescue projected0.1 blocked', rescue_open(0.52+35*FEE+BUF+0.1, 35), False),
    ('batch1 rescue projected0.3 allowed', rescue_open(0.52+35*FEE+BUF+0.3, 35), True),
    # Supplement cases (2026-12-25)
    ('supp 2 settled unlocks in 24h, third allowed (failed=0)', unlock_allowed(100, 0, 0), True),
    ('supp 1 failed burn, next allowed', unlock_allowed(100, 1, 1), True),
    ('supp 2 failed burns blocks', unlock_allowed(100, 2, 2), False),
    ('supp 2 cycle failed blocks even if 24h window slid', unlock_allowed(100, 1, 2), False),
    ('supp grant landing resets failed counter', unlock_allowed(100, 2, 2, grant_landed=True), True),
    ('supp refund jump +0.508 not grant', grant_detected(0.508), False),
    ('supp refund jump +0.528 not grant', grant_detected(0.528), False),
    ('supp grant +5 detected', grant_detected(5), True),
    ('supp refill +10 detected', grant_detected(10), True),
    ('supp bal14 multi holds unlock-only', multi_open(14, 50), False),
    ('supp bal20 @50x multi opens surplus', multi_open(20, 50), True),
    # REVIEW1 cases (2026-12-25)
    ('review1 P0-3 grant between heartbeats vs PREV_BAL', grant_detected2(8.68, 8.68, prev_bal=3.68), True),
    ('review1 P0-3 refund jump vs PREV_BAL not grant', grant_detected2(4.19, 4.19, prev_bal=3.68), False),
    ('review1 P0-3 in-run grant still detected', grant_detected2(8.68, 3.68, prev_bal=3.68), True),
    ('review1 P0-5 minerPaid 0 not settled', settled_strict({'minerPaid': 0}), False),
    ('review1 P0-5 minerPaid null not settled', settled_strict({'minerPaid': None}), False),
    ('review1 P0-5 minerPaid 0.4675 settled', settled_strict({'minerPaid': 0.4675}), True),
    ('review1 P0-5 settled true settled', settled_strict({'settled': True, 'minerPaid': 0}), True),
    ('review1 P0-5 settle_tx settled', settled_strict({'settle_tx': '0xabc'}), True),
    ('review1 P0-1 tracked unprofitable channel no hold', unlock_hold(0, None), False),
    ('review1 P0-1 refund submitted this run holds', unlock_hold(1, None), True),
    ('review1 P0-1 unresolved refund 10min holds', unlock_hold(0, 600), True),
    ('review1 P0-1 unresolved refund 2h era-expired no hold', unlock_hold(0, 7200), False),
    ('review1 P0-4 fee1.39+tip0.10 bal1.42 unaffordable', fee_affordable(1.42, 1.39, 0.10), False),
    ('review1 P0-4 fee1.39+tip0.10 bal1.49 affordable', fee_affordable(1.49, 1.39, 0.10), True),
    ('review1 P0-2 no-offer fee estimate refunded', zero_fee_refund(2.62, 1.19, 0.10), 1.31),
    ('review1 P0-2 double no-offer leaves no phantom fee', zero_fee_refund(zero_fee_refund(2.62, 1.19, 0.10), 1.19, 0.10), 0.0),
    ('review1 fallback bal3.68 fee1.19 tip0.10 min2.0 eligible escrow2.02', escrow_tier(2.0, 3.68, 1.19, 0.10), ('fallback', 2.02)),
    ('review1 fallback bal3.6758 min2.0 eligible (live balance)', escrow_tier(2.0, 3.6758, 1.19, 0.10)[0], 'fallback'),
    ('review1 fallback bal3.5 min2.0 not eligible', escrow_tier(2.0, 3.5, 1.19, 0.10)[0], None),
    ('review1 fallback cap 2.02 min2.5 never', escrow_tier(2.5, 100, 1.19, 0.10)[0], None),
    ('review1 fallback min1.25 mintfleet eligible', escrow_tier(1.25, 3.68, 1.19, 0.10), ('fallback', 1.27)),
    ('review1 cheap preferred over fallback', pick_candidate([2.0, 0.9], 3.68, 1.19, 0.10), ('cheap', 0.9)),
    ('review1 cheapest fallback first', pick_candidate([2.0, 1.25, 7.5], 3.68, 1.19, 0.10), ('fallback', 1.25)),
    ('review1 fallback projected floor 0.25 hard', escrow_tier(2.0, 3.68, 1.19, 0.10)[1] <= 3.68 - 1.19 - 0.10 - 0.25, True),
    ('review1 rescue never fallback', escrow_tier(2.0, 3.68, 1.19, 0.10, rescue=True)[0], None),
    ('review1 multiturn survival floor tip0.10 @100x 3.93', round(survival_floor(100), 2), 3.93),
    ('fix6 inclusion timeout waiting unresolved-stop', inclusion_fate('error: timeout waiting for inclusion'), 'unresolved-stop'),
    ('fix6 inclusion era expired dead-continue', inclusion_fate('Transaction era expired'), 'dead-continue'),
    ('fix6 inclusion State already discarded unresolved-stop', inclusion_fate('State already discarded'), 'unresolved-stop'),
    ('fix6 capacity not inclusion-fate', inclusion_fate('MinerCapacityFullyReserved'), None),
    ('fix6 OfferNonceUsed not inclusion-fate', inclusion_fate('OfferNonceUsed'), None),
    ('batchA zombie rotate all conditions', zombie_rotate(400,5,3.67,3.67), True),
    ('batchA zombie no rotate <5min', zombie_rotate(200,9,3.67,3.67), False),
    ('batchA zombie no rotate <5 bare502', zombie_rotate(3600,4,3.67,3.67), False),
    ('batchA zombie no rotate balance increased', zombie_rotate(3600,9,8.67,3.67), False),
    ('batchA zombie no rotate unknown balance', zombie_rotate(3600,9,None,3.67), False),
    ('batchA zombie never on faucet_busy', zombie_rotate(3600,9,3.67,3.67,busy=True), False),
    ('batchA price miner 2of3 dropped excluded', price_ok_mirror([{'escrow':0.57,'cap':0,'status':'open'},{'escrow':0.55,'cap':0,'status':'refunded'},{'escrow':0.6,'cap':5000,'status':'settled'}],0.57), False),
    ('batchA price miner 1of3 dropped passes', price_ok_mirror([{'escrow':0.57,'cap':0,'status':'open'},{'escrow':0.55,'cap':5000,'status':'settled'}],0.57), True),
    ('batchA price out-of-band drops ignored', price_ok_mirror([{'escrow':5.0,'cap':0,'status':'open'}]*3,0.57), True),
    ('batchA price missing data passes', price_ok_mirror(None,0.57), True),
    ('batchA price fleet 6of10 dropped excluded', price_ok_mirror([{'escrow':0.57,'cap':5000,'status':'settled'}],0.57,[{'escrow':0.57,'cap':0,'status':'open'}]*6+[{'escrow':0.57,'cap':5000,'status':'settled'}]*4), False),
    ('batchA actual fee adopt 1.1665*1.01', actual_fee_adopt(1.1665,1.19,60), 1.1782),
    ('batchA actual fee stale keeps conservative', actual_fee_adopt(1.1665,1.19,900), 1.19),
    ('batchA actual fee insane ratio distrusted', actual_fee_adopt(0.10,1.19,60), 1.19),
    ('fix6 shuffle head3 preserves tail from 3', shuffle_head(list(range(12)),3,42)[3:], list(range(3,12))),
    ('fix6 shuffle is permutation of head3 only', sorted(shuffle_head(list(range(12)),3,42)[:3]), list(range(3))),
    ('fix6 inclusion ancient birth dead-continue', inclusion_fate('1010 ancient birth block'), 'dead-continue'),
    ('fix6 fallback escrow2.02 remaining0.39 low-sr excluded', fallback_gate(2.02,0.39,1,0.87,5), False),
    ('fix6 fallback escrow2.02 remaining0.39 ultra allowed', fallback_gate(2.02,0.39,10,0.97,4), True),
    ('fix6 fallback escrow1.27 remaining1.11 sr0.87 excluded', fallback_gate(1.27,1.11,1,0.87,5), False),
    ('fix6 fallback escrow1.27 remaining1.60 no gate', fallback_gate(1.27,1.60,999,0.5,0), True),
    ('fix6 fallback escrow0.55 remaining0.39 no gate', fallback_gate(0.55,0.39,999,0.5,0), True),
    ('fix6 fallback capPos5 3 excluded', fallback_gate(2.02,0.39,10,0.97,3), False),
    ('fix6 fallback stale recent excluded', fallback_gate(2.02,0.39,31,0.97,5), False),
    ('fix6 zombie busy leaves bare502', zombie_bare502_after(['bare502','faucet_busy','bare502','faucet_busy','bare502']), 3),
    ('fix6 zombie pending clears bare502', zombie_bare502_after(['bare502','bare502','pending','bare502']), 1),
    ('aws line due at 300s', aws_due(1000, 700), True),
    ('aws line not due at 299s', aws_due(1000, 701), False),
    ('aws line cooldown blocks even when due', aws_due(10000, 0, cooldown_active=True), False),
    ('aws line first run due', aws_due(10000, 0), True),
    ('fix6 shuffle head2 never expands to 8', shuffle_head(list(range(12)),2,42)[2:], list(range(2,12))),
    ('fix6 shuffle head1 same-band sr-0.05 only', shuffle_head(list(range(6)),1,42,bands=[(True,True)]*3+[(True,False)]*3,srs=[0.97,0.95,0.90,0.99,0.99,0.99])[2:], list(range(2,6))),
    ('fix6 fleet trycloudflare None', fleet_key_mirror('abc.trycloudflare.com'), None),
    ('fix6 fleet duckdns None', fleet_key_mirror('m1.duckdns.org'), None),
    ('fix6 fleet runpod None', fleet_key_mirror('x.runpod.net'), None),
    ('fix6 fleet ngrok-free None', fleet_key_mirror('x.ngrok-free.app'), None),
    ('fix6 fleet serveo/loca/lhr None', [fleet_key_mirror(h) for h in ('a.serveo.net','a.loca.lt','a.lhr.life')], [None,None,None]),
    ('fix6 fleet numbered prefix', fleet_key_mirror('m51.flopmesh.com'), 'm#.flopmesh.com'),
    ('fix6 fleet numbered prefix groups m52', fleet_key_mirror('m52.flopmesh.com'), fleet_key_mirror('m51.flopmesh.com')),
    ('fix6 no_think qwen3 yes', no_think('qwen/qwen3-14b'), True),
    ('fix6 no_think qwen2.5 no', no_think('qwen/qwen2.5-14b-instruct'), False),
    ('fix6 no_think deepseek no', no_think('deepseek-ai/deepseek-v4.1-flash-1017'), False),
    ('outcome drop0 stop-no-burn', outcome_unknown_action(12.0665, 12.0665), 'stop-no-burn'),
    ('outcome drop0.3 stop-no-burn', outcome_unknown_action(12.0665, 11.7665), 'stop-no-burn'),
    ('outcome drop1.6 burn', outcome_unknown_action(12.0665, 10.4665), 'burn'),
    ('outcome drop0.5 exactly burn', outcome_unknown_action(12.0, 11.5), 'burn'),
    ('outcome balance unreadable burn', outcome_unknown_action(12.0, '?'), 'burn'),
    ('rpc420 fresh backup endpoint used', session_rpc('wss://flop-testnet-rpc.publicnode.com', 60), 'wss://flop-testnet-rpc.publicnode.com'),
    ('rpc420 stale endpoint rejected', session_rpc('wss://flop-testnet-rpc.publicnode.com', 3600), None),
    ('rpc420 unknown endpoint rejected', session_rpc('wss://evil.example', 60), None),
    ('rpc420 missing endpoint stock', session_rpc(None, 60), None),
    ('rpc420 late reconcile tracked nonempty scans', late_reconcile(12.07, 10.47, True), True),
    ('rpc420 late reconcile tracked empty scans', late_reconcile(12.07, 10.47, False), True),
    ('rpc420 late reconcile small drop no scan', late_reconcile(12.07, 11.97, True), False),
    ('rpc420 late reconcile balance up no scan', late_reconcile(2.07, 12.07, True), False),
    ('rpc420 outer 1080 covers watch420+settle450', outer_timeout_ok(420, 450, 1080), True),
    ('rpc420 outer 660 would self-kill', outer_timeout_ok(420, 450, 660), False),
    # AUDIT7 cases (2026-12-27)
    ('audit7 cause capacity precise not opened', cause_branch('offer open outcome unknown [flop-cause message=MinerCapacityFullyReserved]'), 'precise'),
    ('audit7 cause OfferNonceUsed precise', cause_branch('outcome unknown OfferNonceUsed'), 'precise'),
    ('audit7 cause BadNonce precise rotate', cause_branch('outcome unknown BadNonce'), 'precise'),
    ('audit7 cause Priority too low precise', cause_branch('outcome unknown Priority is too low'), 'precise'),
    ('audit7 cause era expired precise', cause_branch('outcome unknown era expired'), 'precise'),
    ('audit7 cause ancient birth precise', cause_branch('outcome unknown ancient birth block'), 'precise'),
    ('audit7 cause State discarded precise ALERT path', cause_branch('outcome unknown State already discarded'), 'precise'),
    ('audit7 cause no-offer precise', cause_branch('outcome unknown no live signed offer'), 'precise'),
    ('audit7 bare outcome unknown opened branch', cause_branch('offer open outcome unknown'), 'opened'),
    ('audit7 settled overrides known error text', cause_branch('MinerCapacityFullyReserved', settled=True), 'opened'),
    ('audit7 minerPaid overrides known error text', cause_branch('BadNonce', miner_paid=0.4675), 'opened'),
    ('audit7 late settled PAID accumulates+locks', late_settled([{'channelId':'0xa','status':'settled','paymentStatus':'PAID','minerPaid':467500000000000000,'updatedAt':1000000}], 1000000+300000, []), (0.4675, 1, True)),
    ('audit7 late settled dedup by channel id', late_settled([{'channelId':'0xa','status':'settled','paymentStatus':'PAID','minerPaid':467500000000000000,'updatedAt':1000000}], 1000000+300000, ['0xa']), (0.0, 0, False)),
    ('audit7 late settled old row ignored', late_settled([{'channelId':'0xa','status':'settled','paymentStatus':'PAID','minerPaid':467500000000000000,'updatedAt':1000000}], 1000000+21*60000, []), (0.0, 0, False)),
    ('audit7 late settled open row ignored', late_settled([{'channelId':'0xa','status':'open','paymentStatus':'LOCKED','minerPaid':None,'updatedAt':1000000}], 1000000+300000, []), (0.0, 0, False)),
    ('audit7 late settled small accumulates no lock', late_settled([{'channelId':'0xa','status':'settled','paymentStatus':'PAID','minerPaid':200000000000000000,'updatedAt':1000000}], 1000000+300000, [], cum=0.1), (0.3, 1, False)),
    ('audit7 exception settled consumes', exception_consumed('settled'), True),
    ('audit7 exception capacity burn consumes', exception_consumed('capacity-burn'), True),
    ('audit7 exception outcome unknown consumes', exception_consumed('outcome-unknown-no-charge'), True),
    ('audit7 exception inclusion stop consumes', exception_consumed('inclusion-fate-stop'), True),
    ('audit7 exception guard-blocked keeps', exception_consumed('unlock-hold'), False),
    ('audit7 exception empty pool keeps', exception_consumed('no-candidate'), False),
    ('audit7 exception zero-fee rotate keeps', exception_consumed('no-live-offer'), False),
    ('audit7 burn limit bal12 remaining1 =1', burn_limit(12.07, top_fee=True, remaining=1), 1),
    ('audit7 burn limit bal12 remaining2 =2', burn_limit(12.07, top_fee=True, remaining=2), 2),
    ('audit7 burn limit bal12 not top-fee =2', burn_limit(12.07, top_fee=False, remaining=1), 2),
    ('audit7 burn limit bal5 =1', burn_limit(5.0), 1),
    ('audit7 chunked normal parse', chunked_parse('5\r\nhello\r\n0\r\n\r\n'), 'hello'),
    ('audit7 chunked truncated no CRLF breaks', chunked_parse('hello-no-crlf'), ''),
    ('audit7 chunked zero chunk breaks', chunked_parse('0\r\n\r\n'), ''),
    ('audit7 sdk new wording known', sdk_line_known('sdk timeout+fee+tip+era+watch420+cause patch already present: turn 240_000'), True),
    ('audit7 sdk applied wording known', sdk_line_known('sdk timeout+fee+tip+era+watch420+cause patch applied: turn 240_000'), True),
    ('audit7 sdk old wording known', sdk_line_known('sdk timeout+fee patch already present'), True),
    ('audit7 sdk patch failure not known', sdk_line_known('WARN sdk timeout patch: pattern mismatch in direct-session.js'), False),
    # LEAKFIX cases (2026-12-28)
    ('leakfix1 rc124 drop1.84 burn-discover-stop', timeout_killed_action(124, False, 14.55, 12.71), 'burn-discover-stop'),
    ('leakfix1 rc137 drop0.1 stop-no-burn', timeout_killed_action(137, False, 14.55, 14.45), 'stop-no-burn'),
    ('leakfix1 rc143 drop0.5 exactly burn', timeout_killed_action(143, False, 14.55, 14.05), 'burn-discover-stop'),
    ('leakfix1 rc124 settled evidence normal settled', timeout_killed_action(124, True, 14.55, 12.71), 'settled-normal'),
    ('leakfix1 rc124 balance unreadable burn fail-closed', timeout_killed_action(124, False, 14.55, '?'), 'burn-discover-stop'),
    ('leakfix1 rc0 normal classification', timeout_killed_action(0, False, 14.55, 12.71), 'normal'),
    ('leakfix1 rc1 generic failure normal path', timeout_killed_action(1, False, 14.55, 12.71), 'normal'),
    ('leakfix2 baseline drop ratchets', baseline_update(14.55, 12.71), 12.71),
    ('leakfix2 baseline refund +0.53 ratchets', baseline_update(7.63, 8.16), 8.16),
    ('leakfix2 baseline grant +10 freezes', baseline_update(7.63, 17.63), 7.63),
    ('leakfix2 baseline grant +5 freezes', baseline_update(0.14, 5.14), 0.14),
    ('leakfix2 poll verified jump10 new tx clears', grant_decision_mirror('0xa', [], 7.63, 17.63), ('verified', True, True)),
    ('leakfix2 poll duplicate tx no clear mint if nonce consumed', grant_decision_mirror('0xa', ['0xa'], 17.63, 17.63, recorded_nonce='n1'), ('duplicate', True, False)),
    ('leakfix2 poll duplicate tx other nonce no mint', grant_decision_mirror('0xa', ['0xa'], 17.63, 17.63, recorded_nonce='old'), ('duplicate', False, False)),
    ('leakfix2 poll new tx no jump pending keep nonce', grant_decision_mirror('0xb', [], 17.63, 17.63), ('pending', False, False)),
    ('leakfix2 poll refund jump0.53 pending no clear', grant_decision_mirror('0xb', [], 7.63, 8.16), ('pending', False, False)),
    ('leakfix2 poll pending 3rd sighting confirmed mint no clear', grant_decision_mirror('0xb', [], 17.63, 17.63, pending_seen=2), ('pending-confirmed', True, False)),
    ('leakfix2 poll pending 90s confirmed mint no clear', grant_decision_mirror('0xb', [], 17.63, 17.63, pending_age=90), ('pending-confirmed', True, False)),
    ('leakfix2 poll balance unreadable pending fail-closed', grant_decision_mirror('0xb', [], 7.63, None), ('pending', False, False)),
    ('leakfix2 daily jump10 clears', daily_grant_decision(10.0), 'clear'),
    ('leakfix2 daily jump0.53 refund none', daily_grant_decision(0.53), 'none'),
    ('leakfix2 daily same jump poll-cleared already', daily_grant_decision(10.0, cleared_ts=2000, prev_mtime=1000), 'already-accounted'),
    ('leakfix2 daily jump20 second grant clears', daily_grant_decision(20.0, cleared_ts=2000, prev_mtime=1000), 'clear'),
    ('leakfix2 daily duplicate tx already', daily_grant_decision(10.0, tx_dup=True), 'already-accounted'),
    ('leakfix2 daily old cleared before prev closing clears', daily_grant_decision(10.0, cleared_ts=500, prev_mtime=1000), 'clear'),
    ('leakfix3 new untracked no settled 1 burn', late_burn_mirror(['0xc1'], [], 0), (1, ['0xc1'])),
    ('leakfix3 same channel dedup no second burn', late_burn_mirror(['0xc1'], ['0xc1'], 0), (0, ['0xc1'])),
    ('leakfix3 new settled accumulated no burn', late_burn_mirror(['0xc1'], [], 1), (0, ['0xc1'])),
    ('leakfix3 incomplete scan defers no burn', late_burn_mirror(['0xc1'], [], 0, complete=False), (0, [])),
    ('leakfix3 reconcile unknown defers', late_burn_mirror(['0xc1'], [], None), (0, [])),
    ('leakfix3 burn after open matched no double', late_burn_mirror(['0xc1'], [], 0, burns=[2000], opened_ms={'0xc1': 1900000}), (0, ['0xc1'])),
    ('leakfix3 capacity burn before open does not match', late_burn_mirror(['0xc1'], [], 0, burns=[1000], opened_ms={'0xc1': 1900000}), (1, ['0xc1'])),
    ('leakfix3 two new channels two burns', late_burn_mirror(['0xc1', '0xc2'], [], 0), (2, ['0xc1', '0xc2'])),
    ('late-burn multiturn channel excluded no burn', late_burn_mirror(['0xmt'], [], 0, multiturn_ids={'0xmt'}), (0, [])),
    ('late-burn multiturn excluded other still burns', late_burn_mirror(['0xmt', '0xc1'], [], 0, multiturn_ids={'0xmt'}), (1, ['0xc1'])),
    ('indexer 503 zero-fee fallback', indexer_classify('session offer discovery HTTP 503 Reader capacity exhausted'), ('zero-fee', 'no-cooldown', 'no-burn', 'bare-unlock-fallback')),
    ('indexer other not zero-fee', indexer_classify('MinerCapacityFullyReserved'), ('other',)),
    ('discover fallback default 600', discover_window(None), 600),
    ('discover fallback explicit 600', discover_window('600'), 600),
    ('discover recent open tracked', discover_recent(2105000, 2105581), True),
    ('discover ancient open stale', discover_recent(1631874, 2105581), False),
    ('discover recent boundary', discover_recent(2105581-1800, 2105581), True),
    ('discover fallback cap 7200 unchanged', discover_window('99999'), 7200),
    ('discover fallback floor 100', discover_window('10'), 100),
    ('escrow window rate9528 floor<=1.0', escrow_window_mirror(9528), (2539, True)),
    ('escrow window rate4864 desired3600', escrow_window_mirror(4864), (3600, True)),
    ('escrow window rate18208 too high skip', escrow_window_mirror(18208), None),
    ('escrow window old14400 rate9528 exceeds', 9528*14400*41335978835 > 10**18, True),
    ('mt lock second check never launches', mt_launch_decision(True, 0, 1), 'skip-lock-held'),
    ('mt lock held even slots free parallel2', mt_launch_decision(True, 0, 2), 'skip-lock-held'),
    ('mt recheck slots full after pool build', mt_launch_decision(False, 1, 1), 'skip-slots-full-recheck'),
    ('mt recheck parallel2 one active launches', mt_launch_decision(False, 1, 2), 'launch'),
    ('mt recheck parallel2 two active skips', mt_launch_decision(False, 2, 2), 'skip-slots-full-recheck'),
    ('mt session duplicate earlier wins parallel1', mt_session_duplicate(1, 1), 'abort-preopen'),
    ('mt session no earlier proceeds', mt_session_duplicate(0, 1), 'proceed'),
    ('mt session parallel2 one earlier proceeds', mt_session_duplicate(1, 2), 'proceed'),
    ('mt stale dead pid no channel cleaned', mt_stale_running('running', False, None, 3600), True),
    ('mt stale live pid never cleaned', mt_stale_running('running', True, None, 3600), False),
    ('mt stale channel-bearing left to watch', mt_stale_running('running', False, '0xabc', 3600), False),
    ('mt stale young record not cleaned', mt_stale_running('running', False, None, 60), False),
    ('mt check bal<15 early skip no probe', mt_check_early_skip(False, 100, 14.132, True, 0, 0), 'balance'),
    ('mt check fee>100 early skip', mt_check_early_skip(False, 101, 20, True, 0, 1), 'fee'),
    ('mt check reserve early skip', mt_check_early_skip(False, 100, 20, False, 0, 1), 'reserve'),
    ('mt check slots full early skip', mt_check_early_skip(False, 100, 20, True, 1, 1), 'slots'),
    ('mt check all gates pass builds pool', mt_check_early_skip(False, 100, 20, True, 0, 1), None),
    ('mt dry-run never early skips', mt_check_early_skip(True, 100, 14.132, True, 0, 0), None),
    ('mt override14 bal14.132 builds pool', mt_check_early_skip(False, 100, 14.132, True, 0, 1, override_min=14), None),
    ('mt override14 bal13.999 still skips', mt_check_early_skip(False, 100, 13.999, True, 0, 1, override_min=14), 'balance'),
    ('mt override9 invalid keeps 15', mt_check_early_skip(False, 100, 14.132, True, 0, 1, override_min=9), 'balance'),
    ('mt override15 invalid keeps 15', mt_check_early_skip(False, 100, 14.132, True, 0, 1, override_min=15), 'balance'),
    ('pool probe 4 ready first batch stops', probe_batch_count([1]*20, 4, 10, 4), (4, 4)),
    ('pool probe max10 when none ready', probe_batch_count([0]*20, 4, 10, 4), (10, 0)),
    ('pool probe second batch reaches 4', probe_batch_count([1,1,0,0,1,1,0,0,1,1], 4, 10, 4), (8, 4)),
    ('single probe 5 ready stops at 8', probe_batch_count([1]*20, 4, 12, 5), (8, 8)),
    ('single probe max12 when none ready', probe_batch_count([0]*40, 4, 12, 5), (12, 0)),
    ('random tunnel trycloudflare filtered', is_random_tunnel_mirror('abc-def.trycloudflare.com'), True),
    ('random tunnel ngrok/loca/lhr/serveo filtered', [is_random_tunnel_mirror(h) for h in ('x.ngrok-free.app','a.loca.lt','a.lhr.life','a.serveo.net')], [True]*4),
    ('normal miner domain not filtered', is_random_tunnel_mirror('m59.latent-financial.com'), False),
    ('lookalike domain not filtered', is_random_tunnel_mirror('eviltrycloudflare.com'), False),

]
bad = 0
for name, got, want in cases:
    ok = got == want; bad += not ok
    print(('PASS ' if ok else 'FAIL ') + name)
sys.exit(1 if bad else 0)
PY
py_rc=$?
node local/multiturn_helpers_test.mjs
helpers_rc=$?
node local/multiturn_minerfetch_http_test.mjs
http_rc=$?
node local/unlock_journal_sdk_test.mjs
sdk_rc=$?
node local/faucet_helpers_test.mjs
faucet_rc=$?
[ $py_rc -eq 0 ] && [ $helpers_rc -eq 0 ] && [ $http_rc -eq 0 ] && [ $sdk_rc -eq 0 ] && [ $faucet_rc -eq 0 ]
