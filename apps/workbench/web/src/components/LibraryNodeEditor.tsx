import { useEffect, useState } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import type { KnowledgeNodeConfig } from "../types.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { CalciteSelect } from "./CalciteUi.tsx";
import { UiIcon } from "./icons.tsx";
import type { VaultCabinetView } from "./vault-catalog.ts";

interface EditorProps {
  config: Partial<KnowledgeNodeConfig>;
  transport: DaemonTransport;
  onChange(patch: Partial<KnowledgeNodeConfig>): void;
}

function useCabinets(transport: DaemonTransport, scoped: boolean) {
  const [cabinets, setCabinets] = useState<VaultCabinetView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!scoped) return;
    let active = true;
    setFailed(false);
    setCabinets(null);
    void transport.rpc<{ cabinets?: VaultCabinetView[] }>("vault.tree", {}).then(tree => {
      if (!active) return;
      if (!Array.isArray(tree.cabinets)) setFailed(true);
      else setCabinets(tree.cabinets);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [transport, scoped, refresh]);

  return { cabinets, failed, setRefresh };
}

export function CabinetMountField({transport, value = [], onChange, vaultEnabled, writable}: {
  writable?: boolean;
  transport: DaemonTransport;
  vaultEnabled: boolean;
  value?: string[];
  onChange(ids: string[]): void;
}) {
  const [locale] = useLocale();
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);
  const [open, setOpen] = useState(false);
  const {cabinets, failed, setRefresh} = useCabinets(transport, open);
  const available = cabinets?.filter(c => !value.includes(c.id));
  return <details className="field schema-field" data-testid="inspector-cabinet-mounts"
    onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="field-label" style={{cursor:"pointer",display:"flex",alignItems:"center",gap:6}}>
      <UiIcon name={open ? "chevron-down" : "chevron-right"} size={12} />
      <span>{L("长期挂载文件柜", "Mounted cabinets")} · {value.length}</span>
    </summary>
    {open && <div style={{display:"grid",gap:8,paddingBlock:8,minWidth:0,overflowWrap:"anywhere"}}>
      <span>{writable
        ? L("指挥官在治理回合可读写挂载柜。仅供查阅时，请将下方记忆仓库设为只读。", "The commander can edit mounted cabinets during governance turns. Set Memory Vault to read-only to prevent edits.")
        : vaultEnabled
        ? L("挂载只读，不启动上游。如需限制到所选柜，请关闭下方的记忆仓库（Vault）访问。", "Read on demand without running upstream nodes. Disable Memory Vault below to restrict access to these cabinets.")
        : L("挂载的柜仍可按需只读，不启动上游。", "Mounted cabinets remain readable on demand without running upstream nodes.")}</span>
      {value.map(id => {
        const cabinet = cabinets?.find(c => c.id === id);
        const name = cabinet?.title ?? id;
        return <div key={id} style={{display:"flex",gap:8,alignItems:"center",justifyContent:"space-between"}}>
          <div>
            <strong>{name}</strong>
            {cabinet && <div>{[cabinet.category,cabinet.graphId,cabinet.folder].filter(Boolean).join(" · ")}</div>}
            {cabinets && !cabinet && <div role="alert">{L("柜已失效，请解除后重新选择。","Cabinet unavailable. Remove it and choose again.")}</div>}
          </div>
          <button type="button" className="btn tiny" aria-label={L("解除挂载 ", "Unmount ")+name}
            onClick={() => onChange(value.filter(v => v !== id))}>{L("解除", "Unmount")}</button>
        </div>;
      })}
      {failed && <span role="alert">{L("无法读取文件柜，请检查引擎连接后刷新。", "Check the engine connection and refresh the list.")}</span>}
      {available && (available.length ? <CalciteSelect
        testId="inspector-add-cabinet" ariaLabel={L("挂载文件柜", "Mount cabinet")}
        value="" placeholder={L("选择文件柜…", "Choose a cabinet…")}
        options={available.map(c => ({value:c.id,label:c.title,hint:[c.category,c.graphId,c.folder].filter(Boolean).join(" · ")}))}
        onValueChange={id => { if (available.some(c => c.id === id)) onChange([...value,id]); }} />
        : <span role="status">{cabinets?.length ? L("已全部挂载", "All cabinets mounted") :
          L("请先在知识图书馆创建文件柜。", "Create a cabinet in the Knowledge Library first.")}</span>)}
      <button type="button" className="btn tiny" disabled={!cabinets && !failed} onClick={() => setRefresh(n => n+1)}>
        {!cabinets && !failed ? L("读取中…","Loading…") : L("刷新列表", "Refresh")}
      </button>
    </div>}
  </details>;
}

