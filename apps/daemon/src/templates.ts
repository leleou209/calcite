/**
 * apps/daemon —— Wave 3 标准多循环/并行模板（W3-3）。
 *
 * 严格使用 `packages/prefab/src/builtins.ts` 真实存在的 11 个 builtin ID。
 * 布局使用 300×200 现代卡片尺寸 + 宽间距初始坐标（确保零重叠呼吸感）。
 *
 * —— 小P-A（Wave 3 Track A）
 */
import type {
  BlackboardSlotDef,
  EdgeDefV2,
  GraphLayoutDef,
  GraphTopologyDef,
  NodeInstanceDef,
} from "@calcite/contract";

export const TEMPLATE_NAMES = [
  "blank",
  "multi_loop_dev",
  "parallel_review",
  "assistant_to_delivery",
  "app_headless_flow",
  "zero_agent_local_app",
  "langgraph_react_agent",
  "copy_image_to_video",
  "supervised_diffusion_swarm",
] as const;
export type TemplateName = (typeof TEMPLATE_NAMES)[number];

export interface TemplateBuild {
  topology: GraphTopologyDef;
  layout: GraphLayoutDef;
}

const NODE_W = 300;
const NODE_H = 200;

function node(
  uid: string,
  prefabId: string,
  primitive: NodeInstanceDef["primitive"],
  overrides: NodeInstanceDef["overrides"],
): NodeInstanceDef {
  return {
    uid,
    prefabId,
    syncedPrefabVersion: 1,
    primitive,
    overrides,
    lifecycle: "active",
    execMode: "active",
  };
}

function edge(id: string, from: string, to: string, kind: EdgeDefV2["kind"], label?: string): EdgeDefV2 {
  return { id, from, to, kind, enabled: true, ...(label !== undefined ? { label } : {}) };
}

function slot(key: string, title: string): BlackboardSlotDef {
  return { key, title, valueType: "markdown", initialValue: "" };
}

function baseTopology(graphId: string, name: string, maxLoopCount: number): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: graphId,
    name,
    profileTags: ["wave3-template"],
    version: 1,
    maxLoopCount,
    blackboard: {},
    nodes: {},
    edges: {},
  };
}

export function isTemplateName(value: unknown): value is TemplateName {
  return typeof value === "string" && (TEMPLATE_NAMES as readonly string[]).includes(value);
}

