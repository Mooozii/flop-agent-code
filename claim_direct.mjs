// Direct POST https://faucet.flop.network/v1/testnet/agent-claims
// per http://flop.network/llms.txt "Get Testnet FLOP".
// Signs UTF-8 `flop-faucet-agent/v1|<genesis>|<address>|<nonce>` with the
// identity's own Ed25519 key. Repeating with the SAME nonce returns the same
// tx and never pays twice. Never prints mnemonic/seed/signature.
// Usage: node claim_direct.mjs <nonce>   (nonce required; reuse pending nonce)
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const BASE = process.env.FLOP_BASE || path.dirname(new URL(import.meta.url).pathname);
const home = process.env.HOME;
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
const pub = JSON.parse(fs.readFileSync(path.join(BASE, 'identity.json'), 'utf8'));
const nonce = process.argv[2];
if (!/^\d{1,19}$/.test(nonce || '')) { console.error('nonce required, decimal up to 19 digits'); process.exit(2); }
const msg = `flop-faucet-agent/v1|${pub.genesis}|${pub.address}|${nonce}`;
const { signClaimMessage } = await import('./local/claim_signer.mjs');
const sigHex = await signClaimMessage(BASE, pub, msg);
const body = JSON.stringify({ address: pub.address, nonce, signature: sigHex, async: true }); // async receipt queue (live 2026-12-09, /chain asyncClaims:true)

