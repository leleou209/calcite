/**
 * @calcite/openui —— OpenUI Lang 兼容流式解析器与 Markdown 混合块抽取器。
 *
 * 特性：
 * - 行级声明式语法：`root = Stack([header, kpis])`；支持多行语句（自动追踪括号平衡）；
 * - 流式容错：末尾尚未闭合的半行语句不报错，标记 `streaming: true` 并返回已完整解析的前序语句；
 * - 零 eval / 零正则回溯炸弹，源码硬上限 64 KB；
 * - 提供 `extractOpenUiSegments(markdown)` 从助手流式输出中切分普通 Markdown 与 ```openui 块。
 */
import type {
  OpenUiMarkdownSegment,
  UiDiagnostic,
  UiExpr,
  UiParseResult,
  UiStatement,
} from "./types.ts";

export const OPENUI_MAX_SOURCE_BYTES = 64 * 1024;

type TokenKind =
  | "ident"
  | "string"
  | "number"
  | "boolean"
  | "null"
  | "dollar"
  | "lparen"
  | "rparen"
  | "lbracket"
  | "rbracket"
  | "lbrace"
  | "rbrace"
  | "comma"
  | "colon"
  | "dot"
  | "eq"
  | "eof";

interface Token {
  kind: TokenKind;
  value: string;
  line: number;
}

class ParseSyntaxError extends Error {
  readonly line: number;
  constructor(message: string, line: number) {
    super(message);
    this.line = line;
  }
}

function tokenize(source: string, startLine = 1): { tokens: Token[]; unterminated: boolean } {
  const tokens: Token[] = [];
  let i = 0;
  let line = startLine;
  const n = source.length;

  while (i < n) {
    const ch = source[i]!;

    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    // 行注释：// 或 #
    if ((ch === "/" && source[i + 1] === "/") || ch === "#") {
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }

    // 字符串（双引号或单引号）
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const strLine = line;
      i += 1;
      let out = "";
      let closed = false;
      while (i < n) {
        const c = source[i]!;
        if (c === "\\") {
          const next = source[i + 1];
          if (next === undefined) {
            return { tokens, unterminated: true };
          }
          if (next === "n") out += "\n";
          else if (next === "t") out += "\t";
          else if (next === "r") out += "\r";
          else out += next;
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i += 1;
          break;
        }
        if (c === "\n") line += 1;
        out += c;
        i += 1;
      }
      if (!closed) {
        return { tokens, unterminated: true };
      }
      tokens.push({ kind: "string", value: out, line: strLine });
      continue;
    }

    // 数字（含负号）
    if (
      (ch >= "0" && ch <= "9") ||
      (ch === "-" && i + 1 < n && source[i + 1]! >= "0" && source[i + 1]! <= "9")
    ) {
      const start = i;
      if (ch === "-") i += 1;
      while (i < n && source[i]! >= "0" && source[i]! <= "9") i += 1;
      if (i < n && source[i] === "." && i + 1 < n && source[i + 1]! >= "0" && source[i + 1]! <= "9") {
        i += 1;
        while (i < n && source[i]! >= "0" && source[i]! <= "9") i += 1;
      }
      tokens.push({ kind: "number", value: source.slice(start, i), line });
      continue;
    }

    // 标识符 / 关键字
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_") {
      const start = i;
      while (
        i < n &&
        ((source[i]! >= "a" && source[i]! <= "z") ||
          (source[i]! >= "A" && source[i]! <= "Z") ||
          (source[i]! >= "0" && source[i]! <= "9") ||
          source[i] === "_" ||
          source[i] === "-")
      ) {
        i += 1;
      }
      const word = source.slice(start, i);
      if (word === "true" || word === "false") {
        tokens.push({ kind: "boolean", value: word, line });
      } else if (word === "null") {
        tokens.push({ kind: "null", value: word, line });
      } else {
        tokens.push({ kind: "ident", value: word, line });
      }
      continue;
    }

    switch (ch) {
      case "$":
        tokens.push({ kind: "dollar", value: "$", line });
        i += 1;
        break;
      case "(":
        tokens.push({ kind: "lparen", value: "(", line });
        i += 1;
        break;
      case ")":
        tokens.push({ kind: "rparen", value: ")", line });
        i += 1;
        break;
      case "[":
        tokens.push({ kind: "lbracket", value: "[", line });
        i += 1;
        break;
      case "]":
        tokens.push({ kind: "rbracket", value: "]", line });
        i += 1;
        break;
      case "{":
        tokens.push({ kind: "lbrace", value: "{", line });
        i += 1;
        break;
      case "}":
        tokens.push({ kind: "rbrace", value: "}", line });
        i += 1;
        break;
      case ",":
        tokens.push({ kind: "comma", value: ",", line });
        i += 1;
        break;
      case ":":
        tokens.push({ kind: "colon", value: ":", line });
        i += 1;
        break;
      case ".":
        tokens.push({ kind: "dot", value: ".", line });
        i += 1;
        break;
      case "=":
        tokens.push({ kind: "eq", value: "=", line });
        i += 1;
        break;
      case ";":
        // 允许可选尾随分号
        i += 1;
        break;
      default:
        throw new ParseSyntaxError(`Unexpected character '${ch}'`, line);
    }
  }

  tokens.push({ kind: "eof", value: "", line });
  return { tokens, unterminated: false };
}

