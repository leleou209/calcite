/**
 * @calcite/node-agent —— 全局通用知识图书馆持久化引擎（GlobalKnowledgeLibrary）。
 *
 * 特点：
 * - 跨项目/跨会话全局共享，默认落盘于 `~/.calcite/knowledge-library/books/<bookId>.json`
 *   （支持环境变量 `CALCITE_GLOBAL_KNOWLEDGE_DIR` 或构造参数覆写，方便测试隔离）；
 * - 严格四级深度渐进披露（Level 0 馆址提示 → Level 1 总馆书目 → Level 2 章节索引 → Level 3 条目正文）；
 * - 免人工批阅：按语义 key 原地原子 upsert、自动统计命中率/耗时/健康态，杜绝重复脏条目。
 */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { writeFileAtomic } from "./knowledge-domain/vault-formats.ts";
import type {
  ActionRecipeEntry,
  ExperienceRuleEntry,
  KnowledgeBook,
  KnowledgeBookMeta,
  KnowledgeBookToc,
  KnowledgeEntryHealth,
  KnowledgeEntryKind,
  KnowledgeLibraryPort,
  KnowledgeOutcomeInput,
  KnowledgeReadEntriesResult,
  KnowledgeSearchHit,
  KnowledgeTocItem,
  KnowledgeUpsertAnchorInput,
  KnowledgeUpsertBookInput,
  KnowledgeUpsertEntryInput,
  KnowledgeUpsertRecipeInput,
  KnowledgeUpsertRuleInput,
  KnowledgeUsageStats,
  UiAnchorEntry,
} from "@calcite/contract";

export function defaultGlobalKnowledgeDir(): string {
  const envDir = process.env.CALCITE_GLOBAL_KNOWLEDGE_DIR?.trim();
  if (envDir) return resolve(envDir);
  return join(homedir(), ".calcite", "knowledge-library");
}

function sanitizeBookId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/\.exe$/i, "")
    .replace(/[^a-z0-9\u4e00-\u9fff._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || `book-${randomUUID().slice(0, 8)}`;
}

function sanitizeKey(raw: string, fallbackPrefix: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9\u4e00-\u9fff._:/-]+/g, "")
    .slice(0, 80);
  return cleaned || `${fallbackPrefix}_${randomUUID().slice(0, 6)}`;
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tags) {
    const clean = String(t).trim();
    if (!clean) continue;
    const low = clean.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    out.push(clean);
  }
  return out;
}

function clampRatio(val: unknown): number | undefined {
  if (typeof val !== "number" || !Number.isFinite(val)) return undefined;
  return Math.min(1, Math.max(0, Math.round(val * 10000) / 10000));
}

function emptyStats(): KnowledgeUsageStats {
  return {
    hits: 0,
    successes: 0,
    failures: 0,
    consecutiveFailures: 0,
  };
}

export function computeEntryHealth(stats: KnowledgeUsageStats): KnowledgeEntryHealth {
  if (stats.consecutiveFailures >= 3) return "stale";
  const totalOutcomes = stats.successes + stats.failures;
  if (stats.consecutiveFailures >= 1 && totalOutcomes >= 2 && stats.successes / totalOutcomes < 0.6) {
    return "flaky";
  }
  if (stats.successes >= 2 && stats.consecutiveFailures === 0) return "verified";
  return "active";
}

function successRateOf(stats: KnowledgeUsageStats): number | undefined {
  const total = stats.successes + stats.failures;
  if (total === 0) return undefined;
  return Math.round((stats.successes / total) * 100) / 100;
}

function tokenize(text: string): string[] {
  const tokens = new Set<string>();
  const low = text.toLowerCase();
  for (const m of low.matchAll(/[a-z0-9_.-]{2,}/g)) {
    tokens.add(m[0]);
  }
  for (const m of low.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seg = m[0];
    if (seg.length <= 8) tokens.add(seg);
    for (let i = 0; i < seg.length; i += 1) {
      if (i + 2 <= seg.length) tokens.add(seg.slice(i, i + 2));
      if (seg.length <= 4) tokens.add(seg[i]!);
    }
  }
  return [...tokens];
}

function scoreText(haystack: string, tokens: readonly string[], weight: number): number {
  if (!haystack || tokens.length === 0) return 0;
  const low = haystack.toLowerCase();
  let s = 0;
  for (const tok of tokens) {
    if (low.includes(tok)) s += weight;
  }
  return s;
}

