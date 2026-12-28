/**
 * ImeInput — Composition-safe inline input (U02 UI Kit · 01 §2.2).
 *
 * Guards CJK IME composition (`compositionstart` / `compositionend`) so Enter
 * does not prematurely commit mid-composition syllables, and supports optional
 * discrete commit on blur.
 */
import { useRef, useState, type CompositionEvent, type InputHTMLAttributes, type KeyboardEvent } from "react";

export interface ImeInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "onChange" | "value"> {
  value: string;
  onChange: (nextValue: string) => void;
  onCommit?: (committedValue: string) => void;
  onCancel?: () => void;
  commitOnBlur?: boolean;
  commitOnEnter?: boolean;
}

export function ImeInput({
  value,
  onChange,
  onCommit,
  onCancel,
  commitOnBlur = false,
  commitOnEnter = true,
  onBlur,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  ...rest
}: ImeInputProps) {
  const composingRef = useRef(false);
  const [composing, setComposing] = useState(false);

  const handleCompositionStart = (event: CompositionEvent<HTMLInputElement>) => {
    composingRef.current = true;
    setComposing(true);
    onCompositionStart?.(event);
  };

  const handleCompositionEnd = (event: CompositionEvent<HTMLInputElement>) => {
    composingRef.current = false;
    setComposing(false);
    onCompositionEnd?.(event);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const nativeComposing = Boolean(
      (event.nativeEvent as { isComposing?: boolean } | undefined)?.isComposing,
    );
    if (composingRef.current || nativeComposing || event.keyCode === 229) {
      onKeyDown?.(event);
      return;
    }
    if (event.key === "Enter" && commitOnEnter && onCommit) {
      event.preventDefault();
      onCommit(value);
    } else if (event.key === "Escape" && onCancel) {
      event.preventDefault();
      onCancel();
    }
    onKeyDown?.(event);
  };

  return (
    <input
      {...rest}
      value={value}
      data-ime-composing={composing ? "true" : undefined}
      onChange={(event) => onChange(event.target.value)}
      onCompositionStart={handleCompositionStart}
      onCompositionEnd={handleCompositionEnd}
      onKeyDown={handleKeyDown}
      onBlur={(event) => {
        if (commitOnBlur && !composingRef.current && onCommit) {
          onCommit(value);
        }
        onBlur?.(event);
      }}
    />
  );
}
