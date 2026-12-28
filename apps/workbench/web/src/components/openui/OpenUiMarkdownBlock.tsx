/**
 * Wave 27 + Wave B1 · Markdown 与流式 ```openui 块混合渲染桥接组件。
 *
 * 升级能力：
 * - 行内 `path:line` / `path#Lline` 工作区路径自动识别为可点击芯片，一键跳到编辑器对应行；
 * - 围栏代码块自带悬浮头栏：语言标识 + 「复制」+ 「插入到编辑器光标」按钮；
 * - 无缝切分普通 Markdown 与 OpenUI 交互面板。
 */
import { useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { extractOpenUiSegments, type UiActionPayload } from "@calcite/openui";
import { UiIcon } from "../icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { dispatchOpenWorkspaceFile, parseWorkspaceFileRef } from "../../features/editor-kernels/editor-ai-events.ts";
export { parseWorkspaceFileRef };
import { editorBufferStore } from "../../features/workbench-dock/editor-buffer-store.ts";
import { CalciteOpenUiRenderer } from "./CalciteOpenUiRenderer.tsx";

export interface OpenUiMarkdownBlockProps {
  text: string;
  streaming?: boolean;
  onAction?: (payload: UiActionPayload) => void;
}

function ChatCodeBlock({ code, language }: { code: string; language: string }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);
  const [copied, setCopied] = useState(false);
  const [inserted, setInserted] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).then(
      () => { setCopied(true); window.setTimeout(() => setCopied(false), 1400); },
      () => undefined,
    );
  };

  const handleInsert = () => {
    const ok = editorBufferStore.dispatchInsertText({ text: code });
    if (ok) {
      setInserted(true);
      window.setTimeout(() => setInserted(false), 1500);
    } else {
      handleCopy();
    }
  };

  return (
    <div className="chat-code-card" data-testid="chat-code-card">
      <div className="chat-code-head">
        <span className="chat-code-lang mono">{language || "code"}</span>
        <div className="chat-code-actions">
          <button
            type="button"
            className="chat-code-btn"
            data-testid="chat-code-insert-btn"
            title={L("插入到当前打开的代码编辑器光标行", "Insert into active code editor at cursor")}
            onClick={handleInsert}
          >
            <UiIcon name={inserted ? "check" : "edit"} size={11} />
            <span>{inserted ? L("已插入", "Inserted") : L("插入编辑器", "Insert")}</span>
          </button>
          <button
            type="button"
            className="chat-code-btn"
            data-testid="chat-code-copy-btn"
            onClick={handleCopy}
          >
            <UiIcon name={copied ? "check" : "copy"} size={11} />
            <span>{copied ? L("已复制", "Copied") : L("复制", "Copy")}</span>
          </button>
        </div>
      </div>
      <pre className="chat-code-pre mono"><code>{code}</code></pre>
    </div>
  );
}

function buildMarkdownComponents(): Components {
  return {
    pre({ children }: { children?: ReactNode }) {
      return <>{children}</>;
    },
    code({ className, children, ...rest }) {
      const rawText = String(children ?? "").replace(/\n$/, "");
      const langMatch = /language-([\w+-]+)/.exec(className ?? "");
      const isBlock = Boolean(langMatch) || rawText.includes("\n");
      if (isBlock) {
        return <ChatCodeBlock code={rawText} language={langMatch?.[1] ?? ""} />;
      }
      const ref = parseWorkspaceFileRef(rawText);
      if (ref) {
        return (
          <button
            type="button"
            className="chat-file-ref-btn mono"
            data-testid="chat-file-ref-link"
            title={`${ref.path}${ref.line ? `:${ref.line}` : ""}`}
            onClick={() => dispatchOpenWorkspaceFile({ path: ref.path, ...(ref.line ? { line: ref.line } : {}) })}
          >
            <UiIcon name="file-text" size={10} />
            <span>{rawText}</span>
          </button>
        );
      }
      return <code className={className} {...rest}>{children}</code>;
    },
  };
}

const MD_COMPONENTS = buildMarkdownComponents();

export function OpenUiMarkdownBlock(props: OpenUiMarkdownBlockProps) {
  const { text, streaming = false, onAction } = props;
  if (!text.includes("```openui")) {
    return <ReactMarkdown remarkPlugins={[remarkGfm]} components={MD_COMPONENTS}>{text}</ReactMarkdown>;
  }

  const segments = extractOpenUiSegments(text);
  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.kind === "markdown") {
          return <ReactMarkdown key={`md_${idx}`} remarkPlugins={[remarkGfm]} components={MD_COMPONENTS}>{seg.text}</ReactMarkdown>;
        }
        return (
          <div key={`ui_${idx}`} style={{ margin: "8px 0" }}>
            <CalciteOpenUiRenderer
              artifact={{ format: "openui-v1", dsl: seg.dsl }}
              streaming={streaming || !seg.closed}
              onAction={onAction}
              fallback={
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={MD_COMPONENTS}>{`\`\`\`openui\n${seg.dsl}\n\`\`\``}</ReactMarkdown>
              }
            />
          </div>
        );
      })}
    </>
  );
}
