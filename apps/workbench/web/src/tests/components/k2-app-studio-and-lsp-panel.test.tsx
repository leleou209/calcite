import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginManagerPanel } from "../../features/plugins/PluginManagerPanel.tsx";

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("Stage K2/K3: Calcite App Studio (Scaffold, Pack, Install .calcite-pkg, Open Surface) & Open LSP Status", () => {
  it("scaffolds a Spec v2 app, exports .calcite-pkg, installs .calcite-pkg, opens surface, and displays LSP status", async () => {
    const user = userEvent.setup();
    const onOpenCustomApp = vi.fn();
    let appList = [
      {
        id: "workspace:storyboard-pro",
        name: "Storyboard Pro",
        version: "2.0.0",
        apiVersion: "2",
        kind: "workspace",
        description: "Workspace storyboard viewer",
        permissions: ["ui:surface", "fs:read"],
        requiresMcp: ["ffmpeg-mcp"],
        entryUiPath: "ui/index.html",
        trusted: true,
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/apps") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ ok: true, apps: appList }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/lsp/status")) {
        return new Response(
          JSON.stringify({
            ok: true,
            workspaceDir: "/ws",
            builtinProviders: ["typescript", "json", "markdown"],
            externalServers: [
              { id: "pyright", languages: ["python"], command: "pyright-langserver", available: true, running: false },
              { id: "rust-analyzer", languages: ["rust"], command: "rust-analyzer", available: false, running: false },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/apps/scaffold")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { id: string; name: string; requiresMcp?: string[] };
        appList = [
          ...appList,
          {
            id: body.id,
            name: body.name,
            version: "1.0.0",
            apiVersion: "2",
            kind: "workspace",
            description: "Scaffolded app",
            permissions: ["ui:surface"],
            requiresMcp: body.requiresMcp ?? [],
            entryUiPath: "ui/index.html",
            trusted: true,
          },
        ];
        return new Response(
          JSON.stringify({
            ok: true,
            appId: body.id,
            dir: `.calcite/apps/${body.id}`,
            entryUiPath: "ui/index.html",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/apps/pack")) {
        return new Response(
          JSON.stringify({
            ok: true,
            appId: "workspace:storyboard-pro",
            pkgPath: ".calcite/exports/storyboard-pro-2.0.0.calcite-pkg",
            sizeBytes: 4096,
            entryCount: 3,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/apps/install-pkg")) {
        return new Response(
          JSON.stringify({
            ok: true,
            appId: "installed-demo",
            dir: ".calcite/apps/installed-demo",
            trusted: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { container } = render(
      <PluginManagerPanel
        baseUrl="http://127.0.0.1:19420"
        authToken="tok-k2"
        onOpenCustomApp={onOpenCustomApp}
      />,
    );

    // Zero native dropdowns
    expect(container.querySelectorAll("select")).toHaveLength(0);

    // 1. LSP section displays built-in & external providers
    await screen.findByTestId("lsp-builtin-typescript");
    expect(screen.getByTestId("lsp-builtin-json")).toBeInTheDocument();
    expect(screen.getByTestId("lsp-builtin-markdown")).toBeInTheDocument();
    expect(screen.getByTestId("lsp-external-pyright")).toBeInTheDocument();
    expect(screen.getByTestId("lsp-external-rust-analyzer")).toBeInTheDocument();

    // 2. Open surface panel & export `.calcite-pkg` on workspace app card
    await screen.findByTestId("plugin-card-workspace:storyboard-pro");
    await user.click(screen.getByTestId("app-open-surface-btn-workspace:storyboard-pro"));
    expect(onOpenCustomApp).toHaveBeenCalledWith(
      expect.objectContaining({ id: "workspace:storyboard-pro", name: "Storyboard Pro" }),
    );

    await user.click(screen.getByTestId("app-pack-btn-workspace:storyboard-pro"));
    const packNotice = await screen.findByTestId("app-pack-result");
    expect(packNotice.textContent).toContain("storyboard-pro-2.0.0.calcite-pkg");
    expect(packNotice.textContent).toContain("4.0 KB");

    // 3. Install `.calcite-pkg` via relative workspace path
    await user.click(screen.getByTestId("app-center-install-pkg-btn"));
    await user.type(screen.getByTestId("app-install-pkg-path"), ".calcite/exports/demo.calcite-pkg");
    await user.click(screen.getByTestId("app-install-pkg-submit-btn"));
    const installNotice = await screen.findByTestId("app-install-pkg-result");
    expect(installNotice.textContent).toContain("installed-demo");

    // 4. Scaffold new custom app via AppScaffoldModal
    await user.click(screen.getByTestId("app-center-scaffold-btn"));
    await screen.findByTestId("app-scaffold-modal");
    expect(container.querySelectorAll("select")).toHaveLength(0);

    await user.click(screen.getByTestId("app-scaffold-template-document-viewer"));
    await user.type(screen.getByTestId("app-scaffold-name"), "Metrics Board");
    await user.type(screen.getByTestId("app-scaffold-requires-mcp"), "git-mcp");
    await user.click(screen.getByTestId("app-scaffold-submit-btn"));

    const successBox = await screen.findByTestId("app-scaffold-success");
    expect(successBox.textContent).toContain("metrics-board");

    await user.click(screen.getByTestId("app-scaffold-open-now-btn"));
    await waitFor(() => {
      expect(onOpenCustomApp).toHaveBeenCalledWith(
        expect.objectContaining({ id: "metrics-board", name: "Metrics Board" }),
      );
    });
  });

  it("gracefully renders offline note when /api/lsp/status returns 404", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/apps")) {
        return new Response(JSON.stringify({ ok: true, apps: [] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<PluginManagerPanel baseUrl="http://127.0.0.1:19420" authToken="tok-k2" />);
    await screen.findByTestId("app-center-lsp-offline");
    expect(screen.getByTestId("app-center-lsp-section")).toBeInTheDocument();
  });
});
