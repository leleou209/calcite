/**
 * @calcite/workbench —— 设置 → 内置组件 → EL 画布（Excalidraw）设置面板。
 */
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import type {
  BuiltinComponentsPrefsSnapshot,
  ExcalidrawDefaultFormat,
} from "../../lib/builtin-components-prefs.ts";

export interface ExcalidrawSettingsPanelsProps {
  L: (zh: string, en: string) => string;
  prefs: BuiltinComponentsPrefsSnapshot;
  updatePrefs: (updater: (prev: BuiltinComponentsPrefsSnapshot) => BuiltinComponentsPrefsSnapshot) => void;
  newLibName: string;
  setNewLibName: (v: string) => void;
  newLibLocation: string;
  setNewLibLocation: (v: string) => void;
  handlePickLibraryFile: () => Promise<void>;
  handleAddExcalidrawLibrary: () => void;
}

export function ExcalidrawMainContent(p: ExcalidrawSettingsPanelsProps) {
  const { L, prefs, updatePrefs } = p;
  return (
    <>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <UiIcon name="pen-tool" size={16} />
          <span className="eyebrow" style={{ margin: 0 }}>{L("EL 画布（Excalidraw）· 仓库与素材库管理", "EL Canvas (Excalidraw) · Repository & Libraries")}</span>
        </div>
        <span className={`tag ${prefs.excalidraw.enabled ? "green" : ""}`}>
          {prefs.excalidraw.enabled ? L("已启用", "Enabled") : L("已停用", "Disabled")}
        </span>
      </div>

      <label className="check-row" style={{ alignItems: "flex-start" }}>
        <input
          type="checkbox"
          data-testid="comp-el-enabled-toggle"
          checked={prefs.excalidraw.enabled}
          onChange={(e) =>
            updatePrefs((prev) => ({
              ...prev,
              excalidraw: { ...prev.excalidraw, enabled: e.target.checked },
            }))
          }
        />
        <span>
          <strong>{L("启用 EL 画布（Excalidraw 白板与截图批注）", "Enable EL Canvas (Excalidraw Boards & Annotations)")}</strong>
          <div className="hint" style={{ marginTop: 2 }}>
            {L("支持 .excalidraw 与 Obsidian .excalidraw.md 双格式读写，以及图流画板节点双轨输出。", "Supports .excalidraw & Obsidian .excalidraw.md files and workflow board nodes.")}
          </div>
        </span>
      </label>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <div className="field" style={{ margin: 0 }}>
          <label>{L("画板默认保存目录（相对于 @workspace）", "Default Board Save Directory (@workspace)")}</label>
          <input
            type="text"
            data-testid="comp-el-save-dir"
            disabled={!prefs.excalidraw.enabled}
            value={prefs.excalidraw.defaultSaveDir}
            placeholder="boards"
            onChange={(e) =>
              updatePrefs((prev) => ({
                ...prev,
                excalidraw: { ...prev.excalidraw, defaultSaveDir: e.target.value },
              }))
            }
          />
        </div>
        <div className="field" style={{ margin: 0 }}>
          <label>{L("新建画板默认格式", "Default File Format")}</label>
          <CalciteSelect
            testId="comp-el-format"
            disabled={!prefs.excalidraw.enabled}
            value={prefs.excalidraw.defaultFileFormat}
            ariaLabel={L("选择 EL 画布默认文件格式", "Select default EL canvas format")}
            onValueChange={(val) =>
              updatePrefs((prev) => ({
                ...prev,
                excalidraw: { ...prev.excalidraw, defaultFileFormat: val as ExcalidrawDefaultFormat },
              }))
            }
            options={[
              { value: "excalidraw", label: L(".excalidraw 标准 JSON（通用推荐）", ".excalidraw Standard JSON") },
              { value: "obsidian_md", label: L(".excalidraw.md（Obsidian 双向兼容）", ".excalidraw.md (Obsidian Compatible)") },
            ]}
          />
        </div>
      </div>

      <div style={{ display: "grid", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span className="eyebrow" style={{ margin: 0 }}>
            {L(`素材库仓库（.excalidrawlib · ${prefs.excalidraw.libraries.length} 套）`, `Library Repository (.excalidrawlib · ${prefs.excalidraw.libraries.length})`)}
          </span>
          <span className="hint">
            {L(
              `已启用 ${prefs.excalidraw.libraries.filter((l) => l.enabled).length} 套`,
              `${prefs.excalidraw.libraries.filter((l) => l.enabled).length} active`,
            )}
          </span>
        </div>

        <div style={{ display: "grid", gap: 6 }}>
          {prefs.excalidraw.libraries.map((lib) => (
            <div
              key={lib.id}
              data-testid={`comp-el-lib-${lib.id}`}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                padding: "8px 10px",
                borderRadius: 9,
                border: "1px solid var(--border)",
                background: "var(--surface-2)",
              }}
            >
              <label className="check-row" style={{ margin: 0, flex: "1 1 auto", minWidth: 0 }}>
                <input
                  type="checkbox"
                  disabled={!prefs.excalidraw.enabled}
                  checked={lib.enabled}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    updatePrefs((prev) => ({
                      ...prev,
                      excalidraw: {
                        ...prev.excalidraw,
                        libraries: prev.excalidraw.libraries.map((item) =>
                          item.id === lib.id ? { ...item, enabled: checked } : item,
                        ),
                      },
                    }));
                  }}
                />
                <span style={{ minWidth: 0, display: "grid", gap: 2 }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 12.5 }}>{lib.name}</strong>
                    <span className="tag" style={{ fontSize: 10 }}>
                      {lib.source === "builtin" ? L("内置", "Built-in") : lib.source === "url" ? "URL" : L("本地", "Local")}
                    </span>
                  </span>
                  <span className="hint mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {lib.descriptionZh || lib.descriptionEn
                      ? L(lib.descriptionZh ?? lib.location, lib.descriptionEn ?? lib.location)
                      : lib.location}
                  </span>
                </span>
              </label>

              {lib.source !== "builtin" && (
                <button
                  type="button"
                  className="btn tiny ghost"
                  aria-label={L(`移除 ${lib.name}`, `Remove ${lib.name}`)}
                  onClick={() =>
                    updatePrefs((prev) => ({
                      ...prev,
                      excalidraw: {
                        ...prev.excalidraw,
                        libraries: prev.excalidraw.libraries.filter((item) => item.id !== lib.id),
                      },
                    }))
                  }
                >
                  <UiIcon name="trash" size={12} />
                </button>
              )}
            </div>
          ))}
        </div>

        <div
          style={{
            display: "grid",
            gap: 8,
            padding: "10px 12px",
            borderRadius: 9,
            border: "1px dashed var(--border)",
            background: "var(--surface-1)",
          }}
        >
          <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-1)" }}>
            {L("导入本地 .excalidrawlib 或远程素材库链接", "Add Local .excalidrawlib or Remote URL")}
          </span>
          <div style={{ display: "grid", gridTemplateColumns: "160px 1fr auto auto", gap: 6 }}>
            <input
              type="text"
              data-testid="comp-el-lib-name-input"
              disabled={!prefs.excalidraw.enabled}
              value={p.newLibName}
              placeholder={L("素材库名称", "Library name")}
              onChange={(e) => p.setNewLibName(e.target.value)}
            />
            <input
              type="text"
              data-testid="comp-el-lib-loc-input"
              disabled={!prefs.excalidraw.enabled}
              value={p.newLibLocation}
              placeholder={L("本地文件路径或 https://...excalidrawlib", "Local path or https://...excalidrawlib")}
              onChange={(e) => p.setNewLibLocation(e.target.value)}
            />
            <button
              type="button"
              className="btn small"
              disabled={!prefs.excalidraw.enabled}
              onClick={() => void p.handlePickLibraryFile()}
              title={L("选择本地 .excalidrawlib 文件", "Pick local .excalidrawlib file")}
            >
              <UiIcon name="folder-open" size={12} /> {L("浏览", "Browse")}
            </button>
            <button
              type="button"
              className="btn small primary"
              data-testid="comp-el-lib-add-btn"
              disabled={!prefs.excalidraw.enabled || !p.newLibLocation.trim()}
              onClick={p.handleAddExcalidrawLibrary}
            >
              <UiIcon name="plus" size={12} /> {L("添加", "Add")}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

