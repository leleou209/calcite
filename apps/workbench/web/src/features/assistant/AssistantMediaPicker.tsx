/**
 * U06 assistant —— 文件/图片/@上下文附件选择器弹出层。
 */
import type { AssistantContextRef, AssistantImageAttachment } from "../../api/transport.ts";
import { AttachmentIcon, IconClose, UiIcon } from "../../components/icons.tsx";
import type { MountTreeEntry, Topology } from "../../types.ts";
import { inferImageMime, MAX_ASSISTANT_ATTACHMENTS } from "./assistant-formatters.ts";

export interface AssistantMediaPickerProps {
  L: (zh: string, en: string) => string;
  attachTab: "files" | "images" | "context";
  setAttachTab: (tab: "files" | "images" | "context") => void;
  workspaceEntriesLoading: boolean;
  workspaceEntries: Array<{ alias: string; entry: MountTreeEntry }>;
  manualRefs: AssistantContextRef[];
  mediaLoading: boolean;
  mediaCandidates: Array<{ alias: string; entry: MountTreeEntry }>;
  attachments: AssistantImageAttachment[];
  mediaUriDraft: string;
  setMediaUriDraft: (value: string) => void;
  topology: Topology | null;
  selectedNodeUid: string | null;
  selectedNodeLabel: string | null;
  activeRunId?: string | null;
  errorDiagnostics: Array<{ code: string; message: string }>;
  onAddRef: (ref: AssistantContextRef) => void;
  onAddAttachment: (att: AssistantImageAttachment) => void;
  onAddManualImageUri: () => void;
  onClose: () => void;
}

