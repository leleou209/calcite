/**
 * @calcite/node-agent v2 —— 基于 ToolProvider[] 统一管线的节点工具装配（拆自 pi-executor-v2.ts）。
 *
 * 所有来源的工具均经过 `assembleToolsFromProviders`：
 * - 单一权威 `WRITE_TOOL_NAMES` 只读剥离；
 * - 双通道 `humanNote` 零泄露硬门禁（AG-07）；
 * - 治理回合工具白名单反向驱动。
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_DESKTOP_CONTROL_SETTINGS,
  type CompiledNodePlan,
  type ExecutorCreateContextV2,
  type MediaAttachment,
  type NodeConfig,
  type NodeHooksV2,
  type NodeRequestV2,
} from "@calcite/contract";
import {
  askHumanTool,
  assistantSpecTool,
  blackboardReadTool,
  judgeDecisionTool,
  plannerPlanTool,
  specCarrierTool,
  type AskHumanMeta,
} from "@calcite/tools";
import { APP_SPECIALIST_SIGNPOST, buildAppSpecialistCallerTools } from "../app-specialist/tools.ts";
import { buildBrowserTools } from "../browser-tools.ts";
import { buildCliKitTools } from "../cli-tool-bridge.ts";
import { buildDesktopTools } from "../desktop-tools.ts";
import { buildControlledAppLeaseTools } from "../environment/controlled-app-gateway.ts";
import type { GovernanceToolset } from "../governance-tools.ts";
import { buildKnowledgeLibraryTools } from "../knowledge-tools.ts";
import { connectMcpTools } from "../mcp-bridge.ts";
import { getActiveSubprocessProxyEnv } from "../network-proxy.ts";
import { parseOfficeFile } from "../office-parser.ts";
import type { PathSandbox } from "../path-sandbox.ts";
import { assertSafeOutboundUrl } from "../script-executor.ts";
import { buildMaterialReader } from "../task-materials.ts";
import {
  BROWSER_TOOL_SET,
  DESKTOP_TOOL_SET,
  READONLY_BROWSER_TOOL_SET,
  READONLY_DEFAULT,
  READONLY_DESKTOP_TOOL_SET,
  READONLY_MODES,
  READWRITE_DEFAULT,
  WRITE_TOOL_NAMES,
  assembleToolsFromProviders,
  stripWriteToolNamesForReadonly,
  type ToolDescriptor,
  type ToolProvider,
  type ToolSource,
} from "../tools-pipeline/index.ts";
import { buildVaultTools } from "../vault-tools.ts";
import {
  dedupeNames,
  resolveGovernanceTurnToolWhitelist,
  resolveGovernanceWritableCabinetFolders,
  resolveNodeKnowledgeAccessMode,
} from "./pi-governance-helpers.ts";
import type { BuiltTools, PiNodeExecutorV2Options, PiSinks } from "./pi-types.ts";

/** 兼容既有导出名：直接指向 tools-pipeline/guardrails.ts 的唯一权威集合。 */
export const WRITE_TOOLS: ReadonlySet<string> = WRITE_TOOL_NAMES;

function defaultToolsFor(toolMode: NodeConfig["toolMode"], primitive: string): string[] {
  if (toolMode === "none") return [];
  if (toolMode === "readonly") return [...READONLY_DEFAULT];
  if (toolMode === "custom") return primitive === "judge" ? [] : ["read"];
  if (primitive === "judge") return [];
  return [...READWRITE_DEFAULT];
}

/** 只读收敛 + custom 工具并入同一白名单（绝不泄露未授权内置写工具）。 */
export function resolveToolWhitelist(
  config: Pick<NodeConfig, "toolMode" | "tools">,
  customToolNames: string[] = [],
  primitive: "worker" | "judge" | "script" | "gate" | "subgraph" | "source" | "sink" = "worker",
): string[] {
  if (config.toolMode === "none") {
    return dedupeNames(customToolNames);
  }
  const declared = config.tools.length > 0 ? [...config.tools] : defaultToolsFor(config.toolMode, primitive);
  const readOnly = config.toolMode === "readonly";
  const base = stripWriteToolNamesForReadonly(declared, readOnly);
  const custom = stripWriteToolNamesForReadonly(customToolNames, readOnly);
  return dedupeNames([...base, ...custom]);
}

