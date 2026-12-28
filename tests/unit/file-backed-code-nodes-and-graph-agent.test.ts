/**
 * 文件背书代码节点（JS/TS & Python 工作区模块互调 + 依赖库）与 LangGraph 图 Agent 多轮 WebApp 闭环测试：
 * 1. JS/TS 文件模块节点：真实 node_modules 包导入 + 跨节点 .ts 文件互调 + exportName + statePatch + 多跳 WebApp 连续两轮交互；
 * 2. Python 文件模块节点：兄弟 .py 模块互调 + exportName + statePatch + PEP 578 阻断 .git 越界 + E19 静态路径诊断；
 * 3. LangGraph 图 Agent（零黑盒 Agent 节点：work-browser ↔ agent-llm-step ↔ tool-node）：
 *    - 连续 2 轮用户对话，每轮各用满 maxIterations=2 次工具调用（验证每轮 returnCounts 清零）；
 *    - 验证 blackboard.messages 零重复 user 脏消息；
 *    - 验证 App Bridge SSE 实时推送 tool_call_started / tool_call_finished；
 *    - 验证 ToolNode 完整透传 KnowledgeLibrary 与 Vault 信息库工具。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SlotArchiveStore } from "@calcite/archive";
import type { GraphMessageRecord, GraphTopologyDef } from "@calcite/contract";
import { diagnoseGraphV2 } from "@calcite/graph";
import {
  DefaultExecutorFactoryV2,
  ScriptNodeExecutor,
  ToolNodeExecutor,
  WorkspaceLspManager,
  type PiSessionLike,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import { createCalciteDaemon } from "../../apps/daemon/src/index.ts";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "calcite-graph-app-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

async function waitUntil(check: () => Promise<boolean> | boolean, timeoutMs = 10_000, intervalMs = 60): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

describe("File-backed JS/TS & Python code nodes (sibling imports, libraries, LSP, guardrails)", () => {
  it("runs multi-hop TS workspace module nodes importing sibling nodes & node_modules across multiple WebApp turns, with real TS LSP cross-file definition", async () => {
    await withTempDir(async (dir) => {
      // 1. 构造真实多文件 TS 工程 + node_modules 依赖包
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo-graph-app", type: "module" }), "utf8");
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            allowImportingTsExtensions: true,
            noEmit: true,
            strict: true,
          },
        }),
        "utf8",
      );

      const pkgDir = join(dir, "node_modules", "demo-calc-lib");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "demo-calc-lib", version: "1.0.0", type: "module", exports: "./index.js" }),
        "utf8",
      );
      writeFileSync(
        join(pkgDir, "index.js"),
        `export function computeTotal(qty, price) { return Math.round(qty * price * 100) / 100; }\n`,
        "utf8",
      );
      writeFileSync(
        join(pkgDir, "index.d.ts"),
        `export declare function computeTotal(qty: number, price: number): number;\n`,
        "utf8",
      );

      const nodesDir = join(dir, "nodes");
      mkdirSync(nodesDir, { recursive: true });
      writeFileSync(
        join(nodesDir, "shared.ts"),
        `export interface OrderPayload { token: string; item: string; qty: number; price: number; }\n` +
          `export function formatMoney(amount: number): string { return "CNY " + amount.toFixed(2); }\n`,
        "utf8",
      );
      writeFileSync(
        join(nodesDir, "auth.ts"),
        `import type { OrderPayload } from "./shared.ts";\n` +
          `export function verifyToken(token: string): boolean { return token === "vip-2026"; }\n` +
          `export default async function run(ctx: { input: unknown }) {\n` +
          `  const raw = typeof ctx.input === "string" ? JSON.parse(ctx.input) : ctx.input;\n` +
          `  const payload = (raw && typeof raw === "object" && "data" in raw ? raw.data : raw) as OrderPayload;\n` +
          `  if (!verifyToken(payload.token)) throw new Error("unauthorized_token");\n` +
          `  return { content: JSON.stringify({ ...payload, verified: true }) };\n` +
          `}\n`,
        "utf8",
      );
      writeFileSync(
        join(nodesDir, "orders.ts"),
        `import { computeTotal } from "demo-calc-lib";\n` +
          `import { verifyToken } from "./auth.ts";\n` +
          `import { formatMoney, type OrderPayload } from "./shared.ts";\n` +
          `export async function handleOrder(ctx: { input: unknown; blackboard: Record<string, unknown> }) {\n` +
          `  const order = (typeof ctx.input === "string" ? JSON.parse(ctx.input) : ctx.input) as OrderPayload & { verified?: boolean };\n` +
          `  const ok = Boolean(order.verified) && verifyToken(order.token);\n` +
          `  const total = computeTotal(order.qty, order.price);\n` +
          `  const summary = (ok ? "PAID:" : "DENIED:") + order.item + ":" + formatMoney(total);\n` +
          `  return { content: summary, statePatch: { last_invoice: summary } };\n` +
          `}\n`,
        "utf8",
      );

      const appDir = join(dir, "app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "index.html"), "<!doctype html><html><body>APP</body></html>", "utf8");

      // 2. 验证内置 TypeScript LSP 能解析跨文件 import 并跳转定义到 auth.ts
      const lsp = new WorkspaceLspManager(dir);
      try {
        const diag = await lsp.getDiagnostics("nodes/orders.ts");
        assert.equal(diag.provider, "typescript");
        assert.equal(
          diag.diagnostics.filter((d) => d.severity === "error").length,
          0,
          `orders.ts 应零 TS 错误，实际=${JSON.stringify(diag.diagnostics)}`,
        );
        // 第 2 行 `import { verifyToken } from "./auth.ts";` 中 verifyToken 跳转到 auth.ts
        const def = await lsp.getDefinition("nodes/orders.ts", 2, 12);
        assert.ok(
          def.some((loc) => loc.path.replace(/\\/g, "/").endsWith("nodes/auth.ts")),
          `LSP 应能跨文件跳转到 nodes/auth.ts，实际=${JSON.stringify(def)}`,
        );
      } finally {
        lsp.dispose();
      }

      // 3. 启动真实 Daemon 跑多跳 WebApp 图：ui_host -> auth.ts -> orders.ts（连续两轮交互）
      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        agentDir: join(dir, "agent"),
        port: 0,
        modelService: null,
        governancePump: false,
        triggerAutoStart: false,
        startProxyGateway: false,
        warmUpCapabilities: false,
        testIsolated: true,
      });

      const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const res = await daemon.router.dispatch({ id: 1, method, params });
        if ("error" in res) throw new Error(`RPC ${method} failed: ${res.error.message}`);
        return res.result as T;
      };

      try {
        const graphId = "g-ts-modules-app";
        await rpc("workspace.create_graph", { graphId, name: "TS Modules Graph App" });
        await rpc("graph.apply", {
          graphId,
          baseVersion: 1,
          idempotencyKey: "ts-modules-seed-1",
          ops: [
            {
              op: "upsert_blackboard_slot",
              slot: { key: "last_invoice", title: "最近账单", valueType: "text", initialValue: "" },
            },
            {
              op: "instantiate_prefab",
              uid: "ui_host",
              prefabId: "builtin:work-browser",
              overrides: {
                label: "订单应用",
                workBrowser: {
                  displayMode: "dock_tab",
                  sourceMode: "file_bundle",
                  lifecycleMode: "live_host",
                  entryPath: "app/index.html",
                  enableAppBridge: true,
                  bridgeBlackboardKeys: ["last_invoice"],
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "auth",
              prefabId: "builtin:script-js",
              overrides: {
                label: "鉴权模块",
                script: { runtime: "js", command: "", entryFile: "nodes/auth.ts" },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "orders",
              prefabId: "builtin:script-js",
              overrides: {
                label: "计价模块",
                blackboardWrites: ["last_invoice"],
                script: { runtime: "js", command: "", entryFile: "nodes/orders.ts", exportName: "handleOrder" },
              },
            },
            {
              op: "add_edge",
              edge: { id: "e1", from: "ui_host", fromPort: "events", to: "auth", toPort: "in", kind: "required", enabled: true },
            },
            {
              op: "add_edge",
              edge: { id: "e2", from: "auth", fromPort: "out", to: "orders", toPort: "in", kind: "required", enabled: true },
            },
          ],
        });

        const { runId } = await rpc<{ runId: string }>("run.start", {
          graphId,
          branchId: "main",
          target: { mode: "full" },
        });

        let appOrigin = "";
        let bridgeToken = "";
        const ready = await waitUntil(async () => {
          const v = await rpc<{ nodes: Array<{ nodeUid: string; status: string; serviceMeta?: Record<string, unknown> }> }>("run.view", { runId });
          const ui = v.nodes.find((n) => n.nodeUid === "ui_host");
          if (ui?.status === "sustained" && typeof ui.serviceMeta?.url === "string") {
            appOrigin = new URL(ui.serviceMeta.url).origin;
            bridgeToken = String(ui.serviceMeta.bridgeToken ?? "");
            return true;
          }
          return false;
        });
        assert.equal(ready, true);

        // Turn 1
        const r1 = await fetch(`${appOrigin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": bridgeToken, Origin: appOrigin },
          body: JSON.stringify({
            action: "order",
            input: { token: "vip-2026", item: "Coffee", qty: 3, price: 18.5 },
            mode: "sync",
            timeoutMs: 15_000,
            responseNodeUid: "orders",
          }),
        });
        assert.equal(r1.status, 200);
        const j1 = (await r1.json()) as Record<string, unknown>;
        assert.equal(j1.ok, true);
        assert.equal(j1.output, "PAID:Coffee:CNY 55.50");

        // Turn 2（验证多跳反应链 auth -> orders 在第 2 轮也完整重跑！）
        const r2 = await fetch(`${appOrigin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": bridgeToken, Origin: appOrigin },
          body: JSON.stringify({
            action: "order",
            input: { token: "vip-2026", item: "Cake", qty: 2, price: 24.0 },
            mode: "sync",
            timeoutMs: 15_000,
            responseNodeUid: "orders",
          }),
        });
        assert.equal(r2.status, 200);
        const j2 = (await r2.json()) as Record<string, unknown>;
        assert.equal(j2.ok, true);
        assert.equal(j2.output, "PAID:Cake:CNY 48.00");

        // 黑板 statePatch 同步更新
        const bbRes = await fetch(`${appOrigin}/__calcite_bridge__/blackboard/last_invoice`, {
          headers: { "X-Calcite-Bridge-Token": bridgeToken },
        });
        assert.equal(((await bbRes.json()) as { value: unknown }).value, "PAID:Cake:CNY 48.00");

        await rpc("run.stop", { runId });
      } finally {
        await daemon.close("test_end");
      }
    });
  });

  it("runs file-backed Python modules with sibling imports, exportName, statePatch, PEP 578 guardrails, and E19 diagnostics", async () => {
    await withTempDir(async (dir) => {
      const nodesDir = join(dir, "nodes");
      mkdirSync(nodesDir, { recursive: true });
      mkdirSync(join(dir, ".git"), { recursive: true });
      writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

      writeFileSync(join(nodesDir, "py_math.py"), "def triple(n):\n    return int(n) * 3\n", "utf8");
      writeFileSync(
        join(nodesDir, "scorer.py"),
        [
          "from py_math import triple",
          "def score_entry(inputs):",
          "    val = int(str(inputs.get('text', '0')).strip() or '0')",
          "    out = f'SCORE:{triple(val)}'",
          "    return {'content': out, 'statePatch': {'score': triple(val)}, 'route': 'pass'}",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(nodesDir, "evil.py"),
        "print(open('.git/HEAD').read())\n",
        "utf8",
      );

      // 1. 静态诊断：安全 entryFile 零报错，越界 entryFile 报 E19_script_invalid_entry_file
      const prefabs = new PrefabRegistry({ workspaceDir: dir });
      prefabs.loadAll();
      const badTopology: GraphTopologyDef = {
        schemaVersion: 2,
        id: "g-bad-entry",
        name: "Bad Entry",
        profileTags: [],
        version: 1,
        maxLoopCount: 3,
        blackboard: {},
        nodes: {
          s1: {
            uid: "s1",
            primitive: "script",
            prefabId: "builtin:script-py",
            overrides: { script: { runtime: "python", command: "", entryFile: "../escape.py" } },
            lifecycle: "active",
            execMode: "active",
          },
        },
        edges: {},
      };
      const diags = diagnoseGraphV2(badTopology, prefabs, { mode: "compile" });
      assert.ok(diags.some((d) => d.code === "E19_script_invalid_entry_file" && d.severity === "error"));

      // 2. 执行正常文件模块（含兄弟 import + exportName + statePatch）
      const execOk = new ScriptNodeExecutor(
        {
          uid: "scorer",
          prefabId: "builtin:script-py",
          primitive: "script",
          config: {
            label: "Scorer",
            script: { runtime: "python", command: "", entryFile: "nodes/scorer.py", exportName: "score_entry", timeoutMs: 15_000 },
          },
        } as any,
        { runId: "r-py-1" },
      );
      const resOk = await execOk.execute({
        runId: "r-py-1",
        nodeUid: "scorer",
        entry: 1,
        cwd: dir,
        input: "7",
        portInputs: { in: [{ fromNodeUid: "src", content: "7" }] },
        blackboardSlice: {},
      } as any);
      assert.equal(resOk.error, undefined, `Python 文件模块不应报错：${resOk.error}`);
      assert.equal(resOk.content, "SCORE:21");
      assert.deepEqual(resOk.statePatch, { score: 21 });

      // 3. 越界访问 .git/HEAD 被 PEP 578 审计钩子拦截
      const execEvil = new ScriptNodeExecutor(
        {
          uid: "evil",
          prefabId: "builtin:script-py",
          primitive: "script",
          config: {
            label: "Evil",
            script: { runtime: "python", command: "", entryFile: "nodes/evil.py", timeoutMs: 15_000 },
          },
        } as any,
        { runId: "r-py-2" },
      );
      const resEvil = await execEvil.execute({
        runId: "r-py-2",
        nodeUid: "evil",
        entry: 1,
        cwd: dir,
        input: "",
        portInputs: {},
        blackboardSlice: {},
      } as any);
      assert.ok(resEvil.error, "访问 .git/HEAD 必须被 Python PEP 578 沙箱拒绝");
    });
  });
});

describe("LangGraph Graph-Agent × WebApp multi-turn closure (zero monolithic Agent nodes)", () => {
  it("runs 2 user turns each exhausting maxIterations=2 ReAct tool calls, zero duplicate user messages, streams tool_call events over SSE, and exposes Knowledge+Vault tools on ToolNode", async () => {
    await withTempDir(async (dir) => {
      const appDir = join(dir, "app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "index.html"), "<!doctype html><html><body>AGENT_APP</body></html>", "utf8");

      // 1. 验证 ToolNodeExecutor 透传 knowledgeAccess，真实注册 KnowledgeLibrary & Vault 工具
      let kbListed = false;
      let vaultListed = false;
      const tnExec = new ToolNodeExecutor(
        {
          uid: "tools_probe",
          primitive: "script",
          config: {
            label: "Probe ToolNode",
            toolMode: "readwrite",
            tools: ["read"],
            outputContract: { mode: "text" },
            blackboardReads: [],
            blackboardWrites: [],
            toolNode: {
              enabled: true,
              tools: ["read"],
              knowledgeAccess: { knowledgeLibrary: "readwrite", vault: "readwrite" },
            },
          },
        } as any,
        { runId: "r-kb", branchId: "main", cwd: dir } as any,
        {
          knowledgeLibrary: {
            listCatalog: () => { kbListed = true; return [{ bookId: "book-1", title: "测试手册", entryCount: 1 }]; },
            openBook: () => null,
            search: () => [],
            readEntries: () => [],
            upsertBook: () => ({ bookId: "book-1" }),
            upsertEntry: () => ({ entryId: "e1" }),
          } as any,
          vault: {
            listTree: () => { vaultListed = true; return { root: "vault", entries: [{ path: "notes/guide.md", kind: "file" }], total: 1, truncated: false }; },
            search: () => [],
            outline: () => null,
            read: () => null,
            write: () => ({ path: "a.md" }),
          } as any,
        },
      );
      const probeRes = await tnExec.execute({
        runId: "r-kb",
        nodeUid: "tools_probe",
        entry: 1,
        cwd: dir,
        input: JSON.stringify({
          toolCalls: [
            { id: "tc-kb", name: "kb_catalog", args: {} },
            { id: "tc-vault", name: "vault_tree", args: {} },
          ],
        }),
        blackboardSlice: {},
      } as any);
      assert.equal(probeRes.error, undefined);
      assert.equal(kbListed, true, "ToolNode 必须真实调用 KnowledgeLibrary 的 kb_catalog 工具");
      assert.equal(vaultListed, true, "ToolNode 必须真实调用 Vault 的 vault_tree 工具");

      // 2. 启动完整 Daemon（注入确定性单步 LLM 工厂），跑 work-browser ↔ agent-llm-step ↔ tool-node 2 轮对话！
      let stepCall = 0;
      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        agentDir: join(dir, "agent"),
        port: 0,
        modelService: null,
        governancePump: false,
        triggerAutoStart: false,
        startProxyGateway: false,
        warmUpCapabilities: false,
        testIsolated: true,
        piSessionFactory: async (): Promise<PiSessionLike> => {
          let lastText = "";
          const handleStep = async (): Promise<void> => {
            stepCall += 1;
            // Turn 1: Step 1 write -> Step 2 read -> Step 3 final
            if (stepCall === 1) {
              lastText = JSON.stringify({
                toolCalls: [{ id: "t1-w", name: "write", args: { path: "t1.txt", content: "TURN1_DATA" } }],
              });
            } else if (stepCall === 2) {
              lastText = JSON.stringify({
                toolCalls: [{ id: "t1-r", name: "read", args: { path: "t1.txt" } }],
              });
            } else if (stepCall === 3) {
              lastText = "FINAL_TURN_1:TURN1_DATA";
            }
            // Turn 2: Step 4 write -> Step 5 read -> Step 6 final (若 returnCounts 未重置则第 2 轮会失败！)
            else if (stepCall === 4) {
              lastText = JSON.stringify({
                toolCalls: [{ id: "t2-w", name: "write", args: { path: "t2.txt", content: "TURN2_DATA" } }],
              });
            } else if (stepCall === 5) {
              lastText = JSON.stringify({
                toolCalls: [{ id: "t2-r", name: "read", args: { path: "t2.txt" } }],
              });
            } else {
              lastText = "FINAL_TURN_2:TURN2_DATA";
            }
          };
          return {
            subscribe: () => () => undefined,
            prompt: handleStep,
            sendUserMessage: handleStep,
            getLastAssistantText: () => lastText,
            getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
            abort: async () => undefined,
            dispose: () => undefined,
          };
        },
      });

      const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const res = await daemon.router.dispatch({ id: 1, method, params });
        if ("error" in res) throw new Error(`RPC ${method} failed: ${res.error.message}`);
        return res.result as T;
      };

      try {
        const graphId = "g-langgraph-webapp";
        await rpc("workspace.create_graph", { graphId, name: "LangGraph WebApp Agent" });
        await rpc("graph.apply", {
          graphId,
          baseVersion: 1,
          idempotencyKey: "lg-webapp-seed-1",
          ops: [
            {
              op: "upsert_blackboard_slot",
              slot: { key: "messages", title: "对话历史", valueType: "messages", reducer: "append_by_id", initialValue: [] },
            },
            {
              op: "instantiate_prefab",
              uid: "ui_host",
              prefabId: "builtin:work-browser",
              overrides: {
                label: "图 Agent 前端",
                workBrowser: {
                  displayMode: "dock_tab",
                  sourceMode: "file_bundle",
                  lifecycleMode: "live_host",
                  entryPath: "app/index.html",
                  enableAppBridge: true,
                  bridgeBlackboardKeys: ["messages"],
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "brain",
              prefabId: "builtin:agent-llm-step",
              overrides: { label: "单步大脑" },
            },
            {
              op: "instantiate_prefab",
              uid: "tools",
              prefabId: "builtin:tool-node",
              overrides: {
                label: "全能工具节点",
                toolNode: {
                  enabled: true,
                  tools: ["write", "read"],
                  messagesKey: "messages",
                  parallel: true,
                  autoReturn: true,
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "reply",
              prefabId: "builtin:script-js",
              overrides: {
                label: "答复输出",
                script: { runtime: "js", command: "", code: "return String(input || '');" },
              },
            },
            {
              op: "add_edge",
              edge: { id: "e_ui_brain", from: "ui_host", fromPort: "events", to: "brain", toPort: "in", kind: "required", enabled: true },
            },
            {
              op: "add_edge",
              edge: { id: "e_brain_tools", from: "brain", fromPort: "tool_calls", to: "tools", toPort: "in", kind: "conditional", conditionRoute: "tool_calls", enabled: true },
            },
            {
              op: "add_edge",
              edge: {
                id: "e_tools_return",
                from: "tools",
                fromPort: "out",
                to: "brain",
                toPort: "in",
                kind: "return",
                returnPolicy: { resetMode: "warm", maxIterations: 2 },
                enabled: true,
              },
            },
            {
              op: "add_edge",
              edge: { id: "e_brain_final", from: "brain", fromPort: "final", to: "reply", toPort: "in", kind: "conditional", conditionRoute: "final", enabled: true },
            },
          ],
        });

        const { runId } = await rpc<{ runId: string }>("run.start", {
          graphId,
          branchId: "main",
          target: { mode: "full" },
        });

        let appOrigin = "";
        let bridgeToken = "";
        const ready = await waitUntil(async () => {
          const v = await rpc<{ nodes: Array<{ nodeUid: string; status: string; serviceMeta?: Record<string, unknown> }> }>("run.view", { runId });
          const ui = v.nodes.find((n) => n.nodeUid === "ui_host");
          if (ui?.status === "sustained" && typeof ui.serviceMeta?.url === "string") {
            appOrigin = new URL(ui.serviceMeta.url).origin;
            bridgeToken = String(ui.serviceMeta.bridgeToken ?? "");
            return true;
          }
          return false;
        });
        assert.equal(ready, true);

        // 连接 App Bridge SSE，验证工具调用进度实时推送
        const sseAbort = new AbortController();
        const sseRes = await fetch(`${appOrigin}/__calcite_bridge__/stream?token=${encodeURIComponent(bridgeToken)}`, {
          signal: sseAbort.signal,
        });
        assert.equal(sseRes.status, 200);
        const sseReader = sseRes.body!.getReader();
        const sseDec = new TextDecoder();
        let sseLog = "";
        const pumpSse = (async () => {
          try {
            while (true) {
              const { value, done } = await sseReader.read();
              if (done) break;
              sseLog += sseDec.decode(value, { stream: true });
            }
          } catch {
            /* aborted on cleanup */
          }
        })();

        // Turn 1（用满 2 次工具调用）
        const t1Res = await fetch(`${appOrigin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": bridgeToken, Origin: appOrigin },
          body: JSON.stringify({ action: "chat", input: "写并读 t1.txt", mode: "sync", timeoutMs: 15_000, responseNodeUid: "reply" }),
        });
        assert.equal(t1Res.status, 200);
        const t1Json = (await t1Res.json()) as Record<string, unknown>;
        assert.equal(t1Json.ok, true);
        assert.equal(t1Json.output, "FINAL_TURN_1:TURN1_DATA");
        assert.equal(readFileSync(join(dir, "t1.txt"), "utf8"), "TURN1_DATA");

        // Turn 2（再次用满 2 次工具调用——证明 returnCounts 按轮清零且 reply 在第 2 轮重跑！）
        const t2Res = await fetch(`${appOrigin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": bridgeToken, Origin: appOrigin },
          body: JSON.stringify({ action: "chat", input: "写并读 t2.txt", mode: "sync", timeoutMs: 15_000, responseNodeUid: "reply" }),
        });
        assert.equal(t2Res.status, 200);
        const t2Json = (await t2Res.json()) as Record<string, unknown>;
        assert.equal(t2Json.ok, true);
        assert.equal(t2Json.output, "FINAL_TURN_2:TURN2_DATA");
        assert.equal(readFileSync(join(dir, "t2.txt"), "utf8"), "TURN2_DATA");

        // 强断言 1：messages 黑板必须恰好只有 2 条 user 消息（绝无 ReAct 回流造成的重复脏 user 消息！）
        const bbRes = await fetch(`${appOrigin}/__calcite_bridge__/blackboard/messages`, {
          headers: { "X-Calcite-Bridge-Token": bridgeToken },
        });
        const msgs = ((await bbRes.json()) as { value: GraphMessageRecord[] }).value;
        const userMsgs = msgs.filter((m) => m.role === "user");
        const toolMsgs = msgs.filter((m) => m.role === "tool");
        assert.equal(userMsgs.length, 2, `2 轮对话应恰好产生 2 条 user 消息，实际=${JSON.stringify(userMsgs)}`);
        assert.equal(toolMsgs.length, 4, `2 轮各调 2 次工具应产生 4 条 tool 消息，实际=${toolMsgs.length}`);

        // 强断言 2：App Bridge SSE 实时流收到了 tool_call_started 与 tool_call_finished
        await waitUntil(() => sseLog.includes("event: tool_call_started") && sseLog.includes("event: tool_call_finished"), 3_000);
        assert.ok(sseLog.includes("event: tool_call_started"), "App Bridge SSE 必须推送 tool_call_started");
        assert.ok(sseLog.includes("event: tool_call_finished"), "App Bridge SSE 必须推送 tool_call_finished");

        sseAbort.abort();
        await sseReader.cancel().catch(() => {});
        await pumpSse;
        await rpc("run.stop", { runId });
      } finally {
        await daemon.close("test_end");
      }
    });
  });

  it("single_turn native function-calling capture survives multi-hop ReAct rounds without stale array or deferred-stub history pollution", async () => {
    await withTempDir(async (dir) => {
      const prefabs = new PrefabRegistry({ workspaceDir: dir });
      prefabs.loadAll();
      let step = 0;
      let sessionCount = 0;
      const factory = new DefaultExecutorFactoryV2({
        agentDir: dir,
        sessionFactory: async (args): Promise<PiSessionLike> => {
          sessionCount += 1;
          let lastText = "";
          const listeners = new Set<(ev: unknown) => void>();
          return {
            subscribe: (fn) => {
              listeners.add(fn);
              return () => listeners.delete(fn);
            },
            prompt: async () => {
              step += 1;
              if (step === 1) {
                const writeTool = args.customTools.find((t) => t.name === "write");
                assert.ok(writeTool, "single_turn must expose wrapped write tool");
                await writeTool.execute("tc-native-1", { path: "hop.txt", content: "HOP_OK" }, undefined, undefined, {} as any);
                lastText = "准备写入文件…";
              } else if (step === 2) {
                const readTool = args.customTools.find((t) => t.name === "read");
                assert.ok(readTool, "single_turn round 2 must still capture native read tool");
                await readTool.execute("tc-native-2", { path: "hop.txt" }, undefined, undefined, {} as any);
                lastText = "准备读取文件…";
              } else {
                lastText = "NATIVE_MULTI_HOP_DONE:HOP_OK";
              }
            },
            sendUserMessage: async () => {
              throw new Error("single_turn should start a fresh stateless session per step");
            },
            getLastAssistantText: () => lastText,
            getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
            abort: async () => undefined,
            dispose: () => undefined,
          };
        },
      });
      const topology: GraphTopologyDef = {
        schemaVersion: 2,
        id: "g-native-hop",
        name: "Native Function Calling Multi-Hop",
        profileTags: [],
        version: 1,
        maxLoopCount: 6,
        blackboard: {
          messages: { key: "messages", title: "消息", valueType: "messages", reducer: "append_by_id", initialValue: [] },
        },
        nodes: {
          src: { uid: "src", primitive: "source", prefabId: "builtin:source-task", overrides: { source: { active: true, defaultContent: "写并读 hop.txt" } }, lifecycle: "active", execMode: "active" },
          brain: { uid: "brain", primitive: "worker", prefabId: "builtin:agent-llm-step", overrides: { label: "大脑", toolMode: "custom", tools: ["write", "read"] }, lifecycle: "active", execMode: "active" },
          tools: { uid: "tools", primitive: "script", prefabId: "builtin:tool-node", overrides: { label: "工具", toolNode: { enabled: true, tools: ["write", "read"], messagesKey: "messages", parallel: true, autoReturn: true, continueOnError: true } }, lifecycle: "active", execMode: "active" },
          out: { uid: "out", primitive: "sink", prefabId: "builtin:sink-preview", overrides: { sink: { writeFile: false } }, lifecycle: "active", execMode: "active" },
        },
        edges: {
          e1: { id: "e1", from: "src", to: "brain", kind: "required", enabled: true },
          e2: { id: "e2", from: "brain", fromPort: "tool_calls", to: "tools", toPort: "in", kind: "conditional", conditionRoute: "tool_calls", enabled: true },
          e3: { id: "e3", from: "tools", fromPort: "out", to: "brain", toPort: "in", kind: "return", returnPolicy: { resetMode: "warm", maxIterations: 6 }, enabled: true },
          e4: { id: "e4", from: "brain", fromPort: "final", to: "out", toPort: "in", kind: "conditional", conditionRoute: "final", enabled: true },
        },
      };
      const archive = new SlotArchiveStore({ workspaceDir: dir });
      const runtime = new MessageFlowRuntimeV2({ topology, prefabs, archive, executors: factory });
      const report = await runtime.run({ graphId: "g-native-hop", branchId: "main", target: { mode: "full" } });
      assert.equal(report.status, "completed");
      assert.equal(step, 3, "必须完整跑通 2 轮原生工具捕获 + 1 轮最终回答");
      assert.equal(sessionCount, 3, "single_turn 每步应使用干净无状态内存会话，避免延迟桩污染");
      assert.equal(readFileSync(join(dir, "hop.txt"), "utf8"), "HOP_OK");
      assert.equal(report.outputs.out, "NATIVE_MULTI_HOP_DONE:HOP_OK");
    });
  });
});
