/**
 * CollectionNodeExecutor —— 资源栏/文件夹/相册/文档篮/产物篮的零模型执行器。
 *
 * 只做引用收集、过滤、去重、清单输出；绝不复制文件。
 */
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import {
  resolveWithin,
  type BundleItem,
  type CollectionConfig,
  type CollectionKind,
  type CompiledNodePlan,
  type MediaAttachment,
  type NodeExecutorV2,
  type NodeMountGrant,
  type NodeRequestV2,
  type NodeResultV2,
} from "@calcite/contract";
import { PathSandbox, type SandboxMount } from "./path-sandbox.ts";

export interface CollectionNodeExecutorOptions {
  agentDir?: string;
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
  resolveMountGrants?: (grants: readonly (NodeMountGrant | string)[] | undefined) => SandboxMount[];
}

const FOLDER_SKIP_DIRS = new Set([".git", ".calcite", "node_modules"]);
const FOLDER_MAX_FILES = 200;
const FOLDER_MAX_DEPTH = 6;

function inferFolderAttachment(relUri: string, name: string): MediaAttachment {
  const ext = extname(name).toLowerCase();
  let kind: MediaAttachment["kind"] = "file";
  let mimeType = "application/octet-stream";
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg"].includes(ext)) {
    kind = "image";
    mimeType = ext === ".svg" ? "image/svg+xml" : ext === ".jpg" ? "image/jpeg" : `image/${ext.slice(1)}`;
  } else if ([".mp4", ".webm", ".mov", ".mkv", ".avi"].includes(ext)) {
    kind = "video";
    mimeType = `video/${ext.slice(1)}`;
  } else if ([".mp3", ".wav", ".ogg", ".m4a", ".flac"].includes(ext)) {
    kind = "audio";
    mimeType = ext === ".mp3" ? "audio/mpeg" : `audio/${ext.slice(1)}`;
  } else if (ext === ".md" || ext === ".markdown") {
    mimeType = "text/markdown";
  } else if (ext === ".txt") {
    mimeType = "text/plain";
  } else if (ext === ".json") {
    mimeType = "application/json";
  } else if (ext === ".pdf") {
    mimeType = "application/pdf";
  } else if (ext === ".csv") {
    mimeType = "text/csv";
  }
  return {
    id: `folder:${relUri}`,
    kind,
    uri: relUri,
    name,
    mimeType,
  };
}

export class CollectionNodeExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly opts: CollectionNodeExecutorOptions;

  constructor(node: CompiledNodePlan, opts: CollectionNodeExecutorOptions = {}) {
    this.node = node;
    this.nodeUid = node.uid;
    this.opts = opts;
  }

  private scanBoundFolder(config: CollectionConfig, req: NodeRequestV2): MediaAttachment[] {
    if (config.kind !== "folder") return [];
    const rawUri = config.folder?.uri?.trim();
    if (!rawUri) return [];
    const cwd = req.cwd || ".";
    const mounts = this.opts.resolveMountGrants?.(req.mountGrants ?? this.node.config.mountGrants) ?? [];
    const sandbox = new PathSandbox({
      cwd,
      mounts,
      allowWrite: false,
      ...(this.opts.agentDir ? { agentDir: this.opts.agentDir } : {}),
    });
    let targetCandidate = rawUri;
    let isMountUri = false;
    if (rawUri.startsWith("mount://")) {
      const resolvedMount = this.opts.resolveMountUri?.(rawUri, "read");
      if (!resolvedMount) return [];
      targetCandidate = resolvedMount;
      isMountUri = true;
    } else {
      targetCandidate = resolve(cwd, rawUri);
    }
    let dirAbs: string;
    try {
      dirAbs = sandbox.assertPath(targetCandidate, "read");
    } catch {
      return [];
    }
    if (!existsSync(dirAbs)) return [];
    try {
      if (!statSync(dirAbs).isDirectory()) return [];
    } catch {
      return [];
    }
    const includeSubdirs = config.folder?.includeSubdirs !== false;
    const found: MediaAttachment[] = [];
    const baseMountPrefix = isMountUri ? rawUri.replace(/\/+$/, "") : "";
    const walk = (absDir: string, depth: number): void => {
      if (found.length >= FOLDER_MAX_FILES || depth > FOLDER_MAX_DEPTH) return;
      let entries;
      try {
        entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      for (const ent of entries) {
        if (found.length >= FOLDER_MAX_FILES) break;
        if (ent.isDirectory()) {
          if (!includeSubdirs || FOLDER_SKIP_DIRS.has(ent.name)) continue;
          walk(join(absDir, ent.name), depth + 1);
          continue;
        }
        if (!ent.isFile()) continue;
        const absFile = join(absDir, ent.name);
        const relUri = isMountUri
          ? `${baseMountPrefix}/${relative(dirAbs, absFile).split("\\").join("/")}`
          : relative(cwd, absFile).split("\\").join("/");
        found.push(inferFolderAttachment(relUri, ent.name));
      }
    };
    walk(dirAbs, 0);
    return found;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    if (req.signal?.aborted) {
      return { content: "", error: "aborted" };
    }
    const config = this.node.config.collection;
    if (!config) {
      return { content: "", error: "collection_config_missing" };
    }
    const incoming: MediaAttachment[] = [...this.scanBoundFolder(config, req)];
    for (const attachment of req.attachments ?? []) incoming.push(attachment);
    for (const entries of Object.values(req.portInputs ?? {})) {
      for (const entry of entries) {
        for (const attachment of entry.attachments ?? []) incoming.push(attachment);
        for (const item of entry.bundleItems ?? []) {
          for (const attachment of item.attachments ?? []) incoming.push(attachment);
        }
      }
    }
    for (const item of req.bundleItems ?? []) {
      for (const attachment of item.attachments ?? []) incoming.push(attachment);
    }

    const merged = mergeByKind(config.items ?? [], incoming, config.kind);
    const content = formatManifest(config, merged.items, merged.rejected);
    const attachments = merged.items;
    const bundleItems: BundleItem[] = attachments.map((attachment, index) => ({
      id: `${this.nodeUid}:${attachment.id || index}`,
      label: attachment.name || `集合项 ${index + 1}`,
      dataType: dataTypeForKind(config.kind),
      fromNodeUid: this.nodeUid,
      content: attachment.uri,
      attachments: [attachment],
    }));

    const outputPath = config.outputPath?.trim().replaceAll("{{uid}}", this.nodeUid) ?? "";
    const manifest = config.kind === "basket" && config.saveManifest && outputPath
      ? writeManifest(req.cwd || ".", outputPath, content)
      : null;

    const outPort = this.node.config.ports?.outputs?.[0]?.id ?? "items";
    const result: NodeResultV2 = {
      content,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(bundleItems.length > 0 ? { bundleItems } : {}),
    };
    if (this.node.config.ports?.outputs && this.node.config.ports.outputs.length > 0) {
      result.portOutputs = {
        [outPort]: {
          content,
          attachments,
          bundleItems,
          dataType: dataTypeForKind(config.kind),
        },
      };
    }
    if (manifest?.path) {
      result.content = `${content}\n\n清单已写入：\`${manifest.path}\``;
    }
    if (manifest?.error) {
      result.error = `collection_manifest_write_failed：${manifest.error}`;
    }
    return result;
  }

  async reset(): Promise<void> {}
  refresh(): void {}
  dispose(): void {}
}

