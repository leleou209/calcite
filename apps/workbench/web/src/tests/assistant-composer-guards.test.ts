/**
 * CH-B B2 / B1 回归测试：
 * - B2：中文 IME 组合期间 Enter 只确认候选词，不得发送；Shift+Enter 始终换行。
 *   纯函数 shouldSubmitAssistantOnEnter 行为测试 + AssistantDrawer composition 接线门禁。
 * - B1：无打开产线时抽屉给出「请先新建或打开一条产线」callout + 复用新建/打开入口，
 *   且发送被前置拦截，不再落到 legacy `copilot.propose` 报技术错误。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readAssistantUnitSources } from "./support/read-sources.ts";
import {
  shouldSubmitAssistantOnEnter,
  type AssistantEnterKeyInput,
} from "../components/assistant-composer-logic.ts";

const drawerSource = readAssistantUnitSources();

// ── B2：纯函数行为 ──────────────────────────────────────────────────

test("B2 IME Enter 判定：普通 Enter 发送，Shift+Enter 换行", () => {
  assert.equal(shouldSubmitAssistantOnEnter({ key: "Enter" }), true);
  assert.equal(shouldSubmitAssistantOnEnter({ key: "Enter", shiftKey: false }), true);
  assert.equal(shouldSubmitAssistantOnEnter({ key: "Enter", shiftKey: true }), false);
});

test("B2 IME Enter 判定：native isComposing / synthetic isComposing / composition ref 任一为真都不发送", () => {
  assert.equal(shouldSubmitAssistantOnEnter({ key: "Enter", nativeIsComposing: true }), false);
  assert.equal(shouldSubmitAssistantOnEnter({ key: "Enter", isComposing: true }), false);
  assert.equal(shouldSubmitAssistantOnEnter({ key: "Enter", isComposingRef: true }), false);
  assert.equal(
    shouldSubmitAssistantOnEnter({ key: "Enter", nativeIsComposing: true, shiftKey: true }),
    false,
    "组合期 + Shift 依旧不发送",
  );
});

test("B2 IME Enter 判定：legacy keyCode 229 与所有非 Enter 按键均不发送", () => {
  assert.equal(shouldSubmitAssistantOnEnter({ key: "Enter", keyCode: 229 }), false);
  assert.equal(shouldSubmitAssistantOnEnter({ key: "Enter", nativeIsComposing: false, keyCode: 13 }), true);
  for (const key of ["Process", "a", "Escape", "Backspace", "NumpadEnter"]) {
    assert.equal(shouldSubmitAssistantOnEnter({ key }), false, `${key} 不应触发发送`);
  }
});

test("B2 IME 输入序列模拟：compositionstart → Enter 确认候选不发送，compositionend 后 Enter 才发送", () => {
  // 模拟组件里的 composingRef 生命周期（compositionstart / compositionend 事件切换）。
  let composing = false;
  const keyState = (input: Omit<AssistantEnterKeyInput, "key" | "nativeIsComposing" | "isComposingRef"> = {}) =>
    shouldSubmitAssistantOnEnter({
      key: "Enter",
      ...input,
      nativeIsComposing: composing,
      isComposingRef: composing,
    });

  composing = true; // compositionstart
  assert.equal(keyState(), false, "候选框中的确认 Enter 必须留给输入法");
  assert.equal(keyState({ keyCode: 229 }), false, "Chromium 组合期 keyCode 229 兜底");
  assert.equal(keyState({ shiftKey: true }), false, "组合期 Shift+Enter 也不得发送");

  composing = false; // compositionend（候选词已上屏）
  assert.equal(keyState(), true, "上屏后再次按 Enter 应正常发送");
  assert.equal(keyState({ shiftKey: true }), false, "上屏后 Shift+Enter 仍只换行");
});

// ── B2：AssistantDrawer 接线 ────────────────────────────────────────

test("B2 接线门禁：textarea 维护 composition 状态并在 keydown 用 nativeEvent.isComposing 判定", () => {
  assert.match(drawerSource, /from "(?:\.\.\/\.\.\/components\/|\.\/)assistant-composer-logic\.ts"/);
  assert.match(drawerSource, /import \{ shouldSubmitAssistantOnEnter \} from "(?:\.\.\/\.\.\/components\/|\.\/)assistant-composer-logic\.ts"/);
  assert.match(drawerSource, /const composingRef = useRef\(false\)/);
  assert.match(drawerSource, /onCompositionStart=\{\(\) => \{[\s\S]*?(?:props\.)?composingRef\.current = true;/);
  assert.match(drawerSource, /onCompositionEnd=\{\(\) => \{[\s\S]*?(?:props\.)?composingRef\.current = false;/);
  assert.match(drawerSource, /isComposing:\s*\(event as unknown as \{ isComposing\?: boolean \}\)\.isComposing/);
  assert.match(drawerSource, /nativeIsComposing:\s*event\.nativeEvent\.isComposing/);
  assert.match(drawerSource, /isComposingRef:\s*(?:props\.)?composingRef\.current/);
  assert.match(drawerSource, /keyCode:\s*event\.nativeEvent\.keyCode/);
  assert.match(drawerSource, /if \(\s*shouldSubmitAssistantOnEnter\(\{/);
  // 旧的无条件 Enter 发送必须清除，否则 IME 仍会被截断。
  assert.doesNotMatch(drawerSource, /if \(event\.key === "Enter" && !event\.shiftKey\) \{\s*event\.preventDefault\(\);\s*void send\(\);/);
});

// ── B1：无打开产线时自动进入「工作区代码模式」，允许直接对话/协同编辑器，同时保留新建/打开产线入口 ──

test("B1 无打开产线工作区代码模式：非阻断提示 + 新建/打开产线入口 + __workspace__ 域", () => {
  assert.match(drawerSource, /const hasActiveGraph = Boolean\(rawGraphId\)/);
  assert.match(drawerSource, /const graphId = rawGraphId \?\? "__workspace__"/);
  assert.match(drawerSource, /!(?:(?:props|vm)\.)?hasActiveGraph && \(/);
  assert.match(drawerSource, /data-testid="assistant-no-graph-callout"/);
  assert.match(drawerSource, /data-mode="workspace-code"/);

  // 新建产线复用全局 NewGraphModal；打开产线复用现有产线库页。
  assert.match(drawerSource, /data-testid="assistant-no-graph-create"/);
  assert.match(drawerSource, /interactionStore\.openModal\("new-graph"\)/);
  assert.match(drawerSource, /data-testid="assistant-no-graph-open"/);
  assert.match(drawerSource, /interactionStore\.setSection\("studio", "gallery"\)/);
  // 统一 24px 右侧作用域微条
  assert.match(drawerSource, /data-testid="assistant-scope-bar"/);
});

test("B1 独立编辑器模式发送解封：无打开产线也可正常发送消息，仅隐藏画布专属快捷芯片", () => {
  assert.doesNotMatch(
    drawerSource,
    /if \(!graphId\) \{[\s\S]*?请先新建或打开一条产线，AI 助手才能编辑画布[\s\S]*?return;\s*\}/,
  );
  assert.match(
    drawerSource,
    /const canSend = .*&& !busy;/,
    "工作区代码模式下无需先打开产线即可发送",
  );
  assert.match(drawerSource, /\{(?:props\.)?hasActiveGraph && QUICK_PROMPTS\.map/, "无打开产线时隐藏画布专属快捷提示芯片");
});

test("输入区减臃肿与渐进增高门禁：移除常态 @产线与双优化按钮、无分栏虚线、模型触发器紧凑且文本框自动增高", () => {
  const composerSource = readFileSync(
    new URL("../features/assistant/AssistantComposer.tsx", import.meta.url),
    "utf8",
  );
  const hudCss = readFileSync(
    new URL("../styles/assistant-hud.css", import.meta.url),
    "utf8",
  );
  const modalCss = readFileSync(
    new URL("../styles/05-features/assistant-and-modals.css", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(composerSource, /AI 帮写 Prompt|AI 优化验收/, "输入框外不再堆砌 AI 帮写/优化按钮");
  assert.doesNotMatch(composerSource, /props\.contextRefs\.map/, "输入框外不再常态展示 @产线 上下文栏");
  assert.match(composerSource, /rows=\{1\}/, "文本框应以单行轻巧态起手");
  assert.match(modalCss, /\.composer-box textarea\s*\{[^}]*field-sizing:\s*content;/, "文本框应使用 field-sizing: content 渐进增高");
  assert.doesNotMatch(hudCss, /\.assistant-composer-bar\s*\{[^}]*border-top:\s*1px dashed/, "底栏不应再有虚线分栏");
  assert.match(hudCss, /\.assistant-model-pill-btn\s*\{[^}]*flex:\s*0 1 auto;/, "模型触发器不应拉满整行");
});