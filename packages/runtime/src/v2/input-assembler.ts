/**
 * @calcite/runtime v2 —— 入边汇总、黑板切片读取、多端口映射、Bundle 聚合与触发器源节点载荷构造。
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
  evaluateEdgeTransform,
  normalizeEdgeTransform,
  type BundleItem,
  type EdgeDefV2,
  type MediaAttachment,
  type NodeInstanceDef,
  type NodeRequestV2,
  type NodeResultV2,
  type PortDataType,
  type PortDef,
} from "@calcite/contract";
import { StalenessEngine } from "@calcite/archive";
import {
  defaultDeliveryForType,
  formatOnDemandManifest,
  inferOutputDataType,
  type OnDemandManifestItem,
} from "@calcite/graph";
import { compare, type IncomingPayload, type NodeRT, type RuntimeV2Host } from "./types.ts";

const syncedTransformPayloads = new WeakSet<IncomingPayload>();

/**
 * RT-2：在消费入边载荷前（`formatInput` / `extractIncomingParamSocketOverrides` / `aggregate*`）
 * 确保载荷已与当前 `edge.transform` 对齐（幂等，单次载荷最多校准一次）：
 * 1. 若上游由 `computeDelivery` 刚产出且 `deliveredByEdge[edgeId].hash` 与当前 transform 匹配，零开销直接跳过；
 * 2. 若上游在 `dirty_only` 命中缓存复用但 `edge.transform` 已被编辑，基于上游原始 `output` 实时重算变换并回写载荷；
 * 3. 若测试直接向 `rt.pending` 注入原始载荷（无上游留档）且边声明了 `transform`，现场应用一次变换。
 */
export function syncStaleEdgeTransformPayloads(host: RuntimeV2Host, rt: NodeRT): void {
  for (const edgeId of rt.plan.incoming) {
    const edge = host.plan.edges[edgeId];
    if (!edge) continue;
    const payload = rt.pending.get(edgeId);
    if (!payload || syncedTransformPayloads.has(payload)) continue;
    syncedTransformPayloads.add(payload);

    const normTransform = normalizeEdgeTransform(edge.transform);
    const latestFrom =
      payload.fromEntry > 0 && host.archive
        ? host.archive.getEntry(host.graphId, host.branchId, payload.fromNodeUid, payload.fromEntry)
        : undefined;
    const delivered = (
      latestFrom as { deliveredByEdge?: Record<string, { content: string; hash: string }> } | undefined
    )?.deliveredByEdge?.[edgeId];

    if (delivered) {
      const expectedHash = StalenessEngine.computeEdgeDeliveryHash(delivered.content, normTransform);
      if (delivered.hash === expectedHash) continue;
      if (!latestFrom) continue;
      const fromNode = host.plan.nodes[payload.fromNodeUid];
      const mode = fromNode?.config.outputContract?.mode;
      const rawContent =
        mode === "plan_json" && latestFrom.output.plan !== undefined
          ? JSON.stringify(latestFrom.output.plan, null, 2)
          : mode === "spec_json" && latestFrom.output.spec !== undefined
            ? JSON.stringify(latestFrom.output.spec, null, 2)
            : latestFrom.output.content;
      const recomputed = evaluateEdgeTransform(
        rawContent,
        latestFrom.output.attachments,
        normTransform,
        latestFrom.output.bundleItems,
      );
      payload.content = recomputed.content;
      if (recomputed.attachments.length > 0) {
        payload.attachments = recomputed.attachments;
      } else {
        delete payload.attachments;
      }
      if (recomputed.bundleItems && recomputed.bundleItems.length > 0) {
        payload.bundleItems = recomputed.bundleItems;
      } else {
        delete payload.bundleItems;
      }
      if (recomputed.dataType !== undefined) {
        payload.dataType = recomputed.dataType;
      }
      continue;
    }

    if (normTransform) {
      const transformed = evaluateEdgeTransform(
        payload.content,
        payload.attachments,
        normTransform,
        payload.bundleItems,
      );
      payload.content = transformed.content;
      if (normTransform.pickAttachments !== undefined) {
        if (transformed.attachments.length > 0) {
          payload.attachments = transformed.attachments;
        } else {
          delete payload.attachments;
        }
        if (transformed.bundleItems && transformed.bundleItems.length > 0) {
          payload.bundleItems = transformed.bundleItems;
        } else if (transformed.bundleItems !== undefined) {
          delete payload.bundleItems;
        }
      }
      if (transformed.dataType !== undefined) {
        payload.dataType = transformed.dataType;
      }
    }
  }
}

