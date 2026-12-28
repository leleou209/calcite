import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale } from "../../../lib/i18n.ts";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { MarkdownField } from "../../../components/MarkdownField.tsx";
import { WorkspaceIdeClient } from "../../../api/workspace-ide-client.ts";
import { getIdeHostConfig } from "../../../api/ide-host-bridge.ts";
import { loadSession } from "../../../shell/useWorkbenchModalsAndHotkeys.ts";
import { interaction } from "../../../store/index.ts";
import { dispatchOpenWorkspaceFile } from "../../../features/editor-kernels/editor-ai-events.ts";
import {
  CALCITE_NODE_DTS_CONTENT,
  CALCITE_NODE_DTS_PATH,
  buildJsModuleStarter,
  buildPyModuleStarter,
  defaultEntryFileForScriptNode,
} from "../../../lib/script-module-scaffold.ts";
import { MODEL_NOT_CONFIGURED_EVENT, RUN_STARTED_EVENT, isModelNotConfiguredError, modelNotConfiguredDetail, type RunStartedDetail } from "../../../components/wave3-ui-logic.ts";
import { hasUnreadyRequiredUpstream } from "../../../lib/canvas-placement-ux.ts";
import type { InspectorCtx } from "../useInspectorNodeState.ts";
import { listText, splitComma, TEST_FRAMEWORK_OPTIONS } from "../inspector-helpers.tsx";

