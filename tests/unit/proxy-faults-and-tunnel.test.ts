/**
 * LocalLoopbackProxyGateway 故障路径 & SubscriptionTunnel 解析/容错单元测试。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  LocalLoopbackProxyGateway,
  SubscriptionTunnelManager,
  buildElectronBypassRules,
  buildMihomoRuntimeConfig,
  buildSubprocessProxyEnv,
  maskProxyUrl,
  maskSubscriptionUrl,
  parseClashYamlProxies,
  parseProxyUri,
  parseSubscriptionPayload,
  parseUriListSubscription,
  sanitizeProxyUrl,
} from "@calcite/node-agent";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 分配并立即关闭一个本地回环端口，确保连接必定触发 ECONNREFUSED。 */
async function allocateClosedPort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const srv = net.createServer();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

/** 向本地代理发送原始请求并读取首段响应。 */
async function sendRawToProxy(port: number, rawRequest: string): Promise<string> {
  return new Promise<string>((resolveResp, rejectResp) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    let buf = "";
    const timer = setTimeout(() => {
      sock.destroy();
      resolveResp(buf);
    }, 3000);
    sock.on("connect", () => {
      sock.write(rawRequest);
    });
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.includes("\r\n\r\n")) {
        clearTimeout(timer);
        sock.destroy();
        resolveResp(buf);
      }
    });
    sock.on("end", () => {
      clearTimeout(timer);
      resolveResp(buf);
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      rejectResp(err);
    });
  });
}

test("LocalLoopbackProxyGateway: 上游 ECONNREFUSED 返回 502，非法 CONNECT 返回 400，自环/上游环路返回 403", async () => {
  const closedPort = await allocateClosedPort();
  const fakeUpstreamPort = await allocateClosedPort();
  const gw = new LocalLoopbackProxyGateway({
    resolveRoute: () => ({
      route: "direct",
      decisionSource: "global_direct",
      reason: "test-direct",
    }),
    getUpstreamProxyUrl: () => `http://127.0.0.1:${fakeUpstreamPort}`,
  });

  const snap = await gw.start();
  assert.equal(snap.running, true);
  assert.ok(snap.port && snap.port > 0);
  const gwPort = snap.port;

  try {
    // 1. HTTP 转发到已关闭端口 → 502 Bad Gateway
    const httpRes = await new Promise<{ statusCode: number; body: string }>((resolveReq, rejectReq) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: gwPort,
          method: "GET",
          path: `http://127.0.0.1:${closedPort}/unreachable`,
          headers: { host: `127.0.0.1:${closedPort}` },
        },
        (res) => {
          let data = "";
          res.on("data", (c) => (data += String(c)));
          res.on("end", () => resolveReq({ statusCode: res.statusCode ?? 0, body: data }));
        },
      );
      req.on("error", rejectReq);
      req.end();
    });
    assert.equal(httpRes.statusCode, 502, `expected 502 for closed port, got ${httpRes.statusCode}: ${httpRes.body}`);

    // 2. CONNECT 到已关闭端口 → 502 Bad Gateway
    const connectClosed = await sendRawToProxy(
      gwPort,
      `CONNECT 127.0.0.1:${closedPort} HTTP/1.1\r\nHost: 127.0.0.1:${closedPort}\r\n\r\n`,
    );
    assert.match(connectClosed, /^HTTP\/1\.1 502 Bad Gateway/);

    // 3. 非法 CONNECT 目标端口/语法 → 400 Bad Request
    const badPort = await sendRawToProxy(
      gwPort,
      "CONNECT example.com:99999 HTTP/1.1\r\nHost: example.com:99999\r\n\r\n",
    );
    assert.match(badPort, /^HTTP\/1\.1 400 Bad Request/);

    const badIpv6 = await sendRawToProxy(
      gwPort,
      "CONNECT [::1 HTTP/1.1\r\nHost: [::1\r\n\r\n",
    );
    assert.match(badIpv6, /^HTTP\/1\.1 400 Bad Request/);

    // 4. 访问网关自身端口（防环路） → 403 Forbidden + loop-blocked
    const selfLoop = await sendRawToProxy(
      gwPort,
      `CONNECT 127.0.0.1:${gwPort} HTTP/1.1\r\nHost: 127.0.0.1:${gwPort}\r\n\r\n`,
    );
    assert.match(selfLoop, /^HTTP\/1\.1 403 Forbidden/);
    assert.match(selfLoop, /X-Calcite-Proxy: loop-blocked/i);

    // 5. 访问上游代理自身端口（防环路） → 403 Forbidden
    const upstreamLoop = await sendRawToProxy(
      gwPort,
      `CONNECT 127.0.0.1:${fakeUpstreamPort} HTTP/1.1\r\nHost: 127.0.0.1:${fakeUpstreamPort}\r\n\r\n`,
    );
    assert.match(upstreamLoop, /^HTTP\/1\.1 403 Forbidden/);
  } finally {
    await gw.close();
  }
});

