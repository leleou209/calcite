import { useEffect, useState } from "react";
import type { Branch, RunView, SlotEntry } from "../../types.ts";
import { useInteraction } from "../../store/hooks.ts";
import { buildImpactPreviewOverlay } from "../../lib/stale-trace.ts";
import { MarkdownField } from "../../components/MarkdownField.tsx";
import { formatFileStatus, formatNodeRoundArtifact } from "../../lib/ui-labels.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { Modal, nodeLabelOf, type ModalHostProps } from "./ModalFrame.tsx";

export function PinModal(props: ModalHostProps & { close: () => void; nodeUid: string; entry: number }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [content, setContent] = useState("");
  const [note, setNote] = useState(() => pickLocale(locale, "人工修改并锁定", "Manually edited & pinned"));
  const [busy, setBusy] = useState(false);
  const nodeLabel = nodeLabelOf(props.server.topology, props.nodeUid, props.server.prefabs);
  useEffect(() => {
    props.transport.rpc<SlotEntry[]>("archive.list_entries", { graphId: props.server.activeGraphId, nodeUid: props.nodeUid, branchId: props.server.activeBranchId })
      .then((list) => {
        const entry = list?.find((x) => x.entry === props.entry) ?? list?.[list.length - 1];
        setContent(entry?.output.content ?? "");
      })
      .catch(() => undefined);
  }, [props.transport, props.server.activeGraphId, props.server.activeBranchId, props.nodeUid, props.entry]);
  const pin = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await props.transport.rpc("archive.pin", { graphId: props.server.activeGraphId, nodeUid: props.nodeUid, sourceEntry: props.entry, payload: { content }, note });
      await props.onRefresh();
      props.close();
      props.interactionStore.notify(L("已锁定输出。下游步骤会按新内容标记为需重跑。", "Output pinned. Downstream steps are marked stale for replay."), "success");
    } catch (err) {
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={L("编辑并锁定输出", "Edit & Pin Output")}
      subtitle={locale === "en-US" ? `${nodeLabel} · Round ${props.entry}` : formatNodeRoundArtifact(nodeLabel, props.entry)}
      onClose={props.close}
      footer={<><button className="btn ghost" disabled={busy} onClick={props.close}>{L("取消", "Cancel")}</button><button className="btn primary" disabled={busy} onClick={() => void pin()}>{busy ? L("锁定中…", "Pinning…") : L("锁定输出", "Pin Output")}</button></>}
    >
      <div className="field"><span>{L("输出内容", "Output Content")}</span><MarkdownField rows={10} value={content} onChange={setContent} placeholder={L("输入输出内容（支持 Markdown）", "Enter output content (Markdown supported)")} /></div>
      <label className="field"><span>{L("备注", "Note")}</span><input value={note} onChange={(e) => setNote(e.target.value)} /></label>
      <p className="hint">{L("锁定输出不会删除历史记录；取消锁定后将恢复最新一轮并重新标记为需重跑。", "Pinning never deletes history; unpinning restores the latest round and marks downstream stale.")}</p>
    </Modal>
  );
}

