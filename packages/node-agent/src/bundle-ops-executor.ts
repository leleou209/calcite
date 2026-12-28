/**
 * @calcite/node-agent v2 —— BundleOpsNodeExecutor（零模型确定性封包 / 拆包 / 条件分流执行器）。
 *
 * 对应一等节点大类 `bundle_ops`，支持三种确定性操作模式：
 * - `pack`: 将多路端口输入、附件与封包项组合为同类闭包（collection）或异构封包（packet）；
 * - `unpack`: 按数据类型（by_type）或 JSON 字段（by_field）拆分为多路具名输出；
 * - `switch`: 按规则顺序（contains / regex / data_type / json_equals / not_empty）路由至单一出口。
 */
import type {
  BundleItem,
  BundleOpsNodeConfig,
  BundleSwitchRule,
  CompiledNodePlan,
  MediaAttachment,
  NodeExecutorV2,
  NodeRequestV2,
  NodeResultV2,
  PortDataType,
} from "@calcite/contract";

function dedupeAttachments(lists: ReadonlyArray<ReadonlyArray<MediaAttachment> | undefined>): MediaAttachment[] {
  const byUri = new Map<string, MediaAttachment>();
  for (const list of lists) {
    if (!list) continue;
    for (const att of list) {
      if (att?.uri && !byUri.has(att.uri)) {
        byUri.set(att.uri, att);
      }
    }
  }
  return [...byUri.values()];
}

function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    // 兼容 ```json ... ``` 代码块包裹
    const fenced = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
    if (fenced && fenced[1]) {
      try {
        return { ok: true, value: JSON.parse(fenced[1].trim()) };
      } catch {
        return { ok: false };
      }
    }
    return { ok: false };
  }
}

function inferDataTypeFromPayload(
  declared: PortDataType | undefined,
  content: string,
  attachments?: readonly MediaAttachment[],
): PortDataType {
  if (declared && declared !== "any" && declared !== "bundle") return declared;
  if (attachments && attachments.length > 0) {
    const firstKind = attachments[0]!.kind;
    if (firstKind === "image") return "image";
    if (firstKind === "video") return "video";
    if (firstKind === "audio") return "audio";
    if (firstKind === "file") {
      const mime = (attachments[0]!.mimeType || "").toLowerCase();
      if (
        mime.includes("pdf") ||
        mime.includes("word") ||
        mime.includes("spreadsheet") ||
        mime.includes("presentation") ||
        mime.includes("markdown")
      ) {
        return "document";
      }
      return "file";
    }
  }
  const trimmed = content.trim();
  if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && tryParseJson(trimmed).ok) {
    return "json";
  }
  return "text";
}

