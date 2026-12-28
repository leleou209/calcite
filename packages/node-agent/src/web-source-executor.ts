/**
 * @calcite/node-agent —— 网页资源节点执行器与零依赖 HTML → Markdown 抽取引擎。
 *
 * - `htmlToCleanMarkdown`: 纯 TypeScript 零外部依赖 HTML 清洗与 Markdown 提取器；
 * - `fetchWebPage`: 支持 `"fast"`（Node fetch + Readability 清洗）与 `"browser"`（Electron 内嵌 WebView 渲染 + 截图，不可用时自动降级 `"fast"`）；
 * - `WebSourceNodeExecutor`: 消费 `node.config.source?.web`，按 `refreshPolicy` 复用缓存或实时抓取，输出 Markdown 正文、截图附件与结构化 `portOutputs`。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  assertSafeRelativePath,
  resolveWithin,
  type BrowserBridge,
  type CompiledNodePlan,
  type MediaAttachment,
  type NodeExecutorV2,
  type NodeRequestV2,
  type NodeResultV2,
  type WebSourceSnapshot,
} from "@calcite/contract";

const MAX_HTML_BYTES = 2 * 1024 * 1024; // ~2MB cap
const DEFAULT_MAX_CHARS = 30_000;
const DEFAULT_TIMEOUT_MS = 15_000;

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  copy: "\u00A9",
  reg: "\u00AE",
  trade: "\u2122",
  laquo: "\u00AB",
  raquo: "\u00BB",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  bull: "\u2022",
  middot: "\u00B7",
  times: "\u00D7",
  divide: "\u00F7",
};

function decodeHtmlEntities(text: string): string {
  if (!text || !text.includes("&")) return text;
  return text.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([A-Za-z][A-Za-z0-9]+));/g, (match, dec, hex, name) => {
    if (dec !== undefined) {
      const cp = Number.parseInt(dec, 10);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
        try {
          return String.fromCodePoint(cp);
        } catch {
          return match;
        }
      }
      return match;
    }
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
        try {
          return String.fromCodePoint(cp);
        } catch {
          return match;
        }
      }
      return match;
    }
    if (name !== undefined) {
      const key = String(name).toLowerCase();
      if (Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, key)) {
        return NAMED_HTML_ENTITIES[key]!;
      }
    }
    return match;
  });
}

function resolveHref(rawHref: string, baseUrl?: string): string | undefined {
  const cleaned = decodeHtmlEntities(rawHref).trim();
  if (!cleaned || cleaned.startsWith("#")) return undefined;
  const low = cleaned.toLowerCase();
  if (low.startsWith("javascript:") || low.startsWith("data:") || low.startsWith("vbscript:")) {
    return undefined;
  }
  if (baseUrl) {
    try {
      const resolved = new URL(cleaned, baseUrl);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        return resolved.toString();
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  if (/^https?:\/\//i.test(cleaned)) {
    return cleaned;
  }
  return cleaned;
}

function extractAttr(tagHtml: string, attrName: string): string | undefined {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const m = tagHtml.match(re);
  if (!m) return undefined;
  return m[1] ?? m[2] ?? m[3];
}

function stripTagsInline(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function buildExcerpt(markdown: string, maxLen = 240): string {
  const lines = markdown
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("```") && !l.startsWith("---"));
  const nonHeading = lines.filter((l) => !l.startsWith("#"));
  const source = (nonHeading.length > 0 ? nonHeading : lines)
    .join(" ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#+\s*/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (source.length <= maxLen) return source;
  return `${source.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * 纯 TypeScript 零依赖 HTML → 洁净 Markdown 提取器。
 */
export function htmlToCleanMarkdown(
  html: string,
  baseUrl?: string,
): {
  title: string;
  markdown: string;
  excerpt: string;
  links: Array<{ text: string; href: string }>;
  faviconUrl?: string;
} {
  const raw = String(html ?? "");

  // 1. 提取 <title> 与 <link rel="icon">（在剥离非正文标签前进行）
  const titleMatch = raw.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  let title = titleMatch ? stripTagsInline(titleMatch[1] ?? "") : "";

  let faviconUrl: string | undefined;
  const linkTagRe = /<link\b[^>]*>/gi;
  let linkTagMatch: RegExpExecArray | null;
  while ((linkTagMatch = linkTagRe.exec(raw)) !== null) {
    const tag = linkTagMatch[0];
    const rel = (extractAttr(tag, "rel") ?? "").toLowerCase();
    if (/\b(?:shortcut\s+icon|icon|apple-touch-icon)\b/.test(rel)) {
      const href = extractAttr(tag, "href");
      if (href) {
        const resolved = resolveHref(href, baseUrl);
        if (resolved) {
          faviconUrl = resolved;
          break;
        }
      }
    }
  }

  // 2. 移除注释与不可见/脚本/媒体噪音标签
  let work = raw
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|iframe|template|canvas|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(script|style|noscript|svg|iframe|template)\b[^>]*\/?>/gi, "");

  // 优先截取 <body> 内容（若存在）
  const bodyMatch = work.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch && bodyMatch[1]) {
    work = bodyMatch[1];
  }

  // 3. 保护代码块 <pre>...</pre> 与行内 <code>...</code>，避免后续空白规整破坏缩进
  const codeBlocks: string[] = [];
  work = work.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const langMatch = inner.match(/<code\b[^>]*class=["'][^"']*language-([A-Za-z0-9_+-]+)[^"']*["'][^>]*>/i);
    const lang = langMatch?.[1] ?? "";
    const stripped = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ""))
      .replace(/^\r?\n/, "")
      .replace(/\s+$/, "");
    const token = `\u0000CODEBLOCK_${codeBlocks.length}\u0000`;
    codeBlocks.push(`\n\n\`\`\`${lang}\n${stripped}\n\`\`\`\n\n`);
    return token;
  });

  const inlineCodes: string[] = [];
  work = work.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (!text) return "";
    const token = `\u0000INLINECODE_${inlineCodes.length}\u0000`;
    inlineCodes.push(`\`${text.replace(/`/g, "\\`")}\``);
    return token;
  });

  // 4. 抽取链接并转为 Markdown [text](absUrl)
  const links: Array<{ text: string; href: string }> = [];
  const seenLinkKeys = new Set<string>();
  work = work.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_m, attrs: string, inner: string) => {
    const hrefAttr = extractAttr(attrs, "href");
    const linkText = stripTagsInline(inner);
    if (!hrefAttr) return linkText;
    const absHref = resolveHref(hrefAttr, baseUrl);
    if (!absHref) return linkText;
    if (linkText) {
      const key = `${absHref}\u0000${linkText}`;
      if (!seenLinkKeys.has(key) && links.length < 200) {
        seenLinkKeys.add(key);
        links.push({ text: linkText, href: absHref });
      }
      return `[${linkText}](${absHref})`;
    }
    if (!seenLinkKeys.has(absHref) && links.length < 200) {
      seenLinkKeys.add(absHref);
      links.push({ text: absHref, href: absHref });
    }
    return absHref;
  });

  // 5. 图片 alt 文本保留
  work = work.replace(/<img\b([^>]*)>/gi, (_m, attrs: string) => {
    const alt = decodeHtmlEntities(extractAttr(attrs, "alt") ?? "").trim();
    const src = extractAttr(attrs, "src");
    const absSrc = src ? resolveHref(src, baseUrl) : undefined;
    if (alt && absSrc) return `![${alt}](${absSrc})`;
    if (alt) return alt;
    return "";
  });

  // 6. 标题 h1-h6
  work = work.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, levelStr: string, inner: string) => {
    const level = Math.min(6, Math.max(1, Number.parseInt(levelStr, 10) || 1));
    const text = stripTagsInline(inner);
    if (!text) return "\n";
    if (!title && level === 1) title = text;
    return `\n\n${"#".repeat(level)} ${text}\n\n`;
  });

  // 7. 引用块 blockquote
  work = work.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
    const text = stripTagsInline(inner);
    if (!text) return "\n";
    const quoted = text
      .split(/\r?\n/)
      .map((line) => `> ${line.trim()}`)
      .join("\n");
    return `\n\n${quoted}\n\n`;
  });

  // 8. 列表项与强调
  work = work.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
    const cleaned = inner
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<\/?(?:p|div|span)\b[^>]*>/gi, " ");
    const text = decodeHtmlEntities(cleaned.replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
    return text ? `\n- ${text}` : "";
  });

  work = work
    .replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_m, inner: string) => {
      const t = stripTagsInline(inner);
      return t ? `**${t}**` : "";
    })
    .replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_m, inner: string) => {
      const t = stripTagsInline(inner);
      return t ? `*${t}*` : "";
    });

  // 9. 表格单元与换行、块级边界
  work = work
    .replace(/<hr\b[^>]*\/?>/gi, "\n\n---\n\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:td|th)>/gi, " | ")
    .replace(/<\/tr>/gi, "\n")
    .replace(/<\/?(?:p|div|section|article|main|header|footer|nav|aside|ul|ol|dl|dt|dd|table|thead|tbody|tfoot|figure|figcaption)\b[^>]*>/gi, "\n\n");

  // 10. 剥离剩余所有 HTML 标签并解码实体
  work = work.replace(/<[^>]+>/g, "");
  work = decodeHtmlEntities(work);

  // 11. 规整普通文本空白（先于还原代码块，保证代码块缩进原样保留）
  work = work
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n");

  // 12. 还原行内代码与代码块占位符
  work = work.replace(/\u0000INLINECODE_(\d+)\u0000/g, (_m, idxStr: string) => {
    const idx = Number.parseInt(idxStr, 10);
    return inlineCodes[idx] ?? "";
  });
  work = work.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idxStr: string) => {
    const idx = Number.parseInt(idxStr, 10);
    return codeBlocks[idx] ?? "";
  });

  const markdown = work
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!title && baseUrl) {
    try {
      title = new URL(baseUrl).hostname;
    } catch {
      title = "";
    }
  }

  return {
    title,
    markdown,
    excerpt: buildExcerpt(markdown),
    links,
    ...(faviconUrl ? { faviconUrl } : {}),
  };
}

