/**
 * Vault 工作区共享类型与纯函数（迁自 VaultWorkspacePage.tsx，U09 内部拆分）。
 */
import type { VaultCabinetView } from "../../../components/vault-catalog.ts";

export type VaultFormat = "md" | "csv" | "txt" | "kv";
export type VaultTier = "core" | "active" | "draft";

export interface VaultFileMetaView {
  fileId?: string;
  path: string;
  name: string;
  folder: string;
  format: VaultFormat;
  scope: "global" | "project";
  tier: VaultTier;
  title: string;
  summary: string;
  tags: string[];
  links: string[];
  backlinkCount: number;
  sizeBytes: number;
  hits: number;
  revision: number;
  updatedAt: number;
  updatedBy?: string;
}

export interface VaultTreeView {
  cabinets?: VaultCabinetView[];
  rootDir: string;
  folders: string[];
  files: VaultFileMetaView[];
  allTags: Array<{ tag: string; count: number }>;
  totalFiles: number;
  formatCounts: Record<VaultFormat, number>;
}

export interface VaultKvRecordView {
  value: unknown;
  note?: string;
  tags?: string[];
  updatedAt?: number;
  updatedBy?: string;
}

export interface VaultReadView {
  meta: VaultFileMetaView;
  content: string;
  csv?: { headers: string[]; rows: string[][] };
  kv?: { schemaVersion: 1; description?: string; entries: Record<string, VaultKvRecordView> };
  outgoingLinks: Array<{ raw: string; resolvedPath?: string; resolvedTitle?: string }>;
  backlinks: Array<{ sourcePath: string; sourceTitle: string; snippet: string; line: number }>;
}

export interface VaultOutlineView {
  meta: VaultFileMetaView;
  headings?: Array<{ level: number; text: string; line: number }>;
  csvHeaders?: string[];
  csvRowCount?: number;
  kvKeys?: Array<{ key: string; type: string; note?: string; preview: string }>;
  lineCount?: number;
  outgoingLinks: Array<{ raw: string; resolvedPath?: string; resolvedTitle?: string }>;
  backlinks: Array<{ sourcePath: string; sourceTitle: string; snippet: string; line: number }>;
}

export interface VaultRevisionView {
  revision: number;
  savedAt: number;
  savedBy?: string;
  sizeBytes: number;
  content: string;
}

export interface ProjectVaultFileItem {
  id: string;
  title: string;
  relPath: string;
  format: VaultFormat;
  exists: boolean;
  sizeBytes: number;
  updatedAt: number | null;
  summary: string;
}

export interface CollabTableListItem {
  id: string;
  name: string;
  rowCount: number;
  columnCount: number;
  updatedAt: number;
}

export type VaultSelectionTarget =
  | { kind: "global"; path: string }
  | { kind: "project"; relPath: string }
  | { kind: "playbook"; bookId: string; layer?: "anchors" | "recipes" | "rules" }
  | { kind: "table"; tableId?: string };

export function formatBadgeText(fmt: VaultFormat): string {
  return fmt.toUpperCase();
}

export function tierLabel(tier: VaultTier, isZh: boolean): string {
  if (tier === "core") return isZh ? "核心" : "Core";
  if (tier === "draft") return isZh ? "暂存" : "Draft";
  return isZh ? "常用" : "Active";
}

export function formatRelTime(ts: number | null | undefined, isZh: boolean): string {
  if (!ts) return isZh ? "未创建" : "Not created";
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return isZh ? "刚刚" : "just now";
  if (mins < 60) return isZh ? `${mins} 分钟前` : `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return isZh ? `${hrs} 小时前` : `${hrs}h ago`;
  return isZh ? `${Math.floor(hrs / 24)} 天前` : `${Math.floor(hrs / 24)}d ago`;
}

/** 将 [[wikilink]] 与 [[wikilink|alias]] 预处理为安全哈希链接，供 react-markdown 渲染可点双链药丸。 */
export function preprocessWikiLinks(md: string): string {
  return md.replace(/\[\[([^\]|#]+)(?:#([^\]|]*))?(?:\|([^\]]*))?\]\]/g, (_m, target, _sec, alias) => {
    const cleanTarget = String(target).trim();
    const label = String(alias || cleanTarget).trim();
    return `[${label}](#vault-link=${encodeURIComponent(cleanTarget)})`;
  });
}

export function parseCsvClient(raw: string): { headers: string[]; rows: string[][] } {
  const text = raw.replace(/^\uFEFF/, "");
  const allRows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      allRows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    allRows.push(row);
  }
  const nonEmpty = allRows.filter((r) => !(r.length === 1 && r[0] === ""));
  if (nonEmpty.length === 0) return { headers: ["列 1", "列 2"], rows: [] };
  const headers = nonEmpty[0]!.map((h) => h.trim());
  const rows = nonEmpty.slice(1).map((r) => {
    const next = [...r];
    while (next.length < headers.length) next.push("");
    return next;
  });
  return { headers, rows };
}

export function serializeCsvClient(headers: string[], rows: string[][]): string {
  const esc = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return `${[headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))].join("\n")}\n`;
}
