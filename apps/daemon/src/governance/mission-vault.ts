/**
 * Mission Knowledge Rack (`missions/<rootOrderId>/`) — auto-provisioned Vault cabinet per root mission.
 *
 * - Provisions `brief.md`, `contracts.md`, and `constraints.md` inside `missions/<rootOrderId>/`.
 * - Appends timestamped entries to `constraints.md` on `@all` / `steer` board posts and order amendments.
 * - Exposes bounded view projection (`MissionCabinetView`) plus read/update helpers for Mission Room RPC.
 */
import { sha256Hex, type Governance as G, type VaultCabinet, type VaultPort } from "@calcite/contract";
import { retrievePlaybookLessonsForMission } from "./playbook-distiller.ts";

export const MISSION_VAULT_ROOT = "missions";
export const MISSION_STARTER_FILES = ["brief.md", "contracts.md", "constraints.md"] as const;
const MAX_PREVIEW_CHARS = 280;
const MAX_CONSTRAINTS_EXCERPT_CHARS = 1_200;
const MAX_FILE_CONTENT_CHARS = 200_000;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_-]{1,80}$/;

export interface MissionCabinetFileSummary {
  name: string;
  path: string;
  title: string;
  revision: number;
  updatedAt: number;
  sizeBytes: number;
  preview: string;
}

export interface MissionCabinetFileDetail {
  name: string;
  path: string;
  content: string;
  revision: number;
  updatedAt: number;
  updatedBy?: string;
}

export interface MissionCabinetView {
  orderId: string;
  cabinetId: string;
  cabinetRef: string;
  folderPath: string;
  title: string;
  writable: boolean;
  files: MissionCabinetFileSummary[];
  constraintsExcerpt?: string;
  priorLessonsExcerpt?: string;
  constraintsDigest?: string;
}

export interface MissionVaultReadResult {
  orderId: string;
  cabinetId: string;
  cabinetRef: string;
  folderPath: string;
  file?: MissionCabinetFileDetail;
  files: Array<MissionCabinetFileSummary & { content?: string }>;
}

export interface MissionVaultUpdateInput {
  file: string;
  content?: string;
  appendText?: string;
  mode?: "replace" | "append";
  expectedRevision?: number;
  updatedBy?: string;
}

export interface MissionVaultUpdateResult {
  orderId: string;
  cabinetId: string;
  cabinetRef: string;
  folderPath: string;
  file: MissionCabinetFileDetail;
}

/** Walk `parent` pointers to find the root mission orderId for any order in the tree. */
export function rootOrderIdFor(
  orders: ReadonlyMap<string, G.OrderWrite | G.Order>,
  orderId: string,
): string {
  const seen = new Set<string>();
  let cursor = orderId;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const entry = orders.get(cursor);
    if (!entry) break;
    const ord = "order" in entry ? entry.order : entry;
    if (!ord.parent?.orderId) return ord.id;
    cursor = ord.parent.orderId;
  }
  return orderId;
}

export function safeMissionSegment(orderId: string): string {
  const trimmed = String(orderId ?? "").trim();
  if (SAFE_SEGMENT_RE.test(trimmed)) return trimmed;
  const cleaned = trimmed.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) || "mission";
  return `${cleaned}_${sha256Hex(trimmed).slice(0, 10)}`;
}

export function missionFolderFor(rootOrderId: string): string {
  return `${MISSION_VAULT_ROOT}/${safeMissionSegment(rootOrderId)}`;
}

/**
 * Validate and normalize a file path inside a single mission's vault folder.
 * Rejects path traversal, absolute/drive paths, hidden segments, or escaping outside `missions/<rootOrderId>/`.
 */
export function safeMissionFilePath(rootOrderId: string, rawFile: string): string {
  if (typeof rawFile !== "string" || !rawFile.trim()) {
    throw new Error("任务知识架文件名不能为空");
  }
  const folder = missionFolderFor(rootOrderId);
  let cleaned = rawFile.trim().replace(/\\/g, "/");
  if (cleaned.startsWith("vault://")) cleaned = cleaned.slice("vault://".length);
  cleaned = cleaned.replace(/^\/+/, "").replace(/\/+/g, "/");
  if (cleaned.startsWith(`${folder}/`)) cleaned = cleaned.slice(folder.length + 1);
  if (/^[A-Za-z]:/.test(cleaned) || /[\u0000-\u001f<>:"|?*]/.test(cleaned)) {
    throw new Error(`任务知识架文件路径不合法：${rawFile}`);
  }
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.length === 0) throw new Error("任务知识架文件名不能为空");
  for (const seg of segments) {
    if (seg === "." || seg === ".." || seg.startsWith(".")) {
      throw new Error(`任务知识架文件路径不允许越界或隐藏段：${rawFile}`);
    }
  }
  const rel = segments.join("/");
  const withExt = /\.(md|markdown|txt|csv|kv|kv\.json)$/i.test(rel) ? rel : `${rel}.md`;
  return `${folder}/${withExt}`;
}

