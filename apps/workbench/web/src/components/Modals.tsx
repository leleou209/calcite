/**
 * Modals.tsx —— 兼容导出门面（拆分实现位于 `src/shell/modals/*`）。
 */
import { Suspense, lazy } from "react";
import { useInteraction } from "../store/hooks.ts";
import type { GraphTemplateId } from "../types.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { Modal, type ModalHostProps } from "../shell/modals/ModalFrame.tsx";
import {
  CloneGraphModal,
  ConnectModal,
  GRAPH_ID_REGEX,
  GRAPH_TEMPLATE_CARDS,
  NewGraphModal,
  generateGraphIdFromName,
  type NewGraphModalProps,
} from "../shell/modals/NewGraphModal.tsx";
import { GroupToSubgraphModal, type GroupToSubgraphModalProps } from "../shell/modals/GroupToSubgraphModal.tsx";
import { ConflictModal } from "../shell/modals/ConflictModal.tsx";

const ArchiveModal = lazy(() => import("../shell/modals/NodeActionModals.tsx").then((m) => ({ default: m.ArchiveModal })));
const BatchArchiveModal = lazy(() => import("../shell/modals/NodeActionModals.tsx").then((m) => ({ default: m.BatchArchiveModal })));
const ClearModal = lazy(() => import("../shell/modals/NodeActionModals.tsx").then((m) => ({ default: m.ClearModal })));
const DiffModal = lazy(() => import("../shell/modals/NodeActionModals.tsx").then((m) => ({ default: m.DiffModal })));
const ForkModal = lazy(() => import("../shell/modals/NodeActionModals.tsx").then((m) => ({ default: m.ForkModal })));
const PinModal = lazy(() => import("../shell/modals/NodeActionModals.tsx").then((m) => ({ default: m.PinModal })));
const ReplayModal = lazy(() => import("../shell/modals/NodeActionModals.tsx").then((m) => ({ default: m.ReplayModal })));
const PrefabApplyModal = lazy(() => import("../shell/modals/PrefabModals.tsx").then((m) => ({ default: m.PrefabApplyModal })));
const SaveVariantModal = lazy(() => import("../shell/modals/PrefabModals.tsx").then((m) => ({ default: m.SaveVariantModal })));

export {
  ConflictModal,
  GRAPH_ID_REGEX,
  GRAPH_TEMPLATE_CARDS,
  GroupToSubgraphModal,
  NewGraphModal,
  generateGraphIdFromName,
};
export type { GroupToSubgraphModalProps, ModalHostProps, NewGraphModalProps };

export function ModalHost(props: ModalHostProps) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const inter = useInteraction(props.interactionStore);
  const modal = inter.modal;
  if (!modal) return null;
  const close = (): void => props.interactionStore.closeModal();
  const payload = (modal.payload ?? {}) as Record<string, unknown>;
  const graphId = props.server.activeGraphId ?? "";

  switch (modal.kind) {
    case "connect":
      return <ConnectModal {...props} close={close} />;
    case "new-graph":
      return (
        <NewGraphModal
          {...props}
          close={close}
          {...(typeof payload.template === "string" ? { initialTemplate: payload.template as GraphTemplateId } : {})}
        />
      );
    case "group-to-subgraph": {
      const uids = Array.isArray(payload.nodeUids)
        ? (payload.nodeUids as string[])
        : props.interactionStore.getSnapshot().selectedNodeUids;
      const targetGraphId = String(payload.graphId ?? props.server.activeGraphId ?? "");
      return (
        <GroupToSubgraphModal
          transport={props.transport}
          server={props.server}
          nodeUids={uids}
          {...(typeof payload.suggestedGraphId === "string" ? { suggestedGraphId: payload.suggestedGraphId } : {})}
          onClose={close}
          onConfirm={async (newGraphId, title) => {
            if (!targetGraphId) throw new Error(L("尚未加载产线，无法封装引用产线", "No pipeline loaded; cannot extract pipeline reference"));
            if (payload.alreadyApplied === true) {
              props.interactionStore.notify(L(`引用产线 ${title} 已就绪`, `Pipeline reference ${title} is ready`), "success");
              return;
            }
            await props.transport.rpc("graph.apply", {
              graphId: targetGraphId,
              baseVersion: props.server.topology?.version,
              idempotencyKey: `group-subgraph-${newGraphId}-${Date.now()}`,
              commitMode: "draft",
              ops: [{ op: "group_to_subgraph", nodeUids: uids, newGraphId }],
            });
            await props.onRefresh();
            props.interactionStore.notify(L(`已封装为引用产线 ${newGraphId}（${title}）`, `Extracted as pipeline reference ${newGraphId} (${title})`), "success");
          }}
        />
      );
    }
    case "clone-graph":
      return <CloneGraphModal {...props} close={close} graphId={String(payload.graphId ?? graphId)} />;
    case "pin":
      return <Suspense fallback={null}><PinModal {...props} close={close} nodeUid={String(payload.nodeUid)} entry={Number(payload.entry ?? 1)} /></Suspense>;
    case "replay":
      return <Suspense fallback={null}><ReplayModal {...props} close={close} nodeUid={String(payload.nodeUid)} /></Suspense>;
    case "fork":
      return <Suspense fallback={null}><ForkModal {...props} close={close} nodeUid={String(payload.nodeUid)} entry={Number(payload.entry ?? 1)} /></Suspense>;
    case "clear":
      return <Suspense fallback={null}><ClearModal {...props} close={close} nodeUid={String(payload.nodeUid)} /></Suspense>;
    case "archive":
      return <Suspense fallback={null}><ArchiveModal {...props} close={close} nodeUid={String(payload.uid ?? payload.nodeUid)} /></Suspense>;
    case "archive-batch":
      return <Suspense fallback={null}><BatchArchiveModal {...props} close={close} uids={Array.isArray(payload.uids) ? (payload.uids as string[]) : []} /></Suspense>;
    case "save-variant":
      return <Suspense fallback={null}><SaveVariantModal {...props} close={close} nodeUid={String(payload.uid ?? payload.nodeUid)} /></Suspense>;
    case "prefab-apply":
      return <Suspense fallback={null}><PrefabApplyModal {...props} close={close} nodeUid={String(payload.uid ?? payload.nodeUid)} fields={Array.isArray(payload.fields) ? (payload.fields as string[]) : undefined} /></Suspense>;
    case "artifact-diff":
      return <Suspense fallback={null}><DiffModal {...props} close={close} path={String(payload.path ?? "src/portcheck.ts")} /></Suspense>;
    default:
      return (
        <Modal title={L("未实现的弹窗", "Not Implemented")} subtitle={modal.kind} onClose={close}>
          <p className="hint">{L("该弹窗在当前版本尚未接线。", "This dialog is not wired in the current version.")}</p>
        </Modal>
      );
  }
}
