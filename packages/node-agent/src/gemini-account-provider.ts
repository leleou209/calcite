/**
 * @calcite/node-agent —— Google Gemini 账号订阅原生 Provider (`google-gemini-cli`)。
 *
 * 覆盖 Google 个人账号 / Google AI Pro / Google AI Ultra / Gemini Code Assist 订阅模型：
 * - 支持通过本机 Gemini CLI 凭证 (`~/.gemini/oauth_creds.json`)、Google OAuth PKCE 或 OAuth Access Token 登录；
 * - 有 Code Assist Project 时走 `cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse`；
 * - 无 Project 的标准 OAuth Bearer Token 回退 `generativelanguage.googleapis.com/v1beta/models/<id>:streamGenerateContent?alt=sse`；
 * - 全程通过 `globalThis.fetch` 发起请求，天然受 Calcite 网络代理与智能分流引擎管辖。
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type JsonObject,
  type Model,
  type OAuthCredential,
  type Provider,
  type ProviderAuthInteraction,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";

export const GEMINI_ACCOUNT_PROVIDER_ID = "google-gemini-cli";
export const GEMINI_CODE_ASSIST_BASE_URL = "https://cloudcode-pa.googleapis.com";
export const GEMINI_GENERATIVE_LANGUAGE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
].join(" ");

export interface GeminiSubscriptionModelSeed {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  input: Array<"text" | "image">;
}

/** Gemini 账号订阅（Google AI Pro / Ultra / Gemini CLI）可用模型目录。 */
export const GEMINI_SUBSCRIPTION_MODELS: readonly GeminiSubscriptionModelSeed[] = [
  { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro (Account)", reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536, input: ["text", "image"] },
  { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash (Account)", reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536, input: ["text", "image"] },
  { id: "gemini-2.5-flash-lite", name: "Gemini 2.5 Flash-Lite (Account)", reasoning: false, contextWindow: 1_048_576, maxTokens: 65_536, input: ["text", "image"] },
  { id: "gemini-3-flash-preview", name: "Gemini 3 Flash Preview (Account)", reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536, input: ["text", "image"] },
  { id: "gemini-3.1-pro-preview", name: "Gemini 3.1 Pro Preview (Account)", reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536, input: ["text", "image"] },
  { id: "gemini-3.1-flash-lite", name: "Gemini 3.1 Flash-Lite (Account)", reasoning: false, contextWindow: 1_048_576, maxTokens: 65_536, input: ["text", "image"] },
  { id: "gemini-3.5-flash", name: "Gemini 3.5 Flash (Account)", reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536, input: ["text", "image"] },
  { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash (Account)", reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536, input: ["text", "image"] },
  { id: "gemini-4-argon", name: "Gemini 4 Argon (Account)", reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536, input: ["text", "image"] },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon (Account)", reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536, input: ["text", "image"] },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen (Account)", reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536, input: ["text", "image"] },
  { id: "gemini-4-neon", name: "Gemini 4 Neon (Account)", reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536, input: ["text", "image"] },
];

export interface GeminiCliCredsParsed {
  access: string;
  refresh: string;
  expires: number;
  projectId?: string;
  email?: string;
  clientId?: string;
  clientSecret?: string;
}

/** 解析本机 Gemini CLI `~/.gemini/oauth_creds.json` 或标准 Google OAuth JSON。 */
export function parseGeminiCliOAuthCredsJson(raw: string): GeminiCliCredsParsed {
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("凭证 JSON 顶层必须是对象");
    }
    obj = parsed as Record<string, unknown>;
  } catch (err) {
    throw new Error(`Gemini CLI 凭证 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`);
  }

  const access = typeof obj.access_token === "string"
    ? obj.access_token.trim()
    : typeof obj.access === "string"
      ? obj.access.trim()
      : "";
  const refresh = typeof obj.refresh_token === "string"
    ? obj.refresh_token.trim()
    : typeof obj.refresh === "string"
      ? obj.refresh.trim()
      : "";
  if (!access && !refresh) {
    throw new Error("Gemini 凭证缺少 access_token 或 refresh_token");
  }
  const expiresRaw = typeof obj.expiry_date === "number"
    ? obj.expiry_date
    : typeof obj.expires === "number"
      ? obj.expires
      : Date.now() + 50 * 60 * 1000;
  const projectId = typeof obj.projectId === "string"
    ? obj.projectId.trim()
    : typeof obj.project_id === "string"
      ? obj.project_id.trim()
      : typeof obj.cloudaicompanionProject === "string"
        ? obj.cloudaicompanionProject.trim()
        : undefined;
  const email = typeof obj.email === "string" ? obj.email.trim() : undefined;
  const clientId = typeof obj.client_id === "string" ? obj.client_id.trim() : undefined;
  const clientSecret = typeof obj.client_secret === "string" ? obj.client_secret.trim() : undefined;

  return {
    access: access || refresh,
    refresh,
    expires: expiresRaw,
    ...(projectId ? { projectId } : {}),
    ...(email ? { email } : {}),
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
  };
}

