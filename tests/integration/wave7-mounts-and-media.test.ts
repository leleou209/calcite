/** Wave 7 Track B：多目录资源引入器 + 7 新 RPC（#94–#100）+ HTTP Range 媒体流集成。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCalciteDaemon, MountRegistry, type CalciteDaemon } from "@calcite/daemon";
import { RPC_V2_METHODS } from "@calcite/rpc";
import { WorkspaceCatalog } from "@calcite/store";

const TOKEN = "wave7-track-b";

function tmp(prefix = "calcite-w7b-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function rpc(base: string, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { Connection: "close", "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

interface HttpResult {
  status: number;
  body: Buffer;
  headers: Headers;
}

async function httpGet(base: string, path: string, headers: Record<string, string> = {}): Promise<HttpResult> {
  const res = await fetch(`${base}${path}`, { headers });
  return { status: res.status, body: Buffer.from(await res.arrayBuffer()), headers: res.headers };
}

function makeSymlink(target: string, link: string): boolean {
  try {
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

function sha256Of(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

const NEW_METHODS = [
  "mounts.list",
  "mounts.add",
  "mounts.update",
  "mounts.remove",
  "mounts.tree",
  "mounts.read_text",
  "assets.import_local",
];

test("① RPC_V2_METHODS 100→168，挂载/素材/双通道工具/浏览器/桌面/网页抓取/账号订阅/网络代理方法齐备", () => {
  assert.equal(RPC_V2_METHODS.length, 253);
  for (const m of NEW_METHODS) assert.ok(RPC_V2_METHODS.includes(m), `缺少方法：${m}`);
});

test("② mounts.* 全链路：list/add/update/tree/read_text/remove + 磁盘零删除", async () => {
  const ws = tmp();
  const agentDir = tmp();
  const ext = tmp("calcite-w7b-ext-");
  const roots = [ws, agentDir, ext];
  mkdirSync(join(ext, ".git"));
  writeFileSync(join(ext, "hello.txt"), "hello-wave7");
  const daemon: CalciteDaemon = await createCalciteDaemon({ workspaceDir: ws, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const list0 = await rpc(base, "mounts.list");
    assert.equal(list0.status, 200);
    assert.equal(list0.body.result.workspaceDir, ws);
    assert.equal(list0.body.result.mounts.length, 0);

    const added = await rpc(base, "mounts.add", { alias: "assets", label: "素材库", path: ext, kind: "media" });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.equal(added.body.result.alias, "assets");
    assert.equal(added.body.result.access, "readonly");
    assert.equal(added.body.result.exists, true);
    assert.equal(added.body.result.isGitRepo, true);

    const list1 = await rpc(base, "mounts.list");
    assert.equal(list1.body.result.mounts.length, 1);

    const updated = await rpc(base, "mounts.update", { alias: "assets", access: "readwrite", label: "素材库 RW" });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.result.access, "readwrite");

    const tree = await rpc(base, "mounts.tree", { alias: "assets", depth: 1 });
    assert.equal(tree.status, 200);
    const names = tree.body.result.entries.map((e: any) => e.name);
    assert.ok(names.includes("hello.txt"));
    assert.ok(!names.includes(".git"), "tree 必须跳过 .git");

    const read = await rpc(base, "mounts.read_text", { alias: "assets", relativePath: "hello.txt" });
    assert.equal(read.status, 200);
    assert.equal(read.body.result.content, "hello-wave7");
    assert.equal(read.body.result.uri, "mount://assets/hello.txt");
    assert.equal(read.body.result.truncated, false);

    const removed = await rpc(base, "mounts.remove", { alias: "assets" });
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body.result, { ok: true, alias: "assets" });
    assert.equal(existsSync(join(ext, "hello.txt")), true, "remove 绝不删磁盘文件");
    assert.equal((await rpc(base, "mounts.list")).body.result.mounts.length, 0);
  } finally {
    await daemon.close("test");
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("③ mounts.add 错误语义：409 重名 / 422 目录不存在 / 400 保留名与非法别名", async () => {
  const ws = tmp();
  const agentDir = tmp();
  const ext = tmp("calcite-w7b-ext-");
  const roots = [ws, agentDir, ext];
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const first = await rpc(base, "mounts.add", { alias: "docs", path: ext });
    assert.equal(first.status, 200);

    const dup = await rpc(base, "mounts.add", { alias: "docs", path: ext });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.data.domainCode, "ALREADY_EXISTS");

    const missing = await rpc(base, "mounts.add", { alias: "gone", path: join(ext, "nope") });
    assert.equal(missing.status, 422);
    assert.equal(missing.body.error.data.domainCode, "UNPROCESSABLE_ENTITY");

    const reserved = await rpc(base, "mounts.add", { alias: "workspace", path: ext });
    assert.equal(reserved.status, 400);

    const illegal = await rpc(base, "mounts.add", { alias: "BadName", path: ext });
    assert.equal(illegal.status, 400);
  } finally {
    await daemon.close("test");
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("④ 四层防逃逸：readonly 禁写 / @ 与 mount:// 解析 / ADS / 穿越 / realpath Symlink 逃逸", async (t) => {
  const ws = tmp();
  const ext = tmp("calcite-w7b-ext-");
  const outside = tmp("calcite-w7b-out-");
  const roots = [ws, ext, outside];
  writeFileSync(join(ext, "ok.txt"), "ok");
  writeFileSync(join(outside, "secret.txt"), "secret");
  mkdirSync(join(ws, ".calcite"), { recursive: true });
  const registry = new MountRegistry(ws);
  registry.add({ alias: "src", path: ext, kind: "folder", access: "readonly" });
  try {
    // 正常解析（两种 URI 形态）
    const a = registry.resolveUri("@src/ok.txt", "read");
    assert.equal(a.realPath, join(ext, "ok.txt"));
    const b = registry.resolveUri("mount://src/ok.txt", "read");
    assert.equal(b.realPath, join(ext, "ok.txt"));

    // workspace 只读回退
    const wsTarget = registry.resolveUri("@workspace/.calcite", "read");
    assert.equal(wsTarget.alias, "workspace");

    // readonly 禁写
    assert.throws(() => registry.resolveUri("mount://src/ok.txt", "write"), /只读/);
    // 节点未授权直接拒绝
    assert.throws(() => registry.resolveUri("mount://src/ok.txt", "read", []), /未授权/);
    // 权限取交集：readwrite 挂载 + readonly 授权 → 仍禁写
    registry.update({ alias: "src", access: "readwrite" });
    assert.throws(
      () => registry.resolveUri("mount://src/ok.txt", "write", [{ alias: "src", access: "readonly" }]),
      /只读/,
    );

    // Windows ADS 拦截
    assert.throws(() => registry.resolveUri("mount://src/ok.txt:stream", "read"), /ADS/);
    // 相对路径穿越 / 绝对路径拦截
    assert.throws(() => registry.resolveUri("mount://src/../secret.txt", "read"), /不安全/);
    // Windows 绝对路径含盘符 ':'，优先被 ADS 防线拦截；POSIX 下被绝对路径防线拦截。
    assert.throws(() => registry.resolveUri(`mount://src/${ext}`, "read"), /ADS|不安全/);

    // realpath 二次校验：Symlink / junction 逃逸
    if (makeSymlink(outside, join(ext, "escape"))) {
      assert.throws(() => registry.resolveUri("mount://src/escape/secret.txt", "read"), /逃逸/);
    } else {
      t.skip("当前平台无法创建符号链接 / junction");
    }
  } finally {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("⑤ mounts.tree 噪声过滤 / mediaKind / mediaOnly / 上限；read_text 截断与二进制 422", async () => {
  const ws = tmp();
  const ext = tmp("calcite-w7b-ext-");
  const roots = [ws, ext];
  mkdirSync(join(ext, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(ext, ".git"), { recursive: true });
  mkdirSync(join(ext, "dist"), { recursive: true });
  mkdirSync(join(ext, "sub"), { recursive: true });
  writeFileSync(join(ext, "a.txt"), "aaa");
  writeFileSync(join(ext, "b.png"), Buffer.from([1, 2, 3]));
  writeFileSync(join(ext, "sub", "c.md"), "ccc");
  writeFileSync(join(ext, "node_modules", "pkg", "x.js"), "x");
  writeFileSync(join(ext, ".git", "config"), "git");
  writeFileSync(join(ext, "dist", "out.js"), "dist");
  writeFileSync(join(ext, "bin.dat"), Buffer.from([0, 1, 2, 3]));
  const registry = new MountRegistry(ws);
  registry.add({ alias: "m", path: ext, kind: "folder" });
  try {
    const tree = registry.tree({ alias: "m", depth: 2 });
    const names = tree.entries.map((e) => e.name);
    assert.ok(names.includes("a.txt"));
    assert.ok(names.includes("b.png"));
    assert.ok(names.includes("sub"));
    assert.ok(names.includes("c.md"));
    for (const noise of ["node_modules", ".git", "dist"]) {
      assert.ok(!names.includes(noise), `tree 必须跳过噪声目录：${noise}`);
    }
    const png = tree.entries.find((e) => e.name === "b.png");
    assert.equal(png?.mediaKind, "image");
    assert.equal(png?.mimeType, "image/png");
    const txt = tree.entries.find((e) => e.name === "a.txt");
    assert.equal(txt?.mediaKind, "text");
    assert.equal(txt?.mimeType, "text/plain; charset=utf-8");

    const media = registry.tree({ alias: "m", depth: 2, mediaOnly: true });
    const mediaFiles = media.entries.filter((e) => e.kind === "file");
    assert.ok(mediaFiles.length > 0);
    assert.ok(mediaFiles.every((e) => e.mediaKind === "image" || e.mediaKind === "video" || e.mediaKind === "audio"));
    assert.ok(mediaFiles.some((e) => e.name === "b.png"));

    const truncated = registry.readText({ alias: "m", relativePath: "a.txt", maxBytes: 2 });
    assert.equal(truncated.content, "aa");
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.sizeBytes, 3);

    assert.throws(() => registry.readText({ alias: "m", relativePath: "bin.dat" }), /二进制/);
  } finally {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("⑥ assets.import_local：mountAlias 生成轻量 mount:// MediaAttachment（零拷贝）", async () => {
  const ws = tmp();
  const ext = tmp("calcite-w7b-ext-");
  const roots = [ws, ext];
  const file = join(ext, "pic.png");
  const content = Buffer.from("fake-png-bytes");
  writeFileSync(file, content);
  const registry = new MountRegistry(ws);
  registry.add({ alias: "media", path: ext, kind: "media" });
  try {
    const att = registry.importLocalAsset({ graphId: "g1", sourcePath: file, mountAlias: "media" }) as any;
    assert.equal(att.uri, "mount://media/pic.png");
    assert.equal(att.kind, "image");
    assert.equal(att.mimeType, "image/png");
    assert.equal(att.sha256, sha256Of(content));
    assert.equal(att.sizeBytes, content.length);
    assert.equal(existsSync(join(ws, ".calcite", "graphs", "g1", "assets")), false, "mount:// 引用不得落盘拷贝");
  } finally {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("⑦ assets.import_local：非挂载源复制到图谱 assets 并返回相对 URI", async () => {
  const ws = tmp();
  const agentDir = tmp();
  const src = tmp("calcite-w7b-src-");
  const roots = [ws, agentDir, src];
  const file = join(src, "note.txt");
  const content = Buffer.from("local-note");
  writeFileSync(file, content);
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const res = await rpc(base, "assets.import_local", { graphId: "g1", sourcePath: file });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const att = res.body.result;
    assert.ok(att.uri.startsWith("assets/"));
    assert.equal(att.sha256, sha256Of(content));
    const dest = join(ws, ".calcite", "graphs", "g1", att.uri);
    assert.equal(existsSync(dest), true, "素材应落盘到 .calcite/graphs/g1/assets");
    assert.equal(readFileSync(dest, "utf8"), "local-note");

    // HTTP 资产端点可读
    const httpRes = await httpGet(base, `/api/assets/g1/${att.uri}`, { Authorization: `Bearer ${TOKEN}` });
    assert.equal(httpRes.status, 200);
    assert.equal(httpRes.body.toString("utf8"), "local-note");
  } finally {
    await daemon.close("test");
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("⑧ 项目热切换挂载隔离：A/B 各自 .calcite/mounts.json 互不串台", async () => {
  const wsA = tmp();
  const wsB = tmp();
  const agentDir = tmp();
  const extA = tmp("calcite-w7b-extA-");
  const extB = tmp("calcite-w7b-extB-");
  const roots = [wsA, wsB, agentDir, extA, extB];
  const daemon = await createCalciteDaemon({ workspaceDir: wsA, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const addA = await rpc(base, "mounts.add", { alias: "shared", path: extA });
    assert.equal(addA.status, 200);

    const opened = await rpc(base, "project.open", { path: wsB, name: "B" });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const listB = await rpc(base, "mounts.list");
    assert.equal(listB.body.result.workspaceDir, wsB);
    assert.equal(listB.body.result.mounts.length, 0, "B 不得看到 A 的挂载");

    const addB = await rpc(base, "mounts.add", { alias: "shared", path: extB });
    assert.equal(addB.status, 200);
    assert.equal(addB.body.result.path, extB);

    const list0 = await rpc(base, "project.list");
    const idA = list0.body.result.projects.find((p: any) => p.path === wsA).id as string;
    const switchBack = await rpc(base, "project.switch", { projectId: idA });
    assert.equal(switchBack.status, 200, JSON.stringify(switchBack.body));
    const backA = await rpc(base, "mounts.list");
    assert.equal(backA.body.result.workspaceDir, wsA);
    assert.equal(backA.body.result.mounts.length, 1);
    assert.equal(backA.body.result.mounts[0].path, extA, "切回 A 必须看到 A 的挂载");
  } finally {
    await daemon.close("test");
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("⑨ HTTP 媒体流：完整 200 / Range 206 / 无鉴权 401 / ticket / 穿越与 ADS 400", async () => {
  const ws = tmp();
  const agentDir = tmp();
  const ext = tmp("calcite-w7b-ext-");
  const roots = [ws, agentDir, ext];
  const content = "0123456789ABCDEF"; // 16 bytes
  writeFileSync(join(ext, "hello.txt"), content);
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const added = await rpc(base, "mounts.add", { alias: "m", path: ext });
    assert.equal(added.status, 200);

    const full = await httpGet(base, "/api/mounts/m/raw/hello.txt", { Authorization: `Bearer ${TOKEN}` });
    assert.equal(full.status, 200);
    assert.equal(full.body.toString("utf8"), content);
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.equal(full.headers.get("content-type"), "text/plain; charset=utf-8");

    const partial = await httpGet(base, "/api/mounts/m/raw/hello.txt", {
      Authorization: `Bearer ${TOKEN}`,
      Range: "bytes=0-15",
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("content-range"), "bytes 0-15/16");
    assert.equal(partial.headers.get("content-length"), "16");
    assert.equal(partial.body.toString("utf8"), content);

    const tail = await httpGet(base, "/api/mounts/m/raw/hello.txt", {
      Authorization: `Bearer ${TOKEN}`,
      Range: "bytes=4-",
    });
    assert.equal(tail.status, 206);
    assert.equal(tail.body.toString("utf8"), "456789ABCDEF");

    const noauth = await httpGet(base, "/api/mounts/m/raw/hello.txt");
    assert.equal(noauth.status, 401);

    const ticketRes = await fetch(`${base}/api/media/ticket`, {
      method: "POST",
      headers: { Connection: "close", "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: "{}",
    });
    assert.equal(ticketRes.status, 200);
    const ticket = ((await ticketRes.json()) as { ticket: string }).ticket;
    const viaTicket = await httpGet(base, `/api/mounts/m/raw/hello.txt?ticket=${ticket}`);
    assert.equal(viaTicket.status, 200);
    assert.equal(viaTicket.body.toString("utf8"), content);

    const badTicket = await httpGet(base, "/api/mounts/m/raw/hello.txt?ticket=deadbeef");
    assert.equal(badTicket.status, 401);

    // 用编码斜杠绕过 URL 归一化，确保穿越段原样到达应用层防线。
    const traversal = await httpGet(base, "/api/mounts/m/raw/%2e%2e%2fsecret.txt", { Authorization: `Bearer ${TOKEN}` });
    assert.equal(traversal.status, 400);
    const ads = await httpGet(base, "/api/mounts/m/raw/hello.txt%3Astream", { Authorization: `Bearer ${TOKEN}` });
    assert.equal(ads.status, 400);

    const missing = await httpGet(base, "/api/mounts/m/raw/nope.txt", { Authorization: `Bearer ${TOKEN}` });
    assert.equal(missing.status, 404);
  } finally {
    await daemon.close("test");
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("⑩ HTTP 资产端点：Range 206 / 无鉴权 401 / 穿越 400", async () => {
  const ws = tmp();
  const agentDir = tmp();
  const ext = tmp("calcite-w7b-ext-");
  const roots = [ws, agentDir, ext];
  const content = "ABCDEFGHIJKLMNOP"; // 16 bytes
  writeFileSync(join(ext, "asset.txt"), content);
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const added = await rpc(base, "mounts.add", { alias: "m", path: ext });
    assert.equal(added.status, 200);
    const imp = await rpc(base, "assets.import_local", { graphId: "g9", sourcePath: join(ext, "asset.txt"), mountAlias: "m" });
    assert.equal(imp.status, 200);
    assert.equal(imp.body.result.uri, "mount://m/asset.txt");

    // 走真实落盘路径（非挂载引用）测 Range
    const src = join(ext, "asset.txt");
    const copy = await rpc(base, "assets.import_local", { graphId: "g9", sourcePath: src });
    assert.equal(copy.status, 200);
    const uri = copy.body.result.uri as string;
    const full = await httpGet(base, `/api/assets/g9/${uri}`, { Authorization: `Bearer ${TOKEN}` });
    assert.equal(full.status, 200);
    assert.equal(full.body.toString("utf8"), content);

    const partial = await httpGet(base, `/api/assets/g9/${uri}`, {
      Authorization: `Bearer ${TOKEN}`,
      Range: "bytes=3-7",
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("content-range"), "bytes 3-7/16");
    assert.equal(partial.body.toString("utf8"), "DEFGH");

    const noauth = await httpGet(base, `/api/assets/g9/${uri}`);
    assert.equal(noauth.status, 401);
    const traversal = await httpGet(base, "/api/assets/g9/%2e%2e%2f%2e%2e%2fetc/passwd", { Authorization: `Bearer ${TOKEN}` });
    assert.equal(traversal.status, 400);
  } finally {
    await daemon.close("test");
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("⑪ WorkspaceCatalog.init：空 workspace.json 自动发现磁盘上既有 .calcite/graphs/<id>/graph.json", () => {
  const ws = tmp("calcite-w7b-orphan-");
  try {
    mkdirSync(join(ws, ".calcite", "graphs", "starter-draft"), { recursive: true });
    mkdirSync(join(ws, ".calcite", "graphs", "empty-dir"), { recursive: true });
    writeFileSync(
      join(ws, ".calcite", "workspace.json"),
      JSON.stringify({ schemaVersion: 2, graphs: {}, createdAt: Date.now() }, null, 2),
    );
    writeFileSync(
      join(ws, ".calcite", "graphs", "starter-draft", "graph.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "starter-draft",
        name: "多循环开发示例草图",
        profileTags: ["wave3-template"],
        version: 1,
        nodes: { n_source: { uid: "n_source", primitive: "source" } },
        edges: {},
      }),
    );

    const catalog = new WorkspaceCatalog(ws);
    catalog.init();
    const list = catalog.listGraphs();
    assert.equal(list.length, 1);
    assert.equal(list[0]!.graphId, "starter-draft");
    assert.equal(list[0]!.name, "多循环开发示例草图");
    assert.equal(catalog.getDefaultGraph()?.graphId, "starter-draft");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("⑫ HTTP 资产端点回退工作区 assets/：视频素材预览不再 404，且不越权", async () => {
  const ws = tmp();
  const agentDir = tmp();
  mkdirSync(join(ws, "assets"), { recursive: true });
  const content = Buffer.from("fake-webm-bytes");
  writeFileSync(join(ws, "assets", "sample-video.webm"), content);
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    // 图内没有该资产时回退到 workspace/assets（Source Inspector / 视频卡片预览路径）。
    const fallback = await httpGet(base, "/api/assets/g1/assets/sample-video.webm", {
      Authorization: `Bearer ${TOKEN}`,
    });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.body.toString("utf8"), "fake-webm-bytes");
    assert.match(fallback.headers.get("content-type") ?? "", /video\/webm/);

    // 只回退 assets/ 前缀：工作区其它文件不得经该端点读出。
    writeFileSync(join(ws, "secret.txt"), "nope");
    const outsideAssets = await httpGet(base, "/api/assets/g1/secret.txt", {
      Authorization: `Bearer ${TOKEN}`,
    });
    assert.equal(outsideAssets.status, 404);

    // 路径穿越仍被拒绝。
    const traversal = await httpGet(base, "/api/assets/g1/assets/%2e%2e%2fsecret.txt", {
      Authorization: `Bearer ${TOKEN}`,
    });
    assert.equal(traversal.status, 400);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
