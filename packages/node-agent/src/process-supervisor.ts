/**
 * @calcite/node-agent —— 统一子进程生命周期监督器（QA-1）。
 *
 * 职责：
 * 1. 单一权威进程树终止实现 `killProcessTree` / `killProcessTreeSync`
 *    （Windows 统一走 `taskkill /pid <pid> /T /F`，POSIX 走进程组 `-pid` SIGTERM -> SIGKILL）；
 * 2. 全局活跃子进程注册表（`register` / `unregister` / `listActive` / `killAll`），
 *    在主进程优雅退出（`exit` / `SIGINT` / `SIGTERM`）时统一清扫，防止僵尸进程与文件锁残留；
 * 3. Windows Job Object 孤儿防护（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）：
 *    按需懒启动轻量 unref 守护助手将受管子进程加入匿名内核 Job Object，即便 Daemon 发生
 *    硬崩溃 / OOM / SIGKILL，Windows 内核也会自动回收整棵子进程树；在受限环境下优雅降级。
 */
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";

export interface TrackedProcessMeta {
  kind: string;
  label?: string;
  owner?: string;
  cwd?: string;
  startedAt?: number;
  /** 设为 true 时立即排队绑定 Windows Job Object（跳过短命进程去抖延迟）。 */
  attachImmediately?: boolean;
}

export interface TrackedProcessInfo {
  pid: number;
  kind: string;
  label?: string;
  owner?: string;
  cwd?: string;
  startedAt: number;
  jobAttached: boolean;
}

export interface KillProcessTreeOptions {
  signal?: NodeJS.Signals;
  timeoutMs?: number;
  graceMs?: number;
}

export interface ProcessSupervisorOptions {
  /** 是否启用 Windows Job Object 孤儿防护（默认在 win32 且未设 CALCITE_DISABLE_JOB_OBJECT=1 时为 true）。 */
  enableWindowsJobObject?: boolean;
  /** 注册后延迟多少毫秒再绑定 Job Object，避免 20ms 瞬时命令拉起额外助手（默认 50ms）。 */
  jobAttachDelayMs?: number;
  /** 是否在当前 Node 进程上挂载 exit / SIGINT / SIGTERM 清扫钩子（单例默认 true，独立实例默认 false）。 */
  installProcessHooks?: boolean;
}

export interface WindowsJobObjectStatus {
  supported: boolean;
  enabled: boolean;
  active: boolean;
  helperPid?: number;
  attachedPids: number;
  lastError?: string;
}

const DEFAULT_TASKKILL_TIMEOUT_MS = 8_000;
const DEFAULT_POSIX_GRACE_MS = 150;
const DEFAULT_JOB_ATTACH_DELAY_MS = 50;

function isValidPid(pid: number | undefined): pid is number {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0;
}

function normalizeKillOpts(
  optsOrSignal?: NodeJS.Signals | KillProcessTreeOptions,
): Required<KillProcessTreeOptions> {
  if (typeof optsOrSignal === "string") {
    return {
      signal: optsOrSignal,
      timeoutMs: DEFAULT_TASKKILL_TIMEOUT_MS,
      graceMs: optsOrSignal === "SIGKILL" ? 0 : DEFAULT_POSIX_GRACE_MS,
    };
  }
  const signal = optsOrSignal?.signal ?? "SIGTERM";
  return {
    signal,
    timeoutMs: optsOrSignal?.timeoutMs ?? DEFAULT_TASKKILL_TIMEOUT_MS,
    graceMs: optsOrSignal?.graceMs ?? (signal === "SIGKILL" ? 0 : DEFAULT_POSIX_GRACE_MS),
  };
}

/**
 * 异步强杀整棵子进程树（Windows: `taskkill /pid <pid> /T /F`；POSIX: `-pid` 进程组）。
 * 所有子清理进程均 `unref()`，绝不阻塞测试或主进程退出。
 */
