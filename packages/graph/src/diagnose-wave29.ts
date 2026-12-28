/**
 * @calcite/graph —— Wave 29 统一自适应图模下的 `return` 回环与三类确定性应用节点健全度静态诊断。
 *
 * 独立拆文件防止 `diagnose-v2.ts` 膨胀，全部规则顺延自既有 `E13_unknown_blackboard_key`（零冲突）：
 * - `E13`（复用）：校验 `workBrowser.bridgeBlackboardKeys`
 * - `E14_return_invalid_source`
 * - `E15_return_invalid_target`（含正向祖先方向校验）
 * - `E16_return_guard_and_agent`（含 `W10_return_agent_explicit_override`）
 * - `E19_work_terminal_invalid_config`
 * - `E20_work_browser_invalid_config`
 * - `E21_flow_loop_invalid_config_or_topology`
 * - `E22_return_cross_chamber_or_overlap`
 * - `W11_return_loop_external_and_join`
 */
import {
  resolveNodeClass,
  type EdgeDefV2,
  type GraphDiagnostic,
  type GraphTopologyDef,
  type NodeConfig,
  type NodeInstanceDef,
  type WorkBrowserLifecycleMode,
  type WorkBrowserNodeConfig,
} from "@calcite/contract";
import { computeReturnResetSubgraph, isForwardAncestor } from "./return-reset.ts";

