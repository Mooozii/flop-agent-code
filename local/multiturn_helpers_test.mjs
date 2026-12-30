// multiturn_helpers_test.mjs — offline unit tests (mock fetch/signer,
// no network, no chain, zero spend). Run: node local/multiturn_helpers_test.mjs
import assert from "node:assert";
import {
  makeMinerFetch, isSignedRequest, routeRetryCapMs,
  normalizeEnclaveKeyHex, hexToU8a, createOpenGuard,
  captureChannelRecord, isFrozenOrUnconfirmed, isBudgetOrAllowance,
  allowanceGuardDecision, timeoutExcluded, expiredUnresolvedSpends,
  rawTxOutcomeDecision, parseMtTxEraBlocks, shorterEraDecision,
  makePatientSubmitter, makeTrackOutcome, rawBlockTxFound,
  slotLimitFor, MAX_PARALLEL, hasReserveEntry, coopCloseAccepted,
  validChallenge, reportChannelClosed, estTokens, assembleCorpus,
  buildTurnMessages, slowTurnDecision, settleableGn, parsePoolRows, poolRowsFrom,
  unlockEscrowCap, pickUnlockEscrow,
} from "./multiturn_helpers.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// SDK-dependent tests (real FileSpendJournal, blake2) run where
// local/node_modules is installed (deployment); bare public-repo
// checkout without deps skips only those, pure tests still run.
let sdk = null, blake2AsHex = null;
try {
  sdk = await import("./node_modules/@flop-labs/sdk/dist/index.js");
  ({ blake2AsHex } = await import("./node_modules/@polkadot/util-crypto/index.js"));
} catch { console.log("SKIP sdk-dependent tests (local/node_modules absent)"); }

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
// trackOutcome incremental cursor + transient RPC error recovery
{
  const scans = [];
  let viewCalls = 0;
  const views = [105n, 110n, 132n];
  const track = makeTrackOutcome({
    log: () => {}, sleep: async () => {}, pollMs: 1, maxWaitMs: 60_000,
    finalizedView: async () => {
      viewCalls++;
      if (viewCalls === 2) throw new Error("rpc flap");
      return { block: views.shift() ?? 132n };
    },
    finalizedOutcome: async (view, tx, accepts) => {
      scans.push([String(tx.eraBirth), String(tx.eraPeriod)]);
      if (view.block >= 132n) {
        const ev = [{ section: "system", method: "ExtrinsicSuccess", data: {} }];
        return accepts(ev) ? { phase: "finalized", blockHash: "0xb" } : { phase: "conflict" };
      }
      return { phase: "pending" };
    },
  });
  const out = await track({ txHash: "0xabc", eraBirth: 100n, eraPeriod: 32n, signer: "a", accountNonce: 1n });
  ok("trackOutcome rpc flap recovers + events captured", out.phase === "finalized" && out.events.length === 1);
  ok("trackOutcome incremental cursor scans", JSON.stringify(scans) === JSON.stringify([["100", "32"], ["105", "27"], ["110", "22"]]));
  // dead at era end via cursor reaching death
  const track2 = makeTrackOutcome({
    log: () => {}, sleep: async () => {}, pollMs: 1, maxWaitMs: 60_000,
    finalizedView: async () => ({ block: 200n }),
    finalizedOutcome: async (view, tx) => ({ phase: view.block >= tx.eraBirth + tx.eraPeriod ? "dead" : "pending" }),
  });
  ok("trackOutcome dead at era end", (await track2({ txHash: "0xabc", eraBirth: 100n, eraPeriod: 32n, signer: "a", accountNonce: 1n })).phase === "dead");
}
// rawBlockTxFound strict validation + blake2 hit on raw hex
if (blake2AsHex) {
  const ext = "0xdeadbeef0102";
  const hash = blake2AsHex(ext);
  const body = { header: { number: "123" }, extrinsics: ["0x00", ext] };
  ok("rawBlock blake2 hex hit", rawBlockTxFound(body, 123, hash.toUpperCase().replace("0X", "0x"), (x) => blake2AsHex(x)));
  ok("rawBlock miss", !rawBlockTxFound(body, 123, "0x" + "0".repeat(64), (x) => blake2AsHex(x)));
  for (const [name, b] of [["null body", null], ["missing extrinsics", { header: { number: "123" } }],
      ["height mismatch", { header: { number: "124" }, extrinsics: [] }]]) {
    let threw = false;
    try { rawBlockTxFound(b, 123, hash, (x) => blake2AsHex(x)); } catch { threw = true; }
    ok(`rawBlock ${name} throws not dead`, threw);
  }
}
// journal rotation: failed full-budget reserve in old dir, new dir clean
if (sdk) {
  const root = mkdtempSync(join(tmpdir(), "mt-journal-"));
  const genesis = "0x" + "1".repeat(64), owner = "5Fz9f4gde5kT567Vc4Xo1XDd2NBrZwnq8Ra98AKwkLi1uBub";
  const payersRoot = join(root, "payers");
  const entry = (txHash) => ({
    kind: "open", genesis, owner, signer: owner, channel: "0x" + "2".repeat(64),
    accountNonce: "1", amount: "1000000000000000000", txHash,
    eraBirth: "100", eraPeriod: "32",
  });
  try {
    const j1 = new sdk.computeChannel.FileSpendJournal(join(root, "journal-a1"), genesis, owner, { payersRoot });
    await j1.acquire();
    await j1.reserve(entry("0x" + "a".repeat(64)), 1_000_000_000_000_000_000n);
    await j1.resolve("0x" + "a".repeat(64), "failed", "open dead zero spend");
    ok("old journal debited full budget after failed", j1.budgetDebit() === 1_000_000_000_000_000_000n);
    let budgetBlocked = false;
    try { await j1.reserve(entry("0x" + "b".repeat(64)), 1_000_000_000_000_000_000n); }
    catch (e) { budgetBlocked = /budget/i.test(String(e.message || e)) || e.code === "CHANNEL_BUDGET_EXCEEDED"; }
    ok("same journalDir second reserve budget-blocked", budgetBlocked);
    await j1.release();
    const j2 = new sdk.computeChannel.FileSpendJournal(join(root, "journal-a2"), genesis, owner, { payersRoot });
    await j2.acquire();
    let siblingsOk = true;
    try { j2.assertSiblingsResolved(); } catch { siblingsOk = false; }
    ok("rotated journalDir siblings resolved + debit 0", siblingsOk && j2.budgetDebit() === 0n);
    await j2.reserve(entry("0x" + "b".repeat(64)), 1_000_000_000_000_000_000n);
    ok("rotated journalDir reserve succeeds", j2.budgetDebit() === 1_000_000_000_000_000_000n);
    await j2.release();
  } finally { rmSync(root, { recursive: true, force: true }); }
}
// parallel fixed 1 (wallet spend.lock), streak never raises it
ok("slotLimit streak>=2 still 1", MAX_PARALLEL === 1
  && slotLimitFor({ paused: false, balance: 20, minBalance: 15 }) === 1);
