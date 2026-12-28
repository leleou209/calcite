import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphTopologyDef, Governance as G, NodeInstanceDef } from "@calcite/contract";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  authorityDigest,
  commonOwner,
  createScopeKernel,
  memberAddress,
  prefabRevisionHash,
  scopeReader,
} from "../../packages/graph/src/governance-scope.ts";

const dir = mkdtempSync(join(tmpdir(), "calcite-scope-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const prefabs = new PrefabRegistry({ workspaceDir: dir });
prefabs.loadAll();
const domain = { rootGraphId: "root", branchId: "main" };
const revision = { version: 1, minorSeq: 0, hash: "hash", authorityHash: "authority" };
const reader = scopeReader(prefabs, () => "first", (key, instance) => instance + memberAddress(key));

function commander(uid: string, parentCommanderId?: string): NodeInstanceDef {
  return { uid, lifecycle: "active", execMode: "active", primitive: "worker", prefabId: "builtin:commander",
    overrides: { authority: { role: "commander", commanderId: uid, parentCommanderId, level: parentCommanderId ? 2 : 1 } } };
}
function graph(nodes: NodeInstanceDef[], id = "root"): GraphTopologyDef {
  return { schemaVersion: 2, id, name: id, profileTags: [], version: 1, maxLoopCount: 5,
    blackboard: {}, nodes: Object.fromEntries(nodes.map(node => [node.uid, node])), edges: {} };
}
function chamber(uid: string, inlineGraph: GraphTopologyDef): NodeInstanceDef {
  return { uid, lifecycle: "active", execMode: "active", primitive: "subgraph", prefabId: "builtin:chamber",
    overrides: { subgraph: { mode: "chamber", targetGraphId: "", inputMap: {}, outputMap: {}, inlineGraph } } };
}

test("scope: nested siblings share their closest owner, top-level commanders share the assistant", () => {
  const root = graph([commander("A"), commander("X"), commander("B","A"), chamber("box",graph([commander("C","A")],"inner"))]);
  const index = reader.derive(domain, root, revision);
  const key = (id: string) => index.commanders.get(id)!;
  assert.deepEqual(key("C").chamberPath, ["box"]);
  assert.equal(index.children.get("commander:A")?.length, 2);
  assert.deepEqual(commonOwner(index,[key("B"), key("C")]), {kind:"commander",commanderId:"A"});
  assert.deepEqual(commonOwner(index,[key("A"), key("X")]), {kind:"assistant"});
  assert.throws(() => commonOwner(index, []));
  for (const other of [{ branchId: "dev" }, { rootGraphId: "other" }]) {
    assert.throws(() => commonOwner(index, [{...key("A"), ...other}]));
  }
  assert.throws(() => commonOwner(index,[{...domain,nodeUid:"box",chamberPath:[]}]), /归属/);
});

test("scope: identical worker ids in separate chips, no inferred container permissions", () => {
  const w: NodeInstanceDef = { uid:"w", lifecycle:"active", execMode:"active", primitive:"worker",
    prefabId:"builtin:reader", overrides:{ authority:{ role:"worker", ownerCommanderId:"A" } } };
  const root = graph([commander("A"),chamber("left",graph([w],"1")),chamber("right",graph([w],"2"))]);
  const before = authorityDigest(root, prefabs);
  const index = reader.derive(domain, root, revision);
  const children = index.children.get("commander:A")!;
  assert.equal(children.length, 2);
  assert.notEqual(memberAddress(children[0]), memberAddress(children[1]));
  w.overrides.authority = { role:"worker" };
  assert.notEqual(authorityDigest(root, prefabs), before);
  assert.equal(reader.derive(domain, root, revision).children.has("commander:A"), false);
});

test("scope: malformed or incomplete authority never grants partial access", () => {
  const a = commander("A","B"), b = commander("B","A");
  delete a.overrides.authority!.level;
  delete b.overrides.authority!.level;
  assert.throws(() => reader.derive(domain, graph([a,b]), revision));
  assert.throws(() => reader.derive(domain, graph([commander("A","missing")]), revision));
  assert.throws(() => reader.derive(domain, graph([{...a,prefabId:"unknown"}]), revision));
  const root = graph([commander("A")]);
  assert.throws(() => reader.derive({...domain,rootGraphId:"other"}, root, revision));
  const rebound = scopeReader(prefabs, () => "second", (key, instance) => instance + memberAddress(key));
  const ref = (r: typeof reader) => [...r.derive(domain, root, revision).byAddress.values()][0].memberRef;
  assert.notEqual(ref(reader), ref(rebound));
});

// ═══════════════════════════════════════════════════════════
// M1 · G12：受限 Intent → GraphOp（authorize）
// ═══════════════════════════════════════════════════════════

function worker(uid: string, ownerCommanderId: string): NodeInstanceDef {
  return { uid, lifecycle: "active", execMode: "active", primitive: "worker", prefabId: "builtin:reader",
    overrides: { authority: { role: "worker", ownerCommanderId } } };
}
function hashesOf(ids: string[]): Record<string, string> {
  return Object.fromEntries(ids.map(id => [id, prefabRevisionHash(prefabs, id)]));
}
function kernelWith(ids: string[]) {
  return createScopeKernel({ prefabs, allowedPrefabIds: ids });
}
function commanderContext(index: G.ScopeIndex, commanderId: string): G.TurnContext {
  const key = index.commanders.get(commanderId)!;
  const member = index.byAddress.get(memberAddress(key))!;
  return { actor: { ...key, kind: "commander", incarnation: member.incarnation },
    orderId: "o1", attempt: 1, lease: 1, revision: 1 };
}
function assistantContext(): G.TurnContext {
  return { actor: { ...domain, kind: "assistant", threadId: "t1" }, orderId: "o1", attempt: 1, lease: 1, revision: 1 };
}
function scopeBatch(intents: G.Intent[], prefabIds: string[], rev: G.Revision = revision): G.ScopeBatch {
  return { expected: rev, actionId: "org-1", policyRevision: 1, prefabHashes: hashesOf(prefabIds), intents };
}

test("authorize: create/wire/configure expand to server-fixed ops and apply cleanly", async () => {
  const root = graph([commander("A"), worker("w", "A")]);
  const kernel = kernelWith(["builtin:reader", "builtin:engineer"]);
  const index = kernel.derive(domain, root, revision);
  const batch = scopeBatch([
    { kind: "create", ref: "r1", prefabId: "builtin:reader", purpose: "research" },
    { kind: "create", ref: "r2", prefabId: "builtin:engineer", purpose: "build" },
    { kind: "wire", from: "r1", outPort: "required", to: "r2", inPort: "in" },
    { kind: "configure", ref: "r2", inputBindings: { label: "builder" } },
  ], ["builtin:reader", "builtin:engineer"]);
  const ops = kernel.authorize(commanderContext(index, "A"), index, batch);
  assert.deepEqual(ops.map(op => op.op),
    ["instantiate_prefab", "instantiate_prefab", "add_edge", "patch_node_overrides"]);
  const [reader, engineer] = ops as Extract<typeof ops[number], { op: "instantiate_prefab" }>[];
  assert.equal(reader!.overrides?.authority?.role, "worker");
  assert.equal(reader!.overrides?.authority?.ownerCommanderId, "A");
  assert.equal(reader!.overrides?.tools, undefined);
  assert.notEqual(reader!.uid, "r1");
  const edge = (ops[2] as Extract<typeof ops[number], { op: "add_edge" }>).edge;
  assert.equal(edge.from, reader!.uid);
  assert.equal(edge.to, engineer!.uid);
  assert.equal(edge.fromPort, "required");
  assert.equal(edge.toPort, "in");
  assert.equal(edge.kind, "required");
  const patch = ops[3] as Extract<typeof ops[number], { op: "patch_node_overrides" }>;
  assert.equal(patch.uid, engineer!.uid);
  assert.deepEqual(patch.patch, { label: "builder" });

  const store = new GraphPackageStore(dir);
  store.commitVersion(structuredClone(root), { timestamp: 1 });
  const editor = new GraphEditor({ store, prefabs, now: () => 2 });
  const applied = await editor.apply("root", { baseVersion: 1, idempotencyKey: "org-1", ops });
  assert.equal(applied.ok, true);
  if (!applied.ok) return;
  assert.equal(applied.graph.nodes[reader!.uid!]?.overrides.authority?.ownerCommanderId, "A");
  assert.equal(applied.graph.nodes[engineer!.uid!]?.overrides.label, "builder");
  assert.equal(Object.values(applied.graph.edges).filter(edge => edge.from === reader!.uid).length, 1);
});

test("authorize: unapproved prefab, stale hash and mid-batch failure produce no partial ops", () => {
  const root = graph([commander("A")]);
  const kernel = kernelWith(["builtin:reader"]);
  const index = kernel.derive(domain, root, revision);
  const ctx = commanderContext(index, "A");
  assert.throws(() => kernel.authorize(ctx, index, scopeBatch([
    { kind: "create", ref: "e", prefabId: "builtin:engineer", purpose: "build" },
  ], ["builtin:engineer"])), /未获准/);
  const stale = { ...scopeBatch([
    { kind: "create", ref: "r", prefabId: "builtin:reader", purpose: "read" },
  ], ["builtin:reader"]), prefabHashes: { "builtin:reader": "stale" } };
  assert.throws(() => kernel.authorize(ctx, index, stale), /重新预演/);
  assert.throws(() => kernel.authorize(ctx, index, scopeBatch([
    { kind: "create", ref: "ok", prefabId: "builtin:reader", purpose: "read" },
    { kind: "create", ref: "no", prefabId: "builtin:engineer", purpose: "build" },
  ], ["builtin:reader", "builtin:engineer"])), /未获准/);
  const rescued = kernel.authorize(ctx, index, scopeBatch([
    { kind: "create", ref: "only", prefabId: "builtin:reader", purpose: "read" },
  ], ["builtin:reader"]));
  assert.equal(rescued.length, 1);
  assert.equal(rescued[0]!.op, "instantiate_prefab");
  assert.throws(() => kernel.authorize(ctx, index,
    scopeBatch([], ["builtin:reader"], { ...revision, hash: "moved" })), /重新预演/);
});

test("authorize: declared port type compatibility is enforced", () => {
  prefabs.save({
    id: "ws:image-source", name: "image source", description: "test", icon: "image",
    category: "boundary", primitive: "source",
    defaults: { label: "image", ports: { outputs: [{ id: "img", label: "image", dataType: "image" }] } },
  });
  prefabs.save({
    id: "ws:text-worker", name: "text worker", description: "test", icon: "box",
    category: "agent", primitive: "worker",
    defaults: { label: "text", ports: { inputs: [{ id: "text", label: "text", dataType: "text" }],
      outputs: [{ id: "out", label: "out", dataType: "text" }] } },
  });
  const ids = ["ws:image-source", "ws:text-worker"];
  const kernel = kernelWith(ids);
  const index = kernel.derive(domain, graph([commander("A")]), revision);
  assert.throws(() => kernel.authorize(commanderContext(index, "A"), index, scopeBatch([
    { kind: "create", ref: "img", prefabId: "ws:image-source", purpose: "image" },
    { kind: "create", ref: "txt", prefabId: "ws:text-worker", purpose: "text" },
    { kind: "wire", from: "img", outPort: "img", to: "txt", inPort: "text" },
  ], ids)), /类型不兼容/);
});

test("authorize: nested targets, duplicate refs, self/duplicate/missing-port wiring are rejected", () => {
  const inline = graph([commander("C-01-05", "C-01")], "inner");
  const root = graph([commander("C-01"), chamber("chip", inline)]);
  const kernel = kernelWith(["builtin:reader", "builtin:engineer", "builtin:chamber"]);
  const index = kernel.derive(domain, root, revision);
  const nestedKey = index.commanders.get("C-01-05")!;
  const nestedMember = index.byAddress.get(memberAddress(nestedKey))!;
  const nestedCtx: G.TurnContext = { actor: { ...nestedKey, kind: "commander", incarnation: nestedMember.incarnation },
    orderId: "o", attempt: 1, lease: 1, revision: 1 };
  assert.throws(() => kernel.authorize(nestedCtx, index, scopeBatch([
    { kind: "create", ref: "r", prefabId: "builtin:reader", purpose: "read" },
  ], ["builtin:reader"])), /嵌套目标/);
  const ctx = commanderContext(index, "C-01");
  assert.throws(() => kernel.authorize(ctx, index, scopeBatch([
    { kind: "create", ref: "chip2", prefabId: "builtin:chamber", purpose: "nest" },
  ], ["builtin:chamber"])), /嵌套/);
  assert.throws(() => kernel.authorize(ctx, index, scopeBatch([
    { kind: "create", ref: "r", prefabId: "builtin:reader", purpose: "read" },
    { kind: "create", ref: "r", prefabId: "builtin:engineer", purpose: "build" },
  ], ["builtin:reader", "builtin:engineer"])), /重复/);
  assert.throws(() => kernel.authorize(ctx, index, scopeBatch([
    { kind: "create", ref: "r", prefabId: "builtin:reader", purpose: "read" },
    { kind: "wire", from: "r", outPort: "required", to: "r", inPort: "in" },
  ], ["builtin:reader"])), /自环/);
  assert.throws(() => kernel.authorize(ctx, index, scopeBatch([
    { kind: "create", ref: "r", prefabId: "builtin:reader", purpose: "read" },
    { kind: "create", ref: "e", prefabId: "builtin:engineer", purpose: "build" },
    { kind: "wire", from: "r", outPort: "required", to: "e", inPort: "in" },
    { kind: "wire", from: "r", outPort: "required", to: "e", inPort: "in" },
  ], ["builtin:reader", "builtin:engineer"])), /重复连线/);
  assert.throws(() => kernel.authorize(ctx, index, scopeBatch([
    { kind: "create", ref: "r", prefabId: "builtin:reader", purpose: "read" },
    { kind: "create", ref: "e", prefabId: "builtin:engineer", purpose: "build" },
    { kind: "wire", from: "r", outPort: "nope", to: "e", inPort: "in" },
  ], ["builtin:reader", "builtin:engineer"])), /端口不存在/);
});

test("指挥官只能对直属 Agent 按柜增删，不能覆盖整组挂载或转授其他柜", () => {
  const w = worker("wA", "A");
  w.overrides.cabinetMounts = ["existing","old"];
  const root = graph([commander("A"), commander("B"), w, worker("wB", "B")]);
  const kernel = createScopeKernel({prefabs, allowedPrefabIds:["builtin:reader"],
    canMountCabinet:(actor,ref)=>actor.kind==="commander" && actor.nodeUid==="A" && ref==="cabinetId://public"});
  const index = kernel.derive(domain,root,revision);
  const configure = (uid:string, inputBindings:Record<string,string>) => {
    const ref = [...index.byAddress.values()].find(m => m.key.nodeUid === uid)!.memberRef;
    return kernel.authorize(commanderContext(index,"A"),index,
      scopeBatch([{kind:"configure",ref,inputBindings}], ["builtin:reader"]));
  };
  const mountCabinet = "cabinetId://public";
  assert.deepEqual(configure("wA",{mountCabinet,unmountCabinet:"cabinetId://old",persona:"reader"}),
    [{op:"patch_node_overrides",uid:"wA",patch:{cabinetMounts:["existing","public"],persona:"reader"}}]);
  assert.throws(()=>configure("wB",{mountCabinet}),/辖区/);
  assert.throws(()=>configure("wA",{mountCabinet:"cabinetId://private"}),/无权/);
  assert.throws(()=>configure("wA",{mountCabinet:"fileId://file"}),/文件柜/);
  assert.throws(()=>configure("wA",{cabinetMounts:"public"}),/特权/);
  assert.throws(()=>configure("wA",{mountCabinet,unmountCabinet:mountCabinet}),/同时/);
});

test("长期调参使用已有直属引用，数值写入正确类型，拒绝跨辖区和无效配置", () => {
  const root = graph([commander("A"), commander("B"), worker("wA", "A"), worker("wB", "B")]);
  const kernel = kernelWith(["builtin:reader"]);
  const index = kernel.derive(domain, root, revision);
  const configure = (uid: string, inputBindings: Record<string,string>) => {
    const ref = [...index.byAddress.values()].find(m => m.key.nodeUid === uid)!.memberRef;
    return kernel.authorize(commanderContext(index, "A"), index,
      scopeBatch([{kind:"configure", ref, inputBindings}], ["builtin:reader"]));
  };
  const patch = { persona:"reviewer", provider:"local", model:"strong", thinkingLevel:"high", maxTokens:"2048" };
  assert.deepEqual(configure("wA", patch), [{ op:"patch_node_overrides", uid:"wA", patch:{...patch, maxTokens:2048} }]);
  assert.throws(() => configure("wB", patch), /辖区/);
  assert.throws(() => configure("wA", {thinkingLevel:"unknown"}), /thinkingLevel/);
  assert.throws(() => configure("wA", {maxTokens:"2.5"}), /maxTokens/);
  assert.throws(() => configure("wA", {provider:"local"}), /model/);
});

test("authorize: cross-jurisdiction wiring and privileged configuration are rejected", () => {
  const root = graph([commander("A"), commander("B"), worker("wA", "A"), worker("wB", "B")]);
  const kernel = kernelWith(["builtin:reader"]);
  const index = kernel.derive(domain, root, revision);
  const ctx = commanderContext(index, "A");
  const refOf = (uid: string) => [...index.byAddress.values()].find(member => member.key.nodeUid === uid)!.memberRef;
  assert.throws(() => kernel.authorize(ctx, index, scopeBatch([
    { kind: "wire", from: refOf("wA"), outPort: "required", to: refOf("wB"), inPort: "in" },
  ], ["builtin:reader"])), /辖区/);
  assert.throws(() => kernel.authorize(ctx, index, scopeBatch([
    { kind: "configure", ref: refOf("wA"), inputBindings: { toolMode: "readwrite" } },
  ], ["builtin:reader"])), /特权/);
  assert.throws(() => kernel.authorize(ctx, index, scopeBatch([
    { kind: "configure", ref: refOf("wA"), inputBindings: { notDeclared: "x" } },
  ], ["builtin:reader"])), /未声明/);
});

test("authorize: commander identity is allocated from the whole tree, including chips and batch adds", () => {
  const inline = graph([commander("C-01-05", "C-01")], "inner");
  const root = graph([commander("C-01"), chamber("chip", inline)]);
  const kernel = kernelWith(["builtin:commander", "builtin:engineer"]);
  const index = kernel.derive(domain, root, revision);
  const ctx = commanderContext(index, "C-01");
  const ops = kernel.authorize(ctx, index, scopeBatch([
    { kind: "create", ref: "c1", prefabId: "builtin:commander", purpose: "lead" },
    { kind: "create", ref: "c2", prefabId: "builtin:commander", purpose: "lead" },
  ], ["builtin:commander"])) as Array<{ op: string; overrides?: { authority?: { commanderId?: string; parentCommanderId?: string; level?: number } } }>;
  assert.equal(ops[0]!.overrides?.authority?.commanderId, "C-01-06");
  assert.equal(ops[0]!.overrides?.authority?.parentCommanderId, "C-01");
  assert.equal(ops[0]!.overrides?.authority?.level, 2);
  assert.equal(ops[1]!.overrides?.authority?.commanderId, "C-01-07");

  const assistant = kernel.authorize(assistantContext(), index, scopeBatch([
    { kind: "create", ref: "top", prefabId: "builtin:commander", purpose: "lead" },
  ], ["builtin:commander"])) as typeof ops;
  assert.equal(assistant[0]!.overrides?.authority?.commanderId, "C-02");
  assert.equal(assistant[0]!.overrides?.authority?.parentCommanderId, undefined);
  assert.equal(assistant[0]!.overrides?.authority?.level, 1);

  assert.throws(() => kernel.authorize(assistantContext(), index, scopeBatch([
    { kind: "create", ref: "w", prefabId: "builtin:engineer", purpose: "build" },
  ], ["builtin:engineer"])), /明确直属指挥官/);
});

test("authorityDigest covers capability fields: script and mcpServers changes are detected", () => {
  const w = worker("w", "A");
  const root = graph([commander("A"), w]);
  const base = authorityDigest(root, prefabs);
  (w.overrides as Record<string, unknown>).script = { command: "echo" };
  const withScript = authorityDigest(root, prefabs);
  assert.notEqual(withScript, base);
  w.overrides.mcpServers = ["server-1"];
  const withMcp = authorityDigest(root, prefabs);
  assert.notEqual(withMcp, withScript);
  (w.overrides as Record<string, unknown>).mountGrants = [{ uri: "file:///secret" }];
  assert.notEqual(authorityDigest(root, prefabs), withMcp);
});
