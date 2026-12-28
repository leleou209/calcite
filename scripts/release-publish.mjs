#!/usr/bin/env node
/**
 * 方解石（Calcite）安全发版推送脚本（默认 --dry-run，必须显式 --execute 才会打 Tag 并推送 GitHub Release）。
 *
 * 校验项（任一不通过即阻断推送）：
 * 1. `apps/desktop/package.json` 版本号合法；
 * 2. `CHANGELOG.md` 已存在 `## [X.Y.Z]` 正式章节且正文非空；
 * 3. `apps/desktop/release/` 下安装包、便携版、`SHA256SUMS.txt`、`release-verification.json` 齐全，且 SHA-256 与磁盘字节逐一吻合；
 * 4. `--execute` 模式下强制要求 Git 工作区洁净（无未提交改动）且 `vX.Y.Z` tag 尚未冲突。
 *
 * 用法：
 *   node scripts/release-publish.mjs              # 安全预演（dry-run，打印全部检查结果与待发布正文）
 *   node scripts/release-publish.mjs --execute    # 执行 git tag + git push + gh release create
 */
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DESKTOP_PKG_PATH = join(REPO_ROOT, "apps", "desktop", "package.json");
const CHANGELOG_PATH = join(REPO_ROOT, "CHANGELOG.md");
const RELEASE_DIR = join(REPO_ROOT, "apps", "desktop", "release");

const argv = process.argv.slice(2);
const execute = argv.includes("--execute");
const jsonOut = argv.includes("--json");

function sha256File(filePath) {
  const h = createHash("sha256");
  h.update(readFileSync(filePath));
  return h.digest("hex");
}

function extractChangelogSection(changelogText, version) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const startRe = new RegExp(`^## \\[${escaped}\\][^\\r\\n]*$`, "m");
  const match = startRe.exec(changelogText);
  if (!match) return null;
  const afterStart = changelogText.slice(match.index + match[0].length);
  const nextHeading = /\r?\n## \[/.exec(afterStart);
  const body = (nextHeading ? afterStart.slice(0, nextHeading.index) : afterStart).trim();
  return body.length > 0 ? body : null;
}

