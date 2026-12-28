/**
 * @calcite/archive —— 槽位层级留档（SlotArchiveStore）。
 *
 * 磁盘布局（相对 workspaceDir，见 specs/02 §1.1）：
 *   .calcite/graphs/<graphId>/archive/
 *   ├── branches.json
 *   └── branches/<branchId>/
 *       ├── blackboard.json
 *       └── slots/<nodeUid>/
 *           ├── meta.json
 *           ├── entries/000N.json     # 不可变留档，先写记录再切指针
 *           └── session/              # 按分支隔离的 pi 会话目录
 *
 * 铁律：
 * - 全部 ID 经 assertSafeId 校验，杜绝路径穿越；
 * - 所有写盘走临时文件 + rename 原子写；
 * - 读到损坏 JSON 立刻抛 ArchiveCorruptError，绝不当空槽位覆盖重编号；
 * - entries/000N.json 一旦落盘永不修改（手改出口走 meta.json.pin）。
 *
 * —— 小P（M2 · @calcite/archive）
 */
import {
  applyBlackboardReducer,
  ArchiveCorruptError,
  assertSafeFileComponent,
  assertSafeId,
  canonicalDeepEqual,
  type BlackboardReducerKind,
  type BranchDiffReport,
  type ClearOptions,
  type ClearReport,
  type ExecutionBranch,
  type ExecutionPlanV2,
  type FileDiffSummary,
  type SlotEntryRecord,
  type SlotPinPayload,
  type SlotPinState,
  type WorkspaceVcsPort,
} from "@calcite/contract";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const ENTRY_FILE_RE = /^\d+\.json$/;
const VALID_ENTRY_STATUS = new Set(["completed", "failed", "rejected", "bypassed", "waiting"]);
const VALID_ASSURANCE = new Set(["recorded", "correlated", "attested"]);

/** meta.json 的落盘形态（内部）。 */
export interface SlotMetaFile {
  nodeUid: string;
  nextEntry: number;
  latestEntry?: number;
  pin?: SlotPinState;
  clearedAt?: number;
  /** 返工失效标记：latestEntry 被显式撤回，但 entries/ 历史仍保留可审计。 */
  invalidatedAt?: number;
  invalidatedReason?: string;
}

/** getSlotMeta 的公开返回。 */
export interface SlotMetaInfo {
  nodeUid: string;
  latestEntry?: number;
  entryCount: number;
  pin?: SlotPinState;
}

/** branches.json 的落盘形态。 */
export interface BranchIndex {
  activeBranchId: string;
  branches: StoredExecutionBranch[];
}

/** 黑板单键值（含单调递增版本号）。 */
export interface BlackboardValueRecord {
  value: unknown;
  version: number;
  updatedBy?: string;
  updatedAt: number;
}

/** forkBranch 返回：ExecutionBranch + 分叉点工作区锚定快照（供 UI 提示回滚）。 */
export type ForkBranchResult = StoredExecutionBranch;

/** 运行时实际下发的载荷（P0-02：与下游 inputsByEdge.content 同一比较域）。 */
export interface DeliveredPayload {
  content: string;
  hash: string;
}

export type SlotEntryRecordWithDelivery = SlotEntryRecord & {
  deliveredByEdge?: Record<string, DeliveredPayload>;
};

/** ClearOptions 扩展：显式强制穿透 Pin（P1-07）。 */
export type ClearOptionsExt = ClearOptions & { forceThroughPinned?: boolean };

/** ClearReport 扩展：记录被 Pin 截断的边界节点（P1-07）。 */
export type ClearReportExt = ClearReport & { pinBlockedBoundaryUids?: string[] };

/** branches.json 中的分支记录（含 P1-33 扩展字段）。 */
export type StoredExecutionBranch = ExecutionBranch & {
  anchorSnapRef?: string;
  blackboardSnapshot?: Record<string, { value: unknown; version: number }>;
};

// ─────────────────────────────────────────────────────────────
// 原子写 / 安全读
// ─────────────────────────────────────────────────────────────

let tmpCounter = 0;

