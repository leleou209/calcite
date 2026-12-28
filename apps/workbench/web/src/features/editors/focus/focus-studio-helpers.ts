/**
 * 节点聚焦工作室纯函数与默认常量（迁自 NodeFocusStudio.tsx，U10 内部拆分）。
 */
import type { ModelCatalogItem, NodeConfig } from "../../../types.ts";
import { formatDurationMs } from "../../../components/wave3-ui-logic.ts";

export const BASE_CONFIG: Partial<NodeConfig> = {
  persona: "",
  toolMode: "readwrite",
  tools: [],
  references: [],
  outputContract: { mode: "text" },
  joinPolicy: "AND",
  retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
  blackboardReads: [],
  blackboardWrites: [],
  workspaceIsolation: "shared",
  snapshotBeforeRun: false,
};

export const TEST_FRAMEWORK_OPTIONS = [
  { value: "", label: "自动识别" },
  { value: "pytest", label: "Pytest (Python)" },
  { value: "vitest", label: "Vitest" },
  { value: "jest", label: "Jest" },
  { value: "npm_test", label: "npm test" },
  { value: "go_test", label: "Go 测试" },
  { value: "cargo_test", label: "Cargo 测试" },
  { value: "make_test", label: "Make 测试" },
];

export type FocusRightTab = "stream" | "slots" | "diff" | "round";
export type FocusMobileTab = "inputs" | "config" | "output";

export interface FocusGuardState {
  intent: "close" | "navigate";
  pendingUid?: string;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function signedDuration(deltaMs: number): string {
  const sign = deltaMs > 0 ? "+" : deltaMs < 0 ? "−" : "±";
  return `${sign}${formatDurationMs(Math.abs(deltaMs))}`;
}

export function signedUsd(deltaUsd: number): string {
  const sign = deltaUsd > 0 ? "+" : deltaUsd < 0 ? "−" : "±";
  return `${sign}$${Math.abs(deltaUsd).toFixed(4)}`;
}

export function conditionMark(value: boolean | "unverifiable" | undefined): string {
  if (value === true) return "已满足";
  if (value === "unverifiable") return "待核验";
  if (value === false) return "未满足";
  return "—";
}

export function writePath(record: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  const parts = path.split(".");
  const root: Record<string, unknown> = { ...record };
  let cursor = root;
  for (let i = 0; i < parts.length; i += 1) {
    const key = parts[i]!;
    if (i === parts.length - 1) {
      cursor[key] = value;
    } else {
      cursor[key] = { ...asRecord(cursor[key]) };
      cursor = cursor[key] as Record<string, unknown>;
    }
  }
  return root;
}

export function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

export function stringifyValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function findProviderOf(models: readonly ModelCatalogItem[], modelId: string): string | undefined {
  return models.find((model) => model.id === modelId)?.providerId;
}