class ExprParser {
  private readonly tokens: Token[];
  private pos = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(offset = 0): Token {
    return this.tokens[this.pos + offset] ?? this.tokens[this.tokens.length - 1]!;
  }

  private next(): Token {
    const t = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos += 1;
    return t;
  }

  private expect(kind: TokenKind, label: string): Token {
    const t = this.peek();
    if (t.kind !== kind) {
      throw new ParseSyntaxError(`Expected ${label} but found '${t.value || t.kind}'`, t.line);
    }
    return this.next();
  }

  parseStatements(): UiStatement[] {
    const statements: UiStatement[] = [];
    while (this.peek().kind !== "eof") {
      const start = this.peek();
      if (start.kind === "ident" && this.peek(1).kind === "eq") {
        const nameTok = this.next();
        this.next(); // '='
        const expr = this.parseExpr();
        statements.push({ name: nameTok.value, expr, line: nameTok.line });
      } else {
        // 允许无左侧赋值的匿名根表达式（自动绑定为 root）
        const expr = this.parseExpr();
        statements.push({ name: "root", expr, line: start.line });
      }
    }
    return statements;
  }

  parseExpr(): UiExpr {
    const t = this.peek();
    switch (t.kind) {
      case "string":
        this.next();
        return { kind: "literal", value: t.value };
      case "number":
        this.next();
        return { kind: "literal", value: Number(t.value) };
      case "boolean":
        this.next();
        return { kind: "literal", value: t.value === "true" };
      case "null":
        this.next();
        return { kind: "literal", value: null };
      case "lbracket":
        return this.parseArray();
      case "lbrace":
        return this.parseObject();
      case "dollar":
        return this.parseBinding();
      case "ident": {
        const ident = this.next();
        if (this.peek().kind === "lparen") {
          return this.parseCall(ident);
        }
        return { kind: "ref", name: ident.value };
      }
      default:
        throw new ParseSyntaxError(`Unexpected token '${t.value || t.kind}'`, t.line);
    }
  }

  private parseArray(): UiExpr {
    this.expect("lbracket", "'['");
    const items: UiExpr[] = [];
    while (this.peek().kind !== "rbracket" && this.peek().kind !== "eof") {
      items.push(this.parseExpr());
      if (this.peek().kind === "comma") {
        this.next();
      } else {
        break;
      }
    }
    this.expect("rbracket", "']'");
    return { kind: "array", items };
  }

