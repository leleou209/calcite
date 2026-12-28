/**
 * @calcite/rpc v2 —— 5 层分发管道与标准 JSON-RPC 2.0 错误协议（解决 P1-29）。
 *
 * Layer 1 白名单查找            -> -32601 METHOD_NOT_FOUND（http 404）
 * Layer 2 零依赖参数契约校验     -> -32602 INVALID_PARAMS （http 400，含 issues）
 * Layer 3 路径 / ID 安全守门     -> -32602 INVALID_PARAMS（统一入口防穿越）
 * Layer 4 业务执行 + 领域错误映射 -> 整数 code + httpStatus + data.domainCode
 * Layer 5 结构化响应            -> { jsonrpc: "2.0", id, result | error }
 *
 * 铁律：error.code 必须是 JSON-RPC 2.0 整数；领域码统一放 data.domainCode。
 */
import {
  ArchiveCorruptError,
  BudgetExceededError,
  CompileError,
  GraphConflictError,
  GraphValidationError,
  ModelNotConfiguredError,
  PrefabError,
  ResourceNotFoundError,
  assertSafeId,
  assertSafeRelativePath,
  getGlobalSecretRedactor,
} from "@calcite/contract";

// ── 参数契约（轻量零依赖）──
export type RpcV2ParamType = "string" | "number" | "boolean" | "array" | "object" | "any";

export interface RpcV2FieldSchema {
  type: RpcV2ParamType;
  optional?: boolean;
  /** array 元素契约 */
  item?: RpcV2FieldSchema;
  /** object 嵌套契约 */
  fields?: Record<string, RpcV2FieldSchema>;
}

export type RpcV2ParamSchema = Record<string, RpcV2FieldSchema>;

export interface RpcV2Issue {
  path: string;
  message: string;
}

// ── 请求 / 响应 ──
export interface RpcV2Request {
  id?: string | number;
  method: string;
  params?: unknown;
}

export interface RpcV2Error {
  code: number;
  message: string;
  httpStatus: number;
  data?: Record<string, unknown>;
}

export type RpcV2Response =
  | { jsonrpc: "2.0"; id?: string | number; result: unknown }
  | { jsonrpc: "2.0"; id?: string | number; error: RpcV2Error };

export type RpcV2Handler = (
  params: Record<string, unknown>,
  ctx: RpcV2Context,
) => unknown | Promise<unknown>;

export interface RpcV2Context {
  workspace: string;
}

/** 可选域未配置：明确错误，不静默兜底。 */
export class RpcNotConfiguredError extends Error {
  readonly domain: string;
  constructor(domain: string) {
    super(`域未配置：${domain}`);
    this.name = "RpcNotConfiguredError";
    this.domain = domain;
  }
}

/** 用户参数非法（400 -32602 INVALID_ARGUMENT）。 */
export class RpcInvalidArgumentError extends Error {
  readonly code = "INVALID_ARGUMENT";
  constructor(message: string) {
    super(message);
    this.name = "RpcInvalidArgumentError";
  }
}

/** 资源已存在（409 -32009 ALREADY_EXISTS），绝不静默覆盖。 */
export class AlreadyExistsError extends Error {
  readonly code = "ALREADY_EXISTS";
  constructor(resource: string, id: string) {
    super(`${resource} 已存在：${id}`);
    this.name = "AlreadyExistsError";
  }
}

const ID_KEYS = ["graphId", "runId", "branchId", "nodeUid", "prefabId"] as const;
const PATH_KEYS = ["path", "relativePath"] as const;

/**
 * W7-2：合法接收本机绝对路径的方法（产品语义）。
 * `project.open.path` / `mounts.add.path` / `assets.import_local.sourcePath` 跳过相对路径校验，
 * 改由各自的注册表以 realpath + resolveWithin 做根内约束（绝不在统一入口放行绝对路径给其他 RPC）。
 */
const PATH_EXEMPT_METHODS = new Set(["project.open", "mounts.add", "assets.import_local"]);

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function checkType(value: unknown, type: RpcV2ParamType): boolean {
  switch (type) {
    case "any":
      return true;
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return false;
  }
}

function validateObject(
  schema: RpcV2ParamSchema,
  obj: Record<string, unknown>,
  prefix: string,
  issues: RpcV2Issue[],
): void {
  for (const [key, field] of Object.entries(schema)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    const value = obj[key];
    if (value === undefined) {
      if (field.optional !== true) issues.push({ path, message: "缺少必填字段" });
      continue;
    }
    if (!checkType(value, field.type)) {
      issues.push({ path, message: `字段类型应为 ${field.type}` });
      continue;
    }
    if (field.type === "object" && field.fields !== undefined) {
      validateObject(field.fields, value as Record<string, unknown>, path, issues);
    }
    if (field.type === "array" && field.item !== undefined) {
      const itemSchema = field.item;
      (value as unknown[]).forEach((item, index) => {
        const itemPath = `${path}[${index}]`;
        if (!checkType(item, itemSchema.type)) {
          issues.push({ path: itemPath, message: `字段类型应为 ${itemSchema.type}` });
          return;
        }
        if (itemSchema.type === "object" && itemSchema.fields !== undefined) {
          validateObject(itemSchema.fields, item as Record<string, unknown>, itemPath, issues);
        }
      });
    }
  }
}

