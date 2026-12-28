#!/usr/bin/env node
/**
 * 方解石（Calcite）安全打包与成品冒烟脚本（不绑定特定 Agent，Windows/CI 通用）。
 *
 * 固化以下硬性防回归措施：
 * 1. 构建 `@calcite/workbench` 与 `apps/desktop`（`main.mjs` / `preload.cjs` / `daemon-bundle.mjs` / WASM / PTY / ffmpeg）；
 * 2. 将 `electron-builder` 输出先中转到系统 `%TEMP%`（Medium 完整性目录），彻底规避仓库 `release/` 目录继承
 *    Windows `Low Mandatory Level` 导致 NSIS 安装包报 `Error writing temporary file`；
 * 3. 离线复用本地 `apps/desktop/node_modules/electron/dist`，防止 GitHub 网络超时；
 * 4. 复制回 `apps/desktop/release/` 后强制施加 `icacls ... /setintegritylevel Medium` 并校验无 `Low Mandatory Level`；
 * 5. 自动生成 `SHA256SUMS.txt`、启动 NSIS 安装向导校验弹出 `方解石 安装` 窗口并清理进程，最后落盘 `release-verification.json`。
 *
 * 用法：
 *   node scripts/release-pack.mjs                 # 完整构建 + 安全打包 + 完整性校验 + NSIS 向导冒烟
 *   node scripts/release-pack.mjs --dry-run       # 仅校验版本/依赖/环境，不执行构建与打包
 *   node scripts/release-pack.mjs --skip-build    # 复用当前 dist，仅重跑打包与冒烟
 *   node scripts/release-pack.mjs --skip-smoke    # 跳过 GUI 向导启动冒烟（无桌面会话 CI 可用）
 */
import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DESKTOP_DIR = join(REPO_ROOT, "apps", "desktop");
const RELEASE_DIR = join(DESKTOP_DIR, "release");

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const skipBuild = argv.includes("--skip-build");
const skipSmoke = argv.includes("--skip-smoke");

