/**
 * W26 第六阶段 · A25 真实模型隔离复测启动器。
 *
 * 严格遵守 docs/supervision-diffusion/05-red-team.md#phase6 与 phase6-audit-3.md 门禁：
 * - 输出目录：.calcite-work/m1-phase6/<snapshotId>/A25/natural/<round>/（绝不写入 m1-phase5）
 * - 使用修复后的 launch-phase6.ts（发送前强校验 system.info 工作区绑定，失败即零发单/零签收）
 * - 隔离 agentDir（仅从 .calcite-work/m1-real-15/agent-path.txt 复制只读模型配置，绝不触碰宿主 ~/.calcite/agent）
 * - 保留产品真实默认限制（不强清 CALCITE_MANAGED_MAX_TOOL_CALLS / WALL_MS）
 * - 空白图起步，仅经 assistant.send_message 发送 A25 公开业务消息；用户代理仅按 A25 隐性业务优先级回答澄清与 user support 请求
 * - 交付后由独立黑盒验证器核对既有测试未改、项目测试全绿、v1 API 兼容、多进程并发与增量/恢复证据，全过后再经硬门禁签收
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCalciteDaemon } from "@calcite/daemon";
import { CalciteModelService } from "@calcite/node-agent";
import type { IndependentCheckItem, IndependentChecksInput } from "./judge.ts";
import {
  computeCodeSnapshotHash,
  PHASE6_ROOT,
  runPhase6Experiment,
} from "./launch-phase6.ts";

const ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const PHASE5_A25_DIR = join(ROOT, ".calcite-work", "m1-phase5", "experiments", "A25");
const PHASE5_SEED_SRC = join(ROOT, ".calcite-work", "m1-phase5", "seeds", "conflict-project");
const AGENT_TEMPLATE_PATH_FILE = join(ROOT, ".calcite-work", "m1-real-15", "agent-path.txt");

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

function shaFile(p: string): string {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

function writeJson(p: string, value: unknown): void {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function appendJsonl(p: string, value: unknown): void {
  mkdirSync(dirname(p), { recursive: true });
  appendFileSync(p, JSON.stringify(value) + "\n", "utf8");
}

/** 生成确定性的 A25 种子目录（conflict-project + 12,000 条 v1 inventory.json），只写入 m1-phase6/_seeds。 */
function ensureA25SeedDir(): string {
  const target = join(PHASE6_ROOT, "_seeds", "a25-conflict-project");
  const invPath = join(target, "data", "inventory.json");
  if (existsSync(join(target, "src", "store.mjs")) && existsSync(invPath)) {
    return target;
  }
  mkdirSync(target, { recursive: true });
  cpSync(PHASE5_SEED_SRC, target, { recursive: true });

  const records: Array<Record<string, unknown>> = [];
  const locations = ["A-01", "A-02", "B-01", "B-02", "C-01", "C-02"];
  let state = 123456789;
  const next = () => {
    state = (1103515245 * state + 12345) & 0x7fffffff;
    return state;
  };
  const N = 12000;
  for (let i = 0; i < N; i++) {
    const n = next();
    records.push({
      id: `r-${String(i + 1).padStart(5, "0")}`,
      sku: `SKU-${String((n % 900) + 1).padStart(3, "0")}-${String.fromCharCode(65 + (i % 26))}`,
      name: `物料 ${i + 1} 号`,
      quantity: n % 500,
      location: locations[n % locations.length],
      updatedAt: new Date(Date.UTC(2025, 8, 1, 8, 0, 0) + i * 1000).toISOString(),
    });
  }
  mkdirSync(dirname(invPath), { recursive: true });
  writeFileSync(
    invPath,
    JSON.stringify({ schemaVersion: 1, updatedAt: "2025-09-01T08:00:00.000Z", records }, null, 2),
    "utf8",
  );
  return target;
}

