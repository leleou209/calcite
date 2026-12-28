/**
 * @calcite/prefab —— PrefabRegistry：Unity 式预制件 / Variant / Override 全生命周期。
 *
 * 严格对齐 docs/specs/01-prefab-and-graph-engine.md §1：
 * - 内置件（builtin:）只读冻结，任何写接口禁止覆写；
 * - 工作区件（ws:）落盘 `.calcite/prefabs/ws__<name>.prefab.json`（Windows 安全编码，杜绝 NTFS ADS）；
 * - 继承链三色环检测 + maxDepth=16 + primitive 一致性校验；
 * - 合成顺序：原语兜底 → 链上各层 defaults → 实例 overrides；
 * - readonly 强剥离写工具、source/sink 强收 none、snapshotBeforeRun 智能默认。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  ArchiveCorruptError,
  PrefabError,
  assertSafeFileComponent,
  canonicalDeepEqual,
  resolveNodeClass,
  resolvePrefabAssetKind,
  type GraphTopologyDef,
  type NodeClassId,
  type NodeConfig,
  type NodeInstanceDef,
  type NodePrefabDef,
  type NodePrimitive,
  type OverrideDiff,
  type PrefabAssetKind,
  type PrefabImpactItem,
  type PrefabPackDef,
  type PrefabPresentationDefaults,
} from "@calcite/contract";
import { writeFileAtomic } from "./atomic.ts";
import { BUILTIN_PREFABS, PRIMITIVE_FALLBACK_DEFAULTS } from "./builtins.ts";
import { WRITE_TOOLS } from "./tools.ts";

/** 深克隆（预制件只含 JSON 值，structuredClone 足够且保真）。 */
function deepClone<T>(value: T): T {
  return structuredClone(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type PrefabScope = "builtin" | "user" | "workspace";

export interface PrefabRegistryOptions {
  workspaceDir: string;
  /** 是否装载内置件（默认 true）。 */
  loadBuiltins?: boolean;
  /**
   * 跨项目用户预制件/芯片库目录（如 `~/.calcite/user-prefabs`，与 `~/.calcite/agent/*` 严格物理隔离）。
   * 显式传入后，`loadAll()` / `loadUserPrefabs()` 将自动装载并按 `builtin:* < user:* < ws:*` 优先级解析。
   */
  userLibraryDir?: string;
}

export interface PrefabListFilter {
  primitive?: NodePrimitive;
  category?: NodePrefabDef["category"];
  /** 按一等节点大类筛选（resource/delivery/agent/verifier/media_image/media_video/bundle_ops/knowledge/script/gate/chamber/subgraph）。 */
  nodeClass?: NodeClassId;
  /** 按预制件工厂资产形态筛选（node / chamber / pack）。 */
  assetKind?: PrefabAssetKind;
  /** 按预制件作用域筛选（builtin / user / workspace）。 */
  scope?: PrefabScope;
  /** 是否包含已软归档（archived === true）的自定义预制件（默认 false）。 */
  includeArchived?: boolean;
  /** 对 id / name / description 做大小写不敏感子串匹配。 */
  query?: string;
}

const PRIMITIVES: ReadonlySet<string> = new Set([
  "source",
  "worker",
  "judge",
  "script",
  "gate",
  "sink",
  "subgraph",
]);

const CATEGORIES: ReadonlySet<string> = new Set([
  "boundary",
  "agent",
  "judge",
  "control",
  "custom",
]);

const ASSET_KINDS: ReadonlySet<string> = new Set([
  "node",
  "chamber",
  "pack",
]);

/** 受控嵌套对象：浅层键合并（显式 undefined 删除子键）。 */
const NESTED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "outputContract",
  "retry",
  "source",
  "trigger",
  "sink",
  "script",
  "workTerminal",
  "workBrowser",
  "flowLoop",
  "gate",
  "subgraph",
  "mediaGen",
  "videoCompose",
  "bundleOps",
  "knowledge",
  "knowledgeAccess",
  "collection",
  "verifier",
  "wiring",
  "commander",
  "authority",
  "assistantProxy",
  "sharedNode",
  "stateBinding",
  "interrupt",
  "toolNode",
  "externalAgent",
  "mcpToolNode",
  "fanout",
  "session",
  "paramValues",
  "browser",
  "desktop",
  "appSpecialist",
  "decisionGate",
  "attentionJoin",
  "toolPromptOverrides",
]);

const MAX_CHAIN_DEPTH = 16;

interface MergeState {
  explicitSnapshot: boolean;
}

export class PrefabRegistry {
  readonly workspaceDir: string;
  private readonly prefabsDir: string;
  private userLibDir?: string;
  private readonly builtins = new Map<string, NodePrefabDef>();
  private readonly userPrefabs = new Map<string, NodePrefabDef>();
  private readonly workspacePrefabs = new Map<string, NodePrefabDef>();
  private readonly chainCache = new Map<string, NodePrefabDef[]>();

  /** 返回默认跨项目用户预制件目录（`~/.calcite/user-prefabs`，与 `~/.calcite/agent/*` 严格隔离）。 */
  static resolveDefaultUserPrefabDir(homeDir?: string): string {
    return join(homeDir ?? homedir(), ".calcite", "user-prefabs");
  }

  constructor(opts: PrefabRegistryOptions) {
    if (!opts || typeof opts.workspaceDir !== "string" || opts.workspaceDir.length === 0) {
      throw new PrefabError("invalid_workspace", opts?.workspaceDir);
    }
    this.workspaceDir = opts.workspaceDir;
    this.prefabsDir = join(opts.workspaceDir, ".calcite", "prefabs");
    if (typeof opts.userLibraryDir === "string" && opts.userLibraryDir.trim().length > 0) {
      this.userLibDir = resolve(opts.userLibraryDir.trim());
    }
    if (opts.loadBuiltins !== false) this.reloadBuiltins();
  }

