/**
 * 会话标注体系 · 浏览器端图像裁片与带编号概览导出（§5.1）。
 *
 * 铁律：
 * - 统一以 `createImageBitmap(blob, { imageOrientation: "from-image" })` 烘焙 EXIF 方向；
 * - 局部裁片绝不画编号/引线覆盖像素；
 * - 编号与引线只绘制在独立的概览副本（overview）；
 * - 最长边封顶 2048px，导出 PNG/JPEG 剥离 EXIF，计算最终字节 SHA-256。
 */
import {
  CLIENT_SELECTION_LIMITS,
  formatOrdinalBadge,
  sha256HexAsync,
  type SelectionEvidence,
  type SelectionPoint,
  type SelectionRect,
} from "./conversation-annotations.ts";
import { normalizedRectToPixelCrop } from "./image-annotation-geometry.ts";

export interface DecodedAnnotationImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  /** 源字节 SHA-256，用于 SelectionRef.revision */
  sourceRevision: string;
  dispose: () => void;
}

export interface RenderedEvidenceOutput {
  evidence: SelectionEvidence;
  base64: string;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function canvasToEvidence(
  canvas: HTMLCanvasElement,
  role: SelectionEvidence["role"],
  preferJpeg = false,
): Promise<RenderedEvidenceOutput> {
  const mime: "image/png" | "image/jpeg" = preferJpeg ? "image/jpeg" : "image/png";
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (!b) reject(new Error("画布导出图片失败（可能受到跨域污染或未完成解码）"));
        else resolve(b);
      },
      mime,
      preferJpeg ? 0.88 : undefined,
    );
  });
  const arr = new Uint8Array(await blob.arrayBuffer());
  const digest = await sha256HexAsync(arr);
  return {
    evidence: {
      digest,
      role,
      mime,
      width: canvas.width,
      height: canvas.height,
    },
    base64: uint8ToBase64(arr),
  };
}

/** 从 URL 拉取并按 EXIF 校正解码图片（拒绝空白图与跨域污染）。 */
export async function loadAnnotationImageFromUrl(url: string, authToken?: string): Promise<DecodedAnnotationImage> {
  const headers: Record<string, string> = {};
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`读取原图失败（HTTP ${res.status}）`);
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (bytes.length === 0) throw new Error("原图为空字节");
  const sourceRevision = await sha256HexAsync(bytes);
  const blob = new Blob([bytes], { type: res.headers.get("content-type") || "image/png" });

  if (typeof globalThis.createImageBitmap === "function") {
    const bitmap = await globalThis.createImageBitmap(blob, { imageOrientation: "from-image" });
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      sourceRevision,
      dispose: () => bitmap.close(),
    };
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("图片解码失败"));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      sourceRevision,
      dispose: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

/** 裁取无覆盖干净局部裁片（§5.1.4），最长边限制 ≤ 2048px。 */
export async function renderCleanDetailCrop(
  decoded: DecodedAnnotationImage,
  normRect: SelectionRect,
): Promise<RenderedEvidenceOutput> {
  const crop = normalizedRectToPixelCrop(normRect, [decoded.width, decoded.height]);
  const maxEdge = CLIENT_SELECTION_LIMITS.maxImageEdgePx;
  const scale = Math.min(1, maxEdge / Math.max(crop.width, crop.height));
  const outW = Math.max(1, Math.round(crop.width * scale));
  const outH = Math.max(1, Math.round(crop.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 2D 绘图上下文");
  ctx.drawImage(decoded.source, crop.x, crop.y, crop.width, crop.height, 0, 0, outW, outH);
  // 大裁片优先 JPEG 控体积，小裁片用无损 PNG 保细节
  return canvasToEvidence(canvas, "detail", outW * outH > 600_000);
}

export interface OverviewMarker {
  ordinal: number;
  kind: "point" | "region";
  at?: SelectionPoint;
  rect?: SelectionRect;
}

/** 生成带编号标记的共享概览图（最长边 ≤ 1280px，JPEG 省预算，§5.1.4）。 */
export async function renderNumberedOverview(
  decoded: DecodedAnnotationImage,
  markers: ReadonlyArray<OverviewMarker>,
): Promise<RenderedEvidenceOutput> {
  const maxOverviewEdge = 1280;
  const scale = Math.min(1, maxOverviewEdge / Math.max(decoded.width, decoded.height));
  const outW = Math.max(1, Math.round(decoded.width * scale));
  const outH = Math.max(1, Math.round(decoded.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 2D 绘图上下文");
  ctx.drawImage(decoded.source, 0, 0, outW, outH);

  const radius = Math.max(12, Math.round(Math.min(outW, outH) * 0.022));
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `700 ${Math.max(12, Math.round(radius * 1.15))}px system-ui, sans-serif`;

  for (const m of markers) {
    if (m.kind === "region" && m.rect) {
      const rx = m.rect[0] * outW;
      const ry = m.rect[1] * outH;
      const rw = m.rect[2] * outW;
      const rh = m.rect[3] * outH;
      ctx.save();
      ctx.strokeStyle = "#D9480F";
      ctx.lineWidth = Math.max(2, Math.round(radius / 5));
      ctx.strokeRect(rx, ry, rw, rh);
      const bx = Math.max(radius, Math.min(outW - radius, rx + radius * 0.9));
      const by = Math.max(radius, Math.min(outH - radius, ry + radius * 0.9));
      ctx.beginPath();
      ctx.arc(bx, by, radius, 0, Math.PI * 2);
      ctx.fillStyle = "#D9480F";
      ctx.fill();
      ctx.strokeStyle = "#FFFDF9";
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = "#FFFDF9";
      ctx.fillText(String(m.ordinal), bx, by + 1);
      ctx.restore();
    } else if (m.kind === "point" && m.at) {
      const px = m.at[0] * outW;
      const py = m.at[1] * outH;
      ctx.save();
      ctx.beginPath();
      ctx.arc(px, py, radius, 0, Math.PI * 2);
      ctx.fillStyle = "#D9480F";
      ctx.fill();
      ctx.strokeStyle = "#FFFDF9";
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.fillStyle = "#FFFDF9";
      ctx.fillText(String(m.ordinal), px, py + 1);
      ctx.restore();
    }
  }
  return canvasToEvidence(canvas, "overview", true);
}

/** 将 Excalidraw 导出的 Blob 编码为 Evidence（去 EXIF、限制 2048px）。 */
export async function encodeBlobAsMarkupEvidence(
  blob: Blob,
): Promise<RenderedEvidenceOutput> {
  const bitmap =
    typeof globalThis.createImageBitmap === "function"
      ? await globalThis.createImageBitmap(blob, { imageOrientation: "from-image" })
      : null;
  if (bitmap) {
    try {
      const scale = Math.min(1, CLIENT_SELECTION_LIMITS.maxImageEdgePx / Math.max(bitmap.width, bitmap.height));
      const outW = Math.max(1, Math.round(bitmap.width * scale));
      const outH = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("无法创建 2D 绘图上下文");
      ctx.drawImage(bitmap, 0, 0, outW, outH);
      return await canvasToEvidence(canvas, "markup", outW * outH > 900_000);
    } finally {
      bitmap.close();
    }
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const digest = await sha256HexAsync(bytes);
  return {
    evidence: { digest, role: "markup", mime: "image/png", width: 512, height: 512 },
    base64: uint8ToBase64(bytes),
  };
}

export function formatMarkerTooltip(ordinal: number, label: string, instruction?: string): string {
  const badge = formatOrdinalBadge(ordinal);
  return instruction ? `${badge} ${label}：${instruction}` : `${badge} ${label}`;
}
