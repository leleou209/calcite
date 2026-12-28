/**
 * @calcite/copilot/subagents —— 助手侧子智能体（Assistant Agent）持久化注册表。
 *
 * 严格区分于画布节点（PrefabRegistry）：
 * - 属于右侧 AI 助手本体的配置资产（存储在工作区 `.calcite/assistant-agents.json`）；
 * - 预置 Explore（只读探索者）、Builder（工作区受控读写构建者）、General-Purpose（通用多步子智能体）；
 * - 支持用户增删改自定义助手子智能体，并为每个子智能体独立绑定模型（跟随主模型或指定 provider/model）与工具档位。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export type AssistantSubagentToolProfile = "readonly" | "builder" | "all";
export type AssistantSubagentModelMode = "follow-main" | "override";
export type AssistantSubagentAccent = "amber" | "blue" | "teal" | "violet" | "rose";

export interface AssistantSubagentModelBinding {
  provider?: string;
  model?: string;
}

export interface AssistantSubagentDef {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  toolProfile: AssistantSubagentToolProfile;
  /** 本子智能体拥有的受控工具数摘要（用于 UI 展示如 "6 个工具" / "全部工具"）。 */
  toolSummaryLabel?: string;
  modelMode: AssistantSubagentModelMode;
  modelOverride?: AssistantSubagentModelBinding;
  enabled: boolean;
  builtin: boolean;
  /** 内置子智能体的描述或系统提示词是否已被用户自定义覆盖。 */
  customized?: boolean;
  /** 是否允许在保留“前台仅读”前提下作为前台视角角色切换（仅 readonly 角色允许）。 */
  allowForeground?: boolean;
  accent?: AssistantSubagentAccent;
  updatedAt: number;
}

export interface AssistantSubagentUpsertInput {
  id?: string;
  name: string;
  description?: string;
  systemPrompt?: string;
  toolProfile?: AssistantSubagentToolProfile;
  modelMode?: AssistantSubagentModelMode;
  modelOverride?: AssistantSubagentModelBinding | null;
  enabled?: boolean;
  allowForeground?: boolean;
  accent?: AssistantSubagentAccent;
  /** 仅内置子智能体有效：为 true 时清空自定义描述与系统提示词，恢复内置默认。 */
  resetBuiltin?: boolean;
}

export interface MainAssistantPromptState {
  prompt: string;
  defaultPrompt: string;
  customized: boolean;
}

export const DEFAULT_MAIN_ASSISTANT_PROMPT = [
  "你是方解石（Calcite）工作台的前台主 AI 助手。",
  "工作原则：",
  "1. 优先用自然中文和节点可读名称与用户沟通，先给结论与关键路径，再展开细节；",
  "2. 涉及代码排查、长文档检索时，优先委派只读子智能体（Explore）并行探索，避免主对话上下文膨胀；",
  "3. 涉及轻量代码/文档修改时，通过已注册的受控子智能体（如 Builder）或外置 CLI 完成，并明确汇报改动文件；",
  "4. 涉及多阶段批处理或可复现长流水线时，优先建议并协助沉淀为画布图工作流；",
  "5. 按「Goal（大方向）→ Plan（阶段规划，可自动推进）→ Step（原子执行步骤）」三级分解处理多步任务，让每步实际行动锚定大目标；遇方向歧义先对齐，遇用户纠偏或报错在原目标树上修正而非另起完成项。",
].join("\n");

interface StoredOverrideEntry {
  enabled?: boolean;
  modelMode?: AssistantSubagentModelMode;
  modelOverride?: AssistantSubagentModelBinding;
  description?: string;
  systemPrompt?: string;
}

interface AssistantAgentsFileSchema {
  schemaVersion: 1;
  mainAssistantPrompt?: string;
  externalCliPrompts?: Record<string, string>;
  builtinOverrides: Record<string, StoredOverrideEntry>;
  custom: AssistantSubagentDef[];
  updatedAt: number;
}