/** 临时文件 + rename 原子写；Windows 句柄占用时小步重试。 */
function writeFileAtomic(path: string, data: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${tmpCounter++}.tmp`);
  writeFileSync(tmp, data);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") {
        try {
          rmSync(tmp, { force: true });
        } catch {
          /* 忽略 */
        }
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
  try {
    rmSync(tmp, { force: true });
  } catch {
    /* 忽略 */
  }
  throw new Error(`原子写失败：${path}`);
}

/** 读 JSON；文件不存在返回 undefined；损坏一律 ArchiveCorruptError。 */
function readJsonFile(file: string): unknown {
  if (!existsSync(file)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    throw new ArchiveCorruptError(file, (err as Error).message);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new ArchiveCorruptError(file, (err as Error).message);
  }
}

/** 读原始 JSON 文本并校验可解析（用于黑板等需原样搬运的 JSON）。 */
function readJsonRaw(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    throw new ArchiveCorruptError(file, (err as Error).message);
  }
  try {
    JSON.parse(raw);
  } catch (err) {
    throw new ArchiveCorruptError(file, (err as Error).message);
  }
  return raw;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 递归拷贝目录，每个文件均走临时文件 + rename 原子写。 */
function copyDirAtomic(src: string, dest: string): void {
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirAtomic(from, to);
    } else if (entry.isFile()) {
      writeFileAtomic(to, readFileSync(from));
    }
  }
}

// ─────────────────────────────────────────────────────────────
// SlotArchiveStore
// ─────────────────────────────────────────────────────────────

export class SlotArchiveStore {
  readonly workspaceDir: string;
  private readonly vcs?: WorkspaceVcsPort;

  /** 异步锁表：key -> 队列尾 + 使用者计数（JS 单线程，仅做 await 点排队）。 */
  private readonly locks = new Map<string, { tail: Promise<void>; users: number }>();
  private readonly registeredBranches = new Set<string>();

  constructor(opts: { workspaceDir: string; vcs?: WorkspaceVcsPort }) {
    if (!opts || typeof opts.workspaceDir !== "string" || opts.workspaceDir.length === 0) {
      throw new Error("SlotArchiveStore 需要非空 workspaceDir");
    }
    this.workspaceDir = resolve(opts.workspaceDir);
    this.vcs = opts.vcs;
  }

  // ── 路径 ──────────────────────────────────────────────────

  private archiveRoot(graphId: string): string {
    assertSafeId(graphId, "graphId");
    return resolve(this.workspaceDir, ".calcite", "graphs", graphId, "archive");
  }

  private branchDir(graphId: string, branchId: string): string {
    assertSafeId(branchId, "branchId");
    return join(this.archiveRoot(graphId), "branches", branchId);
  }

  private slotsDir(graphId: string, branchId: string): string {
    return join(this.branchDir(graphId, branchId), "slots");
  }

  private slotDir(graphId: string, branchId: string, nodeUid: string): string {
    assertSafeId(nodeUid, "nodeUid");
    return join(this.slotsDir(graphId, branchId), nodeUid);
  }

  private metaFile(graphId: string, branchId: string, nodeUid: string): string {
    return join(this.slotDir(graphId, branchId, nodeUid), "meta.json");
  }

  private entriesDir(graphId: string, branchId: string, nodeUid: string): string {
    return join(this.slotDir(graphId, branchId, nodeUid), "entries");
  }

  private entryFile(graphId: string, branchId: string, nodeUid: string, entry: number): string {
    return join(this.entriesDir(graphId, branchId, nodeUid), `${String(entry).padStart(4, "0")}.json`);
  }

  private sessionDir(graphId: string, branchId: string, nodeUid: string): string {
    return join(this.slotDir(graphId, branchId, nodeUid), "session");
  }

  private branchIndexFile(graphId: string): string {
    return join(this.archiveRoot(graphId), "branches.json");
  }

  private safeThreadId(threadId: string): string {
    const trimmed = typeof threadId === "string" ? threadId.trim() : "";
    if (!trimmed || trimmed === "." || trimmed === ".." || /[\\/]/.test(trimmed) || trimmed.includes("\0")) {
      throw new Error(`非法 threadId：${JSON.stringify(threadId)}`);
    }
    const safeThread = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
    if (!safeThread || safeThread === "." || safeThread === ".." || /[. ]$/.test(safeThread)) {
      throw new Error(`非法 threadId：${JSON.stringify(threadId)}`);
    }
    assertSafeFileComponent(safeThread, "threadId");
    return safeThread;
  }

  private safeCheckpointId(checkpointId: string): string {
    const trimmed = typeof checkpointId === "string" ? checkpointId.trim() : "";
    if (!trimmed || trimmed === "." || trimmed === ".." || /[\\/]/.test(trimmed) || trimmed.includes("\0")) {
      throw new Error(`非法 checkpointId：${JSON.stringify(checkpointId)}`);
    }
    const safeCp = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
    if (!safeCp || safeCp === "." || safeCp === ".." || /[. ]$/.test(safeCp)) {
      throw new Error(`非法 checkpointId：${JSON.stringify(checkpointId)}`);
    }
    assertSafeFileComponent(safeCp, "checkpointId");
    return safeCp;
  }

  private blackboardFile(graphId: string, branchId: string, threadId?: string): string {
    if (threadId && threadId.trim()) {
      return join(this.threadDir(graphId, threadId.trim()), "blackboard.json");
    }
    return join(this.branchDir(graphId, branchId), "blackboard.json");
  }

  /** Wave C (RT-4)：线程级知识存储目录（与 KnowledgeNodeExecutor `scopeMode: "thread_state"` 路径对齐）。 */
  private threadKnowledgeDir(branchId: string): string {
    assertSafeId(branchId, "branchId");
    return join(this.workspaceDir, ".calcite", "knowledge", "threads", branchId);
  }

  private slotLockKey(graphId: string, branchId: string, nodeUid: string): string {
    return `slot:${graphId}/${branchId}/${nodeUid}`;
  }

  private branchLockKey(graphId: string): string {
    return `branch:${graphId}`;
  }

  /** 黑板写入串行键：per-(graphId, branchId) 或 per-(graphId, threadId)（P1-10 / W30 线程隔离）。 */
  private blackboardLockKey(graphId: string, branchId: string, threadId?: string): string {
    if (threadId && threadId.trim()) {
      return `thread-bb:${graphId}/${this.safeThreadId(threadId.trim())}`;
    }
    return `bb:${graphId}/${branchId}`;
  }

  // ── 异步锁 ────────────────────────────────────────────────

  /** 按 key 串行执行；支持嵌套（顺序：先 branch 后 slot）。 */
  private async withLock<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    const state = this.locks.get(key) ?? { tail: Promise.resolve(), users: 0 };
    state.users += 1;
    const prev = state.tail;
    let release!: () => void;
    state.tail = new Promise<void>((res) => {
      release = res;
    });
    this.locks.set(key, state);
    await prev;
    try {
      return await fn();
    } finally {
      state.users -= 1;
      if (state.users === 0 && this.locks.get(key) === state) this.locks.delete(key);
      release();
    }
  }

  // ── 分支索引 ──────────────────────────────────────────────

  private makeMainBranch(): ExecutionBranch {
    return { id: "main", name: "main", createdAt: Date.now() };
  }

  /** 必须在 branch 锁内调用。 */
  private ensureBranchIndexLocked(graphId: string): BranchIndex {
    const file = this.branchIndexFile(graphId);
    const raw = readJsonFile(file);
    if (raw === undefined) {
      const index: BranchIndex = { activeBranchId: "main", branches: [this.makeMainBranch()] };
      writeFileAtomic(file, JSON.stringify(index, null, 2));
      return index;
    }
    return this.parseBranchIndex(raw, file);
  }

  private parseBranchIndex(raw: unknown, file: string): BranchIndex {
    if (!isPlainObject(raw) || typeof raw.activeBranchId !== "string" || !Array.isArray(raw.branches)) {
      throw new ArchiveCorruptError(file, "branches.json 结构非法");
    }
    for (const b of raw.branches) {
      if (
        !isPlainObject(b) ||
        typeof b.id !== "string" ||
        typeof b.name !== "string" ||
        typeof b.createdAt !== "number"
      ) {
        throw new ArchiveCorruptError(file, "branches.json 分支条目结构非法");
      }
    }
    const index = raw as unknown as BranchIndex;
    if (!index.branches.some((b) => b.id === index.activeBranchId)) {
      throw new ArchiveCorruptError(file, `activeBranchId '${index.activeBranchId}' 不在分支列表中`);
    }
    return index;
  }

  /** 确保分支已注册且目录存在（自动注册 main；其余分支首次写入时按 id 命名注册）。 */
  private async ensureBranchRegistered(graphId: string, branchId: string): Promise<void> {
    const key = `${graphId}/${branchId}`;
    if (this.registeredBranches.has(key) && existsSync(this.branchDir(graphId, branchId))) {
      return;
    }
    await this.withLock(this.branchLockKey(graphId), () => {
      const index = this.ensureBranchIndexLocked(graphId);
      if (!index.branches.some((b) => b.id === branchId)) {
        index.branches.push({ id: branchId, name: branchId, createdAt: Date.now() });
        writeFileAtomic(this.branchIndexFile(graphId), JSON.stringify(index, null, 2));
      }
      mkdirSync(this.branchDir(graphId, branchId), { recursive: true });
      this.registeredBranches.add(key);
    });
  }

  // ── 槽位元信息 ────────────────────────────────────────────

  /** 读 meta.json 并严格校验；不存在返回 undefined。 */
  private readSlotMeta(graphId: string, branchId: string, nodeUid: string): SlotMetaFile | undefined {
    const file = this.metaFile(graphId, branchId, nodeUid);
    const raw = readJsonFile(file);
    if (raw === undefined) return undefined;
    if (!isPlainObject(raw)) throw new ArchiveCorruptError(file, "meta.json 不是对象");
    if (raw.nodeUid !== nodeUid) {
      throw new ArchiveCorruptError(file, `nodeUid 不匹配：${String(raw.nodeUid)} != ${nodeUid}`);
    }
    if (typeof raw.nextEntry !== "number" || !Number.isInteger(raw.nextEntry) || raw.nextEntry < 1) {
      throw new ArchiveCorruptError(file, "nextEntry 非法");
    }
    if (
      raw.latestEntry !== undefined &&
      (typeof raw.latestEntry !== "number" || !Number.isInteger(raw.latestEntry) || raw.latestEntry < 1)
    ) {
      throw new ArchiveCorruptError(file, "latestEntry 非法");
    }
    if (
      raw.pin !== undefined &&
      (!isPlainObject(raw.pin) || raw.pin.pinned !== true || !isPlainObject(raw.pin.payload))
    ) {
      throw new ArchiveCorruptError(file, "pin 状态非法");
    }
    return raw as unknown as SlotMetaFile;
  }

  private countEntryFiles(graphId: string, branchId: string, nodeUid: string): number {
    const dir = this.entriesDir(graphId, branchId, nodeUid);
    if (!existsSync(dir)) return 0;
    return readdirSync(dir, { withFileTypes: true }).filter(
      (d) => d.isFile() && ENTRY_FILE_RE.test(d.name),
    ).length;
  }

  /** 扫描 entries/ 的现有轮次（升序）。 */
  private listEntryNumbers(graphId: string, branchId: string, nodeUid: string): number[] {
    const dir = this.entriesDir(graphId, branchId, nodeUid);
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && ENTRY_FILE_RE.test(d.name))
      .map((d) => Number.parseInt(d.name, 10))
      .sort((a, b) => a - b);
  }

  /** 轻量读取节点槽位最新指针与 Pin 态（零 `readdirSync`，供 StalenessEngine 高频评估）。 */
  getSlotPointer(
    graphId: string,
    branchId: string,
    nodeUid: string,
  ): { nodeUid: string; latestEntry?: number; pin?: SlotPinState } {
    const meta = this.readSlotMeta(graphId, branchId, nodeUid);
    return {
      nodeUid,
      latestEntry: meta?.latestEntry,
      pin: meta?.pin,
    };
  }

  /** 读取节点槽位元信息与最新生效记录指针。 */
  getSlotMeta(graphId: string, branchId: string, nodeUid: string): SlotMetaInfo {
    const meta = this.readSlotMeta(graphId, branchId, nodeUid);
    return {
      nodeUid,
      latestEntry: meta?.latestEntry,
      entryCount: this.countEntryFiles(graphId, branchId, nodeUid),
      pin: meta?.pin,
    };
  }

  // ── 留档读写 ──────────────────────────────────────────────

  private validateRecord(record: Omit<SlotEntryRecord, "entry">): void {
    if (!isPlainObject(record)) throw new Error("record 必须是对象");
    if (typeof record.runId !== "string" || record.runId.length === 0) throw new Error("record.runId 缺失");
    if (typeof record.branchId !== "string") throw new Error("record.branchId 缺失");
    if (typeof record.nodeUid !== "string") throw new Error("record.nodeUid 缺失");
    if (typeof record.timestamp !== "number") throw new Error("record.timestamp 缺失");
    if (!VALID_ENTRY_STATUS.has(record.status)) throw new Error(`record.status 非法：${String(record.status)}`);
    if (!isPlainObject(record.inputsByEdge)) throw new Error("record.inputsByEdge 必须是对象");
    if (!isPlainObject(record.blackboardReadVersions)) {
      throw new Error("record.blackboardReadVersions 必须是对象");
    }
    if (typeof record.inputHash !== "string") throw new Error("record.inputHash 缺失");
    if (typeof record.configHash !== "string") throw new Error("record.configHash 缺失");
    if (!isPlainObject(record.output) || typeof record.output.content !== "string") {
      throw new Error("record.output.content 缺失");
    }
    if (!Array.isArray(record.artifactRefs)) throw new Error("record.artifactRefs 必须是数组");
    if (!Array.isArray(record.toolTraceIds)) throw new Error("record.toolTraceIds 必须是数组");
    if (!VALID_ASSURANCE.has(record.assurance)) {
      throw new Error(`record.assurance 非法：${String(record.assurance)}`);
    }
  }

  /**
   * 追加一条不可变留档：先写 entries/000N.json，再切 meta 指针。
   * Per-Slot 异步锁保证并发调用严格递增不撞号。
   */
  async recordEntry(
    graphId: string,
    branchId: string,
    record: Omit<SlotEntryRecord, "entry">,
  ): Promise<SlotEntryRecord> {
    assertSafeId(graphId, "graphId");
    assertSafeId(branchId, "branchId");
    assertSafeId(record?.nodeUid, "nodeUid");
    if (record.branchId !== branchId) {
      throw new Error(`record.branchId（${record.branchId}）与目标分支（${branchId}）不一致`);
    }
    this.validateRecord(record);
    await this.ensureBranchRegistered(graphId, branchId);

    return this.withLock(this.slotLockKey(graphId, branchId, record.nodeUid), () => {
      const nodeUid = record.nodeUid;
      const meta = this.readSlotMeta(graphId, branchId, nodeUid) ?? { nodeUid, nextEntry: 1 };
      // P1-09：正常路径 O(1) 直接检查 meta.nextEntry 是否撞文件；仅当发现崩溃窗口遗留条目时再扫 entries/ 取 max+1，
      // 既防崩溃重编号覆盖不可变条目，又避免高频循环每次全目录 readdirSync。
      const candidateFile = this.entryFile(graphId, branchId, nodeUid, meta.nextEntry);
      let entry = meta.nextEntry;
      if (existsSync(candidateFile)) {
        const maxExisting = this.listEntryNumbers(graphId, branchId, nodeUid).reduce(
          (m, n) => Math.max(m, n),
          0,
        );
        entry = Math.max(meta.nextEntry, maxExisting + 1);
      }
      const file = this.entryFile(graphId, branchId, nodeUid, entry);
      if (existsSync(file)) {
        throw new ArchiveCorruptError(file, "不可变条目已存在，拒绝覆盖（meta 与 entries 不一致）");
      }
      const full: SlotEntryRecord = { ...record, entry };
      // 1) 先写记录；2) 再切指针。
      writeFileAtomic(file, JSON.stringify(full, null, 2));
      meta.nextEntry = entry + 1;
      meta.latestEntry = entry;
      // 新留档写入后，返工失效标记自动解除。
      delete meta.invalidatedAt;
      delete meta.invalidatedReason;
      writeFileAtomic(this.metaFile(graphId, branchId, nodeUid), JSON.stringify(meta, null, 2));
      return full;
    });
  }

  /**
   * 定向失效：撤回 latestEntry 指针（空槽位），但保留 entries/ 历史供审计。
   * 返工（rework）后必须调用，避免 run_to_node 把被拒产物当成 fresh 缓存复用；
   * 下一次 recordEntry 会写入新条目并自动清除失效标记。
   */
  async invalidateSlot(
    graphId: string,
    branchId: string,
    nodeUid: string,
    opts: { reason?: string; keepPin?: boolean } = {},
  ): Promise<{ invalidatedEntry?: number }> {
    assertSafeId(graphId, "graphId");
    assertSafeId(branchId, "branchId");
    assertSafeId(nodeUid, "nodeUid");
    return this.withLock(this.slotLockKey(graphId, branchId, nodeUid), () => {
      const meta = this.readSlotMeta(graphId, branchId, nodeUid) ?? { nodeUid, nextEntry: 1 };
      const invalidatedEntry = meta.latestEntry;
      meta.latestEntry = undefined;
      meta.invalidatedAt = Date.now();
      if (typeof opts.reason === "string" && opts.reason.trim()) {
        meta.invalidatedReason = opts.reason.trim();
      }
      // 返工即否认旧产物：若槽位被 Pin，同样解除，防止 Pin 载荷继续被复用。
      if (opts.keepPin !== true) meta.pin = undefined;
      writeFileAtomic(this.metaFile(graphId, branchId, nodeUid), JSON.stringify(meta, null, 2));
      return invalidatedEntry !== undefined ? { invalidatedEntry } : {};
    });
  }

  /**
   * P1-09：修复崩溃导致的 meta.json 落后于 entries/（nextEntry / latestEntry）。
   * 只向上修复，不回收 nextEntry（清空后仍保持编号单调）。
   */
  reconcileSlotMeta(graphId: string, branchId: string, nodeUid: string): SlotMetaInfo {
    assertSafeId(graphId, "graphId");
    assertSafeId(branchId, "branchId");
    assertSafeId(nodeUid, "nodeUid");
    const meta = this.readSlotMeta(graphId, branchId, nodeUid) ?? { nodeUid, nextEntry: 1 };
    const maxExisting = this.listEntryNumbers(graphId, branchId, nodeUid).reduce(
      (m, n) => Math.max(m, n),
      0,
    );
    let changed = false;
    if (meta.nextEntry < maxExisting + 1) {
      meta.nextEntry = maxExisting + 1;
      changed = true;
    }
    if (maxExisting === 0 && meta.latestEntry !== undefined) {
      meta.latestEntry = undefined;
      changed = true;
    } else if (maxExisting > 0 && meta.latestEntry === undefined) {
      // 返工失效是显式撤回：不得用“最旧条目兜底”把被拒产物重新指向为最新。
      if (meta.invalidatedAt === undefined) {
        meta.latestEntry = maxExisting;
        changed = true;
      }
    } else if (maxExisting > 0 && meta.latestEntry !== undefined && meta.latestEntry < maxExisting) {
      meta.latestEntry = maxExisting;
      changed = true;
    }
    if (changed) {
      writeFileAtomic(this.metaFile(graphId, branchId, nodeUid), JSON.stringify(meta, null, 2));
    }
    return this.getSlotMeta(graphId, branchId, nodeUid);
  }

  /** 按轮次升序读取历史（可选从 fromEntry 起、限量）。 */
  listEntries(
    graphId: string,
    branchId: string,
    nodeUid: string,
    opts?: { fromEntry?: number; limit?: number },
  ): SlotEntryRecord[] {
    const dir = this.entriesDir(graphId, branchId, nodeUid);
    if (!existsSync(dir)) return [];
    const nums = readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && ENTRY_FILE_RE.test(d.name))
      .map((d) => Number.parseInt(d.name, 10))
      .sort((a, b) => a - b);
    const from = opts?.fromEntry ?? 1;
    const out: SlotEntryRecord[] = [];
    for (const n of nums) {
      if (n < from) continue;
      const rec = this.getEntry(graphId, branchId, nodeUid, n);
      if (rec) out.push(rec);
      if (opts?.limit !== undefined && out.length >= opts.limit) break;
    }
    return out;
  }

  /** 读取指定轮次留档；不存在返回 undefined；损坏抛 ArchiveCorruptError。 */
  getEntry(
    graphId: string,
    branchId: string,
    nodeUid: string,
    entry: number,
  ): SlotEntryRecord | undefined {
    if (!Number.isInteger(entry) || entry < 1) throw new Error(`entry 必须为正整数：${String(entry)}`);
    const file = this.entryFile(graphId, branchId, nodeUid, entry);
    if (!existsSync(file)) return undefined;
    const raw = readJsonFile(file);
    if (!isPlainObject(raw)) throw new ArchiveCorruptError(file, "留档不是对象");
    if (raw.entry !== entry || raw.nodeUid !== nodeUid || raw.branchId !== branchId) {
      throw new ArchiveCorruptError(file, "留档身份字段与路径不一致");
    }
    return raw as unknown as SlotEntryRecord;
  }

  // ── Pin ───────────────────────────────────────────────────

  /** 手改/冻结节点出口（不删除旧 entries；取消 Pin 后恢复指向 latestEntry）。 */
  pinSlot(
    graphId: string,
    branchId: string,
    nodeUid: string,
    pin: Omit<SlotPinState, "pinned" | "pinnedAt">,
  ): SlotPinState {
    assertSafeId(graphId, "graphId");
    assertSafeId(branchId, "branchId");
    assertSafeId(nodeUid, "nodeUid");
    if (!isPlainObject(pin) || !isPlainObject(pin.payload) || typeof pin.payload.content !== "string") {
      throw new Error("pin.payload.content 必须存在");
    }
    if (pin.sourceEntry !== undefined) {
      const rec = this.getEntry(graphId, branchId, nodeUid, pin.sourceEntry);
      if (!rec) throw new Error(`Pin 来源留档不存在：entry ${pin.sourceEntry}`);
    }
    const meta = this.readSlotMeta(graphId, branchId, nodeUid) ?? { nodeUid, nextEntry: 1 };
    const state: SlotPinState = {
      pinned: true,
      pinnedAt: Date.now(),
      sourceEntry: pin.sourceEntry,
      payload: pin.payload,
      note: pin.note,
    };
    meta.pin = state;
    writeFileAtomic(this.metaFile(graphId, branchId, nodeUid), JSON.stringify(meta, null, 2));
    return state;
  }

  /** 取消 Pin，槽位立刻恢复指向原本 latestEntry 并重新参与标脏。 */
  unpinSlot(graphId: string, branchId: string, nodeUid: string): void {
    assertSafeId(graphId, "graphId");
    assertSafeId(branchId, "branchId");
    assertSafeId(nodeUid, "nodeUid");
    const meta = this.readSlotMeta(graphId, branchId, nodeUid);
    if (!meta?.pin?.pinned) {
      throw new Error(`槽位未处于 Pin 状态：${graphId}/${branchId}/${nodeUid}`);
    }
    meta.pin = undefined;
    writeFileAtomic(this.metaFile(graphId, branchId, nodeUid), JSON.stringify(meta, null, 2));
  }

  // ── 黑板 ──────────────────────────────────────────────────

  /** 读黑板；不存在返回空表；损坏抛 ArchiveCorruptError。支持可选 threadId 严格按线程隔离。 */
  readBlackboard(
    graphId: string,
    branchId: string,
    opts?: { threadId?: string },
  ): Record<string, BlackboardValueRecord> {
    const threadId = opts?.threadId !== undefined ? this.safeThreadId(opts.threadId) : undefined;
    const file = this.blackboardFile(graphId, branchId, threadId);
    const raw = readJsonFile(file);
    if (raw === undefined) return {};
    if (!isPlainObject(raw)) throw new ArchiveCorruptError(file, "blackboard.json 不是对象");
    const out: Record<string, BlackboardValueRecord> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (
        !isPlainObject(value) ||
        typeof value.version !== "number" ||
        !Number.isFinite(value.version) ||
        typeof value.updatedAt !== "number"
      ) {
        throw new ArchiveCorruptError(file, `黑板条目 '${key}' 结构非法`);
      }
      out[key] = {
        value: value.value,
        version: value.version,
        updatedBy: typeof value.updatedBy === "string" ? value.updatedBy : undefined,
        updatedAt: value.updatedAt,
      };
    }
    return out;
  }

  /** 写黑板：per-(graphId,branchId) 或 per-(graphId,threadId) 串行；同值不 bump 版本（P1-10）；可选锁内 CAS（W21-7）与 W30 字段级 Reducer。 */
  async writeBlackboard(
    graphId: string,
    branchId: string,
    key: string,
    value: unknown,
    updatedBy: string,
    opts?: { expectedVersion?: number; reducer?: BlackboardReducerKind; threadId?: string },
  ): Promise<{ version: number; value?: unknown }> {
    assertSafeId(graphId, "graphId");
    assertSafeId(branchId, "branchId");
    const threadId = opts?.threadId !== undefined ? this.safeThreadId(opts.threadId) : undefined;
    if (typeof key !== "string" || key.length === 0 || key.includes("\0")) {
      throw new Error(`非法黑板 key：${JSON.stringify(key)}`);
    }
    if (typeof updatedBy !== "string") throw new Error("updatedBy 必须是字符串");
    return this.withLock(this.blackboardLockKey(graphId, branchId, threadId), () => {
      // 临界区内重读，防并行写不同 key 互相覆盖。
      const file = this.blackboardFile(graphId, branchId, threadId);
      const current = this.readBlackboard(graphId, branchId, threadId ? { threadId } : undefined);
      const prev = current[key];
      if (opts?.expectedVersion !== undefined) {
        const currentVersion = prev?.version ?? 0;
        if (currentVersion !== opts.expectedVersion) {
          const err = new Error(
            `黑板版本冲突（key=${key}）：期望 v${opts.expectedVersion}，当前 v${currentVersion}`,
          ) as Error & { code: string; expectedVersion: number; currentVersion: number };
          err.code = "BLACKBOARD_VERSION_CONFLICT";
          err.expectedVersion = opts.expectedVersion;
          err.currentVersion = currentVersion;
          throw err;
        }
      }
      const nextValue =
        opts?.reducer && opts.reducer !== "replace"
          ? applyBlackboardReducer(prev?.value, value, opts.reducer)
          : value;
      if (prev && canonicalDeepEqual(prev.value, nextValue)) {
        return { version: prev.version, value: prev.value };
      }
      const version = (prev?.version ?? 0) + 1;
      current[key] = { value: nextValue, version, updatedBy, updatedAt: Date.now() };
      writeFileAtomic(file, JSON.stringify(current));
      return { version, value: nextValue };
    });
  }

  /** W30：按 threadId 隔离的会话黑板目录（.calcite/graphs/<graphId>/threads/<safeThreadId>/）。 */
  private threadDir(graphId: string, threadId: string): string {
    assertSafeId(graphId, "graphId");
    const safeThread = this.safeThreadId(threadId);
    return join(this.workspaceDir, ".calcite", "graphs", graphId, "threads", safeThread);
  }

  readThreadBlackboard(graphId: string, threadId: string): Record<string, BlackboardValueRecord> {
    const file = join(this.threadDir(graphId, threadId), "blackboard.json");
    const raw = readJsonFile(file);
    if (raw === undefined || !isPlainObject(raw)) return {};
    return raw as Record<string, BlackboardValueRecord>;
  }

  async saveThreadBlackboard(
    graphId: string,
    threadId: string,
    snapshot: Record<string, BlackboardValueRecord>,
    checkpointMeta?: { checkpointId: string; runId: string; createdAt?: number; parentCheckpointId?: string },
  ): Promise<{ checkpointId?: string }> {
    return this.withLock(this.blackboardLockKey(graphId, "main", threadId), () => {
      const dir = this.threadDir(graphId, threadId);
      mkdirSync(dir, { recursive: true });
      writeFileAtomic(join(dir, "blackboard.json"), JSON.stringify(snapshot, null, 2));
      if (checkpointMeta?.checkpointId) {
        const cpDir = join(dir, "checkpoints");
        mkdirSync(cpDir, { recursive: true });
        const safeCp = this.safeCheckpointId(checkpointMeta.checkpointId);
        writeFileAtomic(
          join(cpDir, `${safeCp}.json`),
          JSON.stringify(
            {
              checkpointId: safeCp,
              threadId,
              graphId,
              runId: checkpointMeta.runId,
              ...(checkpointMeta.parentCheckpointId ? { parentCheckpointId: checkpointMeta.parentCheckpointId } : {}),
              createdAt: checkpointMeta.createdAt ?? Date.now(),
              blackboard: snapshot,
            },
            null,
            2,
          ),
        );
        return { checkpointId: safeCp };
      }
      return {};
    });
  }

  readThreadCheckpoint(
    graphId: string,
    threadId: string,
    checkpointId: string,
  ): { checkpointId: string; runId: string; createdAt: number; blackboard: Record<string, BlackboardValueRecord> } | null {
    const safeCp = this.safeCheckpointId(checkpointId);
    const file = join(this.threadDir(graphId, threadId), "checkpoints", `${safeCp}.json`);
    const raw = readJsonFile(file);
    if (!raw || !isPlainObject(raw) || !isPlainObject(raw.blackboard)) return null;
    return raw as unknown as {
      checkpointId: string;
      runId: string;
      createdAt: number;
      blackboard: Record<string, BlackboardValueRecord>;
    };
  }

  async overwriteBlackboard(
    graphId: string,
    branchId: string,
    snapshot: Record<string, BlackboardValueRecord>,
    opts?: { threadId?: string },
  ): Promise<void> {
    assertSafeId(graphId, "graphId");
    assertSafeId(branchId, "branchId");
    const threadId = opts?.threadId !== undefined ? this.safeThreadId(opts.threadId) : undefined;
    await this.withLock(this.blackboardLockKey(graphId, branchId, threadId), () => {
      const file = this.blackboardFile(graphId, branchId, threadId);
      mkdirSync(dirname(file), { recursive: true });
      writeFileAtomic(file, JSON.stringify(snapshot, null, 2));
    });
  }

  /**
   * W29：运行启动前按拓扑 `blackboard` 声明初始化黑板槽位。
   * - `persistAcrossRuns: true` 的槽位：若磁盘已有持久化记录则原样保留（跨运行/跨重启不丢数据）；首次缺失且提供 `initialValue` 时落盘初始化。
   * - 普通槽位：首次缺失且提供 `initialValue` 时落盘初始化；当 `opts.resetEphemeral` 为 true 时重置为 `initialValue`（或删除）。
   */
  async seedBlackboardSlots(
    graphId: string,
    branchId: string,
    slots: Record<string, { initialValue?: unknown; persistAcrossRuns?: boolean }>,
    opts?: { resetEphemeral?: boolean; threadId?: string },
  ): Promise<{ seeded: string[]; preserved: string[] }> {
    assertSafeId(graphId, "graphId");
    assertSafeId(branchId, "branchId");
    const threadId = opts?.threadId !== undefined ? this.safeThreadId(opts.threadId) : undefined;
    const entries = Object.entries(slots ?? {});
    if (entries.length === 0) return { seeded: [], preserved: [] };
    return this.withLock(this.blackboardLockKey(graphId, branchId, threadId), () => {
      const file = this.blackboardFile(graphId, branchId, threadId);
      const current = this.readBlackboard(graphId, branchId, threadId ? { threadId } : undefined);
      const seeded: string[] = [];
      const preserved: string[] = [];
      let dirty = false;
      const now = Date.now();
      for (const [key, def] of entries) {
        if (!key || key.includes("\0")) continue;
        const existing = current[key];
        if (def.persistAcrossRuns === true) {
          if (existing !== undefined) {
            preserved.push(key);
            continue;
          }
          if (def.initialValue !== undefined) {
            current[key] = { value: structuredClone(def.initialValue), version: 1, updatedBy: "__init__", updatedAt: now };
            seeded.push(key);
            dirty = true;
          }
          continue;
        }
        if (opts?.resetEphemeral) {
          if (def.initialValue !== undefined) {
            if (!existing || !canonicalDeepEqual(existing.value, def.initialValue)) {
              current[key] = {
                value: structuredClone(def.initialValue),
                version: (existing?.version ?? 0) + 1,
                updatedBy: "__init__",
                updatedAt: now,
              };
              seeded.push(key);
              dirty = true;
            }
          } else if (existing !== undefined) {
            delete current[key];
            dirty = true;
          }
          continue;
        }
        if (existing === undefined && def.initialValue !== undefined) {
          current[key] = { value: structuredClone(def.initialValue), version: 1, updatedBy: "__init__", updatedAt: now };
          seeded.push(key);
          dirty = true;
        }
      }
      if (dirty) {
        writeFileAtomic(file, JSON.stringify(current, null, 2));
      }
      return { seeded, preserved };
    });
  }

  // ── 清理 ──────────────────────────────────────────────────

  private listSlotUids(graphId: string, branchId: string): string[] {
    const dir = this.slotsDir(graphId, branchId);
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .filter((name) => {
        assertSafeId(name, "nodeUid");
        return true;
      })
      .sort();
  }

  /** 把 entries/ 整体移入 slot 下 .trash/<ts>/（24h 内可反悔），返回清空条目数。 */
  private moveEntriesToTrash(graphId: string, branchId: string, nodeUid: string): number {
    const dir = this.entriesDir(graphId, branchId, nodeUid);
    if (!existsSync(dir)) return 0;
    const files = readdirSync(dir, { withFileTypes: true }).filter(
      (d) => d.isFile() && ENTRY_FILE_RE.test(d.name),
    );
    if (files.length === 0) {
      rmSync(dir, { recursive: true, force: true });
      return 0;
    }
    const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const trash = join(this.slotDir(graphId, branchId, nodeUid), ".trash", stamp);
    mkdirSync(dirname(trash), { recursive: true });
    renameSync(dir, trash);
    return files.length;
  }

  private clearOneSlot(
    graphId: string,
    branchId: string,
    nodeUid: string,
    opts: { clearSessions: boolean; preservePinned: boolean },
  ): number {
    const removed = this.moveEntriesToTrash(graphId, branchId, nodeUid);
    const meta = this.readSlotMeta(graphId, branchId, nodeUid) ?? { nodeUid, nextEntry: 1 };
    meta.latestEntry = undefined;
    meta.clearedAt = Date.now();
    if (meta.pin && !opts.preservePinned) meta.pin = undefined;
    writeFileAtomic(this.metaFile(graphId, branchId, nodeUid), JSON.stringify(meta, null, 2));
    if (opts.clearSessions) {
      rmSync(this.sessionDir(graphId, branchId, nodeUid), { recursive: true, force: true });
    }
    return removed;
  }

  /**
   * 定向清理：BFS 下游波及 + Pinned 阻断保护 + 可选回滚最上游写节点快照 + 可选清会话。
   */
  async clearNodes(
    graphId: string,
    branchId: string,
    nodeUids: string[],
    plan: ExecutionPlanV2,
    opts: ClearOptions,
  ): Promise<ClearReportExt> {
    assertSafeId(graphId, "graphId");
    assertSafeId(branchId, "branchId");
    if (!Array.isArray(nodeUids)) throw new Error("nodeUids 必须是数组");
    if (!isPlainObject(opts)) throw new Error("opts 必须是对象");
    for (const uid of nodeUids) {
      assertSafeId(uid, "nodeUid");
      if (!plan.nodes?.[uid]) throw new Error(`清理目标不在计划内：${uid}`);
    }
    const preservePinned = opts.preservePinned !== false;
    const forceThroughPinned = (opts as ClearOptionsExt).forceThroughPinned === true;
    // P1-07：默认遇 Pin 停止穿透；显式 forceThroughPinned 才穿透。
    const blockPinned = preservePinned && !forceThroughPinned;
    const includeDownstream = opts.includeDownstream === true;

    return this.withLock(this.branchLockKey(graphId), async () => {
      const index = this.ensureBranchIndexLocked(graphId);
      if (!index.branches.some((b) => b.id === branchId)) {
        index.branches.push({ id: branchId, name: branchId, createdAt: Date.now() });
        writeFileAtomic(this.branchIndexFile(graphId), JSON.stringify(index, null, 2));
      }
      mkdirSync(this.branchDir(graphId, branchId), { recursive: true });

      // Step 1+2：目标集合 + Pinned 阻断（Pin 节点自身跳过且不再向下游穿透）。
      const cleared = new Set<string>();
      const skippedPinned = new Set<string>();
      const visited = new Set<string>();
      const queue: string[] = [];
      for (const seed of nodeUids) {
        if (!visited.has(seed)) {
          visited.add(seed);
          queue.push(seed);
        }
      }
      while (queue.length > 0) {
        const uid = queue.shift()!;
        const meta = this.readSlotMeta(graphId, branchId, uid);
        if (blockPinned && meta?.pin?.pinned) {
          skippedPinned.add(uid);
          continue;
        }
        cleared.add(uid);
        if (includeDownstream) {
          for (const next of plan.forwardAdj?.[uid] ?? []) {
            if (!plan.nodes[next]) throw new Error(`forwardAdj 指向未知节点：${next}`);
            if (!visited.has(next)) {
              visited.add(next);
              queue.push(next);
            }
          }
        }
      }

      // Step 3：可选工作区回滚到底游写节点快照。
      let rolledBackToSnap: string | undefined;
      if (opts.rollbackWorkspace === true && this.vcs) {
        const topo = plan.topoOrder ?? [];
        const ordered = [...cleared].sort((a, b) => topo.indexOf(a) - topo.indexOf(b));
        for (const uid of ordered) {
          const meta = this.readSlotMeta(graphId, branchId, uid);
          const rec = meta?.latestEntry !== undefined
            ? this.getEntry(graphId, branchId, uid, meta.latestEntry)
            : undefined;
          if (rec?.workspaceSnapBefore) {
            await this.vcs.restoreSnapshot(this.workspaceDir, rec.workspaceSnapBefore, {
              mode: "backup_dirty_first",
            });
            rolledBackToSnap = rec.workspaceSnapBefore;
            break;
          }
        }
      }

      // Step 4：清槽位与会话。
      const topo = plan.topoOrder ?? [];
      const ordered = [...cleared].sort((a, b) => topo.indexOf(a) - topo.indexOf(b));
      let clearedEntryCount = 0;
      for (const uid of ordered) {
        clearedEntryCount += this.clearOneSlot(graphId, branchId, uid, {
          clearSessions: opts.clearSessions === true,
          preservePinned: preservePinned && !forceThroughPinned,
        });
      }

      return {
        clearedNodeUids: ordered,
        skippedPinnedUids: [...skippedPinned].sort(),
        pinBlockedBoundaryUids: [...skippedPinned].sort(),
        clearedEntryCount,
        rolledBackToSnap,
      };
    });
  }

  /** 全图清理：清空分支下全部槽位（可选清会话 / 回滚 / Pinned 保护），并重置非持久黑板（保留 persistAcrossRuns 槽位）。 */
  async clearAll(
    graphId: string,
    branchId: string,
    opts: Pick<ClearOptions, "clearSessions" | "rollbackWorkspace" | "preservePinned"> & {
      preserveBlackboardKeys?: readonly string[];
    },
  ): Promise<ClearReport> {
    assertSafeId(graphId, "graphId");
    assertSafeId(branchId, "branchId");
    if (!isPlainObject(opts)) throw new Error("opts 必须是对象");
    const preservePinned = opts.preservePinned !== false;

    return this.withLock(this.branchLockKey(graphId), async () => {
      const index = this.ensureBranchIndexLocked(graphId);
      if (!index.branches.some((b) => b.id === branchId)) {
        index.branches.push({ id: branchId, name: branchId, createdAt: Date.now() });
        writeFileAtomic(this.branchIndexFile(graphId), JSON.stringify(index, null, 2));
      }
      mkdirSync(this.branchDir(graphId, branchId), { recursive: true });

      const all = this.listSlotUids(graphId, branchId);
      const cleared: string[] = [];
      const skippedPinned: string[] = [];
      for (const uid of all) {
        const meta = this.readSlotMeta(graphId, branchId, uid);
        if (preservePinned && meta?.pin?.pinned) {
          skippedPinned.push(uid);
          continue;
        }
        cleared.push(uid);
      }
      cleared.sort();

      let rolledBackToSnap: string | undefined;
      if (opts.rollbackWorkspace === true && this.vcs) {
        // 无 plan 时以「最早时间戳」近似最上游写节点。
        let best: { ts: number; ref: string } | undefined;
        for (const uid of cleared) {
          const meta = this.readSlotMeta(graphId, branchId, uid);
          const rec = meta?.latestEntry !== undefined
            ? this.getEntry(graphId, branchId, uid, meta.latestEntry)
            : undefined;
          const ref = rec?.workspaceSnapBefore;
          if (ref && rec && (!best || rec.timestamp < best.ts)) best = { ts: rec.timestamp, ref };
        }
        if (best) {
          await this.vcs.restoreSnapshot(this.workspaceDir, best.ref, { mode: "backup_dirty_first" });
          rolledBackToSnap = best.ref;
        }
      }

      let clearedEntryCount = 0;
      for (const uid of cleared) {
        clearedEntryCount += this.clearOneSlot(graphId, branchId, uid, {
          clearSessions: opts.clearSessions === true,
          preservePinned,
        });
      }

      // 全图清理同时重置普通黑板，但保留显式声明 `persistAcrossRuns: true` 的持久化应用状态。
      const preserveSet = new Set(opts.preserveBlackboardKeys ?? []);
      if (preserveSet.size > 0) {
        const existingBB = this.readBlackboard(graphId, branchId);
        const kept: Record<string, BlackboardValueRecord> = {};
        for (const [k, v] of Object.entries(existingBB)) {
          if (preserveSet.has(k)) kept[k] = v;
        }
        writeFileAtomic(this.blackboardFile(graphId, branchId), JSON.stringify(kept, null, 2));
      } else {
        writeFileAtomic(this.blackboardFile(graphId, branchId), JSON.stringify({}, null, 2));
      }

      return {
        clearedNodeUids: cleared,
        skippedPinnedUids: skippedPinned,
        clearedEntryCount,
        rolledBackToSnap,
      };
    });
  }

  // ── 分叉 ──────────────────────────────────────────────────

  private copySlot(
    graphId: string,
    fromBranchId: string,
    toBranchId: string,
    nodeUid: string,
    uptoEntry?: number,
  ): void {
    const dstSlot = this.slotDir(graphId, toBranchId, nodeUid);
    mkdirSync(dstSlot, { recursive: true });

    const srcEntries = this.entriesDir(graphId, fromBranchId, nodeUid);
    if (existsSync(srcEntries)) {
      mkdirSync(this.entriesDir(graphId, toBranchId, nodeUid), { recursive: true });
      const names = readdirSync(srcEntries, { withFileTypes: true })
        .filter((d) => d.isFile() && ENTRY_FILE_RE.test(d.name))
        .map((d) => d.name)
        .sort();
      for (const name of names) {
        const n = Number.parseInt(name, 10);
        if (uptoEntry !== undefined && n > uptoEntry) continue;
        const raw = readJsonRaw(this.entryFile(graphId, fromBranchId, nodeUid, n));
        if (raw === undefined) continue;
        // 克隆到新分支：改写 branchId 身份字段（原分支记录保持不变）。
        const cloned = { ...(JSON.parse(raw) as Record<string, unknown>), branchId: toBranchId };
        writeFileAtomic(this.entryFile(graphId, toBranchId, nodeUid, n), JSON.stringify(cloned, null, 2));
      }
    }

    const meta = this.readSlotMeta(graphId, fromBranchId, nodeUid);
    if (meta) {
      const newMeta: SlotMetaFile = { ...meta };
      if (uptoEntry !== undefined) {
        newMeta.nextEntry = uptoEntry + 1;
        newMeta.latestEntry = uptoEntry;
        newMeta.clearedAt = undefined;
        if (newMeta.pin && newMeta.pin.sourceEntry !== undefined && newMeta.pin.sourceEntry > uptoEntry) {
          newMeta.pin = undefined;
        }
      }
      writeFileAtomic(this.metaFile(graphId, toBranchId, nodeUid), JSON.stringify(newMeta, null, 2));
    }

    // 独立拷贝会话目录，确保新分支 pi 记忆绝不污染原分支。
    const srcSession = this.sessionDir(graphId, fromBranchId, nodeUid);
    if (existsSync(srcSession)) {
      copyDirAtomic(srcSession, this.sessionDir(graphId, toBranchId, nodeUid));
    }
  }

  /** 时间旅行分叉：克隆分叉点及上游留档，下游留空重跑；不切换 activeBranchId。 */
  forkBranch(
    graphId: string,
    req: {
      fromBranchId: string;
      atNodeUid: string;
      atEntry?: number;
      name: string;
      description?: string;
      plan: ExecutionPlanV2;
    },
  ): ForkBranchResult {
    assertSafeId(graphId, "graphId");
    if (!isPlainObject(req)) throw new Error("req 必须是对象");
    assertSafeId(req.fromBranchId, "fromBranchId");
    assertSafeId(req.atNodeUid, "atNodeUid");
    if (typeof req.name !== "string" || req.name.length === 0) throw new Error("name 必须非空");
    if (!isPlainObject(req.plan) || !isPlainObject(req.plan.nodes) || !isPlainObject(req.plan.forwardAdj)) {
      throw new Error("plan 非法");
    }
    if (!req.plan.nodes[req.atNodeUid]) throw new Error(`分叉点不在计划内：${req.atNodeUid}`);

    {
      const index = this.ensureBranchIndexLocked(graphId);
      if (!index.branches.some((b) => b.id === req.fromBranchId)) {
        throw new Error(`来源分支不存在：${req.fromBranchId}`);
      }
      mkdirSync(this.branchDir(graphId, req.fromBranchId), { recursive: true });

      const srcMeta =
        this.readSlotMeta(graphId, req.fromBranchId, req.atNodeUid) ?? {
          nodeUid: req.atNodeUid,
          nextEntry: 1,
        };
      const atEntry = req.atEntry ?? srcMeta.latestEntry;
      if (atEntry === undefined) {
        throw new Error(`分叉点节点 ${req.atNodeUid} 在分支 ${req.fromBranchId} 无留档`);
      }
      const atRecord = this.getEntry(graphId, req.fromBranchId, req.atNodeUid, atEntry);
      if (!atRecord) throw new Error(`分叉点留档不存在：entry ${atEntry}`);

      // 真下游集合（不含分叉点自身）。
      const downstream = new Set<string>();
      const queue = [req.atNodeUid];
      const visited = new Set([req.atNodeUid]);
      while (queue.length > 0) {
        const uid = queue.shift()!;
        for (const next of req.plan.forwardAdj[uid] ?? []) {
          if (!req.plan.nodes[next]) throw new Error(`forwardAdj 指向未知节点：${next}`);
          if (visited.has(next)) continue;
          visited.add(next);
          downstream.add(next);
          queue.push(next);
        }
      }
      const keepSet = (req.plan.topoOrder ?? Object.keys(req.plan.nodes)).filter(
        (uid) => !downstream.has(uid),
      );

      let newBranchId = "";
      do {
        newBranchId = `br-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      } while (index.branches.some((b) => b.id === newBranchId));

      mkdirSync(this.slotsDir(graphId, newBranchId), { recursive: true });
      const bbRaw = readJsonRaw(this.blackboardFile(graphId, req.fromBranchId));
      writeFileAtomic(
        this.blackboardFile(graphId, newBranchId),
        bbRaw ?? JSON.stringify({}, null, 2),
      );

      for (const uid of keepSet) {
        const upto = uid === req.atNodeUid && req.atEntry !== undefined ? req.atEntry : undefined;
        this.copySlot(graphId, req.fromBranchId, newBranchId, uid, upto);
      }
      // downstream 节点在新分支保持空槽位（目录尚未创建，等待重跑）。

      // Wave C (RT-4)：同步原子克隆线程级知识目录 `.calcite/knowledge/threads/<fromBranchId>/` -> `<newBranchId>/`，
      // 确保时间旅行分叉继承历史线程记忆且与父分支完全隔离。
      const srcThreadKnowledge = this.threadKnowledgeDir(req.fromBranchId);
      if (existsSync(srcThreadKnowledge)) {
        const dstThreadKnowledge = this.threadKnowledgeDir(newBranchId);
        mkdirSync(dstThreadKnowledge, { recursive: true });
        copyDirAtomic(srcThreadKnowledge, dstThreadKnowledge);
      }

      // P1-33：保留分叉点黑板快照版本（能回溯当前值就取值，否则记下版本号供 UI 提示）。
      const currentBB = this.readBlackboard(graphId, req.fromBranchId);
      const readVersions = atRecord.blackboardReadVersions ?? {};
      const blackboardSnapshot: Record<string, { value: unknown; version: number }> = {};
      for (const [key, version] of Object.entries(readVersions)) {
        const cur = currentBB[key];
        blackboardSnapshot[key] =
          cur && cur.version === version
            ? { value: cur.value, version: cur.version }
            : { value: undefined, version };
      }

      const branch: StoredExecutionBranch = {
        id: newBranchId,
        name: req.name,
        parentBranchId: req.fromBranchId,
        forkedAtNodeUid: req.atNodeUid,
        forkedAtEntry: atEntry,
        createdAt: Date.now(),
        description: req.description,
        anchorSnapRef: atRecord.workspaceSnapAfter ?? atRecord.workspaceSnapBefore,
        blackboardSnapshot,
      };
      index.branches.push(branch);
      writeFileAtomic(this.branchIndexFile(graphId), JSON.stringify(index, null, 2));

      return { ...branch };
    }
  }

  // ── 分支管理 ──────────────────────────────────────────────

  listBranches(graphId: string): { activeBranchId: string; branches: StoredExecutionBranch[] } {
    assertSafeId(graphId, "graphId");
    const raw = readJsonFile(this.branchIndexFile(graphId));
    if (raw === undefined) return { activeBranchId: "main", branches: [this.makeMainBranch()] };
    return this.parseBranchIndex(raw, this.branchIndexFile(graphId));
  }

  switchBranch(graphId: string, branchId: string): void {
    assertSafeId(graphId, "graphId");
    assertSafeId(branchId, "branchId");
    const index = this.ensureBranchIndexLocked(graphId);
    if (!index.branches.some((b) => b.id === branchId)) {
      throw new Error(`分支不存在：${branchId}`);
    }
    index.activeBranchId = branchId;
    writeFileAtomic(this.branchIndexFile(graphId), JSON.stringify(index, null, 2));
  }

  private latestRecord(
    graphId: string,
    branchId: string,
    nodeUid: string,
  ): SlotEntryRecord | undefined {
    const meta = this.readSlotMeta(graphId, branchId, nodeUid);
    if (meta?.latestEntry === undefined) return undefined;
    return this.getEntry(graphId, branchId, nodeUid, meta.latestEntry) ?? undefined;
  }

  /** 并排 A/B 对比两条分支的节点产出、费用与磁盘文件差异。 */
  async diffBranches(
    graphId: string,
    branchA: string,
    branchB: string,
    nodeUids?: string[],
  ): Promise<BranchDiffReport> {
    assertSafeId(graphId, "graphId");
    assertSafeId(branchA, "branchA");
    assertSafeId(branchB, "branchB");
    let uids: string[];
    if (nodeUids !== undefined) {
      if (!Array.isArray(nodeUids)) throw new Error("nodeUids 必须是数组");
      uids = [...nodeUids];
      for (const uid of uids) assertSafeId(uid, "nodeUid");
    } else {
      const set = new Set([...this.listSlotUids(graphId, branchA), ...this.listSlotUids(graphId, branchB)]);
      uids = [...set].sort();
    }

    const nodeDiffs: BranchDiffReport["nodeDiffs"] = [];
    for (const uid of uids) {
      const recA = this.latestRecord(graphId, branchA, uid);
      const recB = this.latestRecord(graphId, branchB, uid);
      let workspaceFileDiffs: FileDiffSummary[] = [];
      if (this.vcs && recA?.workspaceSnapAfter && recB?.workspaceSnapAfter) {
        workspaceFileDiffs = await this.vcs.diffSnapshots(
          this.workspaceDir,
          recA.workspaceSnapAfter,
          recB.workspaceSnapAfter,
          { includePatch: false },
        );
      }
      nodeDiffs.push({
        nodeUid: uid,
        entryA: recA?.entry,
        entryB: recB?.entry,
        outputChanged: (recA?.output.content ?? null) !== (recB?.output.content ?? null),
        verdictA: recA?.output.verdict,
        verdictB: recB?.output.verdict,
        costDeltaUsd: (recB?.cost?.estimatedUsd ?? 0) - (recA?.cost?.estimatedUsd ?? 0),
        workspaceFileDiffs,
      });
    }
    return { branchA, branchB, nodeDiffs };
  }

  /** 晋升胜出分支为 active；可选把工作区同步到该分支最后一次写快照。 */
  /**
   * 晋升胜出分支为 active；可选把工作区同步到该分支「最新时间戳且含 workspaceSnapAfter」
   * 的记录快照（P1-45）。无快照时返回 { appliedSnapRef: undefined }，不静默吞错。
   */
  async promoteBranch(
    graphId: string,
    branchId: string,
    opts?: { applyWorkspaceSnap?: boolean },
  ): Promise<{ appliedSnapRef?: string }> {
    assertSafeId(graphId, "graphId");
    assertSafeId(branchId, "branchId");
    return this.withLock(this.branchLockKey(graphId), async () => {
      const index = this.ensureBranchIndexLocked(graphId);
      if (!index.branches.some((b) => b.id === branchId)) {
        throw new Error(`分支不存在：${branchId}`);
      }
      let appliedSnapRef: string | undefined;
      if (opts?.applyWorkspaceSnap === true && this.vcs) {
        let best: { ts: number; ref: string } | undefined;
        for (const uid of this.listSlotUids(graphId, branchId)) {
          const rec = this.latestRecord(graphId, branchId, uid);
          const ref = rec?.workspaceSnapAfter;
          if (ref && rec && (!best || rec.timestamp > best.ts)) best = { ts: rec.timestamp, ref };
        }
        if (best) {
          await this.vcs.restoreSnapshot(this.workspaceDir, best.ref, { mode: "backup_dirty_first" });
          appliedSnapRef = best.ref;
        }
      }
      index.activeBranchId = branchId;
      writeFileAtomic(this.branchIndexFile(graphId), JSON.stringify(index, null, 2));
      return { appliedSnapRef };
    });
  }
}
