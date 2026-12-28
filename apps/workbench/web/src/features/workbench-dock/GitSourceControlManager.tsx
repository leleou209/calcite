/**
 * Left-sidebar Git Source Control & Agent Worktree Review manager (`GitSourceControlManager`, `Ctrl+Shift+G`).
 *
 * Uses `WorkspaceIdeClient` (`/api/workspace/git/*`) with branch/ahead/behind pill,
 * local-only IME-safe `Ctrl+Enter` commit, Staged/Changes/Untracked sections with inline
 * Stage/Unstage/2-step Discard/Open Diff, plus Agent Worktree Review jump.
 */
import { useCallback, useEffect, useState } from "react";
import type {
  WorkspaceGitFileChange,
  WorkspaceGitStatusResponse,
  WorkspaceIdeClient,
} from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import { dispatchAssistantPrompt } from "../editor-kernels/editor-ai-events.ts";
import { editorBufferStore } from "./editor-buffer-store.ts";
import { GitExtendedPanels, type GitPanelTab } from "./GitExtendedTabs.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import "../../styles/05-features/calcite-dockview.css";

export interface GitSourceControlManagerProps {
  client: WorkspaceIdeClient;
  onOpenDiff: (path: string, staged: boolean) => void;
  onOpenFile?: (path: string) => void;
  worktreeReviewCount?: number;
  onOpenWorktreeReview?: () => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  onChangedCountChange?: (count: number) => void;
  refreshNonce?: number;
}

function splitNameAndDir(relPath: string): { base: string; dir: string } {
  const norm = relPath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx < 0 ? { base: norm, dir: "" } : { base: norm.slice(idx + 1), dir: norm.slice(0, idx) };
}

function badgeToneClass(status: string): string {
  const code = status.trim().toUpperCase()[0] ?? "M";
  if (code === "A" || code === "?") return "is-a";
  if (code === "D") return "is-d";
  return "is-m";
}

function badgeLabel(status: string, untracked = false): string {
  if (untracked) return "U";
  const trimmed = status.trim().toUpperCase();
  return !trimmed || trimmed === "??" ? "U" : trimmed[0] ?? "M";
}

