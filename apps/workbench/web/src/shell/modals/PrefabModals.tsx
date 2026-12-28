import { useEffect, useState } from "react";
import type { Prefab } from "../../types.ts";
import { MarkdownField } from "../../components/MarkdownField.tsx";
import { formatConfigFieldName } from "../../lib/ui-labels.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { Modal, nodeLabelOf, type ModalHostProps } from "./ModalFrame.tsx";

export function PrefabApplyModal(props: ModalHostProps & { close: () => void; nodeUid: string; fields?: string[] }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const node = props.server.topology?.nodes[props.nodeUid];
  const overrideFields = Object.keys(node?.overrides ?? {});
  const [impact, setImpact] = useState<Array<{ graphId: string; nodeUid: string; nodeLabel: string; overriddenByInstance: boolean }>>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set(props.fields && props.fields.length > 0 ? props.fields : overrideFields));
  const [busy, setBusy] = useState(false);
  const prefab = node?.prefabId ? props.server.prefabs[node.prefabId] : undefined;
  const builtin = prefab?.builtin === true;

  useEffect(() => {
    if (!node?.prefabId) return;
    props.transport.rpc<typeof impact>("prefab.preview_apply", { prefabId: node.prefabId, overrides: node.overrides, fields: [...selected] })
      .then((res) => setImpact(Array.isArray(res) ? res : []))
      .catch(() => setImpact([]));
  }, [props.transport, props.nodeUid, props.server.topology, node?.prefabId, [...selected].sort().join("|")]);

  const apply = async (): Promise<void> => {
    if (busy) return;
    if (!node?.prefabId || !prefab) {
      props.interactionStore.notify(L("当前节点没有关联预制件；请使用「另存为新预制件」", "This node is not linked to a prefab; use Save as New Prefab instead"), "warn");
      return;
    }
    if (builtin) {
      props.interactionStore.closeModal();
      props.interactionStore.openModal("save-variant", { uid: props.nodeUid });
      return;
    }
    if (selected.size === 0) {
      props.interactionStore.notify(L("请至少勾选一项要同步的修改", "Select at least one override to sync"), "warn");
      return;
    }
    const previousVersion = props.server.topology?.version ?? 0;
    setBusy(true);
    try {
      await props.transport.rpc("prefab.apply_from_instance", {
        prefabId: node.prefabId,
        overrides: node.overrides,
        fields: [...selected],
        graphId: props.server.activeGraphId,
        nodeUid: props.nodeUid,
        baseVersion: previousVersion,
      });
      props.interactionStore.pushUndoVersion(previousVersion);
      await props.onRefresh();
      props.close();
      props.interactionStore.notify(L("选中的修改已同步到预制件", "Selected overrides pushed to prefab"), "success");
    } catch (err) {
      const e = err as { httpStatus?: number; data?: Record<string, unknown>; message?: string };
      if (e.httpStatus === 409) {
        props.interactionStore.openConflict({
          method: "prefab.apply_from_instance",
          baseVersion: previousVersion,
          currentVersion: Number(e.data?.currentVersion ?? previousVersion + 1),
          failedOps: [{ op: "prefab.apply_from_instance", uid: props.nodeUid }],
          message: e.message,
        });
        props.close();
      } else {
        props.interactionStore.notify((err as Error).message, "error");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={L("同步修改到预制件", "Push Changes to Prefab")}
      subtitle={builtin ? L("内置预制件不可直接修改，可另存为新预制件", "Built-in prefabs are read-only; save as a new custom prefab instead") : L("勾选要同步的配置项并预览影响范围", "Choose overrides to push back and preview affected nodes")}
      onClose={props.close}
      footer={<><button className="btn ghost" disabled={busy} onClick={props.close}>{L("取消", "Cancel")}</button><button className="btn primary" disabled={busy} onClick={() => void apply()}>{busy ? L("同步中…", "Applying…") : builtin ? L("另存为新预制件", "Save as New Prefab") : L(`确认同步 ${selected.size} 项修改`, `Push ${selected.size} Overrides`)}</button></>}
    >
      <p>{L(`将影响当前项目中 ${impact.length} 个关联节点；已有个性覆写的配置不会被覆盖。`, `Will affect ${impact.length} linked nodes in this project; node-level overrides will not be overwritten.`)}</p>
      {builtin ? (
        <p className="warn-text">{L("内置预制件只读，不可直接写回；将引导你另存为新预制件。", "Built-in prefabs are read-only. Continue to save your edits as a new project prefab.")}</p>
      ) : (
        <section className="insp-section">
          <h3>{L("选择要同步的修改项", "Select Overrides to Push")}</h3>
          {overrideFields.length === 0 && <p className="hint">{L("当前节点没有个性覆写。", "No overrides on this node.")}</p>}
          {overrideFields.map((field) => (
            <label key={field} className="override-check-row">
              <input
                type="checkbox"
                checked={selected.has(field)}
                onChange={(e) => {
                  const next = new Set(selected);
                  if (e.target.checked) next.add(field);
                  else next.delete(field);
                  setSelected(next);
                }}
              />
              <b>{locale === "en-US" ? field : formatConfigFieldName(field)}</b>
            </label>
          ))}
        </section>
      )}
      <ul className="impact-list">
        {impact.map((item) => (
          <li key={`${item.graphId}-${item.nodeUid}`}>
            <b>{item.nodeLabel}</b>
            <span className={item.overriddenByInstance ? "warn-text" : "hint"}>{item.overriddenByInstance ? L("已有个性覆写，不受影响", "Overridden locally, unaffected") : L("将跟随预制件更新", "Will inherit update")}</span>
          </li>
        ))}
        {impact.length === 0 && <li className="hint">{L("没有其他节点受影响。", "No other nodes affected.")}</li>}
      </ul>
    </Modal>
  );
}

const PRIMITIVE_TO_BUILTIN: Record<string, string> = {
  source: "builtin:source-task",
  worker: "builtin:engineer",
  judge: "builtin:inspector",
  script: "builtin:script-test",
  gate: "builtin:gate-approve",
  sink: "builtin:sink-artifact",
  subgraph: "builtin:engineer",
};

export function SaveVariantModal(props: ModalHostProps & { close: () => void; nodeUid: string }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const node = props.server.topology?.nodes[props.nodeUid];
  const prefab = node?.prefabId ? props.server.prefabs[node.prefabId] : undefined;
  const nodeLabel = nodeLabelOf(props.server.topology, props.nodeUid);
  const [suffix, setSuffix] = useState(`${(node?.prefabId ?? node?.primitive ?? "node").split(":").pop() ?? "node"}-v2`);
  const [name, setName] = useState(() => `${prefab?.name ?? nodeLabel}${pickLocale(locale, " · 副本", " · Copy")}`);
  const [description, setDescription] = useState(() => prefab?.description ?? pickLocale(locale, "从当前节点另存的预制件", "Custom prefab saved from this node"));
  const [mode, setMode] = useState<"variant" | "standalone">(node?.prefabId ? "variant" : "standalone");
  const [rebind, setRebind] = useState(true);
  const [busy, setBusy] = useState(false);

  const submit = async (): Promise<void> => {
    if (!node) return;
    if (!/^[A-Za-z0-9._-]+$/.test(suffix)) {
      props.interactionStore.notify(L("预制件标识后缀只能包含字母、数字、点、下划线、连字符", "Prefab ID suffix may only contain letters, digits, ., _, and -"), "warn");
      return;
    }
    const previousVersion = props.server.topology?.version ?? 0;
    setBusy(true);
    try {
      const sourcePrefabId = node.prefabId ?? PRIMITIVE_TO_BUILTIN[node.primitive] ?? "builtin:engineer";
      const created = await props.transport.rpc<Prefab>("prefab.save_from_instance", {
        prefabId: sourcePrefabId,
        overrides: node.overrides,
        newPrefabId: `ws:${suffix}`,
        name: name.trim() || `ws:${suffix}`,
        description: description.trim(),
        asVariant: node.prefabId ? mode === "variant" : false,
      });
      if (rebind) {
        await props.transport.rpc("graph.apply", {
          graphId: props.server.activeGraphId,
          baseVersion: previousVersion,
          idempotencyKey: `save-variant-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          commitMode: "draft",
          ops: [{ op: "rebind_node_prefab", uid: props.nodeUid, prefabId: created.id, clearMatchingOverrides: true }],
        });
        props.interactionStore.pushUndoVersion(previousVersion);
      }
      await props.onRefresh();
      props.close();
      props.interactionStore.notify(
        L(`已创建预制件「${created.name || created.id}」${rebind ? "并关联当前节点" : ""}`, `Created prefab "${created.name || created.id}"${rebind ? " and linked current node" : ""}`),
        "success",
      );
    } catch (err) {
      const e = err as { httpStatus?: number; data?: Record<string, unknown>; message?: string };
      if (e.httpStatus === 409 && (e as { domainCode?: string }).domainCode === "ALREADY_EXISTS") {
        props.interactionStore.notify((err as Error).message, "error");
      } else if (e.httpStatus === 409) {
        props.interactionStore.openConflict({
          method: "prefab.save_from_instance",
          baseVersion: previousVersion,
          currentVersion: Number(e.data?.currentVersion ?? previousVersion + 1),
          failedOps: [],
          message: e.message,
        });
        props.close();
      } else {
        props.interactionStore.notify((err as Error).message, "error");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={L("另存为新预制件", "Save as New Prefab")}
      subtitle={nodeLabel}
      onClose={props.close}
      footer={<><button className="btn ghost" onClick={props.close}>{L("取消", "Cancel")}</button><button className="btn primary" disabled={busy} onClick={() => void submit()}>{busy ? L("创建中…", "Creating…") : L("创建预制件", "Create Prefab")}</button></>}
    >
      <label className="field">
        <span>{L("预制件标识（固定 ws: 前缀）", "Prefab ID (ws: prefix)")}</span>
        <div className="ws-prefix-row"><b className="mono">ws:</b><input value={suffix} onChange={(e) => setSuffix(e.target.value)} placeholder="coder-strict-v2" /></div>
      </label>
      <label className="field"><span>{L("展示名称", "Display Name")}</span><input value={name} onChange={(e) => setName(e.target.value)} /></label>
      <div className="field"><span>{L("描述", "Description")}</span><MarkdownField compact rows={3} value={description} onChange={setDescription} placeholder={L("输入预制件描述（支持 Markdown）", "Enter prefab description (Markdown supported)")} /></div>
      <div className="variant-radio">
        <label className="variant-radio-item">
          <input type="radio" name="variant-mode" checked={mode === "variant"} disabled={!node?.prefabId} onChange={() => setMode("variant")} />
          <b>{L("基于原预制件派生", "Derive Variant")}</b><span>{L("仅存个性覆写，跟随原预制件更新", "Stores overrides only and inherits base updates")}</span>
        </label>
        <label className="variant-radio-item">
          <input type="radio" name="variant-mode" checked={mode === "standalone"} onChange={() => setMode("standalone")} />
          <b>{L("另存为独立预制件", "Standalone Prefab")}</b><span>{L("保存当前完整配置，不依赖原预制件", "Snapshots full config with no base dependency")}</span>
        </label>
      </div>
      <label className="check-row">
        <input type="checkbox" checked={rebind} onChange={(e) => setRebind(e.target.checked)} />
        {L("创建后将当前节点关联到此预制件", "Link current node to this prefab after creation")}
      </label>
      {!node?.prefabId && <p className="hint">{L("当前为独立节点：将基于默认配置另存为独立预制件。", "Standalone node: will be saved as a standalone prefab.")}</p>}
    </Modal>
  );
}
