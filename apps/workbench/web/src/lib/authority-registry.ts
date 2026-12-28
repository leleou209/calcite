/**
 * 指挥官编号与层级注册表。
 *
 * 规则（对照《监督扩散演示图》）：
 * - 生成自己的是上级，自己创生的是下级；编号直接表达谱系：C-01 → C-01-01 → C-01-01-02。
 * - 顶层指挥官 C-01、C-02…；子指挥官继承父编号前缀，层级 = 父层级 + 1。
 * - 子指挥官使用自己的特征色，但仍隶属父辖区。
 */
import type { AuthorityConfig, NodeConfig, NodeInstance, Prefab, Topology } from "../types.ts";

export const COMMANDER_COLOR_PALETTE = [
  "#7C3AED",
  "#0EA5E9",
  "#10B981",
  "#F59E0B",
  "#EC4899",
  "#6366F1",
  "#14B8A6",
  "#EF4444",
] as const;

export interface CommanderSlot {
  uid: string;
  commanderId: string;
  level: number;
  parentCommanderId?: string;
  color: string;
}

export interface CommanderIdentity {
  commanderId: string;
  level: number;
  parentCommanderId?: string;
  color: string;
}

export function resolveNodeAuthorityConfig(
  node: NodeInstance,
  prefabs: ReadonlyMap<string, Prefab>,
): AuthorityConfig | undefined {
  const fromNode = node.overrides.authority;
  if (fromNode) return fromNode as AuthorityConfig;
  const prefab = node.prefabId ? prefabs.get(node.prefabId) : undefined;
  return prefab?.defaults?.authority as AuthorityConfig | undefined;
}

export function collectCommanderSlots(
  topology: Topology,
  prefabs: ReadonlyMap<string, Prefab>,
): CommanderSlot[] {
  const slots: CommanderSlot[] = [];
  for (const node of Object.values(topology.nodes)) {
    if (node.lifecycle !== "active") continue;
    const authority = resolveNodeAuthorityConfig(node, prefabs);
    if (authority?.role !== "commander") continue;
    const commanderId = String(authority.commanderId ?? "").trim();
    if (!commanderId) continue;
    const level = Number.isFinite(authority.level) ? Number(authority.level) : 1;
    slots.push({
      uid: node.uid,
      commanderId,
      level,
      ...(authority.parentCommanderId?.trim()
        ? { parentCommanderId: authority.parentCommanderId.trim() }
        : {}),
      color: authority.color?.trim() || "#7C3AED",
    });
  }
  return slots;
}

function nextTopLevelNumber(ids: Set<string>): string {
  let index = 1;
  while (ids.has(`C-${String(index).padStart(2, "0")}`)) index += 1;
  return String(index).padStart(2, "0");
}

function nextChildSuffix(ids: Set<string>, parentId: string): string {
  let index = 1;
  while (ids.has(`${parentId}-${String(index).padStart(2, "0")}`)) index += 1;
  return String(index).padStart(2, "0");
}

function pickColor(used: Set<string>, seed: number): string {
  for (let offset = 0; offset < COMMANDER_COLOR_PALETTE.length; offset += 1) {
    const color = COMMANDER_COLOR_PALETTE[(seed + offset) % COMMANDER_COLOR_PALETTE.length]!;
    if (!used.has(color)) return color;
  }
  return COMMANDER_COLOR_PALETTE[seed % COMMANDER_COLOR_PALETTE.length]!;
}

