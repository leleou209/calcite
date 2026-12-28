import { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StructuredErrorInfo } from "@calcite/contract";
import { ImeInput } from "../../ui-kit/controls/ImeInput.tsx";
import { ErrorSurface } from "../../ui-kit/feedback/ErrorSurface.tsx";
import { NewGraphModal } from "../../shell/modals/NewGraphModal.tsx";
import { GraphManagementHub } from "../../features/graphs/GraphManagementHub.tsx";
import { ProjectModal } from "../../components/ProjectModal.tsx";
import { ConfirmDialog } from "../../components/ConfirmAction.tsx";
import { CollabTableModal } from "../../components/CollabTableModal.tsx";
import { ErrorBoundary } from "../../components/ErrorBoundary.tsx";
import { ProviderMenu } from "../../components/ProviderMenu.tsx";
import { NodeFocusStudio } from "../../components/NodeFocusStudio.tsx";
import { RunLaunch } from "../../features/runs/tabs/RunOverviewAndLaunchTab.tsx";
import { InteractionStore } from "../../store/interaction-store.ts";
import { ServerTruthStore } from "../../store/server-truth.ts";
import type { DaemonTransport } from "../../api/transport.ts";
import type { ModelCatalogItem, ProviderSummary, Topology } from "../../types.ts";
import { saveLocale } from "../../lib/i18n.ts";

function createMockTransport(rpcImpl?: (method: string, params?: unknown) => Promise<unknown>): DaemonTransport {
  const rpcSpy = vi.fn(async (method: string, params?: unknown): Promise<unknown> => {
    if (rpcImpl) return await rpcImpl(method, params);
    return [];
  });
  return {
    mode: "live",
    rpc: <T = unknown>(method: string, params?: unknown): Promise<T> => rpcSpy(method, params) as Promise<T>,
    subscribeRun: vi.fn(() => ({ close: vi.fn() })),
    subscribeGraph: vi.fn(() => ({ close: vi.fn() })),
    subscribeAssistant: vi.fn(() => ({ close: vi.fn() })),
  };
}

afterEach(() => {
  saveLocale("zh-CN");
});

