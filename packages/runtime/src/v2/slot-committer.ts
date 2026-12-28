/**
 * @calcite/runtime v2 —— 不可变槽位投递计划计算、配额循环、Sink 产物/附件导出与调试分支播种。
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";
import {
  assertSafeId,
  evaluateEdgeTransform,
  isSafeRelativePath,
  normalizeEdgeTransform,
  type ArtifactRef,
  type ArtifactWrite,
  type BlobStorePort,
  type BundleItem,
  type ExecutionBranch,
  type MediaAttachment,
  type NodeResultV2,
  type PortDataType,
  type SinkNodeConfig,
} from "@calcite/contract";
import { StalenessEngine } from "@calcite/archive";
import { compileGraphV2, defaultDeliveryForType } from "@calcite/graph";
import { aggregateAttachments, inferEdgeOutputDataType, upstreamVerifiedContent } from "./input-assembler.ts";
import { compare, type DeliveryPlan, type NodeRT, type RuntimeV2Host, type SeedDebugBranchDeps } from "./types.ts";

export function computeDelivery(host: RuntimeV2Host, rt: NodeRT, result: NodeResultV2): DeliveryPlan {
  const primary = contentForEdge(host, rt, result);
  const byEdge: Record<string, { content: string; hash: string }> = {};
  const attachmentsByEdge: Record<string, MediaAttachment[]> = {};
  const bundleItemsByEdge: Record<string, BundleItem[]> = {};
  const dataTypeByEdge: Record<string, PortDataType> = {};
  for (const edgeId of rt.plan.outgoing) {
    const edge = host.plan.edges[edgeId];
    if (!edge) continue;
    let content: string;
    let edgeAttachments: MediaAttachment[] | undefined;
    let edgeBundleItems: BundleItem[] | undefined;
    if (edge.fromPort && result.portOutputs && result.portOutputs[edge.fromPort]) {
      const portOut = result.portOutputs[edge.fromPort]!;
      content = portOut.content;
      if (portOut.attachments) edgeAttachments = portOut.attachments;
      if (portOut.bundleItems && portOut.bundleItems.length > 0) {
        edgeBundleItems = portOut.bundleItems;
      }
      if (portOut.dataType !== undefined) {
        dataTypeByEdge[edgeId] = portOut.dataType;
      }
    } else if (edge.kind === "reject") {
      content = result.reason ?? result.content;
    } else if (edge.kind === "error") {
      content = result.error ?? result.content;
    } else {
      content = primary;
    }

    const normTransform = normalizeEdgeTransform(edge.transform);
    if (normTransform) {
      const baseAtts = edgeAttachments ?? result.attachments ?? [];
      const baseBundles = edgeBundleItems ?? result.bundleItems;
      const transformed = evaluateEdgeTransform(content, baseAtts, normTransform, baseBundles);
      content = transformed.content;
      if (normTransform.pickAttachments !== undefined) {
        // 显式写入（含空数组 []），确保 pickAttachments:"none" 不会回退继承 delivery.attachments。
        attachmentsByEdge[edgeId] = transformed.attachments;
        if (transformed.bundleItems !== undefined) {
          bundleItemsByEdge[edgeId] = transformed.bundleItems;
        }
      } else {
        if (edgeAttachments) attachmentsByEdge[edgeId] = edgeAttachments;
        if (edgeBundleItems && edgeBundleItems.length > 0) bundleItemsByEdge[edgeId] = edgeBundleItems;
      }
      if (dataTypeByEdge[edgeId] === undefined && transformed.dataType !== undefined) {
        dataTypeByEdge[edgeId] = transformed.dataType;
      }
    } else {
      if (edgeAttachments) attachmentsByEdge[edgeId] = edgeAttachments;
      if (edgeBundleItems && edgeBundleItems.length > 0) {
        bundleItemsByEdge[edgeId] = edgeBundleItems;
      }
    }

    if (dataTypeByEdge[edgeId] === undefined && edge.kind !== "reject" && edge.kind !== "error") {
      dataTypeByEdge[edgeId] = inferEdgeOutputDataType(host, rt, edge, result);
    }
    byEdge[edgeId] = {
      content,
      hash: StalenessEngine.computeEdgeDeliveryHash(content, normTransform),
    };
  }
  return {
    primary,
    byEdge,
    attachments: result.attachments ?? [],
    ...(Object.keys(attachmentsByEdge).length > 0 ? { attachmentsByEdge } : {}),
    ...(result.bundleItems && result.bundleItems.length > 0
      ? { bundleItems: result.bundleItems }
      : {}),
    ...(Object.keys(bundleItemsByEdge).length > 0 ? { bundleItemsByEdge } : {}),
    ...(Object.keys(dataTypeByEdge).length > 0 ? { dataTypeByEdge } : {}),
  };
}

export function contentForEdge(host: RuntimeV2Host, rt: NodeRT, result: NodeResultV2): string {
  const contract = rt.plan.config.outputContract;
  if (rt.plan.primitive === "judge" && result.verdict === "PASS") {
    if (
      rt.plan.config.verifier?.mode === "compare_picker" ||
      (rt.plan.config.verifier?.quotaLoop?.enabled === true &&
        (rt.quotaAccepted?.length ?? 0) > 0)
    ) {
      return result.content;
    }
    const verified = upstreamVerifiedContent(host, rt);
    return verified.length > 0 ? verified : result.content;
  }
  if (contract.mode === "plan_json" && result.plan !== undefined) {
    return JSON.stringify(result.plan, null, 2);
  }
  if (contract.mode === "spec_json" && result.spec !== undefined) {
    return JSON.stringify(result.spec, null, 2);
  }
  return result.content;
}

/** 加强验收器达标配额累计循环（quotaLoop）：累计 N 份 PASS 成果后合包放行，不足自动回流补产。 */
export function applyQuotaLoop(host: RuntimeV2Host, rt: NodeRT, result: NodeResultV2): void {
  if (rt.plan.primitive !== "judge") return;
  if (result.error !== undefined || result.verdict !== "PASS") return;
  const quotaCfg = rt.plan.config.verifier?.quotaLoop;
  if (!quotaCfg?.enabled) return;
  const targetCount = Math.floor(quotaCfg.targetCount);
  if (!Number.isFinite(targetCount) || targetCount < 2) return;

  const isComparePicker = rt.plan.config.verifier?.mode === "compare_picker";
  const itemContent = isComparePicker
    ? result.content
    : (upstreamVerifiedContent(host, rt) || result.content);
  const itemAttachments = isComparePicker
    ? (result.attachments ?? [])
    : (result.attachments && result.attachments.length > 0
        ? result.attachments
        : aggregateAttachments(host, rt));
  const currentRound = rt.rejectCount + 1;
  if (!rt.quotaAccepted) rt.quotaAccepted = [];
  rt.quotaAccepted.push({
    content: itemContent,
    ...(itemAttachments.length > 0 ? { attachments: [...itemAttachments] } : {}),
    round: currentRound,
  });

  const maxRounds = Math.max(targetCount, quotaCfg.maxRounds || targetCount + 2);
  if (
    rt.quotaAccepted.length < targetCount &&
    currentRound < maxRounds &&
    rt.plan.rejectOutgoing.length > 0
  ) {
    const basePrompt = quotaCfg.refillPrompt?.trim() || "请继续生成不重复的新合规成果";
    result.verdict = "REJECT";
    result.route = "reject";
    result.reason = `${basePrompt}（当前已累计达标 ${rt.quotaAccepted.length}/${targetCount} 份，第 ${currentRound}/${maxRounds} 轮）`;
    return;
  }

  const uid = rt.plan.uid;
  const accepted = rt.quotaAccepted;
  const bundleItems: BundleItem[] = accepted.map((item, idx) => ({
    id: `${uid}:quota:${idx + 1}`,
    label: `达标成果 #${idx + 1}`,
    dataType: item.attachments && item.attachments.length > 0 ? "image" : "text",
    fromNodeUid: uid,
    content: item.content,
    ...(item.attachments && item.attachments.length > 0 ? { attachments: item.attachments } : {}),
  }));
  const mergedByUri = new Map<string, MediaAttachment>();
  for (const item of accepted) {
    for (const att of item.attachments ?? []) {
      if (!mergedByUri.has(att.uri)) mergedByUri.set(att.uri, att);
    }
  }
  const mergedAttachments = [...mergedByUri.values()];
  result.content = accepted
    .map((item, idx) => `=== 达标成果 #${idx + 1} ===\n${item.content}`)
    .join("\n\n");
  result.bundleItems = bundleItems;
  if (mergedAttachments.length > 0) {
    result.attachments = mergedAttachments;
  }
  if (result.portOutputs && Object.prototype.hasOwnProperty.call(result.portOutputs, "pass")) {
    result.portOutputs = {
      ...result.portOutputs,
      pass: {
        ...result.portOutputs.pass,
        content: result.content,
        bundleItems,
        ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
      },
    };
  }
}

