/**
 * Calcite-Native IDE · Daemon Workspace HTTP Service (`/api/ide/files`, `/search`, `/replace`, `/vscode-config`).
 *
 * Security: authenticated via caller (`checkOrigin` + `checkBearer`), strict `resolveWithin` + `realpathSync`,
 * hard-blocks `.git`, `node_modules`, `.calcite/agent`, `auth.json`, `models-store.json`, `daemon.lock`.
 */
import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage } from "node:http";
import { dirname, extname, join, relative } from "node:path";
import { assertSafeRelativePath, resolveWithin } from "@calcite/contract";

export const IDE_MAX_BODY_BYTES = 1024 * 1024;
const MAX_SCANNED_FILES = 5_000;
const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8_192;

const DEFAULT_IGNORED_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", ".calcite",
  "__pycache__", ".venv", ".turbo", ".cache", "coverage", "test-results",
]);

const FORBIDDEN_WORKSPACE_SEGMENTS = new Set([
  ".git",
  "node_modules",
  ".calcite",
  "auth.json",
  "models-store.json",
  "daemon.lock",
]);

function hasForbiddenWorkspaceSegment(relPath: string): boolean {
  return relPath
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((seg) => FORBIDDEN_WORKSPACE_SEGMENTS.has(seg.replace(/[. ]+$/, "").toLowerCase()));
}

const MAX_REGEX_QUERY_LENGTH = 256;
const MAX_REGEX_QUANTIFIERS = 24;
const MAX_REGEX_BOUND_REPEAT = 100;
const SEARCH_TIME_BUDGET_MS = 5_000;

function escapeRegexLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Guards against catastrophic-backtracking (ReDoS) regex patterns on user-supplied IDE search/replace queries.
 * Rejects overlong queries, backreferences, excessive quantifier counts, huge bounded repeats,
 * and nested quantifiers (e.g. `(a+)+`, `(a|a)+`, `([a-z]+)*`).
 */
export function validateSafeIdeRegex(pattern: string): { ok: true } | { ok: false; message: string } {
  if (pattern.length > MAX_REGEX_QUERY_LENGTH) {
    return { ok: false, message: `Regex query exceeds maximum length (${MAX_REGEX_QUERY_LENGTH})` };
  }
  let inCharClass = false;
  let totalQuantifiers = 0;
  const groupStack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (!inCharClass && next && /[1-9]/.test(next)) {
        return { ok: false, message: "Regex backreferences are disallowed for ReDoS safety" };
      }
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      groupStack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === "|") {
      const top = groupStack[groupStack.length - 1];
      if (top) top.hasAlternation = true;
      continue;
    }
    if (ch === ")") {
      const closed = groupStack.pop();
      const after = pattern[i + 1];
      let groupQuantified = false;
      if (after === "+" || after === "*") {
        groupQuantified = true;
      } else if (after === "{") {
        const closeBrace = pattern.indexOf("}", i + 2);
        if (closeBrace > i + 2) {
          const inner = pattern.slice(i + 2, closeBrace);
          const m = /^(\d+)(?:,(\d*))?$/.exec(inner);
          if (m) {
            const min = Number(m[1]);
            const max = m[2] === undefined ? min : m[2] === "" ? Infinity : Number(m[2]);
            if (max > 1) groupQuantified = true;
          }
        }
      }
      if (closed && groupQuantified && (closed.hasQuantifier || closed.hasAlternation)) {
        return { ok: false, message: "Nested quantifier or quantified alternation rejected for ReDoS safety" };
      }
      if (groupStack.length > 0 && (groupQuantified || closed?.hasQuantifier)) {
        groupStack[groupStack.length - 1]!.hasQuantifier = true;
      }
      continue;
    }
    if (ch === "+" || ch === "*") {
      totalQuantifiers += 1;
      if (groupStack.length > 0) groupStack[groupStack.length - 1]!.hasQuantifier = true;
      if (totalQuantifiers > MAX_REGEX_QUANTIFIERS) {
        return { ok: false, message: "Regex contains too many quantifiers for ReDoS safety" };
      }
      continue;
    }
    if (ch === "?") {
      const prev = pattern[i - 1];
      if (prev !== "(" && prev !== "+" && prev !== "*" && prev !== "?" && prev !== "}") {
        totalQuantifiers += 1;
        if (groupStack.length > 0) groupStack[groupStack.length - 1]!.hasQuantifier = true;
      }
      continue;
    }
    if (ch === "{") {
      const closeBrace = pattern.indexOf("}", i + 1);
      if (closeBrace > i + 1) {
        const inner = pattern.slice(i + 1, closeBrace);
        const m = /^(\d+)(?:,(\d*))?$/.exec(inner);
        if (m) {
          const min = Number(m[1]);
          const max = m[2] === undefined ? min : m[2] === "" ? Infinity : Number(m[2]);
          if (min > MAX_REGEX_BOUND_REPEAT || (Number.isFinite(max) && max > MAX_REGEX_BOUND_REPEAT)) {
            return { ok: false, message: `Regex repetition bound exceeds limit (${MAX_REGEX_BOUND_REPEAT})` };
          }
          totalQuantifiers += 1;
          if (groupStack.length > 0 && max > 1) groupStack[groupStack.length - 1]!.hasQuantifier = true;
          if (totalQuantifiers > MAX_REGEX_QUANTIFIERS) {
            return { ok: false, message: "Regex contains too many quantifiers for ReDoS safety" };
          }
          i = closeBrace;
        }
      }
    }
  }
  return { ok: true };
}

