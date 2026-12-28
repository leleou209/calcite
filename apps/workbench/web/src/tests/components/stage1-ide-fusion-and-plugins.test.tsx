import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getIdeEmbedMode,
  getIdeHostConfig,
  ideOpenDiff,
  ideSwitchMode,
  ideSyncDiagnostics,
  isIdeHostMode,
  resetIdeHostBridgeForTests,
} from "../../api/ide-host-bridge.ts";
import type { DaemonTransport } from "../../api/transport.ts";
import { ToolsMcpMenu } from "../../components/ToolsMcpMenu.tsx";
import { IdeFusionStrip } from "../../shell/IdeFusionStrip.tsx";
import {
  AssistantIdeContextChip,
  toAssistantIdeEditorContext,
} from "../../features/assistant/AssistantIdeContextChip.tsx";
import { NodePluginRuntimeSection } from "../../units/inspector/sections/NodePluginRuntimeSection.tsx";
import { PluginManagerPanel } from "../../features/plugins/PluginManagerPanel.tsx";
import { readBuiltinComponentsPrefs } from "../../lib/builtin-components-prefs.ts";
import { readWorkbenchModulesPrefs } from "../../lib/canvas-prefs.ts";
import { UX2_POPULAR_PREFAB_ORDER } from "../../lib/quick-wire-priorities.ts";
import { isBuiltinAppEnabled } from "../../shell/workbench-kernel.ts";

interface MutableIdeWindow {
  __CALCITE_IDE_HOST__?: Record<string, unknown>;
  acquireVsCodeApi?: () => { postMessage: (msg: unknown) => void };
}

function setIdeHostGlobal(
  host: Record<string, unknown> | undefined,
  postMessageSpy?: ReturnType<typeof vi.fn>,
): void {
  const win = window as unknown as MutableIdeWindow;
  if (host) {
    win.__CALCITE_IDE_HOST__ = host;
  } else {
    delete win.__CALCITE_IDE_HOST__;
  }
  if (postMessageSpy) {
    win.acquireVsCodeApi = () => ({ postMessage: postMessageSpy });
  } else {
    delete win.acquireVsCodeApi;
  }
}

afterEach(() => {
  setIdeHostGlobal(undefined);
  resetIdeHostBridgeForTests();
  window.history.replaceState({}, "", "/");
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("Route B Stage 1: CalciteHostBridge & IdeFusionStrip", () => {
  it("stays strictly inert in standalone mode and activates on __CALCITE_IDE_HOST__ or query params", () => {
    expect(isIdeHostMode()).toBe(false);
    expect(getIdeHostConfig()).toBeNull();
    expect(getIdeEmbedMode()).toBe("full");
    expect(ideSwitchMode("split")).toBe(false);

    const postMessageSpy = vi.fn();
    setIdeHostGlobal({ kind: "vscode", embedMode: "canvas", graphId: "g_ide" }, postMessageSpy);
    expect(isIdeHostMode()).toBe(true);
    expect(getIdeEmbedMode()).toBe("canvas");
    expect(getIdeHostConfig()?.graphId).toBe("g_ide");

    expect(ideSyncDiagnostics({ graphId: "g_ide", issues: [{ code: "E1", severity: "error", message: "Missing model" }] })).toBe(true);
    expect(ideOpenDiff({ title: "Worktree Diff", runId: "r1" })).toBe(true);
    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: "calcite:ide:diagnostics_sync", graphId: "g_ide" }),
    );
    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: "calcite:ide:open_diff", runId: "r1" }),
    );
  });

  it("renders IdeFusionStrip and emits calcite:ide:switch_mode on mode click", async () => {
    const user = userEvent.setup();
    const postMessageSpy = vi.fn();
    setIdeHostGlobal({ kind: "vscode", embedMode: "canvas" }, postMessageSpy);

    render(
      <IdeFusionStrip
        locale="en-US"
        activeMode="canvas"
        title="Agent Pipeline"
        readinessOk={true}
      />,
    );

    expect(screen.getByTestId("ide-fusion-strip")).toBeInTheDocument();
    await user.click(screen.getByTestId("ide-mode-btn-split"));
    expect(postMessageSpy).toHaveBeenCalledWith({
      type: "calcite:ide:switch_mode",
      mode: "split",
    });
  });
});

