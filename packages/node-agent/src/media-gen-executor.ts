/**
 * @calcite/node-agent v2 —— MediaGenNodeExecutor（绘图 / 视频 / 游戏资产等创作类节点执行器）。
 *
 * 对应一等节点大类 `media_image` 与 `media_video`：
 * - 绝不暴露代码 Agent 工具（bash / write / edit）；
 * - 自动汇总正反向提示词、画幅/分辨率/时长/帧率/Seed 等创作参数，并通过 `PathSandbox`
 *   （含 `allowedReadFiles` 单文件连线最小权限）核验参考图附件；
 * - 若注入 `mediaGenerator` 回调则直接调用并回传生成附件与画廊摘要；否则返回清晰、无崩溃的结构化创作规格。
 */
import {
  redactErrorSecrets,
  type CompiledNodePlan,
  type CostMetrics,
  type MediaAttachment,
  type MediaGenNodeConfig,
  type NodeExecutorV2,
  type NodeMountGrant,
  type NodeRequestV2,
  type NodeResultV2,
} from "@calcite/contract";
import {
  collectWiredAttachmentReadPaths,
  PathSandbox,
  SandboxAccessError,
  type SandboxMount,
} from "./path-sandbox.ts";

export interface MediaGenVerifiedRef {
  uri: string;
  realPath: string;
  mimeType: string;
  name?: string;
  role: NonNullable<MediaGenNodeConfig["referenceRole"]>;
  portId?: string;
}

export interface MediaGenInvocation {
  nodeUid: string;
  kind: MediaGenNodeConfig["kind"];
  provider?: string;
  model?: string;
  prompt: string;
  negativePrompt?: string;
  aspectRatio?: string;
  resolution?: string;
  count: number;
  seed?: number;
  durationSec?: number;
  fps?: number;
  voice?: string;
  speed?: number;
  audioFormat?: "mp3" | "wav";
  stylePreset?: string;
  referenceRole?: MediaGenNodeConfig["referenceRole"];
  outputDir?: string;
  cwd: string;
  references: MediaGenVerifiedRef[];
  signal?: AbortSignal;
}

export interface MediaGenOutput {
  attachments: MediaAttachment[];
  summary?: string;
  cost?: CostMetrics;
  error?: string;
}

export type MediaGeneratorFn = (req: MediaGenInvocation) => Promise<MediaGenOutput>;

export interface MediaGenExecutorOptions {
  agentDir?: string;
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
  resolveMountGrants?: (grants: readonly (NodeMountGrant | string)[] | undefined) => SandboxMount[];
  mediaGenerator?: MediaGeneratorFn;
}

function inferRefRole(
  portId: string | undefined,
  fallback: NonNullable<MediaGenNodeConfig["referenceRole"]>,
): NonNullable<MediaGenNodeConfig["referenceRole"]> {
  if (portId === "first_frame") return "first_frame";
  if (portId === "last_frame") return "last_frame";
  if (portId === "mask") return "mask";
  if (portId === "style" || portId === "style_image") return "style";
  return fallback;
}

