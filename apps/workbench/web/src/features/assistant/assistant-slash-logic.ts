/**
 * Wave E · AI 助手输入框 `/` 斜杠命令目录纯函数逻辑（无 JSX，可供 `node --test` 直接单测）。
 */
import type { SlashCommandView } from "./assistant-agents-api.ts";

export const DEFAULT_CLIENT_SLASH_COMMANDS: readonly SlashCommandView[] = [
  {
    id: "builtin:goal",
    name: "goal",
    source: "builtin",
    category: "automation",
    mode: "goal",
    description: "Autonomous goal loop: AI builds Plan table & steps, drives to completion with wait/hook reactive waiting",
    descriptionZh: "长程自治目标循环：创建 Goal 防停滞推进，自行拆解计划表与多组 Step，支持 wait/hook 多头监听",
    argumentHint: "<objective> [--max-rounds=4]",
    argumentHintZh: "<目标描述>",
    maxRounds: 4,
  },
  {
    id: "builtin:plan",
    name: "plan",
    source: "builtin",
    category: "workflow",
    mode: "plan",
    description: "Read-only exploration & formal Plan Book with grouped executable steps before making edits",
    descriptionZh: "规划计划书：只读调研后编写正式计划书（需求解析）与下属多组 Step",
    argumentHint: "<requirement>",
    argumentHintZh: "<需求描述>",
  },
  {
    id: "builtin:team",
    name: "team",
    source: "builtin",
    category: "automation",
    mode: "prompt",
    description: "Launch a multi-agent swarm team from enabled subagents & external CLIs",
    descriptionZh: "拉起蜂群协作：并行调度子智能体与外置 CLI",
    argumentHint: "<task>",
    argumentHintZh: "<并行任务>",
  },
  {
    id: "builtin:mission",
    name: "mission",
    source: "builtin",
    category: "automation",
    mode: "client",
    description: "Escalate objective into a Mission Room governance order with worktree isolation",
    descriptionZh: "升格指挥部：发起带 Worktree 隔离的治理工单",
    argumentHint: "<objective>",
    argumentHintZh: "<大型工程目标>",
  },
  {
    id: "builtin:compact",
    name: "compact",
    source: "builtin",
    category: "context",
    mode: "client",
    description: "Compact conversation history into a rolling summary immediately",
    descriptionZh: "一键压缩当前会话历史，释放上下文 Token",
  },
  {
    id: "builtin:schedule",
    name: "schedule",
    source: "builtin",
    category: "automation",
    mode: "prompt",
    description: "Create a recurring cron, interval, or file-watch automation trigger",
    descriptionZh: "创建定时/文件监听自动化任务（可唤醒助手）",
    argumentHint: "<schedule & task>",
    argumentHintZh: "<周期 + 任务>",
  },
  {
    id: "builtin:learn",
    name: "learn",
    source: "builtin",
    category: "context",
    mode: "prompt",
    description: "Save a lesson, convention, or workflow to memory & Vault",
    descriptionZh: "沉淀经验：写入长期记忆与全局知识仓库",
    argumentHint: "<lesson>",
    argumentHintZh: "<要记住的规则>",
  },
  {
    id: "builtin:review",
    name: "review",
    source: "builtin",
    category: "ide",
    mode: "prompt",
    description: "Review active file, selection, or Git diff for bugs & regressions",
    descriptionZh: "代码审查：检查当前文件、选区或 Git 变更隐患",
    argumentHint: "[focus]",
    argumentHintZh: "[可选焦点]",
  },
  {
    id: "builtin:fix",
    name: "fix",
    source: "builtin",
    category: "ide",
    mode: "prompt",
    description: "Diagnose and fix active LSP diagnostics or failing tests",
    descriptionZh: "诊断修复：自动修复当前报错或失败测试",
    argumentHint: "[target]",
    argumentHintZh: "[可选目标]",
  },
  {
    id: "builtin:checkpoint",
    name: "checkpoint",
    source: "builtin",
    category: "ide",
    mode: "client",
    description: "Inspect recent AI file checkpoints & 1-click revert",
    descriptionZh: "文件回滚点：查看并一键撤回近期子智能体改动",
  },
];

/** 仅当输入框开头正在键入 `/cmd`（不含空格）时触发斜杠目录，避免误触文件路径中的 `/`。 */
export function extractActiveSlashQuery(
  text: string,
  caret: number,
): { start: number; end: number; query: string } | null {
  if (caret <= 0 || caret > text.length) return null;
  const before = text.slice(0, caret);
  const m = /^\/([a-zA-Z0-9_-]*)$/.exec(before);
  if (!m) return null;
  return { start: 0, end: caret, query: m[1] ?? "" };
}

export function filterSlashCommands(
  commands: readonly SlashCommandView[],
  query: string,
): SlashCommandView[] {
  const source = commands.length > 0 ? commands : DEFAULT_CLIENT_SLASH_COMMANDS;
  const q = query.trim().toLowerCase();
  if (!q) return [...source];
  const scored: Array<{ cmd: SlashCommandView; score: number }> = [];
  for (const cmd of source) {
    const name = cmd.name.toLowerCase();
    const zh = cmd.descriptionZh.toLowerCase();
    const en = cmd.description.toLowerCase();
    if (name === q) scored.push({ cmd, score: 100 });
    else if (name.startsWith(q)) scored.push({ cmd, score: 80 });
    else if (name.includes(q)) scored.push({ cmd, score: 60 });
    else if (zh.includes(q) || en.includes(q)) scored.push({ cmd, score: 40 });
  }
  return scored.sort((a, b) => b.score - a.score || a.cmd.name.localeCompare(b.cmd.name)).map((s) => s.cmd);
}

export type ClientSlashAction =
  | { kind: "compact"; customSummary?: string }
  | { kind: "mission"; objective: string }
  | { kind: "checkpoint" };

/** 识别适合前端即刻响应的客户端斜杠动作（`/compact`、`/mission`、`/checkpoint`）。 */
export function parseClientSlashAction(rawText: string): ClientSlashAction | null {
  const m = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(rawText.trim());
  if (!m) return null;
  const name = m[1]!.toLowerCase();
  const args = (m[2] ?? "").trim();
  if (name === "compact") return { kind: "compact", ...(args ? { customSummary: args } : {}) };
  if (name === "mission") return { kind: "mission", objective: args };
  if (name === "checkpoint") return { kind: "checkpoint" };
  return null;
}

export function formatSlashInsertText(cmd: SlashCommandView): string {
  if (cmd.name === "compact" || cmd.name === "checkpoint") return `/${cmd.name}`;
  return `/${cmd.name} `;
}
