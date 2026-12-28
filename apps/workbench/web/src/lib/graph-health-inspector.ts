/**
 * Wave 4A — 纯客户端实时图谱体检与一键安全自动修复引擎（零 React / DOM 依赖）。
 * 所有自动修复 op 严格对齐 `@calcite/contract` 的 `GraphOp` 判别联合，可直接提交 `graph.apply`。
 */
import type { EdgeDef, NodeConfig, NodeInstance, Prefab, Topology } from "../types.ts";
import { deepMergeConfigField, resolvePrefabDefaults } from "./prefab-diff.ts";

export type GraphHealthSeverity = "error" | "warn" | "info";
export type GraphHealthAutoFixKind =
  | "delete_edge" | "declare_blackboard_slot" | "clear_unresolved_ports" | "fix_xor_join_policy";

export type BlackboardSlotSpec = {
  key: string; title: string; valueType: "markdown" | "json" | "file_list" | "messages";
  reducer?: "replace" | "append" | "append_by_id" | "merge_shallow";
  initialValue?: unknown; persistAcrossRuns?: boolean;
};

export type GraphOp =
  | { op: "delete_edge"; id: string }
  | { op: "update_edge"; id: string; patch: Partial<Omit<EdgeDef, "id">> }
  | { op: "upsert_blackboard_slot"; slot: BlackboardSlotSpec }
  | { op: "patch_node_overrides"; uid: string; patch: Partial<NodeConfig>; unsetFields?: string[] };

export interface GraphHealthAutoFix { kind: GraphHealthAutoFixKind; labelZh: string; labelEn: string; ops: GraphOp[] }
export interface GraphHealthItem {
  id: string; code: string; severity: GraphHealthSeverity;
  titleZh: string; titleEn: string; detailZh: string; detailEn: string;
  nodeUid?: string; edgeId?: string; autoFix?: GraphHealthAutoFix;
}
export interface GraphHealthReport {
  score: number; status: "healthy" | "warnings" | "errors";
  errorCount: number; warningCount: number; fixableCount: number;
  activeNodeCount: number; enabledEdgeCount: number; items: GraphHealthItem[];
}
export interface DaemonHealthDiagnostic {
  code?: string; severity?: string; message?: string; nodeUid?: string; nodeId?: string; edgeId?: string;
}
export interface InspectGraphHealthInput {
  topology: Topology | null; prefabs: readonly Prefab[]; daemonDiagnostics?: ReadonlyArray<DaemonHealthDiagnostic>;
}

const RESERVED_ROOTS = new Set([
  "input", "value", "goal", "output", "prev", "item", "index", "run", "branch", "node", "env",
  "date", "time", "now", "attachments", "ports", "params", "ctx", "context", "loop", "iteration",
  "round", "score", "verdict", "error", "reason",
]);
const DAEMON_ALIAS: Record<string, string> = {
  E09_missing_prefab: "E09_unknown_prefab",
  E13_unknown_blackboard_key: "E13_undeclared_blackboard",
  W01_isolated_node: "W_isolated_node",
};

function isNoteNode(node: NodeInstance, cfg: Partial<NodeConfig>): boolean {
  const pid = (node.prefabId ?? "").toLowerCase();
  if (pid.includes("note") || pid.includes("comment") || pid.includes("sticky")) return true;
  if (cfg.wiring?.note !== undefined && !cfg.wiring.kind) return true;
  const k = String(cfg.wiring?.kind ?? "").toLowerCase();
  return k === "comment" || k === "note" || k === "sticky";
}

