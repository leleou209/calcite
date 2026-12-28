/**
 * Extracted environment.md tab panel for `ProjectModal` (`AG-06` split).
 */
import { useCallback, useEffect, useState, type CSSProperties } from "react";
import type {
  ContextFileResult,
  ContextWriteResult,
  DaemonTransport,
  ProjectSummary,
} from "../api/transport.ts";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import { errorText } from "../features/resources/resource-tree-state.ts";
import type { useConfirmDialog } from "./ConfirmAction.tsx";

/** 「填充示例模板」使用的中文环境说明（技术栈 / 运行命令 / 编码规范）。 */
export const ENVIRONMENT_MD_TEMPLATE = [
  "# 项目环境说明",
  "",
  "> 整个项目下所有产线与 AI 助手都会共享这份环境说明。",
  "",
  "## 技术栈",
  "- TypeScript 5.9 / Node 22",
  "",
  "## 运行命令",
  "- `pnpm typecheck`",
  "- `pnpm test`",
  "",
  "## 编码规范",
  "- 严格类型，禁止 `any`；公开函数必须有测试；提交前必须全绿。",
  "",
  "## 目录约定",
  "- `src/` 源码；`tests/` 自动化测试；产物写入 `.calcite/`。",
].join("\n");

const panelStyle: CSSProperties = {
  border: "1px solid var(--border)",
  borderRadius: 14,
  background: "var(--surface-2)",
  padding: "14px 16px",
  display: "grid",
  gap: 10,
  minWidth: 0,
};

const monoStyle: CSSProperties = {
  fontFamily: "var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
  fontSize: 12,
  wordBreak: "break-all",
  color: "var(--text-1)",
};

const rowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  flexWrap: "wrap",
};

function isMethodNotFound(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; domainCode?: unknown };
  return e.code === -32601 || e.domainCode === "METHOD_NOT_FOUND";
}

export interface ProjectEnvironmentTabProps {
  transport: DaemonTransport;
  activeProject: ProjectSummary | null;
  activeProjectId: string;
  locale: LocaleId;
  confirm: ReturnType<typeof useConfirmDialog>;
  onCloseModal?: () => void;
  onNotify?: (text: string, tone?: "info" | "success" | "warn" | "error") => void;
}

