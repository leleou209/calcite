/**
 * @calcite/prefab —— 内置只读预制件聚合入口（全部深度冻结）。
 *
 * 按 9 个功能大类拆分为独立子模块（每个文件 ≤ 600 行），并在此处严格按
 * 原始展示顺序组装 `BUILTIN_PREFABS`，保证 100% 行为与顺序保真。
 */
import type { NodePrefabDef } from "@calcite/contract";
import { deepFreeze, PRIMITIVE_FALLBACK_DEFAULTS } from "./helpers.ts";
import { SOURCE_AND_SINK_PREFABS } from "./sources.ts";
import { AGENT_PREFABS } from "./agents.ts";
import { SCRIPT_AND_TOOL_PREFABS } from "./scripts-and-tools.ts";
import { REVIEW_AND_GATE_PREFABS } from "./review-and-gates.ts";
import { KNOWLEDGE_AND_DATA_PREFABS } from "./knowledge-and-data.ts";
import { MEDIA_AND_CREATIVE_PREFABS } from "./media-and-creative.ts";
import { SPECIALIST_AND_ENV_PREFABS } from "./specialists-and-env.ts";
import { TRIGGER_AND_CONTROL_PREFABS } from "./triggers-and-control.ts";
import { WIRING_AND_CHAMBER_PREFABS } from "./wiring-and-chambers.ts";
import { PERSISTENT_APP_PREFABS } from "./persistent-app.ts";
import { PLUGIN_AND_MCP_PREFABS } from "./plugins-and-mcp.ts";

const BUILTIN_PREFAB_ORDER: readonly string[] = [
  "builtin:source-task",
  "builtin:assistant-spec",
  "builtin:planner",
  "builtin:reader",
  "builtin:engineer",
  "builtin:inspector",
  "builtin:router",
  "builtin:script-test",
  "builtin:gate-approve",
  "builtin:sink-artifact",
  "builtin:agent",
  "builtin:ai-assistant",
  "builtin:commander",
  "builtin:assistant-listener",
  "builtin:assistant-controller",
  "builtin:resource-shelf",
  "builtin:folder",
  "builtin:album",
  "builtin:document-basket",
  "builtin:output-basket",
  "builtin:source-media",
  "builtin:source-text",
  "builtin:sink-preview",
  "builtin:source-video",
  "builtin:source-audio",
  "builtin:source-document",
  "builtin:script-js",
  "builtin:script-split-json",
  "builtin:script-merge-text",
  "builtin:source-board",
  "builtin:sys-doc-parse",
  "builtin:sys-table-ops",
  "builtin:sys-template-merge",
  "builtin:sys-rule-router",
  "builtin:sys-http-request",
  "builtin:sys-file-export",
  "builtin:script-py",
  "builtin:chamber",
  "builtin:media-image",
  "builtin:media-video",
  "builtin:media-audio",
  "builtin:media-video-compose",
  "builtin:bundle-pack",
  "builtin:bundle-unpack",
  "builtin:bundle-switch",
  "builtin:judge-compare",
  "builtin:knowledge-library",
  "builtin:knowledge-cabinet",
  "builtin:knowledge-rag",
  "builtin:knowledge-memory",
  "builtin:knowledge-dir",
  "builtin:wiring-reroute",
  "builtin:wiring-hub",
  "builtin:wiring-relay-in",
  "builtin:wiring-relay-out",
  "builtin:source-web",
  "builtin:browser-operator",
  "builtin:desktop-operator",
  "builtin:terminal-shell",
  "builtin:collab-table",
  "builtin:app-specialist",
  "builtin:trigger-schedule",
  "builtin:trigger-file-watch",
  "builtin:trigger-webhook",
  "builtin:work-terminal",
  "builtin:work-browser",
  "builtin:loop-driver",
  "builtin:loop-goback",
  "builtin:agent-llm-step",
  "builtin:tool-node",
  "builtin:state-reducer",
  "builtin:agent-codex",
  "builtin:agent-claude",
  "builtin:agent-pi",
  "builtin:mcp-tool-node",
];

const ALL_GROUP_PREFABS: readonly NodePrefabDef[] = [
  ...SOURCE_AND_SINK_PREFABS,
  ...AGENT_PREFABS,
  ...SCRIPT_AND_TOOL_PREFABS,
  ...REVIEW_AND_GATE_PREFABS,
  ...KNOWLEDGE_AND_DATA_PREFABS,
  ...MEDIA_AND_CREATIVE_PREFABS,
  ...SPECIALIST_AND_ENV_PREFABS,
  ...TRIGGER_AND_CONTROL_PREFABS,
  ...WIRING_AND_CHAMBER_PREFABS,
  ...PERSISTENT_APP_PREFABS,
  ...PLUGIN_AND_MCP_PREFABS,
];

const PREFAB_BY_ID = new Map<string, NodePrefabDef>(
  ALL_GROUP_PREFABS.map((def) => [def.id, def]),
);

/** 内置预制件全集（顺序即 UI 默认展示顺序）。 */
export const BUILTIN_PREFABS: readonly NodePrefabDef[] = deepFreeze(
  BUILTIN_PREFAB_ORDER.map((id) => {
    const def = PREFAB_BY_ID.get(id);
    if (!def) {
      throw new Error(`Missing builtin prefab definition for id: ${id}`);
    }
    return def;
  }),
);

export { PRIMITIVE_FALLBACK_DEFAULTS };
export { SOURCE_AND_SINK_PREFABS } from "./sources.ts";
export { AGENT_PREFABS } from "./agents.ts";
export { SCRIPT_AND_TOOL_PREFABS } from "./scripts-and-tools.ts";
export { REVIEW_AND_GATE_PREFABS } from "./review-and-gates.ts";
export { KNOWLEDGE_AND_DATA_PREFABS } from "./knowledge-and-data.ts";
export { MEDIA_AND_CREATIVE_PREFABS } from "./media-and-creative.ts";
export { SPECIALIST_AND_ENV_PREFABS } from "./specialists-and-env.ts";
export { TRIGGER_AND_CONTROL_PREFABS } from "./triggers-and-control.ts";
export { WIRING_AND_CHAMBER_PREFABS } from "./wiring-and-chambers.ts";
export { PERSISTENT_APP_PREFABS } from "./persistent-app.ts";
export { PLUGIN_AND_MCP_PREFABS } from "./plugins-and-mcp.ts";
