/**
 * @calcite/node-agent —— 内置浏览器控制工具集（browser_*）。
 *
 * - 通过 Electron 内嵌 BrowserBridge 驱动实时 WebView 浏览器；
 * - 强制域名白名单/黑名单校验（`isDomainAllowed`）；
 * - 敏感操作（支付/下单/转账/删除账号）内置人工护栏，提示 Agent 先调用 `ask_human`；
 * - 截屏自动落盘至 `<workspaceDir>/.calcite/browser-shots/shot-<ts>.png` 并通过 `onAttachment` 透传给下游节点；
 * - 所有工具的 `description` 严格经 `resolveEffectiveToolAiPrompt` 解析（绝不注入人类注释）。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  resolveEffectiveToolAiPrompt,
  type BrowserBridge,
  type BrowserInteractiveElement,
  type BrowserNodeConfig,
  type MediaAttachment,
  type ToolMetadataOverride,
} from "@calcite/contract";

const SENSITIVE_ACTION_RE = /(?:pay|checkout|purchase|delete\s*account|transfer|支付|付款|下单|删除账号)/i;

function normalizeDomainPattern(raw: string): string {
  let s = raw.trim().toLowerCase();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) {
    try {
      s = new URL(s).hostname.toLowerCase();
    } catch {
      /* fallback below */
    }
  }
  s = s.replace(/\/.*$/, "").replace(/:\d+$/, "").replace(/^\*\./, "").replace(/^\.+|\.+$/g, "");
  return s;
}

function hostMatchesDomain(host: string, pattern: string): boolean {
  const clean = normalizeDomainPattern(pattern);
  if (!clean) return false;
  return host === clean || host.endsWith(`.${clean}`);
}

/**
 * 校验目标 URL 是否满足协议（仅 http/https）与节点域名白名单/黑名单策略。
 */
export function isDomainAllowed(
  rawUrl: string,
  cfg?: BrowserNodeConfig,
): { allowed: boolean; reason?: string } {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) {
    return { allowed: false, reason: "Empty URL is not allowed." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allowed: false, reason: `Invalid URL: ${trimmed}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      allowed: false,
      reason: `Disallowed protocol "${parsed.protocol}". Only http:// and https:// URLs are permitted.`,
    };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) {
    return { allowed: false, reason: "URL has no hostname." };
  }

  const blocked = (cfg?.blockedDomains ?? []).map((d) => d.trim()).filter(Boolean);
  for (const rule of blocked) {
    if (hostMatchesDomain(host, rule)) {
      return {
        allowed: false,
        reason: `Domain "${host}" is blocked by blockedDomains rule "${rule}".`,
      };
    }
  }

  const allowed = (cfg?.allowedDomains ?? []).map((d) => d.trim()).filter(Boolean);
  if (allowed.length > 0) {
    const matched = allowed.some((rule) => hostMatchesDomain(host, rule));
    if (!matched) {
      return {
        allowed: false,
        reason: `Domain "${host}" is not in allowedDomains (${allowed.join(", ")}).`,
      };
    }
  }

  return { allowed: true };
}

export interface IsolatedBrowserBridgeScope {
  runId?: string;
  nodeUid?: string;
  sessionKey: string;
}

export type IsolatedBrowserBridge = BrowserBridge & {
  dispose?: () => Promise<void> | void;
};

/**
 * 可选隔离浏览器桥工厂契约（与 `environment/browser-context-provider.ts` 的类导出零冲突）。
 * 若提供 `createIsolatedBrowserBridge`，并发运行可为每个 `sessionKey` 请求独立隔离上下文。
 */
export interface IsolatedBrowserBridgeProvider {
  createIsolatedBrowserBridge?(
    scope: IsolatedBrowserBridgeScope,
  ): Promise<IsolatedBrowserBridge> | IsolatedBrowserBridge;
}

export interface BrowserToolsContext {
  bridge?: BrowserBridge;
  /** 可选：支持按运行/节点/会话键按需创建隔离浏览器桥。 */
  contextProvider?: IsolatedBrowserBridgeProvider;
  /** 与 `contextProvider.createIsolatedBrowserBridge` 配合使用的隔离作用域。 */
  isolatedScope?: IsolatedBrowserBridgeScope;
  config?: BrowserNodeConfig;
  workspaceDir: string;
  allowedToolIds: readonly string[];
  globalToolOverrides?: Record<string, ToolMetadataOverride>;
  nodeToolOverrides?: Record<string, string>;
  onAttachment?: (att: MediaAttachment) => void;
}

