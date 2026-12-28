/**
 * @calcite/copilot —— 0-LLM 场景建图配方库（DeepSeek 原生模型口径，严禁硬编码 Google/Gemini）。
 */

export interface ScenarioRecipe {
  id: string;
  title: string;
  summary: string;
  requiredPrefabs: string[];
  recommendedModels: Record<string, string>;
  pitfalls: string[];
  patchShorthand: Record<string, unknown>;
}

export const SCENARIO_RECIPES: Readonly<Record<string, ScenarioRecipe>> = {
  langgraph_react: {
    id: "langgraph_react",
    title: "Pure-Graph LangGraph ReAct Agent (Single-Turn Brain <-> ToolNode)",
    summary:
      "Explicit graph-level ReAct loop: single-turn DeepSeek brain routes tool_calls to 0-LLM ToolNode, merges role:'tool' messages into messages(append_by_id) blackboard, and returns via bounded return edge until final answer.",
    requiredPrefabs: [
      "builtin:source-task",
      "builtin:agent-llm-step",
      "builtin:tool-node",
      "builtin:state-reducer",
      "builtin:sink-preview",
    ],
    recommendedModels: {
      brain: "Use list_configured_models({ purpose: 'reasoning' }) — built-in DeepSeek IDs are deepseek-v4-pro / deepseek-flash (or omit model to use default).",
    },
    pitfalls: [
      "Declare blackboard slot 'messages' with valueType:'messages' and reducer:'append_by_id'.",
      "Set brain.overrides.stepMode='single_turn' and stateBinding:{ messagesKey:'messages', autoAppendMessages:true }.",
      "Conditional edges from brain MUST set conditionRoute:'tool_calls' (fromPort:'tool_calls') and conditionRoute:'final' (fromPort:'final').",
      "Return edge from tool-node -> brain MUST set kind:'return' with returnPolicy:{ resetMode:'warm', maxIterations:8 }.",
      "For multi-turn chat sessions, pass threadId in start_run or configure webhook trigger sessionKeyPath.",
    ],
    patchShorthand: {
      summary: "Build LangGraph ReAct agent loop (brain <-> tool-node + messages blackboard)",
      blackboard: [
        { key: "messages", title: "Conversation Messages", valueType: "messages", reducer: "append_by_id", initialValue: [] },
      ],
      nodes: [
        { uid: "src", prefabId: "builtin:source-task", label: "User Task" },
        {
          uid: "brain",
          prefabId: "builtin:agent-llm-step",
          label: "ReAct Brain",
          overrides: {
            tools: ["read", "write", "grep", "ls"],
            stateBinding: { messagesKey: "messages", autoAppendMessages: true },
          },
        },
        {
          uid: "tools",
          prefabId: "builtin:tool-node",
          label: "Tool Executor",
          overrides: {
            toolNode: { enabled: true, tools: ["read", "write", "grep", "ls"], parallel: true, messagesKey: "messages", autoReturn: true },
          },
        },
        { uid: "out", prefabId: "builtin:sink-preview", label: "Final Answer" },
      ],
      connect: [
        "src -> brain",
        "brain:tool_calls -> tools:in [conditional:tool_calls]",
        "tools:out -> brain:in [return:8]",
        "brain:final -> out:in [conditional:final]",
      ],
    },
  },
  langgraph_hitl_mapreduce: {
    id: "langgraph_hitl_mapreduce",
    title: "LangGraph HITL Breakpoint + Dynamic Map-Reduce Chamber (Send)",
    summary:
      "Structured planner (custom_schema) splits items -> parallel Map-Reduce chamber (mapMode) -> HITL interrupt breakpoint for human review/state edit -> final delivery.",
    requiredPrefabs: [
      "builtin:source-task",
      "builtin:agent",
      "builtin:chamber",
      "builtin:state-reducer",
      "builtin:sink-artifact",
    ],
    recommendedModels: {
      planner: "list_configured_models({ purpose: 'reasoning' }) (e.g. deepseek-v4-pro / deepseek-flash).",
    },
    pitfalls: [
      "Enable mapMode:{ enabled:true, maxConcurrency:4, onItemError:'collect_partial', inputJsonPath:'items' } on builtin:chamber.",
      "Any node supports HITL breakpoint via overrides.interrupt:{ before:true, allowEditPayload:true, editableStateKeys:[...] }.",
      "Use outputContract:{ mode:'custom_schema', jsonSchema:{...} } on planner so downstream mapMode always receives valid JSON.",
    ],
    patchShorthand: {
      summary: "Build HITL + Map-Reduce LangGraph pipeline",
      blackboard: [
        { key: "review_notes", title: "Review Notes", valueType: "markdown", reducer: "append", initialValue: "" },
      ],
      nodes: [
        { uid: "src", prefabId: "builtin:source-task", label: "Goal Input" },
        {
          uid: "planner",
          prefabId: "builtin:agent",
          label: "Task Splitter",
          overrides: {
            outputContract: {
              mode: "custom_schema",
              jsonSchema: { type: "object", properties: { items: { type: "array", items: { type: "string" } } }, required: ["items"] },
            },
          },
        },
        {
          uid: "map_chamber",
          prefabId: "builtin:chamber",
          label: "Parallel Map Chamber",
          overrides: {
            subgraph: { mode: "chamber", targetGraphId: "", inputMap: {}, outputMap: {}, mapMode: { enabled: true, maxConcurrency: 4, onItemError: "collect_partial", inputJsonPath: "items" } },
            interrupt: { before: true, allowEditPayload: true, editableStateKeys: ["review_notes"] },
          },
        },
        { uid: "out", prefabId: "builtin:sink-artifact", label: "Artifact Delivery" },
      ],
      connect: ["src -> planner", "planner -> map_chamber:in", "map_chamber:out -> out:in"],
    },
  },
  copywriting_image_video: {
    id: "copywriting_image_video",
    title: "Copywriting + Image Gen -> Automated Video Generation",
    summary:
      "DeepSeek storyboard copywriter (custom_schema JSON scenes) -> image generation (media-image) + optional voiceover (media-audio) -> local ffmpeg-static MP4 composition (media-video-compose) or API video gen (media-video) -> delivery.",
    requiredPrefabs: [
      "builtin:source-task",
      "builtin:agent",
      "builtin:media-image",
      "builtin:media-video-compose",
      "builtin:media-video",
      "builtin:media-audio",
      "builtin:sink-artifact",
      "builtin:sink-preview",
    ],
    recommendedModels: {
      copywriter: "list_configured_models({ purpose: 'general' }) — built-in DeepSeek (deepseek-v4-pro / deepseek-flash).",
      image: "list_configured_models({ modality: 'image' }) — NEVER use chat-only DeepSeek for media-image.",
      video: "Use builtin:media-video-compose for zero-API local ffmpeg-static MP4 composition (works offline!); or query list_configured_models({ modality: 'video' }) for builtin:media-video.",
    },
    pitfalls: [
      "Wire copywriter -> media-image:prompt, and media-image:images -> media-video-compose (or media-video:first_frame).",
      "Built-in DeepSeek models are chat/vision, NOT image/video generators; check list_configured_models({ modality: 'image' }) first, or use builtin:media-video-compose with allowTextSlideFallback:true.",
      "Set exportAttachments:true on builtin:sink-artifact so generated images/MP4 are exported cleanly.",
    ],
    patchShorthand: {
      summary: "Build Copywriting + Image Gen -> Automated Video Generation pipeline",
      nodes: [
        { uid: "src", prefabId: "builtin:source-task", label: "Creative Brief" },
        {
          uid: "copywriter",
          prefabId: "builtin:agent",
          label: "Copywriter & Storyboard",
          overrides: {
            persona: "Write punchy storyboard copy and detailed visual prompts as JSON { title, narration, imagePrompt, scenes[] }.",
          },
        },
        {
          uid: "draw",
          prefabId: "builtin:media-image",
          label: "Visual Generator",
          overrides: { mediaGen: { kind: "image", aspectRatio: "16:9", count: 1 } },
        },
        {
          uid: "compose",
          prefabId: "builtin:media-video-compose",
          label: "Video Composer (FFmpeg)",
          overrides: { videoCompose: { aspectRatio: "16:9", fps: 24, defaultSceneSec: 4, kenBurns: true, allowTextSlideFallback: true } },
        },
        {
          uid: "deliver",
          prefabId: "builtin:sink-artifact",
          label: "Video Delivery",
          overrides: { sink: { writeFile: true, outputPath: "out/video-summary.md", format: "markdown", exportAttachments: true } },
        },
      ],
      connect: [
        "src -> copywriter",
        "copywriter -> draw:prompt",
        "copywriter -> compose:scenes",
        "draw:images -> compose:images",
        "compose:video -> deliver:in",
      ],
    },
  },
  supervised_diffusion: {
    id: "supervised_diffusion",
    title: "Supervised Diffusion & Auto-Load-Balancing Swarm",
    summary:
      "Commander (C-01) with diffusionPolicy (least_loaded + ephemeral_burst + autoVerify) orchestrates worker pool (engineer/reader) and verifier (inspector) via governance_start + governance_dispatch_batch.",
    requiredPrefabs: [
      "builtin:source-task",
      "builtin:commander",
      "builtin:engineer",
      "builtin:reader",
      "builtin:inspector",
      "builtin:sink-artifact",
    ],
    recommendedModels: {
      commander: "list_configured_models({ purpose: 'reasoning' }) (e.g. deepseek-v4-pro).",
      workers: "list_configured_models({ purpose: 'fast' }) (e.g. deepseek-flash) for parallel load balancing.",
    },
    pitfalls: [
      "Configure commander.diffusionPolicy: { strategy: 'least_loaded', maxConcurrency: 4, backpressure: true, autoVerify: { enabled: true, maxAutoReworks: 2 } }.",
      "In governance mode, prefer Depth-1 ephemeral workers (ephemeral:<label> with disjoint ownedPaths) or pool:<prefabId> via governance_dispatch_batch.",
      "Every judge/inspector node MUST have at least one enabled inbound edge (E08) and explicit reject/pass wiring.",
    ],
    patchShorthand: {
      summary: "Build Supervised Diffusion Commander + Worker Pool + Verifier topology",
      nodes: [
        { uid: "src", prefabId: "builtin:source-task", label: "Mission Order" },
        {
          uid: "cmd_root",
          prefabId: "builtin:commander",
          label: "Commander C-01",
          overrides: {
            authority: { role: "commander", commanderId: "C-01", level: 1, scopeId: "C-01" },
            commander: {
              diffusionPolicy: { strategy: "least_loaded", maxConcurrency: 4, backpressure: true, autoVerify: { enabled: true, maxAutoReworks: 2 } },
            },
          },
        },
        { uid: "eng_1", prefabId: "builtin:engineer", label: "Worker Engineer 1" },
        { uid: "eng_2", prefabId: "builtin:engineer", label: "Worker Engineer 2" },
        { uid: "verify", prefabId: "builtin:inspector", label: "Verifier Inspector" },
        { uid: "deliver", prefabId: "builtin:sink-artifact", label: "Verified Delivery" },
      ],
      connect: [
        "src -> cmd_root",
        "cmd_root -> eng_1",
        "cmd_root -> eng_2",
        "eng_1 -> verify",
        "eng_2 -> verify",
        "verify -> deliver [conditional:pass]",
        "verify -> cmd_root [reject]",
      ],
    },
  },
};
