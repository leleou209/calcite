/**
 * Electron 桌面端直连 IPC 传输层（ElectronIpcTransport）契约与回归测试。
 *
 * 覆盖：
 * 1. RPC 正常调用与 409 / 422 / -32601 / IPC 异常精确映射为 DaemonError；
 * 2. subscribeRun 同步回放零丢帧 + ephemeral 分流 + seq 去重；
 * 3. subscribeGraph 保留 seq=0 事件（governance_changed）与正序号去重；
 * 4. subscribeAssistant / subscribeTerminal("*") 多路复用与 9 格并发投递；
 * 5. close() 竞态防泄漏（subOpen 未返回即 close 仍通知主进程 subClose）与空闲监听器卸载；
 * 6. preload / main / App.tsx 静态安全边界与接线门禁。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readWorkbenchShellSources } from "./support/read-sources.ts";
import { ElectronIpcTransport, type ElectronIpcBridgeSlice } from "../api/electron-ipc-transport.ts";
import { DaemonError } from "../api/daemon-client.ts";
import { hasDirectDesktopIpc, type CalciteDesktopBridge } from "../lib/desktop-bridge.ts";
import type {
  AssistantStreamEvent,
  ConnectionStatus,
  TerminalStreamEvent,
  TransportEvent,
} from "../api/transport.ts";
import type { ConnectionHealth } from "../types.ts";

const repoRoot = resolve(import.meta.dirname, "../../../../..");

interface MockIpcHarness {
  bridge: ElectronIpcBridgeSlice;
  emitSubEvent: (subId: string, payload: unknown) => void;
  opened: Array<{ subId: string; kind: string; id: string; afterSeq?: number }>;
  closed: string[];
  listenerCount: () => number;
}

function createMockIpcHarness(opts: {
  onRpc?: (method: string, params?: unknown) => Promise<Awaited<ReturnType<ElectronIpcBridgeSlice["rpc"]>>>;
  onSubOpen?: (req: { subId: string; kind: string; id: string; afterSeq?: number }, emit: (payload: unknown) => void) => Promise<{ ok: boolean; error?: string }>;
} = {}): MockIpcHarness {
  const listeners = new Set<(msg: { subId: string; payload: unknown }) => void>();
  const opened: Array<{ subId: string; kind: string; id: string; afterSeq?: number }> = [];
  const closed: string[] = [];

  const emitSubEvent = (subId: string, payload: unknown): void => {
    for (const cb of [...listeners]) {
      cb({ subId, payload });
    }
  };

  const bridge: ElectronIpcBridgeSlice = {
    rpc: async (method, params) => {
      if (opts.onRpc) return opts.onRpc(method, params);
      return { ok: true, result: { method, params } };
    },
    subOpen: async (req) => {
      opened.push(req);
      if (opts.onSubOpen) {
        return opts.onSubOpen(req, (payload) => emitSubEvent(req.subId, payload));
      }
      return { ok: true };
    },
    subClose: async (subId) => {
      closed.push(subId);
      return { ok: true };
    },
    onSubEvent: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };

  return {
    bridge,
    emitSubEvent,
    opened,
    closed,
    listenerCount: () => listeners.size,
  };
}

test("ElectronIpcTransport.rpc：直连成功返回 result，零 HTTP 依赖", async () => {
  const seen: Array<{ method: string; params: unknown }> = [];
  const harness = createMockIpcHarness({
    onRpc: async (method, params) => {
      seen.push({ method, params });
      return { ok: true, result: { version: "0.9.0", methods: ["system.info", "graph.load"] } };
    },
  });
  const transport = new ElectronIpcTransport({ bridge: harness.bridge });
  const res = await transport.rpc<{ version: string; methods: string[] }>("system.info", { verbose: true });
  assert.equal(transport.mode, "live");
  assert.equal(res.version, "0.9.0");
  assert.deepEqual(seen, [{ method: "system.info", params: { verbose: true } }]);
});

test("ElectronIpcTransport.rpc：409 / 422 / -32601 / IPC 拒绝均精确还原为 DaemonError", async () => {
  const harness = createMockIpcHarness({
    onRpc: async (method) => {
      if (method === "graph.apply") {
        return {
          ok: false,
          error: {
            code: -32009,
            message: "版本冲突",
            httpStatus: 409,
            data: { domainCode: "GRAPH_VERSION_CONFLICT", serverVersion: 5 },
          },
        };
      }
      if (method === "run.start") {
        return {
          ok: false,
          error: {
            code: -32022,
            message: "请先配置模型 Provider",
            httpStatus: 422,
            data: { domainCode: "MODEL_NOT_CONFIGURED" },
          },
        };
      }
      if (method === "legacy.missing") {
        return {
          ok: false,
          error: {
            code: -32601,
            message: "Method not found",
            httpStatus: 404,
            data: { domainCode: "METHOD_NOT_FOUND" },
          },
        };
      }
      throw new Error("IPC channel disconnected");
    },
  });
  const transport = new ElectronIpcTransport({ bridge: harness.bridge });

  await assert.rejects(
    () => transport.rpc("graph.apply", {}),
    (err: unknown) =>
      err instanceof DaemonError &&
      err.isConflict &&
      err.httpStatus === 409 &&
      err.domainCode === "GRAPH_VERSION_CONFLICT" &&
      err.data?.serverVersion === 5,
  );

  await assert.rejects(
    () => transport.rpc("run.start", {}),
    (err: unknown) =>
      err instanceof DaemonError &&
      err.isValidation &&
      err.httpStatus === 422 &&
      err.domainCode === "MODEL_NOT_CONFIGURED",
  );

  await assert.rejects(
    () => transport.rpc("legacy.missing", {}),
    (err: unknown) =>
      err instanceof DaemonError &&
      err.isNotFound &&
      err.code === -32601 &&
      err.domainCode === "METHOD_NOT_FOUND",
  );

  await assert.rejects(
    () => transport.rpc("broken.call", {}),
    (err: unknown) => err instanceof DaemonError && err.httpStatus === 0 && /IPC channel disconnected/.test(err.message),
  );
});

test("ElectronIpcTransport.subscribeRun：同步回放零丢帧 + ephemeral 分流 + seq 去重 + 退订卸载", async () => {
  const harness = createMockIpcHarness({
    onSubOpen: async (_req, emit) => {
      // 模拟主进程 subscribeRun 同步磁盘回放在 subOpen 返回前推送事件
      emit({ seq: 1, type: "run_started", timestamp: 100 });
      emit({ seq: 2, type: "node_started", nodeId: "n1", timestamp: 101 });
      return { ok: true };
    },
  });
  const transport = new ElectronIpcTransport({ bridge: harness.bridge });
  const persisted: TransportEvent[] = [];
  const ephemeral: TransportEvent[] = [];
  const statuses: ConnectionStatus[] = [];
  const healths: ConnectionHealth[] = [];

  const sub = transport.subscribeRun(
    "run-1",
    (ev) => persisted.push(ev),
    {
      afterSeq: 0,
      onEphemeralEvent: (ev) => ephemeral.push(ev),
      onStatus: (s) => statuses.push(s),
      onConnectionHealth: (h) => healths.push(h),
    },
  );

  await new Promise((r) => setImmediate(r));

  assert.equal(harness.listenerCount(), 1, "存在活跃订阅时应挂载共享 onSubEvent 监听");
  assert.equal(harness.opened.length, 1);
  const subId = harness.opened[0]!.subId;
  assert.equal(harness.opened[0]!.kind, "run");
  assert.equal(harness.opened[0]!.id, "run-1");
  assert.deepEqual(persisted.map((e) => e.seq), [1, 2], "subOpen 返回前的同步回放帧不得丢失");
  assert.deepEqual(statuses, ["connecting", "open"]);
  assert.deepEqual(healths, ["connected"]);

  // 瞬时流事件走 onEphemeralEvent，绝不污染 persisted / lastSeq
  harness.emitSubEvent(subId, { seq: 0, type: "node_stream_delta", nodeId: "n1", ephemeral: true, data: { delta: "hi" } });
  // 重复旧 seq 被去重
  harness.emitSubEvent(subId, { seq: 2, type: "node_started", nodeId: "n1" });
  // 新 seq 正常投递
  harness.emitSubEvent(subId, { seq: 3, type: "run_completed" });

  assert.equal(ephemeral.length, 1);
  assert.equal(ephemeral[0]!.type, "node_stream_delta");
  assert.deepEqual(persisted.map((e) => e.seq), [1, 2, 3]);

  sub.close();
  assert.deepEqual(harness.closed, [subId]);
  assert.equal(harness.listenerCount(), 0, "全部订阅关闭后应卸载共享 onSubEvent 监听，零泄漏");
  assert.equal(statuses[statuses.length - 1], "closed");

  // 关闭后残留事件必须被忽略
  harness.emitSubEvent(subId, { seq: 4, type: "late_event" });
  assert.equal(persisted.length, 3);
});

test("ElectronIpcTransport.subscribeGraph：透传 seq=0 的 governance_changed 事件且保留正序号去重", async () => {
  const harness = createMockIpcHarness();
  const transport = new ElectronIpcTransport({ bridge: harness.bridge });
  const received: TransportEvent[] = [];

  const sub = transport.subscribeGraph("g1", (ev) => received.push(ev));
  await Promise.resolve();
  const subId = harness.opened[0]!.subId;

  harness.emitSubEvent(subId, { seq: 0, type: "governance_changed", data: { rootGraphId: "g1", seq: 1 } });
  harness.emitSubEvent(subId, { seq: 0, type: "governance_changed", data: { rootGraphId: "g1", seq: 2 } });
  harness.emitSubEvent(subId, { seq: 5, type: "graph_version_bumped", data: { version: 2 } });
  harness.emitSubEvent(subId, { seq: 5, type: "graph_version_bumped", data: { version: 2 } });

  assert.equal(received.length, 3, "seq=0 治理事件不可被过滤，正序号重复帧仍应去重");
  assert.equal(received[0]!.type, "governance_changed");
  assert.equal(received[1]!.type, "governance_changed");
  assert.equal(received[2]!.seq, 5);
  sub.close();
});

test("ElectronIpcTransport.subscribeAssistant & subscribeTerminal(*)：助手流与 9 格终端多路复用直连", async () => {
  const harness = createMockIpcHarness();
  const transport = new ElectronIpcTransport({ bridge: harness.bridge });
  const assistantEvents: AssistantStreamEvent[] = [];
  const terminalEvents: TerminalStreamEvent[] = [];

  const subA = transport.subscribeAssistant("th-1", (ev) => assistantEvents.push(ev));
  const subT = transport.subscribeTerminal("*", (ev) => terminalEvents.push(ev));
  await Promise.resolve();

  const subAId = harness.opened[0]!.subId;
  const subTId = harness.opened[1]!.subId;

  harness.emitSubEvent(subAId, {
    type: "assistant_text_delta",
    threadId: "th-1",
    turnId: "turn-1",
    delta: "你好",
  });
  for (let i = 1; i <= 9; i += 1) {
    harness.emitSubEvent(subTId, {
      type: "data",
      sessionId: `term-${i}`,
      seq: i,
      data: `PS cell-${i}> `,
    });
  }

  assert.equal(assistantEvents.length, 1);
  assert.equal(assistantEvents[0]!.delta, "你好");
  assert.equal(terminalEvents.length, 9);
  assert.equal(new Set(terminalEvents.map((e) => e.sessionId)).size, 9);

  transport.dispose();
  assert.equal(harness.closed.length, 2);
  assert.equal(harness.listenerCount(), 0);
  void subA;
  void subT;
});

test("ElectronIpcTransport：subOpen 尚未 resolve 即调用 close() 仍会向主进程补发 subClose", async () => {
  let resolveOpen!: (v: { ok: boolean }) => void;
  const harness = createMockIpcHarness({
    onSubOpen: () => new Promise((r) => { resolveOpen = r; }),
  });
  const transport = new ElectronIpcTransport({ bridge: harness.bridge });
  const sub = transport.subscribeTerminal("*", () => undefined);
  const subId = harness.opened[0]!.subId;

  sub.close();
  assert.deepEqual(harness.closed, [subId]);

  resolveOpen({ ok: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(harness.closed.filter((id) => id === subId).length, 2, "延迟返回的 subOpen 必须再次通知 subClose 防主进程残留");
});

test("hasDirectDesktopIpc：完整桥返回 true，旧 preload 缺席直连方法时返回 false", () => {
  const legacy = {
    isDesktop: true,
    platform: "win32",
    getDaemonConnection: async () => ({ baseUrl: "http://127.0.0.1:19421", token: "t" }),
    pickDirectory: async () => null,
    pickFiles: async () => [],
    getPathForFile: () => "",
    revealInFolder: async () => undefined,
    notify: () => undefined,
  } as unknown as CalciteDesktopBridge;
  assert.equal(hasDirectDesktopIpc(legacy), false);
  assert.equal(hasDirectDesktopIpc(null), false);

  const harness = createMockIpcHarness();
  const modern: CalciteDesktopBridge = {
    ...legacy,
    ...harness.bridge,
  };
  assert.equal(hasDirectDesktopIpc(modern), true);
});

test("安全边界与接线门禁：preload / main / App.tsx 正确接入直连 IPC 且不泄漏 ipcRenderer", () => {
  const preload = readFileSync(resolve(repoRoot, "apps/desktop/src/preload.ts"), "utf8");
  const main = readFileSync(resolve(repoRoot, "apps/desktop/src/main.ts"), "utf8");
  const app = readWorkbenchShellSources();

  for (const ch of ["calcite:rpc", "calcite:subOpen", "calcite:subClose", "calcite:subEvent"]) {
    assert.ok(preload.includes(ch), `preload.ts 缺少白名单通道 ${ch}`);
    assert.ok(main.includes(ch), `main.ts 缺少通道处理 ${ch}`);
  }
  assert.doesNotMatch(preload, /exposeInMainWorld\("(ipcRenderer|require|process)"/);
  assert.match(main, /activeDaemon\.router\.dispatch\(/);
  assert.match(main, /activeDaemon\.eventHub\.subscribeAllTerminals\(/);
  assert.match(main, /did-start-navigation/);
  assert.match(main, /cleanupIpcSubsForWebContents/);
  assert.match(main, /cleanupAllIpcSubs/);
  assert.match(app, /hasDirectDesktopIpc\(desktop\)/);
  assert.match(app, /new ElectronIpcTransport\(/);
});
