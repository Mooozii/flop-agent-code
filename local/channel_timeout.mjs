// channel_timeout.mjs — refund a stuck Open compute channel via
// pallet_compute_channel::timeout (buyer-called, after max-duration deadline;
// SDK ComputeChannelChainClient.timeout wraps the same extrinsic, CLI has no
// timeout subcommand). Added 2026-12-10: channel 0x6be1... sat Open/Locked
// with 0.8193 FLOP escrow, miner never settled, balance <0.5 blocked both
// spend and refill —干等不自愈.
//
// Usage:
//   node channel_timeout.mjs <channelId>          submit timeout once
//   node channel_timeout.mjs --recover            scan own Open channels past
//                                                 openedAt+maxDuration and
//                                                 timeout each (attempts
//                                                 throttled via state file)
//   append --dry-run to either: estimate fees only, never submit/record.
// Fee-aware (2026-12-22, manual approval): before submitting, estimate the
// timeout-tx fee via paymentInfo (includes the live fee multiplier). If the
// estimate exceeds the free balance, skip WITHOUT recording an attempt, so
// the next heartbeat (~5m) rechecks and a brief low-multiplier window is
// caught instead of being locked out by the 6h blind-retry throttle. The 6h
// throttle now only applies after an actual affordable submission.
// Profitability (2026-12-23, manual approval): affordable is not enough —
// refund only if est fee <= escrow/2 (escrow 2 @100x fee ~1.39 waits,
// @70x fee ~0.97 refunds; escrow 1 @100x would net-negative). Exception:
// balance <1.5 (below hard reserve, deadlock rescue) may refund when net
// positive (fee < escrow). Deadlock extension (2026-12-25, manual approval
// after a 2.5 top-up landed at balance 2.64): balance below the open
// threshold (escrow 1.0 + hard reserve 1.5 + est open fee ~0.855x the
// timeout fee) also refunds when net positive — chained refunds can lift
// balance over the threshold; waiting for fee <= escrow/2 just prolongs
// the deadlock. Unprofitable skips are unrecorded like unaffordable
// ones; escrow stays locked, recheck next heartbeat.
// Identity: fixed keystore ../identity/keystore.json, password read from
// ../identity/password.txt. Secrets are never printed.
import { Keyring } from '@polkadot/api';
import { connectApi } from './rpc_failover.mjs'; // Batch A: genesis-verified backup RPC failover
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { withTxLock } from './tx_lock.mjs';
import { timeoutExcluded } from './multiturn_helpers.mjs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = join(dirname(fileURLToPath(import.meta.url)), '..');
const ADDR = JSON.parse(readFileSync(join(BASE, 'identity.json'), 'utf8')).address;
const ATTEMPTS_FILE = join(BASE, 'state', 'channel-timeout-attempts.json');
const RETRY_AFTER_MS = 6 * 3600 * 1000; // don't burn fees retrying a not-yet-expired channel

const mode = process.argv[2];
const DRY_RUN = process.argv.includes('--dry-run');
if (!mode) { console.error('usage: channel_timeout.mjs <channelId>|--recover [--dry-run]'); process.exit(2); }

await cryptoWaitReady();
const keyring = new Keyring({ type: 'ed25519' });
const pair = keyring.addFromJson(JSON.parse(readFileSync(join(BASE, 'identity', 'keystore.json'), 'utf8')));
pair.decodePkcs8(readFileSync(join(BASE, 'identity', 'password.txt'), 'utf8').trim());
if (pair.address !== ADDR) { console.error(`keystore address ${pair.address} != expected ${ADDR}; abort`); process.exit(2); }

const _conn = await connectApi({ onSkip: (ep, e) => console.error(`rpc skip ${ep}: ${String(e && e.message || e).slice(0, 120)}`) });
const api = _conn.api;
console.error(`rpc endpoint ${_conn.endpoint} genesis-verified head ${_conn.head}`);