export interface IdeHttpDeps {
  checkOrigin: () => boolean;
  checkBearer: () => boolean;
  sendJson: (status: number, body: unknown) => void;
  getWorkspaceDir: () => string;
}

export interface IdeFileEntry { path: string; name: string; ext: string; size: number; }
export interface IdeSearchMatch { line: number; column: number; text: string; matchStart: number; matchEnd: number; }
export interface IdeSearchFileResult { path: string; matches: IdeSearchMatch[]; }
export interface IdeVscodeConfigResponse {
  ok: true;
  hasVscodeSettings: boolean;
  hasVscodeMcp: boolean;
  editor: { tabSize: number; insertSpaces: boolean; wordWrap: "on" | "off" };
  filesExclude: string[];
  mcpServerIds: string[];
}

export function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export function readIdeJsonBody(
  req: IncomingMessage,
  maxBytes = IDE_MAX_BODY_BYTES,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (r: { ok: true; value: Record<string, unknown> } | { ok: false; status: number; error: string }): void => {
      if (done) return;
      done = true;
      resolve(r);
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) { finish({ ok: false, status: 413, error: "payload_too_large" }); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) { finish({ ok: true, value: {} }); return; }
      try {
        const parsed = JSON.parse(text) as unknown;
        finish(isPlainRecord(parsed) ? { ok: true, value: parsed } : { ok: false, status: 400, error: "bad_json" });
      } catch {
        finish({ ok: false, status: 400, error: "bad_json" });
      }
    });
    req.on("error", () => finish({ ok: false, status: 400, error: "body_error" }));
  });
}

export type SafeWorkspacePathVerdict =
  | { ok: true; relPath: string; absPath: string }
  | { ok: false; status: number; error: string; message: string };

