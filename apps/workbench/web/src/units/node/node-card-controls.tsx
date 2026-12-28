/**
 * U03 Node card inline live ticker, draft editors, and exposed control widgets.
 */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { ExposedControlDef } from "../../types.ts";
import type { InteractionStore } from "../../store/interaction-store.ts";
import { useNodeLiveStream } from "../../store/hooks.ts";
import { UiIcon } from "../../components/icons.tsx";
import { MarkdownField } from "../../components/MarkdownField.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { localizeExposedControlMeta, localizeToolActionText } from "./node-card-i18n.tsx";
import { generateRandomSeed } from "./node-card-helpers.ts";
import { ScrubBarControl } from "./ScrubBarControl.tsx";
import { INK, LINE, MUTED, NODE_BG, tintBg, tintBorder, tintFg } from "./node-card-tokens.ts";

/** 独立订阅单个运行中节点的实时流，绝不触发其他节点或画布重渲染。 */
export function LiveNodeMiniTicker({ store, nodeUid, locale }: { store: InteractionStore; nodeUid: string; locale: LocaleId }) {
  const stream = useNodeLiveStream(store, nodeUid);
  const rawTail = (stream.textDelta || stream.thinkingDelta || "").replace(/\s+/g, " ").trim();
  const tail = rawTail.length > 56 ? `…${rawTail.slice(-55)}` : rawTail;
  const label = stream.activeTool
    ? localizeToolActionText(stream.activeTool.toolName, locale)
    : tail || pickLocale(locale, "正在执行…", "Running…");
  return (
    <div
      data-testid={`live-node-ticker-${nodeUid}`}
      title={
        stream.activeTool
          ? localizeToolActionText(stream.activeTool.toolName, locale)
          : rawTail || pickLocale(locale, "节点执行中", "Node running")
      }
      style={{
        display: "flex",
        alignItems: "center",
        gap: 5,
        padding: "3px 7px",
        borderRadius: 6,
        background: tintBg("var(--yellow)", 15),
        border: `1px solid ${tintBorder("var(--yellow)", 44)}`,
        color: tintFg("var(--warn-ink)", 36),
        fontSize: 9,
        fontWeight: 600,
        fontFamily: "var(--mono, monospace)",
        overflow: "hidden",
        flex: "none",
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 6,
          height: 6,
          borderRadius: 999,
          background: "var(--yellow)",
          flex: "none",
          animation: "pulse 1.1s infinite",
        }}
      />
      {stream.activeTool ? <UiIcon name="settings" size={9} /> : null}
      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
    </div>
  );
}

/** ComfyUI 风格内联多行文本框：默认渲染 Markdown，点击进入原文编辑，失焦/Ctrl+Enter 落盘并自动渲染。 */
export function InlineDraftTextarea({
  testId,
  value,
  placeholder,
  rows = 3,
  maxHeight,
  style,
  onCommit,
}: {
  testId: string;
  value: string;
  placeholder?: string;
  rows?: number;
  maxHeight?: number;
  style?: CSSProperties;
  onCommit: (next: string) => void;
}) {
  return (
    <MarkdownField
      compact
      inlineCanvas
      testId={testId}
      value={value}
      placeholder={placeholder}
      rows={rows}
      textareaClassName="calcite-inline-textarea"
      style={{
        ...(maxHeight ? { maxHeight } : {}),
        ...style,
      }}
      onCommit={onCommit}
    />
  );
}

/** ComfyUI 风格内联单行输入框：本地草稿 + IME 防拆词 + Enter/失焦落盘。 */
export function InlineDraftInput({
  testId,
  value,
  placeholder,
  disabled,
  ariaLabel,
  onCommit,
}: {
  testId: string;
  value: string;
  placeholder?: string;
  disabled?: boolean;
  ariaLabel?: string;
  onCommit: (next: string) => void;
}) {
  const [local, setLocal] = useState(value);
  const focusedRef = useRef(false);
  const composingRef = useRef(false);
  const lastCommittedRef = useRef(value);

  useEffect(() => {
    if (!focusedRef.current && !composingRef.current) {
      setLocal(value);
      lastCommittedRef.current = value;
    }
  }, [value]);

  const flush = (candidate: string) => {
    if (candidate !== lastCommittedRef.current) {
      lastCommittedRef.current = candidate;
      onCommit(candidate);
    }
  };

  return (
    <input
      type="text"
      data-testid={testId}
      aria-label={ariaLabel}
      className="nodrag nopan nowheel calcite-inline-input"
      value={local}
      placeholder={placeholder}
      disabled={disabled}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={(e) => {
        composingRef.current = false;
        const val = e.currentTarget.value;
        setLocal(val);
        if (!focusedRef.current) flush(val);
      }}
      onChange={(e) => setLocal(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !composingRef.current && !e.nativeEvent.isComposing && e.keyCode !== 229) {
          e.currentTarget.blur();
        }
      }}
      onBlur={(e) => {
        focusedRef.current = false;
        if (!composingRef.current) flush(e.currentTarget.value);
      }}
    />
  );
}

/** ComfyUI / Blender 风格整行拖拽数值条（滑杆模式：拖拽 60fps 预览 + Shift 精调 + 单击键入）。 */
export function InlineExposedSlider({
  control,
  value,
  disabled,
  locale,
  onCommit,
}: {
  control: ExposedControlDef;
  value: number;
  disabled?: boolean;
  locale: LocaleId;
  onCommit: (next: number) => void;
}) {
  return (
    <ScrubBarControl
      control={control}
      value={value}
      mode="slider"
      disabled={disabled}
      locale={locale}
      onCommit={onCommit}
    />
  );
}

