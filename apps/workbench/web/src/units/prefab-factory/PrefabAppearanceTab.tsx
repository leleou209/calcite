import type { CSSProperties } from "react";
import type { NodeOrientation, NodeShapeMode } from "../../types.ts";
import { pickLocale } from "../../lib/i18n.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import {
  compileNodeGeometry,
  createWeldedCartridgeBlueprint,
  stretchGeometryBlueprint,
} from "../node/geometry/index.ts";
import type { PrefabFactoryCtx } from "./usePrefabFactoryCanvas.tsx";
import {
  ALL_ACCENT_SWATCHES,
  CARD_SECTION_EN_META,
  ORIENTATION_OPTIONS,
  SHAPE_LABELS,
  SHAPE_LABELS_EN,
  SURFACE_SWATCHES,
} from "./factory-helpers.ts";
import { GeometryGridSculptor } from "./GeometryGridSculptor.tsx";
import { InspectorScrubField, InspectorSwitch } from "./InspectorScrubField.tsx";

export function renderPrefabAppearanceTab(ctx: PrefabFactoryCtx) {
  const {
    locale,
    interactionStore,
    draft,
    assetKind,
    nodeClass,
    nodeClassSpec,
    appearanceSpec,
    effectivePresentation,
    presentation,
    effectivePorts,
    ensureEditableDraft,
    updateDefaults,
    updatePresentation,
  } = ctx;

  const patchPresentationEditable = (patch: Parameters<typeof updatePresentation>[0]) => {
    const editable = ensureEditableDraft();
    updatePresentation(patch, editable);
  };

  const renderAppearanceTab = () => {
    const currentShape = effectivePresentation.shape;
    const currentOrientation: NodeOrientation = effectivePresentation.orientation;
    const currentRadius = presentation.borderRadius ?? appearanceSpec.defaultBorderRadius;
    const supportsSculptor = (assetKind === "node" || assetKind === "chamber") && nodeClass !== "wiring";

    const isExplicitWelded =
      presentation.geometry?.mode === "welded" || Boolean(presentation.geometry?.rail?.enabled);
    const isImplicitWelded = !presentation.geometry && currentShape === "card" && supportsSculptor;
    const isWeldedGeo = isExplicitWelded || isImplicitWelded;

    const previewBlueprint =
      presentation.geometry ??
      (isImplicitWelded
        ? createWeldedCartridgeBlueprint({
            bodyWidth: Math.max(220, effectivePresentation.w),
            bodyHeight: Math.max(168, effectivePresentation.h),
            cornerRadius: currentRadius,
          })
        : undefined);

    const compiledDims = previewBlueprint
      ? compileNodeGeometry(previewBlueprint, {
          orientation: currentOrientation,
          sockets: [
            ...effectivePorts.inputs.map((p) => ({
              portId: p.id,
              direction: "in" as const,
              label: p.label,
              dataType: p.dataType,
              role: p.role,
            })),
            ...effectivePorts.outputs.map((p) => ({
              portId: p.id,
              direction: "out" as const,
              label: p.label,
              dataType: p.dataType,
              role: p.role,
            })),
          ],
        })
      : undefined;

    const currentW = isWeldedGeo
      ? (presentation.geometry?.rail?.bodyWidth ?? effectivePresentation.w)
      : presentation.geometry && compiledDims
        ? compiledDims.width
        : effectivePresentation.w;
    const currentH = isWeldedGeo
      ? (presentation.geometry?.rail?.bodyHeight ?? effectivePresentation.h)
      : presentation.geometry && compiledDims
        ? compiledDims.height
        : effectivePresentation.h;

    const currentSections = new Set(
      presentation.cardSections ?? appearanceSpec.cardSections.map((s) => s.id),
    );

    const recommendedSet = new Set(appearanceSpec.recommendedAccents);
    const orderedSwatches = [
      ...ALL_ACCENT_SWATCHES.filter((s) => recommendedSet.has(s.value)),
      ...ALL_ACCENT_SWATCHES.filter((s) => !recommendedSet.has(s.value)),
    ];

    const applyShapeChange = (sh: NodeShapeMode) => {
      if (sh === "compact") patchPresentationEditable({ shape: sh, w: 212, h: 72, geometry: undefined });
      else if (sh === "circle") patchPresentationEditable({ shape: sh, w: 140, h: 140, geometry: undefined });
      else if (sh === "ellipse") patchPresentationEditable({ shape: sh, w: 190, h: 92, geometry: undefined });
      else if (sh === "diamond") patchPresentationEditable({ shape: sh, w: 228, h: 144, geometry: undefined });
      else if (sh === "media") patchPresentationEditable({ shape: sh, w: undefined, h: undefined, geometry: undefined });
      else patchPresentationEditable({ shape: sh, w: undefined, h: undefined });
    };

    const handleResetShape = () => {
      ctx.setLabRailScroll({ in: 0, out: 0 });
      ctx.setLabExpandedGroups(new Set());
      patchPresentationEditable({
        w: undefined,
        h: undefined,
        geometry: undefined,
        shape: appearanceSpec.defaultShape,
      });
    };

    const handleChangeWidth = (raw: number) => {
      if (!Number.isFinite(raw)) return;
      const nextW = Math.max(appearanceSpec.minWidth, Math.min(640, Math.round(raw)));
      if (isExplicitWelded && presentation.geometry) {
        patchPresentationEditable({
          w: nextW,
          geometry: {
            ...presentation.geometry,
            mode: "welded",
            rail: {
              ...(presentation.geometry.rail ?? { enabled: true }),
              enabled: true,
              bodyWidth: Math.max(168, nextW),
            },
          },
        });
      } else if (presentation.geometry) {
        const stretched = stretchGeometryBlueprint(presentation.geometry, nextW, currentH);
        patchPresentationEditable({ w: nextW, geometry: stretched });
      } else {
        patchPresentationEditable({ w: nextW });
      }
    };

    const handleChangeHeight = (raw: number) => {
      if (!Number.isFinite(raw)) return;
      const nextH = Math.max(appearanceSpec.minHeight, Math.min(640, Math.round(raw)));
      if (isExplicitWelded && presentation.geometry) {
        patchPresentationEditable({
          h: nextH,
          geometry: {
            ...presentation.geometry,
            mode: "welded",
            rail: {
              ...(presentation.geometry.rail ?? { enabled: true }),
              enabled: true,
              bodyHeight: Math.max(104, nextH),
            },
          },
        });
      } else if (presentation.geometry) {
        const stretched = stretchGeometryBlueprint(presentation.geometry, currentW, nextH);
        patchPresentationEditable({ h: nextH, geometry: stretched });
      } else {
        patchPresentationEditable({ h: nextH });
      }
    };

    const activeAccentKey = presentation.accentColor ?? "__default__";
    const hasCustomAccent =
      Boolean(presentation.accentColor) &&
      !orderedSwatches.some((sw) => sw.value === presentation.accentColor);
    const activeSurfaceKey = presentation.surfaceColor ?? "__default__";

    const accentOptions = [
      {
        value: "__default__",
        label: pickLocale(locale, "跟随默认色", "Class Default"),
        icon: (
          <span
            className="pf-cat-dot"
            style={{ "--pf-cat-color": nodeClassSpec.color } as CSSProperties}
          />
        ),
      },
      ...orderedSwatches.map((sw) => ({
        value: sw.value,
        label: pickLocale(locale, sw.label, sw.labelEn),
        icon: (
          <span
            className="pf-cat-dot"
            style={{ "--pf-cat-color": sw.value } as CSSProperties}
          />
        ),
      })),
      ...(hasCustomAccent && presentation.accentColor
        ? [
            {
              value: presentation.accentColor,
              label: presentation.accentColor,
              icon: (
                <span
                  className="pf-cat-dot"
                  style={{ "--pf-cat-color": presentation.accentColor } as CSSProperties}
                />
              ),
            },
          ]
        : []),
    ];

    const surfaceOptions = SURFACE_SWATCHES.map((sw) => ({
      value: sw.value ?? "__default__",
      label: pickLocale(locale, sw.label, sw.labelEn),
      icon: (
        <span
          className="pf-cat-dot pf-surface-dot"
          style={{ "--pf-cat-color": sw.fill } as CSSProperties}
        />
      ),
    }));

    return (
      <div className="pf-insp-stack" data-testid="pf-appearance-panel">
        {/* 1. 轮廓与轨翼雕刻台（单节点与预制室芯片共用，支持分体桥接 / 一体焊接） */}
        {supportsSculptor && (
          <GeometryGridSculptor
            locale={locale}
            geometry={presentation.geometry}
            fallbackShape={currentShape}
            fallbackW={currentW}
            fallbackH={currentH}
            isBuiltin={false}
            onChangeGeometry={(nextGeo) => {
              ctx.setLabRailScroll({ in: 0, out: 0 });
              ctx.setLabExpandedGroups(new Set());
              patchPresentationEditable(
                nextGeo ? { geometry: nextGeo, shape: "card" } : { geometry: undefined },
              );
            }}
            onResetGeometry={handleResetShape}
            onBlockedIsland={() =>
              interactionStore.notify(
                pickLocale(locale, "该格为连接桥，擦除会分裂成断岛", "Cannot erase bridge cell: shape must stay connected."),
                "info",
              )
            }
          />
        )}

        {/* 2. 形态、方向与精确尺寸 */}
        <section className="pf-section">
          <div className="pf-section-title">
            <span>{pickLocale(locale, "布局与形态", "Layout & Shape")}</span>
            {!presentation.geometry &&
              (presentation.w !== undefined ||
                presentation.h !== undefined ||
                presentation.shape !== appearanceSpec.defaultShape) && (
                <button
                  type="button"
                  className="pf-link-btn"
                  data-testid="pf-reset-shape-btn"
                  onClick={handleResetShape}
                >
                  {pickLocale(locale, "还原默认造型", "Reset Shape")}
                </button>
              )}
          </div>

          <div className="pf-grid-2">
            <div className="pf-field">
              <span>{pickLocale(locale, "卡片形态", "Shape")}</span>
              <CalciteSelect
                compact
                data-testid="pf-shape-select"
                value={currentShape}
                options={appearanceSpec.allowedShapes.map((sh) => ({
                  value: sh,
                  label: locale === "en-US" ? SHAPE_LABELS_EN[sh] : SHAPE_LABELS[sh],
                }))}
                onValueChange={(v) => applyShapeChange(v as NodeShapeMode)}
              />
            </div>

            <div className="pf-field">
              <span>{pickLocale(locale, "连线方向", "Orientation")}</span>
              <CalciteSelect
                compact
                data-testid="pf-orient-select"
                value={String(currentOrientation)}
                options={ORIENTATION_OPTIONS.map((opt) => ({
                  value: String(opt.value),
                  label: pickLocale(locale, opt.label, opt.labelEn),
                }))}
                onValueChange={(v) =>
                  patchPresentationEditable({ orientation: Number(v) as NodeOrientation })
                }
              />
            </div>
          </div>

          {appearanceSpec.supportsAspectRatio && (
            <div className="pf-field" data-testid="pf-aspect-ratio-section">
              <span>{pickLocale(locale, "媒体画幅", "Aspect Ratio")}</span>
              <CalciteSelect
                compact
                data-testid="pf-aspect-select"
                value={presentation.aspectRatio ?? appearanceSpec.defaultAspectRatio ?? "16:9"}
                options={appearanceSpec.aspectRatioOptions.map((ar) => ({ value: ar, label: ar }))}
                onValueChange={(ar) => {
                  patchPresentationEditable({ aspectRatio: ar });
                  if (draft.defaults.mediaGen) {
                    updateDefaults({ mediaGen: { ...draft.defaults.mediaGen, aspectRatio: ar } });
                  }
                }}
              />
            </div>
          )}

          <div className="pf-grid-2">
            <InspectorScrubField
              label="W"
              title={isWeldedGeo ? pickLocale(locale, "主体宽 (px)", "Body Width (px)") : pickLocale(locale, "宽度 (px)", "Width (px)")}
              value={Math.round(currentW)}
              min={appearanceSpec.minWidth}
              max={640}
              step={8}
              unit="px"
              testId="pf-width-input"
              onChange={handleChangeWidth}
            />
            <InspectorScrubField
              label="H"
              title={isWeldedGeo ? pickLocale(locale, "主体高 (px)", "Body Height (px)") : pickLocale(locale, "高度 (px)", "Height (px)")}
              value={Math.round(currentH)}
              min={appearanceSpec.minHeight}
              max={640}
              step={8}
              unit="px"
              testId="pf-height-input"
              onChange={handleChangeHeight}
            />
          </div>

          {isWeldedGeo && compiledDims && (
            <div className="pf-total-dims-badge mono" data-testid="pf-total-dims-badge">
              {pickLocale(
                locale,
                `含轨翼总尺寸 ${Math.round(compiledDims.width)} × ${Math.round(compiledDims.height)} px`,
                `Total with rails: ${Math.round(compiledDims.width)} × ${Math.round(compiledDims.height)} px`,
              )}
            </div>
          )}
        </section>

        {/* 3. 配色与圆角（独立重置，绝不抹除几何与尺寸） */}
        <section className="pf-section">
          <div className="pf-section-title">
            <span>{pickLocale(locale, "配色与圆角", "Color & Radius")}</span>
            <button
              type="button"
              className="pf-link-btn"
              data-testid="pf-reset-style-btn"
              onClick={() =>
                patchPresentationEditable({
                  accentColor: undefined,
                  surfaceColor: undefined,
                  borderRadius: undefined,
                  ...(presentation.geometry
                    ? { geometry: { ...presentation.geometry, cornerRadius: undefined } }
                    : {}),
                })
              }
            >
              {pickLocale(locale, "重置配色圆角", "Reset Style")}
            </button>
          </div>

          <div className="pf-grid-2">
            <div className="pf-field">
              <span>{pickLocale(locale, "强调色", "Accent")}</span>
              <CalciteSelect
                compact
                data-testid="pf-accent-select"
                value={activeAccentKey}
                options={accentOptions}
                onValueChange={(v) =>
                  patchPresentationEditable({ accentColor: v === "__default__" ? undefined : v })
                }
              />
            </div>

            <div className="pf-field">
              <span>{pickLocale(locale, "卡片底色", "Surface Tint")}</span>
              <CalciteSelect
                compact
                data-testid="pf-surface-select"
                value={activeSurfaceKey}
                options={surfaceOptions}
                onValueChange={(v) =>
                  patchPresentationEditable({ surfaceColor: v === "__default__" ? undefined : v })
                }
              />
            </div>
          </div>

          <InspectorScrubField
            label={pickLocale(locale, "圆角", "Corner Radius")}
            value={Math.min(24, Math.max(0, Math.round(currentRadius)))}
            min={0}
            max={24}
            step={1}
            unit="px"
            testId="pf-radius-input"
            onChange={(next) => {
              const r = Math.min(24, Math.max(0, Math.round(next)));
              if (presentation.geometry) {
                patchPresentationEditable({
                  borderRadius: r,
                  geometry: { ...presentation.geometry, cornerRadius: r },
                });
              } else {
                patchPresentationEditable({ borderRadius: r });
              }
            }}
          />
        </section>

        {/* 4. 卡片展示区块 */}
        <section className="pf-section" data-testid="pf-card-sections">
          <div className="pf-section-title">{pickLocale(locale, "展示区块", "Visible Sections")}</div>
          <div className="pf-section-check-grid">
            {appearanceSpec.cardSections.map((sec) => {
              const checked = currentSections.has(sec.id);
              const secEn = CARD_SECTION_EN_META[sec.id];
              return (
                <div
                  key={sec.id}
                  className="pf-section-switch-item"
                  data-testid={`pf-card-sec-${sec.id}`}
                  title={locale === "en-US" ? (secEn?.description ?? sec.description) : sec.description}
                >
                  <InspectorSwitch
                    checked={checked}
                    label={locale === "en-US" ? (secEn?.label ?? sec.label) : sec.label}
                    onCheckedChange={(on) => {
                      const next = new Set(currentSections);
                      if (on) next.add(sec.id);
                      else next.delete(sec.id);
                      patchPresentationEditable({ cardSections: [...next] });
                    }}
                  />
                </div>
              );
            })}
          </div>
        </section>
      </div>
    );
  };

  return renderAppearanceTab();
}
