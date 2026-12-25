// multiturn_run.mjs — FLOP Testnet multi-turn Phase 1 (SAI delegated decision 2026-12-18).
// Ramp: parallel 1 until 2 consecutive settled-PAID with mint confirmed, then parallel 2.
// Params: escrow 1.0 hard budget cap (no topUp), 32 turns, max_tokens 1024/turn,
// windowSeconds 14400, cap>=5000 qwen3-14b miners only (no sslip.io), fee gate
// nextFeeMultiplier >50x => do not open (raised from 35x 2026-12-19 cap-100 era; 35x never opened at 85-100x multiplier). Self forceSettle/finalize authorized for
// our own multi-turn channels (miner gets 20min post-close, hard deadline endBlock-30min).
// Multi-turn channels are NEVER added to state/open-channels.txt (heartbeat timeout
// list voided the 2026-12-18 test mint); channel_timeout.mjs also excludes them.
// VM replacement: all state/journal on disk under state/multiturn/ (700); --watch
// recovers claim from journal even if the session process died. Single identity,
// Testnet only, never --new-wallet. Secrets never printed.
// Modes: --check (gate/slot, spawn detached session) | --session <id> | --watch | --dry-run
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, openSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { Keyring } from "./local/node_modules/@polkadot/keyring/index.js";
import { cryptoWaitReady } from "./local/node_modules/@polkadot/util-crypto/index.js";
import * as sdk from "./local/node_modules/@flop-labs/sdk/dist/index.js";
import { withTxLock } from "./local/tx_lock.mjs";
import { connectSdkClient } from "./local/rpc_failover.mjs"; // Batch A: genesis-verified backup RPC failover

const cc = sdk.computeChannel;
const BASE = "/home/hatch/workspace/flop-testnet";
const MT = `${BASE}/state/multiturn`;
const MODEL = "qwen/qwen3-14b";
const ESCROW = 1_000_000_000_000_000_000n; // 1.0 FLOP hard cap
const TURNS = 32, FEE_GATE_X = 50, RESERVE = 1.5, MIN_BALANCE = 15; // supplement: <15 unlock-only
// BATCH1 (2026-12-25): multi-turn is NON-unlock spend; survival floor
// 2*unlockCost+0.25 (unlockCost=0.55+est fee+0.03 tip) replaces flat 1.5
// as projected-balance floor. Fee gate 50x unchanged; SUPPLEMENT
// 2026-12-25 fund priority: balance <15 = 100% minimal-unlock rolling,
// no multi-turn; min balance to open raised 10 -> 15 (batch2 revisits).
// SAFETY 2026-12-25: tip syncs to landed-refund effective tip if recorded
try { const _et = JSON.parse(readFileSync(`${BASE}/state/effective-tip.json`, 'utf8')); if (_et.tipPlanck) process.env.FLOP_TIP_PLANCK = _et.tipPlanck; } catch {}
process.env.FLOP_TIP_PLANCK = process.env.FLOP_TIP_PLANCK || "30000000000000000"; // 0.03 default tip via SDK patch (open/forceSettle/finalize)
// Plan said cap>=5000 (channel snapshotCap scale, edge-31 was 5875); pre-open
// minerCapacityReservationRate runs ~4200 for typical 14B (measured 2026-12-18),
// 15115 outliers exist. Filter rate>=4000, rank prefers higher rate: allowance
// = rate x 4800 blocks, 4200 -> 20.2M Gn / payable cap ~0.40.
const GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
mkdirSync(`${MT}/logs`, { recursive: true, mode: 0o700 });
const log = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o }, (_, v) => typeof v === "bigint" ? v.toString() : v));
const alert = (msg) => { appendFileSync(`${MT}/ALERT.txt`, `${new Date().toISOString()} ${msg}\n`); log({ event: "ALERT", msg }); };

