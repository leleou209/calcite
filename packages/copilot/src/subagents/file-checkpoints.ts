/**
 * @calcite/copilot/subagents —— 子智能体改盘前自动快照与一键回滚（FileCheckpointStore）。
 *
 * 落盘：`<workspaceDir>/.calcite/assistant/checkpoints/<checkpointId>.json`
 * - 每次子智能体或蜂群执行写/改文件工具前，自动捕获目标文件的原始态（首次捕获即冻结基准，同文件改 N 次也不丢原版）；
 * - 支持一键原子恢复（已存在文件还原原文，新建文件安全删除），全路径经 `assertSafeRelativePath` + `resolveWithin` 强校验。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { assertSafeRelativePath, resolveWithin } from "@calcite/contract";

const MAX_CHECKPOINT_FILE_BYTES = 512 * 1024;
const MAX_RETAINED_CHECKPOINTS = 30;

export interface FileCheckpointEntry {
  relPath: string;
  existed: boolean;
  contentBefore?: string;
  sizeBefore: number;
  skippedReason?: string;
}

export interface FileCheckpointRecord {
  checkpointId: string;
  runId: string;
  teamId?: string;
  agentId: string;
  agentName: string;
  task: string;
  createdAt: number;
  revertedAt?: number;
  entries: FileCheckpointEntry[];
}

export interface FileCheckpointSummary {
  checkpointId: string;
  runId: string;
  teamId?: string;
  agentId: string;
  agentName: string;
  task: string;
  createdAt: number;
  revertedAt?: number;
  files: string[];
}

export interface RevertCheckpointResult {
  ok: true;
  checkpointId: string;
  restoredFiles: string[];
  deletedFiles: string[];
  skippedFiles: string[];
  revertedAt: number;
}

export interface CheckpointRecorder {
  readonly checkpointId: string;
  captureBeforeWrite(relPath: string, absPath: string): void;
  commit(changedFiles: readonly string[]): FileCheckpointSummary | null;
}

export class FileCheckpointStore {
  private readonly workspaceDir: string;
  private readonly checkpointsDir: string;
  private readonly now: () => number;

  constructor(workspaceDir: string, now: () => number = () => Date.now()) {
    this.workspaceDir = resolve(workspaceDir);
    this.checkpointsDir = join(this.workspaceDir, ".calcite", "assistant", "checkpoints");
    this.now = now;
  }

  private filePathFor(checkpointId: string): string {
    if (!/^[a-zA-Z0-9_-]{4,64}$/.test(checkpointId)) {
      throw new Error(`非法回滚点 ID：${checkpointId}`);
    }
    return join(this.checkpointsDir, `${checkpointId}.json`);
  }

  private writeRecord(record: FileCheckpointRecord): void {
    mkdirSync(this.checkpointsDir, { recursive: true });
    const target = this.filePathFor(record.checkpointId);
    const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
    writeFileSync(tmp, JSON.stringify(record, null, 2), "utf8");
    renameSync(tmp, target);
    this.trimOld();
  }

  private trimOld(): void {
    if (!existsSync(this.checkpointsDir)) return;
    const files = readdirSync(this.checkpointsDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const abs = join(this.checkpointsDir, f);
        try {
          return { abs, mtimeMs: statSync(abs).mtimeMs };
        } catch {
          return { abs, mtimeMs: 0 };
        }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of files.slice(MAX_RETAINED_CHECKPOINTS)) {
      try {
        rmSync(stale.abs, { force: true });
      } catch {
        /* ignore cleanup race */
      }
    }
  }

  beginCheckpoint(meta: {
    runId: string;
    teamId?: string;
    agentId: string;
    agentName: string;
    task: string;
  }): CheckpointRecorder {
    const checkpointId = `ckpt_${randomUUID().slice(0, 10)}`;
    const captured = new Map<string, FileCheckpointEntry>();

    return {
      checkpointId,
      captureBeforeWrite: (relPath: string, absPath: string) => {
        const norm = relPath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
        if (!norm || captured.has(norm)) return;
        if (!existsSync(absPath)) {
          captured.set(norm, { relPath: norm, existed: false, sizeBefore: 0 });
          return;
        }
        try {
          const st = statSync(absPath);
          if (!st.isFile()) return;
          if (st.size > MAX_CHECKPOINT_FILE_BYTES) {
            captured.set(norm, {
              relPath: norm,
              existed: true,
              sizeBefore: st.size,
              skippedReason: `文件超过快照上限 (${st.size}B > ${MAX_CHECKPOINT_FILE_BYTES}B)`,
            });
            return;
          }
          const raw = readFileSync(absPath);
          if (raw.includes(0)) {
            captured.set(norm, {
              relPath: norm,
              existed: true,
              sizeBefore: st.size,
              skippedReason: "二进制文件跳过文本快照",
            });
            return;
          }
          captured.set(norm, {
            relPath: norm,
            existed: true,
            contentBefore: raw.toString("utf8"),
            sizeBefore: st.size,
          });
        } catch {
          /* best effort capture */
        }
      },
      commit: (changedFiles: readonly string[]) => {
        if (changedFiles.length === 0 && captured.size === 0) return null;
        const allowed = new Set(changedFiles.map((f) => f.trim().replace(/\\/g, "/").replace(/^\/+/, "")));
        const entries = [...captured.values()].filter((e) => allowed.size === 0 || allowed.has(e.relPath));
        if (entries.length === 0) return null;
        const record: FileCheckpointRecord = {
          checkpointId,
          runId: meta.runId,
          ...(meta.teamId ? { teamId: meta.teamId } : {}),
          agentId: meta.agentId,
          agentName: meta.agentName,
          task: meta.task.slice(0, 240),
          createdAt: this.now(),
          entries,
        };
        this.writeRecord(record);
        return {
          checkpointId: record.checkpointId,
          runId: record.runId,
          ...(record.teamId ? { teamId: record.teamId } : {}),
          agentId: record.agentId,
          agentName: record.agentName,
          task: record.task,
          createdAt: record.createdAt,
          files: record.entries.map((e) => e.relPath),
        };
      },
    };
  }

  list(limit = 20): FileCheckpointSummary[] {
    if (!existsSync(this.checkpointsDir)) return [];
    const out: FileCheckpointSummary[] = [];
    for (const file of readdirSync(this.checkpointsDir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const rec = JSON.parse(readFileSync(join(this.checkpointsDir, file), "utf8")) as FileCheckpointRecord;
        if (!rec || typeof rec.checkpointId !== "string" || !Array.isArray(rec.entries)) continue;
        out.push({
          checkpointId: rec.checkpointId,
          runId: rec.runId,
          ...(rec.teamId ? { teamId: rec.teamId } : {}),
          agentId: rec.agentId,
          agentName: rec.agentName,
          task: rec.task,
          createdAt: rec.createdAt,
          ...(rec.revertedAt ? { revertedAt: rec.revertedAt } : {}),
          files: rec.entries.map((e) => e.relPath),
        });
      } catch {
        /* ignore corrupt checkpoint */
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, Math.max(1, limit));
  }

  revert(checkpointId: string): RevertCheckpointResult {
    const targetFile = this.filePathFor(checkpointId);
    if (!existsSync(targetFile)) {
      throw new Error(`未找到回滚点：${checkpointId}`);
    }
    const rec = JSON.parse(readFileSync(targetFile, "utf8")) as FileCheckpointRecord;
    const rootReal = existsSync(this.workspaceDir) ? realpathSync(this.workspaceDir) : this.workspaceDir;
    const restoredFiles: string[] = [];
    const deletedFiles: string[] = [];
    const skippedFiles: string[] = [];

    for (const entry of rec.entries) {
      assertSafeRelativePath(entry.relPath, "checkpoint.relPath");
      const abs = resolveWithin(rootReal, entry.relPath);
      if (entry.skippedReason) {
        skippedFiles.push(entry.relPath);
        continue;
      }
      if (!entry.existed) {
        if (existsSync(abs)) rmSync(abs, { force: true });
        deletedFiles.push(entry.relPath);
        continue;
      }
      mkdirSync(dirname(abs), { recursive: true });
      const tmp = `${abs}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
      writeFileSync(tmp, entry.contentBefore ?? "", "utf8");
      renameSync(tmp, abs);
      restoredFiles.push(entry.relPath);
    }

    const revertedAt = this.now();
    this.writeRecord({ ...rec, revertedAt });
    return { ok: true, checkpointId, restoredFiles, deletedFiles, skippedFiles, revertedAt };
  }
}
