import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyRunViewError,
  createRunViewRequestGuard,
  resolveAnnotationWorkspaceId,
  resolveTargetRunSelection,
  transitionOnUserRunSelect,
} from "../../features/runs/run-locator.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC = path.resolve(__dirname, "../..");

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(WEB_SRC, relPath), "utf8");
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("1. normal browsing (no preferredRunId) preserves default and active filter behavior", () => {
  // Keeps current selection when still visible in filtered runs.
  const kept = resolveTargetRunSelection({
    allRuns: [{ runId: "R1" }, { runId: "R2" }],
    filteredRuns: [{ runId: "R1" }, { runId: "R2" }],
    selectedRunId: "R2",
    explicitTargetRunId: null,
  });
  assert.equal(kept.selectedRunId, "R2");
  assert.equal(kept.explicitTargetRunId, null);
  assert.equal(kept.status, "resolved");
  assert.equal(kept.didSwitchRun, false);
  assert.equal(kept.shouldClearView, false);
  assert.equal(kept.allowAutoStart, false);

  // When current run is filtered out in normal browsing, falls back to active run with artifacts if visible.
  const fallbackActive = resolveTargetRunSelection({
    allRuns: [{ runId: "R1" }, { runId: "R2" }, { runId: "R3" }],
    filteredRuns: [{ runId: "R2" }, { runId: "R3" }],
    selectedRunId: "R1",
    explicitTargetRunId: "",
    activeRunId: "R3",
    activeRunHasArtifacts: true,
    filterActive: true,
  });
  assert.equal(fallbackActive.selectedRunId, "R3");
  assert.equal(fallbackActive.status, "resolved");
  assert.equal(fallbackActive.didSwitchRun, true);
  assert.equal(fallbackActive.shouldClearView, true);
  assert.equal(fallbackActive.allowAutoStart, false);

  // Otherwise falls back to first visible run.
  const fallbackFirst = resolveTargetRunSelection({
    allRuns: [{ runId: "R1" }, { runId: "R2" }],
    filteredRuns: [{ runId: "R2" }],
    selectedRunId: "R1",
    explicitTargetRunId: null,
    activeRunId: "R2",
    activeRunHasArtifacts: false,
    filterActive: true,
  });
  assert.equal(fallbackFirst.selectedRunId, "R2");
  assert.equal(fallbackFirst.status, "resolved");

  // Empty filtered list clears selection and offers clear_filter when a filter is active.
  const emptyFiltered = resolveTargetRunSelection({
    allRuns: [{ runId: "R1" }],
    filteredRuns: [],
    selectedRunId: "R1",
    explicitTargetRunId: null,
    filterActive: true,
  });
  assert.equal(emptyFiltered.selectedRunId, "");
  assert.equal(emptyFiltered.status, "idle");
  assert.equal(emptyFiltered.recoveryAction, "clear_filter");
  assert.equal(emptyFiltered.shouldClearView, true);
});

test("2. explicit open R1 when list returns R2 first stays locked on R1 (locating)", () => {
  // List returns R2 before R1 arrives: must stay on R1, never show R2 under R1's title.
  const whileLocating = resolveTargetRunSelection({
    allRuns: [{ runId: "R2" }],
    filteredRuns: [{ runId: "R2" }],
    selectedRunId: "R2",
    explicitTargetRunId: "R1",
    targetLookupState: "loading",
  });
  assert.equal(whileLocating.selectedRunId, "R1");
  assert.equal(whileLocating.explicitTargetRunId, "R1");
  assert.equal(whileLocating.status, "locating");
  assert.equal(whileLocating.recoveryAction, "none");
  assert.equal(whileLocating.didSwitchRun, true);
  assert.equal(whileLocating.shouldClearView, true);
  assert.equal(whileLocating.allowAutoStart, false);

  // Direct run.view succeeded even before R1 appeared in list -> resolved without swapping.
  const directFound = resolveTargetRunSelection({
    allRuns: [{ runId: "R2" }],
    filteredRuns: [{ runId: "R2" }],
    selectedRunId: "R1",
    explicitTargetRunId: "R1",
    targetLookupState: "found",
  });
  assert.equal(directFound.selectedRunId, "R1");
  assert.equal(directFound.status, "resolved");
  assert.equal(directFound.didSwitchRun, false);

  // Once R1 arrives in filteredRuns -> cleanly resolved.
  const arrived = resolveTargetRunSelection({
    allRuns: [{ runId: "R2" }, { runId: "R1" }],
    filteredRuns: [{ runId: "R2" }, { runId: "R1" }],
    selectedRunId: "R1",
    explicitTargetRunId: "R1",
    targetLookupState: "found",
  });
  assert.equal(arrived.selectedRunId, "R1");
  assert.equal(arrived.status, "resolved");
  assert.equal(arrived.recoveryAction, "none");
});

