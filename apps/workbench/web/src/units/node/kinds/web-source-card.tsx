/**
 * U03 Node card web resource browser preview card.
 */
import { useEffect, useState } from "react";
import type { NodeConfig, WebSourceConfig, WebSourceSnapshot } from "../../../types.ts";
import { UiIcon } from "../../../components/icons.tsx";
import { openMediaLightbox } from "../../../lib/media-preview.ts";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import { InlineDraftInput } from "../node-card-controls.tsx";
import {
  WEB_ACCENT,
  WEB_INK,
  WEB_LINE,
  WEB_MUTED,
  WEB_SURFACE,
  WEB_SURFACE_2,
  tintBg,
  tintBorder,
  tintFg,
} from "../node-card-tokens.ts";

export function extractUrlHost(rawUrl?: string): string {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return "";
  try {
    return new URL(trimmed).hostname || trimmed;
  } catch {
    return trimmed.replace(/^https?:\/\//i, "").split("/")[0] || trimmed;
  }
}

export function formatWebFetchTime(ts: number | undefined, locale: LocaleId): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec >= 0 && diffSec < 45) return pickLocale(locale, "刚刚", "just now");
  if (diffSec >= 45 && diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    return pickLocale(locale, `${mins} 分钟前`, `${mins}m ago`);
  }
  if (diffSec >= 3600 && diffSec < 86400) {
    const hours = Math.floor(diffSec / 3600);
    return pickLocale(locale, `${hours} 小时前`, `${hours}h ago`);
  }
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** 网页资源节点（source.mode === "web"）专属浏览器卡片。 */
export function WebSourceCard({
  nodeUid,
  label,
  webSource,
  screenshotUrl,
  fetching,
  canInlineEdit,
  locale,
  onPatchConfig,
  onFetch,
}: {
  nodeUid: string;
  label: string;
  webSource?: WebSourceConfig;
  screenshotUrl?: string;
  fetching?: boolean;
  canInlineEdit: boolean;
  locale: LocaleId;
  onPatchConfig: (patch: Partial<NodeConfig>, label?: string) => void;
  onFetch?: (nodeUid: string) => void;
}) {
  const [faviconErr, setFaviconErr] = useState(false);
  const [thumbErr, setThumbErr] = useState(false);
  const url = webSource?.url ?? "";
  const fetchMode: "fast" | "browser" = webSource?.fetchMode === "browser" ? "browser" : "fast";
  const snapshot: WebSourceSnapshot | undefined = webSource?.cachedSnapshot;
  const faviconUrl =
    snapshot?.faviconUrl && /^https?:\/\//i.test(snapshot.faviconUrl) ? snapshot.faviconUrl : undefined;
  const resolvedThumbUrl =
    screenshotUrl ??
    (snapshot?.screenshotUri && /^(https?:|data:|blob:)/i.test(snapshot.screenshotUri)
      ? snapshot.screenshotUri
      : undefined);

  useEffect(() => {
    setFaviconErr(false);
  }, [faviconUrl]);

  useEffect(() => {
    setThumbErr(false);
  }, [resolvedThumbUrl]);

  const charCount = snapshot ? (snapshot.charCount ?? snapshot.markdown?.length ?? 0) : 0;
  const excerpt = snapshot
    ? (snapshot.excerpt?.trim() || snapshot.markdown?.replace(/\s+/g, " ").trim().slice(0, 220) || "")
    : "";
  const fetchedLabel = snapshot ? formatWebFetchTime(snapshot.fetchedAt, locale) : "";

  const commitUrl = (nextRaw: string) => {
    const nextUrl = nextRaw.trim();
    onPatchConfig(
      {
        source: {
          mode: "web",
          web: {
            ...(webSource ?? { url: "" }),
            url: nextUrl,
          },
        },
      },
      "更新网页地址",
    );
  };

  const toggleFetchMode = () => {
    if (!canInlineEdit) return;
    const nextMode: "fast" | "browser" = fetchMode === "browser" ? "fast" : "browser";
    onPatchConfig(
      {
        source: {
          mode: "web",
          web: {
            ...(webSource ?? { url }),
            fetchMode: nextMode,
          },
        },
      },
      nextMode === "browser" ? "切换为浏览器渲染抓取" : "切换为静态速抓",
    );
  };

  return (
    <div
      className="web-source-card nodrag nopan"
      data-testid={`web-source-card-${nodeUid}`}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        padding: 6,
        borderRadius: 9,
        background: WEB_SURFACE_2,
        border: `1px solid ${WEB_LINE}`,
        color: WEB_INK,
        minWidth: 0,
      }}
    >
      {/* 浏览器地址栏头条 */}
      <div
        className="web-source-urlbar"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 5,
          padding: "3px 5px",
          borderRadius: 7,
          background: WEB_SURFACE,
          border: `1px solid ${WEB_LINE}`,
          minWidth: 0,
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 16,
            height: 16,
            flex: "none",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            color: WEB_ACCENT,
          }}
        >
          {faviconUrl && !faviconErr ? (
            <img
              src={faviconUrl}
              alt=""
              draggable={false}
              onDragStart={(e) => e.preventDefault()}
              onError={() => setFaviconErr(true)}
              style={{ width: 14, height: 14, borderRadius: 3, objectFit: "contain", display: "block" }}
            />
          ) : (
            <UiIcon name="globe" size={13} />
          )}
        </span>
        <div style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center" }}>
          {canInlineEdit ? (
            <InlineDraftInput
              testId={`web-source-url-${nodeUid}`}
              ariaLabel={pickLocale(locale, "网页地址", "Web URL")}
              value={url}
              placeholder="https://example.com"
              onCommit={commitUrl}
            />
          ) : (
            <span
              title={url || pickLocale(locale, "未设置网址", "No URL set")}
              style={{
                fontSize: 9.5,
                fontFamily: "var(--mono, monospace)",
                color: url ? WEB_INK : WEB_MUTED,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {url || pickLocale(locale, "未设置网址", "No URL set")}
            </span>
          )}
        </div>
        <button
          type="button"
          className="nodrag nopan"
          data-testid={`web-source-mode-${nodeUid}`}
          title={
            canInlineEdit
              ? pickLocale(locale, "点击切换抓取模式（静态 / 浏览器）", "Click to switch fetch mode (Fast / Browser)")
              : pickLocale(
                  locale,
                  `抓取模式：${fetchMode === "browser" ? "浏览器" : "静态"}`,
                  `Fetch mode: ${fetchMode === "browser" ? "Browser" : "Fast"}`,
                )
          }
          disabled={!canInlineEdit}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            toggleFetchMode();
          }}
          style={{
            flex: "none",
            padding: "1.5px 6px",
            borderRadius: 999,
            fontSize: 8.5,
            fontWeight: 700,
            background:
              fetchMode === "browser"
                ? `color-mix(in srgb, ${WEB_ACCENT} 16%, ${WEB_SURFACE})`
                : WEB_SURFACE_2,
            border: `1px solid ${
              fetchMode === "browser"
                ? `color-mix(in srgb, ${WEB_ACCENT} 42%, ${WEB_LINE})`
                : WEB_LINE
            }`,
            color:
              fetchMode === "browser"
                ? `color-mix(in srgb, ${WEB_ACCENT} 46%, ${WEB_INK})`
                : WEB_MUTED,
            cursor: canInlineEdit ? "pointer" : "default",
            whiteSpace: "nowrap",
          }}
        >
          {fetchMode === "browser" ? pickLocale(locale, "浏览器", "Browser") : pickLocale(locale, "静态", "Fast")}
        </button>
        <button
          type="button"
          className="nodrag nopan"
          data-testid={`web-source-fetch-${nodeUid}`}
          title={
            url.trim()
              ? pickLocale(locale, "立即抓取网页正文与截图预览", "Fetch page text and screenshot preview now")
              : pickLocale(locale, "请先输入网页地址", "Enter a URL first")
          }
          disabled={!onFetch || fetching || !url.trim()}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onFetch?.(nodeUid);
          }}
          style={{
            flex: "none",
            padding: "2px 7px",
            borderRadius: 6,
            fontSize: 8.5,
            fontWeight: 700,
            background: `color-mix(in srgb, ${WEB_ACCENT} 15%, ${WEB_SURFACE})`,
            border: `1px solid color-mix(in srgb, ${WEB_ACCENT} 44%, ${WEB_LINE})`,
            color: `color-mix(in srgb, ${WEB_ACCENT} 42%, ${WEB_INK})`,
            cursor: !onFetch || fetching || !url.trim() ? "default" : "pointer",
            opacity: !onFetch || !url.trim() ? 0.5 : 1,
            whiteSpace: "nowrap",
          }}
        >
          {fetching ? pickLocale(locale, "抓取中…", "Fetching...") : pickLocale(locale, "抓取", "Fetch")}
        </button>
      </div>

      {/* 网页截图预览 */}
      {snapshot?.screenshotUri && resolvedThumbUrl && !thumbErr ? (
        <div
          className="web-source-thumb"
          data-testid={`web-source-thumb-${nodeUid}`}
          style={{
            height: 108,
            borderRadius: 7,
            overflow: "hidden",
            background: WEB_SURFACE,
            border: `1px solid ${WEB_LINE}`,
            flex: "none",
          }}
        >
          <img
            src={resolvedThumbUrl}
            alt={snapshot.title || label}
            draggable={false}
            onDragStart={(e) => e.preventDefault()}
            onError={() => setThumbErr(true)}
            style={{
              width: "100%",
              height: "100%",
              objectFit: "cover",
              objectPosition: "top",
              display: "block",
            }}
          />
        </div>
      ) : null}

      {/* 标题、摘要与元信息 或 空态提示 */}
      {snapshot ? (
        <div
          className="web-source-meta"
          data-testid={`web-source-meta-${nodeUid}`}
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 4,
            padding: "4px 6px",
            borderRadius: 7,
            background: WEB_SURFACE,
            border: `1px solid ${WEB_LINE}`,
            minWidth: 0,
          }}
        >
          <strong
            title={snapshot.title || snapshot.url}
            style={{
              fontSize: 10,
              fontWeight: 700,
              color: WEB_INK,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {snapshot.title || extractUrlHost(snapshot.finalUrl || snapshot.url) || label}
          </strong>
          {excerpt ? (
            <p
              style={{
                margin: 0,
                fontSize: 9,
                lineHeight: 1.45,
                color: WEB_MUTED,
                display: "-webkit-box",
                WebkitLineClamp: 3,
                WebkitBoxOrient: "vertical",
                overflow: "hidden",
                overflowWrap: "anywhere",
              }}
            >
              {excerpt}
            </p>
          ) : null}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              fontSize: 8.5,
              color: WEB_MUTED,
              fontFamily: "var(--mono, monospace)",
            }}
          >
            <span>
              {pickLocale(locale, `${charCount.toLocaleString()} 字`, `${charCount.toLocaleString()} chars`)}
            </span>
            <span>
              {fetchedLabel
                ? pickLocale(locale, `抓取于 ${fetchedLabel}`, `fetched ${fetchedLabel}`)
                : snapshot.fetchModeUsed === "browser"
                  ? pickLocale(locale, "浏览器模式", "Browser mode")
                  : pickLocale(locale, "静态模式", "Fast mode")}
            </span>
          </div>
        </div>
      ) : (
        <div
          className="web-source-meta"
          data-testid={`web-source-empty-${nodeUid}`}
          style={{
            padding: "10px 8px",
            borderRadius: 7,
            background: WEB_SURFACE,
            border: `1px dashed ${WEB_LINE}`,
            textAlign: "center",
            fontSize: 9.5,
            color: WEB_MUTED,
          }}
        >
          {pickLocale(locale, "粘贴网址或拖入链接后点击抓取", "Paste URL or drop a link, then click Fetch")}
        </div>
      )}
    </div>
  );
}

/** 极简纯图标悬浮快捷条 14px Lucide 风格内联 SVG（零外部依赖，图标清晰区隔）。 */
