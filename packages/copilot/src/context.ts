/**
 * @calcite/copilot —— 紧凑上下文构建器。
 *
 * 单源：docs/specs/04-copilot-rpc-and-daemon.md §1.2。
 * 铁律：只灌入模型决策必需的最小信息，绝不把冗长 persona / 历史留档 / 完整 config
 * 塞进 Prompt；节点详情由模型按需调 `inspect_node(uid)` 读取。
 *
 * —— 小P（M5 · @calcite/copilot）
 */
import {
  defaultPortsForPrimitive,
  resolveNodeClass,
  resolvePrefabAssetKind,
  type GraphDiagnostic,
  type GraphTopologyDef,
  type NodeClassId,
  type NodeConfig,
  type NodePrefabDef,
  type PrefabAssetKind,
} from "@calcite/contract";
import { diagnoseGraphV2, isChamberBusUid, isChamberNode } from "@calcite/graph";
import type { PrefabListFilter, PrefabRegistry } from "@calcite/prefab";

/** 图包读取端口（@calcite/graph 的 GraphPackageStore 天然满足）。 */
export interface CopilotGraphStore {
  loadTopology(graphId: string): GraphTopologyDef | undefined;
}

/** 预制件读取端口（@calcite/prefab 的 PrefabRegistry 天然满足）。 */
export interface CopilotPrefabSource {
  list(filter?: PrefabListFilter): NodePrefabDef[];
  get(prefabId: string): NodePrefabDef | undefined;
}

/**
 * 单条预制件 JSON 预算（字节）。
 * 早期 120 字节对中文/emoji 名称过紧，会把一句话描述挤成空串，故放宽到 240。
 */
export const PREFAB_ENTRY_BUDGET_BYTES = 240;

/** 预制件名称最大字符数（按 Unicode 码点计，避免切裂 emoji / 中文）。 */
const PREFAB_NAME_MAX_CHARS = 14;

/** 精简预制件目录条目（单条 JSON ≤ PREFAB_ENTRY_BUDGET_BYTES 字节）。 */
export interface CopilotPrefabEntry {
  id: string;
  name: string;
  primitive: string;
  nodeClass: NodeClassId;
  assetKind?: PrefabAssetKind;
  toolMode: string;
  outputMode: string;
  oneLineDesc: string;
}

export interface CopilotNodeEntry {
  uid: string;
  prefabId?: string;
  primitive: string;
  nodeClass: NodeClassId;
  label: string;
  execMode: string;
  overridesKeys: string[];
  isChamber?: true;
  chamberInnerCount?: number;
  inPorts?: string[];
  outPorts?: string[];
}

export interface CopilotEdgeEntry {
  id: string;
  from: string;
  to: string;
  fromPort?: string;
  toPort?: string;
  kind: string;
  conditionRoute?: string;
}

export interface CopilotGraphSummary {
  id: string;
  version: number;
  blackboardKeys: string[];
  nodes: CopilotNodeEntry[];
  edges: CopilotEdgeEntry[];
}

export interface CopilotContext {
  graph: CopilotGraphSummary | null;
  prefabs: CopilotPrefabEntry[];
  diagnostics?: GraphDiagnostic[];
}

/** 按 UTF-8 字节截断（不切裂多字节字符）。 */
function truncateBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  return Buffer.from(text, "utf8").subarray(0, Math.max(0, maxBytes)).toString("utf8");
}

/** 按 Unicode 码点截断（绝不切裂中文 / emoji），超出时补省略号。 */
function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

/**
 * 压缩单个预制件：只保留决策字段。
 * 目标：整条 JSON ≤ PREFAB_ENTRY_BUDGET_BYTES；name 按码点截断（14 字符），
 * 剩余预算全给一句话描述，且只要原文有描述就绝不返回空串。
 * 当内置件 id/枚举本身超过该预算时，保留不可截断的身份字段（绝不截断 id / primitive）。
 */