/** 调用 Gemini Code Assist `loadCodeAssist` 探测用户的订阅项目 ID 与层级。 */
export async function discoverGeminiCodeAssistProject(
  accessToken: string,
  opts?: { baseUrl?: string; signal?: AbortSignal },
): Promise<{ projectId?: string; tier?: string }> {
  const baseUrl = (opts?.baseUrl ?? GEMINI_CODE_ASSIST_BASE_URL).replace(/\/+$/, "");
  const timeoutSignal = AbortSignal.timeout(2500);
  const combinedSignal = opts?.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  const res = await fetch(`${baseUrl}/v1internal:loadCodeAssist`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "User-Agent": "google-cloud-sdk vscode_cloudshelleditor/0.1",
      "X-Goog-Api-Client": "gl-node/22.0.0",
    },
    body: JSON.stringify({
      metadata: {
        ideType: "IDE_UNSPECIFIED",
        platform: "PLATFORM_UNSPECIFIED",
        pluginType: "GEMINI",
      },
    }),
    signal: combinedSignal,
  });
  if (!res.ok) return {};
  const data = (await res.json().catch(() => ({}))) as {
    cloudaicompanionProject?: string | { id?: string };
    currentTier?: { id?: string; name?: string };
  };
  const projectId = typeof data.cloudaicompanionProject === "string"
    ? data.cloudaicompanionProject.trim()
    : typeof data.cloudaicompanionProject?.id === "string"
      ? data.cloudaicompanionProject.id.trim()
      : undefined;
  const tier = data.currentTier?.name ?? data.currentTier?.id;
  return { ...(projectId ? { projectId } : {}), ...(tier ? { tier } : {}) };
}

function defaultGeminiCliCredsPath(): string {
  return join(homedir(), ".gemini", "oauth_creds.json");
}

function generatePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function parseGoogleAuthInput(raw: string): { code?: string; state?: string } {
  const v = raw.trim();
  if (!v) return {};
  try {
    const u = new URL(v);
    return {
      code: u.searchParams.get("code") ?? undefined,
      state: u.searchParams.get("state") ?? undefined,
    };
  } catch {
    return { code: v };
  }
}

