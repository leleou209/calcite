/**
 * @calcite/copilot —— 扩展生态工具组（记忆仓库 Vault / 操机技能书 KB / 协同数据表 / 应用专员 / CLI 工具套件）。
 *
 * 从 tools.ts 拆分而来（U06 · AG-06）。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type {
  KnowledgeEntryKind,
  VaultFileFormat,
  VaultFileTier,
} from "@calcite/contract";
import {
  errorResult,
  READONLY_BLOCK_MESSAGE,
  textResult,
  type AssistantPermissionTier,
  type AssistantToolDeps,
} from "./tool-helpers.ts";

export function buildCliAndAppExtraTools(
  deps: AssistantToolDeps,
  permissionTier: AssistantPermissionTier,
): ToolDefinition[] {
  const extraTools: ToolDefinition[] = [];

  const vault = deps.inspect?.vault;
  if (vault) {
    const VaultFormatSchema = Type.Union([
      Type.Literal("md"),
      Type.Literal("csv"),
      Type.Literal("txt"),
      Type.Literal("kv"),
    ]);
    const VaultTierSchema = Type.Union([
      Type.Literal("core"),
      Type.Literal("active"),
      Type.Literal("draft"),
    ]);
    extraTools.push(
      defineTool({
        name: "vault_tree",
        label: "仓库目录树",
        description: "Browse Global Vault L1 folder tree (md/csv/txt/kv).",
        parameters: Type.Object({
          folder: Type.Optional(Type.String()),
          format: Type.Optional(VaultFormatSchema),
          tier: Type.Optional(VaultTierSchema),
          tag: Type.Optional(Type.String()),
          query: Type.Optional(Type.String()),
        }),
        async execute(_id, params) {
          const hasFilter = Boolean(
            params.folder || params.format || params.tier || params.tag || params.query,
          );
          const res = vault.listTree({
            ...(params.folder ? { folder: params.folder } : {}),
            ...(params.format ? { format: params.format as VaultFileFormat } : {}),
            ...(params.tier ? { tier: params.tier as VaultFileTier } : {}),
            ...(params.tag ? { tag: params.tag } : {}),
            ...(params.query ? { query: params.query } : {}),
          });
          const matchedFormatCounts: Record<VaultFileFormat, number> = { md: 0, csv: 0, txt: 0, kv: 0 };
          for (const f of res.files ?? []) {
            const fmt = (f as { format?: VaultFileFormat }).format;
            if (fmt && fmt in matchedFormatCounts) matchedFormatCounts[fmt] += 1;
          }
          return textResult({
            ok: true,
            level: 1,
            totalFiles: res.totalFiles,
            matchedFiles: res.files.length,
            formatCounts: hasFilter ? matchedFormatCounts : res.formatCounts,
            ...(hasFilter ? { allFormatCounts: res.formatCounts } : {}),
            folders: res.folders,
            allTags: res.allTags.slice(0, 25),
            files: res.files,
          });
        },
      }),
      defineTool({
        name: "vault_search",
        label: "检索记忆仓库",
        description: "Search Global Vault (L2 snippets and paths).",
        parameters: Type.Object({
          query: Type.String(),
          folder: Type.Optional(Type.String()),
          format: Type.Optional(VaultFormatSchema),
          tier: Type.Optional(VaultTierSchema),
          tag: Type.Optional(Type.String()),
          limit: Type.Optional(Type.Number()),
        }),
        async execute(_id, params) {
          const hits = vault.search(params.query, {
            ...(params.folder ? { folder: params.folder } : {}),
            ...(params.format ? { format: params.format as VaultFileFormat } : {}),
            ...(params.tier ? { tier: params.tier as VaultFileTier } : {}),
            ...(params.tag ? { tag: params.tag } : {}),
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
          });
          return textResult({ ok: true, level: 2, count: hits.length, hits });
        },
      }),
      defineTool({
        name: "vault_outline",
        label: "文件大纲与双链",
        description: "Inspect Vault file headings, wikilinks, backlinks, or KV/CSV headers (L2).",
        parameters: Type.Object({ path: Type.String() }),
        async execute(_id, params) {
          const res = vault.outline(params.path);
          return res ? textResult({ ok: true, level: 2, ...res }) : errorResult(`未找到仓库文件：${params.path}`);
        },
      }),
      defineTool({
        name: "vault_read",
        label: "读取记忆文件",
        description: "Read Vault file content/section/lines/KV keys (L3).",
        parameters: Type.Object({
          path: Type.String(),
          section: Type.Optional(Type.String()),
          startLine: Type.Optional(Type.Number()),
          endLine: Type.Optional(Type.Number()),
          keys: Type.Optional(Type.Array(Type.String())),
        }),
        async execute(_id, params) {
          const res = vault.read(params.path, {
            ...(params.section ? { section: params.section } : {}),
            ...(params.startLine !== undefined ? { startLine: params.startLine } : {}),
            ...(params.endLine !== undefined ? { endLine: params.endLine } : {}),
            ...(params.keys ? { keys: params.keys } : {}),
            recordHit: true,
          });
          return res ? textResult({ ok: true, level: 3, ...res }) : errorResult(`未找到仓库文件：${params.path}`);
        },
      }),
    );
    if (permissionTier !== "readonly") {
      extraTools.push(
        defineTool({
          name: "vault_write",
          label: "写入全局记忆",
          description: "Create or overwrite a Global Vault file (md/csv/txt/kv).",
          parameters: Type.Object({
            path: Type.String(),
            content: Type.String(),
            format: Type.Optional(VaultFormatSchema),
            tier: Type.Optional(VaultTierSchema),
            summary: Type.Optional(Type.String()),
          }),
          async execute(_id, params) {
            return textResult({
              ok: true,
              ...vault.write({
                path: params.path,
                content: params.content,
                ...(params.format ? { format: params.format as VaultFileFormat } : {}),
                ...(params.tier ? { tier: params.tier as VaultFileTier } : {}),
                ...(params.summary ? { summary: params.summary } : {}),
                updatedBy: "AI 助手",
              }),
            });
          },
        }),
        defineTool({
          name: "vault_append",
          label: "追加记忆/数据行",
          description: "Append text, section note, or CSV row to a Global Vault file.",
          parameters: Type.Object({
            path: Type.String(),
            text: Type.Optional(Type.String()),
            section: Type.Optional(Type.String()),
            csvRow: Type.Optional(Type.Array(Type.String())),
          }),
          async execute(_id, params) {
            return textResult({
              ok: true,
              ...vault.append({
                path: params.path,
                ...(params.text !== undefined ? { text: params.text } : {}),
                ...(params.section ? { section: params.section } : {}),
                ...(params.csvRow ? { csvRow: params.csvRow } : {}),
                updatedBy: "AI 助手",
              }),
            });
          },
        }),
        defineTool({
          name: "vault_kv_set",
          label: "读写全局键值",
          description: "Atomically set or delete (null) entries in a Vault .kv.json file.",
          parameters: Type.Object({
            path: Type.String(),
            entries: Type.Record(Type.String(), Type.Unknown()),
            description: Type.Optional(Type.String()),
          }),
          async execute(_id, params) {
            const res = vault.kvSet({
              path: params.path,
              entries: params.entries as Record<string, never>,
              ...(params.description !== undefined ? { description: params.description } : {}),
              updatedBy: "AI 助手",
            });
            return textResult({
              ok: true,
              meta: res.meta,
              created: res.created,
              totalKeys: Object.keys(res.kv.entries).length,
            });
          },
        }),
      );
    }
  }

  const kb = deps.inspect?.knowledgeLibrary;
  if (kb) {
    extraTools.push(
      defineTool({
        name: "kb_catalog",
        label: "操机技能书目录",
        description: "List Global Knowledge Library books (L1 catalog).",
        parameters: Type.Object({
          domain: Type.Optional(Type.String()),
          appProcess: Type.Optional(Type.String()),
          query: Type.Optional(Type.String()),
        }),
        async execute(_id, params) {
          return textResult({
            ok: true,
            books: kb.listCatalog({
              ...(params.domain ? { domain: params.domain } : {}),
              ...(params.appProcess ? { appProcess: params.appProcess } : {}),
              ...(params.query ? { query: params.query } : {}),
            }),
          });
        },
      }),
      defineTool({
        name: "kb_open_book",
        label: "翻看技能书目录",
        description: "Read a Knowledge Library book's L2 TOC (anchors/recipes/rules).",
        parameters: Type.Object({
          bookId: Type.String(),
          kind: Type.Optional(Type.Union([Type.Literal("anchor"), Type.Literal("recipe"), Type.Literal("rule")])),
        }),
        async execute(_id, params) {
          const toc = kb.openBook(params.bookId, params.kind ? { kind: params.kind as KnowledgeEntryKind } : undefined);
          return toc ? textResult({ ok: true, ...toc }) : errorResult(`技能书不存在：${params.bookId}`);
        },
      }),
      defineTool({
        name: "kb_search",
        label: "检索操机技能书",
        description: "Search across Knowledge Library anchors, recipes, and rules.",
        parameters: Type.Object({
          query: Type.String(),
          bookId: Type.Optional(Type.String()),
          limit: Type.Optional(Type.Number()),
        }),
        async execute(_id, params) {
          return textResult({
            ok: true,
            hits: kb.search(params.query, {
              ...(params.bookId ? { bookId: params.bookId } : {}),
              ...(params.limit !== undefined ? { limit: params.limit } : {}),
            }),
          });
        },
      }),
      defineTool({
        name: "kb_read_entry",
        label: "读取技能书条目",
        description: "Read full details of specific Knowledge Library entries by idsOrKeys.",
        parameters: Type.Object({
          bookId: Type.String(),
          idsOrKeys: Type.Array(Type.String(), { minItems: 1 }),
        }),
        async execute(_id, params) {
          const res = kb.readEntries(params.bookId, params.idsOrKeys);
          return res ? textResult({ ok: true, ...res }) : errorResult(`技能书不存在：${params.bookId}`);
        },
      }),
    );
    if (permissionTier !== "readonly") {
      extraTools.push(
        defineTool({
          name: "kb_record",
          label: "记录操机技能",
          description: "Create or update a Knowledge Library book, anchor, recipe, or rule.",
          parameters: Type.Object({
            kind: Type.Union([Type.Literal("book"), Type.Literal("anchor"), Type.Literal("recipe"), Type.Literal("rule")]),
            bookId: Type.String(),
            title: Type.String(),
            key: Type.Optional(Type.String()),
            appProcess: Type.Optional(Type.String()),
            summary: Type.Optional(Type.String()),
            content: Type.Optional(Type.String()),
            avoidRule: Type.Optional(Type.String()),
            rx: Type.Optional(Type.Number()),
            ry: Type.Optional(Type.Number()),
            uiName: Type.Optional(Type.String()),
            uiRole: Type.Optional(Type.String()),
            automationId: Type.Optional(Type.String()),
            goal: Type.Optional(Type.String()),
            steps: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
          }),
          async execute(_id, params) {
            if (params.kind === "book") {
              return textResult({
                ok: true,
                book: kb.upsertBook({
                  bookId: params.bookId,
                  title: params.title,
                  ...(params.appProcess ? { appProcess: params.appProcess } : {}),
                  ...(params.summary ? { summary: params.summary } : {}),
                }),
              });
            }
            return textResult({
              ok: true,
              ...kb.upsertEntry({ ...(params as Record<string, unknown>), updatedBy: "AI 助手" } as never),
            });
          },
        }),
      );
    }
  }

  const collabTable = deps.inspect?.collabTable;
  if (collabTable) {
    extraTools.push(
      defineTool({
        name: "collab_table_list",
        label: "列出项目协同表",
        description: "List workspace collaborative tables.",
        parameters: Type.Object({}),
        async execute() {
          return textResult({ ok: true, tables: collabTable.list() });
        },
      }),
      defineTool({
        name: "collab_table_read",
        label: "读取项目协同表",
        description: "Read columns and rows of a collaborative table.",
        parameters: Type.Object({ tableId: Type.String() }),
        async execute(_id, params) {
          try {
            return textResult({ ok: true, table: collabTable.get(params.tableId) });
          } catch (err) {
            return errorResult((err as Error).message);
          }
        },
      }),
    );
    if (permissionTier !== "readonly") {
      if (collabTable.create) {
        const createTable = collabTable.create;
        extraTools.push(
          defineTool({
            name: "collab_table_create",
            label: "新建项目协同表",
            description: "Create a structured collaborative table (columns optional).",
            parameters: Type.Object({
              id: Type.Optional(Type.String()),
              name: Type.String(),
              description: Type.Optional(Type.String()),
              columns: Type.Optional(
                Type.Array(
                  Type.Object({
                    id: Type.Optional(Type.String()),
                    name: Type.String(),
                    type: Type.Optional(
                      Type.Union([
                        Type.Literal("text"),
                        Type.Literal("status"),
                        Type.Literal("tag"),
                        Type.Literal("owner"),
                        Type.Literal("number"),
                        Type.Literal("link"),
                        Type.Literal("check"),
                      ]),
                    ),
                    options: Type.Optional(Type.Array(Type.String())),
                  }),
                ),
              ),
            }),
            async execute(_id, params) {
              try {
                const table = await createTable({
                  ...(typeof params.id === "string" && params.id.trim() ? { id: params.id.trim() } : {}),
                  name: params.name,
                  ...(typeof params.description === "string" ? { description: params.description } : {}),
                  ...(Array.isArray(params.columns) ? { columns: params.columns } : {}),
                });
                return textResult({ ok: true, table });
              } catch (err) {
                return errorResult((err as Error).message);
              }
            },
          }),
        );
      }
      extraTools.push(
        defineTool({
          name: "collab_table_upsert_row",
          label: "写入协同表记录行",
          description: "Insert or update a row in a collaborative table.",
          parameters: Type.Object({
            tableId: Type.String(),
            rowId: Type.Optional(Type.String()),
            cells: Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()])),
          }),
          async execute(_id, params) {
            try {
              const row = await collabTable.upsertRow({
                tableId: params.tableId,
                ...(params.rowId ? { rowId: params.rowId } : {}),
                cells: params.cells,
                updatedBy: "AI 助手",
              });
              return textResult({
                ok: true,
                row,
              });
            } catch (err) {
              return errorResult((err as Error).message);
            }
          },
        }),
      );
    }
  }

  const appSpecialists = deps.inspect?.appSpecialists;
  if (appSpecialists) {
    extraTools.push(
      defineTool({
        name: "app_specialist_list",
        label: "查看可用应用专员",
        description: "List registered desktop app specialists, status, queues, and safety bounds.",
        parameters: Type.Object({}),
        async execute() {
          const specialists = appSpecialists.listSnapshots().map((s) => ({
            appId: s.profile.appId,
            displayName: s.profile.displayName,
            state: s.state,
            enabled: s.profile.enabled,
            backend: s.profile.backend,
            preferredChannel: s.profile.preferredChannel,
            queuedCount: s.queuedTickets.length,
            safetyMode: s.profile.safetyPolicy.mode,
            allowedTargets: s.profile.safetyPolicy.allowedTargets,
            forbiddenActions: s.profile.safetyPolicy.forbiddenActions,
            ...(s.lastStateSummary ? { lastStateSummary: s.lastStateSummary } : {}),
          }));
          return textResult({ ok: true, specialists });
        },
      }),
      defineTool({
        name: "app_specialist_dispatch",
        label: "向应用专员派发工单",
        description: "Dispatch a task ticket to a desktop app specialist (pass confirmed=true after user consent if needs_confirmation).",
        parameters: Type.Object({
          appId: Type.String(),
          task: Type.String(),
          mode: Type.Optional(Type.Union([Type.Literal("read"), Type.Literal("write")])),
          targetHint: Type.Optional(Type.String()),
          priority: Type.Optional(Type.Union([Type.Literal("high"), Type.Literal("normal"), Type.Literal("low")])),
          confirmed: Type.Optional(Type.Boolean()),
        }),
        async execute(_id, params, signal) {
          try {
            const effectiveMode = permissionTier === "readonly" ? "read" : (params.mode ?? "read");
            const ticket = await appSpecialists.dispatch(
              {
                appId: params.appId,
                callerId: "assistant",
                task: params.task,
                mode: effectiveMode,
                priority: params.priority ?? "normal",
                ...(params.targetHint ? { targetHint: params.targetHint } : {}),
                confirmed: Boolean(params.confirmed),
              },
              signal,
            );
            return textResult({ ok: true, ticket });
          } catch (err) {
            return errorResult((err as Error).message);
          }
        },
      }),
      defineTool({
        name: "app_specialist_status",
        label: "查询应用专员队列与历史",
        description: "Inspect a desktop app specialist's active/queued/recent tickets.",
        parameters: Type.Object({ appId: Type.String() }),
        async execute(_id, params) {
          const snap = appSpecialists.getSnapshot(params.appId);
          if (!snap) return errorResult(`未找到专员：${params.appId}`);
          return textResult({
            ok: true,
            appId: snap.profile.appId,
            displayName: snap.profile.displayName,
            state: snap.state,
            activeTicket: snap.activeTicket ?? null,
            queuedTickets: snap.queuedTickets,
            recentTickets: snap.recentTickets.slice(0, 8),
            stats: snap.stats,
          });
        },
      }),
    );
  }

  const manageCliToolKitPort = deps.inspect?.manageCliToolKit;
  if (manageCliToolKitPort) {
    extraTools.push(
      defineTool({
        name: "manage_cli_tool_kit",
        label: "管理应用 CLI 工具套件",
        description: "Manage concurrent CLI tool kits: list/probe (read-only), upsert/test/toggle/remove.",
        parameters: Type.Object({
          action: Type.Union([
            Type.Literal("list"),
            Type.Literal("probe"),
            Type.Literal("upsert"),
            Type.Literal("test"),
            Type.Literal("toggle"),
            Type.Literal("remove"),
          ]),
          id: Type.Optional(Type.String()),
          enabled: Type.Optional(Type.Boolean()),
          timeoutMs: Type.Optional(Type.Number()),
          kit: Type.Optional(
            Type.Object({
              id: Type.Optional(Type.String()),
              name: Type.Optional(Type.String()),
              category: Type.Optional(Type.String()),
              command: Type.Optional(Type.String()),
              baseArgs: Type.Optional(Type.Array(Type.String())),
              cwd: Type.Optional(Type.String()),
              appPath: Type.Optional(Type.String()),
              description: Type.Optional(Type.String()),
              humanNote: Type.Optional(Type.String()),
              skillPrompt: Type.Optional(Type.String()),
              jsonFlag: Type.Optional(Type.String()),
              timeoutMs: Type.Optional(Type.Number()),
              forbiddenArgs: Type.Optional(Type.Array(Type.String())),
              allowFreeArgs: Type.Optional(Type.Boolean()),
              source: Type.Optional(
                Type.Union([Type.Literal("manual"), Type.Literal("assistant"), Type.Literal("cli-anything")]),
              ),
              enabled: Type.Optional(Type.Boolean()),
              commands: Type.Optional(
                Type.Array(
                  Type.Object({
                    name: Type.String(),
                    description: Type.Optional(Type.String()),
                    subcommandArgs: Type.Optional(Type.Array(Type.String())),
                    usage: Type.Optional(Type.String()),
                    readOnly: Type.Optional(Type.Boolean()),
                  }),
                ),
              ),
            }),
          ),
        }),
        async execute(_id, params) {
          const isReadOnlyAction = params.action === "list" || params.action === "probe";
          if (!isReadOnlyAction && permissionTier === "readonly") {
            return errorResult(READONLY_BLOCK_MESSAGE);
          }
          try {
            const res = await manageCliToolKitPort({
              action: params.action,
              ...(typeof params.id === "string" ? { id: params.id } : {}),
              ...(typeof params.enabled === "boolean" ? { enabled: params.enabled } : {}),
              ...(typeof params.timeoutMs === "number" ? { timeoutMs: params.timeoutMs } : {}),
              ...(params.kit ? { kit: params.kit as Record<string, unknown> } : {}),
            });
            return textResult(res);
          } catch (err) {
            return errorResult((err as Error).message);
          }
        },
      }),
    );
  }

  const webSearchPort = deps.inspect?.webSearch;
  if (webSearchPort) {
    extraTools.push(
      defineTool({
        name: "web_search",
        label: "联网搜索",
        description: "Search the web via configured Web Search API (read-only).",
        parameters: Type.Object({
          query: Type.String(),
          max_results: Type.Optional(Type.Number()),
          search_depth: Type.Optional(Type.Union([Type.Literal("basic"), Type.Literal("advanced")])),
          topic: Type.Optional(Type.Union([Type.Literal("general"), Type.Literal("news")])),
          include_answer: Type.Optional(Type.Boolean()),
          include_raw_content: Type.Optional(Type.Boolean()),
          include_domains: Type.Optional(Type.Array(Type.String())),
          exclude_domains: Type.Optional(Type.Array(Type.String())),
          time_range: Type.Optional(
            Type.Union([Type.Literal("day"), Type.Literal("week"), Type.Literal("month"), Type.Literal("year")]),
          ),
        }),
        async execute(_id, params) {
          try {
            const markdown = await webSearchPort({
              query: params.query,
              ...(params.max_results !== undefined ? { max_results: params.max_results } : {}),
              ...(params.search_depth !== undefined ? { search_depth: params.search_depth } : {}),
              ...(params.topic !== undefined ? { topic: params.topic } : {}),
              ...(params.include_answer !== undefined ? { include_answer: params.include_answer } : {}),
              ...(params.include_raw_content !== undefined ? { include_raw_content: params.include_raw_content } : {}),
              ...(params.include_domains !== undefined ? { include_domains: params.include_domains } : {}),
              ...(params.exclude_domains !== undefined ? { exclude_domains: params.exclude_domains } : {}),
              ...(params.time_range !== undefined ? { time_range: params.time_range } : {}),
            });
            return { content: [{ type: "text", text: markdown }], details: {} };
          } catch (err) {
            return errorResult((err as Error).message);
          }
        },
      }),
    );
  }

  return extraTools;
}