export async function killProcessTree(
  pidOrChild: number | ChildProcess | null | undefined,
  optsOrSignal?: NodeJS.Signals | KillProcessTreeOptions,
): Promise<void> {
  const child =
    pidOrChild && typeof pidOrChild === "object" ? pidOrChild : undefined;
  const pid = typeof pidOrChild === "number" ? pidOrChild : child?.pid;
  if (!isValidPid(pid)) return;
  if (child && (child.exitCode !== null || child.signalCode !== null)) return;

  const opts = normalizeKillOpts(optsOrSignal);

  if (process.platform === "win32") {
    await new Promise<void>((done) => {
      const killer = execFile(
        "taskkill",
        ["/pid", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: opts.timeoutMs },
        () => done(),
      );
      killer.unref?.();
    });
    return;
  }

  const sendPosix = (sig: NodeJS.Signals): boolean => {
    try {
      process.kill(-pid, sig);
      return true;
    } catch {
      try {
        process.kill(pid, sig);
        return true;
      } catch {
        return false;
      }
    }
  };

  if (!sendPosix(opts.signal)) return;
  if (opts.signal === "SIGKILL") return;

  if (opts.graceMs > 0) {
    await new Promise<void>((done) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child?.off("exit", finish);
        child?.off("close", finish);
        done();
      };
      const timer = setTimeout(finish, opts.graceMs);
      timer.unref?.();
      child?.once("exit", finish);
      child?.once("close", finish);
    });
  }

  if (child && (child.exitCode !== null || child.signalCode !== null)) return;
  sendPosix("SIGKILL");
}

/**
 * 非阻塞 / 同步退出路径使用的进程树终止辅助。
 * - `blocking: true` 仅用于 `process.on("exit")` 同步清理窗口，确保离开前完成强杀；
 * - 默认 `blocking: false` 在 Windows 上拉起 `unref()` 的 `taskkill /T /F`，零阻塞事件循环。
 */
export function killProcessTreeSync(
  pidOrChild: number | ChildProcess | null | undefined,
  signal: NodeJS.Signals = "SIGTERM",
  opts?: { blocking?: boolean },
): void {
  const child =
    pidOrChild && typeof pidOrChild === "object" ? pidOrChild : undefined;
  const pid = typeof pidOrChild === "number" ? pidOrChild : child?.pid;
  if (!isValidPid(pid)) return;
  if (child && (child.exitCode !== null || child.signalCode !== null)) return;

  if (process.platform === "win32") {
    try {
      if (opts?.blocking) {
        spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
          windowsHide: true,
          timeout: 2_500,
          stdio: "ignore",
        });
      } else {
        const killer = execFile(
          "taskkill",
          ["/pid", String(pid), "/T", "/F"],
          { windowsHide: true, timeout: DEFAULT_TASKKILL_TIMEOUT_MS },
          () => undefined,
        );
        killer.unref?.();
      }
    } catch {
      /* ignore */
    }
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      try {
        child?.kill(signal);
      } catch {
        /* already exited */
      }
    }
  }
}

/**
 * 构建 Windows PowerShell 5.1 / C# 5.0 轻量级 Job Object 守护脚本：
 * - 创建匿名 Job Object 并开启 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000)`；
 * - 独立后台线程阻塞等待 `WaitForSingleObject(parentPid, INFINITE)`：一旦父 Node 进程崩溃或退出，
 *   立即退出守护进程并由 Windows 内核关闭 Job Handle，自动终止全部子进程与孙进程；
 * - 主线程从 stdin 接收 `ASSIGN <pid>` / `QUIT` 命令。
 */
