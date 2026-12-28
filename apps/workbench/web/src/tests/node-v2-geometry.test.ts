import assert from "node:assert/strict";
import test from "node:test";
import {
  GEOMETRY_MOLD_CATALOG,
  blueprintFromLegacyPresentation,
  blueprintToPolygon,
  compileNodeGeometry,
  createMoldBlueprint,
  createWeldedCartridgeBlueprint,
  finalizePenPolygon,
  insertVertexOnEdge,
  isGridConnected,
  moveEdgeWithSymmetry,
  moveVertexWithSymmetry,
  projectPointOntoPolygonPerimeter,
  removeVertexFromPolygon,
  stretchGeometryBlueprint,
  toggleCellWithSymmetry,
  toggleChamferWithSymmetry,
} from "../units/node/geometry/index.ts";

test("Wave N1-1: 所有内置白模模具均编译出闭合 SVG 轮廓、内裁切路径与合法安全内容区", () => {
  assert.ok(GEOMETRY_MOLD_CATALOG.length >= 6);
  for (const mold of GEOMETRY_MOLD_CATALOG) {
    if (mold.blueprint.mode !== "welded") {
      assert.ok(isGridConnected(mold.blueprint.cells), `${mold.id} 必须单连通`);
    }
    const compiled = compileNodeGeometry(mold.blueprint, {
      sockets: [
        { portId: "in", direction: "in", label: "输入", dataType: "text" },
        { portId: "out", direction: "out", label: "输出", dataType: "text" },
      ],
    });
    assert.ok(compiled.outlinePath.startsWith("M") && compiled.outlinePath.endsWith("Z"), `${mold.id} outlinePath 必须闭合`);
    assert.ok(compiled.clipPath.startsWith("M") && compiled.clipPath.endsWith("Z"), `${mold.id} clipPath 必须闭合`);
    assert.ok(compiled.safeContentRect.w >= 48 && compiled.safeContentRect.h >= 32, `${mold.id} 安全内容区不可坍塌`);
    assert.equal(compiled.sockets.length, 2, `${mold.id} 必须正确放置 2 个槽位`);
    for (const s of compiled.sockets) {
      assert.ok(s.x >= 0 && s.x <= compiled.width, `${mold.id} 槽位 x 越界`);
      assert.ok(s.y >= 0 && s.y <= compiled.height, `${mold.id} 槽位 y 越界`);
    }
  }
});

test("Wave N1-2: 凸字双翼白模在左翼输入槽位增多时触发弹性行扩充并自动对称带动右翼形变", () => {
  const convex = createMoldBlueprint("convex-wing");
  const base = compileNodeGeometry(convex, {
    sockets: [
      { portId: "in1", direction: "in", dataType: "text" },
      { portId: "in2", direction: "in", dataType: "image" },
      { portId: "out1", direction: "out", dataType: "text" },
    ],
  });
  assert.equal(base.rows, 5);
  assert.equal(base.isCustomSilhouette, true);

  // 注入 5 个输入槽位（超过左翼默认 3 格上限）
  const expanded = compileNodeGeometry(convex, {
    sockets: [
      { portId: "in1", direction: "in", dataType: "text" },
      { portId: "in2", direction: "in", dataType: "image" },
      { portId: "in3", direction: "in", dataType: "json" },
      { portId: "param:temp", direction: "in", dataType: "param", isParamSocket: true },
      { portId: "param:steps", direction: "in", dataType: "param", isParamSocket: true },
      { portId: "out1", direction: "out", dataType: "text" },
    ],
  });
  assert.ok(expanded.rows >= 7, `预期弹性扩行 >= 7，实际=${expanded.rows}`);
  assert.ok(expanded.expandedDelta.rows >= 2);

  // 对称联动校验：左翼（col=0）与右翼（col=cols-1）必须拥有完全一致的行分布
  const leftWingRows = expanded.cells.filter((c) => c.col === 0).map((c) => c.row).sort((a, b) => a - b);
  const rightWingRows = expanded.cells.filter((c) => c.col === expanded.cols - 1).map((c) => c.row).sort((a, b) => a - b);
  assert.deepEqual(leftWingRows, rightWingRows, "左右翼必须对称联动扩展");
  assert.ok(leftWingRows.length >= 5, "左翼至少容纳全部 5 个输入槽位");

  // 校验全部 5 个输入槽位 y 坐标互不重叠且严格位于左翼最外边 x=0
  const inSlots = expanded.sockets.filter((s) => s.direction === "in");
  assert.equal(inSlots.length, 5);
  const uniqueYs = new Set(inSlots.map((s) => s.y));
  assert.equal(uniqueYs.size, 5, "5 个输入槽位不得重叠");
  assert.ok(inSlots.every((s) => s.x === 0), "凸字左翼槽位必须精准贴在左翼外轮廓 x=0");
});

