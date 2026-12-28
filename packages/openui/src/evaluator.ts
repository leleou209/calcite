/**
 * @calcite/openui —— 安全求值器（AST → 已解析渲染树）。
 *
 * 铁律：
 * - 零 eval / 零动态函数 / 严格拒绝 __proto__ / constructor / prototype 路径穿越；
 * - 节点总数上限 256、树深度上限 24、环引用即时拦截；
 * - `$data.*` 只读读取系统注入的 `dataBindings`，模型不可篡改事实；
 * - `$state.*` 读取当前会话交互态（或回放冻结的 `interactionState`）；
 * - 流式模式下，尚未到达的子变量引用渲染为 `Pending` 占位节点而非报错。
 */
import { isKnownOpenUiComponent, OPENUI_COMPONENT_SPECS } from "./catalog.ts";
import { parseOpenUi } from "./parser.ts";
import type {
  CalciteUiArtifact,
  UiDiagnostic,
  UiEvalResult,
  UiExpr,
  UiParseResult,
  UiResolvedNode,
} from "./types.ts";

export const OPENUI_MAX_DEPTH = 24;
export const OPENUI_MAX_NODES = 256;
export const OPENUI_MAX_EVALUATIONS = 4096;

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isResolvedNode(value: unknown): value is UiResolvedNode {
  return (
    isPlainRecord(value) &&
    typeof value.id === "string" &&
    typeof value.component === "string" &&
    isPlainRecord(value.props) &&
    Array.isArray(value.children)
  );
}

/** 安全读取嵌套路径（拦截原型链属性访问）。 */
export function resolveBindingPath(
  rootObj: Record<string, unknown> | undefined,
  path: readonly (string | number)[],
  diagnostics?: UiDiagnostic[],
): unknown {
  if (!rootObj) return undefined;
  let cur: unknown = rootObj;
  for (const seg of path) {
    if (typeof seg === "string" && FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      diagnostics?.push({
        severity: "error",
        code: "FORBIDDEN_PATH",
        message: `Forbidden property access '${seg}' in binding expression`,
      });
      return undefined;
    }
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      if (typeof seg === "number" && Number.isInteger(seg) && seg >= 0 && seg < cur.length) {
        cur = cur[seg];
      } else {
        return undefined;
      }
    } else if (typeof cur === "object") {
      if (!Object.prototype.hasOwnProperty.call(cur, String(seg))) return undefined;
      cur = (cur as Record<string, unknown>)[String(seg)];
    } else {
      return undefined;
    }
  }
  return cur;
}

export interface EvaluateOpenUiOptions {
  dataBindings?: Record<string, unknown>;
  state?: Record<string, unknown>;
  streaming?: boolean;
  /** 总求值步数上限（默认 OPENUI_MAX_EVALUATIONS = 4096），阻断 DAG 指数级展开 DoS。 */
  maxEvaluations?: number;
}

/**
 * 将已解析的 OpenUI AST 求值为可直接渲染的 `UiResolvedNode` 树。
 */
