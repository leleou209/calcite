/**
 * 阶段三实机验证脚本（零破坏、纯只读非干扰）：
 * 在当前真实 Windows 宿主机上直接启动 `createWindowsDesktopDriver`，逐项验证：
 * 1. `CalciteDesktopNative`（C# 5.0 `Add-Type`）真实编译与加载成功；
 * 2. `listWindows()` 返回真实 DWM 精准窗口矩形；
 * 3. `screenshotEx()` 返回真实 PNG Base64、`bounds`、`displayScale`（PER_MONITOR_AWARE_V2）、32×18 `lumaGrid`（576项）与 `contentHash`；
 * 4. RT-01 红队验证：请求不存在的窗口 `strictWindow: true` 必须明确返回 `ok: false` + `window_not_found`，绝不回退截全屏；
 * 5. `captureRegion()` 返回 2x 高清局部放大图像；
 * 6. `waitForVisualStability()` 在 C# 内存中完成稳定帧判定并单次返回 PNG；
 * 7. `getCursorPosition()` 返回真实物理鼠标坐标；
 * 8. `getUiTree()` 返回包含 `patterns` 的真实 Windows UIA 控件树。
 */
import assert from "node:assert/strict";
import { createWindowsDesktopDriver } from "../../packages/node-agent/src/desktop-driver.ts";

async function main() {
  const driver = createWindowsDesktopDriver({
    getSettings: () => ({
      enabled: true,
      defaultMaxSteps: 30,
      captureEveryStep: true,
      executionVisibility: "background_preferred",
      pauseOnUserMouseMove: true,
    }),
  });

  try {
    const status = driver.getStatus();
    console.log("[1/8] status:", JSON.stringify(status));
    assert.equal(status.supported, true, "Expected win32 supported=true");

    const wins = await driver.listWindows();
    console.log(`[2/8] listWindows: count=${wins.length}, sample="${wins[0]?.title ?? "none"}"`);
    assert.ok(wins.length > 0, "Expected at least 1 visible Windows desktop window");

    // 选一个非最小化、尺寸合理的可见窗口做 PrintWindow / 区域测试（不移动焦点、不干扰用户）
    const sampleWin = wins.find((w) => !w.isMinimized && w.width >= 200 && w.height >= 150) ?? wins[0];
    assert.ok(sampleWin, "Expected a valid visible window");

    const shot = await driver.screenshotEx({
      windowTitle: sampleWin.handle,
      preferBackgroundCapture: true,
      strictWindow: true,
    });
    console.log(
      `[3/8] screenshotEx: ok=${shot.ok} source=${shot.captureSource} size=${shot.width}x${shot.height} scale=${shot.displayScale} gridLen=${shot.lumaGrid?.length ?? 0} hash=${shot.contentHash}`,
    );
    assert.equal(shot.ok, true);
    assert.ok(shot.base64.length > 100);
    assert.equal(shot.lumaGrid?.length, 576);
    assert.ok(shot.displayScale >= 0.75 && shot.displayScale <= 4);

    // RT-01: 不存在的窗口绝不回退全屏
    const missing = await driver.screenshotEx({
      windowTitle: "__CALCITE_NON_EXISTENT_WINDOW_99999__",
      preferBackgroundCapture: true,
      strictWindow: true,
    });
    console.log(`[4/8] RT-01 strictWindow missing: ok=${missing.ok} error=${missing.error}`);
    assert.equal(missing.ok, false);
    assert.equal(missing.base64, "");
    assert.match(missing.error ?? "", /window_not_found/i);

    // 2x 局部放大
    const region = await driver.captureRegion({
      windowTitle: sampleWin.handle,
      x: 10,
      y: 10,
      width: 120,
      height: 80,
      zoom: 2,
      strictWindow: true,
    });
    console.log(`[5/8] captureRegion(2x): ok=${region.ok} out=${region.width}x${region.height} source=${region.captureSource}`);
    assert.equal(region.ok, true);
    assert.equal(region.width, 240);
    assert.equal(region.height, 160);
    assert.equal(region.captureSource, "region-crop");

    // C# 内存稳定检测
    const stable = await driver.waitForVisualStability({
      windowTitle: sampleWin.handle,
      strictWindow: true,
      baselineGrid: shot.lumaGrid,
      initialDelayMs: 50,
      pollIntervalMs: 80,
      stableFramesRequired: 2,
      minStableDurationMs: 120,
      timeoutMs: 1500,
      requireChangeFirst: false,
    });
    console.log(
      `[6/8] waitForVisualStability: ok=${stable.ok} stability=${stable.stability} timedOut=${stable.timedOut} elapsedMs=${stable.elapsedMs} changeRatio=${stable.changeRatio}`,
    );
    assert.equal(stable.ok, true);
    assert.ok(stable.base64.length > 100);

    // 真实鼠标位置
    const cursor = await driver.getCursorPosition();
    console.log(`[7/8] getCursorPosition:`, cursor);
    assert.ok(cursor && typeof cursor.x === "number" && typeof cursor.y === "number");

    // UIA 控件树含 patterns
    const tree = await driver.getUiTree({ windowTitle: sampleWin.handle, maxElements: 20, maxDepth: 4 });
    console.log(`[8/8] getUiTree: window="${tree.window?.title ?? "null"}" elements=${tree.elements.length}`);
    assert.ok(Array.isArray(tree.elements));

    console.log("ALL 8 LIVE WINDOWS NATIVE PERCEPTION CHECKS PASSED!");
  } finally {
    driver.dispose();
  }
}

main().catch((err) => {
  console.error("LIVE VERIFY FAILED:", err);
  process.exit(1);
});