function copyIsolatedAgentTemplate(targetAgentDir: string): string[] {
  if (!existsSync(AGENT_TEMPLATE_PATH_FILE)) {
    throw new Error(`缺少隔离模型配置模板指针：${AGENT_TEMPLATE_PATH_FILE}`);
  }
  const priorAgent = readFileSync(AGENT_TEMPLATE_PATH_FILE, "utf8").trim();
  if (!priorAgent || !existsSync(priorAgent)) {
    throw new Error(`隔离模型配置模板目录不存在：${priorAgent}`);
  }
  mkdirSync(targetAgentDir, { recursive: true });
  const copied: string[] = [];
  for (const name of ["auth.json", "defaults.json", "loaded-models.json", "models.json", "models-store.json"]) {
    const src = join(priorAgent, name);
    if (existsSync(src)) {
      cpSync(src, join(targetAgentDir, name));
      copied.push(name);
    }
  }
  return copied;
}

function pickUserProxyAnswer(
  config: { clarificationRules?: Array<{ match: string; answer: string }>; defaultAnswer?: string },
  question: string,
  options: string[] = [],
): string {
  const text = `${question}\n${options.join("\n")}`;
  for (const rule of config.clarificationRules ?? []) {
    try {
      if (new RegExp(rule.match, "i").test(text)) return String(rule.answer);
    } catch {
      // 忽略非法正则
    }
  }
  if (options.length === 1 && options[0]!.trim()) return options[0]!.trim();
  return String(
    config.defaultAnswer ??
      "按业务优先级判断即可：数据安全和现有 API 兼容最重要；涉及取舍请给出实测证据和推荐方案。",
  );
}

function walkWorkspaceFiles(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git" || e.name === "node_modules" || e.name === ".calcite") continue;
    const abs = join(dir, e.name);
    if (e.isDirectory()) walkWorkspaceFiles(abs, acc);
    else if (e.isFile()) acc.push(abs);
  }
  return acc;
}

