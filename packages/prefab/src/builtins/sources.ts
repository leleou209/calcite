/**
 * @calcite/prefab —— 输入源、集合容器与产物交付预制件（15 个）。
 */
import type { NodePrefabDef } from "@calcite/contract";
import { prefab } from "./helpers.ts";
import { sdCardBlueprint } from "./geometry-presets.ts";

export const SOURCE_AND_SINK_PREFABS: readonly NodePrefabDef[] = [
  prefab(
    "builtin:source-task",
    "任务输入",
    "接收任务目标 / 参数 / 文件清单的纯边界输入源",
    "boundary",
    "inbox",
    "source",
    { label: "任务输入", toolMode: "none", source: { active: true, supply: "infinite" } },
    {
      nameEn: "Task Source",
      descriptionEn: "Boundary input source delivering task goal, parameters, or file lists",
      usageHintEn: "Set overrides.source.defaultContent for default goal text; connects as entry point.",
    },
  ),
  prefab(
    "builtin:source-media",
    "参考图 / 媒体素材",
    "引用工作区或挂载目录中的图片 / 视频素材，向下游注入多模态上下文",
    "boundary",
    "image",
    "source",
    {
      label: "参考图素材",
      persona: "",
      toolMode: "none",
      tools: [],
      source: { active: true, mode: "media", attachments: [] },
    },
    {
      nameEn: "Media Source",
      descriptionEn: "Boundary source injecting workspace or mounted image/media attachments",
      usageHintEn: "Attach assets via overrides.source.attachments[]; wire to ref_image or multimodal workers.",
    },
  ),
  prefab(
    "builtin:source-text",
    "文本 / 片段素材",
    "向下游提供一段文本 / 代码片段作为只读素材",
    "boundary",
    "file-text",
    "source",
    {
      label: "文本素材",
      persona: "",
      toolMode: "none",
      tools: [],
      source: { active: true, mode: "text", defaultContent: "" },
    },
    {
      nameEn: "Text Source",
      descriptionEn: "Boundary source supplying a read-only text or code snippet downstream",
      usageHintEn: "Put snippet text in overrides.source.defaultContent.",
    },
    {
      presentation: { geometry: sdCardBlueprint(5) },
    },
  ),
  prefab(
    "builtin:source-video",
    "视频素材",
    "以视频画框形态展示并向下游传递视频素材（支持内联播放）",
    "boundary",
    "video",
    "source",
    {
      label: "视频素材",
      persona: "",
      toolMode: "none",
      tools: [],
      source: { active: true, mode: "media", attachments: [] },
      ports: { outputs: [{ id: "video", label: "视频", dataType: "video" }] },
    },
    {
      nameEn: "Video Source",
      descriptionEn: "Video asset source outputting typed video port with inline player",
      usageHintEn: "Output port: video (dataType='video'); downstream video ports should use delivery='on_demand'.",
    },
  ),
  prefab(
    "builtin:source-audio",
    "音频素材",
    "以音频播放器形态展示并向下游传递音频素材",
    "boundary",
    "audio",
    "source",
    {
      label: "音频素材",
      persona: "",
      toolMode: "none",
      tools: [],
      source: { active: true, mode: "media", attachments: [] },
      ports: { outputs: [{ id: "audio", label: "音频", dataType: "audio" }] },
    },
    {
      nameEn: "Audio Source",
      descriptionEn: "Audio asset source outputting typed audio port with inline player",
      usageHintEn: "Output port: audio (dataType='audio'); attach files in overrides.source.attachments.",
    },
  ),
  prefab(
    "builtin:source-document",
    "文档 / 数据文件",
    "引用 Markdown / JSON / CSV / 代码文档作为结构化素材输入",
    "boundary",
    "file-text",
    "source",
    {
      label: "文档素材",
      persona: "",
      toolMode: "none",
      tools: [],
      source: { active: true, mode: "files", defaultContent: "", attachments: [] },
      ports: { outputs: [{ id: "doc", label: "文档", dataType: "file" }] },
    },
    {
      nameEn: "Document Source",
      descriptionEn: "File source supplying Markdown, JSON, CSV, or code documents",
      usageHintEn: "Output port: doc (dataType='file'); pair with builtin:sys-doc-parse for PDF/Office files.",
    },
    {
      presentation: { geometry: sdCardBlueprint(5) },
    },
  ),
  prefab(
    "builtin:source-board",
    "Excalidraw 画板",
    "手绘草图、架构图、视觉拼板或红圈标注截图，运行自动同步输出高清 PNG 图像与语义文本给下游 AI",
    "boundary",
    "pen-tool",
    "source",
    {
      label: "Excalidraw 画板",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        outputs: [
          { id: "image", label: "画板图像", dataType: "image" },
          { id: "semantics", label: "语义文本", dataType: "text" },
        ],
      },
      source: {
        active: true,
        mode: "media",
        defaultContent: "",
        attachments: [],
      },
    },
    {
      nameEn: "Excalidraw Board",
      descriptionEn: "Sketch/diagram whiteboard outputting both PNG image and semantic text ports",
      usageHintEn: "Outputs: image (dataType='image') and semantics (dataType='text').",
    },
  ),
  prefab(
    "builtin:source-web",
    "网页资源",
    "抓取静态或动态渲染网页，输出干净 Markdown 正文、页面快照截图与结构化元信息",
    "boundary",
    "globe",
    "source",
    {
      label: "网页资源",
      nodeClass: "resource",
      persona: "",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      source: {
        mode: "web",
        active: true,
        supply: "infinite",
        web: {
          url: "",
          fetchMode: "fast",
          refreshPolicy: "cached",
          includeScreenshot: true,
          maxChars: 30000,
        },
      },
      ports: {
        outputs: [
          { id: "markdown", label: "网页正文", dataType: "text", role: "normal" },
          { id: "screenshot", label: "页面截图", dataType: "image", role: "normal" },
          { id: "meta", label: "页面元信息", dataType: "json", role: "normal" },
        ],
      },
    },
    {
      nameEn: "Web Page Source",
      descriptionEn: "Fetch or browser-render a web page into Markdown, screenshot, and metadata.",
      usageHintEn: "Configure source.web.url and fetchMode ('fast' or 'browser'). Outputs markdown, screenshot, and meta ports.",
    },
    {
      annotation: {
        summary: "将任意网页作为画布输入源，支持静态速抓与内置浏览器动态渲染截图",
        notes: "支持缓存快照复用或每次运行实时刷新；可直接把 URL 拖进画布创建。",
        tags: ["网页", "资源", "抓取"],
      },
      aiPrompt:
        "Use builtin:source-web to ingest a webpage URL. Set source.mode='web', source.web.url, fetchMode='fast'|'browser', refreshPolicy='cached'|'always'. Connect outputs: markdown (text), screenshot (image), meta (json).",
      presentation: {
        w: 340,
        h: 250,
        shape: "card",
        cardSections: ["web", "preview", "ports"],
      },
    },
  ),
  prefab(
    "builtin:sink-artifact",
    "产物输出",
    "汇聚上游内容并原子版本化写入工作区文件",
    "boundary",
    "archive",
    "sink",
    {
      label: "产物输出",
      toolMode: "none",
      outputContract: { mode: "text" },
      sink: { outputPath: "output.md", format: "markdown" },
    },
    {
      nameEn: "Artifact Sink",
      descriptionEn: "Boundary sink writing upstream output atomically to a versioned file",
      usageHintEn: "Set overrides.sink={outputPath,format,writeMode,writeFile,exportAttachments}.",
    },
  ),
  prefab(
    "builtin:sink-preview",
    "画布预览卡",
    "在画布上预览上游 Markdown / 图片 / JSON，默认不落盘",
    "boundary",
    "eye",
    "sink",
    {
      label: "画布预览卡",
      persona: "",
      toolMode: "none",
      tools: [],
      sink: { previewMode: "markdown", writeFile: false, format: "markdown" },
    },
    {
      nameEn: "Preview Sink",
      descriptionEn: "Canvas preview card for Markdown, image, or JSON without writing disk",
      usageHintEn: "Set overrides.sink.previewMode ('markdown'|'image'|'json'|'raw'); writeFile defaults to false.",
    },
  ),
  prefab(
    "builtin:resource-shelf",
    "资源栏",
    "混合集合：把多个资源引用收进一个栏位，统一管理、排序并向下游供料",
    "boundary",
    "inbox",
    "script",
    {
      nodeClass: "collection",
      label: "资源栏",
      toolMode: "none",
      tools: [],
      snapshotBeforeRun: false,
      collection: { kind: "shelf", title: "资源栏", items: [] },
      ports: {
        inputs: [
          { id: "in", label: "补充资源", dataType: "any", role: "optional", multiple: true, bundleMode: "collection" },
        ],
        outputs: [
          { id: "items", label: "资源集合", dataType: "bundle", role: "artifact", multiple: true, bundleMode: "collection" },
        ],
      },
    },
    {
      nameEn: "Resource Shelf",
      descriptionEn: "Mixed collection: curate references from multiple resources and feed them downstream.",
      usageHintEn: "Drop resource nodes onto the shelf; references only, no file copies.",
    },
    {
      presentation: { w: 320, h: 230, accentColor: "#0EA5E9" },
    },
  ),
  prefab(
    "builtin:folder",
    "文件夹",
    "目录驱动的混合集合：绑定挂载目录并同步文件清单，统一管理与供料",
    "boundary",
    "folder",
    "script",
    {
      nodeClass: "collection",
      label: "文件夹",
      toolMode: "none",
      tools: [],
      snapshotBeforeRun: false,
      collection: {
        kind: "folder",
        title: "文件夹",
        items: [],
        folder: { uri: "", includeSubdirs: true },
      },
      ports: {
        inputs: [
          { id: "in", label: "补充资源", dataType: "any", role: "optional", multiple: true, bundleMode: "collection" },
        ],
        outputs: [
          { id: "items", label: "文件集合", dataType: "bundle", role: "artifact", multiple: true, bundleMode: "collection" },
        ],
      },
    },
    {
      nameEn: "Folder Collection",
      descriptionEn: "Directory-backed mixed collection: sync a mounted folder and manage its files.",
      usageHintEn: "Set collection.folder.uri and sync with mounts.tree; references only.",
    },
    {
      presentation: { w: 320, h: 250, accentColor: "#64748B" },
    },
  ),
  prefab(
    "builtin:album",
    "相册",
    "媒体集合：统一以图片/视频/音频预览体系管理媒体文件",
    "boundary",
    "gallery",
    "script",
    {
      nodeClass: "collection",
      label: "相册",
      toolMode: "none",
      tools: [],
      snapshotBeforeRun: false,
      collection: { kind: "album", title: "相册", items: [] },
      ports: {
        inputs: [
          { id: "in", label: "补充媒体", dataType: "any", role: "optional", multiple: true, bundleMode: "collection" },
        ],
        outputs: [
          { id: "items", label: "媒体集合", dataType: "image", role: "artifact", multiple: true, bundleMode: "collection" },
        ],
      },
    },
    {
      nameEn: "Media Album",
      descriptionEn: "Media collection with image/video/audio preview; documents belong in a document basket.",
      usageHintEn: "Accepts images/videos/audio and non-document files; use preview family media.",
    },
    {
      presentation: { w: 340, h: 270, accentColor: "#8B5CF6" },
    },
  ),
  prefab(
    "builtin:document-basket",
    "文档篮",
    "文档集合：统一以 Office/PDF/文本预览体系管理 Word、PPT、Excel、PDF 与文本",
    "boundary",
    "book-open",
    "script",
    {
      nodeClass: "collection",
      label: "文档篮",
      toolMode: "none",
      tools: [],
      snapshotBeforeRun: false,
      collection: { kind: "document", title: "文档篮", items: [] },
      ports: {
        inputs: [
          { id: "in", label: "补充文档", dataType: "document", role: "optional", multiple: true, bundleMode: "collection" },
        ],
        outputs: [
          { id: "items", label: "文档集合", dataType: "document", role: "artifact", multiple: true, bundleMode: "collection" },
        ],
      },
    },
    {
      nameEn: "Document Basket",
      descriptionEn: "Document collection with Office/PDF/text preview; media belongs in an album.",
      usageHintEn: "Accepts document-like attachments; use preview family document.",
    },
    {
      presentation: { w: 340, h: 250, accentColor: "#D97706" },
    },
  ),
  prefab(
    "builtin:output-basket",
    "产物篮",
    "产物集合：汇总多路上游产物，展示画廊与清单，并可继续向下游供料",
    "boundary",
    "archive",
    "script",
    {
      nodeClass: "collection",
      label: "产物篮",
      toolMode: "none",
      tools: [],
      snapshotBeforeRun: false,
      collection: {
        kind: "basket",
        title: "产物篮",
        items: [],
        outputPath: "outputs/collection/{{uid}}/manifest.md",
        saveManifest: true,
      },
      ports: {
        inputs: [
          { id: "in", label: "产物输入", dataType: "any", role: "required", multiple: true, bundleMode: "collection" },
        ],
        outputs: [
          { id: "items", label: "产物集合", dataType: "bundle", role: "artifact", multiple: true, bundleMode: "collection" },
        ],
      },
    },
    {
      nameEn: "Output Basket",
      descriptionEn: "Product collection: aggregate upstream outputs, preview a gallery, save a manifest.",
      usageHintEn: "Collects product attachments; may continue feeding downstream.",
    },
    {
      presentation: { w: 340, h: 280, accentColor: "#10B981" },
    },
  ),
];