export class MediaGenNodeExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly opts: MediaGenExecutorOptions;

  constructor(node: CompiledNodePlan, opts: MediaGenExecutorOptions = {}) {
    this.node = node;
    this.nodeUid = node.uid;
    this.opts = opts;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    if (req.signal?.aborted) return { content: "", error: "aborted" };

    const cfg: MediaGenNodeConfig = this.node.config.mediaGen ?? {
      kind: this.node.config.nodeClass === "media_video" ? "video" : "image",
    };
    const mounts = this.opts.resolveMountGrants?.(req.mountGrants ?? this.node.config.mountGrants) ?? [];
    const allowedReadFiles = collectWiredAttachmentReadPaths(req, this.opts.resolveMountUri);
    const sandbox = new PathSandbox({
      cwd: req.cwd,
      mounts,
      allowedReadFiles,
      allowWrite: false,
      ...(this.opts.agentDir ? { agentDir: this.opts.agentDir } : {}),
    });

    try {
      const prompt = this.buildEffectivePrompt(cfg, req);
      const references = this.collectAndVerifyReferences(cfg, req, sandbox);
      const count = Math.max(1, Math.floor(cfg.count ?? 1));
      const parsedSpeed =
        cfg.speed !== undefined && Number.isFinite(Number(cfg.speed)) && Number(cfg.speed) > 0
          ? Number(cfg.speed)
          : undefined;
      const parsedSeed =
        cfg.seed !== undefined && Number.isFinite(Number(cfg.seed)) && Number(cfg.seed) >= 0
          ? Math.floor(Number(cfg.seed))
          : undefined;
      const parsedFps =
        cfg.fps !== undefined && Number.isFinite(Number(cfg.fps)) && Number(cfg.fps) > 0
          ? Number(cfg.fps)
          : undefined;
      const invocation: MediaGenInvocation = {
        nodeUid: this.nodeUid,
        kind: cfg.kind,
        ...(this.node.config.provider?.trim() ? { provider: this.node.config.provider.trim() } : {}),
        ...(this.node.config.model?.trim() ? { model: this.node.config.model.trim() } : {}),
        prompt,
        ...(cfg.negativePrompt?.trim() ? { negativePrompt: cfg.negativePrompt.trim() } : {}),
        ...(cfg.aspectRatio ? { aspectRatio: cfg.aspectRatio } : {}),
        ...(cfg.resolution ? { resolution: cfg.resolution } : {}),
        count,
        ...(parsedSeed !== undefined ? { seed: parsedSeed } : {}),
        ...(cfg.durationSec !== undefined ? { durationSec: cfg.durationSec } : {}),
        ...(parsedFps !== undefined ? { fps: parsedFps } : {}),
        ...(cfg.voice?.trim() ? { voice: cfg.voice.trim() } : {}),
        ...(parsedSpeed !== undefined ? { speed: parsedSpeed } : {}),
        ...(cfg.audioFormat ? { audioFormat: cfg.audioFormat } : {}),
        ...(cfg.stylePreset?.trim() ? { stylePreset: cfg.stylePreset.trim() } : {}),
        ...(cfg.referenceRole ? { referenceRole: cfg.referenceRole } : {}),
        ...(cfg.outputDir?.trim() ? { outputDir: cfg.outputDir.trim() } : {}),
        cwd: req.cwd,
        references,
        ...(req.signal ? { signal: req.signal } : {}),
      };

      const outPortId =
        this.node.config.ports?.outputs?.[0]?.id ??
        (cfg.kind === "video" ? "video" : cfg.kind === "audio" ? "audio" : "images");
      const outDataType =
        cfg.kind === "video" ? "video" : cfg.kind === "audio" ? "audio" : "image";

      if (this.opts.mediaGenerator) {
        const generated = await this.opts.mediaGenerator(invocation);
        if (generated.error?.trim()) {
          return { content: "", error: redactErrorSecrets(generated.error.trim()) };
        }
        const generatedAttachments = generated.attachments ?? [];
        const galleryMarkdown = this.formatGallerySummary(invocation, generatedAttachments, generated.summary);
        return {
          content: galleryMarkdown,
          verdict: "PASS",
          route: "pass",
          ...(generatedAttachments.length > 0 ? { attachments: generatedAttachments } : {}),
          ...(generated.cost ? { cost: generated.cost } : {}),
          portOutputs: {
            [outPortId]: {
              content: galleryMarkdown,
              ...(generatedAttachments.length > 0 ? { attachments: generatedAttachments } : {}),
              dataType: outDataType,
            },
          },
        };
      }

      const specContent = this.formatPendingProviderSpec(invocation);
      return {
        content: specContent,
        verdict: "PASS",
        route: "pass",
        portOutputs: {
          [outPortId]: {
            content: specContent,
            dataType: outDataType,
          },
        },
      };
    } catch (err) {
      if (err instanceof SandboxAccessError) {
        return { content: "", error: redactErrorSecrets(err.message) };
      }
      return { content: "", error: redactErrorSecrets(err instanceof Error ? err.message : String(err)) };
    }
  }

  private buildEffectivePrompt(cfg: MediaGenNodeConfig, req: NodeRequestV2): string {
    const configuredPrompt = cfg.prompt?.trim() ?? "";
    const promptPortEntries =
      cfg.kind === "audio"
        ? (req.portInputs?.text ?? req.portInputs?.prompt)
        : (req.portInputs?.prompt ?? req.portInputs?.text);
    // C-P2-02：同一上游 prompt 可能经多条同源边重复进入 portInputs（图级重复边），
    // 合并前按文本内容去重；与节点自身 configuredPrompt 相同的上游也不再重复拼入。
    const upstreamCandidates =
      promptPortEntries && promptPortEntries.length > 0
        ? promptPortEntries.map((e) => e.content.trim())
        : [req.input.trim()];
    const seenUpstream = new Set<string>();
    const uniqueUpstream: string[] = [];
    for (const candidate of upstreamCandidates) {
      if (!candidate) continue;
      if (configuredPrompt && candidate === configuredPrompt) continue;
      if (seenUpstream.has(candidate)) continue;
      seenUpstream.add(candidate);
      uniqueUpstream.push(candidate);
    }
    return [configuredPrompt, ...uniqueUpstream].filter(Boolean).join("\n\n");
  }

  private collectAndVerifyReferences(
    cfg: MediaGenNodeConfig,
    req: NodeRequestV2,
    sandbox: PathSandbox,
  ): MediaGenVerifiedRef[] {
    const defaultRole = cfg.referenceRole ?? (cfg.kind === "video" ? "first_frame" : "base");
    const rawRefs: Array<{ att: MediaAttachment; portId?: string }> = [];
    const seenUri = new Set<string>();

    const addRef = (att: MediaAttachment, portId?: string): void => {
      const uri = att?.uri?.trim();
      if (!uri || seenUri.has(uri)) return;
      seenUri.add(uri);
      rawRefs.push({ att, ...(portId !== undefined ? { portId } : {}) });
    };

    if (req.portInputs) {
      for (const [portId, entries] of Object.entries(req.portInputs)) {
        for (const entry of entries) {
          for (const att of entry.attachments ?? []) addRef(att, portId);
        }
      }
    }
    for (const att of req.attachments ?? []) addRef(att);

    const verified: MediaGenVerifiedRef[] = [];
    for (const { att, portId } of rawRefs) {
      const uri = att.uri.trim();
      let candidatePath = uri;
      if (uri.startsWith("mount://")) {
        const resolved = this.opts.resolveMountUri?.(uri, "read");
        if (!resolved) {
          throw new SandboxAccessError(
            "SANDBOX_OUTSIDE_ROOT",
            uri,
            `无法解析参考图挂载路径：${uri}`,
          );
        }
        candidatePath = resolved;
      }
      const realPath = sandbox.assertPath(candidatePath, "read");
      verified.push({
        uri,
        realPath,
        mimeType: att.mimeType,
        ...(att.name ? { name: att.name } : {}),
        role: inferRefRole(portId, defaultRole),
        ...(portId !== undefined ? { portId } : {}),
      });
    }
    return verified;
  }

  private formatGallerySummary(
    inv: MediaGenInvocation,
    attachments: readonly MediaAttachment[],
    summary?: string,
  ): string {
    const kindLabel =
      inv.kind === "video"
        ? "视频生成"
        : inv.kind === "audio"
          ? "语音合成"
          : inv.kind === "game_asset"
            ? "游戏资源生成"
            : "绘图生成";
    const lines: string[] = [
      `## ${kindLabel}完成（共产出 ${attachments.length} 项）`,
      `- ${inv.kind === "audio" ? "合成文案" : "提示词"}：${inv.prompt || "(空)"}`,
    ];
    if (inv.kind === "audio" && (inv.voice || inv.speed !== undefined || inv.audioFormat)) {
      lines.push(
        `- 音频参数：${[
          inv.voice ? `音色=${inv.voice}` : "",
          inv.speed !== undefined ? `语速=${inv.speed}x` : "",
          inv.audioFormat ? `格式=${inv.audioFormat}` : "",
        ]
          .filter(Boolean)
          .join(" · ")}`,
      );
    }
    if (inv.aspectRatio || inv.resolution) {
      lines.push(`- 规格：${[inv.aspectRatio, inv.resolution].filter(Boolean).join(" · ")}`);
    }
    if (inv.durationSec !== undefined || inv.fps !== undefined) {
      lines.push(
        `- 时序：${[inv.durationSec !== undefined ? `${inv.durationSec}s` : "", inv.fps !== undefined ? `${inv.fps}fps` : ""].filter(Boolean).join(" · ")}`,
      );
    }
    if (inv.references.length > 0) {
      lines.push(`- 参考素材：${inv.references.map((r) => `${r.name || r.uri} (${r.role})`).join("，")}`);
    }
    if (summary?.trim()) {
      lines.push("", summary.trim());
    }
    if (attachments.length > 0) {
      lines.push("", "### 生成作品画廊");
      attachments.forEach((att, idx) => {
        const label = att.name || `作品 #${idx + 1}`;
        lines.push(
          att.kind === "image"
            ? `${idx + 1}. ![${label}](${att.uri}) — \`${att.uri}\``
            : `${idx + 1}. [${label}](${att.uri}) (${att.mimeType})`,
        );
      });
    }
    return lines.join("\n");
  }

  private formatPendingProviderSpec(inv: MediaGenInvocation): string {
    const kindLabel =
      inv.kind === "video"
        ? "视频创作节点"
        : inv.kind === "audio"
          ? "语音合成节点"
          : inv.kind === "game_asset"
            ? "游戏资源创作节点"
            : "绘图创作节点";
    const spec = {
      status: "ready_for_media_provider",
      kind: inv.kind,
      prompt: inv.prompt,
      ...(inv.negativePrompt ? { negativePrompt: inv.negativePrompt } : {}),
      ...(inv.aspectRatio ? { aspectRatio: inv.aspectRatio } : {}),
      ...(inv.resolution ? { resolution: inv.resolution } : {}),
      count: inv.count,
      ...(inv.seed !== undefined ? { seed: inv.seed } : {}),
      ...(inv.durationSec !== undefined ? { durationSec: inv.durationSec } : {}),
      ...(inv.fps !== undefined ? { fps: inv.fps } : {}),
      ...(inv.voice ? { voice: inv.voice } : {}),
      ...(inv.speed !== undefined ? { speed: inv.speed } : {}),
      ...(inv.audioFormat ? { audioFormat: inv.audioFormat } : {}),
      ...(inv.stylePreset ? { stylePreset: inv.stylePreset } : {}),
      ...(inv.outputDir ? { outputDir: inv.outputDir } : {}),
      references: inv.references.map((r) => ({
        uri: r.uri,
        mimeType: r.mimeType,
        role: r.role,
        ...(r.name ? { name: r.name } : {}),
      })),
    };
    return [
      `## ${kindLabel} · 创作规格已就绪（待绑定媒体生成服务）`,
      `本节点已按独立创作类节点完成参数与参考素材校验，未加载代码 Agent 工具（bash/write/edit）。请在运行时注入或配置对应的媒体生成 Provider 后执行真实出图/出片。`,
      "",
      "```json",
      JSON.stringify(spec, null, 2),
      "```",
    ].join("\n");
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
