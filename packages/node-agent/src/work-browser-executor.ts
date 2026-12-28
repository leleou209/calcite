/**
 * @calcite/node-agent —— Wave 29 `WorkBrowserExecutor`（节点独占网页应用宿主 + 端口监听 + 静态托管）。
 *
 * 设计要点：
 * - 三种显示形态：`headless` / `dock_tab` / `standalone_window`（经可选 `WorkBrowserHostPort` 对接 Electron/Daemon，无头模式平滑运行）；
 * - 三种来源模式：
 *   1) `file_bundle`：通过 `LocalAppHostService` 在 `127.0.0.1` 启动受 `PathSandbox` 保护的只读静态 HTTP 服务（严禁 `file://`）；
 *   2) `port_watch`：监听 `watchPort` 或上游工作终端传入的 `{ port, url }`，等待端口就绪后挂载；
 *   3) `url`：仅放行 `http://` / `https://`；
 * - 双生命形态：`live_host`（进入 `sustained` 常驻态，桥接前端事件/控制台报错回传信号）与 `oneshot_inspect`（加载快照后即 `complete` 并释放资源）。
 */
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, resolve } from "node:path";
import type {
  BrowserBridge,
  CompiledNodePlan,
  NodeExecutorV2,
  NodeMountGrant,
  NodeRequestV2,
  NodeResultV2,
  WorkBrowserDisplayMode,
  WorkBrowserNodeConfig,
} from "@calcite/contract";
import {
  startLocalAppHost,
  type LocalAppBridgeInvokeRequest,
  type LocalAppBridgeInvokeResult,
  type LocalAppBridgeStreamEvent,
  type LocalAppHostHandle,
} from "./local-app-host.ts";
import { PathSandbox, type SandboxMount } from "./path-sandbox.ts";

const DEFAULT_PORT_WAIT_TIMEOUT_MS = 30_000;

export interface WorkBrowserWindowMountRequest {
  nodeUid: string;
  displayMode: WorkBrowserDisplayMode;
  url: string;
  partition: string;
  title?: string;
  windowSize?: { width: number; height: number; title?: string };
  bridgeToken?: string;
}

export interface WorkBrowserHostPort {
  mount(req: WorkBrowserWindowMountRequest): Promise<{ ok: boolean; tabId?: string; error?: string }>;
  reload?(nodeUid: string): Promise<void>;
  unmount(nodeUid: string): Promise<void>;
}

export interface WorkBrowserAppBridgeRuntime {
  /** 订阅指定 runId 的实时事件（node_delta / node_started / node_completed / node_sustained / blackboard_written / run_ended）。 */
  subscribeRunStream(
    runId: string,
    listener: (ev: LocalAppBridgeStreamEvent) => void,
  ): () => void;
  /** 读取当前运行中指定节点最新完整输出（用于 sync invoke 精确回包）。 */
  readNodeOutput?(runId: string, nodeUid: string): string | undefined;
}

export interface WorkBrowserExecutorOptions {
  agentDir?: string;
  runId?: string;
  browserBridge?: BrowserBridge;
  hostPort?: WorkBrowserHostPort;
  appBridgeRuntime?: WorkBrowserAppBridgeRuntime;
  resolveMountGrants?: (grants: readonly (NodeMountGrant | string)[] | undefined) => SandboxMount[];
  portWaitTimeoutMs?: number;
}

function resolveLifecycle(cfg: WorkBrowserNodeConfig): "live_host" | "oneshot_inspect" {
  if (cfg.lifecycleMode === "live_host" || cfg.lifecycleMode === "oneshot_inspect") {
    return cfg.lifecycleMode;
  }
  return cfg.displayMode === "headless" ? "oneshot_inspect" : "live_host";
}

function resolvePartition(nodeUid: string, policy: WorkBrowserNodeConfig["cookiePolicy"]): string {
  const safe = nodeUid.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (policy === "persistent") return `persist:calcite-work-browser-${safe}`;
  if (policy === "incognito") return `calcite-work-browser-incognito-${safe}-${Date.now().toString(36)}`;
  return `calcite-work-browser-session-${safe}`;
}