export function resolveSafeWorkspacePath(
  workspaceDir: string,
  rawPath: string,
  opts?: { stripTrailingSlash?: boolean },
): SafeWorkspacePathVerdict {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return { ok: false, status: 400, error: "invalid_path", message: "Path must be a non-empty relative string" };
  }
  const baseNorm = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const normalized = opts?.stripTrailingSlash ? baseNorm.replace(/\/+$/, "") : baseNorm;
  if (!normalized || normalized.includes("\0")) {
    return { ok: false, status: 400, error: "invalid_path", message: "Path is empty or contains NUL byte" };
  }
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.startsWith("//") || normalized.split("/").includes("..")) {
    return { ok: false, status: 403, error: "forbidden_path", message: "Path traversal or absolute path is forbidden" };
  }
  try {
    assertSafeRelativePath(normalized, "path");
  } catch (err) {
    return { ok: false, status: 403, error: "forbidden_path", message: err instanceof Error ? err.message : String(err) };
  }
  if (hasForbiddenWorkspaceSegment(normalized)) {
    return { ok: false, status: 403, error: "forbidden_path", message: `Protected path denied: ${normalized}` };
  }
  let absPath: string;
  try {
    absPath = resolveWithin(workspaceDir, normalized);
  } catch {
    return { ok: false, status: 403, error: "forbidden_path", message: "Path escapes workspace root" };
  }
  try {
    const realRoot = realpathSync(workspaceDir);
    let probe = absPath;
    while (!existsSync(probe)) {
      try {
        if (lstatSync(probe).isSymbolicLink()) {
          return { ok: false, status: 403, error: "forbidden_path", message: "Dangling symlink denied" };
        }
      } catch {
        /* ENOENT */
      }
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (existsSync(probe)) {
      const realProbe = realpathSync(probe);
      if (realProbe !== realRoot) resolveWithin(realRoot, realProbe);
      const relFromRoot = relative(realRoot, realProbe).replace(/\\/g, "/");
      if (relFromRoot && hasForbiddenWorkspaceSegment(relFromRoot)) {
        return { ok: false, status: 403, error: "forbidden_path", message: `Protected path denied: ${normalized}` };
      }
    }
  } catch {
    return { ok: false, status: 403, error: "forbidden_path", message: "Symlink escapes workspace root" };
  }
  return { ok: true, relPath: normalized, absPath };
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function loadBasicGitignoreDirs(workspaceDir: string): Set<string> {
  const dirs = new Set<string>(DEFAULT_IGNORED_DIRS);
  const gi = join(workspaceDir, ".gitignore");
  if (!existsSync(gi)) return dirs;
  try {
    for (const rawLine of readFileSync(gi, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("!") || /[*?[\]]/.test(line)) continue;
      const cleaned = line.replace(/^\/+/, "").replace(/\/+$/, "");
      if (cleaned && !cleaned.includes("/")) dirs.add(cleaned);
    }
  } catch { /* ignore unreadable .gitignore */ }
  return dirs;
}

function walkWorkspaceFiles(
  workspaceDir: string,
  maxScan = MAX_SCANNED_FILES,
): { files: IdeFileEntry[]; hitScanCap: boolean } {
  const ignoredDirs = loadBasicGitignoreDirs(workspaceDir);
  const files: IdeFileEntry[] = [];
  let hitScanCap = false;
  let realRoot: string;
  try { realRoot = realpathSync(workspaceDir); } catch { return { files, hitScanCap: false }; }

  const walk = (absDir: string, relPrefix: string): void => {
    if (hitScanCap) return;
    let entries;
    try { entries = readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (hitScanCap) return;
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!ignoredDirs.has(entry.name)) walk(join(absDir, entry.name), rel);
        continue;
      }
      if (!entry.isFile() || hasForbiddenWorkspaceSegment(rel)) continue;
      const abs = join(absDir, entry.name);
      try {
        const st = lstatSync(abs);
        if (!st.isFile()) continue;
        resolveWithin(realRoot, realpathSync(abs));
        files.push({ path: rel, name: entry.name, ext: extname(entry.name).toLowerCase(), size: st.size });
        if (files.length >= maxScan) { hitScanCap = true; return; }
      } catch { /* skip unreadable or out-of-root file */ }
    }
  };
  walk(workspaceDir, "");
  return { files, hitScanCap };
}

function scoreFuzzyPath(queryLower: string, relPath: string, name: string): number {
  const pathLower = relPath.toLowerCase();
  const nameLower = name.toLowerCase();
  if (nameLower === queryLower) return 10_000;
  if (nameLower.startsWith(queryLower)) return 8_000 - nameLower.length;
  const nameIdx = nameLower.indexOf(queryLower);
  if (nameIdx >= 0) return 6_000 - nameIdx * 8 - nameLower.length;
  const pathIdx = pathLower.indexOf(queryLower);
  if (pathIdx >= 0) return 4_000 - pathIdx * 4 - pathLower.length;

  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let pi = 0; pi < pathLower.length && qi < queryLower.length; pi += 1) {
    if (pathLower[pi] === queryLower[qi]) {
      consecutive += 1;
      const prev = pi === 0 ? "/" : pathLower[pi - 1]!;
      const boundary = prev === "/" || prev === "-" || prev === "_" || prev === ".";
      score += 10 + consecutive * 6 + (boundary ? 15 : 0);
      qi += 1;
    } else {
      consecutive = 0;
    }
  }
  return qi < queryLower.length ? 0 : Math.max(1, 1_000 + score - pathLower.length);
}

function compileGlobList(raw: unknown): RegExp[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  const patterns: RegExp[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim().replace(/\\/g, "/");
    if (!trimmed) continue;
    const escaped = trimmed
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, "___DS___")
      .replace(/\*/g, "[^/]*")
      .replace(/\?/g, "[^/]")
      .replace(/___DS___/g, ".*");
    try {
      patterns.push(new RegExp(trimmed.includes("/") ? `^${escaped}$` : `(?:^|/)${escaped}$`, "i"));
    } catch { /* ignore malformed glob fragment */ }
  }
  return patterns;
}

