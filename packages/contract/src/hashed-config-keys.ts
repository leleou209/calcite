/**
 * @calcite/contract —— 节点配置标脏字段单一事实源（零 Node 依赖，供后端编译/留档与前端 Diff 共享）。
 *
 * 规则：
 * - `HASHED_CONFIG_KEYS`：所有影响执行结果的 `NodeConfig` 字段；变更必触发标脏与缓存失效。
 * - `NON_EXECUTION_CONFIG_KEYS`：纯展示、重试策略或运行外围配置；变更绝不误标脏。
 * - 两集合互斥且并集严格覆盖 `keyof NodeConfig`（编译期静态穷尽校验）。
 */
import type { NodeConfig } from "./domain/nodes.ts";

/** 真正影响执行结果的配置字段白名单（45 项）。 */
export const HASHED_CONFIG_KEYS = [
  "persona",
  "model",
  "provider",
  "thinkingLevel",
  "maxTokens",
  "toolMode",
  "tools",
  "references",
  "cabinetMounts",
  "outputContract",
  "joinPolicy",
  "blackboardReads",
  "blackboardWrites",
  "source",
  "trigger",
  "sink",
  "script",
  "workTerminal",
  "workBrowser",
  "flowLoop",
  "gate",
  "subgraph",
  "nodeClass",
  "mediaGen",
  "videoCompose",
  "bundleOps",
  "knowledge",
  "collection",
  "sharedNode",
  "verifier",
  "wiring",
  "fanout",
  "mountGrants",
  "ports",
  "mcpServers",
  "cliToolKits",
  "knowledgeAccess",
  "specCarrierPath",
  "exposedControls",
  "paramValues",
  "socketizedParams",
  "toolPromptOverrides",
  "browser",
  "desktop",
  "authority",
  "assistantProxy",
  "appSpecialist",
  "decisionGate",
  "attentionJoin",
  "commander",
  "stepMode",
  "stateBinding",
  "interrupt",
  "toolNode",
  "externalAgent",
  "mcpToolNode",
] as const satisfies readonly (keyof NodeConfig)[];

/** 显式不参与标脏的非执行配置字段清单（5 项：展示/重试/隔离/快照/会话）。 */
export const NON_EXECUTION_CONFIG_KEYS = [
  "label",
  "retry",
  "workspaceIsolation",
  "snapshotBeforeRun",
  "session",
] as const satisfies readonly (keyof NodeConfig)[];

export type HashedConfigKey = (typeof HASHED_CONFIG_KEYS)[number];
export type NonExecutionConfigKey = (typeof NON_EXECUTION_CONFIG_KEYS)[number];

// 编译期穷尽与互斥校验：NodeConfig 新增任何字段都必须显式且唯一归入 HASHED_CONFIG_KEYS 或 NON_EXECUTION_CONFIG_KEYS。
type _MissingNodeConfigKeys = Exclude<keyof NodeConfig, HashedConfigKey | NonExecutionConfigKey>;
type _AssertExhaustive<T extends never> = T;
export type _NodeConfigHashExhaustivenessCheck = _AssertExhaustive<_MissingNodeConfigKeys>;
export type _NodeConfigHashDisjointCheck = _AssertExhaustive<Extract<HashedConfigKey, NonExecutionConfigKey>>;
