/**
 * U11 · 文件监听评估器（workspace / @mount 目录防抖监听 + 路径沙箱 + 自触发防环）。
 */
import { existsSync, realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
  assertSafeRelativePath,
  resolveWithin,
  type FileWatchEventType,
  type FileWatchTriggerConfig,
  type TriggerRuntimeState,
  type WorkspaceTriggerItem,
} from "@calcite/contract";
import type { MountRegistry } from "../mount-registry.ts";
import { matchesWatchFilter } from "./glob.ts";

export const MAX_WATCHER_KNOWN_FILES = 10_000;

interface WatcherHandle {
  fingerprint: string;
  watcher: FSWatcher;
  debounceTimer?: NodeJS.Timeout;
  pendingFiles: Map<string, FileWatchEventType>;
  knownFiles: Set<string>;
}

export interface TriggerFileWatcherDeps {
  workspaceDir: string;
  mounts: MountRegistry;
  getItem: (id: string) => WorkspaceTriggerItem | undefined;
  getStates: () => Record<string, TriggerRuntimeState>;
  getActiveFireCount: (id: string) => number;
  now: () => number;
  isClosed: () => boolean;
  onEmitChanged: (triggerId: string, reason: string) => void;
  onFire: (triggerId: string, payload: string, changedFiles: string[]) => void;
}

export class TriggerFileWatcherPool {
  private readonly watchers = new Map<string, WatcherHandle>();
  private readonly d: TriggerFileWatcherDeps;

  constructor(deps: TriggerFileWatcherDeps) {
    this.d = deps;
  }

  sync(items: readonly WorkspaceTriggerItem[]): void {
    const states = this.d.getStates();
    const desired = new Map<string, { item: WorkspaceTriggerItem; dir: string; fingerprint: string }>();
    for (const item of items) {
      if (!item.enabled || item.kind !== "file_watch" || !item.fileWatch) continue;
      const resolved = this.resolveWatchDir(item.fileWatch);
      const st = states[item.id];
      if (!resolved.ok) {
        if (st) {
          st.status = "error";
          st.watcherError = resolved.error;
        }
        continue;
      }
      if (st) {
        delete st.watcherError;
        if (st.status === "error") st.status = "armed";
      }
      const fingerprint = JSON.stringify({
        dir: resolved.dir,
        include: item.fileWatch.includeGlobs ?? [],
        exclude: item.fileWatch.excludeGlobs ?? [],
        events: item.fileWatch.events ?? ["create", "modify"],
        debounceMs: item.fileWatch.debounceMs ?? 1200,
      });
      desired.set(item.id, { item, dir: resolved.dir, fingerprint });
    }

    for (const [id, handle] of this.watchers.entries()) {
      const next = desired.get(id);
      if (!next || next.fingerprint !== handle.fingerprint) {
        if (handle.debounceTimer !== undefined) clearTimeout(handle.debounceTimer);
        try {
          handle.watcher.close();
        } catch {
          /* ignore */
        }
        this.watchers.delete(id);
      }
    }

    for (const [id, spec] of desired.entries()) {
      if (this.watchers.has(id)) continue;
      try {
        const handle = this.createWatcher(spec.item, spec.dir, spec.fingerprint);
        this.watchers.set(id, handle);
      } catch (err) {
        const st = states[id];
        if (st) {
          st.status = "error";
          st.watcherError = `启动文件监听失败：${err instanceof Error ? err.message : String(err)}`;
        }
      }
    }
  }

  close(): void {
    for (const handle of this.watchers.values()) {
      if (handle.debounceTimer !== undefined) clearTimeout(handle.debounceTimer);
      try {
        handle.watcher.close();
      } catch {
        /* 忽略关闭异常 */
      }
    }
    this.watchers.clear();
  }