test("Wave N1-3: SD 卡白模在现场拉伸（resizeDelta）后保持右上 45° 斜切角不撕裂、不移位", () => {
  const sd = createMoldBlueprint("sd-card");
  const base = compileNodeGeometry(sd);
  const stretched = compileNodeGeometry(sd, {
    resizeDelta: { cols: 2, rows: 2 },
  });
  assert.equal(stretched.cols, base.cols + 2);
  assert.equal(stretched.rows, base.rows + 2);
  const trCell = stretched.cells.find((c) => c.col === stretched.cols - 1 && c.row === 0);
  assert.equal(trCell?.chamfer, "tr", "右上角 45° 斜切必须仍牢牢锚定在拉伸后的新右上外角");
  const allChamfers = stretched.cells.filter((c) => c.chamfer);
  assert.equal(allChamfers.length, 1, "弹性切片插入不得把右上切角复制分裂成多个切角");
});

test("Wave N1-4: 工厂方格雕刻镜像对称与断岛防护", () => {
  const rect = createMoldBlueprint("rect"); // 9x5, symmetry: both
  // 删除一个角格：因 symmetry="both"，四个角同时对称切掉，仍单连通
  const carved = toggleCellWithSymmetry(rect, 0, 0, "remove");
  assert.equal(carved.cells.length, rect.cells.length - 4);
  assert.ok(isGridConnected(carved.cells));

  // 在右上角加斜切角（symmetry="both" 时四个外角同时对称斜切）
  const chamfered = toggleChamferWithSymmetry(rect, 8, 0);
  const chamfers = chamfered.cells.filter((c) => c.chamfer);
  assert.equal(chamfers.length, 4, "双向对称切换外角斜切应同时生成 4 个对称斜角");

  // 尝试把中间整列挖空导致断岛：必须被连通性护栏拒绝
  const narrowBridge = {
    ...rect,
    symmetry: "none" as const,
    cells: [
      { col: 0, row: 0, role: "body" as const },
      { col: 1, row: 0, role: "body" as const },
      { col: 2, row: 0, role: "body" as const },
    ],
  };
  const rejected = toggleCellWithSymmetry(narrowBridge, 1, 0, "remove");
  assert.equal(rejected.cells.length, 3, "会导致断岛的擦格操作必须被拒绝");
});

test("Wave N1-5: 收缩态自动派生保留基因 + 旧图谱无损映射", () => {
  const sd = createMoldBlueprint("sd-card");
  const collapsed = compileNodeGeometry(sd, {
    collapsed: true,
    sockets: [
      { portId: "in", direction: "in", dataType: "text" },
      { portId: "out", direction: "out", dataType: "image" },
    ],
  });
  assert.equal(collapsed.rows, 2, "收缩态默认塌缩为 2 行紧凑块");
  assert.ok(collapsed.cells.some((c) => c.chamfer === "tr"), "收缩态保留 SD 卡右上切角基因");

  const legacyBp = blueprintFromLegacyPresentation({ w: 280, h: 168, shape: "card", borderRadius: 12 });
  const legacyCompiled = compileNodeGeometry(legacyBp);
  assert.equal(legacyCompiled.width, 280);
  assert.equal(legacyCompiled.height, 168);
});

test("Wave N6-1: 拿点连线（Pen）绘制六边形/倒角多边形编译出闭合轮廓、顶点/边表与贴边槽位", () => {
  const hex = finalizePenPolygon([
    { x: 2, y: 1 },
    { x: 8, y: 1 },
    { x: 10, y: 3 },
    { x: 8, y: 5 },
    { x: 2, y: 5 },
    { x: 0, y: 3 },
  ]);
  assert.ok(hex, "合法六边形应成功生成 polygon 蓝图");
  assert.equal(hex.mode, "polygon");
  assert.equal(hex.vertices?.length, 6);

  const compiled = compileNodeGeometry(hex, {
    sockets: [
      { portId: "in", direction: "in", dataType: "text" },
      { portId: "out", direction: "out", dataType: "json" },
    ],
  });
  assert.equal(compiled.mode, "polygon");
  assert.equal(compiled.isCustomSilhouette, true);
  assert.equal(compiled.vertices.length, 6);
  assert.equal(compiled.edges.length, 6);
  assert.ok(compiled.outlinePath.startsWith("M") && compiled.outlinePath.endsWith("Z"));
  assert.ok(compiled.clipPath.startsWith("M") && compiled.clipPath.endsWith("Z"));
  assert.ok(compiled.safeContentRect.w >= 48 && compiled.safeContentRect.h >= 32);
  assert.equal(compiled.sockets.length, 2);
  // 即使六边形左右只有斜边，槽位也必须精准落在斜边上而非悬空在矩形包围盒外
  for (const s of compiled.sockets) {
    assert.ok(typeof s.edgeIndex === "number" && s.edgeIndex >= 0 && s.edgeIndex < 6);
    assert.ok(s.x >= 0 && s.x <= compiled.width);
    assert.ok(s.y >= 0 && s.y <= compiled.height);
  }
});

