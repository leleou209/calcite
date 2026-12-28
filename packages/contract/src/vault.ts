/**
 * @calcite/contract —— 全局 Obsidian 式多格式记忆知识仓库契约（Global Vault）。
 *
 * 设计核心：
 * - 内容不限：全局记忆、方法论、避坑复盘、使用手册、参数对照、配置键值皆可自由收纳；
 * - 原生四格式：`md`（Markdown + [[双链]] + #标签）/ `csv`（二维表）/ `txt`（纯文本）/ `kv`（键值存储 `.kv.json`）；
 * - 真实文件落盘于 `~/.calcite/vault/`（可用任何外部编辑器或 Obsidian 直接打开）；
 * - 四级深度渐进披露（L0 馆址提示 → L1 目录树摘要 → L2 大纲/反链/跨库检索 → L3 按需读全文或切片）；
 * - 免审批动态写入 + 自动修订快照回滚（防止弱模型改坏好记忆）。
 */

export type VaultFileFormat = "md" | "csv" | "txt" | "kv";

export type VaultScope = "global" | "project";

/** 文件重要度/成熟度三级：core（核心置顶）> active（常用实战）> draft（暂存草稿）。 */
export type VaultFileTier = "core" | "active" | "draft";

export interface VaultKvRecord {
  value: string | number | boolean | Record<string, unknown> | unknown[];
  note?: string;
  tags?: string[];
  updatedAt?: number;
  updatedBy?: string;
}

export interface VaultKvDocument {
  schemaVersion: 1;
  description?: string;
  entries: Record<string, VaultKvRecord>;
}

export interface VaultFileMeta {
  /** 稳定引用 fileId://<fileId>，在仓库内移动时保持不变。 */
  fileId?: string;
  /** POSIX 相对路径（如 `记忆与偏好/用户习惯.md`、`配置/快捷映射.kv.json`）。 */
  path: string;
  name: string;
  folder: string;
  format: VaultFileFormat;
  scope: VaultScope;
  tier: VaultFileTier;
  title: string;
  summary: string;
  tags: string[];
  /** 出链（Markdown 中的 `[[target]]` 解析结果）。 */
  links: string[];
  /** 被其他文件 `[[...]]` 引用的次数。 */
  backlinkCount: number;
  sizeBytes: number;
  hits: number;
  revision: number;
  updatedAt: number;
  updatedBy?: string;
}

/** 文件柜只登记已有或新建的目录，归属用于浏览分类，正文仍由 Vault 单独存储。 */
export interface VaultCabinet {
  id: string;
  folder: string;
  title: string;
  category: string;
  graphId?: string;
  summary?: string;
}

export type VaultCabinetInput = Omit<VaultCabinet, "id" | "folder">;

export interface VaultTreeResult {
  cabinets?: VaultCabinet[];
  rootDir: string;
  folders: string[];
  files: VaultFileMeta[];
  allTags: Array<{ tag: string; count: number }>;
  totalFiles: number;
  formatCounts: Record<VaultFileFormat, number>;
}

export interface VaultHeading {
  level: number;
  text: string;
  line: number;
}

export interface VaultBacklinkRef {
  sourcePath: string;
  sourceTitle: string;
  snippet: string;
  line: number;
}

export interface VaultOutlineResult {
  meta: VaultFileMeta;
  /** `.md` 标题大纲 */
  headings?: VaultHeading[];
  /** `.csv` 表头与行数预览 */
  csvHeaders?: string[];
  csvRowCount?: number;
  csvPreviewRows?: string[][];
  /** `.kv.json` 键索引（不含大体积 value，供 L2 渐进浏览） */
  kvKeys?: Array<{ key: string; type: string; note?: string; preview: string }>;
  /** `.txt` 行数与首尾预览 */
  lineCount?: number;
  previewLines?: string[];
  /** 出链与反链 */
  outgoingLinks: Array<{ raw: string; resolvedPath?: string; resolvedTitle?: string }>;
  backlinks: VaultBacklinkRef[];
}

