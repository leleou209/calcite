/**
 * Pure Markdown fenced-code classification & SVG sanitization helpers (Track M1).
 *
 * Zero React / DOM dependencies so Node native `node:test` imports directly.
 */

const MERMAID_CLASS_RE = /(?:^|\s)(?:language|lang)-mermaid(?:\s|$)/i;
const LANG_CLASS_RE = /(?:^|\s)(?:language|lang)-([a-z0-9_+-]+)/i;
const BOX_DRAWING_GLOBAL_RE = /[\u2500-\u257F]/g;
const BOX_DRAWING_LINE_RE = /[\u2500-\u257F]/;

const PLAIN_ART_LANGUAGES = new Set(["", "text", "txt", "plain", "plaintext", "ascii", "diagram", "art", "box"]);
const ASCII_BORDER_RE = /\+[-=]{2,}|\+[-=]+\+|^[-=]{4,}$/;
const ASCII_ARROW_RE = /(?:[-=]{2,}>|<[-=]{2,}|\u2500+[\u25BA\u25B6]|[\u25C4\u25C0]\u2500+)/;
const ASCII_PIPE_BOX_RE = /^\s*\|.{2,}\|\s*$/;
const ASCII_MULTI_PIPE_RE = /\|\s{2,}[^|]+\|/;

export function isMermaidLanguageClass(className?: string): boolean {
  return typeof className === "string" && MERMAID_CLASS_RE.test(className);
}

export function extractMarkdownCodeLanguage(className?: string): string {
  if (typeof className !== "string") return "";
  const match = LANG_CLASS_RE.exec(className);
  return match ? match[1]!.toLowerCase() : "";
}

/**
 * Detects Unicode box-drawing diagrams (e.g. `┌─── PC (上位机) ───┐`) and plain-text ASCII
 * architecture art so Markdown Preview applies strict 2:1 CJK/ASCII monospace alignment
 * without altering normal source code blocks.
 */
export function isBoxDrawingArtBlock(code: string, language = ""): boolean {
  if (!code) return false;
  const lines = code.replace(/\r\n/g, "\n").split("\n");

  const boxChars = code.match(BOX_DRAWING_GLOBAL_RE);
  if (boxChars && boxChars.length >= 3) {
    let linesWithBox = 0;
    for (const line of lines) {
      if (BOX_DRAWING_LINE_RE.test(line)) linesWithBox++;
      if (linesWithBox >= 2) return true;
    }
  }

  const normLang = language.trim().toLowerCase();
  if (!PLAIN_ART_LANGUAGES.has(normLang)) return false;

  let diagramLines = 0;
  let hasStructure = false;
  for (const line of lines) {
    if (ASCII_BORDER_RE.test(line)) {
      diagramLines++;
      hasStructure = true;
    } else if (ASCII_ARROW_RE.test(line)) {
      diagramLines++;
      hasStructure = true;
    } else if (ASCII_PIPE_BOX_RE.test(line) || ASCII_MULTI_PIPE_RE.test(line)) {
      diagramLines++;
    }
  }
  return hasStructure && diagramLines >= 3;
}

/** Trim only a single trailing newline while preserving all leading alignment spaces. */
export function normalizeBoxDrawingText(code: string): string {
  const normalized = String(code ?? "").replace(/\r\n/g, "\n");
  return normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
}

/**
 * Defensive SVG string sanitizer (second layer on top of Mermaid `securityLevel: "strict"`):
 * strips `<script>` blocks, `javascript:` URIs, and inline `on*=` event handler attributes.
 */
export function sanitizeSvgMarkupString(svg: string): string {
  return String(svg ?? "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*\/>/gi, "")
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|xlink:href)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, "$1=$2#$2");
}
