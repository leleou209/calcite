/**
 * Route B Stage 1 · CalciteHostBridge — VS Code / Code-OSS Deep-Fusion Webview Bridge.
 *
 * Strictly inert (100% no-op) when running in standalone browser or Electron desktop mode.
 * Detects `window.__CALCITE_IDE_HOST__` OR URL params `?ideHost=vscode&embedMode=...`.
 */
import { useSyncExternalStore } from "react";

export type IdeHostKind = "vscode";
export type IdeEmbedMode = "canvas" | "assistant" | "missions" | "full";
export type IdeFusionMode = "canvas" | "split" | "missions" | "code";

export interface IdeEditorDiagnostic {
  message: string;
  severity?: string;
  line?: number;
}

export interface IdeEditorContext {
  filePath?: string;
  languageId?: string;
  selectionText?: string;
  selectionRange?: { startLine: number; endLine: number };
  startLine?: number;
  endLine?: number;
  diagnostics?: IdeEditorDiagnostic[];
}

export interface IdeHostConfig {
  kind: IdeHostKind;
  embedMode: IdeEmbedMode;
  graphId?: string;
  daemonUrl?: string;
  token?: string;
  capabilities: readonly string[];
}

export interface IdeOpenFilePayload {
  path: string;
  line?: number;
  column?: number;
  preview?: boolean;
}

export interface IdeOpenDiffPayload {
  leftPath?: string;
  rightPath?: string;
  leftContent?: string;
  rightContent?: string;
  title: string;
  orderId?: string;
  runId?: string;
}

export interface IdeDiagnosticSyncItem {
  nodeUid?: string;
  code: string;
  severity: "error" | "warn" | "info";
  message: string;
  filePath?: string;
  line?: number;
}

export interface IdeStatusSyncPayload {
  modelLabel?: string;
  readinessOk?: boolean;
  blockingCount?: number;
  activeWorkers?: number;
  maxWorkers?: number;
  runStatus?: string | null;
}

export type IdeHostOutgoingMessage =
  | { type: "calcite:ide:ready"; embedMode: IdeEmbedMode; graphId?: string }
  | ({ type: "calcite:ide:open_file" } & IdeOpenFilePayload)
  | ({ type: "calcite:ide:open_diff" } & IdeOpenDiffPayload)
  | { type: "calcite:ide:switch_mode"; mode: IdeFusionMode }
  | { type: "calcite:ide:diagnostics_sync"; graphId: string; issues: IdeDiagnosticSyncItem[] }
  | ({ type: "calcite:ide:status_sync" } & IdeStatusSyncPayload)
  | { type: "calcite:ide:request_editor_context" };

export type IdeHostIncomingMessage =
  | ({ type: "calcite:host:editor_context" } & IdeEditorContext)
  | {
      type: "calcite:host:add_file_node";
      path: string;
      relativePath?: string;
      suggestedPrefabId?: string;
      contentExcerpt?: string;
    }
  | { type: "calcite:host:focus_node"; nodeUid: string; graphId?: string }
  | { type: "calcite:host:open_graph"; graphId: string }
  | {
      type: "calcite:host:send_to_assistant";
      prompt: string;
      contextRef?: { filePath?: string; selectionText?: string; startLine?: number; endLine?: number };
    }
  | { type: "calcite:host:theme_change"; scheme: "light" | "dark" };

interface VsCodeWebviewApi {
  postMessage(message: unknown): void;
}

interface IdeHostGlobalWindow {
  __CALCITE_IDE_HOST__?: Partial<IdeHostConfig>;
  acquireVsCodeApi?: () => VsCodeWebviewApi;
}

const VALID_EMBED_MODES = new Set<IdeEmbedMode>(["canvas", "assistant", "missions", "full"]);

function parseEmbedMode(raw: unknown): IdeEmbedMode {
  return typeof raw === "string" && VALID_EMBED_MODES.has(raw as IdeEmbedMode)
    ? (raw as IdeEmbedMode)
    : "full";
}

function readConfigFromEnvironment(): IdeHostConfig | null {
  if (typeof window === "undefined") return null;
  const g = window as unknown as IdeHostGlobalWindow;
  const injected = g.__CALCITE_IDE_HOST__;
  const params = new URLSearchParams(window.location.search ?? "");
  const queryHost = params.get("ideHost");

  if (injected?.kind === "vscode" || queryHost === "vscode") {
    const embedMode = parseEmbedMode(injected?.embedMode ?? params.get("embedMode"));
    const graphId = (injected?.graphId ?? params.get("graphId") ?? "").trim() || undefined;
    const daemonUrl = (injected?.daemonUrl ?? params.get("daemonUrl") ?? "").trim() || undefined;
    const token = (injected?.token ?? params.get("token") ?? "").trim() || undefined;
    const capabilities = Array.isArray(injected?.capabilities)
      ? injected.capabilities.filter((item): item is string => typeof item === "string")
      : ["openFile", "openDiff", "sendToCanvas", "activeEditorContext", "modeSwitch", "syncMcp"];
    return {
      kind: "vscode",
      embedMode,
      ...(graphId ? { graphId } : {}),
      ...(daemonUrl ? { daemonUrl } : {}),
      ...(token ? { token } : {}),
      capabilities,
    };
  }
  return null;
}

let cachedVsCodeApi: VsCodeWebviewApi | null | undefined;
let messageListenerInstalled = false;
let latestEditorContext: IdeEditorContext | null = null;
const messageListeners = new Set<(msg: IdeHostIncomingMessage) => void>();
const contextListeners = new Set<() => void>();

