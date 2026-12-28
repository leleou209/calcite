/**
 * Wave C · GV-5 Cross-Mission Institutional Memory & Post-Mission `_playbook` Distillation.
 *
 * Deterministic (0-LLM) institutional memory for Calcite Governance missions:
 * - `distillMissionToPlaybook`: triggered when a root mission is accepted; extracts verified
 *   contracts, human steers/amendments, and recurring rework / mechanical check failure hints
 *   into `.calcite/missions/_playbook/lessons.json` + human-readable `lessons.md` (bounded,
 *   deduplicated by content fingerprint, never re-distilling its own seeded lessons).
 * - `retrievePlaybookLessonsForMission`: scores prior repo lessons via CJK bigram + Latin token
 *   + path overlap + prefab overlap + recurrence boost, returning top-K (`<= 1.2 KB` default)
 *   ready to seed into a new mission's `constraints.md` (`## Prior Repo Lessons`) and prompt context.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex, type Governance as G, type VaultPort } from "@calcite/contract";
import { missionFolderFor } from "./mission-vault.ts";
import type { Projection } from "./store.ts";

export const PLAYBOOK_DIR_RELATIVE = ".calcite/missions/_playbook";
export const PLAYBOOK_JSON_FILENAME = "lessons.json";
export const PLAYBOOK_MD_FILENAME = "lessons.md";
export const DEFAULT_PLAYBOOK_MAX_LESSONS = 120;
export const DEFAULT_PLAYBOOK_MAX_CHARS = 1_200;
export const DEFAULT_PLAYBOOK_MAX_ITEMS = 8;

export type PlaybookLessonCategory =
  | "contract"
  | "steer"
  | "rework_hint"
  | "mechanical_failure";

export interface PlaybookLesson {
  id: string;
  fingerprint: string;
  category: PlaybookLessonCategory;
  summary: string;
  detail?: string;
  sourceOrderId: string;
  sourceGraphId: string;
  paths: string[];
  prefabs: string[];
  occurrences: number;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface PlaybookStoreFile {
  schemaVersion: 1;
  updatedAt: number;
  lessons: PlaybookLesson[];
}

export interface DistillMissionInput {
  workspaceDir: string;
  rootOrderId: string;
  graphId: string;
  snapshot: Projection;
  vault?: VaultPort;
  nowMs?: number;
  maxLessons?: number;
}

export interface DistillMissionResult {
  added: number;
  updated: number;
  total: number;
  jsonPath: string;
  markdownPath: string;
  extracted: PlaybookLesson[];
}

export interface PlaybookRetrievalQuery {
  goal: string;
  targetPaths?: readonly string[];
  prefabs?: readonly string[];
  maxChars?: number;
  maxItems?: number;
}

export interface ScoredPlaybookLesson {
  lesson: PlaybookLesson;
  score: number;
  matchedPaths: string[];
  matchedPrefabs: string[];
  matchedTerms: number;
}

export interface PlaybookRetrievalResult {
  lessons: ScoredPlaybookLesson[];
  markdown: string;
  promptContext: string;
  totalChars: number;
}

interface CandidateLesson {
  category: PlaybookLessonCategory;
  summary: string;
  detail?: string;
  extraPaths?: readonly string[];
  extraPrefabs?: readonly string[];
}

const PATH_TOKEN_RE = /(?:^|[\s`'"(\[{，。；：、])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.*-]+|[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|css|html|py|go|rs|sql|yml|yaml))\b/g;
const PREFAB_TOKEN_RE = /\b(?:builtin|ws|user):[a-z0-9][a-z0-9_-]*\b/gi;
const PLACEHOLDER_LINES = new Set([
  "_no contracts recorded yet._",
  "_record disjoint ownedpaths per parallel step here._",
  "- (none)",
]);
const MECHANICAL_RE =
  /mechanical|OUTSIDE_OWNED_PATHS|diff_claim_mismatch|exitCode|exit\s+code|Auto-verify|机械检查|退出码|工作区\s*diff|声称修改|越界写/i;

const CATEGORY_PRIORITY: Record<PlaybookLessonCategory, number> = {
  mechanical_failure: 4,
  rework_hint: 3,
  steer: 2,
  contract: 1,
};

const CATEGORY_LABEL: Record<PlaybookLessonCategory, string> = {
  contract: "Contract",
  steer: "Steer",
  rework_hint: "Rework",
  mechanical_failure: "Check",
};

export function playbookPathsFor(workspaceDir: string): {
  dir: string;
  jsonPath: string;
  markdownPath: string;
} {
  const dir = join(workspaceDir, ".calcite", "missions", "_playbook");
  return {
    dir,
    jsonPath: join(dir, PLAYBOOK_JSON_FILENAME),
    markdownPath: join(dir, PLAYBOOK_MD_FILENAME),
  };
}

function writeAtomicUtf8(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

function cleanLine(raw: string): string {
  return raw
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^\s*[-*+]\s*/, "")
    .replace(/^\[[^\]]+\]\s*/, "")
    .replace(/\*\*\[[^\]]+\]\*\*\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizePath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

