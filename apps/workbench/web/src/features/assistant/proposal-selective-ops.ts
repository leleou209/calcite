/**
 * Wave A (AI-2 Frontend) · Pure helpers for Selective-Op Proposal Co-Editing.
 * Supports dependency-aware per-op toggling and inline quick-overrides (model / persona / budget maxUsd)
 * while preserving exact unmodified proposal identity when no customization occurred.
 */
import type { CopilotProposal } from "../../types.ts";

export interface ProposalOpNodeEdit {
  model?: string;
  persona?: string;
  maxCostUsd?: string;
}

export interface ProposalOpEditableDefaults {
  model: string;
  persona: string;
  maxCostUsd: string;
  nodeLabel: string;
}

export interface CustomizedProposalResult {
  customized: boolean;
  effectiveProposal: CopilotProposal;
  selectedCount: number;
  totalCount: number;
  editedCount: number;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

/** Returns the UID created by a node-creation op, or null. */
export function getOpAddedNodeUid(op: Record<string, unknown>): string | null {
  const kind = String(op.op ?? "");
  if (kind === "add_node" || kind === "add_custom_node" || kind === "instantiate_prefab") {
    const uid = typeof op.uid === "string" ? op.uid.trim() : "";
    if (uid) return uid;
    const node = asRecord(op.node);
    const nodeUid = typeof node?.uid === "string" ? node.uid.trim() : "";
    return nodeUid || null;
  }
  return null;
}

/** Returns node UIDs referenced by edges or node-patch ops. */
export function getOpReferencedNodeUids(op: Record<string, unknown>): string[] {
  const kind = String(op.op ?? "");
  const refs = new Set<string>();
  if (kind === "add_edge") {
    const edge = asRecord(op.edge);
    const from = typeof edge?.from === "string" ? edge.from.trim() : "";
    const to = typeof edge?.to === "string" ? edge.to.trim() : "";
    if (from) refs.add(from);
    if (to) refs.add(to);
  } else if (kind === "patch_node_overrides" || kind === "update_node" || kind === "set_node_model") {
    const uid = typeof op.uid === "string" ? op.uid.trim() : "";
    if (uid) refs.add(uid);
  }
  return [...refs];
}

/** Whether an op supports inline quick-editing of model / system prompt / budget. */
export function isOpEditableNodeOp(op: Record<string, unknown>): boolean {
  const kind = String(op.op ?? "");
  return (
    kind === "instantiate_prefab" ||
    kind === "add_custom_node" ||
    kind === "add_node" ||
    kind === "patch_node_overrides" ||
    kind === "update_node"
  );
}

function getOpPayloadBag(op: Record<string, unknown>): Record<string, unknown> | null {
  const kind = String(op.op ?? "");
  if (kind === "instantiate_prefab") return asRecord(op.overrides);
  if (kind === "add_custom_node" || kind === "add_node") return asRecord(op.config) ?? asRecord(op.overrides);
  if (kind === "patch_node_overrides" || kind === "update_node") return asRecord(op.patch) ?? asRecord(op.overrides);
  return null;
}

export function extractEditableNodeDefaults(op: Record<string, unknown>): ProposalOpEditableDefaults {
  const bag = getOpPayloadBag(op) ?? {};
  const budget = asRecord(bag.budget);
  const rawMax = budget?.maxUsd ?? bag.maxCostUsd;
  return {
    model: typeof bag.model === "string" ? bag.model : "",
    persona: typeof bag.persona === "string" ? bag.persona : "",
    maxCostUsd: typeof rawMax === "number" && Number.isFinite(rawMax) ? String(rawMax) : "",
    nodeLabel: String(bag.label ?? op.uid ?? op.prefabId ?? op.op ?? "node"),
  };
}

export function createInitialSelection(ops: readonly Record<string, unknown>[]): Set<number> {
  const set = new Set<number>();
  for (let i = 0; i < ops.length; i += 1) set.add(i);
  return set;
}

/**
 * Computes indices whose required node-creation dependency op is currently unchecked.
 */
export function computeAutoDisabledIndices(
  ops: readonly Record<string, unknown>[],
  selectedIndices: ReadonlySet<number>,
): Set<number> {
  const uncheckedAddedUids = new Set<string>();
  for (let i = 0; i < ops.length; i += 1) {
    if (selectedIndices.has(i)) continue;
    const uid = getOpAddedNodeUid(ops[i]!);
    if (uid) uncheckedAddedUids.add(uid);
  }
  const disabled = new Set<number>();
  if (uncheckedAddedUids.size === 0) return disabled;
  for (let i = 0; i < ops.length; i += 1) {
    const refs = getOpReferencedNodeUids(ops[i]!);
    if (refs.some((uid) => uncheckedAddedUids.has(uid))) {
      disabled.add(i);
    }
  }
  return disabled;
}

/**
 * Dependency-aware toggle for a single op index:
 * - Unchecking a node-creation op cascades and unchecks all dependent edges/patches targeting that UID.
 * - Checking an edge/patch op whose dependency node-creation op was unchecked automatically re-checks that node op.
 */
export function toggleProposalOpSelection(
  ops: readonly Record<string, unknown>[],
  selectedIndices: ReadonlySet<number>,
  index: number,
): Set<number> {
  const next = new Set(selectedIndices);
  const op = ops[index];
  if (!op) return next;

  if (next.has(index)) {
    next.delete(index);
    const removedUid = getOpAddedNodeUid(op);
    if (removedUid) {
      for (let i = 0; i < ops.length; i += 1) {
        if (i === index) continue;
        const refs = getOpReferencedNodeUids(ops[i]!);
        if (refs.includes(removedUid)) next.delete(i);
      }
    }
  } else {
    next.add(index);
    const refs = getOpReferencedNodeUids(op);
    if (refs.length > 0) {
      for (let i = 0; i < ops.length; i += 1) {
        const addedUid = getOpAddedNodeUid(ops[i]!);
        if (addedUid && refs.includes(addedUid)) {
          next.add(i);
        }
      }
    }
  }
  return next;
}

function hasAnyEdit(edit: ProposalOpNodeEdit | undefined): boolean {
  if (!edit) return false;
  return (
    (edit.model !== undefined && edit.model.trim().length > 0) ||
    (edit.persona !== undefined && edit.persona.trim().length > 0) ||
    (edit.maxCostUsd !== undefined && edit.maxCostUsd.trim().length > 0)
  );
}

function applyEditToOp(
  op: Record<string, unknown>,
  edit: ProposalOpNodeEdit,
): Record<string, unknown> {
  const kind = String(op.op ?? "");
  const bagKey =
    kind === "instantiate_prefab"
      ? "overrides"
      : kind === "add_custom_node" || kind === "add_node"
        ? (op.config !== undefined ? "config" : "overrides")
        : "patch";
  const prevBag = asRecord(op[bagKey]) ?? {};
  const nextBag: Record<string, unknown> = { ...prevBag };

  if (edit.model !== undefined && edit.model.trim().length > 0) {
    nextBag.model = edit.model.trim();
  }
  if (edit.persona !== undefined && edit.persona.trim().length > 0) {
    nextBag.persona = edit.persona;
  }
  if (edit.maxCostUsd !== undefined && edit.maxCostUsd.trim().length > 0) {
    const parsed = Number(edit.maxCostUsd);
    if (Number.isFinite(parsed) && parsed > 0) {
      const prevBudget = asRecord(nextBag.budget) ?? {};
      nextBag.budget = { ...prevBudget, maxUsd: parsed };
    }
  }
  return { ...op, [bagKey]: nextBag };
}

export function buildCustomizedProposal(
  proposal: CopilotProposal,
  selectedIndices: ReadonlySet<number>,
  opEdits: Readonly<Record<number, ProposalOpNodeEdit>>,
): CustomizedProposalResult {
  const totalCount = proposal.ops.length;
  let editedCount = 0;
  const filteredOps: Array<Record<string, unknown>> = [];

  for (let i = 0; i < totalCount; i += 1) {
    if (!selectedIndices.has(i)) continue;
    const rawOp = proposal.ops[i]!;
    const edit = opEdits[i];
    if (isOpEditableNodeOp(rawOp) && hasAnyEdit(edit)) {
      editedCount += 1;
      filteredOps.push(applyEditToOp(rawOp, edit!));
    } else {
      filteredOps.push(rawOp);
    }
  }

  const customized = filteredOps.length !== totalCount || editedCount > 0;
  if (!customized) {
    return {
      customized: false,
      effectiveProposal: proposal,
      selectedCount: totalCount,
      totalCount,
      editedCount: 0,
    };
  }

  return {
    customized: true,
    effectiveProposal: {
      ...proposal,
      ops: filteredOps,
    },
    selectedCount: filteredOps.length,
    totalCount,
    editedCount,
  };
}
