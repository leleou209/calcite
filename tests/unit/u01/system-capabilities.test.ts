import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCalciteDaemon } from "../../../apps/daemon/src/bootstrap.ts";
import { SystemCapabilitiesService } from "../../../apps/daemon/src/system-capabilities.ts";

describe("SystemCapabilitiesService & system.capabilities RPC", () => {
  it("probes host capabilities in parallel, caches results, and returns feature readiness", async () => {
    const svc = new SystemCapabilitiesService({ probeTimeoutMs: 2500 });
    const first = await svc.probe({ refresh: true });
    assert.equal(first.schemaVersion, 1);
    assert.equal(first.items.length, 10);
    assert.equal(first.summary.total, 10);
    assert.equal(
      first.summary.ready + first.summary.stopped + first.summary.missing + first.summary.unsupported,
      10,
    );
    assert.equal(first.items.some((i) => i.id === "mcp-models"), false);
    assert.ok(first.items.some((i) => i.id === "cua-driver"));
    assert.ok(first.items.some((i) => i.id === "virtual-display"));
    assert.ok(first.items.some((i) => i.id === "docker"));
    assert.ok(first.items.some((i) => i.id === "wsl2"));
    assert.ok(first.items.some((i) => i.id === "vm-hypervisor"));
    assert.ok(first.items.some((i) => i.id === "nodejs" && i.status === "ready"));
    assert.equal(first.features.length, 4);

    // 缓存命中应毫秒级返回同一次 probedAt
    const t0 = Date.now();
    const cached = await svc.probe({ refresh: false });
    assert.equal(cached.probedAt, first.probedAt);
    assert.ok(Date.now() - t0 < 100);
  });

  it("exposes system.capabilities via daemon RPC and attaches capabilitiesSummary to system.info", async () => {
    const ws = mkdtempSync(join(tmpdir(), "calcite-cap-ws-"));
    const daemon = await createCalciteDaemon({
      workspaceDir: ws,
      port: 0,
      modelService: null,
      governancePump: false,
    });
    try {
      const capRes = (await daemon.router.dispatch({
        id: 1,
        method: "system.capabilities",
        params: { refresh: true },
      })) as any;
      assert.ok("result" in capRes, JSON.stringify(capRes));
      assert.equal(capRes.result.items.length, 10);
      assert.ok(capRes.result.appGateway, "appGateway live telemetry should be attached");

      const infoRes = (await daemon.router.dispatch({
        id: 2,
        method: "system.info",
        params: {},
      })) as any;
      assert.ok("result" in infoRes);
      assert.equal(infoRes.result.capabilitiesSummary.total, 10);
    } finally {
      await daemon.close("test-done");
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
