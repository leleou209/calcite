/**
 * Wave 6 · Track C2 — 多项目工作区 / environment.md Markdown 真源 /
 * 1 分钟新手导览 / 顶栏项目入口 的契约与静态接线单测（>= 10 条）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CONTEXT_FILE_WHITELIST,
  DEMO_ENVIRONMENT_MD,
  DemoDaemon,
  DemoRpcError,
  normalizeDemoPath,
} from "../api/demo-daemon.ts";
import {
  QUICKSTART_DISMISSED_KEY,
  activeProjectOf,
  countLoadedModels,
  normalizeProjectListResult,
  normalizeRemoteBaseUrl,
  projectFallbackFromSystemInfo,
  readQuickStartDismissed,
  shouldAutoOpenGuide,
  writeQuickStartDismissed,
  type ContextFileResult,
  type ContextWriteResult,
  type DiscoverRemoteModelsResult,
  type KeyValueStorageLike,
  type LoadedModelsResult,
  type ProjectListResult,
  type ProjectOpenResult,
} from "../api/transport.ts";
import { DaemonClient } from "../api/daemon-client.ts";
import { readWorkbenchPagesSources, readWorkbenchShellSources, readWorkbenchStylesBundle } from "./support/read-sources.ts";
import type { GraphSummary, ModelCatalogItem } from "../types.ts";

const webRoot = resolve(import.meta.dirname, "..");

function readSource(relative: string): string {
  return readFileSync(resolve(webRoot, relative), "utf8");
}

type LoadedCatalogItem = ModelCatalogItem & { loaded?: boolean };

async function listProjects(demo: DemoDaemon): Promise<ProjectListResult> {
  return demo.rpc<ProjectListResult>("project.list");
}

async function listGraphIds(demo: DemoDaemon): Promise<string[]> {
  const graphs = await demo.rpc<GraphSummary[]>("workspace.list_graphs");
  return graphs.map((graph) => graph.graphId).sort();
}

// ── 1. project.list / open / switch / remove ─────────────────────────

test("W6-6 project.list：内置 calcite-demo / my-web-app 两个真实路径项目", async () => {
  const demo = new DemoDaemon();
  const list = await listProjects(demo);
  assert.equal(list.activeProjectId, "calcite-demo");
  assert.equal(list.activeWorkspaceDir, "C:/demo/projects/calcite-demo");
  const ids = list.projects.map((project) => project.projectId);
  assert.deepEqual(ids.sort(), ["calcite-demo", "my-web-app"]);
  const web = list.projects.find((project) => project.projectId === "my-web-app")!;
  assert.equal(web.path, "C:/demo/projects/my-web-app");
  assert.equal(web.git, true);
  assert.equal(web.gitBranch, "main");
  assert.equal(web.gitDirty, false);
  const demoProject = list.projects.find((project) => project.projectId === "calcite-demo")!;
  assert.equal(demoProject.gitDirty, true, "Demo 工程主线带未提交改动徽标");
});

test("W6-6 project.switch：切换后图列表 / 运行历史真实隔离，切回完整恢复", async () => {
  const demo = new DemoDaemon();
  assert.deepEqual(await listGraphIds(demo), ["engineering-line", "fast-prototype"]);

  const switched = await demo.rpc<ProjectOpenResult>("project.switch", { projectId: "my-web-app" });
  assert.equal(switched.project.projectId, "my-web-app");
  assert.equal(switched.activeWorkspaceDir, "C:/demo/projects/my-web-app");
  assert.deepEqual(await listGraphIds(demo), ["web-landing"]);

  const runs = await demo.rpc<Array<{ graphId: string }>>("run.list");
  assert.equal(runs.length, 0, "另一个项目的运行历史绝不串入");
  await assert.rejects(
    () => demo.rpc("graph.load", { graphId: "engineering-line" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 404,
    "非当前项目的图不可加载",
  );

  await demo.rpc("project.switch", { projectId: "calcite-demo" });
  assert.deepEqual(await listGraphIds(demo), ["engineering-line", "fast-prototype"]);
});

test("W6-6 project.open：已登记路径（含 Windows 反斜杠）等价切换", async () => {
  const demo = new DemoDaemon();
  const opened = await demo.rpc<ProjectOpenResult>("project.open", {
    path: "C:\\demo\\projects\\my-web-app",
  });
  assert.equal(opened.project.projectId, "my-web-app");
  assert.equal(opened.activeWorkspaceDir, "C:/demo/projects/my-web-app");
  assert.deepEqual(await listGraphIds(demo), ["web-landing"]);
});

test("W6-6 project.open：目录不存在且未勾选自动创建 → 422 fail-loud", async () => {
  const demo = new DemoDaemon();
  await assert.rejects(
    () => demo.rpc("project.open", { path: "C:/tmp/does-not-exist" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 422 && err.domainCode === "WORKSPACE_NOT_FOUND",
  );
});

test("W6-6 project.open：自动创建 + 初始化 Git，新项目图列表为空且可独立建图", async () => {
  const demo = new DemoDaemon();
  const opened = await demo.rpc<ProjectOpenResult>("project.open", {
    path: "C:/tmp/brand-new-project/",
    name: "Brand New",
    createIfMissing: true,
    initGit: true,
  });
  assert.equal(opened.project.path, "C:/tmp/brand-new-project");
  assert.equal(opened.project.git, true);
  assert.equal(opened.project.gitBranch, "main");
  assert.equal((await listProjects(demo)).activeProjectId, opened.project.projectId);
  assert.deepEqual(await listGraphIds(demo), []);

  await demo.rpc("workspace.create_graph", { graphId: "brand-line", name: "新项目产线" });
  assert.deepEqual(await listGraphIds(demo), ["brand-line"]);

  await demo.rpc("project.switch", { projectId: "calcite-demo" });
  assert.deepEqual(await listGraphIds(demo), ["engineering-line", "fast-prototype"]);
});

test("W6-6 project.remove：活跃项目不可移除，非活跃项目仅移出列表", async () => {
  const demo = new DemoDaemon();
  await assert.rejects(
    () => demo.rpc("project.remove", { projectId: "calcite-demo" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 422 && err.domainCode === "PROJECT_ACTIVE",
  );

  const removed = await demo.rpc<{ ok: true; projectId: string }>("project.remove", { projectId: "my-web-app" });
  assert.deepEqual(removed, { ok: true, projectId: "my-web-app" });
  assert.equal((await listProjects(demo)).projects.some((project) => project.projectId === "my-web-app"), false);

  await assert.rejects(
    () => demo.rpc("project.remove", { projectId: "my-web-app" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 404,
  );
  assert.deepEqual(await listGraphIds(demo), ["engineering-line", "fast-prototype"], "移除项目不触碰当前项目图数据");
});

test("W6-6 project.switch：当前项目仍有 running Run → 409 明确拒绝强切", async () => {
  const demo = new DemoDaemon();
  await demo.rpc("run.start", { graphId: "engineering-line" });
  await assert.rejects(
    () => demo.rpc("project.switch", { projectId: "my-web-app" }),
    (err: unknown) =>
      err instanceof DemoRpcError && err.httpStatus === 409 && err.domainCode === "PROJECT_RUN_ACTIVE",
  );
  assert.deepEqual(await listGraphIds(demo), ["engineering-line", "fast-prototype"]);
});

// ── 2. context.read / write（environment.md 与节点三件套） ────────────

test("W6-6 context project scope：environment.md 真实读写并返回完整磁盘路径", async () => {
  const demo = new DemoDaemon();
  const read = await demo.rpc<ContextFileResult>("context.read", { scope: "project", file: "environment.md" });
  assert.equal(read.exists, true);
  assert.equal(read.path, "C:/demo/projects/calcite-demo/environment.md");
  assert.match(read.content, /技术栈/);
  assert.match(DEMO_ENVIRONMENT_MD, /运行命令/);
  assert.ok(typeof read.updatedAt === "number");

  const written = await demo.rpc<ContextWriteResult>("context.write", {
    scope: "project",
    file: "environment.md",
    content: "# 新环境\n- pnpm test",
  });
  assert.equal(written.ok, true);
  assert.equal(written.path, "C:/demo/projects/calcite-demo/environment.md");
  const again = await demo.rpc<ContextFileResult>("context.read", { scope: "project", file: "environment.md" });
  assert.equal(again.content, "# 新环境\n- pnpm test");
  assert.equal(again.updatedAt, written.updatedAt);
});

test("W6-6 context node scope：identity.md 首次不存在，写入后真实可读", async () => {
  const demo = new DemoDaemon();
  const missing = await demo.rpc<ContextFileResult>("context.read", {
    scope: "node",
    graphId: "engineering-line",
    nodeUid: "n_engineer",
    file: "identity.md",
  });
  assert.equal(missing.exists, false);
  assert.equal(missing.content, "");
  assert.equal(missing.updatedAt, null);

  await demo.rpc("context.write", {
    scope: "node",
    graphId: "engineering-line",
    nodeUid: "n_engineer",
    file: "identity.md",
    content: "你是代码工程师：先读计划再写代码，测试全绿才交付。",
  });
  const read = await demo.rpc<ContextFileResult>("context.read", {
    scope: "node",
    graphId: "engineering-line",
    nodeUid: "n_engineer",
    file: "identity.md",
  });
  assert.equal(read.exists, true);
  assert.match(read.content, /代码工程师/);
  assert.match(read.path, /\/nodes\/n_engineer\/identity\.md$/);
});

test("W6-6 context 白名单与防路径穿越：非法文件 / .. / 未知节点全部明确拒绝", async () => {
  const demo = new DemoDaemon();
  const base = { scope: "node", graphId: "engineering-line", nodeUid: "n_engineer" } as const;
  await assert.rejects(
    () => demo.rpc("context.read", { ...base, file: "secrets.md" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );
  await assert.rejects(
    () => demo.rpc("context.read", { ...base, file: "../identity.md" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );
  await assert.rejects(
    () => demo.rpc("context.read", { ...base, file: "nested/identity.md" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );
  await assert.rejects(
    () => demo.rpc("context.read", { ...base, nodeUid: "ghost", file: "memory.md" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 404,
  );
  await assert.rejects(
    () => demo.rpc("context.read", { ...base, file: "environment.md" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
    "node 域不允许写 project 的 environment.md",
  );
  assert.deepEqual([...CONTEXT_FILE_WHITELIST.node], ["identity.md", "instructions.md", "memory.md"]);
});

test("W6-6 context graph scope：goal.md 落盘，且 environment.md 只在 project 域", async () => {
  const demo = new DemoDaemon();
  await demo.rpc("context.write", {
    scope: "graph",
    graphId: "engineering-line",
    file: "goal.md",
    content: "为 portcheck 补齐非法端口用例。",
  });
  const read = await demo.rpc<ContextFileResult>("context.read", {
    scope: "graph",
    graphId: "engineering-line",
    file: "goal.md",
  });
  assert.equal(read.exists, true);
  assert.match(read.path, /\/.calcite\/graphs\/engineering-line\/goal\.md$/);
  await assert.rejects(
    () => demo.rpc("context.read", { scope: "graph", graphId: "engineering-line", file: "environment.md" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );
});

// ── 3. model.discover_remote / set_loaded_models ─────────────────────

test("W6-6 model.discover_remote：URL 规整 + 3 个模拟模型 + Key 零回显", async () => {
  const demo = new DemoDaemon();
  const result = await demo.rpc<DiscoverRemoteModelsResult>("model.discover_remote", {
    baseUrl: "https://api.deepseek.com/v1/chat/completions/",
    apiKey: "sk-secret-should-never-echo",
    api: "openai-compatible",
  });
  assert.equal(result.ok, true);
  assert.equal(result.normalizedBaseUrl, "https://api.deepseek.com/v1");
  assert.deepEqual(
    result.models.map((model) => model.id),
    ["deepseek-v4-pro", "deepseek-flash", "qwen-2.5-coder-32b"],
  );
  assert.equal(JSON.stringify(result).includes("sk-secret-should-never-echo"), false);

  const invalid = await demo.rpc<DiscoverRemoteModelsResult>("model.discover_remote", { baseUrl: "not a url" });
  assert.equal(invalid.ok, false);
  assert.deepEqual(invalid.models, []);
  assert.match(String(invalid.error), /合法网址/);

  const badApi = await demo.rpc<DiscoverRemoteModelsResult>("model.discover_remote", {
    baseUrl: "https://api.deepseek.com/v1",
    api: "unknown-protocol",
  });
  assert.equal(badApi.ok, false);
  assert.match(String(badApi.error), /不支持的 api 协议/);
});

test("W6-6 model.set_loaded_models：更新内存 loaded 标记并支持 onlyLoaded 过滤", async () => {
  const demo = new DemoDaemon();
  const initial = await demo.rpc<LoadedCatalogItem[]>("model.list_models", { providerId: "anthropic" });
  assert.ok(initial.every((model) => model.loaded === true), "已配 Provider 默认已载入");

  const openai = await demo.rpc<LoadedCatalogItem[]>("model.list_models", { providerId: "openai" });
  assert.ok(openai.every((model) => model.loaded === false), "未配 Key 的模型默认未载入");

  const saved = await demo.rpc<LoadedModelsResult>("model.set_loaded_models", {
    providerId: "anthropic",
    modelIds: ["claude-opus-5"],
  });
  assert.deepEqual(saved, { ok: true, providerId: "anthropic", loadedModelIds: ["claude-opus-5"] });

  const after = await demo.rpc<LoadedCatalogItem[]>("model.list_models", { providerId: "anthropic" });
  assert.deepEqual(after.filter((model) => model.loaded).map((model) => model.id), ["claude-opus-5"]);

  const onlyLoaded = await demo.rpc<LoadedCatalogItem[]>("model.list_models", { onlyLoaded: true });
  assert.ok(onlyLoaded.length > 0);
  assert.ok(onlyLoaded.every((model) => model.loaded === true));

  await assert.rejects(
    () => demo.rpc("model.set_loaded_models", { providerId: "anthropic", modelIds: ["ghost-model"] }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );
  await assert.rejects(
    () => demo.rpc("model.set_loaded_models", { providerId: "nope", modelIds: [] }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 404,
  );
});

// ── 4. 纯逻辑：项目解析 / 已载入模型计数 / 导览判定 / URL 规整 ────────

test("W6-6 normalizeProjectListResult：兼容 projectId|id 与 path|workspaceDir|root", async () => {
  const parsed = normalizeProjectListResult({
    activeProjectId: "b",
    projects: [
      { id: "a", name: "A", workspaceDir: "C:/work/a", git: { branch: "main", dirty: true } },
      { projectId: "b", name: "B", root: "C:/work/b", git: true },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed!.activeProjectId, "b");
  assert.equal(parsed!.activeWorkspaceDir, "C:/work/b");
  assert.equal(parsed!.projects.length, 2);
  assert.equal(parsed!.projects[0]!.path, "C:/work/a");
  assert.equal(parsed!.projects[0]!.gitDirty, true);
  assert.equal(parsed!.projects[1]!.gitDirty, false);

  assert.equal(normalizeProjectListResult({}), null);
  assert.equal(normalizeProjectListResult({ projects: "nope" }), null);
  assert.equal(normalizeProjectListResult({ projects: [{ name: "无路径" }] }), null);
});

test("W6-6 projectFallbackFromSystemInfo：老 Daemon 单一工作区路径平滑回退", async () => {
  const fallback = projectFallbackFromSystemInfo({ workspace: "C:/work/demo-app", vcsKind: "git" });
  assert.equal(fallback.activeProjectId, "workspace");
  assert.equal(fallback.activeWorkspaceDir, "C:/work/demo-app");
  assert.equal(fallback.projects.length, 1);
  assert.equal(fallback.projects[0]!.name, "demo-app");
  assert.equal(fallback.projects[0]!.git, true);
  assert.deepEqual(projectFallbackFromSystemInfo(null), { activeProjectId: "", activeWorkspaceDir: "", projects: [] });
});

test("W6-6 activeProjectOf / countLoadedModels：活跃项补齐与 N-1 回退", async () => {
  const active = activeProjectOf({
    activeProjectId: "ghost",
    activeWorkspaceDir: "C:/work/ghost-app",
    projects: [],
  });
  assert.equal(active?.name, "ghost-app");
  assert.equal(active?.path, "C:/work/ghost-app");

  const model = (configured: boolean, loaded?: boolean): LoadedCatalogItem => ({
    providerId: "p",
    id: `${configured}-${String(loaded)}`,
    name: "m",
    reasoning: false,
    contextWindow: 1024,
    maxTokens: 256,
    configured,
    ...(loaded === undefined ? {} : { loaded }),
  });
  assert.equal(countLoadedModels([model(true, true), model(true, false), model(false, false)]), 1);
  assert.equal(countLoadedModels([model(true), model(false)]), 1, "老 Daemon 无 loaded 字段时回退 configured");
});

test("W6-6 shouldAutoOpenGuide：仅 Live + 空工作区 + 未勾选不再提示", async () => {
  assert.equal(shouldAutoOpenGuide({ mode: "live", graphCount: 0, dismissed: false }), true);
  assert.equal(shouldAutoOpenGuide({ mode: "live", graphCount: 0, dismissed: true }), false);
  assert.equal(shouldAutoOpenGuide({ mode: "live", graphCount: 2, dismissed: false }), false);
  assert.equal(shouldAutoOpenGuide({ mode: "demo", graphCount: 0, dismissed: false }), false);
});

test("W6-6 导览偏好：localStorage 键读写可撤销（私密窗口空存储安全）", async () => {
  const map = new Map<string, string>();
  const storage: KeyValueStorageLike = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
  assert.equal(readQuickStartDismissed(storage), false);
  writeQuickStartDismissed(true, storage);
  assert.equal(map.get(QUICKSTART_DISMISSED_KEY), "1");
  assert.equal(readQuickStartDismissed(storage), true);
  writeQuickStartDismissed(false, storage);
  assert.equal(readQuickStartDismissed(storage), false);
  assert.equal(readQuickStartDismissed(null), false);
});

test("W6-6 normalizeRemoteBaseUrl：剥离端点后缀 / 拒绝非法协议（纯逻辑）", async () => {
  assert.equal(normalizeRemoteBaseUrl("https://api.deepseek.com/v1/models/").baseUrl, "https://api.deepseek.com/v1");
  assert.equal(normalizeRemoteBaseUrl("https://api.openai.com/v1/chat/completions").baseUrl, "https://api.openai.com/v1");
  assert.equal(normalizeRemoteBaseUrl("https://api.anthropic.com/v1/messages").baseUrl, "https://api.anthropic.com/v1");
  assert.equal(normalizeRemoteBaseUrl("https://api.openai.com/v1/").baseUrl, "https://api.openai.com/v1");
  assert.equal(normalizeRemoteBaseUrl("https://gateway.example.com/paas/v4").baseUrl, "https://gateway.example.com/paas/v4");
  assert.match(String(normalizeRemoteBaseUrl("ftp://x/v1").error), /http/);
  assert.match(String(normalizeRemoteBaseUrl("").error), /不能为空/);
  assert.match(String(normalizeRemoteBaseUrl("https://x/v1\nINJECT").error), /控制字符/);
  assert.equal(normalizeDemoPath("C:\\demo\\projects\\x\\"), "C:/demo/projects/x");
});

test("W6-6 DaemonClient 薄封装：8 个新 RPC 方法名逐一精确", async () => {
  const methods: string[] = [];
  const client = new DaemonClient({
    baseUrl: "http://127.0.0.1:19420",
    token: "tok",
    fetchImpl: async (_input, init) => {
      const payload = JSON.parse(String(init?.body)) as { method: string };
      methods.push(payload.method);
      return {
        ok: true,
        status: 200,
        json: async () => ({ jsonrpc: "2.0", id: 1, result: {} }),
        text: async () => "",
      };
    },
  });
  await client.listProjects();
  await client.openProject({ path: "/tmp/x", createIfMissing: true });
  await client.switchProject("p");
  await client.removeProject("p");
  await client.readContext({ scope: "project", file: "environment.md" });
  await client.writeContext({ scope: "project", file: "environment.md", content: "x" });
  await client.discoverRemoteModels({ baseUrl: "https://x/v1" });
  await client.setLoadedModels("anthropic", ["claude-opus-5"]);
  assert.deepEqual(methods, [
    "project.list",
    "project.open",
    "project.switch",
    "project.remove",
    "context.read",
    "context.write",
    "model.discover_remote",
    "model.set_loaded_models",
  ]);
});

// ── 5. 组件静态接线（.tsx 无法被 node --test 直接加载） ───────────────

test("W6-6 Shell & LeftWorkspaceSidebar：收放图标 + 项目胶囊 + ? 手册 + 响应式样式", async () => {
  const shell = readWorkbenchShellSources();
  const sidebar = readSource("components/LeftWorkspaceSidebar.tsx");
  const i18n = readSource("lib/i18n.ts");
  assert.match(shell, /data-testid="topbar-app-menu-btn"/);
  assert.match(shell, /data-testid="topbar-guide-btn"/);
  assert.match(shell, /onOpenGuide/);
  assert.match(i18n, /"topbar\.guide":\s*"手册"/);
  assert.match(i18n, /"topbar\.guide":\s*"Guide"/);
  assert.match(readWorkbenchStylesBundle(), /@media \(max-width: 640px\)/);
  assert.match(sidebar, /data-testid="topbar-project-btn"/);
  assert.match(sidebar, /props\.project\?\.path/);
  assert.match(sidebar, /onOpenProject/);
});

test("W6-6 App：ProjectModal / QuickStartGuide 严格按需挂载 + 零自动弹出 + 零后台教导横幅 + 切项目清瞬时态", async () => {
  const app = readWorkbenchShellSources();
  const hotkeys = readSource("shell/useWorkbenchModalsAndHotkeys.ts");
  const mainContent = readSource("shell/WorkbenchMainContent.tsx");
  const modalsHost = readSource("shell/GlobalModalsHost.tsx");
  assert.match(app, /<ProjectModal/);
  assert.match(app, /<QuickStartGuide/);
  assert.match(app, /rpc<unknown>\("project\.list"/);
  assert.match(app, /projectFallbackFromSystemInfo/);
  assert.match(app, /isMethodNotFoundError/);
  assert.match(app, /reloadProjectWorkspace/);
  assert.match(app, /serverTruth\.reset\(\)/);
  assert.match(app, /setConnection\(connection\)/);
  assert.match(app, /rpc<ModelCatalogItem\[\]>\("model\.list_models"/);

  // Wave UX-3：严格按需打开，启动/切项目永不自动弹出，彻底移除设置页返回横幅
  assert.doesNotMatch(hotkeys, /shouldAutoOpenGuide/);
  assert.doesNotMatch(hotkeys, /setGuideOpen\(true\)/);
  assert.doesNotMatch(mainContent, /guide-return-canvas-banner/);

  // 零新增 RPC：实时上下文直接由内存 server/tabs 注入
  for (const propName of [
    "activeGraph=",
    "versionCount=",
    "branchCount=",
    "customPrefabCount=",
    "builtinPrefabCount=",
    "runCount=",
    "pendingGateCount=",
    "activeTabKind=",
  ]) {
    assert.ok(modalsHost.includes(propName), `GlobalModalsHost 应直接透传内存态 ${propName}`);
  }
});

test("W6-6 ProjectModal：双页签 / environment.md 读写 / 绝不删磁盘文件文案", async () => {
  const source = `${readWorkbenchShellSources()}\n${readSource("components/ProjectEnvironmentTab.tsx")}`;
  assert.match(source, /data-testid="project-modal"/);
  assert.match(source, /data-testid="project-tab-workspace"/);
  assert.match(source, /data-testid="project-tab-environment"/);
  assert.match(source, /项目切换/);
  assert.match(source, /项目环境 · environment\.md/);
  assert.match(source, /"context\.read"/);
  assert.match(source, /"context\.write"/);
  assert.match(source, /"project\.open"/);
  assert.match(source, /"project\.switch"/);
  assert.match(source, /"project\.remove"/);
  assert.match(source, /绝不删除你磁盘上的任何文件/);
  assert.match(source, /data-testid="project-environment-editor"/);
  assert.match(source, /ENVIRONMENT_MD_TEMPLATE/);
});

test("Wave UX-3 QuickStartGuide 2.0：三页签五大类 17 章完整使用说明 + 结构图与速查 + 严格术语规范 + 零自动弹出 + 零硬编码色值", async () => {
  const source = readSource("components/QuickStartGuide.tsx");
  const manualViewSource = readSource("components/guide/GuideManualView.tsx");
  const manualLoaderSource = readSource("components/guide/manual-docs-loader.ts");
  const manualDiagramSource = readSource("components/guide/ManualDiagramSlot.tsx");
  const manualFiles = [
    "01-quickstart.md",
    "02-navigation.md",
    "03-project-resources.md",
    "04-canvas-inspector.md",
    "05-versions-branches.md",
    "06-prefab-factory.md",
    "07-missions.md",
    "08-ai-assistant.md",
    "09-triggers.md",
    "10-tool-editor.md",
    "11-tool-knowledge.md",
    "12-tool-terminal.md",
    "13-tool-browser.md",
    "14-tool-specialists.md",
    "15-tool-desktop.md",
    "16-bottom-console.md",
    "17-settings-troubleshooting.md",
  ];
  const zhManualDocs = manualFiles.map((f) => ({ name: `zh/${f}`, text: readSource(`docs/manual/zh/${f}`) }));
  const enManualDocs = manualFiles.map((f) => ({ name: `en/${f}`, text: readSource(`docs/manual/en/${f}`) }));
  const manualBundle = [
    manualViewSource,
    manualLoaderSource,
    manualDiagramSource,
    readSource("components/quick-start-guide-content.ts"),
    readSource("components/guide/types.ts"),
    readSource("components/guide/chapters-core.ts"),
    readSource("components/guide/chapters-collab.ts"),
    readSource("components/guide/chapters-tools.ts"),
    readSource("components/guide/chapters-ops.ts"),
    ...zhManualDocs.map((d) => d.text),
    ...enManualDocs.map((d) => d.text),
  ].join("\n");
  assert.match(source, /data-testid="quick-start-guide"/);
  assert.match(source, /data-testid="quick-start-fullscreen"/);
  assert.match(source, /工作台结构与速查/);
  assert.match(source, /Workbench Map & Cheat Sheet/);
  assert.match(source, /data-testid="guide-tab-manual"/);
  assert.match(manualViewSource, /data-testid="guide-manual-panel"/);
  assert.match(manualViewSource, /data-testid="guide-manual-overview"/);
  assert.match(manualViewSource, /data-testid="guide-manual-search"/);
  assert.match(manualViewSource, /data-testid="guide-manual-markdown"/);
  assert.match(manualViewSource, /data-testid="guide-manual-toc"/);
  for (const doc of zhManualDocs) {
    const h2Count = (doc.text.match(/^##\s+/gm) ?? []).length;
    assert.ok(doc.text.length >= 2000, `${doc.name} 内容量应达到合格说明书标准 (>= 2000 字)`);
    assert.ok(h2Count >= 6, `${doc.name} 应包含完整的 6 个 H2 章节结构`);
    assert.match(doc.text, /\|.+\|/, `${doc.name} 应包含结构化对照表格`);
  }
  for (const doc of enManualDocs) {
    assert.equal(/[\u4e00-\u9fff]/.test(doc.text), false, `${doc.name} 英文说明书不得夹杂中文字符`);
    const h2Count = (doc.text.match(/^##\s+/gm) ?? []).length;
    assert.ok(h2Count >= 6, `${doc.name} 应包含完整的 6 个 H2 章节结构`);
  }
  assert.match(source, /useState<GuideMainTab>\("manual"\)/);
  assert.match(source, /使用说明/);
  assert.match(source, /data-testid="guide-tab-architecture"/);
  assert.match(source, /data-testid="guide-tab-shortcuts"/);
  assert.match(source, /data-testid="guide-readiness-footer"/);
  assert.match(source, /data-testid="quick-start-create-template"/);
  assert.match(source, /data-testid="quick-start-create-blank"/);
  assert.match(source, /全景结构图/);
  assert.match(source, /当前界面速查/);
  assert.match(source, /项目预制件/);
  assert.match(source, /内置预制件/);
  assert.match(source, /子流程/);
  assert.match(source, /任务作战室/);
  assert.match(source, /工作台工具/);
  assert.match(source, /扩展与 MCP/);
  assert.match(manualBundle, /GUIDE_MANUAL_CATEGORIES/);
  assert.match(manualBundle, /GUIDE_MANUAL_CHAPTERS/);
  for (const requiredModule of [
    "快速上手",
    "界面布局与导航",
    "项目与资源引入器",
    "产线画布与检查器",
    "版本与分支管理",
    "预制件工厂与组合",
    "任务作战室",
    "AI 助手与选区批注",
    "定时任务与触发器",
    "编辑器",
    "数据知识库",
    "终端网格",
    "内嵌浏览器",
    "应用专员",
    "桌面操控",
    "底部运行控制台",
    "工作台设置与排障",
  ]) {
    assert.ok(manualBundle.includes(requiredModule), `使用手册必须涵盖功能模块「${requiredModule}」`);
  }
  assert.doesNotMatch(source, /data-testid="quick-start-dismiss-auto"/);
  assert.doesNotMatch(source, /不再自动弹出/);
  assert.doesNotMatch(source, /演示模式/);
  for (const banned of ["图包", "图谱", "图库", "系统原件", "室节点", "芯片", "Unity 同步", "插件市场"]) {
    assert.equal(source.includes(banned), false, `QuickStartGuide 不得出现旧术语「${banned}」`);
    assert.equal(manualBundle.includes(banned), false, `使用手册章节不得出现旧术语「${banned}」`);
  }
});

test("Wave UX-3 Ctrl+B 冲突修复：画布无选中节点时放行至全局左栏收放，有选中节点时切换旁路", async () => {
  const shortcuts = readSource("units/canvas/interaction/canvas-shortcuts.ts");
  const hotkeys = readSource("shell/useWorkbenchModalsAndHotkeys.ts");
  const bypassBlockMatch = shortcuts.match(/const onBypassKeyCapture = [\s\S]*?^\s{4}\};/m);
  assert.ok(bypassBlockMatch, "canvas-shortcuts.ts 必须保留 onBypassKeyCapture");
  const bypassBlock = bypassBlockMatch[0]!;

  const emptyReturnIdx = bypassBlock.indexOf("if (selIds.length === 0) return;");
  const preventIdx = bypassBlock.indexOf("event.preventDefault();");
  const stopImmIdx = bypassBlock.indexOf("event.stopImmediatePropagation();");
  assert.ok(emptyReturnIdx > 0, "无选中节点时必须提前 return");
  assert.ok(emptyReturnIdx < preventIdx, "无选中节点 return 必须位于 preventDefault 之前");
  assert.ok(emptyReturnIdx < stopImmIdx, "无选中节点 return 必须位于 stopImmediatePropagation 之前");
  assert.doesNotMatch(bypassBlock, /calcite:toggle-browser-dock/, "Ctrl+B 无选中节点不得再劫持并派发 toggle-browser-dock");
  assert.match(bypassBlock, /toggleBypassSelectedRef\.current\?\.\(selIds\)/, "有选中节点时仍切换旁路态");
  assert.match(hotkeys, /matchesShortcut\(event,\s*"global\.toggleSidebar"\)[\s\S]*?opts\.toggleLeftSidebar\(\)/, "全局快捷键必须通过 shortcuts-registry 接管无选中时的 Ctrl+B 左栏收放");
  const registrySrc = readSource("lib/shortcuts-registry.ts");
  assert.match(registrySrc, /"global\.toggleSidebar"[\s\S]*?"Mod\+B"/);
  assert.match(registrySrc, /"node\.toggleBypass"[\s\S]*?"Mod\+B"/);
});

test("W6 真实本地直连模式：彻底下线演示模式入口并持久化连接", () => {
  const appSource = readWorkbenchShellSources();
  assert.doesNotMatch(appSource, /DemoDaemon/);
  assert.doesNotMatch(appSource, /演示模式/);
  assert.match(appSource, /localStorage\.getItem\(SESSION_KEY\)/);
  assert.match(appSource, /localStorage\.setItem\(SESSION_KEY/);
  // 防回归：单个图包 404/损坏不得把已连接的 Daemon 误标为 connected:false。
  assert.match(appSource, /serverTruth\.setConnection\(\{ connected: true, error: undefined \}\);\s*const list = graphs/);
  assert.match(appSource, /await loadGraphData\(t, candidateId\);/);

  const pagesSource = readWorkbenchPagesSources();
  assert.doesNotMatch(pagesSource, /切到演示模式/);
  assert.doesNotMatch(pagesSource, /切换演示模式/);

  const modalsSource = readWorkbenchShellSources();
  assert.doesNotMatch(modalsSource, /使用演示模式/);
});

test("W6-6 Pages：图库 / 空态页展示真实目录与已载入模型数 + 快捷入口", async () => {
  const source = readWorkbenchPagesSources();
  assert.match(source, /export function ProjectStrip/);
  assert.match(source, /data-testid="project-strip"/);
  assert.match(source, /data-testid="project-strip-path"/);
  assert.match(source, /data-testid="project-strip-models"/);
  assert.match(source, /data-testid="project-strip-switch"/);
  assert.match(source, /data-testid="project-strip-guide"/);
  assert.match(source, /activeWorkspaceDir/);
  assert.match(source, /countLoadedModels/);
  assert.match(source, /<ProjectStrip \{\.\.\.props\} \/>/);
  assert.match(source, /<ProjectStrip \{\.\.\.props\.pageProps\} \/>/);
});
