/**
 * U07 · 网络代理「模型渠道分流与双路测速诊断」模块（自 NetworkProxyPanel.tsx 拆出）。
 */
import type {
  ChannelRouteMode,
  NetworkProxyRule,
  NetworkProxyState,
  ProxyScopeConfig,
} from "../../types.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { formatProbeBadge, proxyCardStyle, type TopProxyTier } from "./proxy-helpers.ts";

export interface ProxyDiagnosticTabProps {
  state: NetworkProxyState;
  scopes: ProxyScopeConfig;
  topTier: TopProxyTier;
  directCount: number;
  proxyCount: number;
  saving: boolean;
  probingAll: boolean;
  probingProviderId: string | null;
  selectableModelOptions: Array<{ value: string; label: string }>;
  newModelTarget: string;
  onNewModelTargetChange: (next: string) => void;
  newModelRoute: "direct" | "proxy";
  onNewModelRouteChange: (next: "direct" | "proxy") => void;
  modelRules: NetworkProxyRule[];
  onRunProbe: (providerIds?: string[]) => Promise<void>;
  onSetProviderRule: (providerId: string, route: ChannelRouteMode) => void;
  onAddModelRule: () => void;
  onRemoveRule: (rule: NetworkProxyRule) => void;
  onSetScopeFlag: (key: keyof ProxyScopeConfig, checked: boolean) => void;
  locale: LocaleId;
}

