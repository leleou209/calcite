import { useState } from "react";
import { activeProjectOf } from "../../api/transport.ts";
import type { GraphTemplateId } from "../../types.ts";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { SCENARIO_STARTERS } from "../../features/graphs/scenario-templates.ts";
import { Modal, type ModalHostProps } from "./ModalFrame.tsx";

export function ConnectModal(props: ModalHostProps & { close: () => void }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [baseUrl, setBaseUrl] = useState(
    props.server.connection.baseUrl.startsWith("http")
      ? props.server.connection.baseUrl
      : "http://127.0.0.1:19420",
  );
  const [token, setToken] = useState(() => {
    try {
      const raw = localStorage.getItem("calcite.workbench.session") ?? sessionStorage.getItem("calcite.workbench.session");
      const saved = raw ? (JSON.parse(raw) as { connection?: { token?: string } }) : {};
      return saved.connection?.token ?? "";
    } catch {
      return "";
    }
  });
  const [busy, setBusy] = useState(false);
  const test = async (): Promise<void> => {
    setBusy(true);
    const ok = await props.onConnect(baseUrl.trim(), token.trim());
    setBusy(false);
    if (ok) props.close();
  };
  return (
    <Modal
      title={L("连接本地服务", "Connection")}
      subtitle={L("密钥保存在本机，不会上传；重启本地服务后无需重新填写。", "Credentials stay local and persist across daemon restarts.")}
      onClose={props.close}
      footer={
        <div className="row-actions">
          <button className="btn ghost" type="button" onClick={props.close}>{L("取消", "Cancel")}</button>
          <button className="btn primary" form="connect-form" type="submit" disabled={busy}>
            {busy ? L("连接中…", "Connecting…") : L("测试并连接", "Test & Connect")}
          </button>
        </div>
      }
    >
      <form id="connect-form" onSubmit={(e) => { e.preventDefault(); void test(); }}>
        <label className="field"><span>{L("本地服务地址", "Daemon URL")}</span><input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="http://127.0.0.1:19420" /></label>
        <label className="field"><span>{L("访问密钥", "Access Token")}</span><input value={token} onChange={(e) => setToken(e.target.value)} type="password" autoComplete="current-password" placeholder={L("输入本机访问密钥", "Enter local access token")} /></label>
        <p className="hint">{L("密钥保存在本机，不会上传，与模型配置一同在重启后自动保留。", "Token is stored locally only and preserved alongside model settings.")}</p>
      </form>
    </Modal>
  );
}

export interface NewGraphModalProps extends ModalHostProps {
  close: () => void;
  /** 向后兼容：父级可接管创建（仍按旧签名传 id / title，新增可选 template）。 */
  onCreate?: (id: string, title: string, template?: GraphTemplateId) => void | Promise<void>;
  initialTemplate?: GraphTemplateId;
}

interface GraphTemplateCard {
  id: GraphTemplateId;
  title: string;
  titleEn: string;
  summary: string;
  summaryEn: string;
  badges: string[];
  badgesEn: string[];
}

