/**
 * WorkspaceTriggerManager 辅助模块（AG-06 拆分）。
 *
 * 收敛 Webhook sync_json / sse_stream 实时订阅与等待、触发器快照摘要与定时载荷渲染，
 * 保持 `apps/daemon/src/triggers/manager.ts` 在 1,150 行上限以内并 100% 保留原有契约。
 */
import type { TriggerFireReason, WorkspaceTriggerItem } from "@calcite/contract";
import type { DaemonEventHub } from "../event-hub.ts";
import type { DaemonRunController } from "../run-controller.ts";
import { renderTemplate } from "./validation.ts";

export interface WebhookSseWriter {
  writeHeader: () => void;
  writeEvent: (event: string, data: unknown, id?: string | number) => void;
  writePing: () => void;
  end: () => void;
}

export interface WebhookIngressRequest {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, string>;
  rawBody: Buffer;
  signal?: AbortSignal;
  sse?: WebhookSseWriter;
}

export interface WebhookIngressResponse {
  statusCode: number;
  body: Record<string, unknown>;
  streamed?: boolean;
}

export interface WebhookRunStreamDeps {
  hub: DaemonEventHub;
  controller: DaemonRunController;
}

export function buildTriggerSnapshotDigest(items: readonly WorkspaceTriggerItem[]): string {
  return JSON.stringify(
    items.map((it) => ({
      id: it.id,
      name: it.name,
      kind: it.kind,
      enabled: it.enabled,
      unitType: it.unitType,
      unitId: it.unitId,
      unitName: it.unitName,
      schedule: it.schedule,
      fileWatch: it.fileWatch,
      webhook: it.webhook,
      target: it.target,
      onFailure: it.onFailure,
      concurrencyPolicy: it.concurrencyPolicy,
      status: it.runtime.status,
    })),
  );
}

export function buildScheduleTriggerPayload(
  item: WorkspaceTriggerItem,
  firedAt: number,
  reason: TriggerFireReason,
): string {
  const vars = {
    "trigger.id": item.id,
    "trigger.name": item.name,
    "trigger.kind": item.kind,
    "trigger.reason": reason,
    "trigger.firedAt": new Date(firedAt).toISOString(),
    "trigger.summary": `${item.name} (${reason})`,
    "trigger.payload": "",
    "trigger.files": "",
  };
  if (item.payloadTemplate?.trim()) {
    return renderTemplate(item.payloadTemplate, vars);
  }
  return `[${reason === "manual" ? "手动试跑" : "定时触发"} · ${item.name}] 触发时刻：${vars["trigger.firedAt"]}`;
}

