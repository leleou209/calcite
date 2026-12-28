/**
 * @calcite/workbench —— 应用控制专员四步建档向导辅助类型与纯函数。
 */
export type WizardStep = 1 | 2 | 3 | 4;

export function deriveAppId(name: string, processName?: string): string {
  const raw = (processName || name || "").trim().toLowerCase();
  const cleaned = raw
    .replace(/\.exe$/i, "")
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  return cleaned || `app-${Date.now().toString(36)}`;
}

export function parseOnboardingList(raw: string): string[] {
  return raw
    .split(/[\n,，、]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}
