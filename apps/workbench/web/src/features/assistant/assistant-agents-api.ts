/**
 * 助手侧子智能体（Assistant Agents）、蜂群运行态、上下文管理与外置 CLI 探针前端 API 客户端。
 */

export type AssistantSubagentToolProfile = "readonly" | "builder" | "all";
export type AssistantSubagentModelMode = "follow-main" | "override";
export type AssistantSubagentAccent = "amber" | "blue" | "teal" | "violet" | "rose";

export interface AssistantSubagentView {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  toolProfile: AssistantSubagentToolProfile;
  toolSummaryLabel?: string;
  modelMode: AssistantSubagentModelMode;
  modelOverride?: { provider?: string; model?: string };
  enabled: boolean;
  builtin: boolean;
  customized?: boolean;
  allowForeground?: boolean;
  accent?: AssistantSubagentAccent;
  updatedAt: number;
}

export interface MainAssistantPromptView {
  prompt: string;
  defaultPrompt: string;
  customized: boolean;
}

export interface ExternalCliEntryView {
  id: string; // "ext:codex" | "ext:claude" | "ext:pi"
  runtimeId: string;
  pluginId: string;
  name: string;
  protocol: string;
  command: string;
  available: boolean;
  version?: string;
  resolvedPath?: string;
  installCommand?: string;
  trusted: boolean;
}

export interface SubagentRunView {
  runId: string;
  teamId?: string;
  teamName?: string;
  roleLabel?: string;
  agentId: string;
  agentName: string;
  agentKind: "assistant-builtin" | "assistant-custom" | "external-cli";
  toolProfile: string;
  task: string;
  status: "queued" | "running" | "completed" | "failed" | "aborted";
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  outputPreview?: string;
  changedFiles: string[];
  checkpointId?: string;
  error?: string;
}

export interface SlashCommandView {
  id: string;
  name: string;
  source: "builtin" | "workspace" | "user";
  category: "automation" | "workflow" | "context" | "ide" | "custom";
  mode: "prompt" | "goal" | "plan" | "client";
  description: string;
  descriptionZh: string;
  argumentHint?: string;
  argumentHintZh?: string;
  maxRounds?: number;
  filePath?: string;
  template?: string;
}

export interface AssistantGoalStepView {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "done" | "failed" | "skipped";
  note?: string;
}

export type AssistantGoalKindView = "goal" | "plan";

export type AssistantGoalPlanStatusView = "pending" | "in_progress" | "done" | "failed" | "skipped";

export type AssistantGoalStatusView =
  | "planning"
  | "awaiting_approval"
  | "running"
  | "waiting"
  | "completed"
  | "paused"
  | "stopped"
  | "failed";

export type AssistantWaitHookKindView =
  | "file_change"
  | "run_status"
  | "subagent_done"
  | "terminal_output"
  | "trigger_fired"
  | "http_health";

export interface AssistantWaitHookView {
  hookId: string;
  kind: AssistantWaitHookKindView;
  label: string;
  target: string;
  status: "armed" | "triggered" | "cancelled";
  createdAt: number;
  matchedAt?: number;
  detail?: string;
}

export interface AssistantGoalWaitingView {
  reason: string;
  mode: "any" | "all";
  startedAt: number;
  deadlineAt: number;
  hooks: AssistantWaitHookView[];
}

export interface AssistantGoalWakeupView {
  wokeBy: "hook" | "timeout" | "manual_wake" | "aborted";
  at: number;
  waitedMs: number;
  summary: string;
}

export interface AssistantGoalPlanView {
  id: string;
  title: string;
  outcome?: string;
  status: AssistantGoalPlanStatusView;
  steps: AssistantGoalStepView[];
}

export interface AssistantGoalArchiveView {
  goalId: string;
  kind: AssistantGoalKindView;
  objective: string;
  status: AssistantGoalStatusView;
  planDoneCount?: number;
  planTotalCount?: number;
  doneCount: number;
  totalCount: number;
  startedAt: number;
  updatedAt: number;
  summary?: string;
}