/** ComfyUI 风格数值步进 / 拖拽数值条：[ ‹ ] Label [ value ] [ › ]。 */
export function InlineExposedNumber({
  control,
  value,
  disabled,
  locale,
  onCommit,
}: {
  control: ExposedControlDef;
  value: number;
  disabled?: boolean;
  locale: LocaleId;
  onCommit: (next: number) => void;
}) {
  return (
    <div data-testid={`exposed-control-number-${control.key}`} style={{ minWidth: 0 }}>
      <ScrubBarControl
        control={control}
        value={value}
        mode="number"
        disabled={disabled}
        locale={locale}
        onCommit={onCommit}
      />
    </div>
  );
}

/** ComfyUI 风格随机种子控件：[ 数值输入 ] [ 随机骰子 ]。 */
export function InlineExposedSeed({
  control,
  value,
  disabled,
  locale,
  onCommit,
}: {
  control: ExposedControlDef;
  value: number;
  disabled?: boolean;
  locale: LocaleId;
  onCommit: (next: number) => void;
}) {
  const meta = localizeExposedControlMeta(control, locale);
  const [text, setText] = useState<string>(String(value));
  const focusedRef = useRef(false);
  const composingRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current && !composingRef.current) {
      setText(String(value));
    }
  }, [value]);

  const commitSeed = (raw: number) => {
    const next = Math.max(0, Math.round(Number.isFinite(raw) ? raw : value));
    setText(String(next));
    if (next !== value) onCommit(next);
  };

  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, minWidth: 0 }}>
      <span
        title={meta.title}
        style={{
          fontSize: 9.5,
          fontWeight: 600,
          color: MUTED,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          minWidth: 0,
        }}
      >
        {meta.label}
      </span>
      <div
        className="nodrag nopan"
        data-testid={`exposed-control-seed-${control.key}`}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        style={{ display: "inline-flex", alignItems: "center", gap: 3, flex: "none" }}
      >
        <input
          type="number"
          className="nodrag nopan nowheel"
          data-testid={`exposed-control-input-${control.key}`}
          aria-label={meta.label}
          value={text}
          disabled={disabled}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onFocus={() => {
            focusedRef.current = true;
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            setText(e.currentTarget.value);
          }}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !composingRef.current && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.currentTarget.blur();
            }
          }}
          onBlur={(e) => {
            focusedRef.current = false;
            if (composingRef.current) return;
            const parsed = Number(e.currentTarget.value);
            if (Number.isFinite(parsed) && e.currentTarget.value.trim() !== "") {
              commitSeed(parsed);
            } else {
              setText(String(value));
            }
          }}
          style={{
            width: 78,
            height: 21,
            padding: "0 5px",
            borderRadius: 6,
            border: `1px solid ${LINE}`,
            background: NODE_BG,
            fontSize: 9.5,
            fontWeight: 700,
            fontFamily: "var(--mono, monospace)",
            color: INK,
            outline: "none",
          }}
        />
        <button
          type="button"
          className="nodrag nopan"
          data-testid={`exposed-control-seed-roll-${control.key}`}
          title={pickLocale(locale, "随机生成新种子", "Generate random seed")}
          aria-label={pickLocale(locale, `随机生成 ${meta.label}`, `Randomize ${meta.label}`)}
          disabled={disabled}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            const fresh = generateRandomSeed();
            setText(String(fresh));
            onCommit(fresh);
          }}
          style={{
            width: 22,
            height: 21,
            padding: 0,
            borderRadius: 6,
            border: `1px solid ${LINE}`,
            background: NODE_BG,
            color: INK,
            cursor: disabled ? "default" : "pointer",
            fontSize: 11,
            lineHeight: 1,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <UiIcon name="dice" size={12} />
        </button>
      </div>
    </div>
  );
}

/** ComfyUI 风格内联多行文本框：IME 安全，仅在失焦或 Ctrl/Cmd+Enter 时落盘。 */
export function InlineExposedTextarea({
  control,
  value,
  disabled,
  locale,
  onCommit,
}: {
  control: ExposedControlDef;
  value: string;
  disabled?: boolean;
  locale: LocaleId;
  onCommit: (next: string) => void;
}) {
  const meta = localizeExposedControlMeta(control, locale);
  const [local, setLocal] = useState(value);
  const focusedRef = useRef(false);
  const composingRef = useRef(false);
  const lastCommittedRef = useRef(value);

  useEffect(() => {
    if (!focusedRef.current && !composingRef.current) {
      setLocal(value);
      lastCommittedRef.current = value;
    }
  }, [value]);

  const flush = (candidate: string) => {
    if (candidate !== lastCommittedRef.current) {
      lastCommittedRef.current = candidate;
      onCommit(candidate);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
      <span
        title={meta.title}
        style={{ fontSize: 9.5, fontWeight: 600, color: MUTED }}
      >
        {meta.label}
      </span>
      <textarea
        rows={2}
        className="nodrag nopan nowheel calcite-inline-textarea"
        data-testid={`exposed-control-textarea-${control.key}`}
        aria-label={meta.label}
        value={local}
        placeholder={meta.placeholder}
        disabled={disabled}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          const next = e.currentTarget.value;
          setLocal(next);
          if (!focusedRef.current) flush(next);
        }}
        onChange={(e) => setLocal(e.target.value)}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !composingRef.current) {
            e.currentTarget.blur();
          }
        }}
        onBlur={(e) => {
          focusedRef.current = false;
          if (!composingRef.current) flush(e.currentTarget.value);
        }}
        style={{
          width: "100%",
          boxSizing: "border-box",
          minHeight: 40,
          maxHeight: 84,
          padding: "4px 6px",
          fontSize: 9.5,
        }}
      />
    </div>
  );
}

/** 主画布节点卡内联 ComfyUI 风格调值区（全 7 类控件 + 零原生 select + 零画布拖拽冲突）。 */
