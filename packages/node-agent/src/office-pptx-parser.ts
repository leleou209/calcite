/**
 * Wave 2B · 命名空间感知严格 XML DOM 解析器与 PowerPoint (`.pptx`) 结构化提取（拆自 `office-parser.ts`）。
 */
import type {
  OfficeDocPage,
  ParsedOfficeDoc,
  SlideObject,
  SlideObjectKind,
  SlideTextBlock,
} from "./office-parser.ts";
import { countDocWords, decodeXmlEntities } from "./office-ebook-parser.ts";

export interface XmlNode {
  tag: string;
  local: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const MAX_XML_DEPTH = 128;

export function extractXmlTextRuns(xml: string, tagPattern: RegExp): string {
  const parts: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(xml)) !== null) {
    parts.push(decodeXmlEntities(match[1] ?? ""));
  }
  return parts.join("");
}

function localNameOf(rawName: string): string {
  const idx = rawName.indexOf(":");
  return idx >= 0 ? rawName.slice(idx + 1) : rawName;
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(raw)) !== null) {
    const key = m[1]!;
    const val = decodeXmlEntities(m[2] ?? m[3] ?? "");
    attrs[key] = val;
    const local = localNameOf(key);
    if (local !== key && !(local in attrs)) {
      attrs[local] = val;
    }
  }
  return attrs;
}

/** 命名空间感知轻量 XML DOM 解析器（零依赖，禁止 DOCTYPE/ENTITY，带嵌套深度护栏，§6.2.1）。 */
export function parseXmlStrict(xml: string): XmlNode | null {
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new Error("XML 含禁止的 DOCTYPE / ENTITY 声明（拒绝外部实体解析）");
  }
  const root: XmlNode = { tag: "#root", local: "#root", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)((?:\s+[A-Za-z_][\w:.-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(xml)) !== null) {
    const top = stack[stack.length - 1]!;
    if (m[1] !== undefined) {
      top.text += m[1];
      continue;
    }
    if (m[2] !== undefined) {
      const closingLocal = localNameOf(m[2]);
      if (stack.length > 1 && top.local === closingLocal) {
        stack.pop();
      }
      continue;
    }
    if (m[3] !== undefined) {
      const tag = m[3];
      const selfClosing = m[5] === "/";
      const node: XmlNode = {
        tag,
        local: localNameOf(tag),
        attrs: m[4] ? parseAttrs(m[4]) : {},
        children: [],
        text: "",
      };
      top.children.push(node);
      if (!selfClosing) {
        if (stack.length >= MAX_XML_DEPTH) {
          throw new Error(`XML 嵌套深度超过安全上限（>${MAX_XML_DEPTH}）`);
        }
        stack.push(node);
      }
      continue;
    }
    if (m[6] !== undefined) {
      top.text += decodeXmlEntities(m[6]);
    }
  }
  return root.children[0] ?? null;
}

function findChild(node: XmlNode | null | undefined, local: string): XmlNode | undefined {
  return node?.children.find((c) => c.local === local);
}

function findChildren(node: XmlNode | null | undefined, local: string): XmlNode[] {
  return node ? node.children.filter((c) => c.local === local) : [];
}

function findDescendant(node: XmlNode | null | undefined, local: string): XmlNode | undefined {
  if (!node) return undefined;
  for (const child of node.children) {
    if (child.local === local) return child;
    const nested = findDescendant(child, local);
    if (nested) return nested;
  }
  return undefined;
}

function collectDescendants(node: XmlNode | null | undefined, local: string, out: XmlNode[] = []): XmlNode[] {
  if (!node) return out;
  for (const child of node.children) {
    if (child.local === local) out.push(child);
    collectDescendants(child, local, out);
  }
  return out;
}

function extractParagraphsFromNode(node: XmlNode): string[] {
  const paragraphs: string[] = [];
  for (const p of collectDescendants(node, "p")) {
    const line = collectDescendants(p, "t").map((t) => t.text).join("").trim();
    if (line) paragraphs.push(line);
  }
  return paragraphs;
}