test("LocalLoopbackProxyGateway: CONNECT 隧道中客户端提前断开时安全回收上游连接且不崩溃", async () => {
  let upstreamClosed = false;
  let upstreamClosedResolve!: () => void;
  const upstreamClosedPromise = new Promise<void>((r) => {
    upstreamClosedResolve = r;
  });

  const echoServer = net.createServer((socket) => {
    socket.on("close", () => {
      upstreamClosed = true;
      upstreamClosedResolve();
    });
    socket.on("error", () => {
      /* ignore reset */
    });
    socket.pipe(socket);
  });
  await new Promise<void>((r) => echoServer.listen(0, "127.0.0.1", () => r()));
  const echoPort = (echoServer.address() as net.AddressInfo).port;

  const gw = new LocalLoopbackProxyGateway({
    resolveRoute: () => ({
      route: "direct",
      decisionSource: "global_direct",
      reason: "test-direct",
    }),
  });
  const snap = await gw.start();
  const gwPort = snap.port!;

  try {
    // 建立 CONNECT 隧道并验证连通，然后立刻强行 destroy 客户端 socket
    await new Promise<void>((resolveTest, rejectTest) => {
      const client = net.connect({ host: "127.0.0.1", port: gwPort });
      let established = false;
      client.on("connect", () => {
        client.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
      });
      client.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        if (!established && text.includes("200 Connection Established")) {
          established = true;
          client.write("ping");
          return;
        }
        if (established && text.includes("ping")) {
          client.destroy();
          resolveTest();
        }
      });
      client.on("error", rejectTest);
    });

    // 上游回显端连接必须在短时间内随之关闭
    await Promise.race([
      upstreamClosedPromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("upstream socket did not close after client disconnect")), 2000)),
    ]);
    assert.equal(upstreamClosed, true);

    // 网关依然健康，可继续处理下一个请求
    const probe = await sendRawToProxy(
      gwPort,
      "CONNECT example.com:99999 HTTP/1.1\r\nHost: example.com:99999\r\n\r\n",
    );
    assert.match(probe, /^HTTP\/1\.1 400 Bad Request/);
  } finally {
    await gw.close();
    await new Promise<void>((r) => echoServer.close(() => r()));
  }
});

