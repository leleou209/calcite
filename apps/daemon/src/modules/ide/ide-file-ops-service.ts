/**
 * Calcite-Native IDE · Daemon Workspace File Operations Service (`/api/workspace/file/{create,rename,duplicate,delete}`).
 *
 * Security invariants:
 * - Strictly authenticated by caller (`checkOrigin` 403 + `checkBearer` 401);
 * - Every source/target path validated via `resolveSafeFileOpPath` (blocks `..`, NUL, absolute/UNC,
 *   `.git`, `node_modules`, `.calcite/agent`, `auth.json`, `models-store.json`, `daemon.lock`, and symlink escapes).
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { resolveWithin } from "@calcite/contract";
import { createStarterOfficeBuffer } from "@calcite/node-agent";
import {
  readIdeJsonBody,
  resolveSafeWorkspacePath,
  writeAtomicBuffer,
  type IdeHttpDeps,
  type SafeWorkspacePathVerdict,
} from "./ide-workspace-service.ts";
import { createStarterPdfBuffer } from "./ide-office-service.ts";

const MAX_CREATE_BYTES = 4 * 1024 * 1024;
const MAX_DUPLICATE_BYTES = 32 * 1024 * 1024;
const MAX_IMPORT_LOCAL_FILE_BYTES = 64 * 1024 * 1024;
const MAX_IMPORT_INLINE_BODY_BYTES = 26 * 1024 * 1024;
const MAX_IMPORT_BATCH_FILES = 50;
const SENSITIVE_IMPORT_BASENAMES = new Set([
  "auth.json",
  "models-store.json",
  "daemon.lock",
  "daemon.token",
  "secrets.json",
  ".npmrc",
  ".netrc",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);
const SENSITIVE_IMPORT_EXTS = new Set([".pem", ".key", ".p12", ".pfx", ".jks"]);
const SAFE_ENV_TEMPLATE_NAMES = new Set([".env.example", ".env.sample", ".env.template"]);
const INVALID_SINGLE_SEGMENT_RE = /[\\/:*?"<>|\0]/;

function isSensitiveImportFileName(rawName: string): boolean {
  const cleaned = rawName.trim().replace(/[. ]+$/, "").toLowerCase();
  if (!cleaned) return false;
  if (SENSITIVE_IMPORT_BASENAMES.has(cleaned)) return true;
  if (cleaned === ".env" || (cleaned.startsWith(".env.") && !SAFE_ENV_TEMPLATE_NAMES.has(cleaned))) {
    return true;
  }
  const ext = extname(cleaned);
  if (ext && SENSITIVE_IMPORT_EXTS.has(ext)) return true;
  return false;
}

function isUnderDir(candidate: string, dir: string): boolean {
  const isWin = process.platform === "win32";
  const a = isWin ? resolve(dir).toLowerCase() : resolve(dir);
  const b = isWin ? resolve(candidate).toLowerCase() : resolve(candidate);
  return b === a || b.startsWith(a + sep);
}

function isProtectedImportSourcePath(absPath: string): boolean {
  const segs = absPath
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map((s) => s.replace(/[. ]+$/, "").toLowerCase());
  if (segs.some((s) => s === ".git" || s === ".calcite")) return true;
  const protectedRoots: string[] = [join(homedir(), ".calcite", "agent")];
  if (process.env.CALCITE_AGENT_DIR?.trim()) {
    protectedRoots.push(process.env.CALCITE_AGENT_DIR.trim());
  }
  for (const root of protectedRoots) {
    let realRoot = resolve(root);
    try {
      realRoot = realpathSync(realRoot);
    } catch {
      /* ignore missing dir */
    }
    if (isUnderDir(absPath, root) || isUnderDir(absPath, realRoot)) return true;
  }
  return false;
}

