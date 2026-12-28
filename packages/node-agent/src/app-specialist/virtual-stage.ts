/**
 * @calcite/node-agent/app-specialist —— Windows 虚拟副屏舞台与防打扰管理器（VirtualStageManager）。
 *
 * 解决四大痛点：
 * 1. **自动拉起（Auto-Launch）**：目标应用未运行时，按 `launchTarget`（.exe 或 UWP AUMID）自动拉起；
 * 2. **虚拟副屏舞台 + 尺寸归一化**：检测到虚拟副屏/扩展副屏时将应用窗口热移入虚拟副屏并锁死固定画幅（如 1280×800），
 *    无副屏时自动归一化为固定尺寸，使窗口内相对坐标 `(rx, ry)` 肌肉记忆彻底免疫位置/大小变化；
 * 3. **键鼠空闲礼让 + 无感还原**：前台写操作前通过 Win32 `GetLastInputInfo` 等待用户停手（默认 1.5s），
 *    并在操作结束后毫秒级恢复前台焦点窗口与物理鼠标光标原位；
 * 4. **动态清理回收**：拉回主屏、退出守护进程或触发急停时，自动将所有停泊窗口归还主屏可见区并清空舞台记录，
 *    同时监测 Windows `GraphicsDrivers\Configuration` 中虚拟显示器残留连接记录数量。
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type {
  AppSpecialistInteractInput,
  AppSpecialistInteractResult,
  AppSpecialistProbeInput,
  AppSpecialistProfile,
  HostDiscoverableApp,
  HostDisplayInfo,
  StagedWindowRecord,
} from "@calcite/contract";
import { DEFAULT_STAGE_CONFIG } from "./store.ts";
import { encodePs, ParsecVddController, type ParsecVddDriverStatus } from "./parsec-vdd-controller.ts";
import { Win32InputWorker } from "./win32-input-worker.ts";
import { HostInputArbiter } from "./host-input-arbiter.ts";

const execFileAsync = promisify(execFile);

const VIRTUAL_DISPLAY_HINT_RE =
  /virtual\s*display|iddsample|parsec|sudomaker|amyuni|spacedesk|indirect\s*display|mttvdd|vdd|luminon/i;

export interface FocusCursorSnapshot {
  hwnd: number;
  cursorX: number;
  cursorY: number;
}

export interface HostDisplayDiscoveryResult {
  displays: HostDisplayInfo[];
  virtualDisplayCount: number;
  staleVirtualRegCount: number;
}

export interface WindowProbeInfo {
  hwnd: number;
  pid: number;
  title: string;
  processName: string;
  rect: { x: number; y: number; width: number; height: number };
}

export interface DisplayCaptureResult {
  ok: boolean;
  display?: HostDisplayInfo;
  width?: number;
  height?: number;
  savedPath?: string;
  imageBase64?: string;
  mimeType?: string;
  detail: string;
  error?: string;
}

async function runPowerShellJson<T>(script: string, timeoutMs = 8000): Promise<T | null> {
  if (process.platform !== "win32") return null;
  try {
    const dpiPreamble = `
try {
  Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class CalciteDpi { [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx); }' -ErrorAction SilentlyContinue
  [CalciteDpi]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null
} catch {}
`;
    const wrapped = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n${dpiPreamble}\n${script}`;
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodePs(wrapped)],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
    );
    const trimmed = String(stdout ?? "").trim();
    if (!trimmed) return null;
    const lastBrace = Math.max(trimmed.lastIndexOf("}"), trimmed.lastIndexOf("]"));
    const firstBrace = (() => {
      const iObj = trimmed.indexOf("{");
      const iArr = trimmed.indexOf("[");
      if (iObj >= 0 && iArr >= 0) return Math.min(iObj, iArr);
      return Math.max(iObj, iArr);
    })();
    if (firstBrace < 0 || lastBrace < firstBrace) return null;
    return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as T;
  } catch {
    return null;
  }
}

export interface VirtualStageManagerOptions {
  agentDir: string;
  /** 可选测试注入（绕过宿主机 Win32 PowerShell 调用）。 */
  platform?: NodeJS.Platform;
  /** 全局宿主机物理输入时间片仲裁锁（与 AI 专员 cua-driver 前台输入共享，防多黑盒应用抢光标）。 */
  inputArbiter?: HostInputArbiter;
}

export class VirtualStageManager {
  private readonly statePath: string;
  private readonly platform: NodeJS.Platform;
  private readonly staged = new Map<string, StagedWindowRecord>();
  private readonly lastHwndByApp = new Map<string, number>();
  private readonly inputWorker = new Win32InputWorker();
  private displayCache: { result: HostDisplayDiscoveryResult; expiresAt: number } | null = null;
  private displayInflight: Promise<HostDisplayDiscoveryResult> | null = null;
  readonly inputArbiter: HostInputArbiter;
  readonly vdd: ParsecVddController;

  constructor(opts: VirtualStageManagerOptions) {
    this.statePath = join(opts.agentDir, "virtual-stage-state.json");
    this.platform = opts.platform ?? process.platform;
    this.inputArbiter = opts.inputArbiter ?? new HostInputArbiter();
    this.vdd = new ParsecVddController({ platform: this.platform });
    this.loadPersisted();
  }

  private invalidateDisplayCache(): void {
    this.displayCache = null;
  }

  getVddStatus(): Promise<ParsecVddDriverStatus> {
    return this.vdd.getStatus();
  }

  async mountVirtualDisplay(): Promise<{ ok: boolean; index?: number; detail: string; error?: string }> {
    this.invalidateDisplayCache();
    return this.vdd.mountVirtualDisplay();
  }

  async unmountVirtualDisplay(): Promise<{ ok: boolean; unmounted: boolean; detail: string }> {
    this.invalidateDisplayCache();
    // 拔屏前务必先把所有停泊在虚拟副屏的窗口安全拉回主屏，彻底杜绝幽灵窗口
    for (const rec of [...this.staged.values()]) {
      if (rec.onVirtualDisplay) {
        await this.unstageWindow(rec.appId, false);
      }
    }
    return this.vdd.unmountVirtualDisplay();
  }

  launchVddInstaller(): Promise<{ ok: boolean; detail: string; error?: string }> {
    return this.vdd.launchDriverInstaller();
  }

  cleanVddRegistryRecords(): Promise<{ ok: boolean; removedCount: number; detail: string; error?: string }> {
    this.invalidateDisplayCache();
    return this.vdd.cleanStaleRegistryRecords();
  }

  private loadPersisted(): void {
    if (!existsSync(this.statePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf8")) as {
        records?: StagedWindowRecord[];
      };
      if (Array.isArray(parsed.records)) {
        for (const r of parsed.records) {
          if (r && typeof r.appId === "string" && typeof r.hwnd === "number") {
            this.staged.set(r.appId, r);
          }
        }
      }
    } catch (err) {
      console.debug("[virtual-stage] loadPersisted state cache skipped:", err);
    }
  }