function findCabinetForFolder(
  cabinets: readonly VaultCabinet[] | undefined,
  folder: string,
): VaultCabinet | undefined {
  if (!cabinets?.length) return undefined;
  const lower = folder.toLowerCase();
  return cabinets.find((c) => c.folder === folder || (process.platform === "win32" && c.folder.toLowerCase() === lower));
}

/** Check whether a Vault reference (`cabinetId://...` or path) targets any provisioned mission rack. */
export function isMissionVaultRef(
  vault: VaultPort | undefined,
  ref: string,
  allowedRootOrderIds?: ReadonlySet<string>,
): boolean {
  if (!vault || typeof ref !== "string" || !ref.trim()) return false;
  let cleaned = ref.trim().replace(/\\/g, "/");
  if (cleaned.startsWith("vault://")) cleaned = cleaned.slice("vault://".length);
  const tree = vault.listTree();
  if (cleaned.startsWith("cabinetId://")) {
    const cabId = cleaned.slice("cabinetId://".length);
    const cab = tree.cabinets?.find((c) => c.id === cabId);
    if (!cab || cab.category !== "mission") return false;
    if (!allowedRootOrderIds) return cab.folder.startsWith(`${MISSION_VAULT_ROOT}/`);
    for (const rootId of allowedRootOrderIds) {
      if (cab.folder === missionFolderFor(rootId)) return true;
    }
    return false;
  }
  cleaned = cleaned.replace(/^\/+/, "");
  if (!cleaned.startsWith(`${MISSION_VAULT_ROOT}/`)) return false;
  if (!allowedRootOrderIds) return true;
  for (const rootId of allowedRootOrderIds) {
    const folder = missionFolderFor(rootId);
    if (cleaned === folder || cleaned.startsWith(`${folder}/`)) return true;
  }
  return false;
}

function renderBriefDoc(order: G.Order, graphId: string, branchId: string, nowMs: number): string {
  const criteriaLines = order.criteria.map((c) => `- **${c.id}**: ${c.text.trim()}`).join("\n");
  const deadlineLine = order.deadlineMs !== undefined
    ? `- **Hard Deadline**: ${new Date(order.deadlineMs).toISOString()}\n`
    : "";
  return [
    `# Mission Brief — ${order.id}`,
    "",
    `- **Order ID**: \`${order.id}\``,
    `- **Graph / Branch**: \`${graphId}\` / \`${branchId}\``,
    `- **Mode**: \`${order.mode}\``,
    `- **Created**: ${new Date(nowMs).toISOString()}`,
    deadlineLine.trimEnd(),
    "",
    "## Objective",
    "",
    order.objective.trim(),
    "",
    "## Frozen Acceptance Criteria",
    "",
    criteriaLines || "- (none)",
    "",
  ]
    .filter((line, idx, arr) => !(line === "" && idx > 0 && arr[idx - 1] === ""))
    .join("\n");
}

function renderContractsDoc(orderId: string): string {
  return [
    `# Shared Contracts — ${orderId}`,
    "",
    "> Commanders and Root Assistant record shared interfaces, schemas, and edge cases here before fan-out. Execution workers read this rack read-only.",
    "",
    "## Interface & Data Contracts",
    "",
    "_No contracts recorded yet._",
    "",
    "## Path Ownership & Sharding",
    "",
    "_Record disjoint ownedPaths per parallel step here._",
    "",
  ].join("\n");
}

