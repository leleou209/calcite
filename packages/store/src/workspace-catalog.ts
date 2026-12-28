/**
 * WorkspaceCatalog —— 工作区多图包索引（v2）。
 *
 * 布局：
 *   <workspace>/.calcite/workspace.json   图包注册表 + 默认图包
 *   <workspace>/.calcite/.gitignore       运行时重留档默认忽略（自动生成）
 *   <workspace>/.calcite/graphs/<dir>/    各图包（轻拓扑 graph.json + layout.json）
 *
 * 铁律：只编排「轻拓扑」；cloneGraphFiles 绝不拷贝 runs/archive/sessions 等重留档。
 * 损坏 workspace.json → ArchiveCorruptError，不静默重建。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ArchiveCorruptError,
  ResourceNotFoundError,
  assertSafeId,
  type WorkspaceCatalog as WorkspaceCatalogFile,
  type WorkspaceCatalogEntry,
} from "@calcite/contract";
import { writeFileAtomic } from "./atomic.ts";

const DEFAULT_IGNORES = ["archive/", "runs/", "worktrees/", "sessions/", "cache/"] as const;

function defaultGitignore(): string {
  return [
    "# 方解石运行时重留档（由 WorkspaceCatalog 自动生成，勿手工删除以下默认项）",
    ...DEFAULT_IGNORES,
    "",
  ].join("\n");
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export class WorkspaceCatalog {
  private readonly dotCalciteDir: string;
  private catalog: WorkspaceCatalogFile;
  /** 每图包上次对齐时的 graph.json (mtimeMs, size)，避免重复无变化全量 JSON.parse。 */
  private readonly graphStatCache = new Map<string, { mtimeMs: number; size: number }>();

  constructor(workspaceDir: string) {
    if (typeof workspaceDir !== "string" || workspaceDir.length === 0) {
      throw new Error("WorkspaceCatalog 需要非空 workspaceDir");
    }
    this.dotCalciteDir = join(workspaceDir, ".calcite");
    this.catalog = this.load();
  }

  // ── 初始化：落盘 catalog + 默认 .gitignore ──
  init(): void {
    mkdirSync(this.dotCalciteDir, { recursive: true });
    mkdirSync(join(this.dotCalciteDir, "graphs"), { recursive: true });
    const gi = join(this.dotCalciteDir, ".gitignore");
    if (!existsSync(gi)) writeFileSync(gi, defaultGitignore(), "utf8");
    const reconciled = this.reconcileOrphanGraphsIfEmpty();
    if (reconciled || !existsSync(this.catalogFile())) this.save(this.catalog);
  }

  /**
   * 若 workspace.json 中尚无任何图包记录，但 `.calcite/graphs/<id>/graph.json` 已有有效轻拓扑，
   * 自动回填登记，防止已有草图在重启后"凭空消失"。不触碰已有注册表或已显式移除的场景。
   */
  private reconcileOrphanGraphsIfEmpty(): boolean {
    if (Object.keys(this.catalog.graphs).length > 0) return false;
    const graphsDir = join(this.dotCalciteDir, "graphs");
    if (!existsSync(graphsDir)) return false;
    let changed = false;
    let entries;
    try {
      entries = readdirSync(graphsDir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue;
      const dirName = dirent.name;
      try {
        assertSafeId(dirName, "graphId");
      } catch {
        continue;
      }
      const graphFile = join(graphsDir, dirName, "graph.json");
      if (!existsSync(graphFile)) continue;
      try {
        const raw = JSON.parse(readFileSync(graphFile, "utf8")) as unknown;
        if (!isObject(raw) || typeof raw.id !== "string" || typeof raw.name !== "string" || !isObject(raw.nodes)) continue;
        assertSafeId(raw.id, "graphId");
        const tags = Array.isArray(raw.profileTags)
          ? raw.profileTags.filter((item): item is string => typeof item === "string")
          : [];
        const version = typeof raw.version === "number" && Number.isFinite(raw.version) && raw.version >= 1
          ? Math.floor(raw.version)
          : 1;
        this.catalog.graphs[raw.id] = {
          graphId: raw.id,
          name: raw.name,
          ...(typeof raw.description === "string" ? { description: raw.description } : {}),
          profileTags: tags,
          version,
          dir: dirName,
          updatedAt: Date.now(),
        };
        if (!this.catalog.activeGraphId) this.catalog.activeGraphId = raw.id;
        changed = true;
      } catch {
        /* 忽略不完整/损坏的孤立目录 */
      }
    }
    if (changed) this.catalog.updatedAt = Date.now();
    return changed;
  }

  /**
   * 从磁盘轻拓扑（graph.json）刷新已登记图包的 name / version。
   * 场景：工作区目录被旧版本写入过滞后的 workspace.json，或图包被外部工具直接改写；
   * 升启/切项目时调用，保证 list_graphs（以及助手的 list_workspace_graphs）不滞后。
   */
  refreshGraphMeta(): boolean {
    const graphsDir = join(this.dotCalciteDir, "graphs");
    if (!existsSync(graphsDir)) return false;
    let changed = false;
    for (const entry of Object.values(this.catalog.graphs)) {
      const dir = typeof entry.dir === "string" && entry.dir.length > 0 ? entry.dir : entry.graphId;
      const graphFile = join(graphsDir, dir, "graph.json");
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(graphFile);
      } catch {
        this.graphStatCache.delete(entry.graphId);
        continue;
      }
      const mtime = st.mtimeMs;
      const cached = this.graphStatCache.get(entry.graphId);
      if (
        cached !== undefined &&
        cached.mtimeMs === mtime &&
        cached.size === st.size &&
        entry.updatedAt === mtime
      ) {
        continue;
      }
      try {
        const raw = JSON.parse(readFileSync(graphFile, "utf8")) as unknown;
        if (!isObject(raw)) continue;
        const version = typeof raw.version === "number" && Number.isFinite(raw.version) && raw.version >= 1
          ? Math.floor(raw.version)
          : entry.version;
        const name = typeof raw.name === "string" && raw.name.length > 0 ? raw.name : entry.name;
        if (entry.version !== version) {
          entry.version = version;
          changed = true;
        }
        if (entry.name !== name) {
          entry.name = name;
          changed = true;
        }
        // updatedAt 语义 = 图内容最后写入时间（跟随 graph.json mtime，避免索引写入时间与实际内容脱节）。
        if (entry.updatedAt !== mtime) {
          entry.updatedAt = mtime;
          changed = true;
        }
        this.graphStatCache.set(entry.graphId, { mtimeMs: mtime, size: st.size });
      } catch {
        /* 损坏轻拓扑不阻断目录刷新 */
      }
    }
    if (changed) {
      this.catalog.updatedAt = Date.now();
      this.save(this.catalog);
    }
    return changed;
  }

  // ── 查询 ──
  listGraphs(filter: { profileTag?: string } = {}): WorkspaceCatalogEntry[] {
    const entries = Object.values(this.catalog.graphs);
    const filtered =
      filter.profileTag === undefined
        ? entries
        : entries.filter((e) => e.profileTags.includes(filter.profileTag!));
    return filtered.sort((a, b) => (a.graphId < b.graphId ? -1 : a.graphId > b.graphId ? 1 : 0));
  }

  getGraph(graphId: string): WorkspaceCatalogEntry | undefined {
    assertSafeId(graphId, "graphId");
    return this.catalog.graphs[graphId];
  }

  getDefaultGraph(): WorkspaceCatalogEntry | undefined {
    const id = this.catalog.activeGraphId;
    return id === undefined ? undefined : this.catalog.graphs[id];
  }

  // ── 写入 ──
  registerGraph(entry: WorkspaceCatalogEntry): void {
    assertSafeId(entry.graphId, "graphId");
    if (typeof entry.name !== "string" || entry.name.length === 0) {
      throw new Error(`产线名称非法：${entry.graphId}`);
    }
    const now = Date.now();
    this.catalog.graphs[entry.graphId] = { ...entry, updatedAt: entry.updatedAt ?? now };
    this.graphStatCache.delete(entry.graphId);
    this.catalog.updatedAt = now;
    this.save(this.catalog);
  }

  removeGraph(graphId: string): void {
    assertSafeId(graphId, "graphId");
    if (!(graphId in this.catalog.graphs)) return;
    delete this.catalog.graphs[graphId];
    this.graphStatCache.delete(graphId);
    if (this.catalog.activeGraphId === graphId) this.catalog.activeGraphId = undefined;
    this.catalog.updatedAt = Date.now();
    this.save(this.catalog);
  }

  /**
   * 删除图包：从 workspace.json 移除注册条目并递归清理 `.calcite/graphs/<dir>` 目录。
   * 图包不存在时抛 ResourceNotFoundError（404）。
   */
  deleteGraph(graphId: string): { deleted: boolean } {
    assertSafeId(graphId, "graphId");
    const entry = this.catalog.graphs[graphId];
    if (entry === undefined) {
      throw new ResourceNotFoundError("graph", graphId);
    }
    const dirName = typeof entry.dir === "string" && entry.dir.length > 0 ? entry.dir : graphId;
    assertSafeId(dirName, "graphId");
    delete this.catalog.graphs[graphId];
    this.graphStatCache.delete(graphId);
    if (this.catalog.activeGraphId === graphId) {
      const remaining = Object.keys(this.catalog.graphs).sort();
      this.catalog.activeGraphId = remaining[0];
    }
    this.catalog.updatedAt = Date.now();
    this.save(this.catalog);
    const graphDir = join(this.dotCalciteDir, "graphs", dirName);
    if (existsSync(graphDir)) {
      rmSync(graphDir, { recursive: true, force: true });
    }
    return { deleted: true };
  }

  setDefaultGraph(graphId: string): void {
    assertSafeId(graphId, "graphId");
    if (!(graphId in this.catalog.graphs)) throw new Error(`产线不存在，无法设为默认：${graphId}`);
    this.catalog.activeGraphId = graphId;
    this.catalog.updatedAt = Date.now();
    this.save(this.catalog);
  }

  /**
   * 克隆图包：只拷贝轻拓扑 graph.json + layout.json，绝不拷重留档。
   * 克隆出的 graph.json 会改写 id/name 为新图包身份。
   */
  cloneGraphFiles(fromGraphId: string, toGraphId: string, newName: string): WorkspaceCatalogEntry {
    assertSafeId(fromGraphId, "graphId");
    assertSafeId(toGraphId, "graphId");
    if (toGraphId in this.catalog.graphs) throw new Error(`目标产线已存在：${toGraphId}`);
    const fromEntry = this.catalog.graphs[fromGraphId];
    if (fromEntry === undefined) throw new Error(`源产线不存在：${fromGraphId}`);

    const fromDir = join(this.dotCalciteDir, "graphs", fromEntry.dir ?? fromGraphId);
    const srcGraph = join(fromDir, "graph.json");
    if (!existsSync(srcGraph)) throw new Error(`源图轻拓扑不存在：${srcGraph}`);

    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(srcGraph, "utf8"));
    } catch (err) {
      throw new ArchiveCorruptError(
        srcGraph,
        `JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!isObject(raw)) throw new ArchiveCorruptError(srcGraph, "轻拓扑不是 JSON 对象");
    const cloned = { ...raw, id: toGraphId, name: newName, version: 1 };

    const toDir = join(this.dotCalciteDir, "graphs", toGraphId);
    mkdirSync(toDir, { recursive: true });
    const now = Date.now();
    const clonedJson = JSON.stringify(cloned, null, 2);
    writeFileAtomic(join(toDir, "graph.json"), clonedJson);
    // 4.3.2：同步写入初始版本快照 versions/1.json 与版本索引，确保刚克隆的图包 hasDraftChanges 为 false。
    writeFileAtomic(join(toDir, "versions", "1.json"), clonedJson);
    writeFileAtomic(
      join(toDir, "versions", "index.json"),
      JSON.stringify(
        {
          graphId: toGraphId,
          versions: [{ version: 1, timestamp: now, message: `clone_graph:${fromGraphId}` }],
        },
        null,
        2,
      ),
    );
    const srcLayout = join(fromDir, "layout.json");
    if (existsSync(srcLayout)) {
      let layoutRaw: unknown;
      try {
        layoutRaw = JSON.parse(readFileSync(srcLayout, "utf8"));
      } catch (err) {
        throw new ArchiveCorruptError(
          srcLayout,
          `layout.json JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!isObject(layoutRaw)) {
        throw new ArchiveCorruptError(srcLayout, "layout.json 不是 JSON 对象");
      }
      const clonedLayout = { ...layoutRaw, graphId: toGraphId };
      writeFileAtomic(join(toDir, "layout.json"), JSON.stringify(clonedLayout, null, 2));
    }

    const entry: WorkspaceCatalogEntry = {
      graphId: toGraphId,
      name: newName,
      description: fromEntry.description,
      profileTags: [...fromEntry.profileTags],
      version: 1,
      dir: toGraphId,
      updatedAt: now,
    };
    this.registerGraph(entry);
    return entry;
  }

  // ── 内部 ──
  private catalogFile(): string {
    return join(this.dotCalciteDir, "workspace.json");
  }

  private load(): WorkspaceCatalogFile {
    const file = this.catalogFile();
    if (!existsSync(file)) {
      return { schemaVersion: 2, graphs: {}, createdAt: Date.now() };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      throw new ArchiveCorruptError(
        file,
        `JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!isObject(raw) || typeof raw.schemaVersion !== "number" || !isObject(raw.graphs)) {
      throw new ArchiveCorruptError(file, "workspace.json 结构损坏");
    }
    for (const [graphId, entry] of Object.entries(raw.graphs)) {
      if (!isObject(entry) || entry.graphId !== graphId || typeof entry.name !== "string") {
        throw new ArchiveCorruptError(file, `产线条目损坏：${graphId}`);
      }
    }
    return raw as unknown as WorkspaceCatalogFile;
  }

  private save(catalog: WorkspaceCatalogFile): void {
    writeFileAtomic(this.catalogFile(), JSON.stringify(catalog, null, 2));
  }
}
