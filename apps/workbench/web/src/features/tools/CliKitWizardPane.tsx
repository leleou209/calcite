/**
 * U08 · CliKitWizardPane —— CLI 应用工具套件「助手协助封装 / 手动加入」表单面板。
 */
import type { Dispatch, SetStateAction } from "react";
import type { CliToolKitConfig } from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { pickLocalDirectory } from "../../lib/desktop-bridge.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import {
  CLI_CATEGORY_SUGGESTIONS,
  type CliAssistFormState,
  type CliFormState,
  type HostDiscoverableAppItem,
} from "./tools-helpers.ts";

export interface CliKitWizardPaneProps {
  locale: LocaleId;
  cliEditingId: string | null;
  cliAddMode: "assistant" | "manual";
  setCliAddMode: (mode: "assistant" | "manual") => void;
  cliFormError: string | null;
  setCliFormError: (v: string | null) => void;
  resetCliForm: () => void;
  discoveringApps: boolean;
  discoverLocalApps: () => void | Promise<void>;
  appFilter: string;
  setAppFilter: (v: string) => void;
  filteredDiscoveredApps: HostDiscoverableAppItem[];
  cliAssistForm: CliAssistFormState;
  setCliAssistForm: Dispatch<SetStateAction<CliAssistFormState>>;
  handoffCliToAssistant: (input?: { existingKit?: CliToolKitConfig }) => void;
  cliForm: CliFormState;
  setCliForm: Dispatch<SetStateAction<CliFormState>>;
  busyId: string | null;
  submitCliKit: () => void | Promise<void>;
}

