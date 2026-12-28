/**
 * Route B Stage 1 · Live Deep-Fusion IDE Host Sync Hook.
 *
 * Strictly inert when `!isIdeHostMode()`.
 * Handles:
 * - Outbound `calcite:ide:ready`, `calcite:ide:diagnostics_sync`, `calcite:ide:status_sync`, `calcite:ide:request_editor_context`
 * - Inbound `calcite:host:theme_change`, `calcite:host:open_graph`, `calcite:host:focus_node`,
 *   `calcite:host:add_file_node`, and `calcite:host:send_to_assistant`.
 */
import { useEffect, useMemo, useRef } from "react";
import { basenameOfPath, type DaemonTransport } from "../api/transport.ts";
import {
  getIdeEmbedMode,
  getIdeHostConfig,
  ideNotifyReady,
  ideRequestEditorContext,
  ideSyncDiagnostics,
  ideSyncStatus,
  isIdeHostMode,
  subscribeIdeHostMessages,
  type IdeDiagnosticSyncItem,
} from "../api/ide-host-bridge.ts";
import { evaluateGraphReadiness } from "../lib/quick-wire-priorities.ts";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import { patchThemePrefs } from "../lib/theme-prefs.ts";
import { interaction, layoutStore } from "../store/index.ts";
import type { ServerTruthState } from "../store/server-truth.ts";
import type { Prefab, Topology } from "../types.ts";

export interface UseIdeHostFusionOptions {
  locale: LocaleId;
  booting: boolean;
  server: ServerTruthState;
  activeTopology: Topology | null;
  transport: DaemonTransport;
  onOpenGraphTab: (graphId: string) => void;
  onOpenInspector: (nodeUid?: string | null, tab?: "config" | "io" | "slots") => void;
  onOpenAssistant: (prefill?: string) => void;
  onTopologyApplied: (graph: Topology, meta?: { hash?: string; draft?: boolean }) => void;
  onRefreshLight: () => Promise<void>;
}

export interface IdeHostFusionSummary {
  ideHostActive: boolean;
  embedMode: ReturnType<typeof getIdeEmbedMode>;
  readinessOk: boolean;
  blockingCount: number;
}

function defaultPrefabForFile(rawPath: string, suggested?: string): string {
  if (suggested && suggested.trim()) return suggested.trim();
  const lower = rawPath.toLowerCase();
  if (lower.endsWith(".py")) return "builtin:script-py";
  if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(lower)) return "builtin:script-js";
  if (/\.(png|jpe?g|webp|gif|svg)$/.test(lower)) return "builtin:source-media";
  if (/\.(mp4|mov|webm|mkv)$/.test(lower)) return "builtin:source-video";
  if (/\.(mp3|wav|ogg|m4a|flac)$/.test(lower)) return "builtin:source-audio";
  return "builtin:source-text";
}

