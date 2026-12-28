/**
 * 共享 FFmpeg 执行与探测工具（供视频解析 `VideoSourceNodeExecutor` 与视频合成 `VideoComposeExecutor` 共用）。
 *
 * 解析顺序（对齐 Electron `AR-2` 打包契约）：
 * 1. `process.env.FFMPEG_PATH`（存在即命中）
 * 2. Electron 打包目录（`process.resourcesPath` 存在时）：
 *    - `<resourcesPath>/app.asar.unpacked/dist/<exe>`
 *    - `<resourcesPath>/<exe>`
 * 3. 与当前构建产物同级目录：`<moduleDir>/<exe>`（适配 `apps/desktop/dist/daemon.mjs` + `dist/ffmpeg.exe`）
 * 4. `ffmpeg-static` 导出路径（位于 `.asar` 内时自动重写为 `.asar.unpacked`）
 * 5. 回退系统 PATH（`ffmpeg.exe` / `ffmpeg`）
 *
 * 所有子进程均登记至全局 `ProcessSupervisor`，超时/取消/超限一律走进程树强杀，禁止裸 `child.kill()`。
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ffmpegStatic from "ffmpeg-static";
import {
  getProcessSupervisor,
  killProcessTreeSync,
  type ProcessSupervisor,
} from "./process-supervisor.ts";

export const DEFAULT_PROBE_TIMEOUT_MS = 20_000;
export const DEFAULT_FFMPEG_PROCESS_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_FFMPEG_BUFFER_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_FFMPEG_FILE_MAX_BYTES = 256 * 1024 * 1024;
const STDERR_CAP_CHARS = 256 * 1024;

export interface VideoProbe {
  durationSec?: number;
  width?: number;
  height?: number;
  fps?: number;
  codec?: string;
  hasAudio?: boolean;
  audioCodec?: string;
}

export interface FfmpegProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface FfmpegBufferResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
}

export interface RunFfmpegBufferOptions {
  maxOutputBytes?: number;
  supervisor?: ProcessSupervisor;
  label?: string;
}

export interface RunFfmpegToFileOptions {
  /** FFmpeg 可执行文件路径（省略时自动调用 `resolveFfmpegPath()`）。 */
  command?: string;
  /** 超时毫秒数（默认 180_000ms）。 */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 最大允许写入字节数（默认 256 MiB；超限立即树杀 FFmpeg 并抛 `video_compose_output_too_large`）。 */
  maxOutputBytes?: number;
  supervisor?: ProcessSupervisor;
  label?: string;
}

export interface FfmpegFileResult {
  code: number | null;
  stderr: string;
  timedOut: boolean;
  bytesWritten: number;
  sha256: string;
  destPath: string;
}

export interface ResolveFfmpegPathOptions {
  envFfmpegPath?: string;
  resourcesPath?: string;
  moduleDir?: string;
  ffmpegStaticPath?: string | null;
  platform?: NodeJS.Platform;
  exists?: (candidate: string) => boolean;
  /** 测试用：设为 false 时禁止回退裸 `"ffmpeg"` / `"ffmpeg.exe"`。 */
  allowPathFallback?: boolean;
}

function getModuleDirSafe(): string | undefined {
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return undefined;
  }
}

function rewriteAsarToUnpacked(p: string): string | undefined {
  const rewritten = p.replace(/app\.asar([\\/])/i, "app.asar.unpacked$1");
  return rewritten !== p ? rewritten : undefined;
}

function appendStderrCapped(current: string, chunk: string): string {
  if (current.length >= STDERR_CAP_CHARS) {
    return (current + chunk).slice(-STDERR_CAP_CHARS);
  }
  const next = current + chunk;
  return next.length > STDERR_CAP_CHARS ? next.slice(-STDERR_CAP_CHARS) : next;
}