function renderConstraintsDoc(
  order: G.Order | undefined,
  rootOrderId: string,
  nowMs: number,
  priorLessonsMarkdown?: string,
): string {
  const initialEntries: string[] = [];
  if (order?.deadlineMs !== undefined) {
    initialEntries.push(`- [${new Date(nowMs).toISOString()}] **[deadline]** Hard deadline: ${new Date(order.deadlineMs).toISOString()}`);
  }
  for (const req of order?.requirements ?? []) {
    initialEntries.push(`- [${new Date(nowMs).toISOString()}] **[requirement]** ${req.text.trim()} <!-- entry:${req.id} -->`);
  }
  const priorSection = priorLessonsMarkdown?.trim()
    ? [
        "## Prior Repo Lessons",
        "",
        priorLessonsMarkdown.trim(),
        "",
      ]
    : [];
  return [
    `# Mission Constraints & Steers — ${rootOrderId}`,
    "",
    "> Authoritative constraint card for all commanders and workers in this mission. `@all` / `steer` board messages and requirement amendments are automatically appended below.",
    "",
    ...priorSection,
    "## Live Constraints & Steers",
    "",
    ...initialEntries,
    "",
  ].join("\n");
}

function makePreview(content: string): string {
  const cleaned = content
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith(">"))
    .join(" ")
    .trim();
  return cleaned.length > MAX_PREVIEW_CHARS ? `${cleaned.slice(0, MAX_PREVIEW_CHARS)}…` : cleaned;
}

function extractSectionLines(content: string, headingRe: RegExp): string[] {
  const match = headingRe.exec(content);
  if (!match) return [];
  const rest = content.slice(match.index + match[0].length);
  const nextHeading = /\r?\n##\s+/m.exec(rest);
  const body = nextHeading ? rest.slice(0, nextHeading.index) : rest;
  return body
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith(">") && !line.startsWith("#"));
}

