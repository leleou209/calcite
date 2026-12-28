/**
 * Collab Table Toolbar: search filter, typed add-column bar (all 7 backend column types +
 * optional comma-separated choices for `status`/`tag`), and status facet filter pills.
 */
import { useMemo } from "react";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { localizeCollabStatusLabel } from "./DataKnowledgePanels.tsx";
import {
  COLLAB_COLUMN_TYPE_OPTIONS,
  columnTypeSupportsChoices,
  computeStatusFacets,
  isCollabColumnType,
  type CollabColumnType,
  type CollabTableDoc,
} from "./collab-table-helpers.ts";

export interface CollabTableToolbarProps {
  activeDoc: CollabTableDoc | null;
  busy: boolean;
  isZh: boolean;
  L: (zh: string, en: string) => string;
  filterQuery: string;
  onFilterQueryChange: (q: string) => void;
  statusFilter: string | null;
  onStatusFilterChange: (next: string | null) => void;
  newColName: string;
  onNewColNameChange: (v: string) => void;
  newColType: CollabColumnType;
  onNewColTypeChange: (t: CollabColumnType) => void;
  newColChoices: string;
  onNewColChoicesChange: (v: string) => void;
  onAddColumn: () => void;
  onAddRow: () => void;
  visibleRowCount: number;
}

export function CollabTableImportPanel(props: {
  L: (zh: string, en: string) => string;
  busy: boolean;
  importFormat: "csv" | "jsonl";
  importName: string;
  importText: string;
  onImportFormatChange: (fmt: "csv" | "jsonl") => void;
  onImportNameChange: (v: string) => void;
  onImportTextChange: (v: string) => void;
  onSubmitImport: () => void;
}) {
  const { L, busy, importFormat, importName, importText, onImportFormatChange, onImportNameChange, onImportTextChange, onSubmitImport } = props;
  return (
    <div className="paper-panel collab-import-panel" data-testid="collab-table-import-panel">
      <div className="collab-import-row">
        <input type="text" value={importName} placeholder={L("导入后的表名称", "Target table name")} onChange={(e) => onImportNameChange(e.target.value)} style={{ width: 200 }} />
        <CalciteSelect
          testId="collab-table-import-format"
          value={importFormat}
          ariaLabel={L("选择导入格式", "Select import format")}
          onValueChange={(v) => onImportFormatChange(v === "jsonl" ? "jsonl" : "csv")}
          options={[{ value: "csv", label: "CSV" }, { value: "jsonl", label: "JSONL" }]}
        />
        <button type="button" className="btn small primary" disabled={!importText.trim() || busy} onClick={onSubmitImport}>
          {L("确认导入", "Import")}
        </button>
      </div>
      <textarea
        rows={4}
        className="mono"
        value={importText}
        placeholder={
          importFormat === "csv"
            ? L("title,status,owner\n任务1,进行中,Agent A", "title,status,owner\nTask 1,In Progress,Agent A")
            : L('{"title":"任务1","status":"进行中"}', '{"title":"Task 1","status":"In Progress"}')
        }
        onChange={(e) => onImportTextChange(e.target.value)}
        style={{ width: "100%", fontSize: 12 }}
      />
    </div>
  );
}

export function CollabTableToolbar(props: CollabTableToolbarProps) {
  const {
    activeDoc,
    busy,
    isZh,
    L,
    filterQuery,
    onFilterQueryChange,
    statusFilter,
    onStatusFilterChange,
    newColName,
    onNewColNameChange,
    newColType,
    onNewColTypeChange,
    newColChoices,
    onNewColChoicesChange,
    onAddColumn,
    onAddRow,
    visibleRowCount,
  } = props;

  const statusFacetInfo = useMemo(() => computeStatusFacets(activeDoc), [activeDoc]);
  const showChoicesInput = columnTypeSupportsChoices(newColType);

  const colTypeOptions = useMemo(
    () =>
      COLLAB_COLUMN_TYPE_OPTIONS.map((opt) => ({
        value: opt.value,
        label: isZh ? opt.labelZh : opt.labelEn,
      })),
    [isZh],
  );

  return (
    <div className="collab-toolbar-stack">
      <div className="collab-toolbar-row">
        <input
          type="text"
          className="collab-filter-input"
          data-testid="collab-table-filter"
          value={filterQuery}
          placeholder={L("搜索任意单元格内容…", "Filter rows…")}
          onChange={(e) => onFilterQueryChange(e.target.value)}
        />
        <div className="collab-toolbar-controls">
          <input
            type="text"
            className="collab-add-col-name"
            data-testid="collab-add-col-name"
            value={newColName}
            placeholder={L("新列名", "New column")}
            onChange={(e) => onNewColNameChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) onAddColumn();
            }}
          />
          <CalciteSelect
            testId="collab-add-col-type"
            className="collab-add-col-type"
            value={newColType}
            ariaLabel={L("新列数据类型", "New column type")}
            onValueChange={(v) => {
              if (isCollabColumnType(v)) onNewColTypeChange(v);
            }}
            options={colTypeOptions}
          />
          {showChoicesInput && (
            <input
              type="text"
              className="collab-add-col-choices"
              data-testid="collab-add-col-choices"
              value={newColChoices}
              placeholder={L("选项（逗号分隔）", "Choices (comma-separated)")}
              onChange={(e) => onNewColChoicesChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) onAddColumn();
              }}
            />
          )}
          <button
            type="button"
            className="btn small"
            data-testid="collab-add-col-btn"
            disabled={!activeDoc || !newColName.trim() || busy}
            onClick={onAddColumn}
          >
            + {L("加列", "Add Col")}
          </button>
          <button
            type="button"
            className="btn small primary"
            data-testid="collab-table-add-row-btn"
            disabled={!activeDoc || busy}
            onClick={onAddRow}
          >
            <UiIcon name="plus" size={12} /> {L("新增一行", "Add Row")}
          </button>
        </div>
      </div>

      {statusFacetInfo && statusFacetInfo.facets.length > 0 && (
        <div className="collab-status-facets" role="group" aria-label={L("按状态快速筛选", "Quick status filter")}>
          <button
            type="button"
            className={`collab-facet-chip${statusFilter === null ? " is-active" : ""}`}
            data-testid="collab-status-chip-all"
            aria-pressed={statusFilter === null}
            onClick={() => onStatusFilterChange(null)}
          >
            <span>{L("全部", "All")}</span>
            <span className="collab-facet-count">{statusFacetInfo.total}</span>
          </button>
          {statusFacetInfo.facets.map((facet) => {
            const active = statusFilter === facet.value;
            return (
              <button
                key={facet.value}
                type="button"
                className={`collab-facet-chip${active ? " is-active" : ""}`}
                data-testid={`collab-status-chip-${facet.value}`}
                aria-pressed={active}
                onClick={() => onStatusFilterChange(active ? null : facet.value)}
              >
                <span>{localizeCollabStatusLabel(facet.value, isZh)}</span>
                <span className="collab-facet-count">{facet.count}</span>
              </button>
            );
          })}
          {activeDoc && visibleRowCount !== activeDoc.rows.length && (
            <span className="collab-facet-summary">
              {L(`显示 ${visibleRowCount} / ${activeDoc.rows.length} 行`, `${visibleRowCount} / ${activeDoc.rows.length} shown`)}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
