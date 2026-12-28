import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactElement } from "react";
import type { Prefab } from "../../types.ts";
import { pickLocale } from "../../lib/i18n.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { SearchInput } from "../../components/SearchInput.tsx";
import { ElementIcon, UiIcon } from "../../components/icons.tsx";
import { resolveNodeClass } from "../../lib/node-kind-registry.ts";
import {
  buildCategoryBuckets,
  type PrefabCategoryFilter,
  type PrefabCategoryView,
} from "../../lib/prefab-category-view.ts";
import { resolveAssetKind } from "../../lib/prefab-factory-logic.ts";
import type { PrefabFactoryCtx } from "./usePrefabFactoryCanvas.tsx";
import {
  FACTORY_DND_MIME,
  type LibraryFilter,
  getLocalizedAssetKindMeta,
  getLocalizedPrefabName,
} from "./factory-helpers.ts";

export function createCatalogRenderers(ctx: PrefabFactoryCtx) {
  const {
    locale,
    server,
    interactionStore,
    filter,
    setFilter,
    searchQuery,
    setSearchQuery,
    categoryFilter,
    setCategoryFilter,
    collapsedCategoryGroups,
    setCollapsedCategoryGroups,
    myPrefabsCollapsed,
    setMyPrefabsCollapsed,
    builtinsCollapsed,
    setBuiltinsCollapsed,
    draft,
    isBuiltin,
    isSavedOnServer,
    assetKind,
    nodeClass,
    myPrefabs,
    builtinPrefabs,
    categoryChips,
    instanceCountByPrefabId,
    selectPrefabFromLibrary,
    handleAddNodeToChamber,
    handleAddNodeToPack,
  } = ctx;

  const renderCategoryBadges = (cat: PrefabCategoryView, opts?: { showClass?: boolean }) => (
    <>
      <span
        className="pf-cat-badge"
        style={{ "--pf-cat-color": cat.color } as CSSProperties}
        data-testid="pf-category-badge"
        data-category={cat.groupKey}
        aria-label={pickLocale(locale, `分类：${cat.groupLabel}`, `Category: ${cat.groupLabel}`)}
        title={pickLocale(locale, `分类：${cat.groupLabel}`, `Category: ${cat.groupLabel}`)}
      >
        <span className="pf-cat-dot" aria-hidden="true" />
        {cat.groupLabel}
      </span>
      {(opts?.showClass ?? true) && cat.showClassBadge && (
        <span
          className="pf-class-badge"
          style={{ "--pf-cat-color": cat.classColor } as CSSProperties}
          data-testid="pf-class-badge"
          aria-label={pickLocale(locale, `节点类型：${cat.classLabel}`, `Node type: ${cat.classLabel}`)}
          title={pickLocale(locale, `节点类型：${cat.classLabel}`, `Node type: ${cat.classLabel}`)}
        >
          {cat.classShortTag}
        </span>
      )}
    </>
  );

  const toggleCategoryGroup = (id: string) =>
    setCollapsedCategoryGroups((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  /** 把一个区块的预制件按功能分类分组渲染；搜索中自动展开所有分组，避免命中项被折叠藏住。 */
  const renderCategorizedItems = (list: Prefab[], section: "mine" | "builtin") => {
    const buckets = buildCategoryBuckets(list, locale, { nameOf: (p) => getLocalizedPrefabName(p, locale) });
    const searching = searchQuery.trim().length > 0;
    return buckets.map((bucket) => {
      const groupId = `${section}:${bucket.key}`;
      const collapsed = !searching && collapsedCategoryGroups.has(groupId);
      return (
        <div
          key={groupId}
          className="pf-cat-group"
          style={{ "--pf-cat-color": bucket.color } as CSSProperties}
          data-testid={`pf-cat-group-${section}-${bucket.key}`}
        >
          <button
            type="button"
            className="pf-cat-group-head"
            aria-expanded={!collapsed}
            title={bucket.description}
            data-testid={`pf-cat-group-toggle-${section}-${bucket.key}`}
            onClick={() => toggleCategoryGroup(groupId)}
          >
            <span className="pf-cat-group-title">
              <UiIcon name={collapsed ? "chevron-right" : "chevron-down"} size={9} />
              <span className="pf-cat-dot" aria-hidden="true" />
              {bucket.label}
            </span>
            <span className="pf-lib-count">{bucket.count}</span>
          </button>
          <div
            className="pf-cat-collapse-wrap"
            data-open={!collapsed}
            aria-hidden={collapsed || undefined}
          >
            <div className="pf-lib-group-items">{bucket.prefabs.map(renderLibraryItem)}</div>
          </div>
        </div>
      );
    });
  };

  // ── 左侧单个资产条目渲染（支持拖拽与悬停 + 快速放入预制室 / 节点包画布） ──
  const renderLibraryItem = (p: Prefab) => {
    const pKind = resolveAssetKind(p);
    const meta = getLocalizedAssetKindMeta(pKind, locale);
    const isSelected = draft.id === p.id;
    const usage = instanceCountByPrefabId[p.id] ?? 0;
    const displayName = getLocalizedPrefabName(p, locale);
    const parentPrefab = p.extendsPrefabId ? server.prefabs[p.extendsPrefabId] : undefined;
    const parentName = p.extendsPrefabId
      ? parentPrefab
        ? getLocalizedPrefabName(parentPrefab, locale)
        : p.extendsPrefabId
      : null;

    const canInsertToSubCanvas =
      (assetKind === "chamber" && pKind === "node") ||
      (assetKind === "pack" && pKind !== "pack");
    const canDrag = canInsertToSubCanvas || (assetKind === "node" && pKind === "node");

    // 严格限制行内元信息最多 2 枚简洁徽章：优先形态(chamber/pack) -> 画布引用数 -> 版本号
    const inlineBadges: ReactElement[] = [];
    if (pKind !== "node") {
      inlineBadges.push(
        <span key="kind" className={`pf-kind-badge kind-${pKind}`}>
          {pKind === "chamber" ? pickLocale(locale, "子流程", "Subflow") : meta.shortLabel}
        </span>,
      );
    }
    if (usage > 0 && inlineBadges.length < 2) {
      inlineBadges.push(
        <span
          key="usage"
          className="pf-usage-badge"
          title={pickLocale(locale, `画布引用 ${usage} 处`, `${usage} on canvas`)}
        >
          {usage}
        </span>,
      );
    }
    if (!p.builtin && inlineBadges.length < 2) {
      inlineBadges.push(
        <span key="ver" className="pf-ver-tag">
          v{p.version}
        </span>,
      );
    }

    const handleQuickInsert = () => {
      if (assetKind === "chamber") {
        handleAddNodeToChamber(p);
        interactionStore.notify(
          pickLocale(locale, `已放入「${displayName}」到子流程画布`, `Added "${displayName}" to Subflow`),
          "success",
        );
      } else if (assetKind === "pack") {
        handleAddNodeToPack(p);
        interactionStore.notify(
          pickLocale(locale, `已将「${displayName}」加入节点包`, `Added "${displayName}" to Node Pack`),
          "success",
        );
      }
    };

    const handleRowKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectPrefabFromLibrary(p);
      }
    };

    return (
      <div
        key={p.id}
        role="button"
        tabIndex={0}
        draggable={canDrag}
        onDragStart={(e) => {
          if (!canDrag) return;
          e.dataTransfer.setData(FACTORY_DND_MIME, p.id);
          e.dataTransfer.effectAllowed = "copy";
        }}
        className={`pf-asset-item is-compact${isSelected ? " is-selected" : ""}${canInsertToSubCanvas ? " is-draggable" : ""}`}
        data-testid={`pf-asset-item-${p.id}`}
        onClick={() => selectPrefabFromLibrary(p)}
        onKeyDown={handleRowKeyDown}
        title={
          canInsertToSubCanvas
            ? pickLocale(
                locale,
                `点击查看，或拖入 / 点 + 快速放入${assetKind === "chamber" ? "子流程" : "节点包"}画布`,
                `Click to inspect, or drag / click + to insert into the ${assetKind === "chamber" ? "subflow" : "pack"} canvas`,
              )
            : parentName
              ? `${displayName} · ${pickLocale(locale, `基于「${parentName}」`, `Based on "${parentName}"`)}`
              : displayName
        }
      >
        <div className="pf-asset-item-head">
          {canInsertToSubCanvas && (
            <span className="pf-drag-grip" aria-hidden="true">
              <UiIcon name="grip" size={11} />
            </span>
          )}
          <span className="pf-asset-icon">
            <ElementIcon
              icon={p.icon}
              nodeClass={resolveNodeClass(p.primitive, p.defaults)}
              assetKind={pKind}
              size={15}
            />
          </span>
          <strong className="pf-asset-name">{displayName}</strong>
          {inlineBadges.length > 0 && <span className="pf-asset-inline-meta">{inlineBadges}</span>}
          {canInsertToSubCanvas && (
            <button
              type="button"
              className="pf-icon-btn pf-asset-quick-add"
              style={{ width: 20, height: 20 }}
              data-testid={`pf-quick-insert-${p.id}`}
              title={pickLocale(
                locale,
                `快速放入${assetKind === "chamber" ? "子流程" : "节点包"}画布`,
                `Insert into ${assetKind === "chamber" ? "Subflow" : "Pack"} canvas`,
              )}
              aria-label={pickLocale(
                locale,
                `放入「${displayName}」到${assetKind === "chamber" ? "子流程" : "节点包"}画布`,
                `Insert "${displayName}" into ${assetKind === "chamber" ? "Subflow" : "Pack"}`,
              )}
              onClick={(e) => {
                e.stopPropagation();
                handleQuickInsert();
              }}
            >
              <UiIcon name="plus" size={11} />
            </button>
          )}
        </div>
      </div>
    );
  };

  // ── 统一左栏：搜索 + 筛选 + 统一折叠眉栏（项目预制件 / 内置预制件） ──
  const renderLibraryPane = () => {
    const myTotalCount = myPrefabs.length + (!isSavedOnServer && !isBuiltin ? 1 : 0);
    return (
      <aside className="pf-library" data-testid="pf-library">
        <div className="pf-search-box">
          <SearchInput
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder={pickLocale(locale, "搜索预制件…", "Search prefabs…")}
            testId="pf-search-input"
          />
        </div>

        <div className="pf-filter-dropdowns" data-testid="pf-filter-dropdowns">
          <CalciteSelect
            compact
            data-testid="pf-filter-select"
            ariaLabel={pickLocale(locale, "按形态筛选", "Filter by kind")}
            value={filter}
            options={[
              { value: "all", label: pickLocale(locale, "全部形态", "All Kinds") },
              { value: "node", label: pickLocale(locale, "单节点", "Node") },
              { value: "chamber", label: pickLocale(locale, "子流程", "Subflow") },
              { value: "pack", label: pickLocale(locale, "节点包", "Pack") },
            ]}
            onValueChange={(v) => setFilter(v as LibraryFilter)}
          />
          <CalciteSelect
            compact
            data-testid="pf-category-select"
            ariaLabel={pickLocale(locale, "按分类筛选", "Filter by category")}
            value={categoryFilter}
            options={categoryChips.map((chip) => ({
              value: chip.id,
              label: chip.id === "all" ? pickLocale(locale, "全部分类", "All Categories") : chip.label,
              hint: String(chip.count),
              icon: chip.color
                ? <span className="pf-cat-dot" style={{ "--pf-cat-color": chip.color } as CSSProperties} aria-hidden="true" />
                : undefined,
            }))}
            onValueChange={(v) => setCategoryFilter(v as PrefabCategoryFilter)}
          />
        </div>

        <div className="pf-asset-list">
          {/* 区块 1：项目预制件 */}
          <div className="pf-lib-section" data-testid="pf-my-prefabs-section">
            <button
              type="button"
              className="pf-lib-collapse-btn"
              data-testid="pf-my-collapse-btn"
              aria-expanded={!myPrefabsCollapsed}
              onClick={() => setMyPrefabsCollapsed((v) => !v)}
            >
              <span>
                <UiIcon name={myPrefabsCollapsed ? "chevron-right" : "chevron-down"} size={10} /> {pickLocale(locale, "项目预制件", "Project Prefabs")}
              </span>
              <span className="pf-lib-count">{myTotalCount}</span>
            </button>

            <div
              className="pf-cat-collapse-wrap"
              data-open={!myPrefabsCollapsed}
              aria-hidden={myPrefabsCollapsed || undefined}
            >
              <div className="pf-lib-group-items">
                {!isSavedOnServer && !isBuiltin && (
                  <div className="pf-asset-item is-compact is-selected is-unsaved" data-testid="pf-unsaved-draft-item">
                    <div className="pf-asset-item-head">
                      <span className="pf-asset-icon">
                        <ElementIcon icon={draft.icon} nodeClass={nodeClass} assetKind={assetKind} size={15} />
                      </span>
                      <strong className="pf-asset-name">{draft.name || pickLocale(locale, "未命名草稿", "Untitled Draft")}</strong>
                      <span className="pf-ver-tag">{pickLocale(locale, "未保存", "Draft")}</span>
                    </div>
                  </div>
                )}

                {renderCategorizedItems(myPrefabs, "mine")}

                {myPrefabs.length === 0 && (isSavedOnServer || isBuiltin) && (
                  <div className="pf-empty-hint" data-testid="pf-my-prefabs-empty">
                    {pickLocale(locale, "暂无项目预制件", "No project prefabs yet")}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 区块 2：内置预制件 */}
          <div className="pf-lib-section" data-testid="pf-builtin-prefabs-section">
            <button
              type="button"
              className="pf-lib-collapse-btn"
              data-testid="pf-builtin-collapse-btn"
              aria-expanded={!builtinsCollapsed}
              onClick={() => setBuiltinsCollapsed((v) => !v)}
            >
              <span>
                <UiIcon name={builtinsCollapsed ? "chevron-right" : "chevron-down"} size={10} /> {pickLocale(locale, "内置预制件", "Built-in Prefabs")}
              </span>
              <span className="pf-lib-count">{builtinPrefabs.length}</span>
            </button>

            <div
              className="pf-cat-collapse-wrap"
              data-open={!builtinsCollapsed}
              aria-hidden={builtinsCollapsed || undefined}
            >
              <div className="pf-lib-group-items">
                {renderCategorizedItems(builtinPrefabs, "builtin")}
                {builtinPrefabs.length === 0 && (
                  <div className="pf-empty-hint">
                    {pickLocale(locale, "无匹配的内置预制件", "No matching built-in prefabs")}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </aside>
    );
  };

  return { renderCategoryBadges, toggleCategoryGroup, renderCategorizedItems, renderLibraryItem, renderLibraryPane };
}
