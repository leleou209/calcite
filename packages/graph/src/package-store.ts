/**
 * @calcite/graph v2 —— GraphPackageStore：多图包轻拓扑的原子版本存储。
 *
 * 布局（specs/01 §1 / specs/02 §1）：
 *   <workspace>/.calcite/graphs/<graphId>/graph.json         当前轻拓扑
 *   <workspace>/.calcite/graphs/<graphId>/layout.json        纯 UI 布局（独立写，绝不 bump 版本）
 *   <workspace>/.calcite/graphs/<graphId>/versions/index.json
 *   <workspace>/.calcite/graphs/<graphId>/versions/idempotency.jsonl
 *   <workspace>/.calcite/graphs/<graphId>/versions/<v>.json  不可变版本
 *
 * 崩溃自愈：`reconcileIndex()` 以已落盘的版本 JSON 为准补齐索引并校正 graph.json。
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  ArchiveCorruptError,
  assertSafeFileComponent,
  assertSafeId,
  canonicalJson,
  isSafeId,
  sha256Hex,
  type GraphLayoutDef,
  type GraphTopologyDef,
} from "@calcite/contract";
import { writeFileAtomic } from "./atomic.ts";

export interface GraphVersionInfo {
  version: number;
  timestamp: number;
  message?: string;
}

export interface GraphRevisionInfo {
  version: number;
  minorSeq: number;
  hash: string;
}

export interface GraphVersionIndex {
  graphId: string;
  versions: GraphVersionInfo[];
}

export interface IdempotencyRecord {
  key: string;
  version: number;
  timestamp: number;
  /** 该幂等键对应的是「小变化」（未生成新版本），去重时仅在当前版本一致时回读 graph.json。 */
  minor?: boolean;
  /** 显式草稿覆盖（commitMode: "draft"）。 */
  draft?: boolean;
  minorSeq?: number;
  /** 写入后轻拓扑的 SHA-256 哈希，用于修订乐观锁与安全重放校验。 */
  hash?: string;
}

export interface ReconcileResult {
  graphId: string;
  repaired: boolean;
  versions: GraphVersionInfo[];
  currentVersion?: number;
}

export class GraphPackageStore {
  readonly workspaceDir: string;
  readonly root: string;
  /** 已完成首次对账的 graphId（之后 commitVersion 增量更新索引，不再重复全量扫描）。 */
  private readonly reconciledGraphs = new Set<string>();

  constructor(workspaceDir: string) {
    if (typeof workspaceDir !== "string" || workspaceDir.length === 0) {
      throw new Error("GraphPackageStore 需要非空 workspaceDir");
    }
    this.workspaceDir = workspaceDir;
    this.root = join(workspaceDir, ".calcite", "graphs");
    mkdirSync(this.root, { recursive: true });
  }

  graphDir(graphId: string): string {
    assertSafeId(graphId, "graphId");
    assertSafeFileComponent(graphId, "graphId 目录名");
    return join(this.root, graphId);
  }

  topologyFile(graphId: string): string {
    return join(this.graphDir(graphId), "graph.json");
  }

  layoutFile(graphId: string): string {
    return join(this.graphDir(graphId), "layout.json");
  }

  versionsDir(graphId: string): string {
    return join(this.graphDir(graphId), "versions");
  }

  indexFile(graphId: string): string {
    return join(this.versionsDir(graphId), "index.json");
  }

  /** 小变化流水（append-only jsonl；不进入版本索引）。 */
  minorFile(graphId: string): string {
    return join(this.versionsDir(graphId), "minor.jsonl");
  }
  idempotencyFile(graphId: string): string {
    return join(this.versionsDir(graphId), "idempotency.jsonl");
  }

  loadTopology(graphId: string): GraphTopologyDef | undefined {
    const file = this.topologyFile(graphId);
    if (!existsSync(file)) return undefined;
    return this.readTopology(file);
  }

