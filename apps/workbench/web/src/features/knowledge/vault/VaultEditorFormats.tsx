/**
 * Vault 多格式编辑区（Markdown / CSV / KV / TXT，迁自 VaultWorkspacePage.tsx，U09 内部拆分）。
 */
import { useEffect, useRef } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { IconPlus, UiIcon } from "../../../components/icons.tsx";
import {
  preprocessWikiLinks,
  type VaultFormat,
  type VaultKvRecordView,
  type VaultSelectionTarget,
} from "./vault-types.ts";

export function VaultEditorFormats({
  L,
  activeFormat,
  selection,
  mdMode,
  csvMode,
  kvMode,
  draftContent,
  setDraftContent,
  setDirty,
  openWikiTarget,
  jumpToLineRequest,
  csvTable,
  updateCsv,
  kvDoc,
  newKvKey,
  setNewKvKey,
  newKvVal,
  setNewKvVal,
  newKvNote,
  setNewKvNote,
  kvFilter,
  setKvFilter,
  handleAddKvRow,
  persistKvEntries,
}: {
  L: (zh: string, en: string) => string;
  activeFormat: VaultFormat;
  selection: Extract<VaultSelectionTarget, { kind: "global" | "project" }>;
  mdMode: "split" | "preview" | "source";
  csvMode: "grid" | "source";
  kvMode: "table" | "source";
  draftContent: string;
  setDraftContent: (val: string) => void;
  setDirty: (val: boolean) => void;
  openWikiTarget: (raw: string) => void;
  jumpToLineRequest?: { line: number; text?: string; nonce: number } | null;
  csvTable: { headers: string[]; rows: string[][] } | null;
  updateCsv: (headers: string[], rows: string[][]) => void;
  kvDoc: { schemaVersion: 1; description?: string; entries: Record<string, VaultKvRecordView> } | null;
  newKvKey: string;
  setNewKvKey: (v: string) => void;
  newKvVal: string;
  setNewKvVal: (v: string) => void;
  newKvNote: string;
  setNewKvNote: (v: string) => void;
  kvFilter: string;
  setKvFilter: (v: string) => void;
  handleAddKvRow: () => Promise<void>;
  persistKvEntries: (entries: Record<string, VaultKvRecordView>, description?: string) => Promise<void>;
}) {
  const mdTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mdPreviewRef = useRef<HTMLDivElement | null>(null);
  const draftContentRef = useRef(draftContent);
  draftContentRef.current = draftContent;

  useEffect(() => {
    if (!jumpToLineRequest || activeFormat !== "md") return;
    const targetLine = Math.max(1, jumpToLineRequest.line);
    const lines = draftContentRef.current.split(/\r?\n/);
    const clampedIdx = Math.min(targetLine - 1, Math.max(0, lines.length - 1));

    const ta = mdTextareaRef.current;
    if (ta) {
      let startOffset = 0;
      for (let i = 0; i < clampedIdx; i += 1) startOffset += (lines[i]?.length ?? 0) + 1;
      const endOffset = startOffset + (lines[clampedIdx]?.length ?? 0);
      ta.focus();
      ta.setSelectionRange(startOffset, endOffset);
      const lineHeight = parseFloat(window.getComputedStyle(ta).lineHeight) || 21;
      ta.scrollTop = Math.max(0, clampedIdx * lineHeight - 24);
    }

    const previewEl = mdPreviewRef.current;
    if (previewEl) {
      const targetText = jumpToLineRequest.text?.trim();
      const headingEls = Array.from(previewEl.querySelectorAll("h1, h2, h3, h4, h5, h6"));
      let matchedEl: Element | undefined;
      if (targetText && headingEls.length > 0) {
        let sameTextBefore = 0;
        for (let i = 0; i < clampedIdx; i += 1) {
          const m = (lines[i] ?? "").trim().match(/^#{1,6}\s+(.+)$/);
          if (m && m[1]?.trim() === targetText) sameTextBefore += 1;
        }
        const candidates = headingEls.filter((el) => (el.textContent ?? "").trim() === targetText);
        matchedEl = candidates[sameTextBefore] ?? candidates[0];
      }
      if (matchedEl) {
        matchedEl.scrollIntoView({ behavior: "smooth", block: "start" });
      } else {
        previewEl.scrollTop = Math.round((clampedIdx / Math.max(1, lines.length)) * previewEl.scrollHeight);
      }
    }
  }, [jumpToLineRequest, activeFormat]);

  return (
    <div className="vault-editor-body">
      {activeFormat === "md" && (
        <div className={`vault-md-layout is-${mdMode}`} data-testid="vault-md-viewer">
          {(mdMode === "source" || mdMode === "split") && (
            <textarea
              ref={mdTextareaRef}
              className="vault-code-textarea"
              data-testid="vault-md-editor"
              value={draftContent}
              readOnly={selection.kind === "project" && selection.relPath !== ".calcite/environment.md"}
              onChange={(e) => {
                setDraftContent(e.target.value);
                setDirty(true);
              }}
              placeholder={L("使用 Markdown 书写，支持 [[文件名]] 双向链接与 #标签…", "Write in Markdown with [[wikilinks]] and #tags…")}
            />
          )}
          {(mdMode === "preview" || mdMode === "split") && (
            <div ref={mdPreviewRef} className="vault-md-preview" data-testid="vault-md-preview">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  a: ({ href, children }) => {
                    if (href?.startsWith("#vault-link=")) {
                      const target = decodeURIComponent(href.slice("#vault-link=".length));
                      return (
                        <button
                          type="button"
                          className="vault-wikilink-pill"
                          data-testid={`vault-wikilink-${target}`}
                          onClick={() => openWikiTarget(target)}
                        >
                          {children}
                        </button>
                      );
                    }
                    return (
                      <a href={href} target="_blank" rel="noreferrer">
                        {children}
                      </a>
                    );
                  },
                }}
              >
                {preprocessWikiLinks(draftContent || L("*（空笔记）*", "*(Empty note)*"))}
              </ReactMarkdown>
            </div>
          )}
        </div>
      )}

      {activeFormat === "csv" && (
        <div className="vault-csv-wrap" data-testid="vault-csv-viewer">
          {csvMode === "source" || !csvTable ? (
            <textarea
              className="vault-code-textarea"
              value={draftContent}
              onChange={(e) => {
                setDraftContent(e.target.value);
                setDirty(true);
              }}
            />
          ) : (
            <>
              <div className="vault-csv-toolbar">
                <span>
                  {csvTable.headers.length} {L("列", "cols")} · {csvTable.rows.length} {L("行", "rows")}
                </span>
                <div className="vault-csv-toolbar-btns">
                  <button
                    type="button"
                    className="btn small"
                    data-testid="vault-csv-add-row"
                    onClick={() => updateCsv(csvTable.headers, [...csvTable.rows, csvTable.headers.map(() => "")])}
                  >
                    <IconPlus size={11} /> {L("添加行", "Add Row")}
                  </button>
                  <button
                    type="button"
                    className="btn small"
                    onClick={() =>
                      updateCsv(
                        [...csvTable.headers, `${L("列", "Col")} ${csvTable.headers.length + 1}`],
                        csvTable.rows.map((r) => [...r, ""]),
                      )
                    }
                  >
                    <IconPlus size={11} /> {L("添加列", "Add Col")}
                  </button>
                </div>
              </div>
              <div className="vault-grid-scroll">
                <table className="vault-csv-table">
                  <thead>
                    <tr>
                      <th className="vault-csv-idx">#</th>
                      {csvTable.headers.map((h, ci) => (
                        <th key={ci}>
                          <input
                            type="text"
                            value={h}
                            onChange={(e) => {
                              const next = [...csvTable.headers];
                              next[ci] = e.target.value;
                              updateCsv(next, csvTable.rows);
                            }}
                          />
                        </th>
                      ))}
                      <th className="vault-csv-act" />
                    </tr>
                  </thead>
                  <tbody>
                    {csvTable.rows.map((row, ri) => (
                      <tr key={ri}>
                        <td className="vault-csv-idx">{ri + 1}</td>
                        {csvTable.headers.map((_h, ci) => (
                          <td key={ci}>
                            <input
                              type="text"
                              value={row[ci] ?? ""}
                              onChange={(e) => {
                                const nextRows = csvTable.rows.map((r, idx) =>
                                  idx === ri ? r.map((c, cIdx) => (cIdx === ci ? e.target.value : c)) : r,
                                );
                                updateCsv(csvTable.headers, nextRows);
                              }}
                            />
                          </td>
                        ))}
                        <td className="vault-csv-act">
                          <button
                            type="button"
                            className="vault-icon-del"
                            title={L("删除该行", "Delete row")}
                            onClick={() => updateCsv(csvTable.headers, csvTable.rows.filter((_, idx) => idx !== ri))}
                          >
                            <UiIcon name="close" size={11} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {activeFormat === "kv" && (
        <div className="vault-kv-wrap" data-testid="vault-kv-viewer">
          {kvMode === "source" || !kvDoc ? (
            <textarea
              className="vault-code-textarea"
              value={draftContent}
              onChange={(e) => {
                setDraftContent(e.target.value);
                setDirty(true);
              }}
            />
          ) : (
            <>
              <div className="vault-kv-add-bar">
                <input
                  type="text"
                  className="kb-search-input"
                  data-testid="vault-kv-new-key"
                  value={newKvKey}
                  onChange={(e) => setNewKvKey(e.target.value)}
                  placeholder={L("键名（如 default.export_dir）", "Key (e.g. default.export_dir)")}
                />
                <input
                  type="text"
                  className="kb-search-input"
                  data-testid="vault-kv-new-val"
                  value={newKvVal}
                  onChange={(e) => setNewKvVal(e.target.value)}
                  placeholder={L("值（文本 / 数字 / 布尔 / JSON）", "Value (string / number / bool / JSON)")}
                />
                <input
                  type="text"
                  className="kb-search-input"
                  value={newKvNote}
                  onChange={(e) => setNewKvNote(e.target.value)}
                  placeholder={L("备注（可选）", "Note (optional)")}
                />
                <button type="button" className="btn small primary" data-testid="vault-kv-add-btn" onClick={() => void handleAddKvRow()}>
                  <IconPlus size={12} /> {L("写入键值", "Set KV")}
                </button>
              </div>
              <div className="vault-kv-filter-row">
                <input
                  type="text"
                  className="kb-search-input"
                  value={kvFilter}
                  onChange={(e) => setKvFilter(e.target.value)}
                  placeholder={L("筛选键名、值或备注…", "Filter keys, values, or notes…")}
                />
                <span>
                  {Object.keys(kvDoc.entries).length} {L("组键值", "keys")}
                </span>
              </div>
              <div className="vault-kv-list">
                {Object.entries(kvDoc.entries)
                  .filter(([k, rec]) => {
                    const q = kvFilter.trim().toLowerCase();
                    if (!q) return true;
                    return `${k} ${JSON.stringify(rec.value)} ${rec.note ?? ""}`.toLowerCase().includes(q);
                  })
                  .map(([k, rec]) => {
                    const valStr = typeof rec.value === "string" ? rec.value : JSON.stringify(rec.value);
                    const valType = Array.isArray(rec.value) ? "array" : typeof rec.value;
                    return (
                      <div key={k} className="vault-kv-row" data-testid={`vault-kv-row-${k}`}>
                        <div className="vault-kv-key-col">
                          <strong className="mono">{k}</strong>
                          <span className="vault-kv-type">{valType}</span>
                        </div>
                        <div className="vault-kv-val-col">
                          <code className="vault-kv-val-code">{valStr}</code>
                          {rec.note && <span className="vault-kv-note">{rec.note}</span>}
                        </div>
                        <button
                          type="button"
                          className="vault-icon-del"
                          title={L("删除该键", "Delete key")}
                          onClick={() => {
                            const next = { ...kvDoc.entries };
                            delete next[k];
                            void persistKvEntries(next, kvDoc.description);
                          }}
                        >
                          <UiIcon name="trash" size={12} />
                        </button>
                      </div>
                    );
                  })}
              </div>
            </>
          )}
        </div>
      )}

      {activeFormat === "txt" && (
        <div className="vault-txt-wrap" data-testid="vault-txt-viewer">
          <div className="vault-txt-status">
            <span>{draftContent.split(/\r?\n/).length} {L("行", "lines")}</span>
            <span>{draftContent.length} {L("字符", "chars")}</span>
          </div>
          <textarea
            className="vault-code-textarea"
            value={draftContent}
            onChange={(e) => {
              setDraftContent(e.target.value);
              setDirty(true);
            }}
          />
        </div>
      )}
    </div>
  );
}
