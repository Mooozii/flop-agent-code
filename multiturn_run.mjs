// multiturn_run.mjs — FLOP Testnet multi-turn Batch B (2026-12-28).
// 100x surplus, pure cooperative settlement: escrow 1.0 hard cap, no
// topUp (max=min=budget=1.0, beforeSpend refuses topUp), parallel
// fixed 1 in multi-process mode (wallet spend.lock). MIN_BALANCE 15
// + survival floor gate non-unlock
// spend.
// spend. Fee gate 100x (maxFeeMultiplierRaw 100n*10n**18n).
// settle-watch paymentInfo hard gate: forceSettle+finalize estimated
// fees >1.5 FLOP => never auto-submit, ALERT + keep journal claim.
// 15-turn prefill engine (v2): Turn0 warmup max64, Turn1 long corpus
// (~112k chars) analysis, Turns2-14 follow-ups, /no_think,
// max_tokens 256, sliding context within max_model_len-2500.
// Multi-turn channels never enter state/open-channels.txt except
// 0-receipt handoff; channel_timeout excludes maxDuration >=1800
// structurally (zero-receipt handoff exempt). Bare openChannel only:
// no indexerUrl, offers/requestOffer disabled on the wrapped runtime,
// enclaveKey pinned from info-proof — no shared-mailbox offer, no
// OfferNonceUsed. minerFetch: unsigned 401 (handshake) passes through
// untouched; signed 401/503/429 re-sign via signSessionRequest with a
// fresh challenge, route-capped retry windows (open/close 45s,
// ack/checkpoint 120s, other 20s; /session/close 503 passes to SDK
// retire()), abort-aware. Open tx era shortened 64->32 at signing
// (MT_TX_ERA_BLOCKS=16|32|64, 0 disables; tip unchanged, SDK
// SPEND_ERA_PERIOD stays 64n) + patient submitter tracks unconfirmed
// sends at finality through the era: late success continues, proven
// dead is zero-spend and never tracked as opened. journal.putChannel
// capture lands channelId/endBlock in channels.json at opening/open;
// channelId with turns<2 on error => zero_receipt_handoff, exit, no
// retry, never failed_preopen. SpendingFrozen/Unconfirmed breaks the
// attempt loop; --watch reconciles era-expired unresolved spends
// (raw block scan fallback on State already discarded). Turn>=1
// allowance guard keeps completed turns. Finalized head/state only
// for expiry decisions.
// Modes: --check | --dry-run (no enabled needed, never launches) |
// --session <id> | --watch. Single identity, Testnet only.
// Launch single-instance: non-dry --check holds state/multiturn/
// check.lock for decide+launch and rechecks slots before spawning;
// --session aborts pre-open if an earlier session already fills the
// parallel slot. Heartbeat and hook --check can never both launch.
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, openSync, readdirSync, unlinkSync, renameSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Keyring } from "./local/node_modules/@polkadot/keyring/index.js";
import { cryptoWaitReady, blake2AsHex } from "./local/node_modules/@polkadot/util-crypto/index.js";
import * as sdk from "./local/node_modules/@flop-labs/sdk/dist/index.js";
import { withTxLock } from "./local/tx_lock.mjs";
import { connectSdkClient, connectApi } from "./local/rpc_failover.mjs";
import { buildPool, probeInfo, FLOPSCAN_UA } from "./local/multiturn_pool.mjs";
import {
  makeMinerFetch, hexToU8a, normalizeEnclaveKeyHex, createOpenGuard,
  captureChannelRecord, isFrozenOrUnconfirmed, isBudgetOrAllowance,
  allowanceGuardDecision, expiredUnresolvedSpends, rawTxOutcomeDecision,
  parseMtTxEraBlocks, shorterEraDecision, makePatientSubmitter,
  makeTrackOutcome, rawBlockTxFound, slotLimitFor, MAX_PARALLEL,
  hasReserveEntry, buildCoopClaim, coopCloseAccepted, validChallenge,
  reportChannelClosed, estTokens, assembleCorpus, buildTurnMessages,
  slowTurnDecision, settleableGn, unlockEscrowCap, pickUnlockEscrow,
} from "./local/multiturn_helpers.mjs";

const cc = sdk.computeChannel;
const BASE = process.env.FLOP_BASE || dirname(fileURLToPath(import.meta.url));
const MT = `${BASE}/state/multiturn`;
const MODEL = "qwen/qwen3-14b";
const ESCROW = 1_000_000_000_000_000_000n; // exactly 1.0 FLOP in planck
const MT_WINDOW_DESIRED_SECS = 6000, MT_WINDOW_MIN_SECS = 1800;
const TURNS = 15; // Turn0 warmup + Turn1 corpus + Turns2-14 follow-ups (never >15: Turn16+ extra sampling)
const FEE_GATE_X = 100, MIN_BALANCE = 15;
const SETTLE_FEE_GATE = 1.5; // forceSettle+finalize paymentInfo sum cap
const GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
mkdirSync(`${MT}/logs`, { recursive: true, mode: 0o700 });
const log = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o }, (_, v) => typeof v === "bigint" ? v.toString() : v));
const alert = (msg) => { appendFileSync(`${MT}/ALERT.txt`, `${new Date().toISOString()} ${msg}\n`); log({ event: "ALERT", msg }); };
const readJson = (p, dflt) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return dflt; } };
// Atomic replace: concurrent readers (heartbeat/hook --check, --watch,
// --session) must never see a torn channels.json and read active=0.
const writeJson = (p, v) => {
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(v, (_, x) => typeof x === "bigint" ? x.toString() : x, 2), { mode: 0o600 });
  renameSync(tmp, p);
};
const channels = () => readJson(`${MT}/channels.json`, []);
const saveChannels = (c) => writeJson(`${MT}/channels.json`, c);
const ramp = () => readJson(`${MT}/ramp.json`, { streak: 0, voucherStreak: 0, paused: false, pauseReason: null });
const saveRamp = (r) => writeJson(`${MT}/ramp.json`, { ...r, updatedAt: new Date().toISOString() });
const ACTIVE = ["running", "awaiting_settle", "force_settled", "closed_unconfirmed"];
const pidAlive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === "EPERM"; } // exists, not ours to signal
};

// Single-instance launch lock (2026-12-28 race): heartbeat daily_run
// and the hook both ran --check ~18s apart; each read active=0 before
// the ~40s pool build, then both launched, breaching parallel 1.
// --check (non-dry) now holds state/multiturn/check.lock exclusively
// for the whole decide+launch, and re-reads activeCount immediately
// before spawning. A second --check whose lock attempt fails launches
// nothing. Stale lock (holder pid dead) is stolen once; release only
// deletes our own pid+ts lock. --session additionally aborts pre-open
// if an earlier-started session is already running (defense in depth
// if two spawns ever slip through).
const CHECK_LOCK = `${MT}/check.lock`;
function acquireCheckLock() {
  const myTs = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(CHECK_LOCK, JSON.stringify({ pid: process.pid, ts: myTs, purpose: "multiturn-check" }), { flag: "wx", mode: 0o600 });
      return { pid: process.pid, ts: myTs };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let cur = null, stale = false;
      try { cur = JSON.parse(readFileSync(CHECK_LOCK, "utf8")); stale = !pidAlive(cur.pid); }
      catch { try { stale = Date.now() - statSync(CHECK_LOCK).mtimeMs > 60000; } catch { stale = true; } }
      if (stale && attempt === 0) { try { unlinkSync(CHECK_LOCK); } catch {} continue; }
      return { heldBy: cur };
    }
  }
  return { heldBy: null };
}
function releaseCheckLock(lock) {
  if (!lock || lock.heldBy !== undefined) return;
  try {
    const cur = JSON.parse(readFileSync(CHECK_LOCK, "utf8"));
    if (cur.pid === lock.pid && cur.ts === lock.ts) unlinkSync(CHECK_LOCK);
  } catch {}
}
// Stale running records: recorded pid dead + no channel + age>120s can
// never settle or spend; mark failed_preopen so they stop occupying
// the parallel slot for 3h. Channel-bearing records are left to
// --watch. Caller must hold check.lock (or be the session itself).
function cleanStaleRunning() {
  const all = channels(); let changed = 0;
  for (const c of all) {
    if (c.status === "running" && !c.channelId && c.pid && !pidAlive(c.pid) && Date.now() - Date.parse(c.startedAt) > 120e3) {
      c.status = "failed_preopen";
      c.note = `stale running cleaned: pid ${c.pid} dead, no channel opened`;
      changed++;
      log({ event: "stale_running_cleaned", id: c.id, pid: c.pid });
    }
  }
  if (changed) saveChannels(all);
  return changed;
}