export interface FetchWebPageOptions {
  url: string;
  fetchMode?: "fast" | "browser";
  waitSelector?: string;
  maxChars?: number;
  includeScreenshot?: boolean;
  workspaceDir?: string;
  browserBridge?: BrowserBridge;
  timeoutMs?: number;
}

export interface FetchWebPageResult {
  snapshot: WebSourceSnapshot;
  screenshotAttachment?: MediaAttachment;
}

function assertValidHttpUrl(rawUrl: string): URL {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) {
    throw new Error("Invalid URL: empty url");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: ${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}": only http: and https: are allowed`);
  }
  return parsed;
}

async function readResponseTextCapped(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body || typeof resp.body.getReader !== "function") {
    const text = await resp.text();
    if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
    return Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength <= remaining) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function truncateMarkdown(markdown: string, maxChars: number): string {
  if (markdown.length <= maxChars) return markdown;
  return markdown.slice(0, maxChars).trimEnd();
}

function saveWebScreenshot(
  workspaceDir: string,
  url: string,
  shot: { base64: string; width?: number; height?: number },
): { uri: string; attachment: MediaAttachment } {
  const hash = createHash("sha256").update(url).digest("hex").slice(0, 12);
  const ts = Date.now();
  const fileName = `web-${hash}-${ts}.png`;
  const relUri = `.calcite/web-cache/${fileName}`;
  const absPath = join(workspaceDir, ".calcite", "web-cache", fileName);
  mkdirSync(dirname(absPath), { recursive: true });
  const buf = Buffer.from(shot.base64, "base64");
  writeFileSync(absPath, buf);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const attachment: MediaAttachment = {
    id: `web-shot-${hash}-${ts}`,
    kind: "image",
    uri: relUri,
    mimeType: "image/png",
    name: fileName,
    sha256,
    sizeBytes: buf.length,
    ...(shot.width !== undefined ? { width: shot.width } : {}),
    ...(shot.height !== undefined ? { height: shot.height } : {}),
  };
  return { uri: relUri, attachment };
}

