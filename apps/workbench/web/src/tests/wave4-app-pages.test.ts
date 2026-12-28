import { test } from "node:test";
import { readWorkbenchPagesSources, readWorkbenchShellSources, readWorkbenchStylesBundle } from "./support/read-sources.ts";
import assert from "node:assert/strict";
import {
  DaemonClient,
  DaemonError,
  exchangeBootstrapNonce,
  isMethodNotFoundError,
} from "../api/daemon-client.ts";
import { DemoDaemon } from "../api/demo-daemon.ts";
import {
  byteLength,
  collectEvidenceRefs,
  filterGalleryGraphs,
  formatBytes,
  parsePatchLines,
  pickArtifactEntry,
  selectEvidenceTraces,
  shouldShowOnboarding,
  snapshotPairOf,
} from "../api/transport.ts";
import type { SlotMeta } from "../types.ts";

interface FakeResponse {
  ok: boolean;
  status: number;
  body: unknown;
}

const response = (status: number, body: unknown, ok = status >= 200 && status < 300): FakeResponse => ({ ok, status, body });

function fakeFetch(handler: (url: string, init?: RequestInit) => FakeResponse) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = async (input: string, init?: RequestInit) => {
    calls.push({ url: input, init });
    const res = handler(input, init);
    return {
      ok: res.ok,
      status: res.status,
      json: async () => res.body,
      text: async () => JSON.stringify(res.body),
    };
  };
  return { impl, calls };
}

type RpcOutcome = unknown | { error: { code: number; message: string; httpStatus?: number; data?: Record<string, unknown> } };

function rpcClient(handler: (method: string, params: unknown) => RpcOutcome): DaemonClient {
  return new DaemonClient({
    baseUrl: "http://127.0.0.1:19420",
    token: "tok",
    fetchImpl: async (_input, init) => {
      const payload = JSON.parse(String(init?.body)) as { method: string; params: unknown };
      const outcome = handler(payload.method, payload.params);
      if (outcome && typeof outcome === "object" && "error" in outcome) {
        const error = (outcome as { error: { httpStatus?: number } }).error;
        const status = error.httpStatus ?? 500;
        return {
          ok: false,
          status,
          json: async () => ({ jsonrpc: "2.0", id: 1, error }),
          text: async () => "",
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ jsonrpc: "2.0", id: 1, result: outcome }),
        text: async () => "",
      };
    },
  });
}

// ── W4-1 · 引导码换 Token ─────────────────────────────────────────────