export function findInputPort(host: RuntimeV2Host, rt: NodeRT, edge: EdgeDefV2): PortDef | undefined {
  const inputs = rt.plan.config.ports?.inputs;
  if (!inputs || inputs.length === 0) return undefined;
  const portId = edge.toPort?.trim() || "in";
  return inputs.find((p) => p.id === portId);
}

export function inferEdgeOutputDataType(
host: RuntimeV2Host,
rt: NodeRT,
  edge: EdgeDefV2,
  result?: NodeResultV2,
): PortDataType {
  const fromPortId = edge.fromPort?.trim();
  if (fromPortId && result?.portOutputs?.[fromPortId]?.dataType) {
    return result.portOutputs[fromPortId]!.dataType!;
  }
  const topologyNode = host.deps.topology.nodes[rt.plan.uid];
  const instance: NodeInstanceDef = topologyNode ?? {
    uid: rt.plan.uid,
    primitive: rt.plan.primitive,
    prefabId: rt.plan.prefabId,
    overrides: rt.plan.config,
    lifecycle: "active",
    execMode: rt.plan.execMode,
  };
  const inferred = inferOutputDataType(instance, rt.plan.config, fromPortId);
  if (inferred !== "any") return inferred;
  const bundleItems =
    (fromPortId ? result?.portOutputs?.[fromPortId]?.bundleItems : undefined) ??
    result?.bundleItems;
  if (bundleItems && bundleItems.length > 0) {
    const types = new Set(bundleItems.map((item) => item.dataType));
    return types.size === 1 ? bundleItems[0]!.dataType : "bundle";
  }
  return inferred;
}

export function formatInput(host: RuntimeV2Host, rt: NodeRT): string {
  syncStaleEdgeTransformPayloads(host, rt);
  const parts: string[] = [];
  const onDemandItems: OnDemandManifestItem[] = [];
  // W30：single_turn 单步大脑在 ReAct return 回流轮次仅消费 return/reject 载荷，
  // 跳过保留在 pending 中的环外初始触发载荷（首轮已写入 messages 黑板，避免重复拼接脏 user 消息）。
  const preferReturnOnly =
    rt.plan.config.stepMode === "single_turn" &&
    [...rt.pending.values()].some((p) => p.edgeKind === "return");
  for (const edgeId of rt.plan.incoming) {
    const payload = rt.pending.get(edgeId);
    if (!payload) continue;
    const edge = host.plan.edges[edgeId];
    if (preferReturnOnly && payload.edgeKind !== "return" && edge?.kind !== "reject") {
      continue;
    }
    // Node v2：落点为 `param:<key>` 的入边专用于动态微参注入，不混入正文主输入。
    if (edge?.toPort?.trim().startsWith("param:")) {
      continue;
    }
    if (edge?.kind === "reject") {
      parts.push(`[验收意见]\n${payload.content}`);
      continue;
    }
    const targetPort = edge ? findInputPort(host, rt, edge) : undefined;
    if (targetPort?.delivery === "on_demand") {
      onDemandItems.push({
        portLabel: targetPort.label || targetPort.id,
        fromNodeUid: payload.fromNodeUid,
        dataType: payload.dataType ?? targetPort.dataType,
        content: payload.content,
        ...(payload.attachments && payload.attachments.length > 0
          ? { attachments: payload.attachments }
          : {}),
      });
      continue;
    }
    parts.push(payload.content);
  }
  if (onDemandItems.length > 0) {
    parts.push(formatOnDemandManifest(onDemandItems));
  }
  // W20-5：planner 拿到显式「本轮目标」前缀；source 节点的 defaultContent 已是目标本身，不重复注入。
  // M1-5：受管工作运行（治理 runStep）即使没有上游输入，也必须收到「订单目标 + 步骤 expected」，
  // 否则 worker 会话收到空 user message 会产出与任务无关的内容。
  const goalText = host.runGoal?.text?.trim();
  if (
    goalText !== undefined &&
    goalText.length > 0 &&
    (rt.plan.config.outputContract.mode === "plan_json" || host.deps.managedRun === true) &&
    !parts.some((part) => part.includes(goalText))
  ) {
    parts.unshift(
      host.deps.managedRun === true
        ? `[任务上下文]\n${goalText}`
        : `[本轮目标 · ${host.runGoal?.source ?? "unknown"}]\n${goalText}`,
    );
  }
  return parts.join("\n\n");
}