export function CliKitWizardPane({
  locale,
  cliEditingId,
  cliAddMode,
  setCliAddMode,
  cliFormError,
  setCliFormError,
  resetCliForm,
  discoveringApps,
  discoverLocalApps,
  appFilter,
  setAppFilter,
  filteredDiscoveredApps,
  cliAssistForm,
  setCliAssistForm,
  handoffCliToAssistant,
  cliForm,
  setCliForm,
  busyId,
  submitCliKit,
}: CliKitWizardPaneProps) {
  return (
            <section
              className="paper-panel"
              data-testid="cli-add-panel"
              style={{ display: "grid", gap: 10 }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <div>
                  <span className="eyebrow" style={{ margin: 0 }}>
                    {cliEditingId
                      ? pickLocale(locale, "EDIT CLI TOOL KIT · 编辑应用 CLI 套件", "EDIT CLI TOOL KIT")
                      : pickLocale(locale, "ADD APP AS CLI · 加入应用作为 CLI 工具套件", "ADD APP AS CLI TOOL KIT")}
                  </span>
                  <p style={{ margin: "2px 0 0", fontSize: 11.5, color: "var(--text-2)" }}>
                    {pickLocale(
                      locale,
                      "CLI 套件建好后即成为标准可装载工具组，画布上任意节点均可勾选并发调用。",
                      "Once added, a CLI kit becomes a standard mountable tool group that any node can run concurrently.",
                    )}
                  </p>
                </div>
                {!cliEditingId && (
                  <div className="seg-control cols-2" role="tablist" style={{ minWidth: 260 }}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={cliAddMode === "assistant"}
                      data-testid="cli-mode-assistant-btn"
                      className={`seg-btn ${cliAddMode === "assistant" ? "active" : ""}`}
                      onClick={() => { setCliAddMode("assistant"); setCliFormError(null); }}
                    >
                      <UiIcon name="sparkles" size={11} /> {pickLocale(locale, "让助手协助", "With Assistant")}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={cliAddMode === "manual"}
                      data-testid="cli-mode-manual-btn"
                      className={`seg-btn ${cliAddMode === "manual" ? "active" : ""}`}
                      onClick={() => { setCliAddMode("manual"); setCliFormError(null); }}
                    >
                      <UiIcon name="terminal" size={11} /> {pickLocale(locale, "手动加入", "Manual Setup")}
                    </button>
                  </div>
                )}
              </div>

              {cliAddMode === "assistant" && !cliEditingId ? (
                <div data-testid="cli-assistant-wizard" style={{ display: "grid", gap: 10 }}>
                  {/* 快捷扫描本机应用点选 */}
                  <div
                    style={{
                      display: "grid",
                      gap: 8,
                      padding: 10,
                      borderRadius: 10,
                      border: "1px solid var(--border)",
                      background: "var(--surface-2)",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong style={{ fontSize: 12, color: "var(--text-1)" }}>
                        {pickLocale(locale, "1. 选择本机应用（或直接在下方手动填写）", "1. Pick a Local App (or enter manually below)")}
                      </strong>
                      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        <input
                          className="input"
                          style={{ width: 170, fontSize: 11.5, padding: "4px 8px" }}
                          value={appFilter}
                          onChange={(e) => setAppFilter(e.target.value)}
                          placeholder={pickLocale(locale, "筛选应用名…", "Filter apps…")}
                        />
                        <button
                          type="button"
                          className="btn tiny"
                          disabled={discoveringApps}
                          onClick={() => void discoverLocalApps()}
                        >
                          {discoveringApps
                            ? pickLocale(locale, "扫描中…", "Scanning…")
                            : pickLocale(locale, "刷新应用列表", "Scan Apps")}
                        </button>
                      </div>
                    </div>
                    {filteredDiscoveredApps.length > 0 ? (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                        {filteredDiscoveredApps.map((appItem) => {
                          const appLabel = (appItem.name ?? "").trim();
                          const selected =
                            appLabel.length > 0 &&
                            cliAssistForm.appName.trim().toLowerCase() === appLabel.toLowerCase();
                          const cmdGuess = (appItem.processName ?? "").replace(/\.exe$/i, "").trim() || appItem.id;
                          return (
                            <button
                              key={`${appItem.id}:${appItem.exePath ?? appItem.launchTarget ?? ""}`}
                              type="button"
                              className={`btn tiny ${selected ? "primary" : ""}`}
                              data-testid={`cli-discover-app-${appItem.id}`}
                              onClick={() =>
                                setCliAssistForm((prev) => ({
                                  ...prev,
                                  appName: appLabel,
                                  appPath: appItem.exePath || appItem.launchTarget || prev.appPath,
                                  commandHint: cmdGuess,
                                }))
                              }
                            >
                              {appLabel}
                              {appItem.isRunning ? ` · ${pickLocale(locale, "运行中", "Running")}` : ""}
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <span style={{ fontSize: 11.5, color: "var(--text-2)" }}>
                        {discoveringApps
                          ? pickLocale(locale, "正在扫描本机已安装与运行中的应用…", "Scanning installed and running apps…")
                          : pickLocale(locale, "未自动列出目标应用？直接在下方输入应用名称或选择安装/源码目录即可。", "Target app not listed? Enter its name or pick its directory below.")}
                      </span>
                    )}
                  </div>

                  {/* 应用信息预填表 */}
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                    <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                      {pickLocale(locale, "目标应用名称 *", "Target App Name *")}
                      <input
                        className="input"
                        data-testid="cli-assist-app-name"
                        value={cliAssistForm.appName}
                        onChange={(e) => { setCliAssistForm((p) => ({ ...p, appName: e.target.value })); if (cliFormError) setCliFormError(null); }}
                        placeholder={pickLocale(locale, "例如：Blender / GIMP / FFmpeg / LibreOffice", "e.g. Blender / GIMP / FFmpeg / LibreOffice")}
                      />
                    </label>
                    <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                      {pickLocale(locale, "已知命令提示（可选）", "Known Command Hint (optional)")}
                      <input
                        className="input mono"
                        data-testid="cli-assist-command-hint"
                        value={cliAssistForm.commandHint}
                        onChange={(e) => setCliAssistForm((p) => ({ ...p, commandHint: e.target.value }))}
                        placeholder={pickLocale(locale, "例如：blender / ffmpeg / cli-anything-gimp", "e.g. blender / ffmpeg / cli-anything-gimp")}
                      />
                    </label>
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: 8, alignItems: "end" }}>
                    <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                      {pickLocale(locale, "应用安装路径或源码目录（可选，便于 CLI-Anything 封装分析）", "App Install / Source Path (optional)")}
                      <input
                        className="input mono"
                        data-testid="cli-assist-app-path"
                        value={cliAssistForm.appPath}
                        onChange={(e) => setCliAssistForm((p) => ({ ...p, appPath: e.target.value }))}
                        placeholder={pickLocale(locale, "例如：C:\\Program Files\\Blender Foundation\\Blender 4.2 或本地源码目录", "e.g. C:\\Program Files\\... or local source repo")}
                      />
                    </label>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => {
                        void pickLocalDirectory({
                          title: pickLocale(locale, "选择应用目录或源码文件夹", "Select App or Source Directory"),
                        }).then((dir) => {
                          if (dir) setCliAssistForm((p) => ({ ...p, appPath: dir }));
                        });
                      }}
                    >
                      <UiIcon name="folder" size={12} /> {pickLocale(locale, "浏览目录", "Browse")}
                    </button>
                  </div>

                  {/* 期望协助方式 */}
                  <div style={{ display: "grid", gap: 6 }}>
                    <span style={{ fontSize: 12, color: "var(--text-1)" }}>
                      {pickLocale(locale, "期望助手协助方式", "Preferred Assistant Approach")}
                    </span>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {([
                        { id: "cli_anything_wrap" as const, zh: "CLI-Anything 风格封装（带 --json）", en: "CLI-Anything Style Wrapper (--json)" },
                        { id: "auto_detect" as const, zh: "自动探测原生无头 CLI", en: "Auto-Detect Native Headless CLI" },
                        { id: "import_existing" as const, zh: "接入已有 cli-anything-* 工具", en: "Import Existing cli-anything-* Tool" },
                      ]).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          className={`btn tiny ${cliAssistForm.goal === opt.id ? "primary" : ""}`}
                          onClick={() => setCliAssistForm((p) => ({ ...p, goal: opt.id }))}
                        >
                          {pickLocale(locale, opt.zh, opt.en)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                    {pickLocale(locale, "补充业务场景或目标操作（可选）", "Extra Scenarios / Requirements (optional)")}
                    <input
                      className="input"
                      data-testid="cli-assist-notes"
                      value={cliAssistForm.extraNotes}
                      onChange={(e) => setCliAssistForm((p) => ({ ...p, extraNotes: e.target.value }))}
                      placeholder={pickLocale(locale, "例如：需要支持批量无头渲染、导出 PNG 并返回 JSON 元数据", "e.g. Support headless batch rendering and JSON output")}
                    />
                  </label>

                  {cliFormError && (
                    <div className="form-error" role="alert" style={{ fontSize: 12 }}>
                      {cliFormError}
                    </div>
                  )}

                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 11.5, color: "var(--text-2)" }}>
                      {pickLocale(
                        locale,
                        "点击后将自动打开右侧「应用助手」并预填上述应用信息，助手可直接探测、验真并注册入库。",
                        "Opens the AI Assistant with prefilled details so it can probe, verify, and register the CLI kit directly.",
                      )}
                    </span>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button
                        type="button"
                        className="btn small"
                        onClick={() => {
                          setCliAssistForm({
                            appName: "",
                            appPath: "",
                            commandHint: "",
                            category: "",
                            goal: "cli_anything_wrap",
                            extraNotes: "",
                          });
                          setCliFormError(null);
                        }}
                      >
                        {pickLocale(locale, "清空", "Clear")}
                      </button>
                      <button
                        type="button"
                        className="btn small primary"
                        data-testid="cli-handoff-assistant-btn"
                        onClick={() => handoffCliToAssistant()}
                      >
                        <UiIcon name="sparkles" size={12} /> {pickLocale(locale, "前往应用助手并预填 →", "Open Assistant & Prefill →")}
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div data-testid="cli-manual-form" style={{ display: "grid", gap: 8 }}>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                    <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                      {pickLocale(locale, "CLI 套件名称 *", "CLI Kit Name *")}
                      <input
                        className="input"
                        data-testid="cli-form-name"
                        value={cliForm.name}
                        onChange={(e) => { setCliForm((p) => ({ ...p, name: e.target.value })); if (cliFormError) setCliFormError(null); }}
                        placeholder={pickLocale(locale, "例如：FFmpeg 音视频套件 / Blender CLI", "e.g. FFmpeg Media Kit / Blender CLI")}
                      />
                    </label>
                    <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                      {pickLocale(locale, "套件分类（按分类打包归档）", "Kit Category")}
                      <input
                        className="input"
                        data-testid="cli-form-category"
                        value={cliForm.category}
                        onChange={(e) => setCliForm((p) => ({ ...p, category: e.target.value }))}
                        placeholder={pickLocale(locale, "例如：音视频处理 / 图像与设计 / 开发与构建", "e.g. Audio & Video / Image & Design")}
                      />
                    </label>
                  </div>

                  <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                    {CLI_CATEGORY_SUGGESTIONS.map((cat) => {
                      const label = pickLocale(locale, cat.zh, cat.en);
                      return (
                        <button
                          key={cat.zh}
                          type="button"
                          className={`btn tiny ${cliForm.category === label ? "primary" : "ghost"}`}
                          onClick={() => setCliForm((p) => ({ ...p, category: label }))}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                    <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                      {pickLocale(locale, "可执行命令或绝对路径 *", "Executable Command or Path *")}
                      <input
                        className="input mono"
                        data-testid="cli-form-command"
                        value={cliForm.command}
                        onChange={(e) => { setCliForm((p) => ({ ...p, command: e.target.value })); if (cliFormError) setCliFormError(null); }}
                        placeholder={pickLocale(locale, "ffmpeg / blender / python / cli-anything-gimp", "ffmpeg / blender / python / cli-anything-gimp")}
                      />
                    </label>
                    <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                      {pickLocale(locale, "固定前置参数（空格分隔，支持引号）", "Base Args (space separated, quotes supported)")}
                      <input
                        className="input mono"
                        data-testid="cli-form-base-args"
                        value={cliForm.baseArgsText}
                        onChange={(e) => setCliForm((p) => ({ ...p, baseArgsText: e.target.value }))}
                        placeholder={pickLocale(locale, "例如：-m cli_anything_gimp 或 --background", "e.g. -m cli_anything_gimp or --background")}
                      />
                    </label>
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                    <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                      {pickLocale(locale, "结构化 JSON 输出标志（可选）", "JSON Output Flag (optional)")}
                      <input
                        className="input mono"
                        value={cliForm.jsonFlag}
                        onChange={(e) => setCliForm((p) => ({ ...p, jsonFlag: e.target.value }))}
                        placeholder="--json"
                      />
                    </label>
                    <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                      {pickLocale(locale, "高危禁用参数黑名单（逗号分隔）", "Forbidden High-Risk Args (comma separated)")}
                      <input
                        className="input mono"
                        value={cliForm.forbiddenArgsText}
                        onChange={(e) => setCliForm((p) => ({ ...p, forbiddenArgsText: e.target.value }))}
                        placeholder="--force-delete, --wipe"
                      />
                    </label>
                  </div>

                  <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                    {pickLocale(locale, "子命令清单（可选，保存后也可点「测试并探测」自动发现；每行：命令名 | 说明 | readonly）", "Subcommands (optional; or auto-discover via Test & Probe; one per line: name | desc | readonly)")}
                    <textarea
                      rows={3}
                      className="mono"
                      data-testid="cli-form-commands"
                      value={cliForm.commandsText}
                      onChange={(e) => setCliForm((p) => ({ ...p, commandsText: e.target.value }))}
                      placeholder={"info | 查看媒体元数据 | readonly\nconvert | 转换格式并输出文件"}
                      style={{ fontSize: 11.5 }}
                    />
                  </label>

                  <label style={{ display: "grid", gap: 4, fontSize: 12 }}>
                    {pickLocale(locale, "AI 操作规范 / SKILL 说明（可选，注入给装载此套件的节点）", "AI Skill Prompt / Usage Guide (optional)")}
                    <textarea
                      rows={2}
                      value={cliForm.skillPrompt}
                      onChange={(e) => setCliForm((p) => ({ ...p, skillPrompt: e.target.value }))}
                      placeholder={pickLocale(locale, "例如：优先传 --json 以便解析产物路径；输出文件写入当前工作区 output/ 目录。", "e.g. Prefer --json output; write outputs under workspace output/.")}
                      style={{ fontSize: 11.5 }}
                    />
                  </label>

                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "var(--text-1)", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={cliForm.allowFreeArgs}
                      onChange={(e) => setCliForm((p) => ({ ...p, allowFreeArgs: e.target.checked }))}
                    />
                    {pickLocale(locale, "允许通用受控命令执行器（cli__<id>__run，支持传任意非黑名单参数数组）", "Expose controlled generic runner (cli__<id>__run)")}
                  </label>

                  {cliFormError && (
                    <div className="form-error" role="alert" style={{ fontSize: 12 }}>
                      {cliFormError}
                    </div>
                  )}

                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => { resetCliForm(); }}
                    >
                      {cliEditingId ? pickLocale(locale, "取消编辑", "Cancel Edit") : pickLocale(locale, "重置", "Reset")}
                    </button>
                    <button
                      type="button"
                      className="btn small primary"
                      data-testid="cli-form-save-btn"
                      disabled={busyId !== null}
                      onClick={() => void submitCliKit()}
                    >
                      {cliEditingId
                        ? pickLocale(locale, "保存修改", "Save Changes")
                        : pickLocale(locale, "保存为 CLI 套件", "Save CLI Kit")}
                    </button>
                  </div>
                </div>
              )}
            </section>

  );
}
