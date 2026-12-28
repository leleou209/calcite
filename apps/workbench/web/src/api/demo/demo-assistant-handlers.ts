/**
 * DemoDaemon domain handlers — demo-assistant-handlers.
 */
import type { CopilotProposal } from "../../types.ts";

import type {
  AssistantClarification,
  AssistantContextRef,
  AssistantMessage,
  AssistantStreamEvent,
  AssistantThreadDetail,
  AssistantThreadSummary,
  AssistantToolTrace,
} from "../transport.ts";

import {
  formatOrdinalBadge,
  type SelectionBundle,
  type StoredSelection,
} from "../../lib/conversation-annotations.ts";

import {
  badRequest,
  clone,
  notFound,
  now,
  splitChunks,
} from "./demo-constants.ts";

import { assistantReplyPlan } from "./demo-seed-data.ts";

import type { DemoDaemonState } from "./demo-state.ts";

export function seedAssistantThread(d: DemoDaemonState, graphId: string): void {
    const threadId = "thread-demo-1";
    const createdAt = now - 300000;
    const updatedAt = now - 240000;
    d.assistantThreads.set(threadId, {
      threadId,
      graphId,
      title: "交付流程体检",
      createdAt,
      updatedAt,
      messageCount: 2,
      messages: [
        {
          id: "msg-seed-1",
          role: "user",
          content: "帮我看看这条交付流程最近为什么总被打回？",
          createdAt,
        },
        {
          id: "msg-seed-2",
          role: "assistant",
          content: [
            "### 结论",
            "",
            "质检打回的主因是 **工程师没有覆盖非法端口**，而不是误判：",
            "",
            "- 第 1 轮 `REJECT`：缺少 0 / 65536 / 负数用例；",
            "- 第 2 轮补齐后测试 15/15 通过，但验收仍标记「Diff 未复核」；",
            "- 建议让质检员基于新的测试证据再复核一轮。",
          ].join("\n"),
          thinking: "读取最近运行与工具留痕，对比两轮 REJECT 原因…",
          createdAt: updatedAt,
          toolCalls: [
            { callId: "seed-call-1", tool: "run.view", args: "{\"runId\":\"run-demo-1203\"}", summary: "17 条事件 / 2 个 REJECT 轮次", startedAt: updatedAt - 4000, finishedAt: updatedAt - 3600 },
          ],
        },
      ],
    });
  }

export function markProposalApplied(d: DemoDaemonState, p: Record<string, unknown>): { ok: true; changed: boolean } {
    const threadId = String(p.threadId ?? "");
    const proposalId = String(p.proposalId ?? "").trim();
    if (!proposalId) throw badRequest("proposalId 不能为空");
    const thread = requireAssistantThread(d, threadId);
    const version =
      typeof p.version === "number" && Number.isFinite(p.version) ? p.version : undefined;
    const fromVersion =
      typeof p.fromVersion === "number" && Number.isFinite(p.fromVersion) ? p.fromVersion : undefined;
    const minor = p.minor === true ? true : undefined;
    let changed = false;
    for (const msg of thread.messages) {
      if (msg.proposal?.id !== proposalId) continue;
      if (version === undefined) {
        if (msg.proposalApplied !== undefined) {
          delete msg.proposalApplied;
          changed = true;
        }
        continue;
      }
      if (msg.proposalApplied?.version === version && msg.proposalApplied?.minor === minor) continue;
      msg.proposalApplied = {
        version,
        ...(fromVersion !== undefined ? { fromVersion } : {}),
        ...(minor ? { minor: true } : {}),
        at: Date.now(),
      };
      changed = true;
    }
    if (changed) thread.updatedAt = Date.now();
    return { ok: true, changed };
  }

  /** W5-2 / W5-4：Demo 助手内存流式频道（逐字文本 + 思考 + 工具 + 提案 + 澄清）。 */

export function assistantSummaryOf(d: DemoDaemonState, thread: AssistantThreadDetail): AssistantThreadSummary {
    return {
      threadId: thread.threadId,
      graphId: thread.graphId,
      title: thread.title,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      messageCount: thread.messages.length,
    };
  }

