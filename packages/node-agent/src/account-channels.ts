/**
 * @calcite/node-agent —— 账号订阅渠道管理（ChatGPT / Gemini / Claude）与交互式 OAuth 会话管理器。
 *
 * 职责：
 * 1. 把 `pi-ai` / `ModelRuntime` 的交互式 `login(providerId, "oauth", interaction)` 桥接为非阻塞 RPC 状态机；
 * 2. 提供 ChatGPT / Gemini / Claude 三大订阅渠道的模型清单、获取方式、本机 CLI 登录态探测与安全导入；
 * 3. 严格脱敏：绝不向前端或日志吐出任何明文 access_token / refresh_token / apiKey。
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AuthEvent,
  AuthInteraction,
  AuthPrompt,
  Credential,
  OAuthCredential,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
  AccountChannelInfo,
  CliAuthDetection,
  OAuthLoginSessionSnapshot,
  ProviderSummary,
} from "@calcite/contract";
import {
  GEMINI_ACCOUNT_PROVIDER_ID,
  discoverGeminiCodeAssistProject,
  parseGeminiCliOAuthCredsJson,
} from "./gemini-account-provider.ts";

/** 脱敏账号提示（绝不暴露完整令牌）。 */
export function extractAccountHint(cred?: Credential): string | undefined {
  if (!cred) return undefined;
  if (cred.type === "oauth") {
    const obj = cred as Record<string, unknown>;
    if (typeof obj.email === "string" && obj.email.includes("@")) {
      const [local, domain] = obj.email.split("@", 2);
      const maskedLocal = local && local.length > 2 ? `${local.slice(0, 2)}***` : "***";
      return `${maskedLocal}@${domain}`;
    }
    if (typeof obj.projectId === "string" && obj.projectId.trim()) {
      const tier = typeof obj.tier === "string" && obj.tier.trim() ? ` · ${obj.tier.trim()}` : "";
      return `project:${obj.projectId.trim()}${tier}`;
    }
    if (typeof obj.accountId === "string" && obj.accountId.trim()) {
      const id = obj.accountId.trim();
      return id.length > 8 ? `${id.slice(0, 4)}***${id.slice(-4)}` : "OAuth";
    }
    return "OAuth";
  }
  return undefined;
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return undefined;
    const raw = Buffer.from(parts[1]!, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function resolveLocalCliAuthPath(providerId: string, homeDir = homedir()): { label: string; path: string } | undefined {
  if (providerId === "openai-codex" || providerId === "openai") {
    return { label: "Codex CLI", path: join(homeDir, ".codex", "auth.json") };
  }
  if (providerId === "anthropic") {
    return { label: "Claude Code CLI", path: join(homeDir, ".claude", ".credentials.json") };
  }
  if (providerId === GEMINI_ACCOUNT_PROVIDER_ID) {
    return { label: "Gemini CLI", path: join(homeDir, ".gemini", "oauth_creds.json") };
  }
  return undefined;
}

/** 仅检测本机 CLI 凭证文件是否存在（绝不吐出任何密钥内容）。 */
export function detectLocalCliAuth(providerId: string, homeDir = homedir()): CliAuthDetection | undefined {
  const info = resolveLocalCliAuthPath(providerId, homeDir);
  if (!info) return undefined;
  const available = existsSync(info.path);
  return {
    providerId,
    available,
    sourceLabel: info.label,
    sourcePath: info.path,
    ...(available ? { hint: `检测到本机 ${info.label} 登录态，可一键导入` } : {}),
  };
}

/** 从本机 CLI 凭证 JSON 或粘贴的 OAuth 令牌解析出标准 Credential。 */
export async function parseImportedCliCredential(input: {
  providerId: string;
  rawJson?: string;
  token?: string;
  refreshToken?: string;
  projectId?: string;
  homeDir?: string;
  skipProjectDiscovery?: boolean;
}): Promise<Credential> {
  const { providerId } = input;
  let rawText = input.rawJson?.trim();

  // 直接粘贴单行 OAuth Token / Setup Token
  if (!rawText && input.token?.trim()) {
    const tok = input.token.trim();
    if (providerId === "anthropic") {
      return {
        type: "oauth",
        access: tok,
        refresh: input.refreshToken?.trim() ?? "",
        expires: Date.now() + 365 * 24 * 3600 * 1000,
        source: "setup_token",
      };
    }
    if (providerId === GEMINI_ACCOUNT_PROVIDER_ID) {
      let projectId = input.projectId?.trim() || undefined;
      let tier: string | undefined;
      if (!projectId && !input.skipProjectDiscovery) {
        const discovered = await discoverGeminiCodeAssistProject(tok).catch(() => ({} as { projectId?: string; tier?: string }));
        projectId = discovered.projectId;
        tier = discovered.tier;
      }
      return {
        type: "oauth",
        access: tok,
        refresh: input.refreshToken?.trim() ?? "",
        expires: Date.now() + 55 * 60 * 1000,
        source: "manual_token",
        ...(projectId ? { projectId } : {}),
        ...(tier ? { tier } : {}),
      };
    }
    if (providerId === "openai-codex") {
      const payload = decodeJwtPayload(tok);
      const authClaim = payload?.["https://api.openai.com/auth"] as Record<string, unknown> | undefined;
      const accountId = typeof authClaim?.chatgpt_account_id === "string" ? authClaim.chatgpt_account_id : "manual-codex";
      return {
        type: "oauth",
        access: tok,
        refresh: input.refreshToken?.trim() ?? "",
        expires: Date.now() + 55 * 60 * 1000,
        accountId,
      };
    }
    throw new Error(`Provider ${providerId} 不支持直接导入 OAuth Token`);
  }

  // 若未传 rawJson，则读取本机 CLI 凭证路径
  if (!rawText) {
    const cliInfo = resolveLocalCliAuthPath(providerId, input.homeDir);
    if (!cliInfo || !existsSync(cliInfo.path)) {
      throw new Error(
        cliInfo
          ? `未找到本机 ${cliInfo.label} 登录文件（${cliInfo.path}），请先在终端完成登录后重试`
          : `Provider ${providerId} 不支持 CLI 凭证导入`,
      );
    }
    rawText = readFileSync(cliInfo.path, "utf8");
  }

  if (providerId === GEMINI_ACCOUNT_PROVIDER_ID) {
    const parsed = parseGeminiCliOAuthCredsJson(rawText);
    let projectId = input.projectId?.trim() || parsed.projectId;
    let tier: string | undefined;
    if (!projectId && !input.skipProjectDiscovery) {
      const discovered = await discoverGeminiCodeAssistProject(parsed.access).catch(() => ({} as { projectId?: string; tier?: string }));
      projectId = discovered.projectId;
      tier = discovered.tier;
    }
    return {
      type: "oauth",
      access: parsed.access,
      refresh: parsed.refresh,
      expires: parsed.expires,
      source: "gemini_cli",
      ...(projectId ? { projectId } : {}),
      ...(tier ? { tier } : {}),
      ...(parsed.email ? { email: parsed.email } : {}),
      ...(parsed.clientId ? { clientId: parsed.clientId } : {}),
      ...(parsed.clientSecret ? { clientSecret: parsed.clientSecret } : {}),
    };
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(rawText) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("JSON 顶层必须是对象");
    parsed = raw as Record<string, unknown>;
  } catch (err) {
    throw new Error(`CLI 凭证 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`);
  }

  if (providerId === "openai-codex") {
    const tokens = (parsed.tokens && typeof parsed.tokens === "object"
      ? parsed.tokens
      : parsed) as Record<string, unknown>;
    const access = typeof tokens.access_token === "string"
      ? tokens.access_token.trim()
      : typeof tokens.access === "string"
        ? tokens.access.trim()
        : "";
    const refresh = typeof tokens.refresh_token === "string"
      ? tokens.refresh_token.trim()
      : typeof tokens.refresh === "string"
        ? tokens.refresh.trim()
        : "";
    if (!access) throw new Error("Codex CLI 凭证中未找到 access_token");
    const payload = decodeJwtPayload(access);
    const authClaim = payload?.["https://api.openai.com/auth"] as Record<string, unknown> | undefined;
    const accountId =
      (typeof tokens.account_id === "string" && tokens.account_id.trim()) ||
      (typeof authClaim?.chatgpt_account_id === "string" && authClaim.chatgpt_account_id.trim()) ||
      "codex-cli";
    const exp = typeof payload?.exp === "number" ? payload.exp * 1000 : Date.now() + 55 * 60 * 1000;
    return {
      type: "oauth",
      access,
      refresh,
      expires: exp,
      accountId,
    };
  }

  if (providerId === "anthropic") {
    const oauthObj = (parsed.claudeAiOauth && typeof parsed.claudeAiOauth === "object"
      ? parsed.claudeAiOauth
      : parsed) as Record<string, unknown>;
    const access = typeof oauthObj.accessToken === "string"
      ? oauthObj.accessToken.trim()
      : typeof oauthObj.access_token === "string"
        ? oauthObj.access_token.trim()
        : typeof oauthObj.access === "string"
          ? oauthObj.access.trim()
          : "";
    const refresh = typeof oauthObj.refreshToken === "string"
      ? oauthObj.refreshToken.trim()
      : typeof oauthObj.refresh_token === "string"
        ? oauthObj.refresh_token.trim()
        : typeof oauthObj.refresh === "string"
          ? oauthObj.refresh.trim()
          : "";
    if (!access) throw new Error("Claude Code 凭证中未找到 accessToken");
    const expires = typeof oauthObj.expiresAt === "number"
      ? oauthObj.expiresAt
      : typeof oauthObj.expires === "number"
        ? oauthObj.expires
        : Date.now() + 55 * 60 * 1000;
    return {
      type: "oauth",
      access,
      refresh,
      expires,
    };
  }

  throw new Error(`Provider ${providerId} 暂不支持 CLI 凭证导入`);
}

// ═══════════════════════════════════════════════════════════
// 交互式 OAuth 登录会话管理器（Daemon RPC 桥接）
// ═══════════════════════════════════════════════════════════

interface InternalOAuthSession {
  snapshot: OAuthLoginSessionSnapshot;
  abort: AbortController;
  ttlTimer?: ReturnType<typeof setTimeout>;
  pendingResolve?: (value: string) => void;
  pendingReject?: (err: Error) => void;
  waiters: Array<() => void>;
}

export interface OAuthLoginManagerDeps {
  runtime: ModelRuntime;
  getDeviceId: () => string;
  runWithNetworkContext: <T>(providerId: string, fn: () => Promise<T>) => Promise<T>;
  onLoginSucceeded: (providerId: string, credential: Credential) => Promise<void>;
  redactError: (text: string) => string;
  /** 可选覆盖待完成 OAuth 会话 TTL（默认 10 分钟）。 */
  pendingTtlMs?: number;
  /** 可选时钟注入（测试用）。 */
  now?: () => number;
}

export const DEFAULT_OAUTH_PENDING_TTL_MS = 10 * 60 * 1000;

function isTerminalOAuthStatus(status: OAuthLoginSessionSnapshot["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

export class OAuthLoginSessionManager {
  private readonly deps: OAuthLoginManagerDeps;
  private readonly sessions = new Map<string, InternalOAuthSession>();
  private readonly maxSessionAgeMs = 15 * 60 * 1000;
  private readonly pendingTtlMs: number;
  private readonly now: () => number;

  constructor(deps: OAuthLoginManagerDeps) {
    this.deps = deps;
    this.pendingTtlMs = Math.max(100, deps.pendingTtlMs ?? DEFAULT_OAUTH_PENDING_TTL_MS);
    this.now = deps.now ?? (() => Date.now());
  }

  private expireIfTimedOut(session: InternalOAuthSession): boolean {
    if (isTerminalOAuthStatus(session.snapshot.status)) return false;
    if (this.now() - session.snapshot.startedAt < this.pendingTtlMs) return false;
    this.expireSession(session);
    return true;
  }

  private expireSession(session: InternalOAuthSession): void {
    if (session.ttlTimer) {
      clearTimeout(session.ttlTimer);
      session.ttlTimer = undefined;
    }
    if (isTerminalOAuthStatus(session.snapshot.status)) return;
    session.snapshot.status = "failed";
    session.snapshot.pendingPrompt = undefined;
    session.snapshot.error = "OAuth 登录会话已超时，请重新发起登录";
    session.snapshot.statusMessage = "登录超时已自动中止";
    session.snapshot.updatedAt = this.now();
    session.abort.abort("oauth_session_timeout");
    session.pendingReject?.(new Error("OAuth login session expired"));
    this.notifyWaiters(session);
  }

  private pruneOldSessions(): void {
    const now = this.now();
    for (const [id, session] of this.sessions.entries()) {
      this.expireIfTimedOut(session);
      if (isTerminalOAuthStatus(session.snapshot.status) && now - session.snapshot.updatedAt > this.maxSessionAgeMs) {
        if (session.ttlTimer) {
          clearTimeout(session.ttlTimer);
          session.ttlTimer = undefined;
        }
        this.sessions.delete(id);
      }
    }
  }

  private notifyWaiters(session: InternalOAuthSession): void {
    const waiters = session.waiters.splice(0, session.waiters.length);
    for (const fn of waiters) fn();
  }

  private waitForUpdate(session: InternalOAuthSession, timeoutMs: number): Promise<void> {
    return new Promise((resolveWait) => {
      const timer = setTimeout(() => {
        const idx = session.waiters.indexOf(onUpdate);
        if (idx >= 0) session.waiters.splice(idx, 1);
        resolveWait();
      }, timeoutMs);
      const onUpdate = () => {
        clearTimeout(timer);
        resolveWait();
      };
      session.waiters.push(onUpdate);
    });
  }

  async start(input: { providerId: string; method?: string }): Promise<OAuthLoginSessionSnapshot> {
    this.pruneOldSessions();
    const provider = this.deps.runtime.getProvider(input.providerId);
    if (!provider) {
      throw new Error(`Provider 不存在：${input.providerId}`);
    }
    if (!provider.auth?.oauth) {
      throw new Error(`Provider '${input.providerId}' 不支持 OAuth 账号登录`);
    }

    const sessionId = `oauth_${randomUUID().slice(0, 12)}`;
    const now = this.now();
    const abort = new AbortController();
    const session: InternalOAuthSession = {
      snapshot: {
        sessionId,
        providerId: input.providerId,
        status: "pending",
        startedAt: now,
        updatedAt: now,
      },
      abort,
      waiters: [],
    };
    const ttlTimer = setTimeout(() => {
      this.expireSession(session);
    }, this.pendingTtlMs);
    ttlTimer.unref?.();
    session.ttlTimer = ttlTimer;
    this.sessions.set(sessionId, session);

    const interaction: AuthInteraction = {
      signal: abort.signal,
      notify: (event: AuthEvent) => {
        session.snapshot.updatedAt = Date.now();
        if (event.type === "auth_url") {
          session.snapshot.authUrl = event.url;
          session.snapshot.instructions = event.instructions;
          session.snapshot.status = "waiting_auth";
        } else if (event.type === "device_code") {
          session.snapshot.deviceCode = {
            userCode: event.userCode,
            verificationUri: event.verificationUri,
            intervalSeconds: event.intervalSeconds,
            expiresInSeconds: event.expiresInSeconds,
          };
          session.snapshot.authUrl = event.verificationUri;
          session.snapshot.status = "waiting_auth";
        } else if (event.type === "progress") {
          session.snapshot.statusMessage = event.message;
          if (/exchang|换取|token/i.test(event.message)) {
            session.snapshot.status = "exchanging";
          }
        } else if (event.type === "info") {
          session.snapshot.statusMessage = event.message;
        }
        this.notifyWaiters(session);
      },
      prompt: async (prompt: AuthPrompt): Promise<string> => {
        if (prompt.type === "select" && input.method) {
          const matched = prompt.options.find((opt) => opt.id === input.method);
          if (matched) return matched.id;
        }
        session.snapshot.updatedAt = Date.now();
        session.snapshot.pendingPrompt = {
          type: prompt.type,
          message: prompt.message,
          ...("placeholder" in prompt && prompt.placeholder ? { placeholder: prompt.placeholder } : {}),
          ...(prompt.type === "select"
            ? { options: prompt.options.map((o) => ({ id: o.id, label: o.label, description: o.description })) }
            : {}),
        };
        if (session.snapshot.status === "pending") {
          session.snapshot.status = "waiting_input";
        }
        this.notifyWaiters(session);

        return new Promise<string>((resolvePrompt, rejectPrompt) => {
          const combinedSignal = prompt.signal
            ? AbortSignal.any([abort.signal, prompt.signal])
            : abort.signal;
          const cleanup = () => {
            session.pendingResolve = undefined;
            session.pendingReject = undefined;
            combinedSignal.removeEventListener("abort", onAbort);
          };
          const onAbort = () => {
            cleanup();
            rejectPrompt(new Error("Prompt aborted"));
          };
          if (combinedSignal.aborted) {
            onAbort();
            return;
          }
          combinedSignal.addEventListener("abort", onAbort, { once: true });
          session.pendingResolve = (value: string) => {
            cleanup();
            session.snapshot.pendingPrompt = undefined;
            session.snapshot.updatedAt = Date.now();
            resolvePrompt(value);
          };
          session.pendingReject = (err: Error) => {
            cleanup();
            session.snapshot.pendingPrompt = undefined;
            session.snapshot.updatedAt = Date.now();
            rejectPrompt(err);
          };
        });
      },
    };

    // 后台执行登录流
    void (async () => {
      try {
        const cred = await this.deps.runWithNetworkContext(input.providerId, () =>
          this.deps.runtime.login(input.providerId, "oauth", interaction, {
            getDeviceId: this.deps.getDeviceId,
            agentName: "Calcite",
          }),
        );
        await this.deps.onLoginSucceeded(input.providerId, cred);
        session.snapshot.status = "succeeded";
        session.snapshot.pendingPrompt = undefined;
        session.snapshot.accountHint = extractAccountHint(cred);
        session.snapshot.statusMessage = "账号登录成功，订阅模型已就绪";
        session.snapshot.updatedAt = Date.now();
      } catch (err) {
        if (session.snapshot.status === "failed" && abort.signal.reason === "oauth_session_timeout") {
          // 已由 TTL 超时器标记为 failed，保持原错误
        } else if (abort.signal.aborted || session.snapshot.status === "cancelled") {
          session.snapshot.status = "cancelled";
          session.snapshot.statusMessage = "已取消登录";
        } else {
          session.snapshot.status = "failed";
          session.snapshot.error = this.deps.redactError(err instanceof Error ? err.message : String(err));
        }
        session.snapshot.pendingPrompt = undefined;
        session.snapshot.updatedAt = this.now();
      } finally {
        if (session.ttlTimer) {
          clearTimeout(session.ttlTimer);
          session.ttlTimer = undefined;
        }
        this.notifyWaiters(session);
      }
    })();

    // 等待首个可见状态（authUrl / deviceCode / pendingPrompt / 终态），最多 1.2s
    const deadline = Date.now() + 1200;
    while (
      session.snapshot.status === "pending" &&
      !session.snapshot.authUrl &&
      !session.snapshot.deviceCode &&
      !session.snapshot.pendingPrompt &&
      Date.now() < deadline
    ) {
      await this.waitForUpdate(session, Math.max(50, deadline - Date.now()));
    }

    return structuredClone(session.snapshot);
  }

  getStatus(sessionId: string): OAuthLoginSessionSnapshot {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`OAuth 登录会话不存在或已过期：${sessionId}`);
    this.expireIfTimedOut(session);
    return structuredClone(session.snapshot);
  }

  async submit(sessionId: string, value: string): Promise<OAuthLoginSessionSnapshot> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`OAuth 登录会话不存在或已过期：${sessionId}`);
    this.expireIfTimedOut(session);
    if (!session.pendingResolve) {
      return structuredClone(session.snapshot);
    }
    const resolvePrompt = session.pendingResolve;
    resolvePrompt(value);
    await this.waitForUpdate(session, 800);
    return structuredClone(session.snapshot);
  }

  cancel(sessionId: string): OAuthLoginSessionSnapshot {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`OAuth 登录会话不存在或已过期：${sessionId}`);
    if (session.ttlTimer) {
      clearTimeout(session.ttlTimer);
      session.ttlTimer = undefined;
    }
    session.snapshot.status = "cancelled";
    session.snapshot.pendingPrompt = undefined;
    session.snapshot.statusMessage = "已取消登录";
    session.snapshot.updatedAt = this.now();
    session.abort.abort();
    session.pendingReject?.(new Error("Login cancelled"));
    this.notifyWaiters(session);
    return structuredClone(session.snapshot);
  }

  cancelAll(): void {
    for (const id of this.sessions.keys()) {
      try { this.cancel(id); } catch { /* ignore */ }
    }
  }
}