  /** 读取当前轻拓扑修订元数据（版本号 + minor 序号 + 内容哈希），用于 W23-3 乐观锁。 */
  getRevisionInfo(graphId: string): GraphRevisionInfo | undefined {
    const g = this.loadTopology(graphId);
    if (g === undefined) return undefined;
    return {
      version: g.version,
      minorSeq: this.countMinorRecords(graphId),
      hash: sha256Hex(JSON.stringify(g)),
    };
  }

  /**
   * 检查当前 graph.json 相对最新版本快照 versions/<version>.json 是否存在未归档的草稿改动。
   * 图不存在返回 false；快照文件缺失返回 true；否则比较规范化拓扑内容哈希。
   */
  hasDraftChanges(graphId: string): boolean {
    const current = this.loadTopology(graphId);
    if (current === undefined) return false;
    const snapshot = this.loadVersion(graphId, current.version);
    if (snapshot === undefined) return true;
    return sha256Hex(canonicalJson(current)) !== sha256Hex(canonicalJson(snapshot));
  }

  /**
   * 非抛错加载（P1-36 子图环检测专用）：非法 id 视为「图包不存在」，
   * 其余损坏仍 fail-loud 交给 ArchiveCorruptError。
   */
  tryLoad(graphId: string): GraphTopologyDef | undefined {
    if (!isSafeId(graphId)) return undefined;
    try {
      assertSafeFileComponent(graphId, "graphId 目录名");
    } catch {
      return undefined;
    }
    return this.loadTopology(graphId);
  }

  loadVersion(graphId: string, version: number): GraphTopologyDef | undefined {
    assertSafeId(graphId, "graphId");
    const file = join(this.versionsDir(graphId), `${version}.json`);
    if (!existsSync(file)) return undefined;
    return this.readTopology(file);
  }

  listVersions(graphId: string): GraphVersionInfo[] {
    assertSafeId(graphId, "graphId");
    return this.readIndex(graphId).versions.slice();
  }

  /** 布局与逻辑分离：只写 layout.json，绝不递增 topology.version / 触发标脏。 */
  saveLayout(layout: GraphLayoutDef): void {
    assertSafeId(layout.graphId, "graphId");
    if (layout.schemaVersion !== 1) {
      throw new ArchiveCorruptError(
        this.layoutFile(layout.graphId),
        `layout.schemaVersion 必须为 1，收到 ${String(layout.schemaVersion)}`,
      );
    }
    writeFileAtomic(this.layoutFile(layout.graphId), JSON.stringify(layout, null, 2));
  }

