/**
 * @calcite/copilot/vault —— 助手内置全局密钥库（AssistantSecretVaultStore）。
 *
 * 落盘：`<agentDir>/assistant-secret-vault.json`（AES-256-GCM 静态加密，0600 权限，绝不落入项目工作区）。
 *
 * 安全红线：
 * - `list()` / `upsert()` / `updateMeta()` 永远只返回脱敏元数据（绝不向 LLM 或日志泄露明文）；
 * - `reveal(id)` 仅限本机用户受信任 UI RPC 显式按需揭盲，严禁暴露给任何 LLM 工具；
 * - 损坏文件严格 fail-loud 抛明确错误，绝不静默清空已有密钥库。
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { registerRuntimeSecret } from "@calcite/contract";
import {
  detectAndAnnotateSecrets,
  fingerprintSecret,
  inferProviderAnnotation,
  maskSecret,
  replaceDetectedSecretsWithRefs,
  type CapturedSecretAnnotation,
} from "./secret-detector.ts";

export type SecretEntrySource = "auto_detected" | "assistant" | "manual";

export interface SecretVaultPublicEntry {
  id: string;
  name: string;
  provider: string;
  tags: string[];
  maskedValue: string;
  fingerprint: string;
  note?: string;
  source: SecretEntrySource;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
}

interface SecretVaultEncryptedEntry extends SecretVaultPublicEntry {
  /** AES-256-GCM 加密封装（base64）。 */
  iv: string;
  authTag: string;
  ciphertext: string;
}

export interface SecretVaultSettings {
  /** 是否在用户发送消息时自动检测、标注并安全收存密钥（默认 true）。 */
  autoCaptureSecrets: boolean;
}

interface SecretVaultFileV1 {
  schemaVersion: 1;
  settings: SecretVaultSettings;
  entries: SecretVaultEncryptedEntry[];
}

export interface UpsertSecretInput {
  id?: string;
  name?: string;
  provider?: string;
  secret: string;
  tags?: string[];
  note?: string;
  source?: SecretEntrySource;
}

export interface UpdateSecretMetaPatch {
  name?: string;
  provider?: string;
  tags?: string[];
  note?: string;
}

function writeAtomicPrivate(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    /* Windows 忽略 POSIX chmod */
  }
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      renameSync(tmpPath, filePath);
      try {
        chmodSync(filePath, 0o600);
      } catch {
        /* Windows 忽略 POSIX chmod */
      }
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") break;
      const until = Date.now() + 20 * (attempt + 1);
      while (Date.now() < until) {
        /* 极短自旋退避规避 Windows 瞬时文件句柄占锁 */
      }
    }
  }
  try {
    rmSync(tmpPath, { force: true });
  } catch {
    /* ignore */
  }
  throw lastErr;
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const clean = String(raw ?? "").trim().replace(/^#+/, "").toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean.slice(0, 32));
    if (out.length >= 16) break;
  }
  return out;
}

function toPublicEntry(entry: SecretVaultEncryptedEntry): SecretVaultPublicEntry {
  return {
    id: entry.id,
    name: entry.name,
    provider: entry.provider,
    tags: [...entry.tags],
    maskedValue: entry.maskedValue,
    fingerprint: entry.fingerprint,
    ...(entry.note ? { note: entry.note } : {}),
    source: entry.source,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    ...(entry.lastUsedAt !== undefined ? { lastUsedAt: entry.lastUsedAt } : {}),
  };
}

export class AssistantSecretVaultStore {
  readonly filePath: string;
  private readonly keyPath: string;
  private readonly now: () => number;

  constructor(agentDir: string, options: { now?: () => number } = {}) {
    this.filePath = join(agentDir, "assistant-secret-vault.json");
    this.keyPath = join(agentDir, ".assistant-secret-vault.key");
    this.now = options.now ?? (() => Date.now());
  }

  private loadOrCreateMasterKey(): Buffer {
    if (existsSync(this.keyPath)) {
      const raw = readFileSync(this.keyPath, "utf8").trim();
      const buf = Buffer.from(raw, "hex");
      if (buf.length !== 32) {
        throw new Error(`全局密钥库主密钥文件损坏（长度非法）：${this.keyPath}`);
      }
      return buf;
    }
    const key = randomBytes(32);
    writeAtomicPrivate(this.keyPath, key.toString("hex"));
    return key;
  }