export function ReplayModal(props: ModalHostProps & { close: () => void; nodeUid: string }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  type Plan = { nodesToExecute: string[]; nodesReusedFromSlot: string[]; nodesPruned?: string[]; rollbackSnapRef?: string; savedUsdEstimate?: number };
  const [plan, setPlan] = useState<Plan | null>(null);
  const [rollback, setRollback] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    return () => props.interactionStore.setImpactPreview(null);
  }, [props.interactionStore]);

  useEffect(() => {
    let live = true;
    props.transport.rpc<Plan>("archive.plan_partial", {
      graphId: props.server.activeGraphId,
      branchId: props.server.activeBranchId,
      target: { mode: "replay_from_node", nodeUid: props.nodeUid, rollbackWorkspace: true },
    }).then((res) => {
      if (!live) return;
      setPlan(res ?? null);
      const topology = props.server.topology;
      if (!res || !topology) return;
      props.interactionStore.setImpactPreview(buildImpactPreviewOverlay(
        props.nodeUid,
        "replay_from_node",
        {
          nodesToExecute: res.nodesToExecute ?? [],
          nodesReusedFromSlot: res.nodesReusedFromSlot ?? [],
          nodesPruned: res.nodesPruned ?? [],
          ...(res.savedUsdEstimate !== undefined ? { savedUsdEstimate: res.savedUsdEstimate } : {}),
        },
        topology,
        props.server.staleness,
        props.server.slotMetaMap,
      ));
    }).catch((err) => props.interactionStore.notify((err as Error).message, "error"));
    return () => { live = false; };
  }, [props.transport, props.server.activeGraphId, props.server.activeBranchId, props.nodeUid, props.server.topology, props.server.staleness, props.server.slotMetaMap, props.interactionStore]);
  const start = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await props.transport.rpc<{ runId: string }>("run.start", {
        graphId: props.server.activeGraphId,
        branchId: props.server.activeBranchId,
        target: { mode: "replay_from_node", nodeUid: props.nodeUid, rollbackWorkspace: rollback },
      });
      const run = await props.transport.rpc<RunView>("run.view", { runId: res.runId });
      props.onRunStarted(run);
      props.close();
      props.interactionStore.setSubpage("live");
      props.interactionStore.notify(L(`局部重做已启动：${res.runId}`, `Partial replay started: ${res.runId}`), "success");
    } catch (err) {
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  const topology = props.server.topology;
  const nodeLabel = nodeLabelOf(topology, props.nodeUid);
  return (
    <Modal
      title={L("从此步骤重跑下游", "Replay Downstream")}
      subtitle={L(`${nodeLabel} · 只重跑受影响步骤，复用已完成的上游结果`, `${nodeLabel} · Rerun affected steps while reusing upstream outputs`)}
      onClose={props.close}
      sideDock
      footer={<><button className="btn ghost" disabled={busy} onClick={props.close}>{L("取消", "Cancel")}</button><button className="btn primary" disabled={busy} onClick={() => void start()}>{busy ? L("启动中…", "Starting…") : L("开始局部重做", "Start Replay")}</button></>}
    >
      {!plan ? <p className="hint">{L("正在计算局部运行计划…", "Computing partial replay plan…")}</p> : (
        <>
          <div className="plan-grid">
            <div><span className="eyebrow">{L("将重新执行", "Will Execute")}</span><b>{plan.nodesToExecute.length}</b><p>{plan.nodesToExecute.map((uid) => nodeLabelOf(topology, uid)).join(" · ") || "—"}</p></div>
            <div><span className="eyebrow">{L("复用上次结果", "Reused")}</span><b>{plan.nodesReusedFromSlot.length}</b><p>{plan.nodesReusedFromSlot.map((uid) => nodeLabelOf(topology, uid)).join(" · ") || "—"}</p></div>
            <div><span className="eyebrow">{L("跳过 / 已锁定", "Skipped / Pinned")}</span><b>{(plan.nodesPruned ?? []).length}</b><p>{(plan.nodesPruned ?? []).map((uid) => nodeLabelOf(topology, uid)).join(" · ") || "—"}</p></div>
            <div><span className="eyebrow">{L("预计节省", "Est. Saved")}</span><b>${(plan.savedUsdEstimate ?? 0).toFixed(2)}</b></div>
          </div>
          <label className="check-row">
            <input type="checkbox" checked={rollback} onChange={(e) => setRollback(e.target.checked)} />
            {L("同步回滚工作区到该步骤执行前的自动备份（当前未保存改动会自动备份）", "Also roll back workspace to the pre-step snapshot (unsaved changes are auto-backed up)")}
          </label>
          <p className="hint">{L("恢复备份不会影响 Git 暂存区与提交历史；忽略列表中的文件不在回滚范围。", "Restoring a backup does not alter Git staging or history; ignored files are excluded.")}</p>
        </>
      )}
    </Modal>
  );
}

export function ForkModal(props: ModalHostProps & { close: () => void; nodeUid: string; entry: number }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [name, setName] = useState(`try-${new Date().toLocaleDateString("zh-CN").replaceAll("/", "")}`);
  const [busy, setBusy] = useState(false);
  const fork = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const branch = await props.transport.rpc<Branch>("branch.fork", { graphId: props.server.activeGraphId, fromBranchId: props.server.activeBranchId ?? "main", atNodeUid: props.nodeUid, name });
      await props.onRefresh();
      props.close();
      props.interactionStore.setSubpage("canvas");
      props.interactionStore.notify(L(`已分叉：${branch.name}（${branch.id}）`, `Forked branch: ${branch.name} (${branch.id})`), "success");
    } catch (err) {
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  const nodeLabel = nodeLabelOf(props.server.topology, props.nodeUid, props.server.prefabs);
  return (
    <Modal
      title={L("在此分叉试跑", "Fork Branch Here")}
      subtitle={L(`保留「${nodeLabel}」第 ${props.entry} 轮及之前的产物，下游将重新运行`, `Keep "${nodeLabel}" round ${props.entry} and upstream outputs; downstream will rerun`)}
      onClose={props.close}
      footer={<><button className="btn ghost" disabled={busy} onClick={props.close}>{L("取消", "Cancel")}</button><button className="btn primary" disabled={busy} onClick={() => void fork()}>{busy ? L("创建中…", "Forking…") : L("创建分叉", "Create Fork")}</button></>}
    >
      <label className="field"><span>{L("分支名称", "Branch Name")}</span><input value={name} onChange={(e) => setName(e.target.value)} /></label>
      <p className="hint">{L("新分支独立复制历史记录与对话，不影响原分支；可到「对比不同运行」查看差异。", "The new branch isolates outputs and sessions without affecting the original; compare results in Run Room.")}</p>
    </Modal>
  );
}

