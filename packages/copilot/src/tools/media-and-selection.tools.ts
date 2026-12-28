/**
 * @calcite/copilot —— 工作区/挂载只读感知与多模态素材资产检查工具组。
 *
 * 从 tools.ts 拆分而来（U06 · AG-06）。
 */
import { createHash } from "node:crypto";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  errorResult,
  textResult,
  unavailable,
  type AssistantToolDeps,
} from "./tool-helpers.ts";

export type VisionCapabilityResolver = boolean | (() => boolean | undefined | Promise<boolean | undefined>);

const VISION_TOOL_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
/** AI-5：工具返回原生视觉图像块的最大解码字节数（2 MiB，避免超大图压垮上下文）。 */
export const MAX_VISION_TOOL_IMAGE_BYTES = 2 * 1024 * 1024;

const toolDepsVisionResolvers = new WeakMap<object, VisionCapabilityResolver>();

/** 由 AssistantService 在构造工具集前绑定当前模型视觉能力探针（零改动 AssistantToolDeps 接口）。 */
export function setToolDepsVisionCapability(
  deps: AssistantToolDeps,
  resolver: VisionCapabilityResolver,
): void {
  toolDepsVisionResolvers.set(deps, resolver);
}

export interface BuildMediaAndSelectionToolsOptions {
  supportsVision?: VisionCapabilityResolver;
}

function sha256OfBase64(b64: string): { sha256: string; byteLength: number } {
  const buf = Buffer.from(b64, "base64");
  return {
    sha256: createHash("sha256").update(buf).digest("hex"),
    byteLength: buf.length,
  };
}

export interface MediaAndSelectionToolGroup {
  listWorkspaceGraphs: ToolDefinition;
  listMounts: ToolDefinition;
  browseDirectory: ToolDefinition;
  readWorkspaceFile: ToolDefinition;
  searchWorkspaceFiles: ToolDefinition;
  readProjectContext: ToolDefinition;
  inspectMediaAsset: ToolDefinition;
}

