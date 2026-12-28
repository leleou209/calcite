/**
 * @calcite/node-agent/app-specialist —— 常驻零冷启动 Win32 输入桥接器（Win32InputWorker）。
 *
 * 解决旧版接管模式卡顿、不跟手、易点丢的根因：
 * 1. 常驻单个隐藏 PowerShell 进程，C# Win32 桥接代码仅在首次启动时编译一次，后续每次操作直接走 stdin/stdout JSON；
 *    单次点击/滚轮/拖拽/按键延迟从 ~2.5s 降至 ~20–45ms；
 * 2. 使用 Per-Monitor-V2 DPI 感知 + AttachThreadInput 可靠前置窗口 + SendInput（含 MOUSEEVENTF_VIRTUALDESK 跨虚拟副屏绝对坐标），
 *    彻底修复后台进程 SetForegroundWindow 静默失效与跨屏 DPI 偏移；
 * 3. 原生支持 click / double_click / right_click / scroll / drag / type（剪贴板保护粘贴 + Unicode 回退）/ hotkey（真 VK 键码）。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppSpecialistInteractInput } from "@calcite/contract";
import { getProcessSupervisor } from "../process-supervisor.ts";

export interface Win32WorkerWindowItem {
  hwnd: number;
  pid: number;
  hostPid?: number;
  title: string;
  processName: string;
  hostProcessName?: string;
  rect: { x: number; y: number; width: number; height: number };
}

export interface Win32WorkerListWindowsRes {
  ok: boolean;
  windows: Win32WorkerWindowItem[];
  error?: string;
}

export interface Win32WorkerCaptureReq {
  action: "capture";
  hwnd?: number;
  processHint: string;
  displayName: string;
  preferScreenCopy?: boolean;
}

export interface Win32WorkerCaptureRes {
  ok: boolean;
  hwnd?: number;
  title?: string;
  width?: number;
  height?: number;
  method?: "copy_screen" | "print_window";
  imageBase64?: string;
  mimeType?: string;
  detail?: string;
  error?: string;
}

export interface Win32WorkerInteractReq {
  action?: "interact";
  hwnd?: number;
  processHint: string;
  displayName: string;
  kind: AppSpecialistInteractInput["kind"];
  rx?: number;
  ry?: number;
  toRx?: number;
  toRy?: number;
  deltaX?: number;
  deltaY?: number;
  textBase64?: string;
  keys?: string;
  restoreCursorAndFocus: boolean;
}

export interface Win32WorkerInteractRes {
  ok: boolean;
  hwnd?: number;
  title?: string;
  screenX?: number;
  screenY?: number;
  detail?: string;
  error?: string;
}

const RES_PREFIX = "@@CALCITE_RES@@";
const READY_MARKER = "@@CALCITE_WORKER_READY@@";
const IDLE_TTL_MS = 90_000;

const WORKER_PS_SCRIPT = `
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @"
using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public static class CalciteStageNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct HARDWAREINPUT {
    public uint uMsg;
    public ushort wParamL;
    public ushort wParamH;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public INPUTUNION U;
  }

  private const uint INPUT_MOUSE = 0;
  private const uint INPUT_KEYBOARD = 1;

  private const uint MOUSEEVENTF_MOVE = 0x0001;
  private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  private const uint MOUSEEVENTF_LEFTUP = 0x0004;
  private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  private const uint MOUSEEVENTF_WHEEL = 0x0800;
  private const uint MOUSEEVENTF_HWHEEL = 0x1000;
  private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
  private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

  private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  private const uint KEYEVENTF_KEYUP = 0x0002;
  private const uint KEYEVENTF_UNICODE = 0x0004;

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT pt);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);

  private static bool IsMostlyBlack(Bitmap bmp) {
    int w = bmp.Width;
    int h = bmp.Height;
    if (w < 8 || h < 8) return true;
    int nonBlack = 0;
    int samples = 0;
    for (int gy = 1; gy <= 5; gy++) {
      int py = Math.Min(h - 1, (h * gy) / 6);
      for (int gx = 1; gx <= 5; gx++) {
        int px = Math.Min(w - 1, (w * gx) / 6);
        Color c = bmp.GetPixel(px, py);
        samples++;
        if (c.R > 6 || c.G > 6 || c.B > 6) nonBlack++;
      }
    }
    return samples > 0 && nonBlack == 0;
  }

  public static object CaptureWindowPng(IntPtr hwnd, bool preferScreenCopy) {
    if (IsIconic(hwnd)) return null;
    RECT r;
    if (!GetWindowRect(hwnd, out r)) return null;
    int w = r.Right - r.Left;
    int h = r.Bottom - r.Top;
    if (w < 16 || h < 16 || w > 7680 || h > 4320) return null;

    string method = "print_window";
    using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
      bool captured = false;
      if (!preferScreenCopy) {
        using (var g = Graphics.FromImage(bmp)) {
          g.Clear(Color.Black);
          IntPtr hdc = g.GetHdc();
          try {
            captured = PrintWindow(hwnd, hdc, 2);
            if (!captured) captured = PrintWindow(hwnd, hdc, 0);
          } finally {
            g.ReleaseHdc(hdc);
          }
        }
        if (captured && IsMostlyBlack(bmp)) {
          captured = false;
        }
      }
      if (!captured) {
        try {
          using (var g = Graphics.FromImage(bmp)) {
            g.CopyFromScreen(r.Left, r.Top, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
          }
          captured = !IsMostlyBlack(bmp);
          if (captured) method = "copy_screen";
        } catch {
          captured = false;
        }
      }
      if (!captured && preferScreenCopy) {
        using (var g = Graphics.FromImage(bmp)) {
          g.Clear(Color.Black);
          IntPtr hdc = g.GetHdc();
          try {
            captured = PrintWindow(hwnd, hdc, 2);
            if (!captured) captured = PrintWindow(hwnd, hdc, 0);
          } finally {
            g.ReleaseHdc(hdc);
          }
        }
        if (captured && !IsMostlyBlack(bmp)) {
          method = "print_window";
        } else {
          captured = false;
        }
      }
      if (!captured) return null;

      // 剥离透明 Alpha 通道为纯不透明 24-bit RGB，避免 DWM/Mica 半透明区域在前端底色上产生偏色与边缘混色
      using (var rgb = new Bitmap(w, h, PixelFormat.Format24bppRgb)) {
        using (var gr = Graphics.FromImage(rgb)) {
          gr.Clear(Color.Black);
          gr.DrawImageUnscaled(bmp, 0, 0);
        }
        using (var ms = new MemoryStream()) {
          rgb.Save(ms, ImageFormat.Png);
          return new {
            width = w,
            height = h,
            method = method,
            base64 = Convert.ToBase64String(ms.ToArray())
          };
        }
      }
    }
  }

  public static void InitDpi() {
    try { SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch {}
  }

  public static string GetTitle(IntPtr hWnd) {
    var sb = new StringBuilder(256);
    GetWindowText(hWnd, sb, 256);
    return sb.ToString();
  }

  private static string SafeProcessName(uint pid, Dictionary<uint, string> cache) {
    string pname;
    if (!cache.TryGetValue(pid, out pname)) {
      try { pname = Process.GetProcessById((int)pid).ProcessName; } catch { pname = ""; }
      cache[pid] = pname;
    }
    return pname;
  }

  // 解析 UWP ApplicationFrameHost 壳窗口内部真正的子进程 PID 与进程名（如 CalculatorApp / SystemSettings）
  private static void ResolveRealProcess(IntPtr hwnd, uint topPid, Dictionary<uint, string> cache, out uint realPid, out string realName, out string hostName) {
    hostName = SafeProcessName(topPid, cache);
    realPid = topPid;
    realName = hostName;
    if (!string.Equals(hostName, "ApplicationFrameHost", StringComparison.OrdinalIgnoreCase)) return;

    uint foundChildPid = 0;
    EnumChildWindows(hwnd, (child, l) => {
      uint cpid;
      GetWindowThreadProcessId(child, out cpid);
      if (cpid != 0 && cpid != topPid) {
        foundChildPid = cpid;
        return false;
      }
      return true;
    }, IntPtr.Zero);

    if (foundChildPid != 0) {
      string childName = SafeProcessName(foundChildPid, cache);
      if (!string.IsNullOrWhiteSpace(childName)) {
        realPid = foundChildPid;
        realName = childName;
      }
    }
  }

  public static List<object> ListVisibleWindows() {
    var list = new List<object>();
    var procCache = new Dictionary<uint, string>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      string title = GetTitle(h).Trim();
      if (string.IsNullOrWhiteSpace(title)) return true;
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      int w = r.Right - r.Left;
      int hh = r.Bottom - r.Top;
      if (w < 140 || hh < 90) return true;

      uint topPid;
      GetWindowThreadProcessId(h, out topPid);
      uint realPid;
      string realName;
      string hostName;
      ResolveRealProcess(h, topPid, procCache, out realPid, out realName, out hostName);

      list.Add(new {
        hwnd = h.ToInt64(),
        pid = (int)realPid,
        hostPid = (int)topPid,
        title = title,
        processName = realName,
        hostProcessName = hostName,
        rect = new { x = r.Left, y = r.Top, width = w, height = hh }
      });
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static IntPtr ResolveWindow(long hintHwnd, string processHint, string displayName) {
    if (hintHwnd > 0) {
      IntPtr h = (IntPtr)hintHwnd;
      if (IsWindow(h) && IsWindowVisible(h)) {
        RECT r;
        if (GetWindowRect(h, out r) && (r.Right - r.Left) >= 120 && (r.Bottom - r.Top) >= 80) {
          return h;
        }
      }
    }
    string hLower = (processHint ?? "").Trim().ToLowerInvariant();
    string dLower = (displayName ?? "").Trim().ToLowerInvariant();
    IntPtr best = IntPtr.Zero;
    int bestScore = -1;
    var procCache = new Dictionary<uint, string>();

    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      string title = GetTitle(h);
      if (string.IsNullOrWhiteSpace(title)) return true;
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      int w = r.Right - r.Left;
      int hh = r.Bottom - r.Top;
      if (w < 120 || hh < 80) return true;

      uint topPid;
      GetWindowThreadProcessId(h, out topPid);
      uint realPid;
      string realName;
      string hostName;
      ResolveRealProcess(h, topPid, procCache, out realPid, out realName, out hostName);

      string pLower = realName.ToLowerInvariant();
      string tLower = title.ToLowerInvariant();
      string hay = (pLower + " " + tLower);
      int score = 0;
      if (hLower.Length > 0 && pLower == hLower) score += 18;
      else if (hLower.Length > 0 && pLower.Contains(hLower)) score += 12;
      else if (hLower.Length > 0 && hay.Contains(hLower)) score += 8;
      if (dLower.Length > 0 && (tLower == dLower || hay.Contains(dLower))) score += 6;
      if (score > 0) {
        score += Math.Min(4, (w * hh) / 250000);
        if (score > bestScore) {
          bestScore = score;
          best = h;
        }
      }
      return true;
    }, IntPtr.Zero);

    return best;
  }

  public static void ActivateWindow(IntPtr hwnd) {
    if (IsIconic(hwnd)) {
      ShowWindow(hwnd, 9);
      Thread.Sleep(40);
    }
    IntPtr fg = GetForegroundWindow();
    if (fg == hwnd) return;

    uint curTid = GetCurrentThreadId();
    uint fgPid;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    uint tgtPid;
    uint tgtTid = GetWindowThreadProcessId(hwnd, out tgtPid);

    bool attachedFg = false;
    bool attachedTgt = false;
    try {
      if (fgTid != 0 && fgTid != curTid) attachedFg = AttachThreadInput(curTid, fgTid, true);
      if (tgtTid != 0 && tgtTid != curTid && tgtTid != fgTid) attachedTgt = AttachThreadInput(curTid, tgtTid, true);
      BringWindowToTop(hwnd);
      SetForegroundWindow(hwnd);
    } finally {
      if (attachedTgt) AttachThreadInput(curTid, tgtTid, false);
      if (attachedFg) AttachThreadInput(curTid, fgTid, false);
    }
    Thread.Sleep(24);
  }

  private static void MovePointerAbsolute(int x, int y) {
    SetCursorPos(x, y);
    int vx = GetSystemMetrics(76);
    int vy = GetSystemMetrics(77);
    int vw = Math.Max(2, GetSystemMetrics(78));
    int vh = Math.Max(2, GetSystemMetrics(79));
    int nx = (int)Math.Round((x - vx) * 65535.0 / (vw - 1));
    int ny = (int)Math.Round((y - vy) * 65535.0 / (vh - 1));
    var inp = new INPUT[1];
    inp[0].type = INPUT_MOUSE;
    inp[0].U.mi.dx = nx;
    inp[0].U.mi.dy = ny;
    inp[0].U.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }

  private static void SendMouseFlags(uint flags, uint mouseData) {
    var inp = new INPUT[1];
    inp[0].type = INPUT_MOUSE;
    inp[0].U.mi.dwFlags = flags;
    inp[0].U.mi.mouseData = mouseData;
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }

  public static int[] ClickAt(IntPtr hwnd, double rx, double ry, bool rightButton, int clicks, bool restore) {
    IntPtr prevFg = GetForegroundWindow();
    POINT prevPt;
    GetCursorPos(out prevPt);
    RECT r;
    if (!GetWindowRect(hwnd, out r)) return null;
    int sx = r.Left + (int)Math.Round((r.Right - r.Left) * Math.Max(0.005, Math.Min(0.995, rx)));
    int sy = r.Top + (int)Math.Round((r.Bottom - r.Top) * Math.Max(0.005, Math.Min(0.995, ry)));

    try {
      ActivateWindow(hwnd);
      MovePointerAbsolute(sx, sy);
      Thread.Sleep(12);
      uint downFlag = rightButton ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN;
      uint upFlag = rightButton ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP;
      for (int i = 0; i < clicks; i++) {
        SendMouseFlags(downFlag, 0);
        Thread.Sleep(12);
        SendMouseFlags(upFlag, 0);
        if (i + 1 < clicks) Thread.Sleep(35);
      }
      return new int[] { sx, sy };
    } finally {
      if (restore) {
        Thread.Sleep(18);
        SetCursorPos(prevPt.X, prevPt.Y);
        if (prevFg != IntPtr.Zero && prevFg != hwnd) ActivateWindow(prevFg);
      }
    }
  }

  public static int[] DragBetween(IntPtr hwnd, double rx, double ry, double toRx, double toRy, bool restore) {
    IntPtr prevFg = GetForegroundWindow();
    POINT prevPt;
    GetCursorPos(out prevPt);
    RECT r;
    if (!GetWindowRect(hwnd, out r)) return null;
    int w = Math.Max(1, r.Right - r.Left);
    int h = Math.Max(1, r.Bottom - r.Top);
    int x1 = r.Left + (int)Math.Round(w * Math.Max(0.005, Math.Min(0.995, rx)));
    int y1 = r.Top + (int)Math.Round(h * Math.Max(0.005, Math.Min(0.995, ry)));
    int x2 = r.Left + (int)Math.Round(w * Math.Max(0.005, Math.Min(0.995, toRx)));
    int y2 = r.Top + (int)Math.Round(h * Math.Max(0.005, Math.Min(0.995, toRy)));

    try {
      ActivateWindow(hwnd);
      MovePointerAbsolute(x1, y1);
      Thread.Sleep(14);
      SendMouseFlags(MOUSEEVENTF_LEFTDOWN, 0);
      Thread.Sleep(14);
      int steps = 10;
      for (int i = 1; i <= steps; i++) {
        double t = (double)i / steps;
        int ix = x1 + (int)Math.Round((x2 - x1) * t);
        int iy = y1 + (int)Math.Round((y2 - y1) * t);
        MovePointerAbsolute(ix, iy);
        Thread.Sleep(7);
      }
      SendMouseFlags(MOUSEEVENTF_LEFTUP, 0);
      return new int[] { x2, y2 };
    } finally {
      if (restore) {
        Thread.Sleep(18);
        SetCursorPos(prevPt.X, prevPt.Y);
        if (prevFg != IntPtr.Zero && prevFg != hwnd) ActivateWindow(prevFg);
      }
    }
  }

  public static int[] ScrollAt(IntPtr hwnd, double rx, double ry, double deltaX, double deltaY, bool restore) {
    IntPtr prevFg = GetForegroundWindow();
    POINT prevPt;
    GetCursorPos(out prevPt);
    RECT r;
    if (!GetWindowRect(hwnd, out r)) return null;
    int sx = r.Left + (int)Math.Round((r.Right - r.Left) * Math.Max(0.005, Math.Min(0.995, rx)));
    int sy = r.Top + (int)Math.Round((r.Bottom - r.Top) * Math.Max(0.005, Math.Min(0.995, ry)));

    try {
      ActivateWindow(hwnd);
      MovePointerAbsolute(sx, sy);
      Thread.Sleep(10);
      if (Math.Abs(deltaY) > 0.5) {
        int wheel = (int)Math.Round(-deltaY * 1.2);
        if (wheel > 0 && wheel < 120) wheel = 120;
        if (wheel < 0 && wheel > -120) wheel = -120;
        wheel = Math.Max(-1200, Math.Min(1200, wheel));
        SendMouseFlags(MOUSEEVENTF_WHEEL, unchecked((uint)wheel));
      }
      if (Math.Abs(deltaX) > 0.5) {
        int hwheel = (int)Math.Round(deltaX * 1.2);
        if (hwheel > 0 && hwheel < 120) hwheel = 120;
        if (hwheel < 0 && hwheel > -120) hwheel = -120;
        hwheel = Math.Max(-1200, Math.Min(1200, hwheel));
        SendMouseFlags(MOUSEEVENTF_HWHEEL, unchecked((uint)hwheel));
      }
      return new int[] { sx, sy };
    } finally {
      if (restore) {
        Thread.Sleep(14);
        SetCursorPos(prevPt.X, prevPt.Y);
        if (prevFg != IntPtr.Zero && prevFg != hwnd) ActivateWindow(prevFg);
      }
    }
  }

  private static bool IsExtendedVk(ushort vk) {
    return vk == 0x21 || vk == 0x22 || vk == 0x23 || vk == 0x24 ||
           vk == 0x25 || vk == 0x26 || vk == 0x27 || vk == 0x28 ||
           vk == 0x2D || vk == 0x2E;
  }

  private static void SendVk(ushort vk, bool keyUp) {
    var inp = new INPUT[1];
    inp[0].type = INPUT_KEYBOARD;
    inp[0].U.ki.wVk = vk;
    uint flags = keyUp ? KEYEVENTF_KEYUP : 0;
    if (IsExtendedVk(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
    inp[0].U.ki.dwFlags = flags;
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }

  private static void SendUnicodeString(string text) {
    foreach (char ch in text) {
      if (ch == '\\r') continue;
      if (ch == '\\n') {
        SendVk(0x0D, false);
        SendVk(0x0D, true);
        continue;
      }
      var inp = new INPUT[2];
      inp[0].type = INPUT_KEYBOARD;
      inp[0].U.ki.wScan = (ushort)ch;
      inp[0].U.ki.dwFlags = KEYEVENTF_UNICODE;
      inp[1].type = INPUT_KEYBOARD;
      inp[1].U.ki.wScan = (ushort)ch;
      inp[1].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
      SendInput(2, inp, Marshal.SizeOf(typeof(INPUT)));
    }
  }

  public static void SendCtrlV() {
    SendVk(0x11, false);
    Thread.Sleep(8);
    SendVk(0x56, false);
    Thread.Sleep(8);
    SendVk(0x56, true);
    Thread.Sleep(8);
    SendVk(0x11, true);
  }

  private static ushort ParseVk(string token) {
    string k = token.Trim().ToLowerInvariant();
    switch (k) {
      case "enter": case "return": return 0x0D;
      case "esc": case "escape": return 0x1B;
      case "tab": return 0x09;
      case "backspace": case "bs": return 0x08;
      case "delete": case "del": return 0x2E;
      case "insert": case "ins": return 0x2D;
      case "space": case " ": return 0x20;
      case "up": case "arrowup": return 0x26;
      case "down": case "arrowdown": return 0x28;
      case "left": case "arrowleft": return 0x25;
      case "right": case "arrowright": return 0x27;
      case "home": return 0x24;
      case "end": return 0x23;
      case "pageup": case "pgup": return 0x21;
      case "pagedown": case "pgdn": return 0x22;
      case "f1": return 0x70; case "f2": return 0x71; case "f3": return 0x72; case "f4": return 0x73;
      case "f5": return 0x74; case "f6": return 0x75; case "f7": return 0x76; case "f8": return 0x77;
      case "f9": return 0x78; case "f10": return 0x79; case "f11": return 0x7A; case "f12": return 0x7B;
      case "ctrl": case "control": return 0x11;
      case "shift": return 0x10;
      case "alt": case "menu": return 0x12;
      case "win": case "meta": case "lwin": return 0x5B;
    }
    if (k.Length == 1) {
      char c = char.ToUpperInvariant(k[0]);
      if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (ushort)c;
    }
    return 0;
  }

  public static bool SendHotkey(IntPtr hwnd, string keys, bool restore) {
    IntPtr prevFg = GetForegroundWindow();
    POINT prevPt;
    GetCursorPos(out prevPt);
    try {
      ActivateWindow(hwnd);
      string raw = (keys ?? "").Trim();
      if (raw.Length == 0) return false;
      string[] parts = raw.Split('+');
      var mods = new List<ushort>();
      ushort mainVk = 0;
      for (int i = 0; i < parts.Length; i++) {
        string p = parts[i].Trim();
        if (p.Length == 0) continue;
        ushort vk = ParseVk(p);
        if (i < parts.Length - 1 && (vk == 0x10 || vk == 0x11 || vk == 0x12 || vk == 0x5B)) {
          mods.Add(vk);
        } else {
          mainVk = vk;
        }
      }
      if (mainVk == 0) {
        if (raw.Length == 1) {
          SendUnicodeString(raw);
          return true;
        }
        return false;
      }
      foreach (ushort m in mods) SendVk(m, false);
      if (mods.Count > 0) Thread.Sleep(8);
      SendVk(mainVk, false);
      Thread.Sleep(10);
      SendVk(mainVk, true);
      if (mods.Count > 0) Thread.Sleep(8);
      for (int i = mods.Count - 1; i >= 0; i--) SendVk(mods[i], true);
      return true;
    } finally {
      if (restore) {
        Thread.Sleep(18);
        SetCursorPos(prevPt.X, prevPt.Y);
        if (prevFg != IntPtr.Zero && prevFg != hwnd) ActivateWindow(prevFg);
      }
    }
  }

  public static void TypeUnicode(IntPtr hwnd, string text, bool restore) {
    IntPtr prevFg = GetForegroundWindow();
    POINT prevPt;
    GetCursorPos(out prevPt);
    try {
      ActivateWindow(hwnd);
      SendUnicodeString(text);
    } finally {
      if (restore) {
        Thread.Sleep(18);
        SetCursorPos(prevPt.X, prevPt.Y);
        if (prevFg != IntPtr.Zero && prevFg != hwnd) ActivateWindow(prevFg);
      }
    }
  }
}
"@

[CalciteStageNative]::InitDpi()
[Console]::Out.WriteLine('${READY_MARKER}')
[Console]::Out.Flush()

while (($line = [Console]::In.ReadLine()) -ne $null) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $req = $line | ConvertFrom-Json
    $action = if ($null -ne $req.action -and [string]$req.action -ne '') { [string]$req.action } else { 'interact' }
    if ($action -eq 'list_windows') {
      $wins = [CalciteStageNative]::ListVisibleWindows()
      $out = @{ ok = $true; windows = @($wins) } | ConvertTo-Json -Depth 4 -Compress
      [Console]::Out.WriteLine('${RES_PREFIX}' + $out)
      [Console]::Out.Flush()
      continue
    }

    $hwndLong = if ($null -ne $req.hwnd) { [long]$req.hwnd } else { 0L }
    $h = [CalciteStageNative]::ResolveWindow($hwndLong, [string]$req.processHint, [string]$req.displayName)
    if ($h -eq [IntPtr]::Zero) {
      $out = @{ ok = $false; error = 'window_not_found'; detail = '未找到目标应用窗口，请先移入舞台或启动该应用。' } | ConvertTo-Json -Compress
      [Console]::Out.WriteLine('${RES_PREFIX}' + $out)
      [Console]::Out.Flush()
      continue
    }

    $title = [CalciteStageNative]::GetTitle($h)
    if ($action -eq 'capture') {
      $preferCopy = [bool]$req.preferScreenCopy
      $cap = [CalciteStageNative]::CaptureWindowPng($h, $preferCopy)
      if ($null -eq $cap) {
        $out = @{ ok = $false; hwnd = $h.ToInt64(); title = $title; error = 'capture_blank_or_minimized'; detail = "窗口「$title」当前最小化或返回空白帧" } | ConvertTo-Json -Compress
      } else {
        $out = @{
          ok = $true
          hwnd = $h.ToInt64()
          title = $title
          width = $cap.width
          height = $cap.height
          method = $cap.method
          imageBase64 = $cap.base64
          mimeType = 'image/png'
          detail = "原生 1:1 高清直出「$title」（$($cap.width)×$($cap.height) · $($cap.method)）"
        } | ConvertTo-Json -Compress
      }
      [Console]::Out.WriteLine('${RES_PREFIX}' + $out)
      [Console]::Out.Flush()
      continue
    }

    $restore = [bool]$req.restoreCursorAndFocus
    $kind = [string]$req.kind
    $resObj = $null

    if ($kind -eq 'click' -or $kind -eq 'double_click' -or $kind -eq 'right_click') {
      $rx = if ($null -ne $req.rx) { [double]$req.rx } else { 0.5 }
      $ry = if ($null -ne $req.ry) { [double]$req.ry } else { 0.5 }
      $clicks = if ($kind -eq 'double_click') { 2 } else { 1 }
      $rightBtn = ($kind -eq 'right_click')
      $pt = [CalciteStageNative]::ClickAt($h, $rx, $ry, $rightBtn, $clicks, $restore)
      $resObj = @{
        ok = ($null -ne $pt)
        hwnd = $h.ToInt64()
        title = $title
        screenX = if ($null -ne $pt) { $pt[0] } else { 0 }
        screenY = if ($null -ne $pt) { $pt[1] } else { 0 }
        detail = "已在「$title」执行 $kind"
      }
    } elseif ($kind -eq 'drag') {
      $rx = if ($null -ne $req.rx) { [double]$req.rx } else { 0.5 }
      $ry = if ($null -ne $req.ry) { [double]$req.ry } else { 0.5 }
      $toRx = if ($null -ne $req.toRx) { [double]$req.toRx } else { $rx }
      $toRy = if ($null -ne $req.toRy) { [double]$req.toRy } else { $ry }
      $pt = [CalciteStageNative]::DragBetween($h, $rx, $ry, $toRx, $toRy, $restore)
      $resObj = @{
        ok = ($null -ne $pt)
        hwnd = $h.ToInt64()
        title = $title
        screenX = if ($null -ne $pt) { $pt[0] } else { 0 }
        screenY = if ($null -ne $pt) { $pt[1] } else { 0 }
        detail = "已在「$title」完成拖拽"
      }
    } elseif ($kind -eq 'scroll') {
      $rx = if ($null -ne $req.rx) { [double]$req.rx } else { 0.5 }
      $ry = if ($null -ne $req.ry) { [double]$req.ry } else { 0.5 }
      $dx = if ($null -ne $req.deltaX) { [double]$req.deltaX } else { 0.0 }
      $dy = if ($null -ne $req.deltaY) { [double]$req.deltaY } else { 0.0 }
      $pt = [CalciteStageNative]::ScrollAt($h, $rx, $ry, $dx, $dy, $restore)
      $resObj = @{
        ok = ($null -ne $pt)
        hwnd = $h.ToInt64()
        title = $title
        screenX = if ($null -ne $pt) { $pt[0] } else { 0 }
        screenY = if ($null -ne $pt) { $pt[1] } else { 0 }
        detail = "已在「$title」滚动"
      }
    } elseif ($kind -eq 'type') {
      $txt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String([string]$req.textBase64))
      $prevFg = [CalciteStageNative]::GetForegroundWindow()
      $prevPt = New-Object CalciteStageNative+POINT
      [CalciteStageNative]::GetCursorPos([ref]$prevPt) | Out-Null
      $pasted = $false
      $prevClip = $null
      try {
        try { if ([System.Windows.Forms.Clipboard]::ContainsText()) { $prevClip = [System.Windows.Forms.Clipboard]::GetText() } } catch {}
        for ($retry = 0; $retry -lt 3; $retry++) {
          try {
            [System.Windows.Forms.Clipboard]::SetText($txt)
            $pasted = $true
            break
          } catch {
            Start-Sleep -Milliseconds 15
          }
        }
        if ($pasted) {
          [CalciteStageNative]::ActivateWindow($h)
          [CalciteStageNative]::SendCtrlV()
          Start-Sleep -Milliseconds 40
          if ($null -ne $prevClip) {
            try { [System.Windows.Forms.Clipboard]::SetText($prevClip) } catch {}
          }
        }
      } finally {
        if ($restore -and $pasted) {
          Start-Sleep -Milliseconds 14
          [CalciteStageNative]::SetCursorPos($prevPt.X, $prevPt.Y) | Out-Null
          if ($prevFg -ne [IntPtr]::Zero -and $prevFg -ne $h) {
            [CalciteStageNative]::ActivateWindow($prevFg)
          }
        }
      }
      if (-not $pasted) {
        [CalciteStageNative]::TypeUnicode($h, $txt, $restore)
      }
      $resObj = @{ ok = $true; hwnd = $h.ToInt64(); title = $title; detail = "已向「$title」输入 $($txt.Length) 字符" }
    } elseif ($kind -eq 'hotkey') {
      $okKey = [CalciteStageNative]::SendHotkey($h, [string]$req.keys, $restore)
      $resObj = @{ ok = $okKey; hwnd = $h.ToInt64(); title = $title; detail = "已向「$title」发送按键 $($req.keys)" }
    } else {
      $resObj = @{ ok = $false; error = 'unknown_kind'; detail = "未知交互类型: $kind" }
    }

    $json = $resObj | ConvertTo-Json -Compress
    [Console]::Out.WriteLine('${RES_PREFIX}' + $json)
    [Console]::Out.Flush()
  } catch {
    $errJson = @{ ok = $false; error = 'worker_exception'; detail = $_.Exception.Message } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine('${RES_PREFIX}' + $errJson)
    [Console]::Out.Flush()
  }
}
`;

interface PendingCall {
  resolve: (res: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class Win32InputWorker {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private scriptFile: string | null = null;
  private readyPromise: Promise<void> | null = null;
  private stdoutBuf = "";
  private activeCall: PendingCall | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private exitListenerAttached = false;
  private readonly onProcessExit = (): void => {
    this.dispose();
  };

  constructor() {
    process.once("exit", this.onProcessExit);
    this.exitListenerAttached = true;
  }

  private bumpIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.stopProcess();
    }, IDLE_TTL_MS);
    this.idleTimer.unref?.();
  }

  private stopProcess(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const p = this.proc;
    this.proc = null;
    const sf = this.scriptFile;
    this.scriptFile = null;
    this.readyPromise = null;
    this.stdoutBuf = "";
    if (this.activeCall) {
      clearTimeout(this.activeCall.timer);
      this.activeCall.reject(new Error("win32_input_worker_closed"));
      this.activeCall = null;
    }
    if (p && !p.killed) {
      try {
        p.stdin.end();
      } catch (err) {
        console.debug("[win32-input-worker] close stdin on stop failed:", err);
      }
      getProcessSupervisor().killSync(p, "SIGKILL");
    }
    if (sf) {
      try {
        rmSync(sf, { force: true });
      } catch (err) {
        console.debug("[win32-input-worker] remove temp script failed:", err);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.exitListenerAttached) {
      this.exitListenerAttached = false;
      try {
        process.removeListener("exit", this.onProcessExit);
      } catch (err) {
        console.debug("[win32-input-worker] remove exit listener failed:", err);
      }
    }
    try {
      this.stopProcess();
    } catch (err) {
      console.debug("[win32-input-worker] stopProcess during dispose failed:", err);
    }
  }

  private ensureReady(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error("win32_input_worker_disposed"));
    }
    if (this.proc && this.readyPromise && !this.proc.killed) {
      return this.readyPromise;
    }
    this.stopProcess();

    this.readyPromise = new Promise<void>((resolveReady, rejectReady) => {
      const sf = join(tmpdir(), `calcite-stage-worker-${process.pid}-${Date.now().toString(36)}.ps1`);
      try {
        // UTF-8 BOM 确保 Windows PowerShell 5.1 正确识别中文字符
        writeFileSync(sf, `\uFEFF${WORKER_PS_SCRIPT}`, "utf8");
      } catch (err) {
        rejectReady(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      this.scriptFile = sf;

      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", sf],
        { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
      );
      getProcessSupervisor().register(child, {
        kind: "win32-input-worker",
        label: "win32-input-ps",
      });
      this.proc = child;
      this.stdoutBuf = "";
      let stderrBuf = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderrBuf = (stderrBuf + chunk).slice(-1200);
      });

      let settledReady = false;
      const bootTimer = setTimeout(() => {
        if (!settledReady) {
          settledReady = true;
          this.stopProcess();
          rejectReady(new Error(`win32_input_worker_boot_timeout:${stderrBuf.trim()}`));
        }
      }, 12_000);
      bootTimer.unref?.();

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        this.stdoutBuf += chunk;
        let idx = this.stdoutBuf.indexOf("\n");
        while (idx >= 0) {
          const line = this.stdoutBuf.slice(0, idx).replace(/\r$/, "");
          this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
          idx = this.stdoutBuf.indexOf("\n");

          if (!settledReady && line.includes(READY_MARKER)) {
            settledReady = true;
            clearTimeout(bootTimer);
            resolveReady();
            continue;
          }
          const markerPos = line.indexOf(RES_PREFIX);
          if (markerPos >= 0 && this.activeCall) {
            const payload = line.slice(markerPos + RES_PREFIX.length).trim();
            const call = this.activeCall;
            this.activeCall = null;
            clearTimeout(call.timer);
            try {
              call.resolve(JSON.parse(payload) as unknown);
            } catch (err) {
              call.reject(err instanceof Error ? err : new Error(String(err)));
            }
          }
        }
      });

      child.on("error", (err) => {
        if (!settledReady) {
          settledReady = true;
          clearTimeout(bootTimer);
          rejectReady(err);
        }
        this.stopProcess();
      });

      child.on("exit", () => {
        if (!settledReady) {
          settledReady = true;
          clearTimeout(bootTimer);
          rejectReady(new Error(`win32_input_worker_exited_during_boot:${stderrBuf.trim()}`));
        }
        if (this.proc === child) {
          this.stopProcess();
        }
      });
    });

    return this.readyPromise;
  }

  private async sendCommand<T>(req: object, timeoutMs: number): Promise<T> {
    const run = async (): Promise<T> => {
      await this.ensureReady();
      const child = this.proc;
      if (!child || child.killed) {
        throw new Error("win32_input_worker_unavailable");
      }
      this.bumpIdleTimer();

      return await new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.activeCall) {
            this.activeCall = null;
          }
          this.stopProcess();
          reject(new Error("win32_input_worker_timeout"));
        }, timeoutMs);
        this.activeCall = { resolve: resolve as (v: unknown) => void, reject, timer };
        child.stdin.write(`${JSON.stringify(req)}\n`, "utf8");
      });
    };

    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async interact(req: Win32WorkerInteractReq, timeoutMs = 6000): Promise<Win32WorkerInteractRes> {
    if (this.disposed) {
      return { ok: false, error: "worker_disposed", detail: "Win32 输入桥接器已释放" };
    }
    return this.sendCommand<Win32WorkerInteractRes>({ ...req, action: "interact" }, timeoutMs);
  }

  async capture(req: Omit<Win32WorkerCaptureReq, "action">, timeoutMs = 6000): Promise<Win32WorkerCaptureRes> {
    if (this.disposed) {
      return { ok: false, error: "worker_disposed", detail: "Win32 抓帧桥接器已释放" };
    }
    return this.sendCommand<Win32WorkerCaptureRes>({ ...req, action: "capture" }, timeoutMs);
  }

  async listWindows(timeoutMs = 5000): Promise<Win32WorkerListWindowsRes> {
    if (this.disposed) {
      return { ok: false, windows: [], error: "worker_disposed" };
    }
    return this.sendCommand<Win32WorkerListWindowsRes>({ action: "list_windows" }, timeoutMs);
  }
}
