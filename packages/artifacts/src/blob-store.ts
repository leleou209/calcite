/**
 * @calcite/artifacts —— Wave C (RT-3) 内容寻址媒体与二进制产物 BlobStore。
 *
 * 磁盘布局（相对 workspaceDir）：
 *   .calcite/blobs/
 *   ├── manifest.json                         # 原子写 JSON 血缘与引用计数索引
 *   └── sha256/<prefix2>/<sha256>.<ext>       # 不可变内容寻址二进制实体（相同字节零冗余拷贝）
 *
 * 特性：
 * - `putFile(filePath, meta)` / `putBuffer(buf, meta)` 自动按 SHA-256 去重多 MB 图片/音频/视频；
 * - 完整血缘追踪（`blobHash`, `mimeType`, `sizeBytes`, `ext`, `createdAt`, `refs[]`）；
 * - 引用计数 `gc({ protectedHashes, keepLastNRuns })` 保护固定/活跃哈希与最近 N 次运行，精准回收孤儿二进制；
 * - 全部索引与二进制写盘均走临时文件 + rename 原子替换（含 Windows EBUSY 小步退避）。
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { BlobStorePort, BlobStorePutMeta, BlobStorePutResult } from "@calcite/contract";

export type BlobPutMeta = BlobStorePutMeta;

export interface BlobRef {
  producerNodeUid?: string;
  runId?: string;
  branchId?: string;
  entry?: number;
  sourceName?: string;
  recordedAt: number;
}

export interface BlobLineageRecord {
  blobHash: string;
  mimeType: string;
  sizeBytes: number;
  ext: string;
  /** 工作区相对可移植 URI：`.calcite/blobs/sha256/<prefix2>/<hash>.<ext>` */
  blobUri: string;
  createdAt: number;
  lastReferencedAt: number;
  refs: BlobRef[];
}

export interface BlobPutResult extends BlobStorePutResult {
  lineage: BlobLineageRecord;
}

export interface BlobListFilter {
  /** 精确 MIME 类型或前缀（如 `"image/"`）。 */
  mimeType?: string;
  producerNodeUid?: string;
  runId?: string;
  branchId?: string;
  ext?: string;
}

export interface BlobGcOptions {
  /** 显式受保护的 blobHash 集合（例如 Pinned 槽位 / 活跃图引用），绝不回收。 */
  protectedHashes?: Iterable<string>;
  /**
   * 保留最近 N 次不同 `runId` 的引用；超过窗口的旧 `runId` 引用会被修剪，
   * 引用归零且不在 `protectedHashes` 中的 blob 将被删除。
   */
  keepLastNRuns?: number;
  /** 可选最小存活时长（ms），默认 0。 */
  minAgeMs?: number;
  /** 仅计算待清理列表而不修改磁盘。 */
  dryRun?: boolean;
}

export interface BlobGcReport {
  scannedCount: number;
  keptCount: number;
  deletedHashes: string[];
  reclaimedBytes: number;
  dryRun: boolean;
}

interface BlobManifestFile {
  schemaVersion: 1;
  /** 按最后引用时间升序排列的去重 runId 队列，保证同毫秒内 keepLastNRuns 依然完全确定。 */
  runOrder: string[];
  blobs: Record<string, BlobLineageRecord>;
}

const HASH_RE = /^[0-9a-f]{64}$/;

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/opus": "opus",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "application/x-subrip": "srt",
  "application/json": "json",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
};

const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  flac: "audio/flac",
  opus: "audio/opus",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  srt: "application/x-subrip",
  json: "application/json",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
};

let tmpSeq = 0;