export function aggregateInput(host: RuntimeV2Host, rt: NodeRT): string {
  const parts: string[] = [];
  for (const edgeId of [...rt.pending.keys()].sort(compare)) {
    parts.push(rt.pending.get(edgeId)!.content);
  }
  return parts.join("\n\n");
}

/**
 * Node v2：提取落点为 `param:<key>` 的上游连线载荷，按目标控件声明类型强转为标量微参值。
 */
export function extractIncomingParamSocketOverrides(
  host: RuntimeV2Host,
  rt: NodeRT,
): Record<string, string | number | boolean> {
  syncStaleEdgeTransformPayloads(host, rt);
  const out: Record<string, string | number | boolean> = {};
  const controlsByKey = new Map((rt.plan.config.exposedControls ?? []).map((c) => [c.key, c]));
  for (const edgeId of rt.plan.incoming) {
    const edge = host.plan.edges[edgeId];
    const toPort = edge?.toPort?.trim();
    if (!toPort || !toPort.startsWith("param:")) continue;
    const paramKey = toPort.slice("param:".length).trim();
    if (!paramKey) continue;
    const payload = rt.pending.get(edgeId);
    if (!payload) continue;
    const rawText = payload.content.trim();
    const ctrl = controlsByKey.get(paramKey);
    if (ctrl && (ctrl.type === "number" || ctrl.type === "slider" || ctrl.type === "seed")) {
      const parsed = Number(rawText);
      if (Number.isFinite(parsed) && rawText.length > 0) {
        out[paramKey] = parsed;
      }
    } else if (ctrl && ctrl.type === "boolean") {
      out[paramKey] = /^(true|1|yes|on)$/i.test(rawText);
    } else {
      out[paramKey] = rawText;
    }
  }
  return out;
}

/** W7-1：聚合所有到达数据入边的媒体素材附件，按 uri 去重（排序保证确定性）。 */
export function aggregateAttachments(host: RuntimeV2Host, rt: NodeRT): MediaAttachment[] {
  syncStaleEdgeTransformPayloads(host, rt);
  const byUri = new Map<string, MediaAttachment>();
  for (const edgeId of rt.plan.incoming) {
    const edge = host.plan.edges[edgeId];
    if (!edge || edge.kind === "reject" || edge.kind === "error") continue;
    const payload = rt.pending.get(edgeId);
    if (!payload?.attachments) continue;
    for (const attachment of payload.attachments) {
      if (!byUri.has(attachment.uri)) byUri.set(attachment.uri, attachment);
    }
  }
  return [...byUri.values()].sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
}

/** W8-1 / Stage 2：按目标端口 ID 聚合上游到达的数据入边，透传模态类型、消费模式与打包项。 */
export function aggregatePortInputs(host: RuntimeV2Host, rt: NodeRT): NonNullable<NodeRequestV2["portInputs"]> {
  syncStaleEdgeTransformPayloads(host, rt);
  const out: NonNullable<NodeRequestV2["portInputs"]> = {};
  for (const edgeId of rt.plan.incoming) {
    const edge = host.plan.edges[edgeId];
    if (!edge || edge.kind === "reject" || edge.kind === "error") continue;
    const payload = rt.pending.get(edgeId);
    if (!payload) continue;
    const portId = edge.toPort?.trim() || "in";
    const targetPort = findInputPort(host, rt, edge);
    const effectiveDataType = payload.dataType ?? targetPort?.dataType;
    const effectiveDelivery = targetPort?.delivery;
    (out[portId] ??= []).push({
      fromNodeUid: payload.fromNodeUid,
      ...(edge.fromPort !== undefined ? { fromPort: edge.fromPort } : {}),
      content: payload.content,
      ...(payload.attachments && payload.attachments.length > 0 ? { attachments: payload.attachments } : {}),
      ...(effectiveDataType !== undefined ? { dataType: effectiveDataType } : {}),
      ...(effectiveDelivery !== undefined ? { delivery: effectiveDelivery } : {}),
      ...(payload.bundleItems && payload.bundleItems.length > 0
        ? { bundleItems: payload.bundleItems }
        : {}),
    });
  }
  return out;
}

/**
 * Stage 2：汇总到达的 collection / packet 打包项（保留每项的 dataType / label / fromNodeUid / content / attachments / delivery）。
 * - 上游已显式携带 bundleItems 时直接透传；
 * - 落点为 bundleMode="collection" | "packet" 或多路聚合（multiple=true 且 >=2 条边）端口时自动组装 BundleItem。
 */
