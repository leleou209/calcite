/**
 * Wave C (AI-4) · Safe Direct OpenUI Action Dispatcher for Assistant Drawer.
 * Executes `open_node`, `open_blackboard`, `open_artifact`, `run_trial`, and
 * confirmation-gated `apply_node_params` directly in Workbench without burning
 * an extra LLM round-trip.
 */
import type { UiActionPayload } from "@calcite/openui";
import type { DaemonTransport } from "../../api/transport.ts";
import { RUN_STARTED_EVENT } from "../../components/wave3-ui-logic.ts";
import type { useConfirmDialog } from "../../components/ConfirmAction.tsx";
import type { InteractionStore } from "../../store/interaction-store.ts";
import type { Topology } from "../../types.ts";

export const OPEN_ARTIFACT_FROM_UI_EVENT = "calcite:open-artifact";

export interface DirectOpenUiActionContext {
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  confirmDialog: Pick<ReturnType<typeof useConfirmDialog>, "ask">;
  graphId: string | null;
  topology: Topology | null;
  L: (zh: string, en: string) => string;
  onRefresh: () => Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function compactPatchValue(value: unknown): string {
  if (typeof value === "string") {
    const clean = value.replace(/\s+/g, " ").trim();
    const clipped = clean.length > 32 ? `${clean.slice(0, 32)}…` : clean;
    return JSON.stringify(clipped);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) {
    return String(value);
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized.length > 40 ? `${serialized.slice(0, 40)}…` : serialized;
  } catch (err) {
    void err;
    return String(value);
  }
}

export function formatOpenUiPatchPreview(patch: Record<string, unknown>, maxEntries = 5): string {
  const entries = Object.entries(patch);
  const shown = entries.slice(0, maxEntries).map(([k, v]) => `${k}=${compactPatchValue(v)}`);
  if (entries.length > maxEntries) shown.push(`+${entries.length - maxEntries}`);
  return shown.join(", ");
}

/**
 * Attempts to handle a direct Workbench OpenUI action.
 * Returns `true` when handled directly; `false` to fall back to prompt/form submission.
 */
export function tryHandleDirectOpenUiAction(
  payload: UiActionPayload,
  ctx: DirectOpenUiActionContext,
): boolean {
  const { action, value, state } = payload;
  const { transport, interactionStore, confirmDialog, graphId, topology, L, onRefresh } = ctx;

  if (action === "open_node" && typeof value === "string" && value.trim()) {
    interactionStore.selectNode(value.trim());
    interactionStore.setSection("studio", "canvas");
    return true;
  }

  if (action === "open_blackboard") {
    interactionStore.setSection("studio", "canvas");
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("calcite:force-open-blackboard", { detail: { slotKey: value } }));
    }
    return true;
  }

  if (action === "open_artifact") {
    const detail = asRecord(value) ?? (typeof value === "string" ? { path: value } : {});
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(OPEN_ARTIFACT_FROM_UI_EVENT, { detail }));
    }
    interactionStore.notify(L("已打开产物视图", "Opened artifacts view"), "info");
    return true;
  }

  if (action === "run_trial") {
    if (!graphId) {
      interactionStore.notify(L("请先打开一条产线再执行试跑", "Open a pipeline before starting a trial run"), "warn");
      return true;
    }
    const obj = asRecord(value);
    const goal =
      (typeof obj?.goal === "string" && obj.goal.trim()) ||
      (typeof value === "string" && value.trim()) ||
      L("交互卡片一键试跑", "Direct trial run from OpenUI card");
    void transport
      .rpc<{ runId?: string }>("run.start", { graphId, runKind: "trial", goal })
      .then((res) => {
        if (res?.runId && typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent(RUN_STARTED_EVENT, { detail: { runId: res.runId } }));
        }
        interactionStore.notify(L("已直接启动试跑", "Trial run started"), "success");
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        interactionStore.notify(L(`试跑启动失败：${msg}`, `Failed to start trial run: ${msg}`), "error");
      });
    return true;
  }

  if (action === "apply_node_params") {
    const obj = asRecord(value) ?? {};
    const nodeUid =
      (typeof obj.nodeUid === "string" && obj.nodeUid.trim()) ||
      (typeof state?.nodeUid === "string" && state.nodeUid.trim()) ||
      "";
    const patch = asRecord(obj.patch) ?? asRecord(obj.params) ?? asRecord(state?.patch);
    if (!graphId || !topology || !nodeUid || !patch || Object.keys(patch).length === 0) {
      interactionStore.notify(
        L("缺少目标节点或有效参数补丁，无法直接应用", "Missing target node or valid parameter patch"),
        "warn",
      );
      return true;
    }
    const patchPreview = formatOpenUiPatchPreview(patch);
    confirmDialog.ask({
      title: L("确认直接写入节点参数？", "Apply Node Parameters Directly?"),
      message: L(
        `将直接把以下参数写入节点「${nodeUid}」（${patchPreview}），无需消耗额外模型轮次。`,
        `This writes (${patchPreview}) directly onto node "${nodeUid}" without an extra LLM round-trip.`,
      ),
      detail: patchPreview,
      confirmLabel: L("确认写入", "Apply Now"),
      cancelLabel: L("取消", "Cancel"),
      onConfirm: async () => {
        try {
          await transport.rpc("graph.apply", {
            graphId,
            baseVersion: topology.version,
            idempotencyKey: `openui-apply-${nodeUid}-${Date.now()}`,
            commitMode: "draft",
            message: `Apply OpenUI params to ${nodeUid}`,
            ops: [{ op: "patch_node_overrides", uid: nodeUid, patch }],
          });
          await onRefresh();
          interactionStore.selectNode(nodeUid);
          interactionStore.notify(
            L(`已更新节点「${nodeUid}」参数`, `Updated parameters on node "${nodeUid}"`),
            "success",
          );
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          interactionStore.notify(L(`写入参数失败：${msg}`, `Failed to apply params: ${msg}`), "error");
        }
      },
    });
    return true;
  }

  return false;
}
