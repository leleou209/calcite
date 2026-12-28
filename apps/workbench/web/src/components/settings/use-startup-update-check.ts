/**
 * 桌面端启动后低打扰后台更新检查辅助（供 useDaemonSync 在完成 live 连接后触发，0ms 冷启动开销）。
 */
import { isDesktopApp } from "../../lib/desktop-bridge.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { checkForUpdates, fetchUpdateState, formatFileSize } from "./updates-api.ts";

const AUTO_CHECK_DELAY_MS = 8_000;
const AUTO_CHECK_TTL_MS = 6 * 60 * 60 * 1000;
let scheduledOnce = false;

export function scheduleStartupUpdateCheck(opts: {
  baseUrl: string;
  authToken?: string;
  getLocale: () => LocaleId;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}): void {
  if (scheduledOnce || !opts.baseUrl.trim() || !isDesktopApp()) return;
  scheduledOnce = true;

  window.setTimeout(() => {
    void (async () => {
      try {
        const initial = await fetchUpdateState(opts.baseUrl, opts.authToken);
        if (initial.lastAutoCleanup && Date.now() - initial.lastAutoCleanup.at < 5 * 60 * 1000) {
          opts.onNotify(
            pickLocale(
              opts.getLocale(),
              `升级完成：已自动清理 ${initial.lastAutoCleanup.removedCount} 个旧安装包，释放 ${formatFileSize(initial.lastAutoCleanup.freedBytes)}`,
              `Upgrade complete: auto-cleaned ${initial.lastAutoCleanup.removedCount} old installer(s), freed ${formatFileSize(initial.lastAutoCleanup.freedBytes)}`,
            ),
            "info",
          );
        }

        let latestState = initial;
        const stale = !initial.lastCheckedAt || Date.now() - initial.lastCheckedAt > AUTO_CHECK_TTL_MS;
        if (initial.config.autoCheck && stale) {
          latestState = await checkForUpdates(opts.baseUrl, opts.authToken, { force: false });
        }

        if (latestState.hasUpdate && latestState.latest) {
          opts.onNotify(
            pickLocale(
              opts.getLocale(),
              `发现方解石新版本 v${latestState.latest.version}，可前往「设置 → 版本与更新」下载并安装`,
              `Calcite v${latestState.latest.version} is available in Settings → Updates`,
            ),
            "info",
          );
        }
      } catch (err) {
        console.debug("[scheduleStartupUpdateCheck] background check skipped:", err);
      }
    })();
  }, AUTO_CHECK_DELAY_MS);
}
