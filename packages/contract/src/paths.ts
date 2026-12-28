/**
 * 路径安全：阻止目录穿越。
 * 用「归一后不得出现逃逸的 .. 段」而非 startsWith 前缀比较（后者会被 /tmp/a_evil 绕开）。
 */
import { isAbsolute, relative, resolve, sep } from "node:path";

/** 是否为安全的相对路径（非绝对、无逃逸、无空段之外的控制字符）。 */
export function isSafeRelativePath(p: string): boolean {
  if (typeof p !== "string" || p.length === 0) return false;
  if (p.includes("\0")) return false;
  if (/^[\\/]/.test(p)) return false;          //  POSIX/Windows 绝对路径
  if (/^[A-Za-z]:/.test(p)) return false;      //  Windows 盘符
  let depth = 0;
  for (const part of p.split(/[\\/]+/)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      depth -= 1;
      if (depth < 0) return false;
    } else {
      depth += 1;
    }
  }
  return true;
}

/** 单段标识（graphId / runId / nodeId）：不含分隔符、控制字符与 .. 。 */
export function isSafeId(id: string): boolean {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    !/[\\/]/.test(id) &&
    !/[\u0000-\u001f\u007f]/.test(id) &&
    id !== "." &&
    id !== ".."
  );
}

/** Windows 保留设备名（大小写不敏感；带扩展名同样命中）。 */
const WINDOWS_RESERVED_DEVICE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/**
 * 校验「将直接作为单段文件名/目录名」的值（P0-03 Windows ADS 防线）：
 * - 拒绝 `<>:"|?*\/`（Windows 非法字符与路径分隔符）；
 * - 拒绝 ASCII 控制字符（0x00–0x1F、0x7F）；
 * - 拒绝尾随 `.` 或空格（Windows 会静默去掉，导致读写不一致）；
 * - 拒绝 Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9，含带扩展名形式）。
 *
 * 非法一律 fail-loud，绝不让 NTFS 把 `ws:eng.prefab.json` 解释成 ADS。
 */
export function assertSafeFileComponent(value: string, label: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`不安全的${label}（必须是非空字符串）：${JSON.stringify(value)}`);
  }
  if (/[<>:"|?*\\/]/.test(value)) {
    throw new Error(`不安全的${label}（禁止 Windows 非法字符 <>:"|?*\\/）：${JSON.stringify(value)}`);
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`不安全的${label}（禁止 ASCII 控制字符）：${JSON.stringify(value)}`);
  }
  if (/[. ]$/.test(value)) {
    throw new Error(`不安全的${label}（禁止尾随点或空格）：${JSON.stringify(value)}`);
  }
  const base = value.split(".")[0] ?? "";
  if (WINDOWS_RESERVED_DEVICE.test(base)) {
    throw new Error(`不安全的${label}（Windows 保留设备名）：${JSON.stringify(value)}`);
  }
}

export function assertSafeId(id: string, what: string): void {
  if (!isSafeId(id)) throw new Error(`不安全的${what}（禁止路径分隔符/穿越）：${JSON.stringify(id)}`);
}

export function assertSafeRelativePath(p: string, what: string): void {
  if (!isSafeRelativePath(p)) throw new Error(`不安全的${what}（禁止绝对路径/穿越）：${JSON.stringify(p)}`);
}

/** 把 p 解析到 root 内；逃出 root 即抛错。 */
export function resolveWithin(root: string, p: string): string {
  const abs = isAbsolute(p) ? p : resolve(root, p);
  const rel = relative(root, abs);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`路径逃出根目录：${JSON.stringify(p)}`);
  }
  return abs;
}