export function compactPrefab(def: NodePrefabDef): CopilotPrefabEntry {
  const outputMode = def.defaults?.outputContract?.mode ?? "text";
  const toolMode = def.defaults?.toolMode ?? "custom";
  const nodeClass = resolveNodeClass(def.primitive, def.defaults);
  const assetKind = resolvePrefabAssetKind(def);
  const entry: CopilotPrefabEntry = {
    id: def.id,
    name: truncateChars(def.name.replace(/\s+/g, " ").trim(), PREFAB_NAME_MAX_CHARS),
    primitive: def.primitive,
    nodeClass,
    ...(assetKind !== "node" ? { assetKind } : {}),
    toolMode,
    outputMode,
    oneLineDesc: "",
  };
  // 剩余字节全部分给一句话描述：优先使用紧凑英文 canonical（token 效率高），自定义 ws:* 回落到完整用户描述。
  const remaining = PREFAB_ENTRY_BUDGET_BYTES - Buffer.byteLength(JSON.stringify(entry), "utf8");
  const canonicalNameEn = def.canonical?.nameEn?.replace(/\s+/g, " ").trim() ?? "";
  const canonicalDescEn = def.canonical?.descriptionEn?.replace(/\s+/g, " ").trim() ?? "";
  const fallbackDesc = def.description.replace(/\s+/g, " ").trim();
  const combinedEn =
    canonicalNameEn.length > 0 && canonicalDescEn.length > 0
      ? `${canonicalNameEn}: ${canonicalDescEn}`
      : canonicalDescEn;
  const preferredDesc =
    canonicalDescEn.length > 0
      ? Buffer.byteLength(combinedEn, "utf8") <= remaining
        ? combinedEn
        : canonicalDescEn
      : fallbackDesc;
  if (remaining > 4 && preferredDesc.length > 0) {
    if (Buffer.byteLength(preferredDesc, "utf8") <= remaining - 3) {
      entry.oneLineDesc = preferredDesc;
    } else {
      const cut = truncateBytes(preferredDesc, remaining - 3).replace(/\uFFFD+$/u, "").trimEnd();
      entry.oneLineDesc = `${cut}…`;
    }
    // 防御：JSON 转义（如引号/反斜杠）导致略超预算时按字节安全回缩。
    while (
      entry.oneLineDesc.length > 1 &&
      Buffer.byteLength(JSON.stringify(entry), "utf8") > PREFAB_ENTRY_BUDGET_BYTES
    ) {
      const nextLen = Math.max(1, Buffer.byteLength(entry.oneLineDesc, "utf8") - 6);
      const cut = truncateBytes(preferredDesc, nextLen).replace(/\uFFFD+$/u, "").trimEnd();
      entry.oneLineDesc = `${cut}…`;
    }
  }
  return entry;
}

/** 构建紧凑上下文。 */
export function buildCopilotContext(
  graphId: string,
  store: CopilotGraphStore,
  prefabs: CopilotPrefabSource,
  diagnostics?: GraphDiagnostic[],
): CopilotContext {
  const topology = store.loadTopology(graphId);
  const graph: CopilotGraphSummary | null = topology
    ? {
        id: topology.id,
        version: topology.version,
        blackboardKeys: Object.keys(topology.blackboard ?? {}).sort(),
        nodes: Object.values(topology.nodes ?? {})
          .map((node) => {
            const prefab = node.prefabId !== undefined ? prefabs.get(node.prefabId) : undefined;
            const mergedHint = { ...(prefab?.defaults ?? {}), ...(node.overrides ?? {}) };
            const nodeClass = resolveNodeClass(node.primitive, mergedHint);
            const chamber = isChamberNode({
              primitive: node.primitive,
              ...(node.prefabId !== undefined ? { prefabId: node.prefabId } : {}),
              overrides: mergedHint,
            });
            const inlineNodes = node.overrides?.subgraph?.inlineGraph?.nodes ?? {};
            const chamberInnerCount = chamber
              ? Object.keys(inlineNodes).filter((uid) => !isChamberBusUid(uid)).length
              : undefined;
            const effectivePorts = node.overrides?.ports ?? prefab?.defaults?.ports;
            const inPorts =
              effectivePorts?.inputs && effectivePorts.inputs.length > 0
                ? effectivePorts.inputs.map((p) => p.id)
                : undefined;
            const outPorts =
              effectivePorts?.outputs && effectivePorts.outputs.length > 0
                ? effectivePorts.outputs.map((p) => p.id)
                : undefined;
            const entry: CopilotNodeEntry = {
              uid: node.uid,
              ...(node.prefabId !== undefined ? { prefabId: node.prefabId } : {}),
              primitive: node.primitive,
              nodeClass,
              label:
                typeof node.overrides?.label === "string"
                  ? node.overrides.label
                  : prefab?.name ?? node.uid,
              execMode: node.execMode,
              overridesKeys: Object.keys(node.overrides ?? {}).sort(),
              ...(chamber ? { isChamber: true as const, chamberInnerCount } : {}),
              ...(inPorts ? { inPorts } : {}),
              ...(outPorts ? { outPorts } : {}),
            };
            return entry;
          })
          .sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0)),
        edges: Object.values(topology.edges ?? {})
          .map((edge) => ({
            id: edge.id,
            from: edge.from,
            to: edge.to,
            ...(edge.fromPort ? { fromPort: edge.fromPort } : {}),
            ...(edge.toPort ? { toPort: edge.toPort } : {}),
            kind: edge.kind,
            conditionRoute: edge.conditionRoute,
          }))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      }
    : null;

  const ctx: CopilotContext = {
    graph,
    prefabs: prefabs.list().map(compactPrefab),
  };
  if (diagnostics !== undefined) ctx.diagnostics = diagnostics;
  return ctx;
}

/** 诊断格式化为模型可读文本（自修复回喂用）。 */
export function formatDiagnostics(diagnostics: GraphDiagnostic[]): string {
  return diagnostics
    .map((d) => `[${d.severity}] ${d.code}${d.nodeId ? ` @${d.nodeId}` : ""}${d.edgeId ? ` @${d.edgeId}` : ""}: ${d.message}`)
    .join("\n");
}

/**
 * GraphOp 精确契约（P0：真 LLM 曾 45 次盲猜 type/action/kind 全报 op_invalid）。
 * 同时用于工具 schema 描述与系统提示词。
 */
