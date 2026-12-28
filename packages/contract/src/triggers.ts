/**
 * @calcite/contract —— Wave 28 触发器与定时任务领域契约（纯类型 + 零依赖同源分组逻辑）。
 *
 * 设计核心：
 * - 双轨融合：画布一等触发器节点（source: "canvas_node"）与工作区独立定时/触发任务（source: "standalone"）
 *   共享同一套调度、监听、Webhook 鉴权、并发控制、历史留痕与失败升级引擎；
 * - 按触发对象所属单位文件夹式管理：全工作区跨多图谱、AI 助手与监督治理统一收敛至
 *   「图谱文件夹（每图谱 1 组）/ AI 助手与监督治理文件夹 / 异常待修复文件夹」；
 * - 安全红线：Webhook 密钥独立存 `.calcite/automations/secrets.json`（0600），永不落 `graph.json` 或日志。
 */
import type { MediaAttachment, PortDataType } from "./v2-types.ts";

/** 首期支持的三大触发器类型。 */
export type TriggerKind = "schedule" | "file_watch" | "webhook";

/** 定时触发模式：标准 5 段 Cron / 固定间隔秒 / 一次性定时。 */
export type ScheduleMode = "cron" | "interval" | "once";

/** 系统休眠或 Daemon 重启期间错过触发窗口时的补偿策略。 */
export type MisfirePolicy = "skip" | "run_once" | "catch_up_latest";

/** 触发器重入并发控制策略。 */
export type TriggerConcurrencyPolicy = "skip" | "queue" | "parallel";

/** 触发执行失败后的默认处理策略。 */
export type TriggerFailurePolicy = "none" | "notify" | "escalate_assistant";

/** 文件系统监听事件类型。 */
export type FileWatchEventType = "create" | "modify" | "delete";

/** Webhook 强制鉴权方式（零裸奔开放接口）。 */
export type WebhookAuthMode = "bearer" | "hmac_sha256" | "header_token";

/** Webhook 响应模式：异步 202（默认）/ 阻塞同步回包 / SSE 实时流。 */
export type WebhookResponseMode = "async_202" | "sync_json" | "sse_stream";

/** 触发器来源形态：画布触发器节点 vs 工作区独立定时/触发任务。 */
export type TriggerSourceKind = "canvas_node" | "standalone";

/** 定时调度配置。 */
export interface ScheduleTriggerConfig {
  mode: ScheduleMode;
  // 标准 5 段 Cron（如 "0 9 * * *"、"*/15 * * * *"、"@daily"），mode === "cron" 时必填。
  cron?: string;
  /** 固定间隔秒数（默认最小 10s，最大 31536000s），mode === "interval" 时必填。 */
  intervalSec?: number;
  /** ISO-8601 一次性触发时刻，mode === "once" 时必填。 */
  onceAtIso?: string;
  /** IANA 时区（如 "Asia/Shanghai"、"UTC"）或 "local"（跟随宿主本机时区）。 */
  timezone?: string;
  /** 离线/休眠错过触发时的补偿策略（默认 "skip"）。 */
  misfirePolicy?: MisfirePolicy;
  /** 错过补偿容忍窗口毫秒（默认 24 小时 = 86_400_000ms）。 */
  misfireGraceMs?: number;
}

/** 文件系统监听配置。 */
export interface FileWatchTriggerConfig {
  /** 监听根目录来源：当前工作区或外部挂载目录。 */
  watchRoot: "workspace" | "mount";
  /** watchRoot === "mount" 时的挂载别名。 */
  mountAlias?: string;
  /** 根目录下的相对子路径（空表示整个根；严禁越界 `..`）。 */
  subpath?: string;
  // 匹配的 Glob 列表（缺省 ["**/*"]）。
  includeGlobs?: string[];
  /** 额外排除的 Glob 列表（内核始终强制排除 .calcite/.git/node_modules/dist/临时文件）。 */
  excludeGlobs?: string[];
  /** 监听的变更事件类型（默认 ["create", "modify"]）。 */
  events?: FileWatchEventType[];
  /** 防抖合并窗口毫秒（默认 1200，范围 200..60000）。 */
  debounceMs?: number;
  /** 触发后冷却毫秒，抑制工作流自写文件引起死循环（默认 3000，范围 0..300000）。 */
  cooldownMs?: number;
}

