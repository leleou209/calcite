/**
 * U13#delegation-model · Adaptive Delegation Briefs & Task Audit Projection.
 *
 * Pure domain module enforcing:
 * - Three situational phrasing styles: `"familiar" | "standard" | "prior_miss"` (default `"standard"`).
 * - ZERO fixed capability tier/rating labels attached to members.
 * - Identical core contract across all 3 styles (goal, deliverables, permission boundary,
 *   evidence requirements, reference material versions).
 * - Review tasks (`isReview: true`) NEVER pre-fill the review conclusion.
 * - Ordinary non-agent functional nodes (`targetKind === "functional_node"`) receive NO persona/role prompt.
 * - `projectTaskDelegationAudit` surfaces actual model/source, original brief, material versions,
 *   owner node, and review outcome for U13 task details.
 */

export type DelegationBriefStyle = "familiar" | "standard" | "prior_miss";

export type DelegationTargetKind = "worker" | "commander" | "functional_node";

export type DelegationModelSource =
  | "explicit"
  | "commander_default"
  | "temporary_override"
  | "inherited"
  | "unknown";

export interface DelegationMaterialVersion {
  ref: string;
  version: string;
  source?: "resource" | "vault" | "work";
  purpose?: string;
}

export interface ComposeDelegationBriefInput {
  targetKind: DelegationTargetKind;
  ownerNodeUid: string;
  /** Default: `"standard"`. Situational guidance style only — never a member tier. */
  style?: DelegationBriefStyle;
  goal: string;
  deliverables: readonly string[];
  permissionBoundary: readonly string[];
  evidenceRequirements: readonly string[];
  materialVersions: readonly DelegationMaterialVersion[];
  /** Situational context used in `"standard"` and `"prior_miss"` modes. */
  completedContext?: string;
  keyInputs?: readonly string[];
  checkMethod?: string;
  commonPitfalls?: readonly string[];
  /** Specific prior miss detail for `"prior_miss"` mode. */
  priorMissDetail?: string;
  stepOrder?: readonly string[];
  escalationFacts?: string;
  /** Optional review task flag: when true, conclusion MUST never be pre-filled. */
  isReview?: boolean;
  reviewClaim?: string;
  /** Ignored on purpose when `isReview: true` so conclusions are never pre-filled. */
  suggestedConclusion?: string;
  /** Ordinary functional node IO ports & params (only emitted for functional_node). */
  ports?: Readonly<Record<string, unknown>>;
  params?: Readonly<Record<string, unknown>>;
  /** Optional model provenance; distinguishes expected config vs confirmed actual use. */
  effectiveProvider?: string;
  effectiveModel?: string;
  modelSource?: DelegationModelSource;
  modelIsExpectedOnly?: boolean;
}

export interface ComposedDelegationBrief {
  targetKind: DelegationTargetKind;
  ownerNodeUid: string;
  /** Undefined for `functional_node` so ordinary nodes never receive persona/role prompts. */
  style?: DelegationBriefStyle;
  coreContract: {
    goal: string;
    deliverables: string[];
    permissionBoundary: string[];
    evidenceRequirements: string[];
    materialVersions: DelegationMaterialVersion[];
  };
  /** Undefined for `functional_node`. */
  guidanceText?: string;
  /** Always undefined for `functional_node`. */
  persona?: string;
  /** Present only for `functional_node`. */
  functionalPayload?: {
    ports: Record<string, unknown>;
    params: Record<string, unknown>;
  };
  isReview: boolean;
  /** Hard invariant for review tasks: always false. */
  conclusionPreFilled: false;
  modelProvenance: {
    effectiveProvider: string | null;
    effectiveModel: string | null;
    modelSource: DelegationModelSource;
    isExpectedOnly: boolean;
  };
}

export interface TaskDelegationAuditInput {
  ownerNodeUid: string;
  effectiveProvider?: string | null;
  effectiveModel?: string | null;
  modelSource?: DelegationModelSource | null;
  modelIsExpectedOnly?: boolean;
  originalBriefText?: string | null;
  materialVersions?: readonly DelegationMaterialVersion[];
  reviewOutcome?: string | null;
  reworkReason?: string | null;
}

export interface TaskDelegationAuditView {
  ownerNodeUid: string;
  effectiveProvider: string | null;
  effectiveModel: string | null;
  modelSource: DelegationModelSource;
  modelIsExpectedOnly: boolean;
  originalBriefText: string | null;
  materialVersions: DelegationMaterialVersion[];
  reviewOutcome: string | null;
  reworkReason: string | null;
}

function normalizeMaterialVersions(
  versions: readonly DelegationMaterialVersion[],
): DelegationMaterialVersion[] {
  return versions.map((item) => ({
    ref: item.ref.trim(),
    version: item.version.trim(),
    ...(item.source ? { source: item.source } : {}),
    ...(item.purpose ? { purpose: item.purpose.trim() } : {}),
  }));
}

function formatMaterialLines(versions: readonly DelegationMaterialVersion[]): string {
  if (versions.length === 0) return "None";
  return versions
    .map((item) => `${item.ref}@${item.version}${item.purpose ? ` (${item.purpose})` : ""}`)
    .join("; ");
}

function normalizeStyle(style: DelegationBriefStyle | undefined): DelegationBriefStyle {
  if (style === "familiar" || style === "prior_miss") return style;
  return "standard";
}

