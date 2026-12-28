import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Server } from "node:net";
import { canonicalJson, sha256Hex, type Governance as G } from "@calcite/contract";

const maxBytes = 16 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

function directory(workspace: string, domain: G.Domain): string {
  if (!domain.rootGraphId?.trim() || !domain.branchId?.trim()) throw new Error("管理日志缺少根图或分支");
  let path = realpathSync(workspace);
  for (const segment of [".calcite", "governance", "v1", sha256Hex(JSON.stringify([domain.rootGraphId,domain.branchId]))]) {
    path = join(path, segment);
    mkdirSync(path, { recursive: true });
    if (realpathSync(path) !== path) throw new Error("管理日志路径存在重定向，请检查工作区目录");
  }
  return path;
}

// A kernel-owned local listener releases the writer lease even after a hard process exit.
async function acquire(path: string): Promise<Server> {
  const server = createServer(socket => socket.destroy());
  const key = sha256Hex(process.platform === "win32" ? path.toLowerCase() : path);
  const address = process.platform === "win32" ? "\\\\.\\pipe\\calcite-" + key
    : process.platform === "linux" ? "\0calcite-" + key : join(path, "writer.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, () => {
      server.off("error", reject);
      resolve();
    });
  }).catch(err => { throw new Error("无法取得管理日志写入权，请检查是否有其他工作区实例正在运行", { cause: err }); });
  return server;
}

function verify(path: string, replay: (value: unknown) => void) {
  const bytes = readFileSync(path);
  let offset = 0, seq = 0, prev = "";
  while (offset < bytes.length) {
    const end = bytes.indexOf(10, offset);
    try {
      if (end < 0 || end - offset > maxBytes) throw new Error("记录不完整或超长");
      const raw = decoder.decode(bytes.subarray(offset, end));
      const frame = JSON.parse(raw);
      if (frame.seq !== seq + 1 || frame.prev !== prev || frame.v !== 1 || typeof frame.body !== "string" ||
          frame.length !== Buffer.byteLength(frame.body) || raw !== encode(frame.seq, prev, frame.body)) {
        throw new Error("序号、长度或完整性校验失败");
      }
      replay(JSON.parse(frame.body));
      prev = frame.digest;
      seq++;
      offset = end + 1;
    } catch (cause) {
      throw new Error("管理日志第 " + (seq + 1) + " 条（字节 " + offset + "）无法恢复，已停止派发，请核对备份", { cause });
    }
  }
  return { seq, prev };
}

function encode(seq: number, prev: string, body: string): string {
  const record = { v: 1, seq, prev, length: Buffer.byteLength(body), body };
  return JSON.stringify({ ...record, digest: sha256Hex(JSON.stringify(record)) });
}

export async function openJournal(workspace: string, domain: G.Domain, replay: (value: unknown) => void) {
  const dir = directory(workspace, domain);
  const lock = await acquire(dir);
  const path = join(dir, "commits.jsonl");
  let fd: number | undefined;
  let blocked = false;
  function close() {
    const old = fd;
    fd = undefined;
    try {
      if (old !== undefined) closeSync(old);
    } finally {
      if (lock.listening) lock.close();
    }
  }
  try {
    fd = openSync(path, "a+", 0o600);
    if (realpathSync(path) !== path) throw new Error("日志文件不能使用符号链接");
    let { seq, prev } = verify(path, replay);
    return {
      path, close,
      get sequence() { return seq; },
      append(value: unknown) {
        if (fd === undefined || blocked) throw new Error("管理日志已关闭或待核对，请重新打开工作区");
        const raw = encode(seq + 1, prev, canonicalJson(value));
        const data = Buffer.from(raw + "\n");
        if (data.length - 1 > maxBytes) throw new Error("单条管理记录过大，请改用产物引用");
        try {
          let written = 0;
          while (written < data.length) {
            const n = writeSync(fd, data, written, data.length - written);
            if (!n) throw new Error("管理日志写入未推进");
            written += n;
          }
          fsyncSync(fd);
          prev = JSON.parse(raw).digest;
          return ++seq;
        } catch (cause) {
          blocked = true;
          throw new Error("管理记录写入结果不确定，请重新加载并核对回执", { cause });
        }
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
