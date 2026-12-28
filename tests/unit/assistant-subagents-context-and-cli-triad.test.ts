/**
 * 端到端单测：
 * 1. 外置 CLI 三兄弟（Codex / Claude Code / Pi CLI）协议解析、参数构造、pool 别名、nodeRequiresLlmModel 豁免与路径覆写；
 * 2. 助手侧子智能体注册表（Explore / Builder / general-purpose / 自定义 CRUD）与严格白名单；
 * 3. 子智能体工作区沙箱红线（Explore 严格只读；Builder 禁止写入 .calcite/ / .git/ / 路径穿越 / git push）；
 * 4. 助手蜂群（Agent Team）并发编排与全量预检；
 * 5. Daemon `/api/assistant/agents*`、`/api/assistant/context*` 与 `/api/apps/cli-*` 真实 HTTP 闭环。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_CLAUDE_AGENT_PLUGIN_MANIFEST,
  BUILTIN_CODEX_AGENT_PLUGIN_MANIFEST,
  BUILTIN_EXTERNAL_AGENT_PLUGIN_MANIFESTS,
  BUILTIN_PI_AGENT_PLUGIN_MANIFEST,
  type NodeConfig,
} from "@calcite/contract";
import {
  AssistantAgentStore,
  AssistantSubagentRuntime,
  buildSubagentWorkspaceTools,
  type CopilotSession,
  type SessionRunner,
} from "@calcite/copilot";
import {
  buildExternalAgentArgs,
  CalcitePluginRegistry,
  parseExternalAgentEventLine,
} from "@calcite/node-agent";
import { BUILTIN_PREFABS } from "@calcite/prefab";
import { createCalciteDaemon } from "../../apps/daemon/src/bootstrap.ts";
import { normalizePoolPrefabAlias } from "../../apps/daemon/src/governance/load-balancer.ts";
import { nodeRequiresLlmModel } from "../../apps/daemon/src/modules/runs/run-types.ts";

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Wave 1 · External CLI Triad (Codex / Claude Code / Pi CLI)", () => {
  it("exposes all 3 official external CLI manifests, prefabs, pool aliases, and LLM precheck exemptions", () => {
    assert.equal(BUILTIN_EXTERNAL_AGENT_PLUGIN_MANIFESTS.length, 3);
    assert.equal(BUILTIN_CODEX_AGENT_PLUGIN_MANIFEST.id, "builtin:codex-agent");
    assert.equal(BUILTIN_CLAUDE_AGENT_PLUGIN_MANIFEST.id, "builtin:claude-agent");
    assert.equal(BUILTIN_PI_AGENT_PLUGIN_MANIFEST.id, "builtin:pi-agent");

    const ids = new Set(BUILTIN_PREFABS.map((p) => p.id));
    assert.ok(ids.has("builtin:agent-codex"));
    assert.ok(ids.has("builtin:agent-claude"));
    assert.ok(ids.has("builtin:agent-pi"));

    assert.equal(normalizePoolPrefabAlias("codex"), "builtin:agent-codex");
    assert.equal(normalizePoolPrefabAlias("claude"), "builtin:agent-claude");
    assert.equal(normalizePoolPrefabAlias("claude-code"), "builtin:agent-claude");
    assert.equal(normalizePoolPrefabAlias("pi"), "builtin:agent-pi");

    assert.equal(
      nodeRequiresLlmModel("worker", {
        externalAgent: { enabled: true, protocol: "pi-json", command: "pi" },
      } as unknown as NodeConfig),
      false,
    );
    assert.equal(
      nodeRequiresLlmModel("worker", {
        mcpToolNode: { enabled: true, serverId: "fs", toolName: "read" },
      } as unknown as NodeConfig),
      false,
    );
  });

  it("parses pi-json streaming events and builds session-resumable CLI args for Codex / Claude / Pi", () => {
    const sessEv = parseExternalAgentEventLine('{"type":"session","id":"pi-sess-42"}', "pi-json");
    assert.equal(sessEv?.sessionId, "pi-sess-42");

    const deltaEv = parseExternalAgentEventLine(
      '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"hello pi"}}',
      "pi-json",
    );
    assert.equal(deltaEv?.textDelta, "hello pi");

    const toolEndEv = parseExternalAgentEventLine(
      '{"type":"tool_execution_end","toolCallId":"t1","toolName":"edit","args":{"path":"src/a.ts"},"isError":false,"result":"ok"}',
      "pi-json",
    );
    assert.equal(toolEndEv?.toolFinish?.ok, true);
    assert.deepEqual(toolEndEv?.changedFiles, ["src/a.ts"]);

    const piArgs = buildExternalAgentArgs(
      { enabled: true, protocol: "pi-json", command: "pi", model: "deepseek-chat", sessionId: "s-1" },
      "fix bug",
      "/ws",
    );
    assert.ok(piArgs.args.includes("--mode"));
    assert.ok(piArgs.args.includes("json"));
    assert.ok(piArgs.args.includes("--session-id"));
    assert.ok(piArgs.args.includes("s-1"));
    assert.ok(piArgs.args.includes("--model"));

    const claudeArgs = buildExternalAgentArgs(
      { enabled: true, protocol: "claude-stream-json", command: "claude", sessionId: "c-9" },
      "inspect",
      "/ws",
    );
    assert.ok(claudeArgs.args.includes("--resume"));
    assert.ok(claudeArgs.args.includes("c-9"));

    const codexArgs = buildExternalAgentArgs(
      { enabled: true, protocol: "codex-jsonl", command: "codex", sessionId: "th-7" },
      "continue",
      "/ws",
    );
    assert.equal(codexArgs.args[0], "exec");
    assert.ok(codexArgs.args.includes("resume"));
    assert.ok(codexArgs.args.includes("th-7"));
  });

  it("persists custom CLI binary path overrides in CalcitePluginRegistry", async () => {
    await withTempDir("calcite-cli-ov-", async (ws) => {
      const reg = new CalcitePluginRegistry({ workspaceDir: ws });
      reg.setCommandOverride("codex", "C:\\tools\\codex.exe");
      assert.equal(reg.getCommandOverride("codex"), "C:\\tools\\codex.exe");

      const reloaded = new CalcitePluginRegistry({ workspaceDir: ws });
      assert.equal(reloaded.getCommandOverride("codex"), "C:\\tools\\codex.exe");

      reloaded.setCommandOverride("codex", null);
      assert.equal(reloaded.getCommandOverride("codex"), undefined);
    });
  });
});

describe("Wave 2 · Assistant Subagent Store, Workspace Sandbox & Strict Team Orchestration", () => {
  it("manages built-in & custom assistant agents while protecting builtins from deletion", async () => {
    await withTempDir("calcite-substore-", async (ws) => {
      const store = new AssistantAgentStore(ws);
      const initial = store.list();
      assert.deepEqual(
        initial.map((a) => a.id),
        ["builtin:explore", "builtin:builder", "builtin:general-purpose"],
      );

      // Override builtin model & enabled
      const updated = store.upsert({
        id: "builtin:explore",
        name: "Explore",
        modelMode: "override",
        modelOverride: { provider: "deepseek", model: "deepseek-chat" },
      });
      assert.equal(updated.modelMode, "override");
      assert.equal(updated.modelOverride?.model, "deepseek-chat");

      // Create custom builder
      const custom = store.upsert({
        name: "fast-builder",
        description: "Quick code helper",
        toolProfile: "builder",
        modelMode: "override",
        modelOverride: { provider: "deepseek", model: "deepseek-v4.1-flash" },
      });
      assert.equal(custom.id, "custom:fast-builder");
      assert.equal(custom.builtin, false);

      assert.throws(() => store.delete("builtin:builder"), /不可删除/);
      assert.equal(store.delete("custom:fast-builder"), true);
      assert.equal(store.get("custom:fast-builder"), undefined);
    });
  });

  it("enforces readonly vs builder workspace sandbox guardrails (blocks .calcite/, .git/, traversal, git push)", async () => {
    await withTempDir("calcite-subtools-", async (ws) => {
      mkdirSync(join(ws, "src"), { recursive: true });
      writeFileSync(join(ws, "src", "demo.ts"), "export const v = 1;\n", "utf8");

      // Readonly profile: ONLY 4 read tools, zero write tools
      const roKit = buildSubagentWorkspaceTools({ workspaceDir: ws, toolProfile: "readonly" });
      assert.deepEqual(
        roKit.tools.map((t) => t.name),
        ["subagent_list_dir", "subagent_read_file", "subagent_search_files", "subagent_file_stat"],
      );

      // Builder profile: allows safe workspace edit and blocks sensitive paths
      const bKit = buildSubagentWorkspaceTools({ workspaceDir: ws, toolProfile: "builder" });
      const writeTool = bKit.tools.find((t) => t.name === "subagent_write_file")!;
      const editTool = bKit.tools.find((t) => t.name === "subagent_edit_file")!;
      const cmdTool = bKit.tools.find((t) => t.name === "subagent_run_command")!;

      const badCalcite = await writeTool.execute("c1", { path: ".calcite/graphs/g1.json", content: "{}" }, undefined, undefined, {} as never);
      assert.match((badCalcite.content[0] as { text: string }).text, /ERROR:.*安全拦截/);

      const badTraversal = await writeTool.execute("c2", { path: "../outside.txt", content: "x" }, undefined, undefined, {} as never);
      assert.match((badTraversal.content[0] as { text: string }).text, /ERROR:/);

      const badPush = await cmdTool.execute("c3", { command: "git push origin main" }, undefined, undefined, {} as never);
      assert.match((badPush.content[0] as { text: string }).text, /ERROR:.*安全拦截/);

      const okEdit = await editTool.execute(
        "c4",
        { path: "src/demo.ts", target: "v = 1", replacement: "v = 2" },
        undefined,
        undefined,
        {} as never,
      );
      assert.match((okEdit.content[0] as { text: string }).text, /"ok":true/);
      assert.equal(readFileSync(join(ws, "src", "demo.ts"), "utf8"), "export const v = 2;\n");
      assert.deepEqual([...bKit.changedFiles], ["src/demo.ts"]);
    });
  });

  it("enforces strict catalog whitelist on spawnSubagent & launchAgentTeam (rejects unknown or disabled agents)", async () => {
    await withTempDir("calcite-subrun-", async (ws) => {
      const store = new AssistantAgentStore(ws);
      const fakeRunner: SessionRunner = {
        async createSession(deps): Promise<CopilotSession> {
          assert.equal(deps.allowSubagentWorkspaceTools, true);
          let last = "";
          return {
            async run(prompt: string) {
              last = `DONE:${prompt.slice(0, 40)}`;
            },
            getActiveToolNames: () => deps.tools.map((t) => t.name),
            getLastAssistantText: () => last,
            async dispose() {},
          };
        },
      };

      const runtime = new AssistantSubagentRuntime({
        workspaceDir: ws,
        store,
        runner: fakeRunner,
        listExternalClis: () => [
          {
            id: "ext:pi",
            runtimeId: "pi",
            pluginId: "builtin:pi-agent",
            name: "Pi CLI",
            protocol: "pi-json",
            command: "pi",
            available: true,
            version: "1.11.0",
            trusted: true,
          },
        ],
        invokeExternalCli: async (req) => ({
          text: `PI_RAN:${req.prompt.slice(0, 20)}`,
          changedFiles: ["src/from-pi.ts"],
          sessionId: "pi-sess-1",
        }),
      });

      // Unknown agent must be rejected
      await assert.rejects(
        () => runtime.spawnSubagent({ agentId: "custom:ghost", task: "do x" }),
        /拒绝拉起未注册的子智能体/,
      );

      // Readonly mode blocks builder
      await assert.rejects(
        () => runtime.spawnSubagent({ agentId: "builtin:builder", task: "edit file", readonlyOnly: true }),
        /只读顾问模式/,
      );

      // Team rejects entire launch if any member is unregistered
      await assert.rejects(
        () =>
          runtime.launchAgentTeam({
            teamName: "bad-team",
            members: [
              { agentId: "builtin:explore", task: "read" },
              { agentId: "invented-role", task: "hack" },
            ],
          }),
        /拒绝拉起未注册的子智能体/,
      );

      // Valid parallel team mixing native Explore + external Pi CLI
      const teamRes = await runtime.launchAgentTeam({
        teamName: "mixed-team",
        members: [
          { agentId: "builtin:explore", role: "调研", task: "scan src/" },
          { agentId: "ext:pi", role: "实现", task: "update helper" },
        ],
      });
      assert.equal(teamRes.okCount, 2);
      assert.equal(teamRes.failedCount, 0);
      assert.deepEqual(teamRes.changedFiles, ["src/from-pi.ts"]);
      assert.equal(runtime.listRuns(10).length, 2);
    });
  });

  it("serves /api/assistant/agents, /api/assistant/context/*, and /api/apps/cli-probe end-to-end on real daemon", async () => {
    await withTempDir("calcite-http-sub-", async (root) => {
      const wsDir = join(root, "ws");
      const agentDir = join(root, "agent");
      mkdirSync(wsDir, { recursive: true });
      mkdirSync(agentDir, { recursive: true });

      const daemon = await createCalciteDaemon({
        workspaceDir: wsDir,
        agentDir,
        host: "127.0.0.1",
        port: 0,
        modelService: null,
        triggerAutoStart: false,
      });
      try {
        const baseUrl = `http://${daemon.address.host}:${daemon.address.port}`;
        const auth = {
          authorization: `Bearer ${daemon.address.token}`,
          "content-type": "application/json",
        };

        // 1) GET /api/assistant/agents
        const listRes = await fetch(`${baseUrl}/api/assistant/agents`, { headers: auth });
        assert.equal(listRes.status, 200);
        const listJson = (await listRes.json()) as {
          ok: boolean;
          assistantAgents: Array<{ id: string }>;
          externalClis: Array<{ id: string }>;
        };
        assert.equal(listJson.ok, true);
        assert.equal(listJson.assistantAgents.length, 3);
        assert.ok(listJson.externalClis.some((c) => c.id === "ext:codex"));
        assert.ok(listJson.externalClis.some((c) => c.id === "ext:claude"));
        assert.ok(listJson.externalClis.some((c) => c.id === "ext:pi"));

        // 2) POST + DELETE /api/assistant/agents
        const createRes = await fetch(`${baseUrl}/api/assistant/agents`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ name: "doc-writer", description: "Doc specialist", toolProfile: "builder" }),
        });
        assert.equal(createRes.status, 200);
        const created = (await createRes.json()) as { ok: boolean; agent: { id: string } };
        assert.equal(created.agent.id, "custom:doc-writer");

        const delRes = await fetch(`${baseUrl}/api/assistant/agents/${encodeURIComponent(created.agent.id)}`, {
          method: "DELETE",
          headers: auth,
        });
        assert.equal(delRes.status, 200);

        // 3) Create graph + assistant thread, test /api/assistant/context + compact + config
        const rpcGraph = await fetch(`${baseUrl}/rpc`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ id: "g1", method: "workspace.create_graph", params: { graphId: "ctx-test", name: "ctx-test" } }),
        });
        const gData = (await rpcGraph.json()) as { result?: { graphId?: string; id?: string }; error?: unknown };
        assert.ok(gData.result, `workspace.create_graph failed: ${JSON.stringify(gData)}`);
        const graphId = gData.result.graphId ?? gData.result.id ?? "ctx-test";

        const rpcThread = await fetch(`${baseUrl}/rpc`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ id: "t1", method: "assistant.create_thread", params: { graphId, title: "T1" } }),
        });
        const tData = (await rpcThread.json()) as { result?: { thread?: { threadId?: string }; threadId?: string }; error?: unknown };
        assert.ok(tData.result, `assistant.create_thread failed: ${JSON.stringify(tData)}`);
        const threadId = tData.result.thread?.threadId ?? tData.result.threadId ?? "";
        assert.ok(threadId, `expected threadId from assistant.create_thread, got ${JSON.stringify(tData)}`);

        const cfgRes = await fetch(`${baseUrl}/api/assistant/context/config`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            graphId,
            threadId,
            foregroundAgentId: "builtin:explore",
            customSystemPrompt: "所有回复使用条列清单并附代码行号。",
            pinnedContext: [{ id: "note:1", kind: "note", label: "Keep it simple", value: "No bloat" }],
            contextSettings: { keepRecentMessages: 6, autoCompactThreshold: 12 },
          }),
        });
        assert.equal(cfgRes.status, 200);
        const cfgJson = (await cfgRes.json()) as {
          ok: boolean;
          context: {
            foregroundAgentId: string;
            threadCustomPrompt: string;
            effectivePromptPreview: string;
            tokens: { prompt: number };
            pinnedContext: unknown[];
            contextSettings: { keepRecentMessages: number };
          };
        };
        assert.equal(cfgJson.context.foregroundAgentId, "builtin:explore");
        assert.equal(cfgJson.context.threadCustomPrompt, "所有回复使用条列清单并附代码行号。");
        assert.match(cfgJson.context.effectivePromptPreview, /所有回复使用条列清单/);
        assert.ok(cfgJson.context.tokens.prompt > 0);
        assert.equal(cfgJson.context.pinnedContext.length, 1);
        assert.equal(cfgJson.context.contextSettings.keepRecentMessages, 6);

        // 3b) POST /api/assistant/prompts (main assistant + external CLI) & built-in prompt edit + reset
        const mainPromptRes = await fetch(`${baseUrl}/api/assistant/prompts`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ scope: "main", prompt: "你是极简风格的方解石架构助手。" }),
        });
        assert.equal(mainPromptRes.status, 200);
        const mainPromptJson = (await mainPromptRes.json()) as {
          ok: boolean;
          mainAssistantPrompt: { prompt: string; customized: boolean };
        };
        assert.equal(mainPromptJson.mainAssistantPrompt.customized, true);
        assert.equal(mainPromptJson.mainAssistantPrompt.prompt, "你是极简风格的方解石架构助手。");

        const cliPromptRes = await fetch(`${baseUrl}/api/assistant/prompts`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ scope: "external-cli", runtimeId: "claude", prompt: "保持最小 diff 并运行单测。" }),
        });
        assert.equal(cliPromptRes.status, 200);
        const cliPromptJson = (await cliPromptRes.json()) as { ok: boolean; externalCliPrompts: Record<string, string> };
        assert.equal(cliPromptJson.externalCliPrompts.claude, "保持最小 diff 并运行单测。");

        const editBuiltinRes = await fetch(`${baseUrl}/api/assistant/agents`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ id: "builtin:explore", name: "Explore", systemPrompt: "只输出文件路径和结论。" }),
        });
        assert.equal(editBuiltinRes.status, 200);
        const editBuiltinJson = (await editBuiltinRes.json()) as { ok: boolean; agent: { systemPrompt: string; customized?: boolean } };
        assert.equal(editBuiltinJson.agent.systemPrompt, "只输出文件路径和结论。");
        assert.equal(editBuiltinJson.agent.customized, true);

        const resetBuiltinRes = await fetch(`${baseUrl}/api/assistant/agents`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ id: "builtin:explore", name: "Explore", resetBuiltin: true }),
        });
        assert.equal(resetBuiltinRes.status, 200);
        const resetBuiltinJson = (await resetBuiltinRes.json()) as { ok: boolean; agent: { customized?: boolean; systemPrompt: string } };
        assert.equal(resetBuiltinJson.agent.customized, false);
        assert.match(resetBuiltinJson.agent.systemPrompt, /只读探索子智能体/);

        const compactRes = await fetch(`${baseUrl}/api/assistant/context/compact`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ graphId, threadId, customSummary: "Manual milestone summary" }),
        });
        assert.equal(compactRes.status, 200);
        const compactJson = (await compactRes.json()) as { ok: boolean; context: { rollingSummary?: { text: string } } };
        assert.equal(compactJson.context.rollingSummary?.text, "Manual milestone summary");

        // 4) POST /api/apps/cli-probe using node --version (always available)
        const probeRes = await fetch(`${baseUrl}/api/apps/cli-probe`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ command: "node", probeArgs: ["--version"] }),
        });
        assert.equal(probeRes.status, 200);
        const probeJson = (await probeRes.json()) as { ok: boolean; probe: { available: boolean; version?: string } };
        assert.equal(probeJson.probe.available, true);
        assert.match(probeJson.probe.version ?? "", /^v\d+/);
        assert.ok(existsSync(join(wsDir, ".calcite", "assistant-agents.json")));
      } finally {
        await daemon.close("test-end");
      }
    });
  });
});
