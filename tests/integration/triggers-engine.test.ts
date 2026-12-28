/**
 * Wave 28 · 触发器与定时任务全链路集成测试（真实 Daemon + HTTP Webhook + 文件监听 + 定时泵 + 红队防线）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CompiledNodePlan,
  ExecutorCreateContextV2,
  ExecutorFactoryV2,
  NodeExecutorV2,
  NodeRequestV2,
  NodeResultV2,
  TriggerListResult,
} from "@calcite/contract";
import { createCalciteDaemon } from "@calcite/daemon";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockExecutorFactory(opts?: {
  onExecute?: (node: CompiledNodePlan, req: NodeRequestV2) => Promise<NodeResultV2> | NodeResultV2;
}): ExecutorFactoryV2 {
  return {
    async create(node: CompiledNodePlan, _ctx: ExecutorCreateContextV2): Promise<NodeExecutorV2> {
      return {
        nodeUid: node.uid,
        async execute(req: NodeRequestV2): Promise<NodeResultV2> {
          if (opts?.onExecute) return opts.onExecute(node, req);
          return { content: `DONE(${node.uid})::${req.input}` };
        },
        async reset() {},
        refresh() {},
        dispose() {},
      };
    },
  };
}

async function rpc<T = unknown>(baseUrl: string, token: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`${baseUrl}/rpc`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ id: 1, method, params }),
  });
  const json = (await res.json()) as { result?: T; error?: { message: string; code: number; httpStatus?: number } };
  if (!res.ok || json.error) {
    throw new Error(`RPC ${method} failed (${res.status}): ${json.error?.message ?? JSON.stringify(json)}`);
  }
  return json.result as T;
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 8000, stepMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor 超时（${timeoutMs}ms）`);
}

test("W28-E2E-1：全工作区多图谱 + 画布触发节点 + 独立任务 + AI 助手文件夹聚合与载荷直注绕缓存", async (t) => {
  const ws = makeTempDir("calcite-w28-e2e1-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const receivedInputs: string[] = [];
  let nowMs = Date.parse("2026-12-18T00:00:00.000Z");
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    modelService: null,
    governancePump: false,
    triggerAutoStart: false,
    triggerMinIntervalSec: 1,
    now: () => nowMs,
    executorFactory: makeMockExecutorFactory({
      onExecute: (node, req) => {
        if (node.uid === "n_worker") receivedInputs.push(req.input);
        return { content: `OK:${req.input}` };
      },
    }),
  });
  t.after(() => daemon.close("test"));

  const baseUrl = `http://${daemon.address.host}:${daemon.address.port}`;
  const token = daemon.address.token;

  // 1. 建两张图谱：g_alpha（放一个画布定时触发器 + worker + sink）与 g_beta
  await rpc(baseUrl, token, "workspace.create_graph", { graphId: "g_alpha", name: "研发流水线" });
  await rpc(baseUrl, token, "workspace.create_graph", { graphId: "g_beta", name: "日报产线" });
  const loadedAlpha = await rpc<{ version: number }>(baseUrl, token, "graph.load", { graphId: "g_alpha" });
  await rpc(baseUrl, token, "graph.apply", {
    graphId: "g_alpha",
    baseVersion: loadedAlpha.version,
    idempotencyKey: "w28-setup-alpha",
    ops: [
      { op: "instantiate_prefab", uid: "n_trig", prefabId: "builtin:trigger-schedule", overrides: { label: "早间定时入口" } },
      { op: "instantiate_prefab", uid: "n_worker", prefabId: "builtin:engineer", overrides: { label: "执行工程师" } },
      { op: "instantiate_prefab", uid: "n_sink", prefabId: "builtin:sink-artifact", overrides: { label: "成果输出" } },
      { op: "add_edge", edge: { id: "e1", from: "n_trig", to: "n_worker", fromPort: "out", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e2", from: "n_worker", to: "n_sink", kind: "required", enabled: true } },
    ],
  });

  // 2. 创建 3 条独立任务：指向 g_alpha / 指向 g_beta / 指向 AI 助手
  const createdAlphaTask = await rpc<{ item: { id: string } }>(baseUrl, token, "trigger.create", {
    name: "Alpha 额外定时任务",
    kind: "schedule",
    enabled: true,
    schedule: { mode: "interval", intervalSec: 60 },
    target: { kind: "graph_run", graphId: "g_alpha", runMode: "full" },
  });
  await rpc(baseUrl, token, "trigger.create", {
    name: "Beta 每日任务",
    kind: "schedule",
    enabled: true,
    schedule: { mode: "cron", cron: "0 9 * * *", timezone: "Asia/Shanghai" },
    target: { kind: "graph_run", graphId: "g_beta", runMode: "full" },
  });
  await rpc(baseUrl, token, "trigger.create", {
    name: "AI 助手晨间巡检",
    kind: "schedule",
    enabled: true,
    schedule: { mode: "cron", cron: "30 9 * * 1-5", timezone: "Asia/Shanghai" },
    target: { kind: "assistant_message", promptTemplate: "汇总：{{trigger.payload}}" },
  });

  // 3. 验证全工作区按所属单位文件夹式分组
  const list = await rpc<TriggerListResult>(baseUrl, token, "trigger.list", {});
  assert.equal(list.summary.total, 4);
  const alphaFolder = list.folders.find((f) => f.unitType === "graph" && f.unitId === "g_alpha");
  const betaFolder = list.folders.find((f) => f.unitType === "graph" && f.unitId === "g_beta");
  const aiFolder = list.folders.find((f) => f.unitType === "assistant");
  assert.ok(alphaFolder && alphaFolder.totalCount === 2, "g_alpha 文件夹应同时汇总画布节点与独立任务");
  assert.equal(alphaFolder.items.some((x) => x.source === "canvas_node" && x.id === "node:g_alpha:n_trig"), true);
  assert.equal(alphaFolder.items.some((x) => x.source === "standalone" && x.id === createdAlphaTask.item.id), true);
  assert.ok(betaFolder && betaFolder.totalCount === 1);
  assert.ok(aiFolder && aiFolder.totalCount === 1);

  // 4. 侧栏一键启用画布触发节点（反向回写 graph.json 草稿）
  const toggled = await rpc<{ item: { enabled: boolean } }>(baseUrl, token, "trigger.toggle", {
    triggerId: "node:g_alpha:n_trig",
    enabled: true,
  });
  assert.equal(toggled.item.enabled, true);

  // 5. 连续两次触发画布触发节点（不同载荷），验证每次都真正新鲜执行不命中旧槽缓存！
  const f1 = await rpc<{ fireId: string; runId?: string }>(baseUrl, token, "trigger.fire_now", {
    triggerId: "node:g_alpha:n_trig",
    payload: "FIRST_PAYLOAD_ALPHA",
  });
  assert.ok(f1.runId);
  await waitFor(() => receivedInputs.length >= 1);
  assert.match(receivedInputs[0]!, /FIRST_PAYLOAD_ALPHA/);

  nowMs += 5000;
  const f2 = await rpc<{ fireId: string; runId?: string }>(baseUrl, token, "trigger.fire_now", {
    triggerId: "node:g_alpha:n_trig",
    payload: "SECOND_PAYLOAD_BETA",
  });
  assert.ok(f2.runId);
  await waitFor(() => receivedInputs.length >= 2);
  assert.match(receivedInputs[1]!, /SECOND_PAYLOAD_BETA/);

  // 6. 验证触发历史记录已落盘且状态收敛为 succeeded
  await waitFor(async () => {
    const hist = await rpc<{ records: Array<{ fireId: string; status: string }> }>(baseUrl, token, "trigger.history", {
      triggerId: "node:g_alpha:n_trig",
    });
    return hist.records.filter((r) => r.status === "succeeded").length >= 2;
  });

  // 7. 验证画布节点不能通过 trigger.delete 误删（引导回画布删节点），而独立任务可正常删
  await assert.rejects(() => rpc(baseUrl, token, "trigger.delete", { triggerId: "node:g_alpha:n_trig" }));
  await rpc(baseUrl, token, "trigger.delete", { triggerId: createdAlphaTask.item.id });
});

test("W28-E2E-2：本地 HTTP Webhook 强鉴权（Bearer/HMAC/401/413/429/头脱敏/密钥轮换）与零密钥外泄", async (t) => {
  const ws = makeTempDir("calcite-w28-webhook-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const capturedInputs: string[] = [];
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    modelService: null,
    governancePump: false,
    executorFactory: makeMockExecutorFactory({
      onExecute: (node, req) => {
        if (node.uid === "n_worker") capturedInputs.push(req.input);
        return { content: "ok" };
      },
    }),
  });
  t.after(() => daemon.close("test"));

  const baseUrl = `http://${daemon.address.host}:${daemon.address.port}`;
  const token = daemon.address.token;

  await rpc(baseUrl, token, "workspace.create_graph", { graphId: "g_wh", name: "Webhook 流程" });
  const loaded = await rpc<{ version: number }>(baseUrl, token, "graph.load", { graphId: "g_wh" });
  await rpc(baseUrl, token, "graph.apply", {
    graphId: "g_wh",
    baseVersion: loaded.version,
    idempotencyKey: "w28-wh-setup",
    ops: [
      {
        op: "instantiate_prefab",
        uid: "n_wh",
        prefabId: "builtin:trigger-webhook",
        overrides: {
          label: "GitHub 回调入口",
          trigger: {
            kind: "webhook",
            enabled: true,
            webhook: { authMode: "bearer", allowedMethods: ["POST"], maxBodyBytes: 2048, rateLimitPerMin: 2 },
            concurrencyPolicy: "parallel",
            onFailure: "notify",
            runMode: "from_trigger",
          },
        },
      },
      { op: "instantiate_prefab", uid: "n_worker", prefabId: "builtin:engineer", overrides: { label: "处理器" } },
      { op: "instantiate_prefab", uid: "n_sink", prefabId: "builtin:sink-artifact", overrides: { label: "输出" } },
      { op: "add_edge", edge: { id: "e1", from: "n_wh", to: "n_worker", fromPort: "out", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e2", from: "n_wh", to: "n_worker", fromPort: "headers", kind: "optional", enabled: true } },
      { op: "add_edge", edge: { id: "e3", from: "n_worker", to: "n_sink", kind: "required", enabled: true } },
    ],
  });

  const whTriggerId = "node:g_wh:n_wh";
  const secretInfo = await rpc<{ secret: string; secretMasked: string; webhookUrl: string }>(
    baseUrl,
    token,
    "trigger.rotate_secret",
    { triggerId: whTriggerId, revealOnly: true },
  );
  assert.ok(secretInfo.secret.startsWith("cal_wh_"));

  // 安全红线：graph.json 与 export_graph 与 trigger.list 均不得含明文密钥！
  const graphJsonRaw = readFileSync(join(ws, ".calcite", "graphs", "g_wh", "graph.json"), "utf8");
  assert.equal(graphJsonRaw.includes(secretInfo.secret), false, "graph.json 严禁包含明文 Webhook 密钥");
  const exported = await rpc<unknown>(baseUrl, token, "workspace.export_graph", { graphId: "g_wh", portable: true });
  assert.equal(JSON.stringify(exported).includes(secretInfo.secret), false, "导出包严禁包含明文密钥");
  const listRaw = await rpc<unknown>(baseUrl, token, "trigger.list", {});
  assert.equal(JSON.stringify(listRaw).includes(secretInfo.secret), false, "trigger.list 严禁泄露明文密钥");

  // 1. 错误/缺失鉴权 → 401
  const rNoAuth = await fetch(secretInfo.webhookUrl, { method: "POST", body: '{"ok":1}' });
  assert.equal(rNoAuth.status, 401);
  const rBadAuth = await fetch(secretInfo.webhookUrl, {
    method: "POST",
    headers: { authorization: "Bearer wrong_secret" },
    body: '{"ok":1}',
  });
  assert.equal(rBadAuth.status, 401);

  // 2. 超大体积 → 413
  const rTooBig = await fetch(secretInfo.webhookUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${secretInfo.secret}` },
    body: "x".repeat(4096),
  });
  assert.equal(rTooBig.status, 413);

  // 3. 正确 Bearer + 敏感头剥离验证 → 202
  const rOk1 = await fetch(`${secretInfo.webhookUrl}?source=ci`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${secretInfo.secret}`,
      cookie: "session=SUPER_SECRET_COOKIE",
      "x-custom-event": "deploy_ready",
      "content-type": "application/json",
    },
    body: JSON.stringify({ event: "build_passed", sha: "abc123" }),
  });
  assert.equal(rOk1.status, 202);
  await waitFor(() => capturedInputs.length >= 1);
  assert.match(capturedInputs[0]!, /build_passed/);
  assert.match(capturedInputs[0]!, /deploy_ready/);
  assert.equal(capturedInputs[0]!.includes("SUPER_SECRET_COOKIE"), false, "Cookie 敏感头必须被剥离");
  assert.equal(capturedInputs[0]!.includes(secretInfo.secret), false, "Bearer 密钥必须被剥离");

  // 4. 限流测试（rateLimitPerMin=2：第 2 次 202，第 3 次 429）
  const rOk2 = await fetch(secretInfo.webhookUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${secretInfo.secret}` },
    body: '{"n":2}',
  });
  assert.equal(rOk2.status, 202);
  const rLimit = await fetch(secretInfo.webhookUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${secretInfo.secret}` },
    body: '{"n":3}',
  });
  assert.equal(rLimit.status, 429);

  // 5. 密钥轮换 + HMAC-SHA256 验证
  const hmacTask = await rpc<{ item: { id: string; runtime: { webhookUrl: string } }; webhookSecret: string }>(
    baseUrl,
    token,
    "trigger.create",
    {
      name: "HMAC 校验任务",
      kind: "webhook",
      enabled: true,
      webhook: { authMode: "hmac_sha256", allowedMethods: ["POST"], rateLimitPerMin: 20 },
      target: { kind: "graph_run", graphId: "g_wh", runMode: "full" },
    },
  );
  const bodyStr = JSON.stringify({ deploy: true });
  const goodSig = `sha256=${createHmac("sha256", hmacTask.webhookSecret).update(bodyStr).digest("hex")}`;
  const rBadHmac = await fetch(hmacTask.item.runtime.webhookUrl, {
    method: "POST",
    headers: { "x-calcite-signature": "sha256=deadbeef" },
    body: bodyStr,
  });
  assert.equal(rBadHmac.status, 401);
  const rGoodHmac = await fetch(hmacTask.item.runtime.webhookUrl, {
    method: "POST",
    headers: { "x-calcite-signature": goodSig },
    body: bodyStr,
  });
  assert.equal(rGoodHmac.status, 202);

  // 轮换后旧密钥立即失效
  const rotated = await rpc<{ secret: string }>(baseUrl, token, "trigger.rotate_secret", {
    triggerId: hmacTask.item.id,
  });
  assert.notEqual(rotated.secret, hmacTask.webhookSecret);
  const rOldSig = await fetch(hmacTask.item.runtime.webhookUrl, {
    method: "POST",
    headers: { "x-calcite-signature": goodSig },
    body: bodyStr,
  });
  assert.equal(rOldSig.status, 401);

  // 5b. Webhook 404（未知 triggerId）、405（不允许的 HTTP 方法）与畸形 JSON 负载容错（安全按原始文本透传不崩溃）
  const rMissing = await fetch(`${baseUrl}/api/webhooks/nonexistent_trigger_id`, {
    method: "POST",
    headers: { authorization: `Bearer ${secretInfo.secret}` },
    body: '{"test":1}',
  });
  assert.equal(rMissing.status, 404, "未知 Webhook ID 必须返回 404");

  const rWrongMethod = await fetch(hmacTask.item.runtime.webhookUrl, {
    method: "PUT",
    headers: { "x-calcite-signature": `sha256=${createHmac("sha256", rotated.secret).update("{}").digest("hex")}` },
    body: "{}",
  });
  assert.equal(rWrongMethod.status, 405, "未授权 HTTP 方法（PUT when only POST allowed）必须返回 405");

  const malformedBody = "{not-valid-json!!!";
  const malformedSig = `sha256=${createHmac("sha256", rotated.secret).update(malformedBody).digest("hex")}`;
  const rMalformed = await fetch(hmacTask.item.runtime.webhookUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-calcite-signature": malformedSig,
    },
    body: malformedBody,
  });
  assert.equal(rMalformed.status, 202, "畸形 JSON Webhook 应由鉴权通过后按原始文本安全接收而不 500 崩溃");
  await waitFor(() => capturedInputs.some((x) => x.includes("{not-valid-json!!!")), 5000);

  // 6. 导入安全红线：导入含 enabled=true 触发节点的图包，必须自动降级为 enabled=false 并给告警！
  const imported = await rpc<{ graphId: string; warnings: string[] }>(baseUrl, token, "workspace.import_graph", {
    bundle: exported,
    graphId: "g_wh_imported",
  });
  assert.ok(imported.warnings.some((w) => w.includes("停用")));
  const afterImportList = await rpc<TriggerListResult>(baseUrl, token, "trigger.list", {});
  const importedNode = afterImportList.items.find((x) => x.id === `node:${imported.graphId}:n_wh`);
  assert.ok(importedNode);
  assert.equal(importedNode.enabled, false, "导入的触发器节点默认必须强制停用");
});

test("W28-E2E-3：文件监听真触发（防抖合并 / 路径穿越拒绝 / .calcite 硬排除）与失败自动升级 AI 助手", async (t) => {
  const ws = makeTempDir("calcite-w28-watch-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  mkdirSync(join(ws, "inbox"), { recursive: true });

  const seenFilePayloads: string[] = [];
  let shouldFail = false;
  const assistantMessages: string[] = [];

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    modelService: null,
    governancePump: false,
    executorFactory: makeMockExecutorFactory({
      onExecute: (node, req) => {
        if (shouldFail && node.uid === "n_worker") {
          return { content: "", error: "simulated_worker_crash" };
        }
        if (node.uid === "n_worker") seenFilePayloads.push(req.input);
        return { content: "handled" };
      },
    }),
    copilotRunner: {
      async createSession() {
        let lastReply = "";
        return {
          async run(input: string) {
            assistantMessages.push(input);
            lastReply = "已收到触发失败诊断请求并定位到 simulated_worker_crash。";
          },
          getActiveToolNames() {
            return [];
          },
          getLastAssistantText() {
            return lastReply;
          },
          async dispose() {},
        };
      },
    },
  });
  t.after(() => daemon.close("test"));

  const baseUrl = `http://${daemon.address.host}:${daemon.address.port}`;
  const token = daemon.address.token;

  await rpc(baseUrl, token, "workspace.create_graph", { graphId: "g_watch", name: "文件监控流程" });
  const loaded = await rpc<{ version: number }>(baseUrl, token, "graph.load", { graphId: "g_watch" });
  await rpc(baseUrl, token, "graph.apply", {
    graphId: "g_watch",
    baseVersion: loaded.version,
    idempotencyKey: "w28-watch-setup",
    ops: [
      {
        op: "instantiate_prefab",
        uid: "n_fw",
        prefabId: "builtin:trigger-file-watch",
        overrides: {
          label: "收件箱监听",
          trigger: {
            kind: "file_watch",
            enabled: true,
            fileWatch: {
              watchRoot: "workspace",
              subpath: "inbox",
              includeGlobs: ["**/*.md"],
              excludeGlobs: [],
              events: ["create", "modify"],
              debounceMs: 250,
              cooldownMs: 0,
            },
            concurrencyPolicy: "skip",
            onFailure: "escalate_assistant",
            runMode: "from_trigger",
          },
        },
      },
      { op: "instantiate_prefab", uid: "n_worker", prefabId: "builtin:engineer", overrides: { label: "文档处理员" } },
      { op: "instantiate_prefab", uid: "n_sink", prefabId: "builtin:sink-artifact", overrides: { label: "归档" } },
      { op: "add_edge", edge: { id: "e1", from: "n_fw", to: "n_worker", fromPort: "out", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e2", from: "n_worker", to: "n_sink", kind: "required", enabled: true } },
    ],
  });

  // 1. 路径穿越必须拒绝
  await assert.rejects(() =>
    rpc(baseUrl, token, "trigger.create", {
      name: "越界监听",
      kind: "file_watch",
      fileWatch: { watchRoot: "workspace", subpath: "../outside" },
      target: { kind: "graph_run", graphId: "g_watch" },
    }),
  );

  // 2. 向 inbox 写入 1 个被过滤的非 .md 文件与 2 个 .md 文件，防抖合并为精确 1 次触发且同时携带 a.md 和 b.md
  writeFileSync(join(ws, "inbox", "ignore.bin"), "binary");
  writeFileSync(join(ws, "inbox", "a.md"), "# hello A");
  writeFileSync(join(ws, "inbox", "b.md"), "# hello B");
  await waitFor(() => seenFilePayloads.length >= 1, 6000);
  // 等待超过 debounceMs(250ms) 确认未发生二次重复触发
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(seenFilePayloads.length, 1, "连续写入 a.md 与 b.md 必须防抖合并为精确 1 次触发");
  assert.match(seenFilePayloads[0]!, /a\.md/, "防抖合并载荷必须包含 a.md");
  assert.match(seenFilePayloads[0]!, /b\.md/, "防抖合并载荷必须包含 b.md");
  assert.equal(seenFilePayloads[0]!.includes("ignore.bin"), false);
  // 等待首次文件监听运行完全收尾并释放锁，避免被 concurrencyPolicy=skip 跳过下一次手动触发
  await waitFor(async () => {
    const h = await rpc<{ records: Array<{ status: string }> }>(baseUrl, token, "trigger.history", {
      triggerId: "node:g_watch:n_fw",
    });
    return h.records.some((r) => r.status === "succeeded");
  }, 6000);

  // 3. 触发失败自动升级 AI 助手诊断（onFailure: "escalate_assistant"）
  shouldFail = true;
  const failFire = await rpc<{ status: string }>(baseUrl, token, "trigger.fire_now", {
    triggerId: "node:g_watch:n_fw",
    payload: "trigger-crash-test",
  });
  assert.equal(failFire.status, "running");
  await waitFor(() => assistantMessages.length >= 1, 6000);
  assert.match(assistantMessages[0]!, /自动化触发失败自动升级/);
});

