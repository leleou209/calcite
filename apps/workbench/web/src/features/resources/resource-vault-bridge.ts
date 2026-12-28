/**
 * 资源栏 ↔ 知识库双向联动、离散单文件/多文件导入与文件夹封包客户端桥接。
 *
 * 约定：
 * - 离散本地文件默认平铺导入至工作区 `imported/`，或指定 `packageName` 直接封包成 `imported/<封包名>/`；
 * - 从知识库导入到资源栏的资源一律平铺落盘至独立目录 `knowledge-imports/`（不沿用知识库深层子目录套娃）；
 * - 资源栏文件右键「收入知识库…」支持文本/Markdown/CSV/KV 与 Office/PDF（自动走 `mounts.parse_office` 转 Markdown）。
 */
import type { DaemonTransport } from "../../api/transport.ts";
import { normalizeBase } from "../../api/client/helpers.ts";
import type { ParsedOfficeDocResult } from "../../types.ts";
import type { VaultFormat, VaultTier } from "../knowledge/vault/vault-types.ts";
import { getDesktopBridge, notifyMountsChanged, notifyVaultChanged } from "../../lib/desktop-bridge.ts";

export const DISCRETE_IMPORT_DIR = "imported";
export const VAULT_FLAT_IMPORT_DIR = "knowledge-imports";
export const OFFICE_IMPORT_EXT_RE = /\.(docx|xlsx|pptx|pdf|odt|rtf)$/i;

export interface ResourceBridgeAuth {
  baseUrl?: string;
  token?: string;
  transport: DaemonTransport;
}

export interface ImportedDiscreteFileRecord {
  sourceName: string;
  path: string;
  name: string;
  sizeBytes: number;
  renamed: boolean;
}

export interface ImportDiscreteFilesResponse {
  ok: boolean;
  targetDir: string;
  imported: ImportedDiscreteFileRecord[];
  skipped: Array<{ source: string; reason: string }>;
}

export interface PackageDiscreteFilesResponse {
  ok: boolean;
  packageDir: string;
  mode: "move" | "copy";
  packaged: Array<{ fromPath: string; toPath: string; name: string }>;
  skipped: Array<{ path: string; reason: string }>;
}

export function resolveBridgeToken(transport: DaemonTransport, explicitToken?: string): string {
  if (explicitToken && explicitToken.trim()) return explicitToken.trim();
  const carrier = transport as unknown as { getToken?: () => string; token?: string };
  if (typeof carrier.getToken === "function") {
    const t = carrier.getToken();
    if (typeof t === "string" && t.trim()) return t.trim();
  }
  if (typeof carrier.token === "string" && carrier.token.trim()) return carrier.token.trim();
  return "";
}

/** 按原文件名后缀推断最合适的知识库入库格式。 */
export function inferVaultFormatFromFileName(fileName: string): VaultFormat {
  const lower = fileName.trim().toLowerCase();
  if (lower.endsWith(".kv.json")) return "kv";
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".md") || lower.endsWith(".markdown") || OFFICE_IMPORT_EXT_RE.test(lower)) return "md";
  return "txt";
}

