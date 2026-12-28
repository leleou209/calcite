/**
 * Pure format-specific document parsers & inspectors (Track E1A — zero React / DOM deps
 * so Node native `node:test` imports directly).
 */
import { parseTomlLite, parseYamlLite } from "./structured-yaml-toml.ts";

export { parseTomlLite, parseYamlLite };

export interface MarkdownHeadingItem { level: number; text: string; slug: string; line: number }
export type StructuredFormat = "json" | "jsonc" | "yaml" | "toml";
export type StructuredParseResult =
  | { ok: true; value: unknown; nodeCount: number; maxDepth: number }
  | { ok: false; error: string; line?: number };

export interface StructuredProfileSummary {
  kind: "package-json" | "calcite-app" | "tsconfig" | "calcite-graph";
  title: string;
  titleEn: string;
  badges: Array<{ label: string; value: string }>;
}

export interface DelimitedTableData { headers: string[]; rows: string[][]; delimiter: "," | "\t" }
export interface SvgMarkupInspection { valid: boolean; width?: string; height?: string; viewBox?: string; elementCount: number; error?: string }
export interface BinaryMagicInfo { label: string; labelEn: string; mime: string; extension: string }

// ── 1. Markdown TOC & Relative Workspace Path Resolution ──

function stripInlineMd(raw: string): string {
  return raw.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[`*_~]/g, "").trim();
}

export function extractMarkdownHeadings(md: string): MarkdownHeadingItem[] {
  const lines = String(md ?? "").split(/\r?\n/);
  const headings: MarkdownHeadingItem[] = [];
  const slugCounts = new Map<string, number>();
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!fenceChar) { fenceChar = marker[0]!; fenceLen = marker.length; }
      else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const text = stripInlineMd(match[2]!);
    if (!text) continue;
    const baseSlug = text.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").trim().replace(/\s+/g, "-") || `section-${i + 1}`;
    const seen = slugCounts.get(baseSlug) ?? 0;
    slugCounts.set(baseSlug, seen + 1);
    headings.push({ level: match[1]!.length, text, slug: seen === 0 ? baseSlug : `${baseSlug}-${seen}`, line: i + 1 });
  }
  return headings;
}

export function resolveRelativeWorkspacePath(baseFilePath: string, rawRef: string): string | null {
  const ref = rawRef.trim();
  if (!ref || /^(https?:|data:|blob:|mailto:|mount:|#|\/\/)/i.test(ref)) return null;
  const cleanRef = ref.split(/[?#]/)[0]!.replace(/\\/g, "/");
  if (!cleanRef) return null;
  const baseDirParts = baseFilePath.replace(/\\/g, "/").replace(/^\/+/, "").split("/").filter(Boolean);
  baseDirParts.pop();
  const stack = cleanRef.startsWith("/") ? [] : baseDirParts;
  for (const seg of cleanRef.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else stack.push(seg);
  }
  return stack.length > 0 ? stack.join("/") : null;
}

// ── 2. Structured Data (JSON / JSONC / YAML / TOML) & Smart Profiles ──

export function detectStructuredFormat(filePath: string): StructuredFormat {
  const lower = filePath.replace(/\\/g, "/").toLowerCase();
  if (/\.(jsonc|json5)$/.test(lower) || /(^|\/)tsconfig(\.[^/]+)?\.json$/.test(lower)) return "jsonc";
  if (/\.ya?ml$/.test(lower)) return "yaml";
  if (/\.toml$/.test(lower)) return "toml";
  return "json";
}

export function stripJsonCommentsAndTrailingCommas(text: string): string {
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i++;
      }
      i++;
      continue;
    }
    out += ch;
  }
  let clean = "";
  inStr = false;
  esc = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]!;
    if (inStr) {
      clean += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; clean += ch; continue; }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j]!)) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    clean += ch;
  }
  return clean;
}

function measureTree(val: unknown, depth = 0): { nodeCount: number; maxDepth: number } {
  if (depth > 32 || val === null || typeof val !== "object") return { nodeCount: 1, maxDepth: depth };
  const items = Array.isArray(val) ? val : Object.values(val as Record<string, unknown>);
  let nodeCount = 1;
  let maxDepth = depth;
  for (const child of items) {
    const m = measureTree(child, depth + 1);
    nodeCount += m.nodeCount;
    if (m.maxDepth > maxDepth) maxDepth = m.maxDepth;
    if (nodeCount > 50_000) break;
  }
  return { nodeCount, maxDepth };
}

export function parseStructuredDocument(text: string, format: StructuredFormat): StructuredParseResult {
  try {
    const value =
      format === "json" ? JSON.parse(text)
        : format === "jsonc" ? JSON.parse(stripJsonCommentsAndTrailingCommas(text))
          : format === "yaml" ? parseYamlLite(text)
            : parseTomlLite(text);
    const { nodeCount, maxDepth } = measureTree(value);
    return { ok: true, value, nodeCount, maxDepth };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const lineMatch = /line\s+(\d+)/i.exec(msg);
    let line = lineMatch ? Number(lineMatch[1]) : undefined;
    if (line === undefined) {
      const posMatch = /position\s+(\d+)/i.exec(msg);
      if (posMatch) line = text.slice(0, Math.min(text.length, Number(posMatch[1]))).split(/\r?\n/).length;
    }
    return { ok: false, error: msg, ...(line ? { line } : {}) };
  }
}

export function formatStructuredJson(
  text: string,
  mode: "pretty" | "minify",
  isJsonc = false,
): { ok: true; text: string } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(isJsonc ? stripJsonCommentsAndTrailingCommas(text) : text);
    return { ok: true, text: mode === "pretty" ? `${JSON.stringify(parsed, null, 2)}\n` : JSON.stringify(parsed) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function detectStructuredProfile(fileName: string, value: unknown): StructuredProfileSummary | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const base = fileName.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";

  if (base === "package.json") {
    const scripts = obj.scripts && typeof obj.scripts === "object" ? Object.keys(obj.scripts).length : 0;
    const deps = (obj.dependencies && typeof obj.dependencies === "object" ? Object.keys(obj.dependencies).length : 0) +
      (obj.devDependencies && typeof obj.devDependencies === "object" ? Object.keys(obj.devDependencies).length : 0);
    return {
      kind: "package-json",
      title: "Node 包清单 (package.json)",
      titleEn: "Node Package Manifest",
      badges: [
        ...(typeof obj.name === "string" ? [{ label: "Name", value: obj.name }] : []),
        ...(typeof obj.version === "string" ? [{ label: "Ver", value: obj.version }] : []),
        { label: "Scripts", value: String(scripts) },
        { label: "Deps", value: String(deps) },
      ],
    };
  }
  if (base === "calcite-app.json") {
    const contributes = obj.contributes as { surfaces?: unknown[] } | undefined;
    return {
      kind: "calcite-app",
      title: "方解石自制应用清单 (App Spec v2)",
      titleEn: "Calcite App Manifest (Spec v2)",
      badges: [
        ...(typeof obj.id === "string" ? [{ label: "ID", value: obj.id }] : []),
        ...(typeof obj.version === "string" ? [{ label: "Ver", value: obj.version }] : []),
        { label: "Surfaces", value: String(Array.isArray(contributes?.surfaces) ? contributes.surfaces.length : 0) },
        { label: "MCP", value: String(Array.isArray(obj.requiresMcp) ? obj.requiresMcp.length : 0) },
      ],
    };
  }
  if (/^tsconfig(\..+)?\.json$/.test(base)) {
    const co = (obj.compilerOptions && typeof obj.compilerOptions === "object" ? obj.compilerOptions : {}) as Record<string, unknown>;
    return {
      kind: "tsconfig",
      title: "TypeScript 编译配置 (tsconfig)",
      titleEn: "TypeScript Config",
      badges: [
        ...(typeof co.target === "string" ? [{ label: "Target", value: co.target }] : []),
        ...(typeof co.module === "string" ? [{ label: "Module", value: co.module }] : []),
        ...(typeof co.strict === "boolean" ? [{ label: "Strict", value: String(co.strict) }] : []),
      ],
    };
  }
  if (obj.nodes && typeof obj.nodes === "object" && Array.isArray(obj.edges)) {
    const nodeCount = Array.isArray(obj.nodes) ? obj.nodes.length : Object.keys(obj.nodes).length;
    return {
      kind: "calcite-graph",
      title: "方解石产线拓扑图",
      titleEn: "Calcite Graph Topology",
      badges: [
        ...(typeof obj.id === "string" ? [{ label: "Graph", value: obj.id }] : []),
        { label: "Nodes", value: String(nodeCount) },
        { label: "Edges", value: String(obj.edges.length) },
        ...(obj.version !== undefined ? [{ label: "Schema", value: String(obj.version) }] : []),
      ],
    };
  }
  return null;
}

// ── 3. RFC-4180 CSV / TSV Parser & Serializer ──

export function parseDelimitedTable(text: string, delimiter: "," | "\t" = ","): DelimitedTableData {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field.length === 0) { inQuotes = true; continue; }
    if (ch === delimiter) { row.push(field); field = ""; continue; }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      records.push(row);
      row = [];
      field = "";
      continue;
    }
    field += ch;
  }
  if (field.length > 0 || row.length > 0) { row.push(field); records.push(row); }
  while (records.length > 0 && records[records.length - 1]!.length === 1 && records[records.length - 1]![0] === "") records.pop();
  if (records.length === 0) return { headers: [], rows: [], delimiter };
  const headers = records[0]!;
  const colCount = Math.max(headers.length, ...records.slice(1).map((r) => r.length));
  return {
    headers: Array.from({ length: colCount }, (_, i) => headers[i] ?? `Col ${i + 1}`),
    rows: records.slice(1).map((r) => Array.from({ length: colCount }, (_, i) => r[i] ?? "")),
    delimiter,
  };
}

export function serializeDelimitedTable(
  headers: readonly string[],
  rows: ReadonlyArray<readonly string[]>,
  delimiter: "," | "\t" = ",",
): string {
  const escCell = (c: string): string =>
    c.includes(delimiter) || c.includes('"') || c.includes("\n") || c.includes("\r") ? `"${c.replace(/"/g, '""')}"` : c;
  return `${[headers.map(escCell).join(delimiter), ...rows.map((r) => r.map(escCell).join(delimiter))].join("\n")}\n`;
}

