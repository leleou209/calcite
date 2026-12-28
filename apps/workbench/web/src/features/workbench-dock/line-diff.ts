/**
 * Pure line-diff engine (Myers/LCS with prefix/suffix trimming & large-file safety)
 * plus fuzzy subsequence matcher for Unified Quick Open & Command Palette (`Ctrl+P`).
 *
 * Zero DOM / React dependencies so Node native unit tests execute directly in milliseconds.
 */

export type SideBySideDiffKind = "context" | "added" | "removed" | "modified";

export interface InlineChangeSpans {
  leftStart: number;
  leftEnd: number;
  rightStart: number;
  rightEnd: number;
}

export interface SideBySideDiffRow {
  id: string;
  leftLineNo?: number;
  leftText?: string;
  rightLineNo?: number;
  rightText?: string;
  kind: SideBySideDiffKind;
  inlineSpans?: InlineChangeSpans;
}

export interface UnifiedDiffRow {
  id: string;
  leftLineNo?: number;
  rightLineNo?: number;
  text: string;
  kind: "context" | "added" | "removed";
}

export interface DiffSummary {
  additions: number;
  deletions: number;
  modifications: number;
  unchanged: number;
  totalRows: number;
}

export interface FuzzyMatchResult {
  score: number;
  indices: number[];
}

export interface RankedFuzzyItem<T> {
  item: T;
  score: number;
  indices: number[];
}

interface RawEditOp {
  type: "equal" | "delete" | "insert";
  leftIdx?: number;
  rightIdx?: number;
}

const MAX_LCS_CELLS = 400_000;

function splitNormalizedLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function computeInlineChangeSpans(left: string, right: string): InlineChangeSpans | undefined {
  if (left === right) return undefined;
  let prefix = 0;
  const maxPrefix = Math.min(left.length, right.length);
  while (prefix < maxPrefix && left.charCodeAt(prefix) === right.charCodeAt(prefix)) prefix += 1;

  let suffix = 0;
  const maxSuffix = Math.min(left.length - prefix, right.length - prefix);
  while (
    suffix < maxSuffix &&
    left.charCodeAt(left.length - 1 - suffix) === right.charCodeAt(right.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  const leftEnd = left.length - suffix;
  const rightEnd = right.length - suffix;
  if (prefix >= leftEnd && prefix >= rightEnd) return undefined;
  return { leftStart: prefix, leftEnd, rightStart: prefix, rightEnd };
}

function computeLcsOps(
  leftLines: readonly string[],
  rightLines: readonly string[],
  leftStart: number,
  leftEnd: number,
  rightStart: number,
  rightEnd: number,
): RawEditOp[] {
  const m = leftEnd - leftStart;
  const n = rightEnd - rightStart;
  if (m === 0 && n === 0) return [];
  if (m === 0) {
    const out: RawEditOp[] = [];
    for (let j = rightStart; j < rightEnd; j++) out.push({ type: "insert", rightIdx: j });
    return out;
  }
  if (n === 0) {
    const out: RawEditOp[] = [];
    for (let i = leftStart; i < leftEnd; i++) out.push({ type: "delete", leftIdx: i });
    return out;
  }

  if (m * n > MAX_LCS_CELLS) {
    const out: RawEditOp[] = [];
    const rightLookup = new Map<string, number[]>();
    for (let j = rightStart; j < rightEnd; j++) {
      const text = rightLines[j]!;
      const bucket = rightLookup.get(text);
      if (bucket) {
        if (bucket.length < 8) bucket.push(j);
      } else {
        rightLookup.set(text, [j]);
      }
    }
    let i = leftStart;
    let j = rightStart;
    while (i < leftEnd && j < rightEnd) {
      if (leftLines[i] === rightLines[j]) {
        out.push({ type: "equal", leftIdx: i++, rightIdx: j++ });
        continue;
      }
      const nextRightMatch = rightLookup.get(leftLines[i]!)?.find((idx) => idx >= j && idx - j <= 32);
      if (nextRightMatch !== undefined) {
        while (j < nextRightMatch) out.push({ type: "insert", rightIdx: j++ });
        out.push({ type: "equal", leftIdx: i++, rightIdx: j++ });
      } else {
        out.push({ type: "delete", leftIdx: i++ });
      }
    }
    while (i < leftEnd) out.push({ type: "delete", leftIdx: i++ });
    while (j < rightEnd) out.push({ type: "insert", rightIdx: j++ });
    return out;
  }

  const cols = n + 1;
  const dp = new Int32Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i--) {
    const lText = leftLines[leftStart + i]!;
    const rowOff = i * cols;
    const nextRowOff = (i + 1) * cols;
    for (let j = n - 1; j >= 0; j--) {
      if (lText === rightLines[rightStart + j]!) {
        dp[rowOff + j] = dp[nextRowOff + j + 1]! + 1;
      } else {
        const down = dp[nextRowOff + j]!;
        const right = dp[rowOff + j + 1]!;
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const ops: RawEditOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (leftLines[leftStart + i] === rightLines[rightStart + j]) {
      ops.push({ type: "equal", leftIdx: leftStart + i++, rightIdx: rightStart + j++ });
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
      ops.push({ type: "delete", leftIdx: leftStart + i++ });
    } else {
      ops.push({ type: "insert", rightIdx: rightStart + j++ });
    }
  }
  while (i < m) ops.push({ type: "delete", leftIdx: leftStart + i++ });
  while (j < n) ops.push({ type: "insert", rightIdx: rightStart + j++ });
  return ops;
}

export function computeSideBySideDiff(original: string, modified: string): SideBySideDiffRow[] {
  const leftLines = splitNormalizedLines(original);
  const rightLines = splitNormalizedLines(modified);
  if (leftLines.length === 0 && rightLines.length === 0) return [];

  let prefix = 0;
  const minLen = Math.min(leftLines.length, rightLines.length);
  while (prefix < minLen && leftLines[prefix] === rightLines[prefix]) prefix += 1;

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    leftLines[leftLines.length - 1 - suffix] === rightLines[rightLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const allOps: RawEditOp[] = [];
  for (let k = 0; k < prefix; k++) allOps.push({ type: "equal", leftIdx: k, rightIdx: k });
  for (const op of computeLcsOps(leftLines, rightLines, prefix, leftLines.length - suffix, prefix, rightLines.length - suffix)) {
    allOps.push(op);
  }
  for (let k = 0; k < suffix; k++) {
    allOps.push({ type: "equal", leftIdx: leftLines.length - suffix + k, rightIdx: rightLines.length - suffix + k });
  }

  const rows: SideBySideDiffRow[] = [];
  let rowSeq = 0;
  let cursor = 0;

  while (cursor < allOps.length) {
    const op = allOps[cursor]!;
    if (op.type === "equal") {
      const li = op.leftIdx!;
      const ri = op.rightIdx!;
      rows.push({
        id: `d_${rowSeq++}`,
        leftLineNo: li + 1,
        leftText: leftLines[li]!,
        rightLineNo: ri + 1,
        rightText: rightLines[ri]!,
        kind: "context",
      });
      cursor += 1;
      continue;
    }

    const deletes: number[] = [];
    const inserts: number[] = [];
    while (cursor < allOps.length && allOps[cursor]!.type !== "equal") {
      const cur = allOps[cursor++]!;
      if (cur.type === "delete") deletes.push(cur.leftIdx!);
      else if (cur.type === "insert") inserts.push(cur.rightIdx!);
    }

    const paired = Math.min(deletes.length, inserts.length);
    for (let k = 0; k < paired; k++) {
      const li = deletes[k]!;
      const ri = inserts[k]!;
      const lText = leftLines[li]!;
      const rText = rightLines[ri]!;
      const inlineSpans = computeInlineChangeSpans(lText, rText);
      rows.push({
        id: `d_${rowSeq++}`,
        leftLineNo: li + 1,
        leftText: lText,
        rightLineNo: ri + 1,
        rightText: rText,
        kind: "modified",
        ...(inlineSpans ? { inlineSpans } : {}),
      });
    }
    for (let k = paired; k < deletes.length; k++) {
      const li = deletes[k]!;
      rows.push({ id: `d_${rowSeq++}`, leftLineNo: li + 1, leftText: leftLines[li]!, kind: "removed" });
    }
    for (let k = paired; k < inserts.length; k++) {
      const ri = inserts[k]!;
      rows.push({ id: `d_${rowSeq++}`, rightLineNo: ri + 1, rightText: rightLines[ri]!, kind: "added" });
    }
  }
  return rows;
}

export function computeDiffSummary(rows: readonly SideBySideDiffRow[]): DiffSummary {
  let additions = 0;
  let deletions = 0;
  let modifications = 0;
  let unchanged = 0;
  for (const row of rows) {
    if (row.kind === "added") additions += 1;
    else if (row.kind === "removed") deletions += 1;
    else if (row.kind === "modified") {
      modifications += 1;
      additions += 1;
      deletions += 1;
    } else {
      unchanged += 1;
    }
  }
  return { additions, deletions, modifications, unchanged, totalRows: rows.length };
}

export function toUnifiedDiffRows(rows: readonly SideBySideDiffRow[]): UnifiedDiffRow[] {
  const out: UnifiedDiffRow[] = [];
  for (const row of rows) {
    if (row.kind === "context") {
      out.push({ id: `${row.id}_c`, leftLineNo: row.leftLineNo, rightLineNo: row.rightLineNo, text: row.rightText ?? row.leftText ?? "", kind: "context" });
    } else if (row.kind === "removed") {
      out.push({ id: `${row.id}_r`, leftLineNo: row.leftLineNo, text: row.leftText ?? "", kind: "removed" });
    } else if (row.kind === "added") {
      out.push({ id: `${row.id}_a`, rightLineNo: row.rightLineNo, text: row.rightText ?? "", kind: "added" });
    } else {
      out.push({ id: `${row.id}_mr`, leftLineNo: row.leftLineNo, text: row.leftText ?? "", kind: "removed" });
      out.push({ id: `${row.id}_ma`, rightLineNo: row.rightLineNo, text: row.rightText ?? "", kind: "added" });
    }
  }
  return out;
}

function isBoundaryChar(ch: string): boolean {
  return ch === "/" || ch === "\\" || ch === "." || ch === "-" || ch === "_" || ch === " " || ch === ":";
}

export function fuzzyScore(rawQuery: string, candidate: string): FuzzyMatchResult | null {
  const query = rawQuery.trim();
  if (!query) return { score: 0, indices: [] };

  const qLower = query.toLowerCase();
  const cLower = candidate.toLowerCase();
  const baseStart = Math.max(candidate.lastIndexOf("/"), candidate.lastIndexOf("\\")) + 1;

  const matchFromOffset = (startOffset: number): FuzzyMatchResult | null => {
    const indices: number[] = [];
    let qi = 0;
    let score = 0;
    let prevMatch = -2;
    let streak = 0;

    for (let ci = startOffset; ci < candidate.length && qi < qLower.length; ci++) {
      if (cLower.charCodeAt(ci) !== qLower.charCodeAt(qi)) continue;
      indices.push(ci);
      let bonus = 10;
      if (ci === 0 || ci === baseStart) {
        bonus += 24;
      } else if (isBoundaryChar(candidate[ci - 1]!)) {
        bonus += 16;
      } else {
        const prevCode = candidate.charCodeAt(ci - 1);
        const curCode = candidate.charCodeAt(ci);
        if (prevCode >= 97 && prevCode <= 122 && curCode >= 65 && curCode <= 90) bonus += 14;
      }
      if (ci === prevMatch + 1) {
        streak += 1;
        bonus += Math.min(28, 10 + streak * 4);
      } else {
        streak = 0;
        if (prevMatch >= 0) bonus -= Math.min(10, ci - prevMatch - 1);
      }
      if (ci >= baseStart) bonus += 6;
      if (candidate.charCodeAt(ci) === query.charCodeAt(qi)) bonus += 2;
      score += bonus;
      prevMatch = ci;
      qi += 1;
    }

    if (qi !== qLower.length) return null;
    const baseLower = cLower.slice(baseStart);
    if (baseLower === qLower) score += 120;
    else if (baseLower.startsWith(qLower)) score += 60;
    else if (cLower.startsWith(qLower)) score += 35;

    score -= Math.min(40, Math.floor(candidate.length / 4));
    return { score, indices };
  };

  const baseMatch = baseStart > 0 ? matchFromOffset(baseStart) : null;
  const fullMatch = matchFromOffset(0);
  if (baseMatch && fullMatch) return baseMatch.score >= fullMatch.score ? baseMatch : fullMatch;
  return baseMatch ?? fullMatch;
}

export function rankFuzzyItems<T>(
  items: readonly T[],
  query: string,
  getText: (item: T) => string,
  limit = 100,
): RankedFuzzyItem<T>[] {
  const trimmed = query.trim();
  if (!trimmed) return items.slice(0, limit).map((item) => ({ item, score: 0, indices: [] }));

  const scored: Array<RankedFuzzyItem<T> & { text: string }> = [];
  for (const item of items) {
    const text = getText(item);
    const match = fuzzyScore(trimmed, text);
    if (match) scored.push({ item, score: match.score, indices: match.indices, text });
  }
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.text.length !== b.text.length ? a.text.length - b.text.length : a.text.localeCompare(b.text)));
  return scored.slice(0, limit).map(({ item, score, indices }) => ({ item, score, indices }));
}
