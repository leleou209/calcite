import { test } from "node:test";
import assert from "node:assert/strict";
import type { EdgeDef, NodeInstance, Topology } from "../types.ts";
import {
  RELAY_GROUP_COLORS,
  WIRING_ADD_PORT_ID,
  buildWiringPorts,
  computeRelayPortalArc,
  computeWiringRuntimeFlow,
  listRelayGroups,
  nextRelayGroupIdentity,
  planBindRelayOutToGroup,
  planConnectToWiringNode,
  planDisconnectCleanupForWiring,
  planInsertRerouteOnEdge,
  planSplitEdgeToRelayPair,
  planUpdateWiringNode,
} from "../lib/wiring-ui.ts";

function makeTopo(nodes: Record<string, NodeInstance>, edges: Record<string, EdgeDef> = {}): Topology {
  return {
    schemaVersion: 2,
    id: "g_ui_wiring",
    name: "UI 布线测试",
    version: 1,
    profileTags: [],
    nodes,
    edges,
    blackboard: {},
    maxLoopCount: 3,
  };
}

test("automatically mirrors every new channel connected to relay_in onto all same-group relay_out nodes", () => {
  const rin: NodeInstance = {
    uid: "rin_1",
    primitive: "script",
    prefabId: "builtin:wiring-relay-in",
    overrides: {
      label: "传线组 1",
      wiring: { kind: "relay_in", groupId: "g1", groupName: "传线组 1", color: "#0EA5E9", channels: [] },
    },
    lifecycle: "active",
    execMode: "active",
  };
  const rout1: NodeInstance = {
    uid: "rout_1",
    primitive: "script",
    prefabId: "builtin:wiring-relay-out",
    overrides: {
      label: "传线组 1",
      wiring: { kind: "relay_out", groupId: "g1", groupName: "传线组 1", color: "#0EA5E9", channels: [] },
    },
    lifecycle: "active",
    execMode: "active",
  };
  const rout2: NodeInstance = {
    uid: "rout_2",
    primitive: "script",
    prefabId: "builtin:wiring-relay-out",
    overrides: {
      label: "传线组 1",
      wiring: { kind: "relay_out", groupId: "g1", groupName: "传线组 1", color: "#0EA5E9", channels: [] },
    },
    lifecycle: "active",
    execMode: "active",
  };
  const src: NodeInstance = {
    uid: "src_img",
    primitive: "source",
    prefabId: "builtin:source-media",
    overrides: { label: "角色原画" },
    lifecycle: "active",
    execMode: "active",
  };

  const topo = makeTopo({ src_img: src, rin_1: rin, rout_1: rout1, rout_2: rout2 });
  const plan = planConnectToWiringNode({
    topology: topo,
    sourceUid: "src_img",
    sourceNodeLabel: "角色原画",
    sourceDataType: "image",
    targetUid: "rin_1",
    explicitTargetPortId: WIRING_ADD_PORT_ID,
    edgeId: "e_1",
    edgeKind: "required",
  });

  assert.equal(plan.handled, true);
  assert.equal(plan.createdChannel?.label, "角色原画");
  assert.equal(plan.createdChannel?.dataType, "image");
  assert.equal(plan.targetPortId, "ch_1");

  const patchUids = plan.ops.filter((o) => o.op === "patch_node_overrides").map((o) => o.uid);
  assert.deepEqual(patchUids, ["rin_1", "rout_1", "rout_2"]);

  const rout1Patch = plan.ops.find((o) => o.op === "patch_node_overrides" && o.uid === "rout_1")?.patch as {
    ports: { outputs: Array<{ id: string; label: string; dataType: string }> };
  };
  assert.equal(rout1Patch.ports.outputs.length, 1);
  assert.equal(rout1Patch.ports.outputs[0]?.id, "ch_1");
  assert.equal(rout1Patch.ports.outputs[0]?.label, "角色原画");
  assert.equal(rout1Patch.ports.outputs[0]?.dataType, "image");

  const rejected = planConnectToWiringNode({
    topology: topo,
    sourceUid: "src_img",
    sourceNodeLabel: "角色原画",
    sourceDataType: "image",
    targetUid: "rout_1",
    edgeId: "e_bad",
    edgeKind: "required",
  });
  assert.equal(rejected.handled, true);
  assert.equal(rejected.ops.length, 0);
});

