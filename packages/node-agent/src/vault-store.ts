/**
 * @calcite/node-agent —— 全局 Obsidian 式多格式记忆知识仓库引擎（GlobalVaultStore）。
 *
 * 特点：
 * - 真实文件落盘于 `~/.calcite/vault/`（可用 Obsidian / VS Code 直接打开）；
 * - 原生四格式：`md` / `csv` / `txt` / `kv`（`.kv.json`），内容与目录结构完全不限；
 * - 完整双链索引（`[[target]]` + 反向链接 + `#tag` + 标题大纲）；
 * - 每次写入/追加/KV更新自动保存修订快照（每文件保留最近 8 版），支持一键回滚；
 * - 每次读取自动累加命中计数，驱动「总览」页的高频排行与动态记录时间线。
 */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, posix, resolve } from "node:path";
import type {
  VaultActivityItem,
  VaultAppendInput,
  VaultBacklinkRef,
  VaultCabinet,
  VaultCabinetInput,
  VaultFileFormat,
  VaultFileMeta,
  VaultFileTier,
  VaultHeading,
  VaultKvDocument,
  VaultKvRecord,
  VaultKvSetInput,
  VaultOutlineResult,
  VaultPort,
  VaultReadResult,
  VaultRevisionSnapshot,
  VaultSearchHit,
  VaultStatsResult,
  VaultTreeResult,
  VaultWriteInput,
} from "@calcite/contract";
import { applyVaultTemplate, getVaultTemplate } from "./knowledge-domain/vault-template-registry.ts";
import {
  TIER_RANK,
  cabinetDetails,
  detectVaultFormat,
  digest,
  escapeCsvCell,
  extractMarkdownInfo,
  formatToExt,
  normalizeTier,
  normalizeVaultFolder,
  normalizeVaultPath,
  parseCsvText,
  parseDiskVaultFile,
  parseKvText,
  serializeCsv,
  serializeKv,
  stripVaultExt,
  tokenizeQuery,
  validateKvWriteJson,
  writeFileAtomic,
  type ParsedDiskVaultFile,
} from "./knowledge-domain/vault-formats.ts";

export {
  detectVaultFormat,
  formatToExt,
  normalizeVaultFolder,
  normalizeVaultPath,
  parseCsvText,
  parseKvText,
  serializeCsv,
  serializeKv,
  stripVaultExt,
};

const META_FILE_NAME = ".vault-meta.json";
const MAX_HISTORY_PER_FILE = 8;
const MAX_RECENT_ACTIVITY = 60;

interface StoredFileMeta {
  fileId?: string;
  digest?: string;
  hits: number;
  lastAccessedAt?: number;
  revision: number;
  tier?: VaultFileTier;
  updatedBy?: string;
  history: VaultRevisionSnapshot[];
}

interface VaultSidecarIndex {
  schemaVersion: 1;
  files: Record<string, StoredFileMeta>;
  cabinets?: VaultCabinet[];
  recentActivity: VaultActivityItem[];
}

interface VaultBuiltIndex {
  folders: string[];
  cabinets: VaultCabinet[];
  metas: VaultFileMeta[];
  byPath: Map<string, VaultFileMeta>;
  contentByPath: Map<string, string>;
  backlinksByPath: Map<string, VaultBacklinkRef[]>;
  outgoingByPath: Map<string, Array<{ raw: string; resolvedPath?: string; resolvedTitle?: string }>>;
  headingsByPath: Map<string, VaultHeading[]>;
}

const vaultWriteChains = new Map<string, Promise<void>>();

export function defaultGlobalVaultDir(): string {
  const envDir = process.env.CALCITE_VAULT_DIR?.trim();
  if (envDir) return resolve(envDir);
  return resolve(homedir(), ".calcite", "vault");
}

/* ── 主存储引擎：GlobalVaultStore ─────────────────────────────────────── */

export class GlobalVaultStore implements VaultPort {
  readonly rootDir: string;
  private readonly metaPath: string;
  private readonly parsedFileCache = new Map<string, ParsedDiskVaultFile>();
  private cachedIndex: { signature: string; value: VaultBuiltIndex } | null = null;
  private mutationEpoch = 0;

  constructor(rootDir?: string) {
    this.rootDir = resolve(rootDir?.trim() || defaultGlobalVaultDir());
    this.metaPath = resolve(this.rootDir, META_FILE_NAME);
    mkdirSync(this.rootDir, { recursive: true });
  }

