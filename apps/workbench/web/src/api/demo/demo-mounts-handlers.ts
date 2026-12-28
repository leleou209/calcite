/**
 * DemoDaemon domain handlers — demo-mounts-handlers.
 */
import type {
  MediaAttachment,
  MountAccess,
  MountEntry,
  MountKind,
  MountListResult,
  MountTreeEntry,
  MountTreeResult,
  ParsedOfficeDocResult,
} from "../../types.ts";

import {
  DEMO_MOUNT_FILES,
  DEMO_WORKSPACE_FILES,
  DemoRpcError,
  assertDemoBrowseAlias,
  assertDemoMountAlias,
  assertSafeDemoMountPath,
  clone,
  detectDemoOfficeKind,
  inferMountKind,
  joinDemoPath,
  mountBasename,
  mountMediaKind,
  mountMimeOf,
  normalizeDemoPath,
  now,
  parseDemoCsvText,
  type DemoMountNode,
} from "./demo-constants.ts";

import { node } from "./demo-seed-graphs.ts";

import type { DemoDaemonState } from "./demo-state.ts";

import { dryRunScript } from "./demo-tools-models-handlers.ts";

export function seedMounts(d: DemoDaemonState): void {
    const entries: MountEntry[] = [
      {
        alias: "sample-media",
        label: "示例素材库",
        path: "demo://mounts/sample-media",
        kind: "media",
        access: "readonly",
        enabled: true,
        addedAt: now - 86_400_000,
        exists: true,
        isGitRepo: false,
      },
      {
        alias: "external-repo",
        label: "外部代码仓库",
        path: "demo://mounts/external-repo",
        kind: "repo",
        access: "readwrite",
        vcsStrategy: "worktree",
        enabled: true,
        addedAt: now - 43_200_000,
        exists: true,
        isGitRepo: true,
      },
    ];
    for (const entry of entries) {
      d.mounts.set(entry.alias, entry);
      d.mountVirtualFiles.set(entry.alias, { ...(DEMO_MOUNT_FILES[entry.alias] ?? {}) });
    }
    d.mountVirtualFiles.set("workspace", { ...DEMO_WORKSPACE_FILES });
  }

  /** W5-4：首个助手会话预置一段排障对话，打开抽屉即可看到多轮上下文。 */

export function listMounts(d: DemoDaemonState): MountListResult {
    return {
      workspaceDir: "demo://workspace",
      mounts: [...d.mounts.values()].map((entry) => clone(entry)),
    };
  }

export function requireMount(d: DemoDaemonState, aliasRaw: unknown): MountEntry {
    const alias = assertDemoMountAlias(String(aliasRaw ?? ""));
    const entry = d.mounts.get(alias);
    if (!entry) throw new DemoRpcError(-32004, `挂载不存在：@${alias}`, 404, "MOUNT_NOT_FOUND");
    return entry;
  }

export function requireBrowseMount(d: DemoDaemonState, aliasRaw: unknown): MountEntry {
    const alias = assertDemoBrowseAlias(String(aliasRaw ?? ""));
    if (alias === "workspace") {
      return {
        alias: "workspace",
        label: "主工作区",
        path: "demo://workspace",
        kind: "folder",
        access: "readwrite",
        enabled: true,
        addedAt: 0,
        exists: true,
        isGitRepo: true,
      };
    }
    const entry = d.mounts.get(alias);
    if (!entry) throw new DemoRpcError(-32004, `挂载不存在：@${alias}`, 404, "MOUNT_NOT_FOUND");
    return entry;
  }