test("syncs group rename, channel rename, and relay_out group re-binding cleanly", () => {
  const ch = { id: "ch_1", label: "旧名", dataType: "text" as const };
  const topo = makeTopo({
    rin_1: {
      uid: "rin_1",
      primitive: "script",
      prefabId: "builtin:wiring-relay-in",
      overrides: {
        wiring: { kind: "relay_in", groupId: "g1", groupName: "组A", color: "#0EA5E9", channels: [ch] },
      },
      lifecycle: "active",
      execMode: "active",
    },
    rout_1: {
      uid: "rout_1",
      primitive: "script",
      prefabId: "builtin:wiring-relay-out",
      overrides: {
        wiring: { kind: "relay_out", groupId: "g1", groupName: "组A", color: "#0EA5E9", channels: [ch] },
      },
      lifecycle: "active",
      execMode: "active",
    },
    rout_other: {
      uid: "rout_other",
      primitive: "script",
      prefabId: "builtin:wiring-relay-out",
      overrides: {
        wiring: { kind: "relay_out", groupId: "g_none", groupName: "空组", color: "#64748B", channels: [] },
      },
      lifecycle: "active",
      execMode: "active",
    },
  });

  const renameOps = planUpdateWiringNode(topo, "rin_1", {
    kind: "relay_in",
    groupId: "g1",
    groupName: "视觉资产组",
    color: "#EC4899",
    channels: [{ id: "ch_1", label: "设定稿", dataType: "text" }],
  });
  assert.equal(renameOps.length, 2);
  const outPatch = renameOps[1]!.patch as { wiring: { groupName: string; color: string; channels: Array<{ label: string }> } };
  assert.equal(outPatch.wiring.groupName, "视觉资产组");
  assert.equal(outPatch.wiring.color, "#EC4899");
  assert.equal(outPatch.wiring.channels[0]!.label, "设定稿");

  const groups = listRelayGroups(topo);
  assert.equal(groups.find((g) => g.groupId === "g1")?.channels[0]?.label, "旧名");

  const bindOps = planBindRelayOutToGroup(topo, "rout_other", "g1");
  assert.equal(bindOps.length, 1);
  const boundPatch = bindOps[0]!.patch as { ports: { outputs: Array<{ id: string; label: string }> } };
  assert.equal(boundPatch.ports.outputs[0]?.label, "旧名");
});

test("cleans unused channels on disconnect while preserving channels still wired downstream", () => {
  const ch1 = { id: "ch_1", label: "线头1", dataType: "text" as const };
  const ch2 = { id: "ch_2", label: "线头2", dataType: "text" as const };
  const e1: EdgeDef = { id: "e1", from: "src", to: "rin_1", toPort: "ch_1", kind: "required", enabled: true };
  const e2: EdgeDef = { id: "e2", from: "src", to: "rin_1", toPort: "ch_2", kind: "required", enabled: true };
  const eOut2: EdgeDef = { id: "eOut2", from: "rout_1", fromPort: "ch_2", to: "dst", kind: "required", enabled: true };

  const topo = makeTopo(
    {
      src: { uid: "src", primitive: "source", overrides: {}, lifecycle: "active", execMode: "active" },
      dst: { uid: "dst", primitive: "worker", overrides: {}, lifecycle: "active", execMode: "active" },
      rin_1: {
        uid: "rin_1",
        primitive: "script",
        prefabId: "builtin:wiring-relay-in",
        overrides: { wiring: { kind: "relay_in", groupId: "g1", groupName: "组1", channels: [ch1, ch2] } },
        lifecycle: "active",
        execMode: "active",
      },
      rout_1: {
        uid: "rout_1",
        primitive: "script",
        prefabId: "builtin:wiring-relay-out",
        overrides: { wiring: { kind: "relay_out", groupId: "g1", groupName: "组1", channels: [ch1, ch2] } },
        lifecycle: "active",
        execMode: "active",
      },
    },
    { e1, e2, eOut2 },
  );

  const cleanOps1 = planDisconnectCleanupForWiring(topo, e1);
  assert.equal(cleanOps1.length, 2);
  const remaining1 = (cleanOps1[1]!.patch as { wiring: { channels: Array<{ id: string }> } }).wiring.channels;
  assert.deepEqual(remaining1.map((c) => c.id), ["ch_2"]);

  const cleanOps2 = planDisconnectCleanupForWiring(topo, e2);
  assert.equal(cleanOps2.length, 0);
});

