/**
 * @calcite/vcs —— 安全 Git 子进程封装与路径/Ref 校验。
 *
 * 红队审计 P1-11/P1-13/P1-14 的落地：
 * - 一律 `spawn("git", args, { shell:false })`，绝不把 bash 片段（export / 2>/dev/null / || true / 单引号）
 *   交给 shell：Windows cmd.exe 不剥单引号，且 `2>/dev/null` 会报 "The system cannot find the path specified"。
 * - 强制 `core.longpaths=true`（Git for Windows 默认 false，260 字符必炸）、
 *   `core.autocrlf=false` / `core.safecrlf=false`（防止系统级 autocrlf=true 改坏混合换行）。
 * - shadow commit 一律注入 calcite 自己的 author/committer，避免空仓库/CI 上 "empty ident name"。
 * - `assertSafeRefComponent` / `assertSafeFileComponent`：Git ref 规则远严于“无路径分隔符”，
 *   Windows 文件名还禁用 `<>:"|?*`、尾随点/空格与设备名。
 */
import { spawn } from "node:child_process";

export type VcsErrorCode =
  | "git_unavailable"
  | "git_failed"
  | "not_a_git_repo"
  | "unsafe_ref"
  | "unsafe_path"
  | "snapshot_not_found"
  | "concurrent_modification"
  | "unsupported"
  | "worktree_busy"
  | "corrupt_snapshot";

/** vcs 领域错误：fail-loud，携带稳定 code 与可读细节。 */
export class VcsError extends Error {
  readonly code: VcsErrorCode;
  readonly detail?: unknown;

  constructor(code: VcsErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = "VcsError";
    this.code = code;
    this.detail = detail;
  }
}

export interface GitResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
}

export interface GitRunOptions {
  /** stdin 原始字节（hash-object / update-index / cat-file --batch）。 */
  input?: Buffer | string;
  /** 追加/覆盖的环境变量（GIT_INDEX_FILE 等）。 */
  env?: Record<string, string | undefined>;
  /** 允许非 0 退出码而不抛错（调用方自行判断）。 */
  allowFailure?: boolean;
}

/** 所有 shadow git 命令统一注入的配置（顺序固定）。 */
export const SHADOW_GIT_CONFIG = [
  "-c",
  "core.longpaths=true",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.safecrlf=false",
  "-c",
  "core.quotepath=false",
] as const;

const IDENTITY_ENV = {
  GIT_AUTHOR_NAME: "calcite",
  GIT_AUTHOR_EMAIL: "calcite@localhost",
  GIT_COMMITTER_NAME: "calcite",
  GIT_COMMITTER_EMAIL: "calcite@localhost",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
} as const;

