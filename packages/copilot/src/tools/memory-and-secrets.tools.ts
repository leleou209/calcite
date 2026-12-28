/**
 * @calcite/copilot —— 助手内置全局密钥库与助手记忆库受控工具组。
 *
 * 安全红线：
 * - 全局密钥库工具永远只返回脱敏元数据（id / name / provider / tags / maskedValue / note），严禁向模型暴露明文密钥；
 * - 助手记忆库支持按分类与置顶状态沉淀跨项目长期记忆，readonly 模式下仅允许只读查阅。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AssistantMemoryCategory } from "../vault/index.ts";
import {
  errorResult,
  textResult,
  type AssistantPermissionTier,
  type AssistantToolDeps,
} from "./tool-helpers.ts";

export function buildMemoryAndSecretsTools(
  deps: AssistantToolDeps,
  permissionTier: AssistantPermissionTier,
): ToolDefinition[] {
  const out: ToolDefinition[] = [];

  const secretVault = deps.inspect?.secretVault;
  if (secretVault) {
    out.push(
      defineTool({
        name: "secret_vault_list",
        label: "查看全局密钥库索引",
        description: "List global secret vault metadata only (masked; never plaintext).",
        parameters: Type.Object({
          provider: Type.Optional(Type.String()),
          tag: Type.Optional(Type.String()),
          query: Type.Optional(Type.String()),
        }),
        async execute(_id, params) {
          try {
            const entries = secretVault.list({
              ...(params.provider?.trim() ? { provider: params.provider.trim() } : {}),
              ...(params.tag?.trim() ? { tag: params.tag.trim() } : {}),
              ...(params.query?.trim() ? { query: params.query.trim() } : {}),
            });
            const settings = secretVault.getSettings();
            return textResult({
              ok: true,
              autoCaptureSecrets: settings.autoCaptureSecrets,
              count: entries.length,
              entries,
            });
          } catch (err) {
            return errorResult((err as Error).message);
          }
        },
      }),
    );

    if (permissionTier !== "readonly") {
      out.push(
        defineTool({
          name: "secret_vault_store",
          label: "自动标注并储存密钥",
          description: "Encrypt and store an API key/secret in the global vault (returns masked metadata).",
          parameters: Type.Object({
            secret: Type.String(),
            name: Type.Optional(Type.String()),
            provider: Type.Optional(Type.String()),
            tags: Type.Optional(Type.Array(Type.String())),
            note: Type.Optional(Type.String()),
          }),
          async execute(_id, params) {
            try {
              const res = secretVault.upsert({
                secret: params.secret,
                ...(params.name?.trim() ? { name: params.name.trim() } : {}),
                ...(params.provider?.trim() ? { provider: params.provider.trim() } : {}),
                ...(Array.isArray(params.tags) ? { tags: params.tags } : {}),
                ...(params.note?.trim() ? { note: params.note.trim() } : {}),
                source: "assistant",
              });
              return textResult({ ok: true, created: res.created, entry: res.entry });
            } catch (err) {
              return errorResult((err as Error).message);
            }
          },
        }),
        defineTool({
          name: "secret_vault_tag",
          label: "更新密钥标注与标签",
          description: "Update secret vault entry metadata without exposing the secret.",
          parameters: Type.Object({
            id: Type.String(),
            name: Type.Optional(Type.String()),
            provider: Type.Optional(Type.String()),
            tags: Type.Optional(Type.Array(Type.String())),
            note: Type.Optional(Type.String()),
          }),
          async execute(_id, params) {
            try {
              const entry = secretVault.updateMeta(params.id.trim(), {
                ...(params.name !== undefined ? { name: params.name } : {}),
                ...(params.provider !== undefined ? { provider: params.provider } : {}),
                ...(params.tags !== undefined ? { tags: params.tags } : {}),
                ...(params.note !== undefined ? { note: params.note } : {}),
              });
              return textResult({ ok: true, entry });
            } catch (err) {
              return errorResult((err as Error).message);
            }
          },
        }),
        defineTool({
          name: "secret_vault_delete",
          label: "删除全局密钥条目",
          description: "Delete a secret vault entry by ID (confirm=true in copilot).",
          parameters: Type.Object({
            id: Type.String(),
            confirm: Type.Optional(Type.Boolean()),
          }),
          async execute(_id, params) {
            if (permissionTier === "copilot" && params.confirm !== true) {
              return errorResult("等待用户确认：删除全局密钥条目在副驾驶模式下需用户同意后传 confirm=true");
            }
            try {
              const res = secretVault.delete(params.id.trim());
              return textResult({ ok: true, ...res });
            } catch (err) {
              return errorResult((err as Error).message);
            }
          },
        }),
      );
    }
  }

  const memory = deps.inspect?.assistantMemory;
  if (memory) {
    const MemoryCategorySchema = Type.Union([
      Type.Literal("preference"),
      Type.Literal("rule"),
      Type.Literal("fact"),
      Type.Literal("workflow"),
      Type.Literal("project"),
    ]);

    out.push(
      defineTool({
        name: "assistant_memory_list",
        label: "列出助手记忆库",
        description: "List persistent Assistant Memory Vault entries.",
        parameters: Type.Object({
          category: Type.Optional(MemoryCategorySchema),
          tag: Type.Optional(Type.String()),
          pinnedOnly: Type.Optional(Type.Boolean()),
          query: Type.Optional(Type.String()),
        }),
        async execute(_id, params) {
          try {
            const items = memory.list({
              ...(params.category ? { category: params.category as AssistantMemoryCategory } : {}),
              ...(params.tag?.trim() ? { tag: params.tag.trim() } : {}),
              ...(typeof params.pinnedOnly === "boolean" ? { pinnedOnly: params.pinnedOnly } : {}),
              ...(params.query?.trim() ? { query: params.query.trim() } : {}),
              ...(deps.workspaceDir ? { projectId: deps.workspaceDir } : {}),
              graphId: deps.graphId,
            });
            return textResult({ ok: true, count: items.length, items });
          } catch (err) {
            return errorResult((err as Error).message);
          }
        },
      }),
      defineTool({
        name: "assistant_memory_search",
        label: "检索助手记忆库",
        description: "Search Assistant Memory Vault by keywords.",
        parameters: Type.Object({
          query: Type.String(),
          category: Type.Optional(MemoryCategorySchema),
          limit: Type.Optional(Type.Number()),
        }),
        async execute(_id, params) {
          try {
            const items = memory.search(params.query, {
              ...(params.category ? { category: params.category as AssistantMemoryCategory } : {}),
              ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
              ...(deps.workspaceDir ? { projectId: deps.workspaceDir } : {}),
              graphId: deps.graphId,
              recordHits: true,
            });
            return textResult({ ok: true, count: items.length, items });
          } catch (err) {
            return errorResult((err as Error).message);
          }
        },
      }),
    );

    if (permissionTier !== "readonly") {
      out.push(
        defineTool({
          name: "assistant_memory_save",
          label: "保存助手长期记忆",
          description: "Save/update durable memory in Assistant Memory Vault (pinned=true injects into future prompts; never store secrets).",
          parameters: Type.Object({
            id: Type.Optional(Type.String()),
            title: Type.String(),
            content: Type.String(),
            category: Type.Optional(MemoryCategorySchema),
            tags: Type.Optional(Type.Array(Type.String())),
            pinned: Type.Optional(Type.Boolean()),
            scope: Type.Optional(Type.Union([Type.Literal("global"), Type.Literal("project")])),
          }),
          async execute(_id, params) {
            try {
              const scope = params.scope === "project" ? "project" : "global";
              const res = memory.save({
                ...(params.id?.trim() ? { id: params.id.trim() } : {}),
                title: params.title,
                content: params.content,
                ...(params.category ? { category: params.category as AssistantMemoryCategory } : {}),
                ...(Array.isArray(params.tags) ? { tags: params.tags } : {}),
                ...(typeof params.pinned === "boolean" ? { pinned: params.pinned } : {}),
                scope,
                ...(scope === "project" ? { projectId: deps.workspaceDir ?? deps.graphId } : {}),
                source: "assistant",
              });
              return textResult({ ok: true, created: res.created, item: res.item });
            } catch (err) {
              return errorResult((err as Error).message);
            }
          },
        }),
        defineTool({
          name: "assistant_memory_delete",
          label: "删除助手记忆",
          description: "Delete a memory entry by ID.",
          parameters: Type.Object({ id: Type.String() }),
          async execute(_id, params) {
            try {
              const res = memory.delete(params.id.trim());
              return textResult({ ok: true, ...res });
            } catch (err) {
              return errorResult((err as Error).message);
            }
          },
        }),
      );
    }
  }

  return out;
}
