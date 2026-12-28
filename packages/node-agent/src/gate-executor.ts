/**
 * @calcite/node-agent v2 —— GateNodeExecutor（人工闸门）。
 *
 * 把运行时 `hooks.askGate` 的 `GateDecision` 映射为统一的 NodeResultV2；
 * 取消时立即返回 error，绝不悬挂。
 */
import { randomUUID } from "node:crypto";
import type {
  CalciteUiArtifact,
  CompiledNodePlan,
  ExecutorCreateContextV2,
  GateDecision,
  GateRequest,
  NodeExecutorV2,
  NodeRequestV2,
  NodeResultV2,
} from "@calcite/contract";
import { extractOpenUiSegments, summarizeUiArtifact } from "@calcite/openui";

type GateAction = GateDecision["action"] | "edit_and_approve";

function interpolate(template: string, nodeUid: string, input: string): string {
  return template.replaceAll("{nodeUid}", nodeUid).replaceAll("{input}", input);
}

function buildPartialRejectReason(decision: GateDecision): string | undefined {
  if (!decision.itemDecisions) return undefined;
  const rejected = Object.entries(decision.itemDecisions).filter(([, item]) => item.decision === "reject");
  if (rejected.length === 0) return undefined;
  const lines = rejected.map(([id, item]) => (item.note?.trim() ? `- [${id}] ${item.note.trim()}` : `- [${id}] 未通过`));
  const prefix = decision.reason?.trim() ? `${decision.reason.trim()}\n` : "以下验收项需定向返工：\n";
  return `${prefix}${lines.join("\n")}`;
}

function freezeGateUiArtifact(
  base: CalciteUiArtifact | undefined,
  decision: GateDecision,
): CalciteUiArtifact | undefined {
  if (!base) return undefined;
  return {
    ...base,
    interactionState: {
      ...(base.interactionState ?? {}),
      ...(decision.formValues ?? {}),
      ...(decision.itemDecisions ? { itemDecisions: decision.itemDecisions } : {}),
      ...(decision.uiState ?? {}),
      _decisionAction: decision.action,
      ...(decision.route ? { _decisionRoute: decision.route } : {}),
      ...(decision.reason ? { _decisionReason: decision.reason } : {}),
    },
  };
}

export class GateNodeExecutor implements NodeExecutorV2 {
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
    const askGate = req.hooks?.askGate;
    if (!askGate) return { content: "", error: "missing_askGate_hook" };

    const cfg = this.node.config.gate ?? {};
    const entry = typeof req.entry === "number" && Number.isFinite(req.entry) ? req.entry : undefined;
    const promptText = interpolate(cfg.promptTemplate ?? "请审批节点 {nodeUid} 的产出。", this.nodeUid, req.input);

    let uiArtifact: CalciteUiArtifact | undefined;
    if (cfg.uiMode !== "classic") {
      if (cfg.uiTemplate && cfg.uiTemplate.trim().length > 0) {
        uiArtifact = {
          format: "openui-v1",
          dsl: cfg.uiTemplate.trim(),
          dataBindings: {
            nodeUid: this.nodeUid,
            prompt: promptText,
            input: req.input,
            options: cfg.options ?? [],
            allowEditPayload: cfg.allowEditPayload === true,
          },
          meta: { title: promptText, kind: "gate", generatedAt: Date.now() },
        };
        uiArtifact.summaryText = summarizeUiArtifact(uiArtifact);
      } else {
        const openUiBlock = extractOpenUiSegments(req.input).find((seg) => seg.kind === "openui" && seg.dsl.trim().length > 0);
        if (openUiBlock && openUiBlock.kind === "openui") {
          uiArtifact = {
            format: "openui-v1",
            dsl: openUiBlock.dsl,
            dataBindings: {
              nodeUid: this.nodeUid,
              prompt: promptText,
              input: req.input,
              options: cfg.options ?? [],
            },
            meta: { title: promptText, kind: "gate", generatedAt: Date.now() },
          };
          uiArtifact.summaryText = summarizeUiArtifact(uiArtifact);
        }
      }
    }

    const editableStateKeys = cfg.editableStateKeys ?? [];
    const currentState =
      editableStateKeys.length > 0
        ? Object.fromEntries(editableStateKeys.map((k) => [k, req.blackboardSlice[k]?.value]))
        : undefined;
    const request: GateRequest = {
      id: `gate-${randomUUID()}`,
      graphId: this.ctx.graphId,
      runId: this.ctx.runId,
      branchId: this.ctx.branchId,
      nodeUid: this.nodeUid,
      ...(entry !== undefined ? { entry } : {}),
      prompt: promptText,
      currentPayload: req.input,
      ...(cfg.options && cfg.options.length > 0 ? { options: [...cfg.options] } : {}),
      allowEditPayload: cfg.allowEditPayload === true,
      ...(editableStateKeys.length > 0 ? { editableStateKeys, currentState } : {}),
      ...(uiArtifact !== undefined ? { uiArtifact } : {}),
      requestedAt: Date.now(),
    };

    let decision: GateDecision;
    try {
      decision = await this.withAbort(askGate(request), req.signal);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: "", error: message === "aborted" ? "aborted" : `gate_failed: ${message}` };
    }

    const frozenUi = freezeGateUiArtifact(uiArtifact, decision);
    const uiPatch = frozenUi ? { uiArtifact: frozenUi } : {};
    const statePatchField =
      decision.editedState && Object.keys(decision.editedState).length > 0
        ? { statePatch: decision.editedState }
        : {};
    const mediaPatch = {
      ...(req.attachments && req.attachments.length > 0 ? { attachments: req.attachments } : {}),
      ...(req.bundleItems && req.bundleItems.length > 0 ? { bundleItems: req.bundleItems } : {}),
    };
    const action = decision.action as GateAction;
    switch (action) {
      case "approve": {
        const nextContent =
          decision.editedPayload ??
          (decision.formValues && Object.keys(decision.formValues).length > 0
            ? JSON.stringify({ payload: req.input, formValues: decision.formValues, ...(decision.itemDecisions ? { itemDecisions: decision.itemDecisions } : {}) }, null, 2)
            : req.input);
        return { content: nextContent, verdict: "PASS", route: "approve", ...mediaPatch, ...uiPatch, ...statePatchField };
      }
      case "edit_and_approve":
        return {
          content: decision.editedPayload ?? req.input,
          verdict: "PASS",
          route: "approve",
          ...mediaPatch,
          ...uiPatch,
          ...statePatchField,
        };
      case "reject":
        return {
          content: req.input,
          verdict: "REJECT",
          reason: buildPartialRejectReason(decision) ?? decision.reason ?? "人工打回",
          ...uiPatch,
          ...statePatchField,
        };
      case "route": {
        if (!decision.route || decision.route.trim() === "") {
          return { content: "", error: "gate_route_missing" };
        }
        return {
          content: decision.editedPayload ?? req.input,
          verdict: "PASS",
          route: decision.route,
          ...mediaPatch,
          ...uiPatch,
          ...statePatchField,
        };
      }
      default:
        return { content: "", error: `gate_unknown_action: ${String((decision as { action?: unknown }).action)}` };
    }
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
