import { test } from "node:test";
import assert from "node:assert/strict";
import { DaemonClient, DaemonError, buildGraphSseUrl, buildSseUrl } from "../api/daemon-client.ts";

interface FakeResponse { ok: boolean; status: number; body: unknown; failJson?: boolean }
const body = (status: number, payload: unknown, ok = status >= 200 && status < 300): FakeResponse => ({ ok, status, body: payload });
const rpcOk = (result: unknown): FakeResponse => body(200, { jsonrpc: "2.0", id: 1, result });
const rpcErr = (status: number, code: number, data?: Record<string, unknown>): FakeResponse =>
  body(status, { jsonrpc: "2.0", id: 1, error: { code, message: `err-${code}`, httpStatus: status, ...(data ? { data } : {}) } }, false);

function clientWith(handler: (input: string, init?: RequestInit) => FakeResponse): DaemonClient {
  return new DaemonClient({
    baseUrl: "http://127.0.0.1:19420/",
    token: "tok-123",
    fetchImpl: async (input, init) => {
      const res = handler(input, init);
      if (res.failJson) {
        return { ok: res.ok, status: res.status, json: async () => { throw new Error("not json"); }, text: async () => String(res.body) };
      }
      return { ok: res.ok, status: res.status, json: async () => res.body, text: async () => JSON.stringify(res.body) };
    },
  });
}

test("DaemonClient.rpc：Authorization + JSON-RPC 2.0 请求体 + result 解析", async () => {
  let seenUrl = "";
  let seenInit: RequestInit | undefined;
  const client = clientWith((input, init) => {
    seenUrl = input;
    seenInit = init;
    return rpcOk({ ok: true, value: 42 });
  });
  const result = await client.rpc<{ ok: boolean; value: number }>("system.info", { a: 1 });
  assert.deepEqual(result, { ok: true, value: 42 });
  assert.equal(seenUrl, "http://127.0.0.1:19420/rpc");
  assert.equal((seenInit?.headers as Record<string, string>).authorization, "Bearer tok-123");
  const payload = JSON.parse(String(seenInit?.body)) as Record<string, unknown>;
  assert.equal(payload.jsonrpc, "2.0");
  assert.equal(payload.method, "system.info");
  assert.deepEqual(payload.params, { a: 1 });
});

test("DaemonClient：409 / 422 / 402 / 404 领域错误精确映射", async () => {
  const cases: Array<{ status: number; code: number; data: Record<string, unknown>; check: (e: DaemonError) => void }> = [
    { status: 409, code: -32009, data: { domainCode: "GRAPH_VERSION_CONFLICT", baseVersion: 3, currentVersion: 5 }, check: (e) => { assert.equal(e.isConflict, true); assert.equal(e.httpStatus, 409); assert.equal(e.data?.currentVersion, 5); } },
    { status: 422, code: -32022, data: { domainCode: "GRAPH_VALIDATION_FAILED", diagnostics: [] }, check: (e) => { assert.equal(e.isValidation, true); assert.equal(e.domainCode, "GRAPH_VALIDATION_FAILED"); } },
    { status: 402, code: -32002, data: { domainCode: "BUDGET_EXCEEDED", totalUsd: 2.4 }, check: (e) => { assert.equal(e.isBudget, true); } },
    { status: 404, code: -32601, data: { domainCode: "METHOD_NOT_FOUND" }, check: (e) => { assert.equal(e.isNotFound, true); } },
  ];
  for (const c of cases) {
    const client = clientWith(() => rpcErr(c.status, c.code, c.data));
    await assert.rejects(
      () => client.rpc("graph.apply", {}),
      (err: unknown) => {
        assert.ok(err instanceof DaemonError);
        assert.equal(err.code, c.code);
        c.check(err);
        return true;
      },
    );
  }
});

test("DaemonClient：非 JSON / 网络错误都转成 DaemonError", async () => {
  const bad = clientWith(() => ({ ok: false, status: 502, body: "bad gateway", failJson: true }));
  await assert.rejects(() => bad.rpc("system.info"), (e: unknown) => e instanceof DaemonError && e.httpStatus === 502);
  const down = new DaemonClient({
    baseUrl: "http://127.0.0.1:1",
    token: "t",
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
  });
  await assert.rejects(() => down.rpc("system.info"), (e: unknown) => e instanceof DaemonError && e.code === -32000);
});

