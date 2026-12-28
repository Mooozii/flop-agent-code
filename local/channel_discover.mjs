// channel_discover.mjs — read-only fallback tracking for escrow channels
// whose id never reached the log. daily_run.sh runs this when the balance
// drops sharply: find our untracked open/pendingAck channels, verify each
// on chain, and append missing ids to state/open-channels.txt so timeout
// recovery can refund stuck escrow. No keystore, no signing, no txs.
//
// Dual-track (2026-12-28): the old primary path scanned 1800 blocks of
// events (2 RPC calls per block); under public-RPC rate limits it timed
// out every heartbeat, last-balance never converged, and the heartbeat
// stretched to 10-12min in a rescan loop. Primary path now queries the
// flopscan index (compute-channels?agent=..&limit=20, ~1-2s, no block
// window to miss recent opens) and verifies every candidate on chain at
// the finalized head via rpc_failover (never blind-trust the index).
// Only when flopscan is unavailable/times out does it fall back to the
// RPC event scan, window back to 600 blocks so the fallback itself
// cannot recreate the timeout loop.
//
// Recency guard: only channels opened within RECENT_BLOCKS of the
// finalized head are newly tracked. The index also lists ancient open
// channels; tracking those here would make daily_run's late-burn
// accounting record a fresh failed-burn for a months-old channel.
// Ancient untracked opens are logged, never tracked by this path.
//
// Usage: node channel_discover.mjs [fallbackWindowBlocks]
import { connectApi } from './rpc_failover.mjs'; // genesis-verified primary/backup failover
import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = join(dirname(fileURLToPath(import.meta.url)), '..');
const ADDR = JSON.parse(readFileSync(join(BASE, 'identity.json'), 'utf8')).address;
const TRACK_FILE = join(BASE, 'state', 'open-channels.txt');
const FALLBACK_WINDOW = Math.min(Math.max(parseInt(process.argv[2] || '600', 10) || 600, 100), 7200);
const RECENT_BLOCKS = 1800; // same coverage the old 1800-block scan had
const FLOPSCAN_API = process.env.FLOP_FLOPSCAN_API || 'https://testnet.flopscan.io/api';
const FLOPSCAN_TIMEOUT_MS = 8000;

const tracked = existsSync(TRACK_FILE)
  ? new Set(readFileSync(TRACK_FILE, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean))
  : new Set();
const newlyTracked = [];
let incomplete = false;

function stateName(ch) {
  const s = ch.state.toJSON ? ch.state.toJSON() : ch.state;
  if (!s || typeof s !== 'object') return null;
  if ('open' in s) return 'open';
  if ('pendingAck' in s) return 'pendingAck';
  return null;
}

// Verify one candidate at the finalized head; track it if it is really
// ours and still open/pendingAck. Returns true when tracked.
async function verifyAndTrack(api, finHash, finHead, cand) {
  const { channelId } = cand;
  if (tracked.has(channelId)) return false;
  const openedBlock = Number(cand.openedBlock) || null;
  if (openedBlock && openedBlock < finHead - RECENT_BLOCKS) {
    console.log(`discover: ${channelId} openedBlock=${openedBlock} older than recent ${RECENT_BLOCKS} blocks (finalizedHead=${finHead}); stale untracked, not tracking`);
    return false;
  }
  if (!openedBlock && cand.openedAtMs && cand.openedAtMs < Date.now() - 2 * 3600 * 1000) {
    console.log(`discover: ${channelId} openedAtMs=${cand.openedAtMs} stale untracked, not tracking`);
    return false;
  }
  const chOpt = await api.query.computeChannel.channels.at(finHash, channelId);
  if (!chOpt || chOpt.isNone) {
    console.log(`discover: ${channelId} not in finalized storage (settled/refunded); not tracking`);
    return false;
  }
  const ch = chOpt.unwrap ? chOpt.unwrap() : chOpt;
  if (ch.agent.toString() !== ADDR) {
    console.log(`discover: ${channelId} agent mismatch on chain; not tracking`);
    return false;
  }
  const st = stateName(ch);
  if (!st) {
    console.log(`discover: ${channelId} finalized state not open/pendingAck; not tracking`);
    return false;
  }
  // openedAtMs: chain timestamp at the opened block when known, else the
  // index value. daily_run matches already-recorded burns against it.
  let openedAtMs = Number(cand.openedAtMs) || null;
  if (openedBlock) {
    try {
      const bh = await api.rpc.chain.getBlockHash(openedBlock);
      const ts = Number((await api.query.timestamp.now.at(bh)).toString());
      if (Number.isFinite(ts) && ts > 0) openedAtMs = ts;
    } catch (_) { /* keep index value */ }
  }
  const miner = cand.miner || ch.miner.toString();
  const escrow = cand.escrow != null ? cand.escrow : Number(BigInt(ch.escrow.toString())) / 1e18;
  tracked.add(channelId);
  newlyTracked.push(channelId);
  console.log(`discover: tracking untracked channel ${channelId} miner=${miner} escrow=${escrow} openedBlock=${openedBlock ?? 'unknown'} openedAtMs=${openedAtMs ?? 'unknown'} state=${st}`);
  return true;
}