export function resolveFfmpegPath(opts: ResolveFfmpegPathOptions = {}): string {
  const platform = opts.platform ?? process.platform;
  const exe = platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const exists = opts.exists ?? existsSync;
  const envPath = opts.envFfmpegPath !== undefined ? opts.envFfmpegPath : process.env.FFMPEG_PATH;
  const resourcesPath =
    opts.resourcesPath !== undefined
      ? opts.resourcesPath
      : (process as { resourcesPath?: string }).resourcesPath;
  const moduleDir = opts.moduleDir !== undefined ? opts.moduleDir : getModuleDirSafe();
  const staticPath =
    opts.ffmpegStaticPath !== undefined
      ? opts.ffmpegStaticPath
      : (ffmpegStatic as unknown as string | null);

  const fileCandidates: string[] = [];
  const pushFile = (p: string | null | undefined): void => {
    if (typeof p !== "string") return;
    const trimmed = p.trim();
    if (!trimmed || fileCandidates.includes(trimmed)) return;
    fileCandidates.push(trimmed);
  };

  // 1. 显式环境变量 FFMPEG_PATH
  pushFile(envPath);

  // 2. Electron 打包路径（process.resourcesPath）
  if (typeof resourcesPath === "string" && resourcesPath.trim().length > 0) {
    const resRoot = resourcesPath.trim();
    pushFile(join(resRoot, "app.asar.unpacked", "dist", exe));
    pushFile(join(resRoot, exe));
  }

  // 3. 构建产物同级目录（如 apps/desktop/dist/daemon.mjs 旁边的 dist/ffmpeg.exe）
  if (typeof moduleDir === "string" && moduleDir.trim().length > 0) {
    pushFile(join(moduleDir.trim(), exe));
  }

  // 4. ffmpeg-static 导出路径（优先尝试 .asar.unpacked 重写路径）
  if (typeof staticPath === "string" && staticPath.trim().length > 0) {
    const unpacked = rewriteAsarToUnpacked(staticPath.trim());
    if (unpacked) pushFile(unpacked);
    pushFile(staticPath.trim());
  }

  for (const candidate of fileCandidates) {
    if (exists(candidate)) return candidate;
  }

  // 5. 回退系统 PATH
  if (opts.allowPathFallback !== false) {
    return exe;
  }

  throw new Error(
    "ffmpeg_not_available: 未找到 ffmpeg。请确认 ffmpeg-static 已安装，或设置 FFMPEG_PATH。",
  );
}

export function runFfmpegProcess(
  command: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
  opts?: { supervisor?: ProcessSupervisor; maxOutputBytes?: number; label?: string },
): Promise<FfmpegProcessResult> {
  const supervisor = opts?.supervisor ?? getProcessSupervisor();
  const maxBytes = opts?.maxOutputBytes ?? DEFAULT_FFMPEG_PROCESS_MAX_BYTES;
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const child = spawn(command, args, {
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const unregister = supervisor.register(child, {
      kind: "ffmpeg",
      label: opts?.label ?? "ffmpeg-process",
    });

    let stdout = "";
    let stdoutBytes = 0;
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      unregister();
    };

    const onAbort = (): void => {
      killProcessTreeSync(child, "SIGKILL");
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTreeSync(child, "SIGKILL");
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdoutBytes >= maxBytes) return;
      const chunkBytes = Buffer.byteLength(chunk, "utf8");
      if (stdoutBytes + chunkBytes <= maxBytes) {
        stdout += chunk;
        stdoutBytes += chunkBytes;
      } else {
        const remaining = Math.max(0, maxBytes - stdoutBytes);
        stdout += Buffer.from(chunk, "utf8").subarray(0, remaining).toString("utf8");
        stdoutBytes = maxBytes;
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = appendStderrCapped(stderr, chunk);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({ code, stdout, stderr, timedOut });
    });
  });
}

