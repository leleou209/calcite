/**
 * Cycle 1 · Track B01 — Electron IPC 安全校验（ipc-security.ts）与 ElectronWebViewBridge 回归测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ALLOWED_LOCAL_PERMISSIONS,
  classifyMainWindowNavigation,
  DEFAULT_MAX_PREF_BYTES,
  DEFAULT_MAX_PREF_STORE_BYTES,
  DEFAULT_MAX_PREF_STORE_KEYS,
  isAllowedSessionPermission,
  isAllowedWebviewNavigation,
  isTrustedMainFrame,
  validateBrowserPartition,
  validatePrefsStoreLimits,
  validatePrefWrite,
  validateSafeOpenPath,
} from "../../apps/desktop/src/ipc-security.ts";
import { createEnabledMountsReader } from "../../apps/desktop/src/main-ipc-helpers.ts";
import { installSessionPermissionGuards } from "../../apps/desktop/src/main-window-helpers.ts";
import {
  ElectronWebViewBridge,
  type GuestWebContentsLike,
} from "../../apps/desktop/src/browser-bridge.ts";

// ═══════════════════════════════════════════════════════════
// 1. IPC Security Validators
// ═══════════════════════════════════════════════════════════

test("isTrustedMainFrame：仅放行主窗口顶层 mainFrame，严格拒绝 webview、子 iframe 与已销毁窗口", () => {
  const mainFrame = { routingId: 1 };
  const subFrame = { routingId: 2 };
  const mainWebContents = { id: 10, isDestroyed: () => false, mainFrame };
  const guestWebContents = { id: 99, isDestroyed: () => false, mainFrame };
  const mainWindow = { isDestroyed: () => false, webContents: mainWebContents };

  // 合法主窗口顶层 Frame
  assert.equal(isTrustedMainFrame({ sender: mainWebContents, senderFrame: mainFrame }, mainWindow), true);

  // 拒绝内嵌 <webview>（sender 不同）
  assert.equal(isTrustedMainFrame({ sender: guestWebContents, senderFrame: mainFrame }, mainWindow), false);

  // 拒绝子 <iframe>（senderFrame !== mainFrame）
  assert.equal(isTrustedMainFrame({ sender: mainWebContents, senderFrame: subFrame }, mainWindow), false);

  // 拒绝缺失 senderFrame 或已销毁窗口/webContents
  assert.equal(isTrustedMainFrame({ sender: mainWebContents, senderFrame: null }, mainWindow), false);
  assert.equal(
    isTrustedMainFrame({ sender: mainWebContents, senderFrame: mainFrame }, { ...mainWindow, isDestroyed: () => true }),
    false,
  );
  assert.equal(
    isTrustedMainFrame(
      { sender: mainWebContents, senderFrame: mainFrame },
      { isDestroyed: () => false, webContents: { ...mainWebContents, isDestroyed: () => true } },
    ),
    false,
  );
  assert.equal(isTrustedMainFrame(null, mainWindow), false);
  assert.equal(isTrustedMainFrame({ sender: mainWebContents, senderFrame: mainFrame }, null), false);
});

test("validateSafeOpenPath：放行允许根内安全文档，拦截 UNC、可执行后缀、空字节、根外路径与符号链接逃逸", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-ipc-ws-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-ipc-agent-"));
  const outside = mkdtempSync(join(tmpdir(), "calcite-ipc-out-"));
  try {
    const allowedRoots = [ws, agentDir];
    const safeDoc = join(ws, "notes", "report.md");
    mkdirSync(join(ws, "notes"), { recursive: true });
    writeFileSync(safeDoc, "# OK", "utf8");
    writeFileSync(join(outside, "secret.txt"), "secret", "utf8");

    // 1. 允许根内合法文档放行
    const okRes = validateSafeOpenPath(safeDoc, allowedRoots);
    assert.equal(okRes.ok, true);

    // 2. UNC 路径全部拒绝
    for (const unc of ["\\\\evil-host\\share\\doc.pdf", "//evil-host/share/doc.pdf", "\\\\?\\C:\\Windows\\system32\\cmd.exe"]) {
      const r = validateSafeOpenPath(unc, allowedRoots);
      assert.equal(r.ok, false, `必须拒绝 UNC 路径：${unc}`);
    }

    // 3. 全部高危可执行后缀拒绝（含大小写与尾随空格/点号绕过）
    for (const ext of [".exe", ".bat", ".cmd", ".ps1", ".vbs", ".msi", ".scr", ".com", ".EXE", ".bat ", ".ps1."]) {
      const target = join(ws, `payload${ext}`);
      const r = validateSafeOpenPath(target, allowedRoots);
      assert.equal(r.ok, false, `openPath 必须拒绝高危可执行扩展名：${ext}`);
    }

    // revealInFolder(allowExecutables: true) 允许高亮根内文件，但仍严格拦截 UNC 与根外路径
    assert.equal(validateSafeOpenPath(join(ws, "tool.exe"), allowedRoots, { allowExecutables: true }).ok, true);
    assert.equal(validateSafeOpenPath(join(outside, "secret.txt"), allowedRoots, { allowExecutables: true }).ok, false);

    // 4. 空字节、相对路径、URI 协议与根外路径全部拒绝
    assert.equal(validateSafeOpenPath(`${safeDoc}\0.txt`, allowedRoots).ok, false);
    assert.equal(validateSafeOpenPath("notes/report.md", allowedRoots).ok, false);
    assert.equal(validateSafeOpenPath("file:///C:/Windows/win.ini", allowedRoots).ok, false);
    assert.equal(validateSafeOpenPath(join(outside, "secret.txt"), allowedRoots).ok, false);
    assert.equal(validateSafeOpenPath(join(ws, "..", "..", "outside.txt"), allowedRoots).ok, false);

    // 5. 符号链接 / NTFS 联接逃逸拦截
    const linkPath = join(ws, "escape-dir");
    try {
      symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir");
      const escRes = validateSafeOpenPath(join(linkPath, "secret.txt"), allowedRoots);
      assert.equal(escRes.ok, false, "符号链接指向允许根之外必须被拦截");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EPERM") throw err;
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("validatePrefWrite：拦截原型链污染键、非法键名与超 64KB 体积", () => {
  // 合法偏好
  const ok = validatePrefWrite("calcite.panelSizes:v1", { left: 260, right: 320 });
  assert.equal(ok.ok, true);

  // 原型链污染键全拒绝
  for (const key of ["__proto__", "constructor", "prototype", "PROTOTYPE"]) {
    const res = validatePrefWrite(key, { polluted: true });
    assert.equal(res.ok, false, `必须拒绝原型污染键：${key}`);
  }

  // 非法键名格式
  for (const badKey of ["", " has space", "../escape", "-leading-dash", "a".repeat(81)]) {
    assert.equal(validatePrefWrite(badKey, 1).ok, false, `必须拒绝非法键：${badKey}`);
  }

  // 超 64 KiB 负载拒绝
  const huge = "x".repeat(DEFAULT_MAX_PREF_BYTES + 10);
  const tooBig = validatePrefWrite("panelSizes", huge);
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.equal(tooBig.reason, "pref_value_too_large");

  // 不可序列化值（undefined / 循环引用）拒绝
  assert.equal(validatePrefWrite("panelSizes", undefined).ok, false);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.equal(validatePrefWrite("panelSizes", cyclic).ok, false);
});

test("validateBrowserPartition：仅放行 BrowserDock 专属分区白名单，拒绝空默认 Session 与任意分区", () => {
  for (const okPart of [
    "persist:calcite-browser",
    "persist:calcite-browser-profile_1",
    "calcite-browser-session",
    "calcite-browser-session-3",
    "calcite-browser-incognito-0",
  ]) {
    assert.equal(validateBrowserPartition(okPart).ok, true, `合法分区应放行：${okPart}`);
  }

  for (const badPart of [
    "",
    "   ",
    "persist:default",
    "persist:other-app",
    "persist:calcite-browser-",
    `persist:calcite-browser-${"a".repeat(65)}`,
    "persist:calcite-browser-../evil",
    " persist:calcite-browser",
    null,
    123,
  ]) {
    assert.equal(validateBrowserPartition(badPart).ok, false, `非法分区必须拒绝：${String(badPart)}`);
  }
});

// ═══════════════════════════════════════════════════════════
// 2. ElectronWebViewBridge (via injectable WebContentsLookup)
// ═══════════════════════════════════════════════════════════

interface MockGuestHandle {
  guest: GuestWebContentsLike;
  emitter: EventEmitter;
  loadedUrls: string[];
  executedScripts: string[];
  destroy: () => void;
}

function createMockGuest(id: number, initialUrl = "https://initial.test/"): MockGuestHandle {
  const emitter = new EventEmitter();
  let destroyed = false;
  let currentUrl = initialUrl;
  let title = "Initial Title";
  const loadedUrls: string[] = [];
  const executedScripts: string[] = [];

  const guest: GuestWebContentsLike = {
    id,
    isDestroyed: () => destroyed,
    getURL: () => currentUrl,
    getTitle: () => title,
    isLoading: () => false,
    async loadURL(url: string) {
      loadedUrls.push(url);
      currentUrl = url;
      title = `Loaded ${url}`;
      queueMicrotask(() => emitter.emit("did-finish-load"));
    },
    async executeJavaScript<T = unknown>(code: string): Promise<T> {
      executedScripts.push(code);
      if (code.includes("MAX_CHARS")) {
        return {
          url: currentUrl,
          title,
          markdown: "# Mock Page",
          elements: [],
          links: [],
          capturedAt: Date.now(),
        } as T;
      }
      return { ok: true, value: "eval-ok" } as T;
    },
    async capturePage() {
      return {
        toPNG: () => Buffer.from("fake-png"),
        getSize: () => ({ width: 800, height: 600 }),
      };
    },
    reload() {
      queueMicrotask(() => emitter.emit("did-finish-load"));
    },
    navigationHistory: {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack() {},
      goForward() {},
    },
    on: (ev, fn) => emitter.on(ev, fn),
    once: (ev, fn) => emitter.once(ev, fn),
    removeListener: (ev, fn) => emitter.removeListener(ev, fn),
  };

  return {
    guest,
    emitter,
    loadedUrls,
    executedScripts,
    destroy: () => {
      destroyed = true;
      emitter.emit("destroyed");
    },
  };
}

test("ElectronWebViewBridge：拦截危险协议、裁剪 snapshot/evaluate 限额、销毁态优雅恢复", async () => {
  const guests = new Map<number, GuestWebContentsLike>();
  const bridge = new ElectronWebViewBridge({
    webContentsApi: { fromId: (id) => guests.get(id) },
  });

  const g1 = createMockGuest(101);
  guests.set(101, g1.guest);
  bridge.registerGuest(101);

  // 1. 危险协议（file:// / javascript: / data:）全部拦截且零 loadURL 调用
  for (const badUrl of [
    "file:///C:/Windows/win.ini",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "chrome://settings",
    "   ",
  ]) {
    const res = await bridge.navigate(badUrl);
    assert.equal(res.ok, false, `必须拦截危险/非法 URL：${badUrl}`);
  }
  assert.equal(g1.loadedUrls.length, 0, "危险协议拦截后严禁调用 guest.loadURL");

  // 2. 合法 https:// 正常导航
  const navOk = await bridge.navigate("https://example.com/docs");
  assert.equal(navOk.ok, true);
  assert.equal(navOk.url, "https://example.com/docs");
  assert.deepEqual(g1.loadedUrls, ["https://example.com/docs"]);

  // 3. snapshot 参数上下界裁剪 + evaluate 长度硬上限校验
  const snap = await bridge.snapshot({ maxChars: 9_999_999, maxElements: 9_999 });
  assert.equal(snap.url, "https://example.com/docs");
  const snapScript = g1.executedScripts.at(-1) ?? "";
  assert.match(snapScript, /MAX_CHARS = 120000/);
  assert.match(snapScript, /MAX_ELEMENTS = 300/);

  const evalTooLong = await bridge.evaluate("a".repeat(65_000));
  assert.equal(evalTooLong.ok, false);
  assert.match(evalTooLong.error ?? "", /超出上限/);

  const evalEmpty = await bridge.evaluate("   ");
  assert.equal(evalEmpty.ok, false);

  // 4. guest 销毁后平滑退回未附加态（不崩溃），重注册新 guest 后立即恢复
  g1.destroy();
  const detachedState = await bridge.getState();
  assert.equal(detachedState.attached, false);
  const clickDetached = await bridge.click({ selector: "button" });
  assert.equal(clickDetached.ok, false);

  const g2 = createMockGuest(202, "https://recovered.test/");
  guests.set(202, g2.guest);
  bridge.registerGuest(202);
  const recoveredState = await bridge.getState();
  assert.equal(recoveredState.attached, true);
  assert.equal(recoveredState.url, "https://recovered.test/");
});

// ═══════════════════════════════════════════════════════════
// 3. Cycle 2 Security Hardening Regressions
// ═══════════════════════════════════════════════════════════

test("Cycle 2 validateSafeOpenPath：拦截 Windows ADS、控制字符、扩展高危后缀、符号链接改后缀与悬空联接", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-c2-ipc-ws-"));
  const outside = mkdtempSync(join(tmpdir(), "calcite-c2-ipc-out-"));
  try {
    const allowedRoots = [ws];

    // 1. 扩展后的高危后缀（.js / .url / .jar / .scf / .mjs / .sh / .py / .iso / .appref-ms 等）全部拦截
    for (const ext of [
      ".js", ".mjs", ".cjs", ".url", ".scf", ".jar", ".chm", ".sct", ".inf",
      ".appref-ms", ".application", ".diagcab", ".iso", ".img", ".vhd", ".vhdx",
      ".settingcontent-ms", ".library-ms", ".searchconnector-ms", ".psm1", ".psd1",
      ".sh", ".py", ".pyw", ".app", ".command", ".dmg", ".pkg", ".desktop",
    ]) {
      const r = validateSafeOpenPath(join(ws, `dropper${ext}`), allowedRoots);
      assert.equal(r.ok, false, `必须拒绝高危扩展名 ${ext}`);
      if (!r.ok) assert.equal(r.reason, `dangerous_extension:${ext}`);
    }

    // 2. 控制字符（\n / \r / \x1f / \x7f）全平台拦截
    for (const badChar of ["\n", "\r", "\x1f", "\x7f"]) {
      const r = validateSafeOpenPath(join(ws, `note${badChar}.txt`), allowedRoots);
      assert.equal(r.ok, false, "必须拦截 ASCII 控制字符");
      if (!r.ok) assert.equal(r.reason, "control_char_forbidden");
    }

    // 3. Windows NTFS Alternate Data Streams (ADS) 拦截（无论是否 allowExecutables）
    if (process.platform === "win32") {
      for (const adsName of ["evil.bat::$DATA", "evil.bat:safe.txt", "evil.exe:ok.txt", "readme.txt:hidden"]) {
        const target = join(ws, adsName);
        const r1 = validateSafeOpenPath(target, allowedRoots);
        assert.equal(r1.ok, false, `必须拦截 Windows ADS 路径：${adsName}`);
        if (!r1.ok) assert.equal(r1.reason, "ads_forbidden");
        const r2 = validateSafeOpenPath(target, allowedRoots, { allowExecutables: true });
        assert.equal(r2.ok, false, `allowExecutables=true 时也必须拦截 ADS：${adsName}`);
        if (!r2.ok) assert.equal(r2.reason, "ads_forbidden");
      }
    }

    // 4. 符号链接伪装扩展名：innocent.txt -> evil.bat 必须在 realpath 之后复检扩展名并拒绝
    const evilBat = join(ws, "evil.bat");
    writeFileSync(evilBat, "@echo off\r\n", "utf8");
    const innocentLink = join(ws, "innocent.txt");
    try {
      symlinkSync(evilBat, innocentLink, "file");
      const symRes = validateSafeOpenPath(innocentLink, allowedRoots);
      assert.equal(symRes.ok, false, "符号链接 innocent.txt -> evil.bat 必须被拦截");
      if (!symRes.ok) assert.equal(symRes.reason, "dangerous_extension:.bat");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EPERM") throw err;
    }

    // 5. 悬空目录联接 / 悬空符号链接拦截（绝不可越过悬空链接回退父目录放行）
    const danglingLink = join(ws, "dangling-junction");
    symlinkSync(
      join(outside, "nonexistent-target-dir"),
      danglingLink,
      process.platform === "win32" ? "junction" : "dir",
    );
    const danglingChild = validateSafeOpenPath(join(danglingLink, "report.txt"), allowedRoots);
    assert.equal(danglingChild.ok, false, "悬空联接下的路径必须被拦截");
    if (!danglingChild.ok) assert.equal(danglingChild.reason, "dangling_symlink_forbidden");

    const danglingSelf = validateSafeOpenPath(danglingLink, allowedRoots);
    assert.equal(danglingSelf.ok, false, "悬空联接自身必须被拦截");
    if (!danglingSelf.ok) assert.equal(danglingSelf.reason, "dangling_symlink_forbidden");
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("Cycle 2 validatePrefWrite 嵌套原型污染拦截 + validatePrefsStoreLimits 整库上限校验", () => {
  // 嵌套 __proto__ / constructor / prototype 全部拒绝
  const nestedProto = JSON.parse('{"layout":{"__proto__":{"polluted":true}}}') as Record<string, unknown>;
  const r1 = validatePrefWrite("panelLayout", nestedProto);
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.equal(r1.reason, "forbidden_prototype_key");

  const nestedCtor = JSON.parse('{"items":[{"ok":1},{"constructor":{"prototype":{"x":1}}}]}') as Record<string, unknown>;
  const r2 = validatePrefWrite("panelLayout", nestedCtor);
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.reason, "forbidden_prototype_key");

  const nestedProtoKey = { deep: { level2: { PROTOTYPE: true } } };
  const r3 = validatePrefWrite("panelLayout", nestedProtoKey);
  assert.equal(r3.ok, false);
  if (!r3.ok) assert.equal(r3.reason, "forbidden_prototype_key");

  // 正常嵌套对象放行
  assert.equal(validatePrefWrite("panelLayout", { nested: { arr: [1, 2, { width: 320 }] } }).ok, true);

  // validatePrefsStoreLimits：合法、超键数上限、超总字节上限
  assert.equal(validatePrefsStoreLimits({ a: 1, b: "ok" }).ok, true);

  const tooManyKeys: Record<string, number> = {};
  for (let i = 0; i < DEFAULT_MAX_PREF_STORE_KEYS + 1; i++) {
    tooManyKeys[`k_${i}`] = i;
  }
  const keyCapRes = validatePrefsStoreLimits(tooManyKeys);
  assert.equal(keyCapRes.ok, false);
  if (!keyCapRes.ok) assert.equal(keyCapRes.reason, "pref_store_too_many_keys");

  const tooLargeStore: Record<string, string> = {};
  for (let i = 0; i < 20; i++) {
    tooLargeStore[`chunk_${i}`] = "a".repeat(60 * 1024); // ~1.2 MiB > 1 MiB
  }
  assert.ok(Buffer.byteLength(JSON.stringify(tooLargeStore, null, 2), "utf8") > DEFAULT_MAX_PREF_STORE_BYTES);
  const byteCapRes = validatePrefsStoreLimits(tooLargeStore);
  assert.equal(byteCapRes.ok, false);
  if (!byteCapRes.ok) assert.equal(byteCapRes.reason, "pref_store_too_large");
});

test("Cycle 2 Electron main.ts 安全契约：will-attach-webview 强校验 partition、registerGuest 校验 webview 类型、prefs 原子写入", () => {
  // 缺失或默认分区绝不可通过 validateBrowserPartition
  assert.equal(validateBrowserPartition(undefined).ok, false);
  assert.equal(validateBrowserPartition("").ok, false);
  assert.equal(validateBrowserPartition("default").ok, false);

  const mainSrc = readFileSync(resolve(import.meta.dirname, "../../apps/desktop/src/main.ts"), "utf8");
  assert.match(mainSrc, /will-attach-webview[\s\S]*validateBrowserPartition\(params\?\.partition\)[\s\S]*event\.preventDefault\(\)/);
  assert.match(mainSrc, /calcite:browserRegisterWebContents[\s\S]*webContents\.fromId\(rawId\)[\s\S]*getType\(\)\s*!==\s*"webview"/);
  assert.match(mainSrc, /validatePrefsStoreLimits\(next\)/);
  assert.match(mainSrc, /renameSync\(tmp,\s*target\)/);
  assert.match(mainSrc, /enableCompileCache/);
  assert.match(mainSrc, /installSessionPermissionGuards/);
  assert.match(mainSrc, /app\.on\("activate"/);
});

// ═══════════════════════════════════════════════════════════
// 4. Desktop Security Hardening (Origin Check, Navigation, Permissions, WorkBrowser Partition, Mounts Roots)
// ═══════════════════════════════════════════════════════════

test("isTrustedMainFrame（可选第 3 参数 allowedOrigins）：校验 senderFrame.url 同源且保持 2 参向后兼容", () => {
  const localFrame = { routingId: 1, url: "http://127.0.0.1:19421/graphs/g1" };
  const devFrame = { routingId: 1, url: "http://localhost:5173/workbench" };
  const evilFrame = { routingId: 1, url: "https://evil.example/phish" };
  const dataFrame = { routingId: 1, url: "data:text/html,<h1>splash</h1>" };

  const makePair = (frame: unknown) => {
    const wc = { id: 10, isDestroyed: () => false, mainFrame: frame };
    return {
      ev: { sender: wc, senderFrame: frame },
      win: { isDestroyed: () => false, webContents: wc },
    };
  };

  const origins = ["http://127.0.0.1:19421", "http://localhost:5173"];
  const pLocal = makePair(localFrame);
  assert.equal(isTrustedMainFrame(pLocal.ev, pLocal.win, { allowedOrigins: origins }), true);

  const pDev = makePair(devFrame);
  assert.equal(isTrustedMainFrame(pDev.ev, pDev.win, { allowedOrigins: origins }), true);

  const pEvil = makePair(evilFrame);
  assert.equal(isTrustedMainFrame(pEvil.ev, pEvil.win, { allowedOrigins: origins }), false);
  // 2 参模式依然仅校验 mainFrame 身份（向后兼容）
  assert.equal(isTrustedMainFrame(pEvil.ev, pEvil.win), true);

  const pData = makePair(dataFrame);
  assert.equal(isTrustedMainFrame(pData.ev, pData.win, { allowedOrigins: origins }), false);
  assert.equal(isTrustedMainFrame(pLocal.ev, pLocal.win, { allowedOrigins: [] }), false);
});

test("validateBrowserPartition：放行 WorkBrowser dock_tab 分区并拦截路径穿越", () => {
  assert.equal(validateBrowserPartition("persist:calcite-work-browser-node_1").ok, true);
  assert.equal(validateBrowserPartition("persist:calcite-work-browser-app-A9_z").ok, true);
  assert.equal(validateBrowserPartition("persist:calcite-work-browser-").ok, false);
  assert.equal(validateBrowserPartition("persist:calcite-work-browser-../escape").ok, false);
  assert.equal(validateBrowserPartition(`persist:calcite-work-browser-${"x".repeat(65)}`).ok, false);
});

test("will-navigate 守卫：主窗口仅放行本地源/splash/about:blank 并转交外链；webview 仅放行 http(s)/about:blank", () => {
  const origins = ["http://127.0.0.1:19421", "http://localhost:5173"];
  assert.equal(classifyMainWindowNavigation("about:blank", origins), "allow");
  assert.equal(classifyMainWindowNavigation("data:text/html;charset=utf-8,%3Ch1%3Eboot%3C%2Fh1%3E", origins), "allow");
  assert.equal(classifyMainWindowNavigation("http://127.0.0.1:19421/runs", origins), "allow");
  assert.equal(classifyMainWindowNavigation("http://localhost:5173/", origins), "allow");
  assert.equal(classifyMainWindowNavigation("https://docs.example.com/guide", origins), "open_external");
  assert.equal(classifyMainWindowNavigation("http://example.org", origins), "open_external");
  assert.equal(classifyMainWindowNavigation("file:///C:/Windows/win.ini", origins), "deny");
  assert.equal(classifyMainWindowNavigation("javascript:alert(1)", origins), "deny");
  assert.equal(classifyMainWindowNavigation("data:application/octet-stream;base64,AA==", origins), "deny");

  assert.equal(isAllowedWebviewNavigation("about:blank"), true);
  assert.equal(isAllowedWebviewNavigation("https://example.com/page"), true);
  assert.equal(isAllowedWebviewNavigation("http://127.0.0.1:3000/app"), true);
  assert.equal(isAllowedWebviewNavigation("file:///etc/passwd"), false);
  assert.equal(isAllowedWebviewNavigation("javascript:void(0)"), false);
  assert.equal(isAllowedWebviewNavigation("data:text/html,<h1>x</h1>"), false);
  assert.equal(isAllowedWebviewNavigation("chrome://settings"), false);
});

test("Session 权限默认拒绝守卫：仅允许受信任本地源使用 clipboard-sanitized-write 与 notifications", () => {
  const origins = ["http://127.0.0.1:19421"];
  assert.deepEqual([...ALLOWED_LOCAL_PERMISSIONS].sort(), ["clipboard-sanitized-write", "notifications"]);

  assert.equal(isAllowedSessionPermission("clipboard-sanitized-write", "http://127.0.0.1:19421/app", origins), true);
  assert.equal(isAllowedSessionPermission("notifications", "http://127.0.0.1:19421", origins), true);
  assert.equal(isAllowedSessionPermission("media", "http://127.0.0.1:19421", origins), false);
  assert.equal(isAllowedSessionPermission("geolocation", "http://127.0.0.1:19421", origins), false);
  assert.equal(isAllowedSessionPermission("notifications", "https://untrusted.example", origins), false);
  assert.equal(isAllowedSessionPermission("clipboard-sanitized-write", "https://untrusted.example", origins), false);

  type ReqHandlerFn = (
    wc: { getURL?: () => string } | null,
    perm: string,
    cb: (ok: boolean) => void,
    details?: { requestingUrl?: string },
  ) => void;
  type CheckHandlerFn = (
    wc: { getURL?: () => string } | null,
    perm: string,
    origin: string,
    details?: { securityOrigin?: string },
  ) => boolean;

  const captured: { req: ReqHandlerFn | null; check: CheckHandlerFn | null } = { req: null, check: null };
  let installCount = 0;

  const fakeSession = {
    setPermissionRequestHandler(fn: ReqHandlerFn | null) {
      installCount += 1;
      captured.req = fn;
    },
    setPermissionCheckHandler(fn: CheckHandlerFn | null) {
      captured.check = fn;
    },
  };

  installSessionPermissionGuards(fakeSession, () => origins);
  installSessionPermissionGuards(fakeSession, () => origins); // WeakSet 去重
  assert.equal(installCount, 1);
  assert.ok(captured.req, "request handler must be installed");
  assert.ok(captured.check, "check handler must be installed");

  let grantedLocal = false;
  captured.req({ getURL: () => "http://127.0.0.1:19421/" }, "notifications", (ok: boolean) => {
    grantedLocal = ok;
  });
  assert.equal(grantedLocal, true);

  let grantedExternalSubframe = true;
  captured.req(
    { getURL: () => "http://127.0.0.1:19421/" },
    "notifications",
    (ok: boolean) => {
      grantedExternalSubframe = ok;
    },
    { requestingUrl: "https://evil.example/iframe" },
  );
  assert.equal(grantedExternalSubframe, false);

  assert.equal(captured.check(null, "clipboard-sanitized-write", "http://127.0.0.1:19421"), true);
  assert.equal(captured.check(null, "camera", "http://127.0.0.1:19421"), false);
  assert.equal(captured.check(null, "notifications", "https://evil.example"), false);
});

test("createEnabledMountsReader：缓存读取 <ws>/.calcite/mounts.json 中启用挂载并自动忽略禁用/UNC/非法条目", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-mounts-reader-"));
  const enabledDir = join(ws, "mounted-a");
  const disabledDir = join(ws, "mounted-b");
  const secondDir = join(ws, "mounted-c");
  try {
    mkdirSync(join(ws, ".calcite"), { recursive: true });
    mkdirSync(enabledDir, { recursive: true });
    mkdirSync(disabledDir, { recursive: true });
    mkdirSync(secondDir, { recursive: true });

    const mountsFile = join(ws, ".calcite", "mounts.json");
    const reader = createEnabledMountsReader();
    assert.deepEqual(reader.getEnabledMountPaths(ws), []);

    writeFileSync(
      mountsFile,
      JSON.stringify({
        schemaVersion: 1,
        mounts: [
          { alias: "a", path: enabledDir, enabled: true },
          { alias: "b", path: disabledDir, enabled: false },
          { alias: "unc", path: "\\\\evil\\share", enabled: true },
          { alias: "rel", path: "relative/dir", enabled: true },
        ],
      }),
      "utf8",
    );
    assert.deepEqual(reader.getEnabledMountPaths(ws), [resolve(enabledDir)]);
    // 命中缓存
    assert.deepEqual(reader.getEnabledMountPaths(ws), [resolve(enabledDir)]);

    // 文件内容变更后（size/mtime 变化）立即刷新
    writeFileSync(
      mountsFile,
      JSON.stringify({
        schemaVersion: 1,
        mounts: [
          { alias: "a", path: enabledDir, enabled: true },
          { alias: "c", path: secondDir, enabled: true },
        ],
      }),
      "utf8",
    );
    assert.deepEqual(reader.getEnabledMountPaths(ws), [resolve(enabledDir), resolve(secondDir)]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
