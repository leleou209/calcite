import { test } from "node:test";
import assert from "node:assert/strict";
import type { Governance as G } from "@calcite/contract";
import {
  budgetGrant,
  completeRequest,
  createRequest,
  expireRequest,
  resolveRequest,
  type GraphRequest,
} from "../../apps/daemon/src/governance/requests.ts";

const domain = { rootGraphId: "graph-root", branchId: "main" };
const commander = (nodeUid: string, incarnation = "1"): G.Endpoint => ({
  ...domain, nodeUid, chamberPath: [], incarnation, kind: "commander",
});
const assistant: G.Endpoint = { ...domain, kind: "assistant", threadId: "thread-root" };
const A = commander("A");
const B = commander("B");
const C = commander("C");

const limits: G.Limits = {
  costMicros: 1000, maxNodes: 8, maxDepth: 4, parallelism: 2, maxAttempts: 3, maxIdleTurns: 4,
};
const criteria: G.Order["criteria"] = [{ id: "c1", text: "可复核结果" }];

function order(partial: Partial<G.Order> & Pick<G.Order, "id">): G.Order {
  return {
    issuer: assistant, assignee: A, attempt: 1, revision: 3, mode: "bounded",
    policyRevision: 1, objective: "交付可检查的结果", criteria, limits,
    deadlineMs: 10_000, status: "running", ...partial,
  };
}

function write(current: G.Order, steps: G.Step[] = []): G.OrderWrite {
  return { expectedRevision: current.revision - 1, order: current, goals: [], steps };
}

const root = write(order({ id: "A", issuer: assistant, assignee: A }));
const child = write(
  order({ id: "B", issuer: A, assignee: B, parent: { orderId: "A", stepId: "s1" }, revision: 2 }),
  [{ id: "w1", goalId: "g1", needs: [], expected: "work", assignee: B, status: "ready" }],
);
const parent = write(
  order({ id: "A", issuer: assistant, assignee: A, revision: 4 }),
  [{
    id: "s1", goalId: "g1", needs: [], expected: "child", assignee: B, status: "running",
    execution: { kind: "child", orderId: "B" },
  }],
);

function balance(available: number, orderId = "A"): G.Balance {
  return { orderId, authorized: 1000, spent: 0, reserved: 0, available };
}

const supportInput: G.RequestInput = {
  kind: "support", reason: "缺少输入", question: "用哪个文件？", stepId: "w1",
};
const graphInput: GraphRequest = {
  kind: "graph", reason: "新增工作节点", previewRef: "preview-1",
  expected: { version: 4, minorSeq: 2, hash: "topo-hash", authorityHash: "authority-hash" },
};

function resolution(
  record: G.RequestRecord,
  outcome: G.Resolution["outcome"] = "approve",
  reason = "同意",
): G.Resolution {
  return {
    requestId: record.id, expectedRequestRevision: record.revision,
    digest: record.digest, outcome, reason,
  };
}

test("createRequest derives a stable id, rejects spoofed requesters and bad steps", () => {
  const before = structuredClone(supportInput);
  const record = createRequest(child, B, supportInput, "act-support", { parent });
  assert.deepEqual(supportInput, before);
  assert.equal(record.orderId, "B");
  assert.equal(record.attempt, 1);
  assert.equal(record.revision, 1);
  assert.equal(record.state, "pending");
  assert.deepEqual(record.requester, B);
  assert.deepEqual(record.recipient, A);
  assert.match(record.digest, /^[0-9a-f]{64}$/);

  const again = createRequest(child, B, supportInput, "act-support", { parent, prior: record });
  assert.deepEqual(again, record);
  assert.notEqual(again, record);
  assert.throws(() => createRequest(child, B, { ...supportInput, question: "别的问题" },
    "act-support", { parent, prior: record }), /内容不一致/);

  assert.throws(() => createRequest(child, C, supportInput, "act-spoof", { parent }), /负责人/);
  assert.throws(() => createRequest(child, B, { ...supportInput, stepId: "nope" }, "act-step", { parent }),
    /步骤/);
  assert.throws(() => createRequest(child, "user", supportInput, "act-user", { parent }), /根助手/);

  const selfRoot = write(order({ id: "S", issuer: A, assignee: A }));
  assert.throws(() => createRequest(selfRoot, A,
    { kind: "support", reason: "x", question: "y" }, "act-self"), /自己/);
});

