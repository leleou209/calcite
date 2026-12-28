/**
 * DemoDaemon RPC handlers — system, workspace, project, mounts, tools, script, context.
 */
import type {
  GraphTemplateId,
  Layout,
  Prefab,
  Topology,
} from "../../types.ts";

import type { ContextFileResult, ContextWriteResult } from "../transport.ts";

import {
  DemoRpcError,
  badRequest,
  clone,
  notFound,
  now,
} from "./demo-constants.ts";

import {
  layout,
  node,
  prefabs,
  templateLayout,
  templateTopology,
} from "./demo-seed-graphs.ts";

import type { DemoDaemonState } from "./demo-state.ts";

import {
  hasDraftChanges,
  rememberVersion,
  summaries,
  projectListResult,
  switchProject,
  openProject,
  removeProject,
  pruneProjects,
  resolveContextTarget,
} from "./demo-workspace-handlers.ts";

import {
  listMounts,
  addMount,
  updateMount,
  removeMount,
  mountTree,
  readMountText,
  mkdirMount,
  parseOfficeMount,
  importLocalAsset,
} from "./demo-mounts-handlers.ts";

import {
  listTools,
  upsertMcp,
  importMcpJson,
  toggleMcp,
  testMcp,
  removeMcp,
  dryRunScript,
} from "./demo-tools-models-handlers.ts";

export const DEMO_RPC_UNHANDLED = Symbol("DEMO_RPC_UNHANDLED");

