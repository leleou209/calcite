import { useMemo, useState, type CSSProperties } from "react";
import type { Prefab } from "../types.ts";
import { localizePaletteGroup, localizePrefab, pickLocale, type LocaleId } from "../lib/i18n.ts";
import {
  PREFAB_CATEGORY_KEYS,
  buildCategoryBuckets,
  originOfPrefab,
  type PrefabCategoryFilter,
} from "../lib/prefab-category-view.ts";
import { ElementIcon, UiIcon, resolveElementIconName } from "./icons.tsx";
import { startPrefabDrag } from "../units/canvas/interaction/prefab-drag-store.ts";

export interface SidebarNodesTreeProps {
  prefabs: readonly Prefab[];
  locale: LocaleId;
  onPlacePrefab: (prefabId: string) => void;
  onOpenFactoryTab: () => void;
  onOpenInFactory?: (prefabId: string) => void;
}

function isPackPrefab(prefab: Prefab): boolean {
  return prefab.assetKind === "pack" || Boolean(prefab.pack);
}

function isChamberPrefab(prefab: Prefab): boolean {
  return (
    prefab.assetKind === "chamber" ||
    (!prefab.builtin && prefab.defaults?.subgraph?.mode === "chamber")
  );
}

function matchesNodeSearch(prefab: Prefab, q: string, locale: LocaleId): boolean {
  if (!q) return true;
  const loc = localizePrefab(prefab, locale);
  const kindHints = [
    isPackPrefab(prefab) ? "节点包 pack" : "",
    isChamberPrefab(prefab) ? "子流程 subflow chamber" : "",
    prefab.extendsPrefabId ? "变体 variant" : "",
    ...(prefab.annotation?.tags ?? []),
    prefab.canonical?.nameEn ?? "",
  ].join(" ");
  return (
    prefab.id.toLowerCase().includes(q) ||
    prefab.name.toLowerCase().includes(q) ||
    loc.name.toLowerCase().includes(q) ||
    (loc.description ?? "").toLowerCase().includes(q) ||
    kindHints.toLowerCase().includes(q)
  );
}

/**
 * 左侧栏「节点」书签双树镜像（与预制件工厂 / 画布节点库 100% 同步）：
 * - 顶树：项目预制件（!p.builtin），始终置顶，附工厂跳转与悬停编辑入口；
 * - 底树：内置预制件（p.builtin），按 9 个功能分类分组（不再混入「我的自定义」第 10 芯片）。
 */
