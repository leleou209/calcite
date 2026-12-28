/**
 * Authenticated Daemon HTTP Extension Service for Online Updates & Version Management (`/api/updates/*`).
 *
 * Keeps `RPC_V2_METHODS === 253` untouched while enforcing strict Origin + Bearer guards:
 * - `GET  /api/updates/state`    → current version, install mode, config, releases, download progress, cached packages
 * - `POST /api/updates/check`    → fetch GitHub Releases (proxy-aware + ETag cached)
 * - `POST /api/updates/config`   → update channel / autoCheck / autoCleanupAfterInstall / mirrorPrefix
 * - `POST /api/updates/download` → stream download release asset with SHA-256 verification
 * - `POST /api/updates/cancel`   → abort active download & delete `.part` file
 * - `POST /api/updates/install`  → verify & launch downloaded installer package
 * - `POST /api/updates/cleanup`  → clean outdated/temp/single/all cached installer packages
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { readJsonBody } from "../http-body-utils.ts";
import type {
  AppUpdaterService,
  UpdateAssetKind,
  UpdateChannel,
  UpdateCleanupMode,
} from "./app-updater-service.ts";

export interface UpdatesHttpDeps {
  checkOrigin: () => boolean;
  checkBearer: () => boolean;
  sendJson: (status: number, body: unknown) => void;
  getAppUpdater?: () => AppUpdaterService | undefined;
}

export async function handleUpdatesHttpRequest(
  req: IncomingMessage,
  _res: ServerResponse,
  path: string,
  deps: UpdatesHttpDeps,
): Promise<void> {
  if (!deps.checkOrigin()) {
    deps.sendJson(403, { ok: false, error: "forbidden_origin" });
    return;
  }
  if (!deps.checkBearer()) {
    deps.sendJson(401, { ok: false, error: "unauthorized" });
    return;
  }

  const updater = deps.getAppUpdater?.();
  if (!updater) {
    deps.sendJson(503, { ok: false, error: "updater_unavailable", detail: "更新管理服务未初始化。" });
    return;
  }

  try {
    if (req.method === "GET" && (path === "/api/updates" || path === "/api/updates/state")) {
      deps.sendJson(200, { ok: true, state: updater.getState() });
      return;
    }

    if (req.method !== "POST") {
      deps.sendJson(405, { ok: false, error: "method_not_allowed" });
      return;
    }

    const bodyRes = await readJsonBody(req);
    if (!bodyRes.ok) {
      deps.sendJson(bodyRes.status, { ok: false, error: bodyRes.error });
      return;
    }
    const body = bodyRes.value;

    if (path === "/api/updates/check") {
      const channel: UpdateChannel | undefined =
        body.channel === "stable" || body.channel === "prerelease" ? body.channel : undefined;
      const state = await updater.checkUpdates({
        force: Boolean(body.force),
        ...(channel ? { channel } : {}),
      });
      deps.sendJson(200, { ok: true, state });
      return;
    }

    if (path === "/api/updates/config") {
      const state = updater.setConfig({
        ...(body.channel === "stable" || body.channel === "prerelease" ? { channel: body.channel } : {}),
        ...(typeof body.autoCheck === "boolean" ? { autoCheck: body.autoCheck } : {}),
        ...(typeof body.autoCleanupAfterInstall === "boolean"
          ? { autoCleanupAfterInstall: body.autoCleanupAfterInstall }
          : {}),
        ...(typeof body.mirrorPrefix === "string" ? { mirrorPrefix: body.mirrorPrefix } : {}),
      });
      deps.sendJson(200, { ok: true, state });
      return;
    }

    if (path === "/api/updates/download") {
      const version = typeof body.version === "string" ? body.version.trim() : "";
      if (!version) {
        deps.sendJson(400, { ok: false, error: "version_required", detail: "请提供要下载的目标版本号。" });
        return;
      }
      const assetKind: UpdateAssetKind | undefined =
        body.assetKind === "installer" || body.assetKind === "portable" ? body.assetKind : undefined;
      const result = await updater.startDownload({
        version,
        ...(assetKind ? { assetKind } : {}),
      });
      deps.sendJson(200, { ok: true, ...result });
      return;
    }

    if (path === "/api/updates/cancel") {
      const state = updater.cancelDownload();
      deps.sendJson(200, { ok: true, state });
      return;
    }

    if (path === "/api/updates/install") {
      const fileName = typeof body.fileName === "string" ? body.fileName.trim() : "";
      if (!fileName) {
        deps.sendJson(400, { ok: false, error: "filename_required", detail: "请指定要启动的安装包文件名。" });
        return;
      }
      const res = await updater.installPackage({
        fileName,
        ...(typeof body.quitAfterLaunch === "boolean" ? { quitAfterLaunch: body.quitAfterLaunch } : {}),
      });
      deps.sendJson(res.ok ? 200 : 400, res);
      return;
    }

    if (path === "/api/updates/cleanup") {
      const mode: UpdateCleanupMode =
        body.mode === "all" || body.mode === "file" ? body.mode : "outdated";
      const fileName = typeof body.fileName === "string" ? body.fileName.trim() : undefined;
      const res = updater.cleanupPackages({ mode, ...(fileName ? { fileName } : {}) });
      deps.sendJson(200, res);
      return;
    }

    deps.sendJson(404, { ok: false, error: "not_found", path });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.sendJson(400, { ok: false, error: "update_operation_failed", detail });
  }
}
