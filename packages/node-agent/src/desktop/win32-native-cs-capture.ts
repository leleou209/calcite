/**
 * @calcite/node-agent/desktop —— Win32 原生 C# 内核（下半部分：扩展截屏、区域缩放、稳定性检测与 UIA 控件树）。
 * 拆自 `desktop-driver.ts`，保持 `POWERSHELL_BOOTSTRAP` 逐字节等价。
 */
export const WIN32_NATIVE_CS_CAPTURE = String.raw`
  public static Dictionary<string, object> CaptureScreenshotEx(string windowTitle, bool preferBackground, bool strictWindow) {
    Rectangle bounds;
    double displayScale;
    string captureSource;
    Dictionary<string, object> winInfo;
    string activeTitle;
    string error;
    using (Bitmap bmp = CaptureBitmapCore(windowTitle, preferBackground, strictWindow, out bounds, out displayScale, out captureSource, out winInfo, out activeTitle, out error)) {
      if (bmp == null) {
        return new Dictionary<string, object> {
          { "ok", false },
          { "error", error ?? "capture_failed" }
        };
      }
      string contentHash;
      int[] grid = ComputeLumaGrid32x18(bmp, out contentHash);
      return EncodeBitmapResponse(bmp, bounds, displayScale, captureSource, winInfo, activeTitle, grid, contentHash);
    }
  }

  public static Dictionary<string, object> CaptureScreenshot(string windowTitle) {
    bool strict = !string.IsNullOrWhiteSpace(windowTitle);
    return CaptureScreenshotEx(windowTitle, true, strict);
  }

  public static Dictionary<string, object> CaptureRegion(string windowTitle, int rx, int ry, int rw, int rh, double zoom, bool strictWindow) {
    Rectangle bounds;
    double displayScale;
    string captureSource;
    Dictionary<string, object> winInfo;
    string activeTitle;
    string error;
    using (Bitmap full = CaptureBitmapCore(windowTitle, true, strictWindow, out bounds, out displayScale, out captureSource, out winInfo, out activeTitle, out error)) {
      if (full == null) {
        return new Dictionary<string, object> {
          { "ok", false },
          { "error", error ?? "capture_failed" }
        };
      }
      int cx = Math.Max(0, Math.Min(full.Width - 1, rx));
      int cy = Math.Max(0, Math.Min(full.Height - 1, ry));
      int cw = Math.Max(1, Math.Min(full.Width - cx, rw));
      int ch = Math.Max(1, Math.Min(full.Height - cy, rh));
      double safeZoom = Math.Max(1.0, Math.Min(3.0, zoom <= 0 ? 2.0 : zoom));
      int outW = Math.Max(1, (int)Math.Round(cw * safeZoom));
      int outH = Math.Max(1, (int)Math.Round(ch * safeZoom));
      using (var zoomed = new Bitmap(outW, outH, PixelFormat.Format32bppArgb)) {
        using (var g = Graphics.FromImage(zoomed)) {
          g.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g.PixelOffsetMode = PixelOffsetMode.HighQuality;
          g.DrawImage(full, new Rectangle(0, 0, outW, outH), new Rectangle(cx, cy, cw, ch), GraphicsUnit.Pixel);
        }
        string contentHash;
        int[] grid = ComputeLumaGrid32x18(zoomed, out contentHash);
        Rectangle cropScreenBounds = new Rectangle(bounds.X + cx, bounds.Y + cy, cw, ch);
        return EncodeBitmapResponse(zoomed, cropScreenBounds, displayScale, "region-crop", winInfo, activeTitle, grid, contentHash);
      }
    }
  }

  public static Dictionary<string, object> WaitForVisualStability(
    string windowTitle,
    bool strictWindow,
    int[] baselineGrid,
    int initialDelayMs,
    int pollIntervalMs,
    int stableFramesRequired,
    int minStableDurationMs,
    int timeoutMs,
    bool requireChangeFirst,
    double minChangeRatio
  ) {
    var sw = Stopwatch.StartNew();
    int delay = Math.Max(0, Math.Min(initialDelayMs, 2000));
    int poll = Math.Max(40, Math.Min(pollIntervalMs <= 0 ? 150 : pollIntervalMs, 2000));
    int reqStable = Math.Max(1, Math.Min(stableFramesRequired <= 0 ? 3 : stableFramesRequired, 20));
    int minStableMs = Math.Max(0, Math.Min(minStableDurationMs <= 0 ? 300 : minStableDurationMs, 10000));
    int maxWait = Math.Max(150, Math.Min(timeoutMs <= 0 ? 3000 : timeoutMs, 30000));
    double threshold = minChangeRatio > 0 ? minChangeRatio : 0.002;

    if (delay > 0) Thread.Sleep(delay);

    int[] refGrid = baselineGrid;
    int[] prevGrid = null;
    bool sawChange = !requireChangeFirst;
    int consecutiveStable = 0;
    long stableSinceMs = -1;
    bool timedOut = false;

    Bitmap finalBmp = null;
    Rectangle finalBounds = Rectangle.Empty;
    double finalScale = 1.0;
    string finalSource = "virtual-screen";
    Dictionary<string, object> finalWinInfo = null;
    string finalTitle = "";
    int[] finalGrid = null;
    string finalHash = "00000000";

    try {
      while (true) {
        Rectangle bounds;
        double scale;
        string source;
        Dictionary<string, object> winInfo;
        string title;
        string error;
        Bitmap bmp = CaptureBitmapCore(windowTitle, true, strictWindow, out bounds, out scale, out source, out winInfo, out title, out error);
        if (bmp == null) {
          return new Dictionary<string, object> {
            { "ok", false },
            { "error", error ?? "capture_failed" },
            { "elapsedMs", (int)sw.ElapsedMilliseconds }
          };
        }
        string hash;
        int[] grid = ComputeLumaGrid32x18(bmp, out hash);
        if (refGrid == null) refGrid = grid;

        if (!sawChange) {
          List<Dictionary<string, object>> chRegs;
          double chRatio;
          CompareGrids(refGrid, grid, bounds, source, out chRegs, out chRatio);
          if (chRatio >= threshold) {
            sawChange = true;
          }
        }

        if (prevGrid != null) {
          List<Dictionary<string, object>> stepRegs;
          double stepRatio;
          CompareGrids(prevGrid, grid, bounds, source, out stepRegs, out stepRatio);
          if (stepRatio < threshold) {
            if (consecutiveStable == 0) stableSinceMs = sw.ElapsedMilliseconds;
            consecutiveStable++;
          } else {
            consecutiveStable = 0;
            stableSinceMs = -1;
          }
        } else {
          consecutiveStable = 1;
          stableSinceMs = sw.ElapsedMilliseconds;
        }
        prevGrid = grid;

        if (finalBmp != null) finalBmp.Dispose();
        finalBmp = bmp;
        finalBounds = bounds;
        finalScale = scale;
        finalSource = source;
        finalWinInfo = winInfo;
        finalTitle = title;
        finalGrid = grid;
        finalHash = hash;

        long stableElapsed = stableSinceMs >= 0 ? (sw.ElapsedMilliseconds - stableSinceMs) : 0;
        if (sawChange && consecutiveStable >= reqStable && stableElapsed >= minStableMs) {
          break;
        }
        if (sw.ElapsedMilliseconds >= maxWait) {
          timedOut = true;
          break;
        }
        Thread.Sleep(poll);
      }

      List<Dictionary<string, object>> diffRegions;
      double diffRatio;
      CompareGrids(refGrid, finalGrid, finalBounds, finalSource, out diffRegions, out diffRatio);
      var res = EncodeBitmapResponse(finalBmp, finalBounds, finalScale, finalSource, finalWinInfo, finalTitle, finalGrid, finalHash);
      res["changedRegions"] = diffRegions;
      res["changeRatio"] = diffRatio;
      res["stability"] = timedOut ? "changing" : "stable";
      res["timedOut"] = timedOut;
      res["elapsedMs"] = (int)sw.ElapsedMilliseconds;
      return res;
    } finally {
      if (finalBmp != null) finalBmp.Dispose();
    }
  }

  public static Dictionary<string, object> GetUiTree(string windowTitle, int maxElements, int maxDepth) {
    int limit = Math.Max(1, Math.Min(maxElements <= 0 ? 100 : maxElements, 300));
    int depthLimit = Math.Max(1, Math.Min(maxDepth <= 0 ? 5 : maxDepth, 12));
    IntPtr fg = GetForegroundWindow();
    IntPtr hWnd = string.IsNullOrWhiteSpace(windowTitle) ? fg : FindWindowByQuery(windowTitle);
    if (hWnd == IntPtr.Zero) {
      return new Dictionary<string, object> {
        { "window", null },
        { "elements", new List<Dictionary<string, object>>() }
      };
    }
    var winInfo = BuildWindowInfo(hWnd, fg);
    var elements = new List<Dictionary<string, object>>();
    try {
      var root = AutomationElement.FromHandle(hWnd);
      if (root != null) {
        var walker = TreeWalker.ControlViewWalker;
        var queue = new Queue<Tuple<AutomationElement, int>>();
        queue.Enqueue(Tuple.Create(root, 0));
        int nextRef = 1;
        while (queue.Count > 0 && elements.Count < limit) {
          var item = queue.Dequeue();
          var el = item.Item1;
          int depth = item.Item2;
          try {
            var cur = el.Current;
            Rect rect = cur.BoundingRectangle;
            bool validRect = !rect.IsEmpty && !double.IsInfinity(rect.Width) && !double.IsNaN(rect.Width) && rect.Width > 0 && rect.Height > 0;
            string name = (cur.Name ?? "").Trim();
            string autoId = (cur.AutomationId ?? "").Trim();
            string ctrlType = cur.ControlType != null ? cur.ControlType.ProgrammaticName.Replace("ControlType.", "") : "Unknown";
            if (depth > 0 && validRect && (!string.IsNullOrEmpty(name) || !string.IsNullOrEmpty(autoId) || ctrlType == "Button" || ctrlType == "Edit" || ctrlType == "MenuItem" || ctrlType == "TabItem" || ctrlType == "ListItem" || ctrlType == "CheckBox" || ctrlType == "ComboBox" || ctrlType == "Hyperlink")) {
              var patterns = new List<string>();
              try {
                object patObj;
                if (el.TryGetCurrentPattern(InvokePattern.Pattern, out patObj)) patterns.Add("invoke");
                if (el.TryGetCurrentPattern(ValuePattern.Pattern, out patObj)) patterns.Add("value");
                if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out patObj)) patterns.Add("selection");
                if (el.TryGetCurrentPattern(TogglePattern.Pattern, out patObj)) patterns.Add("toggle");
              } catch { }
              elements.Add(new Dictionary<string, object> {
                { "ref", nextRef++ },
                { "name", name },
                { "controlType", ctrlType },
                { "automationId", autoId },
                { "x", (int)Math.Round(rect.X) },
                { "y", (int)Math.Round(rect.Y) },
                { "width", (int)Math.Round(rect.Width) },
                { "height", (int)Math.Round(rect.Height) },
                { "enabled", cur.IsEnabled },
                { "patterns", patterns }
              });
            }
            if (depth < depthLimit && elements.Count < limit) {
              var child = walker.GetFirstChild(el);
              int guard = 0;
              while (child != null && guard < 120) {
                queue.Enqueue(Tuple.Create(child, depth + 1));
                child = walker.GetNextSibling(child);
                guard++;
              }
            }
          } catch { }
        }
      }
    } catch { }
    return new Dictionary<string, object> {
      { "window", winInfo },
      { "elements", elements }
    };
  }

  public static Dictionary<string, object> InvokeElement(string windowTitle, string name, string automationId, string controlType, string action, string value) {
    IntPtr fg = GetForegroundWindow();
    IntPtr hWnd = string.IsNullOrWhiteSpace(windowTitle) ? fg : FindWindowByQuery(windowTitle);
    if (hWnd == IntPtr.Zero) {
      return new Dictionary<string, object> { { "ok", false }, { "error", "window_not_found" } };
    }
    try {
      var root = AutomationElement.FromHandle(hWnd);
      if (root == null) return new Dictionary<string, object> { { "ok", false }, { "error", "uia_root_null" } };
      var walker = TreeWalker.ControlViewWalker;
      var queue = new Queue<Tuple<AutomationElement, int>>();
      queue.Enqueue(Tuple.Create(root, 0));
      AutomationElement target = null;
      int visited = 0;
      while (queue.Count > 0 && visited < 400) {
        var item = queue.Dequeue();
        var el = item.Item1;
        int depth = item.Item2;
        visited++;
        try {
          var cur = el.Current;
          string elName = (cur.Name ?? "").Trim();
          string elAuto = (cur.AutomationId ?? "").Trim();
          string elType = cur.ControlType != null ? cur.ControlType.ProgrammaticName.Replace("ControlType.", "") : "";
          bool autoMatch = !string.IsNullOrEmpty(automationId) && string.Equals(elAuto, automationId, StringComparison.OrdinalIgnoreCase);
          bool nameMatch = !string.IsNullOrEmpty(name) && string.Equals(elName, name, StringComparison.OrdinalIgnoreCase);
          bool typeOk = string.IsNullOrEmpty(controlType) || string.Equals(elType, controlType, StringComparison.OrdinalIgnoreCase);
          if (depth > 0 && typeOk && (autoMatch || nameMatch)) {
            target = el;
            break;
          }
          if (depth < 8) {
            var child = walker.GetFirstChild(el);
            int guard = 0;
            while (child != null && guard < 120) {
              queue.Enqueue(Tuple.Create(child, depth + 1));
              child = walker.GetNextSibling(child);
              guard++;
            }
          }
        } catch { }
      }
      if (target == null) {
        return new Dictionary<string, object> { { "ok", false }, { "error", "element_not_found" } };
      }
      object patObj;
      if (action == "set_value") {
        if (target.TryGetCurrentPattern(ValuePattern.Pattern, out patObj)) {
          ((ValuePattern)patObj).SetValue(value ?? "");
          return new Dictionary<string, object> { { "ok", true }, { "patternUsed", "value" } };
        }
        return new Dictionary<string, object> { { "ok", false }, { "error", "value_pattern_unsupported" } };
      }
      if (action == "toggle" && target.TryGetCurrentPattern(TogglePattern.Pattern, out patObj)) {
        ((TogglePattern)patObj).Toggle();
        return new Dictionary<string, object> { { "ok", true }, { "patternUsed", "toggle" } };
      }
      if (action == "select" && target.TryGetCurrentPattern(SelectionItemPattern.Pattern, out patObj)) {
        ((SelectionItemPattern)patObj).Select();
        return new Dictionary<string, object> { { "ok", true }, { "patternUsed", "selection" } };
      }
      if (target.TryGetCurrentPattern(InvokePattern.Pattern, out patObj)) {
        ((InvokePattern)patObj).Invoke();
        return new Dictionary<string, object> { { "ok", true }, { "patternUsed", "invoke" } };
      }
      if (target.TryGetCurrentPattern(TogglePattern.Pattern, out patObj)) {
        ((TogglePattern)patObj).Toggle();
        return new Dictionary<string, object> { { "ok", true }, { "patternUsed", "toggle" } };
      }
      if (target.TryGetCurrentPattern(SelectionItemPattern.Pattern, out patObj)) {
        ((SelectionItemPattern)patObj).Select();
        return new Dictionary<string, object> { { "ok", true }, { "patternUsed", "selection" } };
      }
      return new Dictionary<string, object> { { "ok", false }, { "error", "no_supported_uia_pattern" } };
    } catch (Exception ex) {
      return new Dictionary<string, object> { { "ok", false }, { "error", ex.Message } };
    }
  }
}`;