export function AssistantMediaPicker(props: AssistantMediaPickerProps) {
  const { L, attachTab, attachments } = props;
  return (
    <div className="assistant-composer-popover assistant-media-picker" data-testid="assistant-media-picker">
      <div className="media-picker-head">
        <b>{L("附加文件、文件夹与上下文", "Attach Files, Folders & Context")}</b>
        <button type="button" className="icon-btn lite" aria-label={L("关闭附件选择器", "Close attachment picker")} onClick={props.onClose}>
          <IconClose size={12} />
        </button>
      </div>
      <div className="assistant-attach-tabs">
        <button type="button" className={`btn tiny ${attachTab === "files" ? "primary" : ""}`} onClick={() => props.setAttachTab("files")}>
          <UiIcon name="folder-open" size={10} /> {L("文件/文件夹", "Files")}
        </button>
        <button type="button" className={`btn tiny ${attachTab === "images" ? "primary" : ""}`} onClick={() => props.setAttachTab("images")}>
          <UiIcon name="image" size={10} /> {L(`图片 (${attachments.length}/${MAX_ASSISTANT_ATTACHMENTS})`, `Images (${attachments.length})`)}
        </button>
        <button type="button" className={`btn tiny ${attachTab === "context" ? "primary" : ""}`} onClick={() => props.setAttachTab("context")}>
          <UiIcon name="target" size={10} /> {L("@画布上下文", "@Context")}
        </button>
      </div>

      {attachTab === "files" && (
        <div className="media-picker-list">
          {props.workspaceEntriesLoading ? (
            <span className="hint">{L("正在扫描工作区与挂载目录…", "Scanning workspace & mounts…")}</span>
          ) : props.workspaceEntries.length === 0 ? (
            <span className="hint">{L("当前工作区暂无可附加的文件或文件夹", "No workspace files or folders found")}</span>
          ) : (
            props.workspaceEntries.map(({ alias, entry }) => {
              const isDir = entry.kind === "dir";
              const refId = entry.uri || `mount://${alias}/${entry.relativePath}`;
              const already = props.manualRefs.some((r) => r.id === refId);
              return (
                <button
                  key={refId}
                  type="button"
                  className={`media-picker-item ${already ? "selected" : ""}`}
                  title={refId}
                  onClick={() => {
                    props.onAddRef({ kind: isDir ? "folder" : "file", id: refId, label: entry.name || entry.relativePath });
                    props.onClose();
                  }}
                >
                  <span className="media-item-name">
                    <UiIcon name={isDir ? "folder" : "file-text"} size={11} /> {entry.relativePath || entry.name}
                  </span>
                  <span className="media-item-alias">@{alias}</span>
                </button>
              );
            })
          )}
        </div>
      )}

      {attachTab === "images" && (
        <>
          <div className="media-picker-paste">
            <input
              type="text"
              value={props.mediaUriDraft}
              placeholder={L("粘贴图片路径或 mount:// URI…", "Paste image path or mount:// URI…")}
              onChange={(event) => props.setMediaUriDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  props.onAddManualImageUri();
                }
              }}
            />
            <button
              type="button"
              className="btn tiny"
              disabled={!props.mediaUriDraft.trim() || attachments.length >= MAX_ASSISTANT_ATTACHMENTS}
              onClick={props.onAddManualImageUri}
            >
              {L("添加", "Add")}
            </button>
          </div>
          <div className="media-picker-list">
            {props.mediaLoading ? (
              <span className="hint">{L("正在扫描工作区图片…", "Scanning workspace images…")}</span>
            ) : props.mediaCandidates.length === 0 ? (
              <span className="hint">{L("暂未发现图片素材，可直接粘贴上方路径添加", "No images found yet — paste a path or URI above")}</span>
            ) : (
              props.mediaCandidates.map(({ alias, entry }) => {
                const selected = attachments.some((item) => item.uri === entry.uri);
                return (
                  <button
                    key={entry.uri}
                    type="button"
                    className={`media-picker-item ${selected ? "selected" : ""}`}
                    disabled={selected || attachments.length >= MAX_ASSISTANT_ATTACHMENTS}
                    title={entry.uri}
                    onClick={() =>
                      props.onAddAttachment({
                        uri: entry.uri,
                        name: entry.name,
                        mimeType: entry.mimeType || inferImageMime(entry.name),
                      })
                    }
                  >
                    <span className="media-item-name"><AttachmentIcon kind="image" size={11} /> {entry.name}</span>
                    <span className="media-item-alias">@{alias}</span>
                  </button>
                );
              })
            )}
          </div>
        </>
      )}

      {attachTab === "context" && (
        <div className="media-picker-list">
          {props.topology && (
            <button type="button" className="media-picker-item" onClick={() => { props.onAddRef({ kind: "graph", id: props.topology!.id, label: props.topology!.name }); props.onClose(); }}>
              <span className="media-item-name"><UiIcon name="workflow" size={11} /> {L(`当前产线 · ${props.topology.name}`, `Pipeline · ${props.topology.name}`)}</span>
            </button>
          )}
          {props.selectedNodeUid && (
            <button type="button" className="media-picker-item" onClick={() => { props.onAddRef({ kind: "node", id: props.selectedNodeUid!, label: props.selectedNodeLabel ?? props.selectedNodeUid! }); props.onClose(); }}>
              <span className="media-item-name"><UiIcon name="box" size={11} /> {L(`选中节点 · ${props.selectedNodeLabel ?? props.selectedNodeUid}`, `Selected · ${props.selectedNodeLabel ?? props.selectedNodeUid}`)}</span>
            </button>
          )}
          {props.activeRunId && (
            <button type="button" className="media-picker-item" onClick={() => { props.onAddRef({ kind: "run", id: props.activeRunId!, label: props.activeRunId! }); props.onClose(); }}>
              <span className="media-item-name"><UiIcon name="play" size={11} /> {L(`最近运行 · ${props.activeRunId}`, `Latest Run · ${props.activeRunId}`)}</span>
            </button>
          )}
          {props.errorDiagnostics.slice(0, 4).map((diagnostic) => (
            <button key={diagnostic.code} type="button" className="media-picker-item" onClick={() => { props.onAddRef({ kind: "error", id: diagnostic.code, label: diagnostic.message }); props.onClose(); }}>
              <span className="media-item-name"><UiIcon name="alert" size={11} /> {L(`错误 · ${diagnostic.code}`, `Error · ${diagnostic.code}`)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