export function buildProxyDiagnosticParts(props: ProxyDiagnosticTabProps) {
  const { state, scopes, topTier, saving, locale } = props;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const main = (
    <section data-testid="network-subpage-models" style={proxyCardStyle}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <UiIcon name="sliders" size={14} />
        <span className="eyebrow" style={{ margin: 0 }}>{L("模型渠道分流与双路测速", "Model Channel Routing & Probe")}</span>
        <strong style={{ fontSize: 11.5 }}>
          {L(`${props.directCount} 个渠道直连 · ${props.proxyCount} 个渠道走代理`, `${props.directCount} Direct · ${props.proxyCount} Proxied`)}
        </strong>
        <button
          type="button"
          className="btn tiny primary"
          data-testid="network-probe-all-btn"
          disabled={props.probingAll || props.probingProviderId !== null}
          onClick={() => void props.onRunProbe()}
          style={{ marginLeft: "auto" }}
        >
          <UiIcon name="gauge" size={10} />{" "}
          {props.probingAll ? L("全渠道测速中…", "Probing All…") : L("一键双路测速与智能分流", "Dual-Path Speed Test")}
        </button>
      </div>

      <span className="hint" style={{ fontSize: 9.5, margin: 0 }}>
        {L("覆盖画布 AI 节点、侧边栏助手 / Copilot、图像与视频媒体生成及订阅 OAuth。手动规则优先于智能分流。", "Covers canvas Agents, Copilot, media generation, and OAuth. Manual rules override smart routing.")}
      </span>

      <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
        {state.channels.map((ch) => {
          const isProbing = props.probingAll || props.probingProviderId === ch.providerId;
          return (
            <div
              key={ch.providerId}
              data-testid={`network-channel-row-${ch.providerId}`}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
                border: "1px solid var(--border)",
                background: "var(--surface-2)",
                borderRadius: 7,
                padding: "6px 8px",
              }}
            >
              <div style={{ flex: "1 1 160px", minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <b style={{ fontSize: 11 }}>{ch.providerName}</b>
                  <span className="mono subtle" style={{ fontSize: 9 }}>{ch.host ?? ch.providerId}</span>
                </div>
                <div className="hint" style={{ margin: "2px 0 0", fontSize: 9 }}>{ch.reason}</div>
              </div>

              <span
                data-testid={`network-effective-route-${ch.providerId}`}
                className={`tag ${ch.effectiveRoute === "proxy" ? "yellow" : "green"}`}
                style={{ fontSize: 9 }}
              >
                <UiIcon name={ch.effectiveRoute === "proxy" ? "globe" : "zap"} size={9} />{" "}
                {ch.effectiveRoute === "proxy" ? L("走代理", "Proxy") : L("直连", "Direct")}
              </span>

              <div className="mono subtle" style={{ fontSize: 9, display: "flex", gap: 8, minWidth: 128 }}>
                <span>{L("直连", "Direct")}: {formatProbeBadge(ch.probe?.direct, locale)}</span>
                <span>{L("代理", "Proxy")}: {formatProbeBadge(ch.probe?.proxy, locale)}</span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <CalciteSelect
                  testId={`network-rule-select-${ch.providerId}`}
                  value={ch.manualRoute}
                  ariaLabel={L(`${ch.providerName} 分流规则`, `${ch.providerName} route rule`)}
                  options={[
                    { value: "auto", label: L("自动分流", "Auto") },
                    { value: "direct", label: L("强制直连", "Force Direct") },
                    { value: "proxy", label: L("强制走代理", "Force Proxy") },
                  ]}
                  onValueChange={(next) => props.onSetProviderRule(ch.providerId, next as ChannelRouteMode)}
                  style={{ minWidth: 102 }}
                />
                <button
                  type="button"
                  className="btn tiny"
                  data-testid={`network-probe-btn-${ch.providerId}`}
                  disabled={isProbing || !ch.endpointUrl}
                  onClick={() => void props.onRunProbe([ch.providerId])}
                >
                  {isProbing ? L("测速中…", "Probing…") : L("测速", "Probe")}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );

  const subTop = (
    <section data-testid="network-manual-rules-section" style={proxyCardStyle}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("单模型级手动规则（最高优先级）", "Per-Model Rules (Highest Priority)")}</span>
      <span className="hint" style={{ fontSize: 9.5, margin: 0 }}>
        {L("可对同一聚合提供商下的不同模型单独指定直连或走代理（含媒体生成模型）。", "Override direct vs proxy for individual models even under the same provider.")}
      </span>

      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        <CalciteSelect
          testId="network-new-model-select"
          value={props.newModelTarget}
          ariaLabel={L("选择模型", "Select model")}
          options={props.selectableModelOptions}
          onValueChange={props.onNewModelTargetChange}
          style={{ flex: "1 1 180px", minWidth: 150 }}
        />
        <CalciteSelect
          testId="network-new-model-route"
          value={props.newModelRoute}
          ariaLabel={L("模型路由方向", "Model route")}
          options={[
            { value: "proxy", label: L("强制走代理", "Force Proxy") },
            { value: "direct", label: L("强制直连", "Force Direct") },
          ]}
          onValueChange={(v) => props.onNewModelRouteChange(v as "direct" | "proxy")}
          style={{ width: 108 }}
        />
        <button
          type="button"
          className="btn tiny primary"
          data-testid="network-add-model-rule-btn"
          disabled={saving || !props.newModelTarget}
          onClick={props.onAddModelRule}
        >
          <UiIcon name="plus" size={10} /> {L("添加", "Add")}
        </button>
      </div>

      {props.modelRules.length > 0 ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {props.modelRules.map((rule) => (
            <span
              key={`${rule.scope}::${rule.target}`}
              data-testid="network-manual-rule-chip-model"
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
        <span className="hint" style={{ fontSize: 9, margin: 0 }}>
          {L("暂未添加单模型覆写规则，当前按渠道规则与智能分流执行。", "No per-model overrides yet; following channel & smart routing.")}
        </span>
      )}
    </section>
  );

  const subBottom = (
    <section style={proxyCardStyle}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("模型代理总开关与优先级", "Model Proxy Scope & Priority")}</span>
      <label className="check-row" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10.5 }}>
        <input type="checkbox" data-testid="proxy-scope-models" checked={scopes.models} disabled={saving || topTier === "off"} onChange={(e) => props.onSetScopeFlag("models", e.target.checked)} />
        <b>{L("启用模型与 AI 请求代理（含媒体生成与 OAuth）", "Enable proxy for Models, Media Gen & OAuth")}</b>
      </label>
      <div className="hint" style={{ margin: 0, fontSize: 9.5, lineHeight: 1.5 }}>
        {L("决策优先级：本机/绕过白名单直连 > 模型级手动规则 > 渠道级手动规则 > 自定义域名规则 > 全局模式与双路测速。", "Priority: Local/Bypass Direct > Per-Model Rule > Channel Rule > Host Rule > Global Mode & Dual-Path Probe.")}
      </div>
    </section>
  );

  return { main, subTop, subBottom };
}
