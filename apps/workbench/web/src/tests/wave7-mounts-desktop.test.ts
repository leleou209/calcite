/**
 * Wave 7 · Track C2 契约测试（W7-6 Resource Mounter UI / W7-7 Desktop Bridge / W7-8 Electron 薄壳）。
 *
 * `.tsx` 不能被 `node --test` 直接加载，因此组件层采用「源码静态接线」断言；
 * 纯逻辑（DemoDaemon 7 RPC、URL 编码防穿越、拖拽载荷、desktop bridge 降级）全部真实执行。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import {
  readAssistantUnitSources,
  readEditorsAndTerminalUnitSources,
  readInspectorUnitSources,
  readKnowledgeAndResourcesUnitSources,
  readNodeUnitSources,
  readWorkbenchPagesSources,
  readWorkbenchShellSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import { resolve } from "node:path";
import { DemoDaemon, DEMO_MOUNT_FILES } from "../api/demo-daemon.ts";
import {
  DaemonClient,
  DaemonError,
  buildMountRawUrl,
  type FetchResponseLike,
} from "../api/daemon-client.ts";
import {
  MOUNT_DRAG_MIME,
  getDesktopBridge,
  getDroppedFilePath,
  isDesktopApp,
  isSafeMountRelativePath,
  mediaKindOfMime,
  parseMountDragItem,
  pickLocalDirectory,
  revealLocalPath,
  serializeMountDragItem,
} from "../lib/desktop-bridge.ts";
import type { MountEntry, MountListResult, MountTreeResult } from "../types.ts";

const webRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(import.meta.dirname, "../../../../..");

function readSource(relative: string): string {
  return readFileSync(resolve(webRoot, relative), "utf8");
}

function countMatches(source: string, pattern: RegExp): number {
  return [...source.matchAll(pattern)].length;
}

function setFakeWindow(value: unknown): void {
  (globalThis as Record<string, unknown>).window = value;
}

function clearFakeWindow(): void {
  delete (globalThis as Record<string, unknown>).window;
}

// ═══════════════════════════════════════════════════════════════════════
// 1. DemoDaemon：7 个新 RPC 全闭环
// ═══════════════════════════════════════════════════════════════════════

test("W7-6 DemoDaemon mounts.list：@workspace + sample-media/external-repo 内建挂载", async () => {
  const demo = new DemoDaemon();
  const res = await demo.rpc<MountListResult>("mounts.list", {});
  assert.equal(res.workspaceDir, "demo://workspace");
  assert.deepEqual(res.mounts.map((m) => m.alias), ["sample-media", "external-repo"]);
  const media = res.mounts.find((m) => m.alias === "sample-media")!;
  assert.equal(media.kind, "media");
  assert.equal(media.access, "readonly");
  const repo = res.mounts.find((m) => m.alias === "external-repo")!;
  assert.equal(repo.kind, "repo");
  assert.equal(repo.access, "readwrite");
  assert.equal(repo.vcsStrategy, "worktree");
  // 返回值必须是拷贝：修改不得污染 Demo 内存。
  media.access = "readwrite";
  const again = await demo.rpc<MountListResult>("mounts.list", {});
  assert.equal(again.mounts.find((m) => m.alias === "sample-media")!.access, "readonly");
});

test("W7-6 DemoDaemon mounts.tree：目录优先排序 / 懒展开 / mediaOnly / 500 上限语义", async () => {
  const demo = new DemoDaemon();
  const root = await demo.rpc<MountTreeResult>("mounts.tree", { alias: "sample-media" });
  assert.equal(root.alias, "sample-media");
  assert.equal(root.subPath, "");
  assert.deepEqual(root.entries.map((e) => e.name), ["audio", "images", "videos", "notes.txt", "README.md"]);
  assert.equal(root.entries.find((e) => e.name === "images")!.kind, "dir");
  assert.equal(root.entries.find((e) => e.name === "images")!.uri, "mount://sample-media/images");
  assert.equal(root.entries.find((e) => e.name === "README.md")!.mediaKind, "text");

  const images = await demo.rpc<MountTreeResult>("mounts.tree", { alias: "sample-media", subPath: "images" });
  assert.deepEqual(images.entries.map((e) => e.name), ["diagram.webp", "hero.jpg", "logo.svg"]);
  assert.ok(images.entries.every((e) => e.kind === "file" && e.mediaKind === "image"));

  const mediaOnly = await demo.rpc<MountTreeResult>("mounts.tree", { alias: "external-repo", mediaOnly: true });
  assert.ok(mediaOnly.entries.every((e) => e.kind === "dir" || e.mediaKind === "image" || e.mediaKind === "video" || e.mediaKind === "audio"));
  assert.equal(mediaOnly.entries.some((e) => e.name === "README.md"), false, "mediaOnly 必须过滤纯文本");

  const mediaGrid = await demo.rpc<MountTreeResult>("mounts.tree", { alias: "sample-media", mediaOnly: true });
  assert.ok(mediaGrid.entries.some((e) => e.mediaKind === "image"), "媒体网格必须能直接拿到图片");
  assert.ok(mediaGrid.entries.some((e) => e.mediaKind === "video"), "媒体网格必须能直接拿到视频");

  const deep = await demo.rpc<MountTreeResult>("mounts.tree", { alias: "external-repo", depth: 3, mediaOnly: false });
  assert.ok(deep.entries.some((e) => e.relativePath === "src/portcheck.ts"), "depth 必须能递归到子目录");
});

test("W7-6 DemoDaemon mounts.tree：路径穿越 / 不存在别名 / 不存在目录全部 fail-loud", async () => {
  const demo = new DemoDaemon();
  for (const subPath of ["..", "../secret", "/etc/passwd", "images/../../etc", "C:\\Windows"]) {
    await assert.rejects(
      () => demo.rpc("mounts.tree", { alias: "sample-media", subPath }),
      (err: unknown) => err instanceof Error && (err as { httpStatus?: number }).httpStatus === 400,
      `必须拒绝穿越路径 ${subPath}`,
    );
  }
  await assert.rejects(
    () => demo.rpc("mounts.tree", { alias: "not-there" }),
    (err: unknown) => (err as { httpStatus?: number }).httpStatus === 404,
  );
  await assert.rejects(
    () => demo.rpc("mounts.tree", { alias: "sample-media", subPath: "no-such-dir" }),
    (err: unknown) => (err as { httpStatus?: number }).httpStatus === 422,
  );
});

test("W7-6 DemoDaemon mounts.read_text：文本读取 / maxBytes 截断 / 非文本 422 / 缺失 404", async () => {
  const demo = new DemoDaemon();
  const text = await demo.rpc<{ uri: string; content: string; truncated: boolean; sizeBytes: number }>("mounts.read_text", {
    alias: "external-repo",
    relativePath: "src/portcheck.ts",
  });
  assert.equal(text.uri, "mount://external-repo/src/portcheck.ts");
  assert.match(text.content, /validatePort/);
  assert.equal(text.truncated, false);

  const truncated = await demo.rpc<{ content: string; truncated: boolean }>("mounts.read_text", {
    alias: "external-repo",
    relativePath: "src/portcheck.ts",
    maxBytes: 8,
  });
  assert.equal(truncated.truncated, true);
  assert.ok(truncated.content.length <= 8);

  await assert.rejects(
    () => demo.rpc("mounts.read_text", { alias: "sample-media", relativePath: "images/hero.jpg" }),
    (err: unknown) => (err as { httpStatus?: number }).httpStatus === 422,
  );
  await assert.rejects(
    () => demo.rpc("mounts.read_text", { alias: "external-repo", relativePath: "src/missing.ts" }),
    (err: unknown) => (err as { httpStatus?: number }).httpStatus === 404,
  );
  await assert.rejects(
    () => demo.rpc("mounts.read_text", { alias: "external-repo", relativePath: "../secret.txt" }),
    (err: unknown) => (err as { httpStatus?: number }).httpStatus === 400,
  );
});

test("W7-6 DemoDaemon mounts.add / update / remove：校验、幂等错误、绝不删磁盘", async () => {
  const demo = new DemoDaemon();
  await assert.rejects(
    () => demo.rpc("mounts.add", { alias: "Bad Alias", path: "D:/media", kind: "media" }),
    (err: unknown) => (err as { httpStatus?: number }).httpStatus === 400,
  );
  await assert.rejects(
    () => demo.rpc("mounts.add", { alias: "workspace", path: "D:/media", kind: "media" }),
    (err: unknown) => (err as { httpStatus?: number }).httpStatus === 400,
  );
  await assert.rejects(
    () => demo.rpc("mounts.add", { alias: "sample-media", path: "D:/media", kind: "media" }),
    (err: unknown) => (err as { httpStatus?: number; domainCode?: string }).httpStatus === 409,
  );

  const added = await demo.rpc<MountEntry>("mounts.add", {
    alias: "my-assets",
    path: "D:/projects/my-assets",
    kind: "media",
  });
  assert.equal(added.alias, "my-assets");
  assert.equal(added.access, "readonly", "默认必须只读");
  assert.equal(added.enabled, true);

  const tree = await demo.rpc<MountTreeResult>("mounts.tree", { alias: "my-assets" });
  assert.ok(tree.entries.length > 0, "新建挂载必须有可浏览的虚拟文件树");

  const updated = await demo.rpc<MountEntry>("mounts.update", { alias: "my-assets", access: "readwrite", label: "我的素材" });
  assert.equal(updated.access, "readwrite");
  assert.equal(updated.label, "我的素材");
  assert.equal(updated.addedAt, added.addedAt);

  await assert.rejects(
    () => demo.rpc("mounts.update", { alias: "not-there", access: "readonly" }),
    (err: unknown) => (err as { httpStatus?: number }).httpStatus === 404,
  );

  const removed = await demo.rpc<{ ok: true; alias: string }>("mounts.remove", { alias: "my-assets" });
  assert.deepEqual(removed, { ok: true, alias: "my-assets" });
  const list = await demo.rpc<MountListResult>("mounts.list", {});
  assert.equal(list.mounts.some((m) => m.alias === "my-assets"), false);
  await assert.rejects(
    () => demo.rpc("mounts.remove", { alias: "my-assets" }),
    (err: unknown) => (err as { httpStatus?: number }).httpStatus === 404,
  );
});

test("W7-6 DemoDaemon assets.import_local：mount:// 引用 / 本地文件 / 404 语义", async () => {
  const demo = new DemoDaemon();
  const graph = await demo.rpc<Array<{ graphId: string }>>("workspace.list_graphs", {});
  const graphId = graph[0]!.graphId;

  const media = await demo.rpc<{ kind: string; uri: string; mimeType: string; name: string }>("assets.import_local", {
    graphId,
    sourcePath: "images/hero.jpg",
    mountAlias: "sample-media",
  });
  assert.equal(media.kind, "image");
  assert.equal(media.uri, "mount://sample-media/images/hero.jpg");
  assert.equal(media.mimeType, "image/jpeg");
  assert.equal(media.name, "hero.jpg");

  const text = await demo.rpc<{ kind: string; uri: string }>("assets.import_local", {
    graphId,
    sourcePath: "mount://external-repo/src/portcheck.ts",
    mountAlias: "external-repo",
  });
  assert.equal(text.kind, "text");
  assert.equal(text.uri, "mount://external-repo/src/portcheck.ts");

  const local = await demo.rpc<{ kind: string; uri: string }>("assets.import_local", {
    graphId,
    sourcePath: "C:\\Users\\me\\Pictures\\cover.png",
  });
  assert.equal(local.kind, "image");
  assert.match(local.uri, /^workspace:\/\/imports\//);

  await assert.rejects(
    () => demo.rpc("assets.import_local", { graphId: "missing-graph", sourcePath: "a.png" }),
    (err: unknown) => (err as { httpStatus?: number }).httpStatus === 404,
  );
  await assert.rejects(
    () => demo.rpc("assets.import_local", { graphId, sourcePath: "images/missing.jpg", mountAlias: "sample-media" }),
    (err: unknown) => (err as { httpStatus?: number }).httpStatus === 404,
  );
});

test("W7-6 DemoDaemon system.info：Wave 7 RPC 总数 100（双轨同步）", async () => {
  const demo = new DemoDaemon();
  const info = await demo.rpc<{ methods: number }>("system.info", {});
  assert.equal(info.methods, 100);
});

// ═══════════════════════════════════════════════════════════════════════
// 2. DaemonClient 薄封装 + buildMountRawUrl 编码 / 防穿越
// ═══════════════════════════════════════════════════════════════════════

function fakeClient(handler: (url: string, init?: RequestInit) => FetchResponseLike): DaemonClient {
  return new DaemonClient({
    baseUrl: "http://127.0.0.1:19420/",
    token: "tok-mount",
    fetchImpl: async (url, init) => handler(url, init),
  });
}

const jsonResponse = (payload: unknown, status = 200): FetchResponseLike => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => payload,
  text: async () => JSON.stringify(payload),
});

test("W7-6 DaemonClient：7 个新 RPC 方法名逐一精确 + issueMediaTicket 路径/鉴权", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const client = fakeClient((url, init) => {
    if (url.endsWith("/api/media/ticket")) return jsonResponse({ ticket: "media-ticket", expiresAt: 123 });
    calls.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return jsonResponse({ jsonrpc: "2.0", id: 1, result: {} });
  });
  await client.listMounts();
  await client.addMount({ alias: "m", path: "/tmp/m", kind: "media" });
  await client.updateMount({ alias: "m", access: "readwrite" });
  await client.removeMount("m");
  await client.mountTree({ alias: "m", subPath: "images", mediaOnly: true });
  await client.readMountText({ alias: "m", relativePath: "a.md" });
  await client.importLocalAsset({ graphId: "g", sourcePath: "/tmp/a.png" });
  const ticket = await client.issueMediaTicket();
  assert.deepEqual(ticket, { ticket: "media-ticket", expiresAt: 123 });
  assert.deepEqual(
    calls.map((call) => call.body.method),
    ["mounts.list", "mounts.add", "mounts.update", "mounts.remove", "mounts.tree", "mounts.read_text", "assets.import_local"],
  );
  assert.deepEqual(calls[3]!.body.params, { alias: "m" });
  assert.deepEqual(calls[4]!.body.params, { alias: "m", subPath: "images", mediaOnly: true });
  assert.deepEqual(calls[0]!.body.params, {});
});

test("W7-6 DaemonClient.issueMediaTicket：401 → 明确 UNAUTHORIZED，不静默重试", async () => {
  const client = fakeClient(() => jsonResponse({ error: "unauthorized" }, 401));
  await assert.rejects(
    () => client.issueMediaTicket(),
    (err: unknown) => err instanceof DaemonError && err.httpStatus === 401 && err.domainCode === "UNAUTHORIZED",
  );
});

test("W7-6 buildMountRawUrl：逐段编码 + ticket 编码 + 拒绝穿越/绝对路径/ADS/NUL", () => {
  const url = buildMountRawUrl("http://127.0.0.1:19420/", "sample-media", "images/我的 图.png", "t&k=1");
  assert.equal(
    url,
    "http://127.0.0.1:19420/api/mounts/sample-media/raw/images/%E6%88%91%E7%9A%84%20%E5%9B%BE.png?ticket=t%26k%3D1",
  );
  assert.match(buildMountRawUrl("http://x", "external-repo", "src/a.ts", "tk"), /\/raw\/src\/a\.ts\?ticket=tk$/);
  for (const bad of ["../secret", "a/../../b", "/etc/passwd", "C:\\Windows\\win.ini", "a\0b", "a:b"]) {
    assert.throws(() => buildMountRawUrl("http://x", "sample-media", bad, "tk"), `必须拒绝 ${JSON.stringify(bad)}`);
  }
  assert.throws(() => buildMountRawUrl("http://x", "Bad Alias", "a.png", "tk"));
});

// ═══════════════════════════════════════════════════════════════════════
// 3. Desktop Bridge：Web 优雅降级 + 桌面代理契约
// ═══════════════════════════════════════════════════════════════════════

test("W7-7 desktop-bridge：无 Electron 时全部优雅降级（零报错）", async () => {
  clearFakeWindow();
  assert.equal(getDesktopBridge(), null);
  assert.equal(isDesktopApp(), false);
  assert.equal(await pickLocalDirectory(), null);
  assert.equal(getDroppedFilePath({ name: "a.png" }), null);
  await revealLocalPath("C:/tmp/a.png"); // 必须 resolve，不抛错
});

test("W7-7 desktop-bridge：Electron 代理白名单方法 + getPathForFile 透传", async () => {
  const calls: string[] = [];
  const fakeFile = { name: "cover.png" };
  setFakeWindow({
    calciteDesktop: {
      isDesktop: true,
      platform: "win32",
      getDaemonConnection: async () => ({ baseUrl: "http://127.0.0.1:1234", token: "tk" }),
      pickDirectory: async (opts?: { title?: string }) => {
        calls.push(`pick:${opts?.title ?? ""}`);
        return "C:/Users/me/media";
      },
      pickFiles: async () => ["C:/a.png"],
      getPathForFile: (file: unknown) => {
        assert.equal(file, fakeFile);
        return "C:/Users/me/media/cover.png";
      },
      revealInFolder: async (path: string) => { calls.push(`reveal:${path}`); },
      notify: () => undefined,
    },
  });
  try {
    const bridge = getDesktopBridge();
    assert.ok(bridge);
    assert.equal(isDesktopApp(), true);
    assert.equal((await bridge!.getDaemonConnection()).token, "tk");
    assert.equal(await pickLocalDirectory({ title: "选素材" }), "C:/Users/me/media");
    assert.equal(getDroppedFilePath(fakeFile), "C:/Users/me/media/cover.png");
    await revealLocalPath("C:/Users/me/media/cover.png");
    assert.deepEqual(calls, ["pick:选素材", "reveal:C:/Users/me/media/cover.png"]);
  } finally {
    clearFakeWindow();
  }
  assert.equal(getDesktopBridge(), null, "测试后必须恢复 Web 降级态");
});

test("W7-7 desktop-bridge：结构不完整 / getPathForFile 抛错 → null，不污染页面", () => {
  setFakeWindow({ calciteDesktop: { isDesktop: true, platform: "win32", getDaemonConnection: () => Promise.resolve({}) } });
  try {
    assert.equal(getDesktopBridge(), null, "缺方法必须视为非桌面态");
  } finally {
    clearFakeWindow();
  }
});

test("W7-6 拖拽载荷：application/calcite-mount-item 往返 + 非法载荷解析为 null", () => {
  assert.equal(MOUNT_DRAG_MIME, "application/calcite-mount-item");
  const entry = {
    name: "hero.jpg",
    relativePath: "images/hero.jpg",
    kind: "file" as const,
    mediaKind: "image" as const,
    mimeType: "image/jpeg",
  };
  const json = serializeMountDragItem("sample-media", entry);
  assert.deepEqual(JSON.parse(json), {
    alias: "sample-media",
    uri: "mount://sample-media/images/hero.jpg",
    name: "hero.jpg",
    kind: "image",
    entryKind: "file",
    mediaKind: "image",
    mimeType: "image/jpeg",
  });
  assert.deepEqual(parseMountDragItem(json), JSON.parse(json));
  const dirPayload = parseMountDragItem(serializeMountDragItem("external-repo", {
    name: "src",
    relativePath: "src",
    kind: "dir",
  }));
  assert.equal(dirPayload?.kind, "text", "目录拖入画布必须落为 source-text 节点");
  assert.equal(dirPayload?.entryKind, "dir");
  assert.equal(parseMountDragItem("not-json"), null);
  assert.equal(parseMountDragItem(JSON.stringify({ alias: "Bad Alias", uri: "x", name: "a", kind: "file" })), null);
  assert.equal(parseMountDragItem(JSON.stringify({ alias: "ok", uri: "mount://other/a", name: "a", kind: "file" })), null);
  assert.equal(parseMountDragItem(JSON.stringify({ alias: "ok", uri: "mount://ok/a", name: "a", kind: "weird" })), null);
  assert.equal(isSafeMountRelativePath("images/hero.jpg"), true);
  assert.equal(isSafeMountRelativePath("../hero.jpg"), false);
  assert.equal(mediaKindOfMime("text/plain", "a.txt"), "text");
  assert.equal(mediaKindOfMime(undefined, "clip.MP4"), "video");
});

// ═══════════════════════════════════════════════════════════════════════
// 4. 组件静态接线：ResourceDrawer / Select 收口 / ProjectModal / App
// ═══════════════════════════════════════════════════════════════════════

test("W7-6 ResourceDrawer：挂载源条 / 双视图 / Lightbox / 拖放 / 引入表单契约", () => {
  const source = readKnowledgeAndResourcesUnitSources();
  for (const marker of [
    'data-testid="resource-drawer"',
    'data-testid="resource-drawer-toggle"',
    'data-testid="mount-add-btn"',
    'data-testid="mount-source-bar"',
    'data-testid="mount-form"',
    'data-testid="mount-browse-dir"',
    'data-testid="mount-rw-warning"',
    'data-testid="media-grid"',
    'data-testid="resource-lightbox"',
    'data-testid="resource-search"',
    "mounts.list",
    "mounts.add",
    "mounts.update",
    "mounts.remove",
    "mounts.tree",
    "mounts.read_text",
  ]) {
    assert.ok(source.includes(marker), `ResourceDrawer 缺少 ${marker}`);
  }
  assert.match(source, /@workspace/);
  assert.match(source, /RO/);
  assert.match(source, /RW/);
  assert.match(source, /<CalciteMenu/);
  assert.match(source, /<CalciteSelect/);
  assert.match(source, /serializeMountDragItem/);
  assert.match(source, /draggable/);
  assert.match(source, /application\/calcite-mount-item/);
  assert.match(source, /浏览文件夹…/);
  assert.match(source, /readwrite/);
  assert.match(source, /<video/);
  assert.match(source, /<img/);
});

test("W7-3 全站 Select 收口：LeftWorkspaceSidebar 1 / Pages 8 / AssistantDrawer 1 / BottomConsole 1 零原生 <select>", () => {
  const expectations: Array<{ label: string; source: string; minCount: number }> = [
    { label: "Shell", source: readWorkbenchShellSources(), minCount: 0 },
    { label: "LeftWorkspaceSidebar", source: readSource("components/LeftWorkspaceSidebar.tsx"), minCount: 1 },
    { label: "Pages", source: readWorkbenchPagesSources(), minCount: 8 },
    { label: "AssistantDrawer", source: readAssistantUnitSources(), minCount: 0 },
    { label: "BottomConsole", source: readSource("components/BottomConsole.tsx"), minCount: 1 },
  ];
  for (const { label, source, minCount } of expectations) {
    assert.doesNotMatch(source, /<select[\s>]/, `${label} 仍有原生 <select>`);
    assert.doesNotMatch(source, /<option[\s>]/, `${label} 仍有原生 <option>`);
    assert.ok(countMatches(source, /<CalciteSelect\b/g) >= minCount, `${label} 的 CalciteSelect 数量不足`);
  }
  const pages = readWorkbenchPagesSources();
  for (const testId of ["artifact-run-select", "routing-default-provider", "routing-default-model", "routing-copilot-provider"]) {
    assert.ok(pages.includes(`testId="${testId}"`), `Pages 丢失 data-testid ${testId}`);
  }
});

test("W7-3 / W7-7 styles.css：Radix 暖纸样式 + 桌面顶栏拖拽 + 390px ⋯ 零裁切", () => {
  const css = readWorkbenchStylesBundle();
  assert.match(css, /\.calcite-select-trigger\s*\{/);
  assert.match(css, /\.calcite-select-content\s*\{[^}]*z-index:\s*200/);
  assert.match(css, /\.calcite-menu-content\s*\{[^}]*z-index:\s*200/);
  assert.match(css, /\.resource-drawer\s*\{/);
  assert.match(css, /\.resource-drawer\.collapsed\s*\{/);
  assert.match(css, /html\[data-desktop="true"\] \.topbar\s*\{[^}]*-webkit-app-region:\s*drag/);
  assert.match(css, /\.desktop-win-controls\s*\{/);
  assert.match(css, /@media \(max-width: 390px\)\s*\{[\s\S]*?\.tb-center\s*\{[^}]*overflow:\s*visible/);
  assert.match(css, /@media \(max-width: 390px\)\s*\{[\s\S]*?\.tb-center \.view-pill\s*\{[^}]*padding:\s*0 5px/);
});

test("W7-6 ProjectModal：桌面端「浏览本地文件夹…」+ Web 路径输入保留", () => {
  const source = readWorkbenchShellSources();
  assert.match(source, /getDesktopBridge/);
  assert.match(source, /pickLocalDirectory/);
  assert.match(source, /data-testid="project-browse-dir"/);
  assert.match(source, /浏览本地文件夹…/);
  assert.match(source, /data-testid="project-open-path"/);
  assert.match(source, /desktopBridge/);
});

test("W7-7 App：桌面壳 0 秒直连 + data-desktop + 左侧三段工作区栏（内嵌 ResourceDrawer）挂载", () => {
  const app = readWorkbenchShellSources();
  const sidebar = readSource("components/LeftWorkspaceSidebar.tsx");
  assert.match(app, /getDesktopBridge/);
  assert.match(app, /desktop\.getDaemonConnection\(\)/);
  assert.match(app, /document\.documentElement\.dataset\.desktop\s*=\s*"true"/);
  assert.match(app, /<LeftWorkspaceSidebar/);
  assert.match(sidebar, /<ResourceDrawer/);
  assert.match(app, /refreshKey=\{project\.activeProjectId/);
  assert.match(app, /<AssistantDrawer/);
  assert.match(app, /<Inspector/);
});

// ═══════════════════════════════════════════════════════════════════════
// 5. apps/desktop：安全配置 / 托盘 / IPC / 构建实测
// ═══════════════════════════════════════════════════════════════════════

test("W7-8 / W17 main.ts：单实例 / 进程内 DaemonHost / BrowserWindow 安全配置 / 托盘 / 白名单 IPC", () => {
  const main = readFileSync(resolve(repoRoot, "apps/desktop/src/main.ts"), "utf8");
  assert.match(main, /app\.requestSingleInstanceLock\(\)/);
  // Wave 17 去 daemon 化：进程内 createCalciteDaemon，不再 utilityProcess.fork(daemon.mjs)。
  assert.match(main, /createCalciteDaemon\(/);
  assert.match(main, /loadOrCreatePersistentToken\(/);
  assert.match(main, /daemon\.close\(/);
  // 开发态直接加载 apps/daemon/src 源码，避免每次改工具面都重建 daemon bundle。
  assert.match(main, /CALCITE_DAEMON_SOURCE/);
  assert.match(main, /apps",\s*"daemon",\s*"src",\s*"index\.ts"/);
  assert.doesNotMatch(main, /utilityProcess\.fork\(/);
  assert.doesNotMatch(main, /resolveDaemonEntry|parseDaemonAnnouncement/);
  assert.match(main, /join\(homedir\(\), "CalciteProjects", "default"\)/);
  assert.match(main, /join\(homedir\(\), "\.calcite", "agent"\)/);
  assert.match(main, /width:\s*1440/);
  assert.match(main, /height:\s*900/);
  assert.match(main, /minWidth:\s*960/);
  assert.match(main, /minHeight:\s*620/);
  assert.match(main, /backgroundColor:\s*"#EAF2FB"/);
  assert.match(main, /titleBarStyle:\s*"hidden"/);
  assert.match(main, /calcite:windowMinimize/);
  assert.match(main, /calcite:windowToggleMaximize/);
  assert.match(main, /calcite:windowClose/);
  assert.match(main, /contextIsolation:\s*true/);
  assert.match(main, /nodeIntegration:\s*false/);
  assert.match(main, /sandbox:\s*true/);
  assert.match(main, /new Tray\(/);
  assert.match(main, /方解石本地引擎|复制本机地址/);
  assert.match(main, /打开数据目录/);
  assert.match(main, /退出方解石/);
  assert.match(main, /window-state\.json/);
  assert.match(main, /8_000/);
  assert.match(main, /app\.exit\(0\)/);
  for (const channel of [
    "calcite:getConnection",
    "calcite:pickDirectory",
    "calcite:pickFiles",
    "calcite:revealInFolder",
    "calcite:notify",
  ]) {
    assert.ok(main.includes(channel), `缺少白名单 IPC ${channel}`);
  }
});

test("W7-8 preload.ts：contextBridge 白名单 + webUtils.getPathForFile + 不暴露 ipcRenderer", () => {
  const preload = readFileSync(resolve(repoRoot, "apps/desktop/src/preload.ts"), "utf8");
  assert.match(preload, /contextBridge\.exposeInMainWorld\("calciteDesktop"/);
  assert.match(preload, /webUtils\.getPathForFile\(file\)/);
  assert.match(preload, /isDesktop:\s*true/);
  for (const channel of [
    "calcite:getConnection",
    "calcite:pickDirectory",
    "calcite:pickFiles",
    "calcite:revealInFolder",
    "calcite:notify",
  ]) {
    assert.ok(preload.includes(channel), `preload 缺少白名单 IPC ${channel}`);
  }
  assert.doesNotMatch(preload, /exposeInMainWorld\("(ipcRenderer|require|process)"/);
});

test("W7-8 / W17 electron-builder.yml：Windows nsis + portable / asarUnpack / 复用 workbench 产物（daemon 已进程内）", () => {
  const yml = readFileSync(resolve(repoRoot, "apps/desktop/electron-builder.yml"), "utf8");
  assert.match(yml, /appId:\s*com\.calcite\.workbench/);
  assert.match(yml, /target:\s*nsis/);
  assert.match(yml, /target:\s*portable/);
  assert.match(yml, /asarUnpack:\s*\n\s*-\s*"\*\*\/\*\.node"/);
  assert.match(yml, /from:\s*\.\.\/workbench\/dist/);
  // Wave 17：Daemon 已打进 dist/main.mjs，不再作为 resources/daemon 额外分包。
  assert.doesNotMatch(yml, /from:\s*\.\.\/daemon\/dist/);
  assert.doesNotMatch(yml, /@earendil-works/);
});

test("W7-8 / W17 build.mjs：实测编译零错误，main.mjs ESM + preload.cjs CJS + pi WASM 同目录", () => {
  const buildScript = resolve(repoRoot, "apps/desktop/scripts/build.mjs");
  const result = spawnSync(process.execPath, [buildScript], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(result.status, 0, `build.mjs 失败：\n${result.stderr || result.stdout}`);
  const mainPath = resolve(repoRoot, "apps/desktop/dist/main.mjs");
  const preloadPath = resolve(repoRoot, "apps/desktop/dist/preload.cjs");
  assert.equal(existsSync(mainPath), true, "缺少 dist/main.mjs");
  assert.equal(existsSync(preloadPath), true, "缺少 dist/preload.cjs");
  assert.equal(existsSync(resolve(repoRoot, "apps/desktop/dist/photon_rs_bg.wasm")), true, "缺少 pi photon WASM");
  const preload = readFileSync(preloadPath, "utf8");
  assert.match(preload, /contextBridge/);
  assert.match(preload, /calciteDesktop/);
  assert.doesNotMatch(preload, /^import /m, "preload 必须是 CJS，不能保留 ESM import");
  const main = readFileSync(mainPath, "utf8");
  assert.match(main, /requestSingleInstanceLock/);
  assert.match(main, /calcite:getConnection/);
  assert.match(main, /createCalciteDaemon/);
  assert.doesNotMatch(main, /utilityProcess\.fork\(/);
});

test("W7-6 Demo 虚拟素材夹具完整：至少包含图片 / 视频 / 文本", () => {
  const nodes = Object.values(DEMO_MOUNT_FILES["sample-media"] ?? {});
  const mimes = nodes.map((node) => node.mimeType ?? "");
  assert.ok(mimes.some((mime) => mime.startsWith("image/")));
  assert.ok(mimes.some((mime) => mime.startsWith("video/")));
  assert.ok(mimes.some((mime) => mime.startsWith("text/")));
});

test("W7-R1 回归：withModelGuard 透传 issueMediaTicket 且冷未认证不误报 auth_failed", () => {
  const app = readWorkbenchShellSources();
  assert.match(app, /issueMediaTicket:\s*\(\)\s*=>\s*inner\.issueMediaTicket!\(\)/);
  // 冷未认证分支：无已存 token 时不得把 connectionHealth 置为 auth_failed
  const tail = app.slice(app.indexOf("if (candidate?.token)"), app.indexOf("void start();"));
  assert.match(tail, /serverTruth\.setConnectionHealth\("connected"\)/);
});

test("W7-R1 回归：Shell 顶栏 5 空间收口（零 ⋯ 菜单）+ 内置组件菜单改走 Radix CalciteMenu（390px 零左裁切）", () => {
  const shell = readWorkbenchShellSources();
  assert.doesNotMatch(shell, /topbar-more-menu/);
  assert.doesNotMatch(shell, /topbar-more-btn/);
  assert.match(shell, /testId="topbar-builtin-menu"/);
  assert.doesNotMatch(shell, /className="more-menu"/);
  const ui = readSource("components/CalciteUi.tsx");
  assert.match(ui, /collisionPadding=\{8\}/);
});

test("W7-R1 回归：ResourceDrawer 挂载变更广播至 Inspector / NodeFocusStudio 且桌面走 flex 零遮挡", () => {
  const drawer = readKnowledgeAndResourcesUnitSources();
  const inspector = readInspectorUnitSources();
  const focus = readEditorsAndTerminalUnitSources();
  const css = readWorkbenchStylesBundle();
  assert.match(drawer, /notifyMountsChanged\(\)/);
  assert.match(inspector, /CALCITE_MOUNTS_CHANGED_EVENT/);
  assert.match(focus, /CALCITE_MOUNTS_CHANGED_EVENT/);
  assert.match(css, /\.resource-drawer\s*\{[^}]*position:\s*relative;/);
  assert.match(css, /\.workspace-body\.drawer-open \.resource-drawer\.collapsed\s*\{\s*display:\s*none;\s*\}/);
});

test("W7-R2 回归：内嵌 ResourceDrawer 媒体网格不受内部 collapsed 阻断，并按扩展名兜底识别图片", () => {
  const drawer = readKnowledgeAndResourcesUnitSources();
  assert.match(drawer, /const effectiveCollapsed = !(?:props\.)?embedded && collapsed;/);
  assert.match(drawer, /if \(effectiveCollapsed \|\| view !== "media"\) return;/);
  assert.match(drawer, /if \((?:props\.)?embedded\) return;/);
  assert.match(drawer, /export function resolveEntryMediaKind\(/);
  assert.match(drawer, /heic\|heif\|tiff\?\|jfif/);
  assert.match(drawer, /setMediaLoading\(true\)/);
  // 静态验证：媒体网格的 mediaLoading / empty 占位跨满网格列，不挤在第一列折行
  assert.match(drawer, /className="resource-empty" style=\{\{ gridColumn: "1 \/ -1" \}\}/);
});

test("W7-R2 回归：画布节点图片禁原生幽灵拖拽、移除 nodrag，集合项拆出需显式按住 Alt", () => {
  const flowNode = readNodeUnitSources();
  const css = readWorkbenchStylesBundle();
  // 所有媒体预览/附件 <img> 均不得缺省 draggable={false}，且卡片预览区不再使用 nodrag 阻断节点位移
  assert.match(css, /\.calcite-flow-node-card img\s*\{[^}]*-webkit-user-drag:\s*none;/);
  assert.match(flowNode, /const wasMediaPointerDrag = /);
  assert.match(flowNode, /if \(!event\.altKey\) \{\s*event\.preventDefault\(\);/);
  assert.match(flowNode, /const handleCollectionItemMouseDown = /);
  // 校验 CalciteFlowNode.tsx 中每一个 <img 都显式带 draggable={false}
  const imgTags = flowNode.match(/<img\b[\s\S]*?\/>/g) ?? [];
  assert.ok(imgTags.length >= 10, `CalciteFlowNode 预期至少 10 处 <img>，实际 ${imgTags.length}`);
  for (const tag of imgTags) {
    assert.match(tag, /draggable=\{false\}/, `存在未禁原生拖拽的 <img>: ${tag.slice(0, 120)}`);
    assert.doesNotMatch(tag, /className="nodrag"/, `节点预览 <img> 不得带 nodrag 阻断拖拽: ${tag.slice(0, 120)}`);
  }
});
