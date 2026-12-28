/**
 * @calcite/copilot/vault —— 助手内置全局记忆库（AssistantMemoryStore）。
 *
 * 落盘：`<agentDir>/assistant-memory-vault.json`（跨项目持久化，原子写）。
 * 定位：专注 AI 助手个人的长期偏好、铁律、工作流习惯、事实与项目备忘，
 * 按 L0–L3 渐进披露原则自动把置顶核心记忆摘要注入系统提示，其余由助手按需检索。
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const ASSISTANT_MEMORY_CATEGORIES = [
  "preference",
  "rule",
  "fact",
  "workflow",
  "project",
] as const;

export type AssistantMemoryCategory = (typeof ASSISTANT_MEMORY_CATEGORIES)[number];

export interface AssistantMemoryItem {
  id: string;
  title: string;
  content: string;
  category: AssistantMemoryCategory;
  tags: string[];
  pinned: boolean;
  enabled: boolean;
  scope: "global" | "project";
  projectId?: string;
  source: "assistant" | "user";
  createdAt: number;
  updatedAt: number;
  hitCount: number;
}

interface AssistantMemoryFileV1 {
  schemaVersion: 1;
  items: AssistantMemoryItem[];
}

export interface SaveAssistantMemoryInput {
  id?: string;
  title: string;
  content: string;
  category?: AssistantMemoryCategory;
  tags?: string[];
  pinned?: boolean;
  enabled?: boolean;
  scope?: "global" | "project";
  projectId?: string;
  source?: "assistant" | "user";
}

export interface UpdateAssistantMemoryPatch {
  title?: string;
  content?: string;
  category?: AssistantMemoryCategory;
  tags?: string[];
  pinned?: boolean;
  enabled?: boolean;
}

function writeAtomicJson(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, content, "utf8");
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") break;
      const until = Date.now() + 20 * (attempt + 1);
      while (Date.now() < until) {
        /* Windows EPERM 短暂退避 */
      }
    }
  }
  try {
    rmSync(tmpPath, { force: true });
  } catch {
    /* ignore */
  }
  throw lastErr;
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const clean = String(raw ?? "").trim().replace(/^#+/, "").toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean.slice(0, 32));
    if (out.length >= 16) break;
  }
  return out;
}

function normalizeCategory(raw?: string): AssistantMemoryCategory {
  if (raw && (ASSISTANT_MEMORY_CATEGORIES as readonly string[]).includes(raw)) {
    return raw as AssistantMemoryCategory;
  }
  return "preference";
}

const CJK_RUN_RE = /[\u3400-\u9FFF\uF900-\uFAFF]+/g;
const LATIN_TOKEN_RE = /[a-z0-9][a-z0-9_-]*/g;

/**
 * CJK 双字（bigram）+ 拉丁词元分词器：
 * 解决中文无空格长查询（如 "分镜视频合成配置"）在 whitespace split 下完全失配的问题。
 */
export function tokenizeSearchTerms(text: string): string[] {
  const low = String(text ?? "").toLowerCase();
  if (!low.trim()) return [];
  const terms: string[] = [];
  for (const m of low.matchAll(LATIN_TOKEN_RE)) {
    if (m[0].length >= 2) terms.push(m[0]);
  }
  for (const m of low.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    if (run.length === 1) {
      terms.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        terms.push(run.slice(i, i + 2));
      }
    }
  }
  return terms;
}

function countTermFreqs(terms: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const t of terms) map.set(t, (map.get(t) ?? 0) + 1);
  return map;
}