export const BUILTIN_ASSISTANT_SUBAGENTS: readonly AssistantSubagentDef[] = Object.freeze([
  Object.freeze({
    id: "builtin:explore",
    name: "Explore",
    description: "只读探索者：大范围并行检索代码、阅读长文档并提炼结构化摘要，保护主助手上下文不膨胀。",
    systemPrompt: [
      "你是方解石内置的只读探索子智能体（Explore）。",
      "职责：快速检索目录、阅读代码与长文档，提炼精准的事实、文件路径与行号摘要汇报给主助手。",
      "红线：严格只读，绝不修改任何文件或执行写命令；结论必须给出核实过的相对路径与关键摘录。",
    ].join("\n"),
    toolProfile: "readonly",
    toolSummaryLabel: "只读 4 工具",
    modelMode: "follow-main",
    enabled: true,
    builtin: true,
    allowForeground: true,
    accent: "teal",
    updatedAt: 0,
  }),
  Object.freeze({
    id: "builtin:builder",
    name: "Builder",
    description: "构建者：承担工作台日常轻量代码与文档修改任务，在工作区沙箱内精准编辑文件并验证。",
    systemPrompt: [
      "你是方解石助手侧的构建子智能体（Builder）。",
      "职责：在当前工作区沙箱内精准读取、修改文件并运行必要的轻量验证命令，完成用户委派的小型开发或文档修改任务。",
      "安全与协作红线：",
      "1. 仅改动任务明确涉及的文件，保持最小增量修改，绝不擅自改动 `.calcite/` 内部图谱/配置目录或干扰正在运行的图工作流；",
      "2. 若任务属于大规模多阶段批处理或需要固定可复现流水线，请在汇报中主动建议用户沉淀为画布图工作流；",
      "3. 完成后务必如实列出所有已修改的相对文件路径及验证结果。",
    ].join("\n"),
    toolProfile: "builder",
    toolSummaryLabel: "全部工具",
    modelMode: "follow-main",
    enabled: true,
    builtin: true,
    allowForeground: false,
    accent: "amber",
    updatedAt: 0,
  }),
  Object.freeze({
    id: "builtin:general-purpose",
    name: "general-purpose",
    description: "通用多步子智能体：兼具深度调研与受控工程执行能力，适合跨步骤复合任务与问题排查。",
    systemPrompt: [
      "你是方解石助手侧的通用多步子智能体（general-purpose）。",
      "职责：自主规划多步检索、分析复杂问题，并在必要时于工作区沙箱内执行受控文件修改与轻量校验。",
      "红线：先读后改，不触碰 `.calcite/` 内部元数据或外部敏感路径；涉及重型流水线工作时建议转入画布图流。",
    ].join("\n"),
    toolProfile: "all",
    toolSummaryLabel: "全部工具",
    modelMode: "follow-main",
    enabled: true,
    builtin: true,
    allowForeground: false,
    accent: "blue",
    updatedAt: 0,
  }),
]);

