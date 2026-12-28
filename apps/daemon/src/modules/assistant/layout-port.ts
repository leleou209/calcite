/**
 * @calcite/daemon/modules/assistant —— 画布纯视觉自动排版端口（arrange_layout）。
 *
 * 从 assistant-ports.ts 拆分而来（U06 · AG-06）。
 */
import {
  resolveNodeClass,
  ResourceNotFoundError,
  type GraphLayoutDef,
  type NodeConfig,
  type NodeLayoutEntry,
} from "@calcite/contract";
import type { AssistantInspectPorts } from "@calcite/copilot";
import {
  LAYOUT_COL_GAP,
  LAYOUT_COL_GAP_MIN,
  LAYOUT_DELIVERY_MEDIA_RESERVE_H,
  LAYOUT_ROW_GAP,
  LAYOUT_ROW_GAP_MIN,
  LAYOUT_VIEWPORT_DEFAULTS,
  clampLayoutGap,
  resolveEffectiveNodeSize,
  type EffectiveNodeSize,
  type PrefabRegistry,
} from "@calcite/prefab";
import type { DaemonRunController } from "../../run-controller.ts";

export function createArrangeLayoutPort(
  controller: DaemonRunController,
  prefabs: PrefabRegistry,
): NonNullable<AssistantInspectPorts["arrangeLayout"]> {
  return (input) => {
    const topology = input.proposedTopology ?? controller.graphLoad(input.graphId);
    const onlyMissing = input.onlyMissing === true;
    const existing = controller.graphLoadLayout(input.graphId);
    const layout: GraphLayoutDef = existing
      ? structuredClone(existing)
      : { schemaVersion: 1, graphId: input.graphId, nodes: {} };
    const resolveSize = (uid: string): EffectiveNodeSize => {
      const node = topology.nodes?.[uid];
      if (node === undefined) {
        return {
          width: 240,
          height: 120,
          minWidth: 240,
          minHeight: 120,
          source: "semantic",
          customSized: false,
        };
      }
      const prefab = node.prefabId !== undefined ? prefabs.get(node.prefabId) : undefined;
      return resolveEffectiveNodeSize({
        node,
        ...(prefab !== undefined ? { prefab } : {}),
        layout: layout.nodes[uid] ?? null,
      });
    };
    const ensureEntry = (uid: string, idx = 0): NodeLayoutEntry => {
      if (!layout.nodes[uid]) {
        const size = resolveSize(uid);
        layout.nodes[uid] = {
          x: 80 + (idx % 3) * 300,
          y: 80 + Math.floor(idx / 3) * 180,
          w: size.width,
          h: size.height,
        };
      }
      return layout.nodes[uid]!;
    };

    let updatedNodeCount = 0;

    if (input.action === "auto_layout") {
      if (input.proposedTopology === undefined && Array.isArray(input.nodeUids) && input.nodeUids.length > 0) {
        const unknown = input.nodeUids.filter((uid) => topology.nodes?.[uid] === undefined);
        if (unknown.length > 0) {
          throw new Error(
            `arrange_layout 无法排版尚未落盘的节点：${unknown.join(", ")}；请先应用提案（apply_proposal）再排版，或由 submit_proposal 使用模拟拓扑自动排版。`,
          );
        }
      }
      const allActive = Object.values(topology.nodes ?? {})
        .filter((n) => n.lifecycle === "active")
        .map((n) => n.uid)
        .sort();
      const targetUids =
        Array.isArray(input.nodeUids) && input.nodeUids.length > 0
          ? input.nodeUids.filter((u) => topology.nodes?.[u] !== undefined)
          : allActive;
      const targetSet = new Set(targetUids);
      const indeg = new Map<string, number>();
      const forward = new Map<string, string[]>();
      for (const uid of targetUids) {
        indeg.set(uid, 0);
        forward.set(uid, []);
      }
      for (const edge of Object.values(topology.edges ?? {})) {
        if (!edge.enabled) continue;
        if (edge.kind === "reject" || edge.kind === "error") continue;
        if (!targetSet.has(edge.from) || !targetSet.has(edge.to) || edge.from === edge.to) continue;
        forward.get(edge.from)!.push(edge.to);
        indeg.set(edge.to, (indeg.get(edge.to) ?? 0) + 1);
      }
      const remaining = new Set(targetUids);
      const layers: string[][] = [];
      while (remaining.size > 0) {
        let layer = [...remaining].filter((uid) => (indeg.get(uid) ?? 0) === 0).sort();
        if (layer.length === 0) {
          const fallback = [...remaining].sort()[0]!;
          layer = [fallback];
        }
        layers.push(layer);
        for (const uid of layer) remaining.delete(uid);
        for (const uid of layer) {
          for (const next of forward.get(uid) ?? []) {
            if (remaining.has(next)) {
              indeg.set(next, Math.max(0, (indeg.get(next) ?? 0) - 1));
            }
          }
        }
      }

      const viewport = {
        width: Math.max(1, input.viewport?.width ?? LAYOUT_VIEWPORT_DEFAULTS.width),
        height: Math.max(1, input.viewport?.height ?? LAYOUT_VIEWPORT_DEFAULTS.height),
        margin: Math.max(0, input.viewport?.margin ?? LAYOUT_VIEWPORT_DEFAULTS.margin),
        bottomInset: Math.max(0, input.viewport?.bottomInset ?? LAYOUT_VIEWPORT_DEFAULTS.bottomInset),
        topMargin: Math.max(0, input.viewport?.topMargin ?? LAYOUT_VIEWPORT_DEFAULTS.topMargin),
      };
      const usableRight = Math.max(viewport.margin, viewport.width - viewport.margin);
      const usableBottom = Math.max(
        viewport.topMargin,
        viewport.height - viewport.bottomInset - viewport.margin,
      );
      const sizes = new Map<string, EffectiveNodeSize>(targetUids.map((uid) => [uid, resolveSize(uid)]));
      const sizeOf = (uid: string): EffectiveNodeSize =>
        sizes.get(uid) ?? { width: 240, height: 120, minWidth: 240, minHeight: 120, source: "semantic", customSized: false };

      const configOf = (uid: string): Record<string, unknown> => {
        const node = topology.nodes?.[uid];
        if (node === undefined) return {};
        const prefab = node.prefabId !== undefined ? prefabs.get(node.prefabId) : undefined;
        return { ...(prefab?.defaults ?? {}), ...(node.overrides ?? {}) } as Record<string, unknown>;
      };
      const nodeClassOf = (uid: string): string => {
        const node = topology.nodes?.[uid];
        if (node === undefined) return "agent";
        return resolveNodeClass(node.primitive, configOf(uid) as Partial<NodeConfig>);
      };
      const isMediaNode = (uid: string): boolean => {
        const node = topology.nodes?.[uid];
        if (node === undefined) return false;
        const nodeClass = nodeClassOf(uid);
        if (nodeClass === "media_image" || nodeClass === "media_video") return true;
        if (node.prefabId === "builtin:source-media" || node.prefabId === "builtin:source-board") return true;
        const config = configOf(uid) as {
          source?: { attachments?: Array<{ kind?: unknown; uri?: unknown; name?: unknown }> };
        };
        const attachments = Array.isArray(config.source?.attachments) ? config.source.attachments : [];
        return attachments.some((a) => {
          const rec = a as { kind?: unknown; uri?: unknown; name?: unknown };
          return (
            rec.kind === "image" ||
            rec.kind === "video" ||
            rec.kind === "audio" ||
            /\.(png|jpe?g|webp|gif|mp4|webm|mov|mp3|wav)(\?|$)/i.test(String(rec.uri ?? rec.name ?? ""))
          );
        });
      };
      const mediaUids = new Set(targetUids.filter((uid) => isMediaNode(uid)));
      const reverseAdj = new Map<string, string[]>();
      for (const uid of targetUids) reverseAdj.set(uid, []);
      for (const edge of Object.values(topology.edges ?? {})) {
        if (edge.enabled === false || edge.kind === "reject" || edge.kind === "error") continue;
        if (!targetSet.has(edge.from) || !targetSet.has(edge.to) || edge.from === edge.to) continue;
        reverseAdj.get(edge.to)?.push(edge.from);
      }
      const mediaAncestorCache = new Map<string, boolean>();
      const hasMediaAncestor = (uid: string): boolean => {
        const cached = mediaAncestorCache.get(uid);
        if (cached !== undefined) return cached;
        const seen = new Set<string>();
        const queue = [...(reverseAdj.get(uid) ?? [])];
        let found = false;
        while (queue.length > 0) {
          const current = queue.shift()!;
          if (seen.has(current)) continue;
          seen.add(current);
          if (mediaUids.has(current)) {
            found = true;
            break;
          }
          queue.push(...(reverseAdj.get(current) ?? []));
        }
        mediaAncestorCache.set(uid, found);
        return found;
      };
      const layoutHeightOf = (uid: string, size: EffectiveNodeSize): number => {
        if (size.customSized) return size.height;
        if (nodeClassOf(uid) === "delivery" && hasMediaAncestor(uid)) {
          return Math.max(size.height, LAYOUT_DELIVERY_MEDIA_RESERVE_H);
        }
        return size.height;
      };
      const median = (values: number[]): number => {
        const sorted = [...values].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
      };
      const overlaps = (
        a: { x: number; y: number; w: number; h: number },
        b: { x: number; y: number; w: number; h: number },
      ): boolean => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

      const positionedTargetCount = targetUids.filter((uid) => layout.nodes[uid] !== undefined).length;
      const subsetLayout = targetUids.length < allActive.length;
      const fullLayout = !subsetLayout && (!onlyMissing || positionedTargetCount === 0);

      if (fullLayout) {
        const layerWidths = layers.map((layer) => Math.max(...layer.map((uid) => sizeOf(uid).width)));
        const layerRowHeights = layers.map((layer) => layer.map((uid) => layoutHeightOf(uid, sizeOf(uid))));
        const sumWidths = layerWidths.reduce((sum, w) => sum + w, 0);
        const gapCount = Math.max(0, layers.length - 1);
        let colGap = LAYOUT_COL_GAP;
        if (gapCount > 0) {
          colGap = clampLayoutGap(usableRight - viewport.margin - sumWidths, gapCount, {
            min: LAYOUT_COL_GAP_MIN,
            max: LAYOUT_COL_GAP,
          });
        }
        const usableHeight = usableBottom - viewport.topMargin;
        const maxRowCount = Math.max(1, ...layers.map((layer) => layer.length));
        let rowGap = LAYOUT_ROW_GAP;
        if (maxRowCount > 1) {
          const tallestRows = Math.max(...layerRowHeights.map((heights) => heights.reduce((sum, h) => sum + h, 0)));
          rowGap = clampLayoutGap(usableHeight - tallestRows, maxRowCount - 1, {
            min: LAYOUT_ROW_GAP_MIN,
            max: LAYOUT_ROW_GAP,
          });
        }
        const colXs: number[] = [];
        let cursorX = viewport.margin;
        for (let col = 0; col < layers.length; col += 1) {
          colXs.push(cursorX);
          cursorX += layerWidths[col]! + colGap;
        }
        const layerHeights = layerRowHeights.map(
          (heights) => heights.reduce((sum, h) => sum + h, 0) + Math.max(0, heights.length - 1) * rowGap,
        );
        const totalHeight = Math.max(0, ...layerHeights);
        const originY = viewport.topMargin + Math.max(0, Math.floor((usableHeight - totalHeight) / 2));
        let rightMost = viewport.margin;
        for (let col = 0; col < layers.length; col += 1) {
          const layer = layers[col]!;
          let y = originY;
          for (let row = 0; row < layer.length; row += 1) {
            const uid = layer[row]!;
            const size = sizeOf(uid);
            const prev = layout.nodes[uid];
            layout.nodes[uid] = {
              ...(prev ?? {}),
              x: colXs[col]!,
              y,
              w: size.width,
              h: size.height,
            };
            rightMost = Math.max(rightMost, colXs[col]! + size.width);
            y += layoutHeightOf(uid, size) + rowGap;
            updatedNodeCount += 1;
          }
        }
        const overflowX = rightMost - usableRight;
        if (overflowX > 0) {
          let minX = Number.POSITIVE_INFINITY;
          for (const uid of targetUids) {
            const entry = layout.nodes[uid];
            if (entry !== undefined) minX = Math.min(minX, entry.x);
          }
          const shift = Math.min(overflowX, Math.max(0, minX - 4));
          if (shift > 0) {
            for (const uid of targetUids) {
              const entry = layout.nodes[uid];
              if (entry !== undefined) entry.x -= shift;
            }
          }
        }
      } else {
        const moveTargets = !onlyMissing && subsetLayout;
        const occupied: Array<{ uid: string; x: number; y: number; w: number; h: number }> = [];
        for (const [uid, entry] of Object.entries(layout.nodes)) {
          if (topology.nodes?.[uid] === undefined) continue;
          if (moveTargets && targetSet.has(uid)) continue;
          const size = targetSet.has(uid) ? sizeOf(uid) : resolveSize(uid);
          occupied.push({
            uid,
            x: entry.x,
            y: entry.y,
            w: entry.w || size.width,
            h: Math.max(entry.h || 0, layoutHeightOf(uid, size)),
          });
        }
        let previousLayerRight = Number.NEGATIVE_INFINITY;
        for (let col = 0; col < layers.length; col += 1) {
          const layer = layers[col]!;
          const existingXs = layer
            .map((uid) => layout.nodes[uid]?.x)
            .filter((x): x is number => typeof x === "number" && Number.isFinite(x));
          const colX =
            existingXs.length > 0
              ? Math.round(median(existingXs))
              : Math.round(
                  Math.max(
                    viewport.margin,
                    Number.isFinite(previousLayerRight) ? previousLayerRight + 60 : Number.NEGATIVE_INFINITY,
                  ),
                );
          let layerRight = Number.NEGATIVE_INFINITY;
          if (!moveTargets) {
            for (const uid of layer) {
              const entry = layout.nodes[uid];
              if (entry !== undefined) {
                layerRight = Math.max(layerRight, entry.x + (entry.w || sizeOf(uid).width));
              }
            }
          }
          let cursorY = viewport.topMargin;
          for (const uid of layer) {
            if (!moveTargets && layout.nodes[uid] !== undefined) continue;
            const size = sizeOf(uid);
            const placeH = layoutHeightOf(uid, size);
            let x = colX;
            if (x + size.width > usableRight) {
              x = Math.max(viewport.margin, usableRight - size.width);
            }
            let y = cursorY;
            for (let guard = 0; guard < 200; guard += 1) {
              const hit = occupied.find((o) => o.uid !== uid && overlaps({ x, y, w: size.width, h: placeH }, o));
              if (hit === undefined) break;
              y = hit.y + hit.h + LAYOUT_ROW_GAP;
            }
            layout.nodes[uid] = { x, y, w: size.width, h: size.height };
            occupied.push({ uid, x, y, w: size.width, h: placeH });
            cursorY = y + placeH + LAYOUT_ROW_GAP;
            layerRight = Math.max(layerRight, x + size.width);
            updatedNodeCount += 1;
          }
          if (Number.isFinite(layerRight)) previousLayerRight = layerRight;
        }
      }
    } else if (input.action === "set_node_presentation") {
      if (!input.nodeUid || !topology.nodes?.[input.nodeUid]) {
        throw new ResourceNotFoundError("node", input.nodeUid ?? "");
      }
      const entry = ensureEntry(input.nodeUid);
      if (input.orientation !== undefined) entry.orientation = input.orientation;
      if (input.collapsed !== undefined) entry.collapsed = input.collapsed;
      updatedNodeCount = 1;
    } else if (input.action === "upsert_group") {
      const groupId = input.groupId?.trim() || `grp_${Date.now().toString(36)}`;
      layout.groups = layout.groups ?? {};
      const prevGroup = layout.groups[groupId];
      const memberUids = Array.isArray(input.nodeUids) ? input.nodeUids : [];
      for (const uid of memberUids) {
        if (!topology.nodes?.[uid]) throw new ResourceNotFoundError("node", uid);
      }
      let rect = prevGroup?.rect ?? { x: 60, y: 60, w: 360, h: 240 };
      if (memberUids.length > 0) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        memberUids.forEach((uid, idx) => {
          const e = ensureEntry(uid, idx);
          minX = Math.min(minX, e.x);
          minY = Math.min(minY, e.y);
          maxX = Math.max(maxX, e.x + (e.w || 240));
          maxY = Math.max(maxY, e.y + (e.h || 120));
        });
        rect = {
          x: Math.round(minX - 32),
          y: Math.round(minY - 48),
          w: Math.max(200, Math.round(maxX - minX + 64)),
          h: Math.max(140, Math.round(maxY - minY + 80)),
        };
        updatedNodeCount = memberUids.length;
      }
      layout.groups[groupId] = {
        id: groupId,
        label: input.groupLabel?.trim() || prevGroup?.label || groupId,
        rect,
        ...(input.groupColor !== undefined
          ? { color: input.groupColor }
          : prevGroup?.color !== undefined
            ? { color: prevGroup.color }
            : {}),
      };
    } else if (input.action === "remove_group") {
      const groupId = input.groupId?.trim();
      if (!groupId) throw new Error("remove_group 需要提供 groupId");
      if (layout.groups && groupId in layout.groups) {
        delete layout.groups[groupId];
      }
    } else if (input.action === "collapse_nodes") {
      const targets =
        Array.isArray(input.nodeUids) && input.nodeUids.length > 0
          ? input.nodeUids
          : input.nodeUid
            ? [input.nodeUid]
            : Object.values(topology.nodes ?? {})
                .filter((n) => n.lifecycle === "active")
                .map((n) => n.uid);
      const collapsed = input.collapsed ?? true;
      targets.forEach((uid, idx) => {
        if (!topology.nodes?.[uid]) throw new ResourceNotFoundError("node", uid);
        const e = ensureEntry(uid, idx);
        e.collapsed = collapsed;
        updatedNodeCount += 1;
      });
    }

    controller.graphSaveLayout(input.graphId, layout);
    return {
      ok: true,
      graphId: input.graphId,
      action: input.action,
      updatedNodeCount,
      groupCount: Object.keys(layout.groups ?? {}).length,
      ...(input.groupId && layout.groups?.[input.groupId] ? { group: layout.groups[input.groupId] } : {}),
    };
  };
}