export const GRAPH_TEMPLATE_CARDS: GraphTemplateCard[] = [
  {
    id: "blank",
    title: "空白产线",
    titleEn: "Blank Pipeline",
    summary: "从空画布开始，拖入内置预制件自由连线。",
    summaryEn: "Start from an empty canvas and drag in built-in prefabs freely.",
    badges: ["自由搭建"],
    badgesEn: ["Freeform"],
  },
  ...SCENARIO_STARTERS.map((s) => ({
    id: s.templateId,
    title: s.titleZh,
    titleEn: s.titleEn,
    summary: s.summaryZh,
    summaryEn: s.summaryEn,
    badges: [...s.badgesZh],
    badgesEn: [...s.badgesEn],
  })),
  {
    id: "multi_loop_dev",
    title: "多循环开发闭环",
    titleEn: "Multi-Loop Dev Pipeline",
    summary: "任务 → 规划 → 编码 → 质检（打回自动重做）→ 交付，含验收标准与 3 轮循环上限。",
    summaryEn: "Task → Plan → Code → Verify (auto-retry on reject) → Deliver, with criteria and 3-round cap.",
    badges: ["5 个步骤", "打回自动重做"],
    badgesEn: ["5 Steps", "Auto-Retry Loop"],
  },
  {
    id: "parallel_review",
    title: "双路并行审阅",
    titleEn: "Parallel Dual Review",
    summary: "两条独立副本并行处理分支 → 全部完成后汇总质检 → 交付，用于验证并发提速。",
    summaryEn: "Two isolated branches run in parallel → merge & inspect → deliver for concurrent speedup.",
    badges: ["并行加速", "独立副本"],
    badgesEn: ["Parallel", "Isolated Worktrees"],
  },
  {
    id: "app_headless_flow",
    title: "无头应用操控流",
    titleEn: "Headless App Control Pipeline",
    summary: "查手册并后台感知应用 → 理解与安全决策 → CUA MCP 批处理执行与验真（适配微信/网易云/ZCode 等任意桌面软件）。",
    summaryEn: "Read app manual & observe via CUA MCP → understand & guard → headless execute & verify for any desktop app.",
    badges: ["CUA MCP", "知识库手册", "普适应用"],
    badgesEn: ["CUA MCP", "Vault Manuals", "Universal App"],
  },
  {
    id: "zero_agent_local_app",
    title: "零 Agent 本地应用",
    titleEn: "0-Agent Local Web App",
    summary: "工作终端启动本地服务 → 工作浏览器自动挂载独立窗口 → 停滞时冷重启回环，配跨运行持久黑板，零 LLM 即开即用。",
    summaryEn: "Work Terminal boots local server → Work Browser mounts standalone window → cold-restart return loop on stall, with persistent blackboard.",
    badges: ["零 Agent", "常驻应用", "持久状态"],
    badgesEn: ["0-Agent", "Live App", "Persistent State"],
  },
];