  private persist(): void {
    if (this.staged.size === 0) {
      try {
        if (existsSync(this.statePath)) rmSync(this.statePath, { force: true });
      } catch (err) {
        console.debug("[virtual-stage] remove empty stage state failed:", err);
      }
      return;
    }
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ records: [...this.staged.values()] }, null, 2), "utf8");
      renameSync(tmp, this.statePath);
    } catch (err) {
      console.debug("[virtual-stage] persist stage state failed:", err);
    }
  }

  getStagedRecord(appId: string): StagedWindowRecord | undefined {
    const found = this.staged.get(appId);
    return found ? structuredClone(found) : undefined;
  }

  listStagedRecords(): StagedWindowRecord[] {
    return [...this.staged.values()].map((r) => structuredClone(r));
  }

  /** 枚举宿主机全部显示器 + 识别虚拟副屏驱动 + 统计注册表残留虚拟显示器连接记录（15s 短缓存 + 在途合并）。 */
  async listDisplays(opts?: { refresh?: boolean }): Promise<HostDisplayDiscoveryResult> {
    if (this.platform !== "win32") {
      return { displays: [], virtualDisplayCount: 0, staleVirtualRegCount: 0 };
    }
    const now = Date.now();
    if (!opts?.refresh && this.displayCache && this.displayCache.expiresAt > now) {
      return structuredClone(this.displayCache.result);
    }
    if (this.displayInflight) {
      return structuredClone(await this.displayInflight);
    }
    const ps = `
Add-Type -AssemblyName System.Windows.Forms
$pnp = @()
try {
  $pnp = @(Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue | ForEach-Object { (Get-ItemProperty $_.PSPath -Name DriverDesc -ErrorAction SilentlyContinue).DriverDesc } | Where-Object { $_ })
} catch {}
if ($pnp.Count -eq 0) {
  try { $pnp = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | ForEach-Object { $_.Name }) } catch {}
}
$hasVirtualAdapter = ($pnp | Where-Object { $_ -match 'Virtual Display|IddSample|Parsec|SudoMaker|Amyuni|Spacedesk|Indirect|VDD' }).Count -gt 0
$staleReg = 0
try {
  $cfgPath = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers\\Configuration'
  if (Test-Path $cfgPath) {
    $keys = Get-ChildItem $cfgPath -ErrorAction SilentlyContinue | ForEach-Object { $_.PSChildName }
    $staleReg = @($keys | Where-Object { $_ -match 'SIMULATED|NOEDID|LNM|PARSEC|VDD|IDD|MTT' }).Count
  }
} catch {}
$screens = @([System.Windows.Forms.Screen]::AllScreens)
$idx = 0
$out = @()
foreach ($s in $screens) {
  $idx++
  $isVirt = (-not $s.Primary) -and $hasVirtualAdapter
  $out += [PSCustomObject]@{
    id = "display-$idx"
    deviceName = $s.DeviceName
    friendlyName = if ($s.Primary) { "主显示器 ($($s.Bounds.Width)x$($s.Bounds.Height))" } elseif ($isVirt) { "虚拟副屏 ($($s.Bounds.Width)x$($s.Bounds.Height))" } else { "扩展副屏 #$idx ($($s.Bounds.Width)x$($s.Bounds.Height))" }
    isPrimary = [bool]$s.Primary
    isVirtual = [bool]$isVirt
    bounds = @{ x = $s.Bounds.X; y = $s.Bounds.Y; width = $s.Bounds.Width; height = $s.Bounds.Height }
    workArea = @{ x = $s.WorkingArea.X; y = $s.WorkingArea.Y; width = $s.WorkingArea.Width; height = $s.WorkingArea.Height }
  }
}
@{ displays = $out; hasVirtualAdapter = $hasVirtualAdapter; adapters = $pnp; staleVirtualRegCount = $staleReg } | ConvertTo-Json -Depth 6 -Compress
`;
    const work = (async (): Promise<HostDisplayDiscoveryResult> => {
      const data = await runPowerShellJson<{
        displays?: HostDisplayInfo[];
        hasVirtualAdapter?: boolean;
        adapters?: string[];
        staleVirtualRegCount?: number;
      }>(ps, 10000);

      const displays = Array.isArray(data?.displays) ? data!.displays : [];
      const virtualDisplayCount = displays.filter((d) => d.isVirtual).length;
      const adapterHasVirtual = (data?.adapters ?? []).some((n) => VIRTUAL_DISPLAY_HINT_RE.test(String(n)));
      const result: HostDisplayDiscoveryResult = {
        displays,
        virtualDisplayCount: virtualDisplayCount > 0 ? virtualDisplayCount : adapterHasVirtual && displays.length > 1 ? 1 : 0,
        staleVirtualRegCount: Number(data?.staleVirtualRegCount ?? 0),
      };
      this.displayCache = { result, expiresAt: Date.now() + 15_000 };
      return result;
    })();
    this.displayInflight = work;
    try {
      return structuredClone(await work);
    } finally {
      if (this.displayInflight === work) this.displayInflight = null;
    }
  }

  /** 读取宿主机距离上次物理鼠标/键盘输入的空闲毫秒数（Win32 GetLastInputInfo）。 */
  async getHostIdleTimeMs(): Promise<number> {
    if (this.platform !== "win32") return 999_999;
    const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
public static class IdleProbe {
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  public static uint GetIdleMs() {
    LASTINPUTINFO info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(info);
    if (!GetLastInputInfo(ref info)) return 0;
    return unchecked((uint)Environment.TickCount - info.dwTime);
  }
}
"@
@{ idleMs = [IdleProbe]::GetIdleMs() } | ConvertTo-Json -Compress
`;
    const res = await runPowerShellJson<{ idleMs?: number }>(ps, 3000);
    return typeof res?.idleMs === "number" ? res.idleMs : 999_999;
  }

  /** 键鼠空闲礼让：检测到用户正在活跃打字/拖鼠标时短暂等待停手，避免抢焦点打断工作。 */
  async waitForHostIdle(opts: {
    minIdleMs: number;
    maxWaitMs?: number;
    signal?: AbortSignal;
  }): Promise<{ yieldedMs: number; idleMs: number }> {
    const minIdleMs = Math.max(0, opts.minIdleMs);
    const maxWaitMs = Math.max(minIdleMs, opts.maxWaitMs ?? 6000);
    if (minIdleMs <= 0 || this.platform !== "win32") {
      return { yieldedMs: 0, idleMs: minIdleMs };
    }
    const started = Date.now();
    let idleMs = await this.getHostIdleTimeMs();
    while (idleMs < minIdleMs && Date.now() - started < maxWaitMs) {
      if (opts.signal?.aborted) break;
      await new Promise((r) => setTimeout(r, 250));
      idleMs = await this.getHostIdleTimeMs();
    }
    return { yieldedMs: Date.now() - started, idleMs };
  }

  /** 快照当前前台焦点窗口与鼠标光标位置，用于操作后毫秒级无感还原。 */
  async snapshotFocusAndCursor(): Promise<FocusCursorSnapshot | null> {
    if (this.platform !== "win32") return null;
    const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public struct POINT_S { public int X; public int Y; }
public static class SnapProbe {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT_S pt);
  public static long Fg() { return GetForegroundWindow().ToInt64(); }
  public static int[] Pt() { POINT_S p; GetCursorPos(out p); return new int[]{ p.X, p.Y }; }
}
"@
$pt = [SnapProbe]::Pt()
@{ hwnd = [SnapProbe]::Fg(); cursorX = $pt[0]; cursorY = $pt[1] } | ConvertTo-Json -Compress
`;
    const res = await runPowerShellJson<FocusCursorSnapshot>(ps, 3000);
    return res && typeof res.hwnd === "number" ? res : null;
  }

  async restoreFocusAndCursor(snap: FocusCursorSnapshot | null): Promise<void> {
    if (!snap || this.platform !== "win32") return;
    const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class RestoreProbe {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
}
"@
[RestoreProbe]::SetCursorPos(${Math.round(snap.cursorX)}, ${Math.round(snap.cursorY)}) | Out-Null
if (${Math.round(snap.hwnd)} -gt 0) {
  [RestoreProbe]::SetForegroundWindow([IntPtr]${Math.round(snap.hwnd)}) | Out-Null
}
@{ ok = $true } | ConvertTo-Json -Compress
`;
    await runPowerShellJson(ps, 3000);
  }

  /** 判断窗口是否为方解石自身或 Windows 系统壳噪点（严禁被建档探测误认领为目标应用）。 */
  private isProtectedOrNoiseWindow(win: WindowProbeInfo, allowedHintLower: string): boolean {
    const p = (win.processName || "").trim().toLowerCase();
    const t = (win.title || "").trim().toLowerCase();
    if (
      /^(textinputhost|shellexperiencehost|searchhost|startmenuexperiencehost|lockapp|dwm|powershell|pwsh|conhost|progman)$/.test(
        p,
      )
    ) {
      return true;
    }
    const isCalciteSelf = (p === "electron" || p === "calcite") && (t.includes("方解石") || t.includes("calcite"));
    if (isCalciteSelf && !allowedHintLower.includes("calcite") && !allowedHintLower.includes("方解石")) {
      return true;
    }
    if (p === "antigravity" && !allowedHintLower.includes("antigravity")) {
      return true;
    }
    return false;
  }

  /** 按给定候选列表与匹配提示打分，选出最匹配的目标窗口。 */
  private pickBestWindow(
    wins: WindowProbeInfo[],
    processHint: string,
    displayName?: string,
    excludeProtected = false,
  ): WindowProbeInfo | null {
    const h = processHint.trim().toLowerCase();
    const d = (displayName ?? "").trim().toLowerCase();
    const allowed = `${h} ${d}`;
    let best: WindowProbeInfo | null = null;
    let bestScore = -1;

    for (const w of wins) {
      if (excludeProtected && this.isProtectedOrNoiseWindow(w, allowed)) continue;
      const pLower = (w.processName || "").toLowerCase();
      const tLower = (w.title || "").toLowerCase();
      const hay = `${pLower} ${tLower}`;
      let score = 0;
      if (h) {
        if (pLower === h) score += 20;
        else if (pLower.includes(h) || h.includes(pLower && pLower.length >= 3 ? pLower : "\0")) score += 13;
        else if (hay.includes(h)) score += 8;
      }
      if (d) {
        const dClean = d.replace(/专员$/u, "").trim();
        if (dClean && (tLower === dClean || pLower === dClean)) score += 12;
        else if (dClean && hay.includes(dClean)) score += 6;
      }
      if (score > 0) {
        score += Math.min(4, Math.floor((w.rect.width * w.rect.height) / 250000));
        if (score > bestScore) {
          bestScore = score;
          best = w;
        }
      }
    }
    return best;
  }

  /** 查找目标应用的顶层可见主窗口（走常驻 Win32 桥接 ~25ms，自动解包 UWP ApplicationFrameHost 子进程）。 */
  async findWindow(processHint: string, displayName?: string): Promise<WindowProbeInfo | null> {
    if (this.platform !== "win32") return null;
    try {
      const listed = await this.inputWorker.listWindows();
      if (listed.ok && Array.isArray(listed.windows)) {
        const wins: WindowProbeInfo[] = listed.windows.map((w) => ({
          hwnd: w.hwnd,
          pid: w.pid,
          title: w.title,
          processName: w.processName,
          rect: w.rect,
        }));
        return this.pickBestWindow(wins, processHint, displayName, false);
      }
    } catch (err) {
      console.debug("[virtual-stage] findWindow listWindows failed:", err);
    }
    return null;
  }

  /** 自动拉起应用进程（兼容磁盘 .exe 路径、已知文件夹 {GUID}\*.exe、UWP AUMID 与无叹号 StartMenu AppID）。 */
  async launchTarget(launchTarget: string): Promise<boolean> {
    if (this.platform !== "win32") return false;
    const clean = launchTarget.trim().replace(/^"(.*)"$/, "$1");
    if (!clean) return false;
    const escaped = clean.replace(/'/g, "''");
    const isDiskPath = /^[a-zA-Z]:[\\/]/.test(clean) || clean.startsWith("\\\\");
    const isBareExe = /^[^\\/:\s!]+\.exe$/i.test(clean);
    const useAppsFolder = !isDiskPath && !isBareExe;
    const ps = useAppsFolder
      ? `Start-Process explorer.exe -ArgumentList 'shell:AppsFolder\\${escaped}'; @{ ok = $true } | ConvertTo-Json -Compress`
      : `if (Test-Path '${escaped}') { Start-Process -FilePath '${escaped}'; @{ ok = $true } | ConvertTo-Json -Compress } else { Start-Process '${escaped}'; @{ ok = $true } | ConvertTo-Json -Compress }`;
    const res = await runPowerShellJson<{ ok?: boolean }>(ps, 6000);
    return Boolean(res?.ok);
  }

  /** 将目标窗口移入虚拟副屏/标准画幅舞台（无焦点抢占 SWP_NOACTIVATE），并保存原坐标以便动态清理归还。 */
  async stageWindow(
    profile: AppSpecialistProfile,
  ): Promise<{ ok: boolean; record?: StagedWindowRecord; detail: string; error?: string }> {
    const cfg = profile.stage ?? DEFAULT_STAGE_CONFIG;
    let win = await this.findWindow(profile.processHint, profile.displayName);

    if (!win && cfg.autoLaunch && profile.launchTarget) {
      await this.launchTarget(profile.launchTarget);
      // 严格 14 秒真实墙钟上限，复用常驻 Win32 桥接快速轮询并避开小尺寸 Splash 闪屏
      const deadline = Date.now() + 14_000;
      const started = Date.now();
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 450));
        const candidate = await this.findWindow(profile.processHint, profile.displayName);
        if (candidate && candidate.rect.width >= 260 && candidate.rect.height >= 180) {
          win = candidate;
          break;
        }
        if (candidate && Date.now() - started >= 6_000) {
          win = candidate;
          break;
        }
      }
      if (win) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }

    if (!win) {
      return {
        ok: false,
        detail: `未找到「${profile.displayName}」（进程提示：${profile.processHint}）窗口${profile.launchTarget ? "，且自动拉起超时" : "，请先启动应用或配置启动路径"}。`,
        error: "window_not_found",
      };
    }

    let { displays } = await this.listDisplays();
    // 若已安装 Parsec VDD 驱动且当前系统仅有单屏，移入舞台时自动按需热插拔挂载虚拟副屏并等待桌面拓扑收敛！
    if (cfg.preferVirtualDisplay && displays.length <= 1) {
      const vddSt = await this.vdd.getStatus();
      if (vddSt.driverRunning) {
        if (this.vdd.isMounted()) {
          await this.vdd.unmountVirtualDisplay();
        }
        const mounted = await this.vdd.mountVirtualDisplay();
        if (mounted.ok) {
          for (let attempt = 0; attempt < 4; attempt += 1) {
            ({ displays } = await this.listDisplays());
            if (displays.some((d) => !d.isPrimary)) break;
            await new Promise((r) => setTimeout(r, 450));
          }
        }
      }
    }
    const virtualDisp = displays.find((d) => d.isVirtual);
    const secondaryDisp = displays.find((d) => !d.isPrimary);
    const primaryDisp = displays.find((d) => d.isPrimary) ?? displays[0];

    const targetDisp =
      (cfg.preferVirtualDisplay ? virtualDisp ?? secondaryDisp : undefined) ??
      primaryDisp ?? {
        id: "display-1",
        deviceName: "PRIMARY",
        friendlyName: "Primary",
        isPrimary: true,
        isVirtual: false,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      };

    const targetW = Math.min(cfg.targetWidth, targetDisp.workArea.width);
    const targetH = Math.min(cfg.targetHeight, targetDisp.workArea.height);
    const targetX = targetDisp.workArea.x + Math.max(0, Math.round((targetDisp.workArea.width - targetW) / 2));
    const targetY = targetDisp.workArea.y + Math.max(0, Math.round((targetDisp.workArea.height - targetH) / 2));

    // 两段式跨 DPI 移动（防 Qt5/Electron 收到 WM_DPICHANGED 后自动缩放回弹），并实时回读验证最终坐标
    const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public struct RECT_M { public int Left; public int Top; public int Right; public int Bottom; }
public static class WinMover {
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT_M rect);
}
"@
$h = [IntPtr]${win.hwnd}
if ([WinMover]::IsZoomed($h) -or [WinMover]::IsIconic($h)) {
  [WinMover]::ShowWindow($h, 9) | Out-Null
  Start-Sleep -Milliseconds 90
} else {
  [WinMover]::ShowWindow($h, 4) | Out-Null
}
$ok1 = [WinMover]::SetWindowPos($h, [IntPtr]::Zero, ${targetX}, ${targetY}, ${targetW}, ${targetH}, 0x0014)
Start-Sleep -Milliseconds 180
$ok2 = [WinMover]::SetWindowPos($h, [IntPtr]::Zero, ${targetX}, ${targetY}, ${targetW}, ${targetH}, 0x0014)
Start-Sleep -Milliseconds 60
$r = New-Object RECT_M
[WinMover]::GetWindowRect($h, [ref]$r) | Out-Null
@{
  ok = ([bool]$ok1 -or [bool]$ok2)
  rect = @{ x = $r.Left; y = $r.Top; width = ($r.Right - $r.Left); height = ($r.Bottom - $r.Top) }
} | ConvertTo-Json -Depth 3 -Compress
`;
    const moveRes = await runPowerShellJson<{
      ok?: boolean;
      rect?: { x: number; y: number; width: number; height: number };
    }>(ps, 8000);
    if (!moveRes?.ok) {
      return {
        ok: false,
        detail: `移动「${win.title}」窗口到舞台失败（可能窗口权限更高或已关闭）。`,
        error: "set_window_pos_failed",
      };
    }

    const actualRect = moveRes.rect ?? { x: targetX, y: targetY, width: targetW, height: targetH };
    const centerX = actualRect.x + actualRect.width / 2;
    const centerY = actualRect.y + actualRect.height / 2;
    const landedOnTarget =
      centerX >= targetDisp.bounds.x - 40 &&
      centerX <= targetDisp.bounds.x + targetDisp.bounds.width + 40 &&
      centerY >= targetDisp.bounds.y - 40 &&
      centerY <= targetDisp.bounds.y + targetDisp.bounds.height + 40;
    const actualOnVirtual = !targetDisp.isPrimary && landedOnTarget;

    const prev = this.staged.get(profile.appId);
    const record: StagedWindowRecord = {
      appId: profile.appId,
      hwnd: win.hwnd,
      pid: win.pid,
      title: win.title,
      displayId: actualOnVirtual ? targetDisp.id : (primaryDisp?.id ?? targetDisp.id),
      onVirtualDisplay: actualOnVirtual,
      origRect: prev?.origRect ?? win.rect,
      stagedRect: actualRect,
      stagedAt: Date.now(),
    };
    this.staged.set(profile.appId, record);
    this.persist();

    return {
      ok: true,
      record: structuredClone(record),
      detail: record.onVirtualDisplay
        ? `已将「${win.title}」热移入${targetDisp.isVirtual ? "虚拟副屏" : "扩展副屏"}舞台（实测画幅 ${actualRect.width}×${actualRect.height} @ ${actualRect.x},${actualRect.y}），原主屏位置已记录。`
        : !targetDisp.isPrimary
          ? `窗口「${win.title}」已尝试迁入虚拟副屏但当前坐标仍在 (${actualRect.x}, ${actualRect.y})，可能受窗口自身限制或系统拓扑尚未就绪。`
          : `当前无虚拟副屏，已将「${win.title}」归一化至固定标准画幅 ${actualRect.width}×${actualRect.height}（相对坐标肌肉记忆已锁定）。`,
    };
  }

  /** 将已停泊的窗口安全拉回主屏原始位置，并立即动态清理舞台停泊记录；若已是最后一个副屏窗口则自动拔除虚拟屏。 */
  async unstageWindow(appId: string, autoUnmountIfEmpty = true): Promise<{ ok: boolean; restored: boolean; detail: string }> {
    const rec = this.staged.get(appId);
    if (!rec) {
      return { ok: true, restored: false, detail: `专员「${appId}」当前无停泊记录。` };
    }
    this.staged.delete(appId);
    this.persist();

    if (this.platform !== "win32") {
      return { ok: true, restored: true, detail: `已清理「${appId}」舞台记录。` };
    }

    const { displays } = await this.listDisplays();
    const primary = displays.find((d) => d.isPrimary) ?? displays[0];
    const wa = primary?.workArea ?? { x: 0, y: 0, width: 1920, height: 1040 };
    const safeW = Math.min(Math.max(480, rec.origRect.width), wa.width);
    const safeH = Math.min(Math.max(360, rec.origRect.height), wa.height);
    const safeX = Math.max(wa.x, Math.min(rec.origRect.x, wa.x + wa.width - safeW));
    const safeY = Math.max(wa.y, Math.min(rec.origRect.y, wa.y + wa.height - safeH));

    const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class WinReturner {
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
}
"@
$h = [IntPtr]${rec.hwnd}
$alive = [WinReturner]::IsWindow($h)
if ($alive) {
  [WinReturner]::SetWindowPos($h, [IntPtr]::Zero, ${Math.round(safeX)}, ${Math.round(safeY)}, ${Math.round(safeW)}, ${Math.round(safeH)}, 0x0014) | Out-Null
  Start-Sleep -Milliseconds 160
  [WinReturner]::SetWindowPos($h, [IntPtr]::Zero, ${Math.round(safeX)}, ${Math.round(safeY)}, ${Math.round(safeW)}, ${Math.round(safeH)}, 0x0014) | Out-Null
}
@{ alive = [bool]$alive } | ConvertTo-Json -Compress
`;
    await runPowerShellJson(ps, 8000);

    // 若舞台上已无任何虚拟副屏停泊窗口，自动动态拔除虚拟副屏，不留幽灵副屏！
    let unmountedNote = "";
    if (autoUnmountIfEmpty && this.vdd.isMounted() && ![...this.staged.values()].some((r) => r.onVirtualDisplay)) {
      await this.vdd.unmountVirtualDisplay();
      unmountedNote = " 并已自动拔除闲置虚拟副屏";
    }

    return {
      ok: true,
      restored: true,
      detail: `已将「${rec.title}」安全归还主屏 (${Math.round(safeX)}, ${Math.round(safeY)}, ${Math.round(safeW)}×${Math.round(safeH)}) 并清空舞台记录${unmountedNote}。`,
    };
  }

  /** 捕获指定显示器（默认优先捕获虚拟副屏）的真实画面 PNG（支持 DPI V2 物理多屏坐标，不依赖 cua-driver 单屏限制）。 */
  async captureDisplay(opts?: {
    displayId?: string;
    preferVirtual?: boolean;
    savePath?: string;
    autoMountIfMissing?: boolean;
  }): Promise<DisplayCaptureResult> {
    if (this.platform !== "win32") {
      return { ok: false, detail: "仅 Windows 宿主机支持多屏/虚拟副屏直接截屏。", error: "unsupported_platform" };
    }
    const preferVirtual = opts?.preferVirtual !== false;
    let { displays } = await this.listDisplays();
    if (preferVirtual && displays.length <= 1 && opts?.autoMountIfMissing) {
      const vddSt = await this.vdd.getStatus();
      if (vddSt.driverRunning) {
        const mounted = await this.vdd.mountVirtualDisplay();
        if (mounted.ok) {
          ({ displays } = await this.listDisplays());
        }
      }
    }
    if (displays.length === 0) {
      return { ok: false, detail: "未探测到任何可用显示器。", error: "no_display" };
    }

    let target: HostDisplayInfo | undefined;
    if (opts?.displayId?.trim()) {
      const want = opts.displayId.trim().toLowerCase();
      target = displays.find(
        (d) =>
          d.id.toLowerCase() === want ||
          d.deviceName.toLowerCase() === want ||
          (want === "virtual" && d.isVirtual) ||
          (want === "secondary" && !d.isPrimary) ||
          (want === "primary" && d.isPrimary),
      );
    }
    if (!target) {
      target = preferVirtual
        ? displays.find((d) => d.isVirtual) ?? displays.find((d) => !d.isPrimary)
        : displays.find((d) => d.isPrimary) ?? displays[0];
    }
    if (!target) {
      return {
        ok: false,
        detail: "当前宿主机仅有主显示屏，尚未挂载虚拟副屏或扩展副屏。可先在应用专员面板点击「挂载虚拟副屏」或将窗口移入舞台。",
        error: "virtual_display_not_mounted",
      };
    }

    const outPath = opts?.savePath?.trim()
      ? opts.savePath.trim()
      : join(tmpdir(), `calcite-stage-cap-${process.pid}-${Date.now()}.png`);
    const isTemp = !opts?.savePath?.trim();
    mkdirSync(dirname(outPath), { recursive: true });
    const escapedPath = outPath.replace(/'/g, "''");
    const { x, y, width, height } = target.bounds;

    const ps = `
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap(${Math.round(width)}, ${Math.round(height)})
$gfx = [System.Drawing.Graphics]::FromImage($bmp)
try {
  $gfx.CopyFromScreen(${Math.round(x)}, ${Math.round(y)}, 0, 0, $bmp.Size, [System.Drawing.CopyPixelOperation]::SourceCopy)
  $bmp.Save('${escapedPath}', [System.Drawing.Imaging.ImageFormat]::Png)
  @{ ok = $true; width = $bmp.Width; height = $bmp.Height } | ConvertTo-Json -Compress
} finally {
  $gfx.Dispose()
  $bmp.Dispose()
}
`;
    const res = await runPowerShellJson<{ ok?: boolean; width?: number; height?: number }>(ps, 8000);
    if (!res?.ok || !existsSync(outPath)) {
      return {
        ok: false,
        display: target,
        detail: `捕获显示器「${target.friendlyName}」(${x},${y} ${width}×${height}) 失败。`,
        error: "capture_failed",
      };
    }
    try {
      const buf = readFileSync(outPath);
      const imageBase64 = buf.toString("base64");
      if (isTemp) {
        try {
          rmSync(outPath, { force: true });
        } catch (err) {
          console.debug("[virtual-stage] cleanup temp capture file failed:", err);
        }
      }
      return {
        ok: true,
        display: target,
        width: res.width ?? width,
        height: res.height ?? height,
        ...(isTemp ? {} : { savedPath: outPath }),
        imageBase64,
        mimeType: "image/png",
        detail: `已捕获「${target.friendlyName}」（${target.id} · ${target.deviceName}，区域 ${x},${y} ${width}×${height}）${isTemp ? "" : `，已保存至 ${outPath}`}。`,
      };
    } catch (err) {
      return {
        ok: false,
        display: target,
        detail: `读取截屏文件失败：${err instanceof Error ? err.message : String(err)}`,
        error: "read_capture_failed",
      };
    }
  }

  /** 启动自愈：若上次守护进程异常崩溃遗留了 virtual-stage-state.json 且当前已无活跃虚拟副屏，自动将存活窗口拉回主屏可见区并清理残留文件。 */
  async reconcileStaleOnBoot(): Promise<{ reconciledCount: number }> {
    if (this.platform !== "win32" || this.staged.size === 0) {
      return { reconciledCount: 0 };
    }
    const { displays } = await this.listDisplays();
    if (displays.length <= 1) {
      const res = await this.unstageAll();
      return { reconciledCount: res.restoredCount };
    }
    return { reconciledCount: 0 };
  }

  /** 退出/急停时全量归还所有停泊窗口、动态拔除虚拟副屏并彻底清空舞台状态文件。 */
  async unstageAll(): Promise<{ restoredCount: number }> {
    const ids = [...this.staged.keys()];
    let restoredCount = 0;
    for (const id of ids) {
      const r = await this.unstageWindow(id, false);
      if (r.restored) restoredCount += 1;
    }
    this.staged.clear();
    this.lastHwndByApp.clear();
    this.persist();
    if (this.vdd.isMounted()) {
      await this.vdd.unmountVirtualDisplay().catch(() => {});
    }
    return { restoredCount };
  }

  /** 实例级完全释放：归还全部停泊窗口，并确保本实例持有的 Win32InputWorker 进程与退出监听器被彻底注销（幂等）。 */
  async dispose(): Promise<void> {
    try {
      await this.unstageAll().catch(() => {});
    } finally {
      this.inputWorker.dispose();
    }
  }

  /** 扫描宿主机可启动应用（当前运行窗口 + 开始菜单/UWP Get-StartApps + 注册表 App Paths），供通用专员建档第一步挑选。 */
  async discoverHostApps(query?: string): Promise<HostDiscoverableApp[]> {
    if (this.platform !== "win32") return [];
    const ps = `
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public struct RECT_D { public int Left; public int Top; public int Right; public int Bottom; }
public static class WinListAll {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT_D rect);
  public static List<object> Run() {
    var list = new List<object>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(256);
      GetWindowText(h, sb, 256);
      string title = sb.ToString().Trim();
      if (string.IsNullOrWhiteSpace(title)) return true;
      RECT_D r;
      GetWindowRect(h, out r);
      int w = r.Right - r.Left; int hh = r.Bottom - r.Top;
      if (w < 200 || hh < 120) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      list.Add(new { hwnd = h.ToInt64(), pid = (int)pid, title = title, width = w, height = hh });
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
$running = @()
$seenPid = @{}
foreach ($w in [WinListAll]::Run()) {
  if ($seenPid.ContainsKey($w.pid)) { continue }
  $seenPid[$w.pid] = $true
  $pname = ''
  $exe = ''
  try {
    $p = Get-Process -Id $w.pid -ErrorAction SilentlyContinue
    if ($p) {
      $pname = $p.ProcessName
      try { $exe = $p.MainModule.FileName } catch {}
    }
  } catch {}
  if ($pname -match '^(TextInputHost|ApplicationFrameHost|ShellExperienceHost|SearchHost|StartMenuExperienceHost|SystemSettings)$' -and -not $exe) { continue }
  $running += [PSCustomObject]@{
    name = if ($pname) { $pname } else { $w.title }
    processName = $pname
    windowTitle = $w.title
    exePath = $exe
    hwnd = $w.hwnd
    pid = $w.pid
  }
}
$startApps = @()
try {
  $startApps = @(Get-StartApps -ErrorAction SilentlyContinue | ForEach-Object {
    [PSCustomObject]@{ name = [string]$_.Name; appId = [string]$_.AppID }
  })
} catch {}
$appPaths = @()
foreach ($root in @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths', 'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths')) {
  try {
    if (Test-Path $root) {
      foreach ($k in (Get-ChildItem $root -ErrorAction SilentlyContinue)) {
        $val = (Get-ItemProperty -Path $k.PSPath -ErrorAction SilentlyContinue).'(default)'
        if ($val -and ($val -is [string])) {
          $clean = $val.Trim().Trim('"')
          if ($clean.EndsWith('.exe', [System.StringComparison]::OrdinalIgnoreCase) -and (Test-Path $clean)) {
            $appPaths += [PSCustomObject]@{
              name = [System.IO.Path]::GetFileNameWithoutExtension($k.PSChildName)
              exePath = $clean
            }
          }
        }
      }
    }
  } catch {}
}
@{ running = $running; startApps = $startApps; appPaths = $appPaths } | ConvertTo-Json -Depth 4 -Compress
`;
    const raw = await runPowerShellJson<{
      running?: Array<{ name?: string; processName?: string; windowTitle?: string; exePath?: string }>;
      startApps?: Array<{ name?: string; appId?: string }>;
      appPaths?: Array<{ name?: string; exePath?: string }>;
    }>(ps, 12_000);
    if (!raw) return [];

    const q = (query ?? "").trim().toLowerCase();
    const out: HostDiscoverableApp[] = [];
    const seen = new Set<string>();
    const runningByName = new Map<string, { processName?: string; windowTitle?: string; exePath?: string }>();

    for (const r of raw.running ?? []) {
      const pname = String(r.processName ?? "").trim();
      const title = String(r.windowTitle ?? "").trim();
      const exe = String(r.exePath ?? "").trim();
      if (!pname && !title) continue;
      if (/^(explorer|dwm|shellexperiencehost|startmenuexperiencehost|textinputhost|applicationframehost)$/i.test(pname)) continue;
      if ((pname.toLowerCase() === "electron" || pname.toLowerCase() === "calcite") && /方解石|calcite/i.test(title)) {
        continue;
      }
      const launchTarget = exe || pname;
      const key = `run:${(exe || pname).toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (pname) runningByName.set(pname.toLowerCase(), { processName: pname, windowTitle: title, exePath: exe });
      out.push({
        id: `run:${(pname || title).toLowerCase()}`,
        name: title && title.length <= 42 ? title : pname || title,
        launchTarget,
        source: "running",
        ...(pname ? { processName: pname } : {}),
        ...(title ? { windowTitle: title } : {}),
        ...(exe ? { exePath: exe } : {}),
        isRunning: true,
      });
    }

    for (const s of raw.startApps ?? []) {
      const name = String(s.name ?? "").trim();
      const appId = String(s.appId ?? "").trim();
      if (!name || !appId) continue;
      const key = `start:${appId.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const exeStem = appId.toLowerCase().endsWith(".exe")
        ? appId.split(/[\\/]/).pop()?.replace(/\.exe$/i, "")
        : undefined;
      const appToken = appId.includes("!") ? appId.split("!").pop()?.trim() : appId;
      // 严格仅按精确进程名或 exe 文件名匹配，杜绝把标题碰巧含关键词的无关窗口（如 Antigravity/Chrome 标签页）错绑上来
      const matchedRun =
        (exeStem ? runningByName.get(exeStem.toLowerCase()) : undefined) ??
        (appToken ? runningByName.get(appToken.toLowerCase()) : undefined) ??
        runningByName.get(name.toLowerCase());
      const resolvedExe =
        matchedRun?.exePath ||
        (/^[a-zA-Z]:[\\/]/.test(appId) && appId.toLowerCase().endsWith(".exe") ? appId : undefined);
      out.push({
        id: key,
        name,
        launchTarget: appId,
        source: "start_menu",
        ...(matchedRun?.processName ? { processName: matchedRun.processName } : exeStem ? { processName: exeStem } : {}),
        ...(matchedRun?.windowTitle ? { windowTitle: matchedRun.windowTitle } : {}),
        ...(resolvedExe ? { exePath: resolvedExe } : {}),
        isRunning: Boolean(matchedRun),
      });
    }

    for (const a of raw.appPaths ?? []) {
      const name = String(a.name ?? "").trim();
      const exePath = String(a.exePath ?? "").trim();
      if (!name || !exePath) continue;
      const key = `exe:${exePath.toLowerCase()}`;
      if (seen.has(key) || seen.has(`run:${exePath.toLowerCase()}`)) continue;
      seen.add(key);
      const matchedRun = runningByName.get(name.toLowerCase());
      out.push({
        id: key,
        name,
        launchTarget: exePath,
        source: "app_paths",
        processName: name,
        exePath,
        ...(matchedRun?.windowTitle ? { windowTitle: matchedRun.windowTitle } : {}),
        isRunning: Boolean(matchedRun),
      });
    }

    const filtered = q
      ? out.filter((item) =>
          `${item.name} ${item.processName ?? ""} ${item.windowTitle ?? ""} ${item.launchTarget}`.toLowerCase().includes(q),
        )
      : out;

    filtered.sort((a, b) => {
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      if (a.source !== b.source) {
        const rank = { running: 0, start_menu: 1, app_paths: 2 };
        return rank[a.source] - rank[b.source];
      }
      return a.name.localeCompare(b.name);
    });
    return filtered.slice(0, 160);
  }

  /** 列出当前所有可见顶层桌面窗口快照（复用常驻 Win32 桥接 ~25ms，已自动解包 UWP ApplicationFrameHost 真实子进程）。 */
  private async listVisibleWindowsRaw(): Promise<WindowProbeInfo[]> {
    if (this.platform !== "win32") return [];
    try {
      const res = await this.inputWorker.listWindows();
      if (res.ok && Array.isArray(res.windows)) {
        return res.windows.map((w) => ({
          hwnd: w.hwnd,
          pid: w.pid,
          title: w.title,
          processName: w.processName,
          rect: w.rect,
        }));
      }
    } catch (err) {
      console.debug("[virtual-stage] listVisibleWindowsRaw failed:", err);
    }
    return [];
  }

  /**
   * 通用应用专员试运行探测（建档 Step 2）：
   * 启动目标应用（若已运行则复用）→ 15s 真实墙钟智能等待 + 严格相关性校验（防误认领方解石自身/无关弹窗）
   * → 解包 UWP 真实子进程名 → 停泊虚拟副屏固定画幅 → 直出 1:1 高清首帧。
   */
  async probeAndStageLaunch(input: AppSpecialistProbeInput): Promise<{
    ok: boolean;
    launchedNewProcess: boolean;
    processName?: string;
    pid?: number;
    hwnd?: number;
    windowTitle?: string;
    staged?: StagedWindowRecord;
    imageDataUrl?: string;
    detail: string;
    error?: string;
  }> {
    if (this.platform !== "win32") {
      return {
        ok: false,
        launchedNewProcess: false,
        detail: "仅 Windows 宿主机支持实机试运行探测。",
        error: "unsupported_platform",
      };
    }

    const launchTarget = input.launchTarget.trim();
    const exeStem = launchTarget.toLowerCase().endsWith(".exe")
      ? launchTarget.split(/[\\/]/).pop()?.replace(/\.exe$/i, "") ?? ""
      : launchTarget.includes("!")
        ? launchTarget.split("!").pop() ?? ""
        : "";
    const hint = (input.processHint?.trim() || exeStem || input.displayName?.trim() || "").trim();
    const disp = (input.displayName?.trim() || "").trim();
    const allowedHintLower = `${hint} ${disp} ${launchTarget}`.toLowerCase();

    const beforeWins = await this.listVisibleWindowsRaw();
    const beforeHwnds = new Set(beforeWins.map((w) => w.hwnd));

    // 先检查该应用是否已有可见主窗口（排除方解石自身与系统壳噪点）
    let matched: WindowProbeInfo | null =
      hint || disp ? this.pickBestWindow(beforeWins, hint, disp, true) : null;
    let launchedNewProcess = false;

    if (!matched && launchTarget) {
      const okLaunch = await this.launchTarget(launchTarget);
      if (!okLaunch) {
        return {
          ok: false,
          launchedNewProcess: false,
          detail: `无法启动目标「${launchTarget}」，请检查路径或 UWP AUMID 是否有效。`,
          error: "launch_failed",
        };
      }
      launchedNewProcess = true;
      const startedAt = Date.now();
      const deadline = startedAt + 15_000;

      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 420));
        const curWins = await this.listVisibleWindowsRaw();
        const eligible = curWins.filter(
          (w) =>
            w.rect.width >= 260 &&
            w.rect.height >= 180 &&
            !this.isProtectedOrNoiseWindow(w, allowedHintLower),
        );

        // 优先从新出现的窗口里找与预期应用相关的窗口（杜绝误抓中途浮出的无关软件）
        const freshEligible = eligible.filter((w) => !beforeHwnds.has(w.hwnd));
        const freshMatched = this.pickBestWindow(freshEligible, hint, disp, true);
        if (freshMatched) {
          matched = freshMatched;
          break;
        }

        // 其次检查全量符合提示的窗口（兼容托盘单实例被唤醒后沿用原 HWND）
        const anyMatched = this.pickBestWindow(eligible, hint, disp, true);
        if (anyMatched) {
          matched = anyMatched;
          break;
        }

        // 若 4 秒后仍未通过关键词命中，且存在唯一明显的新启动非受保护主窗口（如未知中文名/英文进程名），才谨慎认领
        if (Date.now() - startedAt >= 4_000 && freshEligible.length > 0) {
          freshEligible.sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height);
          matched = freshEligible[0] ?? null;
          if (matched) break;
        }
      }
      if (matched) {
        await new Promise((r) => setTimeout(r, 550));
      }
    }

    if (!matched) {
      return {
        ok: false,
        launchedNewProcess,
        detail: `已尝试启动「${launchTarget || hint}」，但在 15 秒内未探测到可见主窗口（可能停留在托盘、需要登录或路径不匹配）。`,
        error: "window_not_found_after_launch",
      };
    }

    const tempAppId = input.appId?.trim() || `probe_${Date.now().toString(36)}`;
    // 绝不把 UWP 公共壳进程 ApplicationFrameHost 存为专员 processHint
    const realProcess =
      matched.processName && matched.processName.toLowerCase() !== "applicationframehost"
        ? matched.processName
        : matched.title || hint || tempAppId;
    const tempProfile: AppSpecialistProfile = {
      appId: tempAppId,
      displayName: disp || matched.title || realProcess,
      displayNameEn: disp || matched.title || realProcess,
      processHint: realProcess,
      launchTarget: launchTarget || undefined,
      preferredChannel: "auto",
      backend: "host_cua",
      concurrency: 1,
      enabled: true,
      safetyPolicy: {
        mode: "autonomous_guarded",
        allowedTargets: [],
        forbiddenActions: [],
        customGuidance: "",
      },
      stage: {
        ...DEFAULT_STAGE_CONFIG,
        enabled: true,
        preferVirtualDisplay: input.stageToVirtual !== false,
        targetWidth: input.targetWidth ?? DEFAULT_STAGE_CONFIG.targetWidth,
        targetHeight: input.targetHeight ?? DEFAULT_STAGE_CONFIG.targetHeight,
      },
      updatedAt: Date.now(),
    };

    let staged: StagedWindowRecord | undefined;
    if (input.stageToVirtual !== false) {
      const stageRes = await this.stageWindow(tempProfile);
      if (stageRes.ok && stageRes.record) {
        staged = stageRes.record;
      }
    }

    this.lastHwndByApp.set(tempAppId, matched.hwnd);
    const cap = await this.captureWindow(tempProfile);

    return {
      ok: true,
      launchedNewProcess,
      processName: realProcess,
      pid: matched.pid,
      hwnd: matched.hwnd,
      windowTitle: matched.title,
      ...(staged ? { staged } : {}),
      ...(cap.ok && cap.imageDataUrl ? { imageDataUrl: cap.imageDataUrl } : {}),
      detail: `已实机探测到进程「${realProcess}」（窗口「${matched.title}」，PID ${matched.pid}）${staged?.onVirtualDisplay ? `，已停泊虚拟副屏 ${staged.stagedRect.width}×${staged.stagedRect.height}` : ""}。`,
    };
  }

  /** 内部化原生 1:1 高清窗口抓帧（通过常驻 Win32 进程直出无损 PNG，不经过 cua-driver 压缩，不抢焦点）。 */
  async captureWindow(profile: AppSpecialistProfile): Promise<{
    ok: boolean;
    hwnd?: number;
    title?: string;
    width?: number;
    height?: number;
    method?: "copy_screen" | "print_window";
    imageDataUrl?: string;
    detail: string;
    error?: string;
  }> {
    if (this.platform !== "win32") {
      return { ok: false, detail: "仅 Windows 宿主机支持内部原生窗口直出。", error: "unsupported_platform" };
    }
    const stagedRec = this.staged.get(profile.appId);
    const hintHwnd = stagedRec?.hwnd ?? this.lastHwndByApp.get(profile.appId);
    try {
      const res = await this.inputWorker.capture({
        ...(hintHwnd ? { hwnd: hintHwnd } : {}),
        processHint: profile.processHint,
        displayName: profile.displayName,
        // 统一优先 PrintWindow(PW_RENDERFULLCONTENT) 抓窗口原生表面，避免虚拟副屏壁纸/Mica/LUT 导致画面偏紫红
        preferScreenCopy: false,
      });
      if (res.ok && res.imageBase64) {
        if (typeof res.hwnd === "number" && res.hwnd > 0) {
          this.lastHwndByApp.set(profile.appId, res.hwnd);
        }
        const mime = res.mimeType || "image/png";
        return {
          ok: true,
          ...(typeof res.hwnd === "number" ? { hwnd: res.hwnd } : {}),
          ...(res.title ? { title: res.title } : {}),
          ...(typeof res.width === "number" ? { width: res.width } : {}),
          ...(typeof res.height === "number" ? { height: res.height } : {}),
          ...(res.method ? { method: res.method } : {}),
          imageDataUrl: `data:${mime};base64,${res.imageBase64}`,
          detail: res.detail || `已通过内部原生通道捕获「${res.title || profile.displayName}」1:1 高清画面。`,
        };
      }
      if (res.error === "window_not_found") {
        this.lastHwndByApp.delete(profile.appId);
      }
      return {
        ok: false,
        detail: res.detail || `内部原生抓帧失败：${res.error ?? "unknown"}`,
        ...(res.error ? { error: res.error } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        detail: `内部原生抓帧异常：${err instanceof Error ? err.message : String(err)}`,
        error: "worker_capture_failed",
      };
    }
  }

  /** 只读扫描 Windows 注册表，发现与目标应用关联的合法 URL Scheme 协议头（如 vscode / obsidian / orpheus / weixin）。 */
  async discoverUrlSchemesForApp(processHint: string, launchTarget?: string): Promise<string[]> {
    if (this.platform !== "win32") return [];
    const tokens = new Set<string>();
    const addTok = (raw?: string) => {
      const s = String(raw ?? "")
        .trim()
        .replace(/\.exe$/i, "")
        .toLowerCase();
      if (s.length >= 3 && /^[a-z0-9._-]+$/.test(s) && !/^(app|exe|bin|launcher|client|host)$/.test(s)) {
        tokens.add(s);
      }
    };
    addTok(processHint);
    if (launchTarget) {
      const clean = launchTarget.trim();
      if (clean.toLowerCase().endsWith(".exe")) {
        addTok(clean.split(/[\\/]/).pop());
      } else if (clean.includes("!")) {
        addTok(clean.split("!").pop());
        addTok(clean.split("_")[0]?.split(".").pop());
      } else {
        addTok(clean.split(".").pop());
      }
    }
    const tokenList = [...tokens].slice(0, 6);
    if (tokenList.length === 0) return [];
    const escapedTokens = tokenList.map((t) => `'${t.replace(/'/g, "''")}'`).join(",");

    const ps = `
$tokens = @(${escapedTokens})
$found = New-Object System.Collections.Generic.HashSet[string]
foreach ($root in @('HKCU:\\Software\\Classes', 'HKLM:\\SOFTWARE\\Classes')) {
  if (-not (Test-Path $root)) { continue }
  $keys = Get-ChildItem $root -ErrorAction SilentlyContinue
  foreach ($k in $keys) {
    $name = $k.PSChildName
    if ($name -notmatch '^[a-zA-Z][a-zA-Z0-9+.-]{1,30}$') { continue }
    if ($name -match '^(http|https|mailto|file|ftp|ms-settings|search-ms|shell|explorer)$') { continue }
    $hasProto = $null -ne (Get-ItemProperty -Path $k.PSPath -Name 'URL Protocol' -ErrorAction SilentlyContinue)
    if (-not $hasProto) { continue }
    $cmdPath = Join-Path $k.PSPath 'shell\\open\\command'
    if (-not (Test-Path $cmdPath)) { continue }
    $cmd = [string]((Get-ItemProperty -Path $cmdPath -ErrorAction SilentlyContinue).'(default)')
    if (-not $cmd) { continue }
    $cmdLower = $cmd.ToLowerInvariant()
    foreach ($tok in $tokens) {
      if ($cmdLower.Contains($tok)) {
        $found.Add($name.ToLowerInvariant()) | Out-Null
        break
      }
    }
  }
}
@{ schemes = @($found) } | ConvertTo-Json -Compress
`;
    const res = await runPowerShellJson<{ schemes?: string[] | string }>(ps, 8000);
    if (!res?.schemes) return [];
    const list = Array.isArray(res.schemes) ? res.schemes : [res.schemes];
    return [...new Set(list.map((s) => String(s).trim().toLowerCase()).filter((s) => /^[a-z][a-z0-9+.-]{1,30}$/.test(s)))];
  }

  /** 安全调用已白名单登记的应用 URL Scheme（L0 零鼠标协议直达，禁止命令注入）。 */
  async openUrlScheme(
    uri: string,
    allowedSchemes: string[],
  ): Promise<{ ok: boolean; detail: string; error?: string }> {
    if (this.platform !== "win32") {
      return { ok: false, detail: "仅 Windows 宿主机支持 URL Scheme 协议直达。", error: "unsupported_platform" };
    }
    const clean = uri.trim();
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]{1,30}):/.exec(clean);
    if (!m || !m[1]) {
      return { ok: false, detail: `无效的 URI 格式：${clean}`, error: "invalid_uri" };
    }
    const scheme = m[1].toLowerCase();
    const allowed = new Set(allowedSchemes.map((s) => s.trim().toLowerCase()));
    if (!allowed.has(scheme)) {
      return {
        ok: false,
        detail: `协议头 "${scheme}:" 不在该专员 L0 白名单内（允许：${[...allowed].join(", ") || "无"}）。`,
        error: "scheme_not_allowed",
      };
    }
    if (/[\r\n\0]/.test(clean) || clean.length > 2048) {
      return { ok: false, detail: "URI 包含非法控制字符或超长。", error: "invalid_uri_chars" };
    }
    const b64 = Buffer.from(clean, "utf8").toString("base64");
    const ps = `
$u = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))
Start-Process -FilePath $u
@{ ok = $true } | ConvertTo-Json -Compress
`;
    const res = await runPowerShellJson<{ ok?: boolean }>(ps, 5000);
    return res?.ok
      ? { ok: true, detail: `已通过 L0 协议直达触发：${clean}` }
      : { ok: false, detail: `触发协议直达失败：${clean}`, error: "scheme_launch_failed" };
  }

  /** 方解石中控台嵌入式画布直接人机接管：走常驻零冷启动 Win32 SendInput 桥接（~20–45ms）并经由全局物理输入时间片仲裁锁串行防撞车。 */
  async interactWindow(
    profile: AppSpecialistProfile,
    input: AppSpecialistInteractInput,
  ): Promise<AppSpecialistInteractResult> {
    if (this.platform !== "win32") {
      return {
        ok: false,
        appId: profile.appId,
        kind: input.kind,
        detail: "仅 Windows 宿主机支持直接舞台画布交互。",
        error: "unsupported_platform",
      };
    }

    if (input.kind === "type" && !String(input.text ?? "")) {
      return { ok: false, appId: profile.appId, kind: "type", detail: "输入文本为空", error: "empty_text" };
    }
    if (input.kind === "hotkey" && !String(input.keys ?? "").trim()) {
      return { ok: false, appId: profile.appId, kind: "hotkey", detail: "快捷键为空", error: "empty_keys" };
    }

    const cfg = profile.stage ?? DEFAULT_STAGE_CONFIG;
    const hintHwnd = this.staged.get(profile.appId)?.hwnd ?? this.lastHwndByApp.get(profile.appId);

    try {
      const res = await this.inputArbiter.withLock(
        `stage_interact:${profile.appId}:${input.kind}`,
        () =>
          this.inputWorker.interact({
            ...(hintHwnd ? { hwnd: hintHwnd } : {}),
            processHint: profile.processHint,
            displayName: profile.displayName,
            kind: input.kind,
            ...(typeof input.rx === "number" ? { rx: input.rx } : {}),
            ...(typeof input.ry === "number" ? { ry: input.ry } : {}),
            ...(typeof input.toRx === "number" ? { toRx: input.toRx } : {}),
            ...(typeof input.toRy === "number" ? { toRy: input.toRy } : {}),
            ...(typeof input.deltaX === "number" ? { deltaX: input.deltaX } : {}),
            ...(typeof input.deltaY === "number" ? { deltaY: input.deltaY } : {}),
            ...(input.kind === "type" && input.text !== undefined
              ? { textBase64: Buffer.from(String(input.text), "utf8").toString("base64") }
              : {}),
            ...(input.kind === "hotkey" && input.keys !== undefined ? { keys: String(input.keys).trim() } : {}),
            restoreCursorAndFocus: cfg.restoreCursorAndFocus !== false,
          }),
        { timeoutMs: 8000 },
      );

      if (res.ok && typeof res.hwnd === "number" && res.hwnd > 0) {
        this.lastHwndByApp.set(profile.appId, res.hwnd);
      } else if (res.error === "window_not_found") {
        this.lastHwndByApp.delete(profile.appId);
      }

      return {
        ok: Boolean(res.ok),
        appId: profile.appId,
        kind: input.kind,
        ...(typeof res.screenX === "number" ? { screenX: res.screenX } : {}),
        ...(typeof res.screenY === "number" ? { screenY: res.screenY } : {}),
        detail: res.detail || (res.ok ? `已执行 ${input.kind}` : `交互失败：${res.error ?? "unknown"}`),
        ...(res.error ? { error: res.error } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        appId: profile.appId,
        kind: input.kind,
        detail: `舞台输入桥接异常：${err instanceof Error ? err.message : String(err)}`,
        error: "worker_interact_failed",
      };
    }
  }
}
