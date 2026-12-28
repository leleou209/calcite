/**
 * @calcite/runtime —— Unity [SerializeField] / ComfyUI 风格调值参数解析、字段绑定与模板插值。
 *
 * 纯函数模块，零副作用：
 * - 绝不修改入参 `NodeConfig`（无 exposedControls 且无 paramValues 时原样返回，零拷贝开销）；
 * - 严格拦截 `__proto__` / `constructor` / `prototype` 路径段，防止原型链污染；
 * - 支持普通点路径绑定（如 `mediaGen.aspectRatio`、`verifier.quotaLoop.targetCount`）与
 *   室节点内部绑定（`chamber:<innerUid>:<fieldPath>`）；
 * - `{{key}}` 仅替换已解析参数表中存在的键，未知 `{{...}}` 占位符原样保留。
 */
import type { GraphTopologyDef, NodeConfig } from "@calcite/contract";

export type ParamScalar = string | number | boolean;

const FORBIDDEN_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isParamScalar(value: unknown): value is ParamScalar {
  return (
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    typeof value === "boolean"
  );
}

/** 校验并拆分安全点路径；包含空段或原型污染段时返回 null。 */
function parseSafeDotPath(path: string): string[] | null {
  if (typeof path !== "string") return null;
  const trimmed = path.trim();
  if (trimmed.length === 0) return null;
  const segments = trimmed.split(".");
  for (const seg of segments) {
    if (seg.length === 0 || FORBIDDEN_PATH_SEGMENTS.has(seg)) return null;
  }
  return segments;
}

function getBySafePath(target: unknown, dotPath: string): unknown {
  const segments = parseSafeDotPath(dotPath);
  if (!segments) return undefined;
  let cursor: unknown = target;
  for (const seg of segments) {
    if (!isPlainRecord(cursor)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cursor, seg)) return undefined;
    cursor = cursor[seg];
  }
  return cursor;
}

function setBySafePath(target: Record<string, unknown>, dotPath: string, value: unknown): boolean {
  const segments = parseSafeDotPath(dotPath);
  if (!segments) return false;
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    const existing = Object.prototype.hasOwnProperty.call(cursor, seg) ? cursor[seg] : undefined;
    if (isPlainRecord(existing)) {
      cursor = existing;
    } else if (existing === undefined) {
      const next: Record<string, unknown> = {};
      cursor[seg] = next;
      cursor = next;
    } else {
      return false;
    }
  }
  const last = segments[segments.length - 1]!;
  cursor[last] = value;
  return true;
}

interface ParsedChamberBindPath {
  innerUid: string;
  fieldPath: string;
}

function parseChamberBindPath(bindPath: string): ParsedChamberBindPath | null {
  if (!bindPath.startsWith("chamber:")) return null;
  const rest = bindPath.slice("chamber:".length);
  const sepIdx = rest.indexOf(":");
  if (sepIdx <= 0 || sepIdx === rest.length - 1) return null;
  const innerUid = rest.slice(0, sepIdx).trim();
  const fieldPath = rest.slice(sepIdx + 1).trim();
  if (!innerUid || !fieldPath || FORBIDDEN_PATH_SEGMENTS.has(innerUid)) return null;
  return { innerUid, fieldPath };
}

function extractInlineParamKey(fieldPath: string): string | null {
  if (fieldPath.startsWith("paramValues.")) {
    const segs = parseSafeDotPath(fieldPath);
    return segs && segs.length === 2 ? segs[1]! : null;
  }
  if (fieldPath.startsWith("param:")) {
    const key = fieldPath.slice("param:".length).trim();
    return key && !FORBIDDEN_PATH_SEGMENTS.has(key) ? key : null;
  }
  if (fieldPath.startsWith("param.")) {
    const segs = parseSafeDotPath(fieldPath);
    return segs && segs.length === 2 ? segs[1]! : null;
  }
  return null;
}

function readChamberBindPath(
  inlineGraph: GraphTopologyDef | undefined,
  bindPath: string,
): unknown {
  const parsed = parseChamberBindPath(bindPath);
  if (!parsed || !inlineGraph || !isPlainRecord(inlineGraph.nodes)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(inlineGraph.nodes, parsed.innerUid)) return undefined;
  const innerNode = inlineGraph.nodes[parsed.innerUid];
  if (!innerNode || !isPlainRecord(innerNode.overrides)) return undefined;

  if (parsed.fieldPath.startsWith("chamber:")) {
    return readChamberBindPath(innerNode.overrides.subgraph?.inlineGraph, parsed.fieldPath);
  }

  const paramKey = extractInlineParamKey(parsed.fieldPath);
  if (paramKey !== null) {
    const pv = innerNode.overrides.paramValues;
    if (isPlainRecord(pv) && Object.prototype.hasOwnProperty.call(pv, paramKey)) {
      return pv[paramKey];
    }
    return undefined;
  }

  return getBySafePath(innerNode.overrides, parsed.fieldPath);
}

function readBindPathValue(config: NodeConfig, bindPath: string): unknown {
  if (bindPath.startsWith("chamber:")) {
    return readChamberBindPath(config.subgraph?.inlineGraph, bindPath);
  }
  return getBySafePath(config, bindPath);
}

