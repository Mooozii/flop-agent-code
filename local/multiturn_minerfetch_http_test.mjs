// multiturn_minerfetch_http_test.mjs — real local HTTP integration
// test for minerFetch against a node:http fake miner, using the SDK's
// real signSessionRequest/SessionKey/verify. No chain, no external
// network, zero spend. Run: node local/multiturn_minerfetch_http_test.mjs
import assert from "node:assert";
import { createServer } from "node:http";
import { cryptoWaitReady } from "./node_modules/@polkadot/util-crypto/index.js";
import * as sdk from "./node_modules/@flop-labs/sdk/dist/index.js";
import { makeMinerFetch, hexToU8a, buildCoopClaim, coopCloseAccepted } from "./multiturn_helpers.mjs";

const cc = sdk.computeChannel;
await cryptoWaitReady();
const key = cc.SessionKey.fromSeed(new Uint8Array(32).fill(7));
const channelId = new Uint8Array(32).fill(9);
const channelHex = "0x" + Buffer.from(channelId).toString("hex");
const STALE = "0".repeat(64);
let currentChallenge = "a".repeat(64);

const seen = { info: 0, open: [], ack: [], close: [] }; let closeMode = "settled";
function signatureValid(req, body) {
  const h = req.headers;
  const msg = cc.sessionRequestMessage(
    h["x-flop-channel"], req.method, new URL(req.url, "http://x").pathname,
    body, h["x-flop-timestamp"], h["x-flop-nonce"], h["x-flop-challenge"]);
  return h["x-flop-channel"] === channelHex
    && cc.verify(key.publicKey, msg, hexToU8a(h["x-flop-signature"] || ""));
}
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString();
    const path = new URL(req.url, "http://x").pathname;
    if (path === "/session/info" && !req.headers["x-flop-challenge"]) {
      // Normal unsigned handshake: 401 + fresh challenge header.
      seen.info++;
      res.writeHead(401, { "x-flop-session-challenge": currentChallenge, "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "unauthorized" }));
    }
    if (path === "/session/open") {
      const valid = signatureValid(req, body);
      seen.open.push({ challenge: req.headers["x-flop-challenge"], valid, body, routeKey: req.headers["x-flop-session-key"] });
      if (req.headers["x-flop-challenge"] !== currentChallenge || !valid) {
        // Challenge rotated: 401 with NO challenge header, forcing
        // minerFetch to probe /session/info for the fresh one.
        res.writeHead(401, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "stale challenge" }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (path === "/session/ack") {
      const valid = signatureValid(req, body);
      seen.ack.push({ challenge: req.headers["x-flop-challenge"], valid });
      if (seen.ack.length === 1) {
        currentChallenge = "b".repeat(64); // rotate + transient 503
        res.writeHead(503, { "x-flop-session-challenge": currentChallenge });
        return res.end("busy");
      }
      if (req.headers["x-flop-challenge"] !== currentChallenge || !valid) {
        res.writeHead(401); return res.end("stale");
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (path === "/session/close") {
      const valid = signatureValid(req, body);
      let parsed = null; try { parsed = JSON.parse(body); } catch {}
      seen.close.push({ valid, body: parsed, routeKey: req.headers["x-flop-session-key"] });
      if (closeMode === "409") { res.writeHead(409, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "channel close is in progress" })); }
      if (closeMode === "503") { res.writeHead(503, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "busy" })); }
      if (closeMode === "accepted") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ accepted: true, channelId: channelHex })); }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ settled: { minerPaid: "850000000000000000" } }));
    }
    res.writeHead(404); res.end();
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const endpoint = `http://127.0.0.1:${server.address().port}`;
let n = 0;
const ok = (name, cond) => { n++; assert(cond, name); console.log(`PASS ${name}`); };
try {
  const minerFetch = makeMinerFetch(endpoint, { key, channelId }, {
    signSessionRequest: cc.signSessionRequest, initialDelayMs: 10,
  });

  // 1) Unsigned 401 handshake passes through untouched, exactly once.
  const probe = await minerFetch(`${endpoint}/session/info`, { headers: {} });
  ok("http unsigned 401 passthrough status", probe.status === 401);
  ok("http unsigned 401 challenge header intact",
    probe.headers.get("x-flop-session-challenge") === currentChallenge);
  await probe.text();
  await new Promise((r) => setTimeout(r, 120));
  ok("http unsigned 401 not retried", seen.info === 1);

  // 2) Signed request with stale challenge: 401 -> probe -> resign
  //    with the real signSessionRequest -> 200, signature verified
  //    server-side, body and routing header preserved.
  const staleHeaders = {
    ...cc.signSessionRequest(key, channelId, "POST", "/session/open", "{}", STALE),
    "x-flop-session-key": "0x" + "c".repeat(64),
    "content-type": "application/json",
  };
  const opened = await minerFetch(`${endpoint}/session/open`, {
    method: "POST", body: "{}", headers: staleHeaders,
  });
  ok("http signed 401 resign retry succeeds", opened.status === 200 && (await opened.json()).ok === true);
  ok("http fake miner saw stale then fresh challenge",
    seen.open.length === 2 && seen.open[0].challenge === STALE
    && seen.open[1].challenge === "a".repeat(64));
  ok("http resigned signature verifies server-side", seen.open[1].valid === true);
  ok("http body + route key preserved on retry",
    seen.open[1].body === "{}" && seen.open[1].routeKey === "0x" + "c".repeat(64));
  ok("http resign probed unsigned info once", seen.info === 2);

  // 3) Signed 503 with rotated challenge in response header: resign
  //    with that challenge, no extra info probe needed.
  const ackHeaders = cc.signSessionRequest(key, channelId, "POST", "/session/ack", "{}", currentChallenge);
  const acked = await minerFetch(`${endpoint}/session/ack`, {
    method: "POST", body: "{}", headers: { ...ackHeaders, "content-type": "application/json" },
  });
  ok("http signed 503 resign retry succeeds", acked.status === 200);
  ok("http 503 retry used rotated challenge + valid signature",
    seen.ack.length === 2 && seen.ack[1].challenge === "b".repeat(64) && seen.ack[1].valid === true);
  ok("http 503 header challenge needs no probe", seen.info === 2);

  // 4) Cooperative close resend: payable re-signed as full escrow
  //    (not journal force-settlement payable), 401 handshake, then
  //    notifyMinerClose; 409/503/RetirementAccepted are in-flight.
  await cc.ready();
  const claim = {
    channelId, finalRoot: new Uint8Array(32).fill(3), aggregateGn: 4965522n,
    payable: 99310440000000013n, agentReceiptSig: new Uint8Array(64),
    claimedMeasuredRoot: new Uint8Array(32).fill(4), transcriptRef: null,
  };
  const coop = buildCoopClaim(claim, "1000000000000000000", key, cc.receiptMessage);
  ok("coop claim payable is escrow not force payable", coop.payable === 1000000000000000000n);
  const routeKey = "0x" + "d".repeat(64);
  const info = await minerFetch(`${endpoint}/session/info`, { headers: { "x-flop-session-key": routeKey } });
  const challenge = info.headers.get("x-flop-session-challenge");
  await info.text();
  ok("coop close 401 handshake challenge", info.status === 401 && challenge === currentChallenge);
  const requestHeaders = (m, p2, b) => cc.signSessionRequest(key, channelId, m, p2, b, challenge);
  const settled = await cc.notifyMinerClose(endpoint, coop, { "x-flop-session-key": routeKey },
    AbortSignal.timeout(30000), requestHeaders, minerFetch);
  ok("coop close settled via fake miner", settled?.minerPaid === "850000000000000000");
  ok("coop close wire payable escrow + valid sig + routeKey",
    seen.close[0].body.payable === "1000000000000000000" && seen.close[0].valid === true
    && seen.close[0].routeKey === routeKey);
  for (const mode of ["409", "503", "accepted"]) {
    closeMode = mode;
    let err = null;
    try {
      await cc.notifyMinerClose(endpoint, coop, { "x-flop-session-key": routeKey },
        AbortSignal.timeout(30000), requestHeaders, minerFetch);
    } catch (e) { err = e; }
    ok(`coop close ${mode} accepted in-flight`, coopCloseAccepted(err));
  }
  closeMode = "settled";
} finally {
  await new Promise((r) => server.close(r));
}
console.log(`multiturn_minerfetch_http_test: ${n} PASS`);
