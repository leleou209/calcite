/**
 * 会话标注快照预览与并排对比弹窗（§1.2 / §7.1 / §8.1）：
 * - 先展示发送时的冻结快照（图片通过 assistant.get_selection_image 按需加载，关闭释放 Object URL）；
 * - 提供「原处定位」与「再次引用」动作；
 * - 多条时支持并排对比查看。
 */
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { DaemonTransport } from "../../api/transport.ts";
import {
  formatOrdinalBadge,
  type LocateResult,
  type SelectionImagePayload,
  type SelectionRef,
} from "../../lib/conversation-annotations.ts";
import "./annotations.css";

export interface SelectionSnapshotModalProps {
  items: SelectionRef[];
  activeItemId?: string;
  compareMode?: boolean;
  /** 若查看的是已发送的历史消息，传入 graphId / threadId / messageId 以便按需拉取图片。 */
  historySource?: { graphId: string; threadId: string; messageId: string };
  /** 若查看的是未发送草稿，直接传内存 blobs。 */
  draftBlobs?: Record<string, string>;
  transport: DaemonTransport;
  onReveal?: (item: SelectionRef) => Promise<LocateResult> | LocateResult;
  onRequote?: (item: SelectionRef) => void;
  onClose: () => void;
}

function base64ToObjectUrl(base64: string, mime: string): string {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const blob = new Blob([bytes], { type: mime });
  return URL.createObjectURL(blob);
}

