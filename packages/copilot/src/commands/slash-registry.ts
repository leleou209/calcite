/**
 * @calcite/copilot/commands —— AI 助手 `/` 斜杠命令目录与自定义 Markdown 技能注册表。
 *
 * - 内置 10 条高频命令（`/goal`、`/plan`、`/team`、`/mission`、`/compact`、`/schedule`、`/learn`、`/review`、`/fix`、`/checkpoint`）；
 * - 自动扫描项目级 `<workspace>/.calcite/commands/*.md` 与用户级 `~/.calcite/commands/*.md` 自定义技能文件；
 * - 支持轻量 YAML frontmatter（`description` / `descriptionZh` / `argumentHint` / `mode` / `toolGroups` / `maxRounds`）
 *   以及 `{{args}}` / `$ARGUMENTS` 模板变量插值；
 * - 供前台聊天输入与后端定时/文件监听触发器共享展开逻辑。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { AssistantToolGroupId } from "../tools/tool-groups.ts";

export type SlashCommandCategory = "automation" | "workflow" | "context" | "ide" | "custom";
export type SlashCommandMode = "prompt" | "goal" | "plan" | "client";

export interface SlashCommandDef {
  id: string;
  /** 不带前导 `/` 的命令名，如 `goal`、`plan`、`daily-report` */
  name: string;
  source: "builtin" | "workspace" | "user";
  category: SlashCommandCategory;
  mode: SlashCommandMode;
  description: string;
  descriptionZh: string;
  argumentHint?: string;
  argumentHintZh?: string;
  toolGroups?: AssistantToolGroupId[];
  maxRounds?: number;
  filePath?: string;
  template?: string;
}

export interface ExpandedSlashCommand {
  matched: boolean;
  command?: SlashCommandDef;
  rawArgs: string;
  expandedPrompt: string;
  forceReadonly?: boolean;
  goalConfig?: {
    objective: string;
    maxRounds: number;
  };
  planConfig?: {
    objective: string;
  };
  activateGroups?: AssistantToolGroupId[];
}

