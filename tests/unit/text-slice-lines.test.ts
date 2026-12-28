/**
 * 行数语义回归（M1 默认环境 B 场景）：
 * `docs/WAVE_STANDARD.md` 27782 字节、`wc -l`=98、末尾 0a，工具必须报 98 行，
 * 越界提示必须是「共 98 行」，不能让末尾换行虚增成 99 行。
 *
 * 锁死：
 * - 带/不带末尾换行行数一致，最后一行不丢；
 * - LF 与 CRLF 一致；
 * - 空文件 0 行；仅一个换行 1 行；`\n\n` 2 行；
 * - 越界读取提示真实总行数；
 * - read_workspace_file 的真实读取路径共用同一语义；
 * - 按需清单（formatOnDemandManifest）的行数展示同口径。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { countTextLines, createWorkspaceFileReaders, sliceTextLines, splitTextLines } from "@calcite/daemon";
import { countTextLines as countGraphTextLines, formatOnDemandManifest } from "@calcite/graph";

test("splitTextLines/countTextLines：末尾分隔符不额外算一行，LF/CRLF 一致", () => {
  assert.deepEqual(splitTextLines("a\nb\n"), ["a", "b"]);
  assert.deepEqual(splitTextLines("a\nb"), ["a", "b"]);
  assert.deepEqual(splitTextLines("a\r\nb\r\n"), ["a", "b"]);
  assert.deepEqual(splitTextLines("a\r\nb"), ["a", "b"]);
  assert.deepEqual(splitTextLines("a\n\n"), ["a", ""], "末尾两个换行 = 最后一行空行，不能多出第三行");
  assert.deepEqual(splitTextLines("\n"), [""]);
  assert.deepEqual(splitTextLines("\r\n"), [""]);
  assert.deepEqual(splitTextLines(""), []);

  assert.equal(countTextLines("a\nb\n"), 2);
  assert.equal(countTextLines("a\nb"), 2);
  assert.equal(countTextLines("a\r\nb\r\n"), 2);
  assert.equal(countTextLines("a\r\nb"), 2);
  assert.equal(countTextLines("a\n\n"), 2);
  assert.equal(countTextLines(""), 0);
  assert.equal(countTextLines("\n"), 1);
  assert.equal(countTextLines("\r\n"), 1);
  assert.equal(countTextLines("\n\n"), 2);
});

test("sliceTextLines：无末尾换行不丢最后一行；带末尾换行行号范围 1..N", () => {
  const noTrailing = sliceTextLines("L1\nL2\nL3", 2, 3);
  assert.deepEqual(
    { total: noTrailing.totalLines, start: noTrailing.startLine, end: noTrailing.endLine, content: noTrailing.content },
    { total: 3, start: 2, end: 3, content: "L2\nL3" },
  );

  const trailing = sliceTextLines("L1\nL2\nL3\n");
  assert.equal(trailing.totalLines, 3);
  assert.equal(trailing.startLine, 1);
  assert.equal(trailing.endLine, 3);
  assert.equal(trailing.content, "L1\nL2\nL3");

  const crlf = sliceTextLines("L1\r\nL2\r\nL3\r\n", 2, 3);
  assert.equal(crlf.totalLines, 3);
  assert.equal(crlf.endLine, 3);
  assert.equal(crlf.content, "L2\nL3");

  const onlyNewline = sliceTextLines("\n");
  assert.equal(onlyNewline.totalLines, 1);
  assert.equal(onlyNewline.startLine, 1);
  assert.equal(onlyNewline.endLine, 1);
  assert.equal(onlyNewline.content, "");

  const empty = sliceTextLines("");
  assert.equal(empty.totalLines, 0);
  assert.equal(empty.content, "");
});

test("sliceTextLines：越界读取提示真实总行数（末尾换行不虚增）", () => {
  const text = Array.from({ length: 98 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const beyondStart = sliceTextLines(text, 99);
  assert.equal(beyondStart.outOfRange, true);
  assert.equal(beyondStart.totalLines, 98);
  assert.match(beyondStart.hint ?? "", /文件共 98 行/);
  assert.equal(beyondStart.content, "");

  const beyondEnd = sliceTextLines(text, 98, 120);
  assert.equal(beyondEnd.outOfRange, true);
  assert.equal(beyondEnd.totalLines, 98);
  assert.equal(beyondEnd.endLine, 98);
  assert.match(beyondEnd.hint ?? "", /文件末行 98/);
  assert.equal(beyondEnd.content, "line 98");
});

test("read_workspace_file：真实读取路径与切片共用行数语义（98 行不虚增）", () => {
  const text = Array.from({ length: 98 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const mounts = {
    readText: () => ({
      uri: "mount://workspace/docs/WAVE_STANDARD.md",
      content: text,
      truncated: false,
      sizeBytes: Buffer.byteLength(text, "utf8"),
    }),
    tree: () => ({ alias: "workspace", subPath: "", entries: [] }),
  };
  const readers = createWorkspaceFileReaders({ mounts: mounts as never });

  const read = readers.readWorkspaceFile({
    alias: "workspace",
    relativePath: "docs/WAVE_STANDARD.md",
  }) as { totalLines: number; startLine: number; endLine: number; content: string };
  assert.equal(read.totalLines, 98);
  assert.equal(read.startLine, 1);
  assert.equal(read.endLine, 98);
  assert.match(read.content, /line 98$/);

  const crlfRead = (() => {
    const crlfText = text.replace(/\n/g, "\r\n");
    const readers2 = createWorkspaceFileReaders({
      mounts: {
        readText: () => ({
          uri: "mount://workspace/docs/WAVE_STANDARD.md",
          content: crlfText,
          truncated: false,
          sizeBytes: Buffer.byteLength(crlfText, "utf8"),
        }),
        tree: () => ({ alias: "workspace", subPath: "", entries: [] }),
      } as never,
    });
    return readers2.readWorkspaceFile({
      alias: "workspace",
      relativePath: "docs/WAVE_STANDARD.md",
    }) as { totalLines: number; endLine: number };
  })();
  assert.equal(crlfRead.totalLines, 98, "CRLF 文件也必须报 98 行");
  assert.equal(crlfRead.endLine, 98);

  const beyond = readers.readWorkspaceFile({
    alias: "workspace",
    relativePath: "docs/WAVE_STANDARD.md",
    startLine: 99,
  }) as { outOfRange?: boolean; hint?: string; totalLines: number };
  assert.equal(beyond.outOfRange, true);
  assert.equal(beyond.totalLines, 98);
  assert.match(beyond.hint ?? "", /共 98 行/);
});

test("formatOnDemandManifest：行数展示同口径（末尾换行不虚增）", () => {
  assert.equal(countGraphTextLines("a\nb\n"), 2);
  assert.equal(countGraphTextLines("a\r\nb\r\n"), 2);
  assert.equal(countGraphTextLines(""), 0);
  const manifest = formatOnDemandManifest([
    {
      portLabel: "文档",
      fromNodeUid: "doc_src",
      dataType: "document",
      content: "第一行\n第二行\n",
    },
  ]);
  assert.match(manifest, /8 字符 \/ 2 行/);
});
