/**
 * 数据与知识中心总览子面板与共享工具（迁自 DataKnowledgeHub.tsx，U09 内部拆分）。
 */
import type { VaultFileMetaView, VaultFormat, VaultSelectionTarget } from "../../components/VaultWorkspacePage.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { ShimmerSkeleton, StatusBadge, type StatusBadgeTone } from "../../ui-kit/index.ts";
import { formatRelTime } from "./vault/vault-types.ts";

const KNOWN_TITLES_EN: Readonly<Record<string, string>> = Object.freeze({
  "项目环境说明": "Project Environment",
  "项目错题本": "Project Mistake Book",
  "项目协同与产物跟踪表": "Project Collaboration & Artifact Tracker",
  "项目协同数据表": "Project Collab Tables",
});

const KNOWN_AUTHORS_EN: Readonly<Record<string, string>> = Object.freeze({
  "工作台用户": "Workbench User",
  "系统": "System",
});

const COLLAB_COL_EN: Readonly<Record<string, string>> = Object.freeze({
  "事项": "Task",
  "事项 / 资产名称": "Item / Asset",
  "任务": "Task",
  "标题": "Title",
  "名称": "Name",
  "状态": "Status",
  "负责人": "Owner",
  "负责人 / Agent": "Owner / Agent",
  "关联产物": "Linked Artifact",
  "关联产物 / 路径": "Artifact / Path",
  "产物": "Artifact",
  "批注": "Notes",
  "协同批注": "Notes",
  "备注": "Notes",
  "优先级": "Priority",
  "标签": "Tags",
  "更新时间": "Updated",
});

const COLLAB_STATUS_EN: Readonly<Record<string, string>> = Object.freeze({
  "待办": "To Do",
  "进行中": "In Progress",
  "已完成": "Done",
  "完成": "Done",
  "阻塞": "Blocked",
  "待审": "In Review",
  "待验收": "In Review",
  "需返工": "Needs Rework",
  "已取消": "Cancelled",
  "高": "High",
  "中": "Medium",
  "低": "Low",
});

const COLLAB_SEED_CELL_EN: Readonly<Record<string, string>> = Object.freeze({
  "初始化工作区与核心任务拆解": "Initialize workspace and core task breakdown",
  "主控 Agent": "Lead Agent",
  "可直接在此行补充需求或验收结论，人类与监督 Agent 共享可见。":
    "Add requirements or acceptance notes here; shared between humans and supervising agents.",
});

export function localizeKnowledgeTitle(title: string, isZh: boolean): string {
  if (isZh) return title;
  const trimmed = title.trim();
  if (KNOWN_TITLES_EN[trimmed]) return KNOWN_TITLES_EN[trimmed]!;
  const parenMatch = /^(.+?)\s*[(（]([^)）]+)[)）]$/.exec(trimmed);
  if (parenMatch) {
    const base = parenMatch[1]!.trim();
    const suffix = parenMatch[2]!.trim();
    if (KNOWN_TITLES_EN[base]) {
      return `${KNOWN_TITLES_EN[base]} (${suffix})`;
    }
  }
  const dotMatch = /^(.+?)\s*·\s*(.+)$/.exec(trimmed);
  if (dotMatch) {
    const base = dotMatch[1]!.trim();
    const rest = dotMatch[2]!.trim();
    if (KNOWN_TITLES_EN[base]) {
      return `${KNOWN_TITLES_EN[base]} · ${rest}`;
    }
  }
  return title;
}

export function localizeKnowledgeAuthor(author: string, isZh: boolean): string {
  if (isZh) return author;
  return KNOWN_AUTHORS_EN[author] ?? author;
}

export function localizeCollabColumnName(name: string, isZh: boolean): string {
  if (isZh) return name;
  return COLLAB_COL_EN[name] ?? name;
}

export function localizeCollabStatusLabel(status: string, isZh: boolean): string {
  if (isZh) return status;
  return COLLAB_STATUS_EN[status] ?? status;
}