function applyChamberBindPath(
  inlineGraph: GraphTopologyDef | undefined,
  bindPath: string,
  ctrlKey: string,
  value: ParamScalar,
): boolean {
  const parsed = parseChamberBindPath(bindPath);
  if (!parsed || !inlineGraph || !isPlainRecord(inlineGraph.nodes)) return false;
  if (!Object.prototype.hasOwnProperty.call(inlineGraph.nodes, parsed.innerUid)) return false;
  const innerNode = inlineGraph.nodes[parsed.innerUid];
  if (!innerNode) return false;
  if (!isPlainRecord(innerNode.overrides)) {
    innerNode.overrides = {};
  }

  if (parsed.fieldPath.startsWith("chamber:")) {
    return applyChamberBindPath(
      innerNode.overrides.subgraph?.inlineGraph,
      parsed.fieldPath,
      ctrlKey,
      value,
    );
  }

  const overridesRecord = innerNode.overrides as unknown as Record<string, unknown>;
  const paramKey = extractInlineParamKey(parsed.fieldPath);
  if (paramKey !== null) {
    const pv = isPlainRecord(innerNode.overrides.paramValues)
      ? { ...innerNode.overrides.paramValues }
      : {};
    pv[paramKey] = value;
    innerNode.overrides.paramValues = pv;
    return true;
  }

  const applied = setBySafePath(overridesRecord, parsed.fieldPath, value);
  if (!applied) return false;

  // 若内部节点自身通过 exposedControls / paramValues 暴露了该字段或同名参数，一并同步至其 overrides.paramValues，
  // 防止室节点内部运行时二次展开把外层绑定值覆盖回旧参数。
  const innerControls = innerNode.overrides.exposedControls;
  const matchingInnerKeys = new Set<string>();
  if (Array.isArray(innerControls)) {
    for (const innerCtrl of innerControls) {
      if (
        innerCtrl &&
        typeof innerCtrl.key === "string" &&
        innerCtrl.key.length > 0 &&
        !FORBIDDEN_PATH_SEGMENTS.has(innerCtrl.key) &&
        innerCtrl.bindPath === parsed.fieldPath
      ) {
        matchingInnerKeys.add(innerCtrl.key);
      }
    }
  }
  if (
    isPlainRecord(innerNode.overrides.paramValues) &&
    !FORBIDDEN_PATH_SEGMENTS.has(ctrlKey) &&
    Object.prototype.hasOwnProperty.call(innerNode.overrides.paramValues, ctrlKey)
  ) {
    matchingInnerKeys.add(ctrlKey);
  }
  if (matchingInnerKeys.size > 0) {
    const pv = isPlainRecord(innerNode.overrides.paramValues)
      ? { ...innerNode.overrides.paramValues }
      : {};
    for (const k of matchingInnerKeys) {
      pv[k] = value;
    }
    innerNode.overrides.paramValues = pv;
  }
  return true;
}

/**
 * 解析节点最终生效的参数表：
 * 1. 先按 `exposedControls` 播种：若有 `bindPath` 且无显式 `paramValues[key]`，优先读取 `bindPath` 当前值，缺省回退 `defaultValue`；
 * 2. 再叠加 `config.paramValues` 中的显式标量值（优先级最高）。
 */
export function resolveEffectiveParamValues(config: NodeConfig): Record<string, ParamScalar> {
  const resolved: Record<string, ParamScalar> = {};
  const explicit = isPlainRecord(config.paramValues) ? config.paramValues : undefined;

  if (Array.isArray(config.exposedControls)) {
    for (const ctrl of config.exposedControls) {
      if (!ctrl || typeof ctrl.key !== "string" || ctrl.key.length === 0) continue;
      if (FORBIDDEN_PATH_SEGMENTS.has(ctrl.key)) continue;

      const hasExplicit =
        explicit !== undefined &&
        Object.prototype.hasOwnProperty.call(explicit, ctrl.key) &&
        isParamScalar(explicit[ctrl.key]);

      if (isParamScalar(ctrl.defaultValue)) {
        resolved[ctrl.key] = ctrl.defaultValue;
      }

      if (!hasExplicit && typeof ctrl.bindPath === "string" && ctrl.bindPath.trim().length > 0) {
        const boundVal = readBindPathValue(config, ctrl.bindPath);
        if (isParamScalar(boundVal)) {
          resolved[ctrl.key] = boundVal;
        }
      }
    }
  }

  if (explicit) {
    for (const [key, value] of Object.entries(explicit)) {
      if (key.length === 0 || FORBIDDEN_PATH_SEGMENTS.has(key)) continue;
      if (isParamScalar(value)) {
        resolved[key] = value;
      }
    }
  }

  return resolved;
}

/**
 * 将文本中的 `{{key}}`（允许两侧可选空白如 `{{ key }}`）替换为参数值；
 * 仅替换 `params` 自有键，未知 `{{...}}` 原样保留，绝不破坏既有提示词变量。
 */
