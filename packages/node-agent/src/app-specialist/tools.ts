/**
 * @calcite/node-agent/app-specialist —— 业务节点 / AI 助手 / 指挥官共用的轻量派单工具集。
 *
 * 业务侧完全不需要背 63 项底层 CUA 工具与截图，只需通过以下 3 个极轻工具即可向独一应用专员派单：
 * - `app_specialist_list`：查询可用专员、运行状态、通道与安全边界；
 * - `app_specialist_dispatch`：向指定应用专员派发工单并等待自主裁决与验真回执；
 * - `app_specialist_status`：查看某个专员的当前队列与近期工单审计记录。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AppSpecialistPort } from "@calcite/contract";

export const APP_SPECIALIST_SIGNPOST =
  "【应用专员派单能力】本机已内置按应用分设的独一「应用专员」（如微信 wechat、网易云音乐 netease、ZCode zcode）。涉及操控或读取本机桌面软件时，先调 app_specialist_list 查看可用专员，再通过 app_specialist_dispatch 派发结构化工单；专员会自行读手册、排队执行、自主安全守门并返回 executed / needs_confirmation / refused 裁决。";

export function buildAppSpecialistCallerTools(params: {
  port: AppSpecialistPort;
  callerId: string;
}): ToolDefinition[] {
  const { port, callerId } = params;

  return [
    defineTool({
      name: "app_specialist_list",
      label: "查看可用应用专员",
      description:
        "列出所有已注册的独一桌面应用专员（如 wechat / netease / zcode），返回各自运行状态、队列长度、通道偏好与安全守门边界。",
      parameters: Type.Object({}),
      async execute() {
        const snapshots = port.listSnapshots().map((s) => ({
          appId: s.profile.appId,
          displayName: s.profile.displayName,
          state: s.state,
          enabled: s.profile.enabled,
          backend: s.profile.backend,
          preferredChannel: s.profile.preferredChannel,
          queuedCount: s.queuedTickets.length,
          safetyMode: s.profile.safetyPolicy.mode,
          allowedTargets: s.profile.safetyPolicy.allowedTargets,
          forbiddenActions: s.profile.safetyPolicy.forbiddenActions,
          ...(s.lastStateSummary ? { lastStateSummary: s.lastStateSummary } : {}),
        }));
        return {
          content: [{ type: "text", text: JSON.stringify({ specialists: snapshots }, null, 2) }],
          details: { count: snapshots.length },
        };
      },
    }),

    defineTool({
      name: "app_specialist_dispatch",
      label: "向应用专员派发工单",
      description:
        "向指定桌面应用的独一专员派发结构化工单（如读取微信未读、向文件传输助手发消息、读取网易云歌单、查看 ZCode 进展）。专员内部会自动排队、查阅控制手册、自主评估安全风险并返回 executed（已执行验真）/ needs_confirmation（需用户确认）/ refused（已拒绝）。若返回 needs_confirmation，应将专员的 reasoning 与 proposedAction 转达用户确认后再带 confirmed=true 重新派单。",
      parameters: Type.Object({
        appId: Type.String({ description: "目标应用专员 ID，如 'wechat' / 'netease' / 'zcode'" }),
        task: Type.String({ description: "清晰具体的任务指令，如 '读取文件传输助手最近 5 条记录并总结'" }),
        mode: Type.Optional(
          Type.Union([Type.Literal("read"), Type.Literal("write")], {
            description: "read=只读感知（默认），write=涉及发送/点击改状态",
          }),
        ),
        targetHint: Type.Optional(
          Type.String({ description: "可选目标对象提示（如微信联系人/会话名 '文件传输助手' 或网易云歌单名）" }),
        ),
        priority: Type.Optional(
          Type.Union([Type.Literal("high"), Type.Literal("normal"), Type.Literal("low")], {
            description: "排队优先级（默认 normal）",
          }),
        ),
        confirmed: Type.Optional(
          Type.Boolean({ description: "若上一单返回 needs_confirmation 且用户已明确同意，设为 true 放行" }),
        ),
      }),
      async execute(_id, rawArgs, signal) {
        const ticket = await port.dispatch(
          {
            appId: rawArgs.appId,
            callerId,
            task: rawArgs.task,
            mode: rawArgs.mode ?? "read",
            priority: rawArgs.priority ?? "normal",
            ...(rawArgs.targetHint ? { targetHint: rawArgs.targetHint } : {}),
            confirmed: Boolean(rawArgs.confirmed),
          },
          signal,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(ticket, null, 2) }],
          details: {
            ticketId: ticket.ticketId,
            appId: ticket.appId,
            verdict: ticket.verdict,
            status: ticket.status,
          },
        };
      },
    }),

    defineTool({
      name: "app_specialist_status",
      label: "查询应用专员队列与历史",
      description: "查看指定应用专员当前活跃工单、排队列表、近期裁决审计与统计信息。",
      parameters: Type.Object({
        appId: Type.String({ description: "目标应用专员 ID，如 'wechat' / 'netease' / 'zcode'" }),
      }),
      async execute(
        _id,
        rawArgs,
      ): Promise<{ content: Array<{ type: "text"; text: string }>; details: { ok: boolean; state?: string } }> {
        const snap = port.getSnapshot(rawArgs.appId);
        if (!snap) {
          return {
            content: [{ type: "text", text: JSON.stringify({ ok: false, error: `未找到专员 ${rawArgs.appId}` }) }],
            details: { ok: false },
          };
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  appId: snap.profile.appId,
                  displayName: snap.profile.displayName,
                  state: snap.state,
                  activeTicket: snap.activeTicket ?? null,
                  queuedTickets: snap.queuedTickets,
                  recentTickets: snap.recentTickets.slice(0, 8),
                  stats: snap.stats,
                },
                null,
                2,
              ),
            },
          ],
          details: { ok: true, state: snap.state },
        };
      },
    }),
  ];
}