export function SidebarNodesTree({
  prefabs,
  locale,
  onPlacePrefab,
  onOpenFactoryTab,
  onOpenInFactory,
}: SidebarNodesTreeProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const [nodeQuery, setNodeQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<PrefabCategoryFilter>("all");
  const [projectCollapsed, setProjectCollapsed] = useState(false);
  const [builtinCollapsed, setBuiltinCollapsed] = useState(false);

  const activePrefabs = useMemo(
    () => prefabs.filter((p) => p.archived !== true),
    [prefabs],
  );

  const totalCustomCount = useMemo(
    () => activePrefabs.filter((p) => originOfPrefab(p) === "custom").length,
    [activePrefabs],
  );

  const queryLower = nodeQuery.trim().toLowerCase();
  const isSearching = queryLower.length > 0;

  const { customPrefabs, builtinCategoryCounts, visibleBuiltinBuckets, filteredBuiltinCount } = useMemo(() => {
    const matched = activePrefabs.filter((p) => matchesNodeSearch(p, queryLower, locale));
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
    const nonEmptyBuckets = allBuiltinBuckets.filter((b) => b.count > 0);
    const visible =
      categoryFilter === "all"
        ? nonEmptyBuckets
        : nonEmptyBuckets.filter((b) => b.key === categoryFilter);
    return {
      customPrefabs: customs,
      builtinCategoryCounts: counts,
      visibleBuiltinBuckets: visible,
      filteredBuiltinCount: builtins.length,
    };
  }, [activePrefabs, queryLower, categoryFilter, locale]);

  const effectiveProjectCollapsed = !isSearching && projectCollapsed;
  const effectiveBuiltinCollapsed = !isSearching && builtinCollapsed;

  const renderCard = (prefab: Prefab, isCustom: boolean) => {
    const loc = localizePrefab(prefab, locale);
    const pack = isPackPrefab(prefab);
    const chamber = !pack && isChamberPrefab(prefab);
    const variant = Boolean(prefab.extendsPrefabId);
    const canEdit = isCustom && Boolean(onOpenInFactory);

    return (
      <div
        key={prefab.id}
        className={`sidebar-node-card-wrap${canEdit ? " has-edit" : ""}`}
      >
        <button
          type="button"
          className="sidebar-node-card"
          data-testid={`sidebar-node-${prefab.id}`}
          draggable
          onDragStart={(e) => {
            startPrefabDrag(e, prefab);
          }}
          onClick={() => onPlacePrefab(prefab.id)}
          title={loc.description || loc.name}
        >
          <span className="sidebar-node-icon" aria-hidden="true">
            <ElementIcon name={resolveElementIconName(prefab.icon ?? prefab.primitive)} size={13} />
          </span>
          <span className="sidebar-node-name">{loc.name}</span>
          {isCustom && pack && (
            <span className="sidebar-node-kind-badge is-pack" data-testid="sidebar-badge-pack">
              {L("节点包", "Pack")}
            </span>
          )}
          {isCustom && chamber && (
            <span className="sidebar-node-kind-badge is-chamber" data-testid="sidebar-badge-chamber">
              {L("子流程", "Subflow")}
            </span>
          )}
          {isCustom && !pack && !chamber && variant && (
            <span className="sidebar-node-kind-badge is-variant" data-testid="sidebar-badge-variant">
              {L("变体", "Variant")}
            </span>
          )}
        </button>
        {canEdit && (
          <button
            type="button"
            className="sidebar-node-edit-btn"
            data-testid={`sidebar-node-edit-${prefab.id}`}
            aria-label={L(`在工厂中编辑「${loc.name}」`, `Edit "${loc.name}" in Factory`)}
            title={L("在预制件工厂中编辑", "Edit in Prefab Factory")}
            onClick={(e) => {
              e.stopPropagation();
              onOpenInFactory?.(prefab.id);
            }}
          >
            <UiIcon name="edit" size={11} />
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="left-pane-section sidebar-nodes-dual-tree" style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
      <input
        type="search"
        className="sidebar-node-search"
        data-testid="sidebar-node-search"
        value={nodeQuery}
        onChange={(e) => setNodeQuery(e.target.value)}
        placeholder={L("搜索节点（点击添加 / 拖入画布）…", "Search nodes (click or drag)…")}
      />

      {/* 顶树：项目预制件 */}
      <section className="sidebar-origin-section" data-testid="sidebar-project-prefabs-tree">
        <div className="sidebar-origin-head">
          <button
            type="button"
            className="sidebar-origin-toggle"
            data-testid="sidebar-project-prefabs-toggle"
            aria-expanded={!effectiveProjectCollapsed}
            onClick={() => setProjectCollapsed((v) => !v)}
          >
            <UiIcon name={effectiveProjectCollapsed ? "chevron-right" : "chevron-down"} size={10} />
            <span>
              {L("项目预制件", "Project Prefabs")} ({customPrefabs.length})
            </span>
          </button>
          <button
            type="button"
            className="sidebar-origin-factory-link"
            data-testid="sidebar-project-factory-link"
            title={L("在预制件工厂中新建或管理项目预制件", "Create or manage project prefabs in Prefab Factory")}
            onClick={onOpenFactoryTab}
          >
            <span>{L("工厂", "Factory")}</span>
            <UiIcon name="external-link" size={10} />
          </button>
        </div>

        {!effectiveProjectCollapsed && (
          totalCustomCount === 0 ? (
            <div className="sidebar-origin-empty" data-testid="sidebar-project-prefabs-empty">
              {L("暂无 · 在工厂保存后可跨产线复用", "None yet · Save in Factory to reuse")}
            </div>
          ) : customPrefabs.length === 0 ? (
            <div className="sidebar-origin-empty">
              {L("未找到匹配的项目预制件", "No matching project prefabs")}
            </div>
          ) : (
            <div className="sidebar-node-grid sidebar-node-grid-custom">
              {customPrefabs.map((prefab) => renderCard(prefab, true))}
            </div>
          )
        )}
      </section>

      {/* 底树：内置预制件（按功能分类） */}
      <section className="sidebar-origin-section" data-testid="sidebar-builtin-prefabs-tree">
        <div className="sidebar-origin-head">
          <button
            type="button"
            className="sidebar-origin-toggle"
            data-testid="sidebar-builtin-prefabs-toggle"
            aria-expanded={!effectiveBuiltinCollapsed}
            onClick={() => setBuiltinCollapsed((v) => !v)}
          >
            <UiIcon name={effectiveBuiltinCollapsed ? "chevron-right" : "chevron-down"} size={10} />
            <span>
              {L("内置预制件", "Built-in Prefabs")} ({filteredBuiltinCount})
            </span>
          </button>
        </div>

        {!effectiveBuiltinCollapsed && (
          <>
            <div className="sidebar-node-chips" data-testid="sidebar-builtin-category-chips">
              <button
                type="button"
                className={`sidebar-chip ${categoryFilter === "all" ? "active" : ""}`}
                onClick={() => setCategoryFilter("all")}
              >
                {L("全部", "All")}
              </button>
              {PREFAB_CATEGORY_KEYS.map((key) => (
                <button
                  key={key}
                  type="button"
                  className={`sidebar-chip ${categoryFilter === key ? "active" : ""}`}
                  data-group-key={key}
                  onClick={() => setCategoryFilter(key)}
                >
                  {localizePaletteGroup(key, locale)}
                  {(builtinCategoryCounts[key] ?? 0) > 0 && isSearching ? ` ${builtinCategoryCounts[key]}` : ""}
                </button>
              ))}
            </div>

            <div className="sidebar-node-groups">
              {visibleBuiltinBuckets.length === 0 ? (
                <div className="sidebar-empty-hint">{L("未找到匹配的内置预制件", "No matching built-in prefabs")}</div>
              ) : (
                visibleBuiltinBuckets.map((bucket) => (
                  <div key={bucket.key} className="sidebar-node-group" data-testid={`sidebar-builtin-group-${bucket.key}`}>
                    <div
                      className="sidebar-node-group-label"
                      style={{ "--sidebar-cat-color": bucket.color } as CSSProperties}
                    >
                      <span className="sidebar-node-group-title">
                        <span className="sidebar-cat-dot" aria-hidden="true" />
                        {bucket.label}
                      </span>
                      <span>{bucket.count}</span>
                    </div>
                    <div className="sidebar-node-grid">
                      {bucket.prefabs.map((prefab) => renderCard(prefab, false))}
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
