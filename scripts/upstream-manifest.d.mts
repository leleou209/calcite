export type UpstreamTier = "heavy-active" | "feature-driven" | "stable-frozen";

export interface UpstreamTierMeta {
  rank: number;
  labelZh: string;
  labelEn: string;
  cadence: string;
  policy: string;
}

export interface UpstreamEntry {
  id: string;
  tier: UpstreamTier;
  source: "npm" | "binary" | "protocol";
  npmPackage?: string;
  coversPackages?: string[];
  area: string;
  why: string;
  couplingPoints: string[];
  upgradeNotes?: string;
}

export interface WorkspaceDepRecord {
  name: string;
  specs: Set<string>;
  resolvedSpecs: Set<string>;
  files: Set<string>;
}

export const TIER_META: Record<UpstreamTier, UpstreamTierMeta>;
export const UPSTREAM_REGISTRY: readonly UpstreamEntry[];

export function findUpstreamEntryForPackage(pkgName: string): UpstreamEntry | undefined;
export function readCatalogVersions(repoRoot: string): Record<string, string>;
export function collectWorkspaceDependencies(repoRoot: string): {
  catalog: Record<string, string>;
  dependencies: Map<string, WorkspaceDepRecord>;
};
export function resolveRepoRoot(): string;
