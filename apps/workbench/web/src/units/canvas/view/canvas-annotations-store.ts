/**
 * Wave F2 · 画布纯视觉分组框（Group Frame）、便签注释（Sticky Note）与 `Ctrl+F` 节点检索纯逻辑（零 JSX，可供 `node:test` 直接单测）。
 *
 * 视觉标注按 graphId 持久化至 localStorage，绝不污染图谱拓扑版本号与执行引擎。
 */
import type { RunView, Topology } from "../../../types.ts";

export type CanvasAnnotationTone = "amber" | "blue" | "teal" | "rose";

export interface CanvasVisualAnnotation {
  id: string;
  kind: "group" | "sticky";
  title: string;
  body?: string;
  tone: CanvasAnnotationTone;
  x: number;
  y: number;
  w: number;
  h: number;
  updatedAt: number;
}

export interface CanvasNodeSearchHit {
  uid: string;
  label: string;
  primitive: string;
  prefabId?: string;
  status?: string;
  matchedField: string;
}

function storageKeyFor(graphId: string): string {
  return `calcite.canvas.annotations.v1:${graphId}`;
}

export function readCanvasAnnotations(graphId: string): CanvasVisualAnnotation[] {
  if (!graphId || typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(storageKeyFor(graphId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is CanvasVisualAnnotation =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as CanvasVisualAnnotation).id === "string" &&
        ((item as CanvasVisualAnnotation).kind === "group" || (item as CanvasVisualAnnotation).kind === "sticky"),
    );
  } catch {
    return [];
  }
}

export function writeCanvasAnnotations(graphId: string, items: readonly CanvasVisualAnnotation[]): void {
  if (!graphId || typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(storageKeyFor(graphId), JSON.stringify(items));
  } catch (err) {
    console.debug("[canvas-annotations] persist skipped:", err);
  }
}

export function computeAnnotationSpawnPoint(
  kind: "group" | "sticky",
  existingCount: number,
  layoutNodes?: Readonly<Record<string, { x: number; y: number; w?: number; h?: number }>>,
): { x: number; y: number } {
  const entries = Object.values(layoutNodes ?? {});
  if (entries.length === 0) {
    return {
      x: 80 + (existingCount % 5) * 48,
      y: 80 + (existingCount % 5) * 36,
    };
  }
  let minX = Infinity;
  let maxBottom = -Infinity;
  for (const n of entries) {
    if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) continue;
    minX = Math.min(minX, n.x);
    maxBottom = Math.max(maxBottom, n.y + (n.h ?? 180));
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxBottom)) {
    return { x: 80 + (existingCount % 5) * 48, y: 80 + (existingCount % 5) * 36 };
  }
  const stepX = (existingCount % 4) * (kind === "group" ? 64 : 250);
  const stepY = Math.floor(existingCount / 4) * 44;
  return {
    x: Math.round(minX + stepX),
    y: Math.round(maxBottom + 36 + stepY),
  };
}

export function createCanvasAnnotation(input: {
  kind: "group" | "sticky";
  title?: string;
  body?: string;
  tone?: CanvasAnnotationTone;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}): CanvasVisualAnnotation {
  const isGroup = input.kind === "group";
  return {
    id: `${input.kind}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    kind: input.kind,
    title: input.title?.trim() || (isGroup ? "阶段分组" : "画布便签"),
    ...(isGroup ? {} : { body: input.body ?? "" }),
    tone: input.tone ?? (isGroup ? "blue" : "amber"),
    x: input.x ?? 80,
    y: input.y ?? 80,
    w: input.w ?? (isGroup ? 420 : 230),
    h: input.h ?? (isGroup ? 260 : 150),
    updatedAt: Date.now(),
  };
}

export function searchCanvasNodes(
  topology: Topology | null | undefined,
  runView: RunView | null | undefined,
  query: string,
): CanvasNodeSearchHit[] {
  if (!topology) return [];
  const q = query.trim().toLowerCase();
  const statusByUid = new Map<string, string>();
  for (const rn of runView?.nodes ?? []) statusByUid.set(rn.nodeUid, rn.status);

  const hits: CanvasNodeSearchHit[] = [];
  for (const node of Object.values(topology.nodes)) {
    if (node.lifecycle === "archived") continue;
    const label = String(node.overrides.label ?? node.uid);
    const status = statusByUid.get(node.uid) ?? (node.execMode !== "active" ? node.execMode : undefined);
    const persona = typeof node.overrides.persona === "string" ? node.overrides.persona : "";
    const defaultSrc = typeof node.overrides.source?.defaultContent === "string" ? node.overrides.source.defaultContent : "";

    if (!q) {
      hits.push({
        uid: node.uid,
        label,
        primitive: node.primitive,
        ...(node.prefabId ? { prefabId: node.prefabId } : {}),
        ...(status ? { status } : {}),
        matchedField: "all",
      });
      continue;
    }

    let matchedField = "";
    if (label.toLowerCase().includes(q)) matchedField = "label";
    else if (node.uid.toLowerCase().includes(q)) matchedField = "uid";
    else if ((node.prefabId ?? "").toLowerCase().includes(q) || node.primitive.toLowerCase().includes(q)) matchedField = "type";
    else if ((status ?? "").toLowerCase().includes(q)) matchedField = "status";
    else if (persona.toLowerCase().includes(q) || defaultSrc.toLowerCase().includes(q)) matchedField = "prompt";

    if (matchedField) {
      hits.push({
        uid: node.uid,
        label,
        primitive: node.primitive,
        ...(node.prefabId ? { prefabId: node.prefabId } : {}),
        ...(status ? { status } : {}),
        matchedField,
      });
    }
  }
  return hits;
}
