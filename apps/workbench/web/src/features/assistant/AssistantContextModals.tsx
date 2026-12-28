/**
 * 右侧栏「上下文与提示词」配套弹窗表单集合（6 个独立表单弹窗）：
 * 1. L1 工作区主提示词编辑弹窗
 * 2. L2 当前会话专属提示词编辑弹窗
 * 3. 当前生效提示词拼装预览弹窗
 * 4. 滚动上下文摘要编辑与压缩弹窗
 * 5. 新增钉选常驻上下文弹窗
 * 6. 窗口与自动压缩策略调整弹窗
 */
import type {
  AssistantContextOverviewView,
  MainAssistantPromptView,
} from "./assistant-agents-api.ts";
import { UiIcon } from "../../components/icons.tsx";
import { AssistantFormModal } from "./AssistantFormModal.tsx";
import { estimateTextTokens } from "./hud-helpers.ts";

export type ContextModalKind =
  | null
  | "main-prompt"
  | "thread-prompt"
  | "effective-preview"
  | "summary"
  | "add-pin"
  | "policy";

export interface AssistantContextModalsProps {
  L: (zh: string, en: string) => string;
  activeModal: ContextModalKind;
  onClose: () => void;
  activeGraphName?: string | null;
  overview: AssistantContextOverviewView | null;
  mainPrompt: MainAssistantPromptView | null;
  busyKey: string | null;
  mainDraft: string;
  onChangeMainDraft: (v: string) => void;
  onSubmitMainPrompt: () => void;
  onResetMainPrompt: () => void;
  threadDraft: string;
  onChangeThreadDraft: (v: string) => void;
  onSubmitThreadPrompt: () => void;
  onClearThreadPrompt: () => void;
  summaryDraft: string;
  onChangeSummaryDraft: (v: string) => void;
  onSubmitSummary: () => void;
  onAutoCompact: () => void;
  onResetSummary: () => void;
  pinLabelDraft: string;
  onChangePinLabelDraft: (v: string) => void;
  pinValueDraft: string;
  onChangePinValueDraft: (v: string) => void;
  onSubmitPin: () => void;
  onSubmitPinCurrentGraph: () => void;
  keepRecentDraft: number;
  onChangeKeepRecentDraft: (v: number) => void;
  compactThresholdDraft: number;
  onChangeCompactThresholdDraft: (v: number) => void;
  onSubmitPolicy: () => void;
  onCopyText?: (text: string) => void;
}

