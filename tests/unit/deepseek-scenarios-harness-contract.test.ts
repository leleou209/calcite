/**
 * QA-3 Contract Gate — Verifies the dual-mode DeepSeek 3-Scenario + AI Assistant E2E harness:
 * 1. Direct programmatic execution in default mock-HTTP mode passes all 4 scenarios with 0 Google calls,
 *    valid MP4/SRT output, slimmed Commander governance tools (<18 KB), hard ownedPaths blocking,
 *    evaluateMechanicalChecks hallucination guard, progressive Assistant tool group (~14 KB),
 *    KV-cache byte-identical systemPrompt, and <35 KB full tool payload;
 * 2. CLI execution (`node tests/live/deepseek-scenarios-e2e.mjs --json`) exits 0 and emits valid JSON scorecard;
 * 3. `--live` mode without `DEEPSEEK_API_KEY` AND with an isolated empty `CALCITE_AGENT_DIR` fails loudly
 *    with an actionable error (never silent pass).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

interface DeepSeekScorecard {
  schemaVersion: number;
  mode: "mock-http" | "live";
  passed: boolean;
  totalMs: number;
  budgetLimitUsd: number;
  estimatedUsd: number;
  llmCalls: number;
  tokens: { input: number; output: number; cacheHit: number };
  modelsUsed: string[];
  googleCalls: number;
  mockHttpRequestCount: number;
  scenarios: {
    s1_langgraph_react: {
      pass: boolean;
      durationMs: number;
      turns: number;
      toolCallsExecuted: number;
      llmIssuedRealToolCall: boolean;
      cacheHitTokens: number;
      blackboardMessageCount: number;
      templateCompileErrors: number;
    };
    s2_copy_image_video: {
      pass: boolean;
      durationMs: number;
      sceneCount: number;
      mp4Bytes: number;
      mp4Dimensions: string;
      mp4DurationSec: number;
      srtBytes: number;
      templateCompileErrors: number;
    };
    s3_supervised_diffusion: {
      pass: boolean;
      durationMs: number;
      commanderToolCalled: string;
      commanderSchemaBytes: number;
      nullArgsNormalized: boolean;
      selectedStaticWorker: string;
      ephemeralBurstTriggered: boolean;
      throttledLimit: number;
      recoveredLimit: number;
      ownedPathsBlocked: boolean;
      mechanicalHallucinationCaught: boolean;
      templateCompileErrors: number;
    };
    s4_ai_assistant: {
      pass: boolean;
      durationMs: number;
      toolGroupMode: string;
      activeToolCount: number;
      toolPayloadBytes: number;
      coreToolPayloadBytes: number;
      kvCacheStable: boolean;
      cacheHitTokens: number;
      appliedProposalId: string;
      appliedWithoutOpsRepeat: boolean;
      finalGraphVersion: number;
    };
  };
}

interface DeepSeekHarnessModule {
  MAX_LIVE_BUDGET_USD: number;
  runDeepSeekScenariosScorecard(options?: {
    live?: boolean;
    useCalciteAuth?: boolean;
    apiKey?: string;
    agentDir?: string;
    budgetLimitUsd?: number;
  }): Promise<DeepSeekScorecard>;
}

const HARNESS_PATH = resolve(fileURLToPath(new URL("../live/deepseek-scenarios-e2e.mjs", import.meta.url)));

async function loadHarness(): Promise<DeepSeekHarnessModule> {
  return (await import(pathToFileURL(HARNESS_PATH).href)) as DeepSeekHarnessModule;
}

test("QA-3 DeepSeek E2E harness: mock-HTTP scorecard passes all 4 scenarios with strict invariants", async () => {
  const { MAX_LIVE_BUDGET_USD, runDeepSeekScenariosScorecard } = await loadHarness();
  const scorecard = await runDeepSeekScenariosScorecard({ live: false });

  assert.equal(scorecard.mode, "mock-http");
  assert.equal(scorecard.passed, true);
  assert.equal(scorecard.googleCalls, 0);
  assert.equal(scorecard.budgetLimitUsd, MAX_LIVE_BUDGET_USD);
  assert.ok(scorecard.modelsUsed.includes("deepseek-v4-pro"), "Must exercise deepseek-v4-pro");
  assert.ok(scorecard.modelsUsed.includes("deepseek-flash"), "Must exercise deepseek-flash");
  assert.ok(scorecard.tokens.cacheHit > 0, "Multi-turn mock calls must record DeepSeek KV prompt cache hits");

  // S1: LangGraph ReAct
  const s1 = scorecard.scenarios.s1_langgraph_react;
  assert.equal(s1.pass, true);
  assert.equal(s1.turns, 2);
  assert.equal(s1.toolCallsExecuted, 1);
  assert.equal(s1.llmIssuedRealToolCall, true);
  assert.equal(s1.templateCompileErrors, 0);

  // S2: Copy -> Image -> Video (bundled FFmpeg MP4 + SRT)
  const s2 = scorecard.scenarios.s2_copy_image_video;
  assert.equal(s2.pass, true);
  assert.equal(s2.sceneCount, 2);
  assert.ok(s2.mp4Bytes > 1000, `Expected real MP4 > 1KB, got ${s2.mp4Bytes}`);
  assert.ok(s2.mp4DurationSec >= 2.5, `Expected MP4 duration >= 2.5s, got ${s2.mp4DurationSec}`);
  assert.ok(s2.srtBytes > 20, "SRT output must be non-empty");
  assert.equal(s2.templateCompileErrors, 0);

  // S3: Supervised Diffusion + Commander tools + ownedPaths + evaluateMechanicalChecks
  const s3 = scorecard.scenarios.s3_supervised_diffusion;
  assert.equal(s3.pass, true);
  assert.equal(s3.commanderToolCalled, "updatePlan");
  assert.ok(s3.commanderSchemaBytes > 0 && s3.commanderSchemaBytes < 18_000);
  assert.equal(s3.nullArgsNormalized, true);
  assert.equal(s3.ephemeralBurstTriggered, true);
  assert.equal(s3.ownedPathsBlocked, true);
  assert.equal(s3.mechanicalHallucinationCaught, true);
  assert.ok(s3.recoveredLimit > s3.throttledLimit);
  assert.equal(s3.templateCompileErrors, 0);

  // S4: AI Assistant (progressive core + <35 KB full payload + KV-cache byte-identical systemPrompt + apply_proposal by proposalId)
  const s4 = scorecard.scenarios.s4_ai_assistant;
  assert.equal(s4.pass, true);
  assert.equal(s4.toolGroupMode, "progressive");
  assert.ok(s4.activeToolCount > 0 && s4.activeToolCount <= 20, `Expected <=20 progressive core tools, got ${s4.activeToolCount}`);
  assert.ok(s4.toolPayloadBytes < 35_000, `Expected tool payload < 35KB, got ${s4.toolPayloadBytes}`);
  assert.ok(s4.coreToolPayloadBytes > 0 && s4.coreToolPayloadBytes < s4.toolPayloadBytes);
  assert.equal(s4.kvCacheStable, true);
  assert.ok(typeof s4.appliedProposalId === "string" && s4.appliedProposalId.length > 0, "appliedProposalId must be non-empty");
  assert.equal(s4.appliedWithoutOpsRepeat, true);
  assert.ok(s4.finalGraphVersion >= 2);
});

test("QA-3 DeepSeek E2E harness: CLI --json outputs valid scorecard and --live fails loudly without credentials", async () => {
  const { runDeepSeekScenariosScorecard } = await loadHarness();
  const emptyAgentDir = mkdtempSync(join(tmpdir(), "calcite-e2e-empty-agent-"));
  try {
    await assert.rejects(
      () => runDeepSeekScenariosScorecard({ live: true, apiKey: "", agentDir: emptyAgentDir }),
      /DEEPSEEK_API_KEY is required/i,
    );

    const cliOk = spawnSync(process.execPath, [HARNESS_PATH, "--json"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 120_000,
    });
    assert.equal(cliOk.error, undefined, `CLI --json spawn error: ${cliOk.error?.message}`);
    assert.equal(cliOk.status, 0, `CLI --json failed (exit ${cliOk.status}): ${cliOk.stderr}`);
    const parsed = JSON.parse(cliOk.stdout.trim());
    assert.equal(parsed.passed, true);
    assert.equal(parsed.mode, "mock-http");
    assert.equal(parsed.googleCalls, 0);
    assert.deepEqual(Object.keys(parsed.scenarios).sort(), [
      "s1_langgraph_react",
      "s2_copy_image_video",
      "s3_supervised_diffusion",
      "s4_ai_assistant",
    ]);

    const envWithoutKey: NodeJS.ProcessEnv = { ...process.env, CALCITE_AGENT_DIR: emptyAgentDir };
    delete envWithoutKey.DEEPSEEK_API_KEY;
    const cliLiveFail = spawnSync(process.execPath, [HARNESS_PATH, "--live"], {
      encoding: "utf8",
      env: envWithoutKey,
      windowsHide: true,
      timeout: 90_000,
    });
    assert.equal(cliLiveFail.error, undefined, `CLI --live spawn error: ${cliLiveFail.error?.message}`);
    assert.equal(cliLiveFail.status, 1, "--live without DEEPSEEK_API_KEY or configured Calcite DeepSeek must exit 1");
    assert.match(cliLiveFail.stderr, /DEEPSEEK_API_KEY is required/i);
  } finally {
    rmSync(emptyAgentDir, { recursive: true, force: true });
  }
});
