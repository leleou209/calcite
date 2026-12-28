/**
 * Spec v2 Theme Pack Hydration, Persistence & Live CSS Token Injection (`contributes.themes`).
 *
 * Bridges self-authored/installed Calcite App Spec v2 `theme-pack` apps discovered via
 * `GET /api/apps` directly into `document.documentElement` CSS custom properties, with:
 * - Strict CSS token name & value sanitization (blocks CSS injection / url() / expressions)
 * - Automatic aliasing from Spec v2 semantic tokens (`--bg`, `--surface`, `--surface-2`,
 *   `--ink`, `--ink-muted`, `--accent`, `--accent-soft`, `--border`, `--canvas-bg`) onto
 *   Calcite's full shell & canvas CSS variables
 * - `localStorage` persistence & boot-time / re-render restore + clean reset back to base theme
 */
import { useEffect, useState } from "react";

export const ACTIVE_THEME_PACK_STORAGE_KEY = "calcite.appearance.activeThemePack.v1";
export const CALCITE_THEME_PACK_CHANGED_EVENT = "calcite:theme-pack-changed";

let baseThemeRestorer: (() => void) | null = null;

/** Registers a callback (wired by `apply-tokens.ts`) that restores the base Calcite theme without circular imports. */
export function registerBaseThemeRestorer(fn: () => void): void {
  baseThemeRestorer = fn;
}

export interface InstalledThemePack {
  /** Card/selection identifier (equals `appId` for single-theme apps, or `${appId}:${themeId}` for multi-theme apps). */
  id: string;
  /** Original theme contribution id from `manifest.contributes.themes[i].id`. */
  themeId: string;
  /** Owning Spec v2 app id from `manifest.id`. */
  appId: string;
  appName: string;
  name: string;
  version: string;
  scheme: "light" | "dark";
  description?: string;
  tokens: Record<string, string>;
}

const SAFE_CSS_VAR_NAME_RE = /^--[a-z][a-z0-9-]{0,63}$/i;
const UNSAFE_CSS_VALUE_RE = /[{};<>\\\r\n]|url\s*\(|expression\s*\(|@import|javascript:/i;

/** Maps Spec v2 Theme Pack semantic tokens onto Calcite shell & canvas CSS custom property aliases. */
const CALCITE_TOKEN_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "--bg": ["--paper", "--shell-bg", "--surface-0"],
  "--canvas-bg": ["--calcite-canvas-bg"],
  "--surface": [
    "--surface-1",
    "--white",
    "--node-bg",
    "--paper-2",
    "--topbar-bg",
    "--calcite-topbar-bg",
    "--drawer-bg",
    "--console-bg",
  ],
  "--surface-2": ["--pill-bg", "--node-chip-bg"],
  "--ink": ["--text-1", "--node-text-1", "--float-fg"],
  "--ink-muted": ["--text-2", "--text-3", "--ink-2", "--ink-3", "--gray-1", "--float-muted"],
  "--accent": ["--theme-accent", "--accent-solid"],
  "--border": ["--line", "--node-border", "--float-border"],
};

const appliedPackVarKeys = new Set<string>();

export function sanitizeThemePackTokens(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!SAFE_CSS_VAR_NAME_RE.test(key)) continue;
    if (typeof v !== "string") continue;
    const val = v.trim();
    if (!val || val.length > 120 || UNSAFE_CSS_VALUE_RE.test(val)) continue;
    clean[key] = val;
  }
  return clean;
}

export function sanitizeInstalledThemePack(raw: unknown): InstalledThemePack | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  const appId = typeof rec.appId === "string" ? rec.appId.trim() : id;
  const themeId = typeof rec.themeId === "string" ? rec.themeId.trim() : id;
  const name = typeof rec.name === "string" ? rec.name.trim() : "";
  const appName = typeof rec.appName === "string" && rec.appName.trim() ? rec.appName.trim() : name;
  const version = typeof rec.version === "string" && rec.version.trim() ? rec.version.trim() : "0.1.0";
  const scheme: "light" | "dark" = rec.scheme === "light" ? "light" : "dark";
  const description = typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
  const tokens = sanitizeThemePackTokens(rec.tokens);
  if (!id || !appId || !name || Object.keys(tokens).length === 0) return null;
  return {
    id,
    themeId: themeId || id,
    appId,
    appName: appName || name,
    name,
    version,
    scheme,
    ...(description ? { description } : {}),
    tokens,
  };
}