/** 本地 HTTP Webhook 配置（密钥独立保存于 secrets.json，绝不写进本结构）。 */
export interface WebhookTriggerConfig {
  /** 强制鉴权方式（默认 "bearer"）。 */
  authMode: WebhookAuthMode;
  /** 自定义鉴权头名（header_token 默认 "x-calcite-token"，hmac_sha256 默认 "x-calcite-signature"）。 */
  secretHeader?: string;
  /** 允许的 HTTP 方法（默认 ["POST"]）。 */
  allowedMethods?: Array<"POST" | "PUT">;
  /** 请求体大小上限字节（默认 262144 = 256 KiB，最大 1048576 = 1 MiB）。 */
  maxBodyBytes?: number;
  /** 每分钟每触发器滑动窗口限流上限（默认 30，范围 1..300）。 */
  rateLimitPerMin?: number;
  /** 响应模式：默认 "async_202"；"sync_json" 阻塞等运行/指定节点完成 200 返回结果；"sse_stream" 实时推送 SSE 事件流。 */
  responseMode?: WebhookResponseMode;
  /** sync_json / sse_stream 最大等待时长毫秒（默认 60000，范围 1000..300000）。 */
  syncTimeoutMs?: number;
  /** sync_json / sse_stream 优先等待并提取该节点输出（省略时等整图 run_ended 并取末节点输出）。 */
  responseNodeUid?: string;
  /** sync_json 可选额外读取该黑板槽位的值一并返回。 */
  responseBlackboardKey?: string;
  /** W30：从 Webhook 请求中提取会话 threadId 的路径（如 "body.threadId" / "body.sessionId" / "headers.x-session-id"），实现多用户状态隔离。 */
  sessionKeyPath?: string;
}

/** 触发目标 1：运行指定图包（可选从指定触发器节点起步注入载荷）。 */
export interface GraphRunTriggerTarget {
  kind: "graph_run";
  graphId: string;
  branchId?: string;
  /** 若指定画布触发器节点，将触发载荷直注该节点并驱动下游执行。 */
  entryNodeUid?: string;
  /** 运行模式：from_trigger（有 entryNodeUid 时默认）/ full / dirty_only。 */
  runMode?: "from_trigger" | "full" | "dirty_only";
  /** 可选运行目标模板，支持 {{trigger.name}} / {{trigger.summary}} / {{trigger.payload}} / {{trigger.files}} / {{trigger.firedAt}}。 */
  goalTemplate?: string;
}

/** 触发目标 2：唤醒侧边栏 AI 助手会话并发送结构化消息。 */
export interface AssistantMessageTriggerTarget {
  kind: "assistant_message";
  /** 关联上下文图谱 ID（可省略，默认使用当前/首个工作区图谱）。 */
  graphId?: string;
  /** 绑定已有会话 ID（缺省或 newThreadEachRun=true 时自动新建会话）。 */
  threadId?: string;
  /** 缓存的会话标题（便于离线/折叠态展示）。 */
  threadTitle?: string;
  /** 每次触发是否新建独立会话（默认 false：复用绑定会话保持上下文连续）。 */
  newThreadEachRun?: boolean;
  /** 发送给 AI 助手的消息模板（必填）。 */
  promptTemplate: string;
  /** 无人值守权限档位（默认 "copilot"，严禁默认 "bypass"）。 */
  permissionTier?: "readonly" | "copilot" | "autonomous";
}

/** 触发目标 3：向监督扩散治理引擎发起根订单。 */
export interface GovernanceStartTriggerTarget {
  kind: "governance_start";
  /** 治理根图 ID（可省略，默认取工作区首个/当前图谱）。 */
  graphId?: string;
  branchId?: string;
  /** 绑定发起订单的助手会话 ID（缺省自动新建）。 */
  threadId?: string;
  /** 根任务目标模板（必填）。 */
  objectiveTemplate: string;
  /** 可选验收标准列表。 */
  criteria?: Array<{ id: string; title: string; required?: boolean }>;
  /** 治理模式（无人值守默认 "proposal"，需显式选择才开 "bounded"）。 */
  mode?: "proposal" | "bounded";
  /** 根报告是否强制人工终审（默认 true）。 */
  humanFinalReview?: boolean;
}