export function evaluateOpenUiAst(
  parsed: UiParseResult,
  options?: EvaluateOpenUiOptions,
): UiEvalResult {
  const diagnostics: UiDiagnostic[] = [...parsed.diagnostics];
  const streaming = Boolean(options?.streaming || parsed.streaming);
  if (!parsed.rootName || parsed.statements.length === 0) {
    return { root: null, streaming, diagnostics, nodeCount: 0 };
  }

  const env = new Map<string, UiExpr>();
  for (const stmt of parsed.statements) {
    env.set(stmt.name, stmt.expr);
  }

  const maxEvaluations =
    typeof options?.maxEvaluations === "number" &&
    Number.isFinite(options.maxEvaluations) &&
    options.maxEvaluations > 0
      ? Math.floor(options.maxEvaluations)
      : OPENUI_MAX_EVALUATIONS;
  let evalCount = 0;
  let evalLimitReported = false;
  let nodeCount = 0;
  let idSeq = 0;

  const nextId = (prefix: string): string => {
    idSeq += 1;
    return `${prefix}_${idSeq}`;
  };

  const evalValue = (expr: UiExpr, depth: number, stack: Set<string>): unknown => {
    evalCount += 1;
    if (evalCount > maxEvaluations) {
      if (!evalLimitReported) {
        evalLimitReported = true;
        diagnostics.push({
          severity: "error",
          code: "SIZE_LIMIT",
          message: `OpenUI evaluation exceeded max evaluations (${maxEvaluations})`,
        });
      }
      return null;
    }

    if (depth > OPENUI_MAX_DEPTH) {
      diagnostics.push({
        severity: "error",
        code: "DEPTH_LIMIT",
        message: `OpenUI tree exceeded max depth (${OPENUI_MAX_DEPTH})`,
      });
      return null;
    }

    switch (expr.kind) {
      case "literal":
        return expr.value;

      case "array": {
        const items: unknown[] = [];
        for (const item of expr.items) {
          if (evalLimitReported) break;
          items.push(evalValue(item, depth + 1, stack));
        }
        return items;
      }

      case "object": {
        const obj: Record<string, unknown> = {};
        for (const entry of expr.entries) {
          if (evalLimitReported) break;
          if (FORBIDDEN_PATH_SEGMENTS.has(entry.key)) {
            diagnostics.push({
              severity: "error",
              code: "FORBIDDEN_PATH",
              message: `Forbidden object key '${entry.key}'`,
            });
            continue;
          }
          obj[entry.key] = evalValue(entry.value, depth + 1, stack);
        }
        return obj;
      }

      case "binding": {
        const source = expr.root === "data" ? options?.dataBindings : options?.state;
        return resolveBindingPath(source, expr.path, diagnostics);
      }

      case "ref": {
        if (stack.has(expr.name)) {
          diagnostics.push({
            severity: "error",
            code: "CYCLE_DETECTED",
            message: `Cyclic reference detected for '${expr.name}'`,
          });
          return null;
        }
        const target = env.get(expr.name);
        if (!target) {
          if (streaming) {
            nodeCount += 1;
            return {
              id: nextId("pending"),
              component: "Pending",
              props: { refName: expr.name },
              children: [],
            } satisfies UiResolvedNode;
          }
          diagnostics.push({
            severity: "warning",
            code: "UNRESOLVED_REF",
            message: `Unresolved identifier '${expr.name}'`,
          });
          return null;
        }
        const nextStack = new Set(stack);
        nextStack.add(expr.name);
        return evalValue(target, depth + 1, nextStack);
      }

      case "call": {
        if (nodeCount >= OPENUI_MAX_NODES) {
          diagnostics.push({
            severity: "error",
            code: "NODE_LIMIT",
            message: `OpenUI tree exceeded max node count (${OPENUI_MAX_NODES})`,
            line: expr.line,
          });
          return null;
        }
        nodeCount += 1;

        const evaluatedArgs: unknown[] = [];
        for (const arg of expr.args) {
          if (evalLimitReported) break;
          evaluatedArgs.push(evalValue(arg, depth + 1, stack));
        }
        if (evalLimitReported) return null;
        if (!isKnownOpenUiComponent(expr.name)) {
          diagnostics.push({
            severity: "warning",
            code: "UNKNOWN_COMPONENT",
            message: `Component '${expr.name}' is not in the Calcite OpenUI whitelist`,
            line: expr.line,
          });
          return {
            id: nextId("unknown"),
            component: "Unknown",
            rawComponent: expr.name,
            props: { args: evaluatedArgs },
            children: [],
          } satisfies UiResolvedNode;
        }

        const spec = OPENUI_COMPONENT_SPECS[expr.name];
        const props: Record<string, unknown> = {};
        const children: UiResolvedNode[] = [];

        // 将位置参数映射到具名属性，支持最后一个纯对象作为 options 合并
        for (let idx = 0; idx < evaluatedArgs.length; idx += 1) {
          const val = evaluatedArgs[idx];
          const posKey = spec.positional[idx];
          if (posKey === "options" && isPlainRecord(val)) {
            Object.assign(props, val);
          } else if (posKey) {
            // 若调用省略了中间可选参数直接传 options 对象（且非 children / array 槽）
            if (
              idx === evaluatedArgs.length - 1 &&
              posKey !== "children" &&
              isPlainRecord(val) &&
              !isResolvedNode(val) &&
              spec.positional.includes("options") &&
              spec.positional[idx + 1] === "options"
            ) {
              Object.assign(props, val);
            } else {
              props[posKey] = val;
            }
          } else if (isPlainRecord(val) && !isResolvedNode(val)) {
            Object.assign(props, val);
          }
        }

        // 抽取子节点
        if (spec.childrenProp) {
          const rawChildren = props[spec.childrenProp];
          delete props[spec.childrenProp];
          const flat = Array.isArray(rawChildren) ? rawChildren : rawChildren !== undefined ? [rawChildren] : [];
          for (const item of flat) {
            if (isResolvedNode(item)) {
              children.push(item);
            } else if (typeof item === "string" || typeof item === "number") {
              children.push({
                id: nextId("md"),
                component: "Markdown",
                props: { content: String(item), compact: true },
                children: [],
              });
            }
          }
        }

        return {
          id: nextId(expr.name.toLowerCase()),
          component: expr.name,
          props,
          children,
        } satisfies UiResolvedNode;
      }
    }
  };

  const rootExpr = env.get(parsed.rootName);
  if (!rootExpr) {
    return { root: null, streaming, diagnostics, nodeCount: 0 };
  }

  const rawRoot = evalValue(rootExpr, 0, new Set([parsed.rootName]));
  const root: UiResolvedNode | null = isResolvedNode(rawRoot)
    ? rawRoot
    : rawRoot !== null && rawRoot !== undefined
      ? {
          id: nextId("md"),
          component: "Markdown",
          props: { content: String(rawRoot) },
          children: [],
        }
      : null;

  return { root, streaming, diagnostics, nodeCount };
}

