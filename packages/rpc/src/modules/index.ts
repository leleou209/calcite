/**
 * @calcite/rpc v2 —— 全域 RpcDomainModule 聚合与方法清单自动派生。
 */
import { assistantAndAnnotationsRpcModule } from "./assistant-and-annotations.rpc.ts";
import { environmentBrowserSpecialistsRpcModule } from "./environment-browser-specialists.rpc.ts";
import { governanceRpcModule } from "./governance.rpc.ts";
import { knowledgeVaultMountsRpcModule } from "./knowledge-vault-mounts.rpc.ts";
import { modelsAndNetworkRpcModule } from "./models-and-network.rpc.ts";
import { runsAndArchiveRpcModule } from "./runs-and-archive.rpc.ts";
import { toolsAndMcpRpcModule } from "./tools-and-mcp.rpc.ts";
import { triggersAndTerminalRpcModule } from "./triggers-and-terminal.rpc.ts";
import type { RpcDomainModule, RpcMethodSpec } from "./types.ts";
import { workspaceAndGraphRpcModule } from "./workspace-and-graph.rpc.ts";

export const RPC_DOMAIN_MODULES: readonly RpcDomainModule[] = [
  workspaceAndGraphRpcModule,
  runsAndArchiveRpcModule,
  assistantAndAnnotationsRpcModule,
  modelsAndNetworkRpcModule,
  toolsAndMcpRpcModule,
  knowledgeVaultMountsRpcModule,
  triggersAndTerminalRpcModule,
  environmentBrowserSpecialistsRpcModule,
  governanceRpcModule,
];

/**
 * 从域模块清单自动派生规范方法名列表（强制零重名校验并字典序排序）。
 */
export function deriveRpcMethods(modules: readonly RpcDomainModule[]): string[] {
  const seen = new Map<string, string>();
  const methods: string[] = [];
  for (const mod of modules) {
    for (const methodName of Object.keys(mod.methods)) {
      const existing = seen.get(methodName);
      if (existing !== undefined) {
        throw new Error(`RPC 方法重复声明：${methodName}（同时存在于 ${existing} 与 ${mod.domain}）`);
      }
      seen.set(methodName, mod.domain);
      methods.push(methodName);
    }
  }
  return methods.sort();
}

export type { RpcDomainModule, RpcMethodSpec };
