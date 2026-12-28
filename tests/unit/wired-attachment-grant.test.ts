/**
 * 连线传入附件（mount://）最小权限单文件只读能力测试：
 * - 拖入画布并连线的外部挂载文件，无需勾选整个外部目录 mountGrants，即可被下游节点读取与多模态注入；
 * - 严守最小权限：同目录兄弟文件、父目录列表、写操作、agentDir、.git/.calcite 仍严格拦截。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CompiledNodePlan, ExecutorCreateContextV2 } from "@calcite/contract";
import {
  PathSandbox,
  PiNodeExecutorV2,
  SandboxAccessError,
  ScriptNodeExecutor,
  collectWiredAttachmentReadPaths,
  createConfinedPiTools,
  type PiSessionLike,
} from "@calcite/node-agent";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeWorkerPlan(): CompiledNodePlan {
  return {
    uid: "w-wired",
    primitive: "worker",
    execMode: "active",
    config: {
      label: "看图节点",
      persona: "分析连线附件",
      toolMode: "readwrite",
      tools: ["read", "write", "ls"],
      references: [],
      outputContract: { mode: "text" },
      joinPolicy: "AND",
      retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
      blackboardReads: [],
      blackboardWrites: [],
      workspaceIsolation: "shared",
      snapshotBeforeRun: false,
      mountGrants: [],
    },
    configHash: "h-wired",
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
  };
}

function makeJsScriptPlan(code: string): CompiledNodePlan {
  return {
    uid: "s-wired",
    primitive: "script",
    execMode: "active",
    config: {
      label: "脚本读附件",
      persona: "",
      toolMode: "readwrite",
      tools: [],
      references: [],
      outputContract: { mode: "text" },
      joinPolicy: "AND",
      retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
      blackboardReads: [],
      blackboardWrites: [],
      workspaceIsolation: "shared",
      snapshotBeforeRun: false,
      mountGrants: [],
      script: { runtime: "js", command: "", code },
    },
    configHash: "h-script-wired",
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
  };
}

test("PathSandbox allowedReadFiles 仅放行精确单文件只读，严禁兄弟文件/父目录/写操作/受保护目录", () => {
  const ws = tmp("calcite-wired-ws-");
  const extDir = tmp("calcite-wired-ext-");
  const fakeAgent = tmp("calcite-wired-agent-");
  try {
    const wiredFile = join(extDir, "shot.png");
    const siblingFile = join(extDir, "secret.png");
    const gitDir = join(extDir, ".git");
    const gitConfig = join(gitDir, "config");
    const agentAuth = join(fakeAgent, "auth.json");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(wiredFile, Buffer.from(PNG_BASE64, "base64"));
    writeFileSync(siblingFile, Buffer.from(PNG_BASE64, "base64"));
    writeFileSync(gitConfig, "[core]\n", "utf8");
    writeFileSync(agentAuth, '{"token":"x"}', "utf8");

    const sandbox = new PathSandbox({
      cwd: ws,
      mounts: [],
      agentDir: fakeAgent,
      allowWrite: true,
      // 故意混入目录、.git 文件、agentDir 文件，验证全部被拒绝
      allowedReadFiles: [wiredFile, extDir, gitConfig, agentAuth],
    });

    // 1. 精确命中的连线文件可读
    const safeWired = sandbox.assertPath(wiredFile, "read");
    assert.ok(safeWired.toLowerCase().endsWith("shot.png"));

    // 2. 连线文件禁止写入
    assert.throws(
      () => sandbox.assertPath(wiredFile, "write"),
      (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_READONLY_MOUNT",
    );

    // 3. 同目录兄弟文件仍被拦截
    assert.throws(
      () => sandbox.assertPath(siblingFile, "read"),
      (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_OUTSIDE_ROOT",
    );

    // 4. 父目录仍被拦截（即便传入 allowedReadFiles 也会被过滤）
    assert.throws(
      () => sandbox.assertPath(extDir, "read"),
      (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_OUTSIDE_ROOT",
    );

    // 5. .git 与 agentDir 即使出现在 allowedReadFiles 也仍被彻底封杀
    assert.throws(
      () => sandbox.assertPath(gitConfig, "read"),
      (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_OUTSIDE_ROOT",
    );
    assert.throws(
      () => sandbox.assertPath(agentAuth, "read"),
      (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_BLOCKED_ROOT",
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
    rmSync(fakeAgent, { recursive: true, force: true });
  }
});

test("createConfinedPiTools 支持 mount:// 读取连线授权文件，同时拦截兄弟文件/写操作/列目录", async () => {
  const ws = tmp("calcite-wired-tools-ws-");
  const extDir = tmp("calcite-wired-tools-ext-");
  try {
    const wiredTxt = join(extDir, "note.txt");
    const siblingTxt = join(extDir, "other.txt");
    writeFileSync(wiredTxt, "hello wired attachment", "utf8");
    writeFileSync(siblingTxt, "top secret", "utf8");

    const resolveMountUri = (uri: string): string | undefined => {
      if (!uri.startsWith("mount://screenshots/")) return undefined;
      const rel = uri.slice("mount://screenshots/".length);
      return rel ? join(extDir, rel) : extDir;
    };

    const sandbox = new PathSandbox({
      cwd: ws,
      mounts: [],
      allowWrite: true,
      allowedReadFiles: [wiredTxt],
    });
    const tools = createConfinedPiTools(ws, ["read", "write", "ls"], sandbox, { resolveMountUri });
    const readTool = tools.find((t) => t.name === "read")!;
    const writeTool = tools.find((t) => t.name === "write")!;
    const lsTool = tools.find((t) => t.name === "ls")!;

    // 1. mount:// 读取连线单文件成功
    const readRes = await readTool.execute(
      "call-1",
      { path: "mount://screenshots/note.txt" },
      undefined,
      undefined,
      { cwd: ws } as never,
    );
    const readText = readRes.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n");
    assert.match(readText, /hello wired attachment/);

    // 2. mount:// 读取同目录兄弟文件失败
    await assert.rejects(
      () =>
        readTool.execute(
          "call-2",
          { path: "mount://screenshots/other.txt" },
          undefined,
          undefined,
          { cwd: ws } as never,
        ),
      (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_OUTSIDE_ROOT",
    );

    // 3. mount:// 写入连线单文件失败
    await assert.rejects(
      () =>
        writeTool.execute(
          "call-3",
          { path: "mount://screenshots/note.txt", content: "mutated" },
          undefined,
          undefined,
          { cwd: ws } as never,
        ),
      (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_READONLY_MOUNT",
    );

    // 4. mount:// 列目录失败
    await assert.rejects(
      () =>
        lsTool.execute(
          "call-4",
          { path: "mount://screenshots/" },
          undefined,
          undefined,
          { cwd: ws } as never,
        ),
      (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_OUTSIDE_ROOT",
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  }
});

test("PiNodeExecutorV2 在未勾选 mountGrants 时可直接注入连线 mount:// 图片附件", async () => {
  const ws = tmp("calcite-wired-pi-ws-");
  const extDir = tmp("calcite-wired-pi-ext-");
  try {
    const picPath = join(extDir, "屏幕截图 2026-12-08.png");
    writeFileSync(picPath, Buffer.from(PNG_BASE64, "base64"));

    const calls: Array<{ text: string; options?: unknown }> = [];
    const fakeSession: PiSessionLike = {
      subscribe: () => () => undefined,
      prompt: async (text, options) => {
        calls.push({ text, options });
      },
      sendUserMessage: async (text, options) => {
        calls.push({ text, options });
      },
      abort: async () => undefined,
      dispose: () => undefined,
      getLastAssistantText: () => "已识别连线截图",
      getSessionStats: () => ({
        tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
        cost: 0,
      }),
    };

    const plan = makeWorkerPlan();
    const ctx: ExecutorCreateContextV2 = {
      workspaceDir: ws,
      graphId: "g1",
      runId: "r1",
      branchId: "main",
    };

    const executor = new PiNodeExecutorV2({
      node: plan,
      ctx,
      sessionFactory: async () => fakeSession,
      resolveMountUri: (uri) =>
        uri === "mount://screenshots/屏幕截图 2026-12-08.png" ? picPath : undefined,
      resolveMountGrants: () => [],
    });

    const result = await executor.execute({
      node: plan,
      input: "这张图是什么",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
      attachments: [
        {
          id: "att-1",
          kind: "image",
          mimeType: "image/png",
          uri: "mount://screenshots/屏幕截图 2026-12-08.png",
          name: "屏幕截图 2026-12-08.png",
        },
      ],
    });

    assert.equal(result.error, undefined);
    assert.equal(result.content, "已识别连线截图");
    assert.equal(calls.length, 1);
    const images = (calls[0]!.options as { images?: Array<{ data: string; mimeType: string }> } | undefined)?.images;
    assert.ok(Array.isArray(images) && images.length === 1);
    assert.equal(images[0]!.data, PNG_BASE64);
    assert.equal(images[0]!.mimeType, "image/png");
    executor.dispose();
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  }
});

test("collectWiredAttachmentReadPaths 收集 attachments / bundleItems / portInputs 中的 mount:// URI", () => {
  const paths = collectWiredAttachmentReadPaths(
    {
      attachments: [{ uri: "mount://m/a.png" }, { uri: "local/b.png" }],
      bundleItems: [{ attachments: [{ uri: "mount://m/c.pdf" }] }],
      portInputs: {
        in: [
          {
            attachments: [{ uri: "mount://m/d.txt" }],
            bundleItems: [{ attachments: [{ uri: "mount://m/a.png" }] }],
          },
        ],
      },
    },
    (uri) => `/resolved/${uri.slice("mount://".length)}`,
  );
  assert.deepEqual(paths, ["/resolved/m/a.png", "/resolved/m/c.pdf", "/resolved/m/d.txt"]);
});

test("ScriptNodeExecutor 内联 JS 可只读访问连线 mount:// 附件，同时拦截同目录兄弟文件与写操作", async () => {
  const ws = tmp("calcite-wired-js-ws-");
  const extDir = tmp("calcite-wired-js-ext-");
  try {
    const wiredTxt = join(extDir, "data.txt");
    const siblingTxt = join(extDir, "secret.txt");
    writeFileSync(wiredTxt, "wired-js-content", "utf8");
    writeFileSync(siblingTxt, "nope", "utf8");

    const code = `
      const ok = ctx.readFile("mount://shots/data.txt");
      let siblingBlocked = false;
      try { ctx.readFile("mount://shots/secret.txt"); } catch (e) { siblingBlocked = true; }
      let writeBlocked = false;
      try { ctx.writeFile("mount://shots/data.txt", "evil"); } catch (e) { writeBlocked = true; }
      return JSON.stringify({ ok, siblingBlocked, writeBlocked });
    `;
    const plan = makeJsScriptPlan(code);
    const executor = new ScriptNodeExecutor(plan, {
      runId: "r-js",
      branchId: "main",
      resolveMountUri: (uri) => {
        if (!uri.startsWith("mount://shots/")) return undefined;
        return join(extDir, uri.slice("mount://shots/".length));
      },
      resolveMountGrants: () => [],
    });

    const res = await executor.execute({
      node: plan,
      input: "",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
      attachments: [
        {
          id: "a1",
          kind: "file",
          mimeType: "text/plain",
          uri: "mount://shots/data.txt",
          name: "data.txt",
        },
      ],
    });
    assert.equal(res.error, undefined);
    const parsed = JSON.parse(res.content);
    assert.deepEqual(parsed, {
      ok: "wired-js-content",
      siblingBlocked: true,
      writeBlocked: true,
    });
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  }
});
