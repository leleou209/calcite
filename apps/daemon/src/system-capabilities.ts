/**
 * apps/daemon —— 运行时环境与能力自检引擎（SystemCapabilitiesService）。
 *
 * 特点：
 * - Daemon 启动时非阻塞后台预热探测（不拖慢冷启动），首次打开「设置 → 环境检测」零等待；
 * - 支持按需 `probe({ refresh: true })` 实时重检（并发探测、单项严格超时 ≤ 2.5s、无需管理员权限）；
 * - 完整覆盖：cua-driver、桌面控制与事务网关、Docker、WSL2（自动解码 UTF-16LE）、Windows 家庭版/VM 引擎、
 *   Node.js、Git、Python、pnpm、以及视觉模型与 MCP 仓库就绪态。
 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { cpus, hostname, platform, arch, release, totalmem } from "node:os";
import { delimiter, join } from "node:path";
import type {
  CapabilityCheckItem,
  DesktopBridge,
  DesktopControlSettings,
  FeatureReadinessItem,
  HostSystemProfile,
  SystemCapabilitiesReport,
} from "@calcite/contract";
import type { ControlledAppGateway, VirtualStageManager } from "@calcite/node-agent";
import type { ToolsMcpRegistry } from "./tools-mcp-registry.ts";

export interface SystemCapabilitiesServiceOptions {
  toolsRegistry?: ToolsMcpRegistry;
  desktopDriver?: DesktopBridge;
  getDesktopSettings?: () => DesktopControlSettings;
  appGateway?: ControlledAppGateway;
  stageManager?: VirtualStageManager;
  /** 单项子进程探测超时（默认 2500ms）。 */
  probeTimeoutMs?: number;
}

interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
}

function runCommandSafe(
  command: string,
  args: string[],
  timeoutMs: number,
  encoding: "utf8" | "utf16le" = "utf8",
): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        encoding: "buffer",
        maxBuffer: 512 * 1024,
      },
      (err, stdoutBuf, stderrBuf) => {
        const decode = (buf: Buffer | string | undefined): string => {
          if (!buf) return "";
          if (typeof buf === "string") return buf;
          // 检测 Windows UTF-16LE（带大量 \0 字节）并优雅解码
          const hasManyNulls = buf.length >= 4 && buf.filter((b) => b === 0).length > buf.length / 4;
          const enc = encoding === "utf16le" || hasManyNulls ? "utf16le" : "utf8";
          return buf.toString(enc).replace(/^\uFEFF/, "").replace(/\0/g, "").trim();
        };
        const stdout = decode(stdoutBuf);
        const stderr = decode(stderrBuf);
        if (!err) {
          resolve({ ok: true, stdout, stderr, code: 0, timedOut: false });
          return;
        }
        const e = err as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
        resolve({
          ok: false,
          stdout,
          stderr: stderr || e.message || String(err),
          code: typeof e.code === "number" ? e.code : null,
          timedOut: Boolean(e.killed),
        });
      },
    );
  });
}

