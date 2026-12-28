/**
 * @calcite/daemon/modules/assistant —— 助手内置全局密钥库与记忆库扩展 RPC 路由表。
 *
 * 通过 bootstrap 扩展分发器接入，保持 `RPC_V2_METHODS = 251` 契约不变量不被破坏；
 * 仅在受信任的本机 Bearer RPC 通道暴露 `assistant.secret_reveal` 显式揭盲。
 */
import type {
  AssistantMemoryCategory,
  AssistantMemoryStore,
  AssistantSecretVaultStore,
} from "@calcite/copilot";
import type { RpcV2ParamSchema } from "@calcite/rpc";

export type ExtensionRpcHandlerMap = Record<
  string,
  { schema: RpcV2ParamSchema; run: (p: unknown) => Promise<unknown> }
>;

export function createAssistantVaultRpcHandlers(
  secretVault: AssistantSecretVaultStore,
  assistantMemory: AssistantMemoryStore,
): ExtensionRpcHandlerMap {
  return {
    "assistant.secret_list": {
      schema: {
        provider: { type: "string", optional: true },
        tag: { type: "string", optional: true },
        query: { type: "string", optional: true },
      },
      run: async (raw) => {
        const p = (raw ?? {}) as { provider?: string; tag?: string; query?: string };
        return {
          entries: secretVault.list(p),
          settings: secretVault.getSettings(),
        };
      },
    },
    "assistant.secret_upsert": {
      schema: {
        id: { type: "string", optional: true },
        name: { type: "string", optional: true },
        provider: { type: "string", optional: true },
        secret: { type: "string" },
        tags: { type: "array", optional: true, item: { type: "string" } },
        note: { type: "string", optional: true },
      },
      run: async (raw) => {
        const p = raw as {
          id?: string;
          name?: string;
          provider?: string;
          secret: string;
          tags?: string[];
          note?: string;
        };
        return secretVault.upsert({ ...p, source: "manual" });
      },
    },
    "assistant.secret_update_meta": {
      schema: {
        id: { type: "string" },
        name: { type: "string", optional: true },
        provider: { type: "string", optional: true },
        tags: { type: "array", optional: true, item: { type: "string" } },
        note: { type: "string", optional: true },
      },
      run: async (raw) => {
        const p = raw as {
          id: string;
          name?: string;
          provider?: string;
          tags?: string[];
          note?: string;
        };
        return { entry: secretVault.updateMeta(p.id, p) };
      },
    },
    "assistant.secret_reveal": {
      schema: { id: { type: "string" } },
      run: async (raw) => {
        const p = raw as { id: string };
        return secretVault.reveal(p.id);
      },
    },
    "assistant.secret_delete": {
      schema: { id: { type: "string" } },
      run: async (raw) => {
        const p = raw as { id: string };
        return secretVault.delete(p.id);
      },
    },
    "assistant.secret_settings": {
      schema: { autoCaptureSecrets: { type: "boolean", optional: true } },
      run: async (raw) => {
        const p = (raw ?? {}) as { autoCaptureSecrets?: boolean };
        if (typeof p.autoCaptureSecrets === "boolean") {
          return { settings: secretVault.updateSettings({ autoCaptureSecrets: p.autoCaptureSecrets }) };
        }
        return { settings: secretVault.getSettings() };
      },
    },
    "assistant.memory_list": {
      schema: {
        category: { type: "string", optional: true },
        tag: { type: "string", optional: true },
        query: { type: "string", optional: true },
        pinnedOnly: { type: "boolean", optional: true },
        includeDisabled: { type: "boolean", optional: true },
      },
      run: async (raw) => {
        const p = (raw ?? {}) as {
          category?: AssistantMemoryCategory;
          tag?: string;
          query?: string;
          pinnedOnly?: boolean;
          includeDisabled?: boolean;
        };
        return { items: assistantMemory.list(p) };
      },
    },
    "assistant.memory_save": {
      schema: {
        id: { type: "string", optional: true },
        title: { type: "string" },
        content: { type: "string" },
        category: { type: "string", optional: true },
        tags: { type: "array", optional: true, item: { type: "string" } },
        pinned: { type: "boolean", optional: true },
        enabled: { type: "boolean", optional: true },
        scope: { type: "string", optional: true },
        projectId: { type: "string", optional: true },
      },
      run: async (raw) => {
        const p = raw as {
          id?: string;
          title: string;
          content: string;
          category?: AssistantMemoryCategory;
          tags?: string[];
          pinned?: boolean;
          enabled?: boolean;
          scope?: "global" | "project";
          projectId?: string;
        };
        return assistantMemory.save({ ...p, source: "user" });
      },
    },
    "assistant.memory_update": {
      schema: {
        id: { type: "string" },
        title: { type: "string", optional: true },
        content: { type: "string", optional: true },
        category: { type: "string", optional: true },
        tags: { type: "array", optional: true, item: { type: "string" } },
        pinned: { type: "boolean", optional: true },
        enabled: { type: "boolean", optional: true },
      },
      run: async (raw) => {
        const p = raw as {
          id: string;
          title?: string;
          content?: string;
          category?: AssistantMemoryCategory;
          tags?: string[];
          pinned?: boolean;
          enabled?: boolean;
        };
        return { item: assistantMemory.update(p.id, p) };
      },
    },
    "assistant.memory_delete": {
      schema: { id: { type: "string" } },
      run: async (raw) => {
        const p = raw as { id: string };
        return assistantMemory.delete(p.id);
      },
    },
  };
}
