// 每个 tau 进程按需起一个宿主。这里不跑模型的脚本：子进程卡在死循环里，仍能收断线和超时。
import { fork } from "node:child_process";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { join } from "node:path";
import koffi from "koffi";
import { talk } from "./client.ts";
import { tauEnv } from "./common.ts";
import type { Reply } from "./browser.ts";

// 只有宿主持有这个不可继承的句柄。宿主自己加入后，子孙自动入组。
// 宿主就算被硬杀，Windows 也会关掉整个组，不靠 PID 找已经断了父子关系的进程。
function ownTree(): boolean {
  const k = koffi.load("kernel32.dll");
  const job = k.func("void *CreateJobObjectW(void *, void *)")(null, null);
  const self = k.func("void *GetCurrentProcess()")();
  // 64 位 Windows：JOBOBJECT_EXTENDED_LIMIT_INFORMATION，BasicLimitInformation.LimitFlags。
  const info = Buffer.alloc(144);
  info.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  return !!job && !!k.func("int SetInformationJobObject(void *, int, void *, uint32_t)")(job, 9, info, info.length)
    && !!k.func("int AssignProcessToJobObject(void *, void *)")(job, self);
}

const limit = (name: string, ms: number) => Math.min(ms, Number(process.env[name]) > 0 ? Number(process.env[name]) : ms);
const idleMs = limit("TAU_BROWSER_IDLE_MS", 30 * 60_000);
const callMs = limit("TAU_BROWSER_CALL_MS", 60_000);
const { pipe, proc } = tauEnv();
const ready = Promise.withResolvers<void>();
const queue: { socket: Socket; request: object }[] = [];
let active: Socket | undefined;
let worker: ReturnType<typeof fork>;
let alarm: NodeJS.Timeout;
let idle: NodeJS.Timeout;

function shutdown() {
  server.close();
  // 活动中不能等脚本自己收尾。空闲时则先让 Playwright 删掉临时目录。
  if (active || !worker?.connected) process.exit(1);
  worker.send("close");
  setTimeout(() => process.exit(1), 3000);
}

function next() {
  if (active) return;
  const item = queue.shift();
  if (!item) return;
  if (item.socket.destroyed || item.socket.readableEnded) return next();
  clearTimeout(idle);
  active = item.socket;
  alarm = setTimeout(() => {
    worker.kill();
    active?.end(JSON.stringify({ error: true, text: "浏览器操作超时，已中断本进程的浏览器，标签页失效。操作结果未知，不要直接重做。" }) + "\n");
  }, callMs);
  worker.send(item.request);
}

const server = createServer((socket) => {
  socket.on("error", () => socket.destroy());
  socket.on("close", () => { if (active === socket) process.exit(1); });
  socket.setEncoding("utf8");
  let input = "";
  socket.on("data", function read(chunk: string) {
    input += chunk;
    if (!input.includes("\n")) return;
    socket.off("data", read);
    socket.resume(); // 等待期间继续读，才能及时收到客户端断线
    let request: object;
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
  if (!ownTree()) {
    server.removeAllListeners("connection");
    server.on("connection", (s: Socket) => s.end(JSON.stringify({ error: true, text: "无法在 Windows 创建浏览器作业对象，未打开网页。" }) + "\n"));
    setTimeout(() => process.exit(1), 3000);
    return;
  }
  worker = fork(join(import.meta.dirname, "browser_session.ts"), [], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  worker.on("exit", () => process.exit());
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
    if (r.type === "update") ready.resolve();
    return r.type === "removed" || r.type === "error";
  }).then(shutdown, shutdown);
});
