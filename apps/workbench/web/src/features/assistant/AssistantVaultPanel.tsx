/**
 * U06 assistant —— 助手内置「全局密钥库 & 助手记忆库」双页签管理面板。
 *
 * 严格遵循工程红线：
 * - 零原生下拉控件、零 as any、零空 catch、全 IME 安全 Enter 守卫；
 * - 密钥列表仅加载脱敏元数据，按需显式调用 `assistant.secret_reveal` 临时揭盲（15 秒自动遮盖）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import { IconClose, IconCopy, IconEye, IconLock, IconPin, IconPlus, IconTrash, UiIcon } from "../../components/icons.tsx";

export type AssistantVaultTab = "secrets" | "memory";

type MemoryCategory = "preference" | "rule" | "fact" | "workflow" | "project";

interface SecretVaultEntryView {
  id: string;
  name: string;
  provider: string;
  tags: string[];
  maskedValue: string;
  fingerprint: string;
  note?: string;
  source: "auto_detected" | "assistant" | "manual";
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
}

interface AssistantMemoryView {
  id: string;
  title: string;
  content: string;
  category: MemoryCategory;
  tags: string[];
  pinned: boolean;
  enabled: boolean;
  scope: "global" | "project";
  source: "assistant" | "user";
  updatedAt: number;
  hitCount: number;
}

export interface AssistantVaultPanelProps {
  L: (zh: string, en: string) => string;
  transport: DaemonTransport;
  initialTab?: AssistantVaultTab;
  onNotify: (msg: string, tone?: "info" | "warn" | "error") => void;
  onClose: () => void;
}

const MEMORY_CATEGORIES: ReadonlyArray<{ id: MemoryCategory; zh: string; en: string }> = [
  { id: "preference", zh: "偏好", en: "Pref" },
  { id: "rule", zh: "铁律", en: "Rule" },
  { id: "fact", zh: "事实", en: "Fact" },
  { id: "workflow", zh: "流程", en: "Flow" },
  { id: "project", zh: "项目", en: "Proj" },
];

function parseTagsInput(raw: string): string[] {
  return raw
    .split(/[,，\s]+/)
    .map((s) => s.trim().replace(/^#+/, ""))
    .filter(Boolean);
}

export function AssistantVaultPanel(props: AssistantVaultPanelProps) {
  const { L, transport, onNotify, onClose } = props;
  const [tab, setTab] = useState<AssistantVaultTab>(props.initialTab ?? "secrets");
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  // ── 全局密钥库状态 ──
  const [secrets, setSecrets] = useState<SecretVaultEntryView[]>([]);
  const [autoCapture, setAutoCapture] = useState(true);
  const [secretQuery, setSecretQuery] = useState("");
  const [addingSecret, setAddingSecret] = useState(false);
  const [newSecretName, setNewSecretName] = useState("");
  const [newSecretProvider, setNewSecretProvider] = useState("");
  const [newSecretValue, setNewSecretValue] = useState("");
  const [newSecretTags, setNewSecretTags] = useState("");
  const [newSecretNote, setNewSecretNote] = useState("");
  const [editingSecretId, setEditingSecretId] = useState<string | null>(null);
  const [editSecretTags, setEditSecretTags] = useState("");
  const [editSecretName, setEditSecretName] = useState("");
  const [revealedMap, setRevealedMap] = useState<Record<string, string>>({});
  const revealTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  // ── 助手记忆库状态 ──
  const [memories, setMemories] = useState<AssistantMemoryView[]>([]);
  const [memoryQuery, setMemoryQuery] = useState("");
  const [memoryCatFilter, setMemoryCatFilter] = useState<MemoryCategory | "all">("all");
  const [addingMemory, setAddingMemory] = useState(false);
  const [newMemTitle, setNewMemTitle] = useState("");
  const [newMemContent, setNewMemContent] = useState("");
  const [newMemCategory, setNewMemCategory] = useState<MemoryCategory>("preference");
  const [newMemTags, setNewMemTags] = useState("");
  const [newMemPinned, setNewMemPinned] = useState(true);

  useEffect(() => {
    if (props.initialTab) setTab(props.initialTab);
  }, [props.initialTab]);

  useEffect(() => {
    const timers = revealTimersRef.current;
    return () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    };
  }, []);

  const loadSecrets = useCallback(async () => {
    setLoading(true);
    setErrorText(null);
    try {
      const res = await transport.rpc<{ entries: SecretVaultEntryView[]; settings: { autoCaptureSecrets: boolean } }>(
        "assistant.secret_list",
        secretQuery.trim() ? { query: secretQuery.trim() } : {},
      );
      setSecrets(Array.isArray(res?.entries) ? res.entries : []);
      setAutoCapture(res?.settings?.autoCaptureSecrets !== false);
    } catch (err) {
      setErrorText((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [secretQuery, transport]);

  const loadMemories = useCallback(async () => {
    setLoading(true);
    setErrorText(null);
    try {
      const res = await transport.rpc<{ items: AssistantMemoryView[] }>("assistant.memory_list", {
        includeDisabled: true,
        ...(memoryCatFilter !== "all" ? { category: memoryCatFilter } : {}),
        ...(memoryQuery.trim() ? { query: memoryQuery.trim() } : {}),
      });
      setMemories(Array.isArray(res?.items) ? res.items : []);
    } catch (err) {
      setErrorText((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [memoryCatFilter, memoryQuery, transport]);

  useEffect(() => {
    if (tab === "secrets") void loadSecrets();
    else void loadMemories();
  }, [tab, loadSecrets, loadMemories]);

  const toggleAutoCapture = async (): Promise<void> => {
    const next = !autoCapture;
    try {
      const res = await transport.rpc<{ settings: { autoCaptureSecrets: boolean } }>("assistant.secret_settings", {
        autoCaptureSecrets: next,
      });
      setAutoCapture(res.settings.autoCaptureSecrets);
      onNotify(
        res.settings.autoCaptureSecrets
          ? L("已开启对话密钥自动识别与加密入库", "Auto secret capture enabled")
          : L("已暂停对话密钥自动识别", "Auto secret capture paused"),
        "info",
      );
    } catch (err) {
      onNotify((err as Error).message, "error");
    }
  };

  const handleSaveSecret = async (): Promise<void> => {
    if (!newSecretValue.trim()) {
      onNotify(L("请填写密钥值", "Secret value is required"), "warn");
      return;
    }
    try {
      await transport.rpc("assistant.secret_upsert", {
        secret: newSecretValue.trim(),
        ...(newSecretName.trim() ? { name: newSecretName.trim() } : {}),
        ...(newSecretProvider.trim() ? { provider: newSecretProvider.trim() } : {}),
        ...(newSecretTags.trim() ? { tags: parseTagsInput(newSecretTags) } : {}),
        ...(newSecretNote.trim() ? { note: newSecretNote.trim() } : {}),
      });
      setNewSecretName("");
      setNewSecretProvider("");
      setNewSecretValue("");
      setNewSecretTags("");
      setNewSecretNote("");
      setAddingSecret(false);
      onNotify(L("密钥已自动标注并加密存入全局密钥库", "Secret encrypted & saved to global vault"), "info");
      await loadSecrets();
    } catch (err) {
      onNotify((err as Error).message, "error");
    }
  };

  const handleRevealToggle = async (id: string): Promise<void> => {
    if (revealedMap[id]) {
      setRevealedMap((cur) => {
        const next = { ...cur };
        delete next[id];
        return next;
      });
      const existing = revealTimersRef.current.get(id);
      if (existing) clearTimeout(existing);
      revealTimersRef.current.delete(id);
      return;
    }
    try {
      const res = await transport.rpc<{ secret: string }>("assistant.secret_reveal", { id });
      setRevealedMap((cur) => ({ ...cur, [id]: res.secret }));
      const existing = revealTimersRef.current.get(id);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        setRevealedMap((cur) => {
          const next = { ...cur };
          delete next[id];
          return next;
        });
        revealTimersRef.current.delete(id);
      }, 15_000);
      revealTimersRef.current.set(id, timer);
    } catch (err) {
      onNotify((err as Error).message, "error");
    }
  };

  const handleCopySecret = async (id: string): Promise<void> => {
    try {
      const plain = revealedMap[id] ?? (await transport.rpc<{ secret: string }>("assistant.secret_reveal", { id })).secret;
      await navigator.clipboard.writeText(plain);
      onNotify(L("已复制密钥至剪贴板", "Secret copied to clipboard"), "info");
    } catch (err) {
      onNotify((err as Error).message, "error");
    }
  };

  const handleCommitSecretMeta = async (id: string): Promise<void> => {
    try {
      await transport.rpc("assistant.secret_update_meta", {
        id,
        ...(editSecretName.trim() ? { name: editSecretName.trim() } : {}),
        tags: parseTagsInput(editSecretTags),
      });
      setEditingSecretId(null);
      await loadSecrets();
    } catch (err) {
      onNotify((err as Error).message, "error");
    }
  };

  const handleDeleteSecret = async (id: string): Promise<void> => {
    try {
      await transport.rpc("assistant.secret_delete", { id });
      await loadSecrets();
    } catch (err) {
      onNotify((err as Error).message, "error");
    }
  };

  const handleSaveMemory = async (): Promise<void> => {
    if (!newMemTitle.trim() || !newMemContent.trim()) {
      onNotify(L("请填写记忆标题与内容", "Title and content are required"), "warn");
      return;
    }
    try {
      await transport.rpc("assistant.memory_save", {
        title: newMemTitle.trim(),
        content: newMemContent.trim(),
        category: newMemCategory,
        tags: parseTagsInput(newMemTags),
        pinned: newMemPinned,
      });
      setNewMemTitle("");
      setNewMemContent("");
      setNewMemTags("");
      setAddingMemory(false);
      onNotify(L("已存入助手全局记忆库", "Saved to Assistant Memory Vault"), "info");
      await loadMemories();
    } catch (err) {
      onNotify((err as Error).message, "error");
    }
  };

  const handleToggleMemoryPin = async (item: AssistantMemoryView): Promise<void> => {
    try {
      await transport.rpc("assistant.memory_update", { id: item.id, pinned: !item.pinned });
      await loadMemories();
    } catch (err) {
      onNotify((err as Error).message, "error");
    }
  };

  const handleToggleMemoryEnabled = async (item: AssistantMemoryView): Promise<void> => {
    try {
      await transport.rpc("assistant.memory_update", { id: item.id, enabled: !item.enabled });
      await loadMemories();
    } catch (err) {
      onNotify((err as Error).message, "error");
    }
  };

  const handleDeleteMemory = async (id: string): Promise<void> => {
    try {
      await transport.rpc("assistant.memory_delete", { id });
      await loadMemories();
    } catch (err) {
      onNotify((err as Error).message, "error");
    }
  };

  const sourceBadgeLabel = (src: SecretVaultEntryView["source"]): string => {
    if (src === "auto_detected") return L("自动捕获", "Auto");
    if (src === "assistant") return L("助手归档", "AI");
    return L("手动", "Manual");
  };

  return (
    <section
      className="assistant-vault-panel"
      data-testid="assistant-vault-panel"
      aria-label={L("助手记忆库与全局密钥库", "Assistant Memory & Global Secret Vault")}
    >
      <header className="assistant-vault-head">
        <div className="assistant-vault-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "secrets"}
            className={`assistant-vault-tab ${tab === "secrets" ? "active" : ""}`}
            data-testid="assistant-vault-tab-secrets"
            onClick={() => setTab("secrets")}
          >
            <IconLock size={12} />
            <span>{L("全局密钥库", "Secret Vault")}</span>
            <span className="assistant-vault-count mono">{secrets.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "memory"}
            className={`assistant-vault-tab ${tab === "memory" ? "active" : ""}`}
            data-testid="assistant-vault-tab-memory"
            onClick={() => setTab("memory")}
          >
            <UiIcon name="book-open" size={12} />
            <span>{L("助手记忆库", "Memory Vault")}</span>
            <span className="assistant-vault-count mono">{memories.length}</span>
          </button>
        </div>
        <button
          type="button"
          className="icon-btn lite"
          aria-label={L("关闭记忆与密钥库", "Close Vault Panel")}
          onClick={onClose}
        >
          <IconClose size={13} />
        </button>
      </header>

      {errorText && <div className="assistant-vault-err">{errorText}</div>}

      {tab === "secrets" ? (
        <div className="assistant-vault-body">
          <div className="assistant-vault-toolbar">
            <label className="assistant-vault-toggle">
              <input
                type="checkbox"
                checked={autoCapture}
                data-testid="assistant-secret-autocapture-toggle"
                onChange={() => void toggleAutoCapture()}
              />
              <span>{L("自动识别并加密收存对话密钥", "Auto-detect & encrypt chat secrets")}</span>
            </label>
            <button
              type="button"
              className="btn tiny"
              data-testid="assistant-secret-add-toggle"
              onClick={() => setAddingSecret((v) => !v)}
            >
              <IconPlus size={11} /> {L("添加", "Add")}
            </button>
          </div>

          <input
            type="text"
            className="assistant-vault-search"
            value={secretQuery}
            onChange={(e) => setSecretQuery(e.target.value)}
            placeholder={L("搜索名称、厂商或标签…", "Filter by name, provider, or tag…")}
          />

          {addingSecret && (
            <div className="assistant-vault-form" data-testid="assistant-secret-form">
              <input
                type="password"
                value={newSecretValue}
                onChange={(e) => setNewSecretValue(e.target.value)}
                placeholder={L("粘贴密钥原文（AES-256-GCM 本地加密）", "Paste secret value (AES-256-GCM encrypted)")}
              />
              <div className="assistant-vault-form-row">
                <input
                  type="text"
                  value={newSecretName}
                  onChange={(e) => setNewSecretName(e.target.value)}
                  placeholder={L("名称（留空自动标注）", "Name (auto if empty)")}
                />
                <input
                  type="text"
                  value={newSecretProvider}
                  onChange={(e) => setNewSecretProvider(e.target.value)}
                  placeholder={L("厂商（如 openai / github）", "Provider (optional)")}
                />
              </div>
              <input
                type="text"
                value={newSecretTags}
                onChange={(e) => setNewSecretTags(e.target.value)}
                placeholder={L("标签（逗号或空格分隔）", "Tags (comma/space separated)")}
              />
              <input
                type="text"
                value={newSecretNote}
                onChange={(e) => setNewSecretNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                    e.preventDefault();
                    void handleSaveSecret();
                  }
                }}
                placeholder={L("用途备注（可选）", "Usage note (optional)")}
              />
              <div className="assistant-vault-form-actions">
                <button type="button" className="btn tiny" onClick={() => setAddingSecret(false)}>
                  {L("取消", "Cancel")}
                </button>
                <button type="button" className="btn tiny primary" onClick={() => void handleSaveSecret()}>
                  {L("加密保存", "Encrypt & Save")}
                </button>
              </div>
            </div>
          )}

          <div className="assistant-vault-list">
            {loading && secrets.length === 0 ? (
              <p className="hint">{L("加载中…", "Loading…")}</p>
            ) : secrets.length === 0 ? (
              <p className="hint">
                {L(
                  "全局密钥库暂无条目。直接在对话中贴入 API Key 会自动脱敏标注入库，也可点右上角手动添加。",
                  "No secrets stored yet. Pasted keys in chat are auto-annotated & encrypted here, or add one manually.",
                )}
              </p>
            ) : (
              secrets.map((entry) => {
                const isEditing = editingSecretId === entry.id;
                const revealed = revealedMap[entry.id];
                return (
                  <div key={entry.id} className="assistant-vault-card" data-testid={`secret-card-${entry.id}`}>
                    <div className="assistant-vault-card-head">
                      <b className="assistant-vault-card-title">{entry.name}</b>
                      <span className="assistant-vault-pill">{entry.provider}</span>
                      <span className="assistant-vault-pill muted">{sourceBadgeLabel(entry.source)}</span>
                    </div>
                    <div className="assistant-vault-secret-val mono">
                      {revealed ?? entry.maskedValue}
                    </div>
                    {isEditing ? (
                      <div className="assistant-vault-inline-edit">
                        <input
                          type="text"
                          value={editSecretName}
                          onChange={(e) => setEditSecretName(e.target.value)}
                          placeholder={L("名称", "Name")}
                        />
                        <input
                          type="text"
                          value={editSecretTags}
                          onChange={(e) => setEditSecretTags(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                              e.preventDefault();
                              void handleCommitSecretMeta(entry.id);
                            }
                          }}
                          placeholder={L("标签（逗号分隔）", "Tags")}
                        />
                        <div className="assistant-vault-form-actions">
                          <button type="button" className="btn tiny" onClick={() => setEditingSecretId(null)}>
                            {L("取消", "Cancel")}
                          </button>
                          <button type="button" className="btn tiny primary" onClick={() => void handleCommitSecretMeta(entry.id)}>
                            {L("保存标注", "Save Tags")}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        {entry.tags.length > 0 && (
                          <div className="assistant-vault-tags">
                            {entry.tags.map((t) => (
                              <span key={t} className="assistant-vault-tag">#{t}</span>
                            ))}
                          </div>
                        )}
                        {entry.note && <div className="assistant-vault-note">{entry.note}</div>}
                      </>
                    )}
                    <div className="assistant-vault-card-actions">
                      <button
                        type="button"
                        className="icon-btn lite"
                        title={revealed ? L("隐藏明文", "Hide") : L("临时显示（15秒自动遮盖）", "Reveal (15s)")}
                        onClick={() => void handleRevealToggle(entry.id)}
                      >
                        {revealed ? <UiIcon name="eye-off" size={12} /> : <IconEye size={12} />}
                      </button>
                      <button
                        type="button"
                        className="icon-btn lite"
                        title={L("复制密钥", "Copy secret")}
                        onClick={() => void handleCopySecret(entry.id)}
                      >
                        <IconCopy size={12} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn lite"
                        title={L("编辑名称与标签", "Edit name & tags")}
                        onClick={() => {
                          setEditingSecretId(entry.id);
                          setEditSecretName(entry.name);
                          setEditSecretTags(entry.tags.join(", "));
                        }}
                      >
                        <UiIcon name="edit" size={12} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn lite"
                        title={L("删除密钥", "Delete secret")}
                        onClick={() => void handleDeleteSecret(entry.id)}
                      >
                        <IconTrash size={12} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      ) : (
        <div className="assistant-vault-body">
          <div className="assistant-vault-toolbar">
            <div className="assistant-vault-cat-pills">
              <button
                type="button"
                className={`assistant-vault-cat-pill ${memoryCatFilter === "all" ? "active" : ""}`}
                onClick={() => setMemoryCatFilter("all")}
              >
                {L("全部", "All")}
              </button>
              {MEMORY_CATEGORIES.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`assistant-vault-cat-pill ${memoryCatFilter === c.id ? "active" : ""}`}
                  onClick={() => setMemoryCatFilter(c.id)}
                >
                  {L(c.zh, c.en)}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn tiny"
              data-testid="assistant-memory-add-toggle"
              onClick={() => setAddingMemory((v) => !v)}
            >
              <IconPlus size={11} /> {L("记住", "Add")}
            </button>
          </div>

          <input
            type="text"
            className="assistant-vault-search"
            value={memoryQuery}
            onChange={(e) => setMemoryQuery(e.target.value)}
            placeholder={L("搜索助手长期记忆…", "Search persistent assistant memories…")}
          />

          {addingMemory && (
            <div className="assistant-vault-form" data-testid="assistant-memory-form">
              <input
                type="text"
                value={newMemTitle}
                onChange={(e) => setNewMemTitle(e.target.value)}
                placeholder={L("记忆标题（如：回复保持精简）", "Memory title")}
              />
              <textarea
                rows={2}
                value={newMemContent}
                onChange={(e) => setNewMemContent(e.target.value)}
                placeholder={L("具体规则、偏好或常用流程（勿存明文密钥）", "Preference, rule, or workflow (no plaintext secrets)")}
              />
              <div className="assistant-vault-cat-pills">
                {MEMORY_CATEGORIES.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={`assistant-vault-cat-pill ${newMemCategory === c.id ? "active" : ""}`}
                    onClick={() => setNewMemCategory(c.id)}
                  >
                    {L(c.zh, c.en)}
                  </button>
                ))}
              </div>
              <div className="assistant-vault-form-row">
                <input
                  type="text"
                  value={newMemTags}
                  onChange={(e) => setNewMemTags(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                      e.preventDefault();
                      void handleSaveMemory();
                    }
                  }}
                  placeholder={L("标签（可选）", "Tags (optional)")}
                />
                <label className="assistant-vault-toggle">
                  <input
                    type="checkbox"
                    checked={newMemPinned}
                    onChange={(e) => setNewMemPinned(e.target.checked)}
                  />
                  <span>{L("置顶常驻", "Pin")}</span>
                </label>
              </div>
              <div className="assistant-vault-form-actions">
                <button type="button" className="btn tiny" onClick={() => setAddingMemory(false)}>
                  {L("取消", "Cancel")}
                </button>
                <button type="button" className="btn tiny primary" onClick={() => void handleSaveMemory()}>
                  {L("保存记忆", "Save Memory")}
                </button>
              </div>
            </div>
          )}

          <div className="assistant-vault-list">
            {loading && memories.length === 0 ? (
              <p className="hint">{L("加载中…", "Loading…")}</p>
            ) : memories.length === 0 ? (
              <p className="hint">
                {L(
                  "助手记忆库为空。对话中直接说「记住我的偏好…」或点击上方按钮即可跨项目永久保存，置顶条目会自动注入后续每次对话。",
                  "Memory vault is empty. Ask the assistant to remember preferences or add one here; pinned items auto-inject into future turns.",
                )}
              </p>
            ) : (
              memories.map((item) => {
                const catLabel = MEMORY_CATEGORIES.find((c) => c.id === item.category);
                return (
                  <div
                    key={item.id}
                    className={`assistant-vault-card ${item.enabled ? "" : "is-disabled"}`}
                    data-testid={`memory-card-${item.id}`}
                  >
                    <div className="assistant-vault-card-head">
                      <b className="assistant-vault-card-title">{item.title}</b>
                      <span className="assistant-vault-pill">
                        {catLabel ? L(catLabel.zh, catLabel.en) : item.category}
                      </span>
                      {item.pinned && <span className="assistant-vault-pill accent">{L("置顶", "Pinned")}</span>}
                    </div>
                    <div className="assistant-vault-mem-body">{item.content}</div>
                    {item.tags.length > 0 && (
                      <div className="assistant-vault-tags">
                        {item.tags.map((t) => (
                          <span key={t} className="assistant-vault-tag">#{t}</span>
                        ))}
                      </div>
                    )}
                    <div className="assistant-vault-card-actions">
                      <button
                        type="button"
                        className={`icon-btn lite ${item.pinned ? "active" : ""}`}
                        title={item.pinned ? L("取消置顶", "Unpin") : L("置顶为核心记忆", "Pin to prompt")}
                        onClick={() => void handleToggleMemoryPin(item)}
                      >
                        <IconPin size={12} />
                      </button>
                      <button
                        type="button"
                        className="btn tiny ghost"
                        onClick={() => void handleToggleMemoryEnabled(item)}
                      >
                        {item.enabled ? L("已启用", "Active") : L("已停用", "Muted")}
                      </button>
                      <button
                        type="button"
                        className="icon-btn lite"
                        title={L("删除记忆", "Delete memory")}
                        onClick={() => void handleDeleteMemory(item.id)}
                      >
                        <IconTrash size={12} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </section>
  );
}
