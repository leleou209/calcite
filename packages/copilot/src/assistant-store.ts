/**
 * @calcite/copilot —— 助手持久化会话线程（W5-2）。
 *
 * 落盘：`<workspaceDir>/.calcite/graphs/<graphId>/assistant/threads/<threadId>/`
 *   - `meta.json`      原子写（线程元信息）
 *   - `messages.jsonl` 追加写（多轮消息）
 *
 * 铁律：纯持久化，不写图、不改拓扑版本。
 */
import { createHash, randomUUID } from "node:crypto";
import type { CapturedSecretAnnotation } from "./vault/index.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  assertSafeId,
  decodeBase64Strict,
  inspectImageBytes,
  isValidHex64,
  ResourceNotFoundError,
  SelectionValidationError,
  type CalciteUiArtifact,
  type CopilotProposal,
  type SelectionBundle,
  type SelectionImagePayload,
  type StoredSelection,
} from "@calcite/contract";

export const WORKSPACE_ASSISTANT_GRAPH_ID = "__workspace__";

export type AssistantRole = "user" | "assistant";

export interface AssistantToolCall {
  id: string;
  tool: string;
  args?: unknown;
  summary?: string;
  isError?: boolean;
  startedAt?: number;
  endedAt?: number;
}

export interface AssistantClarification {
  question: string;
  options: string[];
  allowFreeText?: boolean;
}

/**
 * 消息部件：按实际发生顺序排列（对齐 legacy parts 化）。
 * 思考 / 文本 / 工具结果交叉出现，渲染时按时穿插，而不是把工具全堆到消息底部。
 */
export type AssistantPart =
  | { type: "thinking"; text: string }
  | { type: "text"; text: string }
  | {
      type: "ui";
      /** W27：结构化 OpenUI 三位一体视图产物（持久化落盘可复现、离线可回放）。 */
      artifact: CalciteUiArtifact;
    }
  | {
      type: "tool";
      callId: string;
      tool: string;
      /** 压缩后的摘要（列表默认展示）。 */
      summary: string;
      /** 完整结果（点击展开查看，超长截断防刷爆）。 */
      detail?: string;
      isError?: boolean;
      startedAt?: number;
      endedAt?: number;
    };

export interface AssistantMessage {
  id: string;
  role: AssistantRole;
  content: string;
  createdAt: number;
  toolCalls?: AssistantToolCall[];
  proposal?: CopilotProposal;
  /**
   * 提案被采纳的持久化标记（解决「刷新后看不出是否已采纳 → 误触应用」）。
   * 由 UI `graph.apply` 成功后经 RPC 回写，或助手自身 `apply_proposal` 成功时自动回写。
   */
  proposalApplied?: { version: number; fromVersion?: number; minor?: boolean; at: number };
  clarification?: AssistantClarification;
  thinking?: string;
  /** 按时间顺序的部件（思考/文本/工具交叉）；旧 thinking/content/toolCalls 保留作为兼容回退。 */
  parts?: AssistantPart[];
  /** 断会话/超时截留：本轮异常结束时已产生的部分输出所对应的错误信息。 */
  error?: string;
  /** 用户随消息附带的图片/媒体附件（持久化供会话刷新与多模态回溯）。 */
  attachments?: Array<{ uri: string; name?: string; mimeType?: string }>;
  /** 会话标注快照索引（不含 blobs 字节；图片单独存于 selection-images/<sha256>）。 */
  selection?: StoredSelection;
  /** 本条消息自动检测并安全入库到全局密钥库的脱敏标注清单（绝不含明文）。 */
  capturedSecrets?: CapturedSecretAnnotation[];
  /** 发送幂等键（与 requestDigest 配对防网络重试重复落盘）。 */
  requestId?: string;
  /** 本次发送规范化请求摘要（SHA-256）。 */
  requestDigest?: string;
  /** 关联回合 ID，用于断线重试对账。 */
  turnId?: string;
  /** 图像投递状态（§7.3：不把已收录等同于已向模型附图或理解正确）。 */
  visionDelivery?: "none" | "textOnly" | "requested" | "failed";
}

export interface AssistantThreadSummary {
  threadId: string;
  graphId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  lastPreview: string;
}

export interface AssistantRollingSummary {
  /** 已压缩覆盖的历史消息条数（位于 messages[0..compactedCount)）。 */
  compactedCount: number;
  /** 确定性紧凑摘要（用户初始目标、已落地提案/版本、关键变更与待办）。 */
  text: string;
  updatedAt: number;
}