function parseUpstreamUrlOrPort(raw: string): { url?: string; port?: number } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as { url?: unknown; port?: unknown };
    const url = typeof parsed.url === "string" && parsed.url.trim() ? parsed.url.trim() : undefined;
    const port =
      typeof parsed.port === "number" && Number.isInteger(parsed.port) && parsed.port >= 1 && parsed.port <= 65535
        ? parsed.port
        : undefined;
    if (url || port) return { ...(url ? { url } : {}), ...(port ? { port } : {}) };
  } catch {
    /* plain text fallback */
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const p = u.port ? Number(u.port) : undefined;
      return { url: u.href, ...(p ? { port: p } : {}) };
    } catch {
      return {};
    }
  }
  if (/^\d{1,5}$/.test(trimmed)) {
    const p = Number(trimmed);
    if (p >= 1 && p <= 65535) return { port: p };
  }
  return {};
}

function checkLocalPort(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((done) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      done(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

async function waitForLocalPort(
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (signal?.aborted) return false;
    if (await checkLocalPort(port)) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

export class WorkBrowserExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly plan: CompiledNodePlan;
  private readonly opts: WorkBrowserExecutorOptions;
  private localHost: LocalAppHostHandle | null = null;
  private mountedHost = false;
  private abortCleanup: (() => void) | null = null;
  private stopInFlight: Promise<void> | null = null;
  private serviceAbort: AbortController | null = null;
  private syncInvokeChain: Promise<void> = Promise.resolve();

  constructor(plan: CompiledNodePlan, opts: WorkBrowserExecutorOptions = {}) {
    this.plan = plan;
    this.nodeUid = plan.uid;
    this.opts = opts;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    const cfg = this.plan.config.workBrowser;
    if (!cfg) {
      return { content: "", error: `工作浏览器节点 ${this.nodeUid} 缺少 workBrowser 配置。` };
    }

    await this.stopService();

    const lifecycle = resolveLifecycle(cfg);
    const onAbort = (): void => {
      void this.stopService();
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });
    this.abortCleanup = () => req.signal?.removeEventListener("abort", onAbort);

    let targetUrl: string;
    let bridgeToken: string | undefined;

    try {
      const resolved = await this.resolveTargetUrl(cfg, req);
      targetUrl = resolved.url;
      bridgeToken = resolved.bridgeToken;
    } catch (err) {
      await this.stopService();
      const msg = (err as Error).message;
      return {
        content: "",
        error: msg,
        portOutputs: { console_errors: { content: msg } },
        signalMeta: { state: "error" },
      };
    }

    const partition = resolvePartition(this.nodeUid, cfg.cookiePolicy);
    let snapshotText = "";

    // 挂载宿主界面（Electron 独立窗 / BrowserDock 专属标签）
    if (this.opts.hostPort) {
      const mountRes = await this.opts.hostPort.mount({
        nodeUid: this.nodeUid,
        displayMode: cfg.displayMode,
        url: targetUrl,
        partition,
        title: this.plan.config.label || this.nodeUid,
        ...(cfg.windowSize ? { windowSize: cfg.windowSize } : {}),
        ...(bridgeToken ? { bridgeToken } : {}),
      });
      if (!mountRes.ok) {
        await this.stopService();
        const errMsg = mountRes.error || `工作浏览器节点 ${this.nodeUid} 挂载页面失败。`;
        return {
          content: "",
          error: errMsg,
          portOutputs: { console_errors: { content: errMsg } },
        };
      }
      this.mountedHost = true;
    } else if (this.opts.browserBridge && cfg.displayMode === "headless") {
      const nav = await this.opts.browserBridge.navigate(targetUrl, { timeoutMs: 15_000 });
      if (!nav.ok) {
        await this.stopService();
        const errMsg = nav.error || `工作浏览器访问失败：${targetUrl}`;
        return {
          content: "",
          error: errMsg,
          portOutputs: { console_errors: { content: errMsg } },
        };
      }
      if (lifecycle === "oneshot_inspect") {
        const snap = await this.opts.browserBridge.snapshot({ maxChars: 12_000, maxElements: 60 });
        snapshotText = snap.markdown || snap.title || "";
      }
    } else if (lifecycle === "oneshot_inspect") {
      // 无头纯 Node 兜底：带超时上限发一次 GET 核验页面可访问并抽取摘要
      const timeoutSig = AbortSignal.timeout(15_000);
      const fetchSig = req.signal ? AbortSignal.any([req.signal, timeoutSig]) : timeoutSig;
      try {
        const res = await fetch(targetUrl, { signal: fetchSig });
        const body = await res.text();
        snapshotText = body.slice(0, 8_000);
        if (!res.ok) {
          await this.stopService();
          const errMsg = `工作浏览器加载 ${targetUrl} 返回 HTTP ${res.status}`;
          return {
            content: snapshotText,
            error: errMsg,
            portOutputs: { console_errors: { content: errMsg } },
          };
        }
      } catch (err) {
        await this.stopService();
        const errMsg = `工作浏览器请求 ${targetUrl} 失败：${(err as Error).message}`;
        return {
          content: "",
          error: errMsg,
          portOutputs: { console_errors: { content: errMsg } },
        };
      }
    }

    const title = this.plan.config.label || this.nodeUid;
    const readyMeta: Record<string, unknown> = {
      kind: "work_browser",
      state: lifecycle === "live_host" ? "sustained" : "ready",
      url: targetUrl,
      title,
      tabId: `work-browser:${this.nodeUid}`,
      displayMode: cfg.displayMode,
      sourceMode: cfg.sourceMode,
      lifecycleMode: lifecycle,
      partition,
      ...(bridgeToken ? { bridgeEnabled: true, bridgeToken } : {}),
    };
    const readyJson = JSON.stringify(readyMeta);

    if (lifecycle === "oneshot_inspect") {
      await this.stopService();
      return {
        content: snapshotText || targetUrl,
        portOutputs: {
          ready: { content: readyJson },
          snapshot: { content: snapshotText || targetUrl },
        },
        signalMeta: readyMeta,
      };
    }

    return {
      content: targetUrl,
      sustained: true,
      portOutputs: {
        ready: { content: readyJson },
        snapshot: { content: snapshotText || targetUrl },
      },
      signalMeta: readyMeta,
    };
  }

  private async resolveTargetUrl(
    cfg: WorkBrowserNodeConfig,
    req: NodeRequestV2,
  ): Promise<{ url: string; bridgeToken?: string }> {
    if (cfg.sourceMode === "file_bundle") {
      const upstreamFile =
        req.portInputs?.files?.[0]?.content?.trim() ||
        req.attachments?.[0]?.uri?.trim() ||
        cfg.entryPath?.trim() ||
        req.portInputs?.in?.[0]?.content?.trim() ||
        req.input?.trim() ||
        "";
      if (!upstreamFile) {
        throw new Error(`工作浏览器节点 ${this.nodeUid}（file_bundle）缺少入口网页文件路径。`);
      }

      const mounts = this.opts.resolveMountGrants?.(req.mountGrants) ?? [];
      const sandbox = new PathSandbox({
        cwd: req.cwd,
        allowWrite: false,
        mounts,
        ...(this.opts.agentDir ? { agentDir: this.opts.agentDir } : {}),
      });
      const safeAbs = sandbox.assertPath(resolve(req.cwd, upstreamFile), "read");
      if (!existsSync(safeAbs)) {
        throw new Error(`工作浏览器入口文件不存在：${upstreamFile}`);
      }
      const stat = statSync(safeAbs);
      const rootDir = stat.isDirectory() ? safeAbs : dirname(safeAbs);
      const entryFile = stat.isDirectory() ? "index.html" : basename(safeAbs);

      const appBridgeRuntime = this.opts.appBridgeRuntime;
      const runId = this.opts.runId ?? "";
      const emitBrowserEvent = (action: string, data: unknown, signalId?: string): void => {
        const payload = JSON.stringify({ action, data });
        req.hooks?.emitSignal?.({
          ...(signalId ? { signalId } : {}),
          nodeUid: this.nodeUid,
          kind: "browser_event",
          route: action,
          content: payload,
          portOutputs: { events: { content: payload } },
          meta: { action, data },
        });
      };

      const serviceAbort = new AbortController();
      this.serviceAbort = serviceAbort;
      const runSingleSyncInvoke = (
        invokeReq: LocalAppBridgeInvokeRequest,
        action: string,
        callerSignal: AbortSignal | undefined,
        onWaveSettled: () => void,
      ): Promise<LocalAppBridgeInvokeResult> => {
        if (serviceAbort.signal.aborted) {
          onWaveSettled();
          return Promise.resolve({
            ok: false,
            mode: "sync",
            runId,
            status: "cancelled",
            error: "service_stopped",
          });
        }
        if (callerSignal?.aborted) {
          onWaveSettled();
          return Promise.resolve({
            ok: false,
            mode: "sync",
            runId,
            status: "aborted",
            error: "client_disconnected",
          });
        }

        const timeoutMs = Math.max(
          500,
          Math.min(300_000, Math.round(invokeReq.timeoutMs ?? 60_000)),
        );
        const targetNode = invokeReq.responseNodeUid?.trim() || undefined;
        const targetBbKey = invokeReq.responseBlackboardKey?.trim() || undefined;

        return new Promise<LocalAppBridgeInvokeResult>((resolveInvoke) => {
          let callerSettled = false;
          let waveSettled = false;
          let waveStarted = false;
          let firstWaveError: string | undefined;
          const invokeSignalId = `sync_${randomUUID()}`;
          const deltaByNode = new Map<string, string>();
          const nodeOutputs: Record<string, string> = {};
          let lastCompletedUid: string | undefined;
          let capturedBbValue: unknown;
          let unsub: (() => void) | undefined;

          const finishCaller = (result: LocalAppBridgeInvokeResult): void => {
            if (callerSettled) return;
            callerSettled = true;
            clearTimeout(timer);
            callerSignal?.removeEventListener("abort", onCallerAbort);
            resolveInvoke(result);
          };

          const finishWave = (): void => {
            if (waveSettled) return;
            waveSettled = true;
            clearTimeout(timer);
            serviceAbort.signal.removeEventListener("abort", onServiceAbort);
            callerSignal?.removeEventListener("abort", onCallerAbort);
            try {
              unsub?.();
            } catch {
              /* ignore */
            }
            onWaveSettled();
          };

          const finishBoth = (result: LocalAppBridgeInvokeResult): void => {
            finishCaller(result);
            finishWave();
          };

          const onServiceAbort = (): void => {
            finishBoth({
              ok: false,
              mode: "sync",
              runId,
              status: "cancelled",
              error: "service_stopped",
              ...(Object.keys(nodeOutputs).length > 0 ? { nodeOutputs } : {}),
            });
          };
          const onCallerAbort = (): void => {
            // 立即释放 HTTP 调用方，但保持 FIFO 队列锁直至本次已发射的图谱波次完成，
            // 防止下一排队请求误收本请求迟到的 node_completed / blackboard_written 事件。
            finishCaller({
              ok: false,
              mode: "sync",
              runId,
              status: "aborted",
              error: "client_disconnected",
              ...(Object.keys(nodeOutputs).length > 0 ? { nodeOutputs } : {}),
            });
          };

          serviceAbort.signal.addEventListener("abort", onServiceAbort, { once: true });
          callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

          const timer = setTimeout(() => {
            // 超时立即返回 504 给当前调用方，但保留 FIFO 锁等待在途波次收束后再放行下一请求。
            finishCaller({
              ok: false,
              mode: "sync",
              runId,
              status: "timeout",
              error: "sync_timeout",
              ...(Object.keys(nodeOutputs).length > 0 ? { nodeOutputs } : {}),
            });
          }, timeoutMs);
          timer.unref?.();

          // 先挂订阅再发信号，杜绝极速节点在订阅前已完成造成丢事件
          unsub = appBridgeRuntime!.subscribeRunStream(runId, (ev) => {
            if (ev.event === "node_signal") {
              if (ev.data.signalId === invokeSignalId) {
                waveStarted = true;
              }
              return;
            }
            if (ev.event === "node_started") {
              waveStarted = true;
              return;
            }
            if (ev.event === "node_delta") {
              waveStarted = true;
              if (callerSettled) return;
              const uid = typeof ev.data.nodeUid === "string" ? ev.data.nodeUid : "";
              const delta = typeof ev.data.delta === "string" ? ev.data.delta : "";
              const channel = typeof ev.data.channel === "string" ? ev.data.channel : "text";
              if (uid && delta && channel !== "thinking") {
                deltaByNode.set(uid, (deltaByNode.get(uid) ?? "") + delta);
              }
              return;
            }
            if (ev.event === "blackboard_written") {
              waveStarted = true;
              const k = typeof ev.data.key === "string" ? ev.data.key : "";
              if (targetBbKey && k === targetBbKey) {
                capturedBbValue = ev.data.value;
                if (!targetNode) {
                  finishBoth({
                    ok: true,
                    mode: "sync",
                    runId,
                    status: "completed",
                    output:
                      typeof capturedBbValue === "string"
                        ? capturedBbValue
                        : JSON.stringify(capturedBbValue),
                    blackboardValue: capturedBbValue,
                    nodeOutputs,
                  });
                }
              }
              return;
            }
            if (ev.event === "node_completed") {
              waveStarted = true;
              const uid = typeof ev.data.nodeUid === "string" ? ev.data.nodeUid : "";
              if (!uid || uid === this.nodeUid) return;
              const full = callerSettled
                ? ""
                : appBridgeRuntime!.readNodeOutput?.(runId, uid) ?? deltaByNode.get(uid) ?? "";
              if (!callerSettled) {
                nodeOutputs[uid] = full;
                lastCompletedUid = uid;
              }
              if (targetNode && uid === targetNode) {
                const bbVal =
                  capturedBbValue !== undefined
                    ? capturedBbValue
                    : !callerSettled && targetBbKey && req.hooks?.blackboardRead
                      ? req.hooks.blackboardRead(targetBbKey)
                      : undefined;
                finishBoth({
                  ok: true,
                  mode: "sync",
                  runId,
                  status: "completed",
                  output: full,
                  ...(bbVal !== undefined ? { blackboardValue: bbVal } : {}),
                  nodeOutputs,
                });
              } else if (!targetNode && !targetBbKey && callerSettled) {
                finishWave();
              }
              return;
            }
            if (ev.event === "node_failed") {
              waveStarted = true;
              const uid = typeof ev.data.nodeUid === "string" ? ev.data.nodeUid : "";
              if (!uid || uid === this.nodeUid) return;
              const errStr =
                typeof ev.data.error === "string" && ev.data.error.trim()
                  ? ev.data.error.trim()
                  : typeof ev.data.message === "string" && ev.data.message.trim()
                    ? ev.data.message.trim()
                    : "node_failed";
              if (!firstWaveError) firstWaveError = errStr;
              if (!targetNode || uid === targetNode) {
                finishBoth({
                  ok: false,
                  mode: "sync",
                  runId,
                  status: "failed",
                  error: errStr,
                  ...(Object.keys(nodeOutputs).length > 0 ? { nodeOutputs } : {}),
                });
              }
              return;
            }
            if (ev.event === "node_skipped") {
              waveStarted = true;
              const uid = typeof ev.data.nodeUid === "string" ? ev.data.nodeUid : "";
              if (!uid || uid === this.nodeUid) return;
              if (targetNode && uid === targetNode) {
                finishBoth({
                  ok: false,
                  mode: "sync",
                  runId,
                  status: firstWaveError ? "failed" : "skipped",
                  error: firstWaveError ?? "target_node_skipped",
                  ...(Object.keys(nodeOutputs).length > 0 ? { nodeOutputs } : {}),
                });
              }
              return;
            }
            if (ev.event === "run_sustained_idle") {
              if (!waveStarted) return;
              if (firstWaveError) {
                finishBoth({
                  ok: false,
                  mode: "sync",
                  runId,
                  status: "failed",
                  error: firstWaveError,
                  ...(Object.keys(nodeOutputs).length > 0 ? { nodeOutputs } : {}),
                });
                return;
              }
              const chosenUid = targetNode ?? lastCompletedUid;
              const chosenOut =
                !callerSettled && chosenUid
                  ? nodeOutputs[chosenUid] ?? appBridgeRuntime!.readNodeOutput?.(runId, chosenUid) ?? deltaByNode.get(chosenUid) ?? ""
                  : "";
              const bbVal =
                capturedBbValue !== undefined
                  ? capturedBbValue
                  : !callerSettled && targetBbKey && req.hooks?.blackboardRead
                    ? req.hooks.blackboardRead(targetBbKey)
                    : undefined;
              if (targetNode && !Object.prototype.hasOwnProperty.call(nodeOutputs, targetNode)) {
                finishBoth({
                  ok: false,
                  mode: "sync",
                  runId,
                  status: "skipped",
                  error: "target_node_not_reached",
                  ...(Object.keys(nodeOutputs).length > 0 ? { nodeOutputs } : {}),
                });
                return;
              }
              finishBoth({
                ok: true,
                mode: "sync",
                runId,
                status: "completed",
                output: chosenOut,
                ...(bbVal !== undefined ? { blackboardValue: bbVal } : {}),
                nodeOutputs,
              });
              return;
            }
            if (ev.event === "run_ended") {
              const finalStatus = typeof ev.data.status === "string" ? ev.data.status : "completed";
              const chosenUid = targetNode ?? lastCompletedUid;
              const chosenOut =
                !callerSettled && chosenUid
                  ? nodeOutputs[chosenUid] ?? appBridgeRuntime!.readNodeOutput?.(runId, chosenUid) ?? deltaByNode.get(chosenUid) ?? ""
                  : "";
              const bbVal =
                capturedBbValue !== undefined
                  ? capturedBbValue
                  : !callerSettled && targetBbKey && req.hooks?.blackboardRead
                    ? req.hooks.blackboardRead(targetBbKey)
                    : undefined;
              finishBoth({
                ok: finalStatus === "completed" && !firstWaveError,
                mode: "sync",
                runId,
                status: firstWaveError ? "failed" : finalStatus,
                output: chosenOut,
                ...(bbVal !== undefined ? { blackboardValue: bbVal } : {}),
                nodeOutputs,
                ...(firstWaveError
                  ? { error: firstWaveError }
                  : finalStatus !== "completed"
                    ? { error: `run_${finalStatus}` }
                    : {}),
              });
            }
          });

          emitBrowserEvent(action, invokeReq.input ?? invokeReq, invokeSignalId);
        });
      };

      const handle = await startLocalAppHost({
        workspaceDir: req.cwd,
        rootDir,
        entryFile,
        mounts,
        ...(this.opts.agentDir ? { agentDir: this.opts.agentDir } : {}),
        enableAppBridge: cfg.enableAppBridge === true,
        bridgeBlackboardKeys: cfg.bridgeBlackboardKeys ?? [],
        onBridgeEvent: (ev) => emitBrowserEvent(ev.action, ev.data),
        ...(appBridgeRuntime && runId
          ? {
              subscribeStream: (listener) =>
                appBridgeRuntime.subscribeRunStream(runId, (ev) => {
                  if (ev.event === "node_signal" || ev.event === "run_sustained_idle" || ev.event === "node_skipped") {
                    return;
                  }
                  listener(ev);
                }),
              onBridgeInvoke: async (
                invokeReq: LocalAppBridgeInvokeRequest,
                invokeCtx?: { signal?: AbortSignal },
              ): Promise<LocalAppBridgeInvokeResult> => {
                const action =
                  typeof invokeReq.action === "string" && invokeReq.action.trim()
                    ? invokeReq.action.trim()
                    : "invoke";
                const mode: "sync" | "async" = invokeReq.mode === "async" ? "async" : "sync";
                if (mode === "async") {
                  emitBrowserEvent(action, invokeReq.input ?? invokeReq);
                  return { ok: true, mode: "async", runId, status: "accepted" };
                }

                const callerSignal = invokeCtx?.signal;
                if (serviceAbort.signal.aborted) {
                  return { ok: false, mode: "sync", runId, status: "cancelled", error: "service_stopped" };
                }
                if (callerSignal?.aborted) {
                  return { ok: false, mode: "sync", runId, status: "aborted", error: "client_disconnected" };
                }

                // FIFO 串行化并发 sync invoke，杜绝并发订阅同一 runId 造成跨请求串包与丢事件；
                // 排队等待期间客户端断连或停机立即提前退出，不向图谱发脏信号；
                // 若发射后中途断连/超时，HTTP 调用方立即返回，但 FIFO 锁保持至该在途波次真正完成。
                const prevTurn = this.syncInvokeChain;
                let releaseTurn!: () => void;
                this.syncInvokeChain = new Promise<void>((res) => {
                  releaseTurn = res;
                });

                const queueCleared = await new Promise<boolean>((resolveWait) => {
                  let done = false;
                  const settleWait = (ok: boolean): void => {
                    if (done) return;
                    done = true;
                    serviceAbort.signal.removeEventListener("abort", onAbortWait);
                    callerSignal?.removeEventListener("abort", onAbortWait);
                    resolveWait(ok);
                  };
                  const onAbortWait = (): void => settleWait(false);
                  serviceAbort.signal.addEventListener("abort", onAbortWait, { once: true });
                  callerSignal?.addEventListener("abort", onAbortWait, { once: true });
                  void prevTurn.then(() => settleWait(true));
                });

                if (!queueCleared) {
                  void prevTurn.finally(() => releaseTurn());
                  return {
                    ok: false,
                    mode: "sync",
                    runId,
                    status: serviceAbort.signal.aborted ? "cancelled" : "aborted",
                    error: serviceAbort.signal.aborted ? "service_stopped" : "client_disconnected",
                  };
                }

                try {
                  return await runSingleSyncInvoke(invokeReq, action, callerSignal, releaseTurn);
                } catch (err) {
                  releaseTurn();
                  throw err;
                }
              },
            }
          : {}),
        readBlackboard: (key) =>
          req.hooks?.blackboardRead ? req.hooks.blackboardRead(key) : req.blackboardSlice[key]?.value,
        writeBlackboard: async (key, value) => {
          if (!req.hooks?.blackboardWrite) {
            throw new Error("blackboard_write_unavailable");
          }
          return req.hooks.blackboardWrite(key, value);
        },
      });
      this.localHost = handle;
      return {
        url: handle.entryUrl,
        ...(handle.bridgeToken ? { bridgeToken: handle.bridgeToken } : {}),
      };
    }

    if (cfg.sourceMode === "port_watch") {
      const upstreamRaw =
        req.portInputs?.url?.[0]?.content ??
        req.portInputs?.port?.[0]?.content ??
        req.input ??
        "";
      const parsedUpstream = parseUpstreamUrlOrPort(upstreamRaw);
      const port = parsedUpstream.port ?? cfg.watchPort;
      if (!port || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`工作浏览器节点 ${this.nodeUid}（port_watch）缺少有效监听端口。`);
      }
      const waitMs = this.opts.portWaitTimeoutMs ?? DEFAULT_PORT_WAIT_TIMEOUT_MS;
      const ready = await waitForLocalPort(port, waitMs, req.signal);
      if (!ready) {
        throw new Error(`工作浏览器监听本机端口 ${port} 超时（>${waitMs}ms 未就绪）。`);
      }
      const watchPath = (cfg.watchPath ?? "/").startsWith("/")
        ? cfg.watchPath ?? "/"
        : `/${cfg.watchPath}`;
      const url = parsedUpstream.url ?? `http://127.0.0.1:${port}${watchPath}`;
      return { url };
    }

    // url 模式：严守 http:// / https:// 红线
    const rawUrl = (
      req.portInputs?.url?.[0]?.content ||
      cfg.url ||
      req.portInputs?.in?.[0]?.content ||
      req.input ||
      ""
    ).trim();
    if (!rawUrl) {
      throw new Error(`工作浏览器节点 ${this.nodeUid}（url 模式）缺少目标 URL。`);
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`工作浏览器目标地址格式无效：${rawUrl}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`工作浏览器仅允许 http:// 或 https:// 协议，已拒绝：${parsed.protocol}`);
    }
    return { url: parsed.href };
  }

  async stopService(): Promise<void> {
    if (this.stopInFlight) {
      await this.stopInFlight;
      return;
    }
    this.serviceAbort?.abort();
    this.serviceAbort = null;
    this.abortCleanup?.();
    this.abortCleanup = null;
    const shouldUnmount = this.mountedHost && Boolean(this.opts.hostPort);
    const hostToClose = this.localHost;
    this.mountedHost = false;
    this.localHost = null;
    if (!shouldUnmount && !hostToClose) return;

    const p = (async () => {
      if (shouldUnmount && this.opts.hostPort) {
        try {
          await this.opts.hostPort.unmount(this.nodeUid);
        } catch {
          /* ignore */
        }
      }
      if (hostToClose) {
        await hostToClose.close();
      }
    })().finally(() => {
      if (this.stopInFlight === p) this.stopInFlight = null;
    });
    this.stopInFlight = p;
    await p;
  }

  async reset(): Promise<void> {
    await this.stopService();
  }

  refresh(): void {
    if (this.mountedHost && this.opts.hostPort?.reload) {
      void this.opts.hostPort.reload(this.nodeUid);
    }
  }

  dispose(): void {
    void this.stopService();
  }
}
