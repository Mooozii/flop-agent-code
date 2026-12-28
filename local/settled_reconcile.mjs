// settled_reconcile.mjs — AUDIT7 P1-2 (2026-12-27): late settled
// reconciliation. If the previous heartbeat's outcome-unknown open landed
// AND cooperatively settled between heartbeats, the balance drops >0.3
// but channel_discover only finds still-Open channels, so cycle-lock /
// settled-since-grant never got written and Section 5 would pay for a
// second unlock. daily_run.sh calls this inside the drop>0.3 branch
// (leak fix 2026-12-28: always, not only when settled-since-grant is
// absent, so the late-burn decision knows whether NEW settled
// accumulated; channel-id dedup makes re-running safe): find PAID
// settled channels from the
// last 20 minutes, accumulate minerPaid into state/cycle-lock.json
// (touch settled-since-grant at >=0.425), deduped by channel id
// (reconciledChannelIds in cycle-lock.json; the normal settle path in
// daily_run.sh records its channel id there too, so a settle already
// counted in-run is never counted twice).
//
// Source: flopscan compute-channels API (verified live 2026-12-27:
// HTTP 200, rows carry status/paymentStatus/minerPaid planck/updatedAt
// ms). If flopscan is unreachable/unparseable, fall back to chain
// events via RPC: Settled events carry only [channel_id, miner_paid,
// burned, aggregate_gn, cooperative] (no agent — metadata verified
// 2026-12-27), so intersect with ChannelOpened/ForceOpenRequested ids
// whose agent is us in the same window, plus ids already tracked in
// open-channels.txt. Read-only: no keystore, no signing, no txs.
// Exit 3 when BOTH sources fail/incomplete so daily_run keeps
// last-balance and rescans next heartbeat instead of forgetting the drop.
//
// Usage: node settled_reconcile.mjs [windowMinutes] [needFlop]
// Test:  FLOP_RECONCILE_FIXTURE=<json file with flopscan rows>
//        FLOP_RECONCILE_STATE_DIR=<tmp state dir> FLOP_RECONCILE_NOW_MS=<ms>
import { readFileSync, writeFileSync, existsSync, appendFileSync, utimesSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = join(dirname(fileURLToPath(import.meta.url)), '..');
const STATE = process.env.FLOP_RECONCILE_STATE_DIR || join(BASE, 'state');
const ADDR = JSON.parse(readFileSync(join(BASE, 'identity.json'), 'utf8')).address;
const WINDOW_MIN = Math.min(Math.max(parseFloat(process.argv[2] || '20') || 20, 1), 240);
const NEED = parseFloat(process.argv[3] || '0.425') || 0.425;
const NOW_MS = parseFloat(process.env.FLOP_RECONCILE_NOW_MS || '') || Date.now();
const LOCK_FILE = join(STATE, 'cycle-lock.json');
const FLAG_FILE = join(STATE, 'settled-since-grant');

function planckToFlop(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e6 ? n / 1e18 : n;
}

// Rows -> [{channelId, minerPaid, tsMs}] PAID settled inside the window.
function pickSettled(rows) {
  const out = [];
  for (const r of rows || []) {
    if (!r || typeof r.channelId !== 'string') continue;
    if (r.agent && r.agent !== ADDR) continue;
    const paid = planckToFlop(r.minerPaid ?? r.miner_paid);
    if (!(paid > 0)) continue;
    const settled = r.status === 'settled' || r.paymentStatus === 'PAID' || r.settlement?.kind === 'settled';
    if (!settled) continue;
    const tsMs = Number(r.settlement?.timestamp || r.updatedAt || r.settledAt || 0);
    if (!tsMs || NOW_MS - tsMs > WINDOW_MIN * 60000 || tsMs - NOW_MS > 5 * 60000) continue;
    out.push({ channelId: r.channelId, minerPaid: paid, tsMs });
  }
  return out;
}

async function fromFlopscan() {
  if (process.env.FLOP_RECONCILE_FIXTURE) {
    const d = JSON.parse(readFileSync(process.env.FLOP_RECONCILE_FIXTURE, 'utf8'));
    return pickSettled(Array.isArray(d) ? d : d.data);
  }
  const url = `https://testnet.flopscan.io/api/compute-channels?agent=${ADDR}&limit=10`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'flop-agent/1.0 (+https://github.com/Mooozii/flop-agent-code)' } });
  if (!res.ok) throw new Error(`flopscan HTTP ${res.status}`);
  const d = await res.json();
  const rows = Array.isArray(d) ? d : d.data;
  if (!Array.isArray(rows)) throw new Error('flopscan rows missing');
  return pickSettled(rows);
}

