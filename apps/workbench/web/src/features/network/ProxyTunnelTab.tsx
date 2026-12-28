/**
 * U07 · 网络代理「订阅隧道节点」与「内置功能件作用域」模块（自 NetworkProxyPanel.tsx 拆出）。
 */
import type { NetworkProxyState, ProxyScopeConfig } from "../../types.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { proxyCardStyle, proxySubCardStyle, type TopProxyTier } from "./proxy-helpers.ts";

export interface ProxySubscriptionPanelProps {
  state: NetworkProxyState;
  saving: boolean;
  subNameDraft: string;
  onSubNameDraftChange: (next: string) => void;
  subUrlDraft: string;
  onSubUrlDraftChange: (next: string) => void;
  probingNodes: boolean;
  onAddSubscription: () => Promise<void>;
  onRefreshSubscription: (id?: string) => Promise<void>;
  onRemoveSubscription: (id: string) => Promise<void>;
  onSelectTunnelNode: (input: { nodeName?: string; selectionMode?: "manual" | "auto_fastest" }) => Promise<void>;
  onProbeTunnelNodes: () => Promise<void>;
  locale: LocaleId;
}

export function buildProxySubscriptionCard(props: ProxySubscriptionPanelProps) {
  const { state, saving, locale } = props;
  const builtin = state.builtinTunnel;
  if (!builtin) return null;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  return (
    <section style={proxyCardStyle}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("订阅源与节点选择", "Subscriptions & Nodes")}</span>
      <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
        <input
          type="text"
          className="input"
          data-testid="builtin-sub-name-input"
          value={props.subNameDraft}
          onChange={(e) => props.onSubNameDraftChange(e.target.value)}
          placeholder={L("备注名（可选）", "Label (optional)")}
          style={{ width: 110 }}
        />
        <input
          type="text"
          className="input"
          data-testid="builtin-sub-url-input"
          value={props.subUrlDraft}
          onChange={(e) => props.onSubUrlDraftChange(e.target.value)}
          placeholder={L("粘贴订阅链接 https://…", "Paste subscription URL https://…")}
          style={{ flex: 1, minWidth: 140 }}
        />
        <button
          type="button"
          className="btn tiny primary"
          data-testid="builtin-sub-add-btn"
          disabled={saving || !props.subUrlDraft.trim()}
          onClick={() => void props.onAddSubscription()}
        >
          <UiIcon name="plus" size={10} /> {L("添加", "Add")}
        </button>
      </div>

      {builtin.subscriptions.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {builtin.subscriptions.map((sub) => (
            <div
              key={sub.id}
              data-testid={`builtin-sub-row-${sub.id}`}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                flexWrap: "wrap",
                padding: "5px 7px",
                borderRadius: 6,
                border: "1px solid var(--border)",
                background: "var(--surface-2)",
                fontSize: 10,
              }}
            >
              <b>{sub.name}</b>
              <span className="mono subtle" style={{ fontSize: 8.5 }}>{sub.urlMasked}</span>
              <span className="tag" style={{ fontSize: 8.5 }}>{L(`${sub.nodeCount} 节点`, `${sub.nodeCount} nodes`)}</span>
              {sub.lastError && <span style={{ fontSize: 9, color: "var(--red)" }}>{sub.lastError}</span>}
              <div style={{ marginLeft: "auto", display: "flex", gap: 4 }}>
                <button type="button" className="btn tiny" disabled={saving} onClick={() => void props.onRefreshSubscription(sub.id)}>
                  <UiIcon name="refresh" size={9} /> {L("更新", "Refresh")}
                </button>
                <button type="button" className="btn tiny ghost" disabled={saving} onClick={() => void props.onRemoveSubscription(sub.id)}>
                  <UiIcon name="trash" size={9} />
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="hint" style={{ margin: 0, fontSize: 9.5 }}>
          {L("支持 Clash YAML 订阅与 Base64/明文节点链接（vless / vmess / trojan / ss / hysteria2）。", "Supports Clash YAML and Base64/plain URI subscriptions.")}
        </div>
      )}

      {builtin.nodes.length > 0 && (
        <div style={{ borderTop: "1px dashed var(--line)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <b style={{ fontSize: 10.5 }}>{L(`节点（${builtin.nodes.length}）`, `Nodes (${builtin.nodes.length})`)}</b>
            <CalciteSelect
              testId="builtin-node-selection-mode"
              value={builtin.selectionMode}
              ariaLabel={L("节点选择模式", "Node selection mode")}
              options={[
                { value: "manual", label: L("手动指定", "Manual") },
                { value: "auto_fastest", label: L("自动最快", "Auto Fastest") },
              ]}
              onValueChange={(v) => void props.onSelectTunnelNode({ selectionMode: v as "manual" | "auto_fastest" })}
              style={{ width: 108 }}
            />
            <button
              type="button"
              className="btn tiny"
              data-testid="builtin-node-probe-btn"
              disabled={props.probingNodes || saving}
              onClick={() => void props.onProbeTunnelNodes()}
              style={{ marginLeft: "auto" }}
            >
              <UiIcon name="gauge" size={10} /> {props.probingNodes ? L("测速中…", "Testing…") : L("测延迟", "Test")}
            </button>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))", gap: 5, maxHeight: 200, overflowY: "auto" }}>
            {builtin.nodes.map((node) => {
              const selected = builtin.activeNodeName === node.name;
              return (
                <button
                  key={`${node.subscriptionId}:${node.name}`}
                  type="button"
                  data-testid={`builtin-node-item-${node.name}`}
                  disabled={saving}
                  onClick={() => void props.onSelectTunnelNode({ nodeName: node.name, selectionMode: "manual" })}
                  style={{
                    textAlign: "left",
                    padding: "5px 7px",
                    borderRadius: 6,
                    cursor: "pointer",
                    border: selected ? "1.5px solid var(--accent)" : "1px solid var(--border)",
                    background: selected ? "color-mix(in srgb, var(--accent) 10%, var(--surface-2))" : "var(--surface-2)",
                    color: "var(--text-1)",
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    minWidth: 0,
                  }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 10, fontWeight: selected ? 700 : 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {node.name}
                    </div>
                    <div className="mono subtle" style={{ fontSize: 8.5 }}>{node.type}</div>
                  </div>
                  <span
                    className={`tag mono ${node.reachable === false ? "red" : typeof node.latencyMs === "number" ? "green" : ""}`}
                    style={{ fontSize: 8.5, flex: "none" }}
                  >
                    {node.reachable === false ? L("超时", "Fail") : typeof node.latencyMs === "number" ? `${node.latencyMs}ms` : "—"}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}

export interface ProxyBuiltinsTabProps {
  state: NetworkProxyState;
  scopes: ProxyScopeConfig;
  topTier: TopProxyTier;
  enabledBuiltinCount: number;
  saving: boolean;
  onSetScopeFlag: (key: keyof ProxyScopeConfig, checked: boolean) => void;
  onUpdateConfig: (patch: Record<string, unknown>, toast?: string) => Promise<void>;
  locale: LocaleId;
}

export function buildProxyBuiltinsParts(props: ProxyBuiltinsTabProps) {
  const { state, scopes, topTier, saving, locale } = props;
  const tun = state.tun;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const main = (
    <section data-testid="network-subpage-builtins" style={proxyCardStyle}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <UiIcon name="layers" size={14} />
        <span className="eyebrow" style={{ margin: 0 }}>{L("内置功能件代理配置", "Built-in Modules Proxy Scope")}</span>
        <span className="tag" style={{ fontSize: 8.5, marginLeft: "auto" }}>
          {topTier === "off"
            ? L("总模式为「不开代理」，以下功能件当前全部直连", "Global mode is Off — all modules direct")
            : L(`已启用 ${props.enabledBuiltinCount} / 3 项内置功能件代理`, `${props.enabledBuiltinCount} / 3 Built-in Modules Proxied`)}
        </span>
      </div>

      <div data-testid="network-scopes-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={proxySubCardStyle}>
          <label className="check-row" style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 11 }}>
            <input type="checkbox" data-testid="proxy-scope-browser" checked={scopes.browser} disabled={saving || topTier === "off"} onChange={(e) => props.onSetScopeFlag("browser", e.target.checked)} />
            <UiIcon name="globe" size={13} />
            <b>{L("内置实时浏览器（WebView 独立分区）", "Built-in Browser (Isolated WebView Partition)")}</b>
            <span className={`tag ${topTier !== "off" && scopes.browser ? "green" : ""}`} style={{ marginLeft: "auto", fontSize: 8.5 }}>
              {topTier !== "off" && scopes.browser ? L("走回环网关", "Via Gateway") : L("未代理", "Off")}
            </span>
          </label>
          <div className="hint" style={{ margin: 0, fontSize: 9.5, paddingLeft: 22 }}>
            {L("仅对 Electron 独立分区 persist:calcite-browser 生效，切节点/改模式实时热生效，不影响主界面与宿主机 Chrome。", "Applies only to persist:calcite-browser partition with live hot-switching; host browsers stay untouched.")}
          </div>
        </div>

        <div style={proxySubCardStyle}>
          <label className="check-row" style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 11 }}>
            <input type="checkbox" data-testid="proxy-scope-terminal" checked={scopes.terminal} disabled={saving || topTier === "off"} onChange={(e) => props.onSetScopeFlag("terminal", e.target.checked)} />
            <UiIcon name="terminal" size={13} />
            <b>{L("内置工作区终端（PTY / exec）", "Built-in Workspace Terminal (PTY / exec)")}</b>
            <span className={`tag ${topTier !== "off" && scopes.terminal ? "green" : ""}`} style={{ marginLeft: "auto", fontSize: 8.5 }}>
              {topTier !== "off" && scopes.terminal ? L("走回环网关", "Via Gateway") : L("未代理", "Off")}
            </span>
          </label>
          <div className="hint" style={{ margin: 0, fontSize: 9.5, paddingLeft: 22 }}>
            {L("自动向新开或重启的终端注入大小写 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY 与 NODE_USE_ENV_PROXY=1，覆盖 pi、claude、git、curl、npm；切节点免重启终端。", "Injects HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY + NODE_USE_ENV_PROXY=1 for pi, claude, git, curl, npm.")}
          </div>
        </div>

        <div style={proxySubCardStyle}>
          <label className="check-row" style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 11 }}>
            <input type="checkbox" data-testid="proxy-scope-models-builtin" checked={scopes.models} disabled={saving || topTier === "off"} onChange={(e) => props.onSetScopeFlag("models", e.target.checked)} />
            <UiIcon name="cpu" size={13} />
            <b>{L("模型调用、媒体生成与账号 OAuth", "Models, Media Generation & OAuth")}</b>
            <span className={`tag ${topTier !== "off" && scopes.models ? "green" : ""}`} style={{ marginLeft: "auto", fontSize: 8.5 }}>
              {topTier !== "off" && scopes.models ? L("智能分流", "Routed") : L("直连", "Direct")}
            </span>
          </label>
          <div className="hint" style={{ margin: 0, fontSize: 9.5, paddingLeft: 22 }}>
            {L("涵盖画布 AI 节点、侧边栏 AI 助手 / Copilot、绘图与视频生成、ChatGPT / Gemini / Claude 订阅登录与网页资源抓取。", "Covers workflow Agents, Copilot, image/video generation, subscription OAuth, and web source fetch.")}
          </div>
        </div>

        <div style={{ ...proxySubCardStyle, borderStyle: "dashed", opacity: 0.9 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 11 }}>
            <UiIcon name="shield" size={13} />
            <b>{L("外部桌面应用操控（CUA）与宿主机软件", "Desktop App Control (CUA) & Host Apps")}</b>
            <span className="tag" style={{ marginLeft: "auto", fontSize: 8.5 }}>{L("安全隔离 · 始终不代理", "Excluded · Always Untouched")}</span>
          </div>
          <div className="hint" style={{ margin: 0, fontSize: 9.5, paddingLeft: 20 }}>
            {L("方解石绝不修改操作系统代理、绝不创建系统级 TUN，也不会向 CUA 拉起的外部桌面软件注入代理环境变量。", "Calcite never alters OS proxy settings, never creates system TUNs, and never injects proxy env into CUA host apps.")}
          </div>
        </div>
      </div>
    </section>
  );

  const subTop = (
    <section style={proxyCardStyle}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("应用级本地回环网关", "App-Scoped Loopback Gateway")}</span>
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 99, background: state.gateway?.running ? "var(--green)" : "var(--gray-2)" }} />
        <b style={{ fontSize: 11 }}>{state.gateway?.running ? L("网关运行中", "Gateway Running") : L("网关未启动", "Gateway Stopped")}</b>
        {state.gateway?.url && <span className="tag mono" data-testid="network-gateway-badge" style={{ fontSize: 8.5, marginLeft: "auto" }}>{state.gateway.url}</span>}
      </div>
      <div className="hint" style={{ margin: 0, fontSize: 9.5, lineHeight: 1.5 }}>
        {L("仅绑定 127.0.0.1 动态空闲端口（防撞 7890/10808 端口），支持 HTTP 与 HTTPS CONNECT 透明四层转发与自环拦截。", "Binds 127.0.0.1 on an ephemeral port with HTTP/HTTPS CONNECT tunneling and anti-loop protection.")}
      </div>
    </section>
  );

  const subBottom = (
    <section style={proxyCardStyle}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("本机 TUN 冲突防护", "Host TUN Conflict Guard")}</span>
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 99, background: tun?.active ? "var(--amber)" : "var(--green)" }} />
        <b style={{ fontSize: 10.5 }}>
          {tun?.active ? L(`活跃 TUN：${tun.interfaces.join("、")}`, `Active TUN: ${tun.interfaces.join(", ")}`) : L("未检测到本机代理 TUN", "No Host Proxy TUN Detected")}
        </b>
      </div>
      <label className="check-row" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10 }}>
        <input
          type="checkbox"
          checked={state.config.autoYieldOnTun !== false}
          disabled={saving}
          onChange={(e) =>
            void props.onUpdateConfig(
              { autoYieldOnTun: e.target.checked },
              e.target.checked ? L("已开启本机 TUN 自动退让（推荐）", "TUN auto-yield enabled") : L("已改为忽略本机 TUN 强制运行内置代理", "TUN auto-yield disabled"),
            )
          }
        />
        <span>{L("检测到 v2rayN / Clash TUN 时自动退让，避免双层套娃卡顿", "Auto-yield built-in tunnel when host TUN is active")}</span>
      </label>
    </section>
  );

  return { main, subTop, subBottom };
}
