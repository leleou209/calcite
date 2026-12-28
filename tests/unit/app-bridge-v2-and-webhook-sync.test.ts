/**
 * 回归与集成测试：
 * 1. LocalAppHostService App Bridge v2（同源 client.js SDK、跨站 403 防护、SSE /__calcite_bridge__/stream、sync/async /__calcite_bridge__/invoke）
 * 2. Webhook 触发器 responseMode（async_202 / sync_json / sse_stream / sync_timeout）真实 HTTP 闭环
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { startLocalAppHost, type LocalAppBridgeStreamEvent } from "../../packages/node-agent/src/local-app-host.ts";
import { createCalciteDaemon } from "../../apps/daemon/src/index.ts";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "calcite-bridge-webhook-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

describe("App Bridge v2 (LocalAppHostService)", () => {
  it("serves same-origin client.js SDK, blocks cross-site script theft, streams SSE events, and supports sync/async invoke", async () => {
    await withTempDir(async (dir) => {
      const appDir = join(dir, "web");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "index.html"), "<!doctype html><html><body>OK</body></html>", "utf8");

      const listeners = new Set<(ev: LocalAppBridgeStreamEvent) => void>();
      const bb: Record<string, unknown> = { reply: "initial" };

      const host = await startLocalAppHost({
        workspaceDir: dir,
        rootDir: appDir,
        entryFile: "index.html",
        enableAppBridge: true,
        bridgeBlackboardKeys: ["reply"],
        subscribeStream: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        onBridgeInvoke: async (req) => {
          if (req.mode === "async") {
            return { ok: true, mode: "async", runId: "run-test-1", status: "accepted" };
          }
          if (req.action === "slow") {
            return { ok: false, mode: "sync", runId: "run-test-1", status: "timeout", error: "sync_timeout" };
          }
          const text = typeof req.input === "string" ? req.input : JSON.stringify(req.input ?? {});
          bb.reply = `echo:${text}`;
          return {
            ok: true,
            mode: "sync",
            runId: "run-test-1",
            status: "completed",
            output: `echo:${text}`,
            blackboardValue: bb.reply,
          };
        },
        readBlackboard: (k) => bb[k],
        writeBlackboard: (k, v) => {
          bb[k] = v;
          return { version: 2 };
        },
      });

      try {
        assert.ok(host.bridgeToken, "bridgeToken must exist when enableAppBridge=true");

        // 1. 同源获取 client.js 成功
        const sdkRes = await fetch(`${host.origin}/__calcite_bridge__/client.js`, {
          headers: { "Sec-Fetch-Site": "same-origin" },
        });
        assert.equal(sdkRes.status, 200);
        assert.equal(sdkRes.headers.get("cross-origin-resource-policy"), "same-origin");
        const sdkText = await sdkRes.text();
        assert.ok(sdkText.includes("window.calciteBridge"), "client.js should define window.calciteBridge");
        assert.ok(sdkText.includes(host.bridgeToken), "client.js should embed bridge token");

        // 2. 跨站 <script> 请求 client.js 必须 403 拒绝
        const crossSiteRes = await fetch(`${host.origin}/__calcite_bridge__/client.js`, {
          headers: { "Sec-Fetch-Site": "cross-site" },
        });
        assert.equal(crossSiteRes.status, 403);

        const crossOriginRefererRes = await fetch(`${host.origin}/__calcite_bridge__/client.js`, {
          headers: { Referer: "https://evil.example/steal.html" },
        });
        assert.equal(crossOriginRefererRes.status, 403);

        // 3. 未鉴权访问 SSE stream 必须 401
        const unauthStream = await fetch(`${host.origin}/__calcite_bridge__/stream`);
        assert.equal(unauthStream.status, 401);

        // 4. 鉴权 SSE stream 收到 ready + node_delta + run_ended
        const streamAbort = new AbortController();
        const streamRes = await fetch(
          `${host.origin}/__calcite_bridge__/stream?token=${encodeURIComponent(host.bridgeToken)}`,
          { signal: streamAbort.signal },
        );
        assert.equal(streamRes.status, 200);
        assert.ok((streamRes.headers.get("content-type") ?? "").includes("text/event-stream"));
        const reader = streamRes.body!.getReader();
        const decoder = new TextDecoder();

        const readUntil = async (marker: string): Promise<string> => {
          let buf = "";
          const deadline = Date.now() + 4000;
          while (Date.now() < deadline) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            if (buf.includes(marker)) return buf;
          }
          return buf;
        };

        const readyChunk = await readUntil("event: ready");
        assert.ok(readyChunk.includes("event: ready"));

        // 推送一条 node_delta 与一条 run_ended
        for (const l of listeners) {
          l({ event: "node_delta", data: { nodeUid: "llm_1", delta: "你好" } });
          l({ event: "run_ended", id: 9, data: { status: "completed" } });
        }
        const liveChunk = await readUntil("event: run_ended");
        assert.ok(liveChunk.includes("event: node_delta"));
        assert.ok(liveChunk.includes("你好"));
        assert.ok(liveChunk.includes("id: 9"));
        streamAbort.abort();
        await reader.cancel().catch(() => {});

        // 5. invoke sync / async / timeout
        const syncRes = await fetch(`${host.origin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Calcite-Bridge-Token": host.bridgeToken,
          },
          body: JSON.stringify({ action: "chat", input: "ping", mode: "sync" }),
        });
        assert.equal(syncRes.status, 200);
        const syncJson = (await syncRes.json()) as Record<string, unknown>;
        assert.equal(syncJson.ok, true);
        assert.equal(syncJson.output, "echo:ping");
        assert.equal(syncJson.blackboardValue, "echo:ping");

        const asyncRes = await fetch(`${host.origin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${host.bridgeToken}`,
          },
          body: JSON.stringify({ action: "chat", input: "bg", mode: "async" }),
        });
        assert.equal(asyncRes.status, 202);

        const timeoutRes = await fetch(`${host.origin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${host.bridgeToken}`,
          },
          body: JSON.stringify({ action: "slow", mode: "sync" }),
        });
        assert.equal(timeoutRes.status, 504);
      } finally {
        await host.close();
      }
    });
  });
});

describe("Webhook Trigger responseMode (async_202 / sync_json / sse_stream)", () => {
  it("supports async_202, sync_json (200 output + 504 timeout), and sse_stream over real daemon HTTP", async () => {
    await withTempDir(async (dir) => {
      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        agentDir: join(dir, "agent"),
        port: 0,
        modelService: null,
        governancePump: false,
        triggerAutoStart: false,
        startProxyGateway: false,
        warmUpCapabilities: false,
        testIsolated: true,
      });

      const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const res = await daemon.router.dispatch({ id: 1, method, params });
        if ("error" in res) throw new Error(`RPC ${method} failed: ${res.error.message}`);
        return res.result as T;
      };

      try {
        // 创建一个确定性 0-Agent 图：trigger-webhook -> script-js（快速回显输入）
        const graphId = "g-wh-sync";
        await rpc("workspace.create_graph", { graphId, name: "Webhook Sync Test" });
        await rpc("graph.apply", {
          graphId,
          baseVersion: 1,
          idempotencyKey: "setup-webhook-sync-graph",
          ops: [
            {
              op: "instantiate_prefab",
              uid: "wh_in",
              prefabId: "builtin:trigger-webhook",
              overrides: {
                label: "Webhook In",
                trigger: {
                  kind: "webhook",
                  enabled: true,
                  webhook: {
                    authMode: "bearer",
                    responseMode: "sync_json",
                    syncTimeoutMs: 15_000,
                    responseNodeUid: "reply_js",
                  },
                  concurrencyPolicy: "parallel",
                  runMode: "from_trigger",
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "reply_js",
              prefabId: "builtin:script-js",
              overrides: {
                label: "Reply JS",
                script: {
                  mode: "inline_js",
                  code: `
                    const raw = String(input || "").trim();
                    let parsed = {};
                    try { parsed = JSON.parse(raw); } catch {}
                    if (parsed.delayMs) {
                      await new Promise((r) => setTimeout(r, Number(parsed.delayMs)));
                    }
                    return "REPLY:" + (parsed.msg || raw);
                  `,
                },
              },
            },
            {
              op: "add_edge",
              edge: { id: "e_wh_reply", from: "wh_in", fromPort: "out", to: "reply_js", kind: "required", enabled: true },
            },
          ],
        });

        // 刷新触发器目录并取出画布 Webhook 的 URL 与 Secret
        const listed = await rpc<{ items: Array<{ id: string; nodeUid?: string; state: { webhookUrl?: string } }> }>(
          "trigger.list",
          {},
        );
        const whItem = listed.items.find((i) => i.nodeUid === "wh_in");
        assert.ok(whItem, "canvas webhook trigger should be indexed");
        const revealed = await rpc<{ secret: string; webhookUrl: string }>("trigger.rotate_secret", {
          triggerId: whItem.id,
          revealOnly: true,
        });

        // 1. sync_json 模式：直接 200 返回 reply_js 的完整输出
        const syncRes = await fetch(revealed.webhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${revealed.secret}`,
          },
          body: JSON.stringify({ msg: "hello-sync" }),
        });
        assert.equal(syncRes.status, 200);
        const syncBody = (await syncRes.json()) as Record<string, unknown>;
        assert.equal(syncBody.ok, true);
        assert.equal(syncBody.finalStatus, "completed");
        assert.equal(syncBody.responseNodeUid, "reply_js");
        assert.equal(syncBody.output, "REPLY:hello-sync");

        // 2. 切换为 sse_stream 模式：接收 trigger_accepted + node_completed + done/run_ended
        const sseTrigger = await rpc<{ item: { id: string; state: { webhookUrl?: string } }; webhookSecret: string }>("trigger.create", {
          name: "SSE Webhook",
          kind: "webhook",
          enabled: true,
          webhook: {
            authMode: "bearer",
            responseMode: "sse_stream",
            syncTimeoutMs: 15_000,
            responseNodeUid: "reply_js",
          },
          target: {
            kind: "graph_run",
            graphId,
            branchId: "main",
            entryNodeUid: "wh_in",
            runMode: "from_trigger",
          },
          concurrencyPolicy: "parallel",
          onFailure: "none",
        });
        const sseRevealed = await rpc<{ webhookUrl: string; secret: string }>("trigger.rotate_secret", {
          triggerId: sseTrigger.item.id,
          revealOnly: true,
        });
        const sseRes = await fetch(sseRevealed.webhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${sseTrigger.webhookSecret}`,
          },
          body: JSON.stringify({ msg: "hello-sse" }),
        });
        assert.equal(sseRes.status, 200);
        assert.ok((sseRes.headers.get("content-type") ?? "").includes("text/event-stream"));
        const sseText = await sseRes.text();
        assert.ok(sseText.includes("event: trigger_accepted"), `expected trigger_accepted in SSE:\n${sseText}`);
        assert.ok(sseText.includes("event: node_completed"), `expected node_completed in SSE:\n${sseText}`);
        assert.ok(sseText.includes("REPLY:hello-sse"), `expected reply output in SSE:\n${sseText}`);

        // 3. 保持 async_202 默认兼容
        const asyncTrigger = await rpc<{ item: { id: string; state: { webhookUrl?: string } }; webhookSecret: string }>("trigger.create", {
          name: "Async Webhook",
          kind: "webhook",
          enabled: true,
          webhook: { authMode: "bearer" },
          target: {
            kind: "graph_run",
            graphId,
            branchId: "main",
            entryNodeUid: "wh_in",
            runMode: "from_trigger",
          },
          concurrencyPolicy: "parallel",
          onFailure: "none",
        });
        const asyncRevealed = await rpc<{ webhookUrl: string; secret: string }>("trigger.rotate_secret", {
          triggerId: asyncTrigger.item.id,
          revealOnly: true,
        });
        const asyncRes = await fetch(asyncRevealed.webhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${asyncTrigger.webhookSecret}`,
          },
          body: JSON.stringify({ msg: "hello-async" }),
        });
        assert.equal(asyncRes.status, 202);
        const asyncBody = (await asyncRes.json()) as Record<string, unknown>;
        assert.equal(asyncBody.ok, true);
        assert.ok(typeof asyncBody.runId === "string");

        // 4. sync_json 超时返回 504 sync_timeout
        const timeoutTrigger = await rpc<{ item: { id: string; state: { webhookUrl?: string } }; webhookSecret: string }>("trigger.create", {
          name: "Timeout Webhook",
          kind: "webhook",
          enabled: true,
          webhook: {
            authMode: "bearer",
            responseMode: "sync_json",
            syncTimeoutMs: 1000,
            responseNodeUid: "reply_js",
          },
          target: {
            kind: "graph_run",
            graphId,
            branchId: "main",
            entryNodeUid: "wh_in",
            runMode: "from_trigger",
          },
          concurrencyPolicy: "parallel",
          onFailure: "none",
        });
        const timeoutRevealed = await rpc<{ webhookUrl: string; secret: string }>("trigger.rotate_secret", {
          triggerId: timeoutTrigger.item.id,
          revealOnly: true,
        });
        const timeoutRes = await fetch(timeoutRevealed.webhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${timeoutTrigger.webhookSecret}`,
          },
          body: JSON.stringify({ msg: "too-slow", delayMs: 2200 }),
        });
        assert.equal(timeoutRes.status, 504);
        const timeoutBody = (await timeoutRes.json()) as Record<string, unknown>;
        assert.equal(timeoutBody.ok, false);
        assert.equal(timeoutBody.error, "sync_timeout");
      } finally {
        await daemon.close("test_end");
      }
    });
  });
});