function extractPriorLessonsExcerpt(content: string): string | undefined {
  const lines = extractSectionLines(content, /^##\s+Prior\s+Repo\s+Lessons\s*$/im);
  if (lines.length === 0) return undefined;
  const joined = lines.join("\n");
  return joined.length <= MAX_CONSTRAINTS_EXCERPT_CHARS
    ? joined
    : `${joined.slice(0, MAX_CONSTRAINTS_EXCERPT_CHARS - 1)}…`;
}

function extractLiveConstraintsExcerpt(content: string): string | undefined {
  const liveLines = extractSectionLines(content, /^##\s+Live\s+Constraints\s*&\s*Steers\s*$/im);
  const priorLines = extractSectionLines(content, /^##\s+Prior\s+Repo\s+Lessons\s*$/im);
  const sections: string[] = [];
  if (priorLines.length > 0) {
    sections.push("## Prior Repo Lessons", ...priorLines);
  }
  if (liveLines.length > 0) {
    if (sections.length > 0) sections.push("## Live Constraints & Steers");
    sections.push(...liveLines);
  }
  if (sections.length === 0) {
    const fallbackLines = content
      .replace(/<!--[\s\S]*?-->/g, "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith(">") && !line.startsWith("#"));
    if (fallbackLines.length === 0) return undefined;
    const joined = fallbackLines.join("\n");
    return joined.length <= MAX_CONSTRAINTS_EXCERPT_CHARS
      ? joined
      : `…\n${joined.slice(-MAX_CONSTRAINTS_EXCERPT_CHARS)}`;
  }
  const joined = sections.join("\n");
  if (joined.length <= MAX_CONSTRAINTS_EXCERPT_CHARS) return joined;
  return `…\n${joined.slice(-MAX_CONSTRAINTS_EXCERPT_CHARS)}`;
}

function sortMissionFiles<T extends { name: string }>(files: T[]): T[] {
  const rank = (name: string): number => {
    const idx = (MISSION_STARTER_FILES as readonly string[]).indexOf(name.toLowerCase());
    return idx >= 0 ? idx : 100;
  };
  return [...files].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

function ensureCabinetRecord(
  vault: VaultPort,
  rootOrderId: string,
  graphId: string,
  objective?: string,
): VaultCabinet {
  const folder = missionFolderFor(rootOrderId);
  const existing = findCabinetForFolder(vault.listTree().cabinets, folder);
  if (existing) {
    vault.mkdir(folder);
    return existing;
  }
  const shortObj = (objective ?? "").trim().replace(/\s+/g, " ").slice(0, 36);
  const title = shortObj ? `任务知识架 · ${shortObj}` : `任务知识架 · ${rootOrderId}`;
  const created = vault.mkdir(folder, {
    title,
    category: "mission",
    graphId,
    summary: `任务 ${rootOrderId} 共享简报、契约与实时约束知识架`,
  });
  if (created.cabinet) return created.cabinet;
  const reloaded = findCabinetForFolder(vault.listTree().cabinets, folder);
  if (reloaded) return reloaded;
  return { id: `mission_${safeMissionSegment(rootOrderId)}`, folder, title, category: "mission", graphId };
}

/** Auto-provision `missions/<rootOrderId>/` cabinet + starter docs (idempotent, never overwrites edits). */
export function provisionMissionVault(
  vault: VaultPort,
  input: {
    order: G.Order;
    graphId: string;
    branchId: string;
    nowMs: number;
    workspaceDir?: string;
    targetPaths?: readonly string[];
    prefabs?: readonly string[];
    maxPlaybookChars?: number;
  },
): MissionCabinetView {
  const rootOrderId = input.order.id;
  const folder = missionFolderFor(rootOrderId);
  const cabinet = ensureCabinetRecord(vault, rootOrderId, input.graphId, input.order.objective);

  const briefPath = `${folder}/brief.md`;
  if (!vault.read(briefPath, { recordHit: false })) {
    vault.write({
      path: briefPath,
      content: renderBriefDoc(input.order, input.graphId, input.branchId, input.nowMs),
      format: "md",
      tier: "core",
      updatedBy: "governance-host",
      summary: `Mission ${rootOrderId} brief`,
    });
  }
  const contractsPath = `${folder}/contracts.md`;
  if (!vault.read(contractsPath, { recordHit: false })) {
    vault.write({
      path: contractsPath,
      content: renderContractsDoc(rootOrderId),
      format: "md",
      tier: "core",
      updatedBy: "governance-host",
      summary: `Mission ${rootOrderId} shared contracts`,
    });
  }
  const constraintsPath = `${folder}/constraints.md`;
  if (!vault.read(constraintsPath, { recordHit: false })) {
    let priorLessonsMarkdown: string | undefined;
    if (input.workspaceDir) {
      try {
        const goalText = [
          input.order.objective,
          ...input.order.criteria.map((c) => c.text),
          ...(input.order.requirements ?? []).map((r) => r.text),
        ].join("\n");
        const retrieved = retrievePlaybookLessonsForMission(input.workspaceDir, {
          goal: goalText,
          ...(input.targetPaths ? { targetPaths: input.targetPaths } : {}),
          ...(input.prefabs ? { prefabs: input.prefabs } : {}),
          maxChars: input.maxPlaybookChars ?? MAX_CONSTRAINTS_EXCERPT_CHARS,
        });
        if (retrieved.markdown) priorLessonsMarkdown = retrieved.markdown;
      } catch {
        /* Playbook retrieval failure never blocks mission vault provisioning */
      }
    }
    vault.write({
      path: constraintsPath,
      content: renderConstraintsDoc(input.order, rootOrderId, input.nowMs, priorLessonsMarkdown),
      format: "md",
      tier: "core",
      updatedBy: "governance-host",
      summary: `Mission ${rootOrderId} live constraints`,
    });
  }

  return getMissionCabinetView(vault, rootOrderId, { writable: true }) ?? {
    orderId: rootOrderId,
    cabinetId: cabinet.id,
    cabinetRef: `cabinetId://${cabinet.id}`,
    folderPath: folder,
    title: cabinet.title,
    writable: true,
    files: [],
  };
}

/** Append a timestamped constraint/steer entry to `missions/<rootOrderId>/constraints.md` (idempotent via entryId). */
export function appendMissionConstraint(
  vault: VaultPort,
  input: {
    rootOrderId: string;
    graphId: string;
    branchId?: string;
    order?: G.Order;
    sourceLabel: string;
    text: string;
    entryId?: string;
    extraCriteria?: readonly { id: string; text: string }[];
    nowMs: number;
  },
): boolean {
  const cleanText = input.text.trim();
  if (!cleanText) return false;
  const folder = missionFolderFor(input.rootOrderId);
  const constraintsPath = `${folder}/constraints.md`;

  let existing = vault.read(constraintsPath, { recordHit: false });
  if (!existing) {
    if (input.order) {
      provisionMissionVault(vault, {
        order: input.order,
        graphId: input.graphId,
        branchId: input.branchId ?? "main",
        nowMs: input.nowMs,
      });
    } else {
      ensureCabinetRecord(vault, input.rootOrderId, input.graphId);
      vault.write({
        path: constraintsPath,
        content: renderConstraintsDoc(undefined, input.rootOrderId, input.nowMs),
        format: "md",
        tier: "core",
        updatedBy: "governance-host",
        summary: `Mission ${input.rootOrderId} live constraints`,
      });
    }
    existing = vault.read(constraintsPath, { recordHit: false });
  }

  const marker = input.entryId ? `<!-- entry:${input.entryId} -->` : undefined;
  if (marker && existing?.content.includes(marker)) {
    return false;
  }

  const ts = new Date(input.nowMs).toISOString();
  const safeSource = input.sourceLabel.trim() || "governance";
  const singleLine = cleanText.replace(/\r?\n+/g, " / ");
  const criteriaSuffix = input.extraCriteria?.length
    ? ` (新增验收标准: ${input.extraCriteria.map((c) => `${c.id}: ${c.text}`).join("; ")})`
    : "";
  const line = `- [${ts}] **[${safeSource}]** ${singleLine}${criteriaSuffix}${marker ? ` ${marker}` : ""}`;

  vault.append({
    path: constraintsPath,
    section: "Live Constraints & Steers",
    text: line,
    updatedBy: safeSource,
  });
  return true;
}

/** Build a view-safe summary of a mission's Knowledge Rack (`undefined` if not provisioned). */
export function getMissionCabinetView(
  vault: VaultPort | undefined,
  rootOrderId: string,
  opts?: { writable?: boolean },
): MissionCabinetView | undefined {
  if (!vault) return undefined;
  const folder = missionFolderFor(rootOrderId);
  const tree = vault.listTree({ folder });
  const cabinet = findCabinetForFolder(tree.cabinets, folder);
  if (!cabinet && tree.files.length === 0) return undefined;

  const cabinetId = cabinet?.id ?? `mission_${safeMissionSegment(rootOrderId)}`;
  const files: MissionCabinetFileSummary[] = [];
  let constraintsExcerpt: string | undefined;
  let priorLessonsExcerpt: string | undefined;
  let constraintsDigest: string | undefined;

  for (const meta of tree.files) {
    const read = vault.read(meta.path, { recordHit: false });
    const content = read?.content ?? "";
    files.push({
      name: meta.name,
      path: meta.path,
      title: meta.title,
      revision: meta.revision,
      updatedAt: meta.updatedAt,
      sizeBytes: meta.sizeBytes,
      preview: makePreview(content),
    });
    if (meta.name.toLowerCase() === "constraints.md") {
      constraintsDigest = sha256Hex(content);
      priorLessonsExcerpt = extractPriorLessonsExcerpt(content);
      constraintsExcerpt = extractLiveConstraintsExcerpt(content);
    }
  }

  return {
    orderId: rootOrderId,
    cabinetId,
    cabinetRef: `cabinetId://${cabinetId}`,
    folderPath: folder,
    title: cabinet?.title ?? `任务知识架 · ${rootOrderId}`,
    writable: opts?.writable ?? true,
    files: sortMissionFiles(files),
    ...(constraintsExcerpt !== undefined ? { constraintsExcerpt } : {}),
    ...(priorLessonsExcerpt !== undefined ? { priorLessonsExcerpt } : {}),
    ...(constraintsDigest !== undefined ? { constraintsDigest } : {}),
  };
}

/** Read one specific file or all mission vault docs (auto-provisioning if order is supplied). */
export function readMissionVault(
  vault: VaultPort,
  input: {
    rootOrderId: string;
    file?: string;
    order?: G.Order;
    graphId?: string;
    branchId?: string;
    nowMs?: number;
  },
): MissionVaultReadResult {
  let summary = getMissionCabinetView(vault, input.rootOrderId, { writable: true });
  if (!summary && input.order && input.graphId) {
    summary = provisionMissionVault(vault, {
      order: input.order,
      graphId: input.graphId,
      branchId: input.branchId ?? "main",
      nowMs: input.nowMs ?? Date.now(),
    });
  }
  if (!summary) {
    throw new Error(`任务 ${input.rootOrderId} 尚未创建任务知识架`);
  }

  if (input.file !== undefined) {
    const path = safeMissionFilePath(input.rootOrderId, input.file);
    const read = vault.read(path, { recordHit: false });
    if (!read) {
      throw new Error(`任务知识架文档不存在：${input.file}`);
    }
    const detail: MissionCabinetFileDetail = {
      name: read.meta.name,
      path: read.meta.path,
      content: read.content,
      revision: read.meta.revision,
      updatedAt: read.meta.updatedAt,
      ...(read.meta.updatedBy ? { updatedBy: read.meta.updatedBy } : {}),
    };
    return {
      orderId: summary.orderId,
      cabinetId: summary.cabinetId,
      cabinetRef: summary.cabinetRef,
      folderPath: summary.folderPath,
      file: detail,
      files: summary.files.map((item) => (item.path === detail.path ? { ...item, content: detail.content } : item)),
    };
  }

  const filesWithContent = summary.files.map((item) => {
    const read = vault.read(item.path, { recordHit: false });
    return { ...item, ...(read ? { content: read.content } : {}) };
  });
  return {
    orderId: summary.orderId,
    cabinetId: summary.cabinetId,
    cabinetRef: summary.cabinetRef,
    folderPath: summary.folderPath,
    files: filesWithContent,
  };
}

/** Update (replace or append) a file inside `missions/<rootOrderId>/` with optional optimistic concurrency. */
export function updateMissionVault(
  vault: VaultPort,
  input: MissionVaultUpdateInput & {
    rootOrderId: string;
    order?: G.Order;
    graphId?: string;
    branchId?: string;
    nowMs?: number;
  },
): MissionVaultUpdateResult {
  let summary = getMissionCabinetView(vault, input.rootOrderId, { writable: true });
  if (!summary && input.order && input.graphId) {
    summary = provisionMissionVault(vault, {
      order: input.order,
      graphId: input.graphId,
      branchId: input.branchId ?? "main",
      nowMs: input.nowMs ?? Date.now(),
    });
  }
  if (!summary) {
    throw new Error(`任务 ${input.rootOrderId} 尚未创建任务知识架`);
  }

  const path = safeMissionFilePath(input.rootOrderId, input.file);
  const existing = vault.read(path, { recordHit: false });
  if (input.expectedRevision !== undefined) {
    if (!existing) {
      throw new Error(`任务知识架文档 ${input.file} 尚不存在，修订冲突，请刷新后再编辑`);
    }
    if (existing.meta.revision !== input.expectedRevision) {
      throw new Error(
        `任务知识架文档 ${input.file} 修订冲突（当前 rev ${existing.meta.revision}，提交 rev ${input.expectedRevision}），请刷新后再编辑`,
      );
    }
  }

  const mode = input.mode ?? (input.appendText !== undefined && input.content === undefined ? "append" : "replace");
  const updatedBy = input.updatedBy?.trim() || "user";
  let meta;
  if (mode === "append") {
    const text = (input.appendText ?? input.content ?? "").trim();
    if (!text) throw new Error("追加内容不能为空");
    if (text.length > MAX_FILE_CONTENT_CHARS) throw new Error("任务知识架内容超出长度上限");
    const isConstraints = path.toLowerCase().endsWith("/constraints.md");
    const ts = new Date(input.nowMs ?? Date.now()).toISOString();
    const formatted = isConstraints && !text.startsWith("- [")
      ? `- [${ts}] **[${updatedBy}]** ${text}`
      : text;
    meta = vault.append({
      path,
      text: formatted,
      ...(isConstraints ? { section: "Live Constraints & Steers" } : {}),
      updatedBy,
    }).meta;
  } else {
    if (typeof input.content !== "string") throw new Error("替换内容 content 必须是字符串");
    if (input.content.length > MAX_FILE_CONTENT_CHARS) throw new Error("任务知识架内容超出长度上限");
    meta = vault.write({
      path,
      content: input.content,
      format: "md",
      tier: "core",
      updatedBy,
      summary: `Updated via mission vault RPC (${updatedBy})`,
    }).meta;
  }

  const fresh = vault.read(path, { recordHit: false });
  return {
    orderId: summary.orderId,
    cabinetId: summary.cabinetId,
    cabinetRef: summary.cabinetRef,
    folderPath: summary.folderPath,
    file: {
      name: meta.name,
      path: meta.path,
      content: fresh?.content ?? "",
      revision: meta.revision,
      updatedAt: meta.updatedAt,
      ...(meta.updatedBy ? { updatedBy: meta.updatedBy } : {}),
    },
  };
}
