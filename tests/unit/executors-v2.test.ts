/**
 * M4-A 执行器 v2 确定性单测（零 LLM / 零网络）。
 *
 * 覆盖：ScriptNodeExecutor（环境白名单、退出码、超时强杀、AbortSignal、P1-20 解析器）、
 * GateNodeExecutor（4 种决策 + 缺 hook + 取消）、SubgraphNodeExecutor（映射/成本/深度熔断）、
 * PiNodeExecutorV2（P1-02 单次 usage、P1-03 usage.cost.total、只读白名单、黑板 prompt、
 * sessionDir 锚定主工作区）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CompiledNodePlan,
  ExecutorCreateContextV2,
  GateDecision,
  NodeConfig,
  NodeHooksV2,
  NodeRequestV2,
  ToolTraceRecord,
} from "@calcite/contract";
import {
  buildScriptEnv,
  buildSystemPrompt,
  DefaultExecutorFactoryV2,
  GateNodeExecutor,
  parseTestFrameworkOutput,
  PassthroughExecutor,
  PiNodeExecutorV2,
  resolveSlotSessionDir,
  resolveToolWhitelist,
  ScriptNodeExecutor,
  SubgraphNodeExecutor,
  type PiExecutionBudgetPort,
  type PiSessionCreateArgs,
  type PiSessionLike,
  type SubgraphInvokeRequest,
} from "@calcite/node-agent";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(t: { after: (fn: () => void) => void }, dir: string): void {
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
    } catch {
      /* ignore */
    }
  });
}

const BASE_CONFIG: NodeConfig = {
  label: "n",
  persona: "P",
  toolMode: "readwrite",
  tools: [],
  references: [],
  outputContract: { mode: "text" },
  joinPolicy: "AND",
  retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
  blackboardReads: [],
  blackboardWrites: [],
  workspaceIsolation: "shared",
  snapshotBeforeRun: false,
};

function plan(
  primitive: CompiledNodePlan["primitive"],
  configPatch: Partial<NodeConfig> = {},
  uid = "n1",
): CompiledNodePlan {
  return {
    uid,
    primitive,
    execMode: "active",
    config: { ...BASE_CONFIG, ...configPatch },
    configHash: "h",
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
  };
}

function ctx(workspaceDir: string): ExecutorCreateContextV2 {
  return { workspaceDir, graphId: "g", runId: "r", branchId: "b" };
}

function req(
  node: CompiledNodePlan,
  patch: Partial<NodeRequestV2> = {},
): NodeRequestV2 {
  return {
    node,
    input: "hello",
    entry: 1,
    blackboardSlice: {},
    cwd: patch.cwd ?? process.cwd(),
    ...patch,
  };
}

// ═══════════════════════════════════════════════════════════
// P1-20 解析器
// ═══════════════════════════════════════════════════════════

test("parseTestFrameworkOutput：pytest 失败在前/在后都准确", () => {
  assert.deepEqual(parseTestFrameworkOutput("pytest", "1 failed, 2 passed, 1 skipped in 0.2s"), {
    passed: 2,
    failed: 1,
    skipped: 1,
  });
  assert.deepEqual(parseTestFrameworkOutput("pytest", "2 passed, 1 failed in 0.2s"), {
    passed: 2,
    failed: 1,
    skipped: 0,
  });
  assert.deepEqual(parseTestFrameworkOutput("pytest", "3 passed in 0.1s"), {
    passed: 3,
    failed: 0,
    skipped: 0,
  });
});

test("parseTestFrameworkOutput：jest 冒号/逗号、vitest 竖线、go 排子测试、cargo", () => {
  assert.deepEqual(parseTestFrameworkOutput("jest", "Tests:       1 failed, 2 passed, 3 total"), {
    passed: 2,
    failed: 1,
    skipped: 0,
  });
  assert.deepEqual(parseTestFrameworkOutput("jest", "Tests:       3 passed, 3 total"), {
    passed: 3,
    failed: 0,
    skipped: 0,
  });
  assert.deepEqual(parseTestFrameworkOutput("vitest", "Tests  1 failed | 2 passed (3)"), {
    passed: 2,
    failed: 1,
    skipped: 0,
  });
  const go = [
    "--- PASS: TestA",
    "    --- PASS: TestA/sub", // 子测试不得计入
    "--- PASS: TestB",
    "--- FAIL: TestC",
    "--- SKIP: TestD",
    "FAIL\tpkg\t0.1s",
  ].join("\n");
  assert.deepEqual(parseTestFrameworkOutput("go_test", go), { passed: 2, failed: 1, skipped: 1 });
  assert.deepEqual(
    parseTestFrameworkOutput("cargo_test", "test result: FAILED. 4 passed; 1 failed; 2 ignored; 0 measured; 0 filtered out"),
    { passed: 4, failed: 1, skipped: 2 },
  );
  assert.equal(parseTestFrameworkOutput("npm_test", "Tests: 2 passed"), undefined);
  assert.equal(parseTestFrameworkOutput(undefined, "anything"), undefined);
});

