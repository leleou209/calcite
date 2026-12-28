/**
 * Wave A (QA-1) 单元测试：统一子进程监督器（ProcessSupervisor）、Windows Job Object 孤儿防护、
 * Electron 打包 FFmpeg 路径解析契约，以及 O(1) 流式有界 FFmpeg 落盘管道（runFfmpegToFile / runFfmpegBuffer）。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  dryRunScript,
  getProcessSupervisor,
  killProcessTree,
  ProcessSupervisor,
  resolveFfmpegPath,
  runFfmpegBuffer,
  runFfmpegToFile,
} from "@calcite/node-agent";

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "calcite-qa1-proc-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM 表示进程存在但无权发信号；ESRCH 表示进程已不存在
    return code === "EPERM";
  }
}

async function waitUntilPidDead(pid: number, timeoutMs = 6_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return !isPidAlive(pid);
}

describe("QA-1 · ProcessSupervisor & killProcessTree", () => {
  it("tracks active children, auto-unregisters on natural exit, and terminates remaining on killAll()", async () => {
    const supervisor = new ProcessSupervisor({
      enableWindowsJobObject: false,
      installProcessHooks: false,
    });
    try {
      // 1) 短命子进程自然退出后自动注销
      const shortChild = spawn(process.execPath, ["-e", "process.exit(0)"], {
        windowsHide: true,
        stdio: "ignore",
      });
      supervisor.register(shortChild, { kind: "test-short", label: "quick" });
      await new Promise<void>((res) => shortChild.once("close", () => res()));
      assert.equal(supervisor.listActive().length, 0);

      // 2) 长驻子进程登记 -> listActive 可见 -> killAll 清扫归零
      const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: "ignore",
      });
      const pid = sleeper.pid!;
      assert.ok(pid > 0);
      supervisor.register(sleeper, { kind: "test-sleeper", label: "long", owner: "qa1" });

      const active = supervisor.listActive();
      assert.equal(active.length, 1);
      assert.equal(active[0]?.pid, pid);
      assert.equal(active[0]?.kind, "test-sleeper");
      assert.equal(active[0]?.owner, "qa1");

      const killedCount = await supervisor.killAll("test_shutdown");
      assert.equal(killedCount, 1);
      assert.equal(supervisor.listActive().length, 0);
      assert.equal(await waitUntilPidDead(pid), true, `expected pid ${pid} to be terminated`);
    } finally {
      await supervisor.dispose();
    }
  });

  it("killProcessTree terminates both parent and spawned grandchild processes (zero orphans)", async () => {
    const parentScript = `
      const { spawn } = require("node:child_process");
      const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        windowsHide: true,
        stdio: "ignore",
      });
      console.log(JSON.stringify({ parentPid: process.pid, grandchildPid: gc.pid }));
      setInterval(() => {}, 1000);
    `;
    const parent = spawn(process.execPath, ["-e", parentScript], {
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const ids = await new Promise<{ parentPid: number; grandchildPid: number }>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("parent startup timeout")), 8_000);
      parent.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(timer);
          resolve(JSON.parse(buf.slice(0, nl).trim()) as { parentPid: number; grandchildPid: number });
        }
      });
      parent.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.equal(isPidAlive(ids.parentPid), true);
    assert.equal(isPidAlive(ids.grandchildPid), true);

    await killProcessTree(ids.parentPid);

    assert.equal(
      await waitUntilPidDead(ids.parentPid),
      true,
      `parent pid ${ids.parentPid} should be dead`,
    );
    assert.equal(
      await waitUntilPidDead(ids.grandchildPid),
      true,
      `grandchild pid ${ids.grandchildPid} should be dead (no Windows orphan)`,
    );
  });

  it(
    "attaches children to Windows Job Object and auto-terminates grandchildren if holder crashes",
    { skip: process.platform !== "win32" },
    async () => {
      // 1) 直接验证 attachToJobObject 与 dispose 清理（零残留 helper）
      const supervisor = new ProcessSupervisor({
        enableWindowsJobObject: true,
        jobAttachDelayMs: 0,
        installProcessHooks: false,
      });
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        windowsHide: true,
        stdio: "ignore",
      });
      const childPid = child.pid!;
      supervisor.register(child, { kind: "job-test", attachImmediately: true });

      const attached = await supervisor.attachToJobObject(childPid);
      const status = supervisor.getWindowsJobStatus();
      const helperPid = status.helperPid;

      try {
        assert.equal(status.supported, true);
        assert.equal(status.enabled, true);
        assert.equal(attached, true, `expected Win32 Job Object attach to succeed (lastError=${status.lastError})`);
        assert.equal(status.active, true);
        assert.ok(helperPid && helperPid > 0);
        const info = supervisor.listActive().find((x) => x.pid === childPid);
        assert.equal(info?.jobAttached, true);
      } finally {
        await supervisor.dispose();
      }

      assert.equal(await waitUntilPidDead(childPid), true, "child should die on supervisor.dispose()");
      if (helperPid) {
        assert.equal(await waitUntilPidDead(helperPid), true, "Job Object helper should exit cleanly on dispose()");
      }

      // 2) 真实硬崩溃模拟：独立子进程启动 ProcessSupervisor 绑定孙进程后被 SIGKILL 强杀（绕过 JS exit 钩子），
      //    验证 Windows 内核关闭 Job Object 自动回收孙进程！
      const supervisorModuleUrl = new URL(
        "../../packages/node-agent/src/process-supervisor.ts",
        import.meta.url,
      ).href;
      const harnessCode = `
        import { spawn } from "node:child_process";
        import { ProcessSupervisor } from ${JSON.stringify(supervisorModuleUrl)};
        const sup = new ProcessSupervisor({ enableWindowsJobObject: true, jobAttachDelayMs: 0, installProcessHooks: false });
        const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true, stdio: "ignore" });
        sup.register(gc, { kind: "crash-test-gc", attachImmediately: true });
        const ok = await sup.attachToJobObject(gc.pid);
        console.log(JSON.stringify({ ok, harnessPid: process.pid, gcPid: gc.pid, helperPid: sup.getWindowsJobStatus().helperPid }));
        setInterval(() => {}, 1000);
      `;
      const harness = spawn(process.execPath, ["--input-type=module", "-e", harnessCode], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const report = await new Promise<{
        ok: boolean;
        harnessPid: number;
        gcPid: number;
        helperPid?: number;
      }>((resolve, reject) => {
        let out = "";
        let errOut = "";
        const timer = setTimeout(() => reject(new Error(`harness timeout: ${errOut}`)), 20_000);
        harness.stderr.on("data", (d: Buffer) => {
          errOut += d.toString("utf8");
        });
        harness.stdout.on("data", (d: Buffer) => {
          out += d.toString("utf8");
          const nl = out.indexOf("\n");
          if (nl >= 0) {
            clearTimeout(timer);
            resolve(JSON.parse(out.slice(0, nl).trim()));
          }
        });
        harness.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      assert.equal(report.ok, true);
      assert.equal(isPidAlive(report.gcPid), true);

      // 只强杀 harness 自身（不带 /T！），模拟 Daemon 进程硬崩溃 / OOM 瞬间消失
      process.kill(report.harnessPid, "SIGKILL");

      assert.equal(
        await waitUntilPidDead(report.gcPid, 8_000),
        true,
        `grandchild pid ${report.gcPid} must be auto-killed by Windows Job Object when parent crashes`,
      );
      if (report.helperPid) {
        assert.equal(
          await waitUntilPidDead(report.helperPid, 8_000),
          true,
          `job helper pid ${report.helperPid} must auto-exit when parent crashes`,
        );
      }
    },
  );
});

describe("QA-1 · resolveFfmpegPath Electron Packaging Contract & Bounded Streaming FFmpeg", () => {
  it("resolves FFmpeg in exact 5-tier priority order (env -> Electron resourcesPath -> sibling dist -> asar.unpacked static -> PATH)", () => {
    const resPath = "C:\\Program Files\\Calcite\\resources";
    const modDir = "C:\\Program Files\\Calcite\\dist";
    const asarStatic = "C:\\Program Files\\Calcite\\resources\\app.asar\\node_modules\\ffmpeg-static\\ffmpeg.exe";
    const unpackedStatic =
      "C:\\Program Files\\Calcite\\resources\\app.asar.unpacked\\node_modules\\ffmpeg-static\\ffmpeg.exe";
    const packedDist = join(resPath, "app.asar.unpacked", "dist", "ffmpeg.exe");
    const packedRoot = join(resPath, "ffmpeg.exe");
    const siblingBin = join(modDir, "ffmpeg.exe");
    const envBin = "D:\\custom\\ffmpeg.exe";

    const resolveWith = (present: readonly string[], envFfmpegPath?: string) =>
      resolveFfmpegPath({
        platform: "win32",
        envFfmpegPath,
        resourcesPath: resPath,
        moduleDir: modDir,
        ffmpegStaticPath: asarStatic,
        exists: (p) => present.includes(p),
      });

    // 1. FFMPEG_PATH wins when present; skipped when absent
    assert.equal(resolveWith([envBin, packedDist, packedRoot, siblingBin, unpackedStatic], envBin), envBin);
    assert.equal(resolveWith([packedDist, packedRoot, siblingBin], "D:\\missing\\ffmpeg.exe"), packedDist);

    // 2. Packaged Electron resourcesPath/app.asar.unpacked/dist/ffmpeg.exe -> resourcesPath/ffmpeg.exe
    assert.equal(resolveWith([packedDist, packedRoot, siblingBin]), packedDist);
    assert.equal(resolveWith([packedRoot, siblingBin]), packedRoot);

    // 3. Sibling binary next to compiled bundle (apps/desktop/dist/daemon.mjs + dist/ffmpeg.exe)
    assert.equal(resolveWith([siblingBin, unpackedStatic]), siblingBin);

    // 4. ffmpeg-static inside ASAR rewrites to app.asar.unpacked before raw path
    assert.equal(resolveWith([unpackedStatic, asarStatic]), unpackedStatic);
    assert.equal(resolveWith([asarStatic]), asarStatic);

    // 5. Fallback to PATH / fail-loud when allowPathFallback=false
    assert.equal(resolveWith([]), "ffmpeg.exe");
    assert.equal(
      resolveFfmpegPath({
        platform: "linux",
        envFfmpegPath: "",
        resourcesPath: "",
        moduleDir: "",
        ffmpegStaticPath: null,
        exists: () => false,
      }),
      "ffmpeg",
    );
    assert.throws(
      () =>
        resolveFfmpegPath({
          platform: "win32",
          envFfmpegPath: "",
          resourcesPath: "",
          moduleDir: "",
          ffmpegStaticPath: null,
          exists: () => false,
          allowPathFallback: false,
        }),
      /ffmpeg_not_available/,
    );
  });

  it("runFfmpegToFile streams valid MP4 atomically with matching SHA-256 and enforces maxOutputBytes cap", async () => {
    await withTempDir(async (dir) => {
      const ffmpeg = resolveFfmpegPath();
      assert.equal(existsSync(ffmpeg), true, `expected bundled ffmpeg-static to exist at ${ffmpeg}`);

      const supervisor = new ProcessSupervisor({
        enableWindowsJobObject: false,
        installProcessHooks: false,
      });

      const mp4Args = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=duration=1:size=320x180:rate=15",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        "-f",
        "mp4",
        "pipe:1",
      ];

      try {
        // 1) 正常流式直写落盘 + SHA-256 精确一致 + 零残留 .tmp
        const destPath = join(dir, "out", "streamed.mp4");
        const res = await runFfmpegToFile(mp4Args, destPath, {
          command: ffmpeg,
          timeoutMs: 30_000,
          supervisor,
        });
        assert.equal(res.code, 0);
        assert.equal(res.timedOut, false);
        assert.equal(existsSync(destPath), true);
        const diskBytes = readFileSync(destPath);
        assert.equal(res.bytesWritten, diskBytes.byteLength);
        assert.equal(res.bytesWritten, statSync(destPath).size);
        assert.ok(res.bytesWritten > 1000, "streamed MP4 should be > 1 KB");
        assert.equal(res.sha256, createHash("sha256").update(diskBytes).digest("hex"));
        assert.equal(diskBytes.subarray(4, 8).toString("ascii"), "ftyp");
        assert.deepEqual(readdirSync(join(dir, "out")), ["streamed.mp4"]);
        assert.equal(supervisor.listActive().length, 0);

        // 2) 超出 maxOutputBytes 立即树杀 FFmpeg、清理临时文件、不污染目标路径并抛出 video_compose_output_too_large
        const cappedPath = join(dir, "capped", "too-large.mp4");
        await assert.rejects(
          () =>
            runFfmpegToFile(mp4Args, cappedPath, {
              command: ffmpeg,
              timeoutMs: 30_000,
              maxOutputBytes: 1024,
              supervisor,
            }),
          /video_compose_output_too_large/,
        );
        assert.equal(existsSync(cappedPath), false, "breached output must never be promoted to destPath");
        assert.deepEqual(readdirSync(join(dir, "capped")), [], "temp file must be deleted on cap breach");
        assert.equal(supervisor.listActive().length, 0);

        // 3) runFfmpegBuffer 同样遵守 maxOutputBytes 硬上限
        await assert.rejects(
          () =>
            runFfmpegBuffer(ffmpeg, mp4Args, 30_000, undefined, {
              maxOutputBytes: 1024,
              supervisor,
            }),
          /video_compose_output_too_large/,
        );
        assert.equal(supervisor.listActive().length, 0);
      } finally {
        await supervisor.dispose();
      }
    });
  });

  it("ScriptNodeExecutor respects safe default timeout and explicit timeoutMs: 0 opt-in with zero leaked PIDs", async () => {
    await withTempDir(async (dir) => {
      // 显式 timeoutMs: 0（常驻/无限时 opt-in）正常完成
      const optIn = await dryRunScript({
        runtime: "command",
        command: `"${process.execPath}" -e "console.log('OPTIN_ZERO_OK')"`,
        cwd: dir,
        timeoutMs: 0,
      });
      assert.equal(optIn.ok, true, `expected ok=true, got ${optIn.error}`);
      assert.match(optIn.content, /OPTIN_ZERO_OK/);

      // 短超时强杀进程树并从全局 ProcessSupervisor 注销
      const timedOut = await dryRunScript({
        runtime: "command",
        command: `"${process.execPath}" -e "setTimeout(() => console.log('LATE'), 15000)"`,
        cwd: dir,
        timeoutMs: 250,
      });
      assert.equal(timedOut.ok, false);
      assert.match(timedOut.error ?? "", /script_timeout/);
      const activeScripts = getProcessSupervisor()
        .listActive()
        .filter((p) => p.kind === "script-shell");
      assert.equal(activeScripts.length, 0, "timed-out script must be unregistered");
    });
  });
});
