// multiturn_pool.mjs — Batch B dynamic miner pool (2026-12-28).
// Scans ALL qwen3-14b miners from operator tables + hayes directory +
// guide entries (not a truncated candidate list): ready (info-proof
// verified), min_escrow<=1.0, non-sslip, cap>=4000 (cap-history last5
// >=3 at >=4000 + existing cap_ok screen). Reliability from flopscan
// per-miner last-30 original cooperative stats (cache 1h, custom UA):
// overall coop rate >=0.80; escrow [0.9,1.2] subset coop >=0.85 when
// >=5 closed subset samples. Kiyo is sort-only (unofficial index
// changes order, never eligibility); qualification gates are flopscan
// coop + subset + cap + info-proof + non-rejecting + live-catalog
// admission (exactly one effective price_sources row for the miner
// on qwen/qwen3-14b; directModelFromCatalog refuses otherwise, so
// non-admitted candidates must never be selected).
// rejecting fleets excluded (same-price dropped: miner last3>=2 or
// fleet last10>=6, same rule as daily_run price_ok).
// Ranking: freePlaces>=3 first, subset coop, kiyoSuccess (sort-only),
// typicalGn/cap; operator
// diversification cap in top list + same-tier shuffle. Direct
// info-proof probing runs only on the ranked gated head (batches
// of 4, max 10, early stop at 4 ready+enclaveKey) and random
// tunnel domains are filtered at entries; never blind-scan the
// whole network. Read-only:
// no keystore, no signing, no txs. Endpoints are data, never trusted
// for payment without info-proof genesis+account verification.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { normalizeEnclaveKeyHex, parsePoolRows, poolRowsFrom } from "./multiturn_helpers.mjs";
import { fileURLToPath } from "node:url";

const BASE = join(dirname(fileURLToPath(import.meta.url)), "..");
const STATE = join(BASE, "state");
const MODEL = "qwen/qwen3-14b";
const GENESIS = "918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
export const FLOPSCAN_UA = "flop-agent/1.0 (+https://github.com/Mooozii/flop-agent-code)";
const CACHE_FILE = join(STATE, "multiturn-pool-cache.json");
const CACHE_TTL_MS = 3600e3;

const readJson = (p, dflt) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return dflt; } };
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

export function operatorOf(endpoint) {
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    const parts = host.split(".");
    // registrable-ish domain: last 2 labels (m59.latent-financial.com ->
    // latent-financial.com; edge-31.tensormesh.app -> tensormesh.app)
    return parts.length >= 2 ? parts.slice(-2).join(".") : host;
  } catch { return "unknown"; }
}
const SHARED_TUNNEL = ["trycloudflare.com", "duckdns.org", "runpod.net", "ngrok-free.app", "serveo.net", "loca.lt", "lhr.life"];
// Temporary random-tunnel endpoints: every restart mints a fresh
// random subdomain, so probing them pops endless new-domain
// approvals and the endpoint is gone before settlement anyway.
// Filtered right after entries(), before any direct contact.
export const RANDOM_TUNNEL = ["trycloudflare.com", "ngrok-free.app", "loca.lt", "lhr.life", "serveo.net"];
export function isRandomTunnel(endpoint) {
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    return RANDOM_TUNNEL.some((d) => host === d || host.endsWith("." + d));
  } catch { return false; }
}
export function fleetKey(endpoint) {
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    if (SHARED_TUNNEL.some((d) => host === d || host.endsWith("." + d))) return null;
    if (/^gc-\d+\./.test(host) && host.endsWith("tensormesh.app")) return "tensormesh-gc";
    if (host.endsWith(".sslip.io")) {
      const labels = host.slice(0, -".sslip.io".length).split(".");
      const ipish = labels.filter((l) => /^\d+-\d+-\d+-\d+$/.test(l));
      return "sslip:" + (ipish[0] || labels[labels.length - 1]);
    }
    const parts = host.split(".");
    if (parts.length >= 3) return parts[0].replace(/\d+/g, "#") + "." + parts.slice(-2).join(".");
    return parts.length >= 2 ? parts.slice(-2).join(".") : host;
  } catch { return null; }
}

