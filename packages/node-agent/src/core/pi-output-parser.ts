/**
 * @calcite/node-agent v2 —— Pi 输出解析、交付契约提取与脱敏工具（拆自 pi-executor-v2.ts）。
 */
import type { PortDef } from "@calcite/contract";

/**
 * 从受管运行输入中提取「本步骤预期产出」交付契约。
 * 预算收束时随拒绝/收束指令一起下发，避免模型在只剩短文本的情况下丢失验收标准。
 * 只提取契约文本，不注入任何结论、证据或报告内容。
 */
export function extractStepDeliverableContract(input: string): string {
  const marker = "本步骤预期产出：";
  const text = input.trim();
  const start = text.indexOf(marker);
  if (start < 0) return "";
  let body = text.slice(start + marker.length);
  const end = body.search(/\n\s*\n\s*(?:执行约束|验收意见|\[)/);
  if (end >= 0) body = body.slice(0, end);
  return body.trim().replace(/\s+/g, " ").slice(0, 800);
}

/** W15：从 AI 节点回复文本中提取 `<<<PORT:id>>>...<<<END_PORT>>>`（或同键 JSON）分口输出。 */
export function parseAiPortOutputs(
  content: string,
  declaredOutputs?: PortDef[],
): {
  portOutputs?: Record<string, { content: string }>;
  inferredVerdict?: "PASS" | "REJECT";
  inferredReason?: string;
  inferredRoute?: string;
} {
  if (!declaredOutputs || declaredOutputs.length === 0 || !content) return {};
  const declaredById = new Map<string, PortDef>();
  for (const p of declaredOutputs) declaredById.set(p.id, p);

  const portOutputs: Record<string, { content: string }> = {};
  const tagRe = /<<<PORT:([A-Za-z0-9_.-]+)>>>\s*([\s\S]*?)\s*<<<END_PORT>>>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(content)) !== null) {
    const id = m[1]!;
    const val = (m[2] ?? "").trim();
    if (declaredById.has(id) && val.length > 0) {
      portOutputs[id] = { content: val };
    }
  }

  if (Object.keys(portOutputs).length === 0) {
    const trimmed = content.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            if (!declaredById.has(k) || v === undefined || v === null || v === "") continue;
            const textVal = typeof v === "string" ? v.trim() : JSON.stringify(v, null, 2);
            if (textVal) portOutputs[k] = { content: textVal };
          }
        }
      } catch {
        /* 普通文本非 JSON */
      }
    }
  }

  const emittedIds = Object.keys(portOutputs);
  if (emittedIds.length === 0) return {};

  let inferredVerdict: "PASS" | "REJECT" | undefined;
  let inferredReason: string | undefined;
  let inferredRoute: string | undefined;

  for (const id of emittedIds) {
    const def = declaredById.get(id);
    if (!def) continue;
    if (def.role === "reject" || id === "reject") {
      inferredVerdict = "REJECT";
      inferredReason = portOutputs[id]!.content;
    } else if (def.role === "route" && !inferredRoute) {
      inferredRoute = def.routeKey?.trim() || def.id;
    }
  }
  return {
    portOutputs,
    ...(inferredVerdict ? { inferredVerdict } : {}),
    ...(inferredReason ? { inferredReason } : {}),
    ...(inferredRoute ? { inferredRoute } : {}),
  };
}

/**
 * G16：治理回合不接收上一回合的旧状态块。即使上游反馈边把旧输出带回，
 * 也先剥掉 `<commander_state>` / `<state>` 再进入新回合提示。
 */
export function stripLegacyStateBlocks(text: string): string {
  return text
    .replace(/<commander_state>[\s\S]*?<\/commander_state>/gi, "")
    .replace(/<state>[\s\S]*?<\/state>/gi, "")
    .trim();
}

export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** W21-4：对 provider 错误字符串做凭据脱敏，避免密钥泄露到事件/日志。 */
export function redactSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{4,})\b/g, "[REDACTED]")
    .replace(/\b(AIza[0-9A-Za-z_-]{35})\b/g, "[REDACTED]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{30,})\b/g, "[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*["']?)[^\s"',;}{]+/gi, "$1[REDACTED]");
}

/** 流式/工具回调的截断 + 脱敏预览。 */
export function previewValue(value: unknown, max = 240): string {
  let text = typeof value === "string" ? value : safeJson(value);
  text = redactSecrets(text.replace(/\s+/g, " ").trim());
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
