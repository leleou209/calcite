/**
 * U05/U03 studio graph gallery & prefab library pages.
 * Extracted from legacy `components/Pages.tsx` (Stage 4C).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { filterGalleryGraphs } from "../../api/transport.ts";
import { useConfirmDialog } from "../../components/ConfirmAction.tsx";
import { IconPlus } from "../../components/icons.tsx";
import { SearchInput } from "../../components/SearchInput.tsx";
import { localizeNodeClass, localizePrefab, pickLocale, t, useLocale } from "../../lib/i18n.ts";
import { getNodeClassSpec, resolveNodeClass } from "../../lib/node-kind-registry.ts";
import type { GraphSummary, Topology } from "../../types.ts";
import { localizePrefabCategory, type PageProps } from "../runs/run-labels.ts";
import {
  createAssistantLoopGraph,
  exportGraphBundleToFile,
  importGraphBundleFromFile,
} from "./graph-bundle-actions.ts";
import { ProjectStrip } from "./ProjectStripAndOnboarding.tsx";

export function StudioGallery(props: PageProps & { embedded?: boolean }) {
  const { server } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const confirmDialog = useConfirmDialog();
  const [query, setQuery] = useState("");
  const [assistantCreating, setAssistantCreating] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [busyGraphId, setBusyGraphId] = useState<string | null>(null);
  const [importingBundle, setImportingBundle] = useState(false);
  const [refreshingGraphs, setRefreshingGraphs] = useState(false);
  const [standaloneGraphs, setStandaloneGraphs] = useState<GraphSummary[] | null>(null);
  const standaloneImportInputRef = useRef<HTMLInputElement | null>(null);
  const refreshGraphsRef = useRef<(() => Promise<void>) | null>(null);

  const runRefreshGraphs = async (manual = false): Promise<void> => {
    if (refreshingGraphs) return;
    setRefreshingGraphs(true);
    try {
      if (props.onRefreshGraphs) {
        await props.onRefreshGraphs();
      } else if (props.onRefresh) {
        await props.onRefresh();
      } else {
        const list = await props.transport.rpc<GraphSummary[]>("workspace.list_graphs", {});
        if (Array.isArray(list)) setStandaloneGraphs(list);
      }
      if (manual) {
        props.interactionStore.notify(L("已刷新产线列表", "Pipeline list refreshed"), "success");
      }
    } catch (err) {
      if (manual) {
        props.interactionStore.notify(
          L(`刷新产线失败：${(err as Error).message}`, `Failed to refresh pipelines: ${(err as Error).message}`),
          "error",
        );
      }
    } finally {
      setRefreshingGraphs(false);
    }
  };

  refreshGraphsRef.current = () => runRefreshGraphs(false);

  useEffect(() => {
    if (props.embedded) return;
    void refreshGraphsRef.current?.();
  }, [props.embedded]);

  const effectiveWorkspaceGraphs = standaloneGraphs ?? server.workspaceGraphs;
  const graphs = useMemo(() => filterGalleryGraphs(effectiveWorkspaceGraphs, query), [effectiveWorkspaceGraphs, query]);
  const visibleTags = useMemo(() => {
    if (!query.trim()) return [];
    return graphs.flatMap((graph) => graph.profileTags ?? []);
  }, [graphs, query]);

  const submitRename = async (graph: GraphSummary): Promise<void> => {
    if (busyGraphId) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      props.interactionStore.notify(L("产线名称不能为空", "Pipeline name cannot be empty"), "warn");
      return;
    }
    if (trimmed === graph.name) {
      setRenamingId(null);
      return;
    }
    setBusyGraphId(graph.graphId);
    try {
      let baseVersion = graph.version;
      const loaded = await props.transport.rpc<{ graph?: Topology; version?: number }>("graph.load", { graphId: graph.graphId });
      const latestVersion = loaded?.graph?.version ?? loaded?.version;
      if (typeof latestVersion === "number") baseVersion = latestVersion;
      const res = await props.transport.rpc<{ ok?: boolean; graph?: Topology; message?: string }>("graph.apply", {
        graphId: graph.graphId,
        baseVersion,
        idempotencyKey: `rename-${graph.graphId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        commitMode: "draft",
        ops: [{ op: "update_graph_meta", patch: { name: trimmed } }],
        message: `重命名产线为 ${trimmed}`,
      });
      if (!res || res.ok === false || (res.graph && res.graph.name !== trimmed)) {
        throw new Error(res?.message ?? L("重命名未生效，请重试", "Rename failed; please try again"));
      }
      await props.onRefresh();
      setRenamingId(null);
      if (locale === "zh-CN") {
        props.interactionStore.notify(`已将产线重命名为「${trimmed}」`, "success");
      } else {
        props.interactionStore.notify(`Renamed pipeline to "${trimmed}"`, "success");
      }
    } catch (err) {
      props.interactionStore.notify(L(`重命名失败：${(err as Error).message}`, `Rename failed: ${(err as Error).message}`), "error");
    } finally {
      setBusyGraphId(null);
    }
  };

  const requestDeleteGraph = (graph: GraphSummary): void => {
    if (busyGraphId) return;
    confirmDialog.ask({
      title: L("删除产线？", "Delete Pipeline?"),
      message: L(`将永久删除产线「${graph.name}」及其历史版本和运行记录，不可恢复。`, `This permanently deletes "${graph.name}" along with its versions and run history.`),
      detail: `graphId: ${graph.graphId}`,
      confirmLabel: L("确认删除", "Delete"),
      tone: "danger",
      onConfirm: async () => {
        setBusyGraphId(graph.graphId);
        try {
          await props.transport.rpc("workspace.delete_graph", { graphId: graph.graphId });
          if (renamingId === graph.graphId) setRenamingId(null);
          const deletedActive = graph.graphId === server.activeGraphId;
          const remaining = server.workspaceGraphs.filter((g) => g.graphId !== graph.graphId);
          if (props.onGraphDeleted) {
            await props.onGraphDeleted(graph.graphId);
          } else {
            if (deletedActive && remaining.length > 0) {
              props.onGraphChange?.(remaining[0]!.graphId);
            }
            await props.onRefresh();
          }
          props.interactionStore.notify(L(`已删除产线「${graph.name}」`, `Deleted pipeline "${graph.name}"`), "success");
        } catch (err) {
          props.interactionStore.notify(L(`删除失败：${(err as Error).message}`, `Delete failed: ${(err as Error).message}`), "error");
        } finally {
          setBusyGraphId(null);
        }
      },
    });
  };

  /** W5-6：带需求助手的多循环闭环（需求访谈 → 规划 → 编码 → 质检 → 交付）。 */
  const createAssistantLoop = async (): Promise<void> => {
    setAssistantCreating(true);
    try {
      await createAssistantLoopGraph(props);
      props.interactionStore.notify(L("需求助手产线已创建：运行后会在画布中就地提问", "Spec Assistant pipeline created — it will ask clarifying questions inline when run"), "success");
    } catch (err) {
      props.interactionStore.notify(L(`模板创建失败：${(err as Error).message}`, `Failed to create template: ${(err as Error).message}`), "error");
    } finally {
      setAssistantCreating(false);
    }
  };

  const handleExportGraph = async (graph: GraphSummary): Promise<void> => {
    if (busyGraphId) return;
    setBusyGraphId(graph.graphId);
    try {
      await exportGraphBundleToFile({
        transport: props.transport,
        interactionStore: props.interactionStore,
        graphId: graph.graphId,
        graphName: graph.name,
        locale,
      });
    } finally {
      setBusyGraphId(null);
    }
  };

  const handleStandaloneImportFile = async (file: File | null | undefined): Promise<void> => {
    if (!file || importingBundle) return;
    setImportingBundle(true);
    try {
      await importGraphBundleFromFile({
        file,
        transport: props.transport,
        interactionStore: props.interactionStore,
        onRefresh: props.onRefresh,
        onGraphChange: props.onGraphChange,
        locale,
      });
    } finally {
      setImportingBundle(false);
    }
  };

  return (
    <div className={props.embedded ? "hub-body" : "page"}>
      {!props.embedded && (
        <header className="page-head hub-page-head">
          <div>
            <h1>{L("全部产线", "All Pipelines")}</h1>
          </div>
          <div className="row-actions" style={{ marginTop: 0 }}>
            <input
              ref={standaloneImportInputRef}
              type="file"
              accept=".json,.calcite.json"
              data-testid="import-graph-bundle-input"
              style={{ display: "none" }}
              onChange={(event) => {
                const picked = event.target.files?.[0];
                event.target.value = "";
                void handleStandaloneImportFile(picked);
              }}
            />
            <button
              type="button"
              className="btn"
              data-testid="graphs-refresh-btn"
              disabled={refreshingGraphs}
              onClick={() => void runRefreshGraphs(true)}
            >
              {refreshingGraphs ? L("刷新中…", "Refreshing…") : L("刷新", "Refresh")}
            </button>
            <button
              type="button"
              className="btn"
              data-testid="import-graph-bundle-btn"
              disabled={importingBundle}
              onClick={() => standaloneImportInputRef.current?.click()}
            >
              {importingBundle ? L("导入中…", "Importing…") : L("导入产线 (.calcite.json)", "Import Pipeline (.calcite.json)")}
            </button>
            <button className="btn primary" onClick={() => props.interactionStore.openModal("new-graph")}>
              <IconPlus size={14} /> {L("新建产线", "New Pipeline")}
            </button>
          </div>
        </header>
      )}

      {!props.embedded && <ProjectStrip {...props} />}

      <div className="row-actions" style={{ marginBottom: 12, alignItems: "center" }}>
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder={L("搜索产线名称、标识或标签…", "Search pipeline name, ID, or tags…")}
          ariaLabel={L("搜索产线", "Search pipelines")}
          testId="gallery-search"
          clearTestId="gallery-search-clear"
          inputClassName="mono"
          style={{ flex: "1 1 220px", minWidth: 0, maxWidth: 420 }}
        />
        <span className="hint" data-testid="gallery-search-count">
          {query.trim()
            ? L(`${graphs.length} / ${effectiveWorkspaceGraphs.length} 命中`, `${graphs.length} / ${effectiveWorkspaceGraphs.length} matches`)
            : L(`共 ${effectiveWorkspaceGraphs.length} 条产线`, `${effectiveWorkspaceGraphs.length} pipeline${effectiveWorkspaceGraphs.length === 1 ? "" : "s"}`)}
        </span>
        <button
          type="button"
          className="btn small"
          data-testid="gallery-assistant-template-btn"
          disabled={assistantCreating}
          title={L("需求访谈 → 规划 → 编码 → 质检回流 → 交付", "Interview → Plan → Code → Verify (reject loop) → Deliver")}
          onClick={() => void createAssistantLoop()}
          style={{ marginLeft: "auto", borderColor: "var(--accent-border)", background: "var(--accent-soft)", color: "var(--accent-ink)", fontWeight: 600 }}
        >
          <IconPlus size={12} /> {assistantCreating ? L("创建中…", "Creating…") : L("需求助手产线模板", "Spec Assistant Template")}
        </button>
      </div>

      {query.trim() && visibleTags.length > 0 && (
        <div className="tag-row" style={{ marginBottom: 10 }}>
          {[...new Set(visibleTags)].slice(0, 8).map((tag) => (
            <button key={tag} className="tag" onClick={() => setQuery(tag)}>
              {tag}
            </button>
          ))}
        </div>
      )}

      <div className="graph-grid">
        {graphs.map((graph) => {
          const isRenaming = renamingId === graph.graphId;
          const isBusy = busyGraphId === graph.graphId;
          return (
            <article
              key={graph.graphId}
              className={`graph-card ${graph.graphId === server.activeGraphId ? "active" : ""}`}
              data-testid="gallery-card"
              style={{ minWidth: 0 }}
            >
              <div className="graph-card-top" style={{ gap: 8, minWidth: 0 }}>
                <span
                  className="mono"
                  title={graph.graphId}
                  style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}
                >
                  {graph.graphId}
                </span>
                <span className="version" style={{ flex: "none" }}>v{graph.version}</span>
              </div>
              {isRenaming ? (
                <div className="row-actions" style={{ margin: "9px 0 4px", gap: 6, alignItems: "center", minWidth: 0 }}>
                  <input
                    type="text"
                    data-testid={`gallery-rename-input-${graph.graphId}`}
                    value={renameDraft}
                    maxLength={80}
                    autoFocus
                    disabled={isBusy}
                    onChange={(event) => setRenameDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        event.preventDefault();
                        void submitRename(graph);
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        setRenamingId(null);
                      }
                    }}
                    aria-label={L("重命名产线", "Rename pipeline")}
                    style={{ flex: "1 1 120px", minWidth: 0 }}
                  />
                  <button
                    type="button"
                    className="btn tiny primary"
                    data-testid={`gallery-rename-save-${graph.graphId}`}
                    disabled={isBusy || !renameDraft.trim()}
                    onClick={() => void submitRename(graph)}
                  >
                    {isBusy ? L("保存中…", "Saving…") : t("graphs.save", locale)}
                  </button>
                  <button
                    type="button"
                    className="btn tiny ghost"
                    disabled={isBusy}
                    onClick={() => setRenamingId(null)}
                  >
                    {t("graphs.cancel", locale)}
                  </button>
                </div>
              ) : (
                <h2
                  title={graph.name}
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    display: "-webkit-box",
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: "vertical",
                    wordBreak: "break-word",
                    minWidth: 0,
                  }}
                >
                  {graph.name}
                </h2>
              )}
              <p
                title={graph.description ?? t("graphs.noDesc", locale)}
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  display: "-webkit-box",
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: "vertical",
                  wordBreak: "break-word",
                  minWidth: 0,
                }}
              >
                {graph.description ?? t("graphs.noDesc", locale)}
              </p>
              <div className="tag-row">
                {graph.profileTags.map((tag) => (
                  <span key={tag} className="tag">
                    {tag}
                  </span>
                ))}
              </div>
              <div className="card-actions" style={{ flexWrap: "wrap", gap: 6 }}>
                <button
                  type="button"
                  className="btn small primary"
                  disabled={isBusy}
                  onClick={() => {
                    props.onGraphChange?.(graph.graphId);
                    props.onSubpage?.("canvas");
                  }}
                >
                  {t("graphs.open", locale)}
                </button>
                <button
                  type="button"
                  className="btn small"
                  data-testid={`gallery-versions-${graph.graphId}`}
                  disabled={isBusy}
                  onClick={() => {
                    props.onGraphChange?.(graph.graphId);
                    if (props.onSubpage) {
                      props.onSubpage("versions");
                    } else {
                      props.interactionStore.setSection("studio", "versions");
                    }
                  }}
                >
                  {L("版本与分支", "Versions & Branches")}
                </button>
                <button
                  type="button"
                  className="btn small"
                  disabled={isBusy}
                  onClick={() => props.interactionStore.openModal("clone-graph", { graphId: graph.graphId })}
                >
                  {L("复制", "Clone")}
                </button>
                <button
                  type="button"
                  className="btn small"
                  data-testid={`gallery-rename-${graph.graphId}`}
                  disabled={isBusy}
                  onClick={() => {
                    if (isRenaming) {
                      setRenamingId(null);
                    } else {
                      setRenamingId(graph.graphId);
                      setRenameDraft(graph.name);
                    }
                  }}
                >
                  {t("graphs.rename", locale)}
                </button>
                <button
                  type="button"
                  className="btn small"
                  data-testid="export-graph-bundle-btn"
                  data-graph-id={graph.graphId}
                  disabled={isBusy}
                  title={L("导出可移植产线包（自动脱敏路径与密钥）", "Export portable pipeline bundle (sanitizes local paths & secrets)")}
                  onClick={() => void handleExportGraph(graph)}
                >
                  {L("导出产线 (.calcite.json)", "Export Pipeline (.calcite.json)")}
                </button>
                <button
                  type="button"
                  className="btn small danger"
                  data-testid={`gallery-delete-${graph.graphId}`}
                  disabled={isBusy}
                  onClick={() => requestDeleteGraph(graph)}
                >
                  {t("graphs.delete", locale)}
                </button>
              </div>
            </article>
          );
        })}
        {graphs.length === 0 && (
          <div className="empty-box" data-testid="gallery-empty">
            {effectiveWorkspaceGraphs.length === 0
              ? L("当前项目还没有产线。", "No pipelines in this project yet.")
              : L(`没有匹配「${query.trim()}」的产线，试试清空搜索。`, `No pipelines match "${query.trim()}". Try clearing the search.`)}
          </div>
        )}
      </div>
      {confirmDialog.dialog}
    </div>
  );
}