function runTool(cmd, args, cwd) {
  const isWin = process.platform === "win32";
  const res =
    isWin && (cmd === "pnpm" || cmd === "npx")
      ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmd, ...args], {
          cwd,
          stdio: "inherit",
          windowsHide: true,
        })
      : spawnSync(cmd, args, { cwd, stdio: "inherit", windowsHide: true });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (exit=${res.status}): ${cmd} ${args.join(" ")}`);
  }
}

function sha256File(filePath) {
  const h = createHash("sha256");
  h.update(readFileSync(filePath));
  return h.digest("hex");
}

function gitInfo() {
  try {
    const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    const dirty =
      execFileSync("git", ["status", "--porcelain"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        windowsHide: true,
      }).trim().length > 0;
    return { head, dirty };
  } catch {
    return { head: "unknown", dirty: true };
  }
}

function setAndVerifyMediumIntegrity(files) {
  if (process.platform !== "win32") return true;
  for (const file of files) {
    if (!existsSync(file)) throw new Error(`待校验产物不存在：${file}`);
    execFileSync("icacls", [file, "/setintegritylevel", "Medium"], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const acl = execFileSync("icacls", [file], { encoding: "utf8", windowsHide: true });
    const hasMedium = acl.includes("Medium Mandatory Level");
    const hasLow = acl.includes("Low Mandatory Level");
    if (!hasMedium || hasLow) {
      throw new Error(`完整性标签校验失败 (${file})：medium=${hasMedium}, low=${hasLow}`);
    }
  }
  return true;
}

async function smokeVerifyNsisWizard(installerPath) {
  if (process.platform !== "win32") return { skipped: true, reason: "non-win32" };
  const child = spawn(installerPath, [], { detached: false, stdio: "ignore" });
  try {
    await new Promise((r) => setTimeout(r, 2600));
    let title = "";
    try {
      title = execFileSync(
        "powershell",
        ["-NoProfile", "-Command", `(Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue).MainWindowTitle`],
        { encoding: "utf8", windowsHide: true, timeout: 5000 },
      ).trim();
    } catch {
      title = "";
    }
    if (child.exitCode !== null && child.exitCode !== 0) {
      throw new Error(`NSIS 安装包异常退出：exitCode=${child.exitCode}`);
    }
    if (!title.includes("方解石")) {
      throw new Error(`未检测到预期的 NSIS 安装向导标题（包含"方解石"），实际标题：${JSON.stringify(title)}`);
    }
    return { ok: true, windowTitle: title };
  } finally {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      /* process already exited */
    }
    await new Promise((r) => setTimeout(r, 350));
  }
}

async function main() {
  const pkg = JSON.parse(readFileSync(join(DESKTOP_DIR, "package.json"), "utf8"));
  const version = String(pkg.version ?? "").trim();
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) {
    throw new Error(`apps/desktop/package.json 版本号非法：${JSON.stringify(version)}`);
  }

  const electronDistDir = join(DESKTOP_DIR, "node_modules", "electron", "dist");
  const hasLocalElectronDist = existsSync(electronDistDir);
  const installerName = `calcite-desktop-${version}-x64.exe`;
  const portableName = `calcite-desktop-${version}-portable.exe`;

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          version,
          platform: process.platform,
          hasLocalElectronDist,
          plannedArtifacts: [installerName, portableName, "SHA256SUMS.txt", "release-verification.json"],
          skipBuild,
          skipSmoke,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (!skipBuild) {
    console.log(`[release:pack] 1/4 构建工作台与桌面壳 (v${version})...`);
    runTool("pnpm", ["--filter", "@calcite/workbench", "build"], REPO_ROOT);
    runTool(process.execPath, ["scripts/build.mjs"], DESKTOP_DIR);
  }

  const stageDir = join(tmpdir(), `calcite-release-${version}-${Date.now()}`);
  mkdirSync(stageDir, { recursive: true });
  try {
    console.log(`[release:pack] 2/4 使用中转目录打包 (${stageDir})...`);
    const ebArgs = [
      "exec",
      "electron-builder",
      "--win",
      "--config",
      "electron-builder.yml",
      `--config.directories.output=${stageDir}`,
    ];
    if (hasLocalElectronDist) {
      ebArgs.push("--config.electronDist=node_modules/electron/dist");
    }
    runTool("pnpm", ebArgs, DESKTOP_DIR);

    console.log(`[release:pack] 3/4 回写产物到 apps/desktop/release 并校验 Medium 完整性标签...`);
    mkdirSync(RELEASE_DIR, { recursive: true });
    for (const fileName of [installerName, portableName, `${installerName}.blockmap`, "latest.yml"]) {
      const src = join(stageDir, fileName);
      if (existsSync(src)) copyFileSync(src, join(RELEASE_DIR, fileName));
    }
    const stageUnpacked = join(stageDir, "win-unpacked");
    const destUnpacked = join(RELEASE_DIR, "win-unpacked");
    if (existsSync(stageUnpacked)) {
      rmSync(destUnpacked, { recursive: true, force: true });
      cpSync(stageUnpacked, destUnpacked, { recursive: true });
    }

    const installerDest = join(RELEASE_DIR, installerName);
    const portableDest = join(RELEASE_DIR, portableName);
    const unpackedExe = join(destUnpacked, "方解石.exe");
    const integrityFiles = [installerDest, portableDest, ...(existsSync(unpackedExe) ? [unpackedExe] : [])];
    const integrityVerified = setAndVerifyMediumIntegrity(integrityFiles);

    const hashes = {
      [installerName]: sha256File(installerDest),
      [portableName]: sha256File(portableDest),
    };
    const checksumLines = Object.entries(hashes).map(([name, hex]) => `${hex}  ${name}`);
    writeFileSync(join(RELEASE_DIR, "SHA256SUMS.txt"), `${checksumLines.join("\n")}\n`, "utf8");

    let wizardSmoke = { skipped: true };
    if (!skipSmoke) {
      console.log(`[release:pack] 4/4 执行 NSIS 安装向导实机冒烟校验...`);
      wizardSmoke = await smokeVerifyNsisWizard(installerDest);
    }

    const git = gitInfo();
    const verification = {
      schemaVersion: 1,
      version,
      gitHead: git.head,
      gitDirty: git.dirty,
      builtAt: new Date().toISOString(),
      integrityVerified,
      wizardSmoke,
      artifacts: {
        [installerName]: { sizeBytes: statSync(installerDest).size, sha256: hashes[installerName] },
        [portableName]: { sizeBytes: statSync(portableDest).size, sha256: hashes[portableName] },
      },
    };
    writeFileSync(join(RELEASE_DIR, "release-verification.json"), `${JSON.stringify(verification, null, 2)}\n`, "utf8");

    console.log(`[release:pack] ✓ v${version} 打包与校验全部通过！`);
    for (const line of checksumLines) console.log(`  ${line}`);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[release:pack] FAIL:", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
