// multiturn_run.mjs — FLOP Testnet multi-turn Batch B (2026-12-28).
// 100x surplus, pure cooperative settlement: escrow 1.0 hard cap, no
// topUp (max=min=budget=1.0, beforeSpend refuses topUp), parallel 1
// until 2 consecutive settled-PAID with on-chain voucher increase,
// then parallel 2. MIN_BALANCE 15 + survival floor gate non-unlock
// spend. Fee gate 100x (maxFeeMultiplierRaw 100n*10n**18n).
// settle-watch paymentInfo hard gate: forceSettle+finalize estimated
// fees >1.5 FLOP => never auto-submit, ALERT + keep journal claim.
// 12-turn prefill engine: Turn0 warmup max64, Turn1 long corpus
// analysis, Turns2-12 follow-ups, /no_think, max_tokens 256, sliding
// context (corpus first turn + latest pair) within max_model_len-1500.
// Multi-turn channels never enter state/open-channels.txt except
// 0-receipt expired handoff; channel_timeout excludes maxDuration
// >3600 structurally. Finalized head/state only for expiry decisions.
// Modes: --check | --dry-run (no enabled needed, never launches) |
// --session <id> | --watch. Single identity, Testnet only.
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, openSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { Keyring } from "./local/node_modules/@polkadot/keyring/index.js";
import { cryptoWaitReady } from "./local/node_modules/@polkadot/util-crypto/index.js";
import * as sdk from "./local/node_modules/@flop-labs/sdk/dist/index.js";
import { withTxLock } from "./local/tx_lock.mjs";
import { connectSdkClient } from "./local/rpc_failover.mjs";
import { buildPool, probeReady, FLOPSCAN_UA } from "./local/multiturn_pool.mjs";

