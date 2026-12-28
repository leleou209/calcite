/**
 * @calcite/node-agent v2 —— VideoComposeExecutor（零模型确定性本地 FFmpeg 视频合成执行器）。
 *
 * 面向 `builtin:media-video-compose`：
 * - 支持直接消费分镜 JSON（`{ title, scenes: [...] }`）、Subgraph `mapMode` 成片清单
 *   （`[{ index, item, output, attachments }]`）、`bundleItems` 与 `images`/`audio`/`subtitles` 多端口；
 * - 所有输入图片/音频严格通过 `PathSandbox`（含 `mount://` 与单文件连线授权）校验；
 * - 所有输出路径严格限制在 `req.cwd` 工作区内（阻断绝对路径、路径穿越、符号链接逃逸、`.git`/`.calcite`）；
 * - 使用随包分发的 `ffmpeg-static` 合成标准 H.264/AAC MP4 视频并输出 UTF-8 `.srt` 字幕与成片清单 JSON；
 * - 缺图且 `allowTextSlideFallback !== true` 时诚实 fail-loud（`video_compose_missing_images`），绝不伪造视频。
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import {
  assertSafeRelativePath,
  redactErrorSecrets,
  resolveWithin,
  type CompiledNodePlan,
  type MediaAttachment,
  type NodeExecutorV2,
  type NodeMountGrant,
  type NodeRequestV2,
  type NodeResultV2,
  type VideoComposeConfig,
} from "@calcite/contract";
import {
  probeMediaFile,
  resolveFfmpegPath,
  runFfmpegToFile,
  type VideoProbe,
} from "./ffmpeg-helper.ts";
import {
  PathSandbox,
  SandboxAccessError,
  collectWiredAttachmentReadPaths,
  type SandboxMount,
} from "./path-sandbox.ts";

const COMPOSE_TIMEOUT_MS = 180_000;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|m4a|aac|ogg|flac|opus)$/i;

export interface VideoComposeExecutorOptions {
  workspaceDir: string;
  agentDir?: string;
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
  resolveMountGrants?: (
    grants: readonly (NodeMountGrant | string)[] | undefined,
  ) => SandboxMount[];
}

interface ResolvedScene {
  index: number;
  title?: string;
  subtitle?: string;
  durationSec: number;
  imageUri?: string;
  imagePath?: string;
  audioUri?: string;
  audioPath?: string;
  startSec: number;
  endSec: number;
}

interface RawSceneDraft {
  title?: string;
  subtitle?: string;
  durationSec?: number;
  imageUri?: string;
  audioUri?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function positiveNum(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function toEven(value: number, min = 160, max = 3840): number {
  const clamped = Math.round(clamp(value, min, max));
  return Math.max(min, clamped - (clamped % 2));
}

function toPortableUri(p: string): string {
  return p.split("\\").join("/");
}

function isImageAttachment(att: MediaAttachment): boolean {
  const uri = att.uri?.trim() ?? "";
  return (
    att.kind === "image" ||
    att.mimeType?.toLowerCase().startsWith("image/") === true ||
    IMAGE_EXT_RE.test(uri)
  );
}

function isAudioAttachment(att: MediaAttachment): boolean {
  const uri = att.uri?.trim() ?? "";
  return (
    att.kind === "audio" ||
    att.mimeType?.toLowerCase().startsWith("audio/") === true ||
    AUDIO_EXT_RE.test(uri)
  );
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const fenced = trimmed.match(/```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i);
  const candidates = fenced?.[1] ? [fenced[1].trim(), trimmed] : [trimmed];
  for (const cand of candidates) {
    try {
      return JSON.parse(cand);
    } catch {
      /* try next */
    }
  }
  return undefined;
}

function pickString(rec: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim() !== "") return val.trim();
  }
  return undefined;
}

function pickPositiveNumber(rec: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = rec[key];
    const n = typeof val === "number" ? val : typeof val === "string" ? Number(val) : NaN;
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

function extractAttachmentsFromUnknown(raw: unknown): MediaAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: MediaAttachment[] = [];
  for (const item of raw) {
    if (item && typeof item === "object" && typeof (item as { uri?: unknown }).uri === "string") {
      out.push(item as MediaAttachment);
    }
  }
  return out;
}