export function LibraryNodeEditor({ config, transport, onChange }: EditorProps) {
  const [locale] = useLocale();
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);
  const scoped = config.storeKind === "cabinet";
  const { cabinets, failed, setRefresh } = useCabinets(transport, scoped);
  const selected = cabinets?.find(c => c.id === config.cabinetId);
  const loading = !cabinets && !failed;
  return (
    <div className="field schema-field" data-testid="inspector-library-editor" style={{ display: "grid", gap: 9, minWidth: 0 }}>
      {scoped && <>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <span className="field-label">{L("关联文件柜", "Linked cabinet")}</span>
          <button type="button" className="btn tiny" disabled={loading} onClick={() => setRefresh(n => n + 1)}>
            {loading ? L("读取中…", "Loading…") : L("刷新列表", "Refresh")}
          </button>
        </div>
        {failed && <span role="alert">{L("文件柜列表加载失败，请检查引擎连接和版本后刷新。", "Couldn't load cabinets. Check engine connection and version, then refresh.")}</span>}
        {cabinets && cabinets.length === 0 && <span role="status">
          {L("请先在知识图书馆创建文件柜，再刷新列表。", "Create a cabinet in the Knowledge Library, then refresh.")}
        </span>}
        {cabinets && !!config.cabinetId && !selected && <span role="alert">
          {L("原文件柜不可用，请重新选择。", "The previous cabinet is unavailable. Choose another.")}
        </span>}
        {cabinets && cabinets.length > 0 && <CalciteSelect
          testId="inspector-cabinet-id"
          ariaLabel={L("选择文件柜", "Choose cabinet")}
          value={selected?.id ?? ""}
          placeholder={L("选择文件柜", "Choose cabinet")}
          options={cabinets.map(c => ({ value: c.id, label: c.title, hint: [c.category, c.graphId, c.folder].filter(Boolean).join(" · ") }))}
          onValueChange={id => {
            const cabinet = cabinets.find(c => c.id === id);
            if (cabinet) onChange({ cabinetId: id, cabinetTitle: cabinet.title });
          }}
        />}
        {selected && <div style={{ overflowWrap: "anywhere", color: "var(--text-2)" }}>
          {[selected.category, selected.graphId, selected.folder].filter(Boolean).join(" · ")}
          {selected.summary && <div>{selected.summary}</div>}
        </div>}
      </>}
      <span>{scoped
        ? L("只检索所选文件柜。未输入查询时返回文件目录。", "Search this cabinet only. An empty query lists files.")
        : L("检索馆藏文档和知识专著。未输入查询时返回目录。", "Search documents and knowledge books. An empty query lists the catalog.")}</span>
      <label className="field-label">{L("最多返回条数", "Result count")}
        <input key={config.topK} type="number" min={1} step={1} defaultValue={config.topK ?? 8}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur();
          }}
          onBlur={event => {
            const input = event.currentTarget;
            const n = input.valueAsNumber;
            if (Number.isSafeInteger(n) && n > 0) {
              if (n !== config.topK) onChange({ topK: n });
            } else input.value = String(config.topK ?? 8);
          }} />
      </label>
    </div>
  );
}