  /** 工作区自定义预制件目录。 */
  get prefabsDirectory(): string {
    return this.prefabsDir;
  }

  /** 跨项目用户预制件库目录（未显式配置时为 undefined）。 */
  get userLibraryDirectory(): string | undefined {
    return this.userLibDir;
  }

  /**
   * 内存覆盖视图（P1-37）：复制内置/用户/工作区 Map 并叠加 suggested 预制件，绝不写盘。
   * 用于 Copilot 预演引用「尚未入库」新建预制件的提案，替代私有字段篡改。
   */
  withOverlay(defs: NodePrefabDef[]): PrefabRegistry {
    const overlay = Object.create(PrefabRegistry.prototype) as PrefabRegistry;
    const state = overlay as unknown as Record<string, unknown>;
    state.workspaceDir = this.workspaceDir;
    state.prefabsDir = this.prefabsDir;
    state.userLibDir = this.userLibDir;
    state.builtins = new Map(this.builtins);
    state.userPrefabs = new Map(this.userPrefabs);
    state.workspacePrefabs = new Map(this.workspacePrefabs);
    state.chainCache = new Map<string, NodePrefabDef[]>();
    for (const def of defs) {
      const targetMap = (
        def.id.startsWith("user:") ? state.userPrefabs : state.workspacePrefabs
      ) as Map<string, NodePrefabDef>;
      targetMap.set(def.id, {
        ...def,
        version: Number.isInteger(def.version) && (def.version as number) > 0 ? (def.version as number) : 1,
        builtin: false,
        defaults: deepClone(def.defaults ?? {}),
        ...(def.presentation !== undefined ? { presentation: deepClone(def.presentation) } : {}),
        ...(def.pack !== undefined ? { pack: deepClone(def.pack) } : {}),
      });
    }
    state.save = (): NodePrefabDef => {
      throw new PrefabError("readonly_overlay", "内存预演 PrefabRegistry 禁止写盘");
    };
    state.registerUserPrefab = (): NodePrefabDef => {
      throw new PrefabError("readonly_overlay", "内存预演 PrefabRegistry 禁止写盘");
    };
    state.removeUserPrefab = (): boolean => {
      throw new PrefabError("readonly_overlay", "内存预演 PrefabRegistry 禁止写盘");
    };
    return overlay;
  }

  private reloadBuiltins(): void {
    this.builtins.clear();
    for (const def of BUILTIN_PREFABS) this.builtins.set(def.id, def);
  }

  private loadUserPrefabsInternal(validateChains: boolean): void {
    this.userPrefabs.clear();
    if (!this.userLibDir || !existsSync(this.userLibDir)) return;
    const files = readdirSync(this.userLibDir)
      .filter((name) => name.endsWith(".prefab.json"))
      .sort();
    for (const file of files) {
      const full = join(this.userLibDir, file);
      const text = readFileSync(full, "utf8");
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch (err) {
        throw new ArchiveCorruptError(full, (err as Error).message);
      }
      const def = this.normalizePrefab(raw, full, "user");
      if (this.userPrefabs.has(def.id)) {
        throw new PrefabError("duplicate_prefab", { id: def.id, file: full });
      }
      this.userPrefabs.set(def.id, def);
    }
    if (validateChains) {
      for (const id of [...this.userPrefabs.keys()].sort()) {
        this.resolveChain(id);
      }
    }
  }

  /**
   * 装载跨项目用户预制件库（`user:*`）。
   * 若传入 `dir`，会更新当前注册表的 `userLibraryDirectory` 并从该目录重新装载。
   */
  loadUserPrefabs(dir?: string): NodePrefabDef[] {
    if (typeof dir === "string" && dir.trim().length > 0) {
      this.userLibDir = resolve(dir.trim());
    }
    this.chainCache.clear();
    this.loadUserPrefabsInternal(true);
    return this.listUserPrefabs({ includeArchived: true });
  }

  /**
   * 装载内置 + 用户库（若已配置 `userLibraryDir`）+ 工作区自定义预制件。
   * 损坏 JSON 抛 ArchiveCorruptError；结构非法 / 继承环 / 悬空父级抛 PrefabError。
   */
  loadAll(): void {
    this.reloadBuiltins();
    this.userPrefabs.clear();
    this.workspacePrefabs.clear();
    this.chainCache.clear();

    this.loadUserPrefabsInternal(false);

    if (existsSync(this.prefabsDir)) {
      const files = readdirSync(this.prefabsDir)
        .filter((name) => name.endsWith(".prefab.json"))
        .sort();
      for (const file of files) {
        const full = join(this.prefabsDir, file);
        const text = readFileSync(full, "utf8");
        let raw: unknown;
        try {
          raw = JSON.parse(text);
        } catch (err) {
          throw new ArchiveCorruptError(full, (err as Error).message);
        }
        const def = this.normalizePrefab(raw, full, "workspace");
        if (this.workspacePrefabs.has(def.id)) {
          throw new PrefabError("duplicate_prefab", { id: def.id, file: full });
        }
        this.workspacePrefabs.set(def.id, def);
      }
    }

    // 全量预检：继承环 / 悬空父级 / primitive 错配 / user:* 禁止依赖 ws:* 在加载期即失败，绝不拖到运行期。
    const ids = [
      ...new Set([
        ...this.builtins.keys(),
        ...this.userPrefabs.keys(),
        ...this.workspacePrefabs.keys(),
      ]),
    ].sort();
    for (const id of ids) this.resolveChain(id);
  }