function normalizeScopeId(raw?: string): string {
  return (raw ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function matchesProjectScope(
  item: AssistantMemoryItem,
  scope?: { projectId?: string; graphId?: string },
): boolean {
  if (!scope || (!scope.projectId?.trim() && !scope.graphId?.trim())) return true;
  if (item.scope !== "project") return true;
  const itemPid = normalizeScopeId(item.projectId);
  if (!itemPid) return false;
  const targetPid = normalizeScopeId(scope.projectId);
  const targetGid = normalizeScopeId(scope.graphId);
  if (targetPid && itemPid === targetPid) return true;
  if (targetGid && itemPid === targetGid) return true;
  return false;
}

export class AssistantMemoryStore {
  readonly filePath: string;
  private readonly now: () => number;

  constructor(agentDir: string, options: { now?: () => number } = {}) {
    this.filePath = join(agentDir, "assistant-memory-vault.json");
    this.now = options.now ?? (() => Date.now());
  }

  private loadFile(): AssistantMemoryFileV1 {
    if (!existsSync(this.filePath)) {
      return { schemaVersion: 1, items: [] };
    }
    const raw = readFileSync(this.filePath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`助手记忆库 JSON 损坏：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("助手记忆库顶层必须是 JSON 对象");
    }
    const doc = parsed as Partial<AssistantMemoryFileV1>;
    if (!Array.isArray(doc.items)) {
      throw new Error("助手记忆库缺少 items 数组");
    }
    return { schemaVersion: 1, items: doc.items };
  }

  private saveFile(doc: AssistantMemoryFileV1): void {
    writeAtomicJson(this.filePath, `${JSON.stringify(doc, null, 2)}\n`);
  }

  list(filter?: {
    category?: AssistantMemoryCategory;
    tag?: string;
    query?: string;
    pinnedOnly?: boolean;
    includeDisabled?: boolean;
    projectId?: string;
    graphId?: string;
  }): AssistantMemoryItem[] {
    let items = this.loadFile().items.map((item) => ({ ...item, tags: [...item.tags] }));
    if (!filter?.includeDisabled) {
      items = items.filter((item) => item.enabled !== false);
    }
    if (filter?.projectId || filter?.graphId) {
      items = items.filter((item) =>
        matchesProjectScope(item, {
          ...(filter.projectId ? { projectId: filter.projectId } : {}),
          ...(filter.graphId ? { graphId: filter.graphId } : {}),
        }),
      );
    }
    if (filter?.category) {
      items = items.filter((item) => item.category === filter.category);
    }
    if (filter?.pinnedOnly) {
      items = items.filter((item) => item.pinned);
    }
    if (filter?.tag?.trim()) {
      const t = filter.tag.trim().replace(/^#+/, "").toLowerCase();
      items = items.filter((item) => item.tags.includes(t));
    }
    if (filter?.query?.trim()) {
      const q = filter.query.trim().toLowerCase();
      const qTerms = [...new Set(tokenizeSearchTerms(q))];
      items = items.filter((item) => {
        const hay = `${item.title}\n${item.content}\n${item.tags.join(" ")}`.toLowerCase();
        if (hay.includes(q)) return true;
        if (qTerms.length === 0) return false;
        let hits = 0;
        for (const t of qTerms) {
          if (hay.includes(t)) hits += 1;
        }
        return hits >= Math.min(2, qTerms.length);
      });
    }
    return items.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
  }

  search(
    query: string,
    options?: {
      category?: AssistantMemoryCategory;
      limit?: number;
      recordHits?: boolean;
      projectId?: string;
      graphId?: string;
    },
  ): AssistantMemoryItem[] {
    const q = query.trim().toLowerCase();
    const limit = Math.max(1, Math.min(50, Math.round(options?.limit ?? 10)));
    if (!q) {
      return this.list({
        ...(options?.category ? { category: options.category } : {}),
        ...(options?.projectId ? { projectId: options.projectId } : {}),
        ...(options?.graphId ? { graphId: options.graphId } : {}),
      }).slice(0, limit);
    }
    const doc = this.loadFile();
    const candidates = doc.items.filter((item) => {
      if (item.enabled === false) return false;
      if (options?.category && item.category !== options.category) return false;
      if (options?.projectId || options?.graphId) {
        if (
          !matchesProjectScope(item, {
            ...(options.projectId ? { projectId: options.projectId } : {}),
            ...(options.graphId ? { graphId: options.graphId } : {}),
          })
        ) {
          return false;
        }
      }
      return true;
    });
    if (candidates.length === 0) return [];

    const queryTerms = [...new Set([...tokenizeSearchTerms(q), ...q.split(/\s+/).filter((s) => s.length >= 2)])];
    const indexed = candidates.map((item) => {
      const titleTokens = tokenizeSearchTerms(item.title);
      const tagTokens = tokenizeSearchTerms(item.tags.join(" "));
      const contentTokens = tokenizeSearchTerms(item.content);
      const titleTf = countTermFreqs(titleTokens);
      const tagTf = countTermFreqs(tagTokens);
      const contentTf = countTermFreqs(contentTokens);
      const docTerms = new Set([...titleTf.keys(), ...tagTf.keys(), ...contentTf.keys()]);
      return {
        item,
        titleLow: item.title.toLowerCase(),
        contentLow: item.content.toLowerCase(),
        tagsLow: item.tags.join(" ").toLowerCase(),
        titleTf,
        tagTf,
        contentTf,
        docTerms,
        docLen: Math.max(1, titleTokens.length + tagTokens.length + contentTokens.length),
      };
    });

    const N = indexed.length;
    const avgLen = indexed.reduce((s, d) => s + d.docLen, 0) / Math.max(1, N);
    const df = new Map<string, number>();
    for (const term of queryTerms) {
      let count = 0;
      for (const entry of indexed) {
        if (entry.docTerms.has(term) || entry.titleLow.includes(term) || entry.contentLow.includes(term)) {
          count += 1;
        }
      }
      df.set(term, count);
    }

    const k1 = 1.2;
    const b = 0.5;
    const scored: Array<{ item: AssistantMemoryItem; score: number }> = [];
    for (const entry of indexed) {
      let score = 0;
      if (entry.titleLow.includes(q)) score += 10;
      if (entry.contentLow.includes(q)) score += 6;
      if (entry.tagsLow.includes(q)) score += 5;

      const norm = 1 - b + b * (entry.docLen / Math.max(1, avgLen));
      for (const term of queryTerms) {
        const tf =
          (entry.titleTf.get(term) ?? 0) * 3.0 +
          (entry.tagTf.get(term) ?? 0) * 2.4 +
          (entry.contentTf.get(term) ?? 0) * 1.2 +
          (entry.titleTf.size === 0 && entry.titleLow.includes(term) ? 2.0 : 0) +
          (entry.contentTf.size === 0 && entry.contentLow.includes(term) ? 1.0 : 0);
        if (tf <= 0) continue;
        const termDf = df.get(term) ?? 0;
        const idf = Math.log(1 + (N - termDf + 0.5) / (termDf + 0.5));
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * norm));
      }

      if (score > 0) {
        if (entry.item.pinned) score += 1.5;
        if (entry.item.scope === "project" && (options?.projectId || options?.graphId)) score += 1.5;
        scored.push({ item: entry.item, score });
      }
    }
    scored.sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt);
    const top = scored.slice(0, limit);
    if (options?.recordHits && top.length > 0) {
      for (const hit of top) {
        hit.item.hitCount = (hit.item.hitCount ?? 0) + 1;
      }
      this.saveFile(doc);
    }
    return top.map((h) => ({ ...h.item, tags: [...h.item.tags] }));
  }

  save(input: SaveAssistantMemoryInput): { item: AssistantMemoryItem; created: boolean } {
    const title = (input.title ?? "").trim();
    const content = (input.content ?? "").trim();
    if (!title || !content) {
      throw new Error("记忆标题（title）与正文（content）均不能为空");
    }
    const doc = this.loadFile();
    const now = this.now();
    const existingIdx = doc.items.findIndex(
      (i) => (input.id && i.id === input.id) || i.title.toLowerCase() === title.toLowerCase(),
    );
    if (existingIdx >= 0) {
      const prev = doc.items[existingIdx]!;
      const updated: AssistantMemoryItem = {
        ...prev,
        title,
        content,
        category: input.category ? normalizeCategory(input.category) : prev.category,
        tags: input.tags !== undefined ? normalizeTags(input.tags) : prev.tags,
        pinned: input.pinned !== undefined ? Boolean(input.pinned) : prev.pinned,
        enabled: input.enabled !== undefined ? Boolean(input.enabled) : prev.enabled,
        ...(input.scope ? { scope: input.scope } : {}),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        updatedAt: now,
      };
      doc.items[existingIdx] = updated;
      this.saveFile(doc);
      return { item: { ...updated, tags: [...updated.tags] }, created: false };
    }

    const created: AssistantMemoryItem = {
      id: input.id?.trim() || `mem_${randomUUID().slice(0, 10)}`,
      title,
      content,
      category: normalizeCategory(input.category),
      tags: normalizeTags(input.tags),
      pinned: Boolean(input.pinned),
      enabled: input.enabled !== false,
      scope: input.scope === "project" ? "project" : "global",
      ...(input.projectId ? { projectId: input.projectId } : {}),
      source: input.source === "user" ? "user" : "assistant",
      createdAt: now,
      updatedAt: now,
      hitCount: 0,
    };
    doc.items.push(created);
    this.saveFile(doc);
    return { item: { ...created, tags: [...created.tags] }, created: true };
  }

  update(id: string, patch: UpdateAssistantMemoryPatch): AssistantMemoryItem {
    const doc = this.loadFile();
    const idx = doc.items.findIndex((i) => i.id === id);
    if (idx < 0) throw new Error(`未找到记忆条目：${id}`);
    const prev = doc.items[idx]!;
    const updated: AssistantMemoryItem = {
      ...prev,
      ...(patch.title !== undefined && patch.title.trim() ? { title: patch.title.trim() } : {}),
      ...(patch.content !== undefined && patch.content.trim() ? { content: patch.content.trim() } : {}),
      ...(patch.category !== undefined ? { category: normalizeCategory(patch.category) } : {}),
      ...(patch.tags !== undefined ? { tags: normalizeTags(patch.tags) } : {}),
      ...(typeof patch.pinned === "boolean" ? { pinned: patch.pinned } : {}),
      ...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
      updatedAt: this.now(),
    };
    doc.items[idx] = updated;
    this.saveFile(doc);
    return { ...updated, tags: [...updated.tags] };
  }

  delete(id: string): { deleted: boolean; id: string } {
    const doc = this.loadFile();
    const before = doc.items.length;
    doc.items = doc.items.filter((i) => i.id !== id);
    if (doc.items.length === before) return { deleted: false, id };
    this.saveFile(doc);
    return { deleted: true, id };
  }

  /**
   * 渐进披露系统提示摘要：仅注入置顶核心记忆（受字节预算与项目作用域保护）与总记忆数提示，
   * 其余非置顶条目由助手按需调用 `assistant_memory_search` 检索。
   */
  buildPromptDigest(
    maxCharsOrOpts: number | { maxChars?: number; projectId?: string; graphId?: string } = 1200,
  ): string | undefined {
    const opts =
      typeof maxCharsOrOpts === "number" ? { maxChars: maxCharsOrOpts } : (maxCharsOrOpts ?? {});
    const maxChars = Math.max(200, opts.maxChars ?? 1200);
    const allEnabled = this.list({
      includeDisabled: false,
      ...(opts.projectId ? { projectId: opts.projectId } : {}),
      ...(opts.graphId ? { graphId: opts.graphId } : {}),
    });
    if (allEnabled.length === 0) return undefined;
    const pinned = allEnabled.filter((i) => i.pinned);
    const lines: string[] = [];
    let used = 0;
    for (const item of pinned) {
      const compactContent = item.content.replace(/\s+/g, " ").trim().slice(0, 180);
      const scopeTag = item.scope === "project" ? "·项目" : "";
      const line = `- [${item.category}${scopeTag}] ${item.title}: ${compactContent}`;
      if (used + line.length > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    const remaining = allEnabled.length - lines.length;
    if (lines.length === 0) {
      return `助手全局记忆库共有 ${allEnabled.length} 条记忆（暂无置顶核心条目），需要时可调用 assistant_memory_search / assistant_memory_list 检索。`;
    }
    return [
      `助手全局记忆库核心记忆（置顶 ${lines.length} 条${remaining > 0 ? `，另有 ${remaining} 条可按需调用 assistant_memory_search 检索` : ""}）：`,
      ...lines,
    ].join("\n");
  }
}
