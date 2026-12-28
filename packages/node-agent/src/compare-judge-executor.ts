/**
 * @calcite/node-agent v2 —— CompareJudgeExecutor（对比择优验收台执行器）。
 *
 * 当 `node.primitive === "judge" && node.config.verifier?.mode === "compare_picker"` 时启用：
 * - 收集 `req.portInputs` 中每路分支候选产出 `{ id, label, content, attachments }`；
 * - 若运行时注入了 `hooks.askGate`，挂起并向人工呈现结构化候选列表供择优或全部打回（REJECT）；
 * - 返回胜出候选人的内容与附件（严格不混入落选候选人的内容/附件），或返回 REJECT 触发回流。
 */
import { randomUUID } from "node:crypto";
import type {
  BundleItem,
  CalciteUiArtifact,
  CompiledNodePlan,
  ExecutorCreateContextV2,
  GateDecision,
  GateRequest,
  MediaAttachment,
  NodeExecutorV2,
  NodeRequestV2,
  NodeResultV2,
} from "@calcite/contract";
import { buildComparisonGateUi } from "@calcite/openui";

export interface CompareCandidate {
  id: string;
  label: string;
  portId: string;
  fromNodeUid?: string;
  content: string;
  attachments: MediaAttachment[];
}

export const COMPARE_REJECT_OPTION = "全部重做 (REJECT)";

type ExtendedGateAction = GateDecision["action"] | "edit_and_approve";