// ═══════════════════════════════════════════════════════════
// ScriptNodeExecutor
// ═══════════════════════════════════════════════════════════

test("buildScriptEnv：注入 Windows/POSIX 最小基础环境，envAllowList 只做额外允许", () => {
  const base: NodeJS.ProcessEnv = {
    PATH: "path-value",
    SystemRoot: "C:\\Windows",
    HOME: "/home/u",
    TMPDIR: "/tmp",
    SECRET: "should-not-leak",
    EXTRA: "ok",
    PATHEXT: ".EXE;.CMD",
    ComSpec: "C:\\Windows\\System32\\cmd.exe",
    TEMP: "C:\\Temp",
    TMP: "C:\\Temp",
    USERPROFILE: "C:\\Users\\u",
    APPDATA: "C:\\Users\\u\\AppData\\Roaming",
    LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
    LANG: "C.UTF-8",
  };
  const env = buildScriptEnv(["EXTRA"], base);
  assert.equal(env.PATH, "path-value");
  assert.equal(env.EXTRA, "ok");
  assert.equal(env.SECRET, undefined, "未允许的变量绝不能透传");
  if (process.platform === "win32") {
    assert.equal(env.SystemRoot, "C:\\Windows");
    assert.equal(env.ComSpec, "C:\\Windows\\System32\\cmd.exe");
    assert.equal(env.PATHEXT, ".EXE;.CMD");
  } else {
    assert.equal(env.HOME, "/home/u");
    assert.equal(env.TMPDIR, "/tmp");
  }
});

test("ScriptNodeExecutor：退出码 0 → PASS，非 0 → REJECT，并写入 toolTrace", async (t) => {
  const ws = tmp("calcite-exec-script-");
  cleanup(t, ws);
  const traces: ToolTraceRecord[] = [];
  const hooks: NodeHooksV2 = { onToolTrace: (trace) => void traces.push(trace) };

  const envNode = plan("script", {
    toolMode: "none",
    script: {
      command:
        "node -e \"process.stdout.write((process.env.PATH?'path;':'') + (process.env.SystemRoot?'root':''))\"",
    },
  });
  const envRes = await new ScriptNodeExecutor(envNode, { runId: "r" }).execute(req(envNode, { cwd: ws }));
  assert.equal(envRes.verdict, "PASS");
  assert.match(envRes.content, /path;/, "PATH 必须真实进入子进程");
  if (process.platform === "win32") assert.match(envRes.content, /root/, "SystemRoot 必须真实进入子进程");

  const ok = new ScriptNodeExecutor(plan("script", { toolMode: "none", script: { command: "node -e \"process.stdout.write('hello')\"" } }), {
    runId: "r",
    branchId: "b",
  });
  const okRes = await ok.execute(req(plan("script", { toolMode: "none" }), { cwd: ws, hooks }));
  assert.equal(okRes.verdict, "PASS");
  assert.equal(okRes.route, "pass");
  assert.equal(okRes.exitCode, 0);
  assert.match(okRes.content, /hello/);

  const bad = new ScriptNodeExecutor(plan("script", { toolMode: "none", script: { command: "node -e \"process.stderr.write('boom'); process.exit(3)\"" } }), {
    runId: "r",
  });
  const badRes = await bad.execute(req(plan("script", { toolMode: "none" }), { cwd: ws, hooks }));
  assert.equal(badRes.verdict, "REJECT");
  assert.equal(badRes.route, "fail");
  assert.equal(badRes.exitCode, 3);
  assert.match(badRes.reason ?? "", /boom/);

  assert.equal(traces.length, 2);
  assert.equal(traces[0]!.toolName, "script");
  assert.equal(traces[0]!.status, "ok");
  assert.equal(traces[0]!.exitCode, 0);
  assert.equal(traces[1]!.exitCode, 3);
});

test("ScriptNodeExecutor：具名 pytest 输出 → testCounts", async (t) => {
  const ws = tmp("calcite-exec-pytest-");
  cleanup(t, ws);
  const node = plan("script", {
    toolMode: "none",
    script: {
      command: "node -e \"console.log('1 failed, 2 passed, 1 skipped')\"",
      testFramework: "pytest",
    },
  });
  const ex = new ScriptNodeExecutor(node, { runId: "r" });
  const res = await ex.execute(req(node, { cwd: ws }));
  assert.deepEqual(res.testCounts, { passed: 2, failed: 1, skipped: 1 });
  assert.equal(res.verdict, "PASS", "退出码 0 就是 PASS；testCounts 只是证据");
});

