/**
 * CH-C（C-P2-01）：媒体生成模型的单次请求能力表。
 *
 * 单一真相：ModelService 目录（`ModelCatalogItem.maxImagesPerRequest`）与
 * Daemon 媒体桥（SiliconFlow 的 `batch_size` 截断 + notes）共用本表，避免前后端各自硬编码。
 *
 * 约定：
 * - 只收录「已经实测/官方文档确认单次上限」的模型；
 * - 未收录模型一律返回 `undefined`（不设上限，保持既有“按请求数尝试”的行为）；
 * - 匹配忽略大小写，允许 `openmoss-team/moss-image` 与裸 `moss-image` 两种写法。
 */

interface MediaModelCapability {
  readonly pattern: RegExp;
  readonly maxImagesPerRequest: number;
}

const MEDIA_MODEL_CAPABILITIES: readonly MediaModelCapability[] = [
  {
    // MOSS-Image 官方与 SiliconFlow 文档均只描述单图生成；实测 batch_size=3 仅返回 1 张。
    pattern: /^(?:openmoss-team\/)?moss-image$/i,
    maxImagesPerRequest: 1,
  },
];

/** 返回模型单次请求最多可生成的图像张数；未知模型返回 `undefined`（不设上限）。 */
export function maxImagesPerRequestForModel(
  modelId: string | undefined | null,
): number | undefined {
  const id = String(modelId ?? "").trim();
  if (!id) return undefined;
  for (const capability of MEDIA_MODEL_CAPABILITIES) {
    if (capability.pattern.test(id)) return capability.maxImagesPerRequest;
  }
  return undefined;
}