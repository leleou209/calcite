/**
 * @calcite/daemon/modules/assistant —— Wave B (AI-5) 宿主独占 `secret://<id>` 运行期解析器。
 *
 * 安全红线：
 * - 仅限 Daemon 宿主内存调用（MediaProviderBridge、MCP Bridge 等），绝不暴露给任何 LLM 工具或前端 RPC；
 * - 绝不修改持久化在磁盘上的配置对象（永远返回新的浅拷贝），确保 `graph.json` / `tools-mcp.json` 零明文落盘；
 * - 解析出的每一个明文密钥均立即登记到 `@calcite/contract` 的全局 `SecretRedactor`，防止日志/报错/工具回显意外泄漏；
 * - 找不到引用时严格 fail-loud 抛出 `SECRET_URI_NOT_FOUND`，绝不把字面量 `"secret://..."` 静默发给第三方服务端。
 */
import { redactSecrets, registerRuntimeSecret } from "@calcite/contract";
import type { AssistantSecretVaultStore } from "@calcite/copilot";

/** 匹配 `secret://<id>` 或 `secret://provider:<name>`（允许嵌入 Bearer/Header/Env 字符串中）。 */
export const SECRET_URI_RE = /secret:\/\/([A-Za-z0-9_.:-]{2,80})/g;

export function containsSecretUri(value: unknown): boolean {
  if (typeof value !== "string" || !value.includes("secret://")) return false;
  SECRET_URI_RE.lastIndex = 0;
  return SECRET_URI_RE.test(value);
}

export interface SecretUriResolver {
  /** 解析字符串中的所有 `secret://<id>` / `secret://provider:<name>` 占位引用（不含引用则原样返回）。 */
  resolveString(raw: string): string;
  /** 解析 Record<string, string>（如 MCP env / HTTP headers）并永远返回新对象，绝不改写原对象。 */
  resolveRecord(record?: Record<string, string>): Record<string, string> | undefined;
}

export function createSecretUriResolver(vault: AssistantSecretVaultStore): SecretUriResolver {
  const resolveString = (raw: string): string => {
    if (typeof raw !== "string" || !raw.includes("secret://")) return raw;
    SECRET_URI_RE.lastIndex = 0;
    return raw.replace(SECRET_URI_RE, (_full, ref: string) => {
      const cleanRef = String(ref ?? "").trim();
      const resolved = vault.resolveForRuntime(cleanRef);
      if (!resolved) {
        throw new Error(
          redactSecrets(
            `SECRET_URI_NOT_FOUND: 未在全局密钥库找到引用 secret://${cleanRef}，请在「助手密钥库」核对密钥 ID 或厂商标签`,
          ),
        );
      }
      registerRuntimeSecret(resolved.secret, resolved.id);
      return resolved.secret;
    });
  };

  const resolveRecord = (
    record?: Record<string, string>,
  ): Record<string, string> | undefined => {
    if (!record) return undefined;
    let changed = false;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(record)) {
      if (typeof v === "string" && containsSecretUri(v)) {
        out[k] = resolveString(v);
        changed = true;
      } else {
        out[k] = v;
      }
    }
    return changed ? out : { ...record };
  };

  return {
    resolveString,
    resolveRecord,
  };
}