test("resolveRequest approves, rejects and answers; stale or repeated decisions fail", () => {
  const record = createRequest(child, B, supportInput, "act-decide", { parent });
  const approved = resolveRequest(record, A, resolution(record));
  assert.equal(approved.request.state, "approved");
  assert.equal(approved.request.revision, 2);
  assert.deepEqual(approved.requests, [approved.request]);
  assert.equal(approved.resolutions[0].outcome, "approve");
  assert.deepEqual(approved.ledger, []);

  assert.throws(() => resolveRequest(approved.request, A, resolution(approved.request)), /不能重复/);
  assert.throws(() => resolveRequest(record, A, { ...resolution(record), digest: "0".repeat(64) }),
    /摘要/);
  assert.throws(() => resolveRequest(record, A, { ...resolution(record), expectedRequestRevision: 9 }),
    /版本/);
  assert.throws(() => resolveRequest(record, A, { ...resolution(record), requestId: "other" }), /编号/);
  assert.throws(() => resolveRequest(record, C, resolution(record)), /无权/);

  const rejected = resolveRequest(record, A, resolution(record, "reject", "不在范围"));
  assert.equal(rejected.request.state, "rejected");
  const answered = resolveRequest(record, A, resolution(record, "answer", "用 a.ts"));
  assert.equal(answered.request.state, "approved");
  assert.equal(answered.resolutions[0].outcome, "answer");
  assert.equal(answered.resolutions[0].reason, "用 a.ts");

  const byUser = resolveRequest(record, "user", resolution(record), { userAuthorized: true });
  assert.equal(byUser.request.state, "approved");
  assert.throws(() => resolveRequest(record, "user", resolution(record)), /无权/);

  const forged = structuredClone(record);
  forged.requester = A;
  forged.recipient = A;
  assert.throws(() => resolveRequest(forged, A, resolution(forged)), /自己/);

  assert.throws(() => resolveRequest(record, A,
    { ...resolution(record), policy: { allowedPrefabIds: [] } } as unknown as G.Resolution), /未支持/);
});

test("budget requests are positive, bounded by the direct superior and produce a grant", () => {
  const budgetInput: G.RequestInput = {
    kind: "budget", reason: "额度不足", additionalMicros: 500, stepId: "w1",
  };
  assert.throws(() => createRequest(child, B, { ...budgetInput, additionalMicros: 0 }, "b-zero",
    { parent, parentBalance: balance(500) }), /正整数/);
  assert.throws(() => createRequest(child, B, budgetInput, "b-over",
    { parent, parentBalance: balance(100) }), /超过/);
  assert.throws(() => createRequest(child, B, budgetInput, "b-nobalance", { parent }),
    /缺少.*余额/);

  const record = createRequest(child, B, budgetInput, "b-ok", { parent, parentBalance: balance(500) });
  assert.throws(() => resolveRequest(record, A,
    { ...resolution(record), outcome: "answer", reason: "x" }, { parentBalance: balance(500) }),
    /只有求助/);
  assert.throws(() => resolveRequest(record, A, resolution(record), { parentBalance: balance(400) }),
    /超过/);
  assert.throws(() => resolveRequest(record, A, resolution(record)), /缺少.*余额/);

  const approved = resolveRequest(record, A, resolution(record), { parentBalance: balance(500) });
  assert.equal(approved.request.state, "approved");
  assert.equal(approved.ledger.length, 1);
  const op = approved.ledger[0];
  assert.equal(op.kind, "grant");
  assert.equal(op.accountId, "B");
  assert.equal(op.micros, 500);
  assert.ok(op.approvalId.trim());
  assert.ok(op.entryId.trim());
  assert.deepEqual(budgetGrant(approved.request), op);
  assert.throws(() => budgetGrant(record), /尚未批准/);
});

test("root budget increments only accept a user or the assistant root", () => {
  const input: G.RequestInput = { kind: "budget", reason: "根额度不足", additionalMicros: 200 };
  const record = createRequest(root, A, input, "root-budget");
  assert.deepEqual(record.recipient, assistant);
  assert.throws(() => resolveRequest(record, C, resolution(record)), /无权/);
  const approved = resolveRequest(record, assistant, resolution(record));
  assert.equal(approved.request.state, "approved");
  assert.equal(approved.ledger[0].accountId, "A");
  assert.equal(approved.ledger[0].micros, 200);
  const byUser = resolveRequest(record, "user", resolution(record), { userAuthorized: true });
  assert.equal(byUser.request.state, "approved");
});