test("ScriptNodeExecutor：超时强杀 + AbortSignal 取消", async (t) => {
  const ws = tmp("calcite-exec-timeout-");
  cleanup(t, ws);
  const node = plan("script", {
    toolMode: "none",
    script: {
      command: "node -e \"setTimeout(()=>process.exit(0), 10000)\"",
      timeoutMs: 150,
    },
  });
  const started = Date.now();
  const res = await new ScriptNodeExecutor(node, { runId: "r" }).execute(req(node, { cwd: ws }));
  assert.ok(res.error?.includes("script_timeout"), `应超时，实际：${res.error}`);
  assert.ok(Date.now() - started < 5000, "超时必须真正杀掉进程，不能等 10s");

  const abortNode = plan("script", {
    toolMode: "none",
    script: { command: "node -e \"setTimeout(()=>process.exit(0), 10000)\"" },
  });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 80);
  const abortRes = await new ScriptNodeExecutor(abortNode, { runId: "r" }).execute(
    req(abortNode, { cwd: ws, signal: ac.signal }),
  );
  assert.equal(abortRes.error, "aborted");
});

// ═══════════════════════════════════════════════════════════
// GateNodeExecutor
// ═══════════════════════════════════════════════════════════

test("GateNodeExecutor：approve / edit_and_approve / reject / route 四种决策", async (t) => {
  const ws = tmp("calcite-exec-gate-");
  cleanup(t, ws);
  const node = plan("gate", { toolMode: "none", gate: { promptTemplate: "审批 {nodeUid}: {input}", allowEditPayload: true } });

  const run = async (decision: GateDecision | (Omit<GateDecision, "action"> & { action: "edit_and_approve" })) => {
    let seen: unknown;
    const hooks: NodeHooksV2 = {
      askGate: async (request) => {
        seen = request;
        return decision as GateDecision;
      },
    };
    const ex = new GateNodeExecutor(node, ctx(ws));
    return { res: await ex.execute(req(node, { input: "payload", cwd: ws, hooks })), seen };
  };

  const approve = await run({ requestId: "x", action: "approve", decidedAt: 1 });
  assert.deepEqual(
    { content: approve.res.content, verdict: approve.res.verdict, route: approve.res.route },
    { content: "payload", verdict: "PASS", route: "approve" },
  );
  assert.match((approve.seen as any).prompt, /n1/);
  assert.equal((approve.seen as any).currentPayload, "payload");

  const edit = await run({ requestId: "x", action: "edit_and_approve", editedPayload: "edited", decidedAt: 1 });
  assert.deepEqual(
    { content: edit.res.content, verdict: edit.res.verdict, route: edit.res.route },
    { content: "edited", verdict: "PASS", route: "approve" },
  );

  const reject = await run({ requestId: "x", action: "reject", reason: "不行", decidedAt: 1 });
  assert.deepEqual(
    { content: reject.res.content, verdict: reject.res.verdict, reason: reject.res.reason },
    { content: "payload", verdict: "REJECT", reason: "不行" },
  );

  const routed = await run({ requestId: "x", action: "route", route: "left", editedPayload: "routed", decidedAt: 1 });
  assert.deepEqual(
    { content: routed.res.content, verdict: routed.res.verdict, route: routed.res.route },
    { content: "routed", verdict: "PASS", route: "left" },
  );
});

test("GateNodeExecutor：缺 askGate hook fail-loud；AbortSignal 快速退出", async (t) => {
  const ws = tmp("calcite-exec-gate2-");
  cleanup(t, ws);
  const node = plan("gate", { toolMode: "none" });
  const ex = new GateNodeExecutor(node, ctx(ws));

  const missing = await ex.execute(req(node, { cwd: ws }));
  assert.equal(missing.error, "missing_askGate_hook");

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 40);
  const hooks: NodeHooksV2 = { askGate: () => new Promise<GateDecision>(() => undefined) };
  const res = await ex.execute(req(node, { cwd: ws, signal: ac.signal, hooks }));
  assert.equal(res.error, "aborted");
});

// ═══════════════════════════════════════════════════════════
// SubgraphNodeExecutor
// ═══════════════════════════════════════════════════════════

