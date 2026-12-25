// rpc_failover.mjs — Batch A (2026-12-25): backup WSS RPC failover.
// Order: official primary, then community backups. EVERY endpoint is
// genesis-verified on connect (block-0 hash must equal TESTNET_GENESIS)
// before any use; a mismatch/unreachable endpoint is skipped, never used.
// Keys never leave this machine: signing stays local (pair objects are
// only handed to the local SDK/api, never sent to an endpoint).
// FLOP_RPC_ENDPOINTS (comma list) overrides the order for tests only.
import { ApiPromise, WsProvider } from '@polkadot/api';

export const TESTNET_GENESIS =
  '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
export const RPC_ENDPOINTS = (process.env.FLOP_RPC_ENDPOINTS
  ? process.env.FLOP_RPC_ENDPOINTS.split(',').map((s) => s.trim()).filter(Boolean)
  : [
      'wss://testnet.flop.network',
      'wss://flop-testnet-rpc.publicnode.com',
      'wss://flop-testnet-rpc.rubynodes.io',
    ]);

const withTimeout = (p, ms, label) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timeout ${ms}ms`)), ms)),
]);

// Connect to ONE endpoint and verify genesis + read head. Throws on any
// failure (unreachable, timeout, genesis mismatch); caller disconnects
// via the returned api on success only.
export async function connectEndpoint(endpoint, timeoutMs = 12000) {
  const t0 = Date.now();
  // autoConnectMs=1000 like the existing callers (false never connects);
  // the race timeout + disconnect below bounds a dead backup endpoint.
  const provider = new WsProvider(endpoint, 1000, {}, timeoutMs);
  let api = null;
  try {
    api = await withTimeout(ApiPromise.create({ provider, noInitWarn: true }), timeoutMs, endpoint);
    await withTimeout(api.isReady, timeoutMs, endpoint + ' isReady');
    const genesis = api.genesisHash.toHex();
    if (genesis !== TESTNET_GENESIS) {
      throw new Error(`genesis mismatch ${genesis} != ${TESTNET_GENESIS}`);
    }
    const head = (await withTimeout(api.rpc.chain.getHeader(), timeoutMs, endpoint + ' head')).number.toNumber();
    return { api, endpoint, genesis, head, latencyMs: Date.now() - t0 };
  } catch (e) {
    try { if (api) await api.disconnect(); else await provider.disconnect(); } catch (_) {}
    throw e;
  }
}

// Try endpoints in order; first genesis-verified connection wins.
// onSkip(endpoint, error) optional logging hook. Throws if all fail.
export async function connectApi({ timeoutMs = 12000, onSkip = null } = {}) {
  let lastErr = null;
  for (const endpoint of RPC_ENDPOINTS) {
    try {
      return await connectEndpoint(endpoint, timeoutMs);
    } catch (e) {
      lastErr = e;
      if (onSkip) onSkip(endpoint, e);
    }
  }
  throw lastErr || new Error('no RPC endpoints configured');
}

// Same failover for the SDK client (multiturn_run.mjs). The SDK itself
// checks expectedGenesisHash; we additionally verify api.genesisHash
// after connect and enforce a per-endpoint timeout. A client that
// resolves after its timeout is disconnected, never used.
export async function connectSdkClient(sdk, pair, { timeoutMs = 20000, onSkip = null } = {}) {
  let lastErr = null;
  for (const endpoint of RPC_ENDPOINTS) {
    let timedOut = false;
    try {
      const client = await withTimeout(
        sdk.FlopClient.createWithKeypair(endpoint, pair, { expectedGenesisHash: TESTNET_GENESIS })
          .then((c) => { if (timedOut) { try { c.api?.disconnect(); } catch (_) {} } return c; }),
        timeoutMs, endpoint);
      const genesis = client.api.genesisHash.toHex();
      if (genesis !== TESTNET_GENESIS) {
        try { await client.api.disconnect(); } catch (_) {}
        throw new Error(`genesis mismatch ${genesis} != ${TESTNET_GENESIS}`);
      }
      return { client, endpoint, genesis };
    } catch (e) {
      timedOut = true;
      lastErr = e;
      if (onSkip) onSkip(endpoint, e);
    }
  }
  throw lastErr || new Error('no RPC endpoints configured');
}

// Probe every endpoint (connect, genesis, head, latency) without keeping
// connections. Used by the Batch A live test / dry-runs.
export async function probeEndpoints(timeoutMs = 12000) {
  const out = [];
  for (const endpoint of RPC_ENDPOINTS) {
    try {
      const r = await connectEndpoint(endpoint, timeoutMs);
      out.push({ endpoint, ok: true, genesis: r.genesis, head: r.head, latencyMs: r.latencyMs });
      await r.api.disconnect();
    } catch (e) {
      out.push({ endpoint, ok: false, error: String((e && e.message) || e).slice(0, 200) });
    }
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const results = await probeEndpoints(Number(process.env.FLOP_RPC_TIMEOUT_MS || 12000));
  for (const r of results) console.log(JSON.stringify(r));
  process.exit(results.some((r) => r.ok) ? 0 : 1);
}
