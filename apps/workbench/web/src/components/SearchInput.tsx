import { useRef } from "react";
import { UiIcon } from "./icons.tsx";
import type { CSSProperties, KeyboardEventHandler } from "react";

export interface SearchInputProps {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  inputClassName?: string;
  testId?: string;
  clearTestId?: string;
  style?: CSSProperties;
  autoFocus?: boolean;
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>;
}

export function SearchInput({
  value,
  onChange,
  placeholder = "搜索…",
  ariaLabel,
  className,
  inputClassName,
  testId,
  clearTestId,
  style,
  autoFocus,
  onKeyDown,
}: SearchInputProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const resolvedClearTestId = clearTestId ?? (testId ? `${testId}-clear` : "search-clear-btn");

  return (
    <div
      className={`calcite-search-wrap${value.length > 0 ? " has-value" : ""}${className ? ` ${className}` : ""}`}
      style={style}
    >
      <input
        ref={inputRef}
        type="text"
        className={inputClassName ? `calcite-search-input ${inputClassName}` : "calcite-search-input"}
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel ?? placeholder}
        data-testid={testId}
        autoFocus={autoFocus}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
      />
      {value.length > 0 && (
        <button
          type="button"
          className="calcite-search-clear"
          aria-label="清空搜索"
          title="清空搜索"
          data-testid={resolvedClearTestId}
          onClick={() => {
            onChange("");
            inputRef.current?.focus();
          }}
        >
          <UiIcon name="close" size={11} />
        </button>
      )}
    </div>
  );
}