const stateJson = (ch) => (ch.state && ch.state.toJSON ? ch.state.toJSON() : ch.state);
const isOpen = (ch) => {
  const s = stateJson(ch);
  return s && typeof s === 'object' && 'open' in s;
};
// pendingAck: forceOpen landed but miner never acked (2026-12-10 no202,
// escrow locked, state pendingAck). Past ackDeadline (or openedAt+maxDuration)
// it is timeout-refundable like an expired Open channel; before that, keep
// tracking it — never prune, or the escrow is stranded with no recovery path.
const pendingAckDeadline = (ch) => {
  const s = stateJson(ch);
  if (!s || typeof s !== 'object' || !('pendingAck' in s)) return null;
  const d = s.pendingAck && s.pendingAck.ackDeadline;
  return typeof d === 'number' ? d : null;
};
const isExpired = (ch, head) => {
  const openedAt = ch.openedAt.toNumber();
  const maxDuration = ch.sla.maxDuration.toNumber();
  if (isOpen(ch)) return head - openedAt > maxDuration;
  const ackDeadline = pendingAckDeadline(ch);
  if (ackDeadline !== null) return head > ackDeadline || head - openedAt > maxDuration;
  return false;
};

const timeoutCall = (channelId, ch) => {
  const isPendingAck = ch ? pendingAckDeadline(ch) !== null : false;
  return isPendingAck ? api.tx.computeChannel.expireForceOpen(channelId) : api.tx.computeChannel.timeout(channelId);
};

