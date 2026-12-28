import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { buildMountPreviewUrl } from "../api/client/helpers.ts";
import {
  HTML_LIVE_ALLOW,
  HTML_LIVE_SANDBOX,
  detectInteractiveHtml,
} from "../features/workbench-dock/html-preview-helpers.ts";

const SRC_ROOT = path.resolve(import.meta.dirname, "..");

describe("HTML Live Preview helpers & sandbox invariants", () => {
  it("detects interactive/multi-file HTML while keeping plain static markup in strict static mode", () => {
    // Plain static HTML fixtures (must stay static by default so j12 & static docs preserve sandbox="")
    assert.equal(detectInteractiveHtml(""), false);
    assert.equal(
      detectInteractiveHtml(
        '<!doctype html><html><body style="margin:0;padding:18px;background:#0f172a;color:#e2e8f0"><h1>Calcite HTML Sandbox Preview</h1><p>Rendered safely.</p></body></html>',
      ),
      false,
    );
    assert.equal(
      detectInteractiveHtml("<!doctype html><html><body><h1>HTML Game Preview</h1></body></html>"),
      false,
    );

    // Interactive / game / multi-file HTML documents (must auto-enable sandboxed live runtime)
    assert.equal(detectInteractiveHtml("<!doctype html><html><body><script>console.log(1)</script></body></html>"), true);
    assert.equal(detectInteractiveHtml('<!doctype html><html><body><script type="module" src="./game.js"></script></body></html>'), true);
    assert.equal(detectInteractiveHtml('<!doctype html><html><body><canvas id="game" width="800" height="600"></canvas></body></html>'), true);
    assert.equal(detectInteractiveHtml('<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body></body></html>'), true);
    assert.equal(detectInteractiveHtml('<!doctype html><html><body><button onclick="start()">Play</button></body></html>'), true);
    assert.equal(detectInteractiveHtml('<!doctype html><html><body><img src="./sprites/hero.png"></body></html>'), true);
  });

  it("builds safe path-scoped preview URLs with encoded segments and query params", () => {
    const url = buildMountPreviewUrl(
      "http://127.0.0.1:19421",
      "workspace",
      "0123456789abcdef0123456789abcdef",
      "游戏内容/关卡 1/index.html",
      { shim: true, draftId: "draft1234", v: "2-1" },
    );
    assert.equal(
      url,
      "http://127.0.0.1:19421/api/mounts/workspace/preview/0123456789abcdef0123456789abcdef/%E6%B8%B8%E6%88%8F%E5%86%85%E5%AE%B9/%E5%85%B3%E5%8D%A1%201/index.html?shim=1&draft=draft1234&v=2-1",
    );

    assert.throws(() => buildMountPreviewUrl("http://127.0.0.1:19421", "workspace", "short", "index.html"));
    assert.throws(() => buildMountPreviewUrl("http://127.0.0.1:19421", "workspace", "0123456789abcdef", "../secret.html"));
    assert.throws(() => buildMountPreviewUrl("http://127.0.0.1:19421", "../evil", "0123456789abcdef", "index.html"));
  });

  it("strictly enforces opaque-origin sandbox policy (allow-scripts YES, allow-same-origin & allow-top-navigation NO)", () => {
    const tokens = new Set(HTML_LIVE_SANDBOX.split(/\s+/).filter(Boolean));
    assert.equal(tokens.has("allow-scripts"), true, "Live HTML preview must include allow-scripts");
    assert.equal(tokens.has("allow-pointer-lock"), true, "Live HTML5 games should support pointer lock");
    assert.equal(tokens.has("allow-same-origin"), false, "NEVER grant allow-same-origin to untrusted HTML preview");
    assert.equal(tokens.has("allow-top-navigation"), false, "NEVER grant allow-top-navigation to untrusted HTML preview");
    assert.match(HTML_LIVE_ALLOW, /autoplay/);
  });

  it("keeps HtmlLivePreviewStage.tsx clean (<= 400L, zero bare hex, zero native select, zero as any)", () => {
    const src = readFileSync(path.join(SRC_ROOT, "features/workbench-dock/HtmlLivePreviewStage.tsx"), "utf8");
    assert.ok(src.split(/\r?\n/).length <= 400, "HtmlLivePreviewStage.tsx should remain compact");
    assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])/, "No bare hex colors");
    assert.doesNotMatch(src, new RegExp("<" + "select\\b", "i"), "No native select");
    assert.doesNotMatch(src, /\bas\s+any\b/, "No as any");
  });
});
