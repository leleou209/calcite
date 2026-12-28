/**
 * Ultra-lightweight Workbench Context Bus & Extra App Flag Reader (zero runtime imports from
 * `@calcite/contract` so the eager entry bundle stays strictly `< 1,100 KiB` while `BUILTIN_CALCITE_APPS`
 * remains code-split inside lazy App Center / Dockview chunks).
 */
import type { ActiveContextSnapshot } from "../../../../../packages/contract/src/workbench-kernel.ts";

export type ActiveContextPatch = Partial<Omit<ActiveContextSnapshot, "updatedAt">>;
export type ActiveContextListener = (snapshot: ActiveContextSnapshot | null) => void;

export const APP_CENTER_ENABLED_STORAGE_KEY = "calcite.appCenter.enabled.v1";
export const APP_CENTER_CHANGED_EVENT = "calcite:app-center-changed";

class WorkbenchContextBus {
  private snapshot: ActiveContextSnapshot | null = null;
  private readonly listeners = new Set<ActiveContextListener>();

  publish(patch: ActiveContextPatch): ActiveContextSnapshot {
    const prev = this.snapshot;
    const isPatchIdentity = patch.filePath !== undefined || patch.uri !== undefined;
    if (!prev && !isPatchIdentity) {
      return { ...patch, updatedAt: Date.now() };
    }
    const fileChanged =
      prev !== null &&
      ((patch.filePath !== undefined && prev.filePath !== patch.filePath) ||
        (patch.uri !== undefined && prev.uri !== patch.uri));
    const base: ActiveContextSnapshot =
      fileChanged || !prev ? { updatedAt: 0 } : prev;
    const next: ActiveContextSnapshot = { ...base, ...patch, updatedAt: Date.now() };
    this.snapshot = next;
    for (const cb of this.listeners) {
      try {
        cb(next);
      } catch (err) {
        console.debug("[WorkbenchContextBus] listener error:", err);
      }
    }
    return next;
  }

  get(): ActiveContextSnapshot | null {
    return this.snapshot;
  }

  clear(): void {
    if (this.snapshot === null) return;
    this.snapshot = null;
    for (const cb of this.listeners) {
      try {
        cb(null);
      } catch (err) {
        console.debug("[WorkbenchContextBus] listener error:", err);
      }
    }
  }

  subscribe(cb: ActiveContextListener): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }
}

export const workbenchContextBus = new WorkbenchContextBus();
