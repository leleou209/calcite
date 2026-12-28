/**
 * U05 graph snapshot versions & branch manager views.
 * Extracted from legacy `components/Pages.tsx` (Stage 4C).
 */
import { useEffect, useMemo, useState } from "react";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { useConfirmDialog } from "../../components/ConfirmAction.tsx";
import { IconBranch, IconDiff, UiIcon } from "../../components/icons.tsx";
import { pickLocale, t, useLocale } from "../../lib/i18n.ts";
import { resolveNodeDisplayName } from "../../lib/ui-labels.ts";
import type { Branch } from "../../types.ts";
import {
  localizeBranchName,
  localizeVersionMessage,
  type PageProps,
} from "../runs/run-labels.ts";
import { exportGraphBundleToFile } from "./graph-bundle-actions.ts";

export function VersionsPage(props: PageProps & { embedded?: boolean }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const confirmDialog = useConfirmDialog();
  const [busyVersion, setBusyVersion] = useState<number | null>(null);
  const [creatingSnap, setCreatingSnap] = useState(false);
  const [exportingBundle, setExportingBundle] = useState(false);
  const currentVersion = props.server.topology?.version;
  const snapshotBusy = Boolean(props.savingSnapshot || creatingSnap);

  const handleExportActiveGraph = async (): Promise<void> => {
    const graphId = props.server.activeGraphId;
    if (!graphId || exportingBundle) return;
    setExportingBundle(true);
    try {
      await exportGraphBundleToFile({
        transport: props.transport,
        interactionStore: props.interactionStore,
        graphId,
        graphName: props.server.topology?.name ?? graphId,
        locale,
      });
    } finally {
      setExportingBundle(false);
    }
  };

  const handleSaveSnapshot = async (): Promise<void> => {
    if (snapshotBusy || !props.onSaveSnapshot || !props.server.activeGraphId) return;
    setCreatingSnap(true);
    try {
      await Promise.resolve(props.onSaveSnapshot());
    } finally {
      setCreatingSnap(false);
    }
  };

  const restore = async (version: number): Promise<void> => {
    const graphId = props.server.activeGraphId;
    if (!graphId || currentVersion === undefined) {
      props.interactionStore.notify(L("尚未加载产线，无法恢复版本", "No active pipeline loaded to restore"), "warn");
      return;
    }
    setBusyVersion(version);
    try {
      await props.transport.rpc("graph.restore_version", {
        graphId,
        baseVersion: currentVersion,
        targetVersion: version,
        idempotencyKey: `restore-${version}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        message: `恢复到 v${version}`,
      });
      props.interactionStore.pushUndoVersion(currentVersion);
      await props.onRefresh();
      props.interactionStore.setSubpage("canvas");
      props.interactionStore.notify(
        L(`已恢复到 v${version}（作为新版本保存，历史版本仍可查看）`, `Restored to v${version} (saved as a new version; full history preserved)`),
        "success",
      );
    } catch (err) {
      const e = err as { httpStatus?: number; data?: Record<string, unknown>; message?: string };
      if (e.httpStatus === 409) {
        props.interactionStore.openConflict({
          method: "graph.restore_version",
          baseVersion: currentVersion,
          currentVersion: Number(e.data?.currentVersion ?? currentVersion),
          failedOps: [{ op: "restore_version", targetVersion: version }],
          message: e.message ?? L("版本冲突：请拉取最新版后重新确认恢复", "Version conflict: refresh to the latest version before restoring"),
        });
      } else {
        props.interactionStore.notify((err as Error).message, "error");
      }
    } finally {
      setBusyVersion(null);
    }
  };

  return (
    <div className={props.embedded ? "hub-body" : "page"} data-testid="versions-page">
      {!props.embedded ? (
        <header className="page-head hub-page-head">
          <div>
            <h1>{L("版本", "Versions")}</h1>
            <p>{L("手动保存版本（Ctrl+S）会留下可回溯的历史节点；恢复会新增一个版本，历史始终可查看。", "Manual versions (Ctrl+S) create immutable checkpoints; restoring appends a new version so history is never lost.")}</p>
          </div>
          <div className="row-actions" style={{ marginTop: 0 }}>
            <button
              type="button"
              className="btn small"
              data-testid="export-graph-bundle-btn"
              disabled={exportingBundle || !props.server.activeGraphId}
              onClick={() => void handleExportActiveGraph()}
            >
              {exportingBundle ? L("导出中…", "Exporting…") : L("导出产线 (.calcite.json)", "Export Pipeline (.calcite.json)")}
            </button>
            <button
              type="button"
              className="btn small"
              data-testid="versions-goto-diff-btn"
              onClick={() => props.interactionStore.setSection("run", "diff")}
            >
              <IconDiff size={13} /> {L("前往运行对比", "Compare Runs")} <UiIcon name="chevron-right" size={11} />
            </button>
            {props.onSaveSnapshot && (
              <button
                type="button"
                className="btn primary"
                data-testid="versions-save-snapshot-btn"
                disabled={snapshotBusy || !props.server.activeGraphId}
                onClick={() => void handleSaveSnapshot()}
              >
                {snapshotBusy ? L("保存版本中…", "Saving Version…") : L("保存新版本", "Save Version")}
              </button>
            )}
          </div>
        </header>
      ) : (
        <div className="hub-subbar">
          <div className="hub-subbar-copy">
            <b>{L("当前产线：", "Active Pipeline: ")}{props.server.topology?.name ?? props.server.activeGraphId ?? L("未加载", "None")}</b>
            <span className="hint">
              {L(
                `当前版本 v${currentVersion ?? "—"}${props.hasDraftChanges ? " · 有未保存草稿改动" : " · 与最新版本一致"}；恢复历史版本会生成新版本，原记录始终保留。`,
                `Current v${currentVersion ?? "—"}${props.hasDraftChanges ? " · Unsaved draft changes" : " · Matches latest version"}. Restoring creates a new version without deleting history.`,
              )}
            </span>
          </div>
        </div>
      )}
      <table className="data-table">
        <thead>
          <tr>
            <th>{L("版本", "Version")}</th>
            <th>{L("时间", "Time")}</th>
            <th>{L("说明", "Note")}</th>
            <th>{L("操作", "Actions")}</th>
          </tr>
        </thead>
        <tbody>
          {props.server.versions.map((version) => {
            const isCurrent = currentVersion !== undefined && version.version === currentVersion;
            return (
              <tr key={version.version}>
                <td className="mono">
                  v{version.version}
                  {isCurrent ? <span className="version-badge">{L("当前", "Current")}</span> : null}
                </td>
                <td className="mono">{new Date(version.timestamp).toLocaleString(locale === "en-US" ? "en-US" : "zh-CN")}</td>
                <td>{localizeVersionMessage(version.message, locale)}</td>
                <td>
                  <button
                    className="btn small"
                    disabled={isCurrent || busyVersion !== null}
                    title={isCurrent ? L("当前已是此版本", "Already on this version") : L(`恢复到 v${version.version}`, `Restore to v${version.version}`)}
                    onClick={() =>
                      confirmDialog.ask({
                        title: L(`恢复到历史版本 v${version.version}？`, `Restore Version v${version.version}?`),
                        message: L(`将以 v${version.version} 的产线结构创建新版本并覆盖当前未保存草稿。`, `This creates a new version from v${version.version}'s pipeline structure and replaces any unsaved draft changes.`),
                        confirmLabel: L("确认恢复", "Restore"),
                        tone: "warn",
                        onConfirm: () => restore(version.version),
                      })
                    }
                  >
                    {busyVersion === version.version ? L("恢复中…", "Restoring…") : L("恢复到此版本", "Restore Version")}
                  </button>
                </td>
              </tr>
            );
          })}
          {props.server.versions.length === 0 && (
            <tr>
              <td colSpan={4} className="empty-cell">
                {L("暂无历史版本，按 Ctrl+S 或点击「保存新版本」即可保存第一个历史版本", "No versions yet. Press Ctrl+S or click \"Save Version\" to save your first checkpoint.")}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {confirmDialog.dialog}
    </div>
  );
}

