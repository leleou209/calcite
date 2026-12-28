/**
 * U04 Layer 6 · Node palette library drawer & quick-run popover.
 * Dual-tree mirror synced with Prefab Factory & Left Sidebar Nodes:
 * - Top tree: 项目预制件 (Project Prefabs, !p.builtin)
 * - Bottom tree: 内置预制件 (Built-in Prefabs, p.builtin) grouped by functional categories.
 */
import { useMemo, useState } from "react";
import type { Prefab } from "../../../types.ts";
import type { FlowCanvasCtx } from "./canvas-ctx-type.ts";
import { PALETTE_GROUPS, getNodeKindSpec, resolveNodeClass } from "../../../lib/node-kind-registry.ts";
import { localizeNodeClass, localizePaletteGroup, localizePrefab, pickLocale } from "../../../lib/i18n.ts";
import {
  buildCategoryBuckets,
  originOfPrefab,
} from "../../../lib/prefab-category-view.ts";
import { SearchInput } from "../../../components/SearchInput.tsx";
import { ElementIcon, IconClose, IconGlobe, IconMonitor, UiIcon } from "../../../components/icons.tsx";
import { startPrefabDrag } from "../interaction/prefab-drag-store.ts";
import { PALETTE_GROUP_DESC_EN } from "../interaction/canvas-selection.ts";
import { INK, LINE, MUTED, PAPER, SURFACE } from "./canvas-types.ts";

export interface CanvasNodeLibraryDrawerProps {
  ctx: FlowCanvasCtx;
}

function isPackAssetPrefab(prefab: Prefab): boolean {
  return prefab.assetKind === "pack" && Boolean(prefab.pack);
}

function isChamberAssetPrefab(prefab: Prefab): boolean {
  return (
    prefab.assetKind === "chamber" ||
    (!prefab.builtin && prefab.defaults?.subgraph?.mode === "chamber")
  );
}