export interface AssistantGoalView {
  goalId: string;
  graphId: string;
  threadId: string;
  kind?: AssistantGoalKindView;
  objective: string;
  planDoc?: string;
  status: AssistantGoalStatusView;
  round: number;
  maxRounds: number;
  plans?: AssistantGoalPlanView[];
  steps: AssistantGoalStepView[];
  waiting?: AssistantGoalWaitingView;
  lastWakeup?: AssistantGoalWakeupView;
  startedAt: number;
  updatedAt: number;
  summary?: string;
  history?: AssistantGoalArchiveView[];
}

export interface FileCheckpointView {
  checkpointId: string;
  runId: string;
  teamId?: string;
  agentId: string;
  agentName: string;
  task: string;
  createdAt: number;
  revertedAt?: number;
  files: string[];
}

export interface RevertCheckpointResponse {
  ok: boolean;
  checkpointId: string;
  restoredFiles: string[];
  deletedFiles: string[];
  skippedFiles: string[];
  revertedAt: number;
  checkpoints: FileCheckpointView[];
}

export interface AssistantPinnedContextView {
  id: string;
  kind: "graph" | "file" | "folder" | "node" | "note";
  label: string;
  value?: string;
}

export interface AssistantContextOverviewView {
  graphId: string;
  threadId: string;
  foregroundAgentId: string;
  messageCount: number;
  uncompactedCount: number;
  rollingSummary?: { compactedCount: number; text: string; updatedAt: number };
  pinnedContext: AssistantPinnedContextView[];
  contextSettings: { keepRecentMessages: number; autoCompactThreshold: number };
  externalCliSessions: Record<string, string>;
  mainAssistantPrompt?: MainAssistantPromptView;
  threadCustomPrompt?: string;
  effectivePromptPreview?: string;
  tokens: { prompt?: number; messages: number; summary: number; pinned: number; total: number };
}

export interface AssistantAgentsResponse {
  ok: boolean;
  assistantAgents: AssistantSubagentView[];
  externalClis: ExternalCliEntryView[];
  cliOverrides: Record<string, string>;
  mainAssistantPrompt?: MainAssistantPromptView;
  externalCliPrompts?: Record<string, string>;
  runs: SubagentRunView[];
}

export interface AssistantAgentsUpsertPayload {
  id?: string;
  name: string;
  description?: string;
  systemPrompt?: string;
  toolProfile?: AssistantSubagentToolProfile;
  modelMode?: AssistantSubagentModelMode;
  modelOverride?: { provider?: string; model?: string } | null;
  enabled?: boolean;
  allowForeground?: boolean;
  accent?: AssistantSubagentAccent;
  resetBuiltin?: boolean;
}

function normBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function headersFor(token?: string): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  if (token) h.authorization = `Bearer ${token}`;
  return h;
}

async function parseResp<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const msg =
      typeof data.message === "string"
        ? data.message
        : typeof data.error === "string"
          ? data.error
          : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as unknown as T;
}

export async function fetchAssistantAgents(
  baseUrl: string,
  token?: string,
  opts?: { refreshProbes?: boolean },
): Promise<AssistantAgentsResponse> {
  const qs = opts?.refreshProbes ? "?refreshProbes=1" : "";
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/agents${qs}`, {
    method: "GET",
    headers: headersFor(token),
  });
  return parseResp<AssistantAgentsResponse>(res);
}

export async function fetchSubagentRuns(
  baseUrl: string,
  token?: string,
  limit = 20,
): Promise<{ ok: boolean; runs: SubagentRunView[] }> {
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/subagents/runs?limit=${limit}`, {
    method: "GET",
    headers: headersFor(token),
  });
  return parseResp(res);
}

export async function probeAssistantExternalClisApi(
  baseUrl: string,
  token?: string,
  payload: { runtimeId?: string } = {},
): Promise<{ ok: boolean; runtimeId?: string; cli?: ExternalCliEntryView; externalClis: ExternalCliEntryView[] }> {
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/external-clis/probe`, {
    method: "POST",
    headers: headersFor(token),
    body: JSON.stringify(payload),
  });
  return parseResp(res);
}

export async function upsertAssistantAgent(
  baseUrl: string,
  token: string | undefined,
  payload: AssistantAgentsUpsertPayload,
): Promise<{ ok: boolean; agent: AssistantSubagentView; assistantAgents: AssistantSubagentView[] }> {
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/agents`, {
    method: "POST",
    headers: headersFor(token),
    body: JSON.stringify(payload),
  });
  return parseResp(res);
}