function detectRequiredCycleNodes(activeUids: ReadonlySet<string>, edges: readonly EdgeDef[]): string[] {
  const adj = new Map<string, string[]>();
  const inDeg = new Map<string, number>();
  const touched = new Set<string>();
  for (const e of edges) {
    if (e.kind !== "required" || e.from === e.to || !activeUids.has(e.from) || !activeUids.has(e.to)) continue;
    touched.add(e.from); touched.add(e.to);
    const out = adj.get(e.from);
    if (out) out.push(e.to); else adj.set(e.from, [e.to]);
    inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
    if (!inDeg.has(e.from)) inDeg.set(e.from, 0);
  }
  const queue = [...touched].filter((u) => (inDeg.get(u) ?? 0) === 0);
  const removed = new Set<string>();
  for (let head = 0; head < queue.length; head += 1) {
    const u = queue[head]!;
    removed.add(u);
    for (const v of adj.get(u) ?? []) {
      const next = (inDeg.get(v) ?? 0) - 1;
      inDeg.set(v, next);
      if (next === 0) queue.push(v);
    }
  }
  const remaining = new Set<string>([...touched].filter((u) => !removed.has(u)));
  for (let pruned = remaining.size > 0; pruned; ) {
    pruned = false;
    for (const u of [...remaining]) {
      if (!(adj.get(u) ?? []).some((v) => remaining.has(v))) { remaining.delete(u); pruned = true; }
    }
  }
  return [...remaining].sort();
}

function collectBbRefs(cfg: Partial<NodeConfig>): Array<{ key: string; isMsg: boolean }> {
  const out = new Map<string, boolean>();
  const add = (raw: string | undefined, isMsg: boolean): void => {
    const k = raw?.trim();
    if (k) out.set(k, (out.get(k) ?? false) || isMsg || k === "messages");
  };
  for (const k of cfg.blackboardReads ?? []) add(k, false);
  for (const k of cfg.blackboardWrites ?? []) add(k, false);
  add(cfg.stateBinding?.messagesKey, true);
  for (const k of cfg.stateBinding?.readKeys ?? []) add(k, false);
  add(cfg.stateBinding?.writeKey, false);
  add(cfg.toolNode?.messagesKey, true);
  return [...out.entries()].map(([key, isMsg]) => ({ key, isMsg }));
}

function scanTemplates(
  texts: Array<string | undefined>,
  declaredBb: ReadonlySet<string>,
  activeUids: ReadonlySet<string>,
  localKeys: ReadonlySet<string>,
  target: { nodeUid?: string; edgeId?: string; label: string },
  seen: Set<string>,
  items: GraphHealthItem[],
): void {
  for (const text of texts) {
    if (!text || !text.includes("{{")) continue;
    for (const m of text.matchAll(/\{\{\s*([a-zA-Z0-9_$-]+)(?:\.([a-zA-Z0-9_$-]+))?[^}]*\}\}/g)) {
      const root = m[1]!; const sub = m[2];
      const isBb = root === "blackboard" || root === "bb";
      if (isBb ? !sub || declaredBb.has(sub) : !sub || RESERVED_ROOTS.has(root) || localKeys.has(root) || activeUids.has(root)) continue;
      const id = `W_unresolved_template_var:${target.nodeUid ?? ""}:${target.edgeId ?? ""}:${isBb ? `bb.${sub}` : `${root}.${sub}`}`;
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        id, code: "W_unresolved_template_var", severity: "warn",
        titleZh: isBb ? "模板引用未声明黑板变量" : "模板引用不存在的节点",
        titleEn: isBb ? "Unresolved Blackboard Template Var" : "Unresolved Node Template Reference",
        detailZh: isBb ? `${target.label} 引用了未声明的黑板变量 {{${root}.${sub}}}` : `${target.label} 引用了不存在或已归档的节点 {{${root}.${sub}}}`,
        detailEn: isBb ? `${target.label} references undeclared blackboard key {{${root}.${sub}}}` : `${target.label} references missing or archived node {{${root}.${sub}}}`,
        ...(target.nodeUid ? { nodeUid: target.nodeUid } : {}), ...(target.edgeId ? { edgeId: target.edgeId } : {}),
      });
    }
  }
}