export interface Wave29ResolvedNode {
  instance: NodeInstanceDef;
  config: NodeConfig;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function push(
  out: GraphDiagnostic[],
  code: string,
  severity: "error" | "warning",
  message: string,
  where: { nodeId?: string; edgeId?: string } = {},
): void {
  const diag: GraphDiagnostic = { code, severity, message };
  if (where.nodeId !== undefined) diag.nodeId = where.nodeId;
  if (where.edgeId !== undefined) diag.edgeId = where.edgeId;
  out.push(diag);
}

function isValidRegex(pattern: string): boolean {
  try {
    // eslint-disable-next-line no-new
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

function isUnsafeRelativePath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    return true;
  }
  const segments = trimmed.replace(/\\/g, "/").split("/");
  return segments.some((seg) => seg === "..");
}

function isLocalhostHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

function isHttpOrHttpsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** 归一化工作浏览器节点的生命形态（headless 默认 oneshot_inspect，展示态默认 live_host）。 */
export function resolveWorkBrowserLifecycle(
  cfg: WorkBrowserNodeConfig | undefined,
): WorkBrowserLifecycleMode {
  if (cfg?.lifecycleMode === "live_host" || cfg?.lifecycleMode === "oneshot_inspect") {
    return cfg.lifecycleMode;
  }
  return cfg?.displayMode === "headless" ? "oneshot_inspect" : "live_host";
}

/** 判断节点是否为合法的应用图常驻终点（豁免 W02_dead_end 告警）。 */
export function isPersistentServiceEndpoint(node: Wave29ResolvedNode): boolean {
  const cls = resolveNodeClass(node.instance.primitive, node.config);
  if (cls === "work_browser" && resolveWorkBrowserLifecycle(node.config.workBrowser) === "live_host") {
    return true;
  }
  if (cls === "work_terminal") {
    const steps = node.config.workTerminal?.steps ?? [];
    if (steps.length > 0 && steps[steps.length - 1]?.longRunning === true) {
      return true;
    }
  }
  return false;
}

export function diagnoseWave29Rules(params: {
  topology: GraphTopologyDef;
  active: ReadonlyMap<string, NodeInstanceDef>;
  resolved: ReadonlyMap<string, Wave29ResolvedNode>;
  enabledEdges: readonly EdgeDefV2[];
  mode: "compile" | "edit";
  out: GraphDiagnostic[];
}): void {
  const { topology, active, resolved, enabledEdges, mode, out } = params;
  const returnReset = computeReturnResetSubgraph(topology);
  const primitiveOf = (uid: string): string | undefined =>
    resolved.get(uid)?.instance.primitive ?? topology.nodes[uid]?.primitive;

  const returnEdges = enabledEdges.filter((edge) => edge.kind === "return");

  // ── 1. return 边合法性、方向性、防死循环与防 Agent 回环护栏（E14–E17 / W10 / W11）──
  const scopeByEdgeId = new Map<string, Set<string>>();

  for (const edge of returnEdges) {
    if (!active.has(edge.from) || !active.has(edge.to)) continue;
    const fromPrimitive = primitiveOf(edge.from);
    if (fromPrimitive !== "script" && fromPrimitive !== "gate") {
      push(
        out,
        "E14_return_invalid_source",
        "error",
        `return 回环边 ${edge.id} 的起点必须是确定性节点（script / gate），实际是 ${String(fromPrimitive)}；AI 审校打回请使用 reject 边`,
        { nodeId: edge.from, edgeId: edge.id },
      );
    }

    const toPrimitive = primitiveOf(edge.to);
    const toConfig = resolved.get(edge.to)?.config;
    const isActiveSource =
      toPrimitive === "source" && (toConfig === undefined || toConfig.source?.active !== false);
    if (toPrimitive === "sink" || isActiveSource) {
      push(
        out,
        "E15_return_invalid_target",
        "error",
        `return 回环边 ${edge.id} 不得指向 ${toPrimitive === "sink" ? "sink 交付节点" : "主动 source 输入源"}（${edge.to}）`,
        { nodeId: edge.to, edgeId: edge.id },
      );
    } else if (edge.from !== edge.to && !isForwardAncestor(topology, edge.to, edge.from)) {
      push(
        out,
        "E15_return_invalid_target",
        "error",
        `return 回环边 ${edge.id} 的目标 ${edge.to} 不是起点 ${edge.from} 的正向祖先，无法形成闭合回环路径`,
        { nodeId: edge.from, edgeId: edge.id },
      );
    }

    const policy = edge.returnPolicy;
    const continuous = policy?.continuous === true;
    const cooldownMs = policy?.cooldownMs ?? 0;
    const maxIterations = policy?.maxIterations;

    if (continuous) {
      if (!Number.isFinite(cooldownMs) || cooldownMs < 100) {
        push(
          out,
          "E16_return_guard_and_agent",
          "error",
          `return 持续回环边 ${edge.id} 必须设置 cooldownMs >= 100ms 以防止 CPU 空转`,
          { nodeId: edge.from, edgeId: edge.id },
        );
      }
    } else if (
      maxIterations !== undefined &&
      (!Number.isInteger(maxIterations) || maxIterations < 1)
    ) {
      push(
        out,
        "E16_return_guard_and_agent",
        "error",
        `return 回环边 ${edge.id} 的 maxIterations 必须为 >= 1 的整数，收到 ${String(maxIterations)}`,
        { nodeId: edge.from, edgeId: edge.id },
      );
    }

    const loopNodes = new Set<string>([edge.to, ...(returnReset[edge.id] ?? []), edge.from]);
    scopeByEdgeId.set(edge.id, loopNodes);

    const agentUids = [...loopNodes]
      .filter((uid) => {
        const p = primitiveOf(uid);
        if (p !== "worker" && p !== "judge") return false;
        const cfg = resolved.get(uid)?.config;
        const cls = cfg ? resolveNodeClass(p as "worker" | "judge", cfg) : undefined;
        // 有限回环内豁免无工具循环的参数化媒体创作节点（media_image / media_video / media-audio，toolMode === "none"）
        if (!continuous && (cls === "media_image" || cls === "media_video") && cfg?.toolMode === "none") {
          return false;
        }
        return true;
      })
      .sort(compare);
    if (agentUids.length > 0) {
      // W30：标准的「单步大脑（single_turn）↔ 工具执行节点（toolNode）」ReAct 回路在有有限 maxIterations 保护时原生放行。
      const fromNodeCfg = resolved.get(edge.from)?.config;
      const isStandardReactToolLoop =
        !continuous &&
        fromNodeCfg?.toolNode?.enabled === true &&
        agentUids.every((uid) => resolved.get(uid)?.config.stepMode === "single_turn");
      if (isStandardReactToolLoop) {
        /* 合法的 LangGraph 风格单步 LLM ↔ ToolNode 回路（受 maxIterations 与运行预算双保护） */
      } else if (policy?.allowAgentInLoop === true) {
        push(
          out,
          "W10_return_agent_explicit_override",
          "warning",
          `return 回环边 ${edge.id} 已显式放行包含 AI Agent 节点（${agentUids.join(", ")}），请确认轮次与预算上限可控`,
          { nodeId: edge.from, edgeId: edge.id },
        );
      } else {
        push(
          out,
          "E16_return_guard_and_agent",
          "error",
          `return 回环边 ${edge.id} 的回环体内包含 AI Agent 节点（${agentUids.join(", ")}）；Agent 循环请使用指挥官/督察体系、reject 审校边或「单步大脑 + ToolNode」组合，若确需开启请显式设置 returnPolicy.allowAgentInLoop=true`,
          { nodeId: edge.from, edgeId: edge.id },
        );
      }
    }

    // W11：检测循环体内（不含 return 目标自身以外受 forceReady 触发的情况）存在循环外部 required 入边 + AND join
    const bodyWithoutFrom = [edge.to, ...(returnReset[edge.id] ?? [])].sort(compare);
    for (const uid of bodyWithoutFrom) {
      const node = resolved.get(uid);
      if (!node || node.config.joinPolicy !== "AND") continue;
      const extReq = enabledEdges.filter(
        (e) => e.to === uid && e.kind === "required" && !loopNodes.has(e.from),
      );
      if (extReq.length > 0) {
        push(
          out,
          "W11_return_loop_external_and_join",
          "warning",
          `回环边 ${edge.id} 内的节点 ${uid}（joinPolicy=AND）同时有来自回环外部的必达入边（${extReq.map((e) => e.from).join(", ")}）；运行时将自动保留外部载荷避免第 2 轮卡死`,
          { nodeId: uid, edgeId: edge.id },
        );
      }
    }
  }

  // ── E22：检测多条 return 边重置区间交叉重叠（允许严格真嵌套或互斥，禁止半交叉错位）──
  const sortedReturnIds = [...scopeByEdgeId.keys()].sort(compare);
  for (let i = 0; i < sortedReturnIds.length; i++) {
    for (let j = i + 1; j < sortedReturnIds.length; j++) {
      const idA = sortedReturnIds[i]!;
      const idB = sortedReturnIds[j]!;
      const setA = scopeByEdgeId.get(idA)!;
      const setB = scopeByEdgeId.get(idB)!;
      let shared = false;
      let aOnly = false;
      let bOnly = false;
      for (const uid of setA) {
        if (setB.has(uid)) shared = true;
        else aOnly = true;
      }
      for (const uid of setB) {
        if (!setA.has(uid)) bOnly = true;
      }
      if (shared && aOnly && bOnly) {
        push(
          out,
          "E22_return_cross_chamber_or_overlap",
          "error",
          `return 回环边 ${idA} 与 ${idB} 的回环区间发生交叉错位（非严格嵌套），会导致局部重置状态冲突；请调整为独立或严格嵌套回环`,
          { edgeId: idA },
        );
      }
    }
  }

  // ── 2. 三类新节点自身配置与拓扑健全度检测（E18–E21 / E13 / W06 / W09）──
  for (const uid of [...resolved.keys()].sort(compare)) {
    const node = resolved.get(uid)!;
    const cls = resolveNodeClass(node.instance.primitive, node.config);
    const ins = enabledEdges.filter((e) => e.to === uid);
    const outs = enabledEdges.filter((e) => e.from === uid);

    // 2a. work_terminal
    if (cls === "work_terminal") {
      const cfg = node.config.workTerminal;
      const steps = cfg?.steps ?? [];
      if (steps.length === 0) {
        push(
          out,
          "E19_work_terminal_invalid_config",
          "error",
          `工作终端节点 ${uid} 至少需要配置 1 条执行命令步骤（workTerminal.steps 不能为空）`,
          { nodeId: uid },
        );
      } else {
        for (let idx = 0; idx < steps.length; idx++) {
          const step = steps[idx]!;
          if (typeof step.command !== "string" || step.command.trim().length === 0) {
            push(
              out,
              "E19_work_terminal_invalid_config",
              "error",
              `工作终端节点 ${uid} 的第 ${idx + 1} 步命令为空`,
              { nodeId: uid },
            );
          }
          if (step.longRunning === true && idx < steps.length - 1) {
            push(
              out,
              "E19_work_terminal_invalid_config",
              "error",
              `工作终端节点 ${uid} 的第 ${idx + 1} 步标记了常驻（longRunning），但仅允许最后一步为常驻进程，否则后续步骤永远无法执行`,
              { nodeId: uid },
            );
          }
        }
      }
      if (cfg?.cwd && isUnsafeRelativePath(cfg.cwd)) {
        push(
          out,
          "E19_work_terminal_invalid_config",
          "error",
          `工作终端节点 ${uid} 的 cwd 包含越界相对路径或宿主机绝对路径：${cfg.cwd}`,
          { nodeId: uid },
        );
      }
      if (cfg?.errorPattern && !isValidRegex(cfg.errorPattern)) {
        push(
          out,
          "E19_work_terminal_invalid_config",
          "error",
          `工作终端节点 ${uid} 的 errorPattern 正则表达式语法无效：${cfg.errorPattern}`,
          { nodeId: uid },
        );
      }
      if (cfg?.stallTimeoutMs !== undefined && cfg.stallTimeoutMs !== 0 && cfg.stallTimeoutMs < 1000) {
        push(
          out,
          "E19_work_terminal_invalid_config",
          "error",
          `工作终端节点 ${uid} 的 stallTimeoutMs 必须为 0（关闭）或 >= 1000ms，收到 ${cfg.stallTimeoutMs}`,
          { nodeId: uid },
        );
      }
      const lastStepLongRunning = steps.length > 0 && steps[steps.length - 1]?.longRunning === true;
      if (lastStepLongRunning) {
        const probe = cfg?.readiness;
        if (probe) {
          const validProbeKinds = new Set(["stdout_regex", "tcp_port", "http_ok", "stable_ms"]);
          if (!validProbeKinds.has(probe.kind)) {
            push(
              out,
              "E19_work_terminal_invalid_config",
              "error",
              `工作终端节点 ${uid} 的 readiness.kind 非法（须为 stdout_regex / tcp_port / http_ok / stable_ms），收到 ${String(probe.kind)}`,
              { nodeId: uid },
            );
          } else if (probe.kind === "stdout_regex" && (!probe.pattern || !isValidRegex(probe.pattern))) {
            push(
              out,
              "E19_work_terminal_invalid_config",
              "error",
              `工作终端节点 ${uid} 的 stdout_regex 就绪探针缺少合法正则表达式`,
              { nodeId: uid },
            );
          } else if (
            probe.kind === "tcp_port" &&
            (!Number.isInteger(probe.port) || (probe.port ?? 0) < 1 || (probe.port ?? 0) > 65535)
          ) {
            push(
              out,
              "E19_work_terminal_invalid_config",
              "error",
              `工作终端节点 ${uid} 的 tcp_port 就绪探针端口非法（须在 1..65535）`,
              { nodeId: uid },
            );
          } else if (probe.kind === "http_ok" && (!probe.url || !isLocalhostHttpUrl(probe.url))) {
            push(
              out,
              "E19_work_terminal_invalid_config",
              "error",
              `工作终端节点 ${uid} 的 http_ok 探针仅允许探测本机 localhost / 127.0.0.1 地址`,
              { nodeId: uid },
            );
          } else if (
            probe.kind === "stable_ms" &&
            probe.stableMs !== undefined &&
            (!Number.isFinite(probe.stableMs) || probe.stableMs <= 0)
          ) {
            push(
              out,
              "E19_work_terminal_invalid_config",
              "error",
              `工作终端节点 ${uid} 的 stable_ms 就绪探针必须大于 0`,
              { nodeId: uid },
            );
          }
        }
      }
    }

    // 2b. work_browser
    if (cls === "work_browser") {
      const cfg = node.config.workBrowser;
      if (!cfg) {
        push(
          out,
          "E20_work_browser_invalid_config",
          "error",
          `工作浏览器节点 ${uid} 缺少 workBrowser 配置块`,
          { nodeId: uid },
        );
      } else {
        const validDisplayModes = new Set(["headless", "dock_tab", "standalone_window"]);
        const validSourceModes = new Set(["file_bundle", "port_watch", "url"]);
        const validLifecycleModes = new Set(["live_host", "oneshot_inspect"]);
        const validCookiePolicies = new Set(["session", "persistent", "incognito"]);
        if (!validDisplayModes.has(cfg.displayMode)) {
          push(
            out,
            "E20_work_browser_invalid_config",
            "error",
            `工作浏览器节点 ${uid} 的 displayMode 非法（须为 headless / dock_tab / standalone_window），收到 ${String(cfg.displayMode)}`,
            { nodeId: uid },
          );
        }
        if (!validSourceModes.has(cfg.sourceMode)) {
          push(
            out,
            "E20_work_browser_invalid_config",
            "error",
            `工作浏览器节点 ${uid} 的 sourceMode 非法（须为 file_bundle / port_watch / url），收到 ${String(cfg.sourceMode)}`,
            { nodeId: uid },
          );
        }
        if (
          cfg.lifecycleMode !== undefined &&
          (cfg.lifecycleMode as string) !== "" &&
          !validLifecycleModes.has(cfg.lifecycleMode)
        ) {
          push(
            out,
            "E20_work_browser_invalid_config",
            "error",
            `工作浏览器节点 ${uid} 的 lifecycleMode 非法（须为 oneshot_inspect / live_host），收到 ${String(cfg.lifecycleMode)}`,
            { nodeId: uid },
          );
        }
        if (cfg.cookiePolicy !== undefined && !validCookiePolicies.has(cfg.cookiePolicy)) {
          push(
            out,
            "E20_work_browser_invalid_config",
            "error",
            `工作浏览器节点 ${uid} 的 cookiePolicy 非法（须为 session / persistent / incognito），收到 ${String(cfg.cookiePolicy)}`,
            { nodeId: uid },
          );
        }
        if (cfg.sourceMode === "file_bundle") {
          const hasEntry = typeof cfg.entryPath === "string" && cfg.entryPath.trim().length > 0;
          const hasFilesIn = ins.some(
            (e) => e.toPort === "files" || e.toPort === undefined || e.toPort === "in",
          );
          if (!hasEntry && !hasFilesIn) {
            push(
              out,
              "E20_work_browser_invalid_config",
              "error",
              `工作浏览器节点 ${uid}（file_bundle 模式）既未配置 entryPath，也未从上游连接 files 输入`,
              { nodeId: uid },
            );
          }
          if (hasEntry && isUnsafeRelativePath(cfg.entryPath!)) {
            push(
              out,
              "E20_work_browser_invalid_config",
              "error",
              `工作浏览器节点 ${uid} 的 entryPath 不得包含 '..' 或宿主机绝对路径：${cfg.entryPath}`,
              { nodeId: uid },
            );
          }
        } else if (cfg.sourceMode === "port_watch") {
          const hasPort =
            typeof cfg.watchPort === "number" &&
            Number.isInteger(cfg.watchPort) &&
            cfg.watchPort >= 1 &&
            cfg.watchPort <= 65535;
          const hasPortIn = ins.some(
            (e) =>
              e.toPort === "url" ||
              e.toPort === "port" ||
              e.toPort === undefined ||
              e.toPort === "in",
          );
          if (cfg.watchPort !== undefined && !hasPort) {
            push(
              out,
              "E20_work_browser_invalid_config",
              "error",
              `工作浏览器节点 ${uid} 的 watchPort 非法（须在 1..65535），收到 ${String(cfg.watchPort)}`,
              { nodeId: uid },
            );
          } else if (!hasPort && !hasPortIn) {
            push(
              out,
              "E20_work_browser_invalid_config",
              "error",
              `工作浏览器节点 ${uid}（port_watch 模式）既未配置有效 watchPort，也未连接上游端口/URL 输入`,
              { nodeId: uid },
            );
          }
        } else if (cfg.sourceMode === "url") {
          const rawUrl = cfg.url?.trim() ?? "";
          const hasUrlIn = ins.some(
            (e) => e.toPort === "url" || e.toPort === undefined || e.toPort === "in",
          );
          if (rawUrl && !isHttpOrHttpsUrl(rawUrl)) {
            push(
              out,
              "E20_work_browser_invalid_config",
              "error",
              `工作浏览器节点 ${uid} 仅允许 http:// 或 https:// 地址（严禁 file:// 或脚本协议）：${rawUrl}`,
              { nodeId: uid },
            );
          } else if (!rawUrl && !hasUrlIn) {
            push(
              out,
              "E20_work_browser_invalid_config",
              "error",
              `工作浏览器节点 ${uid}（url 模式）缺少目标 URL 且无上游 url 输入`,
              { nodeId: uid },
            );
          }
        }

        if (cfg.enableAppBridge === true) {
          for (const key of cfg.bridgeBlackboardKeys ?? []) {
            if (!Object.prototype.hasOwnProperty.call(topology.blackboard, key)) {
              push(
                out,
                "E13_unknown_blackboard_key",
                "error",
                `工作浏览器节点 ${uid} 的 Bridge 白名单引用了未声明的黑板键 '${key}'`,
                { nodeId: uid },
              );
            }
          }
        }
      }
    }

    // 2c. flow_loop
    if (cls === "flow_loop") {
      const cfg = node.config.flowLoop;
      if (node.instance.execMode === "bypass") {
        push(
          out,
          "W06_bypass_type_mismatch",
          "warning",
          `循环控制节点 ${uid} 处于 bypass：其循环/回环路由将不会生效`,
          { nodeId: uid },
        );
      }
      if (!cfg) {
        push(
          out,
          "E21_flow_loop_invalid_config_or_topology",
          "error",
          `循环控制节点 ${uid} 缺少 flowLoop 配置块`,
          { nodeId: uid },
        );
        continue;
      }
      if (!Number.isInteger(cfg.maxIterations) || cfg.maxIterations < 1) {
        push(
          out,
          "E21_flow_loop_invalid_config_or_topology",
          "error",
          `循环控制节点 ${uid} 的 maxIterations 必须为 >= 1 的整数`,
          { nodeId: uid },
        );
      }
      if (cfg.condition?.kind === "regex" && (!cfg.condition.pattern || !isValidRegex(cfg.condition.pattern))) {
        push(
          out,
          "E21_flow_loop_invalid_config_or_topology",
          "error",
          `循环控制节点 ${uid} 的 regex 条件表达式无效`,
          { nodeId: uid },
        );
      }

      if (cfg.role !== "driver" && cfg.role !== "go_back") {
        push(
          out,
          "E21_flow_loop_invalid_config_or_topology",
          "error",
          `循环控制节点 ${uid} 的 flowLoop.role 非法（须为 driver / go_back），收到 ${String(cfg.role)}`,
          { nodeId: uid },
        );
      } else if (cfg.role === "driver") {
        const validDriverModes = new Set(["count", "for_each", "while"]);
        if (cfg.mode !== undefined && !validDriverModes.has(cfg.mode)) {
          push(
            out,
            "E21_flow_loop_invalid_config_or_topology",
            "error",
            `循环激发器 ${uid} 的 flowLoop.mode 非法（须为 count / for_each / while），收到 ${String(cfg.mode)}`,
            { nodeId: uid },
          );
        }
        if (cfg.mode === "count") {
          if (
            !Number.isInteger(cfg.count) ||
            (cfg.count ?? 0) < 1 ||
            (cfg.count ?? 0) > cfg.maxIterations
          ) {
            push(
              out,
              "E21_flow_loop_invalid_config_or_topology",
              "error",
              `循环激发器 ${uid}（count 模式）的 count 须为 1..maxIterations(${cfg.maxIterations}) 之间的整数`,
              { nodeId: uid },
            );
          }
        }
        const bodyOuts = outs.filter(
          (e) => e.kind === "conditional" && e.conditionRoute === "body",
        );
        const returnIns = ins.filter((e) => e.kind === "return");
        if (bodyOuts.length > 0 && returnIns.length === 0) {
          push(
            out,
            "E21_flow_loop_invalid_config_or_topology",
            mode === "edit" ? "warning" : "error",
            `循环激发器 ${uid} 已连接 body 循环体出边，但缺少指向自身的 return 回环入边（无法闭环驱动下一轮）`,
            { nodeId: uid },
          );
        }
        const doneOuts = outs.filter(
          (e) => e.kind === "conditional" && e.conditionRoute === "done",
        );
        for (const doneEdge of doneOuts) {
          for (const retEdge of returnIns) {
            const scope = scopeByEdgeId.get(retEdge.id);
            if (scope && scope.has(doneEdge.to)) {
              push(
                out,
                "E21_flow_loop_invalid_config_or_topology",
                "error",
                `循环激发器 ${uid} 的 done 出口（${doneEdge.id}）误连回了循环体内部节点 ${doneEdge.to}`,
                { nodeId: uid, edgeId: doneEdge.id },
              );
            }
          }
        }
      } else if (cfg.role === "go_back") {
        const hasReturnOut = outs.some((e) => e.kind === "return");
        if (ins.length === 0) {
          push(
            out,
            "E21_flow_loop_invalid_config_or_topology",
            mode === "edit" ? "warning" : "error",
            `回环节点 ${uid} 没有启用的入边`,
            { nodeId: uid },
          );
        }
        if (!hasReturnOut) {
          push(
            out,
            "E21_flow_loop_invalid_config_or_topology",
            mode === "edit" ? "warning" : "error",
            `回环节点 ${uid} 缺少启用的 return 出边`,
            { nodeId: uid },
          );
        }
      }
    }

    // ── 4. 文件背书代码节点（script.entryFile）安全路径静态检查 ──
    const scriptEntryFile = node.config.script?.entryFile?.trim();
    if (scriptEntryFile) {
      const norm = scriptEntryFile.replace(/\\/g, "/");
      const segs = norm.split("/").filter(Boolean);
      const hasForbiddenSeg = segs.some((seg) => {
        const stripped = seg.replace(/[. ]+$/, "").toLowerCase();
        return stripped === ".git" || stripped === ".calcite";
      });
      const hasInvalidChars =
        scriptEntryFile.includes("\0") ||
        scriptEntryFile.includes(":") ||
        /[\u0000-\u001f\u007f]/.test(scriptEntryFile);
      if (isUnsafeRelativePath(scriptEntryFile) || hasForbiddenSeg || hasInvalidChars) {
        push(
          out,
          "E19_script_invalid_entry_file",
          "error",
          `代码节点 ${uid} 的入口文件 script.entryFile 必须为工作区安全相对路径，不得越界或指向受保护目录：${scriptEntryFile}`,
          { nodeId: uid },
        );
      }
    }
  }
}
