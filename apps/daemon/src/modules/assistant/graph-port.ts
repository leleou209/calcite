/**
 * @calcite/daemon/modules/assistant —— 图提案落盘、室编辑/封装、节点状态、知识沉淀、资产与闸门/CLI 工具端口。
 *
 * 从 assistant-ports.ts 拆分而来（U06 · AG-06）。
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { SlotEntryRecord } from "@calcite/archive";
import {
  assertSafeId,
  canonicalJson,
  resolveNodeClass,
  ResourceNotFoundError,
  type GraphOp,
  type KnowledgeEntry,
  type MediaAttachment,
  type NodePrefabDef,
} from "@calcite/contract";
import type { AssistantInspectPorts } from "@calcite/copilot";
import type { GraphVersionInfo } from "@calcite/graph";
import { executeBuiltinWebSearch, probeCliToolKit } from "@calcite/node-agent";
import type { PrefabRegistry } from "@calcite/prefab";
import { readContextFile, writeContextFile } from "../../context-files.ts";
import { mimeTypeOf, type MountRegistry } from "../../mount-registry.ts";
import type { DaemonRunController } from "../../run-controller.ts";
import { BUILTIN_TOOL_CATALOG, type ToolsMcpRegistry } from "../../tools-mcp-registry.ts";
import {
  attachmentKindOfFile,
  readImageDimensions,
  resolveSafeMediaAsset,
} from "./media-selection-port.ts";

export interface GraphAssetPortDeps {
  workspaceDir: string;
  controller: DaemonRunController;
  mounts: MountRegistry;
  prefabs: PrefabRegistry;
  toolsRegistry?: ToolsMcpRegistry;
}

export function createGraphAndAssetPorts(
  deps: GraphAssetPortDeps,
): Pick<
  AssistantInspectPorts,
  | "listWorkspaceGraphs"
  | "listMounts"
  | "browseDirectory"
  | "readProjectContext"
  | "workspaceSnapshot"
  | "applyProposal"
  | "editChamber"
  | "wrapIntoChamber"
  | "controlNodeState"
  | "updateKnowledge"
  | "manageWorkbenchAssets"
  | "listToolsAndMcp"
  | "manageCliToolKit"
  | "webSearch"
  | "managePendingGates"
> {
  const { workspaceDir: dir, controller, mounts, prefabs, toolsRegistry } = deps;

  return {
    listWorkspaceGraphs: () =>
      controller.listGraphs({}).map((g) => {
        let nodeCount = 0;
        let edgeCount = 0;
        try {
          const topology = controller.graphLoad(g.graphId);
          nodeCount = Object.keys(topology.nodes ?? {}).length;
          edgeCount = Object.keys(topology.edges ?? {}).length;
        } catch {
          /* 孤立/损坏图包不阻断目录列举 */
        }
        return { ...g, nodeCount, edgeCount };
      }),
    listMounts: () => {
      const list = mounts.list();
      return {
        ...list,
        mounts: [
          {
            alias: "workspace",
            label: "主工作区",
            path: list.workspaceDir,
            kind: "folder",
            access: "readwrite",
            enabled: true,
          },
          ...list.mounts,
        ],
      };
    },
    browseDirectory: (input) => {
      const rawAlias = (input as { alias?: string }).alias;
      const alias = (rawAlias ?? "").trim().replace(/^@+/, "") || "workspace";
      return mounts.tree({
        ...(input as Record<string, unknown>),
        alias,
        ...(alias === "workspace" ? { includeCalcite: true } : {}),
      } as Record<string, unknown>);
    },
    readProjectContext: (input) =>
      readContextFile(dir, input as { scope: "project" | "node"; graphId?: string; nodeUid?: string; file: string }),
    workspaceSnapshot: () => {
      const graphs = controller.listGraphs({}).map((g) => ({ graphId: g.graphId, name: g.name }));
      const mountList = mounts.list().mounts.map((m) => ({
        alias: m.alias,
        label: m.label,
        kind: m.kind,
        access: m.access,
      }));
      let environmentExcerpt: string | undefined;
      try {
        const envDoc = readContextFile(dir, { scope: "project", file: "environment.md" });
        if (envDoc.exists && envDoc.content.trim()) {
          environmentExcerpt = envDoc.content.trim().slice(0, 800);
        }
      } catch {
        /* 忽略 */
      }
      return { workspaceDir: dir, graphs, mounts: mountList, ...(environmentExcerpt ? { environmentExcerpt } : {}) };
    },
    applyProposal: (input) => {
      const inp = input as {
        graphId: string;
        proposal: unknown;
        confirm: boolean;
        baseVersion?: number;
        baseHash?: string;
        expectedMinorSeq?: number;
      };
      const proposal = inp.proposal as {
        ops?: unknown[];
        id?: string;
        summary?: unknown;
        baseVersion?: number;
        baseHash?: string;
        expectedMinorSeq?: number;
      };
      if (!Array.isArray(proposal?.ops)) throw new Error("提案缺少 ops，拒绝落盘");
      const explicitBaseVersion =
        typeof proposal.baseVersion === "number"
          ? proposal.baseVersion
          : typeof inp.baseVersion === "number"
            ? inp.baseVersion
            : undefined;
      const baseHash =
        typeof proposal.baseHash === "string" && proposal.baseHash.length > 0
          ? proposal.baseHash
          : typeof inp.baseHash === "string" && inp.baseHash.length > 0
            ? inp.baseHash
            : undefined;
      const expectedMinorSeq =
        typeof proposal.expectedMinorSeq === "number"
          ? proposal.expectedMinorSeq
          : typeof inp.expectedMinorSeq === "number"
            ? inp.expectedMinorSeq
            : undefined;
      const baseVersion =
        explicitBaseVersion !== undefined ? explicitBaseVersion : controller.graphLoad(inp.graphId).version;
      return controller.graphApply({
        graphId: inp.graphId,
        baseVersion,
        idempotencyKey: `assistant-${proposal.id ?? randomUUID()}`,
        ops: proposal.ops,
        mode: "minor",
        ...(baseHash !== undefined ? { expectedHash: baseHash } : {}),
        ...(expectedMinorSeq !== undefined ? { expectedMinorSeq } : {}),
        ...(typeof proposal.summary === "string" ? { message: proposal.summary } : {}),
      });
    },
    editChamber: (input) => controller.editChamberDraft(input.graphId, input.chamberPath, input.ops as GraphOp[]),
    wrapIntoChamber: (input) =>
      controller.wrapIntoChamberDraft(input.graphId, {
        nodeUids: input.nodeUids,
        chamberUid: input.chamberUid,
        ...(input.chamberLabel !== undefined ? { chamberLabel: input.chamberLabel } : {}),
      }),
    controlNodeState: async (input) => {
      if (input.action === "reset_session") {
        const res = await controller.resetNodeSession(input.graphId, input.nodeUid, input.branchId);
        return { ...res, action: "reset_session" };
      }
      if (input.action === "pin_output") {
        const raw = controller.archiveGetEntry(input.graphId, input.nodeUid, input.entry, input.branchId) as
          | SlotEntryRecord
          | null
          | undefined;
        if (!raw) {
          throw new ResourceNotFoundError(
            "entry",
            `${input.graphId}/${input.nodeUid}${input.entry !== undefined ? `#${input.entry}` : ""}`,
          );
        }
        const payload = {
          content: raw.output?.content ?? "",
          ...(raw.output?.verdict !== undefined ? { verdict: raw.output.verdict } : {}),
          ...(raw.output?.route !== undefined ? { route: raw.output.route } : {}),
          ...(raw.output?.plan !== undefined ? { plan: raw.output.plan } : {}),
          ...(raw.output?.spec !== undefined ? { spec: raw.output.spec } : {}),
        };
        const pin = controller.archivePin(
          input.graphId,
          input.nodeUid,
          payload,
          "Pinned by assistant",
          raw.entry,
          input.branchId,
        );
        return { ok: true, action: "pin_output", nodeUid: input.nodeUid, entry: raw.entry, pin };
      }
      if (input.action === "unpin_output") {
        const res = controller.archiveUnpin(input.graphId, input.nodeUid, input.branchId);
        return { ok: true, action: "unpin_output", nodeUid: input.nodeUid, result: res };
      }
      if (input.action === "attach_asset") {
        if (!input.assetUri || input.assetUri.trim().length === 0) {
          throw new Error("attach_asset 必须提供 assetUri");
        }
        const topology = controller.graphLoad(input.graphId);
        const node = topology.nodes?.[input.nodeUid];
        if (!node) throw new ResourceNotFoundError("node", input.nodeUid);
        const resolved = resolveSafeMediaAsset(dir, mounts, input.graphId, input.assetUri);
        if (!resolved.exists || !resolved.realPath) {
          throw new ResourceNotFoundError("asset", input.assetUri);
        }
        const buf = readFileSync(resolved.realPath);
        const sha256 = createHash("sha256").update(buf).digest("hex");
        const name = input.assetName?.trim() || resolved.name;
        const mimeType = mimeTypeOf(resolved.name);
        const kind = attachmentKindOfFile(resolved.name);
        const dims = readImageDimensions(buf, mimeType);
        const attachment: MediaAttachment = {
          id: `att_${sha256.slice(0, 16)}`,
          kind,
          uri: resolved.normalizedUri,
          mimeType,
          name,
          sha256,
          sizeBytes: buf.length,
          ...(dims.width !== undefined ? { width: dims.width } : {}),
          ...(dims.height !== undefined ? { height: dims.height } : {}),
        };
        const existingAttachments = Array.isArray(node.overrides?.source?.attachments)
          ? node.overrides.source.attachments
          : [];
        const nextAttachments = [
          ...existingAttachments.filter((a) => a.uri !== attachment.uri && a.id !== attachment.id),
          attachment,
        ];
        const applied = await controller.graphApply({
          graphId: input.graphId,
          baseVersion: topology.version,
          idempotencyKey: `assistant-attach-${randomUUID()}`,
          mode: "minor",
          commitMode: "draft",
          message: `attach asset ${name} to ${input.nodeUid}`,
          ops: [
            {
              op: "patch_node_overrides",
              uid: input.nodeUid,
              patch: {
                source: {
                  ...(node.overrides?.source ?? {}),
                  attachments: nextAttachments,
                },
              },
            },
          ],
        });
        return {
          ok: true,
          action: "attach_asset",
          nodeUid: input.nodeUid,
          attachment,
          totalAttachments: nextAttachments.length,
          applied,
        };
      }
      throw new Error(`未知 control_node_state 动作：${String(input.action)}`);
    },
    updateKnowledge: async (input) => {
      const title = input.title?.trim();
      const content = input.content?.trim();
      if (!title || !content) throw new Error("title 与 content 必须为非空字符串");

      if (input.target === "knowledge_node") {
        const nodeUid = input.nodeUid?.trim();
        if (!nodeUid) throw new Error("target='knowledge_node' 必须提供 nodeUid");
        const topology = controller.graphLoad(input.graphId);
        const node = topology.nodes?.[nodeUid];
        if (!node) throw new ResourceNotFoundError("node", nodeUid);
        const cfg = prefabs.resolveInstance(node);
        const nodeClass = resolveNodeClass(node.primitive, cfg);
        if (nodeClass !== "knowledge" && !cfg.knowledge) {
          throw new Error(`节点 ${nodeUid} 不是知识库节点（当前类型：${nodeClass}）`);
        }
        const entry: KnowledgeEntry = {
          id: `ke_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
          title,
          content,
          ...(input.avoidRule?.trim() ? { avoidRule: input.avoidRule.trim() } : {}),
          ...(Array.isArray(input.tags) && input.tags.length > 0
            ? { tags: input.tags.map((t) => String(t).trim()).filter(Boolean) }
            : {}),
          updatedAt: Date.now(),
        };
        const existingEntries: KnowledgeEntry[] = Array.isArray(node.overrides?.knowledge?.entries)
          ? node.overrides.knowledge.entries
          : Array.isArray(cfg.knowledge?.entries)
            ? cfg.knowledge.entries
            : [];
        const nextEntries = [...existingEntries, entry];
        const applied = await controller.graphApply({
          graphId: input.graphId,
          baseVersion: topology.version,
          idempotencyKey: `assistant-kb-${randomUUID()}`,
          mode: "minor",
          commitMode: "draft",
          message: `update knowledge ${nodeUid}: ${title}`,
          ops: [
            {
              op: "patch_node_overrides",
              uid: nodeUid,
              patch: {
                knowledge: {
                  storeKind: cfg.knowledge?.storeKind ?? "rag",
                  ...(node.overrides?.knowledge ?? {}),
                  entries: nextEntries,
                },
              },
            },
          ],
        });
        return { ok: true, target: "knowledge_node", nodeUid, entry, totalEntries: nextEntries.length, applied };
      }

      if (input.target === "environment_md") {
        const existing = readContextFile(dir, { scope: "project", file: "environment.md" });
        const dateStr = new Date().toISOString().slice(0, 10);
        const lines = [`## [${dateStr}] ${title}`, "", content];
        if (input.avoidRule?.trim()) lines.push("", `- 避坑规则：${input.avoidRule.trim()}`);
        if (Array.isArray(input.tags) && input.tags.length > 0) {
          const cleanTags = input.tags.map((t) => String(t).trim()).filter(Boolean);
          if (cleanTags.length > 0) lines.push(`- 标签：${cleanTags.join(", ")}`);
        }
        const section = lines.join("\n");
        const baseText = existing.exists ? existing.content.trimEnd() : "";
        const nextContent = baseText.length > 0 ? `${baseText}\n\n${section}\n` : `${section}\n`;
        const written = writeContextFile(dir, { scope: "project", file: "environment.md", content: nextContent });
        return { ok: true, target: "environment_md", path: written.path, title, updatedAt: written.updatedAt };
      }

      throw new Error(`未知 update_knowledge target：${String(input.target)}`);
    },
    manageWorkbenchAssets: async (input) => {
      if (input.action === "diff_versions") {
        const versions = controller.graphVersions(input.graphId) as GraphVersionInfo[];
        const latestVersion = versions[versions.length - 1]?.version ?? 1;
        const fallbackA = versions.length >= 2 ? versions[versions.length - 2]!.version : latestVersion;
        const verA = input.versionA ?? fallbackA;
        const topoA = controller.graphLoad(input.graphId, verA);
        const topoB =
          input.versionB !== undefined ? controller.graphLoad(input.graphId, input.versionB) : controller.graphLoad(input.graphId);

        const nodesA = topoA.nodes ?? {};
        const nodesB = topoB.nodes ?? {};
        const addedNodes = Object.keys(nodesB).filter((u) => !(u in nodesA)).sort();
        const removedNodes = Object.keys(nodesA).filter((u) => !(u in nodesB)).sort();
        const modifiedNodes = Object.keys(nodesB)
          .filter((u) => u in nodesA && canonicalJson(nodesA[u]) !== canonicalJson(nodesB[u]))
          .sort();

        const edgesA = topoA.edges ?? {};
        const edgesB = topoB.edges ?? {};
        const addedEdges = Object.keys(edgesB).filter((id) => !(id in edgesA)).sort();
        const removedEdges = Object.keys(edgesA).filter((id) => !(id in edgesB)).sort();
        const modifiedEdges = Object.keys(edgesB)
          .filter((id) => id in edgesA && canonicalJson(edgesA[id]) !== canonicalJson(edgesB[id]))
          .sort();

        const hasChanges =
          addedNodes.length > 0 ||
          removedNodes.length > 0 ||
          modifiedNodes.length > 0 ||
          addedEdges.length > 0 ||
          removedEdges.length > 0 ||
          modifiedEdges.length > 0;

        return {
          action: "diff_versions",
          graphId: input.graphId,
          versionA: verA,
          versionB: input.versionB ?? "current",
          hasChanges,
          addedNodes,
          removedNodes,
          modifiedNodes,
          addedEdges,
          removedEdges,
          modifiedEdges,
        };
      }

      if (input.action === "list_versions") {
        const versions = controller.graphVersions(input.graphId) as GraphVersionInfo[];
        return {
          action: "list_versions",
          graphId: input.graphId,
          count: versions.length,
          versions,
        };
      }

      if (input.action === "restore_version") {
        const targetVersion = input.targetVersion;
        if (typeof targetVersion !== "number" || !Number.isInteger(targetVersion) || targetVersion < 1) {
          throw new Error("restore_version 必须提供合法正整数 targetVersion");
        }
        const current = controller.graphLoad(input.graphId);
        const restored = await controller.graphRestoreVersion({
          graphId: input.graphId,
          baseVersion: current.version,
          targetVersion,
          idempotencyKey: `assistant-restore-${targetVersion}-${randomUUID()}`,
          ...(input.message !== undefined ? { message: input.message } : {}),
        });
        return {
          action: "restore_version",
          graphId: input.graphId,
          targetVersion,
          result: restored,
        };
      }

      if (input.action === "list_branches") {
        const branches = controller.branchList(input.graphId);
        return {
          action: "list_branches",
          graphId: input.graphId,
          branches,
        };
      }

      if (input.action === "fork_branch") {
        const fromBranchId = input.fromBranchId?.trim() || "main";
        const topology = controller.graphLoad(input.graphId);
        const fallbackNodeUid = Object.values(topology.nodes ?? {}).find((n) => n.lifecycle === "active")?.uid;
        const atNodeUid = input.atNodeUid?.trim() || fallbackNodeUid;
        if (!atNodeUid) throw new Error("fork_branch 需要至少一个活跃节点作为分叉起点（atNodeUid）");
        const forked = controller.branchFork(input.graphId, fromBranchId, atNodeUid, input.name?.trim() || undefined);
        return {
          action: "fork_branch",
          graphId: input.graphId,
          fromBranchId,
          atNodeUid,
          ...(forked && typeof forked === "object" ? (forked as Record<string, unknown>) : { result: forked }),
        };
      }

      if (input.action === "diff_branch") {
        const branchA = input.branchA?.trim() || "main";
        const branchB = input.branchB?.trim();
        if (!branchB) throw new Error("diff_branch 必须提供 branchB");
        const report = await controller.branchDiff(input.graphId, branchA, branchB);
        return {
          action: "diff_branch",
          graphId: input.graphId,
          branchA,
          branchB,
          report,
        };
      }

      if (input.action === "create_snapshot") {
        const res = await controller.graphSnapshot({
          graphId: input.graphId,
          ...(input.message !== undefined ? { message: input.message } : {}),
        });
        return { action: "create_snapshot", ...(res as Record<string, unknown>) };
      }

      if (input.action === "create_graph") {
        const targetGraphId = input.targetGraphId?.trim();
        if (!targetGraphId) throw new Error("create_graph 必须提供 targetGraphId");
        const entry = controller.createGraph({
          graphId: targetGraphId,
          name: input.name?.trim() || targetGraphId,
        });
        return { action: "create_graph", ...entry };
      }

      if (input.action === "clone_graph") {
        const targetGraphId = input.targetGraphId?.trim();
        if (!targetGraphId) throw new Error("clone_graph 必须提供 targetGraphId");
        const entry = controller.cloneGraph(input.graphId, targetGraphId, input.name?.trim() || targetGraphId);
        return { action: "clone_graph", ...entry };
      }

      if (input.action === "save_prefab_from_node") {
        const nodeUid = input.nodeUid?.trim();
        if (!nodeUid) throw new Error("save_prefab_from_node 必须提供 nodeUid");
        const topology = controller.graphLoad(input.graphId);
        const node = topology.nodes?.[nodeUid];
        if (!node) throw new ResourceNotFoundError("node", nodeUid);
        const rawPrefabId = input.prefabId?.trim();
        const newPrefabId = rawPrefabId
          ? rawPrefabId.startsWith("ws:")
            ? rawPrefabId
            : `ws:${rawPrefabId}`
          : `ws:from-${nodeUid}`;
        assertSafeId(newPrefabId.slice(3), "prefabId");
        const displayName =
          input.name?.trim() ||
          (typeof node.overrides?.label === "string" && node.overrides.label.trim() ? node.overrides.label.trim() : nodeUid);
        const description = input.message?.trim() || `从节点 ${nodeUid} 另存的工作区预制件`;

        let saved: NodePrefabDef;
        if (node.prefabId) {
          saved = controller.prefabSaveFromInstance(
            node.prefabId,
            (node.overrides ?? {}) as Record<string, unknown>,
            { newPrefabId, name: displayName, description, asVariant: true },
          );
        } else {
          const resolved = prefabs.resolveInstance(node);
          saved = controller.prefabSave({
            id: newPrefabId,
            name: displayName,
            description,
            primitive: node.primitive,
            version: 1,
            builtin: false,
            defaults: resolved,
          });
        }
        return { action: "save_prefab_from_node", ...saved };
      }

      throw new Error(`未知 manage_workbench_assets 动作：${String(input.action)}`);
    },
    listToolsAndMcp: () => {
      const listed = toolsRegistry
        ? toolsRegistry.list()
        : { builtinTools: BUILTIN_TOOL_CATALOG, mcpServers: [], cliToolKits: [] };
      return {
        mcpServers: listed.mcpServers.map((s) => ({
          id: s.id,
          name: s.name,
          transport: s.transport,
          enabled: s.enabled,
          ...(s.description ? { description: s.description } : {}),
          ...(s.lastStatus ? { lastStatus: s.lastStatus } : {}),
          cachedToolsCount: Array.isArray(s.cachedTools) ? s.cachedTools.length : 0,
          cachedToolNames: Array.isArray(s.cachedTools) ? s.cachedTools.map((t) => t.name) : [],
        })),
        cliToolKits: listed.cliToolKits.map((k) => ({
          id: k.id,
          name: k.name,
          ...(k.category ? { category: k.category } : {}),
          command: k.command,
          enabled: k.enabled,
          ...(k.description ? { description: k.description } : {}),
          ...(k.lastStatus ? { lastStatus: k.lastStatus } : {}),
          ...(k.lastVersion ? { lastVersion: k.lastVersion } : {}),
          commandsCount: Array.isArray(k.commands) ? k.commands.length : 0,
          commandNames: Array.isArray(k.commands) ? k.commands.map((c) => c.name) : [],
        })),
        builtinTools: listed.builtinTools.map((b) => {
          const aiPrompt = "effectiveAiPrompt" in b ? b.effectiveAiPrompt : b.aiPrompt;
          return { id: b.id, name: b.name, category: b.category, aiPrompt, description: aiPrompt };
        }),
      };
    },
    manageCliToolKit: async (input) => {
      if (!toolsRegistry) throw new Error("当前运行时尚未挂载工具与 CLI 仓库");
      if (input.action === "list") {
        const listed = toolsRegistry.list();
        return {
          ok: true,
          action: "list",
          count: listed.cliToolKits.length,
          cliToolKits: listed.cliToolKits.map((k) => ({
            id: k.id,
            name: k.name,
            category: k.category,
            command: k.command,
            baseArgs: k.baseArgs,
            enabled: k.enabled,
            source: k.source,
            lastStatus: k.lastStatus,
            lastVersion: k.lastVersion,
            commands: (k.commands ?? []).map((c) => ({ name: c.name, description: c.description, readOnly: c.readOnly })),
          })),
        };
      }
      if (input.action === "probe") {
        const kitObj = (input.kit ?? {}) as { command?: string; baseArgs?: string[]; cwd?: string };
        const command = typeof kitObj.command === "string" ? kitObj.command.trim() : "";
        if (!command) throw new Error("probe 动作需要提供 kit.command");
        const probe = await probeCliToolKit(
          {
            command,
            ...(Array.isArray(kitObj.baseArgs) ? { baseArgs: kitObj.baseArgs } : {}),
            ...(typeof kitObj.cwd === "string" && kitObj.cwd.trim() ? { cwd: kitObj.cwd.trim() } : { cwd: dir }),
          },
          input.timeoutMs ?? 10_000,
        );
        return { action: "probe", command, ...probe };
      }
      if (input.action === "upsert") {
        const rawKit = { ...(input.kit ?? {}) };
        if (input.id && !rawKit.id) rawKit.id = input.id;
        if (!rawKit.source) rawKit.source = "assistant";
        const saved = toolsRegistry.upsertCliKit(rawKit);
        return { ok: true, action: "upsert", id: saved.id, name: saved.name, kit: saved };
      }
      if (input.action === "test") {
        const id = input.id?.trim();
        if (!id) throw new Error("test 动作需要提供 id");
        const tested = await toolsRegistry.testCliKit(id, input.timeoutMs ?? 10_000);
        return { action: "test", ...tested };
      }
      if (input.action === "toggle") {
        const id = input.id?.trim();
        if (!id) throw new Error("toggle 动作需要提供 id");
        const toggled = toolsRegistry.toggleCliKit(id, Boolean(input.enabled));
        return { ok: true, action: "toggle", id: toggled.id, name: toggled.name, enabled: toggled.enabled };
      }
      if (input.action === "remove") {
        const id = input.id?.trim();
        if (!id) throw new Error("remove 动作需要提供 id");
        return { action: "remove", ...toolsRegistry.removeCliKit(id) };
      }
      throw new Error(`不支持的 CLI 套件动作：${String(input.action)}`);
    },
    webSearch: async (input) => {
      if (!toolsRegistry) {
        throw new Error("当前运行时尚未挂载工具与 MCP 仓库，无法调用 Web Search API。");
      }
      const server = toolsRegistry
        .getEnabledServers()
        .find((s) => s.transport === "builtin" && s.builtinKind === "web_search");
      if (!server || !server.webSearch) {
        throw new Error(
          "尚未启用内置 Web Search API（请在「设置 → 扩展与 MCP」启用并配置 Web Search 联网搜索 API，例如 Tavily）。",
        );
      }
      const res = await executeBuiltinWebSearch(server.webSearch, input as Record<string, unknown>);
      return res.content.map((b) => b.text).join("\n");
    },
    managePendingGates: async (input) => {
      const graphRuns = controller
        .runList()
        .filter((r) => r.graphId === input.graphId || r.rootGraphId === input.graphId);
      const graphRunIds = new Set(graphRuns.map((r) => String(r.runId)));
      const belongsToGraph = (gate: { graphId?: string; runId?: string }): boolean =>
        gate.graphId === input.graphId || (typeof gate.runId === "string" && graphRunIds.has(gate.runId));

      if (input.action === "list") {
        const gates = controller.pendingGates().filter(belongsToGraph);
        return { graphId: input.graphId, count: gates.length, gates };
      }

      if (input.action === "grant_budget") {
        const extra = Number(input.extraBudgetUsd);
        if (!Number.isFinite(extra) || extra <= 0 || extra > 50) {
          throw new Error("extraBudgetUsd 需在 (0, 50] 美元之间");
        }
        let targetRunId: string | undefined;
        if (input.gateId) {
          const matchedGate = controller.pendingGates().find((g) => g.id === input.gateId && belongsToGraph(g));
          if (matchedGate?.runId) targetRunId = matchedGate.runId;
          else if (graphRunIds.has(input.gateId)) targetRunId = input.gateId;
        }
        if (!targetRunId) {
          const waitingRun = graphRuns
            .filter((r) => r.status === "waiting" || r.status === "paused")
            .sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))[0];
          targetRunId = waitingRun?.runId as string | undefined;
        }
        if (!targetRunId) throw new ResourceNotFoundError("run", input.gateId ?? input.graphId);
        await controller.resume(targetRunId, extra);
        return { ok: true, action: "grant_budget", runId: targetRunId, extraBudgetUsd: extra };
      }

      const gateId = input.gateId?.trim();
      if (!gateId) throw new Error(`${input.action} 必须提供 gateId`);
      const pending = controller.pendingGates().find((g) => g.id === gateId);
      if (pending && !belongsToGraph(pending)) throw new ResourceNotFoundError("gate", gateId);
      if (input.action === "route" && (!input.route || !input.route.trim())) {
        throw new Error("route 动作必须提供 route 目标");
      }
      const effectiveAction =
        input.action === "approve" && input.editedPayload !== undefined ? "edit_and_approve" : input.action;
      const answered = await controller.answerGate({
        gateId,
        action: effectiveAction,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.route !== undefined ? { route: input.route } : {}),
        ...(input.editedPayload !== undefined ? { editedPayload: input.editedPayload } : {}),
        ...(input.editedState !== undefined ? { editedState: input.editedState } : {}),
        decidedBy: "assistant_confirmed",
      });
      return { ok: true, action: input.action, gateId, gate: answered };
    },
  };
}