export function SelectionSnapshotModal(props: SelectionSnapshotModalProps) {
  const { items, activeItemId, compareMode = false, historySource, draftBlobs, transport, onReveal, onRequote, onClose } = props;
  const [viewCompare, setViewCompare] = useState(compareMode && items.length >= 2);
  const [selectedId, setSelectedId] = useState(activeItemId ?? items[0]?.id ?? "");
  const [imageUrls, setImageUrls] = useState<Record<string, string>>({});
  const [imageErrors, setImageErrors] = useState<Record<string, string>>({});
  const [locateNotice, setLocateNotice] = useState<string | null>(null);

  const visibleItems = viewCompare ? items : items.filter((i) => i.id === selectedId).slice(0, 1);

  useEffect(() => {
    let alive = true;
    const createdUrls: string[] = [];

    const loadAll = async () => {
      const nextUrls: Record<string, string> = {};
      const nextErrors: Record<string, string> = {};
      const digestsToLoad: Array<{ digest: string; mime: string }> = [];
      const seen = new Set<string>();
      for (const item of visibleItems) {
        for (const ev of item.snapshot.images) {
          if (seen.has(ev.digest)) continue;
          seen.add(ev.digest);
          digestsToLoad.push({ digest: ev.digest, mime: ev.mime });
        }
      }

      for (const { digest, mime } of digestsToLoad) {
        if (draftBlobs?.[digest]) {
          const url = base64ToObjectUrl(draftBlobs[digest]!, mime);
          createdUrls.push(url);
          nextUrls[digest] = url;
          continue;
        }
        if (historySource) {
          try {
            const res = await transport.rpc<SelectionImagePayload>("assistant.get_selection_image", {
              graphId: historySource.graphId,
              threadId: historySource.threadId,
              messageId: historySource.messageId,
              digest,
            });
            if (!alive) return;
            const url = base64ToObjectUrl(res.base64, res.mime);
            createdUrls.push(url);
            nextUrls[digest] = url;
          } catch (err) {
            nextErrors[digest] = (err as Error).message || "预览已丢失，可重新选取";
          }
        }
      }
      if (!alive) {
        for (const u of createdUrls) URL.revokeObjectURL(u);
        return;
      }
      setImageUrls(nextUrls);
      setImageErrors(nextErrors);
    };

    void loadAll();
    return () => {
      alive = false;
      for (const u of createdUrls) URL.revokeObjectURL(u);
    };
  }, [draftBlobs, historySource, transport, viewCompare, selectedId, items]);

  const handleReveal = async (item: SelectionRef) => {
    if (!onReveal) return;
    setLocateNotice("正在定位原处…");
    try {
      const status = await onReveal(item);
      if (status === "exact") {
        setLocateNotice("已精准定位到原处");
        onClose();
      } else if (status === "relocated") {
        setLocateNotice("原文位置有变，已按上下文重新定位");
        onClose();
      } else if (status === "ambiguous") {
        setLocateNotice("检测到多处相同匹配，请参考当前冻结快照人工确认");
      } else if (status === "denied") {
        setLocateNotice("原件访问权限已撤销，当前仅展示会话快照");
      } else {
        setLocateNotice("原对象已变更或关闭，当前展示发送时的冻结快照");
      }
    } catch (err) {
      setLocateNotice(`定位失败：${(err as Error).message}`);
    }
  };

  const modalNode = (
    <div className="ann-modal-backdrop" data-testid="selection-snapshot-modal" onClick={onClose}>
      <div className="ann-modal" onClick={(e) => e.stopPropagation()}>
        <div className="ann-modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 13 }}>标注快照回看</strong>
            {items.length >= 2 && (
              <button
                type="button"
                className={`ann-pill ${viewCompare ? "is-active" : ""}`}
                onClick={() => setViewCompare((v) => !v)}
              >
                {viewCompare ? "单条查看" : "并排对比"}
              </button>
            )}
            {!viewCompare && items.length > 1 && (
              <div style={{ display: "flex", gap: 4 }}>
                {items.map((it) => (
                  <button
                    key={it.id}
                    type="button"
                    className={`ann-pill ${it.id === selectedId ? "is-active" : ""}`}
                    onClick={() => setSelectedId(it.id)}
                  >
                    {formatOrdinalBadge(it.ordinal)}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button type="button" className="ann-icon-btn" aria-label="关闭快照" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="ann-modal-body">
          {locateNotice && <div className="ann-warn">{locateNotice}</div>}
          <div className={viewCompare ? "ann-compare-grid" : ""}>
            {visibleItems.map((item) => (
              <div key={item.id} className="ann-compare-cell">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    <span className="ann-badge">{formatOrdinalBadge(item.ordinal)}</span>
                    <strong style={{ fontSize: 12.5 }}>{item.snapshot.label}</strong>
                    {item.assetIsolation === "cropOnly" && <span className="ann-pill">仅局部</span>}
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    {onReveal && (
                      <button
                        type="button"
                        className="btn tiny"
                        data-testid={`snapshot-reveal-${item.ordinal}`}
                        onClick={() => void handleReveal(item)}
                      >
                        原处定位
                      </button>
                    )}
                    {onRequote && (
                      <button
                        type="button"
                        className="btn tiny primary"
                        data-testid={`snapshot-requote-${item.ordinal}`}
                        onClick={() => {
                          onRequote(item);
                          onClose();
                        }}
                      >
                        再次引用
                      </button>
                    )}
                  </div>
                </div>

                {item.instruction && (
                  <div style={{ fontSize: 12, color: "var(--text-1)" }}>
                    <strong>局部要求：</strong>
                    {item.instruction}
                  </div>
                )}

                {item.snapshot.excerpt && (
                  <pre
                    style={{
                      margin: 0,
                      padding: "8px 10px",
                      borderRadius: 8,
                      background: "var(--surface-1)",
                      border: "1px solid var(--border)",
                      fontSize: 12,
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word",
                      maxHeight: 220,
                      overflow: "auto",
                    }}
                  >
                    {item.snapshot.excerpt}
                  </pre>
                )}

                {item.snapshot.images.map((ev) => (
                  <div key={ev.digest} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: 11, color: "var(--text-2)" }}>
                      {ev.role === "overview" ? "概览（含编号）" : ev.role === "markup" ? "画板裁片" : "无覆盖局部裁片"} · {ev.width}×{ev.height}
                    </span>
                    {imageUrls[ev.digest] ? (
                      <img src={imageUrls[ev.digest]} alt={item.snapshot.label} className="ann-snapshot-img" />
                    ) : imageErrors[ev.digest] ? (
                      <div className="ann-warn">
                        第{formatOrdinalBadge(item.ordinal)}处预览已丢失：{imageErrors[ev.digest]}
                      </div>
                    ) : (
                      <div style={{ fontSize: 11, color: "var(--text-3)" }}>正在加载快照图片…</div>
                    )}
                  </div>
                ))}

                <div style={{ fontSize: 11, color: "var(--text-3)" }}>
                  来源：{item.origin.kind}
                  {item.origin.kind === "asset" && item.assetIsolation !== "cropOnly" ? ` · ${item.origin.uri}` : ""}
                  {item.target.kind === "slideObject" ? ` · shapePath=${item.target.shapePath.join("/")}` : ""}
                  {" · "}版本 {item.revision.slice(0, 12)}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modalNode, document.body) : modalNode;
}