describe("ImeInput", () => {
  it("blocks Enter commit during CJK composition and commits cleanly after compositionend", () => {
    const onCommit = vi.fn();
    const onCancel = vi.fn();

    function ControlledIme() {
      const [val, setVal] = useState("测试");
      return (
        <ImeInput
          data-testid="ime-field"
          value={val}
          onChange={setVal}
          onCommit={onCommit}
          onCancel={onCancel}
        />
      );
    }

    render(<ControlledIme />);
    const input = screen.getByTestId("ime-field");

    // Start composition -> Enter must NOT commit
    fireEvent.compositionStart(input);
    expect(input).toHaveAttribute("data-ime-composing", "true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCommit).not.toHaveBeenCalled();

    // End composition -> Enter MUST commit
    fireEvent.compositionEnd(input);
    expect(input).not.toHaveAttribute("data-ime-composing");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith("测试");

    // Escape invokes onCancel
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe("NewGraphModal validation, creation, and failure state retention", () => {
  function setupNewGraphModal(onCreate?: (id: string, title: string) => void | Promise<void>) {
    const transport = createMockTransport();
    const server = new ServerTruthStore().getSnapshot();
    const interactionStore = new InteractionStore();
    const close = vi.fn();
    const onRefresh = vi.fn(async () => undefined);
    const onGraphChange = vi.fn();
    const onConnect = vi.fn(async () => true);
    const onRunStarted = vi.fn();
    const createSpy = vi.fn(onCreate ?? (async () => undefined));

    render(
      <NewGraphModal
        transport={transport}
        server={server}
        interactionStore={interactionStore}
        close={close}
        onCreate={createSpy}
        onRefresh={onRefresh}
        onGraphChange={onGraphChange}
        onConnect={onConnect}
        onRunStarted={onRunStarted}
      />,
    );

    return { createSpy, close, onRefresh, onGraphChange, interactionStore };
  }

  it("blocks illegal filename characters with inline validation error, then submits valid name cleanly", async () => {
    const user = userEvent.setup();
    const { createSpy, close, onRefresh, onGraphChange } = setupNewGraphModal();

    const nameInput = screen.getByTestId("new-graph-name-input");
    const submitBtn = screen.getByRole("button", { name: "创建" });

    // Illegal filename "QA非法/名称"
    await user.clear(nameInput);
    await user.type(nameInput, "QA非法/名称");
    await user.click(submitBtn);

    const errBanner = screen.getByTestId("new-graph-error");
    expect(errBanner).toHaveAttribute("role", "alert");
    expect(errBanner.textContent).toMatch(/非法字符|illegal/i);
    expect(createSpy).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    // Valid name "Valid Pipeline"
    await user.clear(nameInput);
    await user.type(nameInput, "Valid Pipeline");
    await user.click(submitBtn);

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
    });
    expect(createSpy.mock.calls[0]?.[1]).toBe("Valid Pipeline");
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onGraphChange).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("retains modal open, displays inline error, and re-enables submit when onCreate rejects (wave3-l5 Fix 6)", async () => {
    const user = userEvent.setup();
    const { createSpy, close, interactionStore } = setupNewGraphModal(async () => {
      throw new Error("图包 已存在：g1");
    });

    const nameInput = screen.getByTestId("new-graph-name-input");
    const submitBtn = screen.getByRole("button", { name: "创建" });

    await user.clear(nameInput);
    await user.type(nameInput, "Duplicate Graph");
    await user.click(submitBtn);

    await waitFor(() => {
      expect(screen.getByTestId("new-graph-error")).toHaveTextContent("图包 已存在：g1");
    });
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(submitBtn).not.toBeDisabled();
    expect(interactionStore.getSnapshot().toast?.text).toBe("图包 已存在：g1");
  });

  it("renders active project tree context subtitle when project prop is provided", () => {
    const transport = createMockTransport();
    const server = new ServerTruthStore().getSnapshot();
    const interactionStore = new InteractionStore();
    render(
      <NewGraphModal
        transport={transport}
        server={server}
        interactionStore={interactionStore}
        project={{
          activeProjectId: "calcite-demo",
          activeWorkspaceDir: "C:/demo/projects/calcite-demo",
          projects: [
            {
              projectId: "calcite-demo",
              name: "calcite-demo",
              path: "C:/demo/projects/calcite-demo",
              git: true,
              gitBranch: "main",
              gitDirty: false,
            },
          ],
        }}
        close={vi.fn()}
        onRefresh={vi.fn(async () => undefined)}
        onGraphChange={vi.fn()}
        onConnect={vi.fn(async () => true)}
        onRunStarted={vi.fn()}
      />,
    );

    const ctx = screen.getByTestId("new-graph-project-context");
    expect(ctx).toHaveTextContent("项目「calcite-demo」 / 新建产线");
    expect(ctx).toHaveAttribute("title", "C:/demo/projects/calcite-demo");
    expect(screen.getByRole("dialog", { name: "新建产线" })).toBeInTheDocument();
  });
});

describe("Wave UX-1 Part D: GraphManagementHub & ProjectModal", () => {
  const sampleProject = {
    activeProjectId: "p-alpha",
    activeWorkspaceDir: "C:/work/alpha",
    projects: [
      {
        projectId: "p-alpha",
        name: "Alpha Project",
        path: "C:/work/alpha",
        git: true,
        gitBranch: "main",
        gitDirty: false,
      },
    ],
  };

  function makeHubServer() {
    const store = new ServerTruthStore();
    store.setConnection({ mode: "live", baseUrl: "http://127.0.0.1:19420", connected: true });
    store.setActiveGraph("g-1");
    return {
      ...store.getSnapshot(),
      workspaceGraphs: [
        { graphId: "g-1", name: "主力产线", version: 3, profileTags: ["engineering"] },
        { graphId: "g-2", name: "实验产线", version: 1, profileTags: ["draft"] },
      ],
      topology: {
        schemaVersion: 2 as const,
        id: "g-1",
        name: "主力产线",
        profileTags: ["engineering"],
        version: 3,
        maxLoopCount: 3,
        blackboard: {},
        nodes: {},
        edges: {},
      },
      versions: [{ version: 3, timestamp: 1700000000000, message: "v3" }],
      branches: [{ id: "main", name: "主线", createdAt: 1700000000000 }],
    };
  }

  it("GraphManagementHub renders tree breadcrumb, scope divider, de-bannered gallery, and inline pipeline switcher on versions/branches", () => {
    const transport = createMockTransport(async () => []);
    const interactionStore = new InteractionStore();
    const server = makeHubServer();
    const onGraphChange = vi.fn();
    const onSubpage = vi.fn();

    const { rerender } = render(
      <GraphManagementHub
        transport={transport}
        server={server}
        interactionStore={interactionStore}
        project={sampleProject}
        activeSubpage="gallery"
        onRefresh={vi.fn(async () => undefined)}
        onRefreshGraphs={vi.fn(async () => undefined)}
        onGraphChange={onGraphChange}
        onSubpage={onSubpage}
      />,
    );

    expect(screen.getByTestId("graph-hub-breadcrumb")).toHaveTextContent("Alpha Project");
    expect(screen.getByTestId("graph-hub-breadcrumb")).toHaveTextContent("全部产线");
    expect(screen.queryByTestId("project-strip")).toBeNull();
    expect(screen.queryByTestId("onboarding-checklist")).toBeNull();
    expect(document.querySelector(".graph-hub-tab-sep")).not.toBeNull();

    // Per-card "版本与分支" selects pipeline and jumps to versions tab
    fireEvent.click(screen.getByTestId("gallery-versions-g-2"));
    expect(onGraphChange).toHaveBeenCalledWith("g-2");
    expect(onSubpage).toHaveBeenCalledWith("versions");

    // Versions tab shows inline pipeline switcher in breadcrumb + "当前产线：" subbar
    rerender(
      <GraphManagementHub
        transport={transport}
        server={server}
        interactionStore={interactionStore}
        project={sampleProject}
        activeSubpage="versions"
        onRefresh={vi.fn(async () => undefined)}
        onRefreshGraphs={vi.fn(async () => undefined)}
        onGraphChange={onGraphChange}
        onSubpage={onSubpage}
      />,
    );
    expect(screen.getByTestId("graph-hub-pipeline-select")).toHaveAttribute("data-value", "g-1");
    expect(screen.getByTestId("versions-page")).toHaveTextContent("当前产线：主力产线");

    // Branches tab shows inline pipeline switcher + compact branches subbar
    rerender(
      <GraphManagementHub
        transport={transport}
        server={server}
        interactionStore={interactionStore}
        project={sampleProject}
        activeSubpage="branches"
        onRefresh={vi.fn(async () => undefined)}
        onRefreshGraphs={vi.fn(async () => undefined)}
        onGraphChange={onGraphChange}
        onSubpage={onSubpage}
      />,
    );
    expect(screen.getByTestId("graph-hub-pipeline-select")).toBeInTheDocument();
    expect(screen.getByTestId("branches-subbar")).toHaveTextContent("当前产线：主力产线 · 活跃分支：主线");
  });

  it("ProjectModal displays pipeline & custom prefab counts pill, removes redundant prose, and preserves disk-safety guarantee", () => {
    const transport = createMockTransport(async () => ({}));
    render(
      <ProjectModal
        transport={transport}
        project={sampleProject}
        graphCount={4}
        customPrefabCount={2}
        onClose={vi.fn()}
        onProjectChanged={vi.fn()}
      />,
    );

    const modal = screen.getByTestId("project-modal");
    expect(screen.getByTestId("project-active-counts")).toHaveTextContent("4 条产线 · 2 个项目预制件");
    expect(modal).toHaveTextContent("绝不删除你磁盘上的任何文件");
    expect(modal).not.toHaveTextContent("切项目 = 换一套图谱");
    expect(modal).not.toHaveTextContent("方解石当前正在操作上面这个真实文件夹");
    expect(modal).not.toHaveTextContent("所有文件读写仅限当前选定目录");
  });
});

describe("ConfirmDialog, ErrorSurface, and ErrorBoundary", () => {
  it("ConfirmDialog renders details, confirms, and cancels via Escape and backdrop", () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();

    render(
      <ConfirmDialog
        request={{
          title: "重置配置？",
          message: "确认后将恢复默认值。",
          detail: "scope=canvas",
          confirmLabel: "重置",
          cancelLabel: "保留",
          tone: "warn",
          onConfirm,
        }}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    const dialog = screen.getByTestId("confirm-dialog");
    expect(dialog).toHaveTextContent("重置配置？");
    expect(dialog).toHaveTextContent("scope=canvas");

    fireEvent.mouseDown(dialog);
    expect(onCancel).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByTestId("confirm-dialog-confirm"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("ConfirmDialog localizes default Cancel/Confirm in en-US (zero CJK) and sets data-tone='danger'", () => {
    act(() => {
      saveLocale("en-US");
    });
    const onCancel = vi.fn();
    const onConfirm = vi.fn();

    render(
      <ConfirmDialog
        request={{
          title: "Delete Graph?",
          message: "This permanently removes the selected graph.",
          tone: "danger",
          onConfirm,
        }}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    const cancelBtn = screen.getByTestId("confirm-dialog-cancel");
    const confirmBtn = screen.getByTestId("confirm-dialog-confirm");
    expect(cancelBtn).toHaveTextContent("Cancel");
    expect(confirmBtn).toHaveTextContent("Confirm");
    expect(confirmBtn).toHaveAttribute("data-tone", "danger");
    expect(screen.getByTestId("confirm-dialog").textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("ErrorSurface displays structured bilingual copy, triggers recovery action, and toggles technical detail", () => {
    const onRecovery = vi.fn();
    const errInfo: StructuredErrorInfo = {
      code: "MODEL_NOT_CONFIGURED",
      source: { graphId: "g_demo", nodeUid: "n_worker" },
      userMessage: "请先在设置中配置可用模型",
      userMessageEn: "Configure an available model in Settings first",
      rawDetail: "HTTP 422: provider key missing for openai",
      recovery: {
        action: "open_settings_model",
        label: "前往设置",
        labelEn: "Open Settings",
      },
    };

    const { rerender } = render(<ErrorSurface error={errInfo} onRecoveryAction={onRecovery} />);
    const surface = screen.getByTestId("error-surface");
    expect(surface).toHaveAttribute("role", "alert");
    expect(surface).toHaveAttribute("data-error-code", "MODEL_NOT_CONFIGURED");
    expect(surface).toHaveTextContent("请先在设置中配置可用模型");
    expect(surface).not.toHaveTextContent("HTTP 422: provider key missing");

    fireEvent.click(screen.getByRole("button", { name: "前往设置" }));
    expect(onRecovery).toHaveBeenCalledWith("open_settings_model", undefined);

    fireEvent.click(screen.getByRole("button", { name: "技术详情" }));
    expect(surface).toHaveTextContent("HTTP 422: provider key missing");

    act(() => {
      saveLocale("en-US");
    });
    rerender(<ErrorSurface error={errInfo} onRecoveryAction={onRecovery} />);
    expect(surface).toHaveTextContent("Configure an available model in Settings first");
    expect(screen.getByRole("button", { name: "Open Settings" })).toBeInTheDocument();
  });

  it("ErrorBoundary catches child render exception and recovers cleanly on Retry", () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let shouldThrow = true;

    function FlakyPane() {
      if (shouldThrow) throw new Error("Simulated pane crash");
      return <div data-testid="recovered-pane">Pane Healthy</div>;
    }

    const onReset = vi.fn();
    render(
      <ErrorBoundary scope="pane" onReset={onReset}>
        <FlakyPane />
      </ErrorBoundary>,
    );

    const fallback = screen.getByTestId("pane-error-boundary");
    expect(fallback).toHaveAttribute("role", "alert");
    expect(fallback).toHaveTextContent("当前标签页渲染遇到异常");

    shouldThrow = false;
    fireEvent.click(screen.getByRole("button", { name: "重试恢复" }));
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("recovered-pane")).toHaveTextContent("Pane Healthy");

    consoleErrorSpy.mockRestore();
  });
});

describe("Real behavioral replacements for wave3-l5 regressions", () => {
  it("ProviderMenu shows ready/custom providers on main screen and filters unconfigured built-ins in AddProviderModal", async () => {
    const user = userEvent.setup();
    const transport = createMockTransport();
    const providers: ProviderSummary[] = [
      {
        id: "anthropic",
        name: "Anthropic",
        kind: "builtin",
        configured: true,
        modelCount: 1,
        keyMask: "sk-ant-***",
        enabledModelIds: ["claude-sonnet-4"],
      },
      {
        id: "deepseek",
        name: "DeepSeek",
        kind: "builtin",
        configured: false,
        modelCount: 1,
        enabledModelIds: ["deepseek-chat"],
      },
      {
        id: "local-relay",
        name: "Local Relay",
        kind: "custom",
        configured: false,
        modelCount: 1,
        enabledModelIds: ["llama-3"],
      },
    ];
    const models: ModelCatalogItem[] = [
      {
        id: "claude-sonnet-4",
        name: "Claude Sonnet 4",
        providerId: "anthropic",
        configured: true,
        loaded: true,
        contextWindow: 200000,
        maxTokens: 16384,
        reasoning: true,
      },
    ];

    render(
      <ProviderMenu
        transport={transport}
        providers={providers}
        models={models}
        defaults={{ defaultProviderId: "anthropic", defaultModelId: "claude-sonnet-4" }}
        sectionMode="providers-only"
      />,
    );

    const catalog = screen.getByTestId("provider-catalog-section");
    // Ready builtin + custom appear on main screen; unconfigured builtin "deepseek" does NOT clutter main screen
    expect(catalog.querySelector('[data-provider-id="anthropic"]')).not.toBeNull();
    expect(catalog.querySelector('[data-provider-id="local-relay"]')).not.toBeNull();
    expect(catalog.querySelector('[data-provider-id="deepseek"]')).toBeNull();

    // Opening AddProviderModal and searching "deepseek" reveals and expands it cleanly
    await user.click(screen.getByTestId("open-add-provider-modal"));
    const modal = screen.getByTestId("add-provider-modal");
    const searchInput = screen.getByTestId("add-provider-search");
    await user.type(searchInput, "deepseek");

    const rows = modal.querySelectorAll('[data-testid="add-provider-row"]');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("DeepSeek");

    await user.click(rows[0]!);
    expect(modal.querySelector('input[type="password"]')).not.toBeNull();
  });

  it("NodeFocusStudio closes ONLY when root backdrop is clicked, never on inner topbar/grid click", async () => {
    const transport = createMockTransport(async () => []);
    const interactionStore = new InteractionStore();
    interactionStore.openFocusNode("n_eng");

    const topology: Topology = {
      schemaVersion: 2,
      id: "g_focus",
      name: "Focus Graph",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: {
        n_eng: {
          uid: "n_eng",
          primitive: "worker",
          lifecycle: "active",
          execMode: "active",
          overrides: { label: "工程师节点", persona: "写代码" },
        },
      },
      edges: {},
    };
    const server = new ServerTruthStore().getSnapshot();

    render(
      <NodeFocusStudio
        server={{
          activeBranchId: server.activeBranchId,
          activeRunView: null,
          providers: [],
          models: [],
          slotMetaMap: {},
          blackboard: {},
          workspaceGraphs: [],
        }}
        topology={topology}
        prefabs={[]}
        transport={transport}
        interactionStore={interactionStore}
        onRefresh={vi.fn(async () => undefined)}
        onOpenSettings={vi.fn()}
      />,
    );

    const studio = screen.getByTestId("node-focus-studio");
    const innerGrid = studio.querySelector(".focus-grid");
    const innerTopbar = studio.querySelector(".focus-topbar");
    expect(innerGrid).not.toBeNull();
    expect(innerTopbar).not.toBeNull();

    // Inner clicks MUST NOT close the studio
    fireEvent.click(innerTopbar!);
    expect(interactionStore.getSnapshot().focusNodeUid).toBe("n_eng");
    fireEvent.click(innerGrid!);
    expect(interactionStore.getSnapshot().focusNodeUid).toBe("n_eng");

    // Clicking the root backdrop directly MUST close the studio
    fireEvent.click(studio);
    await waitFor(() => {
      expect(interactionStore.getSnapshot().focusNodeUid).toBeNull();
    });
  });

  it("RunLaunch starts with an empty goal in Live mode (blocks empty submit) and pre-fills sample goal in Demo mode", async () => {
    const rpcCalls: string[] = [];
    const transport = createMockTransport(async (method) => {
      rpcCalls.push(method);
      return {};
    });
    const interactionStore = new InteractionStore();
    const liveServer = new ServerTruthStore();
    liveServer.setConnection({ mode: "live", baseUrl: "http://127.0.0.1:19420", connected: true });
    liveServer.setActiveGraph("g_live");
    const onRunStarted = vi.fn();

    const { unmount } = render(
      <RunLaunch
        transport={transport}
        server={liveServer.getSnapshot()}
        interactionStore={interactionStore}
        onRefresh={vi.fn(async () => undefined)}
        onGraphChange={vi.fn()}
        onRunStarted={onRunStarted}
      />,
    );

    const liveGoal = screen.getByTestId("launch-goal-input");
    expect(liveGoal).toHaveClass("is-empty");
    expect(liveGoal.querySelector('[data-md-mode="empty"]')).not.toBeNull();

    // Clicking Launch with an empty goal in Live mode must show inline error and NOT call run.start or onRunStarted
    fireEvent.click(screen.getByTestId("launch-start-btn"));
    expect(screen.getByTestId("launch-goal-error")).toHaveAttribute("role", "alert");
    expect(onRunStarted).not.toHaveBeenCalled();
    expect(rpcCalls).not.toContain("run.start");
    unmount();

    const demoServer = new ServerTruthStore();
    demoServer.setConnection({ mode: "demo", baseUrl: "demo://workspace", connected: true });
    demoServer.setActiveGraph("g_demo");

    render(
      <RunLaunch
        transport={transport}
        server={demoServer.getSnapshot()}
        interactionStore={interactionStore}
        onRefresh={vi.fn(async () => undefined)}
        onGraphChange={vi.fn()}
        onRunStarted={vi.fn()}
      />,
    );

    const demoGoal = screen.getByTestId("launch-goal-input");
    expect(demoGoal).not.toHaveClass("is-empty");
    expect(demoGoal.textContent).toContain("portcheck");
  });

  it("CollabTableModal renders daemon seed schema in en-US with ZERO CJK characters and updates sidebar row count on add/delete", async () => {
    act(() => {
      saveLocale("en-US");
    });

    const seedDoc = {
      id: "project-collab-board",
      name: "项目协同与产物跟踪表",
      columns: [
        { id: "title", name: "事项 / 资产名称", type: "text" as const },
        { id: "status", name: "状态", type: "status" as const, options: ["待办", "进行中", "待验收", "已完成", "需返工"] },
        { id: "owner", name: "负责人 / Agent", type: "owner" as const },
        { id: "artifact", name: "关联产物 / 路径", type: "link" as const },
        { id: "notes", name: "协同批注", type: "text" as const },
      ],
      rows: [
        {
          id: "row_seed_1",
          cells: {
            title: "初始化工作区与核心任务拆解",
            status: "需返工",
            owner: "主控 Agent",
            artifact: "@workspace",
            notes: "可直接在此行补充需求或验收结论，人类与监督 Agent 共享可见。",
          } as Record<string, string | number | boolean>,
          updatedAt: 1,
          updatedBy: "system",
        },
      ],
      updatedAt: 1,
    };

    let currentDoc = { ...seedDoc, rows: [...seedDoc.rows] };
    const transport = createMockTransport(async (method, params) => {
      if (method === "collab_table.list") {
        return {
          tables: [
            {
              id: currentDoc.id,
              name: currentDoc.name,
              columnCount: currentDoc.columns.length,
              rowCount: currentDoc.rows.length,
              updatedAt: currentDoc.updatedAt,
            },
          ],
        };
      }
      if (method === "collab_table.get") return currentDoc;
      if (method === "collab_table.upsert_row") {
        const p = params as { cells: Record<string, string | number | boolean> };
        currentDoc = {
          ...currentDoc,
          rows: [...currentDoc.rows, { id: `row_${currentDoc.rows.length + 1}`, cells: p.cells, updatedAt: Date.now(), updatedBy: "human" }],
        };
        return currentDoc;
      }
      if (method === "collab_table.delete_row") {
        const p = params as { rowId: string };
        currentDoc = {
          ...currentDoc,
          rows: currentDoc.rows.filter((r) => r.id !== p.rowId),
        };
        return currentDoc;
      }
      return {};
    });

    const onActiveTableChange = vi.fn();
    render(
      <CollabTableModal
        open
        inline
        transport={transport}
        onClose={vi.fn()}
        onActiveTableChange={onActiveTableChange}
      />,
    );

    const modal = screen.getByTestId("collab-table-modal");
    await waitFor(() => {
      expect(modal.textContent).toContain("Item / Asset");
    });

    // Verify all seed schema headers, title, status, and seed cell inputs contain ZERO CJK characters
    expect(modal.textContent).toContain("Project Collaboration & Artifact Tracker");
    expect(modal.textContent).toContain("Owner / Agent");
    expect(modal.textContent).toContain("Artifact / Path");
    expect(modal.textContent).toContain("Needs Rework");
    expect(modal.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    for (const inputEl of Array.from(modal.querySelectorAll<HTMLInputElement>("input[type='text']"))) {
      expect(inputEl.value).not.toMatch(/[\u4e00-\u9fff]/);
    }
    expect(onActiveTableChange).toHaveBeenCalledWith({
      id: "project-collab-board",
      name: "项目协同与产物跟踪表",
    });

    // Adding a row immediately updates left sidebar row count from 1 rows -> 2 rows
    const sidebarItem = screen.getByTestId("collab-table-item-project-collab-board");
    expect(sidebarItem.textContent).toContain("1 rows · 5 cols");
    fireEvent.click(screen.getByTestId("collab-table-add-row-btn"));
    await waitFor(() => {
      expect(sidebarItem.textContent).toContain("2 rows · 5 cols");
    });

    // Deleting a row immediately decrements left sidebar row count back to 1 rows
    const deleteBtns = screen.getAllByRole("button", { name: "Delete row" });
    fireEvent.click(deleteBtns[deleteBtns.length - 1]!);
    await waitFor(() => {
      expect(sidebarItem.textContent).toContain("1 rows · 5 cols");
    });
  });
});
