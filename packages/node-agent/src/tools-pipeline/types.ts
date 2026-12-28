/**
 * @calcite/node-agent —— 统一工具装配管线契约（U08 ToolProvider[]）。
 *
 * 所有来源的工具（内置 / MCP / CLI / 知识库 / Vault / 浏览器 / 桌面 / 治理）
 * 均通过 `ToolProvider` 产出 `ToolDescriptor`，再经由 `assembleToolsFromProviders`
 * 统一执行稳定 ID 去重、只读剥离与双通道 `humanNote` 零泄露硬门禁（AG-07）。
 */
import type { NodeConfig, ToolMetadataOverride } from "@calcite/contract";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export type ToolSource =
  | "builtin"
  | "mcp"
  | "cli"
  | "knowledge"
  | "vault"
  | "browser"
  | "desktop"
  | "governance";

export interface ToolDescriptor {
  /** 稳定唯一 ID（如 `builtin:read`、`mcp__<server>__<tool>`、`cli__<kit>__<cmd>`），防重名串用。 */
  id: string;
  /** 发给 LLM 的工具名（默认等于 `tool.name`）。 */
  name: string;
  /** 工具来源域。 */
  source: ToolSource;
  /** Pi ToolDefinition 实例。 */
  tool: ToolDefinition;
  /** 仅面向人类的备注（UI 展示用）；管线层强制剥离，严禁流入 LLM 的 `tool.description`。 */
  humanNote?: string;
  /** 显式标注该工具是否为纯只读；若为 false，只读模式下会被强制剥离。 */
  readOnly?: boolean;
  /** 附加元数据（不直接发给 LLM）。 */
  metadata?: Record<string, unknown>;
}

export interface ToolProviderContext {
  toolMode: NodeConfig["toolMode"];
  readOnly: boolean;
  isGovernance: boolean;
  globalToolOverrides?: Record<string, ToolMetadataOverride>;
  nodeToolOverrides?: Record<string, string>;
  nodeUid?: string;
  cwd?: string;
  signal?: AbortSignal;
}

export interface ToolProvider {
  id: string;
  source: ToolSource;
  provide(ctx: ToolProviderContext): ToolDescriptor[] | Promise<ToolDescriptor[]>;
}

export interface DroppedDuplicateTool {
  id: string;
  name: string;
  source: ToolSource;
  reason: "duplicate_id" | "duplicate_name";
}

export interface AssembledToolsResult {
  descriptors: ToolDescriptor[];
  tools: ToolDefinition[];
  toolNames: string[];
  droppedDuplicates: DroppedDuplicateTool[];
}