  /** 按仓库根目录串行化异步写入任务，防止并发异步 read-modify-write 互相覆盖 .vault-meta.json。 */
  async withWriteLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const lockKey = process.platform === "win32" ? this.rootDir.toLowerCase() : this.rootDir;
    const prev = vaultWriteChains.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const next = prev.then(() => gate, () => gate);
    vaultWriteChains.set(lockKey, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (vaultWriteChains.get(lockKey) === next) {
        vaultWriteChains.delete(lockKey);
      }
    }
  }

  private invalidateCache(relPath?: string): void {
    this.mutationEpoch += 1;
    this.cachedIndex = null;
    if (relPath) {
      this.parsedFileCache.delete(relPath);
    }
  }

  private absFor(relPath: string): string {
    const abs = resolve(this.rootDir, ...relPath.split("/"));
    const relCheck = abs.slice(this.rootDir.length);
    if (!abs.startsWith(this.rootDir) || (relCheck.length > 0 && relCheck[0] !== "\\" && relCheck[0] !== "/")) {
      throw new Error(`vault_path_escape: 越界路径 (${relPath})`);
    }
    let parent = this.rootDir;
    for (const segment of relPath.split("/")) {
      parent = resolve(parent, segment);
      if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`仓库路径含链接，请改用仓库内的实际目录（${relPath}）`);
      }
    }
    return abs;
  }

  private loadSidecar(): VaultSidecarIndex {
    if (!existsSync(this.metaPath)) {
      return { schemaVersion: 1, files: {}, recentActivity: [] };
    }
    try {
      const raw = readFileSync(this.absFor(META_FILE_NAME), "utf8");
      const parsed = JSON.parse(raw) as Partial<VaultSidecarIndex>;
      if (
        parsed.schemaVersion !== 1 ||
        !parsed.files ||
        typeof parsed.files !== "object" ||
        Array.isArray(parsed.files) ||
        !Array.isArray(parsed.recentActivity) ||
        (parsed.cabinets !== undefined && !Array.isArray(parsed.cabinets))
      ) {
        throw new Error("格式不匹配");
      }
      const ids = new Set<string>();
      for (const entry of Object.values(parsed.files)) {
        if (
          !Number.isSafeInteger(entry.revision) ||
          entry.revision < 1 ||
          !Array.isArray(entry.history) ||
          (entry.fileId !== undefined && (!entry.fileId || typeof entry.fileId !== "string" || ids.has(entry.fileId)))
        ) {
          throw new Error("文件身份或版本记录无效");
        }
        if (entry.fileId) ids.add(entry.fileId);
      }
      for (const cabinet of parsed.cabinets ?? []) {
        cabinetDetails(cabinet);
        if (
          !cabinet.id ||
          typeof cabinet.id !== "string" ||
          ids.has(cabinet.id) ||
          !cabinet.folder ||
          normalizeVaultFolder(cabinet.folder) !== cabinet.folder
        ) {
          throw new Error("文件柜身份或目录无效");
        }
        ids.add(cabinet.id);
      }
      return parsed as VaultSidecarIndex;
    } catch (cause) {
      throw new Error("知识仓库索引异常，请恢复 .vault-meta.json 后重试", { cause });
    }
  }

  private saveSidecar(index: VaultSidecarIndex): void {
    writeFileAtomic(this.metaPath, `${JSON.stringify(index, null, 2)}\n`);
    this.invalidateCache();
  }

  private scanDiskStats(): {
    folders: string[];
    entries: Array<{
      relPath: string;
      absPath: string;
      format: VaultFileFormat;
      sizeBytes: number;
      mtimeMs: number;
    }>;
  } {
    mkdirSync(this.rootDir, { recursive: true });
    const folders: string[] = [];
    const entries: Array<{
      relPath: string;
      absPath: string;
      format: VaultFileFormat;
      sizeBytes: number;
      mtimeMs: number;
    }> = [];

    const walk = (dirAbs: string, relPrefix: string) => {
      let items;
      try {
        items = readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of items) {
        if (item.name.startsWith(".")) continue;
        const nextRel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
        const nextAbs = resolve(dirAbs, item.name);
        if (item.isDirectory()) {
          folders.push(nextRel);
          walk(nextAbs, nextRel);
        } else if (item.isFile()) {
          const fmt = detectVaultFormat(nextRel);
          if (!fmt) continue;
          try {
            const st = statSync(nextAbs);
            entries.push({
              relPath: nextRel,
              absPath: nextAbs,
              format: fmt,
              sizeBytes: st.size,
              mtimeMs: st.mtimeMs,
            });
          } catch {
            // 忽略并发瞬时不可读文件
          }
        }
      }
    };

    walk(this.rootDir, "");
    folders.sort((a, b) => a.localeCompare(b, "zh-CN"));
    entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    return { folders, entries };
  }

  private computeIndexSignature(
    folders: readonly string[],
    entries: ReadonlyArray<{ relPath: string; mtimeMs: number; sizeBytes: number }>,
  ): string {
    let metaStamp = "none";
    try {
      if (existsSync(this.metaPath)) {
        const st = statSync(this.metaPath);
        metaStamp = `${st.mtimeMs}:${st.size}`;
      }
    } catch {
      metaStamp = "err";
    }
    const fileParts = entries.map((e) => `${e.relPath}:${e.mtimeMs}:${e.sizeBytes}`).join("\0");
    return `${this.mutationEpoch}|${metaStamp}|${folders.join("\0")}|${fileParts}`;
  }

  /** 构建完整元信息与双向链接图（按 (mtimeMs, sizeBytes) 增量缓存 + O(1) 双链哈希表）。 */
  private buildIndex(pin?: { ref: string; revision: number }): VaultBuiltIndex {
    const { folders, entries } = this.scanDiskStats();
    const sig = !pin ? this.computeIndexSignature(folders, entries) : "";
    if (!pin && this.cachedIndex && this.cachedIndex.signature === sig) {
      return this.cachedIndex.value;
    }

    const sidecar = this.loadSidecar();
    let dirty = false;

    const livePaths = new Set(entries.map((e) => e.relPath));
    for (const cachedKey of [...this.parsedFileCache.keys()]) {
      if (!livePaths.has(cachedKey)) this.parsedFileCache.delete(cachedKey);
    }

    const metas: VaultFileMeta[] = [];
    const byPath = new Map<string, VaultFileMeta>();
    const contentByPath = new Map<string, string>();
    const rawLinksByPath = new Map<string, Array<{ raw: string; line: number; snippet: string }>>();
    const headingsByPath = new Map<string, VaultHeading[]>();

    for (const item of entries) {
      let parsed = this.parsedFileCache.get(item.relPath);
      if (
        !parsed ||
        parsed.mtimeMs !== item.mtimeMs ||
        parsed.sizeBytes !== item.sizeBytes ||
        parsed.format !== item.format
      ) {
        let content: string;
        try {
          content = readFileSync(item.absPath, "utf8");
        } catch {
          continue;
        }
        parsed = parseDiskVaultFile(item.relPath, item.format, content, item.mtimeMs, item.sizeBytes);
        this.parsedFileCache.set(item.relPath, parsed);
      }

      let stored = (sidecar.files[item.relPath] ??= { revision: 1, hits: 0, history: [] });
      if (!stored.fileId) {
        stored.fileId = randomUUID();
        dirty = true;
      }
      if (stored.digest !== parsed.digestHex) {
        if (stored.digest) {
          stored.revision++;
          delete stored.updatedBy;
        }
        stored.digest = parsed.digestHex;
        dirty = true;
      }

      let activeParsed = parsed;
      let effectiveMtimeMs = Math.round(item.mtimeMs);
      let effectiveSizeBytes = item.sizeBytes;
      if (
        pin &&
        pin.revision !== stored.revision &&
        (pin.ref === item.relPath || pin.ref === `fileId://${stored.fileId}`)
      ) {
        const snapshot = stored.history.find((s) => s.revision === pin.revision);
        if (!snapshot) throw new Error(`《${item.relPath}》版本 ${pin.revision} 不可用，请重新选择留存版本`);
        activeParsed = parseDiskVaultFile(
          item.relPath,
          item.format,
          snapshot.content,
          snapshot.savedAt,
          snapshot.sizeBytes,
        );
        effectiveMtimeMs = snapshot.savedAt;
        effectiveSizeBytes = snapshot.sizeBytes;
        stored = { ...stored, revision: snapshot.revision };
        if (snapshot.savedBy) stored.updatedBy = snapshot.savedBy;
        else delete stored.updatedBy;
      }

      contentByPath.set(item.relPath, activeParsed.content);
      const name = posix.basename(item.relPath);
      const folder = posix.dirname(item.relPath) === "." ? "" : posix.dirname(item.relPath);
      if (item.format === "md") {
        headingsByPath.set(item.relPath, activeParsed.headings);
      }
      rawLinksByPath.set(item.relPath, activeParsed.rawLinks);

      const meta: VaultFileMeta = {
        ...(stored.fileId ? { fileId: stored.fileId } : {}),
        path: item.relPath,
        name,
        folder,
        format: item.format,
        scope: "global",
        tier: normalizeTier(stored?.tier),
        title: activeParsed.title,
        summary: activeParsed.summary,
        tags: [...activeParsed.tags],
        links: [...new Set(activeParsed.rawLinks.map((l) => l.raw))],
        backlinkCount: 0,
        sizeBytes: effectiveSizeBytes,
        hits: stored?.hits ?? 0,
        revision: stored?.revision ?? 1,
        updatedAt: effectiveMtimeMs,
        ...(stored?.updatedBy ? { updatedBy: stored.updatedBy } : {}),
      };
      metas.push(meta);
      byPath.set(item.relPath, meta);
    }

    if (dirty) this.saveSidecar(sidecar);

    // O(1) 双链目标哈希查找表（保持与原顺序一致的精确优先级）
    const byFileId = new Map<string, VaultFileMeta>();
    const byPathLower = new Map<string, VaultFileMeta>();
    const byNoExtPathLower = new Map<string, VaultFileMeta>();
    const byNoExtNameLower = new Map<string, VaultFileMeta>();
    const byTitleLower = new Map<string, VaultFileMeta>();
    for (const m of metas) {
      if (m.fileId) byFileId.set(`fileId://${m.fileId}`, m);
      const pLow = m.path.toLowerCase();
      if (!byPathLower.has(pLow)) byPathLower.set(pLow, m);
      const noExtPath = stripVaultExt(m.path).toLowerCase();
      if (!byNoExtPathLower.has(noExtPath)) byNoExtPathLower.set(noExtPath, m);
      const noExtName = stripVaultExt(m.name).toLowerCase();
      if (!byNoExtNameLower.has(noExtName)) byNoExtNameLower.set(noExtName, m);
      const titleLow = m.title.toLowerCase();
      if (!byTitleLower.has(titleLow)) byTitleLower.set(titleLow, m);
    }

    const resolveTarget = (raw: string): VaultFileMeta | undefined => {
      const q = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
      if (q.startsWith("fileId://")) return byFileId.get(q);
      const exact = byPath.get(q);
      if (exact) return exact;
      const qLow = q.toLowerCase();
      return (
        byPathLower.get(qLow) ??
        byNoExtPathLower.get(qLow) ??
        byNoExtNameLower.get(qLow) ??
        byTitleLower.get(qLow)
      );
    };

    const backlinksByPath = new Map<string, VaultBacklinkRef[]>();
    const outgoingByPath = new Map<string, Array<{ raw: string; resolvedPath?: string; resolvedTitle?: string }>>();

    for (const meta of metas) {
      const rawLinks = rawLinksByPath.get(meta.path) ?? [];
      const outgoing: Array<{ raw: string; resolvedPath?: string; resolvedTitle?: string }> = [];
      const seenOut = new Set<string>();
      for (const link of rawLinks) {
        const target = resolveTarget(link.raw);
        if (!seenOut.has(link.raw)) {
          seenOut.add(link.raw);
          outgoing.push({
            raw: link.raw,
            ...(target ? { resolvedPath: target.path, resolvedTitle: target.title } : {}),
          });
        }
        if (target && target.path !== meta.path) {
          const list = backlinksByPath.get(target.path) ?? [];
          list.push({
            sourcePath: meta.path,
            sourceTitle: meta.title,
            snippet: link.snippet,
            line: link.line,
          });
          backlinksByPath.set(target.path, list);
        }
      }
      outgoingByPath.set(meta.path, outgoing);
    }

    for (const meta of metas) {
      meta.backlinkCount = backlinksByPath.get(meta.path)?.length ?? 0;
    }

    metas.sort(
      (a, b) =>
        TIER_RANK[a.tier] - TIER_RANK[b.tier] ||
        a.path.localeCompare(b.path, "zh-CN"),
    );

    const cabinets = (sidecar.cabinets ?? []).filter((cabinet) => folders.includes(cabinet.folder));
    const built: VaultBuiltIndex = {
      folders,
      cabinets,
      metas,
      byPath,
      contentByPath,
      backlinksByPath,
      outgoingByPath,
      headingsByPath,
    };
    if (!pin) {
      const finalSig = dirty ? this.computeIndexSignature(folders, entries) : sig;
      this.cachedIndex = { signature: finalSig, value: built };
    }
    return built;
  }

  listTree(opts?: {
    folder?: string;
    format?: VaultFileFormat;
    tier?: VaultFileTier;
    tag?: string;
    query?: string;
  }): VaultTreeResult {
    const idx = this.buildIndex();
    const formatCounts: Record<VaultFileFormat, number> = { md: 0, csv: 0, txt: 0, kv: 0 };
    const tagCounts = new Map<string, number>();

    for (const m of idx.metas) {
      formatCounts[m.format] += 1;
      for (const t of m.tags) {
        tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
      }
    }

    const folderFilter = opts?.folder ? normalizeVaultFolder(opts.folder) : "";
    const tagFilter = opts?.tag?.trim().toLowerCase() ?? "";
    const qLow = opts?.query?.trim().toLowerCase() ?? "";

    const files = idx.metas.filter((m) => {
      if (opts?.format && m.format !== opts.format) return false;
      if (opts?.tier && m.tier !== opts.tier) return false;
      if (folderFilter && m.folder !== folderFilter && !m.folder.startsWith(`${folderFilter}/`)) return false;
      if (tagFilter && !m.tags.some((t) => t.toLowerCase() === tagFilter)) return false;
      if (qLow) {
        const hay = `${m.path} ${m.title} ${m.summary} ${m.tags.join(" ")}`.toLowerCase();
        if (!hay.includes(qLow)) return false;
      }
      return true;
    });

    const allTags = [...tagCounts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "zh-CN"));

    return {
      rootDir: this.rootDir,
      folders: idx.folders,
      cabinets: idx.cabinets,
      files,
      allTags,
      totalFiles: idx.metas.length,
      formatCounts,
    };
  }

  outline(rawPath: string): VaultOutlineResult | null {
    const idx = this.buildIndex();
    const meta = rawPath.startsWith("fileId://")
      ? idx.metas.find((m) => rawPath === `fileId://${m.fileId}`)
      : idx.byPath.get(normalizeVaultPath(rawPath));
    if (!meta) return null;
    const rel = meta.path;
    const content = idx.contentByPath.get(rel) ?? "";
    const base: VaultOutlineResult = {
      meta,
      outgoingLinks: idx.outgoingByPath.get(rel) ?? [],
      backlinks: idx.backlinksByPath.get(rel) ?? [],
    };
    if (meta.format === "md") {
      base.headings = idx.headingsByPath.get(rel) ?? [];
    } else if (meta.format === "csv") {
      const parsed = parseCsvText(content);
      base.csvHeaders = parsed.headers;
      base.csvRowCount = parsed.rows.length;
      base.csvPreviewRows = parsed.rows.slice(0, 3);
    } else if (meta.format === "kv") {
      const kv = parseKvText(content);
      base.kvKeys = Object.entries(kv.entries).map(([key, rec]) => {
        const val = rec.value;
        const type = Array.isArray(val) ? "array" : typeof val;
        const preview = (typeof val === "string" ? val : JSON.stringify(val)).slice(0, 80);
        return { key, type, ...(rec.note ? { note: rec.note } : {}), preview };
      });
    } else {
      const lines = content.split(/\r?\n/);
      base.lineCount = lines.length;
      base.previewLines = lines.slice(0, 8);
    }
    return base;
  }

  read(
    rawPath: string,
    opts?: {
      revision?: number;
      startLine?: number;
      endLine?: number;
      section?: string;
      keys?: string[];
      recordHit?: boolean;
    },
  ): VaultReadResult | null {
    const revision = opts?.revision;
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) {
      throw new Error("请选择正整数版本号");
    }
    const ref = rawPath.startsWith("fileId://") ? rawPath : normalizeVaultPath(rawPath);
    const idx = this.buildIndex(revision === undefined ? undefined : { ref, revision });
    const meta = ref.startsWith("fileId://")
      ? idx.metas.find((m) => ref === `fileId://${m.fileId}`)
      : idx.byPath.get(ref);
    if (!meta) return null;
    const rel = meta.path;
    const rawContent = idx.contentByPath.get(rel) ?? "";

    if (opts?.recordHit !== false) {
      const sidecar = this.loadSidecar();
      const prev = sidecar.files[rel] ?? { hits: 0, revision: 1, history: [] };
      prev.hits += 1;
      prev.lastAccessedAt = Date.now();
      sidecar.files[rel] = prev;
      this.saveSidecar(sidecar);
      meta.hits = prev.hits;
    }

    let content = rawContent;
    let sliced: VaultReadResult["sliced"] | undefined;
    let csv: VaultReadResult["csv"] | undefined;
    let kv: VaultReadResult["kv"] | undefined;

    if (meta.format === "csv") {
      csv = parseCsvText(rawContent);
    } else if (meta.format === "kv") {
      const fullKv = parseKvText(rawContent);
      if (opts?.keys && opts.keys.length > 0) {
        const want = new Set(opts.keys);
        const filtered: Record<string, VaultKvRecord> = {};
        for (const [k, v] of Object.entries(fullKv.entries)) {
          if (want.has(k)) filtered[k] = v;
        }
        kv = { schemaVersion: 1, ...(fullKv.description ? { description: fullKv.description } : {}), entries: filtered };
        content = serializeKv(kv);
      } else {
        kv = fullKv;
      }
    }

    if (meta.format === "md" && opts?.section?.trim()) {
      const wantSec = opts.section.trim().toLowerCase();
      const headings = idx.headingsByPath.get(rel) ?? [];
      const lines = rawContent.split(/\r?\n/);
      const matchedIdx = headings.findIndex((h) => h.text.toLowerCase().includes(wantSec));
      if (matchedIdx >= 0) {
        const startH = headings[matchedIdx]!;
        let endLine = lines.length;
        for (let j = matchedIdx + 1; j < headings.length; j += 1) {
          if (headings[j]!.level <= startH.level) {
            endLine = headings[j]!.line - 1;
            break;
          }
        }
        content = lines.slice(startH.line - 1, endLine).join("\n");
        sliced = { startLine: startH.line, endLine, totalLines: lines.length };
      }
    } else if (opts?.startLine !== undefined || opts?.endLine !== undefined) {
      const lines = rawContent.split(/\r?\n/);
      const s = Math.max(1, Math.floor(opts.startLine ?? 1));
      const e = Math.min(lines.length, Math.floor(opts.endLine ?? lines.length));
      content = lines.slice(s - 1, e).join("\n");
      sliced = { startLine: s, endLine: e, totalLines: lines.length };
    }

    return {
      meta,
      content,
      ...(sliced ? { sliced } : {}),
      ...(csv ? { csv } : {}),
      ...(kv ? { kv } : {}),
      outgoingLinks: idx.outgoingByPath.get(rel) ?? [],
      backlinks: idx.backlinksByPath.get(rel) ?? [],
    };
  }

  search(
    query: string,
    opts?: { folder?: string; format?: VaultFileFormat; tier?: VaultFileTier; tag?: string; limit?: number },
  ): VaultSearchHit[] {
    const tokens = tokenizeQuery(query);
    if (tokens.length === 0) return [];
    const idx = this.buildIndex();
    const folderFilter = opts?.folder ? normalizeVaultFolder(opts.folder) : "";
    const tagFilter = opts?.tag?.trim().toLowerCase() ?? "";
    const limit = Math.max(1, Math.min(opts?.limit ?? 20, 80));

    const results: VaultSearchHit[] = [];

    for (const meta of idx.metas) {
      if (opts?.format && meta.format !== opts.format) continue;
      if (opts?.tier && meta.tier !== opts.tier) continue;
      if (folderFilter && meta.folder !== folderFilter && !meta.folder.startsWith(`${folderFilter}/`)) continue;
      if (tagFilter && !meta.tags.some((t) => t.toLowerCase() === tagFilter)) continue;

      const content = idx.contentByPath.get(meta.path) ?? "";
      const pathLow = meta.path.toLowerCase();
      const titleLow = meta.title.toLowerCase();
      const tagsLow = meta.tags.join(" ").toLowerCase();
      const contentLow = content.toLowerCase();

      let score = 0;
      for (const tok of tokens) {
        if (titleLow.includes(tok)) score += 6;
        if (pathLow.includes(tok)) score += 4;
        if (tagsLow.includes(tok)) score += 5;
        if (contentLow.includes(tok)) score += 2;
      }
      if (score === 0) continue;

      let snippet = meta.summary;
      let matchedLine: number | undefined;
      let matchedKey: string | undefined;

      if (meta.format === "kv") {
        const kv = parseKvText(content);
        for (const [k, rec] of Object.entries(kv.entries)) {
          const hay = `${k} ${rec.note ?? ""} ${JSON.stringify(rec.value)}`.toLowerCase();
          if (tokens.some((t) => hay.includes(t))) {
            matchedKey = k;
            snippet = `${k} = ${(typeof rec.value === "string" ? rec.value : JSON.stringify(rec.value)).slice(0, 100)}${rec.note ? ` (${rec.note})` : ""}`;
            score += 3;
            break;
          }
        }
      } else {
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          const low = lines[i]!.toLowerCase();
          if (tokens.some((t) => low.includes(t))) {
            matchedLine = i + 1;
            snippet = lines[i]!.trim().slice(0, 160);
            break;
          }
        }
      }

      results.push({
        path: meta.path,
        ...(meta.fileId ? { fileId: meta.fileId } : {}),
        revision: meta.revision,
        title: meta.title,
        folder: meta.folder,
        format: meta.format,
        scope: "global",
        score,
        hits: meta.hits,
        tags: meta.tags,
        snippet: snippet || meta.title,
        ...(matchedLine !== undefined ? { matchedLine } : {}),
        ...(matchedKey !== undefined ? { matchedKey } : {}),
        updatedAt: meta.updatedAt,
      });
    }

    results.sort((a, b) => b.score - a.score || b.hits - a.hits || b.updatedAt - a.updatedAt);
    return results.slice(0, limit);
  }

  private commitContent(
    relPath: string,
    prevContent: string | null,
    nextContent: string,
    action: VaultActivityItem["action"],
    format: VaultFileFormat,
    updatedBy?: string,
    note?: string,
  ): number {
    const sidecar = this.loadSidecar();
    const now = Date.now();
    const prev: StoredFileMeta =
      prevContent === null
        ? { hits: 0, revision: 0, history: [] }
        : (sidecar.files[relPath] ?? { hits: 0, revision: 1, history: [] });
    if (prevContent !== null && prev.digest && prev.digest !== digest(prevContent)) {
      prev.revision++;
      delete prev.updatedBy;
    }
    prev.fileId ??= randomUUID();
    prev.digest = digest(nextContent);
    if (prevContent !== null && prev.revision > 0) {
      prev.history.unshift({
        revision: prev.revision,
        savedAt: prev.lastAccessedAt ?? now,
        ...(prev.updatedBy ? { savedBy: prev.updatedBy } : {}),
        sizeBytes: Buffer.byteLength(prevContent, "utf8"),
        content: prevContent,
      });
      if (prev.history.length > MAX_HISTORY_PER_FILE) {
        prev.history = prev.history.slice(0, MAX_HISTORY_PER_FILE);
      }
    }
    prev.revision = (prev.revision || 0) + 1;
    prev.lastAccessedAt = now;
    if (updatedBy) prev.updatedBy = updatedBy;
    sidecar.files[relPath] = prev;

    const title = stripVaultExt(posix.basename(relPath));
    sidecar.recentActivity.unshift({
      id: `act_${randomUUID().slice(0, 8)}`,
      action,
      path: relPath,
      title,
      format,
      ...(updatedBy ? { by: updatedBy } : {}),
      at: now,
      revision: prev.revision,
      ...(note ? { note } : {}),
    });
    if (sidecar.recentActivity.length > MAX_RECENT_ACTIVITY) {
      sidecar.recentActivity = sidecar.recentActivity.slice(0, MAX_RECENT_ACTIVITY);
    }
    writeFileAtomic(this.absFor(relPath), nextContent);
    this.invalidateCache(relPath);
    this.saveSidecar(sidecar);
    return prev.revision;
  }

  write(input: VaultWriteInput): { meta: VaultFileMeta; created: boolean } {
    const rel = normalizeVaultPath(input.path, input.format);
    const fmt = detectVaultFormat(rel) ?? "md";
    const abs = this.absFor(rel);
    const existed = existsSync(abs);
    const prevContent = existed ? readFileSync(abs, "utf8") : null;

    let finalContent = String(input.content ?? "");
    if (fmt === "kv") {
      validateKvWriteJson(finalContent);
      finalContent = serializeKv(parseKvText(finalContent));
    }

    this.commitContent(rel, prevContent, finalContent, "write", fmt, input.updatedBy, input.summary);
    if (input.tier) {
      const sidecar = this.loadSidecar();
      if (sidecar.files[rel]) {
        sidecar.files[rel]!.tier = normalizeTier(input.tier);
        this.saveSidecar(sidecar);
      }
    }

    const meta = this.buildIndex().byPath.get(rel)!;
    return { meta, created: !existed };
  }

  setTier(rawPath: string, tier: VaultFileTier, updatedBy?: string): { meta: VaultFileMeta } | null {
    const rel = normalizeVaultPath(rawPath);
    if (!existsSync(this.absFor(rel))) return null;
    const sidecar = this.loadSidecar();
    const prev = sidecar.files[rel] ?? { hits: 0, revision: 1, history: [] };
    prev.tier = normalizeTier(tier);
    if (updatedBy) prev.updatedBy = updatedBy;
    sidecar.files[rel] = prev;
    this.saveSidecar(sidecar);
    const meta = this.buildIndex().byPath.get(rel);
    return meta ? { meta } : null;
  }

  append(input: VaultAppendInput): { meta: VaultFileMeta; created: boolean } {
    const inferredFmt: VaultFileFormat = input.csvRow ? "csv" : (detectVaultFormat(input.path) ?? "md");
    const rel = normalizeVaultPath(input.path, inferredFmt);
    const fmt = detectVaultFormat(rel) ?? inferredFmt;
    const abs = this.absFor(rel);
    const existed = existsSync(abs);
    const prevContent = existed ? readFileSync(abs, "utf8") : "";

    let nextContent = prevContent;
    if (fmt === "csv") {
      if (input.csvRow && input.csvRow.length > 0) {
        const line = input.csvRow.map(escapeCsvCell).join(",");
        nextContent = prevContent.trimEnd() ? `${prevContent.trimEnd()}\n${line}\n` : `${line}\n`;
      } else if (input.text?.trim()) {
        nextContent = prevContent.trimEnd() ? `${prevContent.trimEnd()}\n${input.text.trim()}\n` : `${input.text.trim()}\n`;
      }
    } else if (fmt === "md" && input.section?.trim()) {
      const secTitle = input.section.trim();
      const addition = (input.text ?? "").trim();
      const lines = prevContent ? prevContent.split(/\r?\n/) : [];
      const secIdx = lines.findIndex((l) => {
        const hm = l.match(/^(#{1,6})\s+(.+?)\s*$/);
        return hm && hm[2]!.trim().toLowerCase() === secTitle.toLowerCase();
      });
      if (secIdx >= 0) {
        const level = lines[secIdx]!.match(/^(#{1,6})/)![1]!.length;
        let insertAt = lines.length;
        for (let i = secIdx + 1; i < lines.length; i += 1) {
          const hm = lines[i]!.match(/^(#{1,6})\s+/);
          if (hm && hm[1]!.length <= level) {
            insertAt = i;
            break;
          }
        }
        lines.splice(insertAt, 0, addition, "");
        nextContent = `${lines.join("\n").trimEnd()}\n`;
      } else {
        const prefix = prevContent.trimEnd() ? `${prevContent.trimEnd()}\n\n` : "";
        nextContent = `${prefix}## ${secTitle}\n\n${addition}\n`;
      }
    } else {
      const addition = (input.text ?? "").trimEnd();
      const sep = fmt === "md" ? "\n\n" : "\n";
      nextContent = prevContent.trimEnd() ? `${prevContent.trimEnd()}${sep}${addition}\n` : `${addition}\n`;
    }

    this.commitContent(rel, existed ? prevContent : null, nextContent, "append", fmt, input.updatedBy, input.section);

    const meta = this.buildIndex().byPath.get(rel)!;
    return { meta, created: !existed };
  }

  kvSet(input: VaultKvSetInput): { meta: VaultFileMeta; created: boolean; kv: VaultKvDocument } {
    const rel = normalizeVaultPath(input.path, "kv");
    const abs = this.absFor(rel);
    const existed = existsSync(abs);
    const prevContent = existed ? readFileSync(abs, "utf8") : null;
    const doc = prevContent ? parseKvText(prevContent) : { schemaVersion: 1 as const, entries: {} };
    if (input.description !== undefined) doc.description = input.description;

    const now = Date.now();
    const touchedKeys: string[] = [];
    for (const [k, rawVal] of Object.entries(input.entries ?? {})) {
      const cleanKey = k.trim();
      if (!cleanKey) continue;
      touchedKeys.push(cleanKey);
      if (rawVal === null) {
        delete doc.entries[cleanKey];
        continue;
      }
      if (typeof rawVal === "object" && !Array.isArray(rawVal) && "value" in rawVal) {
        doc.entries[cleanKey] = {
          value: rawVal.value,
          ...(rawVal.note ? { note: rawVal.note } : {}),
          ...(rawVal.tags ? { tags: rawVal.tags } : {}),
          updatedAt: now,
          ...(input.updatedBy ? { updatedBy: input.updatedBy } : {}),
        };
      } else {
        const prevRec = doc.entries[cleanKey];
        doc.entries[cleanKey] = {
          ...(prevRec?.note ? { note: prevRec.note } : {}),
          ...(prevRec?.tags ? { tags: prevRec.tags } : {}),
          value: rawVal,
          updatedAt: now,
          ...(input.updatedBy ? { updatedBy: input.updatedBy } : {}),
        };
      }
    }

    this.commitContent(
      rel,
      prevContent,
      serializeKv(doc),
      "kv_set",
      "kv",
      input.updatedBy,
      touchedKeys.slice(0, 4).join(", "),
    );

    const meta = this.buildIndex().byPath.get(rel)!;
    return { meta, created: !existed, kv: doc };
  }

  mkdir(
    folderPath: string,
    input?: VaultCabinetInput,
    template?: "headquarters" | "jurisdiction",
  ): ReturnType<VaultPort["mkdir"]> {
    const folder = normalizeVaultFolder(folderPath);
    if (!folder) throw new Error("vault_invalid_folder: 目录名不能为空");
    if (template !== undefined) {
      if (!input || !getVaultTemplate(template)) {
        throw new Error("请为文件柜选择有效的档案模板");
      }
      return {
        ok: true,
        ...applyVaultTemplate(this, {
          ...cabinetDetails(input),
          folder,
          templateId: template,
          seedDefaultDocs: true,
        }),
      };
    }
    const abs = this.absFor(folder);
    if (input === undefined) {
      mkdirSync(abs, { recursive: true });
      this.invalidateCache();
      return { ok: true, folder };
    }
    const details = cabinetDetails(input);
    const sidecar = this.loadSidecar();
    const cabinets = (sidecar.cabinets ??= []);
    const previous = cabinets.find(
      (c) =>
        c.folder === folder ||
        (process.platform === "win32" && c.folder.toLowerCase() === folder.toLowerCase()),
    );
    if (previous) {
      if (
        previous.title !== details.title ||
        previous.category !== details.category ||
        previous.graphId !== details.graphId ||
        previous.summary !== details.summary
      ) {
        throw new Error(`目录已登记为文件柜「${previous.title}」，请重新选择目录`);
      }
      mkdirSync(abs, { recursive: true });
      return { ok: true, folder: previous.folder, cabinet: previous };
    }
    mkdirSync(abs, { recursive: true });
    const cabinet = { id: randomUUID(), folder, ...details };
    cabinets.push(cabinet);
    this.saveSidecar(sidecar);
    return { ok: true, folder, cabinet };
  }

  move(fromPath: string, toPath: string, updatedBy?: string): { meta: VaultFileMeta } {
    const fromRel = normalizeVaultPath(fromPath);
    const fromFmt = detectVaultFormat(fromRel) ?? "md";
    const toRel = normalizeVaultPath(toPath, fromFmt);
    const fromAbs = this.absFor(fromRel);
    const toAbs = this.absFor(toRel);
    if (!existsSync(fromAbs) || !statSync(fromAbs).isFile()) {
      throw new Error(`vault_not_found: ${fromRel}`);
    }
    if (existsSync(toAbs)) throw new Error(`目标文件已存在，请更换名称（${toRel}）`);
    const sidecar = this.loadSidecar();
    mkdirSync(dirname(toAbs), { recursive: true });
    renameSync(fromAbs, toAbs);
    this.parsedFileCache.delete(fromRel);
    this.parsedFileCache.delete(toRel);

    if (sidecar.files[fromRel]) {
      sidecar.files[toRel] = sidecar.files[fromRel]!;
      delete sidecar.files[fromRel];
    } else delete sidecar.files[toRel];
    sidecar.recentActivity.unshift({
      id: `act_${randomUUID().slice(0, 8)}`,
      action: "move",
      path: toRel,
      title: stripVaultExt(posix.basename(toRel)),
      format: detectVaultFormat(toRel) ?? fromFmt,
      ...(updatedBy ? { by: updatedBy } : {}),
      at: Date.now(),
      revision: sidecar.files[toRel]?.revision ?? 1,
      note: `${fromRel} → ${toRel}`,
    });
    if (sidecar.recentActivity.length > MAX_RECENT_ACTIVITY) {
      sidecar.recentActivity = sidecar.recentActivity.slice(0, MAX_RECENT_ACTIVITY);
    }
    this.saveSidecar(sidecar);

    const meta = this.buildIndex().byPath.get(toRel)!;
    return { meta };
  }

  delete(rawPath: string): boolean {
    const rel = normalizeVaultPath(rawPath);
    const abs = this.absFor(rel);
    if (!existsSync(abs)) return false;
    const sidecar = this.loadSidecar();
    rmSync(abs, { force: true });
    this.parsedFileCache.delete(rel);
    delete sidecar.files[rel];
    this.saveSidecar(sidecar);
    return true;
  }

  history(rawPath: string): VaultRevisionSnapshot[] {
    const sidecar = this.loadSidecar();
    if (rawPath.startsWith("fileId://")) {
      return Object.values(sidecar.files).find((m) => m.fileId && rawPath === `fileId://${m.fileId}`)?.history ?? [];
    }
    const rel = normalizeVaultPath(rawPath);
    return sidecar.files[rel]?.history ?? [];
  }

  rollback(rawPath: string, revision: number, updatedBy?: string): { meta: VaultFileMeta } | null {
    const rel = normalizeVaultPath(rawPath);
    const abs = this.absFor(rel);
    const sidecar = this.loadSidecar();
    const stored = sidecar.files[rel];
    const snap = stored?.history.find((h) => h.revision === revision);
    if (!snap) return null;
    const prevContent = existsSync(abs) ? readFileSync(abs, "utf8") : null;
    const fmt = detectVaultFormat(rel) ?? "md";
    this.commitContent(rel, prevContent, snap.content, "rollback", fmt, updatedBy, `回滚至 rev ${revision}`);
    const meta = this.buildIndex().byPath.get(rel)!;
    return { meta };
  }

  stats(limit = 12): VaultStatsResult {
    const idx = this.buildIndex();
    const sidecar = this.loadSidecar();
    const formatCounts: Record<VaultFileFormat, number> = { md: 0, csv: 0, txt: 0, kv: 0 };
    let totalHits = 0;
    for (const m of idx.metas) {
      formatCounts[m.format] += 1;
      totalHits += m.hits;
    }
    const topAccessed = [...idx.metas]
      .sort((a, b) => b.hits - a.hits || b.backlinkCount - a.backlinkCount || b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, Math.min(limit, 50)));

    return {
      rootDir: this.rootDir,
      totalFiles: idx.metas.length,
      totalHits,
      formatCounts,
      topAccessed,
      recentActivity: sidecar.recentActivity.slice(0, 20),
    };
  }
}

let sharedVault: GlobalVaultStore | undefined;

export function getSharedGlobalVault(rootDir?: string): GlobalVaultStore {
  if (rootDir?.trim()) return new GlobalVaultStore(rootDir);
  if (!sharedVault) sharedVault = new GlobalVaultStore();
  return sharedVault;
}
