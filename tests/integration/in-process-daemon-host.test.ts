/**
 * Wave 17 去 daemon 化回归：桌面主进程直接调用的 `createCalciteDaemon()` 必须能在
 * 同一进程内启动 HTTP 服务、响应 `/health`，并在 `close()` 后干净释放。
 *
 * 该路径替代了原先 `utilityProcess.fork(apps/daemon/dist/daemon.mjs)` 子进程；
 * 若未来有人把 host 改回「预编译产物 + stdout 握手」，本测试仍会通过，
 * 但 `apps/desktop` 的静态断言会阻止该回退。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCalciteDaemon } from "@calcite/daemon";

test("进程内 Daemon：createCalciteDaemon → /health → close", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "calcite-inproc-ws-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-inproc-agent-"));
  const daemon = await createCalciteDaemon({
    workspaceDir: workspace,
    agentDir,
    host: "127.0.0.1",
    port: 0,
    token: "in-process-test-token",
  });
  try {
    const res = await fetch(`http://${daemon.address.host}:${daemon.address.port}/health`);
    assert.equal(res.status, 200, "进程内 Daemon 必须响应 /health");
    const body = (await res.json()) as { ok?: boolean };
    assert.equal(body.ok, true);
  } finally {
    await daemon.close("test");
    rmSync(workspace, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
