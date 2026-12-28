/**
 * G3 原生视频解析回归：
 * - ffmpeg stderr 元数据解析（时长/分辨率/帧率/编码）；
 * - MJPEG 管道分帧（不依赖 ffmpeg 写工作区路径）；
 * - 未开启时保持普通视频素材透传。
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  VideoSourceNodeExecutor,
  parseFfmpegProbe,
  splitJpegFrames,
} from "@calcite/node-agent";

test("parseFfmpegProbe 从 ffmpeg -i 输出解析时长/分辨率/帧率/编码", () => {
  const stderr = [
    "Input #0, matroska,webm, from 'sample-video.webm':",
    "  Duration: 00:00:15.52, start: 0.000000, bitrate: 795 kb/s",
    "  Stream #0:0(eng): Video: vp8, yuv420p(progressive), 1440x900, SAR 1:1 DAR 8:5, 25 fps, 25 tbr, 1k tbn (default)",
  ].join("\n");
  assert.deepEqual(parseFfmpegProbe(stderr), {
    durationSec: 15.52,
    width: 1440,
    height: 900,
    fps: 25,
    codec: "vp8",
  });
});

test("splitJpegFrames 从连续 MJPEG 字节流还原独立帧", () => {
  const jpegA = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  const jpegB = Buffer.from([0xff, 0xd8, 0x03, 0x04, 0x05, 0xff, 0xd9]);
  const frames = splitJpegFrames(Buffer.concat([jpegA, jpegB]));
  assert.equal(frames.length, 2);
  assert.deepEqual([...frames[0]!], [...jpegA]);
  assert.deepEqual([...frames[1]!], [...jpegB]);
});

test("未开启原生解析的视频素材节点保持 Passthrough 语义", async () => {
  const executor = new VideoSourceNodeExecutor(
    { uid: "v", config: { source: { mode: "media", video: { enabled: false } } } } as never,
    { workspaceDir: process.cwd(), resolveMountGrants: () => [] },
  );
  const result = await executor.execute({
    cwd: process.cwd(),
    input: "video-forward",
    attachments: [],
    mountGrants: [],
  } as never);
  assert.equal(result.error, undefined);
  assert.equal(result.content, "video-forward");
  assert.equal(result.verdict, "PASS");
});