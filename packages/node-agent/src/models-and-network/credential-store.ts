/**
 * U07 · CB-01 凭据存储、密钥脱敏与端点规整纯函数（自 model-service.ts 拆出）。
 *
 * 铁律：
 * - 严格隔离 `~/.calcite/agent`（`CALCITE_AGENT_DIR` / `--agent-dir`），绝不读取 `~/.pi`；
 * - `auth.json` 经统一 D-17 `atomicWriteJson` 0600 原子写 + 串行写队列；
 * - 对外只返回 `maskApiKey` 脱敏预览与 `redactErrorText` 脱敏错误。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
} from "@earendil-works/pi-ai";
import { ArchiveCorruptError, getGlobalSecretRedactor, registerRuntimeSecret } from "@calcite/contract";
import { atomicWriteJson } from "./atomic-file.ts";

export function resolveCalciteAgentDir(explicit?: string): string {
  const raw = explicit ?? process.env.CALCITE_AGENT_DIR ?? join(homedir(), ".calcite", "agent");
  return resolve(raw);
}

/** 密钥脱敏：长度 <=8 全掩码；否则前 4 + *** + 后 4。 */
export function maskApiKey(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  if (raw.length <= 8) return "****";
  return `${raw.slice(0, 4)}***${raw.slice(-4)}`;
}

/** 错误文本脱敏（统一委托 `@calcite/contract` SecretRedactor：全前缀 + Bearer/Header/Query + 运行时字面量）。 */
export function redactErrorText(text: string): string {
  return getGlobalSecretRedactor().redactText(text, { style: "replace" }).text;
}

export interface NormalizeEndpointResult {
  baseUrl: string;
  changed: boolean;
  hint?: string;
}

/** 用户常见误粘贴的 OpenAI 风格后缀（不区分大小写）。 */
const ENDPOINT_SUFFIXES = ["/chat/completions", "/responses", "/messages", "/models"] as const;

/** openai 系 API 在裸域名根路径下自动补 /v1；anthropic / google 等保持原样。 */
const OPENAI_APIS = new Set([
  "openai-completions",
  "openai-responses",
  "openai-compatible",
]);

/**
 * 规整 Provider Base URL（纯函数）：
 * - 去首尾空格与末尾斜杠；
 * - 剥离误粘贴的 `/chat/completions` `/responses` `/messages` `/models`；
 * - openai 系 API 裸域名自动补 `/v1`；已知版本路径（`/v4` `/api/v3` `/v1beta` `/paas/v4` 等）保持原样。
 */
export function normalizeProviderEndpoint(baseUrl: string, api?: string): NormalizeEndpointResult {
  const hints: string[] = [];
  let changed = false;
  let raw = typeof baseUrl === "string" ? baseUrl.trim() : "";
  if (raw !== baseUrl) changed = true;

  for (;;) {
    const before = raw;
    raw = raw.replace(/\/+$/, "");
    const lower = raw.toLowerCase();
    const suffix = ENDPOINT_SUFFIXES.find((s) => lower.endsWith(s));
    if (suffix !== undefined) {
      raw = raw.slice(0, raw.length - suffix.length);
      hints.push(`已自动剥离 ${suffix}，规整为标准 Base URL`);
      changed = true;
    }
    if (raw === before) break;
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { baseUrl: raw, changed, ...(hints.length > 0 ? { hint: hints.join("；") } : {}) };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { baseUrl: raw, changed, ...(hints.length > 0 ? { hint: hints.join("；") } : {}) };
  }

  let path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  const shouldAddV1 = api === undefined || OPENAI_APIS.has(api);
  if (shouldAddV1 && path === "") {
    path = "/v1";
    hints.push("已自动补全 /v1 路径");
    changed = true;
  }
  const normalized = `${url.protocol}//${url.host}${path}`;
  return { baseUrl: normalized, changed, ...(hints.length > 0 ? { hint: hints.join("；") } : {}) };
}

export interface DiscoverRemoteModelsInput {
  baseUrl: string;
  apiKey?: string;
  api?:
    | "openai-completions"
    | "openai-responses"
    | "anthropic-messages"
    | "google-generative-ai"
    | "openai-compatible";
  timeoutMs?: number;
}

export interface DiscoverRemoteModelsResult {
  ok: boolean;
  normalizedBaseUrl: string;
  models: Array<{ id: string; name: string }>;
  error?: string;
}