function sanitizeFlatFileName(raw: string): string {
  const leaf = raw.trim().split(/[\\/]/).pop()?.trim() ?? "";
  const cleaned = leaf.replace(/[:*?"<>|\0]/g, "_").replace(/^\.+$/, "").trim();
  return cleaned || "imported-file";
}

function validateSingleFolderSegment(raw: string): { ok: true; name: string } | { ok: false; message: string } {
  const name = raw.trim();
  if (!name || name === "." || name === ".." || INVALID_SINGLE_SEGMENT_RE.test(name)) {
    return { ok: false, message: '封包文件夹名不能包含路径分隔符或非法字符 (: * ? " < > |)' };
  }
  if (name === ".calcite" || name === ".git" || name === "node_modules") {
    return { ok: false, message: `禁止使用系统保留名称：${name}` };
  }
  return { ok: true, name };
}

function allocateUniqueRelPath(
  workspaceDir: string,
  dirRel: string,
  fileName: string,
  overwrite: boolean,
): { ok: true; relPath: string; absPath: string; renamed: boolean } | { ok: false; status: number; error: string; message: string } {
  const cleanDir = dirRel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const safeName = sanitizeFlatFileName(fileName);
  const firstRel = cleanDir ? `${cleanDir}/${safeName}` : safeName;
  const firstChecked = resolveSafeFileOpPath(workspaceDir, firstRel);
  if (!firstChecked.ok) return firstChecked;
  if (overwrite || !existsSync(firstChecked.absPath)) {
    return { ok: true, relPath: firstChecked.relPath, absPath: firstChecked.absPath, renamed: false };
  }
  const ext = extname(safeName);
  const stem = ext && safeName.length > ext.length ? safeName.slice(0, -ext.length) : safeName;
  for (let n = 2; n <= 999; n += 1) {
    const candidateName = `${stem}-${n}${ext}`;
    const candidateRel = cleanDir ? `${cleanDir}/${candidateName}` : candidateName;
    const checked = resolveSafeFileOpPath(workspaceDir, candidateRel);
    if (checked.ok && !existsSync(checked.absPath)) {
      return { ok: true, relPath: checked.relPath, absPath: checked.absPath, renamed: true };
    }
  }
  const fallbackName = `${stem}-${randomBytes(3).toString("hex")}${ext}`;
  const fallbackRel = cleanDir ? `${cleanDir}/${fallbackName}` : fallbackName;
  const checked = resolveSafeFileOpPath(workspaceDir, fallbackRel);
  if (!checked.ok) return checked;
  return { ok: true, relPath: checked.relPath, absPath: checked.absPath, renamed: true };
}

export { writeAtomicBuffer };

export function resolveSafeFileOpPath(workspaceDir: string, rawPath: string): SafeWorkspacePathVerdict {
  return resolveSafeWorkspacePath(workspaceDir, rawPath, { stripTrailingSlash: true });
}

function buildAutoCopyRelPath(workspaceDir: string, fromRel: string): string {
  const slashIdx = fromRel.lastIndexOf("/");
  const dirPart = slashIdx >= 0 ? fromRel.slice(0, slashIdx) : "";
  const fileName = slashIdx >= 0 ? fromRel.slice(slashIdx + 1) : fromRel;
  const ext = extname(fileName);
  const stem = ext && fileName.length > ext.length ? fileName.slice(0, -ext.length) : fileName;

  for (let n = 1; n <= 999; n += 1) {
    const suffix = n === 1 ? ".copy" : `.copy${n}`;
    const candidateRel = dirPart ? `${dirPart}/${stem}${suffix}${ext}` : `${stem}${suffix}${ext}`;
    const checked = resolveSafeFileOpPath(workspaceDir, candidateRel);
    if (checked.ok && !existsSync(checked.absPath)) return checked.relPath;
  }
  const fallbackName = `${stem}.copy-${randomBytes(3).toString("hex")}${ext}`;
  return dirPart ? `${dirPart}/${fallbackName}` : fallbackName;
}

/** `POST /api/workspace/file/create`: `{ path, content?, overwrite? }` */
export async function handleIdeFileCreate(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req, MAX_CREATE_BYTES + 64 * 1024);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const workspaceDir = deps.getWorkspaceDir();
  const rawPath = typeof parsed.value.path === "string" ? parsed.value.path : "";
  const content = typeof parsed.value.content === "string" ? parsed.value.content : "";
  const overwrite = parsed.value.overwrite === true;

  const checked = resolveSafeFileOpPath(workspaceDir, rawPath);
  if (!checked.ok) { deps.sendJson(checked.status, { error: checked.error, message: checked.message }); return; }
  if (existsSync(checked.absPath) && !overwrite) {
    deps.sendJson(409, { error: "file_already_exists", path: checked.relPath, message: `File already exists: ${checked.relPath}` });
    return;
  }
  let buf: Buffer = Buffer.from(content, "utf8");
  if (buf.length > MAX_CREATE_BYTES) {
    deps.sendJson(413, { error: "payload_too_large", message: "Content exceeds 4 MiB limit" });
    return;
  }
  try {
    if (content.length === 0) {
      const ext = extname(checked.relPath).toLowerCase();
      if (ext === ".docx" || ext === ".xlsx" || ext === ".pptx" || ext === ".odt" || ext === ".rtf") {
        buf = createStarterOfficeBuffer(ext.slice(1) as "docx" | "xlsx" | "pptx" | "odt" | "rtf", basename(checked.relPath));
      } else if (ext === ".pdf") {
        buf = await createStarterPdfBuffer(basename(checked.relPath));
      }
    }
    writeAtomicBuffer(checked.absPath, buf);
    deps.sendJson(200, { ok: true, path: checked.relPath, sizeBytes: buf.length });
  } catch (err) {
    deps.sendJson(500, { error: "file_create_failed", message: err instanceof Error ? err.message : String(err) });
  }
}

/** `POST /api/workspace/file/rename`: `{ fromPath, toPath }` (supports editing filename and/or extension, plus folders) */
export async function handleIdeFileRename(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req, 64 * 1024);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const workspaceDir = deps.getWorkspaceDir();
  const fromChecked = resolveSafeFileOpPath(workspaceDir, typeof parsed.value.fromPath === "string" ? parsed.value.fromPath : "");
  if (!fromChecked.ok) { deps.sendJson(fromChecked.status, { error: fromChecked.error, message: fromChecked.message }); return; }
  const toChecked = resolveSafeFileOpPath(workspaceDir, typeof parsed.value.toPath === "string" ? parsed.value.toPath : "");
  if (!toChecked.ok) { deps.sendJson(toChecked.status, { error: toChecked.error, message: toChecked.message }); return; }
  if (!existsSync(fromChecked.absPath)) { deps.sendJson(404, { error: "file_not_found", path: fromChecked.relPath }); return; }
  if (fromChecked.relPath === toChecked.relPath) {
    deps.sendJson(200, { ok: true, fromPath: fromChecked.relPath, toPath: toChecked.relPath });
    return;
  }
  const isCaseOnlyRename = fromChecked.relPath.toLowerCase() === toChecked.relPath.toLowerCase();
  if (!isCaseOnlyRename && existsSync(toChecked.absPath)) {
    deps.sendJson(409, { error: "target_already_exists", toPath: toChecked.relPath, message: `Target already exists: ${toChecked.relPath}` });
    return;
  }
  if (toChecked.relPath.startsWith(`${fromChecked.relPath}/`)) {
    deps.sendJson(400, { error: "invalid_rename_target", message: "Cannot move a directory into itself" });
    return;
  }
  try {
    mkdirSync(dirname(toChecked.absPath), { recursive: true });
    renameSync(fromChecked.absPath, toChecked.absPath);
    deps.sendJson(200, { ok: true, fromPath: fromChecked.relPath, toPath: toChecked.relPath });
  } catch (err) {
    deps.sendJson(500, { error: "file_rename_failed", message: err instanceof Error ? err.message : String(err) });
  }
}

