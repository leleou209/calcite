import type { RunKind } from "../types.ts";

/**
 * 面向普通创作者与非程序员用户的统一中文文案与状态格式化字典。
 * 作为画布卡片、属性栏、端口管理、聚焦编辑器、底部控制台、弹窗与次级页面的唯一人话真源，
 * 避免裸露英文枚举、RPC 方法名、代码字段名或同类信息重复。
 */

export const TOOL_LABELS: Record<string, string> = {
  read: "读取文件",
  read_file: "读取文件",
  write: "新建/写入文件",
  write_file: "新建/写入文件",
  edit: "修改文件",
  edit_file: "修改文件",
  bash: "运行命令",
  run_command: "运行命令",
  grep: "搜索文件内容",
  search_files: "搜索文件内容",
  find: "查找文件",
  ls: "查看目录",
  list_dir: "查看目录",
  ask_human: "向你提问",
  judge_decision: "提交评审结论",
  submit_plan: "提交步骤计划",
  submit_spec: "提交规格说明",
  office_parse: "解析办公文档",
  web_search: "联网搜索",
  fetch_url: "读取网页",
};

export function formatToolName(toolName: string | undefined | null): string {
  if (!toolName) return "工具操作";
  const key = toolName.trim();
  return TOOL_LABELS[key] ?? TOOL_LABELS[key.toLowerCase()] ?? key;
}

export function formatToolAction(toolName: string | undefined | null): string {
  if (!toolName) return "正在使用工具…";
  const key = toolName.trim();
  const label = TOOL_LABELS[key] ?? TOOL_LABELS[key.toLowerCase()];
  return label ? `正在${label}…` : "正在调用扩展工具…";
}

export const RUN_STATUS_LABELS: Record<string, string> = {
  idle: "未运行",
  ready: "就绪",
  pending: "等待运行",
  queued: "排队中",
  running: "运行中",
  waiting: "等待确认",
  waiting_human: "等待你确认",
  paused: "已暂停",
  blocked: "受阻",
  interrupted: "已中断",
  completed: "已完成",
  complete: "已完成",
  done: "已完成",
  succeeded: "已完成",
  failed: "执行失败",
  error: "执行出错",
  cancelled: "已取消",
  canceled: "已取消",
  aborted: "已中止",
  skipped: "已跳过",
  rejected: "已打回",
  cached: "复用上次结果",
  fresh: "最新结果",
  stale: "需要重跑",
  pinned: "已锁定",
};

export function formatRunStatus(status: string | undefined | null): string {
  if (!status) return "未运行";
  const key = status.trim().toLowerCase();
  return RUN_STATUS_LABELS[key] ?? status;
}

export const ASSURANCE_LABELS: Record<string, string> = {
  attested: "已验证",
  correlated: "已关联核验",
  recorded: "已记录",
};

export function formatAssurance(assurance: string | undefined | null): string {
  if (!assurance) return "已记录";
  return ASSURANCE_LABELS[assurance.trim().toLowerCase()] ?? assurance;
}

export const VERDICT_LABELS: Record<string, string> = {
  pass: "通过",
  reject: "打回修改",
  error: "异常",
};

export function formatVerdict(verdict: string | undefined | null): string {
  if (!verdict) return "—";
  return VERDICT_LABELS[verdict.trim().toLowerCase()] ?? verdict;
}

export const EXEC_MODE_LABELS: Record<string, string> = {
  active: "正常运行",
  bypass: "跳过直通",
  mute: "暂停停用",
};

export function formatExecMode(mode: string | undefined | null): string {
  if (!mode) return "正常运行";
  return EXEC_MODE_LABELS[mode.trim().toLowerCase()] ?? mode;
}

export const TOOL_MODE_LABELS: Record<string, string> = {
  readonly: "仅查看",
  readwrite: "可查看与修改",
  custom: "自定义工具",
  none: "不使用工具",
};

export function formatToolMode(mode: string | undefined | null): string {
  if (!mode) return "仅查看";
  return TOOL_MODE_LABELS[mode.trim().toLowerCase()] ?? mode;
}

export const OUTPUT_CONTRACT_MODE_LABELS: Record<string, string> = {
  text: "普通文本",
  plan_json: "步骤计划",
  spec_json: "规格说明",
  verdict: "评审结论（通过/打回）",
  route: "条件分支",
  custom_schema: "自定义结构",
};

export function formatOutputContractMode(mode: string | undefined | null): string {
  if (!mode) return "普通文本";
  return OUTPUT_CONTRACT_MODE_LABELS[mode.trim().toLowerCase()] ?? mode;
}

