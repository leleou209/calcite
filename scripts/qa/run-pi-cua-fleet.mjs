#!/usr/bin/env node
/**
 * 方解石（Calcite v2）复数实例 Electron + cua-driver + 并发黑盒 Pi CLI Agent 实机全功能测 Bug 编排引擎
 *
 * 架构特性：
 * 1. 启动 1 个共享确定性 `FaultStubServer`（OpenAI SSE 兼容桩，零外部 LLM 费用，零宿主机密钥泄露）；
 * 2. 并发拉起 4 个完全隔离的真实 Calcite Electron 桌面实例（`--instance`、`--workspace`、
 *    `CALCITE_AGENT_DIR`、`--remote-debugging-port=0`），并预置差异化的真实工作区/图谱/Git/文件种子；
 * 3. 通过 `cua-driver` `list_windows` + `set_window_frame` 将 4 个 Electron 窗口分布到 4 个独立桌面区域，
 *    并预检每个实例的 `get_browser_state` 均返回 `binding_quality: "exact"` 与 `mutation_allowed: true`；
 * 4. 并发拉起 4 路纯黑盒 `pi -p --thinking high --no-session --tools read,write` CLI Agent，
 *    各自独占绑定 1 个 Electron 实例与独立 `cua-driver` MCP 会话（`pi-qa-1`..`pi-qa-4`），
 *    覆盖方解石 100% 全部 12 主页签 + 7 底栏 + 4 左栏 + 右双抽屉 + Electron 原生壳 + UX-01..UX-10；
 * 5. 每路自动落盘 `start_recording` 实机逐帧截屏与结构化 `report.md` + `bugs.json` 到
 *    `.cli-assets/qa-runs/<runId>/`；结束后强制回收全部 Electron 进程树、临时目录与 userData，0 残留。
 *
 * 用法：
 *   node scripts/qa/run-pi-cua-fleet.mjs
 *   node scripts/qa/run-pi-cua-fleet.mjs --only qa1,qa2
 *   node scripts/qa/run-pi-cua-fleet.mjs --timeout-sec 480
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { shouldStripHostEnvKey } from "../../tests/testbed/harness/daemon-sandbox.ts";
import { startFaultStubServer } from "../../tests/testbed/harness/fault-stub-server.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const DESKTOP_DIR = join(REPO_ROOT, "apps/desktop");
const ELECTRON_EXE = join(DESKTOP_DIR, "node_modules/electron/dist/electron.exe");
const PI_CLI_JS = join(
  process.env.APPDATA || join(homedir(), "AppData", "Roaming"),
  "npm",
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "bundle",
  "cli.js",
);

function parseArgs(argv) {
  let only = null;
  let timeoutSec = 540;
  let wave2 = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--only" && argv[i + 1]) {
      only = new Set(argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
    } else if (argv[i] === "--timeout-sec" && argv[i + 1]) {
      timeoutSec = Math.max(60, Number(argv[++i]) || 540);
    } else if (argv[i] === "--wave2") {
      wave2 = true;
    }
  }
  return { only, timeoutSec, wave2 };
}

function resolveUserData(instanceName) {
  const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
  return join(appData, "@calcite", `desktop-${instanceName}`);
}

function cuaCall(tool, payload = {}, extraArgs = []) {
  const res = spawnSync("cua-driver", [tool, ...extraArgs], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch { /* non-json */ }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function killPidTree(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } catch { /* ignore */ }
}

async function removeDirWithRetry(dir, attempts = 8) {
  for (let i = 0; i < attempts; i++) {
    try {
      if (!existsSync(dir)) return;
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 150 * (i + 1)));
    }
  }
}