export function AssistantContextModals(props: AssistantContextModalsProps) {
  const { L, activeModal, onClose, activeGraphName, overview, mainPrompt, busyKey } = props;

  return (
    <>
      {/* 弹窗 1：工作区主提示词 */}
      <AssistantFormModal
        open={activeModal === "main-prompt"}
        title={L("编辑主助手系统提示词", "Edit Main Assistant System Prompt")}
        subtitle={L("作用于当前工作区的所有前台 AI 助手会话（L1 全局层）", "Applies to all foreground AI Assistant threads in this workspace (L1)")}
        badge={mainPrompt?.customized ? L("已自定义", "Customized") : L("内置默认", "Built-in Default")}
        badgeAccent={Boolean(mainPrompt?.customized)}
        icon="sparkles"
        size="lg"
        testId="ctx-main-prompt-modal"
        closeLabel={L("关闭", "Close")}
        onClose={onClose}
        onSubmit={props.onSubmitMainPrompt}
        footerLeft={
          <button
            type="button"
            className="btn small ghost"
            data-testid="ctx-main-prompt-reset-btn"
            disabled={busyKey === "save-main-prompt" || !mainPrompt?.customized}
            onClick={props.onResetMainPrompt}
          >
            <UiIcon name="rotate-ccw" size={12} />
            <span>{L("恢复默认", "Reset Default")}</span>
          </button>
        }
        footerRight={
          <>
            <button type="button" className="btn small ghost" onClick={onClose}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn small primary"
              data-testid="ctx-main-prompt-save-btn"
              disabled={busyKey === "save-main-prompt"}
              onClick={props.onSubmitMainPrompt}
            >
              {L("保存主提示词", "Save Prompt")}
            </button>
          </>
        }
      >
        <textarea
          className="input mono afm-textarea"
          rows={11}
          data-testid="ctx-main-prompt-textarea"
          value={props.mainDraft}
          onChange={(e) => props.onChangeMainDraft(e.target.value)}
          placeholder={L(
            "定义前台主 AI 助手的人格、回答语言、协作与子智能体委派偏好…",
            "Define main AI Assistant persona, tone, and subagent delegation rules…",
          )}
        />
        <div className="afm-meta-bar mono">
          <span>
            {props.mainDraft.length} {L("字", "ch")} · ~{estimateTextTokens(props.mainDraft)} tok
          </span>
          <span>{L("Ctrl+Enter 快速保存", "Ctrl+Enter to save")}</span>
        </div>
      </AssistantFormModal>

      {/* 弹窗 2：当前会话专属提示词 */}
      <AssistantFormModal
        open={activeModal === "thread-prompt"}
        title={L("当前会话专属提示词", "Thread Custom Prompt")}
        subtitle={L("仅对当前对话生效，自动追加于 L1 主提示词之后（L2 会话层）", "Appended after L1 prompt for this conversation only (L2)")}
        icon="message"
        size="md"
        testId="ctx-thread-prompt-modal"
        closeLabel={L("关闭", "Close")}
        onClose={onClose}
        onSubmit={props.onSubmitThreadPrompt}
        footerLeft={
          <button
            type="button"
            className="btn small ghost"
            data-testid="ctx-thread-prompt-clear-btn"
            disabled={busyKey === "ctx-thread-prompt" || !props.threadDraft.trim()}
            onClick={props.onClearThreadPrompt}
          >
            {L("清空补充", "Clear")}
          </button>
        }
        footerRight={
          <>
            <button type="button" className="btn small ghost" onClick={onClose}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn small primary"
              data-testid="ctx-thread-prompt-save-btn"
              disabled={busyKey === "ctx-thread-prompt"}
              onClick={props.onSubmitThreadPrompt}
            >
              {L("保存会话提示词", "Save Thread Prompt")}
            </button>
          </>
        }
      >
        <textarea
          className="input mono afm-textarea is-compact"
          rows={7}
          data-testid="ctx-thread-prompt-textarea"
          value={props.threadDraft}
          onChange={(e) => props.onChangeThreadDraft(e.target.value)}
          placeholder={L(
            "输入仅在当前会话生效的临时指令、输出格式或审查重点（留空沿用工作区主提示词）…",
            "Temporary instructions or output format applied only to this thread…",
          )}
        />
        <div className="afm-meta-bar mono">
          <span>
            {props.threadDraft.length} {L("字", "ch")} · ~{estimateTextTokens(props.threadDraft)} tok
          </span>
          <span>{L("保存后立即注入下一轮上下文", "Applied on next turn")}</span>
        </div>
      </AssistantFormModal>

      {/* 弹窗 3：当前生效提示词拼装预览 */}
      <AssistantFormModal
        open={activeModal === "effective-preview"}
        title={L("当前生效提示词拼装预览", "Effective Prompt Stack Preview")}
        subtitle={L("按最终发送给模型的实际拼装顺序展示（只读预览）", "Exact assembled system prompt sent to the model (read-only)")}
        badge={overview?.effectivePromptPreview ? `~${estimateTextTokens(overview.effectivePromptPreview)} tok` : undefined}
        icon="eye"
        size="lg"
        testId="ctx-effective-preview-modal"
        closeLabel={L("关闭", "Close")}
        onClose={onClose}
        footerLeft={
          overview?.effectivePromptPreview && props.onCopyText ? (
            <button
              type="button"
              className="btn small ghost"
              data-testid="ctx-effective-preview-copy-btn"
              onClick={() => props.onCopyText?.(overview.effectivePromptPreview ?? "")}
            >
              <UiIcon name="copy" size={12} />
              <span>{L("复制全文", "Copy All")}</span>
            </button>
          ) : undefined
        }
        footerRight={
          <button type="button" className="btn small primary" onClick={onClose}>
            {L("关闭", "Close")}
          </button>
        }
      >
        <pre className="afm-preview-pre mono">{overview?.effectivePromptPreview ?? ""}</pre>
      </AssistantFormModal>

      {/* 弹窗 4：滚动上下文摘要 */}
      <AssistantFormModal
        open={activeModal === "summary"}
        title={L("编辑滚动上下文摘要", "Edit Rolling Context Summary")}
        subtitle={
          overview?.rollingSummary
            ? L(
                `当前摘要覆盖前 ${overview.rollingSummary.compactedCount} 条历史消息`,
                `Currently summarizes the first ${overview.rollingSummary.compactedCount} messages`,
              )
            : L("手动记录跨轮保留要点，或触发一键自动压缩历史对话", "Write persistent cross-turn notes or auto-compact history")
        }
        icon="layers"
        size="lg"
        testId="ctx-summary-modal"
        closeLabel={L("关闭", "Close")}
        onClose={onClose}
        onSubmit={props.onSubmitSummary}
        footerLeft={
          <>
            <button
              type="button"
              className="btn small ghost"
              disabled={busyKey === "ctx-compact"}
              onClick={props.onAutoCompact}
            >
              {L("一键自动压缩", "Auto Compact")}
            </button>
            <button
              type="button"
              className="btn small ghost"
              data-testid="ctx-reset-summary-btn"
              disabled={busyKey === "ctx-compact" || !overview?.rollingSummary}
              onClick={props.onResetSummary}
            >
              {L("清空摘要", "Reset")}
            </button>
          </>
        }
        footerRight={
          <>
            <button type="button" className="btn small ghost" onClick={onClose}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn small primary"
              data-testid="ctx-save-summary-btn"
              disabled={busyKey === "ctx-compact"}
              onClick={props.onSubmitSummary}
            >
              {L("保存摘要", "Save Summary")}
            </button>
          </>
        }
      >
        <textarea
          className="input mono afm-textarea"
          rows={9}
          data-testid="ctx-summary-textarea"
          value={props.summaryDraft}
          onChange={(e) => props.onChangeSummaryDraft(e.target.value)}
          placeholder={L(
            "录入需要跨多轮长期记住的背景事实、已确认决策或接口约定…",
            "Enter persistent facts, confirmed decisions, or constraints across turns…",
          )}
        />
        <div className="afm-meta-bar mono">
          <span>
            {props.summaryDraft.length} {L("字", "ch")} · ~{estimateTextTokens(props.summaryDraft)} tok
          </span>
          <span>{L("Ctrl+Enter 快速保存", "Ctrl+Enter to save")}</span>
        </div>
      </AssistantFormModal>

      {/* 弹窗 5：新增钉选常驻上下文 */}
      <AssistantFormModal
        open={activeModal === "add-pin"}
        title={L("新增钉选常驻上下文", "Add Pinned Context")}
        subtitle={L("钉选内容将在每轮对话中常驻注入，不随历史压缩丢失", "Always injected on every turn and never dropped during compaction")}
        icon="pin"
        size="sm"
        testId="ctx-pin-modal"
        closeLabel={L("关闭", "Close")}
        onClose={onClose}
        onSubmit={props.onSubmitPin}
        footerRight={
          <>
            <button type="button" className="btn small ghost" onClick={onClose}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn small primary"
              data-testid="ctx-pin-add-btn"
              disabled={!props.pinLabelDraft.trim() || busyKey === "ctx-pin"}
              onClick={props.onSubmitPin}
            >
              {L("确认钉选", "Pin Note")}
            </button>
          </>
        }
      >
        {activeGraphName && (
          <div className="afm-quick-bar">
            <span>{L(`快捷钉选当前产线「${activeGraphName}」`, `Quick pin graph "${activeGraphName}"`)}</span>
            <button
              type="button"
              className="btn tiny"
              data-testid="ctx-pin-current-graph-btn"
              disabled={busyKey === "ctx-pin"}
              onClick={props.onSubmitPinCurrentGraph}
            >
              {L("+ 立即钉选", "+ Pin Graph")}
            </button>
          </div>
        )}
        <label className="field compact">
          <span>{L("常驻要点标题", "Pin Title")}</span>
          <input
            className="input"
            data-testid="ctx-pin-label-input"
            value={props.pinLabelDraft}
            onChange={(e) => props.onChangePinLabelDraft(e.target.value)}
            placeholder={L("例如：编码规范 / 术语表 / 架构红线", "e.g. Coding Rule / Glossary")}
          />
        </label>
        <label className="field compact">
          <span>{L("补充说明（可选）", "Details (Optional)")}</span>
          <textarea
            className="input afm-textarea is-compact"
            rows={4}
            data-testid="ctx-pin-value-input"
            value={props.pinValueDraft}
            onChange={(e) => props.onChangePinValueDraft(e.target.value)}
            placeholder={L("补充具体要求或路径说明…", "Additional instructions or paths…")}
          />
        </label>
      </AssistantFormModal>

      {/* 弹窗 6：窗口与自动压缩策略 */}
      <AssistantFormModal
        open={activeModal === "policy"}
        title={L("窗口与自动压缩策略", "Window & Auto-Compact Policy")}
        subtitle={L("控制每次请求保留的近期消息条数及自动压缩历史阈值", "Configure retained recent messages and automatic compaction trigger")}
        icon="sliders"
        size="sm"
        testId="ctx-policy-modal"
        closeLabel={L("关闭", "Close")}
        onClose={onClose}
        onSubmit={props.onSubmitPolicy}
        footerRight={
          <>
            <button type="button" className="btn small ghost" onClick={onClose}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn small primary"
              data-testid="ctx-save-settings-btn"
              disabled={busyKey === "ctx-settings"}
              onClick={props.onSubmitPolicy}
            >
              {L("保存策略", "Save Policy")}
            </button>
          </>
        }
      >
        <div className="subagent-editor-row2">
          <label className="field compact">
            <span>{L("保留最近消息数 (2–40)", "Keep Recent Msgs (2–40)")}</span>
            <input
              className="input mono"
              type="number"
              min={2}
              max={40}
              data-testid="ctx-keep-recent-input"
              value={props.keepRecentDraft}
              onChange={(e) =>
                props.onChangeKeepRecentDraft(Math.max(2, Math.min(40, Number(e.target.value) || 8)))
              }
            />
          </label>
          <label className="field compact">
            <span>{L("自动压缩触发阈值 (6–60)", "Auto-Compact At (6–60)")}</span>
            <input
              className="input mono"
              type="number"
              min={6}
              max={60}
              data-testid="ctx-compact-threshold-input"
              value={props.compactThresholdDraft}
              onChange={(e) =>
                props.onChangeCompactThresholdDraft(Math.max(6, Math.min(60, Number(e.target.value) || 14)))
              }
            />
          </label>
        </div>
        <p className="afm-head-sub">
          {L(
            "当未压缩消息达到触发阈值时，系统会自动把更早对话折叠进滚动摘要，仅保留最近 N 条原文以节省 Token。",
            "When uncompacted messages reach the threshold, older turns are folded into the rolling summary while keeping the newest N messages verbatim.",
          )}
        </p>
      </AssistantFormModal>
    </>
  );
}
