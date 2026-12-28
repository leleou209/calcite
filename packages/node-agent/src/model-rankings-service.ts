/**
 * Artificial Analysis 排名数据服务（daemon 侧）：
 *  - 用户自己的 API Key（免费注册即可）只存本机 agentDir，权限 0600，绝不回传给前端（只给脱敏预览）；
 *  - 每 24 小时至多刷新一次（免费额度 100 次 / 24 小时；一次刷新约 2 页请求）；失败保留旧缓存，不影响模型使用；
 *  - 请求走与模型厂商相同的网络代理路由（由调用方注入 fetchFn），国内网络也能取到数据；
 *  - 使用其数据必须署名，来源信息随状态下发，前端在展示处挂出来源链接。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  MODEL_RANKING_SOURCE,
  parseArtificialAnalysisPage,
  type ModelRankingEntry,
  type ModelRankingSnapshot,
} from "@calcite/contract";

export interface ModelRankingsStatus {
  configured: boolean;
  keySource: "file" | "env" | null;
  /** 脱敏预览，如 "aa-***9f2a"；后端绝不返回明文。 */
  keyMask?: string;
  fetchedAt?: number;
  indexVersion?: number | null;
  modelCount?: number;
  refreshing: boolean;
  lastError?: string;
  lastAttemptAt?: number;
  source: { name: string; url: string; apiKeyUrl: string };
}

export interface ModelRankingsServiceOptions {
  agentDir: string;
  fetchFn: (url: string, init: RequestInit) => Promise<Response>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** 数据超过该时长即视为过期，下次读取目录时后台自动刷新。默认 24 小时。 */
  staleAfterMs?: number;
  /** 后台自动刷新失败后的最短重试间隔。默认 30 分钟。 */
  retryAfterFailureMs?: number;
  /** 单页请求超时。默认 20 秒。 */
  requestTimeoutMs?: number;
}

interface CacheFile {
  fetchedAt: number;
  indexVersion: number | null;
  entries: ModelRankingEntry[];
}

const MAX_PAGES = 12;

function maskKey(raw: string): string {
  const key = raw.trim();
  if (key.length <= 8) return "***";
  return `${key.slice(0, 3)}***${key.slice(-4)}`;
}

function atomicWrite(file: string, data: string, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, data, mode !== undefined ? { encoding: "utf8", mode } : "utf8");
  renameSync(tmp, file);
}

function httpErrorMessage(status: number, retryAfter: string | null): string {
  if (status === 401) return "Artificial Analysis API Key 无效或缺失（401）";
  if (status === 403) return "当前 Artificial Analysis 订阅层级不支持该接口（403）";
  if (status === 429) return `已达 Artificial Analysis 每日请求上限（429）${retryAfter ? `，${retryAfter} 秒后额度重置` : ""}`;
  return `Artificial Analysis 接口返回 HTTP ${status}`;
}

export class ModelRankingService {
  private readonly keyFile: string;
  private readonly cacheFile: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly staleAfterMs: number;
  private readonly retryAfterFailureMs: number;
  private readonly requestTimeoutMs: number;
  private snapshot: ModelRankingSnapshot | null = null;
  private inflight: Promise<ModelRankingsStatus> | null = null;
  private lastError: string | undefined;
  private lastAttemptAt: number | undefined;
  private readonly opts: ModelRankingsServiceOptions;

  constructor(opts: ModelRankingsServiceOptions) {
    this.opts = opts;
    this.keyFile = join(opts.agentDir, "artificial-analysis.json");
    this.cacheFile = join(opts.agentDir, "model-rankings.json");
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? Date.now;
    this.staleAfterMs = opts.staleAfterMs ?? 24 * 60 * 60 * 1000;
    this.retryAfterFailureMs = opts.retryAfterFailureMs ?? 30 * 60 * 1000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 20_000;
    this.loadCache();
  }

  private loadCache(): void {
    try {
      if (!existsSync(this.cacheFile)) return;
      const raw = JSON.parse(readFileSync(this.cacheFile, "utf8")) as Partial<CacheFile>;
      if (typeof raw.fetchedAt !== "number" || !Array.isArray(raw.entries)) return;
      this.snapshot = {
        source: MODEL_RANKING_SOURCE.id,
        fetchedAt: raw.fetchedAt,
        indexVersion: typeof raw.indexVersion === "number" ? raw.indexVersion : null,
        entries: raw.entries,
      };
    } catch {
      /* 缓存损坏：忽略，下次刷新会重建 */
    }
  }