async function rpcCall(origin, token, method, params = {}) {
  const res = await fetch(`${origin}/rpc`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ id: Math.floor(Math.random() * 1e6), method, params }),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`RPC ${method} HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || body.error) {
    throw new Error(`RPC ${method} failed: ${body?.error?.message ?? res.status}`);
  }
  return body.result;
}

function runGit(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

// ── 4 Specialized Workspace Seeders (100% Real Assets, Zero External Secrets) ──

async function seedQa1Shell(ctx) {
  const { ws, origin, token, extraDirs } = ctx;
  writeFileSync(join(ws, "README.md"), "# QA1 Shell & Project Workspace\n\nPrimary project for Shell/Gallery/Versions/Appearance testing.\n", "utf8");
  writeFileSync(join(ws, "environment.md"), "# Environment Notes\n\nInitial QA1 environment.\n", "utf8");

  // Secondary project folder for ProjectModal switch testing
  const betaDir = join(ctx.tmpRoot, "project-beta");
  mkdirSync(betaDir, { recursive: true });
  writeFileSync(join(betaDir, "README.md"), "# Project Beta\n\nSecondary isolated project.\n", "utf8");
  writeFileSync(join(betaDir, "environment.md"), "# Beta Environment\n", "utf8");
  extraDirs.betaProjectDir = betaDir;

  // Seed 2 graphs (one main with a completed run so branch.fork works, one disposable for CRUD/delete test)
  await rpcCall(origin, token, "workspace.create_graph", {
    graphId: "qa1-main-flow",
    name: "QA1 主产线",
    description: "用于版本快照、分支管理与工作台导航实测",
    template: "blank",
  });
  const loaded = await rpcCall(origin, token, "graph.load", { graphId: "qa1-main-flow" });
  const v = loaded?.topology?.version ?? 1;
  await rpcCall(origin, token, "graph.apply", {
    graphId: "qa1-main-flow",
    baseVersion: v,
    idempotencyKey: `qa1-seed-${Date.now()}`,
    commitMode: "snapshot",
    message: "Seed QA1 main flow",
    ops: [
      { op: "instantiate_prefab", uid: "q1_src", prefabId: "builtin:source-task", overrides: { label: "任务源", source: { defaultContent: "QA1_PAYLOAD" } } },
      { op: "instantiate_prefab", uid: "q1_script", prefabId: "builtin:script-test", overrides: { label: "脚本步骤", script: { command: `node -e "console.log('QA1_RUN_OK')"`, testFramework: "exit_code", timeoutMs: 20_000 } } },
      { op: "add_edge", edge: { id: "e_q1", from: "q1_src", to: "q1_script", kind: "required", enabled: true } },
    ],
  });
  await rpcCall(origin, token, "graph.save_layout", {
    graphId: "qa1-main-flow",
    layout: { schemaVersion: 1, graphId: "qa1-main-flow", nodes: { q1_src: { x: 100, y: 180, width: 240, height: 140 }, q1_script: { x: 420, y: 180, width: 260, height: 150 } } },
  });
  await rpcCall(origin, token, "workspace.create_graph", {
    graphId: "qa1-disposable",
    name: "QA1 待删测试图",
    description: "用于图库搜索、重命名、克隆与删除确认测试",
    template: "blank",
  });
  // Complete 1 run so archive exists for branch fork testing too
  const runRes = await rpcCall(origin, token, "run.start", { graphId: "qa1-main-flow", goal: "QA1 archive seed run" });
  if (runRes?.runId) {
    const dl = Date.now() + 15_000;
    while (Date.now() < dl) {
      const rv = await rpcCall(origin, token, "run.view", { runId: runRes.runId });
      if (/^(completed|complete|done|succeeded|failed)$/i.test(String(rv?.status ?? ""))) break;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

async function seedQa2Canvas(ctx) {
  const { origin, token } = ctx;
  // 1. 2-step deterministic script pipeline
  await rpcCall(origin, token, "workspace.create_graph", {
    graphId: "qa2-pipeline",
    name: "QA2 调试与室节点主产线",
    description: "双步脚本流，覆盖画布编排、断点、Mock Pin、室节点嵌套、聚焦工作室与底栏7页签",
    template: "blank",
  });
  let loaded = await rpcCall(origin, token, "graph.load", { graphId: "qa2-pipeline" });
  await rpcCall(origin, token, "graph.apply", {
    graphId: "qa2-pipeline",
    baseVersion: loaded?.topology?.version ?? 1,
    idempotencyKey: `qa2-p1-${Date.now()}`,
    commitMode: "snapshot",
    message: "Seed QA2 2-step script pipeline",
    ops: [
      { op: "instantiate_prefab", uid: "n_src", prefabId: "builtin:source-task", overrides: { label: "输入任务", source: { defaultContent: "QA2_UPSTREAM_DATA" } } },
      { op: "instantiate_prefab", uid: "n_step1", prefabId: "builtin:script-test", overrides: { label: "步骤一脚本", script: { command: `node -e "setTimeout(()=>{console.log('QA2_STEP1_OK');process.exit(0);},500)"`, testFramework: "exit_code", timeoutMs: 25_000 } } },
      { op: "instantiate_prefab", uid: "n_step2", prefabId: "builtin:script-test", overrides: { label: "步骤二脚本", script: { command: `node -e "setTimeout(()=>{console.log('QA2_STEP2_OK');process.exit(0);},500)"`, testFramework: "exit_code", timeoutMs: 25_000 } } },
      { op: "instantiate_prefab", uid: "n_sink", prefabId: "builtin:sink-artifact", overrides: { label: "最终交付", sink: { outputPath: "qa2-result.md", format: "markdown" } } },
      { op: "add_edge", edge: { id: "e_1", from: "n_src", to: "n_step1", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e_2", from: "n_step1", to: "n_step2", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e_3", from: "n_step2", to: "n_sink", kind: "required", enabled: true } },
    ],
  });
  await rpcCall(origin, token, "graph.save_layout", {
    graphId: "qa2-pipeline",
    layout: {
      schemaVersion: 1,
      graphId: "qa2-pipeline",
      nodes: {
        n_src: { x: 60, y: 220, width: 240, height: 140 },
        n_step1: { x: 360, y: 220, width: 250, height: 150 },
        n_step2: { x: 680, y: 220, width: 250, height: 150 },
        n_sink: { x: 1000, y: 220, width: 240, height: 140 },
      },
    },
  });

  // 2. Unconfigured LLM graph (for UX-07 failure banner testing)
  await rpcCall(origin, token, "workspace.create_graph", {
    graphId: "qa2-no-model-llm",
    name: "QA2 无模型报错验证图",
    description: "无模型配置下直接运行，检验故障横幅可读性与恢复引导",
    template: "blank",
  });
  loaded = await rpcCall(origin, token, "graph.load", { graphId: "qa2-no-model-llm" });
  await rpcCall(origin, token, "graph.apply", {
    graphId: "qa2-no-model-llm",
    baseVersion: loaded?.topology?.version ?? 1,
    idempotencyKey: `qa2-p2-${Date.now()}`,
    commitMode: "snapshot",
    message: "Seed unconfigured LLM graph",
    ops: [
      { op: "instantiate_prefab", uid: "lm_src", prefabId: "builtin:source-task", overrides: { label: "提示输入", source: { defaultContent: "请总结" } } },
      { op: "instantiate_prefab", uid: "lm_step", prefabId: "builtin:agent-llm-step", overrides: { label: "未配模型步骤" } },
      { op: "add_edge", edge: { id: "e_lm", from: "lm_src", to: "lm_step", kind: "required", enabled: true } },
    ],
  });
  await rpcCall(origin, token, "graph.save_layout", {
    graphId: "qa2-no-model-llm",
    layout: { schemaVersion: 1, graphId: "qa2-no-model-llm", nodes: { lm_src: { x: 80, y: 200, width: 240, height: 140 }, lm_step: { x: 400, y: 200, width: 260, height: 160 } } },
  });

  // 3. HITL approval gate graph
  await rpcCall(origin, token, "workspace.create_graph", {
    graphId: "qa2-hitl-gate",
    name: "QA2 人工审批闸门图",
    description: "检验运行暂停等待人工审批 → 批准后完整跑通",
    template: "blank",
  });
  loaded = await rpcCall(origin, token, "graph.load", { graphId: "qa2-hitl-gate" });
  await rpcCall(origin, token, "graph.apply", {
    graphId: "qa2-hitl-gate",
    baseVersion: loaded?.topology?.version ?? 1,
    idempotencyKey: `qa2-p3-${Date.now()}`,
    commitMode: "snapshot",
    message: "Seed HITL approval graph",
    ops: [
      { op: "instantiate_prefab", uid: "hg_src", prefabId: "builtin:source-task", overrides: { label: "待审资料", source: { defaultContent: "QA2_APPROVAL_ITEM" } } },
      { op: "instantiate_prefab", uid: "hg_gate", prefabId: "builtin:gate-approve", overrides: { label: "人工审核闸门" } },
      { op: "instantiate_prefab", uid: "hg_sink", prefabId: "builtin:sink-artifact", overrides: { label: "审核归档", sink: { outputPath: "qa2-approved.md", format: "markdown" } } },
      { op: "add_edge", edge: { id: "e_hg1", from: "hg_src", to: "hg_gate", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e_hg2", from: "hg_gate", to: "hg_sink", kind: "required", enabled: true } },
    ],
  });
  await rpcCall(origin, token, "graph.save_layout", {
    graphId: "qa2-hitl-gate",
    layout: {
      schemaVersion: 1,
      graphId: "qa2-hitl-gate",
      nodes: {
        hg_src: { x: 80, y: 200, width: 240, height: 140 },
        hg_gate: { x: 380, y: 200, width: 260, height: 150 },
        hg_sink: { x: 700, y: 200, width: 240, height: 140 },
      },
    },
  });
}

async function seedQa3Ide(ctx) {
  const { ws, origin, token } = ctx;
  mkdirSync(join(ws, "docs"), { recursive: true });
  mkdirSync(join(ws, "src"), { recursive: true });
  mkdirSync(join(ws, "data"), { recursive: true });
  mkdirSync(join(ws, "assets"), { recursive: true });
  mkdirSync(join(ws, "boards"), { recursive: true });

  writeFileSync(join(ws, "docs", "notes.md"), "# 产品设计笔记\n\n第一段正文用于测试光标处插入标题。\n\n## 背景\n\n第二段正文内容。\n", "utf8");
  writeFileSync(join(ws, "src", "app.ts"), "export interface UserItem {\n  id: number;\n  name: string;\n}\n\nexport function formatUser(u: UserItem): string {\n  return `${u.id}:${u.name}`;\n}\n", "utf8");
  writeFileSync(join(ws, "src", "search-target.ts"), 'export const SEARCH_NEEDLE = "FIND_ME_ALPHA";\nexport const SECOND_LINE = "FIND_ME_ALPHA_2";\n', "utf8");
  writeFileSync(join(ws, "data", "config.json"), '{"project":"calcite-qa3","version":2,"flags":{"strict":true,"retries":3}}', "utf8");
  writeFileSync(join(ws, "data", "metrics.csv"), "id,metric,value,status\n1,latency_ms,42,ok\n2,throughput,128,ok\n3,errors,0,clean\n", "utf8");
  writeFileSync(join(ws, "assets", "diagram.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="220" height="120"><rect width="220" height="120" rx="12" fill="#2563eb"/><text x="24" y="68" fill="#fff" font-size="20">Calcite SVG</text></svg>', "utf8");
  writeFileSync(join(ws, "assets", "preview.html"), "<!doctype html><html><body><h1>Calcite HTML Preview</h1><p>Sandboxed live preview.</p></body></html>", "utf8");
  writeFileSync(join(ws, "boards", "arch.excalidraw"), JSON.stringify({ type: "excalidraw", version: 2, source: "calcite-qa3", elements: [], appState: {} }, null, 2), "utf8");

  // Initialize real Git repository with committed history + working tree changes + 2nd branch
  runGit(ws, ["init", "-b", "main"]);
  runGit(ws, ["config", "user.name", "Calcite QA"]);
  runGit(ws, ["config", "user.email", "qa@calcite.local"]);
  runGit(ws, ["add", "."]);
  runGit(ws, ["commit", "-m", "feat: initial qa3 workspace files"]);
  runGit(ws, ["checkout", "-b", "feature/qa-demo"]);
  runGit(ws, ["checkout", "main"]);
  writeFileSync(join(ws, "src", "app.ts"), "export interface UserItem {\n  id: number;\n  name: string;\n  role?: string;\n}\n\nexport function formatUser(u: UserItem): string {\n  return `${u.id}:${u.name}`;\n}\n", "utf8");
  writeFileSync(join(ws, "docs", "untracked.md"), "# Untracked Draft\n\nPending git stage test.\n", "utf8");

  await rpcCall(origin, token, "workspace.create_graph", {
    graphId: "qa3-host",
    name: "QA3 编辑器宿主图",
    template: "blank",
  });
}

async function seedQa4AiSettings(ctx) {
  const { ws, origin, token, stub } = ctx;
  mkdirSync(join(ws, "src"), { recursive: true });
  mkdirSync(join(ws, "docs"), { recursive: true });
  writeFileSync(join(ws, "src", "context-demo.ts"), "export function calcScore(n: number): number {\n  return n * 10;\n}\n", "utf8");
  writeFileSync(join(ws, "docs", "context-doc.md"), "# Context Sync Spec\n\nUsed to verify AI Editor Context Chip sync & clear.\n", "utf8");

  // Configure local deterministic stub LLM provider so AI Assistant works end-to-end with zero external calls
  await rpcCall(origin, token, "model.upsert_custom_provider", {
    providerId: "qa-stub-openai",
    name: "QA Local Stub OpenAI",
    api: "openai-completions",
    baseUrl: `${stub.baseUrl}/v1`,
    apiKey: "qa-local-stub-key",
    models: [{ id: "stub-gpt-4o", name: "Stub GPT-4o (Local)", contextWindow: 128_000, maxTokens: 4096 }],
  });
  await rpcCall(origin, token, "model.set_defaults", {
    defaultProviderId: "qa-stub-openai",
    defaultModelId: "stub-gpt-4o",
    copilotProviderId: "qa-stub-openai",
    copilotModelId: "stub-gpt-4o",
  });

  await rpcCall(origin, token, "workspace.create_graph", {
    graphId: "qa4-ai-host",
    name: "QA4 AI与设置实测图",
    description: "供 AI 助手、触发器、治理与内置浏览器实测",
    template: "blank",
  });
}

// ── 4 Exhaustive Black-Box Pi Missions ──

function buildMissionPrompt(spec) {
  return `# 方解石（Calcite Desktop）纯黑盒实机全功能测 Bug 任务单 · ${spec.id}