test("Wave N6-2: 方格模具无损转多边形、对称拖点、边中点加点、删点护栏与中轴拉伸", () => {
  const sd = createMoldBlueprint("sd-card");
  const poly = blueprintToPolygon(sd);
  assert.equal(poly.mode, "polygon");
  assert.ok((poly.vertices?.length ?? 0) >= 6, "SD 卡转多边形后应保留斜角与卡槽全部顶点");

  // 边中点加点 → 顶点数 +1
  const { blueprint: splitBp, insertedIndex } = insertVertexOnEdge(poly, 0, 3.5, 0);
  assert.equal(insertedIndex, 1);
  assert.equal(splitBp.vertices!.length, poly.vertices!.length + 1);

  // 对称拖点（horizontal）：拖动顶左顶点应同步镜像顶右顶点，形成等腰梯形
  const symRect = { ...blueprintToPolygon(createMoldBlueprint("rect")), symmetry: "horizontal" as const };
  const moved = moveVertexWithSymmetry(symRect, 0, 1, 0, 0.5);
  assert.equal(moved.vertices![0]!.x, 1);
  assert.equal(moved.vertices![1]!.x, 8, "水平对称模式拖动左上点 (+1) 应镜像右上点 (-1)");
  assert.equal(moved.vertices![2]!.x, 9, "底边右下点保持原位");
  assert.equal(moved.vertices![3]!.x, 0, "底边左下点保持原位");

  // 四向对称拖动矩形顶左顶点：四角同步内缩，宽度对称缩小 2 格
  const bothRect = blueprintToPolygon(createMoldBlueprint("rect"));
  const shrunk = moveVertexWithSymmetry(bothRect, 0, 1, 0, 0.5);
  assert.equal(Math.max(...shrunk.vertices!.map((v) => v.x)), 7, "四向对称内缩 1 格应使总宽从 9 缩为 7");

  // 删点后保留 >= 3 顶点；三角形再删点必须被拦截
  const tri = finalizePenPolygon([
    { x: 0, y: 0 },
    { x: 6, y: 0 },
    { x: 3, y: 4 },
  ])!;
  const triAfterDel = removeVertexFromPolygon(tri, 0);
  assert.equal(triAfterDel.vertices!.length, 3, "三角形不允许继续删点");

  // 9-slice 中轴拉伸不破坏斜切角
  const stretchedPoly = stretchGeometryBlueprint(poly, 336, 224);
  const compiledStretched = compileNodeGeometry(stretchedPoly);
  assert.equal(compiledStretched.width, 336);
  assert.equal(compiledStretched.height, 224);
});

test("Wave N6-3: 端口沿多边形周长拖动投影 (edgeIndex, t) 在方格与多边形两种模式下均精准生效", () => {
  const rect = createMoldBlueprint("rect");
  const baseCompiled = compileNodeGeometry(rect, {
    sockets: [
      { portId: "in", direction: "in", dataType: "text" },
      { portId: "out", direction: "out", dataType: "json" },
    ],
  });
  // 将输出口拖到顶边中点附近 (x=126, y=2)
  const hit = projectPointOntoPolygonPerimeter(126, 2, baseCompiled.edges, 0.05);
  assert.ok(hit);
  assert.equal(hit.side, "top");
  assert.ok(Math.abs(hit.y) < 1, "投影到顶边时 y 必须贴在 0 轮廓线上");

  const anchored = {
    ...rect,
    socketAnchors: [
      { portId: "out", direction: "out" as const, side: hit.side, edgeIndex: hit.edgeIndex, t: hit.t },
    ],
  };
  const compiledAnchored = compileNodeGeometry(anchored, {
    sockets: [
      { portId: "in", direction: "in", dataType: "text" },
      { portId: "out", direction: "out", dataType: "json" },
    ],
  });
  const outSlot = compiledAnchored.sockets.find((s) => s.portId === "out");
  assert.ok(outSlot);
  assert.equal(outSlot.side, "top");
  assert.equal(outSlot.y, 0);
  assert.ok(Math.abs(outSlot.x - hit.x) < 1.5);
});

