/**
 * @calcite/prefab —— 组合子流程芯片与纯布线元件预制件（5 个）。
 */
import type { NodePrefabDef } from "@calcite/contract";
import { prefab } from "./helpers.ts";

export const WIRING_AND_CHAMBER_PREFABS: readonly NodePrefabDef[] = [
  prefab(
    "builtin:chamber",
    "室节点（芯片封装）",
    "可展开的芯片式内联子图容器，支持任意层级嵌套、独立输入/输出总排与局部封装复用",
    "control",
    "cpu",
    "subgraph",
    {
      label: "室节点",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: [{ id: "in", label: "主输入", dataType: "any", role: "required", multiple: true }],
        outputs: [{ id: "out", label: "主输出", dataType: "text", role: "normal" }],
      },
      subgraph: {
        mode: "chamber",
        targetGraphId: "",
        inputMap: {},
        outputMap: {},
      },
    },
    {
      nameEn: "Chamber",
      descriptionEn: "Expandable inline subgraph chip with bus pins, arbitrary nesting, and optional dynamic parallel Map-Reduce mode",
      usageHintEn: "Contains __chamber_in__/__chamber_out__ buses; set overrides.subgraph.mapMode={enabled:true,maxConcurrency:4} for LangGraph Send-style dynamic parallel fan-out.",
    },
  ),
  prefab(
    "builtin:wiring-reroute",
    "线头（过线点）",
    "纯布线过线折点与就近扇出点（1 进 N 出，in→out 透传任意类型与边语义）；编译期透明缝合为直连边，零运行开销",
    "control",
    "git-commit",
    "script",
    {
      label: "线头",
      nodeClass: "wiring",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: [
          {
            id: "in",
            label: "输入",
            dataType: "any",
            role: "required",
            multiple: true,
            description: "单/多路过线入口，直接透传至右侧 out 扇出给下游",
          },
        ],
        outputs: [
          {
            id: "out",
            label: "输出",
            dataType: "any",
            role: "normal",
            description: "透传扇出出口（可连向多个下游节点，编译期自动缝合直连边）",
          },
        ],
      },
      script: { runtime: "system", command: "", timeoutMs: 1_000 },
      wiring: {
        kind: "reroute",
      },
    },
    {
      nameEn: "Reroute Dot",
      descriptionEn: "Compile-time pass-through waypoint & 1-to-N fan-out dot (in -> out, zero runtime cost)",
      usageHintEn: "Wire upstream to toPort='in' and fan out from fromPort='out'; desugars to direct edges at compile time.",
    },
  ),
  prefab(
    "builtin:wiring-hub",
    "集线器（排线盒）",
    "多路并行有线排线过桥：wiring.channels 中每条通道 ch_* 按 ID 严格 1:1 映射同名输入/输出端口，内核自动补齐 ports，把乱线束成整齐排线槽",
    "control",
    "sliders",
    "script",
    {
      label: "集线器",
      nodeClass: "wiring",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: [
          {
            id: "__add__",
            label: "接入新线头",
            dataType: "any",
            role: "optional",
            optional: true,
            description: "开放槽：UI 拖入连线时自动创建新通道 ch_*；AI 请直接在 overrides.wiring.channels 声明通道，内核自动生成同名输入/输出端口",
          },
        ],
        outputs: [],
      },
      script: { runtime: "system", command: "", timeoutMs: 1_000 },
      wiring: {
        kind: "hub",
        color: "#2563eb",
        channels: [],
      },
    },
    {
      nameEn: "Wiring Hub",
      descriptionEn: "Multi-channel bus bridge mapping each wiring.channels[i].id 1:1 from input to output",
      usageHintEn: "Declare overrides.wiring={kind:'hub',channels:[{id:'ch_1',label:'...',dataType:'text'}]}; kernel auto-builds ports; wire toPort='ch_1' and fromPort='ch_1'.",
    },
  ),
  prefab(
    "builtin:wiring-relay-in",
    "收线盒（传线盒·接收端）",
    "无线传线盒接收端（只收不出）：按 wiring.groupId 与同画布所有出线盒（relay_out）配对，wiring.channels 变更时内核自动向同组出线盒镜像通道与端口",
    "control",
    "radio",
    "script",
    {
      label: "收线盒",
      nodeClass: "wiring",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: [
          {
            id: "__add__",
            label: "接入新线头",
            dataType: "any",
            role: "optional",
            optional: true,
            description: "开放槽：每接入一条通道 ch_*，同 groupId 的所有出线盒自动镜像同名输出端口",
          },
        ],
        outputs: [],
      },
      script: { runtime: "system", command: "", timeoutMs: 1_000 },
      wiring: {
        kind: "relay_in",
        groupId: "relay_default",
        groupName: "传线组 1",
        color: "#0ea5e9",
        channels: [],
      },
    },
    {
      nameEn: "Relay In",
      descriptionEn: "Wireless receiver box; mirrors channels & ports by groupId to all paired relay_out boxes",
      usageHintEn: "Set overrides.wiring={kind:'relay_in',groupId:'g_x',groupName:'...',channels:[{id:'ch_1',label:'...',dataType:'text'}]}; kernel auto-fills ports & mirrors to matching relay_out.",
    },
  ),
  prefab(
    "builtin:wiring-relay-out",
    "出线盒（传线盒·引出端）",
    "无线传线盒引出端（只出不收）：通过相同 wiring.groupId 绑定收线盒（relay_in），自动镜像同组所有通道 ch_* 与输出端口，彻底消除跨图飞线",
    "control",
    "share-2",
    "script",
    {
      label: "出线盒",
      nodeClass: "wiring",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: [],
        outputs: [],
      },
      script: { runtime: "system", command: "", timeoutMs: 1_000 },
      wiring: {
        kind: "relay_out",
        groupId: "relay_default",
        groupName: "传线组 1",
        color: "#0ea5e9",
        channels: [],
      },
    },
    {
      nameEn: "Relay Out",
      descriptionEn: "Wireless output box auto-mirroring channels & ports from paired relay_in by groupId",
      usageHintEn: "Set overrides.wiring={kind:'relay_out',groupId:'g_x'} matching a relay_in; kernel auto-mirrors channels & output ports; wire downstream from fromPort='ch_1'.",
    },
  ),
];
