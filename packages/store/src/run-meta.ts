/**
 * RunMetaStore —— 单次运行的身份与账单（v2）。
 *
 * 布局：
 *   <runDir>/run.json   RunMetaFile（运行身份，非派生真相）
 *   <runDir>/cost.json  按节点累计 CostMetrics + 总计
 *
 * 全部原子写；损坏 JSON / 结构非法 → ArchiveCorruptError，绝不静默重建。
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ArchiveCorruptError,
  type CostMetrics,
  type RunFinalReason,
  type RunMetaFile,
  type RunStatus,
} from "@calcite/contract";
import { writeFileAtomic } from "./atomic.ts";

/**
 * 运行身份记录。在 contract.RunMetaFile 之上兼容任务约定的可选字段：
 * - startedAt：别名/显式起始时间（缺省回落 createdAt）
 * - graphSnapshotRef：运行快照引用（溯源用）
 */
export type RunMetaRecord = RunMetaFile & {
  startedAt?: number;
  graphSnapshotRef?: string;
};

export interface RunCostFile {
  schemaVersion: 2;
  runId: string;
  byNode: Record<string, CostMetrics>;
  totalUsd: number;
  totalTokens: number;
  updatedAt: number;
}

const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set([
  "completed",
  "failed",
  "blocked",
  "interrupted",
  "cancelled",
]);

export interface UpdateStatusOptions {
  /** 从 interrupted/paused 恢复为 running 时清除旧终态的 endedAt。 */
  clearEndedAt?: boolean;
  /** 终态原因；仅终态写入。 */
  finalReason?: RunFinalReason;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isCostMetrics(v: unknown): v is CostMetrics {
  if (!isObject(v)) return false;
  return (
    typeof v.inputTokens === "number" &&
    typeof v.outputTokens === "number" &&
    typeof v.cacheReadTokens === "number" &&
    typeof v.estimatedUsd === "number" &&
    typeof v.durationMs === "number" &&
    typeof v.model === "string"
  );
}

/** 由 byNode 累计总计（单一出处，避免手算漂移）。 */
export function computeCostTotals(byNode: Record<string, CostMetrics>): {
  totalUsd: number;
  totalTokens: number;
} {
  let totalUsd = 0;
  let totalTokens = 0;
  for (const cost of Object.values(byNode)) {
    totalUsd += cost.estimatedUsd;
    totalTokens += cost.inputTokens + cost.outputTokens + cost.cacheReadTokens;
  }
  return { totalUsd, totalTokens };
}

export class RunMetaStore {
  private readonly dir: string;
  private readonly metaFile: string;
  private readonly costFile: string;

  constructor(runDir: string) {
    if (typeof runDir !== "string" || runDir.length === 0) {
      throw new Error("RunMetaStore 需要非空 runDir");
    }
    this.dir = runDir;
    this.metaFile = join(runDir, "run.json");
    this.costFile = join(runDir, "cost.json");
    mkdirSync(runDir, { recursive: true });
  }

  // ── run.json ──
  writeMeta(meta: RunMetaRecord): void {
    this.assertValidMeta(meta);
    writeFileAtomic(this.metaFile, JSON.stringify(meta, null, 2));
  }

  readMeta(): RunMetaRecord | undefined {
    if (!existsSync(this.metaFile)) return undefined;
    const raw = this.parse(this.metaFile);
    this.assertValidMeta(raw);
    return raw as RunMetaRecord;
  }

  /** 更新运行状态；终态自动补 endedAt（未显式提供时）。 */
  updateStatus(status: RunStatus, endedAt?: number, options: UpdateStatusOptions = {}): RunMetaRecord {
    const current = this.readMeta();
    if (current === undefined) throw new Error(`运行身份不存在，无法更新状态：${this.metaFile}`);
    const next: RunMetaRecord = { ...current, status };
    if (options.clearEndedAt) {
      delete next.endedAt;
      delete next.finalReason;
    }
    if (endedAt !== undefined) next.endedAt = endedAt;
    else if (TERMINAL_STATUSES.has(status) && next.endedAt === undefined) next.endedAt = Date.now();
    if (options.finalReason !== undefined && TERMINAL_STATUSES.has(status)) {
      next.finalReason = options.finalReason;
    }
    this.writeMeta(next);
    return next;
  }

  // ── cost.json ──
  writeCost(cost: RunCostFile): void {
    if (
      !isObject(cost) ||
      typeof cost.runId !== "string" ||
      !isObject(cost.byNode) ||
      typeof cost.totalUsd !== "number" ||
      typeof cost.totalTokens !== "number"
    ) {
      throw new ArchiveCorruptError(this.costFile, "cost.json 结构非法");
    }
    for (const [nodeUid, metrics] of Object.entries(cost.byNode)) {
      if (typeof nodeUid !== "string" || !isCostMetrics(metrics)) {
        throw new ArchiveCorruptError(this.costFile, `节点账单非法：${nodeUid}`);
      }
    }
    writeFileAtomic(this.costFile, JSON.stringify(cost, null, 2));
  }

  readCost(): RunCostFile | undefined {
    if (!existsSync(this.costFile)) return undefined;
    const raw = this.parse(this.costFile);
    if (!isObject(raw) || typeof raw.runId !== "string" || !isObject(raw.byNode)) {
      throw new ArchiveCorruptError(this.costFile, "cost.json 结构损坏");
    }
    for (const [nodeUid, metrics] of Object.entries(raw.byNode)) {
      if (!isCostMetrics(metrics)) {
        throw new ArchiveCorruptError(this.costFile, `节点账单损坏：${nodeUid}`);
      }
    }
    return raw as unknown as RunCostFile;
  }

  // ── 内部 ──
  private parse(file: string): unknown {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      throw new ArchiveCorruptError(
        file,
        `JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private assertValidMeta(raw: unknown): void {
    if (
      !isObject(raw) ||
      typeof raw.runId !== "string" ||
      typeof raw.graphId !== "string" ||
      typeof raw.graphVersion !== "number" ||
      typeof raw.branchId !== "string" ||
      !isObject(raw.goal) ||
      typeof raw.goal.text !== "string" ||
      !["user_supplied", "graph_source", "context_file", "environment", "unknown"].includes(
        String(raw.goal.source),
      ) ||
      typeof raw.status !== "string" ||
      typeof raw.createdAt !== "number"
    ) {
      throw new ArchiveCorruptError(this.metaFile, "run.json 结构损坏");
    }
  }
}