export function localizeCollabSeedCell(value: string, isZh: boolean): string {
  if (isZh) return value;
  return COLLAB_SEED_CELL_EN[value] ?? value;
}

export interface DataKnowledgeFavorite {
  id: string;
  kind: "vault" | "book" | "anchor" | "recipe" | "rule" | "table";
  title: string;
  subtitle?: string;
  vaultPath?: string;
  vaultFormat?: VaultFormat;
  bookId?: string;
  entryLayer?: "anchors" | "recipes" | "rules";
  tableId?: string;
  starredAt: number;
}

export interface RankedItem {
  favId: string;
  kind: "vault" | "anchor" | "recipe" | "rule" | "table";
  vaultPath?: string;
  vaultFormat?: VaultFormat;
  title: string;
  bookId?: string;
  bookTitle?: string;
  appProcess?: string;
  entryKey?: string;
  tableId?: string;
  hits: number;
  successRate?: number;
  avgDurationMs?: number;
  health?: "verified" | "active" | "flaky" | "stale";
  revision?: number;
  updatedAt: number;
  updatedBy?: string;
  rowCount?: number;
  backlinkCount?: number;
}

export function kindBadgeLabel(kind: RankedItem["kind"] | "book", isZh: boolean, vaultFormat?: VaultFormat): string {
  if (kind === "vault") return vaultFormat ? vaultFormat.toUpperCase() : isZh ? "仓库" : "Vault";
  switch (kind) {
    case "book":
      return isZh ? "控制说明" : "Control";
    case "anchor":
      return isZh ? "L1 锚点" : "L1 Anchor";
    case "recipe":
      return isZh ? "L2 配方" : "L2 Recipe";
    case "rule":
      return isZh ? "L3 经验" : "L3 Rule";
    case "table":
      return isZh ? "项目热表" : "Table";
  }
}

function healthBadgeTone(health: NonNullable<RankedItem["health"]>): StatusBadgeTone {
  switch (health) {
    case "verified":
      return "success";
    case "active":
      return "info";
    case "flaky":
      return "warning";
    case "stale":
      return "danger";
  }
}

function healthBadgeLabel(health: NonNullable<RankedItem["health"]>, isZh: boolean): string {
  switch (health) {
    case "verified":
      return isZh ? "已验证" : "Verified";
    case "active":
      return isZh ? "活跃" : "Active";
    case "flaky":
      return isZh ? "波动" : "Flaky";
    case "stale":
      return isZh ? "过期" : "Stale";
  }
}

