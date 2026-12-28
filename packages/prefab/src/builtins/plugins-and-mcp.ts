/**
 * @calcite/prefab —— 插件生态与 0-LLM MCP 工具节点预制件（Route B Stage 1）。
 */
import type { NodePrefabDef } from "@calcite/contract";
import { prefab } from "./helpers.ts";

export const PLUGIN_AND_MCP_PREFABS: readonly NodePrefabDef[] = [
  prefab(
    "builtin:mcp-tool-node",
    "MCP 工具节点",
    "0-LLM 确定性 MCP 单工具执行节点：将上游输入与静态参数直接映射给已配置的 MCP 工具并返回文本与结构化 JSON",
    "control",
    "plug",
    "script",
    {
      label: "MCP 工具节点",
      nodeClass: "script",
      toolMode: "none",
      tools: [],
      snapshotBeforeRun: false,
      outputContract: { mode: "text" },
      mcpToolNode: {
        enabled: true,
        serverId: "",
        toolName: "",
        argMapping: {},
        staticArgs: {},
        timeoutMs: 30_000,
      },
      ports: {
        inputs: [
          { id: "in", label: "主输入", dataType: "any", role: "required" },
          { id: "args", label: "JSON 参数", dataType: "json", role: "optional" },
        ],
        outputs: [
          { id: "out", label: "文本输出", dataType: "text", role: "normal" },
          { id: "json", label: "结构化 JSON", dataType: "json", role: "normal" },
        ],
      },
      exposedControls: [
        {
          key: "serverId",
          label: "MCP 服务 ID",
          type: "text",
          bindPath: "mcpToolNode.serverId",
          defaultValue: "",
          showOnCard: true,
          socketable: true,
        },
        {
          key: "toolName",
          label: "工具名",
          type: "text",
          bindPath: "mcpToolNode.toolName",
          defaultValue: "",
          showOnCard: true,
          socketable: true,
        },
        {
          key: "timeoutMs",
          label: "超时上限",
          type: "number",
          bindPath: "mcpToolNode.timeoutMs",
          min: 5_000,
          max: 180_000,
          step: 5_000,
          defaultValue: 30_000,
          unit: "ms",
          showOnCard: false,
          socketable: false,
        },
      ],
    },
    {
      nameEn: "MCP Tool Node (0-LLM)",
      descriptionEn: "Zero-LLM deterministic node invoking a single MCP server tool directly with mapped JSON arguments.",
      usageHintEn: "Configure overrides.mcpToolNode={enabled:true,serverId,toolName,staticArgs,argMapping,timeoutMs}; outputs text on 'out' and structured JSON on 'json'.",
    },
    {
      annotation: {
        summary: "0-LLM 确定性 MCP 单工具执行节点（零模型费用直接调用指定 MCP 工具）",
        notes: "绕过 LLM 对话循环，直接经 MCP Bridge 调用已配置的 serverId + toolName，支持 staticArgs 与 argMapping（$input / $json.<path> / $port.<id>），适合检索、查询与外部工具流水线。",
        tags: ["MCP", "0-LLM", "工具节点", "插件"],
      },
      aiPrompt:
        "Use builtin:mcp-tool-node (zero LLM) to call a single MCP server tool deterministically. Configure overrides.mcpToolNode={enabled:true,serverId,toolName,staticArgs,argMapping,timeoutMs}; argMapping supports '$input', '$json', '$json.<path>', and '$port.<portId>'.",
      presentation: { w: 248, h: 136, accentColor: "#06B6D4" },
    },
  ),
];
