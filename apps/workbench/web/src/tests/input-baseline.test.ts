import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { readModelsAndProxyUnitSources, readWorkbenchStylesBundle } from "./support/read-sources.ts";
import { resolve, join } from "node:path";

const webRoot = resolve(import.meta.dirname, "..");
const css = readWorkbenchStylesBundle();

function listTsx(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "tests" ? [] : listTsx(full);
    return full.endsWith(".tsx") ? [full] : [];
  });
}

test("输入框门禁 1：全局文本输入基线存在，且特异性不高于元素选择器（可被 class / 上下文 / 内联样式覆盖）", () => {
  assert.match(css, /input:where\(:not\(\[type\]\), \[type="text"\]/);
  assert.match(css, /textarea:where\(:focus\)\s*\{[^}]*border-color:\s*var\(--accent-solid\);/);
  // 聚焦只换边框色，不加 box-shadow 光环，避免 border:none 的内嵌搜索框冒出多余的框
  const focusBlock = /textarea:where\(:focus\)\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.doesNotMatch(focusBlock, /box-shadow/);
});

test("输入框门禁 2：组件里用到的 className=\"input\" / \"textarea\" 必须有对应 CSS，杜绝裸奔输入框", () => {
  assert.match(css, /(^|\n)\.input\s*\{[^}]*height:\s*32px;/);
  assert.match(css, /(^|\n)\.textarea\s*\{[^}]*min-height:\s*64px;/);
  const offenders: string[] = [];
  const re = /<(?:input|textarea)\b[^>]*?className="([^"]*)"/gs;
  for (const file of listTsx(webRoot)) {
    const src = readFileSync(file, "utf8");
    for (const match of src.matchAll(re)) {
      for (const cls of match[1]!.split(/\s+/).filter(Boolean)) {
        if (cls !== "input" && cls !== "textarea") continue;
        const defined = new RegExp(`(^|[\\s,}])\\.${cls}\\s*[{,]`).test(css);
        if (!defined) offenders.push(`${file}:${cls}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("输入框门禁 3：代理面板的绕过域名输入框有可见标签与 testid，不再只靠 placeholder", () => {
  const panel = readModelsAndProxyUnitSources();
  assert.match(panel, /data-testid="proxy-bypass-input"/);
  assert.match(panel, /直连绕过域名（逗号分隔，这些地址不走代理）/);
});
