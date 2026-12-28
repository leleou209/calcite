/**
 * Wave 22 后端 HTTP / SSE 防回归测试（W22-4）：
 * - CORS 预检 Access-Control-Allow-Methods 必须包含 PUT
 * - GET /api/mounts/:alias/raw/* 必须带 Cache-Control: no-cache（200 与 206）
 * - graph_version_bumped SSE seq 必须严格单调自增（即使同毫秒连发两次改动）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCalciteDaemon } from "../../apps/daemon/src/bootstrap.ts";

test("W22-4 Daemon HTTP：CORS PUT + mount raw Cache-Control: no-cache + 单调图事件 seq", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-w22-http-"));
  const daemon = await createCalciteDaemon({ workspaceDir: ws, port: 0, token: "w22-test-token" });
  const baseUrl = `http://127.0.0.1:${daemon.address.port}`;
  try {
    // 1. CORS 预检必须放行 PUT
    const preflight = await fetch(`${baseUrl}/api/mounts/workspace/raw/test.txt`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "PUT",
      },
    });
    const allowMethods = preflight.headers.get("access-control-allow-methods") ?? "";
    assert.match(allowMethods, /\bPUT\b/, `CORS Allow-Methods 必须包含 PUT，实际：${allowMethods}`);

    // 2. GET /api/mounts/workspace/raw/* 200 & 206 均带 Cache-Control: no-cache
    writeFileSync(join(ws, "sample.txt"), "hello calcite wave 22", "utf8");
    const raw200 = await fetch(`${baseUrl}/api/mounts/workspace/raw/sample.txt`, {
      headers: { Connection: "close", Authorization: "Bearer w22-test-token" },
    });
    assert.equal(raw200.status, 200);
    assert.equal(raw200.headers.get("cache-control"), "no-cache");

    const raw206 = await fetch(`${baseUrl}/api/mounts/workspace/raw/sample.txt`, {
      headers: { Connection: "close", Authorization: "Bearer w22-test-token", Range: "bytes=0-4" },
    });
    assert.equal(raw206.status, 206);
    assert.equal(raw206.headers.get("cache-control"), "no-cache");

    // 3. 连续触发三次 graph.apply，图事件 seq 严格单调自增
    const created = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: { Connection: "close", Authorization: "Bearer w22-test-token", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "workspace.create_graph", params: { graphId: "w22-seq-test", name: "w22-seq-test" } }),
    }).then((r) => r.json() as Promise<{ result: { graphId?: string; id?: string } }>);
    const graphId = created.result.graphId ?? created.result.id ?? "w22-seq-test";
    assert.ok(graphId);

    const seqs: number[] = [];
    const unsub = daemon.eventHub.subscribeGraph(graphId, (ev) => {
      if (ev.type === "graph_version_bumped") seqs.push(ev.seq);
    });
    try {
      for (let i = 1; i <= 3; i += 1) {
        const res = await fetch(`${baseUrl}/rpc`, {
          method: "POST",
          headers: { Connection: "close", Authorization: "Bearer w22-test-token", "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: i + 1,
            method: "graph.apply",
            params: {
              graphId,
              baseVersion: 1,
              mode: "minor",
              idempotencyKey: `w22-minor-seq-${i}`,
              ops: [{ op: "update_graph_meta", patch: { description: `desc-${i}` } }],
            },
          }),
        });
        assert.equal(res.status, 200);
      }
    } finally {
      unsub();
    }
    assert.equal(seqs.length, 3, `应收到 3 条 graph_version_bumped，实际：${JSON.stringify(seqs)}`);
    assert.ok(seqs[0]! < seqs[1]! && seqs[1]! < seqs[2]!, `seq 必须严格单调自增，实际：${JSON.stringify(seqs)}`);
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Daemon 静态托管：/assets/* 返回 immutable 强缓存 + ETag 304，index.html 返回 no-cache", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-static-cache-"));
  const uiDist = join(ws, "ui-dist");
  mkdirSync(join(uiDist, "assets"), { recursive: true });
  writeFileSync(join(uiDist, "index.html"), "<!doctype html><title>Calcite</title>", "utf8");
  writeFileSync(join(uiDist, "assets", "app-abc123.js"), "console.log('calcite');", "utf8");
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    uiDistDir: uiDist,
    port: 0,
    token: "static-cache-token",
    modelService: null,
  });
  const baseUrl = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const assetRes = await fetch(`${baseUrl}/assets/app-abc123.js`);
    assert.equal(assetRes.status, 200);
    assert.equal(assetRes.headers.get("cache-control"), "public, max-age=31536000, immutable");
    const assetEtag = assetRes.headers.get("etag");
    assert.ok(assetEtag, "静态资源必须带 ETag");
    assert.equal(await assetRes.text(), "console.log('calcite');");

    const asset304 = await fetch(`${baseUrl}/assets/app-abc123.js`, {
      headers: { "If-None-Match": assetEtag! },
    });
    assert.equal(asset304.status, 304);

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("cache-control"), "no-cache");
    const htmlEtag = htmlRes.headers.get("etag");
    assert.ok(htmlEtag, "index.html 必须带 ETag");

    const html304 = await fetch(`${baseUrl}/`, {
      headers: { "If-None-Match": htmlEtag! },
    });
    assert.equal(html304.status, 304);
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Daemon 多路复用终端 SSE（terminalSessionId=*）：单条 SSE 承载 9 格并发真 ConPTY 输出", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-term-mux9-"));
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "mux9-token",
    modelService: null,
  });
  const baseUrl = `http://127.0.0.1:${daemon.address.port}`;
  const controller = new AbortController();
  try {
    // 1. 申请单条多路复用 SSE ticket (id="*") 并建立 1 条 SSE 连接
    const ticketRes = await fetch(`${baseUrl}/events/ticket`, {
      method: "POST",
      headers: { Connection: "close", Authorization: "Bearer mux9-token", "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "terminal", id: "*" }),
    }).then((r) => r.json() as Promise<{ ticket: string }>);
    assert.ok(ticketRes.ticket);

    const seenBySession = new Map<string, string>();
    const sseRes = await fetch(
      `${baseUrl}/events/stream?terminalSessionId=*&ticket=${encodeURIComponent(ticketRes.ticket)}`,
      { signal: controller.signal },
    );
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseRemainder = "";
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseRemainder += decoder.decode(value, { stream: true });
          const parts = sseRemainder.split("\n\n");
          sseRemainder = parts.pop() ?? "";
          for (const part of parts) {
            const line = part.split("\n").find((l) => l.startsWith("data: "));
            if (!line) continue;
            const frame = JSON.parse(line.slice(6)) as { sessionId?: string; type?: string; data?: string };
            if (frame.sessionId && frame.type === "data" && frame.data) {
              seenBySession.set(frame.sessionId, (seenBySession.get(frame.sessionId) ?? "") + frame.data);
            }
          }
        }
      } catch {
        /* aborted on close */
      }
    })();

    // 2. 并发拉起 9 个真实 ConPTY 终端（3×3）并通过 broadcast 各打印唯一标记
    const sessionIds: string[] = [];
    for (let i = 0; i < 9; i += 1) {
      const created = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { Connection: "close", Authorization: "Bearer mux9-token", "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: i + 1,
          method: "terminal.create",
          params: { title: `Cell #${i + 1}`, shell: "powershell", interactive: true, cols: 80, rows: 20 },
        }),
      }).then((r) => r.json() as Promise<{ result: { id: string; mode: string } }>);
      assert.equal(created.result.mode, "pty");
      sessionIds.push(created.result.id);
    }
    assert.equal(sessionIds.length, 9);

    for (let i = 0; i < sessionIds.length; i += 1) {
      await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { Connection: "close", Authorization: "Bearer mux9-token", "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 100 + i,
          method: "terminal.write",
          params: { sessionId: sessionIds[i], data: `Write-Host MUX_CELL_${i + 1}_READY\r` },
        }),
      });
    }

    const deadline = Date.now() + 15_000;
    let readyCount = 0;
    while (Date.now() < deadline) {
      readyCount = sessionIds.filter((id, idx) =>
        (seenBySession.get(id) ?? "").includes(`MUX_CELL_${idx + 1}_READY`),
      ).length;
      if (readyCount === 9) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    assert.equal(readyCount, 9, `全部 9 个 ConPTY 格必须经单一多路复用 SSE 正常回传输出，实际就绪：${readyCount}/9`);

    controller.abort();
    await pump;
  } finally {
    controller.abort();
    await daemon.close();
    try {
      rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
    } catch {
      /* ignore Windows ConPTY temp dir race */
    }
  }
});
