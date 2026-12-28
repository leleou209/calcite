/**
 * Wave 23 · W23-1 / W23-2 统一路径与挂载安全围栏（PiNodeExecutorV2 与 ScriptNodeExecutor 共用）。
 *
 * 硬不变量：
 * 1. 所有文件读写必须经 `realpathSync` 逐级解析最近存在祖先目录，彻底封死符号链接逃逸；
 * 2. 强制封禁 `.calcite/`、`.git/` 与 `agentDir`（含 `auth.json` 等明文凭据目录）；
 * 3. 严格区分读权限（cwd + readonly/readwrite 授权挂载）与写权限（仅 cwd + readwrite 授权挂载）；
 * 4. `allowWrite === false`（readonly 模式）严禁任何写盘操作。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export interface SandboxMount {
  alias: string;
  rootDir: string;
  access: "readonly" | "readwrite";
}

export interface PathSandboxOptions {
  /** 当前节点执行根目录（主工作区或隔离 Worktree）。 */
  cwd: string;
  /** 可选额外授权挂载列表（带 readonly / readwrite 权限）。 */
  mounts?: readonly SandboxMount[];
  /**
   * 经图连线显式传入本节点的只读文件白名单（精确单文件最小权限授权，如拖入画布并连线的 mount:// 附件）。
   * - 仅允许 `mode === "read"` 且规范化真实路径**精确匹配**文件本身；
   * - 严禁外溢到同目录兄弟文件，严禁写操作，仍严格服从 `blockedRoots` 与 `.git`/`.calcite` 封禁。
   */
  allowedReadFiles?: readonly string[];
  /** 明确禁止访问的宿主敏感根目录（默认附加 agentDir 与 ~/.calcite/agent）。 */
  blockedRoots?: readonly string[];
  /** 是否允许写操作（默认 true；toolMode === "readonly" 必须传 false）。 */
  allowWrite?: boolean;
  /** 可选 agentDir，显式纳入封禁根。 */
  agentDir?: string;
  /**
   * GV-1：硬性文件写白名单（工作区相对路径/目录前缀/glob，如 `["src/math.ts", "tests/**"]`）。
   * 非空时，任何写/改/删越出白名单均在落盘前立即抛出 `OUTSIDE_OWNED_PATHS`（读权限不受限）。
   */
  writeAllowlist?: readonly string[];
}

export type SandboxErrorCode =
  | "SANDBOX_INVALID_PATH"
  | "SANDBOX_READONLY_MODE"
  | "SANDBOX_FORBIDDEN_INTERNAL"
  | "SANDBOX_BLOCKED_ROOT"
  | "SANDBOX_READONLY_MOUNT"
  | "SANDBOX_OUTSIDE_ROOT"
  | "OUTSIDE_OWNED_PATHS";

export class SandboxAccessError extends Error {
  readonly code: SandboxErrorCode;
  readonly targetPath: string;

  constructor(code: SandboxErrorCode, targetPath: string, message: string) {
    super(message);
    this.name = "SandboxAccessError";
    this.code = code;
    this.targetPath = targetPath;
  }
}

const CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

function normalizeKey(absPath: string): string {
  const clean = resolve(absPath);
  return CASE_INSENSITIVE ? clean.toLowerCase() : clean;
}

/** 规整工作区相对 ownedPaths / writeAllowlist 匹配模式（POSIX 分隔符、去掉前导 ./ 或 /）。 */
export function normalizeOwnedPathPattern(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
}

function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern.slice(i, i + 3) === "**/") {
      out += "(?:.*/)?";
      i += 2;
      continue;
    }
    if (pattern.slice(i, i + 3) === "/**") {
      out += "(?:/.*)?";
      i += 2;
      continue;
    }
    if (pattern.slice(i, i + 2) === "**") {
      out += ".*";
      i += 1;
      continue;
    }
    const ch = pattern[i]!;
    if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out, CASE_INSENSITIVE ? "i" : "");
}

