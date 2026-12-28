/**
 * Canvas Model Layer · Main buildFlowGraph projection (topology + layout + runView + preview → nodes/edges/scopes).
 * Pure TypeScript — zero DOM / React dependencies.
 */
import type {
  AuthorityRole,
  CopilotProposal,
  EdgeDef,
  EdgeKind,
  ExecMode,
  ExposedControlDef,
  GateRequest,
  InputDeliveryMode,
  LayoutEntry,
  MediaAttachment,
  NodeClassId,
  NodeConfig,
  NodeInstance,
  NodeOrientation,
  NodePortsConfig,
  NodeShapeMode,
  PortBundleMode,
  PortDataType,
  PortDef,
  PortOrigin,
  PortRole,
  Prefab,
  Primitive,
  RunView,
  SlotMeta,
  Topology,
} from "../../../types.ts";
import { computeLayeredLayout } from "../../../lib/auto-layout.ts";
import {
  CANVAS_NODE_H,
  CANVAS_NODE_W,
  computeWrappedNodeHeight,
  defaultSizeForNode,
  resolveNodeSize,
} from "../../../lib/canvas-constants.ts";
import { getNodeClassSpec, getNodeKindSpec, resolveNodeClass } from "../../../lib/node-kind-registry.ts";
import { inferCanonicalNodeShape, resolvePrefabPresentationChain } from "../../../lib/node-presentation.ts";
import { compileNodeGeometry } from "../../node/geometry/grid-geometry-compiler.ts";
import { createWeldedCartridgeBlueprint } from "../../node/geometry/welded-rail-geometry.ts";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
} from "./port-wiring-schema.ts";
import {
  getChamberBusPinUsage,
  isChamberBusUid,
  isChamberNode,
} from "./port-wiring-chamber.ts";
import {
  FLOW_NODE_COLLAPSED_HEIGHT,
  FLOW_NODE_HEIGHT,
  FLOW_NODE_WIDTH,
  isExecutablePrimitive,
  type BuildFlowGraphInput,
  type BuildFlowGraphResult,
  type FlowCategory,
  type FlowDiffState,
  type FlowGraphNode,
  type FlowNodeData,
  type FlowRunState,
} from "./flow-graph-types.ts";
import {
  CATEGORY_LABELS,
  categoryForNode,
  defaultPortsForNode,
  handlesForNode,
} from "./flow-graph-ports.ts";
import {
  buildClassCardMeta,
  displayLabel,
  effectiveConfig,
  emptyLayout,
  emptySummaryForPrimitive,
  firstLines,
  previewDiffMaps,
  resolveRunNodeStatus,
  runStateFor,
  runStateLabel,
  summarizeNodeClassMeta,
} from "./flow-graph-state.ts";
import { buildFlowGraphEdgesAndScopes, type BuildFlowNodeMeta } from "./flow-graph-edges.ts";

