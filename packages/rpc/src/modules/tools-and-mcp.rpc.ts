/**
 * @calcite/rpc v2 —— 全局工具与 MCP / CLI 仓库、网页预览抓取与脚本沙箱试跑域模块。
 */
import { RpcNotConfiguredError } from "../protocol-v2.ts";
import { need } from "./schemas.ts";
import type { RpcDomainModule } from "./types.ts";

export const toolsAndMcpRpcModule: RpcDomainModule = {
  domain: "tools_and_mcp",
  methods: {
    "tools.list": {
      schema: {},
      handler: (_p, deps) => need("tools", deps.tools).list(),
    },
    "tools.upsert_mcp": {
      schema: {
        id: { type: "string", optional: true },
        name: { type: "string", optional: true },
        transport: { type: "string", optional: true },
        builtinKind: { type: "string", optional: true },
        webSearch: { type: "object", optional: true },
        command: { type: "string", optional: true },
        args: { type: "array", optional: true },
        env: { type: "object", optional: true },
        url: { type: "string", optional: true },
        headers: { type: "object", optional: true },
        description: { type: "string", optional: true },
        enabled: { type: "boolean", optional: true },
      },
      handler: (p, deps) => need("tools", deps.tools).upsertMcp(p),
    },
    "tools.toggle_mcp": {
      schema: { id: { type: "string" }, enabled: { type: "boolean" } },
      handler: (p, deps) => need("tools", deps.tools).toggleMcp(p.id as string, Boolean(p.enabled)),
    },
    "tools.remove_mcp": {
      schema: { id: { type: "string" } },
      handler: (p, deps) => need("tools", deps.tools).removeMcp(p.id as string),
    },
    "tools.test_mcp": {
      schema: { id: { type: "string" }, timeoutMs: { type: "number", optional: true } },
      handler: (p, deps) =>
        need("tools", deps.tools).testMcp(p.id as string, p.timeoutMs as number | undefined),
    },
    "tools.import_mcp_json": {
      schema: { rawJson: { type: "string" } },
      handler: (p, deps) => need("tools", deps.tools).importMcpJson(p.rawJson as string),
    },
    "tools.update_metadata": {
      schema: {
        toolKey: { type: "string", optional: true },
        serverId: { type: "string", optional: true },
        toolName: { type: "string", optional: true },
        humanNote: { type: "string", optional: true },
        aiPrompt: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        const port = need("tools", deps.tools);
        if (!port.updateToolMetadata) throw new RpcNotConfiguredError("tools.update_metadata");
        return port.updateToolMetadata({
          ...(typeof p.toolKey === "string" ? { toolKey: p.toolKey } : {}),
          ...(typeof p.serverId === "string" ? { serverId: p.serverId } : {}),
          ...(typeof p.toolName === "string" ? { toolName: p.toolName } : {}),
          ...(typeof p.humanNote === "string" ? { humanNote: p.humanNote } : {}),
          ...(typeof p.aiPrompt === "string" ? { aiPrompt: p.aiPrompt } : {}),
        });
      },
    },
    "tools.update_desktop_settings": {
      schema: {
        enabled: { type: "boolean", optional: true },
        defaultWindowScope: { type: "string", optional: true },
        defaultMaxSteps: { type: "number", optional: true },
        captureEveryStep: { type: "boolean", optional: true },
        killSwitchHint: { type: "string", optional: true },
        executionVisibility: { type: "string", optional: true },
        pauseOnUserMouseMove: { type: "boolean", optional: true },
        multiInstance: { type: "object", optional: true },
      },
      handler: (p, deps) => {
        const port = need("tools", deps.tools);
        if (!port.updateDesktopSettings) throw new RpcNotConfiguredError("tools.update_desktop_settings");
        return port.updateDesktopSettings(p);
      },
    },
    "tools.upsert_cli": {
      schema: {
        id: { type: "string", optional: true },
        name: { type: "string", optional: true },
        category: { type: "string", optional: true },
        command: { type: "string", optional: true },
        baseArgs: { type: "array", optional: true },
        cwd: { type: "string", optional: true },
        env: { type: "object", optional: true },
        appPath: { type: "string", optional: true },
        description: { type: "string", optional: true },
        humanNote: { type: "string", optional: true },
        skillPrompt: { type: "string", optional: true },
        jsonFlag: { type: "string", optional: true },
        timeoutMs: { type: "number", optional: true },
        forbiddenArgs: { type: "array", optional: true },
        allowFreeArgs: { type: "boolean", optional: true },
        commands: { type: "array", optional: true },
        source: { type: "string", optional: true },
        enabled: { type: "boolean", optional: true },
      },
      handler: (p, deps) => {
        const port = need("tools", deps.tools);
        if (!port.upsertCliKit) throw new RpcNotConfiguredError("tools.upsert_cli");
        return port.upsertCliKit(p);
      },
    },
    "tools.toggle_cli": {
      schema: { id: { type: "string" }, enabled: { type: "boolean" } },
      handler: (p, deps) => {
        const port = need("tools", deps.tools);
        if (!port.toggleCliKit) throw new RpcNotConfiguredError("tools.toggle_cli");
        return port.toggleCliKit(p.id as string, Boolean(p.enabled));
      },
    },
    "tools.remove_cli": {
      schema: { id: { type: "string" } },
      handler: (p, deps) => {
        const port = need("tools", deps.tools);
        if (!port.removeCliKit) throw new RpcNotConfiguredError("tools.remove_cli");
        return port.removeCliKit(p.id as string);
      },
    },
    "tools.test_cli": {
      schema: { id: { type: "string" }, timeoutMs: { type: "number", optional: true } },
      handler: (p, deps) => {
        const port = need("tools", deps.tools);
        if (!port.testCliKit) throw new RpcNotConfiguredError("tools.test_cli");
        return port.testCliKit(p.id as string, p.timeoutMs as number | undefined);
      },
    },
    "web.fetch_preview": {
      schema: {
        url: { type: "string" },
        fetchMode: { type: "string", optional: true },
        waitSelector: { type: "string", optional: true },
        maxChars: { type: "number", optional: true },
        includeScreenshot: { type: "boolean", optional: true },
      },
      handler: (p, deps) =>
        need("web", deps.web).fetchPreview({
          url: p.url as string,
          ...(p.fetchMode === "fast" || p.fetchMode === "browser" ? { fetchMode: p.fetchMode } : {}),
          ...(typeof p.waitSelector === "string" ? { waitSelector: p.waitSelector } : {}),
          ...(typeof p.maxChars === "number" ? { maxChars: p.maxChars } : {}),
          ...(typeof p.includeScreenshot === "boolean" ? { includeScreenshot: p.includeScreenshot } : {}),
        }),
    },
    "script.dry_run": {
      schema: {
        runtime: { type: "string" },
        code: { type: "string", optional: true },
        command: { type: "string", optional: true },
        systemOp: { type: "string", optional: true },
        systemParams: { type: "object", optional: true },
        sampleInputText: { type: "string", optional: true },
        samplePorts: { type: "object", optional: true },
        timeoutMs: { type: "number", optional: true },
      },
      handler: (p, deps) => need("script", deps.script).dryRun(p),
    },
  },
};