/** 解析远端 `/models` 响应：OpenAI `{data:[…]}` / Ollama `{models:[…]}` / 纯数组。 */
export function parseRemoteModels(payload: unknown): Array<{ id: string; name: string }> {
  const list: unknown[] = [];
  if (Array.isArray(payload)) {
    list.push(...payload);
  } else if (payload !== null && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    const data = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : undefined;
    if (data) list.push(...data);
  }
  const byId = new Map<string, string>();
  for (const item of list) {
    if (typeof item === "string") {
      const id = item.trim();
      if (id && !byId.has(id)) byId.set(id, id);
      continue;
    }
    if (item === null || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawId = obj.id ?? obj.name ?? obj.model;
    if (typeof rawId !== "string" || rawId.trim() === "") continue;
    const id = rawId.trim();
    const nameRaw = obj.name ?? obj.id ?? obj.model;
    const name = typeof nameRaw === "string" && nameRaw.trim() !== "" ? nameRaw.trim() : id;
    if (!byId.has(id)) byId.set(id, name);
  }
  return [...byId.entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

interface AuthFileShape {
  [providerId: string]: Credential;
}

function registerCredentialSecrets(providerId: string, cred: Credential | undefined): void {
  if (!cred) return;
  if (cred.type === "api_key" && typeof cred.key === "string") {
    registerRuntimeSecret(cred.key, `provider:${providerId}:api_key`);
  } else if (cred.type === "oauth") {
    const rec = cred as { access?: unknown; refresh?: unknown };
    if (typeof rec.access === "string") {
      registerRuntimeSecret(rec.access, `provider:${providerId}:oauth_access`);
    }
    if (typeof rec.refresh === "string") {
      registerRuntimeSecret(rec.refresh, `provider:${providerId}:oauth_refresh`);
    }
  }
}

function unregisterCredentialSecrets(cred: Credential | undefined): void {
  if (!cred) return;
  const redactor = getGlobalSecretRedactor();
  if (cred.type === "api_key" && typeof cred.key === "string") {
    redactor.unregisterRuntimeSecret(cred.key);
  } else if (cred.type === "oauth") {
    const rec = cred as { access?: unknown; refresh?: unknown };
    if (typeof rec.access === "string") redactor.unregisterRuntimeSecret(rec.access);
    if (typeof rec.refresh === "string") redactor.unregisterRuntimeSecret(rec.refresh);
  }
}

/** 原子 + 0600 + 串行写队列的文件凭证存储（复用 D-17 atomicWriteJson）。 */
export class CalciteFileCredentialStore implements CredentialStore {
  private readonly file: string;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(file: string) {
    this.file = resolve(file);
  }

  path(): string {
    return this.file;
  }

  private readAll(): AuthFileShape {
    if (!existsSync(this.file)) return {};
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (err) {
      throw new ArchiveCorruptError(this.file, (err as Error).message);
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("auth.json 顶层必须是对象");
      }
      const shape = parsed as AuthFileShape;
      for (const [providerId, cred] of Object.entries(shape)) {
        registerCredentialSecrets(providerId, cred);
      }
      return shape;
    } catch (err) {
      throw new ArchiveCorruptError(this.file, (err as Error).message);
    }
  }

  private writeAll(data: AuthFileShape): void {
    atomicWriteJson(this.file, data, 0o600);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async read(providerId: string): Promise<Credential | undefined> {
    return this.readAll()[providerId];
  }

  async list(): Promise<readonly CredentialInfo[]> {
    return Object.entries(this.readAll()).map(([providerId, cred]) => ({
      providerId,
      type: cred.type,
    }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined> | Credential | undefined,
    _options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.enqueue(async () => {
      const all = this.readAll();
      const prev = all[providerId];
      const next = await fn(prev);
      if (next === undefined) {
        unregisterCredentialSecrets(prev);
        delete all[providerId];
      } else {
        if (prev && prev !== next) unregisterCredentialSecrets(prev);
        registerCredentialSecrets(providerId, next);
        all[providerId] = next;
      }
      this.writeAll(all);
      return next;
    });
  }

  async delete(providerId: string, _options?: AuthOperationOptions): Promise<void> {
    return this.enqueue(async () => {
      const all = this.readAll();
      unregisterCredentialSecrets(all[providerId]);
      delete all[providerId];
      this.writeAll(all);
    });
  }
}