export function writeAtomicBuffer(absPath: string, data: Buffer | string): void {
  mkdirSync(dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.calcite-op-${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, data);
  try {
    renameSync(tmpPath, absPath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore tmp cleanup error */ }
    throw err;
  }
}

/** Strips `//` and `/* ... *\/` comments plus trailing commas outside string literals (JSONC). */
export function parseJsoncLoose(rawText: string): unknown {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < rawText.length; ) {
    const ch = rawText[i]!;
    const next = rawText[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; i += 1; continue; }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < rawText.length && rawText[i] !== "\n" && rawText[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < rawText.length && !(rawText[i] === "*" && rawText[i + 1] === "/")) i += 1;
      i = Math.min(rawText.length, i + 2);
      continue;
    }
    out += ch;
    i += 1;
  }
  return JSON.parse(out.replace(/,\s*([}\]])/g, "$1")) as unknown;
}

export function handleIdeListFiles(url: URL, deps: IdeHttpDeps): void {
  const workspaceDir = deps.getWorkspaceDir();
  const q = (url.searchParams.get("q") ?? "").trim();
  const rawLimit = Number(url.searchParams.get("limit") ?? "200");
  const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.floor(rawLimit))) : 200;

  const { files, hitScanCap } = walkWorkspaceFiles(workspaceDir, MAX_SCANNED_FILES);
  let ranked: IdeFileEntry[];
  if (q.length > 0) {
    const qLower = q.toLowerCase();
    ranked = files
      .map((entry) => ({ entry, score: scoreFuzzyPath(qLower, entry.path, entry.name) }))
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || a.entry.path.length - b.entry.path.length || a.entry.path.localeCompare(b.entry.path))
      .map((s) => s.entry);
  } else {
    ranked = files.sort((a, b) => a.path.localeCompare(b.path));
  }

  deps.sendJson(200, {
    ok: true,
    workspaceDir,
    files: ranked.slice(0, limit),
    truncated: hitScanCap || ranked.length > limit,
  });
}

export async function handleIdeSearch(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const body = parsed.value;
  const query = typeof body.query === "string" ? body.query : "";
  if (!query) { deps.sendJson(400, { error: "invalid_query", message: '"query" must be a non-empty string' }); return; }

  const isRegex = body.isRegex === true;
  const caseSensitive = body.caseSensitive === true;
  const rawMax = typeof body.maxResults === "number" ? body.maxResults : 200;
  const maxResults = Number.isFinite(rawMax) ? Math.min(500, Math.max(1, Math.floor(rawMax))) : 200;

  let regex: RegExp | undefined;
  if (isRegex) {
    try { regex = new RegExp(query, caseSensitive ? "g" : "gi"); } catch (err) {
      deps.sendJson(400, { error: "invalid_regex", message: err instanceof Error ? err.message : String(err) });
      return;
    }
    const safety = validateSafeIdeRegex(query);
    if (!safety.ok) {
      deps.sendJson(400, { error: "unsafe_regex", message: safety.message });
      return;
    }
  } else if (!caseSensitive) {
    regex = new RegExp(escapeRegexLiteral(query), "gi");
  }
  const includeGlobs = compileGlobList(body.include);
  const excludeGlobs = compileGlobList(body.exclude);
  const workspaceDir = deps.getWorkspaceDir();
  const { files } = walkWorkspaceFiles(workspaceDir, MAX_SCANNED_FILES);

  const results: IdeSearchFileResult[] = [];
  let totalMatches = 0;
  let filesSearched = 0;
  let truncated = false;
  const searchDeadline = Date.now() + SEARCH_TIME_BUDGET_MS;

  for (const entry of files) {
    if (totalMatches >= maxResults || Date.now() > searchDeadline) { truncated = true; break; }
    if (entry.size > MAX_TEXT_FILE_BYTES) continue;
    if (includeGlobs.length > 0 && !includeGlobs.some((re) => re.test(entry.path))) continue;
    if (excludeGlobs.length > 0 && excludeGlobs.some((re) => re.test(entry.path))) continue;
    let buf: Buffer;
    try { buf = readFileSync(join(workspaceDir, entry.path)); } catch { continue; }
    if (isBinaryBuffer(buf)) continue;
    filesSearched += 1;

    const lines = buf.toString("utf8").split(/\r?\n/);
    const fileMatches: IdeSearchMatch[] = [];
    for (let li = 0; li < lines.length && totalMatches < maxResults; li += 1) {
      if ((li & 63) === 0 && Date.now() > searchDeadline) { truncated = true; break; }
      const rawLine = lines[li]!;
      const clipped = rawLine.length > 400 ? rawLine.slice(0, 400) : rawLine;
      if (regex) {
        regex.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = regex.exec(rawLine)) !== null) {
          fileMatches.push({
            line: li + 1,
            column: m.index + 1,
            text: clipped,
            matchStart: Math.min(m.index, clipped.length),
            matchEnd: Math.min(m.index + m[0].length, clipped.length),
          });
          totalMatches += 1;
          if (totalMatches >= maxResults) { truncated = true; break; }
          if (m[0].length === 0) regex.lastIndex += 1;
        }
      } else {
        for (let pos = 0; pos <= rawLine.length; ) {
          const idx = rawLine.indexOf(query, pos);
          if (idx < 0) break;
          fileMatches.push({
            line: li + 1,
            column: idx + 1,
            text: clipped,
            matchStart: Math.min(idx, clipped.length),
            matchEnd: Math.min(idx + query.length, clipped.length),
          });
          totalMatches += 1;
          if (totalMatches >= maxResults) { truncated = true; break; }
          pos = idx + Math.max(1, query.length);
        }
      }
    }
    if (fileMatches.length > 0) results.push({ path: entry.path, matches: fileMatches });
  }

  deps.sendJson(200, { ok: true, query, totalMatches, filesSearched, truncated, files: results });
}

