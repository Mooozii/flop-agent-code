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