你是独立的**黑盒用户体验与缺陷发现专家（${spec.name}）**。一台真实运行中的方解石 Electron 桌面客户端实例已为你启动完毕，你的唯一任务是：**通过 \`cua-driver\` MCP 像真实人类用户一样逐项实机操作所有分配到的功能，专找功能 Bug、静默失败、死胡同、校验缺失、状态不同步、UI 遮挡/错位/文案泄露、动效异常与刷新丢数据问题**。

## 一、目标实例绑定参数（严禁操作任何其它窗口！）
- **PID**: \`${spec.pid}\`
- **Window ID**: \`${spec.windowId}\`
- **Window Title**: \`${spec.title}\`
- **你的专属 CUA Session 名**: \`${spec.session}\`（每次调用接受 \`session\` 的工具都必须传这个值！）
- **内嵌本地服务地址（用于内置浏览器本地导航测试）**: \`${spec.origin}/health\`
- **你的录制存证目录**: \`${spec.recordingDir}\`
- **最终报告输出路径（必须写入）**:
  1. Markdown 详细报告：\`${spec.reportPath}\`
  2. 结构化 Bug 清单 JSON：\`${spec.bugsJsonPath}\`
${spec.extraNotes ? `- **补充环境信息**：${spec.extraNotes}` : ""}

## 二、绝对铁律（违背即无效）
1. **纯黑盒**：绝不读取任何方解石源代码或测试脚本；只用 \`cua-driver\` 观察与操控指定窗口，并用 \`write\` 写你的两份报告文件。
2. **标准 CUA 操作循环（极速高可靠）**：
   - 第 1 步：调用 \`start_recording({ output_dir: "${spec.recordingDir.replace(/\\/g, "/")}", include_accessibility_tree: false, session: "${spec.session}" })\` 开启自动截屏留证；
   - 第 2 步：调用 \`get_browser_state({ pid: ${spec.pid}, window_id: ${spec.windowId}, session: "${spec.session}" })\` 绑定窗口拿到 \`target_id\` 与 \`tab_id\`；
   - 第 3 步：高效快照策略 —— 每个大模块开始、关键视觉界面（暗色/弹窗/画布/编辑器/浏览器/设置）及发现疑似 Bug 时，调用 \`get_browser_state({ target_id, tab_id, session: "${spec.session}", snapshot_format: "semantic_v2", include_screenshot: true, screenshot_format: "jpeg", screenshot_quality: 75, max_image_dimension: 1280 })\` 审图；中间连续点击步骤可设 \`include_screenshot: false\` 加速；
   - 第 4 步：使用 \`browser_click\` / \`browser_type\` / \`browser_pointer\`（支持 \`right_click\`、\`double_click\`、\`scroll\`、\`hover\`）操作页面；若遇 \`browser_input_trust_unavailable\` 立刻改用 \`input_route: "dom_event"\`；键盘快捷键（\`Ctrl+K\` / \`Ctrl+P\` / \`Ctrl+J\` / \`Ctrl+S\` / \`Escape\` / \`F5\`）可用 \`hotkey({ pid: ${spec.pid}, keys: [...] })\` 或页面控件按钮；
   - 第 5 步：**增量落盘铁律（严防超时丢结果）**：每测完 2 项清单，**立刻**用 \`write\` 将当前阶段结果写入 \`${spec.reportPath}\` 与 \`${spec.bugsJsonPath}\`；单点卡住重试不超过 2 次，失败即记为 \`BUG\` 并立刻推进下一项！请尽量在 45-60 轮交互内高效完成全部清单并写完最终报告。
   - 第 6 步：全部清单测完后，调用 \`stop_recording({})\` 与 \`end_session({ session: "${spec.session}" })\`，最后一次完整覆写 \`${spec.reportPath}\` 与 \`${spec.bugsJsonPath}\` 并结束回复。
3. **重点对抗找 Bug 维度（UX-01 ~ UX-10）**：
   - 故意输空值/非法字符看有无字段校验（UX-03）；
   - 删除/恢复/覆盖操作看有无二次确认、点取消是否真保留（UX-02）；
   - 每个弹窗/抽屉/下钻子页看有没有清晰返回/关闭路与 \`Esc\` 关闭（UX-04）；
   - 写操作后看列表/计数/徽章是否即时刷新，不需手动刷页面（UX-05）；
   - 检查空态是否空白死板、报错是否裸露内部英文码如 \`node_failed\`/\`ENOENT\`/\`[object Object]\`（UX-06/UX-07）；
   - 检查视觉布局：按钮裁切、文字重叠、弹窗被挡、暗色刺眼白块、英文模式下残留中文（UX-08）；
   - 关键操作后执行页面刷新（\`browser_navigate\` 到当前 URL 或 \`F5\`）验证状态诚实持久化（UX-09）。
4. **绝不造假**：每个测试项必须诚实标注 \`PASS\` / \`BUG\` / \`BLOCKED\`，没测到或操作卡住就如实报，不要编造！

## 三、你的专属全覆盖实测清单（逐项执行并记录结果）
${spec.checklist}

## 四、输出格式要求（务必在结束前落盘以下两个文件）

### 1. \`${spec.bugsJsonPath}\`（严格合法 JSON 数组）
\`\`\`json
[
  {
    "id": "${spec.id}-BUG-01",
    "severity": "U0 | U1 | U2",
    "area": "模块名称",
    "uxRule": "UX-01..UX-10 或 Visual/Functional",
    "title": "一句话精准概括问题",
    "steps": ["步骤1", "步骤2"],
    "expected": "正常体验/功能预期",
    "actual": "实机观察到的真实错误/异常现象",
    "visualEvidence": "你在截图中观察到的具体视觉特征或报错文字"
  }
]
\`\`\`
（若确实 0 Bug 则写 \`[]\`，但务必认真深度实操，不要走马观花！）

### 2. \`${spec.reportPath}\`（Markdown 详细巡检报告）
包含：
- **测试覆盖总表**（逐条列出清单中每一项的 \`PASS / BUG / BLOCKED\` 与实操备注）
- **发现的 Bug 详单**（按 U0 → U1 → U2 排序，每条附复现路径、预期、实际、视觉观察）
- **整体体验评估与改进建议**（以真实用户视角给出具体、可落地的优化建议）
`;
}

