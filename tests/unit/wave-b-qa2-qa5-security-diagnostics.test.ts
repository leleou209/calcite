/**
 * Wave B (QA-2 + QA-5) 综合单元测试：
 * 1. QA-2 Python >16 KB 无损文件输入（0600 CALCITE_INPUT_FILE）与清理；
 * 2. QA-2 Python PEP 578 sys.addaudithook 安全围栏（拦截 agentDir / .calcite / .git / env 隔离，保留工作区正常 I/O）；
 * 3. QA-2 统一 `@calcite/contract` SecretRedactor 及其 4 大消费者（RedactionEngine / diagnostics / credential-store / DaemonEventHub）；
 * 4. QA-5 Phase-2 & Wave-A 全部新执行器错误码双语分类与恢复动作自动化守卫；
 * 5. QA-5 `scripts/run-tests.mjs` `--fast` / `--changed` / `--summary-slowest=N` 分层验证能力。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  classifyRuntimeError,
  getGlobalSecretRedactor,
  redactErrorSecrets,
  redactSecrets,
  registerRuntimeSecret,
  SecretRedactor,
} from "@calcite/contract";
import { RedactionEngine } from "@calcite/audit";
import {
  CalciteFileCredentialStore,
  dryRunScript,
  redactErrorText,
} from "@calcite/node-agent";
import { DaemonEventHub } from "@calcite/daemon";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

function hasPythonRuntime(): boolean {
  const bin = process.platform === "win32" ? "python" : "python3";
  const res = spawnSync(bin, ["--version"], { windowsHide: true, encoding: "utf8" });
  return res.status === 0;
}

const PYTHON_AVAILABLE = hasPythonRuntime();

describe("QA-2 · Python Hardening & >16 KB Lossless Input Delivery", () => {
  it(
    "delivers >40 KB JSON inputs losslessly via 0600 CALCITE_INPUT_FILE, cleans temp file, and allows workspace I/O",
    { skip: !PYTHON_AVAILABLE },
    async () => {
      await withTempDir("calcite-qa2-py-big-", async (ws) => {
        const bigItems = Array.from({ length: 450 }, (_, i) => ({
          idx: i,
          prompt: `scene_${i}_${"A".repeat(80)}`,
        }));
        const bigInputJson = JSON.stringify({ title: "BigStoryboard", scenes: bigItems });
        assert.ok(bigInputJson.length > 40_000, "test payload must exceed 16 KB env cap");
        const bigPortJson = JSON.stringify({ notes: "B".repeat(25_000) });

        const res = await dryRunScript({
          runtime: "python",
          cwd: ws,
          sampleInputText: bigInputJson,
          samplePorts: { meta: bigPortJson },
          code: [
            "import json, os, calcite_io",
            "inp = calcite_io.read_inputs()",
            "parsed = json.loads(inp['text'])",
            "meta = json.loads(inp['meta'])",
            "input_file = os.environ.get('CALCITE_INPUT_FILE', '')",
            "with open('workspace-ok.txt', 'w', encoding='utf-8') as f:",
            "    f.write(f'scenes={len(parsed[\"scenes\"])}')",
            "with open('workspace-ok.txt', 'r', encoding='utf-8') as f:",
            "    read_back = f.read()",
            "calcite_io.write_outputs({",
            "    'count': str(len(parsed['scenes'])),",
            "    'metaLen': str(len(meta['notes'])),",
            "    'inputFile': input_file,",
            "    'readBack': read_back,",
            "}, content=f'OK:{len(parsed[\"scenes\"])}:{len(meta[\"notes\"])}')",
          ].join("\n"),
        });

        assert.equal(res.ok, true, `expected Python script ok=true, got error: ${res.error}`);
        assert.equal(res.content, "OK:450:25000");
        assert.equal(res.portOutputs?.count?.content, "450");
        assert.equal(res.portOutputs?.metaLen?.content, "25000");
        assert.equal(res.portOutputs?.readBack?.content, "scenes=450");
        assert.equal(readFileSync(join(ws, "workspace-ok.txt"), "utf8"), "scenes=450");

        const inputFilePath = res.portOutputs?.inputFile?.content ?? "";
        assert.ok(inputFilePath.length > 0, "CALCITE_INPUT_FILE must be populated");
        assert.equal(existsSync(inputFilePath), false, "0600 CALCITE_INPUT_FILE temp dir must be cleaned up after exit");
      });
    },
  );

  it(
    "blocks Python access to agentDir/auth.json, .git, and .calcite via PEP 578 sys.addaudithook and isolates env",
    { skip: !PYTHON_AVAILABLE },
    async () => {
      await withTempDir("calcite-qa2-py-sec-", async (root) => {
        const ws = join(root, "ws");
        const fakeAgentDir = join(root, "fake-agent");
        mkdirSync(join(ws, ".git"), { recursive: true });
        mkdirSync(join(ws, ".calcite"), { recursive: true });
        mkdirSync(fakeAgentDir, { recursive: true });

        writeFileSync(join(fakeAgentDir, "auth.json"), '{"deepseek":{"key":"sk-super-secret"}}', "utf8");
        writeFileSync(join(ws, ".git", "config"), "[core]\nrepositoryformatversion = 0\n", "utf8");
        writeFileSync(join(ws, ".calcite", "secret.json"), '{"internal":true}', "utf8");

        // 1) 读取 agentDir/auth.json 必须被 sys.addaudithook 拦截
        const readAgent = await dryRunScript({
          runtime: "python",
          cwd: ws,
          agentDir: fakeAgentDir,
          code: `print(open(${JSON.stringify(join(fakeAgentDir, "auth.json"))}, 'r', encoding='utf-8').read())`,
        });
        assert.equal(readAgent.ok, false);
        assert.match(readAgent.error ?? "", /SANDBOX_PATH_DENIED/);
        assert.equal((readAgent.content + (readAgent.error ?? "")).includes("sk-super-secret"), false);

        // 2) 读取工作区 .git/config 必须被拦截
        const readGit = await dryRunScript({
          runtime: "python",
          cwd: ws,
          agentDir: fakeAgentDir,
          code: `print(open('.git/config', 'r', encoding='utf-8').read())`,
        });
        assert.equal(readGit.ok, false);
        assert.match(readGit.error ?? "", /SANDBOX_PATH_DENIED/);

        // 3) 读取工作区 .calcite/secret.json 必须被拦截
        const readCalcite = await dryRunScript({
          runtime: "python",
          cwd: ws,
          agentDir: fakeAgentDir,
          code: `print(open('.calcite/secret.json', 'r', encoding='utf-8').read())`,
        });
        assert.equal(readCalcite.ok, false);
        assert.match(readCalcite.error ?? "", /SANDBOX_PATH_DENIED/);

        // 4) 通过 os.system 尝试读取 auth.json 同样被拦截
        const sysCmd = await dryRunScript({
          runtime: "python",
          cwd: ws,
          agentDir: fakeAgentDir,
          code: `import os; os.system('echo ' + ${JSON.stringify(join(fakeAgentDir, "auth.json"))})`,
        });
        assert.equal(sysCmd.ok, false);
        assert.match(sysCmd.error ?? "", /SANDBOX_PATH_DENIED/);

        // 5) 环境变量隔离：USERPROFILE/HOME 不再指向宿主主目录，APPDATA/LOCALAPPDATA/CALCITE_AGENT_DIR 已剥离
        const envCheck = await dryRunScript({
          runtime: "python",
          cwd: ws,
          agentDir: fakeAgentDir,
          code: [
            "import json, os",
            "print(json.dumps({",
            "  'userprofile': os.environ.get('USERPROFILE', ''),",
            "  'home': os.environ.get('HOME', ''),",
            "  'appdata': os.environ.get('APPDATA'),",
            "  'localappdata': os.environ.get('LOCALAPPDATA'),",
            "  'agentDir': os.environ.get('CALCITE_AGENT_DIR'),",
            "}))",
          ].join("\n"),
        });
        assert.equal(envCheck.ok, true, `envCheck failed: ${envCheck.error}`);
        const envParsed = JSON.parse(envCheck.content.trim()) as Record<string, unknown>;
        assert.notEqual(
          String(envParsed.userprofile ?? "").toLowerCase(),
          homedir().toLowerCase(),
          "Python USERPROFILE must be isolated from host homedir",
        );
        assert.equal(envParsed.appdata, null);
        assert.equal(envParsed.localappdata, null);
        assert.equal(envParsed.agentDir, null);
      });
    },
  );
});

describe("QA-2 · Unified @calcite/contract SecretRedactor & Consumers", () => {
  it("scrubs full token prefix catalog, headers, query params, and runtime-registered literals (ignoring <8 char tokens)", () => {
    const redactor = new SecretRedactor();

    // 短于 8 字符与占位符应被拒绝，不误伤正常文本
    assert.equal(redactor.registerRuntimeSecret("short77"), false);
    assert.equal(redactor.registerRuntimeSecret("your_api_key"), false);
    assert.equal(redactor.registerRuntimeSecret("aaaaaaaaaaaa"), false);

    // 注册非标准前缀的自定义明文密钥（含 URL 特殊字符）
    const customLiteral = "custom_ds_vault_token_99887766+xy";
    assert.equal(redactor.registerRuntimeSecret(customLiteral, "vault:custom"), true);

    const sample = [
      "ant=sk-ant-api03-abcdefghijklmnopqrstuvwx",
      "proj=sk-proj-1234567890abcdefghijklmnop",
      "goog=AIzaSyMockKey1234567890abcdef123456789",
      "hf=hf_abcdefghijklmnopqrstuvwxyz123456",
      "aws=AKIAIOSFODNN7EXAMPLE",
      "gh=ghp_1234567890abcdef1234567890abcdef",
      "slack=xoxb-1234567890-1234567890-abcdef1234",
      "hdr=Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "url=https://api.example.com/v1?key=plainQuerySecret9988&api_key=anotherQueryKey7766",
      "googHdr=x-goog-api-key: rawHeaderSecretValue1234",
      `custom=${customLiteral}`,
      `customEnc=https://example.com/?v=${encodeURIComponent(customLiteral)}`,
    ].join("\n");

    const { text, redacted } = redactor.redactText(sample);
    assert.equal(redacted, true);
    for (const leaked of [
      "sk-ant-api03-abcdefghijklmnopqrstuvwx",
      "sk-proj-1234567890abcdefghijklmnop",
      "AIzaSyMockKey1234567890abcdef123456789",
      "hf_abcdefghijklmnopqrstuvwxyz123456",
      "AKIAIOSFODNN7EXAMPLE",
      "ghp_1234567890abcdef1234567890abcdef",
      "xoxb-1234567890-1234567890-abcdef1234",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "plainQuerySecret9988",
      "anotherQueryKey7766",
      "rawHeaderSecretValue1234",
      customLiteral,
      encodeURIComponent(customLiteral),
    ]) {
      assert.equal(text.includes(leaked), false, `must not leak secret fragment: ${leaked}\nactual:\n${text}`);
    }
  });

  it("wires CalciteFileCredentialStore -> global SecretRedactor -> RedactionEngine, diagnostics, credential-store & DaemonEventHub", async () => {
    await withTempDir("calcite-qa2-cred-redact-", async (agentDir) => {
      const customKey = "ds_live_opaque_cred_445566778899";
      const store = new CalciteFileCredentialStore(join(agentDir, "auth.json"));
      try {
        await store.modify("custom-ds", () => ({ type: "api_key", key: customKey }));

        // 1) 全局 redactSecrets / redactErrorSecrets / redactErrorText 立即生效
        assert.equal(redactSecrets(`err: ${customKey}`).includes(customKey), false);
        assert.equal(redactErrorSecrets(`err: ${customKey}`).includes(customKey), false);
        assert.equal(redactErrorText(`err: ${customKey}`).includes(customKey), false);

        // 2) @calcite/audit RedactionEngine 同步生效
        const audit = new RedactionEngine();
        const auditRes = audit.redactValue({ msg: `leaked ${customKey}`, safe: "hello" });
        assert.equal(auditRes.redacted, true);
        assert.equal(JSON.stringify(auditRes.value).includes(customKey), false);

        // 3) DaemonEventHub SSE 扇出全通道自动脱敏
        const hub = new DaemonEventHub();
        const received: unknown[] = [];
        const unsubRun = hub.subscribeRun("run-1", 0, () => [], (ev) => received.push(ev));
        const unsubAssist = hub.subscribeAssistant("th-1", (f) => received.push(f));
        const unsubTerm = hub.subscribeTerminal("term-1", (f) => received.push(f));

        hub.publishRunEvent("run-1", {
          seq: 1,
          type: "node_failed",
          timestamp: Date.now(),
          data: { error: `Upstream rejected ${customKey} and ?key=querySecretToken8899` },
        });
        hub.publishEphemeral("run-1", {
          type: "node_stream_delta",
          nodeId: "n1",
          timestamp: Date.now(),
          data: { delta: `token=${customKey}` },
        });
        hub.publishAssistantEvent("th-1", { type: "delta", text: `key is ${customKey}` });
        hub.publishTerminalEvent("term-1", { type: "data", data: `export KEY=${customKey}` });

        unsubRun();
        unsubAssist();
        unsubTerm();

        const serialized = JSON.stringify(received);
        assert.equal(received.length, 4);
        assert.equal(serialized.includes(customKey), false, "SSE frames must never leak runtime-registered credentials");
        assert.equal(serialized.includes("querySecretToken8899"), false, "SSE frames must scrub query secrets");

        // 4) 删除凭据后自动注销
        await store.delete("custom-ds");
        assert.equal(redactSecrets(`err: ${customKey}`).includes(customKey), true);
      } finally {
        getGlobalSecretRedactor().unregisterRuntimeSecret(customKey);
      }
    });
  });

  it("registerRuntimeSecret helper returns true for valid secrets and cleanly unregisters", () => {
    const val = "vault_runtime_helper_secret_123456";
    assert.equal(registerRuntimeSecret(val, "test"), true);
    try {
      assert.equal(redactSecrets(`prefix ${val} suffix`), "prefix [REDACTED] suffix");
    } finally {
      getGlobalSecretRedactor().unregisterRuntimeSecret(val);
    }
  });
});

describe("QA-5 · Phase-2 & Wave-A Error Diagnostics Coverage Guard", () => {
  it("classifies every new executor failure code with dedicated code, bilingual userMessage, and actionable recovery (zero raw prefix leaks)", () => {
    const cases: ReadonlyArray<{
      raw: string;
      expectedCode: string;
      bannedRawPrefix: RegExp;
    }> = [
      {
        raw: "video_compose_missing_images: 第 1 个分镜缺少可用图像附件",
        expectedCode: "VIDEO_COMPOSE_MISSING_IMAGES",
        bannedRawPrefix: /video_compose_missing_images/i,
      },
      {
        raw: "video_compose_timeout: FFmpeg 视频合成超时",
        expectedCode: "VIDEO_COMPOSE_TIMEOUT",
        bannedRawPrefix: /video_compose_timeout/i,
      },
      {
        raw: "video_compose_failed: FFmpeg 合成失败：invalid filtergraph",
        expectedCode: "VIDEO_COMPOSE_FAILED",
        bannedRawPrefix: /video_compose_failed/i,
      },
      {
        raw: "video_compose_output_too_large: FFmpeg 视频输出超过安全上限（>268435456 字节）",
        expectedCode: "VIDEO_COMPOSE_OUTPUT_TOO_LARGE",
        bannedRawPrefix: /video_compose_output_too_large/i,
      },
      {
        raw: "ffmpeg_not_available: 未找到 ffmpeg。请确认 ffmpeg-static 已安装",
        expectedCode: "FFMPEG_NOT_AVAILABLE",
        bannedRawPrefix: /ffmpeg_not_available/i,
      },
      {
        raw: "video_source_missing_video: 视频素材节点已开启原生解析，但当前没有可读取的视频附件",
        expectedCode: "VIDEO_SOURCE_FAILED",
        bannedRawPrefix: /video_source_missing_video/i,
      },
      {
        raw: "local_tts SAPI 合成失败（exit 1）：No voice installed",
        expectedCode: "LOCAL_TTS_FAILED",
        bannedRawPrefix: /\bexit 1\b/i,
      },
      {
        raw: "custom_schema_validation_failed: missing required property scenes",
        expectedCode: "CUSTOM_SCHEMA_VALIDATION_FAILED",
        bannedRawPrefix: /custom_schema_validation_failed/i,
      },
      {
        raw: "ssrf_blocked: 禁止访问回环/私有/链路本地 IP（127.0.0.1）",
        expectedCode: "SSRF_BLOCKED",
        bannedRawPrefix: /ssrf_blocked/i,
      },
      {
        raw: "state_patch_failed: blackboard_key_denied for messages",
        expectedCode: "STATE_PATCH_FAILED",
        bannedRawPrefix: /state_patch_failed|blackboard_key_denied/i,
      },
      {
        raw: "OUTSIDE_OWNED_PATHS: write to packages/other.ts denied",
        expectedCode: "OUTSIDE_OWNED_PATHS",
        bannedRawPrefix: /packages\/other\.ts/i,
      },
      {
        raw: "work_terminal_failed: 工作终端步骤「dev」执行超时（>120000ms）",
        expectedCode: "WORK_TERMINAL_FAILED",
        bannedRawPrefix: /work_terminal_failed/i,
      },
      {
        raw: "loop_limit_exceeded: maxIterations 5 reached on edge e_ret",
        expectedCode: "LOOP_LIMIT_EXCEEDED",
        bannedRawPrefix: /loop_limit_exceeded/i,
      },
    ];

    for (const c of cases) {
      const diag = classifyRuntimeError(c.raw, { nodeUid: "n_target", nodeLabel: "目标节点" });
      assert.equal(diag.code, c.expectedCode, `expected ${c.expectedCode} for "${c.raw}", got ${diag.code}`);
      assert.ok(diag.userMessage.trim().length > 8, `missing zh userMessage for ${c.expectedCode}`);
      assert.ok((diag.userMessageEn ?? "").trim().length > 8, `missing en userMessageEn for ${c.expectedCode}`);
      assert.equal(
        c.bannedRawPrefix.test(diag.userMessage),
        false,
        `userMessage must not leak raw internal error prefix for ${c.expectedCode}: ${diag.userMessage}`,
      );
      assert.ok(diag.recovery?.action, `missing recovery.action for ${c.expectedCode}`);
      assert.ok(diag.recovery?.label.trim().length > 0, `missing recovery.label for ${c.expectedCode}`);
      assert.ok((diag.recovery?.labelEn ?? "").trim().length > 0, `missing recovery.labelEn for ${c.expectedCode}`);
      assert.equal(diag.rawDetail, c.raw);
    }
  });
});

describe("QA-5 · scripts/run-tests.mjs Tiered Fast/Changed/Slowest CLI", () => {
  it("supports --fast (skips heavy daemon/git/integration suites), --changed, and --summary-slowest=N", () => {
    const runTestsScript = join(REPO_ROOT, "scripts", "run-tests.mjs");

    // 1) --fast --list 剔除 tests/integration 与重型 daemon/git/job-object 文件
    const fastList = spawnSync(
      process.execPath,
      [runTestsScript, "--fast", "--list", "tests/unit", "tests/integration"],
      { cwd: REPO_ROOT, encoding: "utf8", windowsHide: true },
    );
    assert.equal(fastList.status, 0, fastList.stderr);
    assert.match(fastList.stdout, /fast: skipped \d+ heavy/);
    assert.equal(fastList.stdout.includes("tests/integration/"), false, "--fast must exclude tests/integration/");
    assert.equal(
      fastList.stdout.includes("tests/unit/wave4-git-fastpath.test.ts"),
      false,
      "--fast must exclude heavy Git fastpath suite",
    );
    assert.equal(
      fastList.stdout.includes("tests/unit/engineering-standards-gate.test.ts"),
      true,
      "--fast must keep fast unit gates",
    );

    // 2a) --changed --list 在隔离的临时 Git 仓库中精确命中改动测试并跳过干净测试（与宿主工作区是否干净无关）
    const gitRepoDir = mkdtempSync(join(tmpdir(), "calcite-qa5-changed-git-"));
    try {
      const runGit = (args: string[]) => {
        const r = spawnSync("git", args, {
          cwd: gitRepoDir,
          encoding: "utf8",
          windowsHide: true,
        });
        assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
      };
      const unitDir = join(gitRepoDir, "tests", "unit");
      mkdirSync(unitDir, { recursive: true });
      writeFileSync(join(unitDir, "clean.test.ts"), 'import { it } from "node:test"; it("clean", () => {});\n', "utf8");
      runGit(["init", "-q"]);
      runGit(["config", "user.name", "Calcite Test"]);
      runGit(["config", "user.email", "test@calcite.local"]);
      runGit(["add", "tests/unit/clean.test.ts"]);
      runGit(["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);

      const cleanChanged = spawnSync(
        process.execPath,
        [runTestsScript, "--changed", "--list", "tests/unit"],
        { cwd: gitRepoDir, encoding: "utf8", windowsHide: true },
      );
      assert.equal(cleanChanged.status, 0, cleanChanged.stderr);
      assert.match(cleanChanged.stdout, /matched 0 test files/);

      writeFileSync(join(unitDir, "dirty.test.ts"), 'import { it } from "node:test"; it("dirty", () => {});\n', "utf8");
      const dirtyChanged = spawnSync(
        process.execPath,
        [runTestsScript, "--changed", "--list", "tests/unit"],
        { cwd: gitRepoDir, encoding: "utf8", windowsHide: true },
      );
      assert.equal(dirtyChanged.status, 0, dirtyChanged.stderr);
      assert.equal(
        dirtyChanged.stdout.includes("tests/unit/dirty.test.ts"),
        true,
        "--changed must select dirty.test.ts",
      );
      assert.equal(
        dirtyChanged.stdout.includes("tests/unit/clean.test.ts"),
        false,
        "--changed must omit clean.test.ts",
      );
    } finally {
      rmSync(gitRepoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }

    // 2b) --changed --list 在 REPO_ROOT（无论干净 main 或脏树）均正常退出 0
    const repoChangedList = spawnSync(
      process.execPath,
      [runTestsScript, "--changed", "--list", "tests/unit"],
      { cwd: REPO_ROOT, encoding: "utf8", windowsHide: true },
    );
    assert.equal(repoChangedList.status, 0, repoChangedList.stderr);

    // 3) --summary-slowest=3 输出最慢测试榜单（运行单个轻量目录确保 <1s）
    const slowestQuick = spawnSync(
      process.execPath,
      [runTestsScript, "--summary-slowest=3", "tests/unit/u03"],
      { cwd: REPO_ROOT, encoding: "utf8", windowsHide: true },
    );
    assert.equal(slowestQuick.status, 0, slowestQuick.stderr);
    assert.match(slowestQuick.stdout, /\[run-tests\] Top \d+ slowest tests/);
  });
});