export const THINKING_LEVEL_LABELS: Record<string, string> = {
  off: "关闭",
  minimal: "极速",
  low: "轻度思考",
  medium: "标准思考",
  high: "深度思考",
  xhigh: "超深度思考",
};

export function formatThinkingLevel(level: string | undefined | null): string {
  if (!level) return "标准思考";
  return THINKING_LEVEL_LABELS[level.trim().toLowerCase()] ?? level;
}

export const FILE_STATUS_LABELS: Record<string, string> = {
  modified: "已修改",
  added: "新增",
  deleted: "已删除",
  renamed: "已重命名",
};

export function formatFileStatus(status: string | undefined | null): string {
  if (!status) return "已改动";
  return FILE_STATUS_LABELS[status.trim().toLowerCase()] ?? status;
}

export const ATTACHMENT_KIND_LABELS: Record<string, string> = {
  image: "图片",
  video: "视频",
  audio: "音频",
  document: "文档",
  text: "文本",
  file: "文件",
};

export function formatAttachmentKind(kind: string | undefined | null): string {
  if (!kind) return "文件";
  return ATTACHMENT_KIND_LABELS[kind.trim().toLowerCase()] ?? "文件";
}

export const PREVIEW_MODE_LABELS: Record<string, string> = {
  markdown: "文档",
  text: "纯文本",
  json: "结构化数据",
  html: "网页",
  image: "图片",
  video: "视频",
};

export function formatPreviewMode(mode: string | undefined | null): string {
  if (!mode) return "文档";
  return PREVIEW_MODE_LABELS[mode.trim().toLowerCase()] ?? mode;
}

export const EDGE_KIND_DISPLAY_LABELS: Record<string, string> = {
  required: "正常流转",
  normal: "正常流转",
  optional: "可选参考",
  conditional: "条件分支",
  route: "条件分支",
  reject: "打回重做",
  error: "出错时",
  return: "回环控制",
};

export function formatEdgeKind(kind: string | undefined | null): string {
  if (!kind) return "正常流转";
  return EDGE_KIND_DISPLAY_LABELS[kind.trim().toLowerCase()] ?? kind;
}

export const PORT_DATA_TYPE_LABELS: Record<string, string> = {
  text: "文本",
  json: "结构化数据",
  image: "图片",
  document: "文档 / PDF",
  video: "视频",
  audio: "音频",
  file: "文件",
  bundle: "组合包",
  any: "任意类型",
};

export function formatPortDataType(dt: string | undefined | null): string {
  if (!dt) return "任意类型";
  return PORT_DATA_TYPE_LABELS[dt.trim().toLowerCase()] ?? dt;
}

export const PORT_ROLE_DISPLAY_LABELS: Record<string, string> = {
  normal: "正常输出",
  reject: "打回重做",
  route: "条件分支",
  artifact: "生成文件",
  error: "出错时",
  return: "回环控制",
  required: "必需输入",
  optional: "可选输入",
  reference: "参考素材",
  revision: "修改意见",
};

export function formatPortRole(role: string | undefined | null): string {
  if (!role) return "正常输出";
  return PORT_ROLE_DISPLAY_LABELS[role.trim().toLowerCase()] ?? role;
}

export const WORKSPACE_ISOLATION_LABELS: Record<string, string> = {
  shared: "共享同一文件夹",
  worktree: "独立副本（互不干扰）",
};

export const JOIN_POLICY_LABELS: Record<string, string> = {
  AND: "等所有上游完成",
  XOR: "只取首个触发分支",
  ANY: "任一上游完成即启动",
};

export const CONFIG_FIELD_LABELS: Record<string, string> = {
  label: "节点名称",
  persona: "核心指令",
  model: "使用模型",
  provider: "服务商",
  tools: "可用工具",
  toolMode: "工具权限",
  workspaceIsolation: "文件隔离方式",
  snapshotBeforeRun: "运行前自动备份",
  references: "引用文档",
  joinPolicy: "多路等待方式",
  retry: "失败重试设置",
  "retry.maxAttempts": "失败最多重试次数",
  "retry.backoffMs": "重试等待时间",
  outputContract: "输出与验收要求",
  "outputContract.mode": "输出格式",
  "outputContract.criteria": "验收标准",
  "outputContract.routes": "可选分支",
  blackboardReads: "读取共享变量",
  blackboardWrites: "写入共享变量",
  mountGrants: "外部文件夹权限",
  ports: "输入输出接口",
  source: "素材内容",
  "source.mode": "素材来源",
  "source.text": "任务说明",
  "source.filePath": "引用文件路径",
  "source.attachments": "素材附件",
  script: "功能与脚本设置",
  "script.runtime": "运行方式",
  "script.command": "执行命令",
  "script.code": "脚本代码",
  "script.timeoutMs": "超时时间",
  "script.testPreset": "测试方式",
  gate: "人工确认设置",
  "gate.promptTemplate": "审核提示说明",
  "gate.allowEditPayload": "允许审核时修改内容",
  "gate.options": "审核按钮选项",
  subgraph: "引用产线设置",
  "subgraph.targetGraphId": "关联产线",
  sink: "交付与保存设置",
  "sink.previewMode": "预览方式",
  "sink.writeFile": "同时保存到文件",
  "sink.outputPath": "文件保存路径",
  "sink.format": "保存格式",
  "sink.writeMode": "写入方式",
  mediaGen: "绘图 / 视频参数",
  bundleOps: "打包与分流设置",
  knowledge: "知识库与记忆设置",
  verifier: "验收与达标控制",
  mcpServers: "外部扩展工具",
  execMode: "运行开关",
  canvasStyle: "卡片外观与尺寸",
};

