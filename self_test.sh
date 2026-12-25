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
def burn_limit(balance): return 1 if balance <= 5.0 else 2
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
    if settled_paid >= c['cycleLock']['minMinerPaidFlop'] and lock_age_h <= c['cycleLock']['timeoutHours']: return False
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
    ('bal100 @51x multi holds (gate)', multi_open(100, 51), False),
    ('bal100 @100x multi holds', multi_open(100, 100), False),
    # Top-fee unlock simulations (SAI 2026-12-23)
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
    # Rescue-mode simulations (SAI 2026-12-23)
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
    # Cycle-lock simulations (SAI 2026-12-23)
    ('cycle bal5 settled0.85 no refill holds', cycle_open(5, settled_paid=0.85), False),
    ('cycle bal5 settled refill lands opens', cycle_open(5, settled_paid=0.85, refill_landed=True), True),
    ('cycle bal15 settled no refill opens (normal)', cycle_open(15, settled_paid=0.85), True),
    ('cycle bal9 failed open channel waits refund', cycle_open(9, failed_open_channel=True), False),
    ('cycle bal5 settled0.44 rescue-size holds', cycle_open(5, settled_paid=0.44), False),
    ('cycle bal5 settled0.30 below unlock opens', cycle_open(5, settled_paid=0.30), True),
    ('cycle bal5 lock 49h stale expires opens', cycle_open(5, settled_paid=0.85, lock_age_h=49), True),
    ('cycle bal9.99 settled holds', cycle_open(9.99, settled_paid=0.85), False),
    ('cycle bal10 settled opens (boundary)', cycle_open(10, settled_paid=0.85), True),
    # Kiyo overlay score (SAI 2026-12-24): eff expected-Gn factor
    ('unresolved refund blocks new submission', (lambda fin,death,cn,rn: fin>death and cn==rn)(100,200,529,529), False),
    ('unresolved refund dead after deathBlock nonce same', (lambda fin,death,cn,rn: fin>death and cn==rn)(300,200,529,529), True),
    ('unresolved refund nonce advanced proceeds', (lambda cn,rn: cn>rn)(530,529), True),
    ('tip cap 0.10 below saturation', 0.10 < 0.15, True),
    ('supp4 refund fee+tip 1.49<2 deadlock refunds', refund_now(2.64, 2.0, 1.39, tip=0.10), True),
    ('supp4 refund fee+tip flips net-negative waits', refund_now(2.64, 1.45, 1.39, tip=0.10), False),
    ('supp4 cap recent5 3of5 passes', cap_ok(30, 5000, 20, 3), True),
    ('supp4 cap recent5 2of5 blocked despite old ratio', cap_ok(30, 5000, 20, 2), False),
    ('supp4 era256 > default64', c['supp4']['eraBlocks']==256, True),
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
]
bad = 0
for name, got, want in cases:
    ok = got == want; bad += not ok
    print(('PASS ' if ok else 'FAIL ') + name)
sys.exit(1 if bad else 0)
PY
