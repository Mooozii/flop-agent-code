// multiturn_helpers_test.mjs — offline unit tests (mock fetch/signer,
// no network, no chain, zero spend). Run: node local/multiturn_helpers_test.mjs
import assert from "node:assert";
import {
  makeMinerFetch, isSignedRequest, routeRetryCapMs,
  normalizeEnclaveKeyHex, hexToU8a, createOpenGuard,
  captureChannelRecord, isFrozenOrUnconfirmed, isBudgetOrAllowance,
  allowanceGuardDecision, timeoutExcluded, expiredUnresolvedSpends,
  rawTxOutcomeDecision,
} from "./multiturn_helpers.mjs";

let n = 0;
const ok = (name, cond) => { n++; assert(cond, name); console.log(`PASS ${name}`); };
const CH = "a".repeat(64), CH2 = "b".repeat(64);
const res = (status, headers = {}, body = "x") => ({
  status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  text: async () => body,
  body: { cancel: async () => {} },
});

// unsigned 401 passthrough: handshake challenge must reach SDK untouched
{
  let calls = 0;
  const f = makeMinerFetch("https://m.example", {}, {
    fetchImpl: async () => { calls++; return res(401, { "x-flop-session-challenge": CH }); },
    signSessionRequest: () => { throw new Error("must not sign unsigned"); },
  });
  const r = await f("https://m.example/session/info", { headers: {} });
  ok("unsigned 401 passthrough untouched", r.status === 401 && calls === 1);
  ok("unsigned detection", !isSignedRequest({ headers: {} }) && isSignedRequest({ headers: { "X-Flop-Challenge": CH } }));
  ok("unsigned detection Headers instance", isSignedRequest({ headers: new Headers({ "x-flop-challenge": CH }) }));
}
// signed 401 resigns with fresh challenge and retries
{
  const seen = [];
  let calls = 0;
  const f = makeMinerFetch("https://m.example", { key: { id: "k" }, channelId: new Uint8Array(32) }, {
    initialDelayMs: 1,
    fetchImpl: async (url, opts) => {
      calls++;
      seen.push([url, opts]);
      if (url.endsWith("/session/info")) return res(401, { "x-flop-session-challenge": CH2 });
      return calls <= 2 ? res(401) : res(200);
    },
    signSessionRequest: (key, channelId, method, pathname, body, challenge) => {
      assert.strictEqual(challenge, CH2); assert.strictEqual(method, "POST");
      assert.strictEqual(pathname, "/session/open"); assert.strictEqual(body, "{}");
      return { "x-flop-challenge": challenge, "x-flop-signature": "sig2", "x-flop-channel": "0x00" };
    },
  });
  const r = await f("https://m.example/session/open", {
    method: "POST", body: "{}",
    headers: { "x-flop-challenge": CH, "x-flop-signature": "sig1", "x-flop-session-key": "route", "x-flop-session-challenge": "stale" },
  });
  const retryHeaders = seen[seen.length - 1][1].headers;
  ok("signed 401 resigned retry succeeds", r.status === 200);
  ok("retry carries fresh signature, keeps route key, drops stale challenge header",
    retryHeaders["x-flop-signature"] === "sig2" && retryHeaders["x-flop-session-key"] === "route"
    && !("x-flop-session-challenge" in retryHeaders));
}
// signed 503/429 retry; signed 400 does not
for (const status of [503, 429]) {
  let calls = 0;
  const f = makeMinerFetch("https://m.example", { key: {}, channelId: new Uint8Array(32) }, {
    initialDelayMs: 1,
    fetchImpl: async (url) => url.endsWith("/session/info")
      ? res(401, { "x-flop-session-challenge": CH2 })
      : (++calls === 1 ? res(status, { "x-flop-session-challenge": CH2 }) : res(200)),
    signSessionRequest: () => ({ "x-flop-challenge": CH2, "x-flop-signature": "s" }),
  });
  const r = await f("https://m.example/session/ack", { method: "POST", body: "{}", headers: { "x-flop-challenge": CH } });
  ok(`signed ${status} resigned retry`, r.status === 200 && calls === 2);
}
{
  let calls = 0;
  const f = makeMinerFetch("https://m.example", { key: {}, channelId: new Uint8Array(32) }, {
    fetchImpl: async () => { calls++; return res(400); },
    signSessionRequest: () => ({}),
  });
  const r = await f("https://m.example/session/turn", { method: "POST", body: "{}", headers: { "x-flop-challenge": CH } });
  ok("signed 400 no retry", r.status === 400 && calls === 1);
}
// aborted signal: no retry
{
  let calls = 0;
  const ac = new AbortController(); ac.abort();
  const f = makeMinerFetch("https://m.example", { key: {}, channelId: new Uint8Array(32) }, {
    fetchImpl: async () => { calls++; return res(503, { "x-flop-session-challenge": CH2 }); },
    signSessionRequest: () => ({ "x-flop-challenge": CH2 }),
  });
  const r = await f("https://m.example/session/close", { method: "POST", body: "{}", signal: ac.signal, headers: { "x-flop-challenge": CH } });
  ok("aborted signal stops retry", r.status === 503 && calls === 1);
}
// route caps
ok("route caps open/close 45 ack/checkpoint 120 other 20",
  routeRetryCapMs("/session/open") === 45000 && routeRetryCapMs("/session/close") === 45000
  && routeRetryCapMs("/session/ack") === 120000 && routeRetryCapMs("/session/checkpoint") === 120000
  && routeRetryCapMs("/session/turn") === 20000 && routeRetryCapMs("/session/info") === 20000);
