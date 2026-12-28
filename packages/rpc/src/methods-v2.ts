/**
 * @calcite/rpc v2 —— 域模块注册表总装配入口（薄层）。
 *
 * Stage 4 总线反转：
 * - 所有域方法已拆入 `./modules/*.rpc.ts`；
 * - `RPC_V2_METHODS` 由 `RPC_DOMAIN_MODULES` 自动派生，严禁手写重复方法清单；
 * - 全部 Port 类型与 `createRpcRouterV2` / `createWorkspacePort` 保持 100% 兼容导出。
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertSafeId } from "@calcite/contract";
import { writeFileAtomic, type WorkspaceCatalog } from "@calcite/store";
import { RpcRouterV2 } from "./protocol-v2.ts";
import {
  RPC_DOMAIN_MODULES,
  deriveRpcMethods,
  type RpcDomainModule,
  type RpcMethodSpec,
} from "./modules/index.ts";
import type { RpcV2Deps, WorkspacePort } from "./modules/ports.ts";

export { RPC_DOMAIN_MODULES, deriveRpcMethods };
export type { RpcDomainModule, RpcMethodSpec };

export type {
  ExportGraphOptions,
  ImportGraphInput,
  WorkspacePort,
  PrefabPort,
  GraphPort,
  BlackboardPort,
  ArchivePort,
  BranchPort,
  VcsPort,
  RunPort,
  SupervisePort,
  CopilotPort,
  AssistantPort,
  AssistantContextRef,
  AssistantPermissionTier,
  AssistantAttachmentRef,
  ModelPort,
  ProjectPort,
  ContextPort,
  MountKind,
  MountAccess,
  MountVcsStrategy,
  MountEntry,
  MountTreeEntry,
  MountListResult,
  MountTreeResult,
  MediaAttachmentKind,
  MediaAttachment,
  MountPort,
  ToolsMcpPort,
  BrowserPort,
  DesktopPort,
  WebPort,
  ScriptPort,
  EnvironmentPort,
  TerminalPort,
  CollabTablePort,
  TriggerPort,
  GovernancePort,
  RpcV2Deps,
} from "./modules/ports.ts";

/** 默认 workspace 端口适配（基于 @calcite/store 的 WorkspaceCatalog）。 */
export function createWorkspacePort(workspaceDir: string, catalog: WorkspaceCatalog): WorkspacePort {
  const graphsDir = join(workspaceDir, ".calcite", "graphs");
  return {
    listGraphs: (filter) => catalog.listGraphs(filter),
    createGraph: ({ graphId, name, description, profileTags }) => {
      assertSafeId(graphId, "graphId");
      const dir = join(graphsDir, graphId);
      mkdirSync(dir, { recursive: true });
      const now = Date.now();
      const graphJson = JSON.stringify(
        {
          schemaVersion: 2,
          id: graphId,
          name,
          description,
          profileTags: profileTags ?? [],
          version: 1,
          maxLoopCount: 5,
          blackboard: {},
          nodes: {},
          edges: {},
        },
        null,
        2,
      );
      writeFileAtomic(join(dir, "graph.json"), graphJson);
      writeFileAtomic(join(dir, "versions", "1.json"), graphJson);
      writeFileAtomic(
        join(dir, "versions", "index.json"),
        JSON.stringify(
          {
            graphId,
            versions: [{ version: 1, timestamp: now, message: "create_graph" }],
          },
          null,
          2,
        ),
      );
      writeFileAtomic(
        join(dir, "layout.json"),
        JSON.stringify({ schemaVersion: 1, graphId, nodes: {} }, null, 2),
      );
      const entry = {
        graphId,
        name,
        description,
        profileTags: profileTags ?? [],
        version: 1,
        dir: graphId,
      };
      catalog.registerGraph(entry);
      return entry;
    },
    cloneGraph: (fromGraphId, toGraphId, newName) =>
      catalog.cloneGraphFiles(fromGraphId, toGraphId, newName),
    exportGraph: (graphId, opts) => {
      assertSafeId(graphId, "graphId");
      const dir = join(graphsDir, graphId);
      const graph = JSON.parse(readFileSync(join(dir, "graph.json"), "utf8")) as unknown;
      const layoutFile = join(dir, "layout.json");
      const layout = existsSync(layoutFile)
        ? (JSON.parse(readFileSync(layoutFile, "utf8")) as unknown)
        : undefined;
      return {
        bundleFormat: "calcite.portable.v1",
        exportedAt: new Date().toISOString(),
        graph,
        layout,
        prefabs: opts?.includePrefabs === false ? [] : [],
      };
    },
    deleteGraph: (graphId) => catalog.deleteGraph(graphId),
  };
}

/**
 * 创建 v2 路由器：自动装配全部 `RPC_DOMAIN_MODULES`。
 * 方法集以 `system.list_methods` 为单一真相。
 */
export function createRpcRouterV2(deps: RpcV2Deps): RpcRouterV2 {
  const router = new RpcRouterV2({ workspace: deps.workspaceDir });

  for (const mod of RPC_DOMAIN_MODULES) {
    for (const [methodName, spec] of Object.entries(mod.methods)) {
      if (spec.enabled && !spec.enabled(deps)) continue;
      router.register(
        methodName,
        (params) => spec.handler(params, deps, router),
        spec.schema,
      );
    }
  }

  return router;
}

/** 供测试 / 调用方断言使用：自动派生自 `RPC_DOMAIN_MODULES`（排序后、零重名）。 */
export const RPC_V2_METHODS: string[] = deriveRpcMethods(RPC_DOMAIN_MODULES);
