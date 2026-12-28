import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRankingService } from "../../packages/node-agent/src/model-rankings-service.ts";

const page = (n: number, hasMore: boolean) => ({
  tier: "free",
  intelligence_index_version: 5,
  pagination: { page: n, page_size: 1, total_pages: 2, has_more: hasMore },
  data: [
    {
      id: `id-${n}`,
      name: `Model ${n} (high)`,
      slug: `model-${n}`,
      release_date: "2026-08-01",
      model_creator: { name: "Acme" },
      evaluations: { artificial_analysis_intelligence_index: 40 + n },
      pricing: { price_1m_output_tokens: 10 },
    },
  ],
});

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function setup(handler: (url: string, init: RequestInit) => Response | Promise<Response>, env: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "calcite-rankings-"));
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  let clock = 1_000_000;
  const service = new ModelRankingService({
    agentDir: dir,
    env,
    now: () => clock,
    fetchFn: async (url, init) => {
      calls.push({ url, headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return handler(url, init);
    },
  });
  return { dir, service, calls, advance: (ms: number) => { clock += ms; }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("设置 Key → 分页拉取 → 写缓存；状态只含脱敏 Key，绝不含明文", async () => {
  const t = setup((url) => (url.endsWith("page=1") ? json(page(1, true)) : json(page(2, false))));
  try {
    assert.equal(t.service.status().configured, false);
    t.service.setApiKey("aa-secret-key-123456");
    const status = await t.service.refresh({ force: true });
    assert.equal(status.configured, true);
    assert.equal(status.keySource, "file");
    assert.equal(status.modelCount, 2);
    assert.equal(status.indexVersion, 5);
    assert.equal(status.refreshing, false, "refresh() 完成后返回的状态 refreshing 必须为 false");
    assert.equal(status.lastError, undefined);
    assert.equal(t.calls.length, 2, "has_more 驱动翻页，两页即止");
    assert.equal(t.calls[0]!.headers["x-api-key"], "aa-secret-key-123456", "Key 放在 x-api-key 头");
    assert.match(t.calls[0]!.url, /\/api\/v2\/language\/models\/free\?page=1$/);
    assert.ok(!JSON.stringify(status).includes("secret-key"), "状态里没有明文 Key");
    assert.match(status.keyMask!, /^aa-\*\*\*3456$/);
    assert.equal(status.source.name, "Artificial Analysis");
    assert.ok(existsSync(join(t.dir, "model-rankings.json")));
    assert.equal(t.service.getSnapshot()!.entries.length, 2);
  } finally {
    t.cleanup();
  }
});

test("24 小时内不重复刷新（节省 100 次/天额度）；过期后后台刷新；强制刷新无视缓存", async () => {
  const t = setup(() => json(page(1, false)));
  try {
    t.service.setApiKey("k-123456789");
    await t.service.refresh({ force: true });
    assert.equal(t.calls.length, 1);
    await t.service.refresh();
    assert.equal(t.calls.length, 1, "未过期，不再请求");
    t.service.maybeRefreshInBackground();
    assert.equal(t.calls.length, 1);
    t.advance(25 * 60 * 60 * 1000);
    t.service.maybeRefreshInBackground();
    await t.service.refresh(); // 与后台刷新合并（single-flight）
    assert.equal(t.calls.length, 2, "过期后只刷新一次");
    await t.service.refresh({ force: true });
    assert.equal(t.calls.length, 3);
  } finally {
    t.cleanup();
  }
});

test("失败不破坏已有缓存：401 / 429 / 超时给出明确原因；错误文本不泄漏 Key", async () => {
  let mode: "ok" | "401" | "429" | "leak" = "ok";
  const t = setup(() => {
    if (mode === "401") return json({ error: "bad" }, 401);
    if (mode === "429") return json({ error: "slow down" }, 429, { "retry-after": "3600" });
    if (mode === "leak") throw new Error("connect failed for key super-key-987654");
    return json(page(1, false));
  });
  try {
    t.service.setApiKey("super-key-987654");
    await t.service.refresh({ force: true });
    const before = t.service.getSnapshot();
    assert.ok(before);

    mode = "401";
    let status = await t.service.refresh({ force: true });
    assert.match(status.lastError!, /API Key 无效或缺失/);
    assert.equal(t.service.getSnapshot(), before, "旧缓存保留");

    mode = "429";
    status = await t.service.refresh({ force: true });
    assert.match(status.lastError!, /每日请求上限.*3600/);

    mode = "leak";
    status = await t.service.refresh({ force: true });
    assert.ok(!status.lastError!.includes("super-key-987654"), "错误文本里的 Key 被抹掉");

    mode = "ok";
    status = await t.service.refresh({ force: true });
    assert.equal(status.lastError, undefined, "成功后清除错误");
  } finally {
    t.cleanup();
  }
});

test("环境变量 Key 可用；文件 Key 优先；清除 Key 同时清掉缓存；非法 Key 被拒绝", async () => {
  const t = setup(() => json(page(1, false)), { ARTIFICIAL_ANALYSIS_API_KEY: "env-key-abcdef123" });
  try {
    assert.equal(t.service.status().keySource, "env");
    await t.service.refresh({ force: true });
    assert.equal(t.calls[0]!.headers["x-api-key"], "env-key-abcdef123");
    t.service.setApiKey("file-key-abcdef123");
    assert.equal(t.service.status().keySource, "file");
    assert.throws(() => t.service.setApiKey("bad key\nwith newline"), /非法/);
    assert.throws(() => t.service.setApiKey("   "), /非法/);
    t.service.clearApiKey();
    assert.equal(t.service.getSnapshot(), null);
    assert.ok(!existsSync(join(t.dir, "model-rankings.json")));
    assert.equal(t.service.status().keySource, "env", "清除文件 Key 后回退到环境变量");
  } finally {
    t.cleanup();
  }
});

test("重启后从磁盘缓存恢复，无需再次请求；未配置 Key 时刷新给出明确提示且不发请求", async () => {
  const t = setup(() => json(page(1, false)));
  try {
    t.service.setApiKey("persist-key-123456");
    await t.service.refresh({ force: true });
    const again = new ModelRankingService({ agentDir: t.dir, env: {}, fetchFn: async () => { throw new Error("不应联网"); } });
    assert.equal(again.getSnapshot()?.entries.length, 1);
    assert.equal(JSON.parse(readFileSync(join(t.dir, "model-rankings.json"), "utf8")).indexVersion, 5);

    const bare = setup(() => json(page(1, false)));
    try {
      const status = await bare.service.refresh({ force: true });
      assert.equal(status.configured, false);
      assert.match(status.lastError!, /尚未配置/);
      assert.equal(bare.calls.length, 0);
    } finally {
      bare.cleanup();
    }
  } finally {
    t.cleanup();
  }
});
