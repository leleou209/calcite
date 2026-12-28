/**
 * GraphStore —— 图版本与运行快照。
 *
 * 布局：
 *   <root>/<graphId>.json                 当前图
 *   <root>/versions/<graphId>/index.json  版本索引
 *   <root>/versions/<graphId>/<n>.json    各版本
 *   <root>/runs/<graphId>/<runId>.json    运行启动快照
 *
 * 铁律：运行启动自动落一份快照，事后可精确还原「当时跑的是哪张图」。
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertSafeId, type GraphDef } from "@calcite/contract";
import { writeFileAtomic } from "./atomic.ts";

export interface GraphVersionInfo {
  version: number;
  timestamp: number;
  message?: string;
}

interface VersionIndex {
  graphId: string;
  versions: GraphVersionInfo[];
}

export class GraphStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
    mkdirSync(root, { recursive: true });
  }

  private currentFile(graphId: string): string {
    return join(this.root, `${graphId}.json`);
  }
  private versionsDir(graphId: string): string {
    return join(this.root, "versions", graphId);
  }
  private indexFile(graphId: string): string {
    return join(this.versionsDir(graphId), "index.json");
  }

  private readIndex(graphId: string): VersionIndex {
    if (!existsSync(this.indexFile(graphId))) return { graphId, versions: [] };
    // 损坏不静默：否则版本号会复用、旧版本被覆盖。
    const raw = JSON.parse(readFileSync(this.indexFile(graphId), "utf8")) as VersionIndex;
    if (!Array.isArray(raw.versions)) throw new Error(`图版本索引损坏：${this.indexFile(graphId)}`);
    return raw;
  }

  private writeIndex(idx: VersionIndex): void {
    writeFileAtomic(this.indexFile(idx.graphId), JSON.stringify(idx, null, 2));
  }

  /** 保存新版本，返回版本号。 */
  save(graph: GraphDef, message?: string): number {
    assertSafeId(graph.id, "graphId");
    const idx = this.readIndex(graph.id);
    const version = idx.versions.reduce((m, v) => Math.max(m, v.version), 0) + 1;
    const info: GraphVersionInfo = { version, timestamp: Date.now(), message };
    const json = JSON.stringify(graph, null, 2);
    writeFileAtomic(join(this.versionsDir(graph.id), `${version}.json`), json);
    writeFileAtomic(this.currentFile(graph.id), json);
    idx.versions.push(info);
    this.writeIndex(idx);
    return version;
  }

  load(graphId: string, version?: number): GraphDef {
    assertSafeId(graphId, "graphId");
    const file = version === undefined ? this.currentFile(graphId) : join(this.versionsDir(graphId), `${version}.json`);
    if (!existsSync(file)) throw new Error(`图版本不存在：${graphId}@${version ?? "current"}`);
    return JSON.parse(readFileSync(file, "utf8")) as GraphDef;
  }

  current(graphId: string): GraphDef | undefined {
    assertSafeId(graphId, "graphId");
    if (!existsSync(this.currentFile(graphId))) return undefined;
    return JSON.parse(readFileSync(this.currentFile(graphId), "utf8")) as GraphDef;
  }

  listVersions(graphId: string): GraphVersionInfo[] {
    assertSafeId(graphId, "graphId");
    return this.readIndex(graphId).versions.slice();
  }

  /** 运行启动快照：独立于版本流，保证「当时那张图」不随编辑漂移。 */
  snapshotRun(graphId: string, runId: string, graph: GraphDef): void {
    assertSafeId(graphId, "graphId");
    assertSafeId(runId, "runId");
    const dir = join(this.root, "runs", graphId);
    mkdirSync(dir, { recursive: true });
    writeFileAtomic(join(dir, `${runId}.json`), JSON.stringify(graph, null, 2));
  }

  loadRunSnapshot(graphId: string, runId: string): GraphDef | undefined {
    assertSafeId(graphId, "graphId");
    assertSafeId(runId, "runId");
    const file = join(this.root, "runs", graphId, `${runId}.json`);
    if (!existsSync(file)) return undefined;
    return JSON.parse(readFileSync(file, "utf8")) as GraphDef;
  }
}
