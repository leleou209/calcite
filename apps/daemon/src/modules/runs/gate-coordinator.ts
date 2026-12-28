/**
 * @calcite/daemon · U05 runs —— 人工闸门协调（supervise.pending / answer_gate）与 OpenUI 裁决持久化。
 */
import { randomUUID } from "node:crypto";
import {
  ResourceNotFoundError,
  type GateDecision,
  type GateRequest,
  type RuntimeEvent,
} from "@calcite/contract";
import { RpcInvalidArgumentError } from "@calcite/rpc";
import {
  createGateRequest,
  resolveGateRequest,
  type GateRequest as StoredGateRequest,
} from "@calcite/supervision";
import { RunStore, type RunMetaRecord } from "@calcite/store";
import { updateRunIndex } from "./run-view-projector.ts";
import {
  RunNotResumableError,
  TERMINAL_RUN_STATUSES,
  type GateDecisionRecord,
  type RunControllerHost,
} from "./run-types.ts";

export function pendingGates(host: RunControllerHost): StoredGateRequest[] {
  return host.d.supervision.listGates({ status: "pending" });
}

export async function answerGate(host: RunControllerHost, input: Record<string, unknown>): Promise<unknown> {
  const gateIdRaw = input.gateId ?? input.requestId;
  if (typeof gateIdRaw !== "string" || gateIdRaw.length === 0) {
    throw new RpcInvalidArgumentError("缺少 gateId（或兼容别名 requestId）");
  }
  const gateId = gateIdRaw;
  const decision = makeDecision(host, input);
  let waiter = host.gateWaiters.get(gateId);
  if (!waiter) {
    const stored = host.d.supervision.getGate(gateId);
    if (!stored) throw new ResourceNotFoundError("gate", gateId);
    const runId = stored.runId;
    const nodeUid = stored.nodeUid;
    // W21-R4 P1-1：若运行已在内存中活跃且同 (runId, nodeUid) 存在等待器，直接唤醒该等待器避免死锁。
    if (runId && host.activeRuns.has(runId)) {
      for (const [wId, w] of host.gateWaiters.entries()) {
        if (w.request.runId === runId && w.request.nodeUid === nodeUid) {
          waiter = w;
          host.gateWaiters.delete(wId);
          break;
        }
      }
    }
    if (!waiter) {
      // W21-3：拒绝回答已终态运行的僵尸闸门，严禁复活 completed/failed/blocked/cancelled 运行。
      if (runId) {
        const found = host.findRun(runId);
        let runMeta: RunMetaRecord | undefined;
        try {
          runMeta = found?.metaStore.readMeta();
        } catch {
          /* 损坏 run.json 由后续 resumeRun 暴露 */
        }
        if (runMeta && TERMINAL_RUN_STATUSES.has(runMeta.status)) {
          throw new RunNotResumableError(runId, runMeta.status);
        }
      }
      const answered = resolveGateRequest(stored, decision);
      host.d.supervision.saveGate(answered);
      // W21-R4 P1-2：先写 gate_answered 到事件日志，再调用 resumeRun，保证严格时序 gate_answered → run_resumed → node_completed，
      // 且不在 resumeRun 启动后再篡改 entry.status。
      if (runId) {
        const found = host.findRun(runId);
        if (found) {
          const rs = new RunStore(found.dir, runId);
          host.emitRunEvent(rs, runId, {
            seq: 0,
            type: "gate_answered",
            ...(nodeUid !== undefined ? { nodeId: nodeUid } : {}),
            timestamp: host.now(),
            data: {
              gateId,
              action: decision.action,
              ...(decision.comment !== undefined ? { comment: decision.comment } : {}),
              ...(decision.chosenOption !== undefined ? { chosenOption: decision.chosenOption } : {}),
            },
          });
        }
        try {
          await host.resumeRun(runId);
        } catch {
          /* 续跑失败不掩盖应答结果 */
        }
      }
      return answered;
    }
  }
  const runId = waiter.request.runId;
  const nodeUid = waiter.request.nodeUid;
  if (runId) {
    const active = host.activeRuns.get(runId);
    if (active && TERMINAL_RUN_STATUSES.has(active.status)) {
      throw new RunNotResumableError(runId, active.status);
    }
  }
  const answered = resolveGateRequest(waiter.request, decision);
  host.d.supervision.saveGate(answered);
  host.d.supervision.markGateConsumed(answered.id, host.now());
  host.gateWaiters.delete(gateId);
  waiter.resolve(decision);
  emitGateAnswered(host, runId, nodeUid, gateId, decision);
  return answered;
}