export function ClearModal(props: ModalHostProps & { close: () => void; nodeUid: string }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [busy, setBusy] = useState(false);
  const clear = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await props.transport.rpc("archive.clear_nodes", {
        graphId: props.server.activeGraphId,
        nodeUids: [props.nodeUid],
        options: { includeDownstream: true, clearSessions: true, preservePinned: true },
      });
      await props.onRefresh();
      props.close();
      props.interactionStore.notify(L("已清空本段历史记录（已锁定步骤被保护）", "Cleared downstream history (pinned steps preserved)"), "success");
    } catch (err) {
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  const nodeLabel = nodeLabelOf(props.server.topology, props.nodeUid);
  return (
    <Modal
      title={L("清空本段历史记录", "Clear Downstream History")}
      subtitle={L(`${nodeLabel} 及其下游`, `${nodeLabel} & downstream`)}
      onClose={props.close}
      footer={<><button className="btn ghost" disabled={busy} onClick={props.close}>{L("取消", "Cancel")}</button><button className="btn warn" disabled={busy} onClick={() => void clear()}>{busy ? L("清空中…", "Clearing…") : L("确认清空", "Clear")}</button></>}
    >
      <p>{L("将清空本步骤与下游的历史记录，并重置对话记忆。已锁定输出的步骤默认跳过。", "Clears execution history and resets session memory for this step and its downstream nodes. Pinned steps are preserved.")}</p>
      <p className="hint">{L("不会删除画布中的步骤。", "Nodes on the canvas will not be deleted.")}</p>
    </Modal>
  );
}

export function ArchiveModal(props: ModalHostProps & { close: () => void; nodeUid: string }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [busy, setBusy] = useState(false);
  const archive = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await props.transport.rpc("graph.apply", {
        graphId: props.server.activeGraphId,
        baseVersion: props.server.topology?.version ?? 0,
        idempotencyKey: `archive-${Date.now()}`,
        commitMode: "draft",
        ops: [{ op: "archive_node", uid: props.nodeUid, reason: "workbench archive" }],
      });
      await props.onRefresh();
      props.close();
      props.interactionStore.notify(L("步骤已归档；历史记录仍保留", "Step archived; history preserved"), "success");
    } catch (err) {
      const e = err as { httpStatus?: number; data?: Record<string, unknown>; message?: string };
      if (e.httpStatus === 409) {
        props.interactionStore.openConflict({ method: "graph.apply", baseVersion: props.server.topology?.version ?? 0, currentVersion: Number(e.data?.currentVersion ?? 0), failedOps: [{ op: "archive_node", uid: props.nodeUid }], message: e.message });
        props.close();
      } else {
        props.interactionStore.notify((err as Error).message, "error");
      }
    } finally {
      setBusy(false);
    }
  };
  const nodeLabel = nodeLabelOf(props.server.topology, props.nodeUid);
  return (
    <Modal
      title={L("归档步骤", "Archive Step")}
      subtitle={nodeLabel}
      onClose={props.close}
      footer={<><button className="btn ghost" disabled={busy} onClick={props.close}>{L("取消", "Cancel")}</button><button className="btn warn" disabled={busy} onClick={() => void archive()}>{busy ? L("归档中…", "Archiving…") : L("归档（保留记录）", "Archive (Keep History)")}</button></>}
    >
      <p>{L("归档会将该步骤从运行流程中撤下，关联连线随之停用，历史记录永久保留。", "Archiving removes this step from active execution and disables connected edges while permanently preserving its history.")}</p>
    </Modal>
  );
}

