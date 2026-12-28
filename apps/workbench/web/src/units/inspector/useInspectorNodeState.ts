import { useEffect, useState } from "react";
import type { AppSpecialistNodeConfig, AttentionJoinConfig, BrowserNodeConfig, BundleOpsNodeConfig, DecisionGateConfig, DesktopNodeConfig, KnowledgeNodeConfig, MediaAttachment, MediaGenNodeConfig, AuthorityConfig, AuthoritySkillRef, AssistantProxyConfig, CollectionConfig, CommanderNodeConfig, NodeConfig, NodeMountGrant, VerifierNodeConfig, VideoParseConfig, WebSourceConfig, WebSourceSnapshot } from "../../types.ts";
import { pickLocale } from "../../lib/i18n.ts";
import { fallbackValueForControl, generateRandomSeed, readExposedBindPath, resolveExposedControlValue, type ExposedControlDef, type ExposedControlValue } from "../../components/CalciteFlowNode.tsx";
import { getNodeClassSpec, getNodeKindSpec, resolveNodeClass } from "../../lib/node-kind-registry.ts";
import { formatConfigFieldName } from "../../lib/ui-labels.ts";
import type { InspectorCore } from "./useInspectorCore.ts";
import { isChamberBusUid } from "../../lib/port-wiring.ts";
import { localizeFieldLabel, asRecord, readPath, writePath, splitComma, DEFAULT_INSPECTOR_TABS } from "./inspector-helpers.tsx";

