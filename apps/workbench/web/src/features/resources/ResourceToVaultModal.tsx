/**
 * 资源栏右键「收入知识库…」弹窗：选择目标文件柜（书柜）/ 已有目录（书架）或新建目录/书柜、格式与重要度后一键入库。
 */
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { DaemonTransport } from "../../api/transport.ts";
import type { MountTreeEntry } from "../../types.ts";
import { UiIcon } from "../../components/icons.tsx";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import type { VaultCabinetView } from "../../components/vault-catalog.ts";
import type { VaultFormat, VaultTier, VaultTreeView } from "../knowledge/vault/vault-types.ts";
import {
  OFFICE_IMPORT_EXT_RE,
  buildVaultTargetPath,
  inferVaultFormatFromFileName,
  sendResourceFileToVault,
} from "./resource-vault-bridge.ts";

export interface ResourceToVaultTarget {
  alias: string;
  entry: MountTreeEntry;
}

export interface ResourceToVaultModalProps {
  target: ResourceToVaultTarget;
  transport: DaemonTransport;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onSuccess: (vaultPath: string, parsedOffice: boolean) => void;
  onError: (message: string) => void;
}

export function ResourceToVaultModal(props: ResourceToVaultModalProps) {
  const { target, transport, L, onClose, onSuccess, onError } = props;
  const isOffice = OFFICE_IMPORT_EXT_RE.test(target.entry.name);

  const [loadingTree, setLoadingTree] = useState(true);
  const [cabinets, setCabinets] = useState<VaultCabinetView[]>([]);
  const [folders, setFolders] = useState<string[]>([]);
  const [locationMode, setLocationMode] = useState<"existing" | "new">("existing");
  const [selectedFolder, setSelectedFolder] = useState<string>("");
  const [newFolderPath, setNewFolderPath] = useState<string>("");
  const [asCabinet, setAsCabinet] = useState(false);
  const [cabinetTitle, setCabinetTitle] = useState("");
  const [cabinetCategory, setCabinetCategory] = useState("");
  const [targetName, setTargetName] = useState<string>(target.entry.name);
  const [format, setFormat] = useState<VaultFormat>(() => inferVaultFormatFromFileName(target.entry.name));
  const [tier, setTier] = useState<VaultTier>("active");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoadingTree(true);
    void transport
      .rpc<VaultTreeView>("vault.tree", {})
      .then((res) => {
        if (!alive) return;
        const cbs = Array.isArray(res?.cabinets) ? res.cabinets : [];
        const fls = Array.isArray(res?.folders) ? res.folders : [];
        setCabinets(cbs);
        setFolders(fls);
        if (cbs.length > 0) setSelectedFolder(cbs[0]!.folder);
        else if (fls.length > 0) setSelectedFolder(fls[0]!);
      })
      .catch((err) => {
        if (alive) setError(L(`读取知识库目录失败：${String(err)}`, `Failed to load Vault folders: ${String(err)}`));
      })
      .finally(() => {
        if (alive) setLoadingTree(false);
      });
    return () => { alive = false; };
  }, [L, transport]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const locationOptions = useMemo(() => {
    const cabinetFolders = new Set(cabinets.map((c) => c.folder));
    const opts: Array<{ value: string; label: string; hint?: string }> = [];
    for (const cb of cabinets) {
      opts.push({
        value: cb.folder,
        label: `${L("[书柜]", "[Cabinet]")} ${cb.title || cb.folder}`,
        hint: cb.category ? `${cb.category} · ${cb.folder}` : cb.folder,
      });
    }
    for (const fl of folders) {
      if (!fl || cabinetFolders.has(fl)) continue;
      opts.push({
        value: fl,
        label: `${L("[书架]", "[Folder]")} ${fl}`,
      });
    }
    opts.push({
      value: "__root__",
      label: L("知识库根目录（未归档）", "Vault Root (Unfiled)"),
    });
    return opts;
  }, [cabinets, folders, L]);

  const effectiveFolder =
    locationMode === "new"
      ? newFolderPath.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
      : selectedFolder === "__root__"
        ? ""
        : selectedFolder;

  const previewPath = useMemo(
    () => buildVaultTargetPath(effectiveFolder, targetName, format),
    [effectiveFolder, format, targetName],
  );

  const handleSubmit = async (): Promise<void> => {
    if (submitting) return;
    if (locationMode === "new" && !effectiveFolder) {
      setError(L("请填写新建书架/目录路径", "Enter a new folder/shelf path"));
      return;
    }
    if (!targetName.trim()) {
      setError(L("请填写目标文档名称", "Enter a document name"));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await sendResourceFileToVault(transport, {
        alias: target.alias,
        relativePath: target.entry.relativePath,
        targetFolder: effectiveFolder,
        targetName: targetName.trim(),
        format,
        tier,
        ...(locationMode === "new" && asCabinet
          ? {
              createCabinet: {
                title: cabinetTitle.trim() || effectiveFolder.split("/").pop() || effectiveFolder,
                category: cabinetCategory.trim() || L("资源收藏", "Resources"),
              },
            }
          : {}),
      });
      onSuccess(res.path, res.parsedOffice);
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      onError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const modalNode = (
    <div className="res-bridge-modal-backdrop" data-testid="resource-to-vault-modal" role="dialog" aria-modal="true" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="res-bridge-modal-card">
        <header className="res-bridge-modal-head">
          <div className="res-bridge-modal-title">
            <UiIcon name="archive" size={14} />
            <strong>{L("收入知识库", "Save to Knowledge Vault")}</strong>
          </div>
          <button type="button" className="icon-btn lite" aria-label={L("关闭", "Close")} onClick={onClose}>
            <UiIcon name="close" size={13} />
          </button>
        </header>

        <div className="res-bridge-modal-body">
          <div className="res-bridge-source-pill mono" title={target.entry.uri}>
            <UiIcon name="file-text" size={12} />
            <span>{target.alias === "workspace" ? `@workspace/${target.entry.relativePath}` : `@${target.alias}/${target.entry.relativePath}`}</span>
          </div>
          {isOffice && (
            <div className="res-bridge-hint-banner">
              <UiIcon name="sparkles" size={12} />
              <span>{L("检测到 Office / PDF 文档，入库时将自动解析正文与表格为可读 Markdown。", "Office / PDF detected: content will be parsed automatically into Markdown.")}</span>
            </div>
          )}

          <div className="res-bridge-seg-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={locationMode === "existing"}
              className={`res-bridge-seg-tab${locationMode === "existing" ? " active" : ""}`}
              data-testid="vault-loc-existing-tab"
              onClick={() => setLocationMode("existing")}
            >
              {L("选择已有书柜 / 书架", "Existing Cabinet / Folder")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={locationMode === "new"}
              className={`res-bridge-seg-tab${locationMode === "new" ? " active" : ""}`}
              data-testid="vault-loc-new-tab"
              onClick={() => setLocationMode("new")}
            >
              {L("+ 新建书柜 / 书架", "+ New Cabinet / Folder")}
            </button>
          </div>

          {locationMode === "existing" ? (
            <label className="res-bridge-field">
              <span>{L("存放位置（书柜 / 书架目录）", "Target Cabinet / Folder")}</span>
              {loadingTree ? (
                <div className="res-bridge-loading">{L("正在读取知识库书柜与目录…", "Loading cabinets & folders…")}</div>
              ) : (
                <CalciteSelect
                  value={selectedFolder || "__root__"}
                  onValueChange={setSelectedFolder}
                  options={locationOptions}
                  ariaLabel={L("选择知识库书柜或目录", "Select Vault cabinet or folder")}
                  testId="vault-target-location-select"
                />
              )}
            </label>
          ) : (
            <div className="res-bridge-new-loc">
              <label className="res-bridge-field">
                <span>{L("新建目录 / 书架路径", "New Folder / Shelf Path")}</span>
                <input
                  type="text"
                  data-testid="vault-new-folder-input"
                  value={newFolderPath}
                  placeholder={L("例如：项目资料/设定集 或 研发记录/架构", "e.g. projects/specs")}
                  onChange={(e) => setNewFolderPath(e.target.value)}
                />
              </label>
              <label className="res-bridge-checkbox-row">
                <input type="checkbox" checked={asCabinet} onChange={(e) => setAsCabinet(e.target.checked)} />
                <span>{L("同时设为正式文件柜（书柜）", "Also register as a formal Cabinet")}</span>
              </label>
              {asCabinet && (
                <div className="res-bridge-grid-2">
                  <label className="res-bridge-field">
                    <span>{L("书柜名称", "Cabinet Title")}</span>
                    <input
                      type="text"
                      value={cabinetTitle}
                      placeholder={L("默认沿用目录名", "Defaults to folder name")}
                      onChange={(e) => setCabinetTitle(e.target.value)}
                    />
                  </label>
                  <label className="res-bridge-field">
                    <span>{L("书柜类别", "Category")}</span>
                    <input
                      type="text"
                      value={cabinetCategory}
                      placeholder={L("例如：项目资料", "e.g. Project Docs")}
                      onChange={(e) => setCabinetCategory(e.target.value)}
                    />
                  </label>
                </div>
              )}
            </div>
          )}

          <div className="res-bridge-grid-2">
            <label className="res-bridge-field">
              <span>{L("入库文档名", "Document Name")}</span>
              <input
                type="text"
                data-testid="vault-target-name-input"
                value={targetName}
                onChange={(e) => setTargetName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
              />
            </label>
            <label className="res-bridge-field">
              <span>{L("入库格式", "Format")}</span>
              <CalciteSelect
                value={format}
                onValueChange={(v) => setFormat(v as VaultFormat)}
                options={[
                  { value: "md", label: "Markdown (.md)" },
                  { value: "txt", label: L("纯文本 (.txt)", "Plain Text (.txt)") },
                  { value: "csv", label: "CSV (.csv)" },
                  { value: "kv", label: L("键值配置 (.kv.json)", "Key-Value (.kv.json)") },
                ]}
                ariaLabel={L("入库格式", "Vault Format")}
                testId="vault-target-format-select"
                compact
              />
            </label>
          </div>

          <label className="res-bridge-field">
            <span>{L("重要度等级", "Priority Tier")}</span>
            <div className="res-bridge-tier-row">
              {(
                [
                  { id: "core", zh: "核心置顶", en: "Core" },
                  { id: "active", zh: "常规活跃", en: "Active" },
                  { id: "draft", zh: "草稿备忘", en: "Draft" },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`btn small${tier === item.id ? " primary" : ""}`}
                  onClick={() => setTier(item.id)}
                >
                  {L(item.zh, item.en)}
                </button>
              ))}
            </div>
          </label>

          <div className="res-bridge-preview mono" data-testid="vault-target-preview">
            {L("最终入库路径：", "Target: ")}
            <strong>{previewPath}</strong>
          </div>

          {error && (
            <div className="resource-error" role="alert" data-testid="resource-to-vault-error">
              {error}
            </div>
          )}
        </div>

        <footer className="res-bridge-modal-foot">
          <button type="button" className="btn small" onClick={onClose}>
            {L("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="btn small primary"
            data-testid="resource-to-vault-submit"
            disabled={submitting || loadingTree}
            onClick={() => void handleSubmit()}
          >
            {submitting ? L("正在入库…", "Saving…") : L("确认收入知识库", "Save to Vault")}
          </button>
        </footer>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modalNode, document.body) : modalNode;
}
