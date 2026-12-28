/**
 * CLI 应用工具套件（内置 / MCP / CLI 三来源套件 + 并发执行 + 助手协作预填）单元测试与门禁。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildCliKitTools,
  extractCommandsFromHelpText,
  probeCliToolKit,
} from "../../packages/node-agent/src/cli-tool-bridge.ts";
import { ToolsMcpRegistry } from "../../apps/daemon/src/tools-mcp-registry.ts";
import {
  buildCliAssistantPrefillPrompt,
  formatCliSubcommandLines,
  groupCliKitsByCategory,
  parseCliSubcommandLines,
} from "../../apps/workbench/web/src/lib/cli-tools-helper.ts";
import { assertAssistantToolAllowlist, ASSISTANT_TOOL_NAMES } from "../../packages/copilot/src/tools.ts";

const repoRoot = resolve(import.meta.dirname, "../..");

test("extractCommandsFromHelpText：解析 Click / CLI-Anything 风格 --help 子命令与只读推断", () => {
  const sampleHelp = [
    "Usage: cli-anything-gimp [OPTIONS] COMMAND [ARGS]...",
    "",
    "Commands:",
    "  info      Inspect image dimensions and color profile",
    "  crop      Crop active layer to bounding box",
    "  export    Export project to PNG/JPEG with JSON receipt",
    "  status    Show current session state",
    "",
    "Options:",
    "  --json    Output JSON",
  ].join("\n");
  const cmds = extractCommandsFromHelpText(sampleHelp);
  assert.deepEqual(cmds.map((c) => c.name), ["info", "crop", "export", "status"]);
  assert.equal(cmds.find((c) => c.name === "info")?.readOnly, true);
  assert.equal(cmds.find((c) => c.name === "status")?.readOnly, true);
  assert.equal(cmds.find((c) => c.name === "crop")?.readOnly, false);
});

test("buildCliKitTools：支持真并发执行、JSON 自动解析、禁参黑名单拦截与 readonly 过滤", async () => {
  const kit = {
    id: "node-demo",
    name: "Node Demo CLI",
    command: process.execPath,
    baseArgs: ["-e"],
    enabled: true,
    forbiddenArgs: ["--wipe-all"],
    commands: [
      {
        name: "info",
        description: "Return JSON version info",
        subcommandArgs: ["console.log(JSON.stringify({ ok: true, pid: process.pid, arg: process.argv[1] || '' }))"],
        readOnly: true,
      },
      {
        name: "mutate",
        description: "Write action",
        subcommandArgs: ["console.log('mutated')"],
        readOnly: false,
      },
    ],
  };

  // 1) 普通模式：暴露具名子命令 + 通用 run + help
  const tools = buildCliKitTools([kit], { cwd: process.cwd() });
  const names = tools.map((t) => t.name);
  assert.ok(names.includes("cli__node_demo__info"));
  assert.ok(names.includes("cli__node_demo__mutate"));
  assert.ok(names.includes("cli__node_demo__run"));
  assert.ok(names.includes("cli__node_demo__help"));

  // 2) 4 路真并发调用（独立子进程，零锁争用）
  const infoTool = tools.find((t) => t.name === "cli__node_demo__info")!;
  const results = await Promise.all(
    ["job-1", "job-2", "job-3", "job-4"].map((tag, idx) =>
      infoTool.execute(`call_${idx}`, { args: [tag] } as never, undefined, undefined, {} as never),
    ),
  );
  const parsed = results.map((r) => JSON.parse(((r as { content: Array<{ text: string }> }).content[0]!.text)) as { ok: boolean; json?: { ok: boolean; arg: string; pid: number } });
  assert.equal(parsed.every((p) => p.ok && p.json?.ok === true), true);
  assert.deepEqual(parsed.map((p) => p.json?.arg), ["job-1", "job-2", "job-3", "job-4"]);

  // 3) 禁参黑名单拦截
  const runTool = tools.find((t) => t.name === "cli__node_demo__run")!;
  const blockedRes = await runTool.execute("call_block", { args: ["--wipe-all"] } as never, undefined, undefined, {} as never);
  const blockedJson = JSON.parse((blockedRes as { content: Array<{ text: string }> }).content[0]!.text) as { ok: boolean; error: string };
  assert.equal(blockedJson.ok, false);
  assert.equal(blockedJson.error, "forbidden_arg_blocked");

  // 4) readonly 模式强制剥离非只读子命令与通用 run
  const roTools = buildCliKitTools([kit], { cwd: process.cwd(), readOnlyOnly: true });
  const roNames = roTools.map((t) => t.name);
  assert.ok(roNames.includes("cli__node_demo__info"));
  assert.ok(roNames.includes("cli__node_demo__help"));
  assert.equal(roNames.includes("cli__node_demo__mutate"), false);
  assert.equal(roNames.includes("cli__node_demo__run"), false);
});

test("ToolsMcpRegistry + probeCliToolKit：持久化、真实探测、双通道覆写与移除闭环", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-cli-kit-"));
  try {
    const probe = await probeCliToolKit({ command: process.execPath }, 8_000);
    assert.equal(probe.ok, true);
    assert.match(probe.version ?? "", /^v\d+/);

    const reg = new ToolsMcpRegistry(dir);
    const saved = reg.upsertCliKit({
      id: "node-cli",
      name: "Node Runtime CLI",
      category: "开发与构建",
      command: process.execPath,
      source: "assistant",
      commands: [{ name: "eval", description: "Evaluate script", readOnly: false }],
    });
    assert.equal(saved.id, "node-cli");
    assert.equal(saved.source, "assistant");

    const tested = await reg.testCliKit("node-cli", 8_000);
    assert.equal(tested.ok, true);
    assert.match(tested.version ?? "", /^v\d+/);

    reg.updateToolMetadata({
      toolKey: "cli__node-cli__eval",
      humanNote: "仅用于受控脚本求值",
      aiPrompt: "Run short inline node evaluation with -e.",
    });

    // 重载验证落盘持久化与双通道富化
    const reloaded = new ToolsMcpRegistry(dir);
    const listed = reloaded.list();
    const kit = listed.cliToolKits.find((k) => k.id === "node-cli");
    assert.ok(kit);
    assert.equal(kit.lastStatus, "ok");
    const evalCmd = kit.commands?.find((c) => c.name === "eval");
    assert.equal(evalCmd?.humanNote, "仅用于受控脚本求值");
    assert.equal(evalCmd?.effectiveAiPrompt, "Run short inline node evaluation with -e.");

    reloaded.toggleCliKit("node-cli", false);
    assert.equal(reloaded.getEnabledCliKits().length, 0);

    const removed = reloaded.removeCliKit("node-cli");
    assert.equal(removed.removed, true);
    assert.equal(reloaded.list().cliToolKits.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cli-tools-helper：助手预填提示词构造、子命令解析往返与套件分类打包", () => {
  const prompt = buildCliAssistantPrefillPrompt({
    appName: "Blender",
    appPath: "C:\\Program Files\\Blender\\blender.exe",
    commandHint: "blender",
    goal: "cli_anything_wrap",
    extraNotes: "支持批量无头渲染输出 PNG",
  });
  assert.match(prompt, /Blender/);
  assert.match(prompt, /manage_cli_tool_kit/);
  assert.match(prompt, /CLI-Anything/);
  assert.match(prompt, /--json/);

  const parsed = parseCliSubcommandLines("info | 查看信息 | readonly\nrender | 渲染画面\n# comment");
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.readOnly, true);
  assert.equal(parsed[1]!.readOnly, undefined);
  assert.match(formatCliSubcommandLines(parsed), /info \| 查看信息 \| readonly/);

  const groups = groupCliKitsByCategory([
    { id: "ffmpeg", name: "FFmpeg", category: "音视频", command: "ffmpeg", enabled: true },
    { id: "blender", name: "Blender", command: "blender", enabled: true },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0]!.category, "音视频");
});

test("助手白名单与 UI 接线门禁：三来源分类、助手预填跳转与 Inspector CLI 并发装载", () => {
  assert.equal(ASSISTANT_TOOL_NAMES.length, 34, "不得破坏既有 34 核心助手工具白名单");
  assert.doesNotThrow(() => assertAssistantToolAllowlist([...ASSISTANT_TOOL_NAMES, "manage_cli_tool_kit"]));

  const readTree = (relDir: string): string => {
    const dir = resolve(repoRoot, relDir);
    const out: string[] = [];
    const walk = (curr: string): void => {
      for (const entry of readdirSync(curr, { withFileTypes: true })) {
        const full = join(curr, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) out.push(readFileSync(full, "utf8"));
      }
    };
    walk(dir);
    return out.join("\n");
  };

  const menu = [
    readFileSync(resolve(repoRoot, "apps/workbench/web/src/components/ToolsMcpMenu.tsx"), "utf8"),
    readTree("apps/workbench/web/src/features/tools"),
  ].join("\n");
  const pages = [
    readFileSync(resolve(repoRoot, "apps/workbench/web/src/components/Pages.tsx"), "utf8"),
    readTree("apps/workbench/web/src/features/graphs"),
    readTree("apps/workbench/web/src/shell"),
  ].join("\n");
  const app = readFileSync(resolve(repoRoot, "apps/workbench/web/src/App.tsx"), "utf8");
  const inspector = [
    readFileSync(resolve(repoRoot, "apps/workbench/web/src/components/Inspector.tsx"), "utf8"),
    readTree("apps/workbench/web/src/units/inspector"),
  ].join("\n");
  const drawer = [
    readFileSync(resolve(repoRoot, "apps/workbench/web/src/components/AssistantDrawer.tsx"), "utf8"),
    readTree("apps/workbench/web/src/features/assistant"),
  ].join("\n");

  assert.match(menu, /SettingsSubnavLayout/);
  assert.match(menu, /tools-folder-tree\.css/);
  assert.match(menu, /tools-tree-root/);
  assert.match(menu, /tools-folder-children/);
  assert.match(menu, /tools-leaf-row/);
  assert.match(menu, /tools-source-tabs/);
  assert.match(menu, /tools-source-tab-builtin|id: "builtin"/);
  assert.match(menu, /tools-source-tab-mcp|id: "mcp"/);
  assert.match(menu, /tools-source-tab-cli|id: "cli"/);
  assert.match(menu, /cli-handoff-assistant-btn/);
  assert.match(menu, /cli-mode-assistant-btn/);
  assert.match(menu, /cli-mode-manual-btn/);
  assert.doesNotMatch(menu, /appItem\.displayName\.trim/, "必须对齐后端 HostDiscoverableApp.name 字段而非未定义的 displayName");
  assert.match(menu, /appItem\.isRunning/);
  assert.doesNotMatch(menu, /<select[\s>]/i);
  assert.match(pages, /onOpenAssistant=\{props\.onOpenAssistant\}/);
  assert.match(app, /onOpenAssistant=\{openAssistant\}/);
  assert.match(inspector, /data-testid="inspector-cli-grants"/);
  assert.match(inspector, /setDraftPath\("cliToolKits"/);
  assert.match(drawer, /manage_cli_tool_kit/);
});
