/**
 * Vault 右侧大纲 / 反链 / 出链 / 修订历史面板（迁自 VaultWorkspacePage.tsx，U09 内部拆分）。
 */
import { CopyReference } from "../../../components/VaultCatalog.tsx";
import { vaultReference } from "../../../components/vault-catalog.ts";
import {
  formatRelTime,
  tierLabel,
  type VaultOutlineView,
  type VaultReadView,
  type VaultRevisionView,
  type VaultSelectionTarget,
} from "./vault-types.ts";

export function VaultInspectorPane({
  L,
  isZh,
  readData,
  outlineData,
  revisions,
  navigate,
  openWikiTarget,
  onJumpToLine,
  handleRollback,
}: {
  L: (zh: string, en: string) => string;
  isZh: boolean;
  readData: VaultReadView;
  outlineData: VaultOutlineView | null;
  revisions: VaultRevisionView[];
  navigate: (next: VaultSelectionTarget | null) => void;
  openWikiTarget: (raw: string) => void;
  onJumpToLine?: (line: number, headingText?: string) => void;
  handleRollback: (rev: number) => Promise<void>;
}) {
  return (
    <aside className="vault-inspector" data-testid="vault-inspector">
      <section className="vault-insp-block">
        <h4>{L("文件属性", "Properties")}</h4>
        <div className="vault-prop-grid">
          <span>{L("重要度", "Tier")}</span>
          <strong>{tierLabel(readData.meta.tier, isZh)}</strong>
          <span>{L("格式", "Format")}</span>
          <strong className="mono">{readData.meta.format.toUpperCase()}</strong>
          <span>{L("累计调用", "Hits")}</span>
          <strong>{readData.meta.hits}</strong>
          <span>{L("修订版本", "Revision")}</span>
          <strong>rev {readData.meta.revision}</strong>
          <span>{L("最近更新", "Updated")}</span>
          <strong>{formatRelTime(readData.meta.updatedAt, isZh)}</strong>
          {readData.meta.updatedBy && (
            <>
              <span>{L("记录者", "By")}</span>
              <strong>{readData.meta.updatedBy}</strong>
            </>
          )}
        </div>
        <CopyReference label={L("复制固定版本引用", "Copy pinned reference")} value={vaultReference(readData.meta, true)} />
      </section>

      {outlineData?.headings && outlineData.headings.length > 0 && (
        <section className="vault-insp-block" data-testid="vault-outline-panel">
          <h4>{L("文档大纲", "Outline")}</h4>
          <div className="vault-outline-list">
            {outlineData.headings.map((h, i) => (
              <button
                key={`${h.line}-${i}`}
                type="button"
                className="vault-outline-item"
                data-testid={`vault-outline-item-${h.line}`}
                style={{
                  paddingLeft: `${(h.level - 1) * 10}px`,
                  background: "transparent",
                  border: "none",
                  width: "100%",
                  textAlign: "left",
                  cursor: "pointer",
                  paddingTop: 2,
                  paddingBottom: 2,
                }}
                onClick={() => onJumpToLine?.(h.line, h.text)}
              >
                <span>{h.text}</span>
                <small>L{h.line}</small>
              </button>
            ))}
          </div>
        </section>
      )}

      <section className="vault-insp-block" data-testid="vault-backlinks-panel">
        <h4>
          {L("反向链接", "Backlinks")} <small>({readData.backlinks.length})</small>
        </h4>
        {readData.backlinks.length === 0 ? (
          <div className="vault-insp-empty">{L("暂无其他笔记引用此文件", "No incoming backlinks yet")}</div>
        ) : (
          <div className="vault-link-list">
            {readData.backlinks.map((bl, idx) => (
              <button
                key={`${bl.sourcePath}-${idx}`}
                type="button"
                className="vault-link-card"
                onClick={() => navigate({ kind: "global", path: bl.sourcePath })}
              >
                <strong>{bl.sourceTitle}</strong>
                <span>{bl.snippet}</span>
              </button>
            ))}
          </div>
        )}
      </section>

      {readData.outgoingLinks.length > 0 && (
        <section className="vault-insp-block">
          <h4>
            {L("出链", "Outgoing Links")} <small>({readData.outgoingLinks.length})</small>
          </h4>
          <div className="vault-link-list">
            {readData.outgoingLinks.map((ol) => (
              <button
                key={ol.raw}
                type="button"
                className="vault-link-card"
                data-testid={`vault-outgoing-link-${ol.raw}`}
                onClick={() => openWikiTarget(ol.resolvedPath ?? ol.raw)}
              >
                <strong>[[{ol.raw}]]</strong>
                <span>{ol.resolvedPath ? ol.resolvedPath : L("点击一键创建笔记", "Click to create note")}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      <section className="vault-insp-block" data-testid="vault-history-panel">
        <h4>
          {L("修订历史", "Revision History")} <small>({revisions.length})</small>
        </h4>
        {revisions.length === 0 ? (
          <div className="vault-insp-empty">
            {L("每次更新会自动留存快照供一键回滚", "Revision snapshots appear automatically on updates")}
          </div>
        ) : (
          <div className="vault-history-list">
            {revisions.map((rev) => (
              <div key={rev.revision} className="vault-history-row">
                <div>
                  <strong>rev {rev.revision}</strong>
                  <span>
                    {rev.savedBy ? `${rev.savedBy} · ` : ""}
                    {formatRelTime(rev.savedAt, isZh)}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn small"
                  data-testid={`vault-rollback-rev-${rev.revision}`}
                  onClick={() => void handleRollback(rev.revision)}
                >
                  {L("回滚", "Restore")}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </aside>
  );
}
