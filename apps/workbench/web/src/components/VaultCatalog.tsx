import { useEffect, useRef, useState } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import { useLocale, pickLocale } from "../lib/i18n.ts";
import type { VaultFileMetaView } from "./VaultWorkspacePage.tsx";
import { type Catalog, type CatalogFolder, type VaultCabinetView, folderPaths, groupCabinets } from "./vault-catalog.ts";
import { IconPlus, UiIcon } from "./icons.tsx";
import { VaultRelations } from "./VaultRelations.tsx";
import { CalciteSelect } from "./CalciteUi.tsx";
import "./vault-catalog.css";

function useLabels() {
  const [locale] = useLocale();
  return (zh: string, en: string) => pickLocale(locale, zh, en);
}

interface NavigatorProps {
  catalog: Catalog;
  current: string;
  filtered: boolean;
  onFolder: (folder: string) => void;
  onFile: (file: VaultFileMetaView) => void;
}

function FileRow({ file, open, selected, detail }: {
  file: VaultFileMetaView;
  open: NavigatorProps["onFile"];
  selected?: boolean;
  detail?: string;
}) {
  const subtitle = detail ?? (file.name !== file.title ? file.name : "");
  return (
    <button type="button" className={`vault-file-row ${selected ? "active" : ""}`} title={file.path}
      data-testid={detail ? undefined : `vault-file-${file.path}`} onClick={() => open(file)}>
      <span className={`vault-fmt-badge is-${file.format}`}>{file.format.toUpperCase()}</span>
      <span className="vault-file-title">{file.title || file.name}
        {subtitle && <small>{subtitle}</small>}
      </span>
      {file.tier !== "active" && <span className={`vault-tier-dot is-${file.tier}`} />}
    </button>
  );
}

export function CatalogTree(props: NavigatorProps & { selected?: string }) {
  const [folded, setFolded] = useState(new Map<string, boolean>());
  useEffect(() => {
    setFolded(new Map(folderPaths(props.current).map(path => [path, false])));
  }, [props.current, props.filtered]);
  const items = (parent: CatalogFolder): React.ReactNode => (
    <>
      {parent.folders.map(folder => {
        if (props.filtered && !folder.count) return null;
        const collapsed = folded.get(folder.path) ?? !props.filtered;
        return (
          <div className="vault-folder-group" key={folder.path}>
            <button type="button" className="vault-folder-row" aria-expanded={!collapsed}
              title={folder.path} aria-current={folder.path === props.current ? "location" : undefined}
              onClick={() => {
                if (collapsed || (props.selected && folder.path !== props.current)) props.onFolder(folder.path);
                setFolded(prev => new Map(prev).set(folder.path, !collapsed));
              }}>
              <UiIcon name={collapsed ? "chevron-right" : "chevron-down"} size={12} />
              <UiIcon name={folder.cabinet ? "archive" : collapsed ? "folder" : "folder-open"} size={13} />
              <span className="vault-folder-name">{folder.cabinet?.title || folder.name}</span>
              <span className="vault-folder-count">{folder.count}</span>
            </button>
            {!collapsed && <div className="vault-folder-children">{items(folder)}</div>}
          </div>
        );
      })}
      {parent.files.map(file => <FileRow key={file.path} file={file} selected={props.selected === file.path} open={props.onFile} />)}
    </>
  );
  return <div className="vault-nested-tree">{items(props.catalog.root)}</div>;
}

export function CopyReference({ value, label }: { value: string; label: string }) {
  const L = useLabels();
  const [status, setStatus] = useState<"copied" | "manual" | null>(null);
  useEffect(() => { setStatus(null); }, [value]);
  useEffect(() => {
    if (status !== "copied") return;
    const timer = setTimeout(() => setStatus(null), 2000);
    return () => clearTimeout(timer);
  }, [status]);
  return (
    <>
      <button type="button" className="btn small" title={value} onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setStatus("copied");
        } catch {
          setStatus("manual");
        }
      }}>
        <UiIcon name="copy" size={12} /> {status === "copied" ? L("已复制", "Copied") : label}
      </button>
      {status === "manual" && <label className="vc-manual-copy">
        {L("请手动复制", "Copy manually")}
        <input className="input" readOnly value={value} autoFocus onFocus={e => e.target.select()} />
      </label>}
    </>
  );
}

