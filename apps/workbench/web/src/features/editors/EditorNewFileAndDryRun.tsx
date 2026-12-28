/**
 * 工作台编辑器新建文件面板与脚本试跑沙箱条（迁自 WorkbenchEditorModal.tsx，U10 内部拆分）。
 */
import type { DaemonTransport } from "../../api/transport.ts";
import { UiIcon } from "../../components/icons.tsx";
import { FILE_TYPE_TEMPLATES, type EditorTab } from "./editor-modal-types.ts";

export interface DryRunResult {
  ok: boolean;
  durationMs: number;
  content: string;
  portOutputs?: Record<string, { content: string }>;
  error?: string;
}

export function EditorDisabledNotice({ testId, title, hint }: { testId: string; title: string; hint: string }) {
  return (
    <div
      data-testid={testId}
      style={{ display: "grid", placeItems: "center", flex: 1, padding: 28, textAlign: "center", color: "var(--text-2)" }}
    >
      <div style={{ display: "grid", gap: 8, maxWidth: 360 }}>
        <strong style={{ color: "var(--text-1)", fontSize: 14 }}>{title}</strong>
        <span style={{ fontSize: 12.5, lineHeight: 1.55 }}>{hint}</span>
      </div>
    </div>
  );
}

export function EditorNewFilePanel({
  L,
  newName,
  setNewName,
  newTypeId,
  setNewTypeId,
  writableMounts,
  newMountAlias,
  setNewMountAlias,
  newSubdir,
  setNewSubdir,
  hasTabs,
  creating,
  onBack,
  onCreate,
}: {
  L: (zh: string, en: string) => string;
  newName: string;
  setNewName: (v: string | ((prev: string) => string)) => void;
  newTypeId: string;
  setNewTypeId: (id: string) => void;
  writableMounts: Array<{ alias: string; name?: string }>;
  newMountAlias: string;
  setNewMountAlias: (alias: string) => void;
  newSubdir: string;
  setNewSubdir: (v: string) => void;
  hasTabs: boolean;
  creating: boolean;
  onBack: () => void;
  onCreate: () => Promise<void>;
}) {
  return (
    <div className="editor-new-file-panel" data-testid="editor-new-file-panel">
      <div className="editor-new-card">
        <span className="eyebrow">{L("WORKBENCH STUDIO · 新建或打开文件", "WORKBENCH STUDIO · NEW OR OPEN FILE")}</span>
        <h2>{L("新建文件并保存到工作区", "Create a New Workspace File")}</h2>
        <p className="hint">
          {L(
            "在左侧「资源引入器」点击任意文件（代码、Markdown、图片、音视频）也会直接在此打开为标签页；或在这里立即新建文件落盘。",
            "Click any file (code, Markdown, image, audio/video) in Resources on the left to open it as a tab, or create a new file below.",
          )}
        </p>

        <label className="field">
          <span>{L("文件名", "File Name")}</span>
          <input
            data-testid="editor-new-name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder={L("例如：notes.md / script.js / config.json", "e.g., notes.md / script.js / config.json")}
            autoFocus
          />
        </label>

        <div className="field">
          <span>{L("文件类型", "File Type")}</span>
          <div className="editor-type-chips">
            {FILE_TYPE_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className={`resource-chip-btn ${newTypeId === tpl.id ? "active" : ""}`}
                onClick={() => {
                  setNewTypeId(tpl.id);
                  setNewName((prev) => {
                    const base = (prev.trim() || "untitled").replace(/(\.excalidraw(\.md)?|\.[^.]+)$/i, "");
                    return `${base}${tpl.ext}`;
                  });
                }}
              >
                {L(tpl.label, tpl.labelEn)}
              </button>
            ))}
          </div>
        </div>

        <div className="editor-new-loc-grid">
          <label className="field">
            <span>{L("保存位置（可写目录）", "Save Location (Writable)")}</span>
            <div className="editor-mount-pills" data-testid="editor-new-mount">
              {writableMounts.map((m) => (
                <button
                  key={m.alias}
                  type="button"
                  className={`resource-chip-btn ${newMountAlias === m.alias ? "active" : ""}`}
                  onClick={() => setNewMountAlias(m.alias)}
                >
                  {m.alias === "workspace"
                    ? L("@workspace（主工作区）", "@workspace (Main)")
                    : L(`@${m.alias}（${m.name || m.alias}）`, `@${m.alias} (${m.name || m.alias})`)}
                </button>
              ))}
            </div>
          </label>
          <label className="field">
            <span>{L("子目录（可选）", "Subdirectory (Optional)")}</span>
            <input
              data-testid="editor-new-subdir"
              className="mono"
              value={newSubdir}
              onChange={(e) => setNewSubdir(e.target.value)}
              placeholder={L("如 docs 或 scripts（留空存根目录）", "e.g., docs or scripts (blank for root)")}
            />
          </label>
        </div>

        <div className="editor-new-actions">
          {hasTabs && (
            <button type="button" className="btn small" onClick={onBack}>
              {L("返回已开标签", "Back to Open Tabs")}
            </button>
          )}
          <button
            type="button"
            className="btn small primary"
            data-testid="editor-create-file-btn"
            disabled={creating}
            onClick={() => void onCreate()}
          >
            {creating ? L("创建中…", "Creating…") : L("创建并打开编辑", "Create & Open")}
          </button>
        </div>
      </div>
    </div>
  );
}