test("W4-1 exchangeBootstrapNonce：POST /auth/bootstrap 一次换回 token + baseUrl", async () => {
  const { impl, calls } = fakeFetch(() =>
    response(200, { token: "tok-boot", baseUrl: "http://127.0.0.1:19420" }),
  );
  const creds = await exchangeBootstrapNonce("http://127.0.0.1:19420/", "nonce-1", impl);
  assert.deepEqual(creds, { token: "tok-boot", baseUrl: "http://127.0.0.1:19420" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "http://127.0.0.1:19420/auth/bootstrap");
  assert.equal((calls[0]!.init!.headers as Record<string, string>)["content-type"], "application/json");
  assert.deepEqual(JSON.parse(String(calls[0]!.init!.body)), { nonce: "nonce-1" });
});

test("W4-1 exchangeBootstrapNonce：响应缺 baseUrl 时回退请求来源", async () => {
  const { impl } = fakeFetch(() => response(200, { token: "tok-only" }));
  const creds = await exchangeBootstrapNonce("http://127.0.0.1:19420///", "nonce-2", impl);
  assert.deepEqual(creds, { token: "tok-only", baseUrl: "http://127.0.0.1:19420" });
});

test("W4-1 exchangeBootstrapNonce：401 引导码无效/已消费/过期 → isAuthFailure", async () => {
  const { impl } = fakeFetch(() => response(401, { error: "invalid nonce" }, false));
  await assert.rejects(
    () => exchangeBootstrapNonce("http://127.0.0.1:19420", "used-nonce", impl),
    (err: unknown) => {
      assert.ok(err instanceof DaemonError);
      assert.equal(err.httpStatus, 401);
      assert.equal(err.isAuthFailure, true);
      return true;
    },
  );
});

test("W4-1 exchangeBootstrapNonce：网络不可达与空 nonce 都转成清晰的 DaemonError", async () => {
  await assert.rejects(
    () => exchangeBootstrapNonce("http://127.0.0.1:1", "nonce", async () => {
      throw new Error("ECONNREFUSED");
    }),
    (err: unknown) => err instanceof DaemonError && err.code === -32000 && err.httpStatus === 0,
  );
  await assert.rejects(
    () => exchangeBootstrapNonce("http://127.0.0.1:19420", "   ", async () => ({
      ok: true,
      status: 200,
      json: async () => ({ token: "t" }),
      text: async () => "",
    })),
    (err: unknown) => err instanceof DaemonError && err.code === -32602,
  );
});

// ── W4-2 · 批量槽位与 -32601 降级 ────────────────────────────────────

test("W4-2 getSlotsBatch：单次 archive.get_slots_batch，不再逐节点 get_slot", async () => {
  const calls: string[] = [];
  const client = rpcClient((method) => {
    calls.push(method);
    if (method === "archive.get_slots_batch") {
      return { graphId: "g1", branchId: "main", slots: { n1: { nodeUid: "n1", entryCount: 2 } } };
    }
    throw new Error(`unexpected method ${method}`);
  });
  const res = await client.getSlotsBatch("g1", "main", ["n1", "n2"]);
  assert.deepEqual(calls, ["archive.get_slots_batch"]);
  assert.equal(res.fallbackUsed, undefined);
  assert.equal(res.slots.n1?.entryCount, 2);
});

test("W4-2 getSlotsBatch：老 Daemon -32601 → 并发回退逐节点 archive.get_slot", async () => {
  const calls: string[] = [];
  const client = rpcClient((method, params) => {
    calls.push(method);
    if (method === "archive.get_slots_batch") {
      return { error: { code: -32601, message: "Method not found", httpStatus: 404, data: { domainCode: "METHOD_NOT_FOUND" } } };
    }
    if (method === "archive.get_slot") {
      const nodeUid = String((params as { nodeUid?: string }).nodeUid);
      return { nodeUid, entryCount: nodeUid === "a" ? 3 : 1 };
    }
    throw new Error(`unexpected method ${method}`);
  });
  const res = await client.getSlotsBatch("g1", "main", ["a", "b", "c"]);
  assert.equal(calls.filter((method) => method === "archive.get_slot").length, 3);
  assert.equal(res.fallbackUsed, true);
  assert.deepEqual(Object.keys(res.slots).sort(), ["a", "b", "c"]);
  assert.equal(res.slots.a?.entryCount, 3);
});

test("W4-2 getSlotsBatch：真实 404 资源不存在绝不误判为降级", async () => {
  const calls: string[] = [];
  const client = rpcClient((method) => {
    calls.push(method);
    return { error: { code: -32602, message: "图不存在", httpStatus: 404, data: { domainCode: "RESOURCE_NOT_FOUND" } } };
  });
  await assert.rejects(
    () => client.getSlotsBatch("missing", "main", ["a"]),
    (err: unknown) => err instanceof DaemonError && err.httpStatus === 404,
  );
  assert.deepEqual(calls, ["archive.get_slots_batch"]);
  assert.equal(isMethodNotFoundError({ code: -32601 }), true);
  assert.equal(isMethodNotFoundError({ domainCode: "METHOD_NOT_FOUND" }), true);
  assert.equal(isMethodNotFoundError(new Error("boom")), false);
});

test("W4-2 systemGc：薄封装 system.gc 原样透传参数", async () => {
  const calls: Array<{ method: string; params: unknown }> = [];
  const client = rpcClient((method, params) => {
    calls.push({ method, params });
    return { prunedSnapshots: 1, prunedTrashDirs: 2, keptSnapshots: 3 };
  });
  const res = await client.systemGc({ dryRun: true, maxTrashAgeMs: 1000 });
  assert.deepEqual(res, { prunedSnapshots: 1, prunedTrashDirs: 2, keptSnapshots: 3 });
  assert.deepEqual(calls, [{ method: "system.gc", params: { dryRun: true, maxTrashAgeMs: 1000 } }]);
});

// ── W4-2 · Demo 零漂移 ───────────────────────────────────────────────

test("DemoDaemon archive.get_slots_batch：全部节点 / 指定节点 / 缺失节点均返回一致 SlotMeta", async () => {
  const demo = new DemoDaemon();
  const all = await demo.rpc<{ graphId: string; branchId: string; slots: Record<string, SlotMeta> }>(
    "archive.get_slots_batch",
    { graphId: "engineering-line" },
  );
  assert.equal(all.graphId, "engineering-line");
  assert.ok(Object.keys(all.slots).length >= 5);
  assert.equal(all.slots.n_engineer?.entryCount, 3);

  const subset = await demo.rpc<{ slots: Record<string, SlotMeta> }>("archive.get_slots_batch", {
    graphId: "engineering-line",
    nodeUids: ["n_engineer", "n_missing"],
  });
  assert.equal(subset.slots.n_engineer?.entryCount, 3);
  assert.deepEqual(subset.slots.n_missing, { nodeUid: "n_missing", entryCount: 0 });
});

test("DemoDaemon system.gc：dryRun 零副作用，真实执行返回可验证计数", async () => {
  const demo = new DemoDaemon();
  const dry = await demo.rpc<{ prunedSnapshots: number; prunedTrashDirs: number; keptSnapshots: number }>(
    "system.gc",
    { dryRun: true },
  );
  assert.deepEqual(dry, { prunedSnapshots: 0, prunedTrashDirs: 0, keptSnapshots: 5 });

  const real = await demo.rpc<{ prunedSnapshots: number; prunedTrashDirs: number; keptSnapshots: number }>(
    "system.gc",
    {},
  );
  assert.equal(real.prunedSnapshots, 2);
  assert.equal(real.prunedTrashDirs, 1);
  assert.equal(real.keptSnapshots, 3);
});

test("DemoDaemon run.tools：历史 Run 提供与验收 evidenceRef 对齐的持久化留痕", async () => {
  const demo = new DemoDaemon();
  const runs = await demo.rpc<Array<{ runId: string }>>("run.list", {});
  assert.ok(runs.length > 0);
  const traces = await demo.rpc<Array<{ id: string; tool: string; summary: string }>>("run.tools", {
    runId: runs[0]!.runId,
  });
  const engineTrace = traces.find((trace) => trace.id === "trace-n_engineer-3-1");
  assert.ok(engineTrace);
  assert.equal(engineTrace.tool, "bash");
  assert.match(engineTrace.summary, /15\/15/);
});

// ── W4-7 · 图库搜索 / 冷启动引导 ─────────────────────────────────────

test("W4-7 filterGalleryGraphs：按图名 / graphId / profileTags 不区分大小写过滤", () => {
  const graphs = [
    { graphId: "engineering-line", name: "工程交付主线", description: "规划到交付", profileTags: ["engineering", "strict-qa"] },
    { graphId: "fast-1", name: "快速原型线", profileTags: ["prototype"] },
  ];
  assert.equal(filterGalleryGraphs(graphs, "工程").length, 1);
  assert.equal(filterGalleryGraphs(graphs, "FAST").length, 1);
  assert.equal(filterGalleryGraphs(graphs, "prototype")[0]?.graphId, "fast-1");
  assert.equal(filterGalleryGraphs(graphs, "  ").length, 2);
  assert.equal(filterGalleryGraphs(graphs, "不存在").length, 0);
});

test("W4-7 shouldShowOnboarding：仅 Live + 零 Provider + 未关闭时展示", () => {
  assert.equal(shouldShowOnboarding({ mode: "live", configuredProviders: 0, dismissed: false }), true);
  assert.equal(shouldShowOnboarding({ mode: "demo", configuredProviders: 0, dismissed: false }), false);
  assert.equal(shouldShowOnboarding({ mode: "live", configuredProviders: 1, dismissed: false }), false);
  assert.equal(shouldShowOnboarding({ mode: "live", configuredProviders: 0, dismissed: true }), false);
});

// ── W4-7 · 双栏产物 / 证据匹配纯逻辑 ─────────────────────────────────

test("W4-7 pickArtifactEntry / snapshotPairOf：优先 artifactRefs 命中并给出快照对", () => {
  const entries = [
    { entry: 1, output: { content: "old" }, workspaceSnapBefore: "a1", workspaceSnapAfter: "b1" },
    { entry: 2, output: { content: "new" }, workspaceSnapBefore: "a2", workspaceSnapAfter: "b2", artifactRefs: [{ path: "src/x.ts" }] },
    { entry: 3, output: { content: "other" }, artifactRefs: [{ path: "src/y.ts" }] },
  ];
  const selected = pickArtifactEntry(entries, "src/x.ts");
  assert.equal(selected?.entry, 2);
  assert.deepEqual(snapshotPairOf(selected), { snapRefA: "a2", snapRefB: "b2" });
  assert.equal(pickArtifactEntry(entries, "src/unknown.ts")?.entry, 3);
  assert.equal(pickArtifactEntry(entries, undefined), null);
  assert.equal(pickArtifactEntry([], "src/x.ts"), null);
  assert.equal(snapshotPairOf({ entry: 1 }), null);
});

test("W4-7 parsePatchLines：统一 Diff 行着色分类", () => {
  const lines = parsePatchLines("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n context");
  assert.deepEqual(lines.map((line) => line.kind), ["meta", "meta", "meta", "del", "add", "context"]);
  assert.deepEqual(parsePatchLines(undefined), []);
});

test("W4-7 collectEvidenceRefs / selectEvidenceTraces：badge 点击定位对应证据", () => {
  const refs = collectEvidenceRefs([{ evidenceRef: "t1" }, {}, { evidenceRef: "t1" }, { evidenceRef: "t2" }]);
  assert.deepEqual(refs, ["t1", "t2"]);
  const traces = [{ id: "t1" }, { id: "t2" }, { id: "t3" }];
  assert.deepEqual(selectEvidenceTraces(traces, refs).map((trace) => trace.id), ["t1", "t2"]);
  assert.deepEqual(selectEvidenceTraces(traces, refs, "t2").map((trace) => trace.id), ["t2"]);
  assert.deepEqual(selectEvidenceTraces(traces, []).map((trace) => trace.id), ["t1", "t2", "t3"]);
});

test("W4-7 formatBytes / byteLength：产物体积展示与 UTF-8 回退", () => {
  assert.equal(formatBytes(undefined), "—");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(formatBytes(3 * 1024 * 1024), "3.00 MB");
  assert.equal(byteLength("中文"), 6);
  assert.equal(byteLength(""), 0);
});

test("W4 Stage 4 回归：1000px 视口保留紧凑效率胶囊、空工作区不拦截图库且 Run 定位节点不跳离 Run 视图", async () => {
  const css = readWorkbenchStylesBundle();
  const appSrc = readWorkbenchShellSources();
  const pagesSrc = readWorkbenchPagesSources();

  assert.match(css, /@media \(min-width: 641px\) and \(max-width: 1280px\)[\s\S]*?\.canvas-hud \.eff-capsule\s*\{\s*display:\s*inline-flex;/);
  assert.doesNotMatch(css, /@media \(max-width: 1280px\)\s*\{[^}]*\.canvas-hud \.eff-capsule\s*\{\s*display:\s*none;/);
  assert.match(appSrc, /(?:interactionState|props|opts)\.section === "studio" && (?:\!\[[^\]]*"gallery"[^\]]*\]\.includes\((?:interactionState|props|opts)\.subpage\)|(?:interactionState|props|opts)\.subpage !== "gallery")/);
  assert.match(appSrc, /interaction\.getSnapshot\(\)\.section === "run"[\s\S]*?interaction\.setSubpage\("live"\)/);
  assert.match(pagesSrc, /export function EmptyWorkspace[\s\S]*?<OnboardingChecklist/);
});
