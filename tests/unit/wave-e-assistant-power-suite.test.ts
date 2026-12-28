import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  ASSISTANT_TOOL_GROUPS,
  AssistantGoalStore,
  AssistantWaitHookRegistry,
  BUILTIN_SLASH_COMMANDS,
  FileCheckpointStore,
  WORKSPACE_ASSISTANT_GRAPH_ID,
  assertAssistantToolAllowlist,
  createUpdateGoalChecklistTool,
  createWaitHookTools,
  deleteCustomSlashCommand,
  detectAutoActivatedToolGroups,
  expandSlashCommand,
  finalizeGoalLoopIfActive,
  listSlashCommands,
  prepareSlashAndGoalTurn,
  runGoalAutonomousContinuation,
  saveCustomSlashCommand,
  wakeWaitHooksForThread,
  type AssistantInspectPorts,
  type CopilotSession,
  type SessionRunner,
} from "@calcite/copilot";
import { CalcitePluginRegistry } from "@calcite/node-agent";
import {
  EXTERNAL_CLI_PROBE_CACHE_TTL_MS,
  createDaemonSubagentRuntime,
  handleAssistantAgentsHttpRequest,
  invalidateExternalCliProbeCache,
} from "../../apps/daemon/src/modules/assistant/assistant-agents-http.ts";

test("Wave E1: Slash command registry supports 10 built-ins + workspace/user custom .md skills with frontmatter & {{args}}", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-wave-e-ws-"));
  const userCmdDir = mkdtempSync(join(tmpdir(), "calcite-wave-e-user-"));
  try {
    const initial = listSlashCommands(ws, { userCommandsDir: userCmdDir });
    assert.equal(initial.length, BUILTIN_SLASH_COMMANDS.length);
    assert.ok(initial.some((c) => c.name === "goal" && c.mode === "goal"));
    assert.ok(initial.some((c) => c.name === "plan" && c.mode === "plan"));
    assert.ok(initial.some((c) => c.name === "checkpoint" && c.mode === "client"));

    // Save workspace custom skill
    const saved = saveCustomSlashCommand(ws, {
      name: "daily-audit",
      scope: "workspace",
      description: "Audit git changes and tests",
      descriptionZh: "每日巡检变更与单测",
      mode: "goal",
      maxRounds: 3,
      toolGroups: ["subagent_team", "deep_debug"],
      body: "请巡检 {{args}} 并运行测试确保全部通过。",
      userCommandsDir: userCmdDir,
    });
    assert.equal(saved.name, "daily-audit");
    assert.equal(saved.source, "workspace");
    assert.equal(saved.mode, "goal");
    assert.equal(saved.maxRounds, 3);

    const expandedCustom = expandSlashCommand(ws, "/daily-audit apps/workbench", { userCommandsDir: userCmdDir });
    assert.equal(expandedCustom.matched, true);
    assert.match(expandedCustom.expandedPrompt, /请巡检 apps\/workbench 并运行测试确保全部通过。/);
    assert.equal(expandedCustom.goalConfig?.maxRounds, 3);

    // Built-in /goal parses --max-rounds and strips flag
    const expandedGoal = expandSlashCommand(ws, "/goal 重构编辑器并跑通全仓测试 --max-rounds=6", { userCommandsDir: userCmdDir });
    assert.equal(expandedGoal.matched, true);
    assert.equal(expandedGoal.goalConfig?.objective, "重构编辑器并跑通全仓测试");
    assert.equal(expandedGoal.goalConfig?.maxRounds, 6);

    // Built-in /plan forces read-only
    const expandedPlan = expandSlashCommand(ws, "/plan 分析认证链路", { userCommandsDir: userCmdDir });
    assert.equal(expandedPlan.matched, true);
    assert.equal(expandedPlan.forceReadonly, true);

    // Reserved builtin name rejected
    assert.throws(() => saveCustomSlashCommand(ws, { name: "goal", body: "hijack", userCommandsDir: userCmdDir }));

    // Delete custom skill
    assert.equal(deleteCustomSlashCommand(ws, "daily-audit", "workspace", { userCommandsDir: userCmdDir }), true);
    assert.equal(listSlashCommands(ws, { userCommandsDir: userCmdDir }).some((c) => c.name === "daily-audit"), false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(userCmdDir, { recursive: true, force: true });
  }
});