async function startLocalGoogleCallback(
  expectedState: string,
  signal: AbortSignal,
): Promise<{ redirectUri: string; result: Promise<string>; close: () => void } | undefined> {
  return new Promise((resolveServer) => {
    let settled = false;
    let resolveCode!: (code: string) => void;
    let rejectCode!: (err: Error) => void;
    const result = new Promise<string>((res, rej) => {
      resolveCode = res;
      rejectCode = rej;
    });

    const server = http.createServer((req, res) => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname !== "/oauth2callback") {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not Found");
          return;
        }
        const err = url.searchParams.get("error");
        if (err) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<h3>Google authorization failed: ${err}</h3>`);
          if (!settled) {
            settled = true;
            rejectCode(new Error(`Google OAuth error: ${err}`));
          }
          return;
        }
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        if (!code || (state && state !== expectedState)) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<h3>Invalid OAuth callback parameters.</h3>");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>Gemini account connected to Calcite. You may close this tab.</h3>");
        if (!settled) {
          settled = true;
          resolveCode(code);
        }
      } catch {
        res.writeHead(500);
        res.end();
      }
    });

    const close = () => {
      try { server.close(); } catch { /* ignore */ }
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
    };
    signal.addEventListener("abort", () => {
      close();
      if (!settled) {
        settled = true;
        rejectCode(new Error("Login cancelled"));
      }
    }, { once: true });

    server.once("error", () => resolveServer(undefined));
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        close();
        resolveServer(undefined);
        return;
      }
      resolveServer({
        redirectUri: `http://127.0.0.1:${addr.port}/oauth2callback`,
        result,
        close,
      });
    });
  });
}