/** Layer 2：参数契约校验。 */
export function validateParams(
  schema: RpcV2ParamSchema | undefined,
  params: unknown,
): RpcV2Issue[] {
  if (schema === undefined) return [];
  if (params === undefined) {
    const missing: RpcV2Issue[] = [];
    validateObject(schema, {}, "", missing);
    return missing;
  }
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    return [{ path: "(root)", message: "params 必须是对象" }];
  }
  const issues: RpcV2Issue[] = [];
  validateObject(schema, params as Record<string, unknown>, "", issues);
  return issues;
}

/**
 * Layer 3：ID / 路径安全守门（统一入口防穿越）。
 * `method` 可选：`project.open` 的 `path` 是绝对本地目录（产品语义），跳过相对路径校验，
 * 改由 ProjectRegistry / context-files 以 `resolveWithin` 做根内约束。
 */
export function collectSafetyIssues(params: unknown, method?: string): RpcV2Issue[] {
  if (typeof params !== "object" || params === null || Array.isArray(params)) return [];
  const obj = params as Record<string, unknown>;
  const issues: RpcV2Issue[] = [];
  for (const key of ID_KEYS) {
    const value = obj[key];
    if (typeof value !== "string") continue;
    try {
      assertSafeId(value, key);
    } catch (err) {
      issues.push({ path: key, message: errorMessage(err) });
    }
  }
  const pathKeys = method !== undefined && PATH_EXEMPT_METHODS.has(method) ? [] : PATH_KEYS;
  for (const key of pathKeys) {
    const value = obj[key];
    if (typeof value !== "string") continue;
    try {
      assertSafeRelativePath(value, key);
    } catch (err) {
      issues.push({ path: key, message: errorMessage(err) });
    }
  }
  return issues;
}

function redactRpcError(err: RpcV2Error): RpcV2Error {
  const redactor = getGlobalSecretRedactor();
  const message = redactor.redactText(err.message, { style: "prefix_mask" }).text;
  const data = err.data
    ? (redactor.redactObject(err.data, { style: "prefix_mask" }).value as Record<string, unknown>)
    : undefined;
  return {
    ...err,
    message,
    ...(data !== undefined ? { data } : {}),
  };
}

/** Layer 4：领域异常 -> 标准 JSON-RPC 2.0 整数错误（全量脱敏，绝不回传明文密钥/Token）。 */
export function mapDomainError(err: unknown): RpcV2Error {
  return redactRpcError(mapDomainErrorRaw(err));
}