/** 判断一条工作区相对 POSIX 路径是否命中某条 ownedPaths 模式（精确文件 / 目录前缀 / glob）。 */
export function matchesOwnedPathPattern(relPosixPath: string, rawPattern: string): boolean {
  const rel = normalizeOwnedPathPattern(relPosixPath);
  const pattern = normalizeOwnedPathPattern(rawPattern);
  if (!rel || !pattern) return false;
  if (pattern === "*" && !rel.includes("/")) return true;
  if (pattern === "**") return true;
  if (pattern.includes("*") || pattern.includes("?")) {
    return globToRegExp(pattern).test(rel);
  }
  const a = CASE_INSENSITIVE ? rel.toLowerCase() : rel;
  const b = CASE_INSENSITIVE ? pattern.toLowerCase() : pattern;
  return a === b || a.startsWith(`${b}/`);
}

/** 校验一组改动文件是否全部落在 ownedPaths 内，返回所有越界路径（排序去重）。 */
export function findOwnedPathsViolations(
  filesChanged: readonly string[],
  ownedPaths: readonly string[] | undefined,
): string[] {
  const patterns = (ownedPaths ?? []).map(normalizeOwnedPathPattern).filter(Boolean);
  if (patterns.length === 0) return [];
  const violations = new Set<string>();
  for (const rawFile of filesChanged) {
    const norm = normalizeOwnedPathPattern(rawFile);
    if (!norm) continue;
    if (!patterns.some((pat) => matchesOwnedPathPattern(norm, pat))) {
      violations.add(norm);
    }
  }
  return [...violations].sort();
}

const ambientWriteAllowlistStorage = new AsyncLocalStorage<{
  cwdKey: string;
  patterns: readonly string[];
}>();
const activeCwdWriteAllowlists = new Map<string, Array<readonly string[]>>();

function resolveAmbientWriteAllowlist(cwdReal: string): readonly string[] {
  const cwdKey = normalizeKey(cwdReal);
  const als = ambientWriteAllowlistStorage.getStore();
  if (als && als.cwdKey === cwdKey && als.patterns.length > 0) {
    return als.patterns;
  }
  const stack = activeCwdWriteAllowlists.get(cwdKey);
  if (stack && stack.length > 0) {
    return stack[stack.length - 1]!;
  }
  return [];
}

/**
 * 在当前异步调用链与指定执行目录（主仓或隔离 Worktree）上绑定硬性 `writeAllowlist`，
 * 使调用链内所有 `new PathSandbox({ cwd })` 自动继承该 `ownedPaths` 写边界（读权限不受限）。
 */
export async function runWithPathSandboxWriteAllowlist<T>(
  cwd: string,
  allowlist: readonly string[] | undefined,
  fn: () => T | Promise<T>,
): Promise<T> {
  const patterns = (allowlist ?? []).map(normalizeOwnedPathPattern).filter(Boolean);
  if (patterns.length === 0) return await fn();
  const cwdKey = normalizeKey(resolveCanonicalPath(cwd));
  let stack = activeCwdWriteAllowlists.get(cwdKey);
  if (!stack) {
    stack = [];
    activeCwdWriteAllowlists.set(cwdKey, stack);
  }
  stack.push(patterns);
  try {
    return await ambientWriteAllowlistStorage.run({ cwdKey, patterns }, () => fn());
  } finally {
    const idx = stack.lastIndexOf(patterns);
    if (idx >= 0) stack.splice(idx, 1);
    if (stack.length === 0) activeCwdWriteAllowlists.delete(cwdKey);
  }
}

const MAX_SYMLINK_DEPTH = 32;

function stripWindowsExtendedPrefix(rawTarget: string): string {
  if (process.platform !== "win32") return rawTarget;
  if (rawTarget.startsWith("\\\\?\\UNC\\") || rawTarget.startsWith("\\??\\UNC\\")) {
    return "\\\\" + rawTarget.slice(8);
  }
  if (rawTarget.startsWith("\\\\?\\") || rawTarget.startsWith("\\??\\")) {
    return rawTarget.slice(4);
  }
  return rawTarget;
}

