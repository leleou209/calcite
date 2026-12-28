/**
 * @calcite/daemon —— 多目录资源引入器注册表（Wave 7 · Track B / W7-2）。
 *
 * 存储：`<workspaceDir>/.calcite/mounts.json`（原子写 0600，Windows 句柄重试）。
 * 四层安全解析 `resolveUri`：
 *   1. 解析 `@<alias>/<rel>` 或 `mount://<alias>/<rel>`（`workspace` 为只读回退）；
 *   2. `assertSafeRelativePath` + 显式拦截 Windows ADS `:` 与 `\0`；
 *   3. 权限取交集 `min(mount.access, grant.access)`；传入 nodeGrants 时未授权直接拒绝；
 *   4. `realpathSync` 二次校验，目标不得逃逸出挂载真实根（防 Symlink 逃逸）。
 *
 * 铁律：`remove` 绝不删磁盘文件；`add` 目录不存在 422、重名 409；一切非法参数 fail-loud。
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseOfficeFile, type ParsedOfficeDoc } from "@calcite/node-agent";
import {
  assertSafeFileComponent,
  assertSafeId,
  resolveWithin,
  type MountTreeEntry,
} from "@calcite/contract";
import type {
  MediaAttachment,
  MountAccess,
  MountEntry,
  MountListResult,
  MountTreeResult,
} from "@calcite/rpc";
import {
  MountError,
  assertSafeMountAlias,
  assertSafeMountRel,
  attachmentKindOf,
  isMountEntryLike,
  makeAttachment,
  mediaKindOf,
  mimeTypeOf,
  minAccess,
  normalizeAccess,
  normalizeKind,
  normalizeStringList,
  normalizeVcsStrategy,
  parseMountUri,
  resolveExternalWorktreeRoot,
  sanitizeFileName,
  savePastedImageAsset,
  trimIncompleteUtf8Tail,
  writeTextAtomic0600,
  type MountDomainCode,
} from "./mount-helpers.ts";

export { MountError, assertSafeMountAlias, mediaKindOf, mimeTypeOf, resolveExternalWorktreeRoot, type MountDomainCode };

/** 读/浏览类操作允许内置只读伪挂载 `workspace`；写/注册类仍严格禁用保留别名。 */
function assertSafeBrowseAlias(alias: string): void {
  if (alias === "workspace") return;
  assertSafeMountAlias(alias);
}

// ── 噪声目录、OS 系统垃圾文件与浏览上限 ──
const TREE_SKIP_DIRS_BASE = new Set([".git", "node_modules", "dist"]);
const TREE_SKIP_DIRS = new Set([...TREE_SKIP_DIRS_BASE, ".calcite"]);
const TREE_SKIP_FILES = new Set(["desktop.ini", "thumbs.db", ".ds_store"]);
const TREE_LIMIT = 500;

const SENSITIVE_MOUNT_FILES = new Set([
  "daemon.lock",
  "auth.json",
  "models-store.json",
  "daemon.token",
]);

function isSensitiveMountRelPath(relPath: string): boolean {
  const segs = relPath
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((s) => s.replace(/[. ]+$/, "").toLowerCase());
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i]!;
    if (SENSITIVE_MOUNT_FILES.has(seg)) return true;
    if (seg === ".calcite" && segs[i + 1] === "agent") return true;
    if (seg === ".calcite" && segs[i + 1] === "automations" && segs[i + 2] === "secrets.json") return true;
  }
  return false;
}

/** 节点对挂载的授权（运行时按节点注入）。 */
export interface MountNodeGrant {
  alias: string;
  access: MountAccess;
  subpaths?: string[];
}

export interface ResolveMountUriOptions {
  nodeGrants?: MountNodeGrant[];
  /** 为 true 时允许目标叶文件/中间子目录尚不存在（用于 write 目标预检，仍校验挂载根与最近已存在祖先的 realpath）。 */
  allowNonExistent?: boolean;
}

export interface ResolvedMountTarget {
  alias: string;
  mount: MountEntry;
  absolutePath: string;
  /** realpath 二次校验后的真实路径。 */
  realPath: string;
  access: MountAccess;
  uri: string;
}

