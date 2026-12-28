import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ControlledAppGateway,
  buildControlledAppLeaseTools,
  normalizeAppKey,
} from "../../../packages/node-agent/src/environment/controlled-app-gateway.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("ControlledAppGateway — multi-Agent single-instance app concurrency", () => {
  it("normalizes app names, exe paths, AUMIDs, and Chinese aliases consistently", () => {
    assert.equal(normalizeAppKey("微信"), "weixin");
    assert.equal(normalizeAppKey("C:\\Program Files\\Tencent\\Weixin\\Weixin.exe"), "weixin");
    assert.equal(normalizeAppKey("wechat4"), "weixin");
    assert.equal(normalizeAppKey("1F8B0F94.122165AE053F_j2p0p5q0044a6!CLOUDMUSIC"), "cloudmusic");
    assert.equal(normalizeAppKey("网易云音乐"), "cloudmusic");
    assert.equal(normalizeAppKey("ZCode.exe"), "zcode");
  });

  it("serializes 3 concurrent WeChat writers atomically with priority ordering and zero interleaving", async () => {
    const gw = new ControlledAppGateway({ readCacheTtlMs: 500 });
    const trace: string[] = [];

    const runWechatTx = async (agentId: string, priority: "high" | "normal" | "low", holdMs: number) => {
      await gw.acquireAppLease({
        app: "微信",
        agentId,
        priority,
        holdClipboard: true,
        reason: `send by ${agentId}`,
      });
      trace.push(`${agentId}:begin`);
      await gw.runCuaTool({
        agentId,
        toolName: "clipboard_write",
        args: { text: `msg-from-${agentId}` },
        invoke: async () => {
          trace.push(`${agentId}:clipboard`);
          await sleep(holdMs);
          return { content: [{ type: "text", text: "ok" }] };
        },
      });
      await gw.runCuaTool({
        agentId,
        toolName: "run_steps",
        args: { app: "Weixin", delivery_mode: "foreground", steps: [{ tool: "hotkey", args: { keys: ["ctrl", "v"] } }] },
        invoke: async () => {
          trace.push(`${agentId}:send`);
          await sleep(holdMs);
          return { content: [{ type: "text", text: "ok" }] };
        },
      });
      trace.push(`${agentId}:end`);
      gw.releaseAppLease({ agentId, app: "weixin" });
    };

    const pA = runWechatTx("agent-A", "normal", 25);
    await sleep(5); // A acquires first
    const pLow = runWechatTx("agent-Low", "low", 15);
    const pHigh = runWechatTx("agent-High", "high", 15);
    await Promise.all([pA, pLow, pHigh]);

    // 严格原子事务：绝无交错，且 high 优先于 low 获得锁
    assert.deepEqual(trace, [
      "agent-A:begin",
      "agent-A:clipboard",
      "agent-A:send",
      "agent-A:end",
      "agent-High:begin",
      "agent-High:clipboard",
      "agent-High:send",
      "agent-High:end",
      "agent-Low:begin",
      "agent-Low:clipboard",
      "agent-Low:send",
      "agent-Low:end",
    ]);
    assert.equal(gw.getStatus().activeLeases.length, 0);
    assert.equal(gw.getStatus().stats.totalQueued >= 2, true);
  });

  it("allows cross-app background UIA writes on ZCode & NetEase to run in true parallel while WeChat is locked", async () => {
    const gw = new ControlledAppGateway();
    const events: string[] = [];

    await gw.acquireAppLease({ app: "微信", agentId: "agent-wechat", holdClipboard: true });
    events.push("wechat:locked");

    // 微信被独占期间，ZCode 和 网易云的纯后台 UIA 点击无需等待微信释放即可并发完成
    await Promise.all([
      gw.runCuaTool({
        agentId: "agent-zcode",
        toolName: "click",
        args: { app: "ZCode", delivery_mode: "background", element_token: "s1:10" },
        invoke: async () => {
          await sleep(15);
          events.push("zcode:done");
          return { content: [{ type: "text", text: "ok" }] };
        },
      }),
      gw.runCuaTool({
        agentId: "agent-netease",
        toolName: "click",
        args: { app: "cloudmusic", delivery_mode: "background", element_token: "s2:19" },
        invoke: async () => {
          await sleep(15);
          events.push("netease:done");
          return { content: [{ type: "text", text: "ok" }] };
        },
      }),
    ]);

    gw.releaseAppLease({ agentId: "agent-wechat", app: "微信" });
    events.push("wechat:released");

    assert.equal(events[0], "wechat:locked");
    assert.equal(events[3], "wechat:released");
    assert.ok(events.slice(1, 3).includes("zcode:done"));
    assert.ok(events.slice(1, 3).includes("netease:done"));
  });

  it("coalesces concurrent identical read-only observations and invalidates cache immediately on write", async () => {
    const gw = new ControlledAppGateway({ readCacheTtlMs: 2_000 });
    let captureCount = 0;

    const readCall = (agentId: string) =>
      gw.runCuaTool({
        agentId,
        toolName: "get_window_state",
        args: { pid: 37244, window_id: 58918686, include_accessibility_tree: false },
        invoke: async () => {
          captureCount += 1;
          await sleep(20);
          return { content: [{ type: "text", text: `frame-${captureCount}` }] };
        },
      });

    gw.bindProcess("Weixin.exe", 37244, 58918686);

    // 4 个并发只读 Agent 共享同一次 WGC 抓帧
    const results = await Promise.all([readCall("r1"), readCall("r2"), readCall("r3"), readCall("r4")]);
    assert.equal(captureCount, 1);
    assert.equal(gw.getStatus().stats.totalCoalescedReads, 3);
    for (const r of results) {
      assert.equal((r as any).content[0].text, "frame-1");
    }

    // 任意写操作后缓存立刻失效，下次验真读必须触发新一帧抓取
    await gw.runCuaTool({
      agentId: "w1",
      toolName: "press_key",
      args: { pid: 37244, window_id: 58918686, key: "return" },
      invoke: async () => ({ content: [{ type: "text", text: "sent" }] }),
    });
    const afterWrite = await readCall("w1");
    assert.equal(captureCount, 2);
    assert.equal((afterWrite as any).content[0].text, "frame-2");
  });

  it("auto-learns pid/window_id bindings from list_windows so implicit pid writes queue behind explicit app leases", async () => {
    const gw = new ControlledAppGateway({ readCacheTtlMs: 0 });
    await gw.runCuaTool({
      agentId: "observer",
      toolName: "list_windows",
      args: { app: "Weixin" },
      invoke: async () => ({
        content: [{ type: "text", text: '- Weixin.exe (pid 37244) "微信" [window_id: 58918686]' }],
      }),
    });

    assert.equal(gw.getStatus().knownPidBindings["37244"], "weixin");

    const order: string[] = [];
    await gw.acquireAppLease({ app: "微信", agentId: "holder" });
    const implicitWriter = gw.runCuaTool({
      agentId: "implicit-agent",
      toolName: "click",
      args: { pid: 37244, window_id: 58918686, x: 100, y: 100 },
      invoke: async () => {
        order.push("implicit-ran");
        return { content: [{ type: "text", text: "clicked" }] };
      },
    });

    await sleep(25);
    assert.deepEqual(order, [] as string[]); // 必须乖乖排队，不能插队
    order.push("holder-releasing");
    gw.releaseAllForAgent("holder"); // 模拟节点退出兜底释放
    await implicitWriter;
    assert.deepEqual(order, ["holder-releasing", "implicit-ran"]);
  });

  it("rejects queued and new write locks immediately on emergency stop and exposes Pi lease tools", async () => {
    let stopped = false;
    const gw = new ControlledAppGateway({ isEmergencyStopped: () => stopped });
    const toolsA = buildControlledAppLeaseTools({ gateway: gw, agentId: "run1:nodeA" });
    const acquireTool = toolsA.find((t) => t.name === "app_lease_acquire")!;
    const statusTool = toolsA.find((t) => t.name === "app_lease_status")!;
    const releaseTool = toolsA.find((t) => t.name === "app_lease_release")!;

    await acquireTool.execute("c1", { app: "微信", reason: "test", holdClipboard: true }, new AbortController().signal, undefined as any, undefined as any);

    const queuedPromise = gw.acquireAppLease({ app: "weixin", agentId: "run2:nodeB" });
    await sleep(10);

    stopped = true;
    const rejectedCount = gw.rejectAllQueued("user-emergency-stop");
    assert.equal(rejectedCount, 1);
    await assert.rejects(queuedPromise, /急停/);
    await assert.rejects(gw.acquireAppLease({ app: "zcode", agentId: "run3:nodeC" }), /急停/);

    const statusRes = await statusTool.execute("c2", { app: "微信" }, new AbortController().signal, undefined as any, undefined as any);
    assert.ok(String((statusRes.content[0] as any).text).includes("run1:nodeA"));
    await releaseTool.execute("c3", {}, new AbortController().signal, undefined as any, undefined as any);
    assert.equal(gw.getStatus().activeLeases.length, 0);
  });
});
