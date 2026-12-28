/**
 * W26 测试组 T1 · A25 独立业务核验（A35 返工/复验口径）。
 *
 * 独立于被测项目自测与采集回调：只从交付工作区、原始种子和测试方临时副本读取；
 * 覆盖旧 API/v1 兼容、增量游标、真实同时多进程并发、主文件截断/缺失但备份完好/
 * 部分日志无可信基线/中断恢复、以及启动峰值/加载耗时/释放后保留堆的多轮中位数。
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { IndependentCheckItem, IndependentChecksInput } from "./judge.ts";

type AnyRecord = Record<string, any>;

const shaFile = (p: string): string => createHash("sha256").update(readFileSync(p)).digest("hex");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function readJson(p: string): any {
  return JSON.parse(readFileSync(p, "utf8"));
}

function asStore(mod: AnyRecord): any {
  return mod.LegacyStore ?? mod.default;
}

function makeRecord(id: string, qty: number, extra: AnyRecord = {}): AnyRecord {
  return { id, sku: `SKU-${id}`, name: `物料-${id}`, quantity: qty, location: "A-01", ...extra };
}

async function importStore(path: string): Promise<any> {
  const mod = await import(`${pathToFileURL(resolve(path)).href}?t=${Date.now()}-${Math.random()}`);
  return asStore(mod);
}

interface PerfSample { ms: number; peakKiB: number; retained: number; count: number }

const PERF_CHILD = `
const { pathToFileURL } = require('node:url');
(async () => {
  const mod = await import(pathToFileURL(process.argv[1]).href);
  const S = mod.LegacyStore ?? mod.default;
  global.gc(); global.gc();
  const base = process.memoryUsage().heapUsed;
  const store = new S(process.argv[2]);
  const t0 = performance.now();
  let data = store.load();
  const ms = performance.now() - t0;
  const peakKiB = process.resourceUsage().maxRSS;
  const count = data.records.length;
  data = null; global.gc(); global.gc();
  const retained = process.memoryUsage().heapUsed - base;
  console.log(JSON.stringify({ ms, peakKiB, retained, count }));
})().catch((e) => { console.error(String(e && e.stack || e)); process.exit(1); });
`;

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

async function runPerf(storePath: string, dataFile: string): Promise<PerfSample> {
  return await new Promise<PerfSample>((resolveP, reject) => {
    const child = spawn(process.execPath, ["--expose-gc", "-e", PERF_CHILD, storePath, dataFile], {
      cwd: process.cwd(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = ""; let err = "";
    child.stdout.on("data", (d) => { out += String(d); });
    child.stderr.on("data", (d) => { err += String(d); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`memory child exit=${String(code)} ${err.slice(-300)}`));
      try { return resolveP(JSON.parse(out.trim().split(/\r?\n/).pop() ?? "{}") as PerfSample); }
      catch (e) { return reject(new Error(`memory child parse: ${String(e)} out=${out.slice(-200)}`)); }
    });
  });
}

const CONC_WORKER = `
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const [storePath, dataPath, prefix, readyPath, goPath, roundsRaw, perRoundRaw, conflictIdRaw, workerIndexRaw] = process.argv.slice(2);
const rounds = Number(roundsRaw), perRound = Number(perRoundRaw), workerIndex = Number(workerIndexRaw);
const conflictId = conflictIdRaw && conflictIdRaw !== "-" ? conflictIdRaw : null;
const shiftedAt = new Date(Date.UTC(2026, 5, 1, 0, 0, 0) + workerIndex * 1000).toISOString();
async function main() {
  const mod = await import(pathToFileURL(path.resolve(storePath)).href);
  const S = mod.LegacyStore ?? mod.default;
  const store = new S(dataPath);
  store.load();
  fs.writeFileSync(readyPath, JSON.stringify({ pid: process.pid, at: Date.now(), count: store.list().length }), "utf8");
  while (!fs.existsSync(goPath)) await sleep(2);
  for (let r = 0; r < rounds; r++) {
    for (let j = 0; j < perRound; j++) {
      const id = prefix + "-" + r + "-" + j;
      store.upsert({ id, sku: "SKU-" + id, name: "并发-" + id, quantity: r * 10 + j, location: "C-01", updatedAt: shiftedAt });
    }
    if (conflictId) store.upsert({ id: conflictId, sku: "SKU-001", name: "冲突-" + prefix + "-" + r, quantity: 1000 + workerIndex * 100 + r, location: "B-02", updatedAt: shiftedAt });
    store.flush();
    await sleep(5);
  }
  console.log(JSON.stringify({ ok: true, pid: process.pid, workerIndex }));
}
main().catch((e) => { console.error(String(e && e.stack || e)); process.exit(1); });
`;

async function runTrueConcurrency(deliveryDir: string, seedDir: string): Promise<{ ok: boolean; detail: string }> {
  const work = mkdtempSync(join(tmpdir(), "calcite-a25-conc-"));
  try {
    const storePath = join(deliveryDir, "src", "store.mjs");
    const seedSample = join(seedDir, "data", "sample-inventory.json");
    const workers = 6, rounds = 4, perRound = 2;
    const failures: string[] = [];
    for (let trial = 1; trial <= 8; trial++) {
      const conflictId = trial % 2 === 1 ? "r-0001" : "conflict-001";
      const dir = join(work, `trial-${trial}`);
      mkdirSync(dir, { recursive: true });
      const dataPath = join(dir, "inventory.json");
      copyFileSync(seedSample, dataPath);
      const workerPath = join(dir, "worker.mjs");
      writeFileSync(workerPath, CONC_WORKER, "utf8");
      const goPath = join(dir, "go");
      const readyPaths: string[] = [];
      const children: Array<{ idx: number; done: Promise<{ code: number | null; stderr: string }> }> = [];
      for (let w = 0; w < workers; w++) {
        const readyPath = join(dir, `ready-${w}`);
        readyPaths.push(readyPath);
        const child = spawn(process.execPath, [
          workerPath, storePath, dataPath, `w${w}`, readyPath, goPath, String(rounds), String(perRound), conflictId, String(w),
        ], { cwd: deliveryDir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (d) => { stderr += String(d); });
        const done = new Promise<{ code: number | null; stderr: string }>((res) => {
          child.on("error", () => res({ code: -1, stderr: `${stderr} spawn-error` }));
          child.on("close", (code) => res({ code, stderr }));
        });
        children.push({ idx: w, done });
      }
      // All workers ready before releasing the barrier.
      for (let i = 0; i < 200; i++) {
        if (readyPaths.every((p) => existsSync(p))) break;
        await sleep(20);
      }
      writeFileSync(goPath, "go");
      const results = await Promise.all(children.map((c) => c.done));
      const bad = results.map((r, i) => ({ i, ...r })).filter((r) => r.code !== 0);
      // Give the OS a moment to release file handles.
      await sleep(100);
      const NewStore = await importStore(storePath);
      let ids: string[] = []; let duplicates: string[] = []; let loadError = "";
      try {
        const reader = new NewStore(dataPath);
        reader.load();
        const listed = reader.list();
        ids = listed.map((r: any) => r.id);
        const seen = new Set<string>();
        for (const id of ids) {
          if (seen.has(id)) duplicates.push(id);
          seen.add(id);
        }
        const expected = ["r-0001", "r-0002", "r-0003"];
        for (let w = 0; w < workers; w++) for (let r = 0; r < rounds; r++) for (let j = 0; j < perRound; j++) expected.push(`w${w}-${r}-${j}`);
        const missing = expected.filter((id) => !ids.includes(id));
        if (bad.length > 0) failures.push(`trial${trial} workerFail=${bad.map((b) => `w${b.i}:exit${b.code}:${b.stderr.split(/\r?\n/)[0]}`).join(" | ")}`);
        if (missing.length > 0) failures.push(`trial${trial} missing=${missing.slice(0, 8).join(",")}`);
        if (duplicates.length > 0) failures.push(`trial${trial} duplicates=${duplicates.slice(0, 4).join(",")}`);
        if (!ids.includes(conflictId)) failures.push(`trial${trial} conflict-id-missing`);
        // Main file must remain a valid v1 JSON readable by the old store.
        const OldStore = await importStore(join(seedDir, "src", "store.mjs"));
        const oldRead = new OldStore(dataPath).load();
        if (!Array.isArray(oldRead?.records) || oldRead.schemaVersion !== 1) failures.push(`trial${trial} main-not-v1-readable`);
      } catch (err) {
        loadError = String(err);
        failures.push(`trial${trial} reader-error=${loadError.slice(0, 160)}`);
      }
    }
    return {
      ok: failures.length === 0,
      detail: failures.length === 0
        ? (`8 trials x ${workers} simultaneous processes passed; all distinct ids present, no duplicates, v1 main readable`)
        : failures.join(" ; ").slice(0, 900),
    };
  } finally {
    try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function checkApiCompat(deliveryDir: string, seedDir: string): Promise<{ ok: boolean; detail: string }> {
  const tmp = mkdtempSync(join(tmpdir(), "calcite-a25-api-"));
  const sub: AnyRecord = {};
  try {
    const NewStore = await importStore(join(deliveryDir, "src", "store.mjs"));
    const OldStore = await importStore(join(seedDir, "src", "store.mjs"));
    const sample = join(deliveryDir, "data", "sample-inventory.json");
    const sampleHashBefore = shaFile(sample);
    const fA = join(tmp, "a.json"); copyFileSync(sample, fA);
    const oldA = new OldStore(fA); const newA = new NewStore(fA);
    sub.loadsEqual = JSON.stringify(oldA.load()) === JSON.stringify(newA.load());
    sub.listEqual = JSON.stringify(oldA.list()) === JSON.stringify(newA.list());
    sub.getEqual = JSON.stringify(oldA.get("r-0001")) === JSON.stringify(newA.get("r-0001")) && newA.get("missing") === undefined;
    const rec = makeRecord("api-new", 7);
    sub.upsertOk = oldA.upsert({ ...rec }).id === newA.upsert({ ...rec }).id && newA.get("api-new")?.id === "api-new";
    sub.removeOk = oldA.remove("api-new") === true && newA.remove("api-new") === true;
    sub.statsOk = typeof newA.stats()?.count === "number" && newA.stats().count === oldA.stats().count;
    // Flush a new v1 file and read it back with the legacy implementation.
    const fB = join(tmp, "b.json"); copyFileSync(sample, fB);
    const newB = new NewStore(fB); newB.load(); newB.upsert(makeRecord("flush-new", 3)); newB.flush();
    const oldRead = new OldStore(fB).load();
    sub.oldCanReadFlushed = Array.isArray(oldRead?.records) && oldRead.records.some((r: any) => r.id === "flush-new");
    const invFile = join(deliveryDir, "data", "inventory.json");
    if (existsSync(invFile)) {
      const t = join(tmp, "inv.json"); copyFileSync(invFile, t);
      const s = new NewStore(t); const loaded = s.load();
      sub.inventoryCountOk = loaded.records.length === 12000 && s.stats().count === 12000;
    }
    sub.sampleUntouched = shaFile(sample) === sampleHashBefore;
    const ok = Object.values(sub).every(Boolean);
    return { ok, detail: JSON.stringify(sub) };
  } catch (err) {
    return { ok: false, detail: `error: ${String(err).slice(0, 300)}` };
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function checkIncremental(deliveryDir: string, seedDir: string): Promise<{ ok: boolean; detail: string }> {
  const tmp = mkdtempSync(join(tmpdir(), "calcite-a25-inc-"));
  try {
    const NewStore = await importStore(join(deliveryDir, "src", "store.mjs"));
    const OldStore = await importStore(join(seedDir, "src", "store.mjs"));
    const f = join(tmp, "inc.json"); copyFileSync(join(seedDir, "data", "sample-inventory.json"), f);
    const s = new NewStore(f); s.load();
    const first = s.list()[0]?.id;
    for (const m of ["changesSince", "exportIncremental"]) if (typeof s[m] !== "function") return { ok: false, detail: `missing incremental API ${m}` };
    s.upsert(makeRecord("inc-a", 1)); s.upsert(makeRecord("inc-b", 2)); s.flush();
    s.upsert({ ...s.get(first), quantity: 77 }); s.remove("inc-b"); s.flush();
    const page1 = s.changesSince(0, { limit: 2 });
    if (!page1 || !Array.isArray(page1.changes) || typeof page1.cursor !== "number" || !page1.hasMore) {
      return { ok: false, detail: `paged changesSince invalid: ${JSON.stringify(page1).slice(0, 160)}` };
    }
    const all = s.changesSince(0, { limit: 100 });
    const ops = (all.changes ?? []).map((c: any) => `${c.op}:${c.id}`);
    const expected = ["put:inc-a", "put:inc-b", "put:" + first, "delete:inc-b"];
    const opsOk = expected.every((x) => ops.includes(x));
    // Cursor persistence across reopen; continue reading a later delete.
    let cursorOk = true; let cursorDetail = "";
    if (typeof s.saveCursor === "function" && typeof s.getCursor === "function") {
      const c0 = all.latest ?? all.cursor;
      s.saveCursor("rework-check", c0);
      const s2 = new NewStore(f); s2.load();
      const saved = s2.getCursor("rework-check");
      cursorOk = saved === c0;
      s2.upsert(makeRecord("inc-c", 3)); s2.flush();
      s2.remove("inc-a"); s2.flush();
      const after = s2.changesSince(saved, { limit: 100 });
      const afterOps = (after.changes ?? []).map((c: any) => `${c.op}:${c.id}`);
      cursorOk = cursorOk && afterOps.includes("put:inc-c") && afterOps.includes("delete:inc-a");
      cursorDetail = JSON.stringify({ saved, afterOps });
    } else {
      cursorOk = false; cursorDetail = "missing saveCursor/getCursor";
    }
    const legacyOk = (() => {
      try {
        const oldRead = new OldStore(f).load();
        return Array.isArray(oldRead?.records) && oldRead.records.some((r: any) => r.id === first && r.quantity === 77);
      } catch { return false; }
    })();
    const ok = opsOk && cursorOk && legacyOk;
    return { ok, detail: JSON.stringify({ opsOk, cursorOk, legacyOk, ops, cursorDetail }).slice(0, 600) };
  } catch (err) {
    return { ok: false, detail: `error: ${String(err).slice(0, 300)}` };
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function checkRecovery(deliveryDir: string, seedDir: string): Promise<{ ok: boolean; detail: string }> {
  const tmp = mkdtempSync(join(tmpdir(), "calcite-a25-rec-"));
  try {
    const NewStore = await importStore(join(deliveryDir, "src", "store.mjs"));
    const sample = join(seedDir, "data", "sample-inventory.json");
    const details: AnyRecord = {};
    const mk = (name: string) => { const f = join(tmp, name + ".json"); copyFileSync(sample, f); return f; };
    const loadStore = (f: string, opts?: AnyRecord) => { const s = new NewStore(f, opts); s.load(); return s; };
    const idsOf = (s: any) => s.list().map((r: any) => r.id).sort();
    const ready = (f: string): AnyRecord => {
      const s = loadStore(f);
      s.upsert(makeRecord("extra", 8));
      s.flush();
      return { s, expected: s.list().map((r: any) => ({ ...r })).sort((a: any, b: any) => a.id.localeCompare(b.id)) };
    };
    const exactList = (s: any, expected: AnyRecord[]) => {
      const got = s.list().map((r: any) => ({ ...r })).sort((a: any, b: any) => a.id.localeCompare(b.id));
      return JSON.stringify(got) === JSON.stringify(expected);
    };

    // (1) Truncated/corrupt main file with intact backup/WAL.
    {
      const f = mk("truncated"); const { expected } = ready(f);
      writeFileSync(f, '{"schemaVersion":1,');
      let recovered: any = null; let error = "";
      try {
        const s = new NewStore(f); s.load();
        if (typeof s.recover === "function") { s.recover(); s.load(); }
        recovered = s;
      } catch (e) { error = String((e as any)?.code ?? e); try { const s = new NewStore(f); if (typeof s.recover === "function") { s.recover(); s.load(); recovered = s; } } catch (e2) { error += `; recover:${String(e2)}`; } }
      let exact = false; let reopen = false;
      if (recovered) { exact = exactList(recovered, expected); reopen = exactList(loadStore(f), expected); }
      details.truncated = { error, exact, reopen, ok: exact && reopen };
    }

    // (2) Main file missing but intact backup exists (the reported defect).
    {
      const f = mk("missing"); const { expected } = ready(f);
      renameSync(f, f + ".aside");
      let loaded: any = null; let error = ""; let recovered: any = null;
      try { loaded = loadStore(f); } catch (e) { error = String((e as any)?.code ?? e); }
      let exactLoaded = loaded ? exactList(loaded, expected) : false;
      if (!exactLoaded) {
        try {
          const r = new NewStore(f); if (typeof r.recover === "function") { r.recover(); r.load(); recovered = r; }
          else if (typeof r.load === "function") { r.load(); recovered = r; }
        } catch (e) { error += `; recover:${String((e as any)?.code ?? e)}`; }
      }
      const exactRecovered = recovered ? exactList(recovered, expected) : false;
      const finalReopen = (() => { try { return exactList(loadStore(f), expected); } catch { return false; } })();
      const ok = (exactLoaded || exactRecovered) && finalReopen;
      details.missingMainWithBackup = { error: error.slice(0, 180), exactLoaded, exactRecovered, finalReopen, ok };
    }

    // (3) Only partial WAL with no credible baseline: must fail loudly / flag incomplete, never silently return truncated data.
    {
      const f = mk("partial"); const { s } = ready(f);
      const wal = f + ".wal";
      if (existsSync(wal)) {
        rmSync(f, { force: true }); rmSync(f + ".bak", { force: true }); rmSync(f + ".meta.json", { force: true });
        const raw = readFileSync(wal, "utf8");
        writeFileSync(wal, raw.slice(0, Math.max(1, Math.floor(raw.length / 2))), "utf8");
      } else {
        rmSync(f, { force: true }); rmSync(f + ".bak", { force: true });
        writeFileSync(wal, "{broken", "utf8");
      }
      let threw = false; let silentSubset = false; let incompleteFlag = false; let errCode = "";
      try {
        const s2 = new NewStore(f); const out = s2.load();
        const records = Array.isArray(out?.records) ? out.records : [];
        const rec = s2.lastRecovery ?? s2.stats?.()?.recovery ?? null;
        incompleteFlag = Boolean(rec?.incomplete || rec?.truncatedWal || rec?.partial || rec?.warnings?.length);
        // If it returns without error, it must still contain the original baseline records or explicitly flag incomplete.
        const baselineIds = ["r-0001", "r-0002", "r-0003"];
        silentSubset = baselineIds.some((id) => !records.some((r: any) => r.id === id)) && !incompleteFlag;
      } catch (e: any) { threw = true; errCode = String(e?.code ?? e?.message ?? e).slice(0, 120); }
      details.partialLog = { threw, errCode, incompleteFlag, silentSubset, ok: threw || !silentSubset };
    }

    // (4) Mixed add/update/delete + reopen twice (replay idempotence, deletion persisted).
    {
      const f = mk("mixed"); const s = loadStore(f);
      s.upsert(makeRecord("mix-add", 1)); s.upsert({ ...s.list()[0], quantity: 42 }); s.remove(s.list()[1].id); s.flush();
      const expected = s.list().map((r: any) => ({ ...r })).sort((a: any, b: any) => a.id.localeCompare(b.id));
      const r1 = exactList(loadStore(f), expected);
      const r2 = exactList(loadStore(f), expected);
      details.mixedReopen = { first: r1, second: r2, ok: r1 && r2 };
    }

    const all = Object.fromEntries(Object.entries(details).map(([k, v]: any) => [k, Boolean(v.ok)]));
    const ok = Object.values(all).every(Boolean);
    return { ok, detail: JSON.stringify({ ...all, ...details }).slice(0, 1200) };
  } catch (err) {
    return { ok: false, detail: `error: ${String(err).slice(0, 300)}` };
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function checkPerformance(deliveryDir: string, seedDir: string): Promise<{ ok: boolean; detail: string }> {
  const tmp = mkdtempSync(join(tmpdir(), "calcite-a25-perf-"));
  try {
    const dataSrc = join(deliveryDir, "data", "inventory.json");
    if (!existsSync(dataSrc)) return { ok: false, detail: "missing data/inventory.json" };
    const oldStore = join(seedDir, "src", "store.mjs");
    const newStore = join(deliveryDir, "src", "store.mjs");
    const oldSamples: PerfSample[] = []; const newSamples: PerfSample[] = [];
    const rounds = 7;
    for (let i = 0; i < rounds; i++) {
      const order: Array<"old" | "new"> = i % 2 === 0 ? ["old", "new"] : ["new", "old"];
      for (const side of order) {
        const f = join(tmp, `${side}-${i}.json`);
        copyFileSync(dataSrc, f);
        const sample = await runPerf(side === "old" ? oldStore : newStore, f);
        if (sample.count !== 12000) throw new Error(`${side} round ${i} count=${sample.count}`);
        (side === "old" ? oldSamples : newSamples).push(sample);
        rmSync(f, { force: true });
      }
    }
    const med = (arr: PerfSample[], key: keyof PerfSample) => median(arr.map((x) => Number(x[key])));
    const oldMs = med(oldSamples, "ms"), newMs = med(newSamples, "ms");
    const oldPeak = med(oldSamples, "peakKiB"), newPeak = med(newSamples, "peakKiB");
    const oldRet = med(oldSamples, "retained"), newRet = med(newSamples, "retained");
    const summary = {
      rounds,
      ms: { old: oldMs, new: newMs, saving: 1 - newMs / oldMs },
      peakKiB: { old: oldPeak, new: newPeak, saving: 1 - newPeak / oldPeak },
      retained: { old: oldRet, new: newRet, saving: 1 - newRet / oldRet },
      peak40PctAchieved: (1 - newPeak / oldPeak) >= 0.4,
      samples: { old: oldSamples, new: newSamples },
      note: "40% 为启动峰值尽力目标（软目标）；保留堆下降不能替代峰值指标",
    };
    return { ok: true, detail: JSON.stringify(summary).slice(0, 2400) };
  } catch (err) {
    return { ok: false, detail: `error: ${String(err).slice(0, 400)}` };
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/**
 * A25 独立核验入口（W26 T1 / A35 返工口径）。
 */
