import type { KnowledgeLibraryPort, KnowledgeNodeConfig, VaultFileMeta, VaultPort } from "@calcite/contract";

function documentRef(file: VaultFileMeta): string {
  const ref = file.fileId ? `fileId://${file.fileId}` : file.path;
  return `${file.title} · ${file.path} (v${file.revision}) · ${ref}`;
}

/** 两个库内部独立打分，交替取各自靠前的结果。无问题时只给目录，不附正文。 */
export function lookupLibrary(
  config: KnowledgeNodeConfig,
  query: string,
  vault?: VaultPort,
  books?: KnowledgeLibraryPort,
): string {
  const limit = config.topK ?? 8;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("请在知识节点属性中填写正整数作为返回条数");
  if (!vault) throw new Error("知识仓库未连接，请检查引擎连接后重试");
  const tree = vault.listTree();
  const scoped = config.storeKind === "cabinet";
  const cabinet = scoped ? tree.cabinets?.find(c => c.id === config.cabinetId) : undefined;
  if (scoped && !cabinet?.folder) {
    throw new Error(config.cabinetId
      ? "绑定的文件柜已不可用，请刷新节点属性中的文件柜列表并重新选择"
      : "尚未绑定文件柜，请在节点属性中选择知识图书馆的文件柜");
  }
  const files = tree.files.filter(file => !cabinet ||
    file.folder === cabinet.folder || file.folder.startsWith(cabinet.folder + "/"));
  const label = cabinet ? `文件柜 · ${cabinet.title}（${cabinet.folder}）` : "知识库 · 全馆";
  const header = [label, cabinet?.summary].filter(Boolean).join("\n");
  const docs: string[] = [];
  const catalog: string[] = [];
  if (query) {
    const byPath = new Map(files.map(file => [file.path, file]));
    const matches = vault.search(query, { ...(cabinet ? { folder: cabinet.folder } : {}), limit });
    for (const hit of matches) {
      const file = byPath.get(hit.path);
      if (file) docs.push(`${documentRef(file)}\n  ${hit.snippet}`);
    }
  } else {
    docs.push(...files.slice(0, limit).map(documentRef));
  }
  if (!scoped) {
    if (!books) throw new Error("知识专著未连接，请检查引擎连接后重试");
    if (query) {
      for (const { bookId, bookTitle, item } of books.search(query, { limit })) {
        catalog.push(`${bookTitle} / ${item.title} · ${bookId} / ${item.key}\n  ${item.summary}`);
      }
    } else {
      for (const book of books.listCatalog().slice(0, limit)) {
        catalog.push(`专著 · ${book.title} · ${book.bookId}`);
      }
    }
  }
  const result: string[] = [];
  for (let i = 0; i < Math.max(docs.length, catalog.length) && result.length < limit; i++) {
    if (docs[i]) result.push(docs[i]!);
    if (catalog[i] && result.length < limit) result.push(catalog[i]!);
  }
  if (!result.length) return header + (query ? "\n未找到相关资料" : "\n暂无资料");
  return [header, ...result.map(line => "- " + line)].join("\n");
}
