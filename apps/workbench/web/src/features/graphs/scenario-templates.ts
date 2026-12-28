/**
 * UX-P2-2 · 3 DeepSeek-Ready Scenario Starters & Atomic Canvas Macro Builders:
 * 1) LangGraph Pure-Graph ReAct Agent (`langgraph_react_agent`)
 * 2) Copywriting + Image Gen -> Automated Video Compose (`copy_image_to_video`)
 * 3) Supervised Diffusion / Auto-Load-Balancing Squad (`supervised_diffusion_swarm`)
 *
 * Uses built-in DeepSeek defaults (`deepseek-v4-pro` / `deepseek-flash`), zero Google/Gemini hardcoding.
 */
import type { GraphTemplateId, LayoutEntry, Prefab, Topology } from "../../types.ts";
import type { UiIconName } from "../../components/icons.tsx";
import type { LocaleId } from "../../lib/i18n.ts";
import { pickLocale } from "../../lib/i18n.ts";

export type ScenarioStarterId =
  | "langgraph_react_agent"
  | "copy_image_to_video"
  | "supervised_diffusion_swarm";

export interface ScenarioStarterSpec {
  id: ScenarioStarterId;
  templateId: GraphTemplateId;
  icon: UiIconName;
  titleZh: string;
  titleEn: string;
  summaryZh: string;
  summaryEn: string;
  badgesZh: readonly string[];
  badgesEn: readonly string[];
  macroCommandId: string;
  macroLabelZh: string;
  macroLabelEn: string;
  keywords: readonly string[];
}

export const SCENARIO_STARTERS: readonly ScenarioStarterSpec[] = Object.freeze([
  {
    id: "langgraph_react_agent",
    templateId: "langgraph_react_agent",
    icon: "brain",
    titleZh: "LangGraph 纯图 ReAct Agent",
    titleEn: "LangGraph Pure-Graph ReAct Agent",
    summaryZh: "单步大脑（DeepSeek）↔ 0-LLM 工具执行器回环 + messages(append_by_id) 状态槽 + 条件路由交付。",
    summaryEn: "Single-turn LLM Step (DeepSeek) <-> 0-LLM ToolNode return loop + messages(append_by_id) state + routed delivery.",
    badgesZh: ["LangGraph", "显式回环", "DeepSeek"],
    badgesEn: ["LangGraph", "Explicit Loop", "DeepSeek"],
    macroCommandId: "macro_langgraph_react",
    macroLabelZh: "插入宏：LangGraph ReAct 单步回环",
    macroLabelEn: "Insert Macro: LangGraph ReAct Loop",
    keywords: ["langgraph", "react", "loop", "toolnode", "messages", "agent", "单步", "回环", "宏", "macro"],
  },
  {
    id: "copy_image_to_video",
    templateId: "copy_image_to_video",
    icon: "film",
    titleZh: "文案 + 生图 → 自动视频生成",
    titleEn: "Copywriting + Image → Auto Video",
    summaryZh: "DeepSeek 分镜文案 → 绘图节点（参考图/提示词）→ 自动视频生成/合成 → 交付预览台。",
    summaryEn: "DeepSeek storyboard copywriter -> Image Generator -> Automated Video Gen / Composer -> Delivery Preview.",
    badgesZh: ["文案分镜", "生图生视频", "端到端"],
    badgesEn: ["Copywriting", "Image-to-Video", "End-to-End"],
    macroCommandId: "macro_copy_image_video",
    macroLabelZh: "插入宏：文案 → 生图 → 视频流水线",
    macroLabelEn: "Insert Macro: Copy -> Image -> Video Chain",
    keywords: ["video", "image", "copywriting", "storyboard", "media", "视频", "文案", "生图", "分镜", "宏", "macro"],
  },
  {
    id: "supervised_diffusion_swarm",
    templateId: "supervised_diffusion_swarm",
    icon: "users",
    titleZh: "监督扩散 · 自动负载均衡协作",
    titleEn: "Supervised Diffusion · Auto Load-Balancing",
    summaryZh: "指挥官（deepseek-v4-pro）统领并发工作池（deepseek-flash）+ 独立质检验收 + 作战室实时观测。",
    summaryEn: "Commander (deepseek-v4-pro) orchestrating parallel worker pool (deepseek-flash) + independent verifier + Mission Room.",
    badgesZh: ["监督扩散", "负载均衡", "作战室"],
    badgesEn: ["Diffusion", "Load-Balance", "Mission Room"],
    macroCommandId: "macro_supervised_diffusion",
    macroLabelZh: "插入宏：指挥官 + 并发工兵 + 质检编队",
    macroLabelEn: "Insert Macro: Commander + Parallel Workers Squad",
    keywords: ["diffusion", "commander", "swarm", "balance", "mission", "监督", "扩散", "指挥官", "负载均衡", "宏", "macro"],
  },
]);

