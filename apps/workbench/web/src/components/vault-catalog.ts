import type { VaultFileMetaView, VaultTreeView } from "./VaultWorkspacePage.tsx";

export interface VaultCabinetView {
  id: string;
  folder: string;
  title: string;
  category: string;
  graphId?: string;
  summary?: string;
}

export interface CatalogFolder {
  path: string;
  name: string;
  cabinet?: VaultCabinetView;
  folders: CatalogFolder[];
  files: VaultFileMetaView[];
  count: number;
}

export function folderPaths(path: string) {
  const parts = path.split("/").filter(Boolean);
  return ["", ...parts.map((_, index) => parts.slice(0, index + 1).join("/"))];
}

/** Build the physical hierarchy once. Graph and category are views of the same cabinets. */
export function buildCatalog(tree: Pick<VaultTreeView, "folders" | "files" | "cabinets"> | null) {
  const paths = new Map<string, CatalogFolder>();
  function add(path: string) {
    let folder = paths.get(path);
    if (folder) return folder;
    const slash = path.lastIndexOf("/");
    folder = { path, name: path.slice(slash + 1), folders: [], files: [], count: 0 };
    paths.set(path, folder);
    if (path) add(path.slice(0, Math.max(slash, 0))).folders.push(folder);
    return folder;
  }
  const root = add("");
  tree?.folders.forEach(add);
  const cabinets = tree?.cabinets ?? [];
  for (const cabinet of cabinets) add(cabinet.folder).cabinet = cabinet;
  const unfiled: VaultFileMetaView[] = [];
  for (const file of tree?.files ?? []) {
    add(file.folder).files.push(file);
    let filed = false;
    for (const path of folderPaths(file.folder)) {
      const parent = paths.get(path)!;
      parent.count++;
      if (parent.cabinet) filed = true;
    }
    if (!filed) unfiled.push(file);
  }
  const compare = new Intl.Collator("zh-CN", { numeric: true }).compare;
  for (const folder of paths.values()) {
    folder.folders.sort((a, b) => compare(a.name, b.name));
  }
  const empty = cabinets.filter(c => !paths.get(c.folder)?.count);
  return { root, paths, cabinets, unfiled, empty };
}

export type Catalog = ReturnType<typeof buildCatalog>;

export function groupCabinets(cabinets: VaultCabinetView[], by: "category" | "graphId") {
  const groups = new Map<string, VaultCabinetView[]>();
  for (const cabinet of cabinets) {
    const group = cabinet[by] || "";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(cabinet);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b, "zh-CN"));
}

export function vaultReference(meta: Pick<VaultFileMetaView, "fileId" | "path" | "revision">, pin: boolean) {
  const ref = meta.fileId ? "fileId://" + meta.fileId : meta.path;
  return pin ? JSON.stringify({ source: "vault", ref, revision: meta.revision }) : ref;
}
