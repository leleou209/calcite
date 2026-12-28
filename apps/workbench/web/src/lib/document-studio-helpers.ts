/**
 * Pure Document Studio helpers (Wave 3 Track W3-A):
 * reading-time estimator, offline XSS-safe standalone HTML export, 6 starter templates,
 * recent document extraction, and collision-free template path resolution.
 */
import type { EditorDocBadgeTone } from "../features/workbench-dock/editor-doc-strip-state.ts";
import { extractEditorFileName, normalizeEditorRelPath } from "../features/workbench-dock/editor-tab-helpers.ts";
import type { PersistedDocViewState } from "./workbench-tab-persistence.ts";

export interface ReadingMetrics { cjkChars: number; latinWords: number; totalWords: number; minutes: number }
export interface RecentDocEntry { docId: string; mountAlias: string; relPath: string; title: string; updatedAt: number }
export interface EditorStudioTemplate {
  id: string; labelZh: string; labelEn: string; descZh: string; descEn: string;
  badge: string; tone: EditorDocBadgeTone; defaultPath: string;
  officeKind?: "docx" | "xlsx" | "pptx" | "pdf"; starterContent?: string;
}

const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]/g;
const LATIN_WORD_RE = /[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g;

export function estimateReadingMetrics(text: string): ReadingMetrics {
  const src = String(text ?? "");
  const cjkChars = src.match(CJK_CHAR_RE)?.length ?? 0;
  const latinWords = src.match(LATIN_WORD_RE)?.length ?? 0;
  const totalWords = cjkChars + latinWords;
  const minutes = totalWords === 0 && src.trim().length === 0 ? 0 : Math.max(1, Math.ceil(cjkChars / 320 + latinWords / 220));
  return { cjkChars, latinWords, totalWords, minutes };
}

function escapeHtml(raw: string): string {
  return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function safeHref(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  return /^(https?:|mailto:|\/|\.\/|\.\.\/|#)/i.test(trimmed) ? escapeHtml(trimmed) : "#";
}
function renderInlineMarkdown(line: string): string {
  const codeSlots: string[] = [];
  const masked = line.replace(/`([^`]+)`/g, (_m, code: string) => `\u0000CODE${codeSlots.push(`<code>${escapeHtml(code)}</code>`) - 1}\u0000`);
  const html = escapeHtml(masked)
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, url: string) => `<a href="${safeHref(url)}" rel="noopener noreferrer">${label}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  return html.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codeSlots[Number(idx)] ?? "");
}
function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => renderInlineMarkdown(c.trim()));
}

function markdownToHtmlBody(rawMarkdown: string): string {
  const lines = String(rawMarkdown ?? "").replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) { i++; continue; }
    const fence = trimmed.match(/^```([\w-]*)/);
    if (fence) {
      const lang = fence[1] ? ` class="lang-${escapeHtml(fence[1])}"` : "";
      const buf: string[] = [];
      for (i++; i < lines.length && !lines[i]!.trim().startsWith("```"); i++) buf.push(lines[i]!);
      if (i < lines.length) i++;
      out.push(`<pre><code${lang}>${escapeHtml(buf.join("\n"))}</code></pre>`);
      continue;
    }
    const h = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (h) { out.push(`<h${h[1]!.length}>${renderInlineMarkdown(h[2]!)}</h${h[1]!.length}>`); i++; continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) { out.push("<hr />"); i++; continue; }
    if (trimmed.startsWith(">")) {
      const q: string[] = [];
      for (; i < lines.length && lines[i]!.trim().startsWith(">"); i++) q.push(renderInlineMarkdown(lines[i]!.trim().replace(/^>\s?/, "")));
      out.push(`<blockquote><p>${q.join("<br />")}</p></blockquote>`);
      continue;
    }
    if (trimmed.includes("|") && i + 1 < lines.length && /^\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]!.trim())) {
      const headers = splitTableRow(trimmed);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i]!.trim().includes("|") && !/^```/.test(lines[i]!.trim()); i++) rows.push(splitTableRow(lines[i]!));
      const thead = `<thead><tr>${headers.map((c) => `<th>${c}</th>`).join("")}</tr></thead>`;
      const tbody = rows.length ? `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody>` : "";
      out.push(`<table>${thead}${tbody}</table>`);
      continue;
    }
    if (/^[-*+]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
      const ordered = /^\d+\.\s+/.test(trimmed);
      const re = ordered ? /^\d+\.\s+/ : /^[-*+]\s+/;
      const items: string[] = [];
      for (; i < lines.length && re.test(lines[i]!.trim()); i++) items.push(`<li>${renderInlineMarkdown(lines[i]!.trim().replace(re, ""))}</li>`);
      out.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
      continue;
    }
    const para: string[] = [];
    for (; i < lines.length && lines[i]!.trim() && !/^(#{1,6}\s|```|>|[-*+]\s|\d+\.\s|-{3,}$|\*{3,}$)/.test(lines[i]!.trim()); i++) {
      para.push(renderInlineMarkdown(lines[i]!));
    }
    out.push(`<p>${para.join("<br />")}</p>`);
  }
  return out.join("\n");
}