function draftFromRecord(rec: Record<string, unknown>): RawSceneDraft {
  const itemObj =
    rec.item && typeof rec.item === "object" && !Array.isArray(rec.item)
      ? (rec.item as Record<string, unknown>)
      : undefined;
  const atts = extractAttachmentsFromUnknown(rec.attachments);
  const imgAtt = atts.find(isImageAttachment);
  const audioAtt = atts.find(isAudioAttachment);

  const imageUri =
    imgAtt?.uri?.trim() ||
    pickString(rec, ["imageUri", "imagePath", "image", "image_uri", "image_path"]) ||
    (itemObj ? pickString(itemObj, ["imageUri", "imagePath", "image", "image_uri", "image_path"]) : undefined);
  const audioUri =
    audioAtt?.uri?.trim() ||
    pickString(rec, ["audioUri", "audioPath", "audio", "audio_uri", "audio_path"]) ||
    (itemObj ? pickString(itemObj, ["audioUri", "audioPath", "audio", "audio_uri", "audio_path"]) : undefined);
  const subtitle =
    pickString(rec, ["subtitle", "narration", "caption", "text", "voiceover", "script"]) ||
    (itemObj
      ? pickString(itemObj, ["subtitle", "narration", "caption", "text", "voiceover", "script"])
      : undefined);
  const title =
    pickString(rec, ["title", "heading", "name"]) ||
    (itemObj ? pickString(itemObj, ["title", "heading", "name"]) : undefined);
  const durationSec =
    pickPositiveNumber(rec, ["durationSec", "duration", "duration_sec", "seconds"]) ??
    (itemObj
      ? pickPositiveNumber(itemObj, ["durationSec", "duration", "duration_sec", "seconds"])
      : undefined);

  return {
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(imageUri ? { imageUri } : {}),
    ...(audioUri ? { audioUri } : {}),
  };
}

function parseStoryboardDrafts(rawText: string): { title?: string; drafts: RawSceneDraft[] } {
  const parsed = tryParseJson(rawText);
  if (!parsed) return { drafts: [] };
  if (Array.isArray(parsed)) {
    const drafts: RawSceneDraft[] = [];
    for (const entry of parsed) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        drafts.push(draftFromRecord(entry as Record<string, unknown>));
      } else if (typeof entry === "string" && entry.trim()) {
        drafts.push({ subtitle: entry.trim() });
      }
    }
    return { drafts };
  }
  if (typeof parsed === "object" && parsed !== null) {
    const rec = parsed as Record<string, unknown>;
    const title = pickString(rec, ["title", "name", "topic"]);
    const scenesArr = Array.isArray(rec.scenes)
      ? rec.scenes
      : Array.isArray(rec.shots)
        ? rec.shots
        : Array.isArray(rec.items)
          ? rec.items
          : undefined;
    if (scenesArr) {
      const drafts: RawSceneDraft[] = [];
      for (const entry of scenesArr) {
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          drafts.push(draftFromRecord(entry as Record<string, unknown>));
        } else if (typeof entry === "string" && entry.trim()) {
          drafts.push({ subtitle: entry.trim() });
        }
      }
      return { ...(title ? { title } : {}), drafts };
    }
  }
  return { drafts: [] };
}

function parseSubtitleOverrides(rawTexts: readonly string[]): RawSceneDraft[] {
  const joined = rawTexts.map((t) => t.trim()).filter(Boolean).join("\n");
  if (!joined) return [];
  const parsed = parseStoryboardDrafts(joined);
  if (parsed.drafts.length > 0) return parsed.drafts;
  return joined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^\d+$/.test(line) && !/-->/.test(line))
    .map((line) => ({ subtitle: line }));
}

export function formatSrtTime(sec: number): string {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

export function buildSrtContent(scenes: readonly ResolvedScene[]): string {
  const blocks: string[] = [];
  let cue = 1;
  for (const scene of scenes) {
    const text = scene.subtitle?.trim();
    if (!text) continue;
    blocks.push(`${cue}\n${formatSrtTime(scene.startSec)} --> ${formatSrtTime(scene.endSec)}\n${text}`);
    cue += 1;
  }
  return blocks.join("\n\n");
}

function resolveDimensions(cfg: VideoComposeConfig): { width: number; height: number } {
  if (cfg.width && cfg.height) {
    return {
      width: toEven(positiveNum(cfg.width, 1280)),
      height: toEven(positiveNum(cfg.height, 720)),
    };
  }
  const ratio = cfg.aspectRatio?.trim();
  if (ratio === "9:16") return { width: 720, height: 1280 };
  if (ratio === "1:1") return { width: 720, height: 720 };
  return { width: 1280, height: 720 };
}

function sanitizeNodeUid(uid: string): string {
  return uid.trim().replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 48) || "video";
}