export function DataKnowledgeFavoritesSection({
  L,
  isZh,
  favorites,
  openFavoriteTarget,
  toggleFavorite,
}: {
  L: (zh: string, en: string) => string;
  isZh: boolean;
  favorites: DataKnowledgeFavorite[];
  openFavoriteTarget: (fav: DataKnowledgeFavorite) => void;
  toggleFavorite: (item: Omit<DataKnowledgeFavorite, "starredAt">) => void;
}) {
  return (
    <section className="dkh-panel" data-testid="dkh-favorites-section">
      <div className="dkh-panel-head">
        <div>
          <h3>{L("个人收藏栏", "Pinned Favorites")}</h3>
          <span>{L("点亮任意仓库文件、控制说明或项目热表的星标即可钉在此处", "Star any vault file, control guide, or table to pin it here")}</span>
        </div>
        <StatusBadge className="dkh-count-badge" tone="neutral" count={favorites.length} max={999} />
      </div>
      {favorites.length === 0 ? (
        <div className="dkh-empty-inline">
          {L("暂无收藏项。在下方高频排行或仓库中点击星标即可收藏。", "No favorites yet. Click the star icon on any item below to pin it.")}
        </div>
      ) : (
        <div className="dkh-fav-grid">
          {favorites.map((fav) => (
            <div key={fav.id} className="dkh-fav-card" data-testid={`dkh-fav-card-${fav.id}`}>
              <button type="button" className="dkh-fav-main" onClick={() => openFavoriteTarget(fav)}>
                <span className={`dkh-kind-pill is-${fav.kind === "vault" ? (fav.vaultFormat ?? "md") : fav.kind}`}>
                  {kindBadgeLabel(fav.kind, isZh, fav.vaultFormat)}
                </span>
                <strong>{localizeKnowledgeTitle(fav.title, isZh)}</strong>
                {fav.subtitle && <span className="dkh-fav-sub">{fav.subtitle}</span>}
              </button>
              <button
                type="button"
                className="dkh-star-btn is-starred"
                title={L("取消收藏", "Remove favorite")}
                onClick={() => toggleFavorite(fav)}
              >
                <UiIcon name="star" size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function DataKnowledgeMainGrid({
  L,
  isZh,
  loading,
  rankFilter,
  setRankFilter,
  topRanked,
  maxHits,
  starredSet,
  recentFeed,
  vaultFiles,
  openItemTarget,
  toggleFavorite,
  onOpenVault,
  openTargetInVault,
}: {
  L: (zh: string, en: string) => string;
  isZh: boolean;
  loading: boolean;
  rankFilter: "all" | "md" | "csv" | "txt" | "kv" | "ops" | "table";
  setRankFilter: (f: "all" | "md" | "csv" | "txt" | "kv" | "ops" | "table") => void;
  topRanked: RankedItem[];
  maxHits: number;
  starredSet: Set<string>;
  recentFeed: RankedItem[];
  vaultFiles: VaultFileMetaView[];
  openItemTarget: (item: RankedItem) => void;
  toggleFavorite: (item: Omit<DataKnowledgeFavorite, "starredAt">) => void;
  onOpenVault: () => void;
  openTargetInVault: (target: VaultSelectionTarget) => void;
}) {
  return (
    <div className="dkh-main-grid">
      <section className="dkh-panel" data-testid="dkh-top-ranked-panel">
        <div className="dkh-panel-head">
          <div>
            <h3>{L("最近高频调用排行 Top N", "Most Frequently Used (Top N)")}</h3>
            <span>{L("跨 MD / CSV / TXT / KV / 控制说明 / 项目热表按真实调用排序，点击直达仓库", "Ranked by real invocation hits across Vault, Controls & Tables")}</span>
          </div>
          <div className="kb-domain-pills">
            {(
              [
                { id: "all", label: L("全部", "All") },
                { id: "md", label: "MD" },
                { id: "csv", label: "CSV" },
                { id: "txt", label: "TXT" },
                { id: "kv", label: "KV" },
                { id: "ops", label: L("控制", "Ctrl") },
                { id: "table", label: L("热表", "Tables") },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                className={`kb-domain-pill ${rankFilter === f.id ? "active" : ""}`}
                onClick={() => setRankFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        {loading && topRanked.length === 0 ? (
          <div
            className="dkh-rank-list"
            aria-busy="true"
            aria-label={L("正在统计调用数据…", "Loading usage rankings…")}
          >
            {[0, 1, 2, 3].map((rowIdx) => (
              <div key={rowIdx} className="dkh-rank-row">
                <ShimmerSkeleton width={22} height={22} radius={7} />
                <div style={{ flex: 1, display: "grid", gap: 6, minWidth: 0 }}>
                  <ShimmerSkeleton width={rowIdx % 2 === 0 ? "58%" : "44%"} height={14} radius={5} />
                  <ShimmerSkeleton width={rowIdx % 2 === 0 ? "82%" : "68%"} height={6} radius={3} />
                </div>
                <ShimmerSkeleton width={52} height={14} radius={5} />
              </div>
            ))}
          </div>
        ) : topRanked.length === 0 ? (
          <div className="dkh-empty-inline">
            {L("暂无调用记录。进入「仓库」创建文件或让 AI 读写沉淀后将自动累计排行。", "No items yet. Create Vault files or run agents to populate rankings.")}
          </div>
        ) : (
          <div className="dkh-rank-list">
            {topRanked.map((item, idx) => {
              const pct = Math.max(8, Math.round((item.hits / maxHits) * 100));
              const starred = starredSet.has(item.favId);
              return (
                <div key={item.favId} className="dkh-rank-row" data-testid={`dkh-rank-row-${idx + 1}`}>
                  <span className={`dkh-rank-num ${idx < 3 ? "is-top" : ""}`}>{idx + 1}</span>
                  <button type="button" className="dkh-rank-body" onClick={() => openItemTarget(item)}>
                    <div className="dkh-rank-title-line">
                      <span className={`dkh-kind-pill is-${item.kind === "vault" ? (item.vaultFormat ?? "md") : item.kind}`}>
                        {kindBadgeLabel(item.kind, isZh, item.vaultFormat)}
                      </span>
                      <strong>{localizeKnowledgeTitle(item.title, isZh)}</strong>
                      {item.vaultPath && <span className="dkh-rank-source mono">{item.vaultPath}</span>}
                      {!item.vaultPath && item.bookTitle && <span className="dkh-rank-source">{item.bookTitle}</span>}
                      {item.appProcess && <span className="kb-proc-pill mono">{item.appProcess}</span>}
                      {item.health && (
                        <StatusBadge
                          tone={healthBadgeTone(item.health)}
                          dot
                          size="sm"
                        >
                          {healthBadgeLabel(item.health, isZh)}
                        </StatusBadge>
                      )}
                    </div>
                    <div className="dkh-rank-bar-track">
                      <div className="dkh-rank-bar-fill" style={{ width: `${pct}%` }} />
                    </div>
                  </button>
                  <div className="dkh-rank-metrics">
                    <strong>
                      {item.kind === "table"
                        ? `${item.rowCount ?? 0} ${L("行", "rows")}`
                        : `${item.hits} ${L("次", "hits")}`}
                    </strong>
                    {item.backlinkCount !== undefined && item.backlinkCount > 0 && (
                      <span className="dkh-metric-sub">{item.backlinkCount} {L("反链", "links")}</span>
                    )}
                    {item.successRate !== undefined && (
                      <span className="dkh-metric-sub">{item.successRate}%</span>
                    )}
                  </div>
                  <button
                    type="button"
                    className={`dkh-star-btn ${starred ? "is-starred" : ""}`}
                    data-testid={`dkh-star-rank-${idx + 1}`}
                    title={starred ? L("取消收藏", "Unstar") : L("加入收藏栏", "Star to favorites")}
                    onClick={() =>
                      toggleFavorite({
                        id: item.favId,
                        kind: item.kind,
                        title: item.title,
                        subtitle: item.vaultPath ?? item.bookTitle ?? (item.kind === "table" ? L("项目热表", "Project Table") : undefined),
                        vaultPath: item.vaultPath,
                        vaultFormat: item.vaultFormat,
                        bookId: item.bookId,
                        entryLayer:
                          item.kind === "anchor" ? "anchors" : item.kind === "recipe" ? "recipes" : "rules",
                        tableId: item.tableId,
                      })
                    }
                  >
                    <UiIcon name="star" size={14} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <div className="dkh-side-stack">
        <section className="dkh-panel" data-testid="dkh-recent-feed-panel">
          <div className="dkh-panel-head">
            <div>
              <h3>{L("动态记录与校准时间线", "Dynamic Learning Feed")}</h3>
              <span>{L("AI 与人类免审批写入的最新记忆、方法与控制演进", "Latest auto-recorded memories, methods & controls")}</span>
            </div>
          </div>
          {loading && recentFeed.length === 0 ? (
            <div className="dkh-feed-list" aria-busy="true" aria-label={L("正在加载动态记录…", "Loading recent activity…")}>
              {[0, 1, 2].map((idx) => (
                <div key={idx} className="dkh-feed-row">
                  <ShimmerSkeleton width={idx % 2 === 0 ? "68%" : "52%"} height={14} radius={5} />
                  <ShimmerSkeleton width="44%" height={10} radius={4} />
                </div>
              ))}
            </div>
          ) : recentFeed.length === 0 ? (
            <div className="dkh-empty-inline">{L("暂无动态更新记录。", "No recent activity yet.")}</div>
          ) : (
            <div className="dkh-feed-list">
              {recentFeed.map((item) => (
                <button
                  key={`feed-${item.favId}`}
                  type="button"
                  className="dkh-feed-row"
                  onClick={() => openItemTarget(item)}
                >
                  <div className="dkh-feed-top">
                    <span className={`dkh-kind-pill is-${item.kind === "vault" ? (item.vaultFormat ?? "md") : item.kind}`}>
                      {kindBadgeLabel(item.kind, isZh, item.vaultFormat)}
                    </span>
                    <strong>{localizeKnowledgeTitle(item.title, isZh)}</strong>
                    {item.revision && <span className="kb-rev-tag">rev {item.revision}</span>}
                  </div>
                  <div className="dkh-feed-meta">
                    <span>{item.vaultPath ?? (item.bookTitle ? localizeKnowledgeTitle(item.bookTitle, isZh) : L("项目热表", "Project Table"))}</span>
                    {item.updatedBy && <span>· {localizeKnowledgeAuthor(item.updatedBy, isZh)}</span>}
                    <span className="dkh-feed-time">{formatRelTime(item.updatedAt, isZh)}</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="dkh-panel" data-testid="dkh-books-quick-panel">
          <div className="dkh-panel-head">
            <div>
              <h3>{L("仓库速览", "Vault Quick Access")}</h3>
              <span>{L("核心置顶与全局仓库文件一键直达", "Jump straight to core and global files")}</span>
            </div>
            <button type="button" className="btn small" onClick={onOpenVault}>
              {L("进入馆藏 →", "Open collection →")}
            </button>
          </div>
          {loading && vaultFiles.length === 0 ? (
            <div className="dkh-mini-book-list" aria-busy="true" aria-label={L("正在加载仓库速览…", "Loading vault quick access…")}>
              {[0, 1, 2].map((idx) => (
                <div key={idx} className="dkh-mini-book-row">
                  <div style={{ flex: 1, display: "grid", gap: 5, minWidth: 0, padding: "4px 0" }}>
                    <ShimmerSkeleton width={idx % 2 === 0 ? "60%" : "46%"} height={13} radius={5} />
                    <ShimmerSkeleton width="76%" height={10} radius={4} />
                  </div>
                </div>
              ))}
            </div>
          ) : vaultFiles.length === 0 ? (
            <div className="dkh-empty-inline">{L("仓库暂无文件，点右上角「+ 新建记忆文件」开始。", "No vault files yet.")}</div>
          ) : (
            <div className="dkh-mini-book-list">
              {vaultFiles.slice(0, 5).map((vf) => {
                const favId = `vault:${vf.path}`;
                const starred = starredSet.has(favId);
                return (
                  <div key={vf.path} className="dkh-mini-book-row">
                    <button
                      type="button"
                      className="dkh-mini-book-btn"
                      onClick={() => openTargetInVault({ kind: "global", path: vf.path })}
                    >
                      <strong>{localizeKnowledgeTitle(vf.title, isZh)}</strong>
                      <span>
                        {vf.tier === "core" ? `${L("核心", "CORE")} · ` : ""}
                        {vf.format.toUpperCase()} · {vf.path} · {vf.hits} {L("次调用", "hits")}
                      </span>
                    </button>
                    <button
                      type="button"
                      className={`dkh-star-btn ${starred ? "is-starred" : ""}`}
                      data-testid={`dkh-star-vault-${vf.path}`}
                      onClick={() =>
                        toggleFavorite({
                          id: favId,
                          kind: "vault",
                          title: vf.title,
                          subtitle: `${vf.format.toUpperCase()} · ${vf.path}`,
                          vaultPath: vf.path,
                          vaultFormat: vf.format,
                        })
                      }
                    >
                      <UiIcon name="star" size={14} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