/** 下一个不冲突的指挥官编号；parentId 命中已有指挥官时自动生成下级编号。 */
export function nextCommanderIdentity(
  topology: Topology,
  prefabs: ReadonlyMap<string, Prefab>,
  parentId?: string,
): CommanderIdentity {
  const slots = collectCommanderSlots(topology, prefabs);
  const ids = new Set(slots.map((slot) => slot.commanderId));
  const usedColors = new Set(slots.map((slot) => slot.color));
  const parent = parentId ? slots.find((slot) => slot.commanderId === parentId) : undefined;
  if (parent) {
    const suffix = nextChildSuffix(ids, parent.commanderId);
    return {
      commanderId: `${parent.commanderId}-${suffix}`,
      level: parent.level + 1,
      parentCommanderId: parent.commanderId,
      color: pickColor(usedColors, slots.length + 1),
    };
  }
  const suffix = nextTopLevelNumber(ids);
  return {
    commanderId: `C-${suffix}`,
    level: 1,
    color: pickColor(usedColors, slots.length),
  };
}

export interface CommanderChainIssue {
  uid: string;
  commanderId: string;
  kind: "duplicate" | "parent_missing" | "level_mismatch" | "cycle";
  message: string;
}

/** 指挥链完整性检查：编号重复、父级缺失、层级不匹配、父子环。 */
export function commanderChainIssues(
  topology: Topology,
  prefabs: ReadonlyMap<string, Prefab>,
): CommanderChainIssue[] {
  const slots = collectCommanderSlots(topology, prefabs);
  const byId = new Map<string, CommanderSlot>();
  const counts = new Map<string, number>();
  for (const slot of slots) {
    counts.set(slot.commanderId, (counts.get(slot.commanderId) ?? 0) + 1);
    if (!byId.has(slot.commanderId)) byId.set(slot.commanderId, slot);
  }
  const issues: CommanderChainIssue[] = [];
  for (const slot of slots) {
    const count = counts.get(slot.commanderId) ?? 0;
    if (count > 1) {
      issues.push({
        uid: slot.uid,
        commanderId: slot.commanderId,
        kind: "duplicate",
        message: `指挥官编号 ${slot.commanderId} 被 ${count} 个节点重复使用`,
      });
    }
    if (slot.parentCommanderId) {
      const parent = byId.get(slot.parentCommanderId);
      if (!parent) {
        issues.push({
          uid: slot.uid,
          commanderId: slot.commanderId,
          kind: "parent_missing",
          message: `上级 ${slot.parentCommanderId} 不在当前图中`,
        });
      } else if (slot.level !== parent.level + 1) {
        issues.push({
          uid: slot.uid,
          commanderId: slot.commanderId,
          kind: "level_mismatch",
          message: `层级 L${slot.level} 与上级 ${parent.commanderId}（L${parent.level}）不匹配，应为 L${parent.level + 1}`,
        });
      }
    }
    const seen = new Set<string>([slot.commanderId]);
    let cursor = slot.parentCommanderId;
    while (cursor) {
      if (seen.has(cursor)) {
        issues.push({
          uid: slot.uid,
          commanderId: slot.commanderId,
          kind: "cycle",
          message: `指挥链出现环：${[...seen, cursor].join(" → ")}`,
        });
        break;
      }
      seen.add(cursor);
      cursor = byId.get(cursor)?.parentCommanderId;
    }
  }
  return issues;
}

/** 把自动编号写进 commander 节点的 authority 覆盖，保留 prefab 默认 skills。 */
export function commanderAuthorityWithIdentity(
  defaults: Partial<AuthorityConfig> | undefined,
  overrides: Partial<AuthorityConfig> | undefined,
  identity: CommanderIdentity,
): AuthorityConfig {
  return {
    ...(defaults ?? {}),
    ...(overrides ?? {}),
    role: "commander",
    commanderId: identity.commanderId,
    level: identity.level,
    color: identity.color,
    ...(identity.parentCommanderId ? { parentCommanderId: identity.parentCommanderId } : {}),
    supervision: "scope",
    skills: overrides?.skills ?? defaults?.skills ?? [],
  };
}

/** 显式 commanderId 覆盖优先；只有缺省时才自动编号。 */
export function hasExplicitCommanderId(overrides: Partial<NodeConfig> | undefined): boolean {
  return Boolean(String(overrides?.authority?.commanderId ?? "").trim());
}