/**
 * Unified Calcite Side-by-Side & Unified Diff Document Handler (`builtin:diff-viewer`).
 *
 * Powered by the offline VS Code Monaco Diff Editor kernel (`MonacoDiffMount`) with syntax highlighting,
 * collapsible unchanged regions (`hideUnchangedRegions`), and full Git/Worktree stage/unstage/discard controls.
 */
import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import type { WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { workbenchContextBus } from "../../shell/workbench-context-bus.ts";
import { computeDiffSummary, computeSideBySideDiff } from "./line-diff.ts";
import "../../styles/05-features/calcite-dockview.css";

const LazyMonacoDiffMount = lazy(() =>
  import("../editor-kernels/MonacoDiffMount.tsx").then((m) => ({ default: m.MonacoDiffMount })),
);

export interface DiffDocumentSurfaceProps {
  path: string;
  title?: string;
  staged?: boolean;
  diffSource?: "git" | "worktree";
  suppressContextPublish?: boolean;
  orderId?: string;
  branchName?: string;
  original?: string;
  modified?: string;
  isBinary?: boolean;
  additions?: number;
  deletions?: number;
  client?: WorkspaceIdeClient;
  initialMode?: "split" | "unified";
  onStage?: (path: string) => void | Promise<void>;
  onUnstage?: (path: string) => void | Promise<void>;
  onDiscard?: (path: string) => void | Promise<void>;
  onOpenFile?: (path: string, line?: number) => void;
  onClose?: () => void;
}

export function DiffDocumentSurface(props: DiffDocumentSurfaceProps) {
  const {
    path, title, staged = false, diffSource = "git", orderId, branchName, client,
    initialMode = "split", onStage, onUnstage, onDiscard, onOpenFile, onClose,
  } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const [mode, setMode] = useState<"split" | "unified">(initialMode);
  const [changesOnly, setChangesOnly] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasInlineData = props.original !== undefined && props.modified !== undefined;
  const [loaded, setLoaded] = useState<{ original: string; modified: string; isBinary: boolean; additions?: number; deletions?: number } | null>(
    hasInlineData ? { original: props.original!, modified: props.modified!, isBinary: Boolean(props.isBinary), additions: props.additions, deletions: props.deletions } : null,
  );
  const [loading, setLoading] = useState(!hasInlineData);

  useEffect(() => {
    if (props.original !== undefined && props.modified !== undefined) {
      setLoaded({ original: props.original, modified: props.modified, isBinary: Boolean(props.isBinary), additions: props.additions, deletions: props.deletions });
      setLoading(false);
      setError(null);
      return;
    }
    if (!client) { setLoading(false); return; }
    let cancelled = false;
    setLoading(true);
    setError(null);
    client
      .gitDiff(path, staged)
      .then((res) => {
        if (cancelled) return;
        setLoaded({ original: res.original, modified: res.modified, isBinary: res.isBinary, additions: res.additions, deletions: res.deletions });
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [client, path, staged, props.original, props.modified, props.isBinary, props.additions, props.deletions]);

  const original = loaded?.original ?? "";
  const modified = loaded?.modified ?? "";

  useEffect(() => {
    if (!path || props.suppressContextPublish) return;
    workbenchContextBus.publish({
      uri: `diff://${path.replace(/^\/+/, "")}`,
      surfaceId: "surface:diff-viewer",
      filePath: path,
      languageId: "diff",
    });
  }, [path, props.suppressContextPublish]);
  const isBinary = loaded?.isBinary ?? false;
  const summary = useMemo(() => (isBinary ? { additions: 0, deletions: 0 } : computeDiffSummary(computeSideBySideDiff(original, modified))), [isBinary, original, modified]);
  const additions = loaded?.additions ?? summary.additions;
  const deletions = loaded?.deletions ?? summary.deletions;
  const hasTextChanges = summary.additions > 0 || summary.deletions > 0 || original !== modified;

  const runAction = async (fn: (() => void | Promise<void>) | undefined) => {
    if (!fn) return;
    setBusyAction(true);
    try { await fn(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusyAction(false); }
  };

  return (
    <section className="ide-diff-pane" data-testid="ide-diff-view" data-diff-mode={mode} data-diff-source={diffSource} aria-label={L("文件差异对比", "File Diff Viewer")}>
      <header className="ide-diff-header">
        <div className="ide-diff-title-group">
          <UiIcon name={diffSource === "worktree" ? "git-merge" : "git-branch"} size={14} />
          <span className="ide-diff-path" title={path}>{title || path}</span>
          <span className="ide-tab-badge">
            {diffSource === "worktree" ? (orderId ? `Worktree · ${orderId}` : branchName || "Worktree") : staged ? L("已暂存", "Staged") : L("工作区改动", "Working Tree")}
          </span>
          <span className="ide-diff-stat-add" data-testid="ide-diff-additions">+{additions}</span>
          <span className="ide-diff-stat-del" data-testid="ide-diff-deletions">-{deletions}</span>
        </div>

        <div className="ide-editor-toolbar">
          <button type="button" className={`ide-btn-chip${mode === "split" ? " accent" : ""}`} data-testid="ide-diff-mode-split" onClick={() => setMode("split")}>
            <UiIcon name="split" size={12} /><span>{L("并排", "Split")}</span>
          </button>
          <button type="button" className={`ide-btn-chip${mode === "unified" ? " accent" : ""}`} data-testid="ide-diff-mode-unified" onClick={() => setMode("unified")}>
            <UiIcon name="layers" size={12} /><span>{L("统一", "Unified")}</span>
          </button>
          <button type="button" className={`ide-btn-chip${changesOnly ? " accent" : ""}`} data-testid="ide-diff-collapse-toggle" onClick={() => setChangesOnly((v) => !v)}>
            <UiIcon name="filter" size={12} /><span>{L("仅改动", "Changes")}</span>
          </button>
          {onOpenFile && (
            <button type="button" className="ide-btn-chip" data-testid="ide-diff-open-file" onClick={() => onOpenFile(path)}>
              <UiIcon name="code" size={12} /><span>{L("打开源码", "Open File")}</span>
            </button>
          )}
          {diffSource === "git" && staged && onUnstage && (
            <button type="button" className="ide-btn-chip" data-testid="ide-diff-unstage" disabled={busyAction} onClick={() => { void runAction(() => onUnstage(path)); }}>
              <UiIcon name="minus" size={12} /><span>{L("取消暂存", "Unstage")}</span>
            </button>
          )}
          {diffSource === "git" && !staged && onStage && (
            <button type="button" className="ide-btn-chip accent" data-testid="ide-diff-stage" disabled={busyAction} onClick={() => { void runAction(() => onStage(path)); }}>
              <UiIcon name="plus" size={12} /><span>{L("暂存", "Stage")}</span>
            </button>
          )}
          {diffSource === "git" && !staged && onDiscard && !confirmDiscard && (
            <button type="button" className="ide-btn-chip danger" data-testid="ide-diff-discard" disabled={busyAction} onClick={() => setConfirmDiscard(true)}>
              <UiIcon name="rotate-ccw" size={12} /><span>{L("还原", "Discard")}</span>
            </button>
          )}
          {diffSource === "git" && !staged && onDiscard && confirmDiscard && (
            <span className="ide-editor-toolbar" data-testid="ide-diff-discard-confirm">
              <button type="button" className="ide-btn-chip danger" data-testid="ide-diff-discard-confirm-yes" disabled={busyAction} onClick={() => { setConfirmDiscard(false); void runAction(() => onDiscard(path)); }}>
                <UiIcon name="check" size={12} /><span>{L("确认还原", "Confirm")}</span>
              </button>
              <button type="button" className="ide-btn-chip" onClick={() => setConfirmDiscard(false)}>
                <span>{L("取消", "Cancel")}</span>
              </button>
            </span>
          )}
          {onClose && (
            <button type="button" className="ide-icon-btn" data-testid="ide-diff-close" onClick={onClose}>
              <UiIcon name="close" size={13} />
            </button>
          )}
        </div>
      </header>

      {error && (
        <div className="ide-error-strip" data-testid="ide-diff-error">
          <UiIcon name="alert-circle" size={13} /><span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="ide-empty-state" data-testid="ide-diff-loading">
          <UiIcon name="refresh" size={20} />
          <p className="ide-empty-desc">{L("正在计算差异...", "Computing diff...")}</p>
        </div>
      ) : isBinary ? (
        <div className="ide-empty-state" data-testid="ide-diff-binary">
          <div className="ide-empty-icon"><UiIcon name="file" size={20} /></div>
          <h4 className="ide-empty-title">{L("二进制文件无法展示文本差异", "Binary file diff unavailable")}</h4>
        </div>
      ) : !hasTextChanges ? (
        <div className="ide-empty-state" data-testid="ide-diff-empty">
          <div className="ide-empty-icon"><UiIcon name="check-circle" size={20} /></div>
          <h4 className="ide-empty-title">{L("当前无文本差异", "No textual differences")}</h4>
        </div>
      ) : (
        <Suspense fallback={<div className="ide-empty-state"><UiIcon name="refresh" size={16} /><p className="ide-empty-desc">{L("正在加载 Monaco Diff 内核…", "Loading Monaco Diff…")}</p></div>}>
          <LazyMonacoDiffMount path={path} original={original} modified={modified} mode={mode} changesOnly={changesOnly} />
        </Suspense>
      )}
    </section>
  );
}