export interface VaultReadResult {
  meta: VaultFileMeta;
  content: string;
  /** 若按行号范围或章节切片读取，标明实际范围。 */
  sliced?: { startLine: number; endLine: number; totalLines: number };
  /** `.csv` 解析后的二维表数据 */
  csv?: { headers: string[]; rows: string[][] };
  /** `.kv.json` 解析后的键值表 */
  kv?: VaultKvDocument;
  outgoingLinks: Array<{ raw: string; resolvedPath?: string; resolvedTitle?: string }>;
  backlinks: VaultBacklinkRef[];
}

export interface VaultSearchHit {
  fileId?: string;
  revision?: number;
  path: string;
  title: string;
  folder: string;
  format: VaultFileFormat;
  scope: VaultScope;
  score: number;
  hits: number;
  tags: string[];
  snippet: string;
  matchedLine?: number;
  matchedKey?: string;
  updatedAt: number;
}

export interface VaultRevisionSnapshot {
  revision: number;
  savedAt: number;
  savedBy?: string;
  summary?: string;
  sizeBytes: number;
  content: string;
}

export interface VaultActivityItem {
  id: string;
  action: "write" | "append" | "kv_set" | "move" | "rollback" | "promote";
  path: string;
  title: string;
  format: VaultFileFormat;
  by?: string;
  at: number;
  revision: number;
  note?: string;
}

export interface VaultStatsResult {
  rootDir: string;
  totalFiles: number;
  totalHits: number;
  formatCounts: Record<VaultFileFormat, number>;
  topAccessed: VaultFileMeta[];
  recentActivity: VaultActivityItem[];
}

export interface VaultWriteInput {
  path: string;
  content: string;
  format?: VaultFileFormat;
  tier?: VaultFileTier;
  updatedBy?: string;
  summary?: string;
}

export interface VaultAppendInput {
  path: string;
  /** `.md` / `.txt` 追加的文本段落；`.csv` 可传 `csvRow` 数组或单行文本。 */
  text?: string;
  csvRow?: string[];
  /** `.md` 可选：将内容追加到指定标题章节下（不存在则文末新建章节）。 */
  section?: string;
  updatedBy?: string;
}

export interface VaultKvSetInput {
  path: string;
  /** 批量设置或删除键（value === null 时删除该键）。 */
  entries: Record<string, VaultKvRecord | string | number | boolean | null>;
  description?: string;
  updatedBy?: string;
}

export interface VaultPort {
  readonly rootDir: string;
  listTree(opts?: { folder?: string; format?: VaultFileFormat; tier?: VaultFileTier; tag?: string; query?: string }): VaultTreeResult;
  outline(path: string): VaultOutlineResult | null;
  read(
    path: string,
    opts?: { revision?: number; startLine?: number; endLine?: number; section?: string; keys?: string[]; recordHit?: boolean },
  ): VaultReadResult | null;
  search(
    query: string,
    opts?: { folder?: string; format?: VaultFileFormat; tier?: VaultFileTier; tag?: string; limit?: number },
  ): VaultSearchHit[];
  write(input: VaultWriteInput): { meta: VaultFileMeta; created: boolean };
  append(input: VaultAppendInput): { meta: VaultFileMeta; created: boolean };
  kvSet(input: VaultKvSetInput): { meta: VaultFileMeta; created: boolean; kv: VaultKvDocument };
  setTier(path: string, tier: VaultFileTier, updatedBy?: string): { meta: VaultFileMeta } | null;
  mkdir(folderPath: string, cabinet?: VaultCabinetInput, template?: "headquarters" | "jurisdiction"):
    { ok: true; folder: string; cabinet?: VaultCabinet; createdDocs?: string[]; existingDocs?: string[] };
  move(fromPath: string, toPath: string, updatedBy?: string): { meta: VaultFileMeta };
  delete(path: string): boolean;
  history(path: string): VaultRevisionSnapshot[];
  rollback(path: string, revision: number, updatedBy?: string): { meta: VaultFileMeta } | null;
  stats(limit?: number): VaultStatsResult;
}