  loadLayout(graphId: string): GraphLayoutDef | undefined {
    const file = this.layoutFile(graphId);
    if (!existsSync(file)) return undefined;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      throw new ArchiveCorruptError(file, (err as Error).message);
    }
    const layout = raw as GraphLayoutDef;
    if (layout === null || typeof layout !== "object" || layout.graphId !== graphId) {
      throw new ArchiveCorruptError(file, "layout.graphId 不匹配");
    }
    return layout;
  }

  /**
   * 提交新版本（调用方负责 version 递增）：
   * 1) versions/<v>.json → 2) graph.json → 3) index.json → 4) idempotency.jsonl。
   */
  commitVersion(
    graph: GraphTopologyDef,
    opts: { message?: string; idempotencyKey?: string; timestamp?: number } = {},
  ): number {
    assertSafeId(graph.id, "graphId");
    if (!Number.isInteger(graph.version) || graph.version < 1) {
      throw new Error(`非法图版本号：${String(graph.version)}`);
    }
    const version = graph.version;
    const timestamp = opts.timestamp ?? Date.now();
    const json = JSON.stringify(graph, null, 2);

    writeFileAtomic(join(this.versionsDir(graph.id), `${version}.json`), json);
    writeFileAtomic(this.topologyFile(graph.id), json);

    const index = this.readIndex(graph.id);
    const existing = index.versions.find((info) => info.version === version);
    if (existing === undefined) {
      index.versions.push({ version, timestamp, ...(opts.message !== undefined ? { message: opts.message } : {}) });
      index.versions.sort((a, b) => a.version - b.version);
    }
    writeFileAtomic(this.indexFile(graph.id), JSON.stringify(index, null, 2));

    if (opts.idempotencyKey !== undefined) {
      const hash = sha256Hex(JSON.stringify(graph));
      const record: IdempotencyRecord = {
        key: opts.idempotencyKey,
        version,
        timestamp,
        hash,
      };
      mkdirSync(this.versionsDir(graph.id), { recursive: true });
      appendFileSync(this.idempotencyFile(graph.id), `${JSON.stringify(record)}\n`, "utf8");
    }
    return version;
  }

  /**
   * 提交「小变化」：就地覆盖 graph.json（版本号不变），只追加 minor.jsonl 流水。
   * 不写 versions/<v>.json、不改 index.json —— 版本号只由用户显式确认的动作推进。
   */
  commitMinor(
    graph: GraphTopologyDef,
    opts: { message?: string; idempotencyKey?: string; timestamp?: number; draft?: boolean } = {},
  ): { minorSeq: number; hash: string } {
    assertSafeId(graph.id, "graphId");
    if (!Number.isInteger(graph.version) || graph.version < 1) {
      throw new Error(`非法图版本号：${String(graph.version)}`);
    }
    const timestamp = opts.timestamp ?? Date.now();
    const json = JSON.stringify(graph, null, 2);
    writeFileAtomic(this.topologyFile(graph.id), json);

    const file = this.minorFile(graph.id);
    const minorSeq = this.countMinorRecords(graph.id) + 1;
    const hash = sha256Hex(JSON.stringify(graph));
    mkdirSync(this.versionsDir(graph.id), { recursive: true });
    appendFileSync(
      file,
      `${JSON.stringify({
        seq: minorSeq,
        at: timestamp,
        version: graph.version,
        hash,
        ...(opts.draft === true ? { draft: true } : {}),
        ...(opts.message !== undefined ? { message: opts.message } : {}),
      })}\n`,
      "utf8",
    );

    if (opts.idempotencyKey !== undefined) {
      const record: IdempotencyRecord = {
        key: opts.idempotencyKey,
        version: graph.version,
        timestamp,
        minor: true,
        ...(opts.draft === true ? { draft: true } : {}),
        minorSeq,
        hash,
      };
      appendFileSync(this.idempotencyFile(graph.id), `${JSON.stringify(record)}\n`, "utf8");
    }
    return { minorSeq, hash };
  }

  private countMinorRecords(graphId: string): number {
    const file = this.minorFile(graphId);
    if (!existsSync(file)) return 0;
    return readFileSync(file, "utf8").split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  }

  readIdempotency(graphId: string, key: string): IdempotencyRecord | undefined {
    const file = this.idempotencyFile(graphId);
    if (!existsSync(file)) return undefined;
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      let record: IdempotencyRecord;
      try {
        record = JSON.parse(line) as IdempotencyRecord;
      } catch (err) {
        throw new ArchiveCorruptError(file, (err as Error).message);
      }
      if (record.key === key) return record;
    }
    return undefined;
  }

  /**
   * 崩溃自愈：扫描 versions/*.json（完整 JSON 文件为准），补齐 index.json，
   * 并把 graph.json 校正到最大有效版本。返回是否发生修复。
   */
  reconcileIndex(graphId: string): ReconcileResult {
    assertSafeId(graphId, "graphId");
    // 每个 graphId 仅首次对账；之后新版本由 commitVersion 增量写入索引，无需重复全量扫描。
    if (this.reconciledGraphs.has(graphId)) {
      const index = this.readIndex(graphId);
      const current = this.loadTopology(graphId);
      return {
        graphId,
        repaired: false,
        versions: index.versions,
        ...(current !== undefined ? { currentVersion: current.version } : {}),
      };
    }

    const dir = this.versionsDir(graphId);
    const versionFiles: Array<{ version: number; graph: GraphTopologyDef }> = [];

    if (existsSync(dir)) {
      const names = readdirSync(dir)
        .filter((name) => /^\d+\.json$/.test(name))
        .sort();
      for (const name of names) {
        const file = join(dir, name);
        const graph = this.readTopology(file);
        const expected = Number(name.slice(0, -".json".length));
        if (graph.version !== expected) {
          throw new ArchiveCorruptError(
            file,
            `版本文件名 ${expected} 与内容 version ${graph.version} 不一致`,
          );
        }
        versionFiles.push({ version: expected, graph });
      }
    }
    versionFiles.sort((a, b) => a.version - b.version);

    const current = this.loadTopology(graphId);
    let repaired = false;

    // 情况：graph.json 存在但版本文件缺失（理论上不会发生）→ 以当前图为最新版本补齐。
    if (
      current !== undefined &&
      !versionFiles.some((item) => item.version === current.version)
    ) {
      writeFileAtomic(
        join(dir, `${current.version}.json`),
        JSON.stringify(current, null, 2),
      );
      versionFiles.push({ version: current.version, graph: current });
      versionFiles.sort((a, b) => a.version - b.version);
      repaired = true;
    }

    const maxVersionFile = versionFiles.length > 0 ? versionFiles[versionFiles.length - 1] : undefined;

    // 情况：版本文件已落盘但 graph.json 落后/缺失（Step 5.1 后崩溃）→ 校正当前图。
    if (maxVersionFile !== undefined && (current === undefined || current.version < maxVersionFile.version)) {
      writeFileAtomic(
        this.topologyFile(graphId),
        JSON.stringify(maxVersionFile.graph, null, 2),
      );
      repaired = true;
    }

    // 一次性读取旧索引建 Map，彻底消灭 O(V²) 同步读盘。
    const previous = this.readIndex(graphId).versions;
    const prevByV = new Map(previous.map((info) => [info.version, info]));
    const desired: GraphVersionIndex = {
      graphId,
      versions: versionFiles.map((item) => {
        const old = prevByV.get(item.version);
        return {
          version: item.version,
          timestamp: old?.timestamp ?? 0,
          ...(old?.message !== undefined ? { message: old.message } : {}),
        };
      }),
    };
    const desiredJson = JSON.stringify(desired, null, 2);
    const indexPath = this.indexFile(graphId);
    const currentIndexJson = existsSync(indexPath)
      ? safeRead(indexPath)
      : undefined;
    if (currentIndexJson !== desiredJson) {
      if (versionFiles.length > 0 || existsSync(indexPath)) {
        writeFileAtomic(indexPath, desiredJson);
        repaired = true;
      }
    }

    this.reconciledGraphs.add(graphId);
    return {
      graphId,
      repaired,
      versions: desired.versions,
      ...(current !== undefined || maxVersionFile !== undefined
        ? { currentVersion: maxVersionFile?.version ?? current?.version }
        : {}),
    };
  }

  private readTopology(file: string): GraphTopologyDef {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      throw new ArchiveCorruptError(file, (err as Error).message);
    }
    if (
      raw === null ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      (raw as GraphTopologyDef).schemaVersion !== 2 ||
      typeof (raw as GraphTopologyDef).id !== "string"
    ) {
      throw new ArchiveCorruptError(file, "不是合法的 GraphTopologyDef（schemaVersion=2）");
    }
    return raw as GraphTopologyDef;
  }

  private readIndex(graphId: string): GraphVersionIndex {
    const file = this.indexFile(graphId);
    if (!existsSync(file)) return { graphId, versions: [] };
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      throw new ArchiveCorruptError(file, (err as Error).message);
    }
    const index = raw as GraphVersionIndex;
    if (index === null || typeof index !== "object" || !Array.isArray(index.versions)) {
      throw new ArchiveCorruptError(file, "版本索引结构损坏");
    }
    return index;
  }
}

function safeRead(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}