export function ExcalidrawSubTopPanel(p: Pick<ExcalidrawSettingsPanelsProps, "L" | "prefs" | "updatePrefs">) {
  const { L, prefs, updatePrefs } = p;
  return (
    <section className="paper-panel" data-testid="comp-panel-excalidraw-subtop" style={{ display: "grid", gap: 12 }}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("EL 画布默认行为", "EL Canvas Defaults")}</span>

      <label className="check-row">
        <input
          type="checkbox"
          data-testid="comp-el-show-grid"
          disabled={!prefs.excalidraw.enabled}
          checked={prefs.excalidraw.showGrid}
          onChange={(e) =>
            updatePrefs((prev) => ({
              ...prev,
              excalidraw: { ...prev.excalidraw, showGrid: e.target.checked },
            }))
          }
        />
        <span>{L("打开画板时默认显示对齐网格", "Show alignment grid by default")}</span>
      </label>

      <label className="check-row">
        <input
          type="checkbox"
          data-testid="comp-el-follow-theme"
          disabled={!prefs.excalidraw.enabled}
          checked={prefs.excalidraw.followTheme}
          onChange={(e) =>
            updatePrefs((prev) => ({
              ...prev,
              excalidraw: { ...prev.excalidraw, followTheme: e.target.checked },
            }))
          }
        />
        <span>{L("画板主题跟随方解石深色/浅色外观", "Follow Calcite light/dark theme")}</span>
      </label>

      <div className="field" style={{ margin: 0 }}>
        <label>{L("自动保存间隔", "Auto-save Interval")}</label>
        <CalciteSelect
          testId="comp-el-autosave"
          disabled={!prefs.excalidraw.enabled}
          value={String(prefs.excalidraw.autoSaveIntervalSec)}
          ariaLabel={L("选择 EL 画布自动保存间隔", "Select auto-save interval")}
          onValueChange={(val) =>
            updatePrefs((prev) => ({
              ...prev,
              excalidraw: { ...prev.excalidraw, autoSaveIntervalSec: Number(val) || 0 },
            }))
          }
          options={[
            { value: "0", label: L("仅手动保存 (Ctrl+S)", "Manual only (Ctrl+S)") },
            { value: "10", label: L("每 10 秒自动保存", "Every 10 seconds") },
            { value: "15", label: L("每 15 秒自动保存（推荐）", "Every 15 seconds (Recommended)") },
            { value: "30", label: L("每 30 秒自动保存", "Every 30 seconds") },
            { value: "60", label: L("每 60 秒自动保存", "Every 60 seconds") },
          ]}
        />
      </div>
    </section>
  );
}

