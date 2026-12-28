/**
 * @calcite/node-agent —— System One 神经门控路由执行器（DecisionGateExecutor）。
 *
 * 当 judge/router 节点开启 `decisionGate.enabled` 时：
 * - 优先调用 `CalciteDecisionService`（Google `gemini-decision-1` / OpenRouter `Jev` / Ollama `clef-flash`），
 *   单次前向返回全部候选分支的校准概率与多路激活列表（零输出 Token、亚秒级、无 JSON 幻觉）；
 * - 若宿主机尚未配置任何 System One 决策模型凭据（或 provider === "llm_fallback"），
 *   自动平滑回退到常规 `PiNodeExecutorV2`（生成式 `judge_decision`），保证 100% 向后兼容。
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CompiledNodePlan,
  MediaAttachment,
  NodeExecutorV2,
  NodeRequestV2,
  NodeResultV2,
} from "@calcite/contract";
import type { CalciteDecisionService, DecisionInputBlock } from "./decision-model.ts";

export interface DecisionGateExecutorOptions {
  decisionService?: CalciteDecisionService;
  /** 当未配置 System One 决策模型凭据时，平滑回退到常规 LLM 执行器。 */
  createFallbackExecutor: () => NodeExecutorV2;
}

function resolveAttachmentLocalPath(att: MediaAttachment, cwd: string): string | null {
  const rawUri = typeof att.uri === "string" ? att.uri.trim() : "";
  if (!rawUri) return null;
  if (rawUri.startsWith("file://")) {
    try {
      return fileURLToPath(rawUri);
    } catch {
      return null;
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUri) || rawUri.startsWith("data:")) {
    return null;
  }
  return isAbsolute(rawUri) ? rawUri : resolve(cwd, rawUri);
}

function buildMultimodalDecisionInput(req: NodeRequestV2): string | DecisionInputBlock[] {
  const images = (req.attachments ?? [])
    .filter((a) => a.kind === "image")
    .map((a) => ({ attachment: a, localPath: resolveAttachmentLocalPath(a, req.cwd) }))
    .filter((item): item is { attachment: MediaAttachment; localPath: string } =>
      Boolean(item.localPath && existsSync(item.localPath)),
    );
  if (images.length === 0) {
    return req.input?.trim() || "(empty input)";
  }
  const blocks: DecisionInputBlock[] = [];
  if (req.input?.trim()) {
    blocks.push({ type: "text", text: req.input.trim() });
  }
  for (const { attachment: img, localPath } of images.slice(0, 4)) {
    try {
      const buf = readFileSync(localPath);
      if (buf.length > 0 && buf.length <= 12 * 1024 * 1024) {
        blocks.push({
          type: "image",
          data: buf.toString("base64"),
          mime_type: img.mimeType || "image/png",
        });
      }
    } catch {
      /* 忽略不可读附件 */
    }
  }
  return blocks.length > 0 ? blocks : req.input?.trim() || "(empty input)";
}

export class DecisionGateExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly decisionService?: CalciteDecisionService;
  private readonly createFallbackExecutor: () => NodeExecutorV2;
  private fallbackExec: NodeExecutorV2 | null = null;

  constructor(node: CompiledNodePlan, opts: DecisionGateExecutorOptions) {
    this.nodeUid = node.uid;
    this.node = node;
    this.decisionService = opts.decisionService;
    this.createFallbackExecutor = opts.createFallbackExecutor;
  }

  private getFallback(): NodeExecutorV2 {
    if (!this.fallbackExec) {
      this.fallbackExec = this.createFallbackExecutor();
    }
    return this.fallbackExec;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    const cfg = this.node.config.decisionGate;
    if (!cfg?.enabled || cfg.provider === "llm_fallback" || !this.decisionService) {
      return this.getFallback().execute(req);
    }

    // 候选路由：只要画布上已连出真实 conditionalOutgoing 边，就以真实连线为准（避免 builtin:router 默认的 ["pass","fail"] 污染候选项）；
    // 仅在尚未连出条件边时，才回退使用 outputContract.routes 声明。
    const wiredRoutes = Object.keys(this.node.conditionalOutgoing ?? {}).filter((r) => r && r !== "*");
    const declaredRoutes = (this.node.config.outputContract?.routes ?? []).filter((r) => r && r !== "*");
    const candidateRoutes = wiredRoutes.length > 0 ? wiredRoutes : declaredRoutes;

    // 自动融合：下游目标节点自动推导的标题/人设（outgoingRouteHints） + 用户手工填写的 branchCriteria（手工优先）
    const mergedCriteria: Record<string, string> = {
      ...(this.node.outgoingRouteHints ?? {}),
      ...(cfg.branchCriteria ?? {}),
    };
    const evalRes = await this.decisionService.evaluateRouterGate({
      input: buildMultimodalDecisionInput(req),
      routes: candidateRoutes,
      config: { ...cfg, branchCriteria: mergedCriteria },
      ...(this.node.config.persona ? { nodePersona: this.node.config.persona } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
    });

    if (!evalRes.ok) {
      // 未配置决策模型 key 时自动平滑回退到常规 LLM 路由，不中断用户工作流
      if (evalRes.usedFallbackToLlm) {
        return this.getFallback().execute(req);
      }
      return {
        content: req.input,
        verdict: "REJECT",
        route: cfg.fallbackRoute?.trim() || "*",
        routes: [cfg.fallbackRoute?.trim() || "*"],
        routeScores: evalRes.routeScores,
        decisionConfidence: 0,
        reason: evalRes.reason,
        error: evalRes.error ?? "decision_gate_failed",
      };
    }

    const passthroughAttachments =
      req.attachments && req.attachments.length > 0 ? { attachments: req.attachments } : {};
    const passthroughBundles =
      req.bundleItems && req.bundleItems.length > 0 ? { bundleItems: req.bundleItems } : {};

    return {
      // 原样透传上游任务载荷（含附件与打包项）给被唤醒的下游专家，决策依据与概率分布记入 reason / routeScores
      content: req.input,
      ...passthroughAttachments,
      ...passthroughBundles,
      verdict: "PASS",
      route: evalRes.primaryRoute,
      routes: evalRes.activatedRoutes,
      routeScores: evalRes.routeScores,
      decisionConfidence: evalRes.confidence,
      reason: evalRes.reason,
      cost: {
        inputTokens: evalRes.inputTokens,
        outputTokens: 0,
        cacheReadTokens: 0,
        estimatedUsd: Number(((evalRes.inputTokens / 1_000_000) * 0.05).toFixed(6)),
        durationMs: evalRes.latencyMs,
        model: evalRes.model ?? "gemini-decision-1",
      },
    };
  }

  async reset(): Promise<void> {
    await this.fallbackExec?.reset();
  }

  refresh(): void {
    this.fallbackExec?.refresh();
  }

  dispose(): void {
    this.fallbackExec?.dispose();
    this.fallbackExec = null;
  }
}
