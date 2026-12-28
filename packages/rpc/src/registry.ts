/**
 * RPC 注册表：白名单方法 + 分发。传输层（stdio / HTTP / IPC）后续接入，
 * 方法集以 list_methods 为单一真相——与旧方解石「129 RPC」的区别在于：
 * 这里的方法面是**最小必要**且按需注册的，不堆产品方法。
 */
export interface RpcRequest {
  id?: string | number;
  method: string;
  params?: unknown;
}

export type RpcResponse =
  | { id?: string | number; ok: true; value: unknown }
  | { id?: string | number; ok: false; error: { code: string; message: string } };

export type RpcHandler = (params: any, ctx: RpcContext) => unknown | Promise<unknown>;

export interface RpcContext {
  workspace: string;
}

export class RpcRegistry {
  private readonly handlers = new Map<string, RpcHandler>();

  private readonly ctx: RpcContext;

  constructor(ctx: RpcContext) {
    this.ctx = ctx;
  }

  register(method: string, handler: RpcHandler): this {
    if (this.handlers.has(method)) throw new Error(`方法重复注册：${method}`);
    this.handlers.set(method, handler);
    return this;
  }

  has(method: string): boolean {
    return this.handlers.has(method);
  }

  listMethods(): string[] {
    return [...this.handlers.keys()].sort();
  }

  async dispatch(req: RpcRequest): Promise<RpcResponse> {
    const handler = this.handlers.get(req.method);
    if (!handler) {
      return { id: req.id, ok: false, error: { code: "method_not_found", message: `未知方法：${req.method}` } };
    }
    try {
      const value = await handler(req.params ?? {}, this.ctx);
      return { id: req.id, ok: true, value };
    } catch (err) {
      return {
        id: req.id,
        ok: false,
        error: { code: "handler_error", message: err instanceof Error ? err.message : String(err) },
      };
    }
  }
}