export function buildStandaloneExportHtml(input: { title: string; rawMarkdown: string; scheme?: "dark" | "light" }): string {
  const dark = input.scheme === "dark";
  const p = dark
    ? { bg: "hsl(225 18% 11%)", card: "hsl(224 16% 15%)", fg: "hsl(220 20% 91%)", muted: "hsl(220 12% 65%)", border: "hsl(222 14% 26%)", code: "hsl(224 18% 19%)", accent: "hsl(214 82% 66%)" }
    : { bg: "hsl(42 36% 96%)", card: "hsl(40 38% 99%)", fg: "hsl(222 28% 16%)", muted: "hsl(220 12% 44%)", border: "hsl(36 18% 84%)", code: "hsl(38 24% 92%)", accent: "hsl(215 74% 44%)" };
  const css = `:root{color-scheme:${dark ? "dark" : "light"}}*{box-sizing:border-box}body{margin:0;padding:32px 18px;background:${p.bg};color:${p.fg};font:15px/1.75 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}main{max-width:820px;margin:0 auto;padding:36px 40px;background:${p.card};border:1px solid ${p.border};border-radius:12px}h1,h2,h3,h4{line-height:1.35;margin:1.3em 0 .5em}h1{margin-top:0;border-bottom:1px solid ${p.border};padding-bottom:.35em}a{color:${p.accent}}code{font-family:ui-monospace,Consolas,monospace;font-size:.9em;background:${p.code};padding:.12em .35em;border-radius:4px}pre{background:${p.code};border:1px solid ${p.border};border-radius:8px;padding:12px 14px;overflow:auto}pre code{background:none;padding:0}blockquote{margin:1em 0;padding:.4em 1em;border-left:3px solid ${p.accent};color:${p.muted};background:${p.code};border-radius:0 6px 6px 0}table{width:100%;border-collapse:collapse;margin:1em 0;font-size:14px}th,td{border:1px solid ${p.border};padding:7px 10px;text-align:left}th{background:${p.code}}hr{border:0;border-top:1px solid ${p.border};margin:1.5em 0}@media print{body{background:white;color:black;padding:0}main{border:0;padding:0;max-width:none}}`;
  return `<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8" />\n<meta name="viewport" content="width=device-width,initial-scale=1" />\n<title>${escapeHtml(input.title || "Document")}</title>\n<style>${css}</style>\n</head>\n<body><main>\n${markdownToHtmlBody(input.rawMarkdown)}\n</main></body>\n</html>`;
}