const readJson = (p, dflt) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return dflt; } };
const writeJson = (p, v) => writeFileSync(p, JSON.stringify(v, (_, x) => typeof x === "bigint" ? x.toString() : x, 2), { mode: 0o600 });
const channels = () => readJson(`${MT}/channels.json`, []);
const saveChannels = (c) => writeJson(`${MT}/channels.json`, c);
const ramp = () => readJson(`${MT}/ramp.json`, { streak: 0, paused: false, pauseReason: null, updatedAt: null });
const saveRamp = (r) => writeJson(`${MT}/ramp.json`, { ...r, updatedAt: new Date().toISOString() });
const ACTIVE = ["running", "awaiting_settle", "force_settled", "closed_unconfirmed"];
const pidAlive = (pid) => { try { return pid && (process.kill(pid, 0), true); } catch { return false; } };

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
  const [mult, acct, head] = await Promise.all([
    api.query.transactionPayment.nextFeeMultiplier(),
    api.query.system.account(addr),
    api.rpc.chain.getHeader(),
  ]);
  return { multX: Number(BigInt(mult.toString())) / 1e18, balance: Number(BigInt(acct.data.free.toString())) / 1e18, head: head.number.toNumber() };
}
// Projected free balance after opening one channel: escrow 1.0 + est open
// fee (mult x 0.0119, same estimator as daily_run.sh) + tip + 0.02 buffer.
// Free balance already excludes escrow locked in active channels, so
// parallel slots are accounted by the chain read itself.
// REVIEW1 P1-6.1: tip is the effective FLOP_TIP_PLANCK (synced from
// state/effective-tip.json above, ~0.10 at 100x), not a hardcoded 0.03 —
// survival floor at 100x is 3.93, not 3.79.
function tipFlop() { return Number(BigInt(process.env.FLOP_TIP_PLANCK || "30000000000000000")) / 1e18; }
function projectedAfterOpen(f) { return f.balance - 1.0 - f.multX * 0.0119 - tipFlop() - 0.02; }
function survivalFloor(f) { return 2 * (0.55 + f.multX * 0.0119 + tipFlop()) + 0.25; }
function reserveOk(f) { return projectedAfterOpen(f) >= survivalFloor(f); }
function slotLimit(balance) {
  const r = ramp();
  if (r.paused) return 0;
  if (balance < MIN_BALANCE) return 0;
  let lim = r.streak >= 2 ? 2 : 1;
  if (balance < 50) lim = Math.min(lim, 1);
  return lim;
}
function activeCount() {
  return channels().filter((c) => ACTIVE.includes(c.status) && (c.status !== "running" || pidAlive(c.pid) || Date.now() - Date.parse(c.startedAt) < 3 * 3600e3)).length;
}

// ---------- miner selection: expected-Gn ranking (14B x success), cap>=5000 on chain ----------
async function pickMiners(api, exclude) {
  const cands = readJson(`${BASE}/state/candidates.json`, [])
    .filter((c) => c.model === MODEL && c.ready && c.min_escrow <= 1.0 && !/sslip\.io/.test(c.endpoint) && !exclude.has(c.miner))
    // Kiyo overlay fields come via candidates.json (daily_run annotates);
    // 6h success + vs_model factor when present, else old expected-Gn.
    .sort((a, b) => {
      const score = (c) => {
        const sr = (typeof c.kiyo_success === "number" && (c.kiyo_n_open ?? 0) >= 5) ? c.kiyo_success : (c.success_rate ?? 0);
        const vs = (typeof c.kiyo_vs_model === "number" && (c.kiyo_n_open ?? 0) >= 5) ? 0.8 + 0.2 * Math.min(c.kiyo_vs_model, 2.5) : 1.0;
        return 14 * sr * vs + (c.settled_1h ?? 0) / 1000;
      };
      return score(b) - score(a);
    });
  // note: rate checked on-chain below; first 10 by expected-Gn probed
  const out = [];
  for (const c of cands.slice(0, 10)) {
    try {
      const cap = await api.query.computeChannel.minerCapacityReservationRate(c.miner);
      const capVal = BigInt(cap.toString());
      log({ event: "miner_cap", miner: c.miner, endpoint: c.endpoint, cap: capVal.toString(), success: c.success_rate, settled1h: c.settled_1h, inProgress: c.in_progress });
      if (capVal >= 4000n) out.push({ ...c, cap: capVal.toString() });
    } catch (e) { log({ event: "miner_cap_error", miner: c.miner, message: String(e.message || e).slice(0, 200) }); }
    if (out.length >= 3) break;
  }
  return out;
}