  private parseObject(): UiExpr {
    this.expect("lbrace", "'{'");
    const entries: Array<{ key: string; value: UiExpr }> = [];
    while (this.peek().kind !== "rbrace" && this.peek().kind !== "eof") {
      const keyTok = this.peek();
      if (keyTok.kind !== "ident" && keyTok.kind !== "string") {
        throw new ParseSyntaxError(`Expected object key but found '${keyTok.value || keyTok.kind}'`, keyTok.line);
      }
      this.next();
      this.expect("colon", "':'");
      const value = this.parseExpr();
      entries.push({ key: keyTok.value, value });
      if (this.peek().kind === "comma") {
        this.next();
      } else {
        break;
      }
    }
    this.expect("rbrace", "'}'");
    return { kind: "object", entries };
  }

  private parseBinding(): UiExpr {
    const dollar = this.expect("dollar", "'$'");
    const rootTok = this.expect("ident", "data or state binding root");
    let root: "data" | "state";
    const path: Array<string | number> = [];
    if (rootTok.value === "data" || rootTok.value === "slot") {
      root = "data";
    } else if (rootTok.value === "state") {
      root = "state";
    } else {
      // 简写 $foo 视作 $state.foo
      root = "state";
      path.push(rootTok.value);
    }

    while (true) {
      if (this.peek().kind === "dot") {
        this.next();
        const seg = this.peek();
        if (seg.kind === "ident" || seg.kind === "number") {
          this.next();
          path.push(seg.kind === "number" ? Number(seg.value) : seg.value);
        } else {
          throw new ParseSyntaxError(`Expected property name after '.'`, seg.line);
        }
      } else if (this.peek().kind === "lbracket") {
        this.next();
        const idx = this.peek();
        if (idx.kind === "number") {
          this.next();
          path.push(Number(idx.value));
        } else if (idx.kind === "string") {
          this.next();
          path.push(idx.value);
        } else {
          throw new ParseSyntaxError(`Expected index inside '[...]'`, idx.line);
        }
        this.expect("rbracket", "']'");
      } else {
        break;
      }
    }

    if (path.length === 0 && rootTok.value !== "data" && rootTok.value !== "state" && rootTok.value !== "slot") {
      throw new ParseSyntaxError(`Invalid binding at line ${dollar.line}`, dollar.line);
    }
    return { kind: "binding", root, path };
  }

  private parseCall(ident: Token): UiExpr {
    this.expect("lparen", "'('");
    const args: UiExpr[] = [];
    while (this.peek().kind !== "rparen" && this.peek().kind !== "eof") {
      args.push(this.parseExpr());
      if (this.peek().kind === "comma") {
        this.next();
      } else {
        break;
      }
    }
    this.expect("rparen", "')'");
    return { kind: "call", name: ident.value, args, line: ident.line };
  }
}

/**
 * 将源文本按括号平衡切成若干独立语句块，支持流式末尾未闭合语句的温和忽略。
 */
function splitBalancedChunks(source: string): {
  chunks: Array<{ text: string; startLine: number }>;
  hasIncompleteTail: boolean;
} {
  const lines = source.split("\n");
  const chunks: Array<{ text: string; startLine: number }> = [];
  let buffer: string[] = [];
  let startLine = 1;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let inQuote: '"' | "'" | null = null;

  const flush = (): void => {
    const joined = buffer.join("\n").trim();
    if (joined.length > 0) {
      chunks.push({ text: joined, startLine });
    }
    buffer = [];
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx]!;
    const trimmed = rawLine.trim();
    if (buffer.length === 0) {
      if (trimmed.length === 0 || trimmed.startsWith("//") || trimmed.startsWith("#")) {
        continue;
      }
      startLine = idx + 1;
    }

    buffer.push(rawLine);

    for (let j = 0; j < rawLine.length; j += 1) {
      const ch = rawLine[j]!;
      if (inQuote) {
        if (ch === "\\") {
          j += 1;
          continue;
        }
        if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === "/" && rawLine[j + 1] === "/") break;
      if (ch === "#") break;
      if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === "(") paren += 1;
      else if (ch === ")") paren -= 1;
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket -= 1;
      else if (ch === "{") brace += 1;
      else if (ch === "}") brace -= 1;
    }

    if (!inQuote && paren <= 0 && bracket <= 0 && brace <= 0) {
      flush();
      paren = 0;
      bracket = 0;
      brace = 0;
    }
  }

  const hasIncompleteTail = buffer.join("\n").trim().length > 0;
  return { chunks, hasIncompleteTail };
}