export const GRAPH_OP_SPEC = `GraphOp 是**判别式联合类型**：顶层必须有字符串字段 "op"，其值决定其余字段；禁止使用 type/action/name 等伪造字段。
合法签名（[] 为可选）：
1. {"op":"instantiate_prefab","uid"?:string,"prefabId":string,"overrides"?:object}
2. {"op":"add_custom_node","uid"?:string,"primitive":"source|worker|judge|script|gate|sink|subgraph","config":object}
3. {"op":"patch_node_overrides","uid":string,"patch":object,"unsetFields"?:string[]}
4. {"op":"set_node_exec_mode","uid":string,"execMode":"active|bypass|mute"}
5. {"op":"archive_node","uid":string,"reason"?:string}
6. {"op":"restore_node","uid":string}
7. {"op":"purge_node_hard","uid":string,"confirmUid":string}
8. {"op":"add_edge","edge":{"id":string,"from":string,"to":string,"fromPort"?:string,"toPort"?:string,"kind":"required|conditional|optional|reject|error|return","conditionRoute"?:string,"label"?:string,"enabled"?:true,"returnPolicy"?:{"resetMode":"warm|cold","maxIterations"?:number,"cooldownMs"?:number,"continuous"?:boolean}}}
9. {"op":"update_edge","id":string,"patch":object}
10. {"op":"delete_edge","id":string}
11. {"op":"upsert_blackboard_slot","slot":{"key":string,"title":string,"valueType":"markdown|json|file_list|messages","reducer"?:"replace|append|append_by_id|merge_shallow","description"?:string,"initialValue"?:unknown,"persistAcrossRuns"?:boolean}}
12. {"op":"delete_blackboard_slot","key":string}
13. {"op":"update_graph_meta","patch":object}
14. {"op":"group_to_subgraph","nodeUids":string[],"newGraphId":string,"subgraphNodeUid"?:string}
15. {"op":"rebind_node_prefab","uid":string,"prefabId"?:string,"clearMatchingOverrides"?:boolean}

新图语义速查（与 18 类一等节点 / Wave 30 图单元 LangGraph Agent 闭环 / 0-Agent 持久应用节点 / return 回环边 / Node v2 参数槽位 / 强类型端口 / 触发器 / 子流程 / 纯布线元件完全对齐）：
- 人机共享预制件手册铁律：在实例化任何不熟悉的内置预制件或工作区自定义 \`ws:*\` 预制件前，先调用 \`list_prefabs({ prefabId })\` 读取其完整说明、精确输入/输出端口定义、可调控件（exposedControls，含 socketable 标记）、核心默认配置与 pack 展开蓝图，切勿凭空猜测端口 ID。
- 18 类 nodeClass（可用 list_prefabs(nodeClass=...) 检索）：
  resource（资源输入：builtin:source-task / source-media / source-document / source-text / source-video / source-audio / source-board / source-web）、
  trigger（画布自动化触发器：builtin:trigger-schedule 定时 Cron/间隔/一次性 / builtin:trigger-file-watch 文件监听 / builtin:trigger-webhook 本地鉴权 Webhook，overrides.trigger={kind,enabled,schedule|fileWatch|webhook,concurrencyPolicy,runMode}；其中 webhook 支持 responseMode:"async_202|sync_json|sse_stream"、syncTimeoutMs、responseNodeUid、responseBlackboardKey 与 sessionKeyPath（如 "body.sessionId" / "headers.x-session-id"，自动提取会话 threadId 实现多用户黑板与检查点隔离），可直接做同步 JSON 回包或 SSE 实时流式响应，无需另起薄 HTTP 壳）、
  collection（集合与资源篮：builtin:resource-shelf / folder / album / document-basket / output-basket，overrides.collection）、
  agent（AI 角色与专员：builtin:engineer / planner / reader / agent / agent-llm-step / agent-codex / assistant-spec / browser-operator / desktop-operator / terminal-shell / app-specialist / ai-assistant / commander / assistant-listener / assistant-controller；其中 **builtin:agent-llm-step** 为 LangGraph 式单步决策大脑，overrides.stepMode="single_turn"、overrides.stateBinding={messagesKey:"messages",autoAppendMessages:true}，每轮只做一次推理：输出工具调用时走 conditional conditionRoute:"tool_calls"（fromPort:"tool_calls"），给出终稿时走 conditional conditionRoute:"final"（fromPort:"final"）；**builtin:agent-codex** 为外部编码 Agent 插件节点（1st official \`builtin:codex-agent\` 插件，支持监督扩散 \`pool:codex\` 简写），overrides.externalAgent={enabled:true,pluginId?,runtimeId?,protocol:"codex-jsonl"|"claude-stream-json"|"acp-stdio"|"generic-jsonl",command,argsTemplate?,sandboxMode?,model?,timeoutMs?,env?}，端口 in:[task,context]、out:[result,diff]）、
  media_image（绘图：builtin:media-image，overrides.mediaGen={kind:"image",prompt,negativePrompt,aspectRatio,resolution,count,seed,stylePreset}）、
  media_video（视频与音视频合成：builtin:media-video，overrides.mediaGen={kind:"video",prompt,durationSec,fps,aspectRatio,resolution}；builtin:media-audio 语音配音 TTS，overrides.mediaGen={kind:"audio",prompt,voice?,speed?,audioFormat?:"mp3"|"wav"}；builtin:media-video-compose 零外部 API 本地 ffmpeg-static 视频合成，overrides.videoCompose={aspectRatio?,fps?,defaultSceneSec?,transition?,kenBurns?,burnSubtitles?,outputPath?,allowTextSlideFallback?}）、
  bundle_ops（封包/拆包/分流：builtin:bundle-pack / bundle-unpack / bundle-switch，overrides.bundleOps={mode:"pack|unpack|switch",packStrategy:"collection|packet",switchRules:[{route,source?:"input|blackboard",blackboardKey?,matchType:"contains|regex|equals|json_path|gt|gte|lt|lte|json_truthy|length_gte",pattern,value?}]}）、
  knowledge（知识/记忆/技能书/文件柜/协同表：builtin:knowledge-library / knowledge-cabinet / knowledge-rag / knowledge-memory / knowledge-dir / collab-table，overrides.knowledge={storeKind:"rag|memory|workspace_dir|mistake_book",scopeMode?:"project|thread_state|namespace",namespaceKey?,topK,entries,...}）、
  verifier（验收/对比择优/路由：builtin:inspector / router / judge-compare，overrides.verifier={mode:"ai_verify|compare_picker",quotaLoop:{enabled,targetCount,maxRounds,refillPrompt}}）、
  script（脚本/系统格/工具执行器：builtin:tool-node / builtin:mcp-tool-node / builtin:state-reducer / script-test / script-js / script-py / script-split-json / script-merge-text / sys-doc-parse / sys-table-ops / sys-template-merge / sys-rule-router / sys-http-request / sys-file-export；其中 **builtin:tool-node** 为 0-LLM 确定性并发工具执行节点，overrides.toolNode={enabled:true,tools?,mcpServers?,parallel?,maxConcurrency?,continueOnError?,messagesKey?:"messages",autoReturn?:true,timeoutMs?}，执行上游 tool_calls 并将 role:"tool" 消息经 statePatch 归并回黑板并自动沿 return 边回传大脑；**builtin:mcp-tool-node** 为 0-LLM 确定性直调单个 MCP 服务器工具节点，overrides.mcpToolNode={enabled:true,serverId,toolName,staticArgs?,argMapping?,timeoutMs?}，端口 in:[in,args]、out:[out,json]；**builtin:state-reducer** 为 0-LLM 声明式黑板状态归并节点（systemOp:"state_patch"），按 stateOps 原子更新黑板键；builtin:script-js 亦支持返回 statePatch 对象按字段级 reducer 原子更新黑板）、
  work_terminal（工作终端：builtin:work-terminal，overrides.workTerminal={steps:[{id,label,command,longRunning?,timeoutMs?}],cwd?,shell?,readiness?:{kind:"stdout_regex|tcp_port|http_ok|stable_ms",pattern?,port?,url?,stableMs?},stallTimeoutMs?,errorPattern?}；零 LLM 有序命令与常驻进程看护，发射 starting/sustained/stalled/exited/error 五态信号）、
  work_browser（工作浏览器：builtin:work-browser，overrides.workBrowser={displayMode:"dock_tab|headless|standalone_window",sourceMode:"file_bundle|port_watch|url",lifecycleMode?:"oneshot_inspect|live_host",entryPath?,watchPort?,watchPath?,url?,enableAppBridge?,bridgeBlackboardKeys?}；file_bundle 模式内置本地安全静态托管与 App Bridge v2：页面引入 <script src="/__calcite_bridge__/client.js"></script> 即可使用 window.calciteBridge.invoke({action,input,mode:"sync"|"async",responseNodeUid?,responseBlackboardKey?}) / subscribeStream(onEvent)（SSE 实时推 node_delta 逐字流、node_completed、blackboard_written、run_ended）/ sendEvent / readBlackboard / writeBlackboard，严禁 file://，无需用工作终端另起静态/转发壳）、
  flow_loop（确定性循环/回环控制：builtin:loop-driver / builtin:loop-goback，overrides.flowLoop={role:"driver|go_back",mode:"for_each|while_expr|count|interval",maxIterations?,intervalMs?,conditionExpr?,itemsJsonPath?}；配合 EdgeKind:"return" 与 returnPolicy={resetMode:"warm|cold",maxIterations?,cooldownMs?,continuous?} 构成确定性回环；**红线：禁止将多轮自主（autonomous）AI Agent 节点放入 return 回环体内**，自主 Agent 迭代请用指挥官/验收员 reject 边；**例外放行**：单步推理 builtin:agent-llm-step（stepMode:"single_turn"）↔ builtin:tool-node 构成的标准有限 ReAct 回环（带 maxIterations 上限）已由内核与诊断 E16 原生支持）、
  gate（人工闸门：builtin:gate-approve，支持 overrides.gate={uiMode?:"auto|dsl|classic",editableStateKeys?:string[]}；同时**任意节点**均可配置通用节点级 HITL 断点 overrides.interrupt={before?:boolean,after?:boolean,promptTemplate?:string,allowEditPayload?:boolean,editableStateKeys?:string[]}，在执行前/后暂停供人工审核改写载荷与黑板状态）、
  chamber（内联子流程：builtin:chamber，overrides.subgraph={mode:"chamber",targetGraphId:"",inputMap:{},outputMap:{},inlineGraph,inlineLayout,mapMode?:{enabled:boolean,maxConcurrency?:number,onItemError?:"fail_fast"|"collect_partial",inputJsonPath?:string}}，内部固定含 __chamber_in__ / __chamber_out__ 总排，支持任意层级嵌套；开启 mapMode.enabled=true 时自动对输入 JSON 数组做动态并发 Map-Reduce，等价 LangGraph Send）、
  subgraph（引用产线，同样支持 overrides.subgraph.mapMode 动态并发 Map-Reduce）、
  delivery（最终交付：builtin:sink-artifact / sink-preview，overrides.sink={writeFile,outputPath,format:"raw|markdown|json",writeMode:"overwrite|append|timestamped",exportAttachments}）、
  wiring（纯布线元件：builtin:wiring-reroute 线头 / builtin:wiring-hub 集线器 / builtin:wiring-relay-in 收线盒 / builtin:wiring-relay-out 出线盒；编译期透明缝合零运行开销，hub 通过 wiring.channels[i].id 1:1 映射输入/输出端口，relay_in 与 relay_out 共享 wiring.groupId 且内核自动补齐 ports 并双向镜像 channels 与 ports）。
- 强类型端口与 Node v2 参数槽位连线：add_edge 可精确指定 fromPort / toPort（如 ref_image / first_frame / cand_a / pass / reject / tool_calls / final / ch_1）；当节点在 overrides.socketizedParams 声明了参数键（配合 exposedControls[].socketable）时，可用 toPort="param:<key>" 从上游连线实时向 bindPath 与 {{key}} 模板注参（不污染正文主输入）。自定义端口 overrides.ports={inputs,outputs} 支持 dataType(text|image|video|audio|document|file|json|bundle|any)、delivery(inline|on_demand|bus_only；视频禁止直传，应走 on_demand)、bundleMode(single|collection|packet)。
- 节点工具、知识权限与高级执行配置：Agent 节点支持 overrides.stepMode="autonomous|single_turn"、overrides.stateBinding={messagesKey?,autoAppendMessages?,readKeys?,writeKey?}、overrides.outputContract={mode:"text|verdict|route|plan_json|spec_json|custom_schema",jsonSchema?,routes?,acceptance?}（custom_schema 强制按 JSON Schema 校验并自动 1 次纠错）、overrides.commander.diffusionPolicy={strategy?:"least_loaded|round_robin|ephemeral_burst",maxConcurrency?,backpressure?,autoVerify?:{enabled,prefabId?,maxAutoReworks?}}、overrides.interrupt={before?,after?,promptTemplate?,allowEditPayload?,editableStateKeys?}、overrides.knowledgeAccess={vault?:"readwrite|readonly|off",knowledgeLibrary?:"readwrite|readonly|off"}、overrides.cliToolKits（并发应用 CLI 套件 ID 列表）、overrides.mcpServers（MCP 服务 ID 列表）、overrides.cabinetMounts（长期只读文件柜 ID）、overrides.workspaceIsolation="shared|worktree"、overrides.specCarrierPath（planner 原子规格载体路径）、overrides.decisionGate / overrides.attentionJoin（System One 校准门控与注意力汇聚）。
- 模型选择铁律：凡需要填写 model / provider 的位置（节点配置、提案、示例），必须先调用 list_configured_models，只从返回清单里选，modelId 原样照抄；清单已按「推荐 → 档位 → 世代」排序并默认隐藏较旧 / 已失效模型。优先 status=recommended（每个家族 / 档位里最新的稳定版），其次 current；严禁选择 legacy / deprecated（含 Artificial Analysis 排名表中确认失效的 notRecommended 模型，均不建议使用），也不要凭记忆挑你“熟悉”的旧模型名。通用与规划类任务用 tier=flagship，需要深度推理用 reasoning（可传 purpose=reasoning），批量 / 轻量 / 低成本环节用 fast 或 balanced（purpose=fast）；绘画 / 音乐 / 3D / 语音模型用 modality 参数单独查询，不要拿去做文本对话。preview 为预览版，用户未指定时不要用。

极简合法示例 A（建 source→engineer→sink）：
[{"op":"instantiate_prefab","uid":"src","prefabId":"builtin:source-task"},{"op":"instantiate_prefab","uid":"eng","prefabId":"builtin:engineer"},{"op":"instantiate_prefab","uid":"snk","prefabId":"builtin:sink-artifact"},{"op":"add_edge","edge":{"id":"e1","from":"src","to":"eng","kind":"required","enabled":true}},{"op":"add_edge","edge":{"id":"e2","from":"eng","to":"snk","kind":"required","enabled":true}}]
极简合法示例 B（强类型端口连线 + 新节点类，model 必须来自 list_configured_models 的真实已配模型 ID，禁止臆造）：
[{"op":"instantiate_prefab","uid":"img_ref","prefabId":"builtin:source-media"},{"op":"instantiate_prefab","uid":"draw","prefabId":"builtin:media-image","overrides":{"mediaGen":{"prompt":"赛博雨夜概念海报","aspectRatio":"16:9"}}},{"op":"add_edge","edge":{"id":"e_ref","from":"img_ref","fromPort":"required","to":"draw","toPort":"ref_image","kind":"required","enabled":true}}]
极简合法示例 C（纯布线元件：relay_in 与 relay_out 共享 groupId，内核自动补齐 ports 并镜像 channels）：
[{"op":"instantiate_prefab","uid":"rin","prefabId":"builtin:wiring-relay-in","overrides":{"wiring":{"kind":"relay_in","groupId":"g_assets","groupName":"Assets","channels":[{"id":"ch_1","label":"Prompt","dataType":"text"}]}}},{"op":"instantiate_prefab","uid":"rout","prefabId":"builtin:wiring-relay-out","overrides":{"wiring":{"kind":"relay_out","groupId":"g_assets"}}},{"op":"add_edge","edge":{"id":"e_in","from":"src","to":"rin","toPort":"ch_1","kind":"required","enabled":true}},{"op":"add_edge","edge":{"id":"e_out","from":"rout","fromPort":"ch_1","to":"eng","kind":"required","enabled":true}}]
极简合法示例 D（0-Agent 持久应用：工作终端起本地服务 → 工作浏览器自动监听端口并独立窗口运行，停机自动清理进程树）：
[{"op":"instantiate_prefab","uid":"srv","prefabId":"builtin:work-terminal","overrides":{"workTerminal":{"steps":[{"id":"dev","label":"dev","command":"npm run dev","longRunning":true}],"readiness":{"kind":"tcp_port","port":4173}}}},{"op":"instantiate_prefab","uid":"app","prefabId":"builtin:work-browser","overrides":{"workBrowser":{"displayMode":"standalone_window","sourceMode":"port_watch","lifecycleMode":"live_host","watchPort":4173}}},{"op":"add_edge","edge":{"id":"e_live","from":"srv","fromPort":"sustained","to":"app","toPort":"url","kind":"required","enabled":true}}]
极简合法示例 E（Wave 30 · LangGraph 式 ReAct 双节点图 Agent：单步推理大脑 ↔ 0-LLM 工具执行节点 + messages append_by_id 黑板槽 + 节点前置断点）：
[{"op":"upsert_blackboard_slot","slot":{"key":"messages","title":"对话消息流","valueType":"messages","reducer":"append_by_id","initialValue":[]}},{"op":"instantiate_prefab","uid":"src","prefabId":"builtin:source-task"},{"op":"instantiate_prefab","uid":"brain","prefabId":"builtin:agent-llm-step","overrides":{"tools":["read","write"],"stateBinding":{"messagesKey":"messages","autoAppendMessages":true}}},{"op":"instantiate_prefab","uid":"tools","prefabId":"builtin:tool-node","overrides":{"toolNode":{"enabled":true,"tools":["read","write"],"parallel":true,"messagesKey":"messages","autoReturn":true}}},{"op":"instantiate_prefab","uid":"out","prefabId":"builtin:sink-preview"},{"op":"add_edge","edge":{"id":"e1","from":"src","to":"brain","kind":"required","enabled":true}},{"op":"add_edge","edge":{"id":"e2","from":"brain","fromPort":"tool_calls","to":"tools","toPort":"in","kind":"conditional","conditionRoute":"tool_calls","enabled":true}},{"op":"add_edge","edge":{"id":"e3","from":"tools","fromPort":"out","to":"brain","toPort":"in","kind":"return","returnPolicy":{"resetMode":"warm","maxIterations":8},"enabled":true}},{"op":"add_edge","edge":{"id":"e4","from":"brain","fromPort":"final","to":"out","kind":"conditional","conditionRoute":"final","enabled":true}}]
极简合法示例 F（外部 Codex 编码 Agent + 0-LLM MCP 工具节点，env 敏感值用 secret://<id> 引用）：
[{"op":"instantiate_prefab","uid":"src","prefabId":"builtin:source-task"},{"op":"instantiate_prefab","uid":"codex","prefabId":"builtin:agent-codex","overrides":{"externalAgent":{"enabled":true,"protocol":"codex-jsonl","command":"codex","sandboxMode":"workspace-write"}}},{"op":"instantiate_prefab","uid":"mcp","prefabId":"builtin:mcp-tool-node","overrides":{"mcpToolNode":{"enabled":true,"serverId":"docs","toolName":"search","argMapping":{"query":"$input"}}}},{"op":"add_edge","edge":{"id":"e_cx","from":"src","to":"codex","toPort":"task","kind":"required","enabled":true}},{"op":"add_edge","edge":{"id":"e_mcp","from":"codex","fromPort":"result","to":"mcp","toPort":"in","kind":"required","enabled":true}}]`;

