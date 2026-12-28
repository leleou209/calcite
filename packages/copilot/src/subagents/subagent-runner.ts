/**
 * @calcite/copilot/subagents —— 助手侧子智能体与蜂群（Agent Team）运行时编排器。
 *
 * 硬约束：
 * - 所有被拉起的单兵 Subagent 与蜂群成员，其 `agentId` 必须严格命中已启用目录：
 *   1) `AssistantAgentStore` 中已启用的内置/自定义助手子智能体（Explore / Builder / general-purpose / custom:*）；
 *   2) 本机已就绪的外置 CLI 借用引擎（`ext:claude` / `ext:pi` / `ext:codex`，“哪里用填哪里”）。
 * - 未注册或已停用的 `agentId` 立即 fail-loud 拒绝，绝不允许凭空编造黑箱角色；
 * - 全程追踪运行态、变更文件清单与中止控制器，供前端实时展示与一键中止。
 */
import { randomUUID } from "node:crypto";
import type { SessionRunner } from "../service.ts";
import {
  AssistantAgentStore,
  type AssistantSubagentDef,
  type AssistantSubagentModelBinding,
} from "./assistant-agent-store.ts";
import {
  FileCheckpointStore,
  type FileCheckpointSummary,
  type RevertCheckpointResult,
} from "./file-checkpoints.ts";
import { buildSubagentWorkspaceTools } from "./workspace-file-tools.ts";

export interface ExternalCliCatalogEntry {
  id: string; // "ext:codex" | "ext:claude" | "ext:pi"
  runtimeId: string; // "codex" | "claude" | "pi"
  pluginId: string;
  name: string;
  protocol: "codex-jsonl" | "claude-stream-json" | "pi-json" | "acp-stdio" | "generic-jsonl";
  command: string;
  available: boolean;
  version?: string;
  resolvedPath?: string;
  installCommand?: string;
  trusted: boolean;
}

export interface ExternalCliInvokeRequest {
  runtimeId: string;
  prompt: string;
  cwd: string;
  model?: string;
  sessionId?: string;
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
}

export interface ExternalCliInvokeResult {
  text: string;
  changedFiles?: string[];
  sessionId?: string;
  error?: string;
}

export type SubagentRunStatus = "queued" | "running" | "completed" | "failed" | "aborted";

export interface SubagentRunRecord {
  runId: string;
  teamId?: string;
  teamName?: string;
  roleLabel?: string;
  agentId: string;
  agentName: string;
  agentKind: "assistant-builtin" | "assistant-custom" | "external-cli";
  toolProfile: "readonly" | "builder" | "all" | "external-cli";
  task: string;
  status: SubagentRunStatus;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  outputPreview?: string;
  outputFull?: string;
  changedFiles: string[];
  checkpointId?: string;
  sessionId?: string;
  error?: string;
}

export interface AgentTeamMemberInput {
  agentId: string;
  role?: string;
  task: string;
}

export interface SubagentRuntimeDeps {
  workspaceDir: string;
  store: AssistantAgentStore;
  runner: SessionRunner;
  listExternalClis?: () => Promise<ExternalCliCatalogEntry[]> | ExternalCliCatalogEntry[];
  invokeExternalCli?: (req: ExternalCliInvokeRequest) => Promise<ExternalCliInvokeResult>;
  now?: () => number;
}

const EXTERNAL_ALIASES: Readonly<Record<string, string>> = {
  codex: "ext:codex",
  "ext:codex": "ext:codex",
  "builtin:codex-agent": "ext:codex",
  "builtin:agent-codex": "ext:codex",
  claude: "ext:claude",
  "ext:claude": "ext:claude",
  "claude-code": "ext:claude",
  "builtin:claude-agent": "ext:claude",
  "builtin:agent-claude": "ext:claude",
  pi: "ext:pi",
  "ext:pi": "ext:pi",
  "pi-cli": "ext:pi",
  "builtin:pi-agent": "ext:pi",
  "builtin:agent-pi": "ext:pi",
};

const MAX_RETAINED_RUNS = 60;

export function normalizeExternalAgentRef(raw: string): string | undefined {
  return EXTERNAL_ALIASES[raw.trim().toLowerCase()];
}

export class AssistantSubagentRuntime {
  private readonly deps: SubagentRuntimeDeps;
  private readonly now: () => number;
  private readonly runs = new Map<string, SubagentRunRecord>();
  private readonly aborts = new Map<string, AbortController>();
  readonly checkpoints: FileCheckpointStore;