test("代理凭证与订阅 URL 脱敏 + sanitizeProxyUrl 校验 + 子进程/Electron 环境辅助函数", () => {
  const masked = maskProxyUrl("http://alice:super-secret-pass@proxy.example.com:7890");
  assert.ok(masked);
  assert.ok(!masked.includes("alice"), "用户名不得明文暴露");
  assert.ok(!masked.includes("super-secret-pass"), "密码不得明文暴露");
  assert.ok(masked.includes("proxy.example.com:7890"));

  const maskedSub = maskSubscriptionUrl(
    "https://sub.example.com/api/v1/subscribe/extremely-long-secret-path-segment?token=secret123&flag=1",
  );
  assert.ok(!maskedSub.includes("secret123"), "查询参数中的 token 不得明文暴露");
  assert.ok(maskedSub.endsWith("?***"));

  assert.throws(() => sanitizeProxyUrl(""), /不能为空/);
  assert.throws(() => sanitizeProxyUrl("http://127.0.0.1:7890\r\nX-Inject: 1"), /控制字符/);
  assert.throws(() => sanitizeProxyUrl("ftp://proxy.local:21"), /不支持的代理协议/);
  assert.equal(sanitizeProxyUrl("127.0.0.1:7890/"), "http://127.0.0.1:7890");

  const env = buildSubprocessProxyEnv("http://127.0.0.1:55123", ["internal.corp"]);
  assert.equal(env.HTTP_PROXY, "http://127.0.0.1:55123");
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:55123");
  assert.equal(env.NODE_USE_ENV_PROXY, "1");
  assert.ok(env.NO_PROXY!.includes("127.0.0.1") && env.NO_PROXY!.includes("internal.corp"));

  const bypass = buildElectronBypassRules(["corp.local"]);
  assert.ok(bypass.includes("<local>") && bypass.includes("127.0.0.1") && bypass.includes("corp.local"));
});

test("SubscriptionTunnel 解析器与配置安全不变量: Clash YAML / URI 列表 / Base64 / 非法输入", () => {
  // 1. Clash YAML 解析（块式 + 行内，且嵌套 reality-opts 不覆盖顶层字段）
  const clashYaml = [
    "port: 7890",
    "proxies:",
    "  - name: JP-Reality",
    "    type: vless",
    "    server: jp.example.com",
    "    port: 443",
    "    uuid: 11111111-2222-3333-4444-555555555555",
    "    reality-opts:",
    "      public-key: pubkey123",
    "      short-id: abcd",
    '  - { name: "SG-Inline", type: trojan, server: sg.example.com, port: 8443, password: secret }',
    "proxy-groups:",
    "  - name: AUTO",
  ].join("\n");

  const parsedClash = parseClashYamlProxies(clashYaml);
  assert.ok(parsedClash);
  assert.equal(parsedClash.format, "clash_yaml");
  assert.equal(parsedClash.nodes.length, 2);
  assert.deepEqual(parsedClash.nodes[0], { name: "JP-Reality", type: "vless", server: "jp.example.com", port: 443 });
  assert.deepEqual(parsedClash.nodes[1], { name: "SG-Inline", type: "trojan", server: "sg.example.com", port: 8443 });
  assert.ok(parsedClash.rawProxiesYaml.includes("public-key: pubkey123"), "原始 reality 字段必须无损保留");

  // 2. 多协议 URI 单行解析（vmess / vless / trojan / ss / hy2 + 非法行）
  const vmessJson = Buffer.from(
    JSON.stringify({ add: "vm.example.com", port: 443, id: "uuid-vm", ps: "VM-Node", net: "ws", tls: "tls", path: "/ws" }),
    "utf8",
  ).toString("base64");
  const vm = parseProxyUri(`vmess://${vmessJson}`);
  assert.equal(vm?.type, "vmess");
  assert.equal(vm?.name, "VM-Node");
  assert.equal(vm?.network, "ws");

  const vl = parseProxyUri("vless://uuid-vl@vl.example.com:443?security=reality&sni=cdn.example.com&pbk=PUB#VL-Node");
  assert.equal(vl?.type, "vless");
  assert.equal(vl?.tls, true);
  assert.deepEqual(vl?.["reality-opts"], { "public-key": "PUB" });

  const tr = parseProxyUri("trojan://pw123@tr.example.com:443?sni=tr.example.com#TR-Node");
  assert.equal(tr?.type, "trojan");
  assert.equal(tr?.password, "pw123");

  const ssUserInfo = Buffer.from("aes-256-gcm:ss-pass", "utf8").toString("base64");
  const ss = parseProxyUri(`ss://${ssUserInfo}@ss.example.com:8388#SS-Node`);
  assert.equal(ss?.type, "ss");
  assert.equal(ss?.cipher, "aes-256-gcm");

  const hy2 = parseProxyUri("hy2://hy2pass@hy.example.com:443?sni=hy.example.com&insecure=1#HY2-Node");
  assert.equal(hy2?.type, "hysteria2");
  assert.equal(hy2?.["skip-cert-verify"], true);

  assert.equal(parseProxyUri("# comment"), null);
  assert.equal(parseProxyUri("vmess://not-valid-base64-json!!!"), null);
  assert.equal(parseProxyUri("http://not-a-proxy-uri"), null);

  // 3. Base64 URI 订阅列表 + 重名节点自动去重
  const uriPlain = [
    "trojan://p1@a.example.com:443#SameName",
    "trojan://p2@b.example.com:443#SameName",
  ].join("\n");
  const uriB64 = Buffer.from(uriPlain, "utf8").toString("base64");
  const parsedList = parseUriListSubscription(uriB64);
  assert.ok(parsedList);
  assert.equal(parsedList.format, "uri_list");
  assert.deepEqual(
    parsedList.nodes.map((n) => n.name),
    ["SameName", "SameName #2"],
  );

  // 4. 垃圾载荷抛明确错误
  assert.throws(() => parseSubscriptionPayload("<html>not a subscription</html>"), /未识别到有效订阅节点/);

  // 5. 生成的 mihomo 配置必须坚守应用级隔离底线（127.0.0.1 / 无 LAN / 无 TUN / 无 Fake-IP）
  const cfg = buildMihomoRuntimeConfig({
    mixedPort: 17890,
    controllerPort: 19090,
    controllerSecret: "sec-123",
    rawProxiesYaml: parsedClash.rawProxiesYaml,
    nodeNames: parsedClash.nodes.map((n) => n.name),
  });
  assert.ok(cfg.includes("bind-address: 127.0.0.1"));
  assert.ok(cfg.includes("allow-lan: false"));
  assert.ok(cfg.includes("tun:\n  enable: false"));
  assert.ok(cfg.includes("enhanced-mode: normal"));
  assert.ok(cfg.includes("external-controller: 127.0.0.1:19090"));
});

