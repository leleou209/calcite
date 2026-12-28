import "./lib/excalidraw-asset-path.ts";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import { ErrorBoundary, tryAutoReloadOnChunkError } from "./components/ErrorBoundary.tsx";
import { applyLocaleToDocument, readLocale } from "./lib/i18n.ts";
import { installCursorStandard } from "./lib/cursor-standard.ts";
import { applyThemeToDocument, readThemePrefs, resolveTheme } from "./lib/theme-prefs.ts";
import "./styles.css";
import "./styles/appearance-tokens.css";
import "./styles/p1-canvas-efficiency.css";
import "./styles/cursor-standard.css";
import "./styles/triggers.css";
import "./styles/05-features/persistent-app-nodes.css";

// 首帧渲染前即同步注入主题（含夜间模式与 UI 风格）与语言属性，彻底消除冷启动闪白。
applyThemeToDocument(resolveTheme(readThemePrefs()));
applyLocaleToDocument(readLocale());
// 鼠标指针统一标准：拖拽 / 拉伸 / 连线 / 平移全程锁定起手指针（见 UI_GUIDELINES §12）。
installCursorStandard();

// Vite 异步分包在构建更新后若出现旧 hash 404，自动单次刷新自愈，防止白屏。
window.addEventListener("vite:preloadError", (event) => {
  event.preventDefault();
  tryAutoReloadOnChunkError();
});

const root = document.getElementById("root");
if (!root) throw new Error("缺少 #root 挂载点");
createRoot(root).render(
  <ErrorBoundary scope="app">
    <App />
  </ErrorBoundary>,
);