  constructor(deps: SubagentRuntimeDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.checkpoints = new FileCheckpointStore(deps.workspaceDir, this.now);
  }

  listCheckpoints(limit = 20): FileCheckpointSummary[] {
    return this.checkpoints.list(limit);
  }

  revertCheckpoint(checkpointId: string): RevertCheckpointResult {
    return this.checkpoints.revert(checkpointId);
  }

  async getCatalog(): Promise<{
    assistantAgents: AssistantSubagentDef[];
    externalClis: ExternalCliCatalogEntry[];
  }> {
    const assistantAgents = this.deps.store.list();
    const externalClis = this.deps.listExternalClis ? await this.deps.listExternalClis() : [];
    return { assistantAgents, externalClis };
  }

  getMainAssistantPrompt() {
    return this.deps.store.getMainAssistantPrompt();
  }

  getExternalCliPrompts(): Record<string, string> {
    return this.deps.store.getExternalCliPrompts();
  }

  listRuns(limit = 30): SubagentRunRecord[] {
    return [...this.runs.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, Math.max(1, limit))
      .map((r) => ({ ...r, changedFiles: [...r.changedFiles] }));
  }

  abortRun(runIdOrTeamId: string): { abortedCount: number } {
    let abortedCount = 0;
    const direct = this.aborts.get(runIdOrTeamId);
    if (direct) {
      direct.abort();
      abortedCount += 1;
    }
    for (const rec of this.runs.values()) {
      if (rec.teamId === runIdOrTeamId && (rec.status === "queued" || rec.status === "running")) {
        const ctrl = this.aborts.get(rec.runId);
        if (ctrl && !ctrl.signal.aborted) {
          ctrl.abort();
          abortedCount += 1;
        }
      }
    }
    return { abortedCount };
  }

  private trimHistory(): void {
    if (this.runs.size <= MAX_RETAINED_RUNS) return;
    const sorted = [...this.runs.values()].sort((a, b) => a.startedAt - b.startedAt);
    for (const item of sorted) {
      if (this.runs.size <= MAX_RETAINED_RUNS) break;
      if (item.status !== "running" && item.status !== "queued") {
        this.runs.delete(item.runId);
      }
    }
  }

  private async resolveTarget(
    rawAgentId: string,
    opts: { readonlyOnly?: boolean } = {},
  ): Promise<
    | { ok: true; kind: "assistant"; def: AssistantSubagentDef }
    | { ok: true; kind: "external"; cli: ExternalCliCatalogEntry }
    | { ok: false; error: string }
  > {
    const trimmed = rawAgentId.trim();
    const { assistantAgents, externalClis } = await this.getCatalog();
    const validIds = [
      ...assistantAgents.filter((a) => a.enabled).map((a) => `${a.id}(${a.name})`),
      ...externalClis.filter((c) => c.available && c.trusted).map((c) => `${c.id}(${c.name})`),
    ];

    const extId = normalizeExternalAgentRef(trimmed);
    if (extId) {
      const cli = externalClis.find((c) => c.id === extId);
      if (!cli) {
        return { ok: false, error: `未找到外置 CLI 引擎 "${rawAgentId}"。可用智能体：${validIds.join(", ")}` };
      }
      if (!cli.available) {
        return {
          ok: false,
          error: `外置 CLI「${cli.name}」当前未在本机检测到（命令：${cli.command}）。请在助手配置或应用中心配置路径或安装后再调用。`,
        };
      }
      if (!cli.trusted) {
        return { ok: false, error: `外置 CLI「${cli.name}」尚未授予执行信任，请先在应用中心启用信任。` };
      }
      if (opts.readonlyOnly) {
        return {
          ok: false,
          error: `当前处于只读顾问模式，禁止调用外置读写 CLI「${cli.name}」；请改用只读 Explore 子智能体或提高权限档位。`,
        };
      }
      return { ok: true, kind: "external", cli };
    }

    const match =
      assistantAgents.find((a) => a.id === trimmed) ??
      assistantAgents.find((a) => a.name.toLowerCase() === trimmed.toLowerCase());
    if (!match) {
      return {
        ok: false,
        error: `拒绝拉起未注册的子智能体 "${rawAgentId}"：成员只能从已有且已启用的助手智能体目录中选择。当前可用：${validIds.join(", ")}`,
      };
    }
    if (!match.enabled) {
      return {
        ok: false,
        error: `子智能体「${match.name} (${match.id})」当前已停用，请先在右侧「配置 → 子智能体」中开启。`,
      };
    }
    if (opts.readonlyOnly && match.toolProfile !== "readonly") {
      return {
        ok: false,
        error: `当前处于只读顾问模式，仅允许拉起只读子智能体（如 builtin:explore），禁止调用读写子智能体「${match.name}」。`,
      };
    }
    return { ok: true, kind: "assistant", def: match };
  }