export function aggregateBundleItems(host: RuntimeV2Host, rt: NodeRT): BundleItem[] {
  syncStaleEdgeTransformPayloads(host, rt);
  const byPort = new Map<
    string,
    Array<{ edgeId: string; edge: EdgeDefV2; payload: IncomingPayload }>
  >();
  for (const edgeId of rt.plan.incoming) {
    const edge = host.plan.edges[edgeId];
    if (!edge || edge.kind === "reject" || edge.kind === "error") continue;
    const payload = rt.pending.get(edgeId);
    if (!payload) continue;
    const portId = edge.toPort?.trim() || "in";
    const list = byPort.get(portId) ?? [];
    list.push({ edgeId, edge, payload });
    byPort.set(portId, list);
  }

  const items: BundleItem[] = [];
  const inputs = rt.plan.config.ports?.inputs ?? [];
  for (const [portId, entries] of byPort) {
    const targetPort = inputs.find((p) => p.id === portId);
    const isCollectionOrPacket =
      targetPort?.bundleMode === "collection" ||
      targetPort?.bundleMode === "packet" ||
      targetPort?.dataType === "bundle";
    const isMultiAggregated = targetPort?.multiple === true && entries.length >= 2;
    const shouldSynthesize = isCollectionOrPacket || isMultiAggregated;

    for (const { edgeId, edge, payload } of entries) {
      if (payload.bundleItems && payload.bundleItems.length > 0) {
        for (const existing of payload.bundleItems) {
          items.push({ ...existing });
        }
        continue;
      }
      if (!shouldSynthesize) continue;
      const fromNode = host.nodes.get(payload.fromNodeUid);
      const label = fromNode?.plan.config.label || payload.fromNodeUid;
      const itemDataType: PortDataType = payload.dataType ?? targetPort?.dataType ?? "any";
      const itemDelivery =
        targetPort?.bundleMode === "packet" || targetPort?.dataType === "bundle"
          ? defaultDeliveryForType(itemDataType)
          : targetPort?.delivery;
      items.push({
        id: `${edgeId}:${payload.fromNodeUid}`,
        label,
        dataType: itemDataType,
        fromNodeUid: payload.fromNodeUid,
        ...(edge.fromPort !== undefined ? { fromPort: edge.fromPort } : {}),
        content: payload.content,
        ...(payload.attachments && payload.attachments.length > 0
          ? { attachments: payload.attachments }
          : {}),
        ...(itemDelivery !== undefined ? { delivery: itemDelivery } : {}),
      });
    }
  }
  return items;
}

export function upstreamVerifiedContent(host: RuntimeV2Host, rt: NodeRT): string {
  const parts: string[] = [];
  for (const edgeId of [...rt.plan.barrierIncoming]
    .filter((id) => host.plan.edges[id]?.kind === "required")
    .sort(compare)) {
    const payload = rt.pending.get(edgeId);
    if (payload) parts.push(payload.content);
  }
  return parts.join("\n\n");
}

function csvEscapeCell(val: unknown): string {
  const s = val === null || val === undefined ? "" : String(val);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, "\"\"")}"` : s;
}

/**
 * Wave D：`table://<tableId>` 运行时解析器。
 * 从 `<workspaceDir>/.calcite/tables/<tableId>.json` 安全读取协作表内容并格式化为 JSON 或 CSV，
 * 避免产线 Source 节点把未解析的裸 URI 传给下游模型。
 */
