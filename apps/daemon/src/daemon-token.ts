/**
 * 持久化本机 Daemon Token（0600 原子写入 `<agentDir>/daemon.token`）。
 *
 * 抽成独立模块，供两个宿主共享：
 * - `apps/daemon/src/cli.ts`：Web / 独立 Daemon 的 `calcite up`；
 * - `apps/desktop/src/main.ts`：Electron 进程内托管（去 daemon 化后不再走子进程）。
 *
 * 重启后复用同一个 token，浏览器/桌面 localStorage 与媒体 URL 无需反复重连。
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function loadOrCreatePersistentToken(agentDir: string, rotate: boolean): string {
  const tokenFile = join(agentDir, "daemon.token");
  if (!rotate && existsSync(tokenFile)) {
    try {
      const existing = readFileSync(tokenFile, "utf8").trim();
      if (/^[a-f0-9]{32,}$/i.test(existing)) return existing;
    } catch {
      /* 读取失败则重新生成 */
    }
  }
  const token = randomBytes(32).toString("hex");
  mkdirSync(dirname(tokenFile), { recursive: true });
  const tmp = `${tokenFile}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* Windows ACL */
  }
  renameSync(tmp, tokenFile);
  return token;
}