export function defaultVirtualFilesFor(d: DemoDaemonState, alias: string, kind: MountKind): Record<string, DemoMountNode> {
    const seed: Record<string, DemoMountNode> = {
      "README.md": { kind: "file", mimeType: "text/markdown", sizeBytes: 512, content: `# @${alias}\n\n这是 Demo 新建挂载的虚拟说明文件，真实环境会读取你选择的本机目录。\n` },
    };
    if (kind === "media") {
      seed.images = { kind: "dir" };
      seed["images/sample.png"] = { kind: "file", mimeType: "image/png", sizeBytes: 24_576 };
      seed.videos = { kind: "dir" };
      seed["videos/sample.mp4"] = { kind: "file", mimeType: "video/mp4", sizeBytes: 1_048_576 };
    } else if (kind === "repo") {
      seed.src = { kind: "dir" };
      seed["src/index.ts"] = { kind: "file", mimeType: "text/typescript", sizeBytes: 128, content: "export const ready = true;\n" };
      seed.tests = { kind: "dir" };
      seed["tests/index.test.ts"] = { kind: "file", mimeType: "text/typescript", sizeBytes: 96, content: "import test from \"node:test\";\n" };
    } else if (kind === "docs") {
      seed.docs = { kind: "dir" };
      seed["docs/guide.md"] = { kind: "file", mimeType: "text/markdown", sizeBytes: 384, content: "# 文档库\n\n这里可以放需求、接口说明与设计稿。\n" };
    } else {
      seed.notes = { kind: "dir" };
      seed["notes/todo.txt"] = { kind: "file", mimeType: "text/plain", sizeBytes: 64, content: "1. 拖拽文件到画布\n2. 生成素材节点\n" };
    }
    return seed;
  }

export function addMount(d: DemoDaemonState, p: Record<string, unknown>): MountEntry {
    const alias = assertDemoMountAlias(String(p.alias ?? ""));
    if (d.mounts.has(alias)) {
      throw new DemoRpcError(-32009, `挂载别名已存在：@${alias}`, 409, "MOUNT_ALIAS_CONFLICT");
    }
    const rawPath = typeof p.path === "string" ? p.path.trim() : "";
    if (!rawPath) throw new DemoRpcError(-32602, "挂载目录路径不能为空", 400, "INVALID_PARAMS");
    if (/[\r\n\u0000-\u001f]/.test(rawPath)) throw new DemoRpcError(-32602, "挂载路径不得包含换行或控制字符", 400, "INVALID_PARAMS");
    const kindInput = typeof p.kind === "string" ? p.kind : "";
    const kind: MountKind = (["repo", "media", "docs", "folder"] as const).includes(kindInput as MountKind)
      ? (kindInput as MountKind)
      : inferMountKind(rawPath);
    const access: MountAccess = p.access === "readwrite" ? "readwrite" : "readonly";
    const label = typeof p.label === "string" && p.label.trim()
      ? p.label.trim()
      : mountBasename(rawPath.replace(/[\\/]+$/, "")) || alias;
    const include = Array.isArray(p.include) ? p.include.filter((item): item is string => typeof item === "string") : undefined;
    const exclude = Array.isArray(p.exclude) ? p.exclude.filter((item): item is string => typeof item === "string") : undefined;
    const vcsStrategy = p.vcsStrategy === "copy-fallback" || p.vcsStrategy === "direct"
      ? p.vcsStrategy
      : p.vcsStrategy === "worktree" || (access === "readwrite" && kind === "repo") ? "worktree" : undefined;
    const entry: MountEntry = {
      alias,
      label,
      path: normalizeDemoPath(rawPath),
      kind,
      access,
      ...(include ? { include } : {}),
      ...(exclude ? { exclude } : {}),
      ...(vcsStrategy ? { vcsStrategy } : {}),
      enabled: true,
      addedAt: Date.now() + d.mountAddedSeq++,
      exists: true,
      isGitRepo: kind === "repo" || /\.git(\/|$)/i.test(rawPath),
    };
    d.mounts.set(alias, entry);
    d.mountVirtualFiles.set(alias, defaultVirtualFilesFor(d, alias, kind));
    return clone(entry);
  }