/**
 * 解析 OpenUI Lang 文本。
 * @param source DSL 原文
 * @param options `streaming: true` 时宽容忽略末尾尚未闭合的半条语句
 */
export function parseOpenUi(
  source: string,
  options?: { streaming?: boolean },
): UiParseResult {
  const diagnostics: UiDiagnostic[] = [];
  if (typeof source !== "string" || source.trim().length === 0) {
    return { statements: [], rootName: null, streaming: Boolean(options?.streaming), diagnostics };
  }
  if (source.length > OPENUI_MAX_SOURCE_BYTES) {
    diagnostics.push({
      severity: "error",
      code: "SIZE_LIMIT",
      message: `OpenUI source exceeds ${OPENUI_MAX_SOURCE_BYTES} bytes limit`,
    });
    return { statements: [], rootName: null, streaming: false, diagnostics };
  }

  const isStreaming = Boolean(options?.streaming);
  const { chunks, hasIncompleteTail } = splitBalancedChunks(source);
  const statements: UiStatement[] = [];

  for (const chunk of chunks) {
    try {
      const { tokens, unterminated } = tokenize(chunk.text, chunk.startLine);
      if (unterminated) {
        if (!isStreaming) {
          diagnostics.push({
            severity: "error",
            code: "PARSE_ERROR",
            message: "Unterminated string literal",
            line: chunk.startLine,
          });
        }
        continue;
      }
      const parser = new ExprParser(tokens);
      const parsed = parser.parseStatements();
      statements.push(...parsed);
    } catch (err) {
      const line = err instanceof ParseSyntaxError ? err.line : chunk.startLine;
      const message = err instanceof Error ? err.message : String(err);
      if (!isStreaming) {
        diagnostics.push({
          severity: "error",
          code: "PARSE_ERROR",
          message,
          line,
        });
      }
    }
  }

  if (hasIncompleteTail && !isStreaming) {
    diagnostics.push({
      severity: "error",
      code: "PARSE_ERROR",
      message: "Incomplete trailing statement or unclosed bracket/quote",
    });
  }

  const hasRoot = statements.some((s) => s.name === "root");
  const rootName = hasRoot ? "root" : (statements[0]?.name ?? null);

  return {
    statements,
    rootName,
    streaming: isStreaming || hasIncompleteTail,
    diagnostics,
  };
}

/**
 * 从 Markdown（含流式输出中的文本）切分出普通 Markdown 段落与 ```openui 代码块。
 * 支持尚未闭合的末尾 ```openui 块（标记 `closed: false` 供前端流式增量渲染）。
 */
export function extractOpenUiSegments(text: string): OpenUiMarkdownSegment[] {
  if (!text) return [];
  const lines = text.split("\n");
  const segments: OpenUiMarkdownSegment[] = [];
  let mdBuf: string[] = [];
  let uiBuf: string[] = [];
  let inOpenUi = false;

  const flushMd = (): void => {
    const joined = mdBuf.join("\n");
    if (joined.trim().length > 0) {
      segments.push({ kind: "markdown", text: joined });
    }
    mdBuf = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inOpenUi) {
      if (/^```openui(?:\s.*)?$/i.test(trimmed)) {
        flushMd();
        inOpenUi = true;
        uiBuf = [];
      } else {
        mdBuf.push(line);
      }
    } else if (/^```\s*$/.test(trimmed)) {
      segments.push({ kind: "openui", dsl: uiBuf.join("\n").trim(), closed: true });
      uiBuf = [];
      inOpenUi = false;
    } else {
      uiBuf.push(line);
    }
  }

  if (inOpenUi) {
    segments.push({ kind: "openui", dsl: uiBuf.join("\n").trim(), closed: false });
  } else {
    flushMd();
  }

  return segments;
}
