import type { NodeConfig, NodeKnowledgeAccessConfig, NodeKnowledgeAccessMode } from "../types.ts";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";

export const VAULT_BUILTIN_TOOL_IDS = [
  "vault_tree",
  "vault_search",
  "vault_outline",
  "vault_read",
  "vault_write",
  "vault_append",
  "vault_kv_set",
] as const;

export const KNOWLEDGE_BUILTIN_TOOL_IDS = [
  "kb_catalog",
  "kb_open_book",
  "kb_search",
  "kb_read_entry",
  "kb_record",
  "kb_click_anchor",
  "kb_run_recipe",
] as const;

export interface NodeKnowledgeAccessFieldProps {
  toolMode: NodeConfig["toolMode"] | undefined;
  value: NodeKnowledgeAccessConfig | undefined;
  locale: LocaleId;
  onChange: (next: NodeKnowledgeAccessConfig | undefined) => void;
}

const ACCESS_OPTIONS: ReadonlyArray<{
  id: NodeKnowledgeAccessMode;
  zh: string;
  en: string;
}> = [
  { id: "readwrite", zh: "可读写", en: "Read/Write" },
  { id: "readonly", zh: "仅只读", en: "Read-only" },
  { id: "off", zh: "关闭", en: "Off" },
];

export function resolveUiKnowledgeMode(
  configured: NodeKnowledgeAccessMode | undefined,
  toolMode: NodeConfig["toolMode"] | undefined,
): NodeKnowledgeAccessMode {
  if (toolMode === "none" || configured === "off") return "off";
  if (configured === "readonly" || toolMode === "readonly") return "readonly";
  return "readwrite";
}

export function NodeKnowledgeAccessField({
  toolMode,
  value,
  locale,
  onChange,
}: NodeKnowledgeAccessFieldProps) {
  if (toolMode === "none") return null;

  const isNodeReadOnly = toolMode === "readonly";
  const vaultMode = resolveUiKnowledgeMode(value?.vault, toolMode);
  const kbMode = resolveUiKnowledgeMode(value?.knowledgeLibrary, toolMode);

  const updateKey = (key: keyof NodeKnowledgeAccessConfig, nextMode: NodeKnowledgeAccessMode) => {
    const next: NodeKnowledgeAccessConfig = { ...(value ?? {}), [key]: nextMode };
    // 若两项均回归默认（跟随 toolMode），清理为 undefined 保持 graph.json 简洁
    const defaultMode: NodeKnowledgeAccessMode = isNodeReadOnly ? "readonly" : "readwrite";
    if (next.vault === defaultMode) delete next.vault;
    if (next.knowledgeLibrary === defaultMode) delete next.knowledgeLibrary;
    onChange(Object.keys(next).length > 0 ? next : undefined);
  };

  const rows: ReadonlyArray<{
    key: keyof NodeKnowledgeAccessConfig;
    testId: string;
    title: string;
    toolsHint: string;
    active: NodeKnowledgeAccessMode;
  }> = [
    {
      key: "vault",
      testId: "inspector-knowledge-vault",
      title: pickLocale(locale, "记忆仓库（Vault）", "Memory Vault"),
      toolsHint: "vault_tree / search / outline / read" + (vaultMode === "readwrite" ? " / write" : ""),
      active: vaultMode,
    },
    {
      key: "knowledgeLibrary",
      testId: "inspector-knowledge-kb",
      title: pickLocale(locale, "知识图书馆（KB）", "Knowledge Library (KB)"),
      toolsHint: "kb_catalog / open_book / search / read" + (kbMode === "readwrite" ? " / record" : ""),
      active: kbMode,
    },
  ];

  return (
    <div className="field schema-field" data-testid="inspector-knowledge-access" style={{ display: "grid", gap: 6 }}>
      <span className="field-label">
        {pickLocale(locale, "知识库与记忆工具套件（内置按需拉取）", "Knowledge & Memory Tool Kits (Pull on Demand)")}
      </span>
      <div style={{ display: "grid", gap: 6 }}>
        {rows.map((row) => (
          <div
            key={row.key}
            data-testid={row.testId}
            style={{
              display: "grid",
              gap: 4,
              padding: "7px 9px",
              borderRadius: 8,
              border: "1px solid var(--border)",
              background: "var(--surface-2)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-1)" }}>{row.title}</span>
              <div className="seg-control cols-3" role="group" aria-label={row.title} style={{ minWidth: 168 }}>
                {ACCESS_OPTIONS.map((opt) => {
                  const disabled = isNodeReadOnly && opt.id === "readwrite";
                  const selected = row.active === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={disabled}
                      aria-pressed={selected}
                      data-testid={`${row.testId}-${opt.id}`}
                      className={`seg-btn ${selected ? "active" : ""}`}
                      onClick={() => updateKey(row.key, opt.id)}
                    >
                      {pickLocale(locale, opt.zh, opt.en)}
                    </button>
                  );
                })}
              </div>
            </div>
            <span className="mono" style={{ fontSize: 10.5, color: "var(--text-2)" }}>
              {row.active === "off"
                ? pickLocale(locale, "已关闭（不挂载工具、不注入馆址指引）", "Disabled (no tools or signpost injected)")
                : row.toolsHint}
            </span>
          </div>
        ))}
      </div>
      <span className="subtle" style={{ fontSize: 10.5, lineHeight: 1.45 }}>
        {pickLocale(
          locale,
          "配合上游「知识库 / 文件柜节点」传来的 fileId:// 或 bookId 索引按需精读正文；节点为只读模式时自动锁定为仅只读。",
          "Pairs with upstream Knowledge / Cabinet nodes (which push compact fileId:// or bookId indexes) to pull full sections on demand.",
        )}
      </span>
    </div>
  );
}
