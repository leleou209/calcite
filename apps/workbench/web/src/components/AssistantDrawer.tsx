/**
 * AI 助手右侧抽屉兼容门面（透明重导出 features/assistant/index.ts）。
 *
 * U06 单元化拆分：实际实现位于 ../features/assistant/*（每个文件 ≤ 760L，零内联样式标签，零硬编码 hex）。
 */
export {
  AssistantDrawer,
  formatAssistantToolName,
  humanizeAssistantError,
  type AssistantDrawerProps,
  type HumanizedAssistantError,
} from "../features/assistant/index.ts";
