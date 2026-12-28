/**
 * 触发器与定时任务持久化存储层（.calcite/automations/）。
 *
 * 物理隔离契约：
 * - `automations.json`：轻定义（可进 Git，零密钥）；
 * - `state.json`：实时运行态（Git 忽略）；
 * - `history.jsonl`：只追加执行历史（Git 忽略，保留最近 500 条）；
 * - `secrets.json`：Webhook 独立密钥库（0600，Git 忽略，绝不透出到 graph.json 或日志）。
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ArchiveCorruptError,
  redactErrorSecrets,
  type StandaloneTriggerDef,
  type TriggerHistoryRecord,
  type TriggerRuntimeState,
} from "@calcite/contract";
import { writeFileAtomic } from "@calcite/store";

interface AutomationsFile {
  schemaVersion: 1;
  items: StandaloneTriggerDef[];
}

interface StateFile {
  schemaVersion: 1;
  states: Record<string, TriggerRuntimeState>;
}

interface SecretEntry {
  secret: string;
  createdAt: number;
  rotatedAt: number;
}

interface SecretsFile {
  schemaVersion: 1;
  secrets: Record<string, SecretEntry>;
}

const MAX_HISTORY_RECORDS = 500;
const GITIGNORE_ENTRIES = [
  "automations/state.json",
  "automations/history.jsonl",
  "automations/secrets.json",
];

export function maskWebhookSecret(secret: string): string {
  if (!secret) return "";
  if (secret.length <= 12) return "••••";
  return `${secret.slice(0, 7)}••••${secret.slice(-4)}`;
}

export function generateWebhookSecret(): string {
  return `cal_wh_${randomBytes(24).toString("hex")}`;
}

export class AutomationsStore {
  readonly dir: string;
  private readonly defsFile: string;
  private readonly stateFile: string;
  private readonly historyFile: string;
  private readonly secretsFile: string;
  private readonly workspaceDir: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = workspaceDir;
    this.dir = join(workspaceDir, ".calcite", "automations");
    this.defsFile = join(this.dir, "automations.json");
    this.stateFile = join(this.dir, "state.json");
    this.historyFile = join(this.dir, "history.jsonl");
    this.secretsFile = join(this.dir, "secrets.json");
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true });
    this.ensureGitignore();
  }

  private ensureGitignore(): void {
    try {
      const calciteDir = join(this.workspaceDir, ".calcite");
      mkdirSync(calciteDir, { recursive: true });
      const gi = join(calciteDir, ".gitignore");
      const current = existsSync(gi) ? readFileSync(gi, "utf8") : "";
      const lines = current.split(/\r?\n/).map((l) => l.trim());
      const missing = GITIGNORE_ENTRIES.filter((entry) => !lines.includes(entry));
      if (missing.length > 0) {
        const prefix = current && !current.endsWith("\n") ? `${current}\n` : current;
        writeFileSync(gi, `${prefix}${missing.join("\n")}\n`, "utf8");
      }
    } catch {
      /* .gitignore 维护为最佳努力，不阻断主流程 */
    }
  }

  loadStandaloneDefs(): StandaloneTriggerDef[] {
    if (!existsSync(this.defsFile)) return [];
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.defsFile, "utf8"));
    } catch (err) {
      throw new ArchiveCorruptError(this.defsFile, `automations.json 解析失败：${(err as Error).message}`);
    }
    if (!raw || typeof raw !== "object" || !Array.isArray((raw as AutomationsFile).items)) {
      throw new ArchiveCorruptError(this.defsFile, "automations.json 缺少有效的 items 数组");
    }
    return (raw as AutomationsFile).items;
  }

  saveStandaloneDefs(items: readonly StandaloneTriggerDef[]): void {
    this.ensureDir();
    const payload: AutomationsFile = { schemaVersion: 1, items: [...items] };
    writeFileAtomic(this.defsFile, JSON.stringify(payload, null, 2));
  }

  loadStates(): Record<string, TriggerRuntimeState> {
    if (!existsSync(this.stateFile)) return {};
    try {
      const raw = JSON.parse(readFileSync(this.stateFile, "utf8")) as Partial<StateFile>;
      if (raw && typeof raw === "object" && raw.states && typeof raw.states === "object") {
        return raw.states;
      }
    } catch {
      /* 运行态缓存损坏时安全回退空态，不阻断启动 */
    }
    return {};
  }

  saveStates(states: Record<string, TriggerRuntimeState>): void {
    this.ensureDir();
    const payload: StateFile = { schemaVersion: 1, states };
    writeFileAtomic(this.stateFile, JSON.stringify(payload, null, 2));
  }

  private loadSecrets(): Record<string, SecretEntry> {
    if (!existsSync(this.secretsFile)) return {};
    try {
      const raw = JSON.parse(readFileSync(this.secretsFile, "utf8")) as Partial<SecretsFile>;
      if (raw && typeof raw === "object" && raw.secrets && typeof raw.secrets === "object") {
        return raw.secrets;
      }
    } catch {
      /* 忽略损坏密钥文件，按未配置处理 */
    }
    return {};
  }

  private saveSecrets(secrets: Record<string, SecretEntry>): void {
    this.ensureDir();
    const payload: SecretsFile = { schemaVersion: 1, secrets };
    writeFileAtomic(this.secretsFile, JSON.stringify(payload, null, 2));
    try {
      chmodSync(this.secretsFile, 0o600);
    } catch {
      /* Windows ACL 忽略 POSIX chmod */
    }
  }

  getWebhookSecret(triggerId: string): string | undefined {
    return this.loadSecrets()[triggerId]?.secret;
  }

  ensureWebhookSecret(triggerId: string, now = Date.now()): { secret: string; created: boolean } {
    const secrets = this.loadSecrets();
    const existing = secrets[triggerId];
    if (existing?.secret) return { secret: existing.secret, created: false };
    const secret = generateWebhookSecret();
    secrets[triggerId] = { secret, createdAt: now, rotatedAt: now };
    this.saveSecrets(secrets);
    return { secret, created: true };
  }

  rotateWebhookSecret(triggerId: string, now = Date.now()): string {
    const secrets = this.loadSecrets();
    const prev = secrets[triggerId];
    const secret = generateWebhookSecret();
    secrets[triggerId] = {
      secret,
      createdAt: prev?.createdAt ?? now,
      rotatedAt: now,
    };
    this.saveSecrets(secrets);
    return secret;
  }

  deleteWebhookSecret(triggerId: string): void {
    const secrets = this.loadSecrets();
    if (!(triggerId in secrets)) return;
    delete secrets[triggerId];
    this.saveSecrets(secrets);
  }

  appendHistory(record: TriggerHistoryRecord): void {
    this.ensureDir();
    const sanitized: TriggerHistoryRecord = {
      ...record,
      ...(record.error ? { error: redactErrorSecrets(record.error) } : {}),
      ...(record.payloadPreview ? { payloadPreview: redactErrorSecrets(record.payloadPreview).slice(0, 400) } : {}),
    };
    appendFileSync(this.historyFile, `${JSON.stringify(sanitized)}\n`, "utf8");
    this.compactHistoryIfNeeded();
  }

  updateHistoryRecord(fireId: string, patch: Partial<TriggerHistoryRecord>): void {
    if (!existsSync(this.historyFile)) return;
    const all = this.readAllHistory();
    let changed = false;
    for (let i = all.length - 1; i >= 0; i -= 1) {
      if (all[i]!.fireId === fireId) {
        const merged: TriggerHistoryRecord = {
          ...all[i]!,
          ...patch,
          ...(patch.error ? { error: redactErrorSecrets(patch.error) } : {}),
        };
        all[i] = merged;
        changed = true;
        break;
      }
    }
    if (!changed) return;
    const trimmed = all.slice(-MAX_HISTORY_RECORDS);
    writeFileAtomic(
      this.historyFile,
      trimmed.map((r) => JSON.stringify(r)).join("\n") + (trimmed.length > 0 ? "\n" : ""),
    );
  }

  private readAllHistory(): TriggerHistoryRecord[] {
    if (!existsSync(this.historyFile)) return [];
    const text = readFileSync(this.historyFile, "utf8");
    const out: TriggerHistoryRecord[] = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed) as TriggerHistoryRecord);
      } catch {
        /* 容忍尾部半行截断 */
      }
    }
    return out;
  }

  private compactHistoryIfNeeded(): void {
    const all = this.readAllHistory();
    if (all.length <= MAX_HISTORY_RECORDS + 50) return;
    const kept = all.slice(-MAX_HISTORY_RECORDS);
    writeFileAtomic(
      this.historyFile,
      kept.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
  }

  queryHistory(filter?: {
    triggerId?: string;
    unitType?: string;
    unitId?: string;
    status?: string;
    limit?: number;
  }): TriggerHistoryRecord[] {
    const limit = Math.max(1, Math.min(200, filter?.limit ?? 50));
    const all = this.readAllHistory();
    const out: TriggerHistoryRecord[] = [];
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const r = all[i]!;
      if (filter?.triggerId && r.triggerId !== filter.triggerId) continue;
      if (filter?.unitType && r.unitType !== filter.unitType) continue;
      if (filter?.unitId && r.unitId !== filter.unitId) continue;
      if (filter?.status && r.status !== filter.status) continue;
      out.push(r);
      if (out.length >= limit) break;
    }
    return out;
  }
}
