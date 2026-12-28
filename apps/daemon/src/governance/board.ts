/**
 * SW-3 · Shared Mission Board Pure Domain Module.
 * Pure types, mention extraction, target-order resolution, and fail-closed validation.
 */
import type { Governance as G } from "@calcite/contract";
import { isRecord, unexpectedKey } from "./validate-input.ts";

export const BOARD_MESSAGE_KINDS = ["brief", "update", "handoff", "steer", "question", "verdict"] as const;
export type BoardMessageKind = (typeof BOARD_MESSAGE_KINDS)[number];

export const BOARD_ATTACHMENT_KINDS = ["file", "diff", "selection", "run", "proof"] as const;
export type BoardAttachmentKind = (typeof BOARD_ATTACHMENT_KINDS)[number];

export interface BoardAttachment {
  kind: BoardAttachmentKind;
  ref: string;
  label?: string;
}

export const BOARD_SENDER_KINDS = ["user", "coordinator", "commander", "worker"] as const;
export type BoardSenderKind = (typeof BOARD_SENDER_KINDS)[number];

export interface BoardSender {
  kind: BoardSenderKind;
  id: string;
  label: string;
}

export interface BoardMessage {
  id: string;
  seq: number;
  at: number;
  from: BoardSender;
  mentions: string[];
  orderId?: string;
  kind: BoardMessageKind;
  body: string;
  attachments?: BoardAttachment[];
}

export type OrderState = G.OrderWrite | G.Order;

export const MAX_BOARD_BODY_CHARS = 8_000;
export const MAX_BOARD_ATTACHMENTS = 12;
export const MAX_BOARD_MENTIONS = 64;
export const MAX_BOARD_MESSAGES_IN_PROJECTION = 500;
export const DEFAULT_BOARD_VIEW_LIMIT = 100;

export const BOARD_FORBIDDEN_IDENTITY_KEYS = [
  "actor", "from", "sender", "sessionRef", "userId", "user", "identity", "issuer", "endpoint",
] as const;

const TERMINAL_ORDER_STATUSES: ReadonlySet<string> = new Set([
  "accepted", "cancelled", "superseded", "completed", "failed", "stopped",
]);
const MENTION_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const INLINE_MENTION_RE = /(?:^|[^A-Za-z0-9._%+-])@([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})/g;
const ATTACHMENT_KEYS = ["kind", "ref", "label"] as const;
const POST_INPUT_KEYS = ["body", "kind", "orderId", "mentions", "attachments"] as const;
const SENDER_KEYS = ["kind", "id", "label"] as const;

function unwrapOrder(entry: OrderState): G.Order {
  return "order" in entry && entry.order && typeof entry.order === "object" ? entry.order : (entry as G.Order);
}

function normalizeMentionToken(raw: string): string | undefined {
  const stripped = raw.trim().replace(/^@+/, "").replace(/[.:]+$/, "");
  if (!stripped || !MENTION_TOKEN_RE.test(stripped)) return undefined;
  return stripped.toLowerCase() === "all" ? "all" : stripped;
}

/** Extracts, normalizes, and deduplicates `@all`, `@C-01`, `@uid`, and `@orderId` mentions. */
export function extractBoardMentions(body: string, explicitMentions?: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | undefined) => {
    if (!candidate || seen.has(candidate) || out.length >= MAX_BOARD_MENTIONS) return;
    seen.add(candidate);
    out.push(candidate);
  };
  if (explicitMentions !== undefined) {
    for (const item of explicitMentions) {
      if (typeof item === "string") add(normalizeMentionToken(item));
    }
  }
  if (typeof body === "string" && body.includes("@")) {
    INLINE_MENTION_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = INLINE_MENTION_RE.exec(body)) !== null) add(normalizeMentionToken(match[1]!));
  }
  return out;
}

/**
 * Resolves mentions into active non-terminal target order IDs:
 * - `@all` -> all active non-terminal orders except `senderOrderId`
 * - `@<orderId>` -> exact active order match
 * - `@<nodeUid>` / `@<commanderId>` / `@<threadId>` -> active orders assigned to that member
 */
