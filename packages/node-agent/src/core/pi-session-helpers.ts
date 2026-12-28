/**
 * @calcite/node-agent v2 —— Pi 会话目录、附件解析、资源加载与治理模型解析辅助函数（拆自 pi-executor-v2.ts）。
 */
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import {
  createExtensionRuntime,
  type ModelRuntime,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import {
  assertSafeId,
  assertSafeRelativePath,
  resolveWithin,
  type MediaAttachment,
} from "@calcite/contract";
import { PathSandbox } from "../path-sandbox.ts";
import {
  MAX_IMAGE_ATTACHMENT_BYTES,
  type ResolvedAttachments,
  type ResolvedImageAttachment,
} from "./pi-types.ts";

const INTERNAL_SHOT_CACHE_RE =
  /^\.calcite\/(?:web-cache|browser-shots|desktop-shots)\/[^/\\]+\.(?:png|jpe?g|webp)$/i;

function attachmentReference(a: MediaAttachment): string {
  const name = a.name && a.name.trim() !== "" ? a.name : a.uri;
  return `[附件: ${name} (${a.uri})]`;
}

/**
 * W7-1 纯函数：把媒体附件解析为 Pi 可注入的图片 + 文本引用。
 *
 * - 仅 `image/*` 且文件存在、大小 <= 10MB 时读取为 base64 图片；
 * - 其余（非图片 / 缺失 / 超限 / 无挂载解析器）降级为 `[附件: name (uri)]` 文本引用；
 * - 工作区相对路径经 `assertSafeRelativePath` + `resolveWithin` 双重防穿越，非法 fail-loud。
 */
export function resolveImageAttachments(
  attachments: MediaAttachment[] | undefined,
  workspaceDir: string,
  resolveMountUri?: (uri: string) => string | undefined,
  sandbox?: PathSandbox,
): ResolvedAttachments {
  const images: ResolvedImageAttachment[] = [];
  const references: string[] = [];
  const imageReferences: string[] = [];
  if (!attachments || attachments.length === 0) return { images, references, imageReferences };

  let fallbackWorkspaceSandbox: PathSandbox | undefined;

  for (const attachment of attachments) {
    if (!attachment.mimeType.startsWith("image/")) {
      references.push(attachmentReference(attachment));
      continue;
    }

    let absPath: string;
    if (attachment.uri.startsWith("mount://")) {
      const resolved = resolveMountUri?.(attachment.uri);
      if (resolved === undefined) {
        references.push(attachmentReference(attachment));
        continue;
      }
      if (sandbox) {
        try {
          absPath = sandbox.assertPath(resolved, "read");
        } catch {
          references.push(attachmentReference(attachment));
          continue;
        }
      } else {
        absPath = resolved;
      }
    } else {
      assertSafeRelativePath(attachment.uri, "附件 URI");
      const candidate = resolveWithin(workspaceDir, attachment.uri);
      const normalizedRel = attachment.uri.replace(/\\/g, "/");
      if (INTERNAL_SHOT_CACHE_RE.test(normalizedRel)) {
        try {
          if (!existsSync(candidate) || lstatSync(candidate).isSymbolicLink()) {
            references.push(attachmentReference(attachment));
            continue;
          }
          absPath = candidate;
        } catch {
          references.push(attachmentReference(attachment));
          continue;
        }
      } else {
        const effectiveSandbox =
          sandbox ?? (fallbackWorkspaceSandbox ??= new PathSandbox({ cwd: workspaceDir, allowWrite: false }));
        try {
          absPath = effectiveSandbox.assertPath(candidate, "read");
        } catch {
          references.push(attachmentReference(attachment));
          continue;
        }
      }
    }

    if (!existsSync(absPath)) {
      references.push(attachmentReference(attachment));
      continue;
    }
    let size = 0;
    try {
      const st = statSync(absPath);
      if (!st.isFile()) {
        references.push(attachmentReference(attachment));
        continue;
      }
      size = st.size;
    } catch {
      references.push(attachmentReference(attachment));
      continue;
    }
    if (size > MAX_IMAGE_ATTACHMENT_BYTES) {
      references.push(attachmentReference(attachment));
      continue;
    }
    try {
      const data = readFileSync(absPath).toString("base64");
      images.push({ type: "image", data, mimeType: attachment.mimeType });
      imageReferences.push(attachmentReference(attachment));
    } catch {
      references.push(attachmentReference(attachment));
    }
  }
  return { images, references, imageReferences };
}

function assertPathId(id: string, what: string): void {
  assertSafeId(id, what);
  if (/[<>:"|?*\u0000-\u001f]/.test(id) || /[. ]$/.test(id)) {
    throw new Error(`不安全的${what}（Windows 文件名/ADS 非法字符）：${JSON.stringify(id)}`);
  }
}

/** 计算并校验槽位会话目录：永远锚定主工作区，不从 execCwd 推导。 */
export function resolveSlotSessionDir(
  workspaceDir: string,
  graphId: string,
  branchId: string,
  nodeUid: string,
): string {
  assertPathId(graphId, "graphId");
  assertPathId(branchId, "branchId");
  assertPathId(nodeUid, "nodeUid");
  return resolveWithin(
    workspaceDir,
    join(".calcite", "graphs", graphId, "archive", "branches", branchId, "slots", nodeUid, "session"),
  );
}

export function withMaxTokens(model: Model<any> | undefined, maxTokens: number | undefined): Model<any> | undefined {
  if (!model || !maxTokens || maxTokens <= 0) return model;
  return { ...model, maxTokens };
}

/**
 * G22：治理回合按助手线程/请求的 model/provider 覆盖解析模型。
 * 覆盖存在但无法解析时必须 fail-loud，禁止静默落到默认模型。
 */
export function resolveActiveModelWithGovernanceOverride(params: {
  baseModel?: Model<any>;
  maxTokens?: number;
  override?: { provider?: string; model?: string };
  modelRuntime?: ModelRuntime;
  hasSessionFactory: boolean;
}): Model<any> | undefined {
  const base = withMaxTokens(params.baseModel, params.maxTokens);
  const override = params.override;
  if (override === undefined) return base;
  const runtime = params.modelRuntime as
    | {
        getModel?: (provider: string, id: string) => Model<any> | undefined;
        getModels?: (provider?: string) => readonly Model<any>[];
      }
    | undefined;
  const id = typeof override.model === "string" && override.model.trim() ? override.model.trim() : undefined;
  const provider =
    typeof override.provider === "string" && override.provider.trim()
      ? override.provider.trim()
      : undefined;
  if (!id) {
    throw new Error("治理回合模型覆盖缺少 model，拒绝静默退回默认模型");
  }
  if (runtime?.getModel !== undefined && provider !== undefined) {
    const model = runtime.getModel(provider, id);
    if (model) return withMaxTokens(model, params.maxTokens);
  }
  if (runtime?.getModels !== undefined) {
    const models = runtime.getModels(provider);
    const model = models.find((item) => {
      const rec = item as { id?: unknown; name?: unknown };
      return rec.id === id || rec.name === id;
    });
    if (model) return withMaxTokens(model, params.maxTokens);
  }
  const baseRec = base as { id?: unknown; provider?: unknown } | undefined;
  if (baseRec?.id === id && (provider === undefined || baseRec.provider === provider)) return base;
  // 假会话工厂（测试/嵌入）自行按 args.modelOverride 解析；真实链路必须有可解析模型。
  if (params.hasSessionFactory) return base;
  throw new Error(`治理回合模型覆盖无法解析：${provider ? `${provider}/` : ""}${id}`);
}

export function loaderFor(getSystemPrompt: () => string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}
