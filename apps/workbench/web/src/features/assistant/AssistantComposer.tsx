/**
 * U06 assistant —— 底部输入区（反重力式无边界通透一体框、紧凑模型/模式触发器、内嵌按需附件条、IME 安全渐进增高文本框）。
 *
 * 100% 保留：
 * - B2 中文输入法组合态守卫（nativeEvent.isComposing + composingRef + keyCode）；
 * - B1 无打开产线禁用与提示；
 * - 现代 CSS `field-sizing: content` 随输入渐进增高 + 旧引擎 `scrollHeight` 轻量兜底。
 */
import { useLayoutEffect, useState, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent, type MutableRefObject, type RefObject } from "react";
import {
  basenameOfPath,
  type AssistantContextRef,
  type AssistantImageAttachment,
  type AssistantPermissionTier,
} from "../../api/transport.ts";
import { shouldSubmitAssistantOnEnter } from "../../components/assistant-composer-logic.ts";
import { SelectionCardsBar } from "../../components/annotations/SelectionCardsBar.tsx";
import { AttachmentIcon, UiIcon } from "../../components/icons.tsx";
import type { buildModelClassMap } from "../../lib/model-class-view.ts";
import type { MountTreeEntry, Topology } from "../../types.ts";
import type {
  DraftBudgetBreakdown,
  SelectionDraftState,
  SelectionRef,
  SelectionRelation,
  SelectionDeliveryMode,
  SelectionConversationMode,
  AssetIsolationPolicy,
} from "../annotations/index.ts";
import { AssistantMediaPicker } from "./AssistantMediaPicker.tsx";
import {
  AssistantMentionMenu,
  buildMentionCandidates,
  extractActiveAtQuery,
  type MentionCandidate,
} from "./AssistantMentionMenu.tsx";
import {
  AssistantSlashMenu,
  DEFAULT_CLIENT_SLASH_COMMANDS,
  extractActiveSlashQuery,
  filterSlashCommands,
  formatSlashInsertText,
} from "./AssistantSlashMenu.tsx";
import { AssistantModelPicker } from "./AssistantModelPicker.tsx";
import { AssistantPermissionPopover } from "./AssistantPermissionPopover.tsx";
import {
  AssistantForegroundAgentPicker,
  resolveForegroundAgentDisplay,
} from "./AssistantForegroundAgentPicker.tsx";
import type { AssistantSubagentView, ExternalCliEntryView, SlashCommandView } from "./assistant-agents-api.ts";
import type {
  AssistantModelProviderGroup,
  AssistantPermissionTierMeta,
  EffectiveAssistantModel,
} from "./hud-helpers.ts";
import {
  formatPastedDocSize,
  shouldConvertPastedTextToDocument,
  type PastedTextDocument,
} from "./pasted-document-logic.ts";

const COMPOSER_MIN_HEIGHT_PX = 60;
const COMPOSER_MAX_HEIGHT_PX = 240;