  /**
   * 注册或更新跨项目用户预制件（`user:*`，自动 bump version；配置 `userLibraryDir` 时原子落盘）。
   * 跨项目约束：`user:*` 预制件允许继承 `builtin:*` 或 `user:*`，但禁止继承工作区私有 `ws:*`。
   */
  registerUserPrefab(input: Omit<NodePrefabDef, "version"> & { version?: number }): NodePrefabDef {
    const id = input.id;
    if (typeof id === "string" && id.startsWith("builtin:")) {
      throw new PrefabError("cannot_modify_builtin", id);
    }
    if (typeof id !== "string" || !id.startsWith("user:")) {
      throw new PrefabError("invalid_prefab_id", { id, expectedPrefix: "user:" });
    }
    if (this.builtins.has(id)) throw new PrefabError("cannot_modify_builtin", id);
    if (typeof input.extendsPrefabId === "string" && input.extendsPrefabId.startsWith("ws:")) {
      throw new PrefabError("invalid_user_prefab_parent", {
        prefabId: id,
        extendsPrefabId: input.extendsPrefabId,
      });
    }
    const def = this.validateAndBuildPrefab(input, this.userPrefabs.get(id));
    this.persistUser(def);
    return deepClone(def);
  }

  /** 列出跨项目用户预制件（`user:*`）。 */
  listUserPrefabs(filter: Omit<PrefabListFilter, "scope"> = {}): NodePrefabDef[] {
    return this.list({ ...filter, scope: "user" });
  }

  /** 移除指定 `user:*` 预制件（同步清理内存与 `userLibraryDir` 磁盘文件）。 */
  removeUserPrefab(prefabId: string): boolean {
    if (typeof prefabId === "string" && prefabId.startsWith("builtin:")) {
      throw new PrefabError("cannot_modify_builtin", prefabId);
    }
    if (typeof prefabId !== "string" || !prefabId.startsWith("user:")) {
      throw new PrefabError("invalid_prefab_id", { id: prefabId, expectedPrefix: "user:" });
    }
    const existed = this.userPrefabs.delete(prefabId);
    this.chainCache.clear();
    if (this.userLibDir) {
      const file = this.userPrefabFile(prefabId);
      if (existsSync(file)) {
        rmSync(file, { force: true });
      }
    }
    return existed;
  }

  /** 判断预制件当前命中的作用域（按 `builtin:* < user:* < ws:*` 优先级）。 */
  getScope(prefabId: string): PrefabScope | undefined {
    if (this.workspacePrefabs.has(prefabId)) return "workspace";
    if (this.userPrefabs.has(prefabId)) return "user";
    if (this.builtins.has(prefabId)) return "builtin";
    return undefined;
  }

  /**
   * 按严格优先级 `builtin:* < user:* < ws:*` 解析逻辑名或完整 ID：
   * - 传入裸名（如 `"analyst"`）：依次尝试 `ws:analyst` → `user:analyst` → `builtin:analyst`；
   * - 传入带前缀 ID（如 `"user:analyst"`）：若同逻辑名存在更高优先级作用域且 `preferHigherScope=true`，
   *   自动上浮至 `ws:<slug>`；缺省精确按 `ws > user > builtin` 查找该 ID。
   */
  resolveScoped(
    slugOrId: string,
    opts: { preferHigherScope?: boolean } = {},
  ): { prefab: NodePrefabDef; scope: PrefabScope } | undefined {
    const trimmed = slugOrId.trim();
    if (!trimmed) return undefined;

    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) {
      const wsDef = this.workspacePrefabs.get(`ws:${trimmed}`);
      if (wsDef) return { prefab: deepClone(wsDef), scope: "workspace" };
      const userDef = this.userPrefabs.get(`user:${trimmed}`);
      if (userDef) return { prefab: deepClone(userDef), scope: "user" };
      const builtinDef = this.builtins.get(`builtin:${trimmed}`);
      if (builtinDef) return { prefab: deepClone(builtinDef), scope: "builtin" };
      return undefined;
    }

    if (opts.preferHigherScope === true) {
      const prefix = trimmed.slice(0, colonIdx);
      const slug = trimmed.slice(colonIdx + 1);
      if (slug.length > 0 && (prefix === "builtin" || prefix === "user" || prefix === "ws")) {
        const wsDef = this.workspacePrefabs.get(`ws:${slug}`);
        if (wsDef) return { prefab: deepClone(wsDef), scope: "workspace" };
        if (prefix !== "ws") {
          const userDef = this.userPrefabs.get(`user:${slug}`);
          if (userDef) return { prefab: deepClone(userDef), scope: "user" };
        }
        if (prefix === "builtin") {
          const builtinDef = this.builtins.get(`builtin:${slug}`);
          if (builtinDef) return { prefab: deepClone(builtinDef), scope: "builtin" };
        }
      }
    }

