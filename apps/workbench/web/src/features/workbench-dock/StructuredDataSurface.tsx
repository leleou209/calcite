/**
 * Rich Lazy Structured Data Surface (`StructuredDataSurface`).
 *
 * Supports `.json`, `.jsonc`, `.yaml`, `.yml`, and `.toml` with Source / Tree / Split modes,
 * live syntax validity status, JSON Format/Minify, Calcite Smart Profile banners, and
 * collapsible tree inspection with click-to-copy JSONPath (`$.foo.bar`).
 */
import { useMemo, useState, type ReactNode } from "react";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { RICH_PREVIEW_MAX_BYTES } from "../../lib/large-file-guard.ts";
import type { PersistedDocViewState } from "../../lib/workbench-tab-persistence.ts";
import { CodeDocumentSurface, type CodeDocumentSurfaceProps } from "./CodeDocumentSurface.tsx";
import {
  detectStructuredFormat,
  detectStructuredProfile,
  formatStructuredJson,
  parseStructuredDocument,
} from "./document-format-parsers.ts";
import { RichDiskConflictBanner } from "./RichDiskConflictBanner.tsx";
import { useRichDocumentSurface } from "./useRichDocumentSurface.ts";
import "../../styles/05-features/document-surfaces.css";

export type StructuredViewMode = "split" | "tree" | "source";

export interface StructuredDataSurfaceProps extends CodeDocumentSurfaceProps {
  initialView?: StructuredViewMode;
  persistedView?: PersistedDocViewState;
  onPersistedViewChange?: (patch: Partial<PersistedDocViewState>) => void;
}

function resolveSdViewMode(raw: string | undefined, fallback: StructuredViewMode): StructuredViewMode {
  return raw === "split" || raw === "tree" || raw === "source" ? raw : fallback;
}

const MAX_RENDERED_NODES = 600;

function formatJsonPath(parent: string, key: string | number): string {
  if (typeof key === "number") return `${parent}[${key}]`;
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

function matchesSearchFilter(key: string, val: unknown, queryLower: string, depth = 0): boolean {
  if (!queryLower) return true;
  if (key.toLowerCase().includes(queryLower)) return true;
  if (val === null || typeof val !== "object") return String(val).toLowerCase().includes(queryLower);
  if (depth >= 6) return false;
  if (Array.isArray(val)) return val.some((item, idx) => matchesSearchFilter(String(idx), item, queryLower, depth + 1));
  return Object.entries(val as Record<string, unknown>).some(([k, v]) => matchesSearchFilter(k, v, queryLower, depth + 1));
}

function copyTextSafe(text: string): void {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch((err) => {
      console.debug("[StructuredDataSurface] clipboard write skipped:", err);
    });
  }
}