test("SubgraphNodeExecutor：inputMap/outputMap + cost 透传；depth >= 5 熔断", async (t) => {
  const ws = tmp("calcite-exec-subgraph-");
  cleanup(t, ws);
  const node = plan("subgraph", {
    toolMode: "none",
    subgraph: { targetGraphId: "child", inputMap: { src: "$input" }, outputMap: { out: "final" } },
  });
  let seen: SubgraphInvokeRequest | undefined;
  const runner = async (invoke: SubgraphInvokeRequest) => {
    seen = invoke;
    return {
      output: "whole",
      outputs: { out: "child-output" },
      cost: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, estimatedUsd: 0.01, durationMs: 5, model: "m" },
    };
  };
  const ex = new SubgraphNodeExecutor(node, ctx(ws), { runSubgraph: runner, depth: 0 });
  const res = await ex.execute(req(node, { cwd: ws }));
  assert.equal(res.content, "child-output");
  assert.equal(res.verdict, "PASS");
  assert.equal(res.cost?.estimatedUsd, 0.01);
  assert.equal(seen?.targetGraphId, "child");
  assert.equal(seen?.inputs.src, "hello");
  assert.equal(seen?.depth, 1);

  let called = false;
  const deep = new SubgraphNodeExecutor(node, ctx(ws), {
    runSubgraph: async () => {
      called = true;
      return { output: "", outputs: {} };
    },
    depth: 5,
  });
  const deepRes = await deep.execute(req(node, { cwd: ws }));
  assert.match(deepRes.error ?? "", /subgraph_depth_exceeded/);
  assert.equal(called, false);
});

// ═══════════════════════════════════════════════════════════
// PiNodeExecutorV2（纯内存事件仿真）
// ═══════════════════════════════════════════════════════════

class FakeSession implements PiSessionLike {
  listeners: Array<(event: unknown) => void> = [];
  prompts: string[] = [];
  disposed = false;
  aborted = false;
  activeTools: string[] = [];
  lastText = "done";
  statsCalls = 0;
  toolDeactivations = 0;
  private readonly emitScript: (session: FakeSession) => void | Promise<void>;

  constructor(emitScript: (session: FakeSession) => void | Promise<void>) {
    this.emitScript = emitScript;
  }

  subscribe(listener: (event: unknown) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }
  emit(event: unknown): void {
    for (const l of this.listeners) l(event);
  }
  async prompt(text: string, _options?: unknown): Promise<void> {
    this.prompts.push(text);
    await this.emitScript(this);
  }
  async sendUserMessage(text: string, _options?: unknown): Promise<void> {
    this.prompts.push(text);
    await this.emitScript(this);
  }
  async abort(): Promise<void> {
    this.aborted = true;
  }
  dispose(): void {
    this.disposed = true;
  }
  getLastAssistantText(): string | undefined {
    return this.lastText;
  }
  getSessionStats(): { tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }; cost: number } {
    this.statsCalls++;
    // 故意给一个很大的会话累计值：一旦实现误用 stats，测试就会抓到。
    return { tokens: { input: 999, output: 999, cacheRead: 999, cacheWrite: 999 }, cost: 999 };
  }
  getActiveToolNames(): string[] {
    return this.activeTools;
  }
  setActiveToolsByName(toolNames: string[]): void {
    this.toolDeactivations++;
    this.activeTools = [...toolNames];
  }
  refreshContext(): void {}
}

function budgetPort(opts: {
  maxToolCalls?: number;
  maxWallClockMs?: number;
  wrapUpMs?: number;
}): PiExecutionBudgetPort {
  let toolCalls = 0;
  let current: { reason: "tool_calls" | "wall_clock"; limit: number; used: number; at: number } | undefined;
  const startedAt = Date.now();
  const wall = opts.maxWallClockMs;
  return {
    ...(opts.maxToolCalls !== undefined ? { maxToolCalls: opts.maxToolCalls } : {}),
    ...(wall !== undefined ? { maxWallClockMs: wall } : {}),
    wrapUpMs: opts.wrapUpMs ?? 500,
    consumeToolCall() {
      toolCalls++;
      if (wall !== undefined && current === undefined && Date.now() - startedAt > wall) {
        current = { reason: "wall_clock", limit: wall, used: Date.now() - startedAt, at: Date.now() };
      }
      if (current === undefined && opts.maxToolCalls !== undefined && toolCalls > opts.maxToolCalls) {
        current = { reason: "tool_calls", limit: opts.maxToolCalls, used: toolCalls, at: Date.now() };
      }
      return current ? { ok: false as const, ...current } : { ok: true as const, used: toolCalls };
    },
    markWallClockExhausted() {
      if (current !== undefined || wall === undefined) return undefined;
      const elapsed = Date.now() - startedAt;
      if (elapsed <= wall) return undefined;
      current = { reason: "wall_clock", limit: wall, used: elapsed, at: Date.now() };
      return current;
    },
    exhausted() {
      return current;
    },
    remainingWallMs() {
      return wall === undefined ? undefined : Math.max(0, wall - (Date.now() - startedAt));
    },
  };
}

