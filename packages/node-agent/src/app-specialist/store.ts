/**
 * @calcite/node-agent/app-specialist —— 应用专员档案原子持久化仓库（AppSpecialistStore）。
 *
 * 默认落盘于 `<agentDir>/app-specialists.json`（与 tools-mcp.json / models.json 平级），
 * 首次初始化自动预置 3 个经实机验证的内置专员：
 * - `wechat`（微信 4.2 · L2 WGC 视觉 + 自主守门）
 * - `netease`（网易云音乐 3.1 · L1 纯后台 UIA）
 * - `zcode`（ZCode 4.2.0 · L1 纯后台 UIA）
 * 同时支持用户自由新增/编辑/停用任意自定义应用专员。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  AppSpecialistBackendKind,
  AppSpecialistChannelPref,
  AppSpecialistDirectBridgeConfig,
  AppSpecialistProfile,
  AppSpecialistSafetyMode,
  AppSpecialistStageConfig,
} from "@calcite/contract";

interface AppSpecialistsFileShape {
  schemaVersion: 1;
  specialists: AppSpecialistProfile[];
}

export function sanitizeSpecialistAppId(raw: string): string {
  const cleaned = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `app-${Date.now().toString(36)}`;
}

function normalizeBackend(raw: unknown): AppSpecialistBackendKind {
  if (
    raw === "host_cua" ||
    raw === "wsl2_sandbox" ||
    raw === "docker_container" ||
    raw === "remote_worker"
  ) {
    return raw;
  }
  return "host_cua";
}

function normalizeChannel(raw: unknown): AppSpecialistChannelPref {
  if (raw === "auto" || raw === "l0_protocol" || raw === "l1_uia" || raw === "l2_vision") return raw;
  return "auto";
}

function normalizeSafetyMode(raw: unknown): AppSpecialistSafetyMode {
  return raw === "readonly" ? "readonly" : "autonomous_guarded";
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const s = String(item ?? "").trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

export const DEFAULT_STAGE_CONFIG: AppSpecialistStageConfig = {
  enabled: true,
  preferVirtualDisplay: true,
  targetWidth: 1280,
  targetHeight: 800,
  autoLaunch: true,
  idleYieldMs: 1500,
  restoreCursorAndFocus: true,
};

function normalizeDirectBridge(
  raw: Partial<AppSpecialistDirectBridgeConfig> | undefined,
  prev?: AppSpecialistDirectBridgeConfig,
): AppSpecialistDirectBridgeConfig | undefined {
  if (raw === undefined && !prev) return undefined;
  const base: AppSpecialistDirectBridgeConfig = prev ?? {
    enabled: false,
    mcpServerIds: [],
    urlSchemes: [],
  };
  const mcpServerIds =
    raw?.mcpServerIds !== undefined ? normalizeStringList(raw.mcpServerIds) : [...base.mcpServerIds];
  const urlSchemes = (
    raw?.urlSchemes !== undefined ? normalizeStringList(raw.urlSchemes) : [...base.urlSchemes]
  )
    .map((s) => s.replace(/:\/\/.*$/, "").replace(/:$/, "").toLowerCase())
    .filter((s) => /^[a-z][a-z0-9+.-]{1,31}$/.test(s));
  const httpBaseUrl =
    raw?.httpBaseUrl !== undefined ? String(raw.httpBaseUrl ?? "").trim() || undefined : base.httpBaseUrl;
  const cliCommand =
    raw?.cliCommand !== undefined ? String(raw.cliCommand ?? "").trim() || undefined : base.cliCommand;
  const notes = raw?.notes !== undefined ? String(raw.notes ?? "").trim() || undefined : base.notes;
  const enabled = raw?.enabled !== undefined ? Boolean(raw.enabled) : base.enabled;
  return {
    enabled,
    mcpServerIds,
    urlSchemes: [...new Set(urlSchemes)],
    ...(httpBaseUrl ? { httpBaseUrl } : {}),
    ...(cliCommand ? { cliCommand } : {}),
    ...(notes ? { notes } : {}),
  };
}

function normalizeStageConfig(
  raw: Partial<AppSpecialistStageConfig> | undefined,
  prev?: AppSpecialistStageConfig,
): AppSpecialistStageConfig {
  const base = prev ?? DEFAULT_STAGE_CONFIG;
  const wRaw = Number(raw?.targetWidth ?? base.targetWidth);
  const hRaw = Number(raw?.targetHeight ?? base.targetHeight);
  const idleRaw = Number(raw?.idleYieldMs ?? base.idleYieldMs);
  return {
    enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    preferVirtualDisplay:
      raw?.preferVirtualDisplay !== undefined ? Boolean(raw.preferVirtualDisplay) : base.preferVirtualDisplay,
    targetWidth: Number.isFinite(wRaw) ? Math.max(640, Math.min(3840, Math.round(wRaw))) : 1280,
    targetHeight: Number.isFinite(hRaw) ? Math.max(480, Math.min(2160, Math.round(hRaw))) : 800,
    autoLaunch: raw?.autoLaunch !== undefined ? Boolean(raw.autoLaunch) : base.autoLaunch,
    idleYieldMs: Number.isFinite(idleRaw) ? Math.max(0, Math.min(10000, Math.round(idleRaw))) : 1500,
    restoreCursorAndFocus:
      raw?.restoreCursorAndFocus !== undefined ? Boolean(raw.restoreCursorAndFocus) : base.restoreCursorAndFocus,
  };
}

export function createBuiltinSpecialistProfiles(now = Date.now()): AppSpecialistProfile[] {
  return [
    {
      appId: "wechat",
      displayName: "微信专员",
      displayNameEn: "WeChat Specialist",
      processHint: "Weixin",
      launchTarget: "C:\\Program Files\\Tencent\\Weixin\\Weixin.exe",
      preferredChannel: "l2_vision",
      backend: "host_cua",
      concurrency: 1,
      enabled: true,
      manualVaultPath: "应用控制说明/微信-WeChat4.md",
      kbBookId: "wechat4",
      safetyPolicy: {
        mode: "autonomous_guarded",
        allowedTargets: ["文件传输助手"],
        forbiddenActions: ["转账", "支付", "发红包", "删除聊天记录", "退出登录"],
        customGuidance:
          "发消息前必须通过 WGC 后台截图核对右侧聊天标题栏确为目标对象；白名单内（文件传输助手）且内容安全时可直接执行并验真；若涉及非白名单真实联系人/群聊且工单未标记 confirmed=true，或目标界面模糊/有误发风险，主动返回 needs_confirmation 说明拟发对象与正文请示用户；高危资金或破坏性动作一律返回 refused。",
      },
      stage: { ...DEFAULT_STAGE_CONFIG, targetWidth: 1120, targetHeight: 760 },
      builtin: true,
      updatedAt: now,
    },
    {
      appId: "netease",
      displayName: "网易云音乐专员",
      displayNameEn: "NetEase Music Specialist",
      processHint: "cloudmusic",
      launchTarget: "1F8B0F94.122165AE053F_j2p0p5q0044a6!CLOUDMUSIC",
      preferredChannel: "l1_uia",
      backend: "host_cua",
      concurrency: 1,
      enabled: true,
      manualVaultPath: "应用控制说明/网易云音乐-NetEase.md",
      kbBookId: "netease-cloud-music",
      safetyPolicy: {
        mode: "autonomous_guarded",
        allowedTargets: ["最近播放", "我喜欢的音乐", "推荐"],
        forbiddenActions: ["开通会员", "支付", "删除歌单", "清空播放记录"],
        customGuidance:
          "优先使用纯后台 UIA（include_screenshot: false）零抢焦点读取窗口标题、歌单与 Table grid 曲目表；非用户明确要求外放音乐时避免误触播放键；涉及修改/删除歌单时返回 needs_confirmation 或 refused。",
      },
      builtin: true,
      updatedAt: now,
    },
    {
      appId: "zcode",
      displayName: "ZCode 专员",
      displayNameEn: "ZCode Specialist",
      processHint: "ZCode",
      preferredChannel: "l1_uia",
      backend: "host_cua",
      concurrency: 1,
      enabled: true,
      manualVaultPath: "应用控制说明/ZCode.md",
      kbBookId: "zcode",
      safetyPolicy: {
        mode: "autonomous_guarded",
        allowedTargets: ["项目列表", "任务列表", "当前对话", "子Agent面板"],
        forbiddenActions: ["强停正在运行的任务", "删除任务", "关闭未保存的面板"],
        customGuidance:
          "优先使用纯后台零截图 UIA（include_screenshot: false + query 投影）读取项目、任务与对话进展；向正在进行的对话注入新指令或新建修改类任务前，若工单未明确授权则主动评估风险并返回 needs_confirmation。",
      },
      builtin: true,
      updatedAt: now,
    },
  ];
}

function writeAtomic(absPath: string, content: string): void {
  mkdirSync(dirname(absPath), { recursive: true });
  const tmp = `${absPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, absPath);
}

export class AppSpecialistStore {
  private readonly filePath: string;
  private profiles = new Map<string, AppSpecialistProfile>();

  constructor(agentDir: string) {
    this.filePath = join(agentDir, "app-specialists.json");
    this.loadOrSeed();
  }

  private loadOrSeed(): void {
    const defaults = createBuiltinSpecialistProfiles();
    if (!existsSync(this.filePath)) {
      for (const p of defaults) {
        this.profiles.set(p.appId, p);
      }
      this.persist();
      return;
    }

    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<AppSpecialistsFileShape>;
      const list = Array.isArray(raw.specialists) ? raw.specialists : [];
      for (const item of list) {
        if (!item || typeof item !== "object" || typeof item.appId !== "string") continue;
        const normalized = this.normalizeProfile(item as Partial<AppSpecialistProfile> & { appId: string });
        this.profiles.set(normalized.appId, normalized);
      }
      // 确保内置 3 个专员在空文件或旧版本升级时可自动补齐（含老档案缺失的 launchTarget / stage）
      let dirty = false;
      for (const def of defaults) {
        const cur = this.profiles.get(def.appId);
        if (!cur) {
          this.profiles.set(def.appId, def);
          dirty = true;
        } else if (cur.builtin && !cur.launchTarget && def.launchTarget) {
          this.profiles.set(def.appId, { ...cur, launchTarget: def.launchTarget });
          dirty = true;
        }
      }
      if (dirty) this.persist();
    } catch {
      this.profiles.clear();
      for (const p of defaults) {
        this.profiles.set(p.appId, p);
      }
      this.persist();
    }
  }

  private persist(): void {
    const payload: AppSpecialistsFileShape = {
      schemaVersion: 1,
      specialists: [...this.profiles.values()],
    };
    writeAtomic(this.filePath, JSON.stringify(payload, null, 2));
  }

  private normalizeProfile(
    input: Partial<AppSpecialistProfile> & { appId: string },
    existing?: AppSpecialistProfile,
  ): AppSpecialistProfile {
    const appId = sanitizeSpecialistAppId(input.appId);
    const displayName = String(input.displayName ?? existing?.displayName ?? appId).trim() || appId;
    const displayNameEn = String(input.displayNameEn ?? existing?.displayNameEn ?? displayName).trim() || displayName;
    const processHint = String(input.processHint ?? existing?.processHint ?? appId).trim() || appId;
    const launchTarget =
      input.launchTarget !== undefined
        ? String(input.launchTarget).trim() || undefined
        : existing?.launchTarget;
    const manualVaultPath =
      input.manualVaultPath !== undefined
        ? String(input.manualVaultPath).trim() || undefined
        : existing?.manualVaultPath;
    const kbBookId =
      input.kbBookId !== undefined ? String(input.kbBookId).trim() || undefined : existing?.kbBookId;
    const rawConc = Number(input.concurrency ?? existing?.concurrency ?? 1);
    const concurrency = Number.isFinite(rawConc) ? Math.max(1, Math.min(8, Math.round(rawConc))) : 1;

    const spIn = input.safetyPolicy;
    const spPrev = existing?.safetyPolicy;
    const safetyPolicy = {
      mode: normalizeSafetyMode(spIn?.mode ?? spPrev?.mode),
      allowedTargets:
        spIn?.allowedTargets !== undefined
          ? normalizeStringList(spIn.allowedTargets)
          : [...(spPrev?.allowedTargets ?? [])],
      forbiddenActions:
        spIn?.forbiddenActions !== undefined
          ? normalizeStringList(spIn.forbiddenActions)
          : [...(spPrev?.forbiddenActions ?? [])],
      customGuidance: String(spIn?.customGuidance ?? spPrev?.customGuidance ?? "").trim(),
    };

    const modelOverride =
      input.modelOverride !== undefined
        ? input.modelOverride?.providerId || input.modelOverride?.modelId
          ? {
              ...(input.modelOverride.providerId ? { providerId: input.modelOverride.providerId.trim() } : {}),
              ...(input.modelOverride.modelId ? { modelId: input.modelOverride.modelId.trim() } : {}),
            }
          : undefined
        : existing?.modelOverride;

    const directBridge = normalizeDirectBridge(input.directBridge, existing?.directBridge);
    return {
      appId,
      displayName,
      displayNameEn,
      processHint,
      ...(launchTarget ? { launchTarget } : {}),
      preferredChannel: normalizeChannel(input.preferredChannel ?? existing?.preferredChannel),
      backend: normalizeBackend(input.backend ?? existing?.backend),
      concurrency,
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true),
      ...(manualVaultPath ? { manualVaultPath } : {}),
      ...(kbBookId ? { kbBookId } : {}),
      ...(modelOverride ? { modelOverride } : {}),
      safetyPolicy,
      stage: normalizeStageConfig(input.stage, existing?.stage),
      ...(directBridge ? { directBridge } : {}),
      ...(input.builtin ?? existing?.builtin ? { builtin: true } : {}),
      updatedAt: Date.now(),
    };
  }

  list(): AppSpecialistProfile[] {
    return [...this.profiles.values()].map((p) => structuredClone(p));
  }

  get(appId: string): AppSpecialistProfile | undefined {
    const clean = sanitizeSpecialistAppId(appId);
    const found = this.profiles.get(clean);
    return found ? structuredClone(found) : undefined;
  }

  upsert(input: Partial<AppSpecialistProfile> & { appId: string }): AppSpecialistProfile {
    const clean = sanitizeSpecialistAppId(input.appId);
    const existing = this.profiles.get(clean);
    const next = this.normalizeProfile({ ...input, appId: clean }, existing);
    this.profiles.set(clean, next);
    this.persist();
    return structuredClone(next);
  }

  delete(appId: string): boolean {
    const clean = sanitizeSpecialistAppId(appId);
    const cur = this.profiles.get(clean);
    if (!cur) return false;
    this.profiles.delete(clean);
    this.persist();
    return true;
  }
}
