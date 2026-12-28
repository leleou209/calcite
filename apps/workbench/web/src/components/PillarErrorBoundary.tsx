/**
 * Wave F2 · 面板级崩溃隔离（PillarErrorBoundary）。
 *
 * 将三大主柱（画布 / 编辑器 / AI 助手）与二级工作台彼此隔离：
 * 任一子面板发生渲染异常时仅展示局部降级卡，绝不拖垮整个应用白屏，并提供「局部重试」与「复制诊断信息」。
 */
import { Component, type ErrorInfo, type ReactNode } from "react";
import { UiIcon } from "./icons.tsx";

export interface PillarErrorBoundaryProps {
  pillarId: string;
  pillarLabel: string;
  resetKey?: string | number | null;
  children: ReactNode;
}

interface PillarErrorBoundaryState {
  hasError: boolean;
  message: string;
  stack: string;
  copied: boolean;
}

export class PillarErrorBoundary extends Component<PillarErrorBoundaryProps, PillarErrorBoundaryState> {
  override state: PillarErrorBoundaryState = {
    hasError: false,
    message: "",
    stack: "",
    copied: false,
  };

  static getDerivedStateFromError(error: Error): Partial<PillarErrorBoundaryState> {
    return {
      hasError: true,
      message: error?.message || String(error || "Unknown render error"),
      stack: error?.stack || "",
      copied: false,
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[PillarErrorBoundary:${this.props.pillarId}]`, error, info.componentStack);
    if (info.componentStack && !this.state.stack.includes(info.componentStack)) {
      this.setState((prev) => ({
        ...prev,
        stack: `${prev.stack}\n${info.componentStack}`.trim(),
      }));
    }
  }

  override componentDidUpdate(prevProps: PillarErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, message: "", stack: "", copied: false });
    }
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false, message: "", stack: "", copied: false });
  };

  private handleCopy = (): void => {
    const payload = JSON.stringify(
      {
        pillarId: this.props.pillarId,
        pillarLabel: this.props.pillarLabel,
        message: this.state.message,
        stack: this.state.stack.slice(0, 3000),
        timestamp: new Date().toISOString(),
      },
      null,
      2,
    );
    void navigator.clipboard
      ?.writeText(payload)
      .then(() => this.setState({ copied: true }))
      .catch(() => undefined);
  };

  override render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    return (
      <section
        className="pillar-error-card"
        data-testid={`pillar-error-boundary-${this.props.pillarId}`}
        role="alert"
      >
        <div className="pillar-error-head">
          <UiIcon name="alert-circle" size={16} />
          <strong>{this.props.pillarLabel} · 面板渲染异常（已隔离，其他区域不受影响）</strong>
        </div>
        <p className="pillar-error-msg mono">{this.state.message}</p>
        {this.state.stack && (
          <details className="pillar-error-details">
            <summary>查看技术堆栈</summary>
            <pre className="mono">{this.state.stack.slice(0, 2000)}</pre>
          </details>
        )}
        <div className="pillar-error-actions">
          <button
            type="button"
            className="btn small primary"
            data-testid="pillar-error-retry-btn"
            onClick={this.handleRetry}
          >
            <UiIcon name="refresh" size={12} /> 局部重试
          </button>
          <button
            type="button"
            className="btn small"
            data-testid="pillar-error-copy-btn"
            onClick={this.handleCopy}
          >
            <UiIcon name="copy" size={12} /> {this.state.copied ? "已复制诊断信息" : "复制诊断信息"}
          </button>
        </div>
      </section>
    );
  }
}