export async function waitForWebhookRunSync(
  deps: WebhookRunStreamDeps,
  opts: {
    triggerId: string;
    fireId: string;
    runId: string;
    timeoutMs: number;
    targetNodeUid?: string;
    targetBbKey?: string;
    entryNodeUid?: string;
    signal?: AbortSignal;
  },
): Promise<WebhookIngressResponse> {
  const { hub, controller } = deps;
  return await new Promise<WebhookIngressResponse>((resolveResp) => {
    let settled = false;
    const deltaByNode = new Map<string, string>();
    const nodeOutputs: Record<string, string> = {};
    let lastCompletedUid: string | undefined;
    let capturedBbValue: unknown;
    let unsub: (() => void) | undefined;

    const finish = (resp: WebhookIngressResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      try {
        unsub?.();
      } catch {
        /* ignore */
      }
      resolveResp(resp);
    };

    const onAbort = (): void => {
      finish({
        statusCode: 499,
        body: { ok: false, error: "client_disconnected", triggerId: opts.triggerId, fireId: opts.fireId, runId: opts.runId },
      });
    };

    const timer = setTimeout(() => {
      finish({
        statusCode: 504,
        body: {
          ok: false,
          error: "sync_timeout",
          triggerId: opts.triggerId,
          fireId: opts.fireId,
          runId: opts.runId,
          timeoutMs: opts.timeoutMs,
          ...(Object.keys(nodeOutputs).length > 0 ? { nodeOutputs } : {}),
        },
      });
    }, opts.timeoutMs);
    timer.unref?.();
    if (opts.signal?.aborted) {
      onAbort();
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      unsub = hub.subscribeRun(
        opts.runId,
        0,
        (afterSeq) => controller.eventsAfter(opts.runId, afterSeq),
        (ev) => {
          if (settled) return;
          const rawData = (ev.data ?? {}) as Record<string, unknown>;
          if (ev.type === "node_stream_delta") {
            const uid = ev.nodeId ?? (typeof rawData.nodeUid === "string" ? rawData.nodeUid : "");
            const delta = typeof rawData.delta === "string" ? rawData.delta : "";
            const channel = typeof rawData.channel === "string" ? rawData.channel : "text";
            if (uid && delta && channel !== "thinking") {
              deltaByNode.set(uid, (deltaByNode.get(uid) ?? "") + delta);
            }
            return;
          }
          if (ev.type === "blackboard_written") {
            const key = typeof rawData.key === "string" ? rawData.key : "";
            if (opts.targetBbKey && key === opts.targetBbKey) {
              capturedBbValue = rawData.value;
            }
            return;
          }
          if (ev.type === "node_completed") {
            const uid = ev.nodeId ?? "";
            if (!uid) return;
            const full = controller.readLatestNodeOutput(opts.runId, uid) ?? deltaByNode.get(uid) ?? "";
            nodeOutputs[uid] = full;
            if (uid !== opts.entryNodeUid) lastCompletedUid = uid;
            if (opts.targetNodeUid && uid === opts.targetNodeUid) {
              const bbVal =
                capturedBbValue !== undefined
                  ? capturedBbValue
                  : opts.targetBbKey
                    ? controller.readRunBlackboardValue(opts.runId, opts.targetBbKey)
                    : undefined;
              finish({
                statusCode: 200,
                body: {
                  ok: true,
                  triggerId: opts.triggerId,
                  fireId: opts.fireId,
                  runId: opts.runId,
                  finalStatus: "completed",
                  responseNodeUid: uid,
                  output: full,
                  ...(bbVal !== undefined ? { blackboardValue: bbVal } : {}),
                  nodeOutputs,
                },
              });
            }
            return;
          }
          if (ev.type === "run_ended") {
            const finalStatus = typeof rawData.status === "string" ? rawData.status : "completed";
            const chosenUid = opts.targetNodeUid ?? lastCompletedUid;
            const output = chosenUid
              ? nodeOutputs[chosenUid] ?? controller.readLatestNodeOutput(opts.runId, chosenUid) ?? deltaByNode.get(chosenUid) ?? ""
              : "";
            const bbVal =
              capturedBbValue !== undefined
                ? capturedBbValue
                : opts.targetBbKey
                  ? controller.readRunBlackboardValue(opts.runId, opts.targetBbKey)
                  : undefined;
            finish({
              statusCode: finalStatus === "completed" ? 200 : 502,
              body: {
                ok: finalStatus === "completed",
                triggerId: opts.triggerId,
                fireId: opts.fireId,
                runId: opts.runId,
                finalStatus,
                ...(rawData.finalReason ? { finalReason: rawData.finalReason } : {}),
                ...(chosenUid ? { responseNodeUid: chosenUid } : {}),
                output,
                ...(bbVal !== undefined ? { blackboardValue: bbVal } : {}),
                nodeOutputs,
              },
            });
          }
        },
      );
      if (settled) {
        try {
          unsub?.();
        } catch {
          /* ignore */
        }
        unsub = undefined;
      }
    } catch (err) {
      finish({
        statusCode: 500,
        body: {
          ok: false,
          error: "sync_subscribe_failed",
          message: err instanceof Error ? err.message : String(err),
          triggerId: opts.triggerId,
          fireId: opts.fireId,
          runId: opts.runId,
        },
      });
    }
  });
}

