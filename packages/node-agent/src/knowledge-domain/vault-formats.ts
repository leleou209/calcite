/**
 * @calcite/node-agent —— Vault 路径规范化、格式解析与原子写入工具（U09 内部拆分）。
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, posix } from "node:path";
import type {
  VaultCabinetInput,
  VaultFileFormat,
  VaultFileTier,
  VaultHeading,
  VaultKvDocument,
  VaultKvRecord,
} from "@calcite/contract";

export const TIER_RANK: Record<VaultFileTier, number> = { core: 0, active: 1, draft: 2 };

export function normalizeTier(raw: unknown): VaultFileTier {
  if (raw === "core" || raw === "active" || raw === "draft") return raw;
  return "active";
}

export function digest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function cabinetDetails(input: VaultCabinetInput): VaultCabinetInput {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    typeof input.title !== "string" ||
    !input.title.trim() ||
    typeof input.category !== "string" ||
    !input.category.trim() ||
    (input.graphId !== undefined && typeof input.graphId !== "string") ||
    (input.summary !== undefined && typeof input.summary !== "string")
  ) {
    throw new Error("请填写文件柜名称和类别，图谱和简介请使用文本");
  }
  return {
    title: input.title.trim(),
    category: input.category.trim(),
    ...(input.graphId?.trim() ? { graphId: input.graphId.trim() } : {}),
    ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
  };
}

export function writeFileAtomic(absPath: string, content: string): void {
  mkdirSync(dirname(absPath), { recursive: true });
  const tmp = `${absPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", flag: "wx" });
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, absPath);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          process.platform !== "win32" ||
          attempt >= 4 ||
          (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES")
        ) {
          throw error;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
      }
    }
  } catch (cause) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 保留原始失败原因 */
    }
    throw new Error("知识仓库保存失败，请检查目录写权限或文件占用后重试", { cause });
  }
}

/** 校验并规范化仓库内 POSIX 相对路径（严禁路径穿越、盘符或隐藏元文件）。 */
export function normalizeVaultPath(rawPath: string, formatHint?: VaultFileFormat): string {
  const cleaned = String(rawPath ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/");
  if (!cleaned) {
    throw new Error("vault_invalid_path: 路径不能为空");
  }
  if (/^[a-zA-Z]:/.test(cleaned)) {
    throw new Error(`vault_invalid_path: 禁止使用绝对盘符路径 (${cleaned})`);
  }
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.length === 0) {
    throw new Error("vault_invalid_path: 路径不能为空");
  }
  for (const seg of segments) {
    if (seg === "." || seg === ".." || seg.startsWith(".")) {
      throw new Error(`vault_invalid_path: 禁止非法或隐藏路径段 (${seg})`);
    }
    if (/[<>:"|?*]/.test(seg)) {
      throw new Error(`vault_invalid_path: 文件名含非法字符 (${seg})`);
    }
  }
  let rel = segments.join("/");
  if (!detectVaultFormat(rel)) {
    const ext = formatToExt(formatHint ?? "md");
    rel = `${rel}${ext}`;
  }
  return rel;
}

export function normalizeVaultFolder(rawFolder: string): string {
  const cleaned = String(rawFolder ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/+/g, "/");
  if (!cleaned) return "";
  if (/^[a-zA-Z]:/.test(cleaned)) {
    throw new Error(`vault_invalid_folder: 禁止使用绝对盘符路径 (${cleaned})`);
  }
  const segments = cleaned.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === "." || seg === ".." || seg.startsWith(".") || /[<>:"|?*]/.test(seg)) {
      throw new Error(`vault_invalid_folder: 非法目录名 (${seg})`);
    }
  }
  return segments.join("/");
}

export function formatToExt(format: VaultFileFormat): string {
  switch (format) {
    case "md":
      return ".md";
    case "csv":
      return ".csv";
    case "txt":
      return ".txt";
    case "kv":
      return ".kv.json";
  }
}

export function detectVaultFormat(relPath: string): VaultFileFormat | null {
  const low = relPath.toLowerCase();
  if (low.endsWith(".kv.json") || low.endsWith(".kv")) return "kv";
  if (low.endsWith(".md") || low.endsWith(".markdown")) return "md";
  if (low.endsWith(".csv")) return "csv";
  if (low.endsWith(".txt")) return "txt";
  return null;
}

export function stripVaultExt(fileName: string): string {
  const low = fileName.toLowerCase();
  if (low.endsWith(".kv.json")) return fileName.slice(0, -8);
  if (low.endsWith(".markdown")) return fileName.slice(0, -9);
  if (low.endsWith(".md") || low.endsWith(".kv")) return fileName.slice(0, -3);
  if (low.endsWith(".csv") || low.endsWith(".txt")) return fileName.slice(0, -4);
  return fileName;
}

