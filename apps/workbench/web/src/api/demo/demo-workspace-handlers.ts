/**
 * DemoDaemon domain handlers — demo-workspace-handlers.
 */
import type {
  EdgeDef,
  GraphApplyResult,
  GraphSummary,
  NodeConfig,
  NodeInstance,
  Prefab,
  SlotMeta,
  Topology,
} from "../../types.ts";

import type {
  ProjectListResult,
  ProjectOpenResult,
  ProjectSummary,
} from "../transport.ts";

import { basenameOfPath } from "../transport.ts";

import {
  canonicalDeepEqual,
  deepMergeConfigField,
  resolvePrefabDefaults,
} from "../../lib/prefab-diff.ts";

import {
  CONTEXT_FILE_WHITELIST,
  DEMO_ENVIRONMENT_MD,
  DEMO_WEB_ENVIRONMENT_MD,
  DemoRpcError,
  badRequest,
  clone,
  invalid,
  joinDemoPath,
  normalizeDemoPath,
  notFound,
  now,
} from "./demo-constants.ts";

import { edge, node } from "./demo-seed-graphs.ts";

import type { DemoDaemonState } from "./demo-state.ts";

import { emitGraphEvent } from "./demo-events-run.ts";

export function apply(d: DemoDaemonState, 
    graphId: string,
    p: Record<string, unknown>,
  ): GraphApplyResult & { minor?: boolean; draft?: boolean; minorSeq?: number; hash?: string; hasDraftChanges?: boolean } {
    if (p.commitMode !== undefined && p.commitMode !== "draft" && p.commitMode !== "snapshot") {
      throw new DemoRpcError(-32602, `非法 commitMode：${String(p.commitMode)}`, 400, "INVALID_PARAMS");
    }
    const graph = requireGraph(d, graphId);
    const idempotencyKey = typeof p.idempotencyKey === "string" && p.idempotencyKey.length > 0 ? p.idempotencyKey : undefined;
    if (idempotencyKey) {
      const existing = d.idempotency.get(graphId)?.get(idempotencyKey);
      if (existing !== undefined) {
        const snapshot = d.topologyVersions.get(graphId)?.get(existing) ?? graph;
        return {
          ok: true,
          version: existing,
          graph: clone(snapshot),
          warnings: clone(d.diagnostics.filter((d) => d.severity === "warning")),
          deduplicated: true,
        };
      }
    }
    const baseVersion = Number(p.baseVersion);
    if (Number.isFinite(baseVersion) && baseVersion !== graph.version) {
      throw new DemoRpcError(-32009, "图版本冲突", 409, "GRAPH_VERSION_CONFLICT", {
        baseVersion,
        currentVersion: graph.version,
      });
    }
    const ops = Array.isArray(p.ops) ? (p.ops as Array<Record<string, unknown>>) : [];
    const draft = clone(graph);
    for (const op of ops) {
      const kind = String(op.op);
      if (kind === "instantiate_prefab") {
        const uid = String(op.uid ?? `n_${draft.version}_${Object.keys(draft.nodes).length + 1}`);
        const prefab = d.prefabList.find((x) => x.id === op.prefabId);
        draft.nodes[uid] = node(uid, String(op.prefabId), prefab?.primitive ?? "worker", { ...(prefab?.defaults ?? {}), ...(op.overrides as Partial<NodeConfig> | undefined) });
      } else if (kind === "add_custom_node") {
        const uid = String(op.uid ?? `n_custom_${Object.keys(draft.nodes).length + 1}`);
        draft.nodes[uid] = node(uid, "", (op.primitive ?? "worker") as NodeInstance["primitive"], op.config as Partial<NodeConfig>);
      } else if (kind === "patch_node_overrides") {
        const target = draft.nodes[String(op.uid)];
        if (!target) throw invalid(`节点不存在：${String(op.uid)}`);
        target.overrides = { ...target.overrides, ...(op.patch as Partial<NodeConfig>) };
        if (Array.isArray(op.unsetFields)) {
          for (const field of op.unsetFields as string[]) delete (target.overrides as Record<string, unknown>)[field];
        }
      } else if (kind === "set_node_exec_mode") {
        const target = draft.nodes[String(op.uid)];
        if (!target) throw invalid("节点不存在");
        target.execMode = op.execMode as NodeInstance["execMode"];
      } else if (kind === "archive_node") {
        const target = draft.nodes[String(op.uid)];
        if (!target) throw invalid("节点不存在");
        target.lifecycle = "archived";
        for (const e of Object.values(draft.edges)) if (e.from === target.uid || e.to === target.uid) e.enabled = false;
      } else if (kind === "restore_node") {
        const target = draft.nodes[String(op.uid)];
        if (!target) throw invalid("节点不存在");
        target.lifecycle = "active";
      } else if (kind === "add_edge") {
        const e = op.edge as EdgeDef;
        if (!e || !draft.nodes[e.from] || !draft.nodes[e.to]) throw invalid("边引用了不存在的节点");
        draft.edges[e.id] = { ...e, enabled: e.enabled !== false };
      } else if (kind === "update_edge") {
        const id = String(op.id);
        if (!draft.edges[id]) throw invalid("边不存在");
        draft.edges[id] = { ...draft.edges[id]!, ...(op.patch as Partial<EdgeDef>) };
      } else if (kind === "delete_edge") {
        delete draft.edges[String(op.id)];
      } else if (kind === "upsert_blackboard_slot") {
        const slot = op.slot as { key: string; title?: string; valueType?: string };
        draft.blackboard[slot.key] = { key: slot.key, title: slot.title ?? slot.key, valueType: slot.valueType ?? "json" };
      } else if (kind === "delete_blackboard_slot") {
        delete draft.blackboard[String(op.key)];
      } else if (kind === "rebind_node_prefab") {
        const target = draft.nodes[String(op.uid)];
        if (!target || target.lifecycle !== "active") throw invalid(`节点不存在或已归档：${String(op.uid)}`);
        const prefabsById = prefabMap(d);
        if (op.prefabId === undefined || op.prefabId === null) {
          // Unpack：展平当前生效配置并解绑。
          target.overrides = deepMergeConfigField(
            resolvePrefabDefaults(target.prefabId, prefabsById).defaults,
            target.overrides,
          ) as Partial<NodeConfig>;
          delete target.prefabId;
          delete target.syncedPrefabVersion;
        } else {
          const targetPrefab = prefabsById[String(op.prefabId)];
          if (!targetPrefab) throw notFound(`目标预制件不存在：${String(op.prefabId)}`);
          if (targetPrefab.primitive !== target.primitive) {
            throw invalid(`跨原语重绑被拒绝：${target.primitive} → ${targetPrefab.primitive}`);
          }
          const effectiveBefore = deepMergeConfigField(
            resolvePrefabDefaults(target.prefabId, prefabsById).defaults,
            target.overrides,
          ) as Record<string, unknown>;
          if (op.clearMatchingOverrides !== false) {
            const targetDefaults = resolvePrefabDefaults(targetPrefab.id, prefabsById).defaults as Record<string, unknown>;
            const nextOverrides: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(effectiveBefore)) {
              if (!canonicalDeepEqual(value, targetDefaults[key])) nextOverrides[key] = value;
            }
            target.overrides = nextOverrides as Partial<NodeConfig>;
          }
          target.prefabId = targetPrefab.id;
          target.syncedPrefabVersion = targetPrefab.version;
        }
      } else if (kind === "update_graph_meta") {
        Object.assign(draft, op.patch);
      }
    }
    // Stage 1：支持 commitMode: "draft" | "snapshot"，并与既有 mode: "minor" 100% 兼容。
    const commitMode = p.commitMode as "draft" | "snapshot" | undefined;
    const isDraft = commitMode === "draft";
    const minorMode = commitMode === "snapshot" ? false : (isDraft || p.mode === "minor");
    draft.version = minorMode ? graph.version : graph.version + 1;
    d.graphs.set(graphId, draft);
    let minorSeq: number | undefined;
    if (minorMode) {
      minorSeq = (d.draftMinorSeq.get(graphId) ?? 0) + 1;
      d.draftMinorSeq.set(graphId, minorSeq);
    } else {
      d.draftMinorSeq.set(graphId, 0);
      rememberVersion(d, graphId, draft);
      if (idempotencyKey) {
        const table = d.idempotency.get(graphId) ?? new Map<string, number>();
        table.set(idempotencyKey, draft.version);
        d.idempotency.set(graphId, table);
      }
      const versions = d.versions.get(graphId) ?? [];
      versions.unshift({ version: draft.version, timestamp: Date.now(), message: String(p.message ?? "workbench apply") });
      d.versions.set(graphId, versions);
    }
    const rev = graphRevision(d, graphId, draft);
    const hasDraft = hasDraftChanges(d, graphId);
    emitGraphEvent(d, graphId, "graph_version_bumped", {
      graphId,
      version: draft.version,
      ...(minorMode
        ? { minor: true, ...(isDraft ? { draft: true } : {}), ...(minorSeq !== undefined ? { minorSeq } : {}) }
        : {}),
      ...(commitMode === "snapshot" ? { snapshot: true } : {}),
      hash: rev.hash,
    });
    return {
      ok: true,
      version: draft.version,
      graph: clone(draft),
      warnings: clone(d.diagnostics),
      deduplicated: false,
      ...(minorMode
        ? { minor: true, ...(isDraft ? { draft: true } : {}), ...(minorSeq !== undefined ? { minorSeq } : {}) }
        : {}),
      hash: rev.hash,
      hasDraftChanges: hasDraft,
    };
  }

  /** Stage 1：手动归档版本快照（与后端 graph.snapshot 语义一致）。 */