function extractPathsFromText(text: string): string[] {
  const found = new Set<string>();
  PATH_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PATH_TOKEN_RE.exec(text)) !== null) {
    const p = normalizePath(match[1] ?? "");
    if (!p || p.startsWith(".") || /^[0-9.]+$/.test(p) || p.includes("://")) continue;
    found.add(p);
  }
  return [...found];
}

function extractPrefabsFromText(text: string): string[] {
  const found = new Set<string>();
  PREFAB_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PREFAB_TOKEN_RE.exec(text)) !== null) {
    found.add(match[0].toLowerCase());
  }
  return [...found];
}

function fingerprintOf(category: PlaybookLessonCategory, summary: string): string {
  const norm = summary
    .toLowerCase()
    .replace(/[`'"()\[\]{}，。；：、,.!?;:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return sha256Hex(`${category}\0${norm}`).slice(0, 24);
}

function collectSubtreeWrites(snapshot: Projection, rootOrderId: string): G.OrderWrite[] {
  const ids = new Set<string>([rootOrderId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const write of snapshot.orders.values()) {
      const parentId = write.order.parent?.orderId;
      if (parentId && ids.has(parentId) && !ids.has(write.order.id)) {
        ids.add(write.order.id);
        grew = true;
      }
    }
  }
  const out: G.OrderWrite[] = [];
  for (const id of ids) {
    const w = snapshot.orders.get(id);
    if (w) out.push(w);
  }
  return out;
}

function extractMarkdownSectionLines(content: string, headingRe: RegExp): string[] {
  const match = headingRe.exec(content);
  if (!match) return [];
  const rest = content.slice(match.index + match[0].length);
  const nextHeading = /\r?\n##\s+/m.exec(rest);
  const body = nextHeading ? rest.slice(0, nextHeading.index) : rest;
  const out: string[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith(">") || trimmed.startsWith("#")) continue;
    const cleaned = cleanLine(trimmed);
    if (!cleaned || cleaned.length < 6) continue;
    if (PLACEHOLDER_LINES.has(cleaned.toLowerCase())) continue;
    out.push(cleaned);
  }
  return out;
}

function extractCandidates(input: DistillMissionInput): CandidateLesson[] {
  const candidates: CandidateLesson[] = [];
  const subtree = collectSubtreeWrites(input.snapshot, input.rootOrderId);
  const subtreeIds = new Set(subtree.map((w) => w.order.id));
  const missionPrefabs = new Set<string>();

  for (const write of subtree) {
    const pol = input.snapshot.policies.get(write.order.id);
    for (const p of pol?.allowedPrefabIds ?? []) {
      if (p !== "builtin:commander") missionPrefabs.add(p.toLowerCase());
    }
  }

  // 1. Verified contracts & live steers from Mission Vault (`contracts.md` & `constraints.md`)
  //    STRICTLY ignores `## Prior Repo Lessons` to prevent self-echo amplification.
  if (input.vault) {
    const folder = missionFolderFor(input.rootOrderId);
    const contractsRead = input.vault.read(`${folder}/contracts.md`, { recordHit: false });
    if (contractsRead?.content) {
      for (const heading of [
        /^##\s+Interface\s*&\s*Data\s+Contracts\s*$/im,
        /^##\s+Path\s+Ownership\s*&\s*Sharding\s*$/im,
      ]) {
        for (const line of extractMarkdownSectionLines(contractsRead.content, heading)) {
          candidates.push({ category: "contract", summary: line.slice(0, 260) });
        }
      }
    }
    const constraintsRead = input.vault.read(`${folder}/constraints.md`, { recordHit: false });
    if (constraintsRead?.content) {
      for (const line of extractMarkdownSectionLines(
        constraintsRead.content,
        /^##\s+Live\s+Constraints\s*&\s*Steers\s*$/im,
      )) {
        if (/^Hard deadline:/i.test(line)) continue;
        candidates.push({ category: "steer", summary: line.slice(0, 260) });
      }
    }
  }

  // 2. Requirements / amendments & step rework escalation hints across mission subtree
  for (const write of subtree) {
    for (const req of write.order.requirements ?? []) {
      const text = cleanLine(req.text);
      if (text.length >= 6) {
        candidates.push({ category: "steer", summary: text.slice(0, 260) });
      }
    }
    for (const step of write.steps) {
      const extStep = step as G.Step & {
        reworkCount?: number;
        reworkEscalationHint?: {
          stepId: string;
          reworkCount: number;
          lastReason: string;
          message?: string;
        };
      };
      const stepPrefabs: string[] = [];
      if (step.assignee.kind === "worker" && typeof step.assignee.incarnation === "string") {
        const inc = step.assignee.incarnation;
        if (inc.startsWith("ephemeral:")) stepPrefabs.push(inc.slice("ephemeral:".length));
        else if (inc.startsWith("pool:")) stepPrefabs.push(inc.slice("pool:".length));
      }
      if (extStep.reworkEscalationHint?.lastReason) {
        const reason = cleanLine(extStep.reworkEscalationHint.lastReason);
        if (reason.length >= 6) {
          candidates.push({
            category: MECHANICAL_RE.test(reason) ? "mechanical_failure" : "rework_hint",
            summary: reason.slice(0, 260),
            detail: `step=${step.id}, reworks=${extStep.reworkEscalationHint.reworkCount}`,
            extraPrefabs: stepPrefabs,
          });
        }
      }
    }
  }

  // 3. Shared board `steer` or `@all` messages scoped to this mission subtree
  for (const msg of input.snapshot.boardMessages ?? []) {
    if (msg.orderId && !subtreeIds.has(msg.orderId)) continue;
    const isSteer = msg.kind === "steer" || msg.mentions.some((m) => m === "all" || m === "@all");
    if (!isSteer) continue;
    const body = cleanLine(msg.body);
    if (body.length >= 6) {
      candidates.push({ category: "steer", summary: body.slice(0, 260) });
    }
  }

  // 4. Rework / reject rulings & mechanical check failures from rulings + failed effect results
  for (const [reportId, rulingList] of input.snapshot.rulings.entries()) {
    const report = input.snapshot.reports.get(reportId);
    if (report && !subtreeIds.has(report.orderId)) continue;
    for (const ruling of rulingList) {
      if (!subtreeIds.has(ruling.target.orderId)) continue;
      if (ruling.decision.kind !== "rework" && ruling.decision.kind !== "supplement" && ruling.decision.kind !== "revise") continue;
      const reason = cleanLine(ruling.decision.reason ?? "");
      if (reason.length < 6) continue;
      const guidance = "nextGuidance" in ruling.decision && typeof ruling.decision.nextGuidance === "string"
        ? cleanLine(ruling.decision.nextGuidance)
        : undefined;
      candidates.push({
        category: MECHANICAL_RE.test(reason) ? "mechanical_failure" : "rework_hint",
        summary: reason.slice(0, 260),
        ...(guidance ? { detail: guidance.slice(0, 200) } : {}),
      });
    }
  }

  for (const [effectId, result] of input.snapshot.results.entries()) {
    if (result.state !== "failed") continue;
    const effect = input.snapshot.effects.get(effectId);
    if (!effect || !subtreeIds.has(effect.orderId)) continue;
    const reason = cleanLine(result.reason ?? "");
    if (reason.length < 6) continue;
    if (MECHANICAL_RE.test(reason)) {
      candidates.push({ category: "mechanical_failure", summary: reason.slice(0, 260) });
    }
  }

  // Attach fallback mission prefabs only when a lesson explicitly lacks prefab tags and has <= 3 mission prefabs
  if (missionPrefabs.size > 0 && missionPrefabs.size <= 3) {
    const fallbackPrefabs = [...missionPrefabs];
    for (const cand of candidates) {
      if (!cand.extraPrefabs?.length && extractPrefabsFromText(cand.summary).length === 0) {
        cand.extraPrefabs = fallbackPrefabs;
      }
    }
  }
  return candidates;
}

/** Load persisted `_playbook/lessons.json` safely (returns `[]` if missing or corrupt). */
export function loadPlaybookLessons(workspaceDir: string): PlaybookLesson[] {
  const { jsonPath } = playbookPathsFor(workspaceDir);
  if (!existsSync(jsonPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as Partial<PlaybookStoreFile>;
    if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.lessons)) return [];
    return parsed.lessons.filter(
      (item): item is PlaybookLesson =>
        Boolean(
          item &&
            typeof item === "object" &&
            typeof item.id === "string" &&
            typeof item.fingerprint === "string" &&
            typeof item.summary === "string" &&
            Array.isArray(item.paths) &&
            Array.isArray(item.prefabs),
        ),
    );
  } catch {
    return [];
  }
}

function renderPlaybookMarkdown(lessons: readonly PlaybookLesson[], updatedAt: number): string {
  const groups: Array<{ title: string; categories: readonly PlaybookLessonCategory[] }> = [
    { title: "Verified Contracts & Ownership", categories: ["contract"] },
    { title: "Human Steers & Repo Constraints", categories: ["steer"] },
    { title: "Recurring Rework & Mechanical Failure Hints", categories: ["mechanical_failure", "rework_hint"] },
  ];
  const lines: string[] = [
    "# Workspace Mission Playbook",
    "",
    `> Auto-distilled deterministic institutional memory (${lessons.length} lessons, updated ${new Date(updatedAt).toISOString()}).`,
    "",
  ];
  for (const group of groups) {
    const items = lessons
      .filter((l) => group.categories.includes(l.category))
      .sort((a, b) => b.occurrences - a.occurrences || b.lastSeenAt - a.lastSeenAt);
    lines.push(`## ${group.title}`, "");
    if (items.length === 0) {
      lines.push("_None recorded yet._", "");
      continue;
    }
    for (const item of items) {
      const tags: string[] = [];
      if (item.occurrences > 1) tags.push(`x${item.occurrences}`);
      if (item.paths.length > 0) tags.push(`paths: ${item.paths.slice(0, 3).join(", ")}`);
      if (item.prefabs.length > 0) tags.push(`prefabs: ${item.prefabs.slice(0, 2).join(", ")}`);
      const suffix = tags.length > 0 ? ` _(${tags.join(" | ")})_` : "";
      lines.push(`- **[${CATEGORY_LABEL[item.category]}]** ${item.summary}${suffix}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * Deterministically distill a completed/accepted root mission into workspace
 * `.calcite/missions/_playbook/{lessons.json,lessons.md}` (bounded & fingerprint-deduped).
 */
export function distillMissionToPlaybook(input: DistillMissionInput): DistillMissionResult {
  const nowMs = input.nowMs ?? Date.now();
  const maxLessons = Math.max(10, Math.min(500, input.maxLessons ?? DEFAULT_PLAYBOOK_MAX_LESSONS));
  const { dir, jsonPath, markdownPath } = playbookPathsFor(input.workspaceDir);
  const existing = loadPlaybookLessons(input.workspaceDir);
  const byFingerprint = new Map<string, PlaybookLesson>(
    existing.map((lesson) => [lesson.fingerprint, structuredClone(lesson)]),
  );

  const candidates = extractCandidates(input);
  const seenInRun = new Set<string>();
  let added = 0;
  let updated = 0;
  const extracted: PlaybookLesson[] = [];

  for (const cand of candidates) {
    const fp = fingerprintOf(cand.category, cand.summary);
    if (seenInRun.has(fp)) continue;
    seenInRun.add(fp);

    const combinedText = cand.detail ? `${cand.summary} ${cand.detail}` : cand.summary;
    const paths = [...new Set([...extractPathsFromText(combinedText), ...(cand.extraPaths ?? []).map(normalizePath).filter(Boolean)])];
    const prefabs = [...new Set([...extractPrefabsFromText(combinedText), ...(cand.extraPrefabs ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean)])];

    const prev = byFingerprint.get(fp);
    if (prev) {
      prev.occurrences += 1;
      prev.lastSeenAt = nowMs;
      prev.sourceOrderId = input.rootOrderId;
      prev.sourceGraphId = input.graphId;
      prev.paths = [...new Set([...prev.paths, ...paths])].slice(0, 12);
      prev.prefabs = [...new Set([...prev.prefabs, ...prefabs])].slice(0, 8);
      if (cand.detail && !prev.detail) prev.detail = cand.detail;
      updated += 1;
      extracted.push(structuredClone(prev));
    } else {
      const lesson: PlaybookLesson = {
        id: `pl_${fp.slice(0, 12)}`,
        fingerprint: fp,
        category: cand.category,
        summary: cand.summary,
        ...(cand.detail ? { detail: cand.detail } : {}),
        sourceOrderId: input.rootOrderId,
        sourceGraphId: input.graphId,
        paths: paths.slice(0, 12),
        prefabs: prefabs.slice(0, 8),
        occurrences: 1,
        firstSeenAt: nowMs,
        lastSeenAt: nowMs,
      };
      byFingerprint.set(fp, lesson);
      added += 1;
      extracted.push(structuredClone(lesson));
    }
  }

  const allLessons = [...byFingerprint.values()].sort(
    (a, b) =>
      b.occurrences - a.occurrences ||
      CATEGORY_PRIORITY[b.category] - CATEGORY_PRIORITY[a.category] ||
      b.lastSeenAt - a.lastSeenAt,
  );
  const bounded = allLessons.slice(0, maxLessons);

  if (extracted.length > 0 || existsSync(jsonPath)) {
    mkdirSync(dir, { recursive: true });
    const storeFile: PlaybookStoreFile = { schemaVersion: 1, updatedAt: nowMs, lessons: bounded };
    writeAtomicUtf8(jsonPath, JSON.stringify(storeFile, null, 2) + "\n");
    writeAtomicUtf8(markdownPath, renderPlaybookMarkdown(bounded, nowMs));
  }

  return {
    added,
    updated,
    total: bounded.length,
    jsonPath,
    markdownPath,
    extracted,
  };
}

/** Extract lowercase Latin words + CJK bigrams (with single-Han fallback) for bilingual lexical retrieval. */
export function tokenizeBilingualTerms(text: string): Set<string> {
  const terms = new Set<string>();
  const normalized = text.toLowerCase();
  for (const m of normalized.matchAll(/[a-z0-9][a-z0-9_-]{1,}/g)) {
    terms.add(m[0]);
    if (m[0].includes("-") || m[0].includes("_")) {
      for (const part of m[0].split(/[-_]+/)) {
        if (part.length >= 2) terms.add(part);
      }
    }
  }
  for (const m of normalized.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seq = m[0];
    if (seq.length === 1) {
      terms.add(seq);
    } else {
      for (let i = 0; i < seq.length - 1; i += 1) {
        terms.add(seq.slice(i, i + 2));
      }
    }
  }
  return terms;
}

function pathOverlaps(aRaw: string, bRaw: string): boolean {
  const a = normalizePath(aRaw).replace(/\/\*\*$/, "").toLowerCase();
  const b = normalizePath(bRaw).replace(/\/\*\*$/, "").toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`) || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/**
 * Retrieve and format the top-K most relevant prior workspace playbook lessons for a new mission,
 * strictly bounded to `<= maxChars` (default `1,200` chars) for seeding into `constraints.md`
 * (`## Prior Repo Lessons`) and commander prompt context.
 */
export function retrievePlaybookLessonsForMission(
  workspaceDir: string,
  query: PlaybookRetrievalQuery,
): PlaybookRetrievalResult {
  const lessons = loadPlaybookLessons(workspaceDir);
  if (lessons.length === 0) {
    return { lessons: [], markdown: "", promptContext: "", totalChars: 0 };
  }

  const maxChars = Math.max(120, Math.min(4_000, query.maxChars ?? DEFAULT_PLAYBOOK_MAX_CHARS));
  const maxItems = Math.max(1, Math.min(20, query.maxItems ?? DEFAULT_PLAYBOOK_MAX_ITEMS));
  const goalText = query.goal ?? "";
  const queryPaths = [
    ...new Set([
      ...(query.targetPaths ?? []).map(normalizePath).filter(Boolean),
      ...extractPathsFromText(goalText),
    ]),
  ];
  const queryPrefabs = new Set(
    [
      ...(query.prefabs ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean),
      ...extractPrefabsFromText(goalText),
    ].filter((p) => p !== "builtin:commander"),
  );
  const queryTerms = tokenizeBilingualTerms(goalText);

  const scored: ScoredPlaybookLesson[] = [];
  for (const lesson of lessons) {
    const matchedPaths = lesson.paths.filter((lp) => queryPaths.some((qp) => pathOverlaps(lp, qp)));
    const matchedPrefabs = lesson.prefabs.filter((lp) => queryPrefabs.has(lp));
    const lessonTerms = tokenizeBilingualTerms(`${lesson.summary} ${lesson.detail ?? ""}`);
    let matchedTerms = 0;
    for (const term of queryTerms) {
      if (lessonTerms.has(term)) matchedTerms += 1;
    }

    const termScore = matchedTerms > 0
      ? Math.min(8, matchedTerms * 1.5) + (matchedTerms / Math.max(1, queryTerms.size)) * 2
      : 0;
    const rawScore = matchedPaths.length * 4.5 + matchedPrefabs.length * 2.5 + termScore;
    if (rawScore <= 0) continue;
    const recurrenceBoost = Math.min(lesson.occurrences - 1, 5) * 0.4;
    const categoryBoost = CATEGORY_PRIORITY[lesson.category] * 0.15;
    scored.push({
      lesson,
      score: Number((rawScore + recurrenceBoost + categoryBoost).toFixed(3)),
      matchedPaths,
      matchedPrefabs,
      matchedTerms,
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.lesson.occurrences - a.lesson.occurrences ||
      b.lesson.lastSeenAt - a.lesson.lastSeenAt,
  );

  const picked: ScoredPlaybookLesson[] = [];
  const lines: string[] = [];
  let usedChars = 0;

  for (const entry of scored) {
    if (picked.length >= maxItems) break;
    const { lesson } = entry;
    const occTag = lesson.occurrences > 1 ? ` (x${lesson.occurrences})` : "";
    const pathTag = lesson.paths.length > 0 ? ` [${lesson.paths.slice(0, 2).join(", ")}]` : "";
    let line = `- **[${CATEGORY_LABEL[lesson.category]}${occTag}]** ${lesson.summary}${pathTag}`;
    if (line.length > 260) line = `${line.slice(0, 257)}...`;
    const nextSize = usedChars + (lines.length > 0 ? 1 : 0) + line.length;
    if (nextSize > maxChars) {
      if (lines.length === 0 && maxChars > 32) {
        const clipped = `${line.slice(0, maxChars - 3)}...`;
        lines.push(clipped);
        picked.push(entry);
        usedChars = clipped.length;
      }
      break;
    }
    lines.push(line);
    picked.push(entry);
    usedChars = nextSize;
  }

  const markdown = lines.join("\n");
  const promptContext = markdown
    ? `## Prior Repo Lessons\n${markdown}`
    : "";

  return {
    lessons: picked,
    markdown,
    promptContext,
    totalChars: markdown.length,
  };
}