const TECH_DESIGN_STARTER = [
  "# 技术设计方案", "", "> 由方解石文档工作室一键生成，支持实时 Mermaid 流程图与 2:1 中英文方框图对齐。", "",
  "## 1. 系统流程图（Mermaid）", "", "```mermaid", "flowchart LR", "  Input[需求输入] --> Planner[架构编排]", "  Planner --> Exec[并行执行]", "  Exec --> QA[门禁核验]", "  QA --> Ship[发布交付]", "```", "",
  "## 2. 模块分层示意（2:1 字符画）", "", "```text", "┌──────────────┐     ┌──────────────┐     ┌──────────────┐", "│  前端工作室  │ --> │  本地守护层  │ --> │  执行引擎层  │", "└──────────────┘     └──────────────┘     └──────────────┘", "```", "",
  "## 3. 里程碑检查表", "", "| 阶段 | 负责人 | 状态 |", "| --- | --- | --- |", "| 架构评审 | Core | 进行中 |", "| 联调验收 | QA | 待开始 |", "",
].join("\n");
const PY_STEP_STARTER = [
  '"""Calcite Python Pipeline Step Starter."""', "import json", "import sys", "",
  "def run_step(payload: dict) -> dict:", '    text = str(payload.get("input", "")).strip()', '    return {"ok": True, "summary": f"Processed {len(text)} chars", "result": text}', "",
  'if __name__ == "__main__":', "    raw = sys.stdin.read().strip()", "    data = json.loads(raw) if raw else {}", "    print(json.dumps(run_step(data), ensure_ascii=False))", "",
].join("\n");

export const EDITOR_STUDIO_TEMPLATES: readonly EditorStudioTemplate[] = [
  { id: "md-mermaid", labelZh: "架构文档 + 流程图", labelEn: "Tech Design + Mermaid", descZh: "含 Mermaid 图表与方框图模板", descEn: "Markdown with Mermaid & box diagram", badge: "MD", tone: "doc", defaultPath: "tech-design.md", starterContent: TECH_DESIGN_STARTER },
  { id: "word", labelZh: "Word 报告", labelEn: "Word Report", descZh: "可直编分栏的 .docx 文档", descEn: "Editable .docx document starter", badge: "DOCX", tone: "doc", defaultPath: "report.docx", officeKind: "docx" },
  { id: "excel", labelZh: "Excel 数据表", labelEn: "Excel Workbook", descZh: "多工作表可排序 .xlsx 表格", descEn: "Multi-sheet .xlsx workbook starter", badge: "XLSX", tone: "data", defaultPath: "budget.xlsx", officeKind: "xlsx" },
  { id: "ppt", labelZh: "PPT 演示稿", labelEn: "Slide Deck", descZh: "16:9 舞台与备注 .pptx 幻灯片", descEn: "16:9 presentation .pptx starter", badge: "PPTX", tone: "media", defaultPath: "deck.pptx", officeKind: "pptx" },
  { id: "pdf", labelZh: "PDF 简报", labelEn: "PDF Brief", descZh: "可旋转批注的 .pdf 文档", descEn: "Annotatable .pdf document starter", badge: "PDF", tone: "doc", defaultPath: "brief.pdf", officeKind: "pdf" },
  { id: "script-py", labelZh: "Python 节点脚本", labelEn: "Python Step Script", descZh: "方解石标准输入输出脚本模板", descEn: "Calcite JSON stdin/stdout step", badge: "PY", tone: "py", defaultPath: "scripts/pipeline_step.py", starterContent: PY_STEP_STARTER },
];

export function extractRecentDocPaths(docViews: Record<string, PersistedDocViewState> | undefined, limit = 6): RecentDocEntry[] {
  if (!docViews) return [];
  const out: RecentDocEntry[] = [];
  for (const [docId, view] of Object.entries(docViews)) {
    const m = docId.match(/^(?:editor:)?file:([^:]+):(.+)$/);
    if (!m) continue;
    const relPath = normalizeEditorRelPath(m[2]!);
    if (!relPath) continue;
    out.push({ docId, mountAlias: m[1]!.trim() || "workspace", relPath, title: extractEditorFileName(relPath) || relPath, updatedAt: typeof view?.updatedAt === "number" ? view.updatedAt : 0 });
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt || a.relPath.localeCompare(b.relPath));
  return out.slice(0, Math.max(0, limit));
}

export function buildUniqueTemplatePath(defaultPath: string, existingPaths: ReadonlySet<string>, stamp?: string): string {
  const clean = normalizeEditorRelPath(defaultPath);
  if (!existingPaths.has(clean.toLowerCase())) return clean;
  const suffix = stamp ?? new Date().toISOString().replace(/[-:TZ.]/g, "").slice(8, 14);
  const dot = clean.lastIndexOf(".");
  return dot > clean.lastIndexOf("/") ? `${clean.slice(0, dot)}-${suffix}${clean.slice(dot)}` : `${clean}-${suffix}`;
}