// ═══════════════════════════════════════════════════════════
// 三大订阅账号渠道目录（ChatGPT / Gemini / Claude）
// ═══════════════════════════════════════════════════════════

export function buildAccountChannelsList(input: {
  runtime: ModelRuntime;
  providers: readonly ProviderSummary[];
  homeDir?: string;
}): AccountChannelInfo[] {
  const byId = new Map(input.providers.map((p) => [p.id, p] as const));

  const collectModels = (providerIds: string[], limit = 14) => {
    const list: AccountChannelInfo["models"] = [];
    const seen = new Set<string>();
    for (const pid of providerIds) {
      for (const m of input.runtime.getModels(pid)) {
        const key = `${pid}::${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({
          providerId: pid,
          id: m.id,
          name: m.name,
          contextWindow: m.contextWindow,
          reasoning: m.reasoning === true,
        });
        if (list.length >= limit) return list;
      }
    }
    return list;
  };

  const codexSummary = byId.get("openai-codex");
  const openaiSummary = byId.get("openai");
  const googleAiUltraSummary = byId.get("google-ai-ultra");
  const geminiCliSummary = byId.get(GEMINI_ACCOUNT_PROVIDER_ID);
  const googleSummary = byId.get("google");
  const anthropicSummary = byId.get("anthropic");

  const chatgptConfigured = Boolean(codexSummary?.configured || (openaiSummary?.configured && openaiSummary.authType === "oauth"));
  const geminiConfigured = Boolean(googleAiUltraSummary?.configured || geminiCliSummary?.configured || googleSummary?.configured);
  const claudeConfigured = Boolean(anthropicSummary?.configured);

  return [
    {
      id: "chatgpt",
      titleZh: "ChatGPT 账号订阅",
      titleEn: "ChatGPT Account Subscription",
      tierLabelZh: "ChatGPT Plus / Pro / Team",
      tierLabelEn: "ChatGPT Plus / Pro / Team",
      summaryZh: "通过 OpenAI OAuth 直接复用 ChatGPT Plus/Pro 订阅额度（Codex 订阅端点 + Sign in with ChatGPT），免单独买 API 额度。",
      summaryEn: "Use your ChatGPT Plus/Pro subscription directly via OpenAI OAuth (Codex backend + Sign in with ChatGPT), without separate API billing.",
      primaryProviderId: "openai-codex",
      relatedProviderIds: ["openai-codex", "openai"],
      configured: chatgptConfigured,
      authType: codexSummary?.configured ? "oauth" : openaiSummary?.authType,
      accountHint: codexSummary?.accountHint ?? openaiSummary?.accountHint ?? openaiSummary?.keyMask,
      models: collectModels(["openai-codex", "openai"], 16),
      methods: [
        {
          id: "chatgpt-codex-browser",
          kind: "oauth_browser",
          labelZh: "浏览器登录 ChatGPT (Codex 订阅)",
          labelEn: "Sign in with ChatGPT (Codex)",
          descriptionZh: "打开 OpenAI 官方授权页登录 ChatGPT Plus/Pro，自动回调 localhost:1455 并解锁 Codex 订阅模型。",
          descriptionEn: "Open OpenAI OAuth in browser for ChatGPT Plus/Pro, auto-completing via localhost:1455.",
          providerId: "openai-codex",
          oauthMethod: "browser",
          guideUrl: "https://chatgpt.com",
        },
        {
          id: "chatgpt-codex-device",
          kind: "oauth_device",
          labelZh: "设备码登录 (无回调/远程)",
          labelEn: "Device Code Login (Headless)",
          descriptionZh: "生成一次性设备码，在任意浏览器打开 auth.openai.com/codex/device 输入即可授权。",
          descriptionEn: "Generates a one-time device code for auth.openai.com/codex/device without local callback.",
          providerId: "openai-codex",
          oauthMethod: "device_code",
          guideUrl: "https://auth.openai.com/codex/device",
        },
        {
          id: "chatgpt-openai-oauth",
          kind: "oauth_browser",
          labelZh: "Sign in with ChatGPT (OpenAI 主渠道)",
          labelEn: "Sign in with ChatGPT (OpenAI Responses)",
          descriptionZh: "授权 OpenAI 主通道直接访问 GPT-4.1 / GPT-5 / GPT-5.4 / GPT-6 等全系 Responses API 模型。",
          descriptionEn: "Sign in with ChatGPT on the main OpenAI provider to access GPT-4.1 / GPT-5 / GPT-6 via Responses API.",
          providerId: "openai",
          guideUrl: "https://platform.openai.com",
        },
        {
          id: "chatgpt-codex-cli",
          kind: "cli_import",
          labelZh: "导入本机 Codex CLI 登录态",
          labelEn: "Import Local Codex CLI Auth",
          descriptionZh: "直接复用已在本机登录过的 ~/.codex/auth.json 账号凭证。",
          descriptionEn: "Reuse your existing ~/.codex/auth.json credential from Codex CLI.",
          providerId: "openai-codex",
        },
      ],
      acquisitionStepsZh: [
        "准备已开通 Plus / Pro / Team 订阅的 ChatGPT 账号，并确保海外网络代理（智能分流）已连通 auth.openai.com 与 chatgpt.com。",
        "点击「浏览器登录 ChatGPT」，在弹出页完成登录后自动回传令牌；若在无界面环境，改用「设备码登录」。",
        "若本机已运行过 Codex CLI 登录，可直接点击「导入本机 Codex CLI 登录态」免重新授权。",
        "如需按量 API 计费，也可在下方 OpenAI 提供商卡片粘贴 platform.openai.com/api-keys 的 API Key。",
      ],
      acquisitionStepsEn: [
        "Have an active ChatGPT Plus / Pro / Team account and ensure auth.openai.com & chatgpt.com are reachable (via Smart Proxy if needed).",
        "Click \"Sign in with ChatGPT\" to authorize in your browser (localhost:1455), or use Device Code login on headless environments.",
        "If you already signed into Codex CLI locally, click \"Import Local Codex CLI Auth\" to reuse ~/.codex/auth.json.",
        "For pay-as-you-go API usage, paste an API key from platform.openai.com/api-keys on the OpenAI provider card.",
      ],
      cliDetection: detectLocalCliAuth("openai-codex", input.homeDir),
    },
    {
      id: "gemini",
      titleZh: "Gemini 账号订阅",
      titleEn: "Gemini Account Subscription",
      tierLabelZh: "Google AI Ultra (一键直连) / AI Pro / Gemini CLI",
      tierLabelEn: "Google AI Ultra (1-Click) / AI Pro / Gemini CLI",
      summaryZh: "原生支持 Google AI Ultra 官方 OAuth + PKCE + DPoP 浏览器一键登录（免配置 Client ID），同时兼容 Gemini CLI 账号导入与 Google AI Studio API Key，解锁 Gemini 4 / 3.8 / 3 / 2.5 全系模型。",
      summaryEn: "Built-in Google AI Ultra OAuth + PKCE + DPoP 1-click browser login (no Client ID required), plus Gemini CLI account import and Google AI Studio API Key for Gemini 4 / 3.8 / 3 / 2.5.",
      primaryProviderId: byId.has("google-ai-ultra") ? "google-ai-ultra" : GEMINI_ACCOUNT_PROVIDER_ID,
      relatedProviderIds: ["google-ai-ultra", GEMINI_ACCOUNT_PROVIDER_ID, "google"],
      configured: geminiConfigured,
      authType: googleAiUltraSummary?.configured || geminiCliSummary?.configured ? "oauth" : googleSummary?.authType,
      accountHint: googleAiUltraSummary?.accountHint ?? geminiCliSummary?.accountHint ?? googleSummary?.keyMask,
      models: collectModels(["google-ai-ultra", GEMINI_ACCOUNT_PROVIDER_ID, "google"], 18),
      methods: [
        ...(byId.has("google-ai-ultra")
          ? [
              {
                id: "gemini-ai-ultra-browser",
                kind: "oauth_browser" as const,
                labelZh: "浏览器一键登录 Google AI Ultra 订阅",
                labelEn: "Sign in with Google (AI Ultra)",
                descriptionZh: "通过 Google 官方 OAuth + PKCE + DPoP 协议直接拉起浏览器授权（免自建 Client ID），解锁 Gemini 4 等 AI Ultra 订阅模型。",
                descriptionEn: "Official Google OAuth + PKCE + DPoP browser sign-in (no Client ID needed) for Google AI Ultra subscription models.",
                providerId: "google-ai-ultra",
                guideUrl: "https://one.google.com/about/google-ai-plans/",
              },
            ]
          : []),
        {
          id: "gemini-cli-import",
          kind: "cli_import",
          labelZh: "导入本机 Gemini CLI Google 账号 (AI Pro / 免费)",
          labelEn: "Import Local Gemini CLI Google Account (AI Pro / Free)",
          descriptionZh: "在终端运行 `npx @google/gemini-cli` 完成 Google 账号登录后，一键导入 ~/.gemini/oauth_creds.json 并自动识别订阅项目。",
          descriptionEn: "After running `npx @google/gemini-cli` in terminal to sign in with Google, import ~/.gemini/oauth_creds.json and auto-discover your subscription project.",
          providerId: GEMINI_ACCOUNT_PROVIDER_ID,
          guideUrl: "https://github.com/google-gemini/gemini-cli",
        },
        {
          id: "gemini-aistudio-key",
          kind: "api_key",
          labelZh: "Google AI Studio API Key (免费/按量)",
          labelEn: "Google AI Studio API Key",
          descriptionZh: "登录 aistudio.google.com/apikey 一键生成 Gemini API Key，绑定到内置 Google 渠道。",
          descriptionEn: "Create a free or billed API key at aistudio.google.com/apikey for the built-in Google provider.",
          providerId: "google",
          guideUrl: "https://aistudio.google.com/apikey",
        },
        {
          id: "gemini-token-paste",
          kind: "token_paste",
          labelZh: "粘贴 Google OAuth 令牌 / JSON",
          labelEn: "Paste Google OAuth Token / JSON",
          descriptionZh: "粘贴 `gcloud auth print-access-token` 输出或 oauth_creds.json，立即绑定 Gemini CLI 账号通道。",
          descriptionEn: "Paste a Google OAuth token (`gcloud auth print-access-token`) or oauth_creds.json to activate the Gemini CLI account channel.",
          providerId: GEMINI_ACCOUNT_PROVIDER_ID,
          guideUrl: "https://aistudio.google.com/apikey",
        },
        {
          id: "gemini-browser-oauth",
          kind: "oauth_browser",
          labelZh: "自定义 Google Client ID 登录 (Gemini CLI 通道)",
          labelEn: "Custom Google Client ID OAuth (Gemini CLI)",
          descriptionZh: "使用自建 Google OAuth Desktop Client ID 启动 Gemini CLI Code Assist PKCE 授权。",
          descriptionEn: "Start Gemini CLI Code Assist PKCE browser login with your own Google OAuth Desktop Client ID.",
          providerId: GEMINI_ACCOUNT_PROVIDER_ID,
          oauthMethod: "browser_oauth",
          guideUrl: "https://console.cloud.google.com/apis/credentials",
        },
      ],
      acquisitionStepsZh: [
        "一键直连（Google AI Ultra 订阅）：直接点击「浏览器一键登录 Google AI Ultra 订阅」，无需配置任何 Client ID，浏览器授权后自动回调并启用 Gemini 4 全系模型。",
        "Google 账号 AI Pro / 免费额度：在终端运行 `npx @google/gemini-cli` 登录 Google 账号后，回到方解石点「导入本机 Gemini CLI Google 账号」。",
        "AI Studio API Key（免费/按量）：打开 aistudio.google.com/apikey 创建密钥，填入内置 Google 渠道即可解锁 24 个 Gemini 2.5 / 3 / 4 模型。",
        "网络提示：accounts.google.com、oauth2.googleapis.com 与 generativelanguage.googleapis.com 请在右侧网络代理面板开启「智能分流」或「走系统代理」。",
      ],
      acquisitionStepsEn: [
        "1-Click (Google AI Ultra): Click \"Sign in with Google (AI Ultra)\" — opens browser OAuth + PKCE + DPoP directly with zero Client ID setup.",
        "Google AI Pro / Free quota: Run `npx @google/gemini-cli` in terminal to sign in with Google, then click \"Import Local Gemini CLI Google Account\".",
        "AI Studio API key: Visit aistudio.google.com/apikey to create a Gemini API key and save it on the Google provider card.",
        "Network tip: Ensure Google endpoints are routed via Smart Routing or System Proxy in the Network Proxy panel.",
      ],
      cliDetection: detectLocalCliAuth(GEMINI_ACCOUNT_PROVIDER_ID, input.homeDir),
    },
    {
      id: "claude",
      titleZh: "Claude 账号订阅",
      titleEn: "Claude Account Subscription",
      tierLabelZh: "Claude Pro / Claude Max",
      tierLabelEn: "Claude Pro / Claude Max",
      summaryZh: "通过 Anthropic 官方 OAuth 登录 Claude Pro/Max 订阅账号，或导入 Claude Code 凭证 / Setup Token，畅用 Sonnet / Opus / Haiku 全系模型。",
      summaryEn: "Sign in to your Claude Pro/Max subscription via official Anthropic OAuth, or import Claude Code credentials / setup-token for Sonnet, Opus & Haiku.",
      primaryProviderId: "anthropic",
      relatedProviderIds: ["anthropic"],
      configured: claudeConfigured,
      authType: anthropicSummary?.authType,
      accountHint: anthropicSummary?.accountHint ?? anthropicSummary?.keyMask,
      models: collectModels(["anthropic"], 18),
      methods: [
        {
          id: "claude-browser-oauth",
          kind: "oauth_browser",
          labelZh: "浏览器登录 Claude Pro / Max",
          labelEn: "Sign in with Claude Pro / Max",
          descriptionZh: "打开 claude.ai 官方授权页，登录您的 Claude 订阅账号并自动回调 localhost:53692。",
          descriptionEn: "Opens claude.ai OAuth in browser and automatically completes via localhost:53692.",
          providerId: "anthropic",
          oauthMethod: "browser",
          guideUrl: "https://claude.ai",
        },
        {
          id: "claude-copy-code",
          kind: "oauth_copy_code",
          labelZh: "复制授权码登录 (适合代理/远程)",
          labelEn: "Copy-Code Login (Headless / Proxy)",
          descriptionZh: "浏览器完成授权后复制 Anthropic 页面展示的 code#state 粘贴到方解石完成换签。",
          descriptionEn: "Authorize in browser, then copy the code#state string shown by Anthropic and paste it back.",
          providerId: "anthropic",
          oauthMethod: "copy_code",
          guideUrl: "https://claude.ai",
        },
        {
          id: "claude-cli-import",
          kind: "cli_import",
          labelZh: "导入本机 Claude Code 登录态",
          labelEn: "Import Local Claude Code Auth",
          descriptionZh: "直接导入 ~/.claude/.credentials.json 中的 Claude 订阅登录凭证。",
          descriptionEn: "Import Claude subscription OAuth credentials from ~/.claude/.credentials.json.",
          providerId: "anthropic",
        },
        {
          id: "claude-setup-token",
          kind: "token_paste",
          labelZh: "粘贴 Setup Token (`claude setup-token`)",
          labelEn: "Paste Setup Token (`claude setup-token`)",
          descriptionZh: "在终端运行 `claude setup-token` 获取长期订阅令牌（sk-ant-oat01-...）并粘贴绑定。",
          descriptionEn: "Run `claude setup-token` in terminal to get a long-lived subscription token (sk-ant-oat01-...).",
          providerId: "anthropic",
          guideUrl: "https://console.anthropic.com/settings/keys",
        },
      ],
      acquisitionStepsZh: [
        "准备已开通 Claude Pro 或 Claude Max 的账号，并确认 claude.ai 与 api.anthropic.com 走系统代理。",
        "点击「浏览器登录 Claude Pro / Max」一键授权；若本地回调被拦截，点击「复制授权码登录」并粘贴页面给出的 code#state。",
        "若本机已安装并登录 Claude Code，可直接点「导入本机 Claude Code 登录态」，或在终端执行 `claude setup-token` 后粘贴令牌。",
        "如需企业 API 计费，也可直接在 Anthropic 卡片填入 console.anthropic.com 的 API Key。",
      ],
      acquisitionStepsEn: [
        "Use a Claude Pro or Claude Max account and ensure claude.ai & api.anthropic.com are routed through your proxy.",
        "Click \"Sign in with Claude Pro / Max\" for automatic callback, or use \"Copy-Code Login\" and paste code#state.",
        "If Claude Code is already logged in locally, click \"Import Local Claude Code Auth\" or paste a token from `claude setup-token`.",
        "For pay-as-you-go API billing, enter an Anthropic API key from console.anthropic.com on the Anthropic card.",
      ],
      cliDetection: detectLocalCliAuth("anthropic", input.homeDir),
    },
  ];
}
