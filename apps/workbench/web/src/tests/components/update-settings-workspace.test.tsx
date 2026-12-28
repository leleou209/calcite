/**
 * 设置页「版本与更新」（UpdatesSettingsWorkspace）组件交互测试。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpdatesSettingsWorkspace } from "../../components/settings/UpdatesSettingsWorkspace.tsx";
import type { AppUpdateState } from "../../components/settings/updates-api.ts";

function makeMockState(overrides?: Partial<AppUpdateState>): AppUpdateState {
  return {
    currentVersion: "1.2.3",
    installMode: "installed",
    platform: "win32",
    arch: "x64",
    repo: "leleou209/calcite",
    buildStamp: { gitHead: "abc1234", dirty: false, mode: "prod" },
    config: {
      channel: "stable",
      autoCheck: true,
      autoCleanupAfterInstall: true,
      mirrorPrefix: "",
    },
    checking: false,
    lastCheckedAt: Date.now() - 60_000,
    lastError: null,
    hasUpdate: true,
    latest: {
      version: "1.2.4",
      tagName: "v1.2.4",
      name: "方解石 v1.2.4",
      publishedAt: "2026-12-29T08:00:00Z",
      prerelease: false,
      htmlUrl: "https://github.com/leleou209/calcite/releases/tag/v1.2.4",
      body: "- 新增在线更新与安装包清理",
      isCurrent: false,
      isNewer: true,
      recommendedAssetKind: "installer",
      assets: [
        {
          kind: "installer",
          name: "calcite-desktop-1.2.4-x64.exe",
          sizeBytes: 158_000_000,
          downloadUrl: "https://github.com/leleou209/calcite/releases/download/v1.2.4/calcite-desktop-1.2.4-x64.exe",
        },
        {
          kind: "portable",
          name: "calcite-desktop-1.2.4-portable.exe",
          sizeBytes: 157_000_000,
          downloadUrl: "https://github.com/leleou209/calcite/releases/download/v1.2.4/calcite-desktop-1.2.4-portable.exe",
        },
      ],
    },
    releases: [
      {
        version: "1.2.4",
        tagName: "v1.2.4",
        name: "方解石 v1.2.4",
        publishedAt: "2026-12-29T08:00:00Z",
        prerelease: false,
        htmlUrl: "https://github.com/leleou209/calcite/releases/tag/v1.2.4",
        body: "- 新增在线更新与安装包清理",
        isCurrent: false,
        isNewer: true,
        recommendedAssetKind: "installer",
        assets: [
          {
            kind: "installer",
            name: "calcite-desktop-1.2.4-x64.exe",
            sizeBytes: 158_000_000,
            downloadUrl: "https://github.com/leleou209/calcite/releases/download/v1.2.4/calcite-desktop-1.2.4-x64.exe",
          },
        ],
      },
      {
        version: "1.2.3",
        tagName: "v1.2.3",
        name: "方解石 v1.2.3",
        publishedAt: "2026-12-28T20:51:55Z",
        prerelease: false,
        htmlUrl: "https://github.com/leleou209/calcite/releases/tag/v1.2.3",
        body: "- 基线版本",
        isCurrent: true,
        isNewer: false,
        recommendedAssetKind: "installer",
        assets: [],
      },
    ],
    download: {
      status: "idle",
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBytesPerSec: 0,
    },
    packages: {
      updatesDir: "/tmp/calcite-agent/updates",
      totalBytes: 150_000_000,
      reclaimableBytes: 150_000_000,
      outdatedCount: 1,
      tempCount: 0,
      items: [
        {
          fileName: "calcite-desktop-1.2.3-x64.exe",
          filePath: "/tmp/calcite-agent/updates/calcite-desktop-1.2.3-x64.exe",
          version: "1.2.3",
          assetKind: "installer",
          sizeBytes: 150_000_000,
          modifiedAt: Date.now() - 120_000,
          sha256: "a".repeat(64),
          verified: true,
          isOlderOrEqualToCurrent: true,
          isNewerThanCurrent: false,
          activeDownload: false,
        },
      ],
    },
    lastAutoCleanup: null,
    ...overrides,
  };
}

describe("UpdatesSettingsWorkspace", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
  });

  it("renders current version, checks updates, starts download, and cleans outdated cached installers", async () => {
    let currentState = makeMockState();
    const calls: string[] = [];
    const onNotify = vi.fn();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const path = new URL(url).pathname;
      const method = init?.method ?? "GET";
      calls.push(`${method} ${path}`);

      if (path === "/api/updates/state") {
        return new Response(JSON.stringify({ ok: true, state: currentState }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/updates/check") {
        return new Response(JSON.stringify({ ok: true, state: currentState }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/updates/download") {
        currentState = makeMockState({
          download: {
            status: "ready",
            version: "1.2.4",
            assetKind: "installer",
            fileName: "calcite-desktop-1.2.4-x64.exe",
            filePath: "/tmp/calcite-agent/updates/calcite-desktop-1.2.4-x64.exe",
            downloadedBytes: 158_000_000,
            totalBytes: 158_000_000,
            percent: 100,
            speedBytesPerSec: 0,
            verified: true,
          },
        });
        return new Response(JSON.stringify({ ok: true, started: false, reused: true, state: currentState }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/updates/cleanup") {
        currentState = makeMockState({
          packages: {
            updatesDir: "/tmp/calcite-agent/updates",
            totalBytes: 0,
            reclaimableBytes: 0,
            outdatedCount: 0,
            tempCount: 0,
            items: [],
          },
        });
        return new Response(
          JSON.stringify({
            ok: true,
            mode: "outdated",
            removedCount: 1,
            freedBytes: 150_000_000,
            removedFiles: ["calcite-desktop-1.2.3-x64.exe"],
            state: currentState,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: false, error: "not_found" }), { status: 404 });
    }) as unknown as typeof fetch;

    render(<UpdatesSettingsWorkspace baseUrl="http://127.0.0.1:19421" authToken="tok-1" onNotify={onNotify} />);

    await waitFor(() => {
      expect(screen.getByTestId("updates-current-version").textContent).toBe("v1.2.3");
    });
    expect(screen.getByTestId("updates-available-banner")).toBeTruthy();

    // 触发下载更新
    fireEvent.click(screen.getByTestId("updates-download-btn"));
    await waitFor(() => {
      expect(calls).toContain("POST /api/updates/download");
      expect(screen.getByTestId("updates-download-install-btn")).toBeTruthy();
    });

    // 切换到「本地安装包与清理」分区并清理旧包
    fireEvent.click(screen.getByText(/本地安装包与清理|Installer Cache/));
    await waitFor(() => {
      expect(screen.getByTestId("cached-pkg-calcite-desktop-1.2.3-x64.exe")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("updates-cleanup-outdated-btn"));
    await waitFor(() => {
      expect(calls).toContain("POST /api/updates/cleanup");
      expect(screen.getByTestId("updates-cache-empty")).toBeTruthy();
    });
  });
});
