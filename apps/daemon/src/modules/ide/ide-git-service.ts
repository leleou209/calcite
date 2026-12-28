/**
 * Calcite-Native IDE · Daemon Git Source Control Service (`/api/ide/git/*`).
 *
 * Security: uses `execFile("git", ...)` (NEVER shell interpolation), local operations ONLY
 * (NEVER `git push`), strict `resolveSafeWorkspacePath` on every file argument.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import {
  isBinaryBuffer,
  readIdeJsonBody,
  resolveSafeWorkspacePath,
  type IdeHttpDeps,
} from "./ide-workspace-service.ts";

const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const GIT_TIMEOUT_MS = 10_000;
const MAX_DIFF_TEXT_BYTES = 2 * 1024 * 1024;

export interface GitStatusFileItem { path: string; status: string; }

export interface IdeGitStatusResponse {
  ok: true;
  isGitRepo: boolean;
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  staged: GitStatusFileItem[];
  unstaged: GitStatusFileItem[];
  untracked: GitStatusFileItem[];
}

interface ExecGitResult { ok: boolean; code: number; stdout: Buffer; stderr: string; }

function execGit(workspaceDir: string, args: readonly string[]): Promise<ExecGitResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.quotepath=false", ...args],
      { cwd: workspaceDir, windowsHide: true, maxBuffer: GIT_MAX_BUFFER, timeout: GIT_TIMEOUT_MS, encoding: "buffer" },
      (err, stdout, stderr) => {
        const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "", "utf8");
        const errStr = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? "");
        if (!err) { resolve({ ok: true, code: 0, stdout: outBuf, stderr: errStr }); return; }
        const code = typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1;
        resolve({ ok: false, code, stdout: outBuf, stderr: errStr || err.message });
      },
    );
  });
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function parseBranchHeader(headerLine: string): { branch: string; upstream?: string; ahead: number; behind: number } {
  let body = headerLine.replace(/^##\s+/, "").trim();
  let ahead = 0;
  let behind = 0;
  const bracket = /\s+\[(.+)\]$/.exec(body);
  if (bracket) {
    const a = /ahead\s+(\d+)/i.exec(bracket[1]!);
    const b = /behind\s+(\d+)/i.exec(bracket[1]!);
    if (a) ahead = Number(a[1]);
    if (b) behind = Number(b[1]);
    body = body.slice(0, bracket.index).trim();
  }
  const unborn = /^No commits yet on\s+(.+)$/i.exec(body);
  if (unborn) return { branch: unborn[1]!.trim(), ahead: 0, behind: 0 };
  const dots = body.indexOf("...");
  if (dots >= 0) {
    const branch = body.slice(0, dots).trim();
    const upstream = body.slice(dots + 3).trim();
    return { branch, ...(upstream ? { upstream } : {}), ahead, behind };
  }
  return { branch: body, ahead, behind };
}

function parsePorcelainStatus(stdout: string): IdeGitStatusResponse {
  let branch = "";
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  const staged: GitStatusFileItem[] = [];
  const unstaged: GitStatusFileItem[] = [];
  const untracked: GitStatusFileItem[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith("## ")) {
      ({ branch, upstream, ahead, behind } = parseBranchHeader(line));
      continue;
    }
    if (line.length < 4) continue;
    const x = line[0]!;
    const y = line[1]!;
    let rawPath = line.slice(3);
    const arrow = rawPath.indexOf(" -> ");
    if (arrow >= 0 && (x === "R" || x === "C" || y === "R" || y === "C")) rawPath = rawPath.slice(arrow + 4);
    const relPath = unquoteGitPath(rawPath).replace(/\\/g, "/");
    if (!relPath) continue;
    if (x === "?" && y === "?") { untracked.push({ path: relPath, status: "?" }); continue; }
    if (x !== " " && x !== "?") staged.push({ path: relPath, status: x });
    if (y !== " " && y !== "?") unstaged.push({ path: relPath, status: y });
  }
  return { ok: true, isGitRepo: true, branch, ...(upstream ? { upstream } : {}), ahead, behind, staged, unstaged, untracked };
}

function computeLineDiffStats(original: string, modified: string): { additions: number; deletions: number } {
  if (original === modified) return { additions: 0, deletions: 0 };
  const a = original ? original.split(/\r?\n/) : [];
  const b = modified ? modified.split(/\r?\n/) : [];
  if (a.length === 0) return { additions: b.length, deletions: 0 };
  if (b.length === 0) return { additions: 0, deletions: a.length };

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA -= 1; endB -= 1; }
  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  const n = midA.length;
  const m = midB.length;
  if (n === 0) return { additions: m, deletions: 0 };
  if (m === 0) return { additions: 0, deletions: n };

  if (n * m <= 250_000) {
    let prev = new Uint32Array(m + 1);
    let curr = new Uint32Array(m + 1);
    for (let i = 1; i <= n; i += 1) {
      for (let j = 1; j <= m; j += 1) {
        curr[j] = midA[i - 1] === midB[j - 1]
          ? prev[j - 1]! + 1
          : (prev[j]! >= curr[j - 1]! ? prev[j]! : curr[j - 1]!);
      }
      const tmp = prev; prev = curr; curr = tmp; curr.fill(0);
    }
    return { additions: m - prev[m]!, deletions: n - prev[m]! };
  }
  const freq = new Map<string, number>();
  for (const line of midA) freq.set(line, (freq.get(line) ?? 0) + 1);
  let common = 0;
  for (const line of midB) {
    const c = freq.get(line) ?? 0;
    if (c > 0) { common += 1; freq.set(line, c - 1); }
  }
  return { additions: m - common, deletions: n - common };
}

export async function handleIdeGitStatus(deps: IdeHttpDeps): Promise<void> {
  const res = await execGit(deps.getWorkspaceDir(), ["status", "--porcelain=v1", "-b", "-uall"]);
  if (!res.ok) {
    if (/not a git repository|ENOENT/i.test(res.stderr)) {
      deps.sendJson(200, {
        ok: true, isGitRepo: false, branch: "", ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [],
      } satisfies IdeGitStatusResponse);
      return;
    }
    deps.sendJson(500, { error: "git_status_failed", message: res.stderr.trim() });
    return;
  }
  deps.sendJson(200, parsePorcelainStatus(res.stdout.toString("utf8")));
}

export async function handleIdeGitDiff(url: URL, deps: IdeHttpDeps): Promise<void> {
  const workspaceDir = deps.getWorkspaceDir();
  const staged = url.searchParams.get("staged") === "1" || url.searchParams.get("staged") === "true";
  const checked = resolveSafeWorkspacePath(workspaceDir, url.searchParams.get("path") ?? "");
  if (!checked.ok) { deps.sendJson(checked.status, { error: checked.error, message: checked.message }); return; }

  const origRes = await execGit(workspaceDir, ["show", `HEAD:${checked.relPath}`]);
  const originalBuf = origRes.ok ? origRes.stdout : Buffer.alloc(0);

  let modifiedBuf: Buffer = Buffer.alloc(0);
  let modifiedTooLarge = false;
  if (staged) {
    const idxRes = await execGit(workspaceDir, ["show", `:${checked.relPath}`]);
    modifiedBuf = idxRes.ok ? idxRes.stdout : Buffer.alloc(0);
  } else if (existsSync(checked.absPath)) {
    try {
      const st = statSync(checked.absPath);
      if (st.isFile()) {
        if (st.size > MAX_DIFF_TEXT_BYTES) {
          modifiedTooLarge = true;
        } else {
          modifiedBuf = readFileSync(checked.absPath);
        }
      }
    } catch {
      modifiedBuf = Buffer.alloc(0);
    }
  }

  const isBinary =
    modifiedTooLarge ||
    originalBuf.length > MAX_DIFF_TEXT_BYTES ||
    modifiedBuf.length > MAX_DIFF_TEXT_BYTES ||
    isBinaryBuffer(originalBuf) ||
    isBinaryBuffer(modifiedBuf);

  if (isBinary) {
    deps.sendJson(200, {
      ok: true, path: checked.relPath, staged, original: "", modified: "", isBinary: true, additions: 0, deletions: 0,
    });
    return;
  }
  const original = originalBuf.toString("utf8");
  const modified = modifiedBuf.toString("utf8");
  const { additions, deletions } = computeLineDiffStats(original, modified);
  deps.sendJson(200, { ok: true, path: checked.relPath, staged, original, modified, isBinary: false, additions, deletions });
}

function validateGitPathsList(
  workspaceDir: string,
  rawPaths: unknown,
): { ok: true; paths: string[] } | { ok: false; status: number; error: string; message: string } {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    return { ok: false, status: 400, error: "invalid_params", message: 'Provide non-empty "paths" array or "all": true' };
  }
  const safe: string[] = [];
  for (const item of rawPaths) {
    if (typeof item !== "string") return { ok: false, status: 400, error: "invalid_path", message: "Every path must be a string" };
    const checked = resolveSafeWorkspacePath(workspaceDir, item);
    if (!checked.ok) return checked;
    safe.push(checked.relPath);
  }
  return { ok: true, paths: safe };
}

export async function handleIdeGitStage(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const workspaceDir = deps.getWorkspaceDir();
  if (parsed.value.all === true) {
    const res = await execGit(workspaceDir, ["add", "-A"]);
    if (!res.ok) { deps.sendJson(400, { error: "git_stage_failed", message: res.stderr.trim() }); return; }
    deps.sendJson(200, { ok: true, all: true, paths: [] });
    return;
  }
  const checked = validateGitPathsList(workspaceDir, parsed.value.paths);
  if (!checked.ok) { deps.sendJson(checked.status, { error: checked.error, message: checked.message }); return; }
  const res = await execGit(workspaceDir, ["add", "--", ...checked.paths]);
  if (!res.ok) { deps.sendJson(400, { error: "git_stage_failed", message: res.stderr.trim() }); return; }
  deps.sendJson(200, { ok: true, all: false, paths: checked.paths });
}

export async function handleIdeGitUnstage(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const workspaceDir = deps.getWorkspaceDir();
  const hasHead = (await execGit(workspaceDir, ["rev-parse", "--verify", "HEAD"])).ok;
  if (parsed.value.all === true) {
    const args = hasHead ? ["reset", "HEAD"] : ["rm", "-r", "--cached", "--ignore-unmatch", "."];
    const res = await execGit(workspaceDir, args);
    if (!res.ok) { deps.sendJson(400, { error: "git_unstage_failed", message: res.stderr.trim() }); return; }
    deps.sendJson(200, { ok: true, all: true, paths: [] });
    return;
  }
  const checked = validateGitPathsList(workspaceDir, parsed.value.paths);
  if (!checked.ok) { deps.sendJson(checked.status, { error: checked.error, message: checked.message }); return; }
  const args = hasHead
    ? ["reset", "HEAD", "--", ...checked.paths]
    : ["rm", "--cached", "--ignore-unmatch", "--", ...checked.paths];
  const res = await execGit(workspaceDir, args);
  if (!res.ok) { deps.sendJson(400, { error: "git_unstage_failed", message: res.stderr.trim() }); return; }
  deps.sendJson(200, { ok: true, all: false, paths: checked.paths });
}

export async function handleIdeGitDiscard(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const workspaceDir = deps.getWorkspaceDir();
  const checked = resolveSafeWorkspacePath(workspaceDir, typeof parsed.value.path === "string" ? parsed.value.path : "");
  if (!checked.ok) { deps.sendJson(checked.status, { error: checked.error, message: checked.message }); return; }

  const trackedRes = await execGit(workspaceDir, ["ls-files", "--error-unmatch", "--", checked.relPath]);
  if (trackedRes.ok) {
    const revertRes = await execGit(workspaceDir, ["checkout", "--", checked.relPath]);
    if (!revertRes.ok) { deps.sendJson(400, { error: "git_discard_failed", message: revertRes.stderr.trim() }); return; }
    deps.sendJson(200, { ok: true, path: checked.relPath, action: "reverted" });
    return;
  }
  if (parsed.value.deleteUntracked !== true) {
    deps.sendJson(400, {
      error: "untracked_file_requires_confirm",
      message: "Refused to delete untracked file without deleteUntracked: true",
    });
    return;
  }
  if (existsSync(checked.absPath)) rmSync(checked.absPath, { force: true });
  deps.sendJson(200, { ok: true, path: checked.relPath, action: "deleted" });
}

export async function handleIdeGitCommit(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const message = typeof parsed.value.message === "string" ? parsed.value.message.trim() : "";
  if (!message) { deps.sendJson(400, { error: "empty_commit_message", message: "Commit message must not be empty" }); return; }

  const workspaceDir = deps.getWorkspaceDir();
  const commitRes = await execGit(workspaceDir, ["commit", "-m", message]);
  if (!commitRes.ok) {
    const detail = `${commitRes.stderr}\n${commitRes.stdout.toString("utf8")}`.trim();
    const isNothing = /nothing to commit|no changes added to commit/i.test(detail);
    deps.sendJson(400, { error: isNothing ? "nothing_to_commit" : "git_commit_failed", message: detail });
    return;
  }
  const shaRes = await execGit(workspaceDir, ["rev-parse", "--short", "HEAD"]);
  deps.sendJson(200, { ok: true, commit: shaRes.ok ? shaRes.stdout.toString("utf8").trim() : "", message });
}

// ── Wave F1 · 本地 Git 分支管理 / 提交历史 / Stash 贮藏（绝不执行 git push） ──

const SAFE_BRANCH_NAME_RE = /^[a-zA-Z0-9._/-]{1,80}$/;

function isSafeBranchName(name: string): boolean {
  return (
    SAFE_BRANCH_NAME_RE.test(name) &&
    !name.startsWith("-") &&
    !name.startsWith("/") &&
    !name.endsWith("/") &&
    !name.includes("..") &&
    !name.includes("//") &&
    !name.endsWith(".lock")
  );
}

export async function handleIdeGitBranches(deps: IdeHttpDeps): Promise<void> {
  const workspaceDir = deps.getWorkspaceDir();
  const res = await execGit(workspaceDir, [
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(HEAD)%09%(refname:short)%09%(objectname:short)%09%(subject)",
    "refs/heads",
  ]);
  if (!res.ok) {
    deps.sendJson(200, { ok: true, isGitRepo: false, current: "", branches: [] });
    return;
  }
  let current = "";
  const branches: Array<{ name: string; current: boolean; lastCommit: string; subject: string }> = [];
  for (const line of res.stdout.toString("utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [headFlag, name, hash, subject] = line.split("\t");
    if (!name) continue;
    const isCur = headFlag?.trim() === "*";
    if (isCur) current = name;
    branches.push({ name, current: isCur, lastCommit: hash ?? "", subject: subject ?? "" });
  }
  deps.sendJson(200, { ok: true, isGitRepo: true, current, branches });
}

export async function handleIdeGitCheckout(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const branch = typeof parsed.value.branch === "string" ? parsed.value.branch.trim() : "";
  const create = parsed.value.create === true;
  if (!isSafeBranchName(branch)) {
    deps.sendJson(400, { error: "invalid_branch_name", message: `非法分支名称：${branch}` });
    return;
  }
  const args = create ? ["checkout", "-b", branch] : ["checkout", branch];
  const res = await execGit(deps.getWorkspaceDir(), args);
  if (!res.ok) {
    deps.sendJson(400, { error: "git_checkout_failed", message: res.stderr.trim() || "Checkout failed" });
    return;
  }
  deps.sendJson(200, { ok: true, branch, created: create });
}

export async function handleIdeGitLog(url: URL, deps: IdeHttpDeps): Promise<void> {
  const limitRaw = Number(url.searchParams.get("limit") ?? "25");
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(80, Math.round(limitRaw)) : 25;
  const res = await execGit(deps.getWorkspaceDir(), [
    "log",
    `-${limit}`,
    "--pretty=format:%H%x09%h%x09%an%x09%cr%x09%s",
  ]);
  if (!res.ok) {
    deps.sendJson(200, { ok: true, commits: [] });
    return;
  }
  const commits = res.stdout
    .toString("utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((line) => {
      const [hash, shortHash, author, date, ...subjectParts] = line.split("\t");
      return {
        hash: hash ?? "",
        shortHash: shortHash ?? "",
        author: author ?? "",
        date: date ?? "",
        subject: subjectParts.join("\t"),
      };
    });
  deps.sendJson(200, { ok: true, commits });
}

export async function handleIdeGitStashList(deps: IdeHttpDeps): Promise<void> {
  const res = await execGit(deps.getWorkspaceDir(), ["stash", "list", "--pretty=format:%gd%x09%cr%x09%gs"]);
  if (!res.ok) {
    deps.sendJson(200, { ok: true, entries: [] });
    return;
  }
  const entries = res.stdout
    .toString("utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((line) => {
      const [ref, date, ...msgParts] = line.split("\t");
      return { ref: ref ?? "", date: date ?? "", message: msgParts.join("\t") };
    });
  deps.sendJson(200, { ok: true, entries });
}

export async function handleIdeGitStashOp(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const action = typeof parsed.value.action === "string" ? parsed.value.action.trim() : "";
  const ref = typeof parsed.value.ref === "string" ? parsed.value.ref.trim() : "";
  const message = typeof parsed.value.message === "string" ? parsed.value.message.trim() : "";
  if (ref && !/^stash@\{\d+\}$/.test(ref)) {
    deps.sendJson(400, { error: "invalid_stash_ref", message: `非法 Stash 引用：${ref}` });
    return;
  }
  let args: string[];
  if (action === "push") {
    args = message ? ["stash", "push", "-u", "-m", message] : ["stash", "push", "-u"];
  } else if (action === "pop" || action === "apply" || action === "drop") {
    args = ref ? ["stash", action, ref] : ["stash", action];
  } else {
    deps.sendJson(400, { error: "invalid_stash_action", message: "action must be push | pop | apply | drop" });
    return;
  }
  const res = await execGit(deps.getWorkspaceDir(), args);
  if (!res.ok) {
    deps.sendJson(400, { error: "git_stash_failed", message: res.stderr.trim() || res.stdout.toString("utf8").trim() });
    return;
  }
  deps.sendJson(200, { ok: true, action, output: res.stdout.toString("utf8").trim() });
}
