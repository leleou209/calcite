/**
 * 资源引入器挂载表单与新建文件夹表单（U09 内部拆分）。
 */
import type { MutableRefObject } from "react";
import type { MountKind } from "../../types.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";

export interface MountFormState {
  path: string;
  alias: string;
  label: string;
  kind: MountKind;
  access: "readonly" | "readwrite";
}

export function ResourceMkdirForm({
  L,
  mkdirName,
  setMkdirName,
  mkdirError,
  setMkdirError,
  mkdirBusy,
  submitMkdir,
  onCancel,
}: {
  L: (zh: string, en: string) => string;
  mkdirName: string;
  setMkdirName: (value: string) => void;
  mkdirError: string | null;
  setMkdirError: (err: string | null) => void;
  mkdirBusy: boolean;
  submitMkdir: () => void;
  onCancel?: () => void;
}) {
  return (
    <section className="resource-add-form" data-testid="resource-mkdir-form">
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <input
          data-testid="resource-mkdir-input"
          value={mkdirName}
          placeholder={L("例如 docs/reports 或 assets/raw", "e.g. docs/reports or assets/raw")}
          onChange={(e) => {
            setMkdirName(e.target.value);
            if (mkdirError) setMkdirError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onCancel?.();
            } else if (e.key === "Enter") {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              submitMkdir();
            }
          }}
          style={{ flex: 1, minWidth: 0 }}
        />
        <button
          type="button"
          className="btn small primary"
          data-testid="resource-mkdir-submit"
          disabled={mkdirBusy}
          onClick={submitMkdir}
        >
          {mkdirBusy ? L("创建中…", "Creating…") : L("创建", "Create")}
        </button>
      </div>
      {mkdirError && (
        <div className="resource-error" data-testid="resource-mkdir-error" role="alert" style={{ marginTop: 6 }}>
          {mkdirError}
        </div>
      )}
    </section>
  );
}

export function ResourceAddMountForm({
  L,
  locale,
  form,
  setForm,
  formError,
  formErrorRef,
  bridge,
  kindOptions,
  submitting,
  browseDirectory,
  submitAdd,
  onCancel,
}: {
  L: (zh: string, en: string) => string;
  locale: string;
  form: MountFormState;
  setForm: (updater: (current: MountFormState) => MountFormState) => void;
  formError: string | null;
  formErrorRef: MutableRefObject<HTMLDivElement | null>;
  bridge: unknown;
  kindOptions: Array<{ value: MountKind; label: string; hint?: string }>;
  submitting: boolean;
  browseDirectory: () => Promise<void>;
  submitAdd: () => Promise<void>;
  onCancel: () => void;
}) {
  return (
    <section className="resource-add-form" data-testid="mount-form" style={{ maxHeight: "48vh", overflowY: "auto" }}>
      {formError && (
        <div ref={formErrorRef} className="resource-error" data-testid="mount-form-error" role="alert">
          {formError}
        </div>
      )}
      <div className="resource-form-row">
        <label>
          <span>{L("本地目录路径", "Local Directory Path")}</span>
          <input
            className="mono"
            value={form.path}
            placeholder={L("C:/Users/me/projects/media 或 /home/me/docs", "e.g. C:/Users/me/media or /home/me/docs")}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setForm((current) => ({ ...current, path: event.target.value }))}
          />
        </label>
        {Boolean(bridge) && (
          <button
            type="button"
            className="btn small"
            data-testid="mount-browse-dir"
            onClick={() => void browseDirectory()}
          >
            {L("浏览文件夹…", "Browse…")}
          </button>
        )}
      </div>
      <div className="resource-form-grid">
        <label>
          <span>{L("别名 · @", "Alias · @")}</span>
          <input
            value={form.alias}
            placeholder="my-media"
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setForm((current) => ({ ...current, alias: event.target.value }))}
          />
        </label>
        <label>
          <span>{L("显示名称（可选）", "Display Name (Optional)")}</span>
          <input
            value={form.label}
            placeholder={L("品牌素材库", "Brand Assets")}
            onChange={(event) => setForm((current) => ({ ...current, label: event.target.value }))}
          />
        </label>
      </div>
      <div className="resource-form-grid">
        <label>
          <span>{L("类型", "Type")}</span>
          <CalciteSelect
            value={form.kind}
            onValueChange={(value) => setForm((current) => ({ ...current, kind: value as MountKind }))}
            options={kindOptions}
            ariaLabel={L("挂载类型", "Mount Type")}
            compact
          />
        </label>
        <label>
          <span>{L("权限", "Access")}</span>
          <CalciteSelect
            value={form.access}
            onValueChange={(value) =>
              setForm((current) => ({ ...current, access: value as "readonly" | "readwrite" }))
            }
            options={[
              {
                value: "readonly",
                label: L("只读 RO（推荐）", "Read-only RO (Recommended)"),
                hint: L("节点不可写入", "Nodes cannot write"),
              },
              {
                value: "readwrite",
                label: L("可写 RW", "Read/Write RW"),
                hint: L("允许节点写入", "Nodes can write"),
              },
            ]}
            ariaLabel={L("挂载权限", "Mount Access")}
            compact
          />
        </label>
      </div>
      {form.access === "readwrite" && (
        <div className="resource-warn" role="alert" data-testid="mount-rw-warning">
          {locale === "en-US" ? (
            <>
              <UiIcon name="alert" size={11} /> Read/write mounts allow nodes to modify this folder. External Git repos
              check out in isolated <span className="mono">.calcite/worktrees/mounts/</span>, while plain folders may be
              written directly.
            </>
          ) : (
            <>
              <UiIcon name="alert" size={11} /> 可写挂载允许节点修改该目录；外部仓库默认在{" "}
              <span className="mono">.calcite/worktrees/mounts/</span> 隔离签出，但普通文件夹可能被直接写入，请确认来源可信。
            </>
          )}
        </div>
      )}
      <div className="resource-form-actions">
        <button type="button" className="btn small" onClick={onCancel}>
          {L("取消", "Cancel")}
        </button>
        <button type="button" className="btn small primary" disabled={submitting} onClick={() => void submitAdd()}>
          {submitting ? L("挂载中…", "Mounting…") : L("挂载此目录", "Mount Folder")}
        </button>
      </div>
    </section>
  );
}