describe("Route B Stage 1: AssistantIdeContextChip reactive editor context", () => {
  it("renders live active editor context chip, toggles attachment, and builds bounded payload", async () => {
    const user = userEvent.setup();
    const postMessageSpy = vi.fn();
    setIdeHostGlobal({ kind: "vscode", embedMode: "assistant" }, postMessageSpy);

    const onToggle = vi.fn();
    render(<AssistantIdeContextChip locale="en-US" attached={true} onToggleAttached={onToggle} />);
    expect(screen.queryByTestId("assistant-ide-editor-context-chip")).toBeNull();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "calcite:host:editor_context",
            filePath: "src/runtime/executor.ts",
            languageId: "typescript",
            selectionText: "export function runStep() {}",
            selectionRange: { startLine: 12, endLine: 28 },
            diagnostics: [{ message: "Unused var", severity: "warning", line: 15 }],
          },
        }),
      );
    });

    const chip = await screen.findByTestId("assistant-ide-editor-context-chip");
    expect(chip.textContent).toContain("executor.ts");
    expect(chip.textContent).toContain("L12-28");
    expect(screen.getByTestId("assistant-ide-ctx-diag-count").textContent).toContain("1");

    await user.click(screen.getByTestId("assistant-ide-ctx-toggle-btn"));
    expect(onToggle).toHaveBeenCalledWith(false);

    const payload = toAssistantIdeEditorContext(
      {
        filePath: "src/runtime/executor.ts",
        selectionRange: { startLine: 12, endLine: 28 },
        selectionText: "x".repeat(4500),
      },
      true,
    );
    expect(payload?.startLine).toBe(12);
    expect(payload?.endLine).toBe(28);
    expect(payload?.selectionText?.length).toBe(3000);
    expect(toAssistantIdeEditorContext(payload ?? null, false)).toBeUndefined();
  });
});

describe("Route B Stage 1: NodePluginRuntimeSection (Codex & 0-LLM MCP Node) + Quick-Wire Priorities", () => {
  it("includes builtin:agent-codex and builtin:mcp-tool-node in popular prefab ordering", () => {
    expect(UX2_POPULAR_PREFAB_ORDER).toContain("builtin:agent-codex");
    expect(UX2_POPULAR_PREFAB_ORDER).toContain("builtin:mcp-tool-node");
  });

  it("edits externalAgent command/timeout and mcpToolNode argMapping without native dropdown tags", async () => {
    const user = userEvent.setup();
    const onChangeExt = vi.fn();
    const onChangeMcp = vi.fn();

    const { container } = render(
      <NodePluginRuntimeSection
        locale="en-US"
        prefabId="builtin:agent-codex"
        externalAgent={{ enabled: true, protocol: "codex-jsonl", command: "codex", sandboxMode: "workspace-write" }}
        mcpToolNode={{ enabled: true, serverId: "github", toolName: "list_issues", argMapping: {} }}
        mcpCatalog={[{ id: "github", name: "GitHub MCP", enabled: true, cachedTools: [{ name: "list_issues" }] }]}
        onChangeExternalAgent={onChangeExt}
        onChangeMcpToolNode={onChangeMcp}
      />,
    );

    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(screen.getByTestId("inspector-external-agent-card")).toBeInTheDocument();
    expect(screen.getByTestId("inspector-mcp-tool-node-card")).toBeInTheDocument();

    await user.type(screen.getByTestId("mcp-node-map-key-input"), "query");
    await user.click(screen.getByTestId("mcp-node-map-add-btn"));
    expect(onChangeMcp).toHaveBeenCalledWith(
      expect.objectContaining({ argMapping: { query: "input" } }),
      { immediate: true },
    );
  });
});

