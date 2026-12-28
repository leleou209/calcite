/**
 * @calcite/contract —— 统一领域异常。
 *
 * 每个异常携带固定 `httpStatus` + 稳定 `code` + 结构化 `data`，
 * 供 @calcite/rpc 第 4 层「领域错误映射」直接序列化（specs/04 §2.1）：
 *   GraphConflictError      -> 409 GRAPH_VERSION_CONFLICT
 *   GraphValidationError    -> 422 GRAPH_VALIDATION_FAILED
 *   BudgetExceededError     -> 402 BUDGET_EXCEEDED
 *   ResourceNotFoundError   -> 404 RESOURCE_NOT_FOUND
 *   ArchiveCorruptError     -> 500 STORAGE_CORRUPT
 *   PrefabError             -> 422 PREFAB_ERROR
 *
 * 诚实原则：损坏文件/非法参数一律 fail-loud，不做静默兜底。
 */
import type { GraphDiagnostic } from "./index.ts";

export interface CalciteErrorJson {
  code: string;
  message: string;
  httpStatus: number;
  data?: unknown;
}

export interface GraphConflictData {
  baseVersion: number;
  currentVersion: number;
}

export interface GraphValidationData {
  diagnostics: GraphDiagnostic[];
}

export interface BudgetExceededData {
  totalUsd: number;
  limitUsd: number;
}

export interface ResourceNotFoundData {
  resource: string;
  id: string;
}

export interface ArchiveCorruptData {
  filePath: string;
  detail?: string;
}

export interface PrefabErrorData {
  reason: string;
  detail?: unknown;
}

export interface ModelNotConfiguredData {
  missingNodes: Array<{ nodeUid: string; label: string; reason: string }>;
}

/** 所有领域异常的基类。`instanceof CalciteError` 可统一捕获。 */
export abstract class CalciteError<TData = unknown> extends Error {
  abstract readonly httpStatus: number;
  abstract readonly code: string;
  readonly data?: TData;

  protected constructor(message: string, data?: TData, options?: { cause?: unknown }) {
    super(message, options && "cause" in options ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.data = data;
  }

  /** RPC / HTTP 序列化形态（绝不把堆栈透给前端）。 */
  toJSON(): CalciteErrorJson {
    const json: CalciteErrorJson = {
      code: this.code,
      message: this.message,
      httpStatus: this.httpStatus,
    };
    if (this.data !== undefined) json.data = this.data;
    return json;
  }
}

/** 图版本乐观锁冲突（409）。严禁自动 rebase / 合并。 */
export class GraphConflictError extends CalciteError<GraphConflictData> {
  readonly httpStatus = 409;
  readonly code = "GRAPH_VERSION_CONFLICT";

  constructor(graphId: string, baseVersion: number, currentVersion: number) {
    super(
      `图 '${graphId}' 版本冲突：基线 v${baseVersion}，当前 v${currentVersion}；请重新拉取后人工确认`,
      { baseVersion, currentVersion },
    );
  }
}

/** 图编译/编辑校验失败（422）。整批 op 回滚，不 bump 版本。 */
export class GraphValidationError extends CalciteError<GraphValidationData> {
  readonly httpStatus = 422;
  readonly code = "GRAPH_VALIDATION_FAILED";

  constructor(graphId: string, diagnostics: GraphDiagnostic[]) {
    const errors = diagnostics.filter((d) => d.severity === "error");
    const summary = (errors.length > 0 ? errors : diagnostics)
      .map((d) => `[${d.code}] ${d.message}`)
      .join("；");
    super(`图 '${graphId}' 校验失败：${summary}`, { diagnostics: [...diagnostics] });
  }
}

/** 费用/Token/时长预算超额（402）：运行挂起等待人工放宽或停止。 */
export class BudgetExceededError extends CalciteError<BudgetExceededData> {
  readonly httpStatus = 402;
  readonly code = "BUDGET_EXCEEDED";