function checkGitState(tagName) {
  const status = execFileSync("git", ["status", "--porcelain"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
  const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
  const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
  const localTags = execFileSync("git", ["tag", "-l", tagName], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
  return {
    branch,
    head,
    clean: status.length === 0,
    dirtyCount: status ? status.split(/\r?\n/).length : 0,
    tagExistsLocally: localTags === tagName,
  };
}

function main() {
  const pkg = JSON.parse(readFileSync(DESKTOP_PKG_PATH, "utf8"));
  const version = String(pkg.version ?? "").trim();
  const tagName = `v${version}`;
  const checks = [];
  const errors = [];

  const versionOk = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version);
  checks.push({ id: "version", ok: versionOk, detail: version });
  if (!versionOk) errors.push(`无效版本号：${version}`);

  const changelogText = existsSync(CHANGELOG_PATH) ? readFileSync(CHANGELOG_PATH, "utf8") : "";
  const releaseNotes = extractChangelogSection(changelogText, version);
  checks.push({ id: "changelog", ok: Boolean(releaseNotes), detail: releaseNotes ? `${releaseNotes.length} chars` : `缺少 ## [${version}] 章节` });
  if (!releaseNotes) errors.push(`CHANGELOG.md 缺少 ## [${version}] 章节`);

  const installerPath = join(RELEASE_DIR, `calcite-desktop-${version}-x64.exe`);
  const portablePath = join(RELEASE_DIR, `calcite-desktop-${version}-portable.exe`);
  const sumsPath = join(RELEASE_DIR, "SHA256SUMS.txt");
  const verifyPath = join(RELEASE_DIR, "release-verification.json");
  const latestYmlPath = join(RELEASE_DIR, "latest.yml");

  const filesPresent = existsSync(installerPath) && existsSync(portablePath) && existsSync(sumsPath);
  checks.push({
    id: "artifacts",
    ok: filesPresent,
    detail: filesPresent ? "installer + portable + SHA256SUMS.txt 齐全" : "缺少安装包/便携版/SHA256SUMS.txt（请先运行 pnpm release:pack）",
  });
  if (!filesPresent) errors.push("缺少发布产物，请先运行 pnpm release:pack");

  let hashesMatch = false;
  if (filesPresent) {
    const sumsText = readFileSync(sumsPath, "utf8");
    const expected = new Map();
    for (const line of sumsText.split(/\r?\n/)) {
      const m = /^([0-9a-f]{64})\s+(.+)$/i.exec(line.trim());
      if (m) expected.set(m[2].trim(), m[1].toLowerCase());
    }
    const instActual = sha256File(installerPath);
    const portActual = sha256File(portablePath);
    hashesMatch =
      expected.get(`calcite-desktop-${version}-x64.exe`) === instActual &&
      expected.get(`calcite-desktop-${version}-portable.exe`) === portActual;
    checks.push({ id: "sha256", ok: hashesMatch, detail: hashesMatch ? "SHA256SUMS.txt 校验一致" : "SHA256 与磁盘产物不匹配" });
    if (!hashesMatch) errors.push("SHA256SUMS.txt 与磁盘文件不匹配，请重新运行 pnpm release:pack");
  } else {
    checks.push({ id: "sha256", ok: false, detail: "待打包产物生成后校验 SHA256" });
  }

  let verifyStampOk = false;
  if (existsSync(verifyPath)) {
    try {
      const stamp = JSON.parse(readFileSync(verifyPath, "utf8"));
      verifyStampOk = stamp.version === version && stamp.integrityVerified === true;
    } catch {
      verifyStampOk = false;
    }
  }
  checks.push({
    id: "verification-stamp",
    ok: verifyStampOk,
    detail: verifyStampOk ? "release-verification.json 有效" : "缺少或未匹配 release-verification.json（运行 pnpm release:pack 自动生成）",
  });
  if (!verifyStampOk) errors.push("缺少匹配版本的 release-verification.json（请运行 pnpm release:pack）");

  const git = checkGitState(tagName);
  checks.push({
    id: "git-clean",
    ok: git.clean,
    detail: git.clean ? `branch=${git.branch} head=${git.head} clean` : `工作区存在 ${git.dirtyCount} 项未提交改动`,
  });
  checks.push({
    id: "git-tag-free",
    ok: !git.tagExistsLocally,
    detail: git.tagExistsLocally ? `本地已存在标签 ${tagName}` : `标签 ${tagName} 可用`,
  });
  if (!git.clean) errors.push(`Git 工作区不洁净（${git.dirtyCount} 项未提交改动）`);
  if (git.tagExistsLocally) errors.push(`本地已存在标签 ${tagName}`);

  const summary = {
    mode: execute ? "execute" : "dry-run",
    version,
    tagName,
    branch: git.branch,
    head: git.head,
    readyToPublish: errors.length === 0,
    checks,
    errors,
  };

  if (!execute) {
    if (jsonOut) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`=== Calcite 发布预演 (--dry-run) · ${tagName} ===`);
      for (const c of checks) {
        console.log(`  ${c.ok ? "✓" : "✗"} ${c.id.padEnd(20)} ${c.detail}`);
      }
      if (errors.length === 0) {
        console.log(`\n✓ 全部发版前检查通过！执行以下命令即可正式打标并推送 GitHub Release：\n  node scripts/release-publish.mjs --execute`);
      } else {
        console.log(`\n[BLOCKED] 仍有 ${errors.length} 项未满足（预演模式返回码 0，--execute 将拒绝推送）：`);
        for (const e of errors) console.log(`  - ${e}`);
      }
    }
    return;
  }

  if (errors.length > 0) {
    console.error(`[release:publish] 拒绝推送，存在未通过项：\n${errors.map((e) => `  - ${e}`).join("\n")}`);
    process.exitCode = 1;
    return;
  }

  const runStrict = (cmd, args) => {
    const res = spawnSync(cmd, args, { cwd: REPO_ROOT, stdio: "inherit", windowsHide: true });
    if (res.error) throw res.error;
    if (res.status !== 0) throw new Error(`命令失败 (exit=${res.status}): ${cmd} ${args.join(" ")}`);
  };

  runStrict("git", ["tag", "-a", tagName, "-m", `chore(release): ${tagName}`]);
  runStrict("git", ["push", "origin", git.branch]);
  runStrict("git", ["push", "origin", tagName]);

  const notesDir = mkdtempSync(join(tmpdir(), "calcite-rel-notes-"));
  try {
    const notesFile = join(notesDir, "notes.md");
    writeFileSync(notesFile, `${releaseNotes}\n`, "utf8");
    const uploadFiles = [installerPath, portablePath, sumsPath, ...(existsSync(latestYmlPath) ? [latestYmlPath] : [])];
    runStrict("gh", ["release", "create", tagName, "--title", `方解石 ${tagName}`, "--notes-file", notesFile, ...uploadFiles]);
  } finally {
    rmSync(notesDir, { recursive: true, force: true });
  }
  console.log(`[release:publish] ✓ 已成功发布 ${tagName}！`);
}

main();
