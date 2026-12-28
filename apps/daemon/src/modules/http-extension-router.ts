/**
 * Unified Authenticated HTTP Extension Router for `CalciteDaemonServer`.
 *
 * Delegates modular non-RPC daemon endpoints cleanly while keeping `server.ts` lean
 * and `RPC_V2_METHODS === 253` untouched (shared body helpers in `http-body-utils.ts`):
 * - `/api/apps*` (incl. `DELETE /api/apps/:id`), `/api/mcp/import-config`, `/api/plugins*` → `plugin-host-service.ts`
 * - `/api/assistant/*` → `modules/assistant/assistant-agents-http.ts`
 * - `/api/workspace/*`, `/api/ide/*` → `modules/ide/index.ts`
 * - `/api/lsp/*` → `modules/lsp/lsp-http-service.ts`
 * - `/api/updates*` → `modules/updates/updates-http-service.ts`
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AssistantAgentStore, AssistantService, AssistantSubagentRuntime } from "@calcite/copilot";
import { handleAssistantAgentsHttpRequest } from "./assistant/assistant-agents-http.ts";
import { handleIdeWorkspaceHttpRequest } from "./ide/index.ts";
import { disposeAllLspManagers, handleLspHttpRequest } from "./lsp/lsp-http-service.ts";
import { handlePluginHttpRequest } from "./plugins/plugin-host-service.ts";
import type { AppUpdaterService } from "./updates/app-updater-service.ts";
import { handleUpdatesHttpRequest } from "./updates/updates-http-service.ts";

export interface DaemonHttpExtensionDeps {
  checkOrigin: () => boolean;
  checkBearer: () => boolean;
  sendJson: (status: number, body: unknown) => void;
  getWorkspaceDir: () => string;
  dispatchRpc: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  getAssistantService?: () => AssistantService | undefined;
  getSubagentStore?: () => AssistantAgentStore | undefined;
  getSubagentRuntime?: () => AssistantSubagentRuntime | undefined;
  getAppUpdater?: () => AppUpdaterService | undefined;
}

/**
 * Attempts to route modular `/api/{apps,assistant,mcp,plugins,workspace,ide,lsp}/*` endpoints.
 * Returns `true` if handled, `false` otherwise.
 */
export async function tryHandleDaemonHttpExtension(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: DaemonHttpExtensionDeps,
): Promise<boolean> {
  const path = url.pathname;
  if (
    path === "/api/apps" ||
    path.startsWith("/api/apps/") ||
    path === "/api/mcp/import-config" ||
    path === "/api/plugins" ||
    path.startsWith("/api/plugins/")
  ) {
    await handlePluginHttpRequest(req, res, path, deps);
    return true;
  }
  if (path.startsWith("/api/assistant/")) {
    await handleAssistantAgentsHttpRequest(req, res, url, deps);
    return true;
  }
  if (path.startsWith("/api/workspace/") || path.startsWith("/api/ide/")) {
    await handleIdeWorkspaceHttpRequest(req, res, url, deps);
    return true;
  }
  if (path === "/api/lsp" || path.startsWith("/api/lsp/")) {
    await handleLspHttpRequest(req, res, path, deps);
    return true;
  }
  if (path === "/api/updates" || path.startsWith("/api/updates/")) {
    await handleUpdatesHttpRequest(req, res, path, deps);
    return true;
  }
  return false;
}

/** Disposes extension background resources (LSP services & external stdio servers) on daemon shutdown. */
export function disposeDaemonHttpExtensions(): void {
  disposeAllLspManagers();
}