export async function deleteAssistantAgent(
  baseUrl: string,
  token: string | undefined,
  agentId: string,
): Promise<{ ok: boolean; deletedId: string; assistantAgents: AssistantSubagentView[] }> {
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/agents/${encodeURIComponent(agentId)}`, {
    method: "DELETE",
    headers: headersFor(token),
  });
  return parseResp(res);
}

export async function abortSubagentRun(
  baseUrl: string,
  token: string | undefined,
  runId: string,
): Promise<{ ok: boolean; abortedCount: number }> {
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/subagents/abort`, {
    method: "POST",
    headers: headersFor(token),
    body: JSON.stringify({ runId }),
  });
  return parseResp(res);
}

export async function fetchAssistantContext(
  baseUrl: string,
  token: string | undefined,
  graphId: string,
  threadId: string,
): Promise<{ ok: boolean; context: AssistantContextOverviewView }> {
  const qs = new URLSearchParams({ graphId, threadId }).toString();
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/context?${qs}`, {
    method: "GET",
    headers: headersFor(token),
  });
  return parseResp(res);
}

export async function compactAssistantContext(
  baseUrl: string,
  token: string | undefined,
  payload: {
    graphId: string;
    threadId: string;
    customSummary?: string;
    reset?: boolean;
    keepRecentMessages?: number;
  },
): Promise<{ ok: boolean; context: AssistantContextOverviewView }> {
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/context/compact`, {
    method: "POST",
    headers: headersFor(token),
    body: JSON.stringify(payload),
  });
  return parseResp(res);
}

export async function updateAssistantContextConfig(
  baseUrl: string,
  token: string | undefined,
  payload: {
    graphId: string;
    threadId: string;
    foregroundAgentId?: string | null;
    customSystemPrompt?: string | null;
    pinnedContext?: AssistantPinnedContextView[];
    contextSettings?: { keepRecentMessages?: number; autoCompactThreshold?: number };
    clearExternalCliSession?: string;
  },
): Promise<{ ok: boolean; context: AssistantContextOverviewView }> {
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/context/config`, {
    method: "POST",
    headers: headersFor(token),
    body: JSON.stringify(payload),
  });
  return parseResp(res);
}

export async function saveAssistantPromptApi(
  baseUrl: string,
  token: string | undefined,
  payload:
    | { scope: "main"; prompt: string | null }
    | { scope: "external-cli"; runtimeId: string; prompt: string | null },
): Promise<{
  ok: boolean;
  scope: "main" | "external-cli";
  mainAssistantPrompt?: MainAssistantPromptView;
  externalCliPrompts?: Record<string, string>;
}> {
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/prompts`, {
    method: "POST",
    headers: headersFor(token),
    body: JSON.stringify(payload),
  });
  return parseResp(res);
}

export async function probeExternalCliApi(
  baseUrl: string,
  token: string | undefined,
  payload: { runtimeId?: string; command?: string },
): Promise<{ ok: boolean; command: string; probe: { available: boolean; version?: string; resolvedPath?: string; error?: string } }> {
  const res = await fetch(`${normBase(baseUrl)}/api/apps/cli-probe`, {
    method: "POST",
    headers: headersFor(token),
    body: JSON.stringify(payload),
  });
  return parseResp(res);
}

export async function saveExternalCliOverrideApi(
  baseUrl: string,
  token: string | undefined,
  payload: { runtimeId: string; command: string },
): Promise<{ ok: boolean; runtimeId: string; command: string; cliOverrides: Record<string, string>; probe: { available: boolean; version?: string; resolvedPath?: string; error?: string } }> {
  const res = await fetch(`${normBase(baseUrl)}/api/apps/cli-override`, {
    method: "POST",
    headers: headersFor(token),
    body: JSON.stringify(payload),
  });
  return parseResp(res);
}

