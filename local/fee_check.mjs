// fee_check.mjs — query the live FLOP Testnet fee multiplier.
// Prints the multiplier as a plain decimal (e.g. 767.05) on stdout, exit 0.
// On failure prints nothing and exits 1 (caller falls back to the 0.12 reserve).
// The multiplier is a Substrate FixedU128 (1.0 = 1e18).
// Evidence fee per registration = 1.3057 * multiplier (POSTHUMAN node-ops).
// Channel-open fee scales with the same multiplier; observed median ~3.76 FLOP
// at ~316x (Dec 6), i.e. open_fee ~= multiplier * 0.0119 (see daily_run.sh).
import { ApiPromise, WsProvider } from '@polkadot/api';

const provider = new WsProvider('wss://testnet.flop.network', 1000, {}, 30000);
let api = null;
try {
  api = await ApiPromise.create({ provider, noInitWarn: true });
  await api.isReady;
  const mult = await api.query.transactionPayment.nextFeeMultiplier();
  const raw = BigInt(mult.toString());
  const asMultiple = Number(raw) / 1e18;
  if (!Number.isFinite(asMultiple) || asMultiple <= 0) throw new Error('bad multiplier ' + raw.toString());
  console.log(asMultiple.toFixed(2));
  await api.disconnect();
  process.exit(0);
} catch (e) {
  try { if (api) await api.disconnect(); } catch (_) {}
  process.exit(1);
}