function buildWin32JobGuardScript(parentPid: number): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$src = @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "using System.Threading;",
    "public static class CalciteJobGuard {",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  private struct JOBOBJECT_BASIC_LIMIT_INFORMATION {",
    "    public long PerProcessUserTimeLimit;",
    "    public long PerJobUserTimeLimit;",
    "    public uint LimitFlags;",
    "    public UIntPtr MinimumWorkingSetSize;",
    "    public UIntPtr MaximumWorkingSetSize;",
    "    public uint ActiveProcessLimit;",
    "    public UIntPtr Affinity;",
    "    public uint PriorityClass;",
    "    public uint SchedulingClass;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  private struct IO_COUNTERS {",
    "    public ulong ReadOperationCount;",
    "    public ulong WriteOperationCount;",
    "    public ulong OtherOperationCount;",
    "    public ulong ReadTransferCount;",
    "    public ulong WriteTransferCount;",
    "    public ulong OtherTransferCount;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {",
    "    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;",
    "    public IO_COUNTERS IoInfo;",
    "    public UIntPtr ProcessMemoryLimit;",
    "    public UIntPtr JobMemoryLimit;",
    "    public UIntPtr PeakProcessMemoryUsed;",
    "    public UIntPtr PeakJobMemoryUsed;",
    "  }",
    "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)]",
    "  private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  private static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "  private static extern bool CloseHandle(IntPtr hObject);",
    "  public static int Run(int parentPid) {",
    "    IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);",
    "    if (hJob == IntPtr.Zero) return 10;",
    "    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();",
    "    info.BasicLimitInformation.LimitFlags = 0x00002000u;",
    "    int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));",
    "    IntPtr ptr = Marshal.AllocHGlobal(size);",
    "    try {",
    "      Marshal.StructureToPtr(info, ptr, false);",
    "      if (!SetInformationJobObject(hJob, 9, ptr, (uint)size)) return 11;",
    "    } finally {",
    "      Marshal.FreeHGlobal(ptr);",
    "    }",
    "    IntPtr hParent = OpenProcess(0x00100000u, false, parentPid);",
    "    if (hParent != IntPtr.Zero) {",
    "      Thread watcher = new Thread(delegate() {",
    "        WaitForSingleObject(hParent, 0xFFFFFFFFu);",
    "        CloseHandle(hParent);",
    "        Environment.Exit(0);",
    "      });",
    "      watcher.IsBackground = true;",
    "      watcher.Start();",
    "    }",
    "    Console.Out.WriteLine(\"READY\");",
    "    Console.Out.Flush();",
    "    string line;",
    "    while ((line = Console.In.ReadLine()) != null) {",
    "      string trimmed = line.Trim();",
    "      if (trimmed.Length == 0) continue;",
    "      if (trimmed == \"QUIT\") break;",
    "      if (trimmed.StartsWith(\"ASSIGN \")) {",
    "        int pid;",
    "        if (!int.TryParse(trimmed.Substring(7).Trim(), out pid) || pid <= 0) {",
    "          Console.Out.WriteLine(\"ERR 0 INVALID\");",
    "          Console.Out.Flush();",
    "          continue;",
    "        }",
    "        IntPtr hProc = OpenProcess(0x0100u | 0x0001u, false, pid);",
    "        if (hProc == IntPtr.Zero) {",
    "          Console.Out.WriteLine(\"ERR \" + pid + \" OPEN_\" + Marshal.GetLastWin32Error());",
    "          Console.Out.Flush();",
    "          continue;",
    "        }",
    "        bool ok = AssignProcessToJobObject(hJob, hProc);",
    "        int err = ok ? 0 : Marshal.GetLastWin32Error();",
    "        CloseHandle(hProc);",
    "        Console.Out.WriteLine(ok ? (\"OK \" + pid) : (\"ERR \" + pid + \" ASSIGN_\" + err));",
    "        Console.Out.Flush();",
    "      }",
    "    }",
    "    CloseHandle(hJob);",
    "    return 0;",
    "  }",
    "}",
    "'@",
    "Add-Type -TypeDefinition $src -Language CSharp",
    `[Environment]::Exit([CalciteJobGuard]::Run(${parentPid}))`,
  ].join("\n");
}

function unrefStream(stream: unknown): void {
  const s = stream as { unref?: () => void } | null | undefined;
  if (s && typeof s.unref === "function") {
    try {
      s.unref();
    } catch {
      /* ignore */
    }
  }
}

