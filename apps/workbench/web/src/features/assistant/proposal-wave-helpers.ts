/**
 * U06 assistant —— 工具波次压缩（Tool Wave Compression）与变更后效果缩略预览。
 *
 * 从 lib/assistant-hud-logic.ts 拆分而来（U06 · AG-06）。
 */
import type { AssistantPart } from "../../api/transport.ts";
import type { CopilotProposal, Topology } from "../../types.ts";

export type AssistantToolPart = Extract<AssistantPart, { type: "tool" }>;

export interface ToolWaveSummary {
  totalTools: number;
  errorCount: number;
  runningTool: AssistantToolPart | null;
  totalDurationMs: number;
  summaryZh: string;
  summaryEn: string;
  buckets: {
    fileRead: number;
    inspect: number;
    search: number;
    prefab: number;
    edit: number;
    validate: number;
    run: number;
    governance: number;
    other: number;
  };
}

export type GroupedAssistantSegment =
  | { type: "thinking"; id: string; text: string }
  | { type: "text"; id: string; text: string }
  | { type: "ui"; id: string; artifact: import("@calcite/openui").CalciteUiArtifact }
  | { type: "tool_wave"; id: string; tools: AssistantToolPart[]; summary: ToolWaveSummary };

const FILE_READ_TOOLS = new Set(["read_workspace_file", "read_project_context"]);
const SEARCH_TOOLS = new Set(["search_workspace_files"]);
const PREFAB_TOOLS = new Set(["list_prefabs"]);
const VALIDATE_TOOLS = new Set(["validate_ops"]);
const EDIT_TOOLS = new Set([
  "submit_proposal",
  "apply_proposal",
  "edit_chamber",
  "wrap_into_chamber",
  "arrange_layout",
  "control_node_state",
  "update_knowledge",
  "manage_workbench_assets",
]);
const RUN_TOOLS = new Set(["start_run", "stop_run", "start_chamber_test", "manage_pending_gates"]);
const INSPECT_TOOLS = new Set([
  "inspect_node",
  "list_runs",
  "inspect_run_view",
  "inspect_tool_traces",
  "inspect_slot_entries",
  "inspect_blackboard",
  "list_configured_models",
  "list_workspace_graphs",
  "list_mounts",
  "browse_directory",
  "inspect_acceptance",
  "compare_acceptance",
  "inspect_media_asset",
  "compare_runs",
  "inspect_run_metrics",
  "list_tools_and_mcp",
  "governance_view",
]);

