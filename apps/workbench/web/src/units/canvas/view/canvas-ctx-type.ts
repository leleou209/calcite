/**
 * U04 Layer 5 · Shared typed runtime context interface connecting FlowCanvas shell and split hooks/panels.
 */
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from "react";
import type { DaemonTransport } from "../../../api/transport.ts";
import type { CanvasContextTarget } from "../../../components/CanvasContextMenu.tsx";
import type { InteractionState, InteractionStore } from "../../../store/interaction-store.ts";
import type { LayoutState, LayoutStore } from "../../../store/layout-store.ts";
import type { LocaleId } from "../../../lib/i18n.ts";
import type { NodePaletteGroupKey } from "../../../lib/node-kind-registry.ts";
import type { useThemePrefs } from "../../../lib/theme-prefs.ts";
import type { CanvasWheelMode } from "../../../lib/canvas-prefs.ts";
import type { Layout, LayoutEntry, MediaAttachment, PortDataType, PortDef, Prefab, RunView, Topology } from "../../../types.ts";
import type { buildFlowGraph } from "../../../lib/flow-graph.ts";
import type { GraphOpPayload, RelayGroupSummary } from "../../../lib/wiring-ui.ts";
import type { CanvasNode, CanvasServerView, FlowCanvasProps, FlowNode, RelayPeekArcItem } from "./canvas-types.ts";
import type { WiringFlowNodeType } from "../../../components/WiringFlowNodes.tsx";
import type { useConfirmDialog } from "../../../components/ConfirmAction.tsx";

export interface ChamberMutateContext {
  graph: Topology;
  layout?: Layout;
}

export type ChamberMutator = (ctx: ChamberMutateContext) => { graph: Topology; layout?: Layout } | null | undefined;

export interface WireDropMenuState {
  clientX: number;
  clientY: number;
  flowPos: { x: number; y: number };
  fromNodeId: string;
  fromHandleId: string | null;
  fromHandleType: "source" | "target";
  portDataType: PortDataType;
  sourceNodeLabel: string;
}

