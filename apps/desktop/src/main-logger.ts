/**
 * @calcite/desktop —— 主进程滚动文件日志与全局未捕获异常钩子（零 Electron 依赖，支持独立单测）。
 *
 * 日志默认写入 `<agentDir>/logs/desktop.log`，单文件上限 2 MiB，保留 1 份历史备份 `desktop.log.1`；
 * 同步写入以保证主进程在 `uncaughtException` 崩溃瞬间也能落盘关键堆栈。
 */
import { appendFileSync, copyFileSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEFAULT_DESKTOP_LOG_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB

export type DesktopLogLevel = "INFO" | "WARN" | "ERROR";

export interface DesktopLoggerOptions {
  agentDir: string;
  maxBytes?: number;
  fileName?: string;
}

export interface InstallLoggerHooksOptions {
  interceptConsole?: boolean;
  processObj?: Pick<NodeJS.Process, "on" | "off">;
  consoleObj?: Pick<Console, "log" | "warn" | "error">;
}

export interface DesktopLogger {
  readonly logFile: string;
  readonly backupFile: string;
  log(level: DesktopLogLevel, message: string, detail?: unknown): void;
  info(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  error(message: string, detail?: unknown): void;
  installGlobalHooks(opts?: InstallLoggerHooksOptions): () => void;
}

function formatDetail(value: unknown): string {
  if (value === undefined) return "";
  if (value instanceof Error) {
    return value.stack ?? `${value.name}: ${value.message}`;
  }
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatArgs(args: readonly unknown[]): string {
  return args.map((arg) => formatDetail(arg)).filter((part) => part.length > 0).join(" ");
}

function rotateLogFile(logFile: string, backupFile: string): void {
  try {
    rmSync(backupFile, { force: true });
  } catch (err) {
    console.debug("[calcite-desktop-logger] remove backup log failed:", err);
  }
  try {
    renameSync(logFile, backupFile);
    return;
  } catch (err) {
    console.debug("[calcite-desktop-logger] rename log failed, falling back to copy:", err);
  }
  try {
    copyFileSync(logFile, backupFile);
    writeFileSync(logFile, "", { encoding: "utf8", mode: 0o600 });
  } catch (err) {
    console.debug("[calcite-desktop-logger] copy-truncate fallback failed:", err);
  }
}

export function createDesktopLogger(opts: DesktopLoggerOptions): DesktopLogger {
  const maxBytes = Math.max(1024, Math.floor(opts.maxBytes ?? DEFAULT_DESKTOP_LOG_MAX_BYTES));
  const fileName = opts.fileName?.trim() || "desktop.log";
  const logFile = join(opts.agentDir, "logs", fileName);
  const backupFile = `${logFile}.1`;
  let writing = false;

  const writeLine = (level: DesktopLogLevel, message: string, detail?: unknown): void => {
    if (writing) return;
    writing = true;
    try {
      mkdirSync(dirname(logFile), { recursive: true });
      const extra = formatDetail(detail);
      const body = extra ? `${message} | ${extra}` : message;
      const line = `[${new Date().toISOString()}] [${level}] ${body}\n`;
      const lineBytes = Buffer.byteLength(line, "utf8");

      let currentSize = 0;
      try {
        currentSize = statSync(logFile).size;
      } catch {
        currentSize = 0;
      }
      if (currentSize > 0 && currentSize + lineBytes > maxBytes) {
        rotateLogFile(logFile, backupFile);
      }
      appendFileSync(logFile, line, { encoding: "utf8", mode: 0o600 });
    } catch (err) {
      console.debug("[calcite-desktop-logger] append desktop log failed:", err);
    } finally {
      writing = false;
    }
  };

  const logger: DesktopLogger = {
    logFile,
    backupFile,
    log: writeLine,
    info: (message, detail) => writeLine("INFO", message, detail),
    warn: (message, detail) => writeLine("WARN", message, detail),
    error: (message, detail) => writeLine("ERROR", message, detail),
    installGlobalHooks: (hookOpts = {}) => {
      const proc = hookOpts.processObj ?? process;
      const cons = hookOpts.consoleObj ?? console;
      const interceptConsole = hookOpts.interceptConsole !== false;

      const onUncaughtException = (err: unknown): void => {
        writeLine("ERROR", "[uncaughtException]", err);
      };
      const onUnhandledRejection = (reason: unknown): void => {
        writeLine("ERROR", "[unhandledRejection]", reason);
      };
      proc.on("uncaughtException", onUncaughtException);
      proc.on("unhandledRejection", onUnhandledRejection);

      let restoreConsole: (() => void) | undefined;
      if (interceptConsole) {
        const origLog = cons.log.bind(cons);
        const origWarn = cons.warn.bind(cons);
        const origError = cons.error.bind(cons);
        cons.log = (...args: unknown[]): void => {
          writeLine("INFO", formatArgs(args));
          origLog(...args);
        };
        cons.warn = (...args: unknown[]): void => {
          writeLine("WARN", formatArgs(args));
          origWarn(...args);
        };
        cons.error = (...args: unknown[]): void => {
          writeLine("ERROR", formatArgs(args));
          origError(...args);
        };
        restoreConsole = () => {
          cons.log = origLog;
          cons.warn = origWarn;
          cons.error = origError;
        };
      }

      return () => {
        proc.off("uncaughtException", onUncaughtException);
        proc.off("unhandledRejection", onUnhandledRejection);
        restoreConsole?.();
      };
    },
  };

  return logger;
}
