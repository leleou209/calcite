import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";

interface WorkTerminalStepDraft {
  id: string;
  label?: string;
  command: string;
  longRunning?: boolean;
  timeoutMs?: number;
}

interface WorkTerminalDraft {
  steps?: WorkTerminalStepDraft[];
  cwd?: string;
  shell?: "powershell" | "cmd" | "bash";
  readiness?: {
    kind: "stdout_regex" | "tcp_port" | "http_ok" | "stable_ms";
    pattern?: string;
    port?: number;
    url?: string;
    stableMs?: number;
  };
  stallTimeoutMs?: number;
  errorPattern?: string;
  attachToTerminalDock?: boolean;
}

interface WorkBrowserDraft {
  displayMode?: "headless" | "dock_tab" | "standalone_window";
  sourceMode?: "file_bundle" | "port_watch" | "url";
  lifecycleMode?: "live_host" | "oneshot_inspect";
  entryPath?: string;
  watchPort?: number;
  watchPath?: string;
  url?: string;
  autoReload?: boolean;
  cookiePolicy?: "persistent" | "session" | "incognito";
  enableAppBridge?: boolean;
  bridgeBlackboardKeys?: string[];
}

interface FlowLoopDraft {
  role?: "driver" | "go_back";
  mode?: "for_each" | "count" | "while";
  count?: number;
  condition?: {
    kind: "non_empty" | "contains" | "regex" | "equals" | "json_truthy" | "always";
    pattern?: string;
    jsonPath?: string;
    negate?: boolean;
  };
  maxIterations?: number;
  cooldownMs?: number;
  collectMode?: "array_json" | "newline" | "last";
  carryStateKey?: string;
}