async function flopscanCandidates() {
  const url = `${FLOPSCAN_API}/compute-channels?agent=${ADDR}&limit=20`;
  const res = await fetch(url, { signal: AbortSignal.timeout(FLOPSCAN_TIMEOUT_MS), headers: { 'user-agent': 'flop-agent-discover/1.0', accept: 'application/json' } }); // default node UA gets 503 from the index edge (measured 2026-12-28)
  if (!res.ok) throw new Error(`flopscan HTTP ${res.status}`);
  const body = await res.json();
  const rows = body && Array.isArray(body.data) ? body.data : null;
  if (!rows) throw new Error('flopscan response missing data[]');
  const out = [];
  for (const r of rows) {
    if (!r || r.agent !== ADDR || typeof r.channelId !== 'string') continue;
    const status = String(r.status || '');
    if (status !== 'open' && !/pending/i.test(status)) continue;
    out.push({
      channelId: r.channelId,
      miner: r.miner,
      escrow: r.escrow != null ? Number(BigInt(r.escrow)) / 1e18 : null,
      openedBlock: r.openedBlock,
      openedAtMs: r.openedAt,
    });
  }
  return out;
}

// Fallback: RPC event scan (600-block default). Same event shapes as the
// old primary path: ForceOpenRequested / ChannelOpened
// [channelId, agent, miner, escrow, ...].
async function rpcScanCandidates(api, head) {
  const from = Math.max(1, head - FALLBACK_WINDOW + 1);
  console.log(`discover: fallback scanning blocks ${from}..${head} for ForceOpenRequested/ChannelOpened agent=${ADDR}`);
  const found = new Map();
  async function scan(n) {
    const hash = await api.rpc.chain.getBlockHash(n);
    const evs = await api.query.system.events.at(hash);
    for (const { event } of evs) {
      if (event.section !== 'computeChannel') continue;
      if (event.method !== 'ForceOpenRequested' && event.method !== 'ChannelOpened') continue;
      const d = event.data.toJSON();
      if (Array.isArray(d) && d[1] === ADDR && typeof d[0] === 'string') {
        found.set(d[0], { channelId: d[0], openedBlock: n, miner: d[2], escrow: Number(BigInt(d[3])) / 1e18 });
      }
    }
  }
  const blocks = Array.from({ length: head - from + 1 }, (_, i) => head - i);
  let failed = 0;
  async function scanRetry(n) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try { await scan(n); return; }
      catch (_) { await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); }
    }
    failed++;
  }
  for (let i = 0; i < blocks.length; i += 20) {
    await Promise.all(blocks.slice(i, i + 20).map(scanRetry));
  }
  if (failed > 0) {
    incomplete = true;
    console.log(`discover WARN: ${failed}/${blocks.length} blocks failed after retries; scan incomplete`);
  }
  return [...found.values()];
}

const t0 = Date.now();
const _conn = await connectApi({ onSkip: (ep, e) => console.error(`rpc skip ${ep}: ${String(e && e.message || e).slice(0, 120)}`) });
const api = _conn.api;
console.error(`rpc endpoint ${_conn.endpoint} genesis-verified head ${_conn.head}`);

try {
  const finHash = await api.rpc.chain.getFinalizedHead();
  const finHead = (await api.rpc.chain.getHeader(finHash)).number.toNumber();
  let source = 'flopscan';
  let candidates;
  try {
    candidates = await flopscanCandidates();
    console.log(`discover: flopscan primary, ${candidates.length} open/pendingAck candidate(s), finalizedHead=${finHead}`);
  } catch (e) {
    source = 'rpc-fallback';
    console.log(`discover: flopscan unavailable (${String(e && e.message || e).slice(0, 120)}); RPC fallback window=${FALLBACK_WINDOW}`);
    candidates = await rpcScanCandidates(api, finHead);
  }
  for (const cand of candidates) {
    try {
      await verifyAndTrack(api, finHash, finHead, cand);
    } catch (e) {
      incomplete = true;
      console.log(`discover WARN: verify ${cand.channelId} failed (${String(e && e.message || e).slice(0, 120)}); scan incomplete`);
    }
  }
  if (newlyTracked.length > 0) {
    const tmp = TRACK_FILE + '.tmp';
    writeFileSync(tmp, [...tracked].join('\n') + '\n');
    renameSync(tmp, TRACK_FILE);
  }
  console.log(`discover done: source=${source} ${candidates.length} candidate(s), ${newlyTracked.length} newly tracked, finalizedHead=${finHead}, elapsedMs=${Date.now() - t0}${incomplete ? ', scan incomplete' : ''}`);
  console.log(`discover_result newly_tracked_ids=${newlyTracked.length ? newlyTracked.join(',') : '-'} window=${FALLBACK_WINDOW} source=${source}`);
} finally {
  await api.disconnect();
}
process.exit(0);