    const wsExact = this.workspacePrefabs.get(trimmed);
    if (wsExact) return { prefab: deepClone(wsExact), scope: "workspace" };
    const userExact = this.userPrefabs.get(trimmed);
    if (userExact) return { prefab: deepClone(userExact), scope: "user" };
    const builtinExact = this.builtins.get(trimmed);
    if (builtinExact) return { prefab: deepClone(builtinExact), scope: "builtin" };
    return undefined;
  }

  /** 注册或更新工作区预制件（`ws:*`）或用户预制件（`user:*`，委托至 `registerUserPrefab`）。 */
  save(input: Omit<NodePrefabDef, "version"> & { version?: number }): NodePrefabDef {
    const id = input.id;
    if (typeof id === "string" && id.startsWith("builtin:")) {
      throw new PrefabError("cannot_modify_builtin", id);
    }
    if (typeof id === "string" && id.startsWith("user:")) {
      return this.registerUserPrefab(input);
    }
    if (typeof id !== "string" || !id.startsWith("ws:")) {
      throw new PrefabError("invalid_prefab_id", { id, expectedPrefix: "ws:" });
    }
    if (this.builtins.has(id)) throw new PrefabError("cannot_modify_builtin", id);
    const def = this.validateAndBuildPrefab(input, this.workspacePrefabs.get(id));
    this.persist(def);
    return deepClone(def);
  }

  private validateAndBuildPrefab(
    input: Omit<NodePrefabDef, "version"> & { version?: number },
    existing: NodePrefabDef | undefined,
  ): NodePrefabDef {
    const id = input.id;
    if (typeof input.name !== "string" || input.name.length === 0) {
      throw new PrefabError("invalid_prefab", { id, field: "name" });
    }
    if (typeof input.description !== "string") {
      throw new PrefabError("invalid_prefab", { id, field: "description" });
    }
    if (typeof input.icon !== "string") {
      throw new PrefabError("invalid_prefab", { id, field: "icon" });
    }
    if (!PRIMITIVES.has(input.primitive)) {
      throw new PrefabError("invalid_primitive", { id, primitive: input.primitive });
    }
    if (!CATEGORIES.has(input.category)) {
      throw new PrefabError("invalid_category", { id, category: input.category });
    }
    if (!isPlainObject(input.defaults)) {
      throw new PrefabError("invalid_prefab", { id, field: "defaults" });
    }
    if (input.assetKind !== undefined && (typeof input.assetKind !== "string" || !ASSET_KINDS.has(input.assetKind))) {
      throw new PrefabError("invalid_prefab", { id, field: "assetKind" });
    }
    if (input.presentation !== undefined && !isPlainObject(input.presentation)) {
      throw new PrefabError("invalid_prefab", { id, field: "presentation" });
    }
    if (
      input.pack !== undefined &&
      (!isPlainObject(input.pack) || !Array.isArray(input.pack.nodes) || !Array.isArray(input.pack.edges))
    ) {
      throw new PrefabError("invalid_prefab", { id, field: "pack" });
    }
    if (input.archived !== undefined && typeof input.archived !== "boolean") {
      throw new PrefabError("invalid_prefab", { id, field: "archived" });
    }
    if (input.extendsPrefabId !== undefined) {
      const parent = this.get(input.extendsPrefabId);
      if (!parent) throw new PrefabError("prefab_not_found", input.extendsPrefabId);
      if (parent.primitive !== input.primitive) {
        throw new PrefabError("prefab_primitive_mismatch", {
          prefabId: id,
          expected: parent.primitive,
          actual: input.primitive,
        });
      }
    }

    const version = existing
      ? Math.max(existing.version + 1, input.version ?? 0)
      : (input.version ?? 1);
    if (!Number.isInteger(version) || version < 1) {
      throw new PrefabError("invalid_prefab_version", { id, version });
    }

    return {
      id,
      name: input.name,
      description: input.description,
      ...(input.annotation !== undefined && isPlainObject(input.annotation)
        ? { annotation: deepClone(input.annotation) }
        : {}),
      ...(typeof input.aiPrompt === "string" && input.aiPrompt.trim().length > 0
        ? { aiPrompt: input.aiPrompt.trim() }
        : {}),
      ...(input.canonical !== undefined && isPlainObject(input.canonical)
        ? { canonical: deepClone(input.canonical) }
        : {}),
      category: input.category,
      icon: input.icon,
      primitive: input.primitive,
      version,
      defaults: deepClone(input.defaults),
      builtin: false,
      ...(input.extendsPrefabId !== undefined ? { extendsPrefabId: input.extendsPrefabId } : {}),
      ...(input.assetKind !== undefined ? { assetKind: input.assetKind } : {}),
      ...(input.presentation !== undefined ? { presentation: deepClone(input.presentation) } : {}),
      ...(input.pack !== undefined ? { pack: deepClone(input.pack) } : {}),
      ...(input.archived !== undefined ? { archived: input.archived } : {}),
    };
  }

  get(prefabId: string): NodePrefabDef | undefined {
    const def =
      this.workspacePrefabs.get(prefabId) ??
      this.userPrefabs.get(prefabId) ??
      this.builtins.get(prefabId);
    return def !== undefined ? deepClone(def) : undefined;
  }

  list(filter: PrefabListFilter = {}): NodePrefabDef[] {
    const query = filter.query?.toLowerCase();
    const merged = new Map<string, NodePrefabDef>();
    if (filter.scope === undefined || filter.scope === "builtin") {
      for (const [id, def] of this.builtins) merged.set(id, def);
    }
    if (filter.scope === undefined || filter.scope === "user") {
      for (const [id, def] of this.userPrefabs) merged.set(id, def);
    }
    if (filter.scope === undefined || filter.scope === "workspace") {
      for (const [id, def] of this.workspacePrefabs) merged.set(id, def);
    }
    return [...merged.values()]
      .filter((def) => filter.includeArchived === true || def.archived !== true)
      .filter((def) => filter.primitive === undefined || def.primitive === filter.primitive)
      .filter((def) => filter.category === undefined || def.category === filter.category)
      .filter(
        (def) =>
          filter.assetKind === undefined || this.effectiveAssetKind(def) === filter.assetKind,
      )
      .filter(
        (def) =>
          filter.nodeClass === undefined ||
          resolveNodeClass(def.primitive, def.defaults) === filter.nodeClass,
      )
      .filter(
        (def) =>
          query === undefined ||
          def.id.toLowerCase().includes(query) ||
          def.name.toLowerCase().includes(query) ||
          def.description.toLowerCase().includes(query),
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((def) => deepClone(def));
  }

  /**
   * 沿预制件继承链（base → variant → leaf）合并节点驱动视觉默认值（纯展示层）。
   */
  resolvePresentation(prefabId: string): PrefabPresentationDefaults {
    const chain = this.resolveChain(prefabId);
    const merged: Record<string, unknown> = {};
    for (const def of chain) {
      if (!def.presentation) continue;
      for (const [key, value] of Object.entries(def.presentation)) {
        if (value === undefined) delete merged[key];
        else merged[key] = deepClone(value);
      }
    }
    return merged as PrefabPresentationDefaults;
  }

  /** 解析继承链：[rootBase, variant1, ..., leaf]；检测环 / 悬空 / 超深 / primitive 错配。 */
  resolveChain(prefabId: string): NodePrefabDef[] {
    const cached = this.chainCache.get(prefabId);
    if (cached !== undefined) return cached.slice();

    const visited = new Set<string>();
    const path: string[] = [];
    const stack: NodePrefabDef[] = [];
    let curId: string | undefined = prefabId;

    while (curId !== undefined) {
      if (visited.has(curId)) {
        throw new PrefabError("prefab_cycle", [...path, curId]);
      }
      const def: NodePrefabDef | undefined =
        this.workspacePrefabs.get(curId) ??
        this.userPrefabs.get(curId) ??
        this.builtins.get(curId);
      if (def === undefined) throw new PrefabError("prefab_not_found", curId);
      if (def.id.startsWith("user:") && typeof def.extendsPrefabId === "string" && def.extendsPrefabId.startsWith("ws:")) {
        throw new PrefabError("invalid_user_prefab_parent", {
          prefabId: def.id,
          extendsPrefabId: def.extendsPrefabId,
        });
      }
      visited.add(curId);
      path.push(curId);
      stack.push(def);
      if (stack.length > MAX_CHAIN_DEPTH) {
        throw new PrefabError("prefab_depth_exceeded", { prefabId, maxDepth: MAX_CHAIN_DEPTH });
      }
      curId = def.extendsPrefabId;
    }

    const chain = stack.reverse();
    const rootPrimitive = chain[0].primitive;
    for (const def of chain) {
      if (def.primitive !== rootPrimitive) {
        throw new PrefabError("prefab_primitive_mismatch", {
          prefabId,
          expected: rootPrimitive,
          actual: def.primitive,
          at: def.id,
        });
      }
    }

    this.chainCache.set(prefabId, chain);
    return chain.slice();
  }

  /**
   * 合成节点最终运行时配置：
   * 原语兜底 → 链上 defaults（base → leaf）→ 实例 overrides。
   */
  resolveInstance(instance: NodeInstanceDef): NodeConfig {
    const chain =
      instance.prefabId !== undefined ? this.resolveChain(instance.prefabId) : [];
    if (chain.length > 0 && chain[0].primitive !== instance.primitive) {
      throw new PrefabError("prefab_primitive_mismatch", {
        prefabId: instance.prefabId,
        nodeUid: instance.uid,
        expected: chain[0].primitive,
        actual: instance.primitive,
      });
    }
    return this.buildConfig(instance.primitive, chain, instance.overrides);
  }

  /** 逐字段差异（供 UI 蓝线高亮与 Revert/Apply）；改回原值不产生假差异。 */
  diffOverrides(instance: NodeInstanceDef): OverrideDiff[] {
    if (instance.prefabId === undefined) return [];
    const chain = this.resolveChain(instance.prefabId);
    const prefabBase = this.buildConfig(instance.primitive, chain);

    const owner = new Map<string, string>();
    for (const def of chain) {
      for (const key of Object.keys(def.defaults)) owner.set(key, def.id);
    }

    const prefabRecord = prefabBase as unknown as Record<string, unknown>;
    const overrideRecord = instance.overrides as unknown as Record<string, unknown>;
    const fields = Object.keys(instance.overrides).sort() as Array<keyof NodeConfig>;

    const out: OverrideDiff[] = [];
    for (const field of fields) {
      const key = field as string;
      const prefabValue = prefabRecord[key];
      const rawInstanceValue = overrideRecord[key];
      let effectiveInstanceValue = rawInstanceValue;
      if (NESTED_CONFIG_KEYS.has(key) && isPlainObject(prefabValue) && isPlainObject(rawInstanceValue)) {
        const merged = deepClone(prefabValue);
        for (const subKey of Object.keys(rawInstanceValue)) {
          const subValue = rawInstanceValue[subKey];
          if (subValue === undefined) delete merged[subKey];
          else merged[subKey] = deepClone(subValue);
        }
        effectiveInstanceValue = merged;
      }
      if (!canonicalDeepEqual(prefabValue, effectiveInstanceValue)) {
        out.push({
          field,
          prefabValue,
          instanceValue: effectiveInstanceValue,
          inheritedFromPrefabId: owner.get(key) ?? chain[0].id,
        });
      }
    }
    return out;
  }

  /** 预览把个体覆盖推回预制件会影响哪些图的哪些节点。 */
  previewApplyImpact(
    instance: NodeInstanceDef,
    fields: Array<keyof NodeConfig>,
    allGraphs: GraphTopologyDef[],
  ): PrefabImpactItem[] {
    const targetId = instance.prefabId;
    if (targetId === undefined) throw new PrefabError("instance_without_prefab", instance.uid);
    if (this.builtins.has(targetId)) throw new PrefabError("cannot_modify_builtin", targetId);
    if (!this.workspacePrefabs.has(targetId) && !this.userPrefabs.has(targetId)) {
      throw new PrefabError("prefab_not_found", targetId);
    }

    const affected = new Set<string>();
    const allIds = new Set([
      ...this.builtins.keys(),
      ...this.userPrefabs.keys(),
      ...this.workspacePrefabs.keys(),
    ]);
    for (const id of allIds) {
      let chain: NodePrefabDef[];
      try {
        chain = this.resolveChain(id);
      } catch {
        continue; // 其它损坏链不阻断本次影响面分析（loadAll 已 fail-loud）
      }
      if (chain.some((def) => def.id === targetId)) affected.add(id);
    }

    const out: PrefabImpactItem[] = [];
    for (const graph of allGraphs) {
      for (const node of Object.values(graph.nodes)) {
        if (node.lifecycle !== "active") continue;
        if (node.uid === instance.uid) continue;
        if (node.prefabId === undefined || !affected.has(node.prefabId)) continue;
        const overriddenByInstance = fields.some((field) =>
          Object.prototype.hasOwnProperty.call(node.overrides, field),
        );
        out.push({
          graphId: graph.id,
          nodeUid: node.uid,
          nodeLabel: this.safeLabel(node),
          overriddenByInstance,
        });
      }
    }
    return out.sort((a, b) =>
      a.graphId !== b.graphId
        ? a.graphId < b.graphId
          ? -1
          : 1
        : a.nodeUid < b.nodeUid
          ? -1
          : a.nodeUid > b.nodeUid
            ? 1
            : 0,
    );
  }

  /** 将个体指定覆盖字段写回预制件（禁止写回 builtin；落盘后返回清理过的新实例）。 */
  applyOverridesToPrefab(
    instance: NodeInstanceDef,
    fields: Array<keyof NodeConfig>,
  ): { updatedPrefab: NodePrefabDef; updatedInstance: NodeInstanceDef } {
    const targetId = instance.prefabId;
    if (targetId === undefined) throw new PrefabError("instance_without_prefab", instance.uid);
    if (this.builtins.has(targetId)) throw new PrefabError("cannot_modify_builtin", targetId);
    const isUserTarget = !this.workspacePrefabs.has(targetId) && this.userPrefabs.has(targetId);
    const target = this.workspacePrefabs.get(targetId) ?? this.userPrefabs.get(targetId);
    if (target === undefined) throw new PrefabError("prefab_not_found", targetId);

    const defaults = deepClone(target.defaults) as Record<string, unknown>;
    for (const field of fields) {
      const key = field as string;
      const value = (instance.overrides as unknown as Record<string, unknown>)[key];
      if (value === undefined) {
        delete defaults[key];
      } else if (NESTED_CONFIG_KEYS.has(key) && isPlainObject(value) && isPlainObject(defaults[key])) {
        const merged = deepClone(defaults[key] as Record<string, unknown>);
        for (const subKey of Object.keys(value)) {
          const subValue = value[subKey];
          if (subValue === undefined) delete merged[subKey];
          else merged[subKey] = deepClone(subValue);
        }
        defaults[key] = merged;
      } else {
        defaults[key] = deepClone(value);
      }
    }

    const updatedPrefab: NodePrefabDef = {
      ...deepClone(target),
      defaults: defaults as Partial<NodeConfig>,
      version: target.version + 1,
    };
    if (isUserTarget) {
      this.persistUser(updatedPrefab);
    } else {
      this.persist(updatedPrefab);
    }

    const updatedInstance = deepClone(instance);
    const overrideRecord = updatedInstance.overrides as unknown as Record<string, unknown>;
    for (const field of fields) delete overrideRecord[field as string];
    updatedInstance.syncedPrefabVersion = updatedPrefab.version;

    return { updatedPrefab: deepClone(updatedPrefab), updatedInstance };
  }

  /** 一键还原指定字段（或全部）回预制件默认值。 */
  revertOverrides(instance: NodeInstanceDef, fields?: Array<keyof NodeConfig>): NodeInstanceDef {
    const updated = deepClone(instance);
    if (fields === undefined) {
      updated.overrides = {};
    } else {
      const record = updated.overrides as unknown as Record<string, unknown>;
      for (const field of fields) delete record[field as string];
    }
    return updated;
  }

  /** 将调教好的个体另存为新预制件（可选作为原预制件的 Variant）。 */
  saveInstanceAsPrefab(
    instance: NodeInstanceDef,
    meta: {
      id: string;
      name: string;
      description: string;
      asVariant?: boolean;
      assetKind?: PrefabAssetKind;
      presentation?: PrefabPresentationDefaults;
    },
  ): NodePrefabDef {
    if (!meta.id.startsWith("ws:") && !meta.id.startsWith("user:")) {
      throw new PrefabError("invalid_prefab_id", { id: meta.id, expectedPrefix: "ws: | user:" });
    }
    if (this.get(meta.id) !== undefined) {
      throw new PrefabError("prefab_already_exists", meta.id);
    }

    const resolved = this.resolveInstance(instance);
    const parent = instance.prefabId !== undefined ? this.get(instance.prefabId) : undefined;
    let defaults: Partial<NodeConfig>;
    let extendsPrefabId: string | undefined;
    if (meta.asVariant === true) {
      if (instance.prefabId === undefined) {
        throw new PrefabError("instance_without_prefab", instance.uid);
      }
      this.resolveChain(instance.prefabId);
      defaults = deepClone(instance.overrides);
      extendsPrefabId = instance.prefabId;
    } else {
      defaults = deepClone(resolved);
    }

    const inferredAssetKind: PrefabAssetKind | undefined =
      meta.assetKind ??
      (instance.primitive === "subgraph" && resolved.subgraph?.mode === "chamber"
        ? "chamber"
        : parent?.assetKind);

    let presentation: PrefabPresentationDefaults | undefined = meta.presentation;
    if (presentation === undefined && meta.asVariant !== true && instance.prefabId !== undefined) {
      const inherited = this.resolvePresentation(instance.prefabId);
      if (Object.keys(inherited).length > 0) presentation = inherited;
    }

    return this.save({
      id: meta.id,
      name: meta.name,
      description: meta.description,
      category: categoryFor(instance.primitive),
      icon: parent?.icon ?? "box",
      primitive: instance.primitive,
      ...(extendsPrefabId !== undefined ? { extendsPrefabId } : {}),
      ...(inferredAssetKind !== undefined ? { assetKind: inferredAssetKind } : {}),
      ...(presentation !== undefined ? { presentation } : {}),
      defaults,
    });
  }

  // ── 内部 ──

  private buildConfig(
    primitive: NodePrimitive,
    chain: NodePrefabDef[],
    overrides?: Partial<NodeConfig>,
  ): NodeConfig {
    const fallback = PRIMITIVE_FALLBACK_DEFAULTS[primitive];
    if (fallback === undefined) throw new PrefabError("invalid_primitive", primitive);

    const state: MergeState = { explicitSnapshot: false };
    // 预制件默认值是“建议值”，不是用户显式选择：snapshotBeforeRun 的 explicit 标记只由 overrides 置真，
    // 否则 builtin:agent 默认 snapshotBeforeRun:true 会压过 readonly 降级（C5/G1 EBUSY 根因之一）。
    const defaultsState: MergeState = { explicitSnapshot: false };
    let config = deepClone(fallback) as unknown as Record<string, unknown>;
    for (const def of chain) {
      config = mergeConfig(config, def.defaults as Record<string, unknown>, defaultsState);
    }
    if (overrides !== undefined) {
      config = mergeConfig(config, overrides as Record<string, unknown>, state);
    }

    const final = config as unknown as NodeConfig;
    // 不变量 1：readonly 强制剥离写/执行工具，且不拍运行前快照（只读 Agent 无回滚需求）。
    if (final.toolMode === "readonly") {
      final.tools = final.tools.filter((tool) => !WRITE_TOOLS.has(tool));
      final.snapshotBeforeRun = false;
    }
    // 不变量 2：纯边界节点无工具、不拍快照。
    if (primitive === "source" || primitive === "sink") {
      final.toolMode = "none";
      final.tools = [];
      final.snapshotBeforeRun = false;
    } else if (!state.explicitSnapshot) {
      // 不变量 3：未显式指定时，仅 worker + readwrite 默认执行前快照。
      final.snapshotBeforeRun = primitive === "worker" && final.toolMode === "readwrite";
    }
    return final;
  }

  private safeLabel(node: NodeInstanceDef): string {
    try {
      const label = this.resolveInstance(node).label;
      if (label.length > 0) return label;
    } catch {
      /* 预制件损坏时退回实例自身信息 */
    }
    const prefab = node.prefabId !== undefined ? this.get(node.prefabId) : undefined;
    return node.overrides.label ?? prefab?.name ?? node.uid;
  }

  private prefabFile(prefabId: string): string {
    // P0-03：绝不把 `ws:eng` 直接当文件名（Windows 会解释成 NTFS ADS）。
    // 先做窗口安全编码，再经 assertSafeFileComponent 二次校验；内容中的 id 才是权威。
    const component = encodePrefabFileComponent(prefabId);
    assertSafeFileComponent(component, "预制件文件名");
    return join(this.prefabsDir, component);
  }

  private userPrefabFile(prefabId: string): string {
    if (!this.userLibDir) {
      throw new PrefabError("user_library_not_configured", prefabId);
    }
    const component = encodePrefabFileComponent(prefabId);
    assertSafeFileComponent(component, "用户预制件文件名");
    return join(this.userLibDir, component);
  }

  private persist(def: NodePrefabDef): void {
    const previous = this.workspacePrefabs.get(def.id);
    this.workspacePrefabs.set(def.id, def);
    this.chainCache.clear();
    try {
      this.resolveChain(def.id);
      mkdirSync(this.prefabsDir, { recursive: true });
      writeFileAtomic(this.prefabFile(def.id), JSON.stringify(def, null, 2));
    } catch (err) {
      if (previous !== undefined) this.workspacePrefabs.set(def.id, previous);
      else this.workspacePrefabs.delete(def.id);
      this.chainCache.clear();
      throw err;
    }
  }

  private persistUser(def: NodePrefabDef): void {
    const previous = this.userPrefabs.get(def.id);
    this.userPrefabs.set(def.id, def);
    this.chainCache.clear();
    try {
      this.resolveChain(def.id);
      if (this.userLibDir) {
        mkdirSync(this.userLibDir, { recursive: true });
        writeFileAtomic(this.userPrefabFile(def.id), JSON.stringify(def, null, 2));
      }
    } catch (err) {
      if (previous !== undefined) this.userPrefabs.set(def.id, previous);
      else this.userPrefabs.delete(def.id);
      this.chainCache.clear();
      throw err;
    }
  }

  private normalizePrefab(raw: unknown, file: string, scope: "workspace" | "user" = "workspace"): NodePrefabDef {
    if (!isPlainObject(raw)) throw new PrefabError("invalid_prefab", { file, reason: "not_object" });
    const id = raw.id;
    if (typeof id !== "string" || id.length === 0) {
      throw new PrefabError("invalid_prefab", { file, field: "id" });
    }
    if (id.startsWith("builtin:")) {
      throw new PrefabError("cannot_shadow_builtin", { file, id });
    }
    const expectedPrefix = scope === "user" ? "user:" : "ws:";
    if (!id.startsWith(expectedPrefix)) {
      throw new PrefabError("invalid_prefab_id", { file, id, expectedPrefix });
    }
    if (scope === "user" && typeof raw.extendsPrefabId === "string" && raw.extendsPrefabId.startsWith("ws:")) {
      throw new PrefabError("invalid_user_prefab_parent", { file, id, extendsPrefabId: raw.extendsPrefabId });
    }
    if (typeof raw.name !== "string" || raw.name.length === 0) {
      throw new PrefabError("invalid_prefab", { file, field: "name" });
    }
    if (typeof raw.description !== "string") {
      throw new PrefabError("invalid_prefab", { file, field: "description" });
    }
    if (typeof raw.icon !== "string") {
      throw new PrefabError("invalid_prefab", { file, field: "icon" });
    }
    if (typeof raw.primitive !== "string" || !PRIMITIVES.has(raw.primitive)) {
      throw new PrefabError("invalid_primitive", { file, primitive: raw.primitive });
    }
    if (typeof raw.category !== "string" || !CATEGORIES.has(raw.category)) {
      throw new PrefabError("invalid_category", { file, category: raw.category });
    }
    if (typeof raw.version !== "number" || !Number.isInteger(raw.version) || raw.version < 1) {
      throw new PrefabError("invalid_prefab_version", { file, version: raw.version });
    }
    if (!isPlainObject(raw.defaults)) {
      throw new PrefabError("invalid_prefab", { file, field: "defaults" });
    }
    if (raw.extendsPrefabId !== undefined && typeof raw.extendsPrefabId !== "string") {
      throw new PrefabError("invalid_prefab", { file, field: "extendsPrefabId" });
    }
    if (raw.assetKind !== undefined && (typeof raw.assetKind !== "string" || !ASSET_KINDS.has(raw.assetKind))) {
      throw new PrefabError("invalid_prefab", { file, field: "assetKind" });
    }
    if (raw.presentation !== undefined && !isPlainObject(raw.presentation)) {
      throw new PrefabError("invalid_prefab", { file, field: "presentation" });
    }
    if (
      raw.pack !== undefined &&
      (!isPlainObject(raw.pack) || !Array.isArray(raw.pack.nodes) || !Array.isArray(raw.pack.edges))
    ) {
      throw new PrefabError("invalid_prefab", { file, field: "pack" });
    }
    if (raw.archived !== undefined && typeof raw.archived !== "boolean") {
      throw new PrefabError("invalid_prefab", { file, field: "archived" });
    }

    return {
      id,
      name: raw.name,
      description: raw.description,
      ...(raw.annotation !== undefined && isPlainObject(raw.annotation)
        ? { annotation: deepClone(raw.annotation) as NodePrefabDef["annotation"] }
        : {}),
      ...(typeof raw.aiPrompt === "string" && raw.aiPrompt.trim().length > 0
        ? { aiPrompt: raw.aiPrompt.trim() }
        : {}),
      ...(raw.canonical !== undefined && isPlainObject(raw.canonical)
        ? { canonical: deepClone(raw.canonical) as NodePrefabDef["canonical"] }
        : {}),
      category: raw.category as NodePrefabDef["category"],
      icon: raw.icon,
      primitive: raw.primitive as NodePrimitive,
      version: raw.version,
      defaults: deepClone(raw.defaults) as Partial<NodeConfig>,
      builtin: false,
      ...(raw.extendsPrefabId !== undefined
        ? { extendsPrefabId: raw.extendsPrefabId as string }
        : {}),
      ...(raw.assetKind !== undefined ? { assetKind: raw.assetKind as PrefabAssetKind } : {}),
      ...(raw.presentation !== undefined
        ? { presentation: deepClone(raw.presentation) as PrefabPresentationDefaults }
        : {}),
      ...(raw.pack !== undefined ? { pack: deepClone(raw.pack) as unknown as PrefabPackDef } : {}),
      ...(raw.archived !== undefined ? { archived: raw.archived as boolean } : {}),
    };
  }

  private effectiveAssetKind(def: NodePrefabDef): PrefabAssetKind {
    if (def.assetKind !== undefined) return def.assetKind;
    if (def.primitive === "subgraph") {
      if (def.defaults?.subgraph?.mode === "chamber") return "chamber";
      if (def.extendsPrefabId !== undefined) {
        try {
          const chain = this.resolveChain(def.id);
          for (let i = chain.length - 1; i >= 0; i--) {
            const cur = chain[i];
            if (cur.assetKind !== undefined) return cur.assetKind;
            if (cur.defaults?.subgraph?.mode === "chamber") return "chamber";
          }
        } catch {
          /* 损坏链由 loadAll/resolveChain 负责报错 */
        }
      }
    }
    return resolvePrefabAssetKind(def);
  }
}

