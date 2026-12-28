import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readNodeUnitSources,
  readWorkbenchShellSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildAiDiagnosePrompt,
  extractScriptErrorDetail,
  formatNodeFailureSnippet,
  humanizeRunFailureText,
  redactErrorSecrets,
  resolveRunFailureDiagnostic,
} from "../lib/error-diagnostics-ui.ts";
import type { RunView, Topology } from "../types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "..");
const readSrc = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

function makeTopology(): Topology {
  return {
    schemaVersion: 2,
    id: "graph-demo",
    name: "演示图",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      "n-poster": {
        uid: "n-poster",
        primitive: "worker",
        overrides: { label: "概念海报绘图" },
        lifecycle: "active",
        execMode: "active",
      },
      "n-desktop": {
        uid: "n-desktop",
        primitive: "worker",
        overrides: { label: "本地桌面助手" },
        lifecycle: "active",
        execMode: "active",
      },
      "n-browser": {
        uid: "n-browser",
        primitive: "worker",
        overrides: { label: "浏览器调研员" },
        lifecycle: "active",
        execMode: "active",
      },
      "n-judge": {
        uid: "n-judge",
        primitive: "judge",
        overrides: { label: "质检裁决官" },
        lifecycle: "active",
        execMode: "active",
      },
      "n-script": {
        uid: "n-script",
        primitive: "script",
        overrides: { label: "构建检查脚本" },
        lifecycle: "active",
        execMode: "active",
      },
    },
    edges: {},
  };
}

function makeFailedRunView(overrides: Partial<RunView> = {}): RunView {
  return {
    derived: true,
    runId: "run-001",
    asOfSeq: 12,
    graphId: "graph-demo",
    branchId: "main",
    goal: { text: "生成海报", source: "user_supplied" },
    status: "failed",
    finalReason: "node_failed",
    inputs: [],
    nodes: [{ nodeUid: "n-poster", status: "failed", error: "node_failed" }],
    decisions: [],
    acceptance: { declared: [], checked: [], unverifiable: [] },
    assurance: "recorded",
    costSummary: { totalUsd: 0, totalTokens: 0, byNode: {} },
    artifacts: [],
    ...overrides,
  };
}

test("1. resolveRunFailureDiagnostic 绝不输出裸 node_failed / chamber_failed / subgraph_failed / ENOENT", () => {
  const topo = makeTopology();
  const bareCases = [
    "node_failed",
    "chamber_failed: node_failed",
    "subgraph_failed: node_failed",
    "ENOENT",
    "",
  ];
  for (const raw of bareCases) {
    const view = makeFailedRunView({
      nodes: [{ nodeUid: "n-poster", status: "failed", error: raw }],
      lastError: raw,
    });
    const zh = resolveRunFailureDiagnostic(view, topo, "zh-CN");
    const en = resolveRunFailureDiagnostic(view, topo, "en-US");
    assert.ok(!/^(?:node_failed|chamber_failed: node_failed|subgraph_failed: node_failed|ENOENT)$/i.test(zh.userMessage));
    assert.ok(!/node_failed/i.test(zh.userMessage), `zh userMessage 不得包含裸 node_failed: ${zh.userMessage}`);
    assert.ok(!/node_failed/i.test(en.userMessage), `en userMessage 不得包含裸 node_failed: ${en.userMessage}`);
    assert.match(zh.userMessage, /概念海报绘图/);
    assert.ok(zh.recovery?.action);
  }
});