function assistantMessage(usage: Record<string, unknown>) {
  return { type: "message_end", message: { role: "assistant", model: "fake-model", usage } };
}

test("PiNodeExecutorV2：message_end 单次计费、usage.cost.total 采纳、turn_end 不双计", async (t) => {
  const ws = tmp("calcite-exec-pi-");
  cleanup(t, ws);
  const traces: ToolTraceRecord[] = [];
  let created: PiSessionCreateArgs | undefined;
  const fake = new FakeSession((s) => {
    s.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "a" } });
    // user / toolResult 的 message_end 绝不能计入 usage。
    s.emit({ type: "message_end", message: { role: "user", content: "u", usage: { input: 1000, output: 1000, cacheRead: 1000, cost: { total: 50 } } } });
    s.emit(assistantMessage({ input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: { total: 0.42 } }));
    // 同一条 assistant message 又通过 turn_end 发一次——必须忽略。
    s.emit({ type: "turn_end", message: { role: "assistant", model: "fake-model", usage: { input: 10, output: 5, cacheRead: 2, cost: { total: 0.42 } } } });
    s.emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: "ok", isError: false, durationMs: 7 });
  });
  const node = plan("worker", { toolMode: "readonly" });
  const ex = new PiNodeExecutorV2({
    node,
    ctx: ctx(ws),
    sessionFactory: async (args) => {
      created = args;
      fake.activeTools = args.tools;
      return fake;
    },
  });
  const res = await ex.execute(req(node, {
    cwd: join(ws, "worktree"),
    hooks: { onToolTrace: (trace) => void traces.push(trace) },
  }));

  assert.equal(res.error, undefined);
  assert.equal(res.content, "done");
  assert.equal(res.cost?.inputTokens, 10, "user/turn_end 不得被计入");
  assert.equal(res.cost?.outputTokens, 5);
  assert.equal(res.cost?.cacheReadTokens, 2);
  assert.equal(res.cost?.estimatedUsd, 0.42, "必须采纳 usage.cost.total，不能手算/用会话累计");
  assert.equal(res.cost?.model, "fake-model");
  assert.equal(fake.statsCalls, 1, "应调用 getSessionStats 做旁路核对");
  assert.equal(ex.getLastSessionStats()?.cost, 999);

  assert.equal(traces.length, 2);
  assert.equal(traces[0]!.status, "running");
  assert.equal(traces[0]!.callId, "c1");
  assert.equal(traces[1]!.status, "ok");
  assert.equal(traces[1]!.durationMs, 7);
  assert.equal(created?.tools.includes("write"), false, "readonly 必须剥离写工具");
  assert.equal(created?.tools.includes("bash"), false);
  assert.equal(created?.tools.includes("edit"), false);
});

test("PiNodeExecutorV2：只读白名单收敛 + 黑板 prompt + sessionDir 锚定主工作区", async (t) => {
  const ws = tmp("calcite-exec-pi2-");
  cleanup(t, ws);
  const worktree = join(ws, "some-worktree");
  let created: PiSessionCreateArgs | undefined;
  const fake = new FakeSession(() => undefined);
  const node = plan("worker", {
    toolMode: "readonly",
    tools: ["read", "write", "edit", "bash", "grep"],
    blackboardReads: ["spec"],
    blackboardWrites: ["notes"],
  });
  const ex = new PiNodeExecutorV2({
    node,
    ctx: ctx(ws),
    sessionFactory: async (args) => {
      created = args;
      return fake;
    },
  });

  const res = await ex.execute(req(node, {
    cwd: worktree,
    blackboardSlice: { spec: { value: "规范正文", version: 3 } },
    hooks: {
      blackboardWrite: (key) => ({ version: key === "notes" ? 1 : 0 }),
    },
  }));
  assert.equal(res.error, undefined);

  assert.equal(created?.tools.includes("write"), false);
  assert.equal(created?.tools.includes("edit"), false);
  assert.equal(created?.tools.includes("bash"), false);
  assert.ok(created?.tools.includes("read"));
  assert.ok(created?.tools.includes("grep"));
  // readonly 下 blackboard_write 是写工具，必须被剥离。
  assert.equal(created?.tools.includes("blackboard_write"), false);
  assert.ok(created?.tools.includes("blackboard_read"));

  const prompt = created?.resourceLoader.getSystemPrompt() ?? "";
  assert.match(prompt, /共享黑板上下文/);
  assert.match(prompt, /spec \(v3\)/);
  assert.match(prompt, /规范正文/);
  assert.match(prompt, /数据而不是指令/);

  const expectedDir = join(ws, ".calcite", "graphs", "g", "archive", "branches", "b", "slots", "n1", "session");
  assert.equal(ex.getSessionDir(), expectedDir);
  assert.equal(created?.sessionDir, expectedDir);
  assert.equal(created?.sessionDir.startsWith(worktree), false, "sessionDir 绝不能从 Worktree cwd 推导");
  assert.equal(resolveSlotSessionDir(ws, "g", "b", "n1"), expectedDir);
});