export const GRAPH_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const ILLEGAL_GRAPH_NAME_REGEX = /[\\/:*?"<>|\u0000-\u001f]/;

export function generateGraphIdFromName(name: string, shortSuffix?: string): string {
  const suffix = (shortSuffix ?? Date.now().toString(36))
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(-6) || "1";
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const candidate = slug ? `g-${slug}-${suffix}` : `g-${suffix}`;
  return candidate.slice(0, 64);
}

export function NewGraphModal(props: NewGraphModalProps) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const activeProject = activeProjectOf(props.project);
  const [autoSuffix] = useState(() => Date.now().toString(36));
  const [name, setName] = useState(() => pickLocale(locale, "新产线", "New Pipeline"));
  const [graphId, setGraphId] = useState(() =>
    generateGraphIdFromName(pickLocale(locale, "新产线", "New Pipeline"), autoSuffix),
  );
  const [idManuallyEdited, setIdManuallyEdited] = useState(false);
  const [advancedIdOpen, setAdvancedIdOpen] = useState(false);
  const [tags, setTags] = useState("engineering, draft");
  const [template, setTemplate] = useState<GraphTemplateId>(props.initialTemplate ?? "blank");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const handleNameChange = (nextName: string): void => {
    setName(nextName);
    if (!idManuallyEdited) {
      setGraphId(generateGraphIdFromName(nextName, autoSuffix));
    }
    if (error) setError(null);
  };
  const create = async (): Promise<void> => {
    if (submitting) return;
    const trimmedName = name.trim();
    const trimmedId = (idManuallyEdited ? graphId : generateGraphIdFromName(trimmedName, autoSuffix)).trim();
    if (!trimmedName) {
      setError(L("产线名称不能为空", "Pipeline name cannot be empty"));
      return;
    }
    if (ILLEGAL_GRAPH_NAME_REGEX.test(trimmedName)) {
      setError(
        L(
          '产线名称不能包含 / \\ : * ? " < > | 等非法字符',
          'Pipeline name cannot contain illegal characters: / \\ : * ? " < > |',
        ),
      );
      return;
    }
    if (trimmedName.length > 80) {
      setError(L("产线名称不能超过 80 个字符", "Pipeline name cannot exceed 80 characters"));
      return;
    }
    if (!trimmedId) {
      setAdvancedIdOpen(true);
      setError(L("产线标识不能为空", "Pipeline ID cannot be empty"));
      return;
    }
    if (!GRAPH_ID_REGEX.test(trimmedId)) {
      setAdvancedIdOpen(true);
      setError(L("产线标识仅支持字母、数字、短横线(-)和下划线(_)，且必须以字母或数字开头", "Pipeline ID may only contain letters, digits, hyphens (-), and underscores (_), starting with a letter or digit"));
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      if (props.onCreate) {
        await props.onCreate(trimmedId, trimmedName, template);
      } else {
        await props.transport.rpc("workspace.create_graph", {
          graphId: trimmedId,
          name: trimmedName,
          profileTags: tags.split(",").map((t) => t.trim()).filter(Boolean),
          ...(template !== "blank" ? { template } : {}),
        });
      }
      await props.onRefresh();
      props.onGraphChange(trimmedId);
      props.close();
    } catch (err) {
      setError((err as Error).message);
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setSubmitting(false);
    }
  };
  return (
    <Modal
      title={L("新建产线", "New Pipeline")}
      subtitle={
        activeProject
          ? L(`项目「${activeProject.name}」 / 新建产线`, `Project "${activeProject.name}" / New Pipeline`)
          : undefined
      }
      subtitleTitle={activeProject?.path}
      subtitleTestId={activeProject ? "new-graph-project-context" : undefined}
      onClose={props.close}
      footer={
        <>
          <button className="btn ghost" type="button" onClick={props.close}>{L("取消", "Cancel")}</button>
          <button className="btn primary" form="new-graph-form" type="submit" disabled={submitting}>
            {submitting ? L("创建中…", "Creating…") : L("创建", "Create")}
          </button>
        </>
      }
    >
      <form id="new-graph-form" onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <div className="template-cards" role="radiogroup" aria-label={L("产线模板", "Pipeline Templates")} style={{ display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", margin: "4px 0 12px" }}>
          {GRAPH_TEMPLATE_CARDS.map((card) => {
            const active = template === card.id;
            const badges = locale === "en-US" ? card.badgesEn : card.badges;
            return (
              <button
                key={card.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`empty-card template-card${active ? " active" : ""}`}
                onClick={() => setTemplate(card.id)}
                style={{
                  textAlign: "left",
                  border: `1px solid ${active ? "var(--border-strong)" : "var(--border)"}`,
                  background: active ? "var(--surface-2)" : "var(--surface-1)",
                  padding: "10px 12px",
                  cursor: "pointer",
                }}
              >
                <h2 style={{ fontSize: 14, margin: "0 0 4px" }}>{L(card.title, card.titleEn)}</h2>
                <p style={{ fontSize: 10, margin: 0 }}>{L(card.summary, card.summaryEn)}</p>
                <div className="tag-row" style={{ marginTop: 6 }}>
                  {badges.map((badge) => <span key={badge} className="tag">{badge}</span>)}
                </div>
              </button>
            );
          })}
        </div>
        <label className="field">
          <span>{L("产线名称", "Pipeline Name")}</span>
          <input data-testid="new-graph-name-input" autoFocus value={name} maxLength={80} onChange={(e) => handleNameChange(e.target.value)} placeholder={L("例如：客户调研与报告生成", "e.g., Customer Research & Report")} />
        </label>
        <label className="field">
          <span>{L("适用标签（逗号分隔）", "Tags (comma-separated)")}</span>
          <input value={tags} onChange={(e) => setTags(e.target.value)} />
        </label>
        <div style={{ marginTop: 6, marginBottom: 4 }}>
          <button
            type="button"
            className="btn tiny ghost"
            data-testid="new-graph-advanced-id-toggle"
            aria-expanded={advancedIdOpen}
            onClick={() => setAdvancedIdOpen((prev) => !prev)}
            style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "3px 6px", fontSize: 11, color: "var(--text-2)" }}
          >
            <span style={{ display: "inline-flex" }}><UiIcon name={advancedIdOpen ? "chevron-down" : "chevron-right"} size={11} /></span>
            <span>{L("高级标识（可选）", "Advanced ID (Optional)")}</span>
            {!advancedIdOpen && <span className="mono" style={{ fontSize: 10, opacity: 0.78 }}>{graphId}</span>}
          </button>
          {advancedIdOpen && (
            <label className="field" style={{ marginTop: 6 }}>
              <span>{L("产线标识", "Pipeline ID")}</span>
              <input data-testid="new-graph-id-input" value={graphId} onChange={(e) => { setIdManuallyEdited(true); setGraphId(e.target.value); if (error) setError(null); }} />
            </label>
          )}
        </div>
        {error && <div className="form-error" data-testid="new-graph-error" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}

export function CloneGraphModal(props: ModalHostProps & { close: () => void; graphId: string }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const activeProject = activeProjectOf(props.project);
  const [to, setTo] = useState(`${props.graphId}-copy`);
  const [name, setName] = useState(() => pickLocale(locale, "产线副本", "Pipeline Copy"));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const clone = async (): Promise<void> => {
    if (busy) return;
    const trimmedTo = to.trim();
    const trimmedName = name.trim();
    if (!trimmedTo) {
      setError(L("新产线标识不能为空", "New pipeline ID cannot be empty"));
      return;
    }
    if (!trimmedName) {
      setError(L("产线名称不能为空", "Pipeline name cannot be empty"));
      return;
    }
    if (ILLEGAL_GRAPH_NAME_REGEX.test(trimmedName)) {
      setError(
        L(
          '产线名称不能包含 / \\ : * ? " < > | 等非法字符',
          'Pipeline name cannot contain illegal characters: / \\ : * ? " < > |',
        ),
      );
      return;
    }
    if (trimmedName.length > 80) {
      setError(L("产线名称不能超过 80 个字符", "Pipeline name cannot exceed 80 characters"));
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await props.transport.rpc("workspace.clone_graph", { graphId: props.graphId, toGraphId: trimmedTo, newName: trimmedName });
      await props.onRefresh();
      props.onGraphChange(trimmedTo);
      props.close();
    } catch (err) {
      setError((err as Error).message);
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={L("复制产线", "Clone Pipeline")}
      subtitle={
        activeProject
          ? L(`项目「${activeProject.name}」 / 复制产线`, `Project "${activeProject.name}" / Clone Pipeline`)
          : undefined
      }
      subtitleTitle={activeProject?.path}
      onClose={props.close}
      footer={<><button className="btn ghost" disabled={busy} onClick={props.close}>{L("取消", "Cancel")}</button><button className="btn primary" disabled={busy} onClick={() => void clone()}>{busy ? L("复制中…", "Cloning…") : L("复制", "Clone")}</button></>}
    >
      <label className="field"><span>{L("新产线标识", "New Pipeline ID")}</span><input value={to} onChange={(e) => { setTo(e.target.value); if (error) setError(null); }} /></label>
      <label className="field"><span>{L("新产线名称", "New Pipeline Name")}</span><input value={name} maxLength={80} onChange={(e) => { setName(e.target.value); if (error) setError(null); }} /></label>
      {error && <div className="form-error" role="alert">{error}</div>}
    </Modal>
  );
}
