/**
 * @calcite/contract domain module — media-and-mounts
 * Pure types and pure functions (zero Node/DOM/React runtime dependencies).
 */

// ═══════════════════════════════════════════════════════════
// Wave 7 · 多模态素材附件与工作区资源挂载（W7-1 / W7-2）
// ═══════════════════════════════════════════════════════════

/** 素材附件种类。 */
export type MediaAttachmentKind = "image" | "text" | "file" | "audio" | "video";

/**
 * 素材附件（只存逻辑 URI + 摘要指纹，绝不把大 Base64 塞进 graph.json）。
 * `uri` 为工作区相对路径或 `mount://<alias>/<rel>`。
 */
export interface MediaAttachment {
  id: string;
  kind: MediaAttachmentKind;
  uri: string;
  mimeType: string;
  name?: string;
  sha256?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
}

/** 资源挂载种类。 */
export type MountKind = "repo" | "media" | "docs" | "folder";

/** 挂载访问级别。 */
export type MountAccess = "readonly" | "readwrite";

/** 单条资源挂载（`.calcite/mounts.json` 条目 + 动态运行时状态）。 */
export interface MountEntry {
  alias: string;
  label: string;
  path: string;
  kind: MountKind;
  access: MountAccess;
  include?: string[];
  exclude?: string[];
  vcsStrategy?: "worktree" | "copy-fallback" | "direct";
  enabled: boolean;
  addedAt: number;
  /** 动态运行时状态（仅接口返回）。 */
  exists?: boolean;
  isGitRepo?: boolean;
}

/** 单节点被授予的挂载读取权限（运行时按 min(mount.access, grant.access) 收敛）。 */
export interface NodeMountGrant {
  alias: string;
  access: MountAccess;
  subpaths?: string[];
}

/** 资源引入器文件树条目。 */
export interface MountTreeEntry {
  name: string;
  relativePath: string;
  uri: string;
  kind: "dir" | "file";
  /** 目录层级深度（1 = 直接子节点，2 = 孙节点，依此类推）。 */
  depth?: number;
  /** 所在父目录相对路径（根目录直接子节点为空串 `""`）。 */
  parentPath?: string;
  mediaKind?: "image" | "video" | "audio" | "text" | "other";
  mimeType?: string;
  sizeBytes?: number;
  mtimeMs?: number;
}

/** 网页资源节点的抓取快照缓存（存于节点配置，避免重复抓或支持离线复用）。 */
export interface WebSourceSnapshot {
  url: string;
  finalUrl?: string;
  title: string;
  markdown: string;
  excerpt?: string;
  links?: Array<{ text: string; href: string }>;
  fetchedAt: number;
  fetchModeUsed: "fast" | "browser";
  statusCode?: number;
  /** 截图落盘后的工作区相对 URI（如 .calcite/web-cache/xxx.png）。 */
  screenshotUri?: string;
  faviconUrl?: string;
  charCount?: number;
}

/** 网页资源节点（builtin:source-web）专属配置块。 */
export interface WebSourceConfig {
  url: string;
  /** fast = 轻量 HTTP + Readability 抽取；browser = 走内嵌 WebView 浏览器渲染并截图。 */
  fetchMode?: "fast" | "browser";
  /** cached = 已有快照时直接复用；always = 每次运行重新抓取最新网页。 */
  refreshPolicy?: "cached" | "always";
  /** 浏览器渲染模式下可选等待的 CSS 选择器。 */
  waitSelector?: string;
  /** 抽取正文最大字符数上限（默认 30000）。 */
  maxChars?: number;
  /** 浏览器模式下是否附带页面截图产物（默认 true）。 */
  includeScreenshot?: boolean;
  /** 最近一次成功抓取的缓存快照。 */
  cachedSnapshot?: WebSourceSnapshot;
}

/** source 原语的专属配置块。 */
export interface SourceNodeConfig {
  /** true=主动推送，false=被动拉取。 */
  active?: boolean;
  defaultContent?: string;
  supply?: "infinite" | "limited";
  /** limited 模式下每个出口的供应次数。 */
  quota?: number;
  /** W7-1 / Web：输入源语义模式（目标 / 文本片段 / 媒体素材 / 文件清单 / 网页资源）。 */
  mode?: "goal" | "text" | "media" | "files" | "web";
  /** W7-1：媒体素材附件（只存 URI，运行时按需解析为图片注入）。 */
  attachments?: MediaAttachment[];
  /** 网页资源配置（mode === "web" 时生效）。 */
  web?: WebSourceConfig;
  /**
   * 原生视频解析（mode === "media" 且附件含视频时生效）：
   * 运行时用内置 ffmpeg 读取时长/分辨率/帧率并抽取关键帧，向下游同时传递视频与原帧附件。
   */
  video?: VideoParseConfig;
}

export interface VideoParseConfig {
  /** 显式开启才抽帧，避免普通视频素材节点意外产生大量缓存。 */
  enabled?: boolean;
  /** 抽帧间隔秒（默认 2，范围 0.5–30）。 */
  intervalSec?: number;
  /** 最多抽帧数（默认 16，范围 1–60）。 */
  maxFrames?: number;
  /** 输出帧宽（默认 640，高度按原比例；范围 160–1920）。 */
  frameWidth?: number;
}

/** sink 原语的专属配置块。 */
export interface SinkNodeConfig {
  outputPath?: string;
  format?: "raw" | "markdown" | "json";
  /** W7-1：画布预览卡的渲染模式。 */
  previewMode?: "markdown" | "image" | "json" | "raw";
  /** W7-1：是否真正落盘（false = 仅画布预览）。 */
  writeFile?: boolean;
  /** 落盘策略：overwrite=覆写（默认），append=追加，timestamped=带时间戳新文件。 */
  writeMode?: "overwrite" | "append" | "timestamped";
  /** 是否把上游携带的图片 / 媒体 / 文件附件一并导出到目标目录。 */
  exportAttachments?: boolean;
}