test("Wave N7-1: 一体焊接凸肩卡匣（双侧对称轨槽、空侧翼自动收平、居中上下延长、滚轮+上下省略槽、分类折叠展开）", () => {
  const bp = createWeldedCartridgeBlueprint({
    bodyWidth: 248,
    bodyHeight: 172,
    shoulderDrop: 44,
    minSlots: 4,
    maxVisibleSlots: 6,
    overflowMode: "elongate_then_scroll",
  });

  // 1. 双侧有端口（左2入、右1出）：焊为一体凸肩轮廓，左右轨条对称底端齐平
  const dual = compileNodeGeometry(bp, {
    sockets: [
      { portId: "in1", direction: "in", label: "输入1", dataType: "text" },
      { portId: "in2", direction: "in", label: "输入2", dataType: "json" },
      { portId: "out1", direction: "out", label: "输出1", dataType: "text" },
    ],
  });
  assert.equal(dual.mode, "welded");
  assert.equal(dual.rails?.length, 2);
  assert.equal(dual.weldedBody?.leftRailWidth, 34);
  assert.equal(dual.weldedBody?.rightRailWidth, 34);
  assert.equal(dual.rails![0]!.height, dual.rails![1]!.height, "左右焊接轨条应保持对称等高");
  assert.ok(dual.sockets.every((s) => s.inRailSlot === true), "全部可见端口应严丝合缝嵌在焊接轨槽内");

  // 2. 单侧 0 端口（纯源头 0 入 2 出）：左侧翼自动收平，只保留右侧输出轨
  const sourceOnly = compileNodeGeometry(bp, {
    sockets: [
      { portId: "out1", direction: "out", dataType: "text" },
      { portId: "out2", direction: "out", dataType: "image" },
    ],
  });
  assert.equal(sourceOnly.weldedBody?.leftRailWidth, 0, "0 输入源头节点应自动收平左侧翼");
  assert.equal(sourceOnly.weldedBody?.rightRailWidth, 34);

  // 3. 阶段 1（居中向上下延长）：注入 6 个输入（超过基准 4 格）→ 肩部上提 + 总高增加，全部 6 槽直接可见
  const sixIn = Array.from({ length: 6 }, (_, i) => ({
    portId: `in_${i + 1}`,
    direction: "in" as const,
    label: `输入 ${i + 1}`,
    dataType: i % 2 === 0 ? "text" : "json",
  }));
  const elongated = compileNodeGeometry(bp, {
    sockets: [...sixIn, { portId: "out1", direction: "out", dataType: "text" }],
  });
  assert.ok(elongated.height > dual.height, "6 输入应触发一体焊接轨槽居中向上下延长");
  assert.ok(elongated.weldedBody!.shoulderDrop < dual.weldedBody!.shoulderDrop, "居中延长应同时向肩部上方拓展");
  assert.equal(elongated.rails![0]!.overflowing, false, "未超 maxVisibleSlots=6 时不应触发省略");

  // 4. 阶段 2（滑轮滚槽 + 上/下 `···` 省略汇流槽）：注入 9 个输入 → 锁定上限高度并启用滚轮与省略汇流
  const nineIn = Array.from({ length: 9 }, (_, i) => ({
    portId: `in_${i + 1}`,
    direction: "in" as const,
    label: `输入 ${i + 1}`,
    dataType: i < 4 ? "text" : i < 7 ? "image" : "json",
  }));
  const scrollTop = compileNodeGeometry(bp, {
    railScroll: { in: 0 },
    sockets: [...nineIn, { portId: "out1", direction: "out", dataType: "text" }],
  });
  assert.equal(scrollTop.height, elongated.height, "超上限后高度锁定，不再无限拉高");
  const topInRail = scrollTop.rails!.find((r) => r.direction === "in")!;
  assert.equal(topInRail.overflowing, true);
  assert.equal(topInRail.dockTiles.length, 1, "顶部位置应仅显示下方 `···` 省略槽");
  assert.equal(topInRail.dockTiles[0]!.kind, "ellipsis-bottom");
  assert.equal(topInRail.dockTiles[0]!.count, 4, "6 格窗显示前 5 项 + 末格收敛剩余 4 项");

  // 滚到中间位置（scroll=1 立即露新槽 in_6；scroll=2 再推进 1 格）：上/下两层省略区同时出现，中间显示 4 个真实槽位
  const scrollStep1 = compileNodeGeometry(bp, {
    railScroll: { in: 1 },
    sockets: [...nineIn, { portId: "out1", direction: "out", dataType: "text" }],
  });
  const step1Top = scrollStep1.sockets.filter((s) => s.dockedTo === "ellipsis:in:top");
  const step1Bot = scrollStep1.sockets.filter((s) => s.dockedTo === "ellipsis:in:bottom");
  assert.equal(step1Top.length, 2, "scroll=0→1 应顺滑推进，上方隐藏前 2 个并立刻露出第 6 个端口");
  assert.equal(step1Bot.length, 3, "scroll=1 下方剩余 3 个端口停靠在下省略槽");

  const scrollMid = compileNodeGeometry(bp, {
    railScroll: { in: 2 },
    sockets: [...nineIn, { portId: "out1", direction: "out", dataType: "text" }],
  });
  const midInRail = scrollMid.rails!.find((r) => r.direction === "in")!;
  assert.equal(midInRail.dockTiles.length, 2, "滚至中部时应同时显示上方与下方两层省略汇流区");
  assert.equal(midInRail.dockTiles[0]!.kind, "ellipsis-top");
  assert.equal(midInRail.dockTiles[1]!.kind, "ellipsis-bottom");
  const dockedTop = scrollMid.sockets.filter((s) => s.dockedTo === "ellipsis:in:top");
  const dockedBot = scrollMid.sockets.filter((s) => s.dockedTo === "ellipsis:in:bottom");
  assert.equal(dockedTop.length, 3, "scroll=2 滚出上方的 3 个端口应精准停靠在上省略槽中心");
  assert.equal(dockedBot.length, 2, "scroll=2 滚出下方的 2 个端口应精准停靠在下省略槽中心");
  assert.equal(dockedTop[0]!.y, midInRail.dockTiles[0]!.cy);

  // 5. 模式 3（按分类折叠展开）：9 个输入（4 text + 3 image + 2 json）默认折叠为 3 个类簇槽；点击展开 text 组后释放出 4 个独立槽
  const folded = compileNodeGeometry(bp, {
    overflowModeOverride: "category_fold",
    sockets: [...nineIn, { portId: "out1", direction: "out", dataType: "text" }],
  });
  const foldedInRail = folded.rails!.find((r) => r.direction === "in")!;
  assert.equal(foldedInRail.dockTiles.length, 3, "3 类多端口输入应折叠为 3 个类簇槽");
  assert.ok(folded.sockets.filter((s) => s.direction === "in").every((s) => s.dockedTo?.startsWith("cat:in:")));

  const expandedText = compileNodeGeometry(bp, {
    overflowModeOverride: "category_fold",
    expandedPortGroups: new Set(["in:text"]),
    sockets: [...nineIn, { portId: "out1", direction: "out", dataType: "text" }],
  });
  const visibleTextIn = expandedText.sockets.filter((s) => s.direction === "in" && !s.dockedTo);
  assert.ok(visibleTextIn.length >= 4, "展开 text 分类后应显示其全部独立方块槽位");
});