export interface AssistantComposerProps {
  L: (zh: string, en: string) => string;
  composerRef: RefObject<HTMLTextAreaElement>;
  composingRef: MutableRefObject<boolean>;
  input: string;
  setInput: (value: string) => void;
  hasActiveGraph: boolean;
  legacyMode: boolean;
  streaming: boolean;
  busy: boolean;
  draftDiffBusy?: boolean;
  contextRefs?: AssistantContextRef[];
  manualRefs: AssistantContextRef[];
  onRemoveManualRef: (ref: AssistantContextRef) => void;
  attachments: AssistantImageAttachment[];
  attachmentPreviews?: Record<string, string>;
  resolveAttachmentThumb?: (uri: string) => string | null;
  onPreviewImage?: (src: string, name: string) => void;
  onRemoveAttachment: (uri: string) => void;
  onPasteImageFiles?: (files: readonly File[]) => void;
  pastedDocs: PastedTextDocument[];
  onInspectPastedDoc: (id: string) => void;
  onRemovePastedDoc: (id: string) => void;
  onAttachPastedText: (text: string) => boolean;
  onComposerContextMenu: (event: ReactMouseEvent<HTMLTextAreaElement>) => void;
  annotationDraft: SelectionDraftState;
  annotationBudget?: DraftBudgetBreakdown;
  brokenOrdinals: number[];
  cropOnlyConflicts: string[];
  unboundScope: boolean;
  targetThreadTitle?: string;
  mediaPickerOpen: boolean;
  attachTab: "files" | "images" | "context";
  setAttachTab: (tab: "files" | "images" | "context") => void;
  workspaceEntriesLoading: boolean;
  workspaceEntries: Array<{ alias: string; entry: MountTreeEntry }>;
  onRefreshWorkspaceEntries?: () => void;
  mediaLoading: boolean;
  mediaCandidates: Array<{ alias: string; entry: MountTreeEntry }>;
  mediaUriDraft: string;
  setMediaUriDraft: (value: string) => void;
  topology: Topology | null;
  selectedNodeUid: string | null;
  selectedNodeLabel: string | null;
  activeRunId?: string | null;
  errorDiagnostics: Array<{ code: string; message: string }>;
  onAddRef: (ref: AssistantContextRef) => void;
  onAddAttachment: (att: AssistantImageAttachment) => void;
  onAddManualImageUri: () => void;
  onToggleMediaPicker: () => void;
  onCloseMediaPicker: () => void;
  tierPopoverOpen: boolean;
  currentTierMeta: AssistantPermissionTierMeta;
  permissionTier: AssistantPermissionTier;
  onSelectPermissionTier: (tier: AssistantPermissionTier) => void;
  onToggleTierPopover: () => void;
  onCloseTierPopover: () => void;
  foregroundAgentId?: string;
  foregroundPopoverOpen?: boolean;
  assistantAgents?: readonly AssistantSubagentView[];
  externalClis?: readonly ExternalCliEntryView[];
  switchingForegroundAgent?: boolean;
  onToggleForegroundPopover?: () => void;
  onCloseForegroundPopover?: () => void;
  onSelectForegroundAgent?: (agentId: string) => void;
  onOpenAgentStudio?: () => void;
  modelPopoverOpen: boolean;
  selectableModelGroups: AssistantModelProviderGroup[];
  activeModelDisplay: EffectiveAssistantModel | null;
  modelClassMap: ReturnType<typeof buildModelClassMap>;
  switchingModel: boolean;
  onSelectModel: (providerId: string, modelId: string) => void;
  onToggleModelPopover: () => void;
  onCloseModelPopover: () => void;
  onOpenSettings: () => void;
  onMakeDraft?: (field: "persona" | "acceptance") => void;
  slashCommands?: readonly SlashCommandView[];
  onOpenNewSlashModal?: () => void;
  onEditCustomSkill?: (cmd: SlashCommandView) => void;
  onDeleteCustomSkill?: (cmd: SlashCommandView) => void;
  onOpenSkillSource?: (cmd: SlashCommandView) => void;
  onSend: () => void;
  onStop: () => void;
  onInspectDraftItem: (item: SelectionRef) => void;
  onInspectDraftCompare: () => void;
  onUpdateDraftInstruction: (id: string, instr: string) => void;
  onSetDraftAssetIsolation: (id: string, policy: AssetIsolationPolicy) => void;
  onRemoveDraftItem: (id: string) => void;
  onUndoRemoveDraftItem: () => void;
  onAddDraftRelation: (rel: SelectionRelation) => void;
  onRemoveDraftRelation: (idx: number) => void;
  onSetDraftDelivery: (delivery: SelectionDeliveryMode) => void;
  onSetDraftMode: (mode: SelectionConversationMode) => void;
  onSetDraftAllowActions: (allow: boolean) => void;
}

