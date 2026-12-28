/**
 * 文本行号切片（助手 read_workspace_file 与编辑器共用）。
 *
 * 语义约定（2026-12-07 实机反馈固化）：
 * - startLine > 总行数：返回空内容 + outOfRange=true + hint；
 * - endLine < startLine：返回空内容 + outOfRange=true + hint；
 * - endLine > 总行数：返回钳制后的内容 + outOfRange=true + hint；
 * - 负数 startLine 钳到 1（不设标志，视为合法边界输入）。
 *
 * 行数语义（与 `wc -l` 对齐）：
 * - 行数按「行终止符」计数，末尾的 LF/CRLF 只结束最后一行，不额外产生空行；
 *   `"a\nb\n"` 与 `"a\nb"` 都是 2 行；
 * - LF 与 CRLF 的行数、行号完全一致；
 * - 空文本 0 行；仅一个换行（`"\n"` 或 `"\r\n"`）是 1 行（空行）；
 * - 无末尾换行时最后一行照常计入，不会丢失。
 *
 * —— 小P
 */
export interface TextLineSlice {
  totalLines: number;
  startLine: number;
  endLine: number;
  outOfRange?: true;
  hint?: string;
  content: string;
}

/**
 * 把文本切成逻辑行（LF/CRLF 均可）。
 *
 * 末尾行终止符只结束最后一行，不再生成一个多余的空行；因此
 * `split(/\r?\n/)` 末尾的 `""` 需要剔除一次（且仅一次）：
 * - `"a\n"` → ["a"]；`"a\n\n"` → ["a", ""]；`"\n"` → [""]。
 * 空文本返回 []（0 行）。
 */
export function splitTextLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  // 仅当文本以行终止符结尾时，split 才会产生末尾空段；剔除它。
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** 逻辑行数（与 `wc -l` 对齐；空文本为 0）。 */
export function countTextLines(text: string): number {
  return splitTextLines(text).length;
}

export function sliceTextLines(text: string, startLine?: number, endLine?: number): TextLineSlice {
  const safeStart =
    typeof startLine === "number" && Number.isFinite(startLine) ? Math.max(1, Math.round(startLine)) : undefined;
  const safeEnd =
    typeof endLine === "number" && Number.isFinite(endLine) ? Math.round(endLine) : undefined;

  if (text.length === 0) {
    const explicitStart =
      typeof startLine === "number" && Number.isFinite(startLine) ? Math.round(startLine) : undefined;
    if (explicitStart !== undefined && explicitStart > 0) {
      return {
        totalLines: 0,
        startLine: explicitStart,
        endLine: 0,
        outOfRange: true,
        hint: `startLine ${explicitStart} 越界，文件共 0 行`,
        content: "",
      };
    }
    if (safeEnd !== undefined && safeEnd < 1) {
      return {
        totalLines: 0,
        startLine: safeStart ?? 0,
        endLine: safeEnd,
        outOfRange: true,
        hint: `endLine ${safeEnd} 越界，文件共 0 行`,
        content: "",
      };
    }
    return {
      totalLines: 0,
      startLine: 0,
      endLine: 0,
      content: "",
    };
  }

  const lines = splitTextLines(text);
  const totalLines = lines.length;
  const requestedStart = safeStart ?? 1;
  const requestedEnd = safeEnd ?? totalLines;

  if (requestedStart > totalLines) {
    return {
      totalLines,
      startLine: requestedStart,
      endLine: Math.min(requestedEnd, totalLines),
      outOfRange: true,
      hint: `startLine ${requestedStart} 越界，文件共 ${totalLines} 行`,
      content: "",
    };
  }
  if (requestedEnd < requestedStart) {
    return {
      totalLines,
      startLine: requestedStart,
      endLine: Math.min(requestedEnd, totalLines),
      outOfRange: true,
      hint: `endLine ${requestedEnd} 不能小于 startLine ${requestedStart}`,
      content: "",
    };
  }

  const end = Math.min(totalLines, requestedEnd);
  const endClamped = requestedEnd > totalLines;
  return {
    totalLines,
    startLine: requestedStart,
    endLine: end,
    ...(endClamped
      ? {
          outOfRange: true as const,
          hint: `endLine ${requestedEnd} 越界，已钳到文件末行 ${totalLines}`,
        }
      : {}),
    content: lines.slice(requestedStart - 1, end).join("\n"),
  };
}
