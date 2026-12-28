import { test } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import * as net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildElectronBypassRules,
  buildMihomoRuntimeConfig,
  buildScriptEnv,
  buildSubprocessProxyEnv,
  CalciteNetworkProxyRouter,
  detectHostTun,
  isTunInterfaceCandidate,
  LocalLoopbackProxyGateway,
  maskSubscriptionUrl,
  parseClashYamlProxies,
  parseSubscriptionPayload,
  parseUriListSubscription,
} from "@calcite/node-agent";

function mkTempDir(): string {
  return mkdtempSync(join(tmpdir(), "calcite-app-proxy-"));
}

test("1. Host TUN 冲突探测：准确识别 v2rayN/Wintun/sing-tun/Fake-IP，排除 macOS link-local utun 与普通网卡", () => {
  const fakeIfaces = {
    "Wi-Fi": [
      { address: "192.168.1.55", netmask: "255.255.255.0", family: "IPv4" as const, mac: "00:11:22:33:44:55", internal: false, cidr: "192.168.1.55/24" },
    ],
    "utun0": [
      { address: "fe80::1", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6" as const, mac: "00:00:00:00:00:00", internal: false, cidr: "fe80::1/64", scopeid: 1 },
    ],
    "vEthernet (WSL (Hyper-V firewall))": [
      { address: "172.18.80.1", netmask: "255.255.240.0", family: "IPv4" as const, mac: "00:15:5d:aa:bb:cc", internal: false, cidr: "172.18.80.1/20" },
    ],
    "sing-tun": [
      { address: "172.19.0.1", netmask: "255.255.255.252", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: false, cidr: "172.19.0.1/30" },
    ],
  };

  assert.equal(isTunInterfaceCandidate("Wi-Fi", fakeIfaces["Wi-Fi"]).matched, false);
  assert.equal(isTunInterfaceCandidate("utun0", fakeIfaces["utun0"]).matched, false);
  assert.equal(isTunInterfaceCandidate("vEthernet (WSL (Hyper-V firewall))", fakeIfaces["vEthernet (WSL (Hyper-V firewall))"]).matched, false);
  assert.equal(isTunInterfaceCandidate("sing-tun", fakeIfaces["sing-tun"]).matched, true);

  const snap = detectHostTun({ interfaces: fakeIfaces, now: () => 123456 });
  assert.equal(snap.active, true);
  assert.deepEqual(snap.interfaces, ["sing-tun"]);
  assert.equal(snap.detectedAt, 123456);

  const cleanSnap = detectHostTun({
    interfaces: { "Wi-Fi": fakeIfaces["Wi-Fi"], utun0: fakeIfaces["utun0"] },
  });
  assert.equal(cleanSnap.active, false);
  assert.deepEqual(cleanSnap.interfaces, []);
});

test("2. 订阅解析（Clash YAML 原样保留 + Base64 URI 列表）与锁定配置生成", () => {
  const clashYaml = `
port: 7890
allow-lan: true
tun:
  enable: true
proxies:
  - {name: "HK-01 Reality", type: vless, server: hk.example.com, port: 443, uuid: "1111", reality-opts: {public-key: "abc"}}
  - name: "JP-02 Hy2"
    type: hysteria2
    server: jp.example.com
    port: 8443
    password: "secret"
proxy-groups:
  - name: Proxy
    type: select
`;
  const parsedClash = parseClashYamlProxies(clashYaml);
  assert.ok(parsedClash);
  assert.equal(parsedClash.format, "clash_yaml");
  assert.equal(parsedClash.nodes.length, 2);
  assert.equal(parsedClash.nodes[0]?.name, "HK-01 Reality");
  assert.equal(parsedClash.nodes[0]?.type, "vless");
  assert.equal(parsedClash.nodes[1]?.name, "JP-02 Hy2");
  assert.equal(parsedClash.nodes[1]?.port, 8443);
  assert.match(parsedClash.rawProxiesYaml, /reality-opts/);

  const uriLines = [
    "vless://uuid-1@vless.example.com:443?security=reality&sni=www.apple.com&pbk=pub123&sid=aa#US%20Reality",
    "trojan://pass123@trojan.example.com:443?sni=trojan.example.com#SG%20Trojan",
    `vmess://${Buffer.from(JSON.stringify({ ps: "JP VMess", add: "vmess.example.com", port: 443, id: "uid-2", aid: 0, net: "ws", path: "/ws", tls: "tls" })).toString("base64")}`,
    `ss://${Buffer.from("aes-256-gcm:mypwd").toString("base64")}@ss.example.com:8388#TW%20SS`,
    "hy2://hy2pass@hy2.example.com:443?sni=hy2.example.com#KR%20Hy2",
  ].join("\n");
  const b64 = Buffer.from(uriLines, "utf8").toString("base64");
  const parsedUri = parseUriListSubscription(b64);
  assert.ok(parsedUri);
  assert.equal(parsedUri.format, "uri_list");
  assert.equal(parsedUri.nodes.length, 5);
  assert.deepEqual(
    parsedUri.nodes.map((n) => n.type),
    ["vless", "trojan", "vmess", "ss", "hysteria2"],
  );

  // 自动识别统一入口
  assert.equal(parseSubscriptionPayload(clashYaml).format, "clash_yaml");
  assert.equal(parseSubscriptionPayload(b64).format, "uri_list");

  // 锁定配置严格仅监听 127.0.0.1、禁 TUN、禁 Fake-IP、独立公共 DNS
  const cfg = buildMihomoRuntimeConfig({
    mixedPort: 41001,
    controllerPort: 41002,
    controllerSecret: "rand-sec",
    rawProxiesYaml: parsedClash.rawProxiesYaml,
    nodeNames: parsedClash.nodes.map((n) => n.name),
  });
  assert.match(cfg, /bind-address:\s*127\.0\.0\.1/);
  assert.match(cfg, /allow-lan:\s*false/);
  assert.match(cfg, /tun:\n\s+enable:\s*false/);
  assert.match(cfg, /enhanced-mode:\s*normal/);
  assert.match(cfg, /223\.5\.5\.5/);
  assert.match(cfg, /MATCH,CALCITE/);

  assert.equal(maskSubscriptionUrl("https://sub.example.com/api/v1/client/subscribe?token=secret123"), "https://sub.example.com/api/v1/client/subscribe?***");
});

test("3. LocalLoopbackProxyGateway：HTTP 转发、HTTPS CONNECT 隧道与防自环拦截", async () => {
  // 目标测试 HTTP 服务
  const targetSrv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`ok:${req.url}`);
  });
  await new Promise<void>((r) => targetSrv.listen(0, "127.0.0.1", r));
  const targetPort = (targetSrv.address() as net.AddressInfo).port;

  // 模拟上游代理服务
  let upstreamHits = 0;
  const upstreamProxy = http.createServer((req, res) => {
    upstreamHits += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`via-upstream:${req.url}`);
  });
  await new Promise<void>((r) => upstreamProxy.listen(0, "127.0.0.1", r));
  const upstreamPort = (upstreamProxy.address() as net.AddressInfo).port;

  let routeMode: "direct" | "proxy" = "direct";
  const gateway = new LocalLoopbackProxyGateway({
    resolveRoute: () =>
      routeMode === "proxy"
        ? { route: "proxy", proxyUrl: `http://127.0.0.1:${upstreamPort}`, decisionSource: "global_proxy", reason: "test" }
        : { route: "direct", decisionSource: "global_direct", reason: "test" },
    getUpstreamProxyUrl: () => `http://127.0.0.1:${upstreamPort}`,
  });

  try {
    const snap = await gateway.start();
    assert.equal(snap.running, true);
    assert.ok(snap.port && snap.url === `http://127.0.0.1:${snap.port}`);

    // 1. 直连 HTTP 转发
    const directRes = await new Promise<{ status: number; body: string }>((resolveRes, rejectRes) => {
      const req = http.request(
        { host: "127.0.0.1", port: snap.port, method: "GET", path: `http://127.0.0.1:${targetPort}/hello` },
        (res) => {
          let body = "";
          res.on("data", (c) => { body += c.toString(); });
          res.on("end", () => resolveRes({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on("error", rejectRes);
      req.end();
    });
    assert.equal(directRes.status, 200);
    assert.equal(directRes.body, "ok:/hello");

    // 2. 热切换上游代理（不重启网关）
    routeMode = "proxy";
    const proxiedRes = await new Promise<{ status: number; body: string }>((resolveRes, rejectRes) => {
      const req = http.request(
        { host: "127.0.0.1", port: snap.port, method: "GET", path: "http://example.org/test" },
        (res) => {
          let body = "";
          res.on("data", (c) => { body += c.toString(); });
          res.on("end", () => resolveRes({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on("error", rejectRes);
      req.end();
    });
    assert.equal(proxiedRes.status, 200);
    assert.equal(proxiedRes.body, "via-upstream:http://example.org/test");
    assert.equal(upstreamHits, 1);

    // 3. 防自环拦截（访问网关自身端口应返回 403，含 127.0.0.0/8 与 ::ffff:127.0.0.1 变体）
    for (const loopHost of ["127.0.0.1", "127.0.0.2", "[::ffff:127.0.0.1]"]) {
      const loopRes = await new Promise<{ status: number; header?: string }>((resolveRes, rejectRes) => {
        const req = http.request(
          { host: "127.0.0.1", port: snap.port, method: "GET", path: `http://${loopHost}:${snap.port}/loop` },
          (res) => {
            res.resume();
            resolveRes({ status: res.statusCode ?? 0, header: String(res.headers["x-calcite-proxy"] ?? "") });
          },
        );
        req.on("error", rejectRes);
        req.end();
      });
      assert.equal(loopRes.status, 403, `${loopHost}:${snap.port} 必须触发防自环 403`);
      assert.equal(loopRes.header, "loop-blocked");
    }

    // 4. CONNECT 透明隧道测试（直连目标端口）
    routeMode = "direct";
    const connectOk = await new Promise<string>((resolveConn, rejectConn) => {
      const req = http.request({
        host: "127.0.0.1",
        port: snap.port,
        method: "CONNECT",
        path: `127.0.0.1:${targetPort}`,
      });
      req.once("connect", (res, socket) => {
        assert.equal(res.statusCode, 200);
        socket.write("GET /via-connect HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        let data = "";
        socket.on("data", (c) => { data += c.toString(); });
        socket.on("end", () => resolveConn(data));
      });
      req.once("error", rejectConn);
      req.end();
    });
    assert.match(connectOk, /ok:\/via-connect/);

    // 环境变量与 Electron 绕过规则构建
    const env = buildSubprocessProxyEnv(snap.url!, ["corp.internal"]);
    assert.equal(env.HTTP_PROXY, snap.url);
    assert.equal(env.https_proxy, snap.url);
    assert.equal(env.NODE_USE_ENV_PROXY, "1");
    assert.match(env.NO_PROXY, /127\.0\.0\.1/);
    assert.match(env.NO_PROXY, /corp\.internal/);
    assert.match(buildElectronBypassRules(["corp.internal"]), /<local>.*corp\.internal/);
  } finally {
    await gateway.close();
    await new Promise<void>((r) => targetSrv.close(() => r()));
    await new Promise<void>((r) => upstreamProxy.close(() => r()));
  }
});

test("4. CalciteNetworkProxyRouter：TUN 自动退让 + 作用域开关隔离（终端 / 浏览器 / 脚本）", async () => {
  const dir = mkTempDir();
  let tunActive = true;
  const router = new CalciteNetworkProxyRouter({
    agentDir: dir,
    installGlobalFetch: true,
    systemProxyDetector: async () => ({
      enabled: true,
      proxyUrl: "http://127.0.0.1:10809",
      bypassList: [],
      source: "windows_registry",
      detectedAt: Date.now(),
    }),
    tunDetector: () => ({
      active: tunActive,
      interfaces: tunActive ? ["sing-tun"] : [],
      detectedAt: Date.now(),
      ...(tunActive ? { detail: "sing-tun (172.19.0.1)" } : {}),
    }),
  });

  try {
    const gwSnap = await router.startLocalGateway();
    assert.equal(gwSnap.running, true);

    // 内置模式遇到活跃本机 TUN：默认自动退让，绝不双层套娃
    router.updateConfig({ mode: "builtin", autoYieldOnTun: true });
    assert.equal(router.isYieldedByTun(), true);
    const d1 = router.resolveRoute("https://api.openai.com/v1/chat/completions", { providerId: "openai" });
    assert.equal(d1.route, "direct");
    assert.equal(d1.decisionSource, "tun_yield_direct");

    // 作用域开关：开启时终端/脚本/浏览器均拿到本地回环网关
    router.updateConfig({ mode: "smart", scopes: { models: true, browser: true, terminal: true, scripts: true } });
    const termEnvOn = router.getSubprocessProxyEnv("terminal");
    assert.equal(termEnvOn.HTTP_PROXY, gwSnap.url);
    assert.equal(router.getBrowserProxyConfig().mode, "gateway");
    assert.equal(router.getBrowserProxyConfig().proxyRules, gwSnap.url);

    // buildScriptEnv 自动继承 scripts 作用域的本地网关
    const scriptEnvOn = buildScriptEnv(undefined, process.env);
    assert.equal(scriptEnvOn.HTTPS_PROXY, gwSnap.url);

    // 单独关闭 terminal 与 browser 作用域
    router.updateConfig({ scopes: { terminal: false, browser: false, scripts: false } });
    assert.deepEqual(router.getSubprocessProxyEnv("terminal"), {});
    assert.equal(router.getBrowserProxyConfig().mode, "system");
    const scriptEnvOff = buildScriptEnv(undefined, {});
    assert.equal(scriptEnvOff.HTTPS_PROXY, undefined);

    // 不开代理（direct）模式：浏览器切为 direct，终端不注入
    router.updateConfig({ mode: "direct", scopes: { models: true, browser: true, terminal: true, scripts: true } });
    assert.deepEqual(router.getSubprocessProxyEnv("terminal"), {});
    assert.equal(router.getBrowserProxyConfig().mode, "direct");

    // TUN 关闭后退让解除
    tunActive = false;
    await router.refreshSystemProxy(true);
    router.updateConfig({ mode: "builtin" });
    assert.equal(router.isYieldedByTun(), false);
  } finally {
    router.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
