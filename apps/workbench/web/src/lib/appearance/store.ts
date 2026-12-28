/**
 * 外观偏好读写、React Hook、系统明暗监听与风格仓库（保存/应用/重命名/删除/导入导出）。
 */
import { useEffect, useState } from "react";
import { writeDesktopPref } from "../desktop-bridge.ts";
import { applyThemeToDocument } from "./apply-tokens.ts";
import { DEFAULT_THEME_PRESET_ID, DEFAULT_UI_DENSITY, DEFAULT_UI_STYLE } from "./presets.ts";
import { resolveTheme, sanitizeThemePrefs } from "./resolver.ts";
import {
  MAX_SAVED_APPEARANCE_PROFILES,
  type ResolvedTheme,
  type SavedAppearanceProfile,
  type ThemePrefs,
} from "./schema.ts";

export const THEME_STORAGE_KEY = "calcite.themePrefs.v1";
export const CALCITE_THEME_CHANGED_EVENT = "calcite:theme-changed";

function defaultThemePrefs(): ThemePrefs {
  return {
    version: 2,
    presetId: DEFAULT_THEME_PRESET_ID,
    uiStyle: DEFAULT_UI_STYLE,
    density: DEFAULT_UI_DENSITY,
    linkBackdropOnPreset: true,
  };
}

export function readThemePrefs(): ThemePrefs {
  if (typeof window === "undefined") {
    return defaultThemePrefs();
  }
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (!raw) {
      return defaultThemePrefs();
    }
    return sanitizeThemePrefs(JSON.parse(raw));
  } catch (err) {
    void err;
    return defaultThemePrefs();
  }
}

export function writeThemePrefs(next: ThemePrefs): ResolvedTheme {
  // 未显式传入 savedProfiles 时自动保留已有风格仓库槽位，防止旧调用方切换主题误删用户皮肤。
  const existingProfiles = next.savedProfiles === undefined ? readThemePrefs().savedProfiles : undefined;
  const mergedInput: ThemePrefs =
    next.savedProfiles === undefined
      ? { ...next, ...(existingProfiles ? { savedProfiles: existingProfiles } : {}) }
      : next;
  const clean = sanitizeThemePrefs(mergedInput);
  const resolved = resolveTheme(clean);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(clean));
    } catch (err) {
      void err;
    }
    applyThemeToDocument(resolved);
    window.dispatchEvent(new CustomEvent(CALCITE_THEME_CHANGED_EVENT, { detail: resolved }));
  }
  void writeDesktopPref("themePrefs", clean);
  return resolved;
}

/** 局部更新外观偏好（深合并 palette / backdrop / fx，避免误覆盖其它分组）。 */
export function patchThemePrefs(patch: Partial<ThemePrefs>): ResolvedTheme {
  const cur = readThemePrefs();
  const next: ThemePrefs = {
    ...cur,
    ...patch,
    ...(patch.palette !== undefined ? { palette: { ...cur.palette, ...patch.palette } } : {}),
    ...(patch.backdrop !== undefined ? { backdrop: { ...cur.backdrop, ...patch.backdrop } } : {}),
    ...(patch.fx !== undefined ? { fx: { ...cur.fx, ...patch.fx } } : {}),
  };
  return writeThemePrefs(next);
}

/** 将当前外观打包另存为风格仓库槽位（上限 24 个）。 */
export function saveCurrentAppearanceProfile(
  name: string,
): { resolved: ResolvedTheme; profile: SavedAppearanceProfile } {
  const cur = readThemePrefs();
  const { savedProfiles = [], ...snapshot } = cur;
  const profile: SavedAppearanceProfile = {
    id: `skin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: name.trim().slice(0, 32) || "我的自定义皮肤",
    createdAt: Date.now(),
    snapshot,
  };
  const nextProfiles = [profile, ...savedProfiles].slice(0, MAX_SAVED_APPEARANCE_PROFILES);
  const resolved = writeThemePrefs({ ...cur, savedProfiles: nextProfiles });
  return { resolved, profile };
}

/** 应用风格仓库中指定 ID 的方案，同时保留所有已保存方案槽位。 */
export function applyAppearanceProfile(profileId: string): ResolvedTheme {
  const cur = readThemePrefs();
  const target = (cur.savedProfiles ?? []).find((item) => item.id === profileId);
  if (!target) {
    return resolveTheme(cur);
  }
  return writeThemePrefs({
    ...target.snapshot,
    savedProfiles: cur.savedProfiles,
  });
}

/** 重命名风格仓库中指定 ID 的方案。 */
export function renameAppearanceProfile(profileId: string, newName: string): ResolvedTheme {
  const trimmed = newName.trim().slice(0, 32);
  const cur = readThemePrefs();
  if (!trimmed) {
    return resolveTheme(cur);
  }
  const nextProfiles = (cur.savedProfiles ?? []).map((item) =>
    item.id === profileId ? { ...item, name: trimmed } : item,
  );
  return writeThemePrefs({ ...cur, savedProfiles: nextProfiles });
}

export function deleteAppearanceProfile(profileId: string): ResolvedTheme {
  const cur = readThemePrefs();
  const nextProfiles = (cur.savedProfiles ?? []).filter((item) => item.id !== profileId);
  return writeThemePrefs({ ...cur, savedProfiles: nextProfiles });
}

export function exportAppearanceJson(): string {
  const { savedProfiles: _omit, ...snapshot } = readThemePrefs();
  return JSON.stringify({ calciteAppearance: 2, ...snapshot }, null, 2);
}

export function exportAppearanceProfileJson(profileId: string): string | null {
  const cur = readThemePrefs();
  const target = (cur.savedProfiles ?? []).find((item) => item.id === profileId);
  if (!target) return null;
  return JSON.stringify({ calciteAppearance: 2, name: target.name, ...target.snapshot }, null, 2);
}

export function importAppearanceJson(rawJson: string): ResolvedTheme {
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("无效的外观配置 JSON");
  }
  const cur = readThemePrefs();
  const next = sanitizeThemePrefs({
    ...parsed,
    savedProfiles: cur.savedProfiles,
  });
  return writeThemePrefs(next);
}

export function useThemePrefs(): ResolvedTheme {
  const [theme, setTheme] = useState<ResolvedTheme>(() => {
    const resolved = resolveTheme(readThemePrefs());
    applyThemeToDocument(resolved);
    return resolved;
  });

  useEffect(() => {
    const onChange = (event: Event): void => {
      const detail = (event as CustomEvent<ResolvedTheme>).detail;
      setTheme(detail ?? resolveTheme(readThemePrefs()));
    };
    window.addEventListener(CALCITE_THEME_CHANGED_EVENT, onChange);

    // 跟随系统明暗变化自动刷新
    const mq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    const onSystemScheme = (): void => {
      const cur = readThemePrefs();
      if (cur.schemePreference !== "system") return;
      const resolved = resolveTheme(cur);
      applyThemeToDocument(resolved);
      setTheme(resolved);
    };
    mq?.addEventListener?.("change", onSystemScheme);

    return () => {
      window.removeEventListener(CALCITE_THEME_CHANGED_EVENT, onChange);
      mq?.removeEventListener?.("change", onSystemScheme);
    };
  }, []);

  return theme;
}
