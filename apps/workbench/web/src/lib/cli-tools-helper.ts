/**
 * 工具仓库三来源（内置工具 / MCP / CLI）套件打包与 CLI 助手协作预填纯逻辑。
 *
 * 独立为纯 TS 模块，供 ToolsMcpMenu.tsx 与 node --test 单元测试共同复用。
 */
import type { CliToolCommandSpec, CliToolKitConfig } from "../types.ts";

export type ToolsSourceTab = "builtin" | "mcp" | "cli";

export type CliAssistGoal = "auto_detect" | "cli_anything_wrap" | "import_existing" | "optimize_existing";

export interface CliAssistantPrefillInput {
  appName: string;
  appPath?: string;
  commandHint?: string;
  category?: string;
  goal: CliAssistGoal;
  extraNotes?: string;
  existingKit?: Pick<CliToolKitConfig, "id" | "name" | "command" | "baseArgs" | "lastError" | "lastVersion">;
}

/**
 * 构造跳转到右侧「应用助手」时的结构化预填提示词。
 * 让用户一键预填目标应用信息后，由助手完成探测 / CLI-Anything 封装 / 实测验证 / manage_cli_tool_kit 入库闭环。
 */
export function buildCliAssistantPrefillPrompt(input: CliAssistantPrefillInput, locale: string = "zh-CN"): string {
  const isEn = locale === "en-US";
  const appName = input.appName.trim() || (isEn ? "Target Application" : "目标应用");
  const appPath = input.appPath?.trim();
  const cmdHint = input.commandHint?.trim();
  const category = input.category?.trim();
  const notes = input.extraNotes?.trim();

  if (input.goal === "optimize_existing" && input.existingKit) {
    const kit = input.existingKit;
    if (isEn) {
      return [
        `Please help optimize and verify the CLI tool kit "${kit.name}" (id: ${kit.id}) in Settings → Tools → CLI:`,
        `- Executable: \`${kit.command}${kit.baseArgs?.length ? ` ${kit.baseArgs.join(" ")}` : ""}\``,
        ...(kit.lastVersion ? [`- Last detected version: ${kit.lastVersion}`] : []),
        ...(kit.lastError ? [`- Recent error: ${kit.lastError}`] : []),
        ...(notes ? [`- Extra requirements: ${notes}`] : []),
        "",
        "Please:",
        "1. Use `manage_cli_tool_kit` (`probe` / `test`) to verify the executable and inspect its `--help` subcommands.",
        "2. Refine its structured subcommands (`commands`), concise `skillPrompt`, JSON flag (`jsonFlag`), and forbidden high-risk args.",
        "3. Save the updated kit via `manage_cli_tool_kit(action: \"upsert\")` so any workflow node can mount and run it concurrently.",
      ].join("\n");
    }
    return [
      `请帮我诊断并优化「设置 → 工具仓库 → CLI」中的 CLI 工具套件「${kit.name}」（id: \`${kit.id}\`）：`,
      `- 当前命令：\`${kit.command}${kit.baseArgs?.length ? ` ${kit.baseArgs.join(" ")}` : ""}\``,
      ...(kit.lastVersion ? [`- 上次探测版本：${kit.lastVersion}`] : []),
      ...(kit.lastError ? [`- 最近报错：${kit.lastError}`] : []),
      ...(notes ? [`- 补充要求：${notes}`] : []),
      "",
      "请按以下步骤协助完成：",
      "1. 调用 `manage_cli_tool_kit`（`probe` / `test`）验证命令与 `--help` 子命令树；",
      "2. 补齐高频子命令清单（`commands`）、精炼的 `skillPrompt` 操作规范、`jsonFlag` 及高危禁参黑名单；",
      "3. 通过 `manage_cli_tool_kit(action: \"upsert\")` 更新入库，使画布上的任意节点都能并发装载该套件。",
    ].join("\n");
  }

  const goalLabelZh: Record<CliAssistGoal, string> = {
    auto_detect: "自动探测原生无头 CLI（如无原生 CLI 则评估封装方案）",
    cli_anything_wrap: "按 CLI-Anything 范式构建带 --json 输出的标准 CLI 封装脚本并入库",
    import_existing: "接入本机已安装的 CLI 或 cli-anything-* 封装工具",
    optimize_existing: "优化已有 CLI 套件",
  };
  const goalLabelEn: Record<CliAssistGoal, string> = {
    auto_detect: "Auto-detect native headless CLI (or propose a wrapper if none exists)",
    cli_anything_wrap: "Build a CLI-Anything style wrapper with --json output and register it",
    import_existing: "Import an existing local CLI or cli-anything-* harness",
    optimize_existing: "Optimize existing CLI tool kit",
  };

  if (isEn) {
    return [
      `Please help add the application "${appName}" as a mountable CLI Tool Kit in Settings → Tools → CLI:`,
      `- Target App: ${appName}`,
      ...(category ? [`- Kit Category: ${category}`] : []),
      ...(appPath ? [`- Install / Source Path: \`${appPath}\``] : []),
      ...(cmdHint ? [`- Known Command Hint: \`${cmdHint}\``] : []),
      `- Approach: ${goalLabelEn[input.goal]}`,
      ...(notes ? [`- Requirements / Scenarios: ${notes}`] : []),
      "",
      "Please work through these steps:",
      "1. Probe whether a native CLI or `cli-anything-*` executable already works via `manage_cli_tool_kit(action: \"probe\")`.",
      "2. If no native CLI exists, guide or design a clean CLI-Anything style wrapper (structured subcommands + `--json` output + safe argument handling) against the real app backend.",
      "3. Once verified, register it into the repository via `manage_cli_tool_kit(action: \"upsert\", ...)` (with `commands`, `skillPrompt`, `jsonFlag`, and `forbiddenArgs`) and run `test` so workflow nodes can mount it concurrently.",
    ].join("\n");
  }

  return [
    `请帮我把应用「${appName}」接入「设置 → 工具仓库 → CLI」成为可并发装载的 CLI 工具套件：`,
    `- 目标应用：${appName}`,
    ...(category ? [`- 套件分类：${category}`] : []),
    ...(appPath ? [`- 安装 / 源码路径：\`${appPath}\``] : []),
    ...(cmdHint ? [`- 已知命令提示：\`${cmdHint}\``] : []),
    `- 期望方式：${goalLabelZh[input.goal]}`,
    ...(notes ? [`- 重点场景与需求：${notes}`] : []),
    "",
    "请按以下闭环协助解决：",
    "1. 先调用 `manage_cli_tool_kit(action: \"probe\")` 探测本机是否已有原生无头命令或已安装的 `cli-anything-*` 入口；",
    "2. 若无现成原生 CLI，请结合应用路径/接口给出或协助构建 CLI-Anything 风格的封装脚本（结构化子命令 + `--json` 输出 + 安全参数护栏）；",
    "3. 验证通过后，直接调用 `manage_cli_tool_kit(action: \"upsert\")` 补全 `commands`、`skillPrompt`、`jsonFlag` 与禁参黑名单并 `test` 验真入库，方便画布节点直接勾选并发装载。",
  ].join("\n");
}