  private encryptSecret(plain: string): { iv: string; authTag: string; ciphertext: string } {
    const key = this.loadOrCreateMasterKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      iv: iv.toString("base64"),
      authTag: authTag.toString("base64"),
      ciphertext: encrypted.toString("base64"),
    };
  }

  private decryptSecret(entry: SecretVaultEncryptedEntry): string {
    const key = this.loadOrCreateMasterKey();
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(entry.iv, "base64"));
    decipher.setAuthTag(Buffer.from(entry.authTag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(entry.ciphertext, "base64")),
      decipher.final(),
    ]);
    return plain.toString("utf8");
  }

  private loadFile(): SecretVaultFileV1 {
    if (!existsSync(this.filePath)) {
      return {
        schemaVersion: 1,
        settings: { autoCaptureSecrets: true },
        entries: [],
      };
    }
    const raw = readFileSync(this.filePath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`全局密钥库文件 JSON 损坏：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("全局密钥库文件顶层必须是 JSON 对象");
    }
    const doc = parsed as Partial<SecretVaultFileV1>;
    if (!Array.isArray(doc.entries)) {
      throw new Error("全局密钥库文件缺少 entries 数组");
    }
    return {
      schemaVersion: 1,
      settings: {
        autoCaptureSecrets: doc.settings?.autoCaptureSecrets !== false,
      },
      entries: doc.entries,
    };
  }

  private saveFile(doc: SecretVaultFileV1): void {
    writeAtomicPrivate(this.filePath, `${JSON.stringify(doc, null, 2)}\n`);
  }

  getSettings(): SecretVaultSettings {
    return { ...this.loadFile().settings };
  }

  updateSettings(patch: Partial<SecretVaultSettings>): SecretVaultSettings {
    const doc = this.loadFile();
    if (typeof patch.autoCaptureSecrets === "boolean") {
      doc.settings.autoCaptureSecrets = patch.autoCaptureSecrets;
    }
    this.saveFile(doc);
    return { ...doc.settings };
  }

  list(filter?: { provider?: string; tag?: string; query?: string }): SecretVaultPublicEntry[] {
    const doc = this.loadFile();
    let entries = doc.entries.map(toPublicEntry);
    if (filter?.provider?.trim()) {
      const p = filter.provider.trim().toLowerCase();
      entries = entries.filter((e) => e.provider.toLowerCase() === p);
    }
    if (filter?.tag?.trim()) {
      const t = filter.tag.trim().replace(/^#+/, "").toLowerCase();
      entries = entries.filter((e) => e.tags.includes(t));
    }
    if (filter?.query?.trim()) {
      const q = filter.query.trim().toLowerCase();
      entries = entries.filter(
        (e) =>
          e.id.toLowerCase().includes(q) ||
          e.name.toLowerCase().includes(q) ||
          e.provider.toLowerCase().includes(q) ||
          e.tags.some((t) => t.includes(q)) ||
          (e.note?.toLowerCase().includes(q) ?? false),
      );
    }
    return entries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getMeta(id: string): SecretVaultPublicEntry | undefined {
    const entry = this.loadFile().entries.find((e) => e.id === id);
    return entry ? toPublicEntry(entry) : undefined;
  }

  upsert(input: UpsertSecretInput): { entry: SecretVaultPublicEntry; created: boolean } {
    const rawSecret = typeof input.secret === "string" ? input.secret.trim() : "";
    if (rawSecret.length < 4) {
      throw new Error("密钥值不能为空或过短（至少 4 个字符）");
    }
    const doc = this.loadFile();
    const now = this.now();
    const fp = fingerprintSecret(rawSecret);
    const maskedValue = maskSecret(rawSecret);
    const inferred = inferProviderAnnotation(`${input.provider ?? ""} ${input.name ?? ""} ${input.note ?? ""}`);
    const provider = input.provider?.trim().toLowerCase() || inferred.provider;
    const name = input.name?.trim() || inferred.suggestedName;
    const tags = normalizeTags([...(input.tags ?? []), ...inferred.tags, provider]);
    const note = input.note?.trim() || undefined;
    const source: SecretEntrySource = input.source ?? "manual";

    const existingIdx = doc.entries.findIndex(
      (e) => (input.id && e.id === input.id) || e.fingerprint === fp,
    );
    const enc = this.encryptSecret(rawSecret);

    if (existingIdx >= 0) {
      const prev = doc.entries[existingIdx]!;
      const mergedTags = normalizeTags([...prev.tags, ...tags]);
      const updated: SecretVaultEncryptedEntry = {
        ...prev,
        ...(input.name?.trim() ? { name: input.name.trim() } : {}),
        ...(input.provider?.trim() ? { provider: input.provider.trim().toLowerCase() } : {}),
        tags: mergedTags,
        ...(note !== undefined ? { note } : {}),
        maskedValue,
        fingerprint: fp,
        ...enc,
        updatedAt: now,
      };
      doc.entries[existingIdx] = updated;
      this.saveFile(doc);
      registerRuntimeSecret(rawSecret, updated.id);
      return { entry: toPublicEntry(updated), created: false };
    }

    const created: SecretVaultEncryptedEntry = {
      id: input.id?.trim() || `sec_${randomUUID().slice(0, 10)}`,
      name,
      provider,
      tags,
      maskedValue,
      fingerprint: fp,
      ...(note ? { note } : {}),
      source,
      createdAt: now,
      updatedAt: now,
      ...enc,
    };
    doc.entries.push(created);
    this.saveFile(doc);
    registerRuntimeSecret(rawSecret, created.id);
    return { entry: toPublicEntry(created), created: true };
  }

  updateMeta(id: string, patch: UpdateSecretMetaPatch): SecretVaultPublicEntry {
    const doc = this.loadFile();
    const idx = doc.entries.findIndex((e) => e.id === id);
    if (idx < 0) throw new Error(`未找到密钥条目：${id}`);
    const prev = doc.entries[idx]!;
    const updated: SecretVaultEncryptedEntry = {
      ...prev,
      ...(patch.name !== undefined && patch.name.trim() ? { name: patch.name.trim() } : {}),
      ...(patch.provider !== undefined && patch.provider.trim()
        ? { provider: patch.provider.trim().toLowerCase() }
        : {}),
      ...(patch.tags !== undefined ? { tags: normalizeTags(patch.tags) } : {}),
      ...(patch.note !== undefined ? { note: patch.note.trim() || undefined } : {}),
      updatedAt: this.now(),
    };
    doc.entries[idx] = updated;
    this.saveFile(doc);
    return toPublicEntry(updated);
  }

  /** 仅限受信任的本机用户 UI 揭盲（绝不提供给 LLM 工具）。 */
  reveal(id: string): { entry: SecretVaultPublicEntry; secret: string } {
    const doc = this.loadFile();
    const idx = doc.entries.findIndex((e) => e.id === id);
    if (idx < 0) throw new Error(`未找到密钥条目：${id}`);
    const target = doc.entries[idx]!;
    const secret = this.decryptSecret(target);
    registerRuntimeSecret(secret, target.id);
    target.lastUsedAt = this.now();
    this.saveFile(doc);
    return { entry: toPublicEntry(target), secret };
  }

  /**
   * 仅限 Daemon 宿主运行期解析 `secret://<id>` / `secret://provider:<name>` 引用（绝不暴露给 LLM 工具）。
   * 返回明文同时自动向 `@calcite/contract` 全局 `SecretRedactor` 登记擦除字面量，防止日志/报错回显泄露。
   */
  resolveForRuntime(ref: string): { id: string; provider: string; secret: string } | undefined {
    const clean = (ref ?? "").trim();
    if (!clean) return undefined;
    const doc = this.loadFile();
    let target: SecretVaultEncryptedEntry | undefined;
    if (clean.toLowerCase().startsWith("provider:")) {
      const targetProvider = clean.slice("provider:".length).trim().toLowerCase();
      if (!targetProvider) return undefined;
      const matches = doc.entries
        .filter((e) => e.provider.toLowerCase() === targetProvider || e.tags.includes(targetProvider))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      target = matches[0];
    } else {
      target = doc.entries.find((e) => e.id === clean);
    }
    if (!target) return undefined;
    const secret = this.decryptSecret(target);
    registerRuntimeSecret(secret, target.id);
    return { id: target.id, provider: target.provider, secret };
  }

  delete(id: string): { deleted: boolean; id: string } {
    const doc = this.loadFile();
    const before = doc.entries.length;
    doc.entries = doc.entries.filter((e) => e.id !== id);
    if (doc.entries.length === before) {
      return { deleted: false, id };
    }
    this.saveFile(doc);
    return { deleted: true, id };
  }

  /**
   * 对用户消息执行自动扫描、标注、入库与正文脱敏替换。
   * 当 `settings.autoCaptureSecrets === false` 时原样透传。
   */
  captureAndRedactMessage(text: string): {
    redactedText: string;
    captured: CapturedSecretAnnotation[];
  } {
    const settings = this.getSettings();
    if (!settings.autoCaptureSecrets || !text) {
      return { redactedText: text, captured: [] };
    }
    const candidates = detectAndAnnotateSecrets(text);
    if (candidates.length === 0) {
      return { redactedText: text, captured: [] };
    }
    const replacements: Array<{ start: number; end: number; annotation: CapturedSecretAnnotation }> = [];
    const capturedById = new Map<string, CapturedSecretAnnotation>();
    for (const c of candidates) {
      const { entry, created } = this.upsert({
        name: c.suggestedName,
        provider: c.provider,
        secret: c.rawValue,
        tags: c.tags,
        source: "auto_detected",
      });
      const annotation: CapturedSecretAnnotation = {
        id: entry.id,
        name: entry.name,
        provider: entry.provider,
        tags: entry.tags,
        maskedValue: entry.maskedValue,
        fingerprint: entry.fingerprint,
        created,
      };
      replacements.push({ start: c.start, end: c.end, annotation });
      if (!capturedById.has(entry.id)) {
        capturedById.set(entry.id, annotation);
      }
    }
    return {
      redactedText: replaceDetectedSecretsWithRefs(text, replacements),
      captured: [...capturedById.values()],
    };
  }

  buildPromptSummary(): string | undefined {
    const entries = this.list();
    if (entries.length === 0) return undefined;
    const providers = [...new Set(entries.map((e) => e.provider))].slice(0, 8).join(", ");
    return `全局密钥库已安全托管 ${entries.length} 条密钥（覆盖：${providers}）；可通过 secret_vault_list 按厂商或标签查阅脱敏索引，MCP/媒体配置中可直接填 \`secret://<id>\` 或 \`secret://provider:<厂商>\` 由宿主安全解析，严禁在对话中索要或复述明文密钥。`;
  }
}
