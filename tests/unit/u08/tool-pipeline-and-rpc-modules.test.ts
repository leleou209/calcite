/**
 * Wave 4 · Track 4B 验收测试：
 * - [AG-07] ToolProvider[] 统一管线：只读剥离 + 双通道 humanNote 零泄露 + 稳定 ID 去重；
 * - [Bus 2] RPC_V2_METHODS 由 RPC_DOMAIN_MODULES 自动派生、零重复、与路由器实际注册集合 100% 对齐；
 * - [AG-06] pi-executor-v2.ts / methods-v2.ts 及全部拆分模块单文件行数 ≤ 1,200。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  WRITE_TOOL_NAMES,
  assembleToolsFromProviders,
  stripHumanNoteFromToolDescription,
  stripWriteToolsForReadonly,
  type ToolProvider,
} from "../../../packages/node-agent/src/tools-pipeline/index.ts";
import { WRITE_TOOLS } from "../../../packages/node-agent/src/pi-executor-v2.ts";
import {
  RPC_DOMAIN_MODULES,
  RPC_V2_METHODS,
  createRpcRouterV2,
  deriveRpcMethods,
  type RpcDomainModule,
} from "../../../packages/rpc/src/methods-v2.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

function makeTool(name: string, description: string): any {
  return {
    name,
    label: name,
    description,
    parameters: { type: "object", properties: {} },
    async execute() {
      return { content: [{ type: "text" as const, text: "ok" }], details: {} };
    },
  };
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...listFilesRecursive(full));
    else if (st.isFile() && entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

function countLines(filePath: string): number {
  return readFileSync(filePath, "utf8").split(/\r?\n/).length;
}

test("[AG-07] WRITE_TOOLS aliases single authoritative WRITE_TOOL_NAMES", () => {
  assert.equal(WRITE_TOOLS, WRITE_TOOL_NAMES);
  for (const name of ["write", "edit", "bash", "powershell", "blackboard_write", "browser_click", "desktop_click"]) {
    assert.ok(WRITE_TOOL_NAMES.has(name), `WRITE_TOOL_NAMES 必须包含 ${name}`);
  }
});

test("[AG-07] assembleToolsFromProviders strips write tools in readonly mode and strips humanNote from all LLM descriptions", async () => {
  const secretHumanNote = "仅人类可见备注：请勿在周五发布到生产环境！";
  const overrideHumanNote = "内部审批人：张工（0 Token 不进模型）";
  const inlineMarkerNote = "这是内联标记里的人类备注";

  const providers: ToolProvider[] = [
    {
      id: "builtin-test",
      source: "builtin",
      provide: () => [
        {
          id: "builtin:read",
          name: "read",
          source: "builtin",
          readOnly: true,
          humanNote: secretHumanNote,
          tool: makeTool(
            "read",
            `Read file contents. ${secretHumanNote}\n人类备注：绝对不能发给模型\n[humanNote: ${inlineMarkerNote}]`,
          ),
        },
        {
          id: "builtin:write",
          name: "write",
          source: "builtin",
          readOnly: false,
          tool: makeTool("write", "Write a file."),
        },
        {
          id: "builtin:bash",
          name: "bash",
          source: "builtin",
          readOnly: false,
          tool: makeTool("bash", "Execute shell command."),
        },
      ],
    },
    {
      id: "mcp-test",
      source: "mcp",
      provide: () => [
        {
          id: "mcp__docs__search",
          name: "mcp__docs__search",
          source: "mcp",
          readOnly: true,
          tool: makeTool(
            "mcp__docs__search",
            `Search docs cleanly. ${overrideHumanNote}\nhumanNote: leaked line`,
          ),
        },
        {
          id: "mcp__docs__delete",
          name: "mcp__docs__delete",
          source: "mcp",
          readOnly: false,
          tool: makeTool("mcp__docs__delete", "Delete a doc."),
        },
        // 故意制造重复 id，验证稳定 ID 去重。
        {
          id: "mcp__docs__search",
          name: "mcp__docs__search",
          source: "mcp",
          readOnly: true,
          tool: makeTool("mcp__docs__search", "DUPLICATE SHOULD BE DROPPED"),
        },
        // 故意制造不同 id 但同名 tool.name，验证防冲突。
        {
          id: "mcp__alt__read",
          name: "read",
          source: "mcp",
          readOnly: true,
          tool: makeTool("read", "COLLIDING NAME SHOULD BE DROPPED"),
        },
      ],
    },
  ];

  const assembled = await assembleToolsFromProviders(providers, {
    toolMode: "readonly",
    readOnly: true,
    isGovernance: false,
    globalToolOverrides: {
      mcp__docs__search: {
        humanNote: overrideHumanNote,
        aiPrompt: `Search docs cleanly. ${overrideHumanNote}`,
      },
    },
  });

  // 只读模式必须剥离全部写工具与 readOnly=false 的自定义工具。
  assert.deepEqual(assembled.toolNames.sort(), ["mcp__docs__search", "read"]);
  assert.equal(assembled.droppedDuplicates.length, 2);
  assert.deepEqual(
    assembled.droppedDuplicates.map((d) => d.reason).sort(),
    ["duplicate_id", "duplicate_name"],
  );

  // 任何 LLM 可见 tool.description 都绝不得泄露 humanNote 或标记段。
  for (const tool of assembled.tools) {
    assert.ok(!tool.description.includes(secretHumanNote), `${tool.name} 泄露了 descriptor.humanNote`);
    assert.ok(!tool.description.includes(overrideHumanNote), `${tool.name} 泄露了 override.humanNote`);
    assert.ok(!tool.description.includes(inlineMarkerNote), `${tool.name} 泄露了 [humanNote: ...]`);
    assert.ok(!tool.description.includes("人类备注"), `${tool.name} 泄露了 人类备注`);
    assert.ok(!/humanNote\s*:/i.test(tool.description), `${tool.name} 泄露了 humanNote: 标记`);
    assert.ok(!tool.description.includes("DUPLICATE SHOULD BE DROPPED"));
    assert.ok(!tool.description.includes("COLLIDING NAME SHOULD BE DROPPED"));
  }

  // 直接验证 stripHumanNoteFromToolDescription 与 stripWriteToolsForReadonly 纯函数行为。
  assert.equal(
    stripHumanNoteFromToolDescription("Safe prompt. SECRET\n人类注释：隐藏", "SECRET"),
    "Safe prompt.",
  );
  assert.deepEqual(
    stripWriteToolsForReadonly(
      [
        { name: "read", readOnly: true },
        { name: "write", readOnly: false },
        { name: "custom_mut", readOnly: false },
        { name: "custom_ro", readOnly: true },
      ],
      true,
    ).map((t) => t.name),
    ["read", "custom_ro"],
  );
});

test("[AG-07] governance mode keeps governance tools while still stripping WRITE_TOOL_NAMES", async () => {
  const assembled = await assembleToolsFromProviders(
    [
      {
        id: "gov",
        source: "governance",
        provide: () => [
          {
            id: "governance:gov_submit_plan",
            name: "gov_submit_plan",
            source: "governance",
            tool: makeTool("gov_submit_plan", "Submit governance plan."),
          },
          {
            id: "governance:write",
            name: "write",
            source: "governance",
            tool: makeTool("write", "Should still be stripped."),
          },
        ],
      },
    ],
    {
      toolMode: "readwrite",
      readOnly: true,
      isGovernance: true,
    },
  );
  assert.deepEqual(assembled.toolNames, ["gov_submit_plan"]);
});

test("[Bus 2] RPC_V2_METHODS matches union of all RpcDomainModule definitions with zero duplicates", () => {
  const union = new Set<string>();
  const duplicates: string[] = [];
  for (const mod of RPC_DOMAIN_MODULES) {
    for (const name of Object.keys(mod.methods)) {
      if (union.has(name)) duplicates.push(name);
      union.add(name);
    }
  }
  assert.deepEqual(duplicates, [], `发现重复 RPC 方法：${duplicates.join(", ")}`);
  assert.deepEqual(RPC_V2_METHODS, [...union].sort());
  assert.equal(RPC_V2_METHODS.length, 253);

  // deriveRpcMethods 遇到重复方法必须显式抛错（fail-loud）。
  const conflicting: RpcDomainModule[] = [
    { domain: "a", methods: { "dup.call": { handler: () => 1 } } },
    { domain: "b", methods: { "dup.call": { handler: () => 2 } } },
  ];
  assert.throws(() => deriveRpcMethods(conflicting), /重复声明.*dup\.call/);

  // 完整依赖下 router.listMethods() 必须与 RPC_V2_METHODS 100% 相等。
  const modelStub = {
    listProviders: () => [],
    listModels: () => [],
    setProviderKey: () => ({}),
    removeProviderKey: () => ({}),
    upsertCustomProvider: () => ({}),
    deleteCustomProvider: () => ({}),
    testConnection: () => ({}),
    setDefaults: () => ({}),
  };
  const router = createRpcRouterV2({
    workspaceDir: "/tmp/ws",
    model: modelStub as never,
    systemGc: () => ({}),
  });
  assert.deepEqual(router.listMethods(), RPC_V2_METHODS);
});

test("[AG-06] pi-executor-v2.ts, methods-v2.ts, and all split module files are <= 1,200 lines", () => {
  const targets = [
    join(REPO_ROOT, "packages/node-agent/src/pi-executor-v2.ts"),
    join(REPO_ROOT, "packages/rpc/src/methods-v2.ts"),
    ...listFilesRecursive(join(REPO_ROOT, "packages/node-agent/src/tools-pipeline")),
    ...listFilesRecursive(join(REPO_ROOT, "packages/node-agent/src/core")),
    ...listFilesRecursive(join(REPO_ROOT, "packages/rpc/src/modules")),
  ];

  assert.ok(targets.length >= 18, `期望至少 18 个拆分文件，实际 ${targets.length}`);
  const oversized: Array<{ file: string; lines: number }> = [];
  for (const file of targets) {
    const lines = countLines(file);
    if (lines > 1200) {
      oversized.push({ file: file.replace(REPO_ROOT, ""), lines });
    }
  }
  assert.deepEqual(oversized, [], `以下文件超过 1,200 行上限：${JSON.stringify(oversized)}`);
});