export function BatchArchiveModal(props: ModalHostProps & { close: () => void; uids: string[] }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const topology = props.server.topology;
  const uids = [...new Set(props.uids)];
  const nodes = uids.map((uid) => topology?.nodes[uid]).filter((node): node is NonNullable<typeof node> => Boolean(node));
  const incidentEdges = topology
    ? Object.values(topology.edges).filter((edge) => uids.includes(edge.from) || uids.includes(edge.to)).length
    : 0;
  const pinnedCount = uids.filter((uid) => props.server.slotMetaMap[uid]?.pin?.pinned).length;
  const [busy, setBusy] = useState(false);

  const archive = async (): Promise<void> => {
    if (!topology || uids.length === 0) return;
    const previousVersion = topology.version;
    setBusy(true);
    try {
      await props.transport.rpc("graph.apply", {
        graphId: props.server.activeGraphId,
        baseVersion: previousVersion,
        idempotencyKey: `archive-batch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        commitMode: "draft",
        ops: uids.map((uid) => ({ op: "archive_node", uid, reason: "workbench batch archive" })),
      });
      props.interactionStore.pushUndoVersion(previousVersion);
      props.interactionStore.setSelectedNodes([]);
      await props.onRefresh();
      props.close();
      props.interactionStore.notify(L(`已批量归档 ${uids.length} 个步骤（历史记录保留）`, `Archived ${uids.length} steps (history preserved)`), "success");
    } catch (err) {
      const e = err as { httpStatus?: number; data?: Record<string, unknown>; message?: string };
      if (e.httpStatus === 409) {
        props.interactionStore.openConflict({
          method: "graph.apply",
          baseVersion: previousVersion,
          currentVersion: Number(e.data?.currentVersion ?? previousVersion + 1),
          failedOps: uids.map((uid) => ({ op: "archive_node", uid })),
          message: e.message,
        });
        props.close();
      } else {
        props.interactionStore.notify((err as Error).message, "error");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={L("批量归档步骤", "Archive Selected Steps")}
      subtitle={L(`${uids.length} 个步骤 · 一次性保存全部修改`, `${uids.length} steps · Applied in a single atomic change`)}
      onClose={props.close}
      footer={<><button className="btn ghost" onClick={props.close}>{L("取消", "Cancel")}</button><button className="btn warn" disabled={busy} onClick={() => void archive()}>{busy ? L("归档中…", "Archiving…") : L(`确认归档 ${uids.length} 个步骤`, `Archive ${uids.length} Steps`)}</button></>}
    >
      <ul className="impact-list">
        {nodes.map((node) => (
          <li key={node.uid}>
            <b>{String(node.overrides.label ?? node.uid)}</b>
            {props.server.slotMetaMap[node.uid]?.pin?.pinned && <span className="pin-badge">{L("已锁定", "Pinned")}</span>}
          </li>
        ))}
      </ul>
      <p>{L(`将停用 ${incidentEdges} 条关联连线；步骤从运行流程撤下，但历史记录永久保留，恢复后原位还原。`, `Will disable ${incidentEdges} connected edges. Steps are removed from active execution while permanently keeping history.`)}</p>
      {pinnedCount > 0 && <p className="warn-text">{L(`${pinnedCount} 个步骤已锁定输出：历史记录与锁定状态会保留，恢复后仍可见。`, `${pinnedCount} steps have pinned outputs: history and pins remain preserved.`)}</p>}
      <p className="hint">{L("一次 Ctrl+Z 即可把整批归档一同还原。", "Press Ctrl+Z once to restore the entire batch.")}</p>
    </Modal>
  );
}

export function DiffModal(props: ModalHostProps & { close: () => void; path: string }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [patches, setPatches] = useState<Array<{ path: string; status: string; additions: number; deletions: number; patch?: string }>>([]);
  const payload = (useInteraction(props.interactionStore).modal?.payload ?? {}) as Record<string, unknown>;
  const snapRefA = typeof payload.snapRefA === "string" ? payload.snapRefA : "";
  const snapRefB = typeof payload.snapRefB === "string" ? payload.snapRefB : "";
  useEffect(() => {
    if (!snapRefA || !snapRefB) {
      props.interactionStore.notify(L("缺少前后快照记录，无法展示文件变更对比", "Missing snapshot refs; cannot display file diff"), "warn");
      return;
    }
    props.transport.rpc<typeof patches>("vcs.diff_snapshots", {
      snapRefA,
      snapRefB,
      ...(props.path ? { path: props.path } : {}),
    }).then((res) => setPatches(Array.isArray(res) ? res : [])).catch((err) => props.interactionStore.notify((err as Error).message, "error"));
  }, [props.transport, props.path, snapRefA, snapRefB]);
  return (
    <Modal title={L("文件变更对比", "File Diff")} subtitle={props.path} onClose={props.close}>
      {patches.length === 0 ? <p className="hint">{L("没有可显示的变更差异。", "No file changes to display.")}</p> : patches.map((p) => (
        <div key={p.path} className="diff-block">
          <div className="slot-meta"><span>{locale === "en-US" ? p.status : formatFileStatus(p.status)}</span><span>+{p.additions}</span><span>-{p.deletions}</span></div>
          <pre>{p.patch ?? L("(变更内容未加载)", "(Diff content not loaded)")}</pre>
        </div>
      ))}
    </Modal>
  );
}
