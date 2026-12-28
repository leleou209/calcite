/** W20-6：RPC 黑板写白名单（未声明 422 / 声明 200 / CAS 409 / 图不存在 404）。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCalciteDaemon } from "@calcite/daemon";

const TOKEN = "wave20-w20-6";

async function rpc(base: string, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { Connection: "close", "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

test("W20-6 RPC blackboard.write：未声明 422 / 声明 200 / CAS 409 / 图不存在 404", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-w20-6-it-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-w20-6-agent-"));
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  t.after(() => daemon.close("test"));

  const created = await rpc(base, "workspace.create_graph", { graphId: "g", name: "黑板图" });
  assert.equal(created.status, 200, JSON.stringify(created.body));

  // 未声明键 → 422
  const undeclared = await rpc(base, "blackboard.write", { graphId: "g", key: "gate_ledger", value: "x" });
  assert.equal(undeclared.status, 422, JSON.stringify(undeclared.body));
  assert.equal(undeclared.body.error.data.domainCode, "BLACKBOARD_KEY_NOT_DECLARED");

  // 声明槽位
  const slot = await rpc(base, "graph.apply", {
    graphId: "g",
    baseVersion: 1,
    idempotencyKey: "slot-1",
    ops: [{ op: "upsert_blackboard_slot", slot: { key: "migration_manifest", title: "迁移台账", valueType: "markdown" } }],
  });
  assert.equal(slot.status, 200, JSON.stringify(slot.body));

  // 声明 + 无 CAS → 200
  const ok = await rpc(base, "blackboard.write", { graphId: "g", key: "migration_manifest", value: "# 台账" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const version = ok.body.result?.version ?? ok.body.result?.value?.version;
  assert.ok(typeof version === "number", "应返回版本号");

  // CAS 不匹配 → 409
  const conflict = await rpc(base, "blackboard.write", {
    graphId: "g", key: "migration_manifest", value: "# v2", expectedVersion: (version ?? 1) + 100,
  });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.error.data.domainCode, "VERSION_CONFLICT");

  // CAS 匹配 → 200
  const casOk = await rpc(base, "blackboard.write", {
    graphId: "g", key: "migration_manifest", value: "# v3", expectedVersion: version,
  });
  assert.equal(casOk.status, 200, JSON.stringify(casOk.body));

  // 图不存在 → 404
  const missing = await rpc(base, "blackboard.write", { graphId: "nope", key: "migration_manifest", value: 1 });
  assert.equal(missing.status, 404, JSON.stringify(missing.body));
});

test("W20-6 RPC blackboard.write：并发同键 CAS 只有一个成功（B 回审 #3）", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-w20-6-cas-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-w20-6-cas-agent-"));
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  t.after(() => daemon.close("test"));

  await rpc(base, "workspace.create_graph", { graphId: "g", name: "CAS 图" });
  const slot = await rpc(base, "graph.apply", {
    graphId: "g",
    baseVersion: 1,
    idempotencyKey: "cas-slot",
    ops: [{ op: "upsert_blackboard_slot", slot: { key: "migration_manifest", title: "迁移台账", valueType: "markdown" } }],
  });
  assert.equal(slot.status, 200, JSON.stringify(slot.body));

  const [a, b] = await Promise.all([
    rpc(base, "blackboard.write", { graphId: "g", key: "migration_manifest", value: "# A", expectedVersion: 0 }),
    rpc(base, "blackboard.write", { graphId: "g", key: "migration_manifest", value: "# B", expectedVersion: 0 }),
  ]);
  const statuses = [a.status, b.status].sort((x, y) => x - y);
  assert.deepEqual(statuses, [200, 409], `并发 CAS 必须恰好一成功一冲突：${JSON.stringify([a.body, b.body])}`);

  // 同值重写不 bump 版本（archive.writeBlackboard 的 P1-10 语义）。
  const written = a.status === 200 ? "# A" : "# B";
  const current = await rpc(base, "blackboard.read", { graphId: "g" });
  const version = current.body.result.migration_manifest.version;
  const same = await rpc(base, "blackboard.write", {
    graphId: "g",
    key: "migration_manifest",
    value: written,
    expectedVersion: version,
  });
  assert.equal(same.status, 200, JSON.stringify(same.body));
  const after = await rpc(base, "blackboard.read", { graphId: "g" });
  assert.equal(after.body.result.migration_manifest.version, version, "同值重写不得 bump");
});