/** 构造模板拓扑 + 初始布局（300×200 现代卡片宽间距坐标）。 */
export function buildTemplate(
  template: TemplateName,
  graphId: string,
  name: string,
): TemplateBuild | undefined {
  if (template === "blank" || !isTemplateName(template)) return undefined;

  if (template === "multi_loop_dev") {
    const topology = baseTopology(graphId, name, 3);
    topology.blackboard = {
      plan: slot("plan", "实施计划"),
      acceptance_notes: slot("acceptance_notes", "验收备注"),
    };
    topology.nodes = {
      n_source: node("n_source", "builtin:source-task", "source", { label: "任务输入" }),
      n_planner: node("n_planner", "builtin:planner", "worker", {
        label: "规划师",
        toolMode: "custom",
        tools: ["read", "grep", "find", "ls", "submit_plan", "blackboard_write"],
        blackboardWrites: ["plan"],
        persona:
          "将用户需求拆解为清晰可执行的文件清单与验收标准，必须调用 submit_plan 提交子任务清单，并调用 blackboard_write 写入黑板 plan 键。",
      }),
      n_engineer: node("n_engineer", "builtin:engineer", "worker", {
        label: "代码工程师",
        toolMode: "readwrite",
        snapshotBeforeRun: true,
        blackboardReads: ["plan"],
        persona:
          "按计划在工作区编写代码与单测，务必运行测试验证通过后再交付；若收到验收打回意见，逐条定位根因修复。",
      }),
      n_inspector: node("n_inspector", "builtin:inspector", "judge", {
        label: "质检员",
        toolMode: "readonly",
        blackboardReads: ["plan"],
        outputContract: {
          mode: "verdict",
          toolName: "judge_decision",
          acceptance: [
            "目标文件已真实落盘工作区",
            "自动化测试全部通过无报错",
            "边界条件与需求一致",
          ],
        },
        persona:
          "只读核查工作区代码与测试证据，逐条验证验收条款并调用 judge_decision 提交 PASS 或 REJECT（不通过必须给出具体可修复理由）。",
      }),
      n_sink: node("n_sink", "builtin:sink-artifact", "sink", {
        label: "交付产物",
        sink: { outputPath: "artifacts/delivery.md", format: "markdown" },
      }),
    };
    topology.edges = {
      e1: edge("e1", "n_source", "n_planner", "required"),
      e2: edge("e2", "n_planner", "n_engineer", "required"),
      e3: edge("e3", "n_engineer", "n_inspector", "required"),
      e4: edge("e4", "n_inspector", "n_engineer", "reject", "REJECT 回流"),
      e5: edge("e5", "n_inspector", "n_sink", "required"),
    };
    const layout: GraphLayoutDef = {
      schemaVersion: 1,
      graphId,
      nodes: {
        n_source: { x: 40, y: 240, w: NODE_W, h: NODE_H },
        n_planner: { x: 440, y: 140, w: NODE_W, h: NODE_H },
        n_engineer: { x: 840, y: 240, w: NODE_W, h: NODE_H },
        n_inspector: { x: 1240, y: 140, w: NODE_W, h: NODE_H },
        n_sink: { x: 1640, y: 240, w: NODE_W, h: NODE_H },
      },
    };
    return { topology, layout };
  }

  if (template === "assistant_to_delivery") {
    const topology = baseTopology(graphId, name, 3);
    topology.profileTags = ["wave5-template"];
    topology.blackboard = {
      plan: slot("plan", "需求规格与实施计划"),
      acceptance_notes: slot("acceptance_notes", "验收备注"),
    };
    topology.nodes = {
      n_source: node("n_source", "builtin:source-task", "source", { label: "任务输入" }),
      n_assistant: node("n_assistant", "builtin:assistant-spec", "worker", {
        label: "需求助手",
        toolMode: "readonly",
        tools: ["read", "grep", "find", "ls", "submit_spec", "ask_human"],
      }),
      n_planner: node("n_planner", "builtin:planner", "worker", {
        label: "规划师",
        toolMode: "custom",
        tools: ["read", "grep", "find", "ls", "submit_plan", "blackboard_write"],
        blackboardWrites: ["plan"],
        persona:
          "基于需求规格拆解为清晰可执行的文件清单与验收标准，必须调用 submit_plan 提交子任务清单，并调用 blackboard_write 写入黑板 plan 键。",
      }),
      n_engineer: node("n_engineer", "builtin:engineer", "worker", {
        label: "代码工程师",
        toolMode: "readwrite",
        snapshotBeforeRun: true,
        blackboardReads: ["plan"],
        persona:
          "按黑板 plan 在工作区编写代码与单测，务必运行测试验证通过后再交付；若收到验收打回意见，逐条定位根因修复。",
      }),
      n_inspector: node("n_inspector", "builtin:inspector", "judge", {
        label: "质检员",
        toolMode: "readonly",
        blackboardReads: ["plan"],
        outputContract: {
          mode: "verdict",
          toolName: "judge_decision",
          acceptance: [
            "目标文件已真实落盘工作区",
            "自动化测试全部通过无报错",
            "边界条件与需求一致",
          ],
        },
        persona:
          "只读核查工作区代码与测试证据，逐条验证验收条款并调用 judge_decision 提交 PASS 或 REJECT（不通过必须给出具体可修复理由）。",
      }),
      n_sink: node("n_sink", "builtin:sink-artifact", "sink", {
        label: "交付产物",
        sink: { outputPath: "artifacts/delivery.md", format: "markdown" },
      }),
    };
    topology.edges = {
      e1: edge("e1", "n_source", "n_assistant", "required"),
      e2: edge("e2", "n_assistant", "n_planner", "required"),
      e3: edge("e3", "n_planner", "n_engineer", "required"),
      e4: edge("e4", "n_engineer", "n_inspector", "required"),
      e5: edge("e5", "n_inspector", "n_engineer", "reject", "REJECT 回流"),
      e6: edge("e6", "n_inspector", "n_sink", "required"),
    };
    const layout: GraphLayoutDef = {
      schemaVersion: 1,
      graphId,
      nodes: {
        n_source: { x: 40, y: 240, w: NODE_W, h: NODE_H },
        n_assistant: { x: 440, y: 240, w: NODE_W, h: NODE_H },
        n_planner: { x: 840, y: 240, w: NODE_W, h: NODE_H },
        n_engineer: { x: 1240, y: 120, w: NODE_W, h: NODE_H },
        n_inspector: { x: 1640, y: 360, w: NODE_W, h: NODE_H },
        n_sink: { x: 2040, y: 240, w: NODE_W, h: NODE_H },
      },
    };
    return { topology, layout };
  }

  if (template === "app_headless_flow") {
    const topology = baseTopology(graphId, name, 2);
    topology.profileTags = ["app-headless", "cua-mcp"];
    topology.blackboard = {
      app_context: slot("app_context", "应用现场感知与手册摘要"),
      action_plan: slot("action_plan", "语义理解与安全执行计划"),
      execution_report: slot("execution_report", "无头执行与验真结果"),
    };
    topology.nodes = {
      n_source: node("n_source", "builtin:source-task", "source", { label: "任务输入" }),
      n_observer: node("n_observer", "builtin:planner", "worker", {
        label: "应用感知与手册读取",
        toolMode: "custom",
        mcpServers: ["cua-driver"],
        tools: ["vault_tree", "vault_search", "vault_read", "kb_list", "kb_search", "kb_read", "blackboard_write"],
        blackboardWrites: ["app_context"],
        persona:
          "你是无头应用感知专员。先调用 vault_search / vault_read 与 kb_read 查阅《应用无头操控总纲》及目标应用的《应用控制说明》手册，再通过 mcp__cua-driver__*（按手册优选纯后台 UIA 或 WGC 后台截屏；仅在窗口最小化时先 bring_to_front 恢复）读取目标应用的 pid、window_id、当前页面内容与关键状态，调用 blackboard_write 写入 app_context 供下游决策。",
      }),
      n_decider: node("n_decider", "builtin:planner", "worker", {
        label: "理解与安全决策",
        toolMode: "custom",
        tools: ["vault_read", "kb_read", "blackboard_read", "blackboard_write"],
        blackboardReads: ["app_context"],
        blackboardWrites: ["action_plan"],
        persona:
          "你是语义理解与安全决策专员。读取黑板 app_context 与任务输入，深度理解当前应用内容并制定最小化、确定性的执行步骤。必须严格遵守应用手册中的安全红线（如微信外发仅允许命中白名单「文件传输助手」、禁止向真实联系人/群聊外发、禁止删除/支付/破坏用户状态），调用 blackboard_write 写入 action_plan。",
      }),
      n_executor: node("n_executor", "builtin:engineer", "worker", {
        label: "无头执行与验真",
        toolMode: "custom",
        mcpServers: ["cua-driver"],
        tools: ["vault_read", "vault_write", "vault_append", "kb_read", "kb_record", "blackboard_read", "blackboard_write"],
        blackboardReads: ["app_context", "action_plan"],
        blackboardWrites: ["execution_report"],
        persona:
          "你是无头应用执行与验真专员。严格按照黑板 action_plan 调用 mcp__cua-driver__* 执行动作：凡涉及改状态的多步写事务（如微信切换会话/剪贴板粘贴/发送，或网易云切页操作），必须先调用 app_lease_acquire({ app, holdClipboard }) 获取该应用的原子事务排他锁（微信发消息必设 holdClipboard:true），执行并调用 get_window_state 验真后立刻 app_lease_release({ app }) 释放锁，杜绝多 Agent 并发踩踏；如发现新的控件规律或避坑经验，主动用 vault_append 或 kb_record 回写至对应应用控制手册。最终将客观验真报告写入 execution_report。",
      }),
      n_sink: node("n_sink", "builtin:sink-artifact", "sink", {
        label: "执行报告",
        sink: { outputPath: "artifacts/app-headless-report.md", format: "markdown" },
      }),
    };
    topology.edges = {
      e1: edge("e1", "n_source", "n_observer", "required"),
      e2: edge("e2", "n_observer", "n_decider", "required"),
      e3: edge("e3", "n_decider", "n_executor", "required"),
      e4: edge("e4", "n_executor", "n_sink", "required"),
    };
    const layout: GraphLayoutDef = {
      schemaVersion: 1,
      graphId,
      nodes: {
        n_source: { x: 40, y: 240, w: NODE_W, h: NODE_H },
        n_observer: { x: 440, y: 240, w: NODE_W, h: NODE_H },
        n_decider: { x: 840, y: 240, w: NODE_W, h: NODE_H },
        n_executor: { x: 1240, y: 240, w: NODE_W, h: NODE_H },
        n_sink: { x: 1640, y: 240, w: NODE_W, h: NODE_H },
      },
    };
    return { topology, layout };
  }

  if (template === "zero_agent_local_app") {
    const topology = baseTopology(graphId, name, 3);
    topology.profileTags = ["wave29-template", "zero-agent-app"];
    topology.blackboard = {
      app_state: {
        key: "app_state",
        title: "应用持久状态",
        valueType: "json",
        initialValue: { notes: [], updatedAt: 0 },
        persistAcrossRuns: true,
      },
    };
    topology.nodes = {
      n_backend: node("n_backend", "builtin:work-terminal", "script", {
        label: "本地应用后端",
        workTerminal: {
          steps: [
            {
              id: "boot",
              label: "启动本地服务",
              command: "node -e \"require('http').createServer((q,s)=>{s.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});s.end('<h1>Calcite 0-Agent App Live</h1>')}).listen(4173,'127.0.0.1',()=>console.log('READY http://127.0.0.1:4173'))\"",
              longRunning: true,
              timeoutMs: 15_000,
            },
          ],
          readiness: { kind: "stdout_regex", pattern: "READY http://127\\.0\\.0\\.1:(\\d+)" },
          stallTimeoutMs: 60_000,
        },
      }),
      n_frontend: node("n_frontend", "builtin:work-browser", "script", {
        label: "独立应用窗口",
        workBrowser: {
          displayMode: "standalone_window",
          sourceMode: "port_watch",
          lifecycleMode: "live_host",
          watchPort: 4173,
          watchPath: "/",
        },
      }),
      n_recover: node("n_recover", "builtin:loop-goback", "script", {
        label: "停滞冷重启",
        flowLoop: { role: "go_back", mode: "count", maxIterations: 5 },
      }),
    };
    topology.edges = {
      e_live: { id: "e_live", from: "n_backend", fromPort: "sustained", to: "n_frontend", toPort: "url", kind: "required", enabled: true, label: "就绪地址" },
      e_stall: { id: "e_stall", from: "n_backend", fromPort: "stalled", to: "n_recover", toPort: "in", kind: "conditional", conditionRoute: "stalled", enabled: true, label: "停滞触发" },
      e_ret: { id: "e_ret", from: "n_recover", fromPort: "return", to: "n_backend", kind: "return", enabled: true, label: "冷重启", returnPolicy: { resetMode: "cold", maxIterations: 5, cooldownMs: 1_500 } },
    };
    const layout: GraphLayoutDef = {
      schemaVersion: 1,
      graphId,
      nodes: {
        n_backend: { x: 80, y: 180, w: NODE_W, h: NODE_H },
        n_frontend: { x: 500, y: 120, w: NODE_W, h: NODE_H },
        n_recover: { x: 500, y: 380, w: NODE_W, h: NODE_H },
      },
    };
    return { topology, layout };
  }

  if (template === "langgraph_react_agent") {
    const topology = baseTopology(graphId, name, 10);
    topology.profileTags = ["scenario-1", "langgraph-agent", "deepseek-ready"];
    topology.blackboard = {
      messages: {
        key: "messages",
        title: "对话历史（Messages）",
        valueType: "messages",
        reducer: "append_by_id",
        initialValue: [],
      },
      step_count: {
        key: "step_count",
        title: "推理步数",
        valueType: "json",
        reducer: "replace",
        initialValue: 0,
      },
    };
    topology.nodes = {
      n_source: node("n_source", "builtin:source-task", "source", { label: "任务输入" }),
      n_brain: node("n_brain", "builtin:agent-llm-step", "worker", {
        label: "单步大脑（DeepSeek）",
        toolMode: "custom",
        tools: ["read", "write", "edit", "ls", "grep", "find"],
        stepMode: "single_turn",
        stateBinding: { messagesKey: "messages", autoAppendMessages: true },
        persona:
          "你是基于图编排的 LangGraph 风格单步推理大脑。结合黑板 messages 历史与当前任务，" +
          "需要读写/检索工作区时发起工具调用（交由下游 ToolNode 审批执行后回传），信息完备时直接给出清晰完整的最终答复。",
      }),
      n_tools: node("n_tools", "builtin:tool-node", "script", {
        label: "工具执行（带中断审批）",
        toolNode: {
          enabled: true,
          tools: ["read", "write", "edit", "ls", "grep", "find"],
          messagesKey: "messages",
          autoReturn: true,
        },
        interrupt: {
          before: true,
          promptTemplate: "确认执行模型请求的工具调用？可在审批界面编辑状态或修改载荷。",
          allowEditPayload: true,
          editableStateKeys: ["messages"],
        },
      }),
      n_state: node("n_state", "builtin:state-reducer", "script", {
        label: "状态归约与记忆裁剪",
        script: {
          runtime: "system",
          command: "",
          systemOp: "state_patch",
          systemParams: {
            stateOps: [
              { key: "step_count", op: "increment", delta: 1 },
              { key: "messages", op: "trim_messages", maxItems: 24 },
            ],
          },
        },
      }),
      n_sink: node("n_sink", "builtin:sink-artifact", "sink", {
        label: "最终答复产物",
        sink: { outputPath: "artifacts/langgraph-answer.md", format: "markdown" },
      }),
    };
    topology.edges = {
      e1: { id: "e1", from: "n_source", to: "n_brain", toPort: "in", kind: "required", enabled: true },
      e2: {
        id: "e2",
        from: "n_brain",
        fromPort: "tool_calls",
        to: "n_tools",
        toPort: "in",
        kind: "conditional",
        conditionRoute: "tool_calls",
        enabled: true,
        label: "tool_calls",
      },
      e3: {
        id: "e3",
        from: "n_tools",
        fromPort: "out",
        to: "n_brain",
        toPort: "in",
        kind: "return",
        enabled: true,
        label: "工具回传",
        returnPolicy: { resetMode: "warm", maxIterations: 10 },
      },
      e4: {
        id: "e4",
        from: "n_brain",
        fromPort: "final",
        to: "n_state",
        toPort: "in",
        kind: "conditional",
        conditionRoute: "final",
        enabled: true,
        label: "final",
      },
      e5: {
        id: "e5",
        from: "n_state",
        fromPort: "out",
        to: "n_sink",
        toPort: "in",
        kind: "required",
        enabled: true,
      },
    };
    const layout: GraphLayoutDef = {
      schemaVersion: 1,
      graphId,
      nodes: {
        n_source: { x: 40, y: 240, w: NODE_W, h: NODE_H },
        n_brain: { x: 440, y: 240, w: NODE_W, h: NODE_H },
        n_state: { x: 860, y: 80, w: NODE_W, h: NODE_H },
        n_tools: { x: 860, y: 400, w: NODE_W, h: NODE_H },
        n_sink: { x: 1280, y: 80, w: NODE_W, h: NODE_H },
      },
    };
    return { topology, layout };
  }

  if (template === "copy_image_to_video") {
    const topology = baseTopology(graphId, name, 3);
    topology.profileTags = ["scenario-2", "copy-image-video", "deepseek-ready"];
    topology.blackboard = {
      storyboard: {
        key: "storyboard",
        title: "分镜脚本 JSON",
        valueType: "json",
        reducer: "replace",
        initialValue: null,
      },
    };
    const inlineGraphId = `${graphId}_scene_chamber`;
    const inlineGraph: GraphTopologyDef = {
      schemaVersion: 2,
      id: inlineGraphId,
      name: "分镜并行出图与配音",
      profileTags: ["chamber-map-reduce"],
      version: 1,
      maxLoopCount: 2,
      blackboard: {},
      nodes: {
        __chamber_in__: {
          uid: "__chamber_in__",
          primitive: "source",
          lifecycle: "active",
          execMode: "active",
          overrides: {
            label: "单镜输入总排",
            toolMode: "none",
            tools: [],
            source: { active: true, supply: "infinite", mode: "text", defaultContent: "" },
            ports: {
              inputs: [],
              outputs: [{ id: "in", label: "单镜 JSON", dataType: "json", role: "normal" }],
            },
          },
        },
        c_unpack: node("c_unpack", "builtin:bundle-unpack", "script", {
          label: "提取画面词与旁白",
          bundleOps: {
            mode: "unpack",
            unpackStrategy: "by_field",
            unpackFields: ["imagePrompt", "narration"],
          },
          ports: {
            inputs: [{ id: "in", label: "单镜 JSON", dataType: "any", role: "required" }],
            outputs: [
              { id: "imagePrompt", label: "画面提示词", dataType: "text", role: "normal" },
              { id: "narration", label: "旁白文案", dataType: "text", role: "normal" },
            ],
          },
        }),
        c_image: node("c_image", "builtin:media-image", "worker", {
          label: "分镜绘图",
          mediaGen: {
            kind: "image",
            aspectRatio: "16:9",
            count: 1,
            outputDir: "outputs/storyboard-frames",
          },
        }),
        c_audio: node("c_audio", "builtin:media-audio", "worker", {
          label: "分镜旁白（离线 TTS）",
          provider: "local_tts",
          mediaGen: {
            kind: "audio",
            voice: "default",
            speed: 1,
            audioFormat: "wav",
            outputDir: "outputs/storyboard-audio",
          },
        }),
        c_pack: node("c_pack", "builtin:bundle-pack", "script", {
          label: "打包单镜图音",
          bundleOps: { mode: "pack", packStrategy: "packet" },
        }),
        __chamber_out__: {
          uid: "__chamber_out__",
          primitive: "sink",
          lifecycle: "active",
          execMode: "active",
          overrides: {
            label: "单镜输出总排",
            toolMode: "none",
            tools: [],
            sink: { writeFile: false, outputPath: "", format: "raw" },
            ports: {
              inputs: [{ id: "out", label: "单镜成品", dataType: "any", role: "required", multiple: true }],
              outputs: [],
            },
          },
        },
      },
      edges: {
        ce1: { id: "ce1", from: "__chamber_in__", fromPort: "in", to: "c_unpack", toPort: "in", kind: "required", enabled: true },
        ce2: { id: "ce2", from: "c_unpack", fromPort: "imagePrompt", to: "c_image", toPort: "prompt", kind: "required", enabled: true },
        ce3: { id: "ce3", from: "c_unpack", fromPort: "narration", to: "c_audio", toPort: "text", kind: "required", enabled: true },
        ce4: { id: "ce4", from: "c_image", fromPort: "images", to: "c_pack", toPort: "item_1", kind: "required", enabled: true },
        ce5: { id: "ce5", from: "c_audio", fromPort: "audio", to: "c_pack", toPort: "item_2", kind: "required", enabled: true },
        ce6: { id: "ce6", from: "c_pack", fromPort: "bundle", to: "__chamber_out__", toPort: "out", kind: "required", enabled: true },
      },
    };
    const inlineLayout: GraphLayoutDef = {
      schemaVersion: 1,
      graphId: inlineGraphId,
      nodes: {
        __chamber_in__: { x: 40, y: 200, w: 180, h: 140 },
        c_unpack: { x: 300, y: 200, w: NODE_W, h: NODE_H },
        c_image: { x: 680, y: 60, w: NODE_W, h: NODE_H },
        c_audio: { x: 680, y: 340, w: NODE_W, h: NODE_H },
        c_pack: { x: 1060, y: 200, w: NODE_W, h: NODE_H },
        __chamber_out__: { x: 1440, y: 200, w: 180, h: 140 },
      },
    };

    topology.nodes = {
      n_source: node("n_source", "builtin:source-task", "source", {
        label: "视频主题与创意输入",
        source: {
          active: true,
          supply: "infinite",
          mode: "text",
          defaultContent: "制作一段 3 镜头科技感短视频：介绍方解石（Calcite）多 Agent 画布如何将灵感自动生成图文与成片。",
        },
      }),
      n_writer: node("n_writer", "builtin:agent", "worker", {
        label: "分镜文案编剧（DeepSeek）",
        toolMode: "custom",
        tools: ["blackboard_write"],
        snapshotBeforeRun: false,
        blackboardWrites: ["storyboard"],
        outputContract: {
          mode: "custom_schema",
          toolName: "submit_structured_output",
          jsonSchema: {
            type: "object",
            required: ["title", "scenes"],
            properties: {
              title: { type: "string", minLength: 1 },
              scenes: {
                type: "array",
                minItems: 1,
                items: {
                  type: "object",
                  required: ["narration", "imagePrompt", "durationSec"],
                  properties: {
                    narration: { type: "string", minLength: 1 },
                    imagePrompt: { type: "string", minLength: 1 },
                    durationSec: { type: "number", minimum: 1, maximum: 20 },
                  },
                },
              },
            },
          },
        },
        persona:
          "你是短视频分镜编剧。根据主题创作 3–5 个紧凑镜头：每镜包含中文旁白/字幕（narration）、" +
          "高质量英文画面描述（imagePrompt）与建议时长（durationSec，3–6 秒）。" +
          "请调用 submit_structured_output 提交符合 Schema 的分镜 JSON，并可同步写入黑板 storyboard。",
      }),
      n_scene_chamber: node("n_scene_chamber", "builtin:chamber", "subgraph", {
        label: "并行分镜出图+配音（Map-Reduce）",
        ports: {
          inputs: [{ id: "in", label: "分镜脚本", dataType: "any", role: "required", multiple: true }],
          outputs: [
            { id: "out", label: "分镜成品包", dataType: "any", role: "normal" },
            { id: "manifest", label: "成片分镜清单", dataType: "json", role: "normal" },
          ],
        },
        subgraph: {
          mode: "chamber",
          targetGraphId: "",
          inputMap: {},
          outputMap: {},
          mapMode: {
            enabled: true,
            maxConcurrency: 3,
            onItemError: "collect_partial",
            inputJsonPath: "scenes",
          },
          inlineGraph,
          inlineLayout,
        },
      }),
      n_compose: node("n_compose", "builtin:media-video-compose", "script", {
        label: "FFmpeg 自动成片合成",
        videoCompose: {
          aspectRatio: "16:9",
          fps: 24,
          defaultSceneSec: 4,
          transition: "fade",
          transitionDurationSec: 0.5,
          kenBurns: true,
          burnSubtitles: false,
          outputPath: "outputs/videos/composed-{{timestamp}}.mp4",
          allowTextSlideFallback: true,
        },
      }),
      n_sink: node("n_sink", "builtin:sink-artifact", "sink", {
        label: "成片交付落盘",
        sink: {
          outputPath: "outputs/videos/delivery.md",
          format: "markdown",
          exportAttachments: true,
        },
      }),
      n_preview: node("n_preview", "builtin:sink-preview", "sink", {
        label: "成片实时预览",
        sink: {
          previewMode: "markdown",
          writeFile: false,
          outputPath: "",
        },
      }),
    };
    topology.edges = {
      e1: { id: "e1", from: "n_source", to: "n_writer", kind: "required", enabled: true },
      e2: { id: "e2", from: "n_writer", to: "n_scene_chamber", toPort: "in", kind: "required", enabled: true, label: "分镜列表" },
      e3: { id: "e3", from: "n_scene_chamber", fromPort: "manifest", to: "n_compose", toPort: "scenes", kind: "required", enabled: true, label: "分镜图音清单" },
      e4: { id: "e4", from: "n_writer", to: "n_compose", toPort: "subtitles", kind: "optional", enabled: true, label: "字幕与时长" },
      e5: { id: "e5", from: "n_compose", fromPort: "video", to: "n_sink", toPort: "in", kind: "required", enabled: true, label: "MP4 落盘" },
      e6: { id: "e6", from: "n_compose", fromPort: "video", to: "n_preview", toPort: "in", kind: "required", enabled: true, label: "成片预览" },
    };
    const layout: GraphLayoutDef = {
      schemaVersion: 1,
      graphId,
      nodes: {
        n_source: { x: 40, y: 240, w: NODE_W, h: NODE_H },
        n_writer: { x: 440, y: 240, w: NODE_W, h: NODE_H },
        n_scene_chamber: { x: 840, y: 240, w: NODE_W, h: NODE_H },
        n_compose: { x: 1260, y: 240, w: NODE_W, h: NODE_H },
        n_sink: { x: 1680, y: 80, w: NODE_W, h: NODE_H },
        n_preview: { x: 1680, y: 400, w: NODE_W, h: NODE_H },
      },
    };
    return { topology, layout };
  }

  if (template === "supervised_diffusion_swarm") {
    const topology = baseTopology(graphId, name, 3);
    topology.profileTags = ["scenario-3", "supervised-diffusion", "deepseek-ready"];
    topology.blackboard = {
      mission_plan: slot("mission_plan", "指挥官拆解计划与分工"),
      review_notes: slot("review_notes", "质检评审与返工记录"),
    };
    topology.nodes = {
      n_source: node("n_source", "builtin:source-task", "source", { label: "任务目标输入" }),
      n_commander: node("n_commander", "builtin:commander", "worker", {
        label: "辖区指挥官（C-01 · 自动扩散负载均衡）",
        blackboardWrites: ["mission_plan"],
        authority: {
          role: "commander",
          commanderId: "C-01",
          level: 1,
          color: "#7C3AED",
          supervision: "scope",
          skills: [
            { skillId: "dev-loop-basic" },
            { skillId: "layout-composition" },
          ],
        },
        commander: {
          currentOrder: "",
          goals: [],
          plan: "",
          report: "",
          memory: "",
          mistakeBook: "",
          status: "idle",
          diffusionPolicy: {
            strategy: "ephemeral_burst",
            maxConcurrency: 4,
            backpressure: true,
            autoVerify: {
              enabled: true,
              prefabId: "builtin:inspector",
              maxAutoReworks: 2,
            },
          },
        },
        persona:
          "你是辖区指挥官（C-01）。将复杂任务拆解为边界清晰、可并行执行的子任务写入黑板 mission_plan，" +
          "并依据负载与工作区隔离策略在辖区工人池间动态派发；在治理闭环下协调质检验收与自动返工。",
      }),
      n_worker_1: node("n_worker_1", "builtin:engineer", "worker", {
        label: "辖区工程师 #1",
        toolMode: "readwrite",
        workspaceIsolation: "worktree",
        snapshotBeforeRun: true,
        blackboardReads: ["mission_plan"],
        authority: {
          role: "worker",
          ownerCommanderId: "C-01",
        },
        persona:
          "你是 C-01 辖区的并行执行工程师 #1。阅读黑板 mission_plan 中分配给本分支的子任务，在隔离工作树中完成实现与测试验证。",
      }),
      n_worker_2: node("n_worker_2", "builtin:engineer", "worker", {
        label: "辖区工程师 #2",
        toolMode: "readwrite",
        workspaceIsolation: "worktree",
        snapshotBeforeRun: true,
        blackboardReads: ["mission_plan"],
        authority: {
          role: "worker",
          ownerCommanderId: "C-01",
        },
        persona:
          "你是 C-01 辖区的并行执行工程师 #2。阅读黑板 mission_plan 中分配给本分支的子任务，在隔离工作树中完成实现与测试验证。",
      }),
      n_verifier: node("n_verifier", "builtin:inspector", "judge", {
        label: "辖区监督质检员",
        toolMode: "readonly",
        joinPolicy: "AND",
        blackboardReads: ["mission_plan"],
        blackboardWrites: ["review_notes"],
        authority: {
          role: "supervisor",
          ownerCommanderId: "C-01",
        },
        outputContract: {
          mode: "verdict",
          toolName: "judge_decision",
          acceptance: [
            "辖区并行分支产物均已真实落盘且无冲突",
            "核心逻辑与自动化测试全部通过",
            "满足指挥官 mission_plan 中的验收要求",
          ],
        },
        persona:
          "你是 C-01 辖区监督质检员。只读核验所有并行工程师的交付产物与测试证据，将评审纪要写入 review_notes，并调用 judge_decision 提交 PASS 或 REJECT。",
      }),
      n_sink: node("n_sink", "builtin:sink-artifact", "sink", {
        label: "辖区总交付产物",
        sink: { outputPath: "artifacts/diffusion-delivery.md", format: "markdown" },
      }),
    };
    topology.edges = {
      e1: edge("e1", "n_source", "n_commander", "required"),
      e2: edge("e2", "n_commander", "n_worker_1", "required", "派单 #1"),
      e3: edge("e3", "n_commander", "n_worker_2", "required", "派单 #2"),
      e4: edge("e4", "n_worker_1", "n_verifier", "required"),
      e5: edge("e5", "n_worker_2", "n_verifier", "required"),
      e6: edge("e6", "n_verifier", "n_worker_1", "reject", "REJECT 返工"),
      e7: edge("e7", "n_verifier", "n_sink", "required", "验收交付"),
    };
    const layout: GraphLayoutDef = {
      schemaVersion: 1,
      graphId,
      nodes: {
        n_source: { x: 40, y: 240, w: NODE_W, h: NODE_H },
        n_commander: { x: 440, y: 240, w: NODE_W, h: NODE_H },
        n_worker_1: { x: 860, y: 80, w: NODE_W, h: NODE_H },
        n_worker_2: { x: 860, y: 400, w: NODE_W, h: NODE_H },
        n_verifier: { x: 1280, y: 240, w: NODE_W, h: NODE_H },
        n_sink: { x: 1680, y: 240, w: NODE_W, h: NODE_H },
      },
    };
    return { topology, layout };
  }

  // parallel_review
  const topology = baseTopology(graphId, name, 3);
  topology.blackboard = {
    plan: slot("plan", "实施计划"),
    review_notes: slot("review_notes", "评审备注"),
  };
  topology.nodes = {
    n_source: node("n_source", "builtin:source-task", "source", { label: "任务输入" }),
    n_worker_a: node("n_worker_a", "builtin:engineer", "worker", {
      label: "并行工程师 A",
      toolMode: "readwrite",
      workspaceIsolation: "worktree",
      snapshotBeforeRun: true,
      blackboardWrites: ["plan"],
    }),
    n_worker_b: node("n_worker_b", "builtin:engineer", "worker", {
      label: "并行工程师 B",
      toolMode: "readwrite",
      workspaceIsolation: "worktree",
      snapshotBeforeRun: true,
      blackboardWrites: ["plan"],
    }),
    n_inspector: node("n_inspector", "builtin:inspector", "judge", {
      label: "汇合质检员",
      toolMode: "readonly",
      joinPolicy: "AND",
      blackboardReads: ["plan"],
      outputContract: {
        mode: "verdict",
        toolName: "judge_decision",
        acceptance: ["两个并行分支产物均已落盘", "自动化测试全部通过"],
      },
    }),
    n_sink: node("n_sink", "builtin:sink-artifact", "sink", {
      label: "交付产物",
      sink: { outputPath: "artifacts/delivery.md", format: "markdown" },
    }),
  };
  topology.edges = {
    e1: edge("e1", "n_source", "n_worker_a", "required"),
    e2: edge("e2", "n_source", "n_worker_b", "required"),
    e3: edge("e3", "n_worker_a", "n_inspector", "required"),
    e4: edge("e4", "n_worker_b", "n_inspector", "required"),
    e5: edge("e5", "n_inspector", "n_worker_a", "reject", "REJECT 回流"),
    e6: edge("e6", "n_inspector", "n_sink", "required"),
  };
  const layout: GraphLayoutDef = {
    schemaVersion: 1,
    graphId,
    nodes: {
      n_source: { x: 40, y: 240, w: NODE_W, h: NODE_H },
      n_worker_a: { x: 460, y: 80, w: NODE_W, h: NODE_H },
      n_worker_b: { x: 460, y: 400, w: NODE_W, h: NODE_H },
      n_inspector: { x: 880, y: 240, w: NODE_W, h: NODE_H },
      n_sink: { x: 1300, y: 240, w: NODE_W, h: NODE_H },
    },
  };
  return { topology, layout };
}
