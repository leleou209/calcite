/**
 * U11 · Webhook 鉴权、敏感头剥离、限流与示例构造器（纯函数 + 轻量滑窗）。
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { redactErrorSecrets, type WebhookTriggerConfig } from "@calcite/contract";

const SENSITIVE_HEADER_RE = /^(authorization|cookie|set-cookie|x-calcite-token|x-calcite-signature)$/i;
const SENSITIVE_HEADER_KEYWORD_RE = /(token|secret|api[-_]?key|password|passwd|auth)/i;

export function safeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? (v[0] ?? "") : (v ?? "");
    }
  }
  return "";
}

export function sanitizeWebhookHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, rawVal] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (SENSITIVE_HEADER_RE.test(key) || SENSITIVE_HEADER_KEYWORD_RE.test(key)) continue;
    const val = Array.isArray(rawVal) ? rawVal.join(", ") : (rawVal ?? "");
    if (!val) continue;
    out[key] = redactErrorSecrets(val).slice(0, 512);
  }
  return out;
}

export function verifyWebhookAuth(
  cfg: WebhookTriggerConfig,
  secret: string,
  headers: Record<string, string | string[] | undefined>,
  rawBody: Buffer,
): boolean {
  if (cfg.authMode === "bearer") {
    const auth = headerValue(headers, "authorization").trim();
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    if (!match) return false;
    return safeStringEqual(match[1]!.trim(), secret);
  }
  if (cfg.authMode === "header_token") {
    const hdr = (cfg.secretHeader ?? "x-calcite-token").trim() || "x-calcite-token";
    const val = headerValue(headers, hdr).trim();
    if (!val) return false;
    return safeStringEqual(val, secret);
  }
  // hmac_sha256
  const hdr = (cfg.secretHeader ?? "x-calcite-signature").trim() || "x-calcite-signature";
  const provided = headerValue(headers, hdr).trim();
  if (!provided) return false;
  const expectedHex = createHmac("sha256", secret).update(rawBody).digest("hex");
  const normalized = provided.toLowerCase().startsWith("sha256=") ? provided.slice(7).trim() : provided;
  return safeStringEqual(normalized.toLowerCase(), expectedHex.toLowerCase());
}

export function buildWebhookCurlExample(
  webhookUrl: string,
  authMode: WebhookTriggerConfig["authMode"],
  secret: string,
  secretHeader?: string,
): string {
  if (authMode === "header_token") {
    return `curl -X POST "${webhookUrl}" -H "${secretHeader || "x-calcite-token"}: ${secret}" -H "Content-Type: application/json" -d '{"event":"ping"}'`;
  }
  if (authMode === "hmac_sha256") {
    return `# Compute HMAC-SHA256 hex of raw body with secret, then send header '${secretHeader || "x-calcite-signature"}: sha256=<hex>'\ncurl -X POST "${webhookUrl}" -H "${secretHeader || "x-calcite-signature"}: sha256=<HMAC_HEX>" -H "Content-Type: application/json" -d '{"event":"ping"}'`;
  }
  return `curl -X POST "${webhookUrl}" -H "Authorization: Bearer ${secret}" -H "Content-Type: application/json" -d '{"event":"ping"}'`;
}