  async spawnSubagent(input: {
    agentId: string;
    task: string;
    contextBrief?: string;
    roleLabel?: string;
    teamId?: string;
    teamName?: string;
    mainModelOverride?: AssistantSubagentModelBinding;
    readonlyOnly?: boolean;
    sessionId?: string;
    onDelta?: (delta: string) => void;
    signal?: AbortSignal;
  }): Promise<SubagentRunRecord> {
    const task = input.task.trim();
    if (!task) throw new Error("子智能体 task 不能为空");

    const resolved = await this.resolveTarget(input.agentId, { readonlyOnly: input.readonlyOnly });
    if (!resolved.ok) throw new Error(resolved.error);

    const runId = `sub_${randomUUID().slice(0, 10)}`;
    const startedAt = this.now();
    const abortCtrl = new AbortController();
    this.aborts.set(runId, abortCtrl);
    const onOuterAbort = () => abortCtrl.abort();
    if (input.signal) {
      if (input.signal.aborted) abortCtrl.abort();
      else input.signal.addEventListener("abort", onOuterAbort, { once: true });
    }

    const record: SubagentRunRecord = {
      runId,
      ...(input.teamId ? { teamId: input.teamId } : {}),
      ...(input.teamName ? { teamName: input.teamName } : {}),
      ...(input.roleLabel ? { roleLabel: input.roleLabel } : {}),
      agentId: resolved.kind === "assistant" ? resolved.def.id : resolved.cli.id,
      agentName: resolved.kind === "assistant" ? resolved.def.name : resolved.cli.name,
      agentKind:
        resolved.kind === "external"
          ? "external-cli"
          : resolved.def.builtin
            ? "assistant-builtin"
            : "assistant-custom",
      toolProfile: resolved.kind === "external" ? "external-cli" : resolved.def.toolProfile,
      task,
      status: "running",
      startedAt,
      changedFiles: [],
    };
    this.runs.set(runId, record);
    this.trimHistory();

    try {
      const fullPrompt = [
        input.contextBrief?.trim() ? `[主助手交接上下文]\n${input.contextBrief.trim()}` : "",
        `[委派任务]\n${task}`,
      ]
        .filter(Boolean)
        .join("\n\n");

      if (resolved.kind === "external") {
        if (!this.deps.invokeExternalCli) {
          throw new Error("宿主机未注入外部 CLI 执行端口");
        }
        const cliCustomPrompt = this.deps.store.getExternalCliPrompts()[resolved.cli.runtimeId]?.trim();
        const cliPrompt = [
          cliCustomPrompt ? `[外置 CLI 预设系统提示词]\n${cliCustomPrompt}` : "",
          fullPrompt,
        ]
          .filter(Boolean)
          .join("\n\n");
        const res = await this.deps.invokeExternalCli({
          runtimeId: resolved.cli.runtimeId,
          prompt: cliPrompt,
          cwd: this.deps.workspaceDir,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.onDelta ? { onDelta: input.onDelta } : {}),
          signal: abortCtrl.signal,
        });
        record.changedFiles = res.changedFiles ?? [];
        if (res.sessionId) record.sessionId = res.sessionId;
        if (res.error) {
          record.status = abortCtrl.signal.aborted ? "aborted" : "failed";
          record.error = res.error;
          record.outputFull = res.text;
          record.outputPreview = res.text.slice(0, 320);
        } else {
          record.status = "completed";
          record.outputFull = res.text;
          record.outputPreview = res.text.slice(0, 320);
        }
      } else {
        const def = resolved.def;
        const recorder =
          def.toolProfile === "readonly"
            ? null
            : this.checkpoints.beginCheckpoint({
                runId,
                ...(input.teamId ? { teamId: input.teamId } : {}),
                agentId: def.id,
                agentName: def.name,
                task,
              });
        const toolkit = buildSubagentWorkspaceTools({
          workspaceDir: this.deps.workspaceDir,
          toolProfile: def.toolProfile,
          signal: abortCtrl.signal,
          ...(recorder ? { onBeforeWrite: recorder.captureBeforeWrite } : {}),
        });
        const effectiveModel =
          def.modelMode === "override" && def.modelOverride ? def.modelOverride : input.mainModelOverride;

        const session = await this.deps.runner.createSession({
          systemPrompt: def.systemPrompt,
          tools: toolkit.tools,
          allowSubagentWorkspaceTools: true,
          ...(effectiveModel ? { modelOverride: effectiveModel } : {}),
        });
        let textBuf = "";
        const unsub = session.subscribe?.((raw: unknown) => {
          if (typeof raw !== "object" || raw === null) return;
          const ev = raw as { type?: string; assistantMessageEvent?: { type?: string; delta?: string } };
          if (
            ev.type === "message_update" &&
            ev.assistantMessageEvent?.type === "text_delta" &&
            typeof ev.assistantMessageEvent.delta === "string"
          ) {
            textBuf += ev.assistantMessageEvent.delta;
          }
        });
        try {
          if (abortCtrl.signal.aborted) throw new Error("aborted");
          const onSessionAbort = () => {
            void session.abort?.();
          };
          abortCtrl.signal.addEventListener("abort", onSessionAbort, { once: true });
          try {
            await session.run(fullPrompt);
          } finally {
            abortCtrl.signal.removeEventListener("abort", onSessionAbort);
          }
          const finalText =
            (session.getLastAssistantText()?.trim() || textBuf.trim()) ||
            "(子智能体执行完成，无文本输出)";
          record.changedFiles = [...toolkit.changedFiles];
          const committedCkpt = recorder?.commit(record.changedFiles);
          if (committedCkpt) record.checkpointId = committedCkpt.checkpointId;
          record.status = abortCtrl.signal.aborted ? "aborted" : "completed";
          record.outputFull = finalText;
          record.outputPreview = finalText.slice(0, 320);
        } finally {
          unsub?.();
          await Promise.resolve(session.dispose()).catch(() => undefined);
        }
      }
    } catch (err) {
      record.status = abortCtrl.signal.aborted ? "aborted" : "failed";
      record.error = err instanceof Error ? err.message : String(err);
    } finally {
      record.endedAt = this.now();
      record.durationMs = Math.max(1, record.endedAt - record.startedAt);
      this.aborts.delete(runId);
      if (input.signal) input.signal.removeEventListener("abort", onOuterAbort);
    }

