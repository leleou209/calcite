/**
 * Pure zero-dependency YAML & TOML lite parsers for `StructuredDataSurface` (Track E1A).
 */

function stripHashComment(line: string): string {
  let quote: string | null = null;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (esc) esc = false;
      else if (ch === "\\" && quote === '"') esc = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
  }
  return line;
}

function splitTopLevel(input: string, sep: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let esc = false;
  let depth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      cur += ch;
      if (esc) esc = false;
      else if (ch === "\\" && quote === '"') esc = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === "[" || ch === "{") { depth++; cur += ch; continue; }
    if (ch === "]" || ch === "}") { depth = Math.max(0, depth - 1); cur += ch; continue; }
    if (ch === sep && depth === 0) { parts.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim().length > 0 || parts.length > 0) parts.push(cur);
  return parts;
}

function parseScalarValue(raw: string): unknown {
  const s = raw.trim();
  if (!s || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try { return JSON.parse(s); } catch { return s.slice(1, -1); }
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[+-]?\d[\d_]*(\.\d[\d_]*)?([eE][+-]?\d+)?$/.test(s)) {
    const n = Number(s.replace(/_/g, ""));
    if (Number.isFinite(n)) return n;
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    return inner ? splitTopLevel(inner, ",").map((p) => parseScalarValue(p)) : [];
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    if (!inner) return obj;
    for (const part of splitTopLevel(inner, ",")) {
      const colonIdx = part.indexOf(":");
      const splitIdx = colonIdx >= 0 ? colonIdx : part.indexOf("=");
      if (splitIdx <= 0) continue;
      obj[String(parseScalarValue(part.slice(0, splitIdx))).trim()] = parseScalarValue(part.slice(splitIdx + 1));
    }
    return obj;
  }
  return s;
}