export function runFfmpegBuffer(
  command: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
  opts?: RunFfmpegBufferOptions,
): Promise<FfmpegBufferResult> {
  const supervisor = opts?.supervisor ?? getProcessSupervisor();
  const maxOutputBytes =
    opts?.maxOutputBytes !== undefined && opts.maxOutputBytes > 0
      ? opts.maxOutputBytes
      : DEFAULT_FFMPEG_BUFFER_MAX_BYTES;

  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const child = spawn(command, args, {
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const unregister = supervisor.register(child, {
      kind: "ffmpeg",
      label: opts?.label ?? "ffmpeg-buffer",
    });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let stderr = "";
    let timedOut = false;
    let tooLargeError: Error | null = null;
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      unregister();
    };

    const onAbort = (): void => {
      killProcessTreeSync(child, "SIGKILL");
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTreeSync(child, "SIGKILL");
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (tooLargeError) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxOutputBytes) {
        tooLargeError = new Error(
          `video_compose_output_too_large: FFmpeg 内存管道输出超过上限（>${maxOutputBytes} 字节）`,
        );
        chunks.length = 0;
        killProcessTreeSync(child, "SIGKILL");
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = appendStderrCapped(stderr, chunk);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(tooLargeError ?? error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (tooLargeError) {
        reject(tooLargeError);
        return;
      }
      resolvePromise({ code, stdout: Buffer.concat(chunks, totalBytes), stderr, timedOut });
    });
  });
}

/**
 * 将 FFmpeg stdout 流式直写临时文件并原子重命名至 `destPath`（O(1) 内存占用）：
 * - 边写边算 SHA-256，绝不将整个视频缓冲进堆内存；
 * - 遵守 `createWriteStream` 背压；
 * - 超过 `maxOutputBytes`（默认 256 MiB）立即树杀 FFmpeg、销毁临时文件并 fail-loud 抛 `video_compose_output_too_large`。
 */
