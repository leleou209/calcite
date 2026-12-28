/**
 * U05/U02 workspace project strip, onboarding checklist & empty workspace pages.
 * Extracted from legacy `components/Pages.tsx` (Stage 4C).
 */
import { useEffect, useRef, useState } from "react";
import { activeProjectOf, countLoadedModels, shouldShowOnboarding } from "../../api/transport.ts";
import { dispatchOpenQuickConnect } from "../models/quick-connect-helpers.ts";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, t, useLocale } from "../../lib/i18n.ts";
import type { PageProps } from "../runs/run-labels.ts";
import { ASSISTANT_LOOP_TEMPLATE, createAssistantLoopGraph } from "./graph-bundle-actions.ts";

export { ASSISTANT_LOOP_TEMPLATE };

const ONBOARDING_DISMISSED_KEY = "calcite.onboarding.dismissed";

export function readOnboardingDismissed(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(ONBOARDING_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function dismissOnboarding(): void {
  try {
    localStorage.setItem(ONBOARDING_DISMISSED_KEY, "1");
  } catch (err) {
    console.debug("[onboarding] persist dismissed flag failed:", err);
  }
}

function isQuickStartGuideOpen(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem("calcite.quickstart.open") === "1";
  } catch {
    return false;
  }
}

/**
 * W6-6：图库 / 空态页顶部的项目工作区条——
 * 永远展示「真实本地目录 + 已载入可用模型数」，并提供切项目与新手导览入口。
 */
export function ProjectStrip(props: PageProps) {
  const [locale] = useLocale();
  const active = activeProjectOf(props.project);
  const loaded = countLoadedModels(props.server.models);
  return (
    <section
      data-testid="project-strip"
      className="project-strip-card"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        flexWrap: "wrap",
        border: "1px solid var(--border)",
        borderTop: "2px solid var(--text-1)",
        borderRadius: 12,
        background: "var(--surface-1)",
        color: "var(--text-1)",
        padding: "10px 14px",
        marginBottom: 14,
        minWidth: 0,
      }}
    >
      <div style={{ display: "grid", gap: 2, minWidth: 0, flex: "1 1 280px" }}>
        <span className="eyebrow">{t("graphs.projectDirEyebrow", locale)}</span>
        <b style={{ fontSize: 13, display: "inline-flex", alignItems: "center", gap: 6 }}>
          <UiIcon name="folder" size={13} /> {active?.name ?? t("graphs.noProject", locale)}
        </b>
        <span
          className="mono"
          data-testid="project-strip-path"
          style={{ fontSize: 11, wordBreak: "break-all", color: "var(--text-2)" }}
        >
          {props.project?.activeWorkspaceDir || t("graphs.noWorkspacePath", locale)}
        </span>
      </div>
      <span
        data-testid="project-strip-models"
        className={`project-strip-models-pill ${loaded > 0 ? "is-ready" : "is-pending"}`}
      >
        {loaded > 0 ? (
          <>
            <UiIcon name="check" size={10} />
            {locale === "zh-CN" ? `已载入可用模型 ${loaded} 个` : `${loaded} Loaded Model${loaded === 1 ? "" : "s"}`}
          </>
        ) : (
          t("graphs.modelsPending", locale)
        )}
      </span>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {loaded === 0 && (
          <button
            type="button"
            className="btn small primary"
            data-testid="project-strip-quick-connect-btn"
            onClick={() => dispatchOpenQuickConnect({ mode: "deepseek" })}
          >
            <UiIcon name="zap" size={11} /> {pickLocale(locale, "15秒快配 DeepSeek", "15s Quick Connect")}
          </button>
        )}
        <button
          type="button"
          className="btn small"
          data-testid="project-strip-switch"
          onClick={() => props.onOpenProject?.("workspace")}
        >
          {t("graphs.switchProject", locale)}
        </button>
        <button
          type="button"
          className="btn small"
          data-testid="project-strip-guide"
          onClick={() => props.onOpenGuide?.()}
        >
          <UiIcon name="help" size={11} /> {t("graphs.openGuide", locale)}
        </button>
      </div>
    </section>
  );
}