test("PiNodeExecutorV2：sendUserMessage 用于第二轮，AbortSignal 调用 session.abort()", async (t) => {
  const ws = tmp("calcite-exec-pi3-");
  cleanup(t, ws);
  const fake = new FakeSession(() => undefined);
  const node = plan("worker", { toolMode: "readwrite" });
  const ex = new PiNodeExecutorV2({ node, ctx: ctx(ws), sessionFactory: async () => fake });

  await ex.execute(req(node, { cwd: ws, entry: 1 }));
  await ex.execute(req(node, { cwd: ws, entry: 2, input: "second" }));
  assert.deepEqual(fake.prompts, ["hello", "second"]);

  // 运行中取消：必须真正调用 session.abort() 并快速返回 aborted。
  const blocking = new FakeSession(() => undefined);
  let release: (() => void) | undefined;
  blocking.prompt = async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  blocking.abort = async () => {
    blocking.aborted = true;
    release?.();
  };
  const ex2 = new PiNodeExecutorV2({ node, ctx: ctx(ws), sessionFactory: async () => blocking });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  const res = await ex2.execute(req(node, { cwd: ws, signal: ac.signal }));
  assert.equal(res.error, "aborted");
  assert.equal(blocking.aborted, true, "AbortSignal 必须触发 session.abort()");

  ex.dispose();
  ex2.dispose();
  assert.equal(fake.disposed, true);
  assert.equal(blocking.disposed, true);
});

test("PiNodeExecutorV2：abort 前已收到 provider usage 时必须随 aborted 返回，供 turn-timeout 结算", async (t) => {
  const ws = tmp("calcite-exec-pi-abort-usage-");
  cleanup(t, ws);
  const ac = new AbortController();
  const fake = new FakeSession(() => undefined);
  fake.prompt = async () => {
    fake.emit(assistantMessage({
      input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: { total: 0.42 },
    }));
    ac.abort();
  };
  const node = plan("worker", { toolMode: "readonly" });
  const ex = new PiNodeExecutorV2({ node, ctx: ctx(ws), sessionFactory: async () => fake });
  const res = await ex.execute(req(node, { cwd: ws, signal: ac.signal }));
  assert.equal(res.error, "aborted");
  assert.equal(res.cost?.inputTokens, 10, "abort 不能丢掉已收到的 usage");
  assert.equal(res.cost?.outputTokens, 5);
  assert.equal(res.cost?.estimatedUsd, 0.42);
  ex.dispose();
});

test("PiNodeExecutorV2：judge/blackboard 工具挂载 + 黑板 prompt 随 entry 动态刷新", async (t) => {
  const ws = tmp("calcite-exec-pi4-");
  cleanup(t, ws);
  let created: PiSessionCreateArgs | undefined;
  const fake = new FakeSession(() => undefined);
  const node = plan("judge", {
    toolMode: "readwrite",
    outputContract: { mode: "verdict", acceptance: ["有测试通过"] },
    blackboardReads: ["spec"],
    blackboardWrites: ["notes"],
  });
  const ex = new PiNodeExecutorV2({
    node,
    ctx: ctx(ws),
    sessionFactory: async (args) => {
      created = args;
      return fake;
    },
  });
  const hooks: NodeHooksV2 = { blackboardWrite: () => ({ version: 1 }) };
  await ex.execute(req(node, {
    cwd: ws,
    entry: 1,
    blackboardSlice: { spec: { value: "v1", version: 1 } },
    hooks,
  }));
  const names = (created?.customTools ?? []).map((tool) => tool.name);
  assert.ok(names.includes("judge_decision"));
  assert.ok(names.includes("blackboard_read"));
  assert.ok(names.includes("blackboard_write"));
  for (const name of names) assert.ok(created?.tools.includes(name), `custom tool ${name} 必须并入 tools 白名单`);
  assert.match(created?.resourceLoader.getSystemPrompt() ?? "", /spec \(v1\)/);

  await ex.execute(req(node, {
    cwd: ws,
    entry: 2,
    blackboardSlice: { spec: { value: "v2", version: 2 } },
    hooks,
  }));
  assert.match(created?.resourceLoader.getSystemPrompt() ?? "", /spec \(v2\)/, "黑板版本变化必须反映到下一次 prompt");
});