export function WorkTerminalNodeEditor(props: {
  locale: LocaleId;
  value: Record<string, unknown> | undefined;
  onChange: (next: Record<string, unknown>, opts?: { immediate?: boolean }) => void;
}) {
  const { locale, onChange } = props;
  const cfg = (props.value ?? {}) as WorkTerminalDraft;
  const steps: WorkTerminalStepDraft[] =
    Array.isArray(cfg.steps) && cfg.steps.length > 0
      ? cfg.steps
      : [{ id: "step_1", label: pickLocale(locale, "启动命令", "Start Command"), command: "", longRunning: false }];
  const patch = (partial: Partial<WorkTerminalDraft>, opts?: { immediate?: boolean }) => {
    onChange({ ...cfg, ...partial } as Record<string, unknown>, opts);
  };
  const updateStep = (index: number, partial: Partial<WorkTerminalStepDraft>, opts?: { immediate?: boolean }) => {
    const next = steps.map((s, idx) => (idx === index ? { ...s, ...partial } : s));
    patch({ steps: next }, opts);
  };
  const lastStep = steps[steps.length - 1];
  const isLongRunning = lastStep?.longRunning === true;
  const readiness = cfg.readiness ?? { kind: "stable_ms", stableMs: 1000 };

  return (
    <div className="w29-editor-panel" data-testid="inspector-work-terminal-editor">
      <div className="w29-editor-head">
        <span className="field-label">{pickLocale(locale, "有序命令队列", "Sequential Command Steps")}</span>
        <button
          type="button"
          className="btn tiny"
          onClick={() => {
            const nextSteps = steps.map((s) => ({ ...s, longRunning: false }));
            nextSteps.push({
              id: `step_${nextSteps.length + 1}`,
              label: pickLocale(locale, `步骤 ${nextSteps.length + 1}`, `Step ${nextSteps.length + 1}`),
              command: "",
              longRunning: false,
            });
            patch({ steps: nextSteps }, { immediate: true });
          }}
        >
          {pickLocale(locale, "+ 添加步骤", "+ Add Step")}
        </button>
      </div>

      <div className="w29-steps-list">
        {steps.map((step, idx) => {
          const isLast = idx === steps.length - 1;
          return (
            <div key={step.id || idx} className="w29-step-card">
              <div className="w29-step-row">
                <span className="w29-step-badge">#{idx + 1}</span>
                <input
                  value={step.label ?? ""}
                  placeholder={pickLocale(locale, "步骤名称", "Step label")}
                  onChange={(e) => updateStep(idx, { label: e.target.value })}
                />
                {steps.length > 1 && (
                  <button
                    type="button"
                    className="btn tiny ghost"
                    onClick={() =>
                      patch({ steps: steps.filter((_, i) => i !== idx) }, { immediate: true })
                    }
                  >
                    {pickLocale(locale, "删", "Del")}
                  </button>
                )}
              </div>
              <input
                className="mono"
                value={step.command}
                placeholder={pickLocale(locale, "输入终端命令（如 pnpm dev）", "Shell command (e.g. pnpm dev)")}
                onChange={(e) => updateStep(idx, { command: e.target.value })}
              />
              {isLast && (
                <label className="w29-check-row">
                  <input
                    type="checkbox"
                    checked={step.longRunning === true}
                    onChange={(e) => updateStep(idx, { longRunning: e.target.checked }, { immediate: true })}
                  />
                  <span>
                    {pickLocale(
                      locale,
                      "末步为常驻进程（就绪后维持运行并向下游发射信号）",
                      "Long-running daemon step (stays sustained and emits ready signal)",
                    )}
                  </span>
                </label>
              )}
            </div>
          );
        })}
      </div>

      {isLongRunning && (
        <div className="w29-subbox">
          <span className="field-label">{pickLocale(locale, "就绪探针", "Readiness Probe")}</span>
          <CalciteSelect
            value={readiness.kind}
            ariaLabel={pickLocale(locale, "就绪探针类型", "Readiness Probe Kind")}
            options={[
              { value: "stdout_regex", label: pickLocale(locale, "输出正则匹配 (stdout)", "Stdout Regex Match") },
              { value: "tcp_port", label: pickLocale(locale, "本机 TCP 端口监听", "Localhost TCP Port") },
              { value: "http_ok", label: pickLocale(locale, "本机 HTTP 200 健康检查", "Localhost HTTP OK") },
              { value: "stable_ms", label: pickLocale(locale, "稳定存活时长 (ms)", "Stable Survival (ms)") },
            ]}
            onValueChange={(next) =>
              patch(
                {
                  readiness: {
                    ...readiness,
                    kind: next as NonNullable<WorkTerminalDraft["readiness"]>["kind"],
                  },
                },
                { immediate: true },
              )
            }
          />
          {readiness.kind === "stdout_regex" && (
            <input
              className="mono"
              value={readiness.pattern ?? ""}
              placeholder={pickLocale(locale, "正则，如 Local:\\s+http://localhost:(\\d+)", "Regex, e.g. Local:\\s+http://localhost:(\\d+)")}
              onChange={(e) => patch({ readiness: { ...readiness, pattern: e.target.value } })}
            />
          )}
          {readiness.kind === "tcp_port" && (
            <input
              type="number"
              min={1}
              max={65535}
              value={readiness.port ?? 3000}
              onChange={(e) => patch({ readiness: { ...readiness, port: Number(e.target.value) || 0 } })}
            />
          )}
          {readiness.kind === "http_ok" && (
            <input
              className="mono"
              value={readiness.url ?? "http://127.0.0.1:3000/health"}
              placeholder="http://127.0.0.1:3000/health"
              onChange={(e) => patch({ readiness: { ...readiness, url: e.target.value } })}
            />
          )}
          {readiness.kind === "stable_ms" && (
            <input
              type="number"
              min={100}
              step={100}
              value={readiness.stableMs ?? 1000}
              onChange={(e) => patch({ readiness: { ...readiness, stableMs: Number(e.target.value) || 1000 } })}
            />
          )}
        </div>
      )}

      <div className="w29-grid-2">
        <label className="w29-field">
          <span>{pickLocale(locale, "工作目录（相对）", "Working Dir (relative)")}</span>
          <input
            className="mono"
            value={cfg.cwd ?? ""}
            placeholder="."
            onChange={(e) => patch({ cwd: e.target.value })}
          />
        </label>
        <label className="w29-field">
          <span>{pickLocale(locale, "停滞阈值 (ms, 0=关)", "Stall Timeout (ms, 0=off)")}</span>
          <input
            type="number"
            min={0}
            step={1000}
            value={cfg.stallTimeoutMs ?? 0}
            onChange={(e) => patch({ stallTimeoutMs: Math.max(0, Number(e.target.value) || 0) })}
          />
        </label>
      </div>
      <label className="w29-field">
        <span>{pickLocale(locale, "致命报错正则（可选）", "Error Pattern Regex (optional)")}</span>
        <input
          className="mono"
          value={cfg.errorPattern ?? ""}
          placeholder="FATAL|EADDRINUSE"
          onChange={(e) => patch({ errorPattern: e.target.value })}
        />
      </label>
    </div>
  );
}

