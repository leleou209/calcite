/**
 * ActionButton — Button with built-in loading / disabled re-entry guard (U02 UI Kit).
 */
import { useCallback, useRef, useState, type ButtonHTMLAttributes, type MouseEvent, type ReactNode } from "react";
import { UiIcon } from "../../components/icons.tsx";

export interface ActionButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> {
  loading?: boolean;
  loadingLabel?: ReactNode;
  variant?: "default" | "primary" | "danger" | "ghost";
  size?: "tiny" | "small" | "default";
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void | Promise<unknown>;
}

export function ActionButton({
  loading: loadingProp = false,
  loadingLabel,
  variant = "default",
  size = "default",
  disabled = false,
  className,
  type = "button",
  onClick,
  children,
  ...rest
}: ActionButtonProps) {
  const [internalBusy, setInternalBusy] = useState(false);
  const inFlightRef = useRef(false);
  const busy = loadingProp || internalBusy;

  const handleClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      if (!onClick || busy || disabled || inFlightRef.current) {
        event.preventDefault();
        return;
      }
      const result = onClick(event);
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        inFlightRef.current = true;
        setInternalBusy(true);
        Promise.resolve(result).finally(() => {
          inFlightRef.current = false;
          setInternalBusy(false);
        });
      }
    },
    [onClick, busy, disabled],
  );

  const classes = [
    "btn",
    "calcite-action-btn",
    size !== "default" ? size : "",
    variant !== "default" ? variant : "",
    busy ? "is-loading" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <button
      {...rest}
      type={type}
      className={classes}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      onClick={handleClick}
    >
      {busy && (
        <span className="calcite-action-btn-spinner" aria-hidden="true">
          <UiIcon name="refresh" size={12} />
        </span>
      )}
      {busy && loadingLabel ? loadingLabel : children}
    </button>
  );
}