test("plans edge insert-reroute, split-to-relay-pair, and wireless runtime flow propagation", () => {
  const edge: EdgeDef = { id: "e_long", from: "a", to: "b", kind: "required", enabled: true };
  const reroutePlan = planInsertRerouteOnEdge({
    edge,
    newRerouteUid: "rr_1",
    newEdgeInId: "e_in",
    newEdgeOutId: "e_out",
    dataType: "image",
  });
  assert.deepEqual(
    reroutePlan.ops.map((o) => o.op),
    ["instantiate_prefab", "delete_edge", "add_edge", "add_edge"],
  );

  const topo = makeTopo(
    {
      a: { uid: "a", primitive: "source", overrides: { label: "参考图" }, lifecycle: "active", execMode: "active" },
      b: { uid: "b", primitive: "worker", overrides: { label: "修图师" }, lifecycle: "active", execMode: "active" },
    },
    { e_long: edge },
  );
  const splitPlan = planSplitEdgeToRelayPair({
    topology: topo,
    edge,
    sourceNodeLabel: "参考图",
    dataType: "image",
    relayInUid: "rin_new",
    relayOutUid: "rout_new",
    edgeInId: "e_in2",
    edgeOutId: "e_out2",
  });
  assert.equal(splitPlan.groupName, "传线组 1");
  assert.equal(splitPlan.ops.filter((o) => o.op === "instantiate_prefab").length, 2);
  assert.equal(splitPlan.ops.some((o) => o.op === "delete_edge" && o.id === "e_long"), true);

  const runningTopo = makeTopo(
    {
      a: { uid: "a", primitive: "source", overrides: {}, lifecycle: "active", execMode: "active" },
      rin: {
        uid: "rin",
        primitive: "script",
        prefabId: "builtin:wiring-relay-in",
        overrides: {
          wiring: { kind: "relay_in", groupId: "g1", groupName: "传线组 1", channels: [{ id: "ch_1", label: "图", dataType: "image" }] },
          ports: buildWiringPorts({ kind: "relay_in", groupId: "g1", channels: [{ id: "ch_1", label: "图", dataType: "image" }] }),
        },
        lifecycle: "active",
        execMode: "active",
      },
      rout: {
        uid: "rout",
        primitive: "script",
        prefabId: "builtin:wiring-relay-out",
        overrides: {
          wiring: { kind: "relay_out", groupId: "g1", groupName: "传线组 1", channels: [{ id: "ch_1", label: "图", dataType: "image" }] },
          ports: buildWiringPorts({ kind: "relay_out", groupId: "g1", channels: [{ id: "ch_1", label: "图", dataType: "image" }] }),
        },
        lifecycle: "active",
        execMode: "active",
      },
      b: { uid: "b", primitive: "worker", overrides: {}, lifecycle: "active", execMode: "active" },
    },
    {
      e1: { id: "e1", from: "a", to: "rin", toPort: "ch_1", kind: "required", enabled: true },
      e2: { id: "e2", from: "rout", fromPort: "ch_1", to: "b", kind: "required", enabled: true },
    },
  );
  const flow = computeWiringRuntimeFlow(runningTopo, { a: "running" });
  assert.equal(flow.wiringNodeStates["rin"], "running");
  assert.equal(flow.wiringNodeStates["rout"], "running");
  assert.equal(flow.activeEdgeIds.has("e1"), true);
  assert.equal(flow.activeEdgeIds.has("e2"), true);
});