test("Wave E2: /goal AssistantGoalStore + update_goal_checklist + autonomous multi-round continuation loop", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-wave-e-goal-"));
  try {
    const store = new AssistantGoalStore(ws);
    const graphId = WORKSPACE_ASSISTANT_GRAPH_ID;
    const threadId = "t-goal-1";
    const tool = createUpdateGoalChecklistTool({
      store,
      graphId,
      threadId,
      objective: "完成全部重构并验收",
      maxRounds: 3,
    });

    // Round 1 sets step-1 done, step-2 pending
    await tool.execute(
      "call-1",
      {
        steps: [
          { id: "s1", title: "扫描源码", status: "done" },
          { id: "s2", title: "修复并跑单测", status: "pending" },
        ],
      },
      undefined,
      undefined,
      undefined as never,
    );
    const afterR1 = store.read(graphId, threadId);
    assert.equal(afterR1?.status, "running");
    assert.equal(afterR1?.steps.length, 2);

    const runPrompts: string[] = [];
    const banners: string[] = [];
    let lastText = "第一轮完成扫描";
    const fakeSession: CopilotSession = {
      run: async (prompt: string) => {
        runPrompts.push(prompt);
        // On continuation round 2, simulate model completing checklist
        await tool.execute(
          "call-2",
          {
            steps: [
              { id: "s1", title: "扫描源码", status: "done" },
              { id: "s2", title: "修复并跑单测", status: "done", note: "100% pass" },
            ],
            complete: true,
            summary: "全部验证通过",
          },
          undefined,
          undefined,
          undefined as never,
        );
        lastText = "已完成全部目标 [GOAL_COMPLETE]";
      },
      getLastAssistantText: () => lastText,
      getActiveToolNames: () => [],
      dispose: async () => undefined,
    };

    const finalState = await runGoalAutonomousContinuation({
      store,
      graphId,
      threadId,
      objective: "完成全部重构并验收",
      maxRounds: 3,
      session: fakeSession,
      signal: new AbortController().signal,
      onRoundBanner: (b) => banners.push(b),
    });

    assert.equal(runPrompts.length, 1);
    assert.equal(banners.length, 1);
    assert.equal(finalState.status, "completed");
    assert.equal(finalState.round, 2);
    assert.equal(finalState.summary, "全部验证通过");

    // Control clear deletes goal.json cleanly
    assert.equal(store.control(graphId, threadId, "clear"), null);
    assert.equal(store.read(graphId, threadId), null);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Goal vs Plan semantics: /plan stays awaiting_approval readonly, approve promotes to goal, follow-ups inject context & clarification pauses continuation", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-goal-plan-sem-"));
  try {
    const store = new AssistantGoalStore(ws);
    const graphId = WORKSPACE_ASSISTANT_GRAPH_ID;
    const threadId = "t-plan-goal-1";
    let tick = 1_700_000_000_000;
    const now = () => (tick += 1000);

    // 1) /plan creates structured Plan (readonly, awaiting_approval) and sanitizes premature done steps
    const planTurn = prepareSlashAndGoalTurn({
      workspaceDir: ws,
      graphId,
      threadId,
      safeContent: "/plan 做一个 2D 像素冒险游戏",
      governanceTurn: false,
      governanceActive: false,
      now,
    });
    assert.equal(planTurn.forceReadonly, true);
    assert.equal(planTurn.goalRun, undefined, "/plan must NOT start autonomous continuation loop");
    assert.ok(planTurn.planRun);
    const planTool = planTurn.extraTools.find((t) => t.name === "update_goal_checklist");
    assert.ok(planTool, "/plan must mount update_goal_checklist");

    await planTool.execute(
      "plan-call-1",
      {
        mode: "goal", // even if model tries to pass goal during /plan, forcePlanMode clamps it to plan
        planDoc: "## 需求解析\n搭建 2D 像素冒险游戏最小可玩原型，使用 HTML5 Canvas + Vite。",
        steps: [
          { id: "p1", title: "确认引擎与画面风格", status: "done" }, // must be normalized back to pending
          { id: "p2", title: "搭建移动与关卡原形", status: "pending" },
        ],
        complete: true,
        summary: "请确认方案",
      },
      undefined,
      undefined,
      undefined as never,
    );
    const afterPlan = store.read(graphId, threadId);
    assert.equal(afterPlan?.kind, "plan");
    assert.equal(afterPlan?.status, "awaiting_approval");
    assert.match(afterPlan?.planDoc ?? "", /需求解析/);
    assert.equal(afterPlan?.steps[0]?.status, "pending", "readonly /plan must never pre-mark steps done");

    // 2) Ordinary follow-up message sees <active_goal_plan> context and mounts update_goal_checklist (no cross-turn amnesia)
    const followUpTurn = prepareSlashAndGoalTurn({
      workspaceDir: ws,
      graphId,
      threadId,
      safeContent: "但是这也不是游戏制作吧，改用 Canvas 做可玩小游戏",
      governanceTurn: false,
      governanceActive: false,
      now,
    });
    assert.equal(followUpTurn.goalRun, undefined);
    assert.ok(followUpTurn.activeGoalContext?.includes("只读预规划（/plan）"));
    assert.ok(followUpTurn.extraTools.some((t) => t.name === "update_goal_checklist"));

    // 3) Approving the plan promotes it cleanly to kind="goal", status="running"
    const promoted = store.control(graphId, threadId, "approve");
    assert.equal(promoted?.kind, "goal");
    assert.equal(promoted?.status, "running");
    assert.equal(promoted?.steps.length, 2);

    // 4) Starting a new /goal archives the previous Goal into history[]
    const goalTurn = prepareSlashAndGoalTurn({
      workspaceDir: ws,
      graphId,
      threadId,
      safeContent: "/goal 实现 HTML5 Canvas 可玩小游戏 --max-rounds=4",
      governanceTurn: false,
      governanceActive: false,
      now,
    });
    const afterNewGoal = store.read(graphId, threadId);
    assert.equal(afterNewGoal?.kind, "goal");
    assert.equal(afterNewGoal?.history?.length, 1);
    assert.equal(afterNewGoal?.history?.[0]?.objective, "做一个 2D 像素冒险游戏");

    // 5) 3-tier Goal -> Plan -> Step decomposition with bottom-up rollup & in-place step sync (without requiring user pause between plans)
    const goalTool = goalTurn.extraTools.find((t) => t.name === "update_goal_checklist")!;
    await goalTool.execute(
      "tier-call-1",
      {
        goal: "构建类银河恶魔城（Phaser）可玩工程原型",
        plans: [
          {
            id: "p1",
            title: "工程骨架与渲染管线",
            outcome: "开发服可启动渲染",
            steps: [
              { id: "s1_1", title: "初始化 Phaser + Vite + TS", status: "done" },
              { id: "s1_2", title: "跑通空白画布渲染", status: "done" },
            ],
          },
          {
            id: "p2",
            title: "角色移动与碰撞",
            steps: [
              { id: "s2_1", title: "实现移动与跳跃物理", status: "in_progress", note: "src/player.ts" },
              { id: "s2_2", title: "接入房间碰撞并验证", status: "pending" },
            ],
          },
        ],
      },
      undefined,
      undefined,
      undefined as never,
    );
    const tiered = store.read(graphId, threadId);
    assert.equal(tiered?.objective, "构建类银河恶魔城（Phaser）可玩工程原型");
    assert.equal(tiered?.plans?.length, 2);
    assert.equal(tiered?.plans?.[0]?.status, "done", "Plan 1 must auto-derive done when all its steps are done");
    assert.equal(tiered?.plans?.[1]?.status, "in_progress", "Plan 2 must auto-derive in_progress");
    assert.equal(tiered?.steps.length, 4, "Flattened steps stay synced with 3-tier plans");
    assert.equal(tiered?.status, "running");

    // In-place step update preserves 3-tier plans and rolls up Plan 2 -> done and Goal -> completed
    await goalTool.execute(
      "tier-call-2",
      {
        steps: [
          { id: "s2_1", title: "实现移动与跳跃物理", status: "done" },
          { id: "s2_2", title: "接入房间碰撞并验证", status: "done", note: "vitest pass" },
        ],
        complete: true,
      },
      undefined,
      undefined,
      undefined as never,
    );
    const tieredDone = store.read(graphId, threadId);
    assert.equal(tieredDone?.plans?.length, 2, "In-place step patch must preserve 3-tier plans hierarchy");
    assert.equal(tieredDone?.plans?.[1]?.status, "done");
    assert.equal(tieredDone?.status, "completed");

    // 6) If model asks a clarification question during /goal round 1, continuation MUST pause instead of talking to itself
    const goalTurn2 = prepareSlashAndGoalTurn({
      workspaceDir: ws,
      graphId,
      threadId: "t-clarify-goal",
      safeContent: "/goal 做一个游戏 --max-rounds=4",
      governanceTurn: false,
      governanceActive: false,
      now,
    });
    let continuationCalls = 0;
    const clarifyingSession: CopilotSession = {
      run: async () => {
        continuationCalls += 1;
      },
      getLastAssistantText: () => "请先确认你想做平台跳跃还是俯视角 RPG？",
      getActiveToolNames: () => [],
      dispose: async () => undefined,
    };
    await finalizeGoalLoopIfActive({
      plan: goalTurn2,
      graphId,
      threadId: "t-clarify-goal",
      session: clarifyingSession,
      signal: new AbortController().signal,
      hasClarification: () => true,
      onRoundBanner: () => undefined,
      now,
    });
    assert.equal(continuationCalls, 0, "clarification must pause /goal loop immediately");
    assert.equal(store.read(graphId, "t-clarify-goal")?.status, "paused");

    // 7) Normal multi-step user prompt without /goal mounts update_goal_checklist (but does NOT pre-write goal.json),
    //    while casual chat ("继续?") mounts zero extra tools and writes nothing
    const multiStepThread = "t-multistep-natural";
    const multiStepTurn = prepareSlashAndGoalTurn({
      workspaceDir: ws,
      graphId,
      threadId: multiStepThread,
      safeContent: "类银河恶魔城/Phaser·Three.js 工程试试",
      governanceTurn: false,
      governanceActive: false,
      now,
    });
    assert.ok(multiStepTurn.extraTools.some((t) => t.name === "update_goal_checklist"));
    assert.equal(store.read(graphId, multiStepThread), null, "Must not pre-create fake goal.json before AI structures it");

    const freshThread = "t-casual-chat";
    const casualTurn = prepareSlashAndGoalTurn({
      workspaceDir: ws,
      graphId,
      threadId: freshThread,
      safeContent: "继续?",
      governanceTurn: false,
      governanceActive: false,
      now,
    });
    assert.equal(casualTurn.goalRun, undefined);
    assert.equal(casualTurn.planRun, undefined);
    assert.equal(store.read(graphId, freshThread), null, "Casual chat must never create goal.json");
    casualTurn.cleanup?.();
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("wait_hooks tool group: allowlist, multi-source hook early wakeup (file/run/subagent/trigger), all-mode, timeout, manual wake, and SSRF/path guards", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-wait-hooks-"));
  try {
    const graphId = WORKSPACE_ASSISTANT_GRAPH_ID;
    const threadId = "t-wait-1";
    const goalStore = new AssistantGoalStore(ws);
    goalStore.startEntry({
      graphId,
      threadId,
      kind: "goal",
      objective: "构建并验证游戏工程",
      maxRounds: 4,
      status: "running",
    });

    // 1) Tool group wiring & allowlist check
    assert.ok(ASSISTANT_TOOL_GROUPS.wait_hooks.tools.has("register_wait_hook"));
    assert.ok(ASSISTANT_TOOL_GROUPS.wait_hooks.tools.has("wait_for_hooks"));
    assert.ok(ASSISTANT_TOOL_GROUPS.wait_hooks.tools.has("list_wait_hooks"));
    assert.ok(ASSISTANT_TOOL_GROUPS.wait_hooks.tools.has("cancel_wait_hook"));
    assert.doesNotThrow(() =>
      assertAssistantToolAllowlist([
        "update_goal_checklist",
        "register_wait_hook",
        "wait_for_hooks",
        "list_wait_hooks",
        "cancel_wait_hook",
      ]),
    );
    assert.ok(detectAutoActivatedToolGroups({ content: "请挂 hook 监听文件并等待 30 秒" }).includes("wait_hooks"));
    const goalCmd = BUILTIN_SLASH_COMMANDS.find((c) => c.name === "goal");
    assert.ok(goalCmd?.toolGroups?.includes("wait_hooks"));

    // Mutable inspect ports simulating live runtime events
    let mockRunStatus = "running";
    let mockSubagentStatus: "running" | "completed" = "running";
    const mockTriggerHistory: Array<{ triggerId: string; firedAt: number; outcome: string }> = [
      { triggerId: "trig-1", firedAt: 1000, outcome: "ok" },
    ];
    const inspectStub = {
      listRuns: () => [{ runId: "run-99", status: mockRunStatus }],
      runView: (_g: string, id: string) => ({ runId: id, status: mockRunStatus }),
      runTools: () => [],
      listEntries: () => [],
      readBlackboard: () => ({}),
      listConfiguredModels: () => [],
      subagents: {
        getCatalog: async () => ({ assistantAgents: [], externalClis: [] }),
        spawnSubagent: async () => {
          throw new Error("unused");
        },
        launchAgentTeam: async () => {
          throw new Error("unused");
        },
        listRuns: () => [
          {
            runId: "sub-42",
            agentId: "builtin:builder",
            agentName: "Builder",
            agentKind: "assistant-builtin" as const,
            toolProfile: "builder",
            task: "build",
            status: mockSubagentStatus,
            startedAt: 1000,
            changedFiles: [],
          },
        ],
        abortRun: () => 0,
      },
      triggers: {
        list: () => ({ items: [] }),
        get: () => ({}),
        history: () => [...mockTriggerHistory],
        previewCron: () => ({}),
        create: async () => ({}),
        update: async () => ({}),
        toggle: async () => ({}),
        fireNow: async () => ({}),
        delete: async () => ({}),
      },
    } as unknown as AssistantInspectPorts;

    const registry = new AssistantWaitHookRegistry({
      workspaceDir: ws,
      graphId,
      threadId,
      goalStore,
      inspect: inspectStub,
      pollIntervalMs: 25,
    });
    const tools = createWaitHookTools(registry);
    assert.equal(tools.length, 4);

    // 2) Security guardrails: reject path traversal & non-loopback SSRF URLs
    assert.throws(() => registry.register({ kind: "file_change", target: "../../outside.txt" }), /安全拒绝/);
    assert.throws(() => registry.register({ kind: "http_health", target: "http://example.com/health" }), /安全拒绝/);

    // 3) File hook triggers early wakeup well before timeout
    const fileHook = registry.register({
      kind: "file_change",
      target: "dist/ready.txt",
      condition: "contains",
      matchPattern: "BUILD_OK",
      label: "等待构建完成标志",
    });
    const fileWaitPromise = registry.waitForHooks({
      timeoutMs: 4000,
      hookIds: [fileHook.hookId],
      mode: "any",
      reason: "等待 dist/ready.txt 写入 BUILD_OK",
    });
    // Goal store reflects waiting state while suspended
    assert.equal(goalStore.read(graphId, threadId)?.status, "waiting");
    setTimeout(() => {
      const distDir = join(ws, "dist");
      if (!existsSync(distDir)) writeFileSync(join(ws, "dummy"), "", "utf8");
      const targetFile = join(ws, "dist", "ready.txt");
      // mkdir via store write or node:fs
      import("node:fs").then(({ mkdirSync }) => {
        mkdirSync(distDir, { recursive: true });
        writeFileSync(targetFile, "status=BUILD_OK\n", "utf8");
      });
    }, 45);
    const fileRes = await fileWaitPromise;
    assert.equal(fileRes.wokeBy, "hook");
    assert.equal(fileRes.triggeredHooks.length, 1);
    assert.equal(fileRes.triggeredHooks[0]?.kind, "file_change");
    assert.ok(fileRes.waitedMs < 2000, `Expected fast hook wakeup, got ${fileRes.waitedMs}ms`);
    assert.equal(goalStore.read(graphId, threadId)?.status, "running", "Status must restore to running after wakeup");
    assert.equal(goalStore.read(graphId, threadId)?.lastWakeup?.wokeBy, "hook");

    // 4) Multi-head race (mode="any"): run_status + subagent_done + trigger_fired -> subagent finishes first
    const hkRun = registry.register({ kind: "run_status", target: "run-99", label: "产线试跑" });
    const hkSub = registry.register({ kind: "subagent_done", target: "sub-42", label: "Builder 构建" });
    const hkTrig = registry.register({ kind: "trigger_fired", target: "trig-1", label: "定时触发器" });
    setTimeout(() => {
      mockSubagentStatus = "completed";
    }, 40);
    const raceRes = await registry.waitForHooks({
      timeoutMs: 3000,
      hookIds: [hkRun.hookId, hkSub.hookId, hkTrig.hookId],
      mode: "any",
    });
    assert.equal(raceRes.wokeBy, "hook");
    assert.equal(raceRes.triggeredHooks[0]?.hookId, hkSub.hookId);
    assert.equal(raceRes.pendingHooks.length, 2);

    // 5) All-mode (mode="all"): waits until BOTH remaining hooks (run_status + trigger_fired) fire
    setTimeout(() => {
      mockRunStatus = "completed";
    }, 35);
    setTimeout(() => {
      mockTriggerHistory.push({ triggerId: "trig-1", firedAt: 2500, outcome: "ok" });
    }, 75);
    const allRes = await registry.waitForHooks({
      timeoutMs: 3000,
      hookIds: [hkRun.hookId, hkTrig.hookId],
      mode: "all",
    });
    assert.equal(allRes.wokeBy, "hook");
    assert.equal(allRes.triggeredHooks.length, 2);
    assert.equal(allRes.pendingHooks.length, 0);

    // 6) Timed wait expiration (timeout fallback)
    const timeoutRes = await registry.waitForHooks({ timeoutMs: 50, hookIds: [] });
    assert.equal(timeoutRes.wokeBy, "timeout");

    // 7) Manual wake from UI/Daemon wakes waiter immediately without aborting
    const manualWaitPromise = registry.waitForHooks({ timeoutMs: 4000, reason: "等待外部服务" });
    setTimeout(() => {
      assert.equal(wakeWaitHooksForThread(graphId, threadId), true);
    }, 40);
    const manualRes = await manualWaitPromise;
    assert.equal(manualRes.wokeBy, "manual_wake");
    assert.ok(manualRes.waitedMs < 1500);
    registry.dispose();
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Wave E3: FileCheckpointStore captures pre-write snapshots and reverts modified + newly created files atomically", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-wave-e-ckpt-"));
  try {
    const existingAbs = join(ws, "existing.ts");
    const newAbs = join(ws, "created.ts");
    writeFileSync(existingAbs, "export const v = 1;\n", "utf8");

    const store = new FileCheckpointStore(ws);
    const rec = store.beginCheckpoint({
      runId: "sub_abc123",
      agentId: "builtin:builder",
      agentName: "Builder",
      task: "更新版本号并新建辅助模块",
    });

    // Capture original before 1st edit, edit twice, capture new file before creation
    rec.captureBeforeWrite("existing.ts", existingAbs);
    writeFileSync(existingAbs, "export const v = 2;\n", "utf8");
    rec.captureBeforeWrite("existing.ts", existingAbs); // must NOT overwrite original snapshot v=1
    writeFileSync(existingAbs, "export const v = 3;\n", "utf8");

    rec.captureBeforeWrite("created.ts", newAbs);
    writeFileSync(newAbs, "export const added = true;\n", "utf8");

    const summary = rec.commit(["existing.ts", "created.ts"]);
    assert.ok(summary);
    assert.deepEqual(summary.files.sort(), ["created.ts", "existing.ts"]);

    const listed = store.list(10);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.checkpointId, summary.checkpointId);

    const reverted = store.revert(summary.checkpointId);
    assert.equal(reverted.ok, true);
    assert.deepEqual(reverted.restoredFiles, ["existing.ts"]);
    assert.deepEqual(reverted.deletedFiles, ["created.ts"]);
    assert.equal(readFileSync(existingAbs, "utf8"), "export const v = 1;\n");
    assert.equal(existsSync(newAbs), false);
    assert.ok(store.list(10)[0]?.revertedAt);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Round 3 Bug #3: external CLI probe cache (45s TTL) deduplicates & invalidates on POST /api/assistant/external-clis/probe, ?refreshProbes=1, and CLI override update", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-r3-probe-cache-"));
  try {
    let clock = 1_700_000_000_000;
    let probeCalls = 0;
    let probeGeneration = 1;
    const stubRunner: SessionRunner = {
      createSession: async () => ({
        run: async () => undefined,
        getLastAssistantText: () => "",
        getActiveToolNames: () => [],
        dispose: async () => undefined,
      }),
    };

    assert.equal(EXTERNAL_CLI_PROBE_CACHE_TTL_MS, 45_000);

    const { store, runtime } = createDaemonSubagentRuntime({
      workspaceDir: ws,
      agentDir: join(ws, ".agent"),
      runner: stubRunner,
      now: () => clock,
      probeExternalAgent: async (command) => {
        probeCalls += 1;
        await new Promise((r) => setTimeout(r, 5));
        return {
          available: true,
          command,
          version: `gen-${probeGeneration}`,
          resolvedPath: `/mock/${command}`,
          durationMs: 5,
        };
      },
    });

    // 1) Initial catalog call probes all 3 built-in external CLIs; concurrent callers share inflight work
    const [cat1a, cat1b] = await Promise.all([runtime.getCatalog(), runtime.getCatalog()]);
    assert.equal(cat1a.externalClis.length, 3);
    assert.equal(cat1b.externalClis.length, 3);
    const initialCalls = probeCalls;
    assert.equal(initialCalls, 3, "concurrent getCatalog must deduplicate in-flight OS probes");
    assert.equal(cat1a.externalClis[0]?.version, "gen-1");

    // 2) Within 45s TTL -> 0 additional OS probes
    clock += 20_000;
    probeGeneration = 2;
    const cat2 = await runtime.getCatalog();
    assert.equal(probeCalls, initialCalls, "cached probe result must avoid OS child process within 45s TTL");
    assert.equal(cat2.externalClis[0]?.version, "gen-1");

    // 3) Explicit POST /api/assistant/external-clis/probe immediately invalidates cache
    let httpStatus = 0;
    let httpBody: Record<string, unknown> = {};
    const makeReq = (method: string, payload?: unknown): IncomingMessage =>
      Object.assign(
        Readable.from(payload !== undefined ? [Buffer.from(JSON.stringify(payload), "utf8")] : []),
        { method },
      ) as unknown as IncomingMessage;

    await handleAssistantAgentsHttpRequest(
      makeReq("POST", { runtimeId: "claude" }),
      {} as ServerResponse,
      new URL("http://127.0.0.1/api/assistant/external-clis/probe"),
      {
        checkOrigin: () => true,
        checkBearer: () => true,
        sendJson: (s, b) => {
          httpStatus = s;
          httpBody = b as Record<string, unknown>;
        },
        getWorkspaceDir: () => ws,
        getSubagentStore: () => store,
        getSubagentRuntime: () => runtime,
      },
    );
    assert.equal(httpStatus, 200);
    assert.equal(httpBody.ok, true);
    assert.equal(probeCalls, initialCalls + 3, "explicit /external-clis/probe must invalidate cache immediately");
    const refreshedClis = httpBody.externalClis as Array<{ version?: string }>;
    assert.equal(refreshedClis[0]?.version, "gen-2");

    // 4) Override update on disk changes cache fingerprint and invalidates immediately within TTL
    probeGeneration = 3;
    const reg = new CalcitePluginRegistry({ workspaceDir: ws });
    reg.setCommandOverride("claude", "claude-custom");
    const catAfterOverride = await runtime.getCatalog();
    assert.equal(probeCalls, initialCalls + 6, "CLI override update must invalidate cached probes immediately");
    const claudeEntry = catAfterOverride.externalClis.find((c) => c.runtimeId === "claude");
    assert.equal(claudeEntry?.command, "claude-custom");
    assert.equal(claudeEntry?.version, "gen-3");

    // 5) Advancing clock past 45s TTL expires cache cleanly
    clock += EXTERNAL_CLI_PROBE_CACHE_TTL_MS + 1;
    probeGeneration = 4;
    const catAfterTtl = await runtime.getCatalog();
    assert.equal(probeCalls, initialCalls + 9, "cache must expire after 45s TTL");
    assert.equal(catAfterTtl.externalClis[0]?.version, "gen-4");

    // 6) GET /api/assistant/agents?refreshProbes=1 bypasses cache immediately
    probeGeneration = 5;
    await handleAssistantAgentsHttpRequest(
      makeReq("GET"),
      {} as ServerResponse,
      new URL("http://127.0.0.1/api/assistant/agents?refreshProbes=1"),
      {
        checkOrigin: () => true,
        checkBearer: () => true,
        sendJson: (s, b) => {
          httpStatus = s;
          httpBody = b as Record<string, unknown>;
        },
        getWorkspaceDir: () => ws,
        getSubagentStore: () => store,
        getSubagentRuntime: () => runtime,
      },
    );
    assert.equal(httpStatus, 200);
    assert.equal(probeCalls, initialCalls + 12);
    assert.equal((httpBody.externalClis as Array<{ version?: string }>)[0]?.version, "gen-5");
  } finally {
    invalidateExternalCliProbeCache(ws);
    rmSync(ws, { recursive: true, force: true });
  }
});