export function summarizeToolWave(tools: readonly AssistantToolPart[]): ToolWaveSummary {
  const buckets = {
    fileRead: 0,
    inspect: 0,
    search: 0,
    prefab: 0,
    edit: 0,
    validate: 0,
    run: 0,
    governance: 0,
    other: 0,
  };
  let errorCount = 0;
  let totalDurationMs = 0;
  let runningTool: AssistantToolPart | null = null;

  for (const t of tools) {
    if (t.isError) errorCount += 1;
    if (t.startedAt !== undefined && t.endedAt !== undefined && t.endedAt >= t.startedAt) {
      totalDurationMs += t.endedAt - t.startedAt;
    } else if (t.endedAt === undefined && t.startedAt !== undefined) {
      runningTool = t;
    }

    if (FILE_READ_TOOLS.has(t.tool)) buckets.fileRead += 1;
    else if (SEARCH_TOOLS.has(t.tool)) buckets.search += 1;
    else if (PREFAB_TOOLS.has(t.tool)) buckets.prefab += 1;
    else if (VALIDATE_TOOLS.has(t.tool)) buckets.validate += 1;
    else if (EDIT_TOOLS.has(t.tool)) buckets.edit += 1;
    else if (RUN_TOOLS.has(t.tool)) buckets.run += 1;
    else if (t.tool.startsWith("governance_") && t.tool !== "governance_view") buckets.governance += 1;
    else if (INSPECT_TOOLS.has(t.tool)) buckets.inspect += 1;
    else buckets.other += 1;
  }

  const zhParts: string[] = [];
  const enParts: string[] = [];
  if (buckets.fileRead > 0) {
    zhParts.push(`查看文件 ${buckets.fileRead} 次`);
    enParts.push(`read ${buckets.fileRead} file${buckets.fileRead === 1 ? "" : "s"}`);
  }
  if (buckets.search > 0) {
    zhParts.push(`搜索 ${buckets.search} 次`);
    enParts.push(`${buckets.search} search${buckets.search === 1 ? "" : "es"}`);
  }
  if (buckets.prefab > 0) {
    zhParts.push(`检索组件/模板 ${buckets.prefab} 次`);
    enParts.push(`${buckets.prefab} prefab lookup${buckets.prefab === 1 ? "" : "s"}`);
  }
  if (buckets.inspect > 0) {
    zhParts.push(`查阅状态 ${buckets.inspect} 项`);
    enParts.push(`inspected ${buckets.inspect}`);
  }
  if (buckets.edit > 0) {
    zhParts.push(`修改/排版 ${buckets.edit} 处`);
    enParts.push(`edited ${buckets.edit}`);
  }
  if (buckets.validate > 0) {
    zhParts.push(`校验 ${buckets.validate} 次`);
    enParts.push(`validated ${buckets.validate}`);
  }
  if (buckets.run > 0) {
    zhParts.push(`运行/审批 ${buckets.run} 次`);
    enParts.push(`ran ${buckets.run}`);
  }
  if (buckets.governance > 0) {
    zhParts.push(`治理推进 ${buckets.governance} 项`);
    enParts.push(`${buckets.governance} governance`);
  }
  if (buckets.other > 0) {
    zhParts.push(`其他工具 ${buckets.other} 次`);
    enParts.push(`${buckets.other} other`);
  }

  return {
    totalTools: tools.length,
    errorCount,
    runningTool,
    totalDurationMs,
    summaryZh: zhParts.length > 0 ? zhParts.join("，") : `已使用 ${tools.length} 次工具`,
    summaryEn: enParts.length > 0 ? enParts.join(", ") : `Used ${tools.length} tool${tools.length === 1 ? "" : "s"}`,
    buckets,
  };
}

export function groupPartsIntoWaves(parts: readonly AssistantPart[]): GroupedAssistantSegment[] {
  const out: GroupedAssistantSegment[] = [];
  let waveBuf: AssistantToolPart[] = [];
  let waveIndex = 0;

  const flushWave = (): void => {
    if (waveBuf.length === 0) return;
    const tools = waveBuf;
    waveBuf = [];
    out.push({
      type: "tool_wave",
      id: `wave-${waveIndex++}-${tools[0]!.callId}`,
      tools,
      summary: summarizeToolWave(tools),
    });
  };

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part.type === "tool") {
      waveBuf.push(part);
      continue;
    }
    flushWave();
    if (part.type === "thinking") out.push({ type: "thinking", id: `think-${i}`, text: part.text });
    else if (part.type === "ui") out.push({ type: "ui", id: `ui-${i}`, artifact: part.artifact });
    else out.push({ type: "text", id: `text-${i}`, text: part.text });
  }
  flushWave();
  return out;
}

export interface ProposalNodeAfterItem {
  uid: string;
  label: string;
  status: "added" | "updated" | "removed" | "context";
  prefabId?: string;
}

export interface ProposalFlowAfterItem {
  id: string;
  fromUid: string;
  fromLabel: string;
  toUid: string;
  toLabel: string;
  fromPort?: string;
  toPort?: string;
  status: "added" | "removed";
}

export interface ProposalFieldDiffItem {
  nodeUid: string;
  nodeLabel: string;
  field: string;
  before?: string;
  after: string;
}

export interface ProposalEffectPreview {
  counts: {
    addedNodes: number;
    updatedNodes: number;
    removedNodes: number;
    addedEdges: number;
    removedEdges: number;
    otherOps: number;
  };
  headlineZh: string;
  headlineEn: string;
  afterNodes: ProposalNodeAfterItem[];
  afterFlows: ProposalFlowAfterItem[];
  fieldDiffs: ProposalFieldDiffItem[];
}

function shortVal(value: unknown): string {
  if (value === undefined || value === null) return "—";
  if (typeof value === "string") {
    const clean = value.replace(/\s+/g, " ").trim();
    return clean.length > 42 ? `${clean.slice(0, 42)}…` : clean || '""';
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    const s = JSON.stringify(value);
    return s.length > 42 ? `${s.slice(0, 42)}…` : s;
  } catch {
    return String(value);
  }
}

