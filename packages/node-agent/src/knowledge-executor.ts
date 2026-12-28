/**
 * @calcite/node-agent v2 —— KnowledgeNodeExecutor（知识检索 / 记忆仓库 / 错题本 / 环境目录容器执行器）。
 *
 * 对应一等节点大类 `knowledge`：
 * - 资料检索与记忆沿用工作区配置；知识库和文件柜只从馆藏端口读取。
 * - 安全围栏：只读 `PathSandbox` 校验 `sourceDirs`（支持 `mount://` 与 `allowedReadFiles`），
 *   `assertSpecCarrierPath` 校验 `storagePath` 的原子读写（严格拦截 `.git` / `agentDir` / 非法 `.calcite` 路径）。
 */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import type {
  CompiledNodePlan,
  KnowledgeEntry,
  KnowledgeLibraryPort,
  KnowledgeNodeConfig,
  NodeExecutorV2,
  NodeMountGrant,
  NodeRequestV2,
  NodeResultV2,
  VaultPort,
} from "@calcite/contract";
import { lookupLibrary } from "./library-lookup.ts";
import {
  collectWiredAttachmentReadPaths,
  PathSandbox,
  SandboxAccessError,
  type SandboxMount,
} from "./path-sandbox.ts";

export interface KnowledgeExecutorOptions {
  agentDir?: string;
  /** W30：当前运行分支 / 会话线程 ID（用于 scopeMode === "thread_state" 隔离存储）。 */
  branchId?: string;
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
  resolveMountGrants?: (grants: readonly (NodeMountGrant | string)[] | undefined) => SandboxMount[];
  knowledgeLibrary?: KnowledgeLibraryPort;
  vault?: VaultPort;
}

const MAX_SCAN_DEPTH = 3;
const MAX_SCAN_FILES = 100;
const MAX_FILE_BYTES = 64 * 1024;
const SKIP_DIR_NAMES = new Set([".git", ".calcite", "node_modules"]);
const TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".csv",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".html",
  ".css",
  ".xml",
  ".sql",
  ".sh",
]);

function sanitizeFilenameId(uid: string): string {
  const cleaned = uid.replace(/[^A-Za-z0-9._-]/g, "_").replace(/[. ]+$/, "");
  return cleaned || "knowledge";
}

function tokenizeQuery(text: string): string[] {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  // 英文/数字词元
  for (const m of lower.matchAll(/[a-z0-9_.-]{2,}/g)) {
    tokens.add(m[0]);
  }
  // 中文连续段切分：整段 + 2-gram + 单字（兼顾精确词与短查询）
  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seg = m[0];
    if (seg.length <= 6) tokens.add(seg);
    for (let i = 0; i < seg.length; i += 1) {
      if (i + 2 <= seg.length) tokens.add(seg.slice(i, i + 2));
      if (seg.length <= 4) tokens.add(seg[i]!);
    }
  }
  return [...tokens];
}

function scoreEntry(entry: KnowledgeEntry, tokens: readonly string[]): number {
  if (tokens.length === 0) return 0;
  const titleLow = entry.title.toLowerCase();
  const tagsLow = (entry.tags ?? []).join(" ").toLowerCase();
  const avoidLow = (entry.avoidRule ?? "").toLowerCase();
  const contentLow = entry.content.toLowerCase();
  let score = 0;
  for (const tok of tokens) {
    if (titleLow.includes(tok)) score += 3;
    if (tagsLow.includes(tok)) score += 3;
    if (avoidLow.includes(tok)) score += 2;
    if (contentLow.includes(tok)) score += 1;
  }
  return score;
}

function loadPersistedEntries(storageAbsPath: string): KnowledgeEntry[] {
  if (!existsSync(storageAbsPath)) return [];
  try {
    const raw = readFileSync(storageAbsPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const arr = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)
        ? (parsed as { entries: unknown[] }).entries
        : [];
    return arr.filter(
      (item): item is KnowledgeEntry =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as KnowledgeEntry).id === "string" &&
        typeof (item as KnowledgeEntry).content === "string",
    );
  } catch {
    return [];
  }
}