function readJsonField(obj: unknown, path: string): unknown {
  if (obj === null || typeof obj !== "object") return undefined;
  if (!Array.isArray(obj) && Object.prototype.hasOwnProperty.call(obj, path)) {
    return (obj as Record<string, unknown>)[path];
  }
  const parts = path.split(".").filter(Boolean);
  const walk = (cur: unknown, idx: number): unknown => {
    if (idx >= parts.length) return cur;
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    const rawSeg = parts[idx]!;
    // 支持 wildcard 数组映射，例如 "scenes[*].imagePrompt" 或 "items[]"
    const wildMatch = rawSeg.match(/^([^\[]+)\[(\*|\d*)\]$/);
    if (wildMatch) {
      const prop = wildMatch[1]!;
      const bracket = wildMatch[2]!;
      const next = Array.isArray(cur) ? cur[Number(prop)] : (cur as Record<string, unknown>)[prop];
      if (!Array.isArray(next)) return undefined;
      if (bracket === "*" || bracket === "") {
        return next.map((el) => walk(el, idx + 1));
      }
      return walk(next[Number(bracket)], idx + 1);
    }
    if (rawSeg === "*" || rawSeg === "[]" || rawSeg === "[*]") {
      if (!Array.isArray(cur)) return undefined;
      return cur.map((el) => walk(el, idx + 1));
    }
    if (Array.isArray(cur)) {
      const numIdx = Number(rawSeg);
      if (Number.isInteger(numIdx) && numIdx >= 0) {
        return walk(cur[numIdx], idx + 1);
      }
      return cur.map((el) => walk(el, idx));
    }
    return walk((cur as Record<string, unknown>)[rawSeg], idx + 1);
  };
  return walk(obj, 0);
}

function mapAttachmentBucket(att: MediaAttachment): PortDataType {
  if (att.kind === "image") return "image";
  if (att.kind === "video") return "video";
  if (att.kind === "audio") return "audio";
  if (att.kind === "text") return "text";
  const mime = (att.mimeType || "").toLowerCase();
  if (
    mime.includes("pdf") ||
    mime.includes("word") ||
    mime.includes("spreadsheet") ||
    mime.includes("presentation") ||
    mime.includes("markdown")
  ) {
    return "document";
  }
  return "file";
}

export class BundleOpsNodeExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;

  constructor(node: CompiledNodePlan) {
    this.node = node;
    this.nodeUid = node.uid;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    if (req.signal?.aborted) return { content: "", error: "aborted" };
    const cfg: BundleOpsNodeConfig = this.node.config.bundleOps ?? { mode: "pack" };
    switch (cfg.mode) {
      case "pack":
        return this.executePack(req, cfg);
      case "unpack":
        return this.executeUnpack(req, cfg);
      case "switch":
        return this.executeSwitch(req, cfg);
      default:
        return { content: "", error: `bundle_ops_unknown_mode: ${String((cfg as { mode?: unknown }).mode)}` };
    }
  }

  private collectIncomingItems(req: NodeRequestV2): BundleItem[] {
    const items: BundleItem[] = [];
    const seenIds = new Set<string>();
    const declaredInputs = this.node.config.ports?.inputs ?? [];

    const pushItem = (item: BundleItem): void => {
      if (seenIds.has(item.id)) return;
      seenIds.add(item.id);
      items.push(item);
    };

    if (req.portInputs && Object.keys(req.portInputs).length > 0) {
      const orderedPortIds = [
        ...declaredInputs.map((p) => p.id).filter((id) => req.portInputs?.[id] !== undefined),
        ...Object.keys(req.portInputs)
          .filter((id) => !declaredInputs.some((p) => p.id === id))
          .sort(),
      ];
      for (const portId of orderedPortIds) {
        const entries = req.portInputs[portId] ?? [];
        const portDef = declaredInputs.find((p) => p.id === portId);
        entries.forEach((entry, idx) => {
          if (entry.bundleItems && entry.bundleItems.length > 0) {
            for (const sub of entry.bundleItems) pushItem({ ...sub });
            return;
          }
          const baseLabel = portDef?.label || portId;
          const label = entries.length > 1 ? `${baseLabel} #${idx + 1}` : baseLabel;
          const dataType = inferDataTypeFromPayload(
            entry.dataType ?? portDef?.dataType,
            entry.content,
            entry.attachments,
          );
          pushItem({
            id: `${portId}:${entry.fromNodeUid}:${idx}`,
            label,
            dataType,
            fromNodeUid: entry.fromNodeUid,
            ...(entry.fromPort !== undefined ? { fromPort: entry.fromPort } : {}),
            content: entry.content,
            ...(entry.attachments && entry.attachments.length > 0
              ? { attachments: [...entry.attachments] }
              : {}),
            ...(entry.delivery !== undefined ? { delivery: entry.delivery } : {}),
          });
        });
      }
    }

    if (items.length === 0 && req.bundleItems && req.bundleItems.length > 0) {
      for (const bi of req.bundleItems) pushItem({ ...bi });
    }

    if (items.length === 0 && (req.input.trim().length > 0 || (req.attachments?.length ?? 0) > 0)) {
      const dataType = inferDataTypeFromPayload(undefined, req.input, req.attachments);
      pushItem({
        id: `${this.nodeUid}:input:0`,
        label: "输入载荷",
        dataType,
        content: req.input,
        ...(req.attachments && req.attachments.length > 0 ? { attachments: [...req.attachments] } : {}),
      });
    }

    return items;
  }

  private executePack(req: NodeRequestV2, cfg: BundleOpsNodeConfig): NodeResultV2 {
    const strategy = cfg.packStrategy ?? "packet";
    const rawItems = this.collectIncomingItems(req);

    let items: BundleItem[];
    let outDataType: PortDataType;
    if (strategy === "collection") {
      const distinctTypes = new Set(
        rawItems.map((i) => i.dataType).filter((t) => t !== "any" && t !== "bundle"),
      );
      const collectionType: PortDataType =
        distinctTypes.size === 1 ? [...distinctTypes][0]! : rawItems.length > 0 ? "bundle" : "text";
      items = rawItems.map((item) => ({
        ...item,
        dataType: item.dataType === "any" ? collectionType : item.dataType,
      }));
      outDataType = collectionType;
    } else {
      items = rawItems;
      outDataType = "bundle";
    }

    const attachments = dedupeAttachments([
      ...items.map((item) => item.attachments),
      req.attachments,
    ]);

    const lines: string[] = [
      `[封包摘要 · ${strategy === "collection" ? "同类闭包 (collection)" : "异构封包 (packet)"} · 共 ${items.length} 项]`,
    ];
    items.forEach((item, idx) => {
      const preview = item.content.replace(/\s+/g, " ").trim().slice(0, 140);
      const attNote =
        item.attachments && item.attachments.length > 0
          ? `（附件 ${item.attachments.length} 个）`
          : "";
      const sourceNote = item.fromNodeUid ? ` @${item.fromNodeUid}` : "";
      lines.push(`${idx + 1}. [${item.dataType}] ${item.label}${sourceNote}${attNote}: ${preview || "(无正文)"}`);
    });
    const content = lines.join("\n");

    const firstOutPort = this.node.config.ports?.outputs?.[0]?.id ?? "bundle";
    return {
      content,
      verdict: "PASS",
      route: "pass",
      ...(attachments.length > 0 ? { attachments } : {}),
      bundleItems: items,
      portOutputs: {
        [firstOutPort]: {
          content,
          ...(attachments.length > 0 ? { attachments } : {}),
          bundleItems: items,
          dataType: outDataType,
        },
      },
    };
  }

  private executeUnpack(req: NodeRequestV2, cfg: BundleOpsNodeConfig): NodeResultV2 {
    const strategy = cfg.unpackStrategy ?? "by_type";
    const declaredOutputs = this.node.config.ports?.outputs ?? [];

    if (strategy === "by_field") {
      const items = this.collectIncomingItems(req);
      let jsonSource = req.input;
      if (!tryParseJson(jsonSource).ok) {
        const jsonItem = items.find((i) => tryParseJson(i.content).ok);
        if (jsonItem) jsonSource = jsonItem.content;
      }
      const parsed = tryParseJson(jsonSource);
      if (!parsed.ok || parsed.value === null || typeof parsed.value !== "object") {
        return {
          content: "",
          error: "bundle_unpack_invalid_json: by_field 模式需要输入有效的 JSON 对象或数组",
        };
      }
      const obj = parsed.value;
      const fields =
        cfg.unpackFields && cfg.unpackFields.length > 0
          ? cfg.unpackFields
          : declaredOutputs.length > 0
            ? declaredOutputs.map((p) => p.id)
            : !Array.isArray(obj)
              ? Object.keys(obj as Record<string, unknown>)
              : [];

      const fieldSet = new Set(fields);
      const portOutputs: NonNullable<NodeResultV2["portOutputs"]> = {};
      const summaryLines: string[] = [`[拆包结果 · by_field · 共 ${fields.length} 个字段]`];
      fields.forEach((field, idx) => {
        const val = readJsonField(obj, field);
        let strVal: string;
        let dataType: PortDataType = "text";
        if (val === undefined || val === null) {
          strVal = "";
        } else if (typeof val === "string") {
          strVal = val;
        } else if (typeof val === "object") {
          strVal = JSON.stringify(val, null, 2);
          dataType = "json";
        } else {
          strVal = String(val);
        }
        const outPortId = declaredOutputs[idx]?.id ?? field;
        portOutputs[field] = { content: strVal, dataType, attachments: [] };
        if (outPortId !== field && !fieldSet.has(outPortId) && !portOutputs[outPortId]) {
          portOutputs[outPortId] = { content: strVal, dataType, attachments: [] };
        }
        summaryLines.push(`- ${field}: ${strVal.replace(/\s+/g, " ").slice(0, 120)}`);
      });
      return {
        content: summaryLines.join("\n"),
        verdict: "PASS",
        route: "pass",
        portOutputs,
      };
    }

    // by_type
    const items = this.collectIncomingItems(req);
    type Bucket = { texts: string[]; attachments: MediaAttachment[]; items: BundleItem[] };
    const buckets = new Map<PortDataType, Bucket>();
    const ensureBucket = (dt: PortDataType): Bucket => {
      let b = buckets.get(dt);
      if (!b) {
        b = { texts: [], attachments: [], items: [] };
        buckets.set(dt, b);
      }
      return b;
    };

    const seenAttByType = new Map<PortDataType, Set<string>>();
    const addAttachmentToBucket = (dt: PortDataType, att: MediaAttachment): void => {
      let seen = seenAttByType.get(dt);
      if (!seen) {
        seen = new Set<string>();
        seenAttByType.set(dt, seen);
      }
      if (seen.has(att.uri)) return;
      seen.add(att.uri);
      ensureBucket(dt).attachments.push(att);
    };

    for (const item of items) {
      const dt = inferDataTypeFromPayload(item.dataType, item.content, item.attachments);
      const bucket = ensureBucket(dt);
      if (item.content.trim().length > 0) bucket.texts.push(item.content);
      bucket.items.push(item);
      for (const att of item.attachments ?? []) {
        const attType = mapAttachmentBucket(att);
        addAttachmentToBucket(attType, att);
        if (attType !== dt && (dt === "file" || dt === "document")) {
          addAttachmentToBucket(dt, att);
        }
      }
    }

    for (const att of req.attachments ?? []) {
      const attType = mapAttachmentBucket(att);
      addAttachmentToBucket(attType, att);
    }

    const buildPortPayload = (
      dt: PortDataType,
      portId: string,
    ): { content: string; attachments?: MediaAttachment[]; bundleItems?: BundleItem[]; dataType: PortDataType } => {
      const primary = buckets.get(dt) ?? buckets.get(portId as PortDataType);
      // file 与 document 在缺少专属桶时互相兜底，确保文档附件不会静默丢失
      const fallback =
        !primary && dt === "file"
          ? buckets.get("document")
          : !primary && dt === "document"
            ? buckets.get("file")
            : undefined;
      const mergedTexts: string[] = [];
      const mergedItems: BundleItem[] = [];
      const mergedAtts: MediaAttachment[] = [];
      const addSource = (b?: Bucket): void => {
        if (!b) return;
        mergedTexts.push(...b.texts);
        mergedItems.push(...b.items);
        mergedAtts.push(...b.attachments);
      };
      addSource(primary);
      if (dt === "file" && primary && buckets.has("document")) {
        addSource(buckets.get("document"));
      } else {
        addSource(fallback);
      }
      const dedupedAtts = dedupeAttachments([mergedAtts]);
      const textContent =
        mergedTexts.join("\n\n") ||
        (dedupedAtts.length > 0 ? dedupedAtts.map((a) => a.name || a.uri).join("\n") : "");
      return {
        content: textContent,
        attachments: dedupedAtts,
        ...(mergedItems.length > 0 ? { bundleItems: mergedItems } : {}),
        dataType: dt,
      };
    };

    const portOutputs: NonNullable<NodeResultV2["portOutputs"]> = {};
    const handledTypes = new Set<string>();

    for (const port of declaredOutputs) {
      const targetType: PortDataType =
        port.dataType !== "any" && port.dataType !== "bundle"
          ? port.dataType
          : (port.id as PortDataType);
      portOutputs[port.id] = buildPortPayload(targetType, port.id);
      handledTypes.add(port.id);
      handledTypes.add(targetType);
    }

    for (const [bucketType] of buckets) {
      if (!handledTypes.has(bucketType)) {
        portOutputs[bucketType] = buildPortPayload(bucketType, bucketType);
      }
    }

    const allAttachments = dedupeAttachments([
      ...Object.values(portOutputs).map((p) => p.attachments),
    ]);
    const summaryLines = [
      `[拆包结果 · by_type · 输出端口 ${Object.keys(portOutputs).length} 路]`,
      ...Object.entries(portOutputs).map(
        ([k, v]) =>
          `- ${k} (${v.dataType ?? "any"}): ${v.content.length} 字符，${v.attachments?.length ?? 0} 附件`,
      ),
    ];

    return {
      content: summaryLines.join("\n"),
      verdict: "PASS",
      route: "pass",
      ...(allAttachments.length > 0 ? { attachments: allAttachments } : {}),
      portOutputs,
    };
  }

  private executeSwitch(req: NodeRequestV2, cfg: BundleOpsNodeConfig): NodeResultV2 {
    const rules = cfg.rules ?? [];
    const defaultPortId = cfg.defaultPortId?.trim() || "default";
    const content = req.input;
    const items = this.collectIncomingItems(req);
    const attachments = dedupeAttachments([
      req.attachments,
      ...items.map((i) => i.attachments),
    ]);
    const parsedJson = tryParseJson(content);

    const detectedTypes = new Set<string>();
    if (content.trim().length > 0) detectedTypes.add("text");
    if (parsedJson.ok) detectedTypes.add("json");
    for (const att of attachments) {
      detectedTypes.add(att.kind.toLowerCase());
      detectedTypes.add(mapAttachmentBucket(att).toLowerCase());
    }
    for (const item of items) {
      if (item.dataType && item.dataType !== "any") {
        detectedTypes.add(item.dataType.toLowerCase());
      }
    }
    if (req.portInputs) {
      for (const entries of Object.values(req.portInputs)) {
        for (const entry of entries) {
          if (entry.dataType && entry.dataType !== "any") {
            detectedTypes.add(entry.dataType.toLowerCase());
          }
        }
      }
    }

    let matchedRule: BundleSwitchRule | undefined;
    for (const rule of rules) {
      if (this.matchesRule(rule, req, content, attachments, items, detectedTypes, parsedJson)) {
        matchedRule = rule;
        break;
      }
    }

    const matchedPortId = matchedRule?.portId?.trim() || defaultPortId;
    return {
      content,
      verdict: "PASS",
      route: matchedPortId,
      ...(matchedRule?.label ? { reason: `命中分流规则：${matchedRule.label}` } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(items.length > 0 ? { bundleItems: items } : {}),
      portOutputs: {
        [matchedPortId]: {
          content,
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(items.length > 0 ? { bundleItems: items } : {}),
        },
      },
    };
  }

  private resolveSwitchTarget(
    rule: BundleSwitchRule,
    req: NodeRequestV2,
    content: string,
    parsedJson: { ok: true; value: unknown } | { ok: false },
  ): { text: string; value: unknown; hasValue: boolean } {
    if (rule.source === "blackboard" && rule.blackboardKey?.trim()) {
      const bbVal = req.blackboardSlice?.[rule.blackboardKey.trim()]?.value;
      const target = rule.jsonField ? readJsonField(bbVal, rule.jsonField) : bbVal;
      const text =
        target === undefined || target === null
          ? ""
          : typeof target === "string"
            ? target
            : JSON.stringify(target);
      return { text, value: target, hasValue: target !== undefined };
    }
    if (rule.jsonField) {
      if (!parsedJson.ok) {
        return { text: "", value: undefined, hasValue: false };
      }
      const target = readJsonField(parsedJson.value, rule.jsonField);
      const text =
        target === undefined || target === null
          ? ""
          : typeof target === "string"
            ? target
            : JSON.stringify(target);
      return { text, value: target, hasValue: target !== undefined };
    }
    if (parsedJson.ok) {
      return { text: content, value: parsedJson.value, hasValue: true };
    }
    return { text: content, value: content, hasValue: content.trim().length > 0 };
  }

  private matchesRule(
    rule: BundleSwitchRule,
    req: NodeRequestV2,
    content: string,
    attachments: readonly MediaAttachment[],
    items: readonly BundleItem[],
    detectedTypes: ReadonlySet<string>,
    parsedJson: { ok: true; value: unknown } | { ok: false },
  ): boolean {
    const resolved = this.resolveSwitchTarget(rule, req, content, parsedJson);
    const numValue = (v: unknown): number | undefined => {
      if (typeof v === "number" && Number.isFinite(v)) return v;
      if (typeof v === "string" && v.trim().length > 0) {
        const n = Number(v.trim());
        if (Number.isFinite(n)) return n;
      }
      return undefined;
    };
    const lenValue = (v: unknown): number => {
      if (Array.isArray(v) || typeof v === "string") return v.length;
      if (v && typeof v === "object") return Object.keys(v as Record<string, unknown>).length;
      return 0;
    };

    switch (rule.matchType) {
      case "contains": {
        const needle = rule.value ?? "";
        return needle.length > 0 && resolved.text.includes(needle);
      }
      case "regex": {
        const pattern = rule.value ?? "";
        if (!pattern) return false;
        try {
          return new RegExp(pattern).test(resolved.text);
        } catch {
          return false;
        }
      }
      case "data_type": {
        const expected = (rule.value ?? "").trim().toLowerCase();
        return expected.length > 0 && detectedTypes.has(expected);
      }
      case "json_equals": {
        if (!resolved.hasValue) return false;
        const actual = resolved.value;
        if (actual === undefined) return false;
        const expectedRaw = rule.value ?? "";
        if (String(actual) === expectedRaw) return true;
        const parsedExpected = tryParseJson(expectedRaw);
        return parsedExpected.ok && actual === parsedExpected.value;
      }
      case "json_truthy": {
        if (!resolved.hasValue) return false;
        if (Array.isArray(resolved.value)) return resolved.value.length > 0;
        if (typeof resolved.value === "string") {
          const low = resolved.value.trim().toLowerCase();
          return low.length > 0 && low !== "false" && low !== "0" && low !== "null";
        }
        return Boolean(resolved.value);
      }
      case "gt":
      case "gte":
      case "lt":
      case "lte": {
        const lhs = numValue(resolved.value);
        const rhs = numValue(rule.value);
        if (lhs === undefined || rhs === undefined) return false;
        if (rule.matchType === "gt") return lhs > rhs;
        if (rule.matchType === "gte") return lhs >= rhs;
        if (rule.matchType === "lt") return lhs < rhs;
        return lhs <= rhs;
      }
      case "length_gte": {
        const rhs = numValue(rule.value);
        if (rhs === undefined) return false;
        return lenValue(resolved.value) >= rhs;
      }
      case "not_empty":
        return rule.source === "blackboard"
          ? resolved.hasValue && resolved.text.trim().length > 0 && (!Array.isArray(resolved.value) || resolved.value.length > 0)
          : content.trim().length > 0 || attachments.length > 0 || items.length > 0;
      default:
        return false;
    }
  }

  async reset(): Promise<void> {
    /* 无状态 */
  }

  refresh(): void {
    /* 无状态 */
  }

  dispose(): void {
    /* 无状态 */
  }
}