  private resolveWatchDir(cfg: FileWatchTriggerConfig): { ok: true; dir: string } | { ok: false; error: string } {
    let baseDir: string;
    if (cfg.watchRoot === "mount") {
      const alias = (cfg.mountAlias ?? "").trim();
      if (!alias) return { ok: false, error: "请选择有效的外部挂载目录（mountAlias）" };
      const mount = this.d.mounts.list().mounts.find((m) => m.alias === alias);
      if (!mount) return { ok: false, error: `外部挂载目录 '${alias}' 不存在` };
      if (!mount.enabled) return { ok: false, error: `外部挂载目录 '${alias}' 已停用` };
      baseDir = resolve(mount.path);
    } else {
      baseDir = resolve(this.d.workspaceDir);
    }

    const subpath = (cfg.subpath ?? "").trim();
    let targetDir = baseDir;
    if (subpath) {
      try {
        assertSafeRelativePath(subpath, "subpath");
        targetDir = resolveWithin(baseDir, subpath);
      } catch (err) {
        return { ok: false, error: `监听子路径非法（禁止路径穿越）：${err instanceof Error ? err.message : String(err)}` };
      }
    }
    if (!existsSync(targetDir)) {
      return { ok: false, error: `监听目录不存在：${subpath || baseDir}` };
    }
    try {
      if (!statSync(targetDir).isDirectory()) {
        return { ok: false, error: `监听路径不是文件夹：${subpath || baseDir}` };
      }
      const realBase = realpathSync(baseDir);
      const realTarget = realpathSync(targetDir);
      const ci = process.platform === "win32" || process.platform === "darwin";
      const relReal = relative(
        ci ? realBase.toLowerCase() : realBase,
        ci ? realTarget.toLowerCase() : realTarget,
      );
      if (relReal !== "" && (relReal.startsWith("..") || isAbsolute(relReal))) {
        return { ok: false, error: `监听目录符号链接越界，禁止逃逸出根目录：${subpath || baseDir}` };
      }
      return { ok: true, dir: realTarget };
    } catch (err) {
      return { ok: false, error: `无法访问监听目录：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  private createWatcher(item: WorkspaceTriggerItem, watchDir: string, fingerprint: string): WatcherHandle {
    const cfg = item.fileWatch!;
    const allowedEvents = new Set<FileWatchEventType>(
      cfg.events && cfg.events.length > 0 ? cfg.events : ["create", "modify"],
    );
    const debounceMs = Math.max(200, Math.min(60_000, Math.round(cfg.debounceMs ?? 1200)));
    const handle: WatcherHandle = {
      fingerprint,
      watcher: null as unknown as FSWatcher,
      pendingFiles: new Map(),
      knownFiles: new Set(),
    };

    const onFsEvent = (eventType: string, filename: string | Buffer | null): void => {
      if (this.d.isClosed() || !filename) return;
      const rawName = typeof filename === "string" ? filename : filename.toString("utf8");
      const fullPath = resolve(watchDir, rawName);
      const rel = relative(watchDir, fullPath).replace(/\\/g, "/");
      if (!rel || rel.startsWith("..")) return;
      if (!matchesWatchFilter(rel, cfg.includeGlobs, cfg.excludeGlobs)) return;

      const latestItem = this.d.getItem(item.id);
      if (!latestItem || !latestItem.enabled) return;
      const cooldownMs = Math.max(0, Math.min(300_000, latestItem.fileWatch?.cooldownMs ?? 3000));
      const activeCnt = this.d.getActiveFireCount(item.id);
      const lastDone = this.d.getStates()[item.id]?.lastCompletedAt ?? 0;
      if (activeCnt > 0 && latestItem.concurrencyPolicy !== "queue") return;
      if (cooldownMs > 0 && lastDone > 0 && this.d.now() - lastDone < cooldownMs) return;

      const rememberKnownFile = (relPath: string): void => {
        if (handle.knownFiles.has(relPath)) {
          handle.knownFiles.delete(relPath);
          handle.knownFiles.add(relPath);
          return;
        }
        if (handle.knownFiles.size >= MAX_WATCHER_KNOWN_FILES) {
          const oldest = handle.knownFiles.values().next().value;
          if (oldest !== undefined) handle.knownFiles.delete(oldest);
        }
        handle.knownFiles.add(relPath);
      };

      let kind: FileWatchEventType;
      const exists = existsSync(fullPath);
      if (!exists) {
        kind = "delete";
        handle.knownFiles.delete(rel);
      } else if (eventType === "rename" && !handle.knownFiles.has(rel)) {
        kind = "create";
        rememberKnownFile(rel);
      } else {
        kind = "modify";
        rememberKnownFile(rel);
      }
      if (!allowedEvents.has(kind)) return;

      handle.pendingFiles.set(rel, kind);
      if (handle.debounceTimer !== undefined) clearTimeout(handle.debounceTimer);
      handle.debounceTimer = setTimeout(() => {
        handle.debounceTimer = undefined;
        const entries = Array.from(handle.pendingFiles.entries());
        handle.pendingFiles.clear();
        if (entries.length === 0 || this.d.isClosed()) return;
        const current = this.d.getItem(item.id);
        if (!current || !current.enabled) return;
        const files = entries.map(([p]) => p);
        const lines = entries.map(([p, k]) => `- [${k}] ${p}`).join("\n");
        const prefix = cfg.watchRoot === "mount" ? `mount://${cfg.mountAlias}/${cfg.subpath ?? ""}` : (cfg.subpath || ".");
        const payload = `检测到目录（${prefix}）发生 ${entries.length} 项文件变更：\n${lines}`;
        this.d.onFire(item.id, payload, files);
      }, debounceMs);
      handle.debounceTimer.unref?.();
    };

    try {
      handle.watcher = watch(watchDir, { recursive: true }, onFsEvent);
    } catch {
      handle.watcher = watch(watchDir, { recursive: false }, onFsEvent);
    }
    handle.watcher.on("error", (err) => {
      const st = this.d.getStates()[item.id];
      if (st) {
        st.status = "error";
        st.watcherError = `文件监听异常：${err.message}`;
        this.d.onEmitChanged(item.id, "watcher_error");
      }
    });
    return handle;
  }
}