const MISSIONS = [
  {
    id: "qa1",
    name: "Pi-QA-A · 壳层导航/项目/图库/版本分支/手册/外观与双语",
    workspaceName: "qa1-shell",
    model: "cc-deep-seek/deepseek-flash",
    frame: { x: 0, y: 0, width: 1440, height: 940 },
    seeder: seedQa1Shell,
    buildChecklist: (ctx) => `
1. **壳层、多标签页与左活动栏**：截屏检视顶栏与底栏；测试左上角主菜单；用 \`+\` 菜单开 3 个页签（编辑器/工厂/设置）切换并关闭 1 个；逐个点击左活动栏「项目/资源/搜索/Git」检查切换与高亮。
2. **项目管理弹窗（ProjectModal）对抗**：打开项目管理弹窗 → 测编辑并保存 \`environment.md\` → 在“打开已有目录”故意输入不存在路径 \`C:\\nonexistent_qa1_999\` 提交看字段报错与底部按钮是否被裁切（UX-03/UX-08）→ 切换到 \`${ctx.extraDirs.betaProjectDir}\` 验证隔离再切回 \`${ctx.ws}\`。
3. **新建产线（NewGraphModal）与图库 CRUD**：点新建产线 → 故意清空名称提交看校验、输入 \`bad/name*1\` 看校验 → 合法新建图包；进入版本与图库页切到图库 → 搜不存在关键词看空态与一键清空 → 对 \`QA1 待删测试图\` 测重命名与删除二次确认（先取消确认保留，再确认删除即时移除 UX-02/UX-05）。
4. **版本历史与分支管理**：打开 \`QA1 主产线\` 版本页 → 保存手动版本快照（注意检查默认标题是否有 \`undefined\` 等异常文字！）→ 切到分支页，先留空分支名点创建看校验，再创建 \`qa1-exp\` 分支、切换并检查分支对比入口。
5. **使用手册（QuickStartGuide）+ 外观暗亮 + 中英切换 CJK 泄露 + F5 持久化**：打开使用手册测 3 页签（使用说明搜索 / 全景图 / 速查）与 \`Esc\` 关闭；在设置→外观切暗色模式截屏查刺眼白块；在设置→习惯切 \`English (en-US)\` 回画布与设置截屏查残留中文；切回简体亮色并刷新页面验证持久化。
`,
  },
  {
    id: "qa2",
    name: "Pi-QA-B · 画布深度编排/室节点/检查器/调试断点与运行/底栏7页签/预制件工厂",
    workspaceName: "qa2-canvas",
    model: "cc-deep-seek/deepseek-flash",
    frame: { x: 1440, y: 0, width: 1440, height: 940 },
    seeder: seedQa2Canvas,
    buildChecklist: (ctx) => ctx.wave2 ? `
（注：前 4 项画布基础/室节点/检查器/聚焦工作室已在上轮测完，本轮专注测完后 5 项！）
1. **图健康检查 + 完整运行 + Edge Peek + Trace 抽屉**：点击画布「图谱体检」打开健康检查抽屉看评分并关闭；点击「运行」完整跑通 \`QA2 调试与室节点主产线\`；跑完点击一条连线检查「边数据偷看（Edge Peek）」卡片是否显示真实上游输出且无遮挡；点击底部悬浮条「轨迹（Trace）」抽屉检查各步输出。
2. **断点暂停/继续 + Mock 固定输出**：选中 \`步骤二脚本\` 点击「设断点」确认节点出现断点徽标 → 点「运行」验证是否在步骤二前暂停并弹出断点恢复横幅 → 点继续直到运行完成 → 清除断点；再测试「Mock 固定输出」弹窗保存与解除。
3. **全局底部控制台（GlobalBottomDock）全 7 页签 + 时间旅行**：展开底部控制台，逐一点遍全部 7 个页签（步骤输出 / 实时过程 / 耗时与费用 / 产物与证据 / 运行对比 / 人工审批 / 运行记录），截屏检查每页内容、运行记录与时间轴回放进入/退出。
4. **无模型运行故障引导（UX-07）+ 实时 HITL 人工审批闭环**：
   - 切到 \`QA2 无模型报错验证图\` 直接点「运行」→ 截屏细查报错横幅/引导文案，检查是否说人话、有无裸露 \`node_failed\`/\`ENOENT\`、有无一键去配置引导；
   - 切到 \`QA2 人工审批闸门图\` 点「运行」→ 等待弹出人工审批浮卡（或底栏人工审批页）→ 填写意见并点「批准并继续」→ 确认运行顺利完成！
5. **预制件工厂（Prefab Factory）**：打开「预制件工厂」页签 → 测试形态/分类筛选与搜索、点选内置预制件、测试「快速创建（Quick Author）」与「塑形工坊（Shape Studio）」切换及预览画布，截屏查错位或死按钮。
` : `
1. **画布主链路与节点浏览**：确认 \`QA2 调试与室节点主产线\` 的 4 个节点（输入任务 → 步骤一脚本 → 步骤二脚本 → 最终交付）正确渲染且连线清晰，截屏检视节点卡片排版。
2. **画布高频交互**：按 \`Ctrl+K\` 命令面板、\`Ctrl+F\` 节点搜索、新增分组框与便利贴、语义滤镜透镜、Fit View / 自动布局、折叠、旁路与 Undo/Redo。
3. **右侧属性检查器（Inspector）与聚焦工作室（NodeFocusStudio）**：切换检查器三页签、修改中文标题失焦同步、打开与关闭聚焦工作室。
4. **室节点（Chamber）封装、下钻、引脚与面包屑返回**：封装步骤一脚本、下钻、增删引脚、返回与 F5 持久。
5. **图健康检查与调试器（Trace / Edge Peek / 断点 / Mock Pin）**：跑通 2 步脚本流、检查 Edge Peek 与 Trace、测试断点暂停/继续与 Mock Pin。
6. **全局底部控制台（GlobalBottomDock）全 7 页签 + 时间旅行**：逐一点遍全部 7 个页签并测试回放。
7. **无模型运行故障引导（UX-07）+ HITL 人工审批 + 预制件工厂**：测试无模型运行报错、审批闸门批准跑通、预制件工厂快速创建与塑形工坊。
`,
  },
  {
    id: "qa3",
    name: "Pi-QA-C · 全矩阵IDE编辑器/资源树/富媒体与Excalidraw/Git/搜索/终端/数据知识中心",
    workspaceName: "qa3-ide",
    model: "cc-deep-seek/deepseek-flash",
    frame: { x: 0, y: 660, width: 1440, height: 940 },
    seeder: seedQa3Ide,
    buildChecklist: () => `
1. **左侧资源树 CRUD + Markdown 全模式（\`docs/notes.md\`）**：
   - 在资源树测试新建文件（先故意留空名看校验），测试删除新建的临时文件看有无二次确认（UX-02）；
   - 打开 \`docs/notes.md\`，切「富文本」光标点正文中间，开目录（TOC）点 \`+H1\`/\`+H2\` 输入文字并保存 → 验证脏标记红点彻底清除且不反弹；快切源码/分屏/预览确认内容一致。
2. **代码编辑器（\`src/app.ts\`）+ 未保存关闭保护 + JSON / CSV 编辑器**：
   - 打开 \`src/app.ts\` 在 Monaco 追加一行代码并保存（验证脏点清除）；再改 1 字符**不保存**点关闭标签测试未保存保护提示（UX-09）；
   - 打开 \`data/config.json\` 测「格式化（Format）」与保存；
   - 打开 \`data/metrics.csv\` 在表格模式点击改一个单元格 + 点「新增一行」+ 保存，验证脏点清除。
3. **SVG / HTML 预览 + Excalidraw 白板（重点看报错与字体）+ 多标签分屏**：
   - 依次打开 \`assets/diagram.svg\`、\`assets/preview.html\` 与 \`boards/arch.excalidraw\`，截屏仔细观察 Excalidraw 白板工具栏、字体、画布加载与有无报错/卡死；
   - 右键文档标签测钉住（Pin）/ 并排分屏（Split）。
4. **Git 源码管理 4 页签 + 全局工作区搜索与替换**：
   - 切到左侧 Git 书签 → 检查变更列表（\`src/app.ts\`、\`docs/untracked.md\`）→ 点开 Diff 视图 → 暂存并本地提交（严禁 push）→ 切遍变更/历史/分支（含 \`feature/qa-demo\`）/储藏 4 个页签；
   - 切到左侧搜索书签 → 搜 \`FIND_ME_ALPHA\` 命中 \`src/search-target.ts\` 并点击跳转，测试清空筛选。
5. **内置终端 + 数据与知识中心（Data & Knowledge Hub）全 4 页签（重点测总览「新建记忆文件」按钮！）**：
   - 打开「终端」页签输入 \`echo CALCITE_TERM_OK\` 回车检查回显；
   - 打开「数据知识库」→ 在「概览」页点击右上「+ 新建记忆文件」看是否有反应（重点防死按钮！）→ 切「文件柜」新建并保存 1 份 md 文件 → 切「知识库」新建 1 本专著 → 切「协作表」新建 1 张表并新增行 → 刷新页面核验持久化！
`,
  },
  {
    id: "qa4",
    name: "Pi-QA-D · AI助手全套件/治理作战室/触发器/Electron内置浏览器/应用专员/桌面操控/设置全7项",
    workspaceName: "qa4-ai-settings",
    model: "cc-deep-seek/deepseek-flash",
    frame: { x: 1440, y: 660, width: 1440, height: 940 },
    seeder: seedQa4AiSettings,
    buildChecklist: (ctx) => ctx.wave2 ? `
（注：AI 编辑器上下文胶囊已在上轮测完，本轮专注测完后 6 大模块！）
1. **AI 助手套件（斜杠技能 / 目标进度 / 上下文模态 / 线程删除确认 / Escape 分层）**：
   - 打开 AI 助手抽屉 → 输入 \`/\` 检查斜杠命令面板并尝试创建 1 条自定义技能；
   - 点模型切换按钮弹出浮层后按一次 \`Escape\` 验证仅关浮层不关抽屉；
   - 发一条 \`/goal 两步核验 context-demo.ts\` 检查 Goal 进度条；
   - 打开「上下文」页签与子 Agent 面板检查布局；新建第 2 个会话线程并测试删除线程有无二次确认（UX-02）。
2. **治理面板与任务作战室（MissionRoom）+ 定时任务与触发器（Triggers Hub）**：
   - 切右侧抽屉「治理」页签检查渲染；打开「任务作战室」截屏检查编队预设与布局；
   - 打开「定时任务与触发器」新建 1 个定时任务、切换启停开关、测试删除按钮有无二次确认。
3. **Electron 真实内置浏览器（BrowserDock \`<webview>\`）**：
   - 打开「浏览器」页签 → 在地址栏输入 \`${ctx.origin}/health\` 回车导航 → 截屏观察页面真实加载出 JSON；
   - 新建第 2 个浏览器标签页、测书签栏/历史浮层；再故意输入 \`http://127.0.0.1:1/\` 回车观察加载失败错误条与重试按钮是否友好可控！
4. **应用专员（App Specialists）+ 桌面操控（Desktop Control）**：
   - 打开「应用专员」检查空态/界面并点开引导/新建弹窗再关闭；
   - 打开「桌面操控」点刷新状态、测试「急停（Emergency Stop）」切换后再点击复位恢复。
5. **设置中心全 7 大栏目深度巡检**：
   - 打开「工作台设置」，依次进入并点击全部 7 个大栏目及子导航，截屏排查错位/遮挡/死按钮：
     1. **模型设置**：切遍「一般模型管理（含排行面板）/ 添加厂商（含账号渠道 + 点开添加提供商搜 \`deepseek\` 后关闭）/ 特殊模型管理」；
     2. **网络代理**：切遍全部 4 子栏（内置代理 / 模型代理 / 内置功能件 / 自定义组件）；
     3. **工具与 MCP**：切遍全部 3 子栏（内置工具 / MCP 服务器：点开导入 \`mcp.json\` 故意填非法 JSON \`{bad\` 看校验报错再关 / 应用 CLI 套件）；
     4. **内置组件/应用中心**、**运行环境**、**外观设置**、**习惯与快捷键**逐一巡检。
` : `
1. **Commit 0820851 专项**：编辑器打开文件同步 AI 上下文胶囊、切文件更新、关全标签清空、左侧资源高亮。
2. **AI 助手套件**：发消息、\`@\`、\`/\` 自定义技能、\`/goal\`、上下文与子 Agent 模态、线程删除确认。
3. **治理与作战室 + 触发器中心**：治理页签、MissionRoom 预设、触发器 CRUD。
4. **Electron 真实内置浏览器**：导航 \`${ctx.origin}/health\`、多标签、非法 URL 错误条。
5. **应用专员 + 桌面操控 + 设置全 7 栏目**：全部子导航深度巡检。
`,
  },
];

