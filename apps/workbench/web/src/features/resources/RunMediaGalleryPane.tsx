/**
 * Wave C (UX-5) · Lazy-Loaded Unified Run-to-Asset Media Workbench Shelf.
 * Aggregates media attachments & artifacts across recent runs with type filters,
 * inline video/audio/image preview, 2-item side-by-side A/B Compare, and
 * 1-click "Pin as Reference Node" onto the active canvas.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { resolveMediaUrl } from "../../lib/media-url.ts";
import { serverTruth } from "../../store/index.ts";
import type { RunSummary, RunView, SlotEntry } from "../../types.ts";
import {
  inferGalleryAssetKind,
  PIN_MEDIA_REFERENCE_EVENT,
  resolveReferencePrefabForAsset,
  type MediaGalleryFilter,
  type RunMediaAssetItem,
} from "./run-media-types.ts";

export {
  inferGalleryAssetKind,
  PIN_MEDIA_REFERENCE_EVENT,
  resolveReferencePrefabForAsset,
  type MediaGalleryFilter,
  type RunMediaAssetItem,
};

export function collectRunMediaAssets(
  runs: readonly RunView[],
  slotsByNode: Readonly<Record<string, readonly SlotEntry[]>>,
  resolveUrl: (uri: string) => string | undefined,
): RunMediaAssetItem[] {
  const seen = new Set<string>();
  const items: RunMediaAssetItem[] = [];

  for (const run of runs) {
    for (const art of run.artifacts ?? []) {
      const uri = art.path;
      const key = `${run.runId}::${art.producerNodeUid}::${uri}`;
      if (!uri || seen.has(key)) continue;
      seen.add(key);
      const name = uri.split(/[\\/]/).pop() || uri;
      const kind = inferGalleryAssetKind(uri);
      items.push({
        key,
        runId: run.runId,
        graphId: run.graphId,
        nodeUid: art.producerNodeUid,
        nodeLabel: art.producerNodeUid,
        name,
        uri,
        kind,
        createdAt: run.asOfSeq || Date.now(),
        resolvedUrl: resolveUrl(uri),
      });
    }
  }

  for (const [nodeUid, entries] of Object.entries(slotsByNode)) {
    for (const entry of entries ?? []) {
      for (const att of entry.output?.attachments ?? []) {
        const slotRunId = `slot-${entry.entry}`;
        const key = `${slotRunId}::${nodeUid}::${att.uri}`;
        if (!att.uri || seen.has(key)) continue;
        seen.add(key);
        const kind = inferGalleryAssetKind(att.uri, att.mimeType, att.kind);
        items.push({
          key,
          runId: slotRunId,
          graphId: "",
          nodeUid,
          nodeLabel: nodeUid,
          name: att.name || att.uri.split(/[\\/]/).pop() || att.uri,
          uri: att.uri,
          kind,
          mimeType: att.mimeType,
          sizeBytes: att.sizeBytes,
          createdAt: entry.timestamp || Date.now(),
          resolvedUrl: resolveUrl(att.uri),
        });
      }
    }
  }

  return items.sort((a, b) => b.createdAt - a.createdAt || a.name.localeCompare(b.name));
}

export function filterRunMediaAssets(
  items: readonly RunMediaAssetItem[],
  filter: MediaGalleryFilter,
  query: string,
): RunMediaAssetItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((item) => {
    if (filter !== "all" && item.kind !== filter) return false;
    if (!q) return true;
    return (
      item.name.toLowerCase().includes(q) ||
      item.nodeLabel.toLowerCase().includes(q) ||
      item.runId.toLowerCase().includes(q)
    );
  });
}

function AssetPreviewBox({ item, emptyLabel }: { item: RunMediaAssetItem; emptyLabel: string }) {
  const [imgFailed, setImgFailed] = useState(false);
  if (item.kind === "image" && item.resolvedUrl && !imgFailed) {
    return (
      <img
        className="wc-media-thumb"
        src={item.resolvedUrl}
        alt={item.name}
        loading="lazy"
        onError={() => setImgFailed(true)}
      />
    );
  }
  if (item.kind === "video" && item.resolvedUrl) {
    return <video className="wc-media-thumb" src={item.resolvedUrl} controls muted preload="metadata" />;
  }
  if (item.kind === "audio" && item.resolvedUrl) {
    return <audio className="wc-media-audio" src={item.resolvedUrl} controls preload="metadata" />;
  }
  return (
    <div className="wc-media-doc-placeholder">
      <UiIcon name="file-text" size={16} />
      <span>{item.mimeType || emptyLabel}</span>
    </div>
  );
}

export interface RunMediaGalleryPaneProps {
  transport: DaemonTransport;
  baseUrl?: string;
  mediaTicket?: string | null;
  searchQuery?: string;
  initialItems?: readonly RunMediaAssetItem[];
  onPinAsset?: (asset: RunMediaAssetItem) => void;
  onNotify?: (text: string, tone?: "info" | "success" | "warn" | "error") => void;
}

const GALLERY_FILTERS: ReadonlyArray<{ id: MediaGalleryFilter; zh: string; en: string }> = [
  { id: "all", zh: "全部", en: "All" },
  { id: "video", zh: "视频", en: "Video" },
  { id: "image", zh: "图片", en: "Image" },
  { id: "audio", zh: "音频", en: "Audio" },
  { id: "doc", zh: "文档", en: "Doc" },
];

export function RunMediaGalleryPane(props: RunMediaGalleryPaneProps) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [filter, setFilter] = useState<MediaGalleryFilter>("all");
  const [loading, setLoading] = useState(false);
  const [loadedItems, setLoadedItems] = useState<RunMediaAssetItem[]>(() => [...(props.initialItems ?? [])]);
  const [compareKeys, setCompareKeys] = useState<string[]>([]);

  const resolveUrl = useCallback(
    (uri: string) => resolveMediaUrl(uri, { baseUrl: props.baseUrl, ticket: props.mediaTicket ?? undefined }) ?? undefined,
    [props.baseUrl, props.mediaTicket],
  );

  const loadAssets = useCallback(async () => {
    if (props.initialItems) {
      setLoadedItems([...props.initialItems]);
      return;
    }
    setLoading(true);
    try {
      const snap = serverTruth.getSnapshot();
      const views: RunView[] = [];
      if (snap.activeRunView) views.push(snap.activeRunView);
      const rawSummaries = await props.transport.rpc<RunSummary[]>("run.list", {}).catch(() => []);
      const summaries = Array.isArray(rawSummaries) ? rawSummaries.slice(0, 8) : [];
      for (const s of summaries) {
        if (!s?.runId || views.some((v) => v.runId === s.runId)) continue;
        const view = await props.transport.rpc<RunView>("run.view", { runId: s.runId }).catch(() => null);
        if (view) views.push(view);
      }
      const slotsByNode: Record<string, SlotEntry[]> = {};
      for (const [uid, meta] of Object.entries(snap.slotMetaMap ?? {})) {
        if (meta?.latestRecord) slotsByNode[uid] = [meta.latestRecord];
      }
      setLoadedItems(collectRunMediaAssets(views, slotsByNode, resolveUrl));
    } finally {
      setLoading(false);
    }
  }, [props.initialItems, props.transport, resolveUrl]);

  useEffect(() => {
    void loadAssets();
  }, [loadAssets]);

  const filtered = useMemo(
    () => filterRunMediaAssets(loadedItems, filter, props.searchQuery ?? ""),
    [loadedItems, filter, props.searchQuery],
  );

  const comparedItems = useMemo(
    () => compareKeys.map((k) => loadedItems.find((i) => i.key === k)).filter((x): x is RunMediaAssetItem => Boolean(x)),
    [compareKeys, loadedItems],
  );

  const toggleCompare = (key: string) => {
    setCompareKeys((prev) => {
      if (prev.includes(key)) return prev.filter((k) => k !== key);
      return prev.length >= 2 ? [prev[1]!, key] : [...prev, key];
    });
  };

  const handlePin = (item: RunMediaAssetItem) => {
    if (props.onPinAsset) {
      props.onPinAsset(item);
      return;
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(PIN_MEDIA_REFERENCE_EVENT, { detail: { asset: item } }));
    }
    props.onNotify?.(
      L(`已将「${item.name}」钉为画布引用节点`, `Pinned "${item.name}" as canvas reference node`),
      "success",
    );
  };

  return (
    <section className="wc-media-shelf" data-testid="run-media-gallery-pane">
      <div className="wc-media-shelf-head">
        <div className="wc-media-filter-chips" role="tablist" aria-label={L("产物媒体筛选", "Media Type Filter")}>
          {GALLERY_FILTERS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="tab"
              aria-selected={filter === opt.id}
              className={`wc-media-chip${filter === opt.id ? " is-active" : ""}`}
              data-testid={`media-shelf-filter-${opt.id}`}
              onClick={() => setFilter(opt.id)}
            >
              {L(opt.zh, opt.en)}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="icon-btn lite"
          data-testid="media-shelf-refresh-btn"
          aria-label={L("刷新运行产物", "Refresh Run Media")}
          title={L("刷新运行产物", "Refresh Run Media")}
          onClick={() => void loadAssets()}
        >
          <UiIcon name="refresh" size={12} />
        </button>
      </div>

      {comparedItems.length === 2 && (
        <div className="wc-media-ab-panel" data-testid="media-shelf-ab-compare">
          <div className="wc-media-ab-head">
            <strong>{L("A/B 并排对比", "A/B Side-by-Side Compare")}</strong>
            <button
              type="button"
              className="btn tiny ghost"
              data-testid="media-shelf-clear-compare-btn"
              onClick={() => setCompareKeys([])}
            >
              {L("清空对比", "Clear")}
            </button>
          </div>
          <div className="wc-media-ab-grid">
            {comparedItems.map((item, idx) => (
              <div key={item.key} className="wc-media-ab-col" data-testid={`media-shelf-ab-slot-${idx === 0 ? "a" : "b"}`}>
                <span className="wc-media-ab-tag">{idx === 0 ? "A" : "B"} · {item.name}</span>
                <AssetPreviewBox item={item} emptyLabel={L("文档产物", "Document")} />
                <span className="wc-media-meta mono">{item.runId.slice(0, 12)} · {item.nodeLabel}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {loading && loadedItems.length === 0 ? (
        <p className="resource-empty">{L("正在聚合最近运行的媒体产物…", "Loading media assets from recent runs…")}</p>
      ) : filtered.length === 0 ? (
        <p className="resource-empty" data-testid="media-shelf-empty">
          {L("暂无匹配的运行媒体产物；运行含图片/视频/音频或产物输出的产线后将自动汇集于此。", "No matching run media assets yet; run a pipeline producing images, videos, audio, or files.")}
        </p>
      ) : (
        <div className="wc-media-grid">
          {filtered.map((item, idx) => {
            const selectedForCompare = compareKeys.includes(item.key);
            return (
              <article key={item.key} className={`wc-media-card${selectedForCompare ? " is-compared" : ""}`} data-testid={`media-shelf-card-${idx}`}>
                <div className="wc-media-preview-wrap">
                  <AssetPreviewBox item={item} emptyLabel={L("文档", "Doc")} />
                </div>
                <div className="wc-media-card-body">
                  <strong className="wc-media-title" title={item.uri}>{item.name}</strong>
                  <span className="wc-media-meta mono">{item.nodeLabel} · {item.kind}</span>
                  <div className="wc-media-card-actions">
                    <button
                      type="button"
                      className={`btn tiny${selectedForCompare ? " primary" : ""}`}
                      data-testid={`media-shelf-compare-btn-${idx}`}
                      aria-pressed={selectedForCompare}
                      onClick={() => toggleCompare(item.key)}
                    >
                      {selectedForCompare ? L("已选对比", "Comparing") : L("A/B 对比", "Compare")}
                    </button>
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid={`media-shelf-pin-btn-${idx}`}
                      onClick={() => handlePin(item)}
                    >
                      <UiIcon name="plus" size={10} /> {L("钉到画布", "Pin Node")}
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