function bookMetaOf(book: KnowledgeBook): KnowledgeBookMeta {
  const totalHits =
    book.anchors.reduce((acc, a) => acc + (a.stats?.hits ?? 0), 0) +
    book.recipes.reduce((acc, r) => acc + (r.stats?.hits ?? 0), 0) +
    book.rules.reduce((acc, r) => acc + (r.stats?.hits ?? 0), 0);
  return {
    bookId: book.bookId,
    title: book.title,
    domain: book.domain,
    ...(book.appProcess ? { appProcess: book.appProcess } : {}),
    ...(book.windowTitlePattern ? { windowTitlePattern: book.windowTitlePattern } : {}),
    summary: book.summary,
    tags: book.tags,
    anchorCount: book.anchors.length,
    recipeCount: book.recipes.length,
    ruleCount: book.rules.length,
    totalHits,
    updatedAt: book.updatedAt,
  };
}

function anchorToToc(a: UiAnchorEntry): KnowledgeTocItem {
  const parts: string[] = [];
  if (a.automationId) parts.push(`id:${a.automationId}`);
  else if (a.uiName) parts.push(`${a.uiRole ?? "UI"}:${a.uiName}`);
  if (typeof a.rx === "number" && typeof a.ry === "number") {
    parts.push(`(${Math.round(a.rx * 100)}%,${Math.round(a.ry * 100)}%)`);
  }
  return {
    id: a.id,
    key: a.key,
    kind: "anchor",
    title: a.title,
    summary: parts.join(" · ") || a.notes?.slice(0, 60) || "界面锚点",
    ...(a.windowTitlePattern ? { windowTitlePattern: a.windowTitlePattern } : {}),
    tags: a.tags ?? [],
    health: a.health,
    hits: a.stats.hits,
    ...(successRateOf(a.stats) !== undefined ? { successRate: successRateOf(a.stats) } : {}),
    ...(a.stats.avgDurationMs !== undefined ? { avgDurationMs: a.stats.avgDurationMs } : {}),
    hasUiaSelector: Boolean(a.automationId || a.uiName || a.uiRole),
    hasRelativeCoords: typeof a.rx === "number" && typeof a.ry === "number",
    updatedAt: a.updatedAt,
  };
}

function recipeToToc(r: ActionRecipeEntry): KnowledgeTocItem {
  return {
    id: r.id,
    key: r.key,
    kind: "recipe",
    title: r.title,
    summary: r.goal.slice(0, 80),
    ...(r.windowTitlePattern ? { windowTitlePattern: r.windowTitlePattern } : {}),
    tags: r.tags ?? [],
    health: r.health,
    hits: r.stats.hits,
    ...(successRateOf(r.stats) !== undefined ? { successRate: successRateOf(r.stats) } : {}),
    ...(r.stats.avgDurationMs !== undefined ? { avgDurationMs: r.stats.avgDurationMs } : {}),
    stepCount: r.steps.length,
    updatedAt: r.updatedAt,
  };
}

function ruleToToc(r: ExperienceRuleEntry): KnowledgeTocItem {
  return {
    id: r.id,
    key: r.key,
    kind: "rule",
    title: r.title,
    summary: (r.avoidRule ? `避坑：${r.avoidRule}` : r.content).replace(/\s+/g, " ").slice(0, 80),
    ...(r.appliesTo ? { windowTitlePattern: r.appliesTo } : {}),
    tags: r.tags ?? [],
    health: r.health,
    hits: r.stats.hits,
    ...(successRateOf(r.stats) !== undefined ? { successRate: successRateOf(r.stats) } : {}),
    updatedAt: r.updatedAt,
  };
}