/**
 * 工具描述专用超紧凑 GraphOp 摘要（~420B，替代在 validate_ops/submit_proposal 中重复灌入 15KB 全文）。
 */
export const GRAPH_OP_DESC_COMPACT =
  `GraphOp[] discriminated by "op" (never type/action/name): instantiate_prefab, add_custom_node, patch_node_overrides, set_node_exec_mode, archive_node, restore_node, purge_node_hard, add_edge(id,from,to,fromPort?,toPort?,kind,conditionRoute?,enabled?,returnPolicy?), update_edge, delete_edge, upsert_blackboard_slot, delete_blackboard_slot, update_graph_meta, group_to_subgraph, rebind_node_prefab. ` +
  `极简合法示例: [{"op":"instantiate_prefab","uid":"src","prefabId":"builtin:source-task"},{"op":"add_edge","edge":{"id":"e1","from":"src","to":"eng","kind":"required","enabled":true}}]`;

/**
 * 助手系统提示用的紧凑建图速查（仅在可改图会话注入一次，替代把 15KB 规范塞进两个工具描述）。
 */
export const GRAPH_OP_SPEC_BRIEF = [
  "建图高速工作流（优先单次批量调用，杜绝逐节点反复 inspect）：",
  "1. 读全图：`inspect_graph` 一次拿到拓扑、解析端口、精简配置、黑板与编译诊断（`inspect_node({ uids:[...] })` 可批量深查）；",
  "2. 查预制件/配方：`list_prefabs({ prefabIds:[...] })` 批量读手册，`get_scenario_recipe` 查 3 大场景最小配方（langgraph_react / langgraph_hitl_mapreduce / copywriting_image_video / supervised_diffusion）；",
  "3. 选模型：先调 `list_configured_models({ purpose/modality })`（支持 chat/image/video/audio），原样使用已配真实 modelId，不臆造；",
  "4. 一步建图/改图：优先用 `build_graph_patch`（简写 nodes + connect 如 `\"src -> writer -> draw:prompt\"` + blackboard + patchNodes，一次完成编译校验、自动分层排版与提交提案），或用 `validate_ops` + `submit_proposal`；",
  "5. 免重复落盘：用户确认后直接调 `apply_proposal({ proposalId, confirm: true })`（无需重发 ops[]）；",
  "6. 一步排障：`inspect_run_bundle` 一次拉取运行状态、失败节点、产物摘要、报错留痕、黑板与效率建议。",
].join("\n");