export type TriggerTarget =
  | GraphRunTriggerTarget
  | AssistantMessageTriggerTarget
  | GovernanceStartTriggerTarget;

/** 画布一等触发器节点配置块（挂载于 NodeConfig.trigger）。 */
export interface NodeTriggerConfig {
  kind: TriggerKind;
  /** 新拖入画布默认 false，避免未配置完即自动运行。 */
  enabled: boolean;
  schedule?: ScheduleTriggerConfig;
  fileWatch?: FileWatchTriggerConfig;
  webhook?: WebhookTriggerConfig;
  concurrencyPolicy?: TriggerConcurrencyPolicy;
  /** 队列最大深度（concurrencyPolicy === "queue" 时生效，默认 5，最大 20）。 */
  maxQueueDepth?: number;
  onFailure?: TriggerFailurePolicy;
  /** 失败升级目标助手会话 ID（缺省自动复用/创建默认会话）。 */
  failureEscalateThreadId?: string;
  /** 定时触发或手动测试时的默认载荷模板。 */
  payloadTemplate?: string;
  /** 触发运行时默认分支（默认 "main"）。 */
  branchId?: string;
  /** 从本节点启动下游（默认 "from_trigger"）或整图运行（"full"）。 */
  runMode?: "from_trigger" | "full";
  /** 可选运行目标模板。 */
  goalTemplate?: string;
}

/** 工作区独立定时/触发任务定义（持久化于 .calcite/automations/automations.json，零密钥）。 */
export interface StandaloneTriggerDef {
  id: string;
  name: string;
  description?: string;
  kind: TriggerKind;
  enabled: boolean;
  schedule?: ScheduleTriggerConfig;
  fileWatch?: FileWatchTriggerConfig;
  webhook?: WebhookTriggerConfig;
  target: TriggerTarget;
  concurrencyPolicy: TriggerConcurrencyPolicy;
  maxQueueDepth?: number;
  onFailure: TriggerFailurePolicy;
  failureEscalateThreadId?: string;
  payloadTemplate?: string;
  createdAt: number;
  updatedAt: number;
}

/** 触发器实时运行态（持久化于 .calcite/automations/state.json，Git 忽略）。 */
export type TriggerLiveStatus =
  | "idle"
  | "armed"
  | "running"
  | "queued"
  | "waiting_approval"
  | "error"
  | "paused"
  | "completed";

export type TriggerFireOutcome =
  | "running"
  | "succeeded"
  | "failed"
  | "skipped"
  | "waiting_approval"
  | "cancelled";

export type TriggerFireReason =
  | "schedule"
  | "misfire"
  | "file_watch"
  | "webhook"
  | "manual";

export interface TriggerRuntimeState {
  status: TriggerLiveStatus;
  nextFireAt?: number;
  lastFiredAt?: number;
  lastCompletedAt?: number;
  lastStatus?: TriggerFireOutcome;
  lastError?: string;
  lastRunId?: string;
  lastGraphId?: string;
  lastThreadId?: string;
  lastOrderId?: string;
  activeFireCount: number;
  queuedCount: number;
  totalFireCount: number;
  consecutiveFailures: number;
  /** 动态计算的本地 Webhook 完整地址（仅 webhook 类型）。 */
  webhookUrl?: string;
  /** 脱敏后的密钥指纹（如 "cal_wh_••••9f2a"，绝不暴露完整密钥）。 */
  webhookSecretMasked?: string;
  /** 文件监听/配置就绪异常提示（如挂载目录不存在）。 */
  watcherError?: string;
}

/** 触发对象所属单位类型（决定左侧边栏与调度中心的文件夹归属）。 */
export type TriggerUnitType = "graph" | "assistant" | "orphan";

