/**
 * @calcite/graph v2 —— 监督扩散：跨芯片层的权威树采集与非法结构诊断。
 *
 * 纯函数、零 I/O：
 * - 递归进入 `config.subgraph?.inlineGraph`（室/芯片可任意层嵌套）；
 * - 只采集 active 节点，archived 不参与 AI 助手唯一性与指挥链判定；
 * - 诊断顺序与 diagnose-v2 一致（severity → code → nodeId → edgeId）。
 *
 * 治理约束（权威树）：
 * - AI 助手全局唯一，且不能成为任何芯片成员；
 * - 指挥官可进芯片并嵌套，编号跨层唯一，父指挥官必须存在，level = 父 level + 1；
 * - 非指挥官节点不得携带 commander 运行时状态块；指挥官必须声明 commanderId。
 */
import {
  PrefabError,
  type AuthorityRole,
  type GraphDiagnostic,
  type GraphTopologyDef,
  type NodeConfig,
  type NodeInstanceDef,
} from "@calcite/contract";
import type { PrefabRegistryPort } from "./ports.ts";

/** 权威树中的一条 active 节点记录（跨 inlineGraph 递归展开）。 */
export interface AuthorityTreeRecord {
  /** 从根图到当前节点的 uid 路径（含当前节点自身）。 */
  path: string[];
  /** 当前节点所在图（根图或某层 inlineGraph）的 id。 */
  graphId: string;
  nodeUid: string;
  role?: AuthorityRole;
  commanderId?: string;
  parentCommanderId?: string;
  level?: number;
  /** 是否位于任一嵌套 inlineGraph（芯片成员）。 */
  inChamber: boolean;
  /** 经 PrefabRegistry 合成后的有效配置。 */
  config: NodeConfig;
  node: NodeInstanceDef;
}

/** 防御异常数据造成的无限递归；室嵌套本身不设机械深度上限。 */
const MAX_AUTHORITY_TREE_DEPTH = 64;

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function push(
  out: GraphDiagnostic[],
  code: string,
  message: string,
  nodeId: string,
): void {
  out.push({ code, severity: "error", message, nodeId });
}

function formatPath(path: string[]): string {
  return path.join(".");
}

function nodeRef(record: AuthorityTreeRecord): string {
  return `${record.nodeUid}（路径 ${formatPath(record.path)}）`;
}

function sortDiagnostics(diags: GraphDiagnostic[]): GraphDiagnostic[] {
  const rank = (diag: GraphDiagnostic): number => (diag.severity === "error" ? 0 : 1);
  return diags.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      compare(a.code, b.code) ||
      compare(a.nodeId ?? "", b.nodeId ?? "") ||
      compare(a.edgeId ?? "", b.edgeId ?? ""),
  );
}

/**
 * 递归采集整棵权威树。
 *
 * 预制件解析失败（E09）的节点不会产生记录（由 diagnoseGraphV2 报告），但仍会尝试
 * 沿 `overrides.subgraph.inlineGraph` 下钻，避免损坏的外壳掩盖芯片内部结构问题。
 */
export function collectAuthorityTree(
  topology: GraphTopologyDef,
  prefabs: PrefabRegistryPort,
  options: { requireComplete?: boolean } = {},
): AuthorityTreeRecord[] {
  const out: AuthorityTreeRecord[] = [];

  const visitGraph = (
    graph: GraphTopologyDef,
    parentPath: string[],
    inChamber: boolean,
    ancestors: Set<GraphTopologyDef>,
  ): void => {
    const nodes = (graph.nodes ?? {}) as Record<string, NodeInstanceDef>;
    const graphId = typeof graph.id === "string" ? graph.id : "";
    for (const uid of Object.keys(nodes).sort(compare)) {
      const node = nodes[uid];
      if (node === undefined || node.lifecycle !== "active") continue;

      let config: NodeConfig | undefined;
      try {
        config = prefabs.resolveInstance(node);
      } catch (err) {
        if (options.requireComplete || !(err instanceof PrefabError)) throw err;
      }

      if (config !== undefined) {
        const authority = config.authority;
        out.push({
          path: [...parentPath, uid],
          graphId,
          nodeUid: uid,
          role: authority?.role,
          commanderId: authority?.commanderId,
          parentCommanderId: authority?.parentCommanderId,
          level: authority?.level,
          inChamber,
          config,
          node,
        });
      }

      const inlineGraph =
        config?.subgraph?.inlineGraph ??
        (node.overrides as Partial<NodeConfig> | undefined)?.subgraph?.inlineGraph;
      if (inlineGraph === undefined || inlineGraph === null || typeof inlineGraph !== "object") {
        continue;
      }
      if (ancestors.has(inlineGraph) || parentPath.length + 1 >= MAX_AUTHORITY_TREE_DEPTH) {
        if (options.requireComplete) {
          throw new Error(`芯片 ${[...parentPath, uid].join("/")} 存在循环引用或嵌套过深，请拆分后重新检查辖区`);
        }
        continue;
      }
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(inlineGraph);
      visitGraph(inlineGraph, [...parentPath, uid], true, nextAncestors);
    }
  };

  visitGraph(topology, [], false, new Set([topology]));
  return out;
}