export function OnboardingChecklist(props: {
  pageProps: PageProps;
  dismissed: boolean;
  onDismiss: () => void;
  creating: boolean;
  onCreateMultiLoop: () => void;
  hidden?: boolean;
}) {
  const { pageProps, dismissed, onDismiss, creating, onCreateMultiLoop, hidden } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const { server } = pageProps;
  const hasGraphs = server.workspaceGraphs.length > 0;
  const userToggledRef = useRef(false);
  const [expanded, setExpanded] = useState<boolean>(() => !hasGraphs);

  useEffect(() => {
    if (!userToggledRef.current) {
      setExpanded(!hasGraphs);
    }
  }, [hasGraphs]);

  const configuredProviders = server.providers.filter((provider) => provider.configured).length;
  const showOnboarding =
    !hidden &&
    !isQuickStartGuideOpen() &&
    shouldShowOnboarding({
      mode: server.connection.mode,
      configuredProviders,
      dismissed,
    });
  if (!showOnboarding) return null;

  if (!expanded) {
    return (
      <section className="paper-panel onboarding-collapsed-bar" data-testid="onboarding-checklist">
        <button
          type="button"
          className="btn tiny ghost"
          data-testid="onboarding-expand-toggle"
          aria-expanded={false}
          onClick={() => {
            userToggledRef.current = true;
            setExpanded(true);
          }}
          style={{ border: "none", padding: "2px 6px", fontWeight: 600 }}
        >
          <UiIcon name="chevron-right" size={10} /> {L("新手 3 步上手 · 展开", "3-Step Quick Guide · Expand")}
        </button>
        <button className="btn tiny ghost" data-testid="onboarding-dismiss" onClick={onDismiss}>
          {L("关闭引导", "Dismiss")}
        </button>
      </section>
    );
  }

  return (
    <section
      className="paper-panel"
      data-testid="onboarding-checklist"
      style={{ display: "grid", gap: 10, marginBottom: 12, minWidth: 0 }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <span className="eyebrow">{L("新手 3 步上手", "3-Step Quick Start")}</span>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            className="btn tiny ghost"
            data-testid="onboarding-expand-toggle"
            aria-expanded={true}
            onClick={() => {
              userToggledRef.current = true;
              setExpanded(false);
            }}
          >
            <UiIcon name="chevron-down" size={10} /> {L("收起", "Collapse")}
          </button>
          <button className="btn tiny ghost" data-testid="onboarding-dismiss" onClick={onDismiss}>
            {L("关闭引导", "Dismiss")}
          </button>
        </div>
      </div>
      <ol className="checklist" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 6 }}>
        <li>
          <button
            className="btn tiny"
            data-testid="onboarding-step-provider"
            onClick={() => pageProps.interactionStore.setSection("settings")}
          >
            {L("① 前往设置配置模型", "① Configure a Model in Settings")}
          </button>{" "}
          <span className="hint">
            {L("密钥仅保存在本机，不会上传，界面只显示脱敏状态。", "API keys stay strictly local on your machine and are never uploaded.")}
          </span>
        </li>
        <li>
          <button
            className="btn tiny"
            data-testid="onboarding-step-template"
            disabled={creating}
            onClick={onCreateMultiLoop}
          >
            {L("② 新建多循环开发模板", "② Create Multi-Loop Dev Template")}
          </button>{" "}
          <span className="hint">
            {creating
              ? L("创建中…", "Creating…")
              : L("5 个步骤 + 打回自动重做，开箱即用。", "5 steps with automatic reject-and-retry loops, ready to run.")}
          </span>
        </li>
        <li>
          <button
            className="btn tiny"
            data-testid="onboarding-step-run"
            onClick={() => pageProps.interactionStore.setSection("run", "launch")}
          >
            {L("③ 点击运行体验多循环", "③ Click Run to Try the Loop")}
          </button>{" "}
          <span className="hint">
            {L("每个步骤的耗时、轮次与操作进度都会实时显示在画布上。", "Step duration, iteration count, and live progress stream directly on the canvas.")}
          </span>
        </li>
      </ol>
    </section>
  );
}

