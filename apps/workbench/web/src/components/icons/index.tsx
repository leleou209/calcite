/**
 * 图标库统一出口。
 *
 * 两套命名空间：
 * - UI 动作图标：`UiIcon name="play"` / 旧具名 `IconPlay`；
 * - 元素（节点 / 预制件 / 素材）图标：`ElementIcon name="agent"`。
 *
 * 旧代码可继续从 `components/icons.tsx` 导入具名组件；新代码优先使用泛型组件。
 */
import type { ReactElement } from "react";
import { CalciteMark } from "./brand.tsx";
import { ElementIcon, type ElementIconName } from "./elements.tsx";
import type { IconProps } from "./base.tsx";
import { UI_ICON_DEFS, UiIcon, type UiIconName } from "./ui.tsx";

export * from "./base.tsx";
export * from "./brand.tsx";
export * from "./ui.tsx";
export * from "./elements.tsx";

const makeUi = (name: UiIconName) => (props: IconProps): ReactElement => <UiIcon name={name} {...props} />;
const makeElement = (name: ElementIconName) => (props: IconProps): ReactElement => <ElementIcon name={name} {...props} />;

/* ── 旧 icons.tsx 具名导出（保持向后兼容） ─────────────────────── */
export const IconCrystal = (props: IconProps): ReactElement => <CalciteMark size={props.size ?? 18} tile={false} {...props} />;
export const IconGraph = makeElement("subgraph");
export const IconRun = makeUi("play");
export const IconShield = makeUi("shield");
export const IconBox = makeUi("box");
export const IconGear = makeUi("settings");
export const IconPlus = makeUi("plus");
export const IconFit = makeUi("maximize");
export const IconChevron = makeUi("chevron-right");
export const IconClose = makeUi("close");
export const IconPin = makeUi("pin");
export const IconBranch = makeUi("git-branch");
export const IconSpark = makeUi("sparkles");
export const IconDiff = makeUi("file-text");
export const IconBug = makeUi("bug");
export const IconDatabase = makeUi("database");
export const IconAutoLayout = makeUi("workflow");
export const IconPlay = makeUi("play");
export const IconPause = makeUi("pause");
export const IconStepBack = makeUi("step-back");
export const IconStepForward = makeUi("step-forward");
export const IconUndo = makeUi("undo");
export const IconGlobe = makeUi("globe");
export const IconMonitor = makeUi("monitor");

/* ── 常用补充具名导出 ─────────────────────────────────────────── */
export const IconBrowser = makeUi("browser");
export const IconHelp = makeUi("help");
export const IconStop = makeUi("stop");
export const IconChevronDown = makeUi("chevron-down");
export const IconChevronUp = makeUi("chevron-up");
export const IconChevronLeft = makeUi("chevron-left");
export const IconChevronRight = makeUi("chevron-right");
export const IconCheck = makeUi("check");
export const IconX = makeUi("close");
export const IconWarning = makeUi("alert");
export const IconRefresh = makeUi("refresh");
export const IconSave = makeUi("save");
export const IconEye = makeUi("eye");
export const IconEdit = makeUi("edit");
export const IconSearch = makeUi("search");
export const IconFolder = makeUi("folder");
export const IconFolderOpen = makeUi("folder-open");
export const IconFileText = makeUi("file-text");
export const IconImage = makeUi("image");
export const IconVideo = makeUi("video");
export const IconFilm = makeUi("film");
export const IconAudioWave = makeUi("audio-wave");
export const IconPaperclip = makeUi("paperclip");
export const IconTable = makeUi("table");
export const IconPresentation = makeUi("presentation");
export const IconCloud = makeUi("cloud");
export const IconServer = makeUi("server");
export const IconCpu = makeUi("cpu");
export const IconWorkflow = makeUi("workflow");
export const IconSplit = makeUi("split");
export const IconMerge = makeUi("merge");
export const IconFilter = makeUi("filter");
export const IconLoop = makeUi("repeat");
export const IconTimer = makeUi("timer");
export const IconCalendar = makeUi("calendar");
export const IconTrigger = makeUi("zap");
export const IconRobot = makeUi("robot");
export const IconUserCheck = makeUi("user-check");
export const IconBookOpen = makeUi("book-open");
export const IconExperiment = makeUi("flask");
export const IconChartBar = makeUi("chart-bar");
export const IconGauge = makeUi("gauge");
export const IconActivity = makeUi("activity");
export const IconMessage = makeUi("message");
export const IconMail = makeUi("mail");
export const IconBell = makeUi("bell");
export const IconHistory = makeUi("history");
export const IconLayers = makeUi("layers");
export const IconPalette = makeUi("palette");
export const IconBrush = makeUi("brush");
export const IconPenTool = makeUi("pen-tool");
export const IconCrop = makeUi("crop");
export const IconCamera = makeUi("camera");
export const IconMic = makeUi("mic");
export const IconMusic = makeUi("music");
export const IconDice = makeUi("dice");
export const IconLock = makeUi("lock");
export const IconSliders = makeUi("sliders");
export const IconTrash = makeUi("trash");
export const IconCopy = makeUi("copy");
export const IconDownload = makeUi("download");
export const IconUpload = makeUi("upload");
export const IconLink = makeUi("link");
export const IconExternalLink = makeUi("external-link");
export const IconSparkles = makeUi("sparkles");
export const IconBrain = makeUi("brain");
export const IconTerminal = makeUi("terminal");
export const IconCode = makeUi("code");
export const IconWrench = makeUi("wrench");

/* ── 名称索引（兼容旧的 NamedIcon） ──────────────────────────── */
const NAMED_ALIASES: Readonly<Record<string, () => (props: IconProps) => ReactElement>> = Object.freeze({
  crystal: () => IconCrystal,
  graph: () => IconGraph,
  run: () => IconRun,
  shield: () => IconShield,
  box: () => IconBox,
  gear: () => IconGear,
  plus: () => IconPlus,
  fit: () => IconFit,
  chevron: () => IconChevron,
  close: () => IconClose,
  pin: () => IconPin,
  branch: () => IconBranch,
  spark: () => IconSpark,
  diff: () => IconDiff,
  bug: () => IconBug,
  database: () => IconDatabase,
  "auto-layout": () => IconAutoLayout,
  play: () => IconPlay,
  pause: () => IconPause,
  "step-back": () => IconStepBack,
  "step-forward": () => IconStepForward,
  undo: () => IconUndo,
  globe: () => IconGlobe,
  monitor: () => IconMonitor,
});

export const ICON_BY_NAME: Readonly<Record<string, (props: IconProps) => ReactElement>> = Object.freeze({
  ...Object.fromEntries(
    (Object.keys(UI_ICON_DEFS) as UiIconName[]).map((name) => [name, makeUi(name)]),
  ),
  ...Object.fromEntries(Object.entries(NAMED_ALIASES).map(([key, factory]) => [key, factory()])),
});

export function NamedIcon({ name, ...props }: IconProps & { name?: string }) {
  if (!name) return null;
  const key = name.trim().toLowerCase();
  const Comp = ICON_BY_NAME[key];
  if (Comp) return <Comp {...props} />;
  if (key in UI_ICON_DEFS) return <UiIcon name={key as UiIconName} {...props} />;
  return <ElementIcon icon={key} {...props} />;
}