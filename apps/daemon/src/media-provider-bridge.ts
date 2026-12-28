/**
 * @calcite/daemon —— 真实图像 / 视频媒体生成 Provider 桥接层（Track E2）。
 *
 * 将 `MediaGenNodeExecutor` 的 `MediaGeneratorFn` 回调对接到 `CalciteModelService`：
 * - 统一通过 `modelService.listProviders()` / `modelService.getRuntime().getAuth()` 解析已配置的提供商、密钥与端点；
 * - 图像生成支持 Google Gemini 原生路径（`:predict` Imagen 与 `:generateContent` 图像模态）以及 OpenAI 兼容路径（`/images/generations`，同时兼容 `b64_json` 与有界 `url` 下载）；
 * - 视频生成支持 Gemini Veo 与 OpenAI 兼容视频端点；未配置视频能力时诚实 fail-loud 抛出 `MEDIA_PROVIDER_NOT_CONFIGURED`，绝不伪造文本充当视频；
 * - 所有产物原子落盘至工作区安全目录（严格防路径穿越 / 符号链接逃逸），所有报错经 `redactErrorSecrets` 脱敏。
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  assertSafeFileComponent,
  assertSafeRelativePath,
  redactErrorSecrets,
  resolveWithin,
  type MediaAttachment,
  type ProviderSummary,
} from "@calcite/contract";
import type {
  CalciteModelService,
  MediaGenInvocation,
  MediaGenOutput,
  MediaGeneratorFn,
} from "@calcite/node-agent";
import {
  getProcessSupervisor,
  maxImagesPerRequestForModel,
  resolveFfmpegPath,
  runFfmpegBuffer,
} from "@calcite/node-agent";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_IMAGE_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_AUDIO_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const MAX_REF_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_MEDIA_COUNT = 8;

const IMAGE_MODEL_RE =
  /(?:imagen|image|dall-e|flux|sdxl|sd3|midjourney|kolors|cogview|ideogram|recraft|qwen-image)/i;
const VIDEO_MODEL_RE =
  /(?:veo|sora|video|kling|runway|luma|wan\d|wan-|cogvideo|hailuo|vidu|seedance)/i;
const AUDIO_MODEL_RE =
  /(?:tts|speech|cosyvoice|fish-speech|bark|kokoro|gpt-4o-mini-tts)/i;

const NO_PROVIDER_ERROR =
  "MEDIA_PROVIDER_NOT_CONFIGURED: 尚未配置支持绘图/视频生成的模型提供商或 API Key，请在「设置 → 模型与路由」配置 OpenAI / Gemini / 兼容绘图接口后重试";
const NO_VIDEO_PROVIDER_ERROR =
  "MEDIA_PROVIDER_NOT_CONFIGURED: 当前提供商暂不支持直接视频生成，请在设置中配置支持视频生成的模型接口（如 Veo / 兼容视频端点）或接入对应 MCP 服务";
const NO_AUDIO_PROVIDER_ERROR =
  "MEDIA_PROVIDER_NOT_CONFIGURED: 当前未配置支持语音合成（TTS）的模型提供商；请在设置中配置支持 /audio/speech 的提供商，或将节点 provider 设为 local_tts 使用本机离线语音合成";

export interface MediaGeneratorBridgeOptions {
  modelService: CalciteModelService;
  fetchImpl?: typeof fetch;
  /** 单次媒体生成请求超时（毫秒，默认 120s）。 */
  timeoutMs?: number;
  /**
   * SiliconFlow `image_size` 覆盖钩子（按模型/请求返回合法宽高字符串，例如 `"1024x1024"`）。
   * 返回 `undefined` 时回退 `mapResolution`；节点侧也可直接填写 `mediaGen.resolution`（`WxH`）逐次指定，
   * 从而兼容不同 SiliconFlow 模型各自支持的尺寸集合，不写死白名单。
   */
  siliconFlowImageSize?: (modelId: string, req: MediaGenInvocation) => string | undefined;
  /** Wave B (AI-5)：宿主独占 `secret://<id>` 运行期解析钩子（零明文落盘）。 */
  resolveSecretString?: (raw: string) => string;
}

interface ResolvedMediaTarget {
  providerId: string;
  providerKind: "builtin" | "custom";
  api?: string;
  baseUrl: string;
  apiKey: string;
  headers: Record<string, string>;
  modelId: string;
  isGoogle: boolean;
  isSiliconFlow: boolean;
}

interface DecodedMediaBlob {
  bytes: Buffer;
  mimeType: string;
  note?: string;
}

/** 统一错误脱敏：除标准正则外，额外抹除当前调用所使用的字面量 API Key。 */
function redactBridgeError(text: string, apiKey?: string): string {
  let out = text;
  if (apiKey && apiKey.length >= 4) {
    out = out.split(apiKey).join("[REDACTED]");
  }
  out = out.replace(/([?&]key=)[^&\s]+/gi, "$1[REDACTED]");
  return redactErrorSecrets(out);
}

function defaultBaseUrlFor(providerId: string): string {
  const lower = providerId.toLowerCase();
  if (lower === "google" || lower === "gemini") {
    return "https://generativelanguage.googleapis.com/v1beta";
  }
  if (lower === "openai" || lower === "openai-responses") {
    return "https://api.openai.com/v1";
  }
  if (lower === "siliconflow") {
    return "https://api.siliconflow.cn/v1";
  }
  return "";
}

function isGoogleProviderInfo(providerId: string, api?: string, baseUrl?: string): boolean {
  const lower = providerId.toLowerCase();
  if (lower === "google" || lower === "gemini") return true;
  if (api === "google-generative-ai") return true;
  if (baseUrl && baseUrl.toLowerCase().includes("generativelanguage.googleapis.com")) return true;
  return false;
}

/** SiliconFlow 官方图像接口与 OpenAI 兼容接口语义不同（`image_size` / `batch_size` / `images[].url`）。 */
function isSiliconFlowProviderInfo(providerId: string, baseUrl?: string): boolean {
  if (providerId.trim().toLowerCase() === "siliconflow") return true;
  return (baseUrl ?? "").toLowerCase().includes("siliconflow.cn");
}

/** SiliconFlow 图像端点：baseUrl 已带版本段（`/v1`）时直接拼接，否则补全 `/v1`。 */
function siliconFlowImagesEndpoint(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return /\/v\d+[a-z]*$/i.test(base) ? `${base}/images/generations` : `${base}/v1/images/generations`;
}

/** 提取 Provider 错误响应中的可读 message（SiliconFlow 常见 `{ code, message }` 或 `{ error: { message } }`）。 */
function extractProviderErrorMessage(rawText: string): string {
  const compact = rawText.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    const errorField = parsed.error;
    const candidates: unknown[] = [
      parsed.message,
      parsed.msg,
      parsed.detail,
      typeof errorField === "object" && errorField !== null
        ? (errorField as Record<string, unknown>).message
        : errorField,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim() !== "") {
        return candidate.trim().slice(0, 300);
      }
    }
  } catch {
    /* 非 JSON 响应：回退到原始文本片段 */
  }
  return compact.slice(0, 300);
}

function pickFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function isAutoEligibleProvider(p: ProviderSummary): boolean {
  if (!p.configured) return false;
  if (isGoogleProviderInfo(p.id, p.api, p.baseUrl)) return true;
  if (p.id === "openai" || p.id === "openai-responses") return true;
  if (p.kind === "custom" && p.api !== "anthropic-messages" && Boolean(p.baseUrl?.trim())) {
    return true;
  }
  return false;
}

function copyStringHeaders(
  target: Record<string, string>,
  source: Record<string, unknown> | undefined,
): void {
  if (!source) return;
  for (const [k, v] of Object.entries(source)) {
    if (typeof v === "string" && v.trim() !== "") {
      target[k] = v;
    }
  }
}

/** 根据宽高比 / 分辨率映射 OpenAI 兼容 `size` 参数。 */
export function mapResolution(aspectRatio?: string, resolution?: string, modelId?: string): string {
  const rawRes = resolution?.trim();
  if (rawRes && /^\d{2,5}x\d{2,5}$/i.test(rawRes)) {
    return rawRes.toLowerCase();
  }
  const isDalle3 = Boolean(modelId && /dall-e-3/i.test(modelId));
  const ratio = aspectRatio?.trim();
  if (ratio === "16:9" || ratio === "3:2" || ratio === "4:3" || ratio === "21:9") {
    return isDalle3 ? "1792x1024" : "1536x1024";
  }
  if (ratio === "9:16" || ratio === "2:3" || ratio === "3:4") {
    return isDalle3 ? "1024x1792" : "1024x1536";
  }
  if (rawRes && /^(2k|4k)$/i.test(rawRes)) {
    return isDalle3 ? "1792x1024" : "1536x1024";
  }
  return "1024x1024";
}

/** 结合魔数与显式声明推断媒体 MIME 类型。 */
function inferMimeType(bytes: Buffer, declared?: string, fallback = "image/png"): string {
  const cleanDeclared = declared?.split(";")[0]?.trim().toLowerCase();
  if (cleanDeclared && cleanDeclared !== "application/octet-stream" && cleanDeclared.includes("/")) {
    return cleanDeclared;
  }
  if (bytes.length >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return "image/png";
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return "image/jpeg";
    }
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
      return "image/gif";
    }
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return "image/webp";
    }
    if (bytes.length >= 8 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
      return "video/mp4";
    }
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      return "video/webm";
    }
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x41 &&
      bytes[10] === 0x56 &&
      bytes[11] === 0x45
    ) {
      return "audio/wav";
    }
    if (
      (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
      (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
    ) {
      return "audio/mpeg";
    }
    if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
      return "audio/ogg";
    }
    if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
      return "audio/flac";
    }
  }
  return fallback;
}

function extensionForMime(mimeType: string, fallbackKind: "image" | "video" | "audio"): string {
  switch (mimeType.toLowerCase()) {
    case "image/png":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/svg+xml":
      return "svg";
    case "video/mp4":
      return "mp4";
    case "video/webm":
      return "webm";
    case "video/quicktime":
      return "mov";
    case "audio/mpeg":
    case "audio/mp3":
      return "mp3";
    case "audio/wav":
    case "audio/x-wav":
    case "audio/wave":
      return "wav";
    case "audio/ogg":
      return "ogg";
    case "audio/flac":
      return "flac";
    case "audio/aac":
    case "audio/mp4":
      return "m4a";
    default:
      return fallbackKind === "video" ? "mp4" : fallbackKind === "audio" ? "mp3" : "png";
  }
}

function sanitizeNodeUid(nodeUid: string): string {
  const cleaned = nodeUid
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 48);
  const candidate = cleaned || "media";
  try {
    assertSafeFileComponent(candidate, "nodeUid");
    return candidate;
  } catch {
    return "media";
  }
}

/** 严格校验 `outputDir` 必须留在 `req.cwd` 内（阻断绝对路径、.. 路径穿越、符号链接逃逸与 .git）。 */
function resolveSafeOutputDir(cwd: string, rawOutputDir?: string): { cwdReal: string; targetDir: string } {
  const resolvedCwd = resolve(cwd);
  const cwdReal = existsSync(resolvedCwd) ? realpathSync(resolvedCwd) : resolvedCwd;
  const relDir = (rawOutputDir?.trim() || ".calcite/media-gen").replace(/\\/g, "/");

  try {
    assertSafeRelativePath(relDir, "outputDir");
  } catch {
    throw new Error(`SANDBOX_PATH_DENIED: outputDir 不允许路径穿越或绝对路径（${relDir}）`);
  }

  const firstSeg = relDir.split("/").filter(Boolean)[0]?.toLowerCase();
  if (firstSeg === ".git") {
    throw new Error(`SANDBOX_PATH_DENIED: outputDir 禁止写入受保护目录（${relDir}）`);
  }

  const candidate = resolve(cwdReal, relDir);
  if (candidate !== cwdReal) {
    try {
      resolveWithin(cwdReal, candidate);
    } catch {
      throw new Error(`SANDBOX_PATH_DENIED: outputDir 路径穿越超出工作区根目录（${relDir}）`);
    }
  }

  let ancestor = candidate;
  while (!existsSync(ancestor)) {
    try {
      if (lstatSync(ancestor).isSymbolicLink()) {
        throw new Error(`SANDBOX_PATH_DENIED: outputDir 包含悬空符号链接（${relDir}）`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }

  const ancestorReal = existsSync(ancestor) ? realpathSync(ancestor) : ancestor;
  if (ancestorReal !== cwdReal) {
    try {
      resolveWithin(cwdReal, ancestorReal);
    } catch {
      throw new Error(`SANDBOX_PATH_DENIED: outputDir 符号链接逃出工作区根目录（${relDir}）`);
    }
  }

  const tail = relative(ancestor, candidate);
  const targetDir = tail ? join(ancestorReal, tail) : ancestorReal;
  if (targetDir !== cwdReal) {
    try {
      resolveWithin(cwdReal, targetDir);
    } catch {
      throw new Error(`SANDBOX_PATH_DENIED: outputDir 路径逃出工作区根目录（${relDir}）`);
    }
  }

  return { cwdReal, targetDir };
}

/** 原子写入二进制文件（临时文件 + rename，失败自动清理临时文件）。 */
function atomicWriteBinary(targetPath: string, bytes: Buffer): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, bytes);
  try {
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* ignore cleanup failure */
    }
    throw err;
  }
}