/**
 * Extracts all Spec v2 `contributes.themes` theme packs from a `/api/apps` JSON response.
 */
export function extractInstalledThemePacks(payload: unknown): InstalledThemePack[] {
  const rawList = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object"
      ? Array.isArray((payload as { apps?: unknown[] }).apps)
        ? (payload as { apps: unknown[] }).apps
        : Array.isArray((payload as { plugins?: unknown[] }).plugins)
          ? (payload as { plugins: unknown[] }).plugins
          : []
      : [];

  const out: InstalledThemePack[] = [];
  const seen = new Set<string>();

  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const manifest = (rec.manifest && typeof rec.manifest === "object" ? rec.manifest : rec) as Record<string, unknown>;
    const appId = typeof manifest.id === "string" ? manifest.id.trim() : "";
    if (!appId) continue;
    const appName = typeof manifest.name === "string" && manifest.name.trim() ? manifest.name.trim() : appId;
    const version = typeof manifest.version === "string" && manifest.version.trim() ? manifest.version.trim() : "0.1.0";
    const description =
      typeof manifest.descriptionZh === "string" && manifest.descriptionZh.trim()
        ? manifest.descriptionZh.trim()
        : typeof manifest.description === "string" && manifest.description.trim()
          ? manifest.description.trim()
          : undefined;
    const contributes = manifest.contributes as { themes?: unknown[] } | undefined;
    const themes = Array.isArray(contributes?.themes) ? contributes.themes : [];
    if (themes.length === 0) continue;

    for (const rawTheme of themes) {
      if (!rawTheme || typeof rawTheme !== "object" || Array.isArray(rawTheme)) continue;
      const t = rawTheme as Record<string, unknown>;
      const rawThemeId = typeof t.id === "string" && t.id.trim() ? t.id.trim() : `theme:${appId}`;
      const packId = themes.length === 1 ? appId : `${appId}:${rawThemeId}`;
      if (seen.has(packId)) continue;
      const tokens = sanitizeThemePackTokens(t.tokens);
      if (Object.keys(tokens).length === 0) continue;
      seen.add(packId);
      out.push({
        id: packId,
        themeId: rawThemeId,
        appId,
        appName,
        name: typeof t.name === "string" && t.name.trim() ? t.name.trim() : appName,
        version,
        scheme: t.scheme === "light" ? "light" : "dark",
        ...(description ? { description } : {}),
        tokens,
      });
    }
  }
  return out;
}

export function readActiveThemePack(): InstalledThemePack | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(ACTIVE_THEME_PACK_STORAGE_KEY);
    if (!raw) return null;
    return sanitizeInstalledThemePack(JSON.parse(raw));
  } catch (err) {
    console.debug("[appearance-theme] failed to read persisted theme pack:", err);
    return null;
  }
}

function clearTrackedPackPropertiesFromRoot(root: HTMLElement): void {
  for (const key of appliedPackVarKeys) {
    root.style.removeProperty(key);
  }
  appliedPackVarKeys.clear();
  delete root.dataset.themePack;
}

/**
 * Injects a Spec v2 Theme Pack's CSS tokens (and Calcite shell aliases) directly onto `document.documentElement`.
 * Pure DOM side-effect helper (does not mutate `localStorage`).
 */
export function injectThemePackCssVars(pack: InstalledThemePack): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  clearTrackedPackPropertiesFromRoot(root);

  const directEntries = Object.entries(pack.tokens);
  const directKeys = new Set(directEntries.map(([k]) => k));

  for (const [varName, value] of directEntries) {
    root.style.setProperty(varName, value);
    appliedPackVarKeys.add(varName);
    const aliases = CALCITE_TOKEN_ALIASES[varName];
    if (aliases) {
      for (const alias of aliases) {
        if (!directKeys.has(alias)) {
          root.style.setProperty(alias, value);
          appliedPackVarKeys.add(alias);
        }
      }
    }
  }

  // If pack defined `--canvas-bg` without `--bg`, also keep `--surface-0` coherent
  if (pack.tokens["--canvas-bg"] && !directKeys.has("--bg") && !directKeys.has("--surface-0")) {
    root.style.setProperty("--surface-0", pack.tokens["--canvas-bg"]);
    appliedPackVarKeys.add("--surface-0");
  }

  root.dataset.themePack = pack.id;
  root.dataset.colorScheme = pack.scheme;
  root.style.colorScheme = pack.scheme;
}