// ---------- --check / --dry-run ----------
async function check(dry) {
  if (!existsSync(`${MT}/enabled`)) { log({ event: "check_skip", reason: "multiturn not enabled (no state/multiturn/enabled)" }); return; }
  const r = ramp();
  if (r.paused) { log({ event: "check_skip", reason: "ramp paused", pauseReason: r.pauseReason }); return; }
  const { pair, client, api } = await connect();
  try {
    const f = await chainFacts(api, pair.address);
    const lim = slotLimit(f.balance), act = activeCount();
    log({ event: "check", multX: f.multX, balance: f.balance, head: f.head, streak: r.streak, slotLimit: lim, active: act, dry });
    if (f.multX > FEE_GATE_X && !(dry && process.env.MT_DRY_FORCE)) { log({ event: "check_skip", reason: `fee gate: multiplier ${f.multX}x > ${FEE_GATE_X}x` }); return; }
    if (f.balance < MIN_BALANCE) { log({ event: "check_skip", reason: `balance ${f.balance} <${MIN_BALANCE} (unlock-only below 15)` }); return; }
    if (!reserveOk(f)) { log({ event: "check_skip", reason: `survival floor ${survivalFloor(f).toFixed(4)} would break: projected ${projectedAfterOpen(f).toFixed(4)} after escrow 1.0 + est fee ${(f.multX * 0.0119).toFixed(4)}` }); return; }
    if (act >= lim) { log({ event: "check_skip", reason: `slots full ${act}/${lim}` }); return; }
    const miners = await pickMiners(api, new Set(channels().filter((c) => ACTIVE.includes(c.status)).map((c) => c.miner)));
    if (!miners.length) { log({ event: "check_skip", reason: "no rate>=4000 candidate" }); return; }
    log({ event: "check_ok", miner: miners[0].miner, endpoint: miners[0].endpoint, cap: miners[0].cap });
    if (dry) { log({ event: "dry_run_no_launch" }); return; }
    const id = `mt-${Date.now()}`;
    const rec = { id, channelId: null, miner: miners[0].miner, endpoint: miners[0].endpoint, status: "running", startedAt: new Date().toISOString(), turnsDone: 0, totalGn: "0", journalDir: `${MT}/journal-${id}`, pid: null };
    const all = channels(); all.push(rec); saveChannels(all);
    const out = openSync(`${MT}/logs/${id}.log`, "a");
    const child = spawn(process.execPath, [`${BASE}/multiturn_run.mjs`, "--session", id], { detached: true, stdio: ["ignore", out, out] });
    rec.pid = child.pid; saveChannels(all);
    child.unref();
    log({ event: "launched", id, pid: child.pid, miner: rec.miner, endpoint: rec.endpoint });
  } finally { await client.disconnect().catch(() => {}); }
}

