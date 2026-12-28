/**
 * AI 助手节点的运行时投影：不创建独立 Pi worker，而是把本轮输入发送到
 * 节点所绑定的侧边栏助手会话，并把会话回复作为节点输出。
 *
 * 这样节点卡片上的「打开会话」与图运行使用的是同一条 thread，避免
 * 助手节点退化成另一个没有侧边栏记忆的普通 prompt 节点。
 */
import type {
  CompiledNodePlan,
  ExecutorCreateContextV2,
  NodeExecutorV2,
  NodeRequestV2,
  NodeResultV2,
} from "@calcite/contract";
import type { AssistantService, AssistantStreamEvent } from "@calcite/copilot";
import { buildAuthorityPrompt } from "@calcite/node-agent";

export class AssistantNodeExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly ctx: ExecutorCreateContextV2;
  private readonly service: AssistantService;
  private readonly threadId: string;
  private readonly proxyMode: "listener" | "controller" | undefined;
  private lastTurnId: string | undefined;

  constructor(node: CompiledNodePlan, ctx: ExecutorCreateContextV2, service: AssistantService) {
    this.node = node;
    this.nodeUid = node.uid;
    this.ctx = ctx;
    this.service = service;
    this.threadId = String(
      node.config.authority?.threadId?.trim() || node.config.assistantProxy?.threadId?.trim() || "",
    ).trim();
    this.proxyMode = node.config.assistantProxy?.mode;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    if (req.signal?.aborted) {
      return { content: "", error: "aborted" };
    }
    const input = String(req.input ?? "").trim();
    if (!input) {
      return {
        content: this.threadId
          ? `${this.proxyMode ? "AI 助手代理节点" : "AI 助手会话投影"}：本轮无上游输入，已跳过自动发送。请打开绑定会话 ${this.threadId} 下达指令。`
          : "AI 助手为会话投影节点：尚未绑定侧边栏会话，本轮无上游输入，已跳过执行。",
      };
    }
    if (!this.threadId) {
      return {
        content: "",
        error: "assistant_thread_unbound：请在节点属性中绑定侧边栏会话 Thread ID",
      };
    }
    let threadGraphId = this.ctx.graphId;
    let thread = this.service.getThread(threadGraphId, this.threadId);
    if (!thread && typeof this.service.resolveThreadGraphId === "function") {
      // 芯片子运行 ctx.graphId 是 inlineGraph.id，会话通常绑定在根图；按 threadId 回退解析。
      const resolved = this.service.resolveThreadGraphId(this.threadId, threadGraphId);
      if (resolved) {
        threadGraphId = resolved;
        thread = this.service.getThread(resolved, this.threadId);
      }
    }
    if (!thread) {
      return {
        content: "",
        error: `assistant_thread_not_found：${this.threadId}`,
      };
    }
    const hooks = req.hooks ?? this.ctx.hooks;
    // 助手根节点参与治理：仅非代理节点可建立治理绑定；代理节点只投影会话，绝不获得治理/写图权限。
    // 绑定失败必须 fail-closed：绝不静默退回旧写工具。
    if (!this.proxyMode && typeof this.service.ensureGovernance === "function") {
      try {
        const bound = await this.service.ensureGovernance(
          this.threadId,
          threadGraphId,
          this.ctx.branchId,
        );
        if (!bound) {
          return {
            content: "",
            error: `governance_bind_failed：助手会话 ${this.threadId} 未能建立治理绑定，已拒绝执行（fail-closed）`,
          };
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: "",
          error: `governance_bind_failed：助手会话 ${this.threadId} 建立治理绑定失败：${message}（fail-closed）`,
        };
      }
    }
    const emit = (event: AssistantStreamEvent): void => {
      if (event.type === "assistant_turn_start") {
        this.lastTurnId = String(event.turnId ?? "");
        return;
      }
      if (event.type === "assistant_text_delta") {
        hooks?.onStreamDelta?.({
          nodeUid: this.nodeUid,
          entry: req.entry,
          channel: "text",
          delta: String(event.delta ?? ""),
          elapsedMs: 0,
        });
        return;
      }
      if (event.type === "assistant_thinking_delta") {
        hooks?.onStreamDelta?.({
          nodeUid: this.nodeUid,
          entry: req.entry,
          channel: "thinking",
          delta: String(event.delta ?? ""),
          elapsedMs: 0,
        });
        return;
      }
      if (event.type === "assistant_tool_start") {
        hooks?.onToolStart?.({
          nodeUid: this.nodeUid,
          entry: req.entry,
          traceId: String(event.callId ?? ""),
          toolName: String(event.tool ?? "tool"),
          argsSummary: String(event.argsSummary ?? ""),
          startedAt: Date.now(),
        });
        return;
      }
      if (event.type === "assistant_tool_end") {
        hooks?.onToolFinish?.({
          nodeUid: this.nodeUid,
          entry: req.entry,
          traceId: String(event.callId ?? ""),
          toolName: String(event.tool ?? "tool"),
          isError: event.isError === true,
          durationMs: 0,
          resultPreview: String(event.summary ?? ""),
        });
      }
    };

    try {
      const content =
        this.proxyMode === "listener"
          ? `[芯片监听器事件]\n${input}\n\n请以 AI 助手全局视角处理该事件，并给出可回传芯片的结果。`
          : this.proxyMode === "controller"
            ? `[芯片控制器请求]\n${input}\n\n请以 AI 助手全局视角给出控制决策，供芯片下游执行。`
            : input;
      // 侧边栏助手默认不知道自己是图内治理节点；把节点 authority/skills 注入系统提示，
      // 让“独一、不能进芯片、LCA、只有助手能创建芯片”等约束真正进入运行时。
      const governance = this.proxyMode
        ? [
            `你是芯片内 AI ${this.proxyMode === "listener" ? "监听器" : "控制器"}代理，只是侧边栏 AI 助手会话的投影/hooks 触发器。`,
            "你没有独立辖区，不得把自己当作芯片成员；结构变更必须回到 AI 助手或用户侧完成。",
            buildAuthorityPrompt({
              role: "assistant",
              supervision: "global",
              skills: [{ skillId: "global-supervision" }],
            }),
          ].join("\n\n")
        : buildAuthorityPrompt(this.node.config.authority);
      const result = await this.service.sendMessage(threadGraphId, this.threadId, content, {
        permissionTier: "copilot",
        ...(governance.trim() ? { governance } : {}),
        // 非代理助手节点把运行分支带入治理绑定；代理节点只投影会话。
        ...(this.proxyMode ? {} : { branchId: this.ctx.branchId }),
        // 非代理助手节点恒 deny 直接写图/执行工具：即使治理绑定降级也不 fail-open。
        directWrites: "deny",
        ...(this.proxyMode ? { governanceTools: "none" as const } : {}),
        onEvent: emit,
      });
      this.lastTurnId = result.turnId;
      // 节点回合结束后再把治理推进延后到会话空闲；代理节点不参与治理。
      if (!this.proxyMode && typeof this.service.requestGovernanceTurn === "function") {
        this.service.requestGovernanceTurn(this.threadId);
      }
      return { content: result.message?.content ?? "" };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: "", error: `assistant_turn_failed：${message}` };
    }
  }

  async reset(): Promise<void> {
    if (this.lastTurnId) {
      await this.service.abortTurn(this.lastTurnId).catch(() => undefined);
      this.lastTurnId = undefined;
    }
  }

  refresh(): void {
    /* 会话由 AssistantService 持有，无需刷新投影 */
  }

  dispose(): void {
    /* 不关闭用户正在使用的侧边栏会话 */
  }
}