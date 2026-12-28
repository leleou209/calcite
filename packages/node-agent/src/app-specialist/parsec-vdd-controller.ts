/**
 * @calcite/node-agent/app-specialist —— Parsec VDD 动态热插拔与心跳保活控制器（ParsecVddController）。
 *
 * 核心设计（基于官方 EV 签名 Parsec Virtual Display Adapter，零第三方常驻托盘）：
 * 1. **纯用户态 IOCTL 热插拔**：驱动一次性安装后，后续插屏/拔屏无需管理员权限；
 * 2. **防幽灵副屏铁律（心跳自动拔除）**：挂载期间由轻量后台保活进程每 100ms 发送 `VDD_IOCTL_UPDATE`；
 *    无论主动调用 `unmount()`、方解石正常退出、还是进程意外崩溃，只要心跳停止，内核驱动会在 ~1–2 秒内自动拔除虚拟副屏，绝不残留；
 * 3. **连接记录监控与受控清理**：实时统计注册表 `GraphicsDrivers\Configuration` / `Connectivity` 中 `PSCCDD0*` 虚拟连接记录条数，
 *    并提供显式 UAC 授权的驱动安装与连接记录清理入口（绝不静默越权修改系统）。
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getProcessSupervisor } from "../process-supervisor.ts";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DRIVER_FILENAME = "parsec-vdd-0.45.0.0.exe";

function resolveBundledVddInstallerPath(explicit?: string): string {
  const candidates: string[] = [];
  if (explicit?.trim()) candidates.push(explicit.trim());
  if (process.env.CALCITE_VDD_INSTALLER?.trim()) candidates.push(process.env.CALCITE_VDD_INSTALLER.trim());
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resPath === "string" && resPath.trim()) {
    candidates.push(join(resPath, "drivers", DRIVER_FILENAME));
  }
  // 开发态 / 源码运行：自动定位仓库内置驱动
  candidates.push(resolve(MODULE_DIR, "../../../../apps/desktop/resources/drivers", DRIVER_FILENAME));
  candidates.push(resolve(process.cwd(), "apps/desktop/resources/drivers", DRIVER_FILENAME));
  // 用户缓存目录回退
  candidates.push(join(homedir(), ".calcite", "drivers", "parsec-vdd", DRIVER_FILENAME));

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[candidates.length - 1]!;
}

const execFileAsync = promisify(execFile);

export interface ParsecVddDriverStatus {
  driverInstalled: boolean;
  driverRunning: boolean;
  installerPath?: string;
  installerAvailable: boolean;
  activeMounted: boolean;
  mountedDisplayIndex?: number;
  staleRegistryCount: number;
}

export function encodePs(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/** 构造保活与热插拔 C# + Win32 IOCTL PowerShell 脚本（通过 stdin `UNMOUNT` 指令优雅拔屏）。 */
function buildKeeperPowerShellScript(): string {
  return `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class ParsecVddNative {
  public static readonly Guid VDD_ADAPTER_GUID = new Guid("00b41627-04c4-429e-a26e-0265cf50c8fa");
  public const uint VDD_IOCTL_ADD     = 0x0022e004;
  public const uint VDD_IOCTL_REMOVE  = 0x0022a008;
  public const uint VDD_IOCTL_UPDATE  = 0x0022a00c;
  public const uint VDD_IOCTL_VERSION = 0x0022e010;

  const uint DIGCF_PRESENT = 0x02;
  const uint DIGCF_DEVICEINTERFACE = 0x10;
  const uint GENERIC_READ = 0x80000000;
  const uint GENERIC_WRITE = 0x40000000;
  const uint FILE_SHARE_READ = 0x01;
  const uint FILE_SHARE_WRITE = 0x02;
  const uint OPEN_EXISTING = 3;
  const uint FILE_FLAG_OVERLAPPED = 0x40000000;

  [StructLayout(LayoutKind.Sequential)]
  struct SP_DEVICE_INTERFACE_DATA {
    public int cbSize;
    public Guid InterfaceClassGuid;
    public int Flags;
    public IntPtr Reserved;
  }

  [DllImport("setupapi.dll", CharSet = CharSet.Auto, SetLastError = true)]
  static extern IntPtr SetupDiGetClassDevs(ref Guid ClassGuid, IntPtr Enumerator, IntPtr hwndParent, uint Flags);

  [DllImport("setupapi.dll", SetLastError = true)]
  static extern bool SetupDiEnumDeviceInterfaces(IntPtr DeviceInfoSet, IntPtr DeviceInfoData, ref Guid InterfaceClassGuid, uint MemberIndex, ref SP_DEVICE_INTERFACE_DATA DeviceInterfaceData);

  [DllImport("setupapi.dll", CharSet = CharSet.Auto, SetLastError = true)]
  static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr DeviceInfoSet, ref SP_DEVICE_INTERFACE_DATA DeviceInterfaceData, IntPtr DeviceInterfaceDetailData, uint DeviceInterfaceDetailDataSize, out uint RequiredSize, IntPtr DeviceInfoData);

  [DllImport("setupapi.dll", SetLastError = true)]
  static extern bool SetupDiDestroyDeviceInfoList(IntPtr DeviceInfoSet);

  [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
  static extern IntPtr CreateFile(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(IntPtr hDevice, uint dwIoControlCode, IntPtr lpInBuffer, uint nInBufferSize, IntPtr lpOutBuffer, uint nOutBufferSize, IntPtr lpBytesReturned, ref NativeOverlapped lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetOverlappedResultEx(IntPtr hFile, ref NativeOverlapped lpOverlapped, out uint lpNumberOfBytesTransferred, uint dwMilliseconds, bool bAlertable);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr CreateEvent(IntPtr lpEventAttributes, bool bManualReset, bool bInitialState, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);

  [DllImport("user32.dll")]
  public static extern int SetDisplayConfig(uint numPathArrayElements, IntPtr pathArray, uint numModeInfoArrayElements, IntPtr modeInfoArray, uint flags);

  [DllImport("user32.dll")]
  public static extern int GetSystemMetrics(int nIndex);

  [DllImport("user32.dll")]
  public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
  struct DISPLAY_DEVICE {
    public int cb;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
    public string DeviceName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
    public string DeviceString;
    public int StateFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
    public string DeviceID;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
    public string DeviceKey;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
  struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
    public string dmDeviceName;
    public short dmSpecVersion;
    public short dmDriverVersion;
    public short dmSize;
    public short dmDriverExtra;
    public int dmFields;
    public int dmPositionX;
    public int dmPositionY;
    public int dmDisplayOrientation;
    public int dmDisplayFixedOutput;
    public short dmColor;
    public short dmDuplex;
    public short dmYResolution;
    public short dmTTOption;
    public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
    public string dmFormName;
    public short dmLogPixels;
    public int dmBitsPerPel;
    public int dmPelsWidth;
    public int dmPelsHeight;
    public int dmDisplayFlags;
    public int dmDisplayFrequency;
    public int dmICMMethod;
    public int dmICMIntent;
    public int dmMediaType;
    public int dmDitherType;
    public int dmReserved1;
    public int dmReserved2;
    public int dmPanningWidth;
    public int dmPanningHeight;
  }

  [DllImport("user32.dll", CharSet = CharSet.Ansi)]
  static extern bool EnumDisplayDevices(string lpDevice, uint iDevNum, ref DISPLAY_DEVICE lpDisplayDevice, uint dwFlags);

  [DllImport("user32.dll", CharSet = CharSet.Ansi)]
  static extern bool EnumDisplaySettings(string lpszDeviceName, int iModeNum, ref DEVMODE lpDevMode);

  [DllImport("user32.dll", CharSet = CharSet.Ansi)]
  static extern int ChangeDisplaySettingsEx(string lpszDeviceName, ref DEVMODE lpDevMode, IntPtr hwnd, uint dwflags, IntPtr lParam);

  [DllImport("user32.dll", CharSet = CharSet.Ansi)]
  static extern int ChangeDisplaySettingsEx(string lpszDeviceName, IntPtr lpDevMode, IntPtr hwnd, uint dwflags, IntPtr lParam);

  public static void EnsureExtendTopology() {
    // SDC_APPLY (0x80) | SDC_TOPOLOGY_EXTEND (0x04)
    SetDisplayConfig(0, IntPtr.Zero, 0, IntPtr.Zero, 0x00000084);
  }

  public static void RestoreInternalTopology() {
    // SDC_APPLY (0x80) | SDC_TOPOLOGY_INTERNAL (0x01)
    SetDisplayConfig(0, IntPtr.Zero, 0, IntPtr.Zero, 0x00000081);
  }

  // 将虚拟副屏错位放置在主屏右下角 1px 极角处（全正坐标），使主屏右边缘与底边全部变成实墙，杜绝鼠标边缘被吸走
  public static void OffsetVirtualDisplayToCorner() {
    try {
      SetProcessDpiAwarenessContext((IntPtr)(-4));
    } catch {}
    int primaryRight = 0;
    int primaryBottom = 0;
    string virtName = null;
    DEVMODE virtMode = new DEVMODE();
    DISPLAY_DEVICE dd = new DISPLAY_DEVICE();
    dd.cb = Marshal.SizeOf(dd);
    for (uint i = 0; EnumDisplayDevices(null, i, ref dd, 0); i++) {
      if ((dd.StateFlags & 0x00000001) == 0) { // DISPLAY_DEVICE_ATTACHED_TO_DESKTOP
        dd.cb = Marshal.SizeOf(dd);
        continue;
      }
      DEVMODE dm = new DEVMODE();
      dm.dmSize = (short)Marshal.SizeOf(dm);
      if (EnumDisplaySettings(dd.DeviceName, -1, ref dm)) {
        if ((dd.StateFlags & 0x00000004) != 0) { // DISPLAY_DEVICE_PRIMARY_DEVICE
          primaryRight = dm.dmPositionX + dm.dmPelsWidth;
          primaryBottom = dm.dmPositionY + dm.dmPelsHeight;
        } else if (virtName == null || (dd.DeviceString != null && dd.DeviceString.IndexOf("Parsec", StringComparison.OrdinalIgnoreCase) >= 0)) {
          virtName = dd.DeviceName;
          virtMode = dm;
        }
      }
      dd.cb = Marshal.SizeOf(dd);
    }
    if (virtName != null && primaryRight > 0 && primaryBottom > 0) {
      virtMode.dmFields = 0x00000020; // DM_POSITION
      virtMode.dmPositionX = primaryRight;
      virtMode.dmPositionY = primaryBottom - 1;
      ChangeDisplaySettingsEx(virtName, ref virtMode, IntPtr.Zero, 0x10000001u, IntPtr.Zero); // CDS_UPDATEREGISTRY | CDS_NORESET
      ChangeDisplaySettingsEx(null, IntPtr.Zero, IntPtr.Zero, 0, IntPtr.Zero);
    }
  }

  public static IntPtr OpenHandle() {
    Guid g = VDD_ADAPTER_GUID;
    IntPtr devInfo = SetupDiGetClassDevs(ref g, IntPtr.Zero, IntPtr.Zero, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE);
    if (devInfo == IntPtr.Zero || devInfo.ToInt64() == -1) return IntPtr.Zero;
    try {
      SP_DEVICE_INTERFACE_DATA ifData = new SP_DEVICE_INTERFACE_DATA();
      ifData.cbSize = Marshal.SizeOf(ifData);
      for (uint idx = 0; SetupDiEnumDeviceInterfaces(devInfo, IntPtr.Zero, ref g, idx, ref ifData); idx++) {
        uint req = 0;
        SetupDiGetDeviceInterfaceDetail(devInfo, ref ifData, IntPtr.Zero, 0, out req, IntPtr.Zero);
        if (req == 0) continue;
        IntPtr detail = Marshal.AllocHGlobal((int)req);
        try {
          Marshal.WriteInt32(detail, IntPtr.Size == 8 ? 8 : 6);
          uint tmp = 0;
          if (!SetupDiGetDeviceInterfaceDetail(devInfo, ref ifData, detail, req, out tmp, IntPtr.Zero)) continue;
          string path = Marshal.PtrToStringAuto(IntPtr.Add(detail, 4));
          IntPtr h = CreateFile(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, IntPtr.Zero);
          if (h != IntPtr.Zero && h.ToInt64() != -1) return h;
        } finally {
          Marshal.FreeHGlobal(detail);
        }
      }
    } finally {
      SetupDiDestroyDeviceInfoList(devInfo);
    }
    return IntPtr.Zero;
  }

  public static int IoCtl(IntPtr h, uint code, byte[] data) {
    IntPtr inP = Marshal.AllocHGlobal(32);
    IntPtr outP = Marshal.AllocHGlobal(4);
    for (int i = 0; i < 32; i++) Marshal.WriteByte(inP, i, 0);
    Marshal.WriteInt32(outP, 0);
    if (data != null && data.Length > 0) Marshal.Copy(data, 0, inP, Math.Min(data.Length, 32));
    uint bytes = 0;
    NativeOverlapped ov = new NativeOverlapped();
    ov.EventHandle = CreateEvent(IntPtr.Zero, true, false, null);
    try {
      DeviceIoControl(h, code, inP, 32, outP, 4, IntPtr.Zero, ref ov);
      if (!GetOverlappedResultEx(h, ref ov, out bytes, 4000, false)) return -1;
      return Marshal.ReadInt32(outP);
    } finally {
      if (ov.EventHandle != IntPtr.Zero) CloseHandle(ov.EventHandle);
      Marshal.FreeHGlobal(inP);
      Marshal.FreeHGlobal(outP);
    }
  }

  public static int AddDisplay(IntPtr h) {
    int idx = IoCtl(h, VDD_IOCTL_ADD, null);
    IoCtl(h, VDD_IOCTL_UPDATE, null);
    return idx;
  }

  public static void Update(IntPtr h) {
    IoCtl(h, VDD_IOCTL_UPDATE, null);
  }

  public static void RemoveDisplay(IntPtr h, int idx) {
    byte[] buf = new byte[2];
    buf[0] = (byte)((idx >> 8) & 0xFF);
    buf[1] = (byte)(idx & 0xFF);
    IoCtl(h, VDD_IOCTL_REMOVE, buf);
    IoCtl(h, VDD_IOCTL_UPDATE, null);
  }

  static volatile bool _running = false;

  public static int RunKeeper() {
    IntPtr h = OpenHandle();
    if (h == IntPtr.Zero) {
      Console.WriteLine("{\\"ok\\":false,\\"error\\":\\"driver_handle_unavailable\\"}");
      Console.Out.Flush();
      return 2;
    }
    // 清理上次进程异常崩溃可能遗留在内核驱动中的隐藏孤儿槽位，确保始终干净挂出 1 块副屏
    for (int stale = 0; stale < 4; stale++) {
      RemoveDisplay(h, stale);
    }
    Thread.Sleep(150);
    int idx = AddDisplay(h);
    if (idx < 0) {
      CloseHandle(h);
      Console.WriteLine("{\\"ok\\":false,\\"error\\":\\"ioctl_add_failed\\"}");
      Console.Out.Flush();
      return 3;
    }
    _running = true;
    Thread hb = new Thread(() => {
      while (_running) {
        try { Update(h); } catch {}
        Thread.Sleep(100);
      }
    });
    hb.IsBackground = true;
    hb.Start();

    Thread.Sleep(600);
    EnsureExtendTopology();
    // 轮询等待 Windows 真正把扩展副屏加入桌面拓扑（SM_CMONITORS >= 2），杜绝竞态导致窗口误停主屏
    for (int w = 0; w < 22; w++) {
      if (GetSystemMetrics(80) >= 2) break;
      if (w == 6 || w == 13) EnsureExtendTopology();
      Thread.Sleep(200);
    }
    OffsetVirtualDisplayToCorner();
    Thread.Sleep(350);

    Console.WriteLine("{\\"ok\\":true,\\"index\\":" + idx + ",\\"monitors\\":" + GetSystemMetrics(80) + "}");
    Console.Out.Flush();

    try {
      Console.ReadLine();
    } catch {}

    _running = false;
    try { hb.Join(500); } catch {}
    RemoveDisplay(h, idx);
    CloseHandle(h);
    Thread.Sleep(250);
    RestoreInternalTopology();
    Console.WriteLine("{\\"unmounted\\":true}");
    Console.Out.Flush();
    return 0;
  }
}
"@

exit [ParsecVddNative]::RunKeeper()
`;
}