function jsonTextResult(payload: Record<string, unknown>, details?: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    details: details ?? payload,
  };
}

function missingBridgeError(toolId: string) {
  return jsonTextResult({
    ok: false,
    error: "browser_bridge_unavailable",
    tool: toolId,
    message:
      "Embedded browser panel is not attached. Run inside Calcite Desktop and open the built-in Browser Panel to use browser_* tools.",
  });
}

function saveBrowserShot(
  workspaceDir: string,
  base64: string,
  meta: { width?: number; height?: number },
  onAttachment?: (att: MediaAttachment) => void,
): MediaAttachment {
  const dir = join(workspaceDir, ".calcite", "browser-shots");
  mkdirSync(dir, { recursive: true });
  const ts = Date.now();
  let fileName = `shot-${ts}.png`;
  let absPath = join(dir, fileName);
  let seq = 1;
  while (existsSync(absPath)) {
    fileName = `shot-${ts}-${seq++}.png`;
    absPath = join(dir, fileName);
  }
  const buf = Buffer.from(base64, "base64");
  writeFileSync(absPath, buf);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const relUri = `.calcite/browser-shots/${fileName}`;
  const att: MediaAttachment = {
    id: `browser-shot-${ts}-${sha256.slice(0, 8)}`,
    kind: "image",
    uri: relUri,
    mimeType: "image/png",
    name: fileName,
    sha256,
    sizeBytes: buf.length,
    ...(meta.width !== undefined ? { width: meta.width } : {}),
    ...(meta.height !== undefined ? { height: meta.height } : {}),
  };
  onAttachment?.(att);
  return att;
}

/**
 * 构建节点授权的 `browser_*` 工具定义集合。
 */
