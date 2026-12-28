/**
 * DaemonClient URL builders, HTTP upload/bootstrap helpers, batch slot loader, and SSE frame parsers.
 */
import type { AssistantMessage, AssistantStreamEvent, TransportEvent } from "../transport.ts";
import type { MediaAttachment, MountAccess, SlotMeta } from "../../types.ts";
import { isValidMountAlias, isSafeMountRelativePath } from "../../lib/desktop-bridge.ts";
import {
  DaemonError,
  isMethodNotFoundError,
  isRecord,
  type BootstrapCredentials,
  type FetchLike,
  type FetchResponseLike,
  type RpcErrorPayload,
  type SlotsBatchParams,
  type SlotsBatchResult,
  type SlotsRpcCaller,
} from "./types.ts";

export function normalizeBase(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  // Vite dev server 代理：浏览器直连 19420 会触发无 CORS 头的预检。开发态把
  // localhost:19420 映射到同源 /rpc、/sse-ticket、/events/stream（vite.config.ts proxy）。
  if (
    typeof window !== "undefined" &&
    window.location?.port === "5173" &&
    /^https?:\/\/(127\.0\.0\.1|localhost):19420$/.test(base)
  ) {
    return "";
  }
  return base;
}

export function buildSseUrl(baseUrl: string, runId: string, afterSeq: number, ticket: string): string {
  const q = new URLSearchParams({ runId, afterSeq: String(afterSeq), ticket });
  return `${normalizeBase(baseUrl)}/events/stream?${q.toString()}`;
}

export function buildGraphSseUrl(baseUrl: string, graphId: string, afterSeq: number, ticket: string): string {
  const q = new URLSearchParams({ graphId, afterSeq: String(afterSeq), ticket });
  return `${normalizeBase(baseUrl)}/events/stream?${q.toString()}`;
}

/** W5-2：助手流式频道 URL（一次性 ticket + assistantThreadId）。 */
export function buildAssistantSseUrl(baseUrl: string, threadId: string, ticket: string): string {
  const q = new URLSearchParams({ assistantThreadId: threadId, ticket });
  return `${normalizeBase(baseUrl)}/events/stream?${q.toString()}`;
}

/**
 * Wave 7/9：`<img>` / `<video>` 加载挂载资源 URL。
 * - 桌面端（Electron 内核自动注头）可不传 `ticket`，输出无参固定 URL，永久不过期且自动命中 Chromium 磁盘缓存；
 * - Web 端传入短期 `ticket` 拼入 `?ticket=`；
 * - 逐段 `encodeURIComponent` 且拒绝 `..` / 绝对路径 / NUL / Windows ADS，浏览器侧零逃逸。
 */
export function buildMountRawUrl(baseUrl: string, alias: string, relPath: string, ticket?: string): string {
  if (alias !== "workspace" && !isValidMountAlias(alias)) throw new Error(`非法挂载别名：${alias}`);
  if (!isSafeMountRelativePath(relPath)) throw new Error(`非法挂载相对路径：${relPath}`);
  const encodedPath = String(relPath ?? "")
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const suffix = encodedPath ? `/${encodedPath}` : "/";
  const basePath = `${normalizeBase(baseUrl)}/api/mounts/${encodeURIComponent(alias)}/raw${suffix}`;
  if (!ticket) return basePath;
  const q = new URLSearchParams({ ticket });
  return `${basePath}?${q.toString()}`;
}

/**
 * 编辑器 HTML 沙箱实时预览 URL（`/api/mounts/:alias/preview/:ticket/<relPath>`）：
 * 将只读媒体票据编码进路径前缀，使 HTML 内的相对 `./game.js` / `./style.css` / ES Modules / `./assets/*` / `fetch()` 自然解析。
 */
