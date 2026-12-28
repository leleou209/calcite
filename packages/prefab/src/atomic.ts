/**
 * 原子写：唯一临时名 + rename。
 * 临时名带 pid 与递增计数，避免并发写互踩；Windows rename 遇到占用时小步重试。
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

let counter = 0;

export function writeFileAtomic(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${counter++}.tmp`);
  writeFileSync(tmp, data, "utf8");
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") {
        try {
          rmSync(tmp, { force: true });
        } catch {
          /* 清理失败不掩盖原始错误 */
        }
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
  try {
    rmSync(tmp, { force: true });
  } catch {
    /* 清理失败不掩盖原始错误 */
  }
  throw new Error(`原子写失败：${path}`);
}