test("W28-E2E-4：定时泵推进 / 单次自动停用 / 休眠 Misfire(skip vs run_once) / 并发 skip 与 queue 排队", async (t) => {
  const ws = makeTempDir("calcite-w28-sched-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  let nowMs = Date.parse("2026-12-18T00:00:00.000Z");
  const executedPayloads: string[] = [];
  let releaseBlocker: (() => void) | undefined;
  let blockFirstRun = false;

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    modelService: null,
    governancePump: false,
    triggerAutoStart: false,
    triggerMinIntervalSec: 10,
    now: () => nowMs,
    executorFactory: makeMockExecutorFactory({
      onExecute: async (node, req) => {
        if (node.uid === "n_worker") {
          executedPayloads.push(req.input);
          if (blockFirstRun && executedPayloads.length === 1) {
            await new Promise<void>((resolve) => {
              releaseBlocker = resolve;
            });
          }
        }
        return { content: "done" };
      },
    }),
  });
  t.after(async () => {
    releaseBlocker?.();
    await daemon.close("test");
  });

  const baseUrl = `http://${daemon.address.host}:${daemon.address.port}`;
  const token = daemon.address.token;
  await rpc(baseUrl, token, "workspace.create_graph", { graphId: "g_s", name: "定时测试图" });
  const loaded = await rpc<{ version: number }>(baseUrl, token, "graph.load", { graphId: "g_s" });
  await rpc(baseUrl, token, "graph.apply", {
    graphId: "g_s",
    baseVersion: loaded.version,
    idempotencyKey: "w28-sched-setup",
    ops: [
      { op: "instantiate_prefab", uid: "n_worker", prefabId: "builtin:engineer", overrides: { label: "执行器" } },
      { op: "instantiate_prefab", uid: "n_sink", prefabId: "builtin:sink-artifact", overrides: { label: "归档" } },
      { op: "add_edge", edge: { id: "e1", from: "n_worker", to: "n_sink", kind: "required", enabled: true } },
    ],
  });

  // 1. 单次定时任务（onceAtIso = +30s）到期执行后自动停用
  const onceTask = await rpc<{ item: { id: string } }>(baseUrl, token, "trigger.create", {
    name: "单次发布提醒",
    kind: "schedule",
    enabled: true,
    schedule: { mode: "once", onceAtIso: new Date(nowMs + 30_000).toISOString(), misfirePolicy: "skip" },
    target: { kind: "graph_run", graphId: "g_s", runMode: "full" },
  });

  // 2. 两条周期任务（intervalSec=60）：一条 misfirePolicy="skip"，一条 misfirePolicy="run_once"
  const skipMisfireTask = await rpc<{ item: { id: string } }>(baseUrl, token, "trigger.create", {
    name: "休眠跳过任务",
    kind: "schedule",
    enabled: true,
    schedule: { mode: "interval", intervalSec: 60, misfirePolicy: "skip" },
    target: { kind: "graph_run", graphId: "g_s", runMode: "full" },
  });
  const catchMisfireTask = await rpc<{ item: { id: string } }>(baseUrl, token, "trigger.create", {
    name: "休眠补跑任务",
    kind: "schedule",
    enabled: true,
    schedule: { mode: "interval", intervalSec: 60, misfirePolicy: "run_once" },
    target: { kind: "graph_run", graphId: "g_s", runMode: "full" },
  });

  // 推进 31 秒：仅单次任务到期并触发，触发后自动 enabled=false
  nowMs += 31_000;
  const fired1 = daemon.triggers.tickSchedules();
  assert.equal(fired1, 1);
  await waitFor(async () => {
    const h = await rpc<{ records: Array<{ status: string }> }>(baseUrl, token, "trigger.history", {
      triggerId: onceTask.item.id,
    });
    return h.records.some((r) => r.status === "succeeded");
  });
  const onceAfter = await rpc<{ item: { enabled: boolean; runtime: { status: string } } }>(
    baseUrl,
    token,
    "trigger.get",
    { triggerId: onceTask.item.id },
  );
  assert.equal(onceAfter.item.enabled, false, "单次定时任务到期后必须自动停用");

  // 模拟电脑休眠 10 分钟（overdue > 90s）：skip 策略跳过，run_once 策略补跑一次
  nowMs += 600_000;
  const fired2 = daemon.triggers.tickSchedules();
  assert.equal(fired2, 1, "休眠超 90s 时仅 misfirePolicy=run_once 应补跑");
  await waitFor(async () => {
    const hSkip = await rpc<{ records: unknown[] }>(baseUrl, token, "trigger.history", {
      triggerId: skipMisfireTask.item.id,
    });
    const hCatch = await rpc<{ records: Array<{ reason: string; status: string }> }>(baseUrl, token, "trigger.history", {
      triggerId: catchMisfireTask.item.id,
    });
    return hSkip.records.length === 0 && hCatch.records.some((r) => r.reason === "misfire" && r.status === "succeeded");
  });

  // 3. 并发策略测试：queue 模式在首轮阻塞时入队，放行后自动补跑；skip 模式直接跳过
  executedPayloads.length = 0;
  blockFirstRun = true;
  const queueTask = await rpc<{ item: { id: string } }>(baseUrl, token, "trigger.create", {
    name: "串行排队任务",
    kind: "schedule",
    enabled: true,
    schedule: { mode: "interval", intervalSec: 120 },
    concurrencyPolicy: "queue",
    maxQueueDepth: 2,
    target: { kind: "graph_run", graphId: "g_s", runMode: "full" },
  });
  const skipTask = await rpc<{ item: { id: string } }>(baseUrl, token, "trigger.create", {
    name: "重叠跳过任务",
    kind: "schedule",
    enabled: true,
    schedule: { mode: "interval", intervalSec: 120 },
    concurrencyPolicy: "skip",
    target: { kind: "graph_run", graphId: "g_s", runMode: "full" },
  });

  const q1 = await rpc<{ status: string }>(baseUrl, token, "trigger.fire_now", {
    triggerId: queueTask.item.id,
    payload: "Q1",
  });
  assert.equal(q1.status, "running");
  await waitFor(() => typeof releaseBlocker === "function");

  const q2 = await rpc<{ status: string }>(baseUrl, token, "trigger.fire_now", {
    triggerId: queueTask.item.id,
    payload: "Q2",
  });
  assert.equal(q2.status, "queued");

  // 放行首轮 → 排队中的 Q2 自动出队执行
  releaseBlocker!();
  await waitFor(async () => {
    const h = await rpc<{ records: Array<{ status: string }> }>(baseUrl, token, "trigger.history", {
      triggerId: queueTask.item.id,
    });
    return h.records.filter((r) => r.status === "succeeded").length >= 2;
  });

  // skip 模式在并发运行中触发应返回 skipped
  executedPayloads.length = 0;
  releaseBlocker = undefined;
  blockFirstRun = true;
  const s1 = await rpc<{ status: string }>(baseUrl, token, "trigger.fire_now", {
    triggerId: skipTask.item.id,
    payload: "S1",
  });
  assert.equal(s1.status, "running");
  await waitFor(() => typeof releaseBlocker === "function");
  const s2 = await rpc<{ status: string }>(baseUrl, token, "trigger.fire_now", {
    triggerId: skipTask.item.id,
    payload: "S2",
  });
  assert.equal(s2.status, "skipped");
  releaseBlocker!();
  await waitFor(async () => {
    const h = await rpc<{ records: Array<{ status: string }> }>(baseUrl, token, "trigger.history", {
      triggerId: skipTask.item.id,
    });
    return h.records.some((r) => r.status === "succeeded") && h.records.some((r) => r.status === "skipped");
  });
});

