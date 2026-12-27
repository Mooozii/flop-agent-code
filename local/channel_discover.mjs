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
// No keystore, no signing, no transactions. Window 600 blocks (~10 min
// at 1s blocks; drop is detected next heartbeat, ~300 blocks after open) —
// a 3000-block scan would not fit the 5-min heartbeat alongside claims.
//
// Usage: node channel_discover.mjs [windowBlocks]
import { ApiPromise, WsProvider } from '@polkadot/api';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = join(dirname(fileURLToPath(import.meta.url)), '..');
const ADDR = JSON.parse(readFileSync(join(BASE, 'identity.json'), 'utf8')).address;
const TRACK_FILE = join(BASE, 'state', 'open-channels.txt');
const WINDOW = Math.min(Math.max(parseInt(process.argv[2] || '600', 10) || 600, 100), 7200);

const provider = new WsProvider('wss://testnet.flop.network', 1000, {}, 30000);
const api = await ApiPromise.create({ provider, noInitWarn: true });
await api.isReady;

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
    tracked.add(channelId);
    added++;
    console.log(`discover: tracking untracked channel ${channelId} miner=${info.miner} escrow=${info.escrow} openedBlock=${info.block} state=${'open' in s ? 'open' : 'pendingAck'}`);
  }
  if (added > 0) writeFileSync(TRACK_FILE, [...tracked].join('\n') + '\n');
  console.log(`discover done: ${found.size} own channel-open events in window, ${added} newly tracked, head=${head}`);
} finally {
  await api.disconnect();
}
process.exit(0);