export function GitSourceControlManager(props: GitSourceControlManagerProps) {
  const {
    client,
    onOpenDiff,
    onOpenFile,
    worktreeReviewCount = 0,
    onOpenWorktreeReview,
    onNotify,
    onChangedCountChange,
    refreshNonce = 0,
  } = props;
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);

  const [status, setStatus] = useState<WorkspaceGitStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [commitMessage, setCommitMessage] = useState("");
  const [gitTab, setGitTab] = useState<GitPanelTab>("changes");
  const [collapsed, setCollapsed] = useState({ staged: false, unstaged: false, untracked: false });
  const [confirmDiscard, setConfirmDiscard] = useState<{ path: string; untracked: boolean } | null>(null);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await client.gitStatus();
      setStatus(next);
      onChangedCountChange?.(next.staged.length + next.unstaged.length + next.untracked.length);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, onChangedCountChange]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus, refreshNonce]);

  const runMutation = async (fn: () => Promise<void>, successMsg?: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      if (successMsg) onNotify?.(successMsg, "success");
      await loadStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      onNotify?.(msg, "error");
    } finally {
      setBusy(false);
    }
  };

  const handleCommit = async () => {
    const msg = commitMessage.trim();
    if (!msg || !status || status.staged.length === 0) return;
    await runMutation(async () => {
      await client.gitCommit(msg);
      setCommitMessage("");
    }, L("已在本地提交更改", "Committed changes locally"));
  };

  const totalChanges = (status?.staged.length ?? 0) + (status?.unstaged.length ?? 0) + (status?.untracked.length ?? 0);

  const renderFileRow = (item: WorkspaceGitFileChange, section: "staged" | "unstaged" | "untracked") => {
    const { base, dir } = splitNameAndDir(item.path);
    const isStaged = section === "staged";
    const isUntracked = section === "untracked";
    const isConfirming = confirmDiscard?.path === item.path && confirmDiscard.untracked === isUntracked;
    return (
      <div key={`${section}:${item.path}`} className="ide-git-file-row" data-testid={`ide-git-file-${section}`}>
        <button type="button" className="ide-git-file-btn" title={item.path} onClick={() => onOpenDiff(item.path, isStaged)}>
          <span className={`ide-git-status-badge ${badgeToneClass(item.status)}`}>{badgeLabel(item.status, isUntracked)}</span>
          <span className="ide-tab-title">{base}</span>
          {dir && <span className="ide-group-file-dir">{dir}</span>}
        </button>

        <div className="ide-git-row-actions">
          {onOpenFile && (
            <button type="button" className="ide-icon-btn" title={L("打开源码", "Open File")} onClick={() => onOpenFile(item.path)}>
              <UiIcon name="code" size={12} />
            </button>
          )}
          {isStaged ? (
            <button
              type="button"
              className="ide-icon-btn"
              data-testid="ide-git-unstage-btn"
              disabled={busy}
              title={L("取消暂存", "Unstage")}
              onClick={() => { void runMutation(async () => { await client.gitUnstage({ paths: [item.path] }); }); }}
            >
              <UiIcon name="minus" size={12} />
            </button>
          ) : (
            <>
              <button
                type="button"
                className="ide-icon-btn"
                data-testid="ide-git-stage-btn"
                disabled={busy}
                title={L("暂存", "Stage")}
                onClick={() => { void runMutation(async () => { await client.gitStage({ paths: [item.path] }); }); }}
              >
                <UiIcon name="plus" size={12} />
              </button>
              {isConfirming ? (
                <>
                  <button
                    type="button"
                    className="ide-icon-btn danger"
                    data-testid="ide-git-discard-confirm"
                    disabled={busy}
                    title={L("确认还原", "Confirm Discard")}
                    aria-label={L("确认还原", "Confirm Discard")}
                    onClick={() => {
                      setConfirmDiscard(null);
                      void runMutation(
                        async () => {
                          await client.gitDiscard({ path: item.path, ...(isUntracked ? { deleteUntracked: true } : {}) });
                          editorBufferStore.notifyFilesChanged([item.path]);
                        },
                        L(`已还原 ${base}`, `Discarded ${base}`),
                      );
                    }}
                  >
                    <UiIcon name="check" size={12} />
                  </button>
                  <button type="button" className="ide-icon-btn" title={L("取消", "Cancel")} aria-label={L("取消", "Cancel")} onClick={() => setConfirmDiscard(null)}>
                    <UiIcon name="close" size={12} />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="ide-icon-btn danger"
                  data-testid="ide-git-discard-btn"
                  disabled={busy}
                  title={isUntracked ? L("删除未跟踪文件", "Delete Untracked") : L("还原更改", "Discard Changes")}
                  onClick={() => setConfirmDiscard({ path: item.path, untracked: isUntracked })}
                >
                  <UiIcon name={isUntracked ? "trash" : "rotate-ccw"} size={12} />
                </button>
              )}
            </>
          )}
        </div>
      </div>
    );
  };

  return (
    <section className="ide-sidebar-pane" data-testid="ide-git-pane" aria-label={L("源代码管理", "Source Control")}>
      <header className="ide-sidebar-head">
        <span className="ide-sidebar-title">
          <UiIcon name="git-branch" size={14} />
          <span>{L("源代码管理", "Source Control")}</span>
        </span>
        <div className="ide-editor-toolbar">
          {status?.isGitRepo && status.branch && (
            <span className="ide-git-branch-pill" data-testid="ide-git-branch">
              <span>{status.branch}</span>
              {(status.ahead > 0 || status.behind > 0) && <span>+{status.ahead}/-{status.behind}</span>}
            </span>
          )}
          <button
            type="button"
            className="ide-icon-btn"
            data-testid="ide-git-refresh"
            disabled={loading || busy}
            title={L("刷新 Git 状态", "Refresh Git Status")}
            onClick={() => { void loadStatus(); }}
          >
            <UiIcon name="refresh" size={13} />
          </button>
        </div>
      </header>

      {onOpenWorktreeReview && (worktreeReviewCount > 0 || status?.isGitRepo) && (
        <div className="ide-worktree-banner" data-testid="ide-git-worktree-jump">
          <span>
            {worktreeReviewCount > 0
              ? L(`Agent 隔离分支待验收：${worktreeReviewCount} 项`, `Agent Worktrees Pending: ${worktreeReviewCount}`)
              : L("查看 Agent 隔离工作树验收", "Inspect Agent Worktree Reviews")}
          </span>
          <button type="button" className="ide-btn-chip accent" data-testid="ide-git-worktree-jump-btn" onClick={onOpenWorktreeReview}>
            <UiIcon name="git-merge" size={12} />
            <span>{L("前往", "Review")}</span>
          </button>
        </div>
      )}

      {error && (
        <div className="ide-error-strip" data-testid="ide-git-error">
          <UiIcon name="alert-circle" size={13} />
          <span>{error}</span>
        </div>
      )}

      {loading && !status ? (
        <div className="ide-sidebar-meta">{L("正在读取 Git 状态...", "Loading Git status...")}</div>
      ) : !status?.isGitRepo ? (
        <div className="ide-empty-state" data-testid="ide-git-not-repo">
          <div className="ide-empty-icon"><UiIcon name="git-branch" size={18} /></div>
          <h4 className="ide-empty-title">{L("当前目录未初始化 Git", "Not a Git Repository")}</h4>
          <p className="ide-empty-desc">
            {L("初始化 Git 仓库后即可在此查看更改、并排 Diff 与本地提交。", "Initialize Git in this workspace to view diffs, stage changes, and commit locally.")}
          </p>
        </div>
      ) : (
        <>
          <div className="ide-editor-toolbar" data-testid="ide-git-subtabs" style={{ padding: "6px 10px 0", borderBottom: "1px solid var(--border)" }}>
            {(
              [
                { id: "changes", label: L(`更改 (${totalChanges})`, `Changes (${totalChanges})`) },
                { id: "branches", label: L("分支", "Branches") },
                { id: "log", label: L("历史", "Log") },
                { id: "stash", label: L("贮藏", "Stash") },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                className={`ide-btn-chip${gitTab === t.id ? " accent" : ""}`}
                data-testid={`ide-git-tab-${t.id}`}
                onClick={() => setGitTab(t.id)}
              >
                <span>{t.label}</span>
              </button>
            ))}
          </div>

          {gitTab !== "changes" ? (
            <GitExtendedPanels
              tab={gitTab}
              client={client}
              busy={busy}
              L={L}
              onNotify={onNotify}
              onMutated={loadStatus}
            />
          ) : (
            <>
          <div className="ide-sidebar-controls">
            <textarea
              className="ide-textarea"
              data-testid="ide-git-commit-input"
              value={commitMessage}
              onChange={(ev) => setCommitMessage(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey) && !ev.nativeEvent.isComposing && ev.keyCode !== 229) {
                  ev.preventDefault();
                  void handleCommit();
                }
              }}
              placeholder={L("提交说明（Ctrl+Enter 本地提交）", "Commit message (Ctrl+Enter to commit locally)")}
            />
            <button
              type="button"
              className="ide-btn-chip solid"
              data-testid="ide-git-commit-btn"
              disabled={busy || !commitMessage.trim() || status.staged.length === 0}
              onClick={() => { void handleCommit(); }}
            >
              <UiIcon name="check" size={12} />
              <span>{L(`本地提交 (${status.staged.length} 已暂存)`, `Commit Locally (${status.staged.length} staged)`)}</span>
            </button>
            {totalChanges > 0 && (
              <div className="ide-editor-toolbar" style={{ marginTop: 4 }}>
                <button
                  type="button"
                  className="ide-btn-chip accent"
                  data-testid="ide-git-ai-commit-btn"
                  onClick={() => {
                    const files = [...status.staged, ...status.unstaged, ...status.untracked].slice(0, 15).map((f) => f.path).join(", ");
                    dispatchAssistantPrompt(L(`请查看当前 Git 变更文件（${files}）的 Diff，生成一条简明规范的 Conventional Commit 提交说明。`, `Inspect the current Git changes (${files}) and draft a concise Conventional Commit message.`));
                  }}
                >
                  <UiIcon name="sparkles" size={11} />
                  <span>{L("AI 写提交说明", "AI Commit Msg")}</span>
                </button>
                <button
                  type="button"
                  className="ide-btn-chip"
                  data-testid="ide-git-ai-review-btn"
                  onClick={() => {
                    const files = [...status.staged, ...status.unstaged].slice(0, 15).map((f) => f.path).join(", ");
                    dispatchAssistantPrompt(L(`请审查当前工作区 Git 改动（${files || "全部变更"}），重点排查 Bug、边界情况和代码风格问题。`, `Review the current workspace Git diff (${files || "all changes"}) for bugs, edge cases, and regressions.`));
                  }}
                >
                  <UiIcon name="eye" size={11} />
                  <span>{L("AI 审查改动", "AI Review")}</span>
                </button>
              </div>
            )}
          </div>

          <div className="ide-sidebar-body">
            {totalChanges === 0 ? (
              <div className="ide-sidebar-meta" data-testid="ide-git-clean">{L("工作区干净，暂无未提交改动。", "Working tree clean.")}</div>
            ) : (
              <>
                <div data-testid="ide-git-section-staged">
                  <div className="ide-group-head">
                    <button type="button" className="ide-git-file-btn" onClick={() => setCollapsed((c) => ({ ...c, staged: !c.staged }))}>
                      <UiIcon name={collapsed.staged ? "chevron-right" : "chevron-down"} size={12} />
                      <span>{L("已暂存更改", "Staged Changes")}</span>
                    </button>
                    <div className="ide-git-row-actions">
                      {status.staged.length > 0 && (
                        <button
                          type="button"
                          className="ide-icon-btn"
                          data-testid="ide-git-unstage-all"
                          disabled={busy}
                          title={L("全部取消暂存", "Unstage All")}
                          aria-label={L("全部取消暂存", "Unstage All")}
                          onClick={() => { void runMutation(async () => { await client.gitUnstage({ all: true }); }); }}
                        >
                          <UiIcon name="minus" size={12} />
                        </button>
                      )}
                      <span className="ide-count-pill">{status.staged.length}</span>
                    </div>
                  </div>
                  {!collapsed.staged && status.staged.map((item) => renderFileRow(item, "staged"))}
                </div>

                <div data-testid="ide-git-section-unstaged">
                  <div className="ide-group-head">
                    <button type="button" className="ide-git-file-btn" onClick={() => setCollapsed((c) => ({ ...c, unstaged: !c.unstaged }))}>
                      <UiIcon name={collapsed.unstaged ? "chevron-right" : "chevron-down"} size={12} />
                      <span>{L("工作区更改", "Changes")}</span>
                    </button>
                    <div className="ide-git-row-actions">
                      {status.unstaged.length > 0 && (
                        <button
                          type="button"
                          className="ide-icon-btn"
                          data-testid="ide-git-stage-all"
                          disabled={busy}
                          title={L("全部暂存", "Stage All")}
                          aria-label={L("全部暂存", "Stage All")}
                          onClick={() => { void runMutation(async () => { await client.gitStage({ paths: status.unstaged.map((u) => u.path) }); }); }}
                        >
                          <UiIcon name="plus" size={12} />
                        </button>
                      )}
                      <span className="ide-count-pill">{status.unstaged.length}</span>
                    </div>
                  </div>
                  {!collapsed.unstaged && status.unstaged.map((item) => renderFileRow(item, "unstaged"))}
                </div>

                <div data-testid="ide-git-section-untracked">
                  <div className="ide-group-head">
                    <button type="button" className="ide-git-file-btn" onClick={() => setCollapsed((c) => ({ ...c, untracked: !c.untracked }))}>
                      <UiIcon name={collapsed.untracked ? "chevron-right" : "chevron-down"} size={12} />
                      <span>{L("未跟踪文件", "Untracked")}</span>
                    </button>
                    <div className="ide-git-row-actions">
                      {status.untracked.length > 0 && (
                        <button
                          type="button"
                          className="ide-icon-btn"
                          data-testid="ide-git-stage-untracked"
                          disabled={busy}
                          title={L("暂存全部未跟踪文件", "Stage All Untracked")}
                          aria-label={L("暂存全部未跟踪文件", "Stage All Untracked")}
                          onClick={() => { void runMutation(async () => { await client.gitStage({ paths: status.untracked.map((u) => u.path) }); }); }}
                        >
                          <UiIcon name="plus" size={12} />
                        </button>
                      )}
                      <span className="ide-count-pill">{status.untracked.length}</span>
                    </div>
                  </div>
                  {!collapsed.untracked && status.untracked.map((item) => renderFileRow(item, "untracked"))}
                </div>
              </>
            )}
          </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
