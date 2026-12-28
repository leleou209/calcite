import type { DecisionGateMode, DecisionGateProviderKind } from "../../../types.ts";
import { pickLocale } from "../../../lib/i18n.ts";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import type { InspectorCtx } from "../useInspectorNodeState.ts";
import { asRecord } from "../inspector-helpers.tsx";

export function NodeGateAndCollectionSection({ ctx }: { ctx: InspectorCtx }) {
  const {
    locale, selectedNode, topology, transport, draft, decisionGateConfig,
    setDecisionGateConfig, draftOutputContract, isDecisionGateRouter, attentionJoinConfig, setAttentionJoinConfig, incomingEdgeCount,
    showAttentionJoinEditor, decisionStatus, decisionTestInput, setDecisionTestInput, decisionTestBusy, setDecisionTestBusy,
    decisionTestResult, setDecisionTestResult, collectionConfig, setCollectionConfig
  } = ctx;

  return (
    <>
                      {isDecisionGateRouter && (() => {
                        const dgEnabled = decisionGateConfig.enabled !== false;
                        const dgMode: DecisionGateMode = decisionGateConfig.mode === "choice" ? "choice" : "sparse_noul";
                        const dgProvider: DecisionGateProviderKind =
                          decisionGateConfig.provider === "google" ||
                          decisionGateConfig.provider === "openrouter" ||
                          decisionGateConfig.provider === "ollama" ||
                          decisionGateConfig.provider === "llm_fallback"
                            ? decisionGateConfig.provider
                            : "auto";
                        const wiredRoutes = Object.values(topology.edges)
                          .filter((e) => e.enabled && e.from === selectedNode.uid && e.kind === "conditional" && e.conditionRoute && e.conditionRoute !== "*")
                          .map((e) => String(e.conditionRoute));
                        const declaredRoutes = Array.isArray(draftOutputContract.routes)
                          ? (draftOutputContract.routes as unknown[]).map((r) => String(r)).filter((r) => r && r !== "*")
                          : [];
                        const routeList = [...new Set([...wiredRoutes, ...declaredRoutes])];
                        const criteriaMap = (decisionGateConfig.branchCriteria ?? {}) as Record<string, string>;
                        return (
                          <div
                            className="field schema-field"
                            data-testid="inspector-decision-gate-editor"
                            style={{
                              display: "grid",
                              gap: 8,
                              padding: "10px 11px",
                              borderRadius: 10,
                              border: "1px solid color-mix(in srgb, var(--accent) 42%, var(--border))",
                              background: "color-mix(in srgb, var(--accent) 6%, var(--surface-2))",
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                              <span className="eyebrow" style={{ margin: 0 }}>
                                {pickLocale(locale, "SYSTEM ONE · 神经决策门控", "SYSTEM ONE · DECISION GATE")}
                              </span>
                              {decisionStatus && (
                                <span
                                  style={{
                                    fontSize: 10.5,
                                    padding: "1px 7px",
                                    borderRadius: 999,
                                    border: "1px solid var(--border)",
                                    background: "var(--surface-1)",
                                    color: decisionStatus.available ? "var(--accent)" : "var(--text-3)",
                                  }}
                                >
                                  {decisionStatus.available
                                    ? `${decisionStatus.activeProvider}/${decisionStatus.activeModel}`
                                    : pickLocale(locale, "未配决策模型 · 自动回退 LLM", "Fallback LLM")}
                                </span>
                              )}
                            </div>
                            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, cursor: "pointer" }}>
                              <input
                                type="checkbox"
                                data-testid="inspector-decision-gate-enabled"
                                checked={dgEnabled}
                                onChange={(ev) => setDecisionGateConfig({ enabled: ev.target.checked }, { immediate: true })}
                              />
                              <span>
                                {pickLocale(
                                  locale,
                                  "启用校准决策模型（零输出 Token · 校准概率选择性激活）",
                                  "Enable Calibrated Decision Model (0 output tokens · probabilistic routing)",
                                )}
                              </span>
                            </label>
                            {dgEnabled && (
                              <>
                                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                                  <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                    {pickLocale(locale, "门控模式", "Gate Mode")}
                                    <CalciteSelect
                                      compact
                                      testId="inspector-decision-gate-mode"
                                      value={dgMode}
                                      onValueChange={(v) =>
                                        setDecisionGateConfig(
                                          { mode: v === "choice" ? "choice" : "sparse_noul" },
                                          { immediate: true },
                                        )
                                      }
                                      options={[
                                        { value: "sparse_noul", label: pickLocale(locale, "稀疏多路激活 (Noul)", "Sparse Multi (Noul)") },
                                        { value: "choice", label: pickLocale(locale, "互斥单选 (Choice)", "Single Select (Choice)") },
                                      ]}
                                    />
                                  </label>
                                  <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                    {pickLocale(locale, "决策模型渠道", "Decision Provider")}
                                    <CalciteSelect
                                      compact
                                      testId="inspector-decision-gate-provider"
                                      value={dgProvider}
                                      onValueChange={(v) =>
                                        setDecisionGateConfig(
                                          { provider: v as DecisionGateProviderKind },
                                          { immediate: true },
                                        )
                                      }
                                      options={[
                                        { value: "auto", label: pickLocale(locale, "自动优先 (Google → Jev)", "Auto (Google → Jev)") },
                                        { value: "google", label: "Google gemini-decision-1" },
                                        { value: "openrouter", label: "OpenRouter Jev" },
                                        { value: "ollama", label: "Ollama clef-flash" },
                                        { value: "llm_fallback", label: pickLocale(locale, "回退常规 LLM", "Fallback LLM") },
                                      ]}
                                    />
                                  </label>
                                </div>
                                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 6 }}>
                                  <label style={{ display: "grid", gap: 3, fontSize: 11 }}>
                                    {pickLocale(locale, "激活阈值", "Threshold")}
                                    <input
                                      type="number"
                                      step="0.05"
                                      min="0.05"
                                      max="0.99"
                                      data-testid="inspector-decision-gate-threshold"
                                      value={Number(decisionGateConfig.threshold ?? 0.65)}
                                      onChange={(ev) => setDecisionGateConfig({ threshold: Number(ev.target.value) })}
                                    />
                                  </label>
                                  <label style={{ display: "grid", gap: 3, fontSize: 11 }}>
                                    {pickLocale(locale, "Top-K (0不限)", "Top-K (0=all)")}
                                    <input
                                      type="number"
                                      step="1"
                                      min="0"
                                      max="16"
                                      data-testid="inspector-decision-gate-topk"
                                      value={Number(decisionGateConfig.topK ?? 0)}
                                      onChange={(ev) => setDecisionGateConfig({ topK: Number(ev.target.value) })}
                                    />
                                  </label>
                                  <label style={{ display: "grid", gap: 3, fontSize: 11 }}>
                                    {pickLocale(locale, "最低置信", "Min Conf")}
                                    <input
                                      type="number"
                                      step="0.05"
                                      min="0"
                                      max="0.99"
                                      data-testid="inspector-decision-gate-minconf"
                                      value={Number(decisionGateConfig.minConfidence ?? 0.45)}
                                      onChange={(ev) => setDecisionGateConfig({ minConfidence: Number(ev.target.value) })}
                                    />
                                  </label>
                                </div>
                                {routeList.length > 0 && (
                                  <div style={{ display: "grid", gap: 4 }}>
                                    <span style={{ fontSize: 11, color: "var(--text-2)", fontWeight: 600 }}>
                                      {pickLocale(locale, "分支语义说明（帮决策模型精准打分）", "Branch Criteria (Semantic Hints)")}
                                    </span>
                                    {routeList.map((rKey) => (
                                      <div key={rKey} style={{ display: "grid", gridTemplateColumns: "78px 1fr", gap: 6, alignItems: "center" }}>
                                        <span className="mono" style={{ fontSize: 11, color: "var(--text-2)", overflow: "hidden", textOverflow: "ellipsis" }}>
                                          {rKey}
                                        </span>
                                        <input
                                          value={criteriaMap[rKey] ?? ""}
                                          placeholder={pickLocale(locale, `何时唤醒「${rKey}」…`, `When to activate "${rKey}"...`)}
                                          onChange={(ev) =>
                                            setDecisionGateConfig({
                                              branchCriteria: { ...criteriaMap, [rKey]: ev.target.value },
                                            })
                                          }
                                        />
                                      </div>
                                    ))}
                                  </div>
                                )}
                                <div style={{ display: "grid", gap: 5, paddingTop: 4, borderTop: "1px dashed var(--border)" }}>
                                  <div style={{ display: "flex", gap: 6 }}>
                                    <input
                                      style={{ flex: 1 }}
                                      data-testid="inspector-decision-test-input"
                                      value={decisionTestInput}
                                      placeholder={pickLocale(locale, "输入样例测试各支路实时校准概率…", "Enter sample input to test probabilities...")}
                                      onChange={(ev) => setDecisionTestInput(ev.target.value)}
                                    />
                                    <button
                                      type="button"
                                      className="btn small"
                                      data-testid="inspector-decision-test-btn"
                                      disabled={decisionTestBusy || !decisionTestInput.trim() || routeList.length === 0}
                                      onClick={() => {
                                        setDecisionTestBusy(true);
                                        void transport
                                          .rpc<{
                                            ok: boolean;
                                            activatedRoutes?: string[];
                                            routeScores?: Record<string, number>;
                                            reason?: string;
                                            latencyMs?: number;
                                          }>("decision.test_router", {
                                            input: decisionTestInput.trim(),
                                            routes: routeList,
                                            config: decisionGateConfig,
                                            nodePersona: String(draft.persona ?? ""),
                                          })
                                          .then((res) => setDecisionTestResult(res))
                                          .catch((err) =>
                                            setDecisionTestResult({
                                              ok: false,
                                              reason: err instanceof Error ? err.message : String(err),
                                            }),
                                          )
                                          .finally(() => setDecisionTestBusy(false));
                                      }}
                                    >
                                      {decisionTestBusy ? pickLocale(locale, "试算中…", "Testing…") : pickLocale(locale, "试算概率", "Test")}
                                    </button>
                                  </div>
                                  {decisionTestResult && (
                                    <div style={{ fontSize: 11, color: "var(--text-2)", lineHeight: 1.5, background: "var(--surface-1)", padding: "6px 8px", borderRadius: 7, border: "1px solid var(--border)" }}>
                                      <div>{decisionTestResult.reason}</div>
                                    </div>
                                  )}
                                </div>
                              </>
                            )}
                          </div>
                        );
                      })()}
                      {showAttentionJoinEditor && (() => {
                        const attEnabled = Boolean(attentionJoinConfig.enabled);
                        return (
                          <div
                            className="field schema-field"
                            data-testid="inspector-attention-join-editor"
                            style={{
                              display: "grid",
                              gap: 7,
                              padding: "9px 10px",
                              borderRadius: 10,
                              border: "1px solid color-mix(in srgb, var(--green) 40%, var(--border))",
                              background: "color-mix(in srgb, var(--green) 6%, var(--surface-2))",
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                              <span className="eyebrow" style={{ margin: 0 }}>
                                {pickLocale(locale, "SYSTEM ONE · 注意力汇聚 (ATTENTION)", "SYSTEM ONE · ATTENTION JOIN")}
                              </span>
                              <span style={{ fontSize: 10.5, color: "var(--text-3)" }}>
                                {pickLocale(locale, `${incomingEdgeCount} 条入边`, `${incomingEdgeCount} inputs`)}
                              </span>
                            </div>
                            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, cursor: "pointer" }}>
                              <input
                                type="checkbox"
                                data-testid="inspector-attention-join-enabled"
                                checked={attEnabled}
                                onChange={(ev) => setAttentionJoinConfig({ enabled: ev.target.checked }, { immediate: true })}
                              />
                              <span>
                                {pickLocale(
                                  locale,
                                  "按相关性动态裁剪多路输入（高分原文 / 中分摘要 / 低分屏蔽）",
                                  "Prune multi-inputs by relevance (Full / Summary / Masked)",
                                )}
                              </span>
                            </label>
                            {attEnabled && (
                              <>
                                <label style={{ display: "grid", gap: 3, fontSize: 11 }}>
                                  {pickLocale(locale, "关注目标 Query（留空自动取本节点标题与人设）", "Attention Query (defaults to node label & persona)")}
                                  <input
                                    data-testid="inspector-attention-join-query"
                                    value={String(attentionJoinConfig.query ?? "")}
                                    placeholder={pickLocale(locale, "例如：仅保留与本次故障定位直接相关的日志与根因线索…", "e.g., Keep only root-cause logs relevant to this bug...")}
                                    onChange={(ev) => setAttentionJoinConfig({ query: ev.target.value })}
                                  />
                                </label>
                                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 6 }}>
                                  <label style={{ display: "grid", gap: 3, fontSize: 11 }}>
                                    {pickLocale(locale, "原文线 (0~3)", "Full >= (0~3)")}
                                    <input
                                      type="number"
                                      step="0.2"
                                      min="0.5"
                                      max="3"
                                      value={Number(attentionJoinConfig.highThreshold ?? 2.0)}
                                      onChange={(ev) => setAttentionJoinConfig({ highThreshold: Number(ev.target.value) })}
                                    />
                                  </label>
                                  <label style={{ display: "grid", gap: 3, fontSize: 11 }}>
                                    {pickLocale(locale, "摘要线 (0~3)", "Summary >=")}
                                    <input
                                      type="number"
                                      step="0.2"
                                      min="0.1"
                                      max="2.9"
                                      value={Number(attentionJoinConfig.midThreshold ?? 1.0)}
                                      onChange={(ev) => setAttentionJoinConfig({ midThreshold: Number(ev.target.value) })}
                                    />
                                  </label>
                                  <label style={{ display: "grid", gap: 3, fontSize: 11 }}>
                                    {pickLocale(locale, "摘要字数", "Summary chars")}
                                    <input
                                      type="number"
                                      step="40"
                                      min="80"
                                      max="2000"
                                      value={Number(attentionJoinConfig.summaryMaxChars ?? 280)}
                                      onChange={(ev) => setAttentionJoinConfig({ summaryMaxChars: Number(ev.target.value) })}
                                    />
                                  </label>
                                </div>
                              </>
                            )}
                          </div>
                        );
                      })()}
                      {draft.collection && (
                        <div
                          className="field schema-field"
                          data-testid="inspector-collection-editor"
                          style={{
                            display: "grid",
                            gap: 7,
                            padding: "9px 10px",
                            borderRadius: 10,
                            border: "1px solid color-mix(in srgb, var(--green) 38%, var(--border))",
                            background: "color-mix(in srgb, var(--green) 7%, var(--surface-2))",
                          }}
                        >
                          <span className="eyebrow" style={{ margin: 0 }}>
                            {pickLocale(locale, "集合节点 · 只存引用", "COLLECTION · REFERENCES ONLY")}
                          </span>
                          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                            <span
                              data-testid="inspector-collection-kind"
                              style={{
                                padding: "1px 8px",
                                borderRadius: 999,
                                fontSize: 9,
                                fontWeight: 700,
                                color: "color-mix(in srgb, var(--green) 78%, var(--text-1))",
                                background: "color-mix(in srgb, var(--green) 13%, var(--surface-1))",
                                border: "1px solid color-mix(in srgb, var(--green) 35%, var(--border))",
                              }}
                            >
                              {collectionConfig.kind === "album"
                                ? "相册"
                                : collectionConfig.kind === "document"
                                  ? "文档篮"
                                  : collectionConfig.kind === "basket"
                                    ? "产物篮"
                                    : collectionConfig.kind === "folder"
                                      ? "文件夹"
                                      : "资源栏"}
                            </span>
                            <span style={{ fontSize: 10, color: "var(--text-2)" }}>
                              {Array.isArray(collectionConfig.items) ? collectionConfig.items.length : 0} 项
                            </span>
                          </div>
                          <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                            {pickLocale(locale, "集合标题", "Collection Title")}
                            <input
                              data-testid="inspector-collection-title"
                              value={String(collectionConfig.title ?? "")}
                              onChange={(event) => setCollectionConfig({ title: event.target.value })}
                            />
                          </label>
                          {collectionConfig.kind === "folder" && (
                            <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                              {pickLocale(locale, "绑定目录 URI", "Folder URI")}
                              <input
                                data-testid="inspector-collection-folder-uri"
                                className="mono"
                                value={String(asRecord(collectionConfig.folder)?.uri ?? "")}
                                placeholder="mount://workspace/outputs/images"
                                onChange={(event) =>
                                  setCollectionConfig({
                                    folder: { ...(asRecord(collectionConfig.folder) ?? {}), uri: event.target.value },
                                  })
                                }
                              />
                            </label>
                          )}
                          {collectionConfig.kind === "basket" && (
                            <div style={{ display: "grid", gap: 6 }}>
                              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                {pickLocale(locale, "清单落盘路径", "Manifest Path")}
                                <input
                                  data-testid="inspector-collection-output-path"
                                  className="mono"
                                  value={String(collectionConfig.outputPath ?? "")}
                                  placeholder="outputs/collection/manifest.md"
                                  onChange={(event) => setCollectionConfig({ outputPath: event.target.value })}
                                />
                              </label>
                              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
                                <input
                                  type="checkbox"
                                  data-testid="inspector-collection-save-manifest"
                                  checked={collectionConfig.saveManifest !== false}
                                  onChange={(event) => setCollectionConfig({ saveManifest: event.target.checked })}
                                />
                                {pickLocale(locale, "运行后保存清单", "Save manifest after run")}
                              </label>
                            </div>
                          )}
                          <button
                            type="button"
                            data-testid="inspector-collection-open-editor"
                            onClick={() => {
                              if (!selectedNode) return;
                              window.dispatchEvent(
                                new CustomEvent("calcite:open-collection-editor", {
                                  detail: { nodeUid: selectedNode.uid },
                                }),
                              );
                            }}
                            style={{ width: "fit-content" }}
                          >
                            {pickLocale(locale, "打开集合编辑器", "Open Collection Editor")}
                          </button>
                          <p className="hint" style={{ margin: 0 }}>
                            {pickLocale(
                              locale,
                              "相册收媒体、文档篮收 Office/PDF/文本；混合篮全收。集合只存路径引用，不复制文件。",
                              "Album accepts media, document basket accepts Office/PDF/text; mixed baskets accept all. References only.",
                            )}
                          </p>
                        </div>
                      )}
    </>
  );
}
