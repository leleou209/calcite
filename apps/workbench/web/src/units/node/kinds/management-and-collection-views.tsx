/**
 * U03 Management (assistant/commander) and Collection (folder/album/basket/shelf)
 * card bodies.
 */
import type { DragEvent } from "react";
import type { NodeClassId } from "../../../types.ts";
import { AttachmentIcon, ElementIcon, NodeClassIcon, UiIcon } from "../../../components/icons.tsx";
import { openMediaLightbox } from "../../../lib/media-preview.ts";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { CalciteFlowNodeData, DisplayAttachment } from "../node-card-types.ts";
import { CHIP_BG, INK, LINE, MUTED, NODE_BG, PAPER, tintBg, tintBorder, tintFg } from "../node-card-tokens.ts";

export interface ManagementNodeBodyProps {
  readonly data: CalciteFlowNodeData;
  readonly nodeClass: NodeClassId;
  readonly locale: LocaleId;
  readonly isAssistantAuthority: boolean;
  readonly isCommanderAuthority: boolean;
  readonly authorityTint?: string;
  readonly managementRing?: string;
  readonly managementBusy: boolean;
  readonly managementWorkStatus: string;
  readonly managementDetailRaw: string;
}

export function ManagementNodeBody({
  data,
  nodeClass,
  locale,
  isAssistantAuthority,
  isCommanderAuthority,
  authorityTint,
  managementRing,
  managementBusy,
  managementWorkStatus,
  managementDetailRaw,
}: ManagementNodeBodyProps) {
  const statusKey = data.commanderStatus ?? "idle";
  const isLivePulsing =
    isCommanderAuthority &&
    (managementBusy || statusKey === "working" || statusKey === "planning");
  const isBlocked = statusKey === "blocked" || data.runState === "failed";
  const isAwaitingReview = Boolean(data.livePendingReview) || statusKey === "awaiting_review";
  const isWaiting = statusKey === "waiting";
  const isDone = statusKey === "done" || data.runState === "complete";
  const showActiveTool =
    isCommanderAuthority &&
    Boolean(data.liveActiveTool) &&
    (statusKey === "working" || statusKey === "planning");
  const statusDotColor = isBlocked
    ? "var(--red)"
    : isAwaitingReview
      ? "var(--accent-solid)"
      : isLivePulsing || managementBusy
        ? "var(--blue)"
        : isWaiting
          ? "var(--violet)"
          : isCommanderAuthority && !isDone
            ? MUTED
            : isAssistantAuthority && !data.authorityThreadId?.trim()
              ? "var(--text-3)"
              : "var(--green)";

  return (
        <div
          data-testid={`management-node-body-${data.uid}`}
          className={isLivePulsing ? "mgmt-live-body is-pulsing" : "mgmt-live-body"}
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 5,
            padding: "8px 12px 10px",
            textAlign: "center",
            overflow: "hidden",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 6, minWidth: 0, maxWidth: "100%" }}>
            <span
              aria-hidden="true"
              style={{
                width: 24,
                height: 24,
                flex: "none",
                borderRadius: 999,
                display: "grid",
                placeItems: "center",
                color: isAssistantAuthority ? "var(--warn-ink)" : tintFg(data.authorityColor ?? "var(--violet)", 38),
                background: isAssistantAuthority ? tintBg("var(--yellow)", 18) : tintBg(data.authorityColor ?? "var(--violet)", 14),
                border: `1px solid ${isAssistantAuthority ? tintBorder("var(--yellow)", 48) : tintBorder(data.authorityColor ?? "var(--violet)", 40)}`,
              }}
            >
              {data.prefabIcon ? (
                <ElementIcon icon={data.prefabIcon} nodeClass={nodeClass} size={13} />
              ) : (
                <NodeClassIcon nodeClass={nodeClass} size={13} />
              )}
            </span>
            <strong style={{ minWidth: 0, fontSize: 12.5, fontWeight: 800, color: INK, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {data.label}
            </strong>
          </div>
          <div className="mgmt-status-row">
            <span
              className={`mgmt-status-pill status-${statusKey}${isLivePulsing ? " is-pulsing" : ""}${isAwaitingReview ? " is-review" : ""}${isBlocked ? " is-blocked" : ""}`}
              data-testid={`management-node-status-${data.uid}`}
              data-commander-status={isCommanderAuthority ? statusKey : undefined}
              title={
                isAssistantAuthority
                  ? data.authorityThreadId?.trim()
                    ? pickLocale(
                        locale,
                        `绑定会话：${data.authorityThreadTitle || data.authorityThreadId}`,
                        `Bound thread: ${data.authorityThreadTitle || data.authorityThreadId}`,
                      )
                    : pickLocale(locale, "尚未绑定侧边栏会话", "No sidebar thread bound")
                  : managementDetailRaw || undefined
              }
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                maxWidth: "100%",
                padding: "1.5px 8px",
                borderRadius: 999,
                fontSize: 8.5,
                fontWeight: 700,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                background: isAssistantAuthority ? tintBg("var(--yellow)", 16) : tintBg(data.authorityColor ?? "var(--violet)", 13),
                color: isAssistantAuthority ? "var(--warn-ink)" : tintFg(data.authorityColor ?? "var(--violet)", 18),
                border: `1px solid ${isAssistantAuthority ? tintBorder("var(--yellow)", 44) : tintBorder(data.authorityColor ?? "var(--violet)", 38)}`,
              }}
            >
              <span
                aria-hidden="true"
                className={`mgmt-status-dot${isLivePulsing ? " is-pulsing" : ""}`}
                style={{
                  width: 5,
                  height: 5,
                  flex: "none",
                  borderRadius: 999,
                  background: statusDotColor,
                }}
              />
              {managementWorkStatus}
            </span>
            {isCommanderAuthority && data.liveProgressLabel ? (
              <span
                className="mgmt-progress-chip"
                data-testid={`management-progress-${data.uid}`}
                title={pickLocale(
                  locale,
                  `步骤进度 ${data.liveProgressLabel}`,
                  `Step progress ${data.liveProgressLabel}`,
                )}
              >
                {data.liveProgressLabel}
              </span>
            ) : null}
          </div>
          {showActiveTool ? (
            <span
              className="mgmt-tool-whisper"
              data-testid={`management-active-tool-${data.uid}`}
              title={data.liveActiveTool}
            >
              <UiIcon name="activity" size={9} />
              <span>{data.liveActiveTool}</span>
            </span>
          ) : null}
          {isCommanderAuthority && (
            <span
              data-testid={`management-commander-id-${data.uid}`}
              title={pickLocale(locale, `指挥官编号 ${data.authorityCommanderId ?? "C-01"}`, `Commander ID ${data.authorityCommanderId ?? "C-01"}`)}
              style={{
                maxWidth: "100%",
                fontFamily: "var(--mono, ui-monospace, monospace)",
                fontSize: 8.5,
                fontWeight: 700,
                letterSpacing: "0.06em",
                color: MUTED,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {data.authorityCommanderId ?? "C-01"}
            </span>
          )}
        </div>
  );
}