export function resolveTableUriContent(workspaceDir: string, rawText: string): string {
  const trimmed = rawText.trim();
  const match = /^table:\/\/([a-zA-Z0-9_-]+)(?:\?format=(json|csv|jsonl))?$/i.exec(trimmed);
  if (!match) return rawText;
  const tableId = match[1]!;
  const fmt = (match[2] ?? "json").toLowerCase();
  const tablesDir = resolve(workspaceDir, ".calcite", "tables");
  const target = resolve(tablesDir, `${tableId}.json`);
  const rel = relative(tablesDir, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || !existsSync(target)) {
    return JSON.stringify({ tableId, columns: [], rows: [], note: "table_not_found" }, null, 2);
  }
  try {
    const parsed = JSON.parse(readFileSync(target, "utf8")) as {
      id?: string;
      name?: string;
      description?: string;
      columns?: Array<{ id: string; name: string; type?: string }>;
      rows?: Array<{ id: string; cells?: Record<string, unknown> }>;
    };
    const columns = Array.isArray(parsed.columns) ? parsed.columns : [];
    const rows = Array.isArray(parsed.rows) ? parsed.rows : [];
    if (fmt === "csv") {
      const header = columns.map((c) => csvEscapeCell(c.name || c.id)).join(",");
      const body = rows.map((r) => columns.map((c) => csvEscapeCell(r.cells?.[c.id])).join(","));
      return [header, ...body].join("\n");
    }
    if (fmt === "jsonl") {
      return rows.map((r) => JSON.stringify({ id: r.id, ...(r.cells ?? {}) })).join("\n");
    }
    return JSON.stringify(
      {
        tableId: parsed.id ?? tableId,
        name: parsed.name ?? tableId,
        ...(parsed.description ? { description: parsed.description } : {}),
        columns: columns.map((c) => ({ id: c.id, name: c.name, ...(c.type ? { type: c.type } : {}) })),
        rows: rows.map((r) => ({ id: r.id, cells: r.cells ?? {} })),
      },
      null,
      2,
    );
  } catch {
    return JSON.stringify({ tableId, columns: [], rows: [], note: "table_parse_error" }, null, 2);
  }
}

export function sourceContent(host: RuntimeV2Host, rt: NodeRT, input: string): string {
  const config = rt.plan.config.source ?? {};
  const selected = config.defaultContent?.trim() ? config.defaultContent : input;
  if (rt.plan.config.source?.active === false && !selected.trim()) return "";
  if (selected.trim().toLowerCase().startsWith("table://") && host.archive?.workspaceDir) {
    return resolveTableUriContent(host.archive.workspaceDir, selected);
  }
  return selected;
}

/** W28：触发器 source 节点产出（命中 TriggerRunContext 直注真实载荷；手动运行则输出规范默认载荷）。 */
export function resolveTriggerSourceResult(host: RuntimeV2Host, rt: NodeRT, input: string): NodeResultV2 {
  const trig = rt.plan.config.trigger!;
  const tc = host.triggerContext;
  if (tc && (!tc.entryNodeUid || tc.entryNodeUid === rt.plan.uid)) {
    const metaText = JSON.stringify(tc.meta ?? {}, null, 2);
    const portOutputs: NonNullable<NodeResultV2["portOutputs"]> = {
      out: { content: tc.payload, dataType: "text" },
      meta: { content: metaText, dataType: "json", attachments: [] },
      ...(trig.kind === "file_watch" ? { files: { content: "[]", dataType: "json", attachments: [] } } : {}),
      ...(trig.kind === "webhook" ? { headers: { content: "{}", dataType: "json", attachments: [] } } : {}),
      ...(tc.portOutputs ?? {}),
    };
    return {
      content: tc.payload,
      portOutputs,
      ...(tc.attachments && tc.attachments.length > 0 ? { attachments: tc.attachments } : {}),
    };
  }
  const firedAt = host.now();
  const meta = {
    triggerId: `node:${host.graphId}:${rt.plan.uid}`,
    triggerName: rt.plan.config.label || rt.plan.uid,
    kind: trig.kind,
    reason: "manual",
    firedAt,
    firedAtIso: new Date(firedAt).toISOString(),
  };
  const metaText = JSON.stringify(meta, null, 2);
  const fallbackText =
    trig.payloadTemplate?.trim() ||
    sourceContent(host, rt, input).trim() ||
    `[手动触发 · ${rt.plan.config.label || rt.plan.uid}] ${meta.firedAtIso}`;
  const portOutputs: NonNullable<NodeResultV2["portOutputs"]> = {
    out: { content: fallbackText, dataType: "text" },
    meta: { content: metaText, dataType: "json" },
  };
  if (trig.kind === "file_watch") {
    portOutputs.files = { content: "[]", dataType: "json" };
  } else if (trig.kind === "webhook") {
    portOutputs.headers = { content: "{}", dataType: "json" };
  }
  return { content: fallbackText, portOutputs };
}

export function readBlackboardSlice(host: RuntimeV2Host, keys: string[]): Record<string, { value: unknown; version: number }> {
  if (keys.length === 0) return {};
  const all = host.archive.readBlackboard(
    host.graphId,
    host.branchId,
    host.threadId ? { threadId: host.threadId } : undefined,
  );
  const slice: Record<string, { value: unknown; version: number }> = {};
  for (const key of keys) {
    slice[key] = { value: all[key]?.value, version: all[key]?.version ?? 0 };
  }
  return slice;
}

// ── Step 8 投递载荷 ─────────────────────────────────────
