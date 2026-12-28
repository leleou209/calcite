/**
 * Wave 5 · Track C1 — 暖纸明镜样式体系 / Dify 顶栏 / 多轮流式助手 /
 * 自动保存 Inspector / 底部控制台 的契约与纯逻辑单测（>= 10 条）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readAssistantUnitSources,
  readBottomConsoleUnitSources,
  readCanvasUnitSources,
  readInspectorUnitSources,
  readWorkbenchShellSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import { resolve } from "node:path";
import {
  DemoDaemon,
  assistantReplyPlan,
  draftFieldText,
} from "../api/demo-daemon.ts";
import {
  buildAssistantContextRefs,
  contextRefsPayload,
  diffLines,
  isAssistantProposalBlocked,
  type AssistantContextRef,
  type AssistantStreamEvent,
  type AssistantThreadDetail,
  type AssistantThreadSummary,
} from "../api/transport.ts";
import type { CopilotProposal, Topology } from "../types.ts";

const webRoot = resolve(import.meta.dirname, "..");

function readSource(relative: string): string {
  return readFileSync(resolve(webRoot, relative), "utf8");
}

async function createThread(demo: DemoDaemon, title?: string): Promise<AssistantThreadSummary> {
  return demo.rpc<AssistantThreadSummary>("assistant.create_thread", {
    graphId: "engineering-line",
    ...(title ? { title } : {}),
  });
}

async function sendAndCollect(
  demo: DemoDaemon,
  threadId: string,
  content: string,
): Promise<{ events: AssistantStreamEvent[]; detail: AssistantThreadDetail }> {
  const events: AssistantStreamEvent[] = [];
  const done = new Promise<void>((resolveDone, reject) => {
    const timer = setTimeout(() => reject(new Error("assistant turn 超时")), 4000);
    const sub = demo.subscribeAssistant(threadId, (event) => {
      events.push(event);
      if (event.type === "assistant_turn_done") {
        clearTimeout(timer);
        sub.close();
        resolveDone();
      }
    });
  });
  await demo.rpc("assistant.send_message", { graphId: "engineering-line", threadId, content });
  await done;
  const detail = await demo.rpc<AssistantThreadDetail>("assistant.get_thread", {
    graphId: "engineering-line",
    threadId,
  });
  return { events, detail };
}

// ── 1. 多轮线程持久化 ────────────────────────────────────────────────

test("W5-4 Demo assistant：线程创建 / 列表排序 / 多轮消息持久化", async () => {
  const demo = new DemoDaemon();
  const seeded = await demo.rpc<AssistantThreadSummary[]>("assistant.list_threads", { graphId: "engineering-line" });
  assert.ok(seeded.length >= 1, "首个图应预置一段可继续的会话");
  assert.ok(seeded[0]!.messageCount >= 2);

  const created = await createThread(demo, "回归线程");
  assert.equal(created.title, "回归线程");
  assert.equal(created.graphId, "engineering-line");

  const first = await sendAndCollect(demo, created.threadId, "帮我看看这条流程为什么总是失败？");
  assert.equal(first.detail.messages.filter((message) => message.role === "user").length, 1);
  assert.equal(first.detail.messages.filter((message) => message.role === "assistant").length, 1);

  const second = await sendAndCollect(demo, created.threadId, "请继续诊断并给出修复顺序。");
  assert.equal(second.detail.messages.length, 4);

  const list = await demo.rpc<AssistantThreadSummary[]>("assistant.list_threads", { graphId: "engineering-line" });
  assert.equal(list[0]!.threadId, created.threadId, "最近更新的线程应排在最前");
  assert.equal(list[0]!.messageCount, 4);
});

// ── 2. 关键词智能响应 ────────────────────────────────────────────────

test("W5-4 assistantReplyPlan：访谈 → 澄清卡，加节点 → 合法提案，排障 → 分析", () => {
  const interview = assistantReplyPlan("我想新建一条流程，先做需求访谈");
  assert.ok(interview.clarification);
  assert.ok(interview.clarification!.options.length >= 2);
  assert.equal(interview.clarification!.allowFreeText, true);

  const proposal = assistantReplyPlan("帮我在工程师和质检之间加一个测试脚本节点");
  assert.ok(proposal.proposal);
  assert.ok(proposal.proposal!.ops.length >= 2);
  assert.equal(isAssistantProposalBlocked(proposal.proposal), false);
  assert.ok(proposal.proposal!.ops.some((op) => op.op === "instantiate_prefab"));

  const analysis = assistantReplyPlan("最近运行失败，帮我诊断一下");
  assert.match(analysis.answer, /排障|诊断/);
  assert.ok(analysis.toolCalls.length > 0);
  assert.equal(analysis.proposal, undefined);
});

test("W5-4 关键词：含「报错」返回带 error 诊断的提案，必须阻断一键应用", () => {
  const plan = assistantReplyPlan("为什么总是报错？给我一个修复提案");
  assert.ok(plan.proposal);
  assert.equal(isAssistantProposalBlocked(plan.proposal), true);
  assert.ok(plan.proposal!.diagnostics.some((diagnostic) => diagnostic.severity === "error"));
  assert.equal(isAssistantProposalBlocked({ diagnostics: [{ severity: "warning" }] }), false);
  assert.equal(isAssistantProposalBlocked(null), false);
});

// ── 3. 流式频道 ──────────────────────────────────────────────────────

test("W5-4 subscribeAssistant：逐字文本 + 思考 + 工具 + turn_done 完整流", async () => {
  const demo = new DemoDaemon();
  const thread = await createThread(demo);
  const { events, detail } = await sendAndCollect(demo, thread.threadId, "请诊断最近的失败原因");

  const types = new Set(events.map((event) => event.type));
  assert.ok(types.has("assistant_thinking_delta"));
  assert.ok(types.has("assistant_text_delta"));
  assert.ok(types.has("assistant_tool_start"));
  assert.ok(types.has("assistant_tool_end"));
  assert.ok(types.has("assistant_turn_done"));

  const streamed = events
    .filter((event) => event.type === "assistant_text_delta")
    .map((event) => event.delta ?? "")
    .join("");
  assert.ok(streamed.length > 30);
  const last = detail.messages[detail.messages.length - 1]!;
  assert.equal(last.role, "assistant");
  assert.ok(streamed.startsWith(last.content.slice(0, 20)));
  assert.ok(last.toolCalls && last.toolCalls.length > 0);
});

test("W5-4 提案事件：proposal_ready 携带真实 ops，结束后持久化到消息", async () => {
  const demo = new DemoDaemon();
  const thread = await createThread(demo);
  const { events, detail } = await sendAndCollect(demo, thread.threadId, "帮我在工程师和质检之间加一个测试节点");
  const ready = events.find((event) => event.type === "assistant_proposal_ready");
  assert.ok(ready?.proposal);
  assert.ok(ready!.proposal!.ops.length >= 2);
  const message = detail.messages[detail.messages.length - 1]!;
  assert.ok(message.proposal);
  assert.deepEqual(message.proposal!.ops, ready!.proposal!.ops);
});

test("W5-4 澄清事件：访谈式提问带 options 与自由输入开关", async () => {
  const demo = new DemoDaemon();
  const thread = await createThread(demo);
  const { events } = await sendAndCollect(demo, thread.threadId, "我想新建一条开发流程，先做需求访谈");
  const clarify = events.find((event) => event.type === "assistant_clarification");
  assert.ok(clarify);
  assert.equal(clarify!.allowFreeText, true);
  assert.ok((clarify!.options ?? []).length >= 2);
});

test("W5-4 abort_turn：停止生成后落盘「已停止」消息并返回 aborted", async () => {
  const demo = new DemoDaemon();
  const thread = await createThread(demo);
  const events: AssistantStreamEvent[] = [];
  const done = new Promise<void>((resolveDone, reject) => {
    const timer = setTimeout(() => reject(new Error("abort turn 超时")), 3000);
    const sub = demo.subscribeAssistant(thread.threadId, (event) => {
      events.push(event);
      if (event.type === "assistant_turn_done") {
        clearTimeout(timer);
        sub.close();
        resolveDone();
      }
    });
  });
  await demo.rpc("assistant.send_message", {
    graphId: "engineering-line",
    threadId: thread.threadId,
    content: "请做一次完整的排障分析并逐条给出修复建议与验证计划。",
  });
  const aborted = await demo.rpc<{ aborted: boolean }>("assistant.abort_turn", { threadId: thread.threadId });
  assert.equal(aborted.aborted, true);
  await done;
  const detail = await demo.rpc<AssistantThreadDetail>("assistant.get_thread", {
    graphId: "engineering-line",
    threadId: thread.threadId,
  });
  const last = detail.messages[detail.messages.length - 1]!;
  assert.match(last.content, /已停止生成/);
  assert.equal((await demo.rpc<{ aborted: boolean }>("assistant.abort_turn", { threadId: thread.threadId })).aborted, false);
});

// ── 4. draft_field / 自动保存 Diff / 上下文胶囊 ──────────────────────

test("W5-4 assistant.draft_field：Prompt / 验收标准 / 脚本三字段均返回可采纳草稿", async () => {
  const demo = new DemoDaemon();
  const persona = await demo.rpc<{ draft: string; rationale?: string }>("assistant.draft_field", {
    graphId: "engineering-line",
    nodeUid: "n_inspector",
    field: "persona",
  });
  assert.match(persona.draft, /质检员/);
  assert.ok(persona.rationale);

  const acceptance = await demo.rpc<{ draft: string }>("assistant.draft_field", {
    graphId: "engineering-line",
    nodeUid: "n_inspector",
    field: "acceptance",
  });
  assert.ok(acceptance.draft.split("\n").length >= 2);

  const script = await demo.rpc<{ draft: string }>("assistant.draft_field", {
    graphId: "engineering-line",
    nodeUid: "n_engineer",
    field: "script",
    instruction: "只跑单测",
  });
  assert.match(script.draft, /npm test/);
  assert.match(draftFieldText("acceptance", "质检员").draft, /测试/);

  await assert.rejects(
    () => demo.rpc("assistant.draft_field", { graphId: "engineering-line", nodeUid: "n_missing", field: "persona" }),
    /节点不存在/,
  );
});

test("W5-3 自动保存 Diff：行级增删可定位，未变化返回 changed=false", () => {
  const same = diffLines("第一行\n第二行", "第一行\n第二行");
  assert.equal(same.changed, false);
  assert.deepEqual(same.added, []);
  assert.deepEqual(same.removed, []);

  const changed = diffLines("旧的验收标准\n测试通过", "新的验收标准\n测试通过\n无 TODO");
  assert.equal(changed.changed, true);
  assert.deepEqual(changed.added, ["新的验收标准", "无 TODO"]);
  assert.deepEqual(changed.removed, ["旧的验收标准"]);
});

test("W5-4 上下文胶囊：自动挂载当前图 / 选中节点 / 最近运行，手动去重", () => {
  const refs = buildAssistantContextRefs({
    graphId: "engineering-line",
    graphName: "工程交付主线",
    selectedNodeUid: "n_engineer",
    selectedNodeLabel: "代码工程师",
    latestRunId: "run-demo-1203",
  });
  assert.deepEqual(refs.map((ref) => ref.kind), ["graph", "node", "run"]);
  assert.equal(refs[1]!.label, "代码工程师");

  const manual: AssistantContextRef = { kind: "node", id: "n_engineer", label: "代码工程师" };
  const deduped = contextRefsPayload([...refs, manual, { kind: "error", id: "W05" }]);
  assert.equal(deduped.filter((ref) => ref.kind === "node").length, 1);
  assert.equal(deduped[deduped.length - 1]!.kind, "error");
});

// ── 5. 模板与 Demo 图 ────────────────────────────────────────────────

test("W5-1 workspace.create_graph(template=assistant_to_delivery)：含需求助手与 ask_human", async () => {
  const demo = new DemoDaemon();
  const created = await demo.rpc<{ graphId: string }>("workspace.create_graph", {
    graphId: "assistant-flow",
    name: "带需求助手的闭环",
    template: "assistant_to_delivery",
  });
  assert.equal(created.graphId, "assistant-flow");
  const loaded = await demo.rpc<{ graph: Topology }>("graph.load", { graphId: "assistant-flow" });
  const assistant = loaded.graph.nodes.n_assistant;
  assert.ok(assistant, "必须包含需求助手节点");
  assert.equal(assistant!.prefabId, "builtin:assistant-spec");
  assert.ok((assistant!.overrides.tools ?? []).includes("ask_human"));
  assert.ok(loaded.graph.edges.e4?.from === "n_engineer" && loaded.graph.edges.e4?.to === "n_inspector");
  assert.ok(Object.values(loaded.graph.edges).some((edge) => edge.kind === "reject"));
});

// ── 6. 暖纸明镜 Token 与静态接线门禁 ─────────────────────────────────

test("W5-3 styles.css：XYFlow 样式、暖纸画布、零斜切角、零刺眼纯黄", () => {
  const css = readWorkbenchStylesBundle();
  assert.match(css, /^@import "@xyflow\/react\/dist\/style\.css";/);
  assert.match(css, /--canvas-bg:\s*#F2EFE6;/i);
  assert.match(css, /--canvas-dot:\s*#D5CEBE;/i);
  assert.match(css, /--cut:\s*none;/);
  assert.doesNotMatch(css, /#fff000/i, "刺眼纯黄必须彻底清除");
  assert.doesNotMatch(css, /clip-path:\s*polygon/i, "45° 斜切角必须彻底清除");
  const card = css.match(/\.wf-node,\s*\.surface-card\s*\{([^}]*)\}/);
  assert.ok(card, "必须定义暖纸富节点卡");
  assert.doesNotMatch(card![1]!, /clip-path/, "新卡片禁止 45° 斜切角");
  assert.match(card![1]!, /border-radius:\s*14px/);
  assert.match(css, /\.bottom-console\.expanded\s*\{\s*height:\s*230px/);
  assert.match(css, /\.right-drawer\s*\{/);
});

test("W5-3 / W5-4 静态接线：顶栏 / 助手 / 控制台 / 统一画布 / 自动保存 400ms", () => {
  const shell = readWorkbenchShellSources();
  assert.match(shell, /data-testid="topbar-guide-btn"/);
  assert.match(shell, /data-testid="topbar-builtin-menu-btn"/);
  assert.match(shell, /data-testid="topbar-ai-btn"/);
  assert.match(shell, /className=\{`conn-btn \$\{mode\}`\}/);
  assert.doesNotMatch(shell, /data-testid="topbar-run-btn"/);
  assert.doesNotMatch(shell, /data-testid="topbar-governance-btn"/);

  const canvas = readCanvasUnitSources();
  assert.match(canvas, /data-testid="canvas-floating-dock"/);
  assert.match(canvas, /data-testid="studio-quick-run-btn"/);

  const drawer = readAssistantUnitSources();
  const openUiMd = readSource("components/openui/OpenUiMarkdownBlock.tsx");
  assert.match(drawer, /data-testid="assistant-drawer"/);
  assert.match(drawer, /<OpenUiMarkdownBlock/);
  assert.match(openUiMd, /from "react-markdown"/);
  assert.match(openUiMd, /from "remark-gfm"/);
  assert.match(drawer, /isAssistantProposalBlocked/);
  assert.match(drawer, /assistant\.abort_turn/);
  assert.match(drawer, /graph\.restore_version/);

  const consoleSrc = readBottomConsoleUnitSources();
  assert.match(consoleSrc, /data-testid="bottom-console"/);
  assert.match(consoleSrc, /LiveStreamPanel/);
  assert.match(consoleSrc, /EfficiencyWaterfall/);

  const app = readWorkbenchShellSources();
  assert.match(app, /<FlowCanvas/);
  assert.match(app, /<AssistantDrawer/);
  assert.match(app, /<BottomConsole/);
  assert.match(app, /subscribeAssistant: \(threadId, onEvent, opts\) => inner\.subscribeAssistant/);

  const inspector = readInspectorUnitSources();
  assert.match(inspector, /data-testid="inspector-ai-draft-btn"/);
  assert.match(inspector, /onBlurCapture/);
  assert.match(inspector, /onCompositionEndCapture/);
  assert.match(inspector, /flushRef\.current\(\)/);
  assert.match(inspector, /assistant\.draft_field/);
  assert.doesNotMatch(inspector, /武装放置|不可变版本流|纯布局|应用修改/);
});

test("W5-4 提案类型守卫：空 diagnostics / undefined 安全，不误伤 warning", () => {
  const warningOnly: CopilotProposal = {
    id: "p1",
    summary: "只加一个测试脚本",
    ops: [],
    diagnostics: [{ code: "W1", severity: "warning", message: "会多 0.6s" }],
  };
  assert.equal(isAssistantProposalBlocked(warningOnly), false);
  assert.equal(isAssistantProposalBlocked({ diagnostics: [] }), false);
  assert.equal(isAssistantProposalBlocked({ diagnostics: [{ severity: "error" }, { severity: "warning" }] }), true);
});

test("W18 提案采纳显性化：待确认 / 已应用 / 过期 三态 + 持久化回写 + 禁用重复应用", () => {
  const drawer = readAssistantUnitSources();
  assert.match(drawer, /data-proposal-state=\{isApplied \? "applied" : isStale \? "stale"/);
  assert.match(drawer, /待你确认/);
  assert.match(drawer, /待确认 \{pendingProposalCount\}/);
  assert.match(drawer, /assistant\.mark_proposal_applied/);
  assert.match(drawer, /disabled=\{applyDisabled\}/);
  assert.match(drawer, /已应用 v\$\{appliedInfo\.version\}/);
  assert.match(drawer, /基线已过期/);
  assert.match(drawer, /proposalApplied/);
  assert.match(drawer, /已生效 · 小变化/);
  assert.match(drawer, /已生效（未生成新版本）/);
  const transport = readSource("api/transport.ts");
  assert.match(transport, /proposalApplied\?: \{ version: number; fromVersion\?: number; minor\?: boolean; at: number \}/);
  const demo = readSource("api/demo-daemon.ts");
  assert.match(demo, /assistant\.mark_proposal_applied/);
});