// Estimate the timeout-tx fee against the current free balance.
// Returns {fee, balance, affordable} in planck (BigInt). paymentInfo's
// partialFee includes the live nextFeeMultiplier. On estimation failure
// return affordable=false so we skip (and recheck next heartbeat) rather
// than blind-submit and burn a throttled attempt.
async function feeCheck(channelId, ch) {
  const acct = await api.query.system.account(ADDR);
  const balance = BigInt(acct.data.free.toString());
  try {
    const info = await timeoutCall(channelId, ch).paymentInfo(pair);
    const fee = BigInt(info.partialFee.toString());
    // REVIEW1 P0-4: affordability must include the tip the submission will
    // actually pay — fee<=balance alone let fee 1.39+tip 0.10 through on
    // balance 1.42, drew 1010 Inability to pay, and throttled 6h.
    const tip = peekTip(channelId);
    return { fee, tip, balance, affordable: fee + tip <= balance };
  } catch (e) {
    console.log(`  fee estimate failed (${String(e && e.message || e)}); skipping without recording attempt`);
    return { fee: null, balance, affordable: false };
  }
}
const fmt = (planck) => planck === null ? 'unknown' : (Number(planck) / 1e18).toFixed(6);
const REFUND_MAX_FEE_ESCROW_FRACTION = 0.5;
const HARD_RESERVE_PLANCK = 1500000000000000000n; // 1.5 FLOP
// fee/balance/escrowPlanck are BigInt planck. Returns true if refunding
// now is worthwhile under the profitability rule above.
const REFILL_LOCKED = !existsSync(join(BASE, 'state', 'settled-since-grant'));
// Supp4: fee INCLUDES tip — deadlock net-positive means fee+tip < escrow
// (e.g. 1.39+0.10=1.49 < 2.0); near boundary tip can flip net-negative.
const refundProfitable = (fee, balance, escrowPlanck, tip = 0n) => {
  if (fee === null) return false;
  const total = fee + tip;
  if (total * 2n <= escrowPlanck) return true; // fee+tip <= escrow * 0.5
  if (total >= escrowPlanck) return false; // net-negative never refunds
  if (!REFILL_LOCKED) return false; // batch1: deadlock exception only when refill locked
  if (balance < HARD_RESERVE_PLANCK) return true;
  // deadlock: balance cannot open a new channel (escrow 1.0 + reserve 1.5
  // + est open fee); net-positive refund is the only way out
  const openThreshold = 2500000000000000000n + (total * 855n) / 1000n;
  return balance < openThreshold;
};
// Tip escalation (batch1): zero/0.05-tip refund sat in pool >120s at 100x.
// Retry next heartbeat with escalating tip (cap 0.10, see below); same-nonce replacement
// needs higher priority. Timeout-unknown / Priority-too-low never throttle.
const TIP_FILE = join(BASE, 'state', 'refund-tip.json');
// SAFETY 2026-12-25: tip cap 0.10. At fee 1.392 (100x) tip 0.15 saturated
// tx priority at u64 max (18446744073709551615 vs same), so same-nonce
// replacement became impossible. Escalate 0.05 -> 0.08 -> 0.10 max.
const TIP_STEPS = [50000000000000000n, 80000000000000000n, 100000000000000000n];
const peekTip = (channelId) => { // tip next submission would use, no increment
  let d = {}; try { d = JSON.parse(readFileSync(TIP_FILE, 'utf8')); } catch {}
  return TIP_STEPS[Math.min((d[channelId] || 0) + 1, TIP_STEPS.length) - 1];
};
const nextTip = (channelId) => {
  let d = {}; try { d = JSON.parse(readFileSync(TIP_FILE, 'utf8')); } catch {}
  const n = Math.min((d[channelId] || 0) + 1, TIP_STEPS.length);
  d[channelId] = n; writeFileSync(TIP_FILE, JSON.stringify(d));
  return TIP_STEPS[n - 1];
};
const recordEffectiveTip = (tip) => {
  try { writeFileSync(join(BASE, 'state', 'effective-tip.json'), JSON.stringify({ tipPlanck: tip.toString(), ts: new Date().toISOString(), source: 'timeout-refund-landed' })); } catch {}
};
// SAFETY 2026-12-25 unresolved-tx guard: parse tx-submissions.jsonl; a
// submission is unresolved if its result was timeout-unknown (may still
// land) or no result recorded. Definitive non-landing: Priority-too-low,
// ancient birth block, dispatch error. Before any new refund submission
// (any channel, same account nonce space): if unresolved exists, only
// proceed when finalized head > deathBlock AND on-chain account nonce ==
// recorded nonce (old tx provably dead), or nonce advanced (landed/
// replaced -> caller rechecks channel state). Otherwise skip this run.
const unresolvedSubmissions = () => {
  const f = join(BASE, 'state', 'tx-submissions.jsonl');
  if (!existsSync(f)) return [];
  const subs = [];
  for (const line of readFileSync(f, 'utf8').split('\n').filter(Boolean)) {
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r.purpose === 'timeout-refund') subs.push({ ...r, result: null });
    else if (r.purpose === 'timeout-refund-result') {
      const sub = [...subs].reverse().find((x) => x.channelId === r.channelId && !x.result);
      if (sub) sub.result = r;
    }
  }
  return subs.filter((x) => !x.result || (x.result.error && (x.result.error.includes('timeout waiting for inclusion') || x.result.error.includes('timeout waiting for finalization'))));
};
async function unresolvedGuard() {
  const un = unresolvedSubmissions();
  if (!un.length) return { ok: true };
  const acct = await api.query.system.account(ADDR);
  const chainNonce = Number(acct.nonce.toString());
  const finHead = (await api.rpc.chain.getFinalizedHead());
  const finNum = (await api.rpc.chain.getHeader(finHead)).number.toNumber();
  for (const u of un) {
    const recNonce = Number(u.accountNonce);
    if (Number.isFinite(recNonce) && chainNonce > recNonce) continue; // landed or replaced; channel-state check decides
    // REVIEW1 P0-4: legacy records may carry deathBlock:null (head read
    // failed pre-fix); derive from birthBlock, else fall back to age —
    // refund era 64 blocks (~128s) means a >1h-old tx with un-advanced nonce
    // can never land. Null must not block refunds forever.
    const death = u.deathBlock || (u.birthBlock ? u.birthBlock + 64 : null);
    if (death && finNum > death && chainNonce === recNonce) continue; // provably dead
    if (!death && chainNonce === recNonce && u.ts && Date.now() - Date.parse(u.ts) > 3600e3) continue; // era long expired
    return { ok: false, reason: `unresolved refund tx channel=${u.channelId} nonce=${u.accountNonce} deathBlock=${u.deathBlock} finalized=${finNum} chainNonce=${chainNonce}; waiting, no new submission (double-on-chain guard)` };
  }
  return { ok: true };
}
const recordSubmission = (rec) => {
  try { appendFileSync(join(BASE, 'state', 'tx-submissions.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n'); } catch {}
};

// Attempts file values: legacy = bare timestamp (pre-2026-12-22 blind
// attempts, mostly unaffordable-fee failures); new = {ts, affordable:true}
// recorded only on actual submission. Throttle applies only to new-format
// records, so a legacy blind failure cannot block a now-affordable refund.
const throttled = (attempts, channelId) => {
  const last = attempts[channelId];
  return !!(last && typeof last === 'object' && last.affordable && Date.now() - last.ts < RETRY_AFTER_MS);
};
const recordAttempt = (attempts, channelId) => {
  attempts[channelId] = { ts: Date.now(), affordable: true };
  writeFileSync(ATTEMPTS_FILE, JSON.stringify(attempts, null, 2));
};

// Open+expired -> timeout; pendingAck past ackDeadline -> expireForceOpen
// (timeout on pendingAck is rejected BadState, verified 2026-12-10).
async function submitTimeout(channelId, ch) {
  // REVIEW1 P0-4: guard, nonce/head reads, tip escalation and the
  // submission record all happen INSIDE the tx lock. Pre-fix they ran
  // before it: a nonce read could go stale while waiting for the lock, a
  // lock timeout left a submission record with no result (unresolvedGuard
  // then blocked refunds for its era), and a failed head read wrote
  // deathBlock:null which blocked refunds forever. Unreadable nonce/head
  // now aborts with NO record written. The result record is written here
  // exactly once (finally), never by callers.
  let recorded = false;
  let result = null;
  try {
    result = await withTxLock('timeout-refund', async () => {
      const guard = await unresolvedGuard();
      if (!guard.ok) { console.log('  ' + guard.reason); return { ok: false, channelId, error: 'unresolved-guard: ' + guard.reason, guarded: true }; }
      const call = timeoutCall(channelId, ch);
      // Explicit on-chain nonce (accountNextIndex is pool-aware and
      // flipped 529->528->529 across attempts). Refund era 64 blocks
      // (~128s): era 256 sits behind short-era txs in the EDF queue and
      // can wait ~10min; tip escalation 0.05->0.08->0.10 covers packing,
      // and an expired refund is retried next heartbeat after the
      // unresolved guard confirms the old tx dead (finalized > deathBlock).
      const ERA_BLOCKS = 64;
      let nonce = null, headNow = null;
      try { nonce = Number((await api.query.system.account(ADDR)).nonce.toString()); headNow = (await api.rpc.chain.getHeader()).number.toNumber(); } catch {}
      if (!Number.isFinite(nonce) || !headNow) {
        return { ok: false, channelId, error: 'nonce/head unreadable; aborted before submission, no record written', guarded: true };
      }
      const tip = nextTip(channelId);
      recordSubmission({ purpose: 'timeout-refund', channelId, tipPlanck: tip.toString(), accountNonce: nonce, birthBlock: headNow, deathBlock: headNow + ERA_BLOCKS });
      recorded = true;
      return new Promise((resolve) => {
        // Finalized-only confirmation (2026-12-28): isInBlock alone never
        // finishes/deletes tracking — an unfinalized block can reorg out.
        // Wait up to 240s for isFinalized (outer daily_run timeout 300s);
        // in-block-but-unfinalized at 240s keeps the channel tracked and
        // the result error marks the submission unresolved for the guard
        // until finalized head passes deathBlock / nonce advances.
        let done = false;
        let inBlock = null;
        const timer = setTimeout(() => {
          if (inBlock) finish({ ok: !!inBlock.refunded && !inBlock.dispatchError, finalized: false, channelId, txHash: inBlock.txHash, block: inBlock.block, events: inBlock.events, error: `timeout waiting for finalization (240s); in block unfinalized${inBlock.dispatchError ? '; dispatchError=' + inBlock.dispatchError : ''}; keeping tracking` });
          else finish({ ok: false, finalized: false, channelId, error: 'timeout waiting for inclusion (240s)' });
        }, 240000);
        const finish = (r) => { if (!done) { done = true; clearTimeout(timer); if (r.ok && r.finalized) recordEffectiveTip(tip); resolve(r); } };
    call.signAndSend(pair, { tip, nonce, era: ERA_BLOCKS }, ({ status, txHash, dispatchError, events }) => {
      let msg = null;
      if (dispatchError) {
        msg = dispatchError.toString();
        if (dispatchError.isModule) {
          try { const m = api.registry.findMetaError(dispatchError.asModule); msg = `${m.section}.${m.name}: ${m.docs.join(' ')}`; } catch (_) {}
        }
      }
      if (status.isFinalized) {
        const evs = events.map(({ event }) => ({
          section: event.section, method: event.method,
          data: event.data.toJSON ? event.data.toJSON() : String(event.data),
        }));
        const refunded = evs.find((e) => e.method === 'TimedOutRefunded' || e.method === 'ForceOpenExpired');
        finish({ ok: !msg && !!refunded, finalized: true, channelId, txHash: txHash.toHex(), block: status.asFinalized.toHex(), events: evs, error: msg });
      } else if (status.isInBlock) {
        const evs = events.map(({ event }) => ({
          section: event.section, method: event.method,
          data: event.data.toJSON ? event.data.toJSON() : String(event.data),
        }));
        const refunded = evs.find((e) => e.method === 'TimedOutRefunded' || e.method === 'ForceOpenExpired');
        inBlock = { txHash: txHash.toHex(), block: status.asInBlock.toHex(), events: evs, refunded: !!refunded, dispatchError: msg };
        console.log(`  refund tx ${inBlock.txHash} in block ${inBlock.block} (unfinalized); waiting for finalization, tracking kept until finalized`);
      } else if (msg) {
        finish({ ok: false, finalized: false, channelId, txHash: txHash.toHex(), error: msg });
      } else if (status.isInvalid || status.isDropped || status.isUsurped) {
        finish({ ok: false, finalized: false, channelId, txHash: txHash.toHex(), error: `tx status ${status.type}` });
      }
    }).catch((e) => finish({ ok: false, finalized: false, channelId, error: String(e && e.message || e) }));
      });
    });
  } catch (e) {
    // Lock acquisition failed before any submission: no record was
    // written, so no result record either (an orphan result could pair
    // with an older unresolved submission and wrongly clear it).
    result = { ok: false, channelId, error: String(e && e.message || e), guarded: true };
  } finally {
    if (recorded && result) {
      recordSubmission({ purpose: 'timeout-refund-result', channelId, ok: result.ok, txHash: result.txHash || null, error: result.error || null });
    }
  }
  return result;
}

try {
  // Expiry/prune decisions use the FINALIZED head and finalized state
  // only (2026-12-28): best-head state can reorg, and pruning a tracked
  // channel on an unfinalized close could strand its escrow.
  const finHash = await api.rpc.chain.getFinalizedHead();
  const head = (await api.rpc.chain.getHeader(finHash)).number.toNumber();
  console.log(`finalized head=${head} hash=${finHash.toHex()} (expiry/prune basis)`);
  if (mode === '--recover') {
    // Tracked-ids only: full channels.entries() scan and CLI channel list both
    // timed out (>120-180s) on 2026-12-10, so daily_run.sh records every
    // channel id seen at open time in state/open-channels.txt and we query
    // just those. Closed/not-found ids are pruned.
    const TRACK_FILE = join(BASE, 'state', 'open-channels.txt');
    let attempts = {};
    if (existsSync(ATTEMPTS_FILE)) { try { attempts = JSON.parse(readFileSync(ATTEMPTS_FILE, 'utf8')); } catch (_) {} }
    const ids = existsSync(TRACK_FILE)
      ? [...new Set(readFileSync(TRACK_FILE, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean))]
      : [];
    // Multi-turn exclusion (2026-12-18): never timeout-refund multi-turn
    // channels — settle-watch forceSettles them; heartbeat timeout voided
    // the 2026-12-18 test mint. Defense in depth: runner never tracks them.
    const MT_FILE = join(BASE, 'state', 'multiturn', 'channels.json');
    let mtIds = new Set(); let zeroReceiptIds = new Set();
    if (existsSync(MT_FILE)) { try { const mt = JSON.parse(readFileSync(MT_FILE, 'utf8')); mtIds = new Set(mt.filter((c) => c.status !== 'zero_receipt_handoff').map((c) => c.channelId).filter(Boolean)); zeroReceiptIds = new Set(mt.filter((c) => c.status === 'zero_receipt_handoff').map((c) => c.channelId).filter(Boolean)); } catch (_) {} }
    const filtered = ids.filter((id) => !mtIds.has(id));
    if (filtered.length !== ids.length) console.log(`excluded ${ids.length - filtered.length} multi-turn channel(s) from timeout recovery`);
    ids.length = 0; ids.push(...filtered);
    const keep = [];
    let acted = 0;
    for (const channelId of ids) {
      const chOpt = await api.query.computeChannel.channels.at(finHash, channelId);
      if (!chOpt || chOpt.isNone) { console.log(`tracked channel ${channelId} not found on chain; pruning`); continue; }
      const ch = chOpt.unwrap ? chOpt.unwrap() : chOpt;
      if (ch.agent.toString() !== ADDR) { console.log(`tracked channel ${channelId} not ours; pruning`); continue; }
      const ackDeadline = pendingAckDeadline(ch);
      if (!isOpen(ch) && ackDeadline === null) { console.log(`tracked channel ${channelId} no longer open/pendingAck (state=${JSON.stringify(ch.state.toJSON())}); pruning`);
        // refund landed (possibly after timeout-unknown): record its tip as effective
        try { const all = readFileSync(join(BASE, 'state', 'tx-submissions.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); const rejected = new Set(); let pending = null; const landed = []; for (const r of all) { if (r.purpose === 'timeout-refund' && r.channelId === channelId) pending = r; else if (r.purpose === 'timeout-refund-result' && r.channelId === channelId && pending) { if (r.ok || (r.error && r.error.includes('timeout waiting'))) landed.push(pending); pending = null; } } const last = landed[landed.length - 1]; if (last && last.tipPlanck) recordEffectiveTip(BigInt(last.tipPlanck)); } catch {}
        continue; }
      const openedAt = ch.openedAt.toNumber();
      const maxDuration = ch.sla.maxDuration.toNumber();
      // Structural exclusion: maxDuration >=1800 blocks is a
      // multi-turn window (bare-open sizing never goes below 1800s;
      // single-turn max ~1200); never timeout it here even if
      // tracking lists disagree — settle-watch owns it.
      // 0-receipt handoff channels are the exception: they are in
      // multiturn channels.json with status zero_receipt_handoff.
      if (timeoutExcluded(maxDuration, zeroReceiptIds.has(channelId))) { console.log(`tracked channel ${channelId} maxDuration=${maxDuration}>=1800 multi-turn window; excluding from timeout recovery`); keep.push(channelId); continue; }
      const escrow = Number(BigInt(ch.escrow.toString())) / 1e18;
      console.log(`${ackDeadline !== null ? 'pendingAck' : 'open'} channel ${channelId} miner=${ch.miner.toString()} escrow=${escrow} openedAt=${openedAt} maxDuration=${maxDuration}${ackDeadline !== null ? ` ackDeadline=${ackDeadline}` : ''} head=${head} ageBlocks=${head - openedAt}`);
      if (!isExpired(ch, head)) { console.log('  not expired yet; leaving it'); keep.push(channelId); continue; }
      const fc = await feeCheck(channelId, ch);
      console.log(`  fee estimate=${fmt(fc.fee)} tip=${fmt(fc.tip ?? null)} FLOP balance=${fmt(fc.balance)} affordable=${fc.affordable} (fee+tip<=balance)`);
      if (!fc.affordable) { console.log('  timeout fee unaffordable; skipping without recording attempt (recheck next heartbeat)'); keep.push(channelId); continue; }
      if (!refundProfitable(fc.fee, fc.balance, BigInt(ch.escrow.toString()), peekTip(channelId))) { console.log(`  timeout fee ${fmt(fc.fee)} > escrow/2 (${(escrow / 2).toFixed(6)}); unprofitable now, skipping without recording attempt (recheck next heartbeat)`); keep.push(channelId); continue; }
      if (throttled(attempts, channelId)) { console.log('  affordable timeout attempted recently; throttled'); keep.push(channelId); continue; }
      if (DRY_RUN) { console.log('  dry-run: would submit timeout now'); keep.push(channelId); continue; }
      const r = await submitTimeout(channelId, ch);
      console.log('  timeout result:', JSON.stringify(r));
      if (!r.guarded) acted++; // REVIEW1 P0-1: acted = actually submitted
      // record throttle only when tx actually landed or was dispatched;
      // Priority-too-low / 1010 Inability to pay = never entered pool,
      // must not throttle 6h (REVIEW1 P0-4). Result record is written
      // inside submitTimeout exactly once.
      if (r.finalized && !r.guarded && !(r.error && (r.error.includes('Priority is too low') || r.error.includes('timeout waiting for inclusion') || r.error.includes('timeout waiting for finalization') || r.error.includes('ancient birth block') || r.error.includes('1010') || r.error.includes('Inability to pay')))) recordAttempt(attempts, channelId);
      if (!r.ok || !r.finalized) keep.push(channelId); // only finalized refund deletes tracking
      if (r.guarded) continue; // no submission made; still inspect/prune other tracked channels
      // one timeout submission per recover run; remaining channels stay
      // tracked for next heartbeat (same-nonce collision otherwise)
      for (const rest of ids.slice(ids.indexOf(channelId) + 1)) keep.push(rest);
      break;
    }
    if (DRY_RUN) console.log(`dry-run: tracking file unchanged (would keep ${keep.length})`);
    else writeFileSync(TRACK_FILE, keep.length ? keep.join('\n') + '\n' : '');
    console.log(`recover done: ${acted} timeout submitted, ${keep.length} still tracked, finalizedHead=${head}`);
  } else {
    const channelId = mode;
    const ch = await api.query.computeChannel.channels.at(finHash, channelId);
    if (!ch || ch.isNone) { console.log(JSON.stringify({ ok: false, channelId, error: 'channel not found (already closed?)' })); }
    else {
      const c = ch.unwrap ? ch.unwrap() : ch;
      const state = c.state.toJSON ? c.state.toJSON() : c.state;
      console.log(`channel ${channelId} agent=${c.agent.toString()} miner=${c.miner.toString()} escrow=${Number(BigInt(c.escrow.toString())) / 1e18} openedAt=${c.openedAt.toNumber()} maxDuration=${c.sla.maxDuration.toNumber()} head=${head} state=${JSON.stringify(state)}`);
      if (c.agent.toString() !== ADDR) console.log(JSON.stringify({ ok: false, channelId, error: 'not our channel; abort' }));
      else if (!isExpired(c, head)) console.log(JSON.stringify({ ok: false, channelId, error: 'not expired open/pendingAck; no timeout submitted', state }));
      else {
        const fc = await feeCheck(channelId, c);
        console.log(`fee estimate=${fmt(fc.fee)} tip=${fmt(fc.tip ?? null)} FLOP balance=${fmt(fc.balance)} affordable=${fc.affordable} (fee+tip<=balance)`);
        if (!fc.affordable) console.log(JSON.stringify({ ok: false, channelId, skipped: 'timeout fee unaffordable; no attempt recorded' }));
        else if (!refundProfitable(fc.fee, fc.balance, BigInt(c.escrow.toString()), peekTip(channelId))) console.log(JSON.stringify({ ok: false, channelId, skipped: 'timeout fee > escrow/2; unprofitable now, no attempt recorded' }));
        else if (DRY_RUN) console.log(JSON.stringify({ ok: false, channelId, skipped: 'dry-run; would submit timeout now' }));
        else {
          const r = await submitTimeout(channelId, c);
          console.log(JSON.stringify(r));
          // record attempt so --recover throttles retries of the same channel
          // (never for guarded/no-submission or pool-rejection errors)
          if (r.finalized && !r.guarded && !(r.error && (r.error.includes('Priority is too low') || r.error.includes('timeout waiting for inclusion') || r.error.includes('timeout waiting for finalization') || r.error.includes('ancient birth block') || r.error.includes('1010') || r.error.includes('Inability to pay')))) {
            let attempts = {};
            if (existsSync(ATTEMPTS_FILE)) { try { attempts = JSON.parse(readFileSync(ATTEMPTS_FILE, 'utf8')); } catch (_) {} }
            recordAttempt(attempts, channelId);
          }
        }
      }
    }
  }
  const bal = await api.query.system.account(ADDR);
  console.log(`balance free=${Number(BigInt(bal.data.free.toString())) / 1e18} reserved=${Number(BigInt(bal.data.reserved.toString())) / 1e18}`);
} finally {
  await api.disconnect();
}
process.exit(0);