test("SubscriptionTunnelManager: 损坏 subscriptions.json 容错、缺失核心导入报错与刷新失败保留旧节点快照", async () => {
  const agentDir = makeTempDir("calcite-tunnel-fault-");
  try {
    // 1. 预写入损坏的 subscriptions.json，构造函数应安全回退空态而不崩溃
    const proxyDir = join(agentDir, "proxy");
    mkdirSync(proxyDir, { recursive: true });
    writeFileSync(join(proxyDir, "subscriptions.json"), '{"schemaVersion":1,"subscriptions":[{broken', "utf8");

    let fetchShouldFail = false;
    const mgr = new SubscriptionTunnelManager({
      agentDir,
      fetchSubscription: async () => {
        if (fetchShouldFail) throw new Error("upstream network reset");
        return "trojan://pass@node1.example.com:443#Node-One\n";
      },
    });

    // 2. 导入不存在的核心文件必须报错
    await assert.rejects(
      () => mgr.importCore({ sourcePath: join(agentDir, "missing-mihomo.exe") }),
      /找不到指定的代理核心文件/,
    );

    // 3. 非 http/https 订阅 URL 必须拒绝
    await assert.rejects(
      () => mgr.upsertSubscription({ url: "ftp://bad.example.com/sub" }),
      /http:\/\/ 或 https:\/\//,
    );

    // 4. 首次订阅成功加载 1 个节点
    const st1 = await mgr.upsertSubscription({
      id: "sub_main",
      name: "主订阅",
      url: "https://sub.example.com/feed?token=secret999",
    });
    assert.equal(st1.subscriptions.length, 1);
    assert.equal(st1.subscriptions[0]!.nodeCount, 1);
    assert.ok(!st1.subscriptions[0]!.urlMasked.includes("secret999"), "对外状态必须脱敏订阅 URL");

    // 5. 后续刷新失败时，保留上一份可用节点快照并记录 lastError
    fetchShouldFail = true;
    const st2 = await mgr.refreshSubscription("sub_main");
    assert.equal(st2.subscriptions[0]!.nodeCount, 1, "刷新失败不得清空已缓存节点");
    assert.match(st2.subscriptions[0]!.lastError ?? "", /upstream network reset/);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});
