/**
 * @calcite/node-agent —— 统一工具装配管线（U08）。
 *
 * 顺序执行 `ToolProvider[]` → 按稳定 `id` 与工具 `name` 去重 → 经 `applyToolGuardrails`
 * 统一执行只读剥离与双通道 `humanNote` 零泄露门禁（AG-07）。
 */
import { applyToolGuardrails } from "./guardrails.ts";
import type {
  AssembledToolsResult,
  DroppedDuplicateTool,
  ToolDescriptor,
  ToolProvider,
  ToolProviderContext,
} from "./types.ts";

export async function assembleToolsFromProviders(
  providers: readonly ToolProvider[],
  ctx: ToolProviderContext,
): Promise<AssembledToolsResult> {
  const collected: ToolDescriptor[] = [];
  for (const provider of providers) {
    const items = await provider.provide(ctx);
    if (Array.isArray(items) && items.length > 0) {
      collected.push(...items);
    }
  }

  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const deduped: ToolDescriptor[] = [];
  const droppedDuplicates: DroppedDuplicateTool[] = [];

  for (const descriptor of collected) {
    const id = descriptor.id || `${descriptor.source}:${descriptor.name || descriptor.tool.name}`;
    const name = descriptor.name || descriptor.tool.name;
    if (seenIds.has(id)) {
      droppedDuplicates.push({ id, name, source: descriptor.source, reason: "duplicate_id" });
      continue;
    }
    if (seenNames.has(name)) {
      droppedDuplicates.push({ id, name, source: descriptor.source, reason: "duplicate_name" });
      continue;
    }
    seenIds.add(id);
    seenNames.add(name);
    deduped.push({
      ...descriptor,
      id,
      name,
    });
  }

  const descriptors = applyToolGuardrails(deduped, ctx);
  const tools = descriptors.map((d) => d.tool);
  const toolNames = descriptors.map((d) => d.tool.name);

  return {
    descriptors,
    tools,
    toolNames,
    droppedDuplicates,
  };
}