export function ProjectEnvironmentTab({
  transport,
  activeProject,
  activeProjectId,
  locale,
  confirm,
  onCloseModal,
  onNotify,
}: ProjectEnvironmentTabProps) {
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const [envContent, setEnvContent] = useState("");
  const [envPath, setEnvPath] = useState("");
  const [envExists, setEnvExists] = useState(false);
  const [envUpdatedAt, setEnvUpdatedAt] = useState<number | null>(null);
  const [envLoading, setEnvLoading] = useState(false);
  const [envSaving, setEnvSaving] = useState(false);
  const [envNotice, setEnvNotice] = useState<string | null>(null);
  const [envUnsupported, setEnvUnsupported] = useState(false);

  const loadEnvironment = useCallback(async (): Promise<void> => {
    setEnvLoading(true);
    setEnvNotice(null);
    setEnvUnsupported(false);
    try {
      const result = await transport.rpc<ContextFileResult>("context.read", {
        scope: "project",
        file: "environment.md",
      });
      setEnvContent(result.content);
      setEnvPath(result.path);
      setEnvExists(result.exists);
      setEnvUpdatedAt(result.updatedAt);
    } catch (err) {
      if (isMethodNotFound(err)) {
        setEnvUnsupported(true);
        setEnvPath(activeProject?.path ? `${activeProject.path}/.calcite/environment.md` : ".calcite/environment.md");
        setEnvNotice(
          L(
            "当前 Daemon 尚未支持 Markdown 真源（context.read），请升级 Daemon 后重试。",
            "This Daemon version does not support context.read yet. Upgrade Daemon and try again.",
          ),
        );
      } else {
        setEnvNotice(L(`读取 environment.md 失败：${errorText(err)}`, `Failed to read environment.md: ${errorText(err)}`));
      }
    } finally {
      setEnvLoading(false);
    }
  }, [L, activeProject?.path, transport]);

  useEffect(() => {
    void loadEnvironment();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProjectId]);

  const saveEnvironment = async (): Promise<void> => {
    setEnvSaving(true);
    setEnvNotice(null);
    try {
      const result = await transport.rpc<ContextWriteResult>("context.write", {
        scope: "project",
        file: "environment.md",
        content: envContent,
      });
      setEnvUpdatedAt(result.updatedAt);
      setEnvExists(true);
      setEnvPath(result.path);
      setEnvNotice(
        L(
          "已保存 environment.md：该项目的所有产线与 AI 助手都会读取这份环境说明。",
          "Saved environment.md: shared by all workflows and AI Assistant in this project.",
        ),
      );
      onNotify?.(L("environment.md 已保存", "environment.md saved"), "success");
    } catch (err) {
      setEnvNotice(L(`保存失败：${errorText(err)}`, `Save failed: ${errorText(err)}`));
    } finally {
      setEnvSaving(false);
    }
  };

  return (
    <section style={panelStyle} data-testid="project-environment-panel">
      <div style={{ ...rowStyle, justifyContent: "space-between" }}>
        <span className="eyebrow">{L("SHARED CONTEXT · 项目共享环境说明", "SHARED CONTEXT · ENVIRONMENT DOC")}</span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn tiny"
            data-testid="project-env-open-monitor-btn"
            onClick={() => {
              window.dispatchEvent(new CustomEvent("calcite:open-desktop-env"));
              onCloseModal?.();
            }}
          >
            {L("打开执行环境监视中心", "Open Environment Monitor")}
          </button>
          <span style={{ fontSize: 11, color: "var(--text-2)" }}>
            {envExists ? L("已落盘", "Saved") : L("尚未创建", "Not created yet")}
            {envUpdatedAt ? ` · ${new Date(envUpdatedAt).toLocaleString()}` : ""}
          </span>
        </div>
      </div>
      <p style={{ margin: 0, fontSize: 11.5, color: "var(--text-2)", lineHeight: 1.6 }}>
        {locale === "en-US" ? (
          <>Shared context read by all workflows and AI Assistant in this project (tech stack, commands, conventions). Stored at <b>.calcite/environment.md</b> inside the project&apos;s <span className="mono">.calcite/</span> directory.</>
        ) : (
          <>整个项目下所有产线与 AI 助手都会共享这份环境说明，如技术栈、运行命令、编码规范。它是一份真实的 <b>.calcite/environment.md</b> 文件，位于当前项目的 <span className="mono">.calcite/</span> 目录下。</>
        )}
      </p>
      <div data-testid="project-environment-path" style={monoStyle}>
        {envPath || (activeProject?.path ? `${activeProject.path}/.calcite/environment.md` : ".calcite/environment.md")}
      </div>
      <textarea
        data-testid="project-environment-editor"
        value={envContent}
        disabled={envLoading || envUnsupported}
        onChange={(event) => setEnvContent(event.target.value)}
        rows={13}
        spellCheck={false}
        placeholder={
          envLoading
            ? L("正在读取 environment.md…", "Loading environment.md…")
            : L("用 Markdown 写清楚技术栈、运行命令与编码规范…", "Describe tech stack, commands, and coding conventions in Markdown…")
        }
        style={{
          width: "100%",
          minHeight: 220,
          border: "1px solid var(--border)",
          borderRadius: 10,
          background: "var(--surface-1)",
          color: "var(--text-1)",
          padding: 10,
          fontFamily: "var(--mono, ui-monospace, monospace)",
          fontSize: 12,
          lineHeight: 1.6,
          resize: "vertical",
        }}
      />
      <div style={{ ...rowStyle, justifyContent: "space-between" }}>
        <div style={rowStyle}>
          <button
            type="button"
            className="btn small"
            data-testid="project-environment-template"
            disabled={envUnsupported}
            onClick={() => {
              if (envContent.trim().length > 0) {
                confirm.ask({
                  title: L("覆盖当前环境说明？", "Overwrite Current Document?"),
                  message: L(
                    "当前编辑区已有内容，填充示例模板将替换现有文本（未点击保存前仍可通过「重新读取」恢复）。",
                    "The editor already has content. Inserting the sample template will replace it (you can Reload before saving).",
                  ),
                  confirmLabel: L("覆盖填充", "Overwrite"),
                  tone: "warn",
                  onConfirm: () => setEnvContent(ENVIRONMENT_MD_TEMPLATE),
                });
              } else {
                setEnvContent(ENVIRONMENT_MD_TEMPLATE);
              }
            }}
          >
            {L("填充示例模板", "Insert Template")}
          </button>
          <button
            type="button"
            className="btn small"
            data-testid="project-environment-reload"
            onClick={() => void loadEnvironment()}
          >
            {L("重新读取", "Reload")}
          </button>
        </div>
        <button
          type="button"
          className="btn primary"
          data-testid="project-environment-save"
          disabled={envSaving || envLoading || envUnsupported}
          onClick={() => void saveEnvironment()}
        >
          {envSaving ? L("保存中…", "Saving…") : L("保存 environment.md", "Save environment.md")}
        </button>
      </div>
      {envNotice && (
        <div
          role="status"
          data-testid="project-environment-notice"
          style={{
            fontSize: 11.5,
            color: envUnsupported ? "color-mix(in srgb, var(--warn-ink) 78%, var(--text-1))" : "var(--text-1)",
            background: "var(--surface-1)",
            border: "1px dashed var(--border)",
            borderRadius: 8,
            padding: "7px 10px",
          }}
        >
          {envNotice}
        </div>
      )}
    </section>
  );
}
