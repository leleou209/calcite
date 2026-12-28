/**
 * @calcite/node-agent/app-specialist —— 画布「应用专员服务节点」专用执行器（AppSpecialistNodeExecutor）。
 *
 * 当工作流画布上放置了某个独一应用专员服务节点（例如「微信专员」卡），
 * 该节点在运行期不会新起一套互相抢占窗口的桌面执行器，而是把上游输入直接作为结构化工单
 * 派发至全局 `AppSpecialistPort`，与右侧 AI 助手 / 业务节点的 `app_specialist_dispatch`
 * 共享同一套独一专员优先级队列、自主安全守门与现场状态接力。
 */
import type {
  AppSpecialistPort,
  CompiledNodePlan,
  NodeExecutorV2,
  NodeRequestV2,
  NodeResultV2,
} from "@calcite/contract";

export class AppSpecialistNodeExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly port?: AppSpecialistPort;

  constructor(node: CompiledNodePlan, port?: AppSpecialistPort) {
    this.node = node;
    this.nodeUid = node.uid;
    this.port = port;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    if (req.signal?.aborted) {
      return { content: "", error: "aborted" };
    }
    const cfg = this.node.config.appSpecialist;
    if (!cfg || !cfg.appId?.trim()) {
      return {
        content: "",
        error: "应用专员服务节点未绑定有效的 appId，请在右侧检查器中选择对应专员。",
      };
    }
    if (!this.port) {
      return {
        content: "",
        error: "当前运行时未挂载应用专员服务（AppSpecialistPort）。",
      };
    }

    const portText = (req.portInputs?.in ?? [])
      .map((p) => String(p.content ?? "").trim())
      .filter(Boolean)
      .join("\n\n");
    const taskText = String(req.input ?? "").trim() || portText;
    if (!taskText) {
      return {
        content: "",
        error: `应用专员节点「${this.node.config.label || this.node.uid}」未收到上游工单任务文本（禁止使用默认说明回退派单）。`,
      };
    }

    let ticket: Awaited<ReturnType<AppSpecialistPort["dispatch"]>>;
    try {
      ticket = await this.port.dispatch(
        {
          appId: cfg.appId.trim(),
          callerId: `canvas_node:${this.node.uid}`,
          task: taskText,
          mode: cfg.defaultMode ?? "read",
          priority: cfg.priority ?? "normal",
          ...(cfg.targetHint?.trim() ? { targetHint: cfg.targetHint.trim() } : {}),
        },
        req.signal,
      );
    } catch (err) {
      return {
        content: "",
        error: `应用专员派单异常：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const lines: string[] = [
      `### 应用专员回执（${ticket.appId} · ${ticket.ticketId}）`,
      `- 裁决：\`${ticket.verdict ?? ticket.status}\``,
      `- 摘要：${ticket.summary ?? "（无摘要）"}`,
    ];
    if (ticket.reasoning) {
      lines.push(`- 依据：${ticket.reasoning}`);
    }
    if (ticket.proposedAction) {
      lines.push(`- 拟执行动作（待确认）：${ticket.proposedAction}`);
    }
    if (ticket.evidence?.windowTitle || ticket.evidence?.channel) {
      lines.push(
        `- 通道与现场：${ticket.evidence.channel ?? "auto"}${ticket.evidence.windowTitle ? ` · 窗口「${ticket.evidence.windowTitle}」` : ""}`,
      );
    }
    const formatted = lines.join("\n");

    const cost =
      ticket.costUsd !== undefined
        ? {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            estimatedUsd: ticket.costUsd,
            durationMs: ticket.durationMs ?? 0,
            model: `specialist:${ticket.appId}`,
          }
        : undefined;

    if (ticket.verdict === "executed") {
      return {
        content: formatted,
        verdict: "PASS",
        route: "pass",
        ...(cost ? { cost } : {}),
      };
    }

    if (ticket.verdict === "needs_confirmation") {
      return {
        content: formatted,
        verdict: "REJECT",
        route: "needs_confirmation",
        reason: ticket.reasoning || ticket.proposedAction || "专员判定需人工确认后放行",
        ...(cost ? { cost } : {}),
      };
    }

    return {
      content: formatted,
      verdict: "REJECT",
      route: ticket.verdict === "refused" ? "refused" : "failed",
      error: ticket.error || ticket.reasoning || ticket.summary || `专员裁决：${ticket.verdict ?? ticket.status}`,
      ...(cost ? { cost } : {}),
    };
  }

  async reset(): Promise<void> {}
  refresh(): void {}
  dispose(): void {}
}