export function resolveMentionTargetOrderIds(
  mentions: readonly string[],
  orders: ReadonlyMap<string, OrderState>,
  senderOrderId?: string,
  members?: readonly G.Member[],
): string[] {
  if (!mentions.length || orders.size === 0) return [];
  const activeOrders: G.Order[] = [];
  for (const entry of orders.values()) {
    const order = unwrapOrder(entry);
    if (!TERMINAL_ORDER_STATUSES.has(order.status)) activeOrders.push(order);
  }
  if (!activeOrders.length) return [];

  const commanderIdToUid = new Map<string, string>();
  const uidToCommanderId = new Map<string, string>();
  for (const member of members ?? []) {
    const cid = member.commanderId?.trim();
    if (!cid) continue;
    commanderIdToUid.set(cid, member.key.nodeUid);
    uidToCommanderId.set(member.key.nodeUid, cid);
  }

  const matched = new Set<string>();
  const addTarget = (orderId: string) => {
    if (senderOrderId !== undefined && orderId === senderOrderId) return;
    matched.add(orderId);
  };

  for (const rawMention of mentions) {
    if (typeof rawMention !== "string") continue;
    const token = normalizeMentionToken(rawMention);
    if (!token) continue;
    if (token === "all") {
      for (const order of activeOrders) addTarget(order.id);
      continue;
    }
    const tokenLower = token.toLowerCase();
    if (tokenLower === "parent" && senderOrderId !== undefined) {
      const senderEntry = orders.get(senderOrderId);
      const parentId = senderEntry ? unwrapOrder(senderEntry).parent?.orderId : undefined;
      if (parentId && activeOrders.some((o) => o.id === parentId)) {
        addTarget(parentId);
      }
      continue;
    }
    const mappedUid = commanderIdToUid.get(token);
    let exactHit = false;
    for (const order of activeOrders) {
      if (order.id === token) {
        addTarget(order.id);
        exactHit = true;
      } else if (order.assignee.kind === "commander") {
        const uid = order.assignee.nodeUid;
        const cmdId = uidToCommanderId.get(uid);
        if (uid === token || cmdId === token || (mappedUid !== undefined && uid === mappedUid)) {
          addTarget(order.id);
          exactHit = true;
        }
      } else if (
        order.assignee.kind === "assistant" &&
        (order.assignee.threadId === token || tokenLower === "assistant" || tokenLower === "coordinator")
      ) {
        addTarget(order.id);
        exactHit = true;
      }
    }
    if (exactHit) continue;
    for (const order of activeOrders) {
      if (order.assignee.kind !== "commander") continue;
      const uid = order.assignee.nodeUid;
      const cmdId = uidToCommanderId.get(uid);
      if (uid.toLowerCase() === tokenLower || cmdId?.toLowerCase() === tokenLower) addTarget(order.id);
    }
  }
  return [...matched];
}

export function assertValidBoardSender(value: unknown): BoardSender {
  if (!isRecord(value)) throw new Error("看板发送者必须是对象");
  const extra = unexpectedKey(value, SENDER_KEYS);
  if (extra !== undefined) throw new Error(`看板发送者包含未支持字段：${extra}`);
  if (typeof value.kind !== "string" || !(BOARD_SENDER_KINDS as readonly string[]).includes(value.kind)) {
    throw new Error(`看板发送者类型无效：${String(value.kind)}`);
  }
  if (typeof value.id !== "string" || !value.id.trim() || value.id.length > 200) {
    throw new Error("看板发送者 id 不能为空且不得超过 200 字符");
  }
  if (typeof value.label !== "string" || !value.label.trim() || value.label.length > 120) {
    throw new Error("看板发送者 label 不能为空且不得超过 120 字符");
  }
  return { kind: value.kind as BoardSenderKind, id: value.id.trim(), label: value.label.trim() };
}

function validateAttachments(raw: unknown): BoardAttachment[] {
  if (!Array.isArray(raw)) throw new Error("attachments 必须是数组");
  if (raw.length > MAX_BOARD_ATTACHMENTS) throw new Error(`attachments 数量不能超过 ${MAX_BOARD_ATTACHMENTS} 项`);
  return raw.map((item, i) => {
    if (!isRecord(item)) throw new Error(`attachments[${i}] 必须是对象`);
    const extra = unexpectedKey(item, ATTACHMENT_KEYS);
    if (extra !== undefined) throw new Error(`attachments[${i}] 包含未支持字段：${extra}`);
    if (typeof item.kind !== "string" || !(BOARD_ATTACHMENT_KINDS as readonly string[]).includes(item.kind)) {
      throw new Error(`attachments[${i}].kind 无效：${String(item.kind)}`);
    }
    if (typeof item.ref !== "string" || !item.ref.trim() || item.ref.length > 512 || /[\u0000-\u001f]/.test(item.ref)) {
      throw new Error(`attachments[${i}].ref 必须是非空且不含控制字符的引用`);
    }
    let label: string | undefined;
    if (item.label !== undefined) {
      if (typeof item.label !== "string" || !item.label.trim() || item.label.length > 200) {
        throw new Error(`attachments[${i}].label 必须是非空字符串且不超过 200 字符`);
      }
      label = item.label.trim();
    }
    return { kind: item.kind as BoardAttachmentKind, ref: item.ref.trim(), ...(label !== undefined ? { label } : {}) };
  });
}

export interface ValidatedBoardPostPayload {
  body: string;
  kind: BoardMessageKind;
  orderId?: string;
  mentions: string[];
  attachments?: BoardAttachment[];
}

export interface ValidatedBoardPostInput extends ValidatedBoardPostPayload {
  from: BoardSender;
}