async function loginGeminiAccount(interaction: ProviderAuthInteraction, baseUrl?: string): Promise<OAuthCredential> {
  const method = await interaction.prompt({
    type: "select",
    message: "Select Gemini account login method:",
    options: [
      { id: "import_cli", label: "Import local Gemini CLI login (~/.gemini/oauth_creds.json)" },
      { id: "access_token", label: "Paste Google OAuth access token (gcloud / Gemini CLI)" },
      { id: "browser_oauth", label: "Google Browser OAuth (PKCE with Google OAuth Client ID)" },
    ],
  });

  if (method === "import_cli") {
    const credsPath = defaultGeminiCliCredsPath();
    if (!existsSync(credsPath)) {
      throw new Error(`未检测到本机 Gemini CLI 登录凭证（${credsPath}），请先在终端运行 gemini 完成 Google 账号登录，或改用粘贴 OAuth Token。`);
    }
    interaction.notify({ type: "progress", message: "正在读取本机 Gemini CLI 凭证并检测 Code Assist 订阅项目…" });
    const parsed = parseGeminiCliOAuthCredsJson(readFileSync(credsPath, "utf8"));
    let projectId = parsed.projectId;
    let tier: string | undefined;
    if (!projectId) {
      const discovered = await discoverGeminiCodeAssistProject(parsed.access, { baseUrl, signal: interaction.signal }).catch(() => ({} as { projectId?: string; tier?: string }));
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

  if (method === "access_token") {
    const token = (
      await interaction.prompt({
        type: "secret",
        message: "Paste Google OAuth access token (e.g. from `gcloud auth print-access-token` or Gemini CLI):",
        placeholder: "ya29.a0...",
        signal: interaction.signal,
      })
    ).trim();
    if (!token) throw new Error("Google OAuth access token 不能为空");
    const discovered = await discoverGeminiCodeAssistProject(token, { baseUrl, signal: interaction.signal }).catch(() => ({} as { projectId?: string; tier?: string }));
    return {
      type: "oauth",
      access: token,
      refresh: "",
      expires: Date.now() + 55 * 60 * 1000,
      source: "manual_token",
      ...(discovered.projectId ? { projectId: discovered.projectId } : {}),
      ...(discovered.tier ? { tier: discovered.tier } : {}),
    };
  }

  if (method === "browser_oauth") {
    const envClientId = process.env.CALCITE_GOOGLE_OAUTH_CLIENT_ID?.trim() || process.env.GOOGLE_OAUTH_CLIENT_ID?.trim();
    const envClientSecret = process.env.CALCITE_GOOGLE_OAUTH_CLIENT_SECRET?.trim() || process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() || undefined;
    let clientId = envClientId || "";
    let clientSecret = envClientSecret;
    if (!clientId) {
      const rawInput = (
        await interaction.prompt({
          type: "text",
          message: "请输入 Google OAuth Desktop Client ID（如需同时填 Secret 可用 clientId::clientSecret，或设置环境变量 CALCITE_GOOGLE_OAUTH_CLIENT_ID）：",
          placeholder: "1234567890-xxxx.apps.googleusercontent.com 或 clientId::clientSecret",
          signal: interaction.signal,
        })
      ).trim();
      if (rawInput.includes("::")) {
        const [cid, csec] = rawInput.split("::", 2);
        clientId = (cid ?? "").trim();
        clientSecret = (csec ?? "").trim() || clientSecret;
      } else {
        clientId = rawInput;
      }
    }
    if (!clientId) throw new Error("Google OAuth Client ID 不能为空");

    const { verifier, challenge } = generatePkce();
    const state = randomBytes(16).toString("hex");
    const cb = await startLocalGoogleCallback(state, interaction.signal);
    const redirectUri = cb?.redirectUri ?? "http://127.0.0.1:8085/oauth2callback";

    const authUrl = new URL(GOOGLE_AUTH_URL);
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", GOOGLE_SCOPES);
    authUrl.searchParams.set("access_type", "offline");
    authUrl.searchParams.set("prompt", "consent");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", state);

    interaction.notify({
      type: "auth_url",
      url: authUrl.toString(),
      instructions: "Complete Google sign-in in your browser. If the callback does not complete automatically, paste the final redirect URL or authorization code.",
    });

    const manualAbort = new AbortController();
    const manualPromise = interaction
      .prompt({
        type: "manual_code",
        message: "Complete sign-in in your browser, or paste the callback URL / code:",
        placeholder: redirectUri,
        signal: AbortSignal.any([manualAbort.signal, interaction.signal]),
      })
      .then((input) => {
        const parsed = parseGoogleAuthInput(input);
        if (parsed.state && parsed.state !== state) throw new Error("Google OAuth state mismatch");
        if (!parsed.code) throw new Error("Missing Google OAuth authorization code");
        return parsed.code;
      });

    try {
      const code = cb ? await Promise.race([cb.result, manualPromise]) : await manualPromise;
      interaction.notify({ type: "progress", message: "正在换取 Google OAuth 令牌并探测 Gemini 订阅项目…" });
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
      });
      const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: interaction.signal,
      });
      if (!tokenRes.ok) {
        const text = await tokenRes.text().catch(() => "");
        throw new Error(`Google token exchange failed (${tokenRes.status}): ${text.slice(0, 200)}`);
      }
      const tokenJson = (await tokenRes.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      };
      if (!tokenJson.access_token) throw new Error("Google token response missing access_token");
      const discovered = await discoverGeminiCodeAssistProject(tokenJson.access_token, { baseUrl, signal: interaction.signal }).catch(() => ({} as { projectId?: string; tier?: string }));
      return {
        type: "oauth",
        access: tokenJson.access_token,
        refresh: tokenJson.refresh_token ?? "",
        expires: Date.now() + (tokenJson.expires_in ?? 3600) * 1000 - 3 * 60 * 1000,
        clientId,
        ...(clientSecret ? { clientSecret } : {}),
        ...(discovered.projectId ? { projectId: discovered.projectId } : {}),
        ...(discovered.tier ? { tier: discovered.tier } : {}),
        source: "browser_oauth",
      };
    } finally {
      manualAbort.abort();
      cb?.close();
    }
  }

  throw new Error(`不支持的 Gemini 登录方式：${method}`);
}