/**
 * Re-applies the persisted active Spec v2 Theme Pack (if any) onto `document.documentElement`.
 * Safe no-op when no theme pack is active or outside a DOM environment.
 */
export function reapplyActiveThemePackToDocument(): InstalledThemePack | null {
  const active = readActiveThemePack();
  if (!active) return null;
  injectThemePackCssVars(active);
  return active;
}

/**
 * Activates and persists a Spec v2 Theme Pack, applying its tokens onto `document.documentElement`.
 */
export function applyInstalledThemePack(pack: InstalledThemePack): InstalledThemePack | null {
  const clean = sanitizeInstalledThemePack(pack);
  if (!clean) return null;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(ACTIVE_THEME_PACK_STORAGE_KEY, JSON.stringify(clean));
    } catch (err) {
      console.debug("[appearance-theme] failed to persist theme pack:", err);
    }
  }
  injectThemePackCssVars(clean);
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent<InstalledThemePack | null>(CALCITE_THEME_PACK_CHANGED_EVENT, { detail: clean }));
  }
  return clean;
}

/**
 * Clears the active Spec v2 Theme Pack from `localStorage` and `document.documentElement`,
 * restoring the underlying built-in Calcite theme cleanly unless `skipBaseReapply` is set.
 */
export function clearActiveThemePack(opts?: { skipBaseReapply?: boolean; restoreBase?: () => void }): void {
  const prev = readActiveThemePack();
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(ACTIVE_THEME_PACK_STORAGE_KEY);
    } catch (err) {
      console.debug("[appearance-theme] failed to clear persisted theme pack:", err);
    }
  }
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (prev) {
      for (const k of Object.keys(prev.tokens)) {
        root.style.removeProperty(k);
        const aliases = CALCITE_TOKEN_ALIASES[k];
        if (aliases) {
          for (const alias of aliases) root.style.removeProperty(alias);
        }
      }
    }
    clearTrackedPackPropertiesFromRoot(root);
    if (!opts?.skipBaseReapply) {
      if (opts?.restoreBase) opts.restoreBase();
      else baseThemeRestorer?.();
    }
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent<InstalledThemePack | null>(CALCITE_THEME_PACK_CHANGED_EVENT, { detail: null }));
  }
}

export async function fetchInstalledThemePacks(
  baseUrl: string,
  authToken?: string,
  signal?: AbortSignal,
): Promise<InstalledThemePack[]> {
  const cleanBase = (baseUrl || "").trim().replace(/\/+$/, "");
  if (!cleanBase) return [];
  const headers: Record<string, string> = {};
  const cleanTok = (authToken ?? "").trim();
  if (cleanTok) headers.Authorization = `Bearer ${cleanTok}`;
  const res = await fetch(`${cleanBase}/api/apps?probe=0`, {
    method: "GET",
    headers,
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as unknown;
  return extractInstalledThemePacks(data);
}

/** React hook keeping components synced with the active Spec v2 Theme Pack + restoring on mount. */
export function useActiveThemePack(): InstalledThemePack | null {
  const [activePack, setActivePack] = useState<InstalledThemePack | null>(() => reapplyActiveThemePackToDocument());

  useEffect(() => {
    const onChanged = (ev: Event): void => {
      const detail = (ev as CustomEvent<InstalledThemePack | null>).detail;
      setActivePack(detail === undefined ? readActiveThemePack() : detail);
    };
    const onStorage = (ev: StorageEvent): void => {
      if (ev.key === ACTIVE_THEME_PACK_STORAGE_KEY) {
        setActivePack(reapplyActiveThemePackToDocument());
      }
    };
    window.addEventListener(CALCITE_THEME_PACK_CHANGED_EVENT, onChanged);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CALCITE_THEME_PACK_CHANGED_EVENT, onChanged);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return activePack;
}
