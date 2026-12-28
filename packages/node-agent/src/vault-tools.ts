/**
 * @calcite/node-agent —— 全局 Obsidian 式记忆知识仓库渐进披露 AI 工具集。
 *
 * 四级渐进披露：
 * - L0（System Prompt 极短指引）：GLOBAL_VAULT_SIGNPOST（绝不预先灌入任何文件正文）
 * - L1（目录树）：vault_tree
 * - L2（跨库检索 & 大纲/双链）：vault_search / vault_outline
 * - L3（按需读全文/切片）：vault_read
 * - 动态演进（免人工批阅，自动留痕快照）：vault_write / vault_append / vault_kv_set
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  resolveEffectiveToolAiPrompt,
  type ToolMetadataOverride,
  type VaultFileFormat,
  type VaultFileTier,
  type VaultPort,
} from "@calcite/contract";

/**
 * L0 极短仓库指引（< 180 字，严守渐进披露，不向初始上下文注入任何正文）。
 */
export const GLOBAL_VAULT_SIGNPOST =
  "## 全局记忆与知识仓库（Vault · md/csv/txt/kv）\n" +
  "跨会话、内容不限的 Obsidian 式仓库：先用 `vault_tree` / `vault_search` 定位，`vault_outline` 看大纲与反链，`vault_read` 按需读；新记忆、方法、台账或键值用 `vault_write` / `vault_append` / `vault_kv_set` 免审批直写（支持 `[[双链]]` 与 `#标签`）。";

export interface VaultToolsContext {
  vault: VaultPort;
  agentLabel?: string;
  readOnly?: boolean;
  /**
   * 治理回合辖区文件柜写围栏：提供时只允许向这些挂载文件柜目录内写入/追加/写键值，
   * 其余目录（未挂载文件柜、全局知识等）严格只读；不提供时按常规只读/读写处理。
   */
  writableFolders?: readonly string[];
  globalToolOverrides?: Record<string, ToolMetadataOverride>;
  nodeToolOverrides?: Record<string, string>;
}

function normalizeVaultWritePath(raw: string): string {
  const normalized = raw.replace(/\\/g, "/").trim();
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || /[\u0000-\u001f]/.test(normalized)) {
    throw new Error(`无效的知识仓库路径：${raw}`);
  }
  const segments = normalized.split("/").filter((s) => s.length > 0);
  if (!segments.length || segments.some((s) => s === "." || s === "..")) {
    throw new Error(`知识仓库路径不能包含相对跳转段：${raw}`);
  }
  return segments.join("/");
}