export const BUILTIN_SLASH_COMMANDS: readonly SlashCommandDef[] = [
  {
    id: "builtin:goal",
    name: "goal",
    source: "builtin",
    category: "automation",
    mode: "goal",
    description: "Autonomous multi-round goal loop: AI builds Plan table & steps, drives to completion with wait/hook reactive waiting",
    descriptionZh: "长程自治目标循环：创建 Goal 激发防停滞持续推进，由 AI 自行拆解需求解析与多组 Plan/Step 表，支持 wait/hook 多头监听唤醒",
    argumentHint: "<objective> [--max-rounds=4]",
    argumentHintZh: "<目标描述> [--max-rounds=4]",
    toolGroups: ["subagent_team", "automation_apps_cli", "deep_debug", "wait_hooks"],
    maxRounds: 4,
  },
  {
    id: "builtin:plan",
    name: "plan",
    source: "builtin",
    category: "workflow",
    mode: "plan",
    description: "Read-only exploration & formal Plan Book with grouped executable steps before making edits",
    descriptionZh: "规划计划书：只读调研后编写正式计划书（需求解析/方案说明）与下属多组 Step",
    argumentHint: "<requirement>",
    argumentHintZh: "<需求或改造目标>",
    toolGroups: ["subagent_team"],
  },
  {
    id: "builtin:team",
    name: "team",
    source: "builtin",
    category: "automation",
    mode: "prompt",
    description: "Launch a multi-agent swarm team from enabled subagents & external CLIs",
    descriptionZh: "拉起蜂群协作：从已启用的子智能体与外置 CLI 中并行分工并汇总",
    argumentHint: "<task>",
    argumentHintZh: "<需要并行攻坚的任务>",
    toolGroups: ["subagent_team"],
  },
  {
    id: "builtin:mission",
    name: "mission",
    source: "builtin",
    category: "automation",
    mode: "client",
    description: "Escalate a large objective into a Mission Room governance order with worktree isolation",
    descriptionZh: "升格指挥部：创建带 Worktree 隔离的监督扩散多步治理单",
    argumentHint: "<objective>",
    argumentHintZh: "<大型工程目标>",
  },
  {
    id: "builtin:compact",
    name: "compact",
    source: "builtin",
    category: "context",
    mode: "client",
    description: "Compact conversation history into a rolling summary to free context tokens",
    descriptionZh: "一键压缩当前会话历史为滚动摘要，立刻释放上下文 Token",
  },
  {
    id: "builtin:schedule",
    name: "schedule",
    source: "builtin",
    category: "automation",
    mode: "prompt",
    description: "Create a recurring cron, interval, or file-watch automation trigger",
    descriptionZh: "创建定时/周期/文件监听自动化触发器（支持唤醒助手或运行产线）",
    argumentHint: "<schedule & task>",
    argumentHintZh: "<周期或触发条件 + 任务>",
    toolGroups: ["automation_apps_cli"],
  },
  {
    id: "builtin:learn",
    name: "learn",
    source: "builtin",
    category: "context",
    mode: "prompt",
    description: "Persist a convention, pitfall, or lesson to long-term memory or Vault",
    descriptionZh: "沉淀经验：将踩坑记录、工程约束或偏好写入长期记忆与全局知识库",
    argumentHint: "<lesson or rule>",
    argumentHintZh: "<要记住的规则或经验>",
    toolGroups: ["memory_secrets", "vault_kb"],
  },
  {
    id: "builtin:review",
    name: "review",
    source: "builtin",
    category: "ide",
    mode: "prompt",
    description: "Review active file, selection, or Git diff for bugs, regressions, and hygiene",
    descriptionZh: "代码审查：基于当前文件、选区或 Git 变更排查缺陷与架构隐患",
    argumentHint: "[focus area]",
    argumentHintZh: "[可选：重点关注方向]",
    toolGroups: ["subagent_team"],
  },
  {
    id: "builtin:fix",
    name: "fix",
    source: "builtin",
    category: "ide",
    mode: "prompt",
    description: "Diagnose and fix active LSP diagnostics, compiler errors, or failing tests",
    descriptionZh: "诊断修复：自动定位当前文件 LSP 报错或失败测试并派 Builder 修复验证",
    argumentHint: "[error or target]",
    argumentHintZh: "[可选：报错信息或文件路径]",
    toolGroups: ["subagent_team", "deep_debug"],
  },
  {
    id: "builtin:checkpoint",
    name: "checkpoint",
    source: "builtin",
    category: "ide",
    mode: "client",
    description: "Inspect recent AI file-write checkpoints and 1-click revert edits",
    descriptionZh: "文件回滚点：查看近期子智能体改盘快照并支持一键撤回",
  },
];

const SAFE_COMMAND_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
const VALID_TOOL_GROUPS = new Set<AssistantToolGroupId>([
  "vault_kb",
  "memory_secrets",
  "automation_apps_cli",
  "vcs_chambers",
  "deep_debug",
  "subagent_team",
  "wait_hooks",
]);

export function resolveUserCommandsDir(override?: string): string {
  const fromEnv = override?.trim() || process.env.CALCITE_USER_COMMANDS_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(homedir(), ".calcite", "commands");
}

export function resolveWorkspaceCommandsDir(workspaceDir: string): string {
  return join(resolve(workspaceDir), ".calcite", "commands");
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, "");
    if (key) meta[key] = val;
  }
  return { meta, body: match[2]!.trim() };
}

