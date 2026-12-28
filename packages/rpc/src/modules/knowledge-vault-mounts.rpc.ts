/**
 * @calcite/rpc v2 —— 资源挂载 / 协同表 / 全局知识图书馆 / 全局 Vault 域模块。
 */
import type {
  KnowledgeEntryKind,
  KnowledgeOutcomeInput,
  KnowledgeUpsertBookInput,
  KnowledgeUpsertEntryInput,
  VaultAppendInput,
  VaultCabinetInput,
  VaultFileFormat,
  VaultFileTier,
  VaultKvSetInput,
  VaultWriteInput,
} from "@calcite/contract";
import { RpcInvalidArgumentError, RpcNotConfiguredError } from "../protocol-v2.ts";
import { need } from "./schemas.ts";
import type { RpcDomainModule } from "./types.ts";

export const knowledgeVaultMountsRpcModule: RpcDomainModule = {
  domain: "knowledge_vault_mounts",
  methods: {
    // ── mounts & assets（W7-2）──
    "mounts.list": {
      schema: {},
      handler: (_p, deps) => need("mount", deps.mount).list(),
    },
    "mounts.add": {
      schema: {
        alias: { type: "string" },
        label: { type: "string", optional: true },
        path: { type: "string" },
        kind: { type: "string", optional: true },
        access: { type: "string", optional: true },
        include: { type: "array", optional: true },
        exclude: { type: "array", optional: true },
        vcsStrategy: { type: "string", optional: true },
      },
      handler: (p, deps) => need("mount", deps.mount).add(p),
    },
    "mounts.update": {
      schema: {
        alias: { type: "string" },
        label: { type: "string", optional: true },
        kind: { type: "string", optional: true },
        access: { type: "string", optional: true },
        include: { type: "array", optional: true },
        exclude: { type: "array", optional: true },
        enabled: { type: "boolean", optional: true },
        vcsStrategy: { type: "string", optional: true },
      },
      handler: (p, deps) => need("mount", deps.mount).update(p),
    },
    "mounts.remove": {
      schema: { alias: { type: "string" } },
      handler: (p, deps) => need("mount", deps.mount).remove(p.alias as string),
    },
    "mounts.tree": {
      schema: {
        alias: { type: "string" },
        subPath: { type: "string", optional: true },
        depth: { type: "number", optional: true },
        mediaOnly: { type: "boolean", optional: true },
      },
      handler: (p, deps) => need("mount", deps.mount).tree(p),
    },
    "mounts.read_text": {
      schema: {
        alias: { type: "string" },
        relativePath: { type: "string" },
        maxBytes: { type: "number", optional: true },
      },
      handler: (p, deps) => need("mount", deps.mount).readText(p),
    },
    "assets.import_local": {
      schema: {
        graphId: { type: "string" },
        sourcePath: { type: "string", optional: true },
        dataBase64: { type: "string", optional: true },
        name: { type: "string", optional: true },
        mimeType: { type: "string", optional: true },
        mountAlias: { type: "string", optional: true },
      },
      handler: (p, deps) => need("mount", deps.mount).importLocalAsset(p),
    },
    "mounts.mkdir": {
      schema: {
        alias: { type: "string" },
        relativePath: { type: "string" },
      },
      handler: (p, deps) => {
        const port = need("mount", deps.mount);
        if (!port.mkdir) throw new RpcNotConfiguredError("mounts.mkdir");
        return port.mkdir(p);
      },
    },
    "mounts.parse_office": {
      schema: {
        alias: { type: "string" },
        relativePath: { type: "string" },
      },
      handler: (p, deps) => {
        const port = need("mount", deps.mount);
        if (!port.parseOffice) throw new RpcNotConfiguredError("mounts.parse_office");
        return port.parseOffice(p);
      },
    },

    // ── collab_table ──
    "collab_table.list": {
      schema: {},
      handler: (_p, deps) => need("collabTable", deps.collabTable).list(),
    },
    "collab_table.get": {
      schema: { tableId: { type: "string" } },
      handler: (p, deps) => need("collabTable", deps.collabTable).get({ tableId: p.tableId as string }),
    },
    "collab_table.create": {
      schema: {
        name: { type: "string" },
        id: { type: "string", optional: true },
        description: { type: "string", optional: true },
        columns: { type: "array", optional: true },
        rows: { type: "array", optional: true },
      },
      handler: (p, deps) => need("collabTable", deps.collabTable).create(p),
    },
    "collab_table.upsert_row": {
      schema: {
        tableId: { type: "string" },
        rowId: { type: "string", optional: true },
        cells: { type: "object" },
        updatedBy: { type: "string", optional: true },
      },
      handler: (p, deps) => need("collabTable", deps.collabTable).upsertRow(p),
    },
    "collab_table.delete_row": {
      schema: { tableId: { type: "string" }, rowId: { type: "string" } },
      handler: (p, deps) =>
        need("collabTable", deps.collabTable).deleteRow({
          tableId: p.tableId as string,
          rowId: p.rowId as string,
        }),
    },
    "collab_table.add_column": {
      schema: {
        tableId: { type: "string" },
        name: { type: "string" },
        id: { type: "string", optional: true },
        type: { type: "string", optional: true },
        options: { type: "array", optional: true },
      },
      handler: (p, deps) => need("collabTable", deps.collabTable).addColumn(p),
    },
    "collab_table.delete": {
      schema: { tableId: { type: "string" } },
      handler: (p, deps) => need("collabTable", deps.collabTable).deleteTable({ tableId: p.tableId as string }),
    },
    "collab_table.import_text": {
      schema: {
        name: { type: "string" },
        format: { type: "string" },
        content: { type: "string" },
      },
      handler: (p, deps) =>
        need("collabTable", deps.collabTable).importText({
          name: p.name as string,
          format: p.format === "jsonl" ? "jsonl" : "csv",
          content: p.content as string,
        }),
    },
    "collab_table.export_text": {
      schema: { tableId: { type: "string" }, format: { type: "string" } },
      handler: (p, deps) =>
        need("collabTable", deps.collabTable).exportText({
          tableId: p.tableId as string,
          format: p.format === "jsonl" ? "jsonl" : "csv",
        }),
    },

    // ── knowledge ──
    "knowledge.catalog": {
      schema: {
        domain: { type: "string", optional: true },
        appProcess: { type: "string", optional: true },
        query: { type: "string", optional: true },
      },
      handler: (p, deps) => ({
        books: need("knowledge", deps.knowledge).listCatalog({
          ...(typeof p.domain === "string" ? { domain: p.domain } : {}),
          ...(typeof p.appProcess === "string" ? { appProcess: p.appProcess } : {}),
          ...(typeof p.query === "string" ? { query: p.query } : {}),
        }),
      }),
    },
    "knowledge.open_book": {
      schema: {
        bookId: { type: "string" },
        kind: { type: "string", optional: true },
        windowTitle: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        const toc = need("knowledge", deps.knowledge).openBook(String(p.bookId), {
          ...(typeof p.kind === "string" ? { kind: p.kind as KnowledgeEntryKind } : {}),
          ...(typeof p.windowTitle === "string" ? { windowTitle: p.windowTitle } : {}),
        });
        if (!toc) throw new RpcInvalidArgumentError(`知识书不存在：${String(p.bookId)}`);
        return toc;
      },
    },
    "knowledge.get_book": {
      schema: { bookId: { type: "string" } },
      handler: (p, deps) => {
        const book = need("knowledge", deps.knowledge).getFullBook(String(p.bookId));
        if (!book) throw new RpcInvalidArgumentError(`知识书不存在：${String(p.bookId)}`);
        return { book };
      },
    },
    "knowledge.search": {
      schema: {
        query: { type: "string" },
        bookId: { type: "string", optional: true },
        kind: { type: "string", optional: true },
        appProcess: { type: "string", optional: true },
        limit: { type: "number", optional: true },
      },
      handler: (p, deps) => ({
        hits: need("knowledge", deps.knowledge).search(String(p.query ?? ""), {
          ...(typeof p.bookId === "string" ? { bookId: p.bookId } : {}),
          ...(typeof p.kind === "string" ? { kind: p.kind as KnowledgeEntryKind } : {}),
          ...(typeof p.appProcess === "string" ? { appProcess: p.appProcess } : {}),
          ...(typeof p.limit === "number" ? { limit: p.limit } : {}),
        }),
      }),
    },
    "knowledge.read_entries": {
      schema: {
        bookId: { type: "string" },
        idsOrKeys: { type: "array" },
      },
      handler: (p, deps) => {
        const res = need("knowledge", deps.knowledge).readEntries(
          String(p.bookId),
          Array.isArray(p.idsOrKeys) ? p.idsOrKeys.map((x) => String(x)) : [],
        );
        if (!res) throw new RpcInvalidArgumentError(`知识书不存在：${String(p.bookId)}`);
        return res;
      },
    },
    "knowledge.upsert_book": {
      schema: {
        bookId: { type: "string", optional: true },
        title: { type: "string" },
        domain: { type: "string", optional: true },
        appProcess: { type: "string", optional: true },
        windowTitlePattern: { type: "string", optional: true },
        summary: { type: "string", optional: true },
        tags: { type: "array", optional: true },
      },
      handler: (p, deps) => ({
        book: need("knowledge", deps.knowledge).upsertBook(p as unknown as KnowledgeUpsertBookInput),
      }),
    },
    "knowledge.delete_book": {
      schema: { bookId: { type: "string" } },
      handler: (p, deps) => ({
        deleted: need("knowledge", deps.knowledge).deleteBook(String(p.bookId)),
      }),
    },
    "knowledge.upsert_entry": {
      schema: {
        bookId: { type: "string" },
        kind: { type: "string" },
        title: { type: "string" },
        id: { type: "string", optional: true },
        key: { type: "string", optional: true },
      },
      handler: (p, deps) =>
        need("knowledge", deps.knowledge).upsertEntry(p as unknown as KnowledgeUpsertEntryInput),
    },
    "knowledge.delete_entry": {
      schema: {
        bookId: { type: "string" },
        kind: { type: "string" },
        idOrKey: { type: "string" },
      },
      handler: (p, deps) => ({
        deleted: need("knowledge", deps.knowledge).deleteEntry(
          String(p.bookId),
          String(p.kind) as KnowledgeEntryKind,
          String(p.idOrKey),
        ),
      }),
    },
    "knowledge.record_outcome": {
      schema: {
        bookId: { type: "string" },
        kind: { type: "string" },
        idOrKey: { type: "string" },
        ok: { type: "boolean" },
        durationMs: { type: "number", optional: true },
      },
      handler: (p, deps) =>
        need("knowledge", deps.knowledge).recordOutcome(p as unknown as KnowledgeOutcomeInput),
    },

    // ── vault ──
    "vault.tree": {
      schema: {
        folder: { type: "string", optional: true },
        format: { type: "string", optional: true },
        tier: { type: "string", optional: true },
        tag: { type: "string", optional: true },
        query: { type: "string", optional: true },
      },
      handler: (p, deps) =>
        need("vault", deps.vault).listTree({
          ...(typeof p.folder === "string" ? { folder: p.folder } : {}),
          ...(typeof p.format === "string" ? { format: p.format as VaultFileFormat } : {}),
          ...(typeof p.tier === "string" ? { tier: p.tier as VaultFileTier } : {}),
          ...(typeof p.tag === "string" ? { tag: p.tag } : {}),
          ...(typeof p.query === "string" ? { query: p.query } : {}),
        }),
    },
    "vault.search": {
      schema: {
        query: { type: "string" },
        folder: { type: "string", optional: true },
        format: { type: "string", optional: true },
        tier: { type: "string", optional: true },
        tag: { type: "string", optional: true },
        limit: { type: "number", optional: true },
      },
      handler: (p, deps) => ({
        hits: need("vault", deps.vault).search(String(p.query ?? ""), {
          ...(typeof p.folder === "string" ? { folder: p.folder } : {}),
          ...(typeof p.format === "string" ? { format: p.format as VaultFileFormat } : {}),
          ...(typeof p.tier === "string" ? { tier: p.tier as VaultFileTier } : {}),
          ...(typeof p.tag === "string" ? { tag: p.tag } : {}),
          ...(typeof p.limit === "number" ? { limit: p.limit } : {}),
        }),
      }),
    },
    "vault.outline": {
      schema: { path: { type: "string" } },
      handler: (p, deps) => {
        const res = need("vault", deps.vault).outline(String(p.path));
        if (!res) throw new RpcInvalidArgumentError(`仓库文件不存在：${String(p.path)}`);
        return res;
      },
    },
    "vault.read": {
      schema: {
        path: { type: "string" },
        revision: { type: "number", optional: true },
        section: { type: "string", optional: true },
        startLine: { type: "number", optional: true },
        endLine: { type: "number", optional: true },
        keys: { type: "array", optional: true },
        recordHit: { type: "boolean", optional: true },
      },
      handler: (p, deps) => {
        const res = need("vault", deps.vault).read(String(p.path), {
          ...(typeof p.revision === "number" ? { revision: p.revision } : {}),
          ...(typeof p.section === "string" ? { section: p.section } : {}),
          ...(typeof p.startLine === "number" ? { startLine: p.startLine } : {}),
          ...(typeof p.endLine === "number" ? { endLine: p.endLine } : {}),
          ...(Array.isArray(p.keys) ? { keys: p.keys.map((k) => String(k)) } : {}),
          ...(typeof p.recordHit === "boolean" ? { recordHit: p.recordHit } : {}),
        });
        if (!res) throw new RpcInvalidArgumentError(`仓库文件不存在：${String(p.path)}`);
        return res;
      },
    },
    "vault.write": {
      schema: {
        path: { type: "string" },
        content: { type: "string" },
        format: { type: "string", optional: true },
        tier: { type: "string", optional: true },
        updatedBy: { type: "string", optional: true },
        summary: { type: "string", optional: true },
      },
      handler: (p, deps) => need("vault", deps.vault).write(p as unknown as VaultWriteInput),
    },
    "vault.set_tier": {
      schema: {
        path: { type: "string" },
        tier: { type: "string" },
        updatedBy: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        const res = need("vault", deps.vault).setTier(
          String(p.path),
          String(p.tier) as VaultFileTier,
          typeof p.updatedBy === "string" ? p.updatedBy : undefined,
        );
        if (!res) throw new RpcInvalidArgumentError(`仓库文件不存在：${String(p.path)}`);
        return res;
      },
    },
    "vault.append": {
      schema: {
        path: { type: "string" },
        text: { type: "string", optional: true },
        csvRow: { type: "array", optional: true },
        section: { type: "string", optional: true },
        updatedBy: { type: "string", optional: true },
      },
      handler: (p, deps) => need("vault", deps.vault).append(p as unknown as VaultAppendInput),
    },
    "vault.kv_set": {
      schema: {
        path: { type: "string" },
        entries: { type: "object" },
        description: { type: "string", optional: true },
        updatedBy: { type: "string", optional: true },
      },
      handler: (p, deps) => need("vault", deps.vault).kvSet(p as unknown as VaultKvSetInput),
    },
    "vault.mkdir": {
      schema: {
        folder: { type: "string" },
        template: { type: "string", optional: true },
        cabinet: {
          type: "object",
          optional: true,
          fields: {
            title: { type: "string" },
            category: { type: "string" },
            graphId: { type: "string", optional: true },
            summary: { type: "string", optional: true },
          },
        },
      },
      handler: (p, deps) => {
        const template = p.template;
        if (template !== undefined && template !== "headquarters" && template !== "jurisdiction") {
          throw new Error("请选择总指挥部或辖区档案模板");
        }
        if (template && !p.cabinet) throw new Error("档案模板需要文件柜名称和类别");
        return need("vault", deps.vault).mkdir(String(p.folder), p.cabinet as VaultCabinetInput | undefined, template);
      },
    },
    "vault.move": {
      schema: {
        fromPath: { type: "string" },
        toPath: { type: "string" },
        updatedBy: { type: "string", optional: true },
      },
      handler: (p, deps) =>
        need("vault", deps.vault).move(
          String(p.fromPath),
          String(p.toPath),
          typeof p.updatedBy === "string" ? p.updatedBy : undefined,
        ),
    },
    "vault.delete": {
      schema: { path: { type: "string" } },
      handler: (p, deps) => ({
        deleted: need("vault", deps.vault).delete(String(p.path)),
      }),
    },
    "vault.history": {
      schema: { path: { type: "string" } },
      handler: (p, deps) => ({
        revisions: need("vault", deps.vault).history(String(p.path)),
      }),
    },
    "vault.rollback": {
      schema: {
        path: { type: "string" },
        revision: { type: "number" },
        updatedBy: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        const res = need("vault", deps.vault).rollback(
          String(p.path),
          Number(p.revision),
          typeof p.updatedBy === "string" ? p.updatedBy : undefined,
        );
        if (!res) throw new RpcInvalidArgumentError(`未找到历史版本：${String(p.path)} @ rev ${String(p.revision)}`);
        return res;
      },
    },
    "vault.stats": {
      schema: { limit: { type: "number", optional: true } },
      handler: (p, deps) =>
        need("vault", deps.vault).stats(typeof p.limit === "number" ? p.limit : undefined),
    },
    "vault.project_files": {
      schema: {},
      handler: (_p, deps) => ({
        files: deps.vaultProjectBridge ? deps.vaultProjectBridge.listProjectFiles() : [],
      }),
    },
    "vault.project_read": {
      schema: { relPath: { type: "string" } },
      handler: (p, deps) => {
        if (!deps.vaultProjectBridge) throw new RpcInvalidArgumentError("项目记忆桥接未就绪");
        return deps.vaultProjectBridge.readProjectFile(String(p.relPath));
      },
    },
    "vault.project_write": {
      schema: { relPath: { type: "string" }, content: { type: "string" } },
      handler: (p, deps) => {
        if (!deps.vaultProjectBridge) throw new RpcInvalidArgumentError("项目记忆桥接未就绪");
        return deps.vaultProjectBridge.writeProjectFile(String(p.relPath), String(p.content ?? ""));
      },
    },
    "vault.promote_to_global": {
      schema: {
        sourcePath: { type: "string" },
        targetPath: { type: "string", optional: true },
        updatedBy: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        if (!deps.vaultProjectBridge) throw new RpcInvalidArgumentError("项目记忆桥接未就绪");
        return deps.vaultProjectBridge.promoteToGlobal({
          sourcePath: String(p.sourcePath),
          ...(typeof p.targetPath === "string" ? { targetPath: p.targetPath } : {}),
          ...(typeof p.updatedBy === "string" ? { updatedBy: p.updatedBy } : {}),
        });
      },
    },
    "vault.promote_table_to_global": {
      schema: {
        tableId: { type: "string" },
        targetPath: { type: "string", optional: true },
        updatedBy: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        if (!deps.vaultProjectBridge?.promoteTableToGlobal) {
          throw new RpcInvalidArgumentError("协同表提升通道未就绪");
        }
        return deps.vaultProjectBridge.promoteTableToGlobal({
          tableId: String(p.tableId),
          ...(typeof p.targetPath === "string" ? { targetPath: p.targetPath } : {}),
          ...(typeof p.updatedBy === "string" ? { updatedBy: p.updatedBy } : {}),
        });
      },
    },
  },
};