  constructor(totalUsd: number, limitUsd: number) {
    super(`费用预算超额：已花费 $${totalUsd}，上限 $${limitUsd}`, { totalUsd, limitUsd });
  }
}

/** 资源不存在（404）。 */
export class ResourceNotFoundError extends CalciteError<ResourceNotFoundData> {
  readonly httpStatus = 404;
  readonly code = "RESOURCE_NOT_FOUND";

  constructor(resource: string, id: string) {
    super(`资源不存在：${resource} '${id}'`, { resource, id });
  }
}

/** 留档/索引文件损坏（500）。fail-loud，绝不当空槽位覆盖重编号。 */
export class ArchiveCorruptError extends CalciteError<ArchiveCorruptData> {
  readonly httpStatus = 500;
  readonly code = "STORAGE_CORRUPT";

  constructor(filePath: string, detail?: string) {
    super(`留档文件损坏：${filePath}${detail ? `（${detail}）` : ""}`, { filePath, detail });
  }
}

/** 预制件领域错误（422）：继承环、父级缺失、非法修改内置件等。 */
export class PrefabError extends CalciteError<PrefabErrorData> {
  readonly httpStatus = 422;
  readonly code = "PREFAB_ERROR";

  constructor(reason: string, detail?: unknown) {
    super(`预制件错误 [${reason}]${detail === undefined ? "" : `：${formatDetail(detail)}`}`, {
      reason,
      detail,
    });
  }
}

/** 模型/Provider 未配置（422）：启动含 worker/judge 的运行前 fail-fast。 */
export class ModelNotConfiguredError extends CalciteError<ModelNotConfiguredData> {
  readonly httpStatus = 422;
  readonly code = "MODEL_NOT_CONFIGURED";

  constructor(missingNodes: ModelNotConfiguredData["missingNodes"], detail?: string) {
    super(
      detail ?? `模型未配置：${missingNodes.map((n) => `${n.nodeUid}（${n.label}）`).join(", ")}`,
      { missingNodes },
    );
  }
}

export interface SelectionErrorData {
  reason: string;
  issues?: Array<{ path: string; message: string }>;
  detail?: unknown;
}

/** 会话标注载荷校验失败（422）。 */
export class SelectionValidationError extends CalciteError<SelectionErrorData> {
  readonly httpStatus = 422;
  readonly code = "SELECTION_INVALID";

  constructor(message: string, data: SelectionErrorData = { reason: "invalid_selection" }) {
    super(message, data);
  }
}

export interface SelectionConflictData {
  requestId: string;
  threadId: string;
  existingTurnId?: string;
}

/** 相同 requestId 搭配不同载荷冲突（409）。 */
export class SelectionConflictError extends CalciteError<SelectionConflictData> {
  readonly httpStatus = 409;
  readonly code = "SELECTION_REQUEST_CONFLICT";

  constructor(requestId: string, threadId: string, existingTurnId?: string) {
    super(
      `请求 ${requestId} 已存在但内容不一致，已拒绝重复提交（请刷新会话或重新发起新提问）`,
      { requestId, threadId, ...(existingTurnId ? { existingTurnId } : {}) },
    );
  }
}

export interface ModelVisionUnsupportedData {
  providerId?: string;
  modelId?: string;
  itemOrdinals: number[];
  reason: string;
}

/** 当前解析模型不支持视觉输入（422）：落盘前拦截，保留草稿供切换模型或改纯文字。 */
export class ModelVisionUnsupportedError extends CalciteError<ModelVisionUnsupportedData> {
  readonly httpStatus = 422;
  readonly code = "MODEL_VISION_UNSUPPORTED";

  constructor(data: ModelVisionUnsupportedData, message?: string) {
    const ordinals = data.itemOrdinals.length > 0 ? data.itemOrdinals.join("、") : "所选";
    super(
      message ?? `当前模型无法读取第 ${ordinals} 项的图片：${data.reason}`,
      data,
    );
  }
}

function formatDetail(detail: unknown): string {
  if (typeof detail === "string") return detail;
  try {
    return JSON.stringify(detail);
  } catch {
    return String(detail);
  }
}