/** 受控嵌套对象浅合并；标量与数组整值覆盖；undefined 删除子键。 */
function mergeConfig(
  target: Record<string, unknown>,
  patch: Record<string, unknown>,
  state: MergeState,
): Record<string, unknown> {
  for (const key of Object.keys(patch)) {
    const value = patch[key];
    if (key === "snapshotBeforeRun" && value !== undefined) state.explicitSnapshot = true;

    if (value === undefined) {
      delete target[key];
      continue;
    }
    if (NESTED_CONFIG_KEYS.has(key)) {
      const merged = isPlainObject(target[key]) ? deepClone(target[key]) : {};
      const patchObj = isPlainObject(value) ? value : {};
      for (const subKey of Object.keys(patchObj)) {
        const subValue = patchObj[subKey];
        if (subValue === undefined) {
          delete merged[subKey];
        } else if (
          key === "source" &&
          subKey === "web" &&
          isPlainObject(merged[subKey]) &&
          isPlainObject(subValue)
        ) {
          const mergedWeb = deepClone(merged[subKey] as Record<string, unknown>);
          for (const webKey of Object.keys(subValue)) {
            const webVal = subValue[webKey];
            if (webVal === undefined) delete mergedWeb[webKey];
            else mergedWeb[webKey] = deepClone(webVal);
          }
          merged[subKey] = mergedWeb;
        } else {
          merged[subKey] = deepClone(subValue);
        }
      }
      target[key] = merged;
    } else {
      target[key] = deepClone(value);
    }
  }
  return target;
}

/** 预制件 id → Windows 安全文件名：冒号升为双下划线，其余非法字符十六进制转义。 */
export function encodePrefabFileComponent(prefabId: string): string {
  const encoded = prefabId
    .replace(/:/g, "__")
    .replace(/[^A-Za-z0-9._-]/g, (ch) => `_x${(ch.codePointAt(0) ?? 0).toString(16)}_`);
  return `${encoded}.prefab.json`;
}

function categoryFor(primitive: NodePrimitive): NodePrefabDef["category"] {
  switch (primitive) {
    case "source":
    case "sink":
      return "boundary";
    case "judge":
      return "judge";
    case "gate":
      return "control";
    case "worker":
      return "agent";
    case "script":
    case "subgraph":
      return "custom";
  }
}
