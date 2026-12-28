/**
 * 前端会话标注纯逻辑、图片仿射几何与 DemoDaemon 单元测试（T01/T02/T03/T04/T12）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readAssistantUnitSources } from "./support/read-sources.ts";
import {
  buildSafeTextSpan,
  detectBrokenRefMentions,
  formatOrdinalBadge,
  normalizeRefMarkersForCopy,
  parseRefTokensStreaming,
  relocateTextSpan,
  SelectionDraftController,
  sha256HexSync,
  UNBOUND_SCOPE,
  type SelectionScope,
} from "../lib/conversation-annotations.ts";
import {
  computePointContextWindow,
  normalizedPointToPixel,
  normalizedPointToViewport,
  normalizedRectToPixelCrop,
  rotatedDisplayPercent,
  viewportPointToNormalized,
  viewportRectToNormalized,
  type ImageViewportTransform,
} from "../lib/image-annotation-geometry.ts";
import { DemoDaemon } from "../api/demo-daemon.ts";

test("T03 图片正逆投影误差 <= 1 原图像素（缩放、旋转 0/90/180/270、水平翻转、留白、DPR 无关）", () => {
  const basePoint = [0.625, 0.34] as const;
  const size = [1600, 900] as const;
  assert.deepEqual(normalizedPointToPixel(basePoint, size), [1000, 306]);
  // 顺时针 90° 后显示在 (66%, 62.5%)
  const [rx, ry] = rotatedDisplayPercent(basePoint, 90);
  assert.ok(Math.abs(rx - 66) < 1e-6);
  assert.ok(Math.abs(ry - 62.5) < 1e-6);

  // 恰好 100% 落点取最后一个像素
  assert.deepEqual(normalizedPointToPixel([1, 1], size), [1599, 899]);

  // 25% 短边上下文窗口（900 * 0.25 = 225px），碰角内移不越界
  const cornerWin = computePointContextWindow([0.01, 0.01], size, 0.25);
  assert.equal(cornerWin[0], 0);
  assert.equal(cornerWin[1], 0);
  const cropPx = normalizedRectToPixelCrop(cornerWin, size);
  assert.equal(cropPx.width, 225);
  assert.equal(cropPx.height, 225);

  const rotations = [0, 90, 180, 270] as const;
  for (const rotation of rotations) {
    for (const flipH of [false, true]) {
      for (const zoom of [0.5, 1, 2.35]) {
        const vt: ImageViewportTransform = {
          naturalWidth: 1600,
          naturalHeight: 900,
          containerLeft: 120,
          containerTop: 80,
          containerWidth: 900,
          containerHeight: 700, // 含上下留白
          zoom,
          panX: 35,
          panY: -22,
          rotation,
          flipH,
        };
        const [vx, vy] = normalizedPointToViewport(basePoint, vt);
        const recovered = viewportPointToNormalized(vx, vy, vt, false);
        assert.ok(recovered, `rotation=${rotation}, flipH=${flipH}, zoom=${zoom} 应命中图内`);
        const dxPx = Math.abs(recovered[0] - basePoint[0]) * 1600;
        const dyPx = Math.abs(recovered[1] - basePoint[1]) * 900;
        assert.ok(dxPx <= 1e-6 && dyPx <= 1e-6, `误差超标: dx=${dxPx}, dy=${dyPx}`);

        // 图面外留白区域返回 null（zoom=1 时容器上下留白；任意缩放时远端留白）
        if (zoom <= 1 && rotation === 0) {
          assert.equal(viewportPointToNormalized(vt.containerLeft + 5, vt.containerTop + 5, vt, false), null);
        }
        assert.equal(viewportPointToNormalized(vt.containerLeft - 5000, vt.containerTop - 5000, vt, false), null);
      }
    }
  }

  // 框选超出图面截断到 [0, 1]
  const vt: ImageViewportTransform = {
    naturalWidth: 1600,
    naturalHeight: 900,
    containerLeft: 100,
    containerTop: 100,
    containerWidth: 800,
    containerHeight: 450,
    zoom: 1,
    panX: 0,
    panY: 0,
    rotation: 90,
    flipH: false,
  };
  const rect = viewportRectToNormalized(-500, -500, 1500, 1500, vt);
  assert.ok(rect);
  assert.deepEqual(rect, [0, 0, 1, 1]);
});

test("T04 / T01 / T02 草稿隔离、编号单调不复用、撤销、发送冻结与失败恢复", () => {
  const ctrl = new SelectionDraftController();
  const s1: SelectionScope = { workspaceId: "ws", graphId: "g1", branchId: "main", threadId: "th1" };
  const s2: SelectionScope = { workspaceId: "ws", graphId: "g1", branchId: "main", threadId: "th2" };

  // 无图包暂选 → 绑定后自动领养
  ctrl.add(UNBOUND_SCOPE, {
    origin: { kind: "buffer", tabId: "t0", label: "notes.md" },
    revision: sha256HexSync("hello"),
    target: { kind: "text", representation: "source", span: buildSafeTextSpan("hello", 0, 5)! },
    snapshot: { label: "notes.md", excerpt: "hello", images: [] },
  });
  assert.equal(ctrl.adoptUnboundDraft(s1), 1);
  assert.equal(ctrl.getDraft(UNBOUND_SCOPE).items.length, 0);
  assert.equal(ctrl.getDraft(s1).items.length, 1);
  assert.equal(ctrl.getDraft(s2).items.length, 0); // 跨线程隔离

  const it2 = ctrl.add(s1, {
    origin: { kind: "buffer", tabId: "t1", label: "a.ts" },
    revision: sha256HexSync("line2"),
    target: { kind: "text", representation: "source", span: buildSafeTextSpan("line2", 0, 5)! },
    snapshot: { label: "a.ts", excerpt: "line2", images: [] },
    instruction: "检查这里",
  })!;
  const it3 = ctrl.add(s1, {
    origin: { kind: "buffer", tabId: "t2", label: "b.ts" },
    revision: sha256HexSync("line3"),
    target: { kind: "text", representation: "source", span: buildSafeTextSpan("line3", 0, 5)! },
    snapshot: { label: "b.ts", excerpt: "line3", images: [] },
  })!;
  assert.equal(it2.ordinal, 2);
  assert.equal(it3.ordinal, 3);

  // 删 ② 不把 ③ 改成 ②，正文含失效引用可检出
  ctrl.remove(s1, it2.id);
  const afterDel = ctrl.getDraft(s1);
  assert.deepEqual(
    afterDel.items.map((i) => i.ordinal),
    [1, 3],
  );
  assert.deepEqual(detectBrokenRefMentions("请把 ② 和 ③ 合并", afterDel.items), [2]);

  // 撤销恢复 ②
  const restored = ctrl.undo(s1);
  assert.equal(restored?.ordinal, 2);
  assert.deepEqual(
    ctrl.getDraft(s1).items.map((i) => i.ordinal),
    [1, 2, 3],
  );

  // 冻结发送期间新加入条目进入下一份草稿；若原发送被拒则完整恢复并保留新项
  const frozen = ctrl.freeze(s1, "合并检查");
  assert.equal(frozen.selectionBundle.items.length, 3);
  assert.equal(ctrl.getDraft(s1).items.length, 0);

  ctrl.add(s1, {
    origin: { kind: "buffer", tabId: "t3", label: "next.ts" },
    revision: sha256HexSync("next"),
    target: { kind: "text", representation: "source", span: buildSafeTextSpan("next", 0, 4)! },
    snapshot: { label: "next.ts", excerpt: "next", images: [] },
  });
  ctrl.settle(s1, frozen.selectionBundle.requestId, "rejected");
  assert.equal(ctrl.getDraft(s1).items.length, 4);

  // UTF-16 代理对安全切片（emoji 不被切半）
  const emojiText = "你好🚀世界";
  const span = buildSafeTextSpan(emojiText, 2, 3)!; // 3 落在代理对中间，应自动对齐到完整 🚀
  assert.equal(span.exact, "🚀");
  assert.equal(relocateTextSpan(emojiText, span).status, "exact");
});

test("[[ref:N]] 流式分块缓冲防闪烁与纯文本复制归一化", () => {
  const valid = new Set([1, 3]);
  const s1 = parseRefTokensStreaming("请看 [[ref:1]] 和 [[ref:", valid, true);
  assert.equal(s1.bufferedTail, "[[ref:");
  assert.deepEqual(s1.segments, [
    { type: "text", text: "请看 " },
    { type: "ref", ordinal: 1, badge: "①" },
    { type: "text", text: " 和 " },
  ]);

  const s2 = parseRefTokensStreaming("请看 [[ref:1]] 和 [[ref:3]] 与 [[ref:9]]", valid, false);
  assert.equal(s2.bufferedTail, "");
  assert.equal(s2.segments.filter((x) => x.type === "ref").length, 2);
  assert.equal(
    normalizeRefMarkersForCopy("参考 [[ref:1]]、[[ref:3]]、[[ref:9]]", [{ ordinal: 1 }, { ordinal: 3 }]),
    "参考 ①、③、[[ref:9]]",
  );
  assert.equal(formatOrdinalBadge(21), "[21]");
});

test("T12 DemoDaemon 兼容：list_methods + send_message(selectionBundle) + get_selection_image", async () => {
  const demo = new DemoDaemon();
  const methods = await demo.rpc<string[]>("system.list_methods");
  assert.ok(methods.includes("assistant.get_selection_image"));

  const graphs = await demo.rpc<Array<{ graphId: string }>>("workspace.list_graphs");
  const graphId = graphs[0]!.graphId;
  const thread = await demo.rpc<{ threadId: string }>("assistant.create_thread", { graphId, title: "Demo标注" });

  const fakePngB64 = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
    0, 0, 0, 16, 0, 0, 0, 16, 8, 2, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]).toString("base64");
  const digest = sha256HexSync(fakePngB64);

  const sent = await demo.rpc<{ turnId: string; threadId: string }>("assistant.send_message", {
    graphId,
    threadId: thread.threadId,
    content: "",
    selectionBundle: {
      version: 1,
      requestId: "req-demo-1",
      delivery: "selectedEvidence",
      items: [
        {
          id: "sel-demo-1",
          ordinal: 1,
          origin: { kind: "asset", uri: "mount://workspace/demo.png" },
          revision: sha256HexSync("demo"),
          target: { kind: "point", at: [0.5, 0.5], size: [16, 16], window: [0, 0, 1, 1] },
          snapshot: {
            label: "demo.png · 50%, 50%",
            images: [{ digest, role: "detail", mime: "image/png", width: 16, height: 16 }],
          },
          instruction: "看看这里",
        },
      ],
      blobs: [{ digest, base64: fakePngB64 }],
    },
  });
  assert.ok(sent.turnId);

  const detail = await demo.rpc<{ messages: Array<{ id: string }> }>("assistant.get_thread", {
    graphId,
    threadId: thread.threadId,
  });
  const img = await demo.rpc<{ base64: string; width: number }>("assistant.get_selection_image", {
    graphId,
    threadId: thread.threadId,
    messageId: detail.messages[0]!.id,
    digest,
  });
  assert.equal(img.width, 16);
  assert.equal(img.base64, fakePngB64);
});

test("Stage 4 回归锁死：发送后按 requestId 合并乐观消息 ID 且历史卡片整卡可点", () => {
  const drawerSrc = readAssistantUnitSources();
  assert.match(
    drawerSrc,
    /assistant\.get_thread[\s\S]*?serverUserMsg[\s\S]*?m\.id === optimisticMsgId[\s\S]*?id: serverUserMsg\.id/,
    "发送成功后必须以服务端真实消息 ID 替换乐观消息 ID，防止未刷新点卡触发 get_selection_image 404",
  );
  const msgCardsSrc = readFileSync(
    resolve(import.meta.dirname, "../components/annotations/MessageSelectionText.tsx"),
    "utf8",
  );
  assert.match(
    msgCardsSrc,
    /data-testid=\{`history-selection-card-\$\{item\.ordinal\}`\}[\s\S]*?onClick=\{\(\) => onInspect\(item\)\}/,
    "历史标注卡片外层容器本身必须响应点击打开快照",
  );
});
