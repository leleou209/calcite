/**
 * Sprint v0.7.0 Track E1C · Resource Explorer 2-row compact header, right-click context menu,
 * inline rename (filename + extension), and file-ops helper tests.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonTransport } from "../../api/transport.ts";
import { ResourceDrawer } from "../../components/ResourceDrawer.tsx";
import {
  buildWorkspaceImportTargetPath,
  computeRenamedRelativePath,
  joinRelativeResourcePath,
  validateSingleEntryName,
  validateWorkspaceRelativeFileInput,
} from "../../features/resources/use-resource-file-ops.ts";
import {
  buildFlatVaultImportFileName,
  buildVaultTargetPath,
  formatParsedOfficeToMarkdown,
  inferVaultFormatFromFileName,
} from "../../features/resources/resource-vault-bridge.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

function createMockTransport(): DaemonTransport {
  const rpc = vi.fn(async (method: string, params?: unknown) => {
    if (method === "mounts.list") {
      return {
        workspaceDir: "C:/demo/workspace",
        mounts: [
          {
            alias: "refs",
            label: "References",
            path: "C:/demo/refs",
            kind: "docs",
            access: "readonly",
            enabled: true,
            addedAt: 1,
            exists: true,
            isGitRepo: false,
          },
        ],
      };
    }
    if (method === "mounts.tree") {
      const p = (params ?? {}) as { alias?: string; subPath?: string };
      if (p.alias === "workspace" && !p.subPath) {
        return {
          alias: "workspace",
          subPath: "",
          entries: [
            { name: "docs", relativePath: "docs", kind: "dir", uri: "mount://workspace/docs" },
            { name: "draft.txt", relativePath: "draft.txt", kind: "file", uri: "mount://workspace/draft.txt", mediaKind: "text", sizeBytes: 42 },
          ],
        };
      }
      if (p.alias === "refs" && !p.subPath) {
        return {
          alias: "refs",
          subPath: "",
          entries: [
            { name: "guide.md", relativePath: "guide.md", kind: "file", uri: "mount://refs/guide.md", mediaKind: "text", sizeBytes: 120 },
          ],
        };
      }
      return { alias: p.alias ?? "workspace", subPath: p.subPath ?? "", entries: [] };
    }
    if (method === "mounts.read_text") {
      return { content: "# Guide\n", sizeBytes: 8 };
    }
    if (method === "vault.tree") {
      return {
        rootDir: "C:/demo/vault",
        totalFiles: 1,
        formatCounts: { md: 1, csv: 0, txt: 0, kv: 0 },
        folders: ["方解石/研发", "灵感笔记"],
        cabinets: [
          { id: "cab-1", folder: "方解石/研发", title: "研发书柜", category: "工程记录" },
        ],
        files: [
          {
            path: "方解石/研发/架构设计.md",
            name: "架构设计.md",
            folder: "方解石/研发",
            title: "架构设计",
            format: "md",
            tier: "active",
            tags: [],
            links: [],
            backlinkCount: 0,
            hits: 1,
            revision: 1,
            sizeBytes: 64,
            updatedAt: 1000,
          },
        ],
        allTags: [],
      };
    }
    if (method === "vault.read") {
      return { meta: { path: "方解石/研发/架构设计.md" }, content: "# 架构设计\n正文" };
    }
    if (method === "vault.mkdir") {
      return { ok: true };
    }
    if (method === "vault.write") {
      const p = (params ?? {}) as { path?: string };
      return { meta: { path: p.path ?? "untitled.md" } };
    }
    return {};
  });
  return {
    mode: "live",
    rpc: rpc as DaemonTransport["rpc"],
    subscribe: () => ({ close: () => undefined }),
  } as unknown as DaemonTransport;
}

describe("Sprint v0.7.0 E1C · Resource Explorer compact header & context menu", () => {
  it("validates workspace file paths and computes rename/import paths accurately", () => {
    expect(validateWorkspaceRelativeFileInput("docs/notes.md")).toEqual({ ok: true, normalized: "docs/notes.md" });
    expect(validateWorkspaceRelativeFileInput("../evil.txt").ok).toBe(false);
    expect(validateWorkspaceRelativeFileInput("bad:name.txt").ok).toBe(false);

    expect(validateSingleEntryName("notes.md")).toEqual({ ok: true, name: "notes.md" });
    expect(validateSingleEntryName("a/b.md").ok).toBe(false);

    expect(joinRelativeResourcePath("docs", "spec.md")).toBe("docs/spec.md");
    expect(computeRenamedRelativePath("docs/draft.txt", "notes.md")).toBe("docs/notes.md");
    expect(computeRenamedRelativePath("draft.txt", "notes.md")).toBe("notes.md");
    expect(buildWorkspaceImportTargetPath("guide.md")).toBe("imported/guide.md");
    expect(buildWorkspaceImportTargetPath("guide.md", 2)).toBe("imported/guide.copy2.md");
  });

  it("renders 2-row compact header and supports right-click rename (including extension change) + external copy-to-workspace menu", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, fromPath: "draft.txt", toPath: "notes.md" }),
      text: async () => JSON.stringify({ ok: true }),
    } as Response);

    const transport = createMockTransport();
    render(
      <ResourceDrawer
        transport={transport}
        baseUrl="http://127.0.0.1:19421"
        authToken="test-tok"
        embedded
      />,
    );

    // Compact 2-row header controls are present
    expect(screen.getByTestId("mount-source-bar")).toBeTruthy();
    expect(screen.getByTestId("resource-actions-btn")).toBeTruthy();
    expect(screen.getByTestId("mount-add-btn")).toBeTruthy();
    expect(screen.getByTestId("resource-view-runs")).toBeTruthy();
    expect(screen.getByTestId("resource-filter-bar")).toBeTruthy();
    expect(screen.getByTestId("resource-search")).toBeTruthy();
    expect(screen.getByTestId("resource-view-dropdown-btn")).toBeTruthy();
    expect(screen.getByTestId("resource-type-dropdown-btn")).toBeTruthy();
    expect(screen.getByTestId("resource-sort-btn")).toBeTruthy();

    // Expand workspace root & verify right-click menu on root + file + inline rename
    const wsTitle = await screen.findByTestId("resource-workspace-title");
    fireEvent.contextMenu(wsTitle);
    expect(screen.getByTestId("resource-context-menu")).toBeTruthy();
    expect(screen.getByTestId("res-ctx-new-file")).toBeTruthy();
    expect(screen.getByTestId("res-ctx-new-folder")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("resource-context-menu")).toBeNull();

    // Open workspace tree and right-click draft.txt
    fireEvent.click(wsTitle);
    const draftEntry = await screen.findByTestId("mount-entry-workspace-draft.txt");
    fireEvent.contextMenu(draftEntry);
    expect(screen.getByTestId("res-ctx-open")).toBeTruthy();
    expect(screen.getByTestId("res-ctx-rename")).toBeTruthy();
    expect(screen.getByTestId("res-ctx-duplicate")).toBeTruthy();
    expect(screen.getByTestId("res-ctx-delete")).toBeTruthy();

    // Trigger inline rename and change filename + extension: draft.txt -> notes.md
    fireEvent.click(screen.getByTestId("res-ctx-rename"));
    const renameInput = await screen.findByTestId("resource-rename-input");
    fireEvent.change(renameInput, { target: { value: "notes.md" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });

    await waitFor(() => {
      const renameCall = fetchSpy.mock.calls.find(([url]) => String(url).endsWith("/api/workspace/file/rename"));
      expect(renameCall).toBeDefined();
      expect(JSON.parse(String(renameCall?.[1]?.body))).toEqual({ fromPath: "draft.txt", toPath: "notes.md" });
    });

    // Expand external mount @refs and verify "Copy to Workspace & Open" + "Save to Knowledge Vault..." menu items
    const extRoot = await screen.findByTestId("res-mount-name-refs");
    fireEvent.click(extRoot);
    const guideEntry = await screen.findByTestId("mount-entry-refs-guide.md");
    fireEvent.contextMenu(guideEntry);
    expect(screen.getByTestId("res-ctx-copy-to-ws")).toBeTruthy();
    expect(screen.getByTestId("res-ctx-send-to-vault")).toBeTruthy();
    expect(screen.queryByTestId("res-ctx-delete")).toBeNull();
  });

  it("supports Resource -> Vault cabinet picker modal, discrete file import modal, and flat Vault import modal", async () => {
    expect(inferVaultFormatFromFileName("spec.docx")).toBe("md");
    expect(inferVaultFormatFromFileName("table.csv")).toBe("csv");
    expect(inferVaultFormatFromFileName("prefs.kv.json")).toBe("kv");
    expect(buildVaultTargetPath("方解石/研发", "draft.txt", "md")).toBe("方解石/研发/draft.md");
    expect(buildFlatVaultImportFileName("方解石/研发/深层/架构设计.md")).toBe("架构设计.md");
    expect(
      formatParsedOfficeToMarkdown(
        { kind: "docx", title: "需求书", text: "核心内容" } as never,
        "@workspace/需求书.docx",
      ),
    ).toContain("# 需求书");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        targetDir: "knowledge-imports",
        imported: [{ sourceName: "架构设计.md", path: "knowledge-imports/架构设计.md", name: "架构设计.md", sizeBytes: 20, renamed: false }],
        skipped: [],
      }),
      text: async () => "{}",
    } as Response);

    const transport = createMockTransport();
    render(
      <ResourceDrawer
        transport={transport}
        baseUrl="http://127.0.0.1:19421"
        authToken="test-tok"
        embedded
      />,
    );

    // 1) Right-click draft.txt -> "收入知识库…" -> pick cabinet & save via vault.write
    const wsTitle = await screen.findByTestId("resource-workspace-title");
    fireEvent.click(wsTitle);
    const draftEntry = await screen.findByTestId("mount-entry-workspace-draft.txt");
    fireEvent.contextMenu(draftEntry);
    fireEvent.click(screen.getByTestId("res-ctx-send-to-vault"));

    expect(await screen.findByTestId("resource-to-vault-modal")).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByTestId("vault-target-preview").textContent).toContain("方解石/研发/draft.txt");
    });
    fireEvent.click(screen.getByTestId("resource-to-vault-submit"));
    await waitFor(() => {
      const rpcMock = transport.rpc as unknown as ReturnType<typeof vi.fn>;
      expect(
        rpcMock.mock.calls.some(
          ([m, p]) => m === "vault.write" && (p as { path?: string }).path === "方解石/研发/draft.txt",
        ),
      ).toBe(true);
    });

    // 2) Click quick "从知识库平铺导入" button -> select doc -> calls /api/workspace/file/import-discrete with targetDir="knowledge-imports"
    fireEvent.click(screen.getByTestId("resource-vault-import-quick-btn"));
    expect(await screen.findByTestId("resource-vault-import-modal")).toBeTruthy();
    const row = await screen.findByTestId("vault-import-row-方解石/研发/架构设计.md");
    fireEvent.click(row);
    fireEvent.click(screen.getByTestId("vault-import-submit"));
    await waitFor(() => {
      const impCall = fetchSpy.mock.calls.find(([url]) => String(url).endsWith("/api/workspace/file/import-discrete"));
      expect(impCall).toBeDefined();
      const body = JSON.parse(String(impCall?.[1]?.body));
      expect(body.targetDir).toBe("knowledge-imports");
      expect(body.files[0].name).toBe("架构设计.md");
    });

    // 3) Click quick "导入离散文件" button -> add discrete path + package folder -> submits packageName
    fireEvent.click(screen.getByTestId("resource-discrete-import-quick-btn"));
    expect(await screen.findByTestId("resource-discrete-import-modal")).toBeTruthy();
    fireEvent.change(screen.getByTestId("discrete-manual-path-input"), { target: { value: "C:/assets/hero.png" } });
    fireEvent.click(screen.getByTestId("discrete-add-path-btn"));
    fireEvent.click(screen.getByTestId("discrete-mode-package"));
    fireEvent.change(screen.getByTestId("discrete-package-name-input"), { target: { value: "美术素材包" } });
    fireEvent.click(screen.getByTestId("discrete-import-submit"));
    await waitFor(() => {
      const pkgCall = fetchSpy.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith("/api/workspace/file/import-discrete") &&
          String(init?.body ?? "").includes("hero.png"),
      );
      expect(pkgCall).toBeDefined();
      const body = JSON.parse(String(pkgCall?.[1]?.body));
      expect(body.targetDir).toBe("imported");
      expect(body.packageName).toBe("美术素材包");
      expect(body.sourcePaths).toEqual(["C:/assets/hero.png"]);
    });
  });
});