export function useInspectorNodeState(core: InspectorCore) {
  const {
    props, locale, selectedNode, topology, transport, draft,
    setDraft, draftRef, setAddControlOpen, newCtrlLabel, setNewCtrlLabel, newCtrlType,
    newCtrlBindPath, setNewCtrlBindPath, newCtrlOptions, newCtrlShowOnCard, setSliderLiveValues, setNumberDraftText,
    setWebFetchBusy, setWebFetchError, inherited, apply, stageSave,
    timeTravelTarget, applyFields, inter, effectivePortsCount
  } = core;
  const selectedNodeNonNull = selectedNode!;

  const overrideFields = Object.keys(selectedNodeNonNull.overrides);

  const setDraftPaths = (patches: Array<[string, unknown]>, opts?: { immediate?: boolean }): void => {
    let next = draftRef.current as Record<string, unknown>;
    for (const [path, value] of patches) {
      next = writePath(next, path, value);
    }
    const typed = next as Partial<NodeConfig>;
    draftRef.current = typed;
    setDraft(typed);
    stageSave(typed, Boolean(opts?.immediate));
  };

  const setDraftPath = (path: string, value: unknown, opts?: { immediate?: boolean }): void => {
    setDraftPaths([[path, value]], opts);
  };

  const isTextInputEl = (target: EventTarget | null): boolean => {
    if (!(target instanceof HTMLElement)) return false;
    if (target.tagName === "TEXTAREA") return true;
    if (target.tagName === "INPUT") {
      const inputType = (target as HTMLInputElement).type;
      return !["checkbox", "radio", "button", "submit", "reset", "color", "range", "file"].includes(inputType);
    }
    return target.isContentEditable;
  };

  const revertField = async (root: string): Promise<void> => {
    const label = localizeFieldLabel(root, formatConfigFieldName(root), locale);
    await apply(
      [{ op: "patch_node_overrides", uid: selectedNodeNonNull.uid, patch: {}, unsetFields: [root] }],
      pickLocale(locale, `已恢复「${label}」的默认设置`, `Reset "${label}" to default`),
    );
  };

  // ═══════════════════════════════════════════════════════════════════
  // W7 + Per-Class Architecture · 按 NODE_CLASS_REGISTRY & NODE_KIND_REGISTRY 渲染专属核心面板
  // ═══════════════════════════════════════════════════════════════════
  const kindSpec = getNodeKindSpec(selectedNodeNonNull.primitive);
  const nodeClass = resolveNodeClass(selectedNodeNonNull.primitive, draft);
  const classSpec = getNodeClassSpec(nodeClass);
  const isDedicatedClassPanel =
    nodeClass === "media_image" ||
    nodeClass === "media_video" ||
    nodeClass === "bundle_ops" ||
    nodeClass === "knowledge" ||
    nodeClass === "wiring" ||
    nodeClass === "trigger" ||
    nodeClass === "work_terminal" ||
    nodeClass === "work_browser" ||
    nodeClass === "flow_loop";
  const sourceConfig = asRecord(draft.source);
  const sinkConfig = asRecord(draft.sink);
  const scriptConfig = asRecord(draft.script);
  const gateConfig = asRecord(draft.gate);
  const subgraphConfig = asRecord(draft.subgraph);
  const mediaGenConfig = asRecord(draft.mediaGen) as Partial<MediaGenNodeConfig>;
  const bundleOpsConfig = asRecord(draft.bundleOps) as Partial<BundleOpsNodeConfig>;
  const knowledgeConfig = asRecord(draft.knowledge) as Partial<KnowledgeNodeConfig>;
  const verifierConfig = asRecord(draft.verifier) as Partial<VerifierNodeConfig>;
  const sourceAttachments: MediaAttachment[] = Array.isArray(sourceConfig.attachments)
    ? (sourceConfig.attachments as MediaAttachment[])
    : [];
  const mountGrants: NodeMountGrant[] = Array.isArray(draft.mountGrants)
    ? (draft.mountGrants as NodeMountGrant[])
    : [];

  const setSourceConfig = (next: Record<string, unknown>, opts?: { immediate?: boolean }): void => {
    setDraftPath("source", { ...sourceConfig, ...next }, opts);
  };
  const browserConfig = asRecord(draft.browser) as Partial<BrowserNodeConfig>;
  const desktopConfig = asRecord(draft.desktop) as Partial<DesktopNodeConfig>;
  const setBrowserConfig = (next: Partial<BrowserNodeConfig>, opts?: { immediate?: boolean }): void => {
    setDraftPath("browser", { ...browserConfig, ...next }, opts);
  };
  const setDesktopConfig = (next: Partial<DesktopNodeConfig>, opts?: { immediate?: boolean }): void => {
    setDraftPath("desktop", { ...desktopConfig, ...next }, opts);
  };
  const webSourceConfig = asRecord(sourceConfig.web) as Partial<WebSourceConfig>;
  const setWebSourceConfig = (next: Partial<WebSourceConfig>, opts?: { immediate?: boolean }): void => {
    setSourceConfig({ web: { url: "", ...webSourceConfig, ...next } }, opts);
  };
  const videoParseConfig = asRecord(sourceConfig.video) as Partial<VideoParseConfig>;
  const setVideoParseConfig = (next: Partial<VideoParseConfig>, opts?: { immediate?: boolean }): void => {
    setSourceConfig({ video: { enabled: false, ...videoParseConfig, ...next } }, opts);
  };
  const assistantProxyConfig = asRecord(draft.assistantProxy) as Partial<AssistantProxyConfig>;
  const setAssistantProxyConfig = (
    next: Partial<AssistantProxyConfig>,
    opts?: { immediate?: boolean },
  ): void => {
    setDraftPath(
      "assistantProxy",
      { mode: "listener", ...assistantProxyConfig, ...next },
      opts,
    );
  };
  const appSpecialistConfig = asRecord(draft.appSpecialist) as Partial<AppSpecialistNodeConfig>;
  const setAppSpecialistConfig = (
    next: Partial<AppSpecialistNodeConfig>,
    opts?: { immediate?: boolean },
  ): void => {
    setDraftPath(
      "appSpecialist",
      { appId: "wechat", defaultMode: "read", priority: "normal", ...appSpecialistConfig, ...next },
      opts,
    );
  };
  const [specialistChoices, setSpecialistChoices] = useState<Array<{ appId: string; displayName: string; displayNameEn?: string }>>([
    { appId: "wechat", displayName: "微信专员", displayNameEn: "WeChat Specialist" },
    { appId: "netease", displayName: "网易云音乐专员", displayNameEn: "NetEase Music Specialist" },
    { appId: "zcode", displayName: "ZCode 专员", displayNameEn: "ZCode Specialist" },
  ]);
  const isAppSpecialistNode = Boolean(draft.appSpecialist) || selectedNodeNonNull.prefabId === "builtin:app-specialist";
  const decisionGateConfig = asRecord(draft.decisionGate) as Partial<DecisionGateConfig>;
  const setDecisionGateConfig = (
    next: Partial<DecisionGateConfig>,
    opts?: { immediate?: boolean },
  ): void => {
    setDraftPath(
      "decisionGate",
      {
        enabled: true,
        mode: "sparse_noul",
        provider: "auto",
        threshold: 0.65,
        minConfidence: 0.45,
        fallbackRoute: "*",
        ...decisionGateConfig,
        ...next,
      },
      opts,
    );
  };
  const draftOutputContract = asRecord(draft.outputContract);
  const isDecisionGateRouter =
    selectedNodeNonNull.primitive === "judge" &&
    (draftOutputContract.mode === "route" ||
      selectedNodeNonNull.prefabId === "builtin:router" ||
      Boolean(draft.decisionGate));
  const attentionJoinConfig = asRecord(draft.attentionJoin) as Partial<AttentionJoinConfig>;
  const setAttentionJoinConfig = (
    next: Partial<AttentionJoinConfig>,
    opts?: { immediate?: boolean },
  ): void => {
    setDraftPath(
      "attentionJoin",
      {
        enabled: false,
        provider: "auto",
        highThreshold: 2.0,
        midThreshold: 1.0,
        summaryMaxChars: 280,
        keepTopOne: true,
        ...attentionJoinConfig,
        ...next,
      },
      opts,
    );
  };
  const incomingEdgeCount = Object.values(topology.edges).filter(
    (e) => e.enabled && e.to === selectedNodeNonNull.uid && e.kind !== "reject" && e.kind !== "error",
  ).length;
  const showAttentionJoinEditor =
    (selectedNodeNonNull.primitive === "worker" || selectedNodeNonNull.primitive === "judge" || selectedNodeNonNull.primitive === "sink") &&
    (incomingEdgeCount >= 2 || Boolean(draft.attentionJoin));
  const [decisionStatus, setDecisionStatus] = useState<{
    available: boolean;
    activeProvider: string;
    activeModel: string;
  } | null>(null);
  const [decisionTestInput, setDecisionTestInput] = useState("");
  const [decisionTestBusy, setDecisionTestBusy] = useState(false);
  const [decisionTestResult, setDecisionTestResult] = useState<{
    ok: boolean;
    activatedRoutes?: string[];
    routeScores?: Record<string, number>;
    reason?: string;
    latencyMs?: number;
  } | null>(null);
  useEffect(() => {
    if (!isDecisionGateRouter) return;
    let alive = true;
    void transport
      .rpc<{ available: boolean; activeProvider: string; activeModel: string }>("decision.status", {})
      .then((st) => {
        if (alive && st) setDecisionStatus(st);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [isDecisionGateRouter, transport]);
  useEffect(() => {
    if (!isAppSpecialistNode) return;
    let alive = true;
    const fetchSpecialists = () => {
      void transport
        .rpc<{ specialists?: Array<{ profile?: { appId: string; displayName: string; displayNameEn?: string } }> }>(
          "app_specialist.list",
          {},
        )
        .then((res) => {
          if (!alive || !Array.isArray(res?.specialists)) return;
          const nextList = res.specialists
            .map((s) => s.profile)
            .filter((p): p is { appId: string; displayName: string; displayNameEn?: string } => Boolean(p?.appId));
          if (nextList.length > 0) setSpecialistChoices(nextList);
        })
        .catch(() => {});
    };
    fetchSpecialists();
    window.addEventListener("calcite:app-specialist-state-changed", fetchSpecialists);
    return () => {
      alive = false;
      window.removeEventListener("calcite:app-specialist-state-changed", fetchSpecialists);
    };
  }, [isAppSpecialistNode, transport]);
  const authorityConfig = asRecord(draft.authority) as Partial<AuthorityConfig>;
  const setAuthorityConfig = (next: Partial<AuthorityConfig>, opts?: { immediate?: boolean }): void => {
    setDraftPath("authority", { role: "commander", ...authorityConfig, ...next }, opts);
  };
  const collectionConfig = asRecord(draft.collection) as Partial<CollectionConfig>;
  const setCollectionConfig = (next: Partial<CollectionConfig>, opts?: { immediate?: boolean }): void => {
    setDraftPath(
      "collection",
      { kind: "shelf", items: [], ...collectionConfig, ...next },
      opts,
    );
  };
  const authoritySkillIds = new Set((authorityConfig.skills ?? []).map((skill) => skill.skillId));
  const toggleAuthoritySkill = (skillId: string): void => {
    const next: AuthoritySkillRef[] = authoritySkillIds.has(skillId)
      ? (authorityConfig.skills ?? []).filter((skill) => skill.skillId !== skillId)
      : [...(authorityConfig.skills ?? []), { skillId }];
    setAuthorityConfig({ skills: next }, { immediate: true });
  };
  const commanderConfig = asRecord(draft.commander) as Partial<CommanderNodeConfig>;
  const setCommanderConfig = (next: Partial<CommanderNodeConfig>, opts?: { immediate?: boolean }): void => {
    setDraftPath("commander", { ...commanderConfig, ...next }, opts);
  };
  const triggerWebFetchPreview = async (): Promise<void> => {
    const targetUrl = String(webSourceConfig.url ?? "").trim();
    if (!targetUrl) {
      setWebFetchError(pickLocale(locale, "请先输入网页链接（http:// 或 https://）", "Enter a web URL (http:// or https://) first"));
      return;
    }
    setWebFetchBusy(true);
    setWebFetchError(null);
    try {
      const res = await transport.rpc<{ snapshot: WebSourceSnapshot; screenshotAttachment?: MediaAttachment }>(
        "web.fetch_preview",
        {
          url: targetUrl,
          fetchMode: webSourceConfig.fetchMode === "browser" ? "browser" : "fast",
          ...(webSourceConfig.waitSelector?.trim() ? { waitSelector: webSourceConfig.waitSelector.trim() } : {}),
          ...(typeof webSourceConfig.maxChars === "number" ? { maxChars: webSourceConfig.maxChars } : {}),
          includeScreenshot: Boolean(webSourceConfig.includeScreenshot),
        },
      );
      if (res?.snapshot) {
        setWebSourceConfig({ cachedSnapshot: res.snapshot }, { immediate: true });
        props.interactionStore.notify(
          pickLocale(locale, `网页抓取预览成功：${res.snapshot.title || targetUrl}`, `Fetched web preview: ${res.snapshot.title || targetUrl}`),
          "success",
        );
      }
    } catch (err) {
      const msg = (err as Error).message || pickLocale(locale, "网页抓取失败", "Failed to fetch web page");
      setWebFetchError(msg);
      props.interactionStore.notify(pickLocale(locale, `抓取预览失败：${msg}`, `Preview fetch failed: ${msg}`), "error");
    } finally {
      setWebFetchBusy(false);
    }
  };
  const setSinkConfig = (next: Record<string, unknown>, opts?: { immediate?: boolean }): void => {
    setDraftPath("sink", { ...sinkConfig, ...next }, opts);
  };
  const setScriptConfig = (next: Record<string, unknown>, opts?: { immediate?: boolean }): void => {
    setDraftPath("script", { ...scriptConfig, ...next }, opts);
  };
  const setGateConfig = (next: Record<string, unknown>, opts?: { immediate?: boolean }): void => {
    setDraftPath("gate", { ...gateConfig, ...next }, opts);
  };
  const setMediaGenConfig = (next: Partial<MediaGenNodeConfig>, opts?: { immediate?: boolean }): void => {
    const baseKind = nodeClass === "media_video" ? "video" : "image";
    setDraftPath("mediaGen", { kind: baseKind, ...mediaGenConfig, ...next }, opts);
  };
  const setBundleOpsConfig = (next: Partial<BundleOpsNodeConfig>, opts?: { immediate?: boolean }): void => {
    setDraftPath("bundleOps", { mode: "pack", ...bundleOpsConfig, ...next }, opts);
  };
  const setKnowledgeConfig = (next: Partial<KnowledgeNodeConfig>, opts?: { immediate?: boolean }): void => {
    setDraftPath("knowledge", { storeKind: "rag", ...knowledgeConfig, ...next }, opts);
  };
  const setVerifierConfig = (next: Partial<VerifierNodeConfig>, opts?: { immediate?: boolean }): void => {
    setDraftPath("verifier", { mode: "ai_verify", ...verifierConfig, ...next }, opts);
  };

  // ═══════════════════════════════════════════════════════════════════
  // 调值菜单（Unity Prefab Inspector 风格参数覆盖 + bindPath 同步 + 逐项重置）
  // ═══════════════════════════════════════════════════════════════════
  type NodeConfigWithExposed = Partial<NodeConfig> & {
    exposedControls?: ExposedControlDef[];
    paramValues?: Record<string, ExposedControlValue>;
  };
  const inheritedWithExposed = inherited as NodeConfigWithExposed;
  const draftWithExposed = draft as NodeConfigWithExposed;
  const overridesWithExposed = selectedNodeNonNull.overrides as NodeConfigWithExposed;
  const exposedControls: ExposedControlDef[] = Array.isArray(draftWithExposed.exposedControls)
    ? draftWithExposed.exposedControls
    : Array.isArray(inheritedWithExposed.exposedControls)
      ? inheritedWithExposed.exposedControls
      : [];

  const resolveControlDefaultValue = (control: ExposedControlDef): ExposedControlValue => {
    const inheritedParams = inheritedWithExposed.paramValues;
    if (inheritedParams && Object.prototype.hasOwnProperty.call(inheritedParams, control.key)) {
      const val = inheritedParams[control.key];
      if (val !== undefined) return val;
    }
    const boundDefault = readExposedBindPath(inherited as Record<string, unknown>, control.bindPath);
    if (boundDefault !== undefined) return boundDefault;
    return fallbackValueForControl(control);
  };

  const resolveControlCurrentValue = (control: ExposedControlDef): ExposedControlValue => {
    return resolveExposedControlValue(
      control,
      draftWithExposed.paramValues,
      inheritedWithExposed.paramValues,
      draft as Record<string, unknown>,
    );
  };

  const updateExposedControl = (
    control: ExposedControlDef,
    nextValue: ExposedControlValue,
    opts?: { immediate?: boolean },
  ): void => {
    const curDraft = draftRef.current as NodeConfigWithExposed;
    const nextParamValues: Record<string, ExposedControlValue> = {
      ...(curDraft.paramValues ?? {}),
      [control.key]: nextValue,
    };
    const patches: Array<[string, unknown]> = [["paramValues", nextParamValues]];
    const bindPath = control.bindPath?.trim();
    if (bindPath) {
      if (bindPath.startsWith("chamber:")) {
        const rest = bindPath.slice("chamber:".length);
        const sep = rest.indexOf(":");
        if (sep > 0) {
          const innerUid = rest.slice(0, sep).trim();
          const fieldPath = rest.slice(sep + 1).trim();
          const curSubgraph = curDraft.subgraph;
          if (innerUid && fieldPath && curSubgraph?.inlineGraph?.nodes?.[innerUid]) {
            const clonedSubgraph = structuredClone(curSubgraph);
            const innerNode = clonedSubgraph.inlineGraph!.nodes[innerUid]!;
            innerNode.overrides = writePath(
              asRecord(innerNode.overrides),
              fieldPath,
              nextValue,
            ) as Partial<NodeConfig>;
            patches.push(["subgraph", clonedSubgraph]);
          }
        }
      } else {
        patches.push([bindPath, nextValue]);
      }
    }
    setDraftPaths(patches, opts);
  };

  const resetExposedControl = (control: ExposedControlDef): void => {
    const curDraft = draftRef.current as NodeConfigWithExposed;
    const defaultVal = resolveControlDefaultValue(control);
    const nextParamValues: Record<string, ExposedControlValue> = { ...(curDraft.paramValues ?? {}) };
    const inheritedHasKey = Boolean(
      inheritedWithExposed.paramValues &&
        Object.prototype.hasOwnProperty.call(inheritedWithExposed.paramValues, control.key),
    );
    if (inheritedHasKey) {
      nextParamValues[control.key] = inheritedWithExposed.paramValues![control.key]!;
    } else {
      delete nextParamValues[control.key];
    }
    const nextParamField = Object.keys(nextParamValues).length > 0 ? nextParamValues : undefined;
    const patches: Array<[string, unknown]> = [["paramValues", nextParamField]];
    const bindPath = control.bindPath?.trim();
    if (bindPath) {
      if (bindPath.startsWith("chamber:")) {
        const rest = bindPath.slice("chamber:".length);
        const sep = rest.indexOf(":");
        if (sep > 0) {
          const innerUid = rest.slice(0, sep).trim();
          const fieldPath = rest.slice(sep + 1).trim();
          const curSubgraph = curDraft.subgraph;
          const inheritedInner = readExposedBindPath(inherited as Record<string, unknown>, bindPath);
          if (innerUid && fieldPath && curSubgraph?.inlineGraph?.nodes?.[innerUid]) {
            const clonedSubgraph = structuredClone(curSubgraph);
            const innerNode = clonedSubgraph.inlineGraph!.nodes[innerUid]!;
            innerNode.overrides = writePath(
              asRecord(innerNode.overrides),
              fieldPath,
              inheritedInner ?? defaultVal,
            ) as Partial<NodeConfig>;
            patches.push(["subgraph", clonedSubgraph]);
          }
        }
      } else {
        const inheritedBound = readPath(inherited, bindPath);
        patches.push([bindPath, inheritedBound !== undefined ? inheritedBound : defaultVal]);
      }
    }
    setSliderLiveValues((prev) => {
      if (!(control.key in prev)) return prev;
      const next = { ...prev };
      delete next[control.key];
      return next;
    });
    setNumberDraftText((prev) => {
      if (!(control.key in prev)) return prev;
      const next = { ...prev };
      delete next[control.key];
      return next;
    });
    setDraftPaths(patches, { immediate: true });
  };

  const addInstanceExposedControl = (): void => {
    const trimmedLabel = newCtrlLabel.trim();
    if (!trimmedLabel) return;
    const baseKey =
      trimmedLabel
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, "_")
        .replace(/^_+|_+$/g, "") || `param_${Date.now().toString(36).slice(-4)}`;
    const existingKeys = new Set(exposedControls.map((c) => c.key));
    let key = baseKey;
    let seq = 2;
    while (existingKeys.has(key)) {
      key = `${baseKey}_${seq}`;
      seq += 1;
    }
    const created: ExposedControlDef = {
      key,
      label: trimmedLabel,
      type: newCtrlType,
      showOnCard: newCtrlShowOnCard,
      ...(newCtrlBindPath.trim() ? { bindPath: newCtrlBindPath.trim() } : {}),
      ...(newCtrlType === "slider" ? { min: 0, max: 100, step: 1, defaultValue: 50 } : {}),
      ...(newCtrlType === "number" ? { min: 0, max: 100, step: 1, defaultValue: 1 } : {}),
      ...(newCtrlType === "seed" ? { defaultValue: generateRandomSeed() } : {}),
      ...(newCtrlType === "boolean" ? { defaultValue: false } : {}),
      ...(newCtrlType === "select"
        ? {
            options: splitComma(newCtrlOptions).map((opt) => ({ value: opt, label: opt })),
            defaultValue: splitComma(newCtrlOptions)[0] ?? "",
          }
        : {}),
      ...(newCtrlType === "text" || newCtrlType === "textarea" ? { defaultValue: "" } : {}),
    };
    setDraftPath("exposedControls", [...exposedControls, created], { immediate: true });
    setNewCtrlLabel("");
    setNewCtrlBindPath("");
    setAddControlOpen(false);
    props.interactionStore.notify(pickLocale(locale, `已添加调值项「${created.label}」`, `Added control "${created.label}"`), "success");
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
    !isChamberBusUid(selectedNodeNonNull.uid) &&
    (nodeClass === "agent" || (nodeClass === "verifier" && !isComparePicker));
  const showCodeEditorButton =
    !isChamberBusUid(selectedNodeNonNull.uid) &&
    !isComparePicker &&
    (classSpec.showCodeEditorButton ||
      effectivePortsCount.isBoard ||
      (nodeClass === "resource" && (draft.source?.mode === "text" || draft.source?.mode === "goal" || !draft.source?.mode)));

  return {
    ...core,
    selectedNode: selectedNodeNonNull,
    timeTravel, selectedApply, classTabs, cleanTab, enTitleProp, isComparePicker, supportsSessionReset, showCodeEditorButton,
    overrideFields, setDraftPaths, setDraftPath, isTextInputEl, revertField, kindSpec,
    nodeClass, classSpec, isDedicatedClassPanel, sourceConfig, sinkConfig, scriptConfig,
    gateConfig, subgraphConfig, mediaGenConfig, bundleOpsConfig, knowledgeConfig, verifierConfig,
    sourceAttachments, mountGrants, setSourceConfig, browserConfig, desktopConfig, setBrowserConfig,
    setDesktopConfig, webSourceConfig, setWebSourceConfig, videoParseConfig, setVideoParseConfig, assistantProxyConfig,
    setAssistantProxyConfig, appSpecialistConfig, setAppSpecialistConfig, specialistChoices, setSpecialistChoices, isAppSpecialistNode,
    decisionGateConfig, setDecisionGateConfig, draftOutputContract, isDecisionGateRouter, attentionJoinConfig, setAttentionJoinConfig,
    incomingEdgeCount, showAttentionJoinEditor, decisionStatus, setDecisionStatus, decisionTestInput, setDecisionTestInput,
    decisionTestBusy, setDecisionTestBusy, decisionTestResult, setDecisionTestResult, authorityConfig, setAuthorityConfig,
    collectionConfig, setCollectionConfig, authoritySkillIds, toggleAuthoritySkill, commanderConfig, setCommanderConfig,
    triggerWebFetchPreview, setSinkConfig, setScriptConfig, setGateConfig, setMediaGenConfig, setBundleOpsConfig,
    setKnowledgeConfig, setVerifierConfig, inheritedWithExposed, draftWithExposed, overridesWithExposed, exposedControls,
    resolveControlDefaultValue, resolveControlCurrentValue, updateExposedControl, resetExposedControl, addInstanceExposedControl
  };
}

export type InspectorCtx = ReturnType<typeof useInspectorNodeState>;