export interface ScenarioMacroPlan {
  ops: Array<Record<string, unknown>>;
  positions: Record<string, LayoutEntry>;
  createdUids: string[];
  label: string;
}

function uniqueNodeUid(base: string, existing: Readonly<Record<string, unknown>>, localUsed: Set<string>): string {
  if (!existing[base] && !localUsed.has(base)) {
    localUsed.add(base);
    return base;
  }
  for (let i = 2; i < 99; i += 1) {
    const candidate = `${base}_${i}`;
    if (!existing[candidate] && !localUsed.has(candidate)) {
      localUsed.add(candidate);
      return candidate;
    }
  }
  const fallback = `${base}_${Date.now().toString(36).slice(-4)}`;
  localUsed.add(fallback);
  return fallback;
}

function uniqueEdgeId(prefix: string, existingEdges: Readonly<Record<string, unknown>>, seq: number): string {
  const base = `${prefix}_${Date.now().toString(36).slice(-4)}_${seq}`;
  return existingEdges[base] ? `${base}_x` : base;
}

function hasPrefab(prefabsById: Readonly<Record<string, Prefab>>, id: string): boolean {
  return Boolean(prefabsById[id]);
}

export function buildScenarioMacroOps(params: {
  scenarioId: ScenarioStarterId;
  anchor: { x: number; y: number };
  topology: Topology;
  prefabsById: Readonly<Record<string, Prefab>>;
  locale: LocaleId;
}): ScenarioMacroPlan {
  const { scenarioId, anchor, topology, prefabsById, locale } = params;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const used = new Set<string>();
  const existingNodes = topology.nodes;
  const existingEdges = topology.edges;
  const ox = Math.round(anchor.x);
  const oy = Math.round(anchor.y);
  const ops: Array<Record<string, unknown>> = [];
  const positions: Record<string, LayoutEntry> = {};
  const createdUids: string[] = [];
  let edgeSeq = 1;

  const pushNode = (
    baseUid: string,
    prefabId: string,
    fallbackPrimitive: string,
    overrides: Record<string, unknown>,
    dx: number,
    dy: number,
    w = 268,
    h = 152,
  ): string => {
    const uid = uniqueNodeUid(baseUid, existingNodes, used);
    if (hasPrefab(prefabsById, prefabId)) {
      ops.push({ op: "instantiate_prefab", prefabId, uid, overrides });
    } else {
      ops.push({ op: "add_custom_node", uid, primitive: fallbackPrimitive, config: overrides });
    }
    positions[uid] = { x: ox + dx, y: oy + dy, w, h };
    createdUids.push(uid);
    return uid;
  };

  const pushEdge = (
    from: string,
    to: string,
    opts?: {
      fromPort?: string;
      toPort?: string;
      kind?: string;
      conditionRoute?: string;
      label?: string;
      returnPolicy?: { resetMode: "warm" | "cold"; maxIterations?: number; cooldownMs?: number; continuous?: boolean };
    },
  ): void => {
    ops.push({
      op: "add_edge",
      edge: {
        id: uniqueEdgeId("e_sc", existingEdges, edgeSeq++),
        from,
        to,
        ...(opts?.fromPort ? { fromPort: opts.fromPort } : {}),
        ...(opts?.toPort ? { toPort: opts.toPort } : {}),
        kind: opts?.kind ?? "required",
        ...(opts?.conditionRoute ? { conditionRoute: opts.conditionRoute } : {}),
        ...(opts?.label ? { label: opts.label } : {}),
        ...(opts?.returnPolicy ? { returnPolicy: opts.returnPolicy } : {}),
        enabled: true,
      },
    });
  };

  if (scenarioId === "langgraph_react_agent") {
    if (!topology.blackboard?.messages) {
      ops.push({
        op: "upsert_blackboard_slot",
        slot: {
          key: "messages",
          title: L("对话消息历史 (LangGraph)", "Conversation Messages (LangGraph)"),
          valueType: "messages",
          reducer: "append_by_id",
          initialValue: [],
          persistAcrossRuns: false,
        },
      });
    }
    const srcUid = pushNode(
      "n_lg_task",
      "builtin:source-task",
      "source",
      {
        label: L("用户任务输入", "Task Input"),
        source: {
          active: true,
          mode: "text",
          text: L("分析当前工作区结构并输出可执行改进清单", "Inspect the workspace and produce an actionable summary."),
        },
      },
      0,
      40,
      248,
      142,
    );
    const llmUid = pushNode(
      "n_lg_brain",
      "builtin:agent-llm-step",
      "worker",
      {
        label: L("单步大脑 (DeepSeek)", "LLM Step (DeepSeek)"),
        stepMode: "single_turn",
        stateBinding: { messagesKey: "messages", autoAppendMessages: true },
        outputContract: { mode: "route", routes: ["tool_calls", "final"] },
        ports: {
          inputs: [{ id: "in", label: L("输入 / 工具结果", "Input / Tool Result"), dataType: "any", multiple: true }],
          outputs: [
            { id: "tool_calls", label: L("工具调用", "Tool Calls"), dataType: "json", role: "route", routeKey: "tool_calls" },
            { id: "final", label: L("最终答复", "Final Answer"), dataType: "text", role: "route", routeKey: "final" },
          ],
        },
      },
      330,
      20,
      268,
      156,
    );
    const toolUid = pushNode(
      "n_lg_tools",
      "builtin:tool-node",
      "script",
      {
        label: L("工具执行节点 (0-LLM)", "ToolNode (0-LLM)"),
        toolNode: {
          enabled: true,
          tools: ["read", "grep", "find", "ls"],
          parallel: true,
          maxConcurrency: 4,
          continueOnError: true,
          messagesKey: "messages",
          autoReturn: true,
        },
        ports: {
          inputs: [{ id: "in", label: L("工具调用清单", "Tool Calls"), dataType: "json" }],
          outputs: [{ id: "out", label: L("回流结果", "Return Result"), dataType: "json", role: "return" }],
        },
      },
      330,
      310,
      268,
      148,
    );
    const sinkUid = pushNode(
      "n_lg_delivery",
      "builtin:sink-artifact",
      "sink",
      { label: L("最终交付结果", "Final Output") },
      680,
      40,
      258,
      152,
    );
    pushEdge(srcUid, llmUid);
    pushEdge(llmUid, toolUid, { fromPort: "tool_calls", kind: "conditional", conditionRoute: "tool_calls", label: "tool_calls" });
    pushEdge(toolUid, llmUid, {
      fromPort: "out",
      kind: "return",
      label: L("回流大脑", "Return to LLM"),
      returnPolicy: { resetMode: "warm", maxIterations: 8, cooldownMs: 0, continuous: false },
    });
    pushEdge(llmUid, sinkUid, { fromPort: "final", kind: "conditional", conditionRoute: "final", label: "final" });
    return {
      ops,
      positions,
      createdUids,
      label: L("已插入 LangGraph ReAct 单步回环模板", "Inserted LangGraph ReAct Loop starter"),
    };
  }

  if (scenarioId === "copy_image_to_video") {
    const srcUid = pushNode(
      "n_mv_brief",
      "builtin:source-task",
      "source",
      {
        label: L("视频创意主题", "Creative Brief"),
        source: {
          active: true,
          mode: "text",
          text: L("赛博晶体工坊 15 秒产品宣传片：蓝金光影、微距特写、节奏明快", "15s product teaser for Calcite Studio: amber-blue lighting, macro shots, brisk pacing."),
        },
      },
      0,
      30,
      248,
      148,
    );
    const copyUid = pushNode(
      "n_mv_copy",
      "builtin:agent",
      "worker",
      {
        label: L("分镜文案师 (DeepSeek)", "Storyboard Copywriter (DeepSeek)"),
        toolMode: "none",
        tools: [],
        persona: L(
          "你是短视频分镜与视觉提示词专家。根据输入主题输出：① 精炼旁白文案；② 可直接用于 AI 绘图的英文/中文视觉画面提示词（主体、构图、光影、镜头语言）。",
          "You are a short-video storyboard & visual prompt expert. Output concise narration copy and a vivid image/video visual prompt (subject, framing, lighting, camera motion).",
        ),
      },
      310,
      20,
      268,
      160,
    );
    const imgUid = pushNode(
      "n_mv_image",
      "builtin:media-image",
      "worker",
      {
        label: L("关键帧生图", "Keyframe Image Gen"),
        mediaGen: {
          kind: "image",
          prompt: "",
          aspectRatio: "16:9",
          resolution: "1024x1024",
          count: 2,
          outputDir: "outputs/images",
        },
      },
      640,
      10,
      284,
      246,
    );
    const videoPrefabId = hasPrefab(prefabsById, "builtin:media-video-compose")
      ? "builtin:media-video-compose"
      : "builtin:media-video";
    const vidUid = pushNode(
      "n_mv_video",
      videoPrefabId,
      "worker",
      videoPrefabId === "builtin:media-video-compose"
        ? { label: L("自动视频合成 (FFmpeg)", "Auto Video Composer (FFmpeg)") }
        : {
            label: L("自动视频生成", "Auto Video Gen"),
            mediaGen: {
              kind: "video",
              prompt: "",
              aspectRatio: "16:9",
              resolution: "1080p",
              durationSec: 5,
              fps: 24,
              count: 1,
              referenceRole: "first_frame",
              outputDir: "outputs/videos",
            },
          },
      990,
      10,
      292,
      246,
    );
    const sinkUid = pushNode(
      "n_mv_preview",
      "builtin:sink-preview",
      "sink",
      { label: L("成片交付预览", "Video Delivery Preview") },
      1340,
      30,
      272,
      208,
    );
    pushEdge(srcUid, copyUid);
    pushEdge(copyUid, imgUid, { toPort: "prompt" });
    if (videoPrefabId === "builtin:media-video-compose") {
      pushEdge(imgUid, vidUid, { fromPort: "images", toPort: "images" });
      pushEdge(copyUid, vidUid, { toPort: "scenes" });
    } else {
      pushEdge(copyUid, vidUid, { toPort: "prompt" });
      pushEdge(imgUid, vidUid, { fromPort: "images", toPort: "first_frame" });
    }
    pushEdge(vidUid, sinkUid, { fromPort: "video" });
    return {
      ops,
      positions,
      createdUids,
      label: L("已插入 文案 → 生图 → 视频生成 流水线", "Inserted Copy -> Image -> Video pipeline"),
    };
  }

  // Scenario 3: Supervised Diffusion / Auto-Load-Balancing Squad
  const cmdUid = pushNode(
    "n_sd_commander",
    "builtin:commander",
    "worker",
    {
      label: L("总指挥官 C-01 (V4 Pro)", "Commander C-01 (V4 Pro)"),
      authority: {
        role: "commander",
        commanderId: "C-01",
        level: 1,
        color: "#7C3AED",
        supervision: "scope",
        skills: [{ skillId: "dev-loop-basic" }, { skillId: "layout-composition" }],
      },
    },
    0,
    100,
    148,
    148,
  );
  const w1Uid = pushNode(
    "n_sd_worker_a",
    "builtin:engineer",
    "worker",
    {
      label: L("并发工兵 A (Flash)", "Worker A (Flash)"),
      workspaceIsolation: "worktree",
      authority: { role: "worker", ownerCommanderId: "C-01" },
    },
    260,
    0,
    268,
    152,
  );
  const w2Uid = pushNode(
    "n_sd_worker_b",
    "builtin:engineer",
    "worker",
    {
      label: L("并发工兵 B (Flash)", "Worker B (Flash)"),
      workspaceIsolation: "worktree",
      authority: { role: "worker", ownerCommanderId: "C-01" },
    },
    260,
    265,
    268,
    152,
  );
  const qaUid = pushNode(
    "n_sd_verifier",
    "builtin:inspector",
    "judge",
    {
      label: L("独立质检官", "Independent Verifier"),
      joinPolicy: "AND",
      authority: { role: "supervisor", ownerCommanderId: "C-01" },
    },
    600,
    100,
    268,
    156,
  );
  const sinkUid = pushNode(
    "n_sd_delivery",
    "builtin:sink-artifact",
    "sink",
    { label: L("汇总交付", "Merged Delivery") },
    930,
    100,
    256,
    152,
  );
  pushEdge(cmdUid, w1Uid);
  pushEdge(cmdUid, w2Uid);
  pushEdge(w1Uid, qaUid);
  pushEdge(w2Uid, qaUid);
  pushEdge(qaUid, sinkUid);
  return {
    ops,
    positions,
    createdUids,
    label: L("已插入监督扩散 · 自动负载均衡编队", "Inserted Supervised Diffusion squad"),
  };
}