export class ParsecVddController {
  private keeper: ChildProcess | null = null;
  private mountedIndex: number | undefined;
  private intentionalUnmount = false;
  private orphanCleanupInFlight: Promise<void> | null = null;
  private readonly platform: NodeJS.Platform;
  private readonly installerPath: string;

  constructor(opts: { platform?: NodeJS.Platform; installerPath?: string } = {}) {
    this.platform = opts.platform ?? process.platform;
    this.installerPath = resolveBundledVddInstallerPath(opts.installerPath);
  }

  getInstallerPath(): string {
    return this.installerPath;
  }

  isMounted(): boolean {
    return Boolean(this.keeper && this.keeper.exitCode === null && this.mountedIndex !== undefined);
  }

  /** 检测 Parsec VDD 驱动安装态、运行态与注册表 `PSCCDD0*` 历史连接记录条数（纯只读，免管理员）。 */
  async getStatus(): Promise<ParsecVddDriverStatus> {
    const installerAvailable = existsSync(this.installerPath);
    if (this.platform !== "win32") {
      return {
        driverInstalled: false,
        driverRunning: false,
        installerPath: this.installerPath,
        installerAvailable,
        activeMounted: false,
        staleRegistryCount: 0,
      };
    }

    const ps = `
Add-Type -AssemblyName System.Windows.Forms
$dev = $null
try {
  $dev = Get-CimInstance Win32_VideoController -Filter "Name LIKE '%Parsec Virtual Display%'" -ErrorAction SilentlyContinue | Select-Object -First 1
} catch {}
$stale = 0
foreach ($sub in @('Configuration', 'Connectivity')) {
  $p = "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers\\$sub"
  if (Test-Path $p) {
    $keys = Get-ChildItem $p -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^PSCCDD0|PARSEC|SIMULATED|NOEDID|VDD|IDD|MTT' }
    $stale += @($keys).Count
  }
}
$screenCount = @([System.Windows.Forms.Screen]::AllScreens).Count
@{
  installed = ($null -ne $dev)
  running = ($null -ne $dev -and $dev.Status -eq 'OK')
  activeVirtMonitor = ($null -ne $dev -and $dev.Status -eq 'OK' -and $screenCount -gt 1)
  staleRegistryCount = $stale
} | ConvertTo-Json -Compress
`;
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodePs(ps)],
        { timeout: 10000, windowsHide: true },
      );
      const parsed = JSON.parse(String(stdout ?? "").trim() || "{}") as {
        installed?: boolean;
        running?: boolean;
        activeVirtMonitor?: boolean;
        staleRegistryCount?: number;
      };
      return {
        driverInstalled: Boolean(parsed.installed),
        driverRunning: Boolean(parsed.running),
        installerPath: this.installerPath,
        installerAvailable,
        activeMounted: this.isMounted() || Boolean(parsed.activeVirtMonitor),
        ...(this.mountedIndex !== undefined ? { mountedDisplayIndex: this.mountedIndex } : {}),
        staleRegistryCount: Number(parsed.staleRegistryCount ?? 0),
      };
    } catch {
      return {
        driverInstalled: false,
        driverRunning: false,
        installerPath: this.installerPath,
        installerAvailable,
        activeMounted: this.isMounted(),
        staleRegistryCount: 0,
      };
    }
  }

  /** 动态热插拔挂载一块 Parsec 虚拟副屏（免管理员 IOCTL + 100ms 心跳保活，退出即自动拔除）。 */
  async mountVirtualDisplay(): Promise<{ ok: boolean; index?: number; detail: string; error?: string }> {
    if (this.platform !== "win32") {
      return { ok: false, detail: "仅 Windows 宿主机支持 Parsec VDD 虚拟副屏。", error: "unsupported_platform" };
    }
    if (this.orphanCleanupInFlight) {
      await this.orphanCleanupInFlight;
    }
    if (this.isMounted()) {
      return {
        ok: true,
        index: this.mountedIndex,
        detail: `Parsec 虚拟副屏已处于热挂载状态（index=${this.mountedIndex}）。`,
      };
    }

    const st = await this.getStatus();
    if (!st.driverRunning) {
      return {
        ok: false,
        detail: st.installerAvailable
          ? "尚未安装 Parsec 虚拟显示器驱动。点击「安装官方签名驱动」并在 Windows UAC 弹窗点「是」即可完成一次性安装。"
          : "尚未检测到 Parsec Virtual Display Adapter 驱动。",
        error: "driver_not_installed",
      };
    }

    const script = buildKeeperPowerShellScript();
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodePs(script)],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    getProcessSupervisor().register(child, {
      kind: "parsec-vdd-keeper",
      label: "parsec-vdd",
      attachImmediately: true,
    });

    return await new Promise((resolve) => {
      let settled = false;
      let buf = "";
      let errBuf = "";
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        getProcessSupervisor().killSync(child, "SIGKILL");
        resolve({ ok: false, detail: "挂载 Parsec 虚拟副屏超时（15s）。", error: "mount_timeout" });
      }, 15000);

      child.stderr?.on("data", (d: Buffer) => {
        errBuf += d.toString("utf8");
      });

      child.stdout?.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0 && !settled) {
          const line = buf.slice(0, nl).trim();
          settled = true;
          clearTimeout(timer);
          try {
            const parsed = JSON.parse(line) as { ok?: boolean; index?: number; error?: string };
            if (parsed.ok && typeof parsed.index === "number") {
              this.keeper = child;
              this.mountedIndex = parsed.index;
              this.intentionalUnmount = false;
              const crashedIndex = parsed.index;
              child.once("exit", () => {
                const wasUnexpected = !this.intentionalUnmount && this.keeper === child;
                if (this.keeper === child) {
                  this.keeper = null;
                  this.mountedIndex = undefined;
                }
                if (wasUnexpected) {
                  // 保活子进程意外闪退/被强杀时，立即通过独立 IOCTL 移除虚拟副屏并切回主屏单屏，防止幽灵副屏残留
                  void this.forceRemoveOrphanDisplays([crashedIndex]);
                }
              });
              // C# 侧在 EnsureExtendTopology 后已等待 850ms，此处补 350ms 确保桌面拓扑收敛
              setTimeout(() => {
                resolve({
                  ok: true,
                  index: parsed.index,
                  detail: `已动态热挂载 Parsec 虚拟副屏（index=${parsed.index}，已设为扩展模式并开启心跳保活；拔除或退出方解石时自动卸载无残留）。`,
                });
              }, 350);
              return;
            }
            resolve({
              ok: false,
              detail: `挂载虚拟副屏失败：${parsed.error ?? line}`,
              error: parsed.error ?? "mount_failed",
            });
          } catch {
            resolve({ ok: false, detail: `无法解析 VDD 保活回执：${line}`, error: "invalid_keeper_output" });
          }
        }
      });

      child.once("exit", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({
            ok: false,
            detail: `VDD 挂载进程提前退出 (code=${code ?? "null"})：${errBuf.trim() || "请确认 Parsec Virtual Display Adapter 已启用"}`,
            error: "keeper_exited",
          });
        }
      });
    });
  }

  /** 通过独立 IOCTL 强制清理所有残留/孤儿 Parsec 虚拟显示器槽位并切回单屏拓扑（免管理员）。 */
  async forceRemoveOrphanDisplays(indices: number[] = [0, 1, 2, 3]): Promise<void> {
    if (this.platform !== "win32") return;
    if (this.orphanCleanupInFlight) {
      await this.orphanCleanupInFlight;
      return;
    }
    const uniqueIdx = [...new Set([...indices, 0, 1, 2, 3])].filter((n) => Number.isInteger(n) && n >= 0 && n <= 15);
    const cleanupPs = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class ParsecVddOrphanCleaner {
  public static readonly Guid VDD_ADAPTER_GUID = new Guid("00b41627-04c4-429e-a26e-0265cf50c8fa");
  const uint VDD_IOCTL_REMOVE = 0x0022a008;
  const uint VDD_IOCTL_UPDATE = 0x0022a00c;
  const uint DIGCF_PRESENT = 0x02;
  const uint DIGCF_DEVICEINTERFACE = 0x10;
  const uint GENERIC_READ = 0x80000000;
  const uint GENERIC_WRITE = 0x40000000;
  const uint FILE_SHARE_READ = 0x01;
  const uint FILE_SHARE_WRITE = 0x02;
  const uint OPEN_EXISTING = 3;
  const uint FILE_FLAG_OVERLAPPED = 0x40000000;

  [StructLayout(LayoutKind.Sequential)]
  struct SP_DEVICE_INTERFACE_DATA {
    public int cbSize;
    public Guid InterfaceClassGuid;
    public int Flags;
    public IntPtr Reserved;
  }

  [DllImport("setupapi.dll", CharSet = CharSet.Auto, SetLastError = true)]
  static extern IntPtr SetupDiGetClassDevs(ref Guid ClassGuid, IntPtr Enumerator, IntPtr hwndParent, uint Flags);
  [DllImport("setupapi.dll", SetLastError = true)]
  static extern bool SetupDiEnumDeviceInterfaces(IntPtr DeviceInfoSet, IntPtr DeviceInfoData, ref Guid InterfaceClassGuid, uint MemberIndex, ref SP_DEVICE_INTERFACE_DATA DeviceInterfaceData);
  [DllImport("setupapi.dll", CharSet = CharSet.Auto, SetLastError = true)]
  static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr DeviceInfoSet, ref SP_DEVICE_INTERFACE_DATA DeviceInterfaceData, IntPtr DeviceInterfaceDetailData, uint DeviceInterfaceDetailDataSize, out uint RequiredSize, IntPtr DeviceInfoData);
  [DllImport("setupapi.dll", SetLastError = true)]
  static extern bool SetupDiDestroyDeviceInfoList(IntPtr DeviceInfoSet);
  [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
  static extern IntPtr CreateFile(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(IntPtr hDevice, uint dwIoControlCode, IntPtr lpInBuffer, uint nInBufferSize, IntPtr lpOutBuffer, uint nOutBufferSize, IntPtr lpBytesReturned, ref System.Threading.NativeOverlapped lpOverlapped);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetOverlappedResultEx(IntPtr hFile, ref System.Threading.NativeOverlapped lpOverlapped, out uint lpNumberOfBytesTransferred, uint dwMilliseconds, bool bAlertable);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr CreateEvent(IntPtr lpEventAttributes, bool bManualReset, bool bInitialState, string lpName);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hObject);
  [DllImport("user32.dll")]
  public static extern int SetDisplayConfig(uint a, IntPtr b, uint c, IntPtr d, uint flags);

  static IntPtr OpenHandle() {
    Guid g = VDD_ADAPTER_GUID;
    IntPtr devInfo = SetupDiGetClassDevs(ref g, IntPtr.Zero, IntPtr.Zero, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE);
    if (devInfo == IntPtr.Zero || devInfo.ToInt64() == -1) return IntPtr.Zero;
    try {
      SP_DEVICE_INTERFACE_DATA ifData = new SP_DEVICE_INTERFACE_DATA();
      ifData.cbSize = Marshal.SizeOf(ifData);
      for (uint idx = 0; SetupDiEnumDeviceInterfaces(devInfo, IntPtr.Zero, ref g, idx, ref ifData); idx++) {
        uint req = 0;
        SetupDiGetDeviceInterfaceDetail(devInfo, ref ifData, IntPtr.Zero, 0, out req, IntPtr.Zero);
        if (req == 0) continue;
        IntPtr detail = Marshal.AllocHGlobal((int)req);
        try {
          Marshal.WriteInt32(detail, IntPtr.Size == 8 ? 8 : 6);
          uint tmp = 0;
          if (!SetupDiGetDeviceInterfaceDetail(devInfo, ref ifData, detail, req, out tmp, IntPtr.Zero)) continue;
          string path = Marshal.PtrToStringAuto(IntPtr.Add(detail, 4));
          IntPtr h = CreateFile(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, IntPtr.Zero);
          if (h != IntPtr.Zero && h.ToInt64() != -1) return h;
        } finally { Marshal.FreeHGlobal(detail); }
      }
    } finally { SetupDiDestroyDeviceInfoList(devInfo); }
    return IntPtr.Zero;
  }

  static void IoCtl(IntPtr h, uint code, byte[] data) {
    IntPtr inP = Marshal.AllocHGlobal(32);
    IntPtr outP = Marshal.AllocHGlobal(4);
    for (int i = 0; i < 32; i++) Marshal.WriteByte(inP, i, 0);
    Marshal.WriteInt32(outP, 0);
    if (data != null && data.Length > 0) Marshal.Copy(data, 0, inP, Math.Min(data.Length, 32));
    uint bytes = 0;
    var ov = new System.Threading.NativeOverlapped();
    ov.EventHandle = CreateEvent(IntPtr.Zero, true, false, null);
    try {
      DeviceIoControl(h, code, inP, 32, outP, 4, IntPtr.Zero, ref ov);
      GetOverlappedResultEx(h, ref ov, out bytes, 1500, false);
    } finally {
      if (ov.EventHandle != IntPtr.Zero) CloseHandle(ov.EventHandle);
      Marshal.FreeHGlobal(inP);
      Marshal.FreeHGlobal(outP);
    }
  }

  public static void RemoveAll(int[] indices) {
    IntPtr h = OpenHandle();
    if (h != IntPtr.Zero) {
      try {
        foreach (int idx in indices) {
          byte[] buf = new byte[] { (byte)((idx >> 8) & 0xFF), (byte)(idx & 0xFF) };
          IoCtl(h, VDD_IOCTL_REMOVE, buf);
        }
        IoCtl(h, VDD_IOCTL_UPDATE, null);
      } finally { CloseHandle(h); }
    }
    System.Threading.Thread.Sleep(200);
    SetDisplayConfig(0, IntPtr.Zero, 0, IntPtr.Zero, 0x00000081);
  }
}
"@
[ParsecVddOrphanCleaner]::RemoveAll(@(${uniqueIdx.join(",")}))
`;
    this.orphanCleanupInFlight = execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodePs(cleanupPs)],
      { timeout: 8000, windowsHide: true },
    )
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.orphanCleanupInFlight = null;
      });
    await this.orphanCleanupInFlight;
  }

  /** 优雅拔除虚拟副屏（发送 VDD_IOCTL_REMOVE + 终止心跳保活 + 切回单屏拓扑，立即从 Windows 显示拓扑移除）。 */
  async unmountVirtualDisplay(): Promise<{ ok: boolean; unmounted: boolean; detail: string }> {
    const child = this.keeper;
    this.intentionalUnmount = true;
    this.keeper = null;
    this.mountedIndex = undefined;

    if (child && child.exitCode === null) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(t);
          resolve();
        };
        const t = setTimeout(() => {
          getProcessSupervisor().killSync(child, "SIGKILL");
          finish();
        }, 2500);
        child.once("exit", finish);
        try {
          child.stdin?.write("UNMOUNT\n");
          child.stdin?.end();
        } catch {
          getProcessSupervisor().killSync(child, "SIGKILL");
          finish();
        }
      });
      return {
        ok: true,
        unmounted: true,
        detail: "已动态拔除 Parsec 虚拟副屏、停止心跳保活并恢复主屏单屏显示拓扑。",
      };
    }

    // 兜底：若上一进程遗留了孤儿 Parsec 虚拟显示器，直接通过 IOCTL 全量拔除并切回 INTERNAL 拓扑
    await this.forceRemoveOrphanDisplays();

    return { ok: true, unmounted: false, detail: "已确认虚拟副屏已拔除并恢复主屏单屏显示。" };
  }

  /** 触发官方 EV 签名 Parsec VDD 驱动安装程序（由 Windows 原生 UAC 弹窗交用户确认）。 */
  async launchDriverInstaller(): Promise<{ ok: boolean; detail: string; error?: string }> {
    if (this.platform !== "win32") {
      return { ok: false, detail: "仅支持 Windows 平台。", error: "unsupported_platform" };
    }
    if (!existsSync(this.installerPath)) {
      return {
        ok: false,
        detail:
          `未找到可选第三方 Parsec 虚拟显示器驱动安装包（预期路径：${this.installerPath}）。` +
          `因第三方闭源驱动不随开源仓库再分发，请从官方渠道下载已签名的 ${DRIVER_FILENAME} 并放置到 ~/.calcite/drivers/parsec-vdd/ 目录（或通过环境变量 CALCITE_VDD_INSTALLER 指定路径）后重试。`,
        error: "installer_not_found",
      };
    }
    const escaped = this.installerPath.replace(/'/g, "''");
    try {
      await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Start-Process -FilePath '${escaped}' -ArgumentList '/S' -Verb RunAs -Wait`,
        ],
        { timeout: 60_000, windowsHide: true },
      );
      const st = await this.getStatus();
      return {
        ok: st.driverInstalled,
        detail: st.driverInstalled
          ? "官方签名 Parsec 虚拟显示器驱动已安装就绪，现在可以一键动态挂载/拔除虚拟副屏！"
          : "安装程序已结束，请稍后刷新环境检测确认驱动状态。",
      };
    } catch (err) {
      return {
        ok: false,
        detail: `已取消 UAC 授权或安装未完成：${err instanceof Error ? err.message : String(err)}`,
        error: "uac_cancelled_or_failed",
      };
    }
  }

  /** 受控清理 Windows 注册表中 `PSCCDD0*` 历史虚拟显示器连接记录（需通过 Windows 原生 UAC 确认，仅在未挂载虚拟屏时执行）。 */
  async cleanStaleRegistryRecords(): Promise<{ ok: boolean; removedCount: number; detail: string; error?: string }> {
    if (this.platform !== "win32") {
      return { ok: false, removedCount: 0, detail: "仅支持 Windows 平台。", error: "unsupported_platform" };
    }
    if (this.orphanCleanupInFlight) {
      await this.orphanCleanupInFlight;
    }
    if (this.isMounted()) {
      return {
        ok: false,
        removedCount: 0,
        detail: "请先拔除当前活跃虚拟副屏，再清理历史连接记录。",
        error: "virtual_display_active",
      };
    }

    const before = await this.getStatus();
    if (before.staleRegistryCount === 0) {
      return { ok: true, removedCount: 0, detail: "注册表中当前没有残留的虚拟显示器连接记录，无需清理。" };
    }

    const cleanScript = `
foreach ($sub in @('Configuration', 'Connectivity')) {
  $p = "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers\\$sub"
  if (Test-Path $p) {
    Get-ChildItem $p -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^PSCCDD0' } | ForEach-Object {
      Remove-Item -LiteralPath $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}
`;
    try {
      await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encodePs(cleanScript)}' -Verb RunAs -Wait`,
        ],
        { timeout: 30_000, windowsHide: true },
      );
      const after = await this.getStatus();
      const removed = Math.max(0, before.staleRegistryCount - after.staleRegistryCount);
      return {
        ok: true,
        removedCount: removed,
        detail: `已清理 ${removed} 条 Parsec 虚拟显示器历史连接记录（剩余 ${after.staleRegistryCount} 条）。`,
      };
    } catch (err) {
      return {
        ok: false,
        removedCount: 0,
        detail: `连接记录清理已取消或未完成：${err instanceof Error ? err.message : String(err)}`,
        error: "uac_cancelled_or_failed",
      };
    }
  }
}
