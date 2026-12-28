/**
 * 工作台编辑器新建、保存与节点覆写辅助函数（迁自 WorkbenchEditorModal.tsx，U10）。
 */
import type { DaemonTransport } from "../../api/transport.ts";
import { writeMountFile } from "../../api/daemon-client.ts";
import { parseScriptPortAnnotations } from "../../lib/canvas-prefs.ts";
import { isExcalidrawFileName, isObsidianExcalidrawFileName } from "../../lib/excalidraw-codec.ts";
import { notifyMountsChanged } from "../../lib/desktop-bridge.ts";
import type { Prefab, Topology } from "../../types.ts";
import {
  FILE_TYPE_TEMPLATES,
  detectLanguageFromName,
  type EditorTab,
} from "./editor-modal-types.ts";

export async function createEditorFileOnDisk(params: {
  rawName: string;
  typeId: string;
  subdir: string;
  mountAlias: string;
  baseUrl: string;
  authToken?: string;
}): Promise<{ tab: EditorTab; relPath: string }> {
  const tpl = FILE_TYPE_TEMPLATES.find((t) => t.id === params.typeId) ?? FILE_TYPE_TEMPLATES[0]!;
  const finalName =
    params.rawName.endsWith(tpl.ext) || params.rawName.includes(".") ? params.rawName : `${params.rawName}${tpl.ext}`;
  const cleanSub = params.subdir.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const relPath = cleanSub ? `${cleanSub}/${finalName}` : finalName;
  const starter = tpl.starter(finalName);
  const isBoard = tpl.kind === "excalidraw" || isExcalidrawFileName(finalName);

  const saved = await writeMountFile({
    baseUrl: params.baseUrl,
    alias: params.mountAlias,
    relativePath: relPath,
    body: starter,
    contentType:
      isBoard && !isObsidianExcalidrawFileName(finalName)
        ? "application/json; charset=utf-8"
        : "text/plain; charset=utf-8",
    token: params.authToken,
  });
  notifyMountsChanged();
  return {
    relPath,
    tab: {
      id: `file:${params.mountAlias}/${relPath}`,
      kind: isBoard ? "excalidraw" : "code",
      title: finalName,
      alias: params.mountAlias,
      relativePath: relPath,
      readonly: false,
      uri: saved.uri,
      sizeBytes: saved.sizeBytes,
      language: detectLanguageFromName(finalName),
      content: starter,
      savedContent: starter,
      docRevision: Date.now(),
      loading: false,
    },
  };
}

export async function saveNodeTabToGraph(params: {
  tab: EditorTab;
  topology: Topology;
  prefabs: Prefab[];
  transport: DaemonTransport;
}): Promise<boolean> {
  const { tab, topology, prefabs, transport } = params;
  if (!tab.nodeUid) return false;
  const node = topology.nodes[tab.nodeUid];
  if (!node) return false;
  const prefab = node.prefabId ? prefabs.find((p) => p.id === node.prefabId) : undefined;
  let patch: Record<string, unknown>;
  if (tab.nodeMode === "script_code") {
    const prevScript = node.overrides.script ?? prefab?.defaults?.script ?? { command: "" };
    const parsedPorts = parseScriptPortAnnotations(tab.content);
    patch = {
      script: { ...prevScript, runtime: tab.nodeRuntime ?? "js", code: tab.content },
      ...(parsedPorts.inputs.length > 0 || parsedPorts.outputs.length > 0
        ? {
            ports: {
              ...(parsedPorts.inputs.length > 0 ? { inputs: parsedPorts.inputs } : {}),
              ...(parsedPorts.outputs.length > 0 ? { outputs: parsedPorts.outputs } : {}),
            },
          }
        : {}),
    };
  } else if (tab.nodeMode === "script_command") {
    const prevScript = node.overrides.script ?? prefab?.defaults?.script ?? { command: "" };
    patch = { script: { ...prevScript, runtime: "command", command: tab.content } };
  } else if (tab.nodeMode === "source_content") {
    const prevSource = node.overrides.source ?? prefab?.defaults?.source ?? { active: true };
    patch = { source: { ...prevSource, defaultContent: tab.content } };
  } else {
    patch = { persona: tab.content };
  }
  await transport.rpc("graph.apply", {
    graphId: topology.id,
    baseVersion: topology.version,
    idempotencyKey: `editor-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    commitMode: "draft",
    message: `编辑器更新 ${tab.nodeUid}`,
    ops: [{ op: "patch_node_overrides", uid: tab.nodeUid, patch }],
  });
  return true;
}

export async function saveEditorTabCopy(params: {
  tab: EditorTab;
  baseUrl: string;
  authToken?: string;
}): Promise<{ rel: string; copyTab: EditorTab }> {
  const rel = `copies/${params.tab.title}`;
  const saved = await writeMountFile({
    baseUrl: params.baseUrl,
    alias: "workspace",
    relativePath: rel,
    body: params.tab.content,
    contentType: "text/plain; charset=utf-8",
    token: params.authToken,
  });
  notifyMountsChanged();
  return {
    rel,
    copyTab: {
      ...params.tab,
      id: `file:workspace/${rel}`,
      alias: "workspace",
      relativePath: rel,
      readonly: false,
      uri: saved.uri,
      savedContent: params.tab.content,
      sizeBytes: saved.sizeBytes,
      docRevision: Date.now(),
    },
  };
}