function scanCommandsDir(dir: string, source: "workspace" | "user"): SlashCommandDef[] {
  if (!dir || !existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: SlashCommandDef[] = [];
  for (const file of entries) {
    if (!file.toLowerCase().endsWith(".md")) continue;
    const stem = basename(file, ".md").trim().toLowerCase();
    if (!SAFE_COMMAND_NAME_RE.test(stem)) continue;
    const abs = join(dir, file);
    try {
      const raw = readFileSync(abs, "utf8");
      const { meta, body } = parseFrontmatter(raw);
      const modeRaw = (meta.mode ?? "prompt").toLowerCase();
      const mode: SlashCommandMode =
        modeRaw === "goal" || modeRaw === "plan" ? modeRaw : "prompt";
      const groupsRaw = (meta.toolGroups ?? "")
        .split(/[,\s]+/)
        .map((s) => s.trim() as AssistantToolGroupId)
        .filter((s) => VALID_TOOL_GROUPS.has(s));
      const maxRoundsNum = Number.parseInt(meta.maxRounds ?? "", 10);
      const firstLine = body.split(/\r?\n/).find((l) => l.trim().length > 0)?.replace(/^#+\s*/, "").trim() ?? "";
      const desc = meta.description || firstLine.slice(0, 100) || `Custom command /${stem}`;
      const descZh = meta.descriptionZh || meta.description || firstLine.slice(0, 100) || `自定义技能 /${stem}`;
      out.push({
        id: `${source}:${stem}`,
        name: stem,
        source,
        category: "custom",
        mode,
        description: desc,
        descriptionZh: descZh,
        ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
        ...(meta.argumentHintZh ? { argumentHintZh: meta.argumentHintZh } : {}),
        ...(groupsRaw.length > 0 ? { toolGroups: groupsRaw } : {}),
        ...(Number.isFinite(maxRoundsNum) && maxRoundsNum >= 1 ? { maxRounds: Math.min(8, maxRoundsNum) } : {}),
        filePath: abs,
        template: body,
      });
    } catch {
      /* skip unreadable custom command */
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function listSlashCommands(
  workspaceDir: string,
  opts: { userCommandsDir?: string } = {},
): SlashCommandDef[] {
  const byName = new Map<string, SlashCommandDef>();
  for (const cmd of BUILTIN_SLASH_COMMANDS) byName.set(cmd.name, cmd);
  for (const cmd of scanCommandsDir(resolveUserCommandsDir(opts.userCommandsDir), "user")) {
    if (!byName.has(cmd.name) || byName.get(cmd.name)?.source !== "builtin") byName.set(cmd.name, cmd);
  }
  for (const cmd of scanCommandsDir(resolveWorkspaceCommandsDir(workspaceDir), "workspace")) {
    if (!byName.has(cmd.name) || byName.get(cmd.name)?.source !== "builtin") byName.set(cmd.name, cmd);
  }
  return [...byName.values()];
}

export function saveCustomSlashCommand(
  workspaceDir: string,
  input: {
    name: string;
    scope?: "workspace" | "user";
    description?: string;
    descriptionZh?: string;
    argumentHint?: string;
    mode?: "prompt" | "goal" | "plan";
    maxRounds?: number;
    toolGroups?: AssistantToolGroupId[];
    body: string;
    userCommandsDir?: string;
  },
): SlashCommandDef {
  const cleanName = input.name.trim().replace(/^\/+/, "").toLowerCase();
  if (!SAFE_COMMAND_NAME_RE.test(cleanName)) {
    throw new Error(`非法命令名 "${input.name}"：仅允许字母、数字、连字符和下划线（最长 48 字符）`);
  }
  if (BUILTIN_SLASH_COMMANDS.some((c) => c.name === cleanName)) {
    throw new Error(`命令 "/${cleanName}" 为内置保留命令，请换一个自定义名称`);
  }
  const body = input.body.trim();
  if (!body) throw new Error("技能正文模板不能为空");

  const scope = input.scope === "user" ? "user" : "workspace";
  const dir =
    scope === "user" ? resolveUserCommandsDir(input.userCommandsDir) : resolveWorkspaceCommandsDir(workspaceDir);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `${cleanName}.md`);

  const fmLines = ["---"];
  if (input.description?.trim()) fmLines.push(`description: ${input.description.trim()}`);
  if (input.descriptionZh?.trim()) fmLines.push(`descriptionZh: ${input.descriptionZh.trim()}`);
  if (input.argumentHint?.trim()) fmLines.push(`argumentHint: ${input.argumentHint.trim()}`);
  if (input.mode && input.mode !== "prompt") fmLines.push(`mode: ${input.mode}`);
  if (input.maxRounds && input.maxRounds >= 1) fmLines.push(`maxRounds: ${Math.min(8, Math.round(input.maxRounds))}`);
  if (input.toolGroups && input.toolGroups.length > 0) fmLines.push(`toolGroups: ${input.toolGroups.join(", ")}`);
  fmLines.push("---", "", body, "");

  const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  writeFileSync(tmp, fmLines.join("\n"), "utf8");
  renameSync(tmp, target);

  const saved = scanCommandsDir(dir, scope).find((c) => c.name === cleanName);
  if (!saved) throw new Error(`保存技能失败：${cleanName}`);
  return saved;
}

export function deleteCustomSlashCommand(
  workspaceDir: string,
  name: string,
  scope: "workspace" | "user" = "workspace",
  opts: { userCommandsDir?: string } = {},
): boolean {
  const cleanName = name.trim().replace(/^\/+/, "").toLowerCase();
  if (!SAFE_COMMAND_NAME_RE.test(cleanName)) return false;
  const dir =
    scope === "user" ? resolveUserCommandsDir(opts.userCommandsDir) : resolveWorkspaceCommandsDir(workspaceDir);
  const target = join(dir, `${cleanName}.md`);
  if (!existsSync(target)) return false;
  rmSync(target, { force: true });
  return true;
}

function parseGoalArgs(rawArgs: string, defaultRounds = 4): { objective: string; maxRounds: number } {
  let maxRounds = defaultRounds;
  const objective = rawArgs
    .replace(/--(?:max-)?rounds[=\s]+(\d+)/gi, (_m, n: string) => {
      const parsed = Number.parseInt(n, 10);
      if (Number.isFinite(parsed) && parsed >= 1) maxRounds = Math.min(8, parsed);
      return "";
    })
    .trim();
  return { objective, maxRounds };
}

export function expandSlashCommand(
  workspaceDir: string,
  rawInput: string,
  opts: { userCommandsDir?: string } = {},
): ExpandedSlashCommand {
  const trimmed = rawInput.trim();
  const match = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return { matched: false, rawArgs: "", expandedPrompt: rawInput };

  const cmdName = match[1]!.toLowerCase();
  const rawArgs = (match[2] ?? "").trim();
  const all = listSlashCommands(workspaceDir, opts);
  const cmd = all.find((c) => c.name === cmdName);
  if (!cmd) return { matched: false, rawArgs, expandedPrompt: rawInput };

  if (cmd.source !== "builtin" && cmd.template) {
    const rendered = cmd.template.includes("{{args}}") || cmd.template.includes("$ARGUMENTS")
      ? cmd.template.replace(/\{\{\s*args\s*\}\}/g, rawArgs).replace(/\$ARGUMENTS/g, rawArgs)
      : rawArgs
        ? `${cmd.template}\n\n[用户补充参数]\n${rawArgs}`
        : cmd.template;
    if (cmd.mode === "goal") {
      const parsed = parseGoalArgs(rawArgs || cmd.descriptionZh, cmd.maxRounds ?? 4);
      return {
        matched: true,
        command: cmd,
        rawArgs,
        expandedPrompt: `[长程自治目标 · /${cmd.name}]\n${rendered}\n\n执行协议：先调用 \`update_goal_checklist(mode="goal", goal=..., planDoc=..., plans=[...])\` 写清需求解析说明并建立多组 Plan 表与下属 Step，再持续推进执行并运行核验（遇异步耗时任务可用 \`register_wait_hook\` + \`wait_for_hooks\` 多头监听进入等待并在条件命中时主动唤醒）；全部验证通过后调用 \`update_goal_checklist(complete=true)\` 并输出验收总结。`,
        goalConfig: { objective: parsed.objective || cmd.descriptionZh, maxRounds: parsed.maxRounds },
        activateGroups: cmd.toolGroups ?? ["subagent_team", "automation_apps_cli", "deep_debug", "wait_hooks"],
      };
    }
    if (cmd.mode === "plan") {
      const planObj = rawArgs || cmd.descriptionZh;
      return {
        matched: true,
        command: cmd,
        rawArgs,
        forceReadonly: true,
        planConfig: { objective: planObj },
        expandedPrompt: `[计划书规划模式 · /${cmd.name} · 仅只读调研，不改盘不改图]\n${rendered}\n\n执行协议：先用只读工具或只读 Explore 完成调研，随后必须调用 \`update_goal_checklist(mode="plan", goal=..., planDoc="完整计划书与需求解析说明", plans=[{ id, title, outcome, steps: [{ id, title, status: "pending" }] }])\` 写下正式计划书及下属多组 Step（所有 Step 保持 pending），呈现给用户供审阅或直接推进。`,
        ...(cmd.toolGroups ? { activateGroups: cmd.toolGroups } : {}),
      };
    }
    return {
      matched: true,
      command: cmd,
      rawArgs,
      expandedPrompt: rendered,
      ...(cmd.toolGroups ? { activateGroups: cmd.toolGroups } : {}),
    };
  }

  switch (cmd.name) {
    case "goal": {
      const { objective, maxRounds } = parseGoalArgs(rawArgs, cmd.maxRounds ?? 4);
      const effectiveObj = objective || "完成当前上下文中的核心任务并验证通过";
      return {
        matched: true,
        command: cmd,
        rawArgs,
        expandedPrompt: [
          `[长程自治目标循环 /goal · 防停滞持续推进 · 最多 ${maxRounds} 轮]`,
          `用户目标：${effectiveObj}`,
          ``,
          `执行硬协议：`,
          `1. 理解需求并建立 Plan 表：若核心方向存在根本歧义先 \`ask_clarification\` 对齐；一旦明确，立刻调用 \`update_goal_checklist(mode="goal", goal="归纳后的大方向", planDoc="需求解析说明：边界、方案与验收判据", plans=[...])\` 自行拆解为多组 Plan 与下属多组 Step；`,
          `2. 持续落实防停滞：Plan 之间**无需等待用户逐段插手**，沿当前未完成 Plan → Step 持续调用工具 / Explore / Builder / 外置 CLI / 规范改图推进，每步更新 \`update_goal_checklist\` 连接实际步骤与大目标；`,
          `3. 异步任务用 wait/hook 多头监听：若启动了后台产线、子智能体、长构建、文件生成或本地服务，调用 \`register_wait_hook\` 挂载一个或多个条件钩子（支持 file_change / run_status / subagent_done / terminal_output / trigger_fired / http_health），再用 \`wait_for_hooks(timeoutSeconds=..., mode="any")\` 进入零 Token 等待态——定时兜底、任一 Hook 激发即立刻主动结束等待并继续推进；`,
          `4. 客观验收收尾：每个里程碑必须真实验证，全部 Plan 与 Step 验证通过后才调用 \`update_goal_checklist(mode="goal", complete=true, ...)\` 并在答复末尾标注 [GOAL_COMPLETE]。`,
        ].join("\n"),
        goalConfig: { objective: effectiveObj, maxRounds },
        activateGroups: cmd.toolGroups,
      };
    }
    case "plan": {
      const planObj = rawArgs || "分析当前工作区与上下文并制定下一步实施方案";
      return {
        matched: true,
        command: cmd,
        rawArgs,
        forceReadonly: true,
        planConfig: { objective: planObj },
        activateGroups: cmd.toolGroups,
        expandedPrompt: [
          `[计划书模式 /plan · 只读调研后撰写正式计划书与下属多组 Step，暂不修改文件或图谱]`,
          `需求：${planObj}`,
          ``,
          `规划硬协议：`,
          `1. 先用只读工具（或只读 Explore 子智能体）充分调研现状、约束与潜在风险；`,
          `2. 必须调用 \`update_goal_checklist(mode="plan", goal="归纳后的大方向", planDoc="完整计划书（需求解析 / 现状根因 / 技术或画布方案 / 验收标准 / 边界风险）", plans=[{ id, title, outcome, steps: [...] }])\` 持久化计划书与下属多组 Step（所有 Step 保持 "pending"，绝不提前标 done）；`,
          `3. 在回复中清晰呈现计划书核心要点与分组步骤，供用户直接点击「按计划开始推进」或提出修订。`,
        ].join("\n"),
      };
    }
    case "team":
      return {
        matched: true,
        command: cmd,
        rawArgs,
        activateGroups: ["subagent_team"],
        expandedPrompt: [
          `[蜂群协作模式 /team]`,
          `任务：${rawArgs || "对当前工作区关键模块执行多视角并行分析与改进"}`,
          ``,
          `请先调用 \`list_assistant_agents\` 查看当前可用且已启用的子智能体与外置 CLI，拆解为互不冲突的子任务，调用 \`launch_agent_team\` 并行执行并汇总结论与变更文件。`,
        ].join("\n"),
      };
    case "schedule":
      return {
        matched: true,
        command: cmd,
        rawArgs,
        activateGroups: ["automation_apps_cli"],
        expandedPrompt: [
          `[自动化定时/监听任务 /schedule]`,
          `用户要求：${rawArgs || "查看当前已有定时触发器并询问需要新增的自动化任务"}`,
          ``,
          `请使用 \`manage_triggers\`（支持 cron / interval / file_watch，目标类型支持唤醒 AI 助手会话 \`assistant_message\` 或运行产线 \`graph_run\`）列出或创建对应的自动化规则，并明确告知下次触发时间与权限档位。`,
        ].join("\n"),
      };
    case "learn":
      return {
        matched: true,
        command: cmd,
        rawArgs,
        activateGroups: ["memory_secrets", "vault_kb"],
        expandedPrompt: [
          `[沉淀经验 /learn]`,
          `待记录内容：${rawArgs || "提炼本轮对话中解决的关键问题、工程约束与最佳实践"}`,
          ``,
          `请将上述可复用经验通过 \`assistant_memory_save\` 记入长期记忆；若属于团队/项目级手册或长文档规范，请同步通过 \`vault_write\` 归档至全局知识仓库。`,
        ].join("\n"),
      };
    case "review":
      return {
        matched: true,
        command: cmd,
        rawArgs,
        activateGroups: ["subagent_team"],
        expandedPrompt: [
          `[代码与变更审查 /review]`,
          rawArgs ? `重点审查方向：${rawArgs}` : `请优先审查当前激活编辑器文件、选区或工作区 Git 变更。`,
          ``,
          `按严重程度（P0 / P1 / P2）指出真实缺陷、边界漏判、状态不同步或安全隐患，引用精确的 \`文件路径:行号\`，并给出可直接落地的修复建议。`,
        ].join("\n"),
      };
    case "fix":
      return {
        matched: true,
        command: cmd,
        rawArgs,
        activateGroups: ["subagent_team", "deep_debug"],
        expandedPrompt: [
          `[自动诊断与修复 /fix]`,
          rawArgs ? `待修复问题：${rawArgs}` : `请检查当前编辑器文件与 LSP 诊断报错，定位根因并修复。`,
          ``,
          `请先定位根因，再委派 Builder 子智能体做出最小精准修改，并运行相关类型检查或测试确认报错消除。`,
        ].join("\n"),
      };
    default:
      return { matched: true, command: cmd, rawArgs, expandedPrompt: rawInput };
  }
}
