/**
 * 右侧「上下文与提示词」统一毛玻璃弹窗表单壳（Portal 挂载至 document.body）。
 *
 * 视觉层级说明：
 * - 遮罩 z-index 为 185：严格高于右侧抽屉（30）与 Toast（160），同时低于 Radix CalciteSelect（200），
 *   确保弹窗表单内的所有 CalciteSelect 下拉菜单完整浮在弹窗上方、零裁切。
 * - 支持 Esc 关闭、遮罩点击关闭、Ctrl/Cmd+Enter 快捷提交与底部左右双区操作栏。
 */
import { useEffect, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { IconClose, UiIcon, type UiIconName } from "../../components/icons.tsx";
import "../../styles/assistant-power-suite.css";

export interface AssistantFormModalProps {
  open: boolean;
  title: string;
  subtitle?: string;
  badge?: string;
  badgeAccent?: boolean;
  icon?: UiIconName;
  size?: "sm" | "md" | "lg";
  testId?: string;
  closeLabel?: string;
  onClose: () => void;
  onSubmit?: () => void;
  footerLeft?: ReactNode;
  footerRight?: ReactNode;
  children: ReactNode;
}

export function AssistantFormModal(props: AssistantFormModalProps): ReactElement | null {
  const { open, title, subtitle, badge, badgeAccent, icon, size = "md", testId, onClose, onSubmit } = props;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && onSubmit) {
        event.preventDefault();
        onSubmit();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, onSubmit, open]);

  if (!open || typeof document === "undefined") return null;

  const portal = createPortal(
    <div
      className="afm-backdrop"
      data-testid={testId ?? "assistant-form-modal"}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className={`afm-card size-${size}`}>
        <header className="afm-head">
          <div className="afm-head-main">
            {icon && (
              <span className="afm-head-icon" aria-hidden="true">
                <UiIcon name={icon} size={15} />
              </span>
            )}
            <div className="afm-head-copy">
              <div className="afm-head-title-row">
                <h3>{title}</h3>
                {badge && (
                  <span className={`subagent-pill ${badgeAccent ? "is-accent" : ""}`}>{badge}</span>
                )}
              </div>
              {subtitle && <p className="afm-head-sub">{subtitle}</p>}
            </div>
          </div>
          <button
            type="button"
            className="icon-btn lite"
            data-testid={testId ? `${testId}-close` : "assistant-form-modal-close"}
            aria-label={props.closeLabel ?? "Close"}
            onClick={onClose}
          >
            <IconClose size={14} />
          </button>
        </header>

        <div className="afm-body">{props.children}</div>

        {(props.footerLeft || props.footerRight) && (
          <footer className="afm-foot">
            <div className="afm-foot-left">{props.footerLeft}</div>
            <div className="afm-foot-right">{props.footerRight}</div>
          </footer>
        )}
      </div>
    </div>,
    document.body,
  ) as unknown as ReactElement;

  return <>{portal}</>;
}
