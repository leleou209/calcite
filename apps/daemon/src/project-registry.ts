/**
 * ProjectRegistry —— W6-2 多项目工作区注册表（`projects.json`）。
 *
 * 职责：
 * - 持久化本地真实 `ProjectRoot` 的历史（id / name / path / lastOpenedAt）；
 * - `list()` 按 `lastOpenedAt` 倒序并实时探测 `exists` 与 `.git`；
 * - `remove()` 仅从历史列表移除，**绝不删除磁盘目录**。
 *
 * 单一真相：`join(agentDir, "projects.json")`，原子写盘。
 */
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { ArchiveCorruptError, sha256Hex } from "@calcite/contract";
import { writeFileAtomic } from "@calcite/store";

/** 对外项目摘要（`exists` / `isGit` 为实时探测值，不落盘）。 */
export interface ProjectSummary {
  id: string;
  name: string;
  path: string;
  lastOpenedAt: number;
  exists: boolean;
  isGit: boolean;
}

/** 落盘记录（不含实时探测字段）。 */
interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  lastOpenedAt: number;
}

interface ProjectsFileShape {
  schemaVersion: 1;
  projects: ProjectRecord[];
  /** 上次活跃项目：桌面/Web 重启后直接回到该项目（旧文件可缺省）。 */
  activeProjectId?: string;
}

export interface ProjectRegistryOptions {
  agentDir: string;
  now?: () => number;
}

function projectIdFor(resolvedPath: string): string {
  return `proj-${sha256Hex(resolvedPath).slice(0, 16)}`;
}

export class ProjectRegistry {
  private readonly file: string;
  private readonly now: () => number;
  private records: ProjectRecord[] = [];
  private activeProjectId: string | undefined;

