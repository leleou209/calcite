import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  handleIdeFileImportDiscrete,
  handleIdeFilePackageFolder,
} from "../../apps/daemon/src/modules/ide/ide-file-ops-service.ts";
import type { IdeHttpDeps } from "../../apps/daemon/src/modules/ide/ide-workspace-service.ts";

function makeJsonReq(body: unknown): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body), "utf8")]), {
    method: "POST",
  }) as unknown as IncomingMessage;
}

function makeDeps(workspaceDir: string): {
  deps: IdeHttpDeps;
  last: () => { status: number; body: Record<string, unknown> };
} {
  let status = 0;
  let body: Record<string, unknown> = {};
  return {
    deps: {
      checkOrigin: () => true,
      checkBearer: () => true,
      sendJson: (s, b) => {
        status = s;
        body = b as Record<string, unknown>;
      },
      getWorkspaceDir: () => workspaceDir,
    },
    last: () => ({ status, body }),
  };
}

test("POST /api/workspace/file/import-discrete supports single/multi local files, flat Vault imports, direct folder packaging, collision auto-rename, and security guards", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-discrete-ws-"));
  const extDir = mkdtempSync(join(tmpdir(), "calcite-discrete-ext-"));
  try {
    const srcA = join(extDir, "hero.txt");
    const srcB = join(extDir, "config.json");
    const srcSecret = join(extDir, "auth.json");
    const srcSubDir = join(extDir, "nested-folder");
    mkdirSync(srcSubDir, { recursive: true });
    writeFileSync(srcA, "hero spec v1", "utf8");
    writeFileSync(srcB, '{"fps":60}', "utf8");
    writeFileSync(srcSecret, '{"token":"nope"}', "utf8");

    const { deps, last } = makeDeps(ws);

    // 1) Import discrete local files flat into imported/
    await handleIdeFileImportDiscrete(
      makeJsonReq({ sourcePaths: [srcA, srcB, srcSecret, srcSubDir] }),
      deps,
    );
    const r1 = last();
    assert.equal(r1.status, 200);
    assert.equal(r1.body.targetDir, "imported");
    const imp1 = r1.body.imported as Array<{ path: string; renamed: boolean }>;
    const skip1 = r1.body.skipped as Array<{ source: string; reason: string }>;
    assert.equal(imp1.length, 2);
    assert.equal(skip1.length, 2, "sensitive auth.json and directory must be safely skipped");
    assert.equal(readFileSync(join(ws, "imported", "hero.txt"), "utf8"), "hero spec v1");
    assert.equal(readFileSync(join(ws, "imported", "config.json"), "utf8"), '{"fps":60}');

    // 2) Re-importing same file without overwrite auto-renames to hero-2.txt
    await handleIdeFileImportDiscrete(makeJsonReq({ sourcePaths: [srcA] }), deps);
    const r2 = last();
    assert.equal(r2.status, 200);
    const imp2 = r2.body.imported as Array<{ path: string; renamed: boolean }>;
    assert.equal(imp2[0]?.path, "imported/hero-2.txt");
    assert.equal(imp2[0]?.renamed, true);

    // 3) Direct package-on-import wraps files into imported/角色包/
    await handleIdeFileImportDiscrete(
      makeJsonReq({ sourcePaths: [srcA, srcB], packageName: "角色包" }),
      deps,
    );
    const r3 = last();
    assert.equal(r3.status, 200);
    assert.equal(r3.body.targetDir, "imported/角色包");
    assert.equal(existsSync(join(ws, "imported", "角色包", "hero.txt")), true);
    assert.equal(existsSync(join(ws, "imported", "角色包", "config.json")), true);

    // 4) Vault flat import strips any nested folder prefix and writes flat into knowledge-imports/
    await handleIdeFileImportDiscrete(
      makeJsonReq({
        targetDir: "knowledge-imports",
        files: [
          { name: "方解石/研发/架构/设计文档.md", contentText: "# Design\nFlat imported!" },
          { name: "notes/deep/checklist.txt", contentBase64: Buffer.from("ok", "utf8").toString("base64") },
        ],
      }),
      deps,
    );
    const r4 = last();
    assert.equal(r4.status, 200);
    assert.equal(r4.body.targetDir, "knowledge-imports");
    assert.equal(readFileSync(join(ws, "knowledge-imports", "设计文档.md"), "utf8"), "# Design\nFlat imported!");
    assert.equal(readFileSync(join(ws, "knowledge-imports", "checklist.txt"), "utf8"), "ok");

    // 5) Security: reject path traversal in targetDir & packageName
    await handleIdeFileImportDiscrete(makeJsonReq({ sourcePaths: [srcA], targetDir: "../escape" }), deps);
    assert.ok(last().status >= 400);
    await handleIdeFileImportDiscrete(makeJsonReq({ sourcePaths: [srcA], packageName: "bad/name" }), deps);
    assert.equal(last().status, 400);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  }
});

test("POST /api/workspace/file/package-folder bundles discrete files in move and copy modes safely", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-pkg-ws-"));
  try {
    mkdirSync(join(ws, "imported"), { recursive: true });
    writeFileSync(join(ws, "imported", "a.md"), "alpha", "utf8");
    writeFileSync(join(ws, "imported", "b.txt"), "beta", "utf8");
    writeFileSync(join(ws, "imported", "c.txt"), "gamma", "utf8");

    const { deps, last } = makeDeps(ws);

    // 1) Move-package a.md + b.txt into imported/设定封包/
    await handleIdeFilePackageFolder(
      makeJsonReq({
        paths: ["imported/a.md", "imported/b.txt"],
        packageName: "设定封包",
        targetParentDir: "imported",
        mode: "move",
      }),
      deps,
    );
    const rMove = last();
    assert.equal(rMove.status, 200);
    assert.equal(rMove.body.packageDir, "imported/设定封包");
    assert.equal(existsSync(join(ws, "imported", "a.md")), false);
    assert.equal(existsSync(join(ws, "imported", "b.txt")), false);
    assert.equal(readFileSync(join(ws, "imported", "设定封包", "a.md"), "utf8"), "alpha");
    assert.equal(readFileSync(join(ws, "imported", "设定封包", "b.txt"), "utf8"), "beta");

    // 2) Copy-package c.txt into imported/备份封包/ (keeps original)
    await handleIdeFilePackageFolder(
      makeJsonReq({
        paths: ["imported/c.txt"],
        packageName: "备份封包",
        targetParentDir: "imported",
        mode: "copy",
      }),
      deps,
    );
    const rCopy = last();
    assert.equal(rCopy.status, 200);
    assert.equal(existsSync(join(ws, "imported", "c.txt")), true, "copy mode must retain source file");
    assert.equal(readFileSync(join(ws, "imported", "备份封包", "c.txt"), "utf8"), "gamma");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
