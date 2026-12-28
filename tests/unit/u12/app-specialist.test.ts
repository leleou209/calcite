import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AppSpecialistNodeExecutor,
  AppSpecialistRuntime,
  AppSpecialistStore,
  ControlledAppGateway,
  VirtualStageManager,
  buildAppSpecialistCallerTools,
  parseSpecialistVerdict,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { diagnoseGraphV2 } from "@calcite/graph";
import { assertAssistantToolAllowlist, buildAssistantTools } from "@calcite/copilot";
import { createCalciteDaemon } from "../../../apps/daemon/src/bootstrap.ts";
import type { CompiledNodePlan, GraphTopologyDef } from "@calcite/contract";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("App Specialist System (Mode 4 — Per-App Unique Specialist & Ticket Dispatch)", () => {
  it("AppSpecialistStore seeds 3 verified builtin specialists and persists custom upserts", () => {
    const dir = makeTempDir("calcite-as-store-");
    try {
      const store1 = new AppSpecialistStore(dir);
      const seeded = store1.list();
      assert.equal(seeded.length, 3);
      assert.deepEqual(
        seeded.map((s) => s.appId),
        ["wechat", "netease", "zcode"],
      );
      assert.equal(store1.get("wechat")?.preferredChannel, "l2_vision");
      assert.equal(store1.get("zcode")?.preferredChannel, "l1_uia");
      assert.deepEqual(store1.get("wechat")?.safetyPolicy.allowedTargets, ["文件传输助手"]);

      const custom = store1.upsert({
        appId: "Feishu App",
        displayName: "飞书专员",
        processHint: "Feishu",
        preferredChannel: "l1_uia",
        safetyPolicy: {
          mode: "autonomous_guarded",
          allowedTargets: ["研发群"],
          forbiddenActions: ["审批打款"],
          customGuidance: "非白名单群聊发消息前先返回 needs_confirmation",
        },
      });
      assert.equal(custom.appId, "feishu-app");

      // Reload from disk and verify persistence
      const store2 = new AppSpecialistStore(dir);
      const reloaded = store2.get("feishu-app");
      assert.ok(reloaded);
      assert.equal(reloaded.displayName, "飞书专员");
      assert.deepEqual(reloaded.safetyPolicy.allowedTargets, ["研发群"]);

      assert.equal(store2.delete("feishu-app"), true);
      assert.equal(store2.get("feishu-app"), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serializes same-app tickets by priority while executing different apps in true parallel", async () => {
    const dir = makeTempDir("calcite-as-queue-");
    try {
      const store = new AppSpecialistStore(dir);
      const gateway = new ControlledAppGateway();
      const order: string[] = [];
      let wechatActive = 0;
      let wechatMaxOverlap = 0;
      let zcodeStartedWhileWechatBusy = false;

      const runtime = new AppSpecialistRuntime({
        store,
        appGateway: gateway,
        executeTicket: async ({ profile, ticket }) => {
          if (profile.appId === "wechat") {
            wechatActive += 1;
            wechatMaxOverlap = Math.max(wechatMaxOverlap, wechatActive);
            order.push(`start:${ticket.callerId}:${ticket.priority}`);
            await new Promise((r) => setTimeout(r, 45));
            order.push(`end:${ticket.callerId}`);
            wechatActive -= 1;
          } else if (profile.appId === "zcode") {
            if (wechatActive > 0) zcodeStartedWhileWechatBusy = true;
            await new Promise((r) => setTimeout(r, 20));
          }
          return {
            verdict: "executed",
            summary: `ok:${profile.appId}:${ticket.callerId}`,
            nextStateSummary: `last=${ticket.callerId}`,
          };
        },
      });

      // Fire 3 WeChat tickets (normal, low, high) + 1 ZCode ticket simultaneously
      const p1 = runtime.dispatch({ appId: "wechat", callerId: "w1", task: "first", priority: "normal" });
      const p2 = runtime.dispatch({ appId: "wechat", callerId: "w2", task: "low-task", priority: "low" });
      const p3 = runtime.dispatch({ appId: "wechat", callerId: "w3", task: "urgent", priority: "high" });
      const pz = runtime.dispatch({ appId: "zcode", callerId: "z1", task: "read zcode", priority: "normal" });

      const [r1, r2, r3, rz] = await Promise.all([p1, p2, p3, pz]);
      assert.equal(r1.verdict, "executed");
      assert.equal(r2.verdict, "executed");
      assert.equal(r3.verdict, "executed");
      assert.equal(rz.verdict, "executed");

      // Same-app strictly serialized (max overlap === 1), and high-priority w3 jumped ahead of low-priority w2
      assert.equal(wechatMaxOverlap, 1);
      assert.deepEqual(order, [
        "start:w1:normal",
        "end:w1",
        "start:w3:high",
        "end:w3",
        "start:w2:low",
        "end:w2",
      ]);
      // Cross-app ZCode ran concurrently while WeChat was busy!
      assert.equal(zcodeStartedWhileWechatBusy, true);
      // Cross-ticket state summary preserved
      assert.equal(runtime.getSnapshot("wechat")?.lastStateSummary, "last=w2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports autonomous safety verdicts (readonly refuse, needs_confirmation -> confirmed=true, pause/cancel/estop)", async () => {
    const dir = makeTempDir("calcite-as-safety-");
    try {
      const store = new AppSpecialistStore(dir);
      let estopped = false;
      const seenLastState: Array<string | undefined> = [];

      const runtime = new AppSpecialistRuntime({
        store,
        isEmergencyStopped: () => estopped,
        executeTicket: async ({ ticket, lastStateSummary }) => {
          seenLastState.push(lastStateSummary);
          if (ticket.task.includes("转账")) {
            return {
              verdict: "refused",
              summary: "拒绝执行：涉及资金转账高危红线。",
              reasoning: "命中 forbiddenActions: 转账",
            };
          }
          if (ticket.mode === "write" && ticket.targetHint === "张三" && !ticket.confirmed) {
            return {
              verdict: "needs_confirmation",
              summary: "目标「张三」不在默认白名单，请确认后再发。",
              reasoning: "白名单仅含文件传输助手，向真实联系人发送需确认。",
              proposedAction: "向微信联系人「张三」发送消息：今晚开会",
              nextStateSummary: "当前已查看到微信主窗口",
            };
          }
          return {
            verdict: "executed",
            summary: `已发送给 ${ticket.targetHint || "目标"} 并验真`,
            nextStateSummary: `已停留在 ${ticket.targetHint} 聊天页`,
          };
        },
      });

      // 1) Forbidden action -> refused
      const refused = await runtime.dispatch({
        appId: "wechat",
        callerId: "node:billing",
        task: "给张三转账 100 元",
        mode: "write",
      });
      assert.equal(refused.verdict, "refused");
      assert.equal(refused.status, "refused");

      // 2) Non-whitelist real contact without confirmed -> needs_confirmation
      const askConfirm = await runtime.dispatch({
        appId: "wechat",
        callerId: "assistant",
        task: "发消息：今晚开会",
        mode: "write",
        targetHint: "张三",
        confirmed: false,
      });
      assert.equal(askConfirm.verdict, "needs_confirmation");
      assert.equal(askConfirm.status, "needs_confirmation");
      assert.match(askConfirm.proposedAction ?? "", /张三/);

      // 3) Re-dispatch with confirmed=true -> executed (and receives lastStateSummary!)
      const confirmedRes = await runtime.dispatch({
        appId: "wechat",
        callerId: "assistant",
        task: "发消息：今晚开会",
        mode: "write",
        targetHint: "张三",
        confirmed: true,
      });
      assert.equal(confirmedRes.verdict, "executed");
      assert.equal(seenLastState[seenLastState.length - 1], "当前已查看到微信主窗口");

      // 4) Switch profile to readonly -> write fast-refused without invoking runner
      store.upsert({
        appId: "wechat",
        safetyPolicy: {
          mode: "readonly",
          allowedTargets: ["文件传输助手"],
          forbiddenActions: ["转账"],
          customGuidance: "只读",
        },
      });
      const roRefused = await runtime.dispatch({
        appId: "wechat",
        callerId: "node:sender",
        task: "发测试消息",
        mode: "write",
      });
      assert.equal(roRefused.verdict, "refused");
      assert.match(roRefused.reasoning ?? "", /mode=readonly/);

      // 5) Pause -> enqueue -> cancelTicket
      assert.equal(runtime.pause("zcode"), true);
      const pendingPromise = runtime.dispatch({ appId: "zcode", callerId: "c1", task: "queued task" });
      const snapWhilePaused = runtime.getSnapshot("zcode");
      assert.equal(snapWhilePaused?.state, "paused");
      assert.equal(snapWhilePaused?.queuedTickets.length, 1);
      const qTicketId = snapWhilePaused!.queuedTickets[0]!.ticketId;
      assert.equal(runtime.cancelTicket(qTicketId), true);
      const cancelled = await pendingPromise;
      assert.equal(cancelled.status, "cancelled");
      assert.equal(runtime.resume("zcode"), true);

      // 6) Emergency stop blocks dispatch immediately
      estopped = true;
      const estopTicket = await runtime.dispatch({ appId: "zcode", callerId: "c2", task: "read" });
      assert.equal(estopTicket.status, "cancelled");
      assert.equal(estopTicket.error, "desktop_emergency_stopped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses structured JSON verdicts cleanly and falls back gracefully on plain text", () => {
    const parsed = parseSpecialistVerdict(
      '已完成检查。\n```json\n{"verdict":"needs_confirmation","summary":"需确认发送","reasoning":"非白名单","proposedAction":"发送给王明","nextStateSummary":"微信会话列表","evidence":{"channel":"l2_vision","verified":true}}\n```',
      "l2_vision",
    );
    assert.equal(parsed.verdict, "needs_confirmation");
    assert.equal(parsed.summary, "需确认发送");
    assert.equal(parsed.proposedAction, "发送给王明");
    assert.equal(parsed.nextStateSummary, "微信会话列表");
    assert.equal(parsed.evidence?.channel, "l2_vision");

    const fallback = parseSpecialistVerdict("检测到高危转账，已拒绝执行。", "l2_vision");
    assert.equal(fallback.verdict, "refused");
  });

  it("exposes lightweight 3 caller tools and routes canvas AppSpecialistNodeExecutor through the same singleton", async () => {
    const dir = makeTempDir("calcite-as-tools-");
    try {
      const store = new AppSpecialistStore(dir);
      const runtime = new AppSpecialistRuntime({
        store,
        executeTicket: async ({ profile, ticket }) => ({
          verdict: "executed",
          summary: `${profile.displayName} 完成：${ticket.task}`,
          evidence: { channel: profile.preferredChannel, verified: true, windowTitle: profile.displayName },
        }),
      });

      // Business node caller tools
      const tools = buildAppSpecialistCallerTools({ port: runtime, callerId: "node:worker_1" });
      assert.deepEqual(
        tools.map((t) => t.name),
        ["app_specialist_list", "app_specialist_dispatch", "app_specialist_status"],
      );
      const listOut = await tools[0]!.execute("c1", {} as never, undefined, undefined, {} as never);
      assert.match((listOut.content[0] as { text: string }).text, /wechat/);

      const dispatchOut = await tools[1]!.execute(
        "c2",
        { appId: "netease", task: "读取最近播放歌单", mode: "read" } as never,
        undefined,
        undefined,
        {} as never,
      );
      assert.match((dispatchOut.content[0] as { text: string }).text, /网易云音乐专员 完成/);

      // Canvas Specialist Service Node executor
      const nodePlan = {
        uid: "n_wechat_svc",
        primitive: "worker",
        config: {
          label: "微信专员",
          persona: "默认读取",
          appSpecialist: { appId: "wechat", defaultMode: "read", targetHint: "文件传输助手" },
        },
      } as unknown as CompiledNodePlan;
      const exec = new AppSpecialistNodeExecutor(nodePlan, runtime);
      const res = await exec.execute({
        node: nodePlan,
        entry: 1,
        blackboardSlice: {},
        cwd: dir,
        input: "读取文件传输助手最新 3 条消息",
      });
      assert.equal(res.verdict, "PASS");
      assert.match(res.content, /微信专员 完成/);
      assert.equal(runtime.getSnapshot("wechat")?.stats.executed, 1);

      // Right-side AI Assistant tool allowlist passes with app_specialist_* tools
      assert.doesNotThrow(() =>
        assertAssistantToolAllowlist(["app_specialist_list", "app_specialist_dispatch", "app_specialist_status"]),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces per-appId uniqueness in diagnoseGraphV2 while allowing distinct apps to coexist", () => {
    const dir = makeTempDir("calcite-as-graph-");
    try {
      const prefabs = new PrefabRegistry({ workspaceDir: dir });
      prefabs.loadAll();
      assert.ok(prefabs.get("builtin:app-specialist"), "builtin:app-specialist prefab must exist");

      // Valid: wechat + zcode coexist on the same canvas
      const validTopo: GraphTopologyDef = {
        id: "g-multi-app",
        name: "Multi-App Specialists",
        version: 1,
        nodes: {
          src: { uid: "src", prefabId: "builtin:source-task", primitive: "source", lifecycle: "active", overrides: {} },
          sp_wechat: {
            uid: "sp_wechat",
            prefabId: "builtin:app-specialist",
            primitive: "worker",
            lifecycle: "active",
            overrides: { label: "微信专员", appSpecialist: { appId: "wechat", defaultMode: "read" } },
          },
          sp_zcode: {
            uid: "sp_zcode",
            prefabId: "builtin:app-specialist",
            primitive: "worker",
            lifecycle: "active",
            overrides: { label: "ZCode 专员", appSpecialist: { appId: "zcode", defaultMode: "read" } },
          },
          snk: { uid: "snk", prefabId: "builtin:sink-artifact", primitive: "sink", lifecycle: "active", overrides: {} },
        },
        edges: {
          e1: { id: "e1", from: "src", to: "sp_wechat", kind: "required", enabled: true },
          e2: { id: "e2", from: "src", to: "sp_zcode", kind: "required", enabled: true },
          e3: { id: "e3", from: "sp_wechat", to: "snk", kind: "required", enabled: true },
          e4: { id: "e4", from: "sp_zcode", to: "snk", kind: "required", enabled: true },
        },
        blackboard: {},
      } as unknown as GraphTopologyDef;
      const diagsValid = diagnoseGraphV2(validTopo, prefabs);
      assert.equal(
        diagsValid.some((d) => d.code === "E_SPECIALIST_DUPLICATE"),
        false,
      );

      // Invalid: two wechat specialist nodes in the same graph
      const dupTopo: GraphTopologyDef = {
        ...validTopo,
        nodes: {
          ...validTopo.nodes,
          sp_wechat_2: {
            uid: "sp_wechat_2",
            prefabId: "builtin:app-specialist",
            primitive: "worker",
            lifecycle: "active",
            execMode: "active",
            overrides: { label: "微信专员2", appSpecialist: { appId: "wechat", defaultMode: "write" } },
          },
        },
      };
      const diagsDup = diagnoseGraphV2(dupTopo, prefabs);
      const dupErr = diagsDup.find((d) => d.code === "E_SPECIALIST_DUPLICATE");
      assert.ok(dupErr, "duplicate wechat specialist must emit E_SPECIALIST_DUPLICATE");
      assert.equal(dupErr.severity, "error");
      assert.equal(dupErr.nodeId, "sp_wechat_2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes app_specialist.* RPC endpoints on CalciteDaemon and links emergency stop", async () => {
    const ws = makeTempDir("calcite-as-daemon-");
    const daemon = await createCalciteDaemon({
      workspaceDir: ws,
      port: 0,
      modelService: null,
      governancePump: false,
      appSpecialistRunner: async ({ profile, ticket }) => ({
        verdict: "executed",
        summary: `daemon-ok:${profile.appId}:${ticket.task}`,
      }),
      appSpecialistObserver: async (profile) => ({
        ok: true,
        appId: profile.appId,
        channel: "l1_uia",
        windowTitle: `${profile.displayName} Test Window`,
        summaryText: "Live UIA summary",
        observedAt: Date.now(),
      }),
    });

    try {
      const rpc = async (method: string, params: Record<string, unknown> = {}) => {
        const res = await daemon.router.dispatch({ id: "t1", method, params });
        if ("error" in res && res.error) throw new Error(res.error.message);
        return (res as { result: Record<string, unknown> }).result;
      };

      const listRes = await rpc("app_specialist.list");
      assert.equal((listRes.specialists as unknown[]).length, 3);

      const obsRes = await rpc("app_specialist.observe", { appId: "zcode" });
      assert.equal(obsRes.ok, true);
      assert.equal(obsRes.channel, "l1_uia");

      const dispRes = await rpc("app_specialist.dispatch", {
        appId: "zcode",
        task: "读取当前任务列表",
        mode: "read",
      });
      assert.equal(dispRes.verdict, "executed");
      assert.match(String(dispRes.summary), /daemon-ok:zcode/);

      // Emergency stop via desktop.emergency_stop blocks subsequent dispatches
      await rpc("desktop.emergency_stop", { reason: "unit-test" });
      const blocked = await rpc("app_specialist.dispatch", {
        appId: "zcode",
        task: "should be blocked",
      });
      assert.equal(blocked.error, "desktop_emergency_stopped");

      await rpc("desktop.reset_stop");
      const resumed = await rpc("app_specialist.dispatch", {
        appId: "zcode",
        task: "after reset",
      });
      assert.equal(resumed.verdict, "executed");

      const dispInfo = await rpc("app_specialist.displays");
      assert.ok(Array.isArray(dispInfo.displays));
      assert.equal(typeof dispInfo.virtualDisplayCount, "number");
      assert.equal(typeof dispInfo.staleVirtualRegCount, "number");

      const caps = await rpc("system.capabilities", { refresh: true });
      const vdCap = (caps.items as Array<{ id: string }>).find((i) => i.id === "virtual-display");
      assert.ok(vdCap, "system.capabilities should include virtual-display check");
    } finally {
      await daemon.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("VirtualStageManager probes host displays & idle time and dynamically removes stage-state file on unstageAll", async () => {
    const dir = makeTempDir("calcite-as-stage-");
    try {
      const stateFile = join(dir, "virtual-stage-state.json");
      writeFileSync(
        stateFile,
        JSON.stringify({
          records: [
            {
              appId: "wechat",
              hwnd: 99999999,
              pid: 1,
              title: "Stale Test Window",
              displayId: "display-2",
              onVirtualDisplay: true,
              origRect: { x: 100, y: 100, width: 1000, height: 700 },
              stagedRect: { x: 1920, y: 0, width: 1280, height: 800 },
              stagedAt: Date.now(),
            },
          ],
        }),
        "utf8",
      );

      const mgr = new VirtualStageManager({ agentDir: dir });
      assert.equal(mgr.listStagedRecords().length, 1);

      const displays = await mgr.listDisplays();
      if (process.platform === "win32") {
        assert.ok(displays.displays.length >= 1, "Windows host should report at least 1 primary display");
        const idleMs = await mgr.getHostIdleTimeMs();
        assert.ok(typeof idleMs === "number" && idleMs >= 0);
      }

      // Dynamic cleanup: unstageAll restores/prunes stale record and deletes virtual-stage-state.json
      const res = await mgr.unstageAll();
      assert.equal(res.restoredCount, 1);
      assert.equal(mgr.listStagedRecords().length, 0);
      assert.equal(existsSync(stateFile), false, "stage-state file must be dynamically deleted once empty");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
