import { isMethodNotFoundError } from "../../../api/daemon-client.ts";
import { UiIcon } from "../../../components/icons.tsx";
import { modelOptionSuffix } from "../../../lib/model-class-view.ts";
import { localizePrefab, pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { MarkdownField } from "../../../components/MarkdownField.tsx";
import { isChamberBusUid } from "../../../lib/port-wiring.ts";
import { filterLoadedModels, groupModelsByProvider } from "../../../components/wave3-ui-logic.ts";
import { formatExecMode } from "../../../lib/ui-labels.ts";
import { HASHED_CONFIG_KEYS, type NodeConfigFieldSchema } from "../../../lib/prefab-diff.ts";
import type { InspectorCtx } from "../useInspectorNodeState.ts";
import { MODEL_SUGGESTIONS, formatExecModeLocalized, formatToolModeLocalized, formatOutputContractModeLocalized, localizeFieldLabel, asRecord, readPath, listText, lineText, splitComma, splitLines, ModelMediaCapability, classifyModelMediaCapability, TEST_FRAMEWORK_OPTIONS, DEFAULT_INSPECTOR_TABS, displayValue } from "../inspector-helpers.tsx";

export function FieldOverrideDot({
  active,
  locale,
  fieldKey,
}: {
  active: boolean;
  locale: LocaleId;
  fieldKey?: string;
}) {
  if (!active) return null;
  const label = pickLocale(locale, "仅覆写当前节点，不影响项目预制件", "Overrides this node only; project prefab unchanged");
  return (
    <span
      className="inspector-field-override-dot"
      data-testid={fieldKey ? `inspector-field-override-dot-${fieldKey}` : undefined}
      title={label}
      aria-label={label}
    />
  );
}

export function createFieldControlRenderers(ctx: InspectorCtx) {
  const {
    props, locale, inter, selectedNode, topology, server,
    transport, draft, draftRef, rootTopologyRef, applyFields, rawListFields,
    setRawListFields, resettingSession, setResettingSession, prefabsById, prefab, inherited,
    inheritance, timeTravelTarget, apply, effectivePortsCount, overrideFields, setDraftPaths,
    setDraftPath, revertField, kindSpec, nodeClass, classSpec, verifierConfig
  } = ctx;

  const renderControl = (field: NodeConfigFieldSchema) => {
    if (field.path === "execMode") {
      return (
        <div className="segmented">
          {(["active", "bypass", "mute"] as const).map((mode) => (
            <button
              key={mode}
              aria-pressed={selectedNode.execMode === mode}
              className={selectedNode.execMode === mode ? "on" : ""}
              onClick={() =>
                void apply(
                  [{ op: "set_node_exec_mode", uid: selectedNode.uid, execMode: mode }],
                  pickLocale(locale, `已切换为「${formatExecMode(mode)}」`, `Switched to "${formatExecModeLocalized(mode, locale)}"`),
                )
              }
            >
              {formatExecModeLocalized(mode, locale)}
            </button>
          ))}
        </div>
      );
    }

    const value = readPath(draft, field.path);
    if (field.path === "label") {
      return <input value={String(value ?? "")} onChange={(e) => setDraftPath(field.path, e.target.value)} />;
    }
    if (field.path === "persona") {
      return (
        <MarkdownField
          compact
          rows={3}
          ariaLabel={pickLocale(locale, "核心指令", "System Prompt")}
          value={String(value ?? "")}
          onChange={(next) => setDraftPath(field.path, next)}
        />
      );
    }
    if (field.path === "model") {
      // W3-1 联动：真实已配模型目录，按 providerId 分组；手动输入兜底。
      const modelId = String(value ?? "");
      const providerValue = String(readPath(draft, "provider") ?? "");
      // 老 Daemon 无 model.*：回退为可手输的模型 / Provider，绝不误报「未配置」。
      if (server.models.length === 0) {
        return (
          <div className="insp-model-field">
            <input
              list="insp-model-suggestions"
              value={modelId}
              onChange={(event) => setDraftPath("model", event.target.value)}
              placeholder={pickLocale(locale, "模型名称（如 deepseek-chat）", "Model ID (e.g. gpt-5.1)")}
            />
            <input
              value={providerValue}
              onChange={(event) => setDraftPath("provider", event.target.value)}
              placeholder={pickLocale(locale, "模型厂商（可留空）", "Provider (optional)")}
            />
            <datalist id="insp-model-suggestions">
              {MODEL_SUGGESTIONS.map((model) => <option key={model} value={model} />)}
            </datalist>
            <p className="hint">{pickLocale(locale, "当前本地服务暂未返回模型目录：可手动输入模型标识，或前往「设置」检查连接。", "Daemon returned no model catalog; enter a model ID manually or check Settings.")}</p>
          </div>
        );
      }
      const loadedModels = filterLoadedModels(server.models);
      const grouped = groupModelsByProvider(
        loadedModels,
        Object.fromEntries(server.providers.map((provider) => [provider.id, provider.name])),
      );
      const resolvedProvider = providerValue || server.models.find((item) => item.id === modelId)?.providerId || "";
      const inCatalog = loadedModels.some(
        (item) => item.id === modelId && (!providerValue || item.providerId === providerValue),
      );
      // 历史绑定过、但当前未载入的模型：只保留这 1 条标注，绝不展开全量未配目录。
      const boundUnloaded = Boolean(modelId) && !inCatalog;
      const selectValue = modelId ? `${resolvedProvider}::${modelId}` : "";
      const isMediaImage = nodeClass === "media_image";
      const isMediaVideo = nodeClass === "media_video";
      const isMediaNode = isMediaImage || isMediaVideo;
      const requiredMediaCap: ModelMediaCapability | null = isMediaVideo
        ? "video"
        : isMediaImage
          ? "image"
          : null;
      const formatMediaTag = (cap: ModelMediaCapability): string => {
        if (isMediaImage) {
          if (cap === "image") return pickLocale(locale, "[生图]", "[Image]");
          if (cap === "video") return pickLocale(locale, "[生视频 · 不可生图]", "[Video only]");
          return pickLocale(locale, "[仅对话 · 不可生图]", "[Chat only]");
        }
        if (isMediaVideo) {
          if (cap === "video") return pickLocale(locale, "[生视频]", "[Video]");
          if (cap === "image") return pickLocale(locale, "[生图 · 不可生视频]", "[Image only]");
          return pickLocale(locale, "[仅对话 · 不可生视频]", "[Chat only]");
        }
        return "";
      };
      const hasMatchingMediaModel = requiredMediaCap
        ? loadedModels.some((m) => classifyModelMediaCapability(m.id, m.providerId, m.input) === requiredMediaCap)
        : true;
      const effectiveModelId = modelId || server.modelDefaults.defaultModelId || "";
      const effectiveProviderId = modelId ? resolvedProvider : (server.modelDefaults.defaultProviderId || "");
      const effectiveLoadedItem = loadedModels.find(
        (m) => m.id === effectiveModelId && (!effectiveProviderId || m.providerId === effectiveProviderId),
      );
      const effectiveCap: ModelMediaCapability | null = effectiveModelId
        ? classifyModelMediaCapability(effectiveModelId, effectiveProviderId, effectiveLoadedItem?.input)
        : null;
      const selectedMediaMismatch = Boolean(
        requiredMediaCap && effectiveCap !== null && effectiveCap !== requiredMediaCap,
      );
      const showMediaCapabilityHint = Boolean(
        isMediaNode && loadedModels.length > 0 && (!hasMatchingMediaModel || selectedMediaMismatch),
      );
      return (
        <div className="insp-model-field">
          {loadedModels.length === 0 && (
            <div
              className="insp-model-guide"
              data-testid="inspector-model-empty-guide"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                padding: "5px 9px",
                fontSize: 12,
                lineHeight: 1.35,
              }}
            >
              <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {pickLocale(locale, "尚未配置可用模型", "No models loaded yet")}
              </span>
              <button
                type="button"
                className="btn tiny primary"
                data-testid="inspector-go-load-models"
                title={pickLocale(locale, "前往设置载入模型", "Go to Settings to load models")}
                style={{ flex: "none", padding: "2px 8px" }}
                onClick={() => props.interactionStore.setSection("settings", "connection")}
              >
                <>{locale === "en-US" ? "Configure" : "去配置"} <UiIcon name="chevron-right" size={10} /></>
              </button>
            </div>
          )}
          <div className="insp-model-row">
            <CalciteSelect
              value={selectValue}
              testId="inspector-model-select"
              ariaLabel={pickLocale(locale, "使用模型", "Model")}
              placeholder={pickLocale(locale, "跟随默认模型", "Use Default Model")}
              options={[
                { value: "", label: pickLocale(locale, "跟随默认模型", "Use Default Model") },
                ...(boundUnloaded
                  ? [{ value: selectValue, label: pickLocale(locale, `${modelId} · 当前绑定（未载入）`, `${modelId} · Bound (Unloaded)`) }]
                  : []),
              ]}
              groups={grouped.map((group) => ({
                label: pickLocale(locale, `${group.providerName} · 已载入`, `${group.providerName} · Loaded`),
                options: group.models.map((model) => {
                  const capTag = isMediaNode
                    ? `${formatMediaTag(classifyModelMediaCapability(model.id, model.providerId, model.input))} `
                    : "";
                  return {
                    value: `${model.providerId}::${model.id}`,
                    label: `${capTag}${model.name} · ${model.id}${modelOptionSuffix(model.classification, locale)}`,
                  };
                }),
              }))}
              onValueChange={(next) => {
                if (!next) {
                  setDraftPaths([["model", ""], ["provider", ""]], { immediate: true });
                  return;
                }
                const [providerId, ...rest] = next.split("::");
                setDraftPaths([["provider", providerId], ["model", rest.join("::")]], { immediate: true });
              }}
            />
          </div>
          {showMediaCapabilityHint && (
            <div
              data-testid="media-model-capability-hint"
              role="note"
              style={{
                display: "grid",
                gap: 6,
                marginTop: 6,
                padding: "8px 10px",
                borderRadius: 8,
                border: "1px solid color-mix(in srgb, var(--yellow) 42%, var(--border))",
                background: "color-mix(in srgb, var(--yellow) 11%, var(--surface-2))",
                color: "var(--text-1)",
                fontSize: 11.5,
                lineHeight: 1.5,
              }}
            >
              <span>
                {!hasMatchingMediaModel
                  ? isMediaVideo
                    ? pickLocale(
                        locale,
                        "当前已载入模型暂不支持视频生成。请先在「设置 → 模型与路由」载入生视频模型（如 Gemini Veo、Sora、Kling、Runway、Luma、Wan Video、Seedance 等兼容端点）。",
                        "None of your loaded models support video generation. Load a video-generation model (e.g. Gemini Veo, Sora, Kling, Runway, Luma, Wan Video, Seedance) in Settings → Models & Routing.",
                      )
                    : pickLocale(
                        locale,
                        "当前已载入模型均为纯对话模型，无法直接生图。请先在「设置 → 模型与路由」载入生图模型（如 OpenAI gpt-image-1 / dall-e-3、Gemini Imagen / gemini-2.5-flash-image、Flux / Wanx / Seedream 等兼容端点）。",
                        "Your loaded models are chat-only and cannot generate images. Load an image-generation model (e.g. OpenAI gpt-image-1 / dall-e-3, Gemini Imagen / gemini-2.5-flash-image, Flux / Wanx / Seedream) in Settings → Models & Routing.",
                      )
                  : isMediaVideo
                    ? pickLocale(
                        locale,
                        `当前所选模型（${effectiveModelId}）不是生视频模型，运行可能失败；建议改选带 [生视频] 标记的模型。`,
                        `The selected model (${effectiveModelId}) is not a video-generation model and may fail. Choose a model tagged [Video].`,
                      )
                    : pickLocale(
                        locale,
                        `当前所选模型（${effectiveModelId}）不是生图模型，运行可能失败；建议改选带 [生图] 标记的模型。`,
                        `The selected model (${effectiveModelId}) is not an image-generation model and may fail. Choose a model tagged [Image].`,
                      )}
              </span>
              <div>
                <button
                  type="button"
                  className="btn tiny"
                  data-testid="media-model-open-settings-btn"
                  onClick={() => {
                    props.interactionStore.setSection("settings");
                    if (typeof window !== "undefined") {
                      window.dispatchEvent(new CustomEvent("calcite:settings-tab", { detail: { tab: "models" } }));
                    }
                  }}
                >
                  {pickLocale(locale, "前往「设置 → 模型与路由」→", "Open Settings → Models & Routing →")}
                </button>
              </div>
            </div>
          )}
          {/* 已载入 {loadedModels.length} 个可用模型：下拉分组已标注可用状态，不在下方重复渲染计数 */}
        </div>
      );
    }
    if (field.path === "provider") {
      return <input value={String(value ?? "")} onChange={(e) => setDraftPath(field.path, e.target.value)} />;
    }
    if (field.path === "toolMode") {
      return (
        <CalciteSelect
          value={String(value ?? "readwrite")}
          ariaLabel={pickLocale(locale, "工具权限", "Tool Mode")}
          options={["readonly", "readwrite", "custom", "none"].map((option) => ({
            value: option,
            label: formatToolModeLocalized(option, locale),
          }))}
          onValueChange={(next) => setDraftPath(field.path, next, { immediate: true })}
        />
      );
    }
    if (field.path === "tools") {
      return (
        <input
          value={rawListFields[field.path] ?? listText(value)}
          onChange={(e) => {
            const raw = e.target.value;
            setRawListFields((prev) => ({ ...prev, [field.path]: raw }));
            setDraftPath(field.path, splitComma(raw));
          }}
          onBlur={() => setRawListFields((prev) => { const next = { ...prev }; delete next[field.path]; return next; })}
          placeholder={pickLocale(locale, "例如：读取文件、修改文件", "e.g. read, edit, grep")}
        />
      );
    }
    if (field.path === "workspaceIsolation") {
      return (
        <CalciteSelect
          value={String(value ?? "shared")}
          ariaLabel={pickLocale(locale, "文件隔离方式", "Workspace Isolation")}
          options={[
            { value: "shared", label: pickLocale(locale, "共享同一文件夹", "Shared Workspace") },
            { value: "worktree", label: pickLocale(locale, "独立副本（互不干扰）", "Isolated Worktree") },
          ]}
          onValueChange={(next) => setDraftPath(field.path, next, { immediate: true })}
        />
      );
    }
    if (field.path === "snapshotBeforeRun") {
      return <input type="checkbox" checked={value === true} onChange={(e) => setDraftPath(field.path, e.target.checked, { immediate: true })} />;
    }
    if (field.path === "references") {
      return (
        <textarea
          rows={3}
          value={rawListFields[field.path] ?? lineText(value)}
          onChange={(e) => {
            const raw = e.target.value;
            setRawListFields((prev) => ({ ...prev, [field.path]: raw }));
            setDraftPath(field.path, splitLines(raw));
          }}
          onBlur={() => setRawListFields((prev) => { const next = { ...prev }; delete next[field.path]; return next; })}
          placeholder={pickLocale(locale, "每行一个路径", "One path per line")}
        />
      );
    }
    if (field.path === "joinPolicy") {
      return (
        <CalciteSelect
          value={String(value ?? "AND")}
          ariaLabel={pickLocale(locale, "多路等待方式", "Join Policy")}
          options={[
            { value: "AND", label: pickLocale(locale, "等所有上游完成", "Wait for all upstreams (AND)") },
            { value: "XOR", label: pickLocale(locale, "只取首个触发分支", "First triggered branch only (XOR)") },
            { value: "ANY", label: pickLocale(locale, "任一上游完成即启动", "Trigger on any upstream (ANY)") },
          ]}
          onValueChange={(next) => setDraftPath(field.path, next, { immediate: true })}
        />
      );
    }
    if (field.path === "retry.maxAttempts" || field.path === "retry.backoffMs") {
      const retry = asRecord(draft.retry);
      const sub = field.path.split(".")[1]!;
      return (
        <input
          type="number"
          min={sub === "maxAttempts" ? 1 : 0}
          max={sub === "maxAttempts" ? 10 : undefined}
          step={sub === "maxAttempts" ? 1 : 500}
          value={Number(retry[sub] ?? (sub === "maxAttempts" ? 1 : 0))}
          onChange={(e) => setDraftPath("retry", { ...retry, [sub]: Number(e.target.value) })}
        />
      );
    }
    if (field.path === "outputContract.mode") {
      const contract = asRecord(draft.outputContract);
      return (
        <CalciteSelect
          value={String(contract.mode ?? "text")}
          ariaLabel={pickLocale(locale, "输出格式", "Output Format")}
          options={["text", "plan_json", "spec_json", "verdict", "route", "custom_schema"].map((option) => ({
            value: option,
            label: formatOutputContractModeLocalized(option, locale),
          }))}
          onValueChange={(next) => setDraftPath("outputContract", { ...contract, mode: next }, { immediate: true })}
        />
      );
    }
    if (field.path === "outputContract.acceptance") {
      const contract = asRecord(draft.outputContract);
      return (
        <MarkdownField
          compact
          rows={3}
          ariaLabel={pickLocale(locale, "验收标准", "Acceptance Criteria")}
          value={rawListFields["outputContract.acceptance"] ?? lineText(contract.acceptance)}
          placeholder={pickLocale(locale, "每行一条可核验的验收标准。", "One verifiable acceptance criterion per line.")}
          onChange={(raw) => {
            setRawListFields((prev) => ({ ...prev, "outputContract.acceptance": raw }));
            setDraftPath("outputContract", { ...contract, acceptance: splitLines(raw) });
          }}
          onBlur={() => setRawListFields((prev) => { const next = { ...prev }; delete next["outputContract.acceptance"]; return next; })}
        />
      );
    }
    if (field.path === "outputContract.routes") {
      const contract = asRecord(draft.outputContract);
      return (
        <input
          value={rawListFields["outputContract.routes"] ?? listText(contract.routes)}
          onChange={(e) => {
            const raw = e.target.value;
            setRawListFields((prev) => ({ ...prev, "outputContract.routes": raw }));
            setDraftPath("outputContract", { ...contract, routes: splitComma(raw) });
          }}
          onBlur={() => setRawListFields((prev) => { const next = { ...prev }; delete next["outputContract.routes"]; return next; })}
        />
      );
    }
    if (field.path === "blackboardReads" || field.path === "blackboardWrites") {
      return (
        <input
          value={rawListFields[field.path] ?? listText(value)}
          onChange={(e) => {
            const raw = e.target.value;
            setRawListFields((prev) => ({ ...prev, [field.path]: raw }));
            setDraftPath(field.path, splitComma(raw));
          }}
          onBlur={() => setRawListFields((prev) => { const next = { ...prev }; delete next[field.path]; return next; })}
        />
      );
    }
    if (field.path === "script") {
      const script = asRecord(draft.script);
      return (
        <div className="nested-grid">
          <input value={String(script.command ?? "")} placeholder={pickLocale(locale, "执行命令", "Command")} onChange={(e) => setDraftPath("script", { ...script, command: e.target.value })} />
          <input type="number" value={Number(script.timeoutMs ?? 0)} placeholder={pickLocale(locale, "超时时间（毫秒）", "Timeout (ms)")} onChange={(e) => setDraftPath("script", { ...script, timeoutMs: Number(e.target.value) })} />
          <CalciteSelect
            value={String(script.testFramework ?? "")}
            ariaLabel={pickLocale(locale, "测试方式", "Test Framework")}
            placeholder={pickLocale(locale, "自动识别", "Auto-detect")}
            options={
              locale === "en-US"
                ? [
                    { value: "", label: "Auto-detect" },
                    { value: "pytest", label: "Pytest (Python)" },
                    { value: "vitest", label: "Vitest" },
                    { value: "jest", label: "Jest" },
                    { value: "npm_test", label: "npm test" },
                    { value: "go_test", label: "Go Test" },
                    { value: "cargo_test", label: "Cargo Test" },
                    { value: "make_test", label: "Make Test" },
                  ]
                : TEST_FRAMEWORK_OPTIONS
            }
            onValueChange={(next) => setDraftPath("script", { ...script, testFramework: next || undefined }, { immediate: true })}
          />
        </div>
      );
    }
    if (field.path === "gate") {
      const gate = asRecord(draft.gate);
      return (
        <div className="nested-grid">
          <MarkdownField
            compact
            rows={2}
            ariaLabel={pickLocale(locale, "审核提示说明", "Approval Prompt")}
            value={String(gate.promptTemplate ?? "")}
            placeholder={pickLocale(locale, "审核提示说明", "Approval prompt")}
            onChange={(next) => setDraftPath("gate", { ...gate, promptTemplate: next })}
          />
          <label className="check-row"><input type="checkbox" checked={gate.allowEditPayload === true} onChange={(e) => setDraftPath("gate", { ...gate, allowEditPayload: e.target.checked }, { immediate: true })} /> {pickLocale(locale, "允许修改内容", "Allow editing payload")}</label>
          <input
            value={rawListFields["gate.options.adv"] ?? listText(gate.options)}
            placeholder={pickLocale(locale, "通过, 打回, 继续优化", "Approve, Reject, Revise")}
            onChange={(e) => {
              const raw = e.target.value;
              setRawListFields((prev) => ({ ...prev, "gate.options.adv": raw }));
              setDraftPath("gate", { ...gate, options: splitComma(raw) });
            }}
            onBlur={() => setRawListFields((prev) => { const next = { ...prev }; delete next["gate.options.adv"]; return next; })}
          />
        </div>
      );
    }
    if (field.path === "subgraph.targetGraphId") {
      const subgraph = asRecord(draft.subgraph);
      return (
        <CalciteSelect
          value={String(subgraph.targetGraphId ?? "")}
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
              ...subgraph,
              targetGraphId: next,
              inputMap: asRecord(subgraph.inputMap),
              outputMap: asRecord(subgraph.outputMap),
            }, { immediate: true })
          }
        />
      );
    }
    return <input value={String(value ?? "")} onChange={(e) => setDraftPath(field.path, e.target.value)} />;
  };

  const shouldShowField = (field: NodeConfigFieldSchema): boolean => {
    if (field.showWhen && !field.showWhen(selectedNode.primitive)) return false;
    // W7：AI 能力开关来自 NODE_KIND_REGISTRY，source / script / gate / sink 永不出现模型 / Prompt / 工具。
    if ((field.path === "model" || field.path === "provider") && !kindSpec.showModel) return false;
    if (field.path === "persona" && !kindSpec.showPersona) return false;
    if ((field.path === "tools" || field.path === "toolMode") && !kindSpec.showTools) return false;
    if (field.path === "outputContract.acceptance" && !kindSpec.showAcceptance) return false;
    // Per-Class Architecture：严格白名单隔离，禁止非 Agent 大类出现 Worktree / 快照 / 参考资料 / 契约 / 黑板等噪声字段。
    if (!classSpec.allowedAdvancedFields.includes(field.path)) return false;
    if (nodeClass === "verifier" && verifierConfig.mode === "compare_picker") {
      if (!["joinPolicy", "execMode"].includes(field.path)) return false;
    }
    if (field.path === "script") return selectedNode.primitive === "script" || draft.script !== undefined || inherited.script !== undefined;
    if (field.path === "gate") return selectedNode.primitive === "gate" || draft.gate !== undefined || inherited.gate !== undefined;
    if (field.path === "subgraph.targetGraphId") return selectedNode.primitive === "subgraph";
    return true;
  };

  const renderField = (field: NodeConfigFieldSchema) => {
    if (!shouldShowField(field)) return null;
    const root = field.path.split(".")[0]!;
    const overridden = field.path === "execMode"
      ? false
      : Object.prototype.hasOwnProperty.call(selectedNode.overrides, root);
    const inheritTag = inheritance[field.path]?.inheritedFromPrefabId;
    const inheritedLabel = inheritTag
      ? prefabsById[inheritTag]?.extendsPrefabId
        ? pickLocale(locale, "来自自定义预制件", "From Custom Prefab")
        : pickLocale(locale, "来自内置预制件", "From Built-in Prefab")
      : undefined;
    const inheritedPrefab = inheritTag ? prefabsById[inheritTag] : undefined;
    const inheritedTitle = inheritTag ? ((inheritedPrefab ? localizePrefab(inheritedPrefab, locale).name : undefined) ?? inheritTag) : undefined;
    const defaultDisplay = displayValue(readPath(inherited, field.path), locale);
    const isBolt = field.hashed || HASHED_CONFIG_KEYS.has(root);
    const isBoolField = field.path === "snapshotBeforeRun" || field.control === "boolean";
    const showOverrideDot = Boolean(selectedNode.prefabId) && overridden;
    if (isBoolField) {
      return (
        <div key={field.path} className={`field schema-field field-bool ${overridden ? "overridden" : ""}`}>
          <label className="field-bool-row">
            <span className="field-bool-label">
              {isBolt && <b className="field-dirty-bolt" title={pickLocale(locale, "修改此项会影响下游结果", "Changing this marks downstream outputs stale")}><UiIcon name="zap" size={9} /></b>}
              {localizeFieldLabel(field.path, field.label, locale)}
              <FieldOverrideDot active={showOverrideDot} locale={locale} fieldKey={root} />
              {inheritedLabel && <i className="field-inherited-tag" title={inheritedTitle}>{inheritedLabel}</i>}
            </span>
            {renderControl(field)}
          </label>
          {overridden && (
            <span className="field-default-hint">
              {pickLocale(locale, "默认: ", "Default: ")}<span>{defaultDisplay}</span>
              <button className="revert" onClick={() => void revertField(root)}>{pickLocale(locale, "恢复默认", "Reset")}</button>
            </span>
          )}
        </div>
      );
    }
    return (
      <div key={field.path} className={`field schema-field ${overridden ? "overridden" : ""}`}>
        <span className="field-label">
          {isBolt && <b className="field-dirty-bolt" title={pickLocale(locale, "修改此项会影响下游结果", "Changing this marks downstream outputs stale")}><UiIcon name="zap" size={9} /></b>}
          {localizeFieldLabel(field.path, field.label, locale)}
          <FieldOverrideDot active={showOverrideDot} locale={locale} fieldKey={root} />
          {inheritedLabel && <i className="field-inherited-tag" title={inheritedTitle}>{inheritedLabel}</i>}
        </span>
        {renderControl(field)}
        {overridden && (
          <span className="field-default-hint">
            {pickLocale(locale, "默认: ", "Default: ")}<span>{defaultDisplay}</span>
            <button className="revert" onClick={() => void revertField(root)}>{pickLocale(locale, "恢复默认", "Reset")}</button>
          </span>
        )}
      </div>
    );
  };

  const timeTravel = props.timeTravelSeq !== null && props.timeTravelSeq !== undefined && timeTravelTarget !== undefined;
  const selectedApply = [...applyFields].filter((field) => overrideFields.includes(field));

  const classTabs = classSpec.tabs.length > 0
    ? classSpec.tabs
    : DEFAULT_INSPECTOR_TABS.map(([id, label]) => ({ id, label }));
  const requestedTab: "config" | "io" | "slots" =
    inter.inspectorTab === "io" ? "io" : inter.inspectorTab === "slots" ? "slots" : "config";
  const cleanTab: "config" | "io" | "slots" = classTabs.some((t) => t.id === requestedTab)
    ? requestedTab
    : (classTabs[0]?.id ?? "config");
  const enTitleProp = (en: string): { title?: string } => (locale === "en-US" ? { title: en } : {});
  const isComparePicker = nodeClass === "verifier" && verifierConfig.mode === "compare_picker";
  const supportsSessionReset =
    !isChamberBusUid(selectedNode.uid) &&
    (nodeClass === "agent" || (nodeClass === "verifier" && !isComparePicker));
  const resetSession = async (): Promise<void> => {
    if (!selectedNode || resettingSession) return;
    setResettingSession(true);
    try {
      const targetGraphId = (props.chamberPath?.length ?? 0) > 0 && props.chamberGraphId
        ? props.chamberGraphId
        : rootTopologyRef.current.id;
      await transport.rpc<{ ok: boolean; nodeUid: string; branchId: string; clearedFiles: number }>("node.reset_session", {
        graphId: targetGraphId,
        nodeUid: selectedNode.uid,
        ...(server.activeBranchId ? { branchId: server.activeBranchId } : {}),
      });
      const displayName = String(draftRef.current.label || (prefab ? localizePrefab(prefab, locale).name : undefined) || selectedNode.uid);
      props.interactionStore.notify(
        pickLocale(locale, `已重置「${displayName}」对话记忆（节点配置与历史产物已保留）`, `Reset conversation memory for "${displayName}" (config & artifacts preserved)`),
        "success",
      );
    } catch (err) {
      if (isMethodNotFoundError(err)) {
        props.interactionStore.notify(pickLocale(locale, "当前本地服务版本暂不支持重置对话，请更新应用后重试", "Session reset is not supported by this daemon version; please update."), "warn");
      } else {
        props.interactionStore.notify(pickLocale(locale, `重置对话失败：${(err as Error).message}`, `Failed to reset session: ${(err as Error).message}`), "error");
      }
    } finally {
      setResettingSession(false);
    }
  };
  const showCodeEditorButton =
    !isChamberBusUid(selectedNode.uid) &&
    !isComparePicker &&
    (classSpec.showCodeEditorButton ||
      effectivePortsCount.isBoard ||
      (nodeClass === "resource" && (draft.source?.mode === "text" || draft.source?.mode === "goal" || !draft.source?.mode)));

  return { renderControl, shouldShowField, renderField, resetSession };
}
