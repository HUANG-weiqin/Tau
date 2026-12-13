// 每个 tau 进程按需起一个宿主。这里不跑模型的脚本：子进程卡在死循环里，仍能收断线和超时。
import { fork } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import koffi from "koffi";
import { talk } from "./client.ts";
import { tauEnv } from "./common.ts";
import type { Reply } from "./browser.ts";

// 只有宿主持有作业句柄。刚 fork 时子进程还在等第一条指令，Node 也还持有它的进程句柄。
// 把它放进作业以后才让它起 Edge。宿主即使被硬杀，Windows 也会关掉整个组。
function ownTree(pid: number): () => void {
  const k = koffi.load("kernel32.dll");
  const close = k.func("int CloseHandle(void *)");
  const child = k.func("void *OpenProcess(uint32_t, int, uint32_t)")(0x101, 0, pid); // SET_QUOTA | TERMINATE
  const job = k.func("void *CreateJobObjectW(void *, void *)")(null, null);
  // 64 位 Windows：JOBOBJECT_EXTENDED_LIMIT_INFORMATION，BasicLimitInformation.LimitFlags。
  const info = Buffer.alloc(144);
  info.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  try {
    if (!child || !job || !k.func("int SetInformationJobObject(void *, int, void *, uint32_t)")(job, 9, info, info.length)
      || !k.func("int AssignProcessToJobObject(void *, void *)")(job, child)) throw new Error("无法创建浏览器作业对象");
    return () => close(job);
  } finally {
    if (child) close(child);
  }
}

const limit = (name: string, ms: number) => Math.min(ms, Number(process.env[name]) > 0 ? Number(process.env[name]) : ms);
const idleMs = limit("TAU_BROWSER_IDLE_MS", 30 * 60_000);
const callMs = limit("TAU_BROWSER_CALL_MS", 60_000);
const { pipe, proc } = tauEnv();
const ready = Promise.withResolvers<void>();
type Request = { effect: number };
const queue: { socket: Socket; request: Request }[] = [];
let expected: number | undefined;
let active: Socket | undefined;
let worker: ReturnType<typeof fork>;
let alarm: NodeJS.Timeout;
let idle: NodeJS.Timeout;
let finish: () => never;

function shutdown() {
  if (!server.listening) return;
  server.close();
  // 活动中不能等脚本自己收尾。空闲时则先让 Playwright 正常关浏览器。
  if (active || !worker.connected) finish();
  worker.send("close");
  setTimeout(finish, 3000);
}

function next() {
  if (active || !server.listening) return;
  const item = queue.shift();
  if (!item) return;
  if (item.socket.destroyed || item.socket.readableEnded) return next();
  if (item.request.effect !== expected) {
    item.socket.end(JSON.stringify({ error: true, text: "进程已不在等这次调用，未执行浏览器操作。" }) + "\n");
    return next();
  }
  clearTimeout(idle);
  active = item.socket;
  alarm = setTimeout(() => {
    active?.end(JSON.stringify({ error: true, text: "浏览器操作超时，已中断本进程的浏览器，标签页失效。操作结果未知，不要直接重做。" }) + "\n");
    shutdown();
  }, callMs);
  worker.send(item.request);
}

const server = createServer((socket) => {
  socket.on("error", () => socket.destroy());
  socket.on("close", () => { if (active === socket) shutdown(); });
  socket.setEncoding("utf8");
  let input = "";
  socket.on("data", function read(chunk: string) {
    input += chunk;
    if (!input.includes("\n")) return;
    socket.off("data", read);
    socket.resume(); // 等待期间继续读，才能及时收到客户端断线
    let request: Request;
    try { request = JSON.parse(input); } catch { socket.destroy(); return; }
    void ready.promise.then(() => {
      queue.push({ socket, request });
      next();
    });
  });
});

// 管道监听成功才算抢到。并发拉起时只有赢家启动子进程、订阅 tau。
server.on("error", () => process.exit(1));
server.listen(process.argv[2]!, () => {
  const scratch = mkdtempSync(join(tmpdir(), "tau-edge-"));
  worker = fork(join(import.meta.dirname, "browser_session.ts"), [], {
    stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
    env: { ...process.env, TEMP: scratch, TMP: scratch },
  });
  let closeTree: () => void;
  try {
    closeTree = ownTree(worker.pid!);
  } catch {
    worker.kill();
    rmSync(scratch, { recursive: true, force: true });
    server.removeAllListeners("connection");
    server.on("connection", (s: Socket) => s.end(JSON.stringify({ error: true, text: "无法在 Windows 创建浏览器作业对象，未打开网页。" }) + "\n"));
    setTimeout(() => process.exit(1), 3000);
    return;
  }
  finish = () => {
    closeTree();
    // 被停止时 Playwright 没有机会清理临时资料。只删自己这一份，等 Edge 放开文件。
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); } catch { /* 文件仍被占用 */ }
    process.exit();
  };
  worker.on("exit", finish);
  worker.on("error", finish);
  worker.on("message", ({ reply, empty }: { reply: Reply; empty: boolean }) => {
    clearTimeout(alarm);
    const socket = active!;
    active = undefined;
    socket.end(JSON.stringify(reply) + "\n");
    idle = setTimeout(shutdown, empty ? 500 : idleMs);
    next();
  });
  idle = setTimeout(shutdown, 15_000); // 调用方可能在拉起之后、连上之前被停
  void talk(pipe, { op: "watch", process: proc }, (r) => {
    if (r.type === "update") {
      // 真正的停止先改变阶段，结束短命令的进程树可能要再等几秒。不能在这几秒里继续点。
      const phase = r.self.phase;
      const n = phase.tag === "awaitingTool" ? phase.n : undefined;
      if (active && n !== expected) shutdown();
      expected = n;
      ready.resolve();
    }
    return r.type === "removed" || r.type === "error";
  }).then(shutdown, shutdown);
});