async function launchElectronForMission(mission, runDir, stub) {
  const tmpRoot = mkdtempSync(join(tmpdir(), `calcite-fleet-${mission.id}-`));
  const ws = join(tmpRoot, mission.workspaceName);
  const agentDir = join(tmpRoot, "agent");
  mkdirSync(ws, { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  const instanceName = `qa-fleet-${mission.id}-${Date.now()}`;
  const userDataDir = resolveUserData(instanceName);

  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string" && !shouldStripHostEnvKey(k) && k !== "ELECTRON_RUN_AS_NODE") {
      env[k] = v;
    }
  }
  env.CALCITE_WORKSPACE = ws;
  env.CALCITE_AGENT_DIR = agentDir;
  env.CALCITE_DAEMON_SOURCE = "0";

  const child = spawn(
    ELECTRON_EXE,
    [
      DESKTOP_DIR,
      "--instance",
      instanceName,
      "--workspace",
      ws,
      "--remote-debugging-port=0",
      "--disable-gpu-sandbox",
      "--no-sandbox",
    ],
    { cwd: DESKTOP_DIR, env, stdio: ["ignore", "pipe", "pipe"] },
  );

  let origin = "";
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (buf) => {
    const s = buf.toString("utf8");
    stdout += s;
    const m = s.match(/daemon listening at (http:\/\/127\.0\.0\.1:\d+)/);
    if (m) origin = m[1];
  });
  child.stderr.on("data", (buf) => {
    stderr += buf.toString("utf8");
  });

  // Wait for embedded daemon health
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    if (origin) {
      try {
        const res = await fetch(`${origin}/health`);
        if (res.ok && (await res.json())?.ok) break;
      } catch { /* wait */ }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!origin) {
    throw new Error(`[${mission.id}] Electron embedded daemon failed to start.\nstdout:\n${stdout.slice(-1000)}\nstderr:\n${stderr.slice(-1000)}`);
  }

  const tokenFile = join(agentDir, "daemon.token");
  const token = existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : "";
  if (!token) throw new Error(`[${mission.id}] Missing daemon.token at ${tokenFile}`);

  // Run mission-specific workspace & RPC seeder
  const extraDirs = {};
  await mission.seeder({ ws, tmpRoot, agentDir, origin, token, stub, extraDirs });

  // Wait for BrowserWindow to finish loading and register in OS window list
  let windowId = null;
  let title = "";
  const winDeadline = Date.now() + 20_000;
  while (Date.now() < winDeadline) {
    const res = cuaCall("list_windows", { pid: child.pid });
    const list = res.json?.windows ?? [];
    const mainWin = list.find((w) => (w.bounds?.width ?? w.width ?? 0) >= 600) ?? list[0];
    if (mainWin?.window_id) {
      windowId = mainWin.window_id;
      title = mainWin.title ?? "";
      break;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!windowId) throw new Error(`[${mission.id}] Could not find Electron window_id for pid=${child.pid}`);

  // Position window to its distinct quadrant frame
  cuaCall("set_window_frame", {
    pid: child.pid,
    window_id: windowId,
    x: mission.frame.x,
    y: mission.frame.y,
    width: mission.frame.width,
    height: mission.frame.height,
  });

  // Refresh the Electron page so newly seeded graphs/providers are immediately visible in UI!
  const verifySession = `verify-${mission.id}-${Date.now()}`;
  const bindRes = cuaCall("get_browser_state", { pid: child.pid, window_id: windowId, session: verifySession });
  const targetId = bindRes.json?.target_id;
  const tabId = bindRes.json?.tabs?.[0]?.tab_id;
  const tabUrl = bindRes.json?.tabs?.[0]?.url || `${origin}/`;
  if (bindRes.json?.binding_quality !== "exact" || bindRes.json?.mutation_allowed !== true || !targetId || !tabId) {
    cuaCall("end_session", { session: verifySession });
    throw new Error(`[${mission.id}] cua-driver exact bind failed: ${bindRes.stdout.slice(0, 600)}`);
  }
  // Reload page via browser_navigate so seeded graphs & models appear cleanly before Pi starts
  cuaCall("browser_navigate", { target_id: targetId, tab_id: tabId, url: tabUrl, session: verifySession });
  await new Promise((r) => setTimeout(r, 2500));
  // Capture initial pre-test screenshot for Coordinator reference
  const shotsDir = join(runDir, "screenshots");
  mkdirSync(shotsDir, { recursive: true });
  cuaCall(
    "get_browser_state",
    { target_id: targetId, tab_id: tabId, session: verifySession, include_snapshot: false, include_screenshot: true, screenshot_format: "jpeg", screenshot_quality: 80, max_image_dimension: 1400 },
    ["--screenshot-out-file", join(shotsDir, `${mission.id}-initial.jpg`)],
  );
  cuaCall("end_session", { session: verifySession });

  return {
    mission,
    pid: child.pid,
    windowId,
    title,
    origin,
    token,
    ws,
    tmpRoot,
    agentDir,
    userDataDir,
    extraDirs,
    child,
    getStderr: () => stderr,
  };
}

