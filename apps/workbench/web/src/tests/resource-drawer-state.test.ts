/**
 * Track 1B · ResourceDrawer 文件夹展开/折叠状态持久化与防自动展开回归测试。
 *
 * 直接导入纯 TypeScript 实现 `features/resources/resource-tree-state.ts`（`ResourceDrawer.tsx` 同步复导出），
 * 零逻辑复制，并叠加 `ResourceDrawer.tsx` 源码级防回归断言。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as helpers from "../features/resources/resource-tree-state.ts";
import type {
  ResourceDrawerTreeState,
  ResourceTreeStorageLike,
} from "../features/resources/resource-tree-state.ts";

const webRoot = resolve(import.meta.dirname, "..");
const drawerPath = resolve(webRoot, "components/ResourceDrawer.tsx");
const drawerSource = readFileSync(drawerPath, "utf8");

function createMemoryStorage(): ResourceTreeStorageLike & { dump: () => Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem(key: string): string | null {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string): void {
      map.set(key, value);
    },
    dump(): Record<string, string> {
      return Object.fromEntries(map.entries());
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════
// 1. 默认态全折叠：绝不莫名自动展开
// ═══════════════════════════════════════════════════════════════════════

test("默认初始状态为全折叠（空对象），且首次加载任何挂载都不自动展开", () => {
  const storage = createMemoryStorage();
  const empty = helpers.createEmptyResourceDrawerTreeState();
  assert.deepEqual(empty, { expandedRoots: {}, expandedDirs: {} });

  const loaded = helpers.loadResourceDrawerTreeState("C:/Projects/alpha", storage);
  assert.deepEqual(loaded, { expandedRoots: {}, expandedDirs: {} });

  const hydrated = helpers.hydrateResourceDrawerTreeState(
    "C:/Projects/alpha",
    ["workspace", "sample-media", "external-repo"],
    storage,
  );
  assert.deepEqual(hydrated.state, { expandedRoots: {}, expandedDirs: {} });
  assert.equal(hydrated.pruned, false);

  const targets = helpers.collectTreeTargetsToLoad(hydrated.state, [
    "workspace",
    "sample-media",
    "external-repo",
  ]);
  assert.deepEqual(targets, [], "默认未保存状态时不得触发任何目录自动展开加载");
});

// ═══════════════════════════════════════════════════════════════════════
// 2. 作用域键规范化与目录键解析
// ═══════════════════════════════════════════════════════════════════════

test("scopeKey 与 storageKey 按工作区规范化：Windows 斜杠/尾斜杠/回退 refreshKey/default", () => {
  assert.equal(
    helpers.normalizeResourceDrawerScopeKey("C:\\Users\\Alice\\Proj\\", "proj-1"),
    "C:/Users/Alice/Proj",
  );
  assert.equal(
    helpers.normalizeResourceDrawerScopeKey("C:/Users/Alice/Proj", "proj-1"),
    "C:/Users/Alice/Proj",
  );
  assert.equal(helpers.normalizeResourceDrawerScopeKey("", "proj-1"), "proj-1");
  assert.equal(helpers.normalizeResourceDrawerScopeKey("   ", "  "), "default");
  assert.equal(helpers.normalizeResourceDrawerScopeKey(undefined, undefined), "default");
  assert.equal(helpers.normalizeResourceDrawerScopeKey("/"), "/");

  assert.equal(
    helpers.resourceDrawerTreeStorageKey("C:\\Users\\Alice\\Proj\\", "proj-1"),
    `${helpers.RESOURCE_DRAWER_TREE_STATE_PREFIX}C:/Users/Alice/Proj`,
  );
  assert.equal(
    helpers.resourceDrawerTreeStorageKey("", ""),
    `${helpers.RESOURCE_DRAWER_TREE_STATE_PREFIX}default`,
  );
});

test("resourceDirStateKey / parseResourceDirStateKey 支持 alias::relativePath 与旧冒号格式兼容", () => {
  assert.equal(helpers.resourceDirStateKey("workspace", "docs\\reports/"), "workspace::docs/reports");
  assert.deepEqual(helpers.parseResourceDirStateKey("workspace::docs/reports"), {
    alias: "workspace",
    relativePath: "docs/reports",
  });
  assert.deepEqual(helpers.parseResourceDirStateKey("sample-media:images/raw"), {
    alias: "sample-media",
    relativePath: "images/raw",
  });
  assert.equal(helpers.parseResourceDirStateKey("invalid-without-colon"), null);
  assert.equal(helpers.parseResourceDirStateKey("::only-path"), null);
  assert.equal(helpers.parseResourceDirStateKey("workspace::"), null);
});

// ═══════════════════════════════════════════════════════════════════════
// 3. 跨重挂载 / 切页 / 切工作区的精确保存与恢复
// ═══════════════════════════════════════════════════════════════════════

test("切换 Tab 重挂载后精确恢复 expandedRoots 与 expandedDirs（含显式折叠的 false）", () => {
  const storage = createMemoryStorage();
  const wsDir = "C:\\Users\\alice\\CalciteProjects\\story-a";

  // 初始全折叠 → 用户展开 workspace、展开 docs、展开 sample-media 后又收起 sample-media
  let state = helpers.loadResourceDrawerTreeState(wsDir, storage);
  state = helpers.toggleResourceRootState(state, "workspace");
  state = helpers.toggleResourceDirState(state, "workspace", "docs");
  state = helpers.toggleResourceDirState(state, "workspace", "docs/chapters");
  state = helpers.toggleResourceRootState(state, "sample-media");
  state = helpers.toggleResourceRootState(state, "sample-media"); // 显式收起 -> false
  helpers.saveResourceDrawerTreeState(wsDir, state, storage);

  // 模拟切换至 Settings 页（ResourceDrawer 卸载）再切回 Canvas（重新挂载，使用正斜杠路径）
  const remounted = helpers.hydrateResourceDrawerTreeState(
    "C:/Users/alice/CalciteProjects/story-a/",
    ["workspace", "sample-media", "external-repo"],
    storage,
  );
  assert.equal(remounted.pruned, false);
  assert.equal(remounted.state.expandedRoots["external-repo"], undefined, "未操作过的新外部挂载不得自动展开");
  assert.deepEqual(remounted.state, {
    expandedRoots: {
      workspace: true,
      "sample-media": false,
    },
    expandedDirs: {
      "workspace::docs": true,
      "workspace::docs/chapters": true,
    },
  });

  // 校验重挂载后需要重新拉取树的目录清单：只加载真正展开的根与子目录
  const targets = helpers.collectTreeTargetsToLoad(remounted.state, [
    "workspace",
    "sample-media",
    "external-repo",
  ]);
  assert.deepEqual(targets, [
    { alias: "workspace", subPath: "" },
    { alias: "workspace", subPath: "docs" },
    { alias: "workspace", subPath: "docs/chapters" },
  ]);
});

test("多工作区隔离：切换工作区 A/B 互不串味，切回 A 完整恢复最后状态", () => {
  const storage = createMemoryStorage();
  const wsA = "C:/Projects/workspace-a";
  const wsB = "C:/Projects/workspace-b";

  let stateA = helpers.createEmptyResourceDrawerTreeState();
  stateA = helpers.toggleResourceRootState(stateA, "workspace");
  stateA = helpers.toggleResourceDirState(stateA, "workspace", "src");
  helpers.saveResourceDrawerTreeState(wsA, stateA, storage);

  let stateB = helpers.createEmptyResourceDrawerTreeState();
  stateB = helpers.toggleResourceRootState(stateB, "assets");
  stateB = helpers.toggleResourceDirState(stateB, "assets", "video");
  helpers.saveResourceDrawerTreeState(wsB, stateB, storage);

  // 切到 B：只看到 B 的状态
  const loadedB = helpers.hydrateResourceDrawerTreeState(wsB, ["workspace", "assets"], storage);
  assert.deepEqual(loadedB.state, {
    expandedRoots: { assets: true },
    expandedDirs: { "assets::video": true },
  });

  // 切回 A：完整恢复 A 的状态
  const loadedA = helpers.hydrateResourceDrawerTreeState(wsA, ["workspace", "external"], storage);
  assert.deepEqual(loadedA.state, {
    expandedRoots: { workspace: true },
    expandedDirs: { "workspace::src": true },
  });
});

test("显式添加新挂载（setResourceRootExpanded）只展开新增挂载，不干扰其他挂载状态", () => {
  const storage = createMemoryStorage();
  const ws = "C:/Projects/alpha";

  const initial: ResourceDrawerTreeState = {
    expandedRoots: { workspace: false, "old-mount": false },
    expandedDirs: { "workspace::notes": true },
  };
  helpers.saveResourceDrawerTreeState(ws, initial, storage);

  const next = helpers.setResourceRootExpanded(initial, "new-media", true);
  helpers.saveResourceDrawerTreeState(ws, next, storage);

  const restored = helpers.hydrateResourceDrawerTreeState(
    ws,
    ["workspace", "old-mount", "new-media"],
    storage,
  );
  assert.deepEqual(restored.state, {
    expandedRoots: { workspace: false, "old-mount": false, "new-media": true },
    expandedDirs: { "workspace::notes": true },
  });
  assert.deepEqual(
    helpers.collectTreeTargetsToLoad(restored.state, ["workspace", "old-mount", "new-media"]),
    [{ alias: "new-media", subPath: "" }],
    "已收起的 workspace 与 old-mount 不应拉取，即使 workspace 下保留了已开子目录记录",
  );
  // 当用户稍后手动展开 workspace 时，其内部曾展开的子目录也能被 collectOpenSubpathsForAlias 找回并加载
  assert.deepEqual(helpers.collectOpenSubpathsForAlias(restored.state, "workspace"), ["notes"]);
});

test("移除挂载后 hydrate 自动清理失效条目，同时保留现存挂载的 true/false 状态", () => {
  const storage = createMemoryStorage();
  const ws = "C:/Projects/prune-test";

  helpers.saveResourceDrawerTreeState(
    ws,
    {
      expandedRoots: { workspace: true, kept: false, removed: true },
      expandedDirs: {
        "workspace::docs": true,
        "kept::img": false,
        "removed::old/sub": true,
      },
    },
    storage,
  );

  const hydrated = helpers.hydrateResourceDrawerTreeState(ws, ["workspace", "kept"], storage);
  assert.equal(hydrated.pruned, true);
  assert.deepEqual(hydrated.state, {
    expandedRoots: { workspace: true, kept: false },
    expandedDirs: {
      "workspace::docs": true,
      "kept::img": false,
    },
  });
});

test("localStorage 损坏 JSON / 非法结构 / 禁用或抛错时安全降级为全折叠，不崩溃", () => {
  const storage = createMemoryStorage();
  const key = helpers.resourceDrawerTreeStorageKey("C:/Projects/broken");

  storage.setItem(key, "{not-valid-json");
  assert.deepEqual(helpers.loadResourceDrawerTreeState("C:/Projects/broken", storage), {
    expandedRoots: {},
    expandedDirs: {},
  });

  storage.setItem(key, JSON.stringify({ expandedRoots: { workspace: "yes", ok: true }, expandedDirs: { bad: true, "ok::a": 123, "ok::b": true } }));
  assert.deepEqual(helpers.loadResourceDrawerTreeState("C:/Projects/broken", storage), {
    expandedRoots: { ok: true },
    expandedDirs: { "ok::b": true },
  });

  // null storage / 抛错 storage
  assert.deepEqual(helpers.loadResourceDrawerTreeState("C:/Projects/broken", null), {
    expandedRoots: {},
    expandedDirs: {},
  });
  const throwingStorage: ResourceTreeStorageLike = {
    getItem() { throw new Error("SecurityError"); },
    setItem() { throw new Error("QuotaExceededError"); },
  };
  assert.doesNotThrow(() => helpers.saveResourceDrawerTreeState("C:/Projects/broken", { expandedRoots: { workspace: true }, expandedDirs: {} }, throwingStorage));
  assert.deepEqual(helpers.loadResourceDrawerTreeState("C:/Projects/broken", throwingStorage), {
    expandedRoots: {},
    expandedDirs: {},
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 4. 源码级防回归断言：loadMounts 不再强行自动展开，且完整接线持久化与广播
// ═══════════════════════════════════════════════════════════════════════

test("源码回归：loadMounts 绝不再自动设置 next[m.alias] = true 或 next.workspace = true", () => {
  const loadMountsStart = drawerSource.indexOf("const loadMounts = useCallback");
  const loadMountsEnd = drawerSource.indexOf("useEffect(() => {", loadMountsStart);
  assert.ok(loadMountsStart > 0 && loadMountsEnd > loadMountsStart, "未找到 loadMounts 定义");

  const loadMountsBody = drawerSource.slice(loadMountsStart, loadMountsEnd);
  assert.doesNotMatch(
    loadMountsBody,
    /next\[m\.alias\]\s*=\s*true/,
    "loadMounts 不得再强制自动展开外部挂载根目录",
  );
  assert.doesNotMatch(
    loadMountsBody,
    /next\.workspace\s*=\s*true/,
    "loadMounts 不得再强制自动展开 @workspace",
  );
  assert.doesNotMatch(
    loadMountsBody,
    /for\s*\(const\s+m\s+of\s+nextMounts\)\s*\{\s*void\s+loadTree\(m\.alias,\s*""\)/,
    "loadMounts 不得无条件为所有外部挂载调用 loadTree",
  );
  assert.match(loadMountsBody, /hydrateResourceDrawerTreeState\(/);
  assert.match(loadMountsBody, /collectTreeTargetsToLoad\(/);
});

test("源码回归：toggleRoot / toggleDir / submitAdd 全部写入持久化，且保留 mounts 事件广播与监听", () => {
  const toggleRootIdx = drawerSource.indexOf("const toggleRoot = useCallback");
  const toggleDirIdx = drawerSource.indexOf("const toggleDir = useCallback");
  const childEntriesIdx = drawerSource.indexOf("const childEntries = useCallback");
  const submitAddIdx = drawerSource.indexOf("const submitAdd = useCallback");
  const toggleAccessIdx = drawerSource.indexOf("const toggleMountAccess = useCallback");

  assert.ok(toggleRootIdx > 0 && toggleDirIdx > toggleRootIdx && childEntriesIdx > toggleDirIdx);
  assert.ok(submitAddIdx > 0 && toggleAccessIdx > submitAddIdx);

  const toggleRootBody = drawerSource.slice(toggleRootIdx, toggleDirIdx);
  const toggleDirBody = drawerSource.slice(toggleDirIdx, childEntriesIdx);
  const submitAddBody = drawerSource.slice(submitAddIdx, toggleAccessIdx);

  assert.match(toggleRootBody, /saveResourceDrawerTreeState\(/);
  assert.match(toggleDirBody, /saveResourceDrawerTreeState\(/);
  assert.match(submitAddBody, /setResourceRootExpanded\(/);
  assert.match(submitAddBody, /saveResourceDrawerTreeState\(/);

  // 确认持久化在 await loadMounts() 之前写入，避免被 loadMounts 覆盖
  assert.ok(
    submitAddBody.indexOf("saveResourceDrawerTreeState(") < submitAddBody.indexOf("await loadMounts()"),
    "submitAdd 必须先持久化新增挂载展开态，再调用 loadMounts()",
  );

  // 保留既有事件广播与监听契约
  assert.match(drawerSource, /notifyMountsChanged\(\)/);
  assert.match(drawerSource, /CALCITE_MOUNTS_CHANGED_EVENT/);
  assert.match(drawerSource, /expandedDirs\[resourceDirStateKey\(alias,\s*entry\.relativePath\)\]\s*===\s*true/);
});
