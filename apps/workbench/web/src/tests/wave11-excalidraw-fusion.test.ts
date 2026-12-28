/** Wave 11 · 前端单测：Obsidian .excalidraw.md 双向编解码（含 compressed-json）、语义提取与画板工作室接线。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  readCanvasUnitSources,
  readEditorsAndTerminalUnitSources,
  readKnowledgeAndResourcesUnitSources,
} from "./support/read-sources.ts";
import {
  extractExcalidrawSemantics,
  isExcalidrawFileName,
  isObsidianExcalidrawFileName,
  parseExcalidrawFile,
  serializeExcalidrawFile,
  type ExcalidrawSceneData,
} from "../lib/excalidraw-codec.ts";

const webRoot = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

test("W11-1 Excalidraw 编解码：标准 .excalidraw 与 Obsidian .excalidraw.md（普通 + LZ 压缩）无损往返", () => {
  assert.equal(isExcalidrawFileName("sketch.excalidraw"), true);
  assert.equal(isExcalidrawFileName("vault/note.excalidraw.md"), true);
  assert.equal(isObsidianExcalidrawFileName("vault/note.excalidraw.md"), true);
  assert.equal(isObsidianExcalidrawFileName("sketch.excalidraw"), false);

  const scene: ExcalidrawSceneData = {
    type: "excalidraw",
    version: 2,
    source: "calcite-workbench",
    elements: [
      { id: "r1", type: "rectangle", x: 10, y: 10, width: 120, height: 60 },
      { id: "t1", type: "text", text: "输入截图", containerId: "r1" },
      { id: "r2", type: "rectangle", x: 240, y: 10, width: 120, height: 60 },
      { id: "t2", type: "text", text: "AI 修订代码", containerId: "r2" },
      { id: "a1", type: "arrow", startBinding: { elementId: "r1" }, endBinding: { elementId: "r2" } },
      { id: "t3", type: "text", text: "把右上角按钮挪到顶栏" },
      { id: "i1", type: "image", fileId: "f1" },
    ],
    appState: { viewBackgroundColor: "#FAF8F3" },
    files: {},
  };

  // 1. 标准 JSON 往返
  const jsonText = serializeExcalidrawFile(scene, "json");
  const parsedJson = parseExcalidrawFile(jsonText);
  assert.equal(parsedJson.elements.length, 7);

  // 2. Obsidian .excalidraw.md（未压缩）往返
  const obMd = serializeExcalidrawFile(scene, "obsidian-md");
  assert.match(obMd, /excalidraw-plugin: parsed/);
  assert.match(obMd, /## Text Elements/);
  assert.match(obMd, /把右上角按钮挪到顶栏 \^t3/);
  const parsedOb = parseExcalidrawFile(obMd);
  assert.equal(parsedOb.elements.length, 7);

  // 3. Obsidian .excalidraw.md（LZ-String compressed-json）往返
  const obCompressed = serializeExcalidrawFile(scene, "obsidian-md", { compress: true });
  assert.match(obCompressed, /```compressed-json/);
  const parsedComp = parseExcalidrawFile(obCompressed);
  assert.equal(parsedComp.elements.length, 7);

  // 4. 语义提取器：识别框体、箭头流向、批注与贴图数
  const sem = extractExcalidrawSemantics(parsedComp, "架构草图");
  assert.match(sem, /含 1 张贴图/);
  assert.match(sem, /输入截图 → AI 修订代码/);
  assert.match(sem, /把右上角按钮挪到顶栏/);
});

test("W11-2 / W11-3 Excalidraw 懒加载工作室、图片一键标注与画布画板方格接线", () => {
  const modal = readEditorsAndTerminalUnitSources();
  assert.match(modal, /lazy\(\(\) =>\s*import\("\.\.?\/(?:\.\.\/components\/)?ExcalidrawStudioPane\.tsx"\)/);
  assert.match(modal, /data-testid="editor-image-annotate-btn"/);
  assert.match(modal, /Obsidian 白板 \(\.excalidraw\.md\)/);
  assert.match(modal, /builtin:source-board/);

  const drawer = readKnowledgeAndResourcesUnitSources();
  assert.match(drawer, /isExcalidrawFileName/);

  const ctxMenu = read("components/CanvasContextMenu.tsx");
  assert.match(ctxMenu, /builtin:source-board/);

  const canvas = readCanvasUnitSources();
  assert.match(canvas, /isExcalidrawFileName/);

  // W11-R1 回归守卫：Excalidraw 必须先 updateScene 注册 image 元素，再 addFiles 触发 imageCache 实时解码像素
  const studio = read("components/ExcalidrawStudioPane.tsx");
  const firstUpdate = studio.indexOf("api.updateScene(");
  const firstAddFiles = studio.indexOf("api.addFiles(");
  assert.ok(firstUpdate > 0 && firstAddFiles > firstUpdate, "seedImageUrl 必须先 updateScene 再 addFiles");
  assert.match(studio, /scrollToContent/);
});
