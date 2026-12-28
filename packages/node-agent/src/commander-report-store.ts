/**
 * 指挥官汇报总线（持久化 JSONL）：
 * - 子指挥官完成/返工时把 report 按 parentCommanderId 投递；
 * - 父指挥官下一次开轮时读取发给自己的报告，注入系统提示；
 * - 不直接修改父状态文件，避免跨节点写状态串线。
 *
 * 落盘位置：`<workspace>/.calcite/supervision/commander-reports.jsonl`
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CommanderGoalState } from "@calcite/contract";

export interface CommanderReportRecord {
  parentCommanderId: string;
  fromCommanderId: string;
  graphId: string;
  currentOrder: string;
  report: string;
  status: string;
  goals: CommanderGoalState[];
  createdAt: number;
}

export function commanderReportFile(workspaceDir: string): string {
  return join(workspaceDir, ".calcite", "supervision", "commander-reports.jsonl");
}

export function appendCommanderReport(workspaceDir: string, record: CommanderReportRecord): void {
  const file = commanderReportFile(workspaceDir);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizeGoals(value: unknown): CommanderGoalState[] {
  if (!Array.isArray(value)) return [];
  const goals: CommanderGoalState[] = [];
  for (const item of value) {
    const rec = asRecord(item);
    if (!rec) continue;
    const title = String(rec.title ?? "").trim();
    if (!title) continue;
    goals.push({
      id: String(rec.id ?? `G${goals.length + 1}`),
      title,
      ...(typeof rec.status === "string" ? { status: rec.status as CommanderGoalState["status"] } : {}),
      ...(typeof rec.note === "string" && rec.note.trim() ? { note: rec.note.trim() } : {}),
    });
  }
  return goals;
}

/** 读取发给某指挥官的报告；坏行跳过，不影响整张图继续运行。 */
export function readCommanderReports(
  workspaceDir: string,
  parentCommanderId: string,
  limit = 8,
): CommanderReportRecord[] {
  const parent = String(parentCommanderId ?? "").trim();
  if (!parent) return [];
  const file = commanderReportFile(workspaceDir);
  if (!existsSync(file)) return [];
  const out: CommanderReportRecord[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const rec = asRecord(parsed);
    if (!rec || String(rec.parentCommanderId ?? "").trim() !== parent) continue;
    out.push({
      parentCommanderId: parent,
      fromCommanderId: String(rec.fromCommanderId ?? ""),
      graphId: String(rec.graphId ?? ""),
      currentOrder: String(rec.currentOrder ?? ""),
      report: String(rec.report ?? ""),
      status: String(rec.status ?? "idle"),
      goals: normalizeGoals(rec.goals),
      createdAt: typeof rec.createdAt === "number" ? rec.createdAt : 0,
    });
  }
  return out.slice(-Math.max(1, limit));
}

/** 把下级报告压成父指挥官可读的系统提示块。 */
export function formatCommanderReports(records: readonly CommanderReportRecord[]): string {
  if (records.length === 0) return "";
  return [
    "## 下级指挥官报告（来自汇报总线）",
    ...records.map(
      (record, index) =>
        `${index + 1}. [${record.fromCommanderId || "未知下级"}] order=${record.currentOrder || "（空）"} · ` +
        `status=${record.status} · report=${record.report}`,
    ),
    "上级必须验收这些报告：通过则更新 order/goal；不通过则用 <order> 退回返工。",
  ].join("\n");
}