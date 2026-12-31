#!/usr/bin/env bash
# FLOP Testnet 高频领币轮询（VM 版）
# ============================================================
# 用途：在 VM 上每 10-15 秒用官方 CLI 轮询一次官方水龙头，直到领到第一笔 1 FLOP。
# 和那篇帖子的浏览器工具同一个思路（高频轮询），但只用官方 CLI + 官方水龙头，
# 不用第三方代码；用现有的钱包和同一个 pending nonce，不新建身份。
#
# 和每 5 分钟的心跳（daily_run.sh）配合：
#   - 本脚本只负责「领」：高频 CLI 尝试，领到就停。
#   - 心跳负责「花」：下一轮看到余额 > 0，会按费用门控去 settled 推理；
#     心跳还负责 IPv6 / 直连 POST / 版本检查这些本脚本不做的事。
#   - 两边用同一个 nonce，不冲突（同一个 claim 的重试）。
#
# 运行：  bash ~/workspace/flop-testnet/poll_claim.sh &
# 停止：  kill $(cat ~/workspace/flop-testnet/state/poll-loop.pid)
# 日志：  ~/workspace/flop-testnet/state/poll-loop.log
# ============================================================
set -u
BASE="${FLOP_BASE:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
STATE="$BASE/state"
LOG="$STATE/poll-loop.log"
PIDFILE="$STATE/poll-loop.pid"
ADDR=$(python3 -c "import json;print(json.load(open('$BASE/identity.json'))['address'])" 2>/dev/null)
[ -n "$ADDR" ] || { echo "poll_claim: cannot read address from $BASE/identity.json; exiting" >&2; exit 1; }
export PATH="$BASE/local/node_modules/.bin:$PATH"

mkdir -p "$STATE"
[ -f "$STATE/local.env" ] && { set -a; source "$STATE/local.env"; set +a; }
# Proxy source: proxies.json > legacy credential pool > direct only.
PROXY_COUNT=$(python3 -c "import json;print(len([r for r in json.load(open('$STATE/proxies.json')) if r.get('host') and r.get('port')]))" 2>/dev/null || echo 0)
if [ "${PROXY_COUNT:-0}" -gt 0 ] 2>/dev/null; then RESIDENTIAL_ENABLED=1; PROXY_MODE=json
elif [ -f "$HOME/workspace/oracle-arm/proxy-credentials.txt" ] || [ -f "$HOME/workspace/oracle-arm/residential-fingerprint-credentials.txt" ]; then RESIDENTIAL_ENABLED=1; PROXY_MODE=legacy
else RESIDENTIAL_ENABLED=0; PROXY_MODE=none; echo "[poll] no proxies.json/legacy credentials; direct lines only (RESIDENTIAL_ENABLED=0)" >> "$LOG"; fi
# kill -0 alone is not enough: a dead poll loop's pid can be reused by an
# unrelated process (2026-12-22 false-alive blocked restart ~6 min).
# Verify the pid's cmdline really is poll_claim.sh.
poll_pid_alive() {
  local pid="$1" cmd
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null) || return 1
  case "$cmd" in *poll_claim.sh*) return 0 ;; *) return 1 ;; esac
}
# 防重复：已有实例在跑就退出
if [ -f "$PIDFILE" ]; then
  OLD_PID=$(cat "$PIDFILE" 2>/dev/null)
  if poll_pid_alive "$OLD_PID"; then
    echo "$(date '+%F %T') poll loop already running (pid $OLD_PID), exiting" >> "$LOG"
    exit 0
  fi
fi
echo $$ > "$PIDFILE"

log() { echo "[$(TZ=Asia/Tokyo date '+%F %T JST')] $*" >> "$LOG"; }