export function parseYamlLite(text: string): unknown {
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  const lines: Array<{ indent: number; text: string; raw: string; lineNo: number }> = [];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    if (/^\t+/.test(raw)) throw new Error(`Line ${i + 1}: YAML indentation must use spaces, not tabs`);
    const stripped = stripHashComment(raw).trimEnd();
    if (!stripped.trim() || stripped.trim() === "---" || stripped.trim() === "...") continue;
    lines.push({ indent: stripped.length - stripped.trimStart().length, text: stripped.trim(), raw, lineNo: i + 1 });
  }
  if (lines.length === 0) return {};

  const parseBlock = (startIdx: number, baseIndent: number): { value: unknown; nextIdx: number } => {
    const first = lines[startIdx]!;
    if (first.text.startsWith("- ") || first.text === "-") {
      const arr: unknown[] = [];
      let idx = startIdx;
      while (idx < lines.length && lines[idx]!.indent === baseIndent && (lines[idx]!.text.startsWith("- ") || lines[idx]!.text === "-")) {
        const rest = lines[idx]!.text.slice(1).trim();
        idx++;
        if (!rest) {
          if (idx < lines.length && lines[idx]!.indent > baseIndent) {
            const sub = parseBlock(idx, lines[idx]!.indent);
            arr.push(sub.value);
            idx = sub.nextIdx;
          } else arr.push(null);
          continue;
        }
        const kv = /^([^:"']+?):\s*(.*)$/.exec(rest);
        if (!kv) { arr.push(parseScalarValue(rest)); continue; }
        const itemObj: Record<string, unknown> = {};
        const k = kv[1]!.trim();
        const vRaw = kv[2]!.trim();
        if (vRaw) itemObj[k] = parseScalarValue(vRaw);
        else if (idx < lines.length && lines[idx]!.indent > baseIndent + 2) {
          const sub = parseBlock(idx, lines[idx]!.indent);
          itemObj[k] = sub.value;
          idx = sub.nextIdx;
        } else itemObj[k] = null;
        if (idx < lines.length && lines[idx]!.indent > baseIndent) {
          const extra = parseBlock(idx, lines[idx]!.indent);
          if (extra.value && typeof extra.value === "object" && !Array.isArray(extra.value)) {
            Object.assign(itemObj, extra.value as Record<string, unknown>);
          }
          idx = extra.nextIdx;
        }
        arr.push(itemObj);
      }
      return { value: arr, nextIdx: idx };
    }

    const obj: Record<string, unknown> = {};
    let idx = startIdx;
    while (idx < lines.length && lines[idx]!.indent === baseIndent) {
      const cur = lines[idx]!;
      const colonIdx = cur.text.indexOf(":");
      if (colonIdx <= 0) throw new Error(`Line ${cur.lineNo}: Expected 'key: value' mapping entry`);
      const key = String(parseScalarValue(cur.text.slice(0, colonIdx))).trim();
      const valRaw = cur.text.slice(colonIdx + 1).trim();
      idx++;
      if (valRaw === "|" || valRaw === "|-" || valRaw === ">" || valRaw === ">-") {
        const blockLines: string[] = [];
        const minIndent = idx < lines.length ? lines[idx]!.indent : baseIndent + 2;
        while (idx < lines.length && lines[idx]!.indent >= minIndent) {
          blockLines.push(lines[idx]!.raw.slice(minIndent));
          idx++;
        }
        const joined = valRaw.startsWith(">") ? blockLines.join(" ") : blockLines.join("\n");
        obj[key] = valRaw.endsWith("-") ? joined : `${joined}\n`;
      } else if (valRaw) {
        obj[key] = parseScalarValue(valRaw);
      } else if (idx < lines.length && lines[idx]!.indent > baseIndent) {
        const sub = parseBlock(idx, lines[idx]!.indent);
        obj[key] = sub.value;
        idx = sub.nextIdx;
      } else {
        obj[key] = null;
      }
    }
    return { value: obj, nextIdx: idx };
  };

  return parseBlock(0, lines[0]!.indent).value;
}

function ensureNestedObject(root: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  let cur = root;
  for (const k of keys) {
    const existing = cur[k];
    if (Array.isArray(existing) && existing.length > 0 && typeof existing[existing.length - 1] === "object") {
      cur = existing[existing.length - 1] as Record<string, unknown>;
    } else if (existing && typeof existing === "object" && !Array.isArray(existing)) {
      cur = existing as Record<string, unknown>;
    } else {
      const next: Record<string, unknown> = {};
      cur[k] = next;
      cur = next;
    }
  }
  return cur;
}

export function parseTomlLite(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current: Record<string, unknown> = root;
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < rawLines.length; i++) {
    let line = stripHashComment(rawLines[i]!).trim();
    if (!line) continue;
    let brackets = (line.match(/\[/g)?.length ?? 0) - (line.match(/\]/g)?.length ?? 0);
    while (brackets > 0 && i + 1 < rawLines.length) {
      i++;
      const nextPart = stripHashComment(rawLines[i]!).trim();
      line += ` ${nextPart}`;
      brackets += (nextPart.match(/\[/g)?.length ?? 0) - (nextPart.match(/\]/g)?.length ?? 0);
    }
    if (line.startsWith("[[") && line.endsWith("]]")) {
      const keys = line.slice(2, -2).split(".").map((s) => String(parseScalarValue(s)).trim()).filter(Boolean);
      const last = keys.pop();
      if (!last) throw new Error(`Line ${i + 1}: Empty TOML array table header`);
      const parent = ensureNestedObject(root, keys);
      const list = Array.isArray(parent[last]) ? (parent[last] as unknown[]) : [];
      const item: Record<string, unknown> = {};
      list.push(item);
      parent[last] = list;
      current = item;
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      const keys = line.slice(1, -1).split(".").map((s) => String(parseScalarValue(s)).trim()).filter(Boolean);
      if (keys.length === 0) throw new Error(`Line ${i + 1}: Empty TOML table header`);
      current = ensureNestedObject(root, keys);
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) throw new Error(`Line ${i + 1}: Expected 'key = value' assignment`);
    const keyParts = line.slice(0, eqIdx).split(".").map((s) => String(parseScalarValue(s)).trim()).filter(Boolean);
    const leaf = keyParts.pop()!;
    const target = keyParts.length > 0 ? ensureNestedObject(current, keyParts) : current;
    target[leaf] = parseScalarValue(line.slice(eqIdx + 1));
  }
  return root;
}