async function fetchJson(url, timeoutMs = 20000, headers = {}) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": FLOPSCAN_UA, ...headers } });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
}

// Refresh operator tables when stale (>30m) so pool decisions never run
// on hours-old min_escrow. Same sources as daily_run.sh spend branch.
const EP_SOURCES = [
  ["ep-live.json", "https://live.138-201-203-184.sslip.io/live"],
  ["ep-flopmesh.json", "https://flopmesh.com/api/miners"],
  ["ep-tensormesh.json", "https://edge-01.f.tensormesh.app/api/miners"],
  ["ep-mintfleet.json", "https://flop.mintfleet.app/api/miners"],
  ["ep-trackingport.json", "https://flop.trackingport.com/api/miners"],
  ["ep-flopmesh-ads.json", "https://flopmesh.com/api/endpoint-ads?all=1"],
  ["ep-hayes-all.json", "https://hayesfloptribe.com/api/miners?all=1"],
  ["ep-hayes.json", "https://hayesfloptribe.com/api/miner-endpoints"],
];
export async function refreshTables(log = () => {}) {
  const { statSync } = await import("node:fs");
  for (const [file, url] of EP_SOURCES) {
    const p = join(STATE, file);
    let age = Infinity;
    try { age = Date.now() - statSync(p).mtimeMs; } catch {}
    if (age < 1800e3) continue;
    try {
      const d = await fetchJson(url, 25000);
      writeFileSync(p, JSON.stringify(d));
      log({ event: "pool_table_refresh", file });
    } catch (e) { log({ event: "pool_table_refresh_failed", file, error: String(e.message || e).slice(0, 120) }); }
  }
}

export async function refreshKiyo(log = () => {}) {
  const cur = readJson(join(STATE, "kiyo-index.json"), {});
  if (cur.generatedAt && Date.now() - Date.parse(cur.generatedAt) < 1800e3) return;
  try {
    const miners = {}; let generatedAt = null;
    for (const path of ["/v1/route/best/qwen/qwen3-14b", "/v1/route/best"]) {
      const d = await fetchJson("https://flop.kiyo-tech.com" + path, 15000);
      generatedAt = d.generatedAt || generatedAt;
      for (const c of d.candidates || []) if (c.account) miners[c.account] = { rank: c.rank, model: c.model, score: c.score, success: c.success, gn_per_sec: c.gn_per_sec, vs_model: c.vs_model, n_open: c.n_open };
    }
    const d = await fetchJson("https://flop.kiyo-tech.com/v1/miners", 20000);
    generatedAt = d.generatedAt || generatedAt;
    for (const m of d.miners || []) { const s = m.stats || {}; if (m.account && (s.n_open ?? 0) >= 5) miners[m.account] = { rank: m.rank, model: m.model, score: s.score, success: s.success, gn_per_sec: s.gn_per_sec, vs_model: s.vs_model, n_open: s.n_open }; }
    if (Object.keys(miners).length) { writeFileSync(join(STATE, "kiyo-index.json"), JSON.stringify({ fetchedAt: Date.now() / 1000, generatedAt, miners })); log({ event: "pool_kiyo_refresh", miners: Object.keys(miners).length, generatedAt }); }
  } catch (e) { log({ event: "pool_kiyo_refresh_failed", error: String(e.message || e).slice(0, 120) }); }
}