/** 交付节点（sink）统一落盘与附件导出。 */
export async function writeSinkDelivery(
host: RuntimeV2Host,
  rt: NodeRT,
  delivery: DeliveryPlan,
  entry: number,
): Promise<{
  ok: boolean;
  error?: string;
  artifactRefs: ArtifactRef[];
  exportedAttachments: string[];
}> {
  const uid = rt.plan.uid;
  host.outputs[uid] = delivery.primary;
  const sinkCfg: SinkNodeConfig | undefined = rt.plan.config.sink;
  if (sinkCfg?.writeFile === false) {
    return { ok: true, artifactRefs: [], exportedAttachments: [] };
  }
  const rawOutputPath = sinkCfg?.outputPath?.trim();
  if (!rawOutputPath) {
    return { ok: true, artifactRefs: [], exportedAttachments: [] };
  }

  const writeMode = sinkCfg?.writeMode ?? "overwrite";
  const effectivePath =
    writeMode === "timestamped"
      ? applyTimestampedPath(host, rawOutputPath, host.now())
      : rawOutputPath;

  let finalContent = formatSinkContent(host, delivery, sinkCfg?.format);
  if (writeMode === "append" && host.deps.artifacts) {
    try {
      const previous = await host.deps.artifacts.read(effectivePath);
      if (previous !== undefined && previous.length > 0) {
        finalContent = `${previous}\n\n---\n\n${finalContent}`;
      }
    } catch {
      /* 首次落盘或读取不可用时直接写入当前内容 */
    }
  }

  const artifactRefs: ArtifactRef[] = [];
  const exportedAttachments: string[] = [];
  const exportedBlobHashes: string[] = [];
  if (sinkCfg?.exportAttachments === true && delivery.attachments.length > 0) {
    const exported = exportSinkAttachments(host, uid, effectivePath, delivery.attachments, {
      entry,
      ...(host.deps.blobStore ? { blobStore: host.deps.blobStore } : {}),
    });
    exportedAttachments.push(...exported.paths);
    artifactRefs.push(...exported.refs);
    if (exported.blobHashes && exported.blobHashes.length > 0) {
      exportedBlobHashes.push(...exported.blobHashes);
    }
  }

  if (!host.deps.artifacts) {
    return { ok: true, artifactRefs, exportedAttachments };
  }

  const writePayload = {
    path: effectivePath,
    content: finalContent,
    producerNodeUid: uid,
    branchId: host.branchId,
    runId: host.runId,
    entry,
  } as ArtifactWrite;
  const write = await host.deps.artifacts.write(writePayload);
  host.emit("artifact_written", uid, undefined, {
    path: effectivePath,
    version: write.version,
    ok: write.ok,
    ...(exportedAttachments.length > 0 ? { exportedAttachments } : {}),
    ...(exportedBlobHashes.length > 0 ? { blobHashes: exportedBlobHashes } : {}),
  });
  if (!write.ok) {
    return {
      ok: false,
      error: write.error ?? write.conflict ?? "产物写入失败",
      artifactRefs,
      exportedAttachments,
    };
  }
  artifactRefs.unshift({ path: effectivePath, version: write.version, producerNodeUid: uid });
  host.runArtifacts[effectivePath] = {
    path: effectivePath,
    version: write.version,
    producerNodeUid: uid,
    writtenAt: host.now(),
  };
  return { ok: true, artifactRefs, exportedAttachments };
}

