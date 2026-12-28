/**
 * @calcite/node-agent/desktop —— 视觉短期记忆与 Pi 上下文旧图无损裁剪器（VisualHistory）。
 *
 * 解决痛点：
 * - 连续 20–50 步电脑操控若把每一步截图都永久留在模型上下文里，视觉 Token 会爆炸；
 * - 仅清理本地 FrameBuffer 无法缩短 LLM 上下文；
 * - 本模块提供 `pruneVisualContextMessages()`（兼容 Pi AgentSession `transformContext`），
 *   仅保留最近 `maxActiveImages`（默认 3）张 `toolResult` 中的 `image` 块，
 *   较早的 `toolResult` 图片替换为紧凑文本占位，严格维持 `toolCall`/`toolResult` 协议配对完整，
 *   并提示模型可通过 `desktop_recall_frame({ frameId })` 随时回看历史关键帧。
 */
import type { VisualHistoryEntry } from "@calcite/contract";

export class VisualHistory {
  private readonly maxEntries: number;
  private readonly entries: VisualHistoryEntry[] = [];
  private nextSeq = 1;

  constructor(maxEntries = 200) {
    this.maxEntries = Math.max(20, maxEntries);
  }

  record(entry: Omit<VisualHistoryEntry, "seq">): VisualHistoryEntry {
    const full: VisualHistoryEntry = { seq: this.nextSeq++, ...entry };
    this.entries.push(full);
    while (this.entries.length > this.maxEntries) {
      this.entries.shift();
    }
    return full;
  }

  list(limit = 50): VisualHistoryEntry[] {
    return this.entries.slice(-Math.max(1, limit));
  }

  clear(): void {
    this.entries.length = 0;
  }
}

export interface ContextContentBlockLike {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface ContextMessageLike {
  role: string;
  toolName?: string;
  toolCallId?: string;
  content: string | ContextContentBlockLike[];
  details?: Record<string, unknown>;
  [key: string]: unknown;
}

function extractFrameLabel(msg: ContextMessageLike): string {
  const detailsFrameId = typeof msg.details?.frameId === "string" ? msg.details.frameId : undefined;
  if (detailsFrameId) return detailsFrameId;
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block.type === "text" && typeof block.text === "string") {
        const m = block.text.match(/"frameId"\s*:\s*"([^"]+)"/);
        if (m?.[1]) return m[1];
      }
    }
  }
  return "earlier-frame";
}

/**
 * 在发送给 LLM 之前裁剪旧的 `toolResult` 图片块：
 * - 始终保留倒数最新 `maxActiveImages`（默认 3）张图片；
 * - 更早的图片块被替换为单行文本提示（不删除 `toolResult` 消息本身，协议 100% 合规）；
 * - 绝不修改用户主动上传的 `role: "user"` 图片消息。
 */
export function pruneVisualContextMessages<T extends ContextMessageLike>(
  messages: readonly T[],
  maxActiveImages = 3,
): { messages: T[]; prunedImageCount: number; keptImageCount: number } {
  const keepLimit = Math.max(1, Math.floor(maxActiveImages));
  // 收集所有 toolResult 中 image 块的坐标 (msgIndex, blockIndex)
  const imageLocations: Array<{ msgIdx: number; blockIdx: number }> = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role !== "toolResult" || !Array.isArray(msg.content)) continue;
    for (let j = 0; j < msg.content.length; j++) {
      if (msg.content[j]?.type === "image") {
        imageLocations.push({ msgIdx: i, blockIdx: j });
      }
    }
  }

  if (imageLocations.length <= keepLimit) {
    return {
      messages: [...messages],
      prunedImageCount: 0,
      keptImageCount: imageLocations.length,
    };
  }

  const pruneCount = imageLocations.length - keepLimit;
  const toPrune = new Set<string>();
  for (let k = 0; k < pruneCount; k++) {
    const loc = imageLocations[k]!;
    toPrune.add(`${loc.msgIdx}:${loc.blockIdx}`);
  }

  const out: T[] = messages.map((msg, msgIdx) => {
    if (msg.role !== "toolResult" || !Array.isArray(msg.content)) return msg;
    let mutated = false;
    const frameId = extractFrameLabel(msg);
    const nextContent = msg.content.map((block, blockIdx) => {
      if (toPrune.has(`${msgIdx}:${blockIdx}`)) {
        mutated = true;
        return {
          type: "text",
          text: `[Visual frame pruned from active context: ${frameId}. Call desktop_recall_frame({ frameId: "${frameId}" }) if you need to re-inspect it.]`,
        };
      }
      return block;
    });
    return mutated ? ({ ...msg, content: nextContent } as T) : msg;
  });

  return {
    messages: out,
    prunedImageCount: pruneCount,
    keptImageCount: keepLimit,
  };
}
