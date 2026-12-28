/**
 * @calcite/contract —— 统一结构化错误与可恢复诊断契约（见 docs/standards/01-error-and-diagnostics-standard.md）。
 *
 * 目标：
 * 1. 杜绝向前端横幅/Toast 裸露 `node_failed` / `ENOENT` / `ECONNREFUSED` 等底层枚举；
 * 2. 强制每条运行期/执行期报错携带「稳定 code + 精确 source + 人话 userMessage + 可执行 recovery + 原始 rawDetail」；
 * 3. 自动脱敏 API Key / Bearer Token，绝不泄露凭据。
 */

import { getGlobalSecretRedactor } from "./secret-redactor.ts";

export type DiagnosticRecoveryAction =
  | "open_settings_model"
  | "open_settings_tools"
  | "open_node_inspector"
  | "open_browser_dock"
  | "focus_failed_node"
  | "open_console"
  | "retry_from_node"
  | "reload_graph";

export interface DiagnosticErrorSource {
  graphId?: string;
  chamberPath?: string[];
  nodeUid?: string;
  nodeLabel?: string;
  innerRunId?: string;
  innerNodeUid?: string;
  innerNodeLabel?: string;
  toolName?: string;
  field?: string;
}

export interface DiagnosticRecoveryHint {
  action: DiagnosticRecoveryAction;
  label: string;
  labelEn?: string;
  targetNodeUid?: string;
}

export interface StructuredErrorInfo {
  code: string;
  source?: DiagnosticErrorSource;
  userMessage: string;
  userMessageEn?: string;
  recovery?: DiagnosticRecoveryHint;
  rawDetail?: string;
}

export function redactErrorSecrets(text: string): string {
  return getGlobalSecretRedactor().redactText(text, { style: "prefix_mask" }).text;
}

/**
 * 将任意运行时/工具/模型/网络/护栏原始报错归类为标准 `StructuredErrorInfo`。
 * 永不把裸 `node_failed` 原样作为 userMessage 返回。
 */