/** 校验并解析工作区内的安全输出路径（禁止绝对路径、..穿越、符号链接逃逸、.git/.calcite）。 */
function resolveSafeVideoOutputPath(
  cwd: string,
  nodeUid: string,
  rawTemplate?: string,
): { cwdReal: string; absolutePath: string; relativeUri: string } {
  const resolvedCwd = resolve(cwd);
  const cwdReal = existsSync(resolvedCwd) ? realpathSync(resolvedCwd) : resolvedCwd;
  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const tsStr = String(Date.now());
  const raw = (rawTemplate?.trim() || "outputs/videos/composed-{{timestamp}}.mp4")
    .replace(/\{\{\s*timestamp\s*\}\}/g, tsStr)
    .replace(/\{\{\s*date\s*\}\}/g, dateStr)
    .replace(/\{\{\s*nodeUid\s*\}\}/g, sanitizeNodeUid(nodeUid))
    .replace(/\\/g, "/");
  const normalized = /\.mp4$/i.test(raw) ? raw : `${raw}.mp4`;

  try {
    assertSafeRelativePath(normalized, "videoCompose.outputPath");
  } catch {
    throw new Error(`SANDBOX_PATH_DENIED: outputPath 不允许路径穿越或绝对路径（${normalized}）`);
  }

  const firstSeg = normalized.split("/").filter(Boolean)[0]?.toLowerCase();
  if (firstSeg === ".git" || firstSeg === ".calcite") {
    throw new Error(`SANDBOX_PATH_DENIED: outputPath 禁止写入受保护目录（${normalized}）`);
  }

  const candidate = resolve(cwdReal, normalized);
  resolveWithin(cwdReal, candidate);

  let ancestor = dirname(candidate);
  while (!existsSync(ancestor)) {
    try {
      if (lstatSync(ancestor).isSymbolicLink()) {
        throw new Error(`SANDBOX_PATH_DENIED: outputPath 包含悬空符号链接（${normalized}）`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const ancestorReal = existsSync(ancestor) ? realpathSync(ancestor) : ancestor;
  if (ancestorReal !== cwdReal) {
    resolveWithin(cwdReal, ancestorReal);
  }
  const tail = relative(ancestor, candidate);
  const absolutePath = tail ? join(ancestorReal, tail) : candidate;
  resolveWithin(cwdReal, absolutePath);

  return {
    cwdReal,
    absolutePath,
    relativeUri: toPortableUri(relative(cwdReal, absolutePath)),
  };
}

function escapeSubtitlesFilterPath(filePath: string): string {
  // FFmpeg libass subtitles filter expects forward slashes and escaped ':' and '\''.
  return filePath
    .split("\\")
    .join("/")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'");
}

export class VideoComposeExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly opts: VideoComposeExecutorOptions;

  constructor(node: CompiledNodePlan, opts: VideoComposeExecutorOptions) {
    this.node = node;
    this.nodeUid = node.uid;
    this.opts = opts;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    if (req.signal?.aborted) return { content: "", error: "aborted" };
    const cfg: VideoComposeConfig = this.node.config.videoCompose ?? {};
    const fps = Math.round(clamp(positiveNum(cfg.fps, 24), 10, 60));
    const defaultSceneSec = clamp(positiveNum(cfg.defaultSceneSec, 4), 0.5, 120);
    const transition: "cut" | "fade" = cfg.transition === "cut" ? "cut" : "fade";
    const transitionDurationSec = clamp(positiveNum(cfg.transitionDurationSec, 0.5), 0.1, 3);
    const kenBurns = cfg.kenBurns !== false;
    const burnSubtitles = cfg.burnSubtitles === true;
    const allowTextSlideFallback = cfg.allowTextSlideFallback === true;
    const { width, height } = resolveDimensions(cfg);

    const sandbox = new PathSandbox({
      cwd: req.cwd,
      mounts: this.opts.resolveMountGrants?.(req.mountGrants ?? this.node.config.mountGrants) ?? [],
      allowedReadFiles: collectWiredAttachmentReadPaths(req, this.opts.resolveMountUri),
      allowWrite: true,
      ...(this.opts.agentDir ? { agentDir: this.opts.agentDir } : {}),
    });

    const verifyReadUri = (rawUri: string): string => {
      let candidate = rawUri.trim();
      if (candidate.startsWith("mount://")) {
        const resolved = this.opts.resolveMountUri?.(candidate, "read");
        if (!resolved) {
          throw new SandboxAccessError(
            "SANDBOX_OUTSIDE_ROOT",
            candidate,
            `无法解析挂载路径：${candidate}`,
          );
        }
        candidate = resolved;
      }
      return sandbox.assertPath(candidate, "read");
    };

    try {
      const outputTarget = resolveSafeVideoOutputPath(req.cwd, this.nodeUid, cfg.outputPath);
      const collected = this.collectInputs(req);

      if (collected.drafts.length === 0) {
        return {
          content: "",
          error:
            "video_compose_missing_images: 视频合成节点未收到任何分镜图像或分镜数据；请连接分镜绘图上游，或开启 allowTextSlideFallback 兜底。",
        };
      }

      const ffmpeg = resolveFfmpegPath();

      // Verify all media paths & optionally probe per-scene audio duration to avoid clipping narration
      const verifiedDrafts: Array<{
        title?: string;
        subtitle?: string;
        durationSec: number;
        imageUri?: string;
        imagePath?: string;
        audioUri?: string;
        audioPath?: string;
      }> = [];

      for (let i = 0; i < collected.drafts.length; i += 1) {
        const d = collected.drafts[i]!;
        let imagePath: string | undefined;
        if (d.imageUri) {
          imagePath = verifyReadUri(d.imageUri);
        } else if (!allowTextSlideFallback) {
          return {
            content: "",
            error: `video_compose_missing_images: 第 ${i + 1} 个分镜缺少可用图像附件（allowTextSlideFallback 未开启）。`,
          };
        }

        let audioPath: string | undefined;
        let durationSec = d.durationSec ?? defaultSceneSec;
        if (d.audioUri) {
          audioPath = verifyReadUri(d.audioUri);
          const audioProbe = await probeMediaFile(ffmpeg, audioPath, 15_000, req.signal).catch(
            () => ({} as VideoProbe),
          );
          if (audioProbe.durationSec && audioProbe.durationSec > durationSec) {
            durationSec = Math.ceil((audioProbe.durationSec + 0.15) * 10) / 10;
          }
        }

        verifiedDrafts.push({
          ...(d.title ? { title: d.title } : {}),
          ...(d.subtitle ? { subtitle: d.subtitle } : {}),
          durationSec: clamp(durationSec, 0.5, 180),
          ...(d.imageUri ? { imageUri: d.imageUri } : {}),
          ...(imagePath ? { imagePath } : {}),
          ...(d.audioUri ? { audioUri: d.audioUri } : {}),
          ...(audioPath ? { audioPath } : {}),
        });
        req.hooks?.onProgress?.({
          phase: "scene_prep",
          completed: i + 1,
          total: collected.drafts.length,
          currentItem: d.title || d.subtitle?.slice(0, 60) || `scene-${i + 1}`,
          message: `分镜素材准备完成 (${i + 1}/${collected.drafts.length})`,
        });
      }

      let globalAudioPath: string | undefined;
      let globalAudioUri: string | undefined;
      const hasPerSceneAudio = verifiedDrafts.some((d) => Boolean(d.audioPath));
      if (!hasPerSceneAudio && collected.globalAudioUri) {
        globalAudioUri = collected.globalAudioUri;
        globalAudioPath = verifyReadUri(globalAudioUri);
      }

      // Compute effective xfade transition duration & exact timeline per scene
      const minSceneDur = Math.min(...verifiedDrafts.map((d) => d.durationSec));
      const useFade =
        transition === "fade" &&
        verifiedDrafts.length >= 2 &&
        minSceneDur >= 0.4;
      const effectiveTd = useFade
        ? Number(Math.min(transitionDurationSec, minSceneDur * 0.4).toFixed(3))
        : 0;

      const scenes: ResolvedScene[] = [];
      let cursor = 0;
      for (let i = 0; i < verifiedDrafts.length; i += 1) {
        const d = verifiedDrafts[i]!;
        const startSec = Number(cursor.toFixed(3));
        const endSec = Number((startSec + d.durationSec).toFixed(3));
        scenes.push({
          index: i,
          ...(d.title ? { title: d.title } : {}),
          ...(d.subtitle ? { subtitle: d.subtitle } : {}),
          durationSec: d.durationSec,
          ...(d.imageUri ? { imageUri: d.imageUri } : {}),
          ...(d.imagePath ? { imagePath: d.imagePath } : {}),
          ...(d.audioUri ? { audioUri: d.audioUri } : {}),
          ...(d.audioPath ? { audioPath: d.audioPath } : {}),
          startSec,
          endSec,
        });
        cursor = endSec - (i < verifiedDrafts.length - 1 ? effectiveTd : 0);
      }
      const totalDurationSec = Number(Math.max(0.5, cursor).toFixed(3));

      await mkdir(dirname(outputTarget.absolutePath), { recursive: true });

      // Generate SRT sidecar whenever any scene carries subtitle text
      const srtText = buildSrtContent(scenes);
      let srtAttachment: MediaAttachment | undefined;
      let srtAbsolutePath: string | undefined;
      if (srtText.trim().length > 0) {
        srtAbsolutePath = outputTarget.absolutePath.replace(/\.mp4$/i, ".srt");
        const srtBytes = Buffer.from(srtText, "utf8");
        await writeFile(srtAbsolutePath, srtBytes);
        const srtRelUri = toPortableUri(relative(outputTarget.cwdReal, srtAbsolutePath));
        srtAttachment = {
          id: `video-srt-${sanitizeNodeUid(this.nodeUid)}-${Date.now()}`,
          kind: "file",
          uri: srtRelUri,
          mimeType: "application/x-subrip",
          name: srtRelUri.split("/").pop() ?? "subtitles.srt",
          sha256: createHash("sha256").update(srtBytes).digest("hex"),
          sizeBytes: srtBytes.byteLength,
        };
        req.hooks?.onProgress?.({
          phase: "subtitles_prep",
          completed: 1,
          total: 1,
          currentItem: srtAttachment.name,
          message: "SRT 字幕轨道准备完成",
          partialAttachments: [srtAttachment],
        });
      }

      let subtitlesBurned = false;
      const warnings: string[] = [];

      req.hooks?.onProgress?.({
        phase: "ffmpeg_render",
        completed: 0,
        total: 1,
        currentItem: outputTarget.relativeUri,
        message: `开始 FFmpeg 视频合成（${scenes.length} 镜 · ${width}×${height} · ${fps}fps）`,
      });

      // Windows 沙箱/杀软可能拦截 ffmpeg 直接打开磁盘输出文件；通过 stdout pipe:1
      // 流式直写临时文件并原子重命名（O(1) 内存，256 MiB 上限），跨平台零权限报错且防 OOM。
      const runCompose = async (
        withBurnedSubtitles: boolean,
      ): Promise<{
        ok: boolean;
        bytesWritten: number;
        sha256: string;
        stderr: string;
        timedOut: boolean;
      }> => {
        const args = this.buildFfmpegArgs({
          scenes,
          width,
          height,
          fps,
          kenBurns,
          useFade,
          effectiveTd,
          totalDurationSec,
          ...(globalAudioPath ? { globalAudioPath } : {}),
          ...(withBurnedSubtitles && srtAbsolutePath ? { burnSrtPath: srtAbsolutePath } : {}),
        });
        const res = await runFfmpegToFile(args, outputTarget.absolutePath, {
          command: ffmpeg,
          timeoutMs: COMPOSE_TIMEOUT_MS,
          signal: req.signal,
          label: `video-compose:${this.nodeUid}`,
        });
        return {
          ok: !res.timedOut && res.code === 0 && res.bytesWritten > 0,
          bytesWritten: res.bytesWritten,
          sha256: res.sha256,
          stderr: res.stderr,
          timedOut: res.timedOut,
        };
      };

      let composeRes: {
        ok: boolean;
        bytesWritten: number;
        sha256: string;
        stderr: string;
        timedOut: boolean;
      };
      if (burnSubtitles && srtAbsolutePath) {
        composeRes = await runCompose(true);
        if (composeRes.ok) {
          subtitlesBurned = true;
        } else if (!composeRes.timedOut) {
          warnings.push("烧录字幕滤镜不可用，已自动回退为外挂 .srt 字幕合成视频");
          composeRes = await runCompose(false);
        }
      } else {
        composeRes = await runCompose(false);
      }

      if (composeRes.timedOut) {
        return { content: "", error: "video_compose_timeout: FFmpeg 视频合成超时" };
      }
      if (!composeRes.ok) {
        const tail = composeRes.stderr
          .split(/\r?\n/)
          .filter(Boolean)
          .slice(-6)
          .join(" ")
          .slice(0, 600);
        return {
          content: "",
          error: `video_compose_failed: FFmpeg 合成失败：${redactErrorSecrets(tail || "未知错误")}`,
        };
      }

      const probed = await probeMediaFile(ffmpeg, outputTarget.absolutePath, 15_000, req.signal).catch(
        () => ({} as VideoProbe),
      );
      const videoAttachment: MediaAttachment = {
        id: `video-composed-${sanitizeNodeUid(this.nodeUid)}-${Date.now()}`,
        kind: "video",
        uri: outputTarget.relativeUri,
        mimeType: "video/mp4",
        name: outputTarget.relativeUri.split("/").pop() ?? "composed.mp4",
        width: probed.width ?? width,
        height: probed.height ?? height,
        sha256: composeRes.sha256,
        sizeBytes: composeRes.bytesWritten,
      };
      req.hooks?.onProgress?.({
        phase: "ffmpeg_render",
        completed: 1,
        total: 1,
        currentItem: videoAttachment.name,
        message: `FFmpeg 视频合成完成（${videoAttachment.width}×${videoAttachment.height} · ${(probed.durationSec ?? totalDurationSec).toFixed(2)}s）`,
        partialAttachments: [videoAttachment],
      });

      const manifest = {
        ...(collected.title ? { title: collected.title } : {}),
        video: {
          uri: videoAttachment.uri,
          mimeType: videoAttachment.mimeType,
          width: videoAttachment.width,
          height: videoAttachment.height,
          fps: probed.fps ?? fps,
          durationSec: probed.durationSec ?? totalDurationSec,
          sizeBytes: videoAttachment.sizeBytes,
          sha256: videoAttachment.sha256,
          hasAudio: probed.hasAudio ?? (hasPerSceneAudio || Boolean(globalAudioPath)),
        },
        ...(srtAttachment ? { srt: { uri: srtAttachment.uri, sizeBytes: srtAttachment.sizeBytes } } : {}),
        subtitlesBurned,
        transition: useFade ? "fade" : "cut",
        transitionDurationSec: effectiveTd,
        kenBurns,
        ...(globalAudioUri ? { globalAudioUri } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
        scenes: scenes.map((s) => ({
          index: s.index,
          ...(s.title ? { title: s.title } : {}),
          ...(s.subtitle ? { subtitle: s.subtitle } : {}),
          ...(s.imageUri ? { imageUri: s.imageUri } : { textSlideFallback: true }),
          ...(s.audioUri ? { audioUri: s.audioUri } : {}),
          startSec: s.startSec,
          endSec: s.endSec,
          durationSec: s.durationSec,
        })),
      };

      const attachments = srtAttachment ? [videoAttachment, srtAttachment] : [videoAttachment];
      const summaryLines = [
        `## 视频合成完成（本地 FFmpeg）`,
        `- 成片：\`${videoAttachment.uri}\`（${videoAttachment.width}×${videoAttachment.height} · ${fps}fps · ${(probed.durationSec ?? totalDurationSec).toFixed(2)}s · ${(videoAttachment.sizeBytes! / 1024).toFixed(1)} KB）`,
        `- 分镜数：${scenes.length} 镜（转场：${useFade ? `fade ${effectiveTd}s` : "cut"}${kenBurns ? " · 推拉动效" : ""}）`,
        ...(srtAttachment ? [`- 字幕：\`${srtAttachment.uri}\`${subtitlesBurned ? "（已烧录）" : "（外挂 SRT）"}`] : []),
        ...(warnings.length > 0 ? warnings.map((w) => `- 提示：${w}`) : []),
      ];
      const summaryMd = summaryLines.join("\n");
      const manifestJson = JSON.stringify(manifest, null, 2);

      return {
        content: summaryMd,
        verdict: "PASS",
        route: "pass",
        attachments,
        portOutputs: {
          video: {
            content: summaryMd,
            attachments: [videoAttachment],
            dataType: "video",
          },
          srt: {
            content: srtText,
            ...(srtAttachment ? { attachments: [srtAttachment] } : {}),
            dataType: "file",
          },
          manifest: {
            content: manifestJson,
            dataType: "json",
          },
        },
      };
    } catch (err) {
      if (err instanceof SandboxAccessError) {
        return { content: "", error: redactErrorSecrets(err.message) };
      }
      return {
        content: "",
        error: redactErrorSecrets(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  private collectInputs(req: NodeRequestV2): {
    title?: string;
    drafts: RawSceneDraft[];
    globalAudioUri?: string;
  } {
    let title: string | undefined;
    let drafts: RawSceneDraft[] = [];

    // 1. Collect explicit scenes port or req.input JSON
    const sceneTexts = [
      ...(req.portInputs?.scenes ?? []).map((e) => e.content),
      ...(req.portInputs?.scenes?.length ? [] : [req.input]),
    ].filter((s) => typeof s === "string" && s.trim().length > 0);

    for (const txt of sceneTexts) {
      const parsed = parseStoryboardDrafts(txt);
      if (parsed.title && !title) title = parsed.title;
      if (parsed.drafts.length > 0) {
        drafts.push(...parsed.drafts);
      }
    }

    // 2. If no JSON scenes were found, try req.bundleItems (from loop/collector/chamber default port)
    if (drafts.length === 0 && Array.isArray(req.bundleItems) && req.bundleItems.length > 0) {
      for (const item of req.bundleItems) {
        const imgAtt = (item.attachments ?? []).find(isImageAttachment);
        const audioAtt = (item.attachments ?? []).find(isAudioAttachment);
        const parsedItem = tryParseJson(item.content);
        let parsedDraft: RawSceneDraft = {};
        const trimmedContent = item.content.trim();
        const isAttachmentUriEcho =
          trimmedContent.length > 0 &&
          (item.attachments ?? []).some(
            (att) =>
              att.uri?.trim() === trimmedContent ||
              (att.name?.trim() && att.name.trim() === trimmedContent),
          );
        if (parsedItem && typeof parsedItem === "object" && !Array.isArray(parsedItem)) {
          parsedDraft = draftFromRecord(parsedItem as Record<string, unknown>);
        } else if (trimmedContent && !isAttachmentUriEcho) {
          parsedDraft = { subtitle: trimmedContent };
        }
        drafts.push({
          ...parsedDraft,
          ...(imgAtt?.uri ? { imageUri: imgAtt.uri } : {}),
          ...(audioAtt?.uri ? { audioUri: audioAtt.uri } : {}),
        });
      }
    }

    // 3. Collect standalone image & audio attachments from ports + req.attachments
    const imageUris: string[] = [];
    const seenImg = new Set<string>();
    const addImg = (uri: string | undefined): void => {
      const clean = uri?.trim();
      if (!clean || seenImg.has(clean)) return;
      seenImg.add(clean);
      imageUris.push(clean);
    };
    const audioUris: string[] = [];
    const seenAudio = new Set<string>();
    const addAudio = (uri: string | undefined): void => {
      const clean = uri?.trim();
      if (!clean || seenAudio.has(clean)) return;
      seenAudio.add(clean);
      audioUris.push(clean);
    };

    for (const entry of req.portInputs?.images ?? []) {
      for (const att of entry.attachments ?? []) {
        if (isImageAttachment(att)) addImg(att.uri);
      }
    }
    for (const entry of req.portInputs?.scenes ?? []) {
      for (const att of entry.attachments ?? []) {
        if (isImageAttachment(att)) addImg(att.uri);
        if (isAudioAttachment(att)) addAudio(att.uri);
      }
    }
    for (const entry of req.portInputs?.audio ?? []) {
      for (const att of entry.attachments ?? []) {
        if (isAudioAttachment(att)) addAudio(att.uri);
      }
    }
    for (const att of req.attachments ?? []) {
      if (isImageAttachment(att)) addImg(att.uri);
      if (isAudioAttachment(att)) addAudio(att.uri);
    }

    // 4. Merge standalone images with drafts (or build drafts purely from images)
    if (drafts.length === 0 && imageUris.length > 0) {
      drafts = imageUris.map((uri) => ({ imageUri: uri }));
    } else if (drafts.length > 0 && imageUris.length > 0) {
      let imgIdx = 0;
      for (const draft of drafts) {
        if (!draft.imageUri && imgIdx < imageUris.length) {
          draft.imageUri = imageUris[imgIdx];
          imgIdx += 1;
        }
      }
    }

    // 5. Merge subtitle side-input (if provided)
    const subtitleOverrides = parseSubtitleOverrides(
      (req.portInputs?.subtitles ?? []).map((e) => e.content),
    );
    if (subtitleOverrides.length > 0) {
      if (drafts.length === 0) {
        drafts = subtitleOverrides;
      } else {
        for (let i = 0; i < drafts.length && i < subtitleOverrides.length; i += 1) {
          const ov = subtitleOverrides[i]!;
          if (!drafts[i]!.subtitle && ov.subtitle) drafts[i]!.subtitle = ov.subtitle;
          if (!drafts[i]!.title && ov.title) drafts[i]!.title = ov.title;
          if (drafts[i]!.durationSec === undefined && ov.durationSec !== undefined) {
            drafts[i]!.durationSec = ov.durationSec;
          }
        }
      }
    }

    // 6. Pair standalone audio: if N audio files match N scenes and scenes lack audioUri, pair 1:1; else treat first as global BGM/narration
    let globalAudioUri: string | undefined;
    const anySceneHasAudio = drafts.some((d) => Boolean(d.audioUri));
    if (!anySceneHasAudio && audioUris.length > 0) {
      if (audioUris.length === drafts.length && drafts.length > 1) {
        for (let i = 0; i < drafts.length; i += 1) {
          drafts[i]!.audioUri = audioUris[i];
        }
      } else {
        globalAudioUri = audioUris[0];
      }
    }

    return { ...(title ? { title } : {}), drafts, ...(globalAudioUri ? { globalAudioUri } : {}) };
  }

  private buildFfmpegArgs(params: {
    scenes: readonly ResolvedScene[];
    width: number;
    height: number;
    fps: number;
    kenBurns: boolean;
    useFade: boolean;
    effectiveTd: number;
    totalDurationSec: number;
    globalAudioPath?: string;
    burnSrtPath?: string;
  }): string[] {
    const {
      scenes,
      width,
      height,
      fps,
      kenBurns,
      useFade,
      effectiveTd,
      totalDurationSec,
      globalAudioPath,
      burnSrtPath,
    } = params;

    const inputArgs: string[] = [];
    const filters: string[] = [];
    let nextInputIdx = 0;

    // Video streams
    for (let i = 0; i < scenes.length; i += 1) {
      const scene = scenes[i]!;
      const frames = Math.max(1, Math.round(scene.durationSec * fps));
      if (scene.imagePath) {
        const idx = nextInputIdx++;
        if (kenBurns) {
          inputArgs.push("-i", scene.imagePath);
          // Scale+pad to exact target frame, then apply smooth slow zoom-in across exact frame count
          filters.push(
            `[${idx}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
              `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=#0f172a,setsar=1,` +
              `zoompan=z='min(zoom+0.001,1.10)':d=${frames}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${width}x${height}:fps=${fps},` +
              `settb=1/${fps},setpts=PTS-STARTPTS,format=yuv420p[v${i}]`,
          );
        } else {
          inputArgs.push("-loop", "1", "-t", String(scene.durationSec), "-i", scene.imagePath);
          filters.push(
            `[${idx}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
              `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=#0f172a,setsar=1,` +
              `fps=${fps},settb=1/${fps},setpts=PTS-STARTPTS,format=yuv420p[v${i}]`,
          );
        }
      } else {
        // Text-slide solid color fallback frame (zero external font dependency)
        filters.push(
          `color=c=#1e293b:s=${width}x${height}:d=${scene.durationSec}:r=${fps},` +
            `settb=1/${fps},setpts=PTS-STARTPTS,format=yuv420p[v${i}]`,
        );
      }
    }

    let videoOutLabel: string;
    if (scenes.length === 1) {
      videoOutLabel = "v0";
    } else if (useFade) {
      let prev = "v0";
      for (let i = 1; i < scenes.length; i += 1) {
        const outLabel = i === scenes.length - 1 ? "vmerged" : `vx${i}`;
        const offset = Number(scenes[i]!.startSec.toFixed(3));
        filters.push(
          `[${prev}][v${i}]xfade=transition=fade:duration=${effectiveTd}:offset=${offset}[${outLabel}]`,
        );
        prev = outLabel;
      }
      videoOutLabel = "vmerged";
    } else {
      const concatInputs = scenes.map((_, i) => `[v${i}]`).join("");
      filters.push(`${concatInputs}concat=n=${scenes.length}:v=1:a=0[vmerged]`);
      videoOutLabel = "vmerged";
    }

    if (burnSrtPath) {
      const escaped = escapeSubtitlesFilterPath(burnSrtPath);
      filters.push(`[${videoOutLabel}]subtitles='${escaped}'[vsub]`);
      videoOutLabel = "vsub";
    }

    // Audio streams
    let audioOutLabel: string | undefined;
    const scenesWithAudio = scenes.filter((s) => Boolean(s.audioPath));
    if (scenesWithAudio.length > 0) {
      const delayedLabels: string[] = [];
      for (const scene of scenesWithAudio) {
        const idx = nextInputIdx++;
        inputArgs.push("-i", scene.audioPath!);
        const delayMs = Math.max(0, Math.round(scene.startSec * 1000));
        const lbl = `as${scene.index}`;
        filters.push(
          `[${idx}:a]aformat=sample_rates=44100:channel_layouts=stereo,` +
            `atrim=0:${scene.durationSec},asetpts=PTS-STARTPTS,` +
            `adelay=${delayMs}|${delayMs}[${lbl}]`,
        );
        delayedLabels.push(`[${lbl}]`);
      }
      if (delayedLabels.length === 1) {
        const single = delayedLabels[0]!.slice(1, -1);
        filters.push(`[${single}]apad=whole_dur=${totalDurationSec},atrim=0:${totalDurationSec}[aout]`);
      } else {
        filters.push(
          `${delayedLabels.join("")}amix=inputs=${delayedLabels.length}:duration=longest:normalize=0,` +
            `apad=whole_dur=${totalDurationSec},atrim=0:${totalDurationSec}[aout]`,
        );
      }
      audioOutLabel = "aout";
    } else if (globalAudioPath) {
      const idx = nextInputIdx++;
      inputArgs.push("-i", globalAudioPath);
      filters.push(
        `[${idx}:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${totalDurationSec},asetpts=PTS-STARTPTS[aout]`,
      );
      audioOutLabel = "aout";
    }

    const args: string[] = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      ...inputArgs,
      "-filter_complex",
      filters.join(";"),
      "-map",
      `[${videoOutLabel}]`,
      ...(audioOutLabel ? ["-map", `[${audioOutLabel}]`] : []),
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "23",
      "-pix_fmt",
      "yuv420p",
      "-r",
      String(fps),
      ...(audioOutLabel ? ["-c:a", "aac", "-b:a", "128k"] : ["-an"]),
      "-movflags",
      "frag_keyframe+empty_moov+default_base_moof",
      "-f",
      "mp4",
      "pipe:1",
    ];
    return args;
  }

  async reset(): Promise<void> {
    /* 无状态 */
  }

  refresh(): void {
    /* 无状态 */
  }

  dispose(): void {
    /* 无状态 */
  }
}