function mapDomainErrorRaw(err: unknown): RpcV2Error {
  // 结构化用户错误（无需反向依赖具体包，避免 rpc → vcs 耦合）。
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    if (code === "INVALID_ARGUMENT") {
      return { code: -32602, message: err instanceof Error ? err.message : String(err), httpStatus: 400, data: { domainCode: "INVALID_ARGUMENT" } };
    }
    if (code === "ALREADY_EXISTS") {
      return { code: -32009, message: err instanceof Error ? err.message : String(err), httpStatus: 409, data: { domainCode: "ALREADY_EXISTS" } };
    }
    if (code === "snapshot_not_found" || code === "snap_not_found" || code === "not_found") {
      return { code: -32004, message: err instanceof Error ? err.message : String(err), httpStatus: 404, data: { domainCode: "RESOURCE_NOT_FOUND", reason: code } };
    }
    if (code === "RESOURCE_NOT_FOUND") {
      return { code: -32004, message: err instanceof Error ? err.message : String(err), httpStatus: 404, data: { domainCode: "RESOURCE_NOT_FOUND" } };
    }
    if (code === "FORBIDDEN") {
      return { code: -32000, message: err instanceof Error ? err.message : String(err), httpStatus: 403, data: { domainCode: "FORBIDDEN" } };
    }
    if (code === "BLACKBOARD_KEY_NOT_DECLARED") {
      return { code: -32022, message: err instanceof Error ? err.message : String(err), httpStatus: 422, data: { domainCode: "BLACKBOARD_KEY_NOT_DECLARED" } };
    }
    if (code === "VERSION_CONFLICT") {
      const domainCode =
        typeof (err as { domainCode?: unknown }).domainCode === "string"
          ? (err as { domainCode: string }).domainCode
          : "VERSION_CONFLICT";
      return {
        code: -32009,
        message: err instanceof Error ? err.message : String(err),
        httpStatus: 409,
        data: { domainCode },
      };
    }
    if (code === "UNPROCESSABLE_ENTITY") {
      return { code: -32022, message: err instanceof Error ? err.message : String(err), httpStatus: 422, data: { domainCode: "UNPROCESSABLE_ENTITY" } };
    }
    if (code === "unsafe_path" || code === "unsafe_ref" || code === "invalid_ref") {
      return { code: -32602, message: err instanceof Error ? err.message : String(err), httpStatus: 400, data: { domainCode: "INVALID_ARGUMENT", reason: code } };
    }
  }
  if ((err as { httpStatus?: unknown } | null)?.httpStatus === 400) {
    return {
      code: -32602,
      message: errorMessage(err),
      httpStatus: 400,
      data: { domainCode: "INVALID_ARGUMENT" },
    };
  }
  if (err instanceof GraphConflictError) {
    return {
      code: -32009,
      message: err.message,
      httpStatus: 409,
      data: { ...(err.data ?? {}), domainCode: err.code },
    };
  }
  if (err instanceof GraphValidationError) {
    return {
      code: -32022,
      message: err.message,
      httpStatus: 422,
      data: { ...(err.data ?? {}), domainCode: err.code },
    };
  }
  if (err instanceof CompileError) {
    return {
      code: -32022,
      message: err.message,
      httpStatus: 422,
      data: {
        graphId: err.graphId,
        diagnostics: err.diagnostics,
        domainCode: "GRAPH_VALIDATION_FAILED",
      },
    };
  }
  if (err instanceof PrefabError || err instanceof ModelNotConfiguredError) {
    return {
      code: -32022,
      message: err.message,
      httpStatus: 422,
      data: { ...(err.data ?? {}), domainCode: err.code },
    };
  }
  if (err instanceof BudgetExceededError) {
    return {
      code: -32002,
      message: err.message,
      httpStatus: 402,
      data: { ...(err.data ?? {}), domainCode: err.code },
    };
  }
  if (err instanceof ResourceNotFoundError) {
    return {
      code: -32004,
      message: err.message,
      httpStatus: 404,
      data: { ...(err.data ?? {}), domainCode: err.code },
    };
  }
  if (err instanceof ArchiveCorruptError) {
    return {
      code: -32000,
      message: err.message,
      httpStatus: 500,
      data: { ...(err.data ?? {}), domainCode: err.code },
    };
  }
  if (err instanceof RpcNotConfiguredError) {
    return {
      code: -32003,
      message: err.message,
      httpStatus: 503,
      data: { domainCode: "NOT_CONFIGURED", domain: err.domain },
    };
  }
  return {
    code: -32603,
    message: errorMessage(err),
    httpStatus: 500,
    data: { domainCode: "INTERNAL_ERROR" },
  };
}

interface RegisteredMethod {
  handler: RpcV2Handler;
  schema?: RpcV2ParamSchema;
}

function errorResponse(
  id: string | number | undefined,
  code: number,
  message: string,
  httpStatus: number,
  data?: Record<string, unknown>,
): RpcV2Response {
  return { jsonrpc: "2.0", id, error: redactRpcError({ code, message, httpStatus, data }) };
}

/** 5 层分发管道。 */
export class RpcRouterV2 {
  private readonly handlers = new Map<string, RegisteredMethod>();
  private readonly ctx: RpcV2Context;

  constructor(ctx: RpcV2Context = { workspace: "" }) {
    this.ctx = ctx;
  }

  register(method: string, handler: RpcV2Handler, schema?: RpcV2ParamSchema): this {
    if (this.handlers.has(method)) throw new Error(`方法重复注册：${method}`);
    this.handlers.set(method, { handler, schema });
    return this;
  }

  has(method: string): boolean {
    return this.handlers.has(method);
  }

  listMethods(): string[] {
    return [...this.handlers.keys()].sort();
  }

  async dispatch(req: RpcV2Request): Promise<RpcV2Response> {
    const id = req.id;

    // Layer 1：白名单查找
    const entry = this.handlers.get(req.method);
    if (entry === undefined) {
      return errorResponse(id, -32601, `未知方法：${req.method}`, 404, {
        domainCode: "METHOD_NOT_FOUND",
      });
    }

    // Layer 2：参数契约校验
    const issues = validateParams(entry.schema, req.params);
    if (issues.length > 0) {
      return errorResponse(id, -32602, "参数校验失败", 400, {
        domainCode: "INVALID_PARAMS",
        issues,
      });
    }

    // Layer 3：路径 / ID 安全守门
    const safety = collectSafetyIssues(req.params, req.method);
    if (safety.length > 0) {
      return errorResponse(id, -32602, "参数安全校验失败", 400, {
        domainCode: "INVALID_PARAMS",
        issues: safety,
      });
    }

    // Layer 4：业务执行 + 领域错误映射
    try {
      const result = await entry.handler((req.params ?? {}) as Record<string, unknown>, this.ctx);
      // Layer 5：结构化响应
      return { jsonrpc: "2.0", id, result };
    } catch (err) {
      return { jsonrpc: "2.0", id, error: mapDomainError(err) };
    }
  }
}