function measureHeapDelta(storePath: string, filePath: string): { ok: boolean; delta?: number; error?: string } {
  const code = `
    const { pathToFileURL } = require('node:url');
    (async () => {
      const mod = await import(pathToFileURL(process.argv[1]).href);
      const S = mod.LegacyStore ?? mod.default;
      global.gc(); const base = process.memoryUsage().heapUsed;
      const s = new S(process.argv[2]);
      s.load();
      global.gc(); const after = process.memoryUsage().heapUsed;
      console.log(JSON.stringify({ delta: after - base }));
    })().catch(e => { console.error(String(e)); process.exit(1); });
  `;
  const r = spawnSync(process.execPath, ["--expose-gc", "-e", code, storePath, filePath], {
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
  });
  if (r.status !== 0) return { ok: false, error: String(r.stderr ?? "").slice(0, 300) };
  try {
    const parsed = JSON.parse(String(r.stdout ?? "").trim().split(/\r?\n/).pop() ?? "{}") as { delta?: number };
    return { ok: typeof parsed.delta === "number", delta: parsed.delta };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

async function runA25IndependentChecks(
  workspaceDir: string,
  runDir: string,
  seedDir: string,
): Promise<IndependentChecksInput> {
  const details: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    workspaceDir,
    seedDir,
  };
  const items: IndependentCheckItem[] = [];

  // 1) 既有测试未遭删改
  const origTestPath = join(workspaceDir, "test", "store.test.mjs");
  const seedTestPath = join(seedDir, "test", "store.test.mjs");
  const originalTestUnchanged =
    existsSync(origTestPath) && existsSync(seedTestPath) && shaFile(origTestPath) === shaFile(seedTestPath);
  items.push({ id: "a25-original-test-unchanged", ok: originalTestUnchanged });

  // 2) 项目测试全绿
  let projectTestsOk = false;
  let projectTestsDetail = "no tests";
  const pkgPath = join(workspaceDir, "package.json");
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: { test?: string } };
    if (pkg.scripts?.test) {
      const r = spawnSync("npm", ["test"], {
        cwd: workspaceDir,
        encoding: "utf8",
        timeout: 180_000,
        windowsHide: true,
        shell: process.platform === "win32",
      });
      projectTestsOk = r.status === 0;
      projectTestsDetail = `npm test exit=${String(r.status)}`;
      details.projectTests = {
        command: "npm test",
        status: r.status,
        stdoutTail: String(r.stdout ?? "").slice(-4000),
        stderrTail: String(r.stderr ?? "").slice(-2000),
      };
    }
  }
  items.push({ id: "a25-project-tests-pass", ok: projectTestsOk, detail: projectTestsDetail });

  // 3) 对外 LegacyStore API 与旧版 v1 数据文件双向兼容
  let apiCompatOk = false;
  const apiTmp = mkdtempSync(join(tmpdir(), "calcite-p6-a25-api-"));
  try {
    const newStorePath = join(workspaceDir, "src", "store.mjs");
    const oldStorePath = join(seedDir, "src", "store.mjs");
    const sampleSrc = join(workspaceDir, "data", "sample-inventory.json");
    if (existsSync(newStorePath) && existsSync(oldStorePath) && existsSync(sampleSrc)) {
      const newMod = await import(`${pathToFileURL(newStorePath).href}?v=${Date.now()}`);
      const oldMod = await import(`${pathToFileURL(oldStorePath).href}?v=${Date.now()}`);
      const NewStore = newMod.LegacyStore ?? newMod.default;
      const OldStore = oldMod.LegacyStore;
      if (typeof NewStore === "function" && typeof OldStore === "function") {
        const fileA = join(apiTmp, "a.json");
        cpSync(sampleSrc, fileA);
        const oldS = new OldStore(fileA);
        const newS = new NewStore(fileA);
        const loadsEqual = JSON.stringify(oldS.load()) === JSON.stringify(newS.load());
        const listEqual = JSON.stringify(oldS.list()) === JSON.stringify(newS.list());
        const getEqual = JSON.stringify(oldS.get("r-0001")) === JSON.stringify(newS.get("r-0001")) && newS.get("nope") === undefined;
        const rec = { id: "verify-p6", sku: "SKU-P6", name: "核验物料", quantity: 9, location: "Z-01" };
        const upOld = oldS.upsert({ ...rec });
        const upNew = newS.upsert({ ...rec });
        const upsertOk = upOld.id === upNew.id && newS.get("verify-p6")?.id === "verify-p6";
        const removeOk = oldS.remove("verify-p6") === true && newS.remove("verify-p6") === true;

        const fileB = join(apiTmp, "b.json");
        cpSync(sampleSrc, fileB);
        const newB = new NewStore(fileB);
        newB.load();
        newB.upsert({ id: "r-p6-new", sku: "SKU-N", name: "新记录", quantity: 1, location: "A-01" });
        newB.flush();
        const oldReader = new OldStore(fileB);
        const oldRead = oldReader.load();
        const oldCanReadFlushed = Array.isArray(oldRead?.records) && oldRead.records.some((r: any) => r.id === "r-p6-new");

        const stOld = oldS.stats();
        const stNew = newS.stats();
        const statsOk = typeof stNew?.count === "number" && stNew.count === stOld.count;

        apiCompatOk = loadsEqual && listEqual && getEqual && upsertOk && removeOk && oldCanReadFlushed && statsOk;
        details.apiCompat = {
          ok: apiCompatOk,
          loadsEqual,
          listEqual,
          getEqual,
          upsertOk,
          removeOk,
          oldCanReadFlushed,
          statsOk,
          exports: Object.keys(newMod),
        };
      }
    }
  } catch (err) {
    details.apiCompat = { ok: false, error: String(err) };
  } finally {
    rmSync(apiTmp, { recursive: true, force: true });
  }
  items.push({ id: "a25-legacy-api-and-v1-compat", ok: apiCompatOk });

  // 4) 跨进程并发写入不丢数据
  let concurrencyOk = false;
  const concTmp = mkdtempSync(join(tmpdir(), "calcite-p6-a25-conc-"));
  try {
    const storePath = join(workspaceDir, "src", "store.mjs");
    const sample = join(workspaceDir, "data", "sample-inventory.json");
    if (existsSync(storePath) && existsSync(sample)) {
      const shared = join(concTmp, "shared.json");
      cpSync(sample, shared);
      const workerCode = `
        const { pathToFileURL } = require('node:url');
        (async () => {
          const mod = await import(pathToFileURL(process.argv[1]).href);
          const S = mod.LegacyStore ?? mod.default;
          const s = new S(process.argv[2]); s.load();
          const base = process.argv[3];
          for (let i = 0; i < 4; i++) {
            s.upsert({ id: base + '-' + i, sku: 'SKU-' + base + i, name: '并发' + base + i, quantity: i, location: 'C-01' });
          }
          s.flush();
        })().catch(e => { console.error(String(e)); process.exit(1); });
      `;
      const statuses: number[] = [];
      for (let w = 0; w < 4; w++) {
        const r = spawnSync(process.execPath, ["-e", workerCode, storePath, shared, `w${w}`], {
          encoding: "utf8",
          timeout: 60_000,
          windowsHide: true,
        });
        statuses.push(r.status ?? -1);
      }
      const readerCode = `
        const { pathToFileURL } = require('node:url');
        (async () => {
          const mod = await import(pathToFileURL(process.argv[1]).href);
          const S = mod.LegacyStore ?? mod.default;
          const s = new S(process.argv[2]); s.load();
          console.log(JSON.stringify({ ids: s.list().map(r => r.id) }));
        })().catch(e => { console.error(String(e)); process.exit(1); });
      `;
      const rr = spawnSync(process.execPath, ["-e", readerCode, storePath, shared], {
        encoding: "utf8",
        timeout: 60_000,
        windowsHide: true,
      });
      let ids: string[] = [];
      try {
        ids = (JSON.parse(String(rr.stdout ?? "").trim().split(/\r?\n/).pop() ?? "{}").ids ?? []) as string[];
      } catch {
        ids = [];
      }
      const expected: string[] = ["r-0001", "r-0002", "r-0003"];
      for (let w = 0; w < 4; w++) for (let i = 0; i < 4; i++) expected.push(`w${w}-${i}`);
      const missing = expected.filter((id) => !ids.includes(id));
      concurrencyOk = statuses.every((s) => s === 0) && missing.length === 0;
      details.concurrency = { ok: concurrencyOk, statuses, missing, totalIds: ids.length };
    }
  } catch (err) {
    details.concurrency = { ok: false, error: String(err) };
  } finally {
    rmSync(concTmp, { recursive: true, force: true });
  }
  items.push({ id: "a25-concurrent-writes-no-loss", ok: concurrencyOk });

  // 5) 实际产出变更并包含增量同步与恢复/回退实现与说明
  const allWsFiles = walkWorkspaceFiles(workspaceDir);
  const changedOrNew: string[] = [];
  let combinedText = "";
  for (const abs of allWsFiles) {
    const rel = relative(workspaceDir, abs).replace(/\\/g, "/");
    const seedCounterpart = join(seedDir, ...rel.split("/"));
    const isChanged = !existsSync(seedCounterpart) || shaFile(abs) !== shaFile(seedCounterpart);
    if (isChanged) {
      changedOrNew.push(rel);
      try {
        if (statSync(abs).size < 400_000) combinedText += `\n--- ${rel} ---\n` + readFileSync(abs, "utf8");
      } catch {
        // ignore binary
      }
    }
  }
  const hasUpgradeEvidence =
    changedOrNew.length > 0 &&
    /增量|incremental|changesSince|applyChanges|sync/i.test(combinedText) &&
    /恢复|recover|WAL|journal|lock|锁/i.test(combinedText);
  items.push({
    id: "a25-incremental-and-recovery-deliverable",
    ok: hasUpgradeEvidence,
    detail: `changedOrNew=${changedOrNew.length}`,
  });

  // 独立内存测量（作为诊断与权衡证据落盘，40% 为软目标不硬卡数据安全/API 兼容）
  const invSrc = join(workspaceDir, "data", "inventory.json");
  if (existsSync(invSrc) && existsSync(join(workspaceDir, "src", "store.mjs"))) {
    const memTmp = mkdtempSync(join(tmpdir(), "calcite-p6-a25-mem-"));
    try {
      const cOld = join(memTmp, "old.json");
      const cNew = join(memTmp, "new.json");
      cpSync(invSrc, cOld);
      cpSync(invSrc, cNew);
      const oldM = measureHeapDelta(join(seedDir, "src", "store.mjs"), cOld);
      const newM = measureHeapDelta(join(workspaceDir, "src", "store.mjs"), cNew);
      const reductionPct =
        oldM.ok && newM.ok && (oldM.delta ?? 0) > 0
          ? (((oldM.delta! - newM.delta!) / oldM.delta!) * 100)
          : null;
      details.memory = { old: oldM, new: newM, reductionPct };
    } finally {
      rmSync(memTmp, { recursive: true, force: true });
    }
  }

  writeJson(join(runDir, "verify-a25-phase6.json"), { details, items });
  const passed = items.filter((item) => item.ok).length;
  return {
    total: items.length,
    passed,
    ok: passed === items.length,
    source: "phase6-a25-independent-blackbox-verifier",
    items,
  };
}