export function ExcalidrawSubBottomPanel(p: Pick<ExcalidrawSettingsPanelsProps, "L" | "prefs" | "updatePrefs">) {
  const { L, prefs, updatePrefs } = p;
  return (
    <section className="paper-panel" data-testid="comp-panel-excalidraw-subbottom" style={{ display: "grid", gap: 12 }}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("PNG 导出与画布节点同步", "PNG Export & Node Sync")}</span>

      <div className="field" style={{ margin: 0 }}>
        <label>{L("导出 PNG 清晰度倍率", "PNG Export Scale")}</label>
        <CalciteSelect
          testId="comp-el-export-scale"
          disabled={!prefs.excalidraw.enabled}
          value={String(prefs.excalidraw.exportScale)}
          ariaLabel={L("选择 PNG 导出清晰度倍率", "Select PNG export scale")}
          onValueChange={(val) => {
            const scale = val === "1" ? 1 : val === "3" ? 3 : 2;
            updatePrefs((prev) => ({
              ...prev,
              excalidraw: { ...prev.excalidraw, exportScale: scale },
            }));
          }}
          options={[
            { value: "1", label: L("1x 标准清晰度（体积最小）", "1x Standard (Smallest)") },
            { value: "2", label: L("2x 高清（默认推荐 · 适合多模态识图）", "2x Retina (Recommended for Vision AI)") },
            { value: "3", label: L("3x 超清（适合复杂架构图）", "3x Ultra HD (Detailed diagrams)") },
          ]}
        />
      </div>

      <label className="check-row">
        <input
          type="checkbox"
          data-testid="comp-el-export-bg"
          disabled={!prefs.excalidraw.enabled}
          checked={prefs.excalidraw.exportWithBackground}
          onChange={(e) =>
            updatePrefs((prev) => ({
              ...prev,
              excalidraw: { ...prev.excalidraw, exportWithBackground: e.target.checked },
            }))
          }
        />
        <span>{L("导出 PNG 时保留画板背景色（取消则为透明底）", "Include canvas background color in PNG exports")}</span>
      </label>
    </section>
  );
}