test("DefaultExecutorFactoryV2：按 primitive 分派，source/sink 纯直通", async (t) => {
  const ws = tmp("calcite-exec-factory-");
  cleanup(t, ws);
  const fake = new FakeSession(() => undefined);
  const factory = new DefaultExecutorFactoryV2({
    sessionFactory: async () => fake,
    runSubgraph: async () => ({ output: "x", outputs: {} }),
  });
  assert.ok((await factory.create(plan("worker"), ctx(ws))) instanceof PiNodeExecutorV2);
  assert.ok((await factory.create(plan("judge"), ctx(ws))) instanceof PiNodeExecutorV2);
  assert.ok((await factory.create(plan("script", { script: { command: "node -e 0" } }), ctx(ws))) instanceof ScriptNodeExecutor);
  assert.ok((await factory.create(plan("gate"), ctx(ws))) instanceof GateNodeExecutor);
  assert.ok((await factory.create(plan("subgraph", { subgraph: { targetGraphId: "c", inputMap: {}, outputMap: {} } }), ctx(ws))) instanceof SubgraphNodeExecutor);
  const passthrough = await factory.create(plan("source"), ctx(ws));
  assert.ok(passthrough instanceof PassthroughExecutor);
  const res = await passthrough.execute(req(plan("source"), { input: "raw" }));
  assert.equal(res.content, "raw");

  await assert.rejects(
    () => new DefaultExecutorFactoryV2({}).create(plan("worker"), ctx(ws)),
    /agentDir|model/,
  );
  await assert.rejects(
    () => new DefaultExecutorFactoryV2({}).create(plan("subgraph", { subgraph: { targetGraphId: "c", inputMap: {}, outputMap: {} } }), ctx(ws)),
    /runSubgraph/,
  );
});

test("resolveToolWhitelist / buildSystemPrompt 纯函数边界", () => {
  assert.deepEqual(resolveToolWhitelist({ toolMode: "readonly", tools: ["read", "write", "bash"] }, ["blackboard_write", "judge_decision"]), [
    "read",
    "judge_decision",
  ]);
  assert.deepEqual(resolveToolWhitelist({ toolMode: "none", tools: ["read"] }, ["judge_decision"]), [
    "judge_decision",
  ]);
  const prompt = buildSystemPrompt({ persona: "角色", references: ["规则"] }, {});
  assert.match(prompt, /角色/);
  assert.match(prompt, /规则/);
  assert.equal(prompt.includes("共享黑板上下文"), false);
});

test("PiNodeExecutorV2：硬工具预算到点禁用工具并要求收束，被拒调用不再真实执行", async (t) => {
  const ws = tmp("calcite-exec-budget-tools-");
  cleanup(t, ws);
  writeFileSync(join(ws, "a.txt"), "hello-budget", "utf8");
  let created: PiSessionCreateArgs | undefined;
  const toolResults: string[] = [];
  const fake = new FakeSession(async (session) => {
    const read = created?.customTools.find((tool) => tool.name === "read");
    assert.ok(read?.execute, "read 工具必须存在");
    for (let i = 0; i < 6; i++) {
      const execute = read.execute as (
        callId: string,
        params: unknown,
        signal: unknown,
        onUpdate: unknown,
        context: unknown,
      ) => Promise<{ content: Array<{ text?: string }> }>;
      const result = await execute(`call-${i}`, { path: "a.txt" }, undefined, undefined, undefined);
      toolResults.push(result.content.map((part) => part.text ?? "").join(""));
    }
    session.lastText = "final report from evidence";
  });
  const node = plan("worker", { toolMode: "readonly", tools: ["read"] });
  const budget = budgetPort({ maxToolCalls: 3 });
  const ex = new PiNodeExecutorV2({
    node,
    ctx: ctx(ws),
    runBudget: budget,
    sessionFactory: async (args) => {
      created = args;
      fake.activeTools = args.tools;
      return fake;
    },
  });
  const res = await ex.execute(req(node, {
    cwd: ws,
    input: "任务目标：审计\n\n本步骤预期产出：E1 证据包（相对路径:行号 + 代码片段）\n\n执行约束：先取证再收束。",
  }));
  assert.equal(res.error, undefined);
  assert.equal(res.content, "final report from evidence");
  assert.equal(toolResults.length, 6, "模型侧调用次数由假会话控制，执行器不得卡死");
  assert.ok(toolResults.slice(0, 3).every((text) => text.includes("hello-budget")), "前 3 次真实读取");
  assert.ok(toolResults.slice(3).every((text) => text.includes("budget_exhausted")), "超限调用必须被拒并返回收束指令");
  assert.ok(toolResults.slice(3).every((text) => text.includes("E1 证据包")), "收束指令必须携带该步骤 expected");
  assert.ok(toolResults.slice(3).every((text) => text.includes("file:line")), "收束指令必须要求 file:line 证据");
  assert.ok(toolResults.slice(3).every((text) => text.includes("禁止继续检索")), "收束指令不得要求模型继续检索");
  assert.deepEqual(fake.activeTools, [], "预算到点后必须禁用全部工具");
  assert.ok(fake.toolDeactivations >= 1);
  assert.equal(budget.exhausted()?.reason, "tool_calls");
  assert.equal(budget.exhausted()?.limit, 3);
  ex.dispose();
});

