import type { Topology, NodeInstance } from "../types.ts";
import type { VaultCabinetView } from "./vault-catalog.ts";

/** Ownership is metadata. A configured binding and an enabled edge prove topology, not a past read. */
export function cabinetRelations(graph: Topology, cabinets: VaultCabinetView[]) {
  const label = (n: NodeInstance) => n.overrides.label?.trim() || n.uid;
  const nodes = Object.values(graph.nodes).filter(n => n.lifecycle !== "archived");
  const commanders = new Map(nodes.flatMap(n => {
    const a = n.overrides.authority;
    return a?.role === "commander" && a.commanderId ? [[a.commanderId, label(n)] as const] : [];
  }));
  const byId = new Map(cabinets.map(c => [c.id, c]));
  const outgoing = new Map<string, Set<NodeInstance>>();
  for (const edge of Object.values(graph.edges)) {
    const target = graph.nodes[edge.to];
    if (edge.enabled === false || !target || target.lifecycle === "archived") continue;
    const list = outgoing.get(edge.from) ?? new Set<NodeInstance>();
    list.add(target);
    outgoing.set(edge.from,list);
  }
  const bindings = nodes.flatMap(n => {
    const config = n.overrides.knowledge;
    if (config?.storeKind !== "cabinet" && n.prefabId !== "builtin:knowledge-cabinet") return [];
    const id = config?.cabinetId;
    return [{id, uid:n.uid, node:label(n), cabinet:id ? byId.get(id) : undefined,
      title:config?.cabinetTitle, targets:[...(outgoing.get(n.uid) ?? [])].map(target => {
        const a = target.overrides.authority;
        const owner = a?.ownerCommanderId ?? a?.parentCommanderId;
        return {uid:target.uid, name:label(target), owner:owner && (commanders.get(owner) ?? owner)};
      })}];
  });
  const mounts = nodes.flatMap(n => {
    const a = n.overrides.authority;
    const owner = a?.ownerCommanderId ?? a?.parentCommanderId;
    return [...new Set(n.overrides.cabinetMounts)].map(id => ({
      id, uid:n.uid, node:label(n), cabinet:byId.get(id), owner:owner && (commanders.get(owner) ?? owner),
    }));
  });
  return {owned:cabinets.filter(c => c.graphId === graph.id), bindings, mounts};
}
