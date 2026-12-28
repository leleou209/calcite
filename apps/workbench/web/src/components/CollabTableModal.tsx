/**
 * 共享结构化数据表 / 协同工作板浮窗（CollabTableModal）。
 * 读写 `.calcite/tables/*.json`，支持全 7 种后端列类型、表头排序、状态分面筛选、
 * 1-Click `table://<id>` 复制、确认删表、CSV/JSONL 互通与离页防丢盘落盘。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import { CalciteSelect } from "./CalciteUi.tsx";
import { useConfirmDialog } from "./ConfirmAction.tsx";
import { UiIcon } from "./icons.tsx";
import { dispatchAssistantPrompt, dispatchOpenWorkspaceFile } from "../features/editor-kernels/editor-ai-events.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { useBuiltinComponentsPrefs } from "../lib/use-builtin-components-prefs.ts";
import {
  localizeCollabColumnName, localizeCollabSeedCell, localizeCollabStatusLabel, localizeKnowledgeTitle,
} from "../features/knowledge/DataKnowledgePanels.tsx";
import {
  DEFAULT_STATUS_CHOICES_EN, DEFAULT_STATUS_CHOICES_ZH, columnTypeSupportsChoices, cycleCollabSort,
  defaultCellValueForColumn, filterAndSortCollabRows, formatCollabTableUri, parseColumnChoicesInput,
  parseNumericCellInput, resolveSafeExternalUrl,
  type CollabColumnType, type CollabSortState, type CollabTableDoc, type CollabTableSummary,
} from "../features/knowledge/collab-table-helpers.ts";
import { CollabTableImportPanel, CollabTableToolbar } from "../features/knowledge/CollabTableToolbar.tsx";

export interface CollabTableModalProps {
  open: boolean;
  inline?: boolean;
  preferredTableId?: string | null;
  transport: DaemonTransport;
  onClose: () => void;
  onActiveTableChange?: (table: { id: string; name: string } | null) => void;
  onTablesChanged?: () => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

export function CollabTableModal(props: CollabTableModalProps) {
  const { open, transport, onClose, onNotify, onTablesChanged } = props;
  const [locale] = useLocale();
  const isZh = locale === "zh-CN";
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const [compPrefs] = useBuiltinComponentsPrefs();
  const tablePrefs = compPrefs.collabTable;
  const confirmDialog = useConfirmDialog();

  const [maximized, setMaximized] = useState(false);
  const [tables, setTables] = useState<CollabTableSummary[]>([]);
  const [activeDoc, setActiveDoc] = useState<CollabTableDoc | null>(null);
  const [filterQuery, setFilterQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [sortState, setSortState] = useState<CollabSortState | null>(null);
  const [copiedUri, setCopiedUri] = useState(false);
  const [newTableName, setNewTableName] = useState("");
  const [newColName, setNewColName] = useState("");
  const [newColType, setNewColType] = useState<CollabColumnType>("text");
  const [newColChoices, setNewColChoices] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importFormat, setImportFormat] = useState<"csv" | "jsonl">("csv");
  const [importName, setImportName] = useState("");
  const [importText, setImportText] = useState("");
  const [busy, setBusy] = useState(false);

  const onActiveTableChangeRef = useRef(props.onActiveTableChange);
  onActiveTableChangeRef.current = props.onActiveTableChange;
  const activeTableIdRef = useRef<string | null>(null);
  activeTableIdRef.current = activeDoc?.id ?? null;
  const pendingCellPatchesRef = useRef<Map<string, Record<string, string | number | boolean>>>(new Map());
  const cellTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const cellWriteSeqRef = useRef<Map<string, number>>(new Map());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const syncTableSummary = useCallback((doc: CollabTableDoc): void => {
    setTables((prev) => {
      const summary: CollabTableSummary = {
        id: doc.id, name: doc.name, description: doc.description,
        columnCount: doc.columns.length, rowCount: doc.rows.length, updatedAt: doc.updatedAt,
      };
      return prev.some((tb) => tb.id === doc.id) ? prev.map((tb) => (tb.id === doc.id ? summary : tb)) : [summary, ...prev];
    });
  }, []);

  useEffect(() => {
    onActiveTableChangeRef.current?.(activeDoc ? { id: activeDoc.id, name: activeDoc.name } : null);
    setStatusFilter(null);
    setSortState(null);
    setCopiedUri(false);
  }, [activeDoc?.id, activeDoc?.name]);

  const loadTableDoc = useCallback(async (tableId: string): Promise<void> => {
    try {
      const doc = await transport.rpc<CollabTableDoc>("collab_table.get", { tableId });
      if (doc?.id) { setActiveDoc(doc); syncTableSummary(doc); }
    } catch (err) {
      console.debug("[CollabTableModal] loadTableDoc skipped:", err);
    }
  }, [transport, syncTableSummary]);

  const loadList = useCallback(async (preferredId?: string | null): Promise<void> => {
    try {
      const res = await transport.rpc<{ tables: CollabTableSummary[] }>("collab_table.list", {});
      const list = Array.isArray(res?.tables) ? res.tables : [];
      setTables(list);
      if (list.length > 0) {
        const wantId = preferredId ?? props.preferredTableId ?? activeTableIdRef.current ?? null;
        await loadTableDoc(wantId && list.some((t) => t.id === wantId) ? wantId : list[0]!.id);
      } else {
        setActiveDoc(null);
      }
    } catch (err) {
      console.debug("[CollabTableModal] loadList skipped:", err);
    }
  }, [transport, props.preferredTableId, loadTableDoc]);

  useEffect(() => {
    if (!open || !tablePrefs.enabled) return;
    void loadList(props.preferredTableId);
  }, [open, tablePrefs.enabled, props.preferredTableId, loadList]);

  useEffect(() => {
    if (!open) return;
    const onKey = (ev: KeyboardEvent): void => { if (ev.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const flushRowPatch = useCallback(async (tableId: string, rowId: string): Promise<void> => {
    const key = `${tableId}::${rowId}`;
    const existingTimer = cellTimersRef.current.get(key);
    if (existingTimer) { clearTimeout(existingTimer); cellTimersRef.current.delete(key); }
    const patch = pendingCellPatchesRef.current.get(key);
    if (!patch || Object.keys(patch).length === 0) return;
    pendingCellPatchesRef.current.delete(key);
    const seq = (cellWriteSeqRef.current.get(key) ?? 0) + 1;
    cellWriteSeqRef.current.set(key, seq);
    try {
      const updated = await transport.rpc<CollabTableDoc>("collab_table.upsert_row", { tableId, rowId, cells: patch, updatedBy: "human" });
      if (activeTableIdRef.current !== tableId) return;
      setActiveDoc((prev) => {
        if (!prev || prev.id !== updated.id) return prev;
        const mergedRows = updated.rows.map((srvRow) => {
          const rowKey = `${updated.id}::${srvRow.id}`;
          const localPending = pendingCellPatchesRef.current.get(rowKey);
          const prevRow = prev.rows.find((r) => r.id === srvRow.id);
          if (srvRow.id === rowId && cellWriteSeqRef.current.get(rowKey) === seq && !localPending) return srvRow;
          if (localPending && prevRow) return { ...srvRow, cells: { ...prevRow.cells, ...localPending } };
          if (srvRow.id !== rowId && prevRow && cellTimersRef.current.has(rowKey)) return prevRow;
          return prevRow && srvRow.id === rowId ? prevRow : srvRow;
        });
        return { ...updated, rows: mergedRows };
      });
    } catch (err) {
      onNotify?.(L(`保存单元格失败：${(err as Error).message}`, `Failed to save cell: ${(err as Error).message}`), "error");
    }
  }, [L, onNotify, transport]);

  const flushAllPendingCells = useCallback(async (): Promise<void> => {
    const keys = [...new Set([...cellTimersRef.current.keys(), ...pendingCellPatchesRef.current.keys()])];
    for (const key of keys) {
      const sep = key.indexOf("::");
      if (sep > 0) await flushRowPatch(key.slice(0, sep), key.slice(sep + 2));
    }
  }, [flushRowPatch]);

  const flushAllRef = useRef(flushAllPendingCells);
  flushAllRef.current = flushAllPendingCells;

  useEffect(() => {
    if (!open) return;
    const onVisibilityChange = (): void => { if (document.visibilityState === "hidden") void flushAllRef.current(); };
    const onUnloadFlush = (): void => { void flushAllRef.current(); };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onUnloadFlush);
    window.addEventListener("beforeunload", onUnloadFlush);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onUnloadFlush);
      window.removeEventListener("beforeunload", onUnloadFlush);
      void flushAllRef.current();
    };
  }, [open]);

  useEffect(() => () => { if (copyTimerRef.current) clearTimeout(copyTimerRef.current); }, []);

  const handleCreateTable = async (): Promise<void> => {
    const name = newTableName.trim();
    if (!name || busy) return;
    setBusy(true);
    try {
      const doc = await transport.rpc<CollabTableDoc>("collab_table.create", { name });
      setNewTableName("");
      setActiveDoc(doc);
      syncTableSummary(doc);
      await loadList(doc.id);
      onTablesChanged?.();
      onNotify?.(L(`已新建协同数据表「${doc.name}」`, `Created table "${doc.name}"`), "success");
    } catch (err) {
      onNotify?.(L(`新建失败：${(err as Error).message}`, `Create failed: ${(err as Error).message}`), "error");
    } finally { setBusy(false); }
  };

  const handleDeleteTable = (): void => {
    if (!activeDoc || busy) return;
    const target = activeDoc;
    confirmDialog.ask({
      title: L("删除协同数据表？", "Delete Collaborative Table?"),
      message: L(
        `确定删除数据表「${localizeKnowledgeTitle(target.name, isZh)}」（${target.rows.length} 行）？此操作不可撤销。`,
        `Delete table "${localizeKnowledgeTitle(target.name, isZh)}" (${target.rows.length} rows)? This cannot be undone.`,
      ),
      detail: formatCollabTableUri(target.id),
      confirmLabel: L("删除数据表", "Delete Table"),
      cancelLabel: L("取消", "Cancel"),
      tone: "danger",
      onConfirm: async () => {
        for (const [k, timer] of cellTimersRef.current.entries()) {
          if (k.startsWith(`${target.id}::`)) { clearTimeout(timer); cellTimersRef.current.delete(k); }
        }
        for (const k of [...pendingCellPatchesRef.current.keys()]) {
          if (k.startsWith(`${target.id}::`)) pendingCellPatchesRef.current.delete(k);
        }
        try {
          await transport.rpc<{ ok: boolean }>("collab_table.delete", { tableId: target.id });
          onTablesChanged?.();
          onNotify?.(L(`已删除协同表「${target.name}」`, `Deleted table "${target.name}"`), "info");
          await loadList(null);
        } catch (err) {
          onNotify?.(L(`删除表失败：${(err as Error).message}`, `Delete table failed: ${(err as Error).message}`), "error");
        }
      },
    });
  };

  const handleCopyUri = async (): Promise<void> => {
    if (!activeDoc) return;
    const uri = formatCollabTableUri(activeDoc.id);
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(uri);
      setCopiedUri(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedUri(false), 1800);
      onNotify?.(L(`已复制 ${uri}`, `Copied ${uri}`), "success");
    } catch (err) {
      console.debug("[CollabTableModal] clipboard copy failed:", err);
      onNotify?.(L(`无法写入剪贴板：${uri}`, `Clipboard unavailable: ${uri}`), "warn");
    }
  };

  const handleAddRow = async (): Promise<void> => {
    if (!activeDoc || busy) return;
    setBusy(true);
    try {
      const cells: Record<string, string | number | boolean> = {};
      for (const col of activeDoc.columns) cells[col.id] = defaultCellValueForColumn(col, isZh);
      const next = await transport.rpc<CollabTableDoc>("collab_table.upsert_row", { tableId: activeDoc.id, cells, updatedBy: "human" });
      setActiveDoc(next);
      syncTableSummary(next);
      onTablesChanged?.();
    } catch (err) {
      onNotify?.(L(`新增行失败：${(err as Error).message}`, `Add row failed: ${(err as Error).message}`), "error");
    } finally { setBusy(false); }
  };

  const handleCellChange = (rowId: string, colId: string, value: string | number | boolean, immediate = false): void => {
    if (!activeDoc) return;
    const tableId = activeDoc.id;
    const key = `${tableId}::${rowId}`;
    setActiveDoc((prev) =>
      prev ? { ...prev, rows: prev.rows.map((r) => (r.id === rowId ? { ...r, cells: { ...r.cells, [colId]: value } } : r)) } : prev,
    );
    pendingCellPatchesRef.current.set(key, { ...(pendingCellPatchesRef.current.get(key) ?? {}), [colId]: value });
    if (immediate) { void flushRowPatch(tableId, rowId); return; }
    const existingTimer = cellTimersRef.current.get(key);
    if (existingTimer) clearTimeout(existingTimer);
    cellTimersRef.current.set(key, setTimeout(() => { cellTimersRef.current.delete(key); void flushRowPatch(tableId, rowId); }, 300));
  };

  const handleDeleteRow = async (rowId: string): Promise<void> => {
    if (!activeDoc) return;
    const key = `${activeDoc.id}::${rowId}`;
    const pendingTimer = cellTimersRef.current.get(key);
    if (pendingTimer) { clearTimeout(pendingTimer); cellTimersRef.current.delete(key); }
    pendingCellPatchesRef.current.delete(key);
    cellWriteSeqRef.current.set(key, (cellWriteSeqRef.current.get(key) ?? 0) + 1);
    try {
      const updated = await transport.rpc<CollabTableDoc>("collab_table.delete_row", { tableId: activeDoc.id, rowId });
      setActiveDoc(updated);
      syncTableSummary(updated);
      onTablesChanged?.();
    } catch (err) {
      onNotify?.(L(`删除行失败：${(err as Error).message}`, `Delete row failed: ${(err as Error).message}`), "error");
    }
  };

  const handleAddColumn = async (): Promise<void> => {
    if (!activeDoc || !newColName.trim() || busy) return;
    const parsedChoices = columnTypeSupportsChoices(newColType) ? parseColumnChoicesInput(newColChoices) : [];
    const options = newColType === "status"
      ? (parsedChoices.length > 0 ? parsedChoices : [...(isZh ? DEFAULT_STATUS_CHOICES_ZH : DEFAULT_STATUS_CHOICES_EN)])
      : (parsedChoices.length > 0 ? parsedChoices : undefined);
    setBusy(true);
    try {
      const updated = await transport.rpc<CollabTableDoc>("collab_table.add_column", {
        tableId: activeDoc.id, name: newColName.trim(), type: newColType, ...(options ? { options } : {}),
      });
      setActiveDoc(updated);
      syncTableSummary(updated);
      setNewColName("");
      setNewColChoices("");
      onTablesChanged?.();
    } catch (err) {
      onNotify?.(L(`新增列失败：${(err as Error).message}`, `Add column failed: ${(err as Error).message}`), "error");
    } finally { setBusy(false); }
  };

  const handleImport = async (): Promise<void> => {
    if (!importText.trim() || busy) return;
    setBusy(true);
    try {
      const doc = await transport.rpc<CollabTableDoc>("collab_table.import_text", {
        name: importName.trim() || L(`导入表-${Date.now().toString().slice(-4)}`, `Imported-${Date.now().toString().slice(-4)}`),
        format: importFormat, content: importText,
      });
      setActiveDoc(doc);
      setImportOpen(false);
      setImportName("");
      setImportText("");
      await loadList(doc.id);
      onTablesChanged?.();
      onNotify?.(L(`已导入「${doc.name}」（${doc.rows.length} 行）`, `Imported "${doc.name}" (${doc.rows.length} rows)`), "success");
    } catch (err) {
      onNotify?.(L(`导入失败：${(err as Error).message}`, `Import failed: ${(err as Error).message}`), "error");
    } finally { setBusy(false); }
  };

  const handleExport = async (format: "csv" | "jsonl"): Promise<void> => {
    if (!activeDoc) return;
    await flushAllPendingCells();
    try {
      const res = await transport.rpc<{ content: string; fileName: string }>("collab_table.export_text", { tableId: activeDoc.id, format });
      const url = URL.createObjectURL(new Blob([res.content], { type: "text/plain;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = url; a.download = res.fileName; a.click();
      URL.revokeObjectURL(url);
      onNotify?.(L(`已导出 ${res.fileName}`, `Exported ${res.fileName}`), "success");
    } catch (err) {
      onNotify?.(L(`导出失败：${(err as Error).message}`, `Export failed: ${(err as Error).message}`), "error");
    }
  };

  const visibleRows = useMemo(
    () => filterAndSortCollabRows({ doc: activeDoc, query: filterQuery, statusFilter, sort: sortState }),
    [activeDoc, filterQuery, statusFilter, sortState],
  );

  if (!open) return null;
  const inline = Boolean(props.inline);

  const shellContent = (
    <div className={`editor-modal-shell${maximized || inline ? " maximized" : ""}${inline ? " collab-inline-shell" : ""}`}>
      <header className="collab-header">
        <div className="collab-header-title">
          <UiIcon name="database" size={15} />
          <strong>{L("共享结构化协同工作板", "Collaborative Table & Board")}</strong>
          {activeDoc && <span className="tag">{activeDoc.rows.length} {L("行", "rows")}</span>}
        </div>
        <div className="collab-header-actions">
          {activeDoc && (
            <>
              <button type="button" className={`btn tiny${copiedUri ? " is-copied" : ""}`} data-testid="collab-copy-uri-btn" title={formatCollabTableUri(activeDoc.id)} onClick={() => void handleCopyUri()}>
                <UiIcon name={copiedUri ? "check" : "copy"} size={11} /> {copiedUri ? L("已复制", "Copied") : L("复制 URI", "Copy URI")}
              </button>
              <button type="button" className="btn tiny" data-testid="collab-table-open-editor-btn" onClick={() => dispatchOpenWorkspaceFile({ path: `.calcite/tables/${activeDoc.id}.json` })}>
                <UiIcon name="code" size={11} /> {L("在编辑器打开", "Open JSON")}
              </button>
              <button
                type="button" className="btn tiny" data-testid="collab-table-send-ai-btn"
                onClick={() => {
                  const cols = activeDoc.columns.map((c) => c.name || c.id).join(", ");
                  dispatchAssistantPrompt(L(
                    `请读取协作表 \`table://${activeDoc.id}\`（「${activeDoc.name}」，${activeDoc.rows.length} 行，列：${cols}）并结合当前任务分析。`,
                    `Please inspect collaborative table \`table://${activeDoc.id}\` ("${activeDoc.name}", ${activeDoc.rows.length} rows, cols: ${cols}).`,
                  ));
                }}
              >
                <UiIcon name="sparkles" size={11} /> {L("发给 AI", "Send to AI")}
              </button>
              <button type="button" className="btn tiny ghost collab-delete-table-btn" data-testid="collab-delete-table-btn" disabled={busy} title={L("删除当前协同表", "Delete current table")} onClick={handleDeleteTable}>
                <UiIcon name="trash" size={11} /> {L("删表", "Delete")}
              </button>
            </>
          )}
          <button type="button" className="btn tiny" data-testid="collab-table-import-toggle" onClick={() => setImportOpen((v) => !v)}>
            <UiIcon name="upload" size={11} /> {L("导入 CSV/JSONL", "Import CSV/JSONL")}
          </button>
          <button type="button" className="btn tiny" data-testid="collab-table-export-csv" disabled={!activeDoc} onClick={() => void handleExport("csv")}>{L("导出 CSV", "Export CSV")}</button>
          <button type="button" className="btn tiny" data-testid="collab-table-export-jsonl" disabled={!activeDoc} onClick={() => void handleExport("jsonl")}>{L("导出 JSONL", "Export JSONL")}</button>
          {!inline && (
            <>
              <button type="button" className="btn tiny" onClick={() => setMaximized((v) => !v)}>{maximized ? L("还原", "Restore") : L("全屏", "Maximize")}</button>
              <button type="button" className="btn tiny ghost" data-testid="collab-table-close" onClick={onClose}><UiIcon name="close" size={11} /></button>
            </>
          )}
        </div>
      </header>

      {!tablePrefs.enabled ? (
        <div className="collab-disabled-notice">
          {L("共享协同数据表已在「设置 → 工作台工具」中停用。", "Collaborative Table is disabled in Settings -> Workbench Tools.")}
        </div>
      ) : (
        <div className="collab-body-grid">
          <aside className="collab-sidebar">
            <span className="eyebrow" style={{ margin: 0 }}>{L("工作区数据板", "Workspace Tables")}</span>
            <div className="collab-sidebar-list">
              {tables.map((tb) => (
                <button
                  key={tb.id} type="button"
                  className={`collab-table-item${activeDoc?.id === tb.id ? " is-active" : ""}`}
                  data-testid={`collab-table-item-${tb.id}`}
                  onClick={() => void flushAllPendingCells().then(() => loadTableDoc(tb.id))}
                >
                  <strong>{localizeKnowledgeTitle(tb.name, isZh)}</strong>
                  <span className="hint">{tb.rowCount} {L("行", "rows")} · {tb.columnCount} {L("列", "cols")}</span>
                </button>
              ))}
            </div>
            <div className="collab-sidebar-create">
              <input
                type="text" data-testid="collab-table-new-name" value={newTableName}
                placeholder={L("新建表名称…", "New table name…")}
                onChange={(e) => setNewTableName(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) void handleCreateTable(); }}
              />
              <button type="button" className="btn small primary" data-testid="collab-table-create-btn" disabled={!newTableName.trim() || busy} onClick={() => void handleCreateTable()}>
                <UiIcon name="plus" size={12} /> {L("新建协同表", "New Table")}
              </button>
            </div>
          </aside>

          <div className="collab-main-pane">
            {importOpen && (
              <CollabTableImportPanel
                L={L} busy={busy} importFormat={importFormat} importName={importName} importText={importText}
                onImportFormatChange={setImportFormat} onImportNameChange={setImportName} onImportTextChange={setImportText}
                onSubmitImport={() => void handleImport()}
              />
            )}

            <CollabTableToolbar
              activeDoc={activeDoc} busy={busy} isZh={isZh} L={L}
              filterQuery={filterQuery} onFilterQueryChange={setFilterQuery}
              statusFilter={statusFilter} onStatusFilterChange={setStatusFilter}
              newColName={newColName} onNewColNameChange={setNewColName}
              newColType={newColType} onNewColTypeChange={setNewColType}
              newColChoices={newColChoices} onNewColChoicesChange={setNewColChoices}
              onAddColumn={() => void handleAddColumn()} onAddRow={() => void handleAddRow()}
              visibleRowCount={visibleRows.length}
            />

            <div className="collab-grid-wrap">
              {activeDoc ? (
                <table className="data-table collab-data-table">
                  <thead>
                    <tr>
                      {activeDoc.columns.map((col) => {
                        const activeSort = sortState?.colId === col.id ? sortState.dir : null;
                        return (
                          <th key={col.id} className={col.type === "number" ? "is-numeric" : undefined} aria-sort={activeSort === "asc" ? "ascending" : activeSort === "desc" ? "descending" : "none"}>
                            <button type="button" className={`collab-sort-btn${activeSort ? " is-sorted" : ""}`} data-testid={`collab-sort-col-${col.id}`} onClick={() => setSortState((prev) => cycleCollabSort(prev, col.id))}>
                              <span>{localizeCollabColumnName(col.name, isZh)}</span>
                              <span className="collab-sort-indicator" aria-hidden="true">{activeSort === "asc" ? "↑" : activeSort === "desc" ? "↓" : ""}</span>
                            </button>
                          </th>
                        );
                      })}
                      <th style={{ width: 56 }}>{L("操作", "Act")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.map((row) => (
                      <tr key={row.id}>
                        {activeDoc.columns.map((col) => {
                          const val = row.cells[col.id];
                          const safeHref = col.type === "link" ? resolveSafeExternalUrl(val) : null;
                          return (
                            <td key={col.id} className={tablePrefs.compactRows ? "is-compact" : undefined}>
                              {(col.type === "status" || col.type === "tag") && col.options && col.options.length > 0 ? (
                                <CalciteSelect
                                  value={String(val ?? col.options[0])}
                                  ariaLabel={localizeCollabColumnName(col.name, isZh)}
                                  onValueChange={(next) => handleCellChange(row.id, col.id, next, true)}
                                  options={col.options.map((opt) => ({ value: opt, label: col.type === "status" ? localizeCollabStatusLabel(opt, isZh) : opt }))}
                                />
                              ) : col.type === "check" ? (
                                <input type="checkbox" checked={Boolean(val)} aria-label={localizeCollabColumnName(col.name, isZh)} onChange={(e) => handleCellChange(row.id, col.id, e.target.checked, true)} />
                              ) : col.type === "number" ? (
                                <input
                                  type="text" inputMode="decimal" className="collab-cell-input is-number"
                                  value={val === undefined || val === null ? "" : String(val)}
                                  onChange={(e) => handleCellChange(row.id, col.id, parseNumericCellInput(e.target.value), false)}
                                  onBlur={() => void flushRowPatch(activeDoc.id, row.id)}
                                />
                              ) : col.type === "link" ? (
                                <div className="collab-link-cell">
                                  <input
                                    type="text" className="collab-cell-input"
                                    value={row.updatedBy === "system" ? localizeCollabSeedCell(String(val ?? ""), isZh) : String(val ?? "")}
                                    onChange={(e) => handleCellChange(row.id, col.id, e.target.value, false)}
                                    onBlur={() => void flushRowPatch(activeDoc.id, row.id)}
                                  />
                                  {safeHref && (
                                    <a href={safeHref} target="_blank" rel="noopener noreferrer" className="collab-link-ext-btn" data-testid={`collab-link-open-${row.id}-${col.id}`} aria-label={L("在新标签页打开链接", "Open external link")} title={safeHref}>
                                      <UiIcon name="external-link" size={11} />
                                    </a>
                                  )}
                                </div>
                              ) : (
                                <input
                                  type="text" className="collab-cell-input"
                                  value={row.updatedBy === "system" ? localizeCollabSeedCell(String(val ?? ""), isZh) : String(val ?? "")}
                                  onChange={(e) => handleCellChange(row.id, col.id, e.target.value, false)}
                                  onBlur={() => void flushRowPatch(activeDoc.id, row.id)}
                                />
                              )}
                            </td>
                          );
                        })}
                        <td>
                          <button type="button" className="btn tiny ghost" aria-label={L("删除行", "Delete row")} onClick={() => void handleDeleteRow(row.id)}>
                            <UiIcon name="trash" size={11} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="empty-box" style={{ margin: 16 }}>{L("请选择或新建一张共享协同数据表。", "Select or create a collaborative table.")}</div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );

  if (inline) {
    return (
      <div data-testid="collab-table-modal" style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%", minHeight: 0 }}>
        {shellContent}
        {confirmDialog.dialog}
      </div>
    );
  }

  return (
    <div className="editor-modal-backdrop" data-testid="collab-table-modal" role="dialog" aria-modal="true" aria-label={L("共享协同数据表", "Collaborative Structured Table")} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      {shellContent}
      {confirmDialog.dialog}
    </div>
  );
}
