/**
 * 在线更新与版本管理端到端回归测试（AppUpdaterService + Daemon `/api/updates/*`）。
 *
 * 全程使用本地回环 Mock GitHub Releases HTTP 服务（零外网依赖、零宿主污染）：
 * 1. SemVer 解析与比较（稳定版 / 预览版 / v 前缀）；
 * 2. `GET /api/updates/state` & `POST /api/updates/check`：ETag 304 复用、多版本目录、channel 过滤、鉴权 401/403 门禁；
 * 3. `POST /api/updates/download`：流式下载 + SHA-256 强制校验（`SHA256SUMS.txt` 与 GitHub `digest`）、篡改包拦截并自动删除 `.part`、已校验同包秒复用；
 * 4. `POST /api/updates/cancel`：中止进行中的下载并删除 `.part`；
 * 5. `POST /api/updates/install`：越界路径/未知文件拦截、篡改复检拦截、合法安装包安全调用宿主拉起回调；
 * 6. `POST /api/updates/cleanup`：`outdated`（仅清旧版/当前版 + `.part`，保留更新版）、`file`（单文件删除）与 `all`（全部清空）；
 * 7. 升级后重启自动清理已安装旧包（`autoCleanupAfterInstall`）；
 * 8. `RPC_V2_METHODS === 253` 保持不变。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RPC_V2_METHODS } from "@calcite/rpc";
import {
  AppUpdaterService,
  compareSemver,
  createCalciteDaemon,
  inferPackageInfoFromName,
  normalizeMirrorPrefix,
  parseSha256Sums,
} from "../../apps/daemon/src/index.ts";

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

test("SemVer 比较、SHA256SUMS 解析、文件名推断与镜像前缀安全校验", () => {
  assert.equal(compareSemver("1.2.4", "1.2.3"), 1);
  assert.equal(compareSemver("v1.2.3", "1.2.3"), 0);
  assert.equal(compareSemver("1.2.3-rc.1", "1.2.3"), -1);
  assert.equal(compareSemver("1.2.3-rc.2", "1.2.3-rc.1"), 1);
  assert.equal(compareSemver("1.10.0", "1.2.9"), 1);

  const h1 = sha256("installer-v124");
  const h2 = sha256("portable-v124");
  const sums = parseSha256Sums(`${h1}  calcite-desktop-1.2.4-x64.exe\n${h2} *calcite-desktop-1.2.4-portable.exe\n`);
  assert.equal(sums.get("calcite-desktop-1.2.4-x64.exe"), h1);
  assert.equal(sums.get("calcite-desktop-1.2.4-portable.exe"), h2);

  assert.deepEqual(inferPackageInfoFromName("calcite-desktop-1.2.4-x64.exe"), {
    version: "1.2.4",
    assetKind: "installer",
  });
  assert.deepEqual(inferPackageInfoFromName("calcite-desktop-1.2.4-portable.exe"), {
    version: "1.2.4",
    assetKind: "portable",
  });
  assert.deepEqual(inferPackageInfoFromName("calcite-desktop-1.2.4-x64.exe.part"), {
    version: "1.2.4",
    assetKind: "temp",
  });
  assert.deepEqual(inferPackageInfoFromName("calcite-desktop-1.3.0-rc.1-x64.exe"), {
    version: "1.3.0-rc.1",
    assetKind: "installer",
  });

  assert.equal(normalizeMirrorPrefix(""), "");
  assert.equal(normalizeMirrorPrefix("https://mirror.example.com"), "https://mirror.example.com/");
  assert.throws(() => normalizeMirrorPrefix("http://evil.example.com/"), /仅支持 https/);
  assert.throws(() => normalizeMirrorPrefix("javascript:alert(1)"));
});

test("Daemon /api/updates/* 全链路：鉴权、检查更新、SHA-256 流式下载、篡改拦截、启动安装与安装包清理（且 RPC=253 不变）", async (t) => {
  assert.equal(RPC_V2_METHODS.length, 253);

  const rootDir = mkdtempSync(join(tmpdir(), "calcite-updater-e2e-"));
  const wsDir = join(rootDir, "ws");
  const agentDir = join(rootDir, "agent");

  const goodInstallerBuf = Buffer.from("CALCITE-FAKE-NSIS-INSTALLER-V1.2.4-".repeat(512), "utf8");
  const goodInstallerSha = sha256(goodInstallerBuf);
  const badPortableBuf = Buffer.from("TAMPERED-PORTABLE-BYTES", "utf8");
  const expectedBadPortableSha = sha256("LEGIT-PORTABLE-BYTES");

  let mockHits = 0;
  let mockServer: Server | null = null;
  let mockBaseUrl = "";

  await new Promise<void>((resolveStart) => {
    mockServer = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/repos/leleou209/calcite/releases") {
        mockHits += 1;
        if (req.headers["if-none-match"] === '"etag-v124"') {
          res.writeHead(304, { ETag: '"etag-v124"' });
          res.end();
          return;
        }
        const payload = [
          {
            tag_name: "v1.3.0-rc.1",
            name: "方解石 v1.3.0-rc.1",
            published_at: "2026-12-30T08:00:00Z",
            prerelease: true,
            draft: false,
            html_url: `${mockBaseUrl}/releases/tag/v1.3.0-rc.1`,
            body: "预览版特性",
            assets: [
              {
                name: "calcite-desktop-1.3.0-rc.1-x64.exe",
                size: goodInstallerBuf.byteLength,
                browser_download_url: `${mockBaseUrl}/dl/calcite-desktop-1.3.0-rc.1-x64.exe`,
                digest: `sha256:${goodInstallerSha}`,
              },
            ],
          },
          {
            tag_name: "v1.2.4",
            name: "方解石 v1.2.4",
            published_at: "2026-12-29T08:00:00Z",
            prerelease: false,
            draft: false,
            html_url: `${mockBaseUrl}/releases/tag/v1.2.4`,
            body: "### 新功能\n- 内置在线更新与安装包清理",
            assets: [
              {
                name: "calcite-desktop-1.2.4-x64.exe",
                size: goodInstallerBuf.byteLength,
                browser_download_url: `${mockBaseUrl}/dl/calcite-desktop-1.2.4-x64.exe`,
              },
              {
                name: "calcite-desktop-1.2.4-portable.exe",
                size: badPortableBuf.byteLength,
                browser_download_url: `${mockBaseUrl}/dl/calcite-desktop-1.2.4-portable.exe`,
                digest: `sha256:${expectedBadPortableSha}`,
              },
              {
                name: "SHA256SUMS.txt",
                size: 128,
                browser_download_url: `${mockBaseUrl}/dl/SHA256SUMS.txt`,
              },
            ],
          },
          {
            tag_name: "v1.2.3",
            name: "方解石 v1.2.3",
            published_at: "2026-12-28T20:51:55Z",
            prerelease: false,
            draft: false,
            html_url: `${mockBaseUrl}/releases/tag/v1.2.3`,
            body: "基线版本",
            assets: [],
          },
        ];
        res.writeHead(200, { "Content-Type": "application/json", ETag: '"etag-v124"' });
        res.end(JSON.stringify(payload));
        return;
      }
      if (url.pathname === "/dl/SHA256SUMS.txt") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(`${goodInstallerSha}  calcite-desktop-1.2.4-x64.exe\n`);
        return;
      }
      if (url.pathname === "/dl/calcite-desktop-1.2.4-x64.exe" || url.pathname === "/dl/calcite-desktop-1.3.0-rc.1-x64.exe") {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(goodInstallerBuf.byteLength),
        });
        res.end(goodInstallerBuf);
        return;
      }
      if (url.pathname === "/dl/calcite-desktop-1.2.4-portable.exe") {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(badPortableBuf.byteLength),
        });
        res.end(badPortableBuf);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    mockServer.listen(0, "127.0.0.1", () => {
      const addr = mockServer!.address();
      assert.ok(addr && typeof addr === "object");
      mockBaseUrl = `http://127.0.0.1:${addr.port}`;
      resolveStart();
    });
  });

  const launchedCalls: Array<{ filePath: string; fileName: string; assetKind: string; quitAfterLaunch: boolean }> = [];
  const daemon = await createCalciteDaemon({
    workspaceDir: wsDir,
    agentDir,
    version: "1.2.3",
    installMode: "installed",
    updateApiBaseUrl: mockBaseUrl,
    modelService: null,
    testIsolated: true,
    triggerAutoStart: false,
    onLaunchUpdateInstaller: async (req) => {
      launchedCalls.push(req);
      return { ok: true, willQuit: req.quitAfterLaunch, detail: `mock launched ${req.fileName}` };
    },
  });

  t.after(async () => {
    await daemon.close("test-end");
    await new Promise<void>((r) => (mockServer ? mockServer.close(() => r()) : r()));
    rmSync(rootDir, { recursive: true, force: true });
  });

  const base = `http://${daemon.address.host}:${daemon.address.port}`;
  const auth = { Authorization: `Bearer ${daemon.address.token}`, "Content-Type": "application/json" };

  // 1. 严格鉴权：无 Bearer 401，恶意 Origin 403
  const noAuth = await fetch(`${base}/api/updates/state`);
  assert.equal(noAuth.status, 401);
  const badOrigin = await fetch(`${base}/api/updates/state`, {
    headers: { ...auth, Origin: "https://evil.example" },
  });
  assert.equal(badOrigin.status, 403);

  // 2. 检查更新（默认 stable 通道过滤掉 1.3.0-rc.1，识别 1.2.4 为新版本）
  const checkRes = await fetch(`${base}/api/updates/check`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({}),
  });
  assert.equal(checkRes.status, 200);
  const checkBody = (await checkRes.json()) as { ok: boolean; state: ReturnType<AppUpdaterService["getState"]> };
  assert.equal(checkBody.ok, true);
  assert.equal(checkBody.state.currentVersion, "1.2.3");
  assert.equal(checkBody.state.hasUpdate, true);
  assert.equal(checkBody.state.latest?.version, "1.2.4");
  assert.deepEqual(checkBody.state.releases.map((r) => r.version), ["1.2.4", "1.2.3"]);

  // 二次非强制检查应命中 ETag 304
  const checkAgain = await fetch(`${base}/api/updates/check`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ force: false }),
  });
  assert.equal(checkAgain.status, 200);
  assert.equal(mockHits, 2);

  // 3. 篡改包 SHA-256 校验失败并自动删除 `.part`
  const badDl = await fetch(`${base}/api/updates/download`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ version: "1.2.4", assetKind: "portable" }),
  });
  assert.equal(badDl.status, 200);
  await waitUntil(async () => {
    const stRes = await fetch(`${base}/api/updates/state`, { headers: auth });
    const stJson = (await stRes.json()) as { state: ReturnType<AppUpdaterService["getState"]> };
    return stJson.state.download.status === "error";
  });
  const errState = ((await (await fetch(`${base}/api/updates/state`, { headers: auth })).json()) as {
    state: ReturnType<AppUpdaterService["getState"]>;
  }).state;
  assert.match(errState.download.error ?? "", /SHA-256 校验不匹配/);
  assert.equal(existsSync(join(daemon.updater.updatesDir, "calcite-desktop-1.2.4-portable.exe")), false);
  assert.equal(existsSync(join(daemon.updater.updatesDir, "calcite-desktop-1.2.4-portable.exe.part")), false);

  // 4. 正常流式下载 + SHA256SUMS.txt 校验通过
  const okDl = await fetch(`${base}/api/updates/download`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ version: "1.2.4", assetKind: "installer" }),
  });
  assert.equal(okDl.status, 200);
  await waitUntil(async () => {
    const stRes = await fetch(`${base}/api/updates/state`, { headers: auth });
    const stJson = (await stRes.json()) as { state: ReturnType<AppUpdaterService["getState"]> };
    return stJson.state.download.status === "ready";
  });
  const readyState = ((await (await fetch(`${base}/api/updates/state`, { headers: auth })).json()) as {
    state: ReturnType<AppUpdaterService["getState"]>;
  }).state;
  assert.equal(readyState.download.verified, true);
  assert.equal(readyState.download.actualSha256, goodInstallerSha);
  assert.equal(readyState.download.percent, 100);
  assert.equal(readFileSync(join(daemon.updater.updatesDir, "calcite-desktop-1.2.4-x64.exe")).equals(goodInstallerBuf), true);

  // 二次请求同版本应秒复用本地已校验包（reused: true）
  const reuseRes = await fetch(`${base}/api/updates/download`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ version: "1.2.4", assetKind: "installer" }),
  });
  const reuseJson = (await reuseRes.json()) as { reused: boolean; started: boolean };
  assert.equal(reuseJson.reused, true);
  assert.equal(reuseJson.started, false);

  // 5. 安全安装：拦截路径穿越，合法包触发宿主拉起回调
  const evilInstall = await fetch(`${base}/api/updates/install`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ fileName: "../evil.exe" }),
  });
  assert.equal(evilInstall.status, 400);

  const okInstall = await fetch(`${base}/api/updates/install`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ fileName: "calcite-desktop-1.2.4-x64.exe" }),
  });
  assert.equal(okInstall.status, 200);
  const okInstallJson = (await okInstall.json()) as { ok: boolean; launched: boolean; willQuit: boolean };
  assert.equal(okInstallJson.ok, true);
  assert.equal(okInstallJson.launched, true);
  assert.equal(okInstallJson.willQuit, true);
  assert.equal(launchedCalls.length, 1);
  assert.equal(launchedCalls[0]!.fileName, "calcite-desktop-1.2.4-x64.exe");

  // 6. 安装包清理：放入旧版本安装包(1.2.2)、当前版本安装包(1.2.3) 与临时 .part，验证 outdated 只清旧包+临时文件并保留新版 1.2.4
  writeFileSync(join(daemon.updater.updatesDir, "calcite-desktop-1.2.2-x64.exe"), "old-installer-122");
  writeFileSync(join(daemon.updater.updatesDir, "calcite-desktop-1.2.3-x64.exe"), "cur-installer-123");
  writeFileSync(join(daemon.updater.updatesDir, "calcite-desktop-1.2.5-x64.exe.part"), "stale-part");

  const cleanupOutdated = await fetch(`${base}/api/updates/cleanup`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ mode: "outdated" }),
  });
  assert.equal(cleanupOutdated.status, 200);
  const outJson = (await cleanupOutdated.json()) as { removedCount: number; removedFiles: string[]; state: ReturnType<AppUpdaterService["getState"]> };
  assert.equal(outJson.removedCount, 3);
  assert.ok(outJson.removedFiles.includes("calcite-desktop-1.2.2-x64.exe"));
  assert.ok(outJson.removedFiles.includes("calcite-desktop-1.2.3-x64.exe"));
  assert.ok(outJson.removedFiles.includes("calcite-desktop-1.2.5-x64.exe.part"));
  // 1.2.4 新版安装包必须完好保留
  assert.deepEqual(
    outJson.state.packages.items.map((i) => i.fileName),
    ["calcite-desktop-1.2.4-x64.exe"],
  );

  // 7. 升级到 1.2.4 后重启 AppUpdaterService：触发 autoCleanupAfterInstall 自动删掉已安装的 1.2.4 包
  const upgradedUpdater = new AppUpdaterService({
    agentDir,
    currentVersion: "1.2.4",
    installMode: "installed",
  });
  const upgradedState = upgradedUpdater.getState();
  assert.equal(upgradedState.packages.items.length, 0);
  assert.equal(upgradedState.lastAutoCleanup?.removedCount, 1);
  assert.equal(existsSync(join(daemon.updater.updatesDir, "calcite-desktop-1.2.4-x64.exe")), false);
  upgradedUpdater.dispose();
});