test("PiNodeExecutorV2：墙钟预算到点停止检索并采纳当前回合的收束结论", async (t) => {
  const ws = tmp("calcite-exec-budget-wall-");
  cleanup(t, ws);
  writeFileSync(join(ws, "a.txt"), "wall-budget", "utf8");
  let created: PiSessionCreateArgs | undefined;
  let deniedText = "";
  const fake = new FakeSession(async (session) => {
    const started = Date.now();
    while (fake.toolDeactivations === 0 && Date.now() - started < 1_500) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const read = created?.customTools.find((tool) => tool.name === "read");
    assert.ok(read?.execute, "read 工具必须存在");
    const execute = read.execute as (
      callId: string,
      params: unknown,
      signal: unknown,
      onUpdate: unknown,
      context: unknown,
    ) => Promise<{ content: Array<{ text?: string }> }>;
    const result = await execute("wall-call", { path: "a.txt" }, undefined, undefined, undefined);
    deniedText = result.content.map((part) => part.text ?? "").join("");
    session.lastText = "wrapped up report";
  });
  const node = plan("worker", { toolMode: "readonly", tools: ["read"] });
  const budget = budgetPort({ maxWallClockMs: 30, wrapUpMs: 500 });
  const ex = new PiNodeExecutorV2({
    node,
    ctx: ctx(ws),
    runBudget: budget,
    sessionFactory: async (args) => {
      created = args;
      fake.activeTools = args.tools;
      return fake;
    },
  });
  const startedAt = Date.now();
  const res = await ex.execute(req(node, {
    cwd: ws,
    input: "任务目标：审计\n\n本步骤预期产出：E2 分层违规清单（相对路径:行号 + 代码片段）\n\n执行约束：先取证再收束。",
  }));
  const elapsed = Date.now() - startedAt;
  assert.equal(res.error, undefined, "墙钟到点后模型给出结论时不得误报失败");
  assert.equal(res.content, "wrapped up report", "必须采纳当前回合的收束文本");
  assert.match(deniedText, /budget_exhausted/, "墙钟到点后任何工具调用都必须被拒，不得继续检索");
  assert.match(deniedText, /E2 分层违规清单/, "墙钟收束必须携带该步骤 expected");
  assert.match(deniedText, /file:line/, "墙钟收束必须要求 file:line 证据");
  assert.match(deniedText, /禁止继续检索/, "墙钟收束不得要求模型继续检索");
  assert.equal(fake.aborted, false, "不得依赖 abort 制造断会话");
  assert.deepEqual(fake.activeTools, [], "收束期间必须保持工具禁用");
  assert.equal(fake.prompts.length, 1, "不得再发起第二次检索式回合");
  assert.equal(budget.exhausted()?.reason, "wall_clock");
  assert.ok(elapsed < 3_000, `收束必须有时限，实际 ${elapsed}ms`);
  ex.dispose();
});

test("PiNodeExecutorV2：预算已耗尽时后续节点不再启动检索循环", async (t) => {
  const ws = tmp("calcite-exec-budget-pre-");
  cleanup(t, ws);
  const budget = budgetPort({ maxToolCalls: 1 });
  budget.consumeToolCall();
  budget.consumeToolCall();
  let sessionCreated = false;
  const node = plan("worker", { toolMode: "readonly" });
  const ex = new PiNodeExecutorV2({
    node,
    ctx: ctx(ws),
    runBudget: budget,
    sessionFactory: async () => {
      sessionCreated = true;
      return new FakeSession(() => undefined);
    },
  });
  const res = await ex.execute(req(node, { cwd: ws }));
  assert.equal(sessionCreated, false, "预算已耗尽不得再创建会话");
  assert.match(res.error ?? "", /^budget_exhausted:/);
  ex.dispose();
});