test("computeRelayPortalArc produces clean straight edge-to-edge sightline with zero overshoot", () => {
  const rightReceiver = { x: 2400, y: 600, w: 192, h: 104 };
  const leftSender = { x: 200, y: 600, w: 192, h: 104 };
  const ray = computeRelayPortalArc(rightReceiver, leftSender, 0);

  // Must be a pure straight line M x1 y1 L x2 y2 between facing padded box borders
  assert.match(ray.d, /^M\s+[\d.-]+\s+[\d.-]+\s+L\s+[\d.-]+\s+[\d.-]+$/);
  // Exits left face of rightReceiver and enters right face of leftSender (zero overshoot)
  assert.ok(ray.x1 < rightReceiver.x && ray.x1 >= rightReceiver.x - 8);
  assert.ok(ray.x2 > leftSender.x + leftSender.w && ray.x2 <= leftSender.x + leftSender.w + 8);
  assert.equal(ray.y1, rightReceiver.y + rightReceiver.h / 2);
  assert.equal(ray.y2, leftSender.y + leftSender.h / 2);
  assert.equal(Math.round(ray.arrowAngleDeg), 180);

  // Diagonal / upper-left jump exits top/left border and points straight at target
  const upperSender = { x: 2220, y: 80, w: 192, h: 104 };
  const diagRay = computeRelayPortalArc(rightReceiver, upperSender, 0);
  assert.match(diagRay.d, /^M\s+[\d.-]+\s+[\d.-]+\s+L\s+[\d.-]+\s+[\d.-]+$/);
  assert.ok(diagRay.y1 < rightReceiver.y);
  assert.ok(diagRay.y2 > upperSender.y + upperSender.h);
  assert.ok(diagRay.arrowAngleDeg < -90 && diagRay.arrowAngleDeg > -135);
});

test("listRelayGroups assigns sequential portalIndex and nextRelayGroupIdentity picks unused signature colors", () => {
  const topo = makeTopo({
    rin_a: {
      uid: "rin_a",
      primitive: "script",
      prefabId: "builtin:wiring-relay-in",
      overrides: {
        wiring: { kind: "relay_in", groupId: "g_a", groupName: "反馈回流", color: RELAY_GROUP_COLORS[0], channels: [] },
      },
      lifecycle: "active",
      execMode: "active",
    },
    rout_a: {
      uid: "rout_a",
      primitive: "script",
      prefabId: "builtin:wiring-relay-out",
      overrides: {
        wiring: { kind: "relay_out", groupId: "g_a", groupName: "反馈回流", color: RELAY_GROUP_COLORS[0], channels: [] },
      },
      lifecycle: "active",
      execMode: "active",
    },
    rin_b: {
      uid: "rin_b",
      primitive: "script",
      prefabId: "builtin:wiring-relay-in",
      overrides: {
        wiring: { kind: "relay_in", groupId: "g_b", groupName: "素材传送", color: RELAY_GROUP_COLORS[2], channels: [] },
      },
      lifecycle: "active",
      execMode: "active",
    },
  });

  const groups = listRelayGroups(topo);
  assert.equal(groups.length, 2);
  assert.equal(groups[0]?.portalIndex, 1);
  assert.equal(groups[1]?.portalIndex, 2);

  const next = nextRelayGroupIdentity(topo);
  assert.notEqual(next.color, RELAY_GROUP_COLORS[0]);
  assert.notEqual(next.color, RELAY_GROUP_COLORS[2]);
  assert.equal(next.color, RELAY_GROUP_COLORS[1]);
});
