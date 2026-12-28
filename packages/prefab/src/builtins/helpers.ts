/**
 * @calcite/prefab —— 内置预制件共享构造辅助与原语兜底默认值。
 *
 * 包含深度冻结工具（原 `util.ts` 的 `deepFreeze`），确保内置件在运行期不可篡改。
 */
import type { NodeConfig, NodePrefabDef, NodePrimitive } from "@calcite/contract";

/** 深度冻结（内置预制件不可被任何调用方篡改）。 */
export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

export const PRIMITIVE_FALLBACK_DEFAULTS: Readonly<Record<NodePrimitive, NodeConfig>> =
  deepFreeze({
    source: base({
      label: "输入源",
      toolMode: "none",
      source: { active: true, supply: "infinite" },
    }),
    worker: base({ label: "工位", toolMode: "readwrite" }),
    judge: base({
      label: "裁判",
      toolMode: "readonly",
      outputContract: { mode: "verdict", toolName: "judge_decision" },
    }),
    script: base({
      label: "脚本",
      toolMode: "none",
      outputContract: { mode: "verdict" },
      script: { command: "npm test", testFramework: "npm_test", timeoutMs: 600_000 },
    }),
    gate: base({
      label: "人工闸门",
      toolMode: "none",
      outputContract: { mode: "verdict" },
      gate: { allowEditPayload: true, options: ["approve", "reject"] },
    }),
    sink: base({
      label: "产物输出",
      toolMode: "none",
      sink: { outputPath: "output.md", format: "markdown" },
    }),
    subgraph: base({
      label: "子图",
      toolMode: "none",
      subgraph: { targetGraphId: "", inputMap: {}, outputMap: {} },
    }),
  });

function base(partial: Partial<NodeConfig>): NodeConfig {
  return {
    label: "",
    persona: "",
    toolMode: "readwrite",
    tools: [],
    references: [],
    outputContract: { mode: "text" },
    joinPolicy: "AND",
    retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
    blackboardReads: [],
    blackboardWrites: [],
    workspaceIsolation: "shared",
    snapshotBeforeRun: false,
    ...partial,
  };
}

function deriveDefaultAiPrompt(
  id: string,
  description: string,
  canonical?: NodePrefabDef["canonical"],
): string {
  const parts = [canonical?.descriptionEn?.trim(), canonical?.usageHintEn?.trim()].filter(
    (s): s is string => Boolean(s && s.length > 0),
  );
  if (parts.length > 0) return parts.join(" ");
  return description.trim() || id;
}

function prefab(
  id: string,
  name: string,
  description: string,
  category: NodePrefabDef["category"],
  icon: string,
  primitive: NodePrimitive,
  defaults: Partial<NodeConfig>,
  canonical?: NodePrefabDef["canonical"],
  extra?: {
    annotation?: NodePrefabDef["annotation"];
    aiPrompt?: string;
    presentation?: NodePrefabDef["presentation"];
  },
): NodePrefabDef {
  const annotation: NonNullable<NodePrefabDef["annotation"]> = extra?.annotation ?? {
    summary: description,
    tags: [category, primitive],
  };
  const aiPrompt = extra?.aiPrompt?.trim() || deriveDefaultAiPrompt(id, description, canonical);
  return deepFreeze({
    id,
    name,
    description,
    annotation: deepFreeze(annotation),
    aiPrompt,
    ...(canonical !== undefined ? { canonical: deepFreeze(canonical) } : {}),
    ...(extra?.presentation !== undefined ? { presentation: deepFreeze(extra.presentation) } : {}),
    category,
    icon,
    primitive,
    version: 1,
    defaults: deepFreeze(defaults),
    builtin: true,
  });
}

function libraryPrefab(kind: "library" | "cabinet"): NodePrefabDef {
  const isCabinet = kind === "cabinet";
  const label = isCabinet ? "文件柜" : "知识库";
  const summary = isCabinet ? "在指定文件柜内查找工作文档与记忆" : "跨文件柜、独立文档与知识专著检索资料";
  const hint = isCabinet
    ? "Set overrides.knowledge.cabinetId to a vault cabinet ID. Optional query in, scoped references and snippets out."
    : "Search vault documents and knowledge books. Optional query in, references and snippets out.";
  return prefab(
    `builtin:knowledge-${kind}`, label, summary, "boundary", isCabinet ? "folder" : "book-open", "script",
    {
      label, nodeClass: "knowledge", toolMode: "none", tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: [{ id: "query", label: "查询（可选）", dataType: "text", role: "optional", optional: true }],
        outputs: [{ id: "context", label: "资料索引与摘要", dataType: "text", role: "normal" }],
      },
      script: { runtime: "system", command: "", timeoutMs: 15_000 },
      knowledge: { storeKind: kind, topK: 8 },
    },
    {
      nameEn: isCabinet ? "File Cabinet" : "Knowledge Library",
      descriptionEn: isCabinet ? "Browse one library cabinet" : "Browse documents and knowledge books",
      usageHintEn: hint,
    },
    {
      annotation: {
        summary,
        notes: isCabinet
          ? "先从节点属性选择文件柜。未提供查询时返回文件目录，查询时只返回柜内匹配片段与引用。"
          : "未提供查询时返回馆藏目录，查询时同时检索仓库文档和知识专著。",
        tags: ["知识图书馆", label],
      },
      aiPrompt: hint,
      presentation: { w: 300, h: 210 },
    },
  );
}

export { base, prefab, libraryPrefab };