function writeFileAtomic(filePath: string, data: string | Uint8Array): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.${tmpSeq++}.tmp`);
  writeFileSync(tmp, data);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      renameSync(tmp, filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") {
        try {
          rmSync(tmp, { force: true });
        } catch {
          /* ignore */
        }
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
    }
  }
  try {
    rmSync(tmp, { force: true });
  } catch {
    /* ignore */
  }
  throw new Error(`BlobStore 原子写失败：${filePath}`);
}

function sanitizeExt(raw?: string): string {
  if (!raw) return "";
  const cleaned = raw.trim().replace(/^\.+/, "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16);
  return cleaned;
}

function inferExtAndMime(meta?: BlobPutMeta, filePath?: string): { ext: string; mimeType: string } {
  const fromMetaExt = sanitizeExt(meta?.ext);
  const fromFileExt = filePath ? sanitizeExt(extname(filePath)) : "";
  const fromSourceNameExt = meta?.sourceName ? sanitizeExt(extname(meta.sourceName)) : "";
  const rawMime = meta?.mimeType?.trim().toLowerCase() ?? "";
  const fromMimeExt = rawMime ? (MIME_TO_EXT[rawMime] ?? "") : "";

  const ext = fromMetaExt || fromFileExt || fromSourceNameExt || fromMimeExt || "bin";
  const mimeType = rawMime || EXT_TO_MIME[ext] || "application/octet-stream";
  return { ext, mimeType };
}

function normalizeHash(hash: string): string {
  return hash.trim().toLowerCase();
}

function sameRef(a: BlobRef, b: Omit<BlobRef, "recordedAt">): boolean {
  return (
    a.producerNodeUid === b.producerNodeUid &&
    a.runId === b.runId &&
    a.branchId === b.branchId &&
    a.entry === b.entry &&
    a.sourceName === b.sourceName
  );
}

function hasRefIdentity(meta?: BlobPutMeta): boolean {
  if (!meta) return false;
  return Boolean(
    meta.producerNodeUid !== undefined ||
      meta.runId !== undefined ||
      meta.branchId !== undefined ||
      meta.entry !== undefined,
  );
}

export class BlobStore implements BlobStorePort {
  readonly workspaceDir: string;
  readonly blobsRoot: string;
  private readonly sha256Dir: string;
  private readonly manifestPath: string;
  private readonly now: () => number;

  constructor(workspaceDir: string, opts: { now?: () => number } = {}) {
    if (typeof workspaceDir !== "string" || workspaceDir.trim().length === 0) {
      throw new Error("BlobStore 需要非空 workspaceDir");
    }
    this.workspaceDir = resolve(workspaceDir);
    this.blobsRoot = join(this.workspaceDir, ".calcite", "blobs");
    this.sha256Dir = join(this.blobsRoot, "sha256");
    this.manifestPath = join(this.blobsRoot, "manifest.json");
    this.now = opts.now ?? (() => Date.now());
  }

  private loadManifest(): BlobManifestFile {
    if (!existsSync(this.manifestPath)) {
      return { schemaVersion: 1, runOrder: [], blobs: {} };
    }
    const raw = JSON.parse(readFileSync(this.manifestPath, "utf8")) as Partial<BlobManifestFile>;
    if (!raw || typeof raw !== "object" || typeof raw.blobs !== "object" || raw.blobs === null) {
      throw new Error(`BlobStore manifest 损坏：${this.manifestPath}`);
    }
    const runOrder = Array.isArray(raw.runOrder)
      ? raw.runOrder.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    return {
      schemaVersion: 1,
      runOrder,
      blobs: raw.blobs as Record<string, BlobLineageRecord>,
    };
  }

  private saveManifest(manifest: BlobManifestFile): void {
    writeFileAtomic(this.manifestPath, JSON.stringify(manifest, null, 2));
  }

  private blobRelativeUri(hash: string, ext: string): string {
    return `.calcite/blobs/sha256/${hash.slice(0, 2)}/${hash}.${ext}`;
  }

  private blobAbsolutePath(hash: string, ext: string): string {
    return join(this.sha256Dir, hash.slice(0, 2), `${hash}.${ext}`);
  }

  private touchRunOrder(manifest: BlobManifestFile, runId?: string): void {
    if (!runId || !runId.trim()) return;
    const trimmed = runId.trim();
    const idx = manifest.runOrder.indexOf(trimmed);
    if (idx !== -1) manifest.runOrder.splice(idx, 1);
    manifest.runOrder.push(trimmed);
  }

  /** 将二进制 Buffer 按 SHA-256 去重存入 `.calcite/blobs/sha256/<prefix2>/<hash>.<ext>` 并记录血缘。 */
  putBuffer(buf: Uint8Array, meta: BlobPutMeta = {}): BlobPutResult {
    const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    const blobHash = createHash("sha256").update(buffer).digest("hex");
    const inferred = inferExtAndMime(meta);
    const nowTs = this.now();
    const manifest = this.loadManifest();
    const existing = manifest.blobs[blobHash];

    const canonicalExt = existing?.ext || inferred.ext;
    const canonicalMime =
      existing?.mimeType && existing.mimeType !== "application/octet-stream"
        ? existing.mimeType
        : inferred.mimeType;
    const blobPath = this.blobAbsolutePath(blobHash, canonicalExt);
    const blobUri = this.blobRelativeUri(blobHash, canonicalExt);

    const alreadyOnDisk = existsSync(blobPath);
    const deduplicated = Boolean(existing && alreadyOnDisk);

    if (!alreadyOnDisk) {
      writeFileAtomic(blobPath, buffer);
    }

    const record: BlobLineageRecord = existing
      ? {
          ...existing,
          mimeType: canonicalMime,
          sizeBytes: buffer.byteLength,
          ext: canonicalExt,
          blobUri,
          lastReferencedAt: nowTs,
          refs: [...existing.refs],
        }
      : {
          blobHash,
          mimeType: canonicalMime,
          sizeBytes: buffer.byteLength,
          ext: canonicalExt,
          blobUri,
          createdAt: nowTs,
          lastReferencedAt: nowTs,
          refs: [],
        };

    if (hasRefIdentity(meta)) {
      const candidate: Omit<BlobRef, "recordedAt"> = {
        ...(meta.producerNodeUid !== undefined ? { producerNodeUid: meta.producerNodeUid } : {}),
        ...(meta.runId !== undefined ? { runId: meta.runId } : {}),
        ...(meta.branchId !== undefined ? { branchId: meta.branchId } : {}),
        ...(meta.entry !== undefined ? { entry: meta.entry } : {}),
        ...(meta.sourceName !== undefined ? { sourceName: meta.sourceName } : {}),
      };
      const existingRef = record.refs.find((r) => sameRef(r, candidate));
      if (existingRef) {
        existingRef.recordedAt = nowTs;
      } else {
        record.refs.push({ ...candidate, recordedAt: nowTs });
      }
      this.touchRunOrder(manifest, meta.runId);
    }

    manifest.blobs[blobHash] = record;
    this.saveManifest(manifest);

    return {
      blobHash,
      blobPath,
      blobUri,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      ext: record.ext,
      deduplicated,
      lineage: structuredClone(record),
    };
  }

  /** 将本地文件按 SHA-256 去重存入 BlobStore，零重复二进制拷贝。 */
  putFile(filePath: string, meta: BlobPutMeta = {}): BlobPutResult {
    const abs = resolve(filePath);
    if (!existsSync(abs)) {
      throw new Error(`BlobStore.putFile 源文件不存在：${filePath}`);
    }
    const inferred = inferExtAndMime(meta, abs);
    const buf = readFileSync(abs);
    return this.putBuffer(buf, {
      ...meta,
      ext: meta.ext ?? inferred.ext,
      mimeType: meta.mimeType ?? inferred.mimeType,
      sourceName: meta.sourceName ?? basename(abs),
    });
  }

  /** 解析已登记 blob 的绝对磁盘路径（不存在返回 undefined）。 */
  getBlobPath(hash: string): string | undefined {
    const norm = normalizeHash(hash);
    if (!HASH_RE.test(norm)) return undefined;
    const manifest = this.loadManifest();
    const rec = manifest.blobs[norm];
    if (!rec) return undefined;
    const abs = this.blobAbsolutePath(norm, rec.ext);
    return existsSync(abs) ? abs : undefined;
  }

  /** 读取 blob 原始字节；不存在返回 undefined。 */
  readBuffer(hash: string): Buffer | undefined {
    const abs = this.getBlobPath(hash);
    return abs ? readFileSync(abs) : undefined;
  }

  /** 查询单个 blob 的血缘与引用列表。 */
  getLineage(hash: string): BlobLineageRecord | undefined {
    const norm = normalizeHash(hash);
    if (!HASH_RE.test(norm)) return undefined;
    const manifest = this.loadManifest();
    const rec = manifest.blobs[norm];
    return rec ? structuredClone(rec) : undefined;
  }

  /** 列出所有已登记 blob（支持按 MIME 前缀、生产节点、runId、branchId、扩展名过滤）。 */
  listBlobs(filter?: BlobListFilter): BlobLineageRecord[] {
    const manifest = this.loadManifest();
    const mimeFilter = filter?.mimeType?.trim().toLowerCase();
    const extFilter = filter?.ext ? sanitizeExt(filter.ext) : undefined;
    const out: BlobLineageRecord[] = [];

    for (const rec of Object.values(manifest.blobs)) {
      if (mimeFilter) {
        const low = rec.mimeType.toLowerCase();
        if (mimeFilter.endsWith("/") ? !low.startsWith(mimeFilter) : low !== mimeFilter) continue;
      }
      if (extFilter && rec.ext !== extFilter) continue;
      if (filter?.producerNodeUid && !rec.refs.some((r) => r.producerNodeUid === filter.producerNodeUid)) {
        continue;
      }
      if (filter?.runId && !rec.refs.some((r) => r.runId === filter.runId)) {
        continue;
      }
      if (filter?.branchId && !rec.refs.some((r) => r.branchId === filter.branchId)) {
        continue;
      }
      out.push(structuredClone(rec));
    }

    return out.sort((a, b) => a.createdAt - b.createdAt || (a.blobHash < b.blobHash ? -1 : 1));
  }

  /** 显式解除某次 runId 的所有引用（后续调用 `gc()` 将回收引用归零且未受保护的 blob）。 */
  releaseRunRefs(runId: string): number {
    const trimmed = runId.trim();
    if (!trimmed) return 0;
    const manifest = this.loadManifest();
    let removed = 0;
    for (const rec of Object.values(manifest.blobs)) {
      const before = rec.refs.length;
      rec.refs = rec.refs.filter((r) => r.runId !== trimmed);
      removed += before - rec.refs.length;
    }
    manifest.runOrder = manifest.runOrder.filter((id) => id !== trimmed);
    if (removed > 0) this.saveManifest(manifest);
    return removed;
  }

  /**
   * 引用计数垃圾回收：
   * - `protectedHashes` 中的 blob 始终保留（如 Pin 槽位 / 活跃图引用）；
   * - 提供 `keepLastNRuns` 时，仅保留最近 N 次不同 `runId` 的引用（裁剪更旧 runId 的引用）；
   * - 任何未受保护且剩余有效引用数为 0（且满足 `minAgeMs`）的 blob 将从磁盘与索引中删除。
   */
  gc(opts: BlobGcOptions = {}): BlobGcReport {
    const manifest = this.loadManifest();
    const dryRun = opts.dryRun === true;
    const nowTs = this.now();
    const minAgeMs = Math.max(0, opts.minAgeMs ?? 0);

    const protectedSet = new Set<string>();
    for (const h of opts.protectedHashes ?? []) {
      const norm = normalizeHash(h);
      if (HASH_RE.test(norm)) protectedSet.add(norm);
    }

    let keptRunIds: Set<string> | undefined;
    if (opts.keepLastNRuns !== undefined) {
      const n = Math.max(0, Math.floor(opts.keepLastNRuns));
      const allRunIds = [...manifest.runOrder];
      for (const rec of Object.values(manifest.blobs)) {
        for (const ref of rec.refs) {
          if (ref.runId && !allRunIds.includes(ref.runId)) allRunIds.push(ref.runId);
        }
      }
      keptRunIds = new Set(n === 0 ? [] : allRunIds.slice(-n));
    }

    const allHashes = Object.keys(manifest.blobs);
    const deletedHashes: string[] = [];
    let reclaimedBytes = 0;
    let mutated = false;

    for (const hash of allHashes) {
      const rec = manifest.blobs[hash]!;
      const isProtected = protectedSet.has(hash);
      const effectiveRefs =
        keptRunIds !== undefined
          ? rec.refs.filter((r) => !r.runId || keptRunIds!.has(r.runId))
          : rec.refs;

      const tooYoung = minAgeMs > 0 && nowTs - rec.lastReferencedAt < minAgeMs;
      const shouldDelete = !isProtected && !tooYoung && effectiveRefs.length === 0;

      if (shouldDelete) {
        deletedHashes.push(hash);
        reclaimedBytes += rec.sizeBytes;
        if (!dryRun) {
          const abs = this.blobAbsolutePath(hash, rec.ext);
          if (existsSync(abs)) {
            try {
              rmSync(abs, { force: true });
            } catch {
              /* ignore delete race */
            }
          }
          const prefixDir = dirname(abs);
          try {
            if (existsSync(prefixDir) && readdirSync(prefixDir).length === 0) {
              rmSync(prefixDir, { recursive: true, force: true });
            }
          } catch {
            /* ignore */
          }
          delete manifest.blobs[hash];
          mutated = true;
        }
      } else if (!dryRun && keptRunIds !== undefined && effectiveRefs.length !== rec.refs.length) {
        rec.refs = effectiveRefs;
        mutated = true;
      }
    }

    if (!dryRun && keptRunIds !== undefined) {
      const nextOrder = manifest.runOrder.filter((id) => keptRunIds!.has(id));
      if (nextOrder.length !== manifest.runOrder.length) {
        manifest.runOrder = nextOrder;
        mutated = true;
      }
    }

    if (!dryRun && mutated) {
      this.saveManifest(manifest);
    }

    deletedHashes.sort();
    return {
      scannedCount: allHashes.length,
      keptCount: allHashes.length - deletedHashes.length,
      deletedHashes,
      reclaimedBytes,
      dryRun,
    };
  }
}
