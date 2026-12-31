import assert from "node:assert";
import http from "node:http";
import { zombieFlags, applyQuickStatusProbe } from "./faucet_helpers.mjs";
let n = 0; const ok = (name, cond) => { n++; assert(cond, name); console.log(`PASS ${name}`); };
ok("bare502 numeric status", zombieFlags(502, { status: 502 }).bare502);
ok("bare502 numeric code", zombieFlags(502, { code: 502 }).bare502);
ok("bare502 plain text", zombieFlags(502, { raw: "error code: 502" }).bare502);
ok("bare502 grant_pending reason", zombieFlags(502, { reason: "grant_pending" }).bare502);
ok("structured reason not bare", !zombieFlags(502, { reason: "transfer_failed" }).bare502);
ok("structured status not bare", !zombieFlags(502, { status: "pending" }).bare502);
ok("202 receipt pending", zombieFlags(202, { receipt: "x" }).acceptedPending);
let mode = "text502";
const srv = http.createServer((req, res) => {
  if (mode === "text502") { res.writeHead(502); res.end("error code: 502"); }
  else if (mode === "num502") { res.writeHead(502, { "content-type": "application/json" }); res.end('{"status":502}'); }
  else { res.writeHead(202, { "content-type": "application/json" }); res.end('{"status":"pending"}'); }
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;
for (const [m, wantBare, wantPend] of [["text502", true, false], ["num502", true, false], ["pend", false, true]]) {
  mode = m;
  const r = await applyQuickStatusProbe(202, { receipt: "secret-receipt" }, { base });
  const f = zombieFlags(r.finalStatus, r.parsed);
  ok(`fake faucet ${m}`, f.bare502 === wantBare && (m !== "pend" || r.finalStatus === 202));
  ok(`fake faucet ${m} postAccepted no receipt leak`, r.parsed.postAccepted === true && !("receipt" in r.parsed) || m === "pend");
}
srv.close();
console.log(`faucet_helpers_test: ${n} PASS`);
