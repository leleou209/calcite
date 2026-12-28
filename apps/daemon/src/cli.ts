/**
 * CLI 可执行入口：
 *   node apps/daemon/src/cli.ts up [--workspace <dir>] [--port 19420] [--host 127.0.0.1]
 *                                   [--agent-dir <dir>] [--ui-dist <dir>] [--no-ui]
 *   node apps/daemon/src/cli.ts --workspace <dir> [--port 0] [--host 127.0.0.1] [--agent-dir <dir>]
 *
 * `up` 为推荐子命令：默认端口 19420（占用自动回退随机口），自动同源托管
 * `apps/workbench/dist`，并输出一次性 `?bootstrap=<nonce>` 引导地址。
 * agentDir 缺省 = process.env.CALCITE_AGENT_DIR ?? ~/.calcite/agent（零读取 ~/.pi）。
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCalciteDaemon, type CalciteDaemon } from "./bootstrap.ts";
import { installSignalHandlers } from "./index.ts";
import { loadOrCreatePersistentToken } from "./daemon-token.ts";

/** 自动探测工作台静态产物目录（兼容源码 cli.ts 与独立打包 dist/daemon.mjs 任意 cwd 启动）。 */
export function resolveDefaultUiDist(cwd: string, moduleUrl: string = import.meta.url): string | undefined {
  const candidates = [resolve(cwd, "apps/workbench/dist")];
  try {
    const moduleDir = dirname(fileURLToPath(moduleUrl));
    candidates.push(
      resolve(moduleDir, "../../workbench/dist"),
      resolve(moduleDir, "../workbench-dist"),
    );
  } catch {
    /* 非 file:// 模块 URL 时忽略 */
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, "index.html"))) return dir;
  }
  return undefined;
}

/** 持久化本机 Daemon Token（0600 原子写入 `<agentDir>/daemon.token`），见 daemon-token.ts。 */

function arg(args: string[], long: string, short?: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === long || (short !== undefined && args[i] === short)) return args[i + 1];
  }
  return undefined;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

async function main(): Promise<CalciteDaemon> {
  const argv = process.argv.slice(2);
  const isUp = argv[0] === "up";
  const rest = isUp ? argv.slice(1) : argv;

  const workspace = arg(rest, "--workspace", "-w") ?? (isUp ? "." : undefined);
  const portRaw = arg(rest, "--port", "-p");
  const host = arg(rest, "--host");
  const agentDir = arg(rest, "--agent-dir");
  const uiDistArg = arg(rest, "--ui-dist");
  const noUi = hasFlag(rest, "--no-ui");
  const explicitToken = arg(rest, "--token");
  const rotateToken = hasFlag(rest, "--rotate-token");
  const ephemeralToken = hasFlag(rest, "--ephemeral-token");
  if (workspace === undefined) throw new Error("缺少 --workspace <dir>");

  const resolvedAgentDir = resolve(
    agentDir ?? process.env.CALCITE_AGENT_DIR ?? resolve(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".calcite", "agent"),
  );
  const resolvedToken = explicitToken ?? (isUp && !ephemeralToken ? loadOrCreatePersistentToken(resolvedAgentDir, rotateToken) : undefined);

  // up 且未显式指定 --port：先 19420，EADDRINUSE 自动回退 0（显式 --port 0 仍为随机口）。
  const explicitPort = portRaw !== undefined;
  const desiredPort = portRaw === undefined ? (isUp ? 19420 : 0) : Number(portRaw);
  const cwd = process.cwd();
  const uiDist = uiDistArg ?? (!noUi ? resolveDefaultUiDist(cwd) : undefined);

  let daemon: CalciteDaemon;
  try {
    daemon = await createCalciteDaemon({
      workspaceDir: workspace,
      port: desiredPort,
      host,
      ...(resolvedToken !== undefined ? { token: resolvedToken } : {}),
      ...(agentDir !== undefined ? { agentDir } : {}),
      ...(uiDist !== undefined ? { uiDistDir: uiDist } : {}),
      // G22：真实模型路径启用调用前硬预算。
      governanceModelBudget: true,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isUp && !explicitPort && /EADDRINUSE/.test(message)) {
      daemon = await createCalciteDaemon({
        workspaceDir: workspace,
        port: 0,
        host,
        ...(resolvedToken !== undefined ? { token: resolvedToken } : {}),
        ...(agentDir !== undefined ? { agentDir } : {}),
        ...(uiDist !== undefined ? { uiDistDir: uiDist } : {}),
        governanceModelBudget: true,
      });
    } else {
      throw err;
    }
  }

  installSignalHandlers(daemon);
  const base = `http://${daemon.address.host}:${daemon.address.port}`;
  if (isUp) {
    const nonce = daemon.server.issueBootstrapNonce();
    const uiUrl = uiDist !== undefined ? `${base}/?bootstrap=${nonce}` : undefined;
    process.stdout.write(
      `${JSON.stringify(
        {
          url: base,
          uiUrl,
          port: daemon.address.port,
          token: daemon.address.token,
          lockFile: daemon.lockFile,
          agentDir: resolve(agentDir ?? process.env.CALCITE_AGENT_DIR ?? resolve(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".calcite", "agent")),
          bootstrapNonce: nonce,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    process.stdout.write(
      `${JSON.stringify(
        {
          url: base,
          port: daemon.address.port,
          token: daemon.address.token,
          lockFile: daemon.lockFile,
        },
        null,
        2,
      )}\n`,
    );
  }
  return daemon;
}

void main().catch((err) => {
  process.stderr.write(`calcite daemon 启动失败：${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