export function replaceTextContent(
  content: string,
  query: string,
  replacement: string,
  opts: { isRegex: boolean; caseSensitive: boolean; regex?: RegExp },
): { next: string; count: number } {
  let count = 0;
  if (opts.isRegex && opts.regex) {
    const re = new RegExp(opts.regex.source, opts.regex.flags);
    const next = content.replace(re, (...args) => {
      count += 1;
      const fullMatch = args[0] as string;
      const offset = args[args.length - 2] as number;
      const whole = args[args.length - 1] as string;
      const groups = args.slice(1, args.length - 2);
      return replacement.replace(/\$(\$|&|`|'|\d{1,2})/g, (_tok, ref: string) => {
        if (ref === "$") return "$";
        if (ref === "&") return fullMatch;
        if (ref === "`") return whole.slice(0, offset);
        if (ref === "'") return whole.slice(offset + fullMatch.length);
        const idx = Number(ref) - 1;
        return idx >= 0 && idx < groups.length && typeof groups[idx] === "string" ? (groups[idx] as string) : "";
      });
    });
    return { next, count };
  }
  if (!opts.caseSensitive) {
    // Use escaped case-insensitive RegExp instead of `.toLowerCase().indexOf()` to prevent UTF-16 index drift
    // on Unicode characters whose lowercase form expands (e.g. U+0130 "İ" -> "i\u0307").
    const re = new RegExp(escapeRegexLiteral(query), "gi");
    const next = content.replace(re, () => {
      count += 1;
      return replacement;
    });
    return { next, count };
  }
  let out = "";
  let pos = 0;
  while (pos <= content.length) {
    const idx = content.indexOf(query, pos);
    if (idx < 0) { out += content.slice(pos); break; }
    out += content.slice(pos, idx) + replacement;
    count += 1;
    pos = idx + query.length;
  }
  return { next: out, count };
}

