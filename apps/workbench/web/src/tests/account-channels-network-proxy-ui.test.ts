/**
 * 账号订阅渠道（ChatGPT / Gemini / Claude）与网络代理智能分流前端单测与规范门禁。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DemoDaemon } from "../api/demo-daemon.ts";
import { readModelsAndProxyUnitSources, readWorkbenchPagesSources } from "./support/read-sources.ts";
import type { AccountChannelInfo, NetworkProxyState, OAuthLoginSessionSnapshot } from "../types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "..");

test("DemoDaemon：账号订阅渠道与 OAuth 登录闭环 RPC", async () => {
  const demo = new DemoDaemon();
  const channels = await demo.rpc<AccountChannelInfo[]>("model.list_account_channels", {});
  assert.deepEqual(channels.map((c) => c.id), ["chatgpt", "gemini", "claude"]);

  const started = await demo.rpc<OAuthLoginSessionSnapshot>("model.oauth_start", {
    providerId: "openai-codex",
    method: "browser",
  });
  assert.equal(started.status, "waiting_auth");
  assert.ok(started.authUrl);

  const submitted = await demo.rpc<OAuthLoginSessionSnapshot>("model.oauth_submit", {
    sessionId: started.sessionId,
    value: "demo-code#state",
  });
  assert.equal(submitted.status, "succeeded");

  const updated = await demo.rpc<AccountChannelInfo[]>("model.list_account_channels", {});
  assert.equal(updated.find((c) => c.id === "chatgpt")?.configured, true);

  await demo.rpc("model.oauth_logout", { providerId: "openai-codex" });
  const afterLogout = await demo.rpc<AccountChannelInfo[]>("model.list_account_channels", {});
  assert.equal(afterLogout.find((c) => c.id === "chatgpt")?.accountHint, undefined);
});

test("DemoDaemon：跟随系统代理 / 手动规则 / 双路测速智能分流 RPC", async () => {
  const demo = new DemoDaemon();
  const initial = await demo.rpc<NetworkProxyState>("model.network_get", {});
  assert.equal(initial.config.followSystemProxy, true);
  assert.equal(initial.config.mode, "smart");
  assert.equal(initial.systemProxy.enabled, true);

  const probed = await demo.rpc<{ results: unknown[]; state: NetworkProxyState }>("model.network_probe", {});
  assert.ok(probed.results.length > 0);
  assert.ok(probed.state.channels.some((c) => c.probe !== undefined));

  // 手动设置模型级规则与渠道级规则
  const afterRule = await demo.rpc<NetworkProxyState>("model.network_set", {
    rules: [
      { scope: "provider", target: "deepseek", route: "proxy", updatedAt: Date.now() },
      { scope: "model", target: "openrouter/claude-sonnet-4-6", route: "proxy", updatedAt: Date.now() },
    ],
  });
  assert.equal(afterRule.config.rules.length, 2);
  const ds = afterRule.channels.find((c) => c.providerId === "deepseek");
  if (ds) assert.equal(ds.effectiveRoute, "proxy");

  // 1+2 模式切换（builtin）、作用域开关、外置核心导入与订阅节点管理
  const withBuiltin = await demo.rpc<NetworkProxyState>("model.network_set", {
    mode: "builtin",
    scopes: { models: true, browser: true, terminal: true, scripts: false },
    autoYieldOnTun: true,
  });
  assert.equal(withBuiltin.config.mode, "builtin");
  assert.equal(withBuiltin.config.scopes?.scripts, false);
  assert.equal(withBuiltin.gateway?.running, true);

  const afterCore = await demo.rpc<NetworkProxyState>("model.network_core_import", {
    sourcePath: "D:\\v2rayN\\bin\\mihomo\\mihomo.exe",
  });
  assert.equal(afterCore.builtinTunnel?.core.installed, true);

  const afterSub = await demo.rpc<NetworkProxyState>("model.network_sub_upsert", {
    name: "测试订阅",
    url: "https://sub.example.com/clash?token=abc",
  });
  assert.equal(afterSub.builtinTunnel?.subscriptions.length, 1);
  assert.ok((afterSub.builtinTunnel?.nodes.length ?? 0) >= 2);

  const afterProbeNodes = await demo.rpc<NetworkProxyState>("model.network_node_probe", {});
  assert.ok(afterProbeNodes.builtinTunnel?.nodes.every((n) => typeof n.latencyMs === "number"));
});

test("组件工程规范检查（零原生 select、零硬编码纯白/纯黑、双语覆盖与接线完整）", () => {
  for (const rel of ["components/AccountChannelsSection.tsx", "components/NetworkProxyPanel.tsx"]) {
    const src = readFileSync(resolve(webSrc, rel), "utf8");
    assert.ok(!/<select[\s>]/i.test(src), `${rel} 严禁原生 <select>`);
    assert.ok(!/#ffffff\b|#fff\b|#000000\b|#000\b/i.test(src), `${rel} 严禁硬编码纯白/纯黑`);
  }
  const panelSrc = readModelsAndProxyUnitSources();
  assert.match(panelSrc, /SettingsSubnavLayout/);
  assert.match(panelSrc, /network-subpage-builtin/);
  assert.match(panelSrc, /network-subpage-models/);
  assert.match(panelSrc, /network-subpage-builtins/);
  assert.match(panelSrc, /network-subpage-custom/);
  assert.match(panelSrc, /network-proxy-tier-switcher/);
  assert.match(panelSrc, /network-scopes-card/);
  assert.match(panelSrc, /network-builtin-tunnel-section/);
  assert.match(panelSrc, /network-tun-banner/);
  const providerMenuSrc = readFileSync(resolve(webSrc, "components/ProviderMenu.tsx"), "utf8");
  assert.match(providerMenuSrc, /AccountChannelsSection/);
  assert.doesNotMatch(providerMenuSrc, /NetworkProxyPanel/, "模型设置 ProviderMenu 不应再重复挂载网络代理面板");
  const modelWorkspaceSrc = readFileSync(resolve(webSrc, "components/ModelSettingsWorkspace.tsx"), "utf8");
  assert.doesNotMatch(modelWorkspaceSrc, /NetworkProxyPanel/, "模型设置工作区不应再重复挂载网络代理面板（避免双入口）");
  const pagesSrc = readWorkbenchPagesSources();
  assert.match(pagesSrc, /data-testid="settings-tab-network"/, "设置顶栏必须提供独立的「网络代理」页签入口");
  assert.match(pagesSrc, /<NetworkProxyPanel/);
  const sidebarSrc = readFileSync(resolve(webSrc, "components/LeftWorkspaceSidebar.tsx"), "utf8");
  assert.match(sidebarSrc, /data-testid="sidebar-network-proxy-btn"/, "左侧栏必须提供「网络代理与内置隧道」直达入口");
});
