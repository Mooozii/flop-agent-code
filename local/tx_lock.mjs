// tx_lock.mjs — wallet-level mutex for on-chain submissions (batch1 2026-12-25).
// Lock file state/tx-submit.lock {pid,ts,purpose}; stale >180s is stolen
// ONLY if the holder pid is dead (REVIEW1 P1-4: a live holder past 180s
// must not be stolen from, and the finally-unlink must not delete a lock
// someone else now holds — delete only on pid+ts match with our own).
// Wait up to waitMs, then throw — caller skips unrecorded and retries next
// heartbeat rather than colliding on the account nonce.
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const LOCK = join(dirname(fileURLToPath(import.meta.url)), '..', 'state', 'tx-submit.lock');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pidAlive = (pid) => {
  if (!pid || pid === process.pid) return !!pid;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; } // exists but not ours to signal
};
export async function withTxLock(purpose, fn, waitMs = 120000) {
  const deadline = Date.now() + waitMs;
  const myTs = Date.now();
  for (;;) {
    try {
      writeFileSync(LOCK, JSON.stringify({ pid: process.pid, ts: myTs, purpose }), { flag: 'wx' });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let stale = false;
      try {
        const cur = JSON.parse(readFileSync(LOCK, 'utf8'));
        stale = Date.now() - cur.ts > 180000 && !pidAlive(cur.pid);
      } catch { stale = true; }
      if (stale) { try { unlinkSync(LOCK); } catch {} continue; }
      if (Date.now() > deadline) throw new Error(`tx-submit lock held >${waitMs}ms (${purpose}); skipping, retry next run`);
      await sleep(2000);
    }
  }
  try { return await fn(); }
  finally {
    // Delete only our own lock: if we were somehow replaced, the file now
    // belongs to the new holder and must survive our exit.
    try {
      const cur = JSON.parse(readFileSync(LOCK, 'utf8'));
      if (cur.pid === process.pid && cur.ts === myTs) unlinkSync(LOCK);
    } catch {}
  }
}
export const txLockHeld = () => existsSync(LOCK);