/** 构造知识库目标路径（自动拼接目标目录/文件柜路径与规范后缀）。 */
export function buildVaultTargetPath(folder: string, rawName: string, format: VaultFormat): string {
  const cleanFolder = folder.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const leaf = rawName.trim().split(/[\\/]/).pop()?.trim() || "untitled";
  const stripped = leaf
    .replace(/\.kv\.json$/i, "")
    .replace(/\.(md|markdown|txt|csv|json|docx|xlsx|pptx|pdf|odt|rtf)$/i, "")
    .replace(/[:*?"<>|\0]/g, "_")
    .trim() || "untitled";
  const ext = format === "kv" ? ".kv.json" : `.${format}`;
  return cleanFolder ? `${cleanFolder}/${stripped}${ext}` : `${stripped}${ext}`;
}

/** 从知识库任意多层路径生成平铺导入文件名（只取叶文件名并清理非法字符）。 */
export function buildFlatVaultImportFileName(vaultPath: string): string {
  const leaf = vaultPath.trim().replace(/\\/g, "/").split("/").pop()?.trim() || "vault-doc.md";
  return leaf.replace(/[:*?"<>|\0]/g, "_") || "vault-doc.md";
}

/** 将 `mounts.parse_office` 返回的 Office / PDF 解析结果格式化为结构化 Markdown。 */
export function formatParsedOfficeToMarkdown(
  parsed: ParsedOfficeDocResult,
  sourceLabel: string,
): string {
  const title = parsed.title?.trim() || sourceLabel.split(/[\\/]/).pop() || "Imported Document";
  const lines: string[] = [
    `# ${title}`,
    "",
    `> 来源资源：\`${sourceLabel}\`（自动由 ${parsed.kind.toUpperCase()} 解析入库）`,
    "",
  ];
  if (parsed.sheets && parsed.sheets.length > 0) {
    for (const sheet of parsed.sheets) {
      lines.push(`## ${sheet.name}`, "");
      const rows = sheet.rows.slice(0, 200);
      if (rows.length > 0) {
        const header = rows[0]!.map((c) => String(c ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " "));
        lines.push(`| ${header.join(" | ")} |`);
        lines.push(`| ${header.map(() => "---").join(" | ")} |`);
        for (const r of rows.slice(1)) {
          const cells = header.map((_, i) => String(r[i] ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " "));
          lines.push(`| ${cells.join(" | ")} |`);
        }
        lines.push("");
      }
    }
  } else if (parsed.pages && parsed.pages.length > 0) {
    const pageLabel = parsed.kind === "pptx" ? "Slide" : "Page";
    for (const page of parsed.pages) {
      lines.push(`## ${pageLabel} ${page.index}${page.title ? ` · ${page.title}` : ""}`, "");
      if (page.text?.trim()) lines.push(page.text.trim());
      if (page.notes?.trim()) lines.push("", `> 备注：${page.notes.trim()}`);
      lines.push("");
    }
  } else if (parsed.markdown?.trim()) {
    lines.push(parsed.markdown.trim(), "");
  } else {
    lines.push("（未能从文档提取到正文文本）", "");
  }
  return lines.join("\n");
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export async function fileListToInlinePayload(
  files: readonly File[],
): Promise<Array<{ name: string; contentBase64: string }>> {
  const out: Array<{ name: string; contentBase64: string }> = [];
  for (const file of files) {
    const buf = await file.arrayBuffer();
    out.push({ name: file.name || "imported-file", contentBase64: arrayBufferToBase64(buf) });
  }
  return out;
}

async function resolveBridgeEndpoint(
  auth: ResourceBridgeAuth,
): Promise<{ baseUrl: string; token: string }> {
  const carrier = auth.transport as unknown as {
    baseUrl?: string;
    getBaseUrl?: () => string;
    token?: string;
    getToken?: () => string;
  };
  let base = (auth.baseUrl ?? "").trim();
  if (!base && typeof carrier.getBaseUrl === "function") base = carrier.getBaseUrl().trim();
  if (!base && typeof carrier.baseUrl === "string") base = carrier.baseUrl.trim();
  let token = resolveBridgeToken(auth.transport, auth.token);
  if (!base) {
    const bridge = getDesktopBridge();
    if (bridge) {
      try {
        const conn = await bridge.getDaemonConnection();
        if (conn?.baseUrl) base = conn.baseUrl.trim();
        if (!token && conn?.token) token = conn.token.trim();
      } catch (err) {
        console.debug("[resource-vault-bridge] getDaemonConnection fallback failed:", err);
      }
    }
  }
  return { baseUrl: normalizeBase(base), token };
}

async function postIdeJson<T>(
  auth: ResourceBridgeAuth,
  endpoint: string,
  body: Record<string, unknown>,
): Promise<T> {
  const { baseUrl, token } = await resolveBridgeEndpoint(auth);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const resp = await fetch(`${baseUrl}${endpoint}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const payload = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  if (!resp.ok) {
    const msg =
      typeof payload.message === "string" && payload.message.trim()
        ? payload.message.trim()
        : typeof payload.error === "string"
          ? payload.error
          : `HTTP ${resp.status}`;
    throw new Error(msg);
  }
  return payload as unknown as T;
}

/** 离散单文件/多文件导入（支持本地绝对路径数组或浏览器文件数组，可直平铺或一键封包为子文件夹）。 */
export async function importDiscreteFilesToWorkspace(
  auth: ResourceBridgeAuth,
  input: {
    sourcePaths?: string[];
    files?: Array<{ name: string; contentBase64?: string; contentText?: string }>;
    targetDir?: string;
    packageName?: string;
    overwrite?: boolean;
  },
): Promise<ImportDiscreteFilesResponse> {
  const res = await postIdeJson<ImportDiscreteFilesResponse>(auth, "/api/workspace/file/import-discrete", {
    ...(input.sourcePaths && input.sourcePaths.length > 0 ? { sourcePaths: input.sourcePaths } : {}),
    ...(input.files && input.files.length > 0 ? { files: input.files } : {}),
    targetDir: input.targetDir ?? DISCRETE_IMPORT_DIR,
    ...(input.packageName?.trim() ? { packageName: input.packageName.trim() } : {}),
    overwrite: input.overwrite === true,
  });
  notifyMountsChanged();
  return res;
}

/** 将已选离散文件一键封包为独立文件夹（支持移动收纳或复制封包）。 */
export async function packageDiscreteFilesToFolder(
  auth: ResourceBridgeAuth,
  input: {
    paths: string[];
    packageName: string;
    targetParentDir?: string;
    mode?: "move" | "copy";
  },
): Promise<PackageDiscreteFilesResponse> {
  const res = await postIdeJson<PackageDiscreteFilesResponse>(auth, "/api/workspace/file/package-folder", {
    paths: input.paths,
    packageName: input.packageName.trim(),
    targetParentDir: input.targetParentDir ?? DISCRETE_IMPORT_DIR,
    mode: input.mode ?? "move",
  });
  notifyMountsChanged();
  return res;
}

/** 将知识库文档（单篇或批量）平铺导入至工作区独立平铺目录 `knowledge-imports/`。 */
export async function importVaultDocsFlatToResources(
  auth: ResourceBridgeAuth,
  vaultPaths: readonly string[],
  opts: { overwrite?: boolean; targetDir?: string } = {},
): Promise<ImportDiscreteFilesResponse> {
  const files: Array<{ name: string; contentText: string }> = [];
  for (const vp of vaultPaths) {
    const read = await auth.transport.rpc<{ content: string; meta?: { path?: string } }>("vault.read", {
      path: vp,
      recordHit: false,
    });
    const resolvedPath = read?.meta?.path || vp;
    files.push({
      name: buildFlatVaultImportFileName(resolvedPath),
      contentText: typeof read?.content === "string" ? read.content : "",
    });
  }
  const targetDir = opts.targetDir ?? VAULT_FLAT_IMPORT_DIR;
  return importDiscreteFilesToWorkspace(auth, {
    files,
    targetDir,
    overwrite: opts.overwrite === true,
  });
}

/** 将资源栏文件（工作区或外部挂载）收入知识库指定文件柜/目录，并自动刷新知识库。 */
export async function sendResourceFileToVault(
  transport: DaemonTransport,
  input: {
    alias: string;
    relativePath: string;
    targetFolder: string;
    targetName: string;
    format: VaultFormat;
    tier: VaultTier;
    createCabinet?: { title: string; category: string };
    updatedBy?: string;
  },
): Promise<{ path: string; parsedOffice: boolean }> {
  const sourceLabel = input.alias === "workspace" ? input.relativePath : `@${input.alias}/${input.relativePath}`;
  let content = "";
  let parsedOffice = false;

  if (OFFICE_IMPORT_EXT_RE.test(input.relativePath)) {
    const parsed = await transport.rpc<ParsedOfficeDocResult>("mounts.parse_office", {
      alias: input.alias,
      relativePath: input.relativePath,
    });
    content = formatParsedOfficeToMarkdown(parsed, sourceLabel);
    parsedOffice = true;
  } else {
    const read = await transport.rpc<{ content?: string }>("mounts.read_text", {
      alias: input.alias,
      relativePath: input.relativePath,
      maxBytes: 2 * 1024 * 1024,
    });
    content = typeof read?.content === "string" ? read.content : "";
  }

  const cleanFolder = input.targetFolder.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (cleanFolder) {
    if (input.createCabinet && input.createCabinet.title.trim()) {
      await transport.rpc("vault.mkdir", {
        folder: cleanFolder,
        cabinet: {
          title: input.createCabinet.title.trim(),
          category: input.createCabinet.category.trim() || "资源收藏",
        },
      });
    } else {
      await transport.rpc("vault.mkdir", { folder: cleanFolder });
    }
  }

  const targetPath = buildVaultTargetPath(cleanFolder, input.targetName, input.format);
  const res = await transport.rpc<{ meta?: { path?: string } }>("vault.write", {
    path: targetPath,
    format: input.format,
    tier: input.tier,
    content,
    updatedBy: input.updatedBy || "资源栏入库",
  });
  notifyVaultChanged();
  return { path: res?.meta?.path || targetPath, parsedOffice };
}
