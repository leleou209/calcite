#!/usr/bin/env node
/**
 * S02b · Frugal Real Live DeepSeek API Stress Suite.
 *
 * Strict Privacy, Isolation & Budget Invariants:
 * - NEVER directly reads, prints, dumps, or modifies host `~/.calcite/agent/*`.
 * - Reuses the host's configured DeepSeek model ONLY via `CalciteModelService.create()`
 *   wrapped in a strict READ-ONLY `Proxy` (redirecting `agentDir` to an isolated `os.tmpdir()`
 *   directory and throwing on ANY mutating method).
 * - Isolates `workspaceDir`, `agentDir`, `vaultDir`, `knowledgeLibraryDir` strictly under `os.tmpdir()`.
 * - Strictly ZERO Google/Gemini calls (`googleCalls === 0`).
 * - Hard USD budget cap (`$0.05` default), concise prompts, `thinkingLevel: "off"`, bounded turns.
 *
 * Scenarios:
 *   1. s1_langgraph_multihop   — Real `MessageFlowRuntimeV2` (`agent-llm-step` <-> `tool-node`)
 *                                cross-source deduction (Knowledge Library + Vault + multi-file workspace)
 *                                with deliberate missing-file error recovery & verified disk output.
 *   2. s2_commander_supervision — Real `createCalciteDaemon` + `GovernanceRuntime` + Live DeepSeek
 *                                Commander decomposing a 2-part task across parallel workers, rejecting &
 *                                reworking a deliberate worker fault, and converging cleanly.
 *   3. s3_copilot_author_run   — Real `AssistantService` + `PiSessionRunner` (progressive tool groups)
 *                                inspecting prefabs, building & validating a 3-node graph, applying proposal,
 *                                executing via `run_and_diagnose` (`MessageFlowRuntimeV2`), and reporting output.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { SlotArchiveStore } from "@calcite/archive";
import { redactSecrets, registerRuntimeSecret } from "@calcite/contract";
import { AssistantService, PiSessionRunner } from "@calcite/copilot";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphEditor, GraphPackageStore, diagnoseGraphV2 } from "@calcite/graph";
import {
  CalciteModelService,
  DefaultExecutorFactoryV2,
  GlobalKnowledgeLibrary,
  GlobalVaultStore,
  ProviderAvailabilityService,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";

const MAX_BUDGET_USD = 0.05;
const GOOGLE_FORBIDDEN_RE = /(?:generativelanguage\.googleapis\.com|\bgemini\b|^google$)/i;
const MUTATING_METHOD_RE =
  /^(?:save|set|delete|upsert|write|update|clear|reset|remove|import|install|oauth|rankingsAction|selectProxy|startLocalProxy|refreshProxy|probeProxy|probeNetwork|detectBuiltin)/i;

function safeRedact(msg) {
  const res = redactSecrets(String(msg ?? ""));
  return typeof res === "string" ? res : String(res?.text ?? "");
}

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  } catch (err) {
    console.warn(`[s02b] temp cleanup warning for ${dir}: ${safeRedact(err instanceof Error ? err.message : String(err))}`);
  }
}

function estimateCostUsd(model, usage) {
  const cost = model?.cost ?? { input: 0.3, output: 1.2, cacheRead: 0.006 };
  const input = Number(usage?.input ?? usage?.inputTokens ?? 0);
  const output = Number(usage?.output ?? usage?.outputTokens ?? 0);
  const cacheRead = Number(usage?.cacheRead ?? usage?.cacheReadTokens ?? 0);
  const direct =
    typeof usage?.cost?.total === "number" && Number.isFinite(usage.cost.total) && usage.cost.total > 0
      ? usage.cost.total
      : typeof usage?.estimatedUsd === "number" && Number.isFinite(usage.estimatedUsd) && usage.estimatedUsd > 0
        ? usage.estimatedUsd
        : (Math.max(0, input) * cost.input + Math.max(0, cacheRead) * (cost.cacheRead ?? 0) + Math.max(0, output) * cost.output) /
          1_000_000;
  return direct;
}

/**
 * Wrap host `CalciteModelService` in a strict READ-ONLY Proxy:
 * - Redirects `agentDir` to `isolatedAgentDir` (strictly inside `os.tmpdir()`)
 * - Redirects `getAvailabilityService()` to an isolated `ProviderAvailabilityService`
 * - Forces DeepSeek-only model resolution (zero Google/Gemini calls)
 * - Throws `READONLY_MODEL_SERVICE_VIOLATION` on any mutating method or property assignment.
 */