/**
 * 「产线与版本 → 分支」：
 * 管理当前产线的全部实验分支 —— 一键切换分支、从当前分支新建分叉、晋升为主线、跳转运行对比。
 */
export function BranchManager(props: PageProps & { embedded?: boolean }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const confirmDialog = useConfirmDialog();
  const { server } = props;
  const activeBranchId = server.activeBranchId ?? "main";
  const branches: Branch[] = useMemo(
    () => (server.branches.length > 0 ? server.branches : [{ id: "main", name: pickLocale(locale, "主线", "main"), createdAt: 0 }]),
    [server.branches, locale],
  );
  const activeNodes = useMemo(
    () => (server.topology ? Object.values(server.topology.nodes).filter((node) => node.lifecycle === "active") : []),
    [server.topology],
  );
  const [forkName, setForkName] = useState("");
  const [forkNodeUid, setForkNodeUid] = useState<string>(() => activeNodes[0]?.uid ?? "");
  const [forkError, setForkError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (activeNodes.length === 0) {
      setForkNodeUid("");
      return;
    }
    if (!forkNodeUid || !activeNodes.some((n) => n.uid === forkNodeUid)) {
      setForkNodeUid(activeNodes[0]!.uid);
    }
  }, [activeNodes, forkNodeUid]);

  const switchBranch = async (branchId: string): Promise<void> => {
    if (!server.activeGraphId || busyId || branchId === activeBranchId) return;
    setBusyId(`switch:${branchId}`);
    try {
      if (props.onBranchChange) {
        props.onBranchChange(branchId);
      } else {
        await props.transport.rpc("branch.switch", { graphId: server.activeGraphId, branchId });
        await props.onRefresh();
      }
    } catch (err) {
      props.interactionStore.notify(L(`切换分支失败：${(err as Error).message}`, `Failed to switch branch: ${(err as Error).message}`), "error");
    } finally {
      setBusyId(null);
    }
  };

  const hasRunHistory = useMemo(
    () =>
      Object.values(server.slotMetaMap ?? {}).some((meta) => (meta?.entryCount ?? 0) > 0) ||
      Boolean(server.activeRunView?.runId),
    [server.slotMetaMap, server.activeRunView?.runId],
  );

  const createBranch = async (): Promise<void> => {
    const graphId = server.activeGraphId;
    if (!graphId || !forkNodeUid || busyId) return;
    const trimmed = forkName.trim();
    if (!trimmed) {
      setForkError("分支名称不能为空");
      return;
    }
    setForkError(null);
    setBusyId("fork");
    try {
      const created = await props.transport.rpc<Branch>("branch.fork", {
        graphId,
        fromBranchId: activeBranchId,
        atNodeUid: forkNodeUid,
        name: trimmed,
      });
      setForkName("");
      setForkError(null);
      await props.onRefresh();
      props.interactionStore.notify(L(`已新建分支「${created.name}」`, `Created branch "${created.name}"`), "success");
    } catch (err) {
      const rawMsg = (err as Error).message || "";
      const friendly = /no.*archive|entry|no.*run|422/i.test(rawMsg)
        ? L("请先在画布运行至少一次当前产线（生成上游产物快照）后再创建实验分支。", "Run this pipeline at least once on the canvas to generate upstream outputs before forking a branch.")
        : L(`新建分支失败：${rawMsg}`, `Failed to create branch: ${rawMsg}`);
      setForkError(friendly);
      props.interactionStore.notify(friendly, "error");
    } finally {
      setBusyId(null);
    }
  };

  const promoteBranch = async (branch: Branch): Promise<void> => {
    const graphId = server.activeGraphId;
    if (!graphId || busyId || branch.id === "main") return;
    setBusyId(`promote:${branch.id}`);
    try {
      await props.transport.rpc("branch.promote", {
        graphId,
        branchId: branch.id,
        applyWorkspaceSnap: true,
      });
      await props.onRefresh();
      props.interactionStore.notify(L(`已将分支「${branch.name}」晋升为主线`, `Promoted branch "${branch.name}" to main`), "success");
    } catch (err) {
      props.interactionStore.notify(L(`晋升分支失败：${(err as Error).message}`, `Failed to promote branch: ${(err as Error).message}`), "error");
    } finally {
      setBusyId(null);
    }
  };

  const activeBranchObj = branches.find((b) => b.id === activeBranchId);
  const activeBranchLabel = activeBranchObj ? localizeBranchName(activeBranchObj.name, activeBranchObj.id, locale) : activeBranchId;

  return (
    <div className={props.embedded ? "hub-body" : "page"} data-testid="branch-manager">
      {!props.embedded ? (
        <header className="page-head hub-page-head">
          <div>
            <h1>{L("分支", "Branches")}</h1>
            <p>{L("为当前产线创建实验分支、切换工作分支或将验证通过的分支晋升为主线。", "Create experiment branches, switch active branches, or promote verified branches to main.")}</p>
          </div>
          <button
            type="button"
            className="btn small"
            data-testid="branches-goto-diff-btn"
            onClick={() => props.interactionStore.setSection("run", "diff")}
          >
            <IconDiff size={13} /> {t("graphs.gotoDiffShort", locale)}
          </button>
        </header>
      ) : (
        <div className="hub-subbar" data-testid="branches-subbar">
          <div className="hub-subbar-copy">
            <b>
              {L("当前产线：", "Active Pipeline: ")}
              {server.topology?.name ?? server.activeGraphId ?? L("未加载", "None")}
              {L(` · 活跃分支：${activeBranchLabel}`, ` · Active Branch: ${activeBranchLabel}`)}
            </b>
          </div>
        </div>
      )}

      <section className="paper-panel branch-fork-panel" data-testid="branch-fork-form">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
          <span className="eyebrow" style={{ margin: 0 }}>
            {L(`从当前分支（${activeBranchLabel}）新建实验分支`, `Fork New Experiment Branch from "${activeBranchLabel}"`)}
          </span>
          <span className="hint">{L("新分支会复制当前上游产物与上下文，互不干扰。", "Forked branches isolate outputs and context from main without side effects.")}</span>
        </div>
        <div className="branch-fork-bar">
          <input
            type="text"
            className="branch-fork-input"
            data-testid="branch-fork-name-input"
            value={forkName}
            disabled={busyId !== null || !server.activeGraphId}
            placeholder={L("输入分支名称，例如 experiment-v2", "Enter branch name, e.g. experiment-v2")}
            aria-label={L("新分支名称", "New branch name")}
            onChange={(e) => {
              setForkName(e.target.value);
              if (forkError) setForkError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                e.preventDefault();
                void createBranch();
              }
            }}
          />
          <CalciteSelect
            testId="branch-fork-node-select"
            value={forkNodeUid}
            ariaLabel={L("选择分叉起点步骤", "Select fork starting step")}
            disabled={activeNodes.length === 0 || busyId !== null}
            onValueChange={setForkNodeUid}
            options={
              activeNodes.length === 0
                ? [{ value: "", label: L("当前产线暂无步骤", "No steps in active pipeline") }]
                : activeNodes.map((node) => ({
                    value: node.uid,
                    label: L(
                      `起点：${resolveNodeDisplayName(node.uid, server.topology, server.prefabs)}`,
                      `Fork at: ${resolveNodeDisplayName(node.uid, server.topology, server.prefabs)}`,
                    ),
                  }))
            }
          />
          <button
            type="button"
            className="btn small primary"
            data-testid="branch-fork-submit-btn"
            disabled={!forkName.trim() || !server.activeGraphId || !forkNodeUid || busyId !== null}
            onClick={() => void createBranch()}
          >
            <IconBranch size={13} /> {busyId === "fork" ? L("创建中…", "Creating…") : L("新建分支", "Create Branch")}
          </button>
        </div>
        {!hasRunHistory && !forkError && (
          <div className="hint" data-testid="branch-fork-run-hint" style={{ marginTop: 6 }}>
            {L("提示：该产线尚未产生运行快照；若分叉起点无历史产物，请先在画布运行一次再创建分支。", "Tip: No run outputs recorded yet. Run the pipeline once before forking if the fork point has no archived outputs.")}
          </div>
        )}
        {forkError && (
          <div className="form-error" data-testid="branch-fork-error" role="alert" style={{ marginTop: 6 }}>
            {forkError === "分支名称不能为空" ? L("分支名称不能为空", "Branch name cannot be empty") : forkError}
          </div>
        )}
      </section>

      <table className="data-table" data-testid="branch-list" style={{ marginTop: 14 }}>
        <thead>
          <tr>
            <th>{L("分支名称", "Branch")}</th>
            <th>{L("来源 / 分叉点", "Source / Fork Point")}</th>
            <th>{L("创建时间", "Created")}</th>
            <th>{L("操作", "Actions")}</th>
          </tr>
        </thead>
        <tbody>
          {branches.map((branch) => {
            const isActive = branch.id === activeBranchId;
            const isMain = branch.id === "main";
            const branchDisplayName = localizeBranchName(branch.name, branch.id, locale);
            const parentObj = branch.parentBranchId ? branches.find((b) => b.id === branch.parentBranchId) : null;
            const parentName = branch.parentBranchId
              ? parentObj
                ? localizeBranchName(parentObj.name, parentObj.id, locale)
                : branch.parentBranchId
              : null;
            const forkNodeLabel = branch.forkedAtNodeUid
              ? resolveNodeDisplayName(branch.forkedAtNodeUid, server.topology, server.prefabs)
              : null;
            return (
              <tr key={branch.id} data-testid={`branch-row-${branch.id}`}>
                <td>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <IconBranch size={13} />
                    <b>{branchDisplayName}</b>
                    {isActive && (
                      <span className="version-badge" data-testid="branch-active-badge">
                        {L("当前分支", "Active")}
                      </span>
                    )}
                    {isMain && !isActive && <span className="tag">{L("主线", "Main")}</span>}
                  </div>
                </td>
                <td className="subtle">
                  {parentName ? L(`来自 ${parentName}`, `From ${parentName}`) : isMain ? L("默认主线", "Default Main") : "—"}
                  {forkNodeLabel ? L(` · 节点「${forkNodeLabel}」`, ` · Step "${forkNodeLabel}"`) : ""}
                </td>
                <td className="mono">{branch.createdAt ? new Date(branch.createdAt).toLocaleString(locale === "en-US" ? "en-US" : "zh-CN") : "—"}</td>
                <td className="row-actions">
                  <button
                    type="button"
                    className={`btn tiny ${isActive ? "" : "primary"}`}
                    data-testid={`branch-switch-${branch.id}`}
                    disabled={isActive || busyId !== null || !server.activeGraphId}
                    onClick={() => void switchBranch(branch.id)}
                  >
                    {isActive ? L("使用中", "Active") : busyId === `switch:${branch.id}` ? L("切换中…", "Switching…") : L("切换分支", "Switch")}
                  </button>
                  {!isMain && (
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid={`branch-promote-${branch.id}`}
                      disabled={busyId !== null || !server.activeGraphId}
                      onClick={() =>
                        confirmDialog.ask({
                          title: L(`将分支「${branchDisplayName}」晋升为主线？`, `Promote Branch "${branchDisplayName}" to Main?`),
                          message: L("晋升后会把该分支的最新产物与工作区快照合并覆盖至主线，请确认已完成验收。", "Promoting merges this branch's latest artifacts and workspace snapshot onto main."),
                          confirmLabel: L("确认晋升", "Promote"),
                          tone: "danger",
                          onConfirm: () => promoteBranch(branch),
                        })
                      }
                    >
                      {busyId === `promote:${branch.id}` ? L("晋升中…", "Promoting…") : L("合并主线", "Promote")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid={`branch-compare-${branch.id}`}
                    onClick={() => props.interactionStore.setSection("run", "diff")}
                  >
                    {L("运行对比", "Compare")}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {confirmDialog.dialog}
    </div>
  );
}