export function formatSinkContent(host: RuntimeV2Host, delivery: DeliveryPlan, format?: SinkNodeConfig["format"]): string {
  if (format === "json") {
    const trimmed = delivery.primary.trim();
    if (trimmed.length > 0) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        /* 非法 JSON 文本自动包装为结构化信封 */
      }
    }
    return JSON.stringify(
      {
        content: delivery.primary,
        attachments: delivery.attachments,
        producedAt: new Date(host.now()).toISOString(),
      },
      null,
      2,
    );
  }
  return delivery.primary;
}

export function applyTimestampedPath(host: RuntimeV2Host, outputPath: string, tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const ext = extname(outputPath);
  if (ext && ext.length < outputPath.length) {
    return `${outputPath.slice(0, -ext.length)}-${stamp}${ext}`;
  }
  return `${outputPath}-${stamp}`;
}

/**
 * 安全导出上游附件到 `<exportRoot>/<dirname(effectivePath)>/assets/<safeFilename>`。
 * 支持三种来源：
 * 1. 工作区相对路径（如 `inputs/hero.png`）；
 * 2. 图本地导入素材 `assets/<file>`（优先查工作区根目录，不存在时回退 `.calcite/graphs/<graphId>/assets/`，严格 realpath 围栏）；
 * 3. `mount://<alias>/<rel>`（通过注入的 `resolveMountUri` 回调只读解析）。
 */