/**
 * 解析手动填写的多行子命令文本：
 * 每行格式：`子命令名 | 简述 | readonly（可选）`
 */
export function parseCliSubcommandLines(raw: string): CliToolCommandSpec[] {
  const out: CliToolCommandSpec[] = [];
  const seen = new Set<string>();
  for (const rawLine of String(raw ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split("|").map((p) => p.trim());
    const name = parts[0] ?? "";
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const description = parts[1] || undefined;
    const flagText = (parts[2] ?? "").toLowerCase();
    const readOnly = flagText === "readonly" || flagText === "ro" || flagText === "只读" || flagText === "true";
    out.push({
      name,
      ...(description ? { description } : {}),
      subcommandArgs: [name],
      ...(readOnly ? { readOnly: true } : {}),
    });
  }
  return out;
}

export function formatCliSubcommandLines(commands?: readonly CliToolCommandSpec[]): string {
  if (!Array.isArray(commands) || commands.length === 0) return "";
  return commands
    .map((c) => {
      const parts = [c.name];
      if (c.description) parts.push(c.description);
      if (c.readOnly) {
        if (parts.length === 1) parts.push("");
        parts.push("readonly");
      }
      return parts.join(" | ");
    })
    .join("\n");
}

export interface CliKitCategoryGroup {
  category: string;
  kits: CliToolKitConfig[];
}

export function groupCliKitsByCategory(
  kits: readonly CliToolKitConfig[],
  fallbackLabel = "通用 CLI 套件",
): CliKitCategoryGroup[] {
  const map = new Map<string, CliToolKitConfig[]>();
  for (const kit of kits) {
    const cat = kit.category?.trim() || fallbackLabel;
    const list = map.get(cat) ?? [];
    list.push(kit);
    map.set(cat, list);
  }
  return [...map.entries()].map(([category, items]) => ({ category, kits: items }));
}
