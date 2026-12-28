/**
 * G16 · Pi 指挥官治理工具上下文克隆与留言板参数校验（从 validators.ts 拆分以保持单文件 <= 800 行）。
 */
import type { Governance as G } from "@calcite/contract";
import type { BoardPostArgs, WaitArgs } from "./types.ts";
import {
  HOST,
  boolean,
  fields,
  integer,
  invalid,
  isOmitted,
  list,
  record,
  text,
  textList,
} from "./validators.ts";

const MAX_BOARD_BODY = 8000;
const MAX_BOARD_MENTIONS = 64;
const MAX_BOARD_ATTACHMENTS = 12;

const BOARD_EXTRA_FORBIDDEN: ReadonlySet<string> = new Set([
  "from",
  "sender",
]);

const VALID_BOARD_KINDS: ReadonlySet<string> = new Set([
  "brief",
  "update",
  "handoff",
  "steer",
  "question",
  "verdict",
]);
const VALID_BOARD_ATTACHMENT_KINDS: ReadonlySet<string> = new Set([
  "file",
  "diff",
  "selection",
  "run",
  "proof",
]);

export function parseBoardPost(raw: unknown): BoardPostArgs {
  const tool = "boardPost";
  const value = record(raw, tool, "参数");
  fields(value, ["body"], ["kind", "mentions", "attachments"], tool, "参数", BOARD_EXTRA_FORBIDDEN);
  const body = text(value.body, tool, "body");
  if (body.length > MAX_BOARD_BODY) {
    invalid(tool, `body 长度不能超过 ${MAX_BOARD_BODY} 字符`);
  }
  let kind: G.BoardPostKind | undefined;
  if (!isOmitted(value.kind)) {
    if (typeof value.kind !== "string" || !VALID_BOARD_KINDS.has(value.kind)) {
      invalid(tool, "kind 只支持 brief / update / handoff / steer / question / verdict");
    }
    kind = value.kind as G.BoardPostKind;
  }
  const mentions =
    isOmitted(value.mentions)
      ? undefined
      : textList(value.mentions, tool, "mentions", 0, MAX_BOARD_MENTIONS);
  const attachments =
    isOmitted(value.attachments)
      ? undefined
      : list(value.attachments, tool, "attachments", 0, MAX_BOARD_ATTACHMENTS).map((item, idx) => {
          const at = `attachments[${idx}]`;
          const att = record(item, tool, at);
          fields(att, ["kind", "ref"], ["label"], tool, at, BOARD_EXTRA_FORBIDDEN);
          if (typeof att.kind !== "string" || !VALID_BOARD_ATTACHMENT_KINDS.has(att.kind)) {
            invalid(tool, `${at}.kind 只支持 file / diff / selection / run / proof`);
          }
          return {
            kind: att.kind as G.BoardAttachment["kind"],
            ref: text(att.ref, tool, `${at}.ref`),
            ...(!isOmitted(att.label) ? { label: text(att.label, tool, `${at}.label`) } : {}),
          };
        });
  return {
    body,
    ...(kind !== undefined ? { kind } : {}),
    ...(mentions !== undefined ? { mentions } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
  };
}

export function cloneTurnContext(raw: G.TurnContext): G.TurnContext {
  const value = record(raw, HOST, "turn.ctx");
  fields(value, ["actor", "orderId", "attempt", "lease", "revision"], [], HOST, "turn.ctx");
  const actorValue = record(value.actor, HOST, "turn.ctx.actor");
  const kind = actorValue.kind;
  let actor: G.Endpoint;
  if (kind === "assistant") {
    fields(actorValue, ["kind", "rootGraphId", "branchId", "threadId"], [], HOST, "turn.ctx.actor");
    actor = {
      kind,
      rootGraphId: text(actorValue.rootGraphId, HOST, "turn.ctx.actor.rootGraphId"),
      branchId: text(actorValue.branchId, HOST, "turn.ctx.actor.branchId"),
      threadId: text(actorValue.threadId, HOST, "turn.ctx.actor.threadId"),
    };
  } else if (kind === "commander") {
    fields(
      actorValue,
      ["kind", "rootGraphId", "branchId", "chamberPath", "nodeUid", "incarnation"],
      [],
      HOST,
      "turn.ctx.actor",
    );
    actor = {
      kind,
      rootGraphId: text(actorValue.rootGraphId, HOST, "turn.ctx.actor.rootGraphId"),
      branchId: text(actorValue.branchId, HOST, "turn.ctx.actor.branchId"),
      chamberPath: textList(actorValue.chamberPath, HOST, "turn.ctx.actor.chamberPath", 0),
      nodeUid: text(actorValue.nodeUid, HOST, "turn.ctx.actor.nodeUid"),
      incarnation: text(actorValue.incarnation, HOST, "turn.ctx.actor.incarnation"),
    };
  } else {
    invalid(HOST, "turn.ctx.actor.kind 只支持 assistant / commander");
  }
  return {
    actor,
    orderId: text(value.orderId, HOST, "turn.ctx.orderId"),
    attempt: integer(value.attempt, HOST, "turn.ctx.attempt", 1),
    lease: integer(value.lease, HOST, "turn.ctx.lease", 0),
    revision: integer(value.revision, HOST, "turn.ctx.revision", 0),
  };
}

export interface ParsedInspectArgs {
  workerRef?: string;
  workerRefs?: string[];
  sections?: string[];
  journal?: boolean;
}

export function parseInspect(raw: unknown): ParsedInspectArgs {
  const tool = "inspectScope";
  if (isOmitted(raw)) return {};
  const value = record(raw, tool, "参数");
  fields(value, [], ["workerRef", "workerRefs", "sections", "journal"], tool, "参数");
  const journal = isOmitted(value.journal) ? undefined : boolean(value.journal, tool, "journal");
  const workerRef = isOmitted(value.workerRef) ? undefined : text(value.workerRef, tool, "workerRef");
  const workerRefs = isOmitted(value.workerRefs) ? undefined : textList(value.workerRefs, tool, "workerRefs", 1, 64);
  const sections = isOmitted(value.sections) ? undefined : textList(value.sections, tool, "sections", 1, 32);
  if (journal) {
    if (workerRef !== undefined || workerRefs !== undefined || sections !== undefined) {
      invalid(tool, "请分别查询工作日志和成员/范围配置");
    }
    return { journal: true };
  }
  if (workerRef !== undefined && workerRefs !== undefined) {
    invalid(tool, "workerRef 与 workerRefs 不能同时传入");
  }
  if ((workerRef !== undefined || workerRefs !== undefined) && sections !== undefined) {
    invalid(tool, "查询单个/批量成员配置时不能同时传 sections");
  }
  return {
    ...(workerRef !== undefined ? { workerRef } : {}),
    ...(workerRefs !== undefined ? { workerRefs } : {}),
    ...(sections !== undefined ? { sections } : {}),
  };
}

export function parseQuery(raw: unknown): { query: string } {
  const tool = "listCapabilities";
  if (isOmitted(raw)) return { query: "" };
  const value = record(raw, tool, "参数");
  fields(value, [], ["query"], tool, "参数");
  if (isOmitted(value.query)) return { query: "" };
  return { query: text(value.query, tool, "query", true) };
}

export function parseWait(raw: unknown): WaitArgs {
  const tool = "wait";
  const value = record(raw, tool, "参数");
  fields(value, ["stepIds", "untilMs"], [], tool, "参数");
  return {
    stepIds: textList(value.stepIds, tool, "stepIds", 1),
    untilMs: integer(value.untilMs, tool, "untilMs", 1),
  };
}

export function cloneInbox(raw: readonly string[]): string[] {
  if (!Array.isArray(raw)) invalid(HOST, "inbox 必须是字符串数组");
  const seen = new Set<string>();
  return raw.map((item, index) => {
    const id = text(item, HOST, `inbox[${index}]`);
    if (seen.has(id)) invalid(HOST, `inbox[${index}] 重复：「${id}」`);
    seen.add(id);
    return id;
  });
}
