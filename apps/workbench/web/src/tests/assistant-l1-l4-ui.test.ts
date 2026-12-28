/**
 * AssistantDrawer L1–L4 前端体验升级单元测试与静态接线门禁：
 * - L4 三档权限切换器（readonly / copilot / autonomous）+ localStorage 持久化 + send_message 透传
 * - L1–L4 工程快捷芯片 + 实时多步进度条（已完成 N 步 / 当前工具中文名 / 停止按钮）
 * - L1 多模态图片附件选择器（mounts.tree + 最多 4 张可移除胶囊 + 发送后清空）
 * - L3 待审批闸门内联提示横幅 + 一键「让 AI 研判审批」
 * - 全部 34 项后端工具自然中文映射（22 既有 + 12 新增）+ 写操作工具完成后自动刷新画布
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readAssistantUnitSources, readWorkbenchStylesBundle } from "./support/read-sources.ts";
import {
  ASSISTANT_MUTATION_TOOLS,
  ASSISTANT_PERMISSION_TIER_KEY,
  isAssistantMutationTool,
  readAssistantPermissionTier,
  writeAssistantPermissionTier,
  type AssistantPermissionTier,
  type KeyValueStorageLike,
} from "../api/transport.ts";

function makeMemoryStorage(initial: Record<string, string> = {}): KeyValueStorageLike & { dump: Record<string, string> } {
  const dump: Record<string, string> = { ...initial };
  return {
    dump,
    getItem: (key: string) => (key in dump ? dump[key]! : null),
    setItem: (key: string, value: string) => {
      dump[key] = value;
    },
  };
}

test("L4 权限档位持久化：默认 copilot，支持 readonly / copilot / autonomous 读写与非法值兜底", () => {
  assert.equal(ASSISTANT_PERMISSION_TIER_KEY, "calcite.assistant.permissionTier");

  const emptyStore = makeMemoryStorage();
  assert.equal(readAssistantPermissionTier(emptyStore), "copilot");

  const tiers: AssistantPermissionTier[] = ["readonly", "copilot", "autonomous"];
  for (const tier of tiers) {
    writeAssistantPermissionTier(tier, emptyStore);
    assert.equal(emptyStore.dump["calcite.assistant.permissionTier"], tier);
    assert.equal(readAssistantPermissionTier(emptyStore), tier);
  }

  // 非法值与 null storage 均安全回退为 copilot
  assert.equal(readAssistantPermissionTier(makeMemoryStorage({ [ASSISTANT_PERMISSION_TIER_KEY]: "invalid" })), "copilot");
  assert.equal(readAssistantPermissionTier(null), "copilot");
});

test("L4 权限档位 UI 与 RPC 接线：三档切换器 testid、提示语与 assistant.send_message 透传 permissionTier", () => {
  const drawer = readAssistantUnitSources();
  assert.match(drawer, /data-testid="assistant-tier-switcher"/);
  assert.match(drawer, /testId:\s*"assistant-tier-readonly"/);
  assert.match(drawer, /testId:\s*"assistant-tier-copilot"/);
  assert.match(drawer, /testId:\s*"assistant-tier-autonomous"/);
  assert.match(drawer, /只读顾问：仅查阅、诊断与给提案，绝不改图或发起运行/);
  assert.match(drawer, /半自动副驾驶（推荐）：草稿改图、排版与试跑，关键操作需你确认/);
  assert.match(drawer, /自主实验模式：在预算上限内自动试跑与迭代修复，不污染正式产物/);
  assert.match(drawer, /自主实验模式 · 试跑仅写试跑记录，预算上限 \$5/);

  // assistant.send_message 必须透传 permissionTier 与 attachments
  const sendBlock = drawer.match(/transport\.rpc<\{ turnId: string; threadId: string \}>\("assistant\.send_message",\s*\{[\s\S]*?\}\);/);
  assert.ok(sendBlock, "应存在 assistant.send_message RPC 调用");
  assert.match(sendBlock[0], /permissionTier/);
  assert.match(sendBlock[0], /attachments/);
});

test("L1–L4 工具中文标签：全部 34 项工具（含 12 项新增工具）映射齐全且卡片保留原始工具名 tooltip", () => {
  const drawer = readAssistantUnitSources();
  assert.match(drawer, /export function formatAssistantToolName\(toolName: string\): string/);

  const existing22: Array<[string, string]> = [
    ["list_prefabs", "查询预制件库"],
    ["inspect_node", "查看节点配置"],
    ["validate_ops", "校验图变更"],
    ["submit_proposal", "提交改图提案"],
    ["list_runs", "查看运行列表"],
    ["inspect_run_view", "查看运行详情"],
    ["inspect_tool_traces", "核查工具留痕"],
    ["inspect_slot_entries", "查看节点产出"],
    ["inspect_blackboard", "查看共享黑板"],
    ["list_configured_models", "查看可用模型"],
    ["ask_clarification", "向你澄清确认"],
    ["list_workspace_graphs", "查看项目产线"],
    ["list_mounts", "查看外部目录"],
    ["browse_directory", "浏览目录结构"],
    ["read_workspace_file", "读取工作区文件"],
    ["search_workspace_files", "检索工作区文件"],
    ["read_project_context", "读取项目上下文"],
    ["start_run", "发起试运行"],
    ["stop_run", "中止运行"],
    ["inspect_acceptance", "查看验收标准"],
    ["compare_acceptance", "逐条比对验收"],
    ["apply_proposal", "应用草稿变更"],
  ];

  const new12: Array<[string, string]> = [
    ["edit_chamber", "编辑子流程"],
    ["wrap_into_chamber", "封装为子流程"],
    ["arrange_layout", "整理画布布局"],
    ["control_node_state", "节点状态控制"],
    ["start_chamber_test", "子流程试跑"],
    ["inspect_media_asset", "查看媒体素材"],
    ["compare_runs", "对比两次运行"],
    ["inspect_run_metrics", "运行效率体检"],
    ["update_knowledge", "沉淀知识/错题"],
    ["manage_workbench_assets", "产线/预制件/版本管理"],
    ["list_tools_and_mcp", "查看工具与 MCP"],
    ["manage_pending_gates", "人工审批闸门"],
  ];

  for (const [tool, label] of [...existing22, ...new12]) {
    const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(
      drawer,
      new RegExp(`${tool}:\\s*"${escapedLabel}"`),
      `AssistantDrawer.tsx 必须映射工具 ${tool} → ${label}`,
    );
  }

  // 工具卡片展示中文名，title 保留原始 tool 名
  assert.match(drawer, /<b title=\{part\.tool\}>\{formatAssistantToolName\(part\.tool\)\}<\/b>/);
  assert.match(drawer, /<b title=\{tool\.tool\}>\{formatAssistantToolName\(tool\.tool\)\}<\/b>/);
});

test("L1–L4 快捷动作芯片、实时多步进度条、待审批横幅与多模态图片附件接线", () => {
  const drawer = readAssistantUnitSources();

  // 4 个升级快捷芯片
  assert.match(drawer, /icon: "search",\s*label: "一键排障"/);
  assert.match(drawer, /icon: "zap",\s*label: "效率体检"/);
  assert.match(drawer, /icon: "layout",\s*label: "整理画布"/);
  assert.match(drawer, /icon: "flask",\s*label: "试跑验证"/);

  // 已按 UX 精简去除冗余顶部/进度横条，改为每行悬浮会话菜单（置顶 / 编辑名称 / 删除）
  assert.doesNotMatch(drawer, /data-testid="assistant-live-progress"/);
  assert.doesNotMatch(drawer, /data-testid="assistant-tier-hint"/);
  assert.match(drawer, /data-testid=\{`assistant-thread-more-\$\{thread\.threadId\}`\}/);
  assert.match(drawer, /assistant\.rename_thread/);

  // L3 待审批闸门横幅 + AI 研判按钮
  assert.match(drawer, /server\.pendingGates\.length > 0/);
  assert.match(drawer, /data-testid="assistant-pending-gate-banner"/);
  assert.match(drawer, /项流程等待人工确认/);
  assert.match(drawer, /data-testid="assistant-gate-review-btn"/);
  assert.match(drawer, /让 AI 研判审批/);
  assert.match(drawer, /manage_pending_gates\(action="list"\)/);

  // L1 多模态图片附件选择器与胶囊
  assert.match(drawer, /data-testid="assistant-attach-media-btn"/);
  assert.match(drawer, /data-testid="assistant-attachment-chip"/);
  assert.match(drawer, /"mounts\.tree",\s*\{\s*alias:\s*"workspace",\s*mediaOnly:\s*true,\s*depth:\s*2\s*\}/);
  assert.match(drawer, /MAX_ASSISTANT_ATTACHMENTS = 4/);
  assert.match(drawer, /setAttachments\(\[\]\)/);
});

test("SSE 写操作工具完成后自动刷新画布：精确覆盖 6 个写工具且排除只读工具与失败态", () => {
  const mutationTools = [
    "arrange_layout",
    "edit_chamber",
    "wrap_into_chamber",
    "control_node_state",
    "apply_proposal",
    "manage_workbench_assets",
  ];
  assert.equal(ASSISTANT_MUTATION_TOOLS.size, 6);
  for (const tool of mutationTools) {
    assert.equal(isAssistantMutationTool(tool), true, `${tool} 应触发画布自动刷新`);
  }
  assert.equal(isAssistantMutationTool("inspect_node"), false);
  assert.equal(isAssistantMutationTool("inspect_run_metrics"), false);
  assert.equal(isAssistantMutationTool(undefined), false);

  const drawer = readAssistantUnitSources();
  assert.match(
    drawer,
    /if \(event\.type === "assistant_tool_end"\)[\s\S]*?!event\.isError && \(?isAssistantMutationTool\(endedTool\)[\s\S]*?onRefreshRef\.current\(\)/,
  );
});

test("L1–L4 助手样式门禁：tier-bar / tier-btn / gate-banner / live-progress / attach-chips 均已定义", () => {
  const css = readWorkbenchStylesBundle();
  assert.match(css, /\.assistant-tier-bar\s*\{/);
  assert.match(css, /\.assistant-tier-btn\s*\{/);
  assert.match(css, /\.assistant-gate-banner\s*\{/);
  assert.match(css, /\.assistant-live-progress\s*\{/);
  assert.match(css, /\.assistant-attach-chips\s*\{/);
});
