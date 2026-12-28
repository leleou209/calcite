/**
 * 节点聚焦工作室中间设置栏（迁自 NodeFocusStudio.tsx，U10 内部拆分，AG-02 清零）。
 */
import type {
  MediaAttachment,
  ModelCatalogItem,
  MountAccess,
  MountEntry,
  NodeConfig,
  NodeInstance,
  NodeMountGrant,
  Topology,
} from "../../../types.ts";
import type { ServerTruthState } from "../../../store/server-truth.ts";
import type { NodeKindSpec } from "../../../lib/node-kind-registry.ts";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { MarkdownField } from "../../../components/MarkdownField.tsx";
import { UiIcon } from "../../../components/icons.tsx";
import { modelOptionSuffix } from "../../../lib/model-class-view.ts";
import {
  formatAttachmentKind,
  formatConfigFieldName,
  formatToolMode,
} from "../../../lib/ui-labels.ts";
import { TEST_FRAMEWORK_OPTIONS, asRecord } from "./focus-studio-helpers.ts";

export interface FocusConfigColumnProps {
  node: NodeInstance;
  nodeKind: NodeKindSpec;
  draft: Partial<NodeConfig>;
  setDraftPath: (path: string, value: unknown) => void;
  maxLoopDraft: number;
  setMaxLoopDraft: (n: number) => void;
  topology: Topology;
  busy: boolean;
  saveMaxLoops: () => Promise<void>;
  sourceConfig: Record<string, unknown>;
  setSourceConfig: (patch: Record<string, unknown>) => void;
  attachmentUriDraft: string;
  setAttachmentUriDraft: (v: string) => void;
  addFocusAttachment: () => void;
  sourceAttachments: MediaAttachment[];
  showModelGuide: boolean;
  onOpenSettings?: () => void;
  modelValue: string;
  currentModel: string;
  currentProvider: string;
  modelInCatalog: boolean;
  groupedModels: Array<{ providerId: string; providerName: string; models: ModelCatalogItem[] }>;
  manualModel: boolean;
  setManualModel: (updater: (v: boolean) => boolean) => void;
  manualModelVisible: boolean;
  loadedModelCount: number;
  aiBusy: "persona" | "acceptance" | "script" | null;
  draftFieldWithAi: (field: "persona" | "acceptance" | "script") => Promise<void>;
  script: Record<string, unknown>;
  gateConfig: Record<string, unknown>;
  setGateConfig: (patch: Record<string, unknown>) => void;
  sinkConfig: Record<string, unknown>;
  setSinkConfig: (patch: Record<string, unknown>) => void;
  subgraphConfig: Record<string, unknown>;
  server: Pick<ServerTruthState, "workspaceGraphs">;
  acceptance: string[];
  aiDraft: { field: "persona" | "acceptance" | "script"; text: string; rationale?: string } | null;
  setAiDraft: (d: null) => void;
  adoptAiDraft: () => void;
  mounts: MountEntry[];
  mountGrants: NodeMountGrant[];
  toggleFocusMountGrant: (mount: MountEntry, checked: boolean) => void;
}