function CabinetForm({ transport, initial, onCancel, onSaved }: {
  transport: DaemonTransport;
  initial: string;
  onCancel: () => void;
  onSaved: (folder: string) => Promise<void>;
}) {
  const L = useLabels();
  const [pending, setPending] = useState(false);
  const [template, setTemplate] = useState("empty");
  const [failed, setFailed] = useState(false);
  return (
    <form className="vc-form" data-testid="vault-new-cabinet-form" onSubmit={async event => {
      event.preventDefault();
      if (pending) return;
      const data = new FormData(event.currentTarget);
      const field = (key: string) => String(data.get(key) ?? "").trim();
      const folder = field("folder").replaceAll("\\", "/").replace(/\/+$/, "");
      const category = field("category") || (template === "headquarters" ? L("总指挥部档案","Headquarters") :
        template === "jurisdiction" ? L("辖区档案","Jurisdiction") : "");
      if (!folder || !category) { setFailed(true); return; }
      setPending(true);
      setFailed(false);
      try {
        await transport.rpc("vault.mkdir", {
          ...(template !== "empty" ? {template} : {}),
          folder,
          cabinet: {
            title: field("title") || folder.split("/").pop(),
            category,
            ...(field("graph") ? { graphId: field("graph") } : {}),
            ...(field("summary") ? { summary: field("summary") } : {}),
          },
        });
        await onSaved(folder);
      } catch {
        setFailed(true);
      } finally {
        setPending(false);
      }
    }}>
      <h3>{initial ? L("将目录设为文件柜", "Use folder as cabinet") : L("新建文件柜", "New cabinet")}</h3>
      <p>{L("输入新目录或已有目录的路径。已有文件会留在原处。", "Enter a new or existing folder path. Its files stay in place.")}</p>
      <fieldset disabled={pending}>
        <label>{L("目录路径", "Folder path")}<input autoFocus required name="folder" className="input" defaultValue={initial} placeholder={L("例：方解石/研发", "e.g. Calcite/Engineering")} /></label>
        <label>{L("文件柜名称", "Cabinet name")}<input name="title" className="input" placeholder={L("默认使用目录名", "Defaults to folder name")} /></label>
        <div className="vc-summary">
          <CalciteSelect ariaLabel={L("档案模板","Archive template")} testId="vault-archive-template"
            value={template} onValueChange={setTemplate} options={[
              {value:"empty",label:L("不添加模板","No template")},
              {value:"headquarters",label:L("总指挥部档案","Headquarters archive"),hint:L("目标、决策、进展与交付","Goals, decisions, progress and delivery")},
              {value:"jurisdiction",label:L("辖区档案","Jurisdiction archive"),hint:L("计划、日志、问题与经验","Plan, journal, issues and lessons")},
            ]}/>
          {template !== "empty" && <p>{L("仅补齐缺少的文档，保留同名文件。","Only missing documents will be added. Existing files are preserved.")}</p>}
        </div>
        <label>{L("类别", "Category")}<input required={template==="empty"} name="category" className="input"
          placeholder={template==="empty" ? L("例：研发记录", "e.g. Research") : L("默认沿用模板名称","Defaults to template name")} /></label>
        <label>{L("所属产线 ID", "Pipeline ID")}<input name="graph" className="input" placeholder={L("可选", "Optional")} /></label>
        <label className="vc-summary">{L("用途说明", "Description")}<input name="summary" className="input" placeholder={L("可选", "Optional")} /></label>
      </fieldset>
      {failed && <p role="alert">{L("建柜失败，请检查目录路径、类别和连接，并确认目录尚未设为文件柜。", "Could not create cabinet. Check the path, category, connection and whether this folder is already a cabinet.")}</p>}
      <div className="vc-actions">
        <button type="button" disabled={pending} className="btn small" onClick={onCancel}>{L("取消", "Cancel")}</button>
        <button type="submit" disabled={pending} className="btn small primary">{pending ? L("保存中…", "Saving…") : L("创建文件柜", "Create cabinet")}</button>
      </div>
    </form>
  );
}

