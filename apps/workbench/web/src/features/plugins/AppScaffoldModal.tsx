/**
 * Stage K2 · Self-Authored Calcite App Scaffold Modal (`POST /api/apps/scaffold`).
 * Zero native dropdown controls, zero bare hex, zero emojis, full zh-CN / en-US closure.
 */
import { useEffect, useState, type FormEvent } from "react";
import { UiIcon, type UiIconName } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import {
  localizeAppApiError,
  normalizeAppUiEntry,
  normalizeBaseUrl,
} from "./plugin-manager-helpers.ts";

export type CalciteAppScaffoldTemplate =
  | "surface-panel"
  | "document-viewer"
  | "theme-pack"
  | "external-agent";

export interface AppScaffoldCreatedResult {
  appId: string;
  name: string;
  dir?: string;
  entryUiPath?: string;
}

export interface AppScaffoldModalProps {
  open: boolean;
  baseUrl: string;
  authToken?: string;
  onClose: () => void;
  onCreated: (created: AppScaffoldCreatedResult) => void;
  onOpenCustomApp?: (app: { id: string; name: string; entryUiPath?: string }) => void;
  onNotify?: (message: string, tone?: "info" | "success" | "warn" | "error") => void;
}

interface TemplateOption {
  id: CalciteAppScaffoldTemplate;
  icon: UiIconName;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}

const TEMPLATE_OPTIONS: readonly TemplateOption[] = [
  {
    id: "surface-panel",
    icon: "layout",
    labelZh: "工作台面板",
    labelEn: "Surface Panel",
    descZh: "可自由停靠的独立 HTML/JS 交互面板",
    descEn: "Dockable interactive HTML/JS workbench panel",
  },
  {
    id: "document-viewer",
    icon: "code",
    labelZh: "文档预览器",
    labelEn: "Document Viewer",
    descZh: "按扩展名接管特定文件类型的预览/编辑",
    descEn: "Custom preview/editor bound to file extensions",
  },
  {
    id: "theme-pack",
    icon: "layers",
    labelZh: "原生主题包",
    labelEn: "Theme Pack",
    descZh: "声明方解石明暗语义色槽与画布质感",
    descEn: "Custom Calcite light/dark semantic token skin",
  },
  {
    id: "external-agent",
    icon: "sparkles",
    labelZh: "外部 Agent",
    labelEn: "External Agent",
    descZh: "接入本地 CLI 编程 Agent 与画布节点预制件",
    descEn: "Register a local CLI agent runtime & node prefab",
  },
];

const APP_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}$/;