test("permission requests reject empty, duplicates, policy smuggling and overreach", () => {
  const input: G.RequestInput = {
    kind: "permission", reason: "需要新节点", requestedPrefabIds: ["p-a", "p-b"], stepId: "w1",
  };
  assert.throws(() => createRequest(child, B, { ...input, requestedPrefabIds: [] }, "p-empty", { parent }),
    /至少/);
  assert.throws(() => createRequest(child, B, { ...input, requestedPrefabIds: ["p-a", "p-a"] }, "p-dup",
    { parent }), /重复/);
  assert.throws(() => createRequest(child, B,
    { ...input, policy: { allowedPrefabIds: ["p-x"] } } as unknown as G.RequestInput, "p-policy", { parent }),
    /策略/);
  assert.throws(() => createRequest(child, B, input, "p-create-over",
    { parent, allowedPrefabIds: ["p-a"] }), /超出当前授权/);

  const record = createRequest(child, B, input, "p-ok", { parent });
  assert.throws(() => resolveRequest(record, A, resolution(record), { grantablePrefabIds: ["p-a"] }),
    /超出可授予/);
  assert.throws(() => resolveRequest(record, A, resolution(record)), /缺少可授予/);

  const approved = resolveRequest(record, A, resolution(record),
    { grantablePrefabIds: ["p-a", "p-b", "p-c"] });
  assert.equal(approved.request.state, "approved");
  assert.deepEqual(approved.request.input, input);
  assert.deepEqual(approved.ledger, []);
  assert.equal("policy" in approved.request.input, false);
});

test("graph requests bind a preview and cannot carry operations", () => {
  assert.throws(() => createRequest(child, B,
    { kind: "graph", reason: "x", expected: graphInput.expected } as GraphRequest, "g-noref", { parent }),
    /previewRef/);
  assert.throws(() => createRequest(child, B,
    { kind: "graph", reason: "x", previewRef: "p" } as GraphRequest, "g-noexpected", { parent }), /修订/);
  assert.throws(() => createRequest(child, B,
    { ...graphInput, ops: [] } as unknown as GraphRequest, "g-ops", { parent }), /拼装/);

  const record = createRequest(child, B, graphInput, "g-ok", { parent });
  assert.equal(record.input.kind, "graph");
  assert.throws(() => resolveRequest(record, A, resolution(record)), /缺少当前预览/);
  assert.throws(() => resolveRequest(record, A, resolution(record),
    { preview: { previewRef: "preview-2", expected: graphInput.expected } }), /预览已变化/);
  assert.throws(() => resolveRequest(record, A, resolution(record),
    { preview: { previewRef: "preview-1", expected: { ...graphInput.expected, hash: "other" } } }),
    /预览已变化/);

  const approved = resolveRequest(record, A, resolution(record),
    { preview: { previewRef: "preview-1", expected: graphInput.expected } });
  assert.equal(approved.request.state, "approved");
});

test("SW-2 unlocks retire while still rejecting share and experience", () => {
  const retired = createRequest(child, B, { kind: "retire", reason: "回收临时工人", memberRefs: ["m"] }, "retire-ok", {
    parent,
    retirableMemberRefs: ["m"],
  });
  assert.equal(retired.input.kind, "retire");
  assert.equal(retired.state, "pending");

  const inputs: G.RequestInput[] = [
    { kind: "share", reason: "x", memberRefs: ["m"] },
    { kind: "experience", reason: "x", evidenceRefs: ["e"], lesson: "l" },
  ];
  for (const [index, input] of inputs.entries()) {
    assert.throws(() => createRequest(child, B, input, `unsupported-${index}`, { parent }),
      /当前阶段不支持/);
  }
});