function atomicWriteJson(filePath: string, data: unknown): void {
  writeFileAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

const bookMutationChains = new Map<string, Promise<void>>();

function matchesWindowHint(pattern: string | undefined, windowTitle: string | undefined): boolean {
  if (!pattern || !windowTitle) return false;
  return windowTitle.toLowerCase().includes(pattern.toLowerCase());
}

export class GlobalKnowledgeLibrary implements KnowledgeLibraryPort {
  readonly rootDir: string;
  readonly booksDir: string;

  constructor(rootDir?: string) {
    this.rootDir = resolve(rootDir?.trim() || defaultGlobalKnowledgeDir());
    this.booksDir = join(this.rootDir, "books");
  }

  /** 按 bookId 串行化异步变更，防止并发写入同一书本时覆盖丢失条目。 */
  async withBookLock<T>(bookId: string, fn: () => Promise<T> | T): Promise<T> {
    const cleanId = sanitizeBookId(bookId);
    const dirKey = process.platform === "win32" ? this.booksDir.toLowerCase() : this.booksDir;
    const lockKey = `${dirKey}::${cleanId}`;
    const prev = bookMutationChains.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const next = prev.then(() => gate, () => gate);
    bookMutationChains.set(lockKey, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (bookMutationChains.get(lockKey) === next) {
        bookMutationChains.delete(lockKey);
      }
    }
  }

  private bookFilePath(bookId: string): string {
    return join(this.booksDir, `${sanitizeBookId(bookId)}.json`);
  }

  private loadAllBooks(): KnowledgeBook[] {
    if (!existsSync(this.booksDir)) return [];
    const books: KnowledgeBook[] = [];
    for (const file of readdirSync(this.booksDir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const raw = readFileSync(join(this.booksDir, file), "utf8");
        const parsed = JSON.parse(raw) as Partial<KnowledgeBook>;
        if (!parsed || typeof parsed.bookId !== "string" || typeof parsed.title !== "string") continue;
        books.push({
          schemaVersion: 1,
          bookId: parsed.bookId,
          title: parsed.title,
          domain: parsed.domain || "software",
          ...(parsed.appProcess ? { appProcess: parsed.appProcess } : {}),
          ...(parsed.windowTitlePattern ? { windowTitlePattern: parsed.windowTitlePattern } : {}),
          summary: parsed.summary || "",
          tags: Array.isArray(parsed.tags) ? parsed.tags : [],
          anchors: Array.isArray(parsed.anchors) ? parsed.anchors : [],
          recipes: Array.isArray(parsed.recipes) ? parsed.recipes : [],
          rules: Array.isArray(parsed.rules) ? parsed.rules : [],
          createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : Date.now(),
          updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
        });
      } catch {
        /* 跳过损坏文件，不阻塞其他书目 */
      }
    }
    return books;
  }

  getFullBook(bookId: string): KnowledgeBook | undefined {
    const file = this.bookFilePath(bookId);
    if (!existsSync(file)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as KnowledgeBook;
      if (!parsed || typeof parsed.bookId !== "string") return undefined;
      return {
        ...parsed,
        schemaVersion: 1,
        domain: parsed.domain || "software",
        summary: parsed.summary || "",
        tags: Array.isArray(parsed.tags) ? parsed.tags : [],
        anchors: Array.isArray(parsed.anchors) ? parsed.anchors : [],
        recipes: Array.isArray(parsed.recipes) ? parsed.recipes : [],
        rules: Array.isArray(parsed.rules) ? parsed.rules : [],
      };
    } catch {
      return undefined;
    }
  }

  private saveBook(book: KnowledgeBook): void {
    mkdirSync(this.booksDir, { recursive: true });
    atomicWriteJson(this.bookFilePath(book.bookId), book);
  }

  /** Level 1 · 总馆书目（仅返回轻量元信息，零正文膨胀）。 */
  listCatalog(filter?: { domain?: string; appProcess?: string; query?: string }): KnowledgeBookMeta[] {
    let books = this.loadAllBooks();
    if (filter?.domain?.trim()) {
      const dom = filter.domain.trim().toLowerCase();
      books = books.filter((b) => b.domain.toLowerCase() === dom);
    }
    if (filter?.appProcess?.trim()) {
      const proc = filter.appProcess.trim().toLowerCase().replace(/\.exe$/i, "");
      books = books.filter((b) => {
        const bp = (b.appProcess ?? "").toLowerCase().replace(/\.exe$/i, "");
        return (
          (bp && (bp.includes(proc) || proc.includes(bp))) ||
          b.title.toLowerCase().includes(proc) ||
          b.tags.some((t) => t.toLowerCase().includes(proc))
        );
      });
    }
    const qTokens = filter?.query?.trim() ? tokenize(filter.query) : [];
    const metas = books.map((b) => {
      const meta = bookMetaOf(b);
      const qScore =
        qTokens.length === 0
          ? 1
          : scoreText(b.title, qTokens, 4) +
            scoreText(b.appProcess ?? "", qTokens, 4) +
            scoreText(b.summary, qTokens, 2) +
            scoreText(b.tags.join(" "), qTokens, 3);
      return { meta, qScore };
    });
    return metas
      .filter((x) => x.qScore > 0)
      .sort((a, b) => b.qScore - a.qScore || b.meta.totalHits - a.meta.totalHits || b.meta.updatedAt - a.meta.updatedAt)
      .map((x) => x.meta);
  }

  /** Level 2 · 书本目录 / 章节索引（不含长正文与步骤数组，按窗口匹配度置顶）。 */
  openBook(bookId: string, opts?: { kind?: KnowledgeEntryKind; windowTitle?: string }): KnowledgeBookToc | undefined {
    const book = this.getFullBook(bookId);
    if (!book) return undefined;
    const win = opts?.windowTitle?.trim();
    const sortToc = (items: KnowledgeTocItem[]): KnowledgeTocItem[] =>
      items.sort((a, b) => {
        const am = matchesWindowHint(a.windowTitlePattern, win) ? 1 : 0;
        const bm = matchesWindowHint(b.windowTitlePattern, win) ? 1 : 0;
        if (am !== bm) return bm - am;
        const healthRank = (h: KnowledgeEntryHealth) => (h === "verified" ? 3 : h === "active" ? 2 : h === "flaky" ? 1 : 0);
        const hd = healthRank(b.health) - healthRank(a.health);
        if (hd !== 0) return hd;
        return b.hits - a.hits || b.updatedAt - a.updatedAt;
      });

    return {
      meta: bookMetaOf(book),
      anchors: !opts?.kind || opts.kind === "anchor" ? sortToc(book.anchors.map(anchorToToc)) : [],
      recipes: !opts?.kind || opts.kind === "recipe" ? sortToc(book.recipes.map(recipeToToc)) : [],
      rules: !opts?.kind || opts.kind === "rule" ? sortToc(book.rules.map(ruleToToc)) : [],
    };
  }

  /** Level 2 · 跨书渐进检索（返回紧凑索引指针，按需再用 readEntries 取正文）。 */
  search(
    query: string,
    opts?: { bookId?: string; kind?: KnowledgeEntryKind; appProcess?: string; limit?: number },
  ): KnowledgeSearchHit[] {
    const tokens = tokenize(query);
    const limit = Math.min(30, Math.max(1, opts?.limit ?? 12));
    const books = opts?.bookId ? [this.getFullBook(opts.bookId)].filter((b): b is KnowledgeBook => Boolean(b)) : this.loadAllBooks();
    const procFilter = opts?.appProcess?.trim().toLowerCase().replace(/\.exe$/i, "");

    const hits: KnowledgeSearchHit[] = [];
    for (const book of books) {
      if (procFilter) {
        const bp = (book.appProcess ?? "").toLowerCase().replace(/\.exe$/i, "");
        if (!bp.includes(procFilter) && !book.title.toLowerCase().includes(procFilter)) continue;
      }
      const bookBoost =
        scoreText(book.title, tokens, 2) + scoreText(book.appProcess ?? "", tokens, 3);

      if (!opts?.kind || opts.kind === "anchor") {
        for (const a of book.anchors) {
          const score =
            bookBoost +
            scoreText(a.title, tokens, 4) +
            scoreText(a.key, tokens, 4) +
            scoreText(a.uiName ?? "", tokens, 3) +
            scoreText(a.automationId ?? "", tokens, 3) +
            scoreText(a.windowTitlePattern ?? "", tokens, 2) +
            scoreText((a.tags ?? []).join(" "), tokens, 3) +
            scoreText(a.notes ?? "", tokens, 1);
          if (tokens.length === 0 || score > 0) {
            hits.push({
              bookId: book.bookId,
              bookTitle: book.title,
              ...(book.appProcess ? { appProcess: book.appProcess } : {}),
              item: anchorToToc(a),
              score: score + (a.health === "verified" ? 1 : 0),
            });
          }
        }
      }

      if (!opts?.kind || opts.kind === "recipe") {
        for (const r of book.recipes) {
          const score =
            bookBoost +
            scoreText(r.title, tokens, 4) +
            scoreText(r.key, tokens, 4) +
            scoreText(r.goal, tokens, 3) +
            scoreText(r.windowTitlePattern ?? "", tokens, 2) +
            scoreText((r.tags ?? []).join(" "), tokens, 3);
          if (tokens.length === 0 || score > 0) {
            hits.push({
              bookId: book.bookId,
              bookTitle: book.title,
              ...(book.appProcess ? { appProcess: book.appProcess } : {}),
              item: recipeToToc(r),
              score: score + (r.health === "verified" ? 1.5 : 0),
            });
          }
        }
      }

      if (!opts?.kind || opts.kind === "rule") {
        for (const r of book.rules) {
          const score =
            bookBoost +
            scoreText(r.title, tokens, 4) +
            scoreText(r.key, tokens, 4) +
            scoreText(r.avoidRule ?? "", tokens, 3) +
            scoreText(r.appliesTo ?? "", tokens, 2) +
            scoreText((r.tags ?? []).join(" "), tokens, 3) +
            scoreText(r.content, tokens, 1);
          if (tokens.length === 0 || score > 0) {
            hits.push({
              bookId: book.bookId,
              bookTitle: book.title,
              ...(book.appProcess ? { appProcess: book.appProcess } : {}),
              item: ruleToToc(r),
              score,
            });
          }
        }
      }
    }

    return hits
      .sort((a, b) => b.score - a.score || b.item.hits - a.item.hits || b.item.updatedAt - a.item.updatedAt)
      .slice(0, limit);
  }

  /** Level 3 · 按 ID 或语义 key 精准读取条目完整正文（锚点坐标 / 配方步骤 / 经验详情）。 */
  readEntries(bookId: string, idsOrKeys: readonly string[]): KnowledgeReadEntriesResult | undefined {
    const book = this.getFullBook(bookId);
    if (!book) return undefined;
    const anchors: UiAnchorEntry[] = [];
    const recipes: ActionRecipeEntry[] = [];
    const rules: ExperienceRuleEntry[] = [];
    const missing: string[] = [];
    const seenIds = new Set<string>();

    for (const raw of idsOrKeys) {
      const needle = raw.trim().toLowerCase();
      if (!needle) continue;
      const a = book.anchors.find((x) => x.id.toLowerCase() === needle || x.key.toLowerCase() === needle);
      if (a) {
        if (!seenIds.has(a.id)) {
          seenIds.add(a.id);
          anchors.push(a);
        }
        continue;
      }
      const r = book.recipes.find((x) => x.id.toLowerCase() === needle || x.key.toLowerCase() === needle);
      if (r) {
        if (!seenIds.has(r.id)) {
          seenIds.add(r.id);
          recipes.push(r);
        }
        continue;
      }
      const ru = book.rules.find((x) => x.id.toLowerCase() === needle || x.key.toLowerCase() === needle);
      if (ru) {
        if (!seenIds.has(ru.id)) {
          seenIds.add(ru.id);
          rules.push(ru);
        }
        continue;
      }
      missing.push(raw);
    }

    return {
      bookId: book.bookId,
      bookTitle: book.title,
      anchors,
      recipes,
      rules,
      missing,
    };
  }

  upsertBook(input: KnowledgeUpsertBookInput): KnowledgeBookMeta {
    const now = Date.now();
    const bookId = sanitizeBookId(input.bookId?.trim() || input.appProcess?.trim() || input.title);
    const existing = this.getFullBook(bookId);
    const next: KnowledgeBook = existing
      ? {
          ...existing,
          title: input.title.trim() || existing.title,
          domain: input.domain?.trim() || existing.domain,
          ...(input.appProcess !== undefined
            ? (input.appProcess.trim() ? { appProcess: input.appProcess.trim() } : {})
            : existing.appProcess
              ? { appProcess: existing.appProcess }
              : {}),
          ...(input.windowTitlePattern !== undefined
            ? (input.windowTitlePattern.trim() ? { windowTitlePattern: input.windowTitlePattern.trim() } : {})
            : existing.windowTitlePattern
              ? { windowTitlePattern: existing.windowTitlePattern }
              : {}),
          summary: input.summary !== undefined ? input.summary.trim() : existing.summary,
          tags: input.tags !== undefined ? normalizeTags(input.tags) : existing.tags,
          updatedAt: now,
        }
      : {
          schemaVersion: 1,
          bookId,
          title: input.title.trim() || bookId,
          domain: input.domain?.trim() || "software",
          ...(input.appProcess?.trim() ? { appProcess: input.appProcess.trim() } : {}),
          ...(input.windowTitlePattern?.trim() ? { windowTitlePattern: input.windowTitlePattern.trim() } : {}),
          summary: input.summary?.trim() || "",
          tags: normalizeTags(input.tags),
          anchors: [],
          recipes: [],
          rules: [],
          createdAt: now,
          updatedAt: now,
        };
    if (input.appProcess === "") delete next.appProcess;
    if (input.windowTitlePattern === "") delete next.windowTitlePattern;
    this.saveBook(next);
    return bookMetaOf(next);
  }

  deleteBook(bookId: string): boolean {
    const file = this.bookFilePath(bookId);
    if (!existsSync(file)) return false;
    unlinkSync(file);
    return true;
  }

  private ensureBook(bookId: string, processName?: string): KnowledgeBook {
    const cleanId = sanitizeBookId(bookId);
    const existing = this.getFullBook(cleanId);
    if (existing) return existing;
    const now = Date.now();
    const created: KnowledgeBook = {
      schemaVersion: 1,
      bookId: cleanId,
      title: bookId.trim() || cleanId,
      domain: "software",
      ...(processName?.trim() ? { appProcess: processName.trim() } : {}),
      summary: "",
      tags: [],
      anchors: [],
      recipes: [],
      rules: [],
      createdAt: now,
      updatedAt: now,
    };
    this.saveBook(created);
    return created;
  }

  upsertEntry(input: KnowledgeUpsertEntryInput): {
    book: KnowledgeBookMeta;
    kind: KnowledgeEntryKind;
    entry: UiAnchorEntry | ActionRecipeEntry | ExperienceRuleEntry;
    created: boolean;
  } {
    const now = Date.now();
    const book = this.ensureBook(
      input.bookId,
      input.kind === "anchor" || input.kind === "recipe" ? input.processName : undefined,
    );

    if (input.kind === "anchor") {
      return this.upsertAnchorOnBook(book, input, now);
    }
    if (input.kind === "recipe") {
      return this.upsertRecipeOnBook(book, input, now);
    }
    return this.upsertRuleOnBook(book, input, now);
  }

  private upsertAnchorOnBook(
    book: KnowledgeBook,
    input: KnowledgeUpsertAnchorInput,
    now: number,
  ): { book: KnowledgeBookMeta; kind: "anchor"; entry: UiAnchorEntry; created: boolean } {
    const key = sanitizeKey(input.key?.trim() || input.title, "anchor");
    const idx = book.anchors.findIndex(
      (a) => (input.id && a.id === input.id) || a.key.toLowerCase() === key.toLowerCase(),
    );
    const prev = idx >= 0 ? book.anchors[idx] : undefined;
    const rx = clampRatio(input.rx);
    const ry = clampRatio(input.ry);
    const widthRatio = clampRatio(input.widthRatio);
    const heightRatio = clampRatio(input.heightRatio);
    const stats: KnowledgeUsageStats = prev
      ? { ...prev.stats, consecutiveFailures: 0 }
      : emptyStats();

    const entry: UiAnchorEntry = {
      id: prev?.id ?? (input.id?.trim() || `anc_${now.toString(36)}_${randomUUID().slice(0, 6)}`),
      key,
      title: input.title.trim() || key,
      ...(input.processName?.trim()
        ? { processName: input.processName.trim() }
        : prev?.processName
          ? { processName: prev.processName }
          : {}),
      ...(input.windowTitlePattern?.trim()
        ? { windowTitlePattern: input.windowTitlePattern.trim() }
        : prev?.windowTitlePattern
          ? { windowTitlePattern: prev.windowTitlePattern }
          : {}),
      ...(input.uiRole?.trim() ? { uiRole: input.uiRole.trim() } : prev?.uiRole ? { uiRole: prev.uiRole } : {}),
      ...(input.uiName?.trim() ? { uiName: input.uiName.trim() } : prev?.uiName ? { uiName: prev.uiName } : {}),
      ...(input.automationId?.trim()
        ? { automationId: input.automationId.trim() }
        : prev?.automationId
          ? { automationId: prev.automationId }
          : {}),
      ...(rx !== undefined ? { rx } : prev?.rx !== undefined ? { rx: prev.rx } : {}),
      ...(ry !== undefined ? { ry } : prev?.ry !== undefined ? { ry: prev.ry } : {}),
      ...(widthRatio !== undefined
        ? { widthRatio }
        : prev?.widthRatio !== undefined
          ? { widthRatio: prev.widthRatio }
          : {}),
      ...(heightRatio !== undefined
        ? { heightRatio }
        : prev?.heightRatio !== undefined
          ? { heightRatio: prev.heightRatio }
          : {}),
      ...(input.defaultButton ? { defaultButton: input.defaultButton } : prev?.defaultButton ? { defaultButton: prev.defaultButton } : {}),
      ...(input.defaultClicks ? { defaultClicks: input.defaultClicks } : prev?.defaultClicks ? { defaultClicks: prev.defaultClicks } : {}),
      ...(input.notes !== undefined ? (input.notes.trim() ? { notes: input.notes.trim() } : {}) : prev?.notes ? { notes: prev.notes } : {}),
      tags: input.tags !== undefined ? normalizeTags(input.tags) : prev?.tags ?? [],
      revision: (prev?.revision ?? 0) + 1,
      health: computeEntryHealth(stats),
      stats,
      updatedAt: now,
      ...(input.updatedBy?.trim() ? { updatedBy: input.updatedBy.trim() } : prev?.updatedBy ? { updatedBy: prev.updatedBy } : {}),
    };

    if (idx >= 0) book.anchors[idx] = entry;
    else book.anchors.push(entry);
    book.updatedAt = now;
    this.saveBook(book);
    return { book: bookMetaOf(book), kind: "anchor", entry, created: idx < 0 };
  }

  private upsertRecipeOnBook(
    book: KnowledgeBook,
    input: KnowledgeUpsertRecipeInput,
    now: number,
  ): { book: KnowledgeBookMeta; kind: "recipe"; entry: ActionRecipeEntry; created: boolean } {
    const key = sanitizeKey(input.key?.trim() || input.title, "recipe");
    const idx = book.recipes.findIndex(
      (r) => (input.id && r.id === input.id) || r.key.toLowerCase() === key.toLowerCase(),
    );
    const prev = idx >= 0 ? book.recipes[idx] : undefined;
    const stats: KnowledgeUsageStats = prev
      ? { ...prev.stats, consecutiveFailures: 0 }
      : emptyStats();

    const entry: ActionRecipeEntry = {
      id: prev?.id ?? (input.id?.trim() || `rcp_${now.toString(36)}_${randomUUID().slice(0, 6)}`),
      key,
      title: input.title.trim() || key,
      goal: input.goal.trim() || input.title.trim(),
      ...(input.processName?.trim()
        ? { processName: input.processName.trim() }
        : prev?.processName
          ? { processName: prev.processName }
          : {}),
      ...(input.windowTitlePattern?.trim()
        ? { windowTitlePattern: input.windowTitlePattern.trim() }
        : prev?.windowTitlePattern
          ? { windowTitlePattern: prev.windowTitlePattern }
          : {}),
      ...(Array.isArray(input.preconditions) && input.preconditions.length > 0
        ? { preconditions: input.preconditions.map((s) => String(s).trim()).filter(Boolean) }
        : prev?.preconditions
          ? { preconditions: prev.preconditions }
          : {}),
      steps: Array.isArray(input.steps) ? input.steps : prev?.steps ?? [],
      ...(input.fallbackHint !== undefined
        ? (input.fallbackHint.trim() ? { fallbackHint: input.fallbackHint.trim() } : {})
        : prev?.fallbackHint
          ? { fallbackHint: prev.fallbackHint }
          : {}),
      tags: input.tags !== undefined ? normalizeTags(input.tags) : prev?.tags ?? [],
      revision: (prev?.revision ?? 0) + 1,
      health: computeEntryHealth(stats),
      stats,
      updatedAt: now,
      ...(input.updatedBy?.trim() ? { updatedBy: input.updatedBy.trim() } : prev?.updatedBy ? { updatedBy: prev.updatedBy } : {}),
    };

    if (idx >= 0) book.recipes[idx] = entry;
    else book.recipes.push(entry);
    book.updatedAt = now;
    this.saveBook(book);
    return { book: bookMetaOf(book), kind: "recipe", entry, created: idx < 0 };
  }

  private upsertRuleOnBook(
    book: KnowledgeBook,
    input: KnowledgeUpsertRuleInput,
    now: number,
  ): { book: KnowledgeBookMeta; kind: "rule"; entry: ExperienceRuleEntry; created: boolean } {
    const key = sanitizeKey(input.key?.trim() || input.title, "rule");
    const idx = book.rules.findIndex(
      (r) => (input.id && r.id === input.id) || r.key.toLowerCase() === key.toLowerCase(),
    );
    const prev = idx >= 0 ? book.rules[idx] : undefined;
    const stats: KnowledgeUsageStats = prev
      ? { ...prev.stats, consecutiveFailures: 0 }
      : emptyStats();

    const entry: ExperienceRuleEntry = {
      id: prev?.id ?? (input.id?.trim() || `rul_${now.toString(36)}_${randomUUID().slice(0, 6)}`),
      key,
      title: input.title.trim() || key,
      content: input.content.trim(),
      ...(input.avoidRule !== undefined
        ? (input.avoidRule.trim() ? { avoidRule: input.avoidRule.trim() } : {})
        : prev?.avoidRule
          ? { avoidRule: prev.avoidRule }
          : {}),
      ...(input.appliesTo !== undefined
        ? (input.appliesTo.trim() ? { appliesTo: input.appliesTo.trim() } : {})
        : prev?.appliesTo
          ? { appliesTo: prev.appliesTo }
          : {}),
      tags: input.tags !== undefined ? normalizeTags(input.tags) : prev?.tags ?? [],
      revision: (prev?.revision ?? 0) + 1,
      health: computeEntryHealth(stats),
      stats,
      updatedAt: now,
      ...(input.updatedBy?.trim() ? { updatedBy: input.updatedBy.trim() } : prev?.updatedBy ? { updatedBy: prev.updatedBy } : {}),
    };

    if (idx >= 0) book.rules[idx] = entry;
    else book.rules.push(entry);
    book.updatedAt = now;
    this.saveBook(book);
    return { book: bookMetaOf(book), kind: "rule", entry, created: idx < 0 };
  }

  deleteEntry(bookId: string, kind: KnowledgeEntryKind, idOrKey: string): boolean {
    const book = this.getFullBook(bookId);
    if (!book) return false;
    const needle = idOrKey.trim().toLowerCase();
    const list = kind === "anchor" ? book.anchors : kind === "recipe" ? book.recipes : book.rules;
    const idx = list.findIndex((item) => item.id.toLowerCase() === needle || item.key.toLowerCase() === needle);
    if (idx < 0) return false;
    list.splice(idx, 1);
    book.updatedAt = Date.now();
    this.saveBook(book);
    return true;
  }

  recordOutcome(input: KnowledgeOutcomeInput): {
    ok: boolean;
    health?: KnowledgeEntryHealth;
    stats?: KnowledgeUsageStats;
  } {
    const book = this.getFullBook(input.bookId);
    if (!book) return { ok: false };
    const needle = input.idOrKey.trim().toLowerCase();
    const list = input.kind === "anchor" ? book.anchors : input.kind === "recipe" ? book.recipes : book.rules;
    const item = list.find((x) => x.id.toLowerCase() === needle || x.key.toLowerCase() === needle);
    if (!item) return { ok: false };

    const now = Date.now();
    const s = item.stats ?? emptyStats();
    s.hits += 1;
    if (input.ok) {
      s.successes += 1;
      s.consecutiveFailures = 0;
      s.lastVerifiedAt = now;
    } else {
      s.failures += 1;
      s.consecutiveFailures += 1;
    }
    s.lastUsedAt = now;
    if (typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs >= 0) {
      s.avgDurationMs =
        s.avgDurationMs === undefined
          ? Math.round(input.durationMs)
          : Math.round(s.avgDurationMs * 0.7 + input.durationMs * 0.3);
    }
    item.stats = s;
    item.health = computeEntryHealth(s);
    book.updatedAt = now;
    this.saveBook(book);
    return { ok: true, health: item.health, stats: s };
  }
}

let sharedInstance: GlobalKnowledgeLibrary | undefined;

export function getSharedGlobalKnowledgeLibrary(rootDir?: string): GlobalKnowledgeLibrary {
  if (rootDir?.trim()) return new GlobalKnowledgeLibrary(rootDir);
  if (!sharedInstance) sharedInstance = new GlobalKnowledgeLibrary();
  return sharedInstance;
}