export function assertWritableCabinetPath(rawPath: string, writableFolders: readonly string[] | undefined): string {
  const normalized = normalizeVaultWritePath(rawPath);
  if (writableFolders === undefined) return normalized;
  const cleanFolders = writableFolders
    .map((f) => f.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
  const allowed = cleanFolders.some((folder) => normalized.startsWith(`${folder}/`));
  if (!allowed) {
    throw new Error(
      `路径「${rawPath}」不在本节点已挂载的可写辖区文件柜内` +
      (cleanFolders.length ? `（可写目录：${cleanFolders.join("、")}）` : "（当前未挂载可写文件柜）") +
      "；未挂载目录与全局知识保持只读。",
    );
  }
  return normalized;
}

function jsonToolResult(payload: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

const FormatSchema = Type.Union([
  Type.Literal("md"),
  Type.Literal("csv"),
  Type.Literal("txt"),
  Type.Literal("kv"),
]);

const TierSchema = Type.Union([
  Type.Literal("core"),
  Type.Literal("active"),
  Type.Literal("draft"),
]);

export function buildVaultTools(ctx: VaultToolsContext): ToolDefinition[] {
  const promptFor = (toolId: string, fallback: string): string =>
    resolveEffectiveToolAiPrompt({
      toolKey: toolId,
      defaultPrompt: fallback,
      ...(ctx.globalToolOverrides ? { globalOverrides: ctx.globalToolOverrides } : {}),
      ...(ctx.nodeToolOverrides ? { nodeOverrides: ctx.nodeToolOverrides } : {}),
    });

  const tools: ToolDefinition[] = [
    defineTool({
      name: "vault_tree",
      label: "仓库目录树",
      description: promptFor(
        "vault_tree",
        "Level-1 browse the Global Memory & Knowledge Vault folder tree (md, csv, txt, kv files with titles, tags, and hit counts, without full contents).",
      ),
      parameters: Type.Object({
        folder: Type.Optional(Type.String({ description: "Optional subfolder filter (e.g. '记忆与偏好')" })),
        format: Type.Optional(FormatSchema),
        tier: Type.Optional(TierSchema),
        tag: Type.Optional(Type.String({ description: "Optional tag filter (without #)" })),
        query: Type.Optional(Type.String({ description: "Optional filename/title/summary filter" })),
      }),
      async execute(_toolCallId, params) {
        const res = ctx.vault.listTree({
          ...(params.folder ? { folder: params.folder } : {}),
          ...(params.format ? { format: params.format as VaultFileFormat } : {}),
          ...(params.tier ? { tier: params.tier as VaultFileTier } : {}),
          ...(params.tag ? { tag: params.tag } : {}),
          ...(params.query ? { query: params.query } : {}),
        });
        return jsonToolResult({
          ok: true,
          level: 1,
          totalFiles: res.totalFiles,
          formatCounts: res.formatCounts,
          folders: res.folders,
          cabinets: res.cabinets ?? [],
          allTags: res.allTags.slice(0, 25),
          files: res.files.map((f) => ({
            path: f.path,
            ...(f.fileId ? { ref: `fileId://${f.fileId}` } : {}),
            revision: f.revision,
            format: f.format,
            tier: f.tier,
            title: f.title,
            summary: f.summary,
            tags: f.tags,
            hits: f.hits,
            backlinks: f.backlinkCount,
          })),
        });
      },
    }),

    defineTool({
      name: "vault_search",
      label: "检索记忆仓库",
      description: promptFor(
        "vault_search",
        "Level-2 search across all md, csv, txt, and kv files in the Global Vault. Returns compact snippets and paths.",
      ),
      parameters: Type.Object({
        query: Type.String({ description: "Search keywords across filenames, content, tags, or KV keys" }),
        folder: Type.Optional(Type.String()),
        format: Type.Optional(FormatSchema),
        tag: Type.Optional(Type.String()),
        limit: Type.Optional(Type.Number()),
      }),
      async execute(_toolCallId, params) {
        const hits = ctx.vault.search(params.query, {
          ...(params.folder ? { folder: params.folder } : {}),
          ...(params.format ? { format: params.format as VaultFileFormat } : {}),
          ...(params.tag ? { tag: params.tag } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        });
        return jsonToolResult({ ok: true, level: 2, count: hits.length, hits });
      },
    }),

    defineTool({
      name: "vault_outline",
      label: "查看文件大纲与双链",
      description: promptFor(
        "vault_outline",
        "Level-2 inspect a Vault file's structure (Markdown headings + [[wikilinks]] + backlinks, CSV columns, KV keys, or TXT preview).",
      ),
      parameters: Type.Object({
        path: Type.String({ description: "Relative file path in the Vault (e.g. '记忆/开发习惯.md')" }),
      }),
      async execute(_toolCallId, params) {
        const res = ctx.vault.outline(params.path);
        if (!res) return jsonToolResult({ ok: false, error: `vault_not_found: ${params.path}` });
        return jsonToolResult({ ok: true, level: 2, ...res });
      },
    }),

    defineTool({
      name: "vault_read",
      label: "读取仓库文件",
      description: promptFor(
        "vault_read",
        "Level-3 read a Vault file (md/csv/txt/kv). Supports optional section heading, line range, or KV key list.",
      ),
      parameters: Type.Object({
        path: Type.String({ description: "Vault path or fileId://<id>" }),
        revision: Type.Optional(Type.Integer({ minimum: 1, description: "Read this exact retained version" })),
        section: Type.Optional(Type.String({ description: "For .md: read only the matching heading section" })),
        startLine: Type.Optional(Type.Number({ description: "Optional 1-based start line" })),
        endLine: Type.Optional(Type.Number({ description: "Optional 1-based end line" })),
        keys: Type.Optional(Type.Array(Type.String(), { description: "For .kv.json: read only these keys" })),
      }),
      async execute(_toolCallId, params) {
        const res = ctx.vault.read(params.path, {
          ...(params.revision !== undefined ? { revision: params.revision } : {}),
          ...(params.section ? { section: params.section } : {}),
          ...(params.startLine !== undefined ? { startLine: params.startLine } : {}),
          ...(params.endLine !== undefined ? { endLine: params.endLine } : {}),
          ...(params.keys ? { keys: params.keys } : {}),
          recordHit: true,
        });
        if (!res) return jsonToolResult({ ok: false, error: `vault_not_found: ${params.path}` });
        return jsonToolResult({ ok: true, level: 3, ...res });
      },
    }),
  ];

  if (!ctx.readOnly) {
    tools.push(
      defineTool({
        name: "vault_write",
        label: "写入记忆文件",
        description: promptFor(
          "vault_write",
          "Create or overwrite a global memory/method/manual file (md, csv, txt, or kv) in the Vault with zero approval. Automatically saves a revision snapshot.",
        ),
        parameters: Type.Object({
          path: Type.String({ description: "Relative path (e.g. '全局记忆/沟通偏好.md' or '配置/常用路径.kv.json')" }),
          content: Type.String({ description: "Full file content (Markdown, CSV, plain text, or KV JSON)" }),
          format: Type.Optional(FormatSchema),
          tier: Type.Optional(TierSchema),
          summary: Type.Optional(Type.String({ description: "Short note describing what changed" })),
        }),
        async execute(_toolCallId, params) {
          const safePath = assertWritableCabinetPath(params.path, ctx.writableFolders);
          const res = ctx.vault.write({
            path: safePath,
            content: params.content,
            ...(params.format ? { format: params.format as VaultFileFormat } : {}),
            ...(params.tier ? { tier: params.tier as VaultFileTier } : {}),
            ...(params.summary ? { summary: params.summary } : {}),
            ...(ctx.agentLabel ? { updatedBy: ctx.agentLabel } : {}),
          });
          return jsonToolResult({ ok: true, ...res });
        },
      }),

      defineTool({
        name: "vault_append",
        label: "追加记忆或记录行",
        description: promptFor(
          "vault_append",
          "Append a memory note (optionally under a Markdown ## section), text line, or CSV row to an existing or new Vault file.",
        ),
        parameters: Type.Object({
          path: Type.String({ description: "Relative path in the Vault" }),
          text: Type.Optional(Type.String({ description: "Markdown/text block to append" })),
          section: Type.Optional(Type.String({ description: "For .md: append under this heading (creates heading if missing)" })),
          csvRow: Type.Optional(Type.Array(Type.String(), { description: "For .csv: structured row cells to append" })),
        }),
        async execute(_toolCallId, params) {
          const safePath = assertWritableCabinetPath(params.path, ctx.writableFolders);
          const res = ctx.vault.append({
            path: safePath,
            ...(params.text !== undefined ? { text: params.text } : {}),
            ...(params.section ? { section: params.section } : {}),
            ...(params.csvRow ? { csvRow: params.csvRow } : {}),
            ...(ctx.agentLabel ? { updatedBy: ctx.agentLabel } : {}),
          });
          return jsonToolResult({ ok: true, ...res });
        },
      }),

      defineTool({
        name: "vault_kv_set",
        label: "读写全局键值（KV）",
        description: promptFor(
          "vault_kv_set",
          "Atomically set, update, or delete (value=null) key-value entries inside a Vault .kv.json file.",
        ),
        parameters: Type.Object({
          path: Type.String({ description: "Relative .kv.json path (e.g. '配置/全局参数.kv.json')" }),
          entries: Type.Record(Type.String(), Type.Unknown(), {
            description: "Map of key -> value (primitive, {value, note, tags}, or null to delete)",
          }),
          description: Type.Optional(Type.String({ description: "Optional description of this KV store" })),
        }),
        async execute(_toolCallId, params) {
          const safePath = assertWritableCabinetPath(params.path, ctx.writableFolders);
          const res = ctx.vault.kvSet({
            path: safePath,
            entries: params.entries as Record<string, never>,
            ...(params.description !== undefined ? { description: params.description } : {}),
            ...(ctx.agentLabel ? { updatedBy: ctx.agentLabel } : {}),
          });
          return jsonToolResult({ ok: true, meta: res.meta, created: res.created, totalKeys: Object.keys(res.kv.entries).length });
        },
      }),
    );
  }

  return tools;
}