function spawnPiAgent(inst, runDir, timeoutSec, wave2) {
  const { mission } = inst;
  const agentCwd = join(runDir, `agent-${mission.id}`);
  const recordingDir = join(runDir, "recordings", mission.id);
  const reportsDir = join(runDir, "reports");
  const logsDir = join(runDir, "logs");
  mkdirSync(agentCwd, { recursive: true });
  mkdirSync(recordingDir, { recursive: true });
  mkdirSync(reportsDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });

  const reportPath = join(reportsDir, `${mission.id}-report.md`);
  const bugsJsonPath = join(reportsDir, `${mission.id}-bugs.json`);
  const session = `pi-${mission.id}-${Date.now().toString(36)}`;

  const checklist = mission.buildChecklist({
    ws: inst.ws,
    origin: inst.origin,
    extraDirs: inst.extraDirs,
    wave2,
  });
  const extraNotes =
    mission.id === "qa1"
      ? `预置第二对比项目路径：${inst.extraDirs.betaProjectDir}；原项目路径：${inst.ws}`
      : "";

  const missionPrompt = buildMissionPrompt({
    id: mission.id,
    name: mission.name,
    pid: inst.pid,
    windowId: inst.windowId,
    title: inst.title,
    origin: inst.origin,
    session,
    recordingDir,
    reportPath,
    bugsJsonPath,
    extraNotes,
    checklist,
  });

  const promptFile = join(agentCwd, "MISSION.md");
  writeFileSync(promptFile, missionPrompt, "utf8");

  const startMs = Date.now();
  const shortTrigger = `请先用 read 工具完整读取 ${promptFile}，严格遵守黑盒铁律，立即使用 cua-driver MCP 工具对分配给你的方解石 Electron 实例（PID=${inst.pid}, window_id=${inst.windowId}, session="${session}"）逐项执行全部实机测试任务，最后务必用 write 工具将结果分别写入 ${reportPath} 和 ${bugsJsonPath}。`;

  return new Promise((resolvePromise) => {
    const args = [
      PI_CLI_JS,
      "-p",
      "--no-session",
      "--thinking",
      "low",
      "--model",
      mission.model,
      "--exclude-tools",
      "bash,powershell,edit,grep,find,ls,tavily_search",
      "--",
      shortTrigger,
    ];
    const child = spawn(process.execPath, args, {
      cwd: agentCwd,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killPidTree(child.pid);
    }, timeoutSec * 1000);

    child.stdout.on("data", (buf) => {
      stdout += buf.toString("utf8");
    });
    child.stderr.on("data", (buf) => {
      stderr += buf.toString("utf8");
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      writeFileSync(join(logsDir, `${mission.id}-stdout.log`), stdout, "utf8");
      writeFileSync(join(logsDir, `${mission.id}-stderr.log`), stderr, "utf8");

      // Capture final Electron screenshot after agent completes
      const snapSession = `final-${mission.id}-${Date.now()}`;
      try {
        const b = cuaCall("get_browser_state", { pid: inst.pid, window_id: inst.windowId, session: snapSession });
        if (b.json?.target_id && b.json?.tabs?.[0]?.tab_id) {
          cuaCall(
            "get_browser_state",
            {
              target_id: b.json.target_id,
              tab_id: b.json.tabs[0].tab_id,
              session: snapSession,
              include_snapshot: false,
              include_screenshot: true,
              screenshot_format: "jpeg",
              screenshot_quality: 80,
              max_image_dimension: 1400,
            },
            ["--screenshot-out-file", join(runDir, "screenshots", `${mission.id}-final.jpg`)],
          );
        }
      } finally {
        cuaCall("end_session", { session: snapSession });
      }

      let bugs = [];
      let bugsParseError = null;
      if (existsSync(bugsJsonPath)) {
        try {
          bugs = JSON.parse(readFileSync(bugsJsonPath, "utf8"));
        } catch (err) {
          bugsParseError = err.message;
        }
      }

      const elapsedSec = Math.round((Date.now() - startMs) / 1000);
      console.log(
        `[${mission.id}] DONE in ${elapsedSec}s | exit=${code} timedOut=${timedOut} | report=${existsSync(reportPath)} | bugs=${Array.isArray(bugs) ? bugs.length : "invalid"}`,
      );

      resolvePromise({
        id: mission.id,
        name: mission.name,
        model: mission.model,
        pid: inst.pid,
        windowId: inst.windowId,
        exitCode: code,
        timedOut,
        elapsedSec,
        reportExists: existsSync(reportPath),
        reportPath,
        bugsJsonPath,
        bugsCount: Array.isArray(bugs) ? bugs.length : -1,
        bugsParseError,
        recordingDir,
        electronStderrHasFatal: /\b(UnhandledPromiseRejection|uncaughtException|FATAL ERROR|DEP0190)\b/i.test(inst.getStderr()),
      });
    });
  });
}