/** `POST /api/workspace/file/duplicate`: `{ path, toPath? }` */
export async function handleIdeFileDuplicate(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req, 64 * 1024);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const workspaceDir = deps.getWorkspaceDir();
  const fromChecked = resolveSafeFileOpPath(workspaceDir, typeof parsed.value.path === "string" ? parsed.value.path : "");
  if (!fromChecked.ok) { deps.sendJson(fromChecked.status, { error: fromChecked.error, message: fromChecked.message }); return; }
  if (!existsSync(fromChecked.absPath)) { deps.sendJson(404, { error: "file_not_found", path: fromChecked.relPath }); return; }
  const st = statSync(fromChecked.absPath);
  if (!st.isFile()) { deps.sendJson(400, { error: "not_a_file", message: "Only files can be duplicated" }); return; }
  if (st.size > MAX_DUPLICATE_BYTES) {
    deps.sendJson(413, { error: "file_too_large", message: "File exceeds 32 MiB duplicate limit" });
    return;
  }
  const explicitTo = typeof parsed.value.toPath === "string" && parsed.value.toPath.trim() ? parsed.value.toPath : undefined;
  const toChecked = resolveSafeFileOpPath(workspaceDir, explicitTo ?? buildAutoCopyRelPath(workspaceDir, fromChecked.relPath));
  if (!toChecked.ok) { deps.sendJson(toChecked.status, { error: toChecked.error, message: toChecked.message }); return; }
  if (existsSync(toChecked.absPath)) { deps.sendJson(409, { error: "target_already_exists", toPath: toChecked.relPath }); return; }
  try {
    writeAtomicBuffer(toChecked.absPath, readFileSync(fromChecked.absPath));
    deps.sendJson(200, { ok: true, fromPath: fromChecked.relPath, toPath: toChecked.relPath, name: basename(toChecked.relPath) });
  } catch (err) {
    deps.sendJson(500, { error: "file_duplicate_failed", message: err instanceof Error ? err.message : String(err) });
  }
}

