/**
 * 规范化哈希（specs/02 §2.1）：只哈希真正影响执行结果的字段。
 * 改节点 label、布局、retry 次数、超时都不会导致下游误标脏。
 */
import {
  HASHED_CONFIG_KEYS,
  NON_EXECUTION_CONFIG_KEYS,
  canonicalJson,
  sha256Hex,
  type HashedConfigKey,
  type NodeConfig,
  type NodePrimitive,
  type NonExecutionConfigKey,
} from "@calcite/contract";

export {
  HASHED_CONFIG_KEYS,
  NON_EXECUTION_CONFIG_KEYS,
  type HashedConfigKey,
  type NonExecutionConfigKey,
};

/** 节点配置哈希：原语 + 白名单字段的规范化 SHA-256。 */
export function computeConfigHash(config: NodeConfig, primitive: NodePrimitive): string {
  const record = config as unknown as Record<string, unknown>;
  const material: Record<string, unknown> = { primitive };
  for (const key of HASHED_CONFIG_KEYS) {
    if (record[key] !== undefined) material[key] = record[key];
  }
  return sha256Hex(canonicalJson(material));
}
