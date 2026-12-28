/**
 * 前端白屏防线（React ErrorBoundary + Vite 异步分包失效自动自愈）：
 * - 捕获渲染期异常与 `React.lazy()` 动态分包加载失败（如构建产物 hash 更新后旧页面 404），
 *   彻底杜绝整个工作台塌陷成不可恢复的纯白屏；
 * - 支持全应用级（`scope="app"`）与单标签页级（`scope="pane"`，随 `resetKey` 自动复位）两层隔离。
 */
import { Component, type ErrorInfo, type ReactNode } from "react";
import { UiIcon } from "./icons.tsx";
import { pickLocale, readLocale } from "../lib/i18n.ts";

export interface ErrorBoundaryProps {
  scope?: "app" | "pane";
  resetKey?: string | null;
  onReset?: () => void;
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
  showDetails: boolean;
}

const CHUNK_RELOAD_GUARD_KEY = "calcite.chunkReloadAt.v1";
const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

export function isDynamicChunkLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk [\w-]+ failed|ChunkLoadError/i.test(
    msg,
  );
}

/**
 * 检测到 Vite 异步分包过期导致加载失败时，在冷却窗口外自动执行一次刷新自愈，避免无限循环刷新。
 */
export function tryAutoReloadOnChunkError(now = Date.now()): boolean {
  if (typeof window === "undefined" || typeof window.location?.reload !== "function") return false;
  try {
    const prevRaw = window.sessionStorage?.getItem(CHUNK_RELOAD_GUARD_KEY);
    const prevAt = prevRaw ? Number(prevRaw) : 0;
    if (Number.isFinite(prevAt) && prevAt > 0 && now - prevAt < CHUNK_RELOAD_COOLDOWN_MS) {
      return false;
    }
    window.sessionStorage?.setItem(CHUNK_RELOAD_GUARD_KEY, String(now));
  } catch (err) {
    console.debug("[error-boundary] sessionStorage reload guard unavailable:", err);
  }
  window.location.reload();
  return true;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = {
    error: null,
    showDetails: false,
  };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[Calcite ErrorBoundary:${this.props.scope ?? "pane"}]`, error, info.componentStack);
    if (isDynamicChunkLoadError(error)) {
      tryAutoReloadOnChunkError();
    }
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null, showDetails: false });
    }
  }

  private handleRetry = (): void => {
    this.setState({ error: null, showDetails: false });
    this.props.onReset?.();
  };

  private handleReload = (): void => {
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  };

  override render(): ReactNode {
    const { error, showDetails } = this.state;
    if (!error) return this.props.children;

    const locale = readLocale();
    const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
    const isChunk = isDynamicChunkLoadError(error);
    const isApp = this.props.scope === "app";

    return (
      <div
        className={`calcite-error-boundary ${isApp ? "is-app" : "is-pane"}`}
        data-testid={isApp ? "app-error-boundary" : "pane-error-boundary"}
        role="alert"
      >
        <div className="calcite-error-boundary-card">
          <div className="calcite-error-boundary-head">
            <span className="calcite-error-boundary-icon" aria-hidden="true">
              <UiIcon name="alert" size={18} />
            </span>
            <div className="calcite-error-boundary-titles">
              <strong>
                {isChunk
                  ? L("前端页面资源已更新，需要刷新载入", "Page assets were updated and need a reload")
                  : isApp
                    ? L("工作台界面遇到意外异常", "Workbench encountered an unexpected error")
                    : L("当前标签页渲染遇到异常", "This tab encountered a rendering error")}
              </strong>
              <span>
                {isChunk
                  ? L("后台重新构建后旧分包已失效，点击「刷新界面」即可恢复正常。", "Old lazy chunks expired after a rebuild. Reload to recover cleanly.")
                  : L("已隔离异常以防止整窗白屏，可重试当前视图或刷新界面。", "Error was isolated to prevent a blank screen. Retry this view or reload.")}
              </span>
            </div>
          </div>

          <div className="calcite-error-boundary-actions">
            <button type="button" className="btn small primary" onClick={this.handleRetry}>
              <UiIcon name="refresh" size={12} />
              <span>{L("重试恢复", "Retry")}</span>
            </button>
            <button type="button" className="btn small" onClick={this.handleReload}>
              <UiIcon name="rotate-ccw" size={12} />
              <span>{L("刷新界面", "Reload App")}</span>
            </button>
            <button
              type="button"
              className="btn small ghost"
              onClick={() => this.setState((prev) => ({ showDetails: !prev.showDetails }))}
            >
              {showDetails ? L("隐藏详情", "Hide Details") : L("查看报错", "Error Details")}
            </button>
          </div>

          {showDetails && (
            <pre className="calcite-error-boundary-stack mono">
              {error.stack || error.message || String(error)}
            </pre>
          )}
        </div>
      </div>
    );
  }
}