test("1.1 单跑缺少必达上游：翻译成「目标步骤 + 前置步骤」人话，定位前置步骤", () => {
  const topo = makeTopology();
  const raw = "missing_upstream_slot：节点 n-poster 的必达上游 n-judge 既无留档也未 Pin";
  const view = makeFailedRunView({
    nodes: [{ nodeUid: "n-poster", status: "failed", error: raw }],
    lastError: raw,
  });
  const zh = resolveRunFailureDiagnostic(view, topo, "zh-CN");
  const en = resolveRunFailureDiagnostic(view, topo, "en-US");
  assert.equal(zh.code, "MISSING_UPSTREAM_SLOT");
  assert.ok(!/missing_upstream_slot/i.test(zh.userMessage), `不得裸露内部码：${zh.userMessage}`);
  assert.ok(!/missing_upstream_slot/i.test(en.userMessage), `不得裸露内部码：${en.userMessage}`);
  assert.match(zh.userMessage, /概念海报绘图/);
  assert.match(zh.userMessage, /质检裁决官/);
  assert.match(en.userMessage, /Prerequisite step/);
  assert.equal(zh.recovery?.action, "focus_failed_node");
  assert.equal(zh.recovery?.targetNodeUid, "n-judge", "恢复出口必须定位到未运行的前置步骤");
});

test("2. resolveRunFailureDiagnostic 完整覆盖全部标准错误分类与恢复动作矩阵", () => {
  const topo = makeTopology();
  const cases: Array<{
    nodeUid: string;
    rawError: string;
    expectedCode: string;
    expectedAction: string;
  }> = [
    {
      nodeUid: "n-poster",
      rawError: "MEDIA_PROVIDER_NOT_CONFIGURED: no image provider available",
      expectedCode: "MEDIA_PROVIDER_NOT_CONFIGURED",
      expectedAction: "open_settings_model",
    },
    {
      nodeUid: "n-poster",
      rawError: "MODEL_NOT_CONFIGURED: no model configured",
      expectedCode: "MODEL_NOT_CONFIGURED",
      expectedAction: "open_settings_model",
    },
    {
      nodeUid: "n-poster",
      rawError: "401 Unauthorized: invalid_api_key",
      expectedCode: "PROVIDER_AUTH_FAILED",
      expectedAction: "open_settings_model",
    },
    {
      nodeUid: "n-poster",
      rawError: "429 Too Many Requests: rate_limit exceeded",
      expectedCode: "RATE_OR_QUOTA_LIMITED",
      expectedAction: "retry_from_node",
    },
    {
      nodeUid: "n-desktop",
      rawError: "DESKTOP_CONTROL_DISABLED: 桌面控制总开关未开启",
      expectedCode: "DESKTOP_CONTROL_DISABLED",
      expectedAction: "open_settings_tools",
    },
    {
      nodeUid: "n-desktop",
      rawError: "DESKTOP_EMERGENCY_STOPPED: emergency stop failsafe triggered",
      expectedCode: "DESKTOP_EMERGENCY_STOPPED",
      expectedAction: "open_settings_tools",
    },
    {
      nodeUid: "n-desktop",
      rawError: "DESKTOP_WINDOW_SCOPE_BLOCKED: windowScope mismatch",
      expectedCode: "DESKTOP_WINDOW_SCOPE_BLOCKED",
      expectedAction: "open_node_inspector",
    },
    {
      nodeUid: "n-browser",
      rawError: "BROWSER_BRIDGE_UNATTACHED: embedded browser not attached",
      expectedCode: "BROWSER_BRIDGE_UNATTACHED",
      expectedAction: "open_browser_dock",
    },
    {
      nodeUid: "n-browser",
      rawError: "BROWSER_DOMAIN_BLOCKED: allowedDomains rejected example.com",
      expectedCode: "BROWSER_DOMAIN_BLOCKED",
      expectedAction: "open_node_inspector",
    },
    {
      nodeUid: "n-browser",
      rawError: "getaddrinfo ENOTFOUND api.openai.com",
      expectedCode: "NETWORK_UNREACHABLE",
      expectedAction: "retry_from_node",
    },
    {
      nodeUid: "n-judge",
      rawError: "OUTPUT_CONTRACT_MISMATCH: missing judge_decision call",
      expectedCode: "OUTPUT_CONTRACT_MISMATCH",
      expectedAction: "open_node_inspector",
    },
    {
      nodeUid: "n-script",
      rawError: "SANDBOX_PATH_DENIED: path outside workspace",
      expectedCode: "SANDBOX_PATH_DENIED",
      expectedAction: "open_node_inspector",
    },
    {
      nodeUid: "n-poster",
      rawError: "BUDGET_EXCEEDED: cost reached $0.50",
      expectedCode: "BUDGET_EXCEEDED",
      expectedAction: "open_console",
    },
    {
      nodeUid: "n-script",
      rawError: "script exit code 1: SyntaxError: Unexpected token",
      expectedCode: "SCRIPT_EXEC_FAILED",
      expectedAction: "open_node_inspector",
    },
  ];

  for (const item of cases) {
    const view = makeFailedRunView({
      nodes: [{ nodeUid: item.nodeUid, status: "failed", error: item.rawError }],
      lastError: item.rawError,
    });
    const diag = resolveRunFailureDiagnostic(view, topo, "zh-CN");
    assert.equal(diag.code, item.expectedCode, `code mismatch for ${item.rawError}`);
    assert.equal(
      diag.recovery?.action,
      item.expectedAction,
      `recovery action mismatch for ${item.expectedCode}`,
    );
    assert.equal(diag.source?.nodeUid, item.nodeUid);
    assert.ok(diag.source?.nodeLabel, "应从 topology 解析可读节点名");
  }
});