const cc = sdk.computeChannel;
const BASE = "/home/hatch/workspace/flop-testnet";
const MT = `${BASE}/state/multiturn`;
const MODEL = "qwen/qwen3-14b";
const ESCROW = 1_000_000_000_000_000_000n; // exactly 1.0 FLOP in planck
const MT_WINDOW_DESIRED_SECS = 3600, MT_WINDOW_MIN_SECS = 1800;
const TURNS = 13; // Turn0 warmup + Turn1 corpus + Turns2-12 follow-ups
const FEE_GATE_X = 100, MIN_BALANCE = 15;
const SETTLE_FEE_GATE = 1.5; // forceSettle+finalize paymentInfo sum cap
const GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
mkdirSync(`${MT}/logs`, { recursive: true, mode: 0o700 });
const log = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o }, (_, v) => typeof v === "bigint" ? v.toString() : v));
const alert = (msg) => { appendFileSync(`${MT}/ALERT.txt`, `${new Date().toISOString()} ${msg}\n`); log({ event: "ALERT", msg }); };
const readJson = (p, dflt) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return dflt; } };
const writeJson = (p, v) => writeFileSync(p, JSON.stringify(v, (_, x) => typeof x === "bigint" ? x.toString() : x, 2), { mode: 0o600 });
const channels = () => readJson(`${MT}/channels.json`, []);
const saveChannels = (c) => writeJson(`${MT}/channels.json`, c);
const ramp = () => readJson(`${MT}/ramp.json`, { streak: 0, voucherStreak: 0, paused: false, pauseReason: null });
const saveRamp = (r) => writeJson(`${MT}/ramp.json`, { ...r, updatedAt: new Date().toISOString() });
const ACTIVE = ["running", "awaiting_settle", "force_settled", "closed_unconfirmed"];
const pidAlive = (pid) => { try { return pid && (process.kill(pid, 0), true); } catch { return false; } };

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
function tippedApi(api, multX) {
  const tip = tipPlanckFor(multX);
  const wrapExtrinsic = (ext) => new Proxy(ext, {
    get(t, prop, recv) {
      const v = Reflect.get(t, prop, t);
      if (prop === "signAsync" && typeof v === "function") {
        return (...args) => {
          // signAsync(pair[, opts]) | signAsync(addr, {signer, nonce, era, blockHash})
          // Inject tip ONLY; preserve era/nonce/blockHash/signer exactly.
          const optsIdx = args.findIndex((a) => a && typeof a === "object" && !a.address && !a.publicKey);
          if (optsIdx >= 0) { if (args[optsIdx].tip === undefined) args[optsIdx] = { ...args[optsIdx], tip }; }
          else args.push({ tip });
          return v.apply(t, args);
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
  const r = ramp();
  if (r.paused || balance < MIN_BALANCE) return 0;
  return (r.streak >= 2 && (r.voucherStreak ?? 0) >= 2) ? 2 : 1;
}
function activeCount() {
  return channels().filter((c) => ACTIVE.includes(c.status) && (c.status !== "running" || pidAlive(c.pid) || Date.now() - Date.parse(c.startedAt) < 3 * 3600e3)).length;
}
const poolRow = (c) => ({
  miner: c.miner, operator: c.operator, endpoint: c.endpoint, cap: c.cap, freePlaces: c.freePlaces,
  coopRate: c.coopRate, closed: c.closed, subsetRate: c.subsetRate, subsetClosed: c.subsetClosed,
  kiyoSuccess: c.kiyoSuccess, kiyoN: c.kiyoN, typicalGn: c.typicalGn, minEscrow: c.minEscrow, source: c.source, catalogAdmitted: c.catalogAdmitted ?? null, gateReasons: c.gateReasons,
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
async function escrowWindowPlan(api, miner, fallbackRate) {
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
  const maxBlocksByEscrow = ESCROW / (rate * tariff);
  const desiredBlocks = (BigInt(MT_WINDOW_DESIRED_SECS) * 1000n + blockMs - 1n) / blockMs;
  let windowBlocks = desiredBlocks;
  if (windowBlocks > maxUnconsentedBlocks) windowBlocks = maxUnconsentedBlocks;
  if (windowBlocks > maxBlocksByEscrow) windowBlocks = maxBlocksByEscrow;
  const windowSeconds = Number(windowBlocks * blockMs / 1000n);
  const floorPlanck = rate * windowBlocks * tariff;
  const plan = { miner, rate: rate.toString(), tariff: tariff.toString(), windowBlocks: windowBlocks.toString(), windowSeconds, floorPlanck: floorPlanck.toString(), escrowPlanck: ESCROW.toString() };
  if (floorPlanck > ESCROW) throw new Error(`escrow window floor ${floorPlanck} exceeds ESCROW ${ESCROW}`);
  if (windowSeconds < MT_WINDOW_MIN_SECS) throw new Error(`escrow window ${windowSeconds}s < ${MT_WINDOW_MIN_SECS}s at rate ${rate} (bare floor would exceed escrow 1.0); skipping miner`);
  return plan;
}

// ---------- --check / --dry-run ----------
async function check(dry) {
  if (!dry && !existsSync(`${MT}/enabled`)) { log({ event: "check_skip", reason: "multiturn not enabled (no state/multiturn/enabled)" }); return; }
  const r = ramp();
  if (r.paused && !dry) { log({ event: "check_skip", reason: "ramp paused", pauseReason: r.pauseReason }); return; }
  const { pair, client, api } = await connect();
  try {
    const f = await chainFacts(api, pair.address);
    setTipEnv(f.multX);
    const lim = slotLimit(f.balance), act = activeCount();
    log({ event: "check", multX: f.multX, balance: f.balance, head: f.head, streak: r.streak, voucherStreak: r.voucherStreak ?? 0, slotLimit: lim, active: act, dry, enabled: existsSync(`${MT}/enabled`) });
    const { pool, nearMiss, funnel } = await buildPool({ log, exclude: new Set(channels().filter((c) => ACTIVE.includes(c.status)).map((c) => c.miner)) });
    log({ event: "pool_funnel", ...funnel });
    log({ event: "pool_top10", candidates: pool.slice(0, 10).map(poolRow) });
    if (nearMiss.length) log({ event: "pool_near_miss_top10", candidates: nearMiss.slice(0, 10).map(poolRow) });
    if (f.multX > FEE_GATE_X) { log({ event: "check_skip", reason: `fee gate: multiplier ${f.multX}x > ${FEE_GATE_X}x` }); return; }
    if (f.balance < MIN_BALANCE) { log({ event: "check_skip", reason: `balance ${f.balance} <${MIN_BALANCE}` }); return; }
    if (!reserveOk(f)) { log({ event: "check_skip", reason: `survival floor ${survivalFloor(f).toFixed(4)} would break: projected ${projectedAfterOpen(f).toFixed(4)}` }); return; }
    if (act >= lim) { log({ event: "check_skip", reason: `slots full ${act}/${lim}` }); return; }
    if (!pool.length) { log({ event: "check_skip", reason: "dynamic pool empty after hard gates (see pool_near_miss_top10)" }); return; }
    log({ event: "check_ok", miner: pool[0].miner, endpoint: pool[0].endpoint, cap: pool[0].cap, operator: pool[0].operator });
    if (dry) {
      for (const c of pool.slice(0, 3)) {
        try { log({ event: "escrow_plan_dry_run", ...(await escrowWindowPlan(api, c.miner, c.cap)) }); }
        catch (e) { log({ event: "escrow_plan_dry_run_skip", miner: c.miner, error: String(e.message || e).slice(0, 300) }); }
      }
      log({ event: "dry_run_no_launch" }); return;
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
  const main = CORPORA[i] || { title: "science", body: "" };
  // assemble ~48k chars (~12k tokens) from rotating real long texts
  let body = main.body || "";
  let j = i;
  while (body.length < 48000 && CORPORA.length > 1) {
    j = (j + 1) % CORPORA.length;
    body += `\n\n--- ${CORPORA[j].title} ---\n` + (CORPORA[j].body || "").slice(0, 48000 - body.length);
    if (j === i) break;
  }
  return { title: main.title, body: body.slice(0, 64000) };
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
];
const cleanText = (s) => String(s || "")
  .replace(/<think>[\s\S]*?<\/think>/gi, "")
  .split("\n").filter((line, i, a) => line.trim() === "" || a.indexOf(line) === i).join("\n").trim();
const estTokens = (msgs) => Math.ceil(msgs.reduce((n, m) => n + m.content.length, 0) / 4);

// minerFetch: refresh x-flop-session-challenge on 503/429/401 and
// retry with backoff up to 15 minutes (cooperative-settle保底 1).
function minerFetch(endpoint) {
  return async (url, opts = {}) => {
    const deadline = Date.now() + 15 * 60e3;
    let delay = 2000;
    for (;;) {
      const res = await fetch(url, opts);
      if (![503, 429, 401].includes(res.status) || Date.now() + delay > deadline) return res;
      try { await res.text(); } catch {}
      let challenge = null;
      try {
        const probe = await fetch(endpoint.replace(/\/$/, "") + "/session/info", { signal: AbortSignal.timeout(10000), headers: { "user-agent": FLOPSCAN_UA } });
        challenge = probe.headers.get("x-flop-session-challenge");
      } catch {}
      log({ event: "miner_fetch_retry", status: res.status, challengeRefreshed: !!challenge, delayMs: delay });
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 60000);
      if (challenge) opts = { ...opts, headers: { ...(opts.headers || {}), "x-flop-session-challenge": challenge } };
    }
  };
}

// ---------- --session ----------
async function session(id) {
  const all = channels(); const rec = all.find((c) => c.id === id);
  if (!rec) { log({ event: "session_error", id, message: "record not found" }); process.exit(2); }
  const save = () => saveChannels(all);
  const { pair, client, api } = await connect();
  try {
    const f = await chainFacts(api, pair.address);
    setTipEnv(f.multX);
    log({ event: "session_start", id, multX: f.multX, balance: f.balance });
    if (f.multX > FEE_GATE_X) { rec.status = "failed_preopen"; rec.note = `fee gate ${f.multX}x`; save(); return; }
    if (f.balance < MIN_BALANCE) { rec.status = "failed_preopen"; rec.note = `balance ${f.balance} <${MIN_BALANCE}`; save(); return; }
    if (!reserveOk(f)) { rec.status = "failed_preopen"; rec.note = `survival floor ${survivalFloor(f).toFixed(4)} would break`; save(); return; }
    const { pool } = await buildPool({ log, exclude: new Set() });
    // Candidates come only from the gated pool (live-catalog
    // admission checked there); never fall back to the recorded
    // miner unchecked. Recorded miner first only if still gated.
    const recEntry = rec.miner ? pool.find((c) => c.miner === rec.miner) : null;
    const candidates = recEntry ? [recEntry, ...pool.filter((c) => c.miner !== rec.miner)] : pool;
    const catalog0 = await cc.fetchCatalog("https://gateway.testnet.flop.network", fetch);
    const entry0 = catalog0.find((c) => c.id === MODEL);
    if (!entry0) throw new Error("model not in catalog");
    const maxModelLen = entry0.contextLength || entry0.max_model_len || 40960;
    if (!candidates.length) { rec.status = "failed_preopen"; rec.note = "dynamic pool empty"; save(); return; }
    const corpus = nextCorpus();
    rec.corpus = corpus.title; save();
    let lastErr = null;
    // pre-open skips (catalog/escrow-window) are zero-burn, up to 6 candidates
    for (let attempt = 1; attempt <= Math.min(6, candidates.length); attempt++) {
      if (attempt > 1) {
        const f2 = await chainFacts(api, pair.address);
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
        mkdirSync(rec.journalDir, { recursive: true, mode: 0o700 });
        journal = new cc.FileSpendJournal(rec.journalDir, GENESIS, pair.address);
        const tapi = tippedApi(api, f.multX);
        const submitter = new cc.FlopChainSubmitter(tapi, client.signer, true);
        const worst = (envelope) => cc.worstCaseTurnGn(model.price, model.contextLength, envelope);
        const escrowPlan = await escrowWindowPlan(api, miner, candidates[attempt - 1].cap);
        log({ event: "escrow_plan", id, attempt, ...escrowPlan });
        sess = await cc.LongSession.open({
          api: tapi, submitter, journal, miner, endpoint, modelIdentity: identity,
          fetchImpl: minerFetch(endpoint),
          windowSeconds: escrowPlan.windowSeconds, minOfferWindowSeconds: Math.min(1200, escrowPlan.windowSeconds), maxLockSeconds: Math.max(7200, escrowPlan.windowSeconds),
          maxChannelPlanck: ESCROW, minChannelPlanck: ESCROW, topUpPlanck: ESCROW,
          budgetPlanck: ESCROW, maxFeeMultiplierRaw: 100n * 10n ** 18n,
          maxTurns: TURNS, worstCaseTurnGn: worst, turnTimeoutSeconds: 600,
          indexerUrl: "https://mailbox.testnet.flop.network", walletEvidence: true,
          beforeSpend: async (kind) => {
            if (kind === "topUp") throw new Error("topUp forbidden: escrow 1.0 hard cap");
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
            if (!(await probeReady(c, 5000))) throw new Error("miner not ready at beforeSpend");
          },
        });
        const system = { role: "system", content: "You are a meticulous analyst. Answer precisely, cite details from the provided text, and build on earlier answers. /no_think" };
        let corpusBody = corpus.body;
        let totalGn = 0n, slowCount = 0, lastAssistant = "";
        const t0 = Date.now();
        for (let turn = 0; turn < TURNS; turn++) {
          let messages, maxTokens;
          if (turn === 0) {
            messages = [system, { role: "user", content: `Reply with a one-sentence readiness confirmation for a long analysis of ${corpus.title}. /no_think` }];
            maxTokens = 64;
          } else if (turn === 1) {
            messages = [system, { role: "user", content: `Read the following long text carefully.\n\n${corpusBody}\n\nDeep analysis task: explain the central mechanisms, evidence, magnitudes and open problems in this text, citing specific details throughout. /no_think` }];
            maxTokens = 256;
          } else {
            // sliding: corpus first turn + latest Q/A pair only
            messages = [system,
              { role: "user", content: `Reference text (${corpus.title}):\n\n${corpusBody}\n\nAnswer follow-ups from this text and the previous answer. /no_think` },
              { role: "assistant", content: lastAssistant || "(previous answer unavailable)" },
              { role: "user", content: FOLLOWUPS[turn - 2] + " /no_think" }];
            maxTokens = 256;
          }
          while (estTokens(messages) > maxModelLen - 1500 && corpusBody.length > 8000) {
            corpusBody = corpusBody.slice(0, Math.floor(corpusBody.length * 0.8));
            messages = messages.map((m) => m.role === "user" && m.content.includes(corpus.title) ? { ...m, content: m.content.slice(0, Math.floor(m.content.length * 0.85)) } : m);
          }
          const envelope = { version: "flop.chat-turn.v1", model: MODEL, messages, max_tokens: maxTokens };
          let text = ""; const ts = Date.now();
          const res = await sess.turn(envelope, { requestId: `${id}-t${turn}`, onText: (s) => { text += s; } });
          const secs = (Date.now() - ts) / 1000;
          totalGn += res.receipt.gN;
          rec.channelId = res.channelId; rec.turnsDone = turn + 1; rec.totalGn = totalGn.toString(); save();
          lastAssistant = cleanText(text).slice(0, 6000);
          log({ event: "turn_done", id, turn, channelId: res.channelId, gN: res.receipt.gN.toString(), totalGn: totalGn.toString(), secs: Math.round(secs) });
          if (secs > 150) {
            slowCount++;
            if (slowCount === 1) { corpusBody = corpusBody.slice(0, Math.floor(corpusBody.length / 2)); log({ event: "slow_turn_shrink", id, turn, secs: Math.round(secs) }); }
            else { log({ event: "slow_turn_close", id, turn, secs: Math.round(secs) }); break; }
          }
        }
        rec.status = "awaiting_settle"; rec.turnsEndedAt = new Date().toISOString(); save();
        await allowanceWait(api, rec, totalGn);
        log({ event: "closing", id, turnsDone: rec.turnsDone, totalGn: totalGn.toString(), elapsedSecs: Math.round((Date.now() - t0) / 1000) });
        const report = await timedClose(sess, id);
        if (report) log({ event: "closed", id, debited: report.debited.toString(), unresolved: report.unresolved, channels: report.channels });
        rec.closeAttemptedAt = new Date().toISOString(); save();
        return;
      } catch (e) {
        lastErr = e;
        const msg = String(e.message || e);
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
        if (rec.channelId) {
          // 0-receipt: handoff to ordinary timeout list, no void/pause
          rec.status = "zero_receipt_handoff"; rec.note = msg.slice(0, 300); save();
          appendFileSync(`${BASE}/state/open-channels.txt`, rec.channelId + "\n");
          log({ event: "zero_receipt_handoff", id, channelId: rec.channelId });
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
async function timedClose(sess, id) {
  const report = await Promise.race([
    sess.close().catch((e) => { log({ event: "close_error", id, message: String(e.message || e).slice(0, 300) }); return null; }),
    new Promise((res) => setTimeout(() => res(null), 600_000)),
  ]);
  if (!report) log({ event: "close_timeout", id, note: "close() exceeded 600s; settle-watch owns settlement" });
  return report;
}
// Wait for calibrated allowance blocks before close():
// authoredOpenedAt + ceilDiv(aggGn, min(snapshotCap,currentCap)) + 2,
// never past endBlock-100. Finalized head only.
async function allowanceWait(api, rec, totalGn) {
  if (!rec.channelId || totalGn <= 0n) return;
  try {
    for (;;) {
      const finHash = await api.rpc.chain.getFinalizedHead();
      const head = (await api.rpc.chain.getHeader(finHash)).number.toNumber();
      const chOpt = await api.query.computeChannel.channels.at(finHash, rec.channelId);
      if (!chOpt?.isSome) return;
      const ch = chOpt.unwrap();
      let authored = Number(ch.openedAt.toString());
      try { const ao = await api.query.computeChannel.channelAuthoredOpenedAt.at(finHash, rec.channelId); if (ao?.isSome) authored = Number(ao.unwrap().toString()); } catch {}
      const maxDur = Number(ch.sla.maxDuration.toString());
      const endBlock = Number(ch.openedAt.toString()) + maxDur;
      let snap = null, cur = null;
      try { const sn = await api.query.computeChannel.channelCalibrationSnapshots.at(finHash, rec.channelId); const v = sn?.isSome ? sn.unwrap() : sn; if (v?.capGflopsPerSec) snap = BigInt(v.capGflopsPerSec.toString()); } catch {}
      try { const bc = await api.query.hwCalibration.benchmarkBurstCaps.at(finHash, rec.miner); const v = bc?.isSome ? bc.unwrap() : bc; if (v?.capGflopsPerSec) cur = BigInt(v.capGflopsPerSec.toString()); } catch {}
      const cap = snap !== null && cur !== null ? (snap < cur ? snap : cur) : (snap ?? cur);
      if (!cap || cap <= 0n) return;
      const needBlock = authored + Number((totalGn + cap - 1n) / cap) + 2;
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
    alert(`multiturn ${rec.id} settled PAID ${detail}; streak=${r.streak} voucherStreak=${r.voucherStreak ?? 0}${r.streak >= 2 && (r.voucherStreak ?? 0) >= 2 ? " (parallel 2 unlocked)" : ""}`);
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
async function watch() {
  const all = channels();
  const act = all.filter((c) => ACTIVE.includes(c.status));
  if (!act.length) { log({ event: "watch_idle" }); return; }
  const { pair, client, api } = await connect();
  try {
    const f = await chainFacts(api, pair.address);
    setTipEnv(f.multX);
    const tapi = tippedApi(api, f.multX);
    const submitter = new cc.FlopChainSubmitter(tapi, client.signer, true);
    const chainClient = new cc.ComputeChannelChainClient(submitter);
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
        appendFileSync(`${BASE}/state/open-channels.txt`, rec.channelId + "\n");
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

const mode = process.argv[2];
if (mode === "--check") await check(false);
else if (mode === "--dry-run") await check(true);
else if (mode === "--session") await session(process.argv[3]);
else if (mode === "--watch") await watch();
else { console.error("usage: --check|--dry-run|--session <id>|--watch"); process.exit(2); }
process.exit(0);