export function formatConfigFieldName(field: string): string {
  if (!field) return "";
  return CONFIG_FIELD_LABELS[field] ?? field;
}

export function formatDuration(ms: number | undefined | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
}

export function formatConfigValue(val: unknown): string {
  if (val === undefined || val === null || val === "") return "未设置";
  if (typeof val === "boolean") return val ? "开启" : "关闭";
  if (typeof val === "number") return String(val);
  if (typeof val === "string") {
    if (TOOL_MODE_LABELS[val]) return TOOL_MODE_LABELS[val]!;
    if (OUTPUT_CONTRACT_MODE_LABELS[val]) return OUTPUT_CONTRACT_MODE_LABELS[val]!;
    if (WORKSPACE_ISOLATION_LABELS[val]) return WORKSPACE_ISOLATION_LABELS[val]!;
    if (JOIN_POLICY_LABELS[val]) return JOIN_POLICY_LABELS[val]!;
    if (EXEC_MODE_LABELS[val]) return EXEC_MODE_LABELS[val]!;
    if (PREVIEW_MODE_LABELS[val]) return PREVIEW_MODE_LABELS[val]!;
    if (TOOL_LABELS[val]) return TOOL_LABELS[val]!;
    return val;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return "无";
    const items = val.map((item) =>
      typeof item === "string" ? (TOOL_LABELS[item] ?? item) : formatConfigValue(item),
    );
    return items.slice(0, 4).join("、") + (items.length > 4 ? ` 等 ${items.length} 项` : "");
  }
  return "自定义配置";
}


/* ── 自然语言产物与溯源命名（以「XX 节点的第 N 轮产物」替代底层 ID/版本号） ── */

interface NodeLookupLike {
  nodes: Record<string, { overrides?: Record<string, unknown>; prefabId?: string }>;
}

interface PrefabLookupLike {
  id: string;
  name?: string;
  defaults?: Record<string, unknown>;
}

/**
 * 统一解析节点的人类可读名称：
 * 优先节点自定义名称 → 模板默认名 → 模板名 → 子流程口专用名 → 兜底 uid。
 */
export function resolveNodeDisplayName(
  uid: string | undefined | null,
  topology?: NodeLookupLike | null,
  prefabs?: readonly PrefabLookupLike[] | Record<string, PrefabLookupLike> | null,
): string {
  if (!uid) return "未命名步骤";
  if (uid === "__chamber_in__" || uid.endsWith("::__chamber_in__")) return "子流程入口";
  if (uid === "__chamber_out__" || uid.endsWith("::__chamber_out__")) return "子流程出口";
  const node = topology?.nodes?.[uid];
  if (!node) return uid;
  const explicit = node.overrides?.label;
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  const prefab = node.prefabId
    ? Array.isArray(prefabs)
      ? prefabs.find((p) => p.id === node.prefabId)
      : (prefabs as Record<string, PrefabLookupLike> | null | undefined)?.[node.prefabId]
    : undefined;
  const prefabLabel = prefab?.defaults?.label;
  if (typeof prefabLabel === "string" && prefabLabel.trim()) return prefabLabel.trim();
  if (prefab?.name?.trim()) return prefab.name.trim();
  return uid;
}

/** 把轮次编号格式化为自然中文：「第 1 轮」或「第 2 轮产物」。 */
export function formatRoundLabel(
  round: number | undefined | null,
  opts?: { withProduct?: boolean },
): string {
  if (typeof round !== "number" || !Number.isFinite(round) || round <= 0) {
    return "尚未产出";
  }
  return opts?.withProduct ? `第 ${round} 轮产物` : `第 ${round} 轮`;
}