export async function streamWebhookRunSse(
  deps: WebhookRunStreamDeps,
  opts: {
    triggerId: string;
    fireId: string;
    runId: string;
    timeoutMs: number;
    targetNodeUid?: string;
    targetBbKey?: string;
    sse: WebhookSseWriter;
    signal?: AbortSignal;
  },
): Promise<WebhookIngressResponse> {
  const { hub, controller } = deps;
  if (opts.signal?.aborted) {
    opts.sse.end();
    return { statusCode: 200, streamed: true, body: {} };
  }
  opts.sse.writeHeader();
  opts.sse.writeEvent("trigger_accepted", {
    ok: true,
    triggerId: opts.triggerId,
    fireId: opts.fireId,
    runId: opts.runId,
  });

  return await new Promise<WebhookIngressResponse>((resolveResp) => {
    let settled = false;
    let unsub: (() => void) | undefined;
    const heartbeat = setInterval(() => {
      if (!settled) opts.sse.writePing();
    }, 20_000);
    heartbeat.unref?.();

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(heartbeat);
      opts.signal?.removeEventListener("abort", finish);
      try {
        unsub?.();
      } catch {
        /* ignore */
      }
      opts.sse.end();
      resolveResp({ statusCode: 200, streamed: true, body: {} });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      opts.sse.writeEvent("timeout", {
        ok: false,
        error: "sync_timeout",
        triggerId: opts.triggerId,
        fireId: opts.fireId,
        runId: opts.runId,
        timeoutMs: opts.timeoutMs,
      });
      finish();
    }, opts.timeoutMs);
    timer.unref?.();
    if (opts.signal?.aborted) {
      finish();
      return;
    }
    opts.signal?.addEventListener("abort", finish, { once: true });

    try {
      unsub = hub.subscribeRun(
        opts.runId,
        0,
        (afterSeq) => controller.eventsAfter(opts.runId, afterSeq),
        (ev) => {
          if (settled) return;
          const rawData = (ev.data ?? {}) as Record<string, unknown>;
          if (ev.type === "node_stream_delta") {
            opts.sse.writeEvent("node_delta", {
              ...rawData,
              ...(ev.nodeId ? { nodeUid: ev.nodeId } : {}),
              timestamp: ev.timestamp,
            });
            return;
          }
          if (
            ev.type === "node_started" ||
            ev.type === "node_sustained" ||
            ev.type === "blackboard_written"
          ) {
            opts.sse.writeEvent(
              ev.type,
              {
                ...rawData,
                ...(ev.nodeId ? { nodeUid: ev.nodeId } : {}),
                timestamp: ev.timestamp,
              },
              ev.seq,
            );
            return;
          }
          if (ev.type === "node_completed") {
            const uid = ev.nodeId ?? "";
            const output = uid ? controller.readLatestNodeOutput(opts.runId, uid) : undefined;
            opts.sse.writeEvent(
              "node_completed",
              {
                ...rawData,
                ...(uid ? { nodeUid: uid } : {}),
                ...(output !== undefined ? { output } : {}),
                timestamp: ev.timestamp,
              },
              ev.seq,
            );
            if (opts.targetNodeUid && uid === opts.targetNodeUid) {
              const bbVal = opts.targetBbKey
                ? controller.readRunBlackboardValue(opts.runId, opts.targetBbKey)
                : undefined;
              opts.sse.writeEvent("done", {
                ok: true,
                triggerId: opts.triggerId,
                fireId: opts.fireId,
                runId: opts.runId,
                responseNodeUid: uid,
                ...(output !== undefined ? { output } : {}),
                ...(bbVal !== undefined ? { blackboardValue: bbVal } : {}),
              });
              finish();
            }
            return;
          }
          if (ev.type === "run_ended") {
            const bbVal = opts.targetBbKey
              ? controller.readRunBlackboardValue(opts.runId, opts.targetBbKey)
              : undefined;
            opts.sse.writeEvent(
              "run_ended",
              {
                ...rawData,
                ...(bbVal !== undefined ? { blackboardValue: bbVal } : {}),
                timestamp: ev.timestamp,
              },
              ev.seq,
            );
            finish();
          }
        },
      );
      if (settled) {
        try {
          unsub?.();
        } catch {
          /* ignore */
        }
        unsub = undefined;
      }
    } catch (err) {
      opts.sse.writeEvent("error", {
        ok: false,
        error: "sse_subscribe_failed",
        message: err instanceof Error ? err.message : String(err),
      });
      finish();
    }
  });
}
