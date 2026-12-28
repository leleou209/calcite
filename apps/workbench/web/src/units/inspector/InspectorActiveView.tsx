import { useState } from "react";
import { TriggerNodeInspector } from "../../components/TriggerNodeInspector.tsx";
import { readInspectorAutoOpen, writeInspectorAutoOpen } from "../../lib/canvas-prefs.ts";
import type { VerifierNodeConfig } from "../../types.ts";
import { diffLines } from "../../api/transport.ts";
import { IconPin, UiIcon } from "../../components/icons.tsx";
import { localizeNodeClass, localizePrefab, pickLocale } from "../../lib/i18n.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { MarkdownField, MarkdownView } from "../../components/MarkdownField.tsx";
import { isChamberBusUid } from "../../lib/port-wiring.ts";
import { NODE_CONFIG_SCHEMA } from "../../lib/prefab-diff.ts";
import { useInspectorNodeState } from "./useInspectorNodeState.ts";
import type { InspectorCore } from "./useInspectorCore.ts";
import { localizeInspectorTabLabel } from "./inspector-helpers.tsx";
import { createExposedControlsRenderers } from "./sections/NodeExposedControlsSection.tsx";
import { createSourceEditorRenderer } from "./sections/NodeSourceEditor.tsx";
import { createScriptAndGateRenderers } from "./sections/NodeScriptAndGateEditors.tsx";
import { createMediaGenRenderer } from "./sections/NodeMediaGenEditor.tsx";
import { createBundleAndWiringRenderers } from "./sections/NodeBundleAndWiringEditors.tsx";
import { createKnowledgeAndSubgraphRenderers } from "./sections/NodeKnowledgeAndSubgraphEditors.tsx";
import { createPortsAndMountsRenderers } from "./sections/NodePortsAndMountsSection.tsx";
import { createFieldControlRenderers, FieldOverrideDot } from "./sections/NodeFieldControls.tsx";
import { NodeAuthorityAndSpecialistSection } from "./sections/NodeAuthorityAndSpecialistSection.tsx";
import { NodeGateAndCollectionSection } from "./sections/NodeGateAndCollectionSection.tsx";
import { NodeToolsAndGuardrailsSection } from "./sections/NodeToolsAndGuardrailsSection.tsx";
import { NodePrefabLinkSection } from "./sections/NodePrefabLinkSection.tsx";
import { NodeRunResultSection } from "./sections/NodeRunResultSection.tsx";
import { FlowLoopNodeEditor, WorkBrowserNodeEditor, WorkTerminalNodeEditor } from "./sections/PersistentAppNodeEditors.tsx";
import { NodeGraphAgentSection } from "./sections/NodeGraphAgentSection.tsx";
import {
  NodePluginRuntimeSection,
  type ExternalAgentDraftConfig,
  type McpToolNodeDraftConfig,
} from "./sections/NodePluginRuntimeSection.tsx";