function entries() {
  const out = [];
  const push = (e) => { if (e.miner && e.endpoint && e.model === MODEL) out.push(e); };
  for (const m of readJson(join(STATE, "ep-live.json"), {}).miners || [])
    push({ miner: m.miner, endpoint: m.endpoint, model: m.model, minEscrow: num(m.min_escrow_flop), waiting: m.waiting ?? 0, inProgress: m.in_progress ?? 0, freePlaces: null, source: "live" });
  for (const m of readJson(join(STATE, "ep-flopmesh.json"), {}).data || [])
    push({ miner: m.miner, endpoint: m.endpoint, model: m.model, minEscrow: num(m.minEscrowFlop), waiting: m.waiting ?? 0, inProgress: m.in_progress ?? 0, freePlaces: num(m.capacity_free_slots), readyFlag: m.ready === true, source: "flopmesh" });
  for (const m of readJson(join(STATE, "ep-tensormesh.json"), {}).data || [])
    push({ miner: m.miner, endpoint: m.endpoint, model: m.model, minEscrow: num(m.minEscrowFlop), waiting: 0, inProgress: m.in_progress ?? 0, freePlaces: num(m.capacity_free_slots), readyFlag: m.ready === true, source: "tensormesh" });
  const mf = readJson(join(STATE, "ep-mintfleet.json"), {});
  for (const m of mf.data || mf.miners || [])
    push({ miner: m.miner, endpoint: m.endpoint, model: m.model, minEscrow: num(m.min_escrow_flop ?? m.minEscrowFlop), waiting: m.waiting ?? 0, inProgress: m.in_progress ?? m.inProgress ?? 0, freePlaces: num(m.freeSlots ?? m.capacity_free_slots), readyFlag: m.ready === true, source: "mintfleet" });
  // trackingport: no min_escrow field; rows merge into known miners and
  // trackingport-only miners carry minEscrow=null (unknown), gated later
  // on escrow~1.0 subset proof. Expands non-latent operator coverage.
  for (const m of readJson(join(STATE, "ep-trackingport.json"), {}).miners || [])
    if ((m.models || []).includes(MODEL))
      push({ miner: m.address, endpoint: m.endpoint, model: MODEL, minEscrow: null, waiting: m.waiting ?? 0, inProgress: m.open ?? 0, freePlaces: null, settled24h: m.settled24h ?? null, source: "trackingport" });
  // Expanded sources on already-authorized domains; multi-schema rows,
  // no directory-busy filtering (bare open checks on-chain capacity).
  for (const [file, source] of [["ep-flopmesh-ads.json", "flopmesh-ads"], ["ep-hayes-all.json", "hayes-all"], ["ep-hayes.json", "hayes"]])
    for (const e of parsePoolRows(poolRowsFrom(readJson(join(STATE, file), {})), MODEL, source)) push(e);
  return out;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function ss58Pubkey(addr) {
  try {
    let n = 0n;
    for (const ch of addr) { const i = B58.indexOf(ch); if (i < 0) return null; n = n * 58n + BigInt(i); }
    let hex = n.toString(16); if (hex.length % 2) hex = "0" + hex;
    const raw = Buffer.from(hex, "hex");
    const pad = addr.length - addr.replace(/^1+/, "").length;
    const full = Buffer.concat([Buffer.alloc(pad), raw]);
    return full.length >= 35 ? full.subarray(1, 33).toString("hex") : null;
  } catch { return null; }
}

// info-proof ready check: ready==true AND genesis match AND account_id
// == miner pubkey (third-party directory must not redirect escrow).
// Also returns enclave_key, validated as 32-byte hex: bare openChannel
// pins it (no indexer/offer), so a candidate without a valid
// enclave_key is skipped at pool/open time, zero spend.
export async function probeInfo(c, timeoutMs = 6000) {
  try {
    const r = await fetch(c.endpoint.replace(/\/$/, "") + "/session/info-proof", {
      method: "POST", signal: AbortSignal.timeout(timeoutMs),
      headers: { "content-type": "application/json", "user-agent": FLOPSCAN_UA },
      body: JSON.stringify({ challenge: randomBytes(32).toString("hex") }),
    });
    if (!r.ok) return { ready: false, enclaveKey: null };
    const j = await r.json();
    if (j.ready !== true) return { ready: false, enclaveKey: null };
    const gh = String(j.genesis_hash || "").toLowerCase().replace(/^0x/, "");
    if (gh !== GENESIS) return { ready: false, enclaveKey: null };
    const acct = String(j.account_id || "").toLowerCase().replace(/^0x/, "");
    const want = ss58Pubkey(c.miner) || String(c.accountId || "").toLowerCase().replace(/^0x/, "");
    if (!acct || (want && acct !== want)) return { ready: false, enclaveKey: null };
    return { ready: true, enclaveKey: normalizeEnclaveKeyHex(j.enclave_key) };
  } catch { return { ready: false, enclaveKey: null }; }
}
export async function probeReady(c, timeoutMs = 6000) {
  return (await probeInfo(c, timeoutMs)).ready;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

// flopscan per-miner last-30 original stats. Closed = settled/timedout;
// coop rate = cooperative settled / closed. Right-censoring noted:
// recent open rows are excluded from the denominator.
export function coopStats(rows) {
  let closed = 0, coop = 0, subClosed = 0, subCoop = 0;
  const gns = [];
  for (const r of rows || []) {
    const escrow = num(r.escrow) !== null ? Number(r.escrow) / 1e18 : null;
    const isSettled = r.status === "settled" || r.paymentStatus === "PAID";
    const isClosed = isSettled || r.status === "timedout" || r.paymentStatus === "REFUNDED";
    if (!isClosed) continue;
    closed++;
    const isCoop = isSettled && r.cooperative === true;
    if (isCoop) coop++;
    if (escrow !== null && escrow >= 0.9 && escrow <= 1.2) { subClosed++; if (isCoop) subCoop++; }
    const gn = num(r.aggregateGn);
    if (isSettled && gn > 0) gns.push(gn);
  }
  gns.sort((a, b) => a - b);
  return {
    closed, coop, coopRate: closed ? coop / closed : null,
    subsetClosed: subClosed, subsetCoop: subCoop,
    subsetRate: subClosed ? subCoop / subClosed : null,
    typicalGn: gns.length ? gns[Math.floor(gns.length / 2)] : null,
  };
}

async function flopscanStats(miner, cache) {
  const hit = cache[miner];
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.stats;
  let d;
  try { d = await fetchJson(`https://testnet.flopscan.io/api/compute-channels?miner=${miner}&limit=30`, 15000); }
  catch { await new Promise((r) => setTimeout(r, 1500)); d = await fetchJson(`https://testnet.flopscan.io/api/compute-channels?miner=${miner}&limit=30`, 15000); }
  const rows = Array.isArray(d) ? d : d.data;
  if (!Array.isArray(rows)) throw new Error("flopscan rows missing");
  const stats = coopStats(rows);
  cache[miner] = { at: Date.now(), stats };
  return stats;
}

function capOk(hist, miner) {
  const h = hist.miners?.[miner];
  if (!h || (h.samples ?? 0) < 10) return { ok: false, cap: null, reason: "cap samples<10" };
  const recent = h.recent || [];
  const pos = recent.filter((r) => (r.cap ?? 0) >= 1000).length;
  const pos5 = recent.slice(0, 5).filter((r) => (r.cap ?? 0) >= 1000).length;
  const cap4k5 = recent.slice(0, 5).filter((r) => (r.cap ?? 0) >= 4000).length;
  const cap = h.lastCap ?? null;
  if (pos / Math.max(recent.length, 1) < 0.5) return { ok: false, cap, reason: "cap>=1000 <50%" };
  if ((h.maxCap ?? 0) < 1000) return { ok: false, cap, reason: "maxCap<1000" };
  if (pos5 < 3) return { ok: false, cap, reason: "capPos5<3" };
  if (cap4k5 < 3) return { ok: false, cap, reason: "last5 cap>=4000 <3" };
  return { ok: true, cap };
}

// Rejecting-fleet filter, same rule as daily_run price_ok: same-price
// band [0.8,1.25]x escrow, dropped = cap0 or open/refunded; miner
// last3>=2 dropped or fleet last10>=6 dropped => exclude.
function rejecting(hist, c, escrow = 1.0) {
  const dropped = (rows, n) => {
    const band = (rows || []).filter((r) => typeof r.escrow === "number" && r.escrow >= escrow * 0.8 && r.escrow <= escrow * 1.25).slice(0, n);
    return { n: band.length, d: band.filter((r) => (r.cap ?? 0) === 0 && (r.status === "open" || r.status === "refunded")).length };
  };
  const mh = hist.miners?.[c.miner];
  if (mh?.recent) { const { n, d } = dropped(mh.recent, 3); if (n >= 2 && d >= 2) return `miner same-price dropped ${d}/${n}`; }
  const fk = fleetKey(c.endpoint);
  if (fk && hist.fleets?.[fk]) { const { n, d } = dropped(hist.fleets[fk], 10); if (n >= 6 && d >= 6) return `fleet ${fk} dropped ${d}/${n}`; }
  return null;
}

// Live catalog admission: gateway /v1/models x-flop.price_sources
// must carry exactly one currently-effective row per miner (same
// rule as SDK directModelFromCatalog). Rows rotate on ~2min
// expiry, so fetch fresh at gate time, never cache. Fetch failure
// fails closed (empty set): selecting a non-admitted miner only
// burns attempts pre-open.
async function catalogAdmitted(log) {
  try {
    const r = await fetch("https://gateway.testnet.flop.network/v1/models", { signal: AbortSignal.timeout(20000), headers: { "user-agent": FLOPSCAN_UA } });
    if (!r.ok) throw new Error(`catalog HTTP ${r.status}`);
    const body = await r.json();
    const entry = (body.data || []).find((c) => c.id === MODEL);
    const rows = entry?.["x-flop"]?.price_sources || [];
    const now = Date.now();
    const counts = new Map();
    for (const row of rows) {
      if (typeof row?.miner_address !== "string") continue;
      if (!(Date.parse(row.effective_at) <= now && now < Date.parse(row.expires_at))) continue;
      counts.set(row.miner_address, (counts.get(row.miner_address) || 0) + 1);
    }
    const admitted = new Set([...counts].filter(([, n]) => n === 1).map(([m]) => m));
    return { admitted, rows: rows.length, ok: true };
  } catch (e) {
    log({ event: "pool_catalog_failed", error: String(e.message || e).slice(0, 160) });
    return { admitted: new Set(), rows: 0, ok: false };
  }
}

export async function buildPool({ log = () => {}, exclude = new Set(), probe = true, maxEscrowRate = null, maxMinEscrow = 1.0 } = {}) {
  await refreshTables(log);
  const funnel = {};
  let pool = entries();
  funnel.entries = pool.length;
  pool = pool.filter((c) => !isRandomTunnel(c.endpoint));
  funnel.nonRandomTunnel = pool.length;
  // dedupe by miner, lowest minEscrow wins, keep richest fields
  const byMiner = new Map();
  for (const e of pool) {
    const cur = byMiner.get(e.miner);
    if (!cur || (e.minEscrow ?? 999) < (cur.minEscrow ?? 999)) byMiner.set(e.miner, { ...cur, ...e, minEscrow: e.minEscrow ?? cur?.minEscrow ?? null, freePlaces: e.freePlaces ?? cur?.freePlaces ?? null, settled24h: e.settled24h ?? cur?.settled24h ?? null });
    else byMiner.set(e.miner, { ...cur, freePlaces: cur.freePlaces ?? e.freePlaces ?? null, settled24h: cur.settled24h ?? e.settled24h ?? null });
  }
  pool = [...byMiner.values()].filter((c) => !exclude.has(c.miner));
  funnel.deduped = pool.length;
  pool = pool.filter((c) => c.minEscrow === null || c.minEscrow <= maxMinEscrow);
  funnel.minEscrowLe1OrUnknown = pool.length;
  funnel.minEscrowUnknown = pool.filter((c) => c.minEscrow === null).length;
  pool = pool.filter((c) => !/sslip\.io/.test(c.endpoint));
  funnel.nonSslip = pool.length;

  const hist = readJson(join(STATE, "miner-cap-history.json"), { miners: {}, fleets: {} });
  pool = pool.map((c) => ({ ...c, ...capOk(hist, c.miner), operator: operatorOf(c.endpoint) }))
    .filter((c) => c.ok);
  funnel.capOk4000 = pool.length;
  pool = pool.filter((c) => !rejecting(hist, c));
  funnel.nonRejecting = pool.length;

  await refreshKiyo(log);
  const kiyo = readJson(join(STATE, "kiyo-index.json"), {});
  const kiyoFresh = kiyo.generatedAt && (Date.now() - Date.parse(kiyo.generatedAt) < 1800e3);
  for (const c of pool) {
    const k = kiyoFresh ? kiyo.miners?.[c.miner] : null;
    c.kiyoSuccess = k && typeof k.success === "number" ? k.success : null;
    c.kiyoN = k?.n_open ?? null;
    c.kiyoGnPerSec = k?.gn_per_sec ?? null;
  }
  funnel.kiyoFresh = !!kiyoFresh;

  // Direct miner probeInfo runs LAST (after catalog / escrow-rate /
  // flopscan coop+subset hard gates and ranking, below), batched
  // with early stop. Probing every survivor up front touched
  // dozens of miner domains per heartbeat for candidates the hard
  // gates then discarded anyway. Gates themselves are unchanged;
  // ready+enclaveKey is still required to enter the final pool.

  // flopscan coop stats for survivors (cache 1h)
  mkdirSync(STATE, { recursive: true });
  const cache = readJson(CACHE_FILE, {});
  const stats = await mapLimit(pool, 8, async (c) => {
    try { return await flopscanStats(c.miner, cache); }
    catch (e) { log({ event: "pool_flopscan_failed", miner: c.miner, error: String(e.message || e).slice(0, 100) }); return null; }
  });
  try { writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch {}
  pool = pool.map((c, i) => ({ ...c, ...(stats[i] || { closed: 0, coopRate: null, subsetClosed: 0, subsetRate: null, typicalGn: null }) }));

  const catalog = await catalogAdmitted(log);
  funnel.catalogOk = catalog.ok;
  funnel.catalogRows = catalog.rows;
  funnel.catalogAdmitted = pool.filter((c) => catalog.admitted.has(c.miner)).length;
  const gated = [], nearMiss = [];
  for (const c of pool) {
    const reasons = [];
    c.catalogAdmitted = catalog.admitted.has(c.miner);
    if (!catalog.ok) reasons.push("live catalog unavailable (admission unverified)");
    else if (!c.catalogAdmitted) reasons.push("not admitted in live catalog (no unique effective price)");
    if (c.coopRate === null || c.closed < 5) reasons.push(`coop sample closed=${c.closed}<5`);
    else if (c.coopRate < 0.80) reasons.push(`coop ${(c.coopRate).toFixed(3)}<0.80`);
    if (c.subsetClosed >= 5 && (c.subsetRate ?? 0) < 0.85) reasons.push(`subset coop ${(c.subsetRate ?? 0).toFixed(3)}<0.85 (n=${c.subsetClosed})`);
    // Escrow-window prefilter: cap is the pool's rate proxy; above
    // maxEscrowRate the bare-open floor cannot fit escrow 1.0 in the
    // minimum 1800s window, so the session would fail pre-open every
    // time. Skip here (nearMiss) instead of burning session attempts.
    if (maxEscrowRate && (c.cap ?? 0) > maxEscrowRate) reasons.push(`cap ${c.cap} > escrow-window max rate ${maxEscrowRate} (window<1800s at escrow 1.0)`);
    // kiyo sort-only: never a gate reason.
    if (c.minEscrow === null && !(c.subsetClosed >= 5 && (c.subsetRate ?? 0) >= 0.85)) reasons.push(`min_escrow unknown, no escrow~1.0 subset proof (n=${c.subsetClosed})`);
    (reasons.length ? nearMiss : gated).push({ ...c, gateReasons: reasons });
  }
  funnel.gatedPreProbe = gated.length;
  funnel.maxEscrowRate = maxEscrowRate;
  funnel.escrowWindowOk = pool.filter((c) => !maxEscrowRate || (c.cap ?? 0) <= maxEscrowRate).length;

  const rank = (a, b) =>
    ((b.freePlaces ?? 0) >= 3) - ((a.freePlaces ?? 0) >= 3) ||
    (b.subsetRate ?? b.coopRate ?? 0) - (a.subsetRate ?? a.coopRate ?? 0) ||
    (b.kiyoSuccess ?? 0.5) - (a.kiyoSuccess ?? 0.5) ||
    (b.typicalGn ?? 0) - (a.typicalGn ?? 0) ||
    (b.cap ?? 0) - (a.cap ?? 0);
  gated.sort(rank); nearMiss.sort(rank);
  if (maxMinEscrow < 1.0) {
    const known = (c) => (c.minEscrow != null && c.minEscrow <= maxMinEscrow ? 0 : 1);
    gated.sort((a, b) => known(a) - known(b));
  }

  // Operator diversification: cap any operator at ceil(top/2) of the
  // first 10 slots when alternatives exist; same-tier head shuffle.
  const diversified = [];
  const perOp = {};
  const capPerOp = Math.max(2, Math.ceil(Math.min(gated.length, 10) / 2));
  for (const c of gated) {
    if (diversified.length < 10 && (perOp[c.operator] || 0) >= capPerOp && gated.some((x) => !diversified.includes(x) && (perOp[x.operator] || 0) < capPerOp)) continue;
    diversified.push(c); perOp[c.operator] = (perOp[c.operator] || 0) + 1;
  }
  for (const c of gated) if (!diversified.includes(c)) diversified.push(c);
  // shuffle same-tier head (free>=3 band, subset rate within 0.03)
  if (diversified.length >= 2) {
    const known = (c) => (c.minEscrow != null && c.minEscrow <= maxMinEscrow ? 0 : 1);
    const head = diversified.filter((c) => (c.freePlaces ?? 0) >= 3 && Math.abs((c.subsetRate ?? c.coopRate ?? 0) - (diversified[0].subsetRate ?? diversified[0].coopRate ?? 0)) <= 0.03 && (maxMinEscrow >= 1.0 || known(c) === known(diversified[0])));
    for (let i = head.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const a = diversified.indexOf(head[i]), b = diversified.indexOf(head[j]);
      [diversified[a], diversified[b]] = [diversified[b], diversified[a]];
    }
  }

  // Limited early-stop probe of the ranked gated head only:
  // batches of 4, at most 10 probed, stop once 4 are ready with a
  // valid enclaveKey. Session attempts re-probe per attempt and at
  // beforeSpend, so 4 launchable candidates are ample for
  // parallel 1-2; unprobed tail is NOT admitted (unprobed != ready).
  let finalPool = diversified;
  funnel.probed = 0;
  if (probe) {
    const readyPool = [];
    const head = diversified.slice(0, 10);
    for (let i = 0; i < head.length && readyPool.length < 4; i += 4) {
      const batch = head.slice(i, i + 4);
      const infos = await mapLimit(batch, 4, (c) => probeInfo(c));
      funnel.probed += batch.length;
      batch.forEach((c, k) => {
        c.enclaveKey = infos[k].enclaveKey;
        if (infos[k].ready && infos[k].enclaveKey) readyPool.push(c);
      });
    }
    finalPool = readyPool;
  }
  funnel.ready = finalPool.length;
  funnel.enclaveKeyOk = finalPool.filter((c) => !!c.enclaveKey).length;
  funnel.gated = finalPool.length;
  return { pool: finalPool, nearMiss, funnel };
}
