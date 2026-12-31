// Sign the faucet claim WITHOUT submitting it, so the operator can submit the same
// signed request from a different egress IP (his home network) and bypass
// the shared-IP 24h ip_cooldown. Same identity, same nonce — never a new
// wallet, never a new nonce. The signature covers exactly
// `flop-faucet-agent/v1|<genesis>|<address>|<nonce>` and cannot be reused
// for any other address or nonce. Prints a ready curl command; never prints
// mnemonic/seed/private key.
// Usage: node sign_claim.mjs <nonce>   (reuse the pending nonce)
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// util-crypto: prefer the persistent local install under ~/workspace/flop-testnet/local
// (home survives VM replacement; /usr/lib/node_modules does not — CLI was wiped
// 2026-12-01 18:49 and 20:25 JST). Fall back to the global install if present.
let u;
for (const p of [
  path.join(BASE, 'local/node_modules/@polkadot/util-crypto'),
  path.join(BASE, 'local/node_modules/@flop-labs/cli/node_modules/@polkadot/util-crypto'),
  '/usr/lib/node_modules/@flop-labs/cli/node_modules/@polkadot/util-crypto',
]) { try { u = require(p); break; } catch {} }
if (!u) throw new Error('util-crypto not found (local or global install)');
await u.cryptoWaitReady();
const BASE = process.env.FLOP_BASE || path.dirname(new URL(import.meta.url).pathname);
const pub = JSON.parse(fs.readFileSync(path.join(BASE, 'identity.json'), 'utf8'));
const nonce = process.argv[2];
if (!/^\d{1,19}$/.test(nonce || '')) { console.error('nonce required, decimal up to 19 digits'); process.exit(2); }
const msg = `flop-faucet-agent/v1|${pub.genesis}|${pub.address}|${nonce}`;
const { signClaimMessage } = await import('./local/claim_signer.mjs');
const sigHex = await signClaimMessage(BASE, pub, msg);
const body = { address: pub.address, nonce, signature: sigHex };
const stateDir = path.join(BASE, 'state');
fs.mkdirSync(stateDir, { recursive: true });
fs.writeFileSync(path.join(stateDir, 'home-claim.json'), JSON.stringify({ jst: new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 19), ...body }, null, 2));
console.log(`curl -s -X POST https://faucet.flop.network/v1/testnet/agent-claims -H "content-type: application/json" -d '${JSON.stringify(body)}'`);
console.log(`# saved to ${stateDir}/home-claim.json — same identity, same nonce ${nonce}; submit from a DIFFERENT egress IP than this VM`);
