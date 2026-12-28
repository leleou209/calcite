/**
 * 内置终端 IME 中文预输入、Pi 鼠标滚轮（ConPTY DLL + SGR 1006）与保序写入防回归测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createOrderedTerminalWriter,
  createWheelStepAccumulator,
  encodeAlternateScrollSequence,
  encodeSgrWheelSequence,
  isActiveImeCompositionKey,
  isImeRelatedKeyEvent,
  isTrailingCompositionCommitKey,
} from "../lib/xterm-input-helpers.ts";

const WEB_SRC = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(WEB_SRC, "../../../..");

test("1. IME 组合态判定：活跃预输入阻断非 229 键提前刷出，同时放行非组合态中文标点（229）", () => {
  // 活跃组合态下，任意按键（退格、空格、回车、数字、方向键）都应判为活跃组合态以阻止 CompositionHelper.keydown 提前刷出
  assert.equal(isActiveImeCompositionKey({ key: "Backspace", keyCode: 8 }, true), true);
  assert.equal(isActiveImeCompositionKey({ key: " ", keyCode: 32 }, true), true);
  assert.equal(isActiveImeCompositionKey({ key: "Enter", keyCode: 13, isComposing: true }, false), true);

  // 非组合态下单键 229（如直接输入中文标点 `，` `。`）不阻断 xterm 原生处理，但全局快捷键应避让
  assert.equal(isActiveImeCompositionKey({ key: "Process", keyCode: 229, isComposing: false }, false), false);
  assert.equal(isImeRelatedKeyEvent({ key: "Process", keyCode: 229, isComposing: false }, false), true);
  assert.equal(isImeRelatedKeyEvent({ key: "a", keyCode: 65, isComposing: false }, false), false);

  // compositionend 30ms 内紧跟的尾随 Enter 拦截，正常后续 Enter（>30ms）放行
  assert.equal(isTrailingCompositionCommitKey({ type: "keydown", key: "Enter" }, 1000, 1012), true);
  assert.equal(isTrailingCompositionCommitKey({ type: "keydown", key: "Enter" }, 1000, 1080), false);
  assert.equal(isTrailingCompositionCommitKey({ type: "keydown", key: "a" }, 1000, 1010), false);
});

test("2. SGR 1006 鼠标滚轮与备用屏回退编码准确", () => {
  assert.equal(encodeSgrWheelSequence("up", 12, 5), "\x1b[<64;12;5M");
  assert.equal(encodeSgrWheelSequence("down", 12, 5), "\x1b[<65;12;5M");
  assert.equal(encodeSgrWheelSequence("up", 1, 1, { shift: true, ctrl: true }), "\x1b[<84;1;1M");
  assert.equal(encodeSgrWheelSequence("down", 0, -3), "\x1b[<65;1;1M");

  assert.equal(encodeAlternateScrollSequence("up", false, 2), "\x1b[A\x1b[A");
  assert.equal(encodeAlternateScrollSequence("down", true, 3), "\x1bOB\x1bOB\x1bOB");
});

test("3. 滚轮精细步长累计器：支持小步长触控板累积、方向反转重置与多 deltaMode", () => {
  const acc = createWheelStepAccumulator({ linesPerStep: 1.5, maxStepsPerEvent: 6 });

  // cellHeight = 20 -> stepPx = 30；连续两次 -18px 累计到 -36px 应触发 1 步向上
  assert.equal(acc.consume({ deltaY: -18, deltaMode: 0 }, 20, 100), null);
  assert.deepEqual(acc.consume({ deltaY: -18, deltaMode: 0 }, 20, 140), { direction: "up", steps: 1 });

  // 方向反转立即清零残余（残留 -6px 不应抵消向下滚动）
  assert.deepEqual(acc.consume({ deltaY: 30, deltaMode: 0 }, 20, 160), { direction: "down", steps: 1 });

  // 标准 Windows 鼠标滚轮一格（deltaY = 100px）触发 3 步（流畅滚动）
  assert.deepEqual(acc.consume({ deltaY: 100, deltaMode: 0 }, 20, 200), { direction: "down", steps: 3 });

  // DOM_DELTA_LINE (1) 与 DOM_DELTA_PAGE (2)
  acc.reset();
  assert.deepEqual(acc.consume({ deltaY: -3, deltaMode: 1 }, 20, 500), { direction: "up", steps: 2 });
  assert.deepEqual(acc.consume({ deltaY: 1, deltaMode: 2 }, 20, 800), { direction: "down", steps: 6 });
});

test("4. 严格 FIFO 串行微批写入器：杜绝并发 HTTP RPC 乱序并合并在途期间的高频事件", async () => {
  const sent: string[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  const resolvers: Array<() => void> = [];

  const writer = createOrderedTerminalWriter(
    (data) => {
      sent.push(data);
      inFlight += 1;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      return new Promise<void>((resolveSend) => {
        resolvers.push(() => {
          inFlight -= 1;
          resolveSend();
        });
      });
    },
    { batchDelayMs: 0 },
  );

  writer.enqueue("你");
  // 第 1 批已在途，后续高频鼠标/字符自动合并为下一批
  writer.enqueue("好");
  writer.enqueue("\x1b[<64;10;5M");
  writer.enqueue("\x1b[<64;10;5M");
  assert.equal(sent.length, 1);
  assert.equal(sent[0], "你");
  assert.equal(maxConcurrent, 1);

  resolvers.shift()!();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(sent.length, 2);
  assert.equal(sent[1], "好\x1b[<64;10;5M\x1b[<64;10;5M");
  assert.equal(maxConcurrent, 1);

  resolvers.shift()!();
  writer.dispose();
});

test("5. 静态门禁：ConPTY DLL 启用、asar 解包、Unicode11、Bracketed Paste 与 IME/滚轮全栈接线", () => {
  const xtermPane = readFileSync(resolve(WEB_SRC, "components/XtermPane.tsx"), "utf8");
  const termDock = readFileSync(resolve(WEB_SRC, "components/TerminalDock.tsx"), "utf8");
  const termCss = readFileSync(resolve(WEB_SRC, "styles/terminal-grid.css"), "utf8");
  const ptyMgr = readFileSync(resolve(REPO_ROOT, "apps/daemon/src/terminal-session-manager.ts"), "utf8");
  const builderYml = readFileSync(resolve(REPO_ROOT, "apps/desktop/electron-builder.yml"), "utf8");

  // 后端 ConPTY DLL 透传 SGR 鼠标 + 回退保护 + 启动 DA1 同步握手防 [?1;2c 回显 + clear() 同步 + restart 跟随活跃工作区
  assert.match(ptyMgr, /useConptyDll:\s*true/);
  assert.match(ptyMgr, /useConptyDll:\s*false/);
  assert.match(ptyMgr, /conptyStartupDa1Handled/);
  assert.match(ptyMgr, /session\.pty\?\.clear\?\.\(\)/);
  assert.match(ptyMgr, /session\.summary\.cwd\s*=\s*this\.resolveSafeCwd\(opts\?\.cwd\)/);
  assert.match(builderYml, /\*\*\/conpty\.dll/);
  assert.match(builderYml, /\*\*\/OpenConsole\.exe/);

  // 桌面端启动默认工作区拒绝误落入 OS Temp 测试目录
  const desktopMain = readFileSync(resolve(REPO_ROOT, "apps/desktop/src/main.ts"), "utf8");
  assert.match(desktopMain, /isUnderOsTempDir/);

  // 前端 XtermPane：Unicode11 + windowsPty + FIFO writer + onBinary + Bracketed Paste + Wheel + IME + 回放抑制 + Resize 同步
  assert.match(xtermPane, /Unicode11Addon/);
  assert.match(xtermPane, /term\.unicode\.activeVersion\s*=\s*"11"/);
  assert.match(xtermPane, /windowsPty:/);
  assert.match(xtermPane, /createOrderedTerminalWriter/);
  assert.match(xtermPane, /term\.onBinary\(/);
  assert.match(xtermPane, /term\.paste\(text\)/);
  assert.match(xtermPane, /attachCustomWheelEventHandler/);
  assert.match(xtermPane, /isActiveImeCompositionKey/);
  assert.match(xtermPane, /writeReplaySafely/);
  assert.match(xtermPane, /syncFitRef\.current\?\.\(\)/);

  // TerminalDock 全局快捷键 IME 避让 + scrollback 透传 + CSS 主题化预输入浮层
  assert.match(termDock, /if\s*\(ev\.isComposing\s*\|\|\s*ev\.keyCode\s*===\s*229/);
  assert.match(termDock, /scrollback=\{termPrefs\.maxOutputLines\}/);
  assert.match(termCss, /\.tg-xterm-host\s+\.xterm\s+\.composition-view/);
});