  private readKey(): { key: string; source: "file" | "env" } | null {
    try {
      if (existsSync(this.keyFile)) {
        const parsed = JSON.parse(readFileSync(this.keyFile, "utf8")) as { apiKey?: unknown };
        if (typeof parsed.apiKey === "string" && parsed.apiKey.trim() !== "") return { key: parsed.apiKey.trim(), source: "file" };
      }
    } catch {
      /* 忽略 */
    }
    const envKey = this.env.ARTIFICIAL_ANALYSIS_API_KEY?.trim();
    return envKey ? { key: envKey, source: "env" } : null;
  }

  getSnapshot(): ModelRankingSnapshot | null {
    return this.snapshot;
  }

  status(): ModelRankingsStatus {
    const key = this.readKey();
    return {
      configured: key !== null,
      keySource: key?.source ?? null,
      ...(key ? { keyMask: maskKey(key.key) } : {}),
      ...(this.snapshot
        ? { fetchedAt: this.snapshot.fetchedAt, indexVersion: this.snapshot.indexVersion, modelCount: this.snapshot.entries.length }
        : {}),
      refreshing: this.inflight !== null,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.lastAttemptAt !== undefined ? { lastAttemptAt: this.lastAttemptAt } : {}),
      source: { name: MODEL_RANKING_SOURCE.name, url: MODEL_RANKING_SOURCE.url, apiKeyUrl: MODEL_RANKING_SOURCE.apiKeyUrl },
    };
  }

  setApiKey(rawKey: string): ModelRankingsStatus {
    const key = rawKey.trim();
    if (key === "" || /[\r\n\t\s]/.test(key)) throw new Error("API Key 非法：不能为空或含空白 / 控制字符");
    atomicWrite(this.keyFile, JSON.stringify({ apiKey: key }), 0o600);
    this.lastError = undefined;
    return this.status();
  }

  clearApiKey(): ModelRankingsStatus {
    try {
      if (existsSync(this.keyFile)) unlinkSync(this.keyFile);
    } catch {
      /* 忽略 */
    }
    try {
      if (existsSync(this.cacheFile)) unlinkSync(this.cacheFile);
    } catch {
      /* 忽略 */
    }
    this.snapshot = null;
    this.lastError = undefined;
    return this.status();
  }

  private isStale(): boolean {
    return this.snapshot === null || this.now() - this.snapshot.fetchedAt >= this.staleAfterMs;
  }

  /** 读取模型目录时顺带调用：已配置 Key 且数据过期 / 缺失时，在后台刷新，不阻塞、不抛错。 */
  maybeRefreshInBackground(): void {
    if (this.inflight || !this.readKey() || !this.isStale()) return;
    if (this.lastAttemptAt !== undefined && this.now() - this.lastAttemptAt < this.retryAfterFailureMs) return;
    void this.refresh().catch(() => undefined);
  }

  refresh(options: { force?: boolean } = {}): Promise<ModelRankingsStatus> {
    if (this.inflight) return this.inflight;
    const key = this.readKey();
    if (!key) {
      this.lastError = "尚未配置 Artificial Analysis API Key";
      return Promise.resolve(this.status());
    }
    if (!options.force && this.snapshot && !this.isStale()) return Promise.resolve(this.status());
    this.inflight = this.doRefresh(key.key).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async doRefresh(apiKey: string): Promise<ModelRankingsStatus> {
    this.lastAttemptAt = this.now();
    const entries: ModelRankingEntry[] = [];
    let indexVersion: number | null = null;
    try {
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
        let res: Response;
        try {
          res = await this.opts.fetchFn(`${MODEL_RANKING_SOURCE.endpoint}?page=${page}`, {
            method: "GET",
            headers: { "x-api-key": apiKey, accept: "application/json" },
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        if (!res.ok) throw new Error(httpErrorMessage(res.status, res.headers.get("retry-after")));
        const parsed = parseArtificialAnalysisPage(await res.json());
        entries.push(...parsed.entries);
        indexVersion = parsed.indexVersion ?? indexVersion;
        if (!parsed.hasMore) break;
      }
      if (entries.length === 0) throw new Error("Artificial Analysis 返回了空的模型列表");
      const snapshot: ModelRankingSnapshot = { source: MODEL_RANKING_SOURCE.id, fetchedAt: this.now(), indexVersion, entries };
      atomicWrite(this.cacheFile, JSON.stringify({ fetchedAt: snapshot.fetchedAt, indexVersion, entries } satisfies CacheFile));
      this.snapshot = snapshot;
      this.lastError = undefined;
    } catch (err) {
      const message = err instanceof Error ? (err.name === "AbortError" ? "请求 Artificial Analysis 超时" : err.message) : String(err);
      // 绝不把 Key 写进错误文本
      this.lastError = message.split(apiKey).join("***");
    } finally {
      this.inflight = null;
    }
    return this.status();
  }
}
