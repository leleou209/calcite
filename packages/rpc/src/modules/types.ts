/**
 * @calcite/rpc v2 —— RpcDomainModule 注册表契约。
 */
import type { RpcRouterV2, RpcV2ParamSchema } from "../protocol-v2.ts";
import type { RpcV2Deps } from "./ports.ts";

export interface RpcMethodSpec {
  handler: (
    params: Record<string, unknown>,
    deps: RpcV2Deps,
    router: RpcRouterV2,
  ) => unknown | Promise<unknown>;
  schema?: RpcV2ParamSchema;
  /** 可选启用条件（例如 `model.*` 仅在 `deps.model !== undefined` 时注册到路由器）。 */
  enabled?: (deps: RpcV2Deps) => boolean;
}

export interface RpcDomainModule {
  domain: string;
  methods: Record<string, RpcMethodSpec>;
}