ok("slotLimit paused/low balance 0", slotLimitFor({ paused: true, balance: 20, minBalance: 15 }) === 0
  && slotLimitFor({ paused: false, balance: 14, minBalance: 15 }) === 0);
// pre-reserve zero-spend journal proof
ok("hasReserveEntry absent pre-reserve", !hasReserveEntry([], "0xabc")
  && !hasReserveEntry([{ channel: "0xdef" }], "0xabc"));
ok("hasReserveEntry present post-reserve", hasReserveEntry([{ channel: "0xABC" }], "0xabc"));
ok("coopCloseAccepted variants", coopCloseAccepted(new Error("miner accepted retirement; awaiting finalized settlement"))
  && coopCloseAccepted(new Error("x → 409 {\"error\":\"channel close is in progress\"}"))
  && coopCloseAccepted(new Error("x → 503 busy"))
  && !coopCloseAccepted(new Error("x → 401 unauthorized")));
// rpc freshness picker: lagging skipped, all-lagging least-lag fallback
{
  let pickEndpoint = null, isFresh = null;
  try { ({ pickEndpoint, isFresh } = await import("./rpc_failover.mjs")); } catch {}
  if (!pickEndpoint) { console.log("SKIP rpc picker tests (deps absent)"); }
  else {
  const lag = { endpoint: "a", finAgeMs: 58000, finLagBlocks: 29 };
  const fresh = { endpoint: "b", finAgeMs: 7000, finLagBlocks: 4 };
  const lag2 = { endpoint: "c", finAgeMs: 40000, finLagBlocks: 20 };
  ok("rpc picker skips lagging primary", pickEndpoint([lag, fresh, lag2]) === fresh && isFresh(fresh) && !isFresh(lag));
  ok("rpc picker all-lagging least-lag fallback", pickEndpoint([lag, lag2]) === lag2);
  ok("rpc picker none", pickEndpoint([]) === null && pickEndpoint([null]) === null);
  }
}
// ---- Batch B v2 ----
{
  const followups = Array.from({ length: 13 }, (_, i) => `Followup ${i}?`);
  let allOk = true;
  for (let turn = 0; turn < 15; turn++) {
    const msgs = buildTurnMessages(turn, "T", "x".repeat(5000), "prev", followups);
    const last = msgs[msgs.length - 1].content;
    if (!msgs.every((m) => m.content && !m.content.includes("undefined")) || !last.endsWith("/no_think")) allOk = false;
  }
  ok("v2 TURNS=15 messages non-empty no undefined /no_think tail", allOk);
  const shrunk = buildTurnMessages(5, "T", "y".repeat(16000), "prev", followups);
  ok("v2 shrink rebuild keeps question + /no_think", shrunk[shrunk.length - 1].content.includes("Followup 3? /no_think"));
  const corpora = Array.from({ length: 24 }, (_, i) => ({ title: `C${i}`, body: "z".repeat(45000) }));
  const assembled = assembleCorpus(corpora, 0);
  ok("v2 corpus assembly >=112k <=120k", assembled.body.length >= 112000 && assembled.body.length <= 120000);
  let body = assembled.body;
  let msgs = buildTurnMessages(1, assembled.title, body, "", followups);
  while (estTokens(msgs) > 40960 - 2500 && body.length > 8000) {
    body = body.slice(0, Math.floor(body.length * 0.8));
    msgs = buildTurnMessages(1, assembled.title, body, "", followups);
  }
  ok("v2 estTokens/3.5 sliding <= maxModelLen-2500", estTokens(msgs) <= 40960 - 2500
    && estTokens([{ content: "x".repeat(3500) }]) === 1000);
  // MinerTurnRejectedError shrink-retry simulation: 0.70x up to 3
  let cb = 112000, tries = 0, succeeded = false;
  const fakeTurn = () => { tries++; if (cb > 40000) { const e = new Error("rejected"); e.name = "MinerTurnRejectedError"; throw e; } return true; };
  for (let retry = 0; ; retry++) {
    try { succeeded = fakeTurn(); break; }
    catch (e) {
      if (e.name === "MinerTurnRejectedError" && retry < 3) { cb = Math.max(16000, Math.floor(cb * 0.70)); continue; }
      break;
    }
  }
  ok("v2 rejected 0.70x retry succeeds within 3", succeeded && tries <= 4 && cb <= 40000);
  let cb2 = 112000, broke = false;
  for (let retry = 0; ; retry++) {
    try { throw Object.assign(new Error("rejected"), { name: "MinerTurnRejectedError" }); }
    catch (e) {
      if (retry < 3) { cb2 = Math.max(16000, Math.floor(cb2 * 0.70)); continue; }
      broke = true; break; // turnsDone>=1 clean break path
    }
  }
  ok("v2 rejected 3x still refused clean break floor 16000+", broke && cb2 >= 16000);
  ok("v2 slow 155s shrink ratio", slowTurnDecision(155, 5, 0).action === "shrink"
    && Math.abs(slowTurnDecision(155, 5, 0).ratio - 100 / 155) < 1e-9);
  ok("v2 slow 180s shrink ratio floor", slowTurnDecision(180, 5, 0).ratio === Math.max(0.45, 100 / 180));
  ok("v2 slow 210s deadline break", slowTurnDecision(210, 2, 0).action === "break");
  ok("v2 slow second break", slowTurnDecision(160, 5, 1).action === "break" && slowTurnDecision(150, 5, 0).action === "continue");
  ok("v2 settleableGn gate", settleableGn(4000n, 3000n) === 11600000n && settleableGn(4000n, 2000n) < 10000000n);
  // 6000s window floor <= 1.0: rate 4000, tariff from live plan shape
  const tariff = 41335978835n, rate = 4000n;
  const maxBlocks = 1000000000000000000n / (rate * tariff);
  const windowBlocks = maxBlocks < 3000n ? maxBlocks : 3000n;
  ok("v2 6000s window floorPlanck <= escrow", rate * windowBlocks * tariff <= 1000000000000000000n);
  const rows = parsePoolRows(poolRowsFrom({ ads: [
    { miner_address: "5A", url: "https://a.example", models: ["qwen/qwen3-14b"], min_escrow: 1, freeSlots: 3, accountId: "0x1" },
    { address: "5B", endpoint: "https://b.example", model: "qwen/qwen3-14b", minEscrowFlop: 0.9, capacity_free_slots: 2, account_id: "0x2" },
    { miner: "5C", endpoint: "https://c.example", model: "other", minEscrow: 1 },
  ] }), "qwen/qwen3-14b", "flopmesh-ads");
  ok("v2 pool multi-schema parse", rows.length === 2 && rows[0].miner === "5A" && rows[0].freePlaces === 3
    && rows[1].minEscrow === 0.9 && rows[1].accountId === "0x2");
  ok("v2 poolRowsFrom shapes", poolRowsFrom([1]).length === 1 && poolRowsFrom({ miners: [1, 2] }).length === 2
    && poolRowsFrom({ endpoints: [1] }).length === 1 && poolRowsFrom(null).length === 0);
  ok("v2 reportChannelClosed", reportChannelClosed({ channels: [{ channel: "0xABC", state: "closed" }] }, "0xabc")
    && !reportChannelClosed({ channels: [{ channel: "0xabc", state: "orphaned" }] }, "0xabc")
    && !reportChannelClosed(null, "0xabc"));
  ok("v2 validChallenge", validChallenge("a".repeat(64)) && !validChallenge("<html>502</html>") && !validChallenge(null));
}
// bare-open unlock escrow sizing
{
  const tip = 0.10;
  ok("unlock cap bal1.8@100x skipped", unlockEscrowCap(1.8, 100, tip).outcome === "skipped");
  ok("unlock cap bal2.1@100x cap0.73", Math.abs(unlockEscrowCap(2.1, 100, tip).cap - 0.73) < 1e-9);
  ok("unlock cap bal3@100x cap1", unlockEscrowCap(3.0, 100, tip).cap === 1.0);
  ok("unlock cap bal5/12@100x cap1", unlockEscrowCap(5.0, 100, tip).cap === 1.0 && unlockEscrowCap(12.0, 100, tip).cap === 1.0);
  const c30 = unlockEscrowCap(2.1, 30, 0.03);
  ok("unlock cap bal2.1@30x ok", c30.outcome === "ok" && Math.abs(c30.cap - 1.0) < 1e-9);
  const cMid = unlockEscrowCap(1.8, 30, 0.03);
  ok("unlock cap bal1.8@30x cap1", cMid.outcome === "ok" && cMid.cap === 1.0);
  ok("unlock cap bal1.4@30x partial", Math.abs(unlockEscrowCap(1.4, 30, 0.03).cap - 0.80) < 1e-9);
  ok("pick escrow min0.5 -> 0.55 floor", pickUnlockEscrow(0.5, 1.0).escrow === 0.55);
  ok("pick escrow min0.8 cap0.92 -> 0.82", pickUnlockEscrow(0.8, 0.92).escrow === 0.82);
  ok("pick escrow unknown -> cap", pickUnlockEscrow(null, 0.92).escrow === 0.92 && pickUnlockEscrow(null, 1.0).escrow === 1.0);
  ok("pick escrow planck exact", pickUnlockEscrow(0.5, 1.0).escrowPlanck === 550000000000000000n);
  ok("unlock window floor <= escrow <1800", (() => {
    const rate = 7118n, tariff = 41335978835n, escrow = 1000000000000000000n;
    const wb = escrow / (rate * tariff) > 1200n ? 1200n : escrow / (rate * tariff);
    return wb >= 600n && wb <= 1200n && rate * wb * tariff <= escrow;
  })());
}
console.log(`multiturn_helpers_test: ${n} PASS`);