export interface AssistantGraphDigestOptions {
  maxNodes?: number;
  maxEdges?: number;
  maxDiagnostics?: number;
}

export interface AssistantGraphDigest {
  exists: boolean;
  graphId: string;
  version: number;
  nodeCount: number;
  edgeCount: number;
  errorCount: number;
  warningCount: number;
  summaryText: string;
}

/**
 * 构建零往返 L1 画布紧凑摘要（注入 AssistantService 系统提示，消除“每次先读 graph.json 再逐个 inspect_node”的 N+1 摩擦）。
 */
export function buildAssistantGraphDigest(
  graphId: string,
  store: CopilotGraphStore,
  prefabs: CopilotPrefabSource,
  options: AssistantGraphDigestOptions = {},
): AssistantGraphDigest {
  const topology = store.loadTopology(graphId);
  if (!topology) {
    return {
      exists: false,
      graphId,
      version: 0,
      nodeCount: 0,
      edgeCount: 0,
      errorCount: 0,
      warningCount: 0,
      summaryText: `当前画布摘要（${graphId}）：尚未创建或为空画布，可直接用 get_scenario_recipe / build_graph_patch 构建。`,
    };
  }

  const maxNodes = Math.max(1, Math.min(120, options.maxNodes ?? 60));
  const maxEdges = Math.max(1, Math.min(160, options.maxEdges ?? 80));
  const maxDiagnostics = Math.max(1, Math.min(20, options.maxDiagnostics ?? 5));

  const activeNodes = Object.values(topology.nodes ?? {})
    .filter((n) => n.lifecycle === "active")
    .sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
  const enabledEdges = Object.values(topology.edges ?? {})
    .filter((e) => e.enabled !== false)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const bbSlots = Object.values(topology.blackboard ?? {}).sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );

  let diagnostics: GraphDiagnostic[] = [];
  try {
    diagnostics = diagnoseGraphV2(topology, prefabs as unknown as PrefabRegistry, { mode: "compile" });
  } catch {
    diagnostics = [];
  }
  const errors = diagnostics.filter((d) => d.severity === "error");
  const warnings = diagnostics.filter((d) => d.severity === "warning");

  const header = `当前画布摘要（${topology.id}${topology.name ? ` · ${topology.name}` : ""} · v${topology.version} · ${activeNodes.length}节点/${enabledEdges.length}边 · ${errors.length}错/${warnings.length}警）：`;
  if (activeNodes.length === 0) {
    return {
      exists: true,
      graphId: topology.id,
      version: topology.version,
      nodeCount: 0,
      edgeCount: 0,
      errorCount: errors.length,
      warningCount: warnings.length,
      summaryText: `${header}\n空画布（0 活跃节点），可直接用 get_scenario_recipe / build_graph_patch 搭建。`,
    };
  }

  const lines: string[] = [header];
  if (bbSlots.length > 0) {
    lines.push(
      `黑板：${bbSlots
        .map((s) => `${s.key}:${s.valueType}${s.reducer ? `(${s.reducer})` : ""}${s.persistAcrossRuns ? "[persist]" : ""}`)
        .join(", ")}`,
    );
  }

  lines.push("节点：");
  for (const node of activeNodes.slice(0, maxNodes)) {
    const prefab = node.prefabId !== undefined ? prefabs.get(node.prefabId) : undefined;
    let resolved: Partial<NodeConfig> = { ...(prefab?.defaults ?? {}), ...(node.overrides ?? {}) };
    if ("resolveInstance" in prefabs && typeof (prefabs as PrefabRegistry).resolveInstance === "function") {
      try {
        resolved = (prefabs as PrefabRegistry).resolveInstance(node);
      } catch {
        /* 保留浅合并兜底 */
      }
    }
    const nodeClass = resolveNodeClass(node.primitive, resolved);
    const label = String(resolved.label ?? prefab?.name ?? node.uid).replace(/\s+/g, " ").trim().slice(0, 28);
    const defaults = defaultPortsForPrimitive(node.primitive);
    const inPorts = (Array.isArray(resolved.ports?.inputs) ? resolved.ports.inputs : defaults.inputs).map((p) => p.id);
    const outPorts = (Array.isArray(resolved.ports?.outputs) ? resolved.ports.outputs : defaults.outputs).map((p) => p.id);
    const tags: string[] = [];
    if (node.execMode !== "active") tags.push(`exec=${node.execMode}`);
    if (typeof resolved.model === "string" && resolved.model.trim()) tags.push(`model=${resolved.model.trim()}`);
    if (resolved.stepMode === "single_turn") tags.push("single_turn");
    if (resolved.externalAgent?.enabled) tags.push(`extAgent=${resolved.externalAgent.runtimeId ?? resolved.externalAgent.protocol}`);
    if (resolved.mcpToolNode?.enabled) {
      tags.push(
        `mcp=${resolved.mcpToolNode.serverId || "?"}/${resolved.mcpToolNode.toolName || "?"}`,
      );
    }
    if (resolved.interrupt?.before || resolved.interrupt?.after) tags.push("hitl");
    if (resolved.subgraph?.mapMode?.enabled) tags.push("mapMode");
    if (isChamberNode({ primitive: node.primitive, ...(node.prefabId ? { prefabId: node.prefabId } : {}), overrides: resolved })) {
      const innerCount = Object.keys(resolved.subgraph?.inlineGraph?.nodes ?? {}).filter((u) => !isChamberBusUid(u)).length;
      tags.push(`chamber(${innerCount})`);
    }
    const portPart = ` in:[${inPorts.join(",")}] out:[${outPorts.join(",")}]`;
    const tagPart = tags.length > 0 ? ` (${tags.join(",")})` : "";
    lines.push(`- ${node.uid} [${nodeClass}|${node.prefabId ?? node.primitive}] "${label}"${portPart}${tagPart}`);
  }
  if (activeNodes.length > maxNodes) {
    lines.push(`…另有 ${activeNodes.length - maxNodes} 个节点，调用 inspect_graph 查看完整清单`);
  }

  if (enabledEdges.length > 0) {
    lines.push("连线：");
    for (const edge of enabledEdges.slice(0, maxEdges)) {
      const fromPart = edge.fromPort ? `${edge.from}.${edge.fromPort}` : edge.from;
      const toPart = edge.toPort ? `${edge.to}.${edge.toPort}` : edge.to;
      const kindPart = edge.conditionRoute ? `${edge.kind}:${edge.conditionRoute}` : edge.kind;
      lines.push(`- ${edge.id}: ${fromPart} -> ${toPart} (${kindPart})`);
    }
    if (enabledEdges.length > maxEdges) {
      lines.push(`…另有 ${enabledEdges.length - maxEdges} 条连线`);
    }
  }

  if (errors.length > 0) {
    lines.push(
      `编译错误（前 ${Math.min(errors.length, maxDiagnostics)}/${errors.length}）：` +
        errors
          .slice(0, maxDiagnostics)
          .map((d) => `[${d.code}${d.nodeId ? `@${d.nodeId}` : ""}${d.edgeId ? `@${d.edgeId}` : ""}] ${d.message}`)
          .join("；"),
    );
  }

  return {
    exists: true,
    graphId: topology.id,
    version: topology.version,
    nodeCount: activeNodes.length,
    edgeCount: enabledEdges.length,
    errorCount: errors.length,
    warningCount: warnings.length,
    summaryText: lines.join("\n"),
  };
}

/** 渲染系统提示：上下文 + 用户需求 + 受限工具流程约束。 */
export function renderCopilotPrompt(context: CopilotContext, instruction: string): string {
  return [
    "你是 Calcite 图副驾驶。你只能使用 list_prefabs / inspect_node / validate_ops / submit_proposal 四个工具。",
    "标准流程：先用 list_prefabs / inspect_node 了解现状（实例化任何不熟悉的内置或自定义 ws:* 预制件前，先调 list_prefabs({ prefabId }) 读完整端口与控件手册），构造 GraphOp[]，必须调用 validate_ops 确认无 error，再 submit_proposal。",
    "严禁直接写盘或修改文件；submit_proposal 只是提交待人工确认的提案。",
    `当前上下文（紧凑）：\n${JSON.stringify(context)}`,
    `GraphOp 精确契约（必须严格遵守）：\n${GRAPH_OP_SPEC}`,
    `用户需求：\n${instruction}`,
  ].join("\n\n");
}