export function buildMountPreviewUrl(
  baseUrl: string,
  alias: string,
  ticket: string,
  relPath: string,
  opts?: { shim?: boolean; draftId?: string; v?: string | number },
): string {
  if (alias !== "workspace" && !isValidMountAlias(alias)) throw new Error(`非法挂载别名：${alias}`);
  const cleanTicket = String(ticket ?? "").trim();
  if (!cleanTicket || !/^[a-zA-Z0-9_-]{8,128}$/.test(cleanTicket)) throw new Error("非法预览票据");
  if (!isSafeMountRelativePath(relPath)) throw new Error(`非法挂载相对路径：${relPath}`);
  const encodedPath = String(relPath ?? "")
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  if (!encodedPath) throw new Error("预览文件路径不能为空");
  const basePath = `${normalizeBase(baseUrl)}/api/mounts/${encodeURIComponent(alias)}/preview/${encodeURIComponent(cleanTicket)}/${encodedPath}`;
  const q = new URLSearchParams();
  if (opts?.shim) q.set("shim", "1");
  if (opts?.draftId) q.set("draft", opts.draftId);
  if (opts?.v !== undefined && String(opts.v).length > 0) q.set("v", String(opts.v));
  const qs = q.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

/**
 * Wave 10 · W10-2：通过 `PUT /api/mounts/:alias/raw/*` 直接新建或保存磁盘文件（支持文本与 Blob/PNG 二进制）。
 * 桌面端由 Electron 内核自动补 `Authorization`，Web 端传入 token 兜底。
 */
export async function writeMountFile(input: {
  baseUrl: string;
  alias: string;
  relativePath: string;
  body: string | Blob | ArrayBuffer;
  contentType?: string;
  token?: string;
}): Promise<{ ok: true; uri: string; sizeBytes: number; mimeType: string }> {
  const url = buildMountRawUrl(input.baseUrl, input.alias, input.relativePath);
  const headers: Record<string, string> = {
    "content-type": input.contentType ?? (typeof input.body === "string" ? "text/plain; charset=utf-8" : "application/octet-stream"),
  };
  if (input.token) headers.Authorization = `Bearer ${input.token}`;
  const res = await fetch(url, { method: "PUT", headers, body: input.body });
  const payload = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(typeof payload.message === "string" ? payload.message : `写入失败（HTTP ${res.status}）`);
  }
  return payload as { ok: true; uri: string; sizeBytes: number; mimeType: string };
}

/** `POST /api/media/ticket` 返回的 5 分钟本机只读媒体票据。 */