export interface CollectionNodeBodyProps {
  readonly data: CalciteFlowNodeData;
  readonly locale: LocaleId;
  readonly color: string;
  readonly collectionKind: string;
  readonly collectionKindLabel: string;
  readonly collectionAuto: boolean;
  readonly collectionPreviewFamily: string;
  readonly collectionDisplayAttachments: DisplayAttachment[];
  readonly collectionDisplayMedia: DisplayAttachment[];
  readonly collectionDisplayFiles: DisplayAttachment[];
  readonly configuredCollectionUris: Set<string>;
  readonly openCollectionEditor: () => void;
  readonly handleCollectionItemMouseDown: (event: {
    altKey: boolean;
    clientX: number;
    clientY: number;
    currentTarget: HTMLElement;
    stopPropagation: () => void;
  }) => void;
  readonly resetCollectionItemDraggable: (event: { currentTarget: HTMLElement }) => void;
  readonly startCollectionItemDrag: (
    event: DragEvent<HTMLElement>,
    item: DisplayAttachment,
  ) => void;
  readonly wasMediaPointerDrag: (event: { clientX: number; clientY: number }) => boolean;
}

export function CollectionNodeBody({
  data,
  locale,
  color,
  collectionKind,
  collectionKindLabel,
  collectionAuto,
  collectionPreviewFamily,
  collectionDisplayAttachments,
  collectionDisplayMedia,
  collectionDisplayFiles,
  configuredCollectionUris,
  openCollectionEditor,
  handleCollectionItemMouseDown,
  resetCollectionItemDraggable,
  startCollectionItemDrag,
  wasMediaPointerDrag,
}: CollectionNodeBodyProps) {
  return (
        <div
          data-testid={`collection-node-body-${data.uid}`}
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            gap: 6,
            padding: "6px 12px 10px",
            overflow: "hidden",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flex: "none" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, minWidth: 0 }}>
              <span
                data-testid="collection-kind-badge"
                style={{
                  padding: "1px 7px",
                  borderRadius: 999,
                  fontSize: 8.5,
                  fontWeight: 700,
                  color: tintFg("#0D9488", 40),
                  background: tintBg("#0D9488", 14),
                  border: `1px solid ${tintBorder("#0D9488", 40)}`,
                  whiteSpace: "nowrap",
                }}
              >
                {collectionKindLabel} · {collectionKind === "basket" ? collectionDisplayAttachments.length : (data.classCard?.collectionCount ?? collectionDisplayAttachments.length)}
              </span>
              {collectionAuto && (
                <span style={{ fontSize: 8, color: tintFg("var(--warn-ink)", 38), whiteSpace: "nowrap" }}>
                  {pickLocale(locale, "自动集合", "AUTO")}
                </span>
              )}
            </span>
            <button
              type="button"
              className="nodrag nopan"
              data-testid={`collection-open-editor-${data.uid}`}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                openCollectionEditor();
              }}
              style={{
                flex: "none",
                padding: "2px 7px",
                borderRadius: 7,
                border: `1px solid ${tintBorder("#0D9488", 42)}`,
                background: NODE_BG,
                color: tintFg("#0D9488", 38),
                fontSize: 8.5,
                fontWeight: 700,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              {pickLocale(locale, "编辑集合", "Edit")}
            </button>
          </div>

          {collectionKind === "folder" && data.classCard?.collectionFolderUri ? (
            <div style={{ fontSize: 8.5, color: MUTED, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", flex: "none" }}>
              <UiIcon name="folder" size={9} /> {data.classCard.collectionFolderUri}
            </div>
          ) : null}

          {collectionDisplayAttachments.length === 0 ? (
            <button
              type="button"
              className="nodrag nopan"
              data-testid={`collection-empty-${data.uid}`}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                openCollectionEditor();
              }}
              style={{
                flex: 1,
                border: `1px dashed ${tintBorder("#0D9488", 44)}`,
                borderRadius: 10,
                background: tintBg("#0D9488", 5),
                color: MUTED,
                fontSize: 9.5,
                display: "grid",
                placeItems: "center",
                cursor: "pointer",
              }}
            >
              {pickLocale(locale, "拖入资源节点，或打开集合编辑器添加", "Drop resource nodes here or open the collection editor")}
            </button>
          ) : collectionPreviewFamily === "media" ? (
            <div style={{ flex: 1, minHeight: 0, display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 4, overflow: "hidden" }}>
              {collectionDisplayMedia.slice(0, 9).map((item, index) => (
                <button
                  key={`${item.uri}-${index}`}
                  type="button"
                  title={`${item.name || item.uri}${pickLocale(locale, "（按住 Alt 拖出为独立节点）", " (Hold Alt to drag out as standalone node)")}`}
                  draggable={false}
                  onDragStart={(event) => startCollectionItemDrag(event, item)}
                  onDragEnd={resetCollectionItemDraggable}
                  onMouseDown={handleCollectionItemMouseDown}
                  onMouseUp={resetCollectionItemDraggable}
                  onClick={(event) => {
                    if (wasMediaPointerDrag(event)) return;
                    event.stopPropagation();
                    if (item.resolvedUrl && (item.kind === "image" || item.kind === "video")) {
                      openMediaLightbox({
                        src: item.resolvedUrl,
                        title: item.name || data.label,
                        kind: item.kind,
                        nodeUid: String(data.uid),
                      });
                    } else openCollectionEditor();
                  }}
                  style={{ minHeight: 0, padding: 0, border: "none", background: "transparent", cursor: "pointer", overflow: "hidden", borderRadius: 7 }}
                >
                  {item.kind === "image" && item.resolvedUrl ? (
                    <img src={item.resolvedUrl} alt={item.name || ""} loading="lazy" draggable={false} onDragStart={(event) => event.preventDefault()} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                  ) : (
                    <span style={{ width: "100%", height: "100%", display: "grid", placeItems: "center", background: tintBg("#0D9488", 7), color: MUTED }}>
                      <AttachmentIcon kind={item.kind} size={18} />
                    </span>
                  )}
                </button>
              ))}
              {collectionDisplayFiles.slice(0, 3).map((item, index) => (
                <button
                  key={`file-${item.uri}-${index}`}
                  type="button"
                  title={`${item.name || item.uri}${pickLocale(locale, "（按住 Alt 拖出为独立节点）", " (Hold Alt to drag out as standalone node)")}`}
                  draggable={false}
                  onDragStart={(event) => startCollectionItemDrag(event, item)}
                  onDragEnd={resetCollectionItemDraggable}
                  onMouseDown={handleCollectionItemMouseDown}
                  onMouseUp={resetCollectionItemDraggable}
                  onClick={(event) => {
                    if (wasMediaPointerDrag(event)) return;
                    event.stopPropagation();
                    openCollectionEditor();
                  }}
                  style={{ minHeight: 0, padding: 0, border: "none", background: "transparent", cursor: "pointer", overflow: "hidden", borderRadius: 7 }}
                >
                  <span style={{ width: "100%", height: "100%", display: "grid", placeItems: "center", background: tintBg("#0D9488", 7), color: MUTED }}>
                    <AttachmentIcon kind={item.kind} size={18} />
                  </span>
                </button>
              ))}
            </div>
          ) : collectionPreviewFamily === "document" ? (
            <div style={{ flex: 1, minHeight: 0, overflow: "auto", display: "grid", gap: 3 }}>
              {collectionDisplayFiles.slice(0, 12).map((item, index) => (
                <button
                  key={`${item.uri}-${index}`}
                  type="button"
                  title={`${item.uri}${pickLocale(locale, "（按住 Alt 拖出为独立节点）", " (Hold Alt to drag out as standalone node)")}`}
                  draggable={false}
                  onDragStart={(event) => startCollectionItemDrag(event, item)}
                  onDragEnd={resetCollectionItemDraggable}
                  onMouseDown={handleCollectionItemMouseDown}
                  onMouseUp={resetCollectionItemDraggable}
                  onClick={(event) => {
                    if (wasMediaPointerDrag(event)) return;
                    event.stopPropagation();
                    openCollectionEditor();
                  }}
                  style={{ display: "flex", alignItems: "center", gap: 5, padding: "3px 5px", borderRadius: 6, border: `1px solid ${LINE}`, background: NODE_BG, color: INK, fontSize: 8.5, textAlign: "left", cursor: "pointer", minWidth: 0 }}
                >
                  <AttachmentIcon kind={item.kind} size={11} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.name || item.uri}</span>
                </button>
              ))}
            </div>
          ) : (
            <div style={{ flex: 1, minHeight: 0, overflow: "hidden", display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 6 }}>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 3, alignContent: "start" }}>
                {collectionDisplayMedia.slice(0, 4).map((item, index) => (
                  <button
                    key={`${item.uri}-${index}`}
                    type="button"
                    title={`${item.name || item.uri}${pickLocale(locale, "（按住 Alt 拖出为独立节点）", " (Hold Alt to drag out as standalone node)")}`}
                    draggable={false}
                    onDragStart={(event) => startCollectionItemDrag(event, item)}
                    onDragEnd={resetCollectionItemDraggable}
                    onMouseDown={handleCollectionItemMouseDown}
                    onMouseUp={resetCollectionItemDraggable}
                    onClick={(event) => {
                      if (wasMediaPointerDrag(event)) return;
                      event.stopPropagation();
                      if (item.resolvedUrl && (item.kind === "image" || item.kind === "video")) {
                        openMediaLightbox({ src: item.resolvedUrl, title: item.name || data.label, kind: item.kind, nodeUid: String(data.uid) });
                      } else openCollectionEditor();
                    }}
                    style={{ height: 36, padding: 0, border: "none", background: "transparent", borderRadius: 6, overflow: "hidden", cursor: "pointer" }}
                  >
                    {item.kind === "image" && item.resolvedUrl ? (
                      <img src={item.resolvedUrl} alt={item.name || ""} loading="lazy" draggable={false} onDragStart={(event) => event.preventDefault()} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                    ) : (
                      <span style={{ width: "100%", height: "100%", display: "grid", placeItems: "center", background: tintBg("#0D9488", 7), color: MUTED }}>
                        <AttachmentIcon kind={item.kind} size={14} />
                      </span>
                    )}
                  </button>
                ))}
              </div>
              <div style={{ minHeight: 0, overflow: "auto", display: "grid", gap: 2 }}>
                {collectionDisplayFiles.slice(0, 6).map((item, index) => (
                  <button
                    key={`${item.uri}-${index}`}
                    type="button"
                    title={`${item.uri}${pickLocale(locale, "（按住 Alt 拖出为独立节点）", " (Hold Alt to drag out as standalone node)")}`}
                    draggable={false}
                    onDragStart={(event) => startCollectionItemDrag(event, item)}
                    onDragEnd={resetCollectionItemDraggable}
                    onMouseDown={handleCollectionItemMouseDown}
                    onMouseUp={resetCollectionItemDraggable}
                    onClick={(event) => {
                      if (wasMediaPointerDrag(event)) return;
                      event.stopPropagation();
                      openCollectionEditor();
                    }}
                    style={{ display: "flex", alignItems: "center", gap: 4, padding: "1px 3px", border: "none", background: "transparent", color: MUTED, fontSize: 8, textAlign: "left", cursor: "pointer", minWidth: 0 }}
                  >
                    <AttachmentIcon kind={item.kind} size={9} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.name || item.uri}</span>
                  </button>
                ))}
                {collectionDisplayMedia.length === 0 && collectionDisplayFiles.length === 0 ? null : null}
              </div>
            </div>
          )}
        </div>
  );
}