export interface AssistantPinnedContextItem {
  id: string;
  kind: "graph" | "file" | "folder" | "node" | "note";
  label: string;
  value?: string;
}

export interface AssistantContextSettings {
  keepRecentMessages?: number;
  autoCompactThreshold?: number;
}

export interface AssistantThreadMeta {
  threadId: string;
  graphId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** AI-3：超过历史窗口后的持久化滚动摘要，避免 10 轮后失忆。 */
  rollingSummary?: AssistantRollingSummary;
  /** AI-3：可选线程级思考深度覆写。 */
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high";
  /** 前台主 Agent ID（默认 "builtin:assistant"，或只读视角角色，或外置 CLI "ext:claude"/"ext:pi"/"ext:codex"）。 */
  foregroundAgentId?: string;
  /** 用户在上下文管理台手动钉选的常驻上下文条目。 */
  pinnedContext?: AssistantPinnedContextItem[];
  /** 线程级上下文保留/自动压缩参数。 */
  contextSettings?: AssistantContextSettings;
  /** 线程级自定义系统提示词（覆盖或补充工作区主助手提示词）。 */
  customSystemPrompt?: string;
  /** 外置 CLI 多轮会话续接 ID 映射（runtimeId -> native sessionId / threadId）。 */
  externalCliSessions?: Record<string, string>;
}

export interface AssistantThreadDetail {
  meta: AssistantThreadMeta;
  messages: AssistantMessage[];
}

function atomicWrite(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, data, "utf8");
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 忽略临时文件清理失败 */
    }
    throw err;
  }
}

function atomicWriteBuffer(path: string, data: Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 忽略临时文件清理失败 */
    }
    throw err;
  }
}

