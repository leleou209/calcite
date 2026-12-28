/** 知识图书馆，总览与馆藏共享同一份文档、专著和项目入口。 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "../styles/05-features/knowledge-library.css";
import "../styles/05-features/vault-workspace.css";
import type { DaemonTransport } from "../api/transport.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { CALCITE_DKH_SUBTAB_EVENT, normalizeDataKnowledgeSubtab, readPersistedDataKnowledgeSubtab, writePersistedDataKnowledgeSubtab } from "../lib/workbench-tab-persistence.ts";
import { IconPlus, UiIcon } from "./icons.tsx";
import {
  LiquidSegmentedControl,
  NumberTicker,
  ShimmerSkeleton,
  StatusBadge,
} from "../ui-kit/index.ts";
import type {
  KnowledgeBookFullView,
  KnowledgeBookMetaView,
} from "./KnowledgeLibraryPage.tsx";
import {
  VaultWorkspacePage,
  fetchVaultTree,
  type VaultFileMetaView,
  type VaultFormat,
  type VaultSelectionTarget,
  type VaultTreeView,
} from "./VaultWorkspacePage.tsx";

import {
  DataKnowledgeFavoritesSection,
  DataKnowledgeMainGrid,
  type DataKnowledgeFavorite,
  type RankedItem,
} from "../features/knowledge/DataKnowledgePanels.tsx";
export type { DataKnowledgeFavorite };

export type DataKnowledgeSubtab = "overview" | "vault" | "library" | "tables";

export interface DataKnowledgeHubProps {
  transport: DaemonTransport;
  initialSubtab?: DataKnowledgeSubtab;
  onClose?: () => void;
  onNotify?: (message: string, tone?: "info" | "success" | "warn" | "error") => void;
}

interface CollabTableSummaryView {
  id: string;
  name: string;
  description?: string;
  columnCount: number;
  rowCount: number;
  updatedAt: number;
}

interface VaultStatsView {
  rootDir: string;
  totalFiles: number;
  totalHits: number;
  formatCounts: Record<VaultFormat, number>;
  topAccessed: VaultFileMetaView[];
  recentActivity: Array<{
    id: string;
    action: string;
    path: string;
    title: string;
    format: VaultFormat;
    by?: string;
    at: number;
    revision: number;
    note?: string;
  }>;
}

const FAVORITES_STORAGE_KEY = "calcite.dataKnowledge.favorites.v1";

function loadFavorites(): DataKnowledgeFavorite[] {
  try {
    const raw = localStorage.getItem(FAVORITES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as DataKnowledgeFavorite[]) : [];
  } catch (err) {
    console.debug("[data-knowledge-hub] read favorites failed:", err);
    return [];
  }
}

function saveFavorites(list: DataKnowledgeFavorite[]): void {
  try {
    localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(list));
  } catch (err) {
    console.debug("[data-knowledge-hub] persist favorites failed:", err);
  }
}

export function DataKnowledgeHub(props: DataKnowledgeHubProps) {
  const [locale] = useLocale();
  const isZh = locale === "zh-CN";
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const resolvedInitialSubtab = normalizeDataKnowledgeSubtab(props.initialSubtab) ?? readPersistedDataKnowledgeSubtab() ?? "overview";
  const [activeSubtab, setActiveSubtab] = useState<DataKnowledgeSubtab>(resolvedInitialSubtab);
  const [vaultSelection, setVaultSelection] = useState<VaultSelectionTarget | null>(() => {
    if (resolvedInitialSubtab === "tables") return { kind: "table" };
    if (resolvedInitialSubtab === "library") return { kind: "playbook", bookId: "" };
    return null;
  });
  const prevInitialSubtabRef = useRef<DataKnowledgeSubtab | undefined>(props.initialSubtab);
  const selectSubtab = useCallback((next: DataKnowledgeSubtab): void => {
    prevInitialSubtabRef.current = next;
    setActiveSubtab(next);
    writePersistedDataKnowledgeSubtab(next);
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(CALCITE_DKH_SUBTAB_EVENT, { detail: { subtab: next } }));
  }, []);
  const [vaultSessionKey, setVaultSessionKey] = useState(0);
  const [newVaultFileNonce, setNewVaultFileNonce] = useState(0);

  const [loading, setLoading] = useState(true);
  const [vaultTree, setVaultTree] = useState<VaultTreeView | null>(null);
  const [vaultStats, setVaultStats] = useState<VaultStatsView | null>(null);
  const [books, setBooks] = useState<KnowledgeBookMetaView[]>([]);
  const [fullBooks, setFullBooks] = useState<KnowledgeBookFullView[]>([]);
  const [tables, setTables] = useState<CollabTableSummaryView[]>([]);
  const [favorites, setFavorites] = useState<DataKnowledgeFavorite[]>(() => loadFavorites());
  const [rankFilter, setRankFilter] = useState<"all" | "md" | "csv" | "txt" | "kv" | "ops" | "table">("all");
  const [unifiedQuery, setUnifiedQuery] = useState("");

  const starredSet = useMemo(() => new Set(favorites.map((f) => f.id)), [favorites]);

  const toggleFavorite = useCallback((item: Omit<DataKnowledgeFavorite, "starredAt">) => {
    setFavorites((prev) => {
      const exists = prev.some((f) => f.id === item.id);
      const next = exists
        ? prev.filter((f) => f.id !== item.id)
        : [{ ...item, starredAt: Date.now() }, ...prev];
      saveFavorites(next);
      return next;
    });
  }, []);

  const loadOverviewData = useCallback(async () => {
    setLoading(true);
    try {
      const [vTree, vStats, catRes, tablesRes] = await Promise.all([
        fetchVaultTree(props.transport, {}).catch(() => null),
        props.transport.rpc<VaultStatsView>("vault.stats", { limit: 20 }).catch(() => null),
        props.transport.rpc<{ books: KnowledgeBookMetaView[] }>("knowledge.catalog", {}).catch(() => ({ books: [] })),
        props.transport
          .rpc<{ tables?: CollabTableSummaryView[] } | CollabTableSummaryView[]>("collab_table.list", {})
          .catch(() => ({ tables: [] })),
      ]);
      setVaultTree(vTree);
      setVaultStats(vStats);
      const bookList = Array.isArray(catRes?.books) ? catRes.books : [];
      const tableList = Array.isArray(tablesRes)
        ? tablesRes
        : Array.isArray(tablesRes?.tables)
          ? tablesRes.tables
          : [];
      setBooks(bookList);
      setTables(tableList);

      const loaded = await Promise.all(
        bookList.slice(0, 12).map((b) =>
          props.transport
            .rpc<{ book: KnowledgeBookFullView }>("knowledge.get_book", { bookId: b.bookId })
            .then((r) => r?.book ?? null)
            .catch(() => null),
        ),
      );
      setFullBooks(loaded.filter((b): b is KnowledgeBookFullView => Boolean(b)));
    } finally {
      setLoading(false);
    }
  }, [props.transport]);

  const didInitOverviewRef = useRef(false);
  useEffect(() => {
    if (!didInitOverviewRef.current || activeSubtab === "overview") {
      didInitOverviewRef.current = true;
      void loadOverviewData();
    }
  }, [activeSubtab, loadOverviewData]);

  useEffect(() => {
    const nextSub = normalizeDataKnowledgeSubtab(props.initialSubtab);
    if (!nextSub || nextSub === prevInitialSubtabRef.current) return;
    prevInitialSubtabRef.current = nextSub;
    writePersistedDataKnowledgeSubtab(nextSub);
    if (nextSub === "overview") {
      setActiveSubtab("overview");
    } else if (nextSub === "library") {
      setNewVaultFileNonce(0);
      setVaultSelection({ kind: "playbook", bookId: books[0]?.bookId ?? "" });
      setActiveSubtab("library");
    } else if (nextSub === "tables") {
      setNewVaultFileNonce(0);
      setVaultSelection({ kind: "table", tableId: tables[0]?.id });
      setActiveSubtab("tables");
    } else {
      setNewVaultFileNonce(0);
      setVaultSelection(null);
      setVaultSessionKey((k) => k + 1);
      setActiveSubtab("vault");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.initialSubtab]);

  const allItems = useMemo<RankedItem[]>(() => {
    const items: RankedItem[] = [];
    for (const vf of vaultTree?.files ?? []) {
      items.push({
        favId: `vault:${vf.path}`,
        kind: "vault",
        vaultPath: vf.path,
        vaultFormat: vf.format,
        title: vf.title,
        bookTitle: vf.folder || L("全局仓库根目录", "Vault Root"),
        hits: vf.hits,
        revision: vf.revision,
        updatedAt: vf.updatedAt,
        updatedBy: vf.updatedBy,
        backlinkCount: vf.backlinkCount,
      });
    }
    for (const book of fullBooks) {
      for (const a of book.anchors) {
        const total = a.stats.successes + a.stats.failures;
        items.push({
          favId: `entry:${book.bookId}:anchor:${a.key}`,
          kind: "anchor",
          title: a.title,
          bookId: book.bookId,
          bookTitle: book.title,
          appProcess: book.appProcess,
          entryKey: a.key,
          hits: a.stats.hits,
          successRate: total > 0 ? Math.round((a.stats.successes / total) * 100) : undefined,
          avgDurationMs: a.stats.avgDurationMs,
          health: a.health,
          revision: a.revision,
          updatedAt: a.updatedAt,
          updatedBy: a.updatedBy,
        });
      }
      for (const r of book.recipes) {
        const total = r.stats.successes + r.stats.failures;
        items.push({
          favId: `entry:${book.bookId}:recipe:${r.key}`,
          kind: "recipe",
          title: r.title,
          bookId: book.bookId,
          bookTitle: book.title,
          appProcess: book.appProcess,
          entryKey: r.key,
          hits: r.stats.hits,
          successRate: total > 0 ? Math.round((r.stats.successes / total) * 100) : undefined,
          avgDurationMs: r.stats.avgDurationMs,
          health: r.health,
          revision: r.revision,
          updatedAt: r.updatedAt,
          updatedBy: r.updatedBy,
        });
      }
      for (const ru of book.rules) {
        items.push({
          favId: `entry:${book.bookId}:rule:${ru.key}`,
          kind: "rule",
          title: ru.title,
          bookId: book.bookId,
          bookTitle: book.title,
          appProcess: book.appProcess,
          entryKey: ru.key,
          hits: ru.stats.hits,
          health: ru.health,
          revision: ru.revision,
          updatedAt: ru.updatedAt,
          updatedBy: ru.updatedBy,
        });
      }
    }
    for (const tb of tables) {
      items.push({
        favId: `table:${tb.id}`,
        kind: "table",
        title: tb.name,
        tableId: tb.id,
        hits: tb.rowCount,
        rowCount: tb.rowCount,
        updatedAt: tb.updatedAt,
      });
    }
    return items;
  }, [vaultTree, fullBooks, tables, L]);

  const kpi = useMemo(() => {
    const vaultFiles = vaultTree?.totalFiles ?? 0;
    const coreCount = (vaultTree?.files ?? []).filter((f) => f.tier === "core").length;
    const fc = vaultTree?.formatCounts ?? { md: 0, csv: 0, txt: 0, kv: 0 };
    const vaultHits = vaultStats?.totalHits ?? 0;
    const kbHits = books.reduce((s, b) => s + b.totalHits, 0);
    const totalRows = tables.reduce((s, t) => s + (t.rowCount ?? 0), 0);
    const verifiedCount = allItems.filter((i) => i.health === "verified").length;
    const alertItems = allItems.filter((i) => i.health === "flaky" || i.health === "stale");
    return {
      vaultFiles,
      coreCount,
      formatCounts: fc,
      bookCount: books.length,
      tableCount: tables.length,
      totalAssets: vaultFiles + books.length + tables.length,
      totalHits: vaultHits + kbHits,
      totalRows,
      verifiedCount,
      alertItems,
    };
  }, [vaultTree, vaultStats, books, tables, allItems]);

  const topRanked = useMemo(() => {
    const q = unifiedQuery.trim().toLowerCase();
    return allItems
      .filter((item) => {
        if (rankFilter === "all") return true;
        if (rankFilter === "md" || rankFilter === "csv" || rankFilter === "txt" || rankFilter === "kv") {
          return item.kind === "vault" && item.vaultFormat === rankFilter;
        }
        if (rankFilter === "ops") return item.kind === "anchor" || item.kind === "recipe" || item.kind === "rule";
        return item.kind === "table";
      })
      .filter(
        (item) =>
          !q ||
          item.title.toLowerCase().includes(q) ||
          (item.vaultPath ?? "").toLowerCase().includes(q) ||
          (item.bookTitle ?? "").toLowerCase().includes(q) ||
          (item.appProcess ?? "").toLowerCase().includes(q) ||
          (item.entryKey ?? "").toLowerCase().includes(q),
      )
      .sort((a, b) => b.hits - a.hits || b.updatedAt - a.updatedAt)
      .slice(0, 10);
  }, [allItems, rankFilter, unifiedQuery]);

  const maxHits = useMemo(() => Math.max(1, ...topRanked.map((x) => x.hits)), [topRanked]);

  const recentFeed = useMemo(() => {
    return allItems
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 7);
  }, [allItems]);

  const openVaultBrowse = (): void => {
    setNewVaultFileNonce(0);
    setVaultSelection(null);
    setVaultSessionKey((k) => k + 1);
    selectSubtab("vault");
  };

  const openTargetInVault = (target: VaultSelectionTarget): void => {
    setNewVaultFileNonce(0);
    setVaultSelection(target);
    selectSubtab(
      target.kind === "playbook" ? "library" : target.kind === "table" ? "tables" : "vault",
    );
  };

  const openItemTarget = (item: RankedItem): void => {
    if (item.kind === "vault" && item.vaultPath) {
      openTargetInVault({ kind: "global", path: item.vaultPath });
      return;
    }
    if (item.kind === "table") {
      openTargetInVault({ kind: "table", tableId: item.tableId });
      return;
    }
    if (item.bookId) {
      const layer = item.kind === "anchor" ? "anchors" : item.kind === "recipe" ? "recipes" : "rules";
      openTargetInVault({ kind: "playbook", bookId: item.bookId, layer });
    }
  };

  const openFavoriteTarget = (fav: DataKnowledgeFavorite): void => {
    if (fav.kind === "vault" && fav.vaultPath) {
      openTargetInVault({ kind: "global", path: fav.vaultPath });
      return;
    }
    if (fav.kind === "table") {
      openTargetInVault({ kind: "table", tableId: fav.tableId });
      return;
    }
    if (fav.bookId) {
      openTargetInVault({ kind: "playbook", bookId: fav.bookId, layer: fav.entryLayer });
    } else {
      openVaultBrowse();
    }
  };

  return (
    <div className="dkh-root" data-testid="data-knowledge-hub">
      <header className="dkh-topbar page-head hub-page-head">
        <div className="dkh-brand hub-head-top">
          <strong><UiIcon name="book-open" size={15} /> {L("知识图书馆", "Knowledge library")}</strong>
        </div>
        <div className="hub-head-bar">
        <LiquidSegmentedControl<DataKnowledgeSubtab>
          kind="tabs"
          variant="tray"
          size="sm"
          className="dkh-subtabs-seg"
          aria-label={L("图书馆视图", "Library views")}
          value={activeSubtab}
          onChange={(next) => {
            if (next === "overview") selectSubtab("overview");
            else if (next === "vault") openVaultBrowse();
            else if (next === "library") openTargetInVault({ kind: "playbook", bookId: books[0]?.bookId ?? "" });
            else openTargetInVault({ kind: "table", tableId: tables[0]?.id });
          }}
          options={[
            { value: "overview", label: L("概览", "Overview"), icon: <UiIcon name="compass" size={13} />, testId: "dkh-tab-overview" },
            { value: "vault", label: L("文件柜", "Vault"), icon: <UiIcon name="folder" size={13} />, count: vaultTree ? kpi.vaultFiles : undefined, testId: "dkh-tab-vault" },
            { value: "library", label: L("知识库", "Knowledge"), icon: <UiIcon name="book-open" size={13} />, count: books.length > 0 ? kpi.bookCount : undefined, testId: "dkh-tab-library" },
            { value: "tables", label: L("协作表", "Tables"), icon: <UiIcon name="database" size={13} />, count: tables.length > 0 ? kpi.tableCount : undefined, testId: "dkh-tab-tables" },
          ]}
        />

        <div className="dkh-top-actions">
          {activeSubtab === "overview" && (
            <button
              type="button"
              className="btn small primary"
              data-testid="dkh-quick-new-vault"
              onClick={() => {
                setVaultSelection(null);
                setVaultSessionKey((k) => k + 1);
                selectSubtab("vault");
                setNewVaultFileNonce((n) => n + 1);
              }}
            >
              <IconPlus size={12} /> {L("新建记忆文件", "New File")}
            </button>
          )}
        </div>
        </div>
      </header>

      {/* 视图 1：总览 */}
      {activeSubtab === "overview" && (
        <div className="dkh-overview ui-pane-enter" data-testid="dkh-overview-panel">
          <div className="dkh-overview-inner">
            <div className="dkh-hero-bar">
              <div>
                <div className="eyebrow">{L("全局文档 · 知识专著 · 项目资料", "Documents · Guides · Project")}</div>
                <h1>{L("知识与记忆总览", "Knowledge & memory")}</h1>
              </div>
              <div className="dkh-hero-search">
                <input
                  type="text"
                  className="kb-search-input"
                  data-testid="dkh-unified-search"
                  value={unifiedQuery}
                  onChange={(e) => setUnifiedQuery(e.target.value)}
                  placeholder={L("搜索全局记忆（MD/CSV/TXT/KV）、控制说明或项目热表…", "Search vault, control guides, or tables…")}
                />
                <button type="button" className="btn small" onClick={() => void loadOverviewData()}>
                  <UiIcon name="refresh" size={12} /> {L("刷新", "Refresh")}
                </button>
              </div>
            </div>

            {/* 4 张实时指标 KPI 卡片 */}
            <section
              className="dkh-kpi-grid"
              data-testid="dkh-kpi-grid"
              aria-busy={loading && !vaultTree && books.length === 0 && tables.length === 0 ? true : undefined}
            >
              <div className="dkh-kpi-card" data-testid="dkh-kpi-favorites">
                <div className="dkh-kpi-label">{L("个人收藏栏", "Starred Favorites")}</div>
                <div className="dkh-kpi-value">
                  <NumberTicker value={favorites.length} format={{ maximumFractionDigits: 0 }} animateOnMount />
                </div>
                <div className="dkh-kpi-sub">
                  {L(`核心置顶 ${kpi.coreCount} 份 · 一键直达高频资产`, `${kpi.coreCount} core pinned · quick jump`)}
                </div>
              </div>

              <button
                type="button"
                className="dkh-kpi-card is-clickable"
                data-testid="dkh-kpi-vault"
                onClick={openVaultBrowse}
              >
                <div className="dkh-kpi-label">{L("馆藏文件", "Documents")}</div>
                <div className="dkh-kpi-value">
                  {loading && !vaultTree ? (
                    <ShimmerSkeleton width={96} height={24} radius={6} />
                  ) : (
                    <>
                      <NumberTicker value={kpi.vaultFiles} format={{ maximumFractionDigits: 0 }} animateOnMount />{" "}
                      <small>{L("份文件", "files")}</small>
                    </>
                  )}
                </div>
                <div className="dkh-kpi-sub">
                  {vaultTree?.cabinets?.length ?? 0} {L("个文件柜", "cabinets")} · {kpi.formatCounts.md} MD · {kpi.formatCounts.csv} CSV · {kpi.formatCounts.txt} TXT · {kpi.formatCounts.kv} KV
                </div>
              </button>

              <button
                type="button"
                className="dkh-kpi-card is-clickable"
                data-testid="dkh-kpi-tables"
                onClick={() => openTargetInVault({ kind: "table", tableId: tables[0]?.id })}
              >
                <div className="dkh-kpi-label">{L("操作知识与项目热表", "Guides & project tables")}</div>
                <div className="dkh-kpi-value">
                  {loading && !vaultTree && books.length === 0 && tables.length === 0 ? (
                    <ShimmerSkeleton width={132} height={24} radius={6} />
                  ) : (
                    <>
                      <NumberTicker value={kpi.bookCount} format={{ maximumFractionDigits: 0 }} animateOnMount />{" "}
                      <small>{L("份控制", "ctrl")}</small> ·{" "}
                      <NumberTicker value={kpi.tableCount} format={{ maximumFractionDigits: 0 }} animateOnMount />{" "}
                      <small>{L("张表", "tables")}</small>
                    </>
                  )}
                </div>
                <div className="dkh-kpi-sub">
                  {L(`项目热表共 ${kpi.totalRows} 行 · 支持一键沉淀至全局`, `${kpi.totalRows} live rows · 1-click promote`)}
                </div>
              </button>

              <div className="dkh-kpi-card" data-testid="dkh-kpi-health">
                <div className="dkh-kpi-label">{L("累计调用与健康度", "Usage Hits & Health")}</div>
                <div className="dkh-kpi-value">
                  {loading && !vaultStats && books.length === 0 ? (
                    <ShimmerSkeleton width={108} height={24} radius={6} />
                  ) : (
                    <>
                      <NumberTicker value={kpi.totalHits} format={{ maximumFractionDigits: 0 }} animateOnMount />{" "}
                      <small>{L("次调用", "hits")}</small>
                    </>
                  )}
                </div>
                <div className="dkh-kpi-sub">
                  {kpi.verifiedCount} {L("已验证", "verified")} ·{" "}
                  {kpi.alertItems.length > 0 ? (
                    <StatusBadge tone="warning" dot size="sm" className="dkh-alert-text">
                      {kpi.alertItems.length} {L("项待校准", "need attention")}
                    </StatusBadge>
                  ) : (
                    <StatusBadge tone="success" dot size="sm">
                      {L("全库健康", "all healthy")}
                    </StatusBadge>
                  )}
                </div>
              </div>
            </section>

            {/* 健康巡检条 */}
            <section
              className={`dkh-health-strip ${kpi.alertItems.length > 0 ? "has-alerts" : "is-clean"}`}
              data-testid="dkh-health-strip"
            >
              {kpi.alertItems.length === 0 ? (
                <>
                  <StatusBadge tone="success" dot size="sm">
                    {L("健康", "Healthy")}
                  </StatusBadge>
                  <span>
                    {L(
                      "当前未发现待校准的知识条目。可从馆藏按产线或类别查找文件柜。",
                      "No knowledge entries flagged for review. Browse cabinets by pipeline or category.",
                    )}
                  </span>
                </>
              ) : (
                <div className="dkh-health-alerts">
                  <StatusBadge tone="warning" dot size="sm">
                    {L("待校准", "Review")}
                  </StatusBadge>
                  <strong>
                    {L(
                      `检测到 ${kpi.alertItems.length} 项待校准/波动条目：`,
                      `${kpi.alertItems.length} flaky/stale item(s) detected:`,
                    )}
                  </strong>
                  <div className="dkh-health-chips">
                    {kpi.alertItems.slice(0, 4).map((item) => (
                      <button
                        key={item.favId}
                        type="button"
                        className="dkh-alert-chip"
                        onClick={() => openItemTarget(item)}
                      >
                        {item.bookTitle} · {item.title}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </section>

            <DataKnowledgeFavoritesSection
              L={L}
              isZh={isZh}
              favorites={favorites}
              openFavoriteTarget={openFavoriteTarget}
              toggleFavorite={toggleFavorite}
            />

            <DataKnowledgeMainGrid
              L={L}
              isZh={isZh}
              loading={loading}
              rankFilter={rankFilter}
              setRankFilter={setRankFilter}
              topRanked={topRanked}
              maxHits={maxHits}
              starredSet={starredSet}
              recentFeed={recentFeed}
              vaultFiles={vaultTree?.files ?? []}
              openItemTarget={openItemTarget}
              toggleFavorite={toggleFavorite}
              onOpenVault={openVaultBrowse}
              openTargetInVault={openTargetInVault}
            />
          </div>
        </div>
      )}

      {/* 文件柜 / 知识库 / 协作表共享 VaultWorkspacePage，按 activeSubtab 切换焦点。 */}
      {activeSubtab !== "overview" && (
        <div className="dkh-subpane ui-pane-enter" data-testid="dkh-vault-subpane">
          <VaultWorkspacePage
            key={vaultSessionKey}
            transport={props.transport}
            initialSelection={vaultSelection}
            hideSidebar={activeSubtab === "library" || activeSubtab === "tables"}
            newFileNonce={newVaultFileNonce}
            starredIds={starredSet}
            onToggleFavorite={toggleFavorite}
            onVaultChanged={() => void loadOverviewData()}
            onNotify={props.onNotify}
          />
        </div>
      )}
    </div>
  );
}
