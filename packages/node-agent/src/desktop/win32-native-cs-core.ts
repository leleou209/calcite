/**
 * @calcite/node-agent/desktop —— Win32 原生 C# 内核（上半部分：P/Invoke、窗口枚举、鼠标/键盘/剪贴板/输入与核心截屏）。
 * 拆自 `desktop-driver.ts`，保持 `POWERSHELL_BOOTSTRAP` 逐字节等价。
 */
export const WIN32_NATIVE_CS_CORE = String.raw`using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Forms;

public static class CalciteDesktopNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT {
    public int X;
    public int Y;
  }

  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

  [DllImport("user32.dll")]
  private static extern int GetWindowTextLength(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  [DllImport("user32.dll")]
  private static extern bool GetCursorPos(out POINT lpPoint);

  [DllImport("user32.dll")]
  private static extern bool SetCursorPos(int X, int Y);

  [DllImport("user32.dll")]
  private static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);

  [DllImport("user32.dll")]
  private static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

  [DllImport("user32.dll")]
  private static extern short GetAsyncKeyState(int vKey);

  [DllImport("user32.dll")]
  private static extern bool SetProcessDPIAware();

  [DllImport("user32.dll")]
  private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

  [DllImport("user32.dll")]
  private static extern uint GetDpiForWindow(IntPtr hwnd);

  [DllImport("user32.dll")]
  private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);

  [DllImport("dwmapi.dll")]
  private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

  private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  private const uint MOUSEEVENTF_LEFTUP = 0x0004;
  private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  private const uint MOUSEEVENTF_WHEEL = 0x0800;
  private const uint KEYEVENTF_KEYUP = 0x0002;
  private const int SW_RESTORE = 9;
  private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
  private const uint PW_RENDERFULLCONTENT = 0x00000002;
  private const int GRID_COLS = 32;
  private const int GRID_ROWS = 18;

  static CalciteDesktopNative() {
    bool dpiOk = false;
    try {
      dpiOk = SetProcessDpiAwarenessContext(new IntPtr(-4));
    } catch { }
    if (!dpiOk) {
      try { SetProcessDPIAware(); } catch { }
    }
  }

  private static bool GetAccurateWindowRect(IntPtr hWnd, out RECT rect) {
    rect = new RECT();
    try {
      int hr = DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT)));
      if (hr == 0 && (rect.Right - rect.Left) > 0 && (rect.Bottom - rect.Top) > 0) {
        return true;
      }
    } catch { }
    return GetWindowRect(hWnd, out rect);
  }

  private static double GetWindowDisplayScale(IntPtr hWnd) {
    try {
      if (hWnd != IntPtr.Zero) {
        uint dpi = GetDpiForWindow(hWnd);
        if (dpi >= 72 && dpi <= 480) {
          return Math.Round((double)dpi / 96.0, 3);
        }
      }
    } catch { }
    return 1.0;
  }

  public static Dictionary<string, object> GetCursorPosition() {
    POINT pt;
    if (!GetCursorPos(out pt)) {
      return null;
    }
    return new Dictionary<string, object> {
      { "x", pt.X },
      { "y", pt.Y }
    };
  }

  public static string CheckFailsafe() {
    POINT pt;
    if (GetCursorPos(out pt)) {
      Rectangle vs = SystemInformation.VirtualScreen;
      if (Math.Abs(pt.X - vs.Left) <= 2 && Math.Abs(pt.Y - vs.Top) <= 2) {
        return "cursor-top-left-corner";
      }
    }
    bool ctrl = (GetAsyncKeyState(0x11) & 0x8000) != 0;
    bool shift = (GetAsyncKeyState(0x10) & 0x8000) != 0;
    bool alt = (GetAsyncKeyState(0x12) & 0x8000) != 0;
    bool xKey = (GetAsyncKeyState(0x58) & 0x8000) != 0;
    if (ctrl && shift && alt && xKey) {
      return "hotkey-ctrl-shift-alt-x";
    }
    return null;
  }

  public static Dictionary<string, object> BuildWindowInfo(IntPtr hWnd, IntPtr fg) {
    int len = GetWindowTextLength(hWnd);
    if (len <= 0) return null;
    var sb = new StringBuilder(len + 1);
    GetWindowText(hWnd, sb, sb.Capacity);
    string title = sb.ToString().Trim();
    if (string.IsNullOrEmpty(title)) return null;

    RECT rect;
    if (!GetAccurateWindowRect(hWnd, out rect)) return null;
    int width = rect.Right - rect.Left;
    int height = rect.Bottom - rect.Top;
    bool minimized = IsIconic(hWnd);
    if (!minimized && (width <= 0 || height <= 0)) return null;

    uint pid;
    GetWindowThreadProcessId(hWnd, out pid);
    string procName = "";
    try {
      procName = Process.GetProcessById((int)pid).ProcessName;
    } catch { }

    return new Dictionary<string, object> {
      { "handle", "0x" + hWnd.ToInt64().ToString("X") },
      { "pid", (int)pid },
      { "processName", procName },
      { "title", title },
      { "x", rect.Left },
      { "y", rect.Top },
      { "width", width },
      { "height", height },
      { "isForeground", hWnd == fg },
      { "isMinimized", minimized }
    };
  }

  public static List<Dictionary<string, object>> ListWindows() {
    var list = new List<Dictionary<string, object>>();
    IntPtr fg = GetForegroundWindow();
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      var info = BuildWindowInfo(hWnd, fg);
      if (info != null) list.Add(info);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  private static IntPtr FindWindowByQuery(string query) {
    if (string.IsNullOrWhiteSpace(query)) return GetForegroundWindow();
    string q = query.Trim();
    IntPtr matched = IntPtr.Zero;
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      string handleHex = "0x" + hWnd.ToInt64().ToString("X");
      if (string.Equals(handleHex, q, StringComparison.OrdinalIgnoreCase)) {
        matched = hWnd;
        return false;
      }
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 1);
      GetWindowText(hWnd, sb, sb.Capacity);
      string title = sb.ToString();
      if (title.IndexOf(q, StringComparison.OrdinalIgnoreCase) >= 0) {
        matched = hWnd;
        return false;
      }
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      try {
        string procName = Process.GetProcessById((int)pid).ProcessName;
        if (!string.IsNullOrEmpty(procName) && procName.IndexOf(q, StringComparison.OrdinalIgnoreCase) >= 0) {
          matched = hWnd;
          return false;
        }
      } catch { }
      return true;
    }, IntPtr.Zero);
    return matched;
  }

  public static Dictionary<string, object> FocusWindow(string query) {
    IntPtr hWnd = FindWindowByQuery(query);
    if (hWnd == IntPtr.Zero) {
      return new Dictionary<string, object> {
        { "ok", false },
        { "error", "Window not found matching: " + query }
      };
    }
    if (IsIconic(hWnd)) {
      ShowWindow(hWnd, SW_RESTORE);
    }
    SetForegroundWindow(hWnd);
    Thread.Sleep(50);
    IntPtr fg = GetForegroundWindow();
    var info = BuildWindowInfo(hWnd, fg);
    return new Dictionary<string, object> {
      { "ok", true },
      { "window", info }
    };
  }

  public static void Click(int x, int y, string button, int clicks) {
    SetCursorPos(x, y);
    Thread.Sleep(25);
    uint down = MOUSEEVENTF_LEFTDOWN;
    uint up = MOUSEEVENTF_LEFTUP;
    if (button == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
    else if (button == "middle") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }
    int count = Math.Max(1, Math.Min(clicks, 3));
    for (int i = 0; i < count; i++) {
      mouse_event(down, 0, 0, 0, UIntPtr.Zero);
      Thread.Sleep(20);
      mouse_event(up, 0, 0, 0, UIntPtr.Zero);
      if (i + 1 < count) Thread.Sleep(40);
    }
  }

  public static void Drag(int fromX, int fromY, int toX, int toY, int durationMs) {
    int dur = Math.Max(50, Math.Min(durationMs, 3000));
    int steps = Math.Max(5, Math.Min(40, dur / 15));
    int delay = Math.Max(5, dur / steps);
    SetCursorPos(fromX, fromY);
    Thread.Sleep(30);
    mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    try {
      for (int i = 1; i <= steps; i++) {
        string fs = CheckFailsafe();
        if (!string.IsNullOrEmpty(fs)) {
          throw new Exception("FAILSAFE_TRIGGERED: " + fs);
        }
        int cx = fromX + (toX - fromX) * i / steps;
        int cy = fromY + (toY - fromY) * i / steps;
        SetCursorPos(cx, cy);
        Thread.Sleep(delay);
      }
    } finally {
      mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
    }
  }

  public static void Scroll(int delta, bool hasPos, int x, int y) {
    if (hasPos) {
      SetCursorPos(x, y);
      Thread.Sleep(20);
    }
    mouse_event(MOUSEEVENTF_WHEEL, 0, 0, delta * 120, UIntPtr.Zero);
  }

  private static byte ResolveVirtualKey(string raw) {
    string k = (raw ?? "").Trim().ToLowerInvariant();
    switch (k) {
      case "ctrl": case "control": return 0x11;
      case "shift": return 0x10;
      case "alt": case "menu": return 0x12;
      case "win": case "meta": case "cmd": case "lwin": return 0x5B;
      case "enter": case "return": return 0x0D;
      case "tab": return 0x09;
      case "esc": case "escape": return 0x1B;
      case "space": return 0x20;
      case "backspace": case "back": return 0x08;
      case "delete": case "del": return 0x2E;
      case "insert": case "ins": return 0x2D;
      case "home": return 0x24;
      case "end": return 0x23;
      case "pageup": case "pgup": return 0x21;
      case "pagedown": case "pgdn": return 0x22;
      case "left": return 0x25;
      case "up": return 0x26;
      case "right": return 0x27;
      case "down": return 0x28;
      case "f1": return 0x70;
      case "f2": return 0x71;
      case "f3": return 0x72;
      case "f4": return 0x73;
      case "f5": return 0x74;
      case "f6": return 0x75;
      case "f7": return 0x76;
      case "f8": return 0x77;
      case "f9": return 0x78;
      case "f10": return 0x79;
      case "f11": return 0x7A;
      case "f12": return 0x7B;
      default:
        if (k.Length == 1) {
          char c = char.ToUpperInvariant(k[0]);
          if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (byte)c;
        }
        return 0;
    }
  }

  public static void SendHotkey(string[] keys) {
    var vks = new List<byte>();
    foreach (var k in keys) {
      byte vk = ResolveVirtualKey(k);
      if (vk != 0) vks.Add(vk);
    }
    if (vks.Count == 0) throw new Exception("No valid virtual keys in hotkey");
    for (int i = 0; i < vks.Count; i++) {
      keybd_event(vks[i], 0, 0, UIntPtr.Zero);
      Thread.Sleep(15);
    }
    for (int i = vks.Count - 1; i >= 0; i--) {
      keybd_event(vks[i], 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
      Thread.Sleep(15);
    }
  }

  public static string ClipboardRead() {
    string result = "";
    Exception err = null;
    var t = new Thread(() => {
      try {
        if (Clipboard.ContainsText()) result = Clipboard.GetText();
      } catch (Exception ex) { err = ex; }
    });
    t.SetApartmentState(ApartmentState.STA);
    t.Start();
    t.Join(3000);
    if (err != null) throw err;
    return result ?? "";
  }

  public static void ClipboardWrite(string text) {
    Exception err = null;
    var t = new Thread(() => {
      try {
        if (string.IsNullOrEmpty(text)) Clipboard.Clear();
        else Clipboard.SetText(text);
      } catch (Exception ex) { err = ex; }
    });
    t.SetApartmentState(ApartmentState.STA);
    t.Start();
    t.Join(3000);
    if (err != null) throw err;
  }

  public static void TypeText(string text) {
    if (string.IsNullOrEmpty(text)) return;
    string prev = null;
    bool hadPrev = false;
    try {
      prev = ClipboardRead();
      hadPrev = !string.IsNullOrEmpty(prev);
    } catch { }
    ClipboardWrite(text);
    Thread.Sleep(30);
    SendHotkey(new string[] { "ctrl", "v" });
    Thread.Sleep(60);
    if (hadPrev) {
      try { ClipboardWrite(prev); } catch { }
    }
  }

  private static int[] ComputeLumaGrid32x18(Bitmap bmp, out string contentHash) {
    int[] grid = new int[GRID_COLS * GRID_ROWS];
    int w = bmp.Width;
    int h = bmp.Height;
    if (w <= 0 || h <= 0) {
      contentHash = "00000000";
      return grid;
    }
    BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
    try {
      int stride = Math.Abs(bd.Stride);
      byte[] buf = new byte[stride * h];
      Marshal.Copy(bd.Scan0, buf, 0, buf.Length);
      uint fnv = 2166136261u;
      for (int row = 0; row < GRID_ROWS; row++) {
        int y0 = (row * h) / GRID_ROWS;
        int y1 = Math.Max(y0 + 1, ((row + 1) * h) / GRID_ROWS);
        for (int col = 0; col < GRID_COLS; col++) {
          int x0 = (col * w) / GRID_COLS;
          int x1 = Math.Max(x0 + 1, ((col + 1) * w) / GRID_COLS);
          int sum = 0;
          int samples = 0;
          for (int sy = 0; sy < 3; sy++) {
            int py = y0 + ((y1 - y0) * (sy * 2 + 1)) / 6;
            if (py >= h) py = h - 1;
            int rowOff = py * stride;
            for (int sx = 0; sx < 3; sx++) {
              int px = x0 + ((x1 - x0) * (sx * 2 + 1)) / 6;
              if (px >= w) px = w - 1;
              int off = rowOff + px * 4;
              if (off + 2 < buf.Length) {
                int bVal = buf[off];
                int gVal = buf[off + 1];
                int rVal = buf[off + 2];
                sum += (299 * rVal + 587 * gVal + 114 * bVal) / 1000;
                samples++;
              }
            }
          }
          int avg = samples > 0 ? (sum / samples) : 0;
          grid[row * GRID_COLS + col] = avg;
          uint quantized = (uint)(avg >> 3);
          fnv ^= quantized;
          fnv *= 16777619u;
        }
      }
      contentHash = fnv.ToString("x8");
    } finally {
      bmp.UnlockBits(bd);
    }
    return grid;
  }

  private static bool IsMostlyBlankBitmap(Bitmap bmp) {
    int w = bmp.Width;
    int h = bmp.Height;
    if (w <= 0 || h <= 0) return true;
    int nonZero = 0;
    for (int gy = 1; gy <= 4; gy++) {
      int py = Math.Min(h - 1, (h * gy) / 5);
      for (int gx = 1; gx <= 4; gx++) {
        int px = Math.Min(w - 1, (w * gx) / 5);
        Color c = bmp.GetPixel(px, py);
        if (c.R > 2 || c.G > 2 || c.B > 2) nonZero++;
      }
    }
    return nonZero == 0;
  }

  private static void CompareGrids(
    int[] gridA,
    int[] gridB,
    Rectangle bounds,
    string captureSource,
    out List<Dictionary<string, object>> changedRegions,
    out double changeRatio
  ) {
    changedRegions = new List<Dictionary<string, object>>();
    changeRatio = 0.0;
    if (gridA == null || gridB == null || gridA.Length != GRID_COLS * GRID_ROWS || gridB.Length != GRID_COLS * GRID_ROWS) {
      return;
    }
    POINT cursorPt;
    bool hasCursor = GetCursorPos(out cursorPt);
    int curColMin = -1, curColMax = -1, curRowMin = -1, curRowMax = -1;
    if (hasCursor && bounds.Width > 0 && bounds.Height > 0) {
      int relX = cursorPt.X - bounds.X;
      int relY = cursorPt.Y - bounds.Y;
      if (relX >= -24 && relX <= bounds.Width + 24 && relY >= -24 && relY <= bounds.Height + 24) {
        curColMin = Math.Max(0, ((relX - 24) * GRID_COLS) / bounds.Width);
        curColMax = Math.Min(GRID_COLS - 1, ((relX + 24) * GRID_COLS) / bounds.Width);
        curRowMin = Math.Max(0, ((relY - 24) * GRID_ROWS) / bounds.Height);
        curRowMax = Math.Min(GRID_ROWS - 1, ((relY + 24) * GRID_ROWS) / bounds.Height);
      }
    }

    bool[,] mask = new bool[GRID_ROWS, GRID_COLS];
    int changedBlocks = 0;
    int activeBlocks = 0;
    for (int r = 0; r < GRID_ROWS; r++) {
      for (int c = 0; c < GRID_COLS; c++) {
        bool inCursor = curColMin >= 0 && c >= curColMin && c <= curColMax && r >= curRowMin && r <= curRowMax;
        bool inClock = captureSource == "virtual-screen" && r == GRID_ROWS - 1 && c >= GRID_COLS - 3;
        if (inCursor || inClock) continue;
        activeBlocks++;
        int idx = r * GRID_COLS + c;
        if (Math.Abs(gridA[idx] - gridB[idx]) >= 12) {
          mask[r, c] = true;
          changedBlocks++;
        }
      }
    }
    changeRatio = activeBlocks > 0 ? Math.Round((double)changedBlocks / (double)activeBlocks, 4) : 0.0;
    if (changedBlocks == 0 || bounds.Width <= 0 || bounds.Height <= 0) return;

    bool[,] visited = new bool[GRID_ROWS, GRID_COLS];
    int[] dr = new int[] { -1, 1, 0, 0 };
    int[] dc = new int[] { 0, 0, -1, 1 };
    for (int r = 0; r < GRID_ROWS; r++) {
      for (int c = 0; c < GRID_COLS; c++) {
        if (!mask[r, c] || visited[r, c]) continue;
        int minR = r, maxR = r, minC = c, maxC = c;
        var q = new Queue<int>();
        q.Enqueue(r * GRID_COLS + c);
        visited[r, c] = true;
        while (q.Count > 0) {
          int cur = q.Dequeue();
          int cr = cur / GRID_COLS;
          int cc = cur % GRID_COLS;
          if (cr < minR) minR = cr;
          if (cr > maxR) maxR = cr;
          if (cc < minC) minC = cc;
          if (cc > maxC) maxC = cc;
          for (int k = 0; k < 4; k++) {
            int nr = cr + dr[k];
            int nc = cc + dc[k];
            if (nr >= 0 && nr < GRID_ROWS && nc >= 0 && nc < GRID_COLS && mask[nr, nc] && !visited[nr, nc]) {
              visited[nr, nc] = true;
              q.Enqueue(nr * GRID_COLS + nc);
            }
          }
        }
        int rx = (minC * bounds.Width) / GRID_COLS;
        int ry = (minR * bounds.Height) / GRID_ROWS;
        int rw = Math.Max(1, (((maxC + 1) * bounds.Width) / GRID_COLS) - rx);
        int rh = Math.Max(1, (((maxR + 1) * bounds.Height) / GRID_ROWS) - ry);
        changedRegions.Add(new Dictionary<string, object> {
          { "x", rx },
          { "y", ry },
          { "width", rw },
          { "height", rh }
        });
      }
    }
  }

  private static Bitmap CaptureBitmapCore(
    string windowTitle,
    bool preferBackground,
    bool strictWindow,
    out Rectangle bounds,
    out double displayScale,
    out string captureSource,
    out Dictionary<string, object> winInfo,
    out string activeTitle,
    out string error
  ) {
    bounds = SystemInformation.VirtualScreen;
    if (bounds.Width <= 0 || bounds.Height <= 0) bounds = Screen.PrimaryScreen.Bounds;
    displayScale = 1.0;
    captureSource = "virtual-screen";
    winInfo = null;
    activeTitle = "";
    error = null;

    IntPtr fg = GetForegroundWindow();
    IntPtr target = IntPtr.Zero;
    if (!string.IsNullOrWhiteSpace(windowTitle)) {
      target = FindWindowByQuery(windowTitle);
      if (target == IntPtr.Zero) {
        if (strictWindow) {
          error = "window_not_found: No visible window matching \"" + windowTitle + "\"";
          return null;
        }
      } else {
        RECT r;
        if (!GetAccurateWindowRect(target, out r) || (r.Right - r.Left) <= 0 || (r.Bottom - r.Top) <= 0) {
          if (strictWindow) {
            error = "window_bounds_unavailable: Window \"" + windowTitle + "\" may be minimized or invisible.";
            return null;
          }
        } else {
          bounds = new Rectangle(r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top);
          displayScale = GetWindowDisplayScale(target);
          winInfo = BuildWindowInfo(target, fg);
        }
      }
    }

    IntPtr titleHwnd = target != IntPtr.Zero ? target : fg;
    if (titleHwnd != IntPtr.Zero) {
      int len = GetWindowTextLength(titleHwnd);
      if (len > 0) {
        var sb = new StringBuilder(len + 1);
        GetWindowText(titleHwnd, sb, sb.Capacity);
        activeTitle = sb.ToString();
      }
      if (target == IntPtr.Zero) {
        displayScale = GetWindowDisplayScale(titleHwnd);
        winInfo = BuildWindowInfo(titleHwnd, fg);
      }
    }

    var bmp = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb);
    if (target != IntPtr.Zero && preferBackground) {
      bool printed = false;
      try {
        using (var g = Graphics.FromImage(bmp)) {
          IntPtr hdc = g.GetHdc();
          try {
            printed = PrintWindow(target, hdc, PW_RENDERFULLCONTENT);
          } finally {
            g.ReleaseHdc(hdc);
          }
        }
      } catch {
        printed = false;
      }
      if (printed && !IsMostlyBlankBitmap(bmp)) {
        captureSource = "window-print";
        return bmp;
      }
      // PrintWindow 返回黑帧时，仅在目标窗口处于前景（或非严格后台模式）时回退至桌面区域捕获
      using (var g = Graphics.FromImage(bmp)) {
        g.CopyFromScreen(bounds.Location, System.Drawing.Point.Empty, bounds.Size);
      }
      captureSource = "window-screen";
      return bmp;
    }

    using (var g = Graphics.FromImage(bmp)) {
      g.CopyFromScreen(bounds.Location, System.Drawing.Point.Empty, bounds.Size);
    }
    captureSource = target != IntPtr.Zero ? "window-screen" : "virtual-screen";
    return bmp;
  }

  private static Dictionary<string, object> EncodeBitmapResponse(
    Bitmap bmp,
    Rectangle bounds,
    double displayScale,
    string captureSource,
    Dictionary<string, object> winInfo,
    string activeTitle,
    int[] lumaGrid,
    string contentHash
  ) {
    using (var ms = new MemoryStream()) {
      bmp.Save(ms, ImageFormat.Png);
      var res = new Dictionary<string, object> {
        { "ok", true },
        { "base64", Convert.ToBase64String(ms.ToArray()) },
        { "width", bmp.Width },
        { "height", bmp.Height },
        { "mimeType", "image/png" },
        { "bounds", new Dictionary<string, object> {
            { "x", bounds.X },
            { "y", bounds.Y },
            { "width", bounds.Width },
            { "height", bounds.Height }
          }
        },
        { "displayScale", displayScale },
        { "captureSource", captureSource },
        { "activeWindow", activeTitle },
        { "contentHash", contentHash },
        { "lumaGrid", lumaGrid }
      };
      if (winInfo != null) {
        res["window"] = winInfo;
      }
      return res;
    }
  }`;