function atomicWriteEntries(storageAbsPath: string, entries: readonly KnowledgeEntry[]): void {
  mkdirSync(dirname(storageAbsPath), { recursive: true });
  const tmpPath = `${storageAbsPath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 6)}`;
  const payload = JSON.stringify({ schemaVersion: 1, entries }, null, 2);
  writeFileSync(tmpPath, payload, "utf8");
  renameSync(tmpPath, storageAbsPath);
}

function buildEntryFromInput(input: string, storeKind: KnowledgeNodeConfig["storeKind"]): KnowledgeEntry {
  const trimmed = input.trim();
  const now = Date.now();
  const id = `ke-${now.toString(36)}-${randomUUID().slice(0, 6)}`;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const content = typeof parsed.content === "string" ? parsed.content : trimmed;
      const title =
        typeof parsed.title === "string" && parsed.title.trim()
          ? parsed.title.trim()
          : content.split(/\r?\n/)[0]?.replace(/^#+\s*/, "").trim().slice(0, 80) || "记录";
      const avoidRule =
        typeof parsed.avoidRule === "string" && parsed.avoidRule.trim()
          ? parsed.avoidRule.trim()
          : storeKind === "mistake_book"
            ? title
            : undefined;
      const tags = Array.isArray(parsed.tags)
        ? parsed.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        : undefined;
      return {
        id: typeof parsed.id === "string" && parsed.id.trim() ? parsed.id.trim() : id,
        title,
        content,
        ...(tags && tags.length > 0 ? { tags } : {}),
        ...(avoidRule !== undefined ? { avoidRule } : {}),
        updatedAt: now,
      };
    }
  } catch {
    /* 普通文本输入 */
  }
  const firstLine = trimmed.split(/\r?\n/)[0]?.replace(/^#+\s*/, "").trim() ?? "";
  const title = firstLine.slice(0, 80) || (storeKind === "mistake_book" ? "错题记录" : "记忆条目");
  let avoidRule: string | undefined;
  if (storeKind === "mistake_book") {
    const match = trimmed.match(/^(?:避坑规则|避坑|规则|avoid(?:Rule)?)\s*[:：]\s*(.+)$/im);
    avoidRule = match?.[1]?.trim() || title;
  }
  return {
    id,
    title,
    content: trimmed,
    ...(avoidRule !== undefined ? { avoidRule } : {}),
    updatedAt: now,
  };
}

interface ScannedFileInfo {
  relPath: string;
  sizeBytes: number;
  preview?: string;
  content?: string;
}