export function InspectorActiveView({ core }: { core: InspectorCore }) {
  const [autoOpenPin, setAutoOpenPin] = useState<boolean>(() => readInspectorAutoOpen());
  const ctx = useInspectorNodeState(core);
  const {
    props, locale, selectedNode, server, transport, draft,
    gatePayload, setGatePayload, gateReason, setGateReason, gateBusy, confirmDialog,
    saveState, aiDraft, setAiDraft, resettingSession, pendingRef, isComposingRef,
    editingFocusRef, prefab, waitingGate, meta, flushPending, flushPendingDraft,
    adoptAiDraft, effectivePortsCount, overrideFields, setDraftPath, isTextInputEl, kindSpec, nodeClass,
    classSpec, isDedicatedClassPanel, verifierConfig, setVerifierConfig,
    isComparePicker, supportsSessionReset, showCodeEditorButton, classTabs, cleanTab
  } = ctx;

  const scrollToPrefabSection = (): void => {
    const scrollNow = (): void => {
      if (typeof document === "undefined") return;
      const el = document.querySelector('[data-testid="inspector-unity-prefab-section"]');
      if (el instanceof HTMLElement) {
        el.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    };
    if (cleanTab !== "config") {
      props.interactionStore.setInspectorTab("config");
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => requestAnimationFrame(scrollNow));
      }
    } else {
      scrollNow();
    }
  };
  const prefabDisplayName = prefab ? (localizePrefab(prefab, locale).name || prefab.name || prefab.id) : undefined;
  const prefabVersion = selectedNode.syncedPrefabVersion ?? prefab?.version ?? 1;
  const hasPrefabLink = Boolean(selectedNode.prefabId);

  const { renderExposedControlsSection, resolveAttachmentPreviewUrl } = createExposedControlsRenderers(ctx);
  const { renderSourceEditor } = createSourceEditorRenderer(ctx);
  const { renderScriptEditor, renderGateEditor, renderSinkEditor } = createScriptAndGateRenderers(ctx);
  const { renderMediaGenEditor } = createMediaGenRenderer(ctx);
  const { renderBundleOpsEditor, renderWiringEditor } = createBundleAndWiringRenderers(ctx);
  const { renderKnowledgeEditor, renderQuotaLoopCard, renderSubgraphEditor } = createKnowledgeAndSubgraphRenderers(ctx);
  const { renderInputPortsPolicySection, renderMountGrants, answerGate } = createPortsAndMountsRenderers(ctx);
  const { renderControl, shouldShowField, renderField, resetSession } = createFieldControlRenderers(ctx);

  return (
    <div
      className="insp-body"
      data-testid="inspector-panel"
      data-node-class={nodeClass}
      onKeyDownCapture={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          event.stopPropagation();
          void flushPendingDraft().finally(() => {
            if (typeof window !== "undefined") {
              window.dispatchEvent(new CustomEvent("calcite:save-snapshot"));
            }
          });
        }
      }}
      onCompositionStartCapture={() => {
        isComposingRef.current = true;
      }}
      onCompositionEndCapture={() => {
        isComposingRef.current = false;
        if (!editingFocusRef.current && pendingRef.current) {
          void flushPending();
        }
      }}
      onFocusCapture={(event) => {
        if (isTextInputEl(event.target)) {
          editingFocusRef.current = true;
        }
      }}
      onBlurCapture={(event) => {
        if (!isTextInputEl(event.target)) return;
        editingFocusRef.current = false;
        if (!isComposingRef.current && pendingRef.current) {
          void flushPending();
        }
      }}
    >
      <header
        className="insp-head clean-head"
        style={{ background: "var(--surface-1)", borderBottomColor: "var(--border)", color: "var(--text-1)" }}
      >
        <div className="insp-head-top-row">
          <div className="insp-title-row">
            <span
              className={`prim ${selectedNode.primitive}`}
              style={
                isChamberBusUid(selectedNode.uid)
                  ? undefined
                  : {
                      background: `color-mix(in srgb, ${classSpec.color} 14%, var(--surface-2))`,
                      color: `color-mix(in srgb, ${classSpec.color} 38%, var(--text-1))`,
                      borderColor: `color-mix(in srgb, ${classSpec.color} 42%, var(--border))`,
                    }
              }
            >
              {isChamberBusUid(selectedNode.uid)
                ? pickLocale(locale, "总排", "Bus")
                : isComparePicker
                  ? pickLocale(locale, "对比台", "Compare")
                  : locale === "en-US"
                    ? localizeNodeClass(nodeClass, locale)
                    : classSpec.shortTag}
            </span>
            <input
              className="insp-inline-title"
              data-testid="inspector-node-title"
              aria-label={pickLocale(locale, "节点名称", "Node Name")}
              value={String(draft.label ?? "")}
              placeholder={(prefab ? localizePrefab(prefab, locale).name : undefined) ?? selectedNode.uid}
              readOnly={isChamberBusUid(selectedNode.uid)}
              onChange={(event) => {
                if (!isChamberBusUid(selectedNode.uid)) setDraftPath("label", event.target.value);
              }}
            />
          </div>
          <div className="insp-head-actions">
            <span
              className={`insp-save-dot ${saveState}`}
              data-testid="inspector-save-status"
              title={
                saveState === "dirty"
                  ? pickLocale(locale, "编辑中：失焦或按 Ctrl+S 自动同步草稿", "Editing: syncs draft on blur or Ctrl+S")
                  : saveState === "saving"
                    ? pickLocale(locale, "正在同步草稿…", "Syncing draft…")
                    : saveState === "error"
                      ? pickLocale(locale, "草稿同步失败，请重试", "Draft sync failed; please retry")
                      : pickLocale(locale, "改动已自动写入草稿；按 Ctrl+S 或点顶栏「保存版本」创建历史版本", "Changes auto-saved to draft; press Ctrl+S or Save Version to create a snapshot")
              }
            >
              {saveState === "dirty"
                ? pickLocale(locale, "待同步", "Unsynced")
                : saveState === "saving"
                  ? pickLocale(locale, "同步中…", "Syncing…")
                  : saveState === "error"
                    ? pickLocale(locale, "同步失败", "Sync Error")
                    : pickLocale(locale, "草稿已同步", "Synced")}
            </span>
            {meta?.pin?.pinned && (
              <span className="pin-badge">
                <IconPin size={10} /> {pickLocale(locale, "已锁定", "Pinned")}
              </span>
            )}
            {supportsSessionReset && (
              <button
                type="button"
                className="icon-btn lite"
                data-testid="inspector-reset-session-btn"
                disabled={resettingSession}
                aria-label={
                  resettingSession
                    ? pickLocale(locale, "正在重置对话", "Resetting session")
                    : pickLocale(locale, "重置对话", "Reset Session")
                }
                title={pickLocale(
                  locale,
                  "重置对话上下文（清空该节点的多轮 AI 会话记忆，保留节点配置与历史产物）",
                  "Reset conversation memory (clears multi-turn AI session while keeping config and outputs)",
                )}
                onClick={() => void resetSession()}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                  <path d="M21 3v6h-6" />
                </svg>
              </button>
            )}
            {showCodeEditorButton && (
              <button
                type="button"
                className="icon-btn lite"
                data-testid="inspector-open-editor-btn"
                title={pickLocale(locale, "在大窗口编辑器中打开此节点", "Open in Full Editor")}
                onClick={() => {
                  if (pendingRef.current) void flushPending();
                  if (props.onOpenEditor) props.onOpenEditor(selectedNode.uid);
                  else window.dispatchEvent(new CustomEvent("calcite:open-editor", { detail: { nodeUid: selectedNode.uid } }));
                }}
              >
                &lt;/&gt;
              </button>
            )}
            {props.onClose && (
              <>
                <button
                  type="button"
                  className={`icon-btn lite${autoOpenPin ? " active" : ""}`}
                  data-testid="inspector-auto-open-btn"
                  aria-pressed={autoOpenPin}
                  aria-label={pickLocale(locale, "单击节点自动打开属性栏", "Auto-open Inspector on node click")}
                  title={
                    autoOpenPin
                      ? pickLocale(locale, "已开启：单击任意节点自动打开属性栏（点击关闭）", "Enabled: single-clicking any node opens Inspector (click to disable)")
                      : pickLocale(locale, "钉住自动打开：单击节点即展开属性栏", "Pin auto-open: single-click any node to open Inspector")
                  }
                  onClick={() => {
                    const next = !autoOpenPin;
                    setAutoOpenPin(next);
                    writeInspectorAutoOpen(next);
                  }}
                >
                  <IconPin size={12} />
                </button>
                <button
                  type="button"
                  className="icon-btn lite"
                  data-testid="inspector-close-btn"
                  aria-label={pickLocale(locale, "关闭节点属性", "Close Inspector")}
                  title={pickLocale(locale, "关闭节点属性", "Close Inspector")}
                  onClick={() => {
                    editingFocusRef.current = false;
                    isComposingRef.current = false;
                    if (pendingRef.current) void flushPending();
                    props.onClose?.();
                  }}
                >
                  <UiIcon name="close" size={12} />
                </button>
              </>
            )}
          </div>
        </div>
        {!isChamberBusUid(selectedNode.uid) && (
          <div className="inspector-inheritance-subtitle" data-testid="inspector-inheritance-subtitle">
            {prefab ? (
              <>
                <span className="inspector-inheritance-meta">
                  <span className="inspector-inheritance-origin">
                    {pickLocale(
                      locale,
                      `本产线节点 · 源自「${prefabDisplayName}」v${prefabVersion} · `,
                      `Pipeline node · From "${prefabDisplayName}" v${prefabVersion} · `,
                    )}
                  </span>
                  <button
                    type="button"
                    className={`inspector-inheritance-pill ${overrideFields.length > 0 ? "has-overrides" : ""}`}
                    data-testid="inspector-inheritance-status-pill"
                    onClick={scrollToPrefabSection}
                    title={pickLocale(locale, "跳转查看预制件关联与节点覆写", "Jump to prefab link & node overrides")}
                  >
                    {overrideFields.length === 0
                      ? pickLocale(locale, "跟随预制件", "Follows prefab")
                      : pickLocale(locale, `已覆写 ${overrideFields.length} 项`, `${overrideFields.length} overridden`)}
                  </button>
                </span>
                <button
                  type="button"
                  className="inspector-factory-micro-link"
                  data-testid="inspector-header-factory-link"
                  title={pickLocale(locale, "在预制件工厂中编辑", "Edit in Prefab Factory")}
                  onClick={() => {
                    if (props.onOpenInFactory) {
                      props.onOpenInFactory(prefab.id);
                    } else {
                      props.interactionStore.setSection("studio", "prefabs");
                    }
                  }}
                >
                  <span>{pickLocale(locale, "工厂", "Factory")}</span>
                  <UiIcon name="external-link" size={10} />
                </button>
              </>
            ) : (
              <span className="inspector-inheritance-origin">
                {pickLocale(locale, "本产线独立节点 · 未关联预制件", "Standalone pipeline node · Unlinked")}
              </span>
            )}
          </div>
        )}
      </header>

      {props.timeTravelSeq !== null && props.timeTravelSeq !== undefined && (
        <div
          className="timetravel-banner insp-timetravel-global-banner"
          data-testid="inspector-timetravel-banner"
          role="status"
        >
          <span>
            {pickLocale(
              locale,
              `历史回放 · 第 ${props.timeTravelSeq} 步`,
              `Time Travel · Step #${props.timeTravelSeq}`,
            )}
          </span>
          {cleanTab !== "slots" && (
            <button
              type="button"
              className="btn tiny"
              data-testid="inspector-timetravel-view-slots-btn"
              onClick={() => props.interactionStore.setInspectorTab("slots")}
            >
              {pickLocale(locale, "查看此步输出", "View Step Output")}
            </button>
          )}
        </div>
      )}

      {waitingGate && (
        <section className="inline-gate">
          <span className="eyebrow">{pickLocale(locale, "等待人工确认", "HUMAN APPROVAL REQUIRED")}</span>
          <MarkdownView compact content={waitingGate.prompt} />
          <MarkdownField
            rows={4}
            ariaLabel={pickLocale(locale, "待确认内容", "Pending Payload")}
            value={gatePayload}
            placeholder={pickLocale(locale, "点击查看或编辑待确认内容", "Click to view or edit payload")}
            onChange={(next) => setGatePayload(next)}
          />
          <label className="field compact">
            <span>{pickLocale(locale, "打回理由", "Rejection Reason")}</span>
            <input value={gateReason} onChange={(e) => setGateReason(e.target.value)} />
          </label>
          <div className="row-actions">
            <button className="btn small primary" disabled={gateBusy} onClick={() => void answerGate(gatePayload !== waitingGate.currentPayload ? "edit_and_approve" : "approve")}>
              {pickLocale(locale, "批准并继续", "Approve & Continue")}
            </button>
            <button className="btn small warn" disabled={gateBusy} onClick={() => void answerGate("reject")}>
              {pickLocale(locale, "打回", "Reject")}
            </button>
            {waitingGate.options?.map((option) => (
              <button key={option} className="btn tiny" disabled={gateBusy} onClick={() => void answerGate("route", option)}>
                {pickLocale(locale, `路由 ${option}`, `Route: ${option}`)}
              </button>
            ))}
          </div>
        </section>
      )}

      <nav
        className={`insp-tabs inspector-tabs-${classTabs.length}`}
        role="tablist"
        data-testid="inspector-tabs"
        style={{ gridTemplateColumns: `repeat(${classTabs.length}, minmax(0, 1fr))` }}
      >
        {classTabs.map(({ id, label }) => {
          const localizedLabel = localizeInspectorTabLabel(id, label, locale);
          const displayLabel =
            id === "io"
              ? !classSpec.allowInputPorts
                ? `${localizedLabel} (${effectivePortsCount.outCount})`
                : !classSpec.allowOutputPorts
                  ? `${localizedLabel} (${effectivePortsCount.inCount})`
                  : `${localizedLabel} (${effectivePortsCount.inCount}/${effectivePortsCount.outCount})`
              : localizedLabel;
          return (
            <button
              key={id}
              role="tab"
              aria-selected={cleanTab === id}
              className="tab"
              data-testid={`inspector-tab-${id}`}
              onClick={() => {
                props.interactionStore.setInspectorTab(id);
              }}
            >
              {displayLabel}
            </button>
          );
        })}
      </nav>

      {cleanTab === "config" && (
        <div className="insp-pane">
          {(() => {
            const schema = (path: string) => NODE_CONFIG_SCHEMA.find((field) => field.path === path)!;
            const commonTools = ["read", "write", "edit", "bash", "grep", "find", "ls", "ask_human", "judge_decision", "submit_plan"];
            const activeTools = Array.isArray(draft.tools) ? draft.tools : [];
            const hasWriteTool = activeTools.some((t) => ["write", "edit", "bash"].includes(t));
            const currentPreset: "chat" | "readonly" | "readwrite" =
              activeTools.length === 0 ? "chat" : hasWriteTool ? "readwrite" : "readonly";
            const applyToolPreset = (preset: "chat" | "readonly" | "readwrite"): void => {
              if (preset === "chat") {
                setDraftPath("tools", [], { immediate: true });
              } else if (preset === "readonly") {
                setDraftPath(
                  "tools",
                  selectedNode.primitive === "judge"
                    ? ["read", "grep", "find", "ls", "ask_human", "judge_decision"]
                    : ["read", "grep", "find", "ls", "ask_human"],
                  { immediate: true },
                );
              } else {
                setDraftPath("tools", ["read", "write", "edit", "bash", "grep", "find", "ls", "ask_human", "submit_plan"], { immediate: true });
              }
            };
            const toggleTool = (tool: string): void => {
              const next = activeTools.includes(tool)
                ? activeTools.filter((item) => item !== tool)
                : [...activeTools, tool];
              setDraftPath("tools", next, { immediate: true });
            };
            const draftBox = (field: "persona" | "acceptance") => {
              if (!aiDraft || aiDraft.field !== field) return null;
              const preview = diffLines(aiDraft.before, aiDraft.after);
              return (
                <div className="ai-draft-box">
                  <header>
                    <b style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><UiIcon name="sparkles" size={11} /> {pickLocale(locale, "AI 草稿建议", "AI Draft Suggestion")}</b>
                    <span className="mono">+{preview.added.length} / −{preview.removed.length}</span>
                  </header>
                  {aiDraft.rationale && <p className="hint">{aiDraft.rationale}</p>}
                  <pre>
                    {preview.removed.map((line, index) => (
                      <span key={`d-${index}`} className="diff-line del">− {line || " "}</span>
                    ))}
                    {preview.added.map((line, index) => (
                      <span key={`a-${index}`} className="diff-line add">+ {line || " "}</span>
                    ))}
                  </pre>
                  <div className="row-actions">
                    <button className="btn tiny primary" onClick={adoptAiDraft}>{pickLocale(locale, "采纳", "Adopt")}</button>
                    <button className="btn tiny ghost" onClick={() => setAiDraft(null)}>{pickLocale(locale, "放弃", "Discard")}</button>
                  </div>
                </div>
              );
            };
            return (
              <>
                {renderExposedControlsSection()}
                <section className="insp-section clean-core">
                  {(nodeClass === "media_image" || nodeClass === "media_video") &&
                    renderMediaGenEditor(renderControl(schema("model")))}
                  {nodeClass === "bundle_ops" && renderBundleOpsEditor()}
                  {nodeClass === "knowledge" && renderKnowledgeEditor()}
                  {nodeClass === "wiring" && renderWiringEditor()}
                  {nodeClass === "trigger" && draft.trigger && server.activeGraphId && (
                    <TriggerNodeInspector
                      nodeUid={selectedNode.uid}
                      graphId={server.activeGraphId}
                      trigger={draft.trigger}
                      transport={transport}
                      onPatchTrigger={(patch) => {
                        setDraftPath("trigger", { ...(draft.trigger ?? {}), ...patch }, { immediate: true });
                      }}
                    />
                  )}
                  {nodeClass === "work_terminal" && (
                    <WorkTerminalNodeEditor
                      locale={locale}
                      value={draft.workTerminal}
                      onChange={(next, opts) => setDraftPath("workTerminal", next, opts)}
                    />
                  )}
                  {nodeClass === "work_browser" && (
                    <WorkBrowserNodeEditor
                      locale={locale}
                      value={draft.workBrowser}
                      onChange={(next, opts) => setDraftPath("workBrowser", next, opts)}
                    />
                  )}
                  {nodeClass === "flow_loop" && (
                    <FlowLoopNodeEditor
                      locale={locale}
                      value={draft.flowLoop}
                      onChange={(next, opts) => setDraftPath("flowLoop", next, opts)}
                    />
                  )}
                  <NodeGraphAgentSection
                    locale={locale}
                    primitive={selectedNode.primitive}
                    stepMode={draft.stepMode}
                    stateBinding={draft.stateBinding}
                    interrupt={draft.interrupt}
                    toolNode={draft.toolNode}
                    blackboardKeys={Object.keys(props.topology.blackboard ?? {})}
                    onOpenBlackboard={() => window.dispatchEvent(new CustomEvent("calcite:force-open-blackboard"))}
                    onChangeStepMode={(next) => setDraftPath("stepMode", next, { immediate: true })}
                    onChangeStateBinding={(next) => setDraftPath("stateBinding", next, { immediate: true })}
                    onChangeInterrupt={(next) => setDraftPath("interrupt", next, { immediate: true })}
                    onChangeToolNode={(next) => setDraftPath("toolNode", next, { immediate: true })}
                  />
                  <NodePluginRuntimeSection
                    locale={locale}
                    prefabId={selectedNode.prefabId}
                    externalAgent={(draft as Record<string, unknown>).externalAgent as ExternalAgentDraftConfig | undefined}
                    mcpToolNode={(draft as Record<string, unknown>).mcpToolNode as McpToolNodeDraftConfig | undefined}
                    mcpCatalog={core.mcpCatalog}
                    onChangeExternalAgent={(next, opts) => setDraftPath("externalAgent", next, opts)}
                    onChangeMcpToolNode={(next, opts) => setDraftPath("mcpToolNode", next, opts)}
                  />

                  {!isDedicatedClassPanel && kindSpec.corePanel === "ai" && (
                    <>
                      {nodeClass === "verifier" && (
                        <div className="field schema-field" data-testid="inspector-verifier-mode">
                          <span className="field-label">
                            {pickLocale(locale, "验收引擎模式", "Verification Mode")}
                            <FieldOverrideDot active={hasPrefabLink && overrideFields.includes("verifier")} locale={locale} fieldKey="verifier" />
                          </span>
                          <div className="seg-control full cols-2" role="group" aria-label={pickLocale(locale, "验收引擎模式", "Verification Mode")}>
                            {([
                              ["ai_verify", pickLocale(locale, "AI 自动验收", "AI Auto Verify")],
                              ["compare_picker", pickLocale(locale, "人工对比挑选", "Human Compare & Pick")],
                            ] as const).map(([modeId, modeLabel]) => (
                              <button
                                key={modeId}
                                type="button"
                                className={`seg-btn ${(verifierConfig.mode ?? "ai_verify") === modeId ? "active" : ""}`}
                                onClick={() => setVerifierConfig({ mode: modeId }, { immediate: true })}
                              >
                                {modeLabel}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                      {isComparePicker ? (
                        <div
                          className="field schema-field"
                          data-testid="inspector-compare-picker-panel"
                          style={{
                            display: "grid",
                            gap: 8,
                            padding: "9px 10px",
                            borderRadius: 10,
                            border: "1px solid color-mix(in srgb, var(--coral) 40%, var(--border))",
                            background: "color-mix(in srgb, var(--coral) 8%, var(--surface-2))",
                            color: "var(--text-1)",
                          }}
                        >
                          <div style={{ display: "grid", gap: 4 }}>
                            <span className="field-label">{pickLocale(locale, "对比展示视图", "Comparison View")}</span>
                            <CalciteSelect
                              value={String(verifierConfig.compareView ?? "side_by_side")}
                              ariaLabel={pickLocale(locale, "对比展示视图", "Comparison View")}
                              options={[
                                { value: "side_by_side", label: pickLocale(locale, "并排对比", "Side-by-Side") },
                                { value: "diff", label: pickLocale(locale, "逐行差异对比", "Line-by-Line Diff") },
                                { value: "gallery", label: pickLocale(locale, "图片 / 媒体画廊", "Image / Media Gallery") },
                              ]}
                              onValueChange={(next) =>
                                setVerifierConfig({ compareView: next as VerifierNodeConfig["compareView"] }, { immediate: true })
                              }
                            />
                          </div>
                          <div style={{ display: "grid", gap: 4 }}>
                            <span className="field-label">{pickLocale(locale, "人工择优模式", "Selection Mode")}</span>
                            <CalciteSelect
                              value={String(verifierConfig.selectionMode ?? "single")}
                              ariaLabel={pickLocale(locale, "人工择优模式", "Selection Mode")}
                              options={[
                                { value: "single", label: pickLocale(locale, "单选胜出放行", "Single Winner") },
                                { value: "multi", label: pickLocale(locale, "多选合并放行", "Multi-Select Merge") },
                              ]}
                              onValueChange={(next) =>
                                setVerifierConfig({ selectionMode: next as VerifierNodeConfig["selectionMode"] }, { immediate: true })
                              }
                            />
                          </div>
                          <p className="hint" style={{ margin: 0 }}>
                            {pickLocale(locale, "运行到这里会暂停，并汇总所有候选结果供你并排挑选，不消耗 AI 额度。", "Pauses here and presents all candidates side-by-side for selection with zero AI token cost.")}
                          </p>
                        </div>
                      ) : (
                        <>
                          <NodeAuthorityAndSpecialistSection ctx={ctx} />
                          <NodeGateAndCollectionSection ctx={ctx} />
                          <NodeToolsAndGuardrailsSection
                            ctx={ctx}
                            schema={schema}
                            activeTools={activeTools}
                            commonTools={commonTools}
                            hasWriteTool={hasWriteTool}
                            currentPreset={currentPreset}
                            applyToolPreset={applyToolPreset}
                            toggleTool={toggleTool}
                            draftBox={draftBox}
                            renderControl={renderControl}
                            renderMountGrants={renderMountGrants}
                          />
                        </>
                      )}
                      {nodeClass === "verifier" && renderQuotaLoopCard()}
                    </>
                  )}

                  {!isDedicatedClassPanel && (isChamberBusUid(selectedNode.uid) ? (
                    <div className="field schema-field" data-testid="inspector-chamber-bus-banner" style={{ display: "grid", gap: 8 }}>
                      <span className="field-label">
                        {selectedNode.uid === "__chamber_in__"
                          ? pickLocale(locale, "子流程入口", "Chamber Input Bus")
                          : pickLocale(locale, "子流程出口", "Chamber Output Bus")}
                      </span>
                      <p className="hint" style={{ margin: 0 }}>
                        {pickLocale(
                          locale,
                          "所有接口都会与外层子流程节点实时同步。你可以直接在画布上点删除按钮移除多余接口，或切换到「输入输出」页签批量增删与改名。",
                          "All pins stay synced with the outer Chamber node. Remove extra pins directly on canvas or manage them in Inputs & Outputs.",
                        )}
                      </p>
                      <button
                        type="button"
                        className="btn small primary"
                        data-testid="inspector-bus-goto-io"
                        onClick={() => props.interactionStore.setInspectorTab("io")}
                      >
                        {pickLocale(locale, "前往「输入输出」管理接口 →", "Manage Ports in Inputs & Outputs →")}
                      </button>
                    </div>
                  ) : (
                    <>
                      {kindSpec.showSourceEditor && renderSourceEditor()}
                      {kindSpec.showScriptEditor && renderScriptEditor()}
                      {kindSpec.showGateEditor && renderGateEditor()}
                      {kindSpec.showSinkEditor && renderSinkEditor()}
                      {kindSpec.corePanel === "subgraph" && renderSubgraphEditor()}
                    </>
                  ))}
                </section>

                {renderInputPortsPolicySection()}

                <NodePrefabLinkSection ctx={ctx} shouldShowField={shouldShowField} renderField={renderField} />
              </>
            );
          })()}
        </div>
      )}

      <NodeRunResultSection ctx={ctx} resolveAttachmentPreviewUrl={resolveAttachmentPreviewUrl} />
      {confirmDialog.dialog}
    </div>
  );
}
