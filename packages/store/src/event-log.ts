/**
 * 事件日志：只追加（append-only）的 JSONL，零截断、可重放。
 * seq 单调递增；恢复时从文件回填最大 seq，并维护轻量内存稀疏字节偏移索引
 * （每 100 条事件 1 个锚点）+ 尾部环形缓存，使 `readAfter(afterSeq)` 达到 O(delta)
 * 磁盘定点 seek，同时提供原子 `compact(keepLastN)` 供长驻持久运行压缩体积。
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { RuntimeEvent } from "@calcite/contract";

export type StoredEvent = RuntimeEvent;

export interface EventLogCompactResult {
  kept: number;
  dropped: number;
  minSeq: number;
  maxSeq: number;
}

export interface EventLogIndexStats {
  sparseEntries: number;
  tailRingSize: number;
  byteOffset: number;
  eventCount: number;
}

interface SparseCheckpoint {
  seq: number;
  byteOffset: number;
}

const SPARSE_INDEX_STRIDE = 100;
const TAIL_RING_CAPACITY = 256;

function parseLine(line: string): StoredEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed) as StoredEvent;
  } catch {
    // 半截行不静默：记为损坏行，交由上层审计（避免假装完整）。
    throw new Error(`事件日志出现无法解析的行：${trimmed.slice(0, 80)}`);
  }
}

function readRangeSync(file: string, startOffset: number, endOffset: number): Buffer {
  const length = Math.max(0, endOffset - startOffset);
  if (length === 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  const fd = openSync(file, "r");
  try {
    let totalRead = 0;
    while (totalRead < length) {
      const n = readSync(fd, buf, totalRead, length - totalRead, startOffset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  } finally {
    closeSync(fd);
  }
}

export class EventLog {
  private readonly file: string;
  private seq = 0;
  private eventCount = 0;
  private byteOffset = 0;
  private indexInitialized = false;
  private sparseIndex: SparseCheckpoint[] = [];
  private tailRing: StoredEvent[] = [];

  constructor(file: string, opts: { resume?: boolean; toleratePartialTail?: boolean } = {}) {
    this.file = file;
    if (opts.resume === false && existsSync(file)) {
      // 显式要求「不续写」却文件已存在：seq 会从 1 开始撞号，必须拒绝而不是静默覆盖。
      throw new Error(`事件日志已存在，拒绝以 resume=false 打开（会撞号）：${file}`);
    }
    if (existsSync(file)) {
      this.rebuildIndexFromDisk(opts.toleratePartialTail === true);
    } else {
      mkdirSync(dirname(file), { recursive: true });
      this.indexInitialized = true;
    }
  }

  /**
   * 单趟无状态增量读取：无需构造 `EventLog` 重建全量稀疏索引，直接单次扫描文件返回 `seq > afterSeq` 的事件。
   * - `toleratePartialTail=true` 仅容忍最后非空行未刷完（并发写），中间损坏行仍严格抛错。
   */
  static readFileAfter(
    file: string,
    afterSeq: number,
    opts: { limit?: number; toleratePartialTail?: boolean } = {},
  ): StoredEvent[] {
    if (!existsSync(file)) return [];
    const raw = readFileSync(file, "utf8");
    if (raw.length === 0) return [];
    const lines = raw.split("\n");
    let lastContentIndex = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i]!.trim() !== "") {
        lastContentIndex = i;
        break;
      }
    }
    if (lastContentIndex < 0) return [];

    const out: StoredEvent[] = [];
    let prevSeq: number | undefined;
    for (let i = 0; i <= lastContentIndex; i++) {
      const text = lines[i]!;
      if (text.trim() === "") continue;
      let event: StoredEvent;
      try {
        event = JSON.parse(text) as StoredEvent;
      } catch {
        if (opts.toleratePartialTail === true && i === lastContentIndex) {
          break;
        }
        throw new Error(`事件日志出现无法解析的行：${text.slice(0, 80)}`);
      }
      if (typeof event.seq !== "number" || !Number.isFinite(event.seq)) {
        throw new Error(`事件日志 seq 非法：${text.slice(0, 80)}`);
      }
      if (prevSeq !== undefined && event.seq <= prevSeq) {
        throw new Error(`事件日志 seq 非单调递增：${prevSeq} -> ${event.seq}`);
      }
      prevSeq = event.seq;
      if (event.seq > afterSeq) out.push(event);
    }
    return opts.limit !== undefined && opts.limit >= 0 ? out.slice(0, opts.limit) : out;
  }

  private resetIndex(): void {
    this.eventCount = 0;
    this.byteOffset = 0;
    this.sparseIndex = [];
    this.tailRing = [];
    this.indexInitialized = false;
  }

  private recordIndexedEvent(event: StoredEvent, lineStartByteOffset: number): void {
    if (this.sparseIndex.length === 0 || this.eventCount % SPARSE_INDEX_STRIDE === 0) {
      this.sparseIndex.push({ seq: event.seq, byteOffset: lineStartByteOffset });
    }
    this.eventCount += 1;
    this.tailRing.push(event);
    if (this.tailRing.length > TAIL_RING_CAPACITY * 2) {
      this.tailRing = this.tailRing.slice(-TAIL_RING_CAPACITY);
    }
  }

  /** 启动恢复：单趟按 UTF-8 精确字节偏移扫描全文件，回填 seq、稀疏索引与尾部环形缓存。 */
  private rebuildIndexFromDisk(toleratePartialTail = false): void {
    const buf = readFileSync(this.file);
    this.sparseIndex = [];
    this.tailRing = [];
    this.eventCount = 0;
    this.byteOffset = buf.length;

    const lineSlices: Array<{ start: number; end: number; text: string }> = [];
    let pos = 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      const lineEnd = nl === -1 ? buf.length : nl;
      lineSlices.push({
        start: pos,
        end: nl === -1 ? buf.length : nl + 1,
        text: buf.subarray(pos, lineEnd).toString("utf8"),
      });
      pos = nl === -1 ? buf.length : nl + 1;
    }

    let lastContentIndex = -1;
    for (let i = lineSlices.length - 1; i >= 0; i--) {
      if (lineSlices[i]!.text.trim() !== "") {
        lastContentIndex = i;
        break;
      }
    }

    let maxSeq = this.seq;
    let validEndOffset = 0;
    for (let i = 0; i <= lastContentIndex; i++) {
      const { start, end, text } = lineSlices[i]!;
      if (text.trim() === "") {
        validEndOffset = end;
        continue;
      }
      let ev: StoredEvent | undefined;
      try {
        ev = parseLine(text);
      } catch (err) {
        if (toleratePartialTail && i === lastContentIndex) {
          break;
        }
        throw err;
      }
      if (ev) {
        if (typeof ev.seq !== "number" || !Number.isFinite(ev.seq)) {
          throw new Error(`事件日志 seq 非法：${text.slice(0, 80)}`);
        }
        if (ev.seq > maxSeq) maxSeq = ev.seq;
        this.recordIndexedEvent(ev, start);
      }
      validEndOffset = end;
    }

    if (this.tailRing.length > TAIL_RING_CAPACITY) {
      this.tailRing = this.tailRing.slice(-TAIL_RING_CAPACITY);
    }
    this.byteOffset = validEndOffset;
    this.seq = maxSeq;
    this.indexInitialized = true;
  }

  private findSparseOffset(afterSeq: number): number {
    const arr = this.sparseIndex;
    if (arr.length === 0) return 0;
    if (afterSeq < arr[0]!.seq) return 0;
    let lo = 0;
    let hi = arr.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid]!.seq <= afterSeq) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return arr[best]!.byteOffset;
  }

  private sliceTailRing(afterSeq: number, limit?: number): StoredEvent[] {
    const arr = this.tailRing;
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid]!.seq <= afterSeq) lo = mid + 1;
      else hi = mid;
    }
    if (lo >= arr.length) return [];
    const end = limit !== undefined && limit >= 0 ? Math.min(arr.length, lo + limit) : arr.length;
    return arr.slice(lo, end);
  }

  append(e: Omit<RuntimeEvent, "seq">): StoredEvent {
    const stored: StoredEvent = { ...e, seq: ++this.seq };
    const line = JSON.stringify(stored) + "\n";
    const lineBytes = Buffer.byteLength(line, "utf8");
    const startOffset = this.byteOffset;
    appendFileSync(this.file, line, "utf8");
    if (this.indexInitialized) {
      this.recordIndexedEvent(stored, startOffset);
      this.byteOffset = startOffset + lineBytes;
    }
    return stored;
  }

  readAll(): StoredEvent[] {
    if (!existsSync(this.file)) return [];
    if (this.indexInitialized && this.eventCount === this.tailRing.length) {
      try {
        if (statSync(this.file).size === this.byteOffset) {
          return [...this.tailRing];
        }
      } catch {
        /* fallback to full read */
      }
    }
    const raw = readFileSync(this.file, "utf8");
    const out: StoredEvent[] = [];
    for (const line of raw.split("\n")) {
      const e = parseLine(line);
      if (e) out.push(e);
    }
    return out;
  }

  /**
   * 增量游标读取（P1-28 + QA-4 O(delta) 稀疏索引加速）：
   * - 命中内存尾部环形缓存时零磁盘读取（O(log R + delta)）；
   * - 否则按稀疏字节偏移锚点经 `openSync`/`readSync` 直接定点 seek 读取增量区段（O(delta)）；
   * - 严格校验 `seq` 合法与单调递增；
   * - `toleratePartialTail=true`（SSE 并发热读）仅跳过未刷完的最后非空行，中间损坏行依然严格抛错。
   */
  readAfter(
    afterSeq: number,
    opts: { limit?: number; toleratePartialTail?: boolean } = {},
  ): StoredEvent[] {
    if (!existsSync(this.file)) return [];
    const st = statSync(this.file);
    const fileSize = st.size;
    if (fileSize === 0) {
      this.resetIndex();
      this.indexInitialized = true;
      return [];
    }

    // 文件被外部截断或缩小重写：丢弃旧索引，回到 byte 0 完整扫描。
    if (fileSize < this.byteOffset) {
      this.resetIndex();
    }

    // Fast Path 1：文件体积与索引完全一致且命中内存尾部环形缓存（零磁盘读）。
    if (fileSize === this.byteOffset && this.indexInitialized) {
      if (this.eventCount === 0 || afterSeq >= this.seq) return [];
      const firstRingSeq = this.tailRing[0]?.seq;
      if (
        firstRingSeq !== undefined &&
        (this.tailRing.length === this.eventCount || afterSeq >= firstRingSeq)
      ) {
        return this.sliceTailRing(afterSeq, opts.limit);
      }
    }

    // Fast Path 2：按稀疏字节偏移锚点（或外部增量起点 byteOffset）定点 seek 读取。
    let startOffset = 0;
    const readingOnlyExternalTail =
      fileSize > this.byteOffset && this.indexInitialized && afterSeq >= this.seq;
    if (readingOnlyExternalTail) {
      startOffset = this.byteOffset;
    } else if (this.indexInitialized && this.sparseIndex.length > 0) {
      startOffset = this.findSparseOffset(afterSeq);
    }

    const chunkBuf = readRangeSync(this.file, startOffset, fileSize);
    const lineSlices: Array<{ start: number; text: string }> = [];
    let pos = 0;
    while (pos < chunkBuf.length) {
      const nl = chunkBuf.indexOf(0x0a, pos);
      const lineEnd = nl === -1 ? chunkBuf.length : nl;
      lineSlices.push({
        start: startOffset + pos,
        text: chunkBuf.subarray(pos, lineEnd).toString("utf8"),
      });
      pos = nl === -1 ? chunkBuf.length : nl + 1;
    }

    // 最后一个非空行的下标：只有它才可能是「未刷完的尾行」。
    let lastContentIndex = -1;
    for (let i = lineSlices.length - 1; i >= 0; i--) {
      if (lineSlices[i]!.text.trim() !== "") {
        lastContentIndex = i;
        break;
      }
    }

    const out: StoredEvent[] = [];
    const scannedEvents: Array<{ ev: StoredEvent; byteOffset: number }> = [];
    let sawPartialTail = false;
    let prevSeq: number | undefined = readingOnlyExternalTail && this.seq > 0 ? this.seq : undefined;

    for (let i = 0; i <= lastContentIndex; i++) {
      const { start, text } = lineSlices[i]!;
      if (text.trim() === "") continue;
      let event: StoredEvent;
      try {
        event = JSON.parse(text) as StoredEvent;
      } catch {
        if (opts.toleratePartialTail === true && i === lastContentIndex) {
          // 未完结尾行：跳过，不抛错（中间行绝不至此分支）。
          sawPartialTail = true;
          break;
        }
        throw new Error(`事件日志出现无法解析的行：${text.slice(0, 80)}`);
      }
      if (typeof event.seq !== "number" || !Number.isFinite(event.seq)) {
        throw new Error(`事件日志 seq 非法：${text.slice(0, 80)}`);
      }
      if (prevSeq !== undefined && event.seq <= prevSeq) {
        throw new Error(`事件日志 seq 非单调递增：${prevSeq} -> ${event.seq}`);
      }
      prevSeq = event.seq;
      scannedEvents.push({ ev: event, byteOffset: start });
      if (event.seq > afterSeq) out.push(event);
    }

    // 若本次读取完整覆盖外部增量尾（无半截尾行），顺带推进索引使后续热读直命 O(delta)。
    if (!sawPartialTail && readingOnlyExternalTail) {
      for (const item of scannedEvents) {
        this.recordIndexedEvent(item.ev, item.byteOffset);
        if (item.ev.seq > this.seq) this.seq = item.ev.seq;
      }
      this.byteOffset = fileSize;
    } else if (!sawPartialTail && !this.indexInitialized && startOffset === 0) {
      this.sparseIndex = [];
      this.tailRing = [];
      this.eventCount = 0;
      for (const item of scannedEvents) {
        this.recordIndexedEvent(item.ev, item.byteOffset);
        if (item.ev.seq > this.seq) this.seq = item.ev.seq;
      }
      if (this.tailRing.length > TAIL_RING_CAPACITY) {
        this.tailRing = this.tailRing.slice(-TAIL_RING_CAPACITY);
      }
      this.byteOffset = fileSize;
      this.indexInitialized = true;
    }

    return opts.limit !== undefined && opts.limit >= 0 ? out.slice(0, opts.limit) : out;
  }

  /**
   * QA-4：安全压缩长驻运行事件日志，仅保留最近 `keepLastN` 条事件。
   * - 压缩前先通过 `readAll()` 全量校验完整性（有损坏行立即抛错，绝不静默丢数据）；
   * - 通过同目录临时文件 + 原子 `renameSync` 替换落盘；
   * - 严格保持单调 `seq` 永不回退（后续 `append` 从 `maxSeq + 1` 继续），并重建内存稀疏索引。
   */
  compact(keepLastN: number): EventLogCompactResult {
    if (!Number.isInteger(keepLastN) || keepLastN < 0) {
      throw new RangeError(`compact(keepLastN) 需要非负整数，实际=${String(keepLastN)}`);
    }
    if (!existsSync(this.file)) {
      return { kept: 0, dropped: 0, minSeq: 0, maxSeq: this.seq };
    }

    const all = this.readAll();
    const maxSeq = Math.max(this.seq, all.length > 0 ? all[all.length - 1]!.seq : 0);
    if (all.length <= keepLastN) {
      this.seq = maxSeq;
      this.rebuildIndexFromDisk();
      return {
        kept: all.length,
        dropped: 0,
        minSeq: all[0]?.seq ?? 0,
        maxSeq: this.seq,
      };
    }

    const kept = keepLastN === 0 ? [] : all.slice(-keepLastN);
    const dropped = all.length - kept.length;
    const serialized = kept.map((ev) => JSON.stringify(ev) + "\n").join("");
    const tmpFile = `${this.file}.compact.${process.pid}.${Date.now()}.tmp`;

    try {
      writeFileSync(tmpFile, serialized, "utf8");
      renameSync(tmpFile, this.file);
    } catch (err) {
      try {
        rmSync(tmpFile, { force: true });
      } catch {
        /* ignore cleanup failure */
      }
      throw err;
    }

    // 在内存中精确重建稀疏索引与尾部缓存，保持 seq 单调不回退。
    this.sparseIndex = [];
    this.tailRing = [];
    this.eventCount = 0;
    let offset = 0;
    for (const ev of kept) {
      this.recordIndexedEvent(ev, offset);
      offset += Buffer.byteLength(JSON.stringify(ev) + "\n", "utf8");
    }
    if (this.tailRing.length > TAIL_RING_CAPACITY) {
      this.tailRing = this.tailRing.slice(-TAIL_RING_CAPACITY);
    }
    this.byteOffset = offset;
    this.seq = maxSeq;
    this.indexInitialized = true;

    return {
      kept: kept.length,
      dropped,
      minSeq: kept[0]?.seq ?? 0,
      maxSeq: this.seq,
    };
  }

  get size(): number {
    return this.seq;
  }

  /** 诊断/测试用只读索引状态快照。 */
  get indexStats(): EventLogIndexStats {
    return {
      sparseEntries: this.sparseIndex.length,
      tailRingSize: this.tailRing.length,
      byteOffset: this.byteOffset,
      eventCount: this.eventCount,
    };
  }
}
