/**
 * U07 · 网络代理「内置代理配置」主面板与系统代理上游配置（自 NetworkProxyPanel.tsx 拆出）。
 */
import type { NetworkProxyState, ProxyGlobalMode } from "../../types.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { proxyCardStyle, proxySubCardStyle, type TopProxyTier } from "./proxy-helpers.ts";

export interface ProxyOverviewTabProps {
  state: NetworkProxyState;
  topTier: TopProxyTier;
  saving: boolean;
  installingCore: boolean;
  corePathInput: string;
  onCorePathInputChange: (next: string) => void;
  customProxyDraft: string;
  onCustomProxyDraftChange: (next: string) => void;
  onUpdateConfig: (patch: Record<string, unknown>, toast?: string) => Promise<void>;
  onRefreshSystemProxy: () => Promise<void>;
  onInstallOfficialCore: () => Promise<void>;
  onPickCoreFile: () => Promise<void>;
  onDetectCore: () => Promise<void>;
  onImportCoreFromPath: (sourcePath: string, copyToManaged?: boolean) => Promise<void>;
  locale: LocaleId;
}

export function buildProxyOverviewParts(props: ProxyOverviewTabProps) {
  const { state, topTier, saving, locale } = props;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const builtin = state.builtinTunnel;
  const tun = state.tun;

  const tunDetailText = (() => {
    const raw = tun?.detail?.trim();
    if (!raw) return "";
    if (locale !== "en-US") return raw;
    const m = /^检测到活跃本机\s*TUN\s*网卡[：:]\s*(.+)$/.exec(raw);
    if (m) return `Active host TUN interface detected: ${m[1]}`;
    if (/[\u4e00-\u9fff]/.test(raw)) {
      const ifaces = tun?.interfaces?.join(", ");
      return ifaces
        ? `Active host TUN interface(s): ${ifaces}. Traffic routes through the system TUN adapter.`
        : "Active host TUN adapter detected; system traffic routes through the host tunnel.";
    }
    return raw;
  })();

  const tunBanner = tun?.active ? (
    <div
      data-testid="network-tun-banner"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        flexWrap: "wrap",
        border: "1px solid color-mix(in srgb, var(--amber) 45%, var(--border))",
        background: "color-mix(in srgb, var(--amber) 10%, var(--surface-2))",
        borderRadius: 8,
        padding: "7px 10px",
        fontSize: 10,
      }}
    >
      <UiIcon name="alert-circle" size={12} />
      <div style={{ flex: 1, minWidth: 180 }}>
        <b>
          {builtin?.core.yieldedByTun
            ? L("检测到本机已开 TUN，内置订阅代理已自动退让（防双层套娃卡顿）", "Host TUN active — built-in tunnel auto-yielded")
            : L(`检测到本机活跃 TUN 网卡（${tun.interfaces.join("、")}）`, `Active host TUN detected (${tun.interfaces.join(", ")})`)}
        </b>
        {tunDetailText && <div className="hint" style={{ margin: "2px 0 0", fontSize: 9 }}>{tunDetailText}</div>}
      </div>
      <label className="check-row" style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 9.5 }}>
        <input
          type="checkbox"
          data-testid="network-auto-yield-tun-checkbox"
          checked={state.config.autoYieldOnTun !== false}
          disabled={saving}
          onChange={(e) =>
            void props.onUpdateConfig(
              { autoYieldOnTun: e.target.checked },
              e.target.checked
                ? L("已开启本机 TUN 自动退让（推荐）", "TUN auto-yield enabled")
                : L("已改为忽略本机 TUN 强制运行内置代理", "TUN auto-yield disabled"),
            )
          }
        />
        <span>{L("遇到本机 TUN 自动退让（推荐）", "Auto-yield on host TUN")}</span>
      </label>
    </div>
  ) : null;

  const main = (
    <section data-testid="network-subpage-builtin" style={proxyCardStyle}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <UiIcon name="shield" size={14} />
        <span className="eyebrow" style={{ margin: 0 }}>{L("内置代理配置", "Built-in Proxy & Mode")}</span>
        <span className="tag mono" style={{ fontSize: 8.5 }}>
          {topTier === "off"
            ? L("当前：不开代理", "Mode: Direct")
            : topTier === "builtin"
              ? L("当前：内置订阅代理", "Mode: Built-in Subscription")
              : L("当前：使用系统代理", "Mode: System / Custom")}
        </span>
        <button
          type="button"
          className="btn tiny"
          data-testid="network-refresh-system-proxy-btn"
          disabled={saving}
          onClick={() => void props.onRefreshSystemProxy()}
          style={{ marginLeft: "auto" }}
        >
          <UiIcon name="refresh" size={10} /> {L("刷新网络环境", "Refresh Network")}
        </button>
      </div>

      <div
        data-testid="network-proxy-tier-switcher"
        style={{ display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))" }}
      >
        {(
          [
            {
              id: "off" as const,
              modeToSet: "direct" as ProxyGlobalMode,
              icon: "zap" as const,
              title: L("不开代理", "Direct (Off)"),
              badge: L("全直连", "Direct"),
              desc: L("全部直连，不转发，不向终端与浏览器注入代理。", "Connect directly everywhere; no proxy injected."),
            },
            {
              id: "system" as const,
              modeToSet: (state.config.mode === "system" || state.config.mode === "custom" ? state.config.mode : "smart") as ProxyGlobalMode,
              icon: "globe" as const,
              title: L("使用系统代理", "System / Custom"),
              badge: L("免装组件", "Zero Add-on"),
              desc: L("复用本机系统代理（如 v2rayN）或自定义地址，支持智能分流。", "Reuse OS system proxy or custom URL with smart routing."),
            },
            {
              id: "builtin" as const,
              modeToSet: "builtin" as ProxyGlobalMode,
              icon: "shield" as const,
              title: L("内置订阅代理", "Built-in Tunnel"),
              badge: builtin?.core.installed ? L("核心就绪", "Core Ready") : L("需加装组件", "Add-on Core"),
              desc: L("导入订阅节点专供方解石内部使用，绝不改系统代理或开 TUN。", "App-scoped subscription tunnel strictly inside Calcite."),
            },
          ]
        ).map((card) => {
          const active = topTier === card.id;
          return (
            <button
              key={card.id}
              type="button"
              data-testid={`proxy-tier-${card.id}`}
              disabled={saving}
              onClick={() => void props.onUpdateConfig({ mode: card.modeToSet }, L(`已切换为「${card.title}」`, `Switched to ${card.title}`))}
              style={{
                textAlign: "left",
                borderRadius: 8,
                padding: "9px 10px",
                cursor: "pointer",
                border: active ? "1.5px solid var(--accent)" : "1px solid var(--border)",
                background: active ? "color-mix(in srgb, var(--accent) 9%, var(--surface-2))" : "var(--surface-2)",
                color: "var(--text-1)",
                display: "flex",
                flexDirection: "column",
                gap: 4,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <UiIcon name={card.icon} size={12} />
                <b style={{ fontSize: 11.5 }}>{card.title}</b>
                <span className={`tag ${active ? "green" : ""}`} style={{ marginLeft: "auto", fontSize: 8.5 }}>
                  {card.badge}
                </span>
              </div>
              <span className="hint" style={{ fontSize: 9.5, margin: 0, lineHeight: 1.4 }}>{card.desc}</span>
            </button>
          );
        })}
      </div>

      {tunBanner}

      {builtin && (
        <div data-testid="network-builtin-tunnel-section" style={proxySubCardStyle}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span
              aria-hidden="true"
              style={{
                width: 8,
                height: 8,
                borderRadius: 99,
                background: builtin.core.running ? "var(--green)" : builtin.core.installed ? "var(--amber)" : "var(--gray-2)",
              }}
            />
            <b style={{ fontSize: 11 }}>{L("外置代理核心（mihomo）", "External Proxy Core (mihomo)")}</b>
            <span className="tag mono" data-testid="builtin-core-status-badge" style={{ fontSize: 8.5 }}>
              {builtin.core.running
                ? L(`运行中 · ${builtin.core.proxyUrl ?? ""}`, `Running · ${builtin.core.proxyUrl ?? ""}`)
                : builtin.core.yieldedByTun
                  ? L("已向本机 TUN 退让", "Yielded to Host TUN")
                  : builtin.core.installed
                    ? L("已安装（待切换/订阅）", "Installed (Idle)")
                    : L("未安装外置组件", "Not Installed")}
            </span>
          </div>

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn tiny primary"
              data-testid="builtin-core-install-btn"
              disabled={props.installingCore || saving}
              onClick={() => void props.onInstallOfficialCore()}
            >
              <UiIcon name="download" size={10} />{" "}
              {props.installingCore ? L("下载安装中…", "Installing…") : L("在线安装官方核心", "Install Official Core")}
            </button>
            <button
              type="button"
              className="btn tiny"
              data-testid="builtin-core-pick-btn"
              disabled={saving || props.installingCore}
              onClick={() => void props.onPickCoreFile()}
            >
              <UiIcon name="folder-open" size={10} /> {L("借用本机核心 (如 v2rayN)", "Import Local Core (e.g. v2rayN)")}
            </button>
            <button
              type="button"
              className="btn tiny"
              data-testid="builtin-core-detect-btn"
              disabled={saving}
              onClick={() => void props.onDetectCore()}
            >
              <UiIcon name="search" size={10} /> {L("扫描本机", "Scan Host")}
            </button>
          </div>

          {builtin.core.binaryPath && (
            <div className="mono subtle" style={{ fontSize: 9 }}>
              {L("核心路径：", "Binary: ")}{builtin.core.binaryPath}
              {builtin.core.version ? ` · ${builtin.core.version}` : ""}
            </div>
          )}
          {builtin.core.error && <div style={{ fontSize: 9.5, color: "var(--red)" }}>{builtin.core.error}</div>}

          {!builtin.core.installed && builtin.core.detectedCandidates && builtin.core.detectedCandidates.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span className="hint" style={{ fontSize: 9, margin: 0 }}>
                {L("扫描到本机已有核心，点击直接复制导入方解石私有目录（不改动原程序）：", "Local cores detected — click to import:")}
              </span>
              {builtin.core.detectedCandidates.map((cand) => (
                <div key={cand} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span className="mono subtle" style={{ fontSize: 9, flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>
                    {cand}
                  </span>
                  <button type="button" className="btn tiny" disabled={saving} onClick={() => void props.onImportCoreFromPath(cand, true)}>
                    {L("一键借用导入", "Import")}
                  </button>
                </div>
              ))}
            </div>
          )}

          {!builtin.core.installed && (
            <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
              <input
                type="text"
                className="input"
                data-testid="builtin-core-path-input"
                value={props.corePathInput}
                onChange={(e) => props.onCorePathInputChange(e.target.value)}
                placeholder={L("或粘贴本机 mihomo.exe 路径（如 D:\\v2rayN\\bin\\mihomo\\mihomo.exe）", "Or paste local mihomo binary path…")}
                style={{ flex: 1, minWidth: 0 }}
              />
              <button
                type="button"
                className="btn tiny"
                disabled={saving || !props.corePathInput.trim()}
                onClick={() => void props.onImportCoreFromPath(props.corePathInput, true)}
              >
                {L("导入", "Import")}
              </button>
            </div>
          )}

          <label className="check-row" style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 10 }}>
            <input
              type="checkbox"
              data-testid="builtin-smart-routing-checkbox"
              checked={state.config.builtinSmartRouting !== false}
              disabled={saving}
              onChange={(e) =>
                void props.onUpdateConfig(
                  { builtinSmartRouting: e.target.checked },
                  e.target.checked
                    ? L("内置代理已开启国内直连 / 海外走节点分流", "Built-in smart routing enabled")
                    : L("内置代理已切换为全流量转发", "Built-in proxy set to forward all non-local traffic"),
                )
              }
            />
            <span>{L("国内模型与站点自动直连，海外接口走内置订阅节点（推荐）", "Keep domestic endpoints direct; route overseas via subscription")}</span>
          </label>
        </div>
      )}
    </section>
  );

  const subTop = (
    <section style={proxyCardStyle}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <span
          aria-hidden="true"
          style={{ width: 8, height: 8, borderRadius: 99, background: state.systemProxy.enabled ? "var(--green)" : "var(--gray-2)" }}
        />
        <span className="eyebrow" style={{ margin: 0 }}>{L("系统代理与上游出口", "OS Proxy & Upstream")}</span>
        <span className="tag mono" data-testid="system-proxy-status-badge" style={{ fontSize: 8.5, marginLeft: "auto" }}>
          {state.systemProxy.enabled && state.systemProxy.proxyUrl ? state.systemProxy.proxyUrl : L("系统未开启", "OS Off")}
        </span>
      </div>

      <label className="check-row" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10 }}>
        <input
          type="checkbox"
          data-testid="follow-system-proxy-checkbox"
          checked={state.config.followSystemProxy}
          disabled={saving}
          onChange={(e) =>
            void props.onUpdateConfig(
              { followSystemProxy: e.target.checked },
              e.target.checked ? L("已开启跟随系统网络代理", "Follow system proxy enabled") : L("已关闭跟随系统网络代理", "Follow system proxy disabled"),
            )
          }
        />
        <span>{L("跟随操作系统网络代理（Windows / macOS / 环境变量）", "Follow OS system proxy (Windows / macOS / env vars)")}</span>
      </label>

      <label className="field" style={{ margin: 0 }}>
        <span>{L("精细分流模式", "Routing Strategy")}</span>
        <CalciteSelect
          testId="network-proxy-mode-select"
          value={state.config.mode}
          ariaLabel={L("分流总策略", "Global routing mode")}
          options={[
            { value: "smart", label: L("智能分流（国内直连 / 海外走系统代理）", "Smart Routing (Domestic Direct / Overseas OS Proxy)") },
            { value: "system", label: L("跟随系统代理（默认全走系统代理）", "Follow System Proxy") },
            { value: "custom", label: L("自定义代理（使用下方代理地址）", "Custom Proxy URL") },
            { value: "builtin", label: L("内置订阅代理（mihomo 外置核心）", "Built-in Subscription Proxy (mihomo)") },
            { value: "direct", label: L("不开代理（全部直连）", "Direct Only (Off)") },
          ]}
          onValueChange={(next) => void props.onUpdateConfig({ mode: next as ProxyGlobalMode }, L("分流策略已更新", "Routing mode updated"))}
        />
      </label>

      <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
        <span style={{ fontSize: 10, fontWeight: 600 }}>
          {L("自定义 / 备用代理地址（支持 http / socks5）", "Custom / Fallback Proxy URL (http / socks5)")}
        </span>
        <div style={{ display: "flex", gap: 5 }}>
          <input
            type="text"
            className="input"
            data-testid="custom-proxy-url-input"
            value={props.customProxyDraft}
            onChange={(e) => props.onCustomProxyDraftChange(e.target.value)}
            onBlur={() => {
              const trimmed = props.customProxyDraft.trim();
              if (trimmed !== (state.config.customProxyUrl ?? "")) {
                void props.onUpdateConfig({ customProxyUrl: trimmed || null }, L("自定义代理地址已保存", "Custom proxy saved"));
              }
            }}
            placeholder={L("http://127.0.0.1:7890 或 socks5://127.0.0.1:7891", "http://127.0.0.1:7890 or socks5://127.0.0.1:7891")}
            style={{ flex: 1, minWidth: 0 }}
          />
          <button
            type="button"
            className="btn tiny"
            disabled={saving}
            onClick={() => void props.onUpdateConfig({ customProxyUrl: props.customProxyDraft.trim() || null }, L("自定义代理地址已保存", "Custom proxy saved"))}
          >
            {L("保存", "Save")}
          </button>
        </div>
        <span className="mono subtle" style={{ fontSize: 9 }}>
          {L("当前生效上游：", "Active Upstream: ")}
          {state.activeProxyUrl ?? L("无（直连或交由本机 TUN）", "None (direct / host TUN)")}
        </span>
      </div>
    </section>
  );

  return { main, subTop };
}