// Tip: effective landed tip wins; absent + multiplier>=70x => 0.10
// default (newcomer without refund history must not fall back to
// 0.03 at 100x); below 70x 0.03. tippedApi Proxy injects tip+era32
// into signAndSend and tip-only into signAsync (LongSession.open ->
// prepare() -> signMortal() -> tx.signAsync(); signAsync era is owned
// by signMortal SPEND_ERA_PERIOD=64n, never override to 32 which
// collides with LOCAL_DELEGATE_ERA_PERIOD delegate validation).
let effectiveTip = null;
try { const et = JSON.parse(readFileSync(`${BASE}/state/effective-tip.json`, "utf8")); if (et.tipPlanck) effectiveTip = BigInt(et.tipPlanck); } catch {}
function tipPlanckFor(multX) {
  if (effectiveTip) return effectiveTip;
  return multX >= 70 ? 100000000000000000n : 30000000000000000n;
}
function setTipEnv(multX) { process.env.FLOP_TIP_PLANCK = tipPlanckFor(multX).toString(); process.env.FLOP_ERA_BLOCKS = "32"; }
const signedEraOf = new Map(); // txHash -> era period actually signed
function tippedApi(api, multX) {
  const tip = tipPlanckFor(multX);
  const targetEra = parseMtTxEraBlocks(process.env.MT_TX_ERA_BLOCKS);
  const wrapExtrinsic = (ext) => new Proxy(ext, {
    get(t, prop, recv) {
      const v = Reflect.get(t, prop, t);
      if (prop === "signAsync" && typeof v === "function") {
        return async (...args) => {
          // signAsync(pair[, opts]) | signAsync(addr, {signer, nonce, era, blockHash})
          // Inject tip; shorten a mortal era in place when safe
          // (same birth, target divides period, head lag < target/4).
          // SDK SPEND_ERA_PERIOD stays 64n so the LOCAL_DELEGATE
          // tip===0 validation never sees our tipped spend; only the
          // signed extrinsic era changes, tip/nonce/blockHash kept.
          const optsIdx = args.findIndex((a) => a && typeof a === "object" && !a.address && !a.publicKey);
          if (optsIdx >= 0) { if (args[optsIdx].tip === undefined) args[optsIdx] = { ...args[optsIdx], tip }; }
          else args.push({ tip });
          // Shallow-copy opts before touching era: never mutate the
          // caller's options object.
          const oi = optsIdx >= 0 ? optsIdx : args.length - 1;
          args[oi] = { ...args[oi] };
          const opts = args[oi];
          let shortened = null;
          try {
            const era = opts?.era;
            if (targetEra > 0 && era?.isMortalEra && opts.blockHash) {
              const mortal = era.asMortalEra;
              const period = Number(mortal.period.toString()), phase = Number(mortal.phase.toString());
              if (period > targetEra && period % targetEra === 0) {
                const [birthHeader, headHeader] = await Promise.all([
                  api.rpc.chain.getHeader(opts.blockHash), api.rpc.chain.getHeader(),
                ]);
                const birth = birthHeader.number.toNumber(), head = headHeader.number.toNumber();
                shortened = shorterEraDecision({ period, phase, targetEra, birth, head });
                if (shortened) {
                  opts.era = api.registry.createType("ExtrinsicEra", { current: birth, period: shortened });
                  log({ event: "era_shortened", period, targetEra: shortened, birth, head });
                } else {
                  log({ event: "era_shorten_skipped", period, targetEra, birth, head });
                }
              }
            }
          } catch (e) {
            shortened = null;
            log({ event: "era_shorten_error", error: String(e.message || e).slice(0, 200) });
          }
          const out = await v.apply(t, args);
          if (shortened) signedEraOf.set(t.hash.toHex(), shortened);
          return out;
        };
      }
      if (prop === "signAndSend" && typeof v === "function") {
        return (...args) => {
          // signAndSend(pair[, opts], cb) | signAndSend(addr, {signer}, cb)
          const optsIdx = args.findIndex((a) => a && typeof a === "object" && !a.address && !a.publicKey && ("signer" in a || "tip" in a || "era" in a || "nonce" in a));
          if (optsIdx >= 0) args[optsIdx] = { tip, era: 32, ...args[optsIdx], tip: args[optsIdx].tip ?? tip, era: args[optsIdx].era ?? 32 };
          else if (args.length >= 2 && typeof args[args.length - 1] === "function") args.splice(args.length - 1, 0, { tip, era: 32 });
          else args.push({ tip, era: 32 });
          return v.apply(t, args);
        };
      }
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  const wrapSection = (sec) => new Proxy(sec, {
    get(t, prop) {
      const v = Reflect.get(t, prop, t);
      if (typeof v === "function") return (...args) => wrapExtrinsic(v.apply(t, args));
      return v;
    },
  });
  return new Proxy(api, {
    get(t, prop) {
      if (prop === "tx") {
        const tx = Reflect.get(t, prop, t);
        return new Proxy(tx, { get(tt, p) { const s = Reflect.get(tt, p, tt); return s && typeof s === "object" ? wrapSection(s) : s; } });
      }
      const v = Reflect.get(t, prop, t);
      if (typeof v !== "function") return v;
      // api.rpc / api.tx are functions carrying section props
      // (rpc.chain, rpc.state, ...); a bare bind() drops them and
      // SDK finalizedView() dies on api.rpc.chain.getFinalizedHead.
      const bound = v.bind(t);
      for (const k of Object.keys(v)) bound[k] = v[k];
      return bound;
    },
  });
}

// Patient submitter: track an unconfirmed open at finality through
// its era (SDK finalizedView/finalizedTransactionOutcome, polled per
// finalized block) instead of abandoning it ambiguous. Definite
// outcomes throw FinalizedTransactionError so the spend journal
// resolves failed (unfreezes); dead additionally carries
// code OPEN_TX_DEAD + zeroSpend for the session catch.
function patientSubmitter(inner, api) {
  return makePatientSubmitter(inner, {
    signedEraOf, log,
    trackOutcome: makeTrackOutcome({
      log,
      finalizedView: () => cc.finalizedView(api),
      finalizedOutcome: (view, tx, accepts) => cc.finalizedTransactionOutcome(api, view, tx, accepts),
    }),
    makeFailedError: (prepared, outcome) => new sdk.FinalizedTransactionError(
      `open transaction finalized failed in ${outcome.blockHash}`, prepared.txHash, outcome.blockHash, prepared.signer, null),
    makeDeadError: (prepared) => Object.assign(new sdk.FinalizedTransactionError(
      "open transaction dead: era expired unincluded (zero spend, channel never opened)",
      prepared.txHash, null, prepared.signer, null), { code: "OPEN_TX_DEAD", zeroSpend: true }),
  });
}
async function connect() {
  await cryptoWaitReady();
  const pw = readFileSync(`${BASE}/identity/password.txt`, "utf8").trim();
  const ks = JSON.parse(readFileSync(`${BASE}/identity/keystore.json`, "utf8"));
  const pair = new Keyring({ type: ks.encoding?.content?.[1] ?? "ed25519", ss58Format: 42 }).addFromJson(ks);
  pair.decodePkcs8(pw);
  const { client, endpoint } = await connectSdkClient(sdk, pair, { onSkip: (ep, e) => log({ event: "rpc_skip", endpoint: ep, error: String(e && e.message || e).slice(0, 160) }) });
  log({ event: "rpc_endpoint", endpoint, genesisVerified: true });
  return { pair, client, api: client.api };
}
async function chainFacts(api, addr) {
  const finHash = await api.rpc.chain.getFinalizedHead();
  const [mult, acct, header] = await Promise.all([
    api.query.transactionPayment.nextFeeMultiplier(),
    api.query.system.account(addr),
    api.rpc.chain.getHeader(finHash),
  ]);
  return { multX: Number(BigInt(mult.toString())) / 1e18, balance: Number(BigInt(acct.data.free.toString())) / 1e18, head: header.number.toNumber(), finHash };
}
async function voucherBalance(api, addr) {
  try {
    // Agent voucher asset id from ledger instruments (id may change,
    // never hardcode); fallback: scan assets.account for our entries.
    let assetId = null;
    try {
      const inst = await api.query.ledger.instruments.entries();
      for (const [key, val] of inst) {
        const v = val.unwrap ? val.unwrap() : val;
        const j = v.toJSON ? v.toJSON() : v;
        if (JSON.stringify(j).includes("Agent")) { assetId = key.args[0]; break; }
      }
    } catch {}
    if (assetId !== null && api.query.assets?.account) {
      const acc = await api.query.assets.account(assetId, addr);
      if (acc?.isSome) return acc.unwrap().balance.toString();
      return "0";
    }
    if (!api.query.assets?.account) return null;
    const entries = await api.query.assets.account.entries();
    let total = 0n, found = false;
    for (const [key, val] of entries) {
      const args = key.args?.map((a) => a.toString()) || [];
      if (args.includes(addr)) { total += BigInt(val.unwrap ? val.unwrap().balance.toString() : val.balance.toString()); found = true; }
    }
    return found ? total.toString() : null;
  } catch { return null; }
}
function tipFlop(multX) { return Number(tipPlanckFor(multX)) / 1e18; }
function openFeeEst(f) { return f.multX * 0.0119; }
function projectedAfterOpen(f) { return f.balance - 1.0 - openFeeEst(f) - tipFlop(f.multX) - 0.02; }
function survivalFloor(f) { return 2 * (0.55 + openFeeEst(f) + tipFlop(f.multX)) + 0.25; }
function reserveOk(f) { return projectedAfterOpen(f) >= survivalFloor(f); }
function slotLimit(balance) {
  // Fixed parallel 1 in multi-process mode: SDK FileSpendJournal
  // holds the wallet-global spend.lock until sess.close(), a second
  // --session subprocess would always JOURNAL_LOCKED. Streak keeps
  // recording validation, it no longer raises parallelism.
  return slotLimitFor({ paused: ramp().paused, balance, minBalance: MIN_BALANCE });
}
function activeCount() {
  return channels().filter((c) => {
    if (!ACTIVE.includes(c.status)) return false;
    if (c.status !== "running") return true;
    if (pidAlive(c.pid)) return true;
    // Recorded pid dead + no channel + >120s: stale, occupies no slot.
    // Pid unknown (launcher died before recording) stays fail-closed 3h.
    if (c.pid && !c.channelId) return Date.now() - Date.parse(c.startedAt) < 120e3;
    return Date.now() - Date.parse(c.startedAt) < 3 * 3600e3;
  }).length;
}
const poolRow = (c) => ({
  miner: c.miner, operator: c.operator, endpoint: c.endpoint, cap: c.cap, freePlaces: c.freePlaces,
  coopRate: c.coopRate, closed: c.closed, subsetRate: c.subsetRate, subsetClosed: c.subsetClosed,
  kiyoSuccess: c.kiyoSuccess, kiyoN: c.kiyoN, typicalGn: c.typicalGn, minEscrow: c.minEscrow, source: c.source, catalogAdmitted: c.catalogAdmitted ?? null, enclaveKey: c.enclaveKey ?? null, gateReasons: c.gateReasons,
});

// Bare-open escrow floor (SDK planPurchase, no signed offer):
//   floor = reservedRate * windowBlocks * unconsentedReservationTariff
// At windowSeconds=14400 (blockMs=1000 => 14400 blocks) that floor was
// 2.7-5.7 FLOP for pool miners, so every open died pre-signing with
// "opening escrow ... exceeds maxChannelPlanck" (zero burn, but no
// channel ever opened). ESCROW itself was already exactly 1e18.
// Fix: size the window per miner from live chain constants so the
// bare floor can never exceed ESCROW: windowBlocks <=
// ESCROW/(rate*tariff). Signed-offer opens use minEscrow<=ESCROW and
// are unaffected. Rate too high to fit MT_WINDOW_MIN_SECS => skip the
// candidate pre-open, zero burn, next miner.
async function escrowWindowPlan(api, miner, fallbackRate, opts = {}) {
  const desiredSecs = opts.desiredSecs ?? MT_WINDOW_DESIRED_SECS;
  const minSecs = opts.minSecs ?? MT_WINDOW_MIN_SECS;
  const minSettleable = opts.minSettleableGn ?? 10_000_000n;
  const escrowCapPlanck = opts.escrowPlanck ?? ESCROW;
  const finHash = await api.rpc.chain.getFinalizedHead();
  const at = await api.at(finHash);
  const tariff = BigInt(at.consts.computeChannel.unconsentedReservationTariff.toString());
  const maxUnconsentedBlocks = BigInt(at.consts.computeChannel.maxUnconsentedSessionBlocks.toString());
  const blockMs = BigInt(at.consts.babe.expectedBlockTime.toString());
  let rate = null;
  try {
    const capacity = await cc.readMinerCapacity(api, miner, finHash);
    if (capacity) rate = capacity.rate < capacity.cap ? capacity.rate : capacity.cap;
  } catch {}
  if (!rate || rate <= 0n) rate = fallbackRate ? BigInt(Math.floor(fallbackRate)) : null;
  if (!rate || rate <= 0n || tariff <= 0n) throw new Error("escrow window: no live rate/tariff to size bare-open floor");
  const maxBlocksByEscrow = escrowCapPlanck / (rate * tariff);
  const desiredBlocks = (BigInt(desiredSecs) * 1000n + blockMs - 1n) / blockMs;
  let windowBlocks = desiredBlocks;
  if (windowBlocks > maxUnconsentedBlocks) windowBlocks = maxUnconsentedBlocks;
  if (windowBlocks > maxBlocksByEscrow) windowBlocks = maxBlocksByEscrow;
  const windowSeconds = Number(windowBlocks * blockMs / 1000n);
  const floorPlanck = rate * windowBlocks * tariff;
  let allowRate = rate;
  try {
    const bc = await api.query.hwCalibration.benchmarkBurstCaps.at(finHash, miner);
    const v = bc?.isSome ? bc.unwrap() : bc;
    const cap = v?.capGflopsPerSec ? BigInt(v.capGflopsPerSec.toString()) : null;
    if (cap && cap > 0n && cap < allowRate) allowRate = cap;
  } catch {}
  const settleable = settleableGn(allowRate, windowBlocks);
  const plan = { miner, rate: rate.toString(), tariff: tariff.toString(), windowBlocks: windowBlocks.toString(), windowSeconds, floorPlanck: floorPlanck.toString(), escrowPlanck: escrowCapPlanck.toString(), allowRate: allowRate.toString(), settleableGn: settleable.toString() };
  if (floorPlanck > escrowCapPlanck) throw new Error(`escrow window floor ${floorPlanck} exceeds escrow ${escrowCapPlanck}`);
  if (windowSeconds < minSecs) throw new Error(`escrow window ${windowSeconds}s < ${minSecs}s at rate ${rate} (bare floor would exceed escrow); skipping miner`);
  if (settleable < minSettleable) throw new Error(`settleableGn ${settleable} < ${minSettleable} at allowRate ${allowRate} window ${windowBlocks}; skipping miner pre-open`);
  return plan;
}

// Pool prefilter bound: highest reserved rate whose bare-open floor
// still fits ESCROW in the minimum window. cap>bound miners are
// skipped by buildPool (nearMiss) instead of failing every session
// pre-open with escrow window <1800s.
async function maxEscrowRate(api, { minSecs = MT_WINDOW_MIN_SECS, escrowPlanck = ESCROW } = {}) {
  try {
    const finHash = await api.rpc.chain.getFinalizedHead();
    const at = await api.at(finHash);
    const tariff = BigInt(at.consts.computeChannel.unconsentedReservationTariff.toString());
    const blockMs = BigInt(at.consts.babe.expectedBlockTime.toString());
    if (tariff <= 0n || blockMs <= 0n) return null;
    const minBlocks = (BigInt(minSecs) * 1000n + blockMs - 1n) / blockMs;
    return Number(escrowPlanck / (minBlocks * tariff));
  } catch { return null; }
}

// ---------- --check / --dry-run ----------
async function check(dry) {
  if (dry) return checkInner(true); // dry-run never launches, no lock
  const lock = acquireCheckLock();
  if (lock.heldBy !== undefined) {
    log({ event: "check_skip", reason: `another multiturn --check holds launch lock (pid ${lock.heldBy?.pid ?? "?"}); not launching` });
    return;
  }
  try { cleanStaleRunning(); return await checkInner(false); }
  finally { releaseCheckLock(lock); }
}
async function checkInner(dry) {
  if (!dry && !existsSync(`${MT}/enabled`)) { log({ event: "check_skip", reason: "multiturn not enabled (no state/multiturn/enabled)" }); return; }
  const r = ramp();
  if (r.paused && !dry) { log({ event: "check_skip", reason: "ramp paused", pauseReason: r.pauseReason }); return; }
  const { pair, client, api } = await connect();
  try {
    const f = await chainFacts(api, pair.address);
    setTipEnv(f.multX);
    const lim = slotLimit(f.balance), act = activeCount();
    log({ event: "check", multX: f.multX, balance: f.balance, head: f.head, streak: r.streak, voucherStreak: r.voucherStreak ?? 0, slotLimit: lim, active: act, dry, enabled: existsSync(`${MT}/enabled`) });
    // Early exit BEFORE buildPool (non-dry only): when fee/balance/
    // reserve/slots already forbid launching, never probe miners.
    // Probing dozens of miner domains every heartbeat only pops
    // domain-approval prompts and burns ~40s for a certain skip.
    // Dry-run keeps full pool diagnostics. Gates unchanged.
    if (!dry) {
      if (f.multX > FEE_GATE_X) { log({ event: "check_skip", reason: `fee gate: multiplier ${f.multX}x > ${FEE_GATE_X}x (early, no pool probe)` }); return; }
      if (f.balance < MIN_BALANCE) { log({ event: "check_skip", reason: `balance ${f.balance} <${MIN_BALANCE} (early, no pool probe)` }); return; }
      if (!reserveOk(f)) { log({ event: "check_skip", reason: `survival floor ${survivalFloor(f).toFixed(4)} would break: projected ${projectedAfterOpen(f).toFixed(4)} (early, no pool probe)` }); return; }
      if (act >= lim) { log({ event: "check_skip", reason: `slots full ${act}/${lim} (early, no pool probe)` }); return; }
    }
    const { pool, nearMiss, funnel } = await buildPool({ log, exclude: new Set(channels().filter((c) => ACTIVE.includes(c.status)).map((c) => c.miner)), maxEscrowRate: await maxEscrowRate(api) });
    log({ event: "pool_funnel", ...funnel });
    log({ event: "pool_top10", candidates: pool.slice(0, 10).map(poolRow) });
    if (nearMiss.length) log({ event: "pool_near_miss_top10", candidates: nearMiss.slice(0, 10).map(poolRow) });
    if (dry) {
      // Read-only diagnostics even when gates empty the pool: escrow
      // window + enclaveKey for gated candidates, else near-miss
      // candidates that fit the escrow-window rate bound.
      // nearMiss candidates are no longer probed (probe runs only on
      // gated head, early-stop), so they carry no enclaveKey; the
      // escrow-window diagnostic itself needs only miner+cap.
      const diag = pool.length ? pool.slice(0, 3)
        : nearMiss.filter((c) => !funnel.maxEscrowRate || (c.cap ?? 0) <= funnel.maxEscrowRate).slice(0, 3);
      for (const c of diag) {
        try { log({ event: "escrow_plan_dry_run", source: pool.length ? "gated" : "nearMiss-diagnostic", enclaveKey: c.enclaveKey ?? null, ...(await escrowWindowPlan(api, c.miner, c.cap)) }); }
        catch (e) { log({ event: "escrow_plan_dry_run_skip", miner: c.miner, enclaveKey: c.enclaveKey ?? null, error: String(e.message || e).slice(0, 300) }); }
      }
      log({ event: "dry_run_no_launch", gated: pool.length, nearMiss: nearMiss.length });
      return;
    }
    // fee/balance/reserve/slot gates already enforced pre-buildPool.
    if (!pool.length) { log({ event: "check_skip", reason: "dynamic pool empty after hard gates (see pool_near_miss_top10)" }); return; }
    log({ event: "check_ok", miner: pool[0].miner, endpoint: pool[0].endpoint, cap: pool[0].cap, operator: pool[0].operator, enclaveKey: pool[0].enclaveKey ?? null });
    // Re-verify slots under the launch lock immediately before
    // spawning: pool build takes ~40s, another launcher/session may
    // have claimed the parallel slot meanwhile (2026-12-28 race).
    const act2 = activeCount(), lim2 = slotLimit(f.balance);
    if (act2 >= lim2) { log({ event: "check_skip", reason: `slots full at launch recheck ${act2}/${lim2}; not launching` }); return; }
    if (channels().some((c) => ACTIVE.includes(c.status) && c.miner === pool[0].miner && pidAlive(c.pid))) {
      log({ event: "check_skip", reason: "pool[0] miner already has a running session; not launching" }); return;
    }
    const id = `mt-${Date.now()}`;
    const rec = { id, channelId: null, miner: pool[0].miner, endpoint: pool[0].endpoint, status: "running", startedAt: new Date().toISOString(), turnsDone: 0, totalGn: "0", journalDir: `${MT}/journal-${id}`, pid: null, voucherBefore: await voucherBalance(api, pair.address) };
    const all = channels(); all.push(rec); saveChannels(all);
    const out = openSync(`${MT}/logs/${id}.log`, "a");
    const child = spawn(process.execPath, [`${BASE}/multiturn_run.mjs`, "--session", id], { detached: true, stdio: ["ignore", out, out] });
    rec.pid = child.pid; saveChannels(all);
    child.unref();
    log({ event: "launched", id, pid: child.pid, miner: rec.miner, endpoint: rec.endpoint });
  } finally { await client.disconnect().catch(() => {}); }
}

// ---------- corpora / prompts ----------
const CORPORA = readJson(`${BASE}/local/multiturn_corpora.json`, []);
function nextCorpus() {
  const idxFile = `${MT}/corpus-index.json`;
  const cur = readJson(idxFile, { next: 0 });
  const i = CORPORA.length ? cur.next % CORPORA.length : 0;
  writeJson(idxFile, { next: i + 1 });
  // assemble >=112k chars (~28-31k tokens), cap 120k, rotating texts
  return assembleCorpus(CORPORA, i);
}
const FOLLOWUPS = [
  "Identify the three most important causal mechanisms in the text and explain how they interact, citing specific details.",
  "Contrast two competing interpretations or models mentioned or implied by the text; which evidence discriminates between them?",
  "Trace the historical development: what changed, when, and what measurement or event forced the change?",
  "Quantify the key magnitudes: orders of magnitude, rates, and timescales, and check them for internal consistency.",
  "What are the main failure modes, edge cases, or exceptions, and how do practitioners handle them?",
  "Connect this topic to a neighboring field: what concepts transfer, and where does the analogy break?",
  "Design an experiment or observation that would test the central claim; state predictions for each outcome.",
  "Summarize the open problems ranked by importance, with what a solution would unlock.",
  "Re-derive the central result from first principles in outline, naming every assumption.",
  "What would a skeptical expert challenge first, and how strong is the reply from the text?",
  "Give a final synthesis: the five ideas to retain, each with its strongest supporting evidence from the text.",
  "Map the dependency graph: which results in the text collapse if one key assumption or measurement is wrong?",
  "Translate the central mechanism into a concrete numerical example end-to-end, showing every intermediate quantity.",
  "What has changed most recently in this field according to the text, and what would the next decisive measurement look like?",
];
const cleanText = (s) => String(s || "")
  .replace(/<think>[\s\S]*?<\/think>/gi, "")
  .split("\n").filter((line, i, a) => line.trim() === "" || a.indexOf(line) === i).join("\n").trim();

// minerFetch: unsigned requests (incl. the 401 handshake that hands
// back x-flop-session-challenge) pass through untouched. Signed
// requests (x-flop-challenge present) retry 401/503/429 only by
// re-signing with signSessionRequest(key, channelId, method,
// pathname, body, freshChallenge) — captured from the wrapped
// rt.connect — inside route-capped windows, abort-aware. See
// local/multiturn_helpers.mjs makeMinerFetch + its HTTP test.
function minerFetch(endpoint, captured) {
  return makeMinerFetch(endpoint, captured, {
    signSessionRequest: cc.signSessionRequest, log, userAgent: FLOPSCAN_UA,
  });
}
// Append to the ordinary timeout list once (0-receipt handoff only).
function appendOpenChannel(channelId) {
  const file = `${BASE}/state/open-channels.txt`;
  let cur = "";
  try { cur = readFileSync(file, "utf8"); } catch {}
  if (!cur.split("\n").map((x) => x.trim()).includes(channelId)) {
    appendFileSync(file, channelId + "\n");
  }
}

// ---------- --session ----------
async function session(id) {
  const all = channels(); const rec = all.find((c) => c.id === id);
  if (!rec) { log({ event: "session_error", id, message: "record not found" }); process.exit(2); }
  const save = () => saveChannels(all);
  // Single-instance guard: if an earlier-started session is already
  // running and slots (parallel 1 until ramp 2) are full, abort
  // pre-open zero-burn instead of breaching parallel. Earlier wins,
  // so two simultaneous spawns cannot both abort or both spend.
  {
    const r = ramp();
    const lim = MAX_PARALLEL; // fixed 1: wallet spend.lock, see slotLimit
    const earlier = all.filter((c) => c.id !== id && c.status === "running" && pidAlive(c.pid)
      && (Date.parse(c.startedAt) < Date.parse(rec.startedAt)
        || (Date.parse(c.startedAt) === Date.parse(rec.startedAt) && c.id < id)));
    if (earlier.length >= lim) {
      rec.status = "failed_preopen";
      rec.note = `aborted pre-open: ${earlier.length} earlier multiturn session(s) already running (pid ${earlier.map((c) => c.pid).join(",")}), parallel ${lim}`;
      save();
      log({ event: "session_abort_duplicate", id, earlier: earlier.map((c) => c.id), parallel: lim });
      return;
    }
    rec.pid = process.pid; save();
  }
  const { pair, client, api } = await connect();
  try {
    const f = await chainFacts(api, pair.address);
    setTipEnv(f.multX);
    log({ event: "session_start", id, multX: f.multX, balance: f.balance });
    if (f.multX > FEE_GATE_X) { rec.status = "failed_preopen"; rec.note = `fee gate ${f.multX}x`; save(); return; }
    if (f.balance < MIN_BALANCE) { rec.status = "failed_preopen"; rec.note = `balance ${f.balance} <${MIN_BALANCE}`; save(); return; }
    if (!reserveOk(f)) { rec.status = "failed_preopen"; rec.note = `survival floor ${survivalFloor(f).toFixed(4)} would break`; save(); return; }
    const { pool } = await buildPool({ log, exclude: new Set(), maxEscrowRate: await maxEscrowRate(api) });
    // Candidates come only from the gated pool (live-catalog
    // admission checked there); never fall back to the recorded
    // miner unchecked. Recorded miner first only if still gated.
    const recEntry = rec.miner ? pool.find((c) => c.miner === rec.miner) : null;
    const candidates = recEntry ? [recEntry, ...pool.filter((c) => c.miner !== rec.miner)] : pool;
    const catalog0 = await cc.fetchCatalog("https://gateway.testnet.flop.network", fetch);
    const entry0 = catalog0.find((c) => c.id === MODEL);
    if (!entry0) throw new Error("model not in catalog");
    const maxModelLen = entry0.contextLength || entry0["x-flop"]?.serving_profile?.max_model_len || entry0.context_length || 40960;
    if (!candidates.length) { rec.status = "failed_preopen"; rec.note = "dynamic pool empty"; save(); return; }
    const corpus = nextCorpus();
    rec.corpus = corpus.title; save();
    let lastErr = null;
    let curMultX = f.multX;
    const openGuard = createOpenGuard(); // one session, never a 2nd channel
    // pre-open skips (catalog/escrow-window) are zero-burn, up to 6 candidates
    for (let attempt = 1; attempt <= Math.min(6, candidates.length); attempt++) {
      if (attempt > 1) {
        const f2 = await chainFacts(api, pair.address);
        curMultX = f2.multX;
        setTipEnv(f2.multX);
        if (f2.multX > FEE_GATE_X || f2.balance < MIN_BALANCE || !reserveOk(f2)) { lastErr = new Error("gate recheck failed before attempt " + attempt); break; }
      }
      const { miner, endpoint } = candidates[attempt - 1];
      rec.miner = miner; rec.endpoint = endpoint; save();
      let sess = null, journal = null;
      try {
        // Price rows expire ~2min and admission churns: refetch the
        // live catalog per attempt and enforce the effective
        // window; non-admitted => throw pre-open, zero burn, next.
        const catalog = await cc.fetchCatalog("https://gateway.testnet.flop.network", fetch);
        const entry = catalog.find((c) => c.id === MODEL);
        if (!entry) throw new Error("model not in catalog");
        const model = cc.directModelFromCatalog(entry, miner, Date.now());
        const head = await api.rpc.chain.getFinalizedHead();
        const at = await api.at(head);
        const PRECISIONS = ["FP32", "FP16", "BF16", "INT8", "INT4", "Mixed"];
        const raw = await at.query.modelRegistry.measuredRoots(model.identity.modelHash, PRECISIONS[model.identity.precision]);
        if (!raw?.isSome) throw new Error("no measured root");
        const identity = { ...model.identity, measuredRoot: raw.unwrap().toU8a(true) };
        // Bare open pins the info-proof enclave_key: re-probe fresh
        // per attempt; missing/invalid 32-byte hex => zero-spend skip.
        const info = await probeInfo(candidates[attempt - 1], 6000);
        const enclaveKey = normalizeEnclaveKeyHex(info.enclaveKey);
        if (!info.ready || !enclaveKey) throw new Error(`info-proof enclave_key missing/invalid for ${miner}; skipping candidate pre-open`);
        mkdirSync(rec.journalDir, { recursive: true, mode: 0o700 });
        journal = new cc.FileSpendJournal(rec.journalDir, GENESIS, pair.address);
        // Capture channelId/endBlock into channels.json the moment
        // the SDK journals opening/open, before any turn returns.
        const capture = (record) => {
          if (captureChannelRecord(rec, record)) {
            save();
            log({ event: "journal_channel_captured", id, channelId: rec.channelId, endBlock: rec.endBlock ?? null, journalState: record.state });
          }
        };
        const origPutChannel = journal.putChannel.bind(journal);
        journal.putChannel = async (record) => { capture(record); return origPutChannel(record); };
        const origCommitTurn = journal.commitTurn.bind(journal);
        journal.commitTurn = async (record, requestId, result) => {
          capture(record);
          if (record.turns > (rec.turnsDone || 0)) { rec.turnsDone = record.turns; save(); }
          return origCommitTurn(record, requestId, result);
        };
        const tapi = tippedApi(api, curMultX);
        const submitter = patientSubmitter(new cc.FlopChainSubmitter(tapi, client.signer, true), api);
        const worst = (envelope) => cc.worstCaseTurnGn(model.price, model.contextLength, envelope);
        const escrowPlan = await escrowWindowPlan(api, miner, candidates[attempt - 1].cap);
        log({ event: "escrow_plan", id, attempt, enclaveKey, ...escrowPlan });
        const captured = { channelId: null, key: null };
        const fetchImpl = minerFetch(endpoint, captured);
        const rt = await cc.createLongSessionRuntime({ api: tapi, endpoint, miner, turnTimeoutSeconds: 300, fetchImpl });
        // Capture {channelId, key} BEFORE delegating: connect itself
        // makes signed /session/info + /session/open requests that
        // minerFetch may need to re-sign on 401/503/429.
        const origConnect = rt.connect.bind(rt);
        rt.connect = async (channelId, key, expected, onFrame) => {
          captured.channelId = channelId; captured.key = key;
          log({ event: "runtime_connect_capture", id, channelId: rec.channelId });
          return origConnect(channelId, key, expected, onFrame);
        };
        // Bare open only: no indexerUrl and no miner-signed offer
        // request, so no shared-mailbox offer nonce can collide
        // (OfferNonceUsed). planPurchase falls to bare openChannel
        // with the pinned enclaveKey below.
        rt.offers = async () => [];
        rt.requestOffer = async () => [];
        sess = await cc.LongSession.open({
          api: tapi, runtime: rt, submitter, journal, miner, endpoint, modelIdentity: identity,
          fetchImpl, enclaveKey: hexToU8a(enclaveKey),
          windowSeconds: escrowPlan.windowSeconds, minOfferWindowSeconds: Math.min(1200, escrowPlan.windowSeconds), maxLockSeconds: Math.max(7200, escrowPlan.windowSeconds),
          maxChannelPlanck: ESCROW, minChannelPlanck: ESCROW, topUpPlanck: ESCROW,
          budgetPlanck: ESCROW, maxFeeMultiplierRaw: 100n * 10n ** 18n,
          maxTurns: TURNS, worstCaseTurnGn: worst, turnTimeoutSeconds: 300,
          // No indexerUrl (bare open, see above). No walletEvidence:
          // SDK 0.19 wallet-reconciliation rejects any spend whose
          // tip !== 0 (atoms(tx.tip) !== 0n), which conflicts with
          // tippedApi's tip at >=70x; it is nonessential here —
          // journal txOutcome + --watch reconcile resolve spends.
          beforeSpend: async (kind) => {
            openGuard.assertSpend(kind); // topUp refused; opens>0 hard reject
            // Last-second real capacity at best block via SDK
            // readMinerCapacity (not stale static freePlaces): full =>
            // throw before signing, zero burn, caller tries next.
            const c = candidates[attempt - 1];
            try {
              const best = await api.rpc.chain.getHeader();
              const capacity = await cc.readMinerCapacity(api, miner, best.hash);
              log({ event: "before_spend_capacity", id, miner, block: best.number.toNumber(), fits: capacity?.fits ?? null, reason: capacity?.reason ?? null, cap: capacity?.cap?.toString() ?? null, reserved: capacity?.reserved?.toString() ?? null, free: capacity?.free?.toString() ?? null, staticFreePlaces: c.freePlaces ?? null });
              if (capacity && !capacity.fits) throw new Error(`miner capacity full at beforeSpend (${capacity.reason || "no fit"})`);
            } catch (e) {
              if (/capacity full/.test(String(e.message || e))) throw e;
              log({ event: "before_spend_capacity_unavailable", id, miner, error: String(e.message || e).slice(0, 200) });
            }
            const readyInfo = await probeInfo(c, 5000);
            if (!readyInfo.ready) throw new Error("miner not ready at beforeSpend");
            if (normalizeEnclaveKeyHex(readyInfo.enclaveKey) !== enclaveKey) throw new Error("enclave_key rotated at beforeSpend; skipping candidate pre-open");
            if (kind === "open") openGuard.markOpen();
          },
        });
        let corpusBody = corpus.body;
        let totalGn = 0n, slowCount = 0, lastAssistant = "";
        const t0 = Date.now();
        for (let turn = 0; turn < TURNS; turn++) {
          const maxTokens = turn === 0 ? 64 : 256;
          let messages = buildTurnMessages(turn, corpus.title, corpusBody, lastAssistant, FOLLOWUPS);
          // Shrink corpusBody only, rebuild messages: trailing task
          // and /no_think always intact (never slice message content).
          while (estTokens(messages) > maxModelLen - 2500 && corpusBody.length > 8000) {
            corpusBody = corpusBody.slice(0, Math.floor(corpusBody.length * 0.8));
            messages = buildTurnMessages(turn, corpus.title, corpusBody, lastAssistant, FOLLOWUPS);
          }
          let envelope = { version: "flop.chat-turn.v1", model: MODEL, messages, max_tokens: maxTokens };
          if (turn >= 1) {
            const guard = await allowanceGuard(api, rec, totalGn, worst(envelope));
            if (!guard.ok) {
              log({ event: "allowance_guard_break", id, turn, turnsDone: rec.turnsDone, needBlock: guard.needBlock?.toString(), limitBlock: guard.limitBlock?.toString(), allowRate: guard.allowRate?.toString() });
              break; // allowanceWait + timedClose keep completed turns
            }
          }
          let text = ""; const ts = Date.now();
          let res = null, rejectedBreak = false;
          for (let retry = 0; ; retry++) {
            try {
              res = await sess.turn(envelope, { requestId: retry ? `${id}-t${turn}-r${retry}` : `${id}-t${turn}`, onText: (x) => { text += x; } });
              break;
            } catch (e) {
              const rejected = e instanceof cc.MinerTurnRejectedError || e?.name === "MinerTurnRejectedError";
              if (rejected && retry < 3) {
                // Pre-inference 400/413: channel not retired, turn
                // index unmoved. Shrink corpus 0.70x, rebuild, retry
                // same turn with a fresh requestId.
                corpusBody = corpusBody.slice(0, Math.max(16000, Math.floor(corpusBody.length * 0.70)));
                messages = buildTurnMessages(turn, corpus.title, corpusBody, lastAssistant, FOLLOWUPS);
                envelope = { version: "flop.chat-turn.v1", model: MODEL, messages, max_tokens: maxTokens };
                log({ event: "turn_rejected_shrink_retry", id, turn, retry: retry + 1, corpusChars: corpusBody.length, message: String(e.message || e).slice(0, 200) });
                continue;
              }
              if (rejected && rec.turnsDone >= 1) {
                log({ event: "turn_rejected_break", id, turn, turnsDone: rec.turnsDone });
                rejectedBreak = true; break;
              }
              if (isBudgetOrAllowance(e) && rec.turnsDone >= 1) {
                log({ event: "budget_allowance_break", id, turn, turnsDone: rec.turnsDone, code: e.code, message: String(e.message || e).slice(0, 300) });
                rejectedBreak = true; break;
              }
              throw e;
            }
          }
          if (rejectedBreak) break; // allowanceWait + timedClose keep completed turns
          const secs = (Date.now() - ts) / 1000;
          totalGn += res.receipt.gN;
          rec.channelId = res.channelId; rec.turnsDone = turn + 1; rec.totalGn = totalGn.toString(); save();
          lastAssistant = cleanText(text).slice(0, 6000);
          log({ event: "turn_done", id, turn, channelId: res.channelId, gN: res.receipt.gN.toString(), totalGn: totalGn.toString(), secs: Math.round(secs) });
          const slow = slowTurnDecision(secs, rec.turnsDone, slowCount);
          if (slow.action === "break") {
            log({ event: slow.reason, id, turn, secs: Math.round(secs) });
            break;
          }
          if (slow.action === "shrink") {
            slowCount++;
            corpusBody = corpusBody.slice(0, Math.max(24000, Math.floor(corpusBody.length * slow.ratio)));
            log({ event: "slow_turn_shrink", id, turn, secs: Math.round(secs), ratio: slow.ratio, corpusChars: corpusBody.length });
          }
        }
        rec.status = "awaiting_settle"; rec.turnsEndedAt = new Date().toISOString(); save();
        await allowanceWait(api, rec, totalGn);
        log({ event: "closing", id, turnsDone: rec.turnsDone, totalGn: totalGn.toString(), elapsedSecs: Math.round((Date.now() - t0) / 1000) });
        const report = await timedClose(sess, id);
        if (report) log({ event: "closed", id, debited: report.debited.toString(), unresolved: report.unresolved, channels: report.channels });
        rec.closeAttemptedAt = new Date().toISOString(); save();
        // retire() swallows close errors into journal orphaned without
        // throwing; empty/orphaned report + channel still Open on a
        // fresh RPC => zero-gas cooperative close resend right here.
        const orphaned = !reportChannelClosed(report, rec.channelId);
        if (orphaned && rec.channelId) {
          try {
            const { api: freshApi } = await connectApi({ onSkip: (ep, e) => log({ event: "rpc_skip", endpoint: ep, error: String(e && e.message || e).slice(0, 160) }) });
            try { await resendCooperativeClose(rec, freshApi); save(); }
            finally { await freshApi.disconnect().catch(() => {}); }
          } catch (e) { log({ event: "coop_close_resend_error", id, message: String(e.message || e).slice(0, 300) }); }
        }
        return;
      } catch (e) {
        lastErr = e;
        const msg = String(e.message || e);
        // Journal capture may have raced the error: re-read the
        // journal claim/record before deciding 0-turn vs pre-open.
        if (!rec.channelId) {
          const jc0 = journalClaim(rec);
          if (jc0?.channelId) { rec.channelId = jc0.channelId; if (jc0.endBlock) rec.endBlock = jc0.endBlock; save(); }
        }
        log({ event: "session_attempt_error", id, attempt, miner, code: e.code, message: msg.slice(0, 500), channelId: rec.channelId, turnsDone: rec.turnsDone });
        if (/State already discarded/i.test(msg)) {
          // outcomeWithoutHistory fallback: journal claim decides —
          // claim exists => settle-watch owns it; none => 0-receipt
          const jc = journalClaim(rec);
          log({ event: "outcome_without_history", id, hasClaim: !!jc?.claim, channelId: jc?.channelId || rec.channelId });
          if (jc?.claim) { rec.channelId = jc.channelId; rec.status = "awaiting_settle"; rec.turnsEndedAt = rec.turnsEndedAt || new Date().toISOString(); save(); alert(`multiturn ${id} State already discarded with journal claim; settle-watch owns ${rec.channelId}`); return; }
        }
        if (rec.channelId && rec.turnsDone >= 2) {
          // Turn>=2 exception: timed cooperative close before exit
          if (sess) await timedClose(sess, id).catch(() => null);
          rec.status = "awaiting_settle"; rec.turnsEndedAt = rec.turnsEndedAt || new Date().toISOString(); rec.closeAttemptedAt = new Date().toISOString(); save();
          alert(`multiturn ${id} channel ${rec.channelId} error after turn ${rec.turnsDone} (${msg.slice(0, 200)}); cooperative close attempted, settle-watch owns it`);
          return;
        }
        if (rec.turnsDone < 2 && rec.channelId && Array.isArray(journalEntries(rec)) && !hasReserveEntry(journalEntries(rec), rec.channelId)) {
          // Pre-reserve throw (e.g. signMortal finalized-head refusal):
          // journal entries hold no spend entry for this channel, so
          // nothing was signed/submitted/debited; captured channelId
          // is only the derived id. Zero-spend: no open-channels.txt,
          // no zero-receipt handoff; rotate journal, next candidate.
          // With a reserve entry present this never fires (fail-closed:
          // only OPEN_TX_DEAD retries, rest handoff/frozen).
          log({ event: "presign_refused_zero_spend", id, attempt, miner, channelId: rec.channelId, message: msg.slice(0, 200) });
          rec.channelId = null; rec.endBlock = null;
          openGuard.markDeadOpen();
          if (journal) await journal.release().catch(() => {});
          rec.journalDir = `${MT}/journal-${id}-a${attempt + 1}`;
          save();
          continue;
        }
        if (e.code === "OPEN_TX_DEAD" && rec.turnsDone < 2) {
          // Patient-proven dead open: era expired unincluded, zero
          // spend, channel never existed on chain. Do NOT write
          // open-channels.txt, do not zero-receipt handoff; clear
          // the captured id, release journal + open slot, and let
          // the next candidate try (attempt>1 gates recheck first).
          log({ event: "open_tx_dead_zero_spend", id, attempt, miner, channelId: rec.channelId });
          rec.channelId = null; rec.endBlock = null;
          openGuard.markDeadOpen();
          if (journal) await journal.release().catch(() => {});
          // Rotate journalDir: reserve already debited the full
          // budget in the old journal and resolve(failed) without
          // walletEvidence never refunds debited, so reusing it
          // makes every later attempt CHANNEL_BUDGET_EXCEEDED.
          // Old entry is resolved failed (no unresolved spend), so
          // the new journal's assertSiblingsResolved passes.
          rec.journalDir = `${MT}/journal-${id}-a${attempt + 1}`;
          save();
          log({ event: "journal_rotated_after_dead_open", id, attempt, journalDir: rec.journalDir });
          continue;
        }
        if (rec.channelId && rec.turnsDone < 2) {
          // Channel exists, <2 turns: zero-receipt handoff to the
          // ordinary timeout list and exit — never retry the next
          // candidate, never mark failed_preopen, no void/pause.
          rec.status = "zero_receipt_handoff"; rec.note = msg.slice(0, 300); save();
          appendOpenChannel(rec.channelId);
          log({ event: "zero_receipt_handoff", id, channelId: rec.channelId, turnsDone: rec.turnsDone });
          if (journal) await journal.release().catch(() => {});
          return;
        }
        if (isFrozenOrUnconfirmed(e)) {
          // Unresolved spend freezes all further purchases: break
          // the attempt loop now; --watch reconciles the journal
          // after era expiry instead of burning more attempts.
          rec.status = "failed_preopen";
          rec.note = `spending frozen/unconfirmed, attempt loop broken: ${msg.slice(0, 240)}`;
          save();
          log({ event: "session_frozen_break", id, attempt, code: e.code, name: e.name });
          alert(`multiturn ${id} spending frozen/unconfirmed (${msg.slice(0, 200)}); attempt loop broken, watch will reconcile journal after era expiry`);
          if (journal) await journal.release().catch(() => {});
          return;
        }
        // Pre-open failure: release the spend-journal lock before
        // the next candidate, else attempt 2+ dies JOURNAL_LOCKED
        // against our own pid (LongSession.open acquired it, turn
        // threw before any channel existed).
        if (journal) await journal.release().catch(() => {});
        // next candidate, max 6 attempts
      }
    }
    rec.status = "failed_preopen"; rec.note = String(lastErr?.message || lastErr).slice(0, 300); save();
    log({ event: "session_failed_preopen", id, note: rec.note });
  } finally { await client.disconnect().catch(() => {}); }
}
async function timedClose(sess, id, timeoutMs = 600_000) {
  const report = await Promise.race([
    sess.close().catch((e) => { log({ event: "close_error", id, message: String(e.message || e).slice(0, 300) }); return null; }),
    new Promise((res) => setTimeout(() => res(null), timeoutMs)),
  ]);
  if (!report) log({ event: "close_timeout", id, note: `close() exceeded ${timeoutMs / 1000}s; settle-watch owns settlement` });
  return report;
}
// Finalized allowance inputs for a channel: authoredOpenedAt,
// endBlock, allowRate = min(snapshotCap, currentCap).
async function readAllowanceInputs(api, rec) {
  const finHash = await api.rpc.chain.getFinalizedHead();
  const head = (await api.rpc.chain.getHeader(finHash)).number.toNumber();
  const chOpt = await api.query.computeChannel.channels.at(finHash, rec.channelId);
  if (!chOpt?.isSome) return null;
  const ch = chOpt.unwrap();
  let authored = Number(ch.openedAt.toString());
  try { const ao = await api.query.computeChannel.channelAuthoredOpenedAt.at(finHash, rec.channelId); if (ao?.isSome) authored = Number(ao.unwrap().toString()); } catch {}
  const maxDur = Number(ch.sla.maxDuration.toString());
  const endBlock = Number(ch.openedAt.toString()) + maxDur;
  let snap = null, cur = null;
  try { const sn = await api.query.computeChannel.channelCalibrationSnapshots.at(finHash, rec.channelId); const v = sn?.isSome ? sn.unwrap() : sn; if (v?.capGflopsPerSec) snap = BigInt(v.capGflopsPerSec.toString()); } catch {}
  try { const bc = await api.query.hwCalibration.benchmarkBurstCaps.at(finHash, rec.miner); const v = bc?.isSome ? bc.unwrap() : bc; if (v?.capGflopsPerSec) cur = BigInt(v.capGflopsPerSec.toString()); } catch {}
  const allowRate = snap !== null && cur !== null ? (snap < cur ? snap : cur) : (snap ?? cur);
  return { head, authoredOpenedAt: authored, endBlock, allowRate };
}
// Turn>=1 window guard: authoredOpenedAt +
// ceilDiv(totalGn + worstGn, allowRate) <= endBlock - 100, else break
// to allowanceWait + timedClose and keep completed turns.
async function allowanceGuard(api, rec, totalGn, worstGn) {
  if (!rec.channelId) return { ok: true, reason: "no channel yet" };
  try {
    const inputs = await readAllowanceInputs(api, rec);
    if (!inputs) return { ok: true, reason: "channel not on chain" };
    return allowanceGuardDecision({ ...inputs, totalGn, worstGn });
  } catch (e) {
    log({ event: "allowance_guard_unavailable", id: rec.id, message: String(e.message || e).slice(0, 200) });
    return { ok: true, reason: "inputs unavailable" };
  }
}
// Wait for calibrated allowance blocks before close():
// authoredOpenedAt + ceilDiv(aggGn, min(snapshotCap,currentCap)) + 2,
// never past endBlock-100. Finalized head only.
async function allowanceWait(api, rec, totalGn) {
  if (!rec.channelId || totalGn <= 0n) return;
  try {
    for (;;) {
      const inputs = await readAllowanceInputs(api, rec);
      if (!inputs || !inputs.allowRate || inputs.allowRate <= 0n) return;
      const { head, authoredOpenedAt, endBlock, allowRate } = inputs;
      const needBlock = authoredOpenedAt + Number((totalGn + allowRate - 1n) / allowRate) + 2;
      if (rec.allowanceNeedBlock !== needBlock) { rec.allowanceNeedBlock = needBlock; if (channels().some((c) => c.id === rec.id)) saveChannels(channels().map((c) => c.id === rec.id ? { ...c, allowanceNeedBlock: needBlock } : c)); }
      const target = Math.min(needBlock, endBlock - 100);
      log({ event: "allowance_wait", id: rec.id, head, needBlock, endBlock, target });
      if (head >= target) return;
      await new Promise((r) => setTimeout(r, 10000));
    }
  } catch (e) { log({ event: "allowance_wait_error", id: rec.id, message: String(e.message || e).slice(0, 200) }); }
}

// ---------- --watch ----------
function journalClaim(rec) {
  try {
    for (const name of readdirSync(rec.journalDir)) {
      if (!name.endsWith(".json")) continue;
      const d = readJson(`${rec.journalDir}/${name}`, null);
      const ch = d?.channels?.[0];
      if (ch?.claim) return { channelId: ch.channel, endBlock: Number(ch.endBlock), turns: ch.turns, claim: cc.decodeJournalValue(ch.claim) };
      if (ch) return { channelId: ch.channel, endBlock: Number(ch.endBlock), turns: ch.turns, claim: null };
    }
  } catch (e) { log({ event: "journal_read_error", id: rec.id, message: String(e.message || e).slice(0, 200) }); }
  return null;
}
function journalEntries(rec) {
  try {
    for (const name of readdirSync(rec.journalDir)) {
      if (!name.endsWith(".json")) continue;
      const d = readJson(`${rec.journalDir}/${name}`, null);
      if (d && Array.isArray(d.entries)) return d.entries;
    }
  } catch {}
  return null; // unreadable journal: caller requires Array.isArray, fail-closed
}
// Zero-gas cooperative close resend (pure HTTP, never forceSettle):
// recover session key from journal, verify Open + agentKey + allowance
// window on finalized head, re-sign payable=escrow receipt, handshake
// 401 challenge, notifyMinerClose via minerFetch. RetirementAccepted /
// 503 / 409 close-in-progress count as accepted in-flight.
async function resendCooperativeClose(rec, api) {
  let ch = null;
  for (const name of readdirSync(rec.journalDir)) {
    if (!name.endsWith(".json")) continue;
    const d = readJson(`${rec.journalDir}/${name}`, null);
    ch = d?.channels?.find((c) => c.channel === rec.channelId) ?? d?.channels?.[0] ?? null;
    if (ch) break;
  }
  if (!ch?.claim || !ch.sessionSeed) { log({ event: "coop_close_resend_skip", id: rec.id, reason: "no claim/sessionSeed" }); return false; }
  await cc.ready();
  const key = cc.SessionKey.fromSeed(hexToU8a(ch.sessionSeed));
  const claim = cc.decodeJournalValue(ch.claim);
  const finHash = await api.rpc.chain.getFinalizedHead();
  const head = (await api.rpc.chain.getHeader(finHash)).number.toNumber();
  const opt = await api.query.computeChannel.channels.at(finHash, rec.channelId);
  if (!opt?.isSome) { log({ event: "coop_close_resend_skip", id: rec.id, reason: "channel absent", head }); return false; }
  const c = opt.unwrap();
  const state = c.state.type;
  const endBlock = rec.endBlock ?? Number(ch.endBlock);
  let needBlock = rec.allowanceNeedBlock ?? null;
  if (!needBlock && claim.aggregateGn > 0n) {
    const inputs = await readAllowanceInputs(api, rec).catch(() => null);
    if (inputs?.allowRate > 0n) {
      needBlock = inputs.authoredOpenedAt + Number((claim.aggregateGn + inputs.allowRate - 1n) / inputs.allowRate) + 2;
      rec.allowanceNeedBlock = needBlock;
    }
  }
  if (state !== "Open" || head >= endBlock || (needBlock && head < Math.min(needBlock, endBlock - 100))) {
    log({ event: "coop_close_resend_skip", id: rec.id, reason: "not open/allowance window", state, head, endBlock, needBlock });
    return false;
  }
  const agentKey = c.agentKey.toHex ? c.agentKey.toHex() : null;
  const sessionPub = "0x" + Buffer.from(key.publicKey).toString("hex");
  if (!agentKey || agentKey.toLowerCase() !== sessionPub.toLowerCase()) {
    log({ event: "coop_close_resend_skip", id: rec.id, reason: "agentKey mismatch" });
    return false;
  }
  const enclaveKey = c.enclaveKey.toU8a ? c.enclaveKey.toU8a() : hexToU8a(c.enclaveKey.toHex());
  const routeKey = cc.sessionRouteKey(enclaveKey);
  const coopClaim = buildCoopClaim(claim, ch.escrow, key, cc.receiptMessage);
  const captured = { channelId: claim.channelId, key };
  const fetchImpl = makeMinerFetch(rec.endpoint, captured, { signSessionRequest: cc.signSessionRequest, log });
  const infoRes = await fetchImpl(`${rec.endpoint}/session/info`, { method: "GET", headers: { "x-flop-session-key": routeKey } });
  const challenge = infoRes.headers.get("x-flop-session-challenge");
  await infoRes.text().catch(() => {});
  if (!validChallenge(challenge)) {
    log({ event: "coop_close_resend_skip", id: rec.id, reason: "invalid challenge", status: infoRes.status });
    return false;
  }
  const requestHeaders = (method, path, body) => cc.signSessionRequest(key, claim.channelId, method, path, body, challenge);
  rec.lastCoopCloseResendAt = new Date().toISOString();
  log({ event: "coop_close_resend", id: rec.id, channelId: rec.channelId, head, endBlock });
  try {
    const settled = await cc.notifyMinerClose(rec.endpoint, coopClaim,
      { "x-flop-session-key": routeKey }, AbortSignal.timeout(180_000), requestHeaders, fetchImpl);
    log({ event: "coop_close_resend_result", id: rec.id, settled: settled ?? null });
    return true;
  } catch (e) {
    if (coopCloseAccepted(e)) {
      log({ event: "coop_close_resend_accepted", id: rec.id, message: String(e.message || e).slice(0, 200) });
      return true;
    }
    log({ event: "coop_close_resend_error", id: rec.id, message: String(e.message || e).slice(0, 300) });
    return false;
  }
}
// Verified 2026-12-28: single-channel flopscan path is 404; minerPaid (planck
// string) comes from /api/compute-channels?agent=<addr>&limit=50,
// matched by channelId. Channel-id query params are ignored there.
async function flopscanChannel(channelId, addr) {
  try {
    const r = await fetch(`https://testnet.flopscan.io/api/compute-channels?agent=${addr}&limit=50`, { signal: AbortSignal.timeout(15000), headers: { "user-agent": FLOPSCAN_UA } });
    if (!r.ok) return null;
    const d = await r.json();
    const rows = Array.isArray(d) ? d : d.data;
    return (rows || []).find((row) => row.channelId === channelId) || null;
  } catch {}
  return null;
}
async function settleOutcome(rec, ok, detail, paidFlop = null, api = null, addr = null) {
  const r = ramp();
  if (ok) {
    r.streak += 1;
    // voucher confirmation: on-chain asset balance must increase vs
    // session start; unknown/unavailable never counts (fail-closed)
    if (api && addr && rec.voucherBefore !== null && rec.voucherBefore !== undefined) {
      const now = await voucherBalance(api, addr);
      if (now !== null && BigInt(now) > BigInt(rec.voucherBefore)) r.voucherStreak = (r.voucherStreak ?? 0) + 1;
      log({ event: "voucher_check", id: rec.id, before: rec.voucherBefore, now, voucherStreak: r.voucherStreak ?? 0 });
    }
    saveRamp(r);
    try {
      const lockP = `${BASE}/state/cycle-lock.json`;
      const cur = readJson(lockP, {});
      const paid = (typeof paidFlop === "number" && paidFlop > 0) ? paidFlop : 0;
      const cum = Math.round(((Number(cur.cumulativeMinerPaid) || 0) + paid) * 1e10) / 1e10;
      const out = { cumulativeMinerPaid: cum, settledAt: cur.settledAt || null, source: "multiturn" };
      if (cum >= 0.425 && !out.settledAt) out.settledAt = Math.floor(Date.now() / 1000);
      writeJson(lockP, out);
      if (cum >= 0.425) { try { appendFileSync(`${BASE}/state/settled-since-grant`, ""); } catch {} }
      log({ event: "cycle_lock_update", id: rec.id, minerPaid: paid || null, cumulativeMinerPaid: cum });
    } catch {}
    rec.status = "settled_paid";
    alert(`multiturn ${rec.id} settled PAID ${detail}; streak=${r.streak} voucherStreak=${r.voucherStreak ?? 0}${r.streak >= 2 && (r.voucherStreak ?? 0) >= 2 ? " (2/2 validated; parallel stays 1, wallet spend.lock)" : ""}`);
  } else {
    r.streak = 0; r.voucherStreak = 0; r.paused = true; r.pauseReason = `voided ${rec.id}: ${detail}`; saveRamp(r);
    rec.status = "refunded_void";
    alert(`multiturn ${rec.id} VOIDED ${detail}; streak reset, multi-turn PAUSED pending review`);
  }
}
// paymentInfo hard gate: estimate forceSettle + finalize at live
// multiplier; sum >1.5 FLOP => refuse auto-submit (100x measured
// 8.447). Estimation failure also refuses (fail-closed).
// cc.settlementArgs verified exported in installed SDK 0.19.0;
// fallback builds the same arg list from jc.claim directly so a
// future SDK export change cannot falsely block low-multiplier settle.
function buildSettlementArgs(claim) {
  if (typeof cc.settlementArgs === "function") return cc.settlementArgs(claim);
  const ref = claim.transcriptRef;
  return [claim.channelId, claim.finalRoot, claim.aggregateGn, claim.claimedMeasuredRoot,
    claim.agentReceiptSig,
    ref === null || ref === undefined ? null : { commitment: ref.commitment, provider_id: ref.providerId, retention: ref.retention },
    (claim.verifiedTurns || []).map((t) => ({
      leaf_version: t.leafVersion, turn_index: t.turnIndex, h_in: t.hIn, h_out: t.hOut,
      g_n: t.gN, decode_policy_hash: t.decodePolicyHash ?? new Uint8Array(32),
      h_ids: t.hIds, toploc_commitment_hash: t.toplocCommitmentHash,
      miner_recv_ms: t.minerRecvMs, miner_done_ms: t.minerDoneMs, latency_ms: t.latencyMs,
      enclave_sig: t.enclaveSig, merkle_path: t.merklePath,
    }))];
}
async function settleFeeGate(api, pair, jc, channelId, phase = "forceSettle") {
  try {
    // Finalize phase: forceSettle already paid; gate on finalize alone.
    if (phase === "finalize") {
      const zi = await api.tx.computeChannel.finalize(channelId).paymentInfo(pair);
      const finalizeFee = Number(BigInt(zi.partialFee.toString())) / 1e18;
      return { ok: finalizeFee <= SETTLE_FEE_GATE, finalizeFee, sum: finalizeFee };
    }
    const forceArgs = buildSettlementArgs(jc.claim);
    const [fi, zi] = await Promise.all([
      api.tx.computeChannel.forceSettle(...forceArgs).paymentInfo(pair),
      api.tx.computeChannel.finalize(channelId).paymentInfo(pair),
    ]);
    const forceFee = Number(BigInt(fi.partialFee.toString())) / 1e18;
    const finalizeFee = Number(BigInt(zi.partialFee.toString())) / 1e18;
    return { ok: forceFee + finalizeFee <= SETTLE_FEE_GATE, forceFee, finalizeFee, sum: forceFee + finalizeFee };
  } catch (e) { return { ok: false, reason: String(e.message || e).slice(0, 200) }; }
}

function journalSpendEntries(rec) {
  const entries = [];
  try {
    for (const name of readdirSync(rec.journalDir)) {
      if (!name.startsWith("spend-") || !name.endsWith(".json")) continue;
      const d = readJson(`${rec.journalDir}/${name}`, null);
      for (const e of d?.entries || []) entries.push(e);
    }
  } catch {}
  return entries;
}
// Raw era-window scan without historical state: getBlockHash +
// getBlock only (api.at(oldHash) is what throws State already
// discarded). Found/not-found + channel presence at the finalized
// head (or a journal record that already reached open/orphaned with
// an endBlock, for channels since closed and pruned) decides.
async function rawTxOutcome(api, journal, entry) {
  const birth = Number(entry.eraBirth), period = Number(entry.eraPeriod);
  if (!Number.isFinite(birth) || !Number.isFinite(period) || period <= 0 || period > 4096) return "unknown";
  let found = false;
  for (let start = birth + 1; start <= birth + period && !found; start += 8) {
    const heights = [];
    for (let h = start; h <= Math.min(start + 7, birth + period); h++) heights.push(h);
    // getBlock.raw returns raw JSON {block:{header,extrinsics:[hex]}}
    // without touching state (getBlock(hash) decode throws State
    // already discarded on pruned nodes; decode on a null/pruned
    // body would silently read empty and misjudge dead). Strict
    // body validation in rawBlockTxFound throws instead.
    const bodies = await Promise.all(heights.map(async (h) => {
      const hash = await api.rpc.chain.getBlockHash(h);
      return { h, body: (await api.rpc.chain.getBlock.raw(hash))?.block };
    }));
    for (const { h, body } of bodies) {
      if (rawBlockTxFound(body, h, entry.txHash, (x) => blake2AsHex(x))) { found = true; break; }
    }
  }
  let channelExists = false;
  try {
    const finHash = await api.rpc.chain.getFinalizedHead();
    const chOpt = await api.query.computeChannel.channels.at(finHash, entry.channel);
    channelExists = !!chOpt?.isSome;
  } catch {}
  if (!channelExists) {
    try {
      const rec0 = journal.state().channels.find((c) => c.channel === entry.channel);
      channelExists = !!rec0 && ["open", "closing", "orphaned", "closed"].includes(rec0.state) && Number(rec0.endBlock) > 0;
    } catch {}
  }
  return rawTxOutcomeDecision({ found, channelExists, kind: entry.kind });
}
function rawJournalReader(api, journal) {
  return {
    txOutcome: (entry) => rawTxOutcome(api, journal, entry),
    async channel(id) {
      const finHash = await api.rpc.chain.getFinalizedHead();
      const head = (await api.rpc.chain.getHeader(finHash)).number.toNumber();
      const channelId = typeof id === "string" ? id : "0x" + Buffer.from(id).toString("hex");
      const raw = await api.query.computeChannel.channels.at(finHash, channelId);
      if (!raw?.isSome) return { block: BigInt(head), channel: null };
      const c = raw.unwrap();
      return { block: BigInt(head), channel: { state: c.state.type, openedAt: BigInt(c.openedAt.toString()), maxDuration: BigInt(c.sla.maxDuration.toString()) } };
    },
  };
}
// Auto-unfreeze: an unresolved spend past its era at the finalized
// head is reconciled (submits nothing) so later sessions are not
// frozen forever. No walletEvidence reader (tip!==0 conflict, see
// LongSession.open). State already discarded => raw scan fallback.
async function reconcileExpiredJournal(api, pair, rec, head) {
  const expired = expiredUnresolvedSpends(journalSpendEntries(rec), head);
  if (!expired.length) return false;
  const journal = new cc.FileSpendJournal(rec.journalDir, GENESIS, pair.address);
  try {
    await journal.acquire();
  } catch (e) {
    log({ event: "journal_reconcile_locked", id: rec.id, message: String(e.message || e).slice(0, 200) });
    return false;
  }
  try {
    let report;
    try {
      report = await cc.reconcileSpendJournal(journal, cc.createJournalChainReader(api));
    } catch (e) {
      if (!/State already discarded/i.test(String(e.message || e))) throw e;
      log({ event: "journal_reconcile_raw_fallback", id: rec.id, reason: "State already discarded" });
      report = await cc.reconcileSpendJournal(journal, rawJournalReader(api, journal));
    }
    log({ event: "journal_reconciled", id: rec.id, expired: expired.map((e) => e.txHash), unresolved: report.unresolved });
    if (report.unresolved.length) alert(`multiturn ${rec.id} journal reconcile left unresolved spends ${report.unresolved.join(",")}`);
    const jc = journalClaim(rec);
    if (jc?.channelId && !rec.channelId) rec.channelId = jc.channelId;
    if (jc?.endBlock) rec.endBlock = jc.endBlock;
    return true;
  } catch (e) {
    log({ event: "journal_reconcile_error", id: rec.id, message: String(e.message || e).slice(0, 300) });
    alert(`multiturn ${rec.id} journal reconcile failed: ${String(e.message || e).slice(0, 200)}`);
    return false;
  } finally {
    await journal.release().catch(() => {});
  }
}
// All journal dirs that can freeze the wallet: channels.json records,
// unlock-bare dirs, and the payer registry (FileSpendJournal.acquire
// registers every dir in ~/.flop/payers/<hash>/journals.json).
function collectAllJournalDirs(pair) {
  const dirs = new Set();
  for (const c of channels()) if (c.journalDir) dirs.add(c.journalDir);
  try {
    for (const name of readdirSync(`${BASE}/state/unlock-bare`))
      if (name.startsWith("journal-")) dirs.add(`${BASE}/state/unlock-bare/${name}`);
  } catch {}
  try {
    const probe = new cc.FileSpendJournal(`${BASE}/state/unlock-bare`, GENESIS, pair.address);
    const reg = readJson(probe.registryPath, null);
    for (const d of reg?.journals || []) dirs.add(d);
  } catch {}
  return [...dirs].filter((d) => { try { readdirSync(d); return true; } catch { return false; } });
}
async function reconcileAllExpiredJournals(api, pair, head) {
  let reconciledCount = 0, stillUnresolved = false;
  const knownDirs = new Set(channels().map((c) => c.journalDir));
  for (const dir of collectAllJournalDirs(pair)) {
    const rec = { id: `journal:${dir.split("/").pop()}`, journalDir: dir, channelId: null };
    const entries = journalSpendEntries(rec);
    const unresolved = entries.filter((e) => e.status === "pending" || e.status === "ambiguous");
    if (!unresolved.length) continue;
    if (!expiredUnresolvedSpends(entries, head).length) { stillUnresolved = true; continue; }
    const ok = await reconcileExpiredJournal(api, pair, rec, head);
    if (ok) {
      reconciledCount++;
      if (!knownDirs.has(dir)) {
        for (const name of readdirSync(dir)) {
          if (!name.endsWith(".json")) continue;
          const d = readJson(`${dir}/${name}`, null);
          for (const ch of d?.channels || [])
            if (ch.channel && ch.state !== "closed") appendOpenChannel(ch.channel);
        }
      }
    }
    if (journalSpendEntries(rec).some((e) => e.status === "pending" || e.status === "ambiguous")) stillUnresolved = true;
  }
  return { reconciledCount, stillUnresolved };
}
async function watch() {
  const all = channels();
  const act = all.filter((c) => ACTIVE.includes(c.status));
  // Unresolved journal spends freeze future sessions even when the
  // owning record is no longer active: scan every journal, not just
  // active records, before deciding watch is idle.
  const withUnresolved = all.filter((c) => journalSpendEntries(c).some((e) => e.status === "pending" || e.status === "ambiguous"));
  if (!act.length) {
    try {
      const addr = readJson(`${BASE}/identity.json`, {}).address;
      if (addr) {
        const anyUnresolved = collectAllJournalDirs({ address: addr })
          .some((d) => journalSpendEntries({ journalDir: d }).some((e) => e.status === "pending" || e.status === "ambiguous"));
        if (!anyUnresolved) { log({ event: "watch_idle" }); return; }
      }
    } catch {}
  }
  const { pair, client, api } = await connect();
  try {
    const f = await chainFacts(api, pair.address);
    setTipEnv(f.multX);
    const tapi = tippedApi(api, f.multX);
    const submitter = new cc.FlopChainSubmitter(tapi, client.signer, true);
    const chainClient = new cc.ComputeChannelChainClient(submitter);
    await reconcileAllExpiredJournals(api, pair, f.head);
    if (!act.length) { log({ event: "watch_idle" }); return; }
    for (const rec of act) {
      const jc = journalClaim(rec);
      if (jc?.channelId && !rec.channelId) rec.channelId = jc.channelId;
      if (jc?.endBlock) rec.endBlock = jc.endBlock;
      if (!rec.channelId) { log({ event: "watch_no_channel_yet", id: rec.id, status: rec.status }); continue; }
      const chOpt = await api.query.computeChannel.channels.at(f.finHash, rec.channelId);
      const stateType = chOpt?.isSome ? chOpt.unwrap().state.type : "gone";
      log({ event: "watch", id: rec.id, channelId: rec.channelId, status: rec.status, chainState: stateType, head: f.head, endBlock: rec.endBlock, turnsDone: rec.turnsDone });
      if (stateType === "gone" || /closed/i.test(stateType)) {
        if (rec.finalizeMinerPaid) { await settleOutcome(rec, true, `minerPaid=${rec.finalizeMinerPaid}`, Number(rec.finalizeMinerPaid), api, pair.address); continue; }
        const fs = await flopscanChannel(rec.channelId, pair.address);
        const s = JSON.stringify(fs || {});
        if (fs && /paid|settled/i.test(s) && !/refund|timedout/i.test(s)) {
          let paid = Number(fs.minerPaid ?? fs.miner_paid);
          if (!(paid > 0)) paid = null; else if (paid > 1e6) paid = paid / 1e18;
          rec.minerPaid = paid;
          await settleOutcome(rec, true, `flopscan minerPaid=${rec.minerPaid}`, paid, api, pair.address);
        } else if (fs && /refund|timedout/i.test(s)) {
          if ((rec.turnsDone ?? 0) < 2 && !jc?.claim) {
            rec.status = "zero_receipt_handoff";
            log({ event: "zero_receipt_refunded_no_void", id: rec.id });
          } else await settleOutcome(rec, false, "flopscan timedout/REFUNDED");
        } else {
          rec.status = "closed_unconfirmed";
          log({ event: "watch_closed_unconfirmed", id: rec.id, note: "flopscan unavailable/ambiguous; will recheck, streak untouched" });
        }
        continue;
      }
      if (rec.status === "running" && !pidAlive(rec.pid) && Date.now() - Date.parse(rec.startedAt) > 3 * 3600e3) {
        rec.status = "awaiting_settle"; rec.turnsEndedAt = rec.turnsEndedAt || new Date().toISOString();
        alert(`multiturn ${rec.id} runner dead/stale; settle-watch taking over channel ${rec.channelId}`);
      }
      // 0-receipt expired: handoff to ordinary timeout list
      if (!jc?.claim && (rec.turnsDone ?? 0) < 2 && rec.endBlock && f.head > rec.endBlock) {
        rec.status = "zero_receipt_handoff";
        appendOpenChannel(rec.channelId);
        log({ event: "zero_receipt_handoff", id: rec.id, channelId: rec.channelId, note: "expired, no claim; timeout list owns escrow, no void/pause" });
        continue;
      }
      if (rec.status === "force_settled") {
        if (rec.challengeEnd && f.head > Number(rec.challengeEnd) && (!rec.lastFinalizeAt || Date.now() - Date.parse(rec.lastFinalizeAt) > 600e3)) {
          const gate = await settleFeeGate(api, pair, jc, rec.channelId, "finalize");
          log({ event: "settle_fee_gate", id: rec.id, phase: "finalize", ...gate });
          if (!gate.ok) { alert(`multiturn ${rec.id} finalize fee gate: force+finalize est ${gate.sum?.toFixed(4) ?? gate.reason} > ${SETTLE_FEE_GATE} FLOP; NOT auto-submitting, journal claim kept for low-multiplier window`); continue; }
          rec.lastFinalizeAt = new Date().toISOString();
          try {
            const r = await withTxLock("finalize", () => chainClient.finalize(rec.channelId));
            rec.finalizeMinerPaid = (Number(r.minerPaid) / 1e18).toString();
            log({ event: "finalized", id: rec.id, minerPaid: rec.finalizeMinerPaid, txHash: r.txHash });
            await settleOutcome(rec, true, `finalize minerPaid=${rec.finalizeMinerPaid}`, Number(rec.finalizeMinerPaid), api, pair.address);
          } catch (e) { log({ event: "finalize_error", id: rec.id, message: String(e.message || e).slice(0, 300) }); }
        }
        continue;
      }
      if (rec.status === "awaiting_settle" && jc?.claim) {
        // Zero-gas cooperative close resend first (180s throttle):
        // miner may never have received /session/close (WS death).
        const lastResend = rec.lastCoopCloseResendAt ? Date.parse(rec.lastCoopCloseResendAt) : 0;
        if (Date.now() - lastResend >= 180e3) {
          await resendCooperativeClose(rec, api).catch((e) =>
            log({ event: "coop_close_resend_error", id: rec.id, message: String(e.message || e).slice(0, 300) }));
        }
        const closeAge = rec.closeAttemptedAt ? Date.now() - Date.parse(rec.closeAttemptedAt) : (rec.turnsEndedAt ? Date.now() - Date.parse(rec.turnsEndedAt) : 0);
        const blocksLeft = rec.endBlock ? rec.endBlock - f.head : Infinity;
        if (closeAge > 20 * 60e3 || blocksLeft < 600) {
          const gate = await settleFeeGate(api, pair, jc, rec.channelId, "forceSettle");
          log({ event: "settle_fee_gate", id: rec.id, phase: "forceSettle", ...gate });
          if (!gate.ok) {
            alert(`multiturn ${rec.id} forceSettle fee gate: force+finalize est ${gate.sum?.toFixed(4) ?? gate.reason} > ${SETTLE_FEE_GATE} FLOP; NOT auto-submitting, journal claim kept, cooperative settle only`);
            continue;
          }
          try {
            const r = await withTxLock("forceSettle", () => chainClient.forceSettle(jc.claim));
            rec.status = "force_settled"; rec.challengeEnd = r.challengeEnd.toString(); rec.forceSettleTx = r.txHash;
            log({ event: "force_settled", id: rec.id, challengeEnd: rec.challengeEnd, txHash: r.txHash, aggregateGn: r.aggregateGn.toString() });
            alert(`multiturn ${rec.id} self forceSettle submitted, challengeEnd=${rec.challengeEnd}`);
          } catch (e) {
            log({ event: "force_settle_error", id: rec.id, message: String(e.message || e).slice(0, 400) });
            if (blocksLeft < 100) alert(`multiturn ${rec.id} forceSettle failing near expiry: ${String(e.message || e).slice(0, 200)}`);
          }
        }
      }
    }
    saveChannels(all);
  } finally { await client.disconnect().catch(() => {}); }
}

// ---------- --unlock / --unlock-dry-run ----------
// 2-turn low-cost bare-open unlocker (indexer-down fallback for
// balances ~2.0-14.99). Isolated state under state/unlock-bare/,
// never touches ramp.json, MIN_BALANCE or survivalFloor; guards:
// 0.25 floor via unlockEscrowCap, fee gate <=100x, refill locked.
const UNLOCK_QUESTIONS = [
  "Explain how proof-of-stake finality gadgets reach agreement and what can stall them. /no_think",
  "Summarize the main causes of ocean acidification and their measured rates. /no_think",
  "How does a compiler turn source code into machine code, stage by stage? /no_think",
  "Explain why antibiotic resistance spreads and which interventions slow it. /no_think",
  "Describe how GPS positioning works and its main error sources. /no_think",
  "What determines a star's lifetime and end state? /no_think",
];
async function unlock(dry, simBalance = null) {
  const id = `ul-${Date.now()}`;
  const result = (outcome, extra = {}) => {
    console.log(JSON.stringify({ event: "unlock_result", outcome, id, dry, ...extra }));
    return outcome;
  };
  const lock = dry ? null : acquireCheckLock();
  if (lock && lock.heldBy !== undefined) return result("skipped", { reason: "check lock held" });
  if (!dry) {
    cleanStaleRunning();
    if (activeCount() > 0) { releaseCheckLock(lock); return result("skipped", { reason: "multiturn session active (holds wallet spend.lock)" }); }
  }
  const { pair, client, api } = await connect();
  try {
    const f = await chainFacts(api, pair.address);
    const balance = simBalance ?? f.balance;
    if (f.multX > FEE_GATE_X) return result("skipped", { reason: `fee gate ${f.multX}x`, balance });
    const capInfo = unlockEscrowCap(balance, f.multX, tipFlop(f.multX));
    log({ event: "unlock_plan", id, balance, multX: f.multX, escrowCap: capInfo.cap, bareFeeEst: capInfo.bareFeeEst, dry });
    if (capInfo.outcome === "skipped") return result("skipped", { reason: "escrow cap <0.55", balance, escrowCap: capInfo.cap });
    const escrowCap = capInfo.cap;
    if (!dry) {
      const rec0 = await reconcileAllExpiredJournals(api, pair, f.head);
      if (rec0.stillUnresolved) return result("skipped", { reason: "unresolved spend still active/unreconciled", balance });
    }
    const capPlanck = BigInt(Math.round(escrowCap * 1e6)) * 1_000_000_000_000n;
    const maxRate = await maxEscrowRate(api, { minSecs: 600, escrowPlanck: capPlanck });
    const { pool, funnel } = await buildPool({ log, exclude: new Set(), maxEscrowRate: maxRate, maxMinEscrow: escrowCap });
    log({ event: "unlock_pool", id, gated: pool.length, funnel });
    if (!pool.length) return result("preopen_failed", { reason: "pool empty", balance, escrowCap });
    const catalog = await cc.fetchCatalog("https://gateway.testnet.flop.network", fetch);
    const entry = catalog.find((c) => c.id === MODEL);
    if (!entry) return result("preopen_failed", { reason: "model not in catalog" });
    for (let attempt = 1; attempt <= Math.min(6, pool.length); attempt++) {
      const cand = pool[attempt - 1];
      const { miner, endpoint } = cand;
      const { escrow, escrowPlanck } = pickUnlockEscrow(cand.minEscrow, escrowCap);
      let plan;
      try {
        plan = await escrowWindowPlan(api, miner, cand.cap, { desiredSecs: 1200, minSecs: 600, minSettleableGn: 0n, escrowPlanck });
      } catch (e) {
        log({ event: "unlock_candidate_skip", id, attempt, miner, escrow, reason: String(e.message || e).slice(0, 200) });
        continue;
      }
      log({ event: "unlock_candidate", id, attempt, miner, endpoint, minEscrow: cand.minEscrow, escrow, ...plan });
      if (dry) return result("skipped", { reason: "dry-run plan only", balance, escrowCap, escrow, miner, windowSeconds: plan.windowSeconds, settleableGn: plan.settleableGn });
      const model = cc.directModelFromCatalog(entry, miner, Date.now());
      const head = await api.rpc.chain.getFinalizedHead();
      const at = await api.at(head);
      const PRECISIONS = ["FP32", "FP16", "BF16", "INT8", "INT4", "Mixed"];
      const raw = await at.query.modelRegistry.measuredRoots(model.identity.modelHash, PRECISIONS[model.identity.precision]);
      if (!raw?.isSome) continue;
      const identity = { ...model.identity, measuredRoot: raw.unwrap().toU8a(true) };
      const info = await probeInfo(cand, 6000);
      const enclaveKey = normalizeEnclaveKeyHex(info.enclaveKey);
      if (!info.ready || !enclaveKey) continue;
      const journalDir = `${BASE}/state/unlock-bare/journal-${id}-a${attempt}`;
      mkdirSync(journalDir, { recursive: true, mode: 0o700 });
      const journal = new cc.FileSpendJournal(journalDir, GENESIS, pair.address);
      const rec = { id, channelId: null, miner, endpoint, turnsDone: 0, journalDir, allowanceNeedBlock: null };
      const capture = (record) => {
        captureChannelRecord(rec, record);
        if (record.state === "open" && record.channel) appendOpenChannel(record.channel);
      };
      const origPut = journal.putChannel.bind(journal);
      journal.putChannel = async (record) => { capture(record); return origPut(record); };
      setTipEnv(f.multX);
      const tapi = tippedApi(api, f.multX);
      const submitter = patientSubmitter(new cc.FlopChainSubmitter(tapi, client.signer, true), api);
      const worst = (envelope) => cc.worstCaseTurnGn(model.price, model.contextLength, envelope);
      const captured = { channelId: null, key: null };
      const fetchImpl = minerFetch(endpoint, captured);
      const rt = await cc.createLongSessionRuntime({ api: tapi, endpoint, miner, turnTimeoutSeconds: 180, fetchImpl });
      const origConnect = rt.connect.bind(rt);
      rt.connect = async (channelId, key, expected, onFrame) => { captured.channelId = channelId; captured.key = key; return origConnect(channelId, key, expected, onFrame); };
      rt.offers = async () => [];
      rt.requestOffer = async () => [];
      const openGuard = createOpenGuard();
      let sess = null, totalGn = 0n;
      try {
        sess = await cc.LongSession.open({
          api: tapi, runtime: rt, submitter, journal, miner, endpoint, modelIdentity: identity,
          fetchImpl, enclaveKey: hexToU8a(enclaveKey),
          windowSeconds: plan.windowSeconds, minOfferWindowSeconds: Math.min(600, plan.windowSeconds),
          maxLockSeconds: Math.max(7200, plan.windowSeconds),
          maxChannelPlanck: escrowPlanck, minChannelPlanck: escrowPlanck, topUpPlanck: escrowPlanck,
          budgetPlanck: escrowPlanck, maxFeeMultiplierRaw: 100n * 10n ** 18n,
          maxTurns: 2, worstCaseTurnGn: worst, turnTimeoutSeconds: 180,
          beforeSpend: async (kind) => {
            openGuard.assertSpend(kind);
            try {
              const best = await api.rpc.chain.getHeader();
              const capacity = await cc.readMinerCapacity(api, miner, best.hash);
              if (capacity && !capacity.fits) throw new Error(`miner capacity full at beforeSpend (${capacity.reason || "no fit"})`);
            } catch (e) { if (/capacity full/.test(String(e.message || e))) throw e; }
            const info2 = await probeInfo(cand, 6000);
            if (!info2.ready || normalizeEnclaveKeyHex(info2.enclaveKey) !== enclaveKey)
              throw new Error("enclave_key rotated/not ready at beforeSpend; skipping candidate pre-open");
            if (kind === "open") openGuard.markOpen();
          },
        });
        const q = UNLOCK_QUESTIONS[Math.floor(Date.now() / 1000) % UNLOCK_QUESTIONS.length];
        const turns = [
          { messages: [{ role: "user", content: "Reply with a one-sentence readiness confirmation. /no_think" }], max_tokens: 64 },
          { messages: [{ role: "user", content: q }], max_tokens: 256 },
        ];
        for (let turn = 0; turn < 2; turn++) {
          const res = await sess.turn({ version: "flop.chat-turn.v1", model: MODEL, ...turns[turn] },
            { requestId: `${id}-t${turn}`, onText: () => {} });
          totalGn += res.receipt.gN;
          rec.channelId = res.channelId; rec.turnsDone = turn + 1;
          log({ event: "unlock_turn_done", id, turn, channelId: rec.channelId, gN: res.receipt.gN.toString() });
        }
        await allowanceWait(api, rec, totalGn);
        const report = await timedClose(sess, id, 360_000);
        const sdkClosed = reportChannelClosed(report, rec.channelId);
        let resendOk = false;
        if (!sdkClosed) {
          try {
            const { api: freshApi } = await connectApi({ onSkip: () => {} });
            try { resendOk = await resendCooperativeClose(rec, freshApi); } finally { await freshApi.disconnect().catch(() => {}); }
          } catch (e) { log({ event: "unlock_resend_error", id, message: String(e.message || e).slice(0, 200) }); }
        }
        let closed = false, closedHead = null;
        for (let i = 0; i < 12 && rec.channelId; i++) {
          const finHash = await api.rpc.chain.getFinalizedHead();
          closedHead = (await api.rpc.chain.getHeader(finHash)).number.toNumber();
          const chOpt = await api.query.computeChannel.channels.at(finHash, rec.channelId);
          const ch = chOpt?.isSome ? chOpt.unwrap() : null;
          const state = ch ? Object.keys(ch.state.toJSON())[0] : null;
          if (state && /closed/i.test(state)) { closed = true; break; }
          await new Promise((r) => setTimeout(r, 10000));
        }
        if (closed) {
          // Closed alone != cooperative full settle (timeout/finalize
          // also close). flopscan decides; estimate only on SDK proof.
          let fs = await flopscanChannel(rec.channelId, pair.address);
          if (!fs) { await new Promise((r) => setTimeout(r, 5000)); fs = await flopscanChannel(rec.channelId, pair.address); }
          const fsText = JSON.stringify(fs || {});
          if (fs && /refund|timedout/i.test(fsText))
            return result("opened_unsettled", { channelId: rec.channelId, miner, escrow, reason: "closed_refunded" });
          let paid = null, estimated = false;
          if (fs && /paid|settled/i.test(fsText)) {
            paid = Number(fs.minerPaid ?? fs.miner_paid);
            if (paid > 1e6) paid = paid / 1e18;
            if (!(paid > 0)) paid = null;
          }
          if (paid === null && (sdkClosed || (resendOk && (!rec.endBlock || (closedHead !== null && closedHead < rec.endBlock))))) {
            paid = escrow * 0.85; estimated = true;
          }
          if (paid === null)
            return result("closed_unconfirmed", { channelId: rec.channelId, miner, escrow, totalGn: totalGn.toString() });
          const lockPath = `${BASE}/state/cycle-lock.json`;
          const cur = readJson(lockPath, {});
          const cum = Number(cur.cumulativeMinerPaid || 0) + paid;
          const ids = [...new Set([...(cur.reconciledChannelIds || []), rec.channelId])].slice(-20);
          writeJson(lockPath, { cumulativeMinerPaid: Math.round(cum * 1e10) / 1e10, settledAt: cum >= 0.425 ? (cur.settledAt || Math.floor(Date.now() / 1000)) : cur.settledAt ?? null, reconciledChannelIds: ids });
          if (cum >= 0.425) appendFileSync(`${BASE}/state/settled-since-grant`, "");
          try {
            const oc = `${BASE}/state/open-channels.txt`;
            const keep = readFileSync(oc, "utf8").split("\n").filter((l) => l.trim() && l.trim() !== rec.channelId);
            const { writeFileSync } = await import("node:fs");
            writeFileSync(oc, keep.map((l) => l + "\n").join(""));
          } catch {}
          return result("settled", { channelId: rec.channelId, miner, escrow, minerPaid: paid, minerPaidEstimated: estimated, cumulativeMinerPaid: cum, totalGn: totalGn.toString() });
        }
        if (rec.channelId) appendOpenChannel(rec.channelId);
        return result("opened_unsettled", { channelId: rec.channelId, miner, escrow, totalGn: totalGn.toString() });
      } catch (e) {
        if (!rec.channelId) { const jc = journalClaim(rec); if (jc?.channelId) rec.channelId = jc.channelId; }
        const entries = journalEntries(rec);
        const dead = e?.code === "OPEN_TX_DEAD";
        const presign = !!(rec.channelId && Array.isArray(entries) && !hasReserveEntry(entries, rec.channelId));
        const preOpenNoChannel = !rec.channelId && (!Array.isArray(entries) || entries.length === 0);
        log({ event: "unlock_attempt_error", id, attempt, miner, dead, presign, preOpenNoChannel, channelId: rec.channelId, message: String(e.message || e).slice(0, 300) });
        if (isFrozenOrUnconfirmed(e)) {
          if (rec.channelId && hasReserveEntry(entries, rec.channelId)) {
            appendOpenChannel(rec.channelId);
            return result("opened_unsettled", { channelId: rec.channelId, miner, escrow, error: String(e.message || e).slice(0, 200) });
          }
          return result("preopen_failed", { miner, escrow, error: String(e.message || e).slice(0, 200) });
        }
        if ((dead || presign || preOpenNoChannel) && rec.turnsDone < 1) continue;
        if (rec.channelId) { appendOpenChannel(rec.channelId); return result("opened_unsettled", { channelId: rec.channelId, miner, escrow, error: String(e.message || e).slice(0, 200) }); }
        return result("preopen_failed", { miner, escrow, error: String(e.message || e).slice(0, 200) });
      } finally {
        try { await sess?.close?.(); } catch {}
        try { await journal.release(); } catch {}
      }
    }
    return result("preopen_failed", { reason: "all candidates skipped", balance, escrowCap });
  } finally {
    await client.disconnect().catch(() => {});
    if (lock) releaseCheckLock(lock);
  }
}

const mode = process.argv[2];
if (mode === "--check") await check(false);
else if (mode === "--dry-run") await check(true);
else if (mode === "--session") await session(process.argv[3]);
else if (mode === "--watch") await watch();
else if (mode === "--unlock") await unlock(false);
else if (mode === "--unlock-dry-run") await unlock(true, process.argv[3] ? Number(process.argv[3]) : null);
else { console.error("usage: --check|--dry-run|--session <id>|--watch|--unlock|--unlock-dry-run [simBalance]"); process.exit(2); }
process.exit(0);
