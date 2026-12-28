/**
 * 历史消息标注卡片条 & 助手回复 `[[ref:N]]` 可点击编号渲染（§7.3）。
 */
import { useMemo } from "react";
import {
  formatOrdinalBadge,
  parseRefTokensStreaming,
  type SelectionRef,
  type StoredSelection,
} from "../../lib/conversation-annotations.ts";
import "./annotations.css";

export interface HistorySelectionCardsProps {
  selection: StoredSelection;
  visionDelivery?: "none" | "textOnly" | "requested" | "failed";
  onInspect: (item: SelectionRef) => void;
  onCompare?: () => void;
  onRequote?: (item: SelectionRef) => void;
}

export function HistorySelectionCards(props: HistorySelectionCardsProps) {
  const { selection, visionDelivery, onInspect, onCompare, onRequote } = props;
  if (!selection.items.length) return null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 6 }} data-testid="history-selection-cards">
      <div className="ann-cards">
        {selection.items.map((item) => (
          <div
            key={item.id}
            className="ann-card is-history"
            data-testid={`history-selection-card-${item.ordinal}`}
            style={{ cursor: "pointer" }}
            onClick={() => onInspect(item)}
          >
            <span className="ann-badge">{formatOrdinalBadge(item.ordinal)}</span>
            <div className="ann-card-main">
              <span className="ann-card-title">{item.snapshot.label}</span>
              {item.snapshot.excerpt && (
                <span className="ann-card-sub">
                  “{item.snapshot.excerpt.replace(/\s+/g, " ").slice(0, 36)}”
                </span>
              )}
            </div>
            {onRequote && (
              <button
                type="button"
                className="ann-icon-btn"
                title="再次引用到新草稿"
                onClick={(e) => {
                  e.stopPropagation();
                  onRequote(item);
                }}
              >
                再引
              </button>
            )}
          </div>
        ))}
      </div>
      <div className="ann-history-meta" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10.5, color: "var(--text-3)", flexWrap: "wrap" }}>
        <span>已收录</span>
        {visionDelivery === "textOnly" && <span>· 图片未发给模型（仅发文字）</span>}
        {visionDelivery === "requested" && <span>· 已向模型请求附图</span>}
        {visionDelivery === "failed" && <span>· 模型请求失败</span>}
        {selection.items.length >= 2 && onCompare && (
          <button type="button" className="ann-icon-btn" onClick={onCompare}>
            并排回看
          </button>
        )}
      </div>
    </div>
  );
}

export interface RefCitationBarProps {
  text: string;
  items: ReadonlyArray<SelectionRef>;
  streaming?: boolean;
  onClickRef: (item: SelectionRef) => void;
}

/** 提取助手回复中本轮合法的 `[[ref:N]]` 编号，提供可点击回看胶囊条（不破坏 Markdown 渲染）。 */
export function RefCitationBar(props: RefCitationBarProps) {
  const { text, items, streaming = false, onClickRef } = props;
  const referenced = useMemo(() => {
    if (items.length === 0) return [];
    const byOrd = new Map(items.map((it) => [it.ordinal, it]));
    const { segments } = parseRefTokensStreaming(text, new Set(byOrd.keys()), streaming);
    const seen = new Set<number>();
    const out: SelectionRef[] = [];
    for (const seg of segments) {
      if (seg.type === "ref" && !seen.has(seg.ordinal)) {
        seen.add(seg.ordinal);
        const found = byOrd.get(seg.ordinal);
        if (found) out.push(found);
      }
    }
    return out;
  }, [text, items, streaming]);

  if (referenced.length === 0) return null;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap", marginTop: 6 }} data-testid="assistant-ref-citations">
      <span style={{ fontSize: 11, color: "var(--text-3)" }}>本轮引用：</span>
      {referenced.map((item) => (
        <button
          key={item.id}
          type="button"
          className="ann-ref-pill"
          data-testid={`assistant-ref-pill-${item.ordinal}`}
          title={`${item.snapshot.label} — 点击查看快照并定位原处`}
          onClick={() => onClickRef(item)}
        >
          {formatOrdinalBadge(item.ordinal)} {item.snapshot.label}
        </button>
      ))}
    </div>
  );
}
