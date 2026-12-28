import { pickLocale } from "../lib/i18n.ts";
import {
  type InspectorProps,
  type ModelMediaCapability,
  classifyModelMediaCapability,
  useInspectorCore,
  InspectorActiveView,
} from "../units/inspector/index.ts";
import { EdgeInspectorView } from "../units/inspector/sections/EdgeInspectorView.tsx";

export type { InspectorProps, ModelMediaCapability };
export { classifyModelMediaCapability };

export function Inspector(props: InspectorProps) {
  const core = useInspectorCore(props);
  if (!core.selectedNode) {
    const selectedEdgeId = core.inter.selectedEdgeId;
    const selectedEdge =
      selectedEdgeId && props.topology ? props.topology.edges[selectedEdgeId] : undefined;
    if (selectedEdge && props.topology) {
      return (
        <EdgeInspectorView
          edge={selectedEdge}
          topology={props.topology}
          prefabs={props.prefabs}
          transport={props.transport}
          locale={core.locale}
          notify={(msg, tone) => props.interactionStore.notify(msg, tone)}
          onTopologyApplied={(next) => props.onTopologyApplied?.(next)}
          onDraftDirty={props.onDraftDirty}
          onClose={props.onClose}
        />
      );
    }
    return (
      <div className="insp-body">
        <div className="insp-empty">
          {pickLocale(core.locale, "选择一个节点或连线查看设置与运行结果。", "Select a node or edge to inspect settings and outputs.")}
        </div>
      </div>
    );
  }
  return <InspectorActiveView core={core} />;
}