export function EditorScriptDryRunBar({
  L,
  activeTab,
  transport,
  dryRunOpen,
  setDryRunOpen,
  dryRunInput,
  setDryRunInput,
  dryRunPortsJson,
  setDryRunPortsJson,
  dryRunBusy,
  setDryRunBusy,
  dryRunResult,
  setDryRunResult,
}: {
  L: (zh: string, en: string) => string;
  activeTab: EditorTab;
  transport: DaemonTransport;
  dryRunOpen: boolean;
  setDryRunOpen: (updater: (v: boolean) => boolean) => void;
  dryRunInput: string;
  setDryRunInput: (v: string) => void;
  dryRunPortsJson: string;
  setDryRunPortsJson: (v: string) => void;
  dryRunBusy: boolean;
  setDryRunBusy: (v: boolean) => void;
  dryRunResult: DryRunResult | null;
  setDryRunResult: (res: DryRunResult | null) => void;
}) {
  return (
    <div className="editor-dryrun-bar" style={{ borderTop: "1px solid var(--border)", background: "var(--surface-2)", color: "var(--text-1)", flex: "none" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "5px 12px" }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text-2)" }}>
          {L("脚本契约试跑沙箱（直接验证 inputs → outputs 是否工作）", "Script Sandbox (test inputs → outputs directly)")}
        </span>
        <button type="button" className="btn tiny" data-testid="editor-script-dryrun-toggle" onClick={() => setDryRunOpen((v) => !v)}>
          {dryRunOpen ? (
            <><UiIcon name="chevron-up" size={10} /> {L("收起试跑", "Hide Dry Run")}</>
          ) : (
            <><UiIcon name="play" size={10} /> {L("模拟输入试跑", "Dry Run")}</>
          )}
        </button>
      </div>
      {dryRunOpen && (
        <div data-testid="editor-script-dryrun-panel" style={{ padding: "8px 12px 10px", display: "grid", gap: 8, borderTop: "1px solid var(--border)" }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 8, alignItems: "end" }}>
            <label style={{ display: "grid", gap: 3, fontSize: 11, color: "var(--text-2)" }}>
              {L("模拟上游输入（inputs.text）", "Mock Upstream Input (inputs.text)")}
              <input
                data-testid="editor-dryrun-input"
                value={dryRunInput}
                onChange={(e) => setDryRunInput(e.target.value)}
                placeholder={L("填入测试文本或 JSON", "Enter sample text or JSON")}
                style={{ border: "1px solid var(--border)", background: "var(--surface-1)", color: "var(--text-1)", borderRadius: 6, padding: "5px 8px" }}
              />
            </label>
            <label style={{ display: "grid", gap: 3, fontSize: 11, color: "var(--text-2)" }}>
              {L("多端口入参 JSON（inputs.<portId>）", "Multi-port Input JSON (inputs.<portId>)")}
              <input
                className="mono"
                value={dryRunPortsJson}
                onChange={(e) => setDryRunPortsJson(e.target.value)}
                placeholder={L('{"in_1": "你好"}', '{"in_1": "hello"}')}
                style={{ border: "1px solid var(--border)", background: "var(--surface-1)", color: "var(--text-1)", borderRadius: 6, padding: "5px 8px" }}
              />
            </label>
            <button
              type="button"
              className="btn small primary"
              data-testid="editor-script-dryrun-btn"
              disabled={dryRunBusy}
              onClick={() => {
                setDryRunBusy(true);
                let samplePorts: Record<string, string> = {};
                try {
                  samplePorts = JSON.parse(dryRunPortsJson || "{}") as Record<string, string>;
                } catch {
                  samplePorts = {};
                }
                void transport
                  .rpc<DryRunResult>("script.dry_run", {
                    runtime: activeTab.language === "python" ? "python" : "js",
                    code: activeTab.content,
                    sampleInputText: dryRunInput,
                    samplePorts,
                  })
                  .then((res) => setDryRunResult(res))
                  .catch((err) => setDryRunResult({ ok: false, durationMs: 0, content: "", error: (err as Error).message }))
                  .finally(() => setDryRunBusy(false));
              }}
            >
              {dryRunBusy ? L("试跑中…", "Running…") : <><UiIcon name="play" size={10} /> {L("运行试跑", "Run Test")}</>}
            </button>
          </div>
          {dryRunResult && (
            <div
              data-testid="editor-dryrun-result"
              style={{
                padding: "7px 10px",
                borderRadius: 8,
                border: `1px solid ${dryRunResult.ok ? "color-mix(in srgb, var(--green) 42%, var(--border))" : "color-mix(in srgb, var(--red) 44%, var(--border))"}`,
                background: dryRunResult.ok
                  ? "color-mix(in srgb, var(--green) 12%, var(--surface-1))"
                  : "color-mix(in srgb, var(--red) 12%, var(--surface-1))",
                color: "var(--text-1)",
                fontSize: 11.5,
                maxHeight: 140,
                overflow: "auto",
              }}
            >
              <div style={{ fontWeight: 700, color: dryRunResult.ok ? "var(--green)" : "var(--red)", marginBottom: 4 }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <UiIcon name={dryRunResult.ok ? "check-circle" : "x-circle"} size={11} />
                  {dryRunResult.ok
                    ? L(`试跑通过（${dryRunResult.durationMs}ms）`, `Dry run passed (${dryRunResult.durationMs}ms)`)
                    : L(`试跑失败：${dryRunResult.error}`, `Dry run failed: ${dryRunResult.error}`)}
                </span>
              </div>
              {dryRunResult.content && (
                <pre className="mono" style={{ margin: 0, whiteSpace: "pre-wrap", fontSize: 11, color: "var(--text-1)" }}>
                  {dryRunResult.content}
                </pre>
              )}
              {dryRunResult.portOutputs && Object.keys(dryRunResult.portOutputs).length > 0 && (
                <div style={{ marginTop: 4, fontSize: 10.5, color: "var(--text-2)" }}>
                  {L("多端口输出：", "Port outputs: ")}
                  {Object.entries(dryRunResult.portOutputs)
                    .map(([k, v]) => `${k}=${v.content.slice(0, 60)}`)
                    .join(" | ")}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