export function updateMount(d: DemoDaemonState, p: Record<string, unknown>): MountEntry {
    const existing = requireMount(d, p.alias);
    const next: MountEntry = clone(existing);
    if (p.label !== undefined) {
      if (typeof p.label !== "string" || !p.label.trim()) throw new DemoRpcError(-32602, "label 必须是非空字符串", 400, "INVALID_PARAMS");
      next.label = p.label.trim();
    }
    if (p.kind !== undefined) {
      if (!(["repo", "media", "docs", "folder"] as const).includes(p.kind as MountKind)) {
        throw new DemoRpcError(-32602, `非法挂载类型：${String(p.kind)}`, 400, "INVALID_PARAMS");
      }
      next.kind = p.kind as MountKind;
    }
    if (p.access !== undefined) {
      if (p.access !== "readonly" && p.access !== "readwrite") {
        throw new DemoRpcError(-32602, `非法挂载权限：${String(p.access)}`, 400, "INVALID_PARAMS");
      }
      next.access = p.access;
    }
    if (p.include !== undefined) {
      if (!Array.isArray(p.include)) throw new DemoRpcError(-32602, "include 必须是字符串数组", 400, "INVALID_PARAMS");
      next.include = p.include.filter((item): item is string => typeof item === "string");
    }
    if (p.exclude !== undefined) {
      if (!Array.isArray(p.exclude)) throw new DemoRpcError(-32602, "exclude 必须是字符串数组", 400, "INVALID_PARAMS");
      next.exclude = p.exclude.filter((item): item is string => typeof item === "string");
    }
    if (p.enabled !== undefined) next.enabled = p.enabled === true;
    if (p.vcsStrategy !== undefined) {
      if (!["worktree", "copy-fallback", "direct"].includes(String(p.vcsStrategy))) {
        throw new DemoRpcError(-32602, `非法 VCS 策略：${String(p.vcsStrategy)}`, 400, "INVALID_PARAMS");
      }
      next.vcsStrategy = p.vcsStrategy as MountEntry["vcsStrategy"];
    }
    if (p.access === "readwrite" && next.kind === "repo" && !next.vcsStrategy) next.vcsStrategy = "worktree";
    d.mounts.set(next.alias, next);
    return clone(next);
  }

export function removeMount(d: DemoDaemonState, p: Record<string, unknown>): { ok: true; alias: string } {
    const existing = requireMount(d, p.alias);
    d.mounts.delete(existing.alias);
    d.mountVirtualFiles.delete(existing.alias);
    // 只移除登记，绝不触碰任何真实磁盘文件。
    return { ok: true, alias: existing.alias };
  }

export function mountTree(d: DemoDaemonState, p: Record<string, unknown>): MountTreeResult {
    const entry = requireBrowseMount(d, p.alias);
    const files = d.mountVirtualFiles.get(entry.alias) ?? {};
    const rawSub = typeof p.subPath === "string" ? p.subPath : "";
    const subPath = assertSafeDemoMountPath(rawSub === "." ? "" : rawSub);
    if (subPath) {
      const node = files[subPath];
      if (!node || node.kind !== "dir") {
        throw new DemoRpcError(-32022, `挂载目录不存在：@${entry.alias}/${subPath}`, 422, "MOUNT_DIR_NOT_FOUND");
      }
    }
    const requestedDepth = typeof p.depth === "number" && Number.isFinite(p.depth) ? Math.min(4, Math.max(1, Math.floor(p.depth))) : 1;
    const mediaOnly = p.mediaOnly === true;
    // 媒体网格只需素材文件：Demo 在 mediaOnly 时自动展开到 3 层，UI 无需逐目录递归请求。
    const depth = mediaOnly ? Math.max(requestedDepth, 3) : requestedDepth;
    const prefix = subPath ? `${subPath}/` : "";
    const entries: MountTreeEntry[] = [];
    for (const [relativePath, node] of Object.entries(files)) {
      if (!relativePath.startsWith(prefix)) continue;
      const rest = relativePath.slice(prefix.length);
      if (!rest) continue;
      const segments = rest.split("/");
      if (segments.length > depth) continue;
      const name = segments[segments.length - 1]!;
      const mimeType = node.kind === "file" ? node.mimeType ?? mountMimeOf(name) : undefined;
      const mediaKind = node.kind === "file" && mimeType ? mountMediaKind(mimeType) : undefined;
      if (mediaOnly && node.kind === "file" && mediaKind !== "image" && mediaKind !== "video" && mediaKind !== "audio") continue;
      entries.push({
        name,
        relativePath,
        uri: `mount://${entry.alias}/${relativePath}`,
        kind: node.kind,
        ...(mediaKind ? { mediaKind } : {}),
        ...(mimeType ? { mimeType } : {}),
        ...(node.sizeBytes !== undefined ? { sizeBytes: node.sizeBytes } : {}),
        mtimeMs: now - 3_600_000,
      });
      if (entries.length >= 500) break;
    }
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-Hans-CN");
    });
    return { alias: entry.alias, subPath, entries };
  }

