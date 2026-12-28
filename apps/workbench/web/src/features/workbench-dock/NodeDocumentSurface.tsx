/**
 * Wave C1 · 原生 Monaco 0.58 图谱节点脚本 / 提示词编辑器（NodeDocumentSurface）。
 *
 * 彻底替代嵌套在 EditorWorkbenchSurface 内的旧版 CodeMirror 6 `WorkbenchEditorModal`：
 * - 零三层嵌套标签栏、原生 Monaco 语法高亮 + `{{node.port}}`/`{{blackboard.key}}` 补全（含自定义端口）；
 * - 完整保留 `// @in` / `// @out` 端口自动同步与 `script.dry_run` 沙箱试跑条；
 * - 实时回传 `onDirtyChange` 至文档条与顶栏关页守卫，并向 `workbenchContextBus` 上报当前节点上下文。
 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { workbenchContextBus } from "../../shell/workbench-context-bus.ts";
import type { Prefab, Topology } from "../../types.ts";
import type { MonacoCompletionCandidate } from "../editor-kernels/MonacoCodeMount.tsx";
import { EditorScriptDryRunBar } from "../editors/EditorNewFileAndDryRun.tsx";
import type { EditorLanguage, EditorTab } from "../editors/editor-modal-types.ts";
import { saveNodeTabToGraph } from "../editors/editor-save-actions.ts";

type DryRunResult = ComponentProps<typeof EditorScriptDryRunBar>["dryRunResult"];

const LazyMonacoCodeMount = lazy(() =>
  import("../editor-kernels/MonacoCodeMount.tsx").then((m) => ({ default: m.MonacoCodeMount })),
);

export interface NodeDocumentSurfaceProps {
  nodeUid: string;
  topology: Topology | null;
  prefabs: Prefab[];
  transport?: DaemonTransport;
  onDirtyChange?: (dirty: boolean) => void;
  suppressContextPublish?: boolean;
  onRefresh?: () => Promise<void>;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

type NodeEditMode = "script_code" | "script_command" | "source_content" | "persona";

function resolveNodeDraft(topology: Topology | null, prefabs: Prefab[], nodeUid: string): {
  label: string;
  nodeMode: NodeEditMode;
  nodeRuntime?: "js" | "python" | "command";
  monacoLang: string;
  editorLang: EditorLanguage;
  content: string;
} | null {
  const node = topology?.nodes[nodeUid];
  if (!node) return null;
  const prefab = node.prefabId ? prefabs.find((p) => p.id === node.prefabId) : undefined;
  const label = String(node.overrides.label ?? prefab?.name ?? nodeUid);
  const script = node.overrides.script ?? prefab?.defaults?.script;
  if (script && (script.code !== undefined || script.runtime === "js" || script.runtime === "python")) {
    const rt = script.runtime === "python" ? "python" : "js";
    return {
      label,
      nodeMode: "script_code",
      nodeRuntime: rt,
      monacoLang: rt === "python" ? "python" : "javascript",
      editorLang: rt === "python" ? "python" : "javascript",
      content: String(script.code ?? ""),
    };
  }
  if (script && script.command !== undefined) {
    return { label, nodeMode: "script_command", nodeRuntime: "command", monacoLang: "shell", editorLang: "markdown", content: String(script.command ?? "") };
  }
  const source = node.overrides.source ?? prefab?.defaults?.source;
  if (source?.active && source.mode !== "web") {
    return { label, nodeMode: "source_content", monacoLang: "markdown", editorLang: "markdown", content: String(source.defaultContent ?? "") };
  }
  return {
    label,
    nodeMode: "persona",
    monacoLang: "markdown",
    editorLang: "markdown",
    content: String(node.overrides.persona ?? prefab?.defaults?.persona ?? ""),
  };
}

export function NodeDocumentSurface(props: NodeDocumentSurfaceProps) {
  const { nodeUid, topology, prefabs, transport, onDirtyChange, onRefresh, onNotify } = props;
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string) => pickLocale(locale, zh, en), [locale]);
  const initial = useMemo(() => resolveNodeDraft(topology, prefabs, nodeUid), [topology, prefabs, nodeUid]);

  const [content, setContent] = useState(initial?.content ?? "");
  const [savedContent, setSavedContent] = useState(initial?.content ?? "");
  const [saving, setSaving] = useState(false);
  const [dryRunOpen, setDryRunOpen] = useState(false);
  const [dryRunInput, setDryRunInput] = useState("");
  const [dryRunPortsJson, setDryRunPortsJson] = useState("{}");
  const [dryRunBusy, setDryRunBusy] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<DryRunResult | null>(null);
  const contentRef = useRef(content);
  contentRef.current = content;

  useEffect(() => {
    const next = initial?.content ?? "";
    setContent(next);
    setSavedContent(next);
  }, [nodeUid, initial?.nodeMode]);

  const dirty = content !== savedContent;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);

  useEffect(() => {
    if (!initial || props.suppressContextPublish) return;
    const ext = initial.nodeRuntime === "python" ? "py" : initial.nodeRuntime === "js" ? "js" : "md";
    workbenchContextBus.publish({
      uri: `node://${nodeUid}`,
      surfaceId: "surface:node-editor",
      graphId: topology?.id,
      nodeUid,
      filePath: `${initial.label}.${ext}`,
      languageId: initial.monacoLang,
    });
  }, [initial, nodeUid, topology?.id, props.suppressContextPublish]);

  const handleSave = useCallback(async () => {
    if (!initial || !topology || !transport || saving) return;
    setSaving(true);
    try {
      const latest = contentRef.current;
      const syntheticTab: EditorTab = {
        id: `node:${nodeUid}`,
        kind: "node",
        title: initial.label,
        nodeUid,
        nodeMode: initial.nodeMode,
        nodeRuntime: initial.nodeRuntime,
        readonly: false,
        language: initial.editorLang,
        content: latest,
        savedContent,
        docRevision: Date.now(),
        loading: false,
      };
      const ok = await saveNodeTabToGraph({ tab: syntheticTab, topology, prefabs, transport });
      if (ok) {
        setSavedContent(latest);
        onNotify?.(L(`已保存节点「${initial.label}」并同步端口`, `Saved node "${initial.label}"`), "success");
        await onRefresh?.();
      }
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSaving(false);
    }
  }, [L, initial, nodeUid, onNotify, onRefresh, prefabs, savedContent, saving, topology, transport]);

  const completionRequest = useCallback(
    async (req: { lineTextBefore: string }): Promise<MonacoCompletionCandidate[]> => {
      if (!topology || !/\{\{[^{}]*$/.test(req.lineTextBefore)) return [];
      const out: MonacoCompletionCandidate[] = [];
      for (const n of Object.values(topology.nodes)) {
        if (n.lifecycle !== "active" || n.uid === nodeUid) continue;
        const nLabel = String(n.overrides.label ?? n.uid);
        out.push({ label: `{{${n.uid}.output}}`, kind: "variable", detail: L(`${nLabel} 主输出`, `${nLabel} output`) });
        for (const port of n.overrides.ports?.outputs ?? []) {
          out.push({ label: `{{${n.uid}.${port.id}}}`, kind: "property", detail: `${nLabel} · ${port.label || port.id}` });
        }
      }
      for (const key of Object.keys(topology.blackboard ?? {})) {
        out.push({ label: `{{blackboard.${key}}}`, kind: "constant", detail: L("共享黑板", "Blackboard") });
      }
      return out;
    },
    [L, nodeUid, topology],
  );

  if (!initial) {
    return (
      <section className="ide-editor-pane" data-testid="ide-node-document-surface">
        <div className="ide-empty-state">
          <UiIcon name="workflow" size={18} />
          <p className="ide-empty-desc">{L(`未在当前产线中找到节点 ${nodeUid}`, `Node ${nodeUid} not found in active pipeline`)}</p>
        </div>
      </section>
    );
  }

  const dryRunTab: EditorTab = {
    id: `node:${nodeUid}`,
    kind: "node",
    title: initial.label,
    nodeUid,
    nodeMode: initial.nodeMode,
    nodeRuntime: initial.nodeRuntime,
    readonly: false,
    language: initial.editorLang,
    content,
    savedContent,
    docRevision: 1,
    loading: false,
  };

  return (
    <section className="ide-editor-pane" data-testid="ide-node-document-surface" data-node-uid={nodeUid}>
      <div className="ide-breadcrumb-bar">
        <div className="ide-breadcrumb-path">
          <UiIcon name="workflow" size={12} />
          <span className="ide-breadcrumb-seg">{L("图谱节点", "Graph Node")}</span>
          <span className="ide-breadcrumb-sep">/</span>
          <span className="ide-breadcrumb-seg is-last">{initial.label}</span>
          <span className="subagent-pill mono">{initial.monacoLang}</span>
          {dirty && <span className="ide-tab-dirty-dot" title={L("有未保存修改", "Unsaved changes")} />}
        </div>
        <div className="ide-editor-toolbar">
          <button
            type="button"
            className={`ide-btn-chip${dirty ? " solid" : ""}`}
            data-testid="ide-node-save-btn"
            disabled={!dirty || saving || !transport}
            onClick={() => void handleSave()}
          >
            <UiIcon name="save" size={12} />
            <span>{saving ? L("保存中…", "Saving…") : dirty ? L("保存回图谱 (Ctrl+S)", "Save to Graph (Ctrl+S)") : L("已同步", "Synced")}</span>
          </button>
        </div>
      </div>

      <div className="ide-editor-stage" style={{ flex: 1, minHeight: 0 }}>
        <Suspense fallback={<div className="ide-sidebar-meta">{L("正在加载 Monaco 节点编辑器…", "Loading Monaco editor…")}</div>}>
          <LazyMonacoCodeMount
            path={`node://${nodeUid}.${initial.monacoLang}`}
            value={content}
            language={initial.monacoLang}
            readOnly={false}
            tabSize={2}
            insertSpaces
            wordWrap
            fontSize={14}
            disableHeavyFeatures={false}
            diagnostics={[]}
            onChange={setContent}
            onCursorChange={() => undefined}
            onSave={() => void handleSave()}
            onLspHover={() => undefined}
            onLspDefinition={() => undefined}
            onRequestCompletions={completionRequest}
          />
        </Suspense>
      </div>

      {initial.nodeMode === "script_code" && transport && (
        <EditorScriptDryRunBar
          L={L}
          activeTab={dryRunTab}
          transport={transport}
          dryRunOpen={dryRunOpen}
          setDryRunOpen={setDryRunOpen}
          dryRunInput={dryRunInput}
          setDryRunInput={setDryRunInput}
          dryRunPortsJson={dryRunPortsJson}
          setDryRunPortsJson={setDryRunPortsJson}
          dryRunBusy={dryRunBusy}
          setDryRunBusy={setDryRunBusy}
          dryRunResult={dryRunResult}
          setDryRunResult={setDryRunResult}
        />
      )}
    </section>
  );
}