export class KnowledgeNodeExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly opts: KnowledgeExecutorOptions;

  constructor(node: CompiledNodePlan, opts: KnowledgeExecutorOptions = {}) {
    this.node = node;
    this.nodeUid = node.uid;
    this.opts = opts;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    if (req.signal?.aborted) return { content: "", error: "aborted" };
    const cfg: KnowledgeNodeConfig = this.node.config.knowledge ?? { storeKind: "rag" };
    const mounts = this.opts.resolveMountGrants?.(req.mountGrants ?? this.node.config.mountGrants) ?? [];
    const allowedReadFiles = collectWiredAttachmentReadPaths(req, this.opts.resolveMountUri);
    const sandbox = new PathSandbox({
      cwd: req.cwd,
      mounts,
      allowedReadFiles,
      allowWrite: false,
      ...(this.opts.agentDir ? { agentDir: this.opts.agentDir } : {}),
    });

    try {
      if (cfg.storeKind === "library" || cfg.storeKind === "cabinet") {
        const content = lookupLibrary(cfg, req.input.trim(), this.opts.vault, this.opts.knowledgeLibrary);
        const port = this.node.config.ports?.outputs?.[0]?.id;
        return {
          content, verdict: "PASS", route: "pass",
          ...(port ? { portOutputs: { [port]: { content, dataType: "text" } } } : {}),
        };
      }
      const resolveScopedStoragePath = (): string | undefined => {
        const basePath =
          cfg.storagePath?.trim() ||
          (cfg.allowWriteBack === true || cfg.scopeMode === "thread_state" || cfg.scopeMode === "namespace"
            ? `.calcite/knowledge/${sanitizeFilenameId(this.nodeUid)}.json`
            : undefined);
        if (!basePath) return undefined;
        const scopeMode = cfg.scopeMode ?? "project";
        if (scopeMode === "project") return basePath;
        const norm = basePath.replace(/\\/g, "/");
        const baseFile = norm.split("/").pop() || `${sanitizeFilenameId(this.nodeUid)}.json`;
        if (scopeMode === "thread_state") {
          const threadSeg = sanitizeFilenameId(this.opts.branchId?.trim() || "main");
          return `.calcite/knowledge/threads/${threadSeg}/${baseFile}`;
        }
        if (scopeMode === "namespace") {
          const rawNs = (cfg.namespaceKey?.trim() || "default").replace(
            /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g,
            (_, key: string) => {
              const val = req.blackboardSlice?.[key]?.value;
              return val !== undefined && val !== null ? String(val) : key;
            },
          );
          const nsSeg = sanitizeFilenameId(rawNs);
          return `.calcite/knowledge/namespaces/${nsSeg}/${baseFile}`;
        }
        return basePath;
      };
      const storagePathRaw = resolveScopedStoragePath();

      let storageAbsPath: string | undefined;
      if (storagePathRaw) {
        storageAbsPath = sandbox.assertSpecCarrierPath(storagePathRaw);
      }

      const persistedEntries = storageAbsPath ? loadPersistedEntries(storageAbsPath) : [];

      // 若绑定到全局知识图书馆的某本知识书，动态写回并同步其经验规则/紧凑索引
      const boundBookId = cfg.bookId?.trim();
      const globalBookEntries: KnowledgeEntry[] = [];
      if (boundBookId && this.opts.knowledgeLibrary) {
        if (cfg.allowWriteBack === true && req.input.trim().length > 0) {
          const parsedInput = buildEntryFromInput(req.input, cfg.storeKind);
          this.opts.knowledgeLibrary.upsertEntry({
            kind: "rule",
            bookId: boundBookId,
            title: parsedInput.title,
            content: parsedInput.content,
            ...(parsedInput.avoidRule ? { avoidRule: parsedInput.avoidRule } : {}),
            ...(parsedInput.tags ? { tags: parsedInput.tags } : {}),
            updatedBy: this.node.config.label || this.nodeUid,
          });
        }
        const toc = this.opts.knowledgeLibrary.openBook(boundBookId);
        if (toc) {
          for (const item of [...toc.recipes, ...toc.anchors, ...toc.rules]) {
            globalBookEntries.push({
              id: `gkb:${boundBookId}:${item.key}`,
              title: `[${item.kind.toUpperCase()}] ${item.title} (key=${item.key})`,
              content: `${item.summary}（可调用 kb_read_entry(bookId="${boundBookId}", idsOrKeys=["${item.key}"]) 查看详情）`,
              tags: item.tags,
              updatedAt: item.updatedAt,
            });
          }
        }
      }

      let wroteEntry: KnowledgeEntry | undefined;
      if (cfg.allowWriteBack === true && req.input.trim().length > 0 && storageAbsPath) {
        wroteEntry = buildEntryFromInput(req.input, cfg.storeKind);
        persistedEntries.push(wroteEntry);
        atomicWriteEntries(storageAbsPath, persistedEntries);
      }

      const scannedFiles = this.scanSourceDirs(cfg, sandbox, req.cwd);

      const outPortId = this.node.config.ports?.outputs?.[0]?.id;

      if (cfg.storeKind === "workspace_dir") {
        const content = this.formatWorkspaceDirSummary(cfg, scannedFiles);
        return {
          content,
          verdict: "PASS",
          route: "pass",
          ...(outPortId ? { portOutputs: { [outPortId]: { content, dataType: "text" } } } : {}),
        };
      }

      // 合并 inline + persisted + 扫描到的文档片段
      const byId = new Map<string, KnowledgeEntry>();
      for (const entry of cfg.entries ?? []) {
        byId.set(entry.id, entry);
      }
      for (const entry of persistedEntries) {
        byId.set(entry.id, entry);
      }
      for (const entry of globalBookEntries) {
        byId.set(entry.id, entry);
      }
      for (const file of scannedFiles) {
        if (file.content === undefined) continue;
        byId.set(`doc:${file.relPath}`, {
          id: `doc:${file.relPath}`,
          title: file.relPath,
          content: file.content,
          tags: ["doc"],
        });
      }

      const allEntries = [...byId.values()];
      const topK = Math.max(1, cfg.topK ?? 5);
      const retrievalMode = cfg.retrievalMode ?? (cfg.storeKind === "rag" ? "keyword" : "all");
      const queryText = req.input.trim();

      let selected: KnowledgeEntry[];
      if (retrievalMode === "keyword" && queryText.length > 0 && !wroteEntry) {
        const tokens = tokenizeQuery(queryText);
        const scored = allEntries
          .map((entry, idx) => ({ entry, score: scoreEntry(entry, tokens), idx }))
          .filter((s) => s.score > 0)
          .sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            const timeDiff = (b.entry.updatedAt ?? 0) - (a.entry.updatedAt ?? 0);
            return timeDiff !== 0 ? timeDiff : a.idx - b.idx;
          });
        selected = scored.slice(0, topK).map((s) => s.entry);
      } else if (retrievalMode === "recent") {
        selected = allEntries
          .map((entry, idx) => ({ entry, idx }))
          .sort((a, b) => {
            const timeDiff = (b.entry.updatedAt ?? 0) - (a.entry.updatedAt ?? 0);
            return timeDiff !== 0 ? timeDiff : b.idx - a.idx;
          })
          .slice(0, topK)
          .map((s) => s.entry);
      } else {
        selected = allEntries.slice(0, topK);
      }

      const content = this.formatEntriesOutput(cfg, selected, {
        totalCount: allEntries.length,
        query: retrievalMode === "keyword" && !wroteEntry ? queryText : undefined,
        wroteEntry,
      });

      return {
        content,
        verdict: "PASS",
        route: "pass",
        ...(outPortId ? { portOutputs: { [outPortId]: { content, dataType: "text" } } } : {}),
      };
    } catch (err) {
      if (err instanceof SandboxAccessError) {
        return { content: "", error: err.message };
      }
      return { content: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  private scanSourceDirs(
    cfg: KnowledgeNodeConfig,
    sandbox: PathSandbox,
    cwd: string,
  ): ScannedFileInfo[] {
    const dirs = cfg.sourceDirs ?? [];
    if (dirs.length === 0) return [];
    const results: ScannedFileInfo[] = [];
    const needFullContent = cfg.storeKind !== "workspace_dir";

    for (const rawDir of dirs) {
      const trimmed = rawDir.trim();
      if (!trimmed) continue;
      let targetPath = trimmed;
      if (trimmed.startsWith("mount://")) {
        const resolved = this.opts.resolveMountUri?.(trimmed, "read");
        if (!resolved) {
          throw new SandboxAccessError(
            "SANDBOX_OUTSIDE_ROOT",
            trimmed,
            `无法解析挂载目录 URI：${trimmed}`,
          );
        }
        targetPath = resolved;
      }
      // 始终先过沙箱，确保 .git / .calcite / agentDir / 越界路径被严格拦截
      const safeDir = sandbox.assertPath(targetPath, "read");
      if (!existsSync(safeDir)) continue;

      const rootStat = statSync(safeDir);
      if (rootStat.isFile()) {
        if (results.length < MAX_SCAN_FILES) {
          const info = this.readFileInfo(safeDir, cwd, sandbox, needFullContent);
          if (info) results.push(info);
        }
        continue;
      }
      this.walkDir(safeDir, cwd, sandbox, needFullContent, 0, results);
    }

    return results;
  }

  private walkDir(
    dirAbs: string,
    cwd: string,
    sandbox: PathSandbox,
    needFullContent: boolean,
    depth: number,
    results: ScannedFileInfo[],
  ): void {
    if (depth > MAX_SCAN_DEPTH || results.length >= MAX_SCAN_FILES) return;
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    } catch {
      return;
    }

    for (const dirent of entries) {
      if (results.length >= MAX_SCAN_FILES) break;
      if (SKIP_DIR_NAMES.has(dirent.name.toLowerCase())) continue;
      const childAbs = join(dirAbs, dirent.name);
      let safeChild: string;
      try {
        safeChild = sandbox.assertPath(childAbs, "read");
      } catch {
        continue;
      }
      let st;
      try {
        st = lstatSync(safeChild);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth < MAX_SCAN_DEPTH) {
          this.walkDir(safeChild, cwd, sandbox, needFullContent, depth + 1, results);
        }
      } else if (st.isFile()) {
        const info = this.readFileInfo(safeChild, cwd, sandbox, needFullContent);
        if (info) results.push(info);
      }
    }
  }

  private readFileInfo(
    fileAbs: string,
    cwd: string,
    sandbox: PathSandbox,
    needFullContent: boolean,
  ): ScannedFileInfo | undefined {
    const safeAbs = sandbox.assertPath(fileAbs, "read");
    const st = statSync(safeAbs);
    const relRaw = relative(resolve(cwd), safeAbs).replace(/\\/g, "/");
    const relPath = relRaw && !relRaw.startsWith("..") ? relRaw : safeAbs.replace(/\\/g, "/");
    const ext = extname(safeAbs).toLowerCase();
    const isText = TEXT_EXTENSIONS.has(ext);

    if (!needFullContent) {
      let preview: string | undefined;
      if (isText && st.size <= MAX_FILE_BYTES) {
        try {
          const head = readFileSync(safeAbs, "utf8").split(/\r?\n/).find((l) => l.trim().length > 0);
          if (head) preview = head.trim().slice(0, 100);
        } catch {
          /* 忽略读取失败 */
        }
      }
      return { relPath, sizeBytes: st.size, ...(preview ? { preview } : {}) };
    }

    if (!isText || st.size > MAX_FILE_BYTES) return undefined;
    try {
      const content = readFileSync(safeAbs, "utf8");
      if (content.includes("\0")) return undefined;
      return { relPath, sizeBytes: st.size, content };
    } catch {
      return undefined;
    }
  }

  private formatWorkspaceDirSummary(
    cfg: KnowledgeNodeConfig,
    files: readonly ScannedFileInfo[],
  ): string {
    const topK = Math.max(1, cfg.topK ?? 30);
    const limited = files.slice(0, topK);
    const lines: string[] = [
      `## 环境文件目录索引（共扫描 ${files.length} 个文件，展示 ${limited.length} 项）`,
      `来源目录：${(cfg.sourceDirs ?? ["."]).join(", ")}`,
      "",
    ];
    if (limited.length === 0) {
      lines.push("（未发现可索引文件）");
      return lines.join("\n");
    }
    for (const f of limited) {
      const preview = f.preview ? ` — ${f.preview}` : "";
      lines.push(`- \`${f.relPath}\` (${f.sizeBytes} B)${preview}`);
    }
    return lines.join("\n");
  }

  private formatEntriesOutput(
    cfg: KnowledgeNodeConfig,
    entries: readonly KnowledgeEntry[],
    meta: { totalCount: number; query?: string; wroteEntry?: KnowledgeEntry },
  ): string {
    const heading =
      cfg.storeKind === "mistake_book"
        ? "错题本 / 避坑清单"
        : cfg.storeKind === "memory"
          ? "记忆仓库"
          : "RAG 知识检索结果";
    const lines: string[] = [
      `## ${heading}（命中 ${entries.length} / 总计 ${meta.totalCount} 条）`,
    ];
    if (meta.query) lines.push(`查询词：${meta.query}`);
    if (meta.wroteEntry) lines.push(`已回写新条目：${meta.wroteEntry.title} (${meta.wroteEntry.id})`);
    lines.push("");
    if (entries.length === 0) {
      lines.push("（暂无匹配条目）");
      return lines.join("\n");
    }
    entries.forEach((entry, idx) => {
      lines.push(`### ${idx + 1}. ${entry.title}`);
      if (entry.tags && entry.tags.length > 0) {
        lines.push(`标签：${entry.tags.join(", ")}`);
      }
      if (entry.avoidRule) {
        lines.push(`避坑规则：${entry.avoidRule}`);
      }
      lines.push(entry.content);
      lines.push("");
    });
    return lines.join("\n").trimEnd();
  }

  async reset(): Promise<void> {
    /* 持久知识库不随会话 reset 清空 */
  }

  refresh(): void {
    /* 无状态 */
  }

  dispose(): void {
    /* 无状态 */
  }
}