export function readMountText(d: DemoDaemonState, p: Record<string, unknown>): { uri: string; content: string; truncated: boolean; sizeBytes: number } {
    const entry = requireBrowseMount(d, p.alias);
    const rawPath = typeof p.relativePath === "string" ? p.relativePath : "";
    if (!rawPath.trim()) throw new DemoRpcError(-32602, "relativePath 不能为空", 400, "INVALID_PARAMS");
    const relativePath = assertSafeDemoMountPath(rawPath);
    const node = (d.mountVirtualFiles.get(entry.alias) ?? {})[relativePath];
    if (!node) throw new DemoRpcError(-32004, `挂载文件不存在：@${entry.alias}/${relativePath}`, 404, "MOUNT_FILE_NOT_FOUND");
    if (node.kind !== "file") throw new DemoRpcError(-32022, "目标是目录，不能按文本读取", 422, "MOUNT_NOT_TEXT");
    const mimeType = node.mimeType ?? mountMimeOf(relativePath);
    const mediaKind = mountMediaKind(mimeType);
    if (mediaKind !== "text") throw new DemoRpcError(-32022, `非文本文件：${relativePath}（${mimeType}）`, 422, "MOUNT_NOT_TEXT");
    const full = node.content ?? "";
    const sizeBytes = node.sizeBytes ?? new TextEncoder().encode(full).byteLength;
    const maxBytes = typeof p.maxBytes === "number" && Number.isFinite(p.maxBytes) && p.maxBytes > 0
      ? Math.floor(p.maxBytes)
      : 256 * 1024;
    const truncated = new TextEncoder().encode(full).byteLength > maxBytes;
    return {
      uri: `mount://${entry.alias}/${relativePath}`,
      content: truncated ? full.slice(0, maxBytes) : full,
      truncated,
      sizeBytes,
    };
  }

  /** W22-7：在虚拟挂载（含 @workspace）中新建文件夹。 */

export function mkdirMount(d: DemoDaemonState, p: Record<string, unknown>): { ok: true; uri: string; relativePath: string; path: string; created: boolean } {
    const entry = requireBrowseMount(d, p.alias);
    if (!entry.enabled) {
      throw new DemoRpcError(-32003, `挂载已禁用：@${entry.alias}`, 403, "FORBIDDEN");
    }
    if (entry.alias !== "workspace" && entry.access !== "readwrite") {
      throw new DemoRpcError(-32003, `挂载 @${entry.alias} 为只读（RO），禁止新建文件夹`, 403, "FORBIDDEN");
    }
    const rawRel = typeof p.relativePath === "string" ? p.relativePath.trim() : "";
    if (!rawRel) throw new DemoRpcError(-32602, "relativePath 必须是非空相对路径", 400, "INVALID_PARAMS");
    const normRel = assertSafeDemoMountPath(rawRel).replace(/^\/+|\/+$/g, "");
    if (!normRel) throw new DemoRpcError(-32602, "relativePath 必须是非空相对路径", 400, "INVALID_PARAMS");
    const firstSeg = normRel.split("/")[0] ?? "";
    if (firstSeg === ".calcite" || firstSeg === ".git") {
      throw new DemoRpcError(-32003, `禁止在系统保留目录内新建文件夹：${firstSeg}`, 403, "FORBIDDEN");
    }

    const files = d.mountVirtualFiles.get(entry.alias) ?? {};
    d.mountVirtualFiles.set(entry.alias, files);

    const existing = files[normRel];
    if (existing && existing.kind === "file") {
      throw new DemoRpcError(-32003, `目标路径已存在同名文件：${normRel}`, 403, "FORBIDDEN");
    }
    const created = !existing;
    const segments = normRel.split("/").filter(Boolean);
    let prefix = "";
    for (const seg of segments) {
      prefix = prefix ? `${prefix}/${seg}` : seg;
      const cur = files[prefix];
      if (cur && cur.kind === "file") {
        throw new DemoRpcError(-32003, `祖先路径是文件而非目录：${prefix}`, 403, "FORBIDDEN");
      }
      if (!cur) files[prefix] = { kind: "dir" };
    }
    return {
      ok: true,
      uri: `mount://${entry.alias}/${normRel}`,
      relativePath: normRel,
      path: normRel,
      created,
    };
  }

  /** W22-7：解析办公文档（PDF / Word / PPT / Excel / CSV）返回结构化预览。 */