function isExecutableFile(candidate: string): boolean {
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      accessSync(candidate, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/** 纯 JS 扫描 PATH / PATHEXT 解析可执行文件路径（零 `where.exe`/`which` 子进程开销）。 */
export function resolveBinaryPath(names: string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  const rawPath = env.PATH ?? env.Path ?? "";
  const pathDirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const part of rawPath.split(delimiter)) {
    const cleaned = part.trim().replace(/^"(.*)"$/, "$1");
    if (!cleaned) continue;
    const key = process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    pathDirs.push(cleaned);
  }

  const isWin = process.platform === "win32";
  const pathExts = isWin
    ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
        .map((e) => (e.startsWith(".") ? e : `.${e}`))
    : [""];
  const effectiveWinExts = isWin && pathExts.length === 0 ? [".com", ".exe", ".bat", ".cmd"] : pathExts;

  for (const rawName of names) {
    const name = rawName.trim();
    if (!name) continue;
    if (/[\\/]/.test(name)) {
      if (isExecutableFile(name)) return name;
      continue;
    }
    const lowerName = name.toLowerCase();
    const hasKnownExt = isWin && effectiveWinExts.some((ext) => lowerName.endsWith(ext.toLowerCase()));
    for (const dir of pathDirs) {
      if (!isWin || hasKnownExt) {
        const candidate = join(dir, name);
        if (isExecutableFile(candidate)) return candidate;
      } else {
        for (const ext of effectiveWinExts) {
          const candidate = join(dir, `${name}${ext}`);
          if (isExecutableFile(candidate)) return candidate;
        }
      }
    }
  }
  return undefined;
}

function resolveLocalCuaDriverBin(): string | undefined {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA?.trim();
    if (localAppData) {
      const candidate = join(localAppData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe");
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

async function detectOsCaption(timeoutMs: number): Promise<string> {
  if (process.platform !== "win32") {
    return `${platform()} ${release()}`;
  }
  // 读取注册表 ProductName + CurrentBuildNumber（毫秒级，无需管理员权限）
  const res = await runCommandSafe(
    "reg.exe",
    ["query", "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion", "/v", "ProductName"],
    timeoutMs,
  );
  const prodMatch = res.stdout.match(/ProductName\s+REG_SZ\s+(.+)/i);
  const rawName = prodMatch?.[1]?.trim() || `Windows ${release()}`;
  const buildNum = Number(release().split(".")[2] ?? 0);
  const normalized =
    buildNum >= 22000 && /^Windows 10/i.test(rawName)
      ? rawName.replace(/^Windows 10/i, "Windows 11")
      : rawName;
  return `${normalized} (Build ${release()})`;
}

const WARMUP_DEFER_MS = 4_000;

export class SystemCapabilitiesService {
  private readonly opts: SystemCapabilitiesServiceOptions;
  private cachedReport: SystemCapabilitiesReport | null = null;
  private inflight: Promise<SystemCapabilitiesReport> | null = null;
  private startupTriggered = false;
  private warmupTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: SystemCapabilitiesServiceOptions = {}) {
    this.opts = opts;
  }

  /** 在 Daemon 初始化时延后 4s 非阻塞后台预热探测（unref 不阻止退出），避免冷启动抢占 CPU/IO。 */
  warmUpInBackground(): void {
    if (this.startupTriggered || this.cachedReport || this.inflight) return;
    this.startupTriggered = true;
    const timer = setTimeout(() => {
      this.warmupTimer = null;
      if (this.cachedReport || this.inflight) return;
      void this.probe({ refresh: true, isStartup: true }).catch(() => undefined);
    }, WARMUP_DEFER_MS);
    timer.unref?.();
    this.warmupTimer = timer;
  }

  getCachedSummary(): SystemCapabilitiesReport["summary"] | undefined {
    return this.cachedReport ? { ...this.cachedReport.summary } : undefined;
  }

  async probe(params: { refresh?: boolean; isStartup?: boolean } = {}): Promise<SystemCapabilitiesReport> {
    if (this.warmupTimer) {
      clearTimeout(this.warmupTimer);
      this.warmupTimer = null;
    }
    if (!params.refresh && this.cachedReport) {
      return this.attachLiveGatewayStats(this.cachedReport);
    }
    if (this.inflight) {
      return this.attachLiveGatewayStats(await this.inflight);
    }

    const work = this.runFullProbe(Boolean(params.isStartup || this.startupTriggered));
    this.inflight = work;
    try {
      const report = await work;
      this.cachedReport = report;
      return this.attachLiveGatewayStats(report);
    } finally {
      this.inflight = null;
    }
  }

  private attachLiveGatewayStats(report: SystemCapabilitiesReport): SystemCapabilitiesReport {
    if (!this.opts.appGateway) return report;
    const gw = this.opts.appGateway.getStatus();
    const queuedCount = Object.values(gw.queues).reduce((acc, q) => acc + q.length, 0);
    const knownApps = [...new Set(Object.values(gw.knownPidBindings))];
    return {
      ...report,
      appGateway: {
        activeLeasesCount: gw.activeLeases.length,
        queuedCount,
        totalCoalescedReads: gw.stats.totalCoalescedReads,
        knownApps,
      },
    };
  }

  private async runFullProbe(startupAutoProbed: boolean): Promise<SystemCapabilitiesReport> {
    const startedAt = Date.now();
    const timeoutMs = this.opts.probeTimeoutMs ?? 2_500;

    // 并发执行系统版本探测与全部能力项（仅 probeVmHypervisor 依赖 osCaption）
    const osCaptionPromise = detectOsCaption(timeoutMs);
    const [osCaption, ...items] = await Promise.all([
      osCaptionPromise,
      this.probeCuaDriver(timeoutMs),
      this.probeDesktopControl(),
      this.probeVirtualDisplay(),
      this.probeDocker(timeoutMs),
      this.probeWsl2(timeoutMs),
      osCaptionPromise.then((caption) => this.probeVmHypervisor(caption, timeoutMs)),
      this.probeNodeJs(),
      this.probeGit(timeoutMs),
      this.probePython(timeoutMs),
      this.probePnpm(timeoutMs),
    ]);
    const host: HostSystemProfile = {
      platform: platform(),
      arch: arch(),
      osRelease: release(),
      osCaption,
      hostname: hostname(),
      cpuCount: cpus().length,
      totalMemoryGb: Math.round((totalmem() / (1024 ** 3)) * 10) / 10,
      nodeVersion: process.version,
    };

    const summary = {
      total: items.length,
      ready: items.filter((i) => i.status === "ready").length,
      stopped: items.filter((i) => i.status === "stopped").length,
      missing: items.filter((i) => i.status === "missing").length,
      unsupported: items.filter((i) => i.status === "unsupported").length,
    };

    const byId = new Map(items.map((i) => [i.id, i]));
    const features = this.deriveFeatures(byId);

    return {
      schemaVersion: 1,
      probedAt: Date.now(),
      startupAutoProbed,
      totalDurationMs: Date.now() - startedAt,
      host,
      summary,
      features,
      items,
    };
  }

  private deriveFeatures(byId: Map<string, CapabilityCheckItem>): FeatureReadinessItem[] {
    const cua = byId.get("cua-driver");
    const desktop = byId.get("desktop-control");
    const docker = byId.get("docker");
    const wsl2 = byId.get("wsl2");
    const vm = byId.get("vm-hypervisor");
    const git = byId.get("git");
    const node = byId.get("nodejs");

    const headlessLevel =
      cua?.status === "ready"
        ? "ready"
        : cua?.status === "stopped" || desktop?.status === "ready"
          ? "degraded"
          : "unavailable";

    const containerLevel =
      docker?.status === "ready"
        ? "ready"
        : wsl2?.status === "ready" || docker?.status === "stopped"
          ? "degraded"
          : "unavailable";

    const vmLevel =
      vm?.status === "ready"
        ? "ready"
        : vm?.status === "stopped"
          ? "degraded"
          : "unavailable";

    const devLevel =
      node?.status === "ready" && git?.status === "ready"
        ? "ready"
        : node?.status === "ready"
          ? "degraded"
          : "unavailable";

    return [
      {
        id: "headless-app-control",
        title: "无头应用操控（微信 / 网易云 / ZCode）",
        titleEn: "Headless App Control (WeChat / NetEase / ZCode)",
        level: headlessLevel,
        summary:
          headlessLevel === "ready"
            ? "CUA Driver MCP 与宿主机事务锁网关已就绪，可直接运行「无头应用操控流」。"
            : cua?.status === "stopped"
              ? "已检测到本机 CUA Driver，一键注册为 MCP 后即可解锁完整后台 WGC/UIA 操控。"
              : "仅基础桌面驱动可用，建议安装并接入 CUA Driver 获得无闪烁后台读屏与高速 UIA。",
        summaryEn:
          headlessLevel === "ready"
            ? "CUA Driver MCP and host app gateway are ready for Headless App Control workflows."
            : cua?.status === "stopped"
              ? "Local CUA Driver detected — register it as MCP to unlock WGC/UIA headless control."
              : "Only basic desktop driver available; install CUA Driver for background WGC/UIA control.",
        dependencies: ["cua-driver", "desktop-control"],
      },
      {
        id: "isolated-gui-container",
        title: "隔离 GUI 容器（零干扰后台桌面）",
        titleEn: "Isolated GUI Container (Zero-Interference Desktop)",
        level: containerLevel,
        summary:
          docker?.status === "ready"
            ? "Docker 引擎运行中，支持多实例隔离 GUI 容器并发克隆与快照回滚。"
            : wsl2?.status === "ready"
              ? "已就绪 WSL2（免 Docker 轻量 GUI 沙盒可用）；启动 Docker Desktop 后可进一步解锁多实例容器。"
              : docker?.status === "stopped"
                ? "已安装 Docker Desktop 但引擎未启动；启动后即可解锁多实例容器隔离。"
                : "未检测到 Docker 或 WSL2，当前仅可使用内置浏览器隔离与宿主机网关。",
        summaryEn:
          docker?.status === "ready"
            ? "Docker daemon is running — multi-instance isolated GUI containers unlocked."
            : wsl2?.status === "ready"
              ? "WSL2 is ready for lightweight Docker-free GUI sandbox; start Docker Desktop for multi-instance cloning."
              : docker?.status === "stopped"
                ? "Docker Desktop installed but stopped; start it to unlock isolated container mode."
                : "Neither Docker nor WSL2 found; using built-in browser isolation and host gateway.",
        dependencies: ["docker", "wsl2"],
      },
      {
        id: "windows-vm-isolation",
        title: "完整 Windows 虚拟机隔离（.exe 零干扰）",
        titleEn: "Full Windows VM Isolation (Zero-Interference .exe)",
        level: vmLevel,
        summary:
          vmLevel === "ready"
            ? "检测到本机虚拟化引擎，可挂载独立 Windows 客体运行闭源桌面软件。"
            : "本机未启用原生 Windows VM 引擎；仍可通过 Remote Worker 接入外部 Windows 主机或安装免费版 VMware/VirtualBox。",
        summaryEn:
          vmLevel === "ready"
            ? "Local hypervisor detected for running isolated Windows guest sessions."
            : "No local Windows VM hypervisor ready; connect a Remote Worker or install VMware/VirtualBox.",
        dependencies: ["vm-hypervisor"],
      },
      {
        id: "script-and-worktree",
        title: "脚本执行与 Git 独立副本隔离",
        titleEn: "Script Runtime & Git Worktree Isolation",
        level: devLevel,
        summary:
          devLevel === "ready"
            ? "Node.js 与 Git 就绪，支持并行分支 worktree 隔离与脚本节点执行。"
            : "缺少 Git 时将自动降级为复制模式，无法启用并行 worktree 零拷贝隔离。",
        summaryEn:
          devLevel === "ready"
            ? "Node.js and Git are ready for parallel worktree isolation and script nodes."
            : "Without Git, parallel branches fall back to copy mode instead of worktrees.",
        dependencies: ["nodejs", "git", "python", "pnpm"],
      },
    ];
  }

  private async probeCuaDriver(timeoutMs: number): Promise<CapabilityCheckItem> {
    const t0 = Date.now();
    const localBin = resolveLocalCuaDriverBin();
    const binPath = localBin ?? resolveBinaryPath(["cua-driver", "cua-driver.exe"]);
    const registeredServer = this.opts.toolsRegistry
      ?.list()
      .mcpServers.find((s) => /^cua[-_]?driver$/i.test(s.id));

    if (!binPath) {
      return {
        id: "cua-driver",
        category: "desktop_control",
        name: "CUA Driver 无头桌面驱动",
        nameEn: "CUA Driver Headless Engine",
        status: "missing",
        requiredFor: ["无头应用操控", "WGC 后台穿透抓屏", "微信 / 网易云 / ZCode 控制"],
        requiredForEn: ["Headless App Control", "Background WGC Capture", "WeChat / NetEase / ZCode"],
        detail: "未检测到本机 cua-driver 可执行文件。",
        detailEn: "cua-driver binary not found on this machine.",
        remedy: "安装 CUA Driver 后点击重新检测，或在「工具与 MCP 仓库」一键导入预设。",
        remedyEn: "Install CUA Driver and re-probe, or configure it in Tools & MCP.",
        actionKind: "open_tools_tab",
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    const verRes = await runCommandSafe(binPath, ["--version"], timeoutMs);
    const verMatch = (verRes.stdout || verRes.stderr).match(/(\d+\.\d+\.\d+)/);
    const version = verMatch?.[1];
    const mcpEnabled = Boolean(registeredServer && registeredServer.enabled !== false);

    if (mcpEnabled) {
      const toolCount = registeredServer?.cachedTools?.length ?? 0;
      return {
        id: "cua-driver",
        category: "desktop_control",
        name: "CUA Driver 无头桌面驱动",
        nameEn: "CUA Driver Headless Engine",
        status: "ready",
        requiredFor: ["无头应用操控", "WGC 后台穿透抓屏", "微信 / 网易云 / ZCode 控制"],
        requiredForEn: ["Headless App Control", "Background WGC Capture", "WeChat / NetEase / ZCode"],
        ...(version ? { version } : {}),
        path: binPath,
        detail: `已安装并接入方解石 MCP（已启用${toolCount > 0 ? `，已缓存 ${toolCount} 项工具` : ""}），支持 WGC 后台抓屏与快速 UIA。`,
        detailEn: `Installed and enabled in Calcite MCP${toolCount > 0 ? ` (${toolCount} cached tools)` : ""} with WGC & fast UIA.`,
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    return {
      id: "cua-driver",
      category: "desktop_control",
      name: "CUA Driver 无头桌面驱动",
      nameEn: "CUA Driver Headless Engine",
      status: "stopped",
      requiredFor: ["无头应用操控", "WGC 后台穿透抓屏", "微信 / 网易云 / ZCode 控制"],
      requiredForEn: ["Headless App Control", "Background WGC Capture", "WeChat / NetEase / ZCode"],
      ...(version ? { version } : {}),
      path: binPath,
      detail: registeredServer
        ? "已安装并在 MCP 仓库登记，但当前处于停用状态。"
        : "已检测到本机 cua-driver，但尚未接入方解石 MCP 仓库。",
      detailEn: registeredServer
        ? "Installed and registered in MCP registry, but currently disabled."
        : "Found local cua-driver binary, not yet registered in Calcite MCP.",
      remedy: "点击右侧「一键接入 CUA MCP」即可自动登记并探测全部工具。",
      remedyEn: "Click 'Enable CUA MCP' to register and probe tools automatically.",
      actionKind: "register_cua_mcp",
      checkedAt: Date.now(),
      durationMs: Date.now() - t0,
    };
  }

  private async probeDesktopControl(): Promise<CapabilityCheckItem> {
    const t0 = Date.now();
    const st = this.opts.desktopDriver?.getStatus();
    const settings = this.opts.getDesktopSettings?.();
    const supported = st ? st.supported : process.platform === "win32";
    const enabled = Boolean(settings?.enabled ?? st?.enabled);
    const emergencyStopped = Boolean(st?.emergencyStopped);

    if (!supported) {
      return {
        id: "desktop-control",
        category: "desktop_control",
        name: "内置宿主机桌面控制与事务网关",
        nameEn: "Built-in Host Desktop Driver & App Gateway",
        status: "unsupported",
        requiredFor: ["desktop_* 键鼠控制", "全局急停护栏", "多 Agent 受控应用排队"],
        requiredForEn: ["desktop_* Controls", "Emergency Stop Guard", "Multi-Agent App Queue"],
        detail: `当前平台 ${process.platform} 不支持原生 Windows 桌面驱动。`,
        detailEn: `Native Windows desktop driver is unsupported on ${process.platform}.`,
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    if (emergencyStopped) {
      return {
        id: "desktop-control",
        category: "desktop_control",
        name: "内置宿主机桌面控制与事务网关",
        nameEn: "Built-in Host Desktop Driver & App Gateway",
        status: "stopped",
        requiredFor: ["desktop_* 键鼠控制", "全局急停护栏", "多 Agent 受控应用排队"],
        requiredForEn: ["desktop_* Controls", "Emergency Stop Guard", "Multi-Agent App Queue"],
        detail: `全局桌面急停已触发（${st?.emergencyStopReason ?? "manual"}），所有写动作与排队租约已冻结。`,
        detailEn: `Emergency stop active (${st?.emergencyStopReason ?? "manual"}); write actions halted.`,
        remedy: "前往「设置 → 内置组件 → 电脑控制」复位急停后即可恢复。",
        remedyEn: "Reset emergency stop in Settings -> Built-in Components -> Desktop Control.",
        actionKind: "open_components_tab",
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    if (!enabled) {
      return {
        id: "desktop-control",
        category: "desktop_control",
        name: "内置宿主机桌面控制与事务网关",
        nameEn: "Built-in Host Desktop Driver & App Gateway",
        status: "stopped",
        requiredFor: ["desktop_* 键鼠控制", "全局急停护栏", "多 Agent 受控应用排队"],
        requiredForEn: ["desktop_* Controls", "Emergency Stop Guard", "Multi-Agent App Queue"],
        detail: "Windows 桌面驱动与受控应用事务网关已就位，但总开关当前未开启。",
        detailEn: "Desktop driver & ControlledAppGateway are available, currently disabled.",
        remedy: "在「内置组件 → 电脑控制」开启总开关即可启用。",
        remedyEn: "Enable Desktop Control in Built-in Components.",
        actionKind: "open_components_tab",
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    return {
      id: "desktop-control",
      category: "desktop_control",
      name: "内置宿主机桌面控制与事务网关",
      nameEn: "Built-in Host Desktop Driver & App Gateway",
      status: "ready",
      requiredFor: ["desktop_* 键鼠控制", "全局急停护栏", "多 Agent 受控应用排队"],
      requiredForEn: ["desktop_* Controls", "Emergency Stop Guard", "Multi-Agent App Queue"],
      version: "Win32 UIA + ControlledAppGateway",
      detail: "总开关已开启，全局急停护栏与多 Agent 事务锁排队网关均在线。",
      detailEn: "Enabled with emergency-stop guard and multi-Agent transaction queue online.",
      checkedAt: Date.now(),
      durationMs: Date.now() - t0,
    };
  }

  private async probeVirtualDisplay(): Promise<CapabilityCheckItem> {
    const t0 = Date.now();
    if (process.platform !== "win32") {
      return {
        id: "virtual-display",
        category: "desktop_control",
        name: "虚拟副屏舞台（Virtual Display / IDD）",
        nameEn: "Virtual Display Stage (IDD)",
        status: "unsupported",
        requiredFor: ["应用专员无弹窗副屏舞台", "固定画幅通用肌肉记忆"],
        requiredForEn: ["Off-Screen App Specialist Stage", "Fixed-Geometry Muscle Memory"],
        detail: `当前平台 ${process.platform} 不支持 Windows IDD 虚拟显示器。`,
        detailEn: `Windows IDD virtual display is not applicable on ${process.platform}.`,
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    const res = this.opts.stageManager
      ? await this.opts.stageManager.listDisplays()
      : { displays: [], virtualDisplayCount: 0, staleVirtualRegCount: 0 };
    const secondaryCount = res.displays.filter((d) => !d.isPrimary).length;
    const staleHint =
      res.staleVirtualRegCount > 0
        ? `（检测到 ${res.staleVirtualRegCount} 条历史虚拟显示器注册表配置记录，建议停用驱动后定期清理）`
        : "";
    const staleHintEn =
      res.staleVirtualRegCount > 0
        ? ` (${res.staleVirtualRegCount} stale virtual monitor registry entry(s) detected)`
        : "";

    if (res.virtualDisplayCount > 0 || secondaryCount > 0) {
      return {
        id: "virtual-display",
        category: "desktop_control",
        name: "虚拟副屏舞台（Virtual Display / IDD）",
        nameEn: "Virtual Display Stage (IDD)",
        status: "ready",
        version: `${res.displays.length} 屏`,
        requiredFor: ["应用专员无弹窗副屏舞台", "固定画幅通用肌肉记忆", "方解石内嵌实时画面"],
        requiredForEn: ["Off-Screen App Specialist Stage", "Fixed-Geometry Muscle Memory", "Embedded Live Preview"],
        detail:
          res.virtualDisplayCount > 0
            ? `已检测到 ${res.virtualDisplayCount} 块虚拟副屏（总计 ${res.displays.length} 屏），专员可将受控应用热移入虚拟副屏运行并在退出时自动归还主屏${staleHint}。`
            : `已检测到 ${secondaryCount} 块扩展副屏（总计 ${res.displays.length} 屏），可用作应用专员固定画幅舞台${staleHint}。`,
        detailEn:
          res.virtualDisplayCount > 0
            ? `Detected ${res.virtualDisplayCount} virtual display(s) (${res.displays.length} total) ready for off-screen App Specialist staging${staleHintEn}.`
            : `Detected ${secondaryCount} secondary display(s) (${res.displays.length} total) available for fixed-geometry staging${staleHintEn}.`,
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    return {
      id: "virtual-display",
      category: "desktop_control",
      name: "虚拟副屏舞台（Virtual Display / IDD）",
      nameEn: "Virtual Display Stage (IDD)",
      status: "missing",
      version: `${Math.max(1, res.displays.length)} 屏`,
      requiredFor: ["应用专员无弹窗副屏舞台", "固定画幅通用肌肉记忆", "方解石内嵌实时画面"],
      requiredForEn: ["Off-Screen App Specialist Stage", "Fixed-Geometry Muscle Memory", "Embedded Live Preview"],
      detail: `当前仅检测到 ${Math.max(1, res.displays.length)} 块主显示器，未发现虚拟副屏驱动；专员将自动降级为主屏固定画幅归一化 + 相对坐标肌肉记忆${staleHint}。`,
      detailEn: `Only ${Math.max(1, res.displays.length)} primary display found; specialists fall back to fixed-size normalized stage with relative coordinates${staleHintEn}.`,
      remedy:
        "如需让受控应用彻底移出主屏视野，可安装开源签名版 Virtual Display Driver（如 Parsec VDD / MikeTheTech Virtual-Display-Driver），并按需启停、及时清理闲置连接记录。",
      remedyEn:
        "Install a signed Windows Virtual Display Driver (e.g., Parsec VDD or Virtual-Display-Driver) for off-screen staging, and disable/clean unused virtual monitor connections when idle.",
      checkedAt: Date.now(),
      durationMs: Date.now() - t0,
    };
  }

  private async probeDocker(timeoutMs: number): Promise<CapabilityCheckItem> {
    const t0 = Date.now();
    const binPath = resolveBinaryPath(["docker", "podman"]);
    if (!binPath) {
      return {
        id: "docker",
        category: "containers_vm",
        name: "Docker / Podman 容器引擎",
        nameEn: "Docker / Podman Container Engine",
        status: "missing",
        requiredFor: ["多实例隔离 GUI 容器", "Linux 应用沙盒", "环境克隆与快照"],
        requiredForEn: ["Multi-instance GUI Containers", "Linux App Sandbox", "Snapshots"],
        detail: "未检测到 Docker 或 Podman CLI。",
        detailEn: "Neither Docker nor Podman CLI found in PATH.",
        remedy: "可选安装 Docker Desktop 或 Podman；也可直接使用免 Docker 的 WSL2 轻量沙盒。",
        remedyEn: "Optionally install Docker Desktop or Podman, or use Docker-free WSL2 sandbox.",
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    const isPodman = /podman/i.test(binPath);
    const res = await runCommandSafe(
      binPath,
      ["version", "--format", "{{.Client.Version}}|{{.Server.Version}}"],
      timeoutMs,
    );
    const raw = res.stdout || "";
    const [clientVer, serverVer] = raw.split("|").map((s) => s.trim());

    if (res.ok && serverVer && serverVer !== "<no value>") {
      return {
        id: "docker",
        category: "containers_vm",
        name: isPodman ? "Podman 容器引擎" : "Docker 容器引擎",
        nameEn: isPodman ? "Podman Container Engine" : "Docker Container Engine",
        status: "ready",
        requiredFor: ["多实例隔离 GUI 容器", "Linux 应用沙盒", "环境克隆与快照"],
        requiredForEn: ["Multi-instance GUI Containers", "Linux App Sandbox", "Snapshots"],
        version: `${clientVer || "ok"} (Server ${serverVer})`,
        path: binPath,
        detail: "容器守护进程运行正常，支持拉起多实例隔离容器。",
        detailEn: "Container daemon is reachable and ready for isolated instances.",
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    // 客户端存在但守护进程未启动
    let fallbackClientVer: string | undefined = clientVer;
    if (!fallbackClientVer) {
      const cRes = await runCommandSafe(binPath, ["--version"], timeoutMs);
      fallbackClientVer = cRes.stdout.match(/(\d+\.\d+\.\d+)/)?.[1];
    }
    return {
      id: "docker",
      category: "containers_vm",
      name: isPodman ? "Podman 容器引擎" : "Docker 容器引擎",
      nameEn: isPodman ? "Podman Container Engine" : "Docker Container Engine",
      status: "stopped",
      requiredFor: ["多实例隔离 GUI 容器", "Linux 应用沙盒", "环境克隆与快照"],
      requiredForEn: ["Multi-instance GUI Containers", "Linux App Sandbox", "Snapshots"],
      ...(fallbackClientVer ? { version: fallbackClientVer } : {}),
      path: binPath,
      detail: `已安装客户端${fallbackClientVer ? ` (${fallbackClientVer})` : ""}，但后台容器引擎当前未启动。`,
      detailEn: `CLI installed${fallbackClientVer ? ` (${fallbackClientVer})` : ""}, but the background daemon is not running.`,
      remedy: "启动 Docker Desktop（或 Podman Machine）后点击「重新检测」即可解锁多实例容器。",
      remedyEn: "Start Docker Desktop (or Podman Machine) and click Re-check.",
      checkedAt: Date.now(),
      durationMs: Date.now() - t0,
    };
  }

  private async probeWsl2(timeoutMs: number): Promise<CapabilityCheckItem> {
    const t0 = Date.now();
    if (process.platform !== "win32") {
      return {
        id: "wsl2",
        category: "containers_vm",
        name: "WSL2 轻量 Linux 沙盒",
        nameEn: "WSL2 Lightweight Linux Sandbox",
        status: "unsupported",
        requiredFor: ["免 Docker 隐身 GUI 沙盒", "Linux 工具链运行"],
        requiredForEn: ["Docker-free GUI Sandbox", "Linux Toolchain"],
        detail: "仅适用于 Windows 宿主机；当前系统可直接使用原生环境或容器。",
        detailEn: "Windows-only subsystem; native Linux/macOS runtime applies here.",
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    const binPath = resolveBinaryPath(["wsl.exe"]);
    if (!binPath) {
      return {
        id: "wsl2",
        category: "containers_vm",
        name: "WSL2 轻量 Linux 沙盒",
        nameEn: "WSL2 Lightweight Linux Sandbox",
        status: "missing",
        requiredFor: ["免 Docker 隐身 GUI 沙盒", "Linux 工具链运行"],
        requiredForEn: ["Docker-free GUI Sandbox", "Linux Toolchain"],
        detail: "未检测到 wsl.exe。",
        detailEn: "wsl.exe not found on this Windows host.",
        remedy: "在管理员终端运行 `wsl --install` 即可启用免 Docker 轻量 Linux GUI 沙盒。",
        remedyEn: "Run `wsl --install` in an elevated terminal to enable WSL2.",
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    const listRes = await runCommandSafe(binPath, ["-l", "-v"], timeoutMs, "utf16le");
    const lines = listRes.stdout
      .split(/\r?\n/)
      .map((l) => l.replace(/^\*\s*/, "").trim())
      .filter((l) => l && !/^NAME\s+STATE/i.test(l));

    const distros: Array<{ name: string; state: string; version: string }> = [];
    for (const line of lines) {
      const m = line.match(/^(\S+)\s+(\S+)\s+(\d+)$/);
      if (m) {
        distros.push({ name: m[1]!, state: m[2]!, version: m[3]! });
      }
    }
    const usableWsl2 = distros.filter((d) => d.version === "2" && !/^docker-desktop/i.test(d.name));
    const anyWsl2 = distros.filter((d) => d.version === "2");

    if (usableWsl2.length > 0) {
      const names = usableWsl2.map((d) => `${d.name}(${d.state})`).join("、");
      return {
        id: "wsl2",
        category: "containers_vm",
        name: "WSL2 轻量 Linux 沙盒",
        nameEn: "WSL2 Lightweight Linux Sandbox",
        status: "ready",
        requiredFor: ["免 Docker 隐身 GUI 沙盒", "Linux 工具链运行"],
        requiredForEn: ["Docker-free GUI Sandbox", "Linux Toolchain"],
        version: `WSL2 · ${usableWsl2.length} 发行版`,
        path: binPath,
        detail: `已检测到可用 WSL2 发行版：${names}。无需启动 Docker Desktop 即可运行轻量 GUI 沙盒。`,
        detailEn: `WSL2 distro(s) ready: ${names}. Can host lightweight GUI sandbox without Docker Desktop.`,
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    if (anyWsl2.length > 0) {
      return {
        id: "wsl2",
        category: "containers_vm",
        name: "WSL2 轻量 Linux 沙盒",
        nameEn: "WSL2 Lightweight Linux Sandbox",
        status: "stopped",
        requiredFor: ["免 Docker 隐身 GUI 沙盒", "Linux 工具链运行"],
        requiredForEn: ["Docker-free GUI Sandbox", "Linux Toolchain"],
        version: "WSL2 (仅 docker-desktop)",
        path: binPath,
        detail: "WSL2 内核已就绪，但尚无独立 Ubuntu 等通用发行版。",
        detailEn: "WSL2 kernel is installed, but no general-purpose Linux distro (e.g. Ubuntu) is installed.",
        remedy: "运行 `wsl --install -d Ubuntu` 即可获得免 Docker 轻量沙盒。",
        remedyEn: "Run `wsl --install -d Ubuntu` for a Docker-free sandbox.",
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    return {
      id: "wsl2",
      category: "containers_vm",
      name: "WSL2 轻量 Linux 沙盒",
      nameEn: "WSL2 Lightweight Linux Sandbox",
      status: "missing",
      requiredFor: ["免 Docker 隐身 GUI 沙盒", "Linux 工具链运行"],
      requiredForEn: ["Docker-free GUI Sandbox", "Linux Toolchain"],
      path: binPath,
      detail: "已找到 wsl.exe，但尚未安装任何 WSL2 发行版。",
      detailEn: "wsl.exe exists, but no WSL2 distributions are installed yet.",
      remedy: "运行 `wsl --install -d Ubuntu` 即可启用。",
      remedyEn: "Run `wsl --install -d Ubuntu` to install.",
      checkedAt: Date.now(),
      durationMs: Date.now() - t0,
    };
  }

  private async probeVmHypervisor(osCaption: string, timeoutMs: number): Promise<CapabilityCheckItem> {
    const t0 = Date.now();
    const isWinHome = process.platform === "win32" && /Home|家庭/i.test(osCaption);

    const candidates: Array<{ label: string; paths: string[]; cmd?: string }> =
      process.platform === "win32"
        ? [
            {
              label: "VMware Workstation",
              paths: [
                "C:\\Program Files (x86)\\VMware\\VMware Workstation\\vmrun.exe",
                "C:\\Program Files\\VMware\\VMware Workstation\\vmrun.exe",
              ],
              cmd: "vmrun.exe",
            },
            {
              label: "VirtualBox",
              paths: ["C:\\Program Files\\Oracle\\VirtualBox\\VBoxManage.exe"],
              cmd: "VBoxManage.exe",
            },
            {
              label: "Windows Sandbox",
              paths: ["C:\\Windows\\System32\\WindowsSandbox.exe"],
              cmd: "WindowsSandbox.exe",
            },
            {
              label: "Hyper-V",
              paths: ["C:\\Windows\\System32\\vmconnect.exe"],
              cmd: "vmconnect.exe",
            },
            {
              label: "QEMU",
              paths: ["C:\\Program Files\\qemu\\qemu-system-x86_64.exe"],
              cmd: "qemu-system-x86_64.exe",
            },
          ]
        : [
            { label: "QEMU", paths: [], cmd: "qemu-system-x86_64" },
            { label: "VirtualBox", paths: [], cmd: "VBoxManage" },
          ];

    const found: Array<{ label: string; path: string }> = [];
    for (const c of candidates) {
      const existing = c.paths.find((p) => existsSync(p));
      if (existing) {
        found.push({ label: c.label, path: existing });
        continue;
      }
      if (c.cmd) {
        const resolved = resolveBinaryPath([c.cmd]);
        if (resolved) found.push({ label: c.label, path: resolved });
      }
    }

    if (found.length > 0) {
      return {
        id: "vm-hypervisor",
        category: "containers_vm",
        name: "虚拟机 / Windows 沙盒引擎",
        nameEn: "VM Hypervisor / Windows Sandbox",
        status: "ready",
        requiredFor: ["Windows 闭源软件 100% 物理隔离", "完整桌面快照回滚"],
        requiredForEn: ["Isolated Windows .exe Apps", "Full VM Snapshots"],
        version: found.map((f) => f.label).join(" + "),
        path: found[0]!.path,
        detail: `检测到本机虚拟化引擎：${found.map((f) => f.label).join("、")}。`,
        detailEn: `Detected local hypervisor(s): ${found.map((f) => f.label).join(", ")}.`,
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    if (isWinHome) {
      return {
        id: "vm-hypervisor",
        category: "containers_vm",
        name: "虚拟机 / Windows 沙盒引擎",
        nameEn: "VM Hypervisor / Windows Sandbox",
        status: "unsupported",
        requiredFor: ["Windows 闭源软件 100% 物理隔离", "完整桌面快照回滚"],
        requiredForEn: ["Isolated Windows .exe Apps", "Full VM Snapshots"],
        detail: "当前系统为 Windows 家庭版，不包含微软内置 Hyper-V Manager 与 Windows Sandbox，且未检测到第三方虚拟机。",
        detailEn: "Windows Home edition excludes built-in Hyper-V / Windows Sandbox and no third-party VM engine was detected.",
        remedy: "如需完全隔离运行 Windows 闭源软件，可安装个人免费版 VMware Workstation / VirtualBox，或通过 Remote Worker 接入远端主机。",
        remedyEn: "Install free VMware Workstation / VirtualBox for local Windows VMs, or connect a Remote Worker.",
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }

    return {
      id: "vm-hypervisor",
      category: "containers_vm",
      name: "虚拟机 / Windows 沙盒引擎",
      nameEn: "VM Hypervisor / Windows Sandbox",
      status: "missing",
      requiredFor: ["Windows 闭源软件 100% 物理隔离", "完整桌面快照回滚"],
      requiredForEn: ["Isolated Windows .exe Apps", "Full VM Snapshots"],
      detail: "未检测到 Hyper-V / Windows Sandbox / VMware / VirtualBox / QEMU。",
      detailEn: "No VM hypervisor (Hyper-V, Sandbox, VMware, VirtualBox, QEMU) detected.",
      remedy: "在「启用或关闭 Windows 功能」中开启 Hyper-V / Windows Sandbox，或安装 VMware / VirtualBox。",
      remedyEn: "Enable Hyper-V / Windows Sandbox in Windows Features, or install VMware / VirtualBox.",
      checkedAt: Date.now(),
      durationMs: Date.now() - t0,
    };
  }

  private async probeNodeJs(): Promise<CapabilityCheckItem> {
    const t0 = Date.now();
    return {
      id: "nodejs",
      category: "core_runtimes",
      name: "Node.js 运行时",
      nameEn: "Node.js Runtime",
      status: "ready",
      requiredFor: ["方解石核心守护进程", "MCP STDIO 桥接", "JS/TS 脚本节点"],
      requiredForEn: ["Calcite Daemon", "MCP STDIO Bridge", "JS/TS Script Nodes"],
      version: process.version,
      path: process.execPath,
      detail: `当前守护进程运行于 Node.js ${process.version}（${process.arch}）。`,
      detailEn: `Daemon is running on Node.js ${process.version} (${process.arch}).`,
      checkedAt: Date.now(),
      durationMs: Date.now() - t0,
    };
  }

  private async probeGit(timeoutMs: number): Promise<CapabilityCheckItem> {
    const t0 = Date.now();
    const binPath = resolveBinaryPath(["git"]);
    if (!binPath) {
      return {
        id: "git",
        category: "core_runtimes",
        name: "Git 版本控制与 Worktree",
        nameEn: "Git & Worktree Isolation",
        status: "missing",
        requiredFor: ["并行节点 Worktree 隔离", "版本存档与回滚快照"],
        requiredForEn: ["Parallel Worktree Isolation", "Version Snapshots"],
        detail: "未检测到 git 可执行文件，并行分支将退化为目录拷贝模式。",
        detailEn: "git not found; parallel branches will fall back to copy mode.",
        remedy: "安装 Git for Windows 并加入 PATH 后重新检测。",
        remedyEn: "Install Git and add it to PATH, then re-check.",
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }
    const verRes = await runCommandSafe(binPath, ["--version"], timeoutMs);
    const version = verRes.stdout.match(/(\d+\.\d+\.\d+(?:\.\S+)?)/)?.[1];
    return {
      id: "git",
      category: "core_runtimes",
      name: "Git 版本控制与 Worktree",
      nameEn: "Git & Worktree Isolation",
      status: "ready",
      requiredFor: ["并行节点 Worktree 隔离", "版本存档与回滚快照"],
      requiredForEn: ["Parallel Worktree Isolation", "Version Snapshots"],
      ...(version ? { version } : {}),
      path: binPath,
      detail: `Git ${version ?? ""} 就绪，支持分支 worktree 隔离与自动快照。`,
      detailEn: `Git ${version ?? ""} is ready for worktree isolation and snapshots.`,
      checkedAt: Date.now(),
      durationMs: Date.now() - t0,
    };
  }

  private async probePython(timeoutMs: number): Promise<CapabilityCheckItem> {
    const t0 = Date.now();
    const binPath = resolveBinaryPath(["python", "python3", "py"]);
    if (!binPath) {
      return {
        id: "python",
        category: "core_runtimes",
        name: "Python 运行时",
        nameEn: "Python Runtime",
        status: "missing",
        requiredFor: ["Python 脚本节点", "uvx 类 MCP 服务", "本地自动化脚本"],
        requiredForEn: ["Python Script Nodes", "uvx MCP Servers", "Automation Scripts"],
        detail: "未在 PATH 中检测到 Python。",
        detailEn: "Python not found in PATH.",
        remedy: "可选安装 Python 3.10+ 或 uv（用于运行 Python 脚本与 uvx MCP）。",
        remedyEn: "Optionally install Python 3.10+ or uv for Python scripts and uvx MCPs.",
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }
    const verRes = await runCommandSafe(binPath, ["--version"], timeoutMs);
    const version = (verRes.stdout || verRes.stderr).match(/Python\s+([\d.]+)/i)?.[1];
    return {
      id: "python",
      category: "core_runtimes",
      name: "Python 运行时",
      nameEn: "Python Runtime",
      status: "ready",
      requiredFor: ["Python 脚本节点", "uvx 类 MCP 服务", "本地自动化脚本"],
      requiredForEn: ["Python Script Nodes", "uvx MCP Servers", "Automation Scripts"],
      ...(version ? { version } : {}),
      path: binPath,
      detail: `Python ${version ?? ""} 已就绪。`,
      detailEn: `Python ${version ?? ""} is ready.`,
      checkedAt: Date.now(),
      durationMs: Date.now() - t0,
    };
  }

  private async probePnpm(timeoutMs: number): Promise<CapabilityCheckItem> {
    const t0 = Date.now();
    const binPath = resolveBinaryPath(["pnpm", "npx"]);
    if (!binPath) {
      return {
        id: "pnpm",
        category: "core_runtimes",
        name: "JS 包管理与 npx 运行器",
        nameEn: "JS Package Manager & npx Runner",
        status: "missing",
        requiredFor: ["npx 类 MCP 服务器拉起", "前端/Node 工程构建"],
        requiredForEn: ["npx MCP Servers", "Node/Web Builds"],
        detail: "未检测到 pnpm 或 npx。",
        detailEn: "Neither pnpm nor npx found in PATH.",
        remedy: "确保 Node.js / Corepack 已加入系统 PATH。",
        remedyEn: "Ensure Node.js / Corepack is on your PATH.",
        checkedAt: Date.now(),
        durationMs: Date.now() - t0,
      };
    }
    const isCmdShim = process.platform === "win32" && /\.(cmd|bat)$/i.test(binPath);
    const verRes = isCmdShim
      ? await runCommandSafe("cmd.exe", ["/c", binPath, "--version"], timeoutMs)
      : await runCommandSafe(binPath, ["--version"], timeoutMs);
    const version = verRes.stdout.match(/(\d+\.\d+\.\d+)/)?.[1];
    const isPnpm = /pnpm/i.test(binPath);
    return {
      id: "pnpm",
      category: "core_runtimes",
      name: "JS 包管理与 npx 运行器",
      nameEn: "JS Package Manager & npx Runner",
      status: "ready",
      requiredFor: ["npx 类 MCP 服务器拉起", "前端/Node 工程构建"],
      requiredForEn: ["npx MCP Servers", "Node/Web Builds"],
      ...(version ? { version: `${isPnpm ? "pnpm" : "npx"} ${version}` } : {}),
      path: binPath,
      detail: `${isPnpm ? "pnpm" : "npx"} ${version ?? ""} 就绪，可直接拉起社区 MCP 服务与构建任务。`,
      detailEn: `${isPnpm ? "pnpm" : "npx"} ${version ?? ""} is ready for MCP servers and builds.`,
      checkedAt: Date.now(),
      durationMs: Date.now() - t0,
    };
  }
}