interface TrackedEntry {
  pid: number;
  child?: ChildProcess;
  meta: TrackedProcessMeta & { startedAt: number };
  jobAttached: boolean;
  attachTimer?: ReturnType<typeof setTimeout>;
  cleanupListeners?: () => void;
}

class Win32JobObjectBridge {
  private helper: ChildProcess | null = null;
  private ready = false;
  private starting = false;
  private disabled = false;
  private disposed = false;
  private stdoutBuf = "";
  private lastError: string | undefined;
  private pendingPids = new Set<number>();
  private attachedPids = new Set<number>();
  private readyWaiters: Array<(ok: boolean) => void> = [];
  private attachWaiters = new Map<number, Array<(ok: boolean) => void>>();

  private readonly onEntryAttached: (pid: number) => void;

  constructor(onEntryAttached: (pid: number) => void) {
    this.onEntryAttached = onEntryAttached;
  }

  getStatus(enabled: boolean): WindowsJobObjectStatus {
    return {
      supported: process.platform === "win32",
      enabled,
      active: Boolean(this.helper && this.ready && this.helper.exitCode === null),
      ...(this.helper?.pid !== undefined && this.helper.exitCode === null
        ? { helperPid: this.helper.pid }
        : {}),
      attachedPids: this.attachedPids.size,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  ensureStarted(): Promise<boolean> {
    if (process.platform !== "win32" || this.disabled || this.disposed) {
      return Promise.resolve(false);
    }
    if (this.ready && this.helper && this.helper.exitCode === null) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      this.readyWaiters.push(resolve);
      if (!this.starting) {
        this.startHelper();
      }
    });
  }

