// fee_check.mjs — query the live FLOP Testnet fee multiplier.
// Prints the multiplier as a plain decimal (e.g. 100.00) on stdout, exit 0.
// On failure prints nothing and exits 1 (caller falls back to reserve).
// Batch A 2026-12-25: backup WSS RPC failover via rpc_failover.mjs
// (genesis-verified per endpoint), and paymentInfo actual open-fee
// measurement: dummy openChannelWithOffer (the --via offer extrinsic the
// unlock actually submits; read-only estimate, never submitted) written
// to state/open-fee-estimate.json for daily_run.sh. Measured 2026-12-25
// @100x: openChannelWithOffer 1.1665 vs conservative mult*0.0119=1.19
// (forceOpen 0.8511, openChannel 0.9431 — NOT used, unlock is via-offer).
import { connectApi } from './rpc_failover.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = join(dirname(fileURLToPath(import.meta.url)), '..');
let api = null;
try {
  const conn = await connectApi({ onSkip: (ep, e) => console.error(`rpc skip ${ep}: ${String(e && e.message || e).slice(0, 120)}`) });
  api = conn.api;
  // RPC420 (2026-12-27): publish the genesis-verified healthy endpoint so
  // daily_run.sh passes it to `flop session run --rpc` — the open extrinsic
  // must not dead-end on the official primary when fee_check already
  // failed over. Written on every successful connect (not only when the
  // paymentInfo measurement below succeeds).
  try {
    writeFileSync(join(BASE, 'state', 'rpc-endpoint.json'), JSON.stringify({
      ts: Math.floor(Date.now() / 1000), endpoint: conn.endpoint,
      genesis: conn.genesis, head: conn.head, source: 'fee_check-connectApi',
    }, null, 2));
  } catch (e) { console.error('rpc-endpoint write failed: ' + String(e && e.message || e).slice(0, 120)); }
  const mult = await api.query.transactionPayment.nextFeeMultiplier();
  const asMultiple = Number(BigInt(mult.toString())) / 1e18;
  if (!Number.isFinite(asMultiple) || asMultiple <= 0) throw new Error('bad multiplier');
  // Actual-fee measurement (best-effort; failure leaves conservative est).
  try {
    const addr = JSON.parse(readFileSync(join(BASE, 'identity.json'), 'utf8')).address;
    const H = '0x' + '11'.repeat(32);
    const offer = api.createType('PalletComputeChannelStandingOffer').toJSON();
    offer.sla = { maxTurns: 1, maxDuration: 1200, reattestEvery: 0 };
    const tx = api.tx.computeChannel.openChannelWithOffer(
      offer, new Uint8Array(64).fill(2), H, H, new Uint8Array(32).fill(1),
      550000000000000000n, new Uint8Array(64).fill(2), 'Standard');
    const info = await tx.paymentInfo(addr);
    const openFee = Number(BigInt(info.partialFee.toString())) / 1e18;
    if (openFee > 0) {
      writeFileSync(join(BASE, 'state', 'open-fee-estimate.json'), JSON.stringify({
        ts: Math.floor(Date.now() / 1000), mult: asMultiple, openFeeWithOffer: openFee,
        endpoint: conn.endpoint, head: conn.head, source: 'paymentInfo-dummy-offer',
      }, null, 2));
    }
  } catch (e) { console.error('paymentInfo measure failed: ' + String(e && e.message || e).slice(0, 120)); }
  console.log(asMultiple.toFixed(2));
  await api.disconnect();
  process.exit(0);
} catch (e) {
  try { if (api) await api.disconnect(); } catch (_) {}
  process.exit(1);
}
