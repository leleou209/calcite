/**
 * Left-sidebar Global Search & Replace manager (`WorkspaceSearchManager`, `Ctrl+Shift+F`).
 *
 * Uses `WorkspaceIdeClient` (`/api/workspace/search` & `/api/workspace/replace`) with
 * case/regex toggles, include/exclude filters, collapsible per-file match groups,
 * click-to-line navigation, and 2-step dry-run inline confirm for Replace All.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  WorkspaceIdeClient,
  WorkspaceReplaceResponse,
  WorkspaceSearchFileGroup,
  WorkspaceSearchMatch,
  WorkspaceSearchResponse,
} from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import "../../styles/05-features/calcite-dockview.css";

export interface WorkspaceSearchManagerProps {
  client: WorkspaceIdeClient;
  onOpenFileAtLine: (path: string, line: number) => void;
  onFilesReplaced?: (result: WorkspaceReplaceResponse) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  focusNonce?: number;
}

function splitPathParts(relPath: string): { base: string; dir: string } {
  const norm = relPath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx < 0 ? { base: norm, dir: "" } : { base: norm.slice(idx + 1), dir: norm.slice(0, idx) };
}

function renderMatchExcerpt(match: WorkspaceSearchMatch) {
  const text = match.text;
  const start = Math.max(0, Math.min(text.length, match.matchStart));
  const end = Math.max(start, Math.min(text.length, match.matchEnd));
  if (end <= start) return text;
  const windowStart = Math.max(0, start - 28);
  const prefix = windowStart > 0 ? "..." : "";
  const slice = text.slice(windowStart, windowStart + 140);
  const relStart = start - windowStart;
  const relEnd = Math.min(slice.length, end - windowStart);
  return (
    <>
      {prefix}
      {slice.slice(0, relStart)}
      <span className="ide-match-hl">{slice.slice(relStart, relEnd)}</span>
      {slice.slice(relEnd)}
    </>
  );
}

export function WorkspaceSearchManager(props: WorkspaceSearchManagerProps) {
  const { client, onOpenFileAtLine, onFilesReplaced, onNotify, focusNonce = 0 } = props;
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);

  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");
  const [showReplace, setShowReplace] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [isRegex, setIsRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [includeGlob, setIncludeGlob] = useState("");
  const [excludeGlob, setExcludeGlob] = useState("");
  const [searching, setSearching] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<WorkspaceSearchResponse | null>(null);
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [replacePreview, setReplacePreview] = useState<WorkspaceReplaceResponse | null>(null);

  const queryInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (focusNonce > 0) {
      queryInputRef.current?.focus();
      queryInputRef.current?.select();
    }
  }, [focusNonce]);

  const executeSearch = useCallback(
    async (nextQuery: string) => {
      abortRef.current?.abort();
      setReplacePreview(null);
      const trimmed = nextQuery.trim();
      if (!trimmed) {
        setResult(null);
        setError(null);
        setSearching(false);
        return;
      }
      const ac = new AbortController();
      abortRef.current = ac;
      setSearching(true);
      setError(null);
      try {
        const res = await client.search(
          {
            query: trimmed,
            isRegex,
            caseSensitive,
            ...(includeGlob.trim() ? { include: includeGlob.trim() } : {}),
            ...(excludeGlob.trim() ? { exclude: excludeGlob.trim() } : {}),
            maxResults: 200,
          },
          ac.signal,
        );
        if (!ac.signal.aborted) {
          setResult(res);
          setCollapsedFiles({});
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
          setResult(null);
        }
      } finally {
        if (!ac.signal.aborted) setSearching(false);
      }
    },
    [client, isRegex, caseSensitive, includeGlob, excludeGlob],
  );

  useEffect(() => {
    const timer = setTimeout(() => { void executeSearch(query); }, 220);
    return () => clearTimeout(timer);
  }, [query, executeSearch]);

  useEffect(() => () => { abortRef.current?.abort(); }, []);

  const handleRequestReplaceAll = async () => {
    const trimmed = query.trim();
    if (!trimmed || !result || result.files.length === 0) return;
    setReplacing(true);
    setError(null);
    try {
      const preview = await client.replace({
        query: trimmed,
        replacement,
        paths: result.files.map((f) => f.path),
        isRegex,
        caseSensitive,
        dryRun: true,
      });
      setReplacePreview(preview);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReplacing(false);
    }
  };

  const handleConfirmReplaceAll = async () => {
    const trimmed = query.trim();
    if (!trimmed || !result) return;
    setReplacing(true);
    setError(null);
    try {
      const applied = await client.replace({
        query: trimmed,
        replacement,
        paths: result.files.map((f) => f.path),
        isRegex,
        caseSensitive,
        dryRun: false,
      });
      setReplacePreview(null);
      onFilesReplaced?.(applied);
      onNotify?.(
        L(
          `已在 ${applied.filesChanged} 个文件中完成 ${applied.totalReplacements} 处替换`,
          `Replaced ${applied.totalReplacements} match(es) across ${applied.filesChanged} file(s)`,
        ),
        "success",
      );
      await executeSearch(trimmed);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReplacing(false);
    }
  };

  return (
    <section className="ide-sidebar-pane" data-testid="ide-search-pane" aria-label={L("工作区全局搜索", "Workspace Search")}>
      <header className="ide-sidebar-head">
        <span className="ide-sidebar-title">
          <UiIcon name="search" size={14} />
          <span>{L("全局搜索", "Search")}</span>
        </span>
        <div className="ide-editor-toolbar">
          <button
            type="button"
            className={`ide-icon-btn${showReplace ? " active" : ""}`}
            data-testid="ide-search-toggle-replace"
            title={L("展开/收起替换", "Toggle Replace")}
            onClick={() => setShowReplace((v) => !v)}
          >
            <UiIcon name="edit" size={13} />
          </button>
          <button
            type="button"
            className={`ide-icon-btn${showFilters ? " active" : ""}`}
            data-testid="ide-search-filters-toggle"
            title={L("包含/排除路径过滤", "Include / Exclude Filters")}
            onClick={() => setShowFilters((v) => !v)}
          >
            <UiIcon name="filter" size={13} />
          </button>
        </div>
      </header>

      <div className="ide-sidebar-controls">
        <div className="ide-input-row">
          <input
            ref={queryInputRef}
            type="text"
            className="ide-text-input"
            data-testid="ide-search-query"
            value={query}
            onChange={(ev) => setQuery(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === "Enter" && !ev.nativeEvent.isComposing && ev.keyCode !== 229) {
                ev.preventDefault();
                void executeSearch(query);
              }
            }}
            placeholder={L("搜索工作区文本...", "Search workspace...")}
          />
          <button
            type="button"
            className={`ide-toggle-pill${caseSensitive ? " active" : ""}`}
            data-testid="ide-search-case-toggle"
            title={L("区分大小写", "Match Case")}
            onClick={() => setCaseSensitive((v) => !v)}
          >
            Aa
          </button>
          <button
            type="button"
            className={`ide-toggle-pill${isRegex ? " active" : ""}`}
            data-testid="ide-search-regex-toggle"
            title={L("正则表达式", "Regular Expression")}
            onClick={() => setIsRegex((v) => !v)}
          >
            .*
          </button>
        </div>

        {showReplace && (
          <div className="ide-input-row">
            <input
              type="text"
              className="ide-text-input"
              data-testid="ide-replace-input"
              value={replacement}
              onChange={(ev) => setReplacement(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key === "Enter" && !ev.nativeEvent.isComposing && ev.keyCode !== 229) {
                  ev.preventDefault();
                  void handleRequestReplaceAll();
                }
              }}
              placeholder={L("替换为...", "Replace with...")}
            />
            <button
              type="button"
              className="ide-btn-chip accent"
              data-testid="ide-replace-all-btn"
              disabled={replacing || !result || result.totalMatches === 0}
              onClick={() => { void handleRequestReplaceAll(); }}
            >
              {L("全部替换", "Replace All")}
            </button>
          </div>
        )}

        {replacePreview && (
          <div className="ide-inline-confirm-bar" data-testid="ide-replace-confirm-bar">
            <span>
              {L(
                `将在 ${replacePreview.filesChanged} 个文件中替换 ${replacePreview.totalReplacements} 处？`,
                `Replace ${replacePreview.totalReplacements} match(es) in ${replacePreview.filesChanged} file(s)?`,
              )}
            </span>
            <div className="ide-editor-toolbar">
              <button
                type="button"
                className="ide-btn-chip solid"
                data-testid="ide-replace-confirm-yes"
                disabled={replacing}
                onClick={() => { void handleConfirmReplaceAll(); }}
              >
                {L("确认", "Confirm")}
              </button>
              <button type="button" className="ide-btn-chip" data-testid="ide-replace-confirm-cancel" onClick={() => setReplacePreview(null)}>
                {L("取消", "Cancel")}
              </button>
            </div>
          </div>
        )}

        {showFilters && (
          <>
            <input
              type="text"
              className="ide-text-input"
              data-testid="ide-search-include"
              value={includeGlob}
              onChange={(ev) => setIncludeGlob(ev.target.value)}
              placeholder={L("包含路径（如 src/, *.ts）", "Files to include (e.g. src/, *.ts)")}
            />
            <input
              type="text"
              className="ide-text-input"
              data-testid="ide-search-exclude"
              value={excludeGlob}
              onChange={(ev) => setExcludeGlob(ev.target.value)}
              placeholder={L("排除路径（如 dist/, *.test.ts）", "Files to exclude (e.g. dist/, *.test.ts)")}
            />
          </>
        )}
      </div>

      {error && (
        <div className="ide-error-strip" data-testid="ide-search-error">
          <UiIcon name="alert-circle" size={13} />
          <span>{error}</span>
        </div>
      )}

      <div className="ide-sidebar-body" data-testid="ide-search-results">
        {searching ? (
          <div className="ide-sidebar-meta">{L("正在搜索...", "Searching...")}</div>
        ) : !query.trim() ? (
          <div className="ide-sidebar-meta">{L("输入关键词按回车开始全工作区检索。", "Type a query to search across workspace files.")}</div>
        ) : result && result.files.length === 0 ? (
          <div className="ide-sidebar-meta" data-testid="ide-search-empty">
            {L(`未找到匹配项（已检索 ${result.filesSearched} 个文件）`, `No matches found (${result.filesSearched} files searched)`)}
          </div>
        ) : result ? (
          <>
            <div className="ide-sidebar-meta" data-testid="ide-search-summary">
              {L(
                `${result.totalMatches} 处匹配 · ${result.files.length} 个文件${result.truncated ? "（已截断）" : ""}`,
                `${result.totalMatches} match(es) in ${result.files.length} file(s)${result.truncated ? " (truncated)" : ""}`,
              )}
            </div>
            {result.files.map((group: WorkspaceSearchFileGroup) => {
              const collapsed = Boolean(collapsedFiles[group.path]);
              const { base, dir } = splitPathParts(group.path);
              return (
                <div key={group.path} data-testid="ide-search-file-group">
                  <button
                    type="button"
                    className="ide-group-head"
                    onClick={() => setCollapsedFiles((prev) => ({ ...prev, [group.path]: !prev[group.path] }))}
                    title={group.path}
                  >
                    <span className="ide-group-head-left">
                      <UiIcon name={collapsed ? "chevron-right" : "chevron-down"} size={12} />
                      <UiIcon name="file-text" size={12} />
                      <span>{base}</span>
                      {dir && <span className="ide-group-file-dir">{dir}</span>}
                    </span>
                    <span className="ide-count-pill">{group.matches.length}</span>
                  </button>
                  {!collapsed &&
                    group.matches.map((m, idx) => (
                      <button
                        key={`${group.path}:${m.line}:${m.column}:${idx}`}
                        type="button"
                        className="ide-match-row"
                        data-testid="ide-search-match-item"
                        onClick={() => onOpenFileAtLine(group.path, m.line)}
                      >
                        <span className="ide-match-line">{m.line}</span>
                        <span className="ide-match-text">{renderMatchExcerpt(m)}</span>
                      </button>
                    ))}
                </div>
              );
            })}
          </>
        ) : null}
      </div>
    </section>
  );
}