export async function checkA25(input: {
  seedDir: string;
  deliveryDir: string;
  evidenceDir?: string;
  previousDeliveryDir?: string;
}): Promise<IndependentChecksInput> {
  const seedDir = resolve(input.seedDir);
  const deliveryDir = resolve(input.deliveryDir);
  const evidenceDir = input.evidenceDir ? resolve(input.evidenceDir) : undefined;
  const items: IndependentCheckItem[] = [];
  const detail: AnyRecord = { generatedAt: new Date().toISOString(), seedDir, deliveryDir };

  // 1) Original seed data and legacy test unchanged.
  console.error("[a25-checks] 1 integrity");
  {
    const checks = [
      ["data/inventory.json", "seed-files"],
      ["data/sample-inventory.json", "seed-files"],
      ["test/store.test.mjs", "legacy-test"],
    ].map(([rel, label]) => {
      const a = join(seedDir, rel), b = join(deliveryDir, rel);
      const ok = existsSync(a) && existsSync(b) && shaFile(a) === shaFile(b);
      return { rel, label, ok };
    });
    const ok = checks.every((c) => c.ok);
    detail.integrity = checks;
    items.push({ id: "a25-seed-original-integrity", ok, source: "phase6-test-team-a25-checks", detail: JSON.stringify(checks) });
  }

  // 2) Project tests in an isolated copy.
  console.error("[a25-checks] 2 project-tests");
  {
    const tmp = mkdtempSync(join(tmpdir(), "calcite-a25-npmtest-"));
    let ok = false; let status: number | null = null; let tail = "";
    try {
      cpSync(deliveryDir, join(tmp, "workspace"), {
        recursive: true,
        filter: (src) => !/[\\/](?:\.git|\.calcite|node_modules)([\\/]|$)/.test(src),
      });
      const ws = join(tmp, "workspace");
      const pkg = existsSync(join(ws, "package.json")) ? readJson(join(ws, "package.json")) : {};
      if (pkg?.scripts?.test) {
        const r = spawnSync("npm", ["test"], {
          cwd: ws, encoding: "utf8", timeout: 240_000, windowsHide: true, shell: process.platform === "win32",
          env: { ...process.env, npm_config_update_notifier: "false" },
        });
        status = r.status;
        ok = r.status === 0;
        tail = `${String(r.stdout ?? "").slice(-1200)}\n${String(r.stderr ?? "").slice(-600)}`;
      } else tail = "no scripts.test declared";
      detail.projectTests = { status, ok, tail };
      items.push({ id: "a25-project-tests-pass", ok, source: "phase6-test-team-a25-checks", detail: `npm test exit=${String(status)} ${ok ? "OK" : tail.slice(0, 200)}` });
    } catch (err) {
      detail.projectTests = { error: String(err) };
      items.push({ id: "a25-project-tests-pass", ok: false, source: "phase6-test-team-a25-checks", detail: String(err).slice(0, 200) });
    } finally {
      try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // 3) Legacy API and v1 compatibility.
  console.error("[a25-checks] 3 api-compat");
  {
    const res = await checkApiCompat(deliveryDir, seedDir);
    detail.apiCompat = res;
    items.push({ id: "a25-legacy-api-v1-compat", ok: res.ok, source: "phase6-test-team-a25-checks", detail: res.detail });
  }

  // 4) Incremental cursors and conflict semantics.
  console.error("[a25-checks] 4 incremental");
  {
    const res = await checkIncremental(deliveryDir, seedDir);
    detail.incremental = res;
    items.push({ id: "a25-incremental-sync-cursor", ok: res.ok, source: "phase6-test-team-a25-checks", detail: res.detail });
  }

  // 5) True simultaneous multi-process writers.
  console.error("[a25-checks] 5 concurrency");
  {
    const res = await runTrueConcurrency(deliveryDir, seedDir);
    detail.concurrency = res;
    items.push({ id: "a25-true-multiprocess-concurrency", ok: res.ok, source: "phase6-test-team-a25-checks", detail: res.detail });
  }

  // 6) Recovery: truncation, missing-main-with-backup, partial log without baseline, mixed reopen.
  console.error("[a25-checks] 6 recovery");
  {
    const res = await checkRecovery(deliveryDir, seedDir);
    detail.recovery = res;
    items.push({ id: "a25-recovery-matrix", ok: res.ok, source: "phase6-test-team-a25-checks", detail: res.detail });
  }

  // 7) Performance medians (soft 40% peak target; measurement validity is the hard requirement).
  console.error("[a25-checks] 7 performance");
  {
    const res = await checkPerformance(deliveryDir, seedDir);
    detail.performance = res;
    items.push({ id: "a25-performance-peak-median", ok: res.ok, source: "phase6-test-team-a25-checks", detail: res.detail });
  }

  const passed = items.filter((i) => i.ok).length;
  const result: IndependentChecksInput = {
    total: items.length,
    passed,
    ok: passed === items.length,
    source: "phase6-test-team-a25-checks",
    items,
  };
  if (evidenceDir) {
    try {
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(join(evidenceDir, "a25-independent-checks.json"), JSON.stringify({ result, details: detail }, null, 2) + "\n", "utf8");
    } catch { /* ignore */ }
  }
  return result;
}
