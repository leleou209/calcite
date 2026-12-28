/**
 * Rich Lazy CSV / TSV Interactive Table Surface (`CsvTableDocumentSurface`).
 *
 * Defaults to interactive sortable/filterable inline-editable table mode, with instant
 * two-way sync to the underlying `CodeDocumentSurface` source view and direct workspace save.
 */
import { useCallback, useMemo, useRef, useState } from "react";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { RICH_PREVIEW_MAX_BYTES } from "../../lib/large-file-guard.ts";
import type { PersistedDocViewState } from "../../lib/workbench-tab-persistence.ts";
import { CodeDocumentSurface, type CodeDocumentSurfaceProps } from "./CodeDocumentSurface.tsx";
import { parseDelimitedTable, serializeDelimitedTable } from "./document-format-parsers.ts";
import { RichDiskConflictBanner } from "./RichDiskConflictBanner.tsx";
import { useRichDocumentSurface } from "./useRichDocumentSurface.ts";
import "../../styles/05-features/document-surfaces.css";

export type CsvViewMode = "table" | "source";

export interface CsvTableDocumentSurfaceProps extends CodeDocumentSurfaceProps {
  initialView?: CsvViewMode;
  persistedView?: PersistedDocViewState;
  onPersistedViewChange?: (patch: Partial<PersistedDocViewState>) => void;
}

interface SortSpec { colIdx: number; dir: "asc" | "desc" }

function resolveCsvViewMode(raw: string | undefined, fallback: CsvViewMode): CsvViewMode {
  return raw === "table" || raw === "source" ? raw : fallback;
}