export function inspectGraphHealth(input: InspectGraphHealthInput): GraphHealthReport {
  const { topology, prefabs, daemonDiagnostics } = input;
  if (!topology) {
    return { score: 100, status: "healthy", errorCount: 0, warningCount: 0, fixableCount: 0, activeNodeCount: 0, enabledEdgeCount: 0, items: [] };
  }
  const prefabsById: Record<string, Prefab> = {};
  for (const p of prefabs) prefabsById[p.id] = p;
  const activeNodes = Object.values(topology.nodes).filter((n) => n.lifecycle !== "archived");
  const activeUids = new Set(activeNodes.map((n) => n.uid));
  const enabledEdges = Object.values(topology.edges).filter((e) => e.enabled !== false);
  const declaredBb = new Set(Object.keys(topology.blackboard ?? {}));
  const resolved = new Map<string, Partial<NodeConfig>>();
  for (const n of activeNodes) {
    resolved.set(n.uid, deepMergeConfigField(resolvePrefabDefaults(n.prefabId, prefabsById).defaults, n.overrides) as Partial<NodeConfig>);
  }
  const labelOf = (uid: string): string => resolved.get(uid)?.label?.trim() || uid;
  const items: GraphHealthItem[] = [];
  const connected = new Set<string>();
  const tplSeen = new Set<string>();

  for (const edge of enabledEdges) {
    if (edge.from === edge.to) {
      items.push({
        id: `E01_self_loop:${edge.id}`, code: "E01_self_loop", severity: "error",
        titleZh: "节点自环连线", titleEn: "Self-Loop Edge",
        detailZh: `连线 ${edge.id} 的起点与终点均为「${labelOf(edge.from)}」`,
        detailEn: `Edge ${edge.id} connects node "${labelOf(edge.from)}" to itself`,
        nodeUid: edge.from, edgeId: edge.id,
        autoFix: { kind: "delete_edge", labelZh: "删除自环连线", labelEn: "Delete self-loop edge", ops: [{ op: "delete_edge", id: edge.id }] },
      });
      continue;
    }
    if (!activeUids.has(edge.from) || !activeUids.has(edge.to)) {
      const missing = !activeUids.has(edge.from) ? edge.from : edge.to;
      items.push({
        id: `E02_dangling_edge:${edge.id}`, code: "E02_dangling_edge", severity: "error",
        titleZh: "悬空连线", titleEn: "Dangling Edge",
        detailZh: `连线 ${edge.id} 指向缺失或已归档的节点「${missing}」`,
        detailEn: `Edge ${edge.id} references missing or archived node "${missing}"`, edgeId: edge.id,
        autoFix: { kind: "delete_edge", labelZh: "删除悬空连线", labelEn: "Delete dangling edge", ops: [{ op: "delete_edge", id: edge.id }] },
      });
      continue;
    }
    connected.add(edge.from); connected.add(edge.to);
    const tpl = (edge as EdgeDef & { transform?: { template?: string } }).transform?.template;
    scanTemplates([tpl], declaredBb, activeUids, new Set(), { edgeId: edge.id, label: `连线 ${edge.id}` }, tplSeen, items);
  }

  for (const uid of detectRequiredCycleNodes(activeUids, enabledEdges)) {
    items.push({
      id: `E03_required_cycle:${uid}`, code: "E03_required_cycle", severity: "error",
      titleZh: "必选边死锁成环", titleEn: "Required-Edge Cycle", nodeUid: uid,
      detailZh: `节点「${labelOf(uid)}」处于 required 强依赖环路中（请改用 return 回环或 conditional 条件边）`,
      detailEn: `Node "${labelOf(uid)}" is part of a required-edge cycle (use a return or conditional edge instead)`,
    });
  }

  for (const node of activeNodes) {
    const cfg = resolved.get(node.uid) ?? {};
    const label = labelOf(node.uid);
    if (prefabs.length > 0 && node.prefabId && !prefabsById[node.prefabId]) {
      items.push({
        id: `E09_unknown_prefab:${node.uid}`, code: "E09_unknown_prefab", severity: "error",
        titleZh: "预制件缺失", titleEn: "Unknown Prefab", nodeUid: node.uid,
        detailZh: `节点「${label}」引用的预制件「${node.prefabId}」不存在`,
        detailEn: `Node "${label}" references unknown prefab "${node.prefabId}"`,
      });
    }
    for (const ref of collectBbRefs(cfg)) {
      if (declaredBb.has(ref.key)) continue;
      const slot: BlackboardSlotSpec = ref.isMsg
        ? { key: ref.key, title: ref.key, valueType: "messages", reducer: "append_by_id" }
        : { key: ref.key, title: ref.key, valueType: "json", reducer: "replace" };
      items.push({
        id: `E13_undeclared_blackboard:${node.uid}:${ref.key}`, code: "E13_undeclared_blackboard", severity: "error",
        titleZh: "未声明黑板槽位", titleEn: "Undeclared Blackboard Slot", nodeUid: node.uid,
        detailZh: `节点「${label}」读写了未声明的黑板槽位「${ref.key}」`,
        detailEn: `Node "${label}" reads/writes undeclared blackboard slot "${ref.key}"`,
        autoFix: { kind: "declare_blackboard_slot", labelZh: `声明黑板槽位 ${ref.key}`, labelEn: `Declare slot "${ref.key}"`, ops: [{ op: "upsert_blackboard_slot", slot }] },
      });
    }
    const sp = cfg.script?.systemParams;
    const rawPattern = typeof sp?.pattern === "string" ? sp.pattern : "";
    const routerMode = typeof sp?.mode === "string" ? sp.mode : "regex";
    if (rawPattern && routerMode === "regex" && (cfg.script?.systemOp === "rule_router" || sp?.mode === "regex")) {
      try { new RegExp(rawPattern, "i"); } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        items.push({
          id: `E_invalid_rule_router_regex:${node.uid}`, code: "E_invalid_rule_router_regex", severity: "error",
          titleZh: "规则路由正则语法无效", titleEn: "Invalid Rule-Router RegExp", nodeUid: node.uid,
          detailZh: `节点「${label}」的正则 /${rawPattern}/i 无效：${msg}`,
          detailEn: `Node "${label}" has invalid RegExp /${rawPattern}/i: ${msg}`,
        });
      }
    }
    const localKeys = new Set<string>([...(cfg.exposedControls ?? []).map((c) => c.key), ...Object.keys(cfg.paramValues ?? {})]);
    scanTemplates(
      [cfg.persona, cfg.source?.defaultContent, cfg.gate?.promptTemplate, cfg.interrupt?.promptTemplate, cfg.script?.command, cfg.script?.code],
      declaredBb, activeUids, localKeys, { nodeUid: node.uid, label: `节点「${label}」` }, tplSeen, items,
    );
    if (activeNodes.length > 1 && !connected.has(node.uid) && !isNoteNode(node, cfg)) {
      items.push({
        id: `W_isolated_node:${node.uid}`, code: "W_isolated_node", severity: "warn",
        titleZh: "孤立未连线节点", titleEn: "Isolated Node", nodeUid: node.uid,
        detailZh: `节点「${label}」没有任何启用的入边或出边`,
        detailEn: `Node "${label}" has no enabled incoming or outgoing edges`,
      });
    }
  }

  const dedup = new Set(items.map((it) => `${it.code}|${it.nodeUid ?? ""}|${it.edgeId ?? ""}`));
  (daemonDiagnostics ?? []).forEach((d, idx) => {
    const rawCode = d.code?.trim() || "D_daemon_diagnostic";
    const normCode = DAEMON_ALIAS[rawCode] ?? rawCode;
    const nodeUid = d.nodeUid?.trim() || d.nodeId?.trim() || undefined;
    const edgeId = d.edgeId?.trim() || undefined;
    const key = `${normCode}|${nodeUid ?? ""}|${edgeId ?? ""}`;
    if (dedup.has(key) || (nodeUid && dedup.has(`${normCode}|${nodeUid}|`))) return;
    dedup.add(key);
    const severity: GraphHealthSeverity = d.severity === "error" ? "error" : d.severity === "info" ? "info" : "warn";
    const msg = d.message?.trim() || rawCode;
    const autoFix: GraphHealthAutoFix | undefined =
      rawCode === "W_port_unresolved" && edgeId && topology.edges[edgeId]
        ? { kind: "clear_unresolved_ports", labelZh: "清理无效端口绑定", labelEn: "Clear unresolved ports", ops: [{ op: "update_edge", id: edgeId, patch: { fromPort: "", toPort: "" } }] }
        : rawCode === "E04_xor_deadlock" && nodeUid && topology.nodes[nodeUid]
          ? { kind: "fix_xor_join_policy", labelZh: "切换汇合策略为 XOR", labelEn: "Switch join policy to XOR", ops: [{ op: "patch_node_overrides", uid: nodeUid, patch: { joinPolicy: "XOR" } }] }
          : undefined;
    items.push({
      id: `daemon:${rawCode}:${nodeUid ?? ""}:${edgeId ?? ""}:${idx}`, code: rawCode, severity,
      titleZh: rawCode, titleEn: rawCode, detailZh: msg, detailEn: msg,
      ...(nodeUid ? { nodeUid } : {}), ...(edgeId ? { edgeId } : {}), ...(autoFix ? { autoFix } : {}),
    });
  });

  const rank: Record<GraphHealthSeverity, number> = { error: 0, warn: 1, info: 2 };
  items.sort((a, b) => rank[a.severity] - rank[b.severity] || a.id.localeCompare(b.id));
  const errorCount = items.filter((i) => i.severity === "error").length;
  const warningCount = items.filter((i) => i.severity === "warn").length;
  const fixableCount = items.filter((i) => Boolean(i.autoFix?.ops.length)).length;
  const score = Math.max(0, Math.min(100, 100 - errorCount * 20 - warningCount * 6));
  const status = errorCount > 0 ? "errors" : warningCount > 0 ? "warnings" : "healthy";
  return { score, status, errorCount, warningCount, fixableCount, activeNodeCount: activeNodes.length, enabledEdgeCount: enabledEdges.length, items };
}