export function snapshotGraph(d: DemoDaemonState, graphId: string, p: Record<string, unknown>): Record<string, unknown> {
    const graph = requireGraph(d, graphId);
    const message = typeof p.message === "string" ? p.message.trim() : "";
    const idempotencyKey =
      typeof p.idempotencyKey === "string" && p.idempotencyKey.trim().length > 0
        ? p.idempotencyKey.trim()
        : undefined;
    if (idempotencyKey) {
      const existing = d.snapshotIdempotency.get(graphId)?.get(idempotencyKey);
      if (existing !== undefined) {
        const rev = graphRevision(d, graphId, graph);
        return {
          ok: true,
          version: existing,
          created: false,
          deduplicated: true,
          hasDraftChanges: hasDraftChanges(d, graphId),
          revision: rev,
          graph: clone(graph),
        };
      }
    }

    const dirty = hasDraftChanges(d, graphId);
    if (!dirty && message.length === 0) {
      const rev = graphRevision(d, graphId, graph);
      return {
        ok: true,
        version: graph.version,
        created: false,
        hasDraftChanges: false,
        revision: rev,
        graph: clone(graph),
      };
    }

    const next = clone(graph);
    next.version = graph.version + 1;
    d.graphs.set(graphId, next);
    d.draftMinorSeq.set(graphId, 0);
    rememberVersion(d, graphId, next);
    const versions = d.versions.get(graphId) ?? [];
    versions.unshift({
      version: next.version,
      timestamp: Date.now(),
      message: message || "手动保存版本快照",
    });
    d.versions.set(graphId, versions);
    if (idempotencyKey) {
      const table = d.snapshotIdempotency.get(graphId) ?? new Map<string, number>();
      table.set(idempotencyKey, next.version);
      d.snapshotIdempotency.set(graphId, table);
    }
    const rev = graphRevision(d, graphId, next);
    emitGraphEvent(d, graphId, "graph_version_bumped", {
      graphId,
      version: next.version,
      minor: false,
      snapshot: true,
      minorSeq: rev.minorSeq,
      hash: rev.hash,
    });
    return {
      ok: true,
      version: next.version,
      created: true,
      hasDraftChanges: false,
      revision: rev,
      graph: clone(next),
    };
  }

