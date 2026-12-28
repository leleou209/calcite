/**
 * 全局 Markdown 渲染与「编辑时原文 / 失焦自动渲染」统一原语。
 *
 * - `<MarkdownView>`：统一暖纸编辑风 Markdown 渲染器（GFM 表格 / 任务列表 / 代码块 / 引用 / 标题），
 *   用 React.memo 避免无关重渲染。
 * - `<MarkdownField>`：默认呈现渲染后的 Markdown 视图；点击/聚焦进入原文 `<textarea>` 编辑；
 *   失焦（或 Ctrl/Cmd+Enter，且非中文 IME 组合态）时自动退出编辑并转换渲染为 Markdown。
 */
import { Children, Suspense, isValidElement, lazy, memo, useEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { UiIcon } from "./icons.tsx";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { extractMarkdownCodeLanguage, isBoxDrawingArtBlock, isMermaidLanguageClass, normalizeBoxDrawingText } from "../lib/markdown-code-helpers.ts";

const LazyMermaidDiagramBlock = lazy(() => import("./MermaidDiagramBlock.tsx").then((m) => ({ default: m.MermaidDiagramBlock })));

const REMARK_PLUGINS = [remarkGfm];

const HEADING_STYLE: CSSProperties = { color: "var(--text-1)" };
const STRONG_STYLE: CSSProperties = { color: "var(--text-1)" };

function extractPlainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractPlainText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return extractPlainText(node.props.children);
  return "";
}

