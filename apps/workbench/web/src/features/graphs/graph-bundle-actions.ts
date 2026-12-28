/**
 * U05 portable `.calcite.json` graph bundle export/import & starter template helpers.
 * Extracted from legacy `components/Pages.tsx` (Stage 4C).
 */
import type { ImportGraphResult } from "../../api/daemon-client.ts";
import type { DaemonTransport } from "../../api/transport.ts";
import type { InteractionStore } from "../../store/interaction-store.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import type { PageProps } from "../runs/run-labels.ts";

/** W5-6 · 「带需求助手的多循环闭环」模板快捷入口（Track A 提供 `assistant_to_delivery`）。 */
export const ASSISTANT_LOOP_TEMPLATE = "assistant_to_delivery" as const;

export async function createAssistantLoopGraph(props: PageProps): Promise<string> {
  const graphId = `assistant-loop-${Date.now().toString(36)}`;
  await props.transport.rpc("workspace.create_graph", {
    graphId,
    name: "需求助手 · 多循环交付",
    description: "需求访谈（ask_human）→ 规划 → 编码 → 质检（REJECT 回流）→ 交付",
    profileTags: ["assistant", "multi-loop", "hitl"],
    template: ASSISTANT_LOOP_TEMPLATE,
  });
  await props.onRefresh();
  props.onGraphChange?.(graphId);
  props.onSubpage?.("canvas");
  return graphId;
}

export function sanitizeBundleFilename(name: string, fallbackId: string): string {
  const cleaned = String(name || "")
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  const base = cleaned || String(fallbackId || "pipeline").replace(/[^a-zA-Z0-9._-]+/g, "-") || "pipeline";
  return base.toLowerCase().endsWith(".calcite.json") ? base : `${base}.calcite.json`;
}

export async function exportGraphBundleToFile(opts: {
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  graphId: string;
  graphName: string;
  locale: LocaleId;
}): Promise<void> {
  const { transport, interactionStore, graphId, graphName, locale } = opts;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  try {
    const bundle = await transport.rpc<Record<string, unknown>>("workspace.export_graph", {
      graphId,
      portable: true,
    });
    const filename = sanitizeBundleFilename(graphName, graphId);
    const jsonText = JSON.stringify(bundle, null, 2);
    if (typeof document !== "undefined" && typeof URL !== "undefined" && typeof Blob !== "undefined") {
      const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    interactionStore.notify(
      L(
        `已导出产线「${graphName || graphId}」(${filename})，已自动脱敏本机路径与敏感密钥`,
        `Exported pipeline "${graphName || graphId}" (${filename}) with local paths & secrets sanitized`,
      ),
      "success",
    );
  } catch (err) {
    interactionStore.notify(
      L(`导出产线失败：${(err as Error).message}`, `Failed to export pipeline: ${(err as Error).message}`),
      "error",
    );
  }
}

export async function importGraphBundleFromFile(opts: {
  file: File;
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  onRefresh: () => Promise<void>;
  onGraphChange?: (graphId: string) => void;
  locale: LocaleId;
}): Promise<string | null> {
  const { file, transport, interactionStore, onRefresh, onGraphChange, locale } = opts;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  let parsed: unknown;
  try {
    const text = await file.text();
    parsed = JSON.parse(text);
  } catch {
    interactionStore.notify(
      L(
        `导入失败：文件「${file.name}」不是合法的 JSON，请确认选择的是 .calcite.json 产线包`,
        `Import failed: "${file.name}" is not valid JSON. Please choose a valid .calcite.json pipeline bundle.`,
      ),
      "error",
    );
    return null;
  }

  const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
  const graphCandidate = obj && obj.graph && typeof obj.graph === "object" && !Array.isArray(obj.graph)
    ? (obj.graph as Record<string, unknown>)
    : obj;
  if (
    !graphCandidate ||
    !graphCandidate.nodes ||
    typeof graphCandidate.nodes !== "object" ||
    Array.isArray(graphCandidate.nodes)
  ) {
    interactionStore.notify(
      L(
        `导入失败：「${file.name}」缺少有效的产线结构定义（graph.nodes），请检查 .calcite.json 文件`,
        `Import failed: "${file.name}" is missing a valid pipeline structure (graph.nodes).`,
      ),
      "error",
    );
    return null;
  }

  try {
    const res = await transport.rpc<ImportGraphResult>("workspace.import_graph", {
      bundle: parsed,
    });
    await onRefresh();
    if (res?.graphId) {
      onGraphChange?.(res.graphId);
    }
    const importedName = res?.name || res?.graphId || file.name;
    const prefabCount = Number(
      res?.importedPrefabsCount ??
        res?.importedCustomPrefabs ??
        res?.importedPrefabs ??
        (Array.isArray(res?.importedPrefabIds) ? res.importedPrefabIds.length : 0),
    ) || 0;
    const strippedGrants = Number(res?.strippedMountGrants ?? 0) || 0;
    const warnings = Array.isArray(res?.warnings)
      ? res.warnings.filter((w): w is string => typeof w === "string" && w.trim().length > 0)
      : [];
    const hasSecurityWarning = strippedGrants > 0 || warnings.length > 0;
    const prefabSuffixZh = prefabCount > 0 ? `（含 ${prefabCount} 个自定义预制件）` : "";
    const prefabSuffixEn = prefabCount > 0 ? ` (${prefabCount} custom prefab${prefabCount === 1 ? "" : "s"})` : "";
    const warnSuffixZh = strippedGrants > 0
      ? `；安全提示：已自动移除 ${strippedGrants} 条外部目录挂载授权，如需访问本机目录请重新授权`
      : warnings.length > 0
        ? `；提示：${warnings.join("；")}`
        : "";
    const warnSuffixEn = strippedGrants > 0
      ? `. Security note: stripped ${strippedGrants} external mount grant(s) — re-authorize locally if needed.`
      : warnings.length > 0
        ? `. Note: ${warnings.join("; ")}`
        : "";

    interactionStore.notify(
      L(
        `已导入产线「${importedName}」${prefabSuffixZh}${warnSuffixZh}`,
        `Imported pipeline "${importedName}"${prefabSuffixEn}${warnSuffixEn}`,
      ),
      hasSecurityWarning ? "warn" : "success",
    );
    return res?.graphId ?? null;
  } catch (err) {
    interactionStore.notify(
      L(`导入产线失败：${(err as Error).message}`, `Failed to import pipeline: ${(err as Error).message}`),
      "error",
    );
    return null;
  }
}