  constructor(opts: ProjectRegistryOptions) {
    if (typeof opts.agentDir !== "string" || opts.agentDir.length === 0) {
      throw new Error("ProjectRegistry 需要非空 agentDir");
    }
    this.file = join(opts.agentDir, "projects.json");
    this.now = opts.now ?? (() => Date.now());
    mkdirSync(opts.agentDir, { recursive: true });
    this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) {
      this.records = [];
      return;
    }
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (err) {
      throw new ArchiveCorruptError(this.file, (err as Error).message);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new ArchiveCorruptError(this.file, (err as Error).message);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new ArchiveCorruptError(this.file, "projects.json 顶层必须是对象");
    }
    const activeRaw = (parsed as { activeProjectId?: unknown }).activeProjectId;
    this.activeProjectId = typeof activeRaw === "string" && activeRaw.length > 0 ? activeRaw : undefined;
    const list = (parsed as { projects?: unknown }).projects;
    if (!Array.isArray(list)) {
      throw new ArchiveCorruptError(this.file, "projects.json projects 必须是数组");
    }
    const records: ProjectRecord[] = [];
    const seen = new Set<string>();
    for (const item of list) {
      if (typeof item !== "object" || item === null) {
        throw new ArchiveCorruptError(this.file, "projects.json 条目必须是对象");
      }
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.id !== "string" || rec.id.length === 0 ||
        typeof rec.name !== "string" ||
        typeof rec.path !== "string" || rec.path.length === 0 ||
        typeof rec.lastOpenedAt !== "number" || !Number.isFinite(rec.lastOpenedAt)
      ) {
        throw new ArchiveCorruptError(this.file, "projects.json 条目字段非法");
      }
      if (seen.has(rec.id)) {
        throw new ArchiveCorruptError(this.file, `projects.json 存在重复 id：${rec.id}`);
      }
      seen.add(rec.id);
      records.push({
        id: rec.id,
        name: rec.name,
        path: rec.path,
        lastOpenedAt: rec.lastOpenedAt,
      });
    }
    this.records = records;
  }

  private persist(): void {
    const payload: ProjectsFileShape = {
      schemaVersion: 1,
      projects: this.records.map((r) => ({ ...r })),
      ...(this.activeProjectId !== undefined ? { activeProjectId: this.activeProjectId } : {}),
    };
    writeFileAtomic(this.file, JSON.stringify(payload, null, 2));
  }

  private toSummary(record: ProjectRecord): ProjectSummary {
    return {
      id: record.id,
      name: record.name,
      path: record.path,
      lastOpenedAt: record.lastOpenedAt,
      exists: existsSync(record.path),
      isGit: existsSync(join(record.path, ".git")),
    };
  }

  /** 登记或刷新打开时间（同路径复用既有记录，绝不重复入列）。 */
  registerOrTouch(dirPath: string, name?: string): ProjectSummary {
    if (typeof dirPath !== "string" || dirPath.length === 0) {
      throw new Error("registerOrTouch 需要非空 dirPath");
    }
    const resolved = resolve(dirPath);
    const trimmedName = typeof name === "string" ? name.trim() : "";
    const existing = this.records.find((r) => r.path === resolved);
    if (existing !== undefined) {
      existing.lastOpenedAt = this.now();
      if (trimmedName !== "") existing.name = trimmedName;
      this.activeProjectId = existing.id;
      this.persist();
      return this.toSummary(existing);
    }
    const record: ProjectRecord = {
      id: projectIdFor(resolved),
      name: trimmedName !== "" ? trimmedName : basename(resolved) || resolved,
      path: resolved,
      lastOpenedAt: this.now(),
    };
    this.records.push(record);
    this.activeProjectId = record.id;
    this.persist();
    return this.toSummary(record);
  }

  /** 当前活跃项目 id（可能指向已被 prune 掉的记录，调用方需自行校验）。 */
  getActiveProjectId(): string | undefined {
    return this.activeProjectId;
  }

  /** 显式设置活跃项目（不存在则 fail-loud）。 */
  setActive(id: string): void {
    if (!this.records.some((r) => r.id === id)) {
      throw new Error(`项目不存在，无法设为活跃：${id}`);
    }
    this.activeProjectId = id;
    this.persist();
  }

  /** 按 lastOpenedAt 倒序；exists / isGit 实时探测。 */
  list(): ProjectSummary[] {
    return [...this.records]
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
      .map((r) => this.toSummary(r));
  }

  get(id: string): ProjectSummary | undefined {
    const record = this.records.find((r) => r.id === id);
    return record === undefined ? undefined : this.toSummary(record);
  }

  findByPath(dirPath: string): ProjectSummary | undefined {
    const resolved = resolve(dirPath);
    const record = this.records.find((r) => r.path === resolved);
    return record === undefined ? undefined : this.toSummary(record);
  }

  /** 仅从历史列表移除（绝不删磁盘文件）。 */
  remove(id: string): void {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.id !== id);
    if (this.records.length !== before) {
      if (this.activeProjectId === id) this.activeProjectId = undefined;
      this.persist();
    }
  }

  /** W14 / W23-5（P1-S7）：一键清理已不存在或严格位于 OS Temp 根目录之下的历史非活跃项目记录（绝不删磁盘）。 */
  pruneMissing(activeProjectId?: string): { removed: number; remaining: number } {
    const before = this.records.length;
    const tempRoots = collectOsTempRoots();
    this.records = this.records.filter((r) => {
      if (activeProjectId && r.id === activeProjectId) return true;
      if (!existsSync(r.path)) return false;
      if (isWithinOsTemp(r.path, tempRoots)) return false;
      return true;
    });
    const removed = before - this.records.length;
    if (removed > 0) {
      if (this.activeProjectId !== undefined && !this.records.some((r) => r.id === this.activeProjectId)) {
        this.activeProjectId = undefined;
      }
      this.persist();
    }
    return { removed, remaining: this.records.length };
  }
}

function normalizeForCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function collectOsTempRoots(): string[] {
  const candidates = [tmpdir(), process.env.TEMP, process.env.TMP, process.env.TMPDIR];
  const roots = new Set<string>();
  for (const raw of candidates) {
    if (typeof raw !== "string" || raw.trim().length === 0) continue;
    roots.add(normalizeForCompare(raw));
    try {
      roots.add(normalizeForCompare(realpathSync(raw)));
    } catch {
      /* 忽略不可 realpath 的环境变量目录 */
    }
  }
  return [...roots];
}

function isWithinOsTemp(dirPath: string, tempRoots: readonly string[]): boolean {
  const pathsToCheck = [normalizeForCompare(dirPath)];
  try {
    const real = normalizeForCompare(realpathSync(dirPath));
    if (!pathsToCheck.includes(real)) pathsToCheck.push(real);
  } catch {
    /* 已不存在或不可解析则仅按 resolve 路径比对 */
  }
  for (const candidate of pathsToCheck) {
    for (const root of tempRoots) {
      if (candidate === root) return true;
      const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
      if (candidate.startsWith(prefix)) return true;
    }
  }
  return false;
}