async function fromChain() {
  const { connectApi } = await import('./rpc_failover.mjs'); // genesis-verified primary/backup failover
  const _conn = await connectApi({ onSkip: (ep, e) => console.log(`rpc skip ${ep}: ${String(e && e.message || e).slice(0, 120)}`) });
  const api = _conn.api;
  console.log(`late settled reconcile: chain fallback rpc endpoint ${_conn.endpoint} genesis-verified head ${_conn.head}`);
  try {
    const head = (await api.rpc.chain.getHeader()).number.toNumber();
    // ~1.9s/block measured 2026-12-27; 1500 blocks covers 20min with margin.
    const windowBlocks = Math.min(1500, Math.max(300, Math.ceil(WINDOW_MIN * 60 / 1.2)));
    const from = Math.max(1, head - windowBlocks + 1);
    const ours = new Set();
    const trackFile = join(STATE, 'open-channels.txt');
    if (existsSync(trackFile)) {
      for (const l of readFileSync(trackFile, 'utf8').split('\n')) if (l.trim()) ours.add(l.trim());
    }
    const settled = new Map(); // channelId -> minerPaid flop
    let failed = 0;
    async function scan(n) {
      const hash = await api.rpc.chain.getBlockHash(n);
      const evs = await api.query.system.events.at(hash);
      for (const { event } of evs) {
        if (event.section !== 'computeChannel') continue;
        const d = event.data.toJSON();
        if (!Array.isArray(d) || typeof d[0] !== 'string') continue;
        if ((event.method === 'ChannelOpened' || event.method === 'ForceOpenRequested') && d[1] === ADDR) {
          ours.add(d[0]);
        } else if (event.method === 'Settled') {
          const paid = planckToFlop(d[1]);
          if (paid > 0) settled.set(d[0], paid);
        }
      }
    }
    async function scanRetry(n) {
      for (let attempt = 0; attempt < 4; attempt++) {
        try { await scan(n); return; }
        catch (_) { await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); }
      }
      failed++;
    }
    const blocks = Array.from({ length: head - from + 1 }, (_, i) => head - i);
    for (let i = 0; i < blocks.length; i += 20) {
      await Promise.all(blocks.slice(i, i + 20).map(scanRetry));
    }
    if (failed > 0) throw new Error(`chain scan incomplete ${failed}/${blocks.length} blocks failed`);
    return [...settled.entries()]
      .filter(([id]) => ours.has(id))
      .map(([channelId, minerPaid]) => ({ channelId, minerPaid, tsMs: NOW_MS }));
  } finally {
    await api.disconnect();
  }
}

let found = null;
let source = 'flopscan';
try {
  found = await fromFlopscan();
} catch (e) {
  console.log(`late settled reconcile: flopscan unavailable (${String(e && e.message || e)}); falling back to chain Settled events`);
  source = 'chain';
  try {
    found = await fromChain();
  } catch (e2) {
    console.log(`late settled reconcile WARN: both sources failed (${String(e2 && e2.message || e2)}); keeping last-balance for rescan`);
    process.exit(3);
  }
}

let cur = {};
try { cur = JSON.parse(readFileSync(LOCK_FILE, 'utf8')); } catch (_) { cur = {}; }
const seen = new Set(Array.isArray(cur.reconciledChannelIds) ? cur.reconciledChannelIds : []);
let cum = Number(cur.cumulativeMinerPaid || 0) || 0;
let added = 0;
for (const s of found) {
  if (seen.has(s.channelId)) continue;
  seen.add(s.channelId);
  cum += s.minerPaid;
  added++;
  console.log(`late settled reconcile: channel ${s.channelId} settled PAID minerPaid ${s.minerPaid.toFixed(4)} via ${source} within ${WINDOW_MIN}min; accumulating into cycle lock (dedup by channel id)`);
}
if (added === 0) {
  console.log(`late settled reconcile: no new PAID settled channel within ${WINDOW_MIN}min via ${source} (cumulative ${cum.toFixed(4)}, need ${NEED})`);
  console.log(`settled_reconcile_result added=0 cumulative=${cum.toFixed(4)} source=${source}`);
  process.exit(0);
}
const out = {
  ...cur,
  cumulativeMinerPaid: Math.round(cum * 1e10) / 1e10,
  settledAt: cur.settledAt || (cum >= NEED ? Math.floor(NOW_MS / 1000) : null),
  reconciledChannelIds: [...seen].slice(-20),
};
const tmp = LOCK_FILE + '.tmp';
writeFileSync(tmp, JSON.stringify(out));
renameSync(tmp, LOCK_FILE);
if (cum >= NEED) {
  appendFileSync(FLAG_FILE, '');
  const t = new Date(NOW_MS);
  utimesSync(FLAG_FILE, t, t);
}
console.log(`late settled reconcile: cumulative minerPaid ${cum.toFixed(4)} (need ${NEED}); ${cum >= NEED ? 'settled-since-grant set, refill unlocked, no duplicate unlock spend' : 'not yet unlocked, may spend again'}`);
console.log(`settled_reconcile_result added=${added} cumulative=${cum.toFixed(4)} source=${source}`);
process.exit(0);