export function CanvasNodeLibraryDrawer({ ctx }: CanvasNodeLibraryDrawerProps) {
  const {
    libraryOpen,
    setLibraryOpen,
    libraryQuery,
    setLibraryQuery,
    libraryCategory,
    setLibraryCategory,
    prefabs,
    addPrefab,
    locale,
    props: canvasProps,
    quickRunOpen,
    setQuickRunOpen,
    quickRunGoal,
    setQuickRunGoal,
    quickRunBudget,
    setQuickRunBudget,
    quickRunBusy,
    submitQuickRun,
    topology,
  } = ctx;

  const [projectCollapsed, setProjectCollapsed] = useState(false);
  const [builtinCollapsed, setBuiltinCollapsed] = useState(false);
  const [hoveredPrefabId, setHoveredPrefabId] = useState<string | null>(null);

  const onOpenInFactory = canvasProps?.onOpenInFactory;
  const queryLower = libraryQuery.trim().toLowerCase();
  const isSearching = queryLower.length > 0;

  const {
    totalCustomCount,
    customPrefabs,
    builtinCounts,
    filteredBuiltinCount,
    visibleBuiltinBuckets,
  } = useMemo(() => {
    const active = prefabs.filter((p) => p.archived !== true);
    const totalCustom = active.filter((p) => originOfPrefab(p) === "custom").length;
    const matched = active.filter((prefab) => {
      if (!queryLower) return true;
      const loc = localizePrefab(prefab, locale);
      const kindTags = [
        isPackAssetPrefab(prefab) ? "节点包 pack" : "",
        isChamberAssetPrefab(prefab) ? "子流程 subflow chamber" : "",
        prefab.extendsPrefabId ? "变体 variant" : "",
        ...(prefab.annotation?.tags ?? []),
        prefab.canonical?.nameEn ?? "",
      ].join(" ");
      return `${prefab.name} ${loc.name} ${prefab.id} ${prefab.description} ${loc.description} ${getNodeKindSpec(prefab.primitive).label} ${kindTags}`
        .toLowerCase()
        .includes(queryLower);
    });

    const customs = matched
      .filter((p) => originOfPrefab(p) === "custom")
      .sort((a, b) => {
        const na = localizePrefab(a, locale).name;
        const nb = localizePrefab(b, locale).name;
        return na.localeCompare(nb, "zh-Hans-CN") || a.id.localeCompare(b.id);
      });

    const builtins = matched.filter((p) => originOfPrefab(p) === "builtin");
    const allBuiltinBuckets = buildCategoryBuckets(builtins, locale, {
      includeEmpty: true,
      nameOf: (p) => localizePrefab(p, locale).name,
    });
    const counts = Object.fromEntries(allBuiltinBuckets.map((b) => [b.key, b.count])) as Record<string, number>;
    const nonEmpty = allBuiltinBuckets.filter((b) => b.count > 0);
    const activeCat = libraryCategory === "custom" ? "all" : libraryCategory;
    const visible = activeCat === "all" ? nonEmpty : nonEmpty.filter((b) => b.key === activeCat);

    return {
      totalCustomCount: totalCustom,
      customPrefabs: customs,
      builtinCounts: counts,
      filteredBuiltinCount: builtins.length,
      visibleBuiltinBuckets: visible,
    };
  }, [prefabs, queryLower, libraryCategory, locale]);

  const effectiveProjectCollapsed = !isSearching && projectCollapsed;
  const effectiveBuiltinCollapsed = !isSearching && builtinCollapsed;
  const activeBuiltinCategory = libraryCategory === "custom" ? "all" : libraryCategory;

  const renderPrefabCard = (prefab: Prefab, opts: { isCustom: boolean; bucketLabel?: string }) => {
    const kind = getNodeKindSpec(prefab.primitive);
    const localizedPrefab = localizePrefab(prefab, locale);
    const nodeClass = resolveNodeClass(prefab.primitive, prefab.defaults);
    const localizedKindLabel = localizeNodeClass(nodeClass, locale);
    const isPackAsset = isPackAssetPrefab(prefab);
    const isChamberAsset = !isPackAsset && isChamberAssetPrefab(prefab);
    const isVariantAsset = Boolean(prefab.extendsPrefabId);
    const badgeColor = isPackAsset
      ? "var(--amber, #B45309)"
      : isChamberAsset
        ? "var(--violet, #4338CA)"
        : kind.color;
    const canEdit = opts.isCustom && Boolean(onOpenInFactory);
    const showEdit = canEdit && hoveredPrefabId === prefab.id;

    return (
      <div
        key={prefab.id}
        style={{ position: "relative" }}
        onMouseEnter={() => { if (canEdit) setHoveredPrefabId(prefab.id); }}
        onMouseLeave={() => { if (hoveredPrefabId === prefab.id) setHoveredPrefabId(null); }}
      >
        <div
          role="button"
          tabIndex={0}
          draggable
          data-testid="flow-node-library-item"
          data-prefab-id={prefab.id}
          data-asset-kind={isPackAsset ? "pack" : isChamberAsset ? "chamber" : "node"}
          onDragStart={(event) => {
            startPrefabDrag(event, prefab);
          }}
          onClick={() => void addPrefab(prefab)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              void addPrefab(prefab);
            }
          }}
          style={{
            textAlign: "left",
            display: "grid",
            gap: 2,
            padding: canEdit ? "7px 28px 7px 9px" : "7px 9px",
            background: PAPER,
            border: `1px solid ${LINE}`,
            borderRadius: 9,
            color: INK,
            cursor: "grab",
          }}
        >
          <span style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
            <span
              style={{
                width: 20,
                height: 20,
                borderRadius: 6,
                display: "grid",
                placeItems: "center",
                fontSize: 9,
                fontWeight: 700,
                color: `color-mix(in srgb, ${badgeColor} 40%, var(--text-1, #17171A))`,
                background: `color-mix(in srgb, ${badgeColor} 15%, var(--surface-1))`,
                border: `1px solid color-mix(in srgb, ${badgeColor} 36%, var(--border, #E4DEC9))`,
                flex: "none",
              }}
            >
              {prefab.icon === "globe" ? (
                <IconGlobe size={12} />
              ) : prefab.icon === "monitor" ? (
                <IconMonitor size={12} />
              ) : (
                <ElementIcon
                  icon={prefab.icon}
                  nodeClass={isChamberAsset ? "chamber" : nodeClass}
                  assetKind={isPackAsset ? "pack" : isChamberAsset ? "chamber" : "node"}
                  size={12}
                />
              )}
            </span>
            <b style={{ fontSize: 11.5, color: INK, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {localizedPrefab.name}
            </b>
            {isPackAsset && (
              <span
                data-testid="palette-badge-pack"
                title={pickLocale(
                  locale,
                  `多节点模板包（${prefab.pack?.nodes.length ?? 0} 个节点）`,
                  `Multi-node template pack (${prefab.pack?.nodes.length ?? 0} nodes)`,
                )}
                style={{
                  flex: "none",
                  fontSize: 8.5,
                  fontWeight: 700,
                  padding: "1px 5px",
                  borderRadius: 999,
                  color: "color-mix(in srgb, var(--amber, #D97706) 36%, var(--text-1, #17171A))",
                  background: "color-mix(in srgb, var(--amber, #F59E0B) 16%, var(--surface-1))",
                  border: "1px solid color-mix(in srgb, var(--amber, #F59E0B) 44%, var(--border, #E4DEC9))",
                }}
              >
                {pickLocale(locale, "节点包", "Pack")}
              </span>
            )}
            {isChamberAsset && (
              <span
                data-testid="palette-badge-chamber"
                title={pickLocale(locale, "内联子流程（同步跟随预制件）", "Inline Subflow (linked to Prefab)")}
                style={{
                  flex: "none",
                  fontSize: 8.5,
                  fontWeight: 700,
                  padding: "1px 5px",
                  borderRadius: 999,
                  color: "color-mix(in srgb, var(--violet, #6366F1) 38%, var(--text-1, #17171A))",
                  background: "color-mix(in srgb, var(--violet, #6366F1) 16%, var(--surface-1))",
                  border: "1px solid color-mix(in srgb, var(--violet, #6366F1) 44%, var(--border, #E4DEC9))",
                }}
              >
                {pickLocale(locale, "子流程", "Subflow")}
              </span>
            )}
            {isVariantAsset && (
              <span
                data-testid="palette-badge-variant"
                title={pickLocale(locale, `继承自 ${prefab.extendsPrefabId}`, `Extends ${prefab.extendsPrefabId}`)}
                style={{
                  flex: "none",
                  fontSize: 8.5,
                  fontWeight: 700,
                  padding: "1px 5px",
                  borderRadius: 999,
                  color: "color-mix(in srgb, var(--blue, #3B82F6) 38%, var(--text-1, #17171A))",
                  background: "color-mix(in srgb, var(--blue, #3B82F6) 16%, var(--surface-1))",
                  border: "1px solid color-mix(in srgb, var(--blue, #3B82F6) 44%, var(--border, #E4DEC9))",
                }}
              >
                {pickLocale(locale, "变体", "Variant")}
              </span>
            )}
            {!isPackAsset && !isChamberAsset && opts.bucketLabel && localizedKindLabel !== opts.bucketLabel && !opts.bucketLabel.includes(localizedKindLabel) && (
              <span style={{ marginLeft: "auto", fontSize: 8.5, color: MUTED, flex: "none" }}>{localizedKindLabel}</span>
            )}
          </span>
          <span style={{ fontSize: 9.5, color: MUTED, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {localizedPrefab.description}
          </span>
        </div>
        {canEdit && (
          <button
            type="button"
            data-testid={`node-library-edit-${prefab.id}`}
            aria-label={pickLocale(locale, `在预制件工厂中编辑「${localizedPrefab.name}」`, `Edit "${localizedPrefab.name}" in Prefab Factory`)}
            title={pickLocale(locale, "在预制件工厂中编辑", "Edit in Prefab Factory")}
            onClick={(event) => {
              event.stopPropagation();
              setLibraryOpen(false);
              onOpenInFactory?.(prefab.id);
            }}
            onFocus={() => setHoveredPrefabId(prefab.id)}
            onBlur={() => setHoveredPrefabId((cur) => (cur === prefab.id ? null : cur))}
            style={{
              position: "absolute",
              top: 7,
              right: 6,
              width: 20,
              height: 20,
              borderRadius: 6,
              border: `1px solid ${LINE}`,
              background: SURFACE,
              color: MUTED,
              display: "grid",
              placeItems: "center",
              cursor: "pointer",
              opacity: showEdit ? 1 : 0,
              pointerEvents: showEdit ? "auto" : "none",
              transition: "opacity 120ms ease",
            }}
          >
            <UiIcon name="edit" size={11} />
          </button>
        )}
      </div>
    );
  };

  return (
    <>
      {/* 节点库浮层：项目预制件 + 内置预制件双树镜像 */}
      {libraryOpen && (
        <div
          data-testid="flow-node-library"
          style={{
            position: "absolute",
            left: 16,
            bottom: 64,
            width: 332,
            maxHeight: "64%",
            display: "flex",
            flexDirection: "column",
            background: SURFACE,
            border: "1px solid var(--border-strong, #E4DEC9)",
            borderRadius: 14,
            boxShadow: "var(--node-shadow-hover, 0 18px 42px rgba(48,38,16,.18))",
            color: INK,
            zIndex: 20,
            overflow: "hidden",
          }}
        >
          <header style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 10px", borderBottom: `1px solid ${LINE}`, background: PAPER, color: INK }}>
            <strong style={{ fontSize: 12, color: INK }}>{pickLocale(locale, "节点库", "Node Library")}</strong>
            <span style={{ fontSize: 9, color: MUTED, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {pickLocale(locale, "点击或拖入画布", "Click or drag to canvas")}
            </span>
            <div style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 4, flex: "none" }}>
              {onOpenInFactory && (
                <button
                  type="button"
                  data-testid="node-library-open-factory-btn"
                  title={pickLocale(locale, "打开预制件工厂", "Open Prefab Factory")}
                  onClick={() => {
                    setLibraryOpen(false);
                    onOpenInFactory("");
                  }}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 3,
                    padding: "2px 7px",
                    borderRadius: 999,
                    border: `1px solid ${LINE}`,
                    background: SURFACE,
                    color: INK,
                    fontSize: 10,
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  <span>{pickLocale(locale, "工厂", "Factory")}</span>
                  <UiIcon name="external-link" size={10} />
                </button>
              )}
              <button
                type="button"
                className="btn tiny ghost"
                style={{ border: "none", color: INK }}
                onClick={() => setLibraryOpen(false)}
                aria-label={pickLocale(locale, "关闭节点库", "Close node library")}
              >
                <IconClose size={12} />
              </button>
            </div>
          </header>

          <div style={{ padding: "7px 9px", borderBottom: `1px solid ${LINE}` }}>
            <SearchInput
              autoFocus
              value={libraryQuery}
              onChange={setLibraryQuery}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  setLibraryOpen(false);
                }
              }}
              placeholder={pickLocale(locale, "搜索节点名称 / 用途…", "Search node name / purpose…")}
              testId="flow-node-library-search"
              clearTestId="flow-node-library-search-clear"
            />
          </div>

          <div style={{ overflow: "auto", padding: 8, display: "grid", gap: 10 }}>
            {/* 顶树：项目预制件 */}
            <section data-testid="node-library-project-prefabs" style={{ display: "grid", gap: 6 }}>
              <button
                type="button"
                data-testid="node-library-project-toggle"
                aria-expanded={!effectiveProjectCollapsed}
                onClick={() => setProjectCollapsed((v) => !v)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  width: "100%",
                  padding: "4px 7px",
                  borderRadius: 7,
                  border: `1px solid ${LINE}`,
                  background: PAPER,
                  color: INK,
                  fontSize: 10.5,
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <UiIcon name={effectiveProjectCollapsed ? "chevron-right" : "chevron-down"} size={10} />
                  {pickLocale(locale, "项目预制件", "Project Prefabs")}
                </span>
                <span style={{ fontSize: 10, color: MUTED, fontVariantNumeric: "tabular-nums" }}>
                  {customPrefabs.length}
                </span>
              </button>

              {!effectiveProjectCollapsed && (
                totalCustomCount === 0 ? (
                  <p style={{ margin: "0 4px", fontSize: 10, color: MUTED }}>
                    {pickLocale(locale, "暂无 · 在工厂保存后可跨产线复用", "None yet · Save in Factory to reuse")}
                  </p>
                ) : customPrefabs.length === 0 ? (
                  <p style={{ margin: "0 4px", fontSize: 10, color: MUTED }}>
                    {pickLocale(locale, "没有匹配的项目预制件。", "No matching project prefabs.")}
                  </p>
                ) : (
                  <div style={{ display: "grid", gap: 5 }}>
                    {customPrefabs.map((prefab) => renderPrefabCard(prefab, { isCustom: true }))}
                  </div>
                )
              )}
            </section>

            {/* 底树：内置预制件（功能分类芯片 + 分组） */}
            <section data-testid="node-library-builtin-prefabs" style={{ display: "grid", gap: 6 }}>
              <button
                type="button"
                data-testid="node-library-builtin-toggle"
                aria-expanded={!effectiveBuiltinCollapsed}
                onClick={() => setBuiltinCollapsed((v) => !v)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  width: "100%",
                  padding: "4px 7px",
                  borderRadius: 7,
                  border: `1px solid ${LINE}`,
                  background: PAPER,
                  color: INK,
                  fontSize: 10.5,
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <UiIcon name={effectiveBuiltinCollapsed ? "chevron-right" : "chevron-down"} size={10} />
                  {pickLocale(locale, "内置预制件", "Built-in Prefabs")}
                </span>
                <span style={{ fontSize: 10, color: MUTED, fontVariantNumeric: "tabular-nums" }}>
                  {filteredBuiltinCount}
                </span>
              </button>

              {!effectiveBuiltinCollapsed && (
                <>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                    {([{ key: "all" as const }, ...PALETTE_GROUPS.filter((g) => g.key !== "custom")] as const).map((group) => {
                      const active = activeBuiltinCategory === group.key;
                      const count =
                        group.key === "all" ? filteredBuiltinCount : (builtinCounts[group.key] ?? 0);
                      return (
                        <button
                          key={group.key}
                          type="button"
                          data-testid="palette-category-chip"
                          data-group-key={group.key}
                          aria-pressed={active}
                          onClick={() => setLibraryCategory(group.key)}
                          style={{
                            border: `1px solid ${active ? "var(--theme-accent, #EAB308)" : LINE}`,
                            background: active
                              ? "color-mix(in srgb, var(--theme-accent, #EAB308) 18%, var(--surface-1))"
                              : SURFACE,
                            color: active ? INK : MUTED,
                            borderRadius: 999,
                            padding: "2px 8px",
                            fontSize: 9.5,
                            fontWeight: active ? 700 : 500,
                            cursor: "pointer",
                          }}
                        >
                          {group.key === "all" ? pickLocale(locale, "全部", "All") : localizePaletteGroup(group.key, locale)}
                          {count > 0 ? ` ${count}` : ""}
                        </button>
                      );
                    })}
                  </div>

                  {visibleBuiltinBuckets.length === 0 ? (
                    <p style={{ margin: "2px 4px", fontSize: 10.5, color: MUTED }}>
                      {pickLocale(locale, "没有匹配的内置预制件。", "No matching built-in prefabs.")}
                    </p>
                  ) : (
                    visibleBuiltinBuckets.map((bucket) => {
                      const bucketLabel = bucket.label;
                      const bucketDesc =
                        locale === "en-US"
                          ? (PALETTE_GROUP_DESC_EN[bucket.key] ?? bucket.description)
                          : bucket.description;
                      return (
                        <div key={bucket.key} data-testid={`palette-group-${bucket.key}`} style={{ display: "grid", gap: 5 }}>
                          <div style={{ display: "flex", alignItems: "baseline", gap: 6, padding: "0 2px" }}>
                            <span style={{ fontSize: 9.5, fontWeight: 700, letterSpacing: ".06em", color: MUTED }}>
                              {bucketLabel}
                            </span>
                            <span style={{ fontSize: 8.5, color: MUTED }}>{bucketDesc}</span>
                            <span style={{ marginLeft: "auto", fontSize: 8.5, color: MUTED }}>{bucket.count}</span>
                          </div>
                          {bucket.prefabs.map((prefab) =>
                            renderPrefabCard(prefab, { isCustom: false, bucketLabel }),
                          )}
                        </div>
                      );
                    })
                  )}
                </>
              )}
            </section>
          </div>
        </div>
      )}

      {/* 同画布快速运行 */}
      {quickRunOpen && (
        <form
          data-testid="quick-run-popover"
          onSubmit={(event) => {
            event.preventDefault();
            void submitQuickRun();
          }}
          style={{
            position: "absolute",
            left: "50%",
            bottom: 64,
            transform: "translateX(-50%)",
            width: "min(420px, calc(100% - 28px))",
            display: "grid",
            gap: 8,
            padding: 12,
            background: SURFACE,
            border: `1px solid ${LINE}`,
            borderRadius: 14,
            boxShadow: "var(--node-shadow-hover, 0 20px 46px rgba(48,38,16,.20))",
            color: INK,
            zIndex: 24,
          }}
        >
          <header style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span className="eyebrow">{pickLocale(locale, "定制启动", "Custom Launch")}</span>
            <span className="subtle" style={{ fontSize: 10 }}>{topology.name || pickLocale(locale, "当前流程", "Current Graph")}</span>
            <button type="button" className="btn tiny ghost" style={{ marginLeft: "auto", border: "none" }} onClick={() => setQuickRunOpen(false)} aria-label={pickLocale(locale, "关闭定制启动", "Close custom launch")}>
              <IconClose size={12} />
            </button>
          </header>
          <label className="field compact">
            <span>{pickLocale(locale, "任务目标（可选，留空沿用流程默认目标）", "Goal (optional; defaults to graph goal)")}</span>
            <textarea
              rows={3}
              autoFocus
              value={quickRunGoal}
              onChange={(event) => setQuickRunGoal(event.target.value)}
              placeholder={pickLocale(locale, "留空则按当前流程默认目标运行；也可输入本次定制任务说明", "Leave blank to run with the graph's default goal, or specify a custom task")}
              style={{ width: "100%", border: `1px solid ${LINE}`, borderRadius: 8, padding: "7px 8px", fontSize: 11, background: PAPER, color: INK }}
            />
          </label>
          <label className="field compact">
            <span>{pickLocale(locale, "费用上限（美元，可选）", "Budget Cap (USD, optional)")}</span>
            <input
              type="number"
              min={0}
              step="0.1"
              value={quickRunBudget}
              onChange={(event) => setQuickRunBudget(event.target.value)}
              placeholder={pickLocale(locale, "留空使用默认上限", "Leave blank for default cap")}
              style={{ width: "100%", border: `1px solid ${LINE}`, borderRadius: 8, padding: "7px 8px", fontSize: 11, background: PAPER, color: INK }}
            />
          </label>
          <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
            <button type="button" className="btn small ghost" onClick={() => setQuickRunOpen(false)}>
              {pickLocale(locale, "取消", "Cancel")}
            </button>
            <button type="submit" className="btn small primary" disabled={quickRunBusy}>
              {quickRunBusy ? pickLocale(locale, "启动中…", "Starting…") : pickLocale(locale, "立即运行", "Run Now")}
            </button>
          </div>
        </form>
      )}
    </>
  );
}