/** 创作类节点领域（绘图 / 视频生成 / 语音 TTS / 预留游戏资源生成扩展）。 */
export type MediaGenKind = "image" | "video" | "audio" | "game_asset";

/** 绘图 / 视频 / 语音 TTS / 游戏资源等垂直创作节点的专属配置块。 */
export interface MediaGenNodeConfig {
  kind: MediaGenKind;
  prompt?: string;
  negativePrompt?: string;
  aspectRatio?: string;
  resolution?: string;
  count?: number;
  seed?: number;
  durationSec?: number;
  fps?: number;
  stylePreset?: string;
  referenceRole?: "base" | "style" | "first_frame" | "last_frame" | "mask";
  outputDir?: string;
  /** TTS 语音合成音色标识（如 alloy / default / 系统语音名）。 */
  voice?: string;
  /** TTS 语速倍率（0.5..2.0，默认 1.0）。 */
  speed?: number;
  /** TTS 输出音频封装格式（默认 "mp3"）。 */
  audioFormat?: "mp3" | "wav";
}

/** 本地 FFmpeg 确定性视频合成节点（builtin:media-video-compose）的专属配置块。 */
export type VideoComposeTransition = "cut" | "fade";

export interface VideoComposeConfig {
  aspectRatio?: string;
  width?: number;
  height?: number;
  fps?: number;
  defaultSceneSec?: number;
  transition?: VideoComposeTransition;
  transitionDurationSec?: number;
  kenBurns?: boolean;
  burnSubtitles?: boolean;
  outputPath?: string;
  /** 当场景缺少图片附件时是否允许使用纯色+文案卡兜底（默认 false：缺图显式报错）。 */
  allowTextSlideFallback?: boolean;
}

/** 封包 / 闭包 / 条件分流器的单条分流规则。 */
export interface BundleSwitchRule {
  id: string;
  label: string;
  portId: string;
  /** 判定来源：input（默认）或 blackboard（按 blackboardKey 读取图级黑板状态）。 */
  source?: "input" | "blackboard";
  /** 当 source === "blackboard" 时要读取的黑板槽位键名。 */
  blackboardKey?: string;
  matchType:
    | "contains"
    | "regex"
    | "data_type"
    | "json_equals"
    | "not_empty"
    | "gt"
    | "gte"
    | "lt"
    | "lte"
    | "json_truthy"
    | "length_gte";
  value?: string;
  jsonField?: string;
}

/** 封包 / 闭包 / 分流器节点的专属配置块（零模型确定性数据流节点）。 */
export interface BundleOpsNodeConfig {
  mode: "pack" | "unpack" | "switch";
  packStrategy?: "collection" | "packet";
  unpackStrategy?: "by_type" | "by_field";
  unpackFields?: string[];
  rules?: BundleSwitchRule[];
  defaultPortId?: string;
}

/** 集合节点种类：资源栏/文件夹为混合篮，相册/文档篮/产物篮为预览体系专篮。 */
export type CollectionKind = "shelf" | "folder" | "album" | "document" | "basket";

/** 文件夹集合的目录同步状态（只存引用，不复制文件）。 */
export interface CollectionFolderConfig {
  uri?: string;
  includeSubdirs?: boolean;
  manifestHash?: string;
  syncedAt?: number;
}

/** 集合节点配置：items 只存 URI 引用，数组顺序即展示顺序。 */
export interface CollectionConfig {
  kind: CollectionKind;
  title?: string;
  items: MediaAttachment[];
  folder?: CollectionFolderConfig;
  outputPath?: string;
  saveManifest?: boolean;
  /** 自动集合来源 producer；固定 uid，活投影更新 items。 */
  autoFromProducerUid?: string;
  autoMode?: "live" | "snapshot";
  /** 拖拽合并来源，便于追溯。 */
  mergedFromUids?: string[];
}

/** 知识 / 记忆 / 环境目录 / 错题本容器的子类。 */
export type KnowledgeStoreKind = "rag" | "memory" | "workspace_dir" | "mistake_book" | "library" | "cabinet";

/** 知识/记忆/错题本中的单条结构化记录。 */
export interface KnowledgeEntry {
  id: string;
  title: string;
  content: string;
  tags?: string[];
  /** 错题本专用：避坑规则 / 约束 */
  avoidRule?: string;
  updatedAt?: number;
}

/** 知识检索 / 记忆仓库 / 环境目录 / 错题本容器的专属配置块。 */
export interface KnowledgeNodeConfig {
  storeKind: KnowledgeStoreKind;
  /** W30：记忆作用域模式（project=项目全局默认；thread_state=按当前 threadId 自动隔离；namespace=跨会话命名空间 Store）。 */
  scopeMode?: "project" | "thread_state" | "namespace";
  /** W30：namespace 模式下的分区键（如 "user:default" 或黑板插值键）。 */
  namespaceKey?: string;
  /** 文件柜按稳定 ID 绑定，标题仅供画布离线显示，不能用于解析。 */
  cabinetId?: string;
  cabinetTitle?: string;
  /** 可选：绑定到全局知识图书馆的某本知识书 ID（跨项目实时共享读写）。 */
  bookId?: string;
  storagePath?: string;
  sourceDirs?: string[];
  topK?: number;
  retrievalMode?: "keyword" | "all" | "recent";
  allowWriteBack?: boolean;
  entries?: KnowledgeEntry[];
}

