/**
 * Excel (.xlsx) & CSV Multi-Sheet Viewer + Direct Grid Editor Pane (Track O2).
 *
 * View-first table with Excel column letters (A, B, C...), column sorting, search filter,
 * sheet tabs, inline editing mode (cells, column headers, add/delete row, add column,
 * add/rename/delete sheet), and direct `.xlsx` write-back via `/api/workspace/office/save-xlsx`.
 */
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { writeMountFile } from "../../api/daemon-client.ts";
import type { WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import { SearchInput } from "../../components/SearchInput.tsx";
import { sha256HexSync, type SelectionCaptureInput } from "../../lib/conversation-annotations.ts";
import { notifyMountsChanged } from "../../lib/desktop-bridge.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import type { PersistedDocViewState } from "../../lib/workbench-tab-persistence.ts";
import type { ParsedOfficeDocResult } from "../../types.ts";
import { attachWindowSaveShortcut } from "../workbench-dock/editor-buffer-store.ts";
import { columnLetter, compareCells, serializeCsv } from "./office-pane-helpers.ts";

const LazyFortuneSheetMount = lazy(() =>
  import("../editor-kernels/FortuneSheetMount.tsx").then((m) => ({ default: m.FortuneSheetMount })),
);

export interface OfficeExcelEditorPaneProps {
  doc: ParsedOfficeDocResult;
  title: string;
  alias?: string;
  relativePath?: string;
  assetUri?: string;
  readonly?: boolean;
  baseUrl: string;
  authToken?: string;
  client?: WorkspaceIdeClient;
  onDirtyChange?: (dirty: boolean) => void;
  persistedView?: PersistedDocViewState;
  onPersistedViewChange?: (patch: Partial<PersistedDocViewState>) => void;
  onDocUpdated: (nextDoc: ParsedOfficeDocResult) => void;
  onFileSaved?: (path: string) => void;
  onAddSelection?: (capture: SelectionCaptureInput) => void;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

interface SheetDraft { name: string; headers: string[]; rows: string[][] }

function cloneSheets(doc: ParsedOfficeDocResult): SheetDraft[] {
  const src = doc.sheets && doc.sheets.length > 0 ? doc.sheets : [{ name: "Sheet1", headers: ["Column 1"], rows: [] }];
  return src.map((s) => ({ name: s.name, headers: [...s.headers], rows: s.rows.map((r) => [...r]) }));
}

export function OfficeExcelEditorPane(props: OfficeExcelEditorPaneProps) {
  const {
    doc, title, alias, relativePath, assetUri, readonly, baseUrl, authToken, client, onDirtyChange,
    persistedView, onPersistedViewChange, onDocUpdated, onFileSaved, onAddSelection, onNotify,
  } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const [sheets, setSheets] = useState<SheetDraft[]>(() => cloneSheets(doc));
  const [sheetIdx, setSheetIdxState] = useState<number>(() => {
    const saved = typeof persistedView?.sheetIdx === "number" && persistedView.sheetIdx >= 0 ? Math.floor(persistedView.sheetIdx) : 0;
    return Math.min(saved, Math.max(0, (doc.sheets?.length ?? 1) - 1));
  });
  const [editMode, setEditMode] = useState<boolean>(doc.kind === "csv");
  const [proGrid, setProGrid] = useState<boolean>(doc.kind === "xlsx");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ col: number; dir: "asc" | "desc" } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const sheetsRef = useRef(sheets); sheetsRef.current = sheets;
  const dirtyRef = useRef(dirty); dirtyRef.current = dirty;
  const paneRef = useRef<HTMLDivElement | null>(null);
  const onDirtyRef = useRef(onDirtyChange);
  onDirtyRef.current = onDirtyChange;
  useEffect(() => { onDirtyRef.current?.(dirty); }, [dirty]);
  useEffect(() => () => { onDirtyRef.current?.(false); }, []);

  useEffect(() => {
    const next = cloneSheets(doc);
    sheetsRef.current = next;
    setSheets(next);
    const saved = typeof persistedView?.sheetIdx === "number" && persistedView.sheetIdx >= 0 ? Math.floor(persistedView.sheetIdx) : 0;
    setSheetIdxState(Math.min(saved, Math.max(0, next.length - 1)));
    dirtyRef.current = false;
    setDirty(false);
  }, [doc, relativePath]);

  const safeSheetIdx = Math.min(sheetIdx, Math.max(0, sheets.length - 1));
  const activeSheet = sheets[safeSheetIdx]!;
  const canSaveXlsx = Boolean(doc.kind === "xlsx" && client && !readonly && alias === "workspace" && relativePath);
  const canSaveCsv = doc.kind === "csv";
  const canEdit = doc.kind === "csv" || canSaveXlsx;

  const setSheetIdx = (idx: number) => {
    setSheetIdxState(idx);
    setSort(null);
    onPersistedViewChange?.({ sheetIdx: idx });
  };

  const updateActiveSheet = (updater: (cur: SheetDraft) => SheetDraft) => {
    const next = sheetsRef.current.map((s, idx) => (idx === safeSheetIdx ? updater(s) : s));
    sheetsRef.current = next;
    setSheets(next);
    dirtyRef.current = true;
    setDirty(true);
  };

  const displayRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = activeSheet.rows
      .map((row, origIdx) => ({ row, origIdx }))
      .filter(({ row }) => !q || row.some((c) => String(c ?? "").toLowerCase().includes(q)));
    if (sort) {
      const m = sort.dir === "asc" ? 1 : -1;
      list.sort((a, b) => compareCells(a.row[sort.col] ?? "", b.row[sort.col] ?? "") * m);
    }
    return list;
  }, [activeSheet.rows, query, sort]);

  const toggleSort = (col: number) => {
    setSort((prev) => (!prev || prev.col !== col ? { col, dir: "asc" } : prev.dir === "asc" ? { col, dir: "desc" } : null));
  };

  const handleAddRow = () => updateActiveSheet((s) => ({ ...s, rows: [...s.rows, s.headers.map(() => "")] }));
  const handleAddCol = () => updateActiveSheet((s) => ({
    ...s,
    headers: [...s.headers, `${L("列", "Col")} ${s.headers.length + 1}`],
    rows: s.rows.map((r) => [...r, ""]),
  }));
  const handleDeleteRow = (origIdx: number) => updateActiveSheet((s) => ({ ...s, rows: s.rows.filter((_, i) => i !== origIdx) }));
  const handleAddSheet = () => {
    const nextIdx = sheetsRef.current.length;
    const next = [...sheetsRef.current, { name: `Sheet${nextIdx + 1}`, headers: ["Col 1", "Col 2"], rows: [["", ""]] }];
    sheetsRef.current = next; dirtyRef.current = true;
    setSheets(next); setSheetIdx(nextIdx); setDirty(true);
  };
  const handleDeleteSheet = () => {
    if (sheetsRef.current.length <= 1) return;
    const next = sheetsRef.current.filter((_, idx) => idx !== safeSheetIdx);
    sheetsRef.current = next; dirtyRef.current = true;
    setSheets(next); setSheetIdx(Math.max(0, safeSheetIdx - 1)); setDirty(true);
  };

  const handleSave = async () => {
    if (saving) return;
    const latestSheets = sheetsRef.current;
    const latestActive = latestSheets[Math.min(sheetIdx, Math.max(0, latestSheets.length - 1))]!;
    setSaving(true);
    try {
      if (doc.kind === "xlsx") {
        if (!canSaveXlsx || !client || !relativePath) return;
        const res = await client.saveOfficeXlsx({ path: relativePath, sheets: latestSheets });
        dirtyRef.current = false;
        setDirty(false);
        onDocUpdated(res.parsed);
        notifyMountsChanged();
        onFileSaved?.(relativePath);
        onNotify(L(`已保存工作簿 ${title}`, `Saved workbook ${title}`), "success");
      } else if (canSaveCsv) {
        const targetAlias = readonly || !alias ? "workspace" : alias;
        const targetRel = !readonly && alias && relativePath ? relativePath : `tables/${title}`;
        const csvBody = serializeCsv(latestActive.headers, latestActive.rows);
        if (client && (client.getToken() || !authToken)) await client.writeWorkspaceTextFile(targetRel, csvBody, { alias: targetAlias, contentType: "text/csv; charset=utf-8" });
        else await writeMountFile({ baseUrl, alias: targetAlias, relativePath: targetRel, body: csvBody, contentType: "text/csv; charset=utf-8", token: authToken ?? client?.getToken() });
        dirtyRef.current = false;
        setDirty(false);
        notifyMountsChanged();
        onFileSaved?.(targetRel);
        onNotify(L(`表格已保存至 @${targetAlias}/${targetRel}`, `Saved CSV to @${targetAlias}/${targetRel}`), "success");
      }
    } catch (err) {
      onNotify(L(`保存失败：${(err as Error).message}`, `Save failed: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  };

  const saveShortcutRef = useRef(() => { if (dirtyRef.current) void handleSave(); });
  saveShortcutRef.current = () => { if (dirtyRef.current) void handleSave(); };
  useEffect(() => attachWindowSaveShortcut(() => paneRef.current, () => canSaveXlsx || canSaveCsv, () => saveShortcutRef.current()), [canSaveXlsx, canSaveCsv]);

  return (
    <div ref={paneRef} className="office-pane-body" data-testid="office-excel-pane" data-office-edit={editMode ? "true" : "false"}>
      <div className="office-subbar">
        <div className="office-subbar-group">
          {!proGrid && sheets.map((s, idx) => (
            <button
              key={`${s.name}-${idx}`}
              type="button"
              className={`office-chip-btn${idx === safeSheetIdx ? " is-active" : ""}`}
              data-testid={`office-sheet-tab-${idx}`}
              onClick={() => setSheetIdx(idx)}
            >
              <span>{s.name}</span>
              <span className="mono subtle">({s.rows.length})</span>
            </button>
          ))}
          {!proGrid && editMode && doc.kind === "xlsx" && (
            <button type="button" className="office-chip-btn" data-testid="office-xlsx-add-sheet" onClick={handleAddSheet}>
              <UiIcon name="plus" size={11} />
              <span>{L("新建表", "New Sheet")}</span>
            </button>
          )}
          {proGrid && (
            <span className="doc-pill" data-testid="office-xlsx-progrid-summary">
              {L(`${sheets.length} 个工作表 · 底部标签切换`, `${sheets.length} sheets · tabs below`)}
            </span>
          )}
        </div>

        <div className="office-subbar-group">
          <button type="button" className={`office-chip-btn${proGrid ? " is-active" : ""}`} data-testid="office-xlsx-progrid-toggle" aria-pressed={proGrid} onClick={() => setProGrid((v) => !v)}>
            <UiIcon name="grid" size={11} /><span>{proGrid ? L("专业表格 (FortuneSheet)", "Pro Sheet") : L("轻量表格", "Simple Table")}</span>
          </button>
          {!proGrid && (
            <SearchInput value={query} onChange={setQuery} placeholder={L("搜索表格内容...", "Search table...")} ariaLabel={L("搜索表格内容", "Search table")} testId="office-table-search" clearTestId="office-table-search-clear" style={{ width: 155 }} />
          )}
          {!proGrid && canEdit && doc.kind === "xlsx" && (
            <button type="button" className={`office-chip-btn${editMode ? " is-active" : ""}`} data-testid="office-xlsx-edit-toggle" aria-pressed={editMode} onClick={() => setEditMode((v) => !v)}>
              <UiIcon name="edit" size={11} /><span>{editMode ? L("完成编辑", "Done Editing") : L("编辑模式", "Edit Mode")}</span>
            </button>
          )}
          {!proGrid && editMode && (
            <>
              <button type="button" className="office-chip-btn" data-testid="office-xlsx-add-row" onClick={handleAddRow}><UiIcon name="plus" size={11} /><span>{L("添加行", "Add Row")}</span></button>
              <button type="button" className="office-chip-btn" data-testid="office-xlsx-add-col" onClick={handleAddCol}><UiIcon name="plus" size={11} /><span>{L("添加列", "Add Col")}</span></button>
            </>
          )}
          {(canSaveXlsx || canSaveCsv) && (
            <button type="button" className={`office-chip-btn${dirty ? " is-primary" : ""}`} data-testid={doc.kind === "xlsx" ? "office-save-xlsx-btn" : "office-save-csv-btn"} disabled={!dirty || saving} onClick={() => { void handleSave(); }}>
              <UiIcon name="save" size={11} />
              <span>{saving ? L("保存中...", "Saving...") : dirty ? (doc.kind === "xlsx" ? L("保存 .xlsx", "Save .xlsx") : L("保存表格", "Save CSV")) : L("已保存", "Saved")}</span>
            </button>
          )}
        </div>
      </div>

      {proGrid ? (
        <Suspense fallback={<div className="ide-empty-state"><UiIcon name="refresh" size={16} /><p className="ide-empty-desc">{L("正在加载 FortuneSheet 专业表格引擎…", "Loading FortuneSheet engine…")}</p></div>}>
          <LazyFortuneSheetMount
            key={relativePath ?? title}
            sheets={sheets}
            readOnly={!canEdit}
            onSheetsChange={(next) => { sheetsRef.current = next; dirtyRef.current = true; setSheets(next); setDirty(true); }}
          />
        </Suspense>
      ) : (
        <>
      {editMode && doc.kind === "xlsx" && (
        <div className="office-subbar">
          <div className="office-subbar-group">
            <span style={{ fontSize: 11, color: "var(--text-2)" }}>{L("当前工作表名：", "Sheet name:")}</span>
            <input
              type="text"
              className="office-field-input"
              style={{ height: 24, width: 160 }}
              data-testid="office-xlsx-sheet-name-input"
              value={activeSheet.name}
              onChange={(e) => updateActiveSheet((s) => ({ ...s, name: e.target.value }))}
            />
          </div>
          {sheets.length > 1 && (
            <button type="button" className="office-chip-btn is-danger" data-testid="office-xlsx-delete-sheet" onClick={handleDeleteSheet}>
              <UiIcon name="trash" size={11} />
              <span>{L("删除当前表", "Delete Sheet")}</span>
            </button>
          )}
        </div>
      )}

      <div className="office-xlsx-scroll">
        <div className="office-xlsx-card">
          <table className="office-xlsx-table" data-testid="office-xlsx-table">
            <thead>
              <tr>
                <th className="office-xlsx-gutter">#</th>
                {activeSheet.headers.map((h, colIdx) => (
                  <th key={colIdx}>
                    <span className="office-xlsx-col-letter">{columnLetter(colIdx)}</span>
                    {editMode ? (
                      <input
                        type="text" className="office-xlsx-input" data-testid={`office-xlsx-header-${colIdx}`} value={h}
                        onChange={(e) => {
                          const val = e.target.value;
                          updateActiveSheet((s) => ({ ...s, headers: s.headers.map((prev, i) => (i === colIdx ? val : prev)) }));
                        }}
                      />
                    ) : (
                      <button type="button" className="doc-csv-th-btn" style={{ padding: 0 }} onClick={() => toggleSort(colIdx)}>
                        <span>{h || `${L("列", "Col")} ${colIdx + 1}`}</span>
                        {sort?.col === colIdx && <span className="mono subtle">{sort.dir.toUpperCase()}</span>}
                      </button>
                    )}
                  </th>
                ))}
                {(editMode || (onAddSelection && assetUri)) && <th style={{ width: 76, textAlign: "right" }}>{L("操作", "Act")}</th>}
              </tr>
            </thead>
            <tbody>
              {displayRows.slice(0, 300).map(({ row, origIdx }) => (
                <tr key={origIdx}>
                  <td className="office-xlsx-gutter">{origIdx + 1}</td>
                  {activeSheet.headers.map((_, colIdx) => (
                    <td key={colIdx} className="office-xlsx-cell" title={row[colIdx] ?? ""}>
                      {editMode ? (
                        <input
                          type="text" className="office-xlsx-input" data-testid={`office-xlsx-cell-${origIdx}-${colIdx}`}
                          value={row[colIdx] ?? ""}
                          onChange={(e) => {
                            const val = e.target.value;
                            updateActiveSheet((s) => ({
                              ...s,
                              rows: s.rows.map((r, rIdx) => (rIdx === origIdx ? r.map((c, cIdx) => (cIdx === colIdx ? val : c)) : r)),
                            }));
                          }}
                        />
                      ) : (
                        <span>{row[colIdx] ?? ""}</span>
                      )}
                    </td>
                  ))}
                  {(editMode || (onAddSelection && assetUri)) && (
                    <td className="office-xlsx-cell" style={{ textAlign: "right" }}>
                      {editMode && (
                        <button
                          type="button" className="office-chip-btn is-danger" style={{ height: 20, padding: "0 5px" }}
                          aria-label={L(`删除第 ${origIdx + 1} 行`, `Delete row ${origIdx + 1}`)}
                          onClick={() => handleDeleteRow(origIdx)}
                        >
                          <UiIcon name="close" size={10} />
                        </button>
                      )}
                      {!editMode && onAddSelection && assetUri && (
                        <button
                          type="button" className="office-chip-btn" data-testid={`office-row-select-${origIdx}`}
                          onClick={() => {
                            const cols = activeSheet.headers.map((_, i) => i);
                            const excerpt = activeSheet.headers.map((h, i) => `${h || `Col ${i + 1}`}: ${row[i] ?? ""}`).join(" | ");
                            onAddSelection({
                              origin: { kind: "asset", uri: assetUri },
                              revision: sha256HexSync(`${activeSheet.name}:${origIdx}:${excerpt}`),
                              target: { kind: "cells", sheet: activeSheet.name, rowIds: [origIdx], columns: cols },
                              snapshot: { label: `${title} · ${activeSheet.name} · ${L(`预览第 ${origIdx + 1} 行`, `Row ${origIdx + 1}`)}`, excerpt, images: [] },
                            });
                            onNotify(L(`已加入会话：${activeSheet.name} 第 ${origIdx + 1} 行`, `Added row ${origIdx + 1} to conversation`), "info");
                          }}
                        >
                          {L("+会话", "+Chat")}
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
        </>
      )}
    </div>
  );
}