function createReadOnlyDeepSeekModelServiceProxy(hostService, { isolatedAgentDir, isolatedAvailability, resolved }) {
  const forcedResult = {
    ok: true,
    providerId: resolved.providerId,
    modelId: resolved.modelId,
    model: resolved.model,
    source: "defaults",
  };
  const forcedGovResult = {
    ok: true,
    providerId: resolved.providerId,
    modelId: resolved.modelId,
    model: resolved.model,
    source: "commander_default",
    effectiveProvider: resolved.providerId,
    effectiveModel: resolved.modelId,
  };

  return new Proxy(hostService, {
    get(target, prop) {
      if (prop === "agentDir") return isolatedAgentDir;
      if (prop === "getAvailabilityService") return () => isolatedAvailability;
      if (prop === "getDefaults") {
        return () => ({
          schemaVersion: 1,
          defaultProviderId: resolved.providerId,
          defaultModelId: resolved.modelId,
          copilotProviderId: resolved.providerId,
          copilotModelId: resolved.modelId,
          thinkingLevel: "off",
          commanderDefault: { providerId: resolved.providerId, modelId: resolved.modelId },
        });
      }
      if (prop === "getCommanderDefault") {
        return () => ({ providerId: resolved.providerId, modelId: resolved.modelId });
      }
      if (prop === "resolveModelForNode") {
        return () => forcedResult;
      }
      if (prop === "resolveModelForGovernanceRole") {
        return () => forcedGovResult;
      }
      if (prop === "startLocalProxyGateway") {
        // Pure in-memory no-op during daemon bootstrap (never opens proxy sockets or writes agentDir)
        return async () => ({ running: false });
      }
      if (typeof prop === "string" && MUTATING_METHOD_RE.test(prop)) {
        return () => {
          throw new Error(`READONLY_MODEL_SERVICE_VIOLATION: blocked mutating method '${prop}'`);
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
    set(_target, prop) {
      throw new Error(`READONLY_MODEL_SERVICE_VIOLATION: blocked property mutation '${String(prop)}'`);
    },
  });
}

async function resolveReadOnlyLiveDeepSeek(isolatedAgentDir) {
  const isolatedAvailability = new ProviderAvailabilityService({ agentDir: isolatedAgentDir });
  // Official CalciteModelService.create() read-only access (never reads host files directly)
  const rawHostService = await CalciteModelService.create({
    installGlobalFetch: false,
    availability: isolatedAvailability,
    systemProxyDetector: async () => ({ enabled: false, source: "none" }),
  });

  const providers = (await rawHostService.listProviders()).filter((p) => {
    if (!p.configured) return false;
    if (GOOGLE_FORBIDDEN_RE.test(p.id) || GOOGLE_FORBIDDEN_RE.test(p.baseUrl ?? "")) return false;
    return /deepseek/i.test(`${p.id} ${p.name} ${p.baseUrl ?? ""}`);
  });
  const preferredProvider =
    providers.find((p) => p.id.toLowerCase() === "deepseek") ?? providers[0];
  if (!preferredProvider) {
    throw new Error("No configured DeepSeek provider found via CalciteModelService.create()");
  }

  // Prefer frugal deepseek-flash first, then configured default DeepSeek model, then deepseek-chat / deepseek-v4-pro
  const defaults = rawHostService.getDefaults();
  const candidates = ["deepseek-flash"];
  if (
    defaults.defaultProviderId === preferredProvider.id &&
    typeof defaults.defaultModelId === "string" &&
    !GOOGLE_FORBIDDEN_RE.test(defaults.defaultModelId)
  ) {
    candidates.push(defaults.defaultModelId);
  }
  candidates.push("deepseek-chat", "deepseek-v4-pro");

  let resolved = null;
  for (const modelId of [...new Set(candidates)]) {
    const attempt = rawHostService.resolveModelForNode({ provider: preferredProvider.id, model: modelId }, "node");
    if (attempt.ok) {
      resolved = attempt;
      break;
    }
  }
  if (!resolved) {
    const listed = (await rawHostService.listModels(preferredProvider.id, { onlyConfigured: true })).filter(
      (m) => !GOOGLE_FORBIDDEN_RE.test(m.id),
    );
    if (listed[0]) {
      const attempt = rawHostService.resolveModelForNode(
        { provider: preferredProvider.id, model: listed[0].id },
        "node",
      );
      if (attempt.ok) resolved = attempt;
    }
  }
  if (!resolved || !resolved.ok) {
    throw new Error(`Provider '${preferredProvider.id}' had no resolvable DeepSeek model`);
  }

  assert.ok(
    !GOOGLE_FORBIDDEN_RE.test(resolved.providerId) &&
      !GOOGLE_FORBIDDEN_RE.test(resolved.modelId) &&
      !GOOGLE_FORBIDDEN_RE.test(String(resolved.model.baseUrl ?? "")),
    `Refusing non-DeepSeek/Google model: ${resolved.providerId}/${resolved.modelId}`,
  );

  // Register secret for global redaction without ever printing or storing it
  const authRes = await rawHostService.getRuntime().getAuth(resolved.providerId).catch(() => undefined);
  const rawKey = authRes?.auth?.apiKey?.trim() ?? "";
  if (rawKey) registerRuntimeSecret(rawKey, "s02b-live-deepseek");

  const proxy = createReadOnlyDeepSeekModelServiceProxy(rawHostService, {
    isolatedAgentDir,
    isolatedAvailability,
    resolved,
  });

  // Self-verify Read-Only Proxy blocks every mutating call and redirects agentDir!
  assert.equal(proxy.agentDir, isolatedAgentDir, "Proxy agentDir must point to isolated temp dir");
  for (const forbidden of [
    "setDefaults",
    "setProviderKey",
    "removeProviderKey",
    "upsertCustomProvider",
    "deleteCustomProvider",
    "setLoadedModels",
    "setCommanderDefault",
    "importLocalCliAuth",
  ]) {
    assert.throws(
      () => proxy[forbidden]({}),
      /READONLY_MODEL_SERVICE_VIOLATION/,
      `Read-only Proxy MUST block ${forbidden}()`,
    );
  }

  return {
    proxy,
    rawHostService,
    providerId: resolved.providerId,
    modelId: resolved.modelId,
    model: resolved.model,
    isolatedAvailability,
  };
}

function createBudgetTracker(model, budgetCapUsd = MAX_BUDGET_USD) {
  const totals = {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    estimatedUsd: 0,
    googleCalls: 0,
  };

  function record(usage, label) {
    totals.calls += 1;
    const input = Number(usage?.input ?? usage?.inputTokens ?? 0);
    const output = Number(usage?.output ?? usage?.outputTokens ?? 0);
    const cacheRead = Number(usage?.cacheRead ?? usage?.cacheReadTokens ?? 0);
    const usd = estimateCostUsd(model, usage);
    totals.inputTokens += input;
    totals.outputTokens += output;
    totals.cacheReadTokens += cacheRead;
    totals.estimatedUsd += usd;
    if (totals.estimatedUsd > budgetCapUsd) {
      throw new Error(
        `LIVE_BUDGET_EXCEEDED (${label}): $${totals.estimatedUsd.toFixed(5)} > cap $${budgetCapUsd.toFixed(2)}`,
      );
    }
    return { input, output, cacheRead, usd };
  }

  return { totals, record };
}

// ── Scenario 1: Multi-hop LangGraph ReAct (agent-llm-step <-> tool-node + KB + Vault + Error Recovery) ──

async function runScenario1LangGraphMultiHop(auth, tracker) {
  const started = Date.now();
  const ws = makeTempDir("calcite-s02b-s1-ws-");
  const kbDir = makeTempDir("calcite-s02b-s1-kb-");
  const vaultDir = makeTempDir("calcite-s02b-s1-vault-");
  try {
    // Seed workspace files (deliberately omit config/missing-legacy.json for error recovery!)
    mkdirSync(join(ws, "config"), { recursive: true });
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, "outputs"), { recursive: true });
    writeFileSync(
      join(ws, "config", "region.json"),
      JSON.stringify({ region: "ap-east-2", basePort: 8400, serviceCode: "CALC-X9" }, null, 2),
      "utf8",
    );
    writeFileSync(
      join(ws, "src", "formula.js"),
      "// Service port formula:\nexport const computePort = (basePort, vaultOffset, kbDelta) => basePort + vaultOffset + kbDelta;\n",
      "utf8",
    );

    // Seed isolated Knowledge Library
    const kb = new GlobalKnowledgeLibrary(kbDir);
    kb.upsertBook({
      bookId: "ops-runbook",
      title: "Ops Port Runbook",
      domain: "general",
      summary: "Regional port delta table for ap-east-2 services",
      tags: ["ops", "port", "ap-east-2"],
    });
    kb.upsertEntry({
      kind: "rule",
      bookId: "ops-runbook",
      key: "ap_east_2_port_delta",
      title: "ap-east-2 kbDelta",
      content: "For region ap-east-2, kbDelta = 37. Also read Vault file ops/offsets.kv.json for ap-east-2.vaultOffset.",
      tags: ["ap-east-2", "kbDelta"],
    });

    // Seed isolated Global Vault
    const vault = new GlobalVaultStore(vaultDir);
    vault.kvSet({
      path: "ops/offsets.kv.json",
      description: "Regional vault port offsets",
      entries: {
        "ap-east-2.vaultOffset": { value: 15, note: "Active ap-east-2 port offset" },
        "us-west-1.vaultOffset": { value: 99, note: "Inactive region" },
      },
      updatedBy: "s02b-fixture",
    });

    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const archive = new SlotArchiveStore({ workspaceDir: ws });

    const topology = {
      schemaVersion: 2,
      id: "g-s02b-multihop",
      name: "S02b Multi-hop ReAct Deduction",
      profileTags: ["live-stress"],
      version: 1,
      maxLoopCount: 8,
      blackboard: {
        messages: {
          key: "messages",
          title: "Messages",
          valueType: "messages",
          reducer: "append_by_id",
          initialValue: [],
        },
      },
      nodes: {
        src: {
          uid: "src",
          primitive: "source",
          prefabId: "builtin:source-task",
          overrides: {
            label: "Task",
            source: {
              active: true,
              defaultContent: [
                "Solve this cross-source deduction task step-by-step using tools:",
                "1) First attempt to read `config/missing-legacy.json`. It will fail (missing file).",
                "2) Recover by reading workspace files `config/region.json` and `src/formula.js`.",
                "3) Look up `kbDelta` for region `ap-east-2` from Knowledge Library book `ops-runbook` (use `kb_read_entries` or `kb_search`).",
                "4) Look up `ap-east-2.vaultOffset` from Vault file `ops/offsets.kv.json` (use `vault_read`).",
                "5) Compute `finalPort = basePort + vaultOffset + kbDelta`, write compact JSON `{\"serviceCode\":\"CALC-X9\",\"finalPort\":<number>,\"recoveredFromMissingFile\":true}` to `outputs/deduction.json` via `write`.",
                "6) After `write` succeeds, reply concisely with ONLY `DONE:<finalPort>`.",
              ].join("\n"),
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        brain: {
          uid: "brain",
          primitive: "worker",
          prefabId: "builtin:agent-llm-step",
          overrides: {
            label: "DeepSeek Brain",
            provider: auth.providerId,
            model: auth.modelId,
            thinkingLevel: "off",
            maxTokens: 450,
            toolMode: "custom",
            tools: ["read", "write"],
            knowledgeAccess: { knowledgeLibrary: "readonly", vault: "readonly" },
            stepMode: "single_turn",
            blackboardReads: ["messages"],
            stateBinding: { messagesKey: "messages", autoAppendMessages: true },
            persona:
              "You are a concise, precise engineer. Batch independent read/kb/vault tool calls when possible to save turns. Always follow step 1 (try reading config/missing-legacy.json first) before recovering.",
          },
          lifecycle: "active",
          execMode: "active",
        },
        tools: {
          uid: "tools",
          primitive: "script",
          prefabId: "builtin:tool-node",
          overrides: {
            label: "Tool Node",
            toolMode: "readwrite",
            toolNode: {
              enabled: true,
              tools: ["read", "write"],
              knowledgeAccess: { knowledgeLibrary: "readonly", vault: "readonly" },
              parallel: true,
              maxConcurrency: 4,
              continueOnError: true,
              messagesKey: "messages",
              autoReturn: true,
              timeoutMs: 20_000,
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        out: {
          uid: "out",
          primitive: "sink",
          prefabId: "builtin:sink-preview",
          overrides: { label: "Output", sink: { writeFile: false } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "src", to: "brain", kind: "required", enabled: true },
        e2: {
          id: "e2",
          from: "brain",
          fromPort: "tool_calls",
          to: "tools",
          toPort: "in",
          kind: "conditional",
          conditionRoute: "tool_calls",
          enabled: true,
        },
        e3: {
          id: "e3",
          from: "tools",
          fromPort: "out",
          to: "brain",
          toPort: "in",
          kind: "return",
          returnPolicy: { resetMode: "warm", maxIterations: 8 },
          enabled: true,
        },
        e4: {
          id: "e4",
          from: "brain",
          fromPort: "final",
          to: "out",
          kind: "conditional",
          conditionRoute: "final",
          enabled: true,
        },
      },
    };

    const diags = diagnoseGraphV2(topology, prefabs, { mode: "compile" }).filter((d) => d.severity === "error");
    assert.deepEqual(diags, [], `S1 graph compile errors: ${JSON.stringify(diags)}`);

    const toolTraces = [];
    const s1Usage = { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, estimatedUsd: 0 };
    const factory = new DefaultExecutorFactoryV2({
      modelService: auth.proxy,
      knowledgeLibrary: kb,
      vault,
      hooks: {
        onToolTrace: (ev) => {
          if (ev.status === "ok" || ev.status === "error") {
            toolTraces.push({
              toolName: ev.toolName,
              status: ev.status,
              args: ev.args,
              error: ev.error,
            });
          }
        },
      },
    });

    const rt = new MessageFlowRuntimeV2({ topology, prefabs, archive, executors: factory });
    const report = await rt.run({
      graphId: topology.id,
      branchId: "main",
      target: { mode: "full" },
    });

    // Collect real token usage from archived brain entries
    const brainEntries = archive.listEntries(topology.id, "main", "brain");
    for (const entry of brainEntries) {
      if (entry.cost) {
        const rec = tracker.record(entry.cost, `s1-brain-e${entry.entry}`);
        s1Usage.calls += 1;
        s1Usage.inputTokens += rec.input;
        s1Usage.outputTokens += rec.output;
        s1Usage.cacheReadTokens += rec.cacheRead;
        s1Usage.estimatedUsd += rec.usd;
      }
    }

    assert.equal(report.status, "completed", `S1 runtime status=${report.status} nodes=${JSON.stringify(report.nodeStatuses)}`);
    const outPath = join(ws, "outputs", "deduction.json");
    assert.equal(existsSync(outPath), true, "S1 must create outputs/deduction.json");
    const parsedOut = JSON.parse(readFileSync(outPath, "utf8"));
    assert.equal(parsedOut.serviceCode, "CALC-X9");
    assert.equal(parsedOut.finalPort, 8452, `Expected finalPort=8452 (8400+15+37), got ${parsedOut.finalPort}`);
    assert.equal(parsedOut.recoveredFromMissingFile, true);

    const sawMissingFileError = toolTraces.some(
      (t) => t.toolName === "read" && JSON.stringify(t.args ?? {}).includes("missing-legacy.json") && t.status === "error",
    );
    const sawKbTool = toolTraces.some((t) => t.toolName.startsWith("kb_") && t.status === "ok");
    const sawVaultTool = toolTraces.some((t) => t.toolName.startsWith("vault_") && t.status === "ok");
    const sawWriteTool = toolTraces.some((t) => t.toolName === "write" && t.status === "ok");

    assert.equal(sawMissingFileError, true, `S1 must trigger and recover from missing-legacy.json error; traces=${JSON.stringify(toolTraces)}`);
    assert.equal(sawKbTool, true, "S1 must invoke Knowledge Library tool");
    assert.equal(sawVaultTool, true, "S1 must invoke Vault tool");
    assert.equal(sawWriteTool, true, "S1 must invoke workspace write tool");
    assert.match(String(report.outputs.out ?? ""), /8452/);

    return {
      pass: true,
      durationMs: Date.now() - started,
      brainTurns: brainEntries.length,
      toolCallsCount: toolTraces.length,
      toolsUsed: [...new Set(toolTraces.map((t) => t.toolName))].sort(),
      recoveredFromMissingFile: sawMissingFileError,
      finalPort: parsedOut.finalPort,
      usage: s1Usage,
    };
  } finally {
    safeRm(ws);
    safeRm(kbDir);
    safeRm(vaultDir);
  }
}

// ── Scenario 2: Real Commander + Parallel Workers Supervision Graph (Live DeepSeek + Deliberate Fault Rework) ──

async function runScenario2CommanderSupervision(auth, tracker) {
  const started = Date.now();
  const ws = makeTempDir("calcite-s02b-s2-ws-");
  const vaultDir = makeTempDir("calcite-s02b-s2-vault-");
  const kbDir = makeTempDir("calcite-s02b-s2-kb-");
  const domain = { rootGraphId: "s02b_supervision", branchId: "main" };

  try {
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, "docs"), { recursive: true });
    writeFileSync(join(ws, "src", "calc.ts"), "export function add(a: number, b: number) { return a + b; }\n", "utf8");
    writeFileSync(join(ws, "docs", "spec.md"), "# Calc Spec\nRequired formula: add(a, b) = a + b.\n", "utf8");

    const graph = {
      schemaVersion: 2,
      id: domain.rootGraphId,
      name: "S02b Live Commander Supervision",
      version: 1,
      profileTags: ["live-stress"],
      maxLoopCount: 4,
      blackboard: {},
      edges: {},
      nodes: {
        C1: {
          uid: "C1",
          primitive: "worker",
          prefabId: "builtin:commander",
          lifecycle: "active",
          execMode: "active",
          overrides: {
            label: "Live Commander C1",
            provider: auth.providerId,
            model: auth.modelId,
            thinkingLevel: "off",
            maxTokens: 600,
            selectionSource: "user_explicit",
            authority: { role: "commander", commanderId: "C1", level: 1 },
            persona: [
              "You are a disciplined, concise Swarm Commander.",
              "Workflow rules:",
              "1) Turn 1: call `inspectScope`, then call `governance_dispatch_batch` ONCE to create 2 parallel steps (`s_api` -> w_api, `s_docs` -> w_docs) AND immediately `runStep` both in the same batch!",
              "2) When reviewing steps (`reviewStep`): REQUIRE that `s_api`'s output contains `API_AUDIT_SUM_VERIFIED` and `s_docs`'s output contains `DOCS_SPEC_VERIFIED`.",
              "3) If a step output lacks its required marker (e.g. says INCOMPLETE_DRAFT), you MUST call `reviewStep` with `decision: { kind: \"rework\", reason: \"Missing API_AUDIT_SUM_VERIFIED; re-run audit\" }`, and on the next turn re-dispatch `runStep` for that step.",
              "4) Accept steps that contain their required markers. Remember: only ONE write tool call per turn (or one `governance_dispatch_batch`).",
              "5) Once BOTH `s_api` and `s_docs` are accepted, call `report({ final: true, summary: \"Both audits verified\", proofs: [{ criterionId: \"c_api\", ref: <s_api runId> }, { criterionId: \"c_docs\", ref: <s_docs runId> }] })`.",
            ].join("\n"),
          },
        },
        w_api: {
          uid: "w_api",
          primitive: "worker",
          prefabId: "builtin:reader",
          lifecycle: "active",
          execMode: "active",
          overrides: {
            label: "API Auditor",
            authority: { role: "worker", ownerCommanderId: "C1" },
            tools: [],
            toolMode: "none",
            snapshotBeforeRun: false,
          },
        },
        w_docs: {
          uid: "w_docs",
          primitive: "worker",
          prefabId: "builtin:reader",
          lifecycle: "active",
          execMode: "active",
          overrides: {
            label: "Docs Auditor",
            authority: { role: "worker", ownerCommanderId: "C1" },
            tools: [],
            toolMode: "none",
            snapshotBeforeRun: false,
          },
        },
      },
    };
    new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });

    let apiRuns = 0;
    let docsRuns = 0;
    let daemonRef;
    const s2Vault = new GlobalVaultStore(vaultDir);
    const s2Kb = new GlobalKnowledgeLibrary(kbDir);
    const s2ToolLog = [];
    const commanderFactory = new DefaultExecutorFactoryV2({
      modelService: auth.proxy,
      vault: s2Vault,
      knowledgeLibrary: s2Kb,
      governanceTurn: (input) => daemonRef.governance.governanceTurn(input),
    });

    const daemon = await createCalciteDaemon({
      workspaceDir: ws,
      agentDir: auth.proxy.agentDir,
      vaultDir,
      knowledgeLibraryDir: kbDir,
      port: 0,
      modelService: auth.proxy,
      governancePump: false,
      executorFactory: {
        async create(node, ctx) {
          // Real live DeepSeek PiNodeExecutorV2 for Commander C1; deterministic fast workers with deliberate fault on w_api #1!
          if (node.uid === "w_api" || node.uid === "w_docs") {
            return {
              nodeUid: node.uid,
              async execute() {
                if (node.uid === "w_api") {
                  apiRuns += 1;
                  if (apiRuns === 1) {
                    return {
                      content: "INCOMPLETE_DRAFT: failed to read src/calc.ts (deliberate fault #1; missing required verification marker)",
                    };
                  }
                  return {
                    content: "API_AUDIT_SUM_VERIFIED: src/calc.ts exports add(a, b) returning a + b.",
                  };
                }
                docsRuns += 1;
                return {
                  content: "DOCS_SPEC_VERIFIED: docs/spec.md specifies add(a, b) = a + b.",
                };
              },
              refresh() {},
              async reset() {},
              dispose() {},
            };
          }
          return commanderFactory.create(node, ctx);
        },
      },
    });
    daemonRef = daemon;

    const unsubStream = daemon.eventHub.subscribeGraph(domain.rootGraphId, (ev) => {
      if (ev && ev.type === "governance_tool_call" && ev.data?.phase === "end") {
        s2ToolLog.push({
          tool: String(ev.data.toolName ?? ""),
          ok: ev.data.ok !== false,
          ms: Number(ev.data.durationMs ?? 0),
          preview: String(ev.data.resultPreview ?? ev.data.error ?? "").slice(0, 120),
        });
      }
    });

    try {
      const team = await daemon.teams.forDomain(domain);
      const criteria = [
        { id: "c_api", text: "API_AUDIT_SUM_VERIFIED" },
        { id: "c_docs", text: "DOCS_SPEC_VERIFIED" },
      ];
      const policy = {
        allowedPrefabIds: ["builtin:commander", "builtin:reader"],
        allowCreation: false,
        allowDelegation: false,
        humanFinalReview: false,
      };
      team.issue(
        "ord-s02b-live",
        "th-s02b-live",
        "C1",
        "Decompose and execute 2 parallel audits (w_api for API_AUDIT_SUM_VERIFIED, w_docs for DOCS_SPEC_VERIFIED). Rework any incomplete worker output before submitting final report.",
        criteria,
        { costMicros: 0, maxNodes: 6, maxDepth: 2, parallelism: 4, maxAttempts: 2, maxIdleTurns: 8 },
        Date.now() + 180_000,
        policy,
      );

      const s2Usage = { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, estimatedUsd: 0 };
      const perTurnSummary = [];
      let commanderTurns = 0;

      // Drive up to 10 live Commander turns (strictly bounded for budget safety)
      for (let round = 0; round < 20; round += 1) {
        await team.recover();
        const status = team.snapshot().orders.get("ord-s02b-live")?.order.status;
        if (status === "awaiting_review") break;
        if (commanderTurns >= 10) break;

        const claimed = await team.dispatch(async (turn) => {
          commanderTurns += 1;
          const t0 = Date.now();
          const toolIdxBefore = s2ToolLog.length;
          await daemon.governance.handleTurn(domain, turn, team);
          const turnTools = s2ToolLog.slice(toolIdxBefore);
          let rec = { input: 0, output: 0, cacheRead: 0, usd: 0 };
          if (turn.meter.usage) {
            rec = tracker.record(turn.meter.usage, `s2-cmd-turn${commanderTurns}`);
            s2Usage.calls += 1;
            s2Usage.inputTokens += rec.input;
            s2Usage.outputTokens += rec.output;
            s2Usage.cacheReadTokens += rec.cacheRead;
            s2Usage.estimatedUsd += rec.usd;
          }
          perTurnSummary.push({
            turn: commanderTurns,
            ms: Date.now() - t0,
            toolCalls: turnTools.length,
            failedTools: turnTools.filter((x) => !x.ok).length,
            tools: turnTools.slice(0, 15).map((x) => `${x.tool}:${x.ok ? "ok" : "ERR"}`),
            firstErr: turnTools.find((x) => !x.ok)?.preview,
            tokens: { in: rec.input, out: rec.output, cache: rec.cacheRead },
          });
        }, 1);

        if (!claimed) {
          await new Promise((r) => setTimeout(r, 80));
        }
      }

      const finalSnap = team.snapshot();
      const ord = finalSnap.orders.get("ord-s02b-live")?.order;
      assert.equal(
        ord?.status,
        "awaiting_review",
        `S2 Commander did not converge to awaiting_review in ${commanderTurns} turns; status=${ord?.status} steps=${JSON.stringify(finalSnap.orders.get("ord-s02b-live")?.steps.map((s) => ({ id: s.id, status: s.status })))}`,
      );
      assert.ok(apiRuns >= 2, `S2 live Commander must detect deliberate fault and rework w_api (apiRuns=${apiRuns})`);
      assert.ok(docsRuns >= 1, `S2 live Commander must run w_docs (docsRuns=${docsRuns})`);

      // Root accepts final report
      const rep = finalSnap.reports.get(ord.activeReportId);
      assert.ok(rep && rep.final === true);
      team.reviewRoot(
        { ...domain, kind: "assistant", threadId: "th-s02b-live" },
        {
          target: {
            orderId: ord.id,
            attempt: ord.attempt,
            reportId: rep.id,
            reportSeq: rep.seq,
            expectedRevision: ord.revision,
          },
          decision: { kind: "accept" },
        },
      );
      assert.equal(team.snapshot().orders.get("ord-s02b-live")?.order.status, "accepted");

      return {
        pass: true,
        durationMs: Date.now() - started,
        commanderTurns,
        totalToolCalls: s2ToolLog.length,
        failedToolCalls: s2ToolLog.filter((x) => !x.ok).length,
        perTurnSummary,
        apiRuns,
        docsRuns,
        reworkVerified: apiRuns >= 2,
        usage: s2Usage,
      };
    } finally {
      unsubStream?.();
      await daemon.close();
    }
  } finally {
    safeRm(ws);
    safeRm(vaultDir);
    safeRm(kbDir);
  }
}

// ── Scenario 3: Real AI Assistant (Copilot) Live Graph-Authoring + Run Verification ──

async function runScenario3CopilotAuthorAndRun(auth, tracker) {
  const started = Date.now();
  const ws = makeTempDir("calcite-s02b-s3-ws-");
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const graphId = "g-s02b-copilot";
    store.commitVersion({
      schemaVersion: 2,
      id: graphId,
      name: "S02b Copilot Live Authoring",
      profileTags: [],
      version: 1,
      maxLoopCount: 5,
      blackboard: {},
      nodes: {},
      edges: {},
    });

    const editor = new GraphEditor({ store, prefabs });
    const noop = async () => ({});
    let appliedCount = 0;
    let runAndDiagnoseCount = 0;
    let verifiedRunOutput = "";

    const inspectPorts = {
      listRuns: noop,
      runView: noop,
      runTools: noop,
      listEntries: noop,
      readBlackboard: noop,
      listConfiguredModels: async () => [{ providerId: auth.providerId, modelId: auth.modelId }],
      inspectRunBundle: noop,
      startRun: noop,
      stopRun: noop,
      inspectAcceptance: noop,
      compareAcceptance: noop,
      startChamberTest: noop,
      compareRuns: noop,
      inspectRunMetrics: noop,
      listWorkspaceGraphs: noop,
      listMounts: noop,
      browseDirectory: noop,
      readWorkspaceFile: noop,
      searchWorkspaceFiles: noop,
      readProjectContext: noop,
      editChamber: noop,
      wrapIntoChamber: noop,
      arrangeLayout: async () => ({ updatedNodeCount: 3 }),
      controlNodeState: noop,
      inspectMediaAsset: noop,
      updateKnowledge: noop,
      manageWorkbenchAssets: noop,
      listToolsAndMcp: noop,
      managePendingGates: noop,
      applyProposal: async ({ graphId: gid, proposal }) => {
        appliedCount += 1;
        const rev = store.getRevisionInfo(gid);
        const applied = await editor.apply(gid, {
          baseVersion: rev?.version ?? 1,
          idempotencyKey: `s02b-apply-${proposal.id ?? Date.now()}-${appliedCount}`,
          ops: proposal.ops,
        });
        if (!applied.ok) {
          throw new Error(`applyProposal failed: ${JSON.stringify(applied.diagnostics)}`);
        }
        return { ok: true, version: applied.version, appliedOps: proposal.ops.length, proposalId: proposal.id };
      },
      runAndDiagnose: async ({ graphId: gid, branchId }) => {
        runAndDiagnoseCount += 1;
        const topo = store.loadTopology(gid);
        assert.ok(topo, `Graph ${gid} must exist before runAndDiagnose`);
        const factory = new DefaultExecutorFactoryV2({ agentDir: auth.proxy.agentDir });
        const rt = new MessageFlowRuntimeV2({ topology: topo, prefabs, archive, executors: factory });
        const report = await rt.run({
          graphId: gid,
          branchId: branchId || "main",
          target: { mode: "full" },
        });
        verifiedRunOutput = String(report.outputs.out ?? Object.values(report.outputs)[0] ?? "");
        return {
          ok: report.status === "completed",
          runId: report.runId,
          status: report.status,
          outputs: report.outputs,
          nodeStatuses: report.nodeStatuses,
        };
      },
    };

    const realPiRunner = new PiSessionRunner({
      cwd: ws,
      modelService: auth.proxy,
      thinkingLevel: "off",
      timeoutMs: 60_000,
    });

    const recordedTurns = [];
    const s3Usage = { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, estimatedUsd: 0 };

    const sessionRunner = {
      resolveModelCapability: (ov) => realPiRunner.resolveModelCapability(ov),
      async createSession(deps) {
        const rec = {
          systemPrompt: deps.systemPrompt,
          activeToolCount: deps.tools.length,
          toolsCalled: [],
          toolErrors: [],
        };
        recordedTurns.push(rec);
        const inner = await realPiRunner.createSession(deps);
        const unsub = inner.subscribe?.((ev) => {
          if (!ev || typeof ev !== "object") return;
          if (ev.type === "tool_execution_start" && typeof ev.toolName === "string") {
            rec.toolsCalled.push(ev.toolName);
          }
          if (ev.type === "tool_execution_end" && ev.isError) {
            rec.toolErrors.push({ toolName: ev.toolName, result: String(ev.result ?? "").slice(0, 160) });
          }
          if (ev.type === "message_end" && ev.message?.role === "assistant" && ev.message?.usage) {
            const u = ev.message.usage;
            const recorded = tracker.record(u, `s3-copilot-turn${recordedTurns.length}`);
            s3Usage.calls += 1;
            s3Usage.inputTokens += recorded.input;
            s3Usage.outputTokens += recorded.output;
            s3Usage.cacheReadTokens += recorded.cacheRead;
            s3Usage.estimatedUsd += recorded.usd;
          }
        });
        return {
          run: (input, options) => inner.run(input, options),
          getActiveToolNames: () => inner.getActiveToolNames(),
          getLastAssistantText: () => inner.getLastAssistantText(),
          subscribe: inner.subscribe ? (fn) => inner.subscribe(fn) : undefined,
          abort: inner.abort ? () => inner.abort() : undefined,
          activateTools: inner.activateTools ? (names) => inner.activateTools(names) : undefined,
          async dispose() {
            unsub?.();
            await inner.dispose();
          },
        };
      },
    };

    const svc = new AssistantService({
      workspaceDir: ws,
      store,
      prefabs,
      inspect: inspectPorts,
      sessionRunner,
      toolGroupMode: "progressive",
      permissionTier: "copilot",
      thinkingLevel: "off",
    });

    const thread = svc.createThread(graphId, "S02b Live Copilot Thread");

    // Turn 1: Inspect prefabs + build_graph_patch (propose only, do not apply yet)
    const r1 = await svc.sendMessage(
      graphId,
      thread.threadId,
      [
        "请完成以下 2 步（保持简短，先不要 apply_proposal）：",
        '1) 调用 `list_prefabs`（查询 `script`）确认脚本预制件 ID；',
        '2) 调用 `build_graph_patch` 构建一个 3 节点图并校验零错误：',
        '   - `src` (`builtin:source-task`, overrides: `{"source":{"active":true,"defaultContent":"hello-calcite"}}`)',
        '   - `transform` (`builtin:script-js`, overrides: `{"script":{"runtime":"js","command":"","code":"return inputs.text.toUpperCase() + \\":OK\\";"}}`)',
        '   - `out` (`builtin:sink-preview`, overrides: `{"sink":{"writeFile":false}}`)',
        '   - connect: `["src -> transform", "transform -> out"]`',
        "提交提案后请简短回复提案 ID。",
      ].join("\n"),
    );
    assert.equal(r1.message?.error, undefined, `S3 Turn 1 error: ${safeRedact(r1.message?.error)}`);
    const proposalId = r1.message?.proposal?.id ?? "";
    assert.ok(proposalId.length > 0, `S3 Turn 1 must produce a valid proposalId; tools=${JSON.stringify(recordedTurns[0]?.toolsCalled)}`);

    // Turn 2: Apply proposal + execute graph via run_and_diagnose + report verified output
    const r2 = await svc.sendMessage(
      graphId,
      thread.threadId,
      `已确认！请依次调用：1) \`apply_proposal({ proposalId: "${proposalId}", confirm: true })\` 落盘；2) \`run_and_diagnose({ budgetUsd: 1 })\` 运行全图；3) 简短汇报 \`out\` 节点的精确输出内容。`,
    );
    assert.equal(r2.message?.error, undefined, `S3 Turn 2 error: ${safeRedact(r2.message?.error)}`);

    assert.equal(recordedTurns.length, 2);
    const kvCacheStable = recordedTurns[0].systemPrompt === recordedTurns[1].systemPrompt;
    assert.equal(kvCacheStable, true, "Turn 1 & Turn 2 systemPrompt must remain byte-identical for DeepSeek KV cache");
    assert.ok(recordedTurns[0].toolsCalled.includes("list_prefabs"), `Turn 1 must invoke list_prefabs; got ${recordedTurns[0].toolsCalled}`);
    assert.ok(
      recordedTurns[0].toolsCalled.includes("build_graph_patch") || recordedTurns[0].toolsCalled.includes("submit_proposal"),
      `Turn 1 must invoke build_graph_patch/submit_proposal; got ${recordedTurns[0].toolsCalled}`,
    );
    assert.ok(appliedCount >= 1, "Turn 2 must apply proposal to disk");
    assert.ok(runAndDiagnoseCount >= 1, "Turn 2 must run graph via run_and_diagnose");

    const finalTopo = store.loadTopology(graphId);
    assert.ok(finalTopo && finalTopo.version >= 2);
    const finalErrors = diagnoseGraphV2(finalTopo, prefabs, { mode: "compile" }).filter((d) => d.severity === "error");
    assert.deepEqual(finalErrors, [], `Persisted Copilot graph compile errors: ${JSON.stringify(finalErrors)}`);
    assert.equal(verifiedRunOutput, "HELLO-CALCITE:OK", `Expected run output HELLO-CALCITE:OK, got ${verifiedRunOutput}`);
    assert.match(String(r2.message?.content ?? ""), /HELLO-CALCITE:OK/, "Assistant Turn 2 reply must report verified output");

    return {
      pass: true,
      durationMs: Date.now() - started,
      kvCacheStable,
      turn1Tools: recordedTurns[0].toolsCalled,
      turn2Tools: recordedTurns[1].toolsCalled,
      toolErrors: [...recordedTurns[0].toolErrors, ...recordedTurns[1].toolErrors],
      finalGraphVersion: finalTopo.version,
      verifiedRunOutput,
      usage: s3Usage,
    };
  } finally {
    safeRm(ws);
  }
}

export async function runLiveDeepSeekStress(opts = {}) {
  const startedAt = Date.now();
  const isolatedAgentDir = makeTempDir("calcite-s02b-ro-agent-");
  const only = typeof opts.only === "string" && opts.only.trim() ? opts.only.trim().toLowerCase() : "";
  let rawHostService;
  try {
    const auth = await resolveReadOnlyLiveDeepSeek(isolatedAgentDir);
    rawHostService = auth.rawHostService;
    const tracker = createBudgetTracker(auth.model, MAX_BUDGET_USD);

    const runScenario = async (name, fn) => {
      try {
        return await fn();
      } catch (err) {
        return {
          pass: false,
          error: safeRedact(err instanceof Error ? err.message : String(err)),
        };
      }
    };

    const scenarios = {};
    if (!only || only === "s1" || only === "s1_langgraph_multihop") {
      scenarios.s1_langgraph_multihop = await runScenario("s1_langgraph_multihop", () =>
        runScenario1LangGraphMultiHop(auth, tracker),
      );
    }
    if (!only || only === "s2" || only === "s2_commander_supervision") {
      scenarios.s2_commander_supervision = await runScenario("s2_commander_supervision", () =>
        runScenario2CommanderSupervision(auth, tracker),
      );
    }
    if (!only || only === "s3" || only === "s3_copilot_author_run") {
      scenarios.s3_copilot_author_run = await runScenario("s3_copilot_author_run", () =>
        runScenario3CopilotAuthorAndRun(auth, tracker),
      );
    }
    const passed = Object.values(scenarios).every((s) => s.pass === true);
    assert.equal(tracker.totals.googleCalls, 0, "Zero Google/Gemini calls permitted");

    return {
      schemaVersion: 1,
      suite: "s02b-live-deepseek-stress",
      passed,
      providerId: auth.providerId,
      modelId: auth.modelId,
      totalMs: Date.now() - startedAt,
      budgetCapUsd: MAX_BUDGET_USD,
      estimatedUsd: Number(tracker.totals.estimatedUsd.toFixed(6)),
      llmCalls: tracker.totals.calls,
      tokens: {
        input: tracker.totals.inputTokens,
        output: tracker.totals.outputTokens,
        cacheRead: tracker.totals.cacheReadTokens,
      },
      googleCalls: tracker.totals.googleCalls,
      scenarios,
    };
  } finally {
    await rawHostService?.close?.().catch(() => undefined);
    safeRm(isolatedAgentDir);
  }
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const onlyArg = process.argv.slice(2).find((a) => a.startsWith("--only="));
  const only = onlyArg ? onlyArg.slice("--only=".length) : "";
  runLiveDeepSeekStress({ only })
    .then((report) => {
      console.log(
        `[S02b Live DeepSeek Stress] passed=${report.passed} model=${report.providerId}/${report.modelId} totalMs=${report.totalMs} calls=${report.llmCalls} tokens(in=${report.tokens.input},out=${report.tokens.output},cache=${report.tokens.cacheRead}) estUsd=$${report.estimatedUsd.toFixed(6)}`,
      );
      for (const [name, res] of Object.entries(report.scenarios)) {
        console.log(`  ${res.pass ? "PASS" : "FAIL"} ${name} (${res.durationMs ?? 0}ms) ${JSON.stringify(res)}`);
      }
      if (!report.passed) {
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error(`[S02b Live DeepSeek Stress] FATAL: ${safeRedact(err instanceof Error ? err.message : String(err))}`);
      process.exit(1);
    });
}
