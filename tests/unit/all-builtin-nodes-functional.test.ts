/**
 * 全量 75 个内置预制件（10 组）分组功能回归与防退化测试。
 *
 * 覆盖全部 BUILTIN_PREFABS，验证正常功能表现及关键修复防回归：
 * - G1: Sources & Sinks（含 source-video 运行时抽帧、source-board 双口隔离、collab-table JSONL）
 * - G2: Scripts & System Ops（含 script-split-json 围栏 JSON、state-reducer 同批链式读取、sys-table-ops 容错、sys-rule-router 线性条件分流、sys-http-request 非 2xx 失败）
 * - G3: Triggers, Loops & ToolNode（含 trigger 默认端口、loop-driver parallel_map + loop-goback、count=25 步数上限、edgeKindForOutputPort("return")、tool-node 中止报错）
 * - G4: Work Terminal & Work Browser（含 sync exited 路由、Phaser headless 默认 oneshot_inspect 不挂死、非法枚举编译拦截）
 * - G5: Collections & Bundle Ops（含 folder 目录扫描、album 视频端口与无后缀 PDF、bundle-unpack 防附件泄露与 by_field 防覆盖、bundle-switch jsonField 严格匹配）
 * - G6: Knowledge & Memory（含 knowledge-cabinet 编译校验）
 * - G7: Judges, Routers & Gates（含 router 附件透传与回退路由优先级、judge-compare quotaLoop 同步 portOutputs.pass、gate-approve 附件透传）
 * - G8: AI Agents, Commanders, Specialists & Env Operators（含 assistant-spec specCarrierPath、agent-llm-step 提示词、commander 空 report 不标 done、assistantProxy 浅合并安全隔离、browser.startUrl 注入、desktop_click_element 只读剥离、app-specialist 空输入 fail-closed）
 * - G9: External CLI & MCP（含 codex/claude/pi model & sessionId 保留、claude 防双倍拼接、mcp-tool-node 本地 HTTP MCP + 编译校验）
 * - G10: Media, Chambers & Wiring（含 media-image seed=-1 归一、media-video fps 字符串转数字、video-compose 接相册不污染 SRT、chamber 编译校验 + mapMode 侧输入隔离、wiring mute 截断与 returnPolicy 保留）
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { SlotArchiveStore } from "@calcite/archive";
import { FileArtifactStore } from "@calcite/artifacts";
import {
  edgeKindForOutputPort,
  type CompiledNodePlan,
  type EdgeDefV2,
  type ExecutorFactoryV2,
  type GraphTopologyDef,
  type NodeConfig,
  type NodeInstanceDef,
  type RuntimeEvent,
} from "@calcite/contract";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  buildWiringPorts,
  compileChamberForExecution,
  compileGraphV2,
  createEmptyChamber,
  desugarWiringTopology,
  diagnoseGraphV2,
} from "@calcite/graph";
import {
  CalciteDecisionService,
  DefaultExecutorFactoryV2,
  GlobalKnowledgeLibrary,
  GlobalVaultStore,
  ScriptNodeExecutor,
  ToolNodeExecutor,
  runFfmpegToFile,
  type PiSessionFactory,
} from "@calcite/node-agent";
import { BUILTIN_PREFABS, PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2, type RuntimeV2Supervisor } from "@calcite/runtime";
import { AssistantNodeExecutor } from "../../apps/daemon/src/assistant-node-executor.ts";
import { nodeRequiresLlmModel } from "../../apps/daemon/src/modules/runs/run-types.ts";
import { settleCommanderState } from "../../packages/node-agent/src/commander-runtime.ts";
import { buildExternalAgentArgs } from "../../packages/node-agent/src/external-agent-parsers.ts";
import {
  READONLY_DESKTOP_TOOL_SET,
  stripWriteToolNamesForReadonly,
} from "../../packages/node-agent/src/tools-pipeline/guardrails.ts";

const PREFAB_MAP = new Map(BUILTIN_PREFABS.map((p) => [p.id, p]));
const COVERED_PREFAB_IDS = new Set<string>();

function markCovered(...ids: string[]): void {
  for (const id of ids) COVERED_PREFAB_IDS.add(id);
}

function makeWs() {
  const dir = mkdtempSync(join(tmpdir(), "calcite-all75-"));
  const archive = new SlotArchiveStore({ workspaceDir: dir });
  const prefabs = new PrefabRegistry({ workspaceDir: dir });
  prefabs.loadAll();
  const artifacts = new FileArtifactStore(dir);
  return {
    dir,
    archive,
    prefabs,
    artifacts,
    cleanup() {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore Windows temp cleanup races */
      }
    },
  };
}

function makeNode(
  uid: string,
  prefabId: string,
  overrides: Partial<NodeConfig> = {},
  extra: Partial<NodeInstanceDef> = {},
): NodeInstanceDef {
  const p = PREFAB_MAP.get(prefabId);
  assert.ok(p, `unknown builtin prefab: ${prefabId}`);
  markCovered(prefabId);
  return {
    uid,
    primitive: extra.primitive ?? p.primitive,
    prefabId,
    overrides,
    lifecycle: extra.lifecycle ?? "active",
    execMode: extra.execMode ?? "active",
  };
}

function makeEdge(
  id: string,
  from: string,
  to: string,
  extra: Partial<EdgeDefV2> = {},
): EdgeDefV2 {
  return {
    id,
    from,
    to,
    kind: extra.kind ?? "required",
    enabled: extra.enabled ?? true,
    ...(extra.fromPort !== undefined ? { fromPort: extra.fromPort } : {}),
    ...(extra.toPort !== undefined ? { toPort: extra.toPort } : {}),
    ...(extra.conditionRoute !== undefined ? { conditionRoute: extra.conditionRoute } : {}),
    ...(extra.returnPolicy !== undefined ? { returnPolicy: extra.returnPolicy } : {}),
  };
}

function makeTopo(opts: {
  id: string;
  nodes: Record<string, NodeInstanceDef>;
  edges?: Record<string, EdgeDefV2>;
  blackboard?: GraphTopologyDef["blackboard"];
  maxLoopCount?: number;
}): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: opts.id,
    name: opts.id,
    profileTags: [],
    version: 1,
    maxLoopCount: opts.maxLoopCount ?? 5,
    blackboard: opts.blackboard ?? {},
    nodes: opts.nodes,
    edges: opts.edges ?? {},
  };
}

async function runGraph(opts: {
  ws: ReturnType<typeof makeWs>;
  topology: GraphTopologyDef;
  factory?: ExecutorFactoryV2;
  supervisor?: RuntimeV2Supervisor;
  triggerContext?: Parameters<MessageFlowRuntimeV2["run"]>[0]["triggerContext"];
  oneshotOnly?: boolean;
  timeoutMs?: number;
}) {
  const events: RuntimeEvent[] = [];
  const runtime = new MessageFlowRuntimeV2({
    topology: opts.topology,
    prefabs: opts.ws.prefabs,
    archive: opts.ws.archive,
    artifacts: opts.ws.artifacts,
    executors:
      opts.factory ?? new DefaultExecutorFactoryV2({ agentDir: join(opts.ws.dir, ".agent") }),
    ...(opts.supervisor ? { supervisor: opts.supervisor } : {}),
    onEvent: (ev) => events.push(ev),
  });
  let hung = false;
  const timeoutMs = opts.timeoutMs ?? 12_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      hung = true;
      runtime.cancel("watchdog_timeout");
      reject(new Error(`WATCHDOG_TIMEOUT(${timeoutMs}ms)`));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    const report = await Promise.race([
      runtime.run({
        graphId: opts.topology.id,
        branchId: "main",
        target: { mode: "full" },
        goal: { text: "all75 test", source: "user_supplied" },
        ...(opts.triggerContext ? { triggerContext: opts.triggerContext } : {}),
        ...(opts.oneshotOnly !== undefined ? { oneshotOnly: opts.oneshotOnly } : {}),
      }),
      timeoutPromise,
    ]);
    return { report, events, hung };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function startLocalServer(
  handler: http.RequestListener,
): Promise<{ port: number; url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((res) => server.close(() => res())),
  };
}

function makeMockSessionFactory(
  onPrompt: (ctx: {
    text: string;
    tools: string[];
    customTools: Array<{ name: string; execute: (...a: any[]) => Promise<any> }>;
    systemPrompt: string;
  }) => Promise<string> | string,
): { factory: PiSessionFactory; captured: Array<{ tools: string[]; customToolNames: string[]; systemPrompt: string }> } {
  const captured: Array<{ tools: string[]; customToolNames: string[]; systemPrompt: string }> = [];
  const factory: PiSessionFactory = async (args) => {
    let lastText = "";
    return {
      async prompt(text: string) {
        const sys = args.resourceLoader?.getSystemPrompt?.() ?? "";
        captured.push({
          tools: [...(args.tools ?? [])],
          customToolNames: (args.customTools ?? []).map((t) => t.name),
          systemPrompt: sys,
        });
        lastText = await onPrompt({
          text,
          tools: [...(args.tools ?? [])],
          customTools: (args.customTools ?? []) as Array<{ name: string; execute: (...a: any[]) => Promise<any> }>,
          systemPrompt: sys,
        });
      },
      async sendUserMessage(text: string) {
        const sys = args.resourceLoader?.getSystemPrompt?.() ?? "";
        lastText = await onPrompt({
          text,
          tools: [...(args.tools ?? [])],
          customTools: (args.customTools ?? []) as Array<{ name: string; execute: (...a: any[]) => Promise<any> }>,
          systemPrompt: sys,
        });
      },
      getLastAssistantText() {
        return lastText;
      },
      getSessionStats() {
        return {
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          cost: 0,
        };
      },
      subscribe() {
        return () => {};
      },
      async abort() {},
      dispose() {},
    };
  };
  return { factory, captured };
}