export function exportSinkAttachments(
host: RuntimeV2Host,
  uid: string,
  effectivePath: string,
  attachments: readonly MediaAttachment[],
  opts?: { entry?: number; blobStore?: BlobStorePort },
): { paths: string[]; refs: ArtifactRef[]; blobHashes: string[] } {
  const paths: string[] = [];
  const refs: ArtifactRef[] = [];
  const blobHashes: string[] = [];
  if (!isSafeRelativePath(effectivePath)) return { paths, refs, blobHashes };

  const hasForbiddenSegment = (relPath: string): boolean =>
    relPath
      .split(/[\\/]+/)
      .filter(Boolean)
      .some((seg) => {
        const low = seg.replace(/[. ]+$/, "").toLowerCase();
        return low === ".git" || low === ".calcite";
      });

  if (hasForbiddenSegment(effectivePath)) return { paths, refs, blobHashes };

  const resolveRealBase = (dir: string): string => {
    try {
      return realpathSync(dir);
    } catch {
      const abs = resolve(dir);
      let ancestor = abs;
      while (!existsSync(ancestor)) {
        const parent = dirname(ancestor);
        if (parent === ancestor) return abs;
        ancestor = parent;
      }
      try {
        const ancestorReal = realpathSync(ancestor);
        const tail = relative(ancestor, abs);
        return tail ? resolve(ancestorReal, tail) : ancestorReal;
      } catch {
        return abs;
      }
    }
  };

  const wsReal = resolveRealBase(host.archive.workspaceDir);
  const storeRootDir =
    typeof (host.deps.artifacts as unknown as { rootDir?: unknown } | undefined)?.rootDir === "string"
      ? (host.deps.artifacts as unknown as { rootDir: string }).rootDir
      : undefined;
  const exportRootReal = resolveRealBase(
    host.deps.artifactExportRootDir ?? storeRootDir ?? host.archive.workspaceDir,
  );

  const isCaseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const normKey = (p: string): string => (isCaseInsensitive ? resolve(p).toLowerCase() : resolve(p));
  const isWithinDir = (baseReal: string, cand: string): boolean => {
    const rel = relative(normKey(baseReal), normKey(cand));
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  };

  const resolveAttachmentSource = (uri: string): string | undefined => {
    if (uri.startsWith("mount://")) {
      const mountTail = uri.slice("mount://".length);
      if (!mountTail || hasForbiddenSegment(mountTail)) return undefined;
      if (!host.deps.resolveMountUri) return undefined;
      const resolved = host.deps.resolveMountUri(uri, "read");
      if (!resolved || !existsSync(resolved)) return undefined;
      const real = realpathSync(resolved);
      if (isWithinDir(wsReal, real) && hasForbiddenSegment(relative(wsReal, real))) {
        return undefined;
      }
      return statSync(real).isFile() ? real : undefined;
    }

    if (uri.includes("://") || !isSafeRelativePath(uri) || hasForbiddenSegment(uri)) {
      return undefined;
    }

    const wsCandidate = resolve(wsReal, uri);
    if (existsSync(wsCandidate)) {
      const real = realpathSync(wsCandidate);
      if (isWithinDir(wsReal, real) && !hasForbiddenSegment(relative(wsReal, real)) && statSync(real).isFile()) {
        return real;
      }
    }

    const normUri = uri.replace(/\\/g, "/");
    if (normUri.startsWith("assets/")) {
      const graphIds = [host.graphId, host.deps.assetGraphId].filter(
        (id, idx, arr): id is string => typeof id === "string" && id.length > 0 && arr.indexOf(id) === idx,
      );
      for (const gid of graphIds) {
        try {
          assertSafeId(gid, "graphId");
        } catch {
          continue;
        }
        const graphRoot = resolve(wsReal, ".calcite", "graphs", gid);
        const graphAssetsRoot = resolve(graphRoot, "assets");
        if (!existsSync(graphAssetsRoot)) continue;
        const graphAssetsReal = realpathSync(graphAssetsRoot);
        if (!isWithinDir(wsReal, graphAssetsReal)) continue;
        const assetCandidate = resolve(graphRoot, normUri);
        if (!existsSync(assetCandidate)) continue;
        const real = realpathSync(assetCandidate);
        if (isWithinDir(graphAssetsReal, real) && statSync(real).isFile()) {
          return real;
        }
      }
    }

    return undefined;
  };

  const rawDir = dirname(effectivePath).replace(/\\/g, "/");
  const assetsRelDir = rawDir === "." || rawDir === "" ? "assets" : `${rawDir}/assets`;
  const usedNames = new Set<string>();

  for (const att of attachments) {
    try {
      const uri = typeof att?.uri === "string" ? att.uri.trim() : "";
      if (!uri) continue;
      const srcReal = resolveAttachmentSource(uri);
      if (!srcReal) continue;

      const rawName = basename(att.name?.trim() || uri);
      const sanitized = rawName
        .replace(/[<>:"|?*\\/]/g, "_")
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .replace(/[. ]+$/, "");
      const baseName = sanitized && sanitized !== "." && sanitized !== ".." ? sanitized : "attachment";
      const ext = extname(baseName);
      const stem = ext ? baseName.slice(0, -ext.length) : baseName;
      let finalName = baseName;
      let seq = 2;
      while (usedNames.has(finalName.toLowerCase())) {
        finalName = `${stem}-${seq++}${ext}`;
      }
      usedNames.add(finalName.toLowerCase());

      const destRel = `${assetsRelDir}/${finalName}`;
      if (!isSafeRelativePath(destRel) || hasForbiddenSegment(destRel)) continue;
      const destAbs = resolve(exportRootReal, destRel);
      if (!isWithinDir(exportRootReal, destAbs)) continue;
      const destDir = dirname(destAbs);
      if (existsSync(destDir)) {
        const destDirReal = realpathSync(destDir);
        if (normKey(destDirReal) !== normKey(exportRootReal) && !isWithinDir(exportRootReal, destDirReal)) {
          continue;
        }
      }
      const blobStore = opts?.blobStore ?? host.deps.blobStore;
      let copySource = srcReal;
      let storedBlobHash: string | undefined;
      if (blobStore) {
        const put = blobStore.putFile(srcReal, {
          ...(att.mimeType ? { mimeType: att.mimeType } : {}),
          producerNodeUid: uid,
          runId: host.runId,
          branchId: host.branchId,
          ...(opts?.entry !== undefined ? { entry: opts.entry } : {}),
          sourceName: finalName,
        });
        storedBlobHash = put.blobHash;
        copySource = put.blobPath;
        if (!blobHashes.includes(put.blobHash)) blobHashes.push(put.blobHash);
      }

      if (normKey(destAbs) !== normKey(srcReal)) {
        let alreadyIdentical = false;
        if (storedBlobHash && existsSync(destAbs)) {
          try {
            const st = statSync(destAbs);
            if (st.isFile()) {
              const existingHash = createHash("sha256").update(readFileSync(destAbs)).digest("hex");
              alreadyIdentical = existingHash === storedBlobHash;
            }
          } catch {
            alreadyIdentical = false;
          }
        }
        if (!alreadyIdentical) {
          mkdirSync(destDir, { recursive: true });
          copyFileSync(copySource, destAbs);
        }
      }
      paths.push(destRel);
      refs.push({ path: destRel, version: 1, producerNodeUid: uid });
      host.runArtifacts[destRel] = {
        path: destRel,
        version: 1,
        producerNodeUid: uid,
        writtenAt: host.now(),
      };
    } catch {
      /* 虚拟或失效附件 URI 静默跳过，绝不阻断交付 */
    }
  }
  return { paths, refs, blobHashes };
}

// ── Step 9 路由 ─────────────────────────────────────────

/** n8n Debug in Editor：从失败运行 fork 调试分支并 Pin 焦点节点的所有直接上游。 */
export async function seedDebugBranchFromRun(deps: SeedDebugBranchDeps): Promise<{
  branch: ExecutionBranch;
  pinnedNodeUids: string[];
}> {
  if (!deps || !deps.graphId || !deps.sourceRunId || !deps.focusNodeUid || !deps.archive) {
    throw new Error("seedDebugBranchFromRun 需要 { graphId, sourceRunId, focusNodeUid, archive }");
  }
  const plan =
    deps.plan ??
    (deps.topology && deps.prefabs ? compileGraphV2(deps.topology, deps.prefabs) : undefined);
  if (!plan) throw new Error("seedDebugBranchFromRun 需要 plan，或 topology + prefabs");
  if (!plan.nodes[deps.focusNodeUid]) {
    throw new Error(`焦点节点不在计划内：${deps.focusNodeUid}`);
  }
  const sourceBranchId =
    deps.sourceBranchId ?? deps.runCatalog?.getRunMeta(deps.sourceRunId)?.branchId ?? "main";

  const branch = deps.archive.forkBranch(deps.graphId, {
    fromBranchId: sourceBranchId,
    atNodeUid: deps.focusNodeUid,
    name: `debug-${deps.sourceRunId.slice(-6)}`,
    description: `从失败运行 ${deps.sourceRunId} 拉回画布调试`,
    plan,
  });

  const pinnedNodeUids: string[] = [];
  const upstream = [...(plan.reverseAdj?.[deps.focusNodeUid] ?? [])].sort(compare);
  for (const uid of upstream) {
    const slot = deps.archive.getSlotMeta(deps.graphId, sourceBranchId, uid);
    if (slot.latestEntry === undefined) continue;
    const record = deps.archive.getEntry(deps.graphId, sourceBranchId, uid, slot.latestEntry);
    if (!record) continue;
    deps.archive.pinSlot(deps.graphId, branch.id, uid, {
      sourceEntry: record.entry,
      payload: {
        content: record.output.content,
        ...(record.output.verdict !== undefined ? { verdict: record.output.verdict } : {}),
        ...(record.output.route !== undefined ? { route: record.output.route } : {}),
        ...(record.output.plan !== undefined ? { plan: record.output.plan } : {}),
        ...(record.output.spec !== undefined ? { spec: record.output.spec } : {}),
      },
      note: `从失败运行 ${deps.sourceRunId} 自动锁定`,
    });
    pinnedNodeUids.push(uid);
  }

  return { branch, pinnedNodeUids };
}