/** 跨层权威结构诊断：AI 助手唯一性 + 指挥官指挥链 + 角色配置一致性。 */
export function diagnoseAuthorityTree(
  topology: GraphTopologyDef,
  prefabs: PrefabRegistryPort,
): GraphDiagnostic[] {
  const records = collectAuthorityTree(topology, prefabs);
  const out: GraphDiagnostic[] = [];

  // ── AI 助手：全局唯一且不能成为芯片成员 ──
  const assistants = records.filter((record) => record.role === "assistant");
  for (const assistant of assistants) {
    if (!assistant.inChamber) continue;
    push(
      out,
      "E_ASSISTANT_IN_CHAMBER",
      `AI 助手 ${nodeRef(assistant)} 位于芯片内联图中；AI 助手必须全局唯一且不能成为芯片成员`,
      assistant.nodeUid,
    );
  }
  if (assistants.length > 1) {
    const listed = assistants.map((record) => nodeRef(record)).join("、");
    for (const duplicate of assistants.slice(1)) {
      push(
        out,
        "E_ASSISTANT_DUPLICATE",
        `AI 助手必须全局唯一，整棵权威树检测到 ${assistants.length} 个 active 助手：${listed}；当前重复节点 ${nodeRef(duplicate)}`,
        duplicate.nodeUid,
      );
    }
  }

  // ── 指挥官：编号跨层唯一 + 父级存在 + 层级连续 ──
  const commanders = records.filter(
    (record) => record.role === "commander" && typeof record.commanderId === "string" && record.commanderId.length > 0,
  );
  const byCommanderId = new Map<string, AuthorityTreeRecord[]>();
  for (const commander of commanders) {
    const id = commander.commanderId!;
    const list = byCommanderId.get(id) ?? [];
    list.push(commander);
    byCommanderId.set(id, list);
  }

  for (const commanderId of [...byCommanderId.keys()].sort(compare)) {
    const sameId = byCommanderId.get(commanderId)!;
    if (sameId.length <= 1) continue;
    const listed = sameId.map((record) => nodeRef(record)).join("、");
    for (const duplicate of sameId.slice(1)) {
      push(
        out,
        "E_COMMANDER_DUPLICATE",
        `指挥官编号 ${commanderId} 跨层重复出现（共 ${sameId.length} 个）：${listed}；当前重复节点 ${nodeRef(duplicate)}`,
        duplicate.nodeUid,
      );
    }
  }

  for (const commander of commanders) {
    const parentId = commander.parentCommanderId;
    if (typeof parentId !== "string" || parentId.length === 0) continue;
    const parent = byCommanderId.get(parentId)?.[0];
    if (parent === undefined) {
      push(
        out,
        "E_COMMANDER_PARENT_MISSING",
        `指挥官 ${commander.commanderId}（${nodeRef(commander)}）的上级指挥官 ${parentId} 不存在于整棵权威树中`,
        commander.nodeUid,
      );
      continue;
    }
    if (typeof commander.level !== "number" || typeof parent.level !== "number") continue;
    if (commander.level !== parent.level + 1) {
      push(
        out,
        "E_COMMANDER_LEVEL_MISMATCH",
        `指挥官 ${commander.commanderId}（${nodeRef(commander)}）层级为 ${commander.level}，` +
          `应为上级 ${parentId} 的层级 ${parent.level} + 1 = ${parent.level + 1}`,
        commander.nodeUid,
      );
    }
  }

  // ── 角色配置一致性 ──
  const parentOf = new Map<string, string>();
  for (const commander of commanders) {
    const id = commander.commanderId!;
    const parent = commander.parentCommanderId?.trim();
    if (parent && byCommanderId.has(parent) && parent !== id) parentOf.set(id, parent);
  }
  const ancestryOf = (commanderId: string): string[] => {
    const chain: string[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined = commanderId;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      chain.push(cursor);
      cursor = parentOf.get(cursor);
    }
    return chain;
  };
  for (const record of records) {
    if (record.role !== "commander" && record.config.commander !== undefined) {
      push(
        out,
        "E_AUTHORITY_ROLE_MISMATCH",
        `节点 ${nodeRef(record)} 不是指挥官（role=${record.role ?? "未声明"}），却携带 commander 运行时配置块`,
        record.nodeUid,
      );
    }
    if (
      record.role === "commander" &&
      (typeof record.commanderId !== "string" || record.commanderId.length === 0)
    ) {
      push(
        out,
        "E_AUTHORITY_ROLE_MISMATCH",
        `指挥官节点 ${nodeRef(record)} 缺少 commanderId（必须声明全局唯一编号，如 C-01）`,
        record.nodeUid,
      );
    }
    const ownerId = record.config.authority?.ownerCommanderId?.trim();
    if (
      record.role !== "assistant" &&
      record.role !== "commander" &&
      ownerId !== undefined &&
      ownerId.length > 0 &&
      !byCommanderId.has(ownerId)
    ) {
      push(
        out,
        "E_OWNER_COMMANDER_MISSING",
        `节点 ${nodeRef(record)} 的直辖指挥官 ${ownerId} 不存在于整棵权威树中；辖区归属无法计算`,
        record.nodeUid,
      );
    }
    const shared = record.config.sharedNode;
    if (shared !== undefined) {
      const sharedOwner = String(shared.ownerCommanderId ?? "").trim();
      const sharers = Array.isArray(shared.sharerCommanderIds)
        ? shared.sharerCommanderIds.map((id) => String(id).trim()).filter(Boolean)
        : [];
      if (!sharedOwner || !byCommanderId.has(sharedOwner)) {
        push(
          out,
          "E_SHARED_OWNER_MISSING",
          `共享节点 ${nodeRef(record)} 的 owner ${sharedOwner || "（空）"} 不存在于整棵权威树中`,
          record.nodeUid,
        );
      }
      const missingSharers = sharers.filter((sharer) => !byCommanderId.has(sharer));
      if (missingSharers.length > 0) {
        push(
          out,
          "E_SHARED_SHARER_MISSING",
          `共享节点 ${nodeRef(record)} 的共享者 ${missingSharers.join("、")} 不存在于整棵权威树中`,
          record.nodeUid,
        );
      }
      if (sharedOwner && sharers.includes(sharedOwner)) {
        push(
          out,
          "E_SHARED_OWNER_IS_SHARER",
          `共享节点 ${nodeRef(record)} 的 owner ${sharedOwner} 不应同时是共享者`,
          record.nodeUid,
        );
      }
      if (
        sharedOwner &&
        sharers.length > 0 &&
        byCommanderId.has(sharedOwner) &&
        missingSharers.length === 0
      ) {
        const ownerChain = ancestryOf(sharedOwner);
        const notDescendant = sharers.filter((sharer) => !ancestryOf(sharer).includes(sharedOwner));
        if (!ownerChain.includes(sharedOwner) || notDescendant.length > 0) {
          push(
            out,
            "E_SHARED_OWNER_NOT_LCA",
            `共享节点 ${nodeRef(record)} 的 owner ${sharedOwner} 不是所有共享者的共同上级（LCA）；` +
              `不满足的共享者：${notDescendant.join("、") || "owner 谱系断裂"}`,
            record.nodeUid,
          );
        }
      }
    }
  }

  return sortDiagnostics(out);
}