    return { ...record, changedFiles: [...record.changedFiles] };
  }

  async launchAgentTeam(input: {
    teamName: string;
    members: readonly AgentTeamMemberInput[];
    contextBrief?: string;
    maxConcurrency?: number;
    mainModelOverride?: AssistantSubagentModelBinding;
    readonlyOnly?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    teamId: string;
    teamName: string;
    members: SubagentRunRecord[];
    changedFiles: string[];
    okCount: number;
    failedCount: number;
  }> {
    if (!Array.isArray(input.members) || input.members.length === 0) {
      throw new Error("蜂群成员列表 members 不能为空");
    }
    if (input.members.length > 8) {
      throw new Error("单次助手蜂群最多支持 8 个成员；更大规模编排请使用画布图流或监督扩散");
    }
    // 严格预检所有成员 agentId，任一非法即整批拒绝（绝不部分起跑）
    for (const m of input.members) {
      if (!m.task || !m.task.trim()) {
        throw new Error(`蜂群成员 "${m.agentId}" 缺少 task 说明`);
      }
      const check = await this.resolveTarget(m.agentId, { readonlyOnly: input.readonlyOnly });
      if (!check.ok) throw new Error(check.error);
    }

    const teamId = `team_${randomUUID().slice(0, 8)}`;
    const teamName = input.teamName.trim() || "助手蜂群";
    const concurrency = Math.max(1, Math.min(4, input.maxConcurrency ?? 4));
    const results: SubagentRunRecord[] = new Array(input.members.length);
    let cursor = 0;

    const workerLoop = async (): Promise<void> => {
      while (cursor < input.members.length) {
        const idx = cursor++;
        const member = input.members[idx]!;
        results[idx] = await this.spawnSubagent({
          agentId: member.agentId,
          task: member.task,
          roleLabel: member.role?.trim() || undefined,
          contextBrief: input.contextBrief,
          teamId,
          teamName,
          mainModelOverride: input.mainModelOverride,
          readonlyOnly: input.readonlyOnly,
          signal: input.signal,
        });
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(concurrency, input.members.length) }, () => workerLoop()),
    );

    const allChanged = new Set<string>();
    let okCount = 0;
    let failedCount = 0;
    for (const r of results) {
      for (const f of r.changedFiles) allChanged.add(f);
      if (r.status === "completed") okCount += 1;
      else failedCount += 1;
    }

    return {
      teamId,
      teamName,
      members: results,
      changedFiles: [...allChanged],
      okCount,
      failedCount,
    };
  }
}
