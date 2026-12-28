/**
 * @calcite/daemon —— 共享结构化数据表 / 协同工作板持久化存储（CollabTableStore）。
 *
 * 落盘目录：`<workspace>/.calcite/tables/<tableId>.json`
 * - 零 SQL 门槛、零原生数据库依赖，原生支持人类与多个 Agent 共同读写结构化表格；
 * - 内置 RFC-4180 多行 CSV / JSONL 双向导入导出，既可作为多 Agent 任务/产物协同板，也可直接查看与编辑本地结构化数据表；
 * - 确定性唯一列 ID 生成（中文/非 ASCII 表头永不碰撞）+ 进程内按表路径串行写锁。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeFileAtomic } from "@calcite/store";

export type CollabColumnType = "text" | "status" | "tag" | "owner" | "number" | "link" | "check";

export interface CollabTableColumn {
  id: string;
  name: string;
  type: CollabColumnType;
  options?: string[];
}

export interface CollabTableRow {
  id: string;
  cells: Record<string, string | number | boolean>;
  updatedAt: number;
  updatedBy?: string;
}

export interface CollabTableDoc {
  schemaVersion: 1;
  id: string;
  name: string;
  description?: string;
  columns: CollabTableColumn[];
  rows: CollabTableRow[];
  createdAt: number;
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

const FORBIDDEN_COLUMN_IDS = new Set(["__proto__", "constructor", "prototype"]);
let tableIdSeq = 0;
let rowIdSeq = 0;

/** 按表落盘路径维度的进程内写串行锁（跨同工作区多个 store 实例共享）。 */
const tableWriteQueues = new Map<string, Promise<void>>();

function normalizeLockKey(filePath: string): string {
  const abs = resolve(filePath);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function cleanTableId(raw: string): string {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}

function sanitizeNewTableId(raw: string): string {
  const cleaned = cleanTableId(raw);
  return cleaned || `table-${Date.now().toString(36)}-${++tableIdSeq}`;
}

/**
 * 确定性生成唯一列 ID：
 * - 提取 ASCII 标识部分作为可读前缀；
 * - 纯中文 / 非 ASCII 表头回退 `col_${index + 1}`，绝不用时间戳导致同毫秒批量碰撞；
 * - 通过 `usedIds` 去重，遇冲突自动追加 `_${suffix}`，并拦截原型污染键名。
 */
export function generateUniqueColumnId(rawHeader: string, index: number, usedIds: Set<string>): string {
  const asciiSlug = rawHeader
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  let base = asciiSlug || `col_${index + 1}`;
  if (FORBIDDEN_COLUMN_IDS.has(base)) {
    base = `col_${index + 1}`;
  }
  let candidate = base;
  let suffix = 2;
  while (usedIds.has(candidate) || FORBIDDEN_COLUMN_IDS.has(candidate)) {
    candidate = `${base}_${suffix++}`;
  }
  usedIds.add(candidate);
  return candidate;
}

/**
 * RFC-4180 多行 CSV 解析器：
 * - 完整保留带引号单元格内的换行符（`\n` / `\r\n`）、逗号与转义双引号 `""`；
 * - 剥离可选 UTF-8 BOM；忽略记录外的纯空白行。
 */
export function parseCsvRecords(content: string): string[][] {
  const text = content.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;
  let rowHasQuotedField = false;

  const flushRow = (): void => {
    row.push(field);
    field = "";
    fieldStarted = false;
    const isBlankRow = !rowHasQuotedField && row.length === 1 && row[0]!.trim() === "";
    if (!isBlankRow) {
      rows.push(row);
    }
    row = [];
    rowHasQuotedField = false;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      rowHasQuotedField = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      fieldStarted = false;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      flushRow();
    } else {
      field += ch;
      fieldStarted = true;
    }
  }

  if (fieldStarted || field.length > 0 || row.length > 0) {
    flushRow();
  }
  return rows;
}