async function refreshGeminiCredential(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
  // 1. 若来源于本机 Gemini CLI 且本地文件已被外部 CLI 续签，直接同步较新令牌
  if (credential.source === "gemini_cli") {
    const credsPath = defaultGeminiCliCredsPath();
    if (existsSync(credsPath)) {
      try {
        const fresh = parseGeminiCliOAuthCredsJson(readFileSync(credsPath, "utf8"));
        if (fresh.expires > Date.now() + 60_000) {
          return {
            ...credential,
            access: fresh.access,
            refresh: fresh.refresh || credential.refresh,
            expires: fresh.expires,
          };
        }
      } catch {
        /* fallback to token refresh */
      }
    }
  }

  const clientId = typeof credential.clientId === "string" && credential.clientId.trim()
    ? credential.clientId.trim()
    : process.env.CALCITE_GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = typeof credential.clientSecret === "string" && credential.clientSecret.trim()
    ? credential.clientSecret.trim()
    : process.env.CALCITE_GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  if (!credential.refresh || !clientId) {
    // 无法自动续签时，保留既有凭证由请求侧报错并提示重新登录/导入
    return credential;
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: credential.refresh,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
  });
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Gemini OAuth 令牌续签失败（HTTP ${res.status}）：${text.slice(0, 180)}`);
  }
  const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error("Gemini OAuth 令牌续签响应缺少 access_token");
  return {
    ...credential,
    access: data.access_token,
    refresh: data.refresh_token || credential.refresh,
    expires: Date.now() + (data.expires_in ?? 3600) * 1000 - 3 * 60 * 1000,
  };
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string") {
        return (part as { text: string }).text;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function buildGeminiContentsFromContext(context: TranscriptContext): {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }>;
} {
  const systemParts: string[] = [];
  const contents: Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> = [];

  for (const msg of context.messages as ReadonlyArray<Record<string, unknown>>) {
    const role = String(msg.role ?? "user");
    if (role === "system" || role === "developer") {
      const txt = extractTextFromMessageContent(msg.content);
      if (txt.trim()) systemParts.push(txt);
      continue;
    }
    if (role === "toolResult") {
      const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
      const resultText = extractTextFromMessageContent(msg.content);
      contents.push({
        role: "user",
        parts: [{ functionResponse: { name: toolName, response: { output: resultText } } }],
      });
      continue;
    }
    const parts: Array<Record<string, unknown>> = [];
    if (typeof msg.content === "string") {
      if (msg.content.length > 0) parts.push({ text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content as Array<Record<string, unknown>>) {
        if (block.type === "text" && typeof block.text === "string") {
          parts.push({ text: block.text });
        } else if (block.type === "image" && typeof block.data === "string") {
          parts.push({
            inlineData: {
              mimeType: typeof block.mimeType === "string" ? block.mimeType : "image/png",
              data: block.data,
            },
          });
        } else if (block.type === "toolCall" && typeof block.name === "string") {
          parts.push({
            functionCall: {
              name: block.name,
              args: block.arguments && typeof block.arguments === "object" ? block.arguments : {},
            },
          });
        }
      }
    }
    if (parts.length === 0) continue;
    contents.push({
      role: role === "assistant" ? "model" : "user",
      parts,
    });
  }

  return {
    ...(systemParts.length > 0 ? { systemInstruction: { parts: [{ text: systemParts.join("\n\n") }] } } : {}),
    contents,
  };
}

function streamGeminiAccountRequest(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions & { apiKey?: string; headers?: Record<string, string>; fetch?: typeof globalThis.fetch },
): AssistantMessageEventStream {
  const eventStream = createAssistantMessageEventStream();

  (async () => {
    const output: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };

    try {
      const headersRecord = (options?.headers ?? {}) as Record<string, string>;
      const authHeader = headersRecord.Authorization || headersRecord.authorization;
      const accessToken = authHeader?.replace(/^Bearer\s+/i, "").trim() || options?.apiKey?.trim();
      if (!accessToken) {
        throw new Error("Gemini 账号尚未登录，请先在「模型提供商 → 账号订阅渠道」登录或导入 Gemini CLI 凭证");
      }

      const projectId = headersRecord["x-calcite-gemini-project"]?.trim() || undefined;
      const { systemInstruction, contents } = buildGeminiContentsFromContext(context);
      const generationConfig: Record<string, unknown> = {};
      if (typeof options?.maxTokens === "number" && options.maxTokens > 0) {
        generationConfig.maxOutputTokens = options.maxTokens;
      }
      if (typeof options?.temperature === "number") {
        generationConfig.temperature = options.temperature;
      }

      const innerRequest: Record<string, unknown> = {
        contents,
        ...(systemInstruction ? { systemInstruction } : {}),
        ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
      };

      const requestFetch = options?.fetch ?? globalThis.fetch;
      const customBase = model.baseUrl?.replace(/\/+$/, "");
      const useCodeAssist = Boolean(projectId) || (customBase?.includes("cloudcode-pa") ?? false);

      const endpoint = useCodeAssist
        ? `${customBase || GEMINI_CODE_ASSIST_BASE_URL}/v1internal:streamGenerateContent?alt=sse`
        : `${customBase || GEMINI_GENERATIVE_LANGUAGE_BASE_URL}/models/${encodeURIComponent(model.id)}:streamGenerateContent?alt=sse`;

      const body = useCodeAssist
        ? JSON.stringify({
            project: projectId ?? "",
            model: model.id,
            request: innerRequest,
            userAgent: "calcite",
          })
        : JSON.stringify(innerRequest);

      const response = await requestFetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          ...(useCodeAssist
            ? {
                "User-Agent": "google-cloud-sdk vscode_cloudshelleditor/0.1",
                "X-Goog-Api-Client": "gl-node/22.0.0",
              }
            : {}),
        },
        body,
        signal: options?.signal,
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => "");
        throw new Error(`Gemini 账号通道请求失败（HTTP ${response.status}）：${errBody.slice(0, 260)}`);
      }

      eventStream.push({ type: "start", partial: output });

      let textBlockIndex = -1;
      let thinkingBlockIndex = -1;
      let toolCounter = 0;

      const processPayload = (rawJson: string) => {
        const trimmed = rawJson.trim();
        if (!trimmed || trimmed === "[DONE]") return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        const envelope = (parsed.response && typeof parsed.response === "object"
          ? parsed.response
          : parsed) as {
          candidates?: Array<{
            content?: { parts?: Array<{ text?: string; thought?: boolean; functionCall?: { name?: string; args?: Record<string, unknown> } }> };
            finishReason?: string;
          }>;
          usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
        };

        if (envelope.usageMetadata) {
          output.usage.input = envelope.usageMetadata.promptTokenCount ?? output.usage.input;
          output.usage.output = envelope.usageMetadata.candidatesTokenCount ?? output.usage.output;
          output.usage.totalTokens = envelope.usageMetadata.totalTokenCount ?? (output.usage.input + output.usage.output);
        }

        const candidate = envelope.candidates?.[0];
        const parts = candidate?.content?.parts ?? [];
        for (const part of parts) {
          if (typeof part.text === "string" && part.text.length > 0) {
            if (part.thought) {
              if (thinkingBlockIndex === -1) {
                thinkingBlockIndex = output.content.length;
                output.content.push({ type: "thinking", thinking: "" });
                eventStream.push({ type: "thinking_start", contentIndex: thinkingBlockIndex, partial: output });
              }
              const blk = output.content[thinkingBlockIndex] as { type: "thinking"; thinking: string };
              blk.thinking += part.text;
              eventStream.push({ type: "thinking_delta", contentIndex: thinkingBlockIndex, delta: part.text, partial: output });
            } else {
              if (textBlockIndex === -1) {
                textBlockIndex = output.content.length;
                output.content.push({ type: "text", text: "" });
                eventStream.push({ type: "text_start", contentIndex: textBlockIndex, partial: output });
              }
              const blk = output.content[textBlockIndex] as { type: "text"; text: string };
              blk.text += part.text;
              eventStream.push({ type: "text_delta", contentIndex: textBlockIndex, delta: part.text, partial: output });
            }
          } else if (part.functionCall?.name) {
            const callId = `gemini_call_${++toolCounter}`;
            const args = (part.functionCall.args ?? {}) as JsonObject;
            const idx = output.content.length;
            const callBlock = {
              type: "toolCall" as const,
              id: callId,
              name: part.functionCall.name,
              arguments: args,
            };
            output.content.push(callBlock);
            eventStream.push({ type: "toolcall_start", contentIndex: idx, partial: output });
            eventStream.push({ type: "toolcall_end", contentIndex: idx, toolCall: callBlock, partial: output });
            output.stopReason = "toolUse";
          }
        }
        if (candidate?.finishReason === "MAX_TOKENS") {
          output.stopReason = "length";
        }
      };

      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("text/event-stream") && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (line.startsWith("data:")) {
              processPayload(line.slice(5));
            }
          }
        }
        if (buffer.startsWith("data:")) {
          processPayload(buffer.slice(5));
        }
      } else {
        const text = await response.text();
        if (text.trim().startsWith("[")) {
          const arr = JSON.parse(text) as unknown[];
          for (const item of arr) processPayload(JSON.stringify(item));
        } else {
          processPayload(text);
        }
      }

      if (thinkingBlockIndex !== -1) {
        const blk = output.content[thinkingBlockIndex] as { type: "thinking"; thinking: string };
        eventStream.push({ type: "thinking_end", contentIndex: thinkingBlockIndex, content: blk.thinking, partial: output });
      }
      if (textBlockIndex !== -1) {
        const blk = output.content[textBlockIndex] as { type: "text"; text: string };
        eventStream.push({ type: "text_end", contentIndex: textBlockIndex, content: blk.text, partial: output });
      }

      eventStream.push({
        type: "done",
        reason: output.stopReason === "toolUse" ? "toolUse" : output.stopReason === "length" ? "length" : "stop",
        message: output,
      });
      eventStream.end();
    } catch (err) {
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = err instanceof Error ? err.message : String(err);
      eventStream.push({
        type: "error",
        reason: output.stopReason === "aborted" ? "aborted" : "error",
        error: output,
      });
      eventStream.end();
    }
  })();

  return eventStream;
}

export function createGeminiAccountProvider(opts?: { baseUrl?: string }): Provider {
  const baseUrl = opts?.baseUrl ?? GEMINI_CODE_ASSIST_BASE_URL;
  const models: Model<Api>[] = GEMINI_SUBSCRIPTION_MODELS.map((seed) => ({
    id: seed.id,
    name: seed.name,
    api: "google-generative-ai",
    provider: GEMINI_ACCOUNT_PROVIDER_ID,
    baseUrl,
    reasoning: seed.reasoning,
    input: seed.input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: seed.contextWindow,
    maxTokens: seed.maxTokens,
  }));

  return {
    id: GEMINI_ACCOUNT_PROVIDER_ID,
    name: "Google Gemini (Account Subscription)",
    baseUrl,
    auth: {
      oauth: {
        name: "Google Gemini (AI Pro / Ultra / Gemini CLI)",
        isSubscription: true,
        loginLabel: "Sign in with Google / Gemini CLI",
        login: (interaction) => loginGeminiAccount(interaction, baseUrl),
        refresh: refreshGeminiCredential,
        async toAuth(credential: OAuthCredential) {
          const projectId = typeof credential.projectId === "string" ? credential.projectId : undefined;
          return {
            apiKey: credential.access,
            headers: {
              Authorization: `Bearer ${credential.access}`,
              ...(projectId ? { "x-calcite-gemini-project": projectId } : {}),
            },
          };
        },
      },
    },
    getModels: () => models,
    stream: (model, context, options) => streamGeminiAccountRequest(model, context, options as never),
    streamSimple: (model, context, options) => streamGeminiAccountRequest(model, context, options as never),
  };
}
