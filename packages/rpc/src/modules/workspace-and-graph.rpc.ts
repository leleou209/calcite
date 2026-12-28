/**
 * @calcite/rpc v2 —— 系统 / 工作区 / 预制件 / 图 / 黑板 / 分支 / VCS / 项目 / 上下文域模块。
 */
import { RpcInvalidArgumentError, RpcNotConfiguredError } from "../protocol-v2.ts";
import { S, need } from "./schemas.ts";
import type { RpcDomainModule } from "./types.ts";

export const workspaceAndGraphRpcModule: RpcDomainModule = {
  domain: "workspace_and_graph",
  methods: {
    // ── system ──
    "system.ping": {
      handler: () => "pong",
    },
    "system.info": {
      handler: async (_p, deps, router) => {
        const liveModel = deps.getModelInfo ? await deps.getModelInfo() : undefined;
        const configuredProviders = liveModel?.configuredProviders ?? deps.configuredProviders;
        const defaultModel = liveModel?.defaultModel ?? deps.modelDefaults?.defaultModel;
        const copilotModel = liveModel?.copilotModel ?? deps.modelDefaults?.copilotModel;
        const thinkingLevel = liveModel?.thinkingLevel;
        const commanderDefault = liveModel?.commanderDefault;
        return {
          version: deps.version ?? "0.0.0",
          workspace: deps.getWorkspaceDir?.() ?? deps.workspaceDir,
          vcsKind: deps.getVcsKind?.() ?? deps.vcsKind ?? "copy_fallback",
          methods: router.listMethods(),
          ...(deps.agentDir !== undefined ? { agentDir: deps.agentDir } : {}),
          ...(defaultModel !== undefined ? { defaultModel } : {}),
          ...(copilotModel !== undefined ? { copilotModel } : {}),
          ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
          ...(commanderDefault !== undefined ? { commanderDefault } : {}),
          ...(configuredProviders !== undefined ? { configuredProviders } : {}),
        };
      },
    },
    "system.gc": {
      enabled: (deps) => deps.systemGc !== undefined,
      schema: {},
      handler: (p, deps) => need("system", deps.systemGc)(p ?? {}),
    },
    "system.capabilities": {
      schema: { refresh: { type: "boolean", optional: true } },
      handler: (p, deps) =>
        need("system", deps.systemCapabilities)({
          ...(typeof p.refresh === "boolean" ? { refresh: p.refresh } : {}),
        }),
    },
    "system.list_methods": {
      handler: (_p, _deps, router) => router.listMethods(),
    },

    // ── workspace ──
    "workspace.list_graphs": {
      schema: { profileTag: S.profileTag },
      handler: (p, deps) => need("workspace", deps.workspace).listGraphs({ profileTag: p.profileTag as string | undefined }),
    },
    "workspace.create_graph": {
      schema: { graphId: S.graphId, name: S.name, profileTag: S.profileTag, template: S.template },
      handler: (p, deps) =>
        need("workspace", deps.workspace).createGraph({
          graphId: p.graphId as string,
          name: p.name as string,
          description: p.description as string | undefined,
          profileTags: p.profileTags as string[] | undefined,
          template: p.template as string | undefined,
        }),
    },
    "workspace.clone_graph": {
      schema: { graphId: S.graphId, toGraphId: S.graphId, newName: S.newName },
      handler: (p, deps) =>
        need("workspace", deps.workspace).cloneGraph(
          p.graphId as string,
          p.toGraphId as string,
          p.newName as string,
        ),
    },
    "workspace.export_graph": {
      schema: {
        graphId: S.graphId,
        includePrefabs: { type: "boolean", optional: true },
        redactSecrets: { type: "boolean", optional: true },
        portable: { type: "boolean", optional: true },
      },
      handler: (p, deps) =>
        need("workspace", deps.workspace).exportGraph(p.graphId as string, {
          ...(p.includePrefabs !== undefined ? { includePrefabs: Boolean(p.includePrefabs) } : {}),
          ...(p.redactSecrets !== undefined ? { redactSecrets: Boolean(p.redactSecrets) } : {}),
          ...(p.portable !== undefined ? { portable: Boolean(p.portable) } : {}),
        }),
    },
    "workspace.import_graph": {
      schema: {
        bundle: { type: "any" },
        graphId: { ...S.graphId, optional: true },
        name: { ...S.name, optional: true },
      },
      handler: (p, deps) => {
        const port = need("workspace", deps.workspace);
        if (!port.importGraph) throw new RpcNotConfiguredError("workspace.import_graph");
        return port.importGraph({
          bundle: p.bundle,
          ...(p.graphId !== undefined ? { graphId: p.graphId as string } : {}),
          ...(p.name !== undefined ? { name: p.name as string } : {}),
        });
      },
    },
    "workspace.delete_graph": {
      schema: { graphId: S.graphId },
      handler: (p, deps) => {
        const port = need("workspace", deps.workspace);
        if (!port.deleteGraph) throw new RpcNotConfiguredError("workspace.delete_graph");
        return port.deleteGraph(p.graphId as string);
      },
    },

    // ── prefab ──
    "prefab.list": {
      handler: (p, deps) => need("prefab", deps.prefab).list(p as Record<string, unknown>),
    },
    "prefab.get": {
      schema: { prefabId: S.prefabId },
      handler: (p, deps) => need("prefab", deps.prefab).get(p.prefabId as string),
    },
    "prefab.save": {
      schema: { prefab: { type: "object" } },
      handler: (p, deps) => need("prefab", deps.prefab).save(p.prefab),
    },
    "prefab.diff_instance": {
      schema: { prefabId: S.prefabId, overrides: { type: "object", optional: true } },
      handler: (p, deps) =>
        need("prefab", deps.prefab).diffInstance(p.prefabId as string, p.overrides as Record<string, unknown>),
    },
    "prefab.preview_apply": {
      schema: {
        prefabId: S.prefabId,
        overrides: { type: "object", optional: true },
        fields: { type: "array", optional: true },
      },
      handler: (p, deps) =>
        need("prefab", deps.prefab).previewApply(
          p.prefabId as string,
          p.overrides as Record<string, unknown>,
          p.fields as string[] | undefined,
        ),
    },
    "prefab.apply_from_instance": {
      schema: {
        prefabId: S.prefabId,
        overrides: { type: "object", optional: true },
        fields: { type: "array", optional: true },
        graphId: { ...S.graphId, optional: true },
        nodeUid: { ...S.nodeUid, optional: true },
        baseVersion: { ...S.baseVersion, optional: true },
      },
      handler: (p, deps) =>
        need("prefab", deps.prefab).applyFromInstance(
          p.prefabId as string,
          p.overrides as Record<string, unknown>,
          p.fields as string[] | undefined,
          {
            graphId: p.graphId as string | undefined,
            nodeUid: p.nodeUid as string | undefined,
            baseVersion: p.baseVersion as number | undefined,
          },
        ),
    },
    "prefab.revert_instance": {
      schema: { prefabId: S.prefabId, overrides: { type: "object", optional: true } },
      handler: (p, deps) =>
        need("prefab", deps.prefab).revertInstance(p.prefabId as string, p.overrides as Record<string, unknown>),
    },
    "prefab.save_from_instance": {
      schema: {
        prefabId: S.prefabId,
        overrides: { type: "object", optional: true },
        newPrefabId: { ...S.prefabId, optional: true },
        name: { ...S.name, optional: true },
        description: { type: "string", optional: true },
        asVariant: { type: "boolean", optional: true },
      },
      handler: (p, deps) =>
        need("prefab", deps.prefab).saveFromInstance(
          p.prefabId as string,
          p.overrides as Record<string, unknown>,
          {
            newPrefabId: p.newPrefabId as string | undefined,
            name: p.name as string | undefined,
            description: p.description as string | undefined,
            asVariant: p.asVariant as boolean | undefined,
          },
        ),
    },

    // ── graph ──
    "graph.load": {
      schema: { graphId: S.graphId, version: { type: "number", optional: true } },
      handler: (p, deps) =>
        need("graph", deps.graph).load(p.graphId as string, p.version as number | undefined),
    },
    "graph.versions": {
      schema: { graphId: S.graphId },
      handler: (p, deps) => need("graph", deps.graph).versions(p.graphId as string),
    },
    "graph.validate": {
      schema: { graph: S.graph },
      handler: (p, deps) => need("graph", deps.graph).validate(p.graph),
    },
    "graph.apply": {
      schema: {
        graphId: S.graphId,
        baseVersion: S.baseVersion,
        idempotencyKey: S.idempotencyKey,
        ops: S.ops,
        message: { type: "string", optional: true },
        mode: { type: "string", optional: true },
        commitMode: { type: "string", optional: true },
        expectedMinorSeq: { type: "number", optional: true },
        expectedHash: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        if (p.expectedMinorSeq !== undefined) {
          if (typeof p.expectedMinorSeq !== "number" || !Number.isInteger(p.expectedMinorSeq) || p.expectedMinorSeq < 0) {
            throw new RpcInvalidArgumentError(`expectedMinorSeq 必须是非负整数：${String(p.expectedMinorSeq)}`);
          }
        }
        if (p.commitMode !== undefined && p.commitMode !== "draft" && p.commitMode !== "snapshot") {
          throw new RpcInvalidArgumentError(`commitMode 必须是 "draft" 或 "snapshot"：${String(p.commitMode)}`);
        }
        return need("graph", deps.graph).apply({
          graphId: p.graphId as string,
          baseVersion: p.baseVersion as number,
          idempotencyKey: p.idempotencyKey as string,
          ops: p.ops as unknown[],
          ...(typeof p.message === "string" ? { message: p.message } : {}),
          ...(p.mode === "minor" || p.mode === "version" ? { mode: p.mode } : {}),
          ...(p.commitMode === "draft" || p.commitMode === "snapshot" ? { commitMode: p.commitMode } : {}),
          ...(typeof p.expectedMinorSeq === "number" ? { expectedMinorSeq: p.expectedMinorSeq } : {}),
          ...(typeof p.expectedHash === "string" ? { expectedHash: p.expectedHash } : {}),
        });
      },
    },
    "graph.restore_version": {
      schema: {
        graphId: S.graphId,
        baseVersion: S.baseVersion,
        targetVersion: S.baseVersion,
        idempotencyKey: S.idempotencyKey,
        message: { type: "string", optional: true },
      },
      handler: (p, deps) =>
        need("graph", deps.graph).restoreVersion({
          graphId: p.graphId as string,
          baseVersion: p.baseVersion as number,
          targetVersion: p.targetVersion as number,
          idempotencyKey: p.idempotencyKey as string,
          message: p.message as string | undefined,
        }),
    },
    "graph.save_layout": {
      schema: { graphId: S.graphId, layout: { type: "object" } },
      handler: (p, deps) => need("graph", deps.graph).saveLayout(p.graphId as string, p.layout),
    },
    "graph.load_layout": {
      schema: { graphId: S.graphId },
      handler: (p, deps) => need("graph", deps.graph).loadLayout(p.graphId as string),
    },
    "graph.snapshot": {
      schema: {
        graphId: S.graphId,
        message: { type: "string", optional: true },
        idempotencyKey: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        const port = need("graph", deps.graph);
        if (!port.snapshot) throw new RpcInvalidArgumentError("graph.snapshot 端口未配置");
        return port.snapshot({
          graphId: p.graphId as string,
          ...(typeof p.message === "string" ? { message: p.message } : {}),
          ...(typeof p.idempotencyKey === "string" ? { idempotencyKey: p.idempotencyKey } : {}),
        });
      },
    },

    // ── blackboard ──
    "blackboard.read": {
      schema: { graphId: S.graphId, branchId: { ...S.branchId, optional: true } },
      handler: (p, deps) =>
        need("blackboard", deps.blackboard).read(p.graphId as string, p.branchId as string | undefined),
    },
    "blackboard.write": {
      schema: {
        graphId: S.graphId,
        key: S.key,
        value: { type: "any", optional: true },
        expectedVersion: { type: "number", optional: true },
      },
      handler: (p, deps) =>
        need("blackboard", deps.blackboard).write(
          p.graphId as string,
          p.key as string,
          p.value,
          p.branchId as string | undefined,
          p.expectedVersion as number | undefined,
        ),
    },

    // ── branch ──
    "branch.list": {
      schema: { graphId: S.graphId },
      handler: (p, deps) => need("branch", deps.branch).list(p.graphId as string),
    },
    "branch.fork": {
      schema: {
        graphId: S.graphId,
        fromBranchId: S.branchId,
        atNodeUid: S.nodeUid,
        name: { ...S.name, optional: true },
      },
      handler: (p, deps) =>
        need("branch", deps.branch).fork(
          p.graphId as string,
          p.fromBranchId as string,
          p.atNodeUid as string,
          p.name as string | undefined,
        ),
    },
    "branch.switch": {
      schema: { graphId: S.graphId, branchId: S.branchId },
      handler: (p, deps) => need("branch", deps.branch).switch(p.graphId as string, p.branchId as string),
    },
    "branch.diff": {
      schema: { graphId: S.graphId, branchA: S.branchId, branchB: S.branchId },
      handler: (p, deps) =>
        need("branch", deps.branch).diff(p.graphId as string, p.branchA as string, p.branchB as string),
    },
    "branch.promote": {
      schema: {
        graphId: S.graphId,
        branchId: S.branchId,
        applyWorkspaceSnap: { type: "boolean", optional: true },
      },
      handler: (p, deps) =>
        need("branch", deps.branch).promote(
          p.graphId as string,
          p.branchId as string,
          p.applyWorkspaceSnap as boolean | undefined,
        ),
    },

    // ── vcs ──
    "vcs.diff_snapshots": {
      schema: {
        snapRefA: { type: "string" },
        snapRefB: { type: "string" },
        path: { ...S.path, optional: true },
      },
      handler: (p, deps) =>
        need("vcs", deps.vcs).diffSnapshots(
          p.snapRefA as string,
          p.snapRefB as string,
          p.path as string | undefined,
        ),
    },
    "vcs.restore_snapshot": {
      schema: { snapRef: { type: "string" }, path: { ...S.path, optional: true } },
      handler: (p, deps) =>
        need("vcs", deps.vcs).restoreSnapshot(p.snapRef as string, p.path as string | undefined),
    },

    // ── project（W6-2 / W14）──
    "project.list": {
      schema: {},
      handler: (_p, deps) => need("project", deps.project).list(),
    },
    "project.open": {
      schema: {
        path: S.path,
        name: { ...S.name, optional: true },
        createIfMissing: { type: "boolean", optional: true },
        initGit: { type: "boolean", optional: true },
      },
      handler: (p, deps) =>
        need("project", deps.project).open({
          path: p.path as string,
          name: p.name as string | undefined,
          createIfMissing: p.createIfMissing as boolean | undefined,
          initGit: p.initGit as boolean | undefined,
        }),
    },
    "project.switch": {
      schema: { projectId: { type: "string" } },
      handler: (p, deps) => need("project", deps.project).switch({ projectId: p.projectId as string }),
    },
    "project.remove": {
      schema: { projectId: { type: "string" } },
      handler: (p, deps) => need("project", deps.project).remove({ projectId: p.projectId as string }),
    },
    "project.prune": {
      schema: {},
      handler: (_p, deps) => {
        const port = need("project", deps.project);
        if (!port.prune) throw new RpcNotConfiguredError("project.prune");
        return port.prune();
      },
    },

    // ── context（W6-3）──
    "context.read": {
      schema: {
        scope: { type: "string" },
        graphId: { ...S.graphId, optional: true },
        nodeUid: { ...S.nodeUid, optional: true },
        file: { type: "string" },
      },
      handler: (p, deps) =>
        need("context", deps.context).read({
          scope: p.scope as "project" | "graph" | "node",
          graphId: p.graphId as string | undefined,
          nodeUid: p.nodeUid as string | undefined,
          file: p.file as string,
        }),
    },
    "context.write": {
      schema: {
        scope: { type: "string" },
        graphId: { ...S.graphId, optional: true },
        nodeUid: { ...S.nodeUid, optional: true },
        file: { type: "string" },
        content: { type: "string" },
      },
      handler: (p, deps) =>
        need("context", deps.context).write({
          scope: p.scope as "project" | "graph" | "node",
          graphId: p.graphId as string | undefined,
          nodeUid: p.nodeUid as string | undefined,
          file: p.file as string,
          content: p.content as string,
        }),
    },
  },
};