test("3. resolveRunFailureDiagnostic 优先使用 runView.lastDiagnostic、从 topology 补全 nodeLabel 并脱敏密钥", () => {
  const topo = makeTopology();
  const view = makeFailedRunView({
    lastDiagnostic: {
      code: "PROVIDER_AUTH_FAILED",
      source: { nodeUid: "n-poster" },
      userMessage: "鉴权失败（使用密钥 sk-liveSecretKey99887766 被拒绝）",
      userMessageEn: "Auth failed with Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      recovery: {
        action: "open_settings_model",
        label: "前往模型设置",
        labelEn: "Open Model Settings",
      },
      rawDetail: "HTTP 401 with sk-liveSecretKey99887766 and AIzaSyD1234567890abcdef123",
    },
  });

  const zh = resolveRunFailureDiagnostic(view, topo, "zh-CN");
  assert.equal(zh.code, "PROVIDER_AUTH_FAILED");
  assert.equal(zh.source?.nodeLabel, "概念海报绘图");
  assert.match(zh.userMessage, /概念海报绘图/);
  assert.doesNotMatch(zh.userMessage, /sk-liveSecretKey99887766/);
  assert.doesNotMatch(zh.rawDetail ?? "", /sk-liveSecretKey99887766/);
  assert.doesNotMatch(zh.rawDetail ?? "", /AIzaSyD1234567890abcdef123/);
  assert.equal(zh.recovery?.targetNodeUid, "n-poster");

  const en = resolveRunFailureDiagnostic(view, topo, "en-US");
  assert.match(en.userMessage, /概念海报绘图/);
  assert.doesNotMatch(en.userMessage, /eyJhbGciOiJIUzI1NiJ9/);
  assert.equal(en.recovery?.label, "Open Model Settings");

  const prompt = buildAiDiagnosePrompt(zh, view, "zh-CN");
  assert.match(prompt, /PROVIDER_AUTH_FAILED/);
  assert.match(prompt, /概念海报绘图/);
  assert.doesNotMatch(prompt, /sk-liveSecretKey99887766/);
});

test("4. formatNodeFailureSnippet 与 humanizeRunFailureText 产出精炼中文人话摘要且自动脱敏", () => {
  const bareSnippet = formatNodeFailureSnippet("node_failed");
  assert.doesNotMatch(bareSnippet, /node_failed/i);
  assert.match(bareSnippet, /异常|控制台/);

  assert.match(
    formatNodeFailureSnippet("MEDIA_PROVIDER_NOT_CONFIGURED"),
    /绘图|视频生成/,
  );
  assert.match(
    formatNodeFailureSnippet("DESKTOP_CONTROL_DISABLED"),
    /电脑控制|总开关/,
  );
  assert.match(
    formatNodeFailureSnippet("BROWSER_BRIDGE_UNATTACHED"),
    /浏览器/,
  );
  assert.doesNotMatch(
    formatNodeFailureSnippet("failed with ghp_1234567890abcdef1234567890"),
    /ghp_1234567890abcdef1234567890/,
  );

  const netRes = humanizeRunFailureText("getaddrinfo ENOTFOUND api.example.com");
  assert.equal(netRes.isModelOrNetworkError, true);
  assert.match(netRes.message, /无法连接模型服务/);

  const bareRes = humanizeRunFailureText("node_failed");
  assert.equal(bareRes.isModelOrNetworkError, false);
  assert.doesNotMatch(bareRes.message, /node_failed/i);

  assert.equal(
    redactErrorSecrets("Authorization: Bearer abcdefghijklmnop1234"),
    "Authorization: Bearer ***",
  );
});

