/**
 * @calcite/contract —— 跨媒介会话标注选区适配器协议（SelectionAdapter）。
 *
 * 依赖反转（消除 U04/U10 ↔ U06 循环依赖）：
 * - 本协议归属 U01 `@calcite/contract`（纯类型，零 React / DOM / Node fs 依赖）；
 * - U04 画布与 U10 各编辑器各自导出 `SelectionAdapter` 实现；
 * - 工作台装配根将其注册进 U06 `SelectionAdapterRegistry`（实现 `SelectionAdapterRegistryPort`）。
 *
 * 遵守 docs/specs/06-conversation-annotations.md：
 * 1. 「加入会话」(`capture`) 与「保存作品」物理分离；
 * 2. 返回快照证据摘要，默认不外发本地锚点上下文；
 * 3. `reveal` 遇到版本失效时返回 `snapshotOnly` / `ambiguous` / `denied`，严禁静默错位跳转。
 */
import type {
  LocateResult,
  SelectionBlob,
  SelectionConversationMode,
  SelectionOrigin,
  SelectionRef,
  SelectionScope,
} from "./conversation-selection.ts";

/** 捕获选区时的调用上下文。 */
export interface SelectionCaptureContext {
  readonly scope?: Partial<SelectionScope>;
  readonly mode?: SelectionConversationMode;
  readonly instruction?: string;
}

/** 适配器捕获结果（编号 ordinal 与唯一 id 由 U06 DraftStore 统一分配，只增不复用）。 */
export interface SelectionCaptureResult<THandle = unknown> {
  readonly ref: Omit<SelectionRef, "id" | "ordinal">;
  readonly blobs?: readonly SelectionBlob[];
  /** 可选宿主句柄（仅内存态定位辅助，不进入持久化或 RPC）。 */
  readonly handle?: THandle;
}

/** 回溯定位选区时的调用上下文。 */
export interface SelectionRevealContext<THandle = unknown> {
  readonly ref: SelectionRef;
  readonly handle?: THandle;
  /** 若当前视图版本与选区保存版本不一致，调用方应优先展示快照。 */
  readonly expectedRevision?: string;
  readonly preferSnapshotOnMismatch?: boolean;
}

/** 回溯定位结果。 */
export interface SelectionRevealResult {
  readonly status: LocateResult;
  readonly matchedRevision?: string;
  readonly message?: string;
}

/** 单一媒介来源的选区适配器契约。 */
export interface SelectionAdapter<THandle = unknown> {
  /** 适配器唯一 ID（如 `"canvas:graph"`, `"editor:code"`, `"editor:image"`, `"editor:drawing"`, `"editor:office"`, `"assistant:message"`）。 */
  readonly id: string;
  /** 对应的会话选区来源类型。 */
  readonly originKind: SelectionOrigin["kind"];
  /** 可选展示标签 i18n 键。 */
  readonly labelKey?: string;
  /** 判断当前句柄是否具备可捕获选区（纯探测，无副作用）。 */
  canCapture?(handle?: THandle): boolean;
  /** 捕获当前选区与必要证据摘要；严禁触发保存或修改原文件。 */
  capture(
    ctx: SelectionCaptureContext,
    handle?: THandle,
  ): Promise<SelectionCaptureResult<THandle> | null> | SelectionCaptureResult<THandle> | null;
  /** 尝试把历史选区卡片高亮回溯到原处；失败或版本不匹配时诚实返回状态。 */
  reveal(
    ctx: SelectionRevealContext<THandle>,
  ): Promise<SelectionRevealResult> | SelectionRevealResult;
  /** 可选清理临时选区高亮状态。 */
  clear?(handle?: THandle): void;
}

/** U06 注册表对外暴露的最小端口契约（供装配根与单测使用）。 */
export interface SelectionAdapterRegistryPort {
  /** 注册适配器并返回反注册函数。 */
  register<THandle = unknown>(adapter: SelectionAdapter<THandle>): () => void;
  /** 按 ID 移除适配器。 */
  unregister(adapterId: string): boolean;
  /** 按 ID 获取适配器。 */
  get<THandle = unknown>(adapterId: string): SelectionAdapter<THandle> | undefined;
  /** 列出全部或指定 originKind 的已注册适配器。 */
  list(originKind?: SelectionOrigin["kind"]): readonly SelectionAdapter[];
  /** 委托指定适配器捕获选区。 */
  captureFrom<THandle = unknown>(
    adapterId: string,
    ctx: SelectionCaptureContext,
    handle?: THandle,
  ): Promise<SelectionCaptureResult<THandle> | null>;
  /** 委托指定适配器回溯定位历史选区。 */
  revealRef<THandle = unknown>(
    adapterId: string,
    ctx: SelectionRevealContext<THandle>,
  ): Promise<SelectionRevealResult>;
}