test("expiry keeps the original record and reason for every invalidation", () => {
  const support = createRequest(child, B, supportInput, "exp-support", { parent });
  const original = structuredClone(support);

  const policy = expireRequest(support, { kind: "policy", expectedRevision: 1, currentRevision: 2 });
  assert.equal(policy.request.state, "expired");
  assert.equal(policy.request.revision, 2);
  assert.deepEqual(policy.original, original);
  assert.deepEqual(support, original);
  assert.equal(policy.audit.from, "pending");
  assert.equal(policy.audit.to, "expired");
  assert.match(policy.reason, /策略/);
  assert.deepEqual(policy.requests, [policy.request]);

  const revoked = expireRequest(support, { kind: "revoked", reason: "上级撤权" });
  assert.equal(revoked.request.state, "rejected");
  assert.equal(revoked.reason, "上级撤权");

  const baseline = expireRequest(support, { kind: "baseline", baselineRevision: 3, currentRevision: 4 });
  assert.equal(baseline.request.state, "expired");
  assert.throws(() => expireRequest(support, { kind: "baseline", baselineRevision: 3, currentRevision: 3 }),
    /未变化/);

  const member = expireRequest(support, { kind: "member", memberRef: "m-1", status: "removed" });
  assert.equal(member.request.state, "expired");
  assert.match(member.reason, /移除/);

  const deadline = expireRequest(support, { kind: "deadline", dueMs: 100, nowMs: 101 });
  assert.equal(deadline.request.state, "expired");
  assert.throws(() => expireRequest(support, { kind: "deadline", dueMs: 100, nowMs: 100 }),
    /尚未/);

  const permission = createRequest(child, B,
    { kind: "permission", reason: "x", requestedPrefabIds: ["p"] }, "exp-perm", { parent });
  const prefab = expireRequest(permission,
    { kind: "prefab", prefabId: "p", expectedHash: "h1", currentHash: "h2" });
  assert.equal(prefab.request.state, "expired");
  assert.throws(() => expireRequest(permission,
    { kind: "prefab", prefabId: "p", expectedHash: "h1", currentHash: "h1" }), /未变化/);

  const graph = createRequest(child, B, graphInput, "exp-graph", { parent });
  const preview = expireRequest(graph, { kind: "preview", previewRef: "preview-other" });
  assert.equal(preview.request.state, "expired");
  assert.throws(() => expireRequest(graph, { kind: "preview", previewRef: "preview-1" }), /未变化/);

  assert.throws(() => expireRequest({ ...support, state: "applied" },
    { kind: "policy", expectedRevision: 1, currentRevision: 2 }), /已结束/);
});

test("approval is executable but not applied until a receipt arrives", () => {
  const record = createRequest(child, B, supportInput, "apply-support", { parent });
  const approved = resolveRequest(record, A, resolution(record));
  assert.equal(approved.request.state, "approved");

  const applied = completeRequest(approved.request, { state: "applied", ref: "run-1" });
  assert.equal(applied.request.state, "applied");
  assert.equal(applied.request.revision, 3);
  assert.equal(applied.ref, "run-1");

  assert.throws(() => completeRequest(record, { state: "applied" }), /已批准/);
  assert.throws(() => completeRequest(approved.request, { state: "failed", reason: "" }), /失败原因/);
  const failed = completeRequest(approved.request, { state: "failed", reason: "执行失败" });
  assert.equal(failed.request.state, "failed");
  assert.equal(failed.reason, "执行失败");
  assert.throws(() => expireRequest(applied.request,
    { kind: "policy", expectedRevision: 1, currentRevision: 2 }), /已结束/);
});

test("transitions never mutate caller-owned records", () => {
  const input: G.RequestInput = { kind: "support", reason: "等待", question: "选哪个？", stepId: "w1" };
  const inputBefore = structuredClone(input);
  const childBefore = structuredClone(child);
  const record = createRequest(child, B, input, "pure-support", { parent });
  assert.deepEqual(input, inputBefore);
  assert.deepEqual(child, childBefore);

  const recordBefore = structuredClone(record);
  const decision = resolution(record);
  const decisionBefore = structuredClone(decision);
  const decided = resolveRequest(record, A, decision);
  assert.deepEqual(record, recordBefore);
  assert.deepEqual(decision, decisionBefore);
  assert.notEqual(decided.request, record);

  const decidedBefore = structuredClone(decided.request);
  expireRequest(decided.request, { kind: "policy", expectedRevision: 1, currentRevision: 2 });
  assert.deepEqual(decided.request, decidedBefore);
});