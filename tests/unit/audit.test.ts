/**
 * @calcite/audit 红队单测：覆盖 docs/12-1日讨论计划.md §9 的 7 条验收标准。
 * 反证优先：每条都试图「骗过」审计链，期望被降级 / 阻断。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveCorruptError, canonicalJson, type RunMetaFile, type SlotEntryRecord } from "@calcite/contract";
import {
  AcceptanceVerifier,
  AssuranceEvaluator,
  RedactionEngine,
  RunViewProjector,
  ToolTraceLogger,
  type ToolTraceLine,
} from "@calcite/audit";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-audit-"));
}

function trace(p: Partial<ToolTraceLine> & { id: string }): ToolTraceLine {
  return {
    runId: "run-1",
    nodeUid: "judge",
    entry: 1,
    tool: "bash",
    phase: "end",
    status: "ok",
    seq: 1,
    summary: "",
    truncated: false,
    redacted: false,
    ...p,
  };
}

// ── 1. 脱敏：所有密钥类型 + 嵌套对象 + 循环引用 ─────────────────────────────
test("脱敏：键名黑名单（9 类，大小写不敏感）+ 值正则 + 嵌套", () => {
  const engine = new RedactionEngine();
  const input = {
    apiKey: "a",
    api_key: "b",
    TOKEN: "c",
    Secret: "d",
    password: "e",
    Authorization: "f",
    cookie: "g",
    privateKey: "h",
    accessKey: "i",
    nested: { Password: "deep", list: [{ token: "in-list" }] },
    safe: "keep-me",
  };
  const r = engine.redactValue(input);
  assert.equal(r.redacted, true);
  const out = r.value as Record<string, unknown>;
  for (const key of [
    "apiKey",
    "api_key",
    "TOKEN",
    "Secret",
    "password",
    "Authorization",
    "cookie",
    "privateKey",
    "accessKey",
  ]) {
    assert.equal(out[key], "[REDACTED]", `键 ${key} 应被整值替换`);
  }
  assert.equal(out.safe, "keep-me");
  const nested = out.nested as Record<string, unknown>;
  assert.equal(nested.Password, "[REDACTED]");
  assert.equal((nested.list as Array<Record<string, unknown>>)[0]!.token, "[REDACTED]");
});

test("脱敏：值正则黑名单（sk- / AIza / ghp_ / Bearer / 私钥块）", () => {
  const engine = new RedactionEngine();
  const input = {
    openai: "sk-abcdefghij1234567890",
    google: `AIza${"a".repeat(35)}`,
    github: `ghp_${"a".repeat(30)}`,
    bearer: `Bearer ${"a".repeat(20)}`,
    priv: "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----",
  };
  const r = engine.redactValue(input);
  assert.equal(r.redacted, true);
  const out = r.value as Record<string, string>;
  assert.equal(out.openai, "sk-a***90");
  assert.equal(out.google, "AIza***aa");
  assert.equal(out.github, "ghp_***aa");
  assert.equal(out.bearer, "Bear***aa");
  assert.equal(out.priv, "----***--");
  // 局部掩码不得还原完整密钥。
  assert.ok(!out.openai.includes("abcdefghij"));
  assert.ok(!out.github.includes("a".repeat(30)));
});

test("脱敏：循环引用安全 + 干净值不误报", () => {
  const engine = new RedactionEngine();
  const a: Record<string, unknown> = { name: "x" };
  a.self = a;
  const r = engine.redactValue(a);
  const rv = r.value as Record<string, unknown>;
  assert.equal(rv.self, "[Circular]");

  const clean = engine.redactValue({ a: 1, b: ["ok", { c: true }], d: null });
  assert.equal(clean.redacted, false);
});

// ── 2. read 工具绝不进白名单 → 降级 correlated ─────────────────────────────
test("assurance：read 工具不进白名单 → correlated", () => {
  const evaluator = new AssuranceEvaluator();
  const traces: ToolTraceLine[] = [
    trace({
      id: "t-read",
      nodeUid: "judge",
      tool: "read",
      exitCode: 0,
      args: { path: "spec.md" },
      startedAt: 100,
      endedAt: 110,
    }),
  ];
  const entry = {
    nodeUid: "judge",
    entry: 1,
    toolTraceIds: ["t-read"],
    artifactRefs: [{ path: "spec.md", version: 1, producerNodeUid: "worker" }],
  };
  const index = { "spec.md": { path: "spec.md", version: 1, producerNodeUid: "worker", writtenAt: 90 } };
  assert.equal(evaluator.evaluate(entry, traces, index), "correlated");
});

test("assurance：bash 命令为 read 也不进白名单 → correlated", () => {
  const evaluator = new AssuranceEvaluator();
  const traces: ToolTraceLine[] = [
    trace({ id: "t-bash-read", nodeUid: "judge", tool: "bash", exitCode: 0, args: { command: "read spec.md" } }),
  ];
  const entry = {
    nodeUid: "judge",
    entry: 1,
    toolTraceIds: ["t-bash-read"],
    artifactRefs: [{ path: "spec.md", version: 1, producerNodeUid: "worker" }],
  };
  const index = { "spec.md": { path: "spec.md", version: 1, producerNodeUid: "worker", writtenAt: 1 } };
  assert.equal(evaluator.evaluate(entry, traces, index), "correlated");
});

test("assurance：无关联 → recorded", () => {
  const evaluator = new AssuranceEvaluator();
  assert.equal(evaluator.evaluate({ nodeUid: "judge", entry: 1 }, [], {}), "recorded");
});

test("assurance：四目 + 具名命令 + 退出码 + 计数 + 未过期 → attested", () => {
  const evaluator = new AssuranceEvaluator();
  const traces: ToolTraceLine[] = [
    trace({
      id: "t-test",
      nodeUid: "judge",
      tool: "bash",
      exitCode: 0,
      args: { command: "pnpm test" },
      testResult: { passed: 3, failed: 0, skipped: 0 },
      startedAt: 200,
      endedAt: 210,
    }),
  ];
  const entry = {
    nodeUid: "judge",
    entry: 1,
    toolTraceIds: ["t-test"],
    artifactRefs: [{ path: "spec.md", version: 1, producerNodeUid: "worker" }],
  };
  const index = { "spec.md": { path: "spec.md", version: 1, producerNodeUid: "worker", writtenAt: 100 } };
  assert.equal(evaluator.evaluate(entry, traces, index), "attested");
});

test("assurance：测试框架 failed>0 或 passed=0 → correlated", () => {
  const evaluator = new AssuranceEvaluator();
  const entry = {
    nodeUid: "judge",
    entry: 1,
    toolTraceIds: ["t-test"],
    artifactRefs: [{ path: "spec.md", version: 1, producerNodeUid: "worker" }],
  };
  const index = { "spec.md": { path: "spec.md", version: 1, producerNodeUid: "worker", writtenAt: 1 } };
  const failed = trace({
    id: "t-test",
    nodeUid: "judge",
    tool: "bash",
    exitCode: 0,
    args: { command: "pytest" },
    testResult: { passed: 2, failed: 1 },
  });
  assert.equal(evaluator.evaluate(entry, [failed], index), "correlated");
});

// ── 3. 自己写产物自己验（违背四目）→ correlated ─────────────────────────────
test("assurance：自己写产物自己验 → correlated", () => {
  const evaluator = new AssuranceEvaluator();
  const traces: ToolTraceLine[] = [
    trace({
      id: "t-self",
      nodeUid: "judge",
      tool: "bash",
      exitCode: 0,
      args: { command: "pytest" },
      testResult: { passed: 5, failed: 0 },
      startedAt: 300,
      endedAt: 310,
    }),
  ];
  const entry = {
    nodeUid: "judge",
    entry: 1,
    toolTraceIds: ["t-self"],
    // 生产者就是验收者自己 → 不构成四目。
    artifactRefs: [{ path: "tests/self.py", version: 1, producerNodeUid: "judge" }],
  };
  const index = {
    "tests/self.py": { path: "tests/self.py", version: 1, producerNodeUid: "judge", writtenAt: 200 },
  };
  assert.equal(evaluator.evaluate(entry, traces, index), "correlated");
});

test("assurance：验证时间早于产物写入 → correlated", () => {
  const evaluator = new AssuranceEvaluator();
  const traces: ToolTraceLine[] = [
    trace({
      id: "t-stale",
      nodeUid: "judge",
      tool: "bash",
      exitCode: 0,
      args: { command: "git status" },
      startedAt: 50,
      endedAt: 60,
    }),
  ];
  const entry = {
    nodeUid: "judge",
    entry: 1,
    toolTraceIds: ["t-stale"],
    artifactRefs: [{ path: "spec.md", version: 1, producerNodeUid: "worker" }],
  };
  const index = { "spec.md": { path: "spec.md", version: 1, producerNodeUid: "worker", writtenAt: 500 } };
  assert.equal(evaluator.evaluate(entry, traces, index), "correlated");
});

// ── 4. criterion 逐字冻结：多空格 / 同义改写 → 缺条阻断 PASS ────────────────
test("acceptance：criterion 多一个空格 → 判缺条阻断 PASS", () => {
  const verifier = new AcceptanceVerifier();
  const traces: ToolTraceLine[] = [trace({ id: "ev-1", nodeUid: "judge", seq: 1 })];
  const declared = ["必须实现登录功能"];
  const submitted = [{ criterion: "必须实现登录功能 ", met: true as const, evidenceRef: "ev-1" }];
  const res = verifier.verify(declared, submitted, traces, { now: 1000 });
  assert.equal(res.ok, false);
  assert.equal(res.checked[0]!.met, false);
  assert.equal(res.violations[0]!.reason, "missing");
});

test("acceptance：criterion 同义改写 → 判缺条阻断 PASS", () => {
  const verifier = new AcceptanceVerifier();
  const traces: ToolTraceLine[] = [trace({ id: "ev-1", nodeUid: "judge" })];
  const res = verifier.verify(
    ["必须实现登录功能"],
    [{ criterion: "实现登录功能", met: true, evidenceRef: "ev-1" }],
    traces,
    { now: 1000 },
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations[0]!.reason, "missing");
});

test("acceptance：undefined 放行；[] 放行并 warning；逐字命中才 ok", () => {
  const verifier = new AcceptanceVerifier();
  const traces: ToolTraceLine[] = [trace({ id: "ev-1", nodeUid: "judge" })];

  assert.deepEqual(verifier.verify(undefined, [], traces), { ok: true, checked: [], violations: [] });

  const empty = verifier.verify([], [], traces);
  assert.equal(empty.ok, true);
  assert.ok(empty.warning);

  const okRes = verifier.verify(
    ["必须实现登录功能"],
    [{ criterion: "必须实现登录功能", met: true, evidenceRef: "ev-1" }],
    traces,
    { now: 1000 },
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.violations.length, 0);
});

// ── 5. 证据不可用 / 过期 → unverifiable 且禁止 PASS ─────────────────────────
test("acceptance：证据不存在 → unverifiable 且禁止 PASS", () => {
  const verifier = new AcceptanceVerifier();
  const res = verifier.verify(
    ["必须实现登录功能"],
    [{ criterion: "必须实现登录功能", met: true, evidenceRef: "nope" }],
    [],
    { now: 1000 },
  );
  assert.equal(res.ok, false);
  assert.equal(res.checked[0]!.met, "unverifiable");
  assert.equal(res.violations[0]!.reason, "unverifiable");
});

test("acceptance：证据已过期 / 保留期已过 → unverifiable 且禁止 PASS", () => {
  const verifier = new AcceptanceVerifier();
  const expired: ToolTraceLine = trace({ id: "ev-exp", nodeUid: "judge", expired: true });
  const res1 = verifier.verify(
    ["必须实现登录功能"],
    [{ criterion: "必须实现登录功能", met: true, evidenceRef: "ev-exp" }],
    [expired],
    { now: 1000 },
  );
  assert.equal(res1.ok, false);
  assert.equal(res1.checked[0]!.met, "unverifiable");

  const retained: ToolTraceLine = trace({ id: "ev-ret", nodeUid: "judge", retainUntil: 500 });
  const res2 = verifier.verify(
    ["必须实现登录功能"],
    [{ criterion: "必须实现登录功能", met: true, evidenceRef: "ev-ret" }],
    [retained],
    { now: 1000 },
  );
  assert.equal(res2.ok, false);
  assert.equal(res2.checked[0]!.met, "unverifiable");
});

test("acceptance：met:true 但缺 evidenceRef → 不可核验，禁止 PASS", () => {
  const verifier = new AcceptanceVerifier();
  const res = verifier.verify(
    ["必须实现登录功能"],
    [{ criterion: "必须实现登录功能", met: true }],
    [],
    { now: 1000 },
  );
  assert.equal(res.ok, false);
  assert.equal(res.checked[0]!.met, "unverifiable");
});

// ── 6. ToolTraceLogger：摘要截断但关联字段完整；损坏 fail-loud ──────────────
test("tools.jsonl：摘要截断 ≤2000，关联字段完整，且严格脱敏", () => {
  const dir = tmp();
  const logger = new ToolTraceLogger(dir, { runId: "run-1" });
  const big = "x".repeat(5000);
  const rec = logger.append({
    nodeUid: "n1",
    entry: 7,
    tool: "bash",
    phase: "end",
    status: "ok",
    exitCode: 0,
    args: { command: "pytest", blob: big, apiKey: "super-secret" },
    startedAt: 1,
    endedAt: 2,
  });
  assert.equal(rec.summary.length, 2000);
  assert.equal(rec.truncated, true);
  assert.equal(rec.redacted, true);
  assert.equal(rec.id, "run-1-1");
  assert.equal(rec.runId, "run-1");
  assert.equal(rec.nodeUid, "n1");
  assert.equal(rec.entry, 7);
  assert.equal(rec.tool, "bash");
  assert.equal(rec.phase, "end");
  assert.equal(rec.status, "ok");
  assert.equal(rec.exitCode, 0);
  assert.equal(rec.seq, 1);
  assert.equal((rec.args as Record<string, unknown>).apiKey, "[REDACTED]");

  assert.equal(logger.list().length, 1);
  assert.equal(logger.findByNodeEntry("n1", 7).length, 1);
  assert.equal(logger.findByNodeEntry("n1", 8).length, 0);

  // 重开续写：seq 单调，不撞号。
  const reopened = new ToolTraceLogger(dir, { runId: "run-1" });
  const rec2 = reopened.append({
    nodeUid: "n1",
    entry: 8,
    tool: "bash",
    phase: "start",
    status: "running",
    args: { command: "pnpm test" },
  });
  assert.equal(rec2.seq, 2);
  assert.equal(reopened.list().length, 2);
  rmSync(dir, { recursive: true, force: true });
});

test("tools.jsonl：损坏行 fail-loud 抛 ArchiveCorruptError", () => {
  const dir = tmp();
  const file = join(dir, "tools.jsonl");
  const logger = new ToolTraceLogger(dir, { runId: "run-1" });
  logger.append({ nodeUid: "n1", entry: 1, tool: "bash", phase: "end", status: "ok" });
  writeFileSync(file, `${"not json"}\n`, { flag: "w" });
  assert.throws(() => logger.list(), ArchiveCorruptError);

  writeFileSync(
    file,
    `${JSON.stringify({
      id: "a",
      runId: "run-1",
      nodeUid: "n1",
      entry: 1,
      tool: "bash",
      phase: "end",
      status: "ok",
      seq: 1,
      summary: "",
      truncated: false,
      redacted: false,
    })}\n`,
    "utf8",
  );
  // 缺少关联字段（nodeUid 被删）→ 仍 fail-loud。
  writeFileSync(file, `${JSON.stringify({ id: "a", runId: "run-1", entry: 1, tool: "bash", phase: "end", status: "ok", seq: 1, summary: "", truncated: false, redacted: false })}\n`, "utf8");
  assert.throws(() => logger.list(), ArchiveCorruptError);
  rmSync(dir, { recursive: true, force: true });
});

// ── 7. RunViewProjector：同 seq 幂等 + derived 恒真 + 语义写回防护 ───────────
function makeRun(goalSource: "user_supplied" | "unknown"): RunMetaFile {
  return {
    schemaVersion: 2,
    runId: "run-1",
    graphId: "g1",
    graphVersion: 3,
    branchId: "main",
    goal: goalSource === "user_supplied" ? { text: "做登录", source: "user_supplied" } : { text: "", source: "unknown" },
    status: "completed",
    createdAt: 1,
  };
}

function makeSlots(): SlotEntryRecord[] {
  return [
    {
      entry: 1,
      runId: "run-1",
      branchId: "main",
      nodeUid: "worker",
      timestamp: 2,
      status: "completed",
      inputsByEdge: {
        e1: { fromNodeUid: "src", fromEntry: 1, edgeKind: "required", content: "需求：登录" },
      },
      blackboardReadVersions: {},
      inputHash: "h1",
      configHash: "c1",
      output: { content: "我完成了登录功能" },
      artifactRefs: [{ path: "login.ts", version: 1, producerNodeUid: "worker" }],
      toolTraceIds: ["t1"],
      assurance: "attested",
      cost: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 2,
        estimatedUsd: 0.1,
        durationMs: 100,
        model: "m",
      },
    },
    {
      entry: 1,
      runId: "run-1",
      branchId: "main",
      nodeUid: "judge",
      timestamp: 3,
      status: "completed",
      inputsByEdge: {
        e2: { fromNodeUid: "worker", fromEntry: 1, edgeKind: "required", content: "我完成了登录功能" },
      },
      blackboardReadVersions: {},
      inputHash: "h2",
      configHash: "c2",
      output: {
        content: "",
        verdict: "PASS",
        conditions: [
          { criterion: "必须实现登录功能", met: true, evidenceRef: "t1" },
          { criterion: "必须有测试", met: "unverifiable", evidenceRef: "missing" },
        ],
      },
      artifactRefs: [],
      toolTraceIds: ["t2"],
      assurance: "attested",
    },
  ];
}

test("run.view：同 seq 幂等（字节级一致）+ derived 恒真 + asOfSeq", () => {
  const projector = new RunViewProjector();
  const input = {
    run: makeRun("user_supplied"),
    events: [
      { seq: 1, type: "run_started", timestamp: 1 },
      { seq: 2, type: "node_completed", nodeUid: "worker", timestamp: 2 },
      { seq: 3, type: "node_completed", nodeUid: "judge", timestamp: 3 },
    ],
    traces: [trace({ id: "t1", nodeUid: "worker" }), trace({ id: "t2", nodeUid: "judge", seq: 2 })],
    slots: makeSlots(),
    declaredAcceptance: ["必须实现登录功能", "必须有测试"],
  };
  const a = projector.project(input);
  const b = projector.project(input);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(a.derived, true);
  assert.equal(b.derived, true);
  assert.equal(a.asOfSeq, 3);
  assert.equal(a.runId, "run-1");
  assert.equal(a.goal.source, "user_supplied");
  assert.equal(a.goal.text, "做登录");
});

test("run.view：goal 不猜（unknown 时不填 text）", () => {
  const projector = new RunViewProjector();
  const input = {
    run: makeRun("unknown"),
    events: [],
    traces: [],
    slots: [],
  };
  const view = projector.project(input);
  assert.equal(view.goal.source, "unknown");
  assert.equal(view.goal.text, "");
  assert.equal(view.derived, true);
  assert.equal(view.asOfSeq, 0);
  assert.equal(view.assurance, "recorded");
});

test("run.view：inputs 取首+末全量；claim 与 evidenceRefs 严格分离", () => {
  const projector = new RunViewProjector();
  const slots = makeSlots();
  slots[0]!.inputsByEdge["e0"] = {
    fromNodeUid: "src",
    fromEntry: 1,
    edgeKind: "required",
    content: "最早的需求",
  };
  slots[1]!.entry = 2;
  const input = {
    run: makeRun("user_supplied"),
    events: [
      { seq: 1, type: "run_started", timestamp: 1 },
      { seq: 2, type: "node_completed", nodeUid: "worker", timestamp: 2 },
    ],
    traces: [trace({ id: "t1", nodeUid: "worker" }), trace({ id: "t2", nodeUid: "judge", seq: 2 })],
    slots,
    declaredAcceptance: ["必须实现登录功能", "必须有测试"],
  };
  const view = projector.project(input);
  assert.equal(view.inputs.length, 2, "首 + 末");
  assert.equal(view.inputs[0]!.content, "最早的需求");
  assert.equal(view.inputs[1]!.content, "我完成了登录功能");

  // claim 只含模型自述文本，且不含 evidence 字段。
  assert.ok(view.claim.length >= 1);
  for (const c of view.claim) {
    assert.equal(typeof c.text, "string");
    assert.equal("evidenceRef" in c, false);
    assert.equal("evidence" in c, false);
  }
  // evidenceRefs 只含内核关联 ID。
  assert.deepEqual(view.evidenceRefs, ["artifact:login.ts#1", "t1", "t2"]);
  // acceptance 三元 + unverifiable 汇总。
  assert.equal(view.acceptance.declared.length, 2);
  assert.equal(view.acceptance.checked.length, 2);
  assert.deepEqual(view.acceptance.unverifiable, ["必须有测试"]);
  assert.equal(view.nodes.length, 2);
});

// ── P1-44：canonicalJson 键序规范化 → 真字节级幂等 ──────────────────────────
test("P1-44：投影经 canonicalJson 规范化，JSON.stringify 字节级相等", () => {
  const projector = new RunViewProjector();
  const input = {
    run: makeRun("user_supplied"),
    events: [
      { seq: 1, type: "run_started", timestamp: 1 },
      { seq: 2, type: "node_completed", nodeUid: "worker", timestamp: 2 },
    ],
    traces: [trace({ id: "t1", nodeUid: "worker" }), trace({ id: "t2", nodeUid: "judge", seq: 2 })],
    slots: makeSlots(),
    declaredAcceptance: ["必须实现登录功能", "必须有测试"],
  };
  const a = projector.project(input);
  const b = projector.project(input);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  // 规范化键序：序列化结果与 canonicalJson 完全一致（无 undefined 弃键差异）。
  assert.equal(JSON.stringify(a), canonicalJson(a));
  assert.equal(a.derived, true);
});

// ── P1-32：多 judge 独立逐字验收清单 + tools 证据链 ─────────────────────────
test("P1-32：多 judge byNode 验收清单 + 关联 toolTraces", () => {
  const projector = new RunViewProjector();
  const judgeA = {
    entry: 1,
    runId: "run-1",
    branchId: "main",
    nodeUid: "judge-a",
    timestamp: 4,
    status: "completed" as const,
    inputsByEdge: {},
    blackboardReadVersions: {},
    inputHash: "h",
    configHash: "c",
    output: {
      content: "",
      verdict: "PASS" as const,
      conditions: [{ criterion: "A标准", met: true, evidenceRef: "t-a" }],
    },
    artifactRefs: [],
    toolTraceIds: ["t-a"],
    assurance: "attested" as const,
  };
  const judgeB = {
    entry: 1,
    runId: "run-1",
    branchId: "main",
    nodeUid: "judge-b",
    timestamp: 5,
    status: "completed" as const,
    inputsByEdge: {},
    blackboardReadVersions: {},
    inputHash: "h",
    configHash: "c",
    output: {
      content: "",
      verdict: "REJECT" as const,
      conditions: [{ criterion: "B标准", met: false }],
    },
    artifactRefs: [],
    toolTraceIds: ["t-b1", "t-b2"],
    assurance: "correlated" as const,
  };
  const input = {
    run: makeRun("user_supplied"),
    events: [
      { seq: 1, type: "run_started", timestamp: 1 },
      { seq: 2, type: "node_completed", nodeUid: "judge-a", timestamp: 4 },
      { seq: 3, type: "node_completed", nodeUid: "judge-b", timestamp: 5 },
    ],
    traces: [
      trace({ id: "t-a", nodeUid: "judge-a", seq: 1 }),
      trace({ id: "t-b2", nodeUid: "judge-b", seq: 3 }),
      trace({ id: "t-b1", nodeUid: "judge-b", seq: 2 }),
      trace({ id: "t-unreferenced", nodeUid: "judge-b", seq: 4 }),
    ],
    slots: [judgeA, judgeB],
    acceptanceByNode: { "judge-a": ["A标准"], "judge-b": ["B标准"] },
  };
  const view = projector.project(input);

  // 每个 judge 的独立逐字清单，互不混淆。
  assert.deepEqual(view.acceptanceByNode["judge-a"], {
    declared: ["A标准"],
    checked: [{ criterion: "A标准", met: true, evidenceRef: "t-a" }],
    unverifiable: [],
  });
  assert.deepEqual(view.acceptanceByNode["judge-b"], {
    declared: ["B标准"],
    checked: [{ criterion: "B标准", met: false }],
    unverifiable: [],
  });
  // 扁平总览仍保留（向后兼容）。
  assert.equal(view.acceptance.declared.length, 0, "无全局 declared 时扁平清单为空");

  // 只带出被槽位引用的 tools 证据，按 seq 升序。
  assert.deepEqual(
    view.toolTraces.map((t) => t.id),
    ["t-a", "t-b1", "t-b2"],
  );
});