/** 产物自然名称：「写作助手」的第 2 轮产物。 */
export function formatNodeRoundArtifact(
  nodeName: string,
  round: number | undefined | null,
): string {
  const cleanName = nodeName.trim() || "该步骤";
  if (typeof round === "number" && Number.isFinite(round) && round > 0) {
    return `「${cleanName}」的第 ${round} 轮产物`;
  }
  return `「${cleanName}」的产物`;
}

/** 上游溯源自然表述：来自「写作助手」的第 1 轮产物。 */
export function formatUpstreamArtifact(
  nodeName: string,
  round: number | undefined | null,
): string {
  return `来自${formatNodeRoundArtifact(nodeName, round)}`;
}

/** 提取产物路径中的干净文件名（用于副标题辅助识别，不把长路径或内部 ID 当主名）。 */
export function formatArtifactFileName(path: string | undefined | null): string {
  if (!path) return "";
  const normalized = path.replace(/\\/g, "/");
  const last = normalized.split("/").filter(Boolean).pop();
  return last ?? path;
}

export const GATE_OPTION_LABELS: Record<string, string> = {
  approve: "批准",
  reject: "打回",
  revise: "修改后重跑",
};

export function formatGateOption(option: string | undefined | null): string {
  if (!option) return "";
  const key = option.trim().toLowerCase();
  return GATE_OPTION_LABELS[key] ?? option;
}

export const PREFAB_CATEGORY_LABELS: Record<string, string> = {
  boundary: "输入输出",
  agent: "AI 角色",
  judge: "验收路由",
  control: "流程控制",
  custom: "自定义",
  management: "管理协助",
  inputs: "输入与素材",
  knowledge: "文档与知识库",
  triggers: "感知与触发器",
  agents: "AI 角色",
  judges: "评审与分支",
  scripts: "脚本与工具",
  outputs: "预览与交付",
};

export function formatPrefabCategory(category: string | undefined | null): string {
  if (!category) return "自定义";
  const key = category.trim().toLowerCase();
  return PREFAB_CATEGORY_LABELS[key] ?? category;
}

export function formatVersionMessage(message: string | undefined | null): string {
  if (!message) return "—";
  const trimmed = message.trim();
  if (!trimmed) return "—";
  if (trimmed === "create_graph") return "初始化创建产线";
  const restoreMatch = /^restore(?:\s+to)?\s+v?(\d+)$/i.exec(trimmed);
  if (restoreMatch) return `恢复自 v${restoreMatch[1]}`;
  return trimmed;
}

/** 把历史运行列表条目格式化为自然表达：第 3 次运行 · 目标摘要（已完成）。 */
export function formatRunDisplayName(
  runNumber: number,
  opts?: { goal?: string; status?: string; updatedAt?: number },
): string {
  const parts: string[] = [`第 ${Math.max(1, runNumber)} 次运行`];
  if (opts?.status) parts.push(`（${formatRunStatus(opts.status)}）`);
  const head = parts.join("");
  const goal = opts?.goal?.trim();
  if (goal) {
    const shortGoal = goal.length > 22 ? `${goal.slice(0, 22)}…` : goal;
    return `${head} · ${shortGoal}`;
  }
  return head;
}

export const RUN_KIND_META: Record<RunKind, { label: string; short: string; tone: "prod" | "trial" | "chamber" }> = {
  production: { label: "正式运行", short: "正式", tone: "prod" },
  trial: { label: "测试试跑", short: "试跑", tone: "trial" },
  chamber_test: { label: "子流程试跑", short: "子试跑", tone: "chamber" },
};

/**
 * 识别运行类别（与后端运行摘要分类完全对齐，同时兼容旧版持久化记录）：
 * - chamber_test：子流程沙箱试跑或子流程内部子运行；
 * - trial：单跑/局部试跑（target.mode !== "full"）；
 * - production：整条产线正式运行。
 */
export function inferRunKind(run: {
  runKind?: string;
  chamberTest?: boolean;
  chamberPath?: string[];
  parentRun?: unknown;
  targetMode?: string;
  target?: { mode?: string };
  graphId?: string;
  runId?: string;
}): RunKind {
  if (
    run.runKind === "chamber_test" ||
    run.chamberTest === true ||
    (Array.isArray(run.chamberPath) && run.chamberPath.length > 0) ||
    Boolean(run.parentRun) ||
    run.graphId?.includes("__ch_") ||
    run.runId?.includes("__ch_")
  ) {
    return "chamber_test";
  }
  const targetMode = run.targetMode ?? run.target?.mode;
  if (
    run.runKind === "trial" ||
    (typeof targetMode === "string" && targetMode.trim().length > 0 && targetMode.trim() !== "full")
  ) {
    return "trial";
  }
  return "production";
}
