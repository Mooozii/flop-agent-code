// Shared claim signer: mnemonic.txt preferred (unchanged local path),
// keystore.json + password.txt fallback for downstream installs.
// Never prints mnemonic/password/private key/signature.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
export function loadUtilCrypto(BASE) {
  for (const p of [
    path.join(BASE, 'local/node_modules/@polkadot/util-crypto'),
    path.join(BASE, 'local/node_modules/@flop-labs/cli/node_modules/@polkadot/util-crypto'),
    '/usr/lib/node_modules/@flop-labs/cli/node_modules/@polkadot/util-crypto',
  ]) { try { return require(p); } catch {} }
  throw new Error('util-crypto not found (local or global install)');
}
export async function signClaimMessage(BASE, pub, msg) {
  const u = loadUtilCrypto(BASE);
  await u.cryptoWaitReady();
  const msgBytes = new TextEncoder().encode(msg);
  const mnPath = path.join(BASE, 'identity/mnemonic.txt');
  if (fs.existsSync(mnPath) && fs.readFileSync(mnPath, 'utf8').trim()) {
    const pair = u.ed25519PairFromSeed(u.mnemonicToMiniSecret(fs.readFileSync(mnPath, 'utf8').trim()));
    if (u.encodeAddress(pair.publicKey, 42) !== pub.address) throw new Error('key mismatch');
    return '0x' + Buffer.from(u.ed25519Sign(msgBytes, pair)).toString('hex');
  }
  let Keyring = null;
  for (const p of [
    path.join(BASE, 'local/node_modules/@polkadot/keyring'),
    path.join(BASE, 'local/node_modules/@flop-labs/cli/node_modules/@polkadot/keyring'),
    '/usr/lib/node_modules/@flop-labs/cli/node_modules/@polkadot/keyring',
  ]) { try { Keyring = require(p).Keyring; break; } catch {} }
  if (!Keyring) throw new Error('keyring not found for keystore fallback');
  const ks = JSON.parse(fs.readFileSync(path.join(BASE, 'identity/keystore.json'), 'utf8'));
  const pw = process.env.FLOP_PW || fs.readFileSync(path.join(BASE, 'identity/password.txt'), 'utf8').trim();
  const pair = new Keyring({ type: ks.encoding?.content?.[1] ?? 'ed25519', ss58Format: 42 }).addFromJson(ks);
  pair.decodePkcs8(pw);
  if (pair.address !== pub.address) throw new Error('key mismatch');
  return '0x' + Buffer.from(pair.sign(msgBytes)).toString('hex');
}
export function loadProxies(BASE) {
  try {
    const rows = JSON.parse(fs.readFileSync(path.join(BASE, 'state/proxies.json'), 'utf8'));
    return Array.isArray(rows) ? rows.filter((r) => r && r.host && r.port) : [];
  } catch { return []; }
}