// ── 4. SVG Markup Inspector & Binary Magic / Hex Dump ──

export function inspectSvgMarkup(svg: string): SvgMarkupInspection {
  const openTag = /<svg\b([^>]*)>/i.exec(svg);
  if (!openTag) return { valid: false, elementCount: 0, error: "Missing <svg> root element" };
  if (!/<\/svg\s*>/i.test(svg)) return { valid: false, elementCount: 0, error: "Unclosed </svg> tag" };
  const attrs = openTag[1] ?? "";
  const attr = (name: string): string | undefined => new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, "i").exec(attrs)?.[1];
  const elements = svg.match(/<(path|rect|circle|ellipse|line|polygon|polyline|text|g|image|use)\b/gi);
  return {
    valid: true,
    ...(attr("width") ? { width: attr("width") } : {}),
    ...(attr("height") ? { height: attr("height") } : {}),
    ...(attr("viewBox") ? { viewBox: attr("viewBox") } : {}),
    elementCount: elements?.length ?? 0,
  };
}

export function detectBinaryMagic(bytes: Uint8Array, fileName: string): BinaryMagicInfo {
  const ext = fileName.replace(/\\/g, "/").split(".").pop()?.toLowerCase() ?? "bin";
  const match = (sig: number[]): boolean => bytes.length >= sig.length && sig.every((b, i) => bytes[i] === b);
  if (ext === "calcite-pkg" && match([0x50, 0x4b, 0x03, 0x04])) {
    return { label: "方解石应用安装包 (.calcite-pkg)", labelEn: "Calcite App Package (.calcite-pkg)", mime: "application/vnd.calcite.pkg+zip", extension: "calcite-pkg" };
  }
  if (match([0x50, 0x4b, 0x03, 0x04])) return { label: "ZIP 归档包", labelEn: "ZIP Archive", mime: "application/zip", extension: ext };
  if (match([0x00, 0x61, 0x73, 0x6d])) return { label: "WebAssembly 模块", labelEn: "WebAssembly Binary", mime: "application/wasm", extension: "wasm" };
  if (match([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66])) return { label: "SQLite 3 数据库", labelEn: "SQLite 3 Database", mime: "application/vnd.sqlite3", extension: ext };
  if (match([0x4d, 0x5a])) return { label: "Windows PE 可执行文件", labelEn: "Windows PE Executable/DLL", mime: "application/vnd.microsoft.portable-executable", extension: ext };
  if (match([0x7f, 0x45, 0x4c, 0x46])) return { label: "ELF 二进制文件", labelEn: "ELF Binary", mime: "application/x-elf", extension: ext };
  if (match([0x1f, 0x8b])) return { label: "GZIP 压缩归档", labelEn: "GZIP Archive", mime: "application/gzip", extension: ext };
  if (match([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return { label: "7-Zip 压缩包", labelEn: "7-Zip Archive", mime: "application/x-7z-compressed", extension: "7z" };
  if (match([0x77, 0x4f, 0x46, 0x32])) return { label: "WOFF2 字体文件", labelEn: "WOFF2 Font", mime: "font/woff2", extension: "woff2" };
  if (match([0x77, 0x4f, 0x46, 0x46])) return { label: "WOFF 字体文件", labelEn: "WOFF Font", mime: "font/woff", extension: "woff" };
  if (match([0x00, 0x01, 0x00, 0x00]) || match([0x4f, 0x54, 0x54, 0x4f])) return { label: "TrueType / OpenType 字体", labelEn: "TrueType / OpenType Font", mime: "font/sfnt", extension: ext };
  return { label: `二进制文件 (.${ext})`, labelEn: `Binary File (.${ext})`, mime: "application/octet-stream", extension: ext };
}

export function formatHexDump(bytes: Uint8Array, maxBytes = 512): string {
  const limit = Math.min(bytes.length, Math.max(0, maxBytes));
  if (limit === 0) return "";
  const lines: string[] = [];
  for (let offset = 0; offset < limit; offset += 16) {
    const slice = bytes.subarray(offset, Math.min(limit, offset + 16));
    const hex: string[] = [];
    let ascii = "";
    for (let i = 0; i < 16; i++) {
      if (i < slice.length) {
        const b = slice[i]!;
        hex.push(b.toString(16).padStart(2, "0"));
        ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".";
      } else {
        hex.push("  ");
        ascii += " ";
      }
    }
    lines.push(`${offset.toString(16).padStart(8, "0")}  ${hex.slice(0, 8).join(" ")}  ${hex.slice(8).join(" ")}  |${ascii}|`);
  }
  return lines.join("\n");
}
