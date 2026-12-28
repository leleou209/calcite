/**
 * @calcite/prefab —— 知识图书馆、记忆库、目录与协作表预制件（6 个）。
 */
import type { NodePrefabDef } from "@calcite/contract";
import { prefab, libraryPrefab } from "./helpers.ts";

export const KNOWLEDGE_AND_DATA_PREFABS: readonly NodePrefabDef[] = [
  libraryPrefab("library"),
  libraryPrefab("cabinet"),
  prefab(
    "builtin:knowledge-rag",
    "知识检索 / RAG 库",
    "持久化知识检索容器：绑定工作区或挂载文档目录，按上游查询实时检索 Top-K 相关片段注入上下文",
    "boundary",
    "book-open",
    "script",
    {
      label: "RAG 知识检索",
      nodeClass: "knowledge",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: [{ id: "query", label: "检索问题（可选）", dataType: "text", role: "optional", optional: true }],
        outputs: [{ id: "context", label: "检索上下文", dataType: "text", role: "normal" }],
      },
      script: { runtime: "system", command: "", timeoutMs: 15_000 },
      knowledge: {
        storeKind: "rag",
        sourceDirs: ["docs"],
        topK: 5,
        retrievalMode: "keyword",
        allowWriteBack: false,
        entries: [],
      },
    },
    {
      nameEn: "RAG Knowledge",
      descriptionEn: "Persistent RAG store retrieving top-K snippets from bound doc directories",
      usageHintEn: "Input: query (optional); output: context. Configure overrides.knowledge={sourceDirs,topK,retrievalMode}.",
    },
  ),
  prefab(
    "builtin:knowledge-memory",
    "记忆仓库 / 错题本",
    "可累积、可回写的持久记忆与错题本容器：保存规则、历史教训与避坑清单，支持运行结果自动沉淀",
    "boundary",
    "book-open",
    "script",
    {
      label: "记忆仓库 / 错题本",
      nodeClass: "knowledge",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: [{ id: "feedback", label: "回写沉淀（可选）", dataType: "text", role: "optional", optional: true }],
        outputs: [{ id: "memory", label: "记忆 / 避坑清单", dataType: "text", role: "normal" }],
      },
      script: { runtime: "system", command: "", timeoutMs: 10_000 },
      knowledge: {
        storeKind: "mistake_book",
        storagePath: ".calcite/knowledge/mistake-book.json",
        topK: 10,
        retrievalMode: "all",
        allowWriteBack: true,
        entries: [],
      },
    },
    {
      nameEn: "Memory / Mistake Book",
      descriptionEn: "Writable persistent memory and mistake book injecting rules and lessons learned",
      usageHintEn: "Input: feedback (optional write-back); output: memory. Set overrides.knowledge.entries or storagePath.",
    },
  ),
  prefab(
    "builtin:knowledge-dir",
    "环境文件目录容器",
    "挂载并索引工作区或外部环境目录结构与关键文件摘要，作为显式上下文节点连入任意下游",
    "boundary",
    "folder",
    "script",
    {
      label: "环境文件目录",
      nodeClass: "knowledge",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: [],
        outputs: [{ id: "files", label: "目录索引与摘要", dataType: "text", role: "normal" }],
      },
      script: { runtime: "system", command: "", timeoutMs: 15_000 },
      knowledge: {
        storeKind: "workspace_dir",
        sourceDirs: ["."],
        topK: 30,
        retrievalMode: "all",
        allowWriteBack: false,
        entries: [],
      },
    },
    {
      nameEn: "Workspace Dir Index",
      descriptionEn: "Indexes workspace or mounted directory structure and key file summaries",
      usageHintEn: "Output: files (text). Configure overrides.knowledge.sourceDirs[] and topK.",
    },
  ),
  prefab(
    "builtin:collab-table",
    "协同数据表",
    "共享结构化工作板与轻量数据表（读写工作区 .calcite/tables、CSV 与 JSONL，无需写 SQL）",
    "boundary",
    "table",
    "source",
    {
      label: "协同数据表",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      source: {
        active: true,
        mode: "text",
        defaultContent: "table://project-collab-board",
      },
      ports: {
        inputs: [],
        outputs: [{ id: "rows", label: "表数据", dataType: "json" }],
      },
    },
    {
      nameEn: "Collaborative Table",
      descriptionEn: "Shared structured table and collaborative workspace board backed by workspace JSON/CSV/JSONL files without raw SQL.",
      usageHintEn: "Point defaultContent to table://<tableId> or edit visually via the topbar Collab Table panel.",
    },
    {
      annotation: {
        summary: "人机与多 Agent 共享的结构化协同数据表（支持状态跟踪、产物链接与 CSV/JSONL 导入导出）",
        notes: "替代重型 SQL 控制台，适合管理任务清单、素材元数据、多 Agent 验收批注与结构化交付物。",
        tags: ["协作", "结构化表格", "数据板"],
      },
      aiPrompt:
        "Use builtin:collab-table to feed shared structured board rows (JSON/CSV/JSONL) into workflow nodes without writing SQL.",
    },
  ),
];