export function WorkBrowserNodeEditor(props: {
  locale: LocaleId;
  value: Record<string, unknown> | undefined;
  onChange: (next: Record<string, unknown>, opts?: { immediate?: boolean }) => void;
}) {
  const { locale, onChange } = props;
  const cfg = (props.value ?? {}) as WorkBrowserDraft;
  const displayMode = cfg.displayMode ?? "dock_tab";
  const sourceMode = cfg.sourceMode ?? "port_watch";
  const lifecycleMode = cfg.lifecycleMode ?? (displayMode === "headless" ? "oneshot_inspect" : "live_host");
  const patch = (partial: Partial<WorkBrowserDraft>, opts?: { immediate?: boolean }) => {
    onChange({ ...cfg, ...partial } as Record<string, unknown>, opts);
  };

  return (
    <div className="w29-editor-panel" data-testid="inspector-work-browser-editor">
      <div className="w29-grid-2">
        <div className="w29-field">
          <span>{pickLocale(locale, "显示形态", "Display Mode")}</span>
          <CalciteSelect
            value={displayMode}
            ariaLabel={pickLocale(locale, "浏览器显示形态", "Browser Display Mode")}
            options={[
              { value: "headless", label: pickLocale(locale, "后台隐藏", "Headless") },
              { value: "dock_tab", label: pickLocale(locale, "内置标签页", "Dock Tab") },
              { value: "standalone_window", label: pickLocale(locale, "独立应用窗口", "Standalone Window") },
            ]}
            onValueChange={(next) =>
              patch({ displayMode: next as WorkBrowserDraft["displayMode"] }, { immediate: true })
            }
          />
        </div>
        <div className="w29-field">
          <span>{pickLocale(locale, "生命形态", "Lifecycle")}</span>
          <CalciteSelect
            value={lifecycleMode}
            ariaLabel={pickLocale(locale, "生命形态", "Lifecycle Mode")}
            options={[
              { value: "live_host", label: pickLocale(locale, "常驻展示（自动保持存活）", "Live Host (stays active)") },
              { value: "oneshot_inspect", label: pickLocale(locale, "一次性快照（跑完即结束）", "One-shot Inspect") },
            ]}
            onValueChange={(next) =>
              patch({ lifecycleMode: next as WorkBrowserDraft["lifecycleMode"] }, { immediate: true })
            }
          />
        </div>
      </div>

      <div className="w29-field">
        <span>{pickLocale(locale, "页面载入方式", "Source Mode")}</span>
        <CalciteSelect
          value={sourceMode}
          ariaLabel={pickLocale(locale, "页面载入方式", "Source Mode")}
          options={[
            { value: "port_watch", label: pickLocale(locale, "监听本机端口（可接工作终端）", "Watch Localhost Port") },
            { value: "file_bundle", label: pickLocale(locale, "托管本地网页文件（自动只读 HTTP）", "Serve Local Web Bundle") },
            { value: "url", label: pickLocale(locale, "指定 HTTP/HTTPS 网址", "Explicit HTTP/HTTPS URL") },
          ]}
          onValueChange={(next) =>
            patch({ sourceMode: next as WorkBrowserDraft["sourceMode"] }, { immediate: true })
          }
        />
      </div>

      {sourceMode === "file_bundle" && (
        <label className="w29-field">
          <span>{pickLocale(locale, "入口文件或目录（工作区相对路径）", "Entry File / Directory (workspace relative)")}</span>
          <input
            className="mono"
            value={cfg.entryPath ?? ""}
            placeholder="dist/index.html"
            onChange={(e) => patch({ entryPath: e.target.value })}
          />
        </label>
      )}
      {sourceMode === "port_watch" && (
        <div className="w29-grid-2">
          <label className="w29-field">
            <span>{pickLocale(locale, "监听端口", "Watch Port")}</span>
            <input
              type="number"
              min={1}
              max={65535}
              value={cfg.watchPort ?? 3000}
              onChange={(e) => patch({ watchPort: Number(e.target.value) || 0 })}
            />
          </label>
          <label className="w29-field">
            <span>{pickLocale(locale, "初始路径", "Initial Path")}</span>
            <input
              className="mono"
              value={cfg.watchPath ?? "/"}
              placeholder="/"
              onChange={(e) => patch({ watchPath: e.target.value })}
            />
          </label>
        </div>
      )}
      {sourceMode === "url" && (
        <label className="w29-field">
          <span>{pickLocale(locale, "目标网址（仅 http/https）", "Target URL (http/https only)")}</span>
          <input
            className="mono"
            value={cfg.url ?? ""}
            placeholder="http://127.0.0.1:3000"
            onChange={(e) => patch({ url: e.target.value })}
          />
        </label>
      )}

      <label className="w29-check-row">
        <input
          type="checkbox"
          checked={cfg.enableAppBridge === true}
          onChange={(e) => patch({ enableAppBridge: e.target.checked }, { immediate: true })}
        />
        <span>{pickLocale(locale, "开启同源受控 App Bridge（页面回传事件与白名单黑板）", "Enable Same-Origin App Bridge")}</span>
      </label>
      {cfg.enableAppBridge === true && (
        <label className="w29-field">
          <span>{pickLocale(locale, "允许读写的黑板键（逗号分隔）", "Allowed Blackboard Keys (comma-separated)")}</span>
          <input
            className="mono"
            value={(cfg.bridgeBlackboardKeys ?? []).join(", ")}
            placeholder="app_state, counter"
            onChange={(e) =>
              patch({
                bridgeBlackboardKeys: e.target.value
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean),
              })
            }
          />
        </label>
      )}
    </div>
  );
}