/** 执行 git；默认非 0 退出码抛 VcsError（allowFailure=true 时原样返回）。 */
export function runGit(cwd: string, args: string[], opts: GitRunOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn("git", [...SHADOW_GIT_CONFIG, ...args], {
        cwd,
        shell: false,
        windowsHide: true,
        env: { ...process.env, ...IDENTITY_ENV, ...opts.env },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      reject(new VcsError("git_unavailable", `无法启动 git：${(err as Error).message}`));
      return;
    }

    const out: Buffer[] = [];
    const errOut: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errOut.push(chunk));
    child.on("error", (err) => {
      reject(new VcsError("git_unavailable", `无法启动 git：${err.message}`));
    });
    child.on("close", (code) => {
      const result: GitResult = {
        code: code ?? -1,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(errOut),
      };
      if (result.code !== 0 && !opts.allowFailure) {
        reject(
          new VcsError(
            "git_failed",
            `git ${args.join(" ")} 失败（exit ${result.code}）：${result.stderr.toString("utf8").trim()}`,
            result,
          ),
        );
        return;
      }
      resolve(result);
    });

    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

/** 以 UTF-8 文本执行 git；默认要求退出码 0。 */
export async function runGitText(
  cwd: string,
  args: string[],
  opts: GitRunOptions = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const r = await runGit(cwd, args, opts);
  return { code: r.code, stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8") };
}

/** 是否为本机可用的 Git 仓库根（workspace 必须是 toplevel，避免子目录路径歧义）。 */
export async function isGitWorktreeRoot(dir: string): Promise<boolean> {
  try {
    const inside = await runGitText(dir, ["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
    if (inside.code !== 0 || inside.stdout.trim() !== "true") return false;
    const top = await runGitText(dir, ["rev-parse", "--show-toplevel"], { allowFailure: true });
    if (top.code !== 0) return false;
    const { realpathSync } = await import("node:fs");
    try {
      return realpathSync(top.stdout.trim()) === realpathSync(dir);
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}

// ── 标识符 / 路径校验 ─────────────────────────────────────────

const REF_FORBIDDEN = /[\u0000-\u001f\u007f\s~^:?*[\\/]/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/**
 * Git ref 单段（runId / nodeUid / phase）安全校验。
 * 覆盖 `git check-ref-format` 的常见拒绝项：`..`、`@{`、空白、`~^:?*[\`、尾随 `.` / `.lock`。
 */
export function assertSafeRefComponent(value: string, what = "ref component"): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new VcsError("unsafe_ref", `${what} 必须是非空字符串`);
  }
  if (value.length > 200) {
    throw new VcsError("unsafe_ref", `${what} 过长（>200）：${value.slice(0, 40)}…`);
  }
  if (value === "." || value === ".." || value.includes("..")) {
    throw new VcsError("unsafe_ref", `${what} 不能包含 ..：${JSON.stringify(value)}`);
  }
  if (value.includes("@{") || value.endsWith(".") || value.endsWith(".lock")) {
    throw new VcsError("unsafe_ref", `${what} 含 Git 禁止片段：${JSON.stringify(value)}`);
  }
  if (REF_FORBIDDEN.test(value)) {
    throw new VcsError("unsafe_ref", `${what} 含 Git 禁止字符：${JSON.stringify(value)}`);
  }
}

/** 完整 shadow ref 校验：只允许 refs/calcite/snaps/ 前缀或裸对象 id。 */
export function assertSafeSnapRef(ref: string): void {
  if (typeof ref !== "string" || ref.length === 0) {
    throw new VcsError("unsafe_ref", "snapRef 必须是非空字符串");
  }
  if (/^[0-9a-f]{40,64}$/.test(ref)) return;
  if (!ref.startsWith("refs/calcite/snaps/")) {
    throw new VcsError("unsafe_ref", `snapRef 必须位于 refs/calcite/snaps/：${JSON.stringify(ref)}`);
  }
  const parts = ref.split("/");
  for (const part of parts) assertSafeRefComponent(part, "snapRef");
}

/**
 * 单段文件名安全校验（Windows 视角）：
 * - 拒绝 `<>:"|?*`、控制字符、尾随点/空格；
 * - 拒绝 CON/PRN/AUX/NUL/COM1… 设备名；
 * - 拒绝空段、`.`、`..`。
 * 说明：`:` 在 NTFS 上不是“非法字符”而是 ADS 分隔符——会静默生成 `ws` 隐藏流，
 * 所以必须在这里显式拒绝，而不是等 `readdir` 扫不到。
 */
export function assertSafeFileComponent(value: string, what = "path component"): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new VcsError("unsafe_path", `${what} 必须是非空字符串`);
  }
  if (value === "." || value === "..") {
    throw new VcsError("unsafe_path", `${what} 不能是 . 或 ..`);
  }
  if (/[<>:"|?*\/\u0000-\u001f\u007f]/.test(value)) {
    throw new VcsError("unsafe_path", `${what} 含 Windows 非法字符：${JSON.stringify(value)}`);
  }
  if (/[. ]$/.test(value)) {
    throw new VcsError("unsafe_path", `${what} 不能以点或空格结尾：${JSON.stringify(value)}`);
  }
  if (WINDOWS_RESERVED.test(value)) {
    throw new VcsError("unsafe_path", `${what} 是 Windows 保留设备名：${JSON.stringify(value)}`);
  }
}

/** 相对路径逐段校验 + 禁止 .git / .calcite。返回 POSIX 形式。 */
export function assertSafeRelativePath(path: string, what = "path"): string {
  if (typeof path !== "string" || path.length === 0) {
    throw new VcsError("unsafe_path", `${what} 必须是非空字符串`);
  }
  if (path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:/.test(path)) {
    throw new VcsError("unsafe_path", `${what} 必须是相对路径：${JSON.stringify(path)}`);
  }
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/");
  for (const part of parts) {
    if (part === "") continue;
    assertSafeFileComponent(part, what);
    if (part === ".git" || part === ".calcite") {
      throw new VcsError("unsafe_path", `${what} 不得进入受保护目录：${JSON.stringify(path)}`);
    }
  }
  if (normalized === "." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new VcsError("unsafe_path", `${what} 不得包含路径穿越：${JSON.stringify(path)}`);
  }
  return normalized;
}

/** 是否为受保护路径（用于删除前双保险）。 */
export function isProtectedPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return normalized.split("/").some((p) => p === ".git" || p === ".calcite");
}

/** Windows/POSIX 通用退避重试（句柄释放、杀软扫描）。 */
export async function withRetry<T>(
  fn: () => Promise<T> | T,
  opts: { attempts?: number; baseMs?: number; codes?: string[] } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 8;
  const baseMs = opts.baseMs ?? 40;
  const codes = new Set(opts.codes ?? ["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (!code || !codes.has(code)) throw err;
      await new Promise((r) => setTimeout(r, baseMs * (i + 1)));
    }
  }
  throw lastErr;
}

/** 字节数格式化仅用于错误信息。 */
export function describeBytes(n: number): string {
  return n < 1024 ? `${n}B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)}KB` : `${(n / 1024 / 1024).toFixed(1)}MB`;
}
