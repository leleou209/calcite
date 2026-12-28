/**
 * Wave 6 · W6-6 项目管理弹窗（暖纸明镜风格）。
 *
 * 两个页签，回答用户最关心的两件事：
 * 1. 「项目工作区切换」——方解石当前到底在你电脑的哪个真实文件夹里干活？
 *    支持切换 / 打开本地目录 / 新建（自动创建 + 初始化 Git）/ 从列表移除（绝不删磁盘文件）。
 * 2. 「项目环境 · environment.md」——已拆至 `./ProjectEnvironmentTab.tsx`（满足 `AG-06`）。
 */
import { useCallback, useEffect, useState, type CSSProperties } from "react";
import type {
  DaemonTransport,
  ProjectListResult,
  ProjectSummary,
} from "../api/transport.ts";
import { activeProjectOf } from "../api/transport.ts";
import { getDesktopBridge, pickLocalDirectory } from "../lib/desktop-bridge.ts";
import { errorText } from "../features/resources/resource-tree-state.ts";
import { useConfirmDialog } from "./ConfirmAction.tsx";
import { IconClose } from "./icons.tsx";
import { pickLocale, useLocale, type LocaleId } from "../lib/i18n.ts";
import {
  ENVIRONMENT_MD_TEMPLATE,
  ProjectEnvironmentTab,
} from "./ProjectEnvironmentTab.tsx";
import "../styles/05-features/graph-management-hub.css";

export { ENVIRONMENT_MD_TEMPLATE };
export type ProjectModalTab = "workspace" | "environment";

export interface ProjectModalProps {
  transport: DaemonTransport;
  project: ProjectListResult;
  graphCount?: number;
  customPrefabCount?: number;
  initialTab?: ProjectModalTab;
  onClose: () => void;
  /** 项目被打开 / 切换后由 App 重新拉取项目列表并热加载新图。 */
  onProjectChanged: () => Promise<void> | void;
  /** 仅移除历史非活跃项目时只刷新项目列表，绝不重载当前工作区图与触发空图引导。 */
  onProjectListRefresh?: () => Promise<void> | void;
  onNotify?: (text: string, tone?: "info" | "success" | "warn" | "error") => void;
}

const panelStyle: CSSProperties = {
  border: "1px solid var(--border)",
  borderRadius: 12,
  background: "var(--surface-2)",
  padding: "11px 14px",
  display: "grid",
  gap: 8,
  minWidth: 0,
};

const monoStyle: CSSProperties = {
  fontFamily: "var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
  fontSize: 12,
  wordBreak: "break-all",
  color: "var(--text-1)",
};

const rowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  flexWrap: "wrap",
};

const textInputStyle: CSSProperties = {
  width: "100%",
  border: "1px solid var(--border)",
  borderRadius: 9,
  background: "var(--surface-1)",
  color: "var(--text-1)",
  padding: "8px 11px",
  fontSize: 12.5,
  lineHeight: 1.4,
  outline: "none",
};

interface GitBadge {
  label: string;
  fg: string;
  bg: string;
  border: string;
}

function gitBadge(project: ProjectSummary | null, locale: LocaleId): GitBadge {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  if (!project) {
    return { label: L("未登记", "Unregistered"), fg: "var(--text-2)", bg: "var(--surface-1)", border: "var(--border)" };
  }
  if (!project.git) {
    return { label: L("非 Git 目录", "Not a Git Repo"), fg: "var(--text-2)", bg: "var(--surface-1)", border: "var(--border)" };
  }
  const branch = project.gitBranch ?? "git";
  return project.gitDirty
    ? {
        label: L(`${branch} · 有未提交改动`, `${branch} · Uncommitted changes`),
        fg: "color-mix(in srgb, var(--warn-ink) 78%, var(--text-1))",
        bg: "color-mix(in srgb, var(--yellow) 14%, var(--surface-1))",
        border: "color-mix(in srgb, var(--yellow) 45%, var(--border))",
      }
    : {
        label: L(`${branch} · 工作区干净`, `${branch} · Clean`),
        fg: "color-mix(in srgb, var(--green) 72%, var(--text-1))",
        bg: "color-mix(in srgb, var(--green) 14%, var(--surface-1))",
        border: "color-mix(in srgb, var(--green) 45%, var(--border))",
      };
}