// enclave key validation (bare open)
ok("enclaveKey bare hex ok", normalizeEnclaveKeyHex(CH) === CH);
ok("enclaveKey 0x hex ok", normalizeEnclaveKeyHex("0x" + CH.toUpperCase()) === CH);
ok("enclaveKey missing/short/nonhex rejected",
  normalizeEnclaveKeyHex(undefined) === null && normalizeEnclaveKeyHex("ab") === null
  && normalizeEnclaveKeyHex("z".repeat(64)) === null && normalizeEnclaveKeyHex(123) === null);
ok("hexToU8a 32 bytes", hexToU8a(CH).length === 32 && hexToU8a("0x" + CH)[0] === 0xaa);
// open guard: opens>0 hard reject, topUp refused
{
  const g = createOpenGuard();
  g.assertSpend("open"); g.markOpen();
  let code = null;
  try { g.assertSpend("open"); } catch (e) { code = e.code; }
  ok("beforeSpend opens>0 hard reject", code === "CHANNEL_BUDGET_EXCEEDED" && g.opens === 1);
  assert.throws(() => g.assertSpend("topUp"), /topUp forbidden/);
  ok("topUp refused", true);
}
// 0-turn capture: opening then open with endBlock
{
  const rec = { channelId: null, turnsDone: 0 };
  ok("capture opening channelId", captureChannelRecord(rec, { channel: "0xabc", state: "opening" }) && rec.channelId === "0xabc");
  ok("capture open endBlock", captureChannelRecord(rec, { channel: "0xabc", state: "open", endBlock: "2113523" }) && rec.endBlock === 2113523);
  ok("capture ignores empty", !captureChannelRecord(rec, null) && !captureChannelRecord(rec, {}));
}
// frozen/unconfirmed + budget classification
ok("SpendingFrozen classified", isFrozenOrUnconfirmed(Object.assign(new Error("spending is frozen until finalized evidence resolves 0x00"), { code: "SPENDING_FROZEN" })));
ok("TransactionUnconfirmed classified", isFrozenOrUnconfirmed(Object.assign(new Error("x"), { name: "TransactionUnconfirmedError" })));
ok("ordinary error not frozen", !isFrozenOrUnconfirmed(new Error("miner capacity full")));
ok("budget/allowance codes", isBudgetOrAllowance({ code: "CHANNEL_BUDGET_EXCEEDED" })
  && isBudgetOrAllowance({ code: "CALIBRATED_ALLOWANCE_TOO_SMALL" }) && !isBudgetOrAllowance({ code: "X" }));
// allowance guard formula incl. boundary
{
  const base = { authoredOpenedAt: 1000, totalGn: 4000n, worstGn: 4000n, allowRate: 4000n, endBlock: 1200 };
  // need = 1000 + ceil(8000/4000)=1002 <= 1100 ok
  ok("allowance guard inside window", allowanceGuardDecision(base).ok);
  // need 1002 > endBlock-100=1001 breach
  ok("allowance guard breach breaks", !allowanceGuardDecision({ ...base, endBlock: 1101 }).ok);
  ok("allowance guard boundary equal ok", allowanceGuardDecision({ ...base, endBlock: 1102 }).ok);
  ok("allowance guard unknown rate passes to SDK checks", allowanceGuardDecision({ ...base, allowRate: null }).ok);
  ok("allowance guard ceilDiv rounds up",
    allowanceGuardDecision({ authoredOpenedAt: 0 + 1, totalGn: 1n, worstGn: 0n, allowRate: 4000n, endBlock: 10000 }).needBlock === 2n);
}
// maxDuration >=1800 exclusion + zero-receipt exemption
ok("maxDuration 1800 excluded", timeoutExcluded(1800, false));
ok("maxDuration 1799 not excluded", !timeoutExcluded(1799, false));
ok("maxDuration 3600 excluded", timeoutExcluded(3600, false));
ok("zeroReceipt exemption at 1800+", !timeoutExcluded(2457, true));
// journal era expiry
{
  const entries = [
    { status: "ambiguous", eraBirth: "100", eraPeriod: "64" },
    { status: "pending", eraBirth: "200", eraPeriod: "64" },
    { status: "succeeded", eraBirth: "100", eraPeriod: "64" },
  ];
  ok("era expiry strict > birth+period", expiredUnresolvedSpends(entries, 164).length === 0
    && expiredUnresolvedSpends(entries, 165).length === 1);
  ok("raw scan decisions", rawTxOutcomeDecision({ found: false, channelExists: false, kind: "open" }) === "dead"
    && rawTxOutcomeDecision({ found: true, channelExists: true, kind: "open" }) === "succeeded"
    && rawTxOutcomeDecision({ found: true, channelExists: false, kind: "open" }) === "failed"
    && rawTxOutcomeDecision({ found: true, channelExists: true, kind: "topUp" }) === "unknown");
}
console.log(`multiturn_helpers_test: ${n} PASS`);
