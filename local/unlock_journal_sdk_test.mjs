// Real SDK integration: FileSpendJournal sibling freeze + reconcile
// unfreeze, isolated mkdtemp payersRoot. Zero spend, no chain.
import assert from "node:assert";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sdk from "./node_modules/@flop-labs/sdk/dist/index.js";
const cc = sdk.computeChannel;
const GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
const OWNER = "5Fz9f4gde5kT567Vc4Xo1XDd2NBrZwnq8Ra98AKwkLi1uBub";
let n = 0; const ok = (name, cond) => { n++; assert(cond, name); console.log(`PASS ${name}`); };
const root = mkdtempSync(join(tmpdir(), "unlock-journal-"));
try {
const payersRoot = join(root, "payers");
const ulDir = join(root, "unlock-bare", "journal-ul-1-a1");
const mtDir = join(root, "journal-mt-2");
mkdirSync(ulDir, { recursive: true, mode: 0o700 }); mkdirSync(mtDir, { recursive: true, mode: 0o700 });
const entry = (tx) => ({ txHash: tx, genesis: GENESIS, owner: OWNER, amount: "1000000000000000000",
  kind: "open", signer: OWNER, channel: "0x" + "ab".repeat(32), eraBirth: "100", eraPeriod: "32", accountNonce: "7" });
// 1) unlock journal reserves then dies ambiguous (release without resolve)
const j1 = new cc.FileSpendJournal(ulDir, GENESIS, OWNER, { payersRoot });
await j1.acquire();
await j1.reserve(entry("0x" + "11".repeat(32)), 1000000000000000000n);
await j1.putChannel({ channel: "0x" + "ab".repeat(32), state: "orphaned", endBlock: "5000", turns: 0 });
await j1.release();
// registry must contain ulDir
const reg = JSON.parse(readFileSync(j1.registryPath, "utf8"));
ok("sdk registry registers unlock journal", reg.journals.includes(ulDir));
// 2) new multiturn journal reserve freezes on sibling unresolved
const j2 = new cc.FileSpendJournal(mtDir, GENESIS, OWNER, { payersRoot });
await j2.acquire();
let froze = false;
try { await j2.reserve(entry("0x" + "22".repeat(32)), 1000000000000000000n); }
catch (e) { froze = /frozen|unresolved/i.test(String(e.message || e)) || e.name === "SpendingFrozenError"; }
ok("sdk sibling ambiguous freezes new reserve", froze);
await j2.release();
// 3) reconcile expired unlock journal with dead reader -> unfreeze
const j1b = new cc.FileSpendJournal(ulDir, GENESIS, OWNER, { payersRoot });
await j1b.acquire();
const report = await cc.reconcileSpendJournal(j1b, {
  txOutcome: async () => "dead",
  channel: async () => ({ channel: { state: "Open", openedAt: 100n, maxDuration: 1200n } }),
});
ok("sdk reconcile resolves expired ambiguous", report.unresolved.length === 0);
ok("sdk reconcile report orphaned channel tracked",
  (report.channels || []).some((c) => c.state !== "closed"));
await j1b.release();
const j2b = new cc.FileSpendJournal(mtDir, GENESIS, OWNER, { payersRoot });
await j2b.acquire();
await j2b.reserve(entry("0x" + "22".repeat(32)), 1000000000000000000n);
ok("sdk reserve unfreezes after reconcile", true);
await j2b.release();
console.log(`unlock_journal_sdk_test: ${n} PASS`);
} finally { rmSync(root, { recursive: true, force: true }); }