export async function handleIdeReplace(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const body = parsed.value;
  const query = typeof body.query === "string" ? body.query : "";
  const replacement = typeof body.replacement === "string" ? body.replacement : undefined;
  if (!query || replacement === undefined) {
    deps.sendJson(400, { error: "invalid_params", message: 'Required: non-empty "query" and string "replacement"' });
    return;
  }
  const isRegex = body.isRegex === true;
  const caseSensitive = body.caseSensitive === true;
  const dryRun = body.dryRun === true;

  let regex: RegExp | undefined;
  if (isRegex) {
    try { regex = new RegExp(query, caseSensitive ? "g" : "gi"); } catch (err) {
      deps.sendJson(400, { error: "invalid_regex", message: err instanceof Error ? err.message : String(err) });
      return;
    }
    const safety = validateSafeIdeRegex(query);
    if (!safety.ok) {
      deps.sendJson(400, { error: "unsafe_regex", message: safety.message });
      return;
    }
  }

  const workspaceDir = deps.getWorkspaceDir();
  const targets: Array<{ relPath: string; absPath: string }> = [];
  if (Array.isArray(body.paths) && body.paths.length > 0) {
    for (const rawPath of body.paths) {
      if (typeof rawPath !== "string") {
        deps.sendJson(400, { error: "invalid_path", message: "Every item in paths must be a string" });
        return;
      }
      const checked = resolveSafeWorkspacePath(workspaceDir, rawPath);
      if (!checked.ok) {
        deps.sendJson(checked.status, { error: checked.error, path: rawPath, message: checked.message });
        return;
      }
      targets.push({ relPath: checked.relPath, absPath: checked.absPath });
    }
  } else {
    for (const f of walkWorkspaceFiles(workspaceDir, MAX_SCANNED_FILES).files) {
      if (f.size <= MAX_TEXT_FILE_BYTES) targets.push({ relPath: f.path, absPath: join(workspaceDir, f.path) });
    }
  }

  const results: Array<{ path: string; replacements: number }> = [];
  let filesChanged = 0;
  let totalReplacements = 0;
  for (const target of targets) {
    if (!existsSync(target.absPath)) continue;
    let buf: Buffer;
    try {
      const st = statSync(target.absPath);
      if (!st.isFile() || st.size > MAX_TEXT_FILE_BYTES) continue;
      buf = readFileSync(target.absPath);
    } catch { continue; }
    if (isBinaryBuffer(buf)) continue;

    const { next, count } = replaceTextContent(buf.toString("utf8"), query, replacement, { isRegex, caseSensitive, regex });
    if (count > 0) {
      if (!dryRun) writeAtomicBuffer(target.absPath, next);
      filesChanged += 1;
      totalReplacements += count;
      results.push({ path: target.relPath, replacements: count });
    }
  }
  deps.sendJson(200, { ok: true, dryRun, filesChanged, totalReplacements, results });
}

export function handleIdeVscodeConfig(deps: IdeHttpDeps): void {
  const workspaceDir = deps.getWorkspaceDir();
  const settingsPath = join(workspaceDir, ".vscode", "settings.json");
  const mcpPath = join(workspaceDir, ".vscode", "mcp.json");

  let hasVscodeSettings = false;
  let tabSize = 2;
  let insertSpaces = true;
  let wordWrap: "on" | "off" = "off";
  const filesExclude: string[] = [];

  if (existsSync(settingsPath)) {
    try {
      resolveWithin(realpathSync(workspaceDir), realpathSync(settingsPath));
      const parsed = parseJsoncLoose(readFileSync(settingsPath, "utf8"));
      if (isPlainRecord(parsed)) {
        hasVscodeSettings = true;
        if (typeof parsed["editor.tabSize"] === "number" && Number.isInteger(parsed["editor.tabSize"])) {
          tabSize = Math.min(16, Math.max(1, parsed["editor.tabSize"]));
        }
        if (typeof parsed["editor.insertSpaces"] === "boolean") insertSpaces = parsed["editor.insertSpaces"];
        if (typeof parsed["editor.wordWrap"] === "string") {
          const ww = parsed["editor.wordWrap"].trim().toLowerCase();
          wordWrap = ww === "on" || ww === "wordwrapcolumn" || ww === "bounded" ? "on" : "off";
        }
        if (isPlainRecord(parsed["files.exclude"])) {
          for (const [pattern, enabled] of Object.entries(parsed["files.exclude"])) {
            if (enabled === true && pattern.trim()) filesExclude.push(pattern);
          }
          filesExclude.sort((a, b) => a.localeCompare(b));
        }
      }
    } catch { /* tolerate malformed settings.json */ }
  }

  let hasVscodeMcp = false;
  const mcpServerIdSet = new Set<string>();
  if (existsSync(mcpPath)) {
    try {
      resolveWithin(realpathSync(workspaceDir), realpathSync(mcpPath));
      const parsed = parseJsoncLoose(readFileSync(mcpPath, "utf8"));
      if (isPlainRecord(parsed)) {
        hasVscodeMcp = true;
        const container = isPlainRecord(parsed.servers)
          ? parsed.servers
          : isPlainRecord(parsed.mcpServers)
            ? parsed.mcpServers
            : undefined;
        if (container) {
          for (const id of Object.keys(container)) {
            if (id.trim()) mcpServerIdSet.add(id.trim());
          }
        }
      }
    } catch { /* tolerate malformed mcp.json */ }
  }

  deps.sendJson(200, {
    ok: true,
    hasVscodeSettings,
    hasVscodeMcp,
    editor: { tabSize, insertSpaces, wordWrap },
    filesExclude,
    mcpServerIds: [...mcpServerIdSet].sort((a, b) => a.localeCompare(b)),
  } satisfies IdeVscodeConfigResponse);
}
