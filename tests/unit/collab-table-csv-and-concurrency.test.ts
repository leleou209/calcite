/**
 * CollabTableStore 中文 CSV 无损导入导出 + RFC-4180 多行单元格 + 并发写串行化回归测试（P0-3）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CollabTableStore,
  generateUniqueColumnId,
  parseCsvRecords,
} from "../../apps/daemon/src/collab-table-store.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("generateUniqueColumnId: 纯中文/重复/原型污染表头生成唯一确定性列 ID", () => {
  const used = new Set<string>();
  const headers = [
    "事项 / 资产名称",
    "状态",
    "状态",
    "负责人 / Agent",
    "关联产物 / 路径",
    "协同批注",
    "__proto__",
    "constructor",
    "prototype",
    "状态",
  ];
  const ids = headers.map((h, i) => generateUniqueColumnId(h, i, used));

  assert.equal(new Set(ids).size, headers.length, `列 ID 不得碰撞：${JSON.stringify(ids)}`);
  for (const id of ids) {
    assert.ok(id.length > 0);
    assert.notEqual(id, "__proto__");
    assert.notEqual(id, "constructor");
    assert.notEqual(id, "prototype");
  }
  assert.equal(ids[0], "col_1");
  assert.equal(ids[1], "col_2");
  assert.equal(ids[2], "col_3");
  assert.equal(ids[3], "agent");
});

test("CollabTableStore: 5 列中文表 CSV 导出再导入全列 ID 唯一且单元格零丢失", () => {
  const ws = makeTempDir("calcite-collab-zh-csv-");
  try {
    const store = new CollabTableStore(() => ws);
    // 触发默认 5 列中文协同表并新增一行数据
    store.list();
    store.upsertRow({
      tableId: "project-collab-board",
      rowId: "row_custom_2",
      cells: {
        title: "核验后端 P0 安全与并发修复",
        status: "已完成",
        owner: "小P · 后端",
        artifact: "apps/daemon/src/collab-table-store.ts",
        notes: "包含逗号, 引号\"测试\" 与中文标点：全部无损保留",
      },
      updatedBy: "agent-p",
    });

    const exported = store.exportText("project-collab-board", "csv");
    assert.equal(exported.format, "csv");

    const imported = store.importText({
      name: "中文回导验收表",
      format: "csv",
      content: exported.content,
    });

    assert.equal(imported.columns.length, 5);
    const colIds = imported.columns.map((c) => c.id);
    assert.equal(new Set(colIds).size, 5, `5 列中文表头导出再导入后列 ID 必须全部唯一：${JSON.stringify(colIds)}`);
    assert.deepEqual(
      imported.columns.map((c) => c.name),
      ["事项 / 资产名称", "状态", "负责人 / Agent", "关联产物 / 路径", "协同批注"],
    );

    assert.equal(imported.rows.length, 2);
    const row1Vals = imported.columns.map((c) => imported.rows[0]!.cells[c.id]);
    assert.deepEqual(row1Vals, [
      "初始化工作区与核心任务拆解",
      "进行中",
      "主控 Agent",
      "@workspace",
      "可直接在此行补充需求或验收结论，人类与监督 Agent 共享可见。",
    ]);

    const row2Vals = imported.columns.map((c) => imported.rows[1]!.cells[c.id]);
    assert.deepEqual(row2Vals, [
      "核验后端 P0 安全与并发修复",
      "已完成",
      "小P · 后端",
      "apps/daemon/src/collab-table-store.ts",
      "包含逗号, 引号\"测试\" 与中文标点：全部无损保留",
    ]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("parseCsvRecords 与 importText/exportText: RFC-4180 多行带引号单元格、转义双引号与 UTF-8 BOM 无损往返", () => {
  const ws = makeTempDir("calcite-collab-rfc4180-");
  try {
    const rawCsv = [
      '\uFEFF"标题","详细描述","状态","备注"',
      '"任务 A","第一行内容\n第二行含逗号,与""双引号""\r\n第三行结尾","进行中","正常"',
      '"任务 B","单行,带逗号","已完成","末尾""引文"""',
    ].join("\r\n");

    const parsed = parseCsvRecords(rawCsv);
    assert.equal(parsed.length, 3);
    assert.deepEqual(parsed[0], ["标题", "详细描述", "状态", "备注"]);
    assert.equal(parsed[1]![0], "任务 A");
    assert.equal(parsed[1]![1], '第一行内容\n第二行含逗号,与"双引号"\r\n第三行结尾');
    assert.equal(parsed[1]![2], "进行中");
    assert.equal(parsed[1]![3], "正常");
    assert.equal(parsed[2]![1], "单行,带逗号");
    assert.equal(parsed[2]![3], '末尾"引文"');

    const store = new CollabTableStore(() => ws);
    const doc = store.importText({
      name: "多行表格",
      format: "csv",
      content: rawCsv,
    });
    assert.equal(doc.columns.length, 4);
    assert.equal(new Set(doc.columns.map((c) => c.id)).size, 4);
    assert.equal(doc.rows.length, 2);

    const descColId = doc.columns[1]!.id;
    assert.equal(doc.rows[0]!.cells[descColId], '第一行内容\n第二行含逗号,与"双引号"\r\n第三行结尾');

    // 再导出再导入，确认多行单元格二次往返仍完整一致
    const exported = store.exportText(doc.id, "csv");
    const roundTripped = store.importText({
      name: "二次往返多行表格",
      format: "csv",
      content: exported.content,
    });
    assert.equal(roundTripped.rows.length, 2);
    assert.equal(
      roundTripped.rows[0]!.cells[roundTripped.columns[1]!.id],
      '第一行内容\n第二行含逗号,与"双引号"\r\n第三行结尾',
    );
    assert.equal(
      roundTripped.rows[1]!.cells[roundTripped.columns[3]!.id],
      '末尾"引文"',
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("CollabTableStore: 并发 upsertRowSerialized / addColumnSerialized 跨实例串行化零丢写，且异常不毒化锁队列", async () => {
  const ws = makeTempDir("calcite-collab-concurrency-");
  try {
    const storeA = new CollabTableStore(() => ws);
    const storeB = new CollabTableStore(() => ws);
    const created = await storeA.createSerialized({
      id: "concurrent-board",
      name: "并发协同表",
    });

    const totalWrites = 24;
    const ops: Array<Promise<unknown>> = [];
    for (let i = 0; i < totalWrites; i++) {
      const targetStore = i % 2 === 0 ? storeA : storeB;
      ops.push(
        targetStore.upsertRowSerialized({
          tableId: created.id,
          rowId: `row_${i}`,
          cells: {
            title: `并发任务 ${i}`,
            status: i % 3 === 0 ? "已完成" : "进行中",
            owner: i % 2 === 0 ? "storeA" : "storeB",
          },
          updatedBy: i % 2 === 0 ? "agent-a" : "agent-b",
        }),
      );
    }
    // 并发混入 4 个中文列新增（验证 addColumnSerialized 与 upsertRowSerialized 共享同一表写锁）
    ops.push(
      storeA.addColumnSerialized(created.id, { name: "优先级" }),
      storeB.addColumnSerialized(created.id, { name: "优先级" }),
      storeA.addColumnSerialized(created.id, { name: "风险等级" }),
      storeB.addColumnSerialized(created.id, { name: "截止日期" }),
    );
    // 并发混入一个会抛错的锁任务，验证错误不会毒化后续排队的写任务
    const failingTask = storeA
      .withTableLock(created.id, async () => {
        await new Promise((r) => setTimeout(r, 5));
        throw new Error("simulated-lock-failure");
      })
      .catch((err) => err);

    const results = await Promise.all([...ops, failingTask]);
    const caughtErr = results[results.length - 1] as Error;
    assert.ok(caughtErr instanceof Error && caughtErr.message === "simulated-lock-failure");

    // 锁队列释放后仍可继续安全写入
    await storeB.upsertRowSerialized({
      tableId: created.id,
      rowId: "row_after_error",
      cells: { title: "错误后仍可写入", status: "已完成" },
    });

    const finalDoc = storeA.get(created.id);
    assert.equal(finalDoc.rows.length, totalWrites + 1, "并发写入不得丢失任何一行");
    for (let i = 0; i < totalWrites; i++) {
      const row = finalDoc.rows.find((r) => r.id === `row_${i}`);
      assert.ok(row, `缺失并发写入行 row_${i}`);
      assert.equal(row.cells.title, `并发任务 ${i}`);
    }
    assert.ok(finalDoc.rows.some((r) => r.id === "row_after_error"));
    assert.equal(finalDoc.columns.length, 4 + 4);
    assert.equal(
      new Set(finalDoc.columns.map((c) => c.id)).size,
      finalDoc.columns.length,
      "并发新增中文列后列 ID 必须全部唯一",
    );

    // 磁盘 JSON 文件必须完整可解析
    const rawDisk = readFileSync(join(ws, ".calcite", "tables", `${created.id}.json`), "utf8");
    const parsedDisk = JSON.parse(rawDisk) as { rows: unknown[]; columns: unknown[] };
    assert.equal(parsedDisk.rows.length, totalWrites + 1);
    assert.equal(parsedDisk.columns.length, 8);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Cycle 2 CollabTableStore: create() 清洗禁用/重复列 ID、单列引号空行不丢失、非创建操作拒绝空清洗表 ID", async () => {
  const ws = makeTempDir("calcite-collab-c2-");
  try {
    const store = new CollabTableStore(() => ws);

    // 1. create() 清洗 __proto__ / constructor / prototype 及重复列 ID
    const created = store.create({
      id: "sanitized-cols",
      name: "列清洗验收表",
      columns: [
        { id: "__proto__", name: "危险列1", type: "text" },
        { id: "constructor", name: "危险列2", type: "text" },
        { id: "prototype", name: "危险列3", type: "text" },
        { id: "status", name: "状态 A", type: "status" },
        { id: "status", name: "状态 B", type: "status" },
      ],
    });
    const ids = created.columns.map((c) => c.id);
    assert.equal(new Set(ids).size, 5, `列 ID 必须去重唯一：${JSON.stringify(ids)}`);
    for (const id of ids) {
      assert.notEqual(id, "__proto__");
      assert.notEqual(id, "constructor");
      assert.notEqual(id, "prototype");
    }
    assert.equal(ids[3], "status");
    assert.equal(ids[4], "status_2");

    // 2. 单列带引号空行 `header\n""\nval` 绝不可被误当作纯空白行丢弃
    const singleColCsv = 'header\n""\nval';
    const parsed = parseCsvRecords(singleColCsv);
    assert.deepEqual(parsed, [["header"], [""], ["val"]]);

    const imported = store.importText({
      name: "单列空值表",
      format: "csv",
      content: singleColCsv,
    });
    assert.equal(imported.columns.length, 1);
    assert.equal(imported.rows.length, 2, "带引号的单列空值行必须完整保留");
    const colId = imported.columns[0]!.id;
    assert.equal(imported.rows[0]!.cells[colId], "");
    assert.equal(imported.rows[1]!.cells[colId], "val");

    // 纯未加引号的空行仍正常忽略
    assert.deepEqual(parseCsvRecords("header\n\nval\n"), [["header"], ["val"]]);

    // 3. 非创建操作（get / upsertRow / deleteRow / addColumn / deleteTable）拒绝清洗为空的非法表 ID
    for (const badId of ["", "   ", "!!!", "../.."]) {
      assert.throws(() => store.get(badId), /Invalid collaborative table ID/);
      assert.throws(
        () => store.upsertRow({ tableId: badId, cells: { title: "x" } }),
        /Invalid collaborative table ID/,
      );
      assert.throws(() => store.deleteRow(badId, "row_1"), /Invalid collaborative table ID/);
      assert.throws(() => store.addColumn(badId, { name: "Col" }), /Invalid collaborative table ID/);
      assert.throws(() => store.deleteTable(badId), /Invalid collaborative table ID/);
      await assert.rejects(
        () => store.upsertRowSerialized({ tableId: badId, cells: { title: "x" } }),
        /Invalid collaborative table ID/,
      );
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