function GitChip(props: { project: ProjectSummary | null; locale: LocaleId }) {
  const badge = gitBadge(props.project, props.locale);
  return (
    <span
      data-testid="project-git-badge"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        fontSize: 11,
        fontWeight: 600,
        color: badge.fg,
        background: badge.bg,
        border: `1px solid ${badge.border}`,
        borderRadius: 999,
        padding: "2px 9px",
        whiteSpace: "nowrap",
      }}
    >
      <i style={{ width: 6, height: 6, borderRadius: "50%", background: badge.fg }} />
      {badge.label}
    </span>
  );
}

export function ProjectModal(props: ProjectModalProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const confirm = useConfirmDialog();
  const [tab, setTab] = useState<ProjectModalTab>(props.initialTab ?? "workspace");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formMode, setFormMode] = useState<"create" | "open">("create");
  const [parentDirDraft, setParentDirDraft] = useState(() => {
    const cur = props.project.activeWorkspaceDir || "";
    const normalized = cur.replace(/[\\/]+$/, "");
    const sepIdx = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
    return sepIdx > 2 ? normalized.slice(0, sepIdx) : "";
  });
  const [folderNameDraft, setFolderNameDraft] = useState("");
  const [pathDraft, setPathDraft] = useState("");
  const [nameDraft, setNameDraft] = useState("");
  const [createIfMissing, setCreateIfMissing] = useState(false);
  const [initGit, setInitGit] = useState(true);

  const active = activeProjectOf(props.project);
  const desktopBridge = getDesktopBridge();

  const browseLocalDirectory = async (): Promise<void> => {
    const picked = await pickLocalDirectory({
      title: formMode === "create"
        ? L("选择新项目所在的父文件夹", "Select parent folder for new project")
        : L("选择方解石项目目录", "Select Calcite project directory"),
    });
    if (!picked) return;
    if (formMode === "create") {
      setParentDirDraft(picked);
    } else {
      setPathDraft(picked);
      if (!nameDraft.trim()) {
        const base = picked.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop();
        if (base) setNameDraft(base);
      }
    }
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !confirm.request) props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirm.request, props.onClose]);

  const refreshAfterChange = async (message: string): Promise<void> => {
    await props.onProjectChanged();
    props.onNotify?.(message, "success");
  };

  const switchTo = async (projectId: string): Promise<void> => {
    if (projectId === props.project.activeProjectId) return;
    setBusy(projectId);
    setError(null);
    try {
      await props.transport.rpc("project.switch", { projectId });
      await refreshAfterChange(L("已切换项目：产线与预制件、分支与运行历史已全量刷新", "Switched project: pipelines, prefabs, branches, and run history reloaded"));
      props.onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const removeProject = async (projectId: string): Promise<void> => {
    setBusy(projectId);
    setError(null);
    try {
      await props.transport.rpc("project.remove", { projectId });
      if (props.onProjectListRefresh) await props.onProjectListRefresh();
      else await props.onProjectChanged();
      props.onNotify?.(L("已从列表移除（磁盘文件保持原样，绝不删除）", "Removed from list (disk files untouched)"), "info");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const computedCreatePath =
    parentDirDraft.trim() && folderNameDraft.trim()
      ? `${parentDirDraft.trim().replace(/[\\/]+$/, "")}/${folderNameDraft.trim().replace(/^[\\/]+/, "")}`
      : pathDraft.trim();

  const openProject = async (): Promise<void> => {
    const targetPath = formMode === "create" ? computedCreatePath : pathDraft.trim();
    if (!targetPath) {
      setError(formMode === "create"
        ? L("请先选择父目录并填写新工作目录名称", "Select a parent directory and enter a new folder name")
        : L("请填写要打开的本地目录完整路径", "Enter the full local folder path to open"));
      return;
    }
    setBusy("open");
    setError(null);
    try {
      await props.transport.rpc("project.open", {
        path: targetPath,
        ...(nameDraft.trim()
          ? { name: nameDraft.trim() }
          : formMode === "create" && folderNameDraft.trim()
            ? { name: folderNameDraft.trim() }
            : {}),
        createIfMissing: formMode === "create" ? true : createIfMissing,
        initGit,
      });
      setPathDraft("");
      setFolderNameDraft("");
      setNameDraft("");
      await refreshAfterChange(formMode === "create"
        ? L("已新建项目并切换进入", "Created and opened new project")
        : L("已打开并切换到该本地目录，产线与预制件及运行历史已重新加载", "Opened project; pipelines, prefabs, and run history reloaded"));
      props.onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const pruneHistory = async (): Promise<void> => {
    setBusy("prune");
    setError(null);
    try {
      const res = await props.transport.rpc<{ removed: number }>("project.prune", {});
      if (props.onProjectListRefresh) await props.onProjectListRefresh();
      else await props.onProjectChanged();
      props.onNotify?.(
        L(`已清理 ${res.removed} 条临时/失效历史记录（磁盘文件未动）`, `Cleaned ${res.removed} stale/temp entries (disk files untouched)`),
        "info",
      );
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const projectCount = props.project.projects.length;

  return (
    <div
      className="modal-layer modal-backdrop"
      data-testid="project-modal"
      role="presentation"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <div className="modal" role="dialog" aria-modal="true" aria-label={L("项目", "Projects")} style={{ width: "min(780px, 96vw)" }}>
        <header className="modal-head">
          <div>
            <span className="eyebrow">CALCITE / PROJECTS</span>
            <h2>{L("项目", "Projects")}</h2>
          </div>
          <button className="icon-btn" onClick={props.onClose} aria-label={L("关闭项目管理", "Close Projects")}>
            <IconClose size={15} />
          </button>
        </header>

        <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="seg-control" role="tablist" aria-label={L("项目管理页签", "Project Manager Tabs")}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "workspace"}
              data-testid="project-tab-workspace"
              className={`seg-btn ${tab === "workspace" ? "active" : ""}`}
              onClick={() => { setTab("workspace"); setError(null); }}
            >
              {L("项目切换", "Switch Project")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "environment"}
              data-testid="project-tab-environment"
              className={`seg-btn ${tab === "environment" ? "active" : ""}`}
              onClick={() => { setTab("environment"); setError(null); }}
            >
              {L("项目环境 · environment.md", "Environment Doc · environment.md")}
            </button>
          </div>

          {error && (
            <div
              role="alert"
              data-testid="project-modal-error"
              style={{
                border: "1px solid color-mix(in srgb, var(--red) 45%, var(--border))",
                background: "color-mix(in srgb, var(--red) 12%, var(--surface-1))",
                color: "var(--text-1)",
                borderRadius: 10,
                padding: "9px 12px",
                fontSize: 12,
              }}
            >
              {error}
            </div>
          )}

          {tab === "workspace" ? (
            <>
              <section style={{ ...panelStyle, borderTop: "2px solid var(--border-strong)" }} data-testid="project-active-card">
                <div style={{ ...rowStyle, justifyContent: "space-between" }}>
                  <span className="eyebrow">{L("CURRENT PROJECT · 当前活跃项目", "CURRENT PROJECT")}</span>
                  <GitChip project={active} locale={locale} />
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <b style={{ fontSize: 17, letterSpacing: "-0.02em" }}>{active?.name ?? L("尚未登记项目", "No Active Project")}</b>
                  {(typeof props.graphCount === "number" || typeof props.customPrefabCount === "number") && (
                    <span className="project-meta-pill" data-testid="project-active-counts">
                      {L(
                        `${props.graphCount ?? 0} 条产线 · ${props.customPrefabCount ?? 0} 个项目预制件`,
                        `${props.graphCount ?? 0} pipelines · ${props.customPrefabCount ?? 0} project prefabs`,
                      )}
                    </span>
                  )}
                  <span style={{ fontSize: 11, color: "var(--text-2)" }}>
                    {projectCount > 0 ? L(`已登记 ${projectCount} 个项目`, `${projectCount} registered`) : L("老 Daemon 或空项目", "Empty project")}
                  </span>
                </div>
                <div data-testid="project-active-path" style={monoStyle}>
                  {props.project.activeWorkspaceDir || active?.path || L("（尚未连接到任何本地目录）", "(Not connected to a local folder)")}
                </div>
              </section>

              <section style={{ ...panelStyle, borderTop: "2px solid var(--yellow)" }} data-testid="project-open-form">
                <div style={{ ...rowStyle, justifyContent: "space-between" }}>
                  <span className="eyebrow">{L("NEW / OPEN PROJECT · 新建项目或打开已有目录", "NEW / OPEN PROJECT")}</span>
                  <div style={{ display: "inline-flex", gap: 4 }}>
                    <button type="button" className={`btn tiny ${formMode === "create" ? "primary" : ""}`} data-testid="project-mode-create" onClick={() => { setFormMode("create"); setError(null); }}>
                      {L("+ 新建项目", "+ New Project")}
                    </button>
                    <button type="button" className={`btn tiny ${formMode === "open" ? "primary" : ""}`} data-testid="project-mode-open" onClick={() => { setFormMode("open"); setCreateIfMissing(false); setError(null); }}>
                      {L("打开已有目录", "Open Folder")}
                    </button>
                  </div>
                </div>

                {formMode === "create" ? (
                  <>
                    <label style={{ display: "grid", gap: 5, fontSize: 11.5 }}>
                      {L("父目录（新文件夹将创建在这里）", "Parent Directory (new folder will be created here)")}
                      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                        <input className="mono" data-testid="project-create-parent" value={parentDirDraft} onChange={(e) => setParentDirDraft(e.target.value)} placeholder={L("例如 C:/Users/me/projects", "e.g. C:/Users/me/projects")} spellCheck={false} autoComplete="off" style={{ ...textInputStyle, flex: "1 1 240px", minWidth: 0 }} />
                        {desktopBridge && (
                          <button type="button" className="btn small" data-testid="project-browse-dir" onClick={() => void browseLocalDirectory()}>
                            {L("选择父目录…", "Browse Parent…")}
                          </button>
                        )}
                      </div>
                    </label>
                    <label style={{ display: "grid", gap: 5, fontSize: 11.5 }}>
                      {L("新项目目录名称", "New Project Folder Name")}
                      <input data-testid="project-create-folder-name" value={folderNameDraft} onChange={(e) => setFolderNameDraft(e.target.value)} placeholder={L("例如 my-ai-project", "e.g. my-ai-project")} autoComplete="off" style={textInputStyle} />
                    </label>
                    {computedCreatePath && (
                      <div className="mono" style={{ fontSize: 11, color: "var(--text-2)", background: "var(--surface-1)", padding: "5px 8px", borderRadius: 7 }}>
                        {L(`将创建并打开：${computedCreatePath}`, `Will create & open: ${computedCreatePath}`)}
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <label style={{ display: "grid", gap: 5, fontSize: 11.5 }}>
                      {L("本地目录完整路径", "Full Local Directory Path")}
                      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                        <input className="mono" data-testid="project-open-path" value={pathDraft} onChange={(e) => setPathDraft(e.target.value)} placeholder={L("例如 C:/Users/me/projects/my-app 或 /home/me/my-app", "e.g. C:/Users/me/my-app or /home/me/my-app")} spellCheck={false} autoComplete="off" style={{ ...textInputStyle, flex: "1 1 260px", minWidth: 0 }} />
                        {desktopBridge ? (
                          <button type="button" className="btn small" data-testid="project-browse-dir" onClick={() => void browseLocalDirectory()}>
                            {L("浏览本地文件夹…", "Open Folder…")}
                          </button>
                        ) : parentDirDraft ? (
                          <button type="button" className="btn small" onClick={() => setPathDraft(`${parentDirDraft.replace(/[\\/]+$/, "")}/`)} title={L("填入当前项目的上级文件夹路径作为起点", "Fill parent directory as starting path")}>
                            {L("填入上级路径", "Use Parent Path")}
                          </button>
                        ) : null}
                      </div>
                    </label>
                    <label style={{ display: "grid", gap: 5, fontSize: 11.5 }}>
                      {L("项目名称（可选，默认取文件夹名）", "Project Name (optional, defaults to folder name)")}
                      <input data-testid="project-open-name" value={nameDraft} onChange={(e) => setNameDraft(e.target.value)} placeholder="my-app" autoComplete="off" style={textInputStyle} />
                    </label>
                  </>
                )}

                <div style={{ ...rowStyle, gap: 16, fontSize: 11.5 }}>
                  {formMode === "open" && (
                    <label style={{ ...rowStyle, gap: 6, cursor: "pointer" }}>
                      <input type="checkbox" data-testid="project-open-create" checked={createIfMissing} onChange={(e) => setCreateIfMissing(e.target.checked)} />
                      {L("目录不存在时自动创建", "Create folder if missing")}
                    </label>
                  )}
                  <label style={{ ...rowStyle, gap: 6, cursor: "pointer" }}>
                    <input type="checkbox" data-testid="project-open-git" checked={initGit} onChange={(e) => setInitGit(e.target.checked)} />
                    {L("自动初始化 Git", "Initialize Git repo")}
                  </label>
                </div>
                <div style={{ ...rowStyle, justifyContent: "flex-end" }}>
                  <button type="button" className="btn primary" data-testid="project-open-submit" disabled={busy !== null || !(formMode === "create" ? computedCreatePath : pathDraft.trim())} onClick={() => void openProject()}>
                    {busy === "open" ? L("创建/打开中…", "Opening…") : formMode === "create" ? L("新建项目并进入", "Create & Open Project") : L("打开并切换", "Open & Switch")}
                  </button>
                </div>
              </section>

              <section style={{ display: "grid", gap: 8 }} data-testid="project-list">
                <div style={{ ...rowStyle, justifyContent: "space-between" }}>
                  <span className="eyebrow">{L(`ALL PROJECTS · 全部已登记项目 (${projectCount})`, `ALL PROJECTS (${projectCount})`)}</span>
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid="project-prune-btn"
                    disabled={busy !== null}
                    title={L("一键清理已失效或位于系统 Temp 目录的历史记录（绝不删磁盘）", "Remove missing or temp-folder entries from history (never deletes disk files)")}
                    onClick={() => {
                      confirm.ask({
                        title: L("清理失效项目记录？", "Prune Stale Entries?"),
                        message: L("将自动移除所有目录已不存在或位于系统临时目录的项目历史记录，磁盘上的真实文件不会被删除。", "Removes history entries whose directories no longer exist or live in system temp folders. Disk files are never deleted."),
                        confirmLabel: L("确认清理", "Prune"),
                        tone: "warn",
                        onConfirm: () => pruneHistory(),
                      });
                    }}
                  >
                    {busy === "prune" ? L("清理中…", "Pruning…") : L("清理临时/失效记录", "Prune Stale Entries")}
                  </button>
                </div>
                {props.project.projects.length === 0 && (
                  <div style={{ ...panelStyle, color: "var(--text-2)", fontSize: 12 }}>
                    {L("还没有登记任何项目。用上方表单新建或打开一个本地目录即可开始。", "No projects registered yet. Create or open a local folder above to get started.")}
                  </div>
                )}
                {props.project.projects.map((project) => {
                  const isActive = project.projectId === props.project.activeProjectId;
                  return (
                    <div
                      key={project.projectId}
                      data-testid="project-list-item"
                      style={{
                        ...panelStyle,
                        padding: "10px 12px",
                        gap: 8,
                        borderColor: isActive ? "var(--border-strong)" : "var(--border)",
                        background: isActive ? "var(--surface-1)" : "var(--surface-2)",
                      }}
                    >
                      <div style={{ ...rowStyle, justifyContent: "space-between" }}>
                        <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
                          <b style={{ fontSize: 13 }}>
                            {project.name}
                            {isActive && (
                              <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 700, color: "color-mix(in srgb, var(--green) 72%, var(--text-1))", background: "color-mix(in srgb, var(--green) 14%, var(--surface-1))", border: "1px solid color-mix(in srgb, var(--green) 45%, var(--border))", borderRadius: 999, padding: "1px 7px" }}>
                                {L("当前活跃", "Active")}
                              </span>
                            )}
                          </b>
                          <span style={{ ...monoStyle, fontSize: 11, color: "var(--text-2)" }}>{project.path}</span>
                        </div>
                        <GitChip project={project} locale={locale} />
                      </div>
                      <div style={{ ...rowStyle, justifyContent: "flex-end" }}>
                        <button type="button" className="btn small primary" data-testid={`project-switch-${project.projectId}`} disabled={isActive || busy !== null} onClick={() => void switchTo(project.projectId)}>
                          {busy === project.projectId ? L("切换中…", "Switching…") : isActive ? L("正在使用", "In Use") : L("切换", "Switch")}
                        </button>
                        <button
                          type="button"
                          className="btn small"
                          data-testid={`project-remove-${project.projectId}`}
                          disabled={isActive || busy !== null}
                          title={isActive ? L("当前活跃项目不可移除，请先切换到其他项目", "Switch to another workspace before removing the active one") : L("仅从历史列表移除，绝不删除磁盘文件", "Remove from history only; never deletes disk files")}
                          onClick={() => {
                            confirm.ask({
                              title: L("移除项目记录？", "Remove Project Entry?"),
                              message: L(`确认将项目「${project.name}」从历史列表中移除？此操作仅清理记录，绝不会删除磁盘上的任何文件。`, `Remove "${project.name}" from the project list? This only clears the history entry and never deletes disk files.`),
                              detail: project.path,
                              confirmLabel: L("确认移除", "Remove"),
                              tone: "danger",
                              onConfirm: () => removeProject(project.projectId),
                            });
                          }}
                        >
                          {L("从列表移除", "Remove")}
                        </button>
                      </div>
                    </div>
                  );
                })}
                <p style={{ margin: 0, fontSize: 11, color: "var(--text-2)" }}>
                  {locale === "en-US" ? (
                    <>Note: "Remove" and "Prune Stale Entries" only clean the history list and <b>never delete any files on disk</b>.</>
                  ) : (
                    <>提示：「从列表移除」与「清理临时/失效记录」只清理历史清单，<b>绝不删除你磁盘上的任何文件</b>。</>
                  )}
                </p>
              </section>
            </>
          ) : (
            <ProjectEnvironmentTab
              transport={props.transport}
              activeProject={active}
              activeProjectId={props.project.activeProjectId}
              locale={locale}
              confirm={confirm}
              onCloseModal={props.onClose}
              onNotify={props.onNotify}
            />
          )}
        </div>

        <footer className="modal-foot" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn small" style={{ whiteSpace: "nowrap", flexShrink: 0 }} onClick={props.onClose}>
            {L("关闭", "Close")}
          </button>
        </footer>
      </div>
      {confirm.dialog}
    </div>
  );
}
