/**
 * Regression & Unit Tests for Wave Optimization:
 * - Dark mode (`dataset.colorScheme` + live `useThemePrefs`), Office 401 auth, CodeMirror undo stability & LSP cleanup
 * - Unsaved-edit protection (`onDirtyChange` wiring, dirty-only close confirmation, Ebook clear/no-overwrite, React 18 updater purity)
 * - Assistant draft restore, draft-applied proposal undo + `onTopologyApplied`, and `React.memo` streaming perf
 * - OpenUI ErrorBoundary, strict `isResolvedNode` validation, `runKind: "trial"`, and `key=value` param confirmation
 * - Blind-spot frontend subsystems (Mission Room, Account Channels, Collab Table, Triggers, Knowledge, Vault, Browser Dock)
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import type { DaemonTransport } from "../api/transport.ts";
import { formatOpenUiPatchPreview, tryHandleDirectOpenUiAction } from "../features/assistant/openui-direct-actions.ts";
import {
  clearDraftProposalSnapshots,
  deleteDraftProposalSnapshot,
  getDraftProposalSnapshot,
  hasDraftProposalSnapshot,
  recordDraftProposalSnapshot,
} from "../features/assistant/useAssistantProposalActions.ts";
import { diffTopologiesToOps } from "../lib/port-wiring.ts";
import { InteractionStore } from "../store/interaction-store.ts";
import type { Topology } from "../types.ts";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

function readSrc(rel: string): string {
  return readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
}

function makeTopology(label: string, extraNode = false): Topology {
  return {
    schemaVersion: 2,
    id: "g_opt",
    name: "Test Pipeline",
    profileTags: [],
    version: 3,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      n1: {
        uid: "n1",
        primitive: "worker",
        overrides: { label },
        lifecycle: "active",
        execMode: "active",
      },
      ...(extraNode
        ? {
            n2: {
              uid: "n2",
              primitive: "worker",
              overrides: { label: "Added Worker" },
              lifecycle: "active",
              execMode: "active",
            },
          }
        : {}),
    },
    edges: {},
  };
}

describe("Task 1: Dark Mode, Office 401 Auth & CodeMirror Undo Stack", () => {
  it("uses dataset.colorScheme (never themeScheme) in Excalidraw & Markdown and subscribes Excalidraw to useThemePrefs", () => {
    const excalidraw = readSrc("components/ExcalidrawStudioPane.tsx");
    assert.doesNotMatch(excalidraw, /dataset\.themeScheme/);
    assert.match(excalidraw, /dataset\.colorScheme/);
    assert.match(excalidraw, /useThemePrefs\(\)/);

    const md = readSrc("features/workbench-dock/MarkdownDocumentSurface.tsx");
    assert.doesNotMatch(md, /dataset\.themeScheme/);
    assert.match(md, /dataset\.colorScheme/);
  });

  it("threads authToken through EditorWorkbenchSurface -> OfficeStudioPane -> OfficeExcelEditorPane for authenticated writes", () => {
    const surface = readSrc("features/workbench-dock/EditorWorkbenchSurface.tsx");
    assert.match(surface, /<LazyOfficeStudioPane[\s\S]*authToken=\{authToken\}/);

    const studio = readSrc("components/OfficeStudioPane.tsx");
    assert.match(studio, /authToken\?:\s*string/);
    assert.match(studio, /client\.writeWorkspaceTextFile\(|token:\s*authToken/);
    assert.match(studio, /<OfficeExcelEditorPane[\s\S]*authToken=\{authToken\}/);

    const excel = readSrc("features/editors/OfficeExcelEditorPane.tsx");
    assert.match(excel, /authToken\?:\s*string/);
    assert.match(excel, /client\.writeWorkspaceTextFile\(|token:\s*authToken/);
  });

  it("keeps Monaco Editor intact across topology updates via completionSourceRef and clears stale LSP diagnostics", () => {
    const code = readSrc("features/workbench-dock/CodeDocumentSurface.tsx");
    assert.match(code, /const completionSourceRef = useRef\(completionSource\)/);
    assert.match(code, /completionSourceRef\.current\(req\)/);
    assert.match(code, /LazyMonacoCodeMount/);
    const mount = readSrc("features/editor-kernels/MonacoCodeMount.tsx");
    const mountEffectMatch = mount.match(/monaco\.editor\.create\([\s\S]*?\}, \[([^\]]+)\]\);/);
    assert.ok(mountEffectMatch, "Expected Monaco editor creation useEffect");
    assert.doesNotMatch(mountEffectMatch[1]!, /\bonRequestCompletions\b/, "Monaco mount effect must not depend on onRequestCompletions");
    assert.match(code, /workbenchKernel\.publishActiveContext\(\{[^}]*diagnostics:\s*\[\]/);
  });
});

describe("Task 2: Unsaved-Edit Protection, Ebook Safety & Pure React Updaters", () => {
  it("wires onDirtyChange across OfficeStudioPane and all 4 editable Office panes, and gates dirty closes with ConfirmDialog", () => {
    const surface = readSrc("features/workbench-dock/EditorWorkbenchSurface.tsx");
    assert.match(surface, /useConfirmDialog\(\)/);
    assert.match(surface, /\{confirmDialog\.dialog\}/);
    assert.match(surface, /if \(dirtyDocs\.length === 0\)\s*\{\s*onConfirm\(\);\s*return;\s*\}/);
    assert.match(surface, /<LazyOfficeStudioPane[\s\S]*onDirtyChange=\{/);

    const studio = readSrc("components/OfficeStudioPane.tsx");
    assert.match(studio, /onDirtyChange\?:\s*\(dirty:\s*boolean\)\s*=>\s*void/);
    for (const pane of ["OfficeWordEditorPane", "OfficeExcelEditorPane", "OfficePptEditorPane", "OfficePdfEditorPane"]) {
      assert.match(studio, new RegExp(`<${pane}[\\s\\S]*?onDirtyChange=\\{onDirtyChange\\}`));
      const paneSrc = readSrc(`features/editors/${pane}.tsx`);
      assert.match(paneSrc, /onDirtyChange\?:\s*\(dirty:\s*boolean\)\s*=>\s*void/);
      assert.match(paneSrc, /onDirtyRef\.current\?\.\(/);
    }
  });

  it("adds search clear & docx collision avoidance to OfficeEbookReaderPane and avoids side-effects in setState updaters", () => {
    const ebook = readSrc("features/editors/OfficeEbookReaderPane.tsx");
    assert.match(ebook, /SearchInput/);
    assert.match(ebook, /clearTestId="ebook-search-clear"/);
    assert.match(ebook, /client\.listFiles\(/);
    assert.doesNotMatch(ebook, /setFontSizeState\(\(prev\)\s*=>[\s\S]*?onPersistedViewChange/);

    const md = readSrc("features/workbench-dock/MarkdownDocumentSurface.tsx");
    assert.doesNotMatch(md, /setTocOpenState\(\(prev\)\s*=>[\s\S]*?onPersistRef/);
  });
});

describe("Task 3: Assistant Draft Restore, Draft Proposal Undo & Memoized Streaming List", () => {
  it("restores draft outside frozenSelection, selects selectedNodeUid via selector, and evicts attachmentPreviews", () => {
    const drawer = readSrc("features/assistant/useAssistantDrawer.ts");
    assert.doesNotMatch(drawer, /\buseInteraction\(/);
    assert.match(drawer, /useInteractionSelector\(interactionStore,\s*\(s\)\s*=>\s*s\.selectedNodeUid\)/);
    assert.match(drawer, /evictAttachmentPreviews/);
    assert.match(drawer, /onAttachmentRemoved:\s*handleAttachmentRemoved/);

    // Verify rollback of optimisticMsgId/previousInput/previousPastedDocs/outgoingAttachments is NOT nested inside if (frozenSelection)
    const catchBlock = drawer.slice(drawer.indexOf("} catch (err) {"), drawer.indexOf("} finally { setBusy(false); }"));
    const frozenEnd = catchBlock.indexOf("if (frozenSelection)");
    const rollbackIdx = catchBlock.indexOf("setMessages((prev) => prev.filter((m) => m.id !== optimisticMsgId))");
    assert.ok(frozenEnd >= 0 && rollbackIdx > frozenEnd);
    const between = catchBlock.slice(frozenEnd, rollbackIdx);
    const openBraces = (between.match(/\{/g) ?? []).length;
    const closeBraces = (between.match(/\}/g) ?? []).length;
    assert.ok(closeBraces >= 1 && openBraces >= closeBraces, "rollback must run after if (frozenSelection) closes");
  });

  it("records, queries, bounds, and rolls back draft-applied proposal snapshots cleanly", () => {
    clearDraftProposalSnapshots();
    const before = makeTopology("Original");
    const after = makeTopology("Updated", true);

    recordDraftProposalSnapshot("g_opt", "prop_1", before);
    assert.equal(hasDraftProposalSnapshot("g_opt", "prop_1"), true);
    assert.equal(hasDraftProposalSnapshot("g_other", "prop_1"), false);

    // Snapshot is cloned (immune to external mutation)
    before.nodes.n1!.overrides.label = "Mutated";
    const snap = getDraftProposalSnapshot("g_opt", "prop_1");
    assert.equal(snap?.nodes.n1?.overrides.label, "Original");

    // Inverse ops computed via diffTopologiesToOps restore original label and archive added node
    const inverseOps = diffTopologiesToOps(after, snap!);
    assert.ok(inverseOps.some((op) => op.op === "patch_node_overrides" && op.uid === "n1"));
    assert.ok(inverseOps.some((op) => op.op === "archive_node" && op.uid === "n2"));

    deleteDraftProposalSnapshot("g_opt", "prop_1");
    assert.equal(hasDraftProposalSnapshot("g_opt", "prop_1"), false);
    clearDraftProposalSnapshots();

    const cardSrc = readSrc("features/assistant/AssistantProposalCard.tsx");
    assert.match(cardSrc, /data-testid="assistant-undo-btn"/);
    assert.match(cardSrc, /canUndoDraft/);

    const actionsSrc = readSrc("features/assistant/useAssistantProposalActions.ts");
    assert.match(actionsSrc, /onTopologyApplied\?:/);
    assert.match(actionsSrc, /diffTopologiesToOps\(currentTopology, draftSnapshot\)/);
  });

  it("memoizes per-message rows and expensive message parsers in AssistantMessageList", () => {
    const listSrc = readSrc("features/assistant/AssistantMessageList.tsx");
    assert.match(listSrc, /const AssistantMessageRow = memo\(/);
    assert.match(listSrc, /useMemo\(\s*\(\)\s*=>\s*\(message\.role === "user" \? parseGovernanceTurnPrompt\(message\.content\)/);
    assert.match(listSrc, /useMemo\(\s*\(\)\s*=>\s*\(message\.role === "user" && !govTurn \? parsePastedDocumentsFromMessage\(message\.content\)/);
  });
});

describe("Task 4: OpenUI Safety & Direct Actions", () => {
  it("dispatches run_trial with runKind: 'trial' and displays key=value preview in apply_node_params confirm", async () => {
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    const transport = {
      mode: "live",
      rpc: async (method: string, params?: unknown) => {
        rpcCalls.push({ method, params });
        return { ok: true, runId: "run_trial_1" };
      },
    } as unknown as DaemonTransport;

    const interactionStore = new InteractionStore();
    const confirmRequests: Array<{ title: string; message: string; detail?: string; onConfirm: () => void | Promise<void> }> = [];
    let refreshed = 0;

    const handledTrial = tryHandleDirectOpenUiAction(
      { action: "run_trial", value: { goal: "Smoke test" }, state: {} },
      {
        transport,
        interactionStore,
        confirmDialog: { ask: (req) => confirmRequests.push(req) },
        graphId: "g_opt",
        topology: makeTopology("Worker"),
        L: (_zh, en) => en,
        onRefresh: async () => { refreshed += 1; },
      },
    );
    assert.equal(handledTrial, true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(rpcCalls[0]?.method, "run.start");
    assert.deepEqual(rpcCalls[0]?.params, { graphId: "g_opt", runKind: "trial", goal: "Smoke test" });
    assert.equal((rpcCalls[0]?.params as Record<string, unknown>).mode, undefined);

    const preview = formatOpenUiPatchPreview({ model: "deepseek-chat", temperature: 0.2, retries: 2, a: 1, b: 2, c: 3 });
    assert.match(preview, /model="deepseek-chat"/);
    assert.match(preview, /temperature=0\.2/);
    assert.match(preview, /\+1$/);

    const handledParams = tryHandleDirectOpenUiAction(
      { action: "apply_node_params", value: { nodeUid: "n1", patch: { model: "deepseek-chat", maxCostUsd: 0.5 } }, state: {} },
      {
        transport,
        interactionStore,
        confirmDialog: { ask: (req) => confirmRequests.push(req) },
        graphId: "g_opt",
        topology: makeTopology("Worker"),
        L: (_zh, en) => en,
        onRefresh: async () => { refreshed += 1; },
      },
    );
    assert.equal(handledParams, true);
    assert.equal(confirmRequests.length, 1);
    assert.match(confirmRequests[0]!.message, /model="deepseek-chat"/);
    assert.match(confirmRequests[0]!.message, /maxCostUsd=0\.5/);
    assert.match(confirmRequests[0]!.detail ?? "", /model="deepseek-chat"/);

    await confirmRequests[0]!.onConfirm();
    assert.equal(rpcCalls[1]?.method, "graph.apply");
    assert.equal(refreshed, 1);
  });

  it("wraps CalciteOpenUiRenderer in an ErrorBoundary and validates resolved nodes strictly", () => {
    const renderer = readSrc("components/openui/CalciteOpenUiRenderer.tsx");
    assert.match(renderer, /class OpenUiErrorBoundary extends Component/);
    assert.match(renderer, /static getDerivedStateFromError\(\)/);
    assert.match(renderer, /<OpenUiErrorBoundary\b[\s\S]*fallback=\{props\.fallback \?\? null\}/);
    assert.match(renderer, /isResolvedNode\(active\.content\)/);

    const extra = readSrc("components/openui/OpenUiExtraWidgets.tsx");
    assert.match(extra, /export function isResolvedNode\(/);
    assert.match(extra, /typeof rec\.id !== "string"/);
    assert.match(extra, /typeof rec\.component !== "string"/);
    assert.match(extra, /Object\.getPrototypeOf\(p\)/);
    assert.match(extra, /!Array\.isArray\(rec\.children\)/);
    assert.match(extra, /isResolvedNode\(item\.content\)/);
  });
});

describe("Task 5: Blind-Spot Frontend Subsystems", () => {
  it("hardens Mission Room usage reset, domain switch stale-guard, pure BoardFeed useMemo, and Worktree discard confirm", () => {
    const room = readSrc("features/governance/mission/MissionRoomPage.tsx");
    assert.match(room, /refreshSeqRef/);
    assert.match(room, /setLiveUsageByOrder\(\{\}\)/);
    assert.match(room, /prevDomainKeyRef/);

    const wt = readSrc("features/governance/mission/MissionWorktreeSection.tsx");
    assert.match(wt, /useConfirmDialog\(\)/);
    assert.match(wt, /\{confirmDialog\.dialog\}/);
    assert.match(wt, /confirmDialog\.ask\(/);

    const feed = readSrc("features/governance/mission/MissionBoardFeed.tsx");
    const sf = ts.createSourceFile("MissionBoardFeed.tsx", feed, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let dateNowInMemo = false;
    const visit = (node: ts.Node, inMemo: boolean): void => {
      const nextInMemo =
        inMemo ||
        (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useMemo");
      if (
        nextInMemo &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.getText(sf) === "Date" &&
        node.expression.name.text === "now"
      ) {
        dateNowInMemo = true;
      }
      ts.forEachChild(node, (c) => visit(c, nextInMemo));
    };
    visit(sf, false);
    assert.equal(dateNowInMemo, false, "MissionBoardFeed must not call Date.now() inside useMemo");
  });

  it("hardens AccountChannelsSection polling, logout confirmation, and OAuth-only provider logout", () => {
    const acc = readSrc("components/AccountChannelsSection.tsx");
    assert.match(acc, /let alive = true;/);
    assert.match(acc, /let inFlight = false;/);
    assert.match(acc, /useConfirmDialog\(\)/);
    assert.match(acc, /\{confirmDialog\.dialog\}/);
    assert.match(acc, /export function collectOAuthLogoutProviderIds\(/);
    assert.match(acc, /m\.kind !== "api_key"/);
    assert.match(acc, /channel\.authType !== "api_key"/);
  });

  it("hardens CollabTableModal debounced writes, stale-response guard, and error notifications", () => {
    const tbl = readSrc("components/CollabTableModal.tsx");
    assert.match(tbl, /pendingCellPatchesRef/);
    assert.match(tbl, /cellTimersRef/);
    assert.match(tbl, /cellWriteSeqRef/);
    assert.match(tbl, /onBlur=\{\(\) => void flushRowPatch\(/);
    assert.match(tbl, /保存单元格失败/);
  });

  it("hardens TriggersHubPage, KnowledgeLibraryPage, and VaultWorkspacePage", () => {
    const triggers = readSrc("components/TriggersHubPage.tsx");
    assert.match(triggers, /useConfirmDialog\(\)/);
    assert.match(triggers, /\{confirmDialog\.dialog\}/);
    assert.match(triggers, /handledFocusNonceRef/);
    assert.match(triggers, /export function buildWebhookCurlExample\(/);
    assert.match(triggers, /header_token/);
    assert.match(triggers, /hmac_sha256/);

    const kb = readSrc("components/KnowledgeLibraryPage.tsx");
    assert.match(kb, /useConfirmDialog\(\)/);
    assert.match(kb, /\{confirmDialog\.dialog\}/);
    assert.match(kb, /bookReqRef/);
    assert.match(kb, /reqId !== bookReqRef\.current/);

    const vault = readSrc("components/VaultWorkspacePage.tsx");
    assert.match(vault, /navigateRef\.current\(next\)/);
  });

  it("hardens BrowserDock, TabWebViewPane, and useBrowserDockController partition, redirect, remount & crash recovery", () => {
    const dock = readSrc("components/BrowserDock.tsx");
    assert.match(dock, /partition=\{c\.tabPartitions\[tab\.id\] \|\| activePartition\}/);
    assert.match(dock, /reloadNonce=\{c\.tabReloadNonces\[tab\.id\] \?\? 0\}/);
    assert.match(dock, /errorCode === -500/);

    const pane = readSrc("features/browser/TabWebViewPane.tsx");
    assert.match(pane, /lastMountKeyRef\.current !== mountKey/);
    assert.match(pane, /addEventListener\("render-process-gone"/);
    assert.match(pane, /addEventListener\("unresponsive"/);
    assert.match(pane, /addEventListener\("responsive"/);

    const ctrl = readSrc("features/browser/useBrowserDockController.ts");
    assert.match(ctrl, /detail\.partition/);
    assert.match(ctrl, /queued !== mountedSrc && queued !== liveUrl/);
    assert.match(ctrl, /errCode === -500 \|\| errCode === -501/);
  });
});

describe("Line-Cap Red Lines", () => {
  it("keeps all tight-capped edited files strictly within their caps", () => {
    const caps: Array<[string, number]> = [
      ["components/OfficeStudioPane.tsx", 240],
      ["features/editors/OfficeExcelEditorPane.tsx", 380],
      ["features/editors/OfficeWordEditorPane.tsx", 355],
      ["features/editors/OfficePptEditorPane.tsx", 390],
      ["features/editors/OfficePdfEditorPane.tsx", 410],
      ["features/editors/OfficeEbookReaderPane.tsx", 330],
      ["features/workbench-dock/MarkdownDocumentSurface.tsx", 295],
      ["features/workbench-dock/CodeDocumentSurface.tsx", 520],
      ["features/workbench-dock/EditorWorkbenchSurface.tsx", 620],
      ["components/TriggersHubPage.tsx", 760],
      ["features/assistant/useAssistantDrawer.ts", 800],
      ["features/assistant/AssistantMessageList.tsx", 800],
      ["components/AccountChannelsSection.tsx", 800],
      ["components/VaultWorkspacePage.tsx", 800],
      ["features/governance/mission/MissionRoomPage.tsx", 800],
    ];
    for (const [rel, cap] of caps) {
      const lines = readSrc(rel).split(/\r?\n/).length;
      assert.ok(lines <= cap, `${rel} is ${lines}L (cap ${cap}L)`);
    }
  });
});
