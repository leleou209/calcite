import { AttachmentIcon, IconBranch, IconDiff, IconPin, UiIcon } from "../../../components/icons.tsx";
import { dispatchOpenWorkspaceFile } from "../../../features/editor-kernels/editor-ai-events.ts";
import { openMediaLightbox } from "../../../lib/media-preview.ts";
import { pickLocale } from "../../../lib/i18n.ts";
import { MarkdownView } from "../../../components/MarkdownField.tsx";
import { NodeIoPane } from "../../../components/NodeIoPane.tsx";
import { resolveNodeDisplayName } from "../../../lib/ui-labels.ts";
import type { InspectorCtx } from "../useInspectorNodeState.ts";
import { formatRunStatusLocalized, formatAssuranceLocalized, formatVerdictLocalized, formatDurationLocalized, formatRoundLabelLocalized, formatNodeRoundArtifactLocalized, formatUpstreamArtifactLocalized } from "../inspector-helpers.tsx";

export function NodeRunResultSection({ ctx, resolveAttachmentPreviewUrl }: { ctx: InspectorCtx; resolveAttachmentPreviewUrl: (uri: string) => string | null; }) {
  const {
    props, locale, selectedNode, topology, entries, entryIndex,
    setEntryIndex, draft, isComposingRef, editingFocusRef, prefabsById, prefab,
    currentEntry, nodeError, effectivePortsCount, setDraftPath, revertField, nodeClass,
    sinkConfig, cleanTab
  } = ctx;

  return (
    <>
      {cleanTab === "io" && (
        <NodeIoPane
          node={selectedNode}
          prefab={prefab}
          prefabs={props.prefabs}
          topology={topology}
          ports={draft.ports}
          nodeClass={nodeClass}
          isBoard={effectivePortsCount.isBoard}
          sourceMode={draft.source?.mode}
          onChangePorts={(nextPorts) => {
            if (nextPorts === undefined) {
              void revertField("ports");
            } else {
              // 若用户正在输入端口名/ID（文本框聚焦中），暂存草稿等失焦落盘；点击增删/下拉则立即保存。
              setDraftPath("ports", nextPorts, { immediate: !editingFocusRef.current && !isComposingRef.current });
            }
          }}
        />
      )}

      {cleanTab === "slots" && nodeClass === "delivery" && (
        <div className="insp-pane" data-testid="inspector-delivery-preview">
          {nodeError && (
            <div className="run-error-box" data-testid="inspector-node-error" role="alert">
              <strong>{pickLocale(locale, "交付失败原因", "Delivery Failure")}</strong>
              <pre>{nodeError}</pre>
            </div>
          )}
          <section className="insp-section" style={{ display: "grid", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
              <div className="round-tabs" style={{ margin: 0 }}>
                {entries.length === 0 ? (
                  <span className="hint">{pickLocale(locale, "尚无交付产出", "No delivery output yet")}</span>
                ) : entries.map((entry, index) => (
                  <button key={entry.entry} className={entryIndex === index ? "on" : ""} onClick={() => setEntryIndex(index)} title={formatRunStatusLocalized(entry.status, locale)}>
                    {formatRoundLabelLocalized(entry.entry, locale)}
                  </button>
                ))}
              </div>
              <div style={{ display: "flex", gap: 5 }}>
                {currentEntry?.output?.content && (
                  <button
                    type="button"
                    className="btn tiny primary"
                    data-testid="delivery-copy-content-btn"
                    onClick={() => {
                      void navigator.clipboard?.writeText(currentEntry.output.content).then(
                        () => props.interactionStore.notify(pickLocale(locale, "已复制最新交付内容", "Copied delivery content"), "success"),
                        () => props.interactionStore.notify(pickLocale(locale, "复制失败，请手动选中复制", "Copy failed; please copy manually"), "warn"),
                      );
                    }}
                  >
                    {pickLocale(locale, "复制内容", "Copy")}
                  </button>
                )}
                {entries.length > 0 && (
                  <button
                    type="button"
                    className="btn tiny ghost"
                    onClick={() => props.interactionStore.openModal("clear", { nodeUid: selectedNode.uid })}
                  >
                    {pickLocale(locale, "清空记录", "Clear")}
                  </button>
                )}
              </div>
            </div>

            {Boolean(currentEntry?.artifactRefs?.length || (sinkConfig.writeFile === true && sinkConfig.outputPath)) && (
              <div
                data-testid="delivery-artifact-badge"
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  flexWrap: "wrap",
                  padding: "6px 9px",
                  borderRadius: 8,
                  background: "color-mix(in srgb, var(--green) 12%, var(--surface-2))",
                  border: "1px solid color-mix(in srgb, var(--green) 42%, var(--border))",
                  color: "var(--text-1)",
                  fontSize: 11,
                }}
              >
                <strong style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><UiIcon name="save" size={11} /> {pickLocale(locale, "已保存文件路径", "Saved File Path")}</strong>
                <span className="mono" style={{ wordBreak: "break-all" }}>
                  {currentEntry?.artifactRefs?.[0]?.path ?? String(sinkConfig.outputPath ?? "")}
                </span>
                <button
                  type="button"
                  className="btn tiny ghost"
                  data-testid="delivery-artifact-open-editor"
                  onClick={() => {
                    const targetPath = currentEntry?.artifactRefs?.[0]?.path ?? String(sinkConfig.outputPath ?? "");
                    if (targetPath) dispatchOpenWorkspaceFile({ path: targetPath });
                  }}
                >
                  <UiIcon name="external-link" size={10} /> {pickLocale(locale, "编辑器打开", "Open in Editor")}
                </button>
              </div>
            )}

            {currentEntry ? (
              <>
                {Array.isArray(currentEntry.output.attachments) && currentEntry.output.attachments.length > 0 && (
                  <div data-testid="delivery-attachments-gallery" style={{ display: "grid", gap: 6 }}>
                    <span className="field-label" style={{ margin: 0 }}>
                      {pickLocale(locale, `媒体 / 附件产物 (${currentEntry.output.attachments.length})`, `Media / Attachments (${currentEntry.output.attachments.length})`)}
                    </span>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(112px, 1fr))", gap: 8 }}>
                      {currentEntry.output.attachments.map((att, idx) => {
                        const url = resolveAttachmentPreviewUrl(att.uri);
                        return (
                          <div
                            key={att.id || `${att.uri}-${idx}`}
                            style={{
                              borderRadius: 8,
                              border: "1px solid var(--border)",
                              background: "var(--surface-2)",
                              overflow: "hidden",
                              display: "grid",
                            }}
                          >
                            {att.kind === "image" && url ? (
                              <img src={url} alt={att.name ?? att.uri} onClick={() => openMediaLightbox({ src: url, title: att.name ?? att.uri, kind: "image", nodeUid: selectedNode.uid })} style={{ width: "100%", height: 96, objectFit: "cover", display: "block", cursor: "zoom-in" }} />
                            ) : att.kind === "video" && url ? (
                              <video src={url} controls playsInline style={{ width: "100%", height: 96, objectFit: "cover", background: "#141416" }} />
                            ) : att.kind === "audio" && url ? (
                              <div style={{ padding: 6 }}>
                                <audio src={url} controls style={{ width: "100%" }} />
                              </div>
                            ) : (
                              <div style={{ padding: "12px 8px", textAlign: "center", fontSize: 18 }}>
                                <AttachmentIcon kind={att.kind} size={12} />
                              </div>
                            )}
                            <span
                              title={att.uri}
                              style={{
                                padding: "4px 6px",
                                fontSize: 10,
                                color: "var(--text-1)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                borderTop: "1px solid var(--border)",
                              }}
                            >
                              {att.name ?? att.uri}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="slot-block" style={{ margin: 0 }}>
                  <span className="subtle" style={{ display: "block", marginBottom: 6 }}>
                    {formatNodeRoundArtifactLocalized(resolveNodeDisplayName(selectedNode.uid, topology, prefabsById), currentEntry.entry, locale)}
                  </span>
                  {sinkConfig.previewMode === "json" || sinkConfig.previewMode === "text" || sinkConfig.previewMode === "raw" ? (
                    <pre style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                      {(() => {
                        const raw = currentEntry.output.content ?? "";
                        if (sinkConfig.previewMode === "json") {
                          try {
                            return JSON.stringify(JSON.parse(raw), null, 2);
                          } catch {
                            return raw;
                          }
                        }
                        return raw;
                      })()}
                    </pre>
                  ) : (
                    <MarkdownView content={currentEntry.output.content ?? ""} emptyText={pickLocale(locale, "暂无内容", "Empty")} />
                  )}
                </div>
              </>
            ) : (
              <p className="hint">
                {pickLocale(locale, "运行流程后，最终产物与上游媒体附件将直接在此交付台呈现。", "Final deliverables and upstream media attachments will appear here after running the workflow.")}
              </p>
            )}
          </section>
        </div>
      )}

      {cleanTab === "slots" && nodeClass !== "delivery" && (
        <div className="insp-pane">
          {nodeError && (
            <div className="run-error-box" data-testid="inspector-node-error" role="alert">
              <strong>{pickLocale(locale, "运行失败原因", "Failure Reason")}</strong>
              <pre>{nodeError}</pre>
            </div>
          )}
          <section className="insp-section">
            <div className="round-tabs">
              {entries.length === 0 ? (
                <span className="hint">{pickLocale(locale, "尚未执行", "Not run yet")}</span>
              ) : entries.map((entry, index) => (
                <button key={entry.entry} className={entryIndex === index ? "on" : ""} onClick={() => setEntryIndex(index)} title={formatRunStatusLocalized(entry.status, locale)}>
                  {formatRoundLabelLocalized(entry.entry, locale)}{entry.status === "rejected" ? pickLocale(locale, "（已打回）", " (Rejected)") : ""}
                </button>
              ))}
            </div>
            {currentEntry ? (
              <>
                <div className="slot-meta">
                  <span className={`status ${currentEntry.status}`}>{formatRunStatusLocalized(currentEntry.status, locale)}</span>
                  <span className={`assurance ${currentEntry.assurance}`}>{formatAssuranceLocalized(currentEntry.assurance, locale)}</span>
                  <span>{currentEntry.cost ? `$${currentEntry.cost.estimatedUsd.toFixed(3)}` : "—"}</span>
                  <span>{currentEntry.cost ? formatDurationLocalized(currentEntry.cost.durationMs, locale) : ""}</span>
                </div>
                <h3>{pickLocale(locale, "输入", "Inputs")}</h3>
                {Object.entries(currentEntry.inputsByEdge).map(([edgeId, input]) => {
                  const upLabel = resolveNodeDisplayName(input.fromNodeUid, topology, prefabsById);
                  return (
                    <div className="slot-block" key={edgeId}>
                      <span className="subtle">{formatUpstreamArtifactLocalized(upLabel, input.fromEntry, locale)}</span>
                      <MarkdownView compact content={input.content ?? ""} emptyText={pickLocale(locale, "暂无内容", "Empty")} />
                    </div>
                  );
                })}
                <h3>{pickLocale(locale, "输出", "Output")}</h3>
                <div className="slot-block">
                  {currentEntry.output.verdict && <span className={`verdict ${currentEntry.output.verdict}`}>{formatVerdictLocalized(currentEntry.output.verdict, locale)}</span>}
                  {currentEntry.output.reason && <p className="warn-text">{currentEntry.output.reason}</p>}
                  <MarkdownView compact content={currentEntry.output.content ?? ""} emptyText={pickLocale(locale, "暂无内容", "Empty")} />
                  {currentEntry.output.conditions && (
                    <ul className="conditions">
                      {currentEntry.output.conditions.map((condition) => (
                        <li key={condition.criterion} className={String(condition.met)} style={{ display: "flex", alignItems: "flex-start", gap: 4 }}>
                          <span style={{ display: "inline-flex", marginTop: 1 }}>
                            <UiIcon name={condition.met === true ? "check-circle" : condition.met === "unverifiable" ? "help" : "x-circle"} size={10} />
                          </span>
                          {condition.criterion}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </>
            ) : (
              <p className="hint">
                {pickLocale(locale, "运行后将在此展示该节点的输出结果与轮次记录。", "Outputs and round history for this node will appear here after running.")}
              </p>
            )}
          </section>

          <section className="insp-section">
            <h3>{pickLocale(locale, "快捷操作", "Quick Actions")}</h3>
            <div className="action-grid">
              <button className="btn small" onClick={() => props.interactionStore.openModal("pin", { nodeUid: selectedNode.uid, entry: currentEntry?.entry })}>
                <IconPin size={12} /> {pickLocale(locale, "修改并锁定结果", "Edit & Pin")}
              </button>
              <button className="btn small" onClick={() => props.interactionStore.openModal("replay", { nodeUid: selectedNode.uid })}>
                <IconDiff size={12} /> {pickLocale(locale, "从此节点重做下游", "Replay Downstream")}
              </button>
              <button className="btn small" onClick={() => props.interactionStore.openModal("fork", { nodeUid: selectedNode.uid, entry: currentEntry?.entry })}>
                <IconBranch size={12} /> {pickLocale(locale, "从这里新建分支试跑", "Fork Branch Here")}
              </button>
              <button className="btn small warn" onClick={() => props.interactionStore.openModal("clear", { nodeUid: selectedNode.uid })}>
                {pickLocale(locale, "清空历史输出", "Clear History")}
              </button>
            </div>
            <button
              className="btn small ghost"
              onClick={() => {
                const path = currentEntry?.artifactRefs?.[0]?.path;
                const snapRefA = currentEntry?.workspaceSnapBefore;
                const snapRefB = currentEntry?.workspaceSnapAfter;
                if (!snapRefA || !snapRefB) {
                  props.interactionStore.notify(
                    pickLocale(locale, "该轮输出没有工作区备份，无法显示文件修改对比", "No workspace snapshot available for this round"),
                    "warn",
                  );
                  return;
                }
                props.interactionStore.openModal("artifact-diff", { path: path ?? "", snapRefA, snapRefB });
              }}
            >
              {pickLocale(locale, "查看文件修改对比", "View File Diff")}
            </button>
          </section>
        </div>
      )}
    </>
  );
}
