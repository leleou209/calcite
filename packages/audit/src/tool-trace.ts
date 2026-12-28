/**
 * @calcite/audit —— ToolTraceLogger（tools.jsonl 只追加留痕，specs/03 §4.2 / 阶段 3）
 *
 * 语义：
 *  - 只追加写入 `<runDir>/tools.jsonl`，绝不覆盖、绝不重排；
 *  - 所有可变内容先经 RedactionEngine 严格脱敏；
 *  - 展示摘要 ≤ 2000 字符，超出标 `truncated: true`；全文默认关闭（storeFullText=false）；
 *  - 关联字段（id / runId / nodeUid / entry / tool / phase / status / exitCode / seq）
 *    永不截断、永不省略；
 *  - 损坏行 fail-loud 抛 ArchiveCorruptError，不静默跳过、不静默重编号。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { ArchiveCorruptError } from "@calcite/contract";
import { RedactionEngine } from "./redaction.ts";

export const TOOLS_FILE_NAME = "tools.jsonl";
export const SUMMARY_LIMIT = 2000;

export type ToolTracePhase = "start" | "end";
export type ToolTraceStatus = "running" | "ok" | "error";

/** 具名测试框架解析出的计数（仅框架命令才要求）。 */
export interface ToolTestResult {
  passed?: number;
  failed?: number;
  skipped?: number;
}

/** tools.jsonl 的单行记录。 */
export interface ToolTraceLine {
  /** 留痕 ID（关联字段，不可截断）。 */
  id: string;
  runId: string;
  nodeUid: string;
  entry: number;
  tool: string;
  phase: ToolTracePhase;
  status: ToolTraceStatus;
  exitCode?: number;
  /** 单调递增序号（关联字段，不可截断）。 */
  seq: number;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  /** 已脱敏参数。 */
  args?: unknown;
  /** 已脱敏结果。 */
  result?: unknown;
  error?: string;
  testResult?: ToolTestResult;
  /** 展示摘要（≤ SUMMARY_LIMIT）。 */
  summary: string;
  truncated: boolean;
  redacted: boolean;
  /** 仅 storeFullText=true 时落盘。 */
  fullText?: string;
  /** 证据保留/过期标记（供 assurance / acceptance 核验）。 */
  expired?: boolean;
  retainUntil?: number;
  /** 聚合自子运行（室节点 / 子图）时的子运行 ID 与父节点锚点。 */
  subRunId?: string;
  parentNodeUid?: string;
}