/**
 * 自顶向下逐级用 `lstatSync` 解析规范化真实路径，彻底封死悬空符号链接 / 悬空 NTFS Junction 逃逸。
 * 对所有非 ENOENT 错误执行 fail-closed，绝不静默回退到未解析路径。
 */
export function resolveCanonicalPath(targetAbs: string, depth = 0): string {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new SandboxAccessError("SANDBOX_INVALID_PATH", targetAbs, "符号链接层级过深或成环");
  }
  const abs = resolve(targetAbs);
  const root = parse(abs).root;
  const rest = abs.slice(root.length);
  const segments = rest ? rest.split(/[\\/]+/).filter(Boolean) : [];

  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const next = join(current, seg);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(next);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        let canonicalBase = current;
        try {
          canonicalBase = realpathSync(current);
        } catch (rpErr) {
          const rpCode = (rpErr as NodeJS.ErrnoException)?.code;
          if (rpCode !== "ENOENT") {
            throw new SandboxAccessError(
              "SANDBOX_INVALID_PATH",
              targetAbs,
              `无法解析路径前缀（${rpCode ?? "UNKNOWN"}）：${targetAbs}`,
            );
          }
        }
        return resolve(canonicalBase, ...segments.slice(i));
      }
      throw new SandboxAccessError(
        "SANDBOX_INVALID_PATH",
        targetAbs,
        `无法读取路径元信息（${code ?? "UNKNOWN"}）：${targetAbs}`,
      );
    }

    if (st.isSymbolicLink()) {
      let rawLink: string;
      try {
        rawLink = readlinkSync(next);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        throw new SandboxAccessError(
          "SANDBOX_INVALID_PATH",
          targetAbs,
          `无法读取符号链接目标（${code ?? "UNKNOWN"}）：${targetAbs}`,
        );
      }
      const linkTarget = stripWindowsExtendedPrefix(rawLink);
      const resolvedLink = isAbsolute(linkTarget) ? linkTarget : resolve(current, linkTarget);
      const remaining = segments.slice(i + 1);
      const nextTarget = remaining.length > 0 ? resolve(resolvedLink, ...remaining) : resolve(resolvedLink);
      return resolveCanonicalPath(nextTarget, depth + 1);
    }
    current = next;
  }

  try {
    return realpathSync(current);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return current;
    throw new SandboxAccessError(
      "SANDBOX_INVALID_PATH",
      targetAbs,
      `无法校验真实路径（${code ?? "UNKNOWN"}）：${targetAbs}`,
    );
  }
}

function isWithinRoot(candidateReal: string, rootReal: string): boolean {
  const candKey = normalizeKey(candidateReal);
  const rootKey = normalizeKey(rootReal);
  if (candKey === rootKey) return true;
  const rel = relative(rootKey, candKey);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** 检查路径相对于某个允许根内部是否包含受保护的内部目录段（.calcite / .git）。 */
function hasForbiddenInternalSegment(candidateReal: string, rootReal: string): string | null {
  const rel = relative(normalizeKey(rootReal), normalizeKey(candidateReal));
  if (!rel || rel.startsWith("..")) return null;
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    const low = seg.replace(/[. ]+$/, "").toLowerCase();
    if (low === ".calcite" || low === ".git") return seg;
  }
  return null;
}

/** 检查规范化绝对路径的任意段是否命中受保护内部目录（.calcite / .git）。 */
function hasAnyForbiddenInternalSegment(candidateReal: string): string | null {
  const root = parse(candidateReal).root;
  const rest = candidateReal.slice(root.length);
  const segments = rest.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    const low = seg.replace(/[. ]+$/, "").toLowerCase();
    if (low === ".calcite" || low === ".git") return seg;
  }
  return null;
}

/**
 * 收集经图连线显式传入节点的 `mount://` 附件真实文件路径（去重排序，供 PathSandbox `allowedReadFiles` 使用）。
 * - 仅解析 `mount://` URI（必须经已注册且启用的 MountRegistry 解析，阻止伪造任意宿主机路径）；
 * - 工作区相对路径本身位于 `cwd` 内，无需额外放行。
 */