/** 统一视图项：画布触发器节点与独立定时/触发任务合一。 */
export interface WorkspaceTriggerItem {
  id: string;
  source: TriggerSourceKind;
  /** 仅 canvas_node 存在：所属图谱 ID 与节点永久 UID。 */
  graphId?: string;
  nodeUid?: string;
  prefabId?: string;
  name: string;
  description?: string;
  kind: TriggerKind;
  enabled: boolean;
  schedule?: ScheduleTriggerConfig;
  fileWatch?: FileWatchTriggerConfig;
  webhook?: WebhookTriggerConfig;
  target: TriggerTarget;
  concurrencyPolicy: TriggerConcurrencyPolicy;
  maxQueueDepth?: number;
  onFailure: TriggerFailurePolicy;
  failureEscalateThreadId?: string;
  payloadTemplate?: string;
  /** 归属文件夹单位元数据。 */
  unitType: TriggerUnitType;
  unitId: string;
  unitName: string;
  createdAt?: number;
  updatedAt?: number;
  runtime: TriggerRuntimeState;
}

/** 按触发对象所属单位聚合的文件夹节点。 */
export interface TriggerFolderGroup {
  unitType: TriggerUnitType;
  unitId: string;
  unitName: string;
  items: WorkspaceTriggerItem[];
  totalCount: number;
  enabledCount: number;
  activeCount: number;
  errorCount: number;
  waitingCount: number;
}

/** 单次触发执行历史记录（落盘于 .calcite/automations/history.jsonl，已脱敏）。 */
export interface TriggerHistoryRecord {
  fireId: string;
  triggerId: string;
  triggerName: string;
  source: TriggerSourceKind;
  kind: TriggerKind;
  unitType: TriggerUnitType;
  unitId: string;
  unitName: string;
  targetKind: TriggerTarget["kind"];
  reason: TriggerFireReason;
  status: TriggerFireOutcome;
  firedAt: number;
  completedAt?: number;
  durationMs?: number;
  payloadPreview?: string;
  changedFiles?: string[];
  runId?: string;
  graphId?: string;
  threadId?: string;
  orderId?: string;
  escalatedThreadId?: string;
  skipReason?: string;
  error?: string;
}

/** 注入 RunInvocation 的结构化触发载荷上下文（供 RuntimeV2 喂给触发器节点与下游）。 */
export interface TriggerRunContext {
  triggerId: string;
  triggerName: string;
  kind: TriggerKind;
  fireId: string;
  firedAt: number;
  reason: TriggerFireReason;
  entryNodeUid?: string;
  /** W30：Webhook / 触发器提取出的会话隔离 threadId。 */
  threadId?: string;
  payload: string;
  meta: Record<string, unknown>;
  portOutputs?: Record<string, { content: string; dataType?: PortDataType }>;
  attachments?: MediaAttachment[];
}

/** Cron / 定时表达式服务端校验与预览结果。 */
export interface CronPreviewResult {
  valid: boolean;
  error?: string;
  timezone: string;
  descriptionZh?: string;
  descriptionEn?: string;
  nextRuns: number[];
}

/** `trigger.list` RPC 标准返回形态。 */
export interface TriggerListResult {
  items: WorkspaceTriggerItem[];
  folders: TriggerFolderGroup[];
  summary: {
    total: number;
    enabled: number;
    active: number;
    error: number;
    waiting: number;
  };
}

/** 构造画布触发器节点的确定性 ID。 */
export function buildCanvasTriggerId(graphId: string, nodeUid: string): string {
  return `node:${graphId}:${nodeUid}`;
}

/** 解析画布触发器节点 ID；非画布节点返回 undefined。 */
export function parseCanvasTriggerId(id: string): { graphId: string; nodeUid: string } | undefined {
  if (!id.startsWith("node:")) return undefined;
  const rest = id.slice(5);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return undefined;
  return { graphId: rest.slice(0, sep), nodeUid: rest.slice(sep + 1) };
}

