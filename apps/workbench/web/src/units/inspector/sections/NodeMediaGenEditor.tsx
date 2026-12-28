import type { MediaGenNodeConfig } from "../../../types.ts";
import { pickLocale } from "../../../lib/i18n.ts";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { MarkdownField } from "../../../components/MarkdownField.tsx";
import { UpstreamBindingBar } from "../components/UpstreamBindingBar.tsx";
import type { InspectorCtx } from "../useInspectorNodeState.ts";

export function createMediaGenRenderer(ctx: InspectorCtx) {
  const {
    props, locale, selectedNode, server, draft, nodeClass, mediaGenConfig, setMediaGenConfig
  } = ctx;

  const renderMediaGenEditor = (modelControl: React.ReactNode) => {
    const isVideo = nodeClass === "media_video";
    // C-P2-01：按模型目录透出的单次张数上限提示/约束（未知模型 maxImagesPerRequest 缺省 = 不设上限）。
    const configuredModelId = String(draft.model ?? "").trim();
    const configuredProviderId = String(draft.provider ?? "").trim();
    const effectiveModelId = configuredModelId || server.modelDefaults.defaultModelId || "";
    const effectiveProviderId = configuredModelId
      ? configuredProviderId
      : server.modelDefaults.defaultProviderId || "";
    const selectedMediaModel = effectiveModelId
      ? server.models.find(
          (model) =>
            model.id === effectiveModelId &&
            (!effectiveProviderId || model.providerId === effectiveProviderId),
        )
      : undefined;
    const imageCountCap = isVideo ? undefined : selectedMediaModel?.maxImagesPerRequest;
    const requestedImageCount = Math.max(1, Math.floor(Number(mediaGenConfig.count ?? 1) || 1));
    const imageCountOverCap = imageCountCap !== undefined && requestedImageCount > imageCountCap;
    const imageCountMax = imageCountCap !== undefined ? imageCountCap : 8;
    return (
      <div className="field schema-field" data-testid="inspector-media-gen-editor" style={{ display: "grid", gap: 9 }}>
        <div style={{ display: "grid", gap: 4 }}>
          <span className="field-label">{pickLocale(locale, "生成模型", "Generation Model")}</span>
          {modelControl}
        </div>

        <div style={{ display: "grid", gap: 4 }}>
          <span className="field-label">{pickLocale(locale, "画面描述", "Prompt")}</span>
          <UpstreamBindingBar
            nodeUid={selectedNode.uid}
            topology={props.topology}
            prefabs={props.prefabs}
            locale={locale}
            onInsertToken={(token) => {
              const cur = String(mediaGenConfig.prompt ?? "");
              const next = cur ? `${cur}${cur.endsWith(" ") || cur.endsWith("\n") ? "" : " "}${token}` : token;
              setMediaGenConfig({ prompt: next }, { immediate: true });
            }}
            onOpenBlackboard={() => window.dispatchEvent(new CustomEvent("calcite:force-open-blackboard"))}
          />
          <MarkdownField
            data-testid="inspector-media-prompt"
            ariaLabel={pickLocale(locale, "画面描述", "Prompt")}
            rows={4}
            value={String(mediaGenConfig.prompt ?? "")}
            placeholder={
              isVideo
                ? pickLocale(locale, "描述镜头运动、场景、主体动作与光影节奏……", "Describe camera motion, scene, subject action, lighting, and pacing…")
                : pickLocale(locale, "描述主体、构图、材质、光影与画面风格……", "Describe subject, composition, materials, lighting, and visual style…")
            }
            onChange={(next) => setMediaGenConfig({ prompt: next })}
          />
        </div>

        <div style={{ display: "grid", gap: 4 }}>
          <span className="field-label">{pickLocale(locale, "不想出现的元素", "Negative Prompt")}</span>
          <MarkdownField
            compact
            ariaLabel={pickLocale(locale, "不想出现的元素", "Negative Prompt")}
            rows={2}
            value={String(mediaGenConfig.negativePrompt ?? "")}
            placeholder={pickLocale(locale, "需要避免的元素（如 模糊、水印、畸形手指）", "Elements to avoid (e.g. blur, watermark, distorted hands)…")}
            onChange={(next) => setMediaGenConfig({ negativePrompt: next })}
          />
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          <div style={{ display: "grid", gap: 4 }}>
            <span className="field-label">{pickLocale(locale, "画幅比例", "Aspect Ratio")}</span>
            <CalciteSelect
              value={String(mediaGenConfig.aspectRatio ?? (isVideo ? "16:9" : "1:1"))}
              ariaLabel={pickLocale(locale, "画幅比例", "Aspect Ratio")}
              options={[
                { value: "1:1", label: pickLocale(locale, "1:1 方图", "1:1 Square") },
                { value: "16:9", label: pickLocale(locale, "16:9 横屏", "16:9 Landscape") },
                { value: "9:16", label: pickLocale(locale, "9:16 竖屏", "9:16 Portrait") },
                { value: "4:3", label: pickLocale(locale, "4:3 标准", "4:3 Standard") },
                { value: "3:4", label: pickLocale(locale, "3:4 海报", "3:4 Poster") },
              ]}
              onValueChange={(next) => setMediaGenConfig({ aspectRatio: next }, { immediate: true })}
            />
          </div>
          <div style={{ display: "grid", gap: 4 }}>
            <span className="field-label">{pickLocale(locale, "分辨率", "Resolution")}</span>
            <CalciteSelect
              value={String(mediaGenConfig.resolution ?? (isVideo ? "1080p" : "1024x1024"))}
              ariaLabel={pickLocale(locale, "分辨率", "Resolution")}
              options={[
                { value: "1024x1024", label: "1024×1024" },
                { value: "2048x2048", label: "2048×2048" },
                { value: "720p", label: "720p HD" },
                { value: "1080p", label: "1080p Full HD" },
              ]}
              onValueChange={(next) => setMediaGenConfig({ resolution: next }, { immediate: true })}
            />
          </div>
        </div>

        {isVideo && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div style={{ display: "grid", gap: 4 }}>
              <span className="field-label">{pickLocale(locale, "视频时长（秒）", "Duration (sec)")}</span>
              <input
                type="number"
                min={1}
                max={60}
                value={Number(mediaGenConfig.durationSec ?? 5)}
                onChange={(event) => setMediaGenConfig({ durationSec: Math.max(1, Number(event.target.value) || 5) })}
              />
            </div>
            <div style={{ display: "grid", gap: 4 }}>
              <span className="field-label">{pickLocale(locale, "帧率", "Frame Rate (FPS)")}</span>
              <input
                type="number"
                min={12}
                max={60}
                value={Number(mediaGenConfig.fps ?? 24)}
                onChange={(event) => setMediaGenConfig({ fps: Math.max(12, Number(event.target.value) || 24) })}
              />
            </div>
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          <div style={{ display: "grid", gap: 4 }}>
            <span className="field-label">
              {isVideo
                ? pickLocale(locale, "生成条数", "Video Count")
                : pickLocale(locale, "生成张数 (1-8)", "Image Count (1-8)")}
            </span>
            <input
              type="number"
              min={1}
              max={imageCountMax}
              value={Number(mediaGenConfig.count ?? 1)}
              onChange={(event) => setMediaGenConfig({ count: Math.min(imageCountMax, Math.max(1, Number(event.target.value) || 1)) })}
            />
            {imageCountOverCap && (
              <p
                className="hint"
                data-testid="media-image-count-cap-hint"
                role="note"
                style={{
                  margin: 0,
                  padding: "6px 8px",
                  borderRadius: 8,
                  border: "1px solid color-mix(in srgb, var(--yellow) 42%, var(--border))",
                  background: "color-mix(in srgb, var(--yellow) 11%, var(--surface-2))",
                  color: "var(--text-1)",
                  fontSize: 11.5,
                  lineHeight: 1.5,
                }}
              >
                {pickLocale(
                  locale,
                  `该模型单次仅支持 ${imageCountCap} 张；当前设置为 ${requestedImageCount} 张，本次只会生成 ${imageCountCap} 张。`,
                  `This model supports only ${imageCountCap} image(s) per request; currently set to ${requestedImageCount}, only ${imageCountCap} will be generated.`,
                )}
              </p>
            )}
          </div>
          <div style={{ display: "grid", gap: 4 }}>
            <span className="field-label">{pickLocale(locale, "随机种子（固定可复现）", "Random Seed (Reproducible)")}</span>
            <input
              type="number"
              placeholder={pickLocale(locale, "留空随机", "Blank = random")}
              value={mediaGenConfig.seed === undefined ? "" : String(mediaGenConfig.seed)}
              onChange={(event) => {
                const raw = event.target.value.trim();
                setMediaGenConfig({ seed: raw === "" ? undefined : Number(raw) });
              }}
            />
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          <div style={{ display: "grid", gap: 4 }}>
            <span className="field-label">{pickLocale(locale, "参考图用途", "Reference Image Role")}</span>
            <CalciteSelect
              value={String(mediaGenConfig.referenceRole ?? (isVideo ? "first_frame" : "base"))}
              ariaLabel={pickLocale(locale, "参考图用途", "Reference Image Role")}
              options={[
                { value: "base", label: pickLocale(locale, "参考底图", "Base Reference") },
                { value: "style", label: pickLocale(locale, "风格参考", "Style Reference") },
                { value: "first_frame", label: pickLocale(locale, "首帧图像", "First Frame") },
                { value: "last_frame", label: pickLocale(locale, "尾帧图像", "Last Frame") },
                { value: "mask", label: pickLocale(locale, "局部重绘蒙版", "Inpaint Mask") },
              ]}
              onValueChange={(next) =>
                setMediaGenConfig({ referenceRole: next as MediaGenNodeConfig["referenceRole"] }, { immediate: true })
              }
            />
          </div>
          <div style={{ display: "grid", gap: 4 }}>
            <span className="field-label">{pickLocale(locale, "风格预设", "Style Preset")}</span>
            <input
              value={String(mediaGenConfig.stylePreset ?? "")}
              placeholder={pickLocale(locale, "如 胶片摄影 / 赛博朋克", "e.g. Film Photography / Cyberpunk")}
              onChange={(event) => setMediaGenConfig({ stylePreset: event.target.value })}
            />
          </div>
        </div>

        <div style={{ display: "grid", gap: 4 }}>
          <span className="field-label">{pickLocale(locale, "产物输出目录", "Output Directory")}</span>
          <input
            className="mono"
            value={String(mediaGenConfig.outputDir ?? (isVideo ? "outputs/videos" : "outputs/images"))}
            placeholder={isVideo ? "outputs/videos" : "outputs/images"}
            onChange={(event) => setMediaGenConfig({ outputDir: event.target.value })}
          />
        </div>
        <p className="hint">
          {isVideo
            ? pickLocale(locale, "可直接将左侧资源栏图片拖到画布此节点上，自动接入首帧 / 尾帧槽位。", "Drag images from Resources onto this node to auto-bind First / Last Frame slots.")
            : pickLocale(locale, "可直接将左侧资源栏图片拖到画布此节点上，自动接入参考底图槽位。", "Drag images from Resources onto this node to auto-bind the Reference Image slot.")}
        </p>
      </div>
    );
  };

  return { renderMediaGenEditor };
}