export interface AppendToolTraceInput {
  id?: string;
  runId?: string;
  nodeUid: string;
  entry: number;
  tool: string;
  phase: ToolTracePhase;
  status: ToolTraceStatus;
  exitCode?: number;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  args?: unknown;
  result?: unknown;
  error?: string;
  testResult?: ToolTestResult;
  expired?: boolean;
  retainUntil?: number;
  subRunId?: string;
  parentNodeUid?: string;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseLine(line: string, filePath: string): ToolTraceLine {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (err) {
    throw new ArchiveCorruptError(
      filePath,
      `JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isObject(raw)) throw new ArchiveCorruptError(filePath, "记录不是 JSON 对象");

  const stringFields = ["id", "runId", "nodeUid", "tool", "phase", "status", "summary"] as const;
  for (const key of stringFields) {
    if (typeof raw[key] !== "string") {
      throw new ArchiveCorruptError(filePath, `缺少或类型错误的关联字段：${key}`);
    }
  }
  if (typeof raw.entry !== "number" || !Number.isFinite(raw.entry)) {
    throw new ArchiveCorruptError(filePath, "缺少或类型错误的关联字段：entry");
  }
  if (typeof raw.seq !== "number" || !Number.isFinite(raw.seq)) {
    throw new ArchiveCorruptError(filePath, "缺少或类型错误的关联字段：seq");
  }
  if (raw.exitCode !== undefined && (typeof raw.exitCode !== "number" || !Number.isFinite(raw.exitCode))) {
    throw new ArchiveCorruptError(filePath, "exitCode 类型错误");
  }
  return raw as unknown as ToolTraceLine;
}

export class ToolTraceLogger {
  private readonly file: string;
  private readonly runId: string;
  private readonly storeFullText: boolean;
  private readonly redaction = new RedactionEngine();
  private seq = 0;
  private cachedLines: ToolTraceLine[] | null = null;
  private cachedMtimeMs = -1;
  private cachedSize = -1;

  /** 无状态一次性读取 `<runDir>/tools.jsonl`（避免仅只读查询时构造完整 Logger）。 */
  static readAll(runDir: string): ToolTraceLine[] {
    if (typeof runDir !== "string" || runDir.length === 0) return [];
    const file = join(runDir, TOOLS_FILE_NAME);
    if (!existsSync(file)) return [];
    const raw = readFileSync(file, "utf8");
    const out: ToolTraceLine[] = [];
    for (const line of raw.split("\n")) {
      if (line.trim() === "") continue;
      out.push(parseLine(line, file));
    }
    return out;
  }

  constructor(runDir: string, opts: { runId?: string; storeFullText?: boolean } = {}) {
    if (typeof runDir !== "string" || runDir.length === 0) {
      throw new Error("ToolTraceLogger 需要非空 runDir");
    }
    this.file = join(runDir, TOOLS_FILE_NAME);
    this.runId = opts.runId ?? "unknown";
    this.storeFullText = opts.storeFullText ?? false;
    if (existsSync(this.file)) {
      // 重开时回填最大 seq；损坏行直接 fail-loud。
      const existing = this.list();
      this.seq = existing.reduce((max, t) => Math.max(max, t.seq), 0);
    } else {
      mkdirSync(dirname(this.file), { recursive: true });
      this.cachedLines = [];
      this.cachedMtimeMs = 0;
      this.cachedSize = 0;
    }
  }

  get filePath(): string {
    return this.file;
  }

  /** 追加一条留痕；返回落盘记录（已脱敏、已截断标注）。 */
  append(input: AppendToolTraceInput): ToolTraceLine {
    const runId = input.runId ?? this.runId;
    const seq = this.seq + 1;
    const id = input.id ?? `${runId}-${seq}`;

    const args = this.redaction.redactValue(input.args ?? null);
    const result = this.redaction.redactValue(input.result ?? null);
    const errorRed =
      input.error === undefined ? undefined : this.redaction.redactString(input.error);
    const errorText =
      errorRed !== undefined && typeof errorRed.value === "string" ? errorRed.value : undefined;

    const fullText = this.serializeFull(args.value, result.value, errorText);
    const truncated = fullText.length > SUMMARY_LIMIT;
    const summary = truncated ? fullText.slice(0, SUMMARY_LIMIT) : fullText;

    const record: ToolTraceLine = {
      id,
      runId,
      nodeUid: input.nodeUid,
      entry: input.entry,
      tool: input.tool,
      phase: input.phase,
      status: input.status,
      exitCode: input.exitCode,
      seq,
      startedAt: input.startedAt,
      endedAt: input.endedAt,
      durationMs: input.durationMs,
      args: args.value,
      result: result.value,
      error: errorText,
      testResult: input.testResult,
      summary,
      truncated,
      redacted: args.redacted || result.redacted || (errorRed?.redacted ?? false),
      expired: input.expired,
      retainUntil: input.retainUntil,
      ...(input.subRunId !== undefined ? { subRunId: input.subRunId } : {}),
      ...(input.parentNodeUid !== undefined ? { parentNodeUid: input.parentNodeUid } : {}),
    };
    if (this.storeFullText) record.fullText = fullText;

    const serialized = JSON.stringify(record) + "\n";
    const lineBytes = Buffer.byteLength(serialized, "utf8");
    appendFileSync(this.file, serialized, "utf8");
    this.seq = seq;
    if (this.cachedLines !== null) {
      try {
        const st = statSync(this.file);
        if (st.size === this.cachedSize + lineBytes) {
          this.cachedLines.push(record);
          this.cachedSize = st.size;
          this.cachedMtimeMs = st.mtimeMs;
        } else {
          this.cachedLines = null;
        }
      } catch {
        this.cachedLines = null;
      }
    }
    return record;
  }

  /** 读取全部留痕（按 mtime/size 校验内存缓存，外部变动自动重读，损坏即抛）。 */
  list(): ToolTraceLine[] {
    if (!existsSync(this.file)) {
      this.cachedLines = [];
      this.cachedMtimeMs = 0;
      this.cachedSize = 0;
      return [];
    }
    const st = statSync(this.file);
    if (
      this.cachedLines !== null &&
      st.size === this.cachedSize &&
      st.mtimeMs === this.cachedMtimeMs
    ) {
      return [...this.cachedLines];
    }
    const raw = readFileSync(this.file, "utf8");
    const out: ToolTraceLine[] = [];
    for (const line of raw.split("\n")) {
      if (line.trim() === "") continue;
      out.push(parseLine(line, this.file));
    }
    this.cachedLines = out;
    this.cachedMtimeMs = st.mtimeMs;
    this.cachedSize = st.size;
    return [...out];
  }

  /** 按节点 + entry 精确查询。 */
  findByNodeEntry(nodeUid: string, entry: number): ToolTraceLine[] {
    return this.list().filter((t) => t.nodeUid === nodeUid && t.entry === entry);
  }

  private serializeFull(args: unknown, result: unknown, error: unknown): string {
    const payload: Record<string, unknown> = {};
    if (args !== undefined) payload.args = args;
    if (result !== undefined) payload.result = result;
    if (error !== undefined) payload.error = error;
    return JSON.stringify(payload);
  }
}