export interface FlowCanvasCtx {
  topology: Topology;
  topologyRef: MutableRefObject<Topology>;
  activeTopology: Topology;
  activeTopologyRef: MutableRefObject<Topology>;
  prefabs: Prefab[];
  prefabsById: Record<string, Prefab>;
  prefabsByIdRef: MutableRefObject<Record<string, Prefab>>;
  prefabsMap: Map<string, Prefab>;
  server: CanvasServerView;
  transport: DaemonTransport;
  layoutStore: LayoutStore;
  layoutState: LayoutState;
  activeLayoutNodes: Record<string, LayoutEntry>;
  interactionStore: InteractionStore;
  inter: {
    selectedNodeUids: string[];
    selectedNodeUid: string | null;
    selectedEdgeId: string | null;
    copilotPreview: InteractionState["copilotPreview"];
    focusNodeUid: string | null;
    scrubberLiveFollow: boolean;
    armedPrefabId: string | null;
  };
  mode: "studio" | "run";
  props: FlowCanvasProps;
  propsRef: MutableRefObject<FlowCanvasProps>;
  theme: ReturnType<typeof useThemePrefs>;
  locale: LocaleId;
  localeRef: MutableRefObject<LocaleId>;
  displayedRunView: RunView | null;
  activeRunId: string | null;
  runEvents: CanvasServerView["runEvents"];
  pinned: Set<string>;
  setPinned: Dispatch<SetStateAction<Set<string>>>;
  libraryOpen: boolean;
  setLibraryOpen: Dispatch<SetStateAction<boolean>>;
  libraryQuery: string;
  setLibraryQuery: Dispatch<SetStateAction<string>>;
  libraryCategory: NodePaletteGroupKey | "all";
  setLibraryCategory: Dispatch<SetStateAction<NodePaletteGroupKey | "all">>;
  quickRunOpen: boolean;
  setQuickRunOpen: Dispatch<SetStateAction<boolean>>;
  quickRunGoal: string;
  setQuickRunGoal: Dispatch<SetStateAction<string>>;
  quickRunBudget: string;
  setQuickRunBudget: Dispatch<SetStateAction<string>>;
  quickRunBusy: boolean;
  setQuickRunBusy: Dispatch<SetStateAction<boolean>>;
  runBusy: boolean;
  setRunBusy: Dispatch<SetStateAction<boolean>>;
  gateDismissed: string | null;
  setGateDismissed: Dispatch<SetStateAction<string | null>>;
  wheelMode: CanvasWheelMode;
  setWheelMode: Dispatch<SetStateAction<CanvasWheelMode>>;
  contextMenu: CanvasContextTarget | null;
  setContextMenu: Dispatch<SetStateAction<CanvasContextTarget | null>>;
  editingDesignNodeUid: string | null;
  setEditingDesignNodeUid: Dispatch<SetStateAction<string | null>>;
  chamberPath: string[];
  chamberPathRef: MutableRefObject<string[]>;
  setChamberPath: (next: string[] | ((prev: string[]) => string[])) => void;
  chamberMutationQueueRef: MutableRefObject<Promise<unknown>>;
  inChamber: boolean;
  spacePanning: boolean;
  setSpacePanning: Dispatch<SetStateAction<boolean>>;
  middlePanning: boolean;
  setMiddlePanning: Dispatch<SetStateAction<boolean>>;
  isConnecting: boolean;
  setIsConnecting: Dispatch<SetStateAction<boolean>>;
  dropHoverNodeUid: string | null;
  setDropHoverNodeUid: Dispatch<SetStateAction<string | null>>;
  connectingFromRef: MutableRefObject<{
    nodeId: string;
    handleId: string | null;
    handleType: "source" | "target" | null;
  } | null>;
  shortcutsOpen: boolean;
  setShortcutsOpen: Dispatch<SetStateAction<boolean>>;
  cmdPaletteOpen: boolean;
  setCmdPaletteOpen: Dispatch<SetStateAction<boolean>>;
  cmdPaletteSpawnPos: { x: number; y: number } | null;
  setCmdPaletteSpawnPos: Dispatch<SetStateAction<{ x: number; y: number } | null>>;
  wireDropMenu: WireDropMenuState | null;
  setWireDropMenu: Dispatch<SetStateAction<WireDropMenuState | null>>;
  clipboardRef: MutableRefObject<string[]>;
  marqueeDraggingRef: MutableRefObject<boolean>;
  quickRunBusyRef: MutableRefObject<Set<string>>;
  pinBusyRef: MutableRefObject<Set<string>>;
  resetSessionBusyRef: MutableRefObject<Set<string>>;
  chamberTestPopoverOpen: boolean;
  setChamberTestPopoverOpen: Dispatch<SetStateAction<boolean>>;
  chamberTestInputs: Record<string, string>;
  setChamberTestInputs: Dispatch<SetStateAction<Record<string, string>>>;
  chamberTestInputsRef: MutableRefObject<Record<string, string>>;
  chamberTestAutoFilledPins: Record<string, string>;
  setChamberTestAutoFilledPins: Dispatch<SetStateAction<Record<string, string>>>;
  chamberTestBusy: boolean;
  setChamberTestBusy: Dispatch<SetStateAction<boolean>>;
  chamberInitKeyRef: MutableRefObject<string>;
  confirmDialog: ReturnType<typeof useConfirmDialog>;
  mediaTicket: string | null;
  mediaRevision: number;
  collectionEditorUid: string | null;
  setCollectionEditorUid: Dispatch<SetStateAction<string | null>>;
  fetchingWebNodeUids: Record<string, boolean>;
  setFetchingWebNodeUids: Dispatch<SetStateAction<Record<string, boolean>>>;
  applyOps: (ops: Array<Record<string, unknown>>, message: string) => Promise<boolean>;
  applyOpsRef: MutableRefObject<((ops: Array<Record<string, unknown>>, message: string) => Promise<boolean>) | null>;
  mutateActiveChamber: (mutator: ChamberMutator, message: string) => Promise<boolean>;
  mutateActiveChamberRef: MutableRefObject<((mutator: ChamberMutator, message: string) => Promise<boolean>) | null>;
  applyWiringOps: (ops: GraphOpPayload[], message: string, layoutPatch?: Record<string, LayoutEntry>) => Promise<boolean>;
  applyWiringOpsRef: MutableRefObject<(ops: GraphOpPayload[], message: string, layoutPatch?: Record<string, LayoutEntry>) => Promise<boolean>>;
  deleteEdgeRef: MutableRefObject<((edgeId: string) => Promise<void>) | null>;
  deleteNodesRef: MutableRefObject<((uids: string[], reason: string) => Promise<void>) | null>;
  toggleBypassSelectedRef: MutableRefObject<((uids: string[]) => Promise<void>) | null>;
  addChamberBusPinRef: MutableRefObject<((side: "in" | "out") => Promise<void>) | null>;
  removeChamberBusPinRef: MutableRefObject<((side: "in" | "out", pinId: string) => Promise<void>) | null>;
  spawnChildCommanderRef: MutableRefObject<((parentUid: string) => Promise<void>) | null>;
  spawnChildWorkerRef: MutableRefObject<((parentUid: string) => Promise<void>) | null>;
  ensureClickAddedNodeVisibleRef: MutableRefObject<((uid: string) => void) | null>;
  extractCollectionItemRef: MutableRefObject<
    ((nodeUid: string, item: MediaAttachment, remove?: boolean) => Promise<void>) | null
  >;
  built: ReturnType<typeof buildFlowGraph>;
  builtNodesRef: MutableRefObject<ReturnType<typeof buildFlowGraph>["nodes"]>;
  flowNodes: Array<FlowNode | WiringFlowNodeType>;
  nodes: CanvasNode[];
  setNodes: Dispatch<SetStateAction<CanvasNode[]>>;
  relayGroups: RelayGroupSummary[];
  relayGroupByKey: Map<string, RelayGroupSummary>;
  activePeekRelayGroupKey: string | null;
  relayPeekArcs: RelayPeekArcItem[];
  chamberWiredInputPins: PortDef[];
  chamberBusPinOutputs: Record<string, string>;
  canvasRef: RefObject<HTMLDivElement | null>;
  lastPanePaletteOpenAtRef: MutableRefObject<number>;
  fitCanvasViewRef: MutableRefObject<(opts?: { duration?: number }) => void>;
  fitCanvasView: (opts?: { duration?: number }) => void;
  setTimeTravelView: Dispatch<SetStateAction<RunView | null>>;
  desktopApp: boolean;
  prefabBuckets: Array<{ key: NodePaletteGroupKey; description?: string; prefabs: Prefab[] }>;
  visiblePrefabBuckets: Array<{ key: NodePaletteGroupKey; description?: string; prefabs: Prefab[] }>;
  onRefresh: () => Promise<void>;
  // Dynamic hook outputs attached progressively via Object.assign
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
}