export function buildMediaAndSelectionTools(
  deps: AssistantToolDeps,
  options: BuildMediaAndSelectionToolsOptions = {},
): MediaAndSelectionToolGroup {
  const listWorkspaceGraphs = defineTool({
    name: "list_workspace_graphs",
    label: "列出工作区全部产线",
    description: "List all graphs in the workspace (graphId, name, version, node/edge counts).",
    parameters: Type.Object({}),
    async execute() {
      if (!deps.inspect?.listWorkspaceGraphs) return errorResult(unavailable("list_workspace_graphs"));
      return textResult(await deps.inspect.listWorkspaceGraphs());
    },
  });

  const listMounts = defineTool({
    name: "list_mounts",
    label: "列出全部挂载目录",
    description: "List @workspace and external mounted directories (alias, kind, access).",
    parameters: Type.Object({}),
    async execute() {
      if (!deps.inspect?.listMounts) return errorResult(unavailable("list_mounts"));
      return textResult(await deps.inspect.listMounts());
    },
  });

  const normalizeMountAlias = (raw?: string): string => {
    const trimmed = (raw ?? "").trim().replace(/^@+/, "");
    return trimmed || "workspace";
  };

  const browseDirectory = defineTool({
    name: "browse_directory",
    label: "浏览目录文件树",
    description: "Browse @workspace or mount directory tree (accepts workspace/@workspace or mount alias; default depth=1, max 3).",
    parameters: Type.Object({
      alias: Type.Optional(Type.String()),
      subPath: Type.Optional(Type.String()),
      depth: Type.Optional(Type.Number()),
      mediaOnly: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      if (!deps.inspect?.browseDirectory) return errorResult(unavailable("browse_directory"));
      try {
        return textResult(
          await deps.inspect.browseDirectory({
            alias: normalizeMountAlias(params.alias),
            ...(params.subPath ? { subPath: params.subPath } : {}),
            depth: Math.max(1, Math.min(3, Math.round(params.depth ?? 1))),
            ...(params.mediaOnly !== undefined ? { mediaOnly: params.mediaOnly } : {}),
          }),
        );
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const readWorkspaceFile = defineTool({
    name: "read_workspace_file",
    label: "读取工作区或挂载文件",
    description: "Read a text/code/JSON/Markdown/Excalidraw file by line slice (read-only).",
    parameters: Type.Object({
      alias: Type.Optional(Type.String()),
      relativePath: Type.String(),
      startLine: Type.Optional(Type.Number()),
      endLine: Type.Optional(Type.Number()),
      maxBytes: Type.Optional(Type.Number()),
    }),
    async execute(_id, params) {
      if (!deps.inspect?.readWorkspaceFile) return errorResult(unavailable("read_workspace_file"));
      try {
        return textResult(
          await deps.inspect.readWorkspaceFile({
            alias: normalizeMountAlias(params.alias),
            relativePath: params.relativePath,
            ...(params.startLine !== undefined ? { startLine: params.startLine } : {}),
            ...(params.endLine !== undefined ? { endLine: params.endLine } : {}),
            ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
          }),
        );
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const searchWorkspaceFiles = defineTool({
    name: "search_workspace_files",
    label: "全文检索工作区文件",
    description: "Case-insensitive text search across @workspace or a mount (default maxMatches=40).",
    parameters: Type.Object({
      query: Type.String(),
      alias: Type.Optional(Type.String()),
      subPath: Type.Optional(Type.String()),
      maxMatches: Type.Optional(Type.Number()),
    }),
    async execute(_id, params) {
      if (!deps.inspect?.searchWorkspaceFiles) return errorResult(unavailable("search_workspace_files"));
      try {
        return textResult(
          await deps.inspect.searchWorkspaceFiles({
            alias: normalizeMountAlias(params.alias),
            query: params.query,
            ...(params.subPath ? { subPath: params.subPath } : {}),
            maxMatches: Math.max(1, Math.min(100, Math.round(params.maxMatches ?? 40))),
          }),
        );
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const readProjectContext = defineTool({
    name: "read_project_context",
    label: "读取项目或节点上下文文档",
    description: "Read project environment.md or node identity/instructions/memory.md (read-only).",
    parameters: Type.Object({
      scope: Type.Union([Type.Literal("project"), Type.Literal("node")]),
      file: Type.String(),
      nodeUid: Type.Optional(Type.String()),
    }),
    async execute(_id, params) {
      if (!deps.inspect?.readProjectContext) return errorResult(unavailable("read_project_context"));
      try {
        return textResult(
          await deps.inspect.readProjectContext({
            scope: params.scope,
            graphId: deps.graphId,
            ...(params.nodeUid ? { nodeUid: params.nodeUid } : {}),
            file: params.file,
          }),
        );
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const inspectMediaAsset = defineTool({
    name: "inspect_media_asset",
    label: "检查多模态素材资产",
    description:
      "Inspect image/video/audio/doc metadata (exists/kind/mimeType/size/dims/sha256); attaches native vision image block on vision models.",
    parameters: Type.Object({
      uri: Type.String(),
      includeBase64Preview: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      if (!deps.inspect?.inspectMediaAsset) return errorResult(unavailable("inspect_media_asset"));
      try {
        const resolver = options.supportsVision ?? toolDepsVisionResolvers.get(deps);
        const supportsVision: boolean | undefined =
          typeof resolver === "function" ? await resolver() : resolver;

        const wantLegacyPreview =
          supportsVision === undefined && params.includeBase64Preview === true;
        const needPortBase64ForVision =
          supportsVision === true && !deps.inspect.loadImageAttachment;

        const rawMeta = await deps.inspect.inspectMediaAsset({
          graphId: deps.graphId,
          uri: params.uri,
          ...(wantLegacyPreview || needPortBase64ForVision
            ? { includeBase64Preview: true }
            : {}),
        });

        if (!rawMeta || typeof rawMeta !== "object" || Array.isArray(rawMeta)) {
          return textResult(rawMeta);
        }
        const meta = rawMeta as Record<string, unknown>;
        const exists = meta.exists === true;
        const kind = typeof meta.kind === "string" ? meta.kind : "";
        const mimeType = typeof meta.mimeType === "string" ? meta.mimeType.toLowerCase() : "";
        const sizeBytes = typeof meta.sizeBytes === "number" && Number.isFinite(meta.sizeBytes) ? meta.sizeBytes : 0;
        const isSupportedImage = exists && kind === "image" && VISION_TOOL_IMAGE_MIMES.has(mimeType);

        if (supportsVision === undefined || !isSupportedImage) {
          if (supportsVision === false && "previewBase64" in meta) {
            const { previewBase64: dropped, ...rest } = meta;
            const hashInfo = typeof dropped === "string" && dropped.length > 0 ? sha256OfBase64(dropped) : undefined;
            return textResult({
              ...rest,
              ...(hashInfo && !rest.sha256 ? { sha256: hashInfo.sha256 } : {}),
            });
          }
          return textResult(meta);
        }

        const { previewBase64: rawPreviewB64, ...safeMeta } = meta;

        if (supportsVision === false) {
          let sha256 = typeof safeMeta.sha256 === "string" ? safeMeta.sha256 : undefined;
          if (!sha256 && typeof rawPreviewB64 === "string" && rawPreviewB64.length > 0) {
            sha256 = sha256OfBase64(rawPreviewB64).sha256;
          } else if (!sha256 && sizeBytes <= MAX_VISION_TOOL_IMAGE_BYTES && deps.inspect.loadImageAttachment) {
            const loaded = deps.inspect.loadImageAttachment({
              graphId: deps.graphId,
              uri: params.uri,
              mimeType,
            });
            if (loaded?.data) sha256 = sha256OfBase64(loaded.data).sha256;
          }
          return textResult({
            ...safeMeta,
            ...(sha256 ? { sha256 } : {}),
            visionImageAttached: false,
            visionFallbackReason: "text_only_model",
          });
        }

        // supportsVision === true & supported local image: attach native Pi ImageContent block (never raw base64 JSON text)
        if (sizeBytes > MAX_VISION_TOOL_IMAGE_BYTES) {
          return textResult({
            ...safeMeta,
            visionImageAttached: false,
            visionFallbackReason: "image_too_large",
            visionLimitBytes: MAX_VISION_TOOL_IMAGE_BYTES,
          });
        }

        let imageData: string | undefined;
        let imageMime = mimeType;
        if (deps.inspect.loadImageAttachment) {
          const loaded = deps.inspect.loadImageAttachment({
            graphId: deps.graphId,
            uri: params.uri,
            mimeType,
          });
          if (loaded?.data) {
            imageData = loaded.data;
            if (loaded.mimeType) imageMime = loaded.mimeType;
          }
        }
        if (!imageData && typeof rawPreviewB64 === "string" && rawPreviewB64.length > 0) {
          imageData = rawPreviewB64;
        }
        if (!imageData) {
          return textResult({
            ...safeMeta,
            visionImageAttached: false,
            visionFallbackReason: "image_unavailable",
          });
        }

        const { sha256, byteLength } = sha256OfBase64(imageData);
        if (byteLength > MAX_VISION_TOOL_IMAGE_BYTES) {
          return textResult({
            ...safeMeta,
            sha256,
            visionImageAttached: false,
            visionFallbackReason: "image_too_large",
            visionLimitBytes: MAX_VISION_TOOL_IMAGE_BYTES,
          });
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ...safeMeta,
                sha256,
                visionImageAttached: true,
              }),
            },
            {
              type: "image",
              data: imageData,
              mimeType: imageMime,
            },
          ],
          details: {
            visionImageAttached: true,
            mimeType: imageMime,
            sha256,
            byteLength,
          },
        };
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  return {
    listWorkspaceGraphs,
    listMounts,
    browseDirectory,
    readWorkspaceFile,
    searchWorkspaceFiles,
    readProjectContext,
    inspectMediaAsset,
  };
}