export async function runFfmpegToFile(
  args: string[],
  destPath: string,
  opts: RunFfmpegToFileOptions = {},
): Promise<FfmpegFileResult> {
  if (opts.signal?.aborted) {
    throw new Error("aborted");
  }
  const command = opts.command ?? resolveFfmpegPath();
  const timeoutMs =
    opts.timeoutMs !== undefined && opts.timeoutMs > 0 ? opts.timeoutMs : 180_000;
  const maxOutputBytes =
    opts.maxOutputBytes !== undefined && opts.maxOutputBytes > 0
      ? opts.maxOutputBytes
      : DEFAULT_FFMPEG_FILE_MAX_BYTES;
  const supervisor = opts.supervisor ?? getProcessSupervisor();

  await mkdir(dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;

  const result = await new Promise<{
    code: number | null;
    stderr: string;
    timedOut: boolean;
    aborted: boolean;
    bytesWritten: number;
    sha256: string;
    fatalError?: Error;
  }>((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const unregister = supervisor.register(child, {
      kind: "ffmpeg",
      label: opts.label ?? "ffmpeg-to-file",
    });

    const hash = createHash("sha256");
    const ws = createWriteStream(tmpPath);

    let bytesWritten = 0;
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let fatalError: Error | undefined;
    let childClosed = false;
    let childExitCode: number | null = null;
    let streamDone = false;
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      unregister();
    };

    const failStreamAndKill = (err: Error): void => {
      if (!fatalError) fatalError = err;
      try {
        child.stdout.pause();
      } catch {
        /* ignore */
      }
      try {
        ws.destroy();
      } catch {
        /* ignore */
      }
      killProcessTreeSync(child, "SIGKILL");
    };

    const tryFinish = (): void => {
      if (settled || !childClosed || !streamDone) return;
      settled = true;
      cleanup();
      resolveRun({
        code: childExitCode,
        stderr,
        timedOut,
        aborted,
        bytesWritten,
        sha256: hash.digest("hex"),
        ...(fatalError ? { fatalError } : {}),
      });
    };

    const onAbort = (): void => {
      aborted = true;
      failStreamAndKill(new Error("aborted"));
    };
    if (opts.signal) opts.signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        ws.destroy();
      } catch {
        /* ignore */
      }
      killProcessTreeSync(child, "SIGKILL");
    }, timeoutMs);
    timer.unref?.();

    ws.on("error", (err) => {
      streamDone = true;
      failStreamAndKill(err instanceof Error ? err : new Error(String(err)));
      tryFinish();
    });
    ws.on("finish", () => {
      streamDone = true;
      tryFinish();
    });
    ws.on("close", () => {
      streamDone = true;
      tryFinish();
    });

    child.stdout.on("data", (chunk: Buffer) => {
      if (fatalError || timedOut || aborted) return;
      bytesWritten += chunk.byteLength;
      if (bytesWritten > maxOutputBytes) {
        failStreamAndKill(
          new Error(
            `video_compose_output_too_large: FFmpeg 视频输出超过安全上限（>${maxOutputBytes} 字节）`,
          ),
        );
        return;
      }
      hash.update(chunk);
      if (!ws.write(chunk)) {
        child.stdout.pause();
        ws.once("drain", () => {
          if (!fatalError && !timedOut && !aborted) {
            child.stdout.resume();
          }
        });
      }
    });

    child.stdout.on("end", () => {
      if (!ws.destroyed && !ws.writableEnded) {
        ws.end();
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = appendStderrCapped(stderr, chunk);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.destroy();
      } catch {
        /* ignore */
      }
      rejectRun(fatalError ?? err);
    });

    child.on("close", (code) => {
      childClosed = true;
      childExitCode = code;
      if (!ws.destroyed && !ws.writableEnded) {
        ws.end();
      }
      tryFinish();
    });
  });

  if (result.fatalError) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw result.fatalError;
  }

  if (result.timedOut || result.code !== 0 || result.bytesWritten === 0) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    return {
      code: result.code,
      stderr: result.stderr,
      timedOut: result.timedOut,
      bytesWritten: result.bytesWritten,
      sha256: result.sha256,
      destPath,
    };
  }

  try {
    await rename(tmpPath, destPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }

  return {
    code: result.code,
    stderr: result.stderr,
    timedOut: false,
    bytesWritten: result.bytesWritten,
    sha256: result.sha256,
    destPath,
  };
}

export function parseFfmpegProbe(stderr: string): VideoProbe {
  const probe: VideoProbe = {};
  const duration = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  if (duration) {
    probe.durationSec =
      Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]);
  }
  const lines = stderr.split(/\r?\n/);
  const videoLine = lines.find((line) => /Stream #\d+:\d+.*Video:/.test(line));
  if (videoLine) {
    const dimensions = /(\d{2,5})x(\d{2,5})/.exec(videoLine);
    if (dimensions) {
      probe.width = Number(dimensions[1]);
      probe.height = Number(dimensions[2]);
    }
    const fps = /([\d.]+)\s*fps\b/.exec(videoLine);
    if (fps) probe.fps = Number(fps[1]);
    const codec = /Video:\s*([a-zA-Z0-9_]+)/.exec(videoLine);
    if (codec) probe.codec = codec[1];
  }
  const audioLine = lines.find((line) => /Stream #\d+:\d+.*Audio:/.test(line));
  if (audioLine) {
    probe.hasAudio = true;
    const audioCodec = /Audio:\s*([a-zA-Z0-9_]+)/.exec(audioLine);
    if (audioCodec) probe.audioCodec = audioCodec[1];
  }
  return probe;
}

export async function probeMediaFile(
  ffmpegPath: string,
  filePath: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<VideoProbe> {
  const result = await runFfmpegProcess(
    ffmpegPath,
    ["-hide_banner", "-i", filePath],
    timeoutMs,
    signal,
  );
  return parseFfmpegProbe(result.stderr);
}