export function parseOfficeMount(d: DemoDaemonState, p: Record<string, unknown>): ParsedOfficeDocResult {
    const entry = requireBrowseMount(d, p.alias);
    if (!entry.enabled) {
      throw new DemoRpcError(-32003, `挂载已禁用：@${entry.alias}`, 403, "FORBIDDEN");
    }
    const rawRel = typeof p.relativePath === "string" ? p.relativePath.trim() : "";
    if (!rawRel) throw new DemoRpcError(-32602, "relativePath 必须是非空相对路径", 400, "INVALID_PARAMS");
    const relativePath = assertSafeDemoMountPath(rawRel);
    const kind = detectDemoOfficeKind(relativePath);
    if (!kind) {
      throw new DemoRpcError(-32022, `不支持的办公文档格式：${relativePath}`, 422, "UNPROCESSABLE_ENTITY");
    }
    const node = (d.mountVirtualFiles.get(entry.alias) ?? {})[relativePath];
    if (node && node.kind === "dir") {
      throw new DemoRpcError(-32022, `目标是目录而非文档：${relativePath}`, 422, "UNPROCESSABLE_ENTITY");
    }

    const title = mountBasename(relativePath);
    const uri = `mount://${entry.alias}/${relativePath}`;
    const absPath = joinDemoPath(entry.path, relativePath);

    if (kind === "csv" || kind === "xlsx") {
      const delimiter = relativePath.toLowerCase().endsWith(".tsv") ? "\t" : ",";
      const parsed =
        node?.content !== undefined
          ? parseDemoCsvText(node.content, delimiter)
          : {
              headers: ["模块", "状态", "耗时(ms)", "通过率"],
              rows: [
                ["规划节点", "已完成", "2100", "100%"],
                ["工程节点", "已完成", "5400", "87%"],
                ["质检节点", "已完成", "1900", "93%"],
              ],
            };
      const sheetName = kind === "xlsx" ? "Sheet1" : title;
      const mdLines = [
        `# ${title}`,
        "",
        `| ${parsed.headers.join(" | ")} |`,
        `| ${parsed.headers.map(() => "---").join(" | ")} |`,
        ...parsed.rows.map((row) => `| ${row.join(" | ")} |`),
      ];
      const markdown = mdLines.join("\n");
      const sizeBytes = node?.sizeBytes ?? new TextEncoder().encode(markdown).byteLength;
      return {
        kind,
        title,
        markdown,
        uri,
        absPath,
        sheets: [{ name: sheetName, headers: parsed.headers, rows: parsed.rows }],
        meta: {
          sizeBytes,
          sheetCount: 1,
          rowCount: parsed.rows.length,
          wordCount: markdown.replace(/\s+/g, " ").trim().length,
        },
      };
    }

    const pages: NonNullable<ParsedOfficeDocResult["pages"]> =
      kind === "pptx"
        ? [
            {
              index: 1,
              title: `${title} · 概览`,
              text: "核心目标：在 Demo 环境下模拟办公文档结构化提取，支撑工作台在线预览与 AI 上下文引用。",
              notes: "演讲者备注：可一键导出为 Markdown 供下游节点消费。",
            },
            {
              index: 2,
              title: "执行里程碑",
              text: "1. 需求澄清与拆解\n2. 编码与自动化验证\n3. 质检复核与交付产物",
              notes: "演讲者备注：强调自动化验证闭环。",
            },
          ]
        : [
            {
              index: 1,
              title: `${title} · 第 1 页`,
              text: `这是 ${title}（${kind.toUpperCase()}）的 Demo 结构化解析预览文本。\n\n- 来源：${uri}\n- 适用场景：工作台预览、提取 Markdown 与下游节点引用。`,
            },
          ];
    const markdown = [
      `# ${title}`,
      "",
      ...pages.flatMap((pg) => [
        `## ${pg.title ?? `第 ${pg.index} 页`}`,
        "",
        pg.text,
        ...(pg.notes ? ["", `> 备注：${pg.notes}`] : []),
        "",
      ]),
    ].join("\n").trim();
    const sizeBytes = node?.sizeBytes ?? new TextEncoder().encode(markdown).byteLength;
    return {
      kind,
      title,
      markdown,
      uri,
      absPath,
      pages,
      meta: {
        sizeBytes,
        pageCount: pages.length,
        wordCount: markdown.replace(/\s+/g, " ").trim().length,
      },
    };
  }

  /** W22-7：工具与 MCP 仓库 + 脚本试跑（与 ToolsMcpRegistry / dryRunScript 契约严格对齐）。 */