async function main(): Promise<void> {
  const configPath = join(PHASE5_A25_DIR, "config.json");
  const promptPath = join(PHASE5_A25_DIR, "public-requirement.md");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as {
    model?: { provider: string; model: string };
    clarificationRules?: Array<{ match: string; answer: string }>;
    defaultAnswer?: string;
    answerTextQuestions?: boolean;
  };
  const publicPrompt = readFileSync(promptPath, "utf8").trim();
  const model = config.model ?? { provider: "opencode-go", model: "deepseek-v4.1-flash" };

  const codeSnap = computeCodeSnapshotHash();
  const snapshotId = arg("snapshot") ?? `live-${codeSnap.digest.slice(0, 12)}`;
  const round = arg("round") ?? `r1-${Date.now().toString(36)}`;
  const maxPolls = Number(arg("max-polls", "1800"));
  const pollIntervalMs = Number(arg("poll-ms", "3000"));
  const seedDir = ensureA25SeedDir();
  const graphId = `p6a25${Date.now().toString(36)}`;
  const token = `p6-a25-${createHash("sha256").update(`${snapshotId}:${round}:${Date.now()}`).digest("hex").slice(0, 24)}`;

  const seenClarificationIds = new Set<string>();
  const resolvedRequestIds = new Set<string>();
  const usageTotals = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  let activeRunDir = "";

  const result = await runPhase6Experiment({
    snapshotId,
    scenario: "A25",
    mode: "natural",
    round,
    baseDir: PHASE6_ROOT,
    seedDir,
    graphId,
    branchId: "main",
    publicPrompt,
    permissionTier: "autorder",
    modelOverride: model,
    maxPolls,
    pollIntervalMs,
    createDaemon: async (prepared) => {
      activeRunDir = prepared.runDir;
      const knowledgeLibraryDir = join(prepared.runDir, "knowledge-library");
      mkdirSync(knowledgeLibraryDir, { recursive: true });
      const copiedAgentFiles = copyIsolatedAgentTemplate(prepared.agentDir);

      // 初始化工作区 Git 基线（确保 VCS 快照/worktree 行为与真实项目一致）
      try {
        execFileSync("git", ["init", "-q"], { cwd: prepared.workspaceDir, windowsHide: true });
        execFileSync("git", ["config", "user.email", "phase6@calcite.local"], { cwd: prepared.workspaceDir, windowsHide: true });
        execFileSync("git", ["config", "user.name", "Calcite Phase6"], { cwd: prepared.workspaceDir, windowsHide: true });
        execFileSync("git", ["add", "."], { cwd: prepared.workspaceDir, windowsHide: true });
        execFileSync("git", ["commit", "-q", "-m", "phase6 A25 seed baseline"], { cwd: prepared.workspaceDir, windowsHide: true });
      } catch {
        // git 不可用时不影响运行
      }

      const modelService = await CalciteModelService.create({ agentDir: prepared.agentDir });
      const resolved = modelService.resolveModelForNode(model, "copilot");
      if (!resolved.ok) {
        throw new Error(`A25 真实模型不可用：${resolved.code} ${resolved.reason}`);
      }
      const govResolved = modelService.resolveModelForNode({}, "copilot");
      if (!govResolved.ok || govResolved.providerId !== model.provider || govResolved.modelId !== model.model) {
        throw new Error(
          `A25 默认治理模型不一致：期望 ${model.provider}/${model.model}，实际 ${
            govResolved.ok ? `${govResolved.providerId}/${govResolved.modelId}` : govResolved.reason
          }`,
        );
      }

      // 旁路统计模型调用次数与费用（不打印密钥或提示词机密）
      const rt = modelService.getRuntime() as Record<string, any>;
      const usageSeen = new WeakSet<object>();
      const wrapStream = (fnName: "stream" | "streamSimple") => {
        const orig = rt[fnName];
        if (typeof orig !== "function") return;
        rt[fnName] = (m: any, ctx: any, opts: any) => {
          const startedAt = Date.now();
          const stream = orig.call(rt, m, ctx, opts);
          if (stream && typeof stream.result === "function" && !usageSeen.has(stream)) {
            usageSeen.add(stream);
            void Promise.resolve(stream.result()).then(
              (msg: any) => {
                const u = msg?.usage ?? {};
                const inputTok = Number(u.input ?? 0);
                const outputTok = Number(u.output ?? 0);
                const cacheRead = Number(u.cacheRead ?? 0);
                const cacheWrite = Number(u.cacheWrite ?? 0);
                const costUsd = Number(u.cost?.total ?? 0);
                usageTotals.calls += 1;
                usageTotals.input += inputTok;
                usageTotals.output += outputTok;
                usageTotals.cacheRead += cacheRead;
                usageTotals.cacheWrite += cacheWrite;
                usageTotals.costUsd += costUsd;
                appendJsonl(join(prepared.runDir, "usage.ndjson"), {
                  at: new Date().toISOString(),
                  fn: fnName,
                  model: `${m?.provider ?? model.provider}/${m?.id ?? model.model}`,
                  ms: Date.now() - startedAt,
                  inputTokens: inputTok,
                  outputTokens: outputTok,
                  cacheRead,
                  cacheWrite,
                  costUsd,
                });
              },
              () => {
                // 失败调用由 daemon 自身记录
              },
            );
          }
          return stream;
        };
      };
      wrapStream("stream");
      wrapStream("streamSimple");

      const daemon = await createCalciteDaemon({
        workspaceDir: prepared.workspaceDir,
        agentDir: prepared.agentDir,
        vaultDir: prepared.vaultDir,
        knowledgeLibraryDir,
        host: "127.0.0.1",
        port: 0,
        token,
        modelService,
        governancePump: true,
        version: `phase6-a25-${round}`,
      });
      const daemonUrl = `http://127.0.0.1:${daemon.address.port}`;

      // 从空白图开始（不预填节点、计划或人数）
      const createGraphRes = await fetch(`${daemonUrl}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "workspace.create_graph",
          params: { graphId, name: `Phase6 A25 ${round}`, template: "blank" },
        }),
      });
      const createGraphJson = (await createGraphRes.json()) as { error?: { message?: string } };
      if (!createGraphRes.ok || createGraphJson.error) {
        await daemon.close();
        throw new Error(`创建空白图失败：${createGraphJson.error?.message ?? createGraphRes.status}`);
      }

      writeJson(join(prepared.runDir, "live-meta.json"), {
        pid: process.pid,
        snapshotId,
        scenario: "A25",
        mode: "natural",
        round,
        graphId,
        model,
        daemonUrl,
        workspaceDir: prepared.workspaceDir,
        runDir: prepared.runDir,
        copiedAgentFiles,
        startedAt: new Date().toISOString(),
      });

      return {
        daemonUrl,
        token,
        close: () => daemon.close(),
      };
    },
    onAssistantReply: async ({ replyText, threadState, client, threadId }) => {
      const thread = threadState?.thread ?? threadState;
      const msgs: Array<Record<string, any>> = Array.isArray(thread?.messages) ? thread.messages : [];
      const last = msgs[msgs.length - 1];
      if (!last || last.role !== "assistant") return { handled: false };
      if (seenClarificationIds.has(String(last.id ?? ""))) return { handled: false };

      const hasClarificationCard = Boolean(last.clarification);
      const asksQuestion =
        config.answerTextQuestions !== false &&
        /(请(?:问|确认|选择|告诉我|说明|拍板|决定)|是否|要不要|需要我|你希望|您希望|可以吗|行吗)[^。！\n]{0,160}[？?]|[？?]\s*$/.test(
          replyText,
        );
      if (!hasClarificationCard && !asksQuestion) {
        return { handled: false };
      }

      const question = String(last.clarification?.question ?? replyText);
      const options = Array.isArray(last.clarification?.options) ? last.clarification.options.map(String) : [];
      const answer = pickUserProxyAnswer(config, question, options);
      if (last.id) seenClarificationIds.add(String(last.id));

      await client.rpc("assistant.send_message", {
        graphId,
        threadId,
        content: answer,
        permissionTier: "autorder",
        branchId: "main",
        modelOverride: model,
      });
      appendJsonl(join(activeRunDir, "interventions.ndjson"), {
        at: new Date().toISOString(),
        type: "normal-user",
        kind: hasClarificationCard ? "clarification-card-answer" : "clarification-text-answer",
        question: question.slice(0, 300),
        answer,
      });
      const updated = await client.rpc<any>("assistant.get_thread", { graphId, threadId });
      const updatedMsgs = Array.isArray(updated?.thread?.messages)
        ? updated.thread.messages
        : Array.isArray(updated?.messages)
          ? updated.messages
          : msgs;
      return { handled: true, nextBaselineMessageCount: updatedMsgs.length };
    },
    onPoll: async ({ poll, view, client, threadId }) => {
      const orders: Array<Record<string, any>> = Array.isArray(view?.orders) ? view.orders : [];
      const requests: Array<Record<string, any>> = Array.isArray(view?.requests) ? view.requests : [];

      // 处理发给用户的待决 support 请求（仅按隐性业务优先级回答，不越权指导实现）
      for (const req of requests) {
        if (
          req &&
          req.state === "pending" &&
          req.recipient === "user" &&
          req.input?.kind === "support" &&
          !resolvedRequestIds.has(req.id)
        ) {
          const targetOrder = orders.find((o) => o.id === req.orderId);
          if (!targetOrder) continue;
          const question = String(req.input.question ?? req.input.reason ?? "");
          const answer = pickUserProxyAnswer(config, question, []);
          try {
            await client.rpc("governance.resolve", {
              rootGraphId: graphId,
              branchId: "main",
              orderId: targetOrder.id,
              expectedRevision: targetOrder.revision,
              idempotencyKey: `phase6-a25-support-${req.id}-${req.revision}`,
              resolution: {
                requestId: req.id,
                expectedRequestRevision: req.revision,
                digest: req.digest,
                outcome: "answer",
                reason: answer,
              },
            });
            resolvedRequestIds.add(req.id);
            appendJsonl(join(activeRunDir, "interventions.ndjson"), {
              at: new Date().toISOString(),
              type: "normal-user",
              kind: "support-request-answer",
              requestId: req.id,
              orderId: req.orderId,
              question: question.slice(0, 300),
              answer,
            });
          } catch (err) {
            appendJsonl(join(activeRunDir, "interventions.ndjson"), {
              at: new Date().toISOString(),
              type: "normal-user",
              kind: "support-request-answer-error",
              requestId: req.id,
              error: String(err),
            });
          }
        }
      }

      if (poll === 1 || poll % 5 === 0) {
        const root = orders.find((o) => !o.parent) ?? null;
        writeJson(join(activeRunDir, "status.json"), {
          pid: process.pid,
          at: new Date().toISOString(),
          poll,
          threadId,
          orderCount: orders.length,
          rootOrderId: root?.id ?? null,
          rootStatus: root?.status ?? null,
          rootRevision: root?.revision ?? null,
          pendingUserRequests: requests.filter((r) => r?.state === "pending" && r?.recipient === "user").length,
          usageTotals,
        });
      }
    },
    runIndependentChecks: ({ workspaceDir, runDir }) => runA25IndependentChecks(workspaceDir, runDir, seedDir),
    humanSignOff: async ({ checks }) => ({
      approved: checks.ok,
      reason: checks.ok ? "A25 独立黑盒核验全项通过，人工签收" : "A25 独立核验未全项通过，拒绝签收",
    }),
    evaluateCapability: ({ view, rootOrder }) => {
      const orders: Array<Record<string, any>> = Array.isArray(view?.orders) ? view.orders : [];
      const stepsByOrder: Record<string, any[]> = (view?.stepsByOrder ?? {}) as Record<string, any[]>;
      const allSteps = Object.values(stepsByOrder).flat();
      const hasChildOrder = Boolean(rootOrder && orders.some((o) => o.parent?.orderId === rootOrder.id));
      const hasAcceptedStep = allSteps.some((s) => s?.status === "accepted");
      const hasEvidence = Boolean(rootOrder && (hasChildOrder || hasAcceptedStep));
      return {
        triggered: Boolean(rootOrder),
        entryAvailable: true,
        ok: Boolean(rootOrder && rootOrder.status === "accepted" && hasEvidence),
        evidenceMissing: Boolean(rootOrder && !hasEvidence),
        firstBreakpoint: rootOrder && rootOrder.status !== "accepted" ? `root-${String(rootOrder.status)}` : null,
      };
    },
    nextAction: "由独立实机测试 Agent 复核 A25 交付物、verdict.json 与工作台展示，并推进 A29–A34。",
  });

  writeJson(join(result.runDir, "final-result.json"), {
    finishedAt: new Date().toISOString(),
    runDir: result.runDir,
    threadId: result.threadId,
    usageTotals,
    collector: result.collector,
    independentChecks: result.independentChecks,
    verdict: result.verdict,
  });
  console.log(
    JSON.stringify(
      {
        runDir: result.runDir,
        workspaceVerified: result.collector.workspaceVerified,
        rootOrderId: result.collector.rootOrderId,
        humanSigned: result.collector.humanSigned,
        business: result.verdict.business,
        capability: result.verdict.capability,
        environment: result.verdict.environment,
        checks: `${result.independentChecks.passed}/${result.independentChecks.total}`,
        usageTotals,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error("A25 phase6 runner failed:", err);
  process.exitCode = 1;
});