/**
 * 抓取网页为结构化 `WebSourceSnapshot`（含可选截图附件）。
 * 支持 `"browser"`（通过内嵌 BrowserBridge 渲染）与 `"fast"`（Node fetch + HTML 清洗）双模式，
 * browser 模式不可用或失败时自动平滑降级为 `"fast"`。
 */
export async function fetchWebPage(opts: FetchWebPageOptions): Promise<FetchWebPageResult> {
  const parsedUrl = assertValidHttpUrl(opts.url);
  const normalizedUrl = parsedUrl.toString();
  const maxChars = Math.max(100, Math.floor(opts.maxChars ?? DEFAULT_MAX_CHARS));
  const timeoutMs = Math.max(1_000, Math.floor(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS));

  if (opts.fetchMode === "browser" && opts.browserBridge) {
    try {
      await opts.browserBridge.ensureOpen?.({ url: normalizedUrl });
      const navRes = await opts.browserBridge.navigate(normalizedUrl, { timeoutMs });
      if (!navRes.ok) {
        throw new Error(navRes.error || "browser navigate failed");
      }
      if (opts.waitSelector && opts.waitSelector.trim()) {
        await opts.browserBridge.wait({
          selector: opts.waitSelector.trim(),
          timeoutMs: Math.min(timeoutMs, 10_000),
        });
      }
      const snap = await opts.browserBridge.snapshot({ maxChars });
      const markdown = truncateMarkdown(snap.markdown ?? "", maxChars);

      let screenshotUri: string | undefined;
      let screenshotAttachment: MediaAttachment | undefined;
      if (opts.includeScreenshot !== false) {
        try {
          const shot = await opts.browserBridge.screenshot();
          if (shot?.base64 && opts.workspaceDir) {
            const saved = saveWebScreenshot(opts.workspaceDir, normalizedUrl, shot);
            screenshotUri = saved.uri;
            screenshotAttachment = saved.attachment;
          }
        } catch {
          // 截图失败不阻断正文快照返回
        }
      }

      const snapshot: WebSourceSnapshot = {
        url: normalizedUrl,
        finalUrl: snap.url || navRes.url || normalizedUrl,
        title: snap.title || navRes.title || parsedUrl.hostname,
        markdown,
        excerpt: buildExcerpt(markdown),
        links: snap.links ?? [],
        fetchedAt: Date.now(),
        fetchModeUsed: "browser",
        ...(screenshotUri ? { screenshotUri } : {}),
        charCount: markdown.length,
      };
      return {
        snapshot,
        ...(screenshotAttachment ? { screenshotAttachment } : {}),
      };
    } catch {
      // 浏览器模式不可用或渲染失败时平滑降级为 fast 模式
    }
  }

  // fast HTTP 模式
  const resp = await fetch(normalizedUrl, {
    method: "GET",
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; CalciteBot/2.0; +https://calcite.local)",
      Accept: "text/html,application/xhtml+xml,text/markdown,text/plain;q=0.9,*/*;q=0.8",
    },
  });

  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} ${resp.statusText || "Request Failed"} (${normalizedUrl})`);
  }

  const finalUrl = resp.url || normalizedUrl;
  const contentType = (resp.headers.get("content-type") ?? "").toLowerCase();
  const rawBody = await readResponseTextCapped(resp, MAX_HTML_BYTES);

  let title: string;
  let markdown: string;
  let excerpt: string;
  let links: Array<{ text: string; href: string }> = [];
  let faviconUrl: string | undefined;

  const isPlainTextLike =
    contentType.includes("text/plain") ||
    contentType.includes("text/markdown") ||
    contentType.includes("application/json");

  if (isPlainTextLike) {
    title = parsedUrl.hostname;
    markdown = truncateMarkdown(rawBody.trim(), maxChars);
    excerpt = buildExcerpt(markdown);
  } else {
    const parsed = htmlToCleanMarkdown(rawBody, finalUrl);
    title = parsed.title || parsedUrl.hostname;
    markdown = truncateMarkdown(parsed.markdown, maxChars);
    excerpt = parsed.excerpt || buildExcerpt(markdown);
    links = parsed.links;
    faviconUrl = parsed.faviconUrl;
  }

  const snapshot: WebSourceSnapshot = {
    url: normalizedUrl,
    finalUrl,
    title,
    markdown,
    excerpt,
    links,
    fetchedAt: Date.now(),
    fetchModeUsed: "fast",
    statusCode: resp.status,
    ...(faviconUrl ? { faviconUrl } : {}),
    charCount: markdown.length,
  };
  return { snapshot };
}

export interface WebSourceNodeExecutorOptions {
  workspaceDir?: string;
  browserBridge?: BrowserBridge;
}

function buildScreenshotAttachmentFromUri(
  screenshotUri: string,
  workspaceDir: string | undefined,
): MediaAttachment {
  let sizeBytes: number | undefined;
  if (workspaceDir) {
    try {
      assertSafeRelativePath(screenshotUri, "screenshotUri");
      const abs = resolveWithin(workspaceDir, screenshotUri);
      if (existsSync(abs)) {
        sizeBytes = statSync(abs).size;
      }
    } catch {
      /* 忽略元信息读取失败 */
    }
  }
  const name = basename(screenshotUri) || "web-screenshot.png";
  const hash = createHash("sha256").update(screenshotUri).digest("hex").slice(0, 12);
  return {
    id: `web-shot-${hash}`,
    kind: "image",
    uri: screenshotUri,
    mimeType: "image/png",
    name,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
}

/**
 * 网页资源节点（`primitive === "source" && config.source?.mode === "web"`）执行器。
 */
export class WebSourceNodeExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly opts: WebSourceNodeExecutorOptions;

  constructor(node: CompiledNodePlan, opts: WebSourceNodeExecutorOptions = {}) {
    this.node = node;
    this.nodeUid = node.uid;
    this.opts = opts;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    if (req.signal?.aborted) {
      return { content: "", error: "aborted" };
    }

    const webCfg = this.node.config.source?.web;
    const effectiveWorkspaceDir = this.opts.workspaceDir || req.cwd;
    const configuredUrl = webCfg?.url?.trim() ?? "";

    let snapshot: WebSourceSnapshot;
    let screenshotAttachment: MediaAttachment | undefined;

    const cached = webCfg?.cachedSnapshot;
    const canReuseCache =
      webCfg?.refreshPolicy !== "always" &&
      cached !== undefined &&
      typeof cached.markdown === "string" &&
      cached.markdown.trim().length > 0 &&
      (!configuredUrl || cached.url === configuredUrl || cached.finalUrl === configuredUrl);

    if (canReuseCache) {
      snapshot = cached;
      if (snapshot.screenshotUri) {
        screenshotAttachment = buildScreenshotAttachmentFromUri(snapshot.screenshotUri, effectiveWorkspaceDir);
      }
    } else {
      const targetUrl = configuredUrl || (/^https?:\/\//i.test(req.input.trim()) ? req.input.trim() : "");
      if (!targetUrl) {
        return {
          content: "",
          error: "web_source_missing_url: 网页资源节点未配置有效的 http(s) URL",
        };
      }
      try {
        const fetched = await fetchWebPage({
          url: targetUrl,
          ...(webCfg?.fetchMode ? { fetchMode: webCfg.fetchMode } : {}),
          ...(webCfg?.waitSelector ? { waitSelector: webCfg.waitSelector } : {}),
          ...(webCfg?.maxChars !== undefined ? { maxChars: webCfg.maxChars } : {}),
          ...(webCfg?.includeScreenshot !== undefined ? { includeScreenshot: webCfg.includeScreenshot } : {}),
          ...(effectiveWorkspaceDir ? { workspaceDir: effectiveWorkspaceDir } : {}),
          ...(this.opts.browserBridge ? { browserBridge: this.opts.browserBridge } : {}),
        });
        snapshot = fetched.snapshot;
        screenshotAttachment = fetched.screenshotAttachment;
      } catch (err) {
        return {
          content: "",
          error: `web_source_fetch_failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    const headerLines = [
      `# ${snapshot.title || snapshot.url}`,
      `> Source: ${snapshot.finalUrl || snapshot.url}`,
      "",
    ];
    const content = `${headerLines.join("\n")}${snapshot.markdown}`;

    const metaJson = JSON.stringify(
      {
        url: snapshot.url,
        finalUrl: snapshot.finalUrl,
        title: snapshot.title,
        fetchedAt: snapshot.fetchedAt,
        fetchModeUsed: snapshot.fetchModeUsed,
        statusCode: snapshot.statusCode,
        links: (snapshot.links ?? []).slice(0, 50),
      },
      null,
      2,
    );

    const attachments: MediaAttachment[] = [];
    const seenUris = new Set<string>();
    for (const att of this.node.config.source?.attachments ?? []) {
      if (att?.uri && !seenUris.has(att.uri)) {
        seenUris.add(att.uri);
        attachments.push(att);
      }
    }
    if (screenshotAttachment && !seenUris.has(screenshotAttachment.uri)) {
      seenUris.add(screenshotAttachment.uri);
      attachments.push(screenshotAttachment);
    }

    return {
      content,
      portOutputs: {
        markdown: { content: snapshot.markdown, dataType: "text" },
        screenshot: {
          content: snapshot.screenshotUri ?? "",
          dataType: "image",
          ...(screenshotAttachment ? { attachments: [screenshotAttachment] } : {}),
        },
        meta: { content: metaJson, dataType: "json" },
      },
      ...(attachments.length > 0 ? { attachments } : {}),
    };
  }

  async reset(): Promise<void> {}
  refresh(): void {}
  dispose(): void {}
}