export function importLocalAsset(d: DemoDaemonState, p: Record<string, unknown>): MediaAttachment {
    const graphId = typeof p.graphId === "string" ? p.graphId : "";
    if (!graphId || !d.graphs.has(graphId)) {
      throw new DemoRpcError(-32004, `图不存在：${graphId}`, 404, "GRAPH_NOT_FOUND");
    }
    const rawSource = typeof p.sourcePath === "string" ? p.sourcePath.trim() : "";
    if (!rawSource) throw new DemoRpcError(-32602, "sourcePath 不能为空", 400, "INVALID_PARAMS");
    if (/[\r\n\u0000-\u001f]/.test(rawSource)) {
      throw new DemoRpcError(-32602, "sourcePath 不得包含换行或控制字符", 400, "INVALID_PARAMS");
    }
    let uri = "";
    let name = mountBasename(rawSource.replace(/[\\/]+$/, ""));
    let mimeType = mountMimeOf(name);
    let sizeBytes: number | undefined;
    if (p.mountAlias !== undefined && p.mountAlias !== null && p.mountAlias !== "") {
      const entry = requireMount(d, p.mountAlias);
      const normalized = rawSource.replace(/\\/g, "/");
      const mountPrefix = entry.path.replace(/\/+$/, "");
      const uriPrefixes = [`mount://${entry.alias}/`, `@${entry.alias}/`];
      const within = uriPrefixes.find((prefix) => normalized.startsWith(prefix))
        ? normalized.slice(uriPrefixes.find((prefix) => normalized.startsWith(prefix))!.length)
        : mountPrefix && normalized.startsWith(`${mountPrefix}/`)
          ? normalized.slice(mountPrefix.length + 1)
          : normalized;
      const relativePath = assertSafeDemoMountPath(within);
      const node = (d.mountVirtualFiles.get(entry.alias) ?? {})[relativePath];
      if (!node) throw new DemoRpcError(-32004, `挂载文件不存在：@${entry.alias}/${relativePath}`, 404, "MOUNT_FILE_NOT_FOUND");
      if (node.kind !== "file") throw new DemoRpcError(-32022, "不能导入目录", 422, "MOUNT_NOT_FILE");
      uri = `mount://${entry.alias}/${relativePath}`;
      name = mountBasename(relativePath);
      mimeType = node.mimeType ?? mountMimeOf(relativePath);
      sizeBytes = node.sizeBytes;
    } else {
      const normalized = rawSource.replace(/\\/g, "/");
      name = mountBasename(normalized);
      uri = `workspace://imports/${encodeURIComponent(name)}`;
      mimeType = mountMimeOf(name);
    }
    const mediaKind = mountMediaKind(mimeType);
    const kind: MediaAttachment["kind"] = mediaKind === "text" ? "text" : mediaKind === "other" ? "file" : mediaKind;
    return {
      id: `att-demo-${Date.now().toString(36)}-${d.mediaImportSeq++}`,
      kind,
      uri,
      mimeType,
      name,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    };
  }

