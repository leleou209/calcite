/**
 * Wave B (UX-4) · Lightweight runtime prefab metadata helpers.
 *
 * Extracted from the 3,000+ line `prefab-factory-logic.ts` so canvas & runtime
 * bridges do not pull the full Prefab Factory authoring engine into the main boot chunk.
 */
import type { ExposedControlDef, Prefab } from "../types.ts";

/** Fast deterministic FNV-1a base36 short hash for NTFS-safe workspace prefab IDs. */
export function shortDeterministicHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36).slice(0, 6) || "000001";
}

/**
 * 将任意名称或草稿 ID 规范化为后端可安全落盘（Windows NTFS 安全）的 `ws:<slug>`。
 */
export function sanitizeWorkspacePrefabId(raw: string, prefix = "prefab"): string {
  const stripped = raw.trim().replace(/^ws:/i, "");
  const asciiSlug = stripped
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 48);

  const safePrefix =
    prefix
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^[-_]+|[-_]+$/g, "") || "prefab";

  if (asciiSlug.length > 0 && /^[a-z0-9][a-z0-9_-]*$/.test(asciiSlug)) {
    return `ws:${asciiSlug}`;
  }
  const suffix = stripped.length > 0 ? shortDeterministicHash(stripped) : Date.now().toString(36).slice(-5);
  return `ws:${safePrefix}-${suffix}`;
}

/** 生成与已有预制件 ID 不冲突的 `ws:<slug>`。 */
export function makeUniqueWorkspacePrefabId(
  raw: string,
  existingIds: Iterable<string> = [],
  prefix = "prefab",
): string {
  const taken = new Set<string>(existingIds);
  const base = sanitizeWorkspacePrefabId(raw, prefix);
  if (!taken.has(base)) return base;
  for (let i = 2; i < 10_000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/** 读取预制件已配置的调值菜单控件列表（来自 defaults.exposedControls，完整兼容变体继承与落盘）。 */
export function getPrefabExposedControls(prefab: Prefab): ExposedControlDef[] {
  const raw = prefab.defaults?.exposedControls;
  return Array.isArray(raw) ? structuredClone(raw) : [];
}