function BoxArtCodeBlock({ code }: { code: string }) {
  const [locale] = useLocale();
  const [copied, setCopied] = useState(false);
  const handleCopy = (e: MouseEvent) => {
    e.stopPropagation();
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(code).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      }).catch((err) => {
        console.debug("[MarkdownField] box-art copy skipped:", err);
      });
    }
  };
  return (
    <div className="calcite-md-boxart-wrap" data-box-art="true">
      <div className="calcite-md-boxart-bar">
        <span className="calcite-md-boxart-tag">{pickLocale(locale, "2:1 等宽对齐", "2:1 Box Art")}</span>
        <button type="button" className="calcite-md-boxart-copy" onClick={handleCopy}>
          <UiIcon name={copied ? "check" : "copy"} size={10} />
          <span>{copied ? pickLocale(locale, "已复制", "Copied") : pickLocale(locale, "复制", "Copy")}</span>
        </button>
      </div>
      <pre className="calcite-md-boxart" data-box-art="true" data-testid="md-boxart-block">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function MarkdownPreBlock({ children }: { children?: ReactNode }) {
  const items = Children.toArray(children);
  if (items.length === 1 && isValidElement<{ className?: string; children?: ReactNode }>(items[0])) {
    const className = typeof items[0].props.className === "string" ? items[0].props.className : "";
    const rawCode = extractPlainText(items[0].props.children);
    if (isMermaidLanguageClass(className)) {
      return (
        <Suspense fallback={<div className="calcite-md-mermaid-loading">Loading Mermaid...</div>}>
          <LazyMermaidDiagramBlock code={rawCode} />
        </Suspense>
      );
    }
    if (isBoxDrawingArtBlock(rawCode, extractMarkdownCodeLanguage(className))) {
      return <BoxArtCodeBlock code={normalizeBoxDrawingText(rawCode)} />;
    }
  }
  return <pre>{children}</pre>;
}

const MD_COMPONENTS = {
  h1: ({ children }: { children?: React.ReactNode }) => <h1 style={HEADING_STYLE}>{children}</h1>,
  h2: ({ children }: { children?: React.ReactNode }) => <h2 style={HEADING_STYLE}>{children}</h2>,
  h3: ({ children }: { children?: React.ReactNode }) => <h3 style={HEADING_STYLE}>{children}</h3>,
  h4: ({ children }: { children?: React.ReactNode }) => <h4 style={HEADING_STYLE}>{children}</h4>,
  h5: ({ children }: { children?: React.ReactNode }) => <h5 style={HEADING_STYLE}>{children}</h5>,
  h6: ({ children }: { children?: React.ReactNode }) => <h6 style={HEADING_STYLE}>{children}</h6>,
  strong: ({ children }: { children?: React.ReactNode }) => <strong style={STRONG_STYLE}>{children}</strong>,
  pre: MarkdownPreBlock,
  a: ({ href, children }: { href?: string; children?: React.ReactNode }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </a>
  ),
};

function buildMarkdownComponents(
  resolveImageSrc?: (src: string) => string | null | undefined,
  onImageClick?: (src: string, alt: string) => void,
) {
  if (!resolveImageSrc) return MD_COMPONENTS;
  return {
    ...MD_COMPONENTS,
    img: ({ src, alt }: { src?: string; alt?: string }) => {
      const raw = String(src ?? "").trim();
      const resolved = raw ? (resolveImageSrc(raw) ?? raw) : "";
      if (!resolved) return <span style={{ color: "var(--text-2)", fontSize: 10 }}>{alt || "image"}</span>;
      return (
        <img
          src={resolved}
          alt={alt || ""}
          loading="lazy"
          onClick={(event) => {
            event.stopPropagation();
            onImageClick?.(resolved, alt || "");
          }}
          style={{
            maxWidth: "100%",
            height: "auto",
            borderRadius: 8,
            display: "block",
            margin: "4px 0",
            cursor: onImageClick ? "zoom-in" : undefined,
          }}
        />
      );
    },
  };
}

export interface MarkdownViewProps {
  content: string;
  emptyText?: string;
  compact?: boolean;
  className?: string;
  style?: CSSProperties;
  testId?: string;
  "data-testid"?: string;
  resolveImageSrc?: (src: string) => string | null | undefined;
  onImageClick?: (src: string, alt: string) => void;
}

export const MarkdownView = memo(function MarkdownView({
  content,
  emptyText = "",
  compact = false,
  className,
  style,
  testId,
  "data-testid": dataTestId,
  resolveImageSrc,
  onImageClick,
}: MarkdownViewProps) {
  const resolveImageSrcRef = useRef(resolveImageSrc);
  resolveImageSrcRef.current = resolveImageSrc;
  const onImageClickRef = useRef(onImageClick);
  onImageClickRef.current = onImageClick;
  const hasImageResolver = Boolean(resolveImageSrc);
  const components = useMemo(
    () =>
      hasImageResolver
        ? buildMarkdownComponents(
            (src) => resolveImageSrcRef.current?.(src),
            (src, alt) => onImageClickRef.current?.(src, alt),
          )
        : MD_COMPONENTS,
    [hasImageResolver],
  );
  const trimmed = content ?? "";
  const resolvedTestId = dataTestId ?? testId;
  if (!trimmed.trim()) {
    return (
      <div
        className={`calcite-md calcite-md-empty${compact ? " compact" : ""}${className ? ` ${className}` : ""}`}
        style={{ color: "var(--text-2)", ...style }}
        data-testid={resolvedTestId}
        data-md-mode="empty"
      >
        {emptyText}
      </div>
    );
  }
  return (
    <div
      className={`calcite-md${compact ? " compact" : ""}${className ? ` ${className}` : ""}`}
      style={{ color: "var(--text-1)", ...style }}
      data-testid={resolvedTestId}
      data-md-mode="rendered"
    >
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        components={components}
      >
        {trimmed}
      </ReactMarkdown>
    </div>
  );
});

export interface MarkdownFieldProps {
  value: string;
  onChange?: (next: string) => void;
  /** 失焦 / 结束编辑时触发（适合直接提交保存）。 */
  onCommit?: (next: string) => void;
  onBlur?: (e: FocusEvent<HTMLTextAreaElement>) => void;
  placeholder?: string;
  rows?: number;
  disabled?: boolean;
  compact?: boolean;
  /** 画布卡片内联态：点击与滚轮阻止冒泡给 React Flow，并保持紧凑边框。 */
  inlineCanvas?: boolean;
  className?: string;
  textareaClassName?: string;
  style?: CSSProperties;
  ariaLabel?: string;
  testId?: string;
  "data-testid"?: string;
}

export function MarkdownField({
  value,
  onChange,
  onCommit,
  onBlur,
  placeholder,
  rows = 4,
  disabled = false,
  compact = false,
  inlineCanvas = false,
  className,
  textareaClassName,
  style,
  ariaLabel,
  testId,
  "data-testid": dataTestId,
}: MarkdownFieldProps) {
  const [locale] = useLocale();
  const resolvedPlaceholder =
    placeholder ??
    pickLocale(
      locale,
      "点击输入内容（支持 Markdown，编辑结束后自动渲染）",
      "Click to enter content (Markdown supported; renders automatically on blur)",
    );
  const [editing, setEditing] = useState(false);
  const [local, setLocal] = useState(value);
  const composingRef = useRef(false);
  const lastCommittedRef = useRef(value);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const resolvedTestId = dataTestId ?? testId;

  useEffect(() => {
    if (!editing && !composingRef.current) {
      setLocal(value);
      lastCommittedRef.current = value;
    }
  }, [value, editing]);

  useEffect(() => {
    if (!editing) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    // 将光标放到末尾，便于继续补充内容
    const len = el.value.length;
    try {
      el.setSelectionRange(len, len);
    } catch (err) {
      console.debug("[markdown-field] setSelectionRange unsupported:", err);
    }
  }, [editing]);

  const enterEdit = (e?: MouseEvent | KeyboardEvent): void => {
    if (disabled) return;
    if (e && "target" in e && e.target instanceof HTMLElement && e.target.closest("a")) {
      return;
    }
    if (inlineCanvas && e) {
      e.stopPropagation();
    }
    setLocal(value);
    lastCommittedRef.current = value;
    setEditing(true);
  };

  const commitValue = (candidate: string): void => {
    if (onCommit && candidate !== lastCommittedRef.current) {
      lastCommittedRef.current = candidate;
      onCommit(candidate);
    }
  };

  if (editing && !disabled) {
    return (
      <div
        className={`calcite-md-editor-wrap${compact ? " compact" : ""}${inlineCanvas ? " nodrag nowheel inline-canvas" : ""}${className ? ` ${className}` : ""}`}
        style={{
          background: "var(--surface-1)",
          borderColor: "var(--theme-accent, #D9A400)",
          color: "var(--text-1)",
          ...style,
        }}
        data-md-mode="editing"
        onMouseDown={inlineCanvas ? (e) => e.stopPropagation() : undefined}
        onClick={inlineCanvas ? (e) => e.stopPropagation() : undefined}
      >
        <div
          className="calcite-md-editor-bar"
          aria-hidden="true"
          style={{
            background: "var(--surface-2)",
            borderBottomColor: "var(--border)",
            color: "var(--text-2)",
          }}
        >
          <span>{pickLocale(locale, "Markdown 原文", "Markdown Source")}</span>
          <span>{pickLocale(locale, "点空白处自动渲染", "Click outside to render")}</span>
        </div>
        <textarea
          ref={textareaRef}
          data-testid={resolvedTestId}
          aria-label={ariaLabel}
          className={`calcite-md-textarea${inlineCanvas ? " nodrag nowheel" : ""}${textareaClassName ? ` ${textareaClassName}` : ""}`}
          style={{ background: "var(--surface-1)", color: "var(--text-1)" }}
          rows={rows}
          value={local}
          placeholder={resolvedPlaceholder}
          onMouseDown={inlineCanvas ? (e) => e.stopPropagation() : undefined}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            const next = e.currentTarget.value;
            setLocal(next);
            onChange?.(next);
          }}
          onChange={(e) => {
            const next = e.target.value;
            setLocal(next);
            if (!composingRef.current) {
              onChange?.(next);
            }
          }}
          onKeyDown={(e) => {
            if (inlineCanvas) e.stopPropagation();
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !composingRef.current) {
              e.preventDefault();
              e.currentTarget.blur();
            } else if (e.key === "Escape" && !composingRef.current) {
              e.stopPropagation();
              e.currentTarget.blur();
            }
          }}
          onBlur={(e) => {
            const finalVal = e.currentTarget.value;
            if (!composingRef.current) {
              if (finalVal !== value) onChange?.(finalVal);
              commitValue(finalVal);
              setEditing(false);
            }
            onBlur?.(e);
          }}
        />
      </div>
    );
  }

  return (
    <div
      role="textbox"
      aria-multiline="true"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      tabIndex={disabled ? -1 : 0}
      data-testid={resolvedTestId}
      data-md-mode="rendered"
      className={`calcite-md-field${compact ? " compact" : ""}${inlineCanvas ? " nodrag nowheel inline-canvas" : ""}${disabled ? " is-disabled" : ""}${!local.trim() ? " is-empty" : ""}${className ? ` ${className}` : ""}`}
      style={{
        background: inlineCanvas
          ? "var(--node-preview-bg, var(--surface-2))"
          : disabled
            ? "var(--surface-2)"
            : "var(--surface-1)",
        borderColor: "var(--border)",
        color: "var(--text-1)",
        ...style,
      }}
      onMouseDown={inlineCanvas ? (e) => e.stopPropagation() : undefined}
      onClick={(e) => enterEdit(e)}
      onKeyDown={(e) => {
        if (disabled) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          enterEdit(e);
        }
      }}
      title={disabled ? undefined : pickLocale(locale, "点击编辑 Markdown 原文", "Click to edit Markdown source")}
    >
      {!disabled && (
        <span
          className="calcite-md-edit-hint"
          aria-hidden="true"
          style={{
            background: "var(--surface-1)",
            borderColor: "var(--border-strong)",
            color: "var(--text-2)",
          }}
        >
          <UiIcon name="edit" size={10} /> {pickLocale(locale, "编辑", "Edit")}
        </span>
      )}
      <MarkdownView content={local} emptyText={resolvedPlaceholder} compact={compact} />
    </div>
  );
}