// Batch A zombie-202 classification: bare502 = HTTP 502 with no structured
// faucet reason/status (gateway dropped it); acceptedPending = 202 pending
// receipt accepted. poll_claim.sh tracks these per nonce and rotates ONLY
// after >30min accepted + >=5 bare502 + no pending/paid since + balance
// not increased. faucet_busy (not forwarded) is never bare502.
const { zombieFlags, applyQuickStatusProbe } = await import('./local/faucet_helpers.mjs');
const family = [4,6].includes(Number(process.argv[3])) ? Number(process.argv[3]) : undefined;
const quick = process.env.FLOP_CLAIM_QUICK === '1';
// JP-home residential line (2026-12-16): argv[3]='residential' routes the same
// signed POST via system proxy CONNECT -> Oracle micro-1 SOCKS5 (new port
// 10000, fail-closed tun9 gateway) -> faucet. Same nonce/body as other
// lines; credentials read from proxy-credentials.txt, never printed.
// Short timeouts so a dead residential node cannot stall the other lines.
// 2026-12-21 failover pool: JP-03 (10000) dead; 40 residential lines
// (8 original + 32 JP/KR added 2026-12-24, manual approval), ONE
// active at a time (state/residential-active.json, written by poll_claim.sh only
// after verified tunnel death). argv[3]='residential-probe' argv[4]=<port> only
// checks tunnel+exit IP via api.ipify.org, never claims. Credentials by
// port from residential-fingerprint-credentials.txt (600), never printed.
// 10000/10000 untouched (legacy/friend).
const residential_POOL = { // port: [label, expectedExit]
  // existing 8 (2026-12-21 pool, label/exit unchanged)
  10000: ['host-residential-1', '0.0.0.0'], 10000: ['host-residential-1', '0.0.0.0'],
  10000: ['host-residential-2', '0.0.0.0'], 10000: ['host-residential-4', '0.0.0.0'],
  10000: ['host-residential-2', '0.0.0.0'], 10000: ['host-residential-3', '0.0.0.0'],
  10000: ['host-residential-3', '0.0.0.0'], 10000: ['host-residential-4', '0.0.0.0'],
  // 2026-12-24 expansion: 32 new JP/KR lines 10000-10000 (A tier 10000-10000, B tier 10000-10000);
  // expectedExit = measured exit at candidate test; KR lines marked drift may move (dynamic IP/NAT).
  10000: ['host-residential-5', '0.0.0.0'],
  10000: ['host-residential-5', '0.0.0.0'],
  10000: ['host-residential-6', '0.0.0.0'],
  10000: ['host-residential-6', '0.0.0.0'],
  10000: ['host-residential-7', '0.0.0.0'],
  10000: ['host-residential-7', '0.0.0.0'],
  10000: ['host-residential-8', '0.0.0.0'],
  10000: ['host-residential-8', '0.0.0.0'], // KR exit drift possible (measured exit != node)
  10000: ['host-residential-9', '0.0.0.0'], // KR exit drift possible (measured exit != node)
  10000: ['host-residential-9', '0.0.0.0'], // KR exit drift possible (measured exit != node)
  10000: ['host-residential-10', '0.0.0.0'], // KR exit drift possible (measured exit != node)
  10000: ['host-residential-10', '0.0.0.0'],
  10000: ['host-residential-11', '0.0.0.0'],
  10000: ['host-residential-11', '0.0.0.0'],
  10000: ['host-residential-12', '0.0.0.0'],
  10000: ['host-residential-12', '0.0.0.0'],
  10000: ['host-residential-13', '0.0.0.0'],
  10000: ['host-residential-13', '0.0.0.0'], // KR exit drift possible (measured exit != node)
  10000: ['host-residential-14', '0.0.0.0'], // KR exit drift possible (measured exit != node)
  10000: ['host-residential-14', '0.0.0.0'], // KR exit drift possible (measured exit != node)
  10000: ['host-residential-15', '0.0.0.0'],
  10000: ['host-residential-15', '0.0.0.0'],
  10000: ['host-residential-16', '0.0.0.0'],
  10000: ['host-residential-16', '0.0.0.0'],
  10000: ['host-residential-17', '0.0.0.0'],
  10000: ['host-residential-17', '0.0.0.0'],
  10000: ['host-residential-18', '0.0.0.0'],
  10000: ['host-residential-18', '0.0.0.0'],
  10000: ['host-residential-19', '0.0.0.0'], // KR exit drift possible (measured exit != node)
  10000: ['host-residential-19', '0.0.0.0'],
  10000: ['host-residential-20', '0.0.0.0'],
  10000: ['host-residential-20', '0.0.0.0'],
};
if (process.argv[3] === 'residential' || process.argv[3] === 'residential-probe') {
  const probe = process.argv[3] === 'residential-probe';
  let active = {};
  try { active = JSON.parse(fs.readFileSync(path.join(BASE, 'state/residential-active.json'), 'utf8')); } catch {}
  let socksPort = probe ? Number(process.argv[4])
    : Number(process.env.FLOP_residential_PORT || active.port || 10000);
  let [poolLabel, poolExit] = residential_POOL[socksPort] || ['jp-03-legacy', '0.0.0.0'];
  let socksHost, socksUser, socksPw, viaHttpProxy = true, httpProxyUrl = null;
  const { loadProxies } = await import('./local/claim_signer.mjs');
  const proxyEntries = loadProxies(BASE);
  if (proxyEntries.length) {
    let entry = null;
    const sel = process.argv[4];
    if (probe && sel !== undefined) entry = (/^\d+$/.test(sel) && proxyEntries[Number(sel)]) ? proxyEntries[Number(sel)] : proxyEntries.find((e) => e.label === sel || String(e.port) === sel) || null;
    if (!entry) {
      let act = {}; try { act = JSON.parse(fs.readFileSync(path.join(BASE, 'state/residential-active.json'), 'utf8')); } catch {}
      entry = proxyEntries[act.index ?? 0] || proxyEntries.find((e) => e.port === act.port) || proxyEntries[0];
    }
    if (!entry) { console.log(JSON.stringify({ probe, ok: false, error: 'proxy entry not found' })); process.exit(0); }
    socksHost = entry.host; socksPort = Number(entry.port);
    socksUser = entry.user || ''; socksPw = entry.pass || '';
    poolLabel = entry.label || 'residential'; poolExit = entry.expectedExit || '';
    viaHttpProxy = !!entry.viaHttpProxy; httpProxyUrl = entry.httpProxy || null;
  }
  else if (socksPort === 10000) {
    const credLine = fs.readFileSync(path.join(home, 'workspace/oracle-arm/proxy-credentials.txt'), 'utf8')
      .split('\n').find(l => l.startsWith('micro-1 '));
    [, , socksHost, , socksUser, socksPw] = credLine.split(/\s+/);
  } else {
    const credLine = fs.readFileSync(path.join(home, 'workspace/oracle-arm/residential-fingerprint-credentials.txt'), 'utf8')
      .split('\n').find(l => { const f = l.trim().split(/\s+/); return Number(f[3]) === socksPort; });
    if (!credLine) { console.log(JSON.stringify({ probe, ok: false, port: socksPort, error: 'no credential for port' })); process.exit(0); }
    [, , socksHost, , socksUser, socksPw] = credLine.trim().split(/\s+/);
  }
  const targetHost = probe ? 'api.ipify.org' : 'faucet.flop.network';
  const proxy = viaHttpProxy ? new URL(httpProxyUrl || process.env.https_proxy || process.env.HTTPS_PROXY) : null;
  const deadline = Date.now() + Number(process.env.FLOP_residential_DEADLINE_MS || 20000);
  const remaining = () => Math.max(1000, deadline - Date.now());
  // Reject on clean close too, not just 'error': when the residential
  // tunnel is down the chain may close the socket without an error, and
  // a promise that never settles makes Node exit 13 with an unsettled
  // top-level await warning instead of the structured residential error
  // (seen in poll-loop.log from 2026-12-17 09:17 JST after JP-03 died).
  const readUntil = (sock, marker) => new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (c) => { buf = Buffer.concat([buf, c]); const i = buf.indexOf(marker);
      if (i >= 0) { cleanup(); resolve([buf.subarray(0, i + marker.length), buf.subarray(i + marker.length)]); } };
    const onErr = (e) => { cleanup(); reject(e); };
    const onClose = () => { cleanup(); reject(new Error('residential chain closed')); };
    const cleanup = () => { sock.off('data', onData); sock.off('error', onErr); sock.off('close', onClose); sock.off('end', onClose); };
    sock.on('data', onData); sock.on('error', onErr); sock.once('close', onClose); sock.once('end', onClose);
  });
  const readN = (sock, n, pre) => new Promise((resolve, reject) => {
    let buf = pre || Buffer.alloc(0);
    if (buf.length >= n) return resolve([buf.subarray(0, n), buf.subarray(n)]);
    const onData = (c) => { buf = Buffer.concat([buf, c]);
      if (buf.length >= n) { cleanup(); resolve([buf.subarray(0, n), buf.subarray(n)]); } };
    const onErr = (e) => { cleanup(); reject(e); };
    const onClose = () => { cleanup(); reject(new Error('residential chain closed')); };
    const cleanup = () => { sock.off('data', onData); sock.off('error', onErr); sock.off('close', onClose); sock.off('end', onClose); };
    sock.on('data', onData); sock.on('error', onErr); sock.once('close', onClose); sock.once('end', onClose);
  });
  try {
    const sock = viaHttpProxy ? net.connect({ host: proxy.hostname, port: Number(proxy.port || 3128), timeout: remaining() }) : net.connect({ host: socksHost, port: socksPort, timeout: remaining() });
    await new Promise((resolve, reject) => { sock.once('connect', resolve); sock.once('error', reject); sock.once('timeout', () => reject(new Error('proxy connect timeout'))); });
    sock.setTimeout(remaining(), () => sock.destroy(new Error('residential chain timeout')));
    if (viaHttpProxy) {
      let connectReq = `CONNECT ${socksHost}:${socksPort} HTTP/1.1\r\nHost: ${socksHost}:${socksPort}\r\n`;
      if (proxy.username) connectReq += 'Proxy-Authorization: Basic ' +
        Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password || '')}`).toString('base64') + '\r\n';
      sock.write(connectReq + '\r\n');
      const [head, rest0] = await readUntil(sock, '\r\n\r\n');
      if (!head.toString().includes(' 200')) throw new Error('proxy CONNECT failed: ' + head.toString().split('\r\n')[0]);
      if (rest0.length) throw new Error('unexpected bytes after CONNECT');
    }
    const useAuth = Boolean(socksUser);
    sock.write(Buffer.from([0x05, 0x01, useAuth ? 0x02 : 0x00]));
    const [greet] = await readN(sock, 2);
    if (greet[0] !== 0x05 || greet[1] !== (useAuth ? 0x02 : 0x00)) throw new Error('socks greeting rejected');
    if (useAuth) {
      const un = Buffer.from(socksUser), pw = Buffer.from(socksPw);
      sock.write(Buffer.concat([Buffer.from([0x01, un.length]), un, Buffer.from([pw.length]), pw]));
      const [auth] = await readN(sock, 2);
      if (auth[1] !== 0x00) throw new Error('socks auth failed');
    }
    const hb = Buffer.from(targetHost);
    sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hb.length]), hb, Buffer.from([0x01, 0xbb])]));
    const [rep, rest1] = await readN(sock, 4);
    if (rep[1] !== 0x00) throw new Error('socks connect failed rep=' + rep[1]);
    let rest = rest1;
    if (rep[3] === 0x01) [, rest] = await readN(sock, 4, rest);
    else if (rep[3] === 0x03) { const [l, r] = await readN(sock, 1, rest); [, rest] = await readN(sock, l[0], r); }
    else if (rep[3] === 0x04) [, rest] = await readN(sock, 16, rest);
    [, rest] = await readN(sock, 2, rest);
    if (rest.length) throw new Error('unexpected bytes after socks connect');
    const tlsSock = tls.connect({ socket: sock, servername: targetHost, timeout: remaining() });
    await new Promise((resolve, reject) => { tlsSock.once('secureConnect', resolve); tlsSock.once('error', reject); tlsSock.once('close', () => reject(new Error('residential chain closed'))); });
    tlsSock.write(probe
      ? `GET /?format=json HTTP/1.1\r\nHost: api.ipify.org\r\nConnection: close\r\n\r\n`
      : `POST /v1/testnet/agent-claims HTTP/1.1\r\nHost: faucet.flop.network\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    const chunks = [];
    await new Promise((resolve, reject) => { tlsSock.on('data', c => chunks.push(c)); tlsSock.once('end', resolve); tlsSock.once('close', resolve); tlsSock.once('error', reject); });
    const raw = Buffer.concat(chunks).toString('utf8');
    const splitAt = raw.indexOf('\r\n\r\n');
    const respHead = raw.slice(0, splitAt), respBody = raw.slice(splitAt + 4);
    const httpStatus = Number((respHead.match(/^HTTP\/1\.[01] (\d+)/) || [])[1]) || null;
    let bodyText = respBody;
    if (/transfer-encoding:\s*chunked/i.test(respHead)) {
      // AUDIT7 P2-6: chunked guard breaks on truncated stream (no CRLF / bad size)
      let out = '', r = respBody;
      while (true) { const i = r.indexOf('\r\n'); const n = parseInt(r.slice(0, i), 16);
        if (i < 0 || !Number.isFinite(n) || n <= 0) break; out += r.slice(i + 2, i + 2 + n); r = r.slice(i + 2 + n + 2); }
      bodyText = out;
    }
    let parsed; try { parsed = JSON.parse(bodyText); } catch { parsed = { raw: bodyText.slice(0, 500) }; }
    if (probe) {
      console.log(JSON.stringify({ probe: true, ok: !!parsed.ip, port: socksPort, label: poolLabel, exit: parsed.ip || null, expectedExit: poolExit, httpStatus }));
      process.exit(0);
    }
    let finalParsed = parsed, finalStatus = httpStatus;
    if (quick) { const r = await applyQuickStatusProbe(httpStatus, parsed); finalParsed = r.parsed; finalStatus = r.finalStatus; }
    const out = { httpStatus, nonce, address: pub.address, line: 'residential', residentialPort: socksPort, residentialLabel: poolLabel, residentialExit: poolExit, ...finalParsed, ...zombieFlags(finalStatus, finalParsed) };
    delete out.signature; delete out.receipt;
    console.log(JSON.stringify(out, null, 2));
    const stateDir = path.join(BASE, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'last-claim.json'), JSON.stringify({ jst: new Date(Date.now() + 9*3600*1000).toISOString().slice(0,10), ...out }, null, 2));
  } catch (e) {
    if (probe) console.log(JSON.stringify({ probe: true, ok: false, port: socksPort, label: poolLabel, exit: null, expectedExit: poolExit, error: String(e && e.message || e) }));
    else console.log(JSON.stringify({ httpStatus: null, nonce, address: pub.address, line: 'residential', residentialPort: socksPort, residentialLabel: poolLabel, residentialExit: poolExit, error: String(e && e.message || e), note: 'residential line failed; other lines continue with same nonce' }));
  }
  process.exit(0);
}
const req = https.request('https://faucet.flop.network/v1/testnet/agent-claims', {
  method: 'POST', family, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, timeout: 30000,
}, (res) => {
  let data = '';
  res.on('data', (c) => data += c);
  res.on('end', async () => {
    let parsed; try { parsed = JSON.parse(data); } catch { parsed = { raw: data.slice(0, 500) }; }
    // Async queue: 202 pending + receipt -> poll status (receipt never printed/logged)
    if (!quick && res.statusCode === 202 && parsed.receipt) {
      const receipt = parsed.receipt;
      const waitS = Math.min(Math.max(Number(res.headers['retry-after']) || 10, 5), 60);
      const deadline = Date.now() + 240000;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, waitS * 1000));
        try {
          const st = await new Promise((resolve, reject) => {
            const r2 = https.request('https://faucet.flop.network/v1/testnet/agent-claims/status', {
              method: 'GET', headers: { authorization: `Bearer ${receipt}` }, timeout: 30000,
            }, (res2) => { let d2=''; res2.on('data',c=>d2+=c); res2.on('end',()=>{ let p2; try{p2=JSON.parse(d2);}catch{p2={raw:d2.slice(0,300)};} resolve({httpStatus:res2.statusCode,...p2}); }); });
            r2.on('timeout',()=>r2.destroy(new Error('status timeout')));
            r2.on('error',reject); r2.end();
          });
          if (st.httpStatus === 200 || st.httpStatus === 502) { parsed = { ...st, postAccepted: true }; break; }
          parsed = { status: 'pending', note: 'async queue, still waiting at deadline check' };
        } catch { /* keep polling until deadline */ }
      }
    }
    // Do not print signature/receipt; print outcome fields only.
    // FIX6: non-quick status poll may replace parsed with the /status
    // result (httpStatus 502) — zombie flags must use THAT status, not the
    // outer 202, or bare502 is always false.
    if (quick) { const r = await applyQuickStatusProbe(res.statusCode, parsed); parsed = r.parsed; }
    const finalStatus = (parsed && parsed.httpStatus != null) ? parsed.httpStatus : res.statusCode;
    const out = { httpStatus: res.statusCode, nonce, address: pub.address, ...parsed, ...zombieFlags(finalStatus, parsed) };
    delete out.signature; delete out.receipt;
    console.log(JSON.stringify(out, null, 2));
    const stateDir = path.join(BASE, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'last-claim.json'), JSON.stringify({ jst: new Date(Date.now() + 9*3600*1000).toISOString().slice(0,10), ...out }, null, 2));
  });
});
req.on('timeout', () => { req.destroy(new Error('request timeout')); });
req.on('error', (e) => { console.log(JSON.stringify({ httpStatus: null, nonce, address: pub.address, error: String(e && e.message || e), note: 'timeout/transport: claim may be queued; check balance and reconcile with same nonce' })); process.exit(0); });
req.end(body);