function compareTableValues(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (a.trim() !== "" && b.trim() !== "" && Number.isFinite(na) && Number.isFinite(nb)) {
    return na - nb;
  }
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

export function CsvTableDocumentSurface(props: CsvTableDocumentSurfaceProps) {
  const { initialView = "table", persistedView, onPersistedViewChange, ...codeProps } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const delimiter: "," | "\t" = /\.tsv$/i.test(codeProps.path) ? "\t" : ",";
  const [mode, setModeState] = useState<CsvViewMode>(() => resolveCsvViewMode(persistedView?.viewMode, initialView));
  const [filterText, setFilterText] = useState("");
  const [sort, setSort] = useState<SortSpec | null>(() =>
    typeof persistedView?.sortCol === "number" && persistedView.sortCol >= 0
      ? { colIdx: Math.floor(persistedView.sortCol), dir: persistedView.sortDir === "desc" ? "desc" : "asc" }
      : null,
  );
  const [editing, setEditing] = useState<{ rowIdx: number; colIdx: number; draft: string } | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;

  const {
    surfaceRef, liveContent, liveContentRef, syncState, dirty, diskConflict, saving,
    handleContentChange, handleDirtyChange, pushRichContent, resolveDiskConflict, handleSave: handleSaveTable,
  } = useRichDocumentSurface({
    codeProps,
    saveSuccessMessage: L("表格已保存", "Table saved"),
    shortcutEnabled: mode === "table",
    hasPendingEdits: () => Boolean(editingRef.current),
    beforeSave: () => commitCellEdit(),
  });

  const setMode = (next: CsvViewMode) => {
    setModeState(next);
    onPersistedViewChange?.({ viewMode: next });
  };

  const tooLargeForPreview = liveContent.length > RICH_PREVIEW_MAX_BYTES;
  const table = useMemo(
    () => (tooLargeForPreview ? { headers: [], rows: [], delimiter } : parseDelimitedTable(liveContent, delimiter)),
    [liveContent, delimiter, tooLargeForPreview],
  );
  const tableRef = useRef(table);
  tableRef.current = table;

  const pushTableUpdate = useCallback(
    (headers: string[], rows: string[][]): string => pushRichContent(serializeDelimitedTable(headers, rows, delimiter)),
    [delimiter, pushRichContent],
  );

  const commitCellEdit = (): string => {
    const curEdit = editingRef.current;
    if (!curEdit) return liveContentRef.current;
    const { rowIdx, colIdx, draft } = curEdit;
    editingRef.current = null;
    setEditing(null);
    const curTable = tableRef.current;
    if (rowIdx < 0 || rowIdx >= curTable.rows.length || colIdx < 0 || colIdx >= curTable.headers.length) return liveContentRef.current;
    if (curTable.rows[rowIdx]![colIdx] === draft) return liveContentRef.current;
    const nextRows = curTable.rows.map((r, rIdx) => (rIdx === rowIdx ? r.map((c, cIdx) => (cIdx === colIdx ? draft : c)) : r));
    return pushTableUpdate(curTable.headers, nextRows);
  };

  const handleAddRow = () => {
    const headers = table.headers.length > 0 ? table.headers : ["col_1", "col_2"];
    const nextRows = [...table.rows, headers.map(() => "")];
    pushTableUpdate(headers, nextRows);
  };

  const effectiveDirty = dirty || Boolean(editing && table.rows[editing.rowIdx]?.[editing.colIdx] !== editing.draft);

  const indexedRows = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const list = table.rows
      .map((cells, origIdx) => ({ cells, origIdx }))
      .filter(({ cells }) => !q || cells.some((c) => c.toLowerCase().includes(q)));
    if (sort) {
      const mult = sort.dir === "asc" ? 1 : -1;
      list.sort((a, b) => compareTableValues(a.cells[sort.colIdx] ?? "", b.cells[sort.colIdx] ?? "") * mult);
    }
    return list;
  }, [table.rows, filterText, sort]);

  const toggleColumnSort = (colIdx: number) => {
    setSort((prev) => {
      const next: SortSpec | null =
        !prev || prev.colIdx !== colIdx ? { colIdx, dir: "asc" }
          : prev.dir === "asc" ? { colIdx, dir: "desc" }
            : null;
      onPersistedViewChange?.(next ? { sortCol: next.colIdx, sortDir: next.dir } : { sortCol: null });
      return next;
    });
  };

  return (
    <div ref={surfaceRef} className="doc-surface doc-csv-surface" data-testid="csv-table-document-surface" data-csv-view={mode}>
      <div className="doc-toolbar">
        <div className="doc-toolbar-group">
          <div className="doc-segmented" role="group" aria-label={L("表格视图模式", "Table View Mode")}>
            <button
              type="button"
              className={`doc-seg-btn${mode === "table" ? " is-active" : ""}`}
              data-testid="csv-mode-table"
              aria-pressed={mode === "table"}
              onClick={() => setMode("table")}
            >
              <UiIcon name="table" size={12} />
              <span>{L("表格", "Table")}</span>
            </button>
            <button
              type="button"
              className={`doc-seg-btn${mode === "source" ? " is-active" : ""}`}
              data-testid="csv-mode-source"
              aria-pressed={mode === "source"}
              onClick={() => setMode("source")}
            >
              <UiIcon name="code" size={12} />
              <span>{L("源码", "Source")}</span>
            </button>
          </div>

          <span className="doc-pill" data-testid="csv-stats-badge">
            {L(`${table.rows.length} 行 · ${table.headers.length} 列`, `${table.rows.length} rows · ${table.headers.length} cols`)}
          </span>
        </div>

        <div className="doc-toolbar-group">
          {mode === "table" && (
            <>
              <input
                type="text"
                className="doc-input"
                data-testid="csv-filter-input"
                value={filterText}
                placeholder={L("搜索表格行...", "Filter table rows...")}
                onChange={(e) => setFilterText(e.target.value)}
              />
              {!codeProps.readonly && (
                <>
                  <button type="button" className="ide-btn-chip" data-testid="csv-add-row-btn" onClick={handleAddRow}>
                    <UiIcon name="plus" size={11} />
                    <span>{L("添加行", "Add Row")}</span>
                  </button>
                  <button
                    type="button"
                    className={`ide-btn-chip${effectiveDirty ? " solid" : ""}`}
                    data-testid="csv-save-btn"
                    disabled={!effectiveDirty || saving}
                    onClick={() => { void handleSaveTable(); }}
                  >
                    <UiIcon name="save" size={11} />
                    <span>{saving ? L("保存中...", "Saving...") : effectiveDirty ? L("保存 (Ctrl+S)", "Save (Ctrl+S)") : L("已保存", "Saved")}</span>
                  </button>
                </>
              )}
            </>
          )}
        </div>
      </div>

      <RichDiskConflictBanner
        conflict={diskConflict}
        visible={mode === "table"}
        onReloadDisk={() => resolveDiskConflict("reload")}
        onKeepDraft={() => resolveDiskConflict("keep")}
        onSwitchToSource={() => setMode("source")}
      />

      <div className="doc-body">
        <div className={mode === "table" ? "doc-pane-hidden" : "doc-pane"}>
          <CodeDocumentSurface
            {...codeProps}
            suppressContextPublish={Boolean(codeProps.suppressContextPublish) || mode === "table"}
            externalSync={syncState}
            onDirtyChange={handleDirtyChange}
            onContentChange={handleContentChange}
          />
        </div>

        {mode === "table" && (
          <div className="doc-csv-scroll">
            {tooLargeForPreview ? (
              <div className="doc-large-preview-guard" data-testid="doc-large-preview-guard">
                <div className="doc-large-preview-guard-head">
                  <UiIcon name="alert" size={14} />
                  <span>{L("文件超过 256 KB，已自动暂停富视图渲染以防卡顿，请切换「源码」查看", "File exceeds 256 KB; rich preview paused to prevent slowdown. Switch to Source view.")}</span>
                </div>
                <button type="button" className="ide-btn-chip" onClick={() => setMode("source")}>{L("切换至源码", "Switch to Source")}</button>
              </div>
            ) : table.headers.length === 0 ? (
              <div className="ide-empty-state">
                <UiIcon name="table" size={20} />
                <p className="ide-empty-desc">{L("空表格文件，可点击「添加行」开始编辑", "Empty table file; click Add Row to start")}</p>
              </div>
            ) : (
              <div className="doc-csv-inner">
                <table className="doc-csv-table" data-testid="csv-data-table">
                <thead>
                  <tr>
                    <th className="doc-csv-gutter">#</th>
                    {table.headers.map((header, colIdx) => (
                      <th key={`${header}-${colIdx}`}>
                        <button
                          type="button"
                          className="doc-csv-th-btn"
                          data-testid={`csv-sort-col-${colIdx}`}
                          onClick={() => toggleColumnSort(colIdx)}
                        >
                          <span>{header}</span>
                          {sort?.colIdx === colIdx && (
                            <span className="doc-sd-meta">{sort.dir === "asc" ? "ASC" : "DESC"}</span>
                          )}
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {indexedRows.map(({ cells, origIdx }, viewIdx) => (
                    <tr key={origIdx}>
                      <td className="doc-csv-gutter">{viewIdx + 1}</td>
                      {table.headers.map((_, colIdx) => {
                        const isEditing = editing?.rowIdx === origIdx && editing?.colIdx === colIdx;
                        const cellVal = cells[colIdx] ?? "";
                        return (
                          <td
                            key={colIdx}
                            className={`doc-csv-cell${isEditing ? " is-editing" : ""}`}
                            title={cellVal}
                            onClick={() => {
                              if (!codeProps.readonly && !isEditing) {
                                setEditing({ rowIdx: origIdx, colIdx, draft: cellVal });
                              }
                            }}
                          >
                            {isEditing ? (
                              <input
                                type="text"
                                className="doc-csv-cell-input"
                                data-testid="csv-cell-input"
                                autoFocus
                                value={editing.draft}
                                onChange={(e) => { const next = { ...editing, draft: e.target.value }; editingRef.current = next; setEditing(next); }}
                                onBlur={commitCellEdit}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                                    e.preventDefault();
                                    commitCellEdit();
                                  } else if (e.key === "Escape") {
                                    e.preventDefault();
                                    setEditing(null);
                                  }
                                }}
                              />
                            ) : (
                              cellVal
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