describe("Stage K0: Unified Calcite App Center (/api/apps, App Spec v2, MCP Separation & Built-in Catalog)", () => {
  it("loads /api/apps, displays separation notice + Spec v2 + requiresMcp, toggles trust via /api/apps/trust, and syncs built-in app toggles", async () => {
    const user = userEvent.setup();
    const onOpenMcpCenter = vi.fn();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/apps") && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            ok: true,
            apps: [
              {
                id: "builtin:codex-agent",
                name: "Codex Agent",
                version: "2.0.0",
                apiVersion: "2",
                kind: "builtin",
                description: "Official OpenAI Codex CLI external agent runtime",
                permissions: ["exec", "fs:read", "fs:write", "ui:surface"],
                requiresMcp: ["git-mcp"],
                trusted: false,
                probe: { available: true, command: "codex", version: "0.24.0" },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/apps/trust")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { container } = render(
      <PluginManagerPanel
        baseUrl="http://127.0.0.1:19420"
        authToken="test-tok"
        onOpenMcpCenter={onOpenMcpCenter}
      />,
    );

    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(screen.getByTestId("app-center-mcp-separation-notice")).toBeInTheDocument();
    expect(screen.queryByTestId("plugin-import-vscode-mcp-btn")).toBeNull();

    await user.click(screen.getByTestId("app-center-open-mcp-btn"));
    expect(onOpenMcpCenter).toHaveBeenCalledTimes(1);

    await screen.findByTestId("plugin-card-builtin:codex-agent");
    expect(screen.getByTestId("app-spec-badge-builtin:codex-agent").textContent).toContain("Spec v2");
    expect(screen.getByTestId("app-requires-mcp-builtin:codex-agent").textContent).toContain("git-mcp");
    expect(screen.getByTestId("plugin-probe-builtin:codex-agent").textContent).toContain("0.24.0");

    await user.click(screen.getByTestId("plugin-trust-toggle-builtin:codex-agent"));
    await waitFor(() => {
      expect(screen.getByTestId("plugin-trust-toggle-builtin:codex-agent")).toHaveAttribute("aria-pressed", "true");
    });

    // Built-in core badge & detachable catalog toggles
    expect(screen.getByTestId("builtin-app-core-badge-builtin:flow-canvas")).toBeInTheDocument();

    await user.click(screen.getByTestId("module-toggle-mission-room"));
    expect(readWorkbenchModulesPrefs().showMissionRoom).toBe(false);

    await user.click(screen.getByTestId("builtin-app-toggle-builtin:browser"));
    expect(readBuiltinComponentsPrefs().browser.enabled).toBe(false);
    expect(isBuiltinAppEnabled("builtin:browser")).toBe(false);

    await user.click(screen.getByTestId("builtin-app-toggle-builtin:triggers"));
    expect(isBuiltinAppEnabled("builtin:triggers")).toBe(false);

    // Filter pills switch categories cleanly
    await user.click(screen.getByTestId("app-center-filter-editor"));
    expect(screen.getByTestId("builtin-app-card-builtin:code-editor")).toBeInTheDocument();
    expect(screen.queryByTestId("builtin-app-card-builtin:flow-canvas")).toBeNull();
  });
});

describe("Stage K0: ToolsMcpMenu workspace MCP config import (/api/mcp/import-config)", () => {
  it("imports workspace MCP config file cleanly inside Tools & MCP and refreshes server list", async () => {
    const user = userEvent.setup();
    const rpcMock = vi.fn(async (method: string) => {
      if (method === "tools.list") {
        return { builtinTools: [], presets: [], mcpServers: [], cliToolKits: [] };
      }
      if (method === "desktop.status") {
        return { enabled: false, emergencyStopped: false };
      }
      return {};
    });
    const transport: DaemonTransport = {
      mode: "live",
      rpc: rpcMock as DaemonTransport["rpc"],
      subscribeRun: () => ({ close: () => undefined }),
      subscribeGraph: () => ({ close: () => undefined }),
      subscribeAssistant: () => ({ close: () => undefined }),
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/mcp/import-config")) {
        return new Response(
          JSON.stringify({ ok: true, appliedCount: 2, servers: [{ id: "fs" }, { id: "git" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ToolsMcpMenu
        transport={transport}
        baseUrl="http://127.0.0.1:19420"
        authToken="test-tok"
      />,
    );

    const importBtn = await screen.findByTestId("mcp-import-config-btn");
    await user.click(importBtn);
    const notice = await screen.findByTestId("mcp-import-config-result");
    expect(notice.textContent).toContain("2");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:19420/api/mcp/import-config",
      expect.objectContaining({ method: "POST" }),
    );
  });
});
