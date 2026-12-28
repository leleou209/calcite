/**
 * @calcite/node-agent/desktop —— Pi 多模态工具结果构造器（VisualToolResult）。
 *
 * 将结构化帧/反馈 JSON 与真实 `ImageContent` 组装为 Pi 1.10.0 标准 ToolResult，
 * 使 DeepSeek V4.1 Flash 等视觉模型直接“看见”当前桌面或环境画面。
 */
import type { ActionFeedbackResult, DesktopFrame } from "@calcite/contract";

export interface VisualToolContentText {
  type: "text";
  text: string;
}

export interface VisualToolContentImage {
  type: "image";
  data: string;
  mimeType: string;
}

export type VisualToolContentBlock = VisualToolContentText | VisualToolContentImage;

export interface VisualToolResultPayload {
  content: VisualToolContentBlock[];
  details: Record<string, unknown>;
}

/** 构造精简且不泄露内部大数组（如 576 项 lumaGrid）的模型可读帧摘要。 */
export function summarizeFrameForModel(frame: DesktopFrame): Record<string, unknown> {
  return {
    frameId: frame.frameId,
    envId: frame.envId,
    capturedAt: frame.capturedAt,
    captureSource: frame.captureSource,
    ...(frame.window
      ? {
          window: {
            handle: frame.window.handle,
            title: frame.window.title,
            processName: frame.window.processName,
            isForeground: frame.window.isForeground,
          },
        }
      : {}),
    bounds: frame.bounds,
    ...(frame.regionOf ? { regionOf: frame.regionOf } : {}),
    displayScale: frame.displayScale,
    imageSize: { width: frame.image.width, height: frame.image.height },
    ...(frame.image.artifactUri ? { artifactUri: frame.image.artifactUri } : {}),
    stability: frame.stability,
    changeRatio: frame.changeRatio,
    changedRegions: frame.changedRegions,
    ...(frame.elements && frame.elements.length > 0 ? { elements: frame.elements } : {}),
  };
}

export function buildVisualToolResult(params: {
  ok: boolean;
  frame?: DesktopFrame;
  imageBase64?: string;
  feedback?: ActionFeedbackResult;
  extra?: Record<string, unknown>;
}): VisualToolResultPayload {
  const textPayload: Record<string, unknown> = {
    ok: params.ok,
    ...(params.feedback ? { feedback: params.feedback } : {}),
    ...(params.frame ? { frame: summarizeFrameForModel(params.frame) } : {}),
    ...(params.extra ?? {}),
  };

  const content: VisualToolContentBlock[] = [
    {
      type: "text",
      text: JSON.stringify(textPayload, null, 2),
    },
  ];

  if (params.imageBase64 && params.imageBase64.length > 0) {
    content.push({
      type: "image",
      data: params.imageBase64,
      mimeType: params.frame?.image.mimeType ?? "image/png",
    });
  }

  return {
    content,
    details: {
      ok: params.ok,
      ...(params.frame
        ? {
            frameId: params.frame.frameId,
            envId: params.frame.envId,
            artifactUri: params.frame.image.artifactUri,
          }
        : {}),
      ...(params.feedback ? { feedback: params.feedback } : {}),
      ...(params.extra ?? {}),
    },
  };
}
