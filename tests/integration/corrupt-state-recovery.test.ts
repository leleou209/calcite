/**
 * 持久化存储损坏与截断恢复测试套件（corrupt-state-recovery）：
 * 覆盖 graph.json / layout.json / workspace.json / mounts.json / auth.json /
 * .vault-meta.json / automations.json(state.json/secrets.json) / events.jsonl 部分尾行 /
 * model-calls.json 损坏与落盘失败回滚。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ArchiveCorruptError } from "@calcite/contract";
import { GraphPackageStore } from "@calcite/graph";
import { GlobalVaultStore } from "@calcite/node-agent";
import { CalciteFileCredentialStore } from "../../packages/node-agent/src/models-and-network/credential-store.ts";
import { EventLog, WorkspaceCatalog } from "@calcite/store";
import { MountError, MountRegistry } from "../../apps/daemon/src/mount-registry.ts";
import { AutomationsStore } from "../../apps/daemon/src/triggers/store.ts";
import { ModelCallLedger } from "../../apps/daemon/src/governance/budget.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("GraphPackageStore: 损坏/截断的 graph.json 与 layout.json 严格抛出 ArchiveCorruptError", () => {
  const ws = makeTempDir("calcite-corrupt-graph-");
  try {
    const store = new GraphPackageStore(ws);
    const graphDir = join(ws, ".calcite", "graphs", "demo");
    mkdirSync(graphDir, { recursive: true });

    // 1. 截断的 graph.json
    writeFileSync(join(graphDir, "graph.json"), '{"schemaVersion":1,"id":"demo","nodes":{', "utf8");
    assert.throws(
      () => store.loadTopology("demo"),
      (err: unknown) => err instanceof ArchiveCorruptError && err.code === "STORAGE_CORRUPT",
    );

    // 2. 截断的 layout.json
    writeFileSync(join(graphDir, "layout.json"), '{"schemaVersion":1,"graphId":"demo","nodes":', "utf8");
    assert.throws(
      () => store.loadLayout("demo"),
      (err: unknown) => err instanceof ArchiveCorruptError && err.code === "STORAGE_CORRUPT",
    );

    // 3. 结构错配（graphId 不匹配）的 layout.json
    writeFileSync(
      join(graphDir, "layout.json"),
      JSON.stringify({ schemaVersion: 1, graphId: "other-graph", nodes: {} }),
      "utf8",
    );
    assert.throws(
      () => store.loadLayout("demo"),
      (err: unknown) => err instanceof ArchiveCorruptError,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("WorkspaceCatalog: 损坏的 workspace.json 严格抛出 ArchiveCorruptError，不静默清空注册表", () => {
  const ws = makeTempDir("calcite-corrupt-workspace-");
  try {
    const dotCalcite = join(ws, ".calcite");
    mkdirSync(dotCalcite, { recursive: true });
    writeFileSync(join(dotCalcite, "workspace.json"), '{"schemaVersion":1,"graphs": {broken', "utf8");

    assert.throws(
      () => new WorkspaceCatalog(ws),
      (err: unknown) => err instanceof ArchiveCorruptError && err.code === "STORAGE_CORRUPT",
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("MountRegistry: 损坏的 mounts.json 或缺失 mounts 数组抛出 MountError(INVALID_ARGUMENT)", () => {
  const ws = makeTempDir("calcite-corrupt-mounts-");
  try {
    const dotCalcite = join(ws, ".calcite");
    mkdirSync(dotCalcite, { recursive: true });
    const registry = new MountRegistry(ws);

    // 截断 JSON
    writeFileSync(join(dotCalcite, "mounts.json"), '{"schemaVersion":1,"mounts":[{', "utf8");
    assert.throws(
      () => registry.list(),
      (err: unknown) => err instanceof MountError && err.code === "INVALID_ARGUMENT",
    );

    // 非法结构（缺少 mounts 数组）
    writeFileSync(join(dotCalcite, "mounts.json"), JSON.stringify({ schemaVersion: 1, mounts: "not-array" }), "utf8");
    assert.throws(
      () => registry.list(),
      (err: unknown) => err instanceof MountError && err.code === "INVALID_ARGUMENT",
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("CalciteFileCredentialStore: 损坏或非对象顶层的 auth.json 抛出 ArchiveCorruptError", async () => {
  const dir = makeTempDir("calcite-corrupt-auth-");
  try {
    const authFile = join(dir, "auth.json");
    const store = new CalciteFileCredentialStore(authFile);

    writeFileSync(authFile, '{"openai": {"type": "api_key", "key": "sk-trunc', "utf8");
    await assert.rejects(
      () => store.list(),
      (err: unknown) => err instanceof ArchiveCorruptError && err.code === "STORAGE_CORRUPT",
    );

    writeFileSync(authFile, '["array-not-object"]', "utf8");
    await assert.rejects(
      () => store.read("openai"),
      (err: unknown) => err instanceof ArchiveCorruptError,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GlobalVaultStore: 损坏的 .vault-meta.json 拒绝静默清空并显式报错", () => {
  const vaultDir = makeTempDir("calcite-corrupt-vault-");
  try {
    const store = new GlobalVaultStore(vaultDir);
    store.write({ path: "notes/hello.md", content: "# Hello\nWorld\n" });

    // 破坏 sidecar 元数据
    writeFileSync(join(vaultDir, ".vault-meta.json"), '{"schemaVersion":1,"files":{corrupt', "utf8");

    assert.throws(
      () => store.listTree(),
      /知识仓库索引异常|\.vault-meta\.json/,
    );
    assert.throws(
      () => store.read("notes/hello.md"),
      /知识仓库索引异常|\.vault-meta\.json/,
    );
  } finally {
    rmSync(vaultDir, { recursive: true, force: true });
  }
});

test("AutomationsStore: 损坏的 automations.json 抛出 ArchiveCorruptError，损坏的 state.json/secrets.json 安全回退", () => {
  const ws = makeTempDir("calcite-corrupt-triggers-");
  try {
    const store = new AutomationsStore(ws);
    mkdirSync(store.dir, { recursive: true });

    // 1. 轻定义文件损坏 → fail-loud ArchiveCorruptError
    writeFileSync(join(store.dir, "automations.json"), '{"schemaVersion":1,"items":[{bad', "utf8");
    assert.throws(
      () => store.loadStandaloneDefs(),
      (err: unknown) => err instanceof ArchiveCorruptError && err.code === "STORAGE_CORRUPT",
    );

    // 2. 运行态缓存与密钥文件损坏 → 安全回退，不阻塞 Daemon 启动
    writeFileSync(join(store.dir, "state.json"), "{truncated-state", "utf8");
    assert.deepEqual(store.loadStates(), {});

    writeFileSync(join(store.dir, "secrets.json"), "{truncated-secrets", "utf8");
    assert.equal(store.getWebhookSecret("trig_1"), undefined);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("EventLog: toleratePartialTail=true 容忍末尾半截行并恢复前面完整事件，但中间行损坏仍严格报错", () => {
  const dir = makeTempDir("calcite-corrupt-events-");
  try {
    const file = join(dir, "events.jsonl");
    const log = new EventLog(file);
    const e1 = log.append({ type: "run_started", timestamp: 1000, data: { runId: "r1" } });
    const e2 = log.append({ type: "node_started", timestamp: 1001, nodeId: "n1", data: { runId: "r1" } });

    // 追加一个模拟崩溃截断的半截尾行
    const intact = `${JSON.stringify(e1)}\n${JSON.stringify(e2)}\n`;
    writeFileSync(file, `${intact}{"seq":3,"type":"node_comp`, "utf8");

    // 容忍尾行截断（SSE 热读模式）
    const recovered = log.readAfter(0, { toleratePartialTail: true });
    assert.equal(recovered.length, 2);
    assert.deepEqual(recovered.map((e) => e.seq), [1, 2]);

    // 严格模式（默认 toleratePartialTail=false）必须报错
    assert.throws(() => log.readAfter(0), /无法解析的行/);

    // 中间行损坏（后续还有完整行）即使开启 toleratePartialTail=true 也绝不静默跳过
    writeFileSync(
      file,
      `${JSON.stringify(e1)}\n{"seq":2,"type":"BROKEN\n${JSON.stringify({ ...e2, seq: 3 })}\n`,
      "utf8",
    );
    assert.throws(() => log.readAfter(0, { toleratePartialTail: true }), /无法解析的行/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ModelCallLedger: 损坏的 model-calls.json 打开报错，且磁盘写失败不污染内存账本（P1-10）", () => {
  const dir = makeTempDir("calcite-corrupt-budget-");
  try {
    // 1. 损坏文件打开报错
    const corruptDir = join(dir, "corrupt");
    const corruptGovDir = join(corruptDir, ".calcite", "governance");
    mkdirSync(corruptGovDir, { recursive: true });
    writeFileSync(join(corruptGovDir, "model-calls.json"), '{"version":1,"calls":{trunc', "utf8");
    assert.throws(() => ModelCallLedger.open(corruptDir));

    // 2. 落盘失败时内存状态不产生漂移（回滚语义）
    const failDir = join(dir, "fail-persist");
    const ledger = ModelCallLedger.open(failDir);
    const okReserve = ledger.reserve({
      callId: "call_ok_1",
      accountId: "ord_1",
      kind: "worker",
      inputTokens: 1000,
      maxOutputTokens: 500,
      rates: { input: 1, output: 2 },
      governanceAvailableMicros: 100_000,
    });
    assert.equal(okReserve.ok, true);
    const beforeCalls = ledger.records().length;
    const beforeAvail = ledger.availableMicros("ord_1", 100_000);

    // 删除 model-calls.json 并在原路径放一个非空目录，强制原子 rename 失败
    const ledgerPath = ledger.filePath;
    rmSync(ledgerPath, { force: true });
    mkdirSync(ledgerPath, { recursive: true });
    writeFileSync(join(ledgerPath, "blocker"), "locked", "utf8");

    assert.throws(() =>
      ledger.reserve({
        callId: "call_fail_2",
        accountId: "ord_1",
        kind: "worker",
        inputTokens: 1000,
        maxOutputTokens: 500,
        rates: { input: 1, output: 2 },
        governanceAvailableMicros: 100_000,
      }),
    );

    // 验证内存账本未被失败写入污染
    assert.equal(ledger.records().length, beforeCalls, "落盘失败不得向内存提交新预留");
    assert.equal(ledger.record("call_fail_2"), undefined);
    assert.equal(ledger.availableMicros("ord_1", 100_000), beforeAvail);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