async function main() {
  if (!existsSync(ELECTRON_EXE)) throw new Error(`Missing Electron executable: ${ELECTRON_EXE}`);
  const { only, timeoutSec, wave2 } = parseArgs(process.argv.slice(2));
  const selectedMissions = only ? MISSIONS.filter((m) => only.has(m.id)) : MISSIONS;
  if (selectedMissions.length === 0) throw new Error("No matching missions selected.");

  const runId = `qa-fleet-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const runDir = join(REPO_ROOT, ".cli-assets", "qa-runs", runId);
  mkdirSync(runDir, { recursive: true });
  console.log(`=== Calcite Multi-Instance Pi + CUA QA Fleet ===`);
  console.log(`runDir: ${runDir}`);
  console.log(`missions: ${selectedMissions.map((m) => m.id).join(", ")} | timeoutSec=${timeoutSec}`);

  const stub = await startFaultStubServer();
  stub.setDefaultScenario({
    kind: "openai_chat_stream",
    model: "stub-gpt-4o",
    chunks: [
      "已收到请求并完成本地分析！请查看相关文件 `src/context-demo.ts:1`。\n\n",
      "1. 已检查当前工作区与编辑器上下文。\n",
      "2. 一切处于离线确定性测试桩模式（QA_STUB_REPLY_OK）。",
    ],
    chunkDelayMs: 8,
  });

  const instances = [];
  try {
    console.log(`\n[1/3] Launching ${selectedMissions.length} isolated Calcite Electron instances in parallel...`);
    const launched = await Promise.all(
      selectedMissions.map((m) => launchElectronForMission(m, runDir, stub)),
    );
    instances.push(...launched);
    for (const inst of instances) {
      console.log(`  ✔ ${inst.mission.id}: pid=${inst.pid} window_id=${inst.windowId} origin=${inst.origin} title="${inst.title}"`);
    }

    console.log(`\n[2/3] Spawning ${instances.length} parallel black-box Pi CLI agents with cua-driver MCP...`);
    const results = await Promise.all(
      instances.map((inst) => spawnPiAgent(inst, runDir, timeoutSec, wave2)),
    );

    const summary = {
      runId,
      runDir,
      finishedAt: new Date().toISOString(),
      results,
    };
    const summaryPath = join(runDir, "fleet-summary.json");
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2), "utf8");
    console.log(`\n[3/3] Fleet complete! Summary written to: ${summaryPath}`);
    for (const r of results) {
      console.log(`  - ${r.id} (${r.elapsedSec}s): exit=${r.exitCode}, report=${r.reportExists}, bugs=${r.bugsCount}, electronFatal=${r.electronStderrHasFatal}`);
    }
  } finally {
    console.log("\nCleaning up all Electron instances, stub server, and isolated temp dirs...");
    for (const inst of instances) {
      try {
        writeFileSync(join(runDir, "logs", `${inst.mission.id}-electron-stderr.log`), inst.getStderr(), "utf8");
      } catch { /* ignore */ }
      killPidTree(inst.pid);
      await removeDirWithRetry(inst.tmpRoot);
      await removeDirWithRetry(inst.userDataDir);
    }
    await stub.close().catch(() => {});
    console.log("Cleanup finished (0 leaked Electron instances).");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