test("5. 静态门禁：RunFailureBanner / App / CalciteFlowNode / styles.css 契约与视觉红线", () => {
  const banner = readSrc("components/RunFailureBanner.tsx");
  assert.doesNotMatch(banner, /<select[\s>]/i, "RunFailureBanner 严禁使用原生 <select>");
  assert.doesNotMatch(banner, /#fff\b|#ffffff\b/i, "RunFailureBanner 严禁硬编码白色背景");
  assert.match(banner, /data-testid="run-final-banner"/);
  assert.match(banner, /data-testid="banner-retry-node-btn"/);
  assert.match(banner, /data-testid="run-failure-detail-popover"/);
  assert.match(banner, /data-testid="run-banner-copy-detail-btn"/);
  assert.match(banner, /data-testid="run-banner-ask-ai-btn"/);
  assert.match(banner, /resolveRunFailureDiagnostic/);

  const app = readWorkbenchShellSources();
  assert.match(app, /import\s*\{\s*RunFailureBanner\s*\}\s*from\s*"(?:\.\/|\.\.\/)components\/RunFailureBanner\.tsx"/);
  assert.match(app, /<RunFailureBanner[\s\S]*?onOpenSettingsModel=/);
  assert.match(app, /onOpenSettingsTools=/);
  assert.match(app, /onOpenBrowserDock=/);
  assert.match(app, /onRetryFromNode=/);
  assert.match(app, /onAskAiDiagnose=/);
  assert.match(app, /export function humanizeRunFailureError/);
  assert.match(app, /return humanizeRunFailureText\(raw\)/);

  const flowNode = readNodeUnitSources();
  assert.match(flowNode, /formatNodeFailureSnippet/);
  assert.match(flowNode, /className="node-error-callout"/);

  const css = readWorkbenchStylesBundle();
  const diagSectionIdx = css.indexOf(".run-failure-detail-popover {");
  assert.ok(diagSectionIdx > 0, "styles.css 必须定义 .run-failure-detail-popover");
  const diagSection = css.slice(diagSectionIdx);
  assert.match(diagSection, /\.node-error-callout\s*\{/);
  assert.match(diagSection, /\[data-color-scheme="dark"\]\s*\.run-failure-detail-popover/);
  assert.match(diagSection, /\[data-color-scheme="dark"\]\s*\.node-error-callout/);
  assert.doesNotMatch(diagSection, /#fff\b|#ffffff\b/i, "新增样式严禁硬编码纯白背景");
});

test("6. Track R2 Fix #6b：彻底剥离 SCRIPT_EXIT_NONZERO / SCRIPT_EXEC_FAILED 机器前缀并保留技术错误码", () => {
  const rawExit = "SCRIPT_EXIT_NONZERO (exit code 2: ModuleNotFoundError)";
  const zhSnippet = formatNodeFailureSnippet(rawExit, "zh-CN");
  const enSnippet = formatNodeFailureSnippet(rawExit, "en-US");
  assert.equal(zhSnippet, "脚本执行退出异常（退出码 2）：ModuleNotFoundError");
  assert.equal(enSnippet, "Script exited with code 2: ModuleNotFoundError");
  assert.doesNotMatch(zhSnippet, /SCRIPT_EXIT_NONZERO/);
  assert.doesNotMatch(enSnippet, /SCRIPT_EXIT_NONZERO/);

  // 含括号的 detail 不应被截断
  const nestedParen = "SCRIPT_EXIT_NONZERO (exit code 1: SyntaxError: Unexpected token (line 3))";
  assert.equal(
    formatNodeFailureSnippet(nestedParen, "zh-CN"),
    "脚本执行退出异常（退出码 1）：SyntaxError: Unexpected token (line 3)",
  );

  // SCRIPT_EXEC_FAILED 前缀剥离
  const execFailed = "SCRIPT_EXEC_FAILED: ReferenceError: foo is not defined";
  const zhExec = formatNodeFailureSnippet(execFailed, "zh-CN");
  const enExec = formatNodeFailureSnippet(execFailed, "en-US");
  assert.doesNotMatch(zhExec, /SCRIPT_EXEC_FAILED/);
  assert.doesNotMatch(enExec, /SCRIPT_EXEC_FAILED/);
  assert.match(zhExec, /ReferenceError: foo is not defined/);
  assert.match(enExec, /ReferenceError: foo is not defined/);

  // extractScriptErrorDetail 提取干净 stderr
  assert.equal(extractScriptErrorDetail(rawExit), "ModuleNotFoundError");
  assert.equal(extractScriptErrorDetail(execFailed), "ReferenceError: foo is not defined");

  // resolveRunFailureDiagnostic 保留 diagnostic.code === "SCRIPT_EXEC_FAILED" 供技术徽章展示，同时人话化横幅文案
  const topo = makeTopology();
  const viewFromNode = makeFailedRunView({
    nodes: [{ nodeUid: "n-script", status: "failed", error: rawExit }],
    lastError: rawExit,
  });
  const diagZh = resolveRunFailureDiagnostic(viewFromNode, topo, "zh-CN");
  const diagEn = resolveRunFailureDiagnostic(viewFromNode, topo, "en-US");
  assert.equal(diagZh.code, "SCRIPT_EXEC_FAILED");
  assert.equal(diagEn.code, "SCRIPT_EXEC_FAILED");
  assert.doesNotMatch(diagZh.userMessage, /SCRIPT_EXIT_NONZERO/);
  assert.doesNotMatch(diagEn.userMessage, /SCRIPT_EXIT_NONZERO/);
  assert.match(diagZh.userMessage, /脚本执行退出异常（退出码 2）：ModuleNotFoundError/);
  assert.match(diagEn.userMessage, /Script exited with code 2: ModuleNotFoundError/);

  // 即便后端 lastDiagnostic.userMessage 携带未清洗的 SCRIPT_EXIT_NONZERO，前端也兜底剥离
  const viewFromBackend = makeFailedRunView({
    lastDiagnostic: {
      code: "SCRIPT_EXEC_FAILED",
      source: { nodeUid: "n-script" },
      userMessage: "脚本节点执行失败：SCRIPT_EXIT_NONZERO (exit code 2: ModuleNotFoundError)",
      userMessageEn: "Script node execution failed: SCRIPT_EXIT_NONZERO (exit code 2: ModuleNotFoundError)",
      recovery: {
        action: "open_node_inspector",
        label: "检查脚本配置",
        labelEn: "Inspect Script",
      },
      rawDetail: rawExit,
    },
  });
  const backendZh = resolveRunFailureDiagnostic(viewFromBackend, topo, "zh-CN");
  const backendEn = resolveRunFailureDiagnostic(viewFromBackend, topo, "en-US");
  assert.equal(backendZh.code, "SCRIPT_EXEC_FAILED");
  assert.doesNotMatch(backendZh.userMessage, /SCRIPT_EXIT_NONZERO/);
  assert.doesNotMatch(backendEn.userMessage, /SCRIPT_EXIT_NONZERO/);
  assert.match(backendZh.userMessage, /脚本执行退出异常（退出码 2）：ModuleNotFoundError/);
  assert.match(backendEn.userMessage, /Script exited with code 2: ModuleNotFoundError/);
});