class FakeEventSource {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  readonly url: string;
  constructor(url: string) { this.url = url; }
  close(): void { this.closed = true; }
}

test("DaemonClient.subscribeRun：ticket → EventSource → afterSeq 去重与断线重连", async () => {
  const sources: FakeEventSource[] = [];
  const ticketBodies: Array<Record<string, unknown>> = [];
  const statuses: string[] = [];
  let ticketCalls = 0;
  const client = new DaemonClient({
    baseUrl: "http://127.0.0.1:19420",
    token: "tok",
    reconnectDelayMs: 5,
    fetchImpl: async (input, init) => {
      assert.ok(input.endsWith("/sse-ticket"));
      ticketBodies.push(JSON.parse(String(init?.body)));
      ticketCalls++;
      return { ok: true, status: 200, json: async () => ({ ticket: `ticket-${ticketCalls}` }), text: async () => "" };
    },
    eventSourceFactory: (url) => {
      const es = new FakeEventSource(url);
      sources.push(es);
      return es;
    },
  });

  const seen: number[] = [];
  const sub = client.subscribeRun("run-1", (ev) => seen.push(ev.seq), { afterSeq: 0, onStatus: (status) => statuses.push(status) });
  await sleep(12);
  assert.equal(sources.length, 1);
  assert.deepEqual(ticketBodies[0], { kind: "run", id: "run-1" }, "sse-ticket 必须发送 {kind,id}");
  assert.match(sources[0]!.url, /runId=run-1/);
  assert.match(sources[0]!.url, /afterSeq=0/);
  assert.match(sources[0]!.url, /ticket=ticket-1/);
  assert.equal(statuses.includes("open"), false, "EventSource 未触发 onopen 前不得假在线");
  sources[0]!.onopen?.();
  assert.equal(statuses.includes("open"), true);

  sources[0]!.onmessage!({ data: JSON.stringify({ seq: 3, type: "node_started" }) });
  sources[0]!.onmessage!({ data: JSON.stringify({ seq: 3, type: "node_started" }) });
  sources[0]!.onmessage!({ data: JSON.stringify({ seq: 2, type: "node_started" }) });
  sources[0]!.onmessage!({ data: "not-json" });
  assert.deepEqual(seen, [3], "seq 必须严格递增，重复/倒退事件丢弃");

  sources[0]!.onerror!();
  await sleep(20);
  assert.equal(sources.length, 2, "断线后应自动重连");
  assert.match(sources[1]!.url, /afterSeq=3/);
  assert.match(sources[1]!.url, /ticket=ticket-2/);
  assert.deepEqual(ticketBodies[1], { kind: "run", id: "run-1" });

  sub.close();
  assert.equal(sources[1]!.closed, true);
  await sleep(15);
  assert.equal(sources.length, 2, "close 后不得再重连");
});

test("buildSseUrl：URL 编码 runId/afterSeq/ticket；graph 频道使用 graphId", () => {
  const url = buildSseUrl("http://x/", "run a", 7, "t&1");
  assert.match(url, /\/events\/stream\?/);
  assert.match(url, /runId=run\+a/);
  assert.match(url, /afterSeq=7/);
  assert.match(url, /ticket=t%261/);
  const graph = buildGraphSseUrl("http://x", "g/1", 0, "tk");
  assert.match(graph, /graphId=g%2F1/);
  assert.match(graph, /afterSeq=0/);
});

test("DaemonClient.subscribeGraph：ticket kind=graph + graphId URL", async () => {
  const sources: FakeEventSource[] = [];
  const bodies: unknown[] = [];
  const client = new DaemonClient({
    baseUrl: "http://127.0.0.1:19420",
    token: "tok",
    reconnectDelayMs: 5,
    fetchImpl: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return { ok: true, status: 200, json: async () => ({ ticket: "tg" }), text: async () => "" };
    },
    eventSourceFactory: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
  });
  const seen: string[] = [];
  const sub = client.subscribeGraph("graph-1", (ev) => seen.push(ev.type));
  await sleep(12);
  assert.deepEqual(bodies[0], { kind: "graph", id: "graph-1" });
  assert.match(sources[0]!.url, /graphId=graph-1/);
  sources[0]!.onmessage!({ data: JSON.stringify({ seq: 1, type: "graph_version_bumped" }) });
  assert.deepEqual(seen, ["graph_version_bumped"]);
  sub.close();
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