function acquireVsCodeOnce(): VsCodeWebviewApi | null {
  if (cachedVsCodeApi !== undefined) return cachedVsCodeApi;
  if (typeof window === "undefined") {
    cachedVsCodeApi = null;
    return null;
  }
  const g = window as unknown as IdeHostGlobalWindow;
  try {
    cachedVsCodeApi = typeof g.acquireVsCodeApi === "function" ? g.acquireVsCodeApi() : null;
  } catch (err) {
    void err;
    cachedVsCodeApi = null;
  }
  return cachedVsCodeApi;
}

function normalizeIncomingContext(raw: IdeEditorContext): IdeEditorContext {
  const startLine = raw.selectionRange?.startLine ?? raw.startLine;
  const endLine = raw.selectionRange?.endLine ?? raw.endLine;
  return {
    ...(raw.filePath ? { filePath: raw.filePath } : {}),
    ...(raw.languageId ? { languageId: raw.languageId } : {}),
    ...(raw.selectionText ? { selectionText: raw.selectionText } : {}),
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(startLine !== undefined && endLine !== undefined
      ? { selectionRange: { startLine, endLine } }
      : {}),
    ...(Array.isArray(raw.diagnostics) ? { diagnostics: raw.diagnostics } : {}),
  };
}

function handleWindowMessage(event: MessageEvent): void {
  const data = event.data as Record<string, unknown> | null | undefined;
  if (!data || typeof data !== "object" || typeof data.type !== "string") return;
  if (!data.type.startsWith("calcite:host:")) return;
  const msg = data as unknown as IdeHostIncomingMessage;

  if (msg.type === "calcite:host:editor_context") {
    latestEditorContext = msg.filePath ? normalizeIncomingContext(msg) : null;
    for (const listener of contextListeners) listener();
  } else if (msg.type === "calcite:host:send_to_assistant" && msg.contextRef?.filePath) {
    latestEditorContext = normalizeIncomingContext({
      filePath: msg.contextRef.filePath,
      selectionText: msg.contextRef.selectionText,
      startLine: msg.contextRef.startLine,
      endLine: msg.contextRef.endLine,
    });
    for (const listener of contextListeners) listener();
  }

  for (const listener of messageListeners) {
    listener(msg);
  }
}

function ensureMessageListener(): void {
  if (messageListenerInstalled || typeof window === "undefined") return;
  window.addEventListener("message", handleWindowMessage);
  messageListenerInstalled = true;
}

export function getIdeHostConfig(): IdeHostConfig | null {
  return readConfigFromEnvironment();
}

export function isIdeHostMode(): boolean {
  return getIdeHostConfig() !== null;
}

export function getIdeEmbedMode(): IdeEmbedMode {
  return getIdeHostConfig()?.embedMode ?? "full";
}

export function postIdeMessage(msg: IdeHostOutgoingMessage): boolean {
  if (!isIdeHostMode() || typeof window === "undefined") return false;
  const api = acquireVsCodeOnce();
  if (api) {
    api.postMessage(msg);
    return true;
  }
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(msg, "*");
      return true;
    }
    window.postMessage(msg, "*");
    return true;
  } catch (err) {
    void err;
    return false;
  }
}

export const ideNotifyReady = (payload: { embedMode: IdeEmbedMode; graphId?: string | null }): boolean =>
  postIdeMessage({
    type: "calcite:ide:ready",
    embedMode: payload.embedMode,
    ...(payload.graphId ? { graphId: payload.graphId } : {}),
  });

export const ideOpenFile = (payload: IdeOpenFilePayload): boolean =>
  postIdeMessage({ type: "calcite:ide:open_file", ...payload });

export const ideOpenDiff = (payload: IdeOpenDiffPayload): boolean =>
  postIdeMessage({ type: "calcite:ide:open_diff", ...payload });

export const ideSwitchMode = (mode: IdeFusionMode): boolean =>
  postIdeMessage({ type: "calcite:ide:switch_mode", mode });

export const ideSyncDiagnostics = (payload: {
  graphId: string;
  issues: IdeDiagnosticSyncItem[];
}): boolean => postIdeMessage({ type: "calcite:ide:diagnostics_sync", ...payload });

export const ideSyncStatus = (payload: IdeStatusSyncPayload): boolean =>
  postIdeMessage({ type: "calcite:ide:status_sync", ...payload });

export const ideRequestEditorContext = (): boolean =>
  postIdeMessage({ type: "calcite:ide:request_editor_context" });

export function subscribeIdeHostMessages(listener: (msg: IdeHostIncomingMessage) => void): () => void {
  ensureMessageListener();
  messageListeners.add(listener);
  return () => {
    messageListeners.delete(listener);
  };
}

export function getLatestIdeEditorContext(): IdeEditorContext | null {
  return latestEditorContext;
}

export function clearLatestIdeEditorContext(): void {
  latestEditorContext = null;
  for (const listener of contextListeners) listener();
}

export function useIdeEditorContext(): IdeEditorContext | null {
  return useSyncExternalStore(
    (onChange) => {
      ensureMessageListener();
      contextListeners.add(onChange);
      return () => {
        contextListeners.delete(onChange);
      };
    },
    () => latestEditorContext,
    () => null,
  );
}

/** Test-only reset helper for deterministic Vitest suites. */
export function resetIdeHostBridgeForTests(): void {
  cachedVsCodeApi = undefined;
  latestEditorContext = null;
  messageListeners.clear();
  contextListeners.clear();
  if (messageListenerInstalled && typeof window !== "undefined") {
    window.removeEventListener("message", handleWindowMessage);
    messageListenerInstalled = false;
  }
}