function isDocumentLikeAttachment(attachment: MediaAttachment): boolean {
  const mime = String(attachment.mimeType ?? "").toLowerCase();
  if (
    mime.startsWith("text/") ||
    mime.includes("pdf") ||
    mime.includes("rtf") ||
    mime === "application/json" ||
    mime.includes("officedocument") ||
    mime.includes("msword") ||
    mime.includes("ms-excel") ||
    mime.includes("ms-powerpoint") ||
    mime.includes("opendocument")
  ) {
    return true;
  }
  const docExtRe = /\.(docx?|pptx?|xlsx?|pdf|md|markdown|txt|csv|tsv|json|rtf|odt|ods|odp)$/i;
  const name = String(attachment.name ?? "").toLowerCase().split(/[?#]/)[0] ?? "";
  const uri = String(attachment.uri ?? "").toLowerCase().split(/[?#]/)[0] ?? "";
  return docExtRe.test(name) || docExtRe.test(uri);
}

function accepts(kind: CollectionKind, attachment: MediaAttachment): boolean {
  if (kind === "shelf" || kind === "folder" || kind === "basket") return true;
  if (kind === "album") return !isDocumentLikeAttachment(attachment);
  if (kind === "document") return isDocumentLikeAttachment(attachment);
  return false;
}

function mergeByKind(
  existing: readonly MediaAttachment[],
  incoming: readonly MediaAttachment[],
  kind: CollectionKind,
): { items: MediaAttachment[]; rejected: MediaAttachment[] } {
  const seen = new Set<string>();
  const items: MediaAttachment[] = [];
  const rejected: MediaAttachment[] = [];
  for (const item of existing) {
    const uri = String(item.uri ?? "").trim();
    if (!uri || seen.has(uri)) continue;
    if (!accepts(kind, item)) {
      rejected.push(item);
      continue;
    }
    seen.add(uri);
    items.push(item);
  }
  for (const item of incoming) {
    const uri = String(item.uri ?? "").trim();
    if (!uri || seen.has(uri)) continue;
    if (!accepts(kind, item)) {
      rejected.push(item);
      continue;
    }
    seen.add(uri);
    items.push(item);
  }
  return { items, rejected };
}

function dataTypeForKind(kind: CollectionKind): "image" | "document" | "file" | "bundle" {
  if (kind === "album") return "image";
  if (kind === "document") return "document";
  if (kind === "folder") return "file";
  return "bundle";
}

function formatManifest(
  config: CollectionConfig,
  items: readonly MediaAttachment[],
  rejected: readonly MediaAttachment[],
): string {
  const title = config.title?.trim() || config.kind;
  const lines = [
    `## ${title} · ${items.length} 项`,
    `- 类型：${config.kind}`,
    `- 存储方式：引用（不复制文件）`,
  ];
  if (items.length > 0) {
    lines.push("", "### 集合内容");
    items.forEach((item, index) => {
      const name = item.name || item.uri;
      lines.push(`${index + 1}. [${name}](${item.uri}) — \`${item.uri}\``);
    });
  } else {
    lines.push("", "（空集合）");
  }
  if (rejected.length > 0) {
    lines.push("", `### 已拒绝 ${rejected.length} 项（预览体系不匹配）`);
    rejected.forEach((item, index) => {
      lines.push(`${index + 1}. ${item.name || item.uri}`);
    });
  }
  return lines.join("\n");
}

function writeManifest(
  cwd: string,
  outputPath: string,
  content: string,
): { path?: string; error?: string } {
  try {
    const absolute = resolveWithin(cwd, outputPath);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, `${content}\n`, "utf8");
    return { path: outputPath };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}