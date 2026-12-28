import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openJournal } from "../../apps/daemon/src/governance/journal.ts";
import { openStore, batch } from "../../apps/daemon/src/governance/store.ts";
import { ModelCallLedger } from "../../apps/daemon/src/governance/budget.ts";
import { delegate } from "../../apps/daemon/src/governance/order.ts";
import type { Governance as G } from "@calcite/contract";

const domain = { rootGraphId: "g", branchId: "branch/1" };

test("a child creation, budget and its parent step survive as one unit or not at all", async t => {
  const path = workspace(t);
  const actor: G.CommitActor = {kind:"system",causeId:"fixture"};
  const member = (nodeUid:string): G.Endpoint => ({ ...domain, nodeUid, kind:"commander", incarnation:"1", chamberPath:[] });
  const criteria = [{id:"q",text:"evidence"}];
  const limits = {costMicros:1000,maxDepth:3,maxNodes:3,maxIdleTurns:2,maxAttempts:2,parallelism:2};
  const root: G.OrderWrite = { expectedRevision:null, order:{id:"A",issuer:{...domain,kind:"assistant",threadId:"t"},
    assignee:member("A"), attempt:1, revision:1, mode:"bounded",policyRevision:1,objective:"review",
    deadlineMs:123456789,criteria,limits,status:"running"}, goals:[{id:"g",title:"check",status:"active"}],
    steps:[{id:"p",goalId:"g",needs:[],expected:"proof",assignee:member("C"),status:"ready"}] };
  const open = () => openStore(path,domain,a=>assert.deepEqual(a,actor));
  const store = await open();
  try {
    const init = batch(domain,"init","h0",root);
    init.ledger.push({kind:"grant",accountId:"A",entryId:"e",reservationId:"root",micros:1000,approvalId:"user"});
    store.commit(actor,init);
    const {parent,child:sub} = delegate(root,"p","C","check",criteria,{...limits,maxDepth:2,costMicros:300});
    const send = batch(domain,"send","h1",parent);
    send.writes.push(sub);
    send.ledger.push({kind:"reserve",accountId:"A",entryId:"r",reservationId:"r",forOrderId:"C",stepId:"p",micros:300});
    assert.throws(()=>store.commit(actor,send), /通知/);
    assert.equal(store.snapshot().orders.size,1);
    send.outgoing.push({id:"m",from:member("A"),to:member("C"),attempt:1,orderId:"C",idempotencyKey:"m",payload:sub.order});
    const bad = structuredClone(send);
    bad.outgoing.push(...send.outgoing);
    assert.throws(()=>store.commit(actor,bad), /重复/);
    assert.equal(store.snapshot().ledger.accounts.get("A")?.available,1000);
    const receipt = store.commit(actor,send);
    assert.deepEqual(store.commit(actor,send),receipt);
    assert.throws(()=>store.commit(actor,{...send,requestHash:"different"}), /不一致/);
    assert.throws(()=>store.commit(actor,{...send,actionId:"stale",receipt:{...send.receipt,actionId:"stale"}}), /修订冲突/);
  } finally { store.close(); }
  for(let i=0;i<2;i++){
    const restored = await open();
    try {
      const s = restored.snapshot();
      assert.equal(s.orders.size,2);
      assert.equal(s.messages.size,1);
      assert.equal(s.ledger.accounts.get("A")?.available,700);
      assert.equal(s.orders.get("A")?.order.revision,2);
      assert.equal(restored.lookup(actor,"send")?.revision,2);
    } finally { restored.close(); }
  }
});
const url = new URL("../../apps/daemon/src/governance/journal.ts", import.meta.url).href;
function workspace(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "calcite-journal-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
function child(path: string) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", `
    import {openJournal} from "${url}";
    const j = await openJournal(${JSON.stringify(path)}, ${JSON.stringify(domain)}, () => {});
    j.append({value: "已同步"});
    process.exit(37);
  `], { encoding: "utf8", timeout: 15000, windowsHide: true });
}

test("one writer per domain, lock survives a competing writer and releases on process exit", async t => {
  const path = workspace(t);
  const log = await openJournal(path, domain, () => {});
  try {
    assert.equal(log.append({id: 1}), 1);
    const competing = child(path);
    assert.match(competing.stderr, /写入权/);
    await assert.rejects(openJournal(path, domain, () => {}), /写入权/);
    const other = await openJournal(path, {...domain, branchId: "branch"}, () => {});
    assert.equal(other.sequence, 0);
    other.close();
  } finally { log.close(); }
  assert.throws(() => log.append({id: 2}), /已关闭/);
  const killed = child(path);
  assert.equal(killed.status, 37, killed.stderr);
  for (let i=0; i<2; i++) {
    const records: unknown[] = [];
    const restored = await openJournal(path, domain, v => records.push(v));
    restored.close();
    assert.deepEqual(records, [{id:1},{value:"已同步"}]);
  }
});

test("corrupt frames and incomplete tails preserve evidence and block further writes", async t => {
  const path = workspace(t);
  const log = await openJournal(path, domain, () => {});
  log.append({id: 1});
  log.append({id: 2});
  log.close();
  const bytes = readFileSync(log.path);
  appendFileSync(log.path, '{"v":1');
  await assert.rejects(openJournal(path, domain, () => {}), /第 3 条/);
  assert.equal(readFileSync(log.path).length, bytes.length + 6);
  bytes[10] ^= 1;
  writeFileSync(log.path, bytes);
  await assert.rejects(openJournal(path, domain, () => {}), /第 1 条/);
  assert.deepEqual(readFileSync(log.path), bytes);
});

test("model call reservations survive replay and a late receipt settles exactly once", async t => {
  const path = workspace(t);
  const rates = { input: 1, output: 0 };
  const reserve = (callId: string, micros: number) => ({
    callId, accountId: "root", kind: "assistant-governance" as const,
    governanceAvailableMicros: 100, inputTokens: micros, maxOutputTokens: 0, rates, now: 1,
  });
  let ledger = ModelCallLedger.open(path);
  try {
    assert.equal(ledger.reserve(reserve("restart-1", 70)).ok, true);
  } finally {
    /* 模拟进程退出：不结算，直接重开 */
  }
  for (let i = 0; i < 2; i += 1) {
    ledger = ModelCallLedger.open(path);
    assert.equal(ledger.record("restart-1")?.state, "reserved", "重启不得自动释放预留");
    assert.equal(ledger.availableMicros("root", 100), 30);
  }
  // 迟到回执：按持久化调用标识结算一次；重复回执不改变余额。
  assert.equal(ledger.settle("restart-1", 40).changed, true);
  assert.equal(ledger.settle("restart-1", 40).changed, false);
  ledger = ModelCallLedger.open(path);
  assert.equal(ledger.availableMicros("root", 100), 60);
  assert.equal(ledger.record("restart-1")?.settledMicros, 40);
  // 预算耗尽后重启：再次申请必须失败，绝不先调用再对账。
  assert.equal(ledger.reserve({ ...reserve("restart-2", 60), governanceAvailableMicros: 60 }).ok, false);
});
