/**
 * Pure sort, filter, status-facet, numeric/link formatting, and URI helpers
 * for `CollabTableModal` (zero React / DOM runtime deps so Node tests import directly).
 */

export type CollabColumnType = "text" | "status" | "tag" | "owner" | "number" | "link" | "check";

export interface CollabColumn {
  id: string;
  name: string;
  type: CollabColumnType;
  options?: string[];
}

export interface CollabRow {
  id: string;
  cells: Record<string, string | number | boolean>;
  updatedAt: number;
  updatedBy?: string;
}

export interface CollabTableDoc {
  id: string;
  name: string;
  description?: string;
  columns: CollabColumn[];
  rows: CollabRow[];
  updatedAt: number;
}

export interface CollabTableSummary {
  id: string;
  name: string;
  description?: string;
  columnCount: number;
  rowCount: number;
  updatedAt: number;
}

export type CollabSortDir = "asc" | "desc";

export interface CollabSortState {
  colId: string;
  dir: CollabSortDir;
}

export interface CollabStatusFacet {
  value: string;
  count: number;
}

export interface CollabColumnTypeDescriptor {
  readonly value: CollabColumnType;
  readonly labelZh: string;
  readonly labelEn: string;
}

export const COLLAB_COLUMN_TYPE_OPTIONS: readonly CollabColumnTypeDescriptor[] = Object.freeze([
  { value: "text", labelZh: "文本", labelEn: "Text" },
  { value: "status", labelZh: "状态", labelEn: "Status" },
  { value: "tag", labelZh: "标签", labelEn: "Tag" },
  { value: "owner", labelZh: "负责人", labelEn: "Owner" },
  { value: "number", labelZh: "数值", labelEn: "Number" },
  { value: "link", labelZh: "链接", labelEn: "Link" },
  { value: "check", labelZh: "勾选", labelEn: "Check" },
]);

export const DEFAULT_STATUS_CHOICES_ZH: readonly string[] = Object.freeze(["待办", "进行中", "已完成"]);
export const DEFAULT_STATUS_CHOICES_EN: readonly string[] = Object.freeze(["To Do", "In Progress", "Done"]);

export function isCollabColumnType(raw: string): raw is CollabColumnType {
  return COLLAB_COLUMN_TYPE_OPTIONS.some((opt) => opt.value === raw);
}

export function columnTypeSupportsChoices(type: CollabColumnType): boolean {
  return type === "status" || type === "tag";
}

export function parseColumnChoicesInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，;；]+/)) {
    const clean = part.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function formatCollabTableUri(tableId: string): string {
  return `table://${tableId.trim()}`;
}

export function cycleCollabSort(current: CollabSortState | null, colId: string): CollabSortState | null {
  if (!current || current.colId !== colId) return { colId, dir: "asc" };
  if (current.dir === "asc") return { colId, dir: "desc" };
  return null;
}

export function findPrimaryStatusColumn(columns: readonly CollabColumn[]): CollabColumn | null {
  return columns.find((col) => col.type === "status") ?? null;
}

export function computeStatusFacets(
  doc: Pick<CollabTableDoc, "columns" | "rows"> | null,
): { statusColId: string; total: number; facets: CollabStatusFacet[] } | null {
  if (!doc) return null;
  const statusCol = findPrimaryStatusColumn(doc.columns);
  if (!statusCol) return null;

  const counts = new Map<string, number>();
  for (const opt of statusCol.options ?? []) {
    const clean = opt.trim();
    if (clean && !counts.has(clean)) counts.set(clean, 0);
  }
  for (const row of doc.rows) {
    const val = String(row.cells[statusCol.id] ?? "").trim();
    if (!val) continue;
    counts.set(val, (counts.get(val) ?? 0) + 1);
  }

  const facets: CollabStatusFacet[] = [];
  for (const [value, count] of counts.entries()) {
    facets.push({ value, count });
  }
  return { statusColId: statusCol.id, total: doc.rows.length, facets };
}

export function compareCollabCellValues(a: unknown, b: unknown, colType: CollabColumnType): number {
  if (colType === "check") {
    return Number(Boolean(a)) - Number(Boolean(b));
  }
  const sa = a === undefined || a === null ? "" : String(a).trim();
  const sb = b === undefined || b === null ? "" : String(b).trim();
  if (sa === "" && sb === "") return 0;
  if (sa === "") return 1;
  if (sb === "") return -1;

  if (colType === "number") {
    const na = Number(sa);
    const nb = Number(sb);
    const aNum = Number.isFinite(na);
    const bNum = Number.isFinite(nb);
    if (aNum && bNum) return na - nb;
    if (aNum !== bNum) return aNum ? -1 : 1;
  }

  return sa.localeCompare(sb, undefined, { numeric: true, sensitivity: "base" });
}

export function filterAndSortCollabRows(args: {
  doc: Pick<CollabTableDoc, "columns" | "rows"> | null;
  query: string;
  statusFilter: string | null;
  sort: CollabSortState | null;
}): CollabRow[] {
  const { doc, query, statusFilter, sort } = args;
  if (!doc) return [];

  const statusCol = statusFilter ? findPrimaryStatusColumn(doc.columns) : null;
  const q = query.trim().toLowerCase();

  const filtered = doc.rows.filter((row) => {
    if (statusCol && statusFilter !== null) {
      if (String(row.cells[statusCol.id] ?? "").trim() !== statusFilter) return false;
    }
    if (!q) return true;
    return Object.values(row.cells).some((v) => String(v ?? "").toLowerCase().includes(q));
  });

  if (!sort) return filtered;
  const sortCol = doc.columns.find((c) => c.id === sort.colId);
  if (!sortCol) return filtered;
  const factor = sort.dir === "asc" ? 1 : -1;

  return filtered
    .map((row, idx) => ({ row, idx }))
    .sort((left, right) => {
      const cmp = compareCollabCellValues(
        left.row.cells[sort.colId],
        right.row.cells[sort.colId],
        sortCol.type,
      );
      return cmp !== 0 ? cmp * factor : left.idx - right.idx;
    })
    .map((entry) => entry.row);
}

export function defaultCellValueForColumn(col: CollabColumn, isZh: boolean): string | number | boolean {
  if (col.type === "status") return col.options?.[0] ?? (isZh ? "待办" : "To Do");
  if (col.type === "check") return false;
  return "";
}

export function parseNumericCellInput(raw: string): string | number {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  return raw;
}

export function resolveSafeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (/^https?:\/\/\S+$/i.test(trimmed)) return trimmed;
  return null;
}

export function computeCollabTableStats(
  doc: Pick<CollabTableDoc, "columns" | "rows"> | null,
  visibleRows: number,
): { totalRows: number; visibleRows: number; columnCount: number } {
  return {
    totalRows: doc?.rows.length ?? 0,
    visibleRows,
    columnCount: doc?.columns.length ?? 0,
  };
}