export async function exchangeBootstrapNonce(
  baseUrl: string,
  nonce: string,
  fetchImpl?: FetchLike,
): Promise<BootstrapCredentials> {
  const trimmed = nonce.trim();
  if (!trimmed) {
    throw new DaemonError(
      "auth.bootstrap",
      { code: -32602, message: "引导码为空：请从 `calcite up` 输出的完整 URL 打开", httpStatus: 400, data: { domainCode: "INVALID_PARAMS" } },
      400,
    );
  }
  const base = baseUrl.replace(/\/+$/, "");
  const doFetch = fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));
  let res: FetchResponseLike;
  try {
    res = await doFetch(`${base}/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce: trimmed }),
    });
  } catch (err) {
    throw new DaemonError("auth.bootstrap", {
      code: -32000,
      message: `无法连接 Daemon：${(err as Error).message}`,
      httpStatus: 0,
    });
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (res.status === 401) {
    throw new DaemonError(
      "auth.bootstrap",
      {
        code: -32001,
        message: "引导码无效、已消费或已过期（HTTP 401）：请重新执行 `calcite up`",
        httpStatus: 401,
        data: { domainCode: "UNAUTHORIZED" },
      },
      401,
    );
  }
  if (!res.ok || !isRecord(body) || typeof body.token !== "string" || body.token.length === 0) {
    throw new DaemonError(
      "auth.bootstrap",
      { code: -32000, message: `引导码换取 Token 失败（HTTP ${res.status}）`, httpStatus: res.status },
      res.status,
    );
  }
  return {
    token: body.token,
    baseUrl: typeof body.baseUrl === "string" && body.baseUrl.length > 0 ? body.baseUrl : base,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// Wave 4 · W4-2 批量槽位（一次 RPC 消灭 N+1；老 Daemon -32601 自动回退）
// ═══════════════════════════════════════════════════════════════════════


export async function loadSlotsBatch(rpc: SlotsRpcCaller, params: SlotsBatchParams): Promise<SlotsBatchResult> {
  try {
    const res = await rpc<SlotsBatchResult>("archive.get_slots_batch", params);
    if (res && typeof res === "object" && isRecord(res.slots)) return res;
    throw new DaemonError("archive.get_slots_batch", {
      code: -32000,
      message: "archive.get_slots_batch 响应缺少 slots",
      httpStatus: 500,
    });
  } catch (err) {
    if (!isMethodNotFoundError(err)) throw err;
    const uids = params.nodeUids ?? [];
    const metas = await Promise.all(
      uids.map((nodeUid) =>
        rpc<SlotMeta>("archive.get_slot", {
          graphId: params.graphId,
          nodeUid,
          ...(params.branchId ? { branchId: params.branchId } : {}),
        }).catch(() => undefined),
      ),
    );
    const slots: Record<string, SlotMeta> = {};
    uids.forEach((uid, i) => {
      const meta = metas[i];
      if (meta) slots[uid] = meta;
    });
    return {
      graphId: params.graphId,
      ...(params.branchId ? { branchId: params.branchId } : {}),
      slots,
      fallbackUsed: true,
    };
  }
}


export function parseSseEvent(data: string): TransportEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string") return null;
  const seq = typeof parsed.seq === "number" ? parsed.seq : 0;
  const ephemeral = parsed.ephemeral === true;
  if (!ephemeral && typeof parsed.seq !== "number") return null;
  return {
    seq,
    type: parsed.type,
    ...(typeof parsed.nodeId === "string" ? { nodeId: parsed.nodeId } : {}),
    ...(typeof parsed.edgeId === "string" ? { edgeId: parsed.edgeId } : {}),
    ...(typeof parsed.timestamp === "number" ? { timestamp: parsed.timestamp } : {}),
    ...(isRecord(parsed.data) ? { data: parsed.data } : {}),
    ...(ephemeral ? { ephemeral: true } : {}),
  };
}

const ASSISTANT_EVENT_TYPES = new Set<AssistantStreamEvent["type"]>([
  "assistant_text_delta",
  "assistant_thinking_delta",
  "assistant_tool_start",
  "assistant_tool_end",
  "assistant_clarification",
  "assistant_proposal_ready",
  "assistant_turn_done",
  "assistant_turn_error",
]);

/** W5-2：解析助手频道帧（未识别的类型返回 null，绝不污染对话）。 */
export function parseAssistantEvent(data: string): AssistantStreamEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string") return null;
  if (!ASSISTANT_EVENT_TYPES.has(parsed.type as AssistantStreamEvent["type"])) return null;
  const threadId = typeof parsed.threadId === "string" ? parsed.threadId : "";
  const turnId = typeof parsed.turnId === "string" ? parsed.turnId : "";
  if (!threadId || !turnId) return null;
  const payload = isRecord(parsed.data) ? parsed.data : parsed;
  return {
    type: parsed.type as AssistantStreamEvent["type"],
    threadId,
    turnId,
    ...(typeof payload.delta === "string" ? { delta: payload.delta } : {}),
    ...(typeof payload.callId === "string" ? { callId: payload.callId } : {}),
    ...(typeof payload.tool === "string" ? { tool: payload.tool } : {}),
    ...(typeof payload.args === "string" ? { args: payload.args } : {}),
    ...(typeof payload.summary === "string" ? { summary: payload.summary } : {}),
    ...(typeof payload.isError === "boolean" ? { isError: payload.isError } : {}),
    ...(typeof payload.question === "string" ? { question: payload.question } : {}),
    ...(Array.isArray(payload.options) ? { options: payload.options.filter((item): item is string => typeof item === "string") } : {}),
    ...(typeof payload.allowFreeText === "boolean" ? { allowFreeText: payload.allowFreeText } : {}),
    ...(isRecord(payload.proposal) ? { proposal: payload.proposal as unknown as AssistantStreamEvent["proposal"] } : {}),
    ...(isRecord(payload.message) ? { message: payload.message as unknown as AssistantMessage } : {}),
    ...(typeof payload.domainCode === "string" ? { domainCode: payload.domainCode } : {}),
    ...(typeof payload.error === "string" ? { error: payload.error } : {}),
  };
}