function escapeCsvCell(val: string | number | boolean | undefined): string {
  const str = val === undefined || val === null ? "" : String(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export class CollabTableStore {
  private readonly getWorkspaceDir: () => string;

  constructor(getWorkspaceDir: () => string) {
    this.getWorkspaceDir = getWorkspaceDir;
  }

  private tablesDir(): string {
    const dir = join(this.getWorkspaceDir(), ".calcite", "tables");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private existingTableFilePath(tableId: string): string {
    const cleaned = cleanTableId(tableId);
    if (!cleaned) {
      throw new Error(`Invalid collaborative table ID: "${tableId}".`);
    }
    return join(this.tablesDir(), `${cleaned}.json`);
  }

  private saveDoc(doc: CollabTableDoc): CollabTableDoc {
    doc.updatedAt = Date.now();
    writeFileAtomic(this.existingTableFilePath(doc.id), JSON.stringify(doc, null, 2));
    return doc;
  }

  /**
   * 针对指定表（或整个 store）获取异步写串行锁，防止并发 read-modify-write 相互覆盖。
   * 异常不会毒化队列，所有后续等待者仍会按 FIFO 顺序安全执行。
   */
  async withTableLock<T>(tableKey: string, fn: () => T | Promise<T>): Promise<T> {
    const lockKey = normalizeLockKey(
      tableKey === "*" ? this.tablesDir() : this.existingTableFilePath(tableKey),
    );
    const prev = tableWriteQueues.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const tail = prev.then(() => gate);
    tableWriteQueues.set(lockKey, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (tableWriteQueues.get(lockKey) === tail) {
        tableWriteQueues.delete(lockKey);
      }
    }
  }

  private ensureSeedTable(): void {
    const dir = this.tablesDir();
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    if (files.length > 0) return;
    const now = Date.now();
    const seed: CollabTableDoc = {
      schemaVersion: 1,
      id: "project-collab-board",
      name: "项目协同与产物跟踪表",
      description: "人类与多 Agent 共享的结构化协同工作板（支持状态跟踪、产物链接、CSV/JSONL 互通）",
      columns: [
        { id: "title", name: "事项 / 资产名称", type: "text" },
        { id: "status", name: "状态", type: "status", options: ["待办", "进行中", "待验收", "已完成", "需返工"] },
        { id: "owner", name: "负责人 / Agent", type: "owner" },
        { id: "artifact", name: "关联产物 / 路径", type: "link" },
        { id: "notes", name: "协同批注", type: "text" },
      ],
      rows: [
        {
          id: "row_seed_1",
          cells: {
            title: "初始化工作区与核心任务拆解",
            status: "进行中",
            owner: "主控 Agent",
            artifact: "@workspace",
            notes: "可直接在此行补充需求或验收结论，人类与监督 Agent 共享可见。",
          },
          updatedAt: now,
          updatedBy: "system",
        },
      ],
      createdAt: now,
      updatedAt: now,
    };
    this.saveDoc(seed);
  }

  list(): CollabTableSummary[] {
    this.ensureSeedTable();
    const dir = this.tablesDir();
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    const out: CollabTableSummary[] = [];
    for (const file of files) {
      try {
        const parsed = JSON.parse(readFileSync(join(dir, file), "utf8")) as CollabTableDoc;
        if (parsed && parsed.id && Array.isArray(parsed.columns) && Array.isArray(parsed.rows)) {
          out.push({
            id: parsed.id,
            name: parsed.name || parsed.id,
            ...(parsed.description ? { description: parsed.description } : {}),
            columnCount: parsed.columns.length,
            rowCount: parsed.rows.length,
            updatedAt: parsed.updatedAt ?? 0,
          });
        }
      } catch {
        /* skip malformed */
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(tableId: string): CollabTableDoc {
    this.ensureSeedTable();
    const fp = this.existingTableFilePath(tableId);
    if (!existsSync(fp)) {
      throw new Error(`Collaborative table "${tableId}" not found.`);
    }
    return JSON.parse(readFileSync(fp, "utf8")) as CollabTableDoc;
  }

  create(input: {
    id?: string;
    name: string;
    description?: string;
    columns?: CollabTableColumn[];
    rows?: CollabTableRow[];
  }): CollabTableDoc {
    const name = (input.name ?? "").trim();
    if (!name) throw new Error("Table name cannot be empty.");
    const baseId = sanitizeNewTableId(cleanTableId(input.id ?? "") || name);
    let id = baseId;
    let suffix = 2;
    while (existsSync(this.existingTableFilePath(id))) {
      id = `${baseId}-${suffix++}`;
    }
    const now = Date.now();
    let columns: CollabTableColumn[];
    if (input.columns && input.columns.length > 0) {
      const usedColIds = new Set<string>();
      columns = input.columns.map((col, idx) => {
        const rawName = typeof col.name === "string" ? col.name.trim() : "";
        const rawId = typeof col.id === "string" ? col.id.trim() : "";
        const safeId = generateUniqueColumnId(rawId || rawName, idx, usedColIds);
        return {
          ...col,
          id: safeId,
          name: rawName || safeId,
          type: col.type ?? "text",
        };
      });
    } else {
      columns = [
        { id: "title", name: "名称", type: "text" },
        { id: "status", name: "状态", type: "status", options: ["待办", "进行中", "已完成"] },
        { id: "owner", name: "负责人", type: "owner" },
        { id: "notes", name: "备注", type: "text" },
      ];
    }
    const doc: CollabTableDoc = {
      schemaVersion: 1,
      id,
      name,
      ...(input.description?.trim() ? { description: input.description.trim() } : {}),
      columns,
      rows: input.rows ?? [],
      createdAt: now,
      updatedAt: now,
    };
    return this.saveDoc(doc);
  }

  createSerialized(input: {
    id?: string;
    name: string;
    description?: string;
    columns?: CollabTableColumn[];
    rows?: CollabTableRow[];
  }): Promise<CollabTableDoc> {
    return this.withTableLock("*", () => this.create(input));
  }

  upsertRow(input: {
    tableId: string;
    rowId?: string;
    cells: Record<string, string | number | boolean>;
    updatedBy?: string;
  }): CollabTableDoc {
    const doc = this.get(input.tableId);
    const now = Date.now();
    if (input.rowId) {
      const idx = doc.rows.findIndex((r) => r.id === input.rowId);
      if (idx >= 0) {
        doc.rows[idx] = {
          ...doc.rows[idx]!,
          cells: { ...doc.rows[idx]!.cells, ...input.cells },
          updatedAt: now,
          ...(input.updatedBy ? { updatedBy: input.updatedBy } : {}),
        };
        return this.saveDoc(doc);
      }
    }
    doc.rows.push({
      id:
        input.rowId?.trim() ||
        `row_${now.toString(36)}_${++rowIdSeq}_${Math.random().toString(36).slice(2, 6)}`,
      cells: { ...input.cells },
      updatedAt: now,
      ...(input.updatedBy ? { updatedBy: input.updatedBy } : {}),
    });
    return this.saveDoc(doc);
  }

  upsertRowSerialized(input: {
    tableId: string;
    rowId?: string;
    cells: Record<string, string | number | boolean>;
    updatedBy?: string;
  }): Promise<CollabTableDoc> {
    return this.withTableLock(input.tableId, () => this.upsertRow(input));
  }

  deleteRow(tableId: string, rowId: string): CollabTableDoc {
    const doc = this.get(tableId);
    doc.rows = doc.rows.filter((r) => r.id !== rowId);
    return this.saveDoc(doc);
  }

  deleteRowSerialized(tableId: string, rowId: string): Promise<CollabTableDoc> {
    return this.withTableLock(tableId, () => this.deleteRow(tableId, rowId));
  }

  addColumn(tableId: string, column: { id?: string; name: string; type?: CollabColumnType; options?: string[] }): CollabTableDoc {
    const doc = this.get(tableId);
    const colName = column.name.trim();
    if (!colName) throw new Error("Column name cannot be empty.");
    const usedIds = new Set(doc.columns.map((c) => c.id));
    const colId = generateUniqueColumnId(column.id || colName, doc.columns.length, usedIds);
    doc.columns.push({
      id: colId,
      name: colName,
      type: column.type ?? "text",
      ...(column.options ? { options: column.options } : {}),
    });
    return this.saveDoc(doc);
  }

  addColumnSerialized(
    tableId: string,
    column: { id?: string; name: string; type?: CollabColumnType; options?: string[] },
  ): Promise<CollabTableDoc> {
    return this.withTableLock(tableId, () => this.addColumn(tableId, column));
  }

  deleteTable(tableId: string): { ok: boolean } {
    const fp = this.existingTableFilePath(tableId);
    if (!existsSync(fp)) return { ok: false };
    rmSync(fp, { force: true });
    return { ok: true };
  }

  deleteTableSerialized(tableId: string): Promise<{ ok: boolean }> {
    return this.withTableLock(tableId, () => this.deleteTable(tableId));
  }

  importText(input: { name: string; format: "csv" | "jsonl"; content: string }): CollabTableDoc {
    const now = Date.now();
    if (input.format === "jsonl") {
      const lines = input.content
        .replace(/^\uFEFF/, "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length === 0) throw new Error("Import content is empty.");
      const objects = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      const keySet = new Set<string>();
      for (const obj of objects) {
        if (obj && typeof obj === "object") {
          for (const k of Object.keys(obj)) {
            if (!FORBIDDEN_COLUMN_IDS.has(k)) keySet.add(k);
          }
        }
      }
      const usedColIds = new Set<string>();
      const colSpecs = [...keySet].map((rawKey, idx) => ({
        rawKey,
        col: {
          id: generateUniqueColumnId(rawKey, idx, usedColIds),
          name: rawKey,
          type: "text" as const,
        },
      }));
      const columns: CollabTableColumn[] = colSpecs.map((s) => s.col);
      const rows: CollabTableRow[] = objects.map((obj, idx) => {
        const cells: Record<string, string | number | boolean> = {};
        for (const { rawKey, col } of colSpecs) {
          const v = obj?.[rawKey];
          cells[col.id] =
            typeof v === "string" || typeof v === "number" || typeof v === "boolean"
              ? v
              : v === undefined || v === null
                ? ""
                : JSON.stringify(v);
        }
        return { id: `row_imp_${idx + 1}`, cells, updatedAt: now, updatedBy: "import" };
      });
      return this.create({ name: input.name, description: "Imported from JSONL", columns, rows });
    }

    // RFC-4180 多行 CSV 解析 + 确定性唯一列 ID 生成
    const records = parseCsvRecords(input.content);
    if (records.length === 0) throw new Error("Import content is empty.");
    const header = records[0]!;
    const usedColIds = new Set<string>();
    const columns: CollabTableColumn[] = header.map((h, i) => ({
      id: generateUniqueColumnId(h, i, usedColIds),
      name: h.trim() || `列 ${i + 1}`,
      type: "text",
    }));
    const rows: CollabTableRow[] = records.slice(1).map((vals, idx) => {
      const cells: Record<string, string | number | boolean> = {};
      columns.forEach((col, i) => {
        cells[col.id] = vals[i] ?? "";
      });
      return { id: `row_csv_${idx + 1}`, cells, updatedAt: now, updatedBy: "import" };
    });
    return this.create({ name: input.name, description: "Imported from CSV", columns, rows });
  }

  importTextSerialized(input: { name: string; format: "csv" | "jsonl"; content: string }): Promise<CollabTableDoc> {
    return this.withTableLock("*", () => this.importText(input));
  }

  exportText(tableId: string, format: "csv" | "jsonl"): { format: "csv" | "jsonl"; content: string; fileName: string } {
    const doc = this.get(tableId);
    if (format === "jsonl") {
      const lines = doc.rows.map((r) => {
        const obj: Record<string, unknown> = {};
        for (const col of doc.columns) {
          obj[col.id] = r.cells[col.id] ?? "";
        }
        return JSON.stringify(obj);
      });
      return { format, content: lines.join("\n"), fileName: `${doc.id}.jsonl` };
    }
    const header = doc.columns.map((c) => escapeCsvCell(c.name)).join(",");
    const body = doc.rows.map((r) => doc.columns.map((c) => escapeCsvCell(r.cells[c.id])).join(","));
    return { format, content: [header, ...body].join("\n"), fileName: `${doc.id}.csv` };
  }
}