/** 一步完成 DSL 解析 + 求值。 */
export function evaluateOpenUi(
  source: string,
  options?: EvaluateOpenUiOptions,
): UiEvalResult {
  const parsed = parseOpenUi(source, { streaming: options?.streaming });
  return evaluateOpenUiAst(parsed, options);
}

/** 对完整 `CalciteUiArtifact` 求值（支持外部覆盖实时交互态或默认使用快照 `interactionState`）。 */
export function evaluateUiArtifact(
  artifact: CalciteUiArtifact,
  runtimeState?: Record<string, unknown>,
  options?: { streaming?: boolean },
): UiEvalResult {
  return evaluateOpenUi(artifact.dsl, {
    dataBindings: artifact.dataBindings,
    state: runtimeState ?? artifact.interactionState ?? {},
    streaming: options?.streaming,
  });
}

/** 生成用于搜索/降级的纯文本摘要。 */
export function summarizeUiArtifact(artifact: CalciteUiArtifact): string {
  if (artifact.summaryText && artifact.summaryText.trim().length > 0) {
    return artifact.summaryText.trim();
  }
  const title = artifact.meta?.title?.trim();
  const evalRes = evaluateUiArtifact(artifact);
  const parts: string[] = [];
  if (title) parts.push(title);

  const walk = (node: UiResolvedNode): void => {
    if (typeof node.props.title === "string" && node.props.title.trim()) {
      parts.push(node.props.title.trim());
    }
    if (typeof node.props.label === "string" && node.props.value !== undefined) {
      parts.push(`${node.props.label}: ${String(node.props.value)}`);
    }
    for (const child of node.children) walk(child);
  };
  if (evalRes.root) walk(evalRes.root);

  const deduped = [...new Set(parts)].slice(0, 8);
  return deduped.length > 0 ? deduped.join(" · ") : "Interactive OpenUI view";
}
