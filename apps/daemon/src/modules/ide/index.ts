/**
 * Calcite-Native IDE · Authenticated Daemon HTTP Router (`/api/workspace/*` canonical + `/api/ide/*` alias).
 *
 * All routes enforce `checkOrigin()` (403) + `checkBearer()` (401) before dispatching,
 * without expanding `RPC_V2_METHODS` (remains 253).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  handleIdeFileCreate,
  handleIdeFileDelete,
  handleIdeFileDuplicate,
  handleIdeFileImportDiscrete,
  handleIdeFilePackageFolder,
  handleIdeFileRename,
} from "./ide-file-ops-service.ts";
import {
  handleIdeOfficeCreateStarter,
  handleIdeOfficeEditPdf,
  handleIdeOfficePdfInfo,
  handleIdeOfficeSaveDocx,
  handleIdeOfficeSaveOdt,
  handleIdeOfficeSavePptx,
  handleIdeOfficeSaveRtf,
  handleIdeOfficeSaveXlsx,
} from "./ide-office-service.ts";
import {
  handleIdeListFiles,
  handleIdeReplace,
  handleIdeSearch,
  handleIdeVscodeConfig,
  type IdeHttpDeps,
} from "./ide-workspace-service.ts";
import {
  handleIdeGitBranches,
  handleIdeGitCheckout,
  handleIdeGitCommit,
  handleIdeGitDiff,
  handleIdeGitDiscard,
  handleIdeGitLog,
  handleIdeGitStage,
  handleIdeGitStashList,
  handleIdeGitStashOp,
  handleIdeGitStatus,
  handleIdeGitUnstage,
} from "./ide-git-service.ts";

export {
  handleIdeListFiles,
  handleIdeReplace,
  handleIdeSearch,
  handleIdeVscodeConfig,
  parseJsoncLoose,
  resolveSafeWorkspacePath,
  type IdeFileEntry,
  type IdeHttpDeps,
  type IdeSearchFileResult,
  type IdeSearchMatch,
  type IdeVscodeConfigResponse,
} from "./ide-workspace-service.ts";
export {
  handleIdeFileCreate,
  handleIdeFileDelete,
  handleIdeFileDuplicate,
  handleIdeFileImportDiscrete,
  handleIdeFilePackageFolder,
  handleIdeFileRename,
} from "./ide-file-ops-service.ts";
export {
  handleIdeOfficeCreateStarter,
  handleIdeOfficeEditPdf,
  handleIdeOfficePdfInfo,
  handleIdeOfficeSaveDocx,
  handleIdeOfficeSaveOdt,
  handleIdeOfficeSavePptx,
  handleIdeOfficeSaveRtf,
  handleIdeOfficeSaveXlsx,
} from "./ide-office-service.ts";
export {
  handleIdeGitCommit,
  handleIdeGitDiff,
  handleIdeGitDiscard,
  handleIdeGitStage,
  handleIdeGitStatus,
  handleIdeGitUnstage,
  type GitStatusFileItem,
  type IdeGitStatusResponse,
} from "./ide-git-service.ts";

function stripWorkspacePrefix(pathname: string): string | null {
  if (pathname.startsWith("/api/workspace/")) return pathname.slice("/api/workspace".length);
  if (pathname.startsWith("/api/ide/")) return pathname.slice("/api/ide".length);
  return null;
}

export async function handleIdeHttpRequest(
  req: IncomingMessage,
  _res: ServerResponse,
  url: URL,
  deps: IdeHttpDeps,
): Promise<void> {
  if (!deps.checkOrigin()) {
    deps.sendJson(403, { error: "forbidden_origin" });
    return;
  }
  if (!deps.checkBearer()) {
    deps.sendJson(401, { error: "unauthorized" });
    return;
  }

  const subPath = stripWorkspacePrefix(url.pathname);
  const method = req.method ?? "GET";

  const ensureMethod = (expected: "GET" | "POST"): boolean => {
    if (method !== expected) {
      deps.sendJson(405, { error: "method_not_allowed", expected, actual: method });
      return false;
    }
    return true;
  };

  if (subPath === "/files") {
    if (ensureMethod("GET")) handleIdeListFiles(url, deps);
    return;
  }
  if (subPath === "/search") {
    if (ensureMethod("POST")) await handleIdeSearch(req, deps);
    return;
  }
  if (subPath === "/replace") {
    if (ensureMethod("POST")) await handleIdeReplace(req, deps);
    return;
  }
  if (subPath === "/config" || subPath === "/vscode-config") {
    if (ensureMethod("GET")) handleIdeVscodeConfig(deps);
    return;
  }
  if (subPath === "/file/create") {
    if (ensureMethod("POST")) await handleIdeFileCreate(req, deps);
    return;
  }
  if (subPath === "/file/rename") {
    if (ensureMethod("POST")) await handleIdeFileRename(req, deps);
    return;
  }
  if (subPath === "/file/duplicate") {
    if (ensureMethod("POST")) await handleIdeFileDuplicate(req, deps);
    return;
  }
  if (subPath === "/file/delete") {
    if (ensureMethod("POST")) await handleIdeFileDelete(req, deps);
    return;
  }
  if (subPath === "/file/import-discrete") {
    if (ensureMethod("POST")) await handleIdeFileImportDiscrete(req, deps);
    return;
  }
  if (subPath === "/file/package-folder") {
    if (ensureMethod("POST")) await handleIdeFilePackageFolder(req, deps);
    return;
  }
  if (subPath === "/office/save-docx") {
    if (ensureMethod("POST")) await handleIdeOfficeSaveDocx(req, deps);
    return;
  }
  if (subPath === "/office/save-rtf") {
    if (ensureMethod("POST")) await handleIdeOfficeSaveRtf(req, deps);
    return;
  }
  if (subPath === "/office/save-odt") {
    if (ensureMethod("POST")) await handleIdeOfficeSaveOdt(req, deps);
    return;
  }
  if (subPath === "/office/save-xlsx") {
    if (ensureMethod("POST")) await handleIdeOfficeSaveXlsx(req, deps);
    return;
  }
  if (subPath === "/office/save-pptx") {
    if (ensureMethod("POST")) await handleIdeOfficeSavePptx(req, deps);
    return;
  }
  if (subPath === "/office/pdf-info") {
    if (ensureMethod("POST")) await handleIdeOfficePdfInfo(req, deps);
    return;
  }
  if (subPath === "/office/edit-pdf") {
    if (ensureMethod("POST")) await handleIdeOfficeEditPdf(req, deps);
    return;
  }
  if (subPath === "/office/create-starter") {
    if (ensureMethod("POST")) await handleIdeOfficeCreateStarter(req, deps);
    return;
  }
  if (subPath === "/git/status") {
    if (ensureMethod("GET")) await handleIdeGitStatus(deps);
    return;
  }
  if (subPath === "/git/diff") {
    if (ensureMethod("GET")) await handleIdeGitDiff(url, deps);
    return;
  }
  if (subPath === "/git/stage") {
    if (ensureMethod("POST")) await handleIdeGitStage(req, deps);
    return;
  }
  if (subPath === "/git/unstage") {
    if (ensureMethod("POST")) await handleIdeGitUnstage(req, deps);
    return;
  }
  if (subPath === "/git/discard") {
    if (ensureMethod("POST")) await handleIdeGitDiscard(req, deps);
    return;
  }
  if (subPath === "/git/commit") {
    if (ensureMethod("POST")) await handleIdeGitCommit(req, deps);
    return;
  }
  if (subPath === "/git/branches") {
    if (ensureMethod("GET")) await handleIdeGitBranches(deps);
    return;
  }
  if (subPath === "/git/checkout") {
    if (ensureMethod("POST")) await handleIdeGitCheckout(req, deps);
    return;
  }
  if (subPath === "/git/log") {
    if (ensureMethod("GET")) await handleIdeGitLog(url, deps);
    return;
  }
  if (subPath === "/git/stash") {
    if (method === "GET") await handleIdeGitStashList(deps);
    else if (method === "POST") await handleIdeGitStashOp(req, deps);
    else deps.sendJson(405, { error: "method_not_allowed", expected: "GET|POST", actual: method });
    return;
  }

  deps.sendJson(404, { error: "not_found", path: url.pathname });
}

export const handleIdeWorkspaceHttpRequest = handleIdeHttpRequest;