export function createAssistantThread(d: DemoDaemonState, graphId: string, title?: string): AssistantThreadDetail {
    const at = Date.now();
    const threadId = `thread-${at.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const thread: AssistantThreadDetail = {
      threadId,
      graphId,
      title: title?.trim() || "新的对话",
      createdAt: at,
      updatedAt: at,
      messageCount: 0,
      messages: [],
    };
    d.assistantThreads.set(threadId, thread);
    return thread;
  }

export function requireAssistantThread(d: DemoDaemonState, threadId: string): AssistantThreadDetail {
    const thread = d.assistantThreads.get(threadId);
    if (!thread) throw notFound(`助手会话不存在：${threadId}`);
    return thread;
  }

export function lastAssistantMessage(d: DemoDaemonState, threadId: string): AssistantMessage | undefined {
    const thread = d.assistantThreads.get(threadId);
    if (!thread) return undefined;
    for (let i = thread.messages.length - 1; i >= 0; i -= 1) {
      const message = thread.messages[i]!;
      if (message.role === "assistant") return message;
    }
    return undefined;
  }

export function emitAssistant(d: DemoDaemonState, threadId: string, event: AssistantStreamEvent): void {
    const listeners = d.assistantListeners.get(threadId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (err) {
        console.debug("[demo-assistant] stream listener error:", err);
      }
    }
  }

  /** 按时间线调度流式帧；中止时统一清空所有 timer。 */

export function scheduleAssistant(d: DemoDaemonState, 
    threadId: string,
    turn: { turnId: string; cancelled: boolean; timers: Set<ReturnType<typeof setTimeout>> },
    delay: number,
    emit: () => void,
  ): void {
    const timer = setTimeout(() => {
      turn.timers.delete(timer);
      if (turn.cancelled) return;
      emit();
    }, delay);
    turn.timers.add(timer);
  }

export function startAssistantTurn(d: DemoDaemonState, 
    thread: AssistantThreadDetail,
    content: string,
    contextRefs: AssistantContextRef[],
    bundle?: SelectionBundle,
  ): { turnId: string; threadId: string; deduped?: boolean } {
    if (bundle?.requestId) {
      const existing = thread.messages.find((m) => m.role === "user" && m.requestId === bundle.requestId);
      if (existing) {
        return { turnId: existing.turnId ?? existing.id, threadId: thread.threadId, deduped: true };
      }
    }
    const at = Date.now();
    const turnId = `turn-${at.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    let storedSelection: StoredSelection | undefined;
    if (bundle) {
      const { blobs, ...rest } = bundle;
      storedSelection = clone(rest);
      const evByDigest = new Map<string, { mime: "image/png" | "image/jpeg"; width: number; height: number }>();
      for (const it of bundle.items) {
        for (const ev of it.snapshot.images) {
          evByDigest.set(ev.digest, { mime: ev.mime, width: ev.width, height: ev.height });
        }
      }
      for (const b of blobs) {
        const meta = evByDigest.get(b.digest);
        if (meta) {
          d.assistantSelectionImages.set(`${thread.threadId}:${b.digest}`, {
            mime: meta.mime,
            base64: b.base64,
            width: meta.width,
            height: meta.height,
          });
        }
      }
    }
    const userMessage: AssistantMessage = {
      id: `msg-user-${at.toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      role: "user",
      content,
      createdAt: at,
      ...(storedSelection
        ? {
            selection: storedSelection,
            requestId: storedSelection.requestId,
            turnId,
            visionDelivery: storedSelection.delivery === "textOnly" ? "textOnly" : "none",
          }
        : {}),
    };
    thread.messages.push(userMessage);
    thread.updatedAt = at;
    if (thread.messages.filter((message) => message.role === "user").length === 1 && thread.title === "新的对话") {
      thread.title = content.replace(/\s+/g, " ").slice(0, 24) || "新的对话";
    }
    if (contextRefs.length > 0) {
      thread.updatedAt = at;
    }

    const plan = storedSelection
      ? {
          thinking: "Demo 演示模式：回显结构化标注摘要，不调用真实视觉模型。",
          answer: [
            `（Demo 演示模式，未调用真实视觉或推理模型）已收到你的 ${storedSelection.items.length} 处标注：`,
            ...storedSelection.items.map(
              (it) =>
                `- [[ref:${it.ordinal}]] ${formatOrdinalBadge(it.ordinal)} **${it.snapshot.label}**${it.instruction ? ` — ${it.instruction}` : ""}${it.snapshot.excerpt ? `（摘录：「${it.snapshot.excerpt.slice(0, 40)}」）` : ""}`,
            ),
            storedSelection.delivery === "textOnly"
              ? "\n当前为「仅发文字」模式，未向模型投递图像。"
              : "\n连接真实 Daemon 并配置支持视觉的模型后，即可进行真实像素级理解与推演。",
          ].join("\n"),
          toolCalls: [] as Array<{ tool: string; args?: string; summary?: string; isError?: boolean }>,
          proposal: undefined as CopilotProposal | undefined,
          clarification: undefined as AssistantClarification | undefined,
        }
      : assistantReplyPlan(content);
    const tools: AssistantToolTrace[] = plan.toolCalls.map((tool, index) => ({
      callId: `call-${turnId}-${index + 1}`,
      tool: tool.tool,
      args: tool.args,
      summary: tool.summary,
      isError: tool.isError === true,
      startedAt: at,
      finishedAt: at + 8,
    }));
    const turn = { turnId, cancelled: false, timers: new Set<ReturnType<typeof setTimeout>>() };
    d.assistantTurns.set(thread.threadId, turn);

    const chunkSize = 16;
    let delay = 8;
    if (plan.thinking) {
      const thinkingChunks = splitChunks(plan.thinking, 24);
      for (const chunk of thinkingChunks) {
        scheduleAssistant(d, thread.threadId, turn, (delay += 5), () => {
          emitAssistant(d, thread.threadId, { type: "assistant_thinking_delta", threadId: thread.threadId, turnId, delta: chunk });
        });
      }
    }
    for (const chunk of splitChunks(plan.answer, chunkSize)) {
      scheduleAssistant(d, thread.threadId, turn, (delay += 4), () => {
        emitAssistant(d, thread.threadId, { type: "assistant_text_delta", threadId: thread.threadId, turnId, delta: chunk });
      });
    }
    for (const tool of tools) {
      scheduleAssistant(d, thread.threadId, turn, (delay += 6), () => {
        emitAssistant(d, thread.threadId, {
          type: "assistant_tool_start",
          threadId: thread.threadId,
          turnId,
          callId: tool.callId,
          tool: tool.tool,
          args: tool.args,
        });
      });
      scheduleAssistant(d, thread.threadId, turn, (delay += 6), () => {
        emitAssistant(d, thread.threadId, {
          type: "assistant_tool_end",
          threadId: thread.threadId,
          turnId,
          callId: tool.callId,
          tool: tool.tool,
          summary: tool.summary,
          isError: tool.isError,
        });
      });
    }
    if (plan.clarification) {
      scheduleAssistant(d, thread.threadId, turn, (delay += 6), () => {
        emitAssistant(d, thread.threadId, {
          type: "assistant_clarification",
          threadId: thread.threadId,
          turnId,
          question: plan.clarification!.question,
          options: plan.clarification!.options,
          allowFreeText: plan.clarification!.allowFreeText,
        });
      });
    }
    if (plan.proposal) {
      scheduleAssistant(d, thread.threadId, turn, (delay += 6), () => {
        emitAssistant(d, thread.threadId, {
          type: "assistant_proposal_ready",
          threadId: thread.threadId,
          turnId,
          proposal: plan.proposal,
        });
      });
    }
    scheduleAssistant(d, thread.threadId, turn, (delay += 10), () => {
      const message: AssistantMessage = {
        id: `msg-assistant-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        role: "assistant",
        content: plan.answer,
        createdAt: Date.now(),
        ...(plan.thinking ? { thinking: plan.thinking } : {}),
        ...(tools.length > 0 ? { toolCalls: tools } : {}),
        ...(plan.clarification ? { clarification: plan.clarification } : {}),
        ...(plan.proposal ? { proposal: plan.proposal } : {}),
      };
      thread.messages.push(message);
      thread.updatedAt = message.createdAt;
      d.assistantTurns.delete(thread.threadId);
      emitAssistant(d, thread.threadId, { type: "assistant_turn_done", threadId: thread.threadId, turnId, message });
    });
    return { turnId, threadId: thread.threadId };
  }