type Tab = "folders" | "graphId" | "category" | "relations" | "organize";
export function VaultCatalog(props: NavigatorProps & {
  transport: DaemonTransport;
  onSaved: (folder: string) => Promise<void>;
  onCreate: (folder: string, kind: "folder" | "file") => void;
  onClear: () => void;
}) {
  const L = useLabels();
  const { catalog, filtered } = props;
  const [tab, setTab] = useState<Tab>("folders");
  const [creating, setCreating] = useState<string | null>(null);
  const rail = useRef<HTMLDivElement>(null);
  const path = catalog.paths.has(props.current) ? props.current : "";
  const trail = folderPaths(path).map(p => catalog.paths.get(p)!);
  const active = trail.at(-1)!;
  const owner = [...trail].reverse().find(f => f.cabinet)?.cabinet;
  useEffect(() => { setTab("folders"); }, [props.current]);
  useEffect(() => {
    const columns = rail.current;
    if (!columns) return;
    const reveal = () => { columns.scrollLeft = columns.scrollWidth; };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(columns);
    return () => observer.disconnect();
  }, [tab, path, creating]);

  const showCabinets = (cabinets: VaultCabinetView[]) => cabinets.map(c =>
    <button key={c.id} className="vault-folder-row vc-cabinet" type="button" title={c.folder}
      onClick={() => { setTab("folders"); props.onFolder(c.folder); }}>
      <UiIcon name="archive" size={16} />
      <span className="vault-folder-name">{c.title}<small>{[c.category, c.graphId, c.folder].filter(Boolean).join(" · ")}</small></span>
      <span className="vault-folder-count">{catalog.paths.get(c.folder)?.count}</span>
      <UiIcon name="chevron-right" size={12} />
    </button>);

  if (creating !== null) return (
    <main className="vc-browser">
      <CabinetForm transport={props.transport} initial={creating} onCancel={() => setCreating(null)}
        onSaved={async folder => {
          await props.onSaved(folder);
          setCreating(null);
          setTab("folders");
        }} />
    </main>
  );
  return (
    <main className="vc-browser" data-testid="vault-catalog">
      <div className="vc-top">
        <div className="vc-actions">
          {([["folders", L("全部目录", "Folders")], ["graphId", L("按产线", "Pipelines")], ["category", L("按类别", "Categories")],
            ["relations", L("关系", "Relations")], ["organize", L("整理", "Organize")]] as const).map(([key, text]) =>
            <button type="button" className="vc-tab" aria-pressed={tab === key} key={key} onClick={() => setTab(key)}>{text}</button>)}
        </div>
        <button type="button" className="btn small primary" data-testid="vault-new-cabinet-btn" onClick={() => setCreating("")}>
          <IconPlus size={12} /> {L("新建文件柜", "New cabinet")}
        </button>
      </div>
      {filtered && <div className="vc-actions vc-filtered">
        {L("当前仅显示匹配的文件", "Showing matching files only")}
        <button className="btn small" type="button" onClick={props.onClear}>{L("清除筛选", "Clear filters")}</button>
      </div>}
      {tab === "relations" ? (
        <VaultRelations transport={props.transport} cabinets={catalog.cabinets} open={folder=>{
          if (filtered) props.onClear();
          setTab("folders");
          props.onFolder(folder);
        }} />
      ) : tab === "folders" ? (
        <>
          <nav className="vc-trail" aria-label={L("目录路径", "Path")}>
            {trail.map(folder =>
              <button type="button" className="vc-tab" key={folder.path} title={folder.path}
                aria-current={folder === active ? "location" : undefined}
                onClick={() => props.onFolder(folder.path)}>
                {folder !== catalog.root && <UiIcon name="chevron-right" size={11} />}
                {folder.cabinet?.title || folder.name || L("馆藏", "Library")}
              </button>)}
          </nav>
          {owner && <div className="vc-owner">
            <div><strong>{owner.title}</strong> · {[owner.category, owner.graphId].filter(Boolean).join(" · ")}
              {owner.summary && <p>{owner.summary}</p>}
            </div>
            <CopyReference label={L("复制文件柜引用", "Copy cabinet reference")} value={"cabinetId://" + owner.id} />
          </div>}
          <div className="vc-columns" ref={rail}>
            {trail.map((folder, i) => (
              <section key={folder.path} className="vc-column">
                <h3><span>{folder.name || L("全部目录", "Folders")}</span><small>{folder.count}</small></h3>
                {folder.folders.filter(f => !filtered || f.count).map(f => (
                  <button key={f.path} className="vault-folder-row" type="button" title={f.path}
                    aria-pressed={trail[i + 1] === f} onClick={() => props.onFolder(f.path)}>
                    <UiIcon name={f.cabinet ? "archive" : "folder"} size={14} />
                    <span className="vault-folder-name">{f.cabinet?.title || f.name}</span>
                    <span className="vault-folder-count">{f.count}</span>
                    <UiIcon name="chevron-right" size={12} />
                  </button>
                ))}
                {folder.files.map(file => <FileRow key={file.path} file={file} detail={file.name} open={props.onFile} />)}
                {!folder.count && (filtered || !folder.folders.length) && <p>{filtered ? L("没有匹配的文件", "No matches") : L("空目录", "Empty folder")}</p>}
              </section>
            ))}
          </div>
          <div className="vc-bottom vc-actions">
            <button type="button" className="btn small" onClick={() => props.onCreate(path, "file")}>{L("新建文件", "New file")}</button>
            <button type="button" className="btn small" onClick={() => props.onCreate(path, "folder")}>{L("新建子目录", "New folder")}</button>
            {path && !active.cabinet && <button type="button" className="btn small" onClick={() => setCreating(path)}>{L("设为文件柜", "Use as cabinet")}</button>}
          </div>
        </>
      ) : (
        <div className="vc-groups">
          {tab === "organize" ? (
            <>
              {!filtered && <>
                <h3>{L("空文件柜", "Empty cabinets")} · {catalog.empty.length}</h3>
                {showCabinets(catalog.empty)}
              </>}
              <h3>{L("未归入文件柜", "Outside cabinets")} · {catalog.unfiled.length}</h3>
              {catalog.unfiled.map(file =>
                <div className="vc-unfiled" key={file.path}>
                  <FileRow file={file} detail={file.path} open={props.onFile} />
                  {file.folder && <button type="button" className="btn small" title={file.folder} onClick={() => setCreating(file.folder)}>
                    {L("目录设为柜", "Use folder as cabinet")}
                  </button>}
                </div>)}
            </>
          ) : (
            <>
              {!catalog.cabinets.length && <p>{L("还没有文件柜。新建文件柜，或进入已有目录并选择「设为文件柜」。", "Create a cabinet or select ‘Use as cabinet’ inside an existing folder.")}</p>}
              {groupCabinets(catalog.cabinets, tab).map(([label, entries]) =>
                <section key={label}>
                  <h3>{label || L("未关联产线", "No pipeline")} · {entries.length}</h3>
                  {showCabinets(entries)}
                </section>)}
            </>
          )}
        </div>
      )}
    </main>
  );
}
