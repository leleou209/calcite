/**
 * Canvas Model Layer · HITL question/gate payload builders & pending gate selection.
 * Pure TypeScript — zero DOM / React dependencies.
 */
import type { GateRequest, NodeInstance, Prefab } from "../../../types.ts";

// ═══════════════════════════════════════════════════════════════════════
// HITL · 运行中就地人机交互
// ═══════════════════════════════════════════════════════════════════════

export type HitlKind = "question" | "gate";

export interface HitlPayload {
  kind: HitlKind;
  gateId: string;
  runId: string;
  nodeUid: string;
  nodeLabel: string;
  prompt: string;
  contextSummary: string;
  options: string[];
  recommendedOption?: string;
  currentPayload: string;
  allowEditPayload: boolean;
}

/** 区分「需求助手 / 节点提问（ask_human）」与「人工审批闸门（gate）」。 */
export function classifyGateKind(gate: GateRequest): HitlKind {
  const record = gate as unknown as Record<string, unknown>;
  const raw = String(record.kind ?? record.source ?? record.type ?? "").toLowerCase();
  if (raw === "question" || raw === "ask_human" || raw === "ask" || raw === "clarification") return "question";
  if (raw === "gate" || raw === "approval" || raw === "approve") return "gate";
  if (/^(q|ask|question|clarify)[_-]/i.test(gate.id)) return "question";
  return "gate";
}

export function buildHitlPayload(gate: GateRequest, opts: { nodeLabel?: string } = {}): HitlPayload {
  const context = String(gate.currentPayload ?? "").trim();
  return {
    kind: classifyGateKind(gate),
    gateId: gate.id,
    runId: gate.runId,
    nodeUid: gate.nodeUid,
    nodeLabel: opts.nodeLabel ?? gate.nodeUid,
    prompt: gate.prompt?.trim() || "需要你确认后继续。",
    contextSummary: context ? (context.length > 260 ? `${context.slice(0, 260)}…` : context) : "（暂无上下文）",
    options: Array.isArray(gate.options) ? gate.options : [],
    recommendedOption: Array.isArray(gate.options) ? gate.options[0] : undefined,
    currentPayload: String(gate.currentPayload ?? ""),
    allowEditPayload: gate.allowEditPayload !== false,
  };
}

/** 找出属于当前 Run（优先）或当前图的挂起请求；多个时取最新。 */
export function pickPendingGate(
  gates: readonly GateRequest[],
  opts: { runId?: string | null; graphId?: string | null },
): GateRequest | null {
  const pending = gates.filter((gate) => gate.status === undefined || gate.status === "pending");
  if (pending.length === 0) return null;
  const byRun = opts.runId ? pending.filter((gate) => gate.runId === opts.runId) : [];
  if (byRun.length > 0) return byRun[byRun.length - 1]!;
  const byGraph = opts.graphId ? pending.filter((gate) => gate.graphId === opts.graphId) : pending;
  return byGraph.length > 0 ? byGraph[byGraph.length - 1]! : null;
}