export function classifyRuntimeError(
  rawError: string | undefined,
  source?: DiagnosticErrorSource,
): StructuredErrorInfo {
  const cleaned = redactErrorSecrets((rawError ?? "").trim());
  const nodePrefixZh = source?.nodeLabel
    ? `「${source.nodeLabel}」`
    : source?.nodeUid
      ? `节点 ${source.nodeUid}`
      : "";
  const nodePrefixEn = source?.nodeLabel
    ? `"${source.nodeLabel}" `
    : source?.nodeUid
      ? `Node ${source.nodeUid} `
      : "";
  const targetNodeUid = source?.nodeUid;

  const withPrefixZh = (msg: string): string => (nodePrefixZh ? `${nodePrefixZh}：${msg}` : msg);
  const withPrefixEn = (msg: string): string => (nodePrefixEn ? `${nodePrefixEn}- ${msg}` : msg);

  // 1. 模型未配置 / 绘图视频未配置
  if (/MEDIA_PROVIDER_NOT_CONFIGURED|未配置绘图|未配置视频生成|no image provider|media provider not configured/i.test(cleaned)) {
    return {
      code: "MEDIA_PROVIDER_NOT_CONFIGURED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("尚未配置绘图/视频生成模型或 API Key，请前往设置配置支持图像生成的提供商"),
      userMessageEn: withPrefixEn("No image/video generation provider or API key configured"),
      recovery: {
        action: "open_settings_model",
        label: "前往模型设置",
        labelEn: "Open Model Settings",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/MODEL_NOT_CONFIGURED|模型未配置|未配置可用模型|no model configured|缺少.*model/i.test(cleaned)) {
    return {
      code: "MODEL_NOT_CONFIGURED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("尚未配置可用 AI 模型，请先在设置中配置模型提供商或默认模型"),
      userMessageEn: withPrefixEn("No AI model configured. Configure a provider in Settings"),
      recovery: {
        action: "open_settings_model",
        label: "前往模型设置",
        labelEn: "Open Model Settings",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }

  // 2. 鉴权 / 额度 / 限流
  if (/401|403|invalid[_ ]?api[_ ]?key|unauthorized|authentication|incorrect api key/i.test(cleaned)) {
    return {
      code: "PROVIDER_AUTH_FAILED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("模型服务鉴权失败（API Key 无效、过期或无权限），请检查提供商密钥"),
      userMessageEn: withPrefixEn("Provider authentication failed (invalid or unauthorized API key)"),
      recovery: {
        action: "open_settings_model",
        label: "检查 API Key",
        labelEn: "Check API Key",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/429|rate[_ ]?limit|too many requests|quota|insufficient_quota|余额不足/i.test(cleaned)) {
    return {
      code: "RATE_OR_QUOTA_LIMITED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("模型服务触发限流或额度不足，请稍后重试或切换模型提供商"),
      userMessageEn: withPrefixEn("Provider rate-limited or quota exceeded"),
      recovery: {
        action: targetNodeUid ? "retry_from_node" : "open_settings_model",
        label: targetNodeUid ? "从该节点重试" : "切换模型设置",
        labelEn: targetNodeUid ? "Retry Node" : "Model Settings",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }

  // 3. 桌面操控安全护栏 / 急停 / 窗口作用域锁
  if (/desktop.*disabled|桌面控制.*未开启|总开关.*关闭|DESKTOP_CONTROL_DISABLED/i.test(cleaned)) {
    return {
      code: "DESKTOP_CONTROL_DISABLED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("内置电脑控制总开关当前处于安全关闭状态，请先在「设置 → 工具与 MCP」手动开启"),
      userMessageEn: withPrefixEn("Built-in desktop control is disabled. Enable it in Settings → Tools & MCP"),
      recovery: {
        action: "open_settings_tools",
        label: "前往工具与护栏设置",
        labelEn: "Open Tools Guardrails",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/emergency[_ ]?stop|急停|failsafe/i.test(cleaned)) {
    return {
      code: "DESKTOP_EMERGENCY_STOPPED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("桌面控制已触发安全急停熔断，确认现场安全后点击顶栏「恢复」再试"),
      userMessageEn: withPrefixEn("Desktop control emergency stop is active. Reset it before retrying"),
      recovery: {
        action: "open_settings_tools",
        label: "查看急停状态",
        labelEn: "Check Safety Status",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/windowScope|窗口作用域|窗口锁/i.test(cleaned)) {
    return {
      code: "DESKTOP_WINDOW_SCOPE_BLOCKED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("操作被窗口作用域锁拦截：目标窗口不在允许范围内，请检查节点的窗口锁规则"),
      userMessageEn: withPrefixEn("Action blocked by desktop windowScope lock"),
      recovery: {
        action: "open_node_inspector",
        label: "修改节点护栏",
        labelEn: "Edit Node Guardrails",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }

  // 4. 内嵌浏览器未就绪 / 域名拦截
  if (/browser.*not attached|浏览器.*未附着|内置浏览器.*未打开|BROWSER_BRIDGE_UNATTACHED|embedded browser/i.test(cleaned)) {
    return {
      code: "BROWSER_BRIDGE_UNATTACHED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("内置 WebView 浏览器面板尚未就绪，请先点击右上角「浏览器」打开后再运行"),
      userMessageEn: withPrefixEn("Embedded browser panel is not attached. Open the Browser dock first"),
      recovery: {
        action: "open_browser_dock",
        label: "打开内置浏览器",
        labelEn: "Open Browser",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/domain.*blocked|域名.*拦截|不在白名单|allowedDomains/i.test(cleaned)) {
    return {
      code: "BROWSER_DOMAIN_BLOCKED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("目标网址被节点域名白名单/黑名单拦截，请在节点属性中调整允许域名"),
      userMessageEn: withPrefixEn("Target URL blocked by node domain allow/block policy"),
      recovery: {
        action: "open_node_inspector",
        label: "调整域名白名单",
        labelEn: "Edit Domain Policy",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }

  // 4b. Wave-A / Phase-2 执行器专有错误（置前于通用超时/网络/沙箱规则，避免误归类或泄露原始前缀码）
  if (/OUTSIDE_OWNED_PATHS/i.test(cleaned)) {
    return {
      code: "OUTSIDE_OWNED_PATHS",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("写入路径超出当前工位声明的 ownedPaths 归属范围，已拦截防越界修改"),
      userMessageEn: withPrefixEn("Write blocked: target path is outside this worker's declared ownedPaths scope"),
      recovery: {
        action: targetNodeUid ? "open_node_inspector" : "open_console",
        label: targetNodeUid ? "检查路径归属范围" : "查看控制台详情",
        labelEn: targetNodeUid ? "Inspect Owned Paths" : "Open Console",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/ssrf_blocked/i.test(cleaned)) {
    return {
      code: "SSRF_BLOCKED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("外部网络请求被安全策略拦截（禁止访问本机回环、内网 IP 或非法协议）"),
      userMessageEn: withPrefixEn("Outbound HTTP request blocked by SSRF guard (loopback, private IP, or unsupported protocol)"),
      recovery: {
        action: targetNodeUid ? "open_node_inspector" : "open_settings_tools",
        label: targetNodeUid ? "检查请求地址" : "查看安全策略",
        labelEn: targetNodeUid ? "Edit Request URL" : "Open Safety Settings",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/video_compose_output_too_large/i.test(cleaned)) {
    return {
      code: "VIDEO_COMPOSE_OUTPUT_TOO_LARGE",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("视频合成输出体积超过安全上限，请调低分辨率、帧率或缩短分镜总时长后重试"),
      userMessageEn: withPrefixEn("Composed video exceeded the output size safety cap. Lower resolution, FPS, or duration and retry"),
      recovery: {
        action: targetNodeUid ? "open_node_inspector" : "open_console",
        label: targetNodeUid ? "调整视频规格" : "查看控制台",
        labelEn: targetNodeUid ? "Adjust Video Settings" : "Open Console",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/ffmpeg_not_available/i.test(cleaned)) {
    return {
      code: "FFMPEG_NOT_AVAILABLE",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("未找到可用的 FFmpeg 引擎，请确认内置组件完整或在环境中配置 FFMPEG_PATH"),
      userMessageEn: withPrefixEn("FFmpeg binary is unavailable. Verify the bundled binary or configure FFMPEG_PATH"),
      recovery: {
        action: "open_settings_tools",
        label: "检查工具与运行环境",
        labelEn: "Check Tools & Environment",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/video_compose_/i.test(cleaned)) {
    const isMissingImages = /video_compose_missing_images/i.test(cleaned);
    const isTimeout = /video_compose_timeout/i.test(cleaned);
    return {
      code: isMissingImages
        ? "VIDEO_COMPOSE_MISSING_IMAGES"
        : isTimeout
          ? "VIDEO_COMPOSE_TIMEOUT"
          : "VIDEO_COMPOSE_FAILED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh(
        isMissingImages
          ? "视频合成缺少上游分镜图像，请连接绘图/图像上游节点或开启文字底图兜底"
          : isTimeout
            ? "本地视频合成耗时超限，建议减少分镜数、调低分辨率或重试"
            : "本地 FFmpeg 视频合成失败，请检查输入图像/音频格式与分镜配置",
      ),
      userMessageEn: withPrefixEn(
        isMissingImages
          ? "Video composition is missing storyboard images. Connect an image upstream or enable text-slide fallback"
          : isTimeout
            ? "Local FFmpeg video composition timed out. Reduce scenes/resolution or retry"
            : "Local FFmpeg video composition failed. Check scene media inputs and settings",
      ),
      recovery: {
        action: isTimeout && targetNodeUid ? "retry_from_node" : targetNodeUid ? "open_node_inspector" : "open_console",
        label: isTimeout && targetNodeUid ? "重试视频合成" : targetNodeUid ? "检查视频合成配置" : "查看控制台",
        labelEn: isTimeout && targetNodeUid ? "Retry Video Compose" : targetNodeUid ? "Inspect Video Node" : "Open Console",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/video_source_|video_extract_/i.test(cleaned)) {
    return {
      code: "VIDEO_SOURCE_FAILED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("视频素材读取或抽帧失败，请确认已挂载有效视频文件且路径在工作区授权内"),
      userMessageEn: withPrefixEn("Video source probing or frame extraction failed. Check the attached video file and mount permissions"),
      recovery: {
        action: targetNodeUid ? "open_node_inspector" : "open_console",
        label: targetNodeUid ? "检查视频素材配置" : "查看控制台",
        labelEn: targetNodeUid ? "Inspect Video Source" : "Open Console",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/local_tts/i.test(cleaned)) {
    return {
      code: "LOCAL_TTS_FAILED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("本机离线语音合成（local_tts）执行失败，请检查系统语音包或改用云端 TTS 模型"),
      userMessageEn: withPrefixEn("Local offline TTS synthesis failed. Check system speech voices or switch to a cloud TTS provider"),
      recovery: {
        action: targetNodeUid ? "open_node_inspector" : "open_settings_model",
        label: targetNodeUid ? "切换语音合成配置" : "前往模型设置",
        labelEn: targetNodeUid ? "Edit Audio Node" : "Open Model Settings",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/custom_schema|submit_structured_output/i.test(cleaned)) {
    return {
      code: "CUSTOM_SCHEMA_VALIDATION_FAILED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("模型输出未通过自定义 JSON Schema 校验，请检查 Schema 定义或强化节点指令后重试"),
      userMessageEn: withPrefixEn("Model output failed custom JSON Schema validation. Refine the schema or prompt and retry"),
      recovery: {
        action: targetNodeUid ? "open_node_inspector" : "open_console",
        label: targetNodeUid ? "检查 Schema 与指令" : "查看控制台",
        labelEn: targetNodeUid ? "Edit Schema & Prompt" : "Open Console",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/state_patch|state_reducer|blackboard_key_denied/i.test(cleaned)) {
    return {
      code: "STATE_PATCH_FAILED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("共享黑板状态更新失败，请检查目标黑板槽位声明与写权限配置"),
      userMessageEn: withPrefixEn("Blackboard state patch failed. Verify declared blackboard slots and write permissions"),
      recovery: {
        action: targetNodeUid ? "open_node_inspector" : "open_console",
        label: targetNodeUid ? "检查状态归约配置" : "查看控制台",
        labelEn: targetNodeUid ? "Inspect State Reducer" : "Open Console",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/work_terminal|工作终端步骤|常驻工作终端进程/i.test(cleaned)) {
    return {
      code: "WORK_TERMINAL_FAILED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("工作终端命令或常驻服务启动失败，请检查命令步骤、端口占用与就绪探针配置"),
      userMessageEn: withPrefixEn("Work terminal command or sustained service failed. Check steps, ports, and readiness probe"),
      recovery: {
        action: targetNodeUid ? "open_node_inspector" : "open_console",
        label: targetNodeUid ? "检查工作终端配置" : "查看控制台日志",
        labelEn: targetNodeUid ? "Inspect Work Terminal" : "Open Console",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/loop_limit|LOOP_LIMIT_EXCEEDED|maxLoopCount|maxIterations|回环次数.*上限|循环次数.*上限/i.test(cleaned)) {
    return {
      code: "LOOP_LIMIT_EXCEEDED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("节点已达到回环/重试次数上限并自动熔断，请检查退出条件或调高回环上限"),
      userMessageEn: withPrefixEn("Loop iteration limit reached and halted automatically. Check exit conditions or raise max iterations"),
      recovery: {
        action: targetNodeUid ? "open_node_inspector" : "open_console",
        label: targetNodeUid ? "检查回环退出条件" : "查看控制台",
        labelEn: targetNodeUid ? "Inspect Loop Policy" : "Open Console",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }

  // 5. 网络连接与超时
  if (/getaddrinfo\s+ENOTFOUND|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|Connection error|network error|timeout|超时/i.test(cleaned)) {
    return {
      code: "NETWORK_UNREACHABLE",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("外部服务或网页连接超时/不可达，请检查网络、代理或服务地址"),
      userMessageEn: withPrefixEn("Network connection failed or timed out"),
      recovery: {
        action: targetNodeUid ? "retry_from_node" : "open_settings_model",
        label: targetNodeUid ? "从该节点重试" : "检查网络与模型设置",
        labelEn: targetNodeUid ? "Retry Node" : "Check Settings",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }

  // 6. 输出契约未达标 / 循环上限 / 预算熔断 / 脚本错误 / 沙箱拦截
  if (/judge_decision|submit_plan|submit_spec|outputContract|输出契约|未提交判定|未提交清单/i.test(cleaned)) {
    return {
      code: "OUTPUT_CONTRACT_MISMATCH",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("模型未按节点输出契约调用结构化提交工具，建议强化指令提示或重试"),
      userMessageEn: withPrefixEn("Model did not invoke the required structured output tool"),
      recovery: {
        action: targetNodeUid ? "open_node_inspector" : "open_console",
        label: targetNodeUid ? "调整节点指令" : "查看控制台",
        labelEn: targetNodeUid ? "Edit Node Prompt" : "Open Console",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/snapshot_failed|运行前备份失败|运行后备份失败|快照(?:创建|捕获)?失败|backup.*(?:failed|busy)/i.test(cleaned)) {
    const concise = cleaned.length > 160 ? `${cleaned.slice(0, 157)}…` : cleaned;
    return {
      code: "snapshot_failed",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh(concise || "运行前备份失败：文件被占用或不可读"),
      userMessageEn: withPrefixEn(
        "Pre-run workspace backup failed (file busy or unreadable). Close the app locking it and retry",
      ),
      recovery: {
        action: targetNodeUid ? "retry_from_node" : "open_console",
        label: targetNodeUid ? "关闭占用程序后重试" : "查看控制台",
        labelEn: targetNodeUid ? "Retry Node" : "Open Console",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/sandbox|路径穿越|越权|outside workspace|SANDBOX/i.test(cleaned)) {
    return {
      code: "SANDBOX_PATH_DENIED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("文件访问被工作区安全沙箱拦截，请在节点属性中授权对应外部挂载目录"),
      userMessageEn: withPrefixEn("File access denied by workspace sandbox. Grant mount access in Inspector"),
      recovery: {
        action: "open_node_inspector",
        label: "配置目录授权",
        labelEn: "Configure Mount Grants",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/budget|预算超额|BUDGET_EXCEEDED/i.test(cleaned)) {
    return {
      code: "BUDGET_EXCEEDED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("本次运行已触及费用预算上限，请放宽预算后继续或查看耗时与费用"),
      userMessageEn: withPrefixEn("Run cost budget exceeded"),
      recovery: {
        action: "open_console",
        label: "查看费用明细",
        labelEn: "View Cost Breakdown",
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }
  if (/缺少 config\.script\.command|script_command_missing|script_code_missing|SCRIPT_EXIT_NONZERO|SCRIPT_EXEC_FAILED|script.*exit|exit code|脚本.*失败|SyntaxError/i.test(cleaned)) {
    return {
      code: "SCRIPT_EXEC_FAILED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh(`脚本节点执行失败：${cleaned.slice(0, 140)}`),
      userMessageEn: withPrefixEn(`Script node execution failed: ${cleaned.slice(0, 140)}`),
      recovery: {
        action: targetNodeUid ? "open_node_inspector" : "open_console",
        label: targetNodeUid ? "检查脚本配置" : "查看控制台日志",
        labelEn: targetNodeUid ? "Inspect Script" : "Open Console",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }

  // 7. 兜底拦截裸枚举（严禁向界面裸露 `node_failed` / `chamber_failed: node_failed` 等）
  if (!cleaned || /^(node_failed|chamber_failed(?::\s*node_failed)?|subgraph_failed(?::\s*node_failed)?|blocked_no_ready|unknown)$/i.test(cleaned)) {
    return {
      code: "NODE_EXECUTION_FAILED",
      ...(source ? { source } : {}),
      userMessage: withPrefixZh("执行中断或返回异常，请打开控制台查看该步骤的实时事件与工具留痕"),
      userMessageEn: withPrefixEn("Execution failed. Open Console to inspect step events and tool traces"),
      recovery: {
        action: targetNodeUid ? "focus_failed_node" : "open_console",
        label: targetNodeUid ? "定位失败节点" : "打开控制台",
        labelEn: targetNodeUid ? "Locate Failed Node" : "Open Console",
        ...(targetNodeUid ? { targetNodeUid } : {}),
      },
      ...(cleaned ? { rawDetail: cleaned } : {}),
    };
  }

  // 8. 其它已具象的中文/英文错误信息：直接透传但裁剪至易读长度，并保留完整 rawDetail
  const concise = cleaned.length > 160 ? `${cleaned.slice(0, 157)}…` : cleaned;
  return {
    code: "NODE_EXECUTION_FAILED",
    ...(source ? { source } : {}),
    userMessage: withPrefixZh(concise),
    userMessageEn: withPrefixEn(concise),
    recovery: {
      action: targetNodeUid ? "focus_failed_node" : "open_console",
      label: targetNodeUid ? "定位失败节点" : "打开控制台",
      labelEn: targetNodeUid ? "Locate Failed Node" : "Open Console",
      ...(targetNodeUid ? { targetNodeUid } : {}),
    },
    rawDetail: cleaned,
  };
}