# --- residential failover pool (2026-12-21, manual approval) ---
# JP-03 10000 dead. 40 residential lines (8 original + 32 JP/KR added
# 2026-12-24, manual approval), ONE active at a time, same
# wallet/nonce. Switch ONLY on verified tunnel death: >=3 consecutive
# residential transport failures (no HTTP response) AND probe of the active
# line fails. Any faucet HTTP response (faucet_busy / ip_daily_budget /
# ip_cooldown / agent_spend_missing / grant) proves the tunnel alive and
# NEVER triggers a switch. Preference (40): active 10000 first, then A-tier new lines
# 10000-10000 ascending (micro-1/micro-2 interleaved), then 10000, then
# remaining original lines in old order (10000 10000 10000 10000 10000
# 10000), then B-tier new lines 10000-10000 ascending. Candidate scans
# probe in parallel batches of 4 (residential_probe_batch) and take the
# first ok in preference order; switching rules unchanged (one line at
# a time, same wallet/nonce, verified death only, never to dodge
# faucet_busy / per-IP budget). 10000/10000 untouched.
residential_POOL_PORTS="10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000 10000"
declare -A residential_LABEL=(
  [10000]=host-residential-1 [10000]=host-residential-5 [10000]=host-residential-5 [10000]=host-residential-6
  [10000]=host-residential-6 [10000]=host-residential-7 [10000]=host-residential-7 [10000]=host-residential-8
  [10000]=host-residential-8 [10000]=host-residential-9 [10000]=host-residential-9 [10000]=host-residential-10
  [10000]=host-residential-10 [10000]=host-residential-11 [10000]=host-residential-11 [10000]=host-residential-12
  [10000]=host-residential-12 [10000]=host-residential-13 [10000]=host-residential-13 [10000]=host-residential-14
  [10000]=host-residential-14 [10000]=host-residential-15 [10000]=host-residential-15 [10000]=host-residential-16
  [10000]=host-residential-16 [10000]=host-residential-17 [10000]=host-residential-17 [10000]=host-residential-18
  [10000]=host-residential-4 [10000]=host-residential-1 [10000]=host-residential-2 [10000]=host-residential-4
  [10000]=host-residential-2 [10000]=host-residential-3 [10000]=host-residential-3 [10000]=host-residential-18
  [10000]=host-residential-19 [10000]=host-residential-19 [10000]=host-residential-20 [10000]=host-residential-20)
