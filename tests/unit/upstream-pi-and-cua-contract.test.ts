/**
 * 上游依赖分层契约、Pi 模型列表/适配与 CUA Driver 集成守卫测试（零外网、秒级执行）。
 *
 * 目的：当高频跟进上游（如 `@earendil-works/pi-coding-agent` / `@earendil-works/pi-ai`、`cua-driver`）
 * 时，10 秒内暴露以下 4 类破坏性漂移：
 * 1. 新引入外部包未归入 `scripts/upstream-manifest.mjs` 三层清单，或子包绕过 `pnpm catalog:` 造成版本分裂；
 * 2. Pi 核心公开导出或桌面打包依赖的内部路径（`image-resize.js` / `image-resize-worker.js` / `photon_rs_bg.wasm`）失效；
 * 3. Pi 内置模型目录 / 线协议 / 重点厂商 / OAuth / `CalciteModelService` / `classifyModelCatalog` 适配退化；
 * 4. `cua-driver` 窗口探测契约与 `ResourceLoader` 静态装载器契约回归。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { classifyModelCatalog } from "@calcite/contract";
import { CalciteModelService } from "@calcite/node-agent";
import { FEATURED_PROVIDERS } from "../../packages/node-agent/src/models-and-network/provider-catalog-helpers.ts";
import { GEMINI_ACCOUNT_PROVIDER_ID } from "../../packages/node-agent/src/gemini-account-provider.ts";
import { buildStaticResourceLoader } from "../../packages/node-agent/src/app-specialist/cua-runner.ts";
import {
  UPSTREAM_REGISTRY,
  collectWorkspaceDependencies,
  findUpstreamEntryForPackage,
  readCatalogVersions,
  resolveRepoRoot,
} from "../../scripts/upstream-manifest.mjs";

const REPO_ROOT = resolveRepoRoot();

test("上游分层清单：全部工作区外部依赖 100% 分类且 Pi / TypeBox 经由 pnpm catalog 统一收口", () => {
  const { catalog, dependencies } = collectWorkspaceDependencies(REPO_ROOT);

  // 1. 确认所有外部依赖均已归入 Tier 1 / Tier 2 / Tier 3，防止隐形重依赖漏管
  const untracked = [...dependencies.keys()].filter((name) => !findUpstreamEntryForPackage(name));
  assert.deepEqual(
    untracked,
    [],
    `发现未纳入 scripts/upstream-manifest.mjs 分层清单的外部依赖：${untracked.join(", ")}`,
  );

  // 2. 确认三层均有明确登记，且重依赖（pi / cua-driver / electron / node-pty）与稳定冻结（xterm）分级正确
  const byId = new Map(UPSTREAM_REGISTRY.map((e) => [e.id, e]));
  assert.equal(byId.get("pi-coding-agent")?.tier, "heavy-active");
  assert.equal(byId.get("pi-ai")?.tier, "heavy-active");
  assert.equal(byId.get("cua-driver")?.tier, "heavy-active");
  assert.equal(byId.get("electron")?.tier, "heavy-active");
  assert.equal(byId.get("node-pty")?.tier, "heavy-active");
  assert.equal(byId.get("xterm")?.tier, "stable-frozen", "终端前端已自研封装，应归类为 Tier 3 稳定维持");

  // 3. 确认 Pi 与 TypeBox 统一通过 pnpm-workspace.yaml catalog 收口，避免多包版本漂移
  assert.ok(catalog["@earendil-works/pi-coding-agent"], "pnpm-workspace.yaml catalog 必须声明 @earendil-works/pi-coding-agent");
  assert.ok(catalog["@earendil-works/pi-ai"], "pnpm-workspace.yaml catalog 必须声明 @earendil-works/pi-ai");
  assert.equal(
    catalog["@earendil-works/pi-coding-agent"],
    catalog["@earendil-works/pi-ai"],
    "pi-coding-agent 与 pi-ai 在 catalog 中必须保持同版本",
  );
  for (const catalogPkg of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "typebox"]) {
    const rec = dependencies.get(catalogPkg);
    assert.ok(rec, `依赖 ${catalogPkg} 必须存在`);
    assert.deepEqual(
      [...rec.specs],
      ["catalog:"],
      `${catalogPkg} 在所有工作区 package.json 中必须统一使用 "catalog:"，当前发现：${[...rec.specs].join(", ")}`,
    );
  }
});

test("Pi SDK 公开导出与桌面打包内部路径健康度契约", async () => {
  const piPkgJson = realpathSync(
    join(REPO_ROOT, "packages", "node-agent", "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
  );
  const piRoot = dirname(piPkgJson);
  const piAiEntry = realpathSync(
    join(REPO_ROOT, "packages", "node-agent", "node_modules", "@earendil-works", "pi-ai", "dist", "index.js"),
  );
  const piMod = await import(pathToFileURL(join(piRoot, "dist", "index.js")).href);
  const piAiMod = await import(pathToFileURL(piAiEntry).href);

  // 核心运行时导出（被 node-agent / copilot / app-specialist 直接依赖）
  for (const symbol of ["createAgentSession", "createExtensionRuntime", "SessionManager", "ModelRuntime", "defineTool"]) {
    assert.equal(typeof piMod[symbol], "function", `@earendil-works/pi-coding-agent 必须导出函数 ${symbol}`);
  }
  assert.equal(
    typeof piAiMod.createAssistantMessageEventStream,
    "function",
    "@earendil-works/pi-ai 必须导出 createAssistantMessageEventStream（gemini-account-provider 依赖）",
  );

  // 桌面打包补丁依赖的内部路径探针（esbuild-pi-compat.mjs + apps/desktop/scripts/build.mjs）
  const imageResizePath = join(piRoot, "dist", "utils", "image-resize.js");
  const workerPath = join(piRoot, "dist", "utils", "image-resize-worker.js");
  const pkgMgrPath = join(piRoot, "dist", "core", "package-manager.js");
  assert.equal(existsSync(imageResizePath), true, "缺少 dist/utils/image-resize.js（asarWorkerUrlPlugin 依赖）");
  assert.match(readFileSync(imageResizePath, "utf8"), /image-resize-worker/, "image-resize.js 不再包含 image-resize-worker 引用，需检查 asarWorkerUrlPlugin");
  assert.equal(existsSync(workerPath), true, "缺少 dist/utils/image-resize-worker.js（桌面 Worker 线程打包依赖）");
  assert.equal(existsSync(pkgMgrPath), true, "缺少 dist/core/package-manager.js（node20GlobCompatPlugin 依赖）");

  const req = createRequire(piPkgJson);
  const photonWasm = req.resolve("@silvia-odwyer/photon-node/photon_rs_bg.wasm");
  assert.equal(existsSync(photonWasm), true, "缺少 photon_rs_bg.wasm（图片缩放 WASM 资产）");

  // 静态 ResourceLoader 契约仍兼容 app-specialist/cua-runner
  const loader = buildStaticResourceLoader("test prompt");
  assert.equal(loader.getSystemPrompt(), "test prompt");
  assert.equal(Array.isArray(loader.getExtensions().extensions), true);
});

test("Pi 模型列表、线协议、自动分类与 CalciteModelService 适配契约", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "calcite-pi-model-contract-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const svc = await CalciteModelService.create({
    agentDir: scratch,
    installGlobalFetch: false,
  });

  const providers = await svc.listProviders();
  assert.ok(providers.length >= 30, `内置厂商数量异常偏少：${providers.length}（预期 >= 30）`);

  const providerById = new Map(providers.map((p) => [p.id, p]));
  for (const featuredId of FEATURED_PROVIDERS) {
    const entry = providerById.get(featuredId);
    assert.ok(entry, `重点厂商 ${featuredId} 必须在 CalciteModelService 中可见（含原生 ${GEMINI_ACCOUNT_PROVIDER_ID}）`);
    assert.ok(entry.modelCount >= 1, `重点厂商 ${featuredId} 模型数必须 >= 1，实际 ${entry.modelCount}`);
  }

  // 全量内置模型经唯一分类器 classifyModelCatalog 运行无异常，且重点厂商均有可推荐模型
  const allModels = await svc.listModels(undefined, false);
  assert.ok(allModels.length >= 1000, `内置模型总数异常偏少：${allModels.length}（预期 >= 1000）`);
  const classified = classifyModelCatalog(
    allModels.map((m) => ({
      providerId: m.providerId,
      id: m.id,
      name: m.name,
      reasoning: m.reasoning,
      contextWindow: m.contextWindow,
      cost: m.cost,
      input: m.input,
    })),
  );
  assert.equal(classified.length, allModels.length);
  for (const featuredId of ["anthropic", "openai", "google", "deepseek", GEMINI_ACCOUNT_PROVIDER_ID]) {
    const hasCurrentOrRec = classified.some(
      (item) =>
        item.providerId === featuredId &&
        item.classification.modality === "chat" &&
        (item.classification.status === "recommended" || item.classification.status === "current"),
    );
    assert.equal(hasCurrentOrRec, true, `重点厂商 ${featuredId} 经 classifyModelCatalog 后至少应有 1 个 recommended/current 对话模型`);
  }

  // 验证自定义 Provider 注册与运行时代理包装兼容当前 Pi ModelRuntime
  await svc.upsertCustomProvider({
    providerId: "contract-custom",
    name: "Contract Custom",
    baseUrl: "https://example.invalid/v1",
    api: "openai-completions",
    models: [{ id: "contract-model-1", name: "Contract Model 1", reasoning: true }],
  });
  const customModels = await svc.listModels("contract-custom", false);
  assert.equal(customModels.length, 1);
  assert.equal(customModels[0]?.id, "contract-model-1");

  // 验证模型目录基线文件与当前已安装 Pi 版本保持对齐
  const baselinePath = join(REPO_ROOT, "docs", "pi-model-catalog-baseline.json");
  assert.equal(existsSync(baselinePath), true, "缺少 docs/pi-model-catalog-baseline.json（请运行 node scripts/check-upstreams.mjs --offline --update-baseline）");
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as {
    piVersion: string;
    totalProviders: number;
    totalModels: number;
    apis: string[];
  };
  const catalog = readCatalogVersions(REPO_ROOT);
  assert.equal(
    baseline.piVersion,
    catalog["@earendil-works/pi-coding-agent"],
    `模型基线版本 (${baseline.piVersion}) 与 catalog 锁定 Pi 版本 (${catalog["@earendil-works/pi-coding-agent"]}) 不一致，升级 Pi 后请先核查 diff 再运行 --update-baseline`,
  );
  assert.ok(baseline.totalProviders >= 30 && baseline.totalModels >= 1000 && baseline.apis.length >= 5);
});

test("CUA Driver 与终端/协议上游接线静态契约", () => {
  const cuaRunnerSrc = readFileSync(join(REPO_ROOT, "packages", "node-agent", "src", "app-specialist", "cua-runner.ts"), "utf8");
  const sysCapsSrc = readFileSync(join(REPO_ROOT, "apps", "daemon", "src", "system-capabilities.ts"), "utf8");
  assert.match(cuaRunnerSrc, /window_id/, "cua-runner 必须保持对 cua-driver window_id 格式的兼容解析");
  assert.match(sysCapsSrc, /cua-driver/, "system-capabilities 必须保持 cua-driver 二进制探测与 MCP 登记");
});