export async function fetchAssistantCommands(
  baseUrl: string,
  token?: string,
): Promise<{ ok: boolean; commands: SlashCommandView[]; workspaceCommandsDir?: string; userCommandsDir?: string }> {
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/commands`, {
    method: "GET",
    headers: headersFor(token),
  });
  return parseResp(res);
}

export async function saveCustomAssistantCommand(
  baseUrl: string,
  token: string | undefined,
  payload: {
    name: string;
    scope?: "workspace" | "user";
    description?: string;
    descriptionZh?: string;
    argumentHint?: string;
    mode?: "prompt" | "goal" | "plan";
    maxRounds?: number;
    body: string;
  },
): Promise<{ ok: boolean; command: SlashCommandView; commands: SlashCommandView[] }> {
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/commands`, {
    method: "POST",
    headers: headersFor(token),
    body: JSON.stringify(payload),
  });
  return parseResp(res);
}

export async function deleteCustomAssistantCommand(
  baseUrl: string,
  token: string | undefined,
  name: string,
  scope: "workspace" | "user" = "workspace",
): Promise<{ ok: boolean; deleted: boolean; commands: SlashCommandView[] }> {
  const res = await fetch(
    `${normBase(baseUrl)}/api/assistant/commands/${encodeURIComponent(name)}?scope=${encodeURIComponent(scope)}`,
    { method: "DELETE", headers: headersFor(token) },
  );
  return parseResp(res);
}

export async function fetchAssistantGoal(
  baseUrl: string,
  token: string | undefined,
  graphId: string,
  threadId: string,
): Promise<{ ok: boolean; goal: AssistantGoalView | null }> {
  const qs = new URLSearchParams({ graphId, threadId }).toString();
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/goal?${qs}`, {
    method: "GET",
    headers: headersFor(token),
  });
  return parseResp(res);
}

export async function controlAssistantGoal(
  baseUrl: string,
  token: string | undefined,
  payload: { graphId: string; threadId: string; action: "pause" | "resume" | "stop" | "clear" | "approve" | "wake" },
): Promise<{ ok: boolean; woke?: boolean; goal: AssistantGoalView | null }> {
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/goal/control`, {
    method: "POST",
    headers: headersFor(token),
    body: JSON.stringify(payload),
  });
  return parseResp(res);
}

export async function fetchAssistantCheckpoints(
  baseUrl: string,
  token?: string,
  limit = 20,
): Promise<{ ok: boolean; checkpoints: FileCheckpointView[] }> {
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/checkpoints?limit=${limit}`, {
    method: "GET",
    headers: headersFor(token),
  });
  return parseResp(res);
}

export async function revertAssistantCheckpoint(
  baseUrl: string,
  token: string | undefined,
  checkpointId: string,
): Promise<RevertCheckpointResponse> {
  const res = await fetch(`${normBase(baseUrl)}/api/assistant/checkpoints/revert`, {
    method: "POST",
    headers: headersFor(token),
    body: JSON.stringify({ checkpointId }),
  });
  return parseResp(res);
}

/** 纯函数解析前台主 Agent 胶囊展示信息（区分默认总协调 / 原生只读角色 / 外置 CLI 借用引擎）。 */
export function resolveForegroundAgentDisplay(
  foregroundAgentId: string,
  assistantAgents: readonly AssistantSubagentView[],
  externalClis: readonly ExternalCliEntryView[],
  L: (zh: string, en: string) => string,
): { label: string; kind: "default" | "role" | "external-cli"; icon: "sparkles" | "robot" | "terminal" } {
  if (!foregroundAgentId || foregroundAgentId === "builtin:assistant") {
    return { label: L("AI 助手", "Assistant"), kind: "default", icon: "sparkles" };
  }
  const ext = externalClis.find((c) => c.id === foregroundAgentId);
  if (ext) {
    return { label: ext.name, kind: "external-cli", icon: "terminal" };
  }
  const role = assistantAgents.find((a) => a.id === foregroundAgentId);
  if (role) {
    return { label: role.name, kind: "role", icon: "robot" };
  }
  return { label: L("AI 助手", "Assistant"), kind: "default", icon: "sparkles" };
}
