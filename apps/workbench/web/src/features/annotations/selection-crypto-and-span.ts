/**
 * U06 annotations —— 确定性 SHA-256、安全选区 ID 生成与 UTF-16 文本锚点重定位。
 *
 * 从 lib/conversation-annotations.ts 拆分而来（U06 · AG-06）。
 */
import {
  CLIENT_SELECTION_LIMITS,
  type LocateResult,
  type SelectionSpan,
} from "./selection-types.ts";

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256HexSync(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const bitLen = bytes.length * 8;
  const paddedLen = (((bytes.length + 9 + 63) >> 6) << 6);
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

export async function sha256HexAsync(input: Uint8Array | string): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  if (typeof globalThis.crypto?.subtle?.digest === "function") {
    try {
      const buf = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(buf).set(bytes);
      const digest = await globalThis.crypto.subtle.digest("SHA-256", buf);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    } catch (err) {
      console.debug("[selection-crypto] subtle SHA-256 unavailable, using JS fallback:", err);
    }
  }
  return sha256HexSync(bytes);
}

export function generateSelectionId(prefix = "sel"): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 构造安全的 UTF-16 选段（不切断代理对，截取 ≤32 单元前后文）。 */
export function buildSafeTextSpan(fullText: string, rawFrom: number, rawTo: number): SelectionSpan | null {
  let from = Math.max(0, Math.min(fullText.length, Math.min(rawFrom, rawTo)));
  let to = Math.max(0, Math.min(fullText.length, Math.max(rawFrom, rawTo)));
  if (from > 0 && from < fullText.length) {
    const code = fullText.charCodeAt(from);
    if (code >= 0xdc00 && code <= 0xdfff) from -= 1;
  }
  if (to > 0 && to < fullText.length) {
    const code = fullText.charCodeAt(to - 1);
    if (code >= 0xd800 && code <= 0xdbff) to += 1;
  }
  const exact = fullText.slice(from, to);
  if (exact.length === 0) return null;
  let beforeStart = Math.max(0, from - CLIENT_SELECTION_LIMITS.maxBeforeAfterUnits);
  if (beforeStart > 0 && beforeStart < from) {
    const code = fullText.charCodeAt(beforeStart);
    if (code >= 0xdc00 && code <= 0xdfff) beforeStart += 1;
  }
  let afterEnd = Math.min(fullText.length, to + CLIENT_SELECTION_LIMITS.maxBeforeAfterUnits);
  if (afterEnd > to && afterEnd < fullText.length) {
    const code = fullText.charCodeAt(afterEnd - 1);
    if (code >= 0xd800 && code <= 0xdbff) afterEnd -= 1;
  }
  return {
    from,
    to,
    exact,
    before: fullText.slice(beforeStart, from),
    after: fullText.slice(to, afterEnd),
  };
}

/** 文本变更后重定位与消歧（§5.2）。 */
export function relocateTextSpan(
  docText: string,
  span: SelectionSpan,
  expectedRevision?: string,
  currentRevision?: string,
): { status: LocateResult; range?: { from: number; to: number }; candidates?: Array<{ from: number; to: number; preview: string }> } {
  if (!span.exact) return { status: "snapshotOnly" };
  if (docText.slice(span.from, span.to) === span.exact) {
    return {
      status: !expectedRevision || !currentRevision || expectedRevision === currentRevision ? "exact" : "relocated",
      range: { from: span.from, to: span.to },
    };
  }
  const matches: Array<{ from: number; to: number; score: number; preview: string }> = [];
  let searchFrom = 0;
  while (searchFrom <= docText.length - span.exact.length) {
    const idx = docText.indexOf(span.exact, searchFrom);
    if (idx < 0) break;
    const to = idx + span.exact.length;
    const beforeSlice = docText.slice(Math.max(0, idx - CLIENT_SELECTION_LIMITS.maxBeforeAfterUnits), idx);
    const afterSlice = docText.slice(to, Math.min(docText.length, to + CLIENT_SELECTION_LIMITS.maxBeforeAfterUnits));
    let sBefore = 0;
    while (
      sBefore < Math.min(beforeSlice.length, span.before.length) &&
      beforeSlice.charCodeAt(beforeSlice.length - 1 - sBefore) === span.before.charCodeAt(span.before.length - 1 - sBefore)
    ) {
      sBefore++;
    }
    let sAfter = 0;
    while (
      sAfter < Math.min(afterSlice.length, span.after.length) &&
      afterSlice.charCodeAt(sAfter) === span.after.charCodeAt(sAfter)
    ) {
      sAfter++;
    }
    matches.push({
      from: idx,
      to,
      score: sBefore + sAfter,
      preview: docText.slice(Math.max(0, idx - 16), Math.min(docText.length, to + 16)).replace(/\s+/g, " "),
    });
    searchFrom = idx + 1;
  }
  if (matches.length === 0) return { status: "snapshotOnly" };
  if (matches.length === 1) return { status: "relocated", range: { from: matches[0]!.from, to: matches[0]!.to } };
  matches.sort((a, b) => b.score - a.score || Math.abs(a.from - span.from) - Math.abs(b.from - span.from));
  if (matches[0]!.score > matches[1]!.score) {
    return { status: "relocated", range: { from: matches[0]!.from, to: matches[0]!.to } };
  }
  return {
    status: "ambiguous",
    candidates: matches.map(({ from, to, preview }) => ({ from, to, preview })),
  };
}