/** `POST /api/workspace/file/delete`: `{ path }` */
export async function handleIdeFileDelete(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req, 64 * 1024);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const workspaceDir = deps.getWorkspaceDir();
  const checked = resolveSafeFileOpPath(workspaceDir, typeof parsed.value.path === "string" ? parsed.value.path : "");
  if (!checked.ok) { deps.sendJson(checked.status, { error: checked.error, message: checked.message }); return; }
  if (!existsSync(checked.absPath)) { deps.sendJson(404, { error: "file_not_found", path: checked.relPath }); return; }
  try {
    const realRoot = realpathSync(workspaceDir);
    const realTarget = realpathSync(checked.absPath);
    if (realTarget === realRoot) {
      deps.sendJson(403, { error: "forbidden_path", message: "Refused to delete workspace root" });
      return;
    }
    resolveWithin(realRoot, realTarget);
    rmSync(checked.absPath, { recursive: true, force: true });
    deps.sendJson(200, { ok: true, path: checked.relPath });
  } catch (err) {
    deps.sendJson(500, { error: "file_delete_failed", message: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * `POST /api/workspace/file/import-discrete`:
 * 将离散本地文件（`sourcePaths`）或浏览器/知识库上传文件（`files`）平铺导入至工作区目录
 * （默认 `imported/`；知识库导入用 `knowledge-imports/`；提供 `packageName` 时自动封装为独立子文件夹）。
 */
export async function handleIdeFileImportDiscrete(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req, MAX_IMPORT_INLINE_BODY_BYTES);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const workspaceDir = deps.getWorkspaceDir();
  const rawTargetDir = typeof parsed.value.targetDir === "string" && parsed.value.targetDir.trim()
    ? parsed.value.targetDir.trim()
    : "imported";
  const rawPackageName = typeof parsed.value.packageName === "string" ? parsed.value.packageName.trim() : "";
  const overwrite = parsed.value.overwrite === true;

  let finalTargetDir = rawTargetDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (rawPackageName) {
    const segVerdict = validateSingleFolderSegment(rawPackageName);
    if (!segVerdict.ok) {
      deps.sendJson(400, { error: "invalid_package_name", message: segVerdict.message });
      return;
    }
    finalTargetDir = finalTargetDir ? `${finalTargetDir}/${segVerdict.name}` : segVerdict.name;
  }
  const dirCheck = resolveSafeFileOpPath(workspaceDir, finalTargetDir);
  if (!dirCheck.ok) {
    deps.sendJson(dirCheck.status, { error: dirCheck.error, message: dirCheck.message });
    return;
  }

  const sourcePaths = Array.isArray(parsed.value.sourcePaths)
    ? parsed.value.sourcePaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    : [];
  const inlineFiles = Array.isArray(parsed.value.files)
    ? parsed.value.files.filter(
        (item): item is { name: string; contentBase64?: string; contentText?: string } =>
          Boolean(item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string"),
      )
    : [];

  const totalCount = sourcePaths.length + inlineFiles.length;
  if (totalCount === 0) {
    deps.sendJson(400, { error: "empty_import_list", message: "请至少选择一个离散文件" });
    return;
  }
  if (totalCount > MAX_IMPORT_BATCH_FILES) {
    deps.sendJson(400, { error: "too_many_files", message: `单次最多导入 ${MAX_IMPORT_BATCH_FILES} 个离散文件` });
    return;
  }

  const imported: Array<{ sourceName: string; path: string; name: string; sizeBytes: number; renamed: boolean }> = [];
  const skipped: Array<{ source: string; reason: string }> = [];

  try {
    mkdirSync(dirCheck.absPath, { recursive: true });

    for (const rawSrc of sourcePaths) {
      const absSrc = resolve(rawSrc.trim());
      const srcName = basename(absSrc);
      if (isSensitiveImportFileName(srcName) || isProtectedImportSourcePath(absSrc)) {
        skipped.push({ source: rawSrc, reason: "敏感系统凭证文件禁止导入" });
        continue;
      }
      if (!existsSync(absSrc)) {
        skipped.push({ source: rawSrc, reason: "源文件不存在" });
        continue;
      }
      let realSrc = absSrc;
      try {
        realSrc = realpathSync(absSrc);
      } catch {
        skipped.push({ source: rawSrc, reason: "源文件无法解析真实路径" });
        continue;
      }
      const realName = basename(realSrc);
      if (isSensitiveImportFileName(realName) || isProtectedImportSourcePath(realSrc)) {
        skipped.push({ source: rawSrc, reason: "敏感系统凭证文件禁止导入" });
        continue;
      }
      const st = statSync(realSrc);
      if (!st.isFile()) {
        skipped.push({ source: rawSrc, reason: "仅支持离散文件，文件夹请使用挂载目录" });
        continue;
      }
      if (st.size > MAX_IMPORT_LOCAL_FILE_BYTES) {
        skipped.push({ source: rawSrc, reason: "超过 64 MiB 单文件导入上限" });
        continue;
      }
      const alloc = allocateUniqueRelPath(workspaceDir, dirCheck.relPath, srcName, overwrite);
      if (!alloc.ok) {
        skipped.push({ source: rawSrc, reason: alloc.message });
        continue;
      }
      const buf = readFileSync(realSrc);
      writeAtomicBuffer(alloc.absPath, buf);
      imported.push({
        sourceName: srcName,
        path: alloc.relPath,
        name: basename(alloc.relPath),
        sizeBytes: buf.length,
        renamed: alloc.renamed,
      });
    }

    for (const item of inlineFiles) {
      const srcName = sanitizeFlatFileName(item.name);
      if (isSensitiveImportFileName(item.name) || isSensitiveImportFileName(srcName)) {
        skipped.push({ source: item.name, reason: "敏感系统凭证文件禁止导入" });
        continue;
      }
      const buf =
        typeof item.contentBase64 === "string" && item.contentBase64.length > 0
          ? Buffer.from(item.contentBase64, "base64")
          : Buffer.from(typeof item.contentText === "string" ? item.contentText : "", "utf8");
      if (buf.length > MAX_IMPORT_LOCAL_FILE_BYTES) {
        skipped.push({ source: item.name, reason: "超过单文件导入上限" });
        continue;
      }
      const alloc = allocateUniqueRelPath(workspaceDir, dirCheck.relPath, srcName, overwrite);
      if (!alloc.ok) {
        skipped.push({ source: item.name, reason: alloc.message });
        continue;
      }
      writeAtomicBuffer(alloc.absPath, buf);
      imported.push({
        sourceName: srcName,
        path: alloc.relPath,
        name: basename(alloc.relPath),
        sizeBytes: buf.length,
        renamed: alloc.renamed,
      });
    }

    if (imported.length === 0 && skipped.length > 0) {
      deps.sendJson(422, {
        error: "import_all_skipped",
        message: skipped.map((s) => `${basename(s.source)}: ${s.reason}`).join("；"),
        targetDir: dirCheck.relPath,
        imported,
        skipped,
      });
      return;
    }

    deps.sendJson(200, {
      ok: true,
      targetDir: dirCheck.relPath,
      imported,
      skipped,
    });
  } catch (err) {
    deps.sendJson(500, { error: "file_import_failed", message: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * `POST /api/workspace/file/package-folder`:
 * 将选中的离散文件一键整理封包为一个独立子文件夹（支持 `move` 移动收纳或 `copy` 复制封包）。
 */
export async function handleIdeFilePackageFolder(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req, 128 * 1024);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const workspaceDir = deps.getWorkspaceDir();
  const rawPaths = Array.isArray(parsed.value.paths)
    ? parsed.value.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    : [];
  const rawPkgName = typeof parsed.value.packageName === "string" ? parsed.value.packageName : "";
  const rawParentDir = typeof parsed.value.targetParentDir === "string" && parsed.value.targetParentDir.trim()
    ? parsed.value.targetParentDir.trim()
    : "imported";
  const mode: "move" | "copy" = parsed.value.mode === "copy" ? "copy" : "move";

  if (rawPaths.length === 0) {
    deps.sendJson(400, { error: "empty_paths", message: "请至少选择 1 个离散文件进行封包" });
    return;
  }
  const segVerdict = validateSingleFolderSegment(rawPkgName);
  if (!segVerdict.ok) {
    deps.sendJson(400, { error: "invalid_package_name", message: segVerdict.message });
    return;
  }
  const cleanParent = rawParentDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const pkgRel = cleanParent ? `${cleanParent}/${segVerdict.name}` : segVerdict.name;
  const pkgCheck = resolveSafeFileOpPath(workspaceDir, pkgRel);
  if (!pkgCheck.ok) {
    deps.sendJson(pkgCheck.status, { error: pkgCheck.error, message: pkgCheck.message });
    return;
  }

  const packaged: Array<{ fromPath: string; toPath: string; name: string }> = [];
  const skipped: Array<{ path: string; reason: string }> = [];

  try {
    mkdirSync(pkgCheck.absPath, { recursive: true });
    for (const rawPath of rawPaths.slice(0, MAX_IMPORT_BATCH_FILES)) {
      const fromChecked = resolveSafeFileOpPath(workspaceDir, rawPath);
      if (!fromChecked.ok) {
        skipped.push({ path: rawPath, reason: fromChecked.message });
        continue;
      }
      if (!existsSync(fromChecked.absPath)) {
        skipped.push({ path: fromChecked.relPath, reason: "文件不存在" });
        continue;
      }
      const st = statSync(fromChecked.absPath);
      if (!st.isFile()) {
        skipped.push({ path: fromChecked.relPath, reason: "仅支持封包文件条目" });
        continue;
      }
      if (fromChecked.relPath.startsWith(`${pkgCheck.relPath}/`)) {
        skipped.push({ path: fromChecked.relPath, reason: "文件已位于目标封包目录内" });
        continue;
      }
      const alloc = allocateUniqueRelPath(workspaceDir, pkgCheck.relPath, basename(fromChecked.relPath), false);
      if (!alloc.ok) {
        skipped.push({ path: fromChecked.relPath, reason: alloc.message });
        continue;
      }
      if (mode === "copy") {
        writeAtomicBuffer(alloc.absPath, readFileSync(fromChecked.absPath));
      } else {
        mkdirSync(dirname(alloc.absPath), { recursive: true });
        try {
          renameSync(fromChecked.absPath, alloc.absPath);
        } catch (renameErr) {
          console.debug("[ide-file-ops] rename fallback to copy+remove:", renameErr);
          writeAtomicBuffer(alloc.absPath, readFileSync(fromChecked.absPath));
          rmSync(fromChecked.absPath, { force: true });
        }
      }
      packaged.push({ fromPath: fromChecked.relPath, toPath: alloc.relPath, name: basename(alloc.relPath) });
    }

    if (packaged.length === 0) {
      deps.sendJson(422, {
        error: "package_empty",
        message: skipped.map((s) => `${basename(s.path)}: ${s.reason}`).join("；") || "没有可封包的有效文件",
        packageDir: pkgCheck.relPath,
        packaged,
        skipped,
      });
      return;
    }

    deps.sendJson(200, {
      ok: true,
      packageDir: pkgCheck.relPath,
      mode,
      packaged,
      skipped,
    });
  } catch (err) {
    deps.sendJson(500, { error: "file_package_failed", message: err instanceof Error ? err.message : String(err) });
  }
}