  assign(pid: number): Promise<boolean> {
    if (process.platform !== "win32" || this.disabled || this.disposed || !isValidPid(pid)) {
      return Promise.resolve(false);
    }
    if (this.attachedPids.has(pid)) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      let waiters = this.attachWaiters.get(pid);
      if (!waiters) {
        waiters = [];
        this.attachWaiters.set(pid, waiters);
      }
      waiters.push(resolve);

      if (this.ready && this.helper && this.helper.exitCode === null && this.helper.stdin) {
        this.sendAssign(pid);
      } else {
        this.pendingPids.add(pid);
        if (!this.starting) {
          this.startHelper();
        }
      }
    });
  }

  forget(pid: number): void {
    this.pendingPids.delete(pid);
    this.attachedPids.delete(pid);
    const waiters = this.attachWaiters.get(pid);
    if (waiters) {
      this.attachWaiters.delete(pid);
      for (const w of waiters) w(false);
    }
  }

  private resolveReadyWaiters(ok: boolean): void {
    const list = this.readyWaiters;
    this.readyWaiters = [];
    for (const w of list) w(ok);
  }

  private resolveAttachWaiters(pid: number, ok: boolean): void {
    const list = this.attachWaiters.get(pid);
    if (!list) return;
    this.attachWaiters.delete(pid);
    for (const w of list) w(ok);
  }

  private sendAssign(pid: number): void {
    if (!this.helper?.stdin || this.helper.exitCode !== null) {
      this.resolveAttachWaiters(pid, false);
      return;
    }
    try {
      this.helper.stdin.write(`ASSIGN ${pid}\n`);
    } catch {
      this.resolveAttachWaiters(pid, false);
    }
  }

  private startHelper(): void {
    this.starting = true;
    this.ready = false;
    this.stdoutBuf = "";

    const script = buildWin32JobGuardScript(process.pid);
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    let child: ChildProcess;
    try {
      child = spawn(
        "powershell.exe",
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-EncodedCommand",
          encoded,
        ],
        {
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
    } catch (err) {
      this.starting = false;
      this.disabled = true;
      this.lastError = err instanceof Error ? err.message : String(err);
      this.failAllPending();
      return;
    }

    // 关键：彻底 unref 守护助手及其全部管道，绝不阻止主进程或测试退出
    child.unref();
    unrefStream(child.stdin);
    unrefStream(child.stdout);
    unrefStream(child.stderr);
    this.helper = child;

    let stderrTail = "";
    const bootTimer = setTimeout(() => {
      if (!this.ready && this.helper === child) {
        this.lastError = `job_guard_boot_timeout${stderrTail ? `: ${stderrTail.slice(0, 200)}` : ""}`;
        this.disabled = true;
        this.shutdownHelper(false);
        this.failAllPending();
      }
    }, 15_000);
    bootTimer.unref?.();

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrTail.length < 1024) stderrTail += chunk.toString("utf8");
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString("utf8");
      let idx = this.stdoutBuf.indexOf("\n");
      while (idx >= 0) {
        const line = this.stdoutBuf.slice(0, idx).replace(/\r$/, "").trim();
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        idx = this.stdoutBuf.indexOf("\n");
        if (!line) continue;

        if (line === "READY") {
          clearTimeout(bootTimer);
          this.starting = false;
          this.ready = true;
          this.lastError = undefined;
          this.resolveReadyWaiters(true);
          for (const pid of [...this.pendingPids]) {
            this.pendingPids.delete(pid);
            this.sendAssign(pid);
          }
          continue;
        }
        if (line.startsWith("OK ")) {
          const pid = Number(line.slice(3).trim());
          if (isValidPid(pid)) {
            this.attachedPids.add(pid);
            this.onEntryAttached(pid);
            this.resolveAttachWaiters(pid, true);
          }
          continue;
        }
        if (line.startsWith("ERR ")) {
          const parts = line.split(/\s+/);
          const pid = Number(parts[1] ?? "0");
          const code = parts[2] ?? "UNKNOWN";
          this.lastError = `assign_${pid}_${code}`;
          if (isValidPid(pid)) {
            this.resolveAttachWaiters(pid, false);
          }
        }
      }
    });

    const onDown = (reason: string): void => {
      clearTimeout(bootTimer);
      if (this.helper !== child) return;
      this.helper = null;
      this.starting = false;
      this.ready = false;
      if (!this.disposed) {
        this.lastError = reason;
        // 沙箱/策略拒绝时优雅降级为注册表 + taskkill，不再死循环重启
        if (stderrTail.trim().length > 0 || reason.includes("exit")) {
          this.disabled = true;
        }
      }
      this.failAllPending();
    };

    child.once("error", (err) => onDown(`helper_error: ${err.message}`));
    child.once("exit", (code) => onDown(`helper_exit_${code ?? "null"}`));
  }

  private failAllPending(): void {
    this.resolveReadyWaiters(false);
    this.pendingPids.clear();
    for (const [pid, waiters] of [...this.attachWaiters.entries()]) {
      this.attachWaiters.delete(pid);
      for (const w of waiters) w(false);
    }
  }

  shutdownHelper(blocking: boolean): void {
    const child = this.helper;
    const wasReady = this.ready;
    this.helper = null;
    this.ready = false;
    this.starting = false;
    this.attachedPids.clear();
    this.failAllPending();
    if (!child || child.exitCode !== null) return;
    try {
      child.stdin?.write("QUIT\n");
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    if (child.pid === undefined) return;
    if (blocking || !wasReady) {
      killProcessTreeSync(child.pid, "SIGKILL", { blocking });
      return;
    }
    const fallbackTimer = setTimeout(() => {
      if (child.exitCode === null) {
        killProcessTreeSync(child.pid, "SIGKILL");
      }
    }, 1_500);
    fallbackTimer.unref?.();
    child.once("exit", () => clearTimeout(fallbackTimer));
  }

  dispose(blocking = false): void {
    this.disposed = true;
    this.shutdownHelper(blocking);
  }
}

export class ProcessSupervisor {
  private readonly entries = new Map<number, TrackedEntry>();
  private readonly enableWindowsJobObject: boolean;
  private readonly jobAttachDelayMs: number;
  private readonly jobBridge: Win32JobObjectBridge;
  private hooksInstalled = false;
  private disposed = false;

  private readonly onProcessExit = (): void => {
    this.killAllSync("process_exit");
    this.jobBridge.dispose(true);
  };