export function collectWiredAttachmentReadPaths(
  req:
    | {
        attachments?: ReadonlyArray<{ uri?: string }>;
        bundleItems?: ReadonlyArray<{ attachments?: ReadonlyArray<{ uri?: string }> }>;
        portInputs?: Record<
          string,
          ReadonlyArray<{
            attachments?: ReadonlyArray<{ uri?: string }>;
            bundleItems?: ReadonlyArray<{ attachments?: ReadonlyArray<{ uri?: string }> }>;
          }>
        >;
      }
    | undefined,
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined,
): string[] {
  if (!req || !resolveMountUri) return [];
  const uris = new Set<string>();
  const addAtts = (atts?: ReadonlyArray<{ uri?: string }>): void => {
    if (!atts) return;
    for (const att of atts) {
      const uri = typeof att?.uri === "string" ? att.uri.trim() : "";
      if (uri.startsWith("mount://")) uris.add(uri);
    }
  };
  addAtts(req.attachments);
  if (req.bundleItems) {
    for (const item of req.bundleItems) addAtts(item?.attachments);
  }
  if (req.portInputs) {
    for (const items of Object.values(req.portInputs)) {
      for (const item of items) {
        addAtts(item?.attachments);
        if (item?.bundleItems) {
          for (const bi of item.bundleItems) addAtts(bi?.attachments);
        }
      }
    }
  }
  if (uris.size === 0) return [];
  const resolved = new Set<string>();
  for (const uri of uris) {
    try {
      const real = resolveMountUri(uri, "read");
      if (real && real.trim()) resolved.add(real.trim());
    } catch {
      /* 单条无效 URI 忽略，由后续沙箱校验拦截 */
    }
  }
  return [...resolved].sort();
}

/** 检查原始路径是否含 NUL 字节、Windows ADS（如 `file.txt:stream`）或 NTFS 尾部点/空格绕过段。 */
function assertNoIllegalPathChars(rawPath: string): void {
  if (rawPath.includes("\0")) {
    throw new SandboxAccessError("SANDBOX_INVALID_PATH", rawPath, `路径包含非法 NUL 字节：${rawPath}`);
  }
  // Windows 允许盘符 `C:\...` 的第 2 字符为 `:`，但其余位置禁止出现 `:`（ADS 逃逸）
  const strippedDrive = process.platform === "win32" ? rawPath.replace(/^[A-Za-z]:/, "") : rawPath;
  if (strippedDrive.includes(":")) {
    throw new SandboxAccessError("SANDBOX_INVALID_PATH", rawPath, `路径包含非法冒号/ADS：${rawPath}`);
  }
  // 拦截 NTFS 尾部点或空格伪装（如 `.git.`、`.calcite.`、`foo `）
  const segments = strippedDrive.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (seg === "." || seg === "..") continue;
    if (/[. ]$/.test(seg)) {
      const strippedTrail = seg.replace(/[. ]+$/, "").toLowerCase();
      if (process.platform === "win32" || strippedTrail === ".git" || strippedTrail === ".calcite") {
        throw new SandboxAccessError(
          "SANDBOX_INVALID_PATH",
          rawPath,
          `路径段包含非法尾部点或空格：${rawPath}`,
        );
      }
    }
  }
}

export class PathSandbox {
  readonly cwdReal: string;
  readonly allowWrite: boolean;
  readonly writeAllowlist: readonly string[];
  private readonly mounts: Array<{ alias: string; rootReal: string; access: "readonly" | "readwrite" }>;
  private readonly blockedRoots: string[];
  private readonly allowedReadFiles: Set<string>;