export function createScriptAndGateRenderers(ctx: InspectorCtx) {
  const {
    props, locale, selectedNode, topology, server, transport,
    rawListFields, setRawListFields, sinkRerunBusy, setSinkRerunBusy, sinkConfig, scriptConfig,
    gateConfig, setSinkConfig, setScriptConfig, setGateConfig
  } = ctx;

  const renderScriptEditor = () => {
    const runtime = (scriptConfig.runtime ?? "command") as "command" | "js" | "python" | "system";
    const systemOp = typeof scriptConfig.systemOp === "string" ? scriptConfig.systemOp : undefined;
    const systemParams = (scriptConfig.systemParams ?? {}) as Record<string, unknown>;
    const setSystemParam = (key: string, val: unknown, opts?: { immediate?: boolean }) => {
      setScriptConfig({ systemParams: { ...systemParams, [key]: val } }, opts);
    };
    return (
      <div className="field schema-field" data-testid="inspector-script-editor" style={{ display: "grid", gap: 8 }}>
        <span className="field-label">{pickLocale(locale, "运行方式", "Runtime")}</span>
        <CalciteSelect
          value={runtime}
          ariaLabel={pickLocale(locale, "脚本运行引擎", "Script Runtime")}
          options={[
            { value: "system", label: pickLocale(locale, "内置常用工具（无需写代码）", "Built-in Utilities (No-code)") },
            { value: "js", label: pickLocale(locale, "内置 JS/TS 脚本", "Built-in JS/TS Script") },
            { value: "python", label: pickLocale(locale, "Python 脚本", "Python Script") },
            { value: "command", label: pickLocale(locale, "外部命令行 / 自动化测试", "Shell Command / Test Runner") },
          ]}
          onValueChange={(next) => setScriptConfig({ runtime: next as "command" | "js" | "python" | "system" }, { immediate: true })}
        />

        {runtime === "system" ? (
          <div data-testid="inspector-system-op-form" style={{ display: "grid", gap: 8, padding: "8px 10px", borderRadius: 10, border: "1px solid var(--border)", background: "var(--surface-2)", color: "var(--text-1)" }}>
            <span className="field-label">{pickLocale(locale, "内置功能", "Built-in Operation")}</span>
            <CalciteSelect
              value={systemOp ?? "template_merge"}
              ariaLabel={pickLocale(locale, "内置功能", "Built-in Operation")}
              options={[
                { value: "doc_parse", icon: <UiIcon name="file-text" size={13} />, label: pickLocale(locale, "文档解析（PDF/Word/PPT/Excel）", "Document Parser (PDF/Word/PPT/Excel)") },
                { value: "table_ops", icon: <UiIcon name="table" size={13} />, label: pickLocale(locale, "表格处理（筛选/去重/选列）", "Table Ops (Filter/Dedupe/Pick)") },
                { value: "template_merge", icon: <UiIcon name="layers" size={13} />, label: pickLocale(locale, "模板拼接（把多路内容合为一篇）", "Template Merge") },
                { value: "rule_router", icon: <UiIcon name="split" size={13} />, label: pickLocale(locale, "条件分流（按关键字或规则判断）", "Rule Router") },
                { value: "http_request", icon: <UiIcon name="globe" size={13} />, label: pickLocale(locale, "网络请求（调用外部接口）", "HTTP Request") },
                { value: "file_export", icon: <UiIcon name="save" size={13} />, label: pickLocale(locale, "导出文件（保存到项目目录）", "File Export") },
              ]}
              onValueChange={(next) => setScriptConfig({ systemOp: next as "doc_parse" | "table_ops" | "template_merge" | "rule_router" | "http_request" | "file_export" }, { immediate: true })}
            />
            {systemOp === "doc_parse" && (
              <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
                {pickLocale(locale, "指定工作区文档路径（留空则自动解析上游附件）", "Workspace document path (leave empty to auto-parse upstream attachments)")}
                <input value={String(systemParams.relativePath ?? "")} onChange={(e) => setSystemParam("relativePath", e.target.value)} placeholder={pickLocale(locale, "docs/spec.docx 或 report.pdf", "docs/spec.docx or report.pdf")} />
              </label>
            )}
            {systemOp === "table_ops" && (
              <>
                <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
                  {pickLocale(locale, "过滤列名 / 包含关键字", "Filter Column / Contains")}
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                    <input value={String(systemParams.filterColumn ?? "")} onChange={(e) => setSystemParam("filterColumn", e.target.value)} placeholder={pickLocale(locale, "列名（如 状态）", "Column (e.g. status)")} />
                    <input value={String(systemParams.filterContains ?? "")} onChange={(e) => setSystemParam("filterContains", e.target.value)} placeholder={pickLocale(locale, "包含关键字", "Contains keyword")} />
                  </div>
                </label>
                <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
                  {pickLocale(locale, "保留列（逗号分隔） / 去重列", "Pick Columns (comma-separated) / Dedupe By")}
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                    <input value={String(systemParams.pickColumns ?? "")} onChange={(e) => setSystemParam("pickColumns", e.target.value)} placeholder={pickLocale(locale, "列1, 列2", "col1, col2")} />
                    <input value={String(systemParams.dedupeBy ?? "")} onChange={(e) => setSystemParam("dedupeBy", e.target.value)} placeholder={pickLocale(locale, "按某列去重", "Dedupe column")} />
                  </div>
                </label>
              </>
            )}
            {(systemOp === "template_merge" || !systemOp) && (
              <div style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
                <span>{pickLocale(locale, "拼接模板（支持 {{in_1}} / {{in_2}} / {{text}}）", "Merge Template (supports {{in_1}} / {{in_2}} / {{text}})")}</span>
                <MarkdownField
                  compact
                  rows={4}
                  ariaLabel={pickLocale(locale, "拼接模板", "Merge Template")}
                  value={String(systemParams.template ?? "")}
                  onChange={(next) => setSystemParam("template", next)}
                  placeholder={pickLocale(locale, "## 输入 1\n{{in_1}}\n\n## 输入 2\n{{in_2}}", "## Input 1\n{{in_1}}\n\n## Input 2\n{{in_2}}")}
                />
              </div>
            )}
            {systemOp === "rule_router" && (
              <>
                <CalciteSelect
                  value={String(systemParams.mode ?? "contains")}
                  ariaLabel={pickLocale(locale, "路由匹配模式", "Route Match Mode")}
                  options={[
                    { value: "contains", label: pickLocale(locale, "包含关键字 → 通过", "Contains Keyword → Pass") },
                    { value: "regex", label: pickLocale(locale, "正则匹配 → 通过", "Regex Match → Pass") },
                    { value: "not_empty", label: pickLocale(locale, "非空 → 通过", "Non-Empty → Pass") },
                    { value: "json_equals", label: pickLocale(locale, "指定字段等于 → 通过", "JSON Field Equals → Pass") },
                  ]}
                  onValueChange={(next) => setSystemParam("mode", next, { immediate: true })}
                />
                {String(systemParams.mode ?? "contains") === "json_equals" && (
                  <input value={String(systemParams.jsonField ?? "")} onChange={(e) => setSystemParam("jsonField", e.target.value)} placeholder={pickLocale(locale, "JSON 字段名（如 status）", "JSON field (e.g. status)")} />
                )}
                <input value={String(systemParams.pattern ?? "")} onChange={(e) => setSystemParam("pattern", e.target.value)} placeholder={pickLocale(locale, "匹配关键字 / 正则 / 期望值", "Keyword / regex / expected value")} />
              </>
            )}
            {systemOp === "http_request" && (
              <>
                <div style={{ display: "grid", gridTemplateColumns: "92px 1fr", gap: 6 }}>
                  <CalciteSelect
                    value={String(systemParams.method ?? "GET")}
                    ariaLabel={pickLocale(locale, "HTTP 方法", "HTTP Method")}
                    options={["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => ({ value: m, label: m }))}
                    onValueChange={(next) => setSystemParam("method", next, { immediate: true })}
                  />
                  <input className="mono" value={String(systemParams.url ?? "")} onChange={(e) => setSystemParam("url", e.target.value)} placeholder="https://api.example.com/hook" />
                </div>
                <textarea rows={2} className="mono" value={String(systemParams.headersJson ?? "")} onChange={(e) => setSystemParam("headersJson", e.target.value)} placeholder={pickLocale(locale, 'Headers JSON（可选）如 {"Authorization": "Bearer ..."}', 'Headers JSON (optional), e.g. {"Authorization": "Bearer ..."}')} />
                <textarea rows={3} className="mono" value={String(systemParams.body ?? "")} onChange={(e) => setSystemParam("body", e.target.value)} placeholder={pickLocale(locale, "请求体（支持 {{text}} 注入上游输出）", "Request body (supports {{text}} for upstream output)")} />
              </>
            )}
            {systemOp === "file_export" && (
              <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
                {pickLocale(locale, "导出路径模板（支持 {{date}} / {{timestamp}}）", "Export Path Template (supports {{date}} / {{timestamp}})")}
                <input className="mono" value={String(systemParams.relativePath ?? "outputs/result-{{date}}.md")} onChange={(e) => setSystemParam("relativePath", e.target.value)} />
              </label>
            )}
          </div>
        ) : runtime === "command" ? (
          <>
            <span className="field-label">{pickLocale(locale, "命令", "Command")}</span>
            <input
              value={String(scriptConfig.command ?? "")}
              placeholder="npm test / ffmpeg -i ... / pytest -q"
              onChange={(event) => setScriptConfig({ command: event.target.value })}
            />
            <span className="field-label">{pickLocale(locale, "测试方式", "Test Framework")}</span>
            <CalciteSelect
              value={String(scriptConfig.testFramework ?? "")}
              ariaLabel={pickLocale(locale, "测试框架", "Test Framework")}
              placeholder={pickLocale(locale, "自动识别", "Auto-detect")}
              options={
                locale === "en-US"
                  ? [
                      { value: "", label: "Auto-detect" },
                      { value: "pytest", label: "Pytest (Python)" },
                      { value: "vitest", label: "Vitest" },
                      { value: "jest", label: "Jest" },
                      { value: "npm_test", label: "npm test" },
                      { value: "go_test", label: "Go Test" },
                      { value: "cargo_test", label: "Cargo Test" },
                      { value: "make_test", label: "Make Test" },
                    ]
                  : TEST_FRAMEWORK_OPTIONS
              }
              onValueChange={(next) => setScriptConfig({ testFramework: next || undefined }, { immediate: true })}
            />
          </>
        ) : (
          <>
            {(() => {
              const entryFile = typeof scriptConfig.entryFile === "string" ? scriptConfig.entryFile : "";
              const exportName = typeof scriptConfig.exportName === "string" ? scriptConfig.exportName : "";
              const hasEntryFile = entryFile.trim().length > 0;
              const resolveIdeClient = (): WorkspaceIdeClient | null => {
                const baseUrl = server.connection.baseUrl?.trim();
                if (!baseUrl) return null;
                const token =
                  (typeof transport.getToken === "function" ? transport.getToken() : "") ||
                  getIdeHostConfig()?.token ||
                  loadSession().connection?.token ||
                  "";
                return new WorkspaceIdeClient({ baseUrl, token });
              };
              const isAlreadyExistsErr = (err: unknown): boolean => {
                const status = (err as { status?: number } | null)?.status;
                if (status === 409) return true;
                const msg = err instanceof Error ? err.message : String(err ?? "");
                return /already\s+exists|eexist|已存在|409/i.test(msg);
              };
              const handleExtractToWorkspaceFile = async (): Promise<void> => {
                const targetPath = defaultEntryFileForScriptNode(selectedNode?.uid, runtime === "python" ? "python" : "js");
                const client = resolveIdeClient();
                if (client) {
                  try {
                    if (runtime === "js") {
                      await client
                        .createWorkspaceFile({
                          path: CALCITE_NODE_DTS_PATH,
                          content: CALCITE_NODE_DTS_CONTENT,
                          overwrite: false,
                        })
                        .catch((err) => {
                          if (!isAlreadyExistsErr(err)) throw err;
                        });
                    }
                    const starter =
                      runtime === "python"
                        ? buildPyModuleStarter(selectedNode?.uid, typeof scriptConfig.code === "string" ? scriptConfig.code : "")
                        : buildJsModuleStarter(selectedNode?.uid, typeof scriptConfig.code === "string" ? scriptConfig.code : "");
                    await client
                      .createWorkspaceFile({
                        path: targetPath,
                        content: starter,
                        overwrite: false,
                      })
                      .catch((err) => {
                        if (!isAlreadyExistsErr(err)) throw err;
                      });
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    interaction.notify(
                      pickLocale(locale, `创建代码文件失败：${msg}`, `Failed to create script module file: ${msg}`),
                      "error",
                    );
                    return;
                  }
                }
                setScriptConfig({ entryFile: targetPath }, { immediate: true });
                dispatchOpenWorkspaceFile({ path: targetPath });
              };
              return (
                <>
                  <div
                    data-testid="inspector-script-module-box"
                    style={{
                      display: "grid",
                      gap: 6,
                      padding: "8px 10px",
                      borderRadius: 10,
                      border: "1px solid var(--border)",
                      background: "var(--surface-2)",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                      <span className="field-label" style={{ margin: 0 }}>
                        {pickLocale(locale, "工作区代码文件（可选 · 支持互调与用库）", "Workspace Module File (Optional · Imports & Libs)")}
                      </span>
                      {hasEntryFile ? (
                        <button
                          type="button"
                          className="btn tiny primary"
                          data-testid="inspector-open-script-file-editor"
                          onClick={() => dispatchOpenWorkspaceFile({ path: entryFile.trim() })}
                        >
                          {pickLocale(locale, "</> 在代码编辑器打开", "</> Open in Code Editor")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn tiny"
                          data-testid="inspector-extract-script-file"
                          onClick={() => void handleExtractToWorkspaceFile()}
                        >
                          {pickLocale(locale, "转为工作区文件并编辑", "Extract to File & Edit")}
                        </button>
                      )}
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 120px", gap: 6 }}>
                      <input
                        className="mono"
                        data-testid="inspector-script-entry-file"
                        value={entryFile}
                        placeholder={runtime === "python" ? "nodes/scorer.py" : "nodes/orders.ts"}
                        onChange={(e) => setScriptConfig({ entryFile: e.target.value.trim() || undefined })}
                      />
                      <input
                        className="mono"
                        data-testid="inspector-script-export-name"
                        value={exportName}
                        placeholder={runtime === "python" ? pickLocale(locale, "函数名(可选)", "fn (opt)") : "default / run"}
                        onChange={(e) => setScriptConfig({ exportName: e.target.value.trim() || undefined })}
                      />
                    </div>
                    <p className="hint" style={{ margin: 0, fontSize: 11 }}>
                      {hasEntryFile
                        ? runtime === "python"
                          ? pickLocale(locale, "运行时直接执行该工作区 .py 模块（自动探测 .venv、支持 import 同目录模块与已安装 Python 库，并保留路径安全审计）。", "Runs this workspace .py module (auto-detects .venv, supports sibling imports & installed packages with path guardrails).")
                          : pickLocale(locale, "运行时由 Node 24 原生加载该工作区 TS/JS 模块，可直接 import 兄弟节点文件与 node_modules 依赖库，并享受 Monaco + TS LSP 补全。", "Runs natively on Node 24 as a workspace TS/JS module: import sibling files & node_modules with Monaco + TS LSP.")
                        : pickLocale(locale, "留空则运行下方内联安全沙箱代码；填入或点击「转为工作区文件」即可像普通工程文件一样互相 import 并使用依赖库。", "Leave empty to run inline sandboxed code below; bind or extract a file to import sibling modules and libraries with LSP.")}
                    </p>
                  </div>

                  {!hasEntryFile && (
                    <>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                        <span className="field-label">
                          {runtime === "js"
                            ? pickLocale(locale, "JS/TS 函数体", "JS/TS Function Body")
                            : pickLocale(locale, "Python 脚本源码", "Python Script Source")}
                        </span>
                        <button
                          type="button"
                          className="btn tiny"
                          data-testid="inspector-open-script-editor"
                          onClick={() =>
                            window.dispatchEvent(new CustomEvent("calcite:open-editor", { detail: { nodeUid: selectedNode?.uid } }))
                          }
                        >
                          {pickLocale(locale, "</> 在专业编辑器中打开", "</> Open in Editor")}
                        </button>
                      </div>
                      <textarea
                        className="mono"
                        rows={6}
                        value={String(scriptConfig.code ?? "")}
                        placeholder={
                          runtime === "js"
                            ? pickLocale(locale, "return input; // 可用变量：input / inputs / text / ctx", "return input; // Available: input / inputs / text / ctx")
                            : "import os, json\nprint(os.environ.get('CALCITE_INPUT_TEXT', ''))"
                        }
                        onChange={(event) => setScriptConfig({ code: event.target.value })}
                      />
                      {runtime === "js" && (
                        <p className="hint mono" data-testid="inspector-js-sandbox-hint" style={{ margin: "2px 0 0", fontSize: 11 }}>
                          {pickLocale(
                            locale,
                            "沙箱可用变量：input / inputs / text / ctx（例如 return input; 或 return inputs.in;）",
                            "Sandbox variables: input / inputs / text / ctx (e.g. return input; or return inputs.in;)",
                          )}
                        </p>
                      )}
                    </>
                  )}
                </>
              );
            })()}
          </>
        )}

        <span className="field-label">{pickLocale(locale, "超时时间（毫秒）", "Timeout (ms)")}</span>
        <input
          type="number"
          min={0}
          step={500}
          value={Number(scriptConfig.timeoutMs ?? 0)}
          onChange={(event) => setScriptConfig({ timeoutMs: Number(event.target.value) })}
        />
        <p className="hint">{pickLocale(locale, "该节点直接运行工具或脚本，不消耗 AI 额度。", "Runs locally without consuming AI tokens.")}</p>
      </div>
    );
  };

  const renderGateEditor = () => (
    <div className="field schema-field" data-testid="inspector-gate-editor">
      <span className="field-label">{pickLocale(locale, "审核提示说明", "Approval Prompt")}</span>
      <MarkdownField
        rows={4}
        ariaLabel={pickLocale(locale, "审核提示说明", "Approval Prompt")}
        value={String(gateConfig.promptTemplate ?? "")}
        placeholder={pickLocale(locale, "请确认这份内容是否符合要求……", "Please review whether this output meets requirements…")}
        onChange={(next) => setGateConfig({ promptTemplate: next })}
      />
      <span className="field-label">{pickLocale(locale, "审核按钮选项（逗号分隔）", "Decision Options (comma-separated)")}</span>
      <input
        value={rawListFields["gate.options"] ?? listText(gateConfig.options)}
        placeholder={pickLocale(locale, "通过, 打回, 继续优化", "Approve, Reject, Revise")}
        onChange={(event) => {
          const raw = event.target.value;
          setRawListFields((prev) => ({ ...prev, "gate.options": raw }));
          setGateConfig({ options: splitComma(raw) });
        }}
        onBlur={() => setRawListFields((prev) => { const next = { ...prev }; delete next["gate.options"]; return next; })}
      />
      <label className="check-row">
        <input
          type="checkbox"
          checked={gateConfig.allowEditPayload === true}
          onChange={(event) => setGateConfig({ allowEditPayload: event.target.checked }, { immediate: true })}
        />
        {pickLocale(locale, "允许在审核时修改内容", "Allow editing payload during review")}
      </label>
      <p className="hint">{pickLocale(locale, "运行到这里会暂停，等待你亲自批准、打回或选择分支。", "Execution pauses here until you approve, reject, or choose a branch.")}</p>
    </div>
  );

  /** P2：产物输出「重新产出」——上游直接必达节点已有步骤输出时，只重跑 sink（run_single_node），不重跑上游模型。 */
  const rerunSink = async (): Promise<void> => {
    if (sinkRerunBusy) return;
    const uid = selectedNode.uid;
    setSinkRerunBusy(true);
    try {
      const res = await transport.rpc<{ runId?: string }>("run.start", {
        graphId: topology.id,
        branchId: server.activeBranchId ?? "main",
        target: { mode: "run_single_node", nodeUid: uid },
      });
      if (res?.runId) {
        window.dispatchEvent(
          new CustomEvent<RunStartedDetail>(RUN_STARTED_EVENT, { detail: { runId: res.runId } }),
        );
      }
      props.interactionStore.notify(
        pickLocale(
          locale,
          "已开始重新产出：复用上游结果，重新写出产物",
          "Re-producing: reusing upstream results and rewriting the deliverable",
        ),
        "success",
      );
    } catch (err) {
      if (isModelNotConfiguredError(err)) {
        window.dispatchEvent(
          new CustomEvent(MODEL_NOT_CONFIGURED_EVENT, { detail: modelNotConfiguredDetail(err) }),
        );
      } else {
        props.interactionStore.notify((err as Error).message, "error");
      }
    } finally {
      setSinkRerunBusy(false);
    }
  };

  const renderSinkEditor = () => {
    const writeFile = sinkConfig.writeFile === true;
    const inChamber = (props.chamberPath?.length ?? 0) > 0;
    // 与后端 run_single_node 的 missing_upstream_slot 校验同源：直接必达上游无步骤输出/未 Pin 时禁用。
    const upstreamReady = !hasUnreadyRequiredUpstream(selectedNode.uid, topology, server.slotMetaMap);
    const canRerun = upstreamReady && !inChamber && !sinkRerunBusy;
    return (
      <div className="field schema-field" data-testid="inspector-sink-editor" style={{ display: "grid", gap: 8 }}>
        {!inChamber && (
          <div
            data-testid="inspector-sink-rerun-card"
            data-upstream-ready={upstreamReady ? "true" : "false"}
            style={{
              display: "grid",
              gap: 6,
              padding: "9px 10px",
              borderRadius: 10,
              border: "1px solid color-mix(in srgb, var(--green) 40%, var(--border))",
              background: "color-mix(in srgb, var(--green) 9%, var(--surface-2))",
              color: "var(--text-1)",
            }}
          >
            <button
              type="button"
              className="btn small primary"
              data-testid="inspector-sink-rerun"
              disabled={!canRerun}
              onClick={() => {
                if (canRerun) void rerunSink();
              }}
              style={{ justifySelf: "start" }}
            >
              {sinkRerunBusy
                ? pickLocale(locale, "产出中…", "Producing…")
                : <><UiIcon name="play" size={10} /> {pickLocale(locale, "重新产出", "Re-produce")}</>}
            </button>
            <p
              className="hint"
              data-testid="inspector-sink-rerun-hint"
              style={{ margin: 0, lineHeight: 1.5 }}
            >
              {upstreamReady
                ? pickLocale(
                    locale,
                    "复用上游结果，重新写出产物（不会重跑上游模型）。",
                    "Reuse upstream results and rewrite the deliverable (upstream models are not re-run).",
                  )
                : pickLocale(
                    locale,
                    "直接上游还没有步骤输出，先把上游节点跑完，再重新产出。",
                    "Direct upstream nodes have no step output yet; run them first, then re-produce.",
                  )}
            </p>
          </div>
        )}
        <label className="check-row" style={{ fontWeight: 600 }}>
          <input
            type="checkbox"
            data-testid="inspector-sink-write-file"
            checked={writeFile}
            onChange={(event) => setSinkConfig({ writeFile: event.target.checked }, { immediate: true })}
          />
          {pickLocale(locale, "同时保存到文件", "Also save to file")}
        </label>

        {writeFile && (
          <div
            data-testid="inspector-sink-write-options"
            style={{
              display: "grid",
              gap: 8,
              padding: "9px 10px",
              borderRadius: 10,
              border: "1px solid color-mix(in srgb, var(--green) 40%, var(--border))",
              background: "color-mix(in srgb, var(--green) 9%, var(--surface-2))",
              color: "var(--text-1)",
            }}
          >
            <span className="field-label">{pickLocale(locale, "文件保存路径", "Output File Path")}</span>
            <input
              className="mono"
              value={String(sinkConfig.outputPath ?? "")}
              placeholder="artifacts/delivery.md"
              onChange={(event) => setSinkConfig({ outputPath: event.target.value })}
            />
            <p className="hint" data-testid="sink-artifact-path-hint" style={{ margin: 0, lineHeight: 1.5 }}>
              {pickLocale(
                locale,
                "实际落盘在 artifact-store：工作区 .calcite/artifacts/<路径>；timestamped 模式会自动追加时间戳。底部控制台「产物与证据」可直接打开。",
                "Artifacts are stored in the workspace artifact-store: .calcite/artifacts/<path>; timestamped mode appends a timestamp automatically. Open it from Bottom Console → Artifacts & Evidence.",
              )}
            </p>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
              <div style={{ display: "grid", gap: 4 }}>
                <span className="field-label">{pickLocale(locale, "文件格式", "Format")}</span>
                <CalciteSelect
                  value={String(sinkConfig.format ?? "markdown")}
                  ariaLabel={pickLocale(locale, "输出格式", "Output Format")}
                  options={[
                    { value: "markdown", label: pickLocale(locale, "Markdown 文档", "Markdown") },
                    { value: "json", label: pickLocale(locale, "结构化数据 (JSON)", "Structured JSON") },
                    { value: "raw", label: pickLocale(locale, "纯文本", "Plain Text") },
                  ]}
                  onValueChange={(next) => setSinkConfig({ format: next }, { immediate: true })}
                />
              </div>
              <div style={{ display: "grid", gap: 4 }}>
                <span className="field-label">{pickLocale(locale, "写入方式", "Write Mode")}</span>
                <CalciteSelect
                  value={String(sinkConfig.writeMode ?? "overwrite")}
                  ariaLabel={pickLocale(locale, "写入模式", "Write Mode")}
                  options={[
                    { value: "overwrite", label: pickLocale(locale, "覆盖原文件", "Overwrite") },
                    { value: "append", label: pickLocale(locale, "追加到末尾", "Append") },
                    { value: "timestamped", label: pickLocale(locale, "带时间戳新文件", "Timestamped") },
                  ]}
                  onValueChange={(next) => setSinkConfig({ writeMode: next }, { immediate: true })}
                />
              </div>
            </div>
            <label className="check-row">
              <input
                type="checkbox"
                checked={sinkConfig.exportAttachments === true}
                onChange={(event) => setSinkConfig({ exportAttachments: event.target.checked }, { immediate: true })}
              />
              {pickLocale(locale, "一并保存上游图片和附件", "Export upstream images & attachments")}
            </label>
          </div>
        )}

        <span className="field-label">{pickLocale(locale, "预览方式", "Preview Mode")}</span>
        <CalciteSelect
          value={String(sinkConfig.previewMode ?? "markdown")}
          ariaLabel={pickLocale(locale, "预览方式", "Preview Mode")}
          options={[
            { value: "markdown", label: pickLocale(locale, "文档排版预览", "Formatted Markdown") },
            { value: "image", label: pickLocale(locale, "图片预览", "Image Preview") },
            { value: "json", label: pickLocale(locale, "结构化数据预览", "JSON Preview") },
            { value: "raw", label: pickLocale(locale, "纯文本原文", "Raw Text") },
          ]}
          onValueChange={(next) => setSinkConfig({ previewMode: next }, { immediate: true })}
        />
        <p className="hint">{pickLocale(locale, "交付节点为流程终点，可在「最新产出」页签直接查看、复制与保存成果。", "Terminal delivery node. View, copy, and export results in the Latest Output tab.")}</p>
      </div>
    );
  };

  return { renderScriptEditor, renderGateEditor, rerunSink, renderSinkEditor };
}