export function hasDraftChanges(d: DemoDaemonState, graphId: string): boolean {
    const graph = d.graphs.get(graphId);
    if (!graph) return false;
    const snap = d.topologyVersions.get(graphId)?.get(graph.version);
    if (!snap) return false;
    return !canonicalDeepEqual(graph, snap);
  }

export function graphRevision(d: DemoDaemonState, 
    graphId: string,
    graph: Topology,
  ): { version: number; minorSeq: number; hash: string } {
    const raw = JSON.stringify(graph);
    let h = 2166136261;
    for (let i = 0; i < raw.length; i += 1) {
      h ^= raw.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return {
      version: graph.version,
      minorSeq: d.draftMinorSeq.get(graphId) ?? 0,
      hash: (h >>> 0).toString(16).padStart(8, "0"),
    };
  }

export function restoreVersion(d: DemoDaemonState, graphId: string, p: Record<string, unknown>): Record<string, unknown> {
    const graph = requireGraph(d, graphId);
    const targetVersion = Number(p.targetVersion);
    if (!Number.isInteger(targetVersion) || targetVersion < 1) {
      throw new DemoRpcError(-32602, `targetVersion 必须为正整数：${String(p.targetVersion)}`, 400, "INVALID_PARAMS");
    }
    const idempotencyKey = String(p.idempotencyKey ?? "");
    if (!idempotencyKey) {
      throw new DemoRpcError(-32602, "idempotencyKey 不能为空", 400, "INVALID_PARAMS");
    }
    const existing = d.idempotency.get(graphId)?.get(idempotencyKey);
    if (existing !== undefined) {
      const snapshot = d.topologyVersions.get(graphId)?.get(existing) ?? graph;
      return {
        ok: true,
        version: existing,
        graph: clone(snapshot),
        restoredFrom: targetVersion,
        warnings: clone(d.diagnostics.filter((d) => d.severity === "warning")),
        deduplicated: true,
      };
    }
    const baseVersion = Number(p.baseVersion);
    if (baseVersion !== graph.version) {
      throw new DemoRpcError(-32009, "图版本冲突", 409, "GRAPH_VERSION_CONFLICT", {
        baseVersion,
        currentVersion: graph.version,
      });
    }
    const target = d.topologyVersions.get(graphId)?.get(targetVersion);
    if (!target) throw notFound(`历史版本不存在：v${targetVersion}`);
    const draft = clone(target);
    draft.id = graphId;
    draft.version = graph.version + 1;
    d.graphs.set(graphId, draft);
    rememberVersion(d, graphId, draft);
    const versions = d.versions.get(graphId) ?? [];
    versions.unshift({ version: draft.version, timestamp: Date.now(), message: String(p.message ?? `恢复 v${targetVersion}`) });
    d.versions.set(graphId, versions);
    const table = d.idempotency.get(graphId) ?? new Map<string, number>();
    table.set(idempotencyKey, draft.version);
    d.idempotency.set(graphId, table);
    emitGraphEvent(d, graphId, "graph_version_bumped", {
      graphId,
      version: draft.version,
      restoredFrom: targetVersion,
    });
    return {
      ok: true,
      version: draft.version,
      graph: clone(draft),
      restoredFrom: targetVersion,
      warnings: clone(d.diagnostics.filter((d) => d.severity === "warning")),
      deduplicated: false,
    };
  }

export function seedVersionHistory(d: DemoDaemonState, graphId: string): void {
    const topology = d.graphs.get(graphId);
    if (!topology) return;
    const table = d.topologyVersions.get(graphId) ?? new Map<number, Topology>();
    for (const info of d.versions.get(graphId) ?? []) {
      if (!table.has(info.version)) table.set(info.version, clone(topology));
    }
    d.topologyVersions.set(graphId, table);
  }

export function rememberVersion(d: DemoDaemonState, graphId: string, topology: Topology): void {
    const table = d.topologyVersions.get(graphId) ?? new Map<number, Topology>();
    table.set(topology.version, clone(topology));
    d.topologyVersions.set(graphId, table);
  }

export function prefabMap(d: DemoDaemonState): Record<string, Prefab> {
    return Object.fromEntries(d.prefabList.map((prefab) => [prefab.id, prefab]));
  }

  // ── Wave 3 · model.* / run.metrics 内存模拟 ─────────────────────────

export function summaries(d: DemoDaemonState): GraphSummary[] {
    return [...d.graphs.values()]
      .filter((graph) => (d.graphOwners.get(graph.id) ?? d.activeProjectId) === d.activeProjectId)
      .map((g) => ({
        graphId: g.id,
        name: g.name,
        description: g.description,
        profileTags: g.profileTags,
        version: g.version,
        updatedAt: now - 60000,
      }));
  }

export function requireGraph(d: DemoDaemonState, graphId: string): Topology {
    const graph = d.graphs.get(graphId);
    if (!graph) throw notFound(`图不存在：${graphId}`);
    const owner = d.graphOwners.get(graphId);
    if (owner && owner !== d.activeProjectId) {
      throw notFound(`图不属于当前项目：${graphId}（请先切换到对应项目）`);
    }
    return graph;
  }

export function slotMetaFor(d: DemoDaemonState, graphId: string): Record<string, SlotMeta> {
    const entries = d.slotEntries.get(graphId) ?? {};
    const out: Record<string, SlotMeta> = {};
    for (const [uid, list] of Object.entries(entries)) {
      const pin = d.pins.get(uid);
      out[uid] = {
        nodeUid: uid,
        entryCount: list.length,
        ...(list.length ? { latestEntry: list[list.length - 1]!.entry } : {}),
        ...(pin ? { pin: clone(pin) } : {}),
      };
    }
    return out;
  }

  // ── Wave 6 · W6-6 项目 / 上下文 / 已载入模型内部实现 ─────────────────

  /** 两个内置示例项目：calcite-demo（工程主线）与 my-web-app（营销站），各带 environment.md。 */

export function seedProjects(d: DemoDaemonState): void {
    const createdAt = now - 7 * 86400000;
    d.projects.set("calcite-demo", {
      projectId: "calcite-demo",
      name: "calcite-demo",
      path: "C:/demo/projects/calcite-demo",
      git: true,
      gitBranch: "feature/wave6",
      gitDirty: true,
      createdAt,
      lastOpenedAt: now - 120000,
    });
    d.projects.set("my-web-app", {
      projectId: "my-web-app",
      name: "my-web-app",
      path: "C:/demo/projects/my-web-app",
      git: true,
      gitBranch: "main",
      gitDirty: false,
      createdAt,
      lastOpenedAt: now - 3600000,
    });
    d.contextDocs.set("project:calcite-demo:environment.md", { content: DEMO_ENVIRONMENT_MD, updatedAt: now - 86400000 });
    d.contextDocs.set("project:my-web-app:environment.md", { content: DEMO_WEB_ENVIRONMENT_MD, updatedAt: now - 86400000 });
  }

export function projectListResult(d: DemoDaemonState): ProjectListResult {
    const active = d.projects.get(d.activeProjectId);
    return {
      activeProjectId: d.activeProjectId,
      activeWorkspaceDir: active?.path ?? "",
      projects: [...d.projects.values()].map((project) => clone(project)),
    };
  }

export function firstGraphIdOf(d: DemoDaemonState, projectId: string): string | undefined {
    for (const graphId of d.graphs.keys()) {
      if ((d.graphOwners.get(graphId) ?? d.activeProjectId) === projectId) return graphId;
    }
    return undefined;
  }

  /** 热切换互斥：当前项目仍有 running Run 时明确 409，绝不破坏正在写入的 Git 工作区。 */

export function assertNoRunningRun(d: DemoDaemonState): void {
    const running = [...d.runs.values()].some(
      (run) => run.status === "running" && (d.graphOwners.get(run.graphId) ?? d.activeProjectId) === d.activeProjectId,
    );
    if (running) {
      throw new DemoRpcError(
        -32009,
        "当前项目仍有运行中的 Run：请先停止运行再切换项目，避免破坏正在写入的 Git 工作区",
        409,
        "PROJECT_RUN_ACTIVE",
      );
    }
  }

  /** W7-6：Demo 主工作区固定为 `demo://workspace`；外部挂载全部在内存虚拟化。 */

export function switchProject(d: DemoDaemonState, p: Record<string, unknown>): ProjectOpenResult {
    const projectId = String(p.projectId ?? "");
    const target = d.projects.get(projectId);
    if (!target) throw notFound(`项目不存在：${projectId}`);
    if (projectId === d.activeProjectId) {
      return { project: clone(target), activeWorkspaceDir: target.path };
    }
    assertNoRunningRun(d);
    d.activeProjectId = projectId;
    target.lastOpenedAt = Date.now();
    return { project: clone(target), activeWorkspaceDir: target.path };
  }

export function openProject(d: DemoDaemonState, p: Record<string, unknown>): ProjectOpenResult {
    const rawPath = typeof p.path === "string" ? p.path.trim() : "";
    if (!rawPath) throw badRequest("本地目录路径不能为空");
    if (/[\r\n\u0000-\u001f]/.test(rawPath)) throw badRequest("路径不得包含换行或控制字符");
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawPath) && !/^file:\/\//i.test(rawPath)) {
      throw badRequest("请填写本地磁盘路径，不要填写网址");
    }
    const path = normalizeDemoPath(rawPath.replace(/^file:\/\//i, ""));
    const existing = [...d.projects.values()].find((project) => project.path === path);
    if (existing) {
      if (existing.projectId !== d.activeProjectId) assertNoRunningRun(d);
      d.activeProjectId = existing.projectId;
      existing.lastOpenedAt = Date.now();
      return { project: clone(existing), activeWorkspaceDir: existing.path };
    }
    if (p.createIfMissing !== true) {
      throw new DemoRpcError(
        -32022,
        `目录不存在：${path}（可勾选「目录不存在时自动创建」）`,
        422,
        "WORKSPACE_NOT_FOUND",
      );
    }
    assertNoRunningRun(d);
    const name = typeof p.name === "string" && p.name.trim() ? p.name.trim() : basenameOfPath(path) || "未命名项目";
    const projectId = uniqueProjectId(d, name);
    const initGit = p.initGit === true;
    const project: ProjectSummary = {
      projectId,
      name,
      path,
      git: initGit,
      ...(initGit ? { gitBranch: "main", gitDirty: false } : {}),
      createdAt: Date.now(),
      lastOpenedAt: Date.now(),
    };
    d.projects.set(projectId, project);
    d.activeProjectId = projectId;
    return { project: clone(project), activeWorkspaceDir: project.path };
  }

export function uniqueProjectId(d: DemoDaemonState, name: string): string {
    const base = name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
    let candidate = base;
    let index = 2;
    while (d.projects.has(candidate)) candidate = `${base}-${index++}`;
    return candidate;
  }

  /** `project.remove` 只从内存注册表移除，绝不删除任何“磁盘文件”（Demo 亦不删图数据）。 */

export function removeProject(d: DemoDaemonState, p: Record<string, unknown>): { ok: true; projectId: string } {
    const projectId = String(p.projectId ?? "");
    if (!d.projects.has(projectId)) throw notFound(`项目不存在：${projectId}`);
    if (projectId === d.activeProjectId) {
      throw new DemoRpcError(-32022, "不能移除当前活跃项目：请先切换到其他项目", 422, "PROJECT_ACTIVE");
    }
    d.projects.delete(projectId);
    return { ok: true, projectId };
  }

export function pruneProjects(d: DemoDaemonState): { ok: true; removed: number; remaining: number } {
    const isTempPath = (pathStr: string): boolean => /[\\/](?:temp|tmp)[\\/]/i.test(pathStr);
    let removed = 0;
    for (const [id, proj] of [...d.projects.entries()]) {
      if (id === d.activeProjectId) continue;
      if (isTempPath(proj.path)) {
        d.projects.delete(id);
        removed += 1;
      }
    }
    return { ok: true, removed, remaining: d.projects.size };
  }

  /** 白名单 + 防路径穿越：把 context.read / write 入参解析为内存键与可读路径。 */

export function resolveContextTarget(d: DemoDaemonState, p: Record<string, unknown>): { key: string; path: string } {
    const scope = String(p.scope ?? "");
    const file = typeof p.file === "string" ? p.file.trim() : "";
    if (scope !== "project" && scope !== "graph" && scope !== "node") {
      throw badRequest(`不支持的 context scope：${String(p.scope ?? "")}`);
    }
    if (!file) throw badRequest("file 不能为空");
    if (/[\\/]/.test(file) || file.includes("..") || file.startsWith(".")) {
      throw badRequest(`file 只允许白名单文件名，禁止路径分隔符与 ..：${file}`);
    }
    const allowed: readonly string[] = CONTEXT_FILE_WHITELIST[scope];
    if (!allowed.includes(file)) {
      throw badRequest(`scope=${scope} 仅允许这些 Markdown 文件：${allowed.join(" / ")}`);
    }
    const project = d.projects.get(d.activeProjectId);
    if (!project) throw notFound("当前没有活跃项目");
    if (scope === "project") {
      return { key: `project:${project.projectId}:${file}`, path: joinDemoPath(project.path, file) };
    }
    const graphId = String(p.graphId ?? "");
    if (!graphId) throw badRequest("graph / node scope 需要 graphId");
    const graph = requireGraph(d, graphId);
    if (scope === "graph") {
      return { key: `graph:${graphId}:${file}`, path: joinDemoPath(project.path, `.calcite/graphs/${graphId}/${file}`) };
    }
    const nodeUid = String(p.nodeUid ?? "");
    if (!nodeUid) throw badRequest("node scope 需要 nodeUid");
    if (!graph.nodes[nodeUid]) throw notFound(`节点不存在：${nodeUid}`);
    return {
      key: `node:${graphId}:${nodeUid}:${file}`,
      path: joinDemoPath(project.path, `.calcite/graphs/${graphId}/nodes/${nodeUid}/${file}`),
    };
  }

  /** 无显式 loaded 集合时回退 provider.configured（Demo 内置已配模型默认已载入）。 */