  private readonly onSigInt = (): void => {
    this.handleSignal("SIGINT", 130);
  };

  private readonly onSigTerm = (): void => {
    this.handleSignal("SIGTERM", 143);
  };

  constructor(opts: ProcessSupervisorOptions = {}) {
    const envDisabled = process.env.CALCITE_DISABLE_JOB_OBJECT === "1";
    this.enableWindowsJobObject =
      opts.enableWindowsJobObject ?? (process.platform === "win32" && !envDisabled);
    this.jobAttachDelayMs = Math.max(0, opts.jobAttachDelayMs ?? DEFAULT_JOB_ATTACH_DELAY_MS);
    this.jobBridge = new Win32JobObjectBridge((pid) => {
      const entry = this.entries.get(pid);
      if (entry) entry.jobAttached = true;
    });
    if (opts.installProcessHooks) {
      this.installProcessHooks();
    }
  }

  private handleSignal(signal: "SIGINT" | "SIGTERM", exitCode: number): void {
    this.killAllSync(signal);
    // 若没有其他应用级监听器（如 Daemon installSignalHandlers），主动清理后按标准信号码退出
    if (process.listenerCount(signal) <= 1) {
      this.uninstallProcessHooks();
      this.jobBridge.dispose(true);
      process.exit(exitCode);
    }
  }

  installProcessHooks(): void {
    if (this.hooksInstalled || this.disposed) return;
    this.hooksInstalled = true;
    process.on("exit", this.onProcessExit);
    process.on("SIGINT", this.onSigInt);
    process.on("SIGTERM", this.onSigTerm);
  }

  uninstallProcessHooks(): void {
    if (!this.hooksInstalled) return;
    this.hooksInstalled = false;
    process.off("exit", this.onProcessExit);
    process.off("SIGINT", this.onSigInt);
    process.off("SIGTERM", this.onSigTerm);
  }

  /**
   * 登记受管子进程（或裸 PID，如 node-pty）。
   * 返回幂等注销回调；对 `ChildProcess` 会自动监听 `exit`/`close`/`error` 完成注销。
   */
  register(
    childOrPid: ChildProcess | number | null | undefined,
    meta: TrackedProcessMeta,
  ): () => void {
    const child =
      childOrPid && typeof childOrPid === "object" ? childOrPid : undefined;
    const pid = typeof childOrPid === "number" ? childOrPid : child?.pid;
    if (!isValidPid(pid)) {
      return () => undefined;
    }
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      return () => undefined;
    }

    // 替换同 PID 旧记录（防 PID 复用冲突）
    if (this.entries.has(pid)) {
      this.unregister(pid);
    }

    const entry: TrackedEntry = {
      pid,
      ...(child ? { child } : {}),
      meta: {
        ...meta,
        startedAt: meta.startedAt ?? Date.now(),
      },
      jobAttached: false,
    };

    if (child) {
      const onDone = (): void => {
        this.unregister(pid);
      };
      child.once("exit", onDone);
      child.once("close", onDone);
      child.once("error", onDone);
      entry.cleanupListeners = () => {
        child.off("exit", onDone);
        child.off("close", onDone);
        child.off("error", onDone);
      };
    }

    this.entries.set(pid, entry);

    if (this.enableWindowsJobObject && process.platform === "win32" && !this.disposed) {
      const delay = meta.attachImmediately ? 0 : this.jobAttachDelayMs;
      if (delay <= 0) {
        void this.jobBridge.assign(pid);
      } else {
        const timer = setTimeout(() => {
          entry.attachTimer = undefined;
          if (this.entries.get(pid) === entry) {
            void this.jobBridge.assign(pid);
          }
        }, delay);
        timer.unref?.();
        entry.attachTimer = timer;
      }
    }