/* ── CSV RFC-4180 解析与序列化 ────────────────────────────────────────── */

export function parseCsvText(raw: string): { headers: string[]; rows: string[][] } {
  const text = raw.replace(/^\uFEFF/, "");
  const allRows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;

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
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      fieldStarted = false;
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      row.push(field);
      allRows.push(row);
      row = [];
      field = "";
      fieldStarted = false;
    } else if (ch === "\n") {
      row.push(field);
      allRows.push(row);
      row = [];
      field = "";
      fieldStarted = false;
    } else {
      field += ch;
      fieldStarted = true;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    allRows.push(row);
  }
  const nonEmpty = allRows.filter((r) => !(r.length === 1 && r[0] === ""));
  if (nonEmpty.length === 0) return { headers: [], rows: [] };
  const headers = nonEmpty[0]!.map((h) => h.trim());
  const rows = nonEmpty.slice(1).map((r) => {
    const padded = [...r];
    while (padded.length < headers.length) padded.push("");
    return padded;
  });
  return { headers, rows };
}

export function escapeCsvCell(value: string): string {
  const s = String(value ?? "");
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function serializeCsv(headers: string[], rows: string[][]): string {
  const lines: string[] = [];
  if (headers.length > 0) {
    lines.push(headers.map(escapeCsvCell).join(","));
  }
  for (const r of rows) {
    lines.push(r.map(escapeCsvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}

/* ── KV (.kv.json) 解析与序列化 ───────────────────────────────────────── */

export function parseKvText(raw: string): VaultKvDocument {
  const trimmed = raw.trim();
  if (!trimmed) return { schemaVersion: 1, entries: {} };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (obj.entries && typeof obj.entries === "object" && !Array.isArray(obj.entries)) {
        const entries: Record<string, VaultKvRecord> = {};
        for (const [k, v] of Object.entries(obj.entries as Record<string, unknown>)) {
          if (v && typeof v === "object" && !Array.isArray(v) && "value" in (v as Record<string, unknown>)) {
            const rec = v as Record<string, unknown>;
            entries[k] = {
              value: rec.value as VaultKvRecord["value"],
              ...(typeof rec.note === "string" && rec.note ? { note: rec.note } : {}),
              ...(Array.isArray(rec.tags) ? { tags: rec.tags.map(String) } : {}),
              ...(typeof rec.updatedAt === "number" ? { updatedAt: rec.updatedAt } : {}),
              ...(typeof rec.updatedBy === "string" ? { updatedBy: rec.updatedBy } : {}),
            };
          } else if (v !== undefined && v !== null) {
            entries[k] = { value: v as VaultKvRecord["value"] };
          }
        }
        return {
          schemaVersion: 1,
          ...(typeof obj.description === "string" ? { description: obj.description } : {}),
          entries,
        };
      }
      const entries: Record<string, VaultKvRecord> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (k === "schemaVersion" || v === undefined || v === null) continue;
        entries[k] = { value: v as VaultKvRecord["value"] };
      }
      return { schemaVersion: 1, entries };
    }
  } catch {
    // 非法 JSON 回落为空对象
  }
  return { schemaVersion: 1, entries: {} };
}

export function serializeKv(doc: VaultKvDocument): string {
  return `${JSON.stringify({ schemaVersion: 1, ...(doc.description ? { description: doc.description } : {}), entries: doc.entries }, null, 2)}\n`;
}

/* ── Markdown 元信息、双链与大纲解析 ──────────────────────────────────── */

export function extractMarkdownInfo(
  content: string,
  fallbackTitle: string,
): {
  title: string;
  summary: string;
  tags: string[];
  headings: VaultHeading[];
  links: Array<{ raw: string; line: number; snippet: string }>;
} {
  const lines = content.split(/\r?\n/);
  const tags = new Set<string>();
  let frontmatterTitle = "";
  let frontmatterSummary = "";
  let bodyStart = 0;

  if (lines[0]?.trim() === "---") {
    for (let i = 1; i < Math.min(lines.length, 40); i += 1) {
      const line = lines[i]!;
      if (line.trim() === "---") {
        bodyStart = i + 1;
        break;
      }
      const mTitle = line.match(/^title\s*:\s*(.+)$/i);
      if (mTitle) frontmatterTitle = mTitle[1]!.trim().replace(/^["']|["']$/g, "");
      const mSummary = line.match(/^summary\s*:\s*(.+)$/i);
      if (mSummary) frontmatterSummary = mSummary[1]!.trim().replace(/^["']|["']$/g, "");
      const mTags = line.match(/^tags\s*:\s*\[([^\]]*)\]/i);
      if (mTags) {
        for (const t of mTags[1]!.split(",")) {
          const clean = t.trim().replace(/^["'#]+|["']+$/g, "");
          if (clean) tags.add(clean);
        }
      }
    }
  }

  const headings: VaultHeading[] = [];
  const links: Array<{ raw: string; line: number; snippet: string }> = [];
  let firstHeading = "";
  let firstParagraph = "";
  let inCodeFence = false;

  for (let i = bodyStart; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    const hm = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (hm) {
      const text = hm[2]!.replace(/\s+#+$/, "").trim();
      headings.push({ level: hm[1]!.length, text, line: i + 1 });
      if (!firstHeading) firstHeading = text;
    } else if (!firstParagraph) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("---") && !trimmed.startsWith(">")) {
        firstParagraph = trimmed.replace(/[#*`[\]]/g, "").slice(0, 140);
      }
    }

    for (const lm of line.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)) {
      const target = lm[1]?.trim();
      if (target) {
        links.push({ raw: target, line: i + 1, snippet: line.trim().slice(0, 140) });
      }
    }

    for (const tm of line.matchAll(/(?:^|\s)#([A-Za-z\u4e00-\u9fff][A-Za-z0-9_\-\u4e00-\u9fff/]{0,30})/g)) {
      const tag = tm[1]?.trim();
      if (tag && !/^[0-9a-f]{3,8}$/i.test(tag)) tags.add(tag);
    }
  }

  return {
    title: frontmatterTitle || firstHeading || fallbackTitle,
    summary: frontmatterSummary || firstParagraph || "",
    tags: [...tags],
    headings,
    links,
  };
}

export function tokenizeQuery(query: string): string[] {
  const low = query.trim().toLowerCase();
  if (!low) return [];
  const tokens = new Set<string>();
  for (const m of low.matchAll(/[a-z0-9_.-]{2,}/g)) tokens.add(m[0]);
  for (const m of low.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seg = m[0];
    if (seg.length <= 8) tokens.add(seg);
    for (let i = 0; i < seg.length; i += 1) {
      if (i + 2 <= seg.length) tokens.add(seg.slice(i, i + 2));
      if (seg.length <= 3) tokens.add(seg[i]!);
    }
  }
  if (tokens.size === 0) tokens.add(low);
  return [...tokens];
}

export interface ParsedDiskVaultFile {
  relPath: string;
  format: VaultFileFormat;
  mtimeMs: number;
  sizeBytes: number;
  content: string;
  digestHex: string;
  title: string;
  summary: string;
  tags: string[];
  headings: VaultHeading[];
  rawLinks: Array<{ raw: string; line: number; snippet: string }>;
}

/** 解析单个磁盘 Vault 文件内容，供 GlobalVaultStore 按 (mtimeMs, sizeBytes) 缓存复用。 */
export function parseDiskVaultFile(
  relPath: string,
  format: VaultFileFormat,
  content: string,
  mtimeMs: number,
  sizeBytes: number,
): ParsedDiskVaultFile {
  const baseTitle = stripVaultExt(posix.basename(relPath));
  let title = baseTitle;
  let summary = "";
  let tags: string[] = [];
  let headings: VaultHeading[] = [];
  let rawLinks: Array<{ raw: string; line: number; snippet: string }> = [];

  if (format === "md") {
    const info = extractMarkdownInfo(content, baseTitle);
    title = info.title;
    summary = info.summary;
    tags = info.tags;
    headings = info.headings;
    rawLinks = info.links;
  } else if (format === "csv") {
    const parsed = parseCsvText(content);
    summary =
      parsed.headers.length > 0
        ? `${parsed.headers.slice(0, 5).join(" / ")} · ${parsed.rows.length} 行`
        : `${parsed.rows.length} 行数据`;
  } else if (format === "kv") {
    const kv = parseKvText(content);
    const keys = Object.keys(kv.entries);
    const tagSet = new Set<string>();
    for (const rec of Object.values(kv.entries)) {
      for (const t of rec.tags ?? []) tagSet.add(t);
    }
    tags = [...tagSet];
    summary =
      kv.description || (keys.length > 0 ? `${keys.length} 组键值：${keys.slice(0, 4).join(", ")}` : "空键值表");
  } else {
    const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
    summary = lines[0]?.trim().slice(0, 140) || `${lines.length} 行纯文本`;
  }

  return {
    relPath,
    format,
    mtimeMs,
    sizeBytes,
    content,
    digestHex: digest(content),
    title,
    summary,
    tags,
    headings,
    rawLinks,
  };
}

/** 严格校验写入 KV 文件的 JSON 文本（拒绝损坏 JSON / 非对象，避免静默清空）。 */
export function validateKvWriteJson(raw: string): void {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(
      `vault_invalid_kv_json: KV 文件内容不是合法 JSON（${err instanceof Error ? err.message : String(err)}）`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("vault_invalid_kv_json: KV 文件顶层必须是 JSON 对象");
  }
}