export function buildBrowserTools(ctx: BrowserToolsContext): ToolDefinition[] {
  const wanted = new Set(ctx.allowedToolIds);
  const tools: ToolDefinition[] = [];
  const lastElements = new Map<number, BrowserInteractiveElement>();
  let isolatedBridgePromise: Promise<BrowserBridge | undefined> | null = null;

  const getBridge = async (): Promise<BrowserBridge | undefined> => {
    if (ctx.contextProvider?.createIsolatedBrowserBridge && ctx.isolatedScope) {
      if (!isolatedBridgePromise) {
        isolatedBridgePromise = Promise.resolve(
          ctx.contextProvider.createIsolatedBrowserBridge(ctx.isolatedScope),
        ).catch(() => ctx.bridge);
      }
      return isolatedBridgePromise;
    }
    return ctx.bridge;
  };

  const promptFor = (toolId: string, fallback: string): string =>
    resolveEffectiveToolAiPrompt({
      toolKey: toolId,
      defaultPrompt: fallback,
      globalOverrides: ctx.globalToolOverrides,
      nodeOverrides: ctx.nodeToolOverrides,
    });

  const checkSensitiveGuardrail = (params: {
    ref?: number;
    selector?: string;
    text?: string;
  }): { blocked: boolean; matched?: string } => {
    if (ctx.config?.requireHumanOnSensitive === false) return { blocked: false };
    const probes: string[] = [];
    if (params.text) probes.push(params.text);
    if (params.selector) probes.push(params.selector);
    if (params.ref !== undefined) {
      const el = lastElements.get(params.ref);
      if (el) {
        if (el.text) probes.push(el.text);
        if (el.placeholder) probes.push(el.placeholder);
        if (el.href) probes.push(el.href);
        if (el.role) probes.push(el.role);
      }
    }
    for (const probe of probes) {
      const match = probe.match(SENSITIVE_ACTION_RE);
      if (match) {
        return { blocked: true, matched: match[0] };
      }
    }
    return { blocked: false };
  };

  const maybeAutoScreenshot = async (): Promise<string | undefined> => {
    const bridge = await getBridge();
    if (!ctx.config?.autoScreenshot || !bridge) return undefined;
    try {
      const shot = await bridge.screenshot();
      if (shot?.base64) {
        const att = saveBrowserShot(ctx.workspaceDir, shot.base64, shot, ctx.onAttachment);
        return att.uri;
      }
    } catch {
      /* 最佳努力留痕 */
    }
    return undefined;
  };

  if (wanted.has("browser_navigate")) {
    tools.push(
      defineTool({
        name: "browser_navigate",
        label: "browser_navigate",
        description: promptFor(
          "browser_navigate",
          "Navigate the embedded browser to an http/https URL and wait for page load.",
        ),
        parameters: Type.Object({
          url: Type.String({ description: "Target http:// or https:// URL" }),
          waitUntil: Type.Optional(
            Type.Union([Type.Literal("load"), Type.Literal("domcontentloaded")], {
              description: "Wait condition (default: load)",
            }),
          ),
          timeoutMs: Type.Optional(Type.Number({ description: "Navigation timeout in milliseconds" })),
        }),
        async execute(_id, params) {
          const bridge = await getBridge();
          if (!bridge) return missingBridgeError("browser_navigate");
          const check = isDomainAllowed(params.url, ctx.config);
          if (!check.allowed) {
            return jsonTextResult({
              ok: false,
              error: "domain_not_allowed",
              url: params.url,
              reason: check.reason,
            });
          }
          await bridge.ensureOpen?.({ url: params.url });
          const res = await bridge.navigate(params.url, {
            ...(params.waitUntil ? { waitUntil: params.waitUntil } : {}),
            ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
          });
          const screenshotUri = res.ok ? await maybeAutoScreenshot() : undefined;
          return jsonTextResult({
            ...res,
            ...(screenshotUri ? { screenshotUri } : {}),
          });
        },
      }),
    );
  }

  if (wanted.has("browser_snapshot")) {
    tools.push(
      defineTool({
        name: "browser_snapshot",
        label: "browser_snapshot",
        description: promptFor(
          "browser_snapshot",
          "Capture clean page text (Markdown) and numbered interactive elements [ref] from the embedded browser.",
        ),
        parameters: Type.Object({
          maxChars: Type.Optional(Type.Number({ description: "Max markdown characters to return" })),
          maxElements: Type.Optional(Type.Number({ description: "Max interactive elements to list" })),
        }),
        async execute(_id, params) {
          const bridge = await getBridge();
          if (!bridge) return missingBridgeError("browser_snapshot");
          const snap = await bridge.snapshot({
            ...(params.maxChars !== undefined ? { maxChars: params.maxChars } : {}),
            ...(params.maxElements !== undefined ? { maxElements: params.maxElements } : {}),
          });
          lastElements.clear();
          for (const el of snap.elements ?? []) {
            lastElements.set(el.ref, el);
          }
          const elemLines = (snap.elements ?? []).map((el) => {
            const parts = [`[${el.ref}] <${el.tag}>`];
            if (el.role) parts.push(`role=${el.role}`);
            if (el.type) parts.push(`type=${el.type}`);
            if (el.text) parts.push(`"${el.text}"`);
            if (el.placeholder) parts.push(`placeholder="${el.placeholder}"`);
            if (el.href) parts.push(`href=${el.href}`);
            if (el.disabled) parts.push("(disabled)");
            return parts.join(" ");
          });
          const formatted = [
            `# ${snap.title || snap.url}`,
            `URL: ${snap.url}`,
            "",
            "## Interactive Elements",
            elemLines.length > 0 ? elemLines.join("\n") : "(none)",
            "",
            "## Page Content",
            snap.markdown,
          ].join("\n");
          return {
            content: [{ type: "text", text: formatted }],
            details: {
              url: snap.url,
              title: snap.title,
              elementCount: snap.elements?.length ?? 0,
              linkCount: snap.links?.length ?? 0,
            },
          };
        },
      }),
    );
  }

  if (wanted.has("browser_screenshot")) {
    tools.push(
      defineTool({
        name: "browser_screenshot",
        label: "browser_screenshot",
        description: promptFor(
          "browser_screenshot",
          "Capture a PNG screenshot of the current embedded browser view and attach it as an image artifact.",
        ),
        parameters: Type.Object({
          fullPage: Type.Optional(Type.Boolean({ description: "Capture full scrollable page if supported" })),
        }),
        async execute(_id, params) {
          const bridge = await getBridge();
          if (!bridge) return missingBridgeError("browser_screenshot");
          const shot = await bridge.screenshot({
            ...(params.fullPage !== undefined ? { fullPage: params.fullPage } : {}),
          });
          if (!shot?.base64) {
            return jsonTextResult({ ok: false, error: "empty_screenshot", message: "Browser returned empty screenshot." });
          }
          const att = saveBrowserShot(ctx.workspaceDir, shot.base64, shot, ctx.onAttachment);
          return jsonTextResult({
            ok: true,
            uri: att.uri,
            name: att.name,
            sizeBytes: att.sizeBytes,
            url: shot.url,
            title: shot.title,
            ...(shot.width !== undefined ? { width: shot.width } : {}),
            ...(shot.height !== undefined ? { height: shot.height } : {}),
          });
        },
      }),
    );
  }

  if (wanted.has("browser_click")) {
    tools.push(
      defineTool({
        name: "browser_click",
        label: "browser_click",
        description: promptFor(
          "browser_click",
          "Click an element in the embedded browser using snapshot ref (preferred), CSS selector, or visible text.",
        ),
        parameters: Type.Object({
          ref: Type.Optional(Type.Number({ description: "Element ref number from browser_snapshot" })),
          selector: Type.Optional(Type.String({ description: "CSS selector" })),
          text: Type.Optional(Type.String({ description: "Visible text of the target element" })),
        }),
        async execute(_id, params) {
          const bridge = await getBridge();
          if (!bridge) return missingBridgeError("browser_click");
          const guardrail = checkSensitiveGuardrail(params);
          if (guardrail.blocked) {
            return jsonTextResult({
              ok: false,
              guardrail: "sensitive_action_confirmation_required",
              matched: guardrail.matched,
              message:
                `Sensitive action detected ("${guardrail.matched}"). You MUST call ask_human to request explicit human confirmation (or let the user take over in the embedded Browser Panel) before proceeding.`,
            });
          }
          const res = await bridge.click({
            ...(params.ref !== undefined ? { ref: params.ref } : {}),
            ...(params.selector !== undefined ? { selector: params.selector } : {}),
            ...(params.text !== undefined ? { text: params.text } : {}),
          });
          const screenshotUri = res.ok ? await maybeAutoScreenshot() : undefined;
          return jsonTextResult({ ...res, ...(screenshotUri ? { screenshotUri } : {}) });
        },
      }),
    );
  }

  if (wanted.has("browser_type")) {
    tools.push(
      defineTool({
        name: "browser_type",
        label: "browser_type",
        description: promptFor(
          "browser_type",
          "Type text into a form input/textarea in the embedded browser by ref or selector.",
        ),
        parameters: Type.Object({
          ref: Type.Optional(Type.Number({ description: "Element ref number from browser_snapshot" })),
          selector: Type.Optional(Type.String({ description: "CSS selector" })),
          text: Type.String({ description: "Text to enter" }),
          clear: Type.Optional(Type.Boolean({ description: "Clear existing value before typing" })),
          pressEnter: Type.Optional(Type.Boolean({ description: "Press Enter after typing" })),
        }),
        async execute(_id, params) {
          const bridge = await getBridge();
          if (!bridge) return missingBridgeError("browser_type");
          const guardrail = checkSensitiveGuardrail(params);
          if (guardrail.blocked) {
            return jsonTextResult({
              ok: false,
              guardrail: "sensitive_action_confirmation_required",
              matched: guardrail.matched,
              message:
                `Sensitive action detected ("${guardrail.matched}"). You MUST call ask_human to request explicit human confirmation before typing into or submitting sensitive forms.`,
            });
          }
          const res = await bridge.type({
            ...(params.ref !== undefined ? { ref: params.ref } : {}),
            ...(params.selector !== undefined ? { selector: params.selector } : {}),
            text: params.text,
            ...(params.clear !== undefined ? { clear: params.clear } : {}),
            ...(params.pressEnter !== undefined ? { pressEnter: params.pressEnter } : {}),
          });
          const screenshotUri = res.ok ? await maybeAutoScreenshot() : undefined;
          return jsonTextResult({ ...res, ...(screenshotUri ? { screenshotUri } : {}) });
        },
      }),
    );
  }

  if (wanted.has("browser_select")) {
    tools.push(
      defineTool({
        name: "browser_select",
        label: "browser_select",
        description: promptFor(
          "browser_select",
          "Select an option by value or visible label in a <select> element by ref or selector.",
        ),
        parameters: Type.Object({
          ref: Type.Optional(Type.Number({ description: "Element ref number from browser_snapshot" })),
          selector: Type.Optional(Type.String({ description: "CSS selector" })),
          value: Type.String({ description: "Option value or label to select" }),
        }),
        async execute(_id, params) {
          const bridge = await getBridge();
          if (!bridge) return missingBridgeError("browser_select");
          const res = await bridge.select({
            ...(params.ref !== undefined ? { ref: params.ref } : {}),
            ...(params.selector !== undefined ? { selector: params.selector } : {}),
            value: params.value,
          });
          const screenshotUri = res.ok ? await maybeAutoScreenshot() : undefined;
          return jsonTextResult({ ...res, ...(screenshotUri ? { screenshotUri } : {}) });
        },
      }),
    );
  }

  if (wanted.has("browser_scroll")) {
    tools.push(
      defineTool({
        name: "browser_scroll",
        label: "browser_scroll",
        description: promptFor(
          "browser_scroll",
          "Scroll the embedded browser page (up/down/top/bottom) and optionally a specific element ref.",
        ),
        parameters: Type.Object({
          direction: Type.Optional(
            Type.Union([
              Type.Literal("up"),
              Type.Literal("down"),
              Type.Literal("top"),
              Type.Literal("bottom"),
            ]),
          ),
          amount: Type.Optional(Type.Number({ description: "Scroll distance in pixels" })),
          ref: Type.Optional(Type.Number({ description: "Optional scrollable element ref" })),
        }),
        async execute(_id, params) {
          const bridge = await getBridge();
          if (!bridge) return missingBridgeError("browser_scroll");
          const res = await bridge.scroll({
            ...(params.direction ? { direction: params.direction } : {}),
            ...(params.amount !== undefined ? { amount: params.amount } : {}),
            ...(params.ref !== undefined ? { ref: params.ref } : {}),
          });
          const screenshotUri = res.ok ? await maybeAutoScreenshot() : undefined;
          return jsonTextResult({ ...res, ...(screenshotUri ? { screenshotUri } : {}) });
        },
      }),
    );
  }

  if (wanted.has("browser_wait")) {
    tools.push(
      defineTool({
        name: "browser_wait",
        label: "browser_wait",
        description: promptFor(
          "browser_wait",
          "Wait for a CSS selector, text substring, or bounded milliseconds in the embedded browser.",
        ),
        parameters: Type.Object({
          ms: Type.Optional(Type.Number({ description: "Milliseconds to wait (max 30000)" })),
          selector: Type.Optional(Type.String({ description: "CSS selector to wait for" })),
          text: Type.Optional(Type.String({ description: "Visible text substring to wait for" })),
          timeoutMs: Type.Optional(Type.Number({ description: "Max timeout in milliseconds" })),
        }),
        async execute(_id, params) {
          const bridge = await getBridge();
          if (!bridge) return missingBridgeError("browser_wait");
          const boundedMs =
            params.ms !== undefined ? Math.min(30_000, Math.max(0, Math.floor(params.ms))) : undefined;
          const res = await bridge.wait({
            ...(boundedMs !== undefined ? { ms: boundedMs } : {}),
            ...(params.selector !== undefined ? { selector: params.selector } : {}),
            ...(params.text !== undefined ? { text: params.text } : {}),
            ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
          });
          return jsonTextResult({ ...res });
        },
      }),
    );
  }

  if (wanted.has("browser_eval")) {
    tools.push(
      defineTool({
        name: "browser_eval",
        label: "browser_eval",
        description: promptFor(
          "browser_eval",
          "Evaluate a concise JavaScript expression in the embedded browser page and return JSON-serializable data.",
        ),
        parameters: Type.Object({
          script: Type.String({ description: "JavaScript expression to evaluate in page context" }),
        }),
        async execute(_id, params) {
          const bridge = await getBridge();
          if (!bridge) return missingBridgeError("browser_eval");
          const res = await bridge.evaluate(params.script);
          return jsonTextResult({ ...res });
        },
      }),
    );
  }

  return tools;
}