  constructor(opts: PathSandboxOptions) {
    this.cwdReal = resolveCanonicalPath(opts.cwd);
    this.allowWrite = opts.allowWrite !== false;
    const explicitAllowlist =
      opts.writeAllowlist !== undefined
        ? opts.writeAllowlist.map(normalizeOwnedPathPattern).filter(Boolean)
        : undefined;
    this.writeAllowlist =
      explicitAllowlist !== undefined
        ? explicitAllowlist
        : resolveAmbientWriteAllowlist(this.cwdReal);
    this.mounts = (opts.mounts ?? [])
      .filter((m) => Boolean(m.rootDir))
      .map((m) => ({
        alias: m.alias,
        rootReal: resolveCanonicalPath(m.rootDir),
        access: m.access,
      }));

    const blocked = new Set<string>();
    const defaultAgentDir = join(homedir(), ".calcite", "agent");
    blocked.add(resolveCanonicalPath(defaultAgentDir));
    if (opts.agentDir) blocked.add(resolveCanonicalPath(opts.agentDir));
    if (process.env.CALCITE_AGENT_DIR) blocked.add(resolveCanonicalPath(process.env.CALCITE_AGENT_DIR));
    for (const r of opts.blockedRoots ?? []) {
      if (r) blocked.add(resolveCanonicalPath(r));
    }
    this.blockedRoots = [...blocked];

    this.allowedReadFiles = new Set<string>();
    for (const rawFile of opts.allowedReadFiles ?? []) {
      const trimmed = String(rawFile ?? "").trim();
      if (!trimmed) continue;
      try {
        assertNoIllegalPathChars(trimmed);
        const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(this.cwdReal, trimmed);
        const real = resolveCanonicalPath(abs);
        if (this.blockedRoots.some((b) => isWithinRoot(real, b))) continue;
        if (hasAnyForbiddenInternalSegment(real) !== null) continue;
        if (existsSync(real) && statSync(real).isDirectory()) continue;
        this.allowedReadFiles.add(normalizeKey(real));
      } catch {
        /* 非法候选文件路径静默忽略，绝不放行 */
      }
    }
  }

  /**
   * 校验并返回规范化真实路径。
   * - `rawPath` 可为相对路径（基于 `cwd`）或绝对路径；
   * - `mode === "write"` 时强制要求 `allowWrite === true` 且目标位于 `cwd` 或 `readwrite` 挂载内。
   */
  assertPath(rawPath: string, mode: "read" | "write"): string {
    const rawStr = String(rawPath ?? "");
    const trimmed = rawStr.trim();
    if (!trimmed) {
      throw new SandboxAccessError("SANDBOX_INVALID_PATH", rawPath, "路径不能为空");
    }
    assertNoIllegalPathChars(rawStr);

    if (mode === "write" && !this.allowWrite) {
      throw new SandboxAccessError(
        "SANDBOX_READONLY_MODE",
        trimmed,
        `只读模式禁止写入路径：${trimmed}`,
      );
    }

    const candidateAbs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(this.cwdReal, trimmed);
    const candidateReal = resolveCanonicalPath(candidateAbs);

    // 1. 显式封禁根目录优先拦截（如 ~/.calcite/agent/auth.json）
    for (const blocked of this.blockedRoots) {
      if (isWithinRoot(candidateReal, blocked)) {
        throw new SandboxAccessError(
          "SANDBOX_BLOCKED_ROOT",
          trimmed,
          `安全围栏拦截：禁止访问受保护宿主目录（${trimmed}）`,
        );
      }
    }

    // 2. 命中主执行目录 cwd
    if (isWithinRoot(candidateReal, this.cwdReal)) {
      const forbidden = hasForbiddenInternalSegment(candidateReal, this.cwdReal);
      if (forbidden) {
        throw new SandboxAccessError(
          "SANDBOX_FORBIDDEN_INTERNAL",
          trimmed,
          `安全围栏拦截：禁止读写内部目录 ${forbidden}（${trimmed}）`,
        );
      }
      if (mode === "write" && this.writeAllowlist.length > 0) {
        const relPosix = relative(this.cwdReal, candidateReal).replace(/\\/g, "/");
        if (!relPosix || !this.writeAllowlist.some((pat) => matchesOwnedPathPattern(relPosix, pat))) {
          throw new SandboxAccessError(
            "OUTSIDE_OWNED_PATHS",
            trimmed,
            `OUTSIDE_OWNED_PATHS：禁止写入归属范围之外的路径「${relPosix || trimmed}」（允许范围：${this.writeAllowlist.join(", ")}）`,
          );
        }
      }
      return candidateReal;
    }

    // 3. 命中授权挂载目录（优先选最长前缀匹配）
    let matchedMount: { alias: string; rootReal: string; access: "readonly" | "readwrite" } | undefined;
    for (const mount of this.mounts) {
      if (!isWithinRoot(candidateReal, mount.rootReal)) continue;
      if (!matchedMount || mount.rootReal.length > matchedMount.rootReal.length) {
        matchedMount = mount;
      }
    }
    if (matchedMount) {
      const forbidden = hasForbiddenInternalSegment(candidateReal, matchedMount.rootReal);
      if (forbidden) {
        throw new SandboxAccessError(
          "SANDBOX_FORBIDDEN_INTERNAL",
          trimmed,
          `安全围栏拦截：禁止读写挂载 @${matchedMount.alias} 内的内部目录 ${forbidden}`,
        );
      }
      if (mode === "write" && matchedMount.access !== "readwrite") {
        throw new SandboxAccessError(
          "SANDBOX_READONLY_MOUNT",
          trimmed,
          `安全围栏拦截：挂载 @${matchedMount.alias} 为只读挂载，禁止写入（${trimmed}）`,
        );
      }
      if (mode === "write" && this.writeAllowlist.length > 0) {
        throw new SandboxAccessError(
          "OUTSIDE_OWNED_PATHS",
          trimmed,
          `OUTSIDE_OWNED_PATHS：已启用 ownedPaths 写白名单，禁止写入外部挂载 @${matchedMount.alias}（${trimmed}）`,
        );
      }
      return candidateReal;
    }

    // 4. 命中经图连线显式传入的单文件只读能力白名单（精确单文件匹配，绝不放行同目录兄弟文件或写操作）
    if (this.allowedReadFiles.has(normalizeKey(candidateReal))) {
      if (mode === "write") {
        throw new SandboxAccessError(
          "SANDBOX_READONLY_MOUNT",
          trimmed,
          `安全围栏拦截：连线传入的附件文件为只读输入，禁止写入（${trimmed}）`,
        );
      }
      return candidateReal;
    }

    throw new SandboxAccessError(
      "SANDBOX_OUTSIDE_ROOT",
      trimmed,
      `安全围栏拦截：路径越界，不在工作区或已授权挂载范围内（${trimmed}）`,
    );
  }

