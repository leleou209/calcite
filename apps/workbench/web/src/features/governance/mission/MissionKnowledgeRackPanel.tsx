import { useCallback, useEffect, useMemo, useState } from "react";
import { UiIcon } from "../../../components/icons.tsx";
import { dispatchOpenWorkspaceFile } from "../../editor-kernels/editor-ai-events.ts";
import { pickLocale, useLocale } from "../../../lib/i18n.ts";
import type { MissionCabinetFile, MissionCabinetView } from "./mission-types.ts";

export interface MissionKnowledgeRackPanelProps {
  orderId: string;
  cabinet: MissionCabinetView | null;
  selectedFileName: string;
  onSelectFileName: (name: string) => void;
  onReadFile?: (orderId: string, file: MissionCabinetFile) => Promise<string | null>;
  onSaveFile?: (orderId: string, file: MissionCabinetFile, content: string) => Promise<void>;
  onAppendConstraint?: (orderId: string, file: MissionCabinetFile, line: string) => Promise<string | null>;
  busy?: boolean;
}

const DEFAULT_RACK_ORDER = ["brief.md", "contracts.md", "constraints.md"];

export function MissionKnowledgeRackPanel({
  orderId,
  cabinet,
  selectedFileName,
  onSelectFileName,
  onReadFile,
  onSaveFile,
  onAppendConstraint,
  busy = false,
}: MissionKnowledgeRackPanelProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);

  const files = useMemo<MissionCabinetFile[]>(() => {
    if (!cabinet) return [];
    const list = [...cabinet.files];
    list.sort((a, b) => {
      const ia = DEFAULT_RACK_ORDER.indexOf(a.name);
      const ib = DEFAULT_RACK_ORDER.indexOf(b.name);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.name.localeCompare(b.name);
    });
    return list;
  }, [cabinet]);

  const activeFile = useMemo<MissionCabinetFile | null>(
    () => files.find((f) => f.name === selectedFileName) ?? files[0] ?? null,
    [files, selectedFileName],
  );

  const [loadedContent, setLoadedContent] = useState<string>("");
  const [loadingFile, setLoadingFile] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftContent, setDraftContent] = useState("");
  const [quickConstraint, setQuickConstraint] = useState("");
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  const fileKey = `${orderId}:${activeFile?.path ?? ""}`;

  useEffect(() => {
    setEditing(false);
    setStatusMsg(null);
    if (!activeFile) {
      setLoadedContent("");
      setDraftContent("");
      return;
    }
    const inlineContent = activeFile.content ?? activeFile.preview ?? activeFile.excerpt ?? "";
    setLoadedContent(inlineContent);
    setDraftContent(inlineContent);

    if (!onReadFile) return;
    let cancelled = false;
    setLoadingFile(true);
    void onReadFile(orderId, activeFile)
      .then((text) => {
        if (cancelled) return;
        if (typeof text === "string") {
          setLoadedContent(text);
          setDraftContent(text);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setStatusMsg({
            tone: "err",
            text: err instanceof Error ? err.message : L("读取知识架文档失败", "Failed to read rack file"),
          });
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingFile(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fileKey, orderId, activeFile, onReadFile, L]);

  const fileLabel = (name: string): string => {
    if (name === "brief.md") return L("brief.md · 任务简报", "brief.md · Brief");
    if (name === "contracts.md") return L("contracts.md · 接口契约", "contracts.md · Contracts");
    if (name === "constraints.md") return L("constraints.md · 动态约束", "constraints.md · Constraints");
    return name;
  };

  const isCabinetReadOnly = cabinet?.readOnly === true || cabinet?.writable === false;

  const canEdit = Boolean(
    activeFile &&
      onSaveFile &&
      activeFile.readOnly !== true &&
      !isCabinetReadOnly &&
      activeFile.editable !== false,
  );

  const handleSave = async (): Promise<void> => {
    if (!activeFile || !onSaveFile || saving) return;
    setSaving(true);
    setStatusMsg(null);
    try {
      await onSaveFile(orderId, activeFile, draftContent);
      setLoadedContent(draftContent);
      setEditing(false);
      setStatusMsg({ tone: "ok", text: L(`已保存 ${activeFile.name}`, `Saved ${activeFile.name}`) });
    } catch (err) {
      setStatusMsg({
        tone: "err",
        text: err instanceof Error ? err.message : L("保存失败", "Failed to save"),
      });
    } finally {
      setSaving(false);
    }
  };

  const constraintsFile = useMemo(
    () => files.find((f) => f.name === "constraints.md") ?? null,
    [files],
  );

  const handleQuickAddConstraint = async (): Promise<void> => {
    const line = quickConstraint.trim();
    if (!line || !constraintsFile || (!onAppendConstraint && !onSaveFile) || saving) return;
    setSaving(true);
    setStatusMsg(null);
    try {
      let nextContent: string | null = null;
      if (onAppendConstraint) {
        nextContent = await onAppendConstraint(orderId, constraintsFile, line);
      } else if (onSaveFile) {
        let base =
          activeFile?.name === "constraints.md"
            ? loadedContent
            : (constraintsFile.content ?? constraintsFile.preview ?? "");
        if (!base && onReadFile) {
          base = (await onReadFile(orderId, constraintsFile)) ?? "";
        }
        const stamp = new Date().toISOString().slice(11, 19);
        const entry = `- [${stamp}] ${line}`;
        nextContent = base.trimEnd() ? `${base.trimEnd()}\n${entry}\n` : `# Constraints\n\n${entry}\n`;
        await onSaveFile(orderId, constraintsFile, nextContent);
      }
      setQuickConstraint("");
      onSelectFileName("constraints.md");
      if (typeof nextContent === "string") {
        setLoadedContent(nextContent);
        setDraftContent(nextContent);
      }
      setStatusMsg({ tone: "ok", text: L("已追加至 constraints.md", "Appended to constraints.md") });
    } catch (err) {
      setStatusMsg({
        tone: "err",
        text: err instanceof Error ? err.message : L("追加约束失败", "Failed to append constraint"),
      });
    } finally {
      setSaving(false);
    }
  };

  if (!cabinet) {
    return (
      <div className="mr-empty" data-testid="mission-rack-empty">
        {L(
          "该任务尚未挂载自动任务知识架（发起任务后将自动创建 brief.md / contracts.md / constraints.md）。",
          "No Mission Knowledge Rack is mounted for this order yet (brief.md, contracts.md, and constraints.md are auto-provisioned on launch).",
        )}
      </div>
    );
  }

  return (
    <div className="mr-rack-panel" data-testid="mission-knowledge-rack-panel">
      <div className="mr-rack-meta">
        <span className="mr-chip mono" title={cabinet.cabinetRef || cabinet.folderPath}>
          <UiIcon name="folder-open" size={10} />
          <span>{cabinet.folderPath || cabinet.cabinetRef || `missions/${orderId}`}</span>
        </span>
        {isCabinetReadOnly ? (
          <span className="mr-chip">
            <UiIcon name="lock" size={10} />
            <span>{L("只读", "Read-only")}</span>
          </span>
        ) : null}
      </div>

      <div className="mr-rack-file-tabs" role="tablist" aria-label={L("任务知识架文件", "Knowledge Rack Files")}>
        {files.map((file) => {
          const selected = file.name === activeFile?.name;
          return (
            <button
              key={file.path || file.name}
              type="button"
              role="tab"
              aria-selected={selected}
              className={`mr-rack-file-tab${selected ? " active" : ""}`}
              data-testid={`mission-rack-file-${file.name}`}
              onClick={() => onSelectFileName(file.name)}
            >
              <UiIcon name="file-text" size={11} />
              <span>{file.name}</span>
            </button>
          );
        })}
      </div>

      {activeFile ? (
        <div className="mr-rack-viewer" data-testid="mission-rack-viewer">
          <div className="mr-feed-head">
            <span className="mr-feed-sender">{fileLabel(activeFile.name)}</span>
            <div className="mr-order-row-actions">
              {activeFile?.path && (
                <button
                  type="button"
                  className="mr-btn compact"
                  data-testid="mission-rack-open-editor-btn"
                  onClick={() => dispatchOpenWorkspaceFile({ path: activeFile.path })}
                >
                  <UiIcon name="external-link" size={11} />
                  <span>{L("编辑器打开", "Open in Editor")}</span>
                </button>
              )}
              {canEdit && !editing ? (
                <button
                  type="button"
                  className="mr-btn compact"
                  data-testid="mission-rack-edit-btn"
                  disabled={busy || saving || loadingFile}
                  onClick={() => {
                    setDraftContent(loadedContent);
                    setEditing(true);
                  }}
                >
                  <UiIcon name="edit" size={11} />
                  <span>{L("编辑", "Edit")}</span>
                </button>
              ) : null}
              {editing ? (
                <>
                  <button
                    type="button"
                    className="mr-btn compact primary"
                    data-testid="mission-rack-save-btn"
                    disabled={saving || busy}
                    onClick={() => void handleSave()}
                  >
                    <UiIcon name="save" size={11} />
                    <span>{saving ? L("保存中…", "Saving…") : L("保存", "Save")}</span>
                  </button>
                  <button
                    type="button"
                    className="mr-btn compact"
                    data-testid="mission-rack-cancel-btn"
                    disabled={saving}
                    onClick={() => {
                      setDraftContent(loadedContent);
                      setEditing(false);
                    }}
                  >
                    <UiIcon name="close" size={11} />
                    <span>{L("取消", "Cancel")}</span>
                  </button>
                </>
              ) : null}
            </div>
          </div>

          {loadingFile ? (
            <div className="mr-empty">{L("正在加载文档…", "Loading document…")}</div>
          ) : editing ? (
            <textarea
              className="mr-textarea mr-rack-editor"
              data-testid="mission-rack-editor"
              value={draftContent}
              onChange={(e) => setDraftContent(e.target.value)}
            />
          ) : (
            <pre className="mr-code-block mr-rack-content" data-testid="mission-rack-content">
              {loadedContent || L("（空文档）", "(Empty document)")}
            </pre>
          )}
        </div>
      ) : null}

      {constraintsFile && (onAppendConstraint || onSaveFile) && !isCabinetReadOnly ? (
        <div className="mr-rack-quick-add" data-testid="mission-rack-quick-add">
          <input
            className="mr-input"
            data-testid="mission-rack-quick-constraint-input"
            value={quickConstraint}
            placeholder={L(
              "快速追加一条全局约束到 constraints.md…",
              "Quick-add a constraint to constraints.md...",
            )}
            onChange={(e) => setQuickConstraint(e.target.value)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.keyCode !== 229 && e.key === "Enter") {
                e.preventDefault();
                void handleQuickAddConstraint();
              }
            }}
          />
          <button
            type="button"
            className="mr-btn compact ok"
            data-testid="mission-rack-quick-constraint-btn"
            disabled={saving || busy || !quickConstraint.trim()}
            onClick={() => void handleQuickAddConstraint()}
          >
            <UiIcon name="plus" size={11} />
            <span>{L("追加约束", "Add Constraint")}</span>
          </button>
        </div>
      ) : null}

      {statusMsg ? (
        <div className={`mr-rack-status tone-${statusMsg.tone}`} role="status" data-testid="mission-rack-status">
          {statusMsg.text}
        </div>
      ) : null}
    </div>
  );
}