export class CompareJudgeExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly ctx: ExecutorCreateContextV2;

  constructor(node: CompiledNodePlan, ctx: ExecutorCreateContextV2) {
    this.node = node;
    this.nodeUid = node.uid;
    this.ctx = ctx;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    if (req.signal?.aborted) return { content: "", error: "aborted" };

    const candidates = this.collectCandidates(req);
    if (candidates.length === 0) {
      return {
        content: "",
        verdict: "REJECT",
        route: "reject",
        reason: "对比择优台未收到任何候选产出",
      };
    }

    const askGate = req.hooks?.askGate;
    if (!askGate) {
      if (candidates.length === 1) {
        return this.buildWinnerResult([candidates[0]!], "单路候选自动放行");
      }
      return { content: "", error: "missing_askGate_hook" };
    }

    const verifierCfg = this.node.config.verifier ?? {};
    const entry = typeof req.entry === "number" && Number.isFinite(req.entry) ? req.entry : undefined;
    const options = [...candidates.map((c) => c.label), COMPARE_REJECT_OPTION];
    const structuredPayload = JSON.stringify(
      {
        kind: "compare_picker",
        compareView: verifierCfg.compareView ?? "side_by_side",
        selectionMode: verifierCfg.selectionMode ?? "single",
        candidates: candidates.map((c, idx) => ({
          index: idx,
          id: c.id,
          label: c.label,
          portId: c.portId,
          ...(c.fromNodeUid ? { fromNodeUid: c.fromNodeUid } : {}),
          content: c.content,
          attachments: c.attachments,
        })),
      },
      null,
      2,
    );

    const compareUiArtifact: CalciteUiArtifact = buildComparisonGateUi({
      title: `对比择优（${candidates.length} 份候选）`,
      subtitle: "各路候选内容与元数据由运行时直注，请选出胜出方案或附理由全部打回。",
      multiple: verifierCfg.selectionMode === "multi",
      candidates: candidates.map((c) => ({
        id: c.id,
        label: c.label,
        summary: c.content.replace(/\s+/g, " ").trim().slice(0, 140) || `来自端口 ${c.portId}`,
        content: c.content,
        badge: c.fromNodeUid ? `来源 ${c.fromNodeUid}` : c.portId,
        metrics: [
          { label: "字数", value: String(c.content.length) },
          ...(c.attachments.length > 0 ? [{ label: "附件", value: String(c.attachments.length) }] : []),
        ],
      })),
    });

    const request: GateRequest = {
      id: `compare-${randomUUID()}`,
      graphId: this.ctx.graphId,
      runId: this.ctx.runId,
      branchId: this.ctx.branchId,
      nodeUid: this.nodeUid,
      ...(entry !== undefined ? { entry } : {}),
      prompt: `请对比 ${candidates.length} 份候选产出并选择胜出方案，或选择全部重做。`,
      currentPayload: structuredPayload,
      options,
      allowEditPayload: true,
      uiArtifact: compareUiArtifact,
      requestedAt: Date.now(),
    };

    let decision: GateDecision;
    try {
      decision = await this.withAbort(askGate(request), req.signal);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: "",
        error: message === "aborted" ? "aborted" : `compare_gate_failed: ${message}`,
      };
    }

    const frozenUiArtifact: CalciteUiArtifact = {
      ...compareUiArtifact,
      interactionState: {
        ...(compareUiArtifact.interactionState ?? {}),
        ...(decision.uiState ?? {}),
        ...(decision.route ? { selectedOption: decision.route } : {}),
        ...(decision.reason ? { comment: decision.reason } : {}),
        _decisionAction: decision.action,
      },
    };

    const action = decision.action as ExtendedGateAction;
    if (action === "reject" || decision.route === COMPARE_REJECT_OPTION) {
      return {
        content: "",
        verdict: "REJECT",
        route: "reject",
        reason: decision.reason?.trim() || "人工择优台判定全部重做",
        uiArtifact: frozenUiArtifact,
      };
    }

    if (action === "approve" || action === "edit_and_approve") {
      const first = candidates[0]!;
      return {
        ...this.buildWinnerResult(
          [first],
          decision.reason ?? `人工批准：${first.label}`,
          decision.editedPayload,
        ),
        uiArtifact: frozenUiArtifact,
      };
    }

    if (action === "route") {
      const choiceRaw = decision.route?.trim() ?? "";
      if (!choiceRaw) {
        return { content: "", error: "compare_choice_missing" };
      }
      const chosen = this.resolveChosenCandidates(candidates, choiceRaw, verifierCfg.selectionMode);
      if (chosen.length === 0) {
        return { content: "", error: `compare_invalid_choice: ${choiceRaw}` };
      }
      return {
        ...this.buildWinnerResult(
          chosen,
          decision.reason ?? `人工择优胜出：${chosen.map((c) => c.label).join("、")}`,
          decision.editedPayload,
        ),
        uiArtifact: frozenUiArtifact,
      };
    }

    return {
      content: "",
      error: `compare_unknown_action: ${String((decision as { action?: unknown }).action)}`,
    };
  }

  private collectCandidates(req: NodeRequestV2): CompareCandidate[] {
    const candidates: CompareCandidate[] = [];
    const declaredInputs = this.node.config.ports?.inputs ?? [];

    if (req.portInputs && Object.keys(req.portInputs).length > 0) {
      const orderedPortIds = [
        ...declaredInputs.map((p) => p.id).filter((id) => req.portInputs?.[id] !== undefined),
        ...Object.keys(req.portInputs)
          .filter((id) => !declaredInputs.some((p) => p.id === id))
          .sort(),
      ];
      for (const portId of orderedPortIds) {
        const entries = req.portInputs[portId] ?? [];
        const portDef = declaredInputs.find((p) => p.id === portId);
        const baseLabel = portDef?.label || portId;
        entries.forEach((entry, idx) => {
          const label = entries.length > 1 ? `${baseLabel} #${idx + 1}` : baseLabel;
          candidates.push({
            id: `${portId}:${entry.fromNodeUid}:${idx}`,
            label,
            portId,
            fromNodeUid: entry.fromNodeUid,
            content: entry.content,
            attachments: entry.attachments ? [...entry.attachments] : [],
          });
        });
      }
    }

    if (candidates.length === 0 && (req.input.trim().length > 0 || (req.attachments?.length ?? 0) > 0)) {
      candidates.push({
        id: "cand_1",
        label: "方案 1",
        portId: "in",
        content: req.input,
        attachments: req.attachments ? [...req.attachments] : [],
      });
    }

    return candidates;
  }

  private resolveChosenCandidates(
    candidates: readonly CompareCandidate[],
    choiceRaw: string,
    selectionMode?: "single" | "multi",
  ): CompareCandidate[] {
    const findOne = (token: string): CompareCandidate | undefined => {
      const trimmed = token.trim();
      if (!trimmed) return undefined;
      return (
        candidates.find((c) => c.label === trimmed) ??
        candidates.find((c) => c.id === trimmed) ??
        candidates.find((c) => c.portId === trimmed) ??
        (/^\d+$/.test(trimmed) ? candidates[Number(trimmed)] : undefined)
      );
    };

    const direct = findOne(choiceRaw);
    if (direct) return [direct];

    if (selectionMode === "multi") {
      const picked: CompareCandidate[] = [];
      const seen = new Set<string>();
      for (const part of choiceRaw.split(/[,，]/)) {
        const match = findOne(part);
        if (match && !seen.has(match.id)) {
          seen.add(match.id);
          picked.push(match);
        }
      }
      return picked;
    }

    return [];
  }

  private buildWinnerResult(
    chosen: readonly CompareCandidate[],
    reason: string,
    editedPayload?: string,
  ): NodeResultV2 {
    const byUri = new Map<string, MediaAttachment>();
    for (const c of chosen) {
      for (const att of c.attachments) {
        if (!byUri.has(att.uri)) byUri.set(att.uri, att);
      }
    }
    const attachments = [...byUri.values()];
    const content =
      editedPayload !== undefined
        ? editedPayload
        : chosen.length === 1
          ? chosen[0]!.content
          : chosen.map((c) => `=== ${c.label} ===\n${c.content}`).join("\n\n");

    const bundleItems: BundleItem[] | undefined =
      chosen.length > 1
        ? chosen.map((c) => ({
            id: c.id,
            label: c.label,
            dataType: c.attachments.length > 0 ? "image" : "text",
            ...(c.fromNodeUid ? { fromNodeUid: c.fromNodeUid } : {}),
            content: c.content,
            ...(c.attachments.length > 0 ? { attachments: c.attachments } : {}),
          }))
        : undefined;

    const passOutPort =
      this.node.config.ports?.outputs?.find((p) => p.role === "normal" || p.id === "pass")?.id;

    return {
      content,
      verdict: "PASS",
      route: "pass",
      reason,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(bundleItems ? { bundleItems } : {}),
      ...(passOutPort
        ? {
            portOutputs: {
              [passOutPort]: {
                content,
                ...(attachments.length > 0 ? { attachments } : {}),
                ...(bundleItems ? { bundleItems } : {}),
              },
            },
          }
        : {}),
    };
  }

  private withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (!signal) return promise;
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(new Error("aborted"));
      if (signal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  async reset(): Promise<void> {
    /* 无状态 */
  }

  refresh(): void {
    /* 无状态 */
  }

  dispose(): void {
    /* 无状态 */
  }
}