/**
 * 多目录资源引入器注册表。每个工作区一个实例（热切换项目时自然切换到新项目的 mounts.json）。
 */
export class MountRegistry {
  readonly workspaceDir: string;
  private readonly file: string;

  constructor(workspaceDir: string) {
    if (typeof workspaceDir !== "string" || workspaceDir.length === 0) {
      throw new Error("MountRegistry 需要非空 workspaceDir");
    }
    this.workspaceDir = resolve(workspaceDir);
    this.file = join(this.workspaceDir, ".calcite", "mounts.json");
  }

  // ── 存储 ──
  private readAll(): MountEntry[] {
    if (!existsSync(this.file)) return [];
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (err) {
      throw new MountError("INVALID_ARGUMENT", `mounts.json 损坏：${(err as Error).message}`);
    }
    if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { mounts?: unknown }).mounts)) {
      throw new MountError("INVALID_ARGUMENT", "mounts.json 结构非法（缺少 mounts 数组）");
    }
    return (raw as { mounts: unknown[] }).mounts.filter(isMountEntryLike);
  }

  private writeAll(entries: MountEntry[]): void {
    writeTextAtomic0600(this.file, JSON.stringify({ schemaVersion: 1, mounts: entries }, null, 2));
  }

  private find(alias: string): MountEntry | undefined {
    return this.readAll().find((e) => e.alias === alias);
  }

  private probe(entry: MountEntry): MountEntry {
    let exists = false;
    let isGitRepo = false;
    try {
      exists = statSync(entry.path).isDirectory();
    } catch {
      exists = false;
    }
    if (exists) isGitRepo = existsSync(join(entry.path, ".git"));
    return { ...entry, exists, isGitRepo };
  }

  /** `workspace` 只读回退伪挂载。 */
  private workspacePseudoEntry(): MountEntry {
    return {
      alias: "workspace",
      label: "工作区",
      path: this.workspaceDir,
      kind: "folder",
      access: "readonly",
      enabled: true,
      addedAt: 0,
    };
  }

  private lookupMount(alias: string): MountEntry {
    if (alias === "workspace") return this.workspacePseudoEntry();
    const entry = this.find(alias);
    if (entry === undefined) throw new MountError("RESOURCE_NOT_FOUND", `挂载不存在：${alias}`);
    return entry;
  }

  private realRoot(mount: MountEntry): string {
    try {
      return realpathSync(mount.path);
    } catch {
      throw new MountError("RESOURCE_NOT_FOUND", `挂载根不存在：${mount.path}`);
    }
  }

  // ── 四层安全解析 ──
  resolveUri(
    uri: string,
    op: "read" | "write",
    nodeGrantsOrOpts?: MountNodeGrant[] | ResolveMountUriOptions,
    extraOpts?: { allowNonExistent?: boolean },
  ): ResolvedMountTarget {
    if (op !== "read" && op !== "write") {
      throw new MountError("INVALID_ARGUMENT", `非法挂载操作：${JSON.stringify(op)}`);
    }
    const nodeGrants = Array.isArray(nodeGrantsOrOpts) ? nodeGrantsOrOpts : nodeGrantsOrOpts?.nodeGrants;
    const allowNonExistent =
      extraOpts?.allowNonExistent === true ||
      (!Array.isArray(nodeGrantsOrOpts) && nodeGrantsOrOpts?.allowNonExistent === true);

    const parsed = parseMountUri(uri);
    if (parsed === undefined) throw new MountError("INVALID_ARGUMENT", `非法挂载 URI（需 @<alias>/<rel> 或 mount://<alias>/<rel>）：${JSON.stringify(uri)}`);
    const { alias, rel } = parsed;
    // 第二层：相对路径 / ADS / 空字符与敏感文件拦截。
    assertSafeMountRel(rel);
    if (isSensitiveMountRelPath(rel)) {
      throw new MountError("FORBIDDEN", `禁止访问受保护敏感文件：${rel}`);
    }

    const mount = this.lookupMount(alias);
    if (!mount.enabled) throw new MountError("FORBIDDEN", `挂载已禁用：${alias}`);

    // 第三层：权限取交集。
    let effective: MountAccess = mount.access;
    if (nodeGrants !== undefined) {
      const grant = nodeGrants.find((g) => g.alias === alias);
      if (grant === undefined) throw new MountError("FORBIDDEN", `节点未授权挂载：${alias}`);
      effective = minAccess(mount.access, grant.access);
      if (grant.subpaths !== undefined && grant.subpaths.length > 0) {
        const norm = rel.split("\\").join("/");
        const covered = grant.subpaths.some((sp) => {
          const prefix = sp.replace(/\\/g, "/").replace(/\/+$/, "");
          return norm === prefix || norm.startsWith(`${prefix}/`);
        });
        if (!covered) throw new MountError("FORBIDDEN", `节点授权子路径不覆盖：${rel}`);
      }
    }
    if (op === "write" && effective !== "readwrite") {
      throw new MountError("FORBIDDEN", `挂载只读，禁止写入：${alias}`);
    }

    // 第四层：realpath 二次校验，防 Symlink 逃逸。
    const rootReal = this.realRoot(mount);
    const targetAbs = resolve(mount.path, rel);
    let targetReal: string;
    try {
      targetReal = realpathSync(targetAbs);
    } catch {
      if (!allowNonExistent) {
        throw new MountError("RESOURCE_NOT_FOUND", `挂载目标不存在：${uri}`);
      }
      const targetAbsFromRoot = resolve(rootReal, rel);
      if (targetAbsFromRoot !== rootReal) {
        try {
          resolveWithin(rootReal, targetAbsFromRoot);
        } catch {
          throw new MountError("FORBIDDEN", `挂载目标逃逸出挂载根：${uri}`);
        }
      }
      // 向上回溯至最近已存在祖先目录做 realpath 校验，同时拦截悬空符号链接。
      let existingAncestor = targetAbsFromRoot;
      const missingSegments: string[] = [];
      while (!existsSync(existingAncestor)) {
        try {
          if (lstatSync(existingAncestor).isSymbolicLink()) {
            throw new MountError("FORBIDDEN", `挂载目标包含悬空符号链接：${uri}`);
          }
        } catch (err) {
          if (err instanceof MountError) throw err;
        }
        const parent = dirname(existingAncestor);
        if (parent === existingAncestor) {
          throw new MountError("RESOURCE_NOT_FOUND", `挂载目标不存在：${uri}`);
        }
        missingSegments.unshift(basename(existingAncestor));
        existingAncestor = parent;
      }
      const ancestorReal = realpathSync(existingAncestor);
      if (ancestorReal !== rootReal) {
        try {
          resolveWithin(rootReal, ancestorReal);
        } catch {
          throw new MountError("FORBIDDEN", `挂载目标祖先符号链接逃逸出挂载根：${uri}`);
        }
      }
      targetReal = missingSegments.length > 0 ? join(ancestorReal, ...missingSegments) : ancestorReal;
    }
    // 根目录自身合法（resolveWithin 视空相对路径为逃逸，需单独放行）。
    if (targetReal !== rootReal) {
      try {
        resolveWithin(rootReal, targetReal);
      } catch {
        throw new MountError("FORBIDDEN", `挂载目标逃逸出挂载根：${uri}`);
      }
      const realRel = relative(rootReal, targetReal);
      if (isSensitiveMountRelPath(realRel)) {
        throw new MountError("FORBIDDEN", `禁止访问受保护敏感文件：${uri}`);
      }
    }

    return {
      alias,
      mount,
      absolutePath: targetAbs,
      realPath: targetReal,
      access: effective,
      uri: `mount://${alias}/${rel}`,
    };
  }

  /** W23 Stage 4 (P1-9)：解析可写挂载目标（允许叶文件或中间子目录尚不存在）。 */
  resolveUriForWrite(uri: string, nodeGrants?: MountNodeGrant[]): ResolvedMountTarget {
    return this.resolveUri(uri, "write", {
      ...(nodeGrants !== undefined ? { nodeGrants } : {}),
      allowNonExistent: true,
    });
  }

  /**
   * Wave 10 · W10-2：工作台编辑器写入/新建文件（支持文本与二进制图片）。
   * - `@workspace` 默认可写，但严格禁止写入 `.calcite/` 与 `.git/` 内部目录；
   * - 外部挂载必须 `enabled && access === "readwrite"`，否则 403 FORBIDDEN；
   * - 逐层校验最近已存在祖先目录的 `realpathSync`，杜绝 Symlink 逃逸，原子落盘。
   */
  writeFile(alias: string, rel: string, data: Buffer): { uri: string; sizeBytes: number; mimeType: string } {
    assertSafeBrowseAlias(alias);
    if (typeof rel !== "string" || rel.trim().length === 0) {
      throw new MountError("INVALID_ARGUMENT", "文件路径不能为空");
    }
    assertSafeMountRel(rel);
    const normRel = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const rawSegs = normRel.split("/").filter(Boolean);
    for (const seg of rawSegs) {
      const normalizedSeg = seg.replace(/[. ]+$/, "").toLowerCase();
      if (
        normalizedSeg === ".calcite" ||
        normalizedSeg === ".git" ||
        SENSITIVE_MOUNT_FILES.has(normalizedSeg)
      ) {
        throw new MountError("FORBIDDEN", `禁止直接写入系统保留目录或敏感文件：${seg}`);
      }
    }
    if (isSensitiveMountRelPath(normRel)) {
      throw new MountError("FORBIDDEN", `禁止直接写入系统敏感路径：${normRel}`);
    }

    const mount = this.lookupMount(alias);
    if (!mount.enabled) throw new MountError("FORBIDDEN", `挂载已禁用：${alias}`);
    if (alias !== "workspace" && mount.access !== "readwrite") {
      throw new MountError("FORBIDDEN", `挂载 @${alias} 为只读（RO），请先切换为可写或另存到 @workspace`);
    }

    const rootReal = this.realRoot(mount);
    const targetAbs = resolve(rootReal, normRel);
    try {
      resolveWithin(rootReal, targetAbs);
    } catch {
      throw new MountError("FORBIDDEN", `写入路径逃逸出挂载根：${normRel}`);
    }

    // 逐级 lstat 拦截悬空/恶意符号链接（existsSync 对悬空符号链接返回 false，必须用 lstatSync）
    let curCheck = targetAbs;
    while (curCheck !== rootReal) {
      try {
        const st = lstatSync(curCheck);
        if (st.isSymbolicLink()) {
          throw new MountError("FORBIDDEN", `禁止经符号链接写入目标路径：${normRel}`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      }
      const parent = dirname(curCheck);
      if (parent === curCheck) break;
      curCheck = parent;
    }

    // 向上回溯最近的已存在目录，做 realpath 防符号链接逃逸与重定向至保留目录校验
    let ancestor = dirname(targetAbs);
    while (!existsSync(ancestor)) {
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    const ancestorReal = realpathSync(ancestor);
    if (ancestorReal !== rootReal) {
      try {
        resolveWithin(rootReal, ancestorReal);
      } catch {
        throw new MountError("FORBIDDEN", `目标目录符号链接逃逸出挂载根：${normRel}`);
      }
      const postRel = relative(rootReal, ancestorReal).replace(/\\/g, "/");
      for (const seg of postRel.split("/").filter(Boolean)) {
        const low = seg.replace(/[. ]+$/, "").toLowerCase();
        if (low === ".calcite" || low === ".git" || SENSITIVE_MOUNT_FILES.has(low)) {
          throw new MountError("FORBIDDEN", `目标目录解析后命中受保护目录：${normRel}`);
        }
      }
    }

    const dirPath = dirname(targetAbs);
    mkdirSync(dirPath, { recursive: true });
    // 若目标文件已存在（含悬空符号链接），拒绝覆盖符号链接或目录
    try {
      const lst = lstatSync(targetAbs);
      if (lst.isSymbolicLink() || lst.isDirectory()) {
        throw new MountError("FORBIDDEN", `目标路径不可写入（符号链接或目录）：${normRel}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    const tmp = join(dirPath, `.${basename(targetAbs)}.${process.pid}.${Date.now()}.tmp`);
    writeFileSync(tmp, data);
    try {
      renameSync(tmp, targetAbs);
    } catch {
      // Windows 偶发占用回退直写并清理临时文件
      writeFileSync(targetAbs, data);
      try { rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
    }
    return {
      uri: `mount://${alias}/${normRel}`,
      sizeBytes: data.length,
      mimeType: mimeTypeOf(normRel),
    };
  }

  // ── CRUD ──
  list(): MountListResult {
    const mounts = this.readAll()
      .map((e) => this.probe(e))
      .sort((a, b) => a.alias.localeCompare(b.alias));
    return { workspaceDir: this.workspaceDir, mounts };
  }

  add(input: Record<string, unknown>): MountEntry {
    const alias = input.alias;
    assertSafeMountAlias(alias as string);
    if (this.find(alias as string) !== undefined) {
      throw new MountError("ALREADY_EXISTS", `挂载别名已存在：${alias}`);
    }
    const path = input.path;
    if (typeof path !== "string" || path.length === 0) {
      throw new MountError("INVALID_ARGUMENT", "path 必须是非空字符串");
    }
    const abs = resolve(path);
    let st;
    try {
      st = statSync(abs);
    } catch {
      throw new MountError("UNPROCESSABLE_ENTITY", `目录不存在：${abs}`);
    }
    if (!st.isDirectory()) throw new MountError("UNPROCESSABLE_ENTITY", `路径不是文件夹：${abs}`);

    const entry: MountEntry = {
      alias: alias as string,
      label: typeof input.label === "string" && input.label.length > 0 ? input.label : (alias as string),
      path: abs,
      kind: normalizeKind(input.kind),
      access: normalizeAccess(input.access),
      ...(input.include !== undefined ? { include: normalizeStringList(input.include, "include") } : {}),
      ...(input.exclude !== undefined ? { exclude: normalizeStringList(input.exclude, "exclude") } : {}),
      ...(input.vcsStrategy !== undefined ? { vcsStrategy: normalizeVcsStrategy(input.vcsStrategy) } : {}),
      enabled: input.enabled === undefined ? true : Boolean(input.enabled),
      addedAt: Date.now(),
    };
    const all = this.readAll();
    all.push(entry);
    this.writeAll(all);
    return this.probe(entry);
  }

  update(input: Record<string, unknown>): MountEntry {
    const alias = input.alias;
    assertSafeMountAlias(alias as string);
    const all = this.readAll();
    const idx = all.findIndex((e) => e.alias === alias);
    if (idx < 0) throw new MountError("RESOURCE_NOT_FOUND", `挂载不存在：${alias}`);
    const next: MountEntry = { ...all[idx]! };
    if (input.label !== undefined) {
      if (typeof input.label !== "string") throw new MountError("INVALID_ARGUMENT", "label 必须是字符串");
      next.label = input.label;
    }
    if (input.kind !== undefined) next.kind = normalizeKind(input.kind);
    if (input.access !== undefined) next.access = normalizeAccess(input.access);
    if (input.include !== undefined) next.include = normalizeStringList(input.include, "include");
    if (input.exclude !== undefined) next.exclude = normalizeStringList(input.exclude, "exclude");
    if (input.enabled !== undefined) next.enabled = Boolean(input.enabled);
    if (input.vcsStrategy !== undefined) next.vcsStrategy = normalizeVcsStrategy(input.vcsStrategy);
    all[idx] = next;
    this.writeAll(all);
    return this.probe(next);
  }

  /** 仅移除注册项，绝不删除磁盘文件。 */
  remove(alias: string): { ok: true; alias: string } {
    assertSafeMountAlias(alias);
    const all = this.readAll();
    const idx = all.findIndex((e) => e.alias === alias);
    if (idx < 0) throw new MountError("RESOURCE_NOT_FOUND", `挂载不存在：${alias}`);
    all.splice(idx, 1);
    this.writeAll(all);
    return { ok: true, alias };
  }

  // ── 目录懒浏览 ──
  tree(input: Record<string, unknown>): MountTreeResult & { depth: number; entries: MountTreeEntry[] } {
    const alias = input.alias;
    assertSafeBrowseAlias(alias as string);
    const subPath = typeof input.subPath === "string" ? input.subPath : "";
    if (subPath.length > 0) assertSafeMountRel(subPath);
    const depth = input.depth === undefined ? 1 : Number(input.depth);
    if (!Number.isInteger(depth) || depth < 0) {
      throw new MountError("INVALID_ARGUMENT", `depth 必须是非负整数：${JSON.stringify(input.depth)}`);
    }
    const mediaOnly = Boolean(input.mediaOnly);
    const includeHidden = Boolean(input.includeHidden);
    // 工作区感知场景（助手浏览 @workspace）需要看到 .calcite 下的图定义 / 运行留档 / 产物，
    // 否则助手永远“看不到项目文件”。外部挂载仍默认跳过 .calcite。
    const skipDirs = input.includeCalcite === true ? TREE_SKIP_DIRS_BASE : TREE_SKIP_DIRS;

    const resolved = this.resolveUri(`mount://${alias}/${subPath}`, "read");
    let st;
    try {
      st = statSync(resolved.realPath);
    } catch {
      throw new MountError("RESOURCE_NOT_FOUND", `目录不存在：${resolved.uri}`);
    }
    if (!st.isDirectory()) throw new MountError("INVALID_ARGUMENT", `tree 目标必须是目录：${resolved.uri}`);

    const entries: MountTreeEntry[] = [];
    const walk = (dirReal: string, relBase: string, level: number): void => {
      if (level > depth || entries.length >= TREE_LIMIT) return;
      let names: string[];
      try {
        names = readdirSync(dirReal);
      } catch {
        return;
      }
      for (const name of names) {
        if (entries.length >= TREE_LIMIT) break;
        // 目录名本身也走 ADS / 穿越防线（虽然目录名来自 readdir，仍 fail-loud）。
        if (name.includes("\0") || name.includes(":")) continue;
        const lower = name.toLowerCase();
        if (!includeHidden && (TREE_SKIP_FILES.has(lower) || name.startsWith("~$"))) continue;
        const childReal = join(dirReal, name);
        let lst;
        try {
          lst = lstatSync(childReal);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink()) continue; // 不跟随符号链接，杜绝逃逸
        const childRel = relBase ? `${relBase}/${name}` : name;
        if (lst.isDirectory()) {
          if (skipDirs.has(name)) continue;
          // mediaOnly 跨层递归（depth > 1）时不把中间目录混进平铺媒体列表；单层浏览（depth === 1）保留目录供下钻。
          if (!mediaOnly || depth === 1) {
            entries.push({
              name,
              relativePath: childRel,
              uri: `mount://${alias}/${childRel}`,
              kind: "dir",
              depth: level,
              parentPath: relBase,
              mtimeMs: lst.mtimeMs,
            });
          }
          walk(childReal, childRel, level + 1);
        } else if (lst.isFile()) {
          const mediaKind = mediaKindOf(name);
          if (mediaOnly && mediaKind !== "image" && mediaKind !== "video" && mediaKind !== "audio") continue;
          entries.push({
            name,
            relativePath: childRel,
            uri: `mount://${alias}/${childRel}`,
            kind: "file",
            depth: level,
            parentPath: relBase,
            mediaKind,
            mimeType: mimeTypeOf(name),
            sizeBytes: lst.size,
            mtimeMs: lst.mtimeMs,
          });
        }
      }
    };
    walk(resolved.realPath, subPath, 1);
    entries.sort((a, b) => {
      const depthDiff = (a.depth ?? 1) - (b.depth ?? 1);
      if (depthDiff !== 0) return depthDiff;
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.relativePath.localeCompare(b.relativePath);
    });
    return { alias: alias as string, subPath, depth, entries: entries.slice(0, TREE_LIMIT) };
  }

  // ── 文本读取（严格有界 readSync，防超大文件撑爆 Daemon 内存）──
  readText(input: Record<string, unknown>): {
    uri: string;
    content: string;
    truncated: boolean;
    sizeBytes: number;
  } {
    const alias = input.alias;
    assertSafeBrowseAlias(alias as string);
    const relativePath = input.relativePath;
    if (typeof relativePath !== "string" || relativePath.length === 0) {
      throw new MountError("INVALID_ARGUMENT", "relativePath 必须是非空字符串");
    }
    const rawMax = input.maxBytes === undefined ? 256 * 1024 : Number(input.maxBytes);
    if (!Number.isFinite(rawMax) || rawMax <= 0) {
      throw new MountError("INVALID_ARGUMENT", `maxBytes 必须是正数：${JSON.stringify(input.maxBytes)}`);
    }
    const maxBytes = Math.max(1, Math.min(Math.floor(rawMax), 4 * 1024 * 1024));
    const resolved = this.resolveUri(`mount://${alias}/${relativePath}`, "read");
    let st;
    try {
      st = statSync(resolved.realPath);
    } catch {
      throw new MountError("RESOURCE_NOT_FOUND", `文件不存在：${resolved.uri}`);
    }
    if (!st.isFile()) throw new MountError("RESOURCE_NOT_FOUND", `不是文件：${resolved.uri}`);
    const sizeBytes = st.size;
    const toRead = Math.min(sizeBytes, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    if (toRead > 0) {
      const fd = openSync(resolved.realPath, "r");
      try {
        while (offset < toRead) {
          const n = readSync(fd, buf, offset, toRead - offset, offset);
          if (n <= 0) break;
          offset += n;
        }
      } finally {
        closeSync(fd);
      }
    }
    const truncated = sizeBytes > offset;
    let slice: Buffer = buf.subarray(0, offset);
    if (slice.subarray(0, Math.min(slice.length, 8192)).includes(0)) {
      throw new MountError("UNPROCESSABLE_ENTITY", `二进制文件拒绝作为文本读取：${resolved.uri}`);
    }
    if (truncated && slice.length > 0) {
      slice = trimIncompleteUtf8Tail(slice);
    }
    return { uri: resolved.uri, content: slice.toString("utf8"), truncated, sizeBytes };
  }

  // ── 素材引入 ──
  importLocalAsset(input: Record<string, unknown>): MediaAttachment {
    const graphId = input.graphId;
    try {
      assertSafeId(graphId as string, "graphId");
    } catch (err) {
      throw new MountError("INVALID_ARGUMENT", (err as Error).message);
    }

    const rawBase64 = typeof input.dataBase64 === "string" ? input.dataBase64.trim() : "";
    if (rawBase64.length > 0) {
      return savePastedImageAsset(this.workspaceDir, graphId as string, rawBase64, input.name);
    }

    const sourcePath = input.sourcePath;
    if (typeof sourcePath !== "string" || sourcePath.length === 0) {
      throw new MountError("INVALID_ARGUMENT", "sourcePath 必须是非空字符串");
    }
    const abs = resolve(sourcePath);
    let st;
    try {
      st = statSync(abs);
    } catch {
      throw new MountError("RESOURCE_NOT_FOUND", `源文件不存在：${abs}`);
    }
    if (!st.isFile()) throw new MountError("UNPROCESSABLE_ENTITY", `源路径不是文件：${abs}`);

    const buf = readFileSync(abs);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const name = basename(abs);
    const mimeType = mimeTypeOf(name);
    const kind = attachmentKindOf(name);

    const mountAlias = typeof input.mountAlias === "string" && input.mountAlias.length > 0
      ? input.mountAlias
      : undefined;

    if (mountAlias !== undefined) {
      assertSafeMountAlias(mountAlias);
      const mount = this.lookupMount(mountAlias);
      if (!mount.enabled) throw new MountError("FORBIDDEN", `挂载已禁用：${mountAlias}`);
      const rootReal = this.realRoot(mount);
      let real: string;
      try {
        real = realpathSync(abs);
      } catch {
        throw new MountError("RESOURCE_NOT_FOUND", `源文件不存在：${abs}`);
      }
      const rel = relative(rootReal, real);
      if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) {
        throw new MountError("FORBIDDEN", `源文件不在挂载内：${mountAlias}`);
      }
      const relPosix = rel.split(sep).join("/");
      return makeAttachment({
        uri: `mount://${mountAlias}/${relPosix}`,
        name,
        mimeType,
        kind,
        sha256,
        sizeBytes: st.size,
      });
    }

    const fileName = `${sha256.slice(0, 12)}-${sanitizeFileName(name)}`;
    const assetsDir = join(this.workspaceDir, ".calcite", "graphs", graphId as string, "assets");
    mkdirSync(assetsDir, { recursive: true });
    const dest = join(assetsDir, fileName);
    assertSafeFileComponent(fileName, "素材文件名");
    writeFileSync(dest, buf);
    return makeAttachment({
      uri: `assets/${fileName}`,
      name,
      mimeType,
      kind,
      sha256,
      sizeBytes: st.size,
    });
  }

  /** W14：在读写挂载（含 @workspace）内安全创建新文件夹。 */
  mkdir(input: Record<string, unknown>): { uri: string; relativePath: string; created: boolean } {
    const alias = input.alias;
    assertSafeBrowseAlias(alias as string);
    const normRel = (typeof input.relativePath === "string" ? input.relativePath : "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!normRel) throw new MountError("INVALID_ARGUMENT", "文件夹名称不能为空");
    const segments = normRel.split("/");
    if (segments.some((seg) => seg.trim().length === 0)) throw new MountError("INVALID_ARGUMENT", "文件夹名称不能为空");
    if (normRel.includes("..") || segments.includes(".") || /[:*?"<>|\0]/.test(normRel)) {
      throw new MountError("INVALID_ARGUMENT", '文件夹名称不能包含 .. 或 : * ? " < > | 等非法字符');
    }
    assertSafeMountRel(normRel);
    const firstSeg = normRel.split("/")[0] ?? "";
    if (firstSeg === ".calcite" || firstSeg === ".git") throw new MountError("FORBIDDEN", `禁止在系统保留目录内新建文件夹：${firstSeg}`);

    const mount = this.lookupMount(alias as string);
    if (!mount.enabled) throw new MountError("FORBIDDEN", `挂载已禁用：${alias}`);
    if (alias !== "workspace" && mount.access !== "readwrite") throw new MountError("FORBIDDEN", `挂载 @${alias} 为只读（RO），禁止新建文件夹`);

    const rootReal = this.realRoot(mount);
    const targetAbs = resolve(rootReal, normRel);
    try { resolveWithin(rootReal, targetAbs); } catch { throw new MountError("FORBIDDEN", `目录路径逃逸出挂载根：${normRel}`); }

    let ancestor = dirname(targetAbs);
    while (!existsSync(ancestor)) {
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    const ancestorReal = realpathSync(ancestor);
    if (ancestorReal !== rootReal) {
      try { resolveWithin(rootReal, ancestorReal); } catch { throw new MountError("FORBIDDEN", `目标目录符号链接逃逸出挂载根：${normRel}`); }
    }
    const existed = existsSync(targetAbs);
    mkdirSync(targetAbs, { recursive: true });
    return { uri: `mount://${alias}/${normRel}`, relativePath: normRel, created: !existed };
  }

  /** W14：解析挂载内的 PDF / Word (.docx) / PPT (.pptx) / Excel (.xlsx) / CSV 为结构化文档。 */
  parseOffice(input: Record<string, unknown>): ParsedOfficeDoc & { uri: string; absPath: string } {
    const alias = input.alias;
    assertSafeBrowseAlias(alias as string);
    const relativePath = typeof input.relativePath === "string" ? input.relativePath : "";
    if (!relativePath) {
      throw new MountError("INVALID_ARGUMENT", "relativePath 必须是非空相对路径");
    }
    const resolved = this.resolveUri(`mount://${alias}/${relativePath}`, "read");
    if (!existsSync(resolved.realPath)) {
      throw new MountError("RESOURCE_NOT_FOUND", `文件不存在：${resolved.uri}`);
    }
    const parsed = parseOfficeFile(resolved.realPath);
    return { ...parsed, uri: resolved.uri, absPath: resolved.realPath };
  }
}