export async function dispatchDemoSystemRpc<T = unknown>(
  d: DemoDaemonState,
  method: string,
  p: Record<string, unknown>,
  graphId: string,
): Promise<unknown> {
  switch (method) {
      case "app_specialist.list":
        return { specialists: [...d.demoSpecialists.values()] } as T;
      case "app_specialist.get": {
        const s = d.demoSpecialists.get(String(p.appId ?? ""));
        if (!s) throw new DemoRpcError(-32004, `未找到应用专员：${String(p.appId ?? "")}`, 404, "RESOURCE_NOT_FOUND");
        return { specialist: s } as T;
      }
      case "app_specialist.upsert": {
        const appId = String(p.appId ?? "").trim() || `app-${Date.now().toString(36)}`;
        const prev = d.demoSpecialists.get(appId);
        const prevProfile = (prev?.profile as Record<string, unknown> | undefined) ?? {};
        const nextProfile = {
          ...prevProfile,
          ...p,
          appId,
          displayName: String(p.displayName ?? prevProfile.displayName ?? appId),
          displayNameEn: String(p.displayNameEn ?? prevProfile.displayNameEn ?? appId),
          processHint: String(p.processHint ?? prevProfile.processHint ?? appId),
          preferredChannel: String(p.preferredChannel ?? prevProfile.preferredChannel ?? "auto"),
          backend: String(p.backend ?? prevProfile.backend ?? "host_cua"),
          concurrency: Number(p.concurrency ?? prevProfile.concurrency ?? 1),
          enabled: p.enabled !== undefined ? Boolean(p.enabled) : Boolean(prevProfile.enabled ?? true),
          safetyPolicy: {
            ...((prevProfile.safetyPolicy as Record<string, unknown> | undefined) ?? {
              mode: "autonomous_guarded",
              allowedTargets: [],
              forbiddenActions: [],
              customGuidance: "",
            }),
            ...((p.safetyPolicy as Record<string, unknown> | undefined) ?? {}),
          },
          updatedAt: Date.now(),
        };
        d.demoSpecialists.set(appId, {
          ...(prev ?? {
            state: "idle",
            queuedTickets: [],
            recentTickets: [],
            stats: { totalTickets: 0, executed: 0, needsConfirmation: 0, refused: 0, failed: 0, avgDurationMs: 0 },
          }),
          profile: nextProfile,
          state: nextProfile.enabled ? (prev?.state === "paused" ? "paused" : "idle") : "disabled",
        });
        return { profile: nextProfile } as T;
      }
      case "app_specialist.delete":
        return { deleted: d.demoSpecialists.delete(String(p.appId ?? "")) } as T;
      case "app_specialist.pause": {
        const s = d.demoSpecialists.get(String(p.appId ?? ""));
        if (s) s.state = "paused";
        return { ok: Boolean(s) } as T;
      }
      case "app_specialist.resume": {
        const s = d.demoSpecialists.get(String(p.appId ?? ""));
        if (s) s.state = "idle";
        return { ok: Boolean(s) } as T;
      }
      case "app_specialist.cancel_ticket":
        return { cancelled: false } as T;
      case "app_specialist.displays":
        return {
          displays: [
            {
              id: "display-1",
              deviceName: "\\\\.\\DISPLAY1",
              friendlyName: "主显示器 (1920x1080)",
              isPrimary: true,
              isVirtual: false,
              bounds: { x: 0, y: 0, width: 1920, height: 1080 },
              workArea: { x: 0, y: 0, width: 1920, height: 1040 },
            },
            {
              id: "display-2",
              deviceName: "\\\\.\\DISPLAY2",
              friendlyName: "虚拟副屏 (1280x800)",
              isPrimary: false,
              isVirtual: true,
              bounds: { x: 1920, y: 0, width: 1280, height: 800 },
              workArea: { x: 1920, y: 0, width: 1280, height: 800 },
            },
          ],
          virtualDisplayCount: 1,
          staleVirtualRegCount: 0,
        } as T;
      case "app_specialist.stage": {
        const appId = String(p.appId ?? "");
        const s = d.demoSpecialists.get(appId);
        if (!s) return { ok: false, detail: `未找到专员 ${appId}`, error: "specialist_not_found" } as T;
        const prof = s.profile as { displayName?: string };
        const rec = {
          appId,
          hwnd: 99001,
          pid: 12345,
          title: prof.displayName ?? appId,
          displayId: "display-2",
          onVirtualDisplay: true,
          origRect: { x: 120, y: 80, width: 1080, height: 720 },
          stagedRect: { x: 1920, y: 0, width: 1280, height: 800 },
          stagedAt: Date.now(),
        };
        s.stagedWindow = rec;
        return { ok: true, record: rec, detail: `Demo：已将「${rec.title}」移入虚拟副屏舞台 (1280×800)。` } as T;
      }
      case "app_specialist.unstage": {
        const appId = String(p.appId ?? "");
        const s = d.demoSpecialists.get(appId);
        const had = Boolean(s?.stagedWindow);
        if (s) delete s.stagedWindow;
        return { ok: true, restored: had, detail: had ? "Demo：已拉回主屏并清理舞台记录。" : "无停泊记录。" } as T;
      }
      case "app_specialist.unstage_all": {
        let restoredCount = 0;
        for (const s of d.demoSpecialists.values()) {
          if (s.stagedWindow) {
            delete s.stagedWindow;
            restoredCount += 1;
          }
        }
        return { restoredCount } as T;
      }
      case "app_specialist.interact":
        return {
          ok: true,
          appId: String(p.appId ?? ""),
          kind: String(p.kind ?? "click"),
          detail: `Demo：已按相对坐标 (${Number(p.rx ?? 0.5).toFixed(2)}, ${Number(p.ry ?? 0.5).toFixed(2)}) 执行交互并还原焦点。`,
        } as T;
      case "decision.status":
        return {
          available: true,
          activeProvider: "google",
          activeModel: "gemini-decision-1",
          providers: {
            google: { configured: true, defaultModel: "gemini-decision-1" },
            openrouter: { configured: false, defaultModel: "typesafe/jev-latest" },
            ollama: { configured: false, defaultModel: "clef-flash", baseUrl: "http://127.0.0.1:11434" },
          },
        } as T;
      case "decision.test_router": {
        const routes = Array.isArray(p.routes) ? (p.routes as string[]) : ["pass", "fail"];
        const scores: Record<string, number> = {};
        routes.forEach((r, i) => {
          scores[r] = i === 0 ? 0.91 : Number((0.15 / (i + 1)).toFixed(2));
        });
        return {
          ok: true,
          provider: "google",
          model: "gemini-decision-1",
          mode: "sparse_noul",
          primaryRoute: routes[0] ?? "*",
          activatedRoutes: routes.length > 0 ? [routes[0]] : ["*"],
          routeScores: scores,
          confidence: 0.91,
          lowConfidenceFallback: false,
          latencyMs: 120,
          inputTokens: 128,
          reason: `[Demo google/gemini-decision-1 · 120ms · 0输出Token] 稀疏激活 [${routes[0] ?? "*"}]`,
        } as T;
      }
      case "app_specialist.vdd_status":
        return {
          driverInstalled: true,
          driverRunning: true,
          installerAvailable: true,
          activeMounted: false,
          staleRegistryCount: 0,
        } as T;
      case "app_specialist.vdd_mount":
        return { ok: true, index: 0, detail: "Demo：已动态热挂载 Parsec 虚拟副屏 (index=0)。" } as T;
      case "app_specialist.vdd_unmount":
        return { ok: true, unmounted: true, detail: "Demo：已动态拔除虚拟副屏。" } as T;
      case "app_specialist.vdd_install":
        return { ok: true, detail: "Demo：官方签名驱动已就绪。" } as T;
      case "app_specialist.vdd_clean_records":
        return { ok: true, removedCount: 0, detail: "Demo：注册表无历史残留连接记录。" } as T;
      case "app_specialist.observe": {
        const appId = String(p.appId ?? "");
        const s = d.demoSpecialists.get(appId);
        const prof = s?.profile as { displayName?: string; preferredChannel?: string } | undefined;
        return {
          ok: true,
          appId,
          channel: prof?.preferredChannel === "l2_vision" ? "l2_vision" : "l1_uia",
          windowTitle: `${prof?.displayName ?? appId} (Demo Window)`,
          summaryText: `Demo 后台观测成功：已捕获「${prof?.displayName ?? appId}」当前界面状态。`,
          observedAt: Date.now(),
        } as T;
      }
      case "app_specialist.dispatch": {
        const appId = String(p.appId ?? "");
        const s = d.demoSpecialists.get(appId);
        if (!s) throw new DemoRpcError(-32004, `未找到应用专员：${appId}`, 404, "RESOURCE_NOT_FOUND");
        const nowTs = Date.now();
        const ticket = {
          ticketId: `tk_demo_${nowTs.toString(36).slice(-5)}`,
          appId,
          callerId: String(p.callerId ?? "workbench"),
          task: String(p.task ?? ""),
          mode: p.mode === "write" ? "write" : "read",
          priority: p.priority === "high" || p.priority === "low" ? p.priority : "normal",
          confirmed: Boolean(p.confirmed),
          status: "completed",
          verdict: "executed",
          summary: `Demo 专员已模拟执行：${String(p.task ?? "")}`,
          reasoning: "Demo 模式自动放行并验真。",
          createdAt: nowTs,
          startedAt: nowTs,
          finishedAt: nowTs + 120,
          durationMs: 120,
        };
        const recent = (s.recentTickets as unknown[]) ?? [];
        recent.unshift(ticket);
        s.recentTickets = recent.slice(0, 20);
        const st = s.stats as Record<string, number>;
        st.totalTickets = (st.totalTickets ?? 0) + 1;
        st.executed = (st.executed ?? 0) + 1;
        st.avgDurationMs = 120;
        return ticket as T;
      }
      case "system.capabilities":
        return {
          schemaVersion: 1,
          probedAt: Date.now(),
          startupAutoProbed: true,
          totalDurationMs: 42,
          host: {
            platform: "win32",
            arch: "x64",
            osRelease: "10.0.26100",
            osCaption: "Windows 11 Demo",
            hostname: "calcite-demo",
            cpuCount: 8,
            totalMemoryGb: 16,
            nodeVersion: "v24.0.0",
          },
          summary: { total: 4, ready: 3, stopped: 1, missing: 0, unsupported: 0 },
          features: [
            {
              id: "headless-app-control",
              title: "无头应用操控",
              titleEn: "Headless App Control",
              level: "ready",
              summary: "Demo 模式：CUA Driver 就绪。",
              summaryEn: "Demo mode: CUA Driver ready.",
              dependencies: ["cua-driver"],
            },
          ],
          items: [
            {
              id: "cua-driver",
              category: "desktop_control",
              name: "CUA Driver 无头桌面驱动",
              nameEn: "CUA Driver Headless Engine",
              status: "ready",
              requiredFor: ["无头应用操控"],
              version: "0.73.7",
              detail: "Demo 模式：已启用。",
              detailEn: "Demo mode: ready.",
              checkedAt: Date.now(),
              durationMs: 12,
            },
            {
              id: "docker",
              category: "containers_vm",
              name: "Docker 容器引擎",
              nameEn: "Docker Container Engine",
              status: "stopped",
              requiredFor: ["多实例隔离 GUI 容器"],
              version: "29.9.3",
              detail: "Demo 模式：客户端已安装，引擎未启动。",
              detailEn: "Demo mode: CLI installed, daemon stopped.",
              remedy: "启动 Docker Desktop 后点击重新检测。",
              remedyEn: "Start Docker Desktop and re-check.",
              checkedAt: Date.now(),
              durationMs: 15,
            },
            {
              id: "wsl2",
              category: "containers_vm",
              name: "WSL2 轻量 Linux 沙盒",
              nameEn: "WSL2 Lightweight Linux Sandbox",
              status: "ready",
              requiredFor: ["免 Docker 隐身 GUI 沙盒"],
              version: "WSL2 · Ubuntu",
              detail: "Demo 模式：WSL2 就绪。",
              detailEn: "Demo mode: WSL2 ready.",
              checkedAt: Date.now(),
              durationMs: 10,
            },
            {
              id: "nodejs",
              category: "core_runtimes",
              name: "Node.js 运行时",
              nameEn: "Node.js Runtime",
              status: "ready",
              requiredFor: ["方解石核心守护进程"],
              version: "v24.0.0",
              detail: "Demo 模式：Node.js 运行正常。",
              detailEn: "Demo mode: Node.js ready.",
              checkedAt: Date.now(),
              durationMs: 1,
            },
          ],
        } as T;
      case "system.info":
        return {
          version: "0.0.0-demo",
          workspace: "demo://workspace",
          vcsKind: "git",
          methods: 100,
          agentDir: "demo://agent/.calcite/agent",
          configuredProviders: [...d.providers.values()].filter((p) => p.configured).length,
          defaultModel: d.modelDefaults.defaultProviderId && d.modelDefaults.defaultModelId
            ? { providerId: d.modelDefaults.defaultProviderId, modelId: d.modelDefaults.defaultModelId }
            : undefined,
        } as T;
      case "system.list_methods":
        return [
          "system.ping",
          "system.info",
          "system.list_methods",
          "assistant.list_threads",
          "assistant.create_thread",
          "assistant.get_thread",
          "assistant.rename_thread",
          "assistant.delete_thread",
          "assistant.send_message",
          "assistant.get_selection_image",
          "assistant.abort_turn",
          "assistant.mark_proposal_applied",
          "assistant.draft_field",
        ] as T;
      case "system.gc": {
        const dryRun = p.dryRun === true;
        const maxTrashAgeMs = typeof p.maxTrashAgeMs === "number" ? p.maxTrashAgeMs : 24 * 60 * 60 * 1000;
        const prunedSnapshots = dryRun ? 0 : 2;
        const prunedTrashDirs = dryRun ? 0 : maxTrashAgeMs <= 0 ? 3 : 1;
        if (!dryRun) {
          d.prunedSnapshots += prunedSnapshots;
          d.prunedTrashDirs += prunedTrashDirs;
        }
        return {
          prunedSnapshots,
          prunedTrashDirs,
          keptSnapshots: Math.max(0, 5 - d.prunedSnapshots),
        } as T;
      }
      case "workspace.list_graphs":
        return summaries(d) as T;
      case "workspace.create_graph": {
        const id = String(p.graphId ?? `graph-${d.graphs.size + 1}`);
        const name = String(p.name ?? id);
        const template = typeof p.template === "string" ? (p.template as GraphTemplateId) : undefined;
        let graph: Topology;
        let graphLayout: Layout;
        if (template !== undefined && template !== "blank") {
          const built = templateTopology(template, id, name);
          if (!built) throw new DemoRpcError(-32602, `未知模板：${template}`, 400, "INVALID_PARAMS");
          graph = built;
          graphLayout = templateLayout(template, id) ?? layout(id, {});
        } else {
          graph = {
            schemaVersion: 2, id, name, description: String(p.description ?? ""),
            profileTags: Array.isArray(p.profileTags) ? (p.profileTags as string[]) : [],
            version: 1, maxLoopCount: 5, blackboard: {}, nodes: {}, edges: {},
          };
          graphLayout = { schemaVersion: 1, graphId: id, nodes: {}, viewport: { tx: 0, ty: 0, scale: 1 } };
        }
        d.graphs.set(id, graph);
        rememberVersion(d, id, graph);
        d.draftMinorSeq.set(id, 0);
        d.graphOwners.set(id, d.activeProjectId);
        d.versions.set(id, [{ version: graph.version, timestamp: Date.now(), message: template ? `create · ${template}` : "create" }]);
        d.layouts.set(id, graphLayout);
        d.branches.set(id, [{ id: "main", name: "主线", createdAt: Date.now() }]);
        d.activeBranches.set(id, "main");
        return { graphId: id, name, profileTags: graph.profileTags, version: graph.version, hasDraftChanges: false } as T;
      }
      case "workspace.clone_graph": {
        const src = d.graphs.get(String(p.graphId));
        if (!src) throw notFound("图不存在");
        const id = String(p.toGraphId ?? `${src.id}-copy`);
        const graph = clone(src);
        graph.id = id;
        graph.name = String(p.newName ?? `${src.name} 副本`);
        graph.version = 1;
        d.graphs.set(id, graph);
        rememberVersion(d, id, graph);
        d.draftMinorSeq.set(id, 0);
        d.graphOwners.set(id, d.graphOwners.get(src.id) ?? d.activeProjectId);
        d.versions.set(id, [{ version: graph.version, timestamp: Date.now(), message: "clone" }]);
        d.layouts.set(id, { ...clone(d.layouts.get(src.id)!), graphId: id });
        d.branches.set(id, [{ id: "main", name: "主线", createdAt: Date.now() }]);
        d.activeBranches.set(id, "main");
        return { graphId: id, name: graph.name, version: graph.version, hasDraftChanges: false } as T;
      }
      case "workspace.delete_graph": {
        const id = String(p.graphId ?? "");
        if (!id || !d.graphs.has(id)) throw notFound(`图不存在：${id}`);
        const owner = d.graphOwners.get(id);
        if (owner && owner !== d.activeProjectId) {
          throw notFound(`图不属于当前项目：${id}`);
        }
        d.graphs.delete(id);
        d.graphOwners.delete(id);
        d.layouts.delete(id);
        d.versions.delete(id);
        d.topologyVersions.delete(id);
        d.branches.delete(id);
        d.activeBranches.delete(id);
        d.blackboards.delete(id);
        d.staleness.delete(id);
        d.slotEntries.delete(id);
        d.draftMinorSeq.delete(id);
        d.idempotency.delete(id);
        d.snapshotIdempotency.delete(id);
        return { ok: true, deleted: true, graphId: id } as T;
      }
      case "workspace.export_graph": {
        const id = String(p.graphId ?? "");
        const src = d.graphs.get(id);
        if (!src) throw notFound(`图不存在：${id}`);
        const portable = p.portable === true;
        const graph = clone(src);
        const rawLayout = d.layouts.get(id);
        const graphLayout = rawLayout ? clone(rawLayout) : null;
        const usedCustomPrefabIds = new Set<string>();
        let strippedMountGrants = 0;
        let strippedPaths = 0;
        let redactedSecrets = 0;

        const isAbsPath = (val: unknown): boolean =>
          typeof val === "string" && (/^[a-zA-Z]:[\\/]/.test(val.trim()) || val.trim().startsWith("/"));

        const sanitizeTopology = (topo: Topology): void => {
          for (const node of Object.values(topo.nodes ?? {})) {
            if (typeof node.prefabId === "string" && node.prefabId.startsWith("ws:")) {
              usedCustomPrefabIds.add(node.prefabId);
            }
            const ov = (node.overrides ?? {}) as Record<string, unknown>;
            if (portable) {
              if (Array.isArray(ov.mountGrants) && ov.mountGrants.length > 0) {
                strippedMountGrants += ov.mountGrants.length;
                delete ov.mountGrants;
              }
              if (ov.source && typeof ov.source === "object" && !Array.isArray(ov.source)) {
                const srcObj = ov.source as Record<string, unknown>;
                if (isAbsPath(srcObj.filePath)) {
                  srcObj.filePath = "";
                  strippedPaths += 1;
                }
              }
              if (ov.sink && typeof ov.sink === "object" && !Array.isArray(ov.sink)) {
                const sinkObj = ov.sink as Record<string, unknown>;
                if (isAbsPath(sinkObj.outputPath)) {
                  sinkObj.outputPath = "";
                  strippedPaths += 1;
                }
              }
              for (const key of Object.keys(ov)) {
                if (/api.?key|token|secret|password/i.test(key) && typeof ov[key] === "string" && String(ov[key]).length > 0) {
                  ov[key] = "";
                  redactedSecrets += 1;
                }
              }
            }
            const chamber = (ov.chamber as { topology?: Topology } | undefined);
            if (chamber?.topology && typeof chamber.topology === "object") {
              sanitizeTopology(chamber.topology);
            }
          }
        };
        sanitizeTopology(graph);

        const customPrefabs = [...usedCustomPrefabIds]
          .map((pid) => d.prefabList.find((item) => item.id === pid))
          .filter((item): item is Prefab => Boolean(item))
          .map((item) => clone(item));

        return {
          schemaVersion: 1,
          bundleFormat: "calcite.workflow.bundle.v1",
          format: "calcite.workflow.bundle",
          portable,
          exportedAt: new Date().toISOString(),
          graph,
          layout: graphLayout,
          prefabs: customPrefabs,
          customPrefabs,
          sanitized: { strippedMountGrants, strippedPaths, redactedSecrets },
        } as T;
      }
      case "workspace.import_graph": {
        const rawBundle = p.bundle;
        if (!rawBundle || typeof rawBundle !== "object" || Array.isArray(rawBundle)) {
          throw new DemoRpcError(-32602, "无效的工作流包：bundle 必须是 JSON 对象", 400, "INVALID_PARAMS");
        }
        const bundleObj = rawBundle as Record<string, unknown>;
        const rawGraph = (bundleObj.graph && typeof bundleObj.graph === "object" && !Array.isArray(bundleObj.graph))
          ? (bundleObj.graph as Record<string, unknown>)
          : ("nodes" in bundleObj && "edges" in bundleObj ? bundleObj : null);
        if (
          !rawGraph ||
          !rawGraph.nodes ||
          typeof rawGraph.nodes !== "object" ||
          Array.isArray(rawGraph.nodes) ||
          !rawGraph.edges ||
          typeof rawGraph.edges !== "object" ||
          Array.isArray(rawGraph.edges)
        ) {
          throw new DemoRpcError(-32602, "无效的工作流包：缺少合法的 graph 拓扑定义", 400, "INVALID_PARAMS");
        }
        const graph = clone(rawGraph as unknown as Topology);
        const requestedId = typeof p.graphId === "string" && p.graphId.trim()
          ? p.graphId.trim()
          : (typeof graph.id === "string" && graph.id.trim() ? graph.id.trim() : `imported-${Date.now().toString(36)}`);
        let id = requestedId;
        if (d.graphs.has(id)) {
          id = `${requestedId}-${Date.now().toString(36).slice(-4)}`;
        }
        graph.id = id;
        graph.name = typeof p.name === "string" && p.name.trim()
          ? p.name.trim()
          : (typeof graph.name === "string" && graph.name.trim() ? graph.name.trim() : id);
        graph.schemaVersion = 2;
        graph.version = 1;
        if (!Array.isArray(graph.profileTags)) graph.profileTags = [];
        if (!graph.blackboard || typeof graph.blackboard !== "object") graph.blackboard = {};

        let strippedMountGrants = 0;
        const stripIncomingGrants = (topo: Topology): void => {
          for (const node of Object.values(topo.nodes ?? {})) {
            const ov = (node.overrides ?? {}) as Record<string, unknown>;
            if (Array.isArray(ov.mountGrants) && ov.mountGrants.length > 0) {
              strippedMountGrants += ov.mountGrants.length;
              delete ov.mountGrants;
            }
            const chamber = ov.chamber as { topology?: Topology } | undefined;
            if (chamber?.topology && typeof chamber.topology === "object") {
              stripIncomingGrants(chamber.topology);
            }
          }
        };
        stripIncomingGrants(graph);

        const incomingPrefabs = [
          ...(Array.isArray(bundleObj.customPrefabs) ? bundleObj.customPrefabs : []),
          ...(Array.isArray(bundleObj.prefabs) ? bundleObj.prefabs : []),
        ] as Prefab[];
        const importedPrefabIds: string[] = [];
        for (const pf of incomingPrefabs) {
          if (!pf || typeof pf !== "object" || typeof pf.id !== "string" || !pf.id.startsWith("ws:")) continue;
          if (!d.prefabList.some((existing) => existing.id === pf.id)) {
            d.prefabList.push(clone(pf));
            importedPrefabIds.push(pf.id);
          }
        }

        const rawLayout = bundleObj.layout && typeof bundleObj.layout === "object" && !Array.isArray(bundleObj.layout)
          ? clone(bundleObj.layout as Layout)
          : null;
        const graphLayout: Layout = rawLayout
          ? { ...rawLayout, graphId: id }
          : { schemaVersion: 1, graphId: id, nodes: {}, viewport: { tx: 0, ty: 0, scale: 1 } };

        d.graphs.set(id, graph);
        rememberVersion(d, id, graph);
        d.draftMinorSeq.set(id, 0);
        d.graphOwners.set(id, d.activeProjectId);
        d.versions.set(id, [{ version: graph.version, timestamp: Date.now(), message: "import_bundle" }]);
        d.layouts.set(id, graphLayout);
        d.branches.set(id, [{ id: "main", name: "主线", createdAt: Date.now() }]);
        d.activeBranches.set(id, "main");

        const warnings: string[] = [];
        if (strippedMountGrants > 0) {
          warnings.push(`已出于安全原因剥离 ${strippedMountGrants} 条外部目录挂载授权（mountGrants）`);
        }
        return {
          graphId: id,
          name: graph.name,
          version: graph.version,
          importedPrefabsCount: importedPrefabIds.length,
          importedPrefabs: importedPrefabIds.length,
          importedCustomPrefabs: importedPrefabIds.length,
          importedPrefabIds,
          strippedMountGrants,
          warnings,
        } as T;
      }
      // ── Wave 6 · W6-6 多项目工作区 ─────────────────────────────────
      case "project.list":
        return projectListResult(d) as T;
      case "project.open":
        return openProject(d, p) as T;
      case "project.switch":
        return switchProject(d, p) as T;
      case "project.remove":
        return removeProject(d, p) as T;
      case "project.prune":
        return pruneProjects(d) as T;
      // ── Wave 7 / W14 · Resource Mounter ─────────────────────────────
      case "mounts.list":
        return listMounts(d) as T;
      case "mounts.add":
        return addMount(d, p) as T;
      case "mounts.update":
        return updateMount(d, p) as T;
      case "mounts.remove":
        return removeMount(d, p) as T;
      case "mounts.tree":
        return mountTree(d, p) as T;
      case "mounts.read_text":
        return readMountText(d, p) as T;
      case "mounts.mkdir":
        return mkdirMount(d, p) as T;
      case "mounts.parse_office":
        return parseOfficeMount(d, p) as T;
      case "assets.import_local":
        return importLocalAsset(d, p) as T;
      // ── Wave 14 / W22-7 · 工具与 MCP 仓库 + 脚本试跑 ────────────────
      case "tools.list":
        return listTools(d) as T;
      case "tools.upsert_mcp":
        return upsertMcp(d, p) as T;
      case "tools.import_mcp_json":
        return importMcpJson(d, p) as T;
      case "tools.toggle_mcp":
        return toggleMcp(d, p) as T;
      case "tools.test_mcp":
        return testMcp(d, p) as T;
      case "tools.remove_mcp":
        return removeMcp(d, p) as T;
      case "script.dry_run":
        return dryRunScript(d, p) as T;
      // ── Wave 6 · W6-3 Markdown 真源（environment.md / 节点三件套） ──
      case "context.read": {
        const target = resolveContextTarget(d, p);
        const doc = d.contextDocs.get(target.key);
        const result: ContextFileResult = {
          path: target.path,
          exists: Boolean(doc),
          content: doc?.content ?? "",
          updatedAt: doc?.updatedAt ?? null,
        };
        return result as T;
      }
      case "context.write": {
        const target = resolveContextTarget(d, p);
        if (typeof p.content !== "string") throw badRequest("content 必须是字符串");
        const updatedAt = Date.now();
        d.contextDocs.set(target.key, { content: p.content, updatedAt });
        const result: ContextWriteResult = { ok: true, path: target.path, updatedAt };
        return result as T;
      }
    default:
      return DEMO_RPC_UNHANDLED;
  }
}
