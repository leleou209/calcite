/**
 * 原生视频解析执行器（G3）。
 *
 * 背景：此前 G3 依赖实验室外部 Python/OpenCV 先把视频抽成 8 帧，再让 Calcite 读取
 * manifest；产品本身没有“视频 → 帧/时间码”的原生能力。本执行器把这一步收进
 * `builtin:source-video`：运行时调用随包分发的 ffmpeg 读取时长/分辨率/帧率并抽帧，
 * 向下游同时传递原视频与帧附件，并输出可读的镜头清单 Markdown。
 *
 * 边界：
 * - 仅当 `source.mode === "media"` 且 `source.video.enabled === true` 时启用；
 * - 视频路径必须通过 PathSandbox（工作区相对路径或 mount:// 连线授权）；
 * - 帧输出到工作区 `video-frames/<hash>/`，避免 `.calcite` 内部目录被沙箱禁止读取；
 * - ffmpeg 失败时返回明确错误，不回退到伪造时间码。
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type {
  CompiledNodePlan,
  MediaAttachment,
  NodeExecutorV2,
  NodeMountGrant,
  NodeRequestV2,
  NodeResultV2,
  VideoParseConfig,
} from "@calcite/contract";
import {
  parseFfmpegProbe,
  probeMediaFile,
  resolveFfmpegPath,
  runFfmpegBuffer,
  type VideoProbe,
} from "./ffmpeg-helper.ts";
import {
  PathSandbox,
  collectWiredAttachmentReadPaths,
  type SandboxMount,
} from "./path-sandbox.ts";

export { parseFfmpegProbe, type VideoProbe };

const DEFAULT_INTERVAL_SEC = 2;
const DEFAULT_MAX_FRAMES = 16;
const DEFAULT_FRAME_WIDTH = 640;
const PROBE_TIMEOUT_MS = 20_000;
const EXTRACT_TIMEOUT_MS = 120_000;
const VIDEO_EXT_RE = /\.(mp4|webm|mov|mkv|avi|m4v|ogv)$/i;

export interface VideoSourceNodeExecutorOptions {
  workspaceDir: string;
  agentDir?: string;
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
  resolveMountGrants?: (
    grants: readonly (NodeMountGrant | string)[] | undefined,
  ) => SandboxMount[];
}

export interface ExtractedVideoFrame {
  index: number;
  timeSec: number;
  file: string;
  uri: string;
  width?: number;
  height?: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function positiveNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function toPortableUri(path: string): string {
  return path.split("\\").join("/");
}

function videoAttachments(
  req: NodeRequestV2,
  configuredAttachments?: readonly MediaAttachment[],
): MediaAttachment[] {
  const seen = new Set<string>();
  const found: MediaAttachment[] = [];
  const candidates = [
    ...(req.attachments ?? []),
    ...(configuredAttachments ?? []),
  ];
  for (const attachment of candidates) {
    const uri = attachment.uri?.trim();
    if (!uri || seen.has(uri)) continue;
    const looksVideo =
      attachment.kind === "video" ||
      attachment.mimeType?.toLowerCase().startsWith("video/") === true ||
      VIDEO_EXT_RE.test(uri);
    if (!looksVideo) continue;
    seen.add(uri);
    found.push(attachment);
  }
  return found;
}

export function splitJpegFrames(buffer: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  let start = -1;
  for (let index = 0; index < buffer.length - 1; index += 1) {
    if (buffer[index] === 0xff && buffer[index + 1] === 0xd8) {
      start = index;
    }
    if (start >= 0 && buffer[index] === 0xff && buffer[index + 1] === 0xd9) {
      frames.push(buffer.subarray(start, index + 2));
      start = -1;
      index += 1;
    }
  }
  return frames;
}

export class VideoSourceNodeExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly opts: VideoSourceNodeExecutorOptions;

  constructor(node: CompiledNodePlan, opts: VideoSourceNodeExecutorOptions) {
    this.node = node;
    this.nodeUid = node.uid;
    this.opts = opts;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    if (req.signal?.aborted) return { content: "", error: "aborted" };
    const cfg = this.node.config.source?.video;
    if (cfg?.enabled !== true) {
      return { content: req.input, verdict: "PASS", route: "pass" };
    }
    const videos = videoAttachments(req, this.node.config.source?.attachments);
    if (videos.length === 0) {
      return {
        content: "",
        error:
          "video_source_missing_video: 视频素材节点已开启原生解析，但当前没有可读取的视频附件。",
      };
    }
    const video = videos[0]!;
    const reqWithSourceAtts: NodeRequestV2 =
      req.attachments && req.attachments.length > 0
        ? req
        : { ...req, attachments: videos };
    const sandbox = new PathSandbox({
      cwd: req.cwd,
      mounts: this.opts.resolveMountGrants?.(req.mountGrants ?? this.node.config.mountGrants) ?? [],
      allowedReadFiles: collectWiredAttachmentReadPaths(reqWithSourceAtts, this.opts.resolveMountUri),
      allowWrite: true,
      ...(this.opts.agentDir ? { agentDir: this.opts.agentDir } : {}),
    });
    let candidate = video.uri.trim();
    if (candidate.startsWith("mount://")) {
      const resolved = this.opts.resolveMountUri?.(candidate, "read");
      if (!resolved) {
        return { content: "", error: `video_source_unresolved_mount: 无法解析 ${candidate}` };
      }
      candidate = resolved;
    }
    let realPath: string;
    try {
      realPath = sandbox.assertPath(candidate, "read");
    } catch (err) {
      return {
        content: "",
        error: `video_source_unreadable: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    try {
      const ffmpeg = resolveFfmpegPath();
      const info = await stat(realPath);
      const settings = this.normalizedSettings(cfg);
      const key = createHash("sha1")
        .update(
          `${realPath}:${info.size}:${info.mtimeMs}:${settings.intervalSec}:${settings.maxFrames}:${settings.frameWidth}`,
        )
        .digest("hex")
        .slice(0, 16);
      const outDir = join(req.cwd, "video-frames", key);
      await mkdir(outDir, { recursive: true });
      const manifestPath = join(outDir, "manifest.json");
      let probe = await this.probe(ffmpeg, realPath);
      let frames = await this.readExistingFrames(outDir, req.cwd, probe, settings);
      if (frames.length === 0) {
        // Windows 沙箱/杀软会阻止 ffmpeg 直接写工作区外的输出文件；改为 MJPEG 管道，
        // 由 Node 负责落盘（Node 已持有工作区写权限）。
        const extract = await runFfmpegBuffer(
          ffmpeg,
          [
            "-hide_banner",
            "-i",
            realPath,
            "-vf",
            `fps=1/${settings.intervalSec},scale=${settings.frameWidth}:-2`,
            "-frames:v",
            String(settings.maxFrames),
            "-q:v",
            "3",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "-",
          ],
          EXTRACT_TIMEOUT_MS,
          req.signal,
        );
        if (extract.timedOut) {
          return { content: "", error: "video_extract_timeout: ffmpeg 抽帧超时" };
        }
        if (extract.code !== 0) {
          return {
            content: "",
            error: `video_extract_failed: ${extract.stderr.split(/\r?\n/).slice(-4).join(" ").slice(0, 600)}`,
          };
        }
        if (probe.durationSec === undefined || probe.width === undefined) {
          probe = { ...probe, ...parseFfmpegProbe(extract.stderr) };
        }
        const jpegs = splitJpegFrames(extract.stdout).slice(0, settings.maxFrames);
        if (jpegs.length === 0) {
          return { content: "", error: "video_extract_empty: ffmpeg 未返回任何帧" };
        }
        for (let index = 0; index < jpegs.length; index += 1) {
          await writeFile(
            join(outDir, `frame-${String(index).padStart(3, "0")}.jpg`),
            jpegs[index]!,
          );
        }
        frames = await this.readExistingFrames(outDir, req.cwd, probe, settings);
      }
      if (frames.length === 0) {
        return { content: "", error: "video_extract_empty: ffmpeg 未抽出任何帧" };
      }
      const manifest = {
        video: toPortableUri(video.uri),
        realPath: toPortableUri(relative(req.cwd, realPath)),
        ...probe,
        intervalSec: settings.intervalSec,
        frameWidth: settings.frameWidth,
        frames: frames.map((frame) => ({
          index: frame.index,
          timeSec: frame.timeSec,
          file: frame.uri,
          width: frame.width,
          height: frame.height,
        })),
      };
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
      const manifestUri = toPortableUri(relative(req.cwd, manifestPath));
      const frameAttachments: MediaAttachment[] = frames.map((frame) => ({
        id: `video-frame-${key}-${frame.index}`,
        kind: "image",
        uri: frame.uri,
        mimeType: "image/jpeg",
        name: `frame-${String(frame.index).padStart(3, "0")}-${frame.timeSec.toFixed(1)}s.jpg`,
        ...(frame.width ? { width: frame.width } : {}),
        ...(frame.height ? { height: frame.height } : {}),
      }));
      const content = this.buildMarkdown(video, probe, frames, settings, manifestUri);
      const attachments = [video, ...frameAttachments];
      return {
        content,
        verdict: "PASS",
        route: "pass",
        attachments,
        portOutputs: {
          video: {
            content,
            attachments,
            dataType: "video",
          },
        },
      };
    } catch (err) {
      return {
        content: "",
        error: `video_source_failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private normalizedSettings(cfg: VideoParseConfig): {
    intervalSec: number;
    maxFrames: number;
    frameWidth: number;
  } {
    return {
      intervalSec: clamp(positiveNumber(cfg.intervalSec, DEFAULT_INTERVAL_SEC), 0.5, 30),
      maxFrames: Math.round(clamp(positiveNumber(cfg.maxFrames, DEFAULT_MAX_FRAMES), 1, 60)),
      frameWidth: Math.round(clamp(positiveNumber(cfg.frameWidth, DEFAULT_FRAME_WIDTH), 160, 1920)),
    };
  }

  private async probe(ffmpeg: string, realPath: string): Promise<VideoProbe> {
    return probeMediaFile(ffmpeg, realPath, PROBE_TIMEOUT_MS);
  }

  private async readExistingFrames(
    outDir: string,
    baseDir: string,
    probe: VideoProbe,
    settings: { intervalSec: number; frameWidth: number; maxFrames: number },
  ): Promise<ExtractedVideoFrame[]> {
    let names: string[] = [];
    try {
      names = (await readdir(outDir))
        .filter((name) => /^frame-\d+\.jpg$/i.test(name))
        .sort();
    } catch {
      return [];
    }
    if (names.length === 0) return [];
    if (names.length > settings.maxFrames) names = names.slice(0, settings.maxFrames);
    const frameWidth = settings.frameWidth;
    const frameHeight =
      probe.width && probe.height && probe.width > 0
        ? Math.max(2, Math.round((frameWidth * probe.height) / probe.width / 2) * 2)
        : undefined;
    return names.map((name, index) => {
      const absolute = join(outDir, name);
      return {
        index,
        timeSec: Number((index * settings.intervalSec).toFixed(2)),
        file: absolute,
        uri: toPortableUri(relative(baseDir, absolute)),
        ...(frameHeight ? { width: frameWidth, height: frameHeight } : {}),
      } as ExtractedVideoFrame;
    });
  }

  private buildMarkdown(
    video: MediaAttachment,
    probe: VideoProbe,
    frames: readonly ExtractedVideoFrame[],
    settings: { intervalSec: number; frameWidth: number; maxFrames: number },
    manifestUri: string,
  ): string {
    const duration =
      probe.durationSec !== undefined ? `${probe.durationSec.toFixed(2)}s` : "未知";
    const resolution =
      probe.width && probe.height ? `${probe.width}x${probe.height}` : "未知";
    const fps = probe.fps !== undefined ? `${probe.fps.toFixed(2)} fps` : "未知";
    const rows = frames.map(
      (frame) =>
        `| ${frame.index} | ${frame.timeSec.toFixed(1)}s | [${frame.uri}](${frame.uri}) |`,
    );
    return [
      "# 视频原生解析（内置 ffmpeg）",
      "",
      `- 文件：\`${video.uri}\``,
      `- 时长：${duration}`,
      `- 分辨率：${resolution}`,
      `- 帧率：${fps}${probe.codec ? ` · 编码：${probe.codec}` : ""}`,
      `- 抽帧：每 ${settings.intervalSec}s，共 ${frames.length} 帧（宽 ${settings.frameWidth}px）`,
      `- 帧清单：\`${manifestUri}\``,
      "",
      "帧附件已随本节点输出，下游视觉 Agent 可直接读取；以下为时间码索引：",
      "",
      "| # | 时间码 | 帧文件 |",
      "|---|---|---|",
      ...rows,
      "",
      "> 说明：本清单由 Calcite 运行时调用 ffmpeg 原生生成，非外部预抽帧。",
    ].join("\n");
  }

  async reset(): Promise<void> {
    // 无会话状态；帧缓存按视频指纹复用，reset 不主动清盘。
  }

  refresh(): void {
    // 无长驻上下文。
  }

  dispose(): void {
    // 无句柄。
  }
}