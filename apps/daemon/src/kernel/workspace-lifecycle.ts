/**
 * @calcite/daemon · U01 宿主内核 —— 多项目工作区热切换串行互斥与生命周期控制器。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { ResourceNotFoundError } from "@calcite/contract";
import { RpcInvalidArgumentError, type ProjectPort } from "@calcite/rpc";
import type { ProjectRegistry, ProjectSummary } from "../project-registry.ts";

/** 工作区存在活跃运行时的切换冲突（映射 409 Conflict）。 */
export class WorkspaceBusyError extends Error {
  readonly code = "ALREADY_EXISTS";
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceBusyError";
  }
}

export interface SwitchableWorkspaceBundle {
  readonly workspaceDir: string;
  readonly controller: { hasActiveRuns(): boolean };
  readonly triggers: { close(): unknown };
  readonly governance: { close(): Promise<void> };
  readonly teams: { close(): Promise<void> };
}

export interface CreateWorkspaceLifecycleOptions<TBundle extends SwitchableWorkspaceBundle> {
  registry: ProjectRegistry;
  getActive: () => TBundle;
  getActiveProjectId: () => string;
  buildBundle: (dir: string) => Promise<TBundle>;
  commitActive: (nextBundle: TBundle, projectId: string) => Promise<void> | void;
}

export function createWorkspaceLifecycleController<TBundle extends SwitchableWorkspaceBundle>(
  opts: CreateWorkspaceLifecycleOptions<TBundle>,
): { projectPort: ProjectPort } {
  let projectSwitchLock: Promise<unknown> = Promise.resolve();

  function withProjectSwitchLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = projectSwitchLock.then(fn, fn);
    projectSwitchLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function requireIdleForSwitch(): void {
    if (opts.getActive().controller.hasActiveRuns()) {
      throw new WorkspaceBusyError("当前工作区存在活跃运行，禁止打开/切换工作区");
    }
  }

  function assertUsableDir(dir: string): void {
    let st;
    try {
      st = statSync(dir);
    } catch {
      throw new RpcInvalidArgumentError(`目录不存在：${dir}`);
    }
    if (!st.isDirectory()) throw new RpcInvalidArgumentError(`路径不是文件夹：${dir}`);
  }

  async function replaceActiveBundle(nextBundle: TBundle, project: ProjectSummary): Promise<void> {
    const prev = opts.getActive();
    prev.triggers.close();
    await prev.governance.close();
    await prev.teams.close();
    await opts.commitActive(nextBundle, project.id);
  }

  async function openProject(input: {
    path: string;
    name?: string;
    createIfMissing?: boolean;
    initGit?: boolean;
  }): Promise<{ project: ProjectSummary; activeWorkspaceDir: string }> {
    return withProjectSwitchLock(async () => {
      requireIdleForSwitch();
      const resolved = resolve(input.path);
      if (input.createIfMissing && !existsSync(resolved)) {
        mkdirSync(resolved, { recursive: true });
      }
      assertUsableDir(resolved);
      if (input.initGit && !existsSync(join(resolved, ".git"))) {
        try {
          execFileSync("git", ["init", "-q"], { cwd: resolved, stdio: "ignore" });
        } catch (err) {
          throw new RpcInvalidArgumentError(`git init 失败：${(err as Error).message}`);
        }
      }
      // 先完成目标工作区构建与校验，成功后再持久化 activeProjectId，防止半途失败污染 projects.json。
      const nextBundle = await opts.buildBundle(resolved);
      const project = opts.registry.registerOrTouch(resolved, input.name);
      await replaceActiveBundle(nextBundle, project);
      return {
        project: opts.registry.get(project.id) ?? project,
        activeWorkspaceDir: opts.getActive().workspaceDir,
      };
    });
  }

  async function switchProject(input: {
    projectId: string;
  }): Promise<{ project: ProjectSummary; activeWorkspaceDir: string }> {
    return withProjectSwitchLock(async () => {
      const existing = opts.registry.get(input.projectId);
      if (existing === undefined) throw new ResourceNotFoundError("project", input.projectId);
      if (input.projectId === opts.getActiveProjectId()) {
        return { project: existing, activeWorkspaceDir: opts.getActive().workspaceDir };
      }
      requireIdleForSwitch();
      assertUsableDir(existing.path);
      const nextBundle = await opts.buildBundle(existing.path);
      const project = opts.registry.registerOrTouch(existing.path, existing.name);
      await replaceActiveBundle(nextBundle, project);
      return {
        project: opts.registry.get(project.id) ?? project,
        activeWorkspaceDir: opts.getActive().workspaceDir,
      };
    });
  }

  async function removeProject(input: {
    projectId: string;
  }): Promise<{ ok: true; projectId: string }> {
    return withProjectSwitchLock(async () => {
      const existing = opts.registry.get(input.projectId);
      if (existing === undefined) throw new ResourceNotFoundError("project", input.projectId);
      if (input.projectId === opts.getActiveProjectId()) {
        throw new RpcInvalidArgumentError("不能移除当前活跃项目，请先切换到其他项目");
      }
      opts.registry.remove(input.projectId);
      return { ok: true, projectId: input.projectId };
    });
  }

  const projectPort: ProjectPort = {
    list: () => ({
      activeProjectId: opts.getActiveProjectId(),
      activeWorkspaceDir: opts.getActive().workspaceDir,
      projects: opts.registry.list(),
    }),
    open: (input) => openProject(input),
    switch: (input) => switchProject(input),
    remove: (input) => removeProject(input),
    prune: () => withProjectSwitchLock(async () => opts.registry.pruneMissing(opts.getActiveProjectId())),
  };

  return { projectPort };
}