export function StructuredDataSurface(props: StructuredDataSurfaceProps) {
  const { initialView = "tree", persistedView, onPersistedViewChange, ...codeProps } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const format = useMemo(() => detectStructuredFormat(codeProps.path), [codeProps.path]);
  const canFormatJson = format === "json" || format === "jsonc";
  const fileName = codeProps.path.replace(/\\/g, "/").split("/").pop() || codeProps.path;

  const [mode, setModeState] = useState<StructuredViewMode>(() => resolveSdViewMode(persistedView?.viewMode, initialView));
  const {
    surfaceRef, liveContent, liveContentRef, syncState, dirty, diskConflict, saving,
    handleContentChange, handleDirtyChange, pushRichContent, resolveDiskConflict, handleSave: handleSaveTree,
  } = useRichDocumentSurface({
    codeProps,
    saveSuccessMessage: L("已保存结构化文档", "Saved structured document"),
  });
  const [treeQuery, setTreeQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [defaultExpandedDepth, setDefaultExpandedDepth] = useState<number>(() =>
    typeof persistedView?.expandedDepth === "number" && persistedView.expandedDepth >= 0
      ? Math.min(16, Math.floor(persistedView.expandedDepth))
      : 2,
  );

  const setMode = (next: StructuredViewMode) => {
    setModeState(next);
    onPersistedViewChange?.({ viewMode: next });
  };

  const tooLargeForPreview = liveContent.length > RICH_PREVIEW_MAX_BYTES;
  const parsed = useMemo(
    () => (tooLargeForPreview ? { ok: false as const, error: "" } : parseStructuredDocument(liveContent, format)),
    [liveContent, format, tooLargeForPreview],
  );
  const profile = useMemo(
    () => (parsed.ok ? detectStructuredProfile(fileName, parsed.value) : null),
    [fileName, parsed],
  );

  const applyJsonTransform = (kind: "pretty" | "minify") => {
    const res = formatStructuredJson(liveContentRef.current, kind, format === "jsonc");
    if (!res.ok) { codeProps.onNotify?.(L(`无法格式化：${res.error}`, `Format failed: ${res.error}`), "warn"); return; }
    if (res.text === liveContentRef.current) { codeProps.onNotify?.(L("已是目标格式", "Already in target format"), "info"); return; }
    pushRichContent(res.text);
    codeProps.onNotify?.(kind === "pretty" ? L("已格式化 JSON", "Formatted JSON") : L("已压缩 JSON", "Minified JSON"), "info");
  };

  const handleCopyPath = (jsonPath: string) => {
    copyTextSafe(jsonPath);
    codeProps.onNotify?.(L(`已复制路径 ${jsonPath}`, `Copied ${jsonPath}`), "info");
  };

  const togglePath = (jsonPath: string, currentlyOpen: boolean) => {
    setCollapsed((prev) => ({ ...prev, [jsonPath]: currentlyOpen }));
  };

  const queryLower = treeQuery.trim().toLowerCase();

  const renderTree = (value: unknown): ReactNode => {
    let rendered = 0;

    const walk = (label: string | number | null, val: unknown, jsonPath: string, depth: number): ReactNode => {
      if (rendered >= MAX_RENDERED_NODES) return null;
      if (label !== null && queryLower && !matchesSearchFilter(String(label), val, queryLower)) return null;
      rendered++;

      const isObj = val !== null && typeof val === "object";
      const isArr = Array.isArray(val);
      const entries: Array<[string | number, unknown]> = isObj
        ? isArr
          ? (val as unknown[]).map((v, i) => [i, v])
          : Object.entries(val as Record<string, unknown>)
        : [];
      const isOpen =
        collapsed[jsonPath] !== undefined
          ? !collapsed[jsonPath]
          : Boolean(queryLower) || depth < defaultExpandedDepth;

      return (
        <div key={jsonPath}>
          <div
            className="doc-sd-row"
            style={{ paddingLeft: `${6 + depth * 14}px` }}
            title={L(`点击复制 JSONPath: ${jsonPath}`, `Click to copy JSONPath: ${jsonPath}`)}
            onClick={() => handleCopyPath(jsonPath)}
          >
            {isObj && entries.length > 0 ? (
              <button
                type="button"
                className="doc-sd-toggle"
                aria-label={isOpen ? L("折叠节点", "Collapse node") : L("展开节点", "Expand node")}
                onClick={(e) => {
                  e.stopPropagation();
                  togglePath(jsonPath, isOpen);
                }}
              >
                <UiIcon name={isOpen ? "chevron-down" : "chevron-right"} size={10} />
              </button>
            ) : (
              <span className="doc-sd-toggle" />
            )}

            {label !== null && (
              <>
                <span className="doc-sd-key">{typeof label === "number" ? `[${label}]` : label}</span>
                <span className="doc-sd-meta">:</span>
              </>
            )}

            {!isObj ? (
              val === null ? (
                <span className="doc-sd-val-null">null</span>
              ) : typeof val === "string" ? (
                <span className="doc-sd-val-str">{JSON.stringify(val)}</span>
              ) : typeof val === "number" ? (
                <span className="doc-sd-val-num">{String(val)}</span>
              ) : (
                <span className="doc-sd-val-bool">{String(val)}</span>
              )
            ) : (
              <span className="doc-sd-meta">
                {isArr ? `[${entries.length} ${L("项", "items")}]` : `{${entries.length} ${L("键", "keys")}}`}
              </span>
            )}
          </div>

          {isObj && isOpen && entries.map(([k, child]) => walk(k, child, formatJsonPath(jsonPath, k), depth + 1))}
        </div>
      );
    };

    const treeNode = walk(null, value, "$", 0);
    return (
      <>
        {treeNode}
        {rendered >= MAX_RENDERED_NODES && (
          <div className="doc-sd-meta" style={{ padding: "8px 10px" }}>
            {L(`仅展示前 ${MAX_RENDERED_NODES} 个节点，可用上方搜索快速筛选`, `Showing first ${MAX_RENDERED_NODES} nodes; filter above to narrow down`)}
          </div>
        )}
      </>
    );
  };

  return (
    <div ref={surfaceRef} className="doc-surface doc-sd-surface" data-testid="structured-data-surface" data-sd-view={mode} data-sd-format={format}>
      <div className="doc-toolbar">
        <div className="doc-toolbar-group">
          <div className="doc-segmented" role="group" aria-label={L("结构化视图模式", "Structured View Mode")}>
            <button
              type="button"
              className={`doc-seg-btn${mode === "tree" ? " is-active" : ""}`}
              data-testid="sd-mode-tree"
              aria-pressed={mode === "tree"}
              onClick={() => setMode("tree")}
            >
              <UiIcon name="braces" size={12} />
              <span>{L("结构树", "Tree")}</span>
            </button>
            <button
              type="button"
              className={`doc-seg-btn${mode === "source" ? " is-active" : ""}`}
              data-testid="sd-mode-source"
              aria-pressed={mode === "source"}
              onClick={() => setMode("source")}
            >
              <UiIcon name="code" size={12} />
              <span>{L("源码", "Source")}</span>
            </button>
          </div>

          <span
            className={`doc-pill ${parsed.ok ? "is-ok" : "is-err"}`}
            data-testid="sd-parse-status"
            data-valid={parsed.ok ? "true" : "false"}
          >
            <UiIcon name={parsed.ok ? "check-circle" : "alert-circle"} size={11} />
            {parsed.ok
              ? L(`有效 · ${parsed.nodeCount} 节点`, `Valid · ${parsed.nodeCount} nodes`)
              : L(
                  `语法错误${parsed.line ? ` (L${parsed.line})` : ""}`,
                  `Parse error${parsed.line ? ` (Ln ${parsed.line})` : ""}`,
                )}
          </span>
        </div>

        <div className="doc-toolbar-group">
          {mode === "tree" && !codeProps.readonly && (
            <button type="button" className={`ide-btn-chip${dirty ? " solid" : ""}`} data-testid="sd-save-btn" disabled={!dirty || saving} onClick={() => { void handleSaveTree(); }}>
              <UiIcon name="save" size={11} /><span>{saving ? L("保存中...", "Saving...") : dirty ? L("保存 (Ctrl+S)", "Save (Ctrl+S)") : L("已保存", "Saved")}</span>
            </button>
          )}
          {canFormatJson && !codeProps.readonly && (
            <>
              <button type="button" className="ide-btn-chip" data-testid="sd-format-btn" onClick={() => applyJsonTransform("pretty")}><UiIcon name="sparkles" size={11} /><span>{L("格式化", "Format")}</span></button>
              <button type="button" className="ide-btn-chip" data-testid="sd-minify-btn" onClick={() => applyJsonTransform("minify")}><span>{L("压缩", "Minify")}</span></button>
            </>
          )}
          {mode !== "source" && (
            <>
              <input
                type="text"
                className="doc-input"
                data-testid="sd-tree-search"
                value={treeQuery}
                placeholder={L("筛选键或值...", "Filter keys or values...")}
                onChange={(e) => setTreeQuery(e.target.value)}
              />
              <button
                type="button"
                className="ide-btn-chip"
                onClick={() => {
                  setCollapsed({});
                  const nextDepth = defaultExpandedDepth >= 6 ? 1 : 6;
                  setDefaultExpandedDepth(nextDepth);
                  onPersistedViewChange?.({ expandedDepth: nextDepth });
                }}
              >
                <span>{defaultExpandedDepth >= 6 ? L("折叠", "Collapse") : L("展开", "Expand")}</span>
              </button>
            </>
          )}
          <button
            type="button"
            className={`ide-btn-chip${mode === "split" ? " accent" : ""}`}
            data-testid="sd-mode-split"
            aria-pressed={mode === "split"}
            title={mode === "split" ? L("退出分栏，返回结构树", "Exit Split Mode") : L("开启左右分栏（左结构树 · 右源码）", "Open Split Mode (Tree | Source)")}
            onClick={() => setMode(mode === "split" ? "tree" : "split")}
          >
            <UiIcon name="split" size={12} />
            <span>{L("分栏模式", "Split Mode")}</span>
          </button>
        </div>
      </div>

      <RichDiskConflictBanner
        conflict={diskConflict}
        visible={mode !== "source"}
        onReloadDisk={() => resolveDiskConflict("reload")}
        onKeepDraft={() => resolveDiskConflict("keep")}
        onSwitchToSource={() => setMode("source")}
      />

      {profile && (
        <div className="doc-sd-profile" data-testid="sd-profile-banner">
          <span className="doc-sd-profile-title">
            <UiIcon name="sparkles" size={12} />
            <span>{L(profile.title, profile.titleEn)}</span>
          </span>
          <div className="doc-sd-profile-badges">
            {profile.badges.map((b) => (
              <span key={`${b.label}-${b.value}`} className="doc-sd-profile-badge">
                <em>{b.label}</em>
                <span>{b.value}</span>
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="doc-body">
        <div className={mode === "split" ? "doc-split-grid" : "doc-pane"}>
          {mode !== "source" && (
            <div className="doc-pane">
              <div className="doc-sd-tree" data-testid="sd-tree-view">
                <div className="doc-sd-tree-inner">
                  {tooLargeForPreview ? (
                    <div className="doc-large-preview-guard" data-testid="doc-large-preview-guard">
                      <div className="doc-large-preview-guard-head">
                        <UiIcon name="alert" size={14} />
                        <span>{L("文件超过 256 KB，已自动暂停富视图渲染以防卡顿，请切换「源码」查看", "File exceeds 256 KB; rich preview paused to prevent slowdown. Switch to Source view.")}</span>
                      </div>
                      <button type="button" className="ide-btn-chip" onClick={() => setMode("source")}>{L("切换至源码", "Switch to Source")}</button>
                    </div>
                  ) : parsed.ok ? (
                    renderTree(parsed.value)
                  ) : (
                    <div className="ide-error-strip">
                      <UiIcon name="alert-circle" size={13} />
                      <span>{parsed.error}</span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          <div className={mode === "tree" ? "doc-pane-hidden" : `doc-pane${mode === "split" ? " has-left-border" : ""}`}>
            <CodeDocumentSurface {...codeProps} suppressContextPublish={Boolean(codeProps.suppressContextPublish) || mode === "tree"} externalSync={syncState} onDirtyChange={handleDirtyChange} onContentChange={handleContentChange} />
          </div>
        </div>
      </div>
    </div>
  );
}