export function collectSafeAutoFixOps(items: readonly GraphHealthItem[]): GraphOp[] {
  const rawOps = items.flatMap((i) => i.autoFix?.ops ?? []);
  const deletedEdges = new Set(rawOps.filter((o) => o.op === "delete_edge").map((o) => o.id));
  const seen = { del: new Set<string>(), slot: new Set<string>(), upd: new Set<string>(), patch: new Set<string>() };
  const out: GraphOp[] = [];
  for (const op of rawOps) {
    if (op.op === "delete_edge" && !seen.del.has(op.id)) { seen.del.add(op.id); out.push(op); }
    else if (op.op === "upsert_blackboard_slot" && !seen.slot.has(op.slot.key)) { seen.slot.add(op.slot.key); out.push(op); }
    else if (op.op === "update_edge" && !deletedEdges.has(op.id) && !seen.upd.has(op.id)) { seen.upd.add(op.id); out.push(op); }
    else if (op.op === "patch_node_overrides") {
      const sig = `${op.uid}:${JSON.stringify(op.patch)}:${JSON.stringify(op.unsetFields ?? [])}`;
      if (!seen.patch.has(sig)) { seen.patch.add(sig); out.push(op); }
    }
  }
  return out;
}

export function buildGraphHealthAiSummary(report: GraphHealthReport, graphName: string, isZh: boolean): string {
  const name = graphName.trim() || (isZh ? "当前工作流" : "current workflow");
  if (report.items.length === 0) {
    return isZh
      ? `图谱「${name}」体检通过（得分 ${report.score}/100，${report.activeNodeCount} 节点 / ${report.enabledEdgeCount} 连线，零异常）。`
      : `Graph "${name}" passed health inspection (score ${report.score}/100, ${report.activeNodeCount} nodes / ${report.enabledEdgeCount} edges, 0 issues).`;
  }
  const header = isZh
    ? `请帮我排查并修复图谱「${name}」的体检问题（健康分 ${report.score}/100：${report.errorCount} 项错误、${report.warningCount} 项告警，共 ${report.fixableCount} 项可机械修复）：`
    : `Please diagnose and fix the health issues in graph "${name}" (score ${report.score}/100: ${report.errorCount} errors, ${report.warningCount} warnings, ${report.fixableCount} auto-fixable):`;
  const lines = report.items.slice(0, 12).map((it, idx) => {
    const loc = [it.nodeUid ? `node=${it.nodeUid}` : "", it.edgeId ? `edge=${it.edgeId}` : ""].filter(Boolean).join(", ");
    return `${idx + 1}. [${it.severity.toUpperCase()} ${it.code}]${loc ? ` (${loc})` : ""} ${isZh ? it.detailZh : it.detailEn}`;
  });
  const tail = report.items.length > 12 ? (isZh ? `\n（其余 ${report.items.length - 12} 项已省略）` : `\n(${report.items.length - 12} more items omitted)`) : "";
  return `${header}\n${lines.join("\n")}${tail}`;
}
