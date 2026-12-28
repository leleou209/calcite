/**
 * U03 Node Unit Registry (canonical WorkbenchNodeUiSpec single source of truth).
 *
 * Pure `.ts` module (zero `.tsx` imports) so both Node `--test` gates and
 * Vite/browser runtime consume the exact same canonical registry wrapping
 * `@calcite/prefab`'s `SHARED_NODE_SPECS` (`AG-04`).
 *
 * React `CardBody` & `HeaderBadge` slots are hydrated by `./node-unit-views.tsx`
 * (auto-imported via `units/node/index.ts` and `NodeCardShell.tsx`).
 */
import type { ComponentType } from "react";
import type { NodeClassId } from "../../types.ts";
import {
  SHARED_NODE_SPECS,
  getSharedNodeSpec,
  matchSharedNodeSpec,
} from "../../../../../../packages/prefab/src/shared-node-specs.ts";
import type {
  SharedNodeMatchContext,
  SharedNodeSpec,
} from "../../../../../../packages/contract/src/node-unit-spec.ts";
import type {
  NodeCardBodyProps,
  NodeCardHeaderProps,
  NodeInspectorSectionProps,
} from "./node-card-types.ts";

export type { SharedNodeMatchContext, SharedNodeSpec };

export interface WorkbenchNodeUiSpec {
  readonly kindId: NodeClassId;
  readonly shared: SharedNodeSpec;
  readonly CardBody: ComponentType<NodeCardBodyProps>;
  readonly HeaderBadge?: ComponentType<NodeCardHeaderProps>;
  readonly InspectorSection?: ComponentType<NodeInspectorSectionProps>;
}

const DEFAULT_EMPTY_BODY: ComponentType<NodeCardBodyProps> = () => null;

const uiSlotsByKind = new Map<
  NodeClassId,
  {
    CardBody: ComponentType<NodeCardBodyProps>;
    HeaderBadge?: ComponentType<NodeCardHeaderProps>;
    InspectorSection?: ComponentType<NodeInspectorSectionProps>;
  }
>();

/**
 * Hydrate concrete React view slots for a registered `NodeClassId`.
 * Called by `units/node/node-unit-views.tsx` in browser/workbench runtimes.
 */
export function registerNodeUnitView(
  kindId: NodeClassId,
  slots: {
    CardBody: ComponentType<NodeCardBodyProps>;
    HeaderBadge?: ComponentType<NodeCardHeaderProps>;
    InspectorSection?: ComponentType<NodeInspectorSectionProps>;
  },
): void {
  uiSlotsByKind.set(kindId, slots);
}

/**
 * Canonical `NODE_UNIT_REGISTRY` covering 100% of `SHARED_NODE_SPECS` `kindId`s.
 */
export const NODE_UNIT_REGISTRY: readonly WorkbenchNodeUiSpec[] = Object.freeze(
  SHARED_NODE_SPECS.map((shared) => {
    const kindId = shared.kindId as NodeClassId;
    const spec: WorkbenchNodeUiSpec = {
      kindId,
      shared,
      get CardBody() {
        return uiSlotsByKind.get(kindId)?.CardBody ?? DEFAULT_EMPTY_BODY;
      },
      get HeaderBadge() {
        return uiSlotsByKind.get(kindId)?.HeaderBadge;
      },
      get InspectorSection() {
        return uiSlotsByKind.get(kindId)?.InspectorSection;
      },
    };
    return Object.freeze(spec);
  }),
);

const NODE_UNIT_SPEC_MAP = new Map<NodeClassId, WorkbenchNodeUiSpec>(
  NODE_UNIT_REGISTRY.map((spec) => [spec.kindId, spec]),
);

/** Look up the canonical UI spec for a `NodeClassId`. */
export function getNodeUnitSpec(kindId: NodeClassId): WorkbenchNodeUiSpec {
  const found = NODE_UNIT_SPEC_MAP.get(kindId);
  if (!found) {
    throw new Error(`Unknown NodeClassId in NODE_UNIT_REGISTRY: ${String(kindId)}`);
  }
  return found;
}

/** Resolve the unique `WorkbenchNodeUiSpec` matching a node context (fail-loud on overlap/miss). */
export function resolveNodeUnitSpec(ctx: SharedNodeMatchContext): WorkbenchNodeUiSpec {
  const shared = matchSharedNodeSpec(ctx);
  return getNodeUnitSpec(shared.kindId as NodeClassId);
}

export { SHARED_NODE_SPECS, getSharedNodeSpec, matchSharedNodeSpec };
