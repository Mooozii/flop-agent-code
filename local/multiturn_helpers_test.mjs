// multiturn_helpers_test.mjs — offline unit tests (mock fetch/signer,
// no network, no chain, zero spend). Run: node local/multiturn_helpers_test.mjs
import assert from "node:assert";
import {
  makeMinerFetch, isSignedRequest, routeRetryCapMs,
  normalizeEnclaveKeyHex, hexToU8a, createOpenGuard,
  captureChannelRecord, isFrozenOrUnconfirmed, isBudgetOrAllowance,
  allowanceGuardDecision, timeoutExcluded, expiredUnresolvedSpends,
  rawTxOutcomeDecision, parseMtTxEraBlocks, shorterEraDecision,
  makePatientSubmitter,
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
// short-era decision: 64->32 same birth, lag guard, phase guard
{
  ok("era env parse default/16/32/64/0/invalid",
    parseMtTxEraBlocks(undefined) === 32 && parseMtTxEraBlocks("16") === 16
    && parseMtTxEraBlocks("64") === 64 && parseMtTxEraBlocks("0") === 0
    && parseMtTxEraBlocks("99") === 32);
  const birth = 2179322; // birth % 64 = phase
  ok("shorterEra 64->32 same birth lag ok",
    shorterEraDecision({ period: 64, phase: birth % 64, targetEra: 32, birth, head: birth + 3 }) === 32);
  ok("shorterEra lag >= target/4 falls back",
    shorterEraDecision({ period: 64, phase: birth % 64, targetEra: 32, birth, head: birth + 8 }) === null);
  ok("shorterEra phase mismatch falls back",
    shorterEraDecision({ period: 64, phase: (birth + 1) % 64, targetEra: 32, birth, head: birth }) === null);
  ok("shorterEra disabled / non-dividing / not shorter",
    shorterEraDecision({ period: 64, phase: birth % 64, targetEra: 0, birth, head: birth }) === null
    && shorterEraDecision({ period: 64, phase: birth % 64, targetEra: 48, birth, head: birth }) === null
    && shorterEraDecision({ period: 32, phase: birth % 32, targetEra: 32, birth, head: birth }) === null);
  ok("shorterEra 64->16 lag<4", shorterEraDecision({ period: 64, phase: birth % 64, targetEra: 16, birth, head: birth + 3 }) === 16);
}
// patient submitter: era sync, late finalized, dead, failed, passthrough
{
  const unconfirmed = (status) => Object.assign(new Error("unconfirmed"), { code: "TRANSACTION_UNCONFIRMED", status });
  const mkInner = (sendImpl) => ({
    payer: "addr", waitsForFinality: true,
    prepare: async () => ({
      txHash: "0xabc", signer: "addr", accountNonce: 7n, eraBirth: 100n, eraPeriod: 64n,
      send: sendImpl,
    }),
  });
  const deps = (outcome) => ({
    signedEraOf: new Map([["0xabc", 32]]),
    trackOutcome: async (prepared) => { assert.strictEqual(prepared.eraPeriod, 32n); return outcome; },
    makeDeadError: () => Object.assign(new Error("dead"), { code: "OPEN_TX_DEAD", zeroSpend: true }),
    makeFailedError: () => Object.assign(new Error("failed"), { code: "TRANSACTION_FINALIZED_FAILED" }),
  });
  // eraPeriod synced to 32n + late finalized returns events/blockHash
  {
    const sub = makePatientSubmitter(mkInner(async () => { throw unconfirmed("Invalid"); }),
      deps({ phase: "finalized", blockHash: "0xblock", events: [{ section: "computeChannel", method: "ChannelOpened", data: {} }] }));
    const prepared = await sub.prepare("computeChannel", "openChannel", []);
    ok("patient eraPeriod synced 32n", prepared.eraPeriod === 32n);
    const out = await prepared.send();
    ok("patient late finalized recovers", out.txHash === "0xabc" && out.blockHash === "0xblock" && out.events[0].method === "ChannelOpened");
  }
  // dead: zero-spend marker, caller must not track as opened
  {
    const sub = makePatientSubmitter(mkInner(async () => { throw unconfirmed("Dropped"); }), deps({ phase: "dead" }));
    const prepared = await sub.prepare("computeChannel", "openChannel", []);
    let err = null; try { await prepared.send(); } catch (e) { err = e; }
    ok("patient dead zero-spend marker", err?.code === "OPEN_TX_DEAD" && err.zeroSpend === true);
  }
  // finalized failed: definite error
  {
    const sub = makePatientSubmitter(mkInner(async () => { throw unconfirmed("Invalid"); }),
      deps({ phase: "failed", blockHash: "0xblock" }));
    const prepared = await sub.prepare("computeChannel", "openChannel", []);
    let err = null; try { await prepared.send(); } catch (e) { err = e; }
    ok("patient finalized failed definite", err?.code === "TRANSACTION_FINALIZED_FAILED");
  }
  // SubmissionError never tracked; conflict rethrows original ambiguous
  {
    let tracked = 0;
    const d = deps({ phase: "dead" }); const origTrack = d.trackOutcome;
    d.trackOutcome = async (p) => { tracked++; return origTrack(p); };
    const sub = makePatientSubmitter(mkInner(async () => { throw unconfirmed("SubmissionError"); }), d);
    const prepared = await sub.prepare("computeChannel", "openChannel", []);
    let err = null; try { await prepared.send(); } catch (e) { err = e; }
    ok("patient SubmissionError passthrough untracked", err?.status === "SubmissionError" && tracked === 0);
    const sub2 = makePatientSubmitter(mkInner(async () => { throw unconfirmed("Invalid"); }), deps({ phase: "conflict" }));
    const p2 = await sub2.prepare("computeChannel", "openChannel", []);
    err = null; try { await p2.send(); } catch (e) { err = e; }
    ok("patient conflict stays ambiguous", err?.code === "TRANSACTION_UNCONFIRMED");
  }
  // openGuard dead release
  {
    const g = createOpenGuard(); g.assertSpend("open"); g.markOpen();
    let blocked = false; try { g.assertSpend("open"); } catch { blocked = true; }
    g.markDeadOpen();
    let allowed = true; try { g.assertSpend("open"); } catch { allowed = false; }
    ok("openGuard markDeadOpen releases slot", blocked && allowed && g.opens === 0);
  }
}
// /session/close 503 passthrough to SDK retire(), no outer retry
{
  let calls = 0;
  const f = makeMinerFetch("https://m.example", { key: {}, channelId: new Uint8Array(32) }, {
    initialDelayMs: 1,
    fetchImpl: async () => { calls++; return res(503, { "x-flop-session-challenge": CH2 }); },
    signSessionRequest: () => { throw new Error("must not resign close 503"); },
  });
  const r = await f("https://m.example/session/close", { method: "POST", body: "{}", headers: { "x-flop-challenge": CH } });
  ok("session/close 503 passthrough", r.status === 503 && calls === 1);
}
console.log(`multiturn_helpers_test: ${n} PASS`);