function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((1 + width * 3) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 3);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[row + 1 + x * 3] = r;
      raw[row + 2 + x * 3] = g;
      raw[row + 3 + x * 3] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ═══════════════════════════════════════════════════════════════
// Group 1 · Sources & Sinks (11 prefabs)
// ═══════════════════════════════════════════════════════════════

test("G1 · Sources & Sinks（11 个预制件正常功能 + source-video/source-board/collab-table 回归）", async () => {
  const ws = makeWs();
  const srv = await startLocalServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<html><title>WebTest</title><body><h1>Hello Web</h1></body></html>");
  });
  try {
    // 1. source-task + sink-artifact
    const r1 = await runGraph({
      ws,
      topology: makeTopo({
        id: "g1_task_art",
        nodes: {
          src: makeNode("src", "builtin:source-task", { source: { active: true, defaultContent: "Build X" } }),
          snk: makeNode("snk", "builtin:sink-artifact", { sink: { outputPath: "out/res.md", format: "markdown", writeMode: "overwrite", writeFile: true } }),
        },
        edges: { e1: makeEdge("e1", "src", "snk") },
      }),
    });
    assert.equal(r1.report.status, "completed");
    assert.equal(readFileSync(join(ws.dir, "out/res.md"), "utf8"), "Build X");

    // 2. source-text, source-media, source-audio, source-document, sink-preview
    const r2 = await runGraph({
      ws,
      topology: makeTopo({
        id: "g1_basic_sources",
        nodes: {
          st: makeNode("st", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "txt" } }),
          sm: makeNode("sm", "builtin:source-media", { source: { active: true, mode: "media", defaultContent: "img", attachments: [{ id: "i1", kind: "image", uri: "a.png", mimeType: "image/png" }] } }),
          sa: makeNode("sa", "builtin:source-audio", { source: { active: true, mode: "media", defaultContent: "aud", attachments: [{ id: "a1", kind: "audio", uri: "a.mp3", mimeType: "audio/mpeg" }] } }),
          sd: makeNode("sd", "builtin:source-document", { source: { active: true, mode: "files", defaultContent: "doc.md", attachments: [{ id: "d1", kind: "file", uri: "doc.md", mimeType: "text/markdown" }] } }),
          pt: makeNode("pt", "builtin:sink-preview"),
          pm: makeNode("pm", "builtin:sink-preview"),
          pa: makeNode("pa", "builtin:sink-preview"),
          pd: makeNode("pd", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "st", "pt"),
          e2: makeEdge("e2", "sm", "pm"),
          e3: makeEdge("e3", "sa", "pa"),
          e4: makeEdge("e4", "sd", "pd", { fromPort: "doc" }),
        },
      }),
    });
    assert.equal(r2.report.status, "completed");
    assert.equal(r2.report.outputs.pt, "txt");
    assert.equal(r2.report.outputs.pd, "doc.md");

    // 3. source-video: 运行时必须对 source.video.enabled 调用 VideoSourceNodeExecutor 并读取 config.source.attachments
    const mp4Path = join(ws.dir, "clip.mp4");
    await runFfmpegToFile(
      ["-y", "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=5", "-pix_fmt", "yuv420p", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"],
      mp4Path,
      { timeoutMs: 10_000 },
    );
    const rVid = await runGraph({
      ws,
      topology: makeTopo({
        id: "g1_video",
        nodes: {
          src: makeNode("src", "builtin:source-video", {
            source: {
              active: true,
              mode: "media",
              attachments: [{ id: "v1", kind: "video", uri: "clip.mp4", mimeType: "video/mp4" }],
              video: { enabled: true, intervalSec: 0.5, maxFrames: 2, frameWidth: 160 },
            },
          }),
          snk: makeNode("snk", "builtin:sink-preview"),
        },
        edges: { e1: makeEdge("e1", "src", "snk") },
      }),
    });
    assert.equal(rVid.report.status, "completed");
    const vidSlot = ws.archive.listEntries("g1_video", "main", "src")[0];
    assert.ok((vidSlot?.output.attachments?.length ?? 0) >= 2, "source-video 运行时必须产出抽帧图片附件");

    // 4. source-board: image / semantics 双端口严格隔离
    const rBoard = await runGraph({
      ws,
      topology: makeTopo({
        id: "g1_board",
        nodes: {
          src: makeNode("src", "builtin:source-board", {
            source: {
              active: true,
              mode: "media",
              defaultContent: "NodeA -> NodeB",
              attachments: [{ id: "b1", kind: "image", uri: "board.png", mimeType: "image/png" }],
            },
          }),
          sImg: makeNode("sImg", "builtin:sink-preview"),
          sSem: makeNode("sSem", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "src", "sImg", { fromPort: "image" }),
          e2: makeEdge("e2", "src", "sSem", { fromPort: "semantics" }),
        },
      }),
    });
    assert.equal(rBoard.report.status, "completed");
    assert.equal(rBoard.report.outputs.sSem, "NodeA -> NodeB");
    assert.equal(ws.archive.listEntries("g1_board", "main", "sSem")[0]?.output.attachments?.length ?? 0, 0);
    assert.equal(ws.archive.listEntries("g1_board", "main", "sImg")[0]?.output.attachments?.[0]?.uri, "board.png");

    // 5. source-web
    const rWeb = await runGraph({
      ws,
      topology: makeTopo({
        id: "g1_web",
        nodes: {
          src: makeNode("src", "builtin:source-web", {
            source: { active: true, mode: "web", web: { url: srv.url, fetchMode: "fast", refreshPolicy: "always", includeScreenshot: false } },
          }),
          snk: makeNode("snk", "builtin:sink-preview"),
        },
        edges: { e1: makeEdge("e1", "src", "snk", { fromPort: "markdown" }) },
      }),
    });
    assert.equal(rWeb.report.status, "completed");
    assert.ok(rWeb.report.outputs.snk?.includes("Hello Web"));

    // 6. collab-table (?format=json + ?format=jsonl)
    mkdirSync(join(ws.dir, ".calcite", "tables"), { recursive: true });
    writeFileSync(
      join(ws.dir, ".calcite", "tables", "b1.json"),
      JSON.stringify({ id: "b1", name: "B1", columns: [{ id: "k", name: "K" }], rows: [{ id: "r1", cells: { k: "v1" } }] }),
      "utf8",
    );
    const rTbl = await runGraph({
      ws,
      topology: makeTopo({
        id: "g1_tbl",
        nodes: {
          src: makeNode("src", "builtin:collab-table", { source: { active: true, mode: "text", defaultContent: "table://b1?format=jsonl" } }),
          snk: makeNode("snk", "builtin:sink-preview"),
        },
        edges: { e1: makeEdge("e1", "src", "snk", { fromPort: "rows" }) },
      }),
    });
    assert.equal(rTbl.report.status, "completed");
    assert.equal(JSON.parse(rTbl.report.outputs.snk ?? "{}").k, "v1");
  } finally {
    await srv.close();
    ws.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════════
// Group 2 · Scripts & System Ops (13 prefabs)
// ═══════════════════════════════════════════════════════════════

test("G2 · Scripts & System Ops（13 个预制件 + 围栏 JSON / 链式归并 / rule_router 前向分支 / HTTP 500 回归）", async () => {
  const ws = makeWs();
  const srv = await startLocalServer((req, res) => {
    if (req.url === "/boom") {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("server boom");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    writeFileSync(join(ws.dir, "data.csv"), "name,score\nAlice,99\n", "utf8");

    // script-test, script-js, script-py, terminal-shell
    const rExec = await runGraph({
      ws,
      topology: makeTopo({
        id: "g2_execs",
        nodes: {
          src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "hi" } }),
          st: makeNode("st", "builtin:script-test", { script: { runtime: "command", command: `node -e "console.log('2 passed, 0 failed')"`, testFramework: "pytest", timeoutMs: 10_000 } }),
          sj: makeNode("sj", "builtin:script-js", { script: { runtime: "js", command: "", code: "return { content: inputs.text.toUpperCase() };", timeoutMs: 10_000 } }),
          sp: makeNode("sp", "builtin:script-py"),
          ts: makeNode("ts", "builtin:terminal-shell", { script: { runtime: "command", command: `node -e "process.stdout.write('SH_OK')"`, timeoutMs: 10_000 } }),
          o1: makeNode("o1", "builtin:sink-preview"),
          o2: makeNode("o2", "builtin:sink-preview"),
          o3: makeNode("o3", "builtin:sink-preview"),
          o4: makeNode("o4", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "src", "st"), e2: makeEdge("e2", "st", "o1"),
          e3: makeEdge("e3", "src", "sj"), e4: makeEdge("e4", "sj", "o2"),
          e5: makeEdge("e5", "src", "sp"), e6: makeEdge("e6", "sp", "o3"),
          e7: makeEdge("e7", "src", "ts"), e8: makeEdge("e8", "ts", "o4"),
        },
      }),
    });
    assert.equal(rExec.report.status, "completed");
    assert.equal(rExec.report.outputs.o2, "HI");
    assert.equal(rExec.report.outputs.o3, "hi");
    assert.equal(rExec.report.outputs.o4, "SH_OK");

    // script-split-json (with ```json markdown fence!) + script-merge-text + sys-template-merge + sys-file-export
    const rText = await runGraph({
      ws,
      topology: makeTopo({
        id: "g2_text",
        nodes: {
          src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: '```json\n{"a":"A1","b":"B2"}\n```' } }),
          spl: makeNode("spl", "builtin:script-split-json"),
          mrg: makeNode("mrg", "builtin:script-merge-text"),
          tpl: makeNode("tpl", "builtin:sys-template-merge"),
          exp: makeNode("exp", "builtin:sys-file-export", { script: { runtime: "system", command: "", systemOp: "file_export", systemParams: { relativePath: "outputs/exp.md" } } }),
          snk: makeNode("snk", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "src", "spl"),
          e2: makeEdge("e2", "spl", "mrg", { fromPort: "out_a", toPort: "part_a" }),
          e3: makeEdge("e3", "spl", "mrg", { fromPort: "out_b", toPort: "part_b" }),
          e4: makeEdge("e4", "spl", "tpl", { fromPort: "out_a", toPort: "in_1" }),
          e5: makeEdge("e5", "mrg", "tpl", { fromPort: "merged", toPort: "in_2" }),
          e6: makeEdge("e6", "tpl", "exp", { fromPort: "text" }),
          e7: makeEdge("e7", "exp", "snk", { fromPort: "path" }),
        },
      }),
    });
    assert.equal(rText.report.status, "completed");
    assert.ok(readFileSync(join(ws.dir, "outputs/exp.md"), "utf8").includes("A1\n\n---\n\nB2"));

    // state-reducer chained $blackboard.<key> + sys-doc-parse + sys-table-ops ('[' plain text tolerance)
    const rSys = await runGraph({
      ws,
      topology: makeTopo({
        id: "g2_sys",
        blackboard: {
          c: { key: "c", title: "C", valueType: "json", initialValue: 1, reducer: "replace" },
          ch: { key: "ch", title: "CH", valueType: "json", initialValue: 0, reducer: "replace" },
        },
        nodes: {
          src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "[plain bracket text]" } }),
          sr: makeNode("sr", "builtin:state-reducer", {
            blackboardReads: ["c"],
            blackboardWrites: ["c", "ch"],
            script: {
              runtime: "system",
              command: "",
              systemOp: "state_patch",
              systemParams: {
                stateOps: [
                  { key: "c", op: "increment", delta: 2 },
                  { key: "ch", op: "set", value: "$blackboard.c" },
                ],
              },
            },
          }),
          dp: makeNode("dp", "builtin:sys-doc-parse", { script: { runtime: "system", command: "", systemOp: "doc_parse", systemParams: { relativePath: "data.csv" } } }),
          to: makeNode("to", "builtin:sys-table-ops"),
          oDp: makeNode("oDp", "builtin:sink-preview"),
          oTo: makeNode("oTo", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "src", "sr"),
          e2: makeEdge("e2", "src", "dp"), e3: makeEdge("e3", "dp", "oDp", { fromPort: "markdown" }),
          e4: makeEdge("e4", "src", "to"), e5: makeEdge("e5", "to", "oTo", { fromPort: "markdown" }),
        },
      }),
    });
    assert.equal(rSys.report.status, "completed");
    const bb = ws.archive.readBlackboard("g2_sys", "main");
    assert.equal(bb.c?.value, 3);
    assert.equal(bb.ch?.value, 3, "同批 stateOps 后续 op 必须读取前一步更新后的黑板值");
    assert.ok(rSys.report.outputs.oDp?.includes("Alice"));

    // sys-rule-router: 前向 conditional reject 分支必须成功路由而不炸图
    const rRuleRej = await runGraph({
      ws,
      topology: makeTopo({
        id: "g2_rule_rej",
        nodes: {
          src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "NOPE" } }),
          rr: makeNode("rr", "builtin:sys-rule-router", { script: { runtime: "system", command: "", systemOp: "rule_router", systemParams: { mode: "contains", pattern: "OK" } } }),
          sPass: makeNode("sPass", "builtin:sink-preview"),
          sRej: makeNode("sRej", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "src", "rr"),
          e2: makeEdge("e2", "rr", "sPass", { kind: "conditional", conditionRoute: "pass", fromPort: "pass" }),
          e3: makeEdge("e3", "rr", "sRej", { kind: "conditional", conditionRoute: "reject", fromPort: "reject" }),
        },
      }),
    });
    assert.equal(rRuleRej.report.status, "completed");
    assert.equal(rRuleRej.report.outputs.sRej, "NOPE");
    assert.equal(rRuleRej.report.outputs.sPass, undefined);

    // sys-http-request: 200 PASS + 500 REJECT/error + status 端口声明
    const httpPlan = compileGraphV2(
      makeTopo({
        id: "g2_http",
        nodes: {
          src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "" } }),
          hOk: makeNode("hOk", "builtin:sys-http-request", { script: { runtime: "system", command: "", systemOp: "http_request", systemParams: { url: `${srv.url}/ok`, method: "GET" } } }),
          h500: makeNode("h500", "builtin:sys-http-request", { script: { runtime: "system", command: "", systemOp: "http_request", systemParams: { url: `${srv.url}/boom`, method: "GET" } } }),
        },
        edges: { e1: makeEdge("e1", "src", "hOk"), e2: makeEdge("e2", "src", "h500") },
      }),
      ws.prefabs,
    );
    const res200 = await new ScriptNodeExecutor(httpPlan.nodes.hOk!, { runId: "r1", allowPrivateNetwork: true }).execute({
      node: httpPlan.nodes.hOk!, input: "", entry: 1, cwd: ws.dir, blackboardSlice: {},
    });
    assert.equal(res200.error, undefined);
    assert.equal(res200.portOutputs?.status?.content, "200");
    const res500 = await new ScriptNodeExecutor(httpPlan.nodes.h500!, { runId: "r2", allowPrivateNetwork: true }).execute({
      node: httpPlan.nodes.h500!, input: "", entry: 1, cwd: ws.dir, blackboardSlice: {},
    });
    assert.ok(res500.error?.includes("HTTP 500"));
    assert.equal(res500.verdict, "REJECT");
  } finally {
    await srv.close();
    ws.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════════
// Group 3 · Triggers, Flow Loops & ToolNode (6 prefabs)
// ═══════════════════════════════════════════════════════════════

test("G3 · Triggers, Flow Loops & ToolNode（6 个预制件 + parallel_map / maxSteps / return 端口 / 中止回归）", async () => {
  const ws = makeWs();
  try {
    // Triggers: schedule + file_watch (默认 files="[]") + webhook (默认 headers="{}")
    const rTrig = await runGraph({
      ws,
      topology: makeTopo({
        id: "g3_trigs",
        nodes: {
          t1: makeNode("t1", "builtin:trigger-schedule", { trigger: { enabled: true, kind: "schedule", payloadTemplate: "sched" } }),
          t2: makeNode("t2", "builtin:trigger-file-watch"),
          t3: makeNode("t3", "builtin:trigger-webhook"),
          o1: makeNode("o1", "builtin:sink-preview"),
          o2: makeNode("o2", "builtin:sink-preview"),
          o3: makeNode("o3", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "t1", "o1", { fromPort: "out" }),
          e2: makeEdge("e2", "t2", "o2", { fromPort: "files" }),
          e3: makeEdge("e3", "t3", "o3", { fromPort: "headers" }),
        },
      }),
      triggerContext: {
        triggerId: "t2", triggerName: "Watch", kind: "file_watch", fireId: "f1", firedAt: 1, reason: "file_watch",
        entryNodeUid: "t2", payload: "changed", meta: {},
      },
    });
    assert.equal(rTrig.report.status, "completed");
    assert.equal(rTrig.report.outputs.o2, "[]", "TriggerRunContext 缺 portOutputs.files 时不得退化收纯文本");
    assert.equal(rTrig.report.outputs.o3, "{}");

    // loop-driver + loop-goback: parallel_map 必须兼容标准 loop-goback 拓扑；且 count=25 在默认 maxLoopCount=5 下不提前截断
    assert.equal(edgeKindForOutputPort({ id: "return", role: "return" }), "return");
    const rPmap = await runGraph({
      ws,
      topology: makeTopo({
        id: "g3_pmap",
        nodes: {
          src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: '["a","b","c"]' } }),
          drv: makeNode("drv", "builtin:loop-driver", {
            flowLoop: { role: "driver", mode: "for_each", executionMode: "parallel_map", maxConcurrency: 2, maxIterations: 10, collectMode: "array_json", cooldownMs: 0 },
          }),
          body: makeNode("body", "builtin:script-js", { script: { runtime: "js", command: "", code: "return { content: inputs.text.toUpperCase() };", timeoutMs: 5000 } }),
          gb: makeNode("gb", "builtin:loop-goback", { flowLoop: { role: "go_back", condition: { kind: "always" }, maxIterations: 10, cooldownMs: 0 } }),
          snk: makeNode("snk", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "src", "drv", { toPort: "in" }),
          e2: makeEdge("e2", "drv", "body", { kind: "conditional", conditionRoute: "body", fromPort: "body" }),
          e3: makeEdge("e3", "body", "gb"),
          e4: makeEdge("e4", "gb", "drv", { kind: "return", fromPort: "return", toPort: "loop_back", returnPolicy: { resetMode: "warm", maxIterations: 10, cooldownMs: 0 } }),
          e5: makeEdge("e5", "drv", "snk", { kind: "conditional", conditionRoute: "done", fromPort: "done" }),
        },
      }),
    });
    assert.equal(rPmap.report.status, "completed");
    assert.deepEqual(JSON.parse(rPmap.report.outputs.snk ?? "[]"), ["A", "B", "C"]);

    const rCount25 = await runGraph({
      ws,
      topology: makeTopo({
        id: "g3_count25",
        maxLoopCount: 5,
        nodes: {
          src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "x" } }),
          drv: makeNode("drv", "builtin:loop-driver", { flowLoop: { role: "driver", mode: "count", count: 25, maxIterations: 100, collectMode: "last", cooldownMs: 0 } }),
          body: makeNode("body", "builtin:script-js", { script: { runtime: "js", command: "", code: "return { content: inputs.text };", timeoutMs: 5000 } }),
          gb: makeNode("gb", "builtin:loop-goback", { flowLoop: { role: "go_back", condition: { kind: "always" }, maxIterations: 100, cooldownMs: 0 } }),
          snk: makeNode("snk", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "src", "drv", { toPort: "in" }),
          e2: makeEdge("e2", "drv", "body", { kind: "conditional", conditionRoute: "body", fromPort: "body" }),
          e3: makeEdge("e3", "body", "gb"),
          e4: makeEdge("e4", "gb", "drv", { kind: "return", fromPort: "return", toPort: "loop_back", returnPolicy: { resetMode: "warm", maxIterations: 100, cooldownMs: 0 } }),
          e5: makeEdge("e5", "drv", "snk", { kind: "conditional", conditionRoute: "done", fromPort: "done" }),
        },
      }),
    });
    assert.equal(rCount25.report.status, "completed");

    // tool-node: 正常读盘 + aborted 必须报错
    writeFileSync(join(ws.dir, "note.txt"), "HELLO_TOOL", "utf8");
    const tnTopo = makeTopo({
      id: "g3_tn",
      blackboard: { messages: { key: "messages", title: "Messages", valueType: "messages", reducer: "append_by_id" } },
      nodes: {
        src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: JSON.stringify([{ id: "c1", name: "read", args: { path: "note.txt" } }]) } }),
        tn: makeNode("tn", "builtin:tool-node"),
        snk: makeNode("snk", "builtin:sink-preview"),
      },
      edges: { e1: makeEdge("e1", "src", "tn", { toPort: "in" }), e2: makeEdge("e2", "tn", "snk", { fromPort: "out" }) },
    });
    const rTn = await runGraph({ ws, topology: tnTopo });
    assert.equal(rTn.report.status, "completed");
    assert.ok(rTn.report.outputs.snk?.includes("HELLO_TOOL"));
    const ac = new AbortController();
    ac.abort();
    const tnPlan = compileGraphV2(tnTopo, ws.prefabs);
    const aborted = await new ToolNodeExecutor(tnPlan.nodes.tn!, { runId: "r1", graphId: "g3_tn", branchId: "main", workspaceDir: ws.dir }).execute({
      node: tnPlan.nodes.tn!, input: JSON.stringify([{ id: "c1", name: "read", args: { path: "note.txt" } }]), entry: 1, cwd: ws.dir, blackboardSlice: {}, signal: ac.signal,
    });
    assert.equal(aborted.error, "aborted");
  } finally {
    ws.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════════
// Group 4 · Work Terminal & Work Browser (2 prefabs)
// ═══════════════════════════════════════════════════════════════

test("G4 · Work Terminal & Work Browser（exited 路由 + Phaser headless 不挂死 + 枚举编译校验）", async () => {
  const ws = makeWs();
  try {
    // work-terminal: sync 模式触发 conditional(exited)
    const rWt = await runGraph({
      ws,
      topology: makeTopo({
        id: "g4_wt",
        nodes: {
          wt: makeNode("wt", "builtin:work-terminal", {
            workTerminal: { steps: [{ id: "s1", label: "run", command: `node -e "console.log('WT_OK')"`, longRunning: false }], attachToTerminalDock: false, stallTimeoutMs: 0 },
          }),
          snk: makeNode("snk", "builtin:sink-preview"),
        },
        edges: { e1: makeEdge("e1", "wt", "snk", { kind: "conditional", conditionRoute: "exited", fromPort: "exited" }) },
      }),
    });
    assert.equal(rWt.report.status, "completed");
    assert.ok(rWt.report.outputs.snk?.includes('"state":"exited"'));

    // work-browser: Phaser 事故复现配置（displayMode="headless" 未显式填 lifecycleMode）必须自动走 oneshot_inspect 正常结束并抓到真实 HTML
    mkdirSync(join(ws.dir, "game"), { recursive: true });
    writeFileSync(join(ws.dir, "game", "index.html"), "<!doctype html><html><title>PhaserOK</title><body><canvas></canvas></body></html>", "utf8");
    const rWb = await runGraph({
      ws,
      topology: makeTopo({
        id: "g4_wb_phaser",
        nodes: {
          wb: makeNode("wb", "builtin:work-browser", {
            workBrowser: { displayMode: "headless", sourceMode: "file_bundle", entryPath: "game/index.html", autoReload: true },
          }),
          gamesink: makeNode("gamesink", "builtin:sink-preview"),
        },
        edges: { e1: makeEdge("e1", "wb", "gamesink", { fromPort: "snapshot" }) },
      }),
      timeoutMs: 5000,
    });
    assert.equal(rWb.hung, false);
    assert.equal(rWb.report.status, "completed");
    assert.ok(rWb.report.outputs.gamesink?.includes("PhaserOK"));

    // 非法枚举在编译期必须被 E20 拦截
    const badDiags = diagnoseGraphV2(
      makeTopo({
        id: "g4_wb_bad",
        nodes: {
          wb: makeNode("wb", "builtin:work-browser", {
            workBrowser: {
              displayMode: "bad_display" as any,
              sourceMode: "bad_source" as any,
              lifecycleMode: "bad_lifecycle" as any,
            },
          }),
        },
      }),
      ws.prefabs,
      { mode: "compile" },
    );
    assert.ok(badDiags.filter((d) => d.code === "E20_work_browser_invalid_config").length >= 3);
  } finally {
    ws.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════════
// Group 5 · Collections & Bundle Ops (8 prefabs)
// ═══════════════════════════════════════════════════════════════

test("G5 · Collections & Bundle Ops（8 个预制件 + folder 扫描 / album / unpack 隔离与防覆盖 / switch 回归）", async () => {
  const ws = makeWs();
  try {
    mkdirSync(join(ws.dir, "my_dir"), { recursive: true });
    writeFileSync(join(ws.dir, "my_dir", "hello.txt"), "hi", "utf8");

    const rCol = await runGraph({
      ws,
      topology: makeTopo({
        id: "g5_cols",
        nodes: {
          sh: makeNode("sh", "builtin:resource-shelf", { collection: { kind: "shelf", title: "S", items: [{ id: "1", kind: "image", uri: "a.png", mimeType: "image/png" }] } }),
          fd: makeNode("fd", "builtin:folder", { collection: { kind: "folder", title: "F", items: [], folder: { uri: "my_dir", includeSubdirs: true } } }),
          al: makeNode("al", "builtin:album", {
            collection: {
              kind: "album",
              title: "A",
              items: [
                { id: "i1", kind: "image", uri: "p.png", mimeType: "image/png", name: "p.png" },
                { id: "d2", kind: "file", uri: "secret.pdf", mimeType: "application/octet-stream", name: "Q4 Report" },
              ],
            },
          }),
          db: makeNode("db", "builtin:document-basket", {
            collection: {
              kind: "document",
              title: "D",
              items: [
                { id: "d1", kind: "file", uri: "spec.pdf", mimeType: "application/pdf", name: "spec.pdf" },
                { id: "i2", kind: "image", uri: "x.png", mimeType: "image/png", name: "x.png" },
              ],
            },
          }),
          ob: makeNode("ob", "builtin:output-basket"),
          s1: makeNode("s1", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "sh", "ob", { fromPort: "items", toPort: "in" }),
          e2: makeEdge("e2", "ob", "s1", { fromPort: "items" }),
        },
      }),
    });
    assert.equal(rCol.report.status, "completed");
    assert.equal(ws.archive.listEntries("g5_cols", "main", "fd")[0]?.output.attachments?.length, 1, "folder 必须扫描 collection.folder.uri");
    assert.deepEqual(ws.archive.listEntries("g5_cols", "main", "al")[0]?.output.attachments?.map((a) => a.id), ["i1"]);
    assert.deepEqual(ws.archive.listEntries("g5_cols", "main", "db")[0]?.output.attachments?.map((a) => a.id), ["d1"]);
    assert.equal(existsSync(join(ws.dir, "outputs", "collection", "ob", "manifest.md")), true);

    // album 接入 source-video 不得报 W06_port_type_mismatch
    const albumVidDiags = diagnoseGraphV2(
      makeTopo({
        id: "g5_al_vid",
        nodes: { sv: makeNode("sv", "builtin:source-video"), al: makeNode("al", "builtin:album") },
        edges: { e1: makeEdge("e1", "sv", "al", { fromPort: "video", toPort: "in" }) },
      }),
      ws.prefabs,
      { mode: "compile" },
    );
    assert.equal(albumVidDiags.filter((d) => d.code === "W06_port_type_mismatch").length, 0);

    // bundle-pack + bundle-unpack (by_type 无跨端口泄露 + by_field 无位置覆盖) + bundle-switch (jsonField 严匹配)
    const rBun = await runGraph({
      ws,
      topology: makeTopo({
        id: "g5_bun",
        nodes: {
          sTxt: makeNode("sTxt", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "Pure" } }),
          sImg: makeNode("sImg", "builtin:source-media", { source: { active: true, mode: "media", defaultContent: "", attachments: [{ id: "m1", kind: "image", uri: "m.png", mimeType: "image/png" }] } }),
          pk: makeNode("pk", "builtin:bundle-pack"),
          up: makeNode("up", "builtin:bundle-unpack"),
          oTxt: makeNode("oTxt", "builtin:sink-preview"),
          oImg: makeNode("oImg", "builtin:sink-preview"),
          sJson: makeNode("sJson", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: '{"image":"IMG_V","text":"TXT_V"}' } }),
          upF: makeNode("upF", "builtin:bundle-unpack", { bundleOps: { mode: "unpack", unpackStrategy: "by_field", unpackFields: ["image", "text"] } }),
          oFI: makeNode("oFI", "builtin:sink-preview"),
          sPlain: makeNode("sPlain", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "contains secret non-json" } }),
          sw: makeNode("sw", "builtin:bundle-switch", {
            bundleOps: { mode: "switch", defaultPortId: "default", rules: [{ id: "r1", label: "JF", portId: "branch_a", matchType: "contains", jsonField: "status", value: "secret" }] },
          }),
          oSwA: makeNode("oSwA", "builtin:sink-preview"),
          oSwD: makeNode("oSwD", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "sTxt", "pk", { toPort: "item_1" }),
          e2: makeEdge("e2", "sImg", "pk", { toPort: "item_2" }),
          e3: makeEdge("e3", "pk", "up", { fromPort: "bundle", toPort: "bundle" }),
          e4: makeEdge("e4", "up", "oTxt", { fromPort: "text" }),
          e5: makeEdge("e5", "up", "oImg", { fromPort: "image" }),
          e6: makeEdge("e6", "sJson", "upF"),
          e7: makeEdge("e7", "upF", "oFI", { fromPort: "image" }),
          e8: makeEdge("e8", "sPlain", "sw"),
          e9: makeEdge("e9", "sw", "oSwA", { kind: "conditional", conditionRoute: "branch_a", fromPort: "branch_a" }),
          e10: makeEdge("e10", "sw", "oSwD", { kind: "conditional", conditionRoute: "default", fromPort: "default" }),
        },
      }),
    });
    assert.equal(rBun.report.status, "completed");
    assert.equal(ws.archive.listEntries("g5_bun", "main", "oTxt")[0]?.output.attachments?.length ?? 0, 0, "by_type text 口不得泄露 image 附件");
    assert.equal(rBun.report.outputs.oFI, "IMG_V", "by_field 不得被索引位置覆盖");
    assert.equal(rBun.report.outputs.oSwA, undefined, "jsonField 遇非 JSON 不得误命中");
    assert.equal(rBun.report.outputs.oSwD, "contains secret non-json");
  } finally {
    ws.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════════
// Group 6 · Knowledge & Memory (5 prefabs)
// ═══════════════════════════════════════════════════════════════

test("G6 · Knowledge & Memory（5 个预制件 + cabinet 缺失编译校验）", async () => {
  const ws = makeWs();
  try {
    const vault = new GlobalVaultStore(join(ws.dir, ".vault"));
    const cab = vault.mkdir("specs", { title: "Specs", category: "specs" }).cabinet!;
    vault.write({ path: "specs/auth.md", content: "# Auth\nUse OAuth2 tokens." });
    const kb = new GlobalKnowledgeLibrary(join(ws.dir, ".kb"));
    const book = kb.upsertBook({ bookId: "ops", title: "Ops", domain: "ops" });
    kb.upsertEntry({ bookId: book.bookId, kind: "rule", title: "Check", content: "Verify healthz" });
    mkdirSync(join(ws.dir, "docs"), { recursive: true });
    writeFileSync(join(ws.dir, "docs", "g.md"), "Calcite DAG scheduler", "utf8");
    mkdirSync(join(ws.dir, "src"), { recursive: true });
    writeFileSync(join(ws.dir, "src", "main.ts"), "export const x = 1;\n", "utf8");

    // 未填 cabinetId 编译诊断提示（warning，同时运行时 fail-closed 拦截）
    const cabDiags = diagnoseGraphV2(
      makeTopo({ id: "g6_cab_bad", nodes: { k: makeNode("k", "builtin:knowledge-cabinet") } }),
      ws.prefabs,
      { mode: "compile" },
    );
    assert.ok(cabDiags.some((d) => d.code === "W_knowledge_cabinet_missing" && d.severity === "warning"));

    const factory = new DefaultExecutorFactoryV2({ agentDir: join(ws.dir, ".agent"), vault, knowledgeLibrary: kb });
    const r = await runGraph({
      ws,
      factory,
      topology: makeTopo({
        id: "g6_all",
        nodes: {
          q: makeNode("q", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "OAuth2 scheduler" } }),
          kLib: makeNode("kLib", "builtin:knowledge-library"),
          kCab: makeNode("kCab", "builtin:knowledge-cabinet", { knowledge: { storeKind: "cabinet", cabinetId: cab.id, topK: 5 } }),
          kRag: makeNode("kRag", "builtin:knowledge-rag"),
          kMem: makeNode("kMem", "builtin:knowledge-memory"),
          kDir: makeNode("kDir", "builtin:knowledge-dir"),
          o1: makeNode("o1", "builtin:sink-preview"),
          o2: makeNode("o2", "builtin:sink-preview"),
          o3: makeNode("o3", "builtin:sink-preview"),
          o4: makeNode("o4", "builtin:sink-preview"),
          o5: makeNode("o5", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "q", "kLib", { toPort: "query" }), e2: makeEdge("e2", "kLib", "o1", { fromPort: "context" }),
          e3: makeEdge("e3", "q", "kCab", { toPort: "query" }), e4: makeEdge("e4", "kCab", "o2", { fromPort: "context" }),
          e5: makeEdge("e5", "q", "kRag", { toPort: "query" }), e6: makeEdge("e6", "kRag", "o3", { fromPort: "context" }),
          e7: makeEdge("e7", "q", "kMem", { toPort: "feedback" }), e8: makeEdge("e8", "kMem", "o4", { fromPort: "memory" }),
          e9: makeEdge("e9", "kDir", "o5", { fromPort: "files" }),
        },
      }),
    });
    assert.equal(r.report.status, "completed");
    assert.ok(r.report.outputs.o1?.includes("OAuth2"));
    assert.ok(r.report.outputs.o2?.includes("OAuth2"));
    assert.ok(r.report.outputs.o3?.includes("DAG scheduler"));
    assert.ok(r.report.outputs.o4?.includes("OAuth2 scheduler"));
    assert.ok(r.report.outputs.o5?.includes("src/main.ts"));
  } finally {
    ws.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════════
// Group 7 · Judges, Routers & Gates (4 prefabs)
// ═══════════════════════════════════════════════════════════════

test("G7 · Judges, Routers & Gates（4 个预制件 + 附件透传 / router 回退路由优先级 / quotaLoop pass 同步）", async () => {
  const ws = makeWs();
  try {
    // 1. inspector
    const { factory: inspSf } = makeMockSessionFactory(async ({ customTools }) => {
      await customTools.find((t) => t.name === "judge_decision")?.execute("c1", { verdict: "PASS", reason: "ok" });
      return "ok";
    });
    const rInsp = await runGraph({
      ws,
      factory: new DefaultExecutorFactoryV2({ agentDir: join(ws.dir, ".agent"), sessionFactory: inspSf }),
      topology: makeTopo({
        id: "g7_insp",
        nodes: {
          src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "art" } }),
          j: makeNode("j", "builtin:inspector"),
          snk: makeNode("snk", "builtin:sink-preview"),
        },
        edges: { e1: makeEdge("e1", "src", "j"), e2: makeEdge("e2", "j", "snk") },
      }),
    });
    assert.equal(rInsp.report.outputs.snk, "art");

    // 2. router: 神经门控透传附件 + 回退 LLM 优先认真实连线路由 ['fast','deep']
    const decisionService = new CalciteDecisionService({
      agentDir: join(ws.dir, ".agent"),
      apiKeys: { google: "test-key" },
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            answers: {
              branch_0: { type: "noul", noul: 0.92, confidence: 0.95 },
              branch_1: { type: "noul", noul: 0.1, confidence: 0.9 },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    const rRt = await runGraph({
      ws,
      factory: new DefaultExecutorFactoryV2({ agentDir: join(ws.dir, ".agent"), decisionService }),
      topology: makeTopo({
        id: "g7_rt",
        nodes: {
          src: makeNode("src", "builtin:source-media", {
            source: { active: true, mode: "media", defaultContent: "go", attachments: [{ id: "a1", kind: "image", uri: "r.png", mimeType: "image/png" }] },
          }),
          rt: makeNode("rt", "builtin:router", { decisionGate: { enabled: true, mode: "sparse_noul", provider: "google", threshold: 0.65 } }),
          sFast: makeNode("sFast", "builtin:sink-preview"),
          sDeep: makeNode("sDeep", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "src", "rt"),
          e2: makeEdge("e2", "rt", "sFast", { kind: "conditional", conditionRoute: "fast" }),
          e3: makeEdge("e3", "rt", "sDeep", { kind: "conditional", conditionRoute: "deep" }),
        },
      }),
    });
    assert.equal(rRt.report.status, "completed");
    assert.equal(ws.archive.listEntries("g7_rt", "main", "sFast")[0]?.output.attachments?.[0]?.uri, "r.png");

    const { factory: fbSf } = makeMockSessionFactory(async ({ customTools }) => {
      await customTools.find((t) => t.name === "judge_decision")?.execute("c1", { verdict: "PASS", route: "fast", reason: "fast" });
      return "fast";
    });
    const rRtFb = await runGraph({
      ws,
      factory: new DefaultExecutorFactoryV2({ agentDir: join(ws.dir, ".agent"), decisionService, sessionFactory: fbSf }),
      topology: makeTopo({
        id: "g7_rt_fb",
        nodes: {
          src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "go" } }),
          rt: makeNode("rt", "builtin:router", { decisionGate: { enabled: true, mode: "choice", provider: "llm_fallback" } }),
          sFast: makeNode("sFast", "builtin:sink-preview"),
          sDeep: makeNode("sDeep", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "src", "rt"),
          e2: makeEdge("e2", "rt", "sFast", { kind: "conditional", conditionRoute: "fast" }),
          e3: makeEdge("e3", "rt", "sDeep", { kind: "conditional", conditionRoute: "deep" }),
        },
      }),
    });
    assert.equal(rRtFb.report.status, "completed");
    assert.equal(rRtFb.report.outputs.sFast, "go");

    // 3. judge-compare: quotaLoop targetCount=2 经 fromPort='pass' 交付必须包含全部两轮胜者
    const rCmp = await runGraph({
      ws,
      supervisor: {
        ask: async () => "ok",
        askGate: async (req) => ({ requestId: req.id, decidedAt: Date.now(), action: "approve" }),
      },
      topology: makeTopo({
        id: "g7_cmp",
        nodes: {
          src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "seed" } }),
          gen: makeNode("gen", "builtin:script-js", {
            script: { runtime: "js", command: "", code: "let n=0; try{n=Number(ctx.readFile('r.txt'))||0;}catch{} n+=1; ctx.writeFile('r.txt',String(n)); return { content:'WIN_'+n };", timeoutMs: 5000 },
          }),
          cmp: makeNode("cmp", "builtin:judge-compare", { verifier: { mode: "compare_picker", quotaLoop: { enabled: true, targetCount: 2, maxRounds: 4 } } }),
          snk: makeNode("snk", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "src", "gen"),
          e2: makeEdge("e2", "gen", "cmp", { toPort: "cand_a" }),
          e3: makeEdge("e3", "cmp", "gen", { kind: "reject", fromPort: "reject" }),
          e4: makeEdge("e4", "cmp", "snk", { fromPort: "pass" }),
        },
      }),
    });
    assert.equal(rCmp.report.status, "completed");
    assert.ok(rCmp.report.outputs.snk?.includes("WIN_1") && rCmp.report.outputs.snk?.includes("WIN_2"));

    // 4. gate-approve: 放行必须透传 attachments
    const rGate = await runGraph({
      ws,
      supervisor: {
        ask: async () => "ok",
        askGate: async (req) => ({ requestId: req.id, decidedAt: Date.now(), action: "approve", editedPayload: "v2" }),
      },
      topology: makeTopo({
        id: "g7_gate",
        nodes: {
          src: makeNode("src", "builtin:source-media", {
            source: { active: true, mode: "media", defaultContent: "v1", attachments: [{ id: "g1", kind: "image", uri: "g.png", mimeType: "image/png" }] },
          }),
          gt: makeNode("gt", "builtin:gate-approve"),
          snk: makeNode("snk", "builtin:sink-preview"),
        },
        edges: { e1: makeEdge("e1", "src", "gt"), e2: makeEdge("e2", "gt", "snk") },
      }),
    });
    assert.equal(rGate.report.outputs.snk, "v2");
    assert.equal(ws.archive.listEntries("g7_gate", "main", "snk")[0]?.output.attachments?.[0]?.uri, "g.png");
  } finally {
    ws.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════════
// Group 8 · AI Agents, Commanders, Specialists & Env Operators (13 prefabs)
// ═══════════════════════════════════════════════════════════════

test("G8 · Agents, Commanders, Specialists & Env（13 个预制件 + assistantProxy 隔离 / app-specialist / desktop 只读护栏）", async () => {
  const ws = makeWs();
  try {
    // 1. assistant-spec (specCarrierPath 原子落盘) + planner + reader + engineer + agent + agent-llm-step + commander
    const { factory: specSf } = makeMockSessionFactory(async ({ customTools }) => {
      await customTools.find((t) => t.name === "submit_spec")?.execute("c1", { name: "App", language: "ts", description: "d", features: ["f1"], acceptance: ["a1"] });
      return "spec-ok";
    });
    const rSpec = await runGraph({
      ws,
      factory: new DefaultExecutorFactoryV2({ agentDir: join(ws.dir, ".agent"), sessionFactory: specSf }),
      topology: makeTopo({
        id: "g8_spec",
        nodes: {
          src: makeNode("src", "builtin:source-task", { source: { active: true, defaultContent: "spec" } }),
          sp: makeNode("sp", "builtin:assistant-spec", { specCarrierPath: ".calcite/specs/app.json" }),
        },
        edges: { e1: makeEdge("e1", "src", "sp") },
      }),
    });
    assert.equal(rSpec.report.status, "completed");
    assert.equal(existsSync(join(ws.dir, ".calcite/specs/app.json")), true);

    const { factory: planSf } = makeMockSessionFactory(async ({ customTools }) => {
      await customTools.find((t) => t.name === "submit_plan")?.execute("c1", { tasks: ["t1"] });
      return "plan-ok";
    });
    const rPlan = await runGraph({
      ws,
      factory: new DefaultExecutorFactoryV2({ agentDir: join(ws.dir, ".agent"), sessionFactory: planSf }),
      topology: makeTopo({
        id: "g8_plan",
        nodes: {
          src: makeNode("src", "builtin:source-task", { source: { active: true, defaultContent: "plan" } }),
          pl: makeNode("pl", "builtin:planner"),
        },
        edges: { e1: makeEdge("e1", "src", "pl") },
      }),
    });
    assert.equal(rPlan.report.status, "completed");

    const { factory: basicSf, captured: stepCap } = makeMockSessionFactory(async () => "ok");
    const rBasic = await runGraph({
      ws,
      factory: new DefaultExecutorFactoryV2({ agentDir: join(ws.dir, ".agent"), sessionFactory: basicSf }),
      topology: makeTopo({
        id: "g8_basic",
        blackboard: { messages: { key: "messages", title: "M", valueType: "messages", reducer: "append_by_id" } },
        nodes: {
          src: makeNode("src", "builtin:source-task", { source: { active: true, defaultContent: "work" } }),
          rd: makeNode("rd", "builtin:reader"),
          en: makeNode("en", "builtin:engineer"),
          ag: makeNode("ag", "builtin:agent"),
          ls: makeNode("ls", "builtin:agent-llm-step"),
          cm: makeNode("cm", "builtin:commander"),
          sF: makeNode("sF", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "src", "rd"),
          e2: makeEdge("e2", "src", "en"),
          e3: makeEdge("e3", "src", "ag"),
          e4: makeEdge("e4", "src", "ls"),
          e5: makeEdge("e5", "ls", "sF", { kind: "conditional", conditionRoute: "final", fromPort: "final" }),
          e6: makeEdge("e6", "src", "cm"),
        },
      }),
    });
    assert.equal(rBasic.report.status, "completed");
    assert.equal(rBasic.report.outputs.sF, "ok");
    const stepPrompt = stepCap.find((c) => c.systemPrompt.includes("单步") || c.systemPrompt.includes("tool_calls"));
    if (stepPrompt) {
      assert.equal(stepPrompt.systemPrompt.includes("judge_decision"), false, "single_turn worker 不得注入 judge_decision 约束");
    }
    assert.equal(settleCommanderState({ status: "done", report: "" }, undefined).status, "reporting");

    // 2. ai-assistant, assistant-listener, assistant-controller (NESTED_CONFIG_KEYS 保留 assistantProxy.mode 防越权!)
    let govBypass = false;
    const mockSvc = {
      getThread: (_g: string, tid: string) => (tid === "th-1" ? { id: "th-1" } : undefined),
      ensureGovernance: async () => {
        govBypass = true;
        return true;
      },
      sendMessage: async (_g: string, _t: string, text: string, opts: { governanceTools?: string }) => ({
        turnId: "t1",
        message: { content: `OK:${opts.governanceTools ?? "gov"}:${text.slice(0, 12)}` },
      }),
      requestGovernanceTurn: () => {
        govBypass = true;
      },
    } as any;

    const topoProxy = makeTopo({
      id: "g8_proxy",
      nodes: {
        src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "sig" } }),
        a0: makeNode("a0", "builtin:ai-assistant", { authority: { role: "assistant", supervision: "global", threadId: "th-1", skills: [{ skillId: "global-supervision" }] } }),
        l1: makeNode("l1", "builtin:assistant-listener", { assistantProxy: { threadId: "th-1" } as any }),
        c1: makeNode("c1", "builtin:assistant-controller", { assistantProxy: { threadId: "th-1" } as any }),
        oL: makeNode("oL", "builtin:sink-preview"),
        oC: makeNode("oC", "builtin:sink-preview"),
      },
      edges: {
        e1: makeEdge("e1", "src", "l1"), e2: makeEdge("e2", "l1", "oL"),
        e3: makeEdge("e3", "src", "c1"), e4: makeEdge("e4", "c1", "oC"),
      },
    });
    const resolvedL = ws.prefabs.resolveInstance(topoProxy.nodes.l1!);
    const resolvedC = ws.prefabs.resolveInstance(topoProxy.nodes.c1!);
    assert.equal(resolvedL.assistantProxy?.mode, "listener");
    assert.equal(resolvedC.assistantProxy?.mode, "controller");
    assert.equal(nodeRequiresLlmModel("worker", ws.prefabs.resolveInstance(topoProxy.nodes.a0!)), false);

    const rProxy = await runGraph({
      ws,
      factory: new DefaultExecutorFactoryV2({
        agentDir: join(ws.dir, ".agent"),
        createOverride: (n, c) =>
          n.config.authority?.role === "assistant" || n.config.assistantProxy
            ? new AssistantNodeExecutor(n, c, mockSvc)
            : undefined,
      }),
      topology: makeTopo({
        id: "g8_proxy_run",
        nodes: {
          src: topoProxy.nodes.src!,
          l1: topoProxy.nodes.l1!,
          c1: topoProxy.nodes.c1!,
          oL: topoProxy.nodes.oL!,
          oC: topoProxy.nodes.oC!,
        },
        edges: topoProxy.edges,
      }),
    });
    assert.equal(rProxy.report.status, "completed");
    assert.equal(govBypass, false, "局部覆写 threadId 不得破坏代理节点的非治理隔离边界");
    assert.ok(rProxy.report.outputs.oL?.includes("OK:none:"));
    assert.ok(rProxy.report.outputs.oC?.includes("OK:none:"));

    // 3. browser-operator (startUrl 注入 systemPrompt) + desktop-operator (只读护栏剥离 desktop_click_element)
    const { factory: envSf, captured: envCap } = makeMockSessionFactory(async () => "env-ok");
    const rEnv = await runGraph({
      ws,
      factory: new DefaultExecutorFactoryV2({
        agentDir: join(ws.dir, ".agent"),
        sessionFactory: envSf,
        browserBridge: {
          getState: async () => ({ attached: true, url: "https://example.com", title: "Ex", loading: false, canGoBack: false, canGoForward: false }),
          navigate: async (url: string) => ({ ok: true, action: "navigate", url }),
          snapshot: async () => ({ url: "https://example.com", title: "Ex", markdown: "", elements: [], links: [], capturedAt: 1 }),
          screenshot: async () => ({ ok: true, action: "screenshot", dataUrl: "" }),
        } as any,
        desktopBridge: {
          getStatus: () => ({ platform: "win32", supported: true, enabled: true, emergencyStopped: false, killSwitchHint: "" }),
          listWindows: async () => [],
          screenshot: async () => ({ ok: true, dataUrl: "" }),
        } as any,
        getDesktopSettings: () => ({ enabled: true, defaultMaxSteps: 5, captureEveryStep: false }),
      }),
      topology: makeTopo({
        id: "g8_env",
        nodes: {
          src: makeNode("src", "builtin:source-task", { source: { active: true, defaultContent: "go" } }),
          bo: makeNode("bo", "builtin:browser-operator", { browser: { startUrl: "https://start.example.com" } }),
          dp: makeNode("dp", "builtin:desktop-operator"),
        },
        edges: { e1: makeEdge("e1", "src", "bo"), e2: makeEdge("e2", "src", "dp") },
      }),
    });
    assert.equal(rEnv.report.status, "completed");
    assert.ok(envCap.some((c) => c.systemPrompt.includes("https://start.example.com")));
    assert.equal(stripWriteToolNamesForReadonly(["desktop_click_element", "desktop_observe"], true).includes("desktop_click_element"), false);
    assert.equal(READONLY_DESKTOP_TOOL_SET.has("desktop_observe"), true);

    // 4. app-specialist: 空输入必须 fail-closed（绝不派中文 persona），正常输入派单成功，且 nodeRequiresLlmModel === false
    const dispatched: string[] = [];
    const spFactory = new DefaultExecutorFactoryV2({
      agentDir: join(ws.dir, ".agent"),
      appSpecialists: {
        dispatch: async (req: { task: string; appId: string }) => {
          dispatched.push(req.task);
          return { ticketId: "tk-1", appId: req.appId, status: "completed", verdict: "executed", summary: "ok" };
        },
      } as any,
    });
    const spNode = makeNode("sp", "builtin:app-specialist");
    assert.equal(nodeRequiresLlmModel("worker", ws.prefabs.resolveInstance(spNode)), false);
    const rSpEmpty = await runGraph({
      ws,
      factory: spFactory,
      topology: makeTopo({
        id: "g8_sp_empty",
        nodes: { src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "" } }), sp: spNode },
        edges: { e1: makeEdge("e1", "src", "sp") },
      }),
    });
    assert.equal(rSpEmpty.report.status, "failed");
    assert.equal(dispatched.length, 0, "空输入不得误派真实工单");

    const rSpOk = await runGraph({
      ws,
      factory: spFactory,
      topology: makeTopo({
        id: "g8_sp_ok",
        nodes: { src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "查未读" } }), sp: spNode, snk: makeNode("snk", "builtin:sink-preview") },
        edges: { e1: makeEdge("e1", "src", "sp"), e2: makeEdge("e2", "sp", "snk") },
      }),
    });
    assert.equal(rSpOk.report.status, "completed");
    assert.deepEqual(dispatched, ["查未读"]);
  } finally {
    ws.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════════
// Group 9 · External CLI Agents & 0-LLM MCP (4 prefabs)
// ═══════════════════════════════════════════════════════════════

test("G9 · External CLI & MCP（4 个预制件 + model/sessionId 保留 / Claude 防双倍拼接 / HTTP MCP）", async () => {
  const ws = makeWs();
  const mcpServer = await startLocalServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const reply = (result: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result }));
    };
    if (body.method === "initialize") return reply({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "m", version: "1" } });
    if (body.method === "notifications/initialized") { res.writeHead(202); return res.end(); }
    if (body.method === "tools/list") return reply({ tools: [{ name: "echo", description: "e", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] });
    if (body.method === "tools/call") return reply({ content: [{ type: "text", text: JSON.stringify({ echoed: body.params?.arguments?.text }) }] });
    return reply({});
  });
  try {
    // 校验 3 款外置 CLI 预制件默认模板均能正确注入 model / sessionId
    const codexCfg = ws.prefabs.resolveInstance(makeNode("c", "builtin:agent-codex", { externalAgent: { sessionId: "s-c" } as any })).externalAgent!;
    assert.ok(buildExternalAgentArgs(codexCfg, "hi", ws.dir).args.includes("s-c"));
    const claudeCfg = ws.prefabs.resolveInstance(makeNode("c", "builtin:agent-claude", { externalAgent: { model: "claude-opus-4", sessionId: "s-cl" } as any })).externalAgent!;
    const claudeBuilt = buildExternalAgentArgs(claudeCfg, "hi", ws.dir).args;
    assert.ok(claudeBuilt.includes("claude-opus-4") && claudeBuilt.includes("s-cl"));
    const piCfg = ws.prefabs.resolveInstance(makeNode("c", "builtin:agent-pi", { externalAgent: { model: "sonnet-4", sessionId: "s-pi" } as any })).externalAgent!;
    const piBuilt = buildExternalAgentArgs(piCfg, "hi", ws.dir).args;
    assert.ok(piBuilt.includes("sonnet-4") && piBuilt.includes("s-pi"));

    // 未绑定 MCP serverId 编译报错
    const badMcp = diagnoseGraphV2(
      makeTopo({ id: "g9_mcp_bad", nodes: { m: makeNode("m", "builtin:mcp-tool-node") } }),
      ws.prefabs,
      { mode: "compile" },
    );
    assert.ok(badMcp.some((d) => d.code === "E_mcp_tool_node_invalid_config" && d.severity === "error"));

    const claudeScript =
      "console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'CLAUDE_ONCE'}]}}));" +
      "console.log(JSON.stringify({type:'result',result:'CLAUDE_ONCE',session_id:'s1',usage:{input_tokens:4,output_tokens:2}}));";
    const r = await runGraph({
      ws,
      factory: new DefaultExecutorFactoryV2({
        agentDir: join(ws.dir, ".agent"),
        allowPrivateMcpNetwork: true,
        resolveMcpServers: () => [{ id: "demo", name: "Demo", transport: "http", url: mcpServer.url, enabled: true }],
      }),
      topology: makeTopo({
        id: "g9_run",
        nodes: {
          src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "ping" } }),
          cx: makeNode("cx", "builtin:agent-codex", { externalAgent: { enabled: true, protocol: "codex-jsonl", command: process.execPath, argsTemplate: ["-e", "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'CX_OK'}}))"], timeoutMs: 10_000 } }),
          cl: makeNode("cl", "builtin:agent-claude", { externalAgent: { enabled: true, protocol: "claude-stream-json", command: process.execPath, argsTemplate: ["-e", claudeScript], timeoutMs: 10_000 } }),
          pi: makeNode("pi", "builtin:agent-pi", { externalAgent: { enabled: true, protocol: "pi-json", command: process.execPath, argsTemplate: ["-e", "console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'PI_OK'}]}}))"], timeoutMs: 10_000 } }),
          mc: makeNode("mc", "builtin:mcp-tool-node", { mcpToolNode: { enabled: true, serverId: "demo", toolName: "echo", argMapping: { text: "$input" }, timeoutMs: 10_000 } }),
          o1: makeNode("o1", "builtin:sink-preview"),
          o2: makeNode("o2", "builtin:sink-preview"),
          o3: makeNode("o3", "builtin:sink-preview"),
          o4: makeNode("o4", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "src", "cx", { toPort: "task" }), e2: makeEdge("e2", "cx", "o1", { fromPort: "result" }),
          e3: makeEdge("e3", "src", "cl", { toPort: "task" }), e4: makeEdge("e4", "cl", "o2", { fromPort: "result" }),
          e5: makeEdge("e5", "src", "pi", { toPort: "task" }), e6: makeEdge("e6", "pi", "o3", { fromPort: "result" }),
          e7: makeEdge("e7", "src", "mc"), e8: makeEdge("e8", "mc", "o4", { fromPort: "out" }),
        },
      }),
    });
    assert.equal(r.report.status, "completed");
    assert.equal(r.report.outputs.o1, "CX_OK");
    assert.equal(r.report.outputs.o2, "CLAUDE_ONCE", "Claude stream-json 不得重复拼接两次");
    assert.equal(r.report.outputs.o3, "PI_OK");
    assert.equal(JSON.parse(r.report.outputs.o4 ?? "{}").echoed, "ping");
  } finally {
    await mcpServer.close();
    ws.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════════
// Group 10 · Media, Chambers & Wiring (9 prefabs)
// ═══════════════════════════════════════════════════════════════

test("G10 · Media, Chambers & Wiring（9 个预制件 + seed/fps 归一 / 视频字幕 / chamber mapMode / wiring mute & returnPolicy）", async () => {
  const ws = makeWs();
  try {
    mkdirSync(join(ws.dir, "frames"), { recursive: true });
    writeFileSync(join(ws.dir, "frames", "s1.png"), makeSolidPng(160, 90, 220, 80, 60));

    let seenSeed: number | undefined = -999;
    let seenFps: unknown;
    const mediaFactory = new DefaultExecutorFactoryV2({
      agentDir: join(ws.dir, ".agent"),
      mediaGenerator: async (inv) => {
        if (inv.kind === "image") {
          seenSeed = inv.seed;
          return { attachments: [{ id: "img1", kind: "image", uri: "frames/s1.png", mimeType: "image/png" }], content: "img" };
        }
        if (inv.kind === "video") {
          seenFps = inv.fps;
          return { attachments: [{ id: "vid1", kind: "video", uri: "v.mp4", mimeType: "video/mp4" }], content: "vid" };
        }
        return { attachments: [{ id: "aud1", kind: "audio", uri: "a.mp3", mimeType: "audio/mpeg" }], content: "aud" };
      },
    });
    const rMedia = await runGraph({
      ws,
      factory: mediaFactory,
      topology: makeTopo({
        id: "g10_media",
        nodes: {
          src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "prompt" } }),
          mi: makeNode("mi", "builtin:media-image"),
          mv: makeNode("mv", "builtin:media-video", { paramValues: { fps: "30" } }),
          ma: makeNode("ma", "builtin:media-audio"),
          al: makeNode("al", "builtin:album", { collection: { kind: "album", title: "A", items: [{ id: "i1", kind: "image", uri: "frames/s1.png", mimeType: "image/png", name: "s1.png" }] } }),
          sub: makeNode("sub", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "Real Subtitle" } }),
          vc: makeNode("vc", "builtin:media-video-compose", { videoCompose: { kenBurns: false, defaultSceneSec: 1, fps: 12, width: 160, height: 90, outputPath: "outputs/out.mp4", burnSubtitles: false } }),
          oSrt: makeNode("oSrt", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "src", "mi", { toPort: "prompt" }),
          e2: makeEdge("e2", "src", "mv", { toPort: "prompt" }),
          e3: makeEdge("e3", "src", "ma", { toPort: "text" }),
          e4: makeEdge("e4", "al", "vc", { fromPort: "items", toPort: "images" }),
          e5: makeEdge("e5", "sub", "vc", { toPort: "subtitles" }),
          e6: makeEdge("e6", "vc", "oSrt", { fromPort: "srt" }),
        },
      }),
      timeoutMs: 20_000,
    });
    assert.equal(rMedia.report.status, "completed");
    assert.equal(seenSeed, undefined, "默认 seed=-1 必须归一为 undefined");
    assert.equal(seenFps, 30, "字符串 fps 必须转为 number");
    assert.equal(existsSync(join(ws.dir, "outputs", "out.mp4")), true);
    assert.ok(rMedia.report.outputs.oSrt?.includes("Real Subtitle"));
    assert.equal(rMedia.report.outputs.oSrt?.includes("frames/s1.png"), false);

    // chamber: 空室节点编译诊断提示（warning，兼容场景配方脚手架）+ 正常内联执行 + mapMode 侧输入隔离
    const emptyChDiags = diagnoseGraphV2(
      makeTopo({ id: "g10_ch_bad", nodes: { ch: makeNode("ch", "builtin:chamber") } }),
      ws.prefabs,
      { mode: "compile" },
    );
    assert.ok(emptyChDiags.some((d) => d.code === "W_chamber_inline_graph_missing" && d.severity === "warning"));

    const { inlineGraph } = createEmptyChamber({
      id: "ch_in",
      inputs: [{ id: "in", label: "in", dataType: "text" }],
      outputs: [{ id: "out", label: "out", dataType: "text" }],
    });
    inlineGraph.nodes.inner = makeNode("inner", "builtin:script-js", {
      script: { runtime: "js", command: "", code: "return { content: 'CH:' + inputs.text.toUpperCase() };", timeoutMs: 5000 },
    });
    inlineGraph.edges.e_in = makeEdge("e_in", CHAMBER_INPUT_BUS_UID, "inner", { fromPort: "in" });
    inlineGraph.edges.e_out = makeEdge("e_out", "inner", CHAMBER_OUTPUT_BUS_UID, { toPort: "out" });
    const rCh = await runGraph({
      ws,
      factory: new DefaultExecutorFactoryV2({
        agentDir: join(ws.dir, ".agent"),
        runSubgraph: async (req) => {
          const compiled = compileChamberForExecution({
            chamberUid: req.parentNodeUid,
            inlineGraph: req.inlineGraph!,
            outerPortInputs: req.outerPortInputs ?? { in: { content: req.input } },
            prefabs: ws.prefabs,
          });
          const sub = await runGraph({ ws, topology: compiled.topology });
          const val = Object.values(sub.report.outputs)[0] ?? "";
          return { output: val, content: val, outputs: { out: val }, portOutputs: { out: { content: val, dataType: "text" } } };
        },
      }),
      topology: makeTopo({
        id: "g10_ch_ok",
        nodes: {
          src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "hi" } }),
          ch: makeNode("ch", "builtin:chamber", { subgraph: { mode: "chamber", targetGraphId: "", inputMap: {}, outputMap: {}, inlineGraph } }),
          snk: makeNode("snk", "builtin:sink-preview"),
        },
        edges: { e1: makeEdge("e1", "src", "ch", { toPort: "in" }), e2: makeEdge("e2", "ch", "snk", { fromPort: "out" }) },
      }),
    });
    assert.equal(rCh.report.status, "completed");
    assert.equal(rCh.report.outputs.snk, "CH:HI");

    // mapMode 带侧输入不破坏列表 JSON 解析
    const seenMapItems: string[] = [];
    const { inlineGraph: mapInline } = createEmptyChamber({
      id: "ch_map",
      inputs: [{ id: "list", label: "list", dataType: "json" }, { id: "style", label: "style", dataType: "text" }],
      outputs: [{ id: "out", label: "out", dataType: "text" }],
    });
    await runGraph({
      ws,
      factory: new DefaultExecutorFactoryV2({
        agentDir: join(ws.dir, ".agent"),
        runSubgraph: async (req) => {
          seenMapItems.push(req.input);
          return { output: req.input, content: req.input, outputs: { out: req.input } };
        },
      }),
      topology: makeTopo({
        id: "g10_ch_map",
        nodes: {
          sL: makeNode("sL", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: '["i1","i2"]' } }),
          sS: makeNode("sS", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "cyber" } }),
          ch: makeNode("ch", "builtin:chamber", {
            ports: { inputs: [{ id: "list", label: "list", dataType: "json" }, { id: "style", label: "style", dataType: "text" }], outputs: [{ id: "out", label: "out", dataType: "text" }] },
            subgraph: { mode: "chamber", targetGraphId: "", inputMap: {}, outputMap: {}, inlineGraph: mapInline, mapMode: { enabled: true, maxConcurrency: 2, memoizeItems: false } },
          }),
          snk: makeNode("snk", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "sL", "ch", { toPort: "list" }),
          e2: makeEdge("e2", "sS", "ch", { toPort: "style" }),
          e3: makeEdge("e3", "ch", "snk", { fromPort: "out" }),
        },
      }),
    });
    assert.deepEqual(seenMapItems.sort(), ["i1", "i2"]);

    // wiring-reroute, wiring-hub, wiring-relay-in, wiring-relay-out (含 mute 截断 + returnPolicy 保留)
    const hubW = { kind: "hub" as const, channels: [{ id: "c1", label: "C1", dataType: "text" as const }] };
    const rInW = { kind: "relay_in" as const, groupId: "g1", channels: [{ id: "c1", label: "C1", dataType: "text" as const }] };
    const rOutW = { kind: "relay_out" as const, groupId: "g1", channels: [{ id: "c1", label: "C1", dataType: "text" as const }] };
    const rW = await runGraph({
      ws,
      topology: makeTopo({
        id: "g10_wiring",
        nodes: {
          src: makeNode("src", "builtin:source-text", { source: { active: true, mode: "text", defaultContent: "WIRE_OK" } }),
          rr: makeNode("rr", "builtin:wiring-reroute"),
          rrMute: makeNode("rrMute", "builtin:wiring-reroute", {}, { execMode: "mute" }),
          hub: makeNode("hub", "builtin:wiring-hub", { wiring: hubW, ports: buildWiringPorts(hubW) }),
          rin: makeNode("rin", "builtin:wiring-relay-in", { wiring: rInW, ports: buildWiringPorts(rInW) }),
          rout: makeNode("rout", "builtin:wiring-relay-out", { wiring: rOutW, ports: buildWiringPorts(rOutW) }),
          oPass: makeNode("oPass", "builtin:sink-preview"),
          oMute: makeNode("oMute", "builtin:sink-preview"),
        },
        edges: {
          e1: makeEdge("e1", "src", "rr", { toPort: "in" }),
          e2: makeEdge("e2", "rr", "hub", { fromPort: "out", toPort: "c1" }),
          e3: makeEdge("e3", "hub", "rin", { fromPort: "c1", toPort: "c1" }),
          e4: makeEdge("e4", "rout", "oPass", { fromPort: "c1" }),
          e5: makeEdge("e5", "src", "rrMute", { toPort: "in" }),
          e6: makeEdge("e6", "rrMute", "oMute", { fromPort: "out" }),
        },
      }),
    });
    assert.equal(rW.report.status, "completed");
    assert.equal(rW.report.outputs.oPass, "WIRE_OK");
    assert.equal(rW.report.outputs.oMute, undefined, "静音态布线节点必须截断路径");

    const desugaredRet = desugarWiringTopology(
      makeTopo({
        id: "g10_w_ret",
        nodes: {
          b: makeNode("b", "builtin:script-js", { script: { runtime: "js", command: "", code: "return { content: 'x' };", timeoutMs: 5000 } }),
          gb: makeNode("gb", "builtin:loop-goback"),
          rr: makeNode("rr", "builtin:wiring-reroute"),
        },
        edges: {
          e1: makeEdge("e1", "b", "gb"),
          e2: makeEdge("e2", "gb", "rr", { kind: "return", fromPort: "return", toPort: "in", returnPolicy: { maxIterations: 7, cooldownMs: 500, resetMode: "cold" } }),
          e3: makeEdge("e3", "rr", "b", { kind: "return", fromPort: "out" }),
        },
      }),
      ws.prefabs,
    );
    const vRet = Object.values(desugaredRet.topology.edges).find((e) => e.kind === "return");
    assert.equal(vRet?.returnPolicy?.maxIterations, 7);
    assert.equal(vRet?.returnPolicy?.resetMode, "cold");
  } finally {
    ws.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════════
// 100% Builtin Prefab Coverage Gate
// ═══════════════════════════════════════════════════════════════

test("Coverage Gate · 必须 100% 覆盖 BUILTIN_PREFABS 全部 75 个内置节点预制件（零遗漏）", () => {
  const missing = BUILTIN_PREFABS.map((p) => p.id).filter((id) => !COVERED_PREFAB_IDS.has(id));
  assert.deepEqual(missing, [], `以下内置预制件未被分组功能测试覆盖：${missing.join(", ")}`);
  assert.equal(COVERED_PREFAB_IDS.size, BUILTIN_PREFABS.length);
});
