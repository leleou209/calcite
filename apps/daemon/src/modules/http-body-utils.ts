/**
 * Shared HTTP JSON body parsing & plain-object validation helpers for modular daemon HTTP services.
 */
import type { IncomingMessage } from "node:http";

export const DEFAULT_HTTP_JSON_MAX_BYTES = 256 * 1024;

export type JsonBodyReadResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; status: number; error: string };

export function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

/**
 * Reads and parses a bounded UTF-8 JSON object body from a Node HTTP `IncomingMessage`.
 * Empty bodies resolve to `{ ok: true, value: {} }`.
 */
export function readJsonBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_HTTP_JSON_MAX_BYTES,
): Promise<JsonBodyReadResult> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (result: JsonBodyReadResult): void => {
      if (done) return;
      done = true;
      resolvePromise(result);
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        finish({ ok: false, status: 413, error: "payload_too_large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        finish({ ok: true, value: {} });
        return;
      }
      try {
        const parsed = JSON.parse(text) as unknown;
        finish(
          isPlainRecord(parsed)
            ? { ok: true, value: parsed }
            : { ok: false, status: 400, error: "bad_json" },
        );
      } catch {
        finish({ ok: false, status: 400, error: "bad_json" });
      }
    });
    req.on("error", () => finish({ ok: false, status: 400, error: "body_error" }));
  });
}
