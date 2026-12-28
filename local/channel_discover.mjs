// channel_discover.mjs — read-only fallback tracking for escrow channels
// whose id never reached the log. Added 2026-12-10: repeatedly, a session
// attempt reported "no channel reported" while its forceOpen had actually
// landed on chain (escrow locked, later attempts FundsUnavailable), and
// once the script was killed during an approval wait before logging the
// id — open-channels.txt stayed empty, so --recover never refunded the
// stuck escrow. daily_run.sh runs this when the balance drops sharply
// (RPC420 2026-12-27: regardless of open-channels.txt non-empty — a
// late-landing untracked channel beside a tracked one was invisible;
// tracked ids deduped below): scan recent blocks for our own
// computeChannel.ForceOpenRequested / ChannelOpened events (the offer
// path emits ChannelOpened + OfferAccepted, no ForceOpenRequested —
// missed 2026-12-10 m54 channel 0x9d5f…b5), verify each channel is still
// open/pendingAck in storage, and append missing ids to the track file.
// No keystore, no signing, no transactions. Window 1800 blocks default
// (leak fix 2026-12-28: 600 missed opens when a heartbeat was killed /
// delayed >10min; cap stays 7200). ~30-57min at 1-1.9s blocks; drop is
// detected next heartbeat, so the wider window covers a missed cycle.
//
// Usage: node channel_discover.mjs [windowBlocks]
import { connectApi } from './rpc_failover.mjs'; // genesis-verified primary/backup failover
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = join(dirname(fileURLToPath(import.meta.url)), '..');
const ADDR = JSON.parse(readFileSync(join(BASE, 'identity.json'), 'utf8')).address;
const TRACK_FILE = join(BASE, 'state', 'open-channels.txt');
const WINDOW = Math.min(Math.max(parseInt(process.argv[2] || '1800', 10) || 1800, 100), 7200); // leakfix: default 1800, cap 7200 unchanged

const _conn = await connectApi({ onSkip: (ep, e) => console.error(`rpc skip ${ep}: ${String(e && e.message || e).slice(0, 120)}`) });
const api = _conn.api;
console.error(`rpc endpoint ${_conn.endpoint} genesis-verified head ${_conn.head}`);

try {
  const head = (await api.rpc.chain.getHeader()).number.toNumber();
  const from = Math.max(1, head - WINDOW + 1);
  console.log(`discover: scanning blocks ${from}..${head} for ForceOpenRequested/ChannelOpened agent=${ADDR}`);
  const found = new Map(); // channelId -> {block, miner, escrow}
  async function scan(n) {
    const hash = await api.rpc.chain.getBlockHash(n);
    const evs = await api.query.system.events.at(hash);
    for (const { event } of evs) {
      if (event.section !== 'computeChannel') continue;
      if (event.method !== 'ForceOpenRequested' && event.method !== 'ChannelOpened') continue;
      // Both: [channelId, agent, miner, escrow, ...] — ForceOpenRequested
      // tail is ackDeadline (verified 2026-12-10 block 1200382, our own
      // forceOpen); ChannelOpened tail is measuredRoot (verified
      // 2026-12-10 block 1206123, our own offer-path open 0x9d5f…b5).
      // OfferAccepted [channelId, miner, offerNonce, expiry] has no
      // agent and always accompanies ChannelOpened, so it adds nothing.
      const d = event.data.toJSON();
      if (Array.isArray(d) && d[1] === ADDR && typeof d[0] === 'string') {
        found.set(d[0], { block: n, miner: d[2], escrow: Number(BigInt(d[3])) / 1e18 });
      }
    }
  }
  const blocks = Array.from({ length: head - from + 1 }, (_, i) => head - i);
  // Concurrency 20 + retries: batch 50 trips the public RPC rate limit
  // (-32999) and silently drops blocks (measured 2026-12-10).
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
  if (failed > 0) console.log(`discover WARN: ${failed}/${blocks.length} blocks failed after retries; scan incomplete`);
  const tracked = existsSync(TRACK_FILE)
    ? new Set(readFileSync(TRACK_FILE, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean))
    : new Set();
  let added = 0;
  const newlyTracked = [];
  for (const [channelId, info] of found) {
    if (tracked.has(channelId)) continue;
    const chOpt = await api.query.computeChannel.channels(channelId);
    if (!chOpt || chOpt.isNone) {
      console.log(`discover: ${channelId} (block ${info.block}) no longer in storage (settled/refunded); not tracking`);
      continue;
    }
    const ch = chOpt.unwrap ? chOpt.unwrap() : chOpt;
    if (ch.agent.toString() !== ADDR) continue;
    const s = ch.state.toJSON ? ch.state.toJSON() : ch.state;
    if (!s || typeof s !== 'object' || !('open' in s || 'pendingAck' in s)) {
      console.log(`discover: ${channelId} state=${JSON.stringify(s)}; not tracking`);
      continue;
    }
    // Leak fix 2026-12-28: openedAtMs from the block timestamp pallet so
    // daily_run can tell a burn already recorded for THIS channel (burn
    // ts after open) from an earlier capacity burn in the same run, and
    // dedup the late failed-burn by channelId exactly once.
    let openedAtMs = null;
    try {
      const bh = await api.rpc.chain.getBlockHash(info.block);
      const ts = await api.query.timestamp.now.at(bh);
      openedAtMs = Number(ts.toString());
      if (!Number.isFinite(openedAtMs) || openedAtMs <= 0) openedAtMs = null;
    } catch (_) { openedAtMs = null; }
    tracked.add(channelId);
    added++;
    newlyTracked.push(channelId);
    console.log(`discover: tracking untracked channel ${channelId} miner=${info.miner} escrow=${info.escrow} openedBlock=${info.block} openedAtMs=${openedAtMs ?? 'unknown'} state=${'open' in s ? 'open' : 'pendingAck'}`);
  }
  if (added > 0) writeFileSync(TRACK_FILE, [...tracked].join('\n') + '\n');
  console.log(`discover done: ${found.size} own channel-open events in window, ${added} newly tracked, head=${head}`);
  console.log(`discover_result newly_tracked_ids=${newlyTracked.length ? newlyTracked.join(',') : '-'} window=${WINDOW}`);
} finally {
  await api.disconnect();
}
process.exit(0);