    return () => {
      this.unregister(pid);
    };
  }

  unregister(pidOrChild: number | ChildProcess | null | undefined): void {
    const pid =
      typeof pidOrChild === "number"
        ? pidOrChild
        : pidOrChild && typeof pidOrChild === "object"
          ? pidOrChild.pid
          : undefined;
    if (!isValidPid(pid)) return;
    const entry = this.entries.get(pid);
    if (!entry) return;
    this.entries.delete(pid);
    if (entry.attachTimer) {
      clearTimeout(entry.attachTimer);
      entry.attachTimer = undefined;
    }
    entry.cleanupListeners?.();
    this.jobBridge.forget(pid);
  }

  listActive(): TrackedProcessInfo[] {
    const out: TrackedProcessInfo[] = [];
    for (const entry of this.entries.values()) {
      if (entry.child && (entry.child.exitCode !== null || entry.child.signalCode !== null)) {
        this.unregister(entry.pid);
        continue;
      }
      out.push({
        pid: entry.pid,
        kind: entry.meta.kind,
        ...(entry.meta.label ? { label: entry.meta.label } : {}),
        ...(entry.meta.owner ? { owner: entry.meta.owner } : {}),
        ...(entry.meta.cwd ? { cwd: entry.meta.cwd } : {}),
        startedAt: entry.meta.startedAt,
        jobAttached: entry.jobAttached,
      });
    }
    return out;
  }

  /** 显式等待某个已登记 PID 完成 Windows Job Object 绑定（主要用于测试与关键常驻进程）。 */
  async attachToJobObject(pid: number): Promise<boolean> {
    if (!this.enableWindowsJobObject || process.platform !== "win32" || !this.entries.has(pid)) {
      return false;
    }
    return this.jobBridge.assign(pid);
  }

  getWindowsJobStatus(): WindowsJobObjectStatus {
    return this.jobBridge.getStatus(this.enableWindowsJobObject);
  }

  async kill(
    pidOrChild: number | ChildProcess | null | undefined,
    optsOrSignal?: NodeJS.Signals | KillProcessTreeOptions,
  ): Promise<void> {
    const pid =
      typeof pidOrChild === "number"
        ? pidOrChild
        : pidOrChild && typeof pidOrChild === "object"
          ? pidOrChild.pid
          : undefined;
    await killProcessTree(pidOrChild, optsOrSignal);
    if (isValidPid(pid)) this.unregister(pid);
  }

  killSync(
    pidOrChild: number | ChildProcess | null | undefined,
    signal: NodeJS.Signals = "SIGTERM",
  ): void {
    const pid =
      typeof pidOrChild === "number"
        ? pidOrChild
        : pidOrChild && typeof pidOrChild === "object"
          ? pidOrChild.pid
          : undefined;
    killProcessTreeSync(pidOrChild, signal);
    if (isValidPid(pid)) this.unregister(pid);
  }

  async killAll(_reason = "shutdown"): Promise<number> {
    const snapshot = [...this.entries.values()];
    await Promise.all(
      snapshot.map(async (entry) => {
        try {
          await killProcessTree(entry.child ?? entry.pid, "SIGKILL");
        } finally {
          this.unregister(entry.pid);
        }
      }),
    );
    return snapshot.length;
  }

  killAllSync(_reason = "shutdown"): number {
    const snapshot = [...this.entries.values()];
    for (const entry of snapshot) {
      killProcessTreeSync(entry.child ?? entry.pid, "SIGKILL", { blocking: true });
      this.unregister(entry.pid);
    }
    return snapshot.length;
  }

  /** 关闭监督器并释放 Windows Job Object 守护助手（同时终止仍滞留的受管进程）。 */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.uninstallProcessHooks();
    await this.killAll("dispose");
    this.jobBridge.dispose(false);
  }
}

let globalSupervisor: ProcessSupervisor | null = null;

/** 获取全进程共享的单一子进程监督器（懒初始化，进程钩子全局仅安装一次）。 */
export function getProcessSupervisor(): ProcessSupervisor {
  if (!globalSupervisor) {
    globalSupervisor = new ProcessSupervisor({ installProcessHooks: true });
  }
  return globalSupervisor;
}