export function AssistantComposer(props: AssistantComposerProps) {
  const { L, input, hasActiveGraph, legacyMode, streaming, busy, attachments, manualRefs, pastedDocs, currentTierMeta, activeModelDisplay } = props;
  const fgDisplay = resolveForegroundAgentDisplay(
    props.foregroundAgentId ?? "builtin:assistant",
    props.assistantAgents ?? [],
    props.externalClis ?? [],
    L,
  );
  const [imageDragOver, setImageDragOver] = useState(false);
  const [mentionMatch, setMentionMatch] = useState<{ start: number; end: number; query: string } | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [slashMatch, setSlashMatch] = useState<{ start: number; end: number; query: string } | null>(null);
  const [slashIdx, setSlashIdx] = useState(0);
  const effectiveSlashCommands = props.slashCommands && props.slashCommands.length > 0 ? props.slashCommands : DEFAULT_CLIENT_SLASH_COMMANDS;
  const attachCount = attachments.length + manualRefs.length + pastedDocs.length;
  const canSend = (Boolean(input.trim()) || pastedDocs.length > 0 || attachments.length > 0 || props.annotationDraft.items.length > 0) && !busy;

  const flatWorkspaceEntries = props.workspaceEntries.map((w) => w.entry);

  const applySlashCommand = (cmd: SlashCommandView): void => {
    const inserted = formatSlashInsertText(cmd);
    props.setInput(inserted);
    setSlashMatch(null);
    setSlashIdx(0);
    requestAnimationFrame(() => {
      const ta = props.composerRef.current;
      if (ta) { ta.focus(); ta.setSelectionRange(inserted.length, inserted.length); }
    });
  };

  const applyMentionCandidate = (cand: MentionCandidate): void => {
    if (!mentionMatch) return;
    const nextVal = `${input.slice(0, mentionMatch.start)}${cand.insertText}${input.slice(mentionMatch.end)}`;
    const nextCaret = mentionMatch.start + cand.insertText.length;
    props.setInput(nextVal);
    if (cand.contextRef) props.onAddRef(cand.contextRef);
    setMentionMatch(null);
    setMentionIdx(0);
    requestAnimationFrame(() => {
      const ta = props.composerRef.current;
      if (ta) { ta.focus(); ta.setSelectionRange(nextCaret, nextCaret); }
    });
  };

  const extractImageFiles = (data: DataTransfer | null | undefined): File[] => {
    if (!data) return [];
    const found: File[] = [];
    if (data.items && data.items.length > 0) {
      for (const item of Array.from(data.items)) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const f = item.getAsFile();
          if (f) found.push(f);
        }
      }
    }
    if (found.length === 0 && data.files && data.files.length > 0) {
      for (const f of Array.from(data.files)) {
        if (f.type.startsWith("image/")) found.push(f);
      }
    }
    return found;
  };

  const handleTextareaPaste = (event: ReactClipboardEvent<HTMLTextAreaElement>): void => {
    const imageFiles = extractImageFiles(event.clipboardData);
    const pastedText = event.clipboardData?.getData("text/plain") ?? "";
    if (imageFiles.length > 0 && props.onPasteImageFiles) {
      props.onPasteImageFiles(imageFiles);
      if (!pastedText.trim()) {
        event.preventDefault();
        return;
      }
    }
    if (!pastedText || !shouldConvertPastedTextToDocument(pastedText)) return;
    if (props.onAttachPastedText(pastedText)) {
      event.preventDefault();
    }
  };

  const handleComposerDragOver = (event: ReactDragEvent<HTMLDivElement>): void => {
    const hasImg = Array.from(event.dataTransfer?.items ?? []).some(
      (item) => item.kind === "file" && item.type.startsWith("image/"),
    );
    if (!hasImg) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!imageDragOver) setImageDragOver(true);
  };

  const handleComposerDrop = (event: ReactDragEvent<HTMLDivElement>): void => {
    setImageDragOver(false);
    const imageFiles = extractImageFiles(event.dataTransfer);
    if (imageFiles.length === 0 || !props.onPasteImageFiles) return;
    event.preventDefault();
    event.stopPropagation();
    props.onPasteImageFiles(imageFiles);
  };

  // 现代浏览器/Electron 原生由 CSS `field-sizing: content` 零重排增高；仅在不支持时启用轻量 scrollHeight 兜底。
  useLayoutEffect(() => {
    const el = props.composerRef.current;
    if (!el) return;
    const supportsFieldSizing =
      typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");
    if (supportsFieldSizing) return;
    el.style.height = "auto";
    const nextHeight = Math.max(COMPOSER_MIN_HEIGHT_PX, Math.min(COMPOSER_MAX_HEIGHT_PX, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [input, props.composerRef]);

  return (
    <footer className="assistant-composer">
      <SelectionCardsBar
        draft={props.annotationDraft}
        budget={props.annotationBudget}
        brokenOrdinals={props.brokenOrdinals}
        cropConflicts={props.cropOnlyConflicts}
        unbound={props.unboundScope}
        targetThreadTitle={props.targetThreadTitle}
        onInspectItem={props.onInspectDraftItem}
        onInspectCompare={props.onInspectDraftCompare}
        onUpdateInstruction={props.onUpdateDraftInstruction}
        onSetAssetIsolation={props.onSetDraftAssetIsolation}
        onRemoveItem={props.onRemoveDraftItem}
        onUndoRemove={props.onUndoRemoveDraftItem}
        onAddRelation={props.onAddDraftRelation}
        onRemoveRelation={props.onRemoveDraftRelation}
        onSetDelivery={props.onSetDraftDelivery}
        onSetMode={props.onSetDraftMode}
        onSetAllowActions={props.onSetDraftAllowActions}
      />

      <div
        className={`composer-box${imageDragOver ? " is-image-drag-over" : ""}`}
        style={{ position: "relative" }}
        onDragOver={handleComposerDragOver}
        onDragLeave={() => setImageDragOver(false)}
        onDrop={handleComposerDrop}
      >
        {props.mediaPickerOpen && (
          <AssistantMediaPicker
            L={L}
            attachTab={props.attachTab}
            setAttachTab={props.setAttachTab}
            workspaceEntriesLoading={props.workspaceEntriesLoading}
            workspaceEntries={props.workspaceEntries}
            manualRefs={manualRefs}
            mediaLoading={props.mediaLoading}
            mediaCandidates={props.mediaCandidates}
            attachments={attachments}
            mediaUriDraft={props.mediaUriDraft}
            setMediaUriDraft={props.setMediaUriDraft}
            topology={props.topology}
            selectedNodeUid={props.selectedNodeUid}
            selectedNodeLabel={props.selectedNodeLabel}
            activeRunId={props.activeRunId}
            errorDiagnostics={props.errorDiagnostics}
            onAddRef={props.onAddRef}
            onAddAttachment={props.onAddAttachment}
            onAddManualImageUri={props.onAddManualImageUri}
            onClose={props.onCloseMediaPicker}
          />
        )}

        {!legacyMode && props.tierPopoverOpen && (
          <AssistantPermissionPopover
            L={L}
            permissionTier={props.permissionTier}
            onSelect={props.onSelectPermissionTier}
            onClose={props.onCloseTierPopover}
          />
        )}

        {!legacyMode && props.foregroundPopoverOpen && props.onSelectForegroundAgent && (
          <AssistantForegroundAgentPicker
            L={L}
            foregroundAgentId={props.foregroundAgentId ?? "builtin:assistant"}
            assistantAgents={props.assistantAgents ?? []}
            externalClis={props.externalClis ?? []}
            switching={props.switchingForegroundAgent}
            onSelect={props.onSelectForegroundAgent}
            onOpenStudio={() => props.onOpenAgentStudio?.()}
            onClose={() => props.onCloseForegroundPopover?.()}
          />
        )}

        {props.modelPopoverOpen && (
          <AssistantModelPicker
            L={L}
            selectableModelGroups={props.selectableModelGroups}
            activeModelDisplay={activeModelDisplay}
            modelClassMap={props.modelClassMap}
            switchingModel={props.switchingModel}
            onSelectModel={props.onSelectModel}
            onOpenSettings={props.onOpenSettings}
            onClose={props.onCloseModelPopover}
          />
        )}

        {attachCount > 0 && (
          <div className="composer-inline-attachments">
            {pastedDocs.map((doc) => (
              <span
                key={doc.id}
                className="assistant-pasted-doc-chip"
                data-testid="assistant-pasted-doc-chip"
                title={L(
                  `${doc.title}（${doc.filename} · ${doc.lineCount} 行 · ${formatPastedDocSize(doc.byteSize)}）— 点击预览或编辑`,
                  `${doc.title} (${doc.filename} · ${doc.lineCount} lines · ${formatPastedDocSize(doc.byteSize)}) — Click to preview or edit`,
                )}
              >
                <button
                  type="button"
                  className="pasted-doc-chip-main"
                  onClick={() => props.onInspectPastedDoc(doc.id)}
                >
                  <UiIcon
                    name={doc.kind === "code" ? "code" : doc.kind === "json" ? "braces" : doc.kind === "log" ? "terminal" : "file-text"}
                    size={12}
                  />
                  <span className="pasted-doc-chip-title">{doc.title}</span>
                  <span className="pasted-doc-chip-meta mono">
                    {L(`${doc.lineCount}行`, `${doc.lineCount}L`)} · {formatPastedDocSize(doc.byteSize)}
                  </span>
                </button>
                <button
                  type="button"
                  className="pasted-doc-chip-remove"
                  aria-label={L(`移除文档 ${doc.title}`, `Remove document ${doc.title}`)}
                  onClick={() => props.onRemovePastedDoc(doc.id)}
                >
                  <UiIcon name="close" size={10} />
                </button>
              </span>
            ))}
            {attachments.map((att) => {
              const thumbSrc = props.attachmentPreviews?.[att.uri] ?? props.resolveAttachmentThumb?.(att.uri) ?? null;
              return (
                <span key={att.uri} className="assistant-attach-chip assistant-image-chip" data-testid="assistant-attachment-chip" title={att.uri}>
                  {thumbSrc ? (
                    <button
                      type="button"
                      className="assistant-image-chip-main"
                      onClick={() => props.onPreviewImage?.(thumbSrc, att.name)}
                    >
                      <img src={thumbSrc} alt={att.name} className="assistant-image-chip-thumb" />
                      <span className="att-name">{att.name}</span>
                    </button>
                  ) : (
                    <span className="att-name"><AttachmentIcon kind="image" size={11} /> {att.name}</span>
                  )}
                  <button type="button" aria-label={L(`移除图片 ${att.name}`, `Remove image ${att.name}`)} onClick={() => props.onRemoveAttachment(att.uri)}>
                    <UiIcon name="close" size={10} />
                  </button>
                </span>
              );
            })}
            {manualRefs.map((ref) => (
              <span key={`${ref.kind}-${ref.id}`} className={`ctx-pill ${ref.kind === "node" ? "hl" : ""}`}>
                @{ref.kind === "file" || ref.kind === "folder" ? ref.label ?? basenameOfPath(ref.id) : ref.kind === "node" ? ref.label ?? ref.id : ref.kind === "run" ? ref.id : ref.kind === "error" ? ref.id : ref.label ?? ref.id}
                <button type="button" aria-label={L("移除上下文", "Remove context")} onClick={() => props.onRemoveManualRef(ref)}>
                  <UiIcon name="close" size={10} />
                </button>
              </span>
            ))}
          </div>
        )}

        {slashMatch && (
          <AssistantSlashMenu
            query={slashMatch.query}
            selectedIndex={slashIdx}
            commands={effectiveSlashCommands}
            L={L}
            onHoverIndex={setSlashIdx}
            onSelect={applySlashCommand}
            onCreateCustomSkill={props.onOpenNewSlashModal ? () => { setSlashMatch(null); props.onOpenNewSlashModal?.(); } : undefined}
            onEditCustomSkill={props.onEditCustomSkill ? (cmd) => { setSlashMatch(null); props.onEditCustomSkill?.(cmd); } : undefined}
            onDeleteCustomSkill={props.onDeleteCustomSkill ? (cmd) => { setSlashMatch(null); props.onDeleteCustomSkill?.(cmd); } : undefined}
            onOpenSkillSource={props.onOpenSkillSource ? (cmd) => { setSlashMatch(null); props.onOpenSkillSource?.(cmd); } : undefined}
          />
        )}

        {!slashMatch && mentionMatch && (
          <AssistantMentionMenu
            query={mentionMatch.query}
            selectedIndex={mentionIdx}
            hasActiveGraph={hasActiveGraph}
            workspaceEntries={flatWorkspaceEntries}
            L={L}
            onHoverIndex={setMentionIdx}
            onSelect={applyMentionCandidate}
          />
        )}

        <textarea
          ref={props.composerRef}
          value={input}
          rows={1}
          placeholder={
            hasActiveGraph
              ? L("问点什么…（输入 / 呼出命令与技能，@ 引用上下文，Enter 发送）", "Ask anything… (/ for commands & skills, @ for context, Enter to send)")
              : L("工作区代码模式：输入 / 呼出 /goal /fix 等命令，@ 引用文件，Enter 发送…", "Workspace Code Mode: / for /goal /fix skills, @ for files, Enter to send…")
          }
          onChange={(event) => {
            const val = event.target.value;
            const caret = event.target.selectionStart ?? val.length;
            props.setInput(val);
            const activeSlash = extractActiveSlashQuery(val, caret);
            setSlashMatch(activeSlash);
            setSlashIdx(0);
            const active = activeSlash ? null : extractActiveAtQuery(val, caret);
            setMentionMatch(active);
            setMentionIdx(0);
            if (active && flatWorkspaceEntries.length === 0) props.onRefreshWorkspaceEntries?.();
          }}
          onPaste={handleTextareaPaste}
          onContextMenu={props.onComposerContextMenu}
          onCompositionStart={() => { props.composingRef.current = true; }}
          onCompositionEnd={() => { props.composingRef.current = false; }}
          onBlur={() => { props.composingRef.current = false; setMentionMatch(null); setSlashMatch(null); }}
          onKeyDown={(event) => {
            if (slashMatch) {
              const list = filterSlashCommands(effectiveSlashCommands, slashMatch.query);
              if (event.key === "Escape") { event.preventDefault(); setSlashMatch(null); return; }
              if (event.key === "ArrowDown" && list.length > 0) { event.preventDefault(); setSlashIdx((i) => (i + 1) % list.length); return; }
              if (event.key === "ArrowUp" && list.length > 0) { event.preventDefault(); setSlashIdx((i) => (i - 1 + list.length) % list.length); return; }
              if ((event.key === "Enter" || event.key === "Tab") && list.length > 0 && !props.composingRef.current && !event.nativeEvent.isComposing) {
                event.preventDefault();
                applySlashCommand(list[Math.max(0, Math.min(slashIdx, list.length - 1))]!);
                return;
              }
            }
            if (mentionMatch) {
              const list = buildMentionCandidates({ query: mentionMatch.query, hasActiveGraph, workspaceEntries: flatWorkspaceEntries, L });
              if (event.key === "Escape") { event.preventDefault(); setMentionMatch(null); return; }
              if (event.key === "ArrowDown" && list.length > 0) { event.preventDefault(); setMentionIdx((i) => (i + 1) % list.length); return; }
              if (event.key === "ArrowUp" && list.length > 0) { event.preventDefault(); setMentionIdx((i) => (i - 1 + list.length) % list.length); return; }
              if ((event.key === "Enter" || event.key === "Tab") && list.length > 0 && !props.composingRef.current && !event.nativeEvent.isComposing) {
                event.preventDefault();
                applyMentionCandidate(list[Math.max(0, Math.min(mentionIdx, list.length - 1))]!);
                return;
              }
            }
            if (
              shouldSubmitAssistantOnEnter({
                key: event.key,
                shiftKey: event.shiftKey,
                isComposing: (event as unknown as { isComposing?: boolean }).isComposing,
                nativeIsComposing: event.nativeEvent.isComposing,
                isComposingRef: props.composingRef.current,
                keyCode: event.nativeEvent.keyCode,
              })
            ) {
              event.preventDefault();
              props.onSend();
            }
          }}
        />

        <div className="assistant-composer-bar">
          <div className="assistant-composer-bar-left">
            <button
              type="button"
              className={`assistant-composer-icon-btn assistant-composer-plus-btn ${props.mediaPickerOpen ? "active" : ""}`}
              data-testid="assistant-attach-media-btn"
              aria-label={L("附加文件、图片或上下文", "Attach files, images, or context")}
              title={L("附加文件、文件夹、图片或 @上下文", "Attach files, folders, images, or @context")}
              disabled={streaming || busy}
              onClick={props.onToggleMediaPicker}
            >
              <UiIcon name="plus" size={13} />
              {attachCount > 0 && <span className="assistant-attach-badge mono">{attachCount}</span>}
            </button>

            {!legacyMode && props.onToggleForegroundPopover && (
              <button
                type="button"
                className={`assistant-fg-agent-btn ${fgDisplay.kind === "external-cli" ? "is-external" : ""} ${props.foregroundPopoverOpen ? "active" : ""}`}
                data-testid="assistant-foreground-agent-btn"
                aria-expanded={Boolean(props.foregroundPopoverOpen)}
                title={L(
                  `当前前台主 Agent：${fgDisplay.label}（点击切换原生角色或外置 CLI）`,
                  `Foreground Agent: ${fgDisplay.label} (click to switch)`,
                )}
                onClick={props.onToggleForegroundPopover}
              >
                <UiIcon name={fgDisplay.icon} size={11} />
                <span className="assistant-fg-agent-label">{fgDisplay.label}</span>
                <UiIcon name={props.foregroundPopoverOpen ? "chevron-up" : "chevron-down"} size={10} />
              </button>
            )}

            <button
              type="button"
              className={`assistant-model-pill-btn ${props.modelPopoverOpen ? "active" : ""}`}
              data-testid="assistant-model-switcher-btn"
              aria-expanded={props.modelPopoverOpen}
              title={
                activeModelDisplay
                  ? `${activeModelDisplay.providerName} / ${activeModelDisplay.modelName}`
                  : L("点击选择 AI 助手模型", "Click to select assistant model")
              }
              onClick={props.onToggleModelPopover}
            >
              <UiIcon name="sparkles" size={12} />
              <span className="assistant-model-pill-text">
                {activeModelDisplay
                  ? activeModelDisplay.modelName
                  : L("选择模型", "Select Model")}
              </span>
              <UiIcon name={props.modelPopoverOpen ? "chevron-up" : "chevron-down"} size={10} />
            </button>
          </div>

          <div className="assistant-composer-bar-right">
            {!legacyMode && (
              <button
                type="button"
                className={`assistant-composer-icon-btn assistant-tier-trigger tone-${currentTierMeta.tone} ${props.tierPopoverOpen ? "active" : ""}`}
                data-testid="assistant-tier-switcher"
                aria-expanded={props.tierPopoverOpen}
                title={L(
                  `当前权限：${currentTierMeta.label} (${currentTierMeta.code}) — 点击切换`,
                  `Permission: ${currentTierMeta.labelEn} (${currentTierMeta.code}) — Click to switch`,
                )}
                onClick={props.onToggleTierPopover}
              >
                <UiIcon name={currentTierMeta.icon} size={12} />
                <span>{L(currentTierMeta.label, currentTierMeta.labelEn)}</span>
                <UiIcon name={props.tierPopoverOpen ? "chevron-up" : "chevron-down"} size={10} />
              </button>
            )}

            {streaming ? (
              <button
                type="button"
                className="assistant-send-circle-btn stop"
                data-testid="assistant-stop-btn"
                aria-label={L("停止生成", "Stop generation")}
                title={L("停止生成", "Stop generation")}
                onClick={props.onStop}
              >
                <UiIcon name="stop" size={11} />
              </button>
            ) : (
              <button
                type="button"
                className={`assistant-send-circle-btn ${canSend ? "ready" : ""}`}
                data-testid="assistant-send-btn"
                aria-label={L("发送", "Send")}
                title={L("发送（Enter）", "Send (Enter)")}
                disabled={(!input.trim() && pastedDocs.length === 0 && attachments.length === 0 && props.annotationDraft.items.length === 0) || busy}
                onClick={props.onSend}
              >
                <UiIcon name="send" size={12} />
              </button>
            )}
          </div>
        </div>
      </div>
    </footer>
  );
}