// ---------- --session ----------
const TOPICS = [
  "the Swiss Patent Office years and the 1905 papers", "the photoelectric effect and Planck's quantum hypothesis",
  "Brownian motion and the reality of atoms", "special relativity and the constancy of light speed",
  "mass-energy equivalence and its experimental confirmations", "general relativity and the equivalence principle",
  "the 1919 eclipse expedition and Eddington", "the Nobel Prize of 1921 and why it was not for relativity",
  "Einstein and Bohr: the EPR argument", "gravitational waves from prediction to LIGO",
  "the cosmological constant: blunder or prophecy", "Bose-Einstein condensates",
  "Einstein's later unified field theory attempts", "the EPR paradox and Bell tests",
  "Einstein and the atomic bomb: the Szilard letter", "quantum entanglement from philosophy to technology",
  "black holes: Schwarzschild, Hawking radiation and information", "the expanding universe and Hubble's law",
  "dark matter: evidence from Zwicky to galaxy rotation curves", "dark energy and the accelerating universe",
  "the cosmic microwave background and precision cosmology", "neutrinos: from Pauli's desperate remedy to oscillation",
  "the Higgs boson and the Large Hadron Collider", "quantum computing: qubits, error correction, supremacy claims",
  "superconductivity from Kamerlingh Onnes to high-temperature cuprates", "the Standard Model and its open cracks",
  "string theory: promise, criticism and testability", "loop quantum gravity and discrete spacetime",
  "the arrow of time and entropy", "life's origin: chemistry to the first cells",
  "exoplanets and the search for biosignatures", "a final synthesis: what a century of physics changed about space, time, matter and light",
];
async function session(id) {
  const all = channels(); const rec = all.find((c) => c.id === id);
  if (!rec) { log({ event: "session_error", id, message: "record not found" }); process.exit(2); }
  const save = () => saveChannels(all);
  const { pair, client, api } = await connect();
  try {
    const f = await chainFacts(api, pair.address);
    log({ event: "session_start", id, multX: f.multX, balance: f.balance });
    if (f.multX > FEE_GATE_X) { rec.status = "failed_preopen"; rec.note = `fee gate ${f.multX}x`; save(); return; }
    if (f.balance < MIN_BALANCE) { rec.status = "failed_preopen"; rec.note = `balance ${f.balance} <${MIN_BALANCE} (unlock-only below 15)`; save(); return; }
    if (!reserveOk(f)) { rec.status = "failed_preopen"; rec.note = `survival floor ${survivalFloor(f).toFixed(4)} would break: projected ${projectedAfterOpen(f).toFixed(4)}`; save(); return; }
    const catalog = await cc.fetchCatalog("https://gateway.testnet.flop.network", fetch);
    const entry = catalog.find((c) => c.id === MODEL);
    if (!entry) throw new Error("model not in catalog");
    const exclude = new Set();
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      // Re-verify before EVERY attempt with fresh chain facts: a capacity-
      // full/failed attempt may have burned the open fee, and the multiplier
      // may have moved since session_start. Hard reserve must still hold.
      if (attempt > 1) {
        const f2 = await chainFacts(api, pair.address);
        log({ event: "session_attempt_recheck", id, attempt, multX: f2.multX, balance: f2.balance, projectedAfterOpen: Number(projectedAfterOpen(f2).toFixed(4)) });
        if (f2.multX > FEE_GATE_X) { lastErr = new Error(`fee gate ${f2.multX}x before attempt ${attempt}`); break; }
        if (f2.balance < MIN_BALANCE) { lastErr = new Error(`balance ${f2.balance} <${MIN_BALANCE} before attempt ${attempt}`); break; }
        if (!reserveOk(f2)) { lastErr = new Error(`survival floor ${survivalFloor(f).toFixed(4)} would break before attempt ${attempt}: projected ${projectedAfterOpen(f2).toFixed(4)}`); break; }
      }
      const miners = attempt === 1 && rec.miner ? [{ miner: rec.miner, endpoint: rec.endpoint }] : await pickMiners(api, exclude);
      if (!miners.length) { lastErr = new Error("no rate>=4000 miner"); break; }
      const { miner, endpoint } = miners[0];
      exclude.add(miner);
      rec.miner = miner; rec.endpoint = endpoint; save();
      try {
        const model = cc.directModelFromCatalog(entry, miner);
        const head = await api.rpc.chain.getFinalizedHead();
        const at = await api.at(head);
        const PRECISIONS = ["FP32", "FP16", "BF16", "INT8", "INT4", "Mixed"];
        const raw = await at.query.modelRegistry.measuredRoots(model.identity.modelHash, PRECISIONS[model.identity.precision]);
        if (!raw?.isSome) throw new Error("no measured root");
        const identity = { ...model.identity, measuredRoot: raw.unwrap().toU8a(true) };
        mkdirSync(rec.journalDir, { recursive: true, mode: 0o700 });
        const journal = new cc.FileSpendJournal(rec.journalDir, GENESIS, pair.address);
        const submitter = new cc.FlopChainSubmitter(api, client.signer, true);
        const worst = (envelope) => cc.worstCaseTurnGn(model.price, model.contextLength, envelope);
        const sess = await cc.LongSession.open({
          api, submitter, journal, miner, endpoint, modelIdentity: identity,
          windowSeconds: 14400, minOfferWindowSeconds: 7200, maxLockSeconds: 28800,
          maxChannelPlanck: ESCROW, minChannelPlanck: ESCROW, topUpPlanck: "required",
          budgetPlanck: ESCROW, maxFeeMultiplierRaw: BigInt(FEE_GATE_X) * 10n ** 18n,
          maxTurns: TURNS, worstCaseTurnGn: worst, turnTimeoutSeconds: 600,
          indexerUrl: "https://mailbox.testnet.flop.network", walletEvidence: true,
        });
        const messages = [{ role: "system", content: "You are a meticulous science historian. Answer in rich detail with dates, names, primary sources and comparisons. Build on everything said earlier in this conversation and explicitly connect each answer to the previous ones. Write at length." }];
        let totalGn = 0n; const t0 = Date.now();
        for (let i = 0; i < TURNS; i++) {
          messages.push({ role: "user", content: `Turn ${i + 1} of ${TURNS}. Continue our long discussion with a detailed, source-rich analysis of ${TOPICS[i]}. Refer back to specific points from your earlier answers, contrast competing interpretations, quote or paraphrase primary documents where possible, and end with three open questions that the next turn should take up. Be thorough and do not summarize prematurely.` });
          const envelope = { version: "flop.chat-turn.v1", model: MODEL, messages: [...messages], max_tokens: 1024 };
          let text = ""; const ts = Date.now();
          const res = await sess.turn(envelope, { requestId: `${id}-t${i + 1}`, onText: (s) => { text += s; } });
          totalGn += res.receipt.gN;
          rec.channelId = res.channelId; rec.turnsDone = i + 1; rec.totalGn = totalGn.toString(); save();
          log({ event: "turn_done", id, turn: i + 1, channelId: res.channelId, gN: res.receipt.gN.toString(), totalGn: totalGn.toString(), secs: Math.round((Date.now() - ts) / 1000) });
          messages.push({ role: "assistant", content: text || "(empty reply)" });
        }
        rec.status = "awaiting_settle"; rec.turnsEndedAt = new Date().toISOString(); save();
        log({ event: "closing", id, turnsDone: rec.turnsDone, totalGn: totalGn.toString(), elapsedSecs: Math.round((Date.now() - t0) / 1000) });
        // close() hung 7min+ in the 2026-12-18 test: bound it, never kill turns,
        // watcher forceSettles from journal claim if miner does not settle.
        const report = await Promise.race([
          sess.close(),
          new Promise((res) => setTimeout(() => res(null), 600_000)),
        ]);
        if (report) log({ event: "closed", id, debited: report.debited.toString(), unresolved: report.unresolved, channels: report.channels });
        else log({ event: "close_timeout", id, note: "close() exceeded 600s; settle-watch will forceSettle" });
        rec.closeAttemptedAt = new Date().toISOString(); save();
        return;
      } catch (e) {
        lastErr = e;
        log({ event: "session_attempt_error", id, attempt, miner, code: e.code, message: String(e.message || e).slice(0, 500), channelId: rec.channelId });
        if (rec.channelId) { // channel open: never open another, watcher owns settlement
          rec.status = "awaiting_settle"; rec.turnsEndedAt = rec.turnsEndedAt || new Date().toISOString(); save();
          alert(`multiturn ${id} channel ${rec.channelId} error after open (${String(e.message || e).slice(0, 200)}); settle-watch owns it`);
          return;
        }
        // pre-open failure (capacity/no-offer): try next miner, max 3 attempts
      }
    }
    rec.status = "failed_preopen"; rec.note = String(lastErr?.message || lastErr).slice(0, 300); save();
    log({ event: "session_failed_preopen", id, note: rec.note });
  } finally { await client.disconnect().catch(() => {}); }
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
async function flopscanChannel(channelId) {
  try {
    const r = await fetch(`https://testnet.flopscan.io/api/channels/${channelId}`, { signal: AbortSignal.timeout(15000) });
    const d = await r.json();
    if (d && !d.error) return d;
  } catch {}
  return null;
}
function settleOutcome(rec, ok, detail, paidFlop = null) {
  const r = ramp();
  if (ok) {
    r.streak += 1; saveRamp(r);
    // Cycle-lock marker (SAI 2026-12-23): accumulate the REAL on-chain
    // minerPaid (REVIEW1 P1-6.2: hardcoded 0.85 locked single-turn unlock
    // even when actual paid was 0.09/0.365 < 0.425). Unknown paid adds 0 —
    // never fabricate. settledAt/flag only once cumulative >=0.425, same
    // as daily_run.sh. Reset on grant/agent_spend_missing.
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
    alert(`multiturn ${rec.id} settled PAID ${detail}; streak=${r.streak}${r.streak >= 2 ? " (parallel 2 unlocked)" : ""}`);
  } else {
    r.streak = 0; r.paused = true; r.pauseReason = `voided ${rec.id}: ${detail}`; saveRamp(r);
    rec.status = "refunded_void";
    alert(`multiturn ${rec.id} VOIDED ${detail}; streak reset, multi-turn PAUSED pending main-agent review`);
  }
}
async function watch() {
  const all = channels();
  const act = all.filter((c) => ACTIVE.includes(c.status));
  if (!act.length) { log({ event: "watch_idle" }); return; }
  const { pair, client, api } = await connect();
  try {
    const f = await chainFacts(api, pair.address);
    const submitter = new cc.FlopChainSubmitter(api, client.signer, true);
    const chainClient = new cc.ComputeChannelChainClient(submitter);
    for (const rec of act) {
      const jc = journalClaim(rec);
      if (jc?.channelId && !rec.channelId) rec.channelId = jc.channelId;
      if (jc?.endBlock) rec.endBlock = jc.endBlock;
      if (!rec.channelId) { log({ event: "watch_no_channel_yet", id: rec.id, status: rec.status }); continue; }
      const chOpt = await api.query.computeChannel.channels(rec.channelId);
      const stateType = chOpt?.isSome ? chOpt.unwrap().state.type : "gone";
      log({ event: "watch", id: rec.id, channelId: rec.channelId, status: rec.status, chainState: stateType, head: f.head, endBlock: rec.endBlock, turnsDone: rec.turnsDone });
      if (stateType === "gone" || /closed/i.test(stateType)) {
        if (rec.finalizeMinerPaid) { settleOutcome(rec, true, `minerPaid=${rec.finalizeMinerPaid}`, Number(rec.finalizeMinerPaid)); continue; }
        const fs = await flopscanChannel(rec.channelId);
        const s = JSON.stringify(fs || {});
        if (fs && /paid|settled/i.test(s) && !/refund|timedout/i.test(s)) {
          // normalize planck vs FLOP units before accumulating
          let paid = Number(fs.minerPaid ?? fs.miner_paid);
          if (!(paid > 0)) paid = null; else if (paid > 1e6) paid = paid / 1e18;
          rec.minerPaid = paid;
          settleOutcome(rec, true, `flopscan minerPaid=${rec.minerPaid}`, paid);
        } else if (fs && /refund|timedout/i.test(s)) {
          settleOutcome(rec, false, "flopscan timedout/REFUNDED");
        } else {
          rec.status = "closed_unconfirmed";
          log({ event: "watch_closed_unconfirmed", id: rec.id, note: "flopscan unavailable/ambiguous; will recheck, streak untouched" });
        }
        continue;
      }
      // still open
      if (rec.status === "running" && !pidAlive(rec.pid) && Date.now() - Date.parse(rec.startedAt) > 3 * 3600e3) {
        rec.status = "awaiting_settle"; rec.turnsEndedAt = rec.turnsEndedAt || new Date().toISOString();
        alert(`multiturn ${rec.id} runner dead/stale; settle-watch taking over channel ${rec.channelId}`);
      }
      if (rec.status === "force_settled") {
        if (rec.challengeEnd && f.head > Number(rec.challengeEnd) && (!rec.lastFinalizeAt || Date.now() - Date.parse(rec.lastFinalizeAt) > 600e3)) {
          rec.lastFinalizeAt = new Date().toISOString();
          try {
            const r = await withTxLock("finalize", () => chainClient.finalize(rec.channelId));
            rec.finalizeMinerPaid = (Number(r.minerPaid) / 1e18).toString();
            log({ event: "finalized", id: rec.id, minerPaid: rec.finalizeMinerPaid, txHash: r.txHash });
            settleOutcome(rec, true, `finalize minerPaid=${rec.finalizeMinerPaid}`, Number(rec.finalizeMinerPaid));
          } catch (e) { log({ event: "finalize_error", id: rec.id, message: String(e.message || e).slice(0, 300) }); }
        }
        continue;
      }
      if (rec.status === "awaiting_settle" && jc?.claim) {
        const closeAge = rec.closeAttemptedAt ? Date.now() - Date.parse(rec.closeAttemptedAt) : (rec.turnsEndedAt ? Date.now() - Date.parse(rec.turnsEndedAt) : 0);
        const blocksLeft = rec.endBlock ? rec.endBlock - f.head : Infinity;
        if (closeAge > 20 * 60e3 || blocksLeft < 600) { // 20min miner grace, or <~30min to expiry (3s blocks)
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

const mode = process.argv[2];
if (mode === "--check") await check(false);
else if (mode === "--dry-run") await check(true);
else if (mode === "--session") await session(process.argv[3]);
else if (mode === "--watch") await watch();
else { console.error("usage: --check|--dry-run|--session <id>|--watch"); process.exit(2); }
process.exit(0);
