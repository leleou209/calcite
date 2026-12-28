/**
 * ProjectRegistry 活跃项目持久化回归（2026-12-07 实机：桌面每次重启都回到 default 工作区）。
 *
 * 根因：`projects.json` 只存历史列表，不存 `activeProjectId`，桌面 `defaultWorkspaceDir()`
 * 读不到上次项目 → 永远回落 ~/CalciteProjects/default。本测试固化「活跃项目落盘 + 删除自愈」。
 *
 * —— 小P
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectRegistry } from "@calcite/daemon";

function dirs(): { agent: string; a: string; b: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "calcite-projects-"));
  const agent = join(root, "agent");
  const a = join(root, "ws-a");
  const b = join(root, "ws-b");
  mkdirSync(agent, { recursive: true });
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  return { agent, a, b, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("活跃项目落盘：重启后 getActiveProjectId 仍指向最后打开的项目", () => {
  const { agent, a, b, cleanup } = dirs();
  try {
    const registry = new ProjectRegistry({ agentDir: agent });
    const first = registry.registerOrTouch(a, "甲");
    registry.registerOrTouch(b, "乙");
    assert.equal(registry.getActiveProjectId(), registry.findByPath(b)?.id);

    // 新实例 = 重启：从 projects.json 读回 activeProjectId
    const restarted = new ProjectRegistry({ agentDir: agent });
    assert.equal(restarted.getActiveProjectId(), restarted.findByPath(b)?.id);
    assert.equal(restarted.findByPath(b)?.id, registry.findByPath(b)?.id);
    assert.notEqual(restarted.findByPath(a)?.id, restarted.findByPath(b)?.id, "两个目录必须是不同项目");
    assert.equal(restarted.findByPath(a)?.id, first.id, "同一路径必须复用同一项目 id");

    // 显式切换 + 删除当前活跃 → active 必须自愈清空
    restarted.setActive(first.id);
    assert.equal(new ProjectRegistry({ agentDir: agent }).getActiveProjectId(), first.id);
    restarted.remove(first.id);
    assert.equal(restarted.getActiveProjectId(), undefined);
    assert.equal(new ProjectRegistry({ agentDir: agent }).getActiveProjectId(), undefined);
  } finally {
    cleanup();
  }
});

test("旧格式 projects.json（无 activeProjectId）可读；pruneMissing 清掉失效/临时记录且保留活跃", () => {
  const { agent, a, b, cleanup } = dirs();
  try {
    writeFileSync(
      join(agent, "projects.json"),
      JSON.stringify({
        schemaVersion: 1,
        projects: [
          { id: "proj-old", name: "甲", path: a, lastOpenedAt: 1 },
          { id: "proj-gone", name: "幽灵", path: join(agent, "no-such-dir"), lastOpenedAt: 2 },
          { id: "proj-tmp", name: "临时", path: join(tmpdir(), "calcite-tmp-leftover"), lastOpenedAt: 3 },
        ],
      }),
      "utf8",
    );
    const registry = new ProjectRegistry({ agentDir: agent });
    assert.equal(registry.getActiveProjectId(), undefined);
    assert.equal(registry.list().length, 3);

    const pruned = registry.pruneMissing("proj-tmp");
    assert.ok(pruned.removed >= 1, "失效/临时记录应被清理");
    assert.ok(registry.get("proj-tmp"), "活跃项目即便在临时目录也要保留");
    assert.equal(registry.get("proj-gone"), undefined);
    const onDisk = JSON.parse(readFileSync(join(agent, "projects.json"), "utf8")) as { projects: unknown[] };
    assert.equal(onDisk.projects.length, registry.list().length, "清理结果需落盘");
    assert.ok(b.length > 0);
  } finally {
    cleanup();
  }
});