/** 解析任意触发器对应的归属单位（图谱文件夹 / AI 助手与监督治理文件夹 / 异常待修复文件夹）。 */
export function resolveTriggerUnit(
  target: TriggerTarget,
  graphNameMap: ReadonlyMap<string, string>,
  sourceGraphId?: string,
): { unitType: TriggerUnitType; unitId: string; unitName: string } {
  if (target.kind === "assistant_message" || target.kind === "governance_start") {
    return {
      unitType: "assistant",
      unitId: "assistant",
      unitName: "AI 助手与监督治理",
    };
  }
  const gid = target.graphId || sourceGraphId || "";
  const gName = gid ? graphNameMap.get(gid) : undefined;
  if (gid && gName !== undefined) {
    return {
      unitType: "graph",
      unitId: gid,
      unitName: gName,
    };
  }
  return {
    unitType: "orphan",
    unitId: gid ? `missing:${gid}` : "missing",
    unitName: gid ? `已移除图谱 (${gid})` : "未绑定目标",
  };
}

/**
 * 全工作区按触发对象所属单位聚合为文件夹树（前后端单一事实源）。
 * - 排序：有任务的图谱文件夹（按图谱顺序）→ AI 助手与监督治理文件夹 → 异常待修复文件夹；
 * - 文件夹内排序：已启用优先 → 画布节点在前、独立任务在后 → 按名称排序；
 * - 可选 `includeEmptyGraphs` 用于调度中心允许直接往任意图谱文件夹新建任务。
 */
export function groupTriggersByUnit(
  items: readonly WorkspaceTriggerItem[],
  graphs: ReadonlyArray<{ graphId: string; name: string }>,
  options?: { includeEmptyGraphs?: boolean; includeEmptyAssistant?: boolean },
): TriggerFolderGroup[] {
  const graphOrder = new Map<string, number>();
  const graphNameMap = new Map<string, string>();
  graphs.forEach((g, idx) => {
    graphOrder.set(g.graphId, idx);
    graphNameMap.set(g.graphId, g.name);
  });

  const bucketMap = new Map<string, TriggerFolderGroup>();
  const ensureBucket = (unitType: TriggerUnitType, unitId: string, unitName: string): TriggerFolderGroup => {
    const key = `${unitType}:${unitId}`;
    let bucket = bucketMap.get(key);
    if (!bucket) {
      bucket = {
        unitType,
        unitId,
        unitName,
        items: [],
        totalCount: 0,
        enabledCount: 0,
        activeCount: 0,
        errorCount: 0,
        waitingCount: 0,
      };
      bucketMap.set(key, bucket);
    }
    return bucket;
  };

  if (options?.includeEmptyGraphs) {
    for (const g of graphs) {
      ensureBucket("graph", g.graphId, g.name);
    }
  }
  if (options?.includeEmptyAssistant) {
    ensureBucket("assistant", "assistant", "AI 助手与监督治理");
  }

  for (const item of items) {
    const unit = resolveTriggerUnit(item.target, graphNameMap, item.graphId);
    const bucket = ensureBucket(unit.unitType, unit.unitId, unit.unitName);
    bucket.items.push({
      ...item,
      unitType: unit.unitType,
      unitId: unit.unitId,
      unitName: unit.unitName,
    });
  }

  const folders = Array.from(bucketMap.values());
  for (const folder of folders) {
    folder.items.sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      if (a.source !== b.source) return a.source === "canvas_node" ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });
    folder.totalCount = folder.items.length;
    folder.enabledCount = folder.items.filter((x) => x.enabled).length;
    folder.activeCount = folder.items.filter(
      (x) => x.runtime.status === "running" || x.runtime.status === "queued",
    ).length;
    folder.errorCount = folder.items.filter(
      (x) => x.runtime.status === "error" || x.runtime.lastStatus === "failed",
    ).length;
    folder.waitingCount = folder.items.filter(
      (x) => x.runtime.status === "waiting_approval",
    ).length;
  }

  const rank = (u: TriggerUnitType): number => (u === "graph" ? 0 : u === "assistant" ? 1 : 2);
  folders.sort((a, b) => {
    const ra = rank(a.unitType);
    const rb = rank(b.unitType);
    if (ra !== rb) return ra - rb;
    if (a.unitType === "graph" && b.unitType === "graph") {
      const ia = graphOrder.get(a.unitId) ?? Number.MAX_SAFE_INTEGER;
      const ib = graphOrder.get(b.unitId) ?? Number.MAX_SAFE_INTEGER;
      if (ia !== ib) return ia - ib;
    }
    return a.unitName.localeCompare(b.unitName, "zh-CN");
  });

  return folders;
}
