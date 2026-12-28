/**
 * Typed HTTP client for Calcite Daemon Stages K1–K3 routes:
 * `/api/workspace/*`, `/api/lsp/*`, `/api/apps/*`, and workspace mount text file read/write.
 */
import { buildMountRawUrl, normalizeBase } from "./client/helpers.ts";
import type { DaemonTransport } from "./transport.ts";
import type { ParsedOfficeDocResult } from "../types.ts";

export type WorkspaceFetchLike = (input: string, init?: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

export interface WorkspaceClientAuth {
  baseUrl: string;
  token: string;
  fetchImpl?: WorkspaceFetchLike;
}
export interface WorkspaceFileItem { path: string; name: string; ext: string; size: number }
export interface WorkspaceListFilesResponse { ok: boolean; workspaceDir: string; files: WorkspaceFileItem[]; truncated: boolean }
export interface WorkspaceSearchMatch { line: number; column: number; text: string; matchStart: number; matchEnd: number }
export interface WorkspaceSearchFileGroup { path: string; matches: WorkspaceSearchMatch[] }
export interface WorkspaceSearchRequest { query: string; isRegex?: boolean; caseSensitive?: boolean; include?: string; exclude?: string; maxResults?: number }
export interface WorkspaceSearchResponse { ok: boolean; query: string; totalMatches: number; filesSearched: number; truncated: boolean; files: WorkspaceSearchFileGroup[] }
export interface WorkspaceReplaceRequest { query: string; replacement: string; paths?: string[]; isRegex?: boolean; caseSensitive?: boolean; dryRun?: boolean }
export interface WorkspaceReplaceResponse { ok: boolean; dryRun: boolean; filesChanged: number; totalReplacements: number; results: Array<{ path: string; replacements: number }> }
export interface WorkspaceGitFileChange { path: string; status: string }
export interface WorkspaceGitStatusResponse { ok: boolean; isGitRepo: boolean; branch: string; upstream?: string; ahead: number; behind: number; staged: WorkspaceGitFileChange[]; unstaged: WorkspaceGitFileChange[]; untracked: WorkspaceGitFileChange[] }
export interface WorkspaceGitDiffResponse { ok: boolean; path: string; staged: boolean; original: string; modified: string; isBinary: boolean; additions: number; deletions: number }
export interface WorkspaceEditorConfig { tabSize: number; insertSpaces: boolean; wordWrap: "on" | "off" }
export interface WorkspaceConfigResponse { ok: boolean; hasVscodeSettings: boolean; hasVscodeMcp?: boolean; editor: WorkspaceEditorConfig; filesExclude: string[]; mcpServerIds?: string[] }

export interface LspExternalServerStatus { id: string; languages: string[]; command: string; available: boolean; running: boolean }
export interface LspStatusResponse { ok: boolean; workspaceDir: string; builtinProviders: string[]; externalServers: LspExternalServerStatus[] }
export interface LspDiagnosticItem { line: number; column: number; endLine?: number; endColumn?: number; severity: "error" | "warn" | "info"; code?: string; message: string; source?: string }
export interface LspDiagnosticsResponse { ok: boolean; path: string; provider: string; diagnostics: LspDiagnosticItem[] }
export interface LspHoverResponse { ok: boolean; path: string; hover: { contents: string; range?: { startLine: number; startCol: number; endLine: number; endCol: number } } | null }
export interface LspLocation { path: string; line: number; column: number }
export interface LspDefinitionResponse { ok: boolean; path: string; locations: LspLocation[] }
export interface LspCompletionItem { label: string; kind: string; detail?: string; insertText?: string }
export interface LspCompletionsResponse { ok: boolean; path: string; items: LspCompletionItem[] }

export interface InstalledCalciteAppRecord {
  manifest: {
    id: string;
    name: string;
    version: string;
    description?: string;
    descriptionZh?: string;
    category?: string;
    contributes?: { surfaces?: Array<{ id: string; labels?: { zh?: string; en?: string }; uiEntry?: string }> };
  };
  source?: string;
  trusted: boolean;
}
export interface ListAppsResponse {
  ok: boolean;
  workspaceDir: string;
  builtinApps?: Array<{ id: string; name: string; description?: string; descriptionZh?: string; category?: string }>;
  apps?: InstalledCalciteAppRecord[];
  plugins?: InstalledCalciteAppRecord[];
  warnings?: string[];
}
export interface ScaffoldAppRequest {
  id: string;
  name: string;
  description?: string;
  scope?: "workspace" | "user";
  template: "surface-panel" | "document-viewer" | "theme-pack" | "external-agent";
  extensions?: string[];
  requiresMcp?: string[];
}
export interface ScaffoldAppResponse { ok: boolean; appId: string; dir: string; manifest: Record<string, unknown>; entryUiPath?: string }
export interface PackAppRequest { appId: string; outPath?: string; includeBase64?: boolean }
export interface PackAppResponse { ok: boolean; appId: string; pkgPath: string; sizeBytes: number; entryCount: number; base64?: string }
export interface InstallAppPkgRequest { pkgPath?: string; pkgBase64?: string; scope?: "workspace" | "user"; overwrite?: boolean }
export interface InstallAppPkgResponse { ok: boolean; appId: string; dir: string; manifest: Record<string, unknown>; trusted: boolean }
export interface AppUiTicketResponse { ok: boolean; ticket: string; expiresAt: number }
export interface WorkspaceFileReadResult { content: string; sizeBytes: number; truncated?: boolean; mimeType?: string }
export interface WorkspaceFileWriteResult { ok: true; uri: string; sizeBytes: number; mimeType: string }
export interface OfficeSaveParsedResponse { ok: true; path: string; sizeBytes: number; parsed: ParsedOfficeDocResult }
export interface PdfMetadata { title: string; author: string; subject: string; keywords: string }
export interface PdfPageInfo { index: number; width: number; height: number; rotation: number }
export interface PdfInfoResponse { ok: true; path: string; sizeBytes: number; pageCount: number; metadata: PdfMetadata; pages: PdfPageInfo[] }
export type PdfPageOp =
  | { op: "rotate"; pageIndex: number; deltaDegrees: 90 | 180 | 270 | -90 }
  | { op: "delete"; pageIndex: number }
  | { op: "move"; fromIndex: number; toIndex: number }
  | { op: "add_page"; afterIndex?: number; title?: string; body?: string };
export interface PdfAnnotationOp {
  pageIndex: number; text: string;
  position?: "top-left" | "top-right" | "bottom-left" | "bottom-right" | "center-watermark";
  x?: number; y?: number; fontSize?: number; colorHex?: string; opacity?: number;
}
export interface PdfEditRequest {
  path: string; saveAsPath?: string; metadata?: Partial<PdfMetadata>;
  pageOps?: PdfPageOp[]; annotations?: PdfAnnotationOp[];
}
export interface OfficeStarterCreateResponse { ok: true; path: string; kind: "docx" | "xlsx" | "pptx" | "pdf" | "odt" | "rtf"; sizeBytes: number }
export interface WorkspaceFileCreateResponse { ok: boolean; path: string; sizeBytes: number }
export interface WorkspaceFileRenameResponse { ok: boolean; fromPath: string; toPath: string }
export interface WorkspaceFileDuplicateResponse { ok: boolean; fromPath: string; toPath: string; name: string }
export interface WorkspaceFileDeleteResponse { ok: boolean; path: string }

export class WorkspaceIdeError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "WorkspaceIdeError";
    this.status = status;
    this.code = code;
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractError(payload: unknown, status: number, endpoint: string): { code: string; message: string } {
  if (isObjectRecord(payload)) {
    const code = typeof payload.error === "string" && payload.error.trim() ? payload.error.trim() : `HTTP_${status}`;
    const message = typeof payload.message === "string" && payload.message.trim()
      ? payload.message.trim()
      : `${endpoint} failed (${code}, HTTP ${status})`;
    return { code, message };
  }
  return { code: `HTTP_${status}`, message: `${endpoint} failed (HTTP ${status})` };
}

export class WorkspaceIdeClient {
  private readonly baseUrl: string;
  private token: string;
  private readonly fetchImpl: WorkspaceFetchLike;

  constructor(auth: WorkspaceClientAuth) {
    this.baseUrl = normalizeBase(auth.baseUrl);
    this.token = auth.token;
    this.fetchImpl = auth.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  getToken(): string {
    return this.token;
  }

  updateToken(nextToken: string): void {
    this.token = nextToken;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { ...(extra ?? {}) };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  private async requestJson<T>(
    method: "GET" | "POST",
    pathWithQuery: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${pathWithQuery}`, {
      method,
      headers: this.headers(body !== undefined ? { "Content-Type": "application/json" } : undefined),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });
    let payload: unknown = null;
    try {
      payload = await res.json();
    } catch (parseErr) {
      payload = { message: parseErr instanceof Error ? parseErr.message : `Invalid JSON (HTTP ${res.status})` };
    }
    if (!res.ok) {
      const { code, message } = extractError(payload, res.status, pathWithQuery);
      throw new WorkspaceIdeError(res.status, code, message);
    }
    return payload as T;
  }

  // ── Workspace & Git (`/api/workspace/*`) ──
  listFiles(opts: { q?: string; limit?: number; signal?: AbortSignal } = {}): Promise<WorkspaceListFilesResponse> {
    const params = new URLSearchParams();
    if (opts.q) params.set("q", opts.q);
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    const qs = params.toString();
    return this.requestJson("GET", `/api/workspace/files${qs ? `?${qs}` : ""}`, undefined, opts.signal);
  }
  search(req: WorkspaceSearchRequest, signal?: AbortSignal): Promise<WorkspaceSearchResponse> {
    return this.requestJson("POST", "/api/workspace/search", req, signal);
  }
  replace(req: WorkspaceReplaceRequest, signal?: AbortSignal): Promise<WorkspaceReplaceResponse> {
    return this.requestJson("POST", "/api/workspace/replace", req, signal);
  }
  gitStatus(signal?: AbortSignal): Promise<WorkspaceGitStatusResponse> {
    return this.requestJson("GET", "/api/workspace/git/status", undefined, signal);
  }
  gitDiff(relativePath: string, staged = false, signal?: AbortSignal): Promise<WorkspaceGitDiffResponse> {
    const params = new URLSearchParams({ path: relativePath, staged: staged ? "1" : "0" });
    return this.requestJson("GET", `/api/workspace/git/diff?${params.toString()}`, undefined, signal);
  }
  gitStage(req: { paths?: string[]; all?: boolean }): Promise<{ ok: boolean }> {
    return this.requestJson("POST", "/api/workspace/git/stage", req);
  }
  gitUnstage(req: { paths?: string[]; all?: boolean }): Promise<{ ok: boolean }> {
    return this.requestJson("POST", "/api/workspace/git/unstage", req);
  }
  gitDiscard(req: { path: string; deleteUntracked?: boolean }): Promise<{ ok: boolean }> {
    return this.requestJson("POST", "/api/workspace/git/discard", req);
  }
  gitCommit(message: string): Promise<{ ok: boolean; commitHash?: string; commit?: string; summary?: string }> {
    return this.requestJson("POST", "/api/workspace/git/commit", { message });
  }
  gitBranches(signal?: AbortSignal): Promise<{ ok: boolean; isGitRepo: boolean; current: string; branches: Array<{ name: string; current: boolean; lastCommit: string; subject: string }> }> {
    return this.requestJson("GET", "/api/workspace/git/branches", undefined, signal);
  }
  gitCheckout(req: { branch: string; create?: boolean }): Promise<{ ok: boolean; branch: string; created: boolean }> {
    return this.requestJson("POST", "/api/workspace/git/checkout", req);
  }
  gitLog(limit = 25, signal?: AbortSignal): Promise<{ ok: boolean; commits: Array<{ hash: string; shortHash: string; author: string; date: string; subject: string }> }> {
    return this.requestJson("GET", `/api/workspace/git/log?limit=${limit}`, undefined, signal);
  }
  gitStashList(signal?: AbortSignal): Promise<{ ok: boolean; entries: Array<{ ref: string; date: string; message: string }> }> {
    return this.requestJson("GET", "/api/workspace/git/stash", undefined, signal);
  }
  gitStashOp(req: { action: "push" | "pop" | "apply" | "drop"; ref?: string; message?: string }): Promise<{ ok: boolean; action: string; output?: string }> {
    return this.requestJson("POST", "/api/workspace/git/stash", req);
  }
  workspaceConfig(signal?: AbortSignal): Promise<WorkspaceConfigResponse> {
    return this.requestJson("GET", "/api/workspace/config", undefined, signal);
  }
  createWorkspaceFile(req: { path: string; content?: string; overwrite?: boolean }): Promise<WorkspaceFileCreateResponse> {
    return this.requestJson("POST", "/api/workspace/file/create", req);
  }
  renameWorkspaceFile(req: { fromPath: string; toPath: string }): Promise<WorkspaceFileRenameResponse> {
    return this.requestJson("POST", "/api/workspace/file/rename", req);
  }
  duplicateWorkspaceFile(req: { path: string; toPath?: string }): Promise<WorkspaceFileDuplicateResponse> {
    return this.requestJson("POST", "/api/workspace/file/duplicate", req);
  }
  deleteWorkspaceFile(req: { path: string }): Promise<WorkspaceFileDeleteResponse> {
    return this.requestJson("POST", "/api/workspace/file/delete", req);
  }
  saveOfficeDocx(req: { path: string; markdown: string; title?: string }): Promise<OfficeSaveParsedResponse> {
    return this.requestJson("POST", "/api/workspace/office/save-docx", req);
  }
  saveOfficeRtf(req: { path: string; markdown: string; title?: string }): Promise<OfficeSaveParsedResponse> {
    return this.requestJson("POST", "/api/workspace/office/save-rtf", req);
  }
  saveOfficeOdt(req: { path: string; markdown: string; title?: string }): Promise<OfficeSaveParsedResponse> {
    return this.requestJson("POST", "/api/workspace/office/save-odt", req);
  }
  saveOfficeXlsx(req: { path: string; sheets: Array<{ name: string; headers: string[]; rows: string[][] }> }): Promise<OfficeSaveParsedResponse> {
    return this.requestJson("POST", "/api/workspace/office/save-xlsx", req);
  }
  saveOfficePptx(req: { path: string; title?: string; slides: Array<{ title: string; text: string; notes?: string }> }): Promise<OfficeSaveParsedResponse> {
    return this.requestJson("POST", "/api/workspace/office/save-pptx", req);
  }
  getPdfInfo(path: string, signal?: AbortSignal): Promise<PdfInfoResponse> {
    return this.requestJson("POST", "/api/workspace/office/pdf-info", { path }, signal);
  }
  editPdf(req: PdfEditRequest): Promise<PdfInfoResponse> {
    return this.requestJson("POST", "/api/workspace/office/edit-pdf", req);
  }
  createOfficeStarter(req: { path: string; kind?: "docx" | "xlsx" | "pptx" | "pdf" | "odt" | "rtf"; title?: string; overwrite?: boolean }): Promise<OfficeStarterCreateResponse> {
    return this.requestJson("POST", "/api/workspace/office/create-starter", req);
  }

  // ── Open-Standard LSP (`/api/lsp/*`) ──
  lspStatus(signal?: AbortSignal): Promise<LspStatusResponse> {
    return this.requestJson("GET", "/api/lsp/status", undefined, signal);
  }
  lspDiagnostics(req: { path: string; content?: string }, signal?: AbortSignal): Promise<LspDiagnosticsResponse> {
    return this.requestJson("POST", "/api/lsp/diagnostics", req, signal);
  }
  lspHover(req: { path: string; line: number; column: number; content?: string }, signal?: AbortSignal): Promise<LspHoverResponse> {
    return this.requestJson("POST", "/api/lsp/hover", req, signal);
  }
  lspDefinition(req: { path: string; line: number; column: number; content?: string }, signal?: AbortSignal): Promise<LspDefinitionResponse> {
    return this.requestJson("POST", "/api/lsp/definition", req, signal);
  }
  lspCompletions(req: { path: string; line: number; column: number; content?: string }, signal?: AbortSignal): Promise<LspCompletionsResponse> {
    return this.requestJson("POST", "/api/lsp/completions", req, signal);
  }
  lspSymbols(req: { path: string; content?: string }, signal?: AbortSignal): Promise<{ ok: boolean; path: string; symbols: Array<{ name: string; kind: string; line: number; column: number; endLine: number; containerName?: string }> }> {
    return this.requestJson("POST", "/api/lsp/symbols", req, signal);
  }
  lspReferences(req: { path: string; line: number; column: number; content?: string }, signal?: AbortSignal): Promise<{ ok: boolean; path: string; references: Array<{ path: string; line: number; column: number; endLine: number; endColumn: number; preview?: string }> }> {
    return this.requestJson("POST", "/api/lsp/references", req, signal);
  }
  lspRename(req: { path: string; line: number; column: number; newName: string; content?: string; apply?: boolean }): Promise<{ ok: boolean; path: string; edits: Array<{ path: string; edits: Array<{ line: number; column: number; endLine: number; endColumn: number; newText: string }> }>; appliedFiles: string[] }> {
    return this.requestJson("POST", "/api/lsp/rename", req);
  }

  // ── Self-Authored Calcite Apps (`/api/apps/*`) ──
  listApps(signal?: AbortSignal): Promise<ListAppsResponse> {
    return this.requestJson("GET", "/api/apps", undefined, signal);
  }
  trustApp(appId: string, trusted: boolean): Promise<{ ok: boolean }> {
    return this.requestJson("POST", "/api/apps/trust", { appId, trusted });
  }
  scaffoldApp(req: ScaffoldAppRequest): Promise<ScaffoldAppResponse> {
    return this.requestJson("POST", "/api/apps/scaffold", req);
  }
  packApp(req: PackAppRequest): Promise<PackAppResponse> {
    return this.requestJson("POST", "/api/apps/pack", req);
  }
  installAppPkg(req: InstallAppPkgRequest): Promise<InstallAppPkgResponse> {
    return this.requestJson("POST", "/api/apps/install-pkg", req);
  }
  issueAppUiTicket(appId?: string): Promise<AppUiTicketResponse> {
    return this.requestJson("POST", "/api/apps/ui-ticket", appId ? { appId } : {});
  }
  issueMediaTicket(scope?: "preview"): Promise<{ ticket: string; expiresAt: number; ttlMs?: number }> {
    const qs = scope === "preview" ? "?scope=preview" : "";
    return this.requestJson("POST", `/api/media/ticket${qs}`);
  }
  saveHtmlPreviewDraft(
    alias: string,
    req: { path: string; content: string },
  ): Promise<{ ok: true; draftId: string; expiresAt: number }> {
    return this.requestJson("POST", `/api/mounts/${encodeURIComponent(alias || "workspace")}/preview-draft`, req);
  }

  buildAppUiUrl(appId: string, assetPath = "index.html", ticket?: string): string {
    const cleanAsset = assetPath
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .split("/")
      .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const pathPart = `${this.baseUrl}/api/apps/${encodeURIComponent(appId)}/ui/${cleanAsset || "index.html"}`;
    return ticket ? `${pathPart}?${new URLSearchParams({ ticket }).toString()}` : pathPart;
  }

  // ── Workspace File Read / Write ──
  async readWorkspaceTextFile(
    relativePath: string,
    opts: { alias?: string; maxBytes?: number; transport?: DaemonTransport; signal?: AbortSignal } = {},
  ): Promise<WorkspaceFileReadResult> {
    const alias = opts.alias?.trim() || "workspace";
    const maxBytes =
      typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
        ? Math.floor(opts.maxBytes)
        : 512 * 1024;
    if (opts.transport) {
      try {
        const rpcRes = await opts.transport.rpc<{ content?: string; text?: string; sizeBytes?: number; truncated?: boolean; mimeType?: string }>(
          "mounts.read_text",
          { alias, relativePath, maxBytes },
        );
        const content = typeof rpcRes.content === "string" ? rpcRes.content : typeof rpcRes.text === "string" ? rpcRes.text : "";
        return {
          content,
          sizeBytes: typeof rpcRes.sizeBytes === "number" ? rpcRes.sizeBytes : content.length,
          ...(typeof rpcRes.truncated === "boolean" ? { truncated: rpcRes.truncated } : {}),
          ...(typeof rpcRes.mimeType === "string" ? { mimeType: rpcRes.mimeType } : {}),
        };
      } catch (rpcErr) {
        const errCode = isObjectRecord(rpcErr) ? String(rpcErr.code ?? "") : "";
        const errDomain = isObjectRecord(rpcErr) && isObjectRecord(rpcErr.data) ? String(rpcErr.data.domainCode ?? "") : "";
        const errMsg = rpcErr instanceof Error ? rpcErr.message : String(rpcErr);
        const isBinaryRejection =
          errCode === "UNPROCESSABLE_ENTITY" ||
          errDomain === "UNPROCESSABLE_ENTITY" ||
          /UNPROCESSABLE_ENTITY|二进制文件|binary/i.test(errMsg);
        if (isBinaryRejection || !this.baseUrl) throw rpcErr;
      }
    }
    const res = await this.fetchImpl(buildMountRawUrl(this.baseUrl, alias, relativePath), {
      method: "GET",
      headers: this.headers({ Range: `bytes=0-${maxBytes - 1}` }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (res.status === 416) {
      const cr = res.headers?.get("content-range") ?? "";
      if (/\/0\s*$/.test(cr)) return { content: "", sizeBytes: 0, truncated: false };
    }
    if (!res.ok) {
      let msg = `Failed to read ${relativePath} (HTTP ${res.status})`;
      try {
        const raw = await res.text();
        if (raw.trim()) msg = raw.trim().slice(0, 240);
      } catch (readErr) {
        msg = readErr instanceof Error ? readErr.message : msg;
      }
      throw new WorkspaceIdeError(res.status, `HTTP_${res.status}`, msg);
    }
    const contentRange = res.headers?.get("content-range") ?? "";
    const rangeTotalMatch = /\/(\d+)\s*$/.exec(contentRange);
    const totalBytesFromHeader = rangeTotalMatch ? Number(rangeTotalMatch[1]) : undefined;
    const rawContent = await res.text();
    if (res.status === 206 && totalBytesFromHeader !== undefined && Number.isFinite(totalBytesFromHeader)) {
      const truncated = totalBytesFromHeader > maxBytes;
      const content = truncated && rawContent.endsWith("\uFFFD") ? rawContent.slice(0, -1) : rawContent;
      return { content, sizeBytes: totalBytesFromHeader, truncated };
    }
    if (rawContent.length > maxBytes) {
      return {
        content: rawContent.slice(0, maxBytes),
        sizeBytes: totalBytesFromHeader ?? rawContent.length,
        truncated: true,
      };
    }
    const sizeBytes = totalBytesFromHeader ?? rawContent.length;
    const truncated = totalBytesFromHeader !== undefined && totalBytesFromHeader > maxBytes;
    return { content: rawContent, sizeBytes, ...(truncated ? { truncated } : {}) };
  }

  async writeWorkspaceTextFile(
    relativePath: string,
    content: string,
    opts: { alias?: string; contentType?: string } = {},
  ): Promise<WorkspaceFileWriteResult> {
    const alias = opts.alias?.trim() || "workspace";
    const res = await this.fetchImpl(buildMountRawUrl(this.baseUrl, alias, relativePath), {
      method: "PUT",
      headers: this.headers({ "Content-Type": opts.contentType ?? "text/plain; charset=utf-8" }),
      body: content,
    });
    let payload: unknown = null;
    try {
      payload = await res.json();
    } catch (parseErr) {
      payload = { message: parseErr instanceof Error ? parseErr.message : `Write failed (HTTP ${res.status})` };
    }
    if (!res.ok) {
      const { code, message } = extractError(payload, res.status, `PUT ${relativePath}`);
      throw new WorkspaceIdeError(res.status, code, message);
    }
    const rec = isObjectRecord(payload) ? payload : {};
    return {
      ok: true,
      uri: typeof rec.uri === "string" ? rec.uri : `mount://${alias}/${relativePath}`,
      sizeBytes: typeof rec.sizeBytes === "number" ? rec.sizeBytes : content.length,
      mimeType: typeof rec.mimeType === "string" ? rec.mimeType : "text/plain",
    };
  }
}

export function createWorkspaceIdeClient(auth: WorkspaceClientAuth): WorkspaceIdeClient {
  return new WorkspaceIdeClient(auth);
}