function sha256HexBuf(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const DEFAULT_THREAD_TITLES = new Set(["", "新助手会话", "新的对话", "New Assistant Thread"]);

/** 从首条用户消息自动提炼简洁可读的会话标题（去除多余空白与代码块标记，上限 26 字）。 */
export function deriveThreadTitleFromMessage(content: string): string | undefined {
  const cleaned = String(content ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\[OpenUI:[^\]]*\]\s*/i, "")
    .replace(/[#>*`]/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!cleaned) return undefined;
  const compact = cleaned.replace(/\s+/g, " ").trim();
  if (!compact) return undefined;
  const chars = Array.from(compact);
  return chars.length > 26 ? `${chars.slice(0, 26).join("")}…` : compact;
}

export class AssistantStore {
  private readonly workspaceDir: string;
  /** W23-5（P1-S6）：按 threadId 串行化异步读改写操作，避免并发覆盖。 */
  private readonly writeQueues = new Map<string, Promise<unknown>>();

  constructor(workspaceDir: string) {
    if (typeof workspaceDir !== "string" || workspaceDir.length === 0) {
      throw new Error("AssistantStore 需要非空 workspaceDir");
    }
    this.workspaceDir = workspaceDir;
  }

  /** 按 threadId 串行执行异步/同步写操作。 */
  withThreadLock<T>(threadId: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.writeQueues.get(threadId) ?? Promise.resolve();
    const run = prev.then(
      () => fn(),
      () => fn(),
    );
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.writeQueues.set(threadId, settled);
    void settled.finally(() => {
      if (this.writeQueues.get(threadId) === settled) {
        this.writeQueues.delete(threadId);
      }
    });
    return run;
  }

  private threadsRoot(graphId: string): string {
    if (graphId === WORKSPACE_ASSISTANT_GRAPH_ID) {
      return join(this.workspaceDir, ".calcite", "assistant", "threads");
    }
    assertSafeId(graphId, "graphId");
    return join(this.workspaceDir, ".calcite", "graphs", graphId, "assistant", "threads");
  }

  private threadDir(graphId: string, threadId: string): string {
    assertSafeId(threadId, "threadId");
    return join(this.threadsRoot(graphId), threadId);
  }

  private metaFile(graphId: string, threadId: string): string {
    return join(this.threadDir(graphId, threadId), "meta.json");
  }

  private messagesFile(graphId: string, threadId: string): string {
    return join(this.threadDir(graphId, threadId), "messages.jsonl");
  }

  private selectionImagesDir(graphId: string, threadId: string): string {
    return join(this.threadDir(graphId, threadId), "selection-images");
  }

  private selectionImageFile(graphId: string, threadId: string, digest: string): string {
    if (!isValidHex64(digest)) {
      throw new SelectionValidationError("图片摘要格式非法（仅允许 64 位小写十六进制 SHA-256）", {
        reason: "invalid_digest",
      });
    }
    return join(this.selectionImagesDir(graphId, threadId), digest);
  }

  /**
   * 原子写入本轮标注引用的图片快照到 `<threadDir>/selection-images/<sha256>`。
   * 返回本次实际新写入的 digest 列表，便于 appendMessage 失败时精准回滚孤儿图。
   */
  commitSelectionImages(graphId: string, threadId: string, bundle: SelectionBundle): string[] {
    if (!existsSync(this.metaFile(graphId, threadId))) {
      throw new ResourceNotFoundError("thread", threadId);
    }
    if (bundle.blobs.length === 0) return [];
    const newlyWritten: string[] = [];
    for (const blob of bundle.blobs) {
      const file = this.selectionImageFile(graphId, threadId, blob.digest);
      const decoded = decodeBase64Strict(blob.base64);
      if (!decoded) {
        throw new SelectionValidationError(`图片 ${blob.digest.slice(0, 12)} base64 解码失败`, {
          reason: "invalid_blob",
        });
      }
      const actualDigest = sha256HexBuf(decoded);
      if (actualDigest !== blob.digest) {
        throw new SelectionValidationError(`图片 ${blob.digest.slice(0, 12)} 字节摘要不匹配`, {
          reason: "digest_mismatch",
        });
      }
      const inspected = inspectImageBytes(decoded);
      if (!inspected) {
        throw new SelectionValidationError(`图片 ${blob.digest.slice(0, 12)} 魔数或尺寸校验失败`, {
          reason: "invalid_image",
        });
      }
      if (existsSync(file)) {
        try {
          const existing = readFileSync(file);
          if (sha256HexBuf(existing) === blob.digest) {
            continue;
          }
        } catch {
          /* 已损坏则覆盖 */
        }
      }
      atomicWriteBuffer(file, Buffer.from(decoded));
      newlyWritten.push(blob.digest);
    }
    return newlyWritten;
  }

  /**
   * appendMessage 失败时的孤儿图清理：仅删除未被线程内任何已落盘消息引用的候选 digest。
   */
  cleanupUnreferencedSelectionImages(graphId: string, threadId: string, candidateDigests: string[]): void {
    if (candidateDigests.length === 0) return;
    const referenced = new Set<string>();
    try {
      const messages = this.readMessages(graphId, threadId);
      for (const msg of messages) {
        if (!msg.selection) continue;
        for (const item of msg.selection.items) {
          for (const ev of item.snapshot.images) {
            referenced.add(ev.digest);
          }
        }
      }
    } catch {
      return;
    }
    for (const digest of candidateDigests) {
      if (referenced.has(digest)) continue;
      try {
        const file = this.selectionImageFile(graphId, threadId, digest);
        if (existsSync(file)) rmSync(file, { force: true });
      } catch {
        /* 忽略清理失败 */
      }
    }
  }

  /**
   * 按已授权消息中的摘要只读获取一张选区快照图片（禁止传路径，严防跨线程/越权摘要读取）。
   */
  readSelectionImage(
    graphId: string,
    threadId: string,
    messageId: string,
    digest: string,
  ): SelectionImagePayload {
    if (!isValidHex64(digest)) {
      throw new SelectionValidationError("图片摘要格式非法（仅允许 64 位小写十六进制 SHA-256）", {
        reason: "invalid_digest",
      });
    }
    const detail = this.readThread(graphId, threadId);
    if (!detail) throw new ResourceNotFoundError("thread", threadId);
    const msg = detail.messages.find((m) => m.id === messageId);
    if (!msg || !msg.selection) {
      throw new ResourceNotFoundError("selection_message", messageId);
    }
    const matchedEv = msg.selection.items
      .flatMap((it) => it.snapshot.images)
      .find((ev) => ev.digest === digest);
    if (!matchedEv) {
      throw new ResourceNotFoundError("selection_image", digest);
    }
    const file = this.selectionImageFile(graphId, threadId, digest);
    if (!existsSync(file)) {
      throw new ResourceNotFoundError("selection_image", digest);
    }
    const raw = readFileSync(file);
    if (sha256HexBuf(raw) !== digest) {
      throw new SelectionValidationError(`快照文件 ${digest.slice(0, 12)} 完整性校验失败`, {
        reason: "snapshot_corrupt",
      });
    }
    const inspected = inspectImageBytes(raw);
    if (!inspected) {
      throw new SelectionValidationError(`快照文件 ${digest.slice(0, 12)} 无法识别为合法图片`, {
        reason: "snapshot_corrupt",
      });
    }
    return {
      mime: inspected.mime,
      base64: raw.toString("base64"),
      width: inspected.width,
      height: inspected.height,
    };
  }

  /** 按 requestId 查找本线程内已落盘的用户消息（用于幂等去重与 409 冲突检测）。 */
  findMessageByRequestId(graphId: string, threadId: string, requestId: string): AssistantMessage | undefined {
    const detail = this.readThread(graphId, threadId);
    if (!detail) return undefined;
    return detail.messages.find((m) => m.role === "user" && m.requestId === requestId);
  }

  listThreads(graphId: string): AssistantThreadSummary[] {
    const root = this.threadsRoot(graphId);
    if (!existsSync(root)) return [];
    const out: AssistantThreadSummary[] = [];
    for (const threadId of readdirSyncSafe(root)) {
      const detail = this.readThread(graphId, threadId);
      if (!detail) continue;
      const meta = detail.meta;
      out.push({
        threadId: meta.threadId,
        graphId: meta.graphId,
        title: meta.title,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        messageCount: detail.messages.length,
        lastPreview: detail.messages.length > 0 ? previewOf(detail.messages[detail.messages.length - 1]!.content) : "",
      });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  createThread(graphId: string, title = "新助手会话"): AssistantThreadSummary {
    const now = Date.now();
    const threadId = `th-${now.toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
    const meta: AssistantThreadMeta = { threadId, graphId, title, createdAt: now, updatedAt: now };
    atomicWrite(this.metaFile(graphId, threadId), JSON.stringify(meta, null, 2));
    return {
      threadId,
      graphId,
      title,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      lastPreview: "",
    };
  }

  getThread(graphId: string, threadId: string): AssistantThreadDetail | undefined {
    const detail = this.readThread(graphId, threadId);
    return detail;
  }

  /**
   * 解析会话真正所属的 graphId。
   *
   * 芯片子运行使用 inlineGraph.id 作为 ctx.graphId，而侧边栏 thread 绑定在根图。
   * 优先检查 preferredGraphId，未命中时扫描所有图包的 assistant/threads，避免
   * 监听器/控制器在芯片内直接 `assistant_thread_not_found`。
   */
  resolveThreadGraphId(threadId: string, preferredGraphId?: string): string | undefined {
    const normalizedThreadId = String(threadId ?? "").trim();
    if (!normalizedThreadId) return undefined;
    try {
      assertSafeId(normalizedThreadId, "threadId");
    } catch {
      return undefined;
    }
    const preferred = String(preferredGraphId ?? "").trim();
    if (preferred) {
      try {
        if (this.getThread(preferred, normalizedThreadId)) return preferred;
      } catch {
        /* 损坏的 meta 不能让跨图解析整体失败 */
      }
    }
    if (preferred !== WORKSPACE_ASSISTANT_GRAPH_ID) {
      try {
        if (this.getThread(WORKSPACE_ASSISTANT_GRAPH_ID, normalizedThreadId)) {
          return WORKSPACE_ASSISTANT_GRAPH_ID;
        }
      } catch {
        /* 损坏的工作区线程 meta 不阻断后续图包扫描 */
      }
    }
    const graphsRoot = join(this.workspaceDir, ".calcite", "graphs");
    for (const graphId of readdirSyncSafe(graphsRoot)) {
      if (graphId === preferred) continue;
      try {
        assertSafeId(graphId, "graphId");
        if (this.getThread(graphId, normalizedThreadId)) return graphId;
      } catch {
        /* 跳过非法/损坏的图包目录，继续寻找 */
      }
    }
    return undefined;
  }

  appendMessage(graphId: string, threadId: string, msg: AssistantMessage): AssistantMessage {
    const dir = this.threadDir(graphId, threadId);
    if (!existsSync(this.metaFile(graphId, threadId))) {
      throw new Error(`助手线程不存在：${threadId}`);
    }
    mkdirSync(dir, { recursive: true });
    appendFileSync(this.messagesFile(graphId, threadId), JSON.stringify(msg) + "\n", "utf8");
    const meta = this.readMeta(graphId, threadId);
    if (meta) {
      let nextTitle = meta.title;
      if (msg.role === "user" && DEFAULT_THREAD_TITLES.has((meta.title ?? "").trim())) {
        const autoTitle = deriveThreadTitleFromMessage(msg.content);
        if (autoTitle) nextTitle = autoTitle;
      }
      const next: AssistantThreadMeta = { ...meta, title: nextTitle, updatedAt: msg.createdAt };
      atomicWrite(this.metaFile(graphId, threadId), JSON.stringify(next, null, 2));
    }
    return msg;
  }

  renameThread(graphId: string, threadId: string, title: string): AssistantThreadSummary {
    const meta = this.readMeta(graphId, threadId);
    if (!meta) {
      throw new ResourceNotFoundError("thread", threadId);
    }
    const trimmed = String(title ?? "").replace(/\s+/g, " ").trim();
    if (!trimmed) {
      throw new Error("会话名称不能为空");
    }
    const capped = Array.from(trimmed).slice(0, 80).join("");
    const updatedAt = Date.now();
    const next: AssistantThreadMeta = { ...meta, title: capped, updatedAt };
    atomicWrite(this.metaFile(graphId, threadId), JSON.stringify(next, null, 2));
    const detail = this.readThread(graphId, threadId);
    const messages = detail?.messages ?? [];
    const last = messages[messages.length - 1];
    return {
      threadId: next.threadId,
      graphId: next.graphId,
      title: next.title,
      createdAt: next.createdAt,
      updatedAt: next.updatedAt,
      messageCount: messages.length,
      lastPreview: last ? last.content.slice(0, 120) : "",
    };
  }

  deleteThread(graphId: string, threadId: string): void {
    const dir = this.threadDir(graphId, threadId);
    if (!existsSync(dir)) return;
    rmSync(dir, { recursive: true, force: true });
  }

  /**
   * 标记/清除提案的采纳状态（重写 messages.jsonl，原子写入）。
   * `version` 缺省 = 清除标记（如撤销后回到旧版本）。
   * 返回 `changed=false` 表示目标消息不存在或状态已一致，不做无意义重写。
   */
  markProposalApplied(
    graphId: string,
    threadId: string,
    input: { proposalId: string; version?: number; fromVersion?: number; minor?: boolean; at?: number },
  ): { ok: true; changed: boolean } {
    const detail = this.readThread(graphId, threadId);
    if (!detail) throw new Error(`助手线程不存在：${threadId}`);
    let changed = false;
    for (const msg of detail.messages) {
      if (msg.proposal?.id !== input.proposalId) continue;
      if (input.version === undefined) {
        if (msg.proposalApplied !== undefined) {
          delete msg.proposalApplied;
          changed = true;
        }
        continue;
      }
      if (
        msg.proposalApplied?.version === input.version &&
        msg.proposalApplied?.minor === input.minor
      ) {
        continue;
      }
      msg.proposalApplied = {
        version: input.version,
        ...(input.fromVersion !== undefined ? { fromVersion: input.fromVersion } : {}),
        ...(input.minor !== undefined ? { minor: input.minor } : {}),
        at: input.at ?? Date.now(),
      };
      changed = true;
    }
    if (changed) {
      atomicWrite(
        this.messagesFile(graphId, threadId),
        `${detail.messages.map((m) => JSON.stringify(m)).join("\n")}\n`,
      );
    }
    return { ok: true, changed };
  }

  updateRollingSummary(graphId: string, threadId: string, summary: AssistantRollingSummary): AssistantThreadMeta {
    const meta = this.readMeta(graphId, threadId);
    if (!meta) throw new ResourceNotFoundError("thread", threadId);
    const next: AssistantThreadMeta = {
      ...meta,
      rollingSummary: {
        compactedCount: Math.max(0, Math.floor(summary.compactedCount)),
        text: String(summary.text ?? "").trim(),
        updatedAt: Number.isFinite(summary.updatedAt) ? summary.updatedAt : Date.now(),
      },
      updatedAt: Math.max(meta.updatedAt, summary.updatedAt),
    };
    atomicWrite(this.metaFile(graphId, threadId), JSON.stringify(next, null, 2));
    return next;
  }

  updateThinkingLevel(
    graphId: string,
    threadId: string,
    thinkingLevel: AssistantThreadMeta["thinkingLevel"],
  ): AssistantThreadMeta {
    const meta = this.readMeta(graphId, threadId);
    if (!meta) throw new ResourceNotFoundError("thread", threadId);
    const next: AssistantThreadMeta = { ...meta, updatedAt: Date.now() };
    if (thinkingLevel) next.thinkingLevel = thinkingLevel;
    else delete next.thinkingLevel;
    atomicWrite(this.metaFile(graphId, threadId), JSON.stringify(next, null, 2));
    return next;
  }

  clearRollingSummary(graphId: string, threadId: string): AssistantThreadMeta {
    const meta = this.readMeta(graphId, threadId);
    if (!meta) throw new ResourceNotFoundError("thread", threadId);
    const next: AssistantThreadMeta = { ...meta, updatedAt: Date.now() };
    delete next.rollingSummary;
    atomicWrite(this.metaFile(graphId, threadId), JSON.stringify(next, null, 2));
    return next;
  }

  updateContextMeta(
    graphId: string,
    threadId: string,
    patch: {
      foregroundAgentId?: string | null;
      pinnedContext?: AssistantPinnedContextItem[];
      contextSettings?: AssistantContextSettings;
      customSystemPrompt?: string | null;
      externalCliSession?: { runtimeId: string; sessionId: string | null };
    },
  ): AssistantThreadMeta {
    const meta = this.readMeta(graphId, threadId);
    if (!meta) throw new ResourceNotFoundError("thread", threadId);
    const next: AssistantThreadMeta = { ...meta, updatedAt: Date.now() };
    if (patch.foregroundAgentId !== undefined) {
      const cleaned = typeof patch.foregroundAgentId === "string" ? patch.foregroundAgentId.trim() : "";
      if (!cleaned || cleaned === "builtin:assistant") delete next.foregroundAgentId;
      else next.foregroundAgentId = cleaned;
    }
    if (patch.customSystemPrompt !== undefined) {
      const cleaned = typeof patch.customSystemPrompt === "string" ? patch.customSystemPrompt.trim().slice(0, 16_000) : "";
      if (!cleaned) delete next.customSystemPrompt;
      else next.customSystemPrompt = cleaned;
    }
    if (patch.pinnedContext !== undefined) {
      next.pinnedContext = patch.pinnedContext
        .filter((it) => it && typeof it.id === "string" && it.id.trim() && typeof it.label === "string" && it.label.trim())
        .slice(0, 24)
        .map((it) => ({
          id: it.id.trim(),
          kind: it.kind,
          label: it.label.trim().slice(0, 160),
          ...(typeof it.value === "string" && it.value.trim() ? { value: it.value.trim().slice(0, 1200) } : {}),
        }));
    }
    if (patch.contextSettings !== undefined) {
      const merged: AssistantContextSettings = { ...(next.contextSettings ?? {}) };
      if (typeof patch.contextSettings.keepRecentMessages === "number" && Number.isFinite(patch.contextSettings.keepRecentMessages)) {
        merged.keepRecentMessages = Math.max(2, Math.min(40, Math.round(patch.contextSettings.keepRecentMessages)));
      }
      if (typeof patch.contextSettings.autoCompactThreshold === "number" && Number.isFinite(patch.contextSettings.autoCompactThreshold)) {
        merged.autoCompactThreshold = Math.max(6, Math.min(60, Math.round(patch.contextSettings.autoCompactThreshold)));
      }
      next.contextSettings = merged;
    }
    if (patch.externalCliSession) {
      const sessions = { ...(next.externalCliSessions ?? {}) };
      if (patch.externalCliSession.sessionId) {
        sessions[patch.externalCliSession.runtimeId] = patch.externalCliSession.sessionId;
      } else {
        delete sessions[patch.externalCliSession.runtimeId];
      }
      next.externalCliSessions = sessions;
    }
    atomicWrite(this.metaFile(graphId, threadId), JSON.stringify(next, null, 2));
    return next;
  }

  private readThread(graphId: string, threadId: string): AssistantThreadDetail | undefined {
    const meta = this.readMeta(graphId, threadId);
    if (!meta) return undefined;
    const messages = this.readMessages(graphId, threadId);
    return { meta, messages };
  }

  private readMeta(graphId: string, threadId: string): AssistantThreadMeta | undefined {
    const file = this.metaFile(graphId, threadId);
    if (!existsSync(file)) return undefined;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      throw new Error(`助手线程 meta 损坏：${file}（${(err as Error).message}）`);
    }
    if (
      !isRecord(raw) ||
      typeof raw.threadId !== "string" ||
      typeof raw.graphId !== "string" ||
      typeof raw.title !== "string" ||
      typeof raw.createdAt !== "number" ||
      typeof raw.updatedAt !== "number"
    ) {
      throw new Error(`助手线程 meta 结构非法：${file}`);
    }
    const rawSummary = isRecord(raw.rollingSummary) ? raw.rollingSummary : undefined;
    const rollingSummary: AssistantRollingSummary | undefined =
      rawSummary &&
      typeof rawSummary.compactedCount === "number" &&
      typeof rawSummary.text === "string" &&
      typeof rawSummary.updatedAt === "number"
        ? {
            compactedCount: rawSummary.compactedCount,
            text: rawSummary.text,
            updatedAt: rawSummary.updatedAt,
          }
        : undefined;
    const rawThinking = typeof raw.thinkingLevel === "string" ? raw.thinkingLevel : undefined;
    const thinkingLevel =
      rawThinking === "off" ||
      rawThinking === "minimal" ||
      rawThinking === "low" ||
      rawThinking === "medium" ||
      rawThinking === "high"
        ? rawThinking
        : undefined;
    const foregroundAgentId =
      typeof raw.foregroundAgentId === "string" && raw.foregroundAgentId.trim()
        ? raw.foregroundAgentId.trim()
        : undefined;
    const pinnedContext = Array.isArray(raw.pinnedContext)
      ? raw.pinnedContext
          .filter((it): it is AssistantPinnedContextItem => isRecord(it) && typeof it.id === "string" && typeof it.label === "string")
          .map((it) => ({
            id: it.id,
            kind: (["graph", "file", "folder", "node", "note"].includes(String(it.kind)) ? it.kind : "note") as AssistantPinnedContextItem["kind"],
            label: it.label,
            ...(typeof it.value === "string" ? { value: it.value } : {}),
          }))
      : undefined;
    const rawCtxSettings = isRecord(raw.contextSettings) ? raw.contextSettings : undefined;
    const contextSettings: AssistantContextSettings | undefined = rawCtxSettings
      ? {
          ...(typeof rawCtxSettings.keepRecentMessages === "number" ? { keepRecentMessages: rawCtxSettings.keepRecentMessages } : {}),
          ...(typeof rawCtxSettings.autoCompactThreshold === "number" ? { autoCompactThreshold: rawCtxSettings.autoCompactThreshold } : {}),
        }
      : undefined;
    const customSystemPrompt =
      typeof raw.customSystemPrompt === "string" && raw.customSystemPrompt.trim()
        ? raw.customSystemPrompt.trim()
        : undefined;
    const rawExtSessions = isRecord(raw.externalCliSessions) ? raw.externalCliSessions : undefined;
    const externalCliSessions: Record<string, string> | undefined = rawExtSessions
      ? Object.fromEntries(
          Object.entries(rawExtSessions).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        )
      : undefined;
    return {
      threadId: raw.threadId,
      graphId: raw.graphId,
      title: raw.title,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      ...(rollingSummary ? { rollingSummary } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(foregroundAgentId ? { foregroundAgentId } : {}),
      ...(pinnedContext ? { pinnedContext } : {}),
      ...(contextSettings ? { contextSettings } : {}),
      ...(customSystemPrompt ? { customSystemPrompt } : {}),
      ...(externalCliSessions ? { externalCliSessions } : {}),
    };
  }

  private readMessages(graphId: string, threadId: string): AssistantMessage[] {
    const file = this.messagesFile(graphId, threadId);
    if (!existsSync(file)) return [];
    const out: AssistantMessage[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch (err) {
        throw new Error(`助手消息损坏：${line.slice(0, 80)}（${(err as Error).message}）`);
      }
      if (!isRecord(raw) || typeof raw.id !== "string" || (raw.role !== "user" && raw.role !== "assistant")) {
        throw new Error(`助手消息结构非法：${line.slice(0, 80)}`);
      }
      out.push(raw as unknown as AssistantMessage);
    }
    return out;
  }
}

function previewOf(content: string): string {
  const flat = content.replace(/\s+/g, " ").trim();
  return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
}

function readdirSyncSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
