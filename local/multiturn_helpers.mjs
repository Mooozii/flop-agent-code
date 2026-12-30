// multiturn_helpers.mjs — pure multi-turn guards + minerFetch factory.
// No chain, no keystore, no SDK imports: signSessionRequest is injected
// by multiturn_run.mjs so these paths are unit-testable offline with a
// mock fetch/signer (local/multiturn_helpers_test.mjs). Zero spend here.

// ---- headers ----
export function headerGet(headers, name) {
  if (!headers) return null;
  const want = name.toLowerCase();
  if (typeof headers.get === "function") {
    try { return headers.get(name) ?? headers.get(want); } catch { return null; }
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0]).toLowerCase() === want) return pair[1];
    }
    return null;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === want) return v;
  }
  return null;
}
export function headersToObject(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === "function") {
    headers.forEach((v, k) => { out[k] = v; });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) if (Array.isArray(pair)) out[pair[0]] = pair[1];
    return out;
  }
  return { ...headers };
}
// Signed = the SDK already signed this request (x-flop-challenge is set
// by signSessionRequest). An unsigned request receiving 401 is the
// normal handshake that hands back x-flop-session-challenge; it must
// reach the SDK untouched, never be retried here.
export function isSignedRequest(opts = {}) {
  return !!headerGet(opts.headers, "x-flop-challenge");
}

// Retry-window cap per route (not a per-request fetch timeout: the
// SDK's own signal still bounds each attempt). Retrying inside
// fetchImpl for 15 minutes outlives SDK timeouts and wedges a 0-turn
// channel; these caps keep open/close <=45s, ack/checkpoint <=120s,
// everything else <=20s.
export function routeRetryCapMs(pathname) {
  if (pathname === "/session/open" || pathname === "/session/close") return 45_000;
  if (pathname === "/session/ack" || pathname === "/session/checkpoint") return 120_000;
  return 20_000;
}
const CHALLENGE_RE = /^[0-9a-f]{64}$/i;
export const validChallenge = (v) => typeof v === "string" && CHALLENGE_RE.test(v);

// minerFetch(endpoint, captured, deps)
// captured: shared { channelId, key } filled by the wrapped
// rt.connect before any signed request is made (connect itself makes
// signed /session/info + /session/open calls, so capture must happen
// before delegating to the original connect).
// Only signed 401/503/429 retry, each retry re-signed with
// signSessionRequest(key, channelId, method, pathname, body,
// freshChallenge). Merely stuffing x-flop-session-challenge into the
// headers does not re-sign and the miner keeps answering 401.
export function makeMinerFetch(endpoint, captured, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sign = deps.signSessionRequest;
  const log = deps.log ?? (() => {});
  const ua = deps.userAgent;
  const base = String(endpoint).replace(/\/$/, "");
  async function freshChallenge(originalOpts, res) {
    const fromRes = res?.headers?.get?.("x-flop-session-challenge");
    if (validChallenge(fromRes)) return fromRes;
    try {
      const headers = {};
      const routeKey = headerGet(originalOpts.headers, "x-flop-session-key");
      if (routeKey) headers["x-flop-session-key"] = routeKey;
      if (ua) headers["user-agent"] = ua;
      const probe = await fetchImpl(`${base}/session/info`, {
        signal: AbortSignal.timeout(10_000), redirect: "error", credentials: "omit", headers,
      });
      const challenge = probe.headers?.get?.("x-flop-session-challenge");
      try { await probe.body?.cancel(); } catch {}
      return validChallenge(challenge) ? challenge : null;
    } catch { return null; }
  }
  return async (url, opts = {}) => {
    let pathname = "/";
    try { pathname = new URL(url).pathname; } catch {}
    const method = (opts.method || "GET").toUpperCase();
    const deadline = Date.now() + routeRetryCapMs(pathname);
    let delay = deps.initialDelayMs ?? 2000;
    let current = opts;
    for (;;) {
      const res = await fetchImpl(url, current);
      // Unsigned (handshake/info-proof/offer): every status passes
      // through untouched, 401 included.
      if (!isSignedRequest(current)) return res;
      // /session/close 503 passes straight to the SDK: retire()
      // already retries every 5s for up to 10min; intercepting here
      // for 45s only delays the cooperative close.
      if (pathname === "/session/close" && res.status === 503) return res;
      if (![401, 503, 429].includes(res.status)) return res;
      if (current.signal?.aborted) return res;
      if (Date.now() + delay > deadline) return res;
      const body = typeof current.body === "string" ? current.body : (current.body == null ? "" : null);
      if (body === null || !captured?.key || !captured?.channelId || typeof sign !== "function") return res;
      const challenge = await freshChallenge(current, res);
      if (!challenge || current.signal?.aborted || Date.now() + delay > deadline) return res;
      let signedHeaders;
      try {
        signedHeaders = sign(captured.key, captured.channelId, method, pathname, body, challenge);
      } catch { return res; }
      try { await res.text(); } catch {}
      log({ event: "miner_fetch_retry", status: res.status, pathname, delayMs: delay, resigned: true });
      const slept = await abortableSleep(delay, current.signal);
      if (!slept || current.signal?.aborted) {
        // Caller gave up while backing off: surface the miner's last
        // answer is impossible (body drained), so throw the abort.
        throw current.signal?.reason ?? new Error("miner fetch retry aborted");
      }
      delay = Math.min(delay * 2, 60_000);
      const merged = { ...headersToObject(current.headers), ...signedHeaders };
      delete merged["x-flop-session-challenge"];
      current = { ...current, headers: merged };
    }
  };
}
function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const t = setTimeout(() => { cleanup(); resolve(true); }, ms);
    const onAbort = () => { cleanup(); resolve(false); };
    const cleanup = () => { clearTimeout(t); signal?.removeEventListener?.("abort", onAbort); };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

