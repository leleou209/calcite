import { useState } from "react";
import type { Topology } from "../../types.ts";
import { useInteraction } from "../../store/hooks.ts";
import { applyOpsToTopology } from "../../lib/graph-ops.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { Modal, type ModalHostProps } from "./ModalFrame.tsx";

export function ConflictModal(props: ModalHostProps) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const inter = useInteraction(props.interactionStore);
  const [pulled, setPulled] = useState<{ version: number; ok: boolean; diagnostics: Array<{ code: string; severity: string; message: string }> } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!inter.conflict) return null;
  const conflict = inter.conflict;
  const graphId = props.server.activeGraphId ?? "";

  const pullLatest = async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const raw = await props.transport.rpc<unknown>("graph.load", { graphId });
      const graph = (raw && typeof raw === "object" && "graph" in raw ? (raw as { graph: Record<string, unknown> }).graph : raw) as Record<string, unknown>;
      if (!graph || typeof graph.id !== "string") throw new Error(L("最新图加载失败", "Failed to load latest graph"));
      const preview = applyOpsToTopology(graph as unknown as Topology, conflict.failedOps, Object.values(props.server.prefabs));
      const validation = await props.transport.rpc<{ ok?: boolean; diagnostics?: Array<{ code: string; severity: string; message: string }> }>("graph.validate", { graph: preview }).catch(() => null);
      setPulled({
        version: typeof graph.version === "number" ? graph.version : conflict.currentVersion,
        ok: validation?.ok !== false && !(validation?.diagnostics ?? []).some((d) => d.severity === "error"),
        diagnostics: validation?.diagnostics ?? [],
      });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const confirmCommit = async (): Promise<void> => {
    if (!pulled) return;
    setLoading(true);
    setError(null);
    try {
      if (conflict.method === "graph.restore_version") {
        const targetVersion = Number((conflict.failedOps[0] as { targetVersion?: number } | undefined)?.targetVersion ?? conflict.baseVersion);
        await props.transport.rpc("graph.restore_version", {
          graphId,
          baseVersion: pulled.version,
          targetVersion,
          idempotencyKey: `restore-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          message: `恢复到 v${targetVersion}`,
        });
        await props.onRefresh();
        props.interactionStore.resolveConflict("pull");
        props.interactionStore.notify(L(`已在最新版上恢复至 v${targetVersion}`, `Restored v${targetVersion} on top of latest`), "success");
        return;
      }
      await props.transport.rpc("graph.apply", {
        graphId,
        baseVersion: pulled.version,
        idempotencyKey: `conflict-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        commitMode: "draft",
        ops: conflict.failedOps,
      });
      await props.onRefresh();
      props.interactionStore.resolveConflict("pull");
      props.interactionStore.notify(L("已在最新版上重新校验并提交本地修改", "Re-validated and committed local changes on latest version"), "success");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal
      title={L("版本冲突", "Version Conflict")}
      subtitle={L("为避免静默覆盖：先拉取最新版本 → 检查流程 → 人工确认保存。", "To prevent silent overwrites: pull latest → validate → confirm save.")}
      onClose={() => props.interactionStore.resolveConflict("discard")}
      footer={<>
        <button className="btn ghost" onClick={() => { props.interactionStore.resolveConflict("discard"); props.interactionStore.notify(L("已放弃本地未保存的修改", "Discarded unsaved local changes")); }}>{L("放弃本地修改", "Discard Local")}</button>
        {!pulled ? (
          <button className="btn primary" disabled={loading} onClick={() => void pullLatest()}>{loading ? L("拉取中…", "Pulling…") : L("拉取最新版本并检查流程", "Pull Latest & Validate")}</button>
        ) : (
          <button className="btn primary" disabled={loading} onClick={() => void confirmCommit()}>{loading ? L("保存中…", "Saving…") : L("确认保存修改", "Confirm Save")}</button>
        )}
      </>}
    >
      <div className="conflict-grid">
        <div><span className="eyebrow">{L("当前编辑版本", "Editing Version")}</span><b>v{conflict.baseVersion}</b></div>
        <div><span className="eyebrow">{L("最新版本", "Latest Version")}</span><b>v{conflict.currentVersion}</b></div>
        <div><span className="eyebrow">{L("未生效的修改", "Pending Changes")}</span><b>{conflict.failedOps.length}</b></div>
      </div>
      <p>{conflict.message ?? L("另一窗口、命令行或 AI 助手已更新了当前流程。", "Another window, CLI, or AI Assistant updated this graph.")}</p>
      {error && <p className="warn-text">{error}</p>}
      {!pulled && <p className="hint">{L("未生效的修改不会被丢弃；拉取最新版本后会自动检查流程是否冲突。", "Pending changes are kept safe; pulling latest will automatically check for conflicts.")}</p>}
      {pulled && (
        <section className="conflict-result">
          <span className="eyebrow">{L(`最新版本 v${pulled.version} · ${pulled.ok ? "检查通过" : "存在冲突"}`, `Latest v${pulled.version} · ${pulled.ok ? "Validation Passed" : "Conflicts Found"}`)}</span>
          {pulled.diagnostics.length === 0 ? (
            <p className="hint">{L("未生效的修改在最新版本上检查通过，可以确认保存。", "Pending changes validated cleanly on the latest version. Safe to save.")}</p>
          ) : (
            <ul className="diagnostic-list">
              {pulled.diagnostics.map((d, i) => (
                <li key={`${d.code}-${i}`} className={d.severity}>{d.message}</li>
              ))}
            </ul>
          )}
          {!pulled.ok && <p className="warn-text">{L("存在错误：需先修正未生效的修改或放弃本地改动，系统不会自动重新同步最新版本。", "Validation errors found: resolve pending changes or discard local edits before saving.")}</p>}
        </section>
      )}
    </Modal>
  );
}
