/**
 * 单元测试：双通道工具提示词与人类注释严格分离 + 网页资源抓取 + 浏览器/桌面安全护栏。
 *
 * 覆盖：
 * 1. resolveEffectiveToolAiPrompt 优先级（node override > global override > builtin English aiPrompt），
 *    且 humanNote 永不渗入 effectiveAiPrompt；
 * 2. ToolsMcpRegistry.updateToolMetadata & updateDesktopSettings 持久化往返（含清空复位与 MCP 双写）；
 * 3. 内置预制件包含 builtin:source-web / builtin:browser-operator / builtin:desktop-operator，
 *    list_prefabs 输出包含 aiPrompt 且绝不泄露 annotation / annotation.notes，
 *    inspect_node 返回 toolPromptOverrides / browser / desktop 与截断后的 webSource.cachedSnapshot.markdown；
 * 4. htmlToCleanMarkdown / isDomainAllowed / matchesWindowScope / WebSourceNodeExecutor（缓存复用 + fast 实时抓取）；
 * 5. 新增 8 个 RPC 方法（tools.update_metadata / tools.update_desktop_settings / browser.* / desktop.* / web.fetch_preview）全量注册。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_TOOL_CATALOG,
  DEFAULT_DESKTOP_CONTROL_SETTINGS,
  getBuiltinToolCatalogItem,
  resolveEffectiveToolAiPrompt,
  type CompiledNodePlan,
  type GraphTopologyDef,
} from "@calcite/contract";
import {
  ASSISTANT_TOOL_NAMES,
  COPILOT_TOOL_NAMES,
  InMemoryProposalSink,
  buildCopilotTools,
  compactPrefab,
} from "@calcite/copilot";
import { GraphPackageStore } from "@calcite/graph";
import { BUILTIN_PREFABS, PrefabRegistry } from "@calcite/prefab";
import { RPC_V2_METHODS, createRpcRouterV2 } from "@calcite/rpc";
import { createCalciteDaemon } from "@calcite/daemon";
import {
  WebSourceNodeExecutor,
  htmlToCleanMarkdown,
  isDomainAllowed,
  matchesWindowScope,
} from "@calcite/node-agent";
import { ToolsMcpRegistry } from "../../apps/daemon/src/tools-mcp-registry.ts";

function parseToolJson(result: unknown): any {
  const rec = result as { content: Array<{ type: string; text: string }> };
  return JSON.parse(rec.content[0]!.text);
}

test("1. 双通道工具提示词解析优先级：节点覆写 > 全局覆写 > 内置英文 aiPrompt，humanNote 永不泄露", () => {
  const readItem = getBuiltinToolCatalogItem("read");
  assert.ok(readItem, "read 工具必须在 BUILTIN_TOOL_CATALOG 中");
  assert.ok(readItem.aiPrompt.length > 0);
  assert.ok(readItem.annotation.notes && readItem.annotation.notes.length > 0);

  const secretHumanNote = "绝密人类内部备注-ONLY-FOR-HUMAN-UI-999";

  // 仅设置 humanNote，未设置 aiPrompt → 必须严格回退内置英文 aiPrompt，绝不渗入 humanNote
  const onlyHuman = resolveEffectiveToolAiPrompt({
    toolKey: "read",
    defaultPrompt: "fallback prompt",
    globalOverrides: {
      read: { humanNote: secretHumanNote },
    },
  });
  assert.equal(onlyHuman, readItem.aiPrompt);
  assert.equal(onlyHuman.includes(secretHumanNote), false);
  assert.equal(onlyHuman.includes(readItem.annotation.notes), false);

  // 设置全局 aiPrompt 覆写 → 优先于内置 aiPrompt
  const withGlobal = resolveEffectiveToolAiPrompt({
    toolKey: "read",
    defaultPrompt: "fallback prompt",
    globalOverrides: {
      read: { humanNote: secretHumanNote, aiPrompt: "Global custom read prompt for LLM." },
    },
  });
  assert.equal(withGlobal, "Global custom read prompt for LLM.");
  assert.equal(withGlobal.includes(secretHumanNote), false);

  // 设置节点级覆写 → 最高优先级，覆写全局与内置
  const withNode = resolveEffectiveToolAiPrompt({
    toolKey: "read",
    defaultPrompt: "fallback prompt",
    globalOverrides: {
      read: { humanNote: secretHumanNote, aiPrompt: "Global custom read prompt for LLM." },
    },
    nodeOverrides: {
      read: "Node-specific read prompt: inspect src/ only.",
    },
  });
  assert.equal(withNode, "Node-specific read prompt: inspect src/ only.");
  assert.equal(withNode.includes(secretHumanNote), false);

  // 非内置工具（如 MCP 工具）无覆写时回落 defaultPrompt
  const mcpDefault = resolveEffectiveToolAiPrompt({
    toolKey: "mcp__github__search_issues",
    defaultPrompt: "Search GitHub issues by query.",
    globalOverrides: {
      mcp__github__search_issues: { humanNote: secretHumanNote },
    },
  });
  assert.equal(mcpDefault, "Search GitHub issues by query.");
  assert.equal(mcpDefault.includes(secretHumanNote), false);
});

test("2. ToolsMcpRegistry：updateToolMetadata 与 updateDesktopSettings 持久化往返及清空复位", () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-tools-meta-"));
  try {
    const reg = new ToolsMcpRegistry(dir);
    assert.equal(reg.list().builtinTools.length, BUILTIN_TOOL_CATALOG.length);
    assert.deepEqual(reg.getDesktopSettings(), DEFAULT_DESKTOP_CONTROL_SETTINGS);

    // 内置工具双通道更新
    const updatedBuiltin = reg.updateToolMetadata({
      toolKey: "browser_click",
      humanNote: "给人类看的点击说明（仅展示）",
      aiPrompt: "Click using ref from browser_snapshot only.",
    });
    assert.equal(updatedBuiltin.toolKey, "browser_click");
    assert.equal(updatedBuiltin.override?.humanNote, "给人类看的点击说明（仅展示）");
    assert.equal(updatedBuiltin.effectiveAiPrompt, "Click using ref from browser_snapshot only.");
    assert.ok(updatedBuiltin.estimatedTokens > 0);

    // MCP 服务器 + 工具级双通道覆写
    reg.upsertMcp({
      id: "docs-srv",
      name: "Docs MCP",
      transport: "stdio",
      command: "npx",
      args: ["-y", "fake-mcp"],
    });
    reg.updateToolMetadata({
      serverId: "docs-srv",
      toolName: "query_docs",
      humanNote: "研发内部文档库备注",
      aiPrompt: "Query internal docs by topic keyword.",
    });

    // 更新桌面控制护栏设置
    const nextDesktop = reg.updateDesktopSettings({
      enabled: true,
      defaultWindowScope: "Notepad",
      defaultMaxSteps: 40,
      captureEveryStep: false,
    });
    assert.equal(nextDesktop.enabled, true);
    assert.equal(nextDesktop.defaultWindowScope, "Notepad");
    assert.equal(nextDesktop.defaultMaxSteps, 40);
    assert.equal(nextDesktop.captureEveryStep, false);

    // 重新从磁盘加载，验证全部持久化往返
    const reloaded = new ToolsMcpRegistry(dir);
    const listed = reloaded.list();
    const clickTool = listed.builtinTools.find((t) => t.id === "browser_click")!;
    assert.equal(clickTool.humanNote, "给人类看的点击说明（仅展示）");
    assert.equal(clickTool.aiPromptOverride, "Click using ref from browser_snapshot only.");
    assert.equal(clickTool.effectiveAiPrompt, "Click using ref from browser_snapshot only.");
    assert.equal(clickTool.effectiveAiPrompt.includes("给人类看的点击说明"), false);

    const overrides = reloaded.getToolMetadataOverrides();
    assert.equal(overrides["mcp__docs-srv__query_docs"]?.humanNote, "研发内部文档库备注");
    assert.equal(overrides["mcp__docs-srv__query_docs"]?.aiPrompt, "Query internal docs by topic keyword.");
    const srv = listed.mcpServers.find((s) => s.id === "docs-srv")!;
    assert.equal(srv.toolOverrides?.query_docs?.aiPrompt, "Query internal docs by topic keyword.");
    assert.equal(reloaded.getDesktopSettings().enabled, true);
    assert.equal(reloaded.getDesktopSettings().defaultWindowScope, "Notepad");
    assert.equal(reloaded.getDesktopSettings().defaultMaxSteps, 40);
    assert.equal(reloaded.getDesktopSettings().captureEveryStep, false);

    // 传入空串干净复位覆盖
    const cleared = reloaded.updateToolMetadata({
      toolKey: "browser_click",
      humanNote: "   ",
      aiPrompt: "",
    });
    assert.equal(cleared.override, null);
    assert.equal(cleared.effectiveAiPrompt, getBuiltinToolCatalogItem("browser_click")!.aiPrompt);
    assert.equal(reloaded.getToolMetadataOverrides().browser_click, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. 内置预制件含 source-web/browser-operator/desktop-operator，list_prefabs 不泄露 annotation.notes，inspect_node 截断网页快照", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-prefab-copilot-"));
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: dir });
    prefabs.loadAll();

    // 3 个新内置件全部存在且冻结
    for (const id of ["builtin:source-web", "builtin:browser-operator", "builtin:desktop-operator"]) {
      const def = BUILTIN_PREFABS.find((p) => p.id === id);
      assert.ok(def, `缺少内置预制件 ${id}`);
      assert.ok(Object.isFrozen(def));
      assert.ok(def.annotation?.notes, `${id} 应有给人类看的 annotation.notes`);
      assert.ok(def.aiPrompt && def.aiPrompt.length > 0, `${id} 应有给 AI 看的 aiPrompt`);
    }

    // 自定义预制件写入显式敏感人类注释，核验 list_prefabs 与 compactPrefab 绝不泄露
    const humanOnlyMarker = "HUMAN_ONLY_ANNOTATION_MARKER_DO_NOT_SEND_TO_LLM";
    prefabs.save({
      id: "ws:annotated-worker",
      name: "带注释工位",
      description: "测试预制件基础描述",
      annotation: {
        summary: "人类摘要",
        notes: humanOnlyMarker,
        tags: ["内部测试"],
      },
      aiPrompt: "Use ws:annotated-worker for structured summarization.",
      category: "agent",
      icon: "bot",
      primitive: "worker",
      defaults: { label: "带注释工位", toolMode: "readonly", tools: ["read"] },
    });

    // 校验工具白名单数量未破坏
    assert.equal(COPILOT_TOOL_NAMES.length, 4);
    assert.equal(ASSISTANT_TOOL_NAMES.length, 34);

    // compactPrefab 不泄露 annotation.notes
    const compacted = compactPrefab(prefabs.get("ws:annotated-worker")!);
    assert.equal(JSON.stringify(compacted).includes(humanOnlyMarker), false);

    // 构造图并测试 list_prefabs & inspect_node
    const store = new GraphPackageStore(dir);
    const longMarkdown = "A".repeat(800);
    const topology: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g_web",
      name: "Web & Operator Graph",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: {
        web1: {
          uid: "web1",
          prefabId: "builtin:source-web",
          primitive: "source",
          overrides: {
            source: {
              mode: "web",
              web: {
                url: "https://example.com/docs",
                fetchMode: "fast",
                cachedSnapshot: {
                  url: "https://example.com/docs",
                  title: "Example Docs",
                  markdown: longMarkdown,
                  fetchedAt: 1700000000000,
                  fetchModeUsed: "fast",
                  charCount: longMarkdown.length,
                },
              },
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        op1: {
          uid: "op1",
          prefabId: "builtin:browser-operator",
          primitive: "worker",
          overrides: {
            browser: { startUrl: "https://example.com", allowedDomains: ["example.com"] },
            toolPromptOverrides: { browser_click: "Only click primary buttons." },
          },
          lifecycle: "active",
          execMode: "active",
        },
        desk1: {
          uid: "desk1",
          prefabId: "builtin:desktop-operator",
          primitive: "worker",
          overrides: {
            desktop: { windowScope: "Notepad", maxSteps: 12 },
          },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {},
    };
    store.commitVersion(topology);

    const tools = buildCopilotTools({
      graphId: "g_web",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
    });
    const listPrefabs = tools.find((t) => t.name === "list_prefabs")!;
    const inspectNode = tools.find((t) => t.name === "inspect_node")!;

    // 目录模式：带 aiPrompt，不泄露 annotation / notes
    const catalogRaw = await listPrefabs.execute("c1", {}, undefined, undefined, {} as never);
    const catalogText = (catalogRaw.content[0] as { text: string }).text;
    assert.equal(catalogText.includes(humanOnlyMarker), false, "list_prefabs 目录不得泄露自定义 annotation.notes");
    assert.equal(
      catalogText.includes("可直接把 URL 拖进画布创建"),
      false,
      "list_prefabs 目录不得泄露 builtin:source-web 的 annotation.notes",
    );
    const catalogList = JSON.parse(catalogText) as Array<{ id: string; aiPrompt?: string; annotation?: unknown }>;
    const webEntry = catalogList.find((p) => p.id === "builtin:source-web")!;
    assert.ok(webEntry.aiPrompt?.includes("builtin:source-web"));
    assert.equal("annotation" in webEntry, false);

    // 单预制件手册模式：带 aiPrompt，不泄露 annotation / notes
    const manualRaw = await listPrefabs.execute("c2", { prefabId: "ws:annotated-worker" }, undefined, undefined, {} as never);
    const manualText = (manualRaw.content[0] as { text: string }).text;
    assert.equal(manualText.includes(humanOnlyMarker), false, "list_prefabs({ prefabId }) 不得泄露 annotation.notes");
    const manualObj = JSON.parse(manualText) as { aiPrompt?: string; annotation?: unknown };
    assert.equal(manualObj.aiPrompt, "Use ws:annotated-worker for structured summarization.");
    assert.equal("annotation" in manualObj, false);

    // inspect_node：source.web.cachedSnapshot.markdown 截断至 ≤301 字符（300 + 省略号）
    const webInspect = parseToolJson(await inspectNode.execute("c3", { uid: "web1" }, undefined, undefined, {} as never));
    assert.equal(webInspect.webSource.url, "https://example.com/docs");
    assert.ok(webInspect.webSource.cachedSnapshot.markdown.length <= 301);
    assert.ok(webInspect.config.source.web.cachedSnapshot.markdown.length <= 301);
    assert.ok(webInspect.overrides.source.web.cachedSnapshot.markdown.length <= 301);
    assert.equal(webInspect.config.source.web.refreshPolicy, "cached", "嵌套合并保留 prefab 默认 refreshPolicy");

    // inspect_node：browser + toolPromptOverrides + desktop
    const opInspect = parseToolJson(await inspectNode.execute("c4", { uid: "op1" }, undefined, undefined, {} as never));
    assert.equal(opInspect.browser.startUrl, "https://example.com");
    assert.deepEqual(opInspect.browser.allowedDomains, ["example.com"]);
    assert.equal(opInspect.browser.requireHumanOnSensitive, true, "嵌套合并保留 prefab 默认护栏");
    assert.equal(opInspect.toolPromptOverrides.browser_click, "Only click primary buttons.");

    const deskInspect = parseToolJson(await inspectNode.execute("c5", { uid: "desk1" }, undefined, undefined, {} as never));
    assert.equal(deskInspect.desktop.windowScope, "Notepad");
    assert.equal(deskInspect.desktop.maxSteps, 12);
    assert.equal(deskInspect.desktop.captureEveryStep, true, "嵌套合并保留 prefab 默认 captureEveryStep");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. htmlToCleanMarkdown / isDomainAllowed / matchesWindowScope / WebSourceNodeExecutor（缓存 + fast 实抓）", async () => {
  // 4a. htmlToCleanMarkdown
  const html = `<!doctype html>
  <html>
    <head>
      <title>Calcite Spec &amp; Guide</title>
      <style>body { color: red; }</style>
      <script>window.__secret = 1;</script>
    </head>
    <body>
      <nav><a href="/home">Nav</a></nav>
      <main>
        <h1>Overview</h1>
        <p>Welcome to <strong>Calcite</strong> &mdash; read the <a href="/docs/start">Quickstart</a>.</p>
        <ul><li>First item</li><li>Second item</li></ul>
      </main>
    </body>
  </html>`;
  const parsed = htmlToCleanMarkdown(html, "https://calcite.example.com/guide");
  assert.equal(parsed.title, "Calcite Spec & Guide");
  assert.match(parsed.markdown, /Overview/);
  assert.match(parsed.markdown, /Welcome to/);
  assert.equal(parsed.markdown.includes("window.__secret"), false);
  assert.equal(parsed.markdown.includes("color: red"), false);
  assert.ok(parsed.links.some((l) => l.href === "https://calcite.example.com/docs/start"));

  // 4b. isDomainAllowed
  assert.equal(isDomainAllowed("https://docs.example.com/a", { allowedDomains: ["example.com"] }).allowed, true);
  assert.equal(isDomainAllowed("https://evil.com/a", { allowedDomains: ["example.com"] }).allowed, false);
  assert.equal(isDomainAllowed("https://ads.example.com/x", { allowedDomains: ["example.com"], blockedDomains: ["ads.example.com"] }).allowed, false);
  assert.equal(isDomainAllowed("file:///etc/passwd").allowed, false);
  assert.equal(isDomainAllowed("javascript:alert(1)").allowed, false);

  // 4c. matchesWindowScope
  assert.equal(matchesWindowScope({ title: "Untitled - Notepad", processName: "notepad.exe" }, ""), true);
  assert.equal(matchesWindowScope({ title: "Untitled - Notepad", processName: "notepad.exe" }, "notepad"), true);
  assert.equal(matchesWindowScope({ title: "Untitled - Notepad", processName: "notepad.exe" }, "excel"), false);
  assert.equal(matchesWindowScope({ title: "Budget.xlsx - Excel", processName: "EXCEL.EXE" }, "/excel|notepad/i"), true);
  assert.equal(matchesWindowScope(null, "notepad"), false);

  // 4d. WebSourceNodeExecutor：cached 复用（不发网络请求）
  const wsDir = mkdtempSync(join(tmpdir(), "calcite-websource-"));
  try {
    const cachedNode: CompiledNodePlan = {
      uid: "web_cached",
      primitive: "source",
      prefabId: "builtin:source-web",
      execMode: "active",
      configHash: "h1",
      incoming: [],
      outgoing: [],
      barrierIncoming: [],
      rejectIncoming: [],
      rejectOutgoing: [],
      errorOutgoing: [],
      conditionalOutgoing: {},
      config: {
        label: "Cached Web",
        persona: "",
        toolMode: "none",
        tools: [],
        references: [],
        outputContract: { mode: "text" },
        joinPolicy: "AND",
        retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
        blackboardReads: [],
        blackboardWrites: [],
        workspaceIsolation: "shared",
        snapshotBeforeRun: false,
        source: {
          mode: "web",
          active: true,
          web: {
            url: "https://cached.invalid/page",
            fetchMode: "fast",
            refreshPolicy: "cached",
            cachedSnapshot: {
              url: "https://cached.invalid/page",
              title: "Cached Title",
              markdown: "Cached body content.",
              fetchedAt: 1700000000000,
              fetchModeUsed: "fast",
            },
          },
        },
      },
    };
    const cachedExec = new WebSourceNodeExecutor(cachedNode, { workspaceDir: wsDir });
    const cachedRes = await cachedExec.execute({
      node: cachedNode,
      input: "",
      entry: 1,
      cwd: wsDir,
      blackboardSlice: {},
    });
    assert.equal(cachedRes.error, undefined);
    assert.match(cachedRes.content, /Cached Title/);
    assert.match(cachedRes.content, /Cached body content/);
    assert.equal(cachedRes.portOutputs?.markdown?.content, "Cached body content.");
    assert.equal(JSON.parse(cachedRes.portOutputs?.meta?.content ?? "{}").title, "Cached Title");

    // 4e. WebSourceNodeExecutor：fast 实时抓取本地 HTTP 服务器
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><head><title>Local Fast Page</title></head><body><main><h1>Hello Web</h1><p>Live paragraph.</p></main></body></html>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const liveUrl = `http://127.0.0.1:${port}/article`;
      const liveNode: CompiledNodePlan = {
        ...cachedNode,
        uid: "web_live",
        config: {
          ...cachedNode.config,
          source: {
            mode: "web",
            active: true,
            web: {
              url: liveUrl,
              fetchMode: "fast",
              refreshPolicy: "always",
            },
          },
        },
      };
      const liveExec = new WebSourceNodeExecutor(liveNode, { workspaceDir: wsDir });
      const liveRes = await liveExec.execute({
        node: liveNode,
        input: "",
        entry: 1,
        cwd: wsDir,
        blackboardSlice: {},
      });
      assert.equal(liveRes.error, undefined);
      assert.match(liveRes.content, /Local Fast Page/);
      assert.match(liveRes.portOutputs?.markdown?.content ?? "", /Hello Web/);
      assert.match(liveRes.portOutputs?.markdown?.content ?? "", /Live paragraph/);
      const meta = JSON.parse(liveRes.portOutputs?.meta?.content ?? "{}");
      assert.equal(meta.fetchModeUsed, "fast");
      assert.equal(meta.statusCode, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test("5. RPC_V2_METHODS 与 createCalciteDaemon 端到端接线（tools/browser/desktop/web RPC）", async () => {
  const newMethods = [
    "tools.update_metadata",
    "tools.update_desktop_settings",
    "browser.status",
    "browser.action",
    "desktop.status",
    "desktop.emergency_stop",
    "desktop.reset_stop",
    "web.fetch_preview",
  ];
  for (const m of newMethods) {
    assert.ok(RPC_V2_METHODS.includes(m), `RPC_V2_METHODS 缺少 ${m}`);
  }
  const router = createRpcRouterV2({ workspaceDir: "/tmp/ws" });
  const registered = router.listMethods();
  for (const m of newMethods) {
    assert.ok(registered.includes(m), `router 缺少 ${m}`);
  }

  const wsDir = mkdtempSync(join(tmpdir(), "calcite-daemon-web-ws-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-daemon-web-agent-"));
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<html><head><title>RPC Preview</title></head><body><main><p>Preview body text.</p></main></body></html>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const daemon = await createCalciteDaemon({
    workspaceDir: wsDir,
    agentDir,
    port: 0,
    token: "test-tok",
    modelService: null,
  });
  try {
    const rpcCall = async (method: string, params?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${daemon.address.port}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${daemon.address.token}`,
          Connection: "close",
        },
        body: JSON.stringify({ id: 1, method, params }),
      });
      return { status: res.status, body: (await res.json()) as any };
    };

    // tools.update_metadata + tools.list
    const updMeta = await rpcCall("tools.update_metadata", {
      toolKey: "read",
      humanNote: "仅给人看的读文件说明",
      aiPrompt: "Read workspace files concisely.",
    });
    assert.equal(updMeta.status, 200);
    assert.equal(updMeta.body.result.effectiveAiPrompt, "Read workspace files concisely.");

    // tools.update_desktop_settings
    const updDesk = await rpcCall("tools.update_desktop_settings", {
      enabled: true,
      defaultWindowScope: "Calc",
      defaultMaxSteps: 18,
    });
    assert.equal(updDesk.status, 200);
    assert.equal(updDesk.body.result.enabled, true);
    assert.equal(updDesk.body.result.defaultWindowScope, "Calc");

    // desktop.status / emergency_stop / reset_stop
    const stopRes = await rpcCall("desktop.emergency_stop", { reason: "unit-test-stop" });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.body.result.emergencyStopped, true);
    assert.equal(stopRes.body.result.emergencyStopReason, "unit-test-stop");

    const resetRes = await rpcCall("desktop.reset_stop");
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.body.result.emergencyStopped, false);

    // browser.status（未注入 browserBridge 时安全返回 attached: false）
    const browserStatus = await rpcCall("browser.status");
    assert.equal(browserStatus.status, 200);
    assert.equal(browserStatus.body.result.attached, false);

    // web.fetch_preview
    const previewRes = await rpcCall("web.fetch_preview", {
      url: `http://127.0.0.1:${port}/preview`,
      fetchMode: "fast",
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.body.result.snapshot.title, "RPC Preview");
    assert.match(previewRes.body.result.snapshot.markdown, /Preview body text/);
  } finally {
    await daemon.close("test");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(wsDir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
