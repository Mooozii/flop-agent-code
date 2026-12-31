// Pure faucet classification helpers (real tests import these).
export function zombieFlags(httpStatus, parsed) {
  const hasStrReason = typeof parsed?.reason === 'string' && parsed.reason.trim().length > 0 && parsed.reason !== 'grant_pending';
  const hasStrStatus = typeof parsed?.status === 'string' && ['pending', 'paid', 'included', 'finalized'].includes(parsed.status.toLowerCase());
  const hasStrCode = typeof parsed?.code === 'string' && parsed.code.trim().length > 0;
  return {
    bare502: httpStatus === 502 && !(hasStrReason || hasStrStatus || hasStrCode),
    acceptedPending: httpStatus === 202 && !!(parsed && (parsed.receipt || parsed.status === 'pending')),
  };
}
// One lightweight /status probe for quick 202+receipt. fetchImpl
// injectable for fake-faucet tests; receipt never returned/logged.
export async function probeClaimStatus(receipt, { fetchImpl = fetch, base = 'https://faucet.flop.network', timeoutMs = 8000 } = {}) {
  try {
    const r = await fetchImpl(`${base}/v1/testnet/agent-claims/status`, {
      headers: { authorization: `Bearer ${receipt}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await r.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = { raw: text.slice(0, 500) }; }
    return { httpStatus: r.status, parsed };
  } catch { return null; }
}
export async function applyQuickStatusProbe(httpStatus, parsed, opts = {}) {
  if (httpStatus !== 202 || !parsed?.receipt) return { finalStatus: httpStatus, parsed };
  const st = await probeClaimStatus(parsed.receipt, opts);
  if (!st) return { finalStatus: 202, parsed: { ...parsed, postAccepted: true } };
  const terminal = ['transfer_failed', 'transfer_preparation_failed'].includes(st.parsed?.reason);
  if (st.httpStatus === 200 || st.httpStatus === 502 || terminal) {
    const clean = { ...st.parsed }; delete clean.receipt;
    return { finalStatus: st.httpStatus, parsed: { ...clean, httpStatus: st.httpStatus, postAccepted: true } };
  }
  return { finalStatus: 202, parsed: { ...parsed, postAccepted: true } };
}
