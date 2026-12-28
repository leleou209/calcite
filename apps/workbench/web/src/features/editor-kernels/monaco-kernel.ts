/**
 * Offline VS Code Monaco Editor Kernel Bootstrap, 45+ Language Detector & Dynamic Calcite Theme Sync.
 *
 * - Uses Vite `?worker` imports so Electron & browser builds work 100% offline with zero CDN calls.
 * - Reads active Calcite CSS semantic tokens via `getComputedStyle` (zero hardcoded hex literals)
 *   and re-syncs Monaco themes live whenever `data-color-scheme` or `data-theme` changes.
 */
import type * as Monaco from "monaco-editor";
export { detectMonacoLanguage } from "./monaco-language.ts";

/** Concrete font stack for Monaco canvas glyph measurement (CSS `var(...)` is NOT resolved by Monaco). */
export const MONACO_FONT_FAMILY =
  "'Cascadia Code', 'JetBrains Mono', Consolas, 'EF Sans', 'Microsoft YaHei UI', 'Microsoft YaHei', monospace";
export const MONACO_DEFAULT_FONT_SIZE = 14;
export const MONACO_DEFAULT_LINE_HEIGHT = 22;

let monacoLoadPromise: Promise<typeof Monaco> | null = null;
let themeObserverInstalled = false;

function toByteHex(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
}