declare -A residential_EXIT=(
  [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0
  [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0
  [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0
  [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0
  [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0
  [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0
  [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0
  [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0
  [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0
  [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0 [10000]=0.0.0.0)
residential_ACTIVE_FILE="$STATE/residential-active.json"
residential_POOL_LOG="$STATE/residential-pool.log"
residential_FAIL_FILE="$STATE/residential-fail-count"
residential_SWEEP_FILE="$STATE/residential-last-sweep"

residential_probe() { # $1=port; prints JSON, exit 0 iff ok:true
  local out
  out=$(FLOP_residential_DEADLINE_MS=12000 timeout 18 node "$BASE/claim_direct.mjs" "$NONCE" residential-probe "$1" 2>/dev/null)
  echo "$out"
  echo "$out" | grep -q '"ok":true'
}
residential_probe_batch() { # $@=candidate ports in preference order
  # Probes in parallel batches of 4 (40-line pool: a serial scan of dead
  # lines would take minutes). Within a batch the first ok IN PREFERENCE
  # ORDER wins, regardless of completion order; later batches are not
  # probed once a batch yields an ok. Prints "<port> <measured-exit>"
  # and returns 0, or prints nothing and returns 1 if all candidates
  # probe dead. Probe only (exit check, never claims); switching rules
  # are the caller's and unchanged.
  [ $# -eq 0 ] && return 1
  local -a ports=("$@") pids=()
  local tmpdir p out exit_ip i j batch_end pid
  tmpdir=$(mktemp -d "${TMPDIR:-/tmp}/residential-probe.XXXXXX") || return 1
  i=0
  while [ "$i" -lt "${#ports[@]}" ]; do
    batch_end=$((i + 4))
    [ "$batch_end" -gt "${#ports[@]}" ] && batch_end=${#ports[@]}
    pids=()
    j=$i
    while [ "$j" -lt "$batch_end" ]; do
      p="${ports[$j]}"
      ( residential_probe "$p" > "$tmpdir/$p.out" 2>/dev/null; echo $? > "$tmpdir/$p.rc" ) &
      pids+=($!)
      j=$((j + 1))
    done
    for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null; done
    j=$i
    while [ "$j" -lt "$batch_end" ]; do
      p="${ports[$j]}"
      if [ "$(cat "$tmpdir/$p.rc" 2>/dev/null)" = "0" ]; then
        out=$(cat "$tmpdir/$p.out" 2>/dev/null)
        exit_ip=$(echo "$out" | python3 -c "import json,sys;print(json.load(sys.stdin).get('exit',''))" 2>/dev/null)
        echo "$p ${exit_ip:-${residential_EXIT[$p]:-}}"
        rm -rf "$tmpdir"
        return 0
      fi
      log "residential probe $p ${residential_LABEL[$p]:-unknown}: dead"
      j=$((j + 1))
    done
    i=$batch_end
  done
  rm -rf "$tmpdir"
  return 1
}
residential_active_port() {
  python3 -c "import json;print(json.load(open('$residential_ACTIVE_FILE')).get('port',''))" 2>/dev/null
}
residential_set_active() { # $1=port $2=measured-exit $3=reason
  local old_port old_exit now
  old_port=$(residential_active_port); old_exit=""
  [ -n "$old_port" ] && old_exit="${residential_EXIT[$old_port]:-0.0.0.0}"
  [ -z "$old_port" ] && { old_port=10000; old_exit=0.0.0.0; }
  now=$(TZ=Asia/Tokyo date '+%F %T JST')
  python3 -c "
import json,os
d={'port':$1,'label':'${residential_LABEL[$1]}','exit':'$2','since':'$now','reason':'$3'}
tmp='$residential_ACTIVE_FILE.tmp'; json.dump(d,open(tmp,'w'),indent=2); os.replace(tmp,'$residential_ACTIVE_FILE')"
  echo "[$now] residential switch: $old_port ($old_exit) -> $1 ${residential_LABEL[$1]} ($2) reason=$3" >> "$residential_POOL_LOG"
  log "residential switch: $old_port ($old_exit) -> $1 ${residential_LABEL[$1]} ($2) reason=$3"
  echo 0 > "$residential_FAIL_FILE"
}
residential_ensure_active() {
  local cur p result exit_ip
  cur=$(residential_active_port)
  case " $residential_POOL_PORTS " in *" $cur "*) log "residential active line: $cur ${residential_LABEL[$cur]} exit ${residential_EXIT[$cur]}"; return 0;; esac
  log "residential: no pool line active (was ${cur:-10000 JP-03 dead}); probing pool in preference order (batches of 8)"
  # shellcheck disable=SC2086 # intentional word splitting of port list
  result=$(residential_probe_batch $residential_POOL_PORTS) && {
    p=${result%% *}; exit_ip=${result#* }
    [ "$exit_ip" = "$result" ] && exit_ip=""
    residential_set_active "$p" "${exit_ip:-${residential_EXIT[$p]}}" "initial-failover-jp03-dead"
    return 0
  }
  log "residential: ALL pool lines probe-dead; keeping legacy 10000, will retry on failure threshold"
}
residential_maybe_failover() {
  local cur p q cands result out exit_ip last now
  now=$(date +%s); last=$(cat "$residential_SWEEP_FILE" 2>/dev/null || echo 0)
  if [ $((now - last)) -lt 300 ]; then
    log "residential: transport failures persist but sweep cooldown (300s) active; not re-probing yet"
    return 0
  fi
  echo "$now" > "$residential_SWEEP_FILE"
  cur=$(residential_active_port); [ -z "$cur" ] && cur=10000
  out=$(residential_probe "$cur") && {
    log "residential: active $cur probe OK after transport failures (transient); no switch"
    echo 0 > "$residential_FAIL_FILE"; return 0
  }
  log "residential: active $cur ${residential_LABEL[$cur]:-jp-03} verified dead (3+ transport failures + probe fail); probing pool (batches of 8)"
  cands=""
  for q in $residential_POOL_PORTS; do [ "$q" = "$cur" ] || cands="$cands $q"; done
  # shellcheck disable=SC2086 # intentional word splitting of port list
  result=$(residential_probe_batch $cands) && {
    p=${result%% *}; exit_ip=${result#* }
    [ "$exit_ip" = "$result" ] && exit_ip=""
    residential_set_active "$p" "${exit_ip:-${residential_EXIT[$p]}}" "verified-tunnel-death"
    return 0
  }
  log "residential: ALL pool lines probe-dead; keeping $cur, next sweep after cooldown"
}

# 本地 CLI 缺失就重装（VM 重启会清全局安装，本地安装在 workspace 里，正常不会丢）
if ! [ -x "$BASE/local/node_modules/.bin/flop" ]; then
  log "local flop CLI missing; reinstalling"
  npm install --prefix "$BASE/local" "@flop-labs/cli@latest" "@flop-labs/sdk@latest" >> "$LOG" 2>&1
  if ! [ -x "$BASE/local/node_modules/.bin/flop" ]; then
    log "reinstall failed; exiting (heartbeat will self-heal next run)"
    rm -f "$PIDFILE"; exit 1
  fi
fi

NONCE=$(cat "$BASE/state/pending-nonce.txt" 2>/dev/null | tr -d ' \n')
# No pending nonce = previous claim already paid (grant landed 2026-12-10,
# nonce 1796046722482 consumed). Mint a fresh nonce for the next claim
# (refill) and share it with the heartbeat via the pending file. Never reuse
# a paid nonce.
if [ -z "$NONCE" ]; then NONCE=$(date +%s%3N); echo "$NONCE" > "$BASE/state/pending-nonce.txt"; log "no pending nonce; minted fresh nonce $NONCE for next claim"; fi
log "poll loop started (pid $$): address $ADDR nonce $NONCE, every 10-15s, direct async POST IPv4/IPv6/residential rotate"
if [ "$RESIDENTIAL_ENABLED" = "1" ]; then residential_ensure_active; fi

# 余额巡检：每 20 次尝试前查一次链上余额（首次也查）。
# 覆盖「grant 已到账但 CLI 响应丢失/超时」的情况——不只靠 exit 0 停机。
# 查不到余额不阻塞领币，继续尝试；余额 > 0.5 视为 grant 到账并停机（花费后剩 ~0.12 找零不触发），心跳负责花费。
# LEAKFIX 2026-12-28 (fix 2): a faucet HTTP 200 / success / txHash alone
# must NEVER clear top-fee-unlock / cycle-lock / settled-since-grant or
# be reported as a new grant. Duplicate/delayed success responses (same
# grant re-reported on another line, or arriving after the balance
# already included it) were resetting counters/locks for money that had
# already been accounted. Clearing requires BOTH a measured on-chain
# balance jump >=4.0 against the recorded baseline in
# state/grant-accounting.json AND a txHash not already verified there
# (shared with daily_run.sh, which resets the baseline to its measured
# closing balance each heartbeat and records/dedups txHashes on its
# own jump-based reset). Baseline ratchet: drops and small (<4.0)
# increases move the baseline (spend/refund explained); a >=4.0 jump
# freezes it until a success response verifies against it, so a grant
# landing before its delayed HTTP 200 is still provable.
grant_baseline_update() { # $1=measured balance
  python3 - "$STATE/grant-accounting.json" "$1" "$STATE/last-balance.txt" <<'BASEPY' 2>/dev/null
import json, os, sys, time
path, free = sys.argv[1], float(sys.argv[2])
try: d = json.load(open(path))
except Exception: d = {}
base = d.get('baselineBalance')
if base is None:
    base = free
    try:
        last = float(open(sys.argv[3]).read().strip())
        base = min(base, last)
    except Exception:
        pass
    d['baselineBalance'] = base; d['baselineTs'] = int(time.time())
elif free < float(base) or free - float(base) < 4.0:
    d['baselineBalance'] = free; d['baselineTs'] = int(time.time())
d.setdefault('verified', []); d.setdefault('pending', [])
tmp = path + '.tmp'; json.dump(d, open(tmp, 'w')); os.replace(tmp, path)
BASEPY
}
# Prints one decision line: "<decision> mint=<0|1> jump=<x|?> baseline=<x|?> tx=<hash|->"
# verified          jump>=4 + new txHash: record verified, caller clears+reports+mints
# duplicate         txHash already verified: no clear/report; mint only if the
#                   recorded nonce is the current one (that nonce is consumed)
# pending           new txHash, no jump yet: record pending, keep nonce+counters,
#                   caller re-asks with same nonce while balance finalizes
# pending-confirmed pending seen >=3 times or >=90s, still no jump: balance
#                   already included it / baseline was stale; record verified
#                   WITHOUT clearing (fail closed on counters), mint fresh
#                   nonce so claiming progresses instead of looping forever
grant_decision() { # $1=txHash $2=balance_now $3=balance_before_success
  python3 - "$STATE/grant-accounting.json" "$1" "$NONCE" "$2" "$3" "$STATE/last-balance.txt" <<'DECISIONPY' 2>/dev/null || echo "pending mint=0 jump=? baseline=? tx=${1:--}"
import json, os, sys, time
path, txhash, nonce = sys.argv[1], sys.argv[2].strip(), str(sys.argv[3])
def num(x):
    try: return float(x)
    except Exception: return None
bal_now, bal_before = num(sys.argv[4]), num(sys.argv[5])
now = int(time.time())
try: d = json.load(open(path))
except Exception: d = {}
verified = list(d.get('verified') or [])
pending = list(d.get('pending') or [])
base = num(d.get('baselineBalance'))
if base is None:
    cands = [x for x in (bal_before,) if x is not None]
    try: cands.append(float(open(sys.argv[6]).read().strip()))
    except Exception: pass
    base = min(cands) if cands else bal_now
jump = (bal_now - base) if (bal_now is not None and base is not None) else None
def save(baseline):
    out = {'baselineBalance': baseline, 'baselineTs': now,
           'verified': verified[-50:], 'pending': pending[-20:]}
    tmp = path + '.tmp'; json.dump(out, open(tmp, 'w')); os.replace(tmp, path)
def fmt(x): return '?' if x is None else f'{x:.4f}'
key = txhash or f'nonce:{nonce}'
for v in verified:
    if txhash and v.get('txHash') == txhash:
        mint = 1 if str(v.get('nonce')) == nonce else 0
        save(base)
        print(f"duplicate mint={mint} jump={fmt(jump)} baseline={fmt(base)} tx={txhash}")
        raise SystemExit(0)
if jump is not None and jump >= 4.0:
    pending = [q for q in pending if (q.get('txHash') or f"nonce:{q.get('nonce')}") != key]
    verified.append({'txHash': txhash or None, 'nonce': nonce, 'ts': now,
                     'balanceAfter': bal_now, 'baselineBefore': base,
                     'cleared': True, 'source': 'poll'})
    save(bal_now)
    print(f"verified mint=1 jump={fmt(jump)} baseline={fmt(base)} tx={txhash or '-'}")
    raise SystemExit(0)
entry = None
for q in pending:
    if (q.get('txHash') or f"nonce:{q.get('nonce')}") == key:
        entry = q; break
if entry is None:
    entry = {'txHash': txhash or None, 'nonce': nonce, 'firstSeenTs': now,
             'seen': 0, 'baselineBefore': base, 'balanceSeen': bal_now}
    pending.append(entry)
entry['seen'] = int(entry.get('seen') or 0) + 1
entry['ts'] = now; entry['balanceSeen'] = bal_now
if entry['seen'] >= 3 or now - int(entry.get('firstSeenTs') or now) >= 90:
    pending = [q for q in pending if q is not entry]
    if txhash:
        verified.append({'txHash': txhash, 'nonce': nonce, 'ts': now,
                         'balanceAfter': bal_now, 'baselineBefore': base,
                         'cleared': False, 'source': 'poll-delayed-no-jump'})
    save(bal_now if bal_now is not None else base)
    print(f"pending-confirmed mint=1 jump={fmt(jump)} baseline={fmt(base)} tx={txhash or '-'}")
else:
    save(base)
    print(f"pending mint=0 jump={fmt(jump)} baseline={fmt(base)} tx={txhash or '-'}")
DECISIONPY
}
check_balance() {
  local out free
  free="?"
  for _try in 1 2; do
    out=$(timeout 60 flop --network testnet --rpc-timeout 30000 balance "$ADDR" --json 2>/dev/null)
    # CLI 0.12.0 free is raw planck (1 FLOP=1e18); normalize to FLOP.
    free=$(echo "$out" | python3 -c "
import json,sys
try:
    x=float(json.load(sys.stdin).get('free','?'))
    if x>1e6: x/=1e18
    print(f'{x:.10f}'.rstrip('0').rstrip('.') or '0')
except Exception: print('?')" 2>/dev/null)
    [ -n "$free" ] && [ "$free" != "?" ] && break
  done
  if [ -z "$free" ] || [ "$free" = "?" ]; then
    log "balance check (attempt $ATTEMPT): query failed, continuing claims"
    return 1
  fi
  log "balance check (attempt $ATTEMPT): free=$free"
  BAL_LAST="$free"
  grant_baseline_update "$free"
  return 0
  # User decision 2026-12-09: poll keeps claiming after a grant (spend may
  # fail; refill claiming continues). Balance check is log-only, never stops.
}

BAL_LAST=""
# Batch A zombie-202 nonce rotation: state/zombie-202.json tracks per-nonce
# acceptedAt (first 202 pending), bare502 count since last pending/paid,
# balanceAtAccept. Rotate to a higher nonce ONLY if accepted >5min (300s) AND
# >=5 bare HTTP 502 AND no pending/paid seen since acceptance streak AND
# balance known and not increased. faucet_busy (not forwarded) leaves the
# bare502 streak unchanged and never rotates. Unknown balance = never
# rotate (fail closed). FIX6: rotation pre-check re-runs check_balance
# live (BAL_LAST can lag 20 attempts) before zombie_update may rotate.
zombie_update() { # $1=OUT json; prints ROTATE:<newnonce> or nothing; logs via stderr file
  OUT_JSON="$1" BAL_LAST="$BAL_LAST" NONCE="$NONCE" STATE="$STATE" python3 - <<'PYEOF2' 2>>"$LOG"
import json,os,time
state=os.environ['STATE']; path=os.path.join(state,'zombie-202.json')
nonce=os.environ['NONCE']; now=int(time.time())
try: out=json.loads(os.environ.get('OUT_JSON') or '{}')
except Exception: out={}
try: d=json.load(open(path))
except Exception: d={}
if str(d.get('nonce'))!=str(nonce): d={'nonce':nonce,'acceptedAt':None,'bare502':0,'balanceAtAccept':None,'lastPendingAt':None}
bal=os.environ.get('BAL_LAST') or ''
try: bal=float(bal)
except Exception: bal=None
blob=json.dumps(out)
if 'faucet_busy' in blob:
    pass  # FIX6: not forwarded — bare502 unchanged (neither count nor clear);
    # clearing here meant any line's busy wiped the streak and zombie
    # rotation could never trigger across 3 rotating lines. Only
    # acceptedPending/pending/paid clear the streak.
elif out.get('acceptedPending') or out.get('status')=='pending':
    if not d.get('acceptedAt'):
        d['acceptedAt']=now; d['balanceAtAccept']=bal
    d['lastPendingAt']=now; d['bare502']=0
elif out.get('postAccepted'):
    if not d.get('acceptedAt'):
        d['acceptedAt']=now; d['balanceAtAccept']=bal
    if out.get('bare502'): d['bare502']=int(d.get('bare502') or 0)+1
elif out.get('bare502'):
    if d.get('acceptedAt'): d['bare502']=int(d.get('bare502') or 0)+1
elif out.get('success') or out.get('txHash') or out.get('status')=='paid':
    d={'nonce':nonce,'acceptedAt':None,'bare502':0,'balanceAtAccept':None,'lastPendingAt':None}
tmp=path+'.tmp'; json.dump(d,open(tmp,'w')); os.replace(tmp,path)
# rotation gate: all conditions, fail closed on unknown balance
reason=None
if out.get('reason') in ('transfer_failed','transfer_preparation_failed'):
    reason=out['reason']
    if not d.get('acceptedAt'):
        d['acceptedAt']=now; d['balanceAtAccept']=bal
elif d.get('acceptedAt') and now-int(d['acceptedAt'])>7200:
    reason='pending-ttl-120m'
elif d.get('acceptedAt') and now-int(d['acceptedAt'])>300 and int(d.get('bare502') or 0)>=5:
    reason='bare502'
baseline_ok=True
if d.get('balanceAtAccept') is None:
    try:
        base=json.load(open(os.path.join(state,'grant-accounting.json'))).get('baselineBalance')
        if base is not None and bal is not None: baseline_ok = bal <= float(base)+0.01
    except Exception: pass
if (reason and bal is not None and baseline_ok
    and (d.get('balanceAtAccept') is None or bal<=float(d['balanceAtAccept'])+0.01)):
    new_nonce=max(now*1000,int(nonce)+1)
    pend=os.path.join(state,'pending-nonce.txt')
    try: cur=open(pend).read().strip()
    except Exception: cur=''
    if cur==str(nonce):
        open(pend,'w').write(str(new_nonce))
        json.dump({'nonce':str(new_nonce),'acceptedAt':None,'bare502':0,'balanceAtAccept':None,'lastPendingAt':None,'rotatedFrom':nonce,'rotatedAt':now},open(path,'w'))
        print(f"ROTATE:{new_nonce}:{reason}")
PYEOF2
}
ATTEMPT=0
while true; do
  ATTEMPT=$((ATTEMPT + 1))
  if [ $(( (ATTEMPT - 1) % 20 )) -eq 0 ]; then check_balance; fi
  # 2026-12-16: CLI faucet request internally waits out retryAfter (20-36s)
  # so nominal 10-15s sleep meant actual 40-90s intervals. Direct async POST
  # instead, rotating IPv4/IPv6/residential (separate IP budgets; residential = JP
  # residential exit via Oracle micro-1 SOCKS5 port 10000, fail-closed),
  # quick mode: a 202 pending returns immediately, same nonce re-POST next
  # round. Per-line ip_cooldown: a cooled line is skipped for the next line
  # instead of pausing the whole loop; all cooled -> sleep 60s.
  if [ -n "${FLOP_CLAIM_LINES:-}" ]; then read -r -a _ALL_LINES <<< "$FLOP_CLAIM_LINES"
  elif [ "$RESIDENTIAL_ENABLED" = "1" ]; then _ALL_LINES=(4 6 residential)
  else _ALL_LINES=(4 6); fi
  _N=${#_ALL_LINES[@]}; _OFF=$(( (ATTEMPT - 1) % _N )); LINES=""
  for ((_k=0; _k<_N; _k++)); do LINES="$LINES ${_ALL_LINES[$(( (_OFF + _k) % _N ))]}"; done
  FAM=""
  for CAND in $LINES; do
    case "$CAND" in 4) CDLINE=cli ;; 6) CDLINE=v6 ;; *) CDLINE=residential ;; esac
    if python3 "$BASE/local/ip_cooldown.py" check "$CDLINE" >/dev/null 2>&1; then
      log "attempt $ATTEMPT: line $CAND ip_cooldown active, skipping to next line"
      continue
    fi
    FAM="$CAND"; break
  done
  if [ -z "$FAM" ]; then
    log "attempt $ATTEMPT: all lines ip_cooldown; sleeping 60s"
    sleep 60
    continue
  fi
  if [ "$FAM" = "residential" ]; then LABEL="residential"; TMO=35; else LABEL="IPv$FAM"; TMO=60; fi
  OUT=$(FLOP_CLAIM_QUICK=1 timeout "$TMO" node "$BASE/claim_direct.mjs" "$NONCE" "$FAM" 2>/tmp/flop_poll_err.txt)
  CODE=$?
  ERR=$(cat /tmp/flop_poll_err.txt 2>/dev/null | head -c 300)
  if echo "$OUT" | grep -qE '"success": *true|"ok": *true|"txHash"'; then
    # LEAKFIX fix 2: verify measured jump + txHash dedup before any
    # clear/report. Live balance first (baseline freezes on a >=4 jump).
    GRANT_TXHASH=$(echo "$OUT" | python3 -c "import json,sys; d=json.load(sys.stdin); print(d.get('txHash') or d.get('tx_hash') or '')" 2>/dev/null)
    BAL_BEFORE_SUCCESS="$BAL_LAST"
    check_balance
    GRANT_DECISION_LINE=$(grant_decision "$GRANT_TXHASH" "$BAL_LAST" "$BAL_BEFORE_SUCCESS")
    GRANT_DECISION=${GRANT_DECISION_LINE%% *}
    log "attempt $ATTEMPT ($LABEL): grant success response tx=${GRANT_TXHASH:-none} decision=$GRANT_DECISION_LINE resp=$(echo "$OUT" | head -c 400)"
    case "$GRANT_DECISION" in
      verified)
        log "attempt $ATTEMPT ($LABEL): GRANT LANDED! verified measured balance jump >=4.0 + new txHash ${GRANT_TXHASH:-none} (baseline/balance in decision line above)"
        NONCE=$(date +%s%3N); echo "$NONCE" > "$BASE/state/pending-nonce.txt"; rm -f "$BASE/state/settled-since-grant" "$BASE/state/cycle-lock.json"
        python3 -c "import json,time,os; p='$BASE/state/top-fee-unlock.json'; d=json.load(open(p)) if os.path.exists(p) else {}; json.dump({'high_since':d.get('high_since'),'failed_burns':[],'cycle_failed_burns':0,'cycle_started_at':int(time.time())},open(p,'w'))" 2>/dev/null
        log "grant landed; cycle lock + failed-burn counter reset, next unlock eligible next heartbeat; continuing poll for refill with fresh nonce $NONCE"
        ;;
      duplicate)
        log "duplicate/delayed grant response (txHash already verified in grant-accounting); counters/locks kept, not reported as new grant"
        case "$GRANT_DECISION_LINE" in *" mint=1 "*) NONCE=$(date +%s%3N); echo "$NONCE" > "$BASE/state/pending-nonce.txt"; log "duplicate tx consumed current nonce; minted fresh nonce $NONCE for claiming progression (no counter reset)";; esac
        ;;
      pending-confirmed)
        log "delayed grant response confirmed without measured jump (balance already included it or baseline stale); recorded txHash without clearing counters/locks (fail closed), not reported as new grant"
        NONCE=$(date +%s%3N); echo "$NONCE" > "$BASE/state/pending-nonce.txt"; log "minted fresh nonce $NONCE for claiming progression (no counter reset)"
        ;;
      *)
        log "unverified grant response (no measured jump >=4.0 yet); counters/locks kept, nonce kept, re-asking same nonce while balance finalizes"
        sleep 20
        continue
        ;;
    esac
    sleep 10
    continue
  fi
  # FIX6 two-step zombie rotation: if accepted>5min (300s) and bare502>=5,
  # refresh balance live first (BAL_LAST lags up to 20 attempts; a grant
  # landed 2min ago must block rotation), then let zombie_update decide.
  if OUT_JSON="$OUT" NONCE="$NONCE" python3 -c "
import json,time,os
out=json.loads(os.environ.get('OUT_JSON') or '{}')
if out.get('reason') in ('transfer_failed','transfer_preparation_failed'): raise SystemExit(0)
try: d=json.load(open('$STATE/zombie-202.json'))
except Exception: raise SystemExit(1)
if str(d.get('nonce'))!=os.environ.get('NONCE'): raise SystemExit(1)
age=time.time()-int(d['acceptedAt']) if d.get('acceptedAt') else 0
extra=1 if out.get('bare502') and 'faucet_busy' not in json.dumps(out) else 0
raise SystemExit(0 if age>7200 or (age>300 and int(d.get('bare502') or 0)+extra>=5) else 1)" 2>/dev/null; then
    log "zombie-202 pre-rotation: refreshing balance live before rotation decision"
    if ! check_balance; then BAL_LAST=""; log "zombie-202 pre-rotation: live balance failed; fail-closed, no rotation this round"; fi
  fi
  ZOMBIE_OUT=$(zombie_update "$OUT")
  case "$ZOMBIE_OUT" in
    ROTATE:*)
      ROT_REST="${ZOMBIE_OUT#ROTATE:}"; NONCE="${ROT_REST%%:*}"; ROT_REASON="${ROT_REST#*:}"
      log "ZOMBIE 202 ROTATION ($ROT_REASON): nonce rotated to $NONCE, balance not increased (state/zombie-202.json)" ;;
  esac
  REASON=$(echo "$OUT$ERR" | grep -oE '"reason": *"[^"]+"' | head -1)
  # supplement: agent_spend_missing does NOT clear cycle lock here (indexer lag); daily_run grace (settledAt>600s + 2 consecutive) decides
  [ -z "$REASON" ] && REASON=$(echo "$OUT$ERR" | grep -oE 'faucet_busy|1015|ip_cooldown|ip_daily_budget|agent_spend_missing|502|FAUCET_[A-Z_]+|"status": *"pending"' | head -1)
  RESP=$(echo "$OUT $ERR" | tr '\n' ' ' | sed -E 's/"(signature|password|mnemonic|privateKey|seed|receipt)" *: *"[^"]*"/"\1":"[redacted]"/g' | head -c 600)
  if echo "$OUT$ERR" | grep -q 'faucet_rate_limited'; then
    RA_SEC=$(echo "$OUT$ERR" | python3 -c "import re,sys; m=re.search(r'\"retryAfterSeconds\":\s*(\d+)', sys.stdin.read()); print(m.group(1) if m else 60)" 2>/dev/null)
    case "$FAM" in 6) CDLINE=v6 ;; residential) CDLINE=residential ;; *) CDLINE=cli ;; esac
    python3 "$BASE/local/ip_cooldown.py" record "$CDLINE" "${RA_SEC:-60}" >> "$LOG" 2>&1
    log "429 faucet_rate_limited on $LABEL; cooling line $CDLINE ${RA_SEC:-60}s"
  fi
  if echo "$OUT$ERR" | grep -q 'ip_cooldown'; then
    RA_SEC=$(echo "$OUT$ERR" | python3 -c "import re,sys; m=re.search(r'\"retryAfterSeconds\":\s*(\d+)', sys.stdin.read()); print(m.group(1) if m else 3600)" 2>/dev/null)
    case "$FAM" in 6) CDLINE=v6 ;; residential) CDLINE=residential ;; *) CDLINE=cli ;; esac
    python3 "$BASE/local/ip_cooldown.py" record "$CDLINE" "${RA_SEC:-3600}" >> "$LOG" 2>&1
  fi
  # ip_daily_budget: only the fixed-IP residential line records a cooldown;
  # IPv4/IPv6 egress rotates, so keep knocking those as before.
  if [ "$FAM" = "residential" ] && echo "$OUT$ERR" | grep -q 'ip_daily_budget'; then
    python3 "$BASE/local/ip_cooldown.py" record residential 3600 >> "$LOG" 2>&1
  fi
  if echo "$OUT$ERR" | grep -qE 'ip_daily_budget|ip_cooldown'; then SLEEP_S=20; else SLEEP_S=$((10 + RANDOM % 6)); fi
  NEXT_AT=$(TZ=Asia/Tokyo date -d "+$SLEEP_S seconds" '+%T JST')
  log "attempt $ATTEMPT ($LABEL): code=$CODE $REASON resp=$RESP next_attempt_in=${SLEEP_S}s (~$NEXT_AT)"
  # residential failover accounting: HTTP response = tunnel alive (reset, never
  # switch, incl. faucet_busy/ip_daily_budget); transport failure only
  # counts toward verified-death threshold.
  if [ "$FAM" = "residential" ]; then
    if echo "$OUT" | grep -qE '"httpStatus": *[0-9]'; then
      echo 0 > "$residential_FAIL_FILE"
    else
      FC=$(( $(cat "$residential_FAIL_FILE" 2>/dev/null || echo 0) + 1 ))
      echo "$FC" > "$residential_FAIL_FILE"
      log "residential transport failure $FC/3 (no HTTP response)"
      if [ "$FC" -ge 3 ]; then residential_maybe_failover; fi
    fi
  fi
  sleep "$SLEEP_S"
done