function toDescriptors(
  source: ToolSource,
  tools: readonly ToolDefinition[],
  opts?: { readOnly?: boolean; idPrefix?: string; metadata?: Record<string, unknown> },
): ToolDescriptor[] {
  const prefix = opts?.idPrefix ?? source;
  return tools.map((tool) => ({
    id: `${prefix}:${tool.name}`,
    name: tool.name,
    source,
    tool,
    ...(opts?.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
    ...(opts?.metadata ? { metadata: opts.metadata } : {}),
  }));
}

export interface BuildNodeToolsParams {
  node: CompiledNodePlan;
  ctx: ExecutorCreateContextV2;
  opts: PiNodeExecutorV2Options;
  req: NodeRequestV2;
  sandbox: PathSandbox;
  getActiveSandbox: () => PathSandbox;
  currentCwd: string;
  currentHooks?: NodeHooksV2;
  currentBlackboard: Record<string, { value: unknown; version: number }>;
  governance: GovernanceToolset | null;
  onProducedAttachment: (att: MediaAttachment) => void;
  onMcpDispose: (dispose: () => Promise<void>) => void;
}

export async function buildNodeToolsViaPipeline(params: BuildNodeToolsParams): Promise<BuiltTools> {
  const {
    node,
    ctx,
    opts,
    req,
    sandbox,
    getActiveSandbox,
    currentCwd,
    currentHooks,
    currentBlackboard,
    governance,
    onProducedAttachment,
    onMcpDispose,
  } = params;

  const sinks: PiSinks = { verdict: {}, plan: {}, spec: {}, structured: {} };
  const globalToolOverrides = opts.getToolMetadataOverrides?.();
  const nodeToolOverrides = node.config.toolPromptOverrides;
  const readOnly = READONLY_MODES.has(node.config.toolMode);
  const providers: ToolProvider[] = [];

  // 0. G16/P0：治理回合专用工具集放在最前，与既有 `[...governance.tools, ...customTools]` 顺序一致。
  if (governance) {
    providers.push({
      id: "governance-tools",
      source: "governance",
      provide: () => toDescriptors("governance", governance.tools),
    });
  }

  // 1. 节点内置契约 / 文档 / 协作 / 人工提问 / 黑板工具。
  providers.push({
    id: "builtin-node-contract",
    source: "builtin",
    provide: () => {
      const list: ToolDescriptor[] = [];
      if (req.taskMaterials?.length) {
        list.push(...toDescriptors("builtin", [buildMaterialReader(req.taskMaterials, opts.vault)], { readOnly: true }));
      }
      const contract = node.config.outputContract;
      if (!governance && node.primitive === "judge" && (contract.mode === "verdict" || contract.mode === "route")) {
        const edgeRoutes = Object.keys(node.conditionalOutgoing ?? {}).filter((k) => k !== "*");
        const effectiveRoutes =
          edgeRoutes.length > 0
            ? edgeRoutes
            : contract.routes && contract.routes.length > 0
              ? contract.routes
              : undefined;
        list.push(
          ...toDescriptors(
            "builtin",
            [
              judgeDecisionTool(sinks.verdict, {
                name: contract.toolName ?? "judge_decision",
                ...(effectiveRoutes ? { routes: effectiveRoutes } : {}),
                requireConditions: (contract.acceptance?.length ?? 0) > 0,
              }),
            ],
            { readOnly: true },
          ),
        );
      }
      if (!governance && contract.mode === "plan_json") {
        const carrier = node.config.specCarrierPath;
        if (carrier !== undefined && carrier !== "") {
          list.push(
            ...toDescriptors(
              "builtin",
              [
                specCarrierTool(sinks.plan, (spec) => {
                  if (node.config.toolMode === "none") {
                    throw new Error("submit_spec_disabled: toolMode=none 禁止写入 spec 载体文件");
                  }
                  const activeSandbox = getActiveSandbox() ?? sandbox;
                  const abs = activeSandbox.assertSpecCarrierPath(carrier);
                  mkdirSync(dirname(abs), { recursive: true });
                  const tmp = `${abs}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
                  writeFileSync(tmp, spec, "utf8");
                  renameSync(tmp, abs);
                }),
              ],
              { readOnly: true },
            ),
          );
        } else {
          list.push(
            ...toDescriptors("builtin", [plannerPlanTool(sinks.plan, contract.toolName ?? "submit_plan")], {
              readOnly: true,
            }),
          );
        }
      }
      if (!governance && contract.mode === "spec_json") {
        const baseSpecTool = assistantSpecTool(sinks.spec, contract.toolName ?? "submit_spec");
        const carrier = node.config.specCarrierPath;
        if (carrier !== undefined && carrier !== "") {
          const wrappedSpecTool: ToolDefinition = {
            ...baseSpecTool,
            async execute(toolCallId, params, signal, onUpdate, ctx) {
              const res = await baseSpecTool.execute(toolCallId, params, signal, onUpdate, ctx);
              if (sinks.spec.spec) {
                if (node.config.toolMode === "none") {
                  throw new Error("submit_spec_disabled: toolMode=none 禁止写入 spec 载体文件");
                }
                const activeSandbox = getActiveSandbox() ?? sandbox;
                const abs = activeSandbox.assertSpecCarrierPath(carrier);
                mkdirSync(dirname(abs), { recursive: true });
                const tmp = `${abs}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
                writeFileSync(tmp, `${JSON.stringify(sinks.spec.spec, null, 2)}\n`, "utf8");
                renameSync(tmp, abs);
              }
              return res;
            },
          };
          list.push(...toDescriptors("builtin", [wrappedSpecTool], { readOnly: true }));
        } else {
          list.push(...toDescriptors("builtin", [baseSpecTool], { readOnly: true }));
        }
      }
      if (!governance && contract.mode === "custom_schema") {
        const structuredToolName = contract.toolName?.trim() || "submit_structured_output";
        const schemaHint = contract.jsonSchema
          ? ` Must satisfy JSON Schema: ${JSON.stringify(contract.jsonSchema).slice(0, 1200)}`
          : "";
        list.push(
          ...toDescriptors(
            "builtin",
            [
              defineTool({
                name: structuredToolName,
                label: "提交结构化 JSON 产物",
                description: `Submit the final structured JSON payload matching this node's outputContract.jsonSchema.${schemaHint}`,
                parameters: Type.Object({
                  data: Type.Unknown({ description: "Structured JSON value conforming to the required schema." }),
                }),
                execute: async (_id, toolParams) => {
                  const raw = toolParams && typeof toolParams === "object" && "data" in toolParams
                    ? (toolParams as { data: unknown }).data
                    : toolParams;
                  sinks.structured.data = raw;
                  return {
                    content: [{ type: "text", text: JSON.stringify({ ok: true, captured: true }) }],
                    details: { ok: true },
                  };
                },
              }),
            ],
            { readOnly: true },
          ),
        );
      }
      if (!governance && node.config.tools.includes("office_parse")) {
        list.push(
          ...toDescriptors(
            "builtin",
            [
              defineTool({
                name: "office_parse",
                label: "解析办公文档",
                description:
                  "Parse a local PDF, DOCX, PPTX, XLSX, or CSV file into clean structured Markdown text and tables.",
                parameters: Type.Object({
                  path: Type.String({ description: "工作区相对路径、绝对路径或 mount:// 路径" }),
                }),
                execute: async (_id, toolParams) => {
                  const rawPath = String(toolParams.path ?? "").trim();
                  const activeSandbox = getActiveSandbox() ?? sandbox;
                  let targetPath = rawPath;
                  if (rawPath.startsWith("mount://")) {
                    const resolved = opts.resolveMountUri?.(rawPath);
                    if (!resolved) {
                      throw new Error(`无法解析挂载路径（未挂载或无权限）：${rawPath}`);
                    }
                    targetPath = resolved;
                  }
                  const safePath = activeSandbox.assertPath(targetPath, "read");
                  const parsed = parseOfficeFile(safePath);
                  const summary = [
                    `# 文档元数据`,
                    `- 类型：${parsed.kind}`,
                    `- 标题：${parsed.title}`,
                    `- 大小：${parsed.meta.sizeBytes} 字节`,
                    `- 字数：${parsed.meta.wordCount}`,
                    ...(parsed.meta.pageCount !== undefined ? [`- 页数：${parsed.meta.pageCount}`] : []),
                    ...(parsed.meta.sheetCount !== undefined ? [`- 工作表数：${parsed.meta.sheetCount}`] : []),
                    ...(parsed.meta.rowCount !== undefined ? [`- 数据行数：${parsed.meta.rowCount}`] : []),
                    "",
                    parsed.markdown,
                  ].join("\n");
                  return {
                    content: [{ type: "text", text: summary }],
                    details: { kind: parsed.kind, title: parsed.title, meta: parsed.meta },
                  };
                },
              }),
            ],
            { readOnly: true },
          ),
        );
      }
      return list;
    },
  });

  // 2. 浏览器工具集（治理回合一律不挂载）。
  providers.push({
    id: "browser-tools",
    source: "browser",
    provide: () => {
      if (governance || node.config.toolMode === "none") return [];
      const requestedBrowserIds = node.config.tools.filter((id) => BROWSER_TOOL_SET.has(id));
      const allowedBrowserIds = readOnly
        ? requestedBrowserIds.filter((id) => READONLY_BROWSER_TOOL_SET.has(id))
        : requestedBrowserIds;
      if (allowedBrowserIds.length === 0) return [];
      return toDescriptors(
        "browser",
        buildBrowserTools({
          ...(opts.browserBridge ? { bridge: opts.browserBridge } : {}),
          ...(node.config.browser ? { config: node.config.browser } : {}),
          workspaceDir: currentCwd,
          allowedToolIds: allowedBrowserIds,
          ...(globalToolOverrides ? { globalToolOverrides } : {}),
          ...(nodeToolOverrides ? { nodeToolOverrides } : {}),
          onAttachment: onProducedAttachment,
        }),
      );
    },
  });

  // 3. 桌面工具集与专员派单（治理回合一律不挂载）。
  providers.push({
    id: "desktop-tools",
    source: "desktop",
    provide: () => {
      if (governance || node.config.toolMode === "none") return [];
      const list: ToolDescriptor[] = [];
      const requestedDesktopIds = node.config.tools.filter((id) => DESKTOP_TOOL_SET.has(id));
      const allowedDesktopIds = readOnly
        ? requestedDesktopIds.filter((id) => READONLY_DESKTOP_TOOL_SET.has(id))
        : requestedDesktopIds;
      if (allowedDesktopIds.length > 0) {
        list.push(
          ...toDescriptors(
            "desktop",
            buildDesktopTools({
              ...(opts.desktopBridge ? { bridge: opts.desktopBridge } : {}),
              settings: opts.getDesktopSettings?.() ?? DEFAULT_DESKTOP_CONTROL_SETTINGS,
              ...(node.config.desktop ? { config: node.config.desktop } : {}),
              workspaceDir: currentCwd,
              allowedToolIds: allowedDesktopIds,
              ...(globalToolOverrides ? { globalToolOverrides } : {}),
              ...(nodeToolOverrides ? { nodeToolOverrides } : {}),
              onAttachment: onProducedAttachment,
            }),
          ),
        );
      }
      return list;
    },
  });

  // 4. 知识图书馆（普通节点与治理回合均经同一 Provider，按模式严格收敛）。
  providers.push({
    id: "knowledge-library",
    source: "knowledge",
    provide: () => {
      if (!opts.knowledgeLibrary) return [];
      if (governance) {
        const governanceKbAccess = resolveNodeKnowledgeAccessMode(
          node.config.knowledgeAccess?.knowledgeLibrary,
          node.config.toolMode,
          true,
        );
        if (governanceKbAccess === "off") return [];
        return toDescriptors(
          "knowledge",
          buildKnowledgeLibraryTools({
            library: opts.knowledgeLibrary,
            agentLabel: node.config.label || node.uid,
            readOnly: true,
            enableDesktopExecution: false,
            ...(globalToolOverrides ? { globalToolOverrides } : {}),
            ...(nodeToolOverrides ? { nodeToolOverrides } : {}),
          }),
          { readOnly: true },
        );
      }
      if (node.config.toolMode === "none") return [];
      const kbAccess = resolveNodeKnowledgeAccessMode(
        node.config.knowledgeAccess?.knowledgeLibrary,
        node.config.toolMode,
        ctx.managedRun === true,
      );
      if (kbAccess === "off") return [];
      const kbReadOnly = readOnly || kbAccess === "readonly";
      const requestedDesktopIds = node.config.tools.filter((id) => DESKTOP_TOOL_SET.has(id));
      const allowedDesktopIds = readOnly
        ? requestedDesktopIds.filter((id) => READONLY_DESKTOP_TOOL_SET.has(id))
        : requestedDesktopIds;
      return toDescriptors(
        "knowledge",
        buildKnowledgeLibraryTools({
          library: opts.knowledgeLibrary,
          agentLabel: node.config.label || node.uid,
          readOnly: kbReadOnly,
          enableDesktopExecution: !kbReadOnly && allowedDesktopIds.length > 0 && Boolean(opts.desktopBridge),
          ...(opts.desktopBridge ? { desktopBridge: opts.desktopBridge } : {}),
          ...(opts.getDesktopSettings ? { getDesktopSettings: opts.getDesktopSettings } : {}),
          ...(node.config.desktop ? { desktopConfig: node.config.desktop } : {}),
          ...(globalToolOverrides ? { globalToolOverrides } : {}),
          ...(nodeToolOverrides ? { nodeToolOverrides } : {}),
        }),
        { readOnly: kbReadOnly },
      );
    },
  });

  // 5. 独一应用专员轻量派单工具（治理/受管运行强制剥离）。
  providers.push({
    id: "app-specialists",
    source: "desktop",
    provide: () => {
      if (governance || node.config.toolMode === "none" || ctx.managedRun === true || !opts.appSpecialists) {
        return [];
      }
      return toDescriptors(
        "desktop",
        buildAppSpecialistCallerTools({
          port: opts.appSpecialists,
          callerId: `node:${node.uid}`,
        }),
        { readOnly: true, idPrefix: "specialist" },
      );
    },
  });

  // 6. 全局 Obsidian 式多格式记忆知识仓库（Vault）。
  providers.push({
    id: "vault-tools",
    source: "vault",
    provide: () => {
      if (!opts.vault) return [];
      const vaultAccess = resolveNodeKnowledgeAccessMode(
        node.config.knowledgeAccess?.vault,
        node.config.toolMode,
        governance !== null || ctx.managedRun === true,
      );
      if (vaultAccess === "off") return [];
      const governanceWritableFolders = governance
        ? resolveGovernanceWritableCabinetFolders(node.config, opts.vault)
        : [];
      const vaultReadOnly = governance ? governanceWritableFolders.length === 0 : vaultAccess === "readonly";
      return toDescriptors(
        "vault",
        buildVaultTools({
          vault: opts.vault,
          agentLabel: node.config.label || node.uid,
          readOnly: vaultReadOnly,
          ...(governance && governanceWritableFolders.length > 0
            ? { writableFolders: governanceWritableFolders }
            : {}),
          ...(globalToolOverrides ? { globalToolOverrides } : {}),
          ...(nodeToolOverrides ? { nodeToolOverrides } : {}),
        }),
        {
          readOnly: vaultReadOnly,
          ...(governance && governanceWritableFolders.length > 0
            ? { metadata: { scopedCabinetWrite: true } }
            : {}),
        },
      );
    },
  });

  // 7. MCP 桥接工具（toolMode === "none" 或治理回合绝不连接）。
  providers.push({
    id: "mcp-tools",
    source: "mcp",
    provide: async () => {
      const requestedMcpIds = node.config.mcpServers ?? [];
      if (governance || node.config.toolMode === "none" || requestedMcpIds.length === 0 || !opts.resolveMcpServers) {
        return [];
      }
      const servers = opts.resolveMcpServers(requestedMcpIds).filter((s) => s.enabled !== false);
      if (servers.length === 0) return [];
      const cuaAgentId = `${ctx.runId || "run"}:${node.uid}`;
      const connected = await connectMcpTools(servers, {
        cwd: req.cwd,
        signal: req.signal,
        baseEnv: {
          ...sandbox.sanitizedEnv(process.env),
          ...getActiveSubprocessProxyEnv("scripts"),
        },
        ...(globalToolOverrides ? { globalToolOverrides } : {}),
        ...(nodeToolOverrides ? { nodeToolOverrides } : {}),
        ...(opts.appGateway ? { appGateway: opts.appGateway, agentId: cuaAgentId } : {}),
        assertSafeUrl: (url) =>
          assertSafeOutboundUrl(url, {
            allowPrivateNetwork: opts.allowPrivateMcpNetwork === true,
          }),
        onWarning: (warning) => {
          console.warn(
            `[calcite/mcp] 节点 ${node.uid} 连接 MCP「${warning.serverId}」失败：${warning.message}`,
          );
        },
      });
      onMcpDispose(async () => {
        opts.appGateway?.releaseAllForAgent(cuaAgentId);
        await connected.dispose();
      });
      const list: ToolDescriptor[] = [...toDescriptors("mcp", connected.tools)];
      if (opts.appGateway && servers.some((s) => /^cua[-_]?driver$/i.test(s.id))) {
        list.push(
          ...toDescriptors(
            "mcp",
            buildControlledAppLeaseTools({
              gateway: opts.appGateway,
              agentId: cuaAgentId,
            }),
            { idPrefix: "mcp-lease" },
          ),
        );
      }
      return list;
    },
  });

  // 8. 并发 CLI 应用工具套件。
  providers.push({
    id: "cli-kits",
    source: "cli",
    provide: () => {
      const requestedCliKitIds = node.config.cliToolKits ?? [];
      if (
        governance ||
        node.config.toolMode === "none" ||
        requestedCliKitIds.length === 0 ||
        !opts.resolveCliToolKits
      ) {
        return [];
      }
      const cliKits = opts.resolveCliToolKits(requestedCliKitIds).filter((k) => k.enabled !== false);
      if (cliKits.length === 0) return [];
      const cliTools = buildCliKitTools(cliKits, {
        cwd: req.cwd,
        signal: req.signal,
        readOnlyOnly: node.config.toolMode === "readonly",
        baseEnv: {
          ...sandbox.sanitizedEnv(process.env),
          ...getActiveSubprocessProxyEnv("scripts"),
        },
        ...(globalToolOverrides ? { globalToolOverrides } : {}),
        ...(nodeToolOverrides ? { nodeToolOverrides } : {}),
      });
      return toDescriptors("cli", cliTools, { readOnly: node.config.toolMode === "readonly" });
    },
  });

  // 9. ask_human 与黑板读写。
  providers.push({
    id: "builtin-human-and-blackboard",
    source: "builtin",
    provide: () => {
      if (governance) return [];
      const list: ToolDescriptor[] = [];
      if (node.config.tools.includes("ask_human") && currentHooks?.askHuman) {
        const hookAsk = currentHooks.askHuman;
        const supervisorAsk = ctx.supervisor?.ask as
          | ((question: { nodeId: string; text: string } & AskHumanMeta) => Promise<string>)
          | undefined;
        list.push(
          ...toDescriptors(
            "builtin",
            [
              askHumanTool(async (nodeId, text, meta) => {
                if (supervisorAsk) {
                  return supervisorAsk({
                    nodeId,
                    text,
                    ...(meta?.options !== undefined ? { options: meta.options } : {}),
                    ...(meta?.contextSummary !== undefined ? { contextSummary: meta.contextSummary } : {}),
                  });
                }
                return hookAsk(nodeId, text);
              }, node.uid),
            ],
            { readOnly: true },
          ),
        );
      }
      if (node.config.blackboardReads.length > 0) {
        list.push(
          ...toDescriptors(
            "builtin",
            [
              blackboardReadTool({
                allowedKeys: node.config.blackboardReads,
                read: () =>
                  Object.fromEntries(
                    Object.entries(currentBlackboard).map(([key, entry]) => [key, entry.value]),
                  ),
              }),
            ],
            { readOnly: true },
          ),
        );
      }
      if (!readOnly && node.config.blackboardWrites.length > 0 && currentHooks?.blackboardWrite) {
        const allowedKeys = [...node.config.blackboardWrites];
        const blackboardWrite = (key: string, value: unknown): { version: number } | Promise<{ version: number }> =>
          currentHooks.blackboardWrite!(key, value);
        const keySchema =
          allowedKeys.length === 1
            ? Type.Literal(allowedKeys[0]!)
            : Type.Union(allowedKeys.map((k) => Type.Literal(k)));
        list.push(
          ...toDescriptors(
            "builtin",
            [
              defineTool({
                name: "blackboard_write",
                label: "写共享黑板",
                description:
                  "把某个键写入图级共享黑板。仅允许白名单键：" +
                  allowedKeys.join(", ") +
                  "。越权键会返回 {ok:false, allowed:[...]}，请改用允许的键。",
                parameters: Type.Object({ key: keySchema, value: Type.Unknown() }),
                async execute(_id, toolParams) {
                  const key = String(toolParams.key);
                  if (!allowedKeys.includes(key)) {
                    return {
                      content: [{ type: "text", text: JSON.stringify({ ok: false, allowed: allowedKeys }) }],
                      details: {},
                    };
                  }
                  const result = await blackboardWrite(key, toolParams.value);
                  return {
                    content: [{ type: "text", text: JSON.stringify({ ok: true, key, version: result.version }) }],
                    details: {},
                  };
                },
              }),
            ],
            { readOnly: false },
          ),
        );
      }
      return list;
    },
  });

  const assembled = await assembleToolsFromProviders(providers, {
    toolMode: node.config.toolMode,
    readOnly,
    isGovernance: governance !== null,
    ...(globalToolOverrides ? { globalToolOverrides } : {}),
    ...(nodeToolOverrides ? { nodeToolOverrides } : {}),
    nodeUid: node.uid,
    cwd: currentCwd,
    signal: req.signal,
  });

  if (governance) {
    const governanceNameSet = new Set<string>(governance.names);
    const readonlyEntries = assembled.toolNames.filter((name) => !governanceNameSet.has(name));
    return {
      tools: dedupeNames([
        ...resolveGovernanceTurnToolWhitelist(governance.names, node.config, node.primitive),
        ...readonlyEntries,
      ]),
      customTools: assembled.tools,
      sinks,
    };
  }

  const tools = resolveToolWhitelist(node.config, assembled.toolNames, node.primitive);
  return { tools, customTools: assembled.tools, sinks };
}

export { APP_SPECIALIST_SIGNPOST };
