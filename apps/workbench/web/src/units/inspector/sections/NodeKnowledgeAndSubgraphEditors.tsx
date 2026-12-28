import type { KnowledgeEntry, KnowledgeNodeConfig, KnowledgeStoreKind, PortDef, QuotaLoopConfig } from "../../../types.ts";
import { IconPlus, UiIcon } from "../../../components/icons.tsx";
import { pickLocale } from "../../../lib/i18n.ts";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { LibraryNodeEditor } from "../../../components/LibraryNodeEditor.tsx";
import { MarkdownField, MarkdownView } from "../../../components/MarkdownField.tsx";
import { isChamberBusUid, isChamberNode } from "../../../lib/port-wiring.ts";
import type { InspectorCtx } from "../useInspectorNodeState.ts";
import { asRecord, lineText, splitLines } from "../inspector-helpers.tsx";

export function createKnowledgeAndSubgraphRenderers(ctx: InspectorCtx) {
  const {
    locale, selectedNode, topology, server, transport, draft,
    rawListFields, setRawListFields, knNewTitle, setKnNewTitle, knNewContent, setKnNewContent,
    knNewAvoidRule, setKnNewAvoidRule, effectivePortsCount, setDraftPath, classSpec, subgraphConfig,
    knowledgeConfig, verifierConfig, setKnowledgeConfig, setVerifierConfig
  } = ctx;

  const renderKnowledgeEditor = () => {
    const storeKind: KnowledgeStoreKind = knowledgeConfig.storeKind ?? "rag";
    if (storeKind === "library" || storeKind === "cabinet") {
      return (
        <LibraryNodeEditor
          key={selectedNode.uid}
          transport={transport}
          config={knowledgeConfig}
          onChange={(patch) => setKnowledgeConfig(patch, { immediate: true })}
        />
      );
    }
    const entriesList: KnowledgeEntry[] = Array.isArray(knowledgeConfig.entries) ? knowledgeConfig.entries : [];

    const addKnowledgeEntry = (): void => {
      const title = knNewTitle.trim();
      const content = knNewContent.trim();
      if (!title && !content) return;
      const entry: KnowledgeEntry = {
        id: `kn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        title: title || content.slice(0, 24),
        content: content || title,
        ...(storeKind === "mistake_book" && knNewAvoidRule.trim() ? { avoidRule: knNewAvoidRule.trim() } : {}),
        updatedAt: Date.now(),
      };
      setKnowledgeConfig({ entries: [...entriesList, entry] }, { immediate: true });
      setKnNewTitle("");
      setKnNewContent("");
      setKnNewAvoidRule("");
    };

    const removeKnowledgeEntry = (id: string): void => {
      setKnowledgeConfig({ entries: entriesList.filter((item) => item.id !== id) }, { immediate: true });
    };

    return (
      <div className="field schema-field" data-testid="inspector-knowledge-editor" style={{ display: "grid", gap: 9 }}>
        <span className="field-label">{pickLocale(locale, "容器类型", "Store Type")}</span>
        <CalciteSelect
          value={storeKind}
          testId="inspector-knowledge-kind"
          ariaLabel={pickLocale(locale, "知识库容器类型", "Knowledge Store Type")}
          options={[
            { value: "rag", label: pickLocale(locale, "文档检索（按关键词查找相关内容）", "Document Retrieval (RAG)") },
            { value: "memory", label: pickLocale(locale, "记忆仓库（持久规则与历史上下文）", "Memory Store (Persistent Context)") },
            { value: "workspace_dir", label: pickLocale(locale, "环境文件目录（工作区/外部文件夹索引）", "Workspace Directory Index") },
            { value: "mistake_book", label: pickLocale(locale, "错题本（避坑清单与失败教训沉淀）", "Mistake Book (Lessons & Guardrails)") },
          ]}
          onValueChange={(next) =>
            setKnowledgeConfig({ storeKind: next as KnowledgeStoreKind }, { immediate: true })
          }
        />

        {(storeKind === "rag" || storeKind === "workspace_dir") && (
          <div style={{ display: "grid", gap: 4 }}>
            <span className="field-label">{pickLocale(locale, "索引文件夹（每行一个项目路径）", "Indexed Folders (one path per line)")}</span>
            <textarea
              className="mono"
              rows={3}
              value={rawListFields["knowledge.sourceDirs"] ?? lineText(knowledgeConfig.sourceDirs)}
              placeholder={"docs\nmaterials/guidelines"}
              onChange={(event) => {
                const raw = event.target.value;
                setRawListFields((prev) => ({ ...prev, "knowledge.sourceDirs": raw }));
                setKnowledgeConfig({ sourceDirs: splitLines(raw) });
              }}
              onBlur={() => setRawListFields((prev) => { const next = { ...prev }; delete next["knowledge.sourceDirs"]; return next; })}
            />
          </div>
        )}

        {(storeKind === "memory" || storeKind === "mistake_book") && (
          <div style={{ display: "grid", gap: 6, padding: "8px 10px", borderRadius: 10, border: "1px solid var(--border)", background: "var(--surface-2)", color: "var(--text-1)" }}>
            <span className="field-label">{pickLocale(locale, "持久化存储文件", "Persistent Storage File")}</span>
            <input
              className="mono"
              value={String(knowledgeConfig.storagePath ?? ".calcite/knowledge/memory.json")}
              placeholder=".calcite/knowledge/mistake-book.json"
              onChange={(event) => setKnowledgeConfig({ storagePath: event.target.value })}
            />
            <label className="check-row">
              <input
                type="checkbox"
                checked={knowledgeConfig.allowWriteBack === true}
                onChange={(event) => setKnowledgeConfig({ allowWriteBack: event.target.checked }, { immediate: true })}
              />
              {pickLocale(locale, "允许上游输出自动沉淀回写", "Allow automatic writeback from upstream outputs")}
            </label>
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 112px", gap: 8 }}>
          <div style={{ display: "grid", gap: 4 }}>
            <span className="field-label">{pickLocale(locale, "检索方式", "Retrieval Mode")}</span>
            <CalciteSelect
              value={String(knowledgeConfig.retrievalMode ?? "keyword")}
              ariaLabel={pickLocale(locale, "检索方式", "Retrieval Mode")}
              options={[
                { value: "keyword", label: pickLocale(locale, "关键词匹配", "Keyword Match") },
                { value: "all", label: pickLocale(locale, "全部内容", "All Entries") },
                { value: "recent", label: pickLocale(locale, "最近条目", "Most Recent") },
              ]}
              onValueChange={(next) =>
                setKnowledgeConfig({ retrievalMode: next as KnowledgeNodeConfig["retrievalMode"] }, { immediate: true })
              }
            />
          </div>
          <div style={{ display: "grid", gap: 4 }}>
            <span className="field-label">{pickLocale(locale, "最多召回条数", "Top-K Limit")}</span>
            <input
              type="number"
              min={1}
              max={100}
              value={Number(knowledgeConfig.topK ?? 8)}
              onChange={(event) => setKnowledgeConfig({ topK: Math.max(1, Number(event.target.value) || 8) })}
            />
          </div>
        </div>

        {/* 条目管理列表 */}
        <div style={{ display: "grid", gap: 6, paddingTop: 6, borderTop: "1px solid var(--border)" }}>
          <span className="field-label" style={{ margin: 0 }}>
            {storeKind === "mistake_book"
              ? pickLocale(locale, "错题与避坑条目", "Mistakes & Guardrails")
              : pickLocale(locale, "内置条目", "Built-in Entries")} · {entriesList.length}
          </span>
          {entriesList.length > 0 && (
            <div data-testid="inspector-knowledge-entries" style={{ display: "grid", gap: 6 }}>
              {entriesList.map((item) => (
                <div
                  key={item.id}
                  style={{
                    padding: "7px 8px",
                    borderRadius: 8,
                    border: "1px solid var(--border)",
                    background: "var(--surface-1)",
                    color: "var(--text-1)",
                    display: "grid",
                    gap: 3,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <strong style={{ fontSize: 11.5 }}>{item.title}</strong>
                    <button type="button" className="link" onClick={() => removeKnowledgeEntry(item.id)}>
                      {pickLocale(locale, "删除", "Delete")}
                    </button>
                  </div>
                  <MarkdownView compact content={item.content} />
                  {item.avoidRule && (
                    <div style={{ fontSize: 10.5, color: "color-mix(in srgb, var(--red) 38%, var(--text-1))", background: "color-mix(in srgb, var(--coral) 12%, var(--surface-2))", border: "1px solid color-mix(in srgb, var(--coral) 35%, var(--border))", padding: "2px 6px", borderRadius: 6 }}>
                      {pickLocale(locale, `避坑规则：${item.avoidRule}`, `Avoid Rule: ${item.avoidRule}`)}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          <div style={{ display: "grid", gap: 5, padding: "8px 9px", borderRadius: 9, border: "1px dashed var(--border-strong)", background: "var(--surface-2)", color: "var(--text-1)" }}>
            <input
              data-testid="inspector-knowledge-new-title"
              value={knNewTitle}
              placeholder={
                storeKind === "mistake_book"
                  ? pickLocale(locale, "错题标题（如 接口超时未重试）", "Lesson title (e.g. Missing timeout retry)")
                  : pickLocale(locale, "条目标题", "Entry title")
              }
              onChange={(event) => setKnNewTitle(event.target.value)}
            />
            <MarkdownField
              compact
              data-testid="inspector-knowledge-new-content"
              ariaLabel={pickLocale(locale, "条目内容", "Entry Content")}
              rows={2}
              value={knNewContent}
              placeholder={pickLocale(locale, "条目内容 / 规范要点", "Entry content / guidelines")}
              onChange={(next) => setKnNewContent(next)}
            />
            {storeKind === "mistake_book" && (
              <input
                data-testid="inspector-knowledge-new-avoid"
                value={knNewAvoidRule}
                placeholder={pickLocale(locale, "避坑规则（禁止 / 必须……）", "Avoid rule (Never / Always…)")}
                onChange={(event) => setKnNewAvoidRule(event.target.value)}
              />
            )}
            <button
              type="button"
              className="btn tiny primary"
              data-testid="inspector-knowledge-add-entry"
              onClick={addKnowledgeEntry}
            >
              <IconPlus size={10} /> {pickLocale(locale, "添加条目", "Add Entry")}
            </button>
          </div>
        </div>
      </div>
    );
  };

  const renderQuotaLoopCard = () => {
    const quota: QuotaLoopConfig = {
      enabled: verifierConfig.quotaLoop?.enabled === true,
      targetCount: verifierConfig.quotaLoop?.targetCount ?? 3,
      maxRounds: verifierConfig.quotaLoop?.maxRounds ?? 5,
      refillPrompt: verifierConfig.quotaLoop?.refillPrompt ?? "",
    };
    const patchQuota = (next: Partial<QuotaLoopConfig>, immediate = false): void => {
      setVerifierConfig({ quotaLoop: { ...quota, ...next } }, { immediate });
    };
    return (
      <div
        className="field schema-field"
        data-testid="inspector-quota-loop"
        style={{
          display: "grid",
          gap: 7,
          padding: "9px 10px",
          borderRadius: 10,
          border: "1px solid color-mix(in srgb, var(--coral) 40%, var(--border))",
          background: "color-mix(in srgb, var(--coral) 8%, var(--surface-2))",
          color: "var(--text-1)",
        }}
      >
        <span className="field-label" style={{ color: "color-mix(in srgb, var(--coral) 38%, var(--text-1))", margin: 0 }}>
          {pickLocale(locale, "达标数量控制（凑够指定份数再继续）", "Quota Loop (Wait for Target Pass Count)")}
        </span>
        <label className="check-row" style={{ fontWeight: 600 }}>
          <input
            type="checkbox"
            data-testid="inspector-quota-loop-enabled"
            checked={quota.enabled}
            onChange={(event) => patchQuota({ enabled: event.target.checked }, true)}
          />
          {pickLocale(locale, "启用达标数量控制（不够自动补生成）", "Enable quota loop (auto-refill until target met)")}
        </label>
        {quota.enabled && (
          <>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <div style={{ display: "grid", gap: 4 }}>
                <span className="field-label">{pickLocale(locale, "目标达标数量", "Target Pass Count")}</span>
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={quota.targetCount}
                  onChange={(event) => patchQuota({ targetCount: Math.max(1, Number(event.target.value) || 1) })}
                />
              </div>
              <div style={{ display: "grid", gap: 4 }}>
                <span className="field-label">{pickLocale(locale, "最多补产轮次", "Max Refill Rounds")}</span>
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={quota.maxRounds}
                  onChange={(event) => patchQuota({ maxRounds: Math.max(1, Number(event.target.value) || 1) })}
                />
              </div>
            </div>
            <div style={{ display: "grid", gap: 4 }}>
              <span className="field-label">{pickLocale(locale, "不足配额时的补产提示", "Refill Prompt When Short")}</span>
              <MarkdownField
                compact
                ariaLabel={pickLocale(locale, "不足配额时的补产提示", "Refill Prompt When Short")}
                rows={2}
                value={quota.refillPrompt ?? ""}
                placeholder={pickLocale(
                  locale,
                  "例如：当前仅达标 {{passed}}/{{target}} 份，请基于已通过样例的优点继续生成差异化候选。",
                  "e.g. Only {{passed}}/{{target}} passed so far. Generate diverse new candidates building on passing strengths.",
                )}
                onChange={(next) => patchQuota({ refillPrompt: next })}
              />
            </div>
          </>
        )}
      </div>
    );
  };

  const renderSubgraphEditor = () => {
    const isChamber = isChamberNode(selectedNode, draft);
    const mapMode = draft.subgraph?.mapMode;
    const patchMapMode = (patch: Partial<NonNullable<typeof mapMode>>) => {
      const nextMap = {
        enabled: mapMode?.enabled ?? false,
        maxConcurrency: mapMode?.maxConcurrency ?? 4,
        onItemError: mapMode?.onItemError ?? ("fail_fast" as const),
        ...(mapMode?.inputJsonPath ? { inputJsonPath: mapMode.inputJsonPath } : {}),
        ...patch,
      };
      setDraftPath(
        "subgraph",
        {
          ...subgraphConfig,
          ...(isChamber ? { mode: "chamber" as const } : {}),
          inputMap: asRecord(subgraphConfig.inputMap),
          outputMap: asRecord(subgraphConfig.outputMap),
          mapMode: nextMap,
        },
        { immediate: true },
      );
    };
    const renderMapModeCard = () => (
      <div
        style={{
          marginTop: 8,
          padding: "8px 10px",
          borderRadius: 9,
          border: "1px solid var(--border)",
          background: "var(--surface-2)",
          display: "grid",
          gap: 6,
        }}
        data-testid="inspector-subgraph-map-mode"
      >
        <label className="check-row" style={{ fontWeight: 600, fontSize: 11.5 }}>
          <input
            type="checkbox"
            checked={mapMode?.enabled === true}
            onChange={(e) => patchMapMode({ enabled: e.target.checked })}
          />
          {pickLocale(locale, "动态并行映射（Map-Reduce · 对应 LangGraph Send）", "Dynamic Parallel Map-Reduce (LangGraph Send)")}
        </label>
        {mapMode?.enabled === true && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div style={{ display: "grid", gap: 4 }}>
              <span className="field-label">{pickLocale(locale, "最大并发数", "Max Concurrency")}</span>
              <input
                type="number"
                min={1}
                max={32}
                value={mapMode.maxConcurrency ?? 4}
                onChange={(e) => patchMapMode({ maxConcurrency: Math.max(1, Math.min(32, Number(e.target.value) || 4)) })}
              />
            </div>
            <div style={{ display: "grid", gap: 4 }}>
              <span className="field-label">{pickLocale(locale, "单项出错策略", "Item Error Policy")}</span>
              <CalciteSelect
                value={mapMode.onItemError ?? "fail_fast"}
                ariaLabel={pickLocale(locale, "单项出错策略", "Item Error Policy")}
                compact
                options={[
                  { value: "fail_fast", label: pickLocale(locale, "任一失败即中止", "Fail Fast") },
                  { value: "collect_partial", label: pickLocale(locale, "保留成功项继续", "Collect Partial") },
                ]}
                onValueChange={(v) => patchMapMode({ onItemError: v as "fail_fast" | "collect_partial" })}
              />
            </div>
          </div>
        )}
      </div>
    );

    if (isChamber) {
      const innerNodes = Object.values(draft.subgraph?.inlineGraph?.nodes ?? {}).filter(
        (n) => n.lifecycle === "active" && !isChamberBusUid(n.uid),
      );
      return (
        <div className="field schema-field" data-testid="inspector-subgraph-editor">
          <span className="field-label">{pickLocale(locale, "组合子流程", "Chamber Subgraph")}</span>
          <div
            style={{
              padding: "8px 10px",
              borderRadius: 9,
              border: "1px solid color-mix(in srgb, var(--violet) 38%, var(--border))",
              background: "color-mix(in srgb, var(--violet) 10%, var(--surface-2))",
              fontSize: 11.5,
              color: "var(--text-1)",
              display: "grid",
              gap: 4,
            }}
          >
            <strong style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><UiIcon name="cpu" size={11} /> {pickLocale(locale, `组合子流程 · ${innerNodes.length} 个内部节点`, `Chamber · ${innerNodes.length} internal node(s)`)}</strong>
            <span className="hint" style={{ margin: 0 }}>
              {pickLocale(locale, "外部连线会自动同步为子流程的出入口，支持多层嵌套编排。", "External edges auto-sync with internal I/O buses; supports arbitrary nesting.")}
            </span>
          </div>
          {renderMapModeCard()}
        </div>
      );
    }
    return (
      <div className="field schema-field" data-testid="inspector-subgraph-editor">
        <span className="field-label">{pickLocale(locale, "关联子流程", "Target Subgraph")}</span>
        <CalciteSelect
          value={String(subgraphConfig.targetGraphId ?? "")}
          ariaLabel={pickLocale(locale, "关联子流程", "Target Subgraph")}
          placeholder={pickLocale(locale, "— 选择子流程 —", "— Select Subgraph —")}
          options={[
            { value: "", label: pickLocale(locale, "— 选择子流程 —", "— Select Subgraph —") },
            ...server.workspaceGraphs
              .filter((graph) => graph.graphId !== topology.id)
              .map((graph) => ({ value: graph.graphId, label: graph.name || graph.graphId })),
          ]}
          onValueChange={(next) =>
            setDraftPath("subgraph", {
              ...subgraphConfig,
              targetGraphId: next,
              inputMap: asRecord(subgraphConfig.inputMap),
              outputMap: asRecord(subgraphConfig.outputMap),
            }, { immediate: true })
          }
        />
        <p className="hint">{pickLocale(locale, "把另一条流程封装成当前流程中的一个节点，不消耗 AI 额度。", "Embeds another workflow as a single node with zero extra token overhead.")}</p>
      </div>
    );
  };

  const updateInputPortPolicy = (portId: string, patch: Partial<PortDef>): void => {
    const baseInputs = effectivePortsCount.inputPorts;
    const nextInputs = baseInputs.map((p) => (p.id === portId ? { ...p, ...patch } : p));
    setDraftPath("ports", {
      ...(draft.ports ?? {}),
      inputs: nextInputs,
    }, { immediate: true });
  };

  const hasTypedInputPolicySection =
    classSpec.allowInputPorts &&
    effectivePortsCount.inputPorts.length > 0 &&
    (Array.isArray(draft.ports?.inputs) ||
      effectivePortsCount.inputPorts.some((p) => p.dataType !== "any" || p.delivery !== undefined || p.bundleMode !== undefined));


  return { renderKnowledgeEditor, renderQuotaLoopCard, renderSubgraphEditor };
}