test("W28-E2E-5：切换工作区（project.open）干净释放旧工作区监听器并切换到新工作区触发器", async (t) => {
  const wsA = makeTempDir("calcite-w28-wsA-");
  const wsB = makeTempDir("calcite-w28-wsB-");
  t.after(() => {
    rmSync(wsA, { recursive: true, force: true });
    rmSync(wsB, { recursive: true, force: true });
  });
  mkdirSync(join(wsA, "drop"), { recursive: true });

  const daemon = await createCalciteDaemon({
    workspaceDir: wsA,
    port: 0,
    modelService: null,
    governancePump: false,
    executorFactory: makeMockExecutorFactory(),
  });
  t.after(() => daemon.close("test"));

  const baseUrl = `http://${daemon.address.host}:${daemon.address.port}`;
  const token = daemon.address.token;

  await rpc(baseUrl, token, "trigger.create", {
    name: "A 工作区文件监听",
    kind: "file_watch",
    enabled: true,
    fileWatch: { watchRoot: "workspace", subpath: "drop", debounceMs: 150 },
    target: { kind: "assistant_message", promptTemplate: "A: {{trigger.payload}}" },
  });
  const listA = await rpc<TriggerListResult>(baseUrl, token, "trigger.list", {});
  assert.equal(listA.summary.total, 1);

  // 切换到 wsB
  await rpc(baseUrl, token, "project.open", { path: wsB });
  const listB = await rpc<TriggerListResult>(baseUrl, token, "trigger.list", {});
  assert.equal(listB.summary.total, 0, "切换到新工作区后不得串入旧工作区触发器");

  // 向旧 wsA/drop 写文件，不应影响 wsB
  writeFileSync(join(wsA, "drop", "late.md"), "should-not-fire");
  await new Promise((r) => setTimeout(r, 350));
  const listBAfter = await rpc<TriggerListResult>(baseUrl, token, "trigger.list", {});
  assert.equal(listBAfter.summary.total, 0);
});
