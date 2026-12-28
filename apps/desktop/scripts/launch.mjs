/**
 * 桌面端安全启动器：清除宿主编辑器（如 VS Code / Antigravity）可能注入的
 * `ELECTRON_RUN_AS_NODE` 环境变量，确保 Electron 始终以完整 GUI 桌面模式启动。
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const electronBin = require("electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
if (!env.ELECTRON_ENABLE_LOGGING) env.ELECTRON_ENABLE_LOGGING = "1";

const startedAt = Date.now();
const extraArgs = process.argv.slice(2);
const child = spawn(electronBin, [appRoot, ...extraArgs], {
  cwd: appRoot,
  env,
  stdio: ["inherit", "pipe", "pipe"],
});

child.stdout?.on("data", (chunk) => process.stdout.write(chunk));
child.stderr?.on("data", (chunk) => process.stderr.write(chunk));
child.on("error", (err) => {
  console.error("[calcite-desktop] 启动 Electron 失败：", err);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  const elapsedMs = Date.now() - startedAt;
  if (code !== 0 || signal || elapsedMs < 2000) {
    console.error(
      `[calcite-desktop] Electron 已退出：code=${code ?? "null"} signal=${signal ?? "none"} elapsed=${elapsedMs}ms bin=${electronBin}`,
    );
  }
  process.exit(code ?? 0);
});