export function PrefabLibrary(props: PageProps) {
  const { server } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const prefabs = Object.values(server.prefabs);
  return (
    <div className="page">
      <header className="page-head hub-page-head">
        <div>
          <h1>{L("预制件库", "Prefab Library")}</h1>
          <p>{L("把步骤卡片拖进画布，或点「放到画布」，每个步骤都会保留独立结果。", "Drag step cards onto the canvas or click \"Place on Canvas\"; each step retains its own versioned output.")}</p>
        </div>
      </header>
      <div className="prefab-grid">
        {prefabs.map((prefab) => {
          const nodeClass = resolveNodeClass(prefab.primitive, prefab.defaults);
          const classSpec = getNodeClassSpec(nodeClass);
          const loc = localizePrefab(prefab, locale);
          const isBuiltinId = prefab.id.startsWith("builtin:");
          return (
            <article key={prefab.id} className="prefab-card" title={prefab.id}>
              <div className="prefab-top">
                <span
                  className={`prim ${prefab.primitive}`}
                  style={{
                    background: `${classSpec.color}18`,
                    color: classSpec.color,
                    borderColor: `${classSpec.color}33`,
                  }}
                >
                  {localizeNodeClass(nodeClass, locale)}
                </span>
                {!isBuiltinId && <span className="mono subtle">{prefab.id}</span>}
              </div>
              <h2>{loc.name}</h2>
              <p>{loc.description}</p>
              <div className="tag-row">
                <span className="tag">{localizePrefabCategory(prefab.category, locale)}</span>
                {prefab.builtin && <span className="tag yellow">{L("内置", "Built-in")}</span>}
                <span className="tag">v{prefab.version}</span>
              </div>
              <button
                className="btn small primary"
                onClick={() => {
                  props.interactionStore.armPrefab(prefab.id);
                  props.onSubpage?.("canvas");
                  props.interactionStore.notify(
                    L(`已选择 ${loc.name}：在画布空白处点击即可放置`, `Armed "${loc.name}": click an empty area on the canvas to place`),
                  );
                }}
              >
                {L("放到画布", "Place on Canvas")}
              </button>
            </article>
          );
        })}
      </div>
    </div>
  );
}