// ---- enclave key (bare open) ----
// info-proof enclave_key: 32-byte hex, bare or 0x-prefixed. Anything
// else (missing/short/non-hex) is unusable for a bare openChannel and
// the candidate is skipped pre-open at zero spend.
export function normalizeEnclaveKeyHex(v) {
  if (typeof v !== "string") return null;
  const bare = v.trim().toLowerCase().replace(/^0x/, "");
  return /^[0-9a-f]{64}$/.test(bare) ? bare : null;
}
export function hexToU8a(hex) {
  const bare = normalizeEnclaveKeyHex(hex) ?? (() => {
    const b = String(hex).trim().toLowerCase().replace(/^0x/, "");
    if (!/^[0-9a-f]*$/.test(b) || b.length % 2) throw new Error("invalid hex");
    return b;
  })();
  const out = new Uint8Array(bare.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(bare.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// ---- single-open guard ----
// One session never opens a second channel: topUp always refused,
// second open hard-refused (SDK rollover must not spend again).
export function createOpenGuard() {
  let opens = 0;
  return {
    get opens() { return opens; },
    assertSpend(kind) {
      if (kind === "topUp") throw new Error("topUp forbidden: escrow 1.0 hard cap");
      if (kind === "open" && opens > 0) {
        throw Object.assign(
          new Error(`second channel open refused: opens=${opens} already in this session`),
          { code: "CHANNEL_BUDGET_EXCEEDED" });
      }
    },
    markOpen() { opens += 1; },
    // A patient-submitter-proven dead open (era expired unincluded,
    // zero spend) never opened a channel: release the slot so the
    // next candidate may try. Only for proven-dead, never ambiguous.
    markDeadOpen() { if (opens > 0) opens -= 1; },
  };
}

// ---- channel capture (0-turn tracking) ----
// Fold a journal ChannelRecord (opening/open/orphaned/...) into the
// channels.json record the moment the SDK writes it, so a channelId
// exists on disk even if the process dies before turn 0 returns.
export function captureChannelRecord(rec, record) {
  if (!rec || !record?.channel) return false;
  let changed = false;
  if (rec.channelId !== record.channel) { rec.channelId = record.channel; changed = true; }
  if (record.endBlock != null && Number(record.endBlock) > 0 && rec.endBlock !== Number(record.endBlock)) {
    rec.endBlock = Number(record.endBlock); changed = true;
  }
  return changed;
}

// ---- error classification ----
export function isFrozenOrUnconfirmed(e) {
  const code = e?.code || "";
  const name = e?.name || "";
  const msg = String(e?.message || e || "");
  return code === "SPENDING_FROZEN"
    || name === "SpendingFrozenError" || name === "TransactionUnconfirmedError"
    || /spending is frozen|TransactionUnconfirmed/i.test(msg);
}
export function isBudgetOrAllowance(e) {
  const code = e?.code || "";
  return code === "CHANNEL_BUDGET_EXCEEDED" || code === "CALIBRATED_ALLOWANCE_TOO_SMALL";
}

// ---- allowance window guard ----
// Before turn >=1: the verified work plus this turn's worst case must
// be settleable inside the window at the calibrated allowance rate:
//   authoredOpenedAt + ceilDiv(totalGn + worstGn, allowRate)
//     <= endBlock - 100
// Unknown rate/endBlock => ok (SDK settleable-allowance checks still
// apply); a known breach => break to allowanceWait + timedClose and
// keep the completed turns instead of burning the channel.
export function allowanceGuardDecision({ authoredOpenedAt, totalGn, worstGn, allowRate, endBlock }) {
  const authored = BigInt(authoredOpenedAt ?? 0);
  const rate = allowRate == null ? 0n : BigInt(allowRate);
  const end = endBlock == null ? 0n : BigInt(endBlock);
  if (authored <= 0n || rate <= 0n || end <= 0n) return { ok: true, reason: "unknown inputs" };
  const need = authored + (BigInt(totalGn) + BigInt(worstGn) + rate - 1n) / rate;
  const limit = end - 100n;
  return { ok: need <= limit, needBlock: need, limitBlock: limit, allowRate: rate };
}

// ---- timeout structural exclusion ----
// maxDuration >= 1800 blocks is a multi-turn window (bare-open floor
// sizing never goes below 1800s); ordinary timeout recovery must not
// touch it. 0-receipt handoff channels are the explicit exception.
export function timeoutExcluded(maxDuration, zeroReceipt) {
  return Number(maxDuration) >= 1800 && !zeroReceipt;
}

// ---- journal reconcile helpers ----
// Unresolved (pending/ambiguous) spends whose era has fully passed at
// the finalized head: finalizedHead > eraBirth + eraPeriod.
export function expiredUnresolvedSpends(entries, finalizedHead) {
  const head = BigInt(finalizedHead);
  return (entries || []).filter((e) =>
    (e.status === "pending" || e.status === "ambiguous")
    && head > BigInt(e.eraBirth) + BigInt(e.eraPeriod));
}
// Raw-scan fallback decision when historical state is discarded: the
// era window's blocks were read without state (getBlockHash/getBlock
// only). Not found through era end => dead. Found + channel present
// at finalized head => the open landed. Found + no channel => the
// dispatch failed. topUp presence proves nothing about the amount,
// so it stays unknown rather than resolving wrongly.
export function rawTxOutcomeDecision({ found, channelExists, kind }) {
  if (!found) return "dead";
  if (kind !== "open") return "unknown";
  return channelExists ? "succeeded" : "failed";
}

// ---- short-era signing + patient submitter ----
// LongSession opens sign with SPEND_ERA_PERIOD=64 mortal era; at
// 100x congestion EDF ordering puts a 64-block era at the queue tail
// and it expires unincluded (tip already saturates priority, raising
// it buys nothing). Shortening the signed era to 32 (same birth,
// period divides 64) moves the deadline earlier in EDF. The SDK
// constant stays 64n: LOCAL_DELEGATE_ERA_PERIOD=32n has a tip===0
// validation that must never trigger for our tipped spend; only the
// extrinsic era actually signed is shortened, tip unchanged.
export function parseMtTxEraBlocks(v) {
  if (v === undefined || v === null || v === "") return 32;
  const n = Number(v);
  if (n === 0) return 0; // disabled
  return [16, 32, 64].includes(n) ? n : 32;
}
// Decide whether a mortal era may be shortened in place: target
// divides period, same birth keeps phase alignment
// (birth % period === phase), and best head has used less than a
// quarter of the shortened window so the tx still has room to land.
export function shorterEraDecision({ period, phase, targetEra, birth, head }) {
  const p = Number(period), t = Number(targetEra), b = Number(birth), h = Number(head);
  if (![p, t, b, h].every(Number.isFinite) || t <= 0 || p <= t || p % t !== 0) return null;
  if (b % p !== Number(phase)) return null;
  const lag = h - b;
  if (lag < 0 || lag >= t / 4) return null;
  return t;
}
// Wrap a ChainSubmitter so an unconfirmed send is tracked at
// finality through its (possibly shortened) era instead of being
// abandoned as ambiguous: late-finalized success returns the real
// {txHash, events, blockHash} so LongSession continues seamlessly;
// finalized dispatch failure throws the definite-failure error;
// proven dead (era passed / nonce advanced without inclusion)
// throws the dead error (zero spend, caller must not track the
// channel as opened). SubmissionError is never tracked: the tx may
// never have been broadcast. deps.trackOutcome(prepared) resolves
// {phase: finalized|failed|dead|conflict, blockHash?, events?} and
// owns polling; deps.makeDeadError/makeFailedError build errors the
// journal treats as definite outcomes.
export function makePatientSubmitter(inner, deps = {}) {
  const signedEraOf = deps.signedEraOf ?? new Map();
  const log = deps.log ?? (() => {});
  return {
    get payer() { return inner.payer; },
    get waitsForFinality() { return inner.waitsForFinality; },
    submit: (...a) => inner.submit(...a),
    submitTransaction: (...a) => inner.submitTransaction(...a),
    async prepare(...args) {
      const prepared = await inner.prepare(...args);
      const era = signedEraOf.get(prepared.txHash);
      signedEraOf.delete(prepared.txHash);
      if (era && BigInt(era) !== BigInt(prepared.eraPeriod)) {
        // Journal + --watch must unfreeze on the era actually signed.
        prepared.eraPeriod = BigInt(era);
        log({ event: "patient_era_sync", txHash: prepared.txHash, eraPeriod: era });
      }
      const origSend = prepared.send.bind(prepared);
      prepared.send = async () => {
        try { return await origSend(); }
        catch (e) {
          if (e?.code !== "TRANSACTION_UNCONFIRMED" || e?.status === "SubmissionError") throw e;
          log({ event: "patient_track_start", txHash: prepared.txHash, status: e.status, eraBirth: String(prepared.eraBirth), eraPeriod: String(prepared.eraPeriod) });
          const outcome = await deps.trackOutcome(prepared);
          log({ event: "patient_track_outcome", txHash: prepared.txHash, phase: outcome.phase, blockHash: outcome.blockHash ?? null });
          if (outcome.phase === "finalized") {
            return { txHash: prepared.txHash, events: outcome.events ?? [], blockHash: outcome.blockHash };
          }
          if (outcome.phase === "failed") throw deps.makeFailedError(prepared, outcome);
          if (outcome.phase === "dead") throw deps.makeDeadError(prepared, outcome);
          throw e; // conflict/unknown: stay ambiguous, watch reconciles
        }
      };
      return prepared;
    },
  };
}

// Incremental finalized-outcome tracker for patientSubmitter.
// deps.finalizedView() -> {block: bigint}; deps.finalizedOutcome
// (view, txRecord, accepts) mirrors SDK finalizedTransactionOutcome
// (scans eraBirth+1..min(view.block, eraBirth+eraPeriod)). Cursor
// `through` advances after each pending round so blocks are scanned
// once, not re-scanned from birth every poll. accepts() captures the
// mapped events directly (no second getBlock/events fetch). Single
// RPC failures log + retry until maxWaitMs, never escape as
// ambiguous; expiry returns conflict (watch reconciles).
export function makeTrackOutcome(deps = {}) {
  const log = deps.log ?? (() => {});
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? 5000;
  const maxWaitMs = deps.maxWaitMs ?? 300_000;
  return async (prepared) => {
    const birth = BigInt(prepared.eraBirth);
    const death = birth + BigInt(prepared.eraPeriod);
    let through = birth;
    let capturedEvents = null;
    const deadline = now() + maxWaitMs;
    for (;;) {
      try {
        const view = await deps.finalizedView();
        const last = view.block < death ? view.block : death;
        if (last > through || view.block >= death) {
          const outcome = await deps.finalizedOutcome(view, {
            txHash: prepared.txHash, eraBirth: through,
            eraPeriod: death - through, signer: prepared.signer,
            accountNonce: prepared.accountNonce,
          }, (events) => {
            const ok = events.some((e) => e.section === "system" && e.method === "ExtrinsicSuccess");
            if (ok) capturedEvents = events;
            return ok;
          });
          if (outcome.phase === "finalized") return { ...outcome, events: capturedEvents ?? [] };
          if (outcome.phase !== "pending") return outcome;
          through = last;
        }
      } catch (e) {
        log({ event: "patient_track_rpc_error", txHash: prepared.txHash, error: String(e?.message || e).slice(0, 200) });
      }
      if (now() >= deadline) return { phase: "conflict" };
      await sleep(pollMs);
    }
  };
}
// Raw-block tx presence: body is getBlock.raw JSON
// {header:{number}, extrinsics:["0x.."]}. Strict validation — a
// pruned/null/mismatched body throws, never silently reads as
// not-found (which would misjudge a landed tx dead).
export function rawBlockTxFound(body, height, txHash, hashHex) {
  if (!body || !Array.isArray(body.extrinsics)
      || BigInt(body.header?.number ?? -1) !== BigInt(height)) {
    throw new Error(`raw block at ${height} missing/mismatched (pruned node?); refusing to judge tx outcome`);
  }
  const want = String(txHash).toLowerCase();
  return body.extrinsics.some((x) => hashHex(x).toLowerCase() === want);
}

// Multi-process sessions: SDK FileSpendJournal.acquire() holds the
// wallet-global ~/.flop/payers/<hash>/spend.lock until sess.close(),
// so a second --session subprocess always hits JOURNAL_LOCKED (plus
// same-wallet nonce races). Parallel is fixed at 1 regardless of
// streak; streak/voucherStreak keep recording validation progress.
export const MAX_PARALLEL = 1;
export function slotLimitFor({ paused, balance, minBalance }) {
  if (paused || balance < minBalance) return 0;
  return MAX_PARALLEL;
}
// Pre-reserve zero-spend proof: LongSession.buy() putChannel(opening)
// then prepare()->reserve(). Any throw before reserve leaves NO
// spend entry for the channel in journal entries. Entries present
// => reserve happened => fail-closed (only OPEN_TX_DEAD retries).
export function hasReserveEntry(entries, channelId) {
  if (!Array.isArray(entries) || !channelId) return false;
  const want = String(channelId).toLowerCase();
  return entries.some((e) => String(e?.channel ?? "").toLowerCase() === want);
}
// Cooperative close claim: payable MUST be full escrow re-signed as
// agent receipt, never the journal force-settlement two-part payable.
export function buildCoopClaim(claim, escrow, key, receiptMessage) {
  const payable = BigInt(escrow);
  return {
    channelId: claim.channelId, finalRoot: claim.finalRoot,
    aggregateGn: claim.aggregateGn, payable,
    agentReceiptSig: key.sign(receiptMessage(claim.channelId, claim.finalRoot, claim.aggregateGn, payable)),
    claimedMeasuredRoot: claim.claimedMeasuredRoot,
    transcriptRef: claim.transcriptRef ?? null,
  };
}
// Miner already accepted / is processing the cooperative close:
// RetirementAccepted, 503, or 409 close-in-progress are in-flight,
// not failures.
export function coopCloseAccepted(err) {
  if (!err) return false;
  if (err.name === "RetirementAccepted" || /accepted retirement/i.test(String(err.message || err))) return true;
  const msg = String(err.message || err);
  return /\b503\b/.test(msg) || /\b409\b/.test(msg)
    || /channel close is in progress/i.test(msg)
    || /channel changed during retirement/i.test(msg);
}

// ---- Batch B v2 ----
// reconcileSpendJournal report: {debited, unresolved, channels[]};
// closed iff our channel record state === "closed".
export function reportChannelClosed(report, channelId) {
  if (!report || !channelId) return false;
  return (report.channels ?? []).some((c) =>
    String(c.channel).toLowerCase() === String(channelId).toLowerCase() && c.state === "closed");
}
export const estTokens = (msgs) =>
  Math.ceil(msgs.reduce((n, m) => n + m.content.length, 0) / 3.5);
// Assemble rotating corpora to >=112k chars, cap 120k.
export function assembleCorpus(corpora, startIdx, target = 112000, cap = 120000) {
  if (!corpora?.length) return { title: "science", body: "" };
  const i = ((startIdx % corpora.length) + corpora.length) % corpora.length;
  const main = corpora[i];
  let body = main.body || "";
  let j = i;
  while (body.length < target && corpora.length > 1) {
    j = (j + 1) % corpora.length;
    body += `\n\n--- ${corpora[j].title} ---\n` + (corpora[j].body || "").slice(0, target - body.length + 8000);
    if (j === i) break;
  }
  return { title: main.title, body: body.slice(0, cap) };
}
// Build turn messages from corpusBody only; shrinking corpusBody and
// rebuilding keeps the trailing task + /no_think always intact
// (never slice assembled message content).
export function buildTurnMessages(turn, title, corpusBody, lastAssistant, followups) {
  const system = { role: "system", content: "You are a meticulous analyst. Answer precisely, cite details from the provided text, and build on earlier answers. /no_think" };
  if (turn === 0) return [system, { role: "user", content: `Reply with a one-sentence readiness confirmation for a long analysis of ${title}. /no_think` }];
  if (turn === 1) return [system, { role: "user", content: `Read the following long text carefully.\n\n${corpusBody}\n\nDeep analysis task: explain the central mechanisms, evidence, magnitudes and open problems in this text, citing specific details throughout. /no_think` }];
  return [system,
    { role: "user", content: `Reference text (${title}):\n\n${corpusBody}\n\nAnswer follow-ups from this text and the previous answer. /no_think` },
    { role: "assistant", content: lastAssistant || "(previous answer unavailable)" },
    { role: "user", content: followups[(turn - 2) % followups.length] + " /no_think" }];
}
// Slow-turn policy: >200s with >=2 done => stop-profit break;
// first slow (>150s) proportional shrink toward 100s; second break.
export function slowTurnDecision(secs, turnsDone, slowCount) {
  if (secs <= 150) return { action: "continue" };
  if (secs > 200 && turnsDone >= 2) return { action: "break", reason: "slow_turn_deadline" };
  if (slowCount >= 1) return { action: "break", reason: "slow_turn_close" };
  const ratio = Math.min(0.80, Math.max(0.45, 100 / secs));
  return { action: "shrink", ratio };
}
export const settleableGn = (allowRate, windowBlocks) =>
  BigInt(allowRate) * (BigInt(windowBlocks) > 100n ? BigInt(windowBlocks) - 100n : 0n);
// Multi-schema operator row parser (flopmesh ads / hayes all).
export function parsePoolRows(rows, model, source) {
  const out = [];
  const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
  for (const m of rows || []) {
    const miner = m.miner ?? m.miner_address ?? m.address;
    const endpoint = m.endpoint ?? m.url;
    const hasModel = m.model === model || (Array.isArray(m.models) && m.models.includes(model));
    if (!miner || !endpoint || !hasModel) continue;
    out.push({
      miner, endpoint, model,
      minEscrow: num(m.minEscrowFlop ?? m.min_escrow_flop ?? m.minEscrow ?? m.min_escrow),
      waiting: m.waiting ?? 0, inProgress: m.in_progress ?? m.inProgress ?? m.open ?? 0,
      freePlaces: num(m.capacity_free_slots ?? m.freeSlots),
      readyFlag: m.ready === true,
      accountId: m.account_id ?? m.accountId,
      source,
    });
  }
  return out;
}
export function poolRowsFrom(data) {
  if (Array.isArray(data)) return data;
  return data?.data || data?.ads || data?.endpoints || data?.miners || [];
}

// ---- bare-open unlock (indexer-down fallback) ----
// bareFeeEst = multX*0.010 (measured 0.943@100x, ~6% margin);
// cap keeps 0.25 unlock floor + 0.02 buffer. cap<0.55 => skip.
export function unlockEscrowCap(balance, multX, tipFlop) {
  const bareFeeEst = multX * 0.010;
  const cap = Math.min(1.0, balance - bareFeeEst - tipFlop - 0.25 - 0.02);
  return cap < 0.55 ? { outcome: "skipped", cap, bareFeeEst } : { outcome: "ok", cap, bareFeeEst };
}
export function pickUnlockEscrow(minEscrow, escrowCap) {
  let escrow;
  if (minEscrow != null && minEscrow <= escrowCap)
    escrow = Math.max(0.55, Math.min(escrowCap, Math.round((minEscrow + 0.02) * 100) / 100));
  else escrow = Math.min(1.0, escrowCap);
  // 0.55*0.85=0.4675 >= 0.425 refill threshold
  return { escrow, escrowPlanck: BigInt(Math.round(escrow * 1e6)) * 1_000_000_000_000n };
}