export function useIdeHostFusion(opts: UseIdeHostFusionOptions): IdeHostFusionSummary {
  const hostConfig = getIdeHostConfig();
  const ideHostActive = isIdeHostMode();
  const embedMode = hostConfig?.embedMode ?? "full";
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const lastDiagFingerprintRef = useRef<string>("");
  const lastStatusFingerprintRef = useRef<string>("");
  const readySentRef = useRef<string>("");

  const readinessIssues = useMemo(() => {
    if (!ideHostActive || !opts.activeTopology) return [];
    return evaluateGraphReadiness({
      topology: opts.activeTopology,
      prefabsById: opts.server.prefabs as Readonly<Record<string, Prefab>>,
      models: opts.server.models,
      modelDefaults: opts.server.modelDefaults,
      locale: opts.locale,
    });
  }, [ideHostActive, opts.activeTopology, opts.server.prefabs, opts.server.models, opts.server.modelDefaults, opts.locale]);

  const blockingCount = useMemo(
    () => readinessIssues.filter((i) => i.severity === "error").length,
    [readinessIssues],
  );
  const readinessOk = blockingCount === 0;

  // Notify host once connected & request active editor context.
  useEffect(() => {
    if (!ideHostActive || opts.booting) return;
    const key = `${embedMode}:${opts.server.activeGraphId ?? ""}`;
    if (readySentRef.current === key) return;
    readySentRef.current = key;
    ideNotifyReady({ embedMode, graphId: opts.server.activeGraphId });
    ideRequestEditorContext();
  }, [ideHostActive, opts.booting, embedMode, opts.server.activeGraphId]);

  // Sync readiness + topology diagnostics -> VS Code Problems panel.
  useEffect(() => {
    if (!ideHostActive || opts.booting || !opts.activeTopology) return;
    const graphId = opts.activeTopology.id;
    const issues: IdeDiagnosticSyncItem[] = [
      ...readinessIssues.map((item) => ({
        ...(item.targetNodeUid ? { nodeUid: item.targetNodeUid } : {}),
        code: item.id,
        severity: item.severity === "error" ? ("error" as const) : ("warn" as const),
        message: `${item.title}: ${item.detail}`,
      })),
      ...opts.server.diagnostics.map((d) => ({
        ...(d.nodeId ? { nodeUid: d.nodeId } : {}),
        code: d.code,
        severity:
          d.severity === "error"
            ? ("error" as const)
            : d.severity === "warning"
              ? ("warn" as const)
              : ("info" as const),
        message: d.message,
      })),
    ];
    const fingerprint = JSON.stringify({ graphId, issues });
    if (fingerprint === lastDiagFingerprintRef.current) return;
    lastDiagFingerprintRef.current = fingerprint;
    ideSyncDiagnostics({ graphId, issues });
  }, [ideHostActive, opts.booting, opts.activeTopology, opts.server.diagnostics, readinessIssues]);

  // Sync compact status bar state -> VS Code StatusBarItem.
  useEffect(() => {
    if (!ideHostActive || opts.booting) return;
    const modelLabel =
      opts.server.modelDefaults?.defaultModelId ||
      opts.server.models.find((m) => m.loaded)?.id ||
      undefined;
    const payload = {
      ...(modelLabel ? { modelLabel } : {}),
      readinessOk,
      blockingCount,
      runStatus: opts.server.activeRunView?.status ?? null,
    };
    const fingerprint = JSON.stringify(payload);
    if (fingerprint === lastStatusFingerprintRef.current) return;
    lastStatusFingerprintRef.current = fingerprint;
    ideSyncStatus(payload);
  }, [
    ideHostActive,
    opts.booting,
    opts.server.modelDefaults?.defaultModelId,
    opts.server.models,
    opts.server.activeRunView?.status,
    readinessOk,
    blockingCount,
  ]);

  // Subscribe to all inbound VS Code Host messages.
  useEffect(() => {
    if (!ideHostActive) return;
    return subscribeIdeHostMessages((msg) => {
      const cur = optsRef.current;
      if (msg.type === "calcite:host:theme_change") {
        patchThemePrefs({
          presetId: msg.scheme === "dark" ? "midnight-ink" : "sky-blue",
          schemePreference: msg.scheme,
        });
        return;
      }
      if (msg.type === "calcite:host:open_graph" && msg.graphId) {
        cur.onOpenGraphTab(msg.graphId);
        return;
      }
      if (msg.type === "calcite:host:focus_node" && msg.nodeUid) {
        if (msg.graphId && msg.graphId !== cur.server.activeGraphId) {
          cur.onOpenGraphTab(msg.graphId);
        }
        interaction.selectNode(msg.nodeUid);
        cur.onOpenInspector(msg.nodeUid);
        return;
      }
      if (msg.type === "calcite:host:send_to_assistant") {
        cur.onOpenAssistant(msg.prompt || "");
        return;
      }
      if (msg.type === "calcite:host:add_file_node" && msg.path) {
        const topo = cur.activeTopology;
        if (!topo) {
          interaction.notify(
            pickLocale(cur.locale, "请先打开一条产线再从文件添加节点", "Open a pipeline before adding a file node"),
            "warn",
          );
          return;
        }
        const rawFilePath = msg.relativePath || msg.path;
        const label = basenameOfPath(rawFilePath) || rawFilePath;
        const preferredPrefab = defaultPrefabForFile(rawFilePath, msg.suggestedPrefabId);
        const prefabExists = Boolean(cur.server.prefabs[preferredPrefab]);
        const uid = `ide_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const occupied = Object.values(layoutStore.getSnapshot().nodes);
        let posX = 120;
        let posY = occupied.length > 0 ? 390 : 120;
        for (let attempt = 0; attempt < 24; attempt++) {
          const overlaps = occupied.some(
            (item) => Math.abs(item.x - posX) < 290 && Math.abs(item.y - posY) < 240,
          );
          if (!overlaps) break;
          posX += 320;
          if (posX > 1080) {
            posX = 120;
            posY += 260;
          }
        }
        const isSourcePrefab = !prefabExists || preferredPrefab.startsWith("builtin:source-");
        const overrides: Record<string, unknown> = isSourcePrefab
          ? {
              label,
              source: {
                mode: "text",
                text: msg.contentExcerpt
                  ? `// Source: ${msg.relativePath || msg.path}\n${msg.contentExcerpt}`
                  : `File: ${msg.relativePath || msg.path}`,
              },
            }
          : { label };
        const op = prefabExists
          ? { op: "instantiate_prefab", prefabId: preferredPrefab, uid, overrides }
          : { op: "add_custom_node", uid, primitive: "source", config: overrides };
        layoutStore.setNodePosition(uid, posX, posY, { persist: true });
        void layoutStore
          .flush()
          .then(() =>
            cur.transport.rpc<{ graph?: Topology; hash?: string }>("graph.apply", {
              graphId: topo.id,
              baseVersion: topo.version,
              idempotencyKey: `ide-add-file-${uid}`,
              commitMode: "draft",
              message: `Add IDE file node ${label}`,
              ops: [op],
            }),
          )
          .then((res) => {
            if (res?.graph) {
              cur.onTopologyApplied(res.graph, { hash: res.hash, draft: true });
            } else {
              void cur.onRefreshLight();
            }
            interaction.selectNode(uid);
            interaction.notify(
              pickLocale(cur.locale, `已将文件「${label}」添加到画布`, `Added file "${label}" to canvas`),
              "success",
            );
          })
          .catch((err) => {
            layoutStore.removeNode(uid, { persist: true });
            interaction.notify(
              pickLocale(cur.locale, `添加文件节点失败：${(err as Error).message}`, `Failed to add file node: ${(err as Error).message}`),
              "error",
            );
          });
      }
    });
  }, [ideHostActive]);

  return { ideHostActive, embedMode, readinessOk, blockingCount };
}