function slugifyAppId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function parseCsvTokens(raw: string): string[] {
  return raw
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function AppScaffoldModal({
  open,
  baseUrl,
  authToken,
  onClose,
  onCreated,
  onOpenCustomApp,
  onNotify,
}: AppScaffoldModalProps) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const [template, setTemplate] = useState<CalciteAppScaffoldTemplate>("surface-panel");
  const [name, setName] = useState("");
  const [appId, setAppId] = useState("");
  const [idEditedManually, setIdEditedManually] = useState(false);
  const [description, setDescription] = useState("");
  const [scope, setScope] = useState<"workspace" | "user">("workspace");
  const [extensionsText, setExtensionsText] = useState(".storyboard.json");
  const [requiresMcpText, setRequiresMcpText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<AppScaffoldCreatedResult | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (open) {
      setError(null);
      setCreated(null);
    }
  }, [open]);

  if (!open) return null;

  const handleNameChange = (nextName: string): void => {
    setName(nextName);
    if (!idEditedManually) {
      const slug = slugifyAppId(nextName);
      if (slug) setAppId(slug);
    }
    if (error) setError(null);
  };

  const handleSubmit = async (ev: FormEvent): Promise<void> => {
    ev.preventDefault();
    const cleanId = appId.trim().toLowerCase();
    const cleanName = name.trim();
    if (!cleanName) {
      setError(L("请填写应用显示名称", "Enter an app display name"));
      return;
    }
    if (!APP_ID_PATTERN.test(cleanId)) {
      setError(
        L(
          "应用 ID 须为 2–49 位小写字母、数字或连字符（如 my-storyboard-app）",
          "App ID must be 2–49 lowercase letters, digits, or hyphens (e.g. my-storyboard-app)",
        ),
      );
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (authToken?.trim()) headers.Authorization = `Bearer ${authToken.trim()}`;
      const requiresMcp = parseCsvTokens(requiresMcpText);
      const extensions =
        template === "document-viewer"
          ? parseCsvTokens(extensionsText).map((ext) => (ext.startsWith(".") ? ext : `.${ext}`))
          : undefined;
      const res = await fetch(`${normalizeBaseUrl(baseUrl)}/api/apps/scaffold`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: cleanId,
          name: cleanName,
          ...(description.trim() ? { description: description.trim() } : {}),
          scope,
          template,
          ...(extensions && extensions.length > 0 ? { extensions } : {}),
          ...(requiresMcp.length > 0 ? { requiresMcp } : {}),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        appId?: string;
        dir?: string;
        entryUiPath?: string;
        error?: string;
      };
      if (!res.ok || body.ok === false) {
        throw new Error(localizeAppApiError(body.error || `HTTP ${res.status}`, locale));
      }
      const normalizedEntry = body.entryUiPath ? normalizeAppUiEntry(body.entryUiPath) : undefined;
      const result: AppScaffoldCreatedResult = {
        appId: body.appId || cleanId,
        name: cleanName,
        dir: body.dir,
        entryUiPath: normalizedEntry,
      };
      setCreated(result);
      onCreated(result);
      onNotify?.(
        L(`已创建自制应用「${cleanName}」(${result.appId})`, `Created custom app "${cleanName}" (${result.appId})`),
        "success",
      );
    } catch (err) {
      setError(
        L(
          `创建自制应用失败：${(err as Error).message}`,
          `Failed to scaffold app: ${(err as Error).message}`,
        ),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const resetAndClose = (): void => {
    setName("");
    setAppId("");
    setIdEditedManually(false);
    setDescription("");
    setRequiresMcpText("");
    setCreated(null);
    setError(null);
    onClose();
  };

  return (
    <div
      className="app-scaffold-backdrop"
      role="presentation"
      onMouseDown={(ev) => {
        if (ev.target === ev.currentTarget) resetAndClose();
      }}
    >
      <div
        className="app-scaffold-dialog paper-panel"
        role="dialog"
        aria-modal="true"
        aria-label={L("创建自制方解石应用", "Create Custom Calcite App")}
        data-testid="app-scaffold-modal"
      >
        <div className="app-scaffold-head">
          <div>
            <span className="eyebrow">{L("CALCITE APP STUDIO · SPEC V2", "CALCITE APP STUDIO · SPEC V2")}</span>
            <h3>{L("创建自制方解石应用", "Scaffold Self-Authored Calcite App")}</h3>
          </div>
          <button
            type="button"
            className="btn tiny ghost"
            data-testid="app-scaffold-close-btn"
            onClick={resetAndClose}
          >
            {L("关闭", "Close")}
          </button>
        </div>

        {created ? (
          <div className="app-scaffold-success" data-testid="app-scaffold-success">
            <div className="plugin-inline-notice">
              <strong>{L(`应用「${created.name}」脚手架已生成`, `Scaffolded "${created.name}"`)}</strong>
              <div className="mono subtle" style={{ marginTop: 4 }}>
                ID: {created.appId}
              </div>
              {created.dir ? (
                <div className="mono subtle" style={{ marginTop: 2 }}>
                  {L("目录：", "Dir: ")}
                  {created.dir}
                </div>
              ) : null}
              {created.entryUiPath ? (
                <div className="mono subtle" style={{ marginTop: 2 }}>
                  {L("界面入口：", "UI Entry: ")}
                  {created.entryUiPath}
                </div>
              ) : null}
            </div>
            <div className="app-scaffold-footer">
              {onOpenCustomApp && (created.entryUiPath || template === "surface-panel" || template === "document-viewer") ? (
                <button
                  type="button"
                  className="btn small primary"
                  data-testid="app-scaffold-open-now-btn"
                  onClick={() => {
                    onOpenCustomApp({
                      id: created.appId,
                      name: created.name,
                      entryUiPath: normalizeAppUiEntry(created.entryUiPath),
                    });
                    resetAndClose();
                  }}
                >
                  <UiIcon name="layout" size={12} />
                  <span>{L("立即打开面板", "Open Panel Now")}</span>
                </button>
              ) : null}
              <button type="button" className="btn small" onClick={resetAndClose}>
                {L("完成", "Done")}
              </button>
            </div>
          </div>
        ) : (
          <form className="app-scaffold-form" onSubmit={(ev) => void handleSubmit(ev)}>
            <div className="app-scaffold-section">
              <span className="app-scaffold-label">{L("应用模板", "App Template")}</span>
              <div className="app-scaffold-templates" role="group" aria-label={L("应用模板", "App Template")}>
                {TEMPLATE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    data-testid={`app-scaffold-template-${opt.id}`}
                    aria-pressed={template === opt.id}
                    className={`app-scaffold-tpl-card ${template === opt.id ? "is-active" : ""}`}
                    onClick={() => setTemplate(opt.id)}
                  >
                    <div className="app-scaffold-tpl-top">
                      <UiIcon name={opt.icon} size={13} />
                      <strong>{L(opt.labelZh, opt.labelEn)}</strong>
                    </div>
                    <span className="hint">{L(opt.descZh, opt.descEn)}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="app-scaffold-grid">
              <label className="app-scaffold-field">
                <span>{L("应用名称", "Display Name")}</span>
                <input
                  className="input"
                  data-testid="app-scaffold-name"
                  value={name}
                  onChange={(ev) => handleNameChange(ev.target.value)}
                  placeholder={L("例如：分镜审阅台", "e.g. Storyboard Review")}
                />
              </label>
              <label className="app-scaffold-field">
                <span>{L("应用 ID（小写字母/数字/连字符）", "App ID (lowercase slug)")}</span>
                <input
                  className="input mono"
                  data-testid="app-scaffold-id"
                  value={appId}
                  onChange={(ev) => {
                    setIdEditedManually(true);
                    setAppId(ev.target.value);
                    if (error) setError(null);
                  }}
                  placeholder="storyboard-review"
                />
              </label>
            </div>

            <label className="app-scaffold-field">
              <span>{L("简介（可选）", "Description (optional)")}</span>
              <input
                className="input"
                data-testid="app-scaffold-description"
                value={description}
                onChange={(ev) => setDescription(ev.target.value)}
                placeholder={L("描述该自制应用的用途与工作流衔接方式", "Describe what this custom app does")}
              />
            </label>

            <div className="app-scaffold-grid">
              <div className="app-scaffold-field">
                <span>{L("安装位置", "Install Scope")}</span>
                <div className="app-center-filter-pills" role="group" aria-label={L("安装位置", "Install Scope")}>
                  <button
                    type="button"
                    data-testid="app-scaffold-scope-workspace"
                    aria-pressed={scope === "workspace"}
                    className={`app-center-filter-btn ${scope === "workspace" ? "is-active" : ""}`}
                    onClick={() => setScope("workspace")}
                  >
                    {L("工作区 .calcite/apps", "Workspace .calcite/apps")}
                  </button>
                  <button
                    type="button"
                    data-testid="app-scaffold-scope-user"
                    aria-pressed={scope === "user"}
                    className={`app-center-filter-btn ${scope === "user" ? "is-active" : ""}`}
                    onClick={() => setScope("user")}
                  >
                    {L("个人 ~/.calcite/apps", "User ~/.calcite/apps")}
                  </button>
                </div>
              </div>

              <label className="app-scaffold-field">
                <span>{L("依赖 MCP（可选，逗号分隔）", "Requires MCP (optional, comma-separated)")}</span>
                <input
                  className="input mono"
                  data-testid="app-scaffold-requires-mcp"
                  value={requiresMcpText}
                  onChange={(ev) => setRequiresMcpText(ev.target.value)}
                  placeholder="ffmpeg-mcp, git-mcp"
                />
              </label>
            </div>

            {template === "document-viewer" ? (
              <label className="app-scaffold-field">
                <span>{L("接管文件扩展名（逗号分隔）", "Bound File Extensions (comma-separated)")}</span>
                <input
                  className="input mono"
                  data-testid="app-scaffold-extensions"
                  value={extensionsText}
                  onChange={(ev) => setExtensionsText(ev.target.value)}
                  placeholder=".storyboard.json, .deck.md"
                />
              </label>
            ) : null}

            {error ? (
              <div className="plugin-inline-notice is-warn" data-testid="app-scaffold-error" role="alert">
                {error}
              </div>
            ) : null}

            <div className="app-scaffold-footer">
              <button type="button" className="btn small ghost" onClick={resetAndClose}>
                {L("取消", "Cancel")}
              </button>
              <button
                type="submit"
                className="btn small primary"
                data-testid="app-scaffold-submit-btn"
                disabled={submitting}
              >
                <UiIcon name="sparkles" size={12} />
                <span>{submitting ? L("正在生成…", "Creating…") : L("生成应用脚手架", "Create App Scaffold")}</span>
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