export function FlowLoopNodeEditor(props: {
  locale: LocaleId;
  value: Record<string, unknown> | undefined;
  onChange: (next: Record<string, unknown>, opts?: { immediate?: boolean }) => void;
}) {
  const { locale, onChange } = props;
  const cfg = (props.value ?? {}) as FlowLoopDraft;
  const role = cfg.role ?? "driver";
  const mode = cfg.mode ?? "count";
  const cond = cfg.condition ?? { kind: "always" };
  const patch = (partial: Partial<FlowLoopDraft>, opts?: { immediate?: boolean }) => {
    onChange({ ...cfg, ...partial } as Record<string, unknown>, opts);
  };

  return (
    <div className="w29-editor-panel" data-testid="inspector-flow-loop-editor">
      <div className="w29-field">
        <span>{pickLocale(locale, "控制节点角色", "Loop Role")}</span>
        <CalciteSelect
          value={role}
          ariaLabel={pickLocale(locale, "循环控制角色", "Flow Loop Role")}
          options={[
            { value: "driver", label: pickLocale(locale, "循环激发器 (Loop Driver)", "Loop Driver") },
            { value: "go_back", label: pickLocale(locale, "回环节点 (Go Back / return)", "Go Back (return)") },
          ]}
          onValueChange={(next) => patch({ role: next as FlowLoopDraft["role"] }, { immediate: true })}
        />
      </div>

      {role === "driver" && (
        <>
          <div className="w29-grid-2">
            <div className="w29-field">
              <span>{pickLocale(locale, "激发模式", "Driver Mode")}</span>
              <CalciteSelect
                value={mode}
                ariaLabel={pickLocale(locale, "激发模式", "Driver Mode")}
                options={[
                  { value: "count", label: pickLocale(locale, "固定次数 (count)", "Fixed Count") },
                  { value: "for_each", label: pickLocale(locale, "遍历列表 (for_each)", "For Each Item") },
                  { value: "while", label: pickLocale(locale, "条件持续 (while)", "While Condition") },
                ]}
                onValueChange={(next) => patch({ mode: next as FlowLoopDraft["mode"] }, { immediate: true })}
              />
            </div>
            <div className="w29-field">
              <span>{pickLocale(locale, "汇总方式", "Collect Mode")}</span>
              <CalciteSelect
                value={cfg.collectMode ?? "array_json"}
                ariaLabel={pickLocale(locale, "汇总方式", "Collect Mode")}
                options={[
                  { value: "array_json", label: "JSON Array" },
                  { value: "newline", label: pickLocale(locale, "逐行拼接", "Newline") },
                  { value: "last", label: pickLocale(locale, "仅末轮结果", "Last Only") },
                ]}
                onValueChange={(next) => patch({ collectMode: next as FlowLoopDraft["collectMode"] }, { immediate: true })}
              />
            </div>
          </div>
          {mode === "count" && (
            <label className="w29-field">
              <span>{pickLocale(locale, "循环次数", "Iteration Count")}</span>
              <input
                type="number"
                min={1}
                max={cfg.maxIterations ?? 100}
                value={cfg.count ?? 3}
                onChange={(e) => patch({ count: Math.max(1, Number(e.target.value) || 1) })}
              />
            </label>
          )}
        </>
      )}

      {(role === "go_back" || mode === "while") && (
        <div className="w29-subbox">
          <span className="field-label">{pickLocale(locale, "确定性条件", "Deterministic Condition")}</span>
          <CalciteSelect
            value={cond.kind}
            ariaLabel={pickLocale(locale, "回环判断条件", "Loop Condition Kind")}
            options={[
              { value: "always", label: pickLocale(locale, "总是触发（受最大轮次限制）", "Always (bounded)") },
              { value: "non_empty", label: pickLocale(locale, "输入非空", "Non-empty") },
              { value: "contains", label: pickLocale(locale, "包含关键字", "Contains text") },
              { value: "equals", label: pickLocale(locale, "完全等于", "Equals text") },
              { value: "regex", label: pickLocale(locale, "正则匹配", "Regex match") },
              { value: "json_truthy", label: pickLocale(locale, "JSON 字段为真", "JSON field truthy") },
            ]}
            onValueChange={(next) =>
              patch(
                { condition: { ...cond, kind: next as NonNullable<FlowLoopDraft["condition"]>["kind"] } },
                { immediate: true },
              )
            }
          />
          {(cond.kind === "contains" || cond.kind === "equals" || cond.kind === "regex") && (
            <input
              className="mono"
              value={cond.pattern ?? ""}
              placeholder={pickLocale(locale, "匹配值或正则表达式", "Pattern or regex")}
              onChange={(e) => patch({ condition: { ...cond, pattern: e.target.value } })}
            />
          )}
          {cond.kind === "json_truthy" && (
            <input
              className="mono"
              value={cond.jsonPath ?? ""}
              placeholder="status.retry"
              onChange={(e) => patch({ condition: { ...cond, jsonPath: e.target.value } })}
            />
          )}
        </div>
      )}

      <div className="w29-grid-2">
        <label className="w29-field">
          <span>{pickLocale(locale, "最大轮次上限", "Max Iterations")}</span>
          <input
            type="number"
            min={1}
            max={10000}
            value={cfg.maxIterations ?? 100}
            onChange={(e) => patch({ maxIterations: Math.max(1, Number(e.target.value) || 1) })}
          />
        </label>
        <label className="w29-field">
          <span>{pickLocale(locale, "轮间冷却 (ms)", "Cooldown (ms)")}</span>
          <input
            type="number"
            min={0}
            step={100}
            value={cfg.cooldownMs ?? 0}
            onChange={(e) => patch({ cooldownMs: Math.max(0, Number(e.target.value) || 0) })}
          />
        </label>
      </div>
    </div>
  );
}
