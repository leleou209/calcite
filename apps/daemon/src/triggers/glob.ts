/**
 * 零依赖安全 Glob 路径匹配器（用于文件监听触发器过滤与自触发防环硬排除）。
 */

/** 内核强制硬排除清单：无论用户如何配置 includeGlobs，以下路径永不触发文件监听。 */
export const HARD_EXCLUDED_GLOBS: readonly string[] = Object.freeze([
  ".calcite",
  ".calcite/**",
  "**/.calcite/**",
  ".git",
  ".git/**",
  "**/.git/**",
  "node_modules",
  "node_modules/**",
  "**/node_modules/**",
  "dist/**",
  "**/dist/**",
  "**/*.tmp",
  "**/*.swp",
  "**/*.swo",
  "**/~$*",
  "**/.DS_Store",
  "**/Thumbs.db",
]);

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
}

function globToRegExp(pattern: string): RegExp {
  const norm = normalizeRelPath(pattern.trim());
  let out = "^";
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i]!;
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        // `**/` 匹配零或多级目录；尾部 `**` 匹配任意剩余字符。
        if (norm[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      out += "[^/]";
      i += 1;
    } else if ("\\^$+?.()|[]{}".includes(ch)) {
      out += `\\${ch}`;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  out += "$";
  return new RegExp(out, "i");
}

const regexCache = new Map<string, RegExp>();

function compiledGlob(pattern: string): RegExp {
  let re = regexCache.get(pattern);
  if (!re) {
    re = globToRegExp(pattern);
    if (regexCache.size > 512) regexCache.clear();
    regexCache.set(pattern, re);
  }
  return re;
}

export function matchGlob(pattern: string, relativePath: string): boolean {
  const normPath = normalizeRelPath(relativePath);
  if (!normPath) return false;
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  return compiledGlob(trimmed).test(normPath);
}

export function isHardExcludedPath(relativePath: string): boolean {
  const norm = normalizeRelPath(relativePath);
  if (!norm) return true;
  return HARD_EXCLUDED_GLOBS.some((g) => matchGlob(g, norm));
}

export function matchesWatchFilter(
  relativePath: string,
  includeGlobs?: readonly string[],
  excludeGlobs?: readonly string[],
): boolean {
  const norm = normalizeRelPath(relativePath);
  if (!norm || isHardExcludedPath(norm)) return false;
  if (excludeGlobs && excludeGlobs.some((g) => g.trim() && matchGlob(g, norm))) {
    return false;
  }
  const includes = (includeGlobs ?? []).map((g) => g.trim()).filter(Boolean);
  if (includes.length === 0) return true;
  return includes.some((g) => matchGlob(g, norm));
}
