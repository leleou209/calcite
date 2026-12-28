/**
 * ErrorSurface — Canonical structured error display (U02 UI Kit · 01 §2.2).
 *
 * Strictly requires `StructuredErrorInfo` from `@calcite/contract`. Raw strings
 * are forbidden by type contract so internal machine codes (`ENOENT`,
 * `node_failed`, stack traces) never leak directly into user copy.
 */
import { useState, type ReactNode } from "react";
import type { StructuredErrorInfo } from "@calcite/contract";
import { UiIcon } from "../../components/icons.tsx";
import { useLocale } from "../../lib/i18n.ts";

export interface ErrorSurfaceProps {
  error: StructuredErrorInfo;
  onRecoveryAction?: (action: NonNullable<StructuredErrorInfo["recovery"]>["action"], targetNodeUid?: string) => void;
  extraActions?: ReactNode;
  compact?: boolean;
  className?: string;
  testId?: string;
}

export function ErrorSurface({
  error,
  onRecoveryAction,
  extraActions,
  compact = false,
  className,
  testId,
}: ErrorSurfaceProps) {
  const [locale] = useLocale();
  const [showRaw, setShowRaw] = useState(false);

  const message =
    locale === "en-US" && error.userMessageEn ? error.userMessageEn : error.userMessage;
  const recoveryLabel = error.recovery
    ? locale === "en-US" && error.recovery.labelEn
      ? error.recovery.labelEn
      : error.recovery.label
    : null;

  return (
    <div
      role="alert"
      data-error-code={error.code}
      data-error-source={error.source ?? "unknown"}
      data-testid={testId ?? "error-surface"}
      className={
        className
          ? `calcite-error-surface${compact ? " compact" : ""} ${className}`
          : `calcite-error-surface${compact ? " compact" : ""}`
      }
    >
      <div className="calcite-error-surface-head">
        <span className="calcite-error-surface-icon" aria-hidden="true">
          <UiIcon name="alert-circle" size={compact ? 14 : 16} />
        </span>
        <div className="calcite-error-surface-copy">
          <p className="calcite-error-surface-message">{message}</p>
          <span className="calcite-error-surface-meta mono">{error.code}</span>
        </div>
      </div>

      {(recoveryLabel || extraActions || error.rawDetail) && (
        <div className="calcite-error-surface-actions">
          {error.recovery && recoveryLabel && onRecoveryAction && (
            <button
              type="button"
              className="btn small primary"
              onClick={() => onRecoveryAction(error.recovery!.action, error.recovery!.targetNodeUid)}
            >
              {recoveryLabel}
            </button>
          )}
          {extraActions}
          {error.rawDetail && (
            <button
              type="button"
              className="btn tiny"
              onClick={() => setShowRaw((prev) => !prev)}
            >
              {showRaw
                ? locale === "zh-CN" ? "收起详情" : "Hide detail"
                : locale === "zh-CN" ? "技术详情" : "Technical detail"}
            </button>
          )}
        </div>
      )}

      {showRaw && error.rawDetail && (
        <pre className="calcite-error-surface-detail mono">{error.rawDetail}</pre>
      )}
    </div>
  );
}
