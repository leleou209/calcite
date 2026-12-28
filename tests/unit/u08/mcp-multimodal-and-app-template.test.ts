import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatMcpCallResult } from "../../../packages/node-agent/src/mcp-bridge.ts";
import { MCP_CURATED_PRESETS } from "../../../apps/daemon/src/tools-mcp-registry.ts";
import { buildTemplate, isTemplateName } from "../../../apps/daemon/src/templates.ts";

describe("MCP multimodal passthrough & headless app flow template", () => {
  it("preserves MCP image blocks as Pi ImageContent without dumping base64 as text", () => {
    const fakePng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const formatted = formatMcpCallResult({
      isError: false,
      content: [
        { type: "text", text: "window_id=123 pid=456" },
        { type: "image", data: fakePng, mimeType: "image/png" },
      ],
    });
    assert.equal(formatted.isError, false);
    assert.equal(formatted.content.length, 2);
    assert.deepEqual(formatted.content[0], { type: "text", text: "window_id=123 pid=456" });
    assert.deepEqual(formatted.content[1], { type: "image", data: fakePng, mimeType: "image/png" });
    assert.equal(formatted.text.includes(fakePng), false);
  });

  it("handles image-only MCP response and resource image blobs safely", () => {
    const formatted = formatMcpCallResult({
      content: [
        { type: "resource", resource: { uri: "capture://1", mimeType: "image/jpeg", blob: "AAAA" } },
      ],
    });
    assert.equal(formatted.content.length, 1);
    assert.deepEqual(formatted.content[0], { type: "image", data: "AAAA", mimeType: "image/jpeg" });
  });

  it("includes cua-driver in curated MCP presets", () => {
    const cua = MCP_CURATED_PRESETS.find((p) => p.id === "cua-driver");
    assert.ok(cua, "cua-driver preset should exist");
    assert.equal(cua.transport, "stdio");
    assert.deepEqual(cua.args, ["mcp"]);
  });

  it("builds app_headless_flow 5-node template with cua-driver MCP and vault/kb tools", () => {
    assert.equal(isTemplateName("app_headless_flow"), true);
    const built = buildTemplate("app_headless_flow", "g-app-flow", "无头应用流");
    assert.ok(built);
    assert.deepEqual(Object.keys(built.topology.nodes), [
      "n_source",
      "n_observer",
      "n_decider",
      "n_executor",
      "n_sink",
    ]);
    assert.deepEqual(built.topology.nodes.n_observer?.overrides.mcpServers, ["cua-driver"]);
    assert.deepEqual(built.topology.nodes.n_executor?.overrides.mcpServers, ["cua-driver"]);
    assert.ok(built.topology.nodes.n_observer?.overrides.tools?.includes("vault_read"));
    assert.ok(built.topology.nodes.n_executor?.overrides.tools?.includes("kb_record"));
  });
});
