/**
 * @calcite/rpc v2 —— 触发器 / 定时任务与内置多标签终端域模块。
 */
import { RpcNotConfiguredError } from "../protocol-v2.ts";
import { need } from "./schemas.ts";
import type { RpcDomainModule } from "./types.ts";

export const triggersAndTerminalRpcModule: RpcDomainModule = {
  domain: "triggers_and_terminal",
  methods: {
    // ── terminal ──
    "terminal.list": {
      schema: {},
      handler: (_p, deps) => need("terminal", deps.terminal).list(),
    },
    "terminal.create": {
      schema: {
        title: { type: "string", optional: true },
        shell: { type: "string", optional: true },
        cwd: { type: "string", optional: true },
        interactive: { type: "boolean", optional: true },
        cols: { type: "number", optional: true },
        rows: { type: "number", optional: true },
      },
      handler: (p, deps) =>
        need("terminal", deps.terminal).create({
          ...(typeof p.title === "string" ? { title: p.title } : {}),
          ...(typeof p.shell === "string" ? { shell: p.shell } : {}),
          ...(typeof p.cwd === "string" ? { cwd: p.cwd } : {}),
          ...(typeof p.interactive === "boolean" ? { interactive: p.interactive } : {}),
          ...(typeof p.cols === "number" ? { cols: p.cols } : {}),
          ...(typeof p.rows === "number" ? { rows: p.rows } : {}),
        }),
    },
    "terminal.exec": {
      schema: {
        sessionId: { type: "string" },
        command: { type: "string" },
        timeoutMs: { type: "number", optional: true },
      },
      handler: (p, deps) =>
        need("terminal", deps.terminal).exec({
          sessionId: p.sessionId as string,
          command: p.command as string,
          ...(typeof p.timeoutMs === "number" ? { timeoutMs: p.timeoutMs } : {}),
        }),
    },
    "terminal.read": {
      schema: {
        sessionId: { type: "string" },
        afterSeq: { type: "number", optional: true },
      },
      handler: (p, deps) =>
        need("terminal", deps.terminal).read({
          sessionId: p.sessionId as string,
          ...(typeof p.afterSeq === "number" ? { afterSeq: p.afterSeq } : {}),
        }),
    },
    "terminal.write": {
      schema: { sessionId: { type: "string" }, data: { type: "string" } },
      handler: (p, deps) => {
        const port = need("terminal", deps.terminal);
        if (!port.write) throw new RpcNotConfiguredError("terminal.write");
        return port.write({ sessionId: p.sessionId as string, data: p.data as string });
      },
    },
    "terminal.resize": {
      schema: {
        sessionId: { type: "string" },
        cols: { type: "number" },
        rows: { type: "number" },
      },
      handler: (p, deps) => {
        const port = need("terminal", deps.terminal);
        if (!port.resize) throw new RpcNotConfiguredError("terminal.resize");
        return port.resize({
          sessionId: p.sessionId as string,
          cols: p.cols as number,
          rows: p.rows as number,
        });
      },
    },
    "terminal.restart": {
      schema: {
        sessionId: { type: "string" },
        shell: { type: "string", optional: true },
        cwd: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        const port = need("terminal", deps.terminal);
        if (!port.restart) throw new RpcNotConfiguredError("terminal.restart");
        return port.restart({
          sessionId: p.sessionId as string,
          ...(typeof p.shell === "string" ? { shell: p.shell } : {}),
          ...(typeof p.cwd === "string" ? { cwd: p.cwd } : {}),
        });
      },
    },
    "terminal.rename": {
      schema: { sessionId: { type: "string" }, title: { type: "string" } },
      handler: (p, deps) => {
        const port = need("terminal", deps.terminal);
        if (!port.rename) throw new RpcNotConfiguredError("terminal.rename");
        return port.rename({ sessionId: p.sessionId as string, title: p.title as string });
      },
    },
    "terminal.broadcast": {
      schema: { sessionIds: { type: "array" }, data: { type: "string" } },
      handler: (p, deps) => {
        const port = need("terminal", deps.terminal);
        if (!port.broadcast) throw new RpcNotConfiguredError("terminal.broadcast");
        return port.broadcast({
          sessionIds: (p.sessionIds as unknown[]).filter((x): x is string => typeof x === "string"),
          data: p.data as string,
        });
      },
    },
    "terminal.clear": {
      schema: { sessionId: { type: "string" } },
      handler: (p, deps) => need("terminal", deps.terminal).clear({ sessionId: p.sessionId as string }),
    },
    "terminal.interrupt": {
      schema: { sessionId: { type: "string" } },
      handler: (p, deps) => need("terminal", deps.terminal).interrupt({ sessionId: p.sessionId as string }),
    },
    "terminal.close": {
      schema: { sessionId: { type: "string" } },
      handler: (p, deps) => need("terminal", deps.terminal).close({ sessionId: p.sessionId as string }),
    },

    // ── trigger（Wave 28）──
    "trigger.list": {
      schema: {
        includeEmptyGraphs: { type: "boolean", optional: true },
        includeEmptyAssistant: { type: "boolean", optional: true },
      },
      handler: (p, deps) => {
        if (!deps.triggers) throw new RpcNotConfiguredError("trigger.list");
        return deps.triggers.list({
          ...(typeof p.includeEmptyGraphs === "boolean" ? { includeEmptyGraphs: p.includeEmptyGraphs } : {}),
          ...(typeof p.includeEmptyAssistant === "boolean"
            ? { includeEmptyAssistant: p.includeEmptyAssistant }
            : {}),
        });
      },
    },
    "trigger.get": {
      schema: { triggerId: { type: "string" } },
      handler: (p, deps) => {
        if (!deps.triggers) throw new RpcNotConfiguredError("trigger.get");
        return deps.triggers.get(String(p.triggerId));
      },
    },
    "trigger.create": {
      schema: {
        name: { type: "string" },
        description: { type: "string", optional: true },
        kind: { type: "string" },
        enabled: { type: "boolean", optional: true },
        schedule: { type: "object", optional: true },
        fileWatch: { type: "object", optional: true },
        webhook: { type: "object", optional: true },
        target: { type: "object" },
        concurrencyPolicy: { type: "string", optional: true },
        maxQueueDepth: { type: "number", optional: true },
        onFailure: { type: "string", optional: true },
        failureEscalateThreadId: { type: "string", optional: true },
        payloadTemplate: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        if (!deps.triggers) throw new RpcNotConfiguredError("trigger.create");
        return deps.triggers.create(p);
      },
    },
    "trigger.update": {
      schema: {
        triggerId: { type: "string" },
        name: { type: "string", optional: true },
        description: { type: "string", optional: true },
        enabled: { type: "boolean", optional: true },
        schedule: { type: "object", optional: true },
        fileWatch: { type: "object", optional: true },
        webhook: { type: "object", optional: true },
        target: { type: "object", optional: true },
        concurrencyPolicy: { type: "string", optional: true },
        maxQueueDepth: { type: "number", optional: true },
        onFailure: { type: "string", optional: true },
        failureEscalateThreadId: { type: "string", optional: true },
        payloadTemplate: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        if (!deps.triggers) throw new RpcNotConfiguredError("trigger.update");
        const { triggerId, ...patch } = p;
        return deps.triggers.update(String(triggerId), patch);
      },
    },
    "trigger.delete": {
      schema: { triggerId: { type: "string" } },
      handler: (p, deps) => {
        if (!deps.triggers) throw new RpcNotConfiguredError("trigger.delete");
        return deps.triggers.delete(String(p.triggerId));
      },
    },
    "trigger.toggle": {
      schema: { triggerId: { type: "string" }, enabled: { type: "boolean" } },
      handler: (p, deps) => {
        if (!deps.triggers) throw new RpcNotConfiguredError("trigger.toggle");
        return deps.triggers.toggle(String(p.triggerId), Boolean(p.enabled));
      },
    },
    "trigger.fire_now": {
      schema: {
        triggerId: { type: "string" },
        payload: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        if (!deps.triggers) throw new RpcNotConfiguredError("trigger.fire_now");
        return deps.triggers.fireNow(String(p.triggerId), {
          ...(typeof p.payload === "string" ? { payload: p.payload } : {}),
        });
      },
    },
    "trigger.history": {
      schema: {
        triggerId: { type: "string", optional: true },
        unitType: { type: "string", optional: true },
        unitId: { type: "string", optional: true },
        status: { type: "string", optional: true },
        limit: { type: "number", optional: true },
      },
      handler: (p, deps) => {
        if (!deps.triggers) throw new RpcNotConfiguredError("trigger.history");
        return deps.triggers.history({
          ...(typeof p.triggerId === "string" ? { triggerId: p.triggerId } : {}),
          ...(typeof p.unitType === "string" ? { unitType: p.unitType } : {}),
          ...(typeof p.unitId === "string" ? { unitId: p.unitId } : {}),
          ...(typeof p.status === "string" ? { status: p.status } : {}),
          ...(typeof p.limit === "number" ? { limit: p.limit } : {}),
        });
      },
    },
    "trigger.preview_cron": {
      schema: {
        mode: { type: "string", optional: true },
        cron: { type: "string", optional: true },
        intervalSec: { type: "number", optional: true },
        onceAtIso: { type: "string", optional: true },
        timezone: { type: "string", optional: true },
        count: { type: "number", optional: true },
      },
      handler: (p, deps) => {
        if (!deps.triggers) throw new RpcNotConfiguredError("trigger.preview_cron");
        return deps.triggers.previewCron(p);
      },
    },
    "trigger.rotate_secret": {
      schema: {
        triggerId: { type: "string" },
        revealOnly: { type: "boolean", optional: true },
      },
      handler: (p, deps) => {
        if (!deps.triggers) throw new RpcNotConfiguredError("trigger.rotate_secret");
        return deps.triggers.rotateSecret(String(p.triggerId), {
          ...(typeof p.revealOnly === "boolean" ? { revealOnly: p.revealOnly } : {}),
        });
      },
    },
  },
};