function resolveOoxmlRelativeTarget(baseDir: string, target: string): string | null {
  if (!target || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || target.startsWith("\\")) {
    return null; // 拒绝网络关系或绝对路径
  }
  const combined = target.startsWith("/") ? target.slice(1) : `${baseDir ? `${baseDir}/` : ""}${target}`;
  const parts: string[] = [];
  for (const seg of combined.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join("/");
}

interface OoxmlRel {
  id: string;
  type: string;
  target: string;
  external: boolean;
}

function parseRelsXml(xml: string | undefined): Map<string, OoxmlRel> {
  const map = new Map<string, OoxmlRel>();
  if (!xml) return map;
  const root = parseXmlStrict(xml);
  if (!root) return map;
  for (const rel of findChildren(root, "Relationship")) {
    const id = rel.attrs.Id ?? "";
    const target = rel.attrs.Target ?? "";
    const type = rel.attrs.Type ?? "";
    const external = (rel.attrs.TargetMode ?? "").toLowerCase() === "external";
    if (id && target) map.set(id, { id, type, target, external });
  }
  return map;
}

function dirnamePosix(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx >= 0 ? p.slice(0, idx) : "";
}

function basenamePosix(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx >= 0 ? p.slice(idx + 1) : p;
}

/** PowerPoint (.pptx) 解析：按 presentation.xml sldIdLst 恢复真实页序并提取形状身份（§6.1 / §6.2）。 */
export function parsePptxEntries(zip: Map<string, Buffer>, sizeBytes: number, title: string): ParsedOfficeDoc {
  const presXml = zip.get("ppt/presentation.xml")?.toString("utf8");
  const presRels = parseRelsXml(zip.get("ppt/_rels/presentation.xml.rels")?.toString("utf8"));
  let sldCx: number | undefined;
  let sldCy: number | undefined;
  const orderedSlides: Array<{ part: string; fallbackNum: number }> = [];
  const docWarnings: string[] = [];

  if (presXml) {
    try {
      const presRoot = parseXmlStrict(presXml);
      const sldSz = findDescendant(presRoot, "sldSz");
      if (sldSz) {
        const cx = Number(sldSz.attrs.cx);
        const cy = Number(sldSz.attrs.cy);
        if (Number.isFinite(cx) && cx > 0 && Number.isFinite(cy) && cy > 0) {
          sldCx = cx;
          sldCy = cy;
        }
      }
      const sldIdLst = findDescendant(presRoot, "sldIdLst");
      for (const sldId of findChildren(sldIdLst, "sldId")) {
        const rId = sldId.attrs["r:id"] ?? sldId.attrs.id;
        const rel = rId ? presRels.get(rId) : undefined;
        if (!rel || rel.external) continue;
        const resolved = resolveOoxmlRelativeTarget("ppt", rel.target);
        if (resolved && zip.has(resolved)) {
          const numMatch = resolved.match(/slide(\d+)\.xml$/i);
          orderedSlides.push({ part: resolved, fallbackNum: numMatch ? Number(numMatch[1]) : orderedSlides.length + 1 });
        }
      }
    } catch (err) {
      docWarnings.push(`presentation.xml 解析告警：${(err as Error).message}`);
    }
  }

  let usedFallbackOrder = false;
  if (orderedSlides.length === 0) {
    usedFallbackOrder = true;
    docWarnings.push("缺少 presentation.xml 页序，按解析顺序显示");
    const fallbackEntries = [...zip.keys()]
      .map((k) => {
        const m = k.match(/^ppt\/slides\/slide(\d+)\.xml$/);
        return m ? { part: k, fallbackNum: Number(m[1]) } : null;
      })
      .filter((item): item is { part: string; fallbackNum: number } => item !== null)
      .sort((a, b) => a.fallbackNum - b.fallbackNum);
    orderedSlides.push(...fallbackEntries);
  }

  const pages: OfficeDocPage[] = [];
  for (let i = 0; i < orderedSlides.length; i++) {
    const entry = orderedSlides[i]!;
    const displayIndex = i + 1;
    const xml = zip.get(entry.part)?.toString("utf8") ?? "";
    const slideDir = dirnamePosix(entry.part);
    const slideFile = basenamePosix(entry.part);
    const slideRels = parseRelsXml(zip.get(`${slideDir}/_rels/${slideFile}.rels`)?.toString("utf8"));

    const pageWarnings: string[] = [];
    if (usedFallbackOrder) pageWarnings.push("解析顺序（缺少真实页序）");

    const objects: SlideObject[] = [];
    const blocks: SlideTextBlock[] = [];
    const allParagraphs: string[] = [];
    let titleText: string | undefined;
    let drawOrder = 0;

    try {
      const slideRoot = parseXmlStrict(xml);
      const spTree = findDescendant(slideRoot, "spTree");

      const parseBounds = (node: XmlNode): readonly [number, number, number, number] | undefined => {
        if (!sldCx || !sldCy) return undefined;
        const spPr = findChild(node, "spPr") ?? findChild(node, "grpSpPr");
        const xfrm = findChild(spPr, "xfrm") ?? findChild(node, "xfrm");
        if (!xfrm) return undefined;
        if (xfrm.attrs.rot || xfrm.attrs.flipH === "1" || xfrm.attrs.flipV === "1") return undefined;
        const off = findChild(xfrm, "off");
        const ext = findChild(xfrm, "ext");
        if (!off || !ext) return undefined;
        const x = Number(off.attrs.x);
        const y = Number(off.attrs.y);
        const w = Number(ext.attrs.cx);
        const h = Number(ext.attrs.cy);
        if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return undefined;
        const nx = Math.max(0, Math.min(1, x / sldCx));
        const ny = Math.max(0, Math.min(1, y / sldCy));
        const nw = Math.max(0.0001, Math.min(1 - nx, w / sldCx));
        const nh = Math.max(0.0001, Math.min(1 - ny, h / sldCy));
        return [nx, ny, nw, nh] as const;
      };

      const walkTree = (container: XmlNode, parentPath: string[], insideGroup: boolean): void => {
        const seenLocalIds = new Set<string>();
        for (const child of container.children) {
          if (child.local !== "sp" && child.local !== "pic" && child.local !== "graphicFrame" && child.local !== "grpSp") {
            continue;
          }
          const nvContainer =
            findChild(child, "nvSpPr") ??
            findChild(child, "nvPicPr") ??
            findChild(child, "nvGraphicFramePr") ??
            findChild(child, "nvGrpSpPr");
          const cNvPr = findChild(nvContainer, "cNvPr");
          const rawId = cNvPr?.attrs.id?.trim();
          const name = cNvPr?.attrs.name?.trim() || `${child.local}#${drawOrder + 1}`;

          if (!rawId) {
            pageWarnings.push(`对象「${name}」缺少 cNvPr id，仅提供文本摘录`);
            const paras = extractParagraphsFromNode(child);
            if (paras.length > 0) {
              allParagraphs.push(...paras);
              blocks.push({ id: `blk-${blocks.length + 1}`, kind: "body", text: paras.join("\n") });
            }
            continue;
          }
          if (seenLocalIds.has(rawId)) {
            pageWarnings.push(`同层级存在冲突 cNvPr id=${rawId}（${name}），已降级为文本摘录`);
            const paras = extractParagraphsFromNode(child);
            if (paras.length > 0) {
              allParagraphs.push(...paras);
              blocks.push({ id: `blk-${blocks.length + 1}`, kind: "body", text: paras.join("\n") });
            }
            continue;
          }
          seenLocalIds.add(rawId);

          const shapePath = [...parentPath, rawId];
          const order = drawOrder++;
          const bounds = insideGroup ? undefined : parseBounds(child);

          if (child.local === "grpSp") {
            objects.push({ shapePath, kind: "group", name, ...(bounds ? { bounds } : {}), order });
            walkTree(child, shapePath, true);
            continue;
          }
          if (child.local === "pic") {
            const blip = findDescendant(child, "blip");
            const embedId = blip?.attrs["r:embed"] ?? blip?.attrs.embed;
            const rel = embedId ? slideRels.get(embedId) : undefined;
            const previewKey =
              rel && !rel.external ? resolveOoxmlRelativeTarget(slideDir, rel.target) ?? undefined : undefined;
            objects.push({ shapePath, kind: "picture", name, ...(bounds ? { bounds } : {}), ...(previewKey ? { previewKey } : {}), order });
            continue;
          }
          if (child.local === "graphicFrame") {
            const hasTable = findDescendant(child, "tbl") !== undefined;
            const hasChart = findDescendant(child, "chart") !== undefined;
            const kind: SlideObjectKind = hasTable ? "table" : hasChart ? "chart" : "other";
            const paras = extractParagraphsFromNode(child);
            const objText = paras.length > 0 ? paras.join("\n") : undefined;
            if (objText) {
              allParagraphs.push(...paras);
              blocks.push({ id: `blk-${blocks.length + 1}`, kind: "body", text: objText, shapePath });
            }
            objects.push({ shapePath, kind, name, ...(objText ? { text: objText } : {}), ...(bounds ? { bounds } : {}), order });
            continue;
          }

          const ph = findDescendant(nvContainer, "ph");
          const phType = (ph?.attrs.type ?? "").toLowerCase();
          const isTitle = phType === "title" || phType === "ctrtitle" || phType === "subtitle";
          const paras = extractParagraphsFromNode(child);
          const objText = paras.length > 0 ? paras.join("\n") : undefined;
          const kind: SlideObjectKind = isTitle ? "title" : objText ? "text" : "shape";
          if (isTitle && objText && !titleText) titleText = objText;
          if (objText) {
            allParagraphs.push(...paras);
            blocks.push({ id: `blk-${blocks.length + 1}`, kind: isTitle ? "title" : "body", text: objText, shapePath });
          }
          objects.push({ shapePath, kind, name, ...(objText ? { text: objText } : {}), ...(bounds ? { bounds } : {}), order });
        }
      };

      if (spTree) {
        walkTree(spTree, [], false);
      } else {
        pageWarnings.push("未找到 spTree，退回段落文本提取");
        const pRegex = /<a:p\b[\s\S]*?<\/a:p>/g;
        let pm: RegExpExecArray | null;
        while ((pm = pRegex.exec(xml)) !== null) {
          const line = extractXmlTextRuns(pm[0], /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g).trim();
          if (line) allParagraphs.push(line);
        }
        if (allParagraphs.length > 0) blocks.push({ id: "blk-1", kind: "body", text: allParagraphs.join("\n") });
      }
    } catch (err) {
      pageWarnings.push(`XML 结构解析失败（${(err as Error).message}），退回段落文本`);
      const pRegex = /<a:p\b[\s\S]*?<\/a:p>/g;
      let pm: RegExpExecArray | null;
      while ((pm = pRegex.exec(xml)) !== null) {
        const line = extractXmlTextRuns(pm[0], /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g).trim();
        if (line) allParagraphs.push(line);
      }
      if (allParagraphs.length > 0) blocks.push({ id: "blk-1", kind: "body", text: allParagraphs.join("\n") });
    }

    let notesText: string | undefined;
    const readNotesXml = (notesXml: string | undefined): void => {
      if (!notesXml) return;
      try {
        const notesRoot = parseXmlStrict(notesXml);
        if (notesRoot) {
          const notesParas = extractParagraphsFromNode(notesRoot).filter(
            (l) => l !== String(displayIndex) && l !== String(entry.fallbackNum),
          );
          if (notesParas.length > 0) {
            notesText = notesParas.join("\n");
            blocks.push({ id: "notes", kind: "notes", text: notesText });
          }
        }
      } catch {
        /* 忽略损坏备注 XML */
      }
    };
    let foundNotesRel = false;
    for (const rel of slideRels.values()) {
      if (rel.external || !rel.type.toLowerCase().includes("notesslide")) continue;
      foundNotesRel = true;
      const notesPart = resolveOoxmlRelativeTarget(slideDir, rel.target);
      readNotesXml(notesPart ? zip.get(notesPart)?.toString("utf8") : undefined);
      break;
    }
    if (!foundNotesRel && slideRels.size === 0) {
      readNotesXml(zip.get(`ppt/notesSlides/notesSlide${entry.fallbackNum}.xml`)?.toString("utf8"));
    }

    const resolvedTitle = titleText ?? allParagraphs[0] ?? `第 ${displayIndex} 页`;
    const bodyLines = titleText ? blocks.filter((b) => b.kind === "body").map((b) => b.text) : allParagraphs.slice(1);
    const bodyText = bodyLines.join("\n") || resolvedTitle;

    pages.push({
      index: displayIndex,
      displayIndex,
      part: entry.part,
      title: resolvedTitle,
      text: bodyText,
      ...(notesText ? { notes: notesText } : {}),
      ...(blocks.length > 0 ? { blocks } : {}),
      ...(objects.length > 0 ? { objects } : {}),
      ...(pageWarnings.length > 0 || docWarnings.length > 0 ? { warnings: [...docWarnings, ...pageWarnings] } : {}),
    });
  }

  const mdParts = pages.map((p) => {
    const pageNum = p.displayIndex ?? p.index;
    return [
      `## 第 ${pageNum} 页 · ${p.title ?? ""}`,
      p.text ? p.text.split("\n").map((l) => `- ${l}`).join("\n") : "（本页无文本）",
      ...(p.notes ? [`> 演讲者备注：${p.notes}`] : []),
    ].join("\n\n");
  });
  const markdown = mdParts.length > 0 ? `# ${title}\n\n${mdParts.join("\n\n---\n\n")}` : `# ${title}\n\n（未提取到幻灯片页面）`;
  return {
    kind: "pptx",
    title,
    markdown,
    pages,
    meta: { sizeBytes, pageCount: pages.length, wordCount: countDocWords(markdown) },
  };
}