export function buildFlowGraph(input: BuildFlowGraphInput): BuildFlowGraphResult {
  const { topology, preview, runView, mode = "studio" } = input;
  const prefabs = new Map((input.prefabs ?? []).map((prefab) => [prefab.id, prefab]));
  const prefabsRecord: Record<string, Prefab> = Object.fromEntries(prefabs.entries());
  const layout = input.layout ?? {};
  const fallback = emptyLayout(topology, layout, prefabs);
  const selected = new Set(input.selectedNodeUids ?? []);
  const pinned = new Set(input.pinnedNodeUids ?? []);
  const diff = previewDiffMaps(preview);
  const runStatus = new Map((runView?.nodes ?? []).map((node) => [node.nodeUid, node.status]));
  const runVerdict = new Map((runView?.nodes ?? []).map((node) => [node.nodeUid, node.lastVerdict]));
  const runError = new Map((runView?.nodes ?? []).map((node) => [node.nodeUid, node.error]));
  const isActiveRun = Boolean(
    runView && (runView.status === "running" || runView.status === "waiting" || runView.status === "paused"),
  );

  const nodes: FlowGraphNode[] = [];
  const present = new Set<string>();
  const hasChamberBus = Boolean(
    topology.nodes[CHAMBER_INPUT_BUS_UID] || topology.nodes[CHAMBER_OUTPUT_BUS_UID],
  );
  const chamberBusUsage = hasChamberBus ? getChamberBusPinUsage(topology) : undefined;
  const nodeMetaByUid = new Map<
    string,
    {
      node: NodeInstance;
      category: FlowCategory;
      ports?: NodePortsConfig;
      isBoard?: boolean;
      sourceMode?: string;
      isChamberBus?: "in" | "out";
      authorityRole?: AuthorityRole;
      authority?: NodeConfig["authority"];
      socketizedParams?: string[];
      exposedControls?: ExposedControlDef[];
    }
  >();

  for (const node of Object.values(topology.nodes).sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0))) {
    if (node.lifecycle !== "active") continue;
    const prefab = node.prefabId ? prefabs.get(node.prefabId) : undefined;
    const prefabPres = prefab ? resolvePrefabPresentationChain(prefab, prefabsRecord) : undefined;
    const category = categoryForNode(node, prefab);
    const patch = diff.modified.get(node.uid);
    const config = { ...effectiveConfig(node, prefab, prefabsRecord), ...(patch ?? {}) } as Partial<NodeConfig>;
    const isChamber = isChamberNode(node, config);
    const chamberInnerCount = isChamber
      ? Object.values(config.subgraph?.inlineGraph?.nodes ?? {}).filter(
          (inner) => inner.lifecycle === "active" && !isChamberBusUid(inner.uid),
        ).length
      : undefined;
    const isChamberBus: "in" | "out" | undefined =
      node.uid === CHAMBER_INPUT_BUS_UID
        ? "in"
        : node.uid === CHAMBER_OUTPUT_BUS_UID
          ? "out"
          : undefined;
    const busPinUsage =
      isChamberBus === "in"
        ? chamberBusUsage?.inputPinUsage
        : isChamberBus === "out"
          ? chamberBusUsage?.outputPinUsage
          : undefined;
    const slot = input.slotMetaMap?.[node.uid];
    const latest = slot?.latestRecord;
    const rawRunStatus = runStatus.get(node.uid);
    const runState: FlowRunState =
      isActiveRun && rawRunStatus === "idle" ? "pending" : runStateFor(rawRunStatus);
    const lastVerdict = runVerdict.get(node.uid);
    const errorMessage = (runError.get(node.uid) || latest?.output?.error || "").trim() || undefined;
    let diffState: FlowDiffState = "none";
    if (diff.deleted.has(node.uid)) diffState = "deleted";
    else if (patch) diffState = "modified";
    const kind = getNodeKindSpec(node.primitive);
    const nodeClass = resolveNodeClass(node.primitive, config);
    const classSpec = getNodeClassSpec(nodeClass);
    const classTag =
      nodeClass === "verifier" && config.verifier?.mode === "compare_picker"
        ? "对比台"
        : classSpec.shortTag;
    const classMetaSummary = summarizeNodeClassMeta(nodeClass, config);
    const classCard = buildClassCardMeta(nodeClass, config, latest?.cost?.estimatedUsd);
    if (classCard && nodeClass === "verifier" && classCard.verifierMode === "compare_picker" && latest?.inputsByEdge) {
      const incomingVals = Object.values(latest.inputsByEdge);
      if (incomingVals.length > 0 && Array.isArray(classCard.comparePorts)) {
        classCard.comparePorts = classCard.comparePorts.map((cp, idx) => ({
          ...cp,
          ...(incomingVals[idx]?.content ? { preview: incomingVals[idx]!.content } : {}),
        }));
      }
    }
    const showModelForNode =
      kind.showModel &&
      nodeClass !== "media_image" &&
      nodeClass !== "media_video" &&
      !(nodeClass === "verifier" && config.verifier?.mode === "compare_picker");
    const collectionItems = Array.isArray(config.collection?.items) ? config.collection.items : [];
    const sourceAttachments = [
      ...(Array.isArray(config.source?.attachments) ? config.source!.attachments! : []),
      ...collectionItems,
    ];
    const dedupedSourceAttachments: MediaAttachment[] = [];
    const seenSourceAttachmentUris = new Set<string>();
    for (const attachment of sourceAttachments) {
      const uri = String(attachment.uri ?? "").trim();
      if (!uri || seenSourceAttachmentUris.has(uri)) continue;
      seenSourceAttachmentUris.add(uri);
      dedupedSourceAttachments.push(attachment);
    }
    const outputAttachments = Array.isArray(latest?.output?.attachments) ? latest!.output!.attachments! : [];
    const attachments: MediaAttachment[] = [...dedupedSourceAttachments];
    if (outputAttachments.length > 0) {
      const seenUris = new Set(attachments.map((a) => a.uri));
      for (const att of outputAttachments) {
        if (!seenUris.has(att.uri)) {
          seenUris.add(att.uri);
          attachments.push(att);
        }
      }
    }
    const hasOutput = Boolean(latest?.output?.content?.trim() || outputAttachments.length > 0);
    const sourceText = node.primitive === "source" ? String(config.source?.defaultContent ?? "") : "";
    const personaText = String(config.persona ?? prefab?.defaults?.persona ?? "");
    let primitiveSummary = "";
    if (isChamberBus === "in") {
      primitiveSummary = "子流程入口";
    } else if (isChamberBus === "out") {
      primitiveSummary = "子流程出口";
    } else if (nodeClass === "media_image" || nodeClass === "media_video") {
      primitiveSummary = config.mediaGen?.prompt?.trim() || classMetaSummary || classSpec.description;
    } else if (nodeClass === "collection") {
      primitiveSummary = classMetaSummary || classSpec.description;
    } else if (nodeClass === "bundle_ops") {
      primitiveSummary = classMetaSummary || classSpec.description;
    } else if (nodeClass === "knowledge") {
      primitiveSummary = classMetaSummary || classSpec.description;
    } else if (nodeClass === "verifier" && config.verifier?.mode === "compare_picker") {
      primitiveSummary = classMetaSummary || "人工对比择优台 · 等待多路候选输入";
    } else if (node.primitive === "script" && config.toolNode?.enabled) {
      const toolNames =
        Array.isArray(config.toolNode.tools) && config.toolNode.tools.length > 0
          ? config.toolNode.tools
          : ["read", "write", "edit", "grep", "find", "ls"];
      const modeTag =
        config.toolNode.parallel === false
          ? "serial"
          : `parallel x${config.toolNode.maxConcurrency ?? 4}`;
      primitiveSummary = `tools: ${toolNames.slice(0, 6).join(", ")}${toolNames.length > 6 ? ` +${toolNames.length - 6}` : ""} · ${modeTag}`;
    } else if (config.workBrowser) {
      const wb = config.workBrowser as {
        sourceMode?: unknown;
        entryPath?: unknown;
        watchPort?: unknown;
        watchPath?: unknown;
        url?: unknown;
      };
      const entryPath = typeof wb.entryPath === "string" ? wb.entryPath.trim() : "";
      const urlText = typeof wb.url === "string" ? wb.url.trim() : "";
      const watchPath = typeof wb.watchPath === "string" && wb.watchPath ? wb.watchPath : "/";
      const watchPort = typeof wb.watchPort === "number" ? wb.watchPort : 3000;
      if (wb.sourceMode === "file_bundle") {
        primitiveSummary = entryPath
          ? `本地应用：${entryPath}`
          : "本地网页应用（待指定入口文件）";
      } else if (wb.sourceMode === "port_watch") {
        primitiveSummary = `监听端口：:${watchPort}${watchPath}`;
      } else {
        primitiveSummary = urlText ? `网页地址：${urlText}` : "网页地址（待填写 URL）";
      }
    } else if (config.workTerminal) {
      const wt = config.workTerminal as { steps?: Array<{ command?: unknown }> };
      const rawCmd = Array.isArray(wt.steps)
        ? wt.steps.find((s) => typeof s?.command === "string" && s.command.trim().length > 0)?.command
        : undefined;
      const firstCmd = typeof rawCmd === "string" ? rawCmd.trim() : "";
      primitiveSummary = firstCmd ? `$ ${firstCmd}` : "工作终端（待配置步骤命令）";
    } else if (config.flowLoop) {
      const fl = config.flowLoop as { role?: unknown; mode?: unknown; count?: unknown; maxIterations?: unknown };
      const maxIter = typeof fl.maxIterations === "number" ? fl.maxIterations : 100;
      const mode = typeof fl.mode === "string" ? fl.mode : "count";
      const count = typeof fl.count === "number" ? fl.count : 3;
      primitiveSummary = fl.role === "go_back"
        ? `回环路由 · 最多 ${maxIter} 轮`
        : `循环模式：${mode}${mode === "count" ? ` × ${count}` : ""}`;
    } else if (node.primitive === "script" && config.script) {
      const scriptRec = config.script as NodeConfig["script"] & { systemTool?: string };
      const scriptHeadline = (
        scriptRec.command ||
        scriptRec.systemTool ||
        scriptRec.systemOp ||
        (scriptRec.code ?? "").split(/\r?\n/)[0] ||
        ""
      ).trim();
      if (scriptHeadline) {
        primitiveSummary = scriptHeadline;
      }
    } else if (node.primitive === "gate") {
      const gateRec = config.gate as (NodeConfig["gate"] & { prompt?: string }) | undefined;
      primitiveSummary = `确认提示：${gateRec?.prompt || gateRec?.promptTemplate || "等待人工确认"}`;
    } else if (node.primitive === "sink") {
      primitiveSummary = "运行后在此预览最终结果";
    } else if (node.primitive === "subgraph") {
      primitiveSummary = isChamber
        ? (chamberInnerCount ?? 0) > 0
          ? `包含 ${chamberInnerCount} 个步骤`
          : "空白子流程 · 双击进入编排步骤"
        : `调用子流程：${config.subgraph?.targetGraphId || "未绑定"}`;
    }
    const governanceSummary =
      config.authority?.role === "assistant"
        ? config.authority.threadId?.trim()
          ? `绑定会话：${config.authority.threadTitle?.trim() || config.authority.threadId.trim()}`
          : "未绑定侧边栏会话 · 在属性里填入 thread"
        : config.authority?.role === "commander"
          ? config.commander?.currentOrder?.trim() ||
            (Array.isArray(config.commander?.goals) && config.commander.goals.length > 0
              ? `goal：${config.commander.goals.map((goal) => `${goal.id}[${goal.status ?? "pending"}] ${goal.title}`).join("；")}`
              : "") ||
            config.commander?.plan?.trim() ||
            ""
          : "";
    const summarySource =
      latest?.output?.content?.trim() ||
      (runState === "failed" && errorMessage ? errorMessage : "") ||
      governanceSummary ||
      sourceText.trim() ||
      personaText.trim() ||
      primitiveSummary ||
      attachments.map((item) => item.name ?? item.uri).join(" · ");
    const layoutEntry = layout[node.uid];
    const position = layoutEntry ?? fallback[node.uid] ?? { x: 80, y: 120 };
    const boardRefUri = Array.isArray(config.references)
      ? config.references.find((r) => /\.excalidraw(\.md)?$/i.test(String(r)))
      : undefined;
    const boardAttachUri = attachments.find((a) => /\.excalidraw(\.md)?$/i.test(String(a.uri || a.name || "")))?.uri;
    const boardSourceUri = boardRefUri ?? boardAttachUri;
    const isBoardNode = !isChamberBus && (node.prefabId === "builtin:source-board" || Boolean(boardSourceUri));
    const inferredShape: NodeShapeMode = isChamberBus
      ? "card"
      : (layoutEntry?.shape ??
        prefabPres?.shape ??
        inferCanonicalNodeShape({
          primitive: node.primitive,
          nodeClass,
          prefabId: node.prefabId,
          authorityRole: config.authority?.role,
          isBoardNode,
          sourceMode: config.source?.mode,
          attachments,
        }));
    const effectiveAspectRatio = layoutEntry?.aspectRatio ?? prefabPres?.aspectRatio ?? config.mediaGen?.aspectRatio;
    if (classCard && effectiveAspectRatio && (nodeClass === "media_image" || nodeClass === "media_video")) {
      classCard.aspectRatio = effectiveAspectRatio;
    }
    const baseDefaultSize = defaultSizeForNode({
      primitive: node.primitive,
      nodeClass,
      prefabId: node.prefabId,
      shape: inferredShape,
      aspectRatio: effectiveAspectRatio,
      bundleMode: config.bundleOps?.mode,
      ruleCount: config.bundleOps?.rules?.length,
      verifierMode: config.verifier?.mode,
      quotaEnabled: config.verifier?.quotaLoop?.enabled === true,
      sourceMode: config.source?.mode,
    });
    const defaultSize = {
      width: prefabPres?.w ?? baseDefaultSize.width,
      height: prefabPres?.h ?? baseDefaultSize.height,
      minWidth: baseDefaultSize.minWidth,
      minHeight: baseDefaultSize.minHeight,
    };
    const rawSize = resolveNodeSize(layoutEntry, defaultSize);
    const collapsed = !isChamberBus && layoutEntry?.collapsed === true;
    const orientation: NodeOrientation = layoutEntry?.orientation ?? prefabPres?.orientation ?? 0;
    const isManagementNode = config.authority?.role === "assistant" || config.authority?.role === "commander";
    const explicitGeometry = !isChamberBus && !isManagementNode
      ? (layoutEntry?.geometry ?? prefabPres?.geometry)
      : undefined;
    const effectiveGridResizeDelta = layoutEntry?.gridResizeDelta;
    const effectiveSocketizedParams = Array.isArray(config.socketizedParams) && config.socketizedParams.length > 0
      ? config.socketizedParams
      : undefined;
    const effectiveExposedControls = Array.isArray(config.exposedControls) && config.exposedControls.length > 0
      ? config.exposedControls
      : undefined;
    // 自动按引脚数量撑开总排卡及多引脚节点高度，杜绝引脚溢出卡片或出现丑陋滚动条。
    const nodeHandles = handlesForNode(node, category, config.ports, {
      isBoard: isBoardNode,
      sourceMode: config.source?.mode,
      busPinUsage,
      isChamberBus,
      authorityRole: config.authority?.role,
      socketizedParams: effectiveSocketizedParams,
      exposedControls: effectiveExposedControls,
    });
    const maxPorts = Math.max(nodeHandles.targets.length, nodeHandles.sources.length);
    const imageAttachmentCount = attachments.filter((a) => a.kind === "image").length;
    // Node v2.1：所有常规卡片节点统一进入「一体焊接凸肩轨槽」几何引擎，主画布与预制件工厂 100% 同源
    const canDefaultWelded =
      !isChamberBus &&
      !isManagementNode &&
      inferredShape === "card" &&
      nodeClass !== "collection" &&
      nodeClass !== "wiring";
    const visibleExposedControlCount = (effectiveExposedControls ?? []).filter(
      (ctrl) => ctrl.showOnCard !== false,
    ).length;
    const exposedControlsMinH =
      visibleExposedControlCount > 0 ? 156 + visibleExposedControlCount * 36 : 0;
    const wrappedH =
      !collapsed && !isChamberBus && !isManagementNode && nodeClass !== "collection"
        ? Math.max(
            exposedControlsMinH,
            computeWrappedNodeHeight({
            width: rawSize.width,
            baseHeight: rawSize.height,
            nodeClass,
            shape: inferredShape,
            isChamber,
            showModel: showModelForNode,
            hasRoundsOrOutputBar: !showModelForNode && ((slot?.latestEntry ?? latest?.entry ?? 0) > 0 || hasOutput),
            hasError: runState === "failed" && Boolean(errorMessage),
            textContent: summarySource,
            attachmentCount: attachments.length,
            imageAttachmentCount,
            isBoardWithPreview: isBoardNode && Boolean(boardSourceUri),
            bundleMode: classCard?.bundleMode,
            bundleChipCount: classCard?.bundleChips?.length ?? 0,
            knowledgeEntryCount: classCard?.knowledgeEntries?.length ?? classCard?.knowledgeItems?.length ?? 0,
            knowledgeHasOutput: hasOutput,
            verifierMode: classCard?.verifierMode,
            comparePreviewTexts: (classCard?.comparePorts ?? []).map((p) => p.preview ?? ""),
            acceptanceCount: classCard?.acceptanceItems?.length ?? 0,
            quotaEnabled: classCard?.quotaEnabled === true,
            gateOptionCount: classCard?.gateOptions?.length ?? 0,
            hasCostFooter: nodeClass === "agent" && typeof classCard?.costUsd === "number" && classCard.costUsd > 0,
            hasMultiPortSummary:
              nodeClass !== "bundle_ops" &&
              (nodeHandles.targets.length > 1 || nodeHandles.sources.length > 2 || (config.ports?.outputs?.length ?? 0) > 1),
            maxPortCount: canDefaultWelded ? 0 : maxPorts,
            aspectRatio: classCard?.aspectRatio,
          }),
          )
        : rawSize.height;
    const effectiveGeometry =
      explicitGeometry ??
      (canDefaultWelded
        ? (() => {
            const railW = 34;
            const railGap = 6;
            const totalTargetW = Math.max(240, rawSize.width);
            const activeRailSpan =
              (nodeHandles.targets.length > 0 ? railW + railGap : 0) +
              (nodeHandles.sources.length > 0 ? railW + railGap : 0);
            const targetH = rawSize.customSized ? Math.max(rawSize.height, wrappedH) : wrappedH;
            return createWeldedCartridgeBlueprint({
              bodyWidth: Math.max(160, totalTargetW - activeRailSpan),
              bodyHeight: Math.max(156, targetH),
              railWidth: railW,
              minSlots: targetH < 172 ? 3 : 4,
              cornerRadius: typeof layoutEntry?.borderRadius === "number"
                ? layoutEntry.borderRadius
                : typeof prefabPres?.borderRadius === "number"
                  ? prefabPres.borderRadius
                  : 10,
            });
          })()
        : undefined);
    const compiledGeometry = effectiveGeometry
      ? compileNodeGeometry(effectiveGeometry, {
          orientation,
          collapsed,
          resizeDelta: effectiveGridResizeDelta,
          sockets: [
            ...nodeHandles.targets.map((h) => ({
              portId: h.id,
              direction: "in" as const,
              label: h.rawLabel ?? h.label,
              dataType: h.dataType,
              role: h.role,
              isParamSocket: h.isParamSocket,
            })),
            ...nodeHandles.sources.map((h) => ({
              portId: h.id,
              direction: "out" as const,
              label: h.rawLabel ?? h.label,
              dataType: h.dataType,
              role: h.role,
            })),
          ],
        })
      : undefined;
    const size = (() => {
      if (compiledGeometry) {
        return {
          width: compiledGeometry.width,
          height: compiledGeometry.height,
          customSized: Boolean(rawSize.customSized || effectiveGridResizeDelta?.cols || effectiveGridResizeDelta?.rows),
        };
      }
      if (collapsed) {
        const collapsedHeight =
          maxPorts >= 3
            ? Math.max(FLOW_NODE_COLLAPSED_HEIGHT, 24 + maxPorts * 18)
            : FLOW_NODE_COLLAPSED_HEIGHT;
        return {
          ...rawSize,
          height: collapsedHeight,
        };
      }
      if (isChamberBus) {
        const pinCount = isChamberBus === "in" ? nodeHandles.sources.length : nodeHandles.targets.length;
        const requiredH = Math.max(104, 50 + pinCount * 36);
        return {
          ...rawSize,
          width: Math.max(rawSize.width, 236),
          height: requiredH,
        };
      }
      // 管理位只显示身份与工作状态，绝不按正文/产物自动撑高。
      if (isManagementNode || nodeClass === "collection") {
        return rawSize;
      }
      if (rawSize.customSized) {
        return { ...rawSize, height: Math.max(rawSize.height, wrappedH) };
      }
      return { ...rawSize, height: wrappedH };
    })();
    const mediaRotation: NodeOrientation = layoutEntry?.mediaRotation ?? 0;
    const effectiveAccentColor = layoutEntry?.accentColor ?? prefabPres?.accentColor;
    const effectiveSurfaceColor = layoutEntry?.surfaceColor ?? prefabPres?.surfaceColor;
    const effectiveBorderRadius =
      typeof layoutEntry?.borderRadius === "number"
        ? layoutEntry.borderRadius
        : typeof prefabPres?.borderRadius === "number"
          ? prefabPres.borderRadius
          : undefined;
    const effectiveShowPortLabels =
      layoutEntry?.showPortLabels !== undefined
        ? Boolean(layoutEntry.showPortLabels)
        : Boolean(prefabPres?.showPortLabels);
    const effectiveCardSections =
      Array.isArray(layoutEntry?.cardSections)
        ? layoutEntry.cardSections
        : Array.isArray(prefabPres?.cardSections)
          ? prefabPres.cardSections
          : undefined;
    present.add(node.uid);
    nodeMetaByUid.set(node.uid, {
      node,
      category,
      ports: config.ports,
      isBoard: isBoardNode,
      sourceMode: config.source?.mode,
      authorityRole: config.authority?.role,
      authority: config.authority,
      ...(effectiveSocketizedParams ? { socketizedParams: effectiveSocketizedParams } : {}),
      ...(effectiveExposedControls ? { exposedControls: effectiveExposedControls } : {}),
      ...(isChamberBus ? { isChamberBus } : {}),
    });
    const execMode: ExecMode = node.execMode ?? "active";
    const liveCommander =
      config.authority?.role === "commander" && input.liveCommanderStates
        ? (input.liveCommanderStates[node.uid] ??
           (config.authority.commanderId
             ? input.liveCommanderStates[config.authority.commanderId]
             : undefined))
        : undefined;
    const effectiveCommanderStatus = liveCommander?.status ?? config.commander?.status;
    nodes.push({
      id: node.uid,
      type: "calcite",
      position: { x: position.x, y: position.y },
      width: size.width,
      height: size.height,
      style: { width: size.width, height: size.height },
      draggable: mode === "studio" && diffState !== "deleted",
      selectable: true,
      selected: selected.has(node.uid),
      className: [
        "calcite-flow-node",
        `shape-${inferredShape}`,
        compiledGeometry ? "has-v2-geometry" : "",
        collapsed ? "is-collapsed" : "",
        execMode === "bypass" ? "is-bypassed" : "",
        execMode === "mute" ? "is-muted" : "",
        isChamber ? "is-chamber" : "",
        isChamberBus ? `is-chamber-bus bus-${isChamberBus}` : "",
        diffState !== "none" ? `diff-${diffState}` : "",
        runState !== "ready" ? `run-${runState}` : "",
      ].filter(Boolean).join(" "),
      zIndex: selected.has(node.uid) ? 20 : diffState === "deleted" ? 6 : 5,
      data: {
        uid: node.uid,
        primitive: node.primitive,
        execMode,
        nodeClass,
        classTag,
        ...(classMetaSummary ? { classMetaSummary } : {}),
        ...(classCard ? { classCard } : {}),
        category,
        label: displayLabel(node, prefab, config),
        roleLabel: isChamberBus === "in"
          ? "子流程入口"
          : isChamberBus === "out"
            ? "子流程出口"
            : isChamber
              ? `包含 ${chamberInnerCount ?? 0} 个步骤`
              : `${CATEGORY_LABELS[category]} · ${classTag}`,
        model: String(config.model ?? "跟随默认"),
        rounds: slot?.latestEntry ?? latest?.entry ?? 0,
        tools: Array.isArray(config.tools) ? config.tools.length : 0,
        summary: summarySource ? firstLines(summarySource, 92) : emptySummaryForPrimitive(node.primitive),
        summaryFull: summarySource,
        attachments,
        runState,
        ...(lastVerdict ? { lastVerdict } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        hasOutput,
        statusLabel: runStateLabel(runState, diffState, lastVerdict),
        diffState,
        selected: selected.has(node.uid),
        archived: false,
        pinned: pinned.has(node.uid),
        mode,
        resizable: true,
        customSized: size.customSized,
        showModel: showModelForNode,
        shape: inferredShape,
        orientation,
        mediaRotation,
        ...(effectiveAccentColor ? { accentColor: effectiveAccentColor } : {}),
        ...(effectiveSurfaceColor ? { surfaceColor: effectiveSurfaceColor } : {}),
        ...(typeof effectiveBorderRadius === "number" ? { borderRadius: effectiveBorderRadius } : {}),
        ...(effectiveShowPortLabels ? { showPortLabels: true } : {}),
        ...(effectiveCardSections !== undefined ? { cardSections: effectiveCardSections } : {}),
        ...(effectiveGeometry ? { geometry: effectiveGeometry } : {}),
        ...(effectiveGridResizeDelta ? { gridResizeDelta: effectiveGridResizeDelta } : {}),
        ...(effectiveSocketizedParams ? { socketizedParams: effectiveSocketizedParams } : {}),
        ...(collapsed ? { collapsed: true } : {}),
        prefabId: node.prefabId,
        ...(prefab?.icon ? { prefabIcon: prefab.icon } : {}),
        ...(config.authority?.role ? { authorityRole: config.authority.role } : {}),
        ...(config.authority?.commanderId ? { authorityCommanderId: config.authority.commanderId } : {}),
        ...(config.authority?.parentCommanderId
          ? { authorityParentCommanderId: config.authority.parentCommanderId }
          : {}),
        ...(config.authority?.ownerCommanderId
          ? { authorityOwnerCommanderId: config.authority.ownerCommanderId }
          : {}),
        ...(typeof config.authority?.level === "number" ? { authorityLevel: config.authority.level } : {}),
        ...(config.authority?.color ? { authorityColor: config.authority.color } : {}),
        ...(Array.isArray(config.authority?.skills) && config.authority.skills.length > 0
          ? { authoritySkills: config.authority.skills.map((skill) => skill.skillId) }
          : {}),
        ...(config.authority?.threadId ? { authorityThreadId: config.authority.threadId } : {}),
        ...(config.authority?.threadTitle ? { authorityThreadTitle: config.authority.threadTitle } : {}),
        ...(governanceSummary ? { authoritySummary: governanceSummary } : {}),
        ...(effectiveCommanderStatus ? { commanderStatus: effectiveCommanderStatus } : {}),
        ...(liveCommander?.progressLabel ? { liveProgressLabel: liveCommander.progressLabel } : {}),
        ...(liveCommander?.activeTool ? { liveActiveTool: liveCommander.activeTool } : {}),
        ...(liveCommander?.pendingReview ? { livePendingReview: true } : {}),
        isBoardNode,
        ...(boardSourceUri ? { boardSourceUri } : {}),
        ...(config.source?.mode ? { sourceMode: config.source.mode } : {}),
        ...(node.primitive === "source" ? { sourceDefaultContent: sourceText } : {}),
        isExecutable: isChamberBus ? false : isExecutablePrimitive(node.primitive),
        ...(isChamber ? { isChamber: true, chamberInnerCount } : {}),
        ...(isChamberBus ? { isChamberBus, ...(busPinUsage ? { busPinUsage } : {}) } : {}),
        ...(config.ports ? { ports: config.ports } : {}),
      },
    });
  }

  // AI 提案：新增节点 → 翡翠绿虚线幽灵节点。
  const maxX = nodes.reduce((max, node) => Math.max(max, node.position.x + (node.width || FLOW_NODE_WIDTH)), 0);
  const ghostX = (maxX || 80) + 72;
  let nextGhostY = 120;
  const GHOST_VERTICAL_GAP = 48;
  diff.added.forEach((ghost) => {
    const prefab = ghost.prefabId ? prefabs.get(ghost.prefabId) : undefined;
    const primitive = prefab?.primitive ?? "worker";
    const pseudo: NodeInstance = {
      uid: ghost.uid,
      prefabId: ghost.prefabId || undefined,
      ...(prefab?.icon ? { prefabIcon: prefab.icon } : {}),
      primitive,
      overrides: ghost.overrides,
      lifecycle: "active",
      execMode: "active",
    };
    const category = categoryForNode(pseudo, prefab);
    const config = { ...(prefab?.defaults ?? {}), ...ghost.overrides } as Partial<NodeConfig>;
    const ghostKind = getNodeKindSpec(primitive);
    const ghostClass = resolveNodeClass(primitive, config);
    const ghostClassSpec = getNodeClassSpec(ghostClass);
    const ghostClassMeta = summarizeNodeClassMeta(ghostClass, config);
    const ghostClassCard = buildClassCardMeta(ghostClass, config);
    const ghostAttachments = Array.isArray(config.source?.attachments) ? config.source!.attachments! : [];
    const ghostIsBoard =
      ghost.prefabId === "builtin:source-board" ||
      ghostAttachments.some((a) => /\.excalidraw(\.md)?$/i.test(String(a.uri || a.name || "")));
    const ghostLayout = layout[ghost.uid];
    const ghostShape: NodeShapeMode =
      ghostLayout?.shape ??
      (ghostIsBoard ||
      (primitive === "source" &&
        (config.source?.mode === "media" ||
          ghostAttachments.some((a) => a.kind === "image" || a.kind === "video" || a.kind === "audio")))
        ? "media"
        : "card");
    const ghostDefaultSize = defaultSizeForNode({
      primitive,
      nodeClass: ghostClass,
      prefabId: ghost.prefabId || undefined,
      ...(prefab?.icon ? { prefabIcon: prefab.icon } : {}),
      shape: ghostShape,
      aspectRatio: config.mediaGen?.aspectRatio,
      bundleMode: config.bundleOps?.mode,
      ruleCount: config.bundleOps?.rules?.length,
      verifierMode: config.verifier?.mode,
      quotaEnabled: config.verifier?.quotaLoop?.enabled === true,
      sourceMode: config.source?.mode,
    });
    const ghostSize = resolveNodeSize(ghostLayout, ghostDefaultSize);
    const position = ghostLayout ?? {
      x: ghostX,
      y: nextGhostY,
    };
    if (!ghostLayout) {
      nextGhostY += ghostSize.height + GHOST_VERTICAL_GAP;
    }
    present.add(ghost.uid);
    nodeMetaByUid.set(ghost.uid, {
      node: pseudo,
      category,
      ports: config.ports,
      isBoard: ghostIsBoard,
      sourceMode: config.source?.mode,
      authorityRole: config.authority?.role,
      authority: config.authority,
    });
    nodes.push({
      id: ghost.uid,
      type: "calcite",
      position: { x: position.x, y: position.y },
      width: ghostSize.width,
      height: ghostSize.height,
      style: { width: ghostSize.width, height: ghostSize.height },
      draggable: false,
      selectable: false,
      selected: false,
      className: "calcite-flow-node diff-added",
      zIndex: 3,
      data: {
        uid: ghost.uid,
        primitive,
        nodeClass: ghostClass,
        classTag: ghostClassSpec.shortTag,
        ...(ghostClassMeta ? { classMetaSummary: ghostClassMeta } : {}),
        ...(ghostClassCard ? { classCard: ghostClassCard } : {}),
        category,
        label: String(config.label ?? prefab?.name ?? "新节点"),
        roleLabel: `${CATEGORY_LABELS[category]} · 提案`,
        model: String(config.model ?? "跟随默认"),
        rounds: 0,
        tools: Array.isArray(config.tools) ? config.tools.length : 0,
        summary: String(config.persona ?? prefab?.description ?? "AI 提案新增的节点。"),
        summaryFull: String(config.persona ?? prefab?.description ?? "AI 提案新增的节点。"),
        attachments: ghostAttachments,
        runState: "ready",
        statusLabel: runStateLabel("ready", "added"),
        diffState: "added",
        selected: false,
        archived: false,
        pinned: false,
        mode,
        resizable: false,
        customSized: ghostSize.customSized,
        showModel: ghostKind.showModel,
        shape: ghostShape,
        orientation: 0,
        mediaRotation: 0,
        ...(config.source?.mode ? { sourceMode: config.source.mode } : {}),
        ...(primitive === "source" ? { sourceDefaultContent: String(config.source?.defaultContent ?? "") } : {}),
        ...(config.ports ? { ports: config.ports } : {}),
      },
    });
  });


  const { edges, scopes } = buildFlowGraphEdgesAndScopes({
    topology,
    prefabs,
    nodes,
    present,
    diff,
    nodeMetaByUid: nodeMetaByUid as Map<string, BuildFlowNodeMeta>,
    runView,
    runVerdict,
  });

  return { nodes, edges, ...(scopes.length > 0 ? { scopes } : {}) };
}
