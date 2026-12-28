/**
 * CH-B · B2 — AI 助手输入框按键判定（纯逻辑，无 JSX / 无 DOM / 无 React）。
 *
 * 中文输入法候选框的确认键同样是 Enter：组合期间的 keydown 必须留给输入法，
 * 绝不能让助手提前发送，否则消息会在词语中间被截断。
 *
 * 浏览器信号：
 * - `event.nativeEvent.isComposing === true`（标准 KeyboardEvent.isComposing）；
 * - 组件维护的 composition 状态（compositionstart → compositionend），兜底
 *   部分浏览器在 compositionend 后仍补发 keydown 的差异；
 * - `keyCode === 229`（Chromium/Edge 组合期遗留标记，老内核仍会下发）。
 */

export interface AssistantEnterKeyInput {
  /** `KeyboardEvent.key`。 */
  key: string;
  /** `KeyboardEvent.shiftKey`：Shift+Enter 始终只换行。 */
  shiftKey?: boolean;
  /** React SyntheticEvent 上可能透出的 `isComposing`。 */
  isComposing?: boolean;
  /** `event.nativeEvent.isComposing`（浏览器真实标记）。 */
  nativeIsComposing?: boolean;
  /** 组件维护的 composition 状态。 */
  isComposingRef?: boolean;
  /** 遗留 IME 标记：Chromium 组合期 keyCode === 229。 */
  keyCode?: number;
}

/** 仅当是普通 Enter（无 Shift、非输入法组合中）时才允许发送消息。 */
export function shouldSubmitAssistantOnEnter(input: AssistantEnterKeyInput): boolean {
  if (input.key !== "Enter") return false;
  if (input.shiftKey === true) return false;
  if (input.isComposing === true || input.nativeIsComposing === true || input.isComposingRef === true) return false;
  if (input.keyCode === 229) return false;
  return true;
}