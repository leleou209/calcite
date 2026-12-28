/**
 * U03 Node unit shared types (pure TypeScript, zero runtime deps).
 */
import type { ComponentType, ReactNode } from "react";
import type { Node } from "@xyflow/react";
import type {
  AppSpecialistNodeConfig,
  BrowserNodeConfig,
  DesktopNodeConfig,
  ExposedControlDef,
  ExposedControlOption,
  ExposedControlType,
  MediaAttachment,
  NodeClassId,
  NodeConfig,
  NodeTriggerConfig,
  WebSourceConfig,
} from "../../types.ts";
import type { FlowNodeData } from "../../lib/flow-graph.ts";
import type { LocaleId } from "../../lib/i18n.ts";

export type { ExposedControlDef, ExposedControlOption, ExposedControlType };

export type ExposedControlValue = string | number | boolean;

export type CalciteFlowNodeData = FlowNodeData & {
  exposedControls?: ExposedControlDef[];
  paramValues?: Record<string, ExposedControlValue>;
  onUpdateExposedControl?: (
    nodeUid: string,
    control: ExposedControlDef,
    value: ExposedControlValue,
  ) => void;
  /** 网页资源节点配置与解析后的截图缩略图 URL。 */
  webSource?: WebSourceConfig;
  webScreenshotUrl?: string;
  webFetching?: boolean;
  onFetchWebSource?: (nodeUid: string) => void;
  /** 浏览器操作员 / 桌面操控员元信息（供画布卡片渲染紧凑护栏徽章）。 */
  toolIds?: string[];
  browserConfig?: BrowserNodeConfig;
  desktopConfig?: DesktopNodeConfig;
  /** 独一应用专员服务节点绑定（模式 4）。 */
  appSpecialistConfig?: AppSpecialistNodeConfig;
  /** Wave 28：画布一等触发器节点配置（定时 / 文件监听 / 本地 Webhook）。 */
  triggerConfig?: NodeTriggerConfig;
  /** 兼容可选失败文本字段（默认优先读 FlowNodeData.errorMessage）。 */
  lastError?: string;
  /** R2-6b：脚本节点的代码 / 命令预览（确保 runState === "failed" 时始终保留用户代码预览而不被错误文案覆盖）。 */
  scriptCodePreview?: string;
  /** Wave C：画布多选态（>=2 节点）时抑制单节点悬浮快操作条，统一交由 MultiSelectActionBar 承接。 */
  multiSelectActive?: boolean;
};

export type CalciteFlowNodeType = Node<CalciteFlowNodeData, "calcite">;

/** Normalized attachment item displayed on node cards. */
export interface DisplayAttachment {
  id?: string;
  kind: string;
  uri: string;
  name?: string;
  mimeType?: string;
  resolvedUrl?: string;
}

/** Shared context passed from `NodeCardShell` to kind-specific `CardBody` renderers. */
export interface NodeCardBodyProps {
  readonly data: CalciteFlowNodeData;
  readonly nodeClass: NodeClassId;
  readonly locale: LocaleId;
  readonly color: string;
  readonly tone: { bg: string; fg: string; border: string };
  readonly localizedStatusLabel: string;
  readonly isBypassed: boolean;
  readonly isMuted: boolean;
  readonly isCollapsed: boolean;
  readonly isChamber: boolean;
  readonly isManagementNode: boolean;
  readonly isCollectionNode: boolean;
  readonly canInlineEdit: boolean;
  readonly canEditExposedControls: boolean;
  readonly hasVisibleExposedControls: boolean;
  readonly visibleExposedControls: ExposedControlDef[];
  readonly attachments: MediaAttachment[];
  readonly displayAttachments: DisplayAttachment[];
  readonly boardPreviewUrl?: string;
  readonly fullText: string;
  readonly rawNodeError: string;
  readonly nodeErrorSnippet?: string;
  readonly nodeErrorTitle: string;
  readonly mediaLoadError: boolean;
  readonly setMediaLoadError: (v: boolean) => void;
  readonly mediaRotation: number;
  readonly autoFittedUrlRef: React.MutableRefObject<string | null>;
  readonly patchConfigInline: (patch: Partial<NodeConfig>, label?: string) => void;
  readonly showSection: (sectionId: string) => boolean;
  readonly hasExplicitCardSections: boolean;
  readonly resolveMarkdownImageSrc: (rawSrc: string) => string | null;
  readonly openMarkdownImage: (rawSrc: string, alt: string) => void;
  readonly recordMediaPointerDown: (event: { clientX: number; clientY: number }) => void;
  readonly wasMediaPointerDrag: (event: { clientX: number; clientY: number }) => boolean;
  readonly badgeSurface: string;
  readonly badgeInk: string;
  readonly badgeBorderBase: string;
  readonly classBadge: string;
  readonly bodySummaryText: string;
  readonly showGenericSummary: boolean;
  readonly mediaSlotContent?: ReactNode;
}

export interface NodeCardHeaderProps {
  readonly data: CalciteFlowNodeData;
  readonly nodeClass: NodeClassId;
  readonly locale: LocaleId;
  readonly color: string;
  readonly tone: { bg: string; fg: string; border: string };
  readonly localizedStatusLabel: string;
  readonly isCollapsed: boolean;
  readonly isBypassed: boolean;
  readonly isManagementNode: boolean;
  readonly classBadge: string;
}

export interface NodeInspectorSectionProps {
  readonly nodeUid: string;
  readonly nodeClass: NodeClassId;
}

export type NodeCardBodyComponent = ComponentType<NodeCardBodyProps>;
export type NodeCardHeaderComponent = ComponentType<NodeCardHeaderProps>;
export type NodeInspectorSectionComponent = ComponentType<NodeInspectorSectionProps>;
