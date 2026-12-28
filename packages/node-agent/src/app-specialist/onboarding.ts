/**
 * @calcite/node-agent/app-specialist —— 通用应用控制专员自主入职建档引擎（Onboarding Service）。
 *
 * 四步通用流水线（不针对特定软件，适用任意 Windows 桌面应用）：
 * 1. discoverApps：扫描本机运行窗口 + 开始菜单/UWP Get-StartApps + 注册表 App Paths；
 * 2. probeLaunch：拉起目标应用 → 15s 探测真实进程名/窗口标题 → 停泊虚拟副屏固定画幅 → UIA 探测推荐通道 + 1:1 高清首帧；
 * 3. bootstrapManual：AI 安全观察与受限导航遍历（严格禁发消息/删除/支付，最多 4 次一级导航点击）→ 提炼「初始肌肉记忆（归一化坐标表）+ 应用功能表 + 安全红线」并落盘全局知识库（Vault）；
 * 4. finalize（upsert）：一键注册上线为全系统独一应用控制专员。
 */
import { Type } from "typebox";
import {
  createAgentSession,
  SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
  AppSpecialistBootstrapManualInput,
  AppSpecialistBootstrapManualResult,
  AppSpecialistChannelPref,
  AppSpecialistProbeInput,
  AppSpecialistProbeResult,
  AppSpecialistProfile,
  VaultPort,
} from "@calcite/contract";
import type { CalciteModelService } from "../model-service.ts";
import type { ControlledAppGateway } from "../environment/controlled-app-gateway.ts";
import { connectMcpTools, type McpServerDescriptor } from "../mcp-bridge.ts";
import { buildStaticResourceLoader } from "./cua-runner.ts";
import { DEFAULT_STAGE_CONFIG, sanitizeSpecialistAppId } from "./store.ts";
import type { VirtualStageManager } from "./virtual-stage.ts";

function sanitizeManualFilename(displayName: string, appId: string): string {
  const cleanName = displayName
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 36);
  const cleanId = sanitizeSpecialistAppId(appId);
  if (!cleanName || cleanName.toLowerCase() === cleanId.toLowerCase()) {
    return `应用控制说明/${cleanId}.md`;
  }
  return `应用控制说明/${cleanName}-${cleanId}.md`;
}

function parseDataUrl(dataUrl?: string): { mimeType: string; data: string } | null {
  if (!dataUrl) return null;
  const m = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl);
  if (!m || !m[2]) return null;
  return { mimeType: m[1] || "image/png", data: m[2] };
}

function countUiaActionableNodes(uiaText: string): number {
  const matches = uiaText.match(/\[\d+\]/g);
  return matches ? matches.length : 0;
}

function extractTextFromMcpResult(
  res: { content?: Array<{ type?: string; text?: string }> } | undefined,
): string {
  const blocks = Array.isArray(res?.content) ? res!.content : [];
  return blocks
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text!)
    .join("\n")
    .trim();
}

