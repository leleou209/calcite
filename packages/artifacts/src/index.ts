/**
 * @calcite/artifacts —— 产物域参考实现（v2：血缘索引 + 版本 Diff）
 *
 * 语义：原子写（临时文件 + rename）+ 版本化 + 冲突上报。
 * v2 增量：
 *  - 写可选元数据（producerNodeUid / branchId / runId / entry）落入版本索引;（血缘，供
 *    @calcite/audit 的 AssuranceEvaluator 四目校验直接消费）；
 *  - listVersions / readVersion / listProducers / diffVersions（纯 TS 行级统一 diff，零外部依赖）。
 *
 * 版本索引持久化在 `<root>/.calcite-artifacts.json`；每个历史版本内容快照落在
 * `<root>/.calcite-artifacts-versions/<sha256(path)>/<version>.txt`，因此旧版本永不丢失。
 * 旧版索引（只有 versions）可继续读取，metadata 缺省为空。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { assertSafeRelativePath, type ArtifactResult, type ArtifactStore, type ArtifactWrite } from "@calcite/contract";

/** v2 写入：在 v1 ArtifactWrite 之上追加可选血缘元数据。 */
export interface ArtifactWriteV2 extends ArtifactWrite {
  producerNodeUid?: string;
  branchId?: string;
  runId?: string;
  entry?: number;
}

export interface ArtifactVersionRecord {
  version: number;
  producerNodeUid?: string;
  branchId?: string;
  runId?: string;
  entry?: number;
  updatedAt: number;
}

interface Index {
  versions: Record<string, number>;
  metadata?: Record<string, ArtifactVersionRecord[]>;
}

export interface ProducerInfo {
  producerNodeUid?: string;
  version: number;
  updatedAt: number;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function snapshotDir(root: string, path: string): string {
  const hash = createHash("sha256").update(path, "utf8").digest("hex");
  return join(root, ".calcite-artifacts-versions", hash);
}

export class FileArtifactStore implements ArtifactStore {
  private index: Index = { versions: {}, metadata: {} };
  private readonly root: string;
  private readonly indexPath: string;

  constructor(root: string) {
    this.root = resolve(root);
    this.indexPath = join(this.root, ".calcite-artifacts.json");
    if (existsSync(this.indexPath)) {
      const raw = JSON.parse(readFileSync(this.indexPath, "utf8")) as Index;
      if (!raw || typeof raw !== "object" || typeof raw.versions !== "object" || raw.versions === null) {
        throw new Error(`产物索引损坏：${this.indexPath}`);
      }
      this.index = { versions: raw.versions, metadata: isObject(raw.metadata) ? raw.metadata : {} };
    }
  }

  private loadIndex(): void {
    if (existsSync(this.indexPath)) {
      const raw = JSON.parse(readFileSync(this.indexPath, "utf8")) as Index;
      if (!raw || typeof raw !== "object" || typeof raw.versions !== "object" || raw.versions === null) {
        throw new Error(`产物索引损坏：${this.indexPath}`);
      }
      this.index = { versions: raw.versions, metadata: isObject(raw.metadata) ? raw.metadata : {} };
    }
  }

  private saveIndex(): void {
    mkdirSync(this.root, { recursive: true });
    const tmp = join(this.root, `.calcite-artifacts.${process.pid}.${counter++}.tmp`);
    writeFileSync(tmp, JSON.stringify(this.index, null, 2), "utf8");
    renameSync(tmp, this.indexPath);
  }

  async write(w: ArtifactWriteV2): Promise<ArtifactResult> {
    assertSafeRelativePath(w.path, "产物路径");
    if (w.producerNodeUid !== undefined && typeof w.producerNodeUid !== "string") {
      throw new Error(`产物元数据非法：producerNodeUid`);
    }
    if (w.entry !== undefined && typeof w.entry !== "number") {
      throw new Error(`产物元数据非法：entry`);
    }
    this.loadIndex();
    const abs = resolve(this.root, w.path);
    const current = this.index.versions[w.path] ?? 0;
    if (w.expectedVersion !== undefined && w.expectedVersion !== current) {
      return { ok: false, path: w.path, version: current, conflict: `版本冲突：期望 ${w.expectedVersion}，实际 ${current}` };
    }
    const next = current + 1;
    try {
      mkdirSync(dirname(abs), { recursive: true });
      const tmp = join(dirname(abs), `.${process.pid}.${counter++}.tmp`);
      writeFileSync(tmp, w.content, "utf8");
      renameSync(tmp, abs);
      // 历史版本快照（旧版本永不丢失，供 readVersion / diffVersions）。
      const snapDir = snapshotDir(this.root, w.path);
      mkdirSync(snapDir, { recursive: true });
      const snapTmp = join(snapDir, `.${next}.${process.pid}.${counter++}.tmp`);
      writeFileSync(snapTmp, w.content, "utf8");
      renameSync(snapTmp, join(snapDir, `${next}.txt`));
    } catch (err) {
      return { ok: false, path: w.path, version: current, error: err instanceof Error ? err.message : String(err) };
    }
    this.index.versions[w.path] = next;
    const record: ArtifactVersionRecord = {
      version: next,
      producerNodeUid: w.producerNodeUid,
      branchId: w.branchId,
      runId: w.runId,
      entry: w.entry,
      updatedAt: Date.now(),
    };
    const list = this.index.metadata?.[w.path] ?? [];
    list.push(record);
    this.index.metadata![w.path] = list;
    this.saveIndex();
    return { ok: true, path: w.path, version: next };
  }