/** 落盘闸门 + 置 waiting + 发射持久化 gate_waiting + 触发检查点（W21-3）。 */
function persistGate(host: RunControllerHost, runId: string, stored: StoredGateRequest, kind: "question" | "gate"): void {
  host.d.supervision.saveGate(stored);
  const entry = host.activeRuns.get(runId);
  if (entry) {
    entry.status = "waiting";
    entry.metaStore.updateStatus("waiting");
    updateRunIndex(host, runId, { status: "waiting", updatedAt: host.now() });
    host.notifyRunLifecycle({ runId, graphId: entry.graphId, status: "waiting" });
  }
  emitGateEvent(host, runId, {
    type: "gate_waiting",
    nodeId: stored.nodeUid,
    data: {
      gateId: stored.id,
      kind,
      prompt: stored.prompt,
      options: stored.options ?? [],
      allowEditPayload: stored.allowEditPayload,
      ...(stored.entry !== undefined ? { entry: stored.entry } : {}),
    },
  });
  if (entry) {
    try {
      entry.runtime.checkpointNow("waiting");
    } catch {
      /* 闸门检查点失败不阻断挂起 */
    }
  }
}

/** 计算按 target 裁剪后的实际待执行节点 UID 集合（用于启动前精准模型预检，绝不因无关节点阻断局部/单节点执行）。 */

export function cleanupPendingGatesForRun(host: RunControllerHost, runId: string): void {
  for (const [gateId, waiter] of [...host.gateWaiters.entries()]) {
    if (waiter.request.runId !== runId) continue;
    host.gateWaiters.delete(gateId);
    waiter.reject(new Error("aborted"));
  }
  try {
    host.d.supervision.expirePendingGatesByRun(runId, host.now());
  } catch {
    /* 闸门过期清理不掩盖终态 */
  }
}

/** 写 runStore（持久化）并同步 hub.publishRunEvent（SSE）。 */
function emitGateEvent(host: RunControllerHost, runId: string, ev: Omit<RuntimeEvent, "seq" | "timestamp">): void {
  const entry = host.activeRuns.get(runId);
  if (!entry) return;
  host.emitRunEvent(entry.runStore, runId, {
    ...ev,
    seq: 0,
    timestamp: host.now(),
  });
}

/** 发射 gate_answered；该运行无 pending 闸门时恢复 running。 */
function emitGateAnswered(host: RunControllerHost, 
  runId: string | undefined,
  nodeUid: string | undefined,
  gateId: string,
  decision: GateDecisionRecord,
): void {
  if (runId === undefined) return;
  emitGateEvent(host, runId, {
    type: "gate_answered",
    ...(nodeUid !== undefined ? { nodeId: nodeUid } : {}),
    data: {
      gateId,
      action: decision.action,
      ...(decision.comment !== undefined ? { comment: decision.comment } : {}),
      ...(decision.chosenOption !== undefined ? { chosenOption: decision.chosenOption } : {}),
    },
  });
  const entry = host.activeRuns.get(runId);
  if (!entry) return;
  const pending = host.d.supervision.listGates({ runId, status: "pending" });
  if (pending.length > 0) return;
  entry.status = "running";
  entry.metaStore.updateStatus("running");
  updateRunIndex(host, runId, { status: "running", updatedAt: host.now() });
}

// ── W20-2/3/5/7：终态、恢复、goal 与并发上限 ─────────────

/** W20-7：显式 limits（env 优先；未配置=maxConcurrent 0 不限）。 */

