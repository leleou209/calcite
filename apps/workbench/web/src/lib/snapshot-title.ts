import type { Topology } from "../types.ts";
import { pickLocale, type LocaleId } from "./i18n.ts";

export interface SuggestSnapshotTitleInput {
  topology: Topology | null;
  graphName?: string | null;
  nextVersion: number;
  locale: LocaleId;
}

/**
 * 基于当前画布名称与活跃节点/连线规模，生成可直接确认的建议版本称号。
 */
export function suggestSnapshotTitle(input: SuggestSnapshotTitleInput): string {
  const { topology, graphName, nextVersion, locale } = input;
  const baseName = (graphName ?? topology?.name ?? "").trim() || pickLocale(locale, "当前产线", "Active Pipeline");
  const nodes = Object.values(topology?.nodes ?? {}).filter((node) => node.lifecycle !== "archived");
  const rawEdges = topology?.edges;
  const edgeCount = Array.isArray(rawEdges)
    ? rawEdges.length
    : Object.values(rawEdges ?? {}).filter((edge) => edge && edge.enabled !== false).length;
  if (nodes.length === 0) {
    return pickLocale(locale, `${baseName} · v${nextVersion} 初始版本`, `${baseName} · v${nextVersion} Initial Version`);
  }
  return pickLocale(
    locale,
    `${baseName} · v${nextVersion}（${nodes.length} 节点 / ${edgeCount} 连线）`,
    `${baseName} · v${nextVersion} (${nodes.length} nodes / ${edgeCount} edges)`,
  );
}

/**
 * 将「版本称号」与「版本备注」拼接为写入 `graph.snapshot` 的单条 `message`；
 * 两者都留空时返回 `undefined`，允许无备注直接保存版本。
 */
export function formatSnapshotMessage(title: string, note: string): string | undefined {
  const cleanTitle = title.trim();
  const cleanNote = note.trim();
  if (cleanTitle && cleanNote) return `${cleanTitle} — ${cleanNote}`;
  if (cleanTitle) return cleanTitle;
  if (cleanNote) return cleanNote;
  return undefined;
}