/** 有界下载远端媒体文件（强制 http/https 协议校验 + 流式字节上限）。 */
async function downloadBoundedBytes(
  fetchImpl: typeof fetch,
  rawUrl: string,
  maxBytes: number,
  signal: AbortSignal,
  apiKey?: string,
  extraHeaders?: Record<string, string>,
): Promise<{ bytes: Buffer; contentType?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`媒体下载地址非法：${redactBridgeError(rawUrl, apiKey)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`媒体下载地址仅允许 http/https 协议：${parsed.protocol}`);
  }

  const res = await fetchImpl(parsed.toString(), {
    method: "GET",
    ...(extraHeaders && Object.keys(extraHeaders).length > 0 ? { headers: extraHeaders } : {}),
    signal,
  });
  if (!res.ok) {
    const snippet = (await res.text().catch(() => "")).slice(0, 200).replace(/\s+/g, " ").trim();
    throw new Error(
      redactBridgeError(
        `媒体文件下载失败（HTTP ${res.status}${snippet ? `: ${snippet}` : ""}）`,
        apiKey,
      ),
    );
  }

  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader) {
    const expected = Number(contentLengthHeader);
    if (Number.isFinite(expected) && expected > maxBytes) {
      throw new Error(`远端媒体文件体积超过安全上限（${expected} > ${maxBytes} 字节）`);
    }
  }

  const contentType = res.headers.get("content-type") ?? undefined;
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`远端媒体文件流超过安全上限（>${maxBytes} 字节）`);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return { bytes: Buffer.concat(chunks, total), ...(contentType ? { contentType } : {}) };
  }

  const ab = await res.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    throw new Error(`远端媒体文件体积超过安全上限（${ab.byteLength} > ${maxBytes} 字节）`);
  }
  return { bytes: Buffer.from(ab), ...(contentType ? { contentType } : {}) };
}

function buildEffectivePrompt(req: MediaGenInvocation, includeNegativeInPrompt: boolean): string {
  const parts: string[] = [];
  const main = req.prompt.trim();
  if (main) parts.push(main);
  if (req.stylePreset?.trim()) {
    parts.push(`Style: ${req.stylePreset.trim()}`);
  }
  if (includeNegativeInPrompt && req.negativePrompt?.trim()) {
    parts.push(`Avoid: ${req.negativePrompt.trim()}`);
  }
  return parts.join("\n") || "Generate an image";
}

function readReferenceImageParts(
  req: MediaGenInvocation,
): Array<{ inlineData: { mimeType: string; data: string } }> {
  const parts: Array<{ inlineData: { mimeType: string; data: string } }> = [];
  for (const ref of req.references) {
    if (!ref.mimeType.toLowerCase().startsWith("image/")) continue;
    if (!existsSync(ref.realPath)) continue;
    const st = statSync(ref.realPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_REF_IMAGE_BYTES) continue;
    const data = readFileSync(ref.realPath).toString("base64");
    parts.push({ inlineData: { mimeType: ref.mimeType, data } });
  }
  return parts;
}

async function resolveMediaTarget(
  modelService: CalciteModelService,
  req: MediaGenInvocation,
  resolveSecretString?: (raw: string) => string,
): Promise<ResolvedMediaTarget> {
  const providers = await modelService.listProviders();
  const runtime = modelService.getRuntime();
  const defaults = modelService.getDefaults();
  const byId = new Map(providers.map((p) => [p.id, p]));

  let reqProvider = req.provider?.trim() || undefined;
  let reqModel = req.model?.trim() || undefined;

  if (!reqProvider && reqModel && reqModel.includes("/")) {
    const slash = reqModel.indexOf("/");
    const maybeProvider = reqModel.slice(0, slash);
    const mapped =
      maybeProvider.toLowerCase() === "gemini" && !byId.has(maybeProvider) && byId.has("google")
        ? "google"
        : maybeProvider;
    if (byId.has(mapped) || runtime.getProvider(mapped) !== undefined) {
      reqProvider = mapped;
      reqModel = reqModel.slice(slash + 1).trim() || undefined;
    }
  }

  if (reqProvider?.toLowerCase() === "gemini" && !byId.has(reqProvider) && byId.has("google")) {
    reqProvider = "google";
  }

  const readAuthFor = async (
    providerId: string,
  ): Promise<Omit<ResolvedMediaTarget, "modelId"> | undefined> => {
    const summary = byId.get(providerId);
    const providerObj = runtime.getProvider(providerId);
    const regCfg = runtime.getRegisteredProviderConfig(providerId);
    if (!summary && !providerObj && !regCfg) return undefined;

    const authRes = await runtime.getAuth(providerId).catch(() => undefined);
    const rawApiKey = authRes?.auth?.apiKey?.trim() ?? "";
    if (!rawApiKey) return undefined;
    const apiKey = resolveSecretString ? resolveSecretString(rawApiKey).trim() : rawApiKey;
    if (!apiKey) return undefined;

    const api = summary?.api ?? regCfg?.api ?? runtime.getModels(providerId)[0]?.api;
    const baseUrl = (
      authRes?.auth?.baseUrl?.trim() ||
      regCfg?.baseUrl?.trim() ||
      providerObj?.baseUrl?.trim() ||
      summary?.baseUrl?.trim() ||
      defaultBaseUrlFor(providerId)
    ).replace(/\/+$/, "");
    if (!baseUrl) return undefined;

    const headers: Record<string, string> = {};
    copyStringHeaders(headers, providerObj?.headers as Record<string, unknown> | undefined);
    copyStringHeaders(headers, regCfg?.headers as Record<string, unknown> | undefined);
    copyStringHeaders(headers, authRes?.auth?.headers as Record<string, unknown> | undefined);
    if (resolveSecretString) {
      for (const [hk, hv] of Object.entries(headers)) {
        if (hv.includes("secret://")) {
          headers[hk] = resolveSecretString(hv);
        }
      }
    }

    return {
      providerId,
      providerKind: summary?.kind ?? (regCfg ? "custom" : "builtin"),
      ...(api ? { api } : {}),
      baseUrl,
      apiKey,
      headers,
      isGoogle: isGoogleProviderInfo(providerId, api, baseUrl),
      isSiliconFlow: isSiliconFlowProviderInfo(providerId, baseUrl),
    };
  };

  const listProviderModelIds = (providerId: string): string[] => {
    const seen = new Set<string>();
    const ids: string[] = [];
    const allModels =
      typeof runtime.getAllModels === "function"
        ? runtime.getAllModels(providerId)
        : runtime.getModels(providerId);
    for (const m of allModels) {
      if (m && typeof m.id === "string" && !seen.has(m.id)) {
        seen.add(m.id);
        ids.push(m.id);
      }
    }
    return ids;
  };

  const pickModelForProvider = (
    authTarget: Omit<ResolvedMediaTarget, "modelId">,
  ): string | undefined => {
    if (reqModel) return reqModel;
    const modelIds = listProviderModelIds(authTarget.providerId);
    if (req.kind === "video") {
      return modelIds.find((id) => VIDEO_MODEL_RE.test(id));
    }
    if (req.kind === "audio") {
      const audioMatched = modelIds.find((id) => AUDIO_MODEL_RE.test(id));
      if (audioMatched) return audioMatched;
      if (authTarget.providerId === "openai" || authTarget.providerId === "openai-responses") {
        return "tts-1";
      }
      if (authTarget.isSiliconFlow) {
        return "FunAudioLLM/CosyVoice2-0.5B";
      }
      return undefined;
    }
    const imageMatched = modelIds.find((id) => IMAGE_MODEL_RE.test(id));
    if (imageMatched) return imageMatched;
    if (authTarget.providerKind === "custom" && modelIds.length > 0) {
      return modelIds[0];
    }
    if (authTarget.isGoogle) return "gemini-2.5-flash-image";
    return "gpt-image-1";
  };

  // 1. 显式指定 provider
  if (reqProvider) {
    const authTarget = await readAuthFor(reqProvider);
    if (!authTarget) {
      throw new Error(req.kind === "audio" ? NO_AUDIO_PROVIDER_ERROR : NO_PROVIDER_ERROR);
    }
    const modelId = pickModelForProvider(authTarget);
    if (!modelId) {
      throw new Error(
        req.kind === "video"
          ? NO_VIDEO_PROVIDER_ERROR
          : req.kind === "audio"
            ? NO_AUDIO_PROVIDER_ERROR
            : NO_PROVIDER_ERROR,
      );
    }
    return { ...authTarget, modelId };
  }

  // 2. 自动发现已配置的媒体生成提供商
  const eligible = providers.filter(isAutoEligibleProvider);
  const orderedIds: string[] = [];
  const pushUnique = (id: string | undefined): void => {
    if (id && !orderedIds.includes(id)) orderedIds.push(id);
  };

  if (reqModel) {
    // 优先匹配已声明该模型 ID 的已配置 Provider
    for (const p of providers.filter((x) => x.configured)) {
      if (listProviderModelIds(p.id).includes(reqModel)) {
        pushUnique(p.id);
      }
    }
    if (/^(?:imagen|gemini|veo)/i.test(reqModel)) {
      for (const p of eligible.filter((x) => isGoogleProviderInfo(x.id, x.api, x.baseUrl))) {
        pushUnique(p.id);
      }
    } else if (/^(?:gpt-image|dall-e|sora)/i.test(reqModel)) {
      for (const p of eligible.filter((x) => x.id === "openai" || x.id === "openai-responses")) {
        pushUnique(p.id);
      }
    }
  } else if (req.kind === "video") {
    // 视频模式优先选择显式带有视频模型的 Provider
    for (const p of eligible) {
      if (listProviderModelIds(p.id).some((id) => VIDEO_MODEL_RE.test(id))) {
        pushUnique(p.id);
      }
    }
  } else if (req.kind === "audio") {
    // 语音模式优先选择显式带有 TTS 模型的 Provider
    for (const p of eligible) {
      if (listProviderModelIds(p.id).some((id) => AUDIO_MODEL_RE.test(id))) {
        pushUnique(p.id);
      }
    }
  }

  if (defaults.defaultProviderId && eligible.some((p) => p.id === defaults.defaultProviderId)) {
    pushUnique(defaults.defaultProviderId);
  }
  for (const p of eligible) {
    pushUnique(p.id);
  }

  let firstConfiguredAuth: Omit<ResolvedMediaTarget, "modelId"> | undefined;
  for (const pid of orderedIds) {
    const authTarget = await readAuthFor(pid);
    if (!authTarget) continue;
    firstConfiguredAuth ??= authTarget;
    const modelId = pickModelForProvider(authTarget);
    if (modelId) {
      return { ...authTarget, modelId };
    }
  }

  if (req.kind === "video" && firstConfiguredAuth) {
    throw new Error(NO_VIDEO_PROVIDER_ERROR);
  }
  if (req.kind === "audio") {
    throw new Error(NO_AUDIO_PROVIDER_ERROR);
  }
  throw new Error(NO_PROVIDER_ERROR);
}

async function generateImagesViaGoogle(
  target: ResolvedMediaTarget,
  req: MediaGenInvocation,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<{ blobs: DecodedMediaBlob[]; notes: string[] }> {
  const count = Math.max(1, Math.min(MAX_MEDIA_COUNT, Math.floor(req.count || 1)));
  const encodedModel = encodeURIComponent(target.modelId);
  const headers: Record<string, string> = {
    ...target.headers,
    "content-type": "application/json",
    "x-goog-api-key": target.apiKey,
  };

  if (/imagen/i.test(target.modelId)) {
    const endpoint = `${target.baseUrl}/models/${encodedModel}:predict`;
    const body = {
      instances: [{ prompt: buildEffectivePrompt(req, false) }],
      parameters: {
        sampleCount: count,
        ...(req.aspectRatio?.trim() ? { aspectRatio: req.aspectRatio.trim() } : {}),
        ...(req.negativePrompt?.trim() ? { negativePrompt: req.negativePrompt.trim() } : {}),
      },
    };
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 400).replace(/\s+/g, " ").trim();
      throw new Error(
        redactBridgeError(
          `Google Imagen 请求失败（HTTP ${res.status} · ${target.providerId}/${target.modelId}）${text ? `: ${text}` : ""}`,
          target.apiKey,
        ),
      );
    }
    const payload = (await res.json()) as {
      predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>;
    };
    const blobs: DecodedMediaBlob[] = [];
    for (const pred of payload.predictions ?? []) {
      if (typeof pred?.bytesBase64Encoded !== "string" || pred.bytesBase64Encoded.trim() === "") {
        continue;
      }
      const bytes = Buffer.from(pred.bytesBase64Encoded, "base64");
      if (bytes.byteLength === 0) continue;
      blobs.push({
        bytes,
        mimeType: inferMimeType(bytes, pred.mimeType, "image/png"),
      });
    }
    if (blobs.length === 0) {
      throw new Error(`Google Imagen（${target.modelId}）未返回有效图像数据`);
    }
    return { blobs, notes: [] };
  }

  // Gemini native generateContent with IMAGE modality
  const endpoint = `${target.baseUrl}/models/${encodedModel}:generateContent`;
  const parts: Array<Record<string, unknown>> = [
    { text: buildEffectivePrompt(req, true) },
    ...readReferenceImageParts(req),
  ];
  const body = {
    contents: [{ role: "user", parts }],
    generationConfig: {
      responseModalities: ["IMAGE", "TEXT"],
      ...(req.seed !== undefined ? { seed: req.seed } : {}),
    },
  };
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 400).replace(/\s+/g, " ").trim();
    throw new Error(
      redactBridgeError(
        `Google Gemini 绘图请求失败（HTTP ${res.status} · ${target.providerId}/${target.modelId}）${text ? `: ${text}` : ""}`,
        target.apiKey,
      ),
    );
  }
  const payload = (await res.json()) as {
    candidates?: Array<{
      finishReason?: string;
      content?: {
        parts?: Array<{
          text?: string;
          inlineData?: { mimeType?: string; data?: string };
          inline_data?: { mime_type?: string; data?: string };
        }>;
      };
    }>;
    promptFeedback?: { blockReason?: string };
  };

  const blobs: DecodedMediaBlob[] = [];
  const notes: string[] = [];
  for (const candidate of payload.candidates ?? []) {
    for (const part of candidate.content?.parts ?? []) {
      if (typeof part.text === "string" && part.text.trim()) {
        notes.push(part.text.trim());
      }
      const inline = part.inlineData ?? part.inline_data;
      const b64 = inline?.data;
      if (typeof b64 === "string" && b64.trim() !== "") {
        const bytes = Buffer.from(b64, "base64");
        if (bytes.byteLength === 0) continue;
        const declaredMime =
          (part.inlineData?.mimeType ?? part.inline_data?.mime_type) || undefined;
        blobs.push({
          bytes,
          mimeType: inferMimeType(bytes, declaredMime, "image/png"),
        });
      }
    }
  }
  if (blobs.length === 0) {
    const blockReason = payload.promptFeedback?.blockReason;
    const detail = blockReason
      ? `blockReason=${blockReason}`
      : notes[0]?.slice(0, 160) || "响应中不包含 inlineData 图像块";
    throw new Error(`Google Gemini（${target.modelId}）未生成图像：${redactBridgeError(detail, target.apiKey)}`);
  }
  return { blobs, notes };
}

/**
 * SiliconFlow 官方图像接口（`POST /v1/images/generations`）：
 * - 请求体使用 `image_size` / `batch_size`，独立 `negative_prompt`，可选 `seed`、`num_inference_steps`、`guidance_scale`；
 * - 响应用 `images[].url`（有界下载落盘），错误响应优先透传 Provider 的 `message`。
 */
async function generateImagesViaSiliconFlow(
  target: ResolvedMediaTarget,
  req: MediaGenInvocation,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  resolveImageSize?: (modelId: string, req: MediaGenInvocation) => string | undefined,
): Promise<{ blobs: DecodedMediaBlob[]; notes: string[] }> {
  const count = Math.max(1, Math.min(MAX_MEDIA_COUNT, Math.floor(req.count || 1)));
  // C-P2-01：按共享能力表截断单次请求张数（例如 MOSS-Image 单次仅支持 1 张）；
  // 未知模型不设上限，保持既有“按请求数尝试”的行为。
  const maxImagesPerRequest = maxImagesPerRequestForModel(target.modelId);
  const effectiveCount =
    maxImagesPerRequest !== undefined ? Math.min(count, maxImagesPerRequest) : count;
  const endpoint = siliconFlowImagesEndpoint(target.baseUrl);
  const headers: Record<string, string> = {
    ...target.headers,
    "content-type": "application/json",
    authorization: `Bearer ${target.apiKey}`,
  };
  // 采样参数当前尚未进入 MediaGenInvocation 契约；未来若透传则自动带上（有值才发）。
  const advanced = req as MediaGenInvocation & {
    numInferenceSteps?: unknown;
    num_inference_steps?: unknown;
    guidanceScale?: unknown;
    guidance_scale?: unknown;
  };
  const numInferenceSteps = pickFiniteNumber(advanced.numInferenceSteps, advanced.num_inference_steps);
  const guidanceScale = pickFiniteNumber(advanced.guidanceScale, advanced.guidance_scale);
  // 尺寸：桥接选项 > 节点显式 resolution > 既有画幅映射；不硬编码模型白名单，避免误伤支持的尺寸。
  const imageSize =
    resolveImageSize?.(target.modelId, req) ??
    mapResolution(req.aspectRatio, req.resolution, target.modelId);
  const body = {
    model: target.modelId,
    prompt: buildEffectivePrompt(req, false),
    image_size: imageSize,
    batch_size: effectiveCount,
    ...(req.negativePrompt?.trim() ? { negative_prompt: req.negativePrompt.trim() } : {}),
    ...(req.seed !== undefined ? { seed: req.seed } : {}),
    ...(numInferenceSteps !== undefined ? { num_inference_steps: numInferenceSteps } : {}),
    ...(guidanceScale !== undefined ? { guidance_scale: guidanceScale } : {}),
  };
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const rawText = await res.text().catch(() => "");
    const detail = extractProviderErrorMessage(rawText);
    throw new Error(
      redactBridgeError(
        `SiliconFlow 图像生成请求失败（HTTP ${res.status} · ${target.providerId}/${target.modelId}）${detail ? `: ${detail}` : ""}`,
        target.apiKey,
      ),
    );
  }
  const payload = (await res.json()) as {
    images?: Array<{ url?: string; b64_json?: string; mime_type?: string }>;
    /** 真实 SiliconFlow 响应同时附带 OpenAI 兼容 `data[]`（含同一 url）；作为兼容兜底。 */
    data?: Array<{ url?: string; b64_json?: string; mime_type?: string }>;
    seed?: number;
  };

  const blobs: DecodedMediaBlob[] = [];
  const seenUrls = new Set<string>();
  for (const item of [...(payload.images ?? []), ...(payload.data ?? [])]) {
    if (typeof item?.b64_json === "string" && item.b64_json.trim() !== "") {
      const bytes = Buffer.from(item.b64_json, "base64");
      if (bytes.byteLength === 0) continue;
      blobs.push({
        bytes,
        mimeType: inferMimeType(bytes, item.mime_type, "image/png"),
      });
      continue;
    }
    if (typeof item?.url === "string" && item.url.trim() !== "") {
      const remoteUrl = item.url.trim();
      if (seenUrls.has(remoteUrl)) continue;
      seenUrls.add(remoteUrl);
      const downloaded = await downloadBoundedBytes(
        fetchImpl,
        remoteUrl,
        MAX_IMAGE_DOWNLOAD_BYTES,
        signal,
        target.apiKey,
      );
      if (downloaded.bytes.byteLength === 0) continue;
      blobs.push({
        bytes: downloaded.bytes,
        mimeType: inferMimeType(downloaded.bytes, downloaded.contentType, "image/png"),
      });
    }
  }
  if (blobs.length === 0) {
    throw new Error(`SiliconFlow 图像生成接口（${target.providerId}/${target.modelId}）未返回有效图像数据`);
  }
  // 数量说明必须排在 seed 之前：最终摘要只取前 2 条 notes（createMediaGeneratorBridge），
  // 确保「请求 N / 上限 M / 实际 X」对用户可见。
  const notes: string[] = [];
  if (maxImagesPerRequest !== undefined && count > maxImagesPerRequest) {
    notes.push(
      `请求 ${count} 张；该模型单次仅支持 ${maxImagesPerRequest} 张，实际生成 ${blobs.length} 张`,
    );
  } else if (blobs.length < count) {
    notes.push(`请求 ${count} 张；服务商实际返回 ${blobs.length} 张`);
  }
  if (typeof payload.seed === "number") notes.push(`SiliconFlow seed: ${payload.seed}`);
  return { blobs, notes };
}

async function generateImagesViaOpenAICompatible(
  target: ResolvedMediaTarget,
  req: MediaGenInvocation,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<{ blobs: DecodedMediaBlob[]; notes: string[] }> {
  const count = Math.max(1, Math.min(MAX_MEDIA_COUNT, Math.floor(req.count || 1)));
  const endpoint = `${target.baseUrl}/images/generations`;
  const headers: Record<string, string> = {
    ...target.headers,
    "content-type": "application/json",
    authorization: `Bearer ${target.apiKey}`,
  };
  const body = {
    model: target.modelId,
    prompt: buildEffectivePrompt(req, true),
    n: count,
    size: mapResolution(req.aspectRatio, req.resolution, target.modelId),
    response_format: "b64_json",
  };
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 400).replace(/\s+/g, " ").trim();
    throw new Error(
      redactBridgeError(
        `图像生成接口返回错误（HTTP ${res.status} · ${target.providerId}/${target.modelId}）${text ? `: ${text}` : ""}`,
        target.apiKey,
      ),
    );
  }
  const payload = (await res.json()) as {
    data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string; mime_type?: string }>;
  };

  const blobs: DecodedMediaBlob[] = [];
  const notes: string[] = [];
  for (const item of payload.data ?? []) {
    if (typeof item.revised_prompt === "string" && item.revised_prompt.trim()) {
      notes.push(item.revised_prompt.trim());
    }
    if (typeof item.b64_json === "string" && item.b64_json.trim() !== "") {
      const bytes = Buffer.from(item.b64_json, "base64");
      if (bytes.byteLength === 0) continue;
      blobs.push({
        bytes,
        mimeType: inferMimeType(bytes, item.mime_type, "image/png"),
      });
    } else if (typeof item.url === "string" && item.url.trim() !== "") {
      const downloaded = await downloadBoundedBytes(
        fetchImpl,
        item.url.trim(),
        MAX_IMAGE_DOWNLOAD_BYTES,
        signal,
        target.apiKey,
      );
      if (downloaded.bytes.byteLength === 0) continue;
      blobs.push({
        bytes: downloaded.bytes,
        mimeType: inferMimeType(downloaded.bytes, downloaded.contentType, "image/png"),
      });
    }
  }
  if (blobs.length === 0) {
    throw new Error(`图像生成接口（${target.providerId}/${target.modelId}）未返回有效图像数据`);
  }
  return { blobs, notes };
}

async function generateVideoViaTarget(
  target: ResolvedMediaTarget,
  req: MediaGenInvocation,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<{ blobs: DecodedMediaBlob[]; notes: string[] }> {
  if (!VIDEO_MODEL_RE.test(target.modelId)) {
    throw new Error(NO_VIDEO_PROVIDER_ERROR);
  }

  if (target.isGoogle && /veo/i.test(target.modelId)) {
    const encodedModel = encodeURIComponent(target.modelId);
    const endpoint = `${target.baseUrl}/models/${encodedModel}:predictLongRunning`;
    const headers: Record<string, string> = {
      ...target.headers,
      "content-type": "application/json",
      "x-goog-api-key": target.apiKey,
    };
    const body = {
      instances: [{ prompt: buildEffectivePrompt(req, true) }],
      parameters: {
        ...(req.aspectRatio?.trim() ? { aspectRatio: req.aspectRatio.trim() } : {}),
        ...(req.durationSec !== undefined ? { durationSeconds: req.durationSec } : {}),
      },
    };
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 400).replace(/\s+/g, " ").trim();
      throw new Error(
        redactBridgeError(
          `Google Veo 视频生成请求失败（HTTP ${res.status} · ${target.providerId}/${target.modelId}）${text ? `: ${text}` : ""}`,
          target.apiKey,
        ),
      );
    }
    let payload = (await res.json()) as Record<string, unknown>;
    if (typeof payload.name === "string" && payload.done !== true) {
      const opName = payload.name.replace(/^\/+/, "");
      const pollUrl = `${target.baseUrl}/${opName}`;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (signal.aborted) throw new Error("aborted");
        await new Promise((r) => setTimeout(r, 2000));
        const pollRes = await fetchImpl(pollUrl, {
          method: "GET",
          headers: { ...target.headers, "x-goog-api-key": target.apiKey },
          signal,
        });
        if (!pollRes.ok) {
          const text = (await pollRes.text().catch(() => "")).slice(0, 300).trim();
          throw new Error(
            redactBridgeError(`Google Veo 轮询失败（HTTP ${pollRes.status}）${text ? `: ${text}` : ""}`, target.apiKey),
          );
        }
        payload = (await pollRes.json()) as Record<string, unknown>;
        if (payload.done === true) break;
      }
      if (payload.done !== true) {
        throw new Error("Google Veo 视频生成任务尚未在超时前完成");
      }
    }

    const opError = payload.error as { message?: string } | undefined;
    if (opError?.message) {
      throw new Error(redactBridgeError(`Google Veo 生成失败：${opError.message}`, target.apiKey));
    }

    const resp = (payload.response ?? payload) as {
      generateVideoResponse?: { generatedSamples?: Array<{ video?: { uri?: string; bytesBase64Encoded?: string } }> };
      generatedVideos?: Array<{ video?: { uri?: string; bytesBase64Encoded?: string } }>;
      predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>;
    };
    const samples = [
      ...(resp.generateVideoResponse?.generatedSamples ?? []),
      ...(resp.generatedVideos ?? []),
    ];
    const blobs: DecodedMediaBlob[] = [];
    for (const s of samples) {
      if (s.video?.bytesBase64Encoded) {
        const bytes = Buffer.from(s.video.bytesBase64Encoded, "base64");
        blobs.push({ bytes, mimeType: inferMimeType(bytes, undefined, "video/mp4") });
      } else if (s.video?.uri) {
        const downloaded = await downloadBoundedBytes(
          fetchImpl,
          s.video.uri,
          MAX_VIDEO_DOWNLOAD_BYTES,
          signal,
          target.apiKey,
          { "x-goog-api-key": target.apiKey },
        );
        blobs.push({
          bytes: downloaded.bytes,
          mimeType: inferMimeType(downloaded.bytes, downloaded.contentType, "video/mp4"),
        });
      }
    }
    for (const pred of resp.predictions ?? []) {
      if (pred.bytesBase64Encoded) {
        const bytes = Buffer.from(pred.bytesBase64Encoded, "base64");
        blobs.push({ bytes, mimeType: inferMimeType(bytes, pred.mimeType, "video/mp4") });
      }
    }
    if (blobs.length === 0) {
      throw new Error(`Google Veo（${target.modelId}）未返回有效视频数据`);
    }
    return { blobs, notes: [] };
  }

  // OpenAI-compatible video endpoint
  const endpoint = `${target.baseUrl}/videos/generations`;
  const headers: Record<string, string> = {
    ...target.headers,
    "content-type": "application/json",
    authorization: `Bearer ${target.apiKey}`,
  };
  const body = {
    model: target.modelId,
    prompt: buildEffectivePrompt(req, true),
    ...(req.aspectRatio?.trim() ? { aspect_ratio: req.aspectRatio.trim() } : {}),
    ...(req.durationSec !== undefined ? { duration: req.durationSec } : {}),
    ...(req.fps !== undefined ? { fps: req.fps } : {}),
  };
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 400).replace(/\s+/g, " ").trim();
    throw new Error(
      redactBridgeError(
        `视频生成接口返回错误（HTTP ${res.status} · ${target.providerId}/${target.modelId}）${text ? `: ${text}` : ""}`,
        target.apiKey,
      ),
    );
  }
  const payload = (await res.json()) as {
    data?: Array<{ b64_json?: string; url?: string; mime_type?: string }>;
  };
  const blobs: DecodedMediaBlob[] = [];
  for (const item of payload.data ?? []) {
    if (typeof item.b64_json === "string" && item.b64_json.trim() !== "") {
      const bytes = Buffer.from(item.b64_json, "base64");
      blobs.push({ bytes, mimeType: inferMimeType(bytes, item.mime_type, "video/mp4") });
    } else if (typeof item.url === "string" && item.url.trim() !== "") {
      const downloaded = await downloadBoundedBytes(
        fetchImpl,
        item.url.trim(),
        MAX_VIDEO_DOWNLOAD_BYTES,
        signal,
        target.apiKey,
      );
      blobs.push({
        bytes: downloaded.bytes,
        mimeType: inferMimeType(downloaded.bytes, downloaded.contentType, "video/mp4"),
      });
    }
  }
  if (blobs.length === 0) {
    throw new Error(`视频生成接口（${target.providerId}/${target.modelId}）未返回有效视频数据`);
  }
  return { blobs, notes: [] };
}

function audioSpeechEndpoint(target: ResolvedMediaTarget): string {
  const base = target.baseUrl.replace(/\/+$/, "");
  if (target.isSiliconFlow) {
    return /\/v\d+[a-z]*$/i.test(base) ? `${base}/audio/speech` : `${base}/v1/audio/speech`;
  }
  return `${base}/audio/speech`;
}

async function generateAudioViaTarget(
  target: ResolvedMediaTarget,
  req: MediaGenInvocation,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<{ blobs: DecodedMediaBlob[]; notes: string[] }> {
  const text = req.prompt.trim();
  if (!text) {
    throw new Error("MEDIA_AUDIO_EMPTY_TEXT: 语音合成输入文案为空");
  }
  const endpoint = audioSpeechEndpoint(target);
  const format = req.audioFormat === "wav" ? "wav" : "mp3";
  const voice =
    req.voice && req.voice.trim() !== "" && req.voice.trim() !== "default"
      ? req.voice.trim()
      : target.isSiliconFlow
        ? `${target.modelId}:alex`
        : "alloy";
  const speed =
    req.speed !== undefined && Number.isFinite(Number(req.speed)) && Number(req.speed) > 0
      ? Math.max(0.25, Math.min(4, Number(req.speed)))
      : undefined;
  const headers: Record<string, string> = {
    ...target.headers,
    "content-type": "application/json",
    authorization: `Bearer ${target.apiKey}`,
  };
  const body = {
    model: target.modelId,
    input: text,
    voice,
    response_format: format,
    ...(speed !== undefined ? { speed } : {}),
  };
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const rawText = await res.text().catch(() => "");
    const detail = extractProviderErrorMessage(rawText);
    throw new Error(
      redactBridgeError(
        `语音合成请求失败（HTTP ${res.status} · ${target.providerId}/${target.modelId}）${detail ? `: ${detail}` : ""}`,
        target.apiKey,
      ),
    );
  }
  const ab = await res.arrayBuffer();
  if (ab.byteLength === 0) {
    throw new Error(`语音合成接口（${target.providerId}/${target.modelId}）未返回音频数据`);
  }
  if (ab.byteLength > MAX_AUDIO_DOWNLOAD_BYTES) {
    throw new Error(`语音合成返回体积超过安全上限（${ab.byteLength} > ${MAX_AUDIO_DOWNLOAD_BYTES} 字节）`);
  }
  const bytes = Buffer.from(ab);
  const declared = res.headers.get("content-type") ?? undefined;
  const fallbackMime = format === "wav" ? "audio/wav" : "audio/mpeg";
  return {
    blobs: [{ bytes, mimeType: inferMimeType(bytes, declared, fallbackMime) }],
    notes: [],
  };
}

async function generateAudioViaLocalTts(
  req: MediaGenInvocation,
  targetDir: string,
  signal: AbortSignal,
): Promise<{ blobs: DecodedMediaBlob[]; notes: string[] }> {
  const text = req.prompt.trim();
  if (!text) {
    throw new Error("MEDIA_AUDIO_EMPTY_TEXT: 语音合成输入文案为空");
  }
  if (process.platform !== "win32") {
    throw new Error(
      "LOCAL_TTS_UNAVAILABLE: local_tts 当前仅支持 Windows SAPI；请在非 Windows 环境配置云端 TTS 提供商（OpenAI / SiliconFlow）。",
    );
  }
  mkdirSync(targetDir, { recursive: true });
  const token = `${process.pid}-${randomUUID().slice(0, 8)}`;
  const tmpText = join(targetDir, `.tts-in-${token}.txt`);
  const tmpWav = join(targetDir, `.tts-out-${token}.wav`);
  const speed =
    req.speed !== undefined && Number.isFinite(Number(req.speed)) && Number(req.speed) > 0
      ? Number(req.speed)
      : 1;
  const sapiRate = Math.round(Math.max(-5, Math.min(5, (speed - 1) * 5)));
  const requestedVoice =
    req.voice && req.voice.trim() !== "" && req.voice.trim() !== "default" ? req.voice.trim() : "";

  writeFileSync(tmpText, text, "utf8");
  try {
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Speech",
      "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
      "try {",
      "  $s.Rate = [int]$env:CALCITE_TTS_RATE",
      "  if ($env:CALCITE_TTS_VOICE) {",
      "    $m = $s.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Name -like \"*$($env:CALCITE_TTS_VOICE)*\" } | Select-Object -First 1",
      "    if ($m) { $s.SelectVoice($m.VoiceInfo.Name) }",
      "  }",
      "  $txt = Get-Content -LiteralPath $env:CALCITE_TTS_TEXT_FILE -Raw -Encoding UTF8",
      "  $s.SetOutputToWaveFile($env:CALCITE_TTS_OUT_WAV)",
      "  $s.Speak($txt)",
      "} finally {",
      "  $s.Dispose()",
      "}",
    ].join("; ");

    await new Promise<void>((resolvePromise, reject) => {
      if (signal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        {
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            CALCITE_TTS_TEXT_FILE: tmpText,
            CALCITE_TTS_OUT_WAV: tmpWav,
            CALCITE_TTS_VOICE: requestedVoice,
            CALCITE_TTS_RATE: String(sapiRate),
          },
        },
      );
      const unregisterTts = getProcessSupervisor().register(child, {
        kind: "local-tts",
        label: req.nodeUid,
      });
      let stderr = "";
      const onAbort = (): void => {
        getProcessSupervisor().killSync(child, "SIGKILL");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", (err) => {
        signal.removeEventListener("abort", onAbort);
        unregisterTts();
        reject(err);
      });
      child.on("close", (code) => {
        signal.removeEventListener("abort", onAbort);
        unregisterTts();
        if (code !== 0) {
          reject(new Error(`local_tts SAPI 合成失败（exit ${code}）：${stderr.trim().slice(0, 300)}`));
          return;
        }
        resolvePromise();
      });
    });

    if (!existsSync(tmpWav) || statSync(tmpWav).size === 0) {
      throw new Error("local_tts 未生成有效 WAV 音频文件");
    }

    const notes: string[] = [];
    if (req.audioFormat === "mp3") {
      try {
        const ffmpeg = resolveFfmpegPath();
        const conv = await runFfmpegBuffer(
          ffmpeg,
          ["-hide_banner", "-loglevel", "error", "-i", tmpWav, "-codec:a", "libmp3lame", "-qscale:a", "4", "-f", "mp3", "pipe:1"],
          30_000,
          signal,
        );
        if (!conv.timedOut && conv.code === 0 && conv.stdout.byteLength > 0) {
          return { blobs: [{ bytes: conv.stdout, mimeType: "audio/mpeg" }], notes };
        }
        notes.push("MP3 转码跳过，已直接输出 WAV 音频");
      } catch {
        notes.push("MP3 转码跳过，已直接输出 WAV 音频");
      }
    }

    const wavBytes = readFileSync(tmpWav);
    return { blobs: [{ bytes: wavBytes, mimeType: "audio/wav" }], notes };
  } finally {
    rmSync(tmpText, { force: true });
    rmSync(tmpWav, { force: true });
  }
}

/**
 * 创建接入真实模型提供商的媒体生成桥接函数（供 `DefaultExecutorFactoryV2.mediaGenerator` 注入）。
 */
export function createMediaGeneratorBridge(opts: MediaGeneratorBridgeOptions): MediaGeneratorFn {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs =
    typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;

  return async (req: MediaGenInvocation): Promise<MediaGenOutput> => {
    if (req.signal?.aborted) {
      throw new Error("aborted");
    }

    // 1. 先校验落盘目录安全性，拒绝路径穿越再触发外部请求
    const { cwdReal, targetDir } = resolveSafeOutputDir(req.cwd, req.outputDir);

    const isAudio = req.kind === "audio";
    const isLocalTts = isAudio && req.provider?.trim().toLowerCase() === "local_tts";

    // 2. 通过 CalciteModelService 解析目标提供商与凭证（local_tts 零密钥离线直通）
    const target = isLocalTts
      ? undefined
      : await resolveMediaTarget(opts.modelService, req, opts.resolveSecretString);

    // 3. 绑定请求超时与外部 AbortSignal
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`媒体生成请求超时（>${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);
    const onCallerAbort = (): void => {
      controller.abort(req.signal?.reason ?? new Error("aborted"));
    };
    if (req.signal) {
      req.signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    try {
      const isVideo = req.kind === "video";
      const runMediaCall = () => {
        if (isLocalTts) {
          return generateAudioViaLocalTts(req, targetDir, controller.signal);
        }
        const resolved = target!;
        if (isAudio) {
          return generateAudioViaTarget(resolved, req, fetchImpl, controller.signal);
        }
        if (isVideo) {
          return generateVideoViaTarget(resolved, req, fetchImpl, controller.signal);
        }
        if (resolved.isGoogle) {
          return generateImagesViaGoogle(resolved, req, fetchImpl, controller.signal);
        }
        if (resolved.isSiliconFlow) {
          return generateImagesViaSiliconFlow(
            resolved,
            req,
            fetchImpl,
            controller.signal,
            opts.siliconFlowImageSize,
          );
        }
        return generateImagesViaOpenAICompatible(resolved, req, fetchImpl, controller.signal);
      };
      const router =
        !isLocalTts && typeof opts.modelService.getNetworkProxyRouter === "function"
          ? opts.modelService.getNetworkProxyRouter()
          : undefined;
      const result =
        router && target
          ? await router.runWithContext(
              { providerId: target.providerId, modelId: target.modelId },
              runMediaCall,
            )
          : await runMediaCall();

      const safeNodeUid = sanitizeNodeUid(req.nodeUid);
      const ts = Date.now();
      const mediaKind: "image" | "video" | "audio" = isVideo
        ? "video"
        : isAudio
          ? "audio"
          : "image";
      const attachments: MediaAttachment[] = [];

      for (let idx = 0; idx < result.blobs.length; idx += 1) {
        const blob = result.blobs[idx]!;
        const ext = extensionForMime(blob.mimeType, mediaKind);
        const fileName = `${safeNodeUid}-${ts}-${idx}.${ext}`;
        assertSafeFileComponent(fileName, "媒体文件名");
        const targetPath = join(targetDir, fileName);
        atomicWriteBinary(targetPath, blob.bytes);
        const relUri = relative(cwdReal, targetPath).replace(/\\/g, "/");
        const sha256 = createHash("sha256").update(blob.bytes).digest("hex");
        attachments.push({
          id: `media-${safeNodeUid}-${ts}-${idx}`,
          kind: mediaKind,
          uri: relUri,
          mimeType: blob.mimeType,
          name: fileName,
          sha256,
          sizeBytes: blob.bytes.byteLength,
        });
      }

      const providerTag = isLocalTts ? "local_tts/sapi" : `${target!.providerId}/${target!.modelId}`;
      const kindNoun = isVideo ? "视频" : isAudio ? "音频" : "图像";
      const summaryParts = [
        `由 ${providerTag} 生成 ${attachments.length} 份${kindNoun}产物。`,
        ...result.notes.slice(0, 2),
      ];
      return {
        attachments,
        summary: summaryParts.join("\n"),
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      throw new Error(redactBridgeError(rawMsg, target?.apiKey));
    } finally {
      clearTimeout(timer);
      if (req.signal) {
        req.signal.removeEventListener("abort", onCallerAbort);
      }
    }
  };
}