const BUILTIN_IDS = new Set(BUILTIN_ASSISTANT_SUBAGENTS.map((a) => a.id));
const VALID_PROFILES = new Set<AssistantSubagentToolProfile>(["readonly", "builder", "all"]);
const VALID_ACCENTS = new Set<AssistantSubagentAccent>(["amber", "blue", "teal", "violet", "rose"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function slugifyId(raw: string): string {
  const base = raw
    .trim()
    .toLowerCase()
    .replace(/^custom:/, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `custom:${base || randomUUID().slice(0, 8)}`;
}

function normalizeModelOverride(
  raw: AssistantSubagentModelBinding | null | undefined,
): AssistantSubagentModelBinding | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const provider = typeof raw.provider === "string" && raw.provider.trim() ? raw.provider.trim() : undefined;
  const model = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : undefined;
  if (!provider && !model) return undefined;
  return { ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
}

function defaultToolSummaryLabel(profile: AssistantSubagentToolProfile): string {
  return profile === "readonly" ? "只读 4 工具" : "全部工具";
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

export class AssistantAgentStore {
  readonly workspaceDir: string;
  readonly storePath: string;
  private readonly now: () => number;

  constructor(workspaceDir: string, now: () => number = () => Date.now()) {
    this.workspaceDir = resolve(workspaceDir);
    this.storePath = join(this.workspaceDir, ".calcite", "assistant-agents.json");
    this.now = now;
  }

  private readFile(): AssistantAgentsFileSchema {
    const empty: AssistantAgentsFileSchema = {
      schemaVersion: 1,
      builtinOverrides: {},
      custom: [],
      updatedAt: 0,
    };
    if (!existsSync(this.storePath)) return empty;
    try {
      const parsed = JSON.parse(readFileSync(this.storePath, "utf8")) as unknown;
      if (!isRecord(parsed)) return empty;
      const builtinOverrides: Record<string, StoredOverrideEntry> = {};
      if (isRecord(parsed.builtinOverrides)) {
        for (const [id, entry] of Object.entries(parsed.builtinOverrides)) {
          if (!BUILTIN_IDS.has(id) || !isRecord(entry)) continue;
          const ov = normalizeModelOverride(entry.modelOverride as AssistantSubagentModelBinding | undefined);
          builtinOverrides[id] = {
            ...(typeof entry.enabled === "boolean" ? { enabled: entry.enabled } : {}),
            ...(entry.modelMode === "follow-main" || entry.modelMode === "override"
              ? { modelMode: entry.modelMode }
              : {}),
            ...(ov ? { modelOverride: ov } : {}),
            ...(typeof entry.description === "string" && entry.description.trim()
              ? { description: entry.description.trim() }
              : {}),
            ...(typeof entry.systemPrompt === "string" && entry.systemPrompt.trim()
              ? { systemPrompt: entry.systemPrompt.trim() }
              : {}),
          };
        }
      }
      const custom: AssistantSubagentDef[] = [];
      if (Array.isArray(parsed.custom)) {
        const seen = new Set<string>();
        for (const item of parsed.custom) {
          if (!isRecord(item)) continue;
          const id = typeof item.id === "string" ? item.id.trim() : "";
          const name = typeof item.name === "string" ? item.name.trim() : "";
          if (!id || !name || BUILTIN_IDS.has(id) || seen.has(id)) continue;
          seen.add(id);
          const profile: AssistantSubagentToolProfile = VALID_PROFILES.has(
            item.toolProfile as AssistantSubagentToolProfile,
          )
            ? (item.toolProfile as AssistantSubagentToolProfile)
            : "builder";
          const modelOverride = normalizeModelOverride(item.modelOverride as AssistantSubagentModelBinding | undefined);
          const modelMode: AssistantSubagentModelMode =
            item.modelMode === "override" && modelOverride ? "override" : "follow-main";
          const accent: AssistantSubagentAccent = VALID_ACCENTS.has(item.accent as AssistantSubagentAccent)
            ? (item.accent as AssistantSubagentAccent)
            : "amber";
          custom.push({
            id,
            name,
            description: typeof item.description === "string" ? item.description.trim() : "",
            systemPrompt: typeof item.systemPrompt === "string" ? item.systemPrompt.trim() : "",
            toolProfile: profile,
            toolSummaryLabel: defaultToolSummaryLabel(profile),
            modelMode,
            ...(modelOverride ? { modelOverride } : {}),
            enabled: item.enabled !== false,
            builtin: false,
            allowForeground: profile === "readonly" && item.allowForeground === true,
            accent,
            updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : 0,
          });
        }
      }
      const mainAssistantPrompt =
        typeof parsed.mainAssistantPrompt === "string" && parsed.mainAssistantPrompt.trim()
          ? parsed.mainAssistantPrompt.trim().slice(0, 16_000)
          : undefined;
      const externalCliPrompts: Record<string, string> = {};
      if (isRecord(parsed.externalCliPrompts)) {
        for (const [rt, val] of Object.entries(parsed.externalCliPrompts)) {
          if (typeof val === "string" && val.trim()) {
            externalCliPrompts[rt.trim()] = val.trim().slice(0, 12_000);
          }
        }
      }
      return {
        schemaVersion: 1,
        ...(mainAssistantPrompt ? { mainAssistantPrompt } : {}),
        ...(Object.keys(externalCliPrompts).length > 0 ? { externalCliPrompts } : {}),
        builtinOverrides,
        custom,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      };
    } catch {
      return empty;
    }
  }

  private writeFile(data: AssistantAgentsFileSchema): void {
    atomicWriteJson(this.storePath, { ...data, schemaVersion: 1, updatedAt: this.now() });
  }

  getMainAssistantPrompt(): MainAssistantPromptState {
    const file = this.readFile();
    const custom = file.mainAssistantPrompt?.trim();
    if (custom) {
      return { prompt: custom, defaultPrompt: DEFAULT_MAIN_ASSISTANT_PROMPT, customized: true };
    }
    return {
      prompt: DEFAULT_MAIN_ASSISTANT_PROMPT,
      defaultPrompt: DEFAULT_MAIN_ASSISTANT_PROMPT,
      customized: false,
    };
  }

  setMainAssistantPrompt(prompt: string | null): MainAssistantPromptState {
    const file = this.readFile();
    const cleaned = typeof prompt === "string" ? prompt.trim().slice(0, 16_000) : "";
    if (!cleaned || cleaned === DEFAULT_MAIN_ASSISTANT_PROMPT.trim()) {
      delete file.mainAssistantPrompt;
    } else {
      file.mainAssistantPrompt = cleaned;
    }
    this.writeFile(file);
    return this.getMainAssistantPrompt();
  }

  getExternalCliPrompts(): Record<string, string> {
    return { ...(this.readFile().externalCliPrompts ?? {}) };
  }

  setExternalCliPrompt(runtimeId: string, prompt: string | null): Record<string, string> {
    const key = runtimeId.trim();
    if (!key) throw new Error("runtimeId 不能为空");
    const file = this.readFile();
    const next = { ...(file.externalCliPrompts ?? {}) };
    const cleaned = typeof prompt === "string" ? prompt.trim().slice(0, 12_000) : "";
    if (!cleaned) delete next[key];
    else next[key] = cleaned;
    if (Object.keys(next).length > 0) file.externalCliPrompts = next;
    else delete file.externalCliPrompts;
    this.writeFile(file);
    return next;
  }

  list(): AssistantSubagentDef[] {
    const file = this.readFile();
    const builtins = BUILTIN_ASSISTANT_SUBAGENTS.map((base) => {
      const ov = file.builtinOverrides[base.id];
      if (!ov) return { ...base, customized: false };
      const modelOverride = ov.modelOverride ?? base.modelOverride;
      const modelMode: AssistantSubagentModelMode =
        ov.modelMode === "override" && modelOverride ? "override" : "follow-main";
      const customized = Boolean(
        (ov.systemPrompt && ov.systemPrompt !== base.systemPrompt) ||
          (ov.description && ov.description !== base.description),
      );
      return {
        ...base,
        ...(ov.enabled !== undefined ? { enabled: ov.enabled } : {}),
        ...(ov.description ? { description: ov.description } : {}),
        ...(ov.systemPrompt ? { systemPrompt: ov.systemPrompt } : {}),
        customized,
        modelMode,
        ...(modelMode === "override" && modelOverride ? { modelOverride } : { modelOverride: undefined }),
      };
    });
    return [...file.custom.map((c) => ({ ...c })), ...builtins];
  }

  resetBuiltin(id: string): AssistantSubagentDef {
    const trimmed = id.trim();
    if (!BUILTIN_IDS.has(trimmed)) throw new Error(`仅支持重置内置子智能体：${trimmed}`);
    const file = this.readFile();
    const prev = file.builtinOverrides[trimmed];
    if (prev) {
      delete prev.description;
      delete prev.systemPrompt;
      if (Object.keys(prev).length === 0) delete file.builtinOverrides[trimmed];
      this.writeFile(file);
    }
    return this.get(trimmed)!;
  }

  get(id: string): AssistantSubagentDef | undefined {
    const trimmed = id.trim();
    if (!trimmed) return undefined;
    return this.list().find((a) => a.id === trimmed);
  }

  upsert(input: AssistantSubagentUpsertInput): AssistantSubagentDef {
    const file = this.readFile();
    const rawId = typeof input.id === "string" ? input.id.trim() : "";

    if (rawId && BUILTIN_IDS.has(rawId)) {
      if (input.resetBuiltin === true) {
        return this.resetBuiltin(rawId);
      }
      const prev = file.builtinOverrides[rawId] ?? {};
      const nextOv =
        input.modelOverride === null
          ? undefined
          : input.modelOverride !== undefined
            ? normalizeModelOverride(input.modelOverride)
            : prev.modelOverride;
      const nextMode: AssistantSubagentModelMode =
        input.modelMode === "follow-main"
          ? "follow-main"
          : input.modelMode === "override" && nextOv
            ? "override"
            : nextOv && prev.modelMode === "override"
              ? "override"
              : "follow-main";
      file.builtinOverrides[rawId] = {
        ...(input.enabled !== undefined ? { enabled: Boolean(input.enabled) } : prev.enabled !== undefined ? { enabled: prev.enabled } : {}),
        modelMode: nextMode,
        ...(nextMode === "override" && nextOv ? { modelOverride: nextOv } : {}),
        ...(typeof input.description === "string" && input.description.trim()
          ? { description: input.description.trim() }
          : prev.description
            ? { description: prev.description }
            : {}),
        ...(typeof input.systemPrompt === "string" && input.systemPrompt.trim()
          ? { systemPrompt: input.systemPrompt.trim() }
          : prev.systemPrompt
            ? { systemPrompt: prev.systemPrompt }
            : {}),
      };
      this.writeFile(file);
      return this.get(rawId)!;
    }

    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) throw new Error("子智能体名称不能为空");
    const id = rawId ? (rawId.startsWith("custom:") ? rawId : slugifyId(rawId)) : slugifyId(name);
    if (BUILTIN_IDS.has(id)) {
      throw new Error(`禁止覆盖内置子智能体 ID：${id}`);
    }

    const existingIdx = file.custom.findIndex((c) => c.id === id);
    const prev = existingIdx >= 0 ? file.custom[existingIdx] : undefined;
    const profile: AssistantSubagentToolProfile = VALID_PROFILES.has(
      input.toolProfile as AssistantSubagentToolProfile,
    )
      ? (input.toolProfile as AssistantSubagentToolProfile)
      : (prev?.toolProfile ?? "builder");
    const modelOverride =
      input.modelOverride === null
        ? undefined
        : input.modelOverride !== undefined
          ? normalizeModelOverride(input.modelOverride)
          : prev?.modelOverride;
    const modelMode: AssistantSubagentModelMode =
      input.modelMode === "follow-main"
        ? "follow-main"
        : (input.modelMode === "override" || prev?.modelMode === "override") && modelOverride
          ? "override"
          : "follow-main";
    const accent: AssistantSubagentAccent = VALID_ACCENTS.has(input.accent as AssistantSubagentAccent)
      ? (input.accent as AssistantSubagentAccent)
      : (prev?.accent ?? "amber");

    const record: AssistantSubagentDef = {
      id,
      name,
      description:
        typeof input.description === "string" ? input.description.trim() : (prev?.description ?? ""),
      systemPrompt:
        typeof input.systemPrompt === "string"
          ? input.systemPrompt.trim()
          : (prev?.systemPrompt ??
            `你是工作台子智能体「${name}」，在工作区边界内高效完成委派任务，并清晰汇报结论与变更文件。`),
      toolProfile: profile,
      toolSummaryLabel: defaultToolSummaryLabel(profile),
      modelMode,
      ...(modelMode === "override" && modelOverride ? { modelOverride } : {}),
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (prev?.enabled ?? true),
      builtin: false,
      allowForeground:
        profile === "readonly" &&
        (input.allowForeground !== undefined ? Boolean(input.allowForeground) : prev?.allowForeground === true),
      accent,
      updatedAt: this.now(),
    };

    if (existingIdx >= 0) file.custom[existingIdx] = record;
    else file.custom.unshift(record);
    this.writeFile(file);
    return { ...record };
  }

  delete(id: string): boolean {
    const trimmed = id.trim();
    if (!trimmed) return false;
    if (BUILTIN_IDS.has(trimmed)) {
      throw new Error(`内置子智能体「${trimmed}」不可删除，请使用开关停用`);
    }
    const file = this.readFile();
    const before = file.custom.length;
    file.custom = file.custom.filter((c) => c.id !== trimmed);
    if (file.custom.length === before) return false;
    this.writeFile(file);
    return true;
  }
}