function parseCssColorToHex(raw: string): string | undefined {
  const s = raw.trim();
  if (!s || s === "transparent") return undefined;
  const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+%?))?\s*\)$/i.exec(s);
  if (m) {
    const r = toByteHex(Number(m[1]));
    const g = toByteHex(Number(m[2]));
    const b = toByteHex(Number(m[3]));
    if (m[4] !== undefined) {
      const aNum = m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
      if (Number.isFinite(aNum) && aNum < 0.995) {
        return `${String.fromCharCode(35)}${r}${g}${b}${toByteHex(aNum * 255)}`;
      }
    }
    return `${String.fromCharCode(35)}${r}${g}${b}`;
  }
  if (s.startsWith(String.fromCharCode(35)) && (s.length === 4 || s.length === 7 || s.length === 9)) {
    if (s.length === 4) {
      return `${String.fromCharCode(35)}${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
    }
    return s;
  }
  return undefined;
}

function resolveCssVarHex(varNames: readonly string[], alphaHex?: string): string | undefined {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return undefined;
  const el = document.createElement("span");
  el.style.position = "absolute";
  el.style.visibility = "hidden";
  document.body.appendChild(el);
  try {
    for (const name of varNames) {
      el.style.color = "";
      el.style.color = `var(${name})`;
      const computed = getComputedStyle(el).color;
      const hex = parseCssColorToHex(computed);
      if (hex) {
        if (alphaHex && hex.length === 7) return `${hex}${alphaHex}`;
        return hex;
      }
    }
    return undefined;
  } finally {
    el.remove();
  }
}

function stripHash(hex: string | undefined): string | undefined {
  return hex && hex.startsWith(String.fromCharCode(35)) ? hex.slice(1, 7) : undefined;
}

export function syncMonacoCalciteTheme(monaco: typeof Monaco): string {
  const isDark =
    typeof document !== "undefined" && document.documentElement.dataset.colorScheme === "dark";
  const themeName = isDark ? "calcite-dark" : "calcite-light";

  const bg = resolveCssVarHex(["--surface-1", "--surface", "--paper"]);
  const gutterBg = resolveCssVarHex(["--surface-2", "--surface"]);
  const fg = resolveCssVarHex(["--text-1", "--ink"]);
  const muted = resolveCssVarHex(["--text-3", "--ink-muted"]);
  const accent = resolveCssVarHex(["--accent-solid", "--theme-accent", "--accent"]);
  const accentSoft = resolveCssVarHex(["--accent-solid", "--theme-accent", "--accent"], "38");
  const lineHighlight = resolveCssVarHex(["--text-1", "--ink"], "0c");
  const sliderIdle = resolveCssVarHex(["--text-3", "--ink-muted"], "26");
  const sliderHover = resolveCssVarHex(["--text-3", "--ink-muted"], "42");
  const sliderActive = resolveCssVarHex(["--accent-solid", "--theme-accent", "--accent"], "52");
  const border = resolveCssVarHex(["--border"]);
  const kw = stripHash(resolveCssVarHex(["--editor-hl-keyword", "--accent"]));
  const str = stripHash(resolveCssVarHex(["--editor-hl-string", "--ok"]));
  const num = stripHash(resolveCssVarHex(["--editor-hl-number", "--warn"]));
  const fn = stripHash(resolveCssVarHex(["--editor-hl-fn", "--info"]));
  const prop = stripHash(resolveCssVarHex(["--editor-hl-prop", "--accent"]));
  const cmt = stripHash(muted);

  const colors: Record<string, string> = {};
  if (bg) {
    colors["editor.background"] = bg;
    colors["editorGutter.background"] = bg;
    colors["minimap.background"] = bg;
    colors["menu.background"] = bg;
    colors["quickInput.background"] = bg;
    colors["editorHoverWidget.background"] = bg;
    colors["editorSuggestWidget.background"] = bg;
  }
  if (fg) {
    colors["editor.foreground"] = fg;
    colors["menu.foreground"] = fg;
    colors["quickInput.foreground"] = fg;
    colors["editorHoverWidget.foreground"] = fg;
    colors["editorSuggestWidget.foreground"] = fg;
  }
  if (gutterBg) {
    colors["editorWidget.background"] = gutterBg;
    colors["menu.selectionBackground"] = gutterBg;
    colors["quickInputList.focusBackground"] = gutterBg;
    colors["editorSuggestWidget.selectedBackground"] = gutterBg;
  }
  if (sliderIdle) colors["minimapSlider.background"] = sliderIdle;
  if (sliderHover) colors["minimapSlider.hoverBackground"] = sliderHover;
  if (sliderActive) colors["minimapSlider.activeBackground"] = sliderActive;
  if (muted) colors["editorLineNumber.foreground"] = muted;
  if (accent) {
    colors["editorCursor.foreground"] = accent;
    colors["editorLineNumber.activeForeground"] = accent;
    colors["focusBorder"] = accent;
  }
  if (lineHighlight) colors["editor.lineHighlightBackground"] = lineHighlight;
  if (accentSoft) colors["editor.selectionBackground"] = accentSoft;
  if (border) {
    colors["editorWidget.border"] = border;
    colors["editorIndentGuide.background1"] = border;
    colors["menu.border"] = border;
    colors["menu.separatorBackground"] = border;
    colors["editorHoverWidget.border"] = border;
    colors["editorSuggestWidget.border"] = border;
  }

  const rules: Monaco.editor.ITokenThemeRule[] = [];
  if (cmt) rules.push({ token: "comment", foreground: cmt, fontStyle: "italic" });
  if (kw) rules.push({ token: "keyword", foreground: kw, fontStyle: "bold" });
  if (str) rules.push({ token: "string", foreground: str });
  if (num) rules.push({ token: "number", foreground: num });
  if (fn) rules.push({ token: "identifier.function", foreground: fn });
  if (prop) rules.push({ token: "attribute.name", foreground: prop });

  monaco.editor.defineTheme(themeName, {
    base: isDark ? "vs-dark" : "vs",
    inherit: true,
    rules,
    colors,
  });
  monaco.editor.setTheme(themeName);
  return themeName;
}

/** Lazily loads the local offline Monaco Editor kernel once and installs live Calcite theme sync. */
export async function loadMonacoKernel(): Promise<typeof Monaco> {
  if (!monacoLoadPromise) {
    monacoLoadPromise = Promise.all([
      import("./monaco-workers.ts"),
      import("monaco-editor"),
    ]).then(([workers, monaco]) => {
      workers.installOfflineMonacoWorkers();
      syncMonacoCalciteTheme(monaco);
      if (typeof document !== "undefined" && document.fonts?.ready) {
        void document.fonts.ready.then(() => {
          monaco.editor.remeasureFonts();
        });
      }
      if (!themeObserverInstalled && typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
        themeObserverInstalled = true;
        const obs = new MutationObserver(() => {
          syncMonacoCalciteTheme(monaco);
        });
        obs.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-color-scheme", "data-theme", "data-accent"],
        });
      }
      return monaco;
    });
  }
  return monacoLoadPromise;
}
