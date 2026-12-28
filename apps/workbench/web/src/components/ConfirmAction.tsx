import { useCallback, useEffect, useId, useState } from "react";
import { UiIcon } from "./icons.tsx";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { pickLocale, useLocale } from "../lib/i18n.ts";

export interface ConfirmDialogRequest {
  title: string;
  message: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "warn" | "primary";
  onConfirm: () => void | Promise<void>;
}

export interface ConfirmDialogProps {
  request: ConfirmDialogRequest | null;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}

export function ConfirmDialog({ request, busy = false, onCancel, onConfirm }: ConfirmDialogProps): ReactNode {
  const [locale] = useLocale();
  const titleId = useId();
  const messageId = useId();

  useEffect(() => {
    if (!request || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [request, busy, onCancel]);

  if (!request || typeof document === "undefined") return null;

  const tone = request.tone ?? "danger";
  const cancelLabel = request.cancelLabel ?? pickLocale(locale, "取消", "Cancel");
  const confirmLabel = request.confirmLabel ?? pickLocale(locale, "确认", "Confirm");
  const busyLabel = pickLocale(locale, "处理中…", "Working…");

  return createPortal(
    <div
      className="calcite-confirm-backdrop"
      data-testid="confirm-dialog"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={messageId}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) {
          onCancel();
        }
      }}
    >
      <div className={`calcite-confirm-card tone-${tone}`} data-tone={tone}>
        <div className="calcite-confirm-head">
          <span className={`calcite-confirm-badge tone-${tone}`} aria-hidden="true">
            <UiIcon name={tone === "danger" ? "alert-circle" : tone === "warn" ? "alert" : "sparkles"} size={14} />
          </span>
          <h3 id={titleId} className="calcite-confirm-title">
            {request.title}
          </h3>
        </div>
        <p id={messageId} className="calcite-confirm-message">
          {request.message}
        </p>
        {request.detail ? (
          <div className="calcite-confirm-detail mono">{request.detail}</div>
        ) : null}
        <div className="calcite-confirm-actions">
          <button
            type="button"
            className="btn small ghost calcite-confirm-cancel"
            data-testid="confirm-dialog-cancel"
            disabled={busy}
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`btn small calcite-confirm-btn tone-${tone}`}
            data-tone={tone}
            data-testid="confirm-dialog-confirm"
            disabled={busy}
            onClick={() => void onConfirm()}
          >
            {busy ? busyLabel : confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  ) as unknown as ReactNode;
}

export interface UseConfirmDialogResult {
  request: ConfirmDialogRequest | null;
  busy: boolean;
  ask: (req: ConfirmDialogRequest) => void;
  close: () => void;
  confirm: () => Promise<void>;
  dialog: ReactNode;
}

export function useConfirmDialog(): UseConfirmDialogResult {
  const [request, setRequest] = useState<ConfirmDialogRequest | null>(null);
  const [busy, setBusy] = useState(false);

  const ask = useCallback((req: ConfirmDialogRequest) => {
    setRequest(req);
  }, []);

  const close = useCallback(() => {
    setRequest((prev) => (busy ? prev : null));
  }, [busy]);

  const confirm = useCallback(async () => {
    if (!request || busy) return;
    setBusy(true);
    try {
      await request.onConfirm();
      setRequest(null);
    } finally {
      setBusy(false);
    }
  }, [request, busy]);

  const dialog = (
    <ConfirmDialog
      request={request}
      busy={busy}
      onCancel={close}
      onConfirm={confirm}
    />
  );

  return { request, busy, ask, close, confirm, dialog };
}
