import { readFileSync, statSync } from "node:fs";
import { canonicalJson, parseTaskReferences, sha256Hex, type Governance as G, type VaultPort, type NodeMountGrant } from "@calcite/contract";
import { cabinetManifest, PathSandbox } from "@calcite/node-agent";
import { assertSafeAssetRelativeSegments } from "../assistant-ports.ts";
import type { MountRegistry } from "../mount-registry.ts";
import type { Projection } from "./store.ts";

/** Passing [] deliberately creates a blind assignment. Otherwise only declared dependencies travel. */
export function selectReferences(s: Projection, current: G.OrderWrite, stepId: string,
    supplied?: G.TaskReference[]): G.TaskReference[] {
  if (supplied !== undefined) return parseTaskReferences(supplied);
  const refs = [...(current.order.references ?? [])];
  for (const id of current.steps.find(step => step.id === stepId)?.needs ?? []) {
    const step = current.steps.find(candidate => candidate.id === id && candidate.status === "accepted");
    const execution = step?.execution;
    const ref = execution?.kind === "child" ? s.orders.get(execution.orderId)?.order.activeReportId :
      execution?.kind === "run" ? execution.runId : undefined;
    if (ref && !refs.some(item => item.source === "work" && item.ref === ref)) {
      refs.push({source:"work", ref, purpose:step!.expected});
    }
  }
  return refs;
}

type Sources = {
  readOutput: (write: G.OrderWrite, ref: string) => {digest:string; content:string} | undefined;
  vault?: VaultPort;
  mounts?: Pick<MountRegistry,"resolveUri">;
  workspaceDir: string;
  agentDir?: string;
  grants: (actor: G.Endpoint) => NodeMountGrant[];
  canUseVault: (actor: G.Endpoint, ref: string) => boolean;
};

/** A child can use an ancestor's work only across explicit handoffs, never by guessing an archive ID. */
function origin(s: Projection, current: G.OrderWrite, item: G.TaskReference): G.OrderWrite {
  let owner = current;
  while (owner.order.parent && owner.order.references?.some(r =>
      r.source === item.source && r.ref === item.ref && r.revision === item.revision)) {
    const parent = s.orders.get(owner.order.parent.orderId);
    if (!parent) throw new Error("缺少上级任务，请重新交接资料");
    owner = parent;
  }
  return owner;
}

function workText(s: Projection, owner: G.OrderWrite, ref: string, sources: Sources,
    seen = new Set<string>()): string {
  if (seen.has(ref)) return "";
  seen.add(ref);
  for (const step of owner.steps) {
    if (step.status !== "accepted") continue;
    const execution = step.execution;
    if (execution?.kind === "run" && execution.runId === ref) {
      const result = s.results.get(execution.actionId);
      const output = sources.readOutput(owner,ref);
      if (result?.state !== "committed" || result.ref !== ref || !output || output.digest !== result.digest) {
        throw new Error("已验收的运行归档缺失或内容有变，请核对交付记录");
      }
      return output.content;
    }
    if (execution?.kind !== "child") continue;
    const child = s.orders.get(execution.orderId);
    const report = s.reports.get(ref);
    if (!child || child.order.activeReportId !== ref || report?.orderId !== child.order.id) continue;
    const parts = [report.summary];
    for (const proof of report.proofs) {
      if (seen.has(proof.ref)) continue;
      const nested = s.reports.get(proof.ref);
      const digest = nested ? sha256Hex(canonicalJson(nested)) : sources.readOutput(child, proof.ref)?.digest;
      if (!digest || proof.digest !== digest) throw new Error("报告证据与验收版本不符，请重新核对成果");
      parts.push("[" + proof.ref + "]\n" + workText(s,child,proof.ref,sources,seen));
    }
    return parts.join("\n\n");
  }
  throw new Error("请选择本任务已验收的运行、子报告或上级交付的成果");
}

function resourceText(ref: string, actor: G.Endpoint, sources: Sources): string {
  const uri = ref.startsWith("mount://") ? ref : "mount://workspace/" + ref.replaceAll("\\","/");
  const relative = uri.replace(/^mount:\/\/[^/]+\//,"");
  if (!sources.mounts || !relative || /(^|[\\/])(\.\.?|\.calcite)([\\/]|$)|:|^[\\/]/i.test(relative)) {
    throw new Error("请选择项目内或已挂载的普通文件");
  }
  assertSafeAssetRelativeSegments(relative);
  const grants = actor.kind === "assistant" || uri.startsWith("mount://workspace/") ? undefined : sources.grants(actor);
  const path = sources.mounts.resolveUri(uri,"read",grants).realPath;
  assertSafeAssetRelativeSegments(path);
  const sandbox = new PathSandbox({cwd:sources.workspaceDir, agentDir:sources.agentDir,
    allowWrite:false, allowedReadFiles:[path]});
  const file = sandbox.assertPath(path,"read");
  if (!statSync(file).isFile()) throw new Error("请选择具体文件");
  const bytes = readFileSync(file);
  if (bytes.includes(0)) throw new Error("请选择文本文件");
  return new TextDecoder("utf-8",{fatal:true}).decode(bytes);
}

export function resolveTaskMaterials(s: Projection, current: G.OrderWrite, references: G.TaskReference[],
    sources: Sources): G.TaskMaterial[] {
  return parseTaskReferences(references).map(item => {
    const owner = origin(s,current,item);
    let content: string;
    if (item.source === "work") content = workText(s,owner,item.ref,sources);
    else if (item.source === "vault") {
      if (!sources.vault || !sources.canUseVault(owner.order.assignee, item.ref)) {
        throw new Error("发起交接的节点未启用知识仓库，请检查节点的知识读取设置");
      }
      if (item.ref.startsWith("cabinetId://")) {
        if (item.revision !== undefined) throw new Error("固定版本请单独指定文档");
        content = cabinetManifest(sources.vault.listTree(),item.ref).content;
      } else {
        const value = sources.vault.read(item.ref,{revision:item.revision,recordHit:false});
        if (!value || (item.revision !== undefined && value.meta.revision !== item.revision)) {
          throw new Error("知识文档或指定版本不可用，请核对馆藏引用");
        }
        content = value.content;
      }
    } else {
      try { content = resourceText(item.ref,owner.order.assignee,sources); }
      catch (cause) { throw new Error("无法读取资料 " + item.ref + "，请核对 UTF-8 文件、挂载状态和指挥官读取权限", {cause}); }
    }
    return {...item,content,digest:sha256Hex(content)};
  });
}
