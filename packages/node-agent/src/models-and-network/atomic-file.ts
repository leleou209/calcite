/**
 * D-17 · U07 统一原子文件写入工具（Windows EBUSY/EPERM/EACCES 重试 + 0600 权限收敛）。
 *
 * 替代此前散落在 model-service.ts / network-proxy.ts / subscription-tunnel.ts
 * 的 3 份重复 atomicWriteFile 定义。
 */
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const RETRYABLE_RENAME_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const MAX_RENAME_ATTEMPTS = 5;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function tryChmod(file: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(file, mode);
  } catch {
    /* 部分文件系统不支持 chmod，忽略 */
  }
}

/**
 * 原子写文件：先以目标权限写入同目录临时文件，再 rename 替换。
 * Windows 上遇 EBUSY / EPERM / EACCES 自动退避重试，最终兜底先删目标再 rename。
 */
export function atomicWriteFile(file: string, data: string | Buffer, mode?: number): void {
  mkdirSync(resolve(file, ".."), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  if (typeof data === "string") {
    writeFileSync(tmp, data, mode !== undefined ? { encoding: "utf8", mode } : "utf8");
  } else {
    writeFileSync(tmp, data, mode !== undefined ? { mode } : undefined);
  }
  for (let attempt = 0; attempt < MAX_RENAME_ATTEMPTS; attempt++) {
    try {
      renameSync(tmp, file);
      if (mode !== undefined) tryChmod(file, mode);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE_RENAME_CODES.has(code)) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          /* ignore */
        }
        throw err;
      }
      sleepSync(20 * (attempt + 1));
    }
  }
  try {
    rmSync(file, { force: true });
  } catch {
    /* ignore */
  }
  renameSync(tmp, file);
  if (mode !== undefined) tryChmod(file, mode);
}

/** 原子写 JSON 文件，默认严格 0600 权限。 */
export function atomicWriteJson(file: string, value: unknown, mode = 0o600): void {
  atomicWriteFile(file, JSON.stringify(value, null, 2), mode);
}