export function validateBoardPostInput(raw: unknown, trustedFrom: BoardSender): ValidatedBoardPostInput;
export function validateBoardPostInput(raw: unknown): ValidatedBoardPostPayload;
export function validateBoardPostInput(
  raw: unknown,
  trustedFrom?: BoardSender,
): ValidatedBoardPostPayload | ValidatedBoardPostInput {
  if (!isRecord(raw)) throw new Error("看板消息参数必须是对象");
  for (const key of BOARD_FORBIDDEN_IDENTITY_KEYS) {
    if (Object.hasOwn(raw, key)) throw new Error(`身份只能由宿主/会话派生，不能自报 ${key}`);
  }
  const extra = unexpectedKey(raw, POST_INPUT_KEYS);
  if (extra !== undefined) throw new Error(`看板消息包含未支持字段：${extra}`);
  if (typeof raw.body !== "string") throw new Error("body 必须是字符串");
  const body = raw.body.trim();
  if (!body) throw new Error("body 不能为空");
  if (body.length > MAX_BOARD_BODY_CHARS) throw new Error(`body 长度不能超过 ${MAX_BOARD_BODY_CHARS} 字符`);

  let kind: BoardMessageKind = "update";
  if (raw.kind !== undefined) {
    if (typeof raw.kind !== "string" || !(BOARD_MESSAGE_KINDS as readonly string[]).includes(raw.kind)) {
      throw new Error(`kind 只能是 ${BOARD_MESSAGE_KINDS.join(" / ")}`);
    }
    kind = raw.kind as BoardMessageKind;
  }

  let orderId: string | undefined;
  if (raw.orderId !== undefined) {
    if (typeof raw.orderId !== "string" || !raw.orderId.trim() || /[\u0000-\u001f]/.test(raw.orderId)) {
      throw new Error("orderId 必须是非空字符串");
    }
    orderId = raw.orderId.trim();
  }

  let explicitMentions: string[] | undefined;
  if (raw.mentions !== undefined) {
    if (!Array.isArray(raw.mentions)) throw new Error("mentions 必须是字符串数组");
    if (raw.mentions.length > MAX_BOARD_MENTIONS) throw new Error(`mentions 数量不能超过 ${MAX_BOARD_MENTIONS} 项`);
    explicitMentions = raw.mentions.map((m, i) => {
      if (typeof m !== "string" || !normalizeMentionToken(m)) throw new Error(`mentions[${i}] 格式无效`);
      return m;
    });
  }

  const mentions = extractBoardMentions(body, explicitMentions);
  const attachments = raw.attachments !== undefined ? validateAttachments(raw.attachments) : undefined;
  const base: ValidatedBoardPostPayload = {
    body,
    kind,
    mentions,
    ...(orderId !== undefined ? { orderId } : {}),
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
  };
  return trustedFrom !== undefined ? { ...base, from: assertValidBoardSender(trustedFrom) } : base;
}

/** Validates a persisted BoardMessage record during commit and journal replay. */
export function assertValidBoardMessage(value: unknown): BoardMessage {
  if (!isRecord(value)) throw new Error("看板记录无效");
  const extra = unexpectedKey(value, ["id", "seq", "at", "from", "mentions", "orderId", "kind", "body", "attachments"]);
  if (extra !== undefined) throw new Error(`看板记录包含未支持字段：${extra}`);
  if (typeof value.id !== "string" || !value.id.trim()) throw new Error("看板记录缺少 id");
  if (typeof value.seq !== "number" || !Number.isSafeInteger(value.seq) || value.seq < 1) {
    throw new Error("看板记录序号 seq 无效");
  }
  if (typeof value.at !== "number" || !Number.isSafeInteger(value.at) || value.at < 0) {
    throw new Error("看板记录时间戳 at 无效");
  }
  const from = assertValidBoardSender(value.from);
  const validated = validateBoardPostInput({
    body: value.body,
    kind: value.kind,
    ...(value.orderId !== undefined ? { orderId: value.orderId } : {}),
    mentions: value.mentions,
    ...(value.attachments !== undefined ? { attachments: value.attachments } : {}),
  });
  return {
    id: value.id.trim(),
    seq: value.seq,
    at: value.at,
    from,
    mentions: validated.mentions,
    ...(validated.orderId !== undefined ? { orderId: validated.orderId } : {}),
    kind: validated.kind,
    body: validated.body,
    ...(validated.attachments ? { attachments: validated.attachments } : {}),
  };
}

/** Projects recent board messages in ascending chronological order for governance.view. */
export function filterBoardMessagesForView(
  messages: readonly BoardMessage[] | undefined,
  options?: { orderId?: string; assigneeTokens?: readonly string[]; limit?: number },
): BoardMessage[] {
  if (!messages || messages.length === 0) return [];
  const limit = Math.max(1, Math.min(MAX_BOARD_MESSAGES_IN_PROJECTION, options?.limit ?? DEFAULT_BOARD_VIEW_LIMIT));
  let filtered: readonly BoardMessage[] = messages;
  if (options?.orderId) {
    const tokens = new Set<string>(["all", options.orderId.toLowerCase(), ...(options.assigneeTokens ?? []).map((t) => t.toLowerCase())]);
    filtered = messages.filter(
      (msg) => msg.orderId === undefined || msg.orderId === options.orderId || msg.mentions.some((m) => tokens.has(m.toLowerCase())),
    );
  }
  const ordered = [...filtered].sort((a, b) => a.seq - b.seq);
  return (ordered.length > limit ? ordered.slice(-limit) : ordered).map((msg) => structuredClone(msg));
}
