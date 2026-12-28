/**
 * 前端运行失败诊断、人话化映射与一键恢复逻辑（对齐 docs/standards/01-error-and-diagnostics-standard.md）。
 *
 * 铁律：
 * 1. 严禁向横幅、Toast 或节点卡片裸露 `node_failed`、`chamber_failed: node_failed`、`ENOENT` 等底层枚举；
 * 2. 优先消费后端 `RunView.lastDiagnostic`，并用本地拓扑 `topology.nodes[uid].overrides.label` 补全可读节点名；
 * 3. 所有对外展示与复制/发送给 AI 的错误文本统一脱敏 API Key / Bearer Token。
 */
import type {
  DiagnosticRecoveryAction,
  RunView,
  StructuredErrorInfo,
  Topology,
} from "../types.ts";
import type { LocaleId } from "./i18n.ts";

export type Locale = LocaleId;

const REDACT_SECRET_RE =
  /\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|ghp_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{12,})/gi;
const REDACT_KV_SECRET_RE =
  /\b(api[_-]?key|access[_-]?token|secret[_-]?key)\s*([:=])\s*["']?[A-Za-z0-9._-]{8,}["']?/gi;

const BARE_FAILURE_ENUM_RE =
  /^(?:node_failed|chamber_failed(?::\s*node_failed)?|subgraph_failed(?::\s*node_failed)?|blocked_no_ready|blocked_no_sink_output|aborted|unknown|unknown error|operation failed|enoent|econnrefused|enotfound|etimedout|err_aborted|fetch failed|操作失败|运行失败|未知错误)$/i;

const MODEL_OR_NETWORK_CODES = new Set<string>([
  "MEDIA_PROVIDER_NOT_CONFIGURED",
  "MODEL_NOT_CONFIGURED",
  "PROVIDER_AUTH_FAILED",
  "RATE_OR_QUOTA_LIMITED",
  "NETWORK_UNREACHABLE",
]);

export function redactErrorSecrets(text: string): string {
  return text
    .replace(REDACT_SECRET_RE, (m) =>
      m.toLowerCase().startsWith("bearer ") ? "Bearer ***" : `${m.slice(0, 4)}***`,
    )
    .replace(REDACT_KV_SECRET_RE, (_m, key: string, sep: string) => `${key}${sep}***`);
}

export function isBareFailureEnum(text: string | undefined): boolean {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return true;
  return BARE_FAILURE_ENUM_RE.test(trimmed);
}

function resolveNodeLabelFromTopology(
  nodeUid: string | undefined,
  topology: Topology | null,
): string | undefined {
  if (!nodeUid || !topology?.nodes) return undefined;
  const direct = topology.nodes[nodeUid]?.overrides?.label?.trim();
  if (direct) return direct;
  // 递归查找室节点内联子图中的节点名
  for (const node of Object.values(topology.nodes)) {
    const inlineGraph = node.overrides?.subgraph?.inlineGraph;
    if (inlineGraph) {
      const nested = resolveNodeLabelFromTopology(nodeUid, inlineGraph);
      if (nested) return nested;
    }
  }
  return undefined;
}

function buildNodePrefix(
  source: StructuredErrorInfo["source"] | undefined,
  locale: Locale,
): string {
  const label = source?.nodeLabel?.trim();
  const uid = source?.nodeUid?.trim();
  if (locale === "en-US") {
    if (label) return `"${label}" - `;
    if (uid) return `Node ${uid} - `;
    return "";
  }
  if (label) return `「${label}」：`;
  if (uid) return `节点 ${uid}：`;
  return "";
}

interface DiagnosticSpec {
  code: string;
  zh: string;
  en: string;
  snippetZh: string;
  snippetEn: string;
  action: DiagnosticRecoveryAction;
  labelZh: string;
  labelEn: string;
  /** 恢复动作要定位到的节点；缺省时退回 `source.nodeUid`。 */
  targetNodeUid?: string;
}

const SCRIPT_MACHINE_PREFIX_RE = /\b(?:SCRIPT_EXIT_NONZERO|SCRIPT_EXEC_FAILED|SCRIPT_TIMEOUT)\b/i;

function truncateDiagText(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

/**
 * 将 `SCRIPT_EXIT_NONZERO (exit code N: ...)` / `SCRIPT_EXEC_FAILED: ...` / `SCRIPT_TIMEOUT`
 * 转换为清晰的双语用户可读文本，彻底剥离大写机器错误前缀。
 */
function formatScriptFailureCopy(cleaned: string): {
  zh: string;
  en: string;
  snippetZh: string;
  snippetEn: string;
} {
  const oneLine = cleaned.replace(/\s+/g, " ").trim();

  // 1. SCRIPT_EXIT_NONZERO (exit code N: detail) — 贪婪匹配到末尾括号以兼容 detail 内含括号
  const wrappedExitMatch =
    /^(?:SCRIPT_EXEC_FAILED\s*[:：]\s*)?SCRIPT_EXIT_NONZERO\s*\(\s*exit\s+code\s+(-?\d+)(?:\s*[:：]\s*(.+))?\s*\)\s*$/i.exec(
      oneLine,
    );
  const plainExitMatch =
    wrappedExitMatch ??
    /^(?:(?:SCRIPT_EXEC_FAILED|SCRIPT_EXIT_NONZERO)\s*[:：]\s*)?(?:script\s+)?exit\s+code\s+(-?\d+)(?:\s*[:：]\s*(.+))?$/i.exec(
      oneLine,
    );
  if (plainExitMatch) {
    const exitCode = plainExitMatch[1] ?? "?";
    const rawDetail = (plainExitMatch[2] ?? "").trim();
    const detail = rawDetail ? truncateDiagText(rawDetail, 110) : "";
    const shortDetail = rawDetail ? truncateDiagText(rawDetail, 68) : "";
    return {
      zh: detail
        ? `脚本执行退出异常（退出码 ${exitCode}）：${detail}`
        : `脚本执行退出异常（退出码 ${exitCode}）`,
      en: detail
        ? `Script exited with code ${exitCode}: ${detail}`
        : `Script exited with code ${exitCode}`,
      snippetZh: shortDetail
        ? `脚本执行退出异常（退出码 ${exitCode}）：${shortDetail}`
        : `脚本执行退出异常（退出码 ${exitCode}）`,
      snippetEn: shortDetail
        ? `Script exited with code ${exitCode}: ${shortDetail}`
        : `Script exited with code ${exitCode}`,
    };
  }

  // 2. SCRIPT_TIMEOUT
  const timeoutMatch =
    /^(?:SCRIPT_EXEC_FAILED\s*[:：]\s*)?SCRIPT_TIMEOUT(?:\s*[:：(（]\s*(.+?)\s*[)）]?)?$/i.exec(
      oneLine,
    );
  if (timeoutMatch) {
    const rawDetail = (timeoutMatch[1] ?? "").trim();
    const detail = rawDetail ? truncateDiagText(rawDetail, 110) : "";
    const shortDetail = rawDetail ? truncateDiagText(rawDetail, 68) : "";
    return {
      zh: detail ? `脚本执行超时：${detail}` : "脚本执行超时",
      en: detail ? `Script execution timed out: ${detail}` : "Script execution timed out",
      snippetZh: shortDetail ? `脚本执行超时：${shortDetail}` : "脚本执行超时",
      snippetEn: shortDetail ? `Script timed out: ${shortDetail}` : "Script timed out",
    };
  }

  // 3. 剥离 SCRIPT_EXEC_FAILED / SCRIPT_EXIT_NONZERO 机器前缀
  const stripped = oneLine
    .replace(/^(?:SCRIPT_EXEC_FAILED|SCRIPT_EXIT_NONZERO)\s*[:：-]?\s*/i, "")
    .trim();
  const body = stripped ? truncateDiagText(stripped, 120) : "";
  const shortBody = stripped ? truncateDiagText(stripped, 72) : "";
  return {
    zh: body ? `脚本节点执行失败：${body}` : "脚本节点执行失败",
    en: body ? `Script node execution failed: ${body}` : "Script node execution failed",
    snippetZh: shortBody ? `脚本执行失败：${shortBody}` : "脚本执行失败",
    snippetEn: shortBody ? `Script failed: ${shortBody}` : "Script failed",
  };
}

/**
 * 小P增强：将后端内嵌的 `missing_upstream_slot` 裸码与内部 UID 转换为带真实步骤名的双语自然说明。
 */
function humanizeMissingUpstreamError(
  message: string,
  topology: Topology | null,
  locale: Locale,
): { matched: true; message: string; targetUid?: string; upstreamUid?: string } | { matched: false } {
  if (!/missing_upstream_slot/i.test(message)) return { matched: false };
  const pairMatch = /节点\s+([^\s：:]+)\s+的必达上游\s+([^\s：:]+)/.exec(message);
  const targetUid = pairMatch?.[1];
  const upstreamUid = pairMatch?.[2];
  const targetName =
    resolveNodeLabelFromTopology(targetUid, topology) || targetUid || (locale === "en-US" ? "current step" : "当前步骤");
  const upstreamName =
    resolveNodeLabelFromTopology(upstreamUid, topology) || upstreamUid || (locale === "en-US" ? "upstream step" : "前置步骤");
  const humanized =
    locale === "en-US"
      ? `Prerequisite step "${upstreamName}" for "${targetName}" has not run yet. Run from upstream steps first`
      : `「${targetName}」的前置步骤「${upstreamName}」尚未运行，请先运行前置步骤`;
  return {
    matched: true,
    message: humanized,
    ...(targetUid ? { targetUid } : {}),
    ...(upstreamUid ? { upstreamUid } : {}),
  };
}

/**
 * 对后端已拼装的 userMessage / userMessageEn 做兜底人话化，避免透传原始 `SCRIPT_EXIT_NONZERO (...)` / `SCRIPT_EXEC_FAILED: ...` / `missing_upstream_slot`。
 */
function humanizeEmbeddedScriptError(
  message: string,
  locale: Locale,
  topology: Topology | null = null,
): string {
  const upstream = humanizeMissingUpstreamError(message, topology, locale);
  if (upstream.matched) return upstream.message;
  if (!SCRIPT_MACHINE_PREFIX_RE.test(message)) return message;
  const wrappedRe =
    /(?:(?:脚本(?:节点)?执行失败|Script(?:\s+node)?(?:\s+execution)?\s+failed)\s*[:：]\s*)?(?:SCRIPT_EXEC_FAILED\s*[:：]\s*)?SCRIPT_EXIT_NONZERO\s*\(\s*exit\s+code\s+(-?\d+)(?:\s*[:：]\s*(.+))?\s*\)/i;
  const m = wrappedRe.exec(message);
  if (m) {
    const exitCode = m[1] ?? "?";
    const detail = (m[2] ?? "").trim();
    const replacement =
      locale === "en-US"
        ? detail
          ? `Script exited with code ${exitCode}: ${detail}`
          : `Script exited with code ${exitCode}`
        : detail
          ? `脚本执行退出异常（退出码 ${exitCode}）：${detail}`
          : `脚本执行退出异常（退出码 ${exitCode}）`;
    return message.replace(wrappedRe, replacement);
  }
  const timeoutRe =
    /(?:(?:脚本(?:节点)?执行失败|Script(?:\s+node)?(?:\s+execution)?\s+failed)\s*[:：]\s*)?(?:SCRIPT_EXEC_FAILED\s*[:：]\s*)?SCRIPT_TIMEOUT(?:\s*[:：(（]\s*([^)）]+)\s*[)）]?)?/i;
  const tm = timeoutRe.exec(message);
  if (tm) {
    const detail = (tm[1] ?? "").trim();
    const replacement =
      locale === "en-US"
        ? detail
          ? `Script execution timed out: ${detail}`
          : "Script execution timed out"
        : detail
          ? `脚本执行超时：${detail}`
          : "脚本执行超时";
    return message.replace(timeoutRe, replacement);
  }
  return message
    .replace(/\b(?:SCRIPT_EXEC_FAILED|SCRIPT_EXIT_NONZERO)\s*[:：-]?\s*/gi, "")
    .trim();
}

/**
 * 提取脚本失败卡片底部错误详情块的可读 stderr/原因文本（已脱敏密钥并剥离机器前缀）。
 */
export function extractScriptErrorDetail(rawError: string | undefined): string {
  const cleaned = redactErrorSecrets((rawError ?? "").trim());
  if (!cleaned || isBareFailureEnum(cleaned)) return "";
  const wrappedMatch =
    /^(?:SCRIPT_EXEC_FAILED\s*[:：]\s*)?SCRIPT_EXIT_NONZERO\s*\(\s*exit\s+code\s+-?\d+(?:\s*[:：]\s*([\s\S]+))?\s*\)\s*$/i.exec(
      cleaned,
    );
  if (wrappedMatch) {
    return (wrappedMatch[1] ?? "").trim();
  }
  const plainExitMatch =
    /^(?:(?:SCRIPT_EXEC_FAILED|SCRIPT_EXIT_NONZERO)\s*[:：]\s*)?(?:script\s+)?exit\s+code\s+-?\d+(?:\s*[:：]\s*([\s\S]+))?$/i.exec(
      cleaned,
    );
  if (plainExitMatch) {
    return (plainExitMatch[1] ?? "").trim();
  }
  return cleaned
    .replace(/^(?:SCRIPT_EXEC_FAILED|SCRIPT_EXIT_NONZERO|SCRIPT_TIMEOUT)\s*[:：-]?\s*/i, "")
    .trim();
}

function matchDiagnosticSpec(
  cleaned: string,
  targetNodeUid?: string,
  topology?: Topology | null,
): DiagnosticSpec | null {
  // 1. 媒体生成模型未配置
  if (
    /MEDIA_PROVIDER_NOT_CONFIGURED|未配置绘图|未配置视频生成|no image provider|media provider not configured/i.test(
      cleaned,
    )
  ) {
    return {
      code: "MEDIA_PROVIDER_NOT_CONFIGURED",
      zh: "尚未配置绘图/视频生成模型或 API Key，请前往设置配置支持图像生成的提供商",
      en: "No image/video generation provider or API key configured",
      snippetZh: "尚未配置绘图/视频生成模型或 API Key",
      snippetEn: "Image/video provider not configured",
      action: "open_settings_model",
      labelZh: "前往模型设置",
      labelEn: "Open Model Settings",
    };
  }

  // 2. 通用 AI 模型未配置
  if (
    /MODEL_NOT_CONFIGURED|模型未配置|未配置可用模型|no model configured|缺少.*model/i.test(
      cleaned,
    )
  ) {
    return {
      code: "MODEL_NOT_CONFIGURED",
      zh: "尚未配置可用 AI 模型，请先在设置中配置模型提供商或默认模型",
      en: "No AI model configured. Configure a provider in Settings",
      snippetZh: "尚未配置可用 AI 模型",
      snippetEn: "No AI model configured",
      action: "open_settings_model",
      labelZh: "前往模型设置",
      labelEn: "Open Model Settings",
    };
  }

  // 3. 模型提供商鉴权失败
  if (
    /PROVIDER_AUTH_FAILED|\b401\b|\b403\b|invalid[_ ]?api[_ ]?key|unauthorized|authentication|incorrect api key/i.test(
      cleaned,
    )
  ) {
    return {
      code: "PROVIDER_AUTH_FAILED",
      zh: "模型服务鉴权失败（API Key 无效、过期或无权限），请检查提供商密钥",
      en: "Provider authentication failed (invalid or unauthorized API key)",
      snippetZh: "模型服务鉴权失败（请检查 API Key）",
      snippetEn: "Provider authentication failed",
      action: "open_settings_model",
      labelZh: "前往模型设置",
      labelEn: "Check API Key",
    };
  }

  // 4. 限流 / 额度不足
  if (
    /RATE_OR_QUOTA_LIMITED|RATE_LIMITED|QUOTA_EXCEEDED|\b429\b|rate[_ ]?limit|too many requests|quota|insufficient_quota|余额不足/i.test(
      cleaned,
    )
  ) {
    return {
      code: "RATE_OR_QUOTA_LIMITED",
      zh: "模型服务触发限流或额度不足，请稍后重试或切换模型提供商",
      en: "Provider rate-limited or quota exceeded",
      snippetZh: "模型服务触发限流或额度不足",
      snippetEn: "Rate-limited or quota exceeded",
      action: targetNodeUid ? "retry_from_node" : "open_settings_model",
      labelZh: targetNodeUid ? "从该节点重试" : "前往模型设置",
      labelEn: targetNodeUid ? "Retry Node" : "Open Model Settings",
    };
  }

  // 5. 电脑控制总开关未开启
  if (
    /DESKTOP_CONTROL_DISABLED|desktop[_ ]?control[_ ]?disabled|desktop.*disabled|桌面控制.*未开启|总开关.*关闭/i.test(
      cleaned,
    )
  ) {
    return {
      code: "DESKTOP_CONTROL_DISABLED",
      zh: "内置电脑控制总开关当前处于安全关闭状态，请先在「设置 → 工具与 MCP」手动开启",
      en: "Built-in desktop control is disabled. Enable it in Settings → Tools & MCP",
      snippetZh: "电脑控制总开关未开启（前往设置 → 工具与 MCP）",
      snippetEn: "Desktop control is disabled in Settings",
      action: "open_settings_tools",
      labelZh: "前往工具与护栏设置",
      labelEn: "Open Tools Guardrails",
    };
  }

  // 6. 电脑控制安全急停
  if (/DESKTOP_EMERGENCY_STOPPED|emergency[_ ]?stop|急停|failsafe/i.test(cleaned)) {
    return {
      code: "DESKTOP_EMERGENCY_STOPPED",
      zh: "桌面控制已触发安全急停熔断，确认现场安全后点击顶栏「恢复」再试",
      en: "Desktop control emergency stop is active. Reset it before retrying",
      snippetZh: "已触发桌面控制安全急停保护",
      snippetEn: "Desktop control emergency stop active",
      action: "open_settings_tools",
      labelZh: "前往工具与护栏设置",
      labelEn: "Check Safety Status",
    };
  }

  // 7. 窗口作用域锁拦截
  if (/DESKTOP_WINDOW_SCOPE_BLOCKED|windowScope|窗口作用域|窗口锁/i.test(cleaned)) {
    return {
      code: "DESKTOP_WINDOW_SCOPE_BLOCKED",
      zh: "操作被窗口作用域锁拦截：目标窗口不在允许范围内，请检查节点的窗口锁规则",
      en: "Action blocked by desktop windowScope lock",
      snippetZh: "操作被窗口作用域锁拦截",
      snippetEn: "Blocked by windowScope guardrail",
      action: "open_node_inspector",
      labelZh: "修改节点护栏",
      labelEn: "Edit Node Guardrails",
    };
  }

  // 8. 内嵌浏览器未附着
  if (
    /BROWSER_BRIDGE_UNATTACHED|browser.*not attached|浏览器.*未附着|内置浏览器.*未打开|embedded browser/i.test(
      cleaned,
    )
  ) {
    return {
      code: "BROWSER_BRIDGE_UNATTACHED",
      zh: "内置 WebView 浏览器面板尚未就绪，请先点击右上角「浏览器」打开后再运行",
      en: "Embedded browser panel is not attached. Open the Browser dock first",
      snippetZh: "内置浏览器面板未就绪，请先打开浏览器面板",
      snippetEn: "Open embedded Browser dock first",
      action: "open_browser_dock",
      labelZh: "打开内置浏览器",
      labelEn: "Open Browser",
    };
  }

  // 9. 浏览器域名拦截
  if (
    /BROWSER_DOMAIN_BLOCKED|domain.*blocked|域名.*拦截|不在白名单|allowedDomains/i.test(
      cleaned,
    )
  ) {
    return {
      code: "BROWSER_DOMAIN_BLOCKED",
      zh: "目标网址被节点域名白名单/黑名单拦截，请在节点属性中调整允许域名",
      en: "Target URL blocked by node domain allow/block policy",
      snippetZh: "目标网址被域名白名单/黑名单拦截",
      snippetEn: "URL blocked by domain policy",
      action: "open_node_inspector",
      labelZh: "修改节点护栏",
      labelEn: "Edit Domain Policy",
    };
  }

  // 10. 网络不可达或连接超时（加 \b 词边界防止 ModuleNotFoundError / FileNotFoundError 误命中 ENOTFOUND；排除显式 SCRIPT_* 错误码）
  if (
    !/\b(?:SCRIPT_EXIT_NONZERO|SCRIPT_EXEC_FAILED|SCRIPT_TIMEOUT)\b/i.test(cleaned) &&
    /NETWORK_UNREACHABLE|getaddrinfo\s+ENOTFOUND|\bENOTFOUND\b|\bECONNREFUSED\b|\bECONNRESET\b|\bETIMEDOUT\b|fetch failed|Connection error|network error|timeout|超时/i.test(
      cleaned,
    )
  ) {
    return {
      code: "NETWORK_UNREACHABLE",
      zh: "外部服务或网页连接超时/不可达，请检查网络、代理或服务地址",
      en: "Network connection failed or timed out. Check network or proxy settings",
      snippetZh: "网络连接超时或服务不可达",
      snippetEn: "Network unreachable or timed out",
      action: targetNodeUid ? "retry_from_node" : "open_settings_model",
      labelZh: targetNodeUid ? "从该节点重试" : "前往模型设置",
      labelEn: targetNodeUid ? "Retry Node" : "Open Model Settings",
    };
  }

  // 11. 输出契约未达标
  if (
    /OUTPUT_CONTRACT_MISMATCH|judge_decision|submit_plan|submit_spec|outputContract|输出契约|未提交判定|未提交清单/i.test(
      cleaned,
    )
  ) {
    return {
      code: "OUTPUT_CONTRACT_MISMATCH",
      zh: "模型未按节点输出契约调用结构化提交工具，建议强化指令提示或重试",
      en: "Model did not invoke the required structured output tool",
      snippetZh: "未按输出契约提交结构化结果",
      snippetEn: "Output contract mismatch",
      action: targetNodeUid ? "open_node_inspector" : "open_console",
      labelZh: targetNodeUid ? "修改节点指令" : "打开控制台",
      labelEn: targetNodeUid ? "Edit Node Prompt" : "Open Console",
    };
  }

  // 12. 工作区安全沙箱路径拦截
  if (/SANDBOX_PATH_DENIED|sandbox|路径穿越|越权|outside workspace/i.test(cleaned)) {
    return {
      code: "SANDBOX_PATH_DENIED",
      zh: "文件访问被工作区安全沙箱拦截，请在节点属性中授权对应外部挂载目录",
      en: "File access denied by workspace sandbox. Grant mount access in Inspector",
      snippetZh: "路径被工作区沙箱拦截，请配置目录授权",
      snippetEn: "File access denied by sandbox",
      action: "open_node_inspector",
      labelZh: "修改节点护栏",
      labelEn: "Configure Mount Grants",
    };
  }

  // 13. 预算熔断
  if (/BUDGET_EXCEEDED|budget.*exceeded|预算超额|预算上限/i.test(cleaned)) {
    return {
      code: "BUDGET_EXCEEDED",
      zh: "本次运行已触及费用预算上限，请放宽预算后继续或查看耗时与费用",
      en: "Run cost budget exceeded",
      snippetZh: "已触及运行费用预算上限",
      snippetEn: "Run cost budget exceeded",
      action: "open_console",
      labelZh: "打开控制台",
      labelEn: "Open Console",
    };
  }

  // 14. 脚本执行失败
  if (
    /SCRIPT_EXEC_FAILED|SCRIPT_EXIT_NONZERO|SCRIPT_TIMEOUT|缺少 config\.script\.command|script.*exit|exit code|脚本.*失败|SyntaxError/i.test(
      cleaned,
    )
  ) {
    const copy = formatScriptFailureCopy(cleaned);
    return {
      code: "SCRIPT_EXEC_FAILED",
      zh: copy.zh,
      en: copy.en,
      snippetZh: copy.snippetZh,
      snippetEn: copy.snippetEn,
      action: targetNodeUid ? "open_node_inspector" : "open_console",
      labelZh: targetNodeUid ? "检查脚本配置" : "打开控制台",
      labelEn: targetNodeUid ? "Inspect Script" : "Open Console",
    };
  }

  // 15. 裸 ENOENT / 文件或命令不存在
  if (/\bENOENT\b|no such file or directory/i.test(cleaned)) {
    return {
      code: "FILE_NOT_FOUND",
      zh: "目标文件、目录或可执行命令不存在，请检查路径配置或工作区挂载授权",
      en: "Target file, directory, or command not found. Check path configuration",
      snippetZh: "目标文件、目录或命令不存在",
      snippetEn: "Target file or command not found",
      action: targetNodeUid ? "open_node_inspector" : "open_console",
      labelZh: targetNodeUid ? "定位失败节点" : "打开控制台",
      labelEn: targetNodeUid ? "Locate Failed Node" : "Open Console",
    };
  }

  // 16. 单步试跑缺少前置步骤输出（小P补充；W24 起透传拓扑把 UID 换成真实步骤名）
  if (/missing_upstream_slot|必达上游.*既无留档/i.test(cleaned)) {
    const parsed = humanizeMissingUpstreamError(cleaned, topology ?? null, "zh-CN");
    const parsedEn = humanizeMissingUpstreamError(cleaned, topology ?? null, "en-US");
    const locateUid = parsed.matched ? parsed.upstreamUid ?? parsed.targetUid : targetNodeUid;
    return {
      code: "MISSING_UPSTREAM_SLOT",
      zh: parsed.matched ? parsed.message : "前置必达步骤尚未运行，暂无可用输入，请先运行上游步骤",
      en: parsedEn.matched ? parsedEn.message : "Prerequisite upstream step has not run yet. Run upstream steps first",
      snippetZh: parsed.matched ? parsed.message : "前置步骤尚未运行，请先运行上游步骤",
      snippetEn: parsedEn.matched ? parsedEn.message : "Upstream step has not run yet",
      action: locateUid ? "focus_failed_node" : "open_console",
      labelZh: locateUid ? "定位前置步骤" : "打开控制台",
      labelEn: locateUid ? "Locate Step" : "Open Console",
      ...(locateUid ? { targetNodeUid: locateUid } : {}),
    };
  }

  return null;
}

export function classifyRuntimeErrorUi(
  rawError: string | undefined,
  source?: StructuredErrorInfo["source"],
  locale: Locale = "zh-CN",
  topology?: Topology | null,
): StructuredErrorInfo {
  const cleaned = redactErrorSecrets((rawError ?? "").trim());
  const targetNodeUid = source?.nodeUid;
  const zhPrefix = buildNodePrefix(source, "zh-CN");
  const enPrefix = buildNodePrefix(source, "en-US");

  const matched = matchDiagnosticSpec(cleaned, targetNodeUid, topology);
  if (matched) {
    const zhMsg = `${zhPrefix}${matched.zh}`;
    const enMsg = `${enPrefix}${matched.en}`;
    const recoveryTarget = matched.targetNodeUid ?? targetNodeUid;
    return {
      code: matched.code,
      ...(source ? { source } : {}),
      userMessage: locale === "en-US" ? enMsg : zhMsg,
      userMessageEn: enMsg,
      recovery: {
        action: matched.action,
        label: locale === "en-US" ? matched.labelEn : matched.labelZh,
        labelEn: matched.labelEn,
        ...(recoveryTarget ? { targetNodeUid: recoveryTarget } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }

  // 兜底拦截裸终态枚举（严禁直接向界面展示 `node_failed` / `chamber_failed: node_failed` 等）
  if (isBareFailureEnum(cleaned)) {
    const zhMsg = `${zhPrefix}执行中断或返回异常，请打开控制台查看该步骤的实时事件与工具留痕`;
    const enMsg = `${enPrefix}Execution failed. Open Console to inspect step events and tool traces`;
    return {
      code: "NODE_EXECUTION_FAILED",
      ...(source ? { source } : {}),
      userMessage: locale === "en-US" ? enMsg : zhMsg,
      userMessageEn: enMsg,
      recovery: {
        action: targetNodeUid ? "focus_failed_node" : "open_console",
        label:
          locale === "en-US"
            ? targetNodeUid
              ? "Locate Failed Node"
              : "Open Console"
            : targetNodeUid
              ? "定位失败节点"
              : "打开控制台",
        labelEn: targetNodeUid ? "Locate Failed Node" : "Open Console",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }

  const concise = cleaned.length > 160 ? `${cleaned.slice(0, 157)}…` : cleaned;
  const zhMsg = `${zhPrefix}${concise}`;
  const enMsg = `${enPrefix}${concise}`;
  return {
    code: "NODE_EXECUTION_FAILED",
    ...(source ? { source } : {}),
    userMessage: locale === "en-US" ? enMsg : zhMsg,
    userMessageEn: enMsg,
    recovery: {
      action: targetNodeUid ? "focus_failed_node" : "open_console",
      label:
        locale === "en-US"
          ? targetNodeUid
            ? "Locate Failed Node"
            : "Open Console"
          : targetNodeUid
            ? "定位失败节点"
            : "打开控制台",
      labelEn: targetNodeUid ? "Locate Failed Node" : "Open Console",
      ...(targetNodeUid ? { targetNodeUid } : {}),
    },
    rawDetail: cleaned,
  };
}

/**
 * 统一解析某次失败运行的最终结构化诊断信息（供 RunFailureBanner 与运行室复用）。
 */
export function resolveRunFailureDiagnostic(
  runView: RunView,
  topology: Topology | null,
  locale: Locale = "zh-CN",
): StructuredErrorInfo {
  const failedNodes = (runView.nodes ?? []).filter((n) => n.status === "failed");
  const primaryFailedNode =
    failedNodes.find((n) => Boolean(n.error && !isBareFailureEnum(n.error))) ??
    failedNodes.find((n) => Boolean(n.error?.trim())) ??
    failedNodes[0];

  // 1. 优先消费后端权威 lastDiagnostic，并补全拓扑节点名与脱敏
  if (runView.lastDiagnostic) {
    const rawDiag = runView.lastDiagnostic;
    const nodeUid = rawDiag.source?.nodeUid ?? primaryFailedNode?.nodeUid;
    const resolvedLabel =
      rawDiag.source?.nodeLabel?.trim() || resolveNodeLabelFromTopology(nodeUid, topology);
    const resolvedInnerLabel =
      rawDiag.source?.innerNodeLabel?.trim() ||
      resolveNodeLabelFromTopology(rawDiag.source?.innerNodeUid, topology);
    const enrichedSource: StructuredErrorInfo["source"] = {
      ...(rawDiag.source ?? {}),
      ...(nodeUid ? { nodeUid } : {}),
      ...(resolvedLabel ? { nodeLabel: resolvedLabel } : {}),
      ...(resolvedInnerLabel ? { innerNodeLabel: resolvedInnerLabel } : {}),
    };

    const redactedRaw = rawDiag.rawDetail
      ? redactErrorSecrets(rawDiag.rawDetail)
      : undefined;
    const candidateMessage = humanizeEmbeddedScriptError(
      locale === "en-US"
        ? redactErrorSecrets((rawDiag.userMessageEn || rawDiag.userMessage || "").trim())
        : redactErrorSecrets((rawDiag.userMessage || "").trim()),
      locale,
      topology,
    );

    // 若后端传入的 userMessage 意外退化为裸枚举，按前端规则二次归类兜底
    if (isBareFailureEnum(candidateMessage)) {
      return classifyRuntimeErrorUi(
        redactedRaw || primaryFailedNode?.error || runView.lastError || runView.finalReason,
        enrichedSource,
        locale,
        topology,
      );
    }

    let finalMessage = candidateMessage;
    // 若后端构造消息时缺少拓扑节点名，且拓扑中找到了可读名称，前置补全定位
    if (
      resolvedLabel &&
      !rawDiag.source?.nodeLabel?.trim() &&
      !finalMessage.includes(resolvedLabel)
    ) {
      finalMessage = `${buildNodePrefix({ nodeLabel: resolvedLabel }, locale)}${finalMessage}`;
    }

    const recovery = rawDiag.recovery
      ? {
          ...rawDiag.recovery,
          label:
            locale === "en-US"
              ? rawDiag.recovery.labelEn || rawDiag.recovery.label
              : rawDiag.recovery.label,
          ...(rawDiag.recovery.targetNodeUid || nodeUid
            ? { targetNodeUid: rawDiag.recovery.targetNodeUid ?? nodeUid }
            : {}),
        }
      : {
          action: (nodeUid ? "focus_failed_node" : "open_console") as DiagnosticRecoveryAction,
          label:
            locale === "en-US"
              ? nodeUid
                ? "Locate Failed Node"
                : "Open Console"
              : nodeUid
                ? "定位失败节点"
                : "打开控制台",
          labelEn: nodeUid ? "Locate Failed Node" : "Open Console",
          ...(nodeUid ? { targetNodeUid: nodeUid } : {}),
        };

    return {
      code: rawDiag.code || "NODE_EXECUTION_FAILED",
      ...(Object.keys(enrichedSource).length > 0 ? { source: enrichedSource } : {}),
      userMessage: finalMessage,
      ...(rawDiag.userMessageEn
        ? { userMessageEn: humanizeEmbeddedScriptError(redactErrorSecrets(rawDiag.userMessageEn), "en-US", topology) }
        : {}),
      recovery,
      ...(redactedRaw ? { rawDetail: redactedRaw } : {}),
    };
  }

  // 2. 无 lastDiagnostic 时，从失败节点列表 + lastError + finalReason 推导结构化诊断
  const nodeUid = primaryFailedNode?.nodeUid;
  const nodeLabel = resolveNodeLabelFromTopology(nodeUid, topology);
  const source: StructuredErrorInfo["source"] | undefined =
    nodeUid || nodeLabel || runView.graphId
      ? {
          ...(runView.graphId ? { graphId: runView.graphId } : {}),
          ...(nodeUid ? { nodeUid } : {}),
          ...(nodeLabel ? { nodeLabel } : {}),
        }
      : undefined;

  const nodeErr = primaryFailedNode?.error?.trim();
  const runLastErr = runView.lastError?.trim();
  const primaryRaw =
    nodeErr && !isBareFailureEnum(nodeErr)
      ? nodeErr
      : runLastErr && !isBareFailureEnum(runLastErr)
        ? runLastErr
        : nodeErr || runLastErr || runView.finalReason || "";

  const diagnostic = classifyRuntimeErrorUi(primaryRaw, source, locale, topology);

  // 多节点失败时，把全部失败节点原始摘要汇总写入 rawDetail 便于排查
  const multiFailedDetails = failedNodes
    .filter((n) => Boolean(n.error?.trim()))
    .map((n) => {
      const lbl = resolveNodeLabelFromTopology(n.nodeUid, topology);
      const name = lbl ? `${lbl} (${n.nodeUid})` : n.nodeUid;
      return `${name}: ${redactErrorSecrets(n.error!.trim())}`;
    });
  if (multiFailedDetails.length > 1) {
    return {
      ...diagnostic,
      rawDetail: multiFailedDetails.join("\n"),
    };
  }
  return diagnostic;
}

/**
 * 兼容旧版 `App.tsx` 导出的 `humanizeRunFailureError(raw)`。
 */
export function humanizeRunFailureText(raw: string): {
  message: string;
  isModelOrNetworkError: boolean;
} {
  const cleaned = redactErrorSecrets((raw ?? "").trim());
  if (
    !SCRIPT_MACHINE_PREFIX_RE.test(cleaned) &&
    /getaddrinfo\s+ENOTFOUND|\bENOTFOUND\b|fetch failed|Connection error|\bECONNREFUSED\b|\bECONNRESET\b|\bETIMEDOUT\b|network error/i.test(
      cleaned,
    )
  ) {
    return {
      message: "无法连接模型服务，请检查网络或前往「设置 → 基础与模型」检查配置",
      isModelOrNetworkError: true,
    };
  }
  const diag = classifyRuntimeErrorUi(cleaned, undefined, "zh-CN");
  const isModelOrNetworkError =
    MODEL_OR_NETWORK_CODES.has(diag.code) ||
    /\b401\b|\b403\b|invalid[_ ]?api[_ ]?key|unauthorized|authentication|MODEL_NOT_CONFIGURED|no model|provider|api key|quota|insufficient_quota|rate limit/i.test(
      cleaned,
    );
  return {
    message: diag.userMessage,
    isModelOrNetworkError,
  };
}

/**
 * 为画布节点卡片（CalciteFlowNode）生成 1–2 行极简可读失败摘要。
 * 绝不展示裸 `node_failed` / `chamber_failed: node_failed` / `ENOENT`。
 */
export function formatNodeFailureSnippet(
  rawError: string | undefined,
  locale: Locale = "zh-CN",
): string {
  const cleaned = redactErrorSecrets((rawError ?? "").trim());
  const matched = matchDiagnosticSpec(cleaned);
  if (matched) {
    return locale === "en-US" ? matched.snippetEn : matched.snippetZh;
  }
  if (isBareFailureEnum(cleaned)) {
    return locale === "en-US"
      ? "Step failed — open Console for traces"
      : "节点执行异常，点击查看控制台详情";
  }
  const oneLine = cleaned.replace(/\s+/g, " ");
  return oneLine.length > 96 ? `${oneLine.slice(0, 93)}…` : oneLine;
}

/**
 * 生成发送给 AI 助手的结构化故障诊断提示词（已自动脱敏密钥）。
 */
export function buildAiDiagnosePrompt(
  diagnostic: StructuredErrorInfo,
  runView: RunView,
  locale: Locale = "zh-CN",
): string {
  const nodeRef = diagnostic.source?.nodeLabel
    ? `${diagnostic.source.nodeLabel} (${diagnostic.source.nodeUid ?? "unknown"})`
    : diagnostic.source?.nodeUid ?? (locale === "en-US" ? "unknown node" : "未知节点");
  const detail = diagnostic.rawDetail ? redactErrorSecrets(diagnostic.rawDetail) : "";
  if (locale === "en-US") {
    return [
      `Please diagnose this failed Calcite run and suggest concrete fixes:`,
      `- Run ID: ${runView.runId}`,
      `- Error Code: ${diagnostic.code}`,
      `- Failed Node: ${nodeRef}`,
      `- Summary: ${redactErrorSecrets(diagnostic.userMessage)}`,
      ...(detail ? [`- Technical Detail: ${detail}`] : []),
    ].join("\n");
  }
  return [
    `请帮我诊断这次运行失败的根因，并给出可直接执行的修复方案：`,
    `- 运行 ID：${runView.runId}`,
    `- 错误码：${diagnostic.code}`,
    `- 失败节点：${nodeRef}`,
    `- 故障说明：${redactErrorSecrets(diagnostic.userMessage)}`,
    ...(detail ? [`- 技术详情：${detail}`] : []),
  ].join("\n");
}