test("3. R1 hidden by filter vs missing/no-permission produce distinct statuses and never swap run", () => {
  // Hidden by filter: exists in allRuns, absent from filteredRuns.
  const hidden = resolveTargetRunSelection({
    allRuns: [{ runId: "R1" }, { runId: "R2" }],
    filteredRuns: [{ runId: "R2" }],
    selectedRunId: "R1",
    explicitTargetRunId: "R1",
    targetLookupState: "found",
    filterActive: true,
  });
  assert.equal(hidden.selectedRunId, "R1");
  assert.equal(hidden.status, "hidden_by_filter");
  assert.equal(hidden.recoveryAction, "clear_filter");
  assert.equal(hidden.allowAutoStart, false);

  // Missing / deleted.
  const notFound = resolveTargetRunSelection({
    allRuns: [{ runId: "R2" }],
    filteredRuns: [{ runId: "R2" }],
    selectedRunId: "R1",
    explicitTargetRunId: "R1",
    targetLookupState: "not_found",
  });
  assert.equal(notFound.selectedRunId, "R1");
  assert.equal(notFound.status, "not_found_or_denied");
  assert.equal(notFound.recoveryAction, "return_to_source");
  assert.equal(notFound.shouldClearView, true);

  // Permission denied takes precedence even if summary appeared in stale allRuns.
  const denied = resolveTargetRunSelection({
    allRuns: [{ runId: "R1" }, { runId: "R2" }],
    filteredRuns: [{ runId: "R1" }, { runId: "R2" }],
    selectedRunId: "R1",
    explicitTargetRunId: "R1",
    targetLookupState: "denied",
  });
  assert.equal(denied.selectedRunId, "R1");
  assert.equal(denied.status, "not_found_or_denied");
  assert.equal(denied.recoveryAction, "return_to_source");
  assert.equal(denied.shouldClearView, true);

  // Error classifier distinguishes denied, not_found, and transient error.
  assert.equal(classifyRunViewError({ code: 403, message: "forbidden" }), "denied");
  assert.equal(classifyRunViewError({ code: -32003, message: "无权限访问" }), "denied");
  assert.equal(classifyRunViewError({ code: 404, message: "Run not found" }), "not_found");
  assert.equal(classifyRunViewError(new Error("该运行不存在或已删除")), "not_found");
  assert.equal(classifyRunViewError(new Error("network timeout")), "error");
});

test("4. Pages.tsx:2520 race: manual refresh R1 -> switch to R2 -> late R1 never overwrites R2", async () => {
  interface FakeRunView {
    runId: string;
    artifacts: Array<{ path: string; digest: string }>;
  }
  const guard = createRunViewRequestGuard();
  let view: FakeRunView | null = { runId: "R1", artifacts: [{ path: "report.md", digest: "old-r1" }] };
  let selectedPath = "report.md";

  const delayedR1Refresh = createDeferred<FakeRunView>();
  const fastR2Load = createDeferred<FakeRunView>();

  const runLoad = async (
    runId: string,
    projectEpoch: number,
    promise: Promise<FakeRunView>,
  ): Promise<boolean> => {
    const token = guard.beginRequest(runId, projectEpoch);
    const next = await promise;
    if (!guard.canCommit(token, next.runId)) {
      return false;
    }
    view = next;
    selectedPath = next.artifacts[0]?.path ?? "";
    return true;
  };

  // User is viewing R1 and clicks manual refresh (slow).
  const refreshR1Promise = runLoad("R1", 1, delayedR1Refresh.promise);

  // While R1 refresh is still in flight, user explicitly switches to R2.
  const nextSelection = transitionOnUserRunSelect("R2", guard);
  assert.equal(nextSelection.selectedRunId, "R2");
  assert.equal(nextSelection.explicitTargetRunId, null);
  assert.equal(guard.abortedCount, 1);

  const loadR2Promise = runLoad("R2", 1, fastR2Load.promise);

  // R2 resolves first and commits.
  fastR2Load.resolve({
    runId: "R2",
    artifacts: [{ path: "report.md", digest: "sha256-r2" }],
  });
  assert.equal(await loadR2Promise, true);
  assert.equal(view?.runId, "R2");
  assert.equal(view?.artifacts[0]?.digest, "sha256-r2");
  assert.equal(selectedPath, "report.md");

  // Delayed R1 refresh finally resolves last -> MUST be rejected.
  delayedR1Refresh.resolve({
    runId: "R1",
    artifacts: [{ path: "stale-r1.md", digest: "sha256-r1-late" }],
  });
  assert.equal(await refreshR1Promise, false);
  assert.equal(view?.runId, "R2");
  assert.equal(view?.artifacts[0]?.digest, "sha256-r2");
  assert.equal(selectedPath, "report.md");
});