export function EmptyWorkspace(props: {
  pageProps?: PageProps;
  onNew: () => void;
  onTemplate: () => void;
}) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [dismissed, setDismissed] = useState(readOnboardingDismissed);
  const [assistantCreating, setAssistantCreating] = useState(false);
  const prefabCount = props.pageProps ? Object.keys(props.pageProps.server.prefabs).length : 0;
  const createAssistant = async (): Promise<void> => {
    const pageProps = props.pageProps;
    if (!pageProps) return;
    setAssistantCreating(true);
    try {
      await createAssistantLoopGraph(pageProps);
      pageProps.interactionStore.notify(
        L("需求助手闭环产线已保存到项目，运行后会在画布中就地提问", "Spec Assistant pipeline saved — it will ask clarifying questions inline when run"),
        "success",
      );
    } catch (err) {
      pageProps.interactionStore.notify(L(`产线创建失败：${(err as Error).message}`, `Failed to create pipeline: ${(err as Error).message}`), "error");
    } finally {
      setAssistantCreating(false);
    }
  };
  return (
    <div className="page empty-workspace">
      <header className="page-head hub-page-head">
        <div>
          <h1>{L("从一条新产线开始", "Start with a Pipeline")}</h1>
          <p>
            {L(
              "当前项目还没有产线。新建一条空白产线，或直接选用示例模板，所有修改都会自动保存文件。",
              "No pipelines in this project yet. Start from a blank pipeline or pick a starter template — edits save automatically.",
            )}
          </p>
        </div>
      </header>
      {props.pageProps && <ProjectStrip {...props.pageProps} />}
      {props.pageProps && (
        <OnboardingChecklist
          pageProps={props.pageProps}
          dismissed={dismissed}
          onDismiss={() => {
            setDismissed(true);
            dismissOnboarding();
          }}
          creating={false}
          onCreateMultiLoop={props.onTemplate}
        />
      )}
      <div className="empty-choices">
        <button className="empty-card" onClick={props.onNew}>
          <h2>{L("空白产线", "Blank Pipeline")}</h2>
          <p>
            {L(
              `从空画布开始，拖入 ${prefabCount > 0 ? `${prefabCount} 个` : ""}内置角色步骤，自由连线并自动保存文件。`,
              `Start from an empty canvas, drag from ${prefabCount > 0 ? `${prefabCount} ` : ""}built-in prefabs, wire steps, and auto-save.`,
            )}
          </p>
          <b>
            <UiIcon name="chevron-right" size={11} /> {L("开始新建", "Create Blank")}
          </b>
        </button>
        <button className="empty-card" data-testid="empty-template-btn" onClick={props.onTemplate}>
          <h2>{L("多循环工程示例", "Multi-Loop Dev Example")}</h2>
          <p>{L("任务 → 规划 → 编码 → 质检（打回自动重做）→ 交付产物，保存为可编辑产线。", "Task → Plan → Code → Verify (auto-retry on reject) → Deliver, saved as an editable pipeline.")}</p>
          <b>
            <UiIcon name="chevron-right" size={11} /> {L("使用工程示例", "Use Dev Example")}
          </b>
        </button>
        <button
          className="empty-card"
          data-testid="empty-assistant-template-btn"
          disabled={assistantCreating || !props.pageProps}
          onClick={() => void createAssistant()}
        >
          <h2>{L("需求助手闭环", "Spec Assistant Loop")}</h2>
          <p>{L("需求访谈就地提问 → 规划 → 编码 → 质检回流 → 交付，自带人机协作。", "Inline spec interview → Plan → Code → Verify loop → Deliver, with built-in human collaboration.")}</p>
          <b>
            <UiIcon name="chevron-right" size={11} /> {assistantCreating ? L("创建中…", "Creating…") : L("使用需求助手示例", "Use Spec Assistant")}
          </b>
        </button>
      </div>
    </div>
  );
}