test("Wave N7-2: 多边形整边对称推拉 (moveEdgeWithSymmetry) 与短边多端口自动延长", () => {
  const symRect = { ...blueprintToPolygon(createMoldBlueprint("rect")), symmetry: "horizontal" as const };
  // 右边（edge 1）向右推拉 +2 格 → 水平对称应联动左边向左 -2 格，总宽从 9 变为 13
  const widened = moveEdgeWithSymmetry(symRect, 1, 2, 0, 0.5);
  const spanX = Math.max(...widened.vertices!.map((v) => v.x));
  assert.equal(spanX, 13, "水平对称推拉右边 +2 格应联动对称边总宽 +4 格");

  // 矮边多边形塞入 5 个输入端口：应按真实左边长度触发延长
  const squatPoly = finalizePenPolygon([
    { x: 0, y: 0 },
    { x: 8, y: 0 },
    { x: 8, y: 2 },
    { x: 0, y: 2 },
  ])!;
  const stretched = compileNodeGeometry(squatPoly, {
    sockets: Array.from({ length: 5 }, (_, i) => ({ portId: `i${i}`, direction: "in" as const })),
  });
  assert.ok(stretched.rows >= 5, `2 格高短边挂载 5 个端口时应自动延长至 >= 5 格，实际=${stretched.rows}`);
});
