/**
 * @calcite/node-agent/desktop —— 视觉帧环状缓存（FrameBuffer）。
 *
 * 职责：
 * - 分离持有帧元数据（DesktopFrame）与图像 Base64 字节；
 * - 内存仅保留最近 `maxImageFrames`（默认 20）帧的完整图像字节，超出后自动释放字节但保留元数据与 `artifactUri`；
 * - 调用 `recall(frameId)` 时，若内存字节已淘汰，自动按 `artifactUri` 从工作区磁盘安全读回。
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { DesktopFrame } from "@calcite/contract";

export interface StoredFrameRecord {
  frame: DesktopFrame;
  imageBase64?: string;
}

export class FrameBuffer {
  private readonly maxImageFrames: number;
  private readonly maxMetadataFrames: number;
  private readonly workspaceDir?: string;
  private readonly records = new Map<string, StoredFrameRecord>();
  private readonly order: string[] = [];

  constructor(opts?: { maxImageFrames?: number; maxMetadataFrames?: number; workspaceDir?: string }) {
    this.maxImageFrames = Math.max(4, Math.min(opts?.maxImageFrames ?? 20, 100));
    this.maxMetadataFrames = Math.max(this.maxImageFrames, Math.min(opts?.maxMetadataFrames ?? 200, 1000));
    this.workspaceDir = opts?.workspaceDir;
  }

  put(frame: DesktopFrame, imageBase64?: string): void {
    const existingIdx = this.order.indexOf(frame.frameId);
    if (existingIdx >= 0) this.order.splice(existingIdx, 1);
    this.records.set(frame.frameId, { frame, ...(imageBase64 ? { imageBase64 } : {}) });
    this.order.push(frame.frameId);
    this.evict();
  }

  getMetadata(frameId: string): DesktopFrame | null {
    return this.records.get(frameId)?.frame ?? null;
  }

  getLatest(): StoredFrameRecord | null {
    for (let i = this.order.length - 1; i >= 0; i--) {
      const id = this.order[i]!;
      const rec = this.records.get(id);
      if (rec) return rec;
    }
    return null;
  }

  recall(frameId: string): { frame: DesktopFrame; imageBase64: string } | null {
    const rec = this.records.get(frameId);
    if (!rec) return null;
    if (rec.imageBase64) {
      return { frame: rec.frame, imageBase64: rec.imageBase64 };
    }
    // 内存已淘汰：尝试从工作区留档 Artifact 读回（使用 path.relative + realpath 严格校验边界，且不回填 RAM 避免突破 maxImageFrames）
    const uri = rec.frame.image.artifactUri;
    if (uri && this.workspaceDir) {
      const wsRoot = resolve(this.workspaceDir);
      const abs = resolve(wsRoot, uri);
      const ci = process.platform === "win32" || process.platform === "darwin";
      const rel = relative(ci ? wsRoot.toLowerCase() : wsRoot, ci ? abs.toLowerCase() : abs);
      const withinLexical = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
      if (withinLexical && existsSync(abs)) {
        try {
          const realRoot = realpathSync(wsRoot);
          const realAbs = realpathSync(abs);
          const realRel = relative(
            ci ? realRoot.toLowerCase() : realRoot,
            ci ? realAbs.toLowerCase() : realAbs,
          );
          if (realRel === "" || realRel.startsWith("..") || isAbsolute(realRel)) {
            return null;
          }
          const buf = readFileSync(realAbs);
          const b64 = buf.toString("base64");
          return { frame: rec.frame, imageBase64: b64 };
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  listMetadata(limit = 30): DesktopFrame[] {
    const slice = this.order.slice(-Math.max(1, limit));
    const out: DesktopFrame[] = [];
    for (const id of slice) {
      const rec = this.records.get(id);
      if (rec) out.push(rec.frame);
    }
    return out;
  }

  size(): number {
    return this.records.size;
  }

  clear(): void {
    this.records.clear();
    this.order.length = 0;
  }

  private evict(): void {
    // 释放超出 maxImageFrames 的旧图像字节，保留元数据
    const imageOverflow = this.order.length - this.maxImageFrames;
    for (let i = 0; i < imageOverflow; i++) {
      const id = this.order[i]!;
      const rec = this.records.get(id);
      if (rec && rec.imageBase64 !== undefined) {
        delete rec.imageBase64;
      }
    }
    // 超出 maxMetadataFrames 时彻底移除最旧元数据
    while (this.order.length > this.maxMetadataFrames) {
      const oldest = this.order.shift();
      if (oldest) this.records.delete(oldest);
    }
  }
}