/**
 * Compose an adaptive delegation brief for a worker, child commander, or functional node.
 *
 * Guarantees identical `coreContract` across `"familiar"`, `"standard"`, and `"prior_miss"`.
 * Functional nodes receive only `ports` / `params` and ZERO persona/role/guidance prompt.
 * Review briefs never pre-fill conclusions even if a caller erroneously passes `suggestedConclusion`.
 */
export function composeDelegationBrief(
  input: ComposeDelegationBriefInput,
): ComposedDelegationBrief {
  const coreContract = {
    goal: input.goal.trim(),
    deliverables: input.deliverables.map((item) => item.trim()).filter(Boolean),
    permissionBoundary: input.permissionBoundary.map((item) => item.trim()).filter(Boolean),
    evidenceRequirements: input.evidenceRequirements.map((item) => item.trim()).filter(Boolean),
    materialVersions: normalizeMaterialVersions(input.materialVersions),
  };

  const modelProvenance = {
    effectiveProvider: input.effectiveProvider?.trim() || null,
    effectiveModel: input.effectiveModel?.trim() || null,
    modelSource: input.modelSource ?? "unknown",
    isExpectedOnly: input.modelIsExpectedOnly === true,
  };

  if (input.targetKind === "functional_node") {
    return {
      targetKind: "functional_node",
      ownerNodeUid: input.ownerNodeUid.trim(),
      coreContract,
      functionalPayload: {
        ports: input.ports ? { ...input.ports } : {},
        params: input.params ? { ...input.params } : {},
      },
      isReview: false,
      conclusionPreFilled: false,
      modelProvenance,
    };
  }

  const style = normalizeStyle(input.style);
  const isReview = input.isReview === true;
  const sections: string[] = [
    `Goal: ${coreContract.goal}`,
    `Deliverables: ${coreContract.deliverables.join("; ")}`,
    `Permissions: ${coreContract.permissionBoundary.join("; ")}`,
    `Evidence required: ${coreContract.evidenceRequirements.join("; ")}`,
    `Materials: ${formatMaterialLines(coreContract.materialVersions)}`,
  ];

  if (isReview) {
    if (input.reviewClaim?.trim()) {
      sections.push(`Claim to verify: ${input.reviewClaim.trim()}`);
    }
    sections.push(
      "Review rule: Verify claims independently against the cited material versions and return findings with evidence. No conclusion is pre-filled.",
    );
  }

  if (style === "familiar") {
    if (input.targetKind === "commander") {
      sections.push(
        "Scope: Organize your direct members and decide the method within your authorized boundary.",
      );
    } else {
      sections.push("Approach: Choose the method that best satisfies the goal and evidence requirements.");
    }
  } else if (style === "standard") {
    if (input.completedContext?.trim()) {
      sections.push(`Completed context: ${input.completedContext.trim()}`);
    }
    if (input.keyInputs?.length) {
      sections.push(`Key inputs: ${input.keyInputs.map((x) => x.trim()).filter(Boolean).join("; ")}`);
    }
    if (input.commonPitfalls?.length) {
      sections.push(
        `Watch for: ${input.commonPitfalls.map((x) => x.trim()).filter(Boolean).join("; ")}`,
      );
    }
    if (input.checkMethod?.trim()) {
      sections.push(`Suggested check: ${input.checkMethod.trim()}`);
    }
    if (input.targetKind === "commander") {
      sections.push(
        "Scope: Coordinate your direct members independently and escalate only cross-scope conflicts or missing authority.",
      );
    }
  } else {
    if (input.priorMissDetail?.trim()) {
      sections.push(`Specific gap from prior attempt: ${input.priorMissDetail.trim()}`);
    }
    if (input.stepOrder?.length) {
      sections.push(
        `Key order of checks: ${input.stepOrder.map((x, i) => `${i + 1}. ${x.trim()}`).join(" ")}`,
      );
    }
    if (input.commonPitfalls?.length) {
      sections.push(
        `Edge cases to verify: ${input.commonPitfalls.map((x) => x.trim()).filter(Boolean).join("; ")}`,
      );
    }
    if (input.checkMethod?.trim()) {
      sections.push(`Verification method: ${input.checkMethod.trim()}`);
    }
    if (input.escalationFacts?.trim()) {
      sections.push(`When blocked, return these facts: ${input.escalationFacts.trim()}`);
    }
    if (input.targetKind === "commander") {
      sections.push(
        "Scope: Keep independent judgment while closing the noted gap across your direct branch.",
      );
    }
  }

  return {
    targetKind: input.targetKind,
    ownerNodeUid: input.ownerNodeUid.trim(),
    style,
    coreContract,
    guidanceText: sections.join("\n"),
    isReview,
    conclusionPreFilled: false,
    modelProvenance,
  };
}

/**
 * Project a task's delegation & model-usage audit details for U13 UI read-only display.
 * Never fabricates missing model metadata or member tier labels.
 */
export function projectTaskDelegationAudit(
  record: TaskDelegationAuditInput,
): TaskDelegationAuditView {
  return {
    ownerNodeUid: record.ownerNodeUid.trim(),
    effectiveProvider: record.effectiveProvider?.trim() || null,
    effectiveModel: record.effectiveModel?.trim() || null,
    modelSource: record.modelSource ?? "unknown",
    modelIsExpectedOnly: record.modelIsExpectedOnly === true,
    originalBriefText: record.originalBriefText?.trim() || null,
    materialVersions: normalizeMaterialVersions(record.materialVersions ?? []),
    reviewOutcome: record.reviewOutcome?.trim() || null,
    reworkReason: record.reworkReason?.trim() || null,
  };
}