export function interpolateParamTemplates(
  text: string,
  params: Record<string, ParamScalar>,
): string {
  if (typeof text !== "string" || text.length === 0 || !text.includes("{{")) {
    return text;
  }
  return text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, rawKey: string) => {
    const key = rawKey.trim();
    if (!key || FORBIDDEN_PATH_SEGMENTS.has(key)) return match;
    if (!Object.prototype.hasOwnProperty.call(params, key)) return match;
    const value = params[key];
    if (value === undefined || value === null) return match;
    return String(value);
  });
}

/**
 * 将 `exposedControls` 与 `paramValues` 应用到节点瞬态执行配置：
 * - 无控件且无参数值时直接原样返回（零开销）；
 * - 否则深拷贝 `config`（绝不污染原配置与拓扑），依次执行：
 *   1. `bindPath` 写入（含普通点路径与 `chamber:<innerUid>:<fieldPath>`，屏蔽原型污染路径）；
 *   2. 对关键字符串字段执行 `{{key}}` 模板插值；
 *   3. 回写解析后的 `paramValues` 供脚本/室执行器消费。
 */
export function applyExposedParamsToConfig(
  config: NodeConfig,
  opts?: { skipTemplateKeys?: ReadonlySet<string> },
): NodeConfig {
  const hasControls = Array.isArray(config.exposedControls) && config.exposedControls.length > 0;
  const hasParamValues =
    isPlainRecord(config.paramValues) && Object.keys(config.paramValues).length > 0;
  if (!hasControls && !hasParamValues) {
    return config;
  }

  const cloned = structuredClone(config);
  const resolvedParams = resolveEffectiveParamValues(cloned);
  const templateParams: Record<string, ParamScalar> = {};
  for (const [k, v] of Object.entries(resolvedParams)) {
    if (opts?.skipTemplateKeys?.has(k)) continue;
    templateParams[k] = v;
  }

  // 1) 应用 bindPath 字段绑定
  if (Array.isArray(cloned.exposedControls)) {
    const clonedRecord = cloned as unknown as Record<string, unknown>;
    for (const ctrl of cloned.exposedControls) {
      if (!ctrl || typeof ctrl.key !== "string" || !ctrl.key) continue;
      if (FORBIDDEN_PATH_SEGMENTS.has(ctrl.key)) continue;
      if (typeof ctrl.bindPath !== "string" || ctrl.bindPath.trim().length === 0) continue;
      if (!Object.prototype.hasOwnProperty.call(resolvedParams, ctrl.key)) continue;

      const value = resolvedParams[ctrl.key]!;
      const bindPath = ctrl.bindPath.trim();
      if (bindPath.startsWith("chamber:")) {
        applyChamberBindPath(cloned.subgraph?.inlineGraph, bindPath, ctrl.key, value);
      } else {
        setBySafePath(clonedRecord, bindPath, value);
      }
    }
  }

  // 2) 对关键文本字段执行 {{key}} 模板插值（已接参数槽位的键留到运行时由入边实时替换）
  if (Object.keys(templateParams).length > 0) {
    if (typeof cloned.persona === "string") {
      cloned.persona = interpolateParamTemplates(cloned.persona, templateParams);
    }
    if (cloned.mediaGen) {
      if (typeof cloned.mediaGen.prompt === "string") {
        cloned.mediaGen.prompt = interpolateParamTemplates(cloned.mediaGen.prompt, templateParams);
      }
      if (typeof cloned.mediaGen.negativePrompt === "string") {
        cloned.mediaGen.negativePrompt = interpolateParamTemplates(
          cloned.mediaGen.negativePrompt,
          templateParams,
        );
      }
    }
    if (cloned.source) {
      if (typeof cloned.source.defaultContent === "string") {
        cloned.source.defaultContent = interpolateParamTemplates(
          cloned.source.defaultContent,
          templateParams,
        );
      }
      const sourceRecord = cloned.source as unknown as Record<string, unknown>;
      if (typeof sourceRecord.prompt === "string") {
        sourceRecord.prompt = interpolateParamTemplates(sourceRecord.prompt, templateParams);
      }
    }
    if (cloned.script) {
      if (typeof cloned.script.code === "string") {
        cloned.script.code = interpolateParamTemplates(cloned.script.code, templateParams);
      }
      if (typeof cloned.script.command === "string") {
        cloned.script.command = interpolateParamTemplates(cloned.script.command, templateParams);
      }
    }
    if (cloned.gate && typeof cloned.gate.promptTemplate === "string") {
      cloned.gate.promptTemplate = interpolateParamTemplates(
        cloned.gate.promptTemplate,
        templateParams,
      );
    }
    if (cloned.verifier?.quotaLoop && typeof cloned.verifier.quotaLoop.refillPrompt === "string") {
      cloned.verifier.quotaLoop.refillPrompt = interpolateParamTemplates(
        cloned.verifier.quotaLoop.refillPrompt,
        templateParams,
      );
    }
  }

  // 3) 注入解析后的 paramValues 供执行器读取
  cloned.paramValues = { ...resolvedParams };

  return cloned;
}