test("5. project switch on same baseUrl (A -> B -> A) rejects stale responses and isolates annotation workspaceId", () => {
  // Workspace identity prefers activeProjectId over shared localhost baseUrl.
  assert.equal(resolveAnnotationWorkspaceId("proj-a", "http://127.0.0.1:4321"), "proj-a");
  assert.equal(resolveAnnotationWorkspaceId("  proj-b  ", "http://127.0.0.1:4321"), "proj-b");
  assert.notEqual(
    resolveAnnotationWorkspaceId("proj-a", "http://127.0.0.1:4321"),
    resolveAnnotationWorkspaceId("proj-b", "http://127.0.0.1:4321"),
  );
  // Falls back to baseUrl when activeProjectId is missing or whitespace, then "default".
  assert.equal(resolveAnnotationWorkspaceId("", "http://127.0.0.1:4321"), "http://127.0.0.1:4321");
  assert.equal(resolveAnnotationWorkspaceId("   ", "http://127.0.0.1:4321"), "http://127.0.0.1:4321");
  assert.equal(resolveAnnotationWorkspaceId("", ""), "default");
  assert.equal(resolveAnnotationWorkspaceId(undefined, null), "default");

  // Project switch epoch guard: A (epoch 0) -> B (epoch 1) -> A (epoch 2).
  // Even returning to project A with same runId "R1", old epoch 0 response MUST be rejected!
  const guard = createRunViewRequestGuard();
  const tokenA0 = guard.beginRequest("R1", 0);
  const tokenB1 = guard.beginRequest("R1", 1);
  assert.equal(tokenA0.signal.aborted, true);
  assert.equal(guard.canCommit(tokenA0, "R1"), false);
  assert.equal(guard.canCommit(tokenB1, "R1"), true);

  const tokenA2 = guard.beginRequest("R1", 2);
  assert.equal(tokenB1.signal.aborted, true);
  assert.equal(guard.canCommit(tokenA0, "R1"), false);
  assert.equal(guard.canCommit(tokenB1, "R1"), false);
  assert.equal(guard.canCommit(tokenA2, "R1"), true);

  // Guard also rejects mismatched payload runId even for the active token.
  assert.equal(guard.canCommit(tokenA2, "R2"), false);

  // syncContext aborts when target or epoch changes.
  guard.syncContext("R2", 2);
  assert.equal(tokenA2.signal.aborted, true);
  assert.equal(guard.canCommit(tokenA2, "R1"), false);
});

test("6. source verification: RunArtifactsTab wires unified run locator & manual refresh guard, App.tsx uses resolveAnnotationWorkspaceId", () => {
  const artifactsBlock = readSrc("features/runs/tabs/RunArtifactsTab.tsx");
  assert.ok(artifactsBlock.includes("export function Artifacts"), "should locate Artifacts component");

  // Imports & uses the pure locator module.
  assert.match(artifactsBlock, /from "\.\.\/run-locator\.ts"/);
  assert.match(artifactsBlock, /resolveTargetRunSelection\(/);
  assert.match(artifactsBlock, /createRunViewRequestGuard\(/);
  assert.match(artifactsBlock, /transitionOnUserRunSelect\(/);

  // Ensures rendered view always matches selectedRunId (never R2 under R1 title).
  assert.match(artifactsBlock, /const view = rawView && rawView\.runId === selectedRunId \? rawView : null;/);

  // Manual refreshRun MUST go through the same runViewGuard token.
  const refreshStart = artifactsBlock.indexOf("const refreshRun = async");
  const refreshEnd = artifactsBlock.indexOf("const tabs:", refreshStart);
  assert.ok(refreshStart > 0 && refreshEnd > refreshStart, "should locate refreshRun");
  const refreshBlock = artifactsBlock.slice(refreshStart, refreshEnd);
  assert.match(refreshBlock, /runViewGuard\.beginRequest\(/);
  assert.match(refreshBlock, /runViewGuard\.canCommit\(token/);

  // Explicit locator statuses are rendered with recovery buttons.
  assert.match(artifactsBlock, /data-locator-status="locating"/);
  assert.match(artifactsBlock, /data-testid="artifact-locator-clear-filter"/);
  assert.match(artifactsBlock, /data-testid="artifact-locator-return-btn"/);

  // Historical view path must never call run.start.
  assert.doesNotMatch(artifactsBlock, /"run\.start"/);
  const locatorSrc = readSrc("features/runs/run-locator.ts");
  assert.doesNotMatch(locatorSrc, /"run\.start"/);

  // App.tsx uses resolveAnnotationWorkspaceId for annotationScope.workspaceId.
  const appSrc = readSrc("App.tsx");
  assert.match(appSrc, /import \{ resolveAnnotationWorkspaceId \} from "\.\/features\/runs\/run-locator\.ts"/);
  assert.match(appSrc, /workspaceId:\s*resolveAnnotationWorkspaceId\(project\.activeProjectId,\s*server\.connection\.baseUrl\)/);
  assert.doesNotMatch(appSrc, /workspaceId:\s*server\.connection\.baseUrl\s*\|\|\s*"default"/);
  // Ensure `project` state is declared before `annotationScope` (zero TDZ).
  const projectDeclIdx = appSrc.indexOf("const [project, setProject] = useState<ProjectListResult>");
  const scopeDeclIdx = appSrc.indexOf("const annotationScope: SelectionScope");
  assert.ok(projectDeclIdx > 0 && scopeDeclIdx > projectDeclIdx, "project state must be declared before annotationScope");
});
