/**
 * U07 · 网络代理「自定义域名规则 / 脚本 MCP / 绕过白名单」模块（自 NetworkProxyPanel.tsx 拆出）。
 */
import type { NetworkProxyRule, NetworkProxyState, ProxyScopeConfig } from "../../types.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { proxyCardStyle, type TopProxyTier } from "./proxy-helpers.ts";

export interface ProxyRulesTabProps {
  state: NetworkProxyState;
  scopes: ProxyScopeConfig;
  topTier: TopProxyTier;
  saving: boolean;
  hostRules: NetworkProxyRule[];
  newHostTarget: string;
  onNewHostTargetChange: (next: string) => void;
  newHostRoute: "direct" | "proxy";
  onNewHostRouteChange: (next: "direct" | "proxy") => void;
  bypassDraft: string;
  onBypassDraftChange: (next: string) => void;
  onAddHostRule: () => void;
  onRemoveRule: (rule: NetworkProxyRule) => void;
  onSetScopeFlag: (key: keyof ProxyScopeConfig, checked: boolean) => void;
  onSaveBypassHosts: (list: string[]) => Promise<void>;
  locale: LocaleId;
}

export function buildProxyRulesParts(props: ProxyRulesTabProps) {
  const { state, scopes, topTier, saving, locale } = props;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const main = (
    <section data-testid="network-subpage-custom" style={proxyCardStyle}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <UiIcon name="plug" size={14} />
        <span className="eyebrow" style={{ margin: 0 }}>{L("自定义域名分流规则", "Custom Host Routing Rules")}</span>
        <span className="tag" style={{ fontSize: 8.5, marginLeft: "auto" }}>
          {L(`${props.hostRules.length} 条域名规则`, `${props.hostRules.length} Host Rules`)}
        </span>
      </div>
      <span className="hint" style={{ fontSize: 9.5, margin: 0 }}>
        {L("为远程 HTTP MCP、自建模型中转站、第三方 API 或特定网站域名指定强制走代理或强制直连（支持通配符 *.example.com）。", "Force proxy or direct for remote HTTP MCPs, custom relays, or specific domains (wildcards like *.example.com supported).")}
      </span>

      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        <input
          type="text"
          className="input"
          data-testid="network-new-host-input"
          value={props.newHostTarget}
          onChange={(e) => props.onNewHostTargetChange(e.target.value)}
          placeholder={L("输入域名规则，如 *.googleapis.com 或 api.my-relay.cn", "Host pattern, e.g. *.googleapis.com or api.my-relay.cn")}
          style={{ flex: "1 1 200px", minWidth: 160 }}
        />
        <CalciteSelect
          value={props.newHostRoute}
          ariaLabel={L("域名路由方向", "Host route")}
          options={[
            { value: "proxy", label: L("强制走代理", "Force Proxy") },
            { value: "direct", label: L("强制直连", "Force Direct") },
          ]}
          onValueChange={(v) => props.onNewHostRouteChange(v as "direct" | "proxy")}
          style={{ width: 112 }}
        />
        <button
          type="button"
          className="btn tiny primary"
          data-testid="network-add-host-rule-btn"
          disabled={saving || !props.newHostTarget.trim()}
          onClick={props.onAddHostRule}
        >
          <UiIcon name="plus" size={10} /> {L("添加域名规则", "Add Host Rule")}
        </button>
      </div>

      {props.hostRules.length > 0 ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {props.hostRules.map((rule) => (
            <span
              key={`${rule.scope}::${rule.target}`}
              data-testid="network-manual-rule-chip-host"
              className={`tag ${rule.route === "proxy" ? "yellow" : "green"}`}
              style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 9.5, padding: "3px 7px" }}
            >
              <span className="mono">{rule.target}</span>
              <span>{rule.route === "proxy" ? L("走代理", "Proxy") : L("直连", "Direct")}</span>
              <button
                type="button"
                className="btn tiny ghost"
                aria-label={L(`删除规则 ${rule.target}`, `Remove rule ${rule.target}`)}
                style={{ padding: "0 2px", minWidth: 0, border: "none" }}
                onClick={() => props.onRemoveRule(rule)}
              >
                <UiIcon name="close" size={9} />
              </button>
            </span>
          ))}
        </div>
      ) : (
        <div className="hint" style={{ margin: 0, fontSize: 9.5 }}>
          {L("暂未添加自定义域名规则。所有未命中规则的自定义域名均按总策略与国内外域名画像自动分流。", "No custom host rules yet.")}
        </div>
      )}
    </section>
  );

  const subTop = (
    <section style={proxyCardStyle}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("脚本节点、工具与本地 MCP 代理", "Scripts, Tools & Local MCP Proxy")}</span>
      <label className="check-row" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10.5 }}>
        <input type="checkbox" data-testid="proxy-scope-scripts" checked={scopes.scripts} disabled={saving || topTier === "off"} onChange={(e) => props.onSetScopeFlag("scripts", e.target.checked)} />
        <b>{L("为脚本节点 / bash 工具 / 本地 stdio MCP 注入代理", "Inject proxy into Script nodes, bash & stdio MCP")}</b>
      </label>
      <div className="hint" style={{ margin: 0, fontSize: 9.5, lineHeight: 1.5 }}>
        {L("开启后，工作流中的 Python / Shell / Node 脚本节点、Agent 调用的 bash/PowerShell 命令及本地启动的 stdio MCP 均自动通过方解石回环网关出网。", "Routes Python/Shell/Node script nodes, Agent bash commands, and local stdio MCP subprocesses via the loopback gateway.")}
      </div>
    </section>
  );

  const subBottom = (
    <section style={proxyCardStyle}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("直连绕过域名（逗号分隔，这些地址不走代理）", "Bypass hosts (comma-separated; connected directly)")}</span>
      <span className="hint" style={{ margin: 0, fontSize: 9.5 }}>
        {L("命中的本机/内网或私有服务域名永远直连，不经过任何代理（同步写入 NO_PROXY）。", "Matched local/private hosts always connect directly and sync to NO_PROXY.")}
      </span>
      <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
        <input
          type="text"
          className="input"
          data-testid="proxy-bypass-input"
          value={props.bypassDraft}
          onChange={(e) => props.onBypassDraftChange(e.target.value)}
          onBlur={() => {
            const list = props.bypassDraft.split(/[,，;\s]+/).map((s) => s.trim()).filter(Boolean);
            if (list.join(",") !== state.config.bypassHosts.join(",")) {
              void props.onSaveBypassHosts(list);
            }
          }}
          placeholder={L("localhost, 127.0.0.1, ::1, *.local", "localhost, 127.0.0.1, ::1, *.local")}
          style={{ flex: 1, minWidth: 0 }}
        />
        <button
          type="button"
          className="btn tiny"
          disabled={saving}
          onClick={() => {
            const list = props.bypassDraft.split(/[,，;\s]+/).map((s) => s.trim()).filter(Boolean);
            void props.onSaveBypassHosts(list);
          }}
        >
          {L("保存", "Save")}
        </button>
      </div>
    </section>
  );

  return { main, subTop, subBottom };
}