  async read(path: string): Promise<string | undefined> {
    assertSafeRelativePath(path, "产物路径");
    const abs = resolve(this.root, path);
    if (!existsSync(abs)) return undefined;
    return readFileSync(abs, "utf8");
  }

  /** 该产物已存在的版本号（升序）。 */
  listVersions(path: string): number[] {
    assertSafeRelativePath(path, "产物路径");
    this.loadIndex();
    const metadata = this.index.metadata?.[path];
    if (metadata !== undefined && metadata.length > 0) {
      return metadata.map((r) => r.version).sort((a, b) => a - b);
    }
    const current = this.index.versions[path];
    return current === undefined ? [] : [current];
  }

  /** 读取指定版本内容；旧版本从快照读取，缺失返回 undefined。 */
  async readVersion(path: string, version: number): Promise<string | undefined> {
    assertSafeRelativePath(path, "产物路径");
    this.loadIndex();
    const snap = join(snapshotDir(this.root, path), `${version}.txt`);
    if (existsSync(snap)) return readFileSync(snap, "utf8");
    // 向后兼容：旧索引无快照时，仅最新版本可回读当前文件。
    if (version === (this.index.versions[path] ?? 0)) {
      const abs = resolve(this.root, path);
      if (existsSync(abs)) return readFileSync(abs, "utf8");
    }
    return undefined;
  }

  /** 每个产物最近一次写入的血缘（供 audit 四目校验直接消费）。 */
  listProducers(): Record<string, ProducerInfo> {
    this.loadIndex();
    const out: Record<string, ProducerInfo> = {};
    for (const [path, current] of Object.entries(this.index.versions)) {
      const metadata = this.index.metadata?.[path];
      const latest = metadata && metadata.length > 0 ? metadata[metadata.length - 1] : undefined;
      out[path] = {
        producerNodeUid: latest?.producerNodeUid,
        version: latest?.version ?? current,
        updatedAt: latest?.updatedAt ?? 0,
      };
    }
    return out;
  }

  /** 纯 TS 行级统一 diff（零外部依赖）。 */
  async diffVersions(path: string, v1: number, v2: number): Promise<string> {
    const before = await this.readVersion(path, v1);
    const after = await this.readVersion(path, v2);
    if (before === undefined) throw new Error(`产物版本不存在：${path}@${v1}`);
    if (after === undefined) throw new Error(`产物版本不存在：${path}@${v2}`);
    return unifiedDiff(path, before, after);
  }

  /** 同步内部方法：列出某版本的血缘记录（测试/高级用法）。 */
  listVersionRecords(path: string): ArtifactVersionRecord[] {
    assertSafeRelativePath(path, "产物路径");
    this.loadIndex();
    return [...(this.index.metadata?.[path] ?? [])];
  }
}

let counter = 0;

type DiffOp = { type: " " | "-" | "+"; line: string };

/** 行级 LCS diff，输出统一 diff 文本（含 ---/+++ 头与 @@ hunk）。 */
export function unifiedDiff(path: string, before: string, after: string): string {
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length * b.length > 25_000_000) {
    throw new Error(`diff 输入过大，已拒绝：${path}（${a.length} × ${b.length} 行）`);
  }

  // LCS 动态规划（从后往前）。
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ type: " ", line: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ type: "-", line: a[i]! });
      i++;
    } else {
      ops.push({ type: "+", line: b[j]! });
      j++;
    }
  }
  while (i < a.length) ops.push({ type: "-", line: a[i++]! });
  while (j < b.length) ops.push({ type: "+", line: b[j++]! });

  const lines: string[] = [`--- a/${path}`, `+++ b/${path}`];
  if (ops.length === 0) return lines.join("\n");

  // 变更点分组为 hunk（上下文 3 行）。
  const changed = ops.map((op, idx) => (op.type === " " ? -1 : idx)).filter((idx) => idx >= 0);
  const groups: Array<[number, number]> = [];
  let groupStart = changed[0]!;
  let lastChange = changed[0]!;
  for (let k = 1; k < changed.length; k++) {
    const idx = changed[k]!;
    if (idx - lastChange > 2 * 3) {
      groups.push([groupStart, lastChange]);
      groupStart = idx;
    }
    lastChange = idx;
  }
  groups.push([groupStart, lastChange]);

  // 预计算每个 op 在旧/新文件中的行号（1 基）。
  const aPos: number[] = [];
  const bPos: number[] = [];
  let aLn = 0;
  let bLn = 0;
  for (const op of ops) {
    if (op.type === " ") {
      aPos.push(++aLn);
      bPos.push(++bLn);
    } else if (op.type === "-") {
      aPos.push(++aLn);
      bPos.push(bLn);
    } else {
      aPos.push(aLn);
      bPos.push(++bLn);
    }
  }

  for (const [first, last] of groups) {
    const start = Math.max(0, first - 3);
    const end = Math.min(ops.length, last + 4);
    let oldCount = 0;
    let newCount = 0;
    for (let k = start; k < end; k++) {
      const t = ops[k]!.type;
      if (t === " " || t === "-") oldCount++;
      if (t === " " || t === "+") newCount++;
    }
    const oldStart = oldCount === 0 ? aPos[start]! : aPos[start]!;
    const newStart = newCount === 0 ? bPos[start]! : bPos[start]!;
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let k = start; k < end; k++) {
      const op = ops[k]!;
      lines.push(`${op.type}${op.line}`);
    }
  }
  return lines.join("\n");
}

export {
  BlobStore,
  type BlobGcOptions,
  type BlobGcReport,
  type BlobLineageRecord,
  type BlobListFilter,
  type BlobPutMeta,
  type BlobPutResult,
  type BlobRef,
} from "./blob-store.ts";