function parseManualAndMeta(raw: string): {
  markdown: string;
  recommendedChannel?: AppSpecialistChannelPref;
  suggestedAllowedTargets?: string[];
  suggestedForbiddenActions?: string[];
  suggestedGuidance?: string;
  muscleMemoryCount?: number;
} {
  const text = raw.trim();
  const jsonBlockRe = /```json\s*([\s\S]*?)```\s*$/i;
  const match = jsonBlockRe.exec(text);
  let markdown = text;
  let meta: Record<string, unknown> | null = null;

  if (match && match[1]) {
    try {
      meta = JSON.parse(match[1]) as Record<string, unknown>;
      markdown = text.slice(0, match.index).trim();
    } catch (err) {
      console.debug("[specialist-onboarding] malformed trailing json metadata ignored:", err);
    }
  }

  // 去掉外层可能误包的 ```markdown 围栏
  const mdFence = /^```(?:markdown|md)\s*\n([\s\S]*?)\n```\s*$/i.exec(markdown);
  if (mdFence && mdFence[1]) {
    markdown = mdFence[1].trim();
  }

  const chRaw = meta?.recommendedChannel;
  const recommendedChannel: AppSpecialistChannelPref | undefined =
    chRaw === "l0_protocol" || chRaw === "l1_uia" || chRaw === "l2_vision" || chRaw === "auto" ? chRaw : undefined;
  const toStrArr = (v: unknown): string[] | undefined =>
    Array.isArray(v) ? v.map((s) => String(s ?? "").trim()).filter(Boolean) : undefined;

  // 估算 Markdown 表格里记录的肌肉记忆条目行数
  const coordRows = (markdown.match(/\|\s*`?\(?0\.\d+/g) ?? []).length;

  return {
    markdown,
    ...(recommendedChannel ? { recommendedChannel } : {}),
    ...(toStrArr(meta?.suggestedAllowedTargets) ? { suggestedAllowedTargets: toStrArr(meta?.suggestedAllowedTargets) } : {}),
    ...(toStrArr(meta?.suggestedForbiddenActions) ? { suggestedForbiddenActions: toStrArr(meta?.suggestedForbiddenActions) } : {}),
    ...(typeof meta?.suggestedGuidance === "string" && meta.suggestedGuidance.trim()
      ? { suggestedGuidance: meta.suggestedGuidance.trim() }
      : {}),
    muscleMemoryCount:
      typeof meta?.muscleMemoryCount === "number" && Number.isFinite(meta.muscleMemoryCount)
        ? meta.muscleMemoryCount
        : coordRows,
  };
}

function buildFallbackManual(input: AppSpecialistBootstrapManualInput, channel: AppSpecialistChannelPref): string {
  const safeId = sanitizeSpecialistAppId(input.appId);
  const uiaExcerpt = input.uiaSummary?.trim()
    ? input.uiaSummary.trim().slice(0, 1200)
    : "（当前未采集到 UIA 文本树，建议在固定画幅下使用视觉 + 相对坐标定位）";
  const l0Lines: string[] = [];
  if (input.matchedMcpServerIds && input.matchedMcpServerIds.length > 0) {
    l0Lines.push(`- **匹配到的 MCP Server（零鼠标直连）**：\`${input.matchedMcpServerIds.join("`, `")}\``);
  }
  if (input.discoveredUrlSchemes && input.discoveredUrlSchemes.length > 0) {
    l0Lines.push(`- **已注册 URL Scheme 协议头**：\`${input.discoveredUrlSchemes.map((s) => `${s}://`).join("`, `")}\``);
  }
  return [
    `# ${input.displayName}（${input.processHint}）无头控制手册`,
    "",
    `#app-control #${safeId} #${channel.replace("_", "-")} #auto-onboarded`,
    "",
    "返回总纲：[[应用无头操控总纲]]",
    ...(l0Lines.length > 0 ? ["", "## 0. L0 合规高速直连通道（零鼠标优先）", ...l0Lines] : []),
    "",
    "## 1. 应用画像（初始化试运行探测）",
    `- **应用标识**：\`${safeId}\``,
    `- **实测进程提示**：\`${input.processHint}\``,
    `- **窗口标题**：\`${input.windowTitle || input.displayName}\``,
    `- **启动方式（launchTarget）**：\`${input.launchTarget || "待配置"}\``,
    `- **推荐感知通道**：\`${channel}\``,
    `- **标准舞台画幅**：默认 \`${DEFAULT_STAGE_CONFIG.targetWidth}×${DEFAULT_STAGE_CONFIG.targetHeight}\`（所有坐标均以窗口左上角为 (0,0)、右下角为 (1,1) 的归一化相对坐标记录）`,
    "",
    "## 2. 初始肌肉记忆（归一化相对坐标表）",
    "| 功能区 / 控件 | 归一化坐标 (rx, ry) | 说明 | 推荐交互方式 |",
    "|---|---|---|---|",
    "| 主内容区 | (0.500, 0.500) | 窗口核心视图区（可在实机使用中由专员或画面批注持续补充） | 只读观测 / 滚轮浏览 |",
    "",
    "## 3. 应用功能表（待运行时持续补充）",
    "- **只读感知**：读取当前窗口内容摘要、状态栏与核心列表信息。",
    "- **受控交互**：执行写操作前核对当前窗口标题与选中焦点，存在外部副作用时主动请示确认。",
    "",
    "## 4. 安全红线与守门建议",
    "- 禁止未经确认的删除数据、支付/转账、修改账号安全设置或退出登录。",
    "- 非白名单目标的外部发送/提交操作必须返回 `needs_confirmation` 请示用户。",
    "",
    "## 5. 原始 UIA 探测摘录",
    "```text",
    uiaExcerpt,
    "```",
  ].join("\n");
}

export interface SpecialistOnboardingService {
  probeLaunch(input: AppSpecialistProbeInput): Promise<AppSpecialistProbeResult>;
  bootstrapManual(input: AppSpecialistBootstrapManualInput): Promise<AppSpecialistBootstrapManualResult>;
}

export function createSpecialistOnboardingService(deps: {
  stageManager: VirtualStageManager;
  vault: VaultPort;
  agentDir: string;
  modelService?: CalciteModelService;
  resolveCuaServer: () => McpServerDescriptor | undefined;
  listMcpServers?: () => McpServerDescriptor[];
  appGateway: ControlledAppGateway;
  getWorkspaceDir: () => string;
}): SpecialistOnboardingService {
  /** 尝试通过 cua-driver 对目标窗口做一次只读 UIA 探测（超时短、失败无害）。 */
  const probeUiaQuick = async (
    pid?: number,
    hwnd?: number,
    processHint?: string,
  ): Promise<{ nodeCount: number; summary: string } | null> => {
    const cuaServer = deps.resolveCuaServer();
    if (!cuaServer || !pid || !hwnd) return null;
    const agentId = `onboard-uia:${Date.now()}`;
    let connected: Awaited<ReturnType<typeof connectMcpTools>> | undefined;
    try {
      connected = await connectMcpTools([cuaServer], {
        cwd: deps.getWorkspaceDir(),
        appGateway: deps.appGateway,
        agentId,
        timeoutMs: 10_000,
      });
      const getStateTool = connected.tools.find((t) => t.name.endsWith("__get_window_state"));
      if (!getStateTool) return null;
      const res = await getStateTool.execute(
        `onboard_uia_${Date.now()}`,
        {
          pid,
          window_id: hwnd,
          include_accessibility_tree: true,
          include_screenshot: false,
          max_elements: 120,
          timeout_ms: 2500,
        } as never,
        undefined,
        undefined,
        {} as never,
      );
      const text = extractTextFromMcpResult(res as never);
      if (!text) return null;
      return {
        nodeCount: countUiaActionableNodes(text),
        summary: text.slice(0, 2400),
      };
    } catch {
      return null;
    } finally {
      deps.appGateway.releaseAllForAgent(agentId);
      await connected?.dispose().catch(() => {});
    }
  };

  return {
    async probeLaunch(input: AppSpecialistProbeInput): Promise<AppSpecialistProbeResult> {
      const stageProbe = await deps.stageManager.probeAndStageLaunch(input);
      if (!stageProbe.ok) {
        return {
          ok: false,
          launchTarget: input.launchTarget,
          launchedNewProcess: stageProbe.launchedNewProcess,
          recommendedChannel: "auto",
          detail: stageProbe.detail,
          ...(stageProbe.error ? { error: stageProbe.error } : {}),
        };
      }

      const [uia, discoveredUrlSchemes] = await Promise.all([
        probeUiaQuick(stageProbe.pid, stageProbe.hwnd, stageProbe.processName),
        deps.stageManager
          .discoverUrlSchemesForApp(stageProbe.processName || input.processHint || "", input.launchTarget)
          .catch(() => [] as string[]),
      ]);

      // 自动匹配已启用的非 cua-driver MCP Server（如 figma / gmail / gdrive / notion 等）
      const mcpCandidates = (deps.listMcpServers?.() ?? []).filter(
        (s) => s.enabled && !/^cua[-_]?driver$/i.test(s.id) && !/^cua[-_]?driver$/i.test(s.name),
      );
      const matchHay = [input.appId, input.displayName, stageProbe.processName, stageProbe.windowTitle]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      const matchedMcpServerIds = mcpCandidates
        .filter((s) => {
          const idLow = s.id.toLowerCase();
          const nameLow = s.name.toLowerCase();
          return (idLow.length >= 3 && matchHay.includes(idLow)) || (nameLow.length >= 3 && matchHay.includes(nameLow));
        })
        .map((s) => s.id);

      const uiaNodeCount = uia?.nodeCount;
      let recommendedChannel: AppSpecialistChannelPref = "auto";
      if (matchedMcpServerIds.length > 0) {
        recommendedChannel = "l0_protocol";
      } else if (typeof uiaNodeCount === "number") {
        if (uiaNodeCount >= 18) recommendedChannel = "l1_uia";
        else if (uiaNodeCount <= 4) recommendedChannel = "l2_vision";
        else recommendedChannel = "auto";
      }

      const l0NoteParts: string[] = [];
      if (matchedMcpServerIds.length > 0) l0NoteParts.push(`匹配 MCP: ${matchedMcpServerIds.join(", ")}`);
      if (discoveredUrlSchemes.length > 0) {
        l0NoteParts.push(`探测到 URL Scheme: ${discoveredUrlSchemes.map((s) => `${s}://`).join(", ")}`);
      }

      return {
        ok: true,
        launchTarget: input.launchTarget,
        launchedNewProcess: stageProbe.launchedNewProcess,
        ...(stageProbe.processName ? { processName: stageProbe.processName } : {}),
        ...(stageProbe.pid !== undefined ? { pid: stageProbe.pid } : {}),
        ...(stageProbe.hwnd !== undefined ? { hwnd: stageProbe.hwnd } : {}),
        ...(stageProbe.windowTitle ? { windowTitle: stageProbe.windowTitle } : {}),
        ...(stageProbe.staged ? { staged: stageProbe.staged } : {}),
        recommendedChannel,
        ...(uiaNodeCount !== undefined ? { uiaNodeCount } : {}),
        ...(uia?.summary ? { uiaSummary: uia.summary } : {}),
        ...(discoveredUrlSchemes.length > 0 ? { discoveredUrlSchemes } : {}),
        ...(matchedMcpServerIds.length > 0 ? { matchedMcpServerIds } : {}),
        ...(stageProbe.imageDataUrl ? { imageDataUrl: stageProbe.imageDataUrl } : {}),
        detail: `${stageProbe.detail}${
          uiaNodeCount !== undefined
            ? ` UIA 探测到 ${uiaNodeCount} 个可交互节点，推荐通道：${recommendedChannel}。`
            : ` 推荐通道：${recommendedChannel}。`
        }${l0NoteParts.length > 0 ? ` [L0 快车道：${l0NoteParts.join("；")}]` : ""}`,
      };
    },

    async bootstrapManual(input: AppSpecialistBootstrapManualInput): Promise<AppSpecialistBootstrapManualResult> {
      const appId = sanitizeSpecialistAppId(input.appId || input.processHint || input.displayName);
      const displayName = input.displayName.trim() || `${appId} 专员`;
      const processHint = input.processHint.trim() || appId;
      const channel: AppSpecialistChannelPref = input.preferredChannel ?? "auto";
      const manualVaultPath = sanitizeManualFilename(displayName, appId);

      const tempProfile: AppSpecialistProfile = {
        appId,
        displayName,
        displayNameEn: displayName,
        processHint,
        ...(input.launchTarget ? { launchTarget: input.launchTarget } : {}),
        preferredChannel: channel,
        backend: "host_cua",
        concurrency: 1,
        enabled: true,
        safetyPolicy: {
          mode: "autonomous_guarded",
          allowedTargets: [],
          forbiddenActions: [],
          customGuidance: "",
        },
        stage: { ...DEFAULT_STAGE_CONFIG },
        updatedAt: Date.now(),
      };

      // 确保拿到一张最新 1:1 高清首帧
      let latestImageUrl = input.imageDataUrl;
      let latestTitle = input.windowTitle;
      if (!latestImageUrl) {
        const cap = await deps.stageManager.captureWindow(tempProfile);
        if (cap.ok && cap.imageDataUrl) {
          latestImageUrl = cap.imageDataUrl;
          latestTitle = cap.title || latestTitle;
        }
      }

      // 安全默认：未显式开启时默认纯只读 1:1 视觉 + UIA 测绘（零点击零副作用，防止隐私/通讯类软件误触）
      const allowSafeExplore = input.allowSafeExplore === true;
      const modelRes = deps.modelService?.resolveModelForNode({}, "node");

      if (!deps.modelService || !modelRes?.ok) {
        const fallbackMd = buildFallbackManual(
          { ...input, appId, displayName, processHint, windowTitle: latestTitle },
          channel,
        );
        deps.vault.write({
          path: manualVaultPath,
          content: fallbackMd,
          format: "md",
          tier: "active",
          updatedBy: "specialist_onboarding",
          summary: `${displayName} 初始控制手册（基线模板）`,
        });
        return {
          ok: true,
          appId,
          manualVaultPath,
          manualMarkdown: fallbackMd,
          recommendedChannel: channel,
          suggestedAllowedTargets: [],
          suggestedForbiddenActions: ["支付", "转账", "删除重要数据", "退出登录"],
          suggestedGuidance: `操作「${displayName}」前先核对窗口标题与内容，存在外部副作用且未获确认时主动返回 needs_confirmation。`,
          muscleMemoryCount: 1,
          usedAi: false,
          detail: `当前未配置可用模型，已生成基线控制手册并沉淀至 ${manualVaultPath}。`,
        };
      }

      let navClicksUsed = 0;
      const MAX_SAFE_NAV_CLICKS = 4;

      const onboardingTools: ToolDefinition[] = [
        {
          name: "stage_inspect_screen",
          label: "捕获目标应用当前 1:1 高清画面",
          description:
            "静默捕获目标应用当前窗口的 1:1 原生高清 PNG 画面（窗口归一化坐标系：左上角 0,0，右下角 1,1），用于分析界面分区与按钮相对坐标。",
          parameters: Type.Object({}),
          execute: async () => {
            const cap = await deps.stageManager.captureWindow(tempProfile);
            if (cap.ok && cap.imageDataUrl) {
              latestImageUrl = cap.imageDataUrl;
              latestTitle = cap.title || latestTitle;
            }
            const parsed = parseDataUrl(cap.imageDataUrl || latestImageUrl);
            const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
              {
                type: "text",
                text: JSON.stringify({
                  ok: cap.ok,
                  title: cap.title || latestTitle,
                  width: cap.width,
                  height: cap.height,
                  detail: cap.detail,
                }),
              },
            ];
            if (parsed) {
              content.push({ type: "image", data: parsed.data, mimeType: parsed.mimeType });
            }
            return { content, details: {} };
          },
        },
      ];

      if (allowSafeExplore) {
        onboardingTools.push({
          name: "stage_safe_nav_click",
          label: "安全点击一级只读导航区遍历功能",
          description:
            "仅限点击左侧/顶部明显的一级只读导航图标或标签页（如“发现”“歌单”“项目”“收藏”等）以观察其子页面功能布局，最多允许调用 4 次。严禁点击发送、删除、付款、退出登录、关闭或任何会修改外部状态的按钮。",
          parameters: Type.Object({
            rx: Type.Number({ minimum: 0.01, maximum: 0.99, description: "归一化相对 X 坐标 [0, 1]" }),
            ry: Type.Number({ minimum: 0.01, maximum: 0.99, description: "归一化相对 Y 坐标 [0, 1]" }),
            reason: Type.String({ description: "说明要观察哪个安全导航区域" }),
          }),
          execute: async (_id, rawParams) => {
            const p = (rawParams ?? {}) as { rx?: number; ry?: number; reason?: string };
            const reasonStr = String(p.reason ?? "");
            if (
              /(发送|删除|清空|卸载|退出登录|注销|支付|转账|付款|提交|确认订单|关闭窗口|send|delete|remove|clear|pay|transfer|logout|sign\s*out|submit|uninstall)/i.test(
                reasonStr,
              )
            ) {
              return {
                content: [
                  {
                    type: "text",
                    text: `安全闸门已拦截：建档遍历阶段禁止执行含副作用的操作（${reasonStr}）。请仅观察只读界面并直接输出控制手册。`,
                  },
                ],
                details: {},
              };
            }
            if (navClicksUsed >= MAX_SAFE_NAV_CLICKS) {
              return {
                content: [{ type: "text", text: `已达到安全遍历上限（${MAX_SAFE_NAV_CLICKS} 次），请基于已有观测直接输出控制手册。` }],
                details: {},
              };
            }
            navClicksUsed += 1;
            const clickRes = await deps.stageManager.interactWindow(tempProfile, {
              kind: "click",
              rx: Number(p.rx ?? 0.5),
              ry: Number(p.ry ?? 0.5),
            });
            await new Promise((r) => setTimeout(r, 450));
            const cap = await deps.stageManager.captureWindow(tempProfile);
            if (cap.ok && cap.imageDataUrl) {
              latestImageUrl = cap.imageDataUrl;
              latestTitle = cap.title || latestTitle;
            }
            const parsed = parseDataUrl(cap.imageDataUrl || latestImageUrl);
            const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
              {
                type: "text",
                text: JSON.stringify({
                  clickOk: clickRes.ok,
                  remainingSafeClicks: MAX_SAFE_NAV_CLICKS - navClicksUsed,
                  reason: p.reason,
                  windowTitle: cap.title || latestTitle,
                }),
              },
            ];
            if (parsed) {
              content.push({ type: "image", data: parsed.data, mimeType: parsed.mimeType });
            }
            return { content, details: {} };
          },
        });
      }

      const systemPrompt = [
        "你是「方解石 · 应用控制专员建档工程师」。你的任务是为一款任意 Windows 桌面应用完成「初始化功能遍历、初始肌肉记忆测绘、应用功能表整理」并沉淀为标准 Markdown 控制手册。",
        "",
        "## 工作流程",
        "1. 第一步先调用 `stage_inspect_screen` 查看应用当前 1:1 高清界面。",
        allowSafeExplore
          ? "2. 若界面存在清晰的左侧/顶部一级导航栏，可调用 `stage_safe_nav_click`（最多 2~3 次，严禁点击发送/删除/支付/退出/关闭/提交等写按钮）安全切换查看主要功能页，记录每个核心区域和功能控件的归一化相对坐标 `(rx, ry)`（范围 0.00~1.00，精确到 2~3 位小数）。"
          : "2. 当前为纯静态分析模式，请仅基于 `stage_inspect_screen` 画面与 UIA 摘要完成测绘，不要执行点击。",
        "3. 最后直接输出完整的 Markdown 控制手册，并在最末尾追加一个 ```json ... ``` 元数据块。",
        "",
        "## Markdown 手册必须包含以下章节",
        `- 标题：\`# ${displayName}（${processHint}）无头控制手册\``,
        `- 标签行与返回链接：\`返回总纲：[[应用无头操控总纲]]\``,
        "- `## 1. 应用画像（实机试运行探测）`（启动方式、进程名、窗口标题、推荐感知通道与理由）",
        "- `## 2. 初始肌肉记忆（固定画幅归一化相对坐标表）`（Markdown 表格，列出至少 5~12 个关键功能区/控件的 `(rx, ry)` 坐标、功能说明与交互方式）",
        "- `## 3. 应用功能表`（按只读感知能力、受控写交互能力分类整理）",
        "- `## 4. 安全红线与操作守则`（列出潜在高危区域、推荐白名单与二次确认边界）",
        "",
        "## 末尾 JSON 块格式（严格合法 JSON）",
        "```json",
        '{',
        '  "recommendedChannel": "l1_uia | l2_vision | auto",',
        '  "suggestedAllowedTargets": ["低风险只读区域或安全测试目标"],',
        '  "suggestedForbiddenActions": ["支付", "删除数据", "退出登录"],',
        '  "suggestedGuidance": "给该专员的一段简洁中文自然语言守门行为准则",',
        '  "muscleMemoryCount": 8',
        '}',
        "```",
      ].join("\n");

      let assistantText = "";
      let usedAi = false;
      try {
        const cwd = deps.getWorkspaceDir();
        const { session } = await createAgentSession({
          cwd,
          agentDir: deps.agentDir,
          modelRuntime: deps.modelService.getRuntime(),
          model: modelRes.model,
          thinkingLevel: "off",
          noTools: "builtin",
          tools: onboardingTools.map((t) => t.name),
          customTools: onboardingTools,
          resourceLoader: buildStaticResourceLoader(systemPrompt),
          sessionManager: SessionManager.inMemory(cwd),
        });
        let finalText = "";
        const unsub = session.subscribe((ev: unknown) => {
          const e = ev as Record<string, unknown>;
          if (e.type === "message_end") {
            const msg = e.message as Record<string, unknown> | undefined;
            if (msg?.role === "assistant") {
              const content = msg.content;
              if (Array.isArray(content)) {
                const parts = content
                  .filter((c): c is { type: string; text?: string } => Boolean(c && typeof c === "object"))
                  .filter((c) => c.type === "text" && typeof c.text === "string")
                  .map((c) => c.text!);
                if (parts.length > 0) finalText = parts.join("\n").trim();
              } else if (typeof content === "string" && content.trim()) {
                finalText = content.trim();
              }
            }
          }
        });
        const userPrompt = [
          `请为以下应用完成初始化功能测绘并生成控制手册：`,
          `- 专员名称：${displayName}`,
          `- 唯一标识 (appId)：${appId}`,
          `- 实测进程提示：${processHint}`,
          `- 窗口标题：${latestTitle || displayName}`,
          `- 启动方式 (launchTarget)：${input.launchTarget || "未填写"}`,
          `- 当前初判通道：${channel}`,
          ...(input.matchedMcpServerIds && input.matchedMcpServerIds.length > 0
            ? [`- 已匹配 L0 MCP Server：${input.matchedMcpServerIds.join(", ")}`]
            : []),
          ...(input.discoveredUrlSchemes && input.discoveredUrlSchemes.length > 0
            ? [`- 已发现 L0 URL Scheme：${input.discoveredUrlSchemes.map((s) => `${s}://`).join(", ")}`]
            : []),
          input.uiaSummary
            ? `\n已探测到的 UIA 树摘录（前 1800 字符）：\n\`\`\`text\n${input.uiaSummary.slice(0, 1800)}\n\`\`\``
            : "\n（UIA 树为空或未启用，请重点基于 `stage_inspect_screen` 图像识别功能区和归一化坐标）",
          `\n请立即调用 \`stage_inspect_screen\` 开始观测并生成手册。`,
        ].join("\n");

        try {
          await session.prompt(userPrompt);
          assistantText = finalText;
          usedAi = assistantText.trim().length > 80;
        } finally {
          unsub();
          session.dispose();
        }
      } catch (err) {
        assistantText = "";
        usedAi = false;
        const fallbackMd = buildFallbackManual(
          { ...input, appId, displayName, processHint, windowTitle: latestTitle },
          channel,
        );
        deps.vault.write({
          path: manualVaultPath,
          content: fallbackMd,
          format: "md",
          tier: "active",
          updatedBy: "specialist_onboarding",
          summary: `${displayName} 初始控制手册（AI 遍历降级模板）`,
        });
        return {
          ok: true,
          appId,
          manualVaultPath,
          manualMarkdown: fallbackMd,
          recommendedChannel: channel,
          suggestedAllowedTargets: [],
          suggestedForbiddenActions: ["支付", "转账", "删除重要数据", "退出登录"],
          suggestedGuidance: `操作「${displayName}」前先核对窗口标题与内容，存在外部副作用且未获确认时主动返回 needs_confirmation。`,
          muscleMemoryCount: 1,
          usedAi: false,
          detail: `AI 遍历执行遇到异常（${err instanceof Error ? err.message : String(err)}），已自动回落生成基线控制手册并保存至 ${manualVaultPath}。`,
        };
      }

      const parsed = usedAi
        ? parseManualAndMeta(assistantText)
        : {
            markdown: buildFallbackManual(
              { ...input, appId, displayName, processHint, windowTitle: latestTitle },
              channel,
            ),
            recommendedChannel: channel,
            suggestedAllowedTargets: [],
            suggestedForbiddenActions: ["支付", "转账", "删除重要数据", "退出登录"],
            suggestedGuidance: `操作「${displayName}」前先核对窗口标题与内容，存在外部副作用且未获确认时主动返回 needs_confirmation。`,
            muscleMemoryCount: 1,
          };

      deps.vault.write({
        path: manualVaultPath,
        content: parsed.markdown,
        format: "md",
        tier: "active",
        updatedBy: "specialist_onboarding",
        summary: `${displayName} 初始肌肉记忆与应用功能控制手册`,
      });

      return {
        ok: true,
        appId,
        manualVaultPath,
        manualMarkdown: parsed.markdown,
        recommendedChannel: parsed.recommendedChannel ?? channel,
        suggestedAllowedTargets: parsed.suggestedAllowedTargets ?? [],
        suggestedForbiddenActions: parsed.suggestedForbiddenActions ?? ["支付", "转账", "删除重要数据", "退出登录"],
        suggestedGuidance:
          parsed.suggestedGuidance ??
          `操作「${displayName}」前先核对窗口标题与内容，存在外部副作用且未获确认时主动返回 needs_confirmation。`,
        muscleMemoryCount: parsed.muscleMemoryCount ?? 0,
        usedAi,
        detail: usedAi
          ? `已完成 AI 功能遍历（安全导航 ${navClicksUsed} 次），提炼 ${parsed.muscleMemoryCount ?? 0} 条初始肌肉记忆并沉淀至知识库「${manualVaultPath}」。`
          : `已生成控制手册并沉淀至知识库「${manualVaultPath}」。`,
      };
    },
  };
}
