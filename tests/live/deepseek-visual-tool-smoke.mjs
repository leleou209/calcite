/**
 * 阶段三 · Stage 0：DeepSeek V4.1 Flash 多模态工具结果图片回传冒烟测试脚本。
 *
 * 运行方式：
 * - 离线协议校验（无需 Key）：`node tests/live/deepseek-visual-tool-smoke.mjs`
 *   验证 Pi 1.10.0 `deepseek-flash`（DeepSeek V4.1 Flash）模型元数据（input: ["text","image"]）与
 *   `toolResult` 包含 `ImageContent` 时的标准多模态载荷构造。
 * - 在线真实模型实测（需要环境变量）：
 *   `$env:DEEPSEEK_API_KEY="sk-..."; node tests/live/deepseek-visual-tool-smoke.mjs`
 *   生成一张包含随机 6 位验证码的真实 PNG 图片，作为 `desktop_observe` 工具结果返回给
 *   DeepSeek V4.1 Flash，验证模型能否在零文本提示下直接读出图中的随机验证码。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DEEPSEEK_MODELS } from "../../packages/node-agent/node_modules/@earendil-works/pi-ai/dist/providers/deepseek.models.js";
import { stream as streamOpenAICompletions } from "../../packages/node-agent/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js";
import { buildVisualToolResult } from "../../packages/node-agent/src/desktop/visual-tool-result.ts";

function generateCodePngBase64(codeText) {
  if (process.platform === "win32") {
    const ps = `
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap(420, 140)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear([System.Drawing.Color]::FromArgb(20, 42, 92))
$font = New-Object System.Drawing.Font('Consolas', 32, [System.Drawing.FontStyle]::Bold)
$brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(250, 204, 21))
$g.DrawString('${codeText}', $font, $brush, 42, 42)
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
[Convert]::ToBase64String($ms.ToArray())
$g.Dispose(); $bmp.Dispose(); $ms.Dispose()
`;
    return execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-Command", ps], {
      encoding: "utf8",
      windowsHide: true,
    }).trim();
  }
  return "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
}

async function main() {
  const model = DEEPSEEK_MODELS["deepseek-flash"];
  assert.ok(model, "Pi 1.10.0 must expose deepseek/deepseek-flash (DeepSeek V4.1 Flash)");
  assert.ok(model.input.includes("image"), "deepseek-flash must declare image input support");
  console.log(
    `[Stage 0] Model verified in Pi 1.10.0: ${model.provider}/${model.id} (${model.name}), api=${model.api}, input=${JSON.stringify(model.input)}`,
  );

  const secretCode = `CALC-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const pngBase64 = generateCodePngBase64(secretCode);
  assert.ok(pngBase64.length > 100, "Generated verification PNG should be non-empty");

  const toolResult = buildVisualToolResult({
    ok: true,
    frame: {
      frameId: "frame_0001",
      envId: "host-default",
      sessionId: "smoke",
      capturedAt: Date.now(),
      captureSource: "window-print",
      bounds: { x: 0, y: 0, width: 420, height: 140 },
      displayScale: 1,
      image: { width: 420, height: 140, mimeType: "image/png" },
      contentHash: "smoke001",
      stability: "stable",
      changedRegions: [],
      changeRatio: 0,
    },
    imageBase64: pngBase64,
  });

  assert.equal(toolResult.content.length, 2);
  assert.equal(toolResult.content[1]?.type, "image");
  console.log(`[Stage 0] Built real PNG + multimodal ToolResult (code=${secretCode}, pngBase64Len=${pngBase64.length})`);

  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) {
    console.log(
      "[Stage 0] DEEPSEEK_API_KEY not set — offline Pi 1.10.0 multimodal contract + PNG generation check PASSED. Set DEEPSEEK_API_KEY to invoke live DeepSeek V4.1 Flash API.",
    );
    return;
  }

  console.log("[Stage 0] Calling live DeepSeek V4.1 Flash via Pi 1.10.0 openai-completions with toolResult ImageContent...");
  const eventStream = streamOpenAICompletions(
    model,
    {
      systemPrompt: "You are a desktop perception verifier. Read text from tool images accurately.",
      messages: [
        {
          role: "user",
          content: "Inspect the screenshot returned by desktop_observe and reply with ONLY the exact code printed in yellow text.",
          timestamp: Date.now() - 2000,
        },
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call_smoke_obs_1",
              name: "desktop_observe",
              arguments: {},
            },
          ],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "toolUse",
          timestamp: Date.now() - 1000,
        },
        {
          role: "toolResult",
          toolCallId: "call_smoke_obs_1",
          toolName: "desktop_observe",
          content: toolResult.content,
          isError: false,
          timestamp: Date.now(),
        },
      ],
    },
    { apiKey },
  );

  const response = await eventStream.result();
  const replyText = response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  console.log(`[Stage 0] DeepSeek V4.1 Flash reply: "${replyText}" (expected "${secretCode}")`);
  assert.ok(replyText.toUpperCase().includes(secretCode), `Expected model reply to contain ${secretCode}, got: ${replyText}`);
  console.log("[Stage 0] LIVE DEEPSEEK V4.1 FLASH MULTIMODAL TOOL-RESULT CHECK PASSED!");
}

main().catch((err) => {
  console.error("[Stage 0] FAILED:", err);
  process.exit(1);
});