export function makeSupervisor(host: RunControllerHost, runId: string, graphId: string, branchId: string) {
  const self = host;
  return {
    async ask(question: {
      nodeId: string;
      text: string;
      options?: string[];
      contextSummary?: string;
    }): Promise<string> {
      const stored = createGateRequest({
        id: `gate-${randomUUID()}`,
        graphId,
        runId,
        branchId,
        nodeUid: question.nodeId,
        prompt: question.text,
        currentPayload: question.contextSummary ?? "",
        options: question.options ?? [],
        allowEditPayload: true,
        now: self.now(),
      });
      return new Promise<string>((resolve, reject) => {
        self.gateWaiters.set(stored.id, {
          request: stored,
          resolve: (d: GateDecisionRecord) => resolve(d.editedPayload || d.comment || d.chosenOption || d.action),
          reject,
        });
        persistGate(host, runId, stored, "question");
      });
    },
    async askGate(request: GateRequest): Promise<GateDecision> {
      const targetRunId = request.runId || runId;
      // W21-3：重启后按 (runId, nodeUid, entry) 幂等回放已答裁决，绝不重复弹窗。
      const answered = self.d.supervision.findAnsweredGate(targetRunId, request.nodeUid, request.entry);
      if (answered?.decision) {
        self.d.supervision.markGateConsumed(answered.id, self.now());
        return {
          ...(answered.decision as unknown as GateDecision),
          requestId: answered.id,
        };
      }
      // W21-R4 P1-1：若该 (runId, nodeUid, entry) 已有重启前遗留的 pending 闸门，直接复用其 ID，绝不制造重复闸门与死锁。
      const existingPending = self.d.supervision.findPendingGate(
        targetRunId,
        request.nodeUid,
        request.entry,
      );
      const stored =
        existingPending ??
        createGateRequest({
          id: request.id,
          graphId,
          runId: targetRunId,
          branchId,
          nodeUid: request.nodeUid,
          ...(request.entry !== undefined ? { entry: request.entry } : {}),
          prompt: request.prompt,
          currentPayload: request.currentPayload,
          options: request.options,
          allowEditPayload: request.allowEditPayload,
          ...(request.uiArtifact !== undefined ? { uiArtifact: request.uiArtifact } : {}),
          now: self.now(),
        });
      return new Promise<GateDecision>((resolve, reject) => {
        self.gateWaiters.set(stored.id, {
          request: stored,
          resolve: (d: GateDecisionRecord) => resolve({ ...(d as unknown as GateDecision), requestId: stored.id }),
          reject,
        });
        if (!existingPending) {
          persistGate(host, runId, stored, "gate");
        } else {
          const active = self.activeRuns.get(runId);
          if (active) {
            active.status = "waiting";
            active.metaStore.updateStatus("waiting");
            updateRunIndex(host, runId, { status: "waiting", updatedAt: self.now() });
            try {
              active.runtime.checkpointNow("waiting");
            } catch {
              /* 旁路 */
            }
          }
        }
      });
    },
  };
}

function makeDecision(host: RunControllerHost, input: Record<string, unknown>): GateDecisionRecord {
  const action = input.action;
  if (action !== "approve" && action !== "reject" && action !== "route" && action !== "edit_and_approve") {
    throw new Error(`非法闸门动作：${String(action)}`);
  }
  return {
    action,
    reason: input.reason as string | undefined,
    route: input.route as string | undefined,
    editedPayload: input.editedPayload as string | undefined,
    comment: input.comment as string | undefined,
    chosenOption: input.chosenOption as string | undefined,
    ...(input.formValues && typeof input.formValues === "object" && !Array.isArray(input.formValues)
      ? { formValues: input.formValues as Record<string, unknown> }
      : {}),
    ...(input.itemDecisions && typeof input.itemDecisions === "object" && !Array.isArray(input.itemDecisions)
      ? { itemDecisions: input.itemDecisions as GateDecisionRecord["itemDecisions"] }
      : {}),
    ...(input.uiState && typeof input.uiState === "object" && !Array.isArray(input.uiState)
      ? { uiState: input.uiState as Record<string, unknown> }
      : {}),
    ...(input.editedState && typeof input.editedState === "object" && !Array.isArray(input.editedState)
      ? { editedState: input.editedState as Record<string, unknown> }
      : {}),
    decidedBy: input.decidedBy as string | undefined,
    decidedAt: host.now(),
  };
}

