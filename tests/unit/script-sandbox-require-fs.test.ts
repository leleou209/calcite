/**
 * 回归与安全测试：JS 脚本沙箱受控 require('fs') / require('fs/promises') / require('path') 与 ctx 文件辅助。
 * - 验证 web-agent/index.html 落盘、目录读取、stat/exists/mkdir 与 PathSandbox 严格越界拦截；
 * - 验证 child_process / os / 动态 import('node:fs') 与 .calcite / .. 读写仍然被完全封死。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { dryRunScript } from "../../packages/node-agent/src/index.ts";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "calcite-script-fs-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

describe("ScriptNodeExecutor sandboxed require(fs/path) & ctx fs helpers", () => {
  it("allows require('fs'), require('fs/promises'), require('path') and ctx helpers inside workspace sandbox", async () => {
    await withTempDir(async (ws) => {
      mkdirSync(join(ws, ".calcite"), { recursive: true });
      writeFileSync(join(ws, ".calcite", "secret.json"), '{"secret":true}', "utf8");

      const genHtml = await dryRunScript({
        runtime: "js",
        cwd: ws,
        code: `
          const fs = require('fs');
          const path = require('path');
          const dir = path.join('web-agent', 'assets');
          fs.mkdirSync(dir, { recursive: true });
          const htmlPath = path.join('web-agent', 'index.html');
          fs.writeFileSync(htmlPath, '<!doctype html><h1>Web Agent</h1>', 'utf8');
          const entries = fs.readdirSync('web-agent', { withFileTypes: true }).map((e) => ({
            name: e.name,
            isFile: e.isFile(),
            isDir: e.isDirectory(),
          }));
          const rootEntries = fs.readdirSync('.');
          const fsp = require('fs/promises');
          const asyncRead = await fsp.readFile(htmlPath, 'utf8');
          return {
            content: JSON.stringify({
              exists: fs.existsSync(htmlPath),
              isFile: fs.statSync(htmlPath).isFile(),
              entries,
              hasCalciteHidden: !rootEntries.includes('.calcite'),
              asyncRead,
              ctxExists: ctx.exists(htmlPath),
              ctxDir: ctx.listDir('web-agent'),
            }),
          };
        `,
      });

      assert.equal(genHtml.ok, true, `expected ok=true, got error: ${genHtml.error}`);
      assert.equal(existsSync(join(ws, "web-agent", "index.html")), true);
      assert.equal(readFileSync(join(ws, "web-agent", "index.html"), "utf8"), "<!doctype html><h1>Web Agent</h1>");
      const parsed = JSON.parse(genHtml.content) as Record<string, unknown>;
      assert.equal(parsed.exists, true);
      assert.equal(parsed.isFile, true);
      assert.equal(parsed.hasCalciteHidden, true);
      assert.equal(parsed.asyncRead, "<!doctype html><h1>Web Agent</h1>");
      assert.equal(parsed.ctxExists, true);
      assert.deepEqual((parsed.ctxDir as string[]).sort(), ["assets", "index.html"]);
    });
  });

  it("blocks dangerous modules and PathSandbox escapes via require('fs')", async () => {
    await withTempDir(async (ws) => {
      mkdirSync(join(ws, ".calcite"), { recursive: true });
      writeFileSync(join(ws, ".calcite", "secret.json"), '{"secret":true}', "utf8");

      const blockChild = await dryRunScript({
        runtime: "js",
        cwd: ws,
        code: `const cp = require('child_process'); return cp.execSync('echo hi');`,
      });
      assert.equal(blockChild.ok, false);
      assert.match(blockChild.error ?? "", /sandbox_require_blocked/i);

      const blockCalciteRead = await dryRunScript({
        runtime: "js",
        cwd: ws,
        code: `const fs = require('fs'); return fs.readFileSync('.calcite/secret.json', 'utf8');`,
      });
      assert.equal(blockCalciteRead.ok, false);

      const blockTraversalWrite = await dryRunScript({
        runtime: "js",
        cwd: ws,
        code: `const fs = require('fs'); fs.writeFileSync('../escape.txt', 'bad'); return 'ok';`,
      });
      assert.equal(blockTraversalWrite.ok, false);

      const blockImport = await dryRunScript({
        runtime: "js",
        cwd: ws,
        code: `const fs = await import('node:fs'); return fs.readFileSync('a.txt', 'utf8');`,
      });
      assert.equal(blockImport.ok, false);
    });
  });
});