export function buildProposalEffectPreview(
  proposal: CopilotProposal,
  topology: Topology | null | undefined,
): ProposalEffectPreview {
  const existingNodes = topology?.nodes ?? {};
  const rawEdges = topology?.edges;
  const existingEdges = Array.isArray(rawEdges) ? rawEdges : Object.values(rawEdges ?? {});

  const labelOf = (uid: string): string => {
    const existing = existingNodes[uid];
    if (existing) {
      const ovLabel = existing.overrides?.label;
      if (typeof ovLabel === "string" && ovLabel.trim()) return ovLabel.trim();
    }
    return uid;
  };

  const nodeMap = new Map<string, ProposalNodeAfterItem>();
  const flows: ProposalFlowAfterItem[] = [];
  const fieldDiffs: ProposalFieldDiffItem[] = [];
  const counts = {
    addedNodes: 0,
    updatedNodes: 0,
    removedNodes: 0,
    addedEdges: 0,
    removedEdges: 0,
    otherOps: 0,
  };

  for (const rawOp of proposal.ops ?? []) {
    const op = rawOp as Record<string, unknown>;
    const kind = String(op.op ?? "");

    if (kind === "instantiate_prefab" || kind === "add_custom_node" || kind === "restore_node") {
      const uid = String(op.uid ?? op.nodeUid ?? `node-${counts.addedNodes + 1}`);
      const overrides = (op.overrides && typeof op.overrides === "object" ? op.overrides : undefined) as Record<string, unknown> | undefined;
      const explicitLabel =
        (typeof overrides?.label === "string" && overrides.label.trim()) ||
        (typeof op.label === "string" && op.label.trim()) ||
        (typeof op.name === "string" && op.name.trim()) ||
        uid;
      nodeMap.set(uid, {
        uid,
        label: explicitLabel,
        status: "added",
        ...(typeof op.prefabId === "string" ? { prefabId: op.prefabId } : {}),
      });
      counts.addedNodes += 1;
      continue;
    }

    if (kind === "remove_node" || kind === "archive_node" || kind === "delete_node") {
      const uid = String(op.uid ?? op.nodeUid ?? "");
      if (uid) {
        nodeMap.set(uid, { uid, label: labelOf(uid), status: "removed" });
        counts.removedNodes += 1;
      }
      continue;
    }

    if (kind === "update_node" || kind === "set_overrides" || kind === "patch_node" || kind === "rebind_node_prefab") {
      const uid = String(op.uid ?? op.nodeUid ?? "");
      if (!uid) {
        counts.otherOps += 1;
        continue;
      }
      const prevNode = existingNodes[uid];
      const patch = (op.overrides ?? op.patch ?? op.config) as Record<string, unknown> | undefined;
      const newLabel =
        (patch && typeof patch.label === "string" && patch.label.trim()) ||
        nodeMap.get(uid)?.label ||
        labelOf(uid);
      if (!nodeMap.has(uid)) {
        nodeMap.set(uid, { uid, label: newLabel, status: "updated" });
        counts.updatedNodes += 1;
      } else {
        nodeMap.get(uid)!.label = newLabel;
      }
      if (patch && typeof patch === "object") {
        for (const [field, val] of Object.entries(patch)) {
          if (field === "position" || field === "layout") continue;
          const prevOverrides = prevNode?.overrides as Record<string, unknown> | undefined;
          const prevVal = prevOverrides?.[field];
          fieldDiffs.push({
            nodeUid: uid,
            nodeLabel: newLabel,
            field,
            ...(prevVal !== undefined ? { before: shortVal(prevVal) } : {}),
            after: shortVal(val),
          });
        }
      } else if (kind === "rebind_node_prefab" && typeof op.prefabId === "string") {
        fieldDiffs.push({
          nodeUid: uid,
          nodeLabel: newLabel,
          field: "prefabId",
          ...(prevNode?.prefabId ? { before: prevNode.prefabId } : {}),
          after: op.prefabId,
        });
      }
      continue;
    }

    if (kind === "add_edge" || kind === "update_edge") {
      const fromUid = String(op.from ?? op.source ?? "");
      const toUid = String(op.to ?? op.target ?? "");
      if (fromUid && toUid) {
        if (!nodeMap.has(fromUid)) nodeMap.set(fromUid, { uid: fromUid, label: labelOf(fromUid), status: "context" });
        if (!nodeMap.has(toUid)) nodeMap.set(toUid, { uid: toUid, label: labelOf(toUid), status: "context" });
        flows.push({
          id: `add-${fromUid}-${toUid}-${flows.length}`,
          fromUid,
          fromLabel: nodeMap.get(fromUid)?.label ?? labelOf(fromUid),
          toUid,
          toLabel: nodeMap.get(toUid)?.label ?? labelOf(toUid),
          ...(typeof op.fromPort === "string" ? { fromPort: op.fromPort } : {}),
          ...(typeof op.toPort === "string" ? { toPort: op.toPort } : {}),
          status: "added",
        });
        counts.addedEdges += 1;
      }
      continue;
    }

    if (kind === "remove_edge" || kind === "delete_edge") {
      const edgeId = String(op.edgeId ?? op.id ?? "");
      const existingEdge = existingEdges.find((e) => e.id === edgeId);
      const fromUid = String(op.from ?? existingEdge?.from ?? "");
      const toUid = String(op.to ?? existingEdge?.to ?? "");
      if (fromUid && toUid) {
        flows.push({
          id: `rem-${edgeId || flows.length}`,
          fromUid,
          fromLabel: nodeMap.get(fromUid)?.label ?? labelOf(fromUid),
          toUid,
          toLabel: nodeMap.get(toUid)?.label ?? labelOf(toUid),
          status: "removed",
        });
      }
      counts.removedEdges += 1;
      continue;
    }

    counts.otherOps += 1;
  }

  for (const flow of flows) {
    flow.fromLabel = nodeMap.get(flow.fromUid)?.label ?? flow.fromLabel;
    flow.toLabel = nodeMap.get(flow.toUid)?.label ?? flow.toLabel;
  }

  const zhChips: string[] = [];
  const enChips: string[] = [];
  if (counts.addedNodes > 0) {
    zhChips.push(`+${counts.addedNodes} 节点`);
    enChips.push(`+${counts.addedNodes} node${counts.addedNodes === 1 ? "" : "s"}`);
  }
  if (counts.updatedNodes > 0) {
    zhChips.push(`~${counts.updatedNodes} 配置`);
    enChips.push(`~${counts.updatedNodes} edit${counts.updatedNodes === 1 ? "" : "s"}`);
  }
  if (counts.removedNodes > 0) {
    zhChips.push(`-${counts.removedNodes} 节点`);
    enChips.push(`-${counts.removedNodes} node${counts.removedNodes === 1 ? "" : "s"}`);
  }
  if (counts.addedEdges > 0) {
    zhChips.push(`+${counts.addedEdges} 连线`);
    enChips.push(`+${counts.addedEdges} edge${counts.addedEdges === 1 ? "" : "s"}`);
  }
  if (counts.removedEdges > 0) {
    zhChips.push(`-${counts.removedEdges} 连线`);
    enChips.push(`-${counts.removedEdges} edge${counts.removedEdges === 1 ? "" : "s"}`);
  }
  if (counts.otherOps > 0 && zhChips.length === 0) {
    zhChips.push(`${counts.otherOps} 项图配置变更`);
    enChips.push(`${counts.otherOps} graph update${counts.otherOps === 1 ? "" : "s"}`);
  }

  const rank: Record<ProposalNodeAfterItem["status"], number> = {
    added: 0,
    updated: 1,
    removed: 2,
    context: 3,
  };
  const afterNodes = [...nodeMap.values()].sort((a, b) => rank[a.status] - rank[b.status]);

  return {
    counts,
    headlineZh: zhChips.join(" · ") || `${proposal.ops.length} 项变更`,
    headlineEn: enChips.join(" · ") || `${proposal.ops.length} changes`,
    afterNodes,
    afterFlows: flows,
    fieldDiffs: fieldDiffs.slice(0, 12),
  };
}