export function FocusConfigColumn(p: FocusConfigColumnProps) {
  const {
    node,
    nodeKind,
    draft,
    setDraftPath,
    maxLoopDraft,
    setMaxLoopDraft,
    topology,
    busy,
    saveMaxLoops,
    sourceConfig,
    setSourceConfig,
    attachmentUriDraft,
    setAttachmentUriDraft,
    addFocusAttachment,
    sourceAttachments,
    showModelGuide,
    onOpenSettings,
    modelValue,
    currentModel,
    currentProvider,
    modelInCatalog,
    groupedModels,
    manualModel,
    setManualModel,
    manualModelVisible,
    loadedModelCount,
    aiBusy,
    draftFieldWithAi,
    script,
    gateConfig,
    setGateConfig,
    sinkConfig,
    setSinkConfig,
    subgraphConfig,
    server,
    acceptance,
    aiDraft,
    setAiDraft,
    adoptAiDraft,
    mounts,
    mountGrants,
    toggleFocusMountGrant,
  } = p;

  return (
    <section className="focus-col focus-col-editor" aria-label="节点设置">
      <header className="focus-col-head">
        <span className="eyebrow">节点设置</span>
        <span className="subtle">已自定义 {Object.keys(node.overrides).length} 项</span>
      </header>
      <div className="focus-col-body">
        <label className="field">
          <span>节点名称</span>
          <input value={String(draft.label ?? "")} onChange={(event) => setDraftPath("label", event.target.value)} />
        </label>

        <div className="field">
          <span>{nodeKind.showTools ? "工具权限与循环限制" : "循环限制"}</span>
          <div className="focus-role-row">
            {nodeKind.showTools && (
              <CalciteSelect
                value={String(draft.toolMode ?? "readwrite")}
                testId="focus-tool-mode"
                ariaLabel="工具权限"
                options={["readonly", "readwrite", "custom", "none"].map((mode) => ({
                  value: mode,
                  label: formatToolMode(mode),
                }))}
                onValueChange={(next) => setDraftPath("toolMode", next)}
              />
            )}
            <label className="focus-maxloops">
              <span>整条流程最多循环次数</span>
              <input
                type="number"
                min={1}
                max={20}
                value={maxLoopDraft}
                onChange={(event) => setMaxLoopDraft(Number(event.target.value))}
                aria-label="整条流程最多循环次数"
              />
              <button
                type="button"
                className="btn tiny"
                disabled={busy || maxLoopDraft === topology.maxLoopCount}
                onClick={() => void saveMaxLoops()}
              >
                保存
              </button>
            </label>
          </div>
        </div>

        {nodeKind.showSourceEditor && (
          <div className="field" data-testid="focus-source-editor">
            <span>素材来源（不调用模型）</span>
            <CalciteSelect
              value={String(sourceConfig.mode ?? "goal")}
              ariaLabel="素材模式"
              options={[
                { value: "goal", label: "任务目标" },
                { value: "text", label: "文本 / 片段" },
                { value: "media", label: "媒体素材" },
                { value: "files", label: "文件 / 目录" },
              ]}
              onValueChange={(next) => setSourceConfig({ mode: next })}
            />
            <MarkdownField
              rows={5}
              value={String(sourceConfig.defaultContent ?? "")}
              placeholder="固定文本 / 片段，或留空由运行时任务目标提供。"
              onChange={(next) => setSourceConfig({ defaultContent: next })}
              ariaLabel="素材文本"
            />
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
              <input
                value={attachmentUriDraft}
                placeholder="输入项目内文件路径（如 docs/说明.md）"
                onChange={(event) => setAttachmentUriDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    event.preventDefault();
                    addFocusAttachment();
                  }
                }}
                style={{ flex: "1 1 200px", minWidth: 0 }}
              />
              <button type="button" className="btn tiny primary" onClick={addFocusAttachment}>+ 添加素材</button>
            </div>
            {sourceAttachments.length > 0 && (
              <ul className="focus-port-list" style={{ marginTop: 6 }}>
                {sourceAttachments.map((attachment) => (
                  <li key={attachment.id}>
                    <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{attachment.name ?? attachment.uri}</span>
                    <span className="tag">{formatAttachmentKind(attachment.kind)}</span>
                    <button
                      type="button"
                      className="link"
                      onClick={() =>
                        setSourceConfig({
                          attachments: sourceAttachments.filter((item) => item.id !== attachment.id),
                        })
                      }
                    >
                      删除
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {nodeKind.corePanel === "ai" && (
          <div className="field">
            <span>使用模型（按服务商分组）</span>
            {showModelGuide && (
              <div className="focus-model-empty">
                尚未配置可用模型，请先前往设置添加。
                <button type="button" className="btn tiny primary" onClick={onOpenSettings}>前往设置载入模型</button>
              </div>
            )}
            <div className="focus-model-row">
              <CalciteSelect
                value={modelValue}
                testId="focus-model-select"
                ariaLabel="模型选择"
                placeholder="跟随模板默认"
                options={[
                  { value: "", label: "跟随模板默认" },
                  ...(currentModel && !modelInCatalog ? [{ value: modelValue, label: `${currentModel} · 当前绑定（未载入）` }] : []),
                ]}
                groups={groupedModels.map((group) => ({
                  label: `${group.providerName} · 已载入`,
                  options: group.models.map((model) => ({
                    value: `${model.providerId}::${model.id}`,
                    label: `${model.name} · ${model.id}${modelOptionSuffix(model.classification, "zh-CN")}`,
                  })),
                }))}
                onValueChange={(value) => {
                  if (!value) {
                    setDraftPath("model", "");
                    setDraftPath("provider", "");
                    return;
                  }
                  const [providerId, ...rest] = value.split("::");
                  setDraftPath("provider", providerId);
                  setDraftPath("model", rest.join("::"));
                }}
              />
              <button type="button" className="btn tiny" onClick={() => setManualModel((value) => !value)}>
                {manualModel ? "收起手输" : "手动输入"}
              </button>
            </div>
            {manualModelVisible && (
              <div className="focus-model-manual">
                <input value={currentModel} placeholder="模型 ID，例如 claude-sonnet-5-5" onChange={(event) => setDraftPath("model", event.target.value)} />
                <input value={currentProvider} placeholder="服务商 ID（可留空）" onChange={(event) => setDraftPath("provider", event.target.value)} />
              </div>
            )}
            {loadedModelCount > 0 && (
              <p className="hint">已载入 {loadedModelCount} 个可用模型；未配置的模型不会出现在下拉列表中。</p>
            )}
            {loadedModelCount === 0 && !showModelGuide && (
              <p className="hint">尚未配置可用模型，请先前往设置添加。</p>
            )}
          </div>
        )}

        {nodeKind.showPersona && (
          <div className="field">
            <span style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              核心指令（{String(draft.persona ?? "").length} 字）
              <button
                type="button"
                className="btn tiny"
                data-testid="focus-ai-persona"
                disabled={Boolean(aiBusy)}
                onClick={() => void draftFieldWithAi("persona")}
                style={{ marginLeft: "auto", borderColor: "var(--accent)", background: "color-mix(in srgb, var(--accent) 14%, transparent)", color: "var(--accent-ink, var(--accent))", fontWeight: 700 }}
              >
                {aiBusy === "persona" ? "生成中…" : <><UiIcon name="sparkles" size={10} /> AI 帮写/优化</>}
              </button>
            </span>
            <MarkdownField
              textareaClassName="focus-persona"
              style={{ minHeight: 200, maxHeight: 420 }}
              rows={12}
              value={String(draft.persona ?? "")}
              onChange={(next) => setDraftPath("persona", next)}
              placeholder="描述这个节点要完成的任务、处理方式与输出要求…"
              ariaLabel="核心指令"
            />
          </div>
        )}

        {nodeKind.showScriptEditor && (
          <div className="field" data-testid="focus-script-editor">
            <span style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              脚本内容
              <button
                type="button"
                className="btn tiny"
                data-testid="focus-ai-script"
                disabled={Boolean(aiBusy)}
                onClick={() => void draftFieldWithAi("script")}
                style={{ marginLeft: "auto", borderColor: "var(--accent)", background: "color-mix(in srgb, var(--accent) 14%, transparent)", color: "var(--accent-ink, var(--accent))", fontWeight: 700 }}
              >
                {aiBusy === "script" ? "生成中…" : <><UiIcon name="sparkles" size={10} /> AI 帮写/优化</>}
              </button>
            </span>
            <div className="focus-script">
              <textarea
                rows={5}
                value={String(script.command ?? "")}
                placeholder="npm test / node --test / pytest -q"
                onChange={(event) => setDraftPath("script", { ...script, command: event.target.value })}
              />
              <input
                type="number"
                value={Number(script.timeoutMs ?? 0)}
                placeholder="超时时间（毫秒）"
                onChange={(event) => setDraftPath("script", { ...script, timeoutMs: Number(event.target.value) })}
              />
            </div>
            <CalciteSelect
              value={String(script.testFramework ?? "")}
              ariaLabel="测试方式"
              placeholder="自动识别"
              options={TEST_FRAMEWORK_OPTIONS}
              onValueChange={(next) => setDraftPath("script", { ...script, testFramework: next || undefined })}
            />
          </div>
        )}

        {nodeKind.showGateEditor && (
          <div className="field" data-testid="focus-gate-editor">
            <span>人工确认（不调用模型）</span>
            <MarkdownField
              rows={4}
              value={String(gateConfig.promptTemplate ?? "")}
              placeholder="请确认这份内容是否符合要求……"
              onChange={(next) => setGateConfig({ promptTemplate: next })}
              ariaLabel="审核提示说明"
            />
            <input
              value={Array.isArray(gateConfig.options) ? gateConfig.options.join(", ") : ""}
              placeholder="通过, 打回, 继续优化"
              onChange={(event) => setGateConfig({ options: event.target.value.split(/[,\n]/).map((item) => item.trim()).filter(Boolean) })}
            />
            <label className="check-row">
              <input
                type="checkbox"
                checked={gateConfig.allowEditPayload === true}
                onChange={(event) => setGateConfig({ allowEditPayload: event.target.checked })}
              />
              允许审核时修改内容
            </label>
          </div>
        )}

        {nodeKind.showSinkEditor && (
          <div className="field" data-testid="focus-sink-editor">
            <span>交付设置（不调用模型）</span>
            <input value={String(sinkConfig.outputPath ?? "")} placeholder="artifacts/delivery.md" onChange={(event) => setSinkConfig({ outputPath: event.target.value })} />
            <CalciteSelect
              value={String(sinkConfig.format ?? "markdown")}
              ariaLabel="输出格式"
              options={[
                { value: "markdown", label: "Markdown 文档" },
                { value: "json", label: "结构化数据 (JSON)" },
                { value: "raw", label: "纯文本" },
              ]}
              onValueChange={(next) => setSinkConfig({ format: next })}
            />
            <CalciteSelect
              value={String(sinkConfig.previewMode ?? "markdown")}
              ariaLabel="预览方式"
              options={[
                { value: "markdown", label: "文档排版预览" },
                { value: "image", label: "图片预览" },
                { value: "json", label: "结构化数据预览" },
                { value: "raw", label: "纯文本原文" },
              ]}
              onValueChange={(next) => setSinkConfig({ previewMode: next })}
            />
            <label className="check-row">
              <input type="checkbox" checked={sinkConfig.writeFile === true} onChange={(event) => setSinkConfig({ writeFile: event.target.checked })} />
              同时保存到文件
            </label>
          </div>
        )}

        {nodeKind.corePanel === "subgraph" && (
          <div className="field" data-testid="focus-subgraph-editor">
            <span>关联子流程</span>
            <CalciteSelect
              value={String(subgraphConfig.targetGraphId ?? "")}
              ariaLabel="关联子流程"
              placeholder="— 选择子流程 —"
              options={[
                { value: "", label: "— 选择子流程 —" },
                ...server.workspaceGraphs
                  .filter((graph) => graph.graphId !== topology.id)
                  .map((graph) => ({ value: graph.graphId, label: graph.name || graph.graphId })),
              ]}
              onValueChange={(next) => setDraftPath("subgraph", { ...subgraphConfig, targetGraphId: next })}
            />
          </div>
        )}

        {nodeKind.showAcceptance && (
          <div className="field">
            <span style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              验收标准（每行一条）
              <button
                type="button"
                className="btn tiny"
                data-testid="focus-ai-acceptance"
                disabled={Boolean(aiBusy)}
                onClick={() => void draftFieldWithAi("acceptance")}
                style={{ marginLeft: "auto", borderColor: "var(--accent)", background: "color-mix(in srgb, var(--accent) 14%, transparent)", color: "var(--accent-ink, var(--accent))", fontWeight: 700 }}
              >
                {aiBusy === "acceptance" ? "生成中…" : <><UiIcon name="sparkles" size={10} /> AI 帮写/优化</>}
              </button>
            </span>
            <MarkdownField
              rows={5}
              value={acceptance.join("\n")}
              placeholder={"目标文件已真实保存\n自动化测试全部通过"}
              ariaLabel="验收标准"
              onChange={(next) =>
                setDraftPath("outputContract", {
                  ...asRecord(draft.outputContract),
                  acceptance: next.split(/\n/).map((line) => line.trim()).filter(Boolean),
                })
              }
            />
          </div>
        )}

        {aiDraft && (
          <div
            className="focus-ai-draft"
            data-testid="focus-ai-draft"
            style={{ border: "1px solid var(--accent-border)", background: "var(--accent-soft)", borderRadius: 10, padding: 9, display: "grid", gap: 6 }}
          >
            <span className="eyebrow" style={{ color: "var(--accent-ink)" }}>
              <UiIcon name="sparkles" size={11} /> AI 建议 · {formatConfigFieldName(aiDraft.field === "acceptance" ? "outputContract.criteria" : aiDraft.field)}
            </span>
            {aiDraft.rationale && <p className="hint" style={{ margin: 0, color: "var(--text-2)" }}>{aiDraft.rationale}</p>}
            <pre style={{ margin: 0, maxHeight: 160, overflow: "auto", whiteSpace: "pre-wrap", fontSize: 10, lineHeight: 1.55, color: "var(--text-1)", background: "var(--surface-1)", border: "1px solid var(--border)", borderRadius: 8, padding: 8 }}>
              {aiDraft.text}
            </pre>
            <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
              <button type="button" className="btn tiny ghost" onClick={() => setAiDraft(null)}>忽略</button>
              <button type="button" className="btn tiny primary" data-testid="focus-ai-adopt" onClick={adoptAiDraft}>采纳到草稿</button>
            </div>
          </div>
        )}

        {nodeKind.showTools && (
          <div className="focus-inline-fields">
            <label className="field compact">
              <span>失败最多重试次数</span>
              <input
                type="number"
                min={1}
                max={10}
                value={Number(asRecord(draft.retry).maxAttempts ?? 1)}
                onChange={(event) => setDraftPath("retry", { ...asRecord(draft.retry), maxAttempts: Number(event.target.value) })}
              />
            </label>
            <label className="field compact">
              <span>文件隔离方式</span>
              <CalciteSelect
                value={String(draft.workspaceIsolation ?? "shared")}
                ariaLabel="文件隔离方式"
                options={[
                  { value: "shared", label: "共享同一文件夹" },
                  { value: "worktree", label: "独立副本（互不干扰）" },
                ]}
                onValueChange={(next) => setDraftPath("workspaceIsolation", next)}
              />
            </label>
          </div>
        )}

        {nodeKind.showMountGrants && (
          <div className="field" data-testid="focus-mount-grants">
            <span>外部文件夹权限</span>
            {mounts.length === 0 ? (
              <p className="hint">当前项目还没有关联外部文件夹，可在左侧「素材库」添加。</p>
            ) : (
              mounts.map((mount) => {
                const grant = mountGrants.find((item) => item.alias === mount.alias);
                return (
                  <div key={mount.alias} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <label className="check-row" style={{ flex: "1 1 160px", minWidth: 0 }}>
                      <input
                        type="checkbox"
                        checked={Boolean(grant)}
                        onChange={(event) => toggleFocusMountGrant(mount, event.target.checked)}
                      />
                      <span className="mono" title={mount.path}>@{mount.alias}</span>
                    </label>
                    <CalciteSelect
                      compact
                      value={grant?.access ?? mount.access}
                      disabled={!grant}
                      ariaLabel={`${mount.alias} 权限`}
                      options={[
                        { value: "readonly", label: "仅查看" },
                        { value: "readwrite", label: "可读写" },
                      ]}
                      onValueChange={(next) =>
                        setDraftPath(
                          "mountGrants",
                          mountGrants.map((item) =>
                            item.alias === mount.alias ? { ...item, access: next as MountAccess } : item,
                          ),
                        )
                      }
                    />
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
      <footer className="focus-editor-foot">
        <span className="hint" style={{ margin: 0 }}>快捷键：Ctrl+S 保存 · Alt+←/→ 切换节点 · Esc 关闭</span>
      </footer>
    </section>
  );
}
