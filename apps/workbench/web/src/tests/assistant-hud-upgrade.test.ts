/**
 * AI 助手 UI 与能力上限升级单测及静态门禁：
 * - 5 档权限等级（readonly/read · copilot/byhelp · autonomous/auto · bypass · autorder）读写与别名兼容
 * - 伸展菜单 HUD 纯逻辑聚合：会话指标 / Goal & Plan 历史 / 请求与变更记录 / 底部模型分组筛选
 * - 静态门禁：零原生 select、零硬编码黑白、8 项治理工具标签齐全、伸展菜单与底部四控件接线完整
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { readAssistantUnitSources } from "./support/read-sources.ts";
import {
  ASSISTANT_PERMISSION_TIER_KEY,
  readAssistantPermissionTier,
  writeAssistantPermissionTier,
  type AssistantMessage,
  type AssistantPermissionTier,
  type KeyValueStorageLike,
} from "../api/transport.ts";
import {
  ASSISTANT_PERMISSION_TIERS,
  buildProposalEffectPreview,
  computeAssistantSessionMetrics,
  extractAssistantChangeHistory,
  extractAssistantGoalHistory,
  groupPartsIntoWaves,
  groupSelectableAssistantModels,
} from "../lib/assistant-hud-logic.ts";
import type { CopilotProposal, ModelCatalogItem, ProviderSummary, Topology } from "../types.ts";

function memoryStorage(initial: Record<string, string> = {}): KeyValueStorageLike & { dump: Record<string, string> } {
  const dump: Record<string, string> = { ...initial };
  return {
    dump,
    getItem: (k) => (k in dump ? dump[k]! : null),
    setItem: (k, v) => {
      dump[k] = v;
    },
  };
}

test("5 档权限等级持久化与简写别名兼容（read / byhelp / auto / bypass / autorder）", () => {
  assert.equal(ASSISTANT_PERMISSION_TIERS.length, 5);
  const store = memoryStorage();
  const tiers: AssistantPermissionTier[] = ["readonly", "copilot", "autonomous", "bypass", "autorder"];
  for (const tier of tiers) {
    writeAssistantPermissionTier(tier, store);
    assert.equal(readAssistantPermissionTier(store), tier);
  }
  assert.equal(readAssistantPermissionTier(memoryStorage({ [ASSISTANT_PERMISSION_TIER_KEY]: "read" })), "readonly");
  assert.equal(readAssistantPermissionTier(memoryStorage({ [ASSISTANT_PERMISSION_TIER_KEY]: "byhelp" })), "copilot");
  assert.equal(readAssistantPermissionTier(memoryStorage({ [ASSISTANT_PERMISSION_TIER_KEY]: "auto" })), "autonomous");
});

test("伸展 HUD 聚合：会话指标、Goal/Plan 历史与请求变更记录准确汇总", () => {
  const messages: AssistantMessage[] = [
    {
      id: "m1",
      role: "user",
      content: "帮我搭建一个带监督扩散和集线器的开发流水线",
      createdAt: 1_700_000_000_000,
    },
    {
      id: "m2",
      role: "assistant",
      content: "已完成初步设计：\n- [x] 梳理 3 个阶段节点\n- [ ] 补齐集线器并自动排版",
      createdAt: 1_700_000_010_000,
      parts: [
        { type: "tool", callId: "c1", tool: "governance_start", summary: "已开治理单 ord-1", startedAt: 1_700_000_005_000, endedAt: 1_700_000_006_000 },
        { type: "tool", callId: "c2", tool: "arrange_layout", summary: "自动排版 8 节点", startedAt: 1_700_000_007_000, endedAt: 1_700_000_008_000 },
      ],
      proposal: {
        id: "prop-1",
        summary: "新增集线器与验收节点",
        ops: [{ op: "add_edge" }],
        diagnostics: [],
      },
      proposalApplied: { version: 3, fromVersion: 2, at: 1_700_000_020_000 },
    },
  ];

  const metrics = computeAssistantSessionMetrics({
    messages,
    threadCreatedAt: 1_700_000_000_000,
    runEfficiency: {
      runId: "run-1",
      totalDurationMs: 1200,
      criticalPathMs: 900,
      parallelSpeedup: 1.3,
      schedulerOverheadMs: 50,
      totalNodesExecuted: 4,
      cacheHitNodes: 3,
      savedUsdEstimate: 0.04,
      rejectRounds: 0,
      totalCostUsd: 0.02,
      totalTokens: 2000,
      cacheReadRatio: 0.75,
      spans: [],
    },
  });
  assert.equal(metrics.messageCount, 2);
  assert.equal(metrics.userMessageCount, 1);
  assert.equal(metrics.assistantMessageCount, 1);
  assert.ok(metrics.estimatedContextTokens > 10);
  assert.equal(metrics.cacheHitRate, 0.75);
  assert.equal(metrics.startedAt, 1_700_000_000_000);

  const goals = extractAssistantGoalHistory(messages);
  // 普通对话消息（非 /goal、非 /plan）不得误算为已完成目标；仅追踪真实治理单
  assert.equal(goals.totalCount, 1);
  assert.equal(goals.doneCount, 1);
  assert.equal(goals.latest?.kind, "order");
  assert.equal(goals.latest?.badge, "治理");

  // 回归门禁：闲聊/质疑/追问/报错/方向讨论等普通用户消息绝不进入 Goal / Plan / Step 历史与进度
  const casualChat: AssistantMessage[] = [
    { id: "c1", role: "user", content: "我想要做一个游戏", createdAt: 1000 },
    { id: "c2", role: "assistant", content: "好的，可以先做一条宣传视频流水线。\n- [x] 生成台词", createdAt: 1010 },
    { id: "c3", role: "user", content: "视频只有台词没有图片", createdAt: 1020 },
    { id: "c4", role: "assistant", content: "抱歉，我补一下图片节点。", createdAt: 1030 },
    { id: "c5", role: "user", content: "继续?", createdAt: 1040 },
    { id: "c6", role: "assistant", content: "继续推进中。", createdAt: 1050 },
    { id: "c7", role: "user", content: "但是这也不是游戏制作吧", createdAt: 1060 },
    { id: "c8", role: "user", content: "类银河恶魔城/Phaser·Three.js 工程试试", createdAt: 1070 },
  ];
  const casualGoals = extractAssistantGoalHistory(casualChat);
  assert.equal(casualGoals.totalCount, 0, "普通对话与纠偏消息绝不得被当成 Goal/Plan");
  assert.equal(casualGoals.doneCount, 0);
  assert.equal(casualGoals.latest, null);

  // 结构化三级 Goal → Plan → Step 分解树、计划书与多头等待态 + 历史 Goal 归档作为唯一真相源准确联动
  const threeTierGoals = extractAssistantGoalHistory(casualChat, undefined, {
    goalId: "goal_game_1",
    graphId: "__workspace__",
    threadId: "t1",
    kind: "goal",
    objective: "构建类银河恶魔城（Phaser）可玩工程原型",
    planDoc: "## 需求解析\n以 Phaser 3 + Vite 构建 2D 平台动作原型，先搭渲染骨架再做角色物理与房间碰撞。",
    status: "waiting",
    round: 1,
    maxRounds: 4,
    waiting: {
      reason: "等待 Builder 子智能体与构建产物就绪",
      mode: "any",
      startedAt: 2005,
      deadlineAt: 2035000,
      hooks: [
        {
          hookId: "hk_1",
          kind: "subagent_done",
          label: "Builder 构建",
          target: "sub-1",
          status: "armed",
          createdAt: 2005,
        },
      ],
    },
    plans: [
      {
        id: "plan_boot",
        title: "工程骨架与渲染主循环",
        outcome: "开发服跑通并渲染基础场景",
        status: "done",
        steps: [
          { id: "s1", title: "初始化 Phaser + Vite + TS 工程", status: "done" },
          { id: "s2", title: "验证开发服启动与基础渲染", status: "done" },
        ],
      },
      {
        id: "plan_play",
        title: "角色控制与地图碰撞",
        status: "in_progress",
        steps: [
          { id: "s3", title: "实现移动、跳跃与重力物理", status: "in_progress", note: "src/player.ts" },
          { id: "s4", title: "接入 Tilemap 房间与墙体碰撞", status: "pending" },
        ],
      },
    ],
    steps: [
      { id: "s1", title: "初始化 Phaser + Vite + TS 工程", status: "done" },
      { id: "s2", title: "验证开发服启动与基础渲染", status: "done" },
      { id: "s3", title: "实现移动、跳跃与重力物理", status: "in_progress", note: "src/player.ts" },
      { id: "s4", title: "接入 Tilemap 房间与墙体碰撞", status: "pending" },
    ],
    startedAt: 2000,
    updatedAt: 2010,
    history: [
      {
        goalId: "goal_prev",
        kind: "goal",
        objective: "初始化工作区骨架",
        status: "completed",
        planDoneCount: 1,
        planTotalCount: 1,
        doneCount: 2,
        totalCount: 2,
        startedAt: 1500,
        updatedAt: 1600,
      },
    ],
  });
  assert.equal(threeTierGoals.activeSummary?.kind, "goal");
  assert.match(threeTierGoals.activeSummary?.planDoc ?? "", /需求解析/);
  assert.equal(threeTierGoals.activeSummary?.waitingHookCount, 1);
  assert.equal(threeTierGoals.activeSummary?.planDoneCount, 1);
  assert.equal(threeTierGoals.activeSummary?.planTotalCount, 2);
  assert.equal(threeTierGoals.activeSummary?.doneCount, 2);
  assert.equal(threeTierGoals.activeSummary?.totalCount, 4);
  assert.equal(threeTierGoals.activeSummary?.plans.length, 2);
  assert.equal(threeTierGoals.activeSummary?.plans[0]?.status, "done");
  assert.equal(threeTierGoals.activeSummary?.plans[1]?.status, "active");
  assert.equal(threeTierGoals.historyItems.length, 1);
  assert.equal(threeTierGoals.historyItems[0]?.badge, "Goal · P1/1 · S2/2");

  // 显式 /plan 与 /goal 斜杠指令：/plan 永不因 AI 回复自动标 done；/goal 仅在完成标记后标 done
  const slashMessages: AssistantMessage[] = [
    { id: "s1", role: "user", content: "/plan 设计 2D 游戏架构", createdAt: 3000 },
    { id: "s2", role: "assistant", content: "方案如下：\n- [ ] 选定引擎\n- [ ] 实现主循环", createdAt: 3010 },
    { id: "s3", role: "user", content: "/goal 实现主循环并跑通测试", createdAt: 3020 },
    { id: "s4", role: "assistant", content: "测试全部通过 [GOAL_COMPLETE]", createdAt: 3030 },
  ];
  const slashGoals = extractAssistantGoalHistory(slashMessages);
  assert.equal(slashGoals.items[0]?.kind, "plan");
  assert.equal(slashGoals.items[0]?.status, "pending", "/plan 必须保持待批准，不得因 AI 回复完就自动标绿");
  assert.equal(slashGoals.items[3]?.kind, "goal");
  assert.equal(slashGoals.items[3]?.status, "done", "/goal 在明确出现 [GOAL_COMPLETE] 时才标为已完成");

  const changes = extractAssistantChangeHistory(messages);
  assert.equal(changes.items.length, 2); // 波次压缩 1 条工具写变更 + 1 条提案
  assert.equal(changes.latest?.kind, "proposal");
  assert.equal(changes.latest?.status, "applied");
});

test("工具调用波次压缩与变更后效果缩略预览：连续工具合并 1 条概况，提案模拟渲染更改后节点与流向", () => {
  const segments = groupPartsIntoWaves([
    { type: "tool", callId: "t1", tool: "read_workspace_file", summary: "README.md", startedAt: 100, endedAt: 250 },
    { type: "tool", callId: "t2", tool: "search_workspace_files", summary: "wiring", startedAt: 260, endedAt: 400 },
    { type: "tool", callId: "t3", tool: "list_prefabs", summary: "40 个", startedAt: 410, endedAt: 500 },
    { type: "text", text: "分析完成，开始改图" },
    { type: "tool", callId: "t4", tool: "validate_ops", summary: "0 error", startedAt: 510, endedAt: 600 },
    { type: "tool", callId: "t5", tool: "arrange_layout", summary: "自动排版", startedAt: 610, endedAt: 800 },
  ]);
  assert.equal(segments.length, 3);
  assert.equal(segments[0]!.type, "tool_wave");
  if (segments[0]!.type === "tool_wave") {
    assert.equal(segments[0]!.tools.length, 3);
    assert.match(segments[0]!.summary.summaryZh, /查看文件 1 次/);
    assert.match(segments[0]!.summary.summaryZh, /搜索 1 次/);
    assert.match(segments[0]!.summary.summaryZh, /检索组件\/模板 1 次/);
  }
  assert.equal(segments[1]!.type, "text");
  assert.equal(segments[2]!.type, "tool_wave");

  const mockTopology = {
    id: "g1",
    name: "测试图",
    version: 2,
    nodes: {
      n_in: { uid: "n_in", primitive: "source", overrides: { label: "任务输入" } },
      n_review: { uid: "n_review", primitive: "judge", overrides: { label: "规范审查", model: "gpt-4.1" } },
    },
    edges: [],
  } as unknown as Topology;

  const proposal: CopilotProposal = {
    id: "prop-wave-1",
    summary: "加入集线器并升级审查模型",
    ops: [
      { op: "instantiate_prefab", uid: "n_hub", prefabId: "builtin:wiring-hub", overrides: { label: "输入排线盒" } },
      { op: "update_node", uid: "n_review", overrides: { model: "gpt-6.3-astra" } },
      { op: "add_edge", from: "n_in", to: "n_hub", fromPort: "out", toPort: "ch_1" },
      { op: "add_edge", from: "n_hub", to: "n_review", fromPort: "ch_1", toPort: "in" },
    ],
    diagnostics: [],
  };

  const effect = buildProposalEffectPreview(proposal, mockTopology);
  assert.equal(effect.counts.addedNodes, 1);
  assert.equal(effect.counts.updatedNodes, 1);
  assert.equal(effect.counts.addedEdges, 2);
  assert.match(effect.headlineZh, /\+1 节点/);
  assert.match(effect.headlineZh, /~1 配置/);
  assert.match(effect.headlineZh, /\+2 连线/);
  assert.equal(effect.afterFlows[0]?.fromLabel, "任务输入");
  assert.equal(effect.afterFlows[0]?.toLabel, "输入排线盒");
  assert.equal(effect.fieldDiffs[0]?.before, "gpt-4.1");
  assert.equal(effect.fieldDiffs[0]?.after, "gpt-6.3-astra");
});

test("底部模型切换弹窗：按厂商分组且过滤绘画/语音等特殊模型", () => {
  const providers: ProviderSummary[] = [
    { id: "openai-codex", name: "OpenAI Codex", kind: "builtin", configured: true, modelCount: 2, enabledModelIds: [] },
    { id: "siliconflow", name: "SiliconFlow", kind: "custom", configured: true, modelCount: 2, enabledModelIds: [] },
  ];
  const models: ModelCatalogItem[] = [
    { providerId: "openai-codex", id: "gpt-6.3-astra", name: "GPT-6.3 Astra", reasoning: true, contextWindow: 256000, maxTokens: 32000, configured: true, loaded: true },
    { providerId: "siliconflow", id: "deepseek-ai/DeepSeek-V3", name: "DeepSeek V3", reasoning: false, contextWindow: 128000, maxTokens: 8192, configured: true, loaded: true },
    { providerId: "siliconflow", id: "Kwai-Kolors/Kolors", name: "Kolors", reasoning: false, contextWindow: 0, maxTokens: 0, configured: true, loaded: true },
  ];
  const groups = groupSelectableAssistantModels(models, providers);
  assert.equal(groups.length, 2);
  const sf = groups.find((g) => g.providerId === "siliconflow")!;
  assert.deepEqual(sf.models.map((m) => m.id), ["deepseek-ai/DeepSeek-V3"]);
});

test("静态工程门禁：AssistantDrawer 新版菜单栏、5 档权限弹窗、伸展 HUD 与 8 项治理工具标签齐全", () => {
  const drawer = readAssistantUnitSources();
  assert.doesNotMatch(drawer, /<select[\s>]/i);

  for (const testId of [
    "assistant-threads-popover-btn",
    "assistant-hud-toggle-btn",
    "assistant-hud-panel",
    "assistant-hud-metrics",
    "assistant-hud-goals",
    "assistant-hud-changes",
    "assistant-tier-switcher",
    "assistant-tier-popover",
    "assistant-tier-bypass",
    "assistant-tier-autorder",
    "assistant-model-switcher-btn",
    "assistant-model-popover",
    "assistant-tool-wave",
    "proposal-effect-preview",
    "proposal-ops-details",
  ]) {
    assert.ok(drawer.includes(testId), `AssistantDrawer 缺少 ${testId}`);
  }

  for (const govTool of [
    "governance_start",
    "governance_view",
    "governance_plan",
    "governance_delegate",
    "governance_organize",
    "governance_decide",
    "governance_sign",
    "governance_report",
    "update_goal_checklist",
    "register_wait_hook",
    "wait_for_hooks",
    "list_wait_hooks",
    "cancel_wait_hook",
  ]) {
    assert.match(drawer, new RegExp(`${govTool}:\\s*"`), `AssistantDrawer 缺少工具标签 ${govTool}`);
  }
});

test("Wave SW-1：AI 助手对话中的 GOVERNANCE_TURN_STATE_BEGIN 合成提示默认折叠为单行活动条且保留完整调试载荷", () => {
  const msgListPath = fileURLToPath(new URL("../features/assistant/AssistantMessageList.tsx", import.meta.url));
  const msgListSrc = readFileSync(msgListPath, "utf8");
  const cssSrc = readFileSync(
    fileURLToPath(new URL("../styles/05-features/assistant-and-modals.css", import.meta.url)),
    "utf8",
  );

  // 1. 静态 JSX 与样式结构检查
  assert.match(msgListSrc, /className="assistant-gov-turn-row"/);
  assert.match(msgListSrc, /data-testid="assistant-gov-turn-pill"/);
  assert.match(msgListSrc, /<UiIcon name="layers" size=\{12\} \/>/);
  assert.match(msgListSrc, /治理回合 · 订单/);
  assert.match(msgListSrc, /治理系统回合/);
  assert.match(msgListSrc, /展开详情/);
  assert.doesNotMatch(
    msgListSrc,
    /<details\s+className="assistant-gov-turn-row"[^>]*\bopen\b/,
    "治理回合提示行必须默认折叠，不得带 open 属性",
  );

  const govCssStart = cssSrc.indexOf(".assistant-gov-turn-row");
  assert.ok(govCssStart >= 0, "assistant-and-modals.css 必须定义 .assistant-gov-turn-row 样式");
  const govCssBlock = cssSrc.slice(govCssStart);
  assert.match(govCssBlock, /\.assistant-gov-turn-summary/);
  assert.match(govCssBlock, /\.assistant-gov-turn-pre/);
  assert.doesNotMatch(
    govCssBlock,
    /#[0-9a-fA-F]{3,8}\b/,
    ".assistant-gov-turn-row CSS 区块必须纯用语义 token，零裸 hex 颜色",
  );

  // 2. 运行时验证 parseGovernanceTurnPrompt 对真实合成提示、残缺提示与普通用户消息的解析
  const sf = ts.createSourceFile(msgListPath, msgListSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const constTexts: string[] = [];
  let fnText = "";
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      const names = stmt.declarationList.declarations
        .map((d) => (ts.isIdentifier(d.name) ? d.name.text : ""))
        .filter((n) => n.startsWith("GOV_TURN_"));
      if (names.length > 0) constTexts.push(stmt.getText(sf));
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === "parseGovernanceTurnPrompt") {
      fnText = stmt.getText(sf).replace(/^export\s+/, "");
    }
  }
  assert.ok(fnText.length > 0, "AssistantMessageList.tsx 必须包含 parseGovernanceTurnPrompt");
  const jsCode = ts.transpileModule(`${constTexts.join("\n")}\n${fnText}\nreturn parseGovernanceTurnPrompt;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const parseGovernanceTurnPrompt = new Function(jsCode)() as (content: string) => {
    orderId: string | null;
    attempt: number | null;
    objective: string | null;
    displayPayload: string;
  } | null;

  assert.equal(parseGovernanceTurnPrompt("帮我优化这个产线节点布局"), null, "普通用户消息不得误判为治理回合");

  const fullPrompt = [
    "[治理回合 · 系统自动触发]",
    "你是 AI 助手根（threadId=th-1），正在处理根任务 ord-42（第 2 次尝试）。",
    "GOVERNANCE_TURN_STATE_BEGIN",
    JSON.stringify({ claim: { orderId: "ord-42", attempt: 2, objective: "交付版本总结" }, pendingRequests: [] }),
    "GOVERNANCE_TURN_STATE_END",
  ].join("\n");
  const parsed = parseGovernanceTurnPrompt(fullPrompt);
  assert.ok(parsed);
  assert.equal(parsed.orderId, "ord-42");
  assert.equal(parsed.attempt, 2);
  assert.equal(parsed.objective, "交付版本总结");
  assert.match(parsed.displayPayload, /"orderId": "ord-42"/);
  assert.match(parsed.displayPayload, /\[治理回合 · 系统自动触发\]/);

  const fallbackPrompt = "[治理回合 · 系统自动触发]\n当前没有待决项。";
  const parsedFallback = parseGovernanceTurnPrompt(fallbackPrompt);
  assert.ok(parsedFallback);
  assert.equal(parsedFallback.orderId, null);
  assert.equal(parsedFallback.displayPayload, fallbackPrompt);
});