  /**
   * W23-1 (P0-S5)：校验图作者声明的 `specCarrierPath`（供 `submit_spec` 原子载体写入）。
   * - 强制锚定当前 `cwd`（支持 Worktree 隔离）并经 `resolveCanonicalPath` 阻断符号链接逃逸；
   * - 强制封禁 `blockedRoots`（`agentDir`/`auth.json`）与 `.git/`；
   * - `.calcite/` 内部仅允许显式载体子目录 `.calcite/specs/` 与 `.calcite/knowledge/`，
   *   严禁覆写 `.calcite/graphs/`、`.calcite/runs/`、`workspace.json`、`daemon.lock` 等运行时状态。
   */
  assertSpecCarrierPath(rawPath: string): string {
    const rawStr = String(rawPath ?? "");
    const trimmed = rawStr.trim();
    if (!trimmed) {
      throw new SandboxAccessError("SANDBOX_INVALID_PATH", rawPath, "specCarrierPath 不能为空");
    }
    assertNoIllegalPathChars(rawStr);

    const candidateAbs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(this.cwdReal, trimmed);
    const candidateReal = resolveCanonicalPath(candidateAbs);

    for (const blocked of this.blockedRoots) {
      if (isWithinRoot(candidateReal, blocked)) {
        throw new SandboxAccessError(
          "SANDBOX_BLOCKED_ROOT",
          trimmed,
          `安全围栏拦截：specCarrierPath 禁止指向受保护宿主目录（${trimmed}）`,
        );
      }
    }

    if (!isWithinRoot(candidateReal, this.cwdReal)) {
      throw new SandboxAccessError(
        "SANDBOX_OUTSIDE_ROOT",
        trimmed,
        `安全围栏拦截：specCarrierPath 必须位于当前执行目录 cwd 内（${trimmed}）`,
      );
    }

    const rel = relative(normalizeKey(this.cwdReal), normalizeKey(candidateReal));
    const segments = rel.split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase());
    if (segments.includes(".git")) {
      throw new SandboxAccessError(
        "SANDBOX_FORBIDDEN_INTERNAL",
        trimmed,
        `安全围栏拦截：specCarrierPath 禁止写入 .git 目录（${trimmed}）`,
      );
    }
    const calciteIdx = segments.indexOf(".calcite");
    if (calciteIdx !== -1) {
      const sub = segments[calciteIdx + 1];
      const allowedCarrierSub = calciteIdx === 0 && (sub === "specs" || sub === "knowledge") && segments.length >= 3;
      if (!allowedCarrierSub) {
        throw new SandboxAccessError(
          "SANDBOX_FORBIDDEN_INTERNAL",
          trimmed,
          `安全围栏拦截：specCarrierPath 禁止写入 .calcite 运行时内部路径（仅允许 .calcite/specs/* 与 .calcite/knowledge/*）：${trimmed}`,
        );
      }
    }
    return candidateReal;
  }

  /** 对 bash 命令做基础安全检查（阻止直接引用受保护 agentDir / auth.json 或只读模式执行）。 */
  assertBashCommand(command: string, execCwd?: string): string {
    if (!this.allowWrite) {
      throw new SandboxAccessError(
        "SANDBOX_READONLY_MODE",
        command,
        "安全围栏拦截：只读模式下禁止执行 bash 命令",
      );
    }
    const safeCwd = execCwd ? this.assertPath(execCwd, "read") : this.cwdReal;
    const normalizedCmd = command.replace(/\\/g, "/").toLowerCase();
    // 阻断显式探测 ~/.calcite/agent 或 auth.json
    if (
      /\.calcite\/agent\b/.test(normalizedCmd) ||
      /\bauth\.json\b/.test(normalizedCmd) ||
      this.blockedRoots.some((root) => {
        const normRoot = root.replace(/\\/g, "/").toLowerCase();
        return normRoot.length > 3 && normalizedCmd.includes(normRoot);
      })
    ) {
      throw new SandboxAccessError(
        "SANDBOX_BLOCKED_ROOT",
        command,
        "安全围栏拦截：bash 命令禁止访问受保护的 Calcite 凭据/配置目录",
      );
    }
    // 阻断直接引用内部目录段 .calcite 或 .git（不影响 git status / .gitignore 等正常用法）
    if (/(?:^|[\s"'`=/(:;])(?:\.calcite|\.git)(?:$|[\/\s"'`):;.?*])/.test(normalizedCmd)) {
      throw new SandboxAccessError(
        "SANDBOX_FORBIDDEN_INTERNAL",
        command,
        "安全围栏拦截：bash 命令禁止访问受保护内部目录（.calcite / .git）",
      );
    }
    return safeCwd;
  }

  /** 构造移除敏感宿主机 API Key / Daemon Token / 凭据变量的子进程环境。 */
  sanitizedEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = {};
    const sensitiveKey =
      /^(?:CALCITE_AGENT_DIR|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|AWS_SESSION_TOKEN|AWS_SECRET_ACCESS_KEY|SLACK_TOKEN)$|(?:^|_)(?:TOKEN|KEY)$|(?:^|_)(?:SECRET|PASSWORD|CREDENTIAL)/i;
    for (const [k, v] of Object.entries(baseEnv)) {
      if (v === undefined) continue;
      if (sensitiveKey.test(k)) continue;
      out[k] = v;
    }
    out.CALCITE_SANDBOX_CWD = this.cwdReal;
    if (this.writeAllowlist.length > 0) {
      out.CALCITE_OWNED_PATHS = this.writeAllowlist.join(",");
    }
    // 确保 PATH 与基础系统变量在 Windows/POSIX 均保留
    if (baseEnv.PATH !== undefined) out.PATH = baseEnv.PATH;
    if (baseEnv.Path !== undefined) out.Path = baseEnv.Path;
    if (sep === "\\" && baseEnv.SystemRoot) out.SystemRoot = baseEnv.SystemRoot;
    return out;
  }
}
