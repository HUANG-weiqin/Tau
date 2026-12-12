import { spawn } from "node:child_process";
import type { ChildProcess, ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { bashPath, findShell, jobDir, jobFiles, killClosure, killGroup, killJob, probe, startJob, winPath } from "./jobs.ts";
import type { JobState } from "./jobs.ts";
import { clip, JOBS_MAX, MESSAGE_MAX_BYTES } from "../kernel/derive.ts";
import { LOST_TEXT } from "../kernel/notice.ts";
import { textContent } from "../kernel/types.ts";
import type { Job, JobReport, ToolResultContent } from "../kernel/types.ts";

const DEFAULT_SECONDS = 60;
const MAX_SECONDS = 600;
// 等的时候进程有排队的信（D104）：最多再等这么久就先返回。
const HURRY_MS = 1000;
const HURRY_NOTE = "有新的信在排队，没等满 timeout 就先返回了。\n";
// 输出过长时只留头尾各这么多字节，中段只计数。两段加上说明行，再加执行器接的“注：”（D109），仍在工具结果上限内：decide 不会再截一次。
const KEEP_BYTES = MESSAGE_MAX_BYTES / 2 - 768;
// bash 退出后，它留下的后台进程（如 `sleep 100 &`）还占着输出管道，close 要等它们结束。所以 exit 后
// 只再读这么久就关管道返回。后台进程继续运行，不归本工具管；它再写输出会遇到管道已关（msys 程序因 SIGPIPE 退出）。
// 只有工具定义的运行（runCommand）走管道；bash 工具的输出写文件。
const DRAIN_MS = 200;
// 工具定义的运行用的包装脚本：先把 bash 的 msys pid（也是它的进程组号）写进临时文件，再执行命令；写不进就不执行。命令经环境变量传入，
// 不拼进脚本，反斜杠原样保留；export -n 让子进程看不到这两个变量。
const WRAPPER = 'echo $$ > "$TAU_PGID" || exit; export -n TAU_PGID TAU_COMMAND; eval "$TAU_COMMAND"';

const fail = (text: string): ToolResultContent => ({ content: textContent(text), isError: true });

const lineEnd = (body: string): string => (body === "" || body.endsWith("\n") ? "" : "\n");

/** 头尾两段之间省略了 `dropped` 字节时的输出：没省略就是头接尾，省略了中段只留一行说明。 */
const elide = (head: Buffer, tail: Buffer, dropped: number): string =>
  dropped === 0 ? Buffer.concat([head, tail]).toString("utf8") : `${head.toString("utf8")}\n…（中间省略 ${dropped} 字节）…\n${tail.toString("utf8")}`;

// stdout 和 stderr 按到达顺序进同一份输出。内存里最多留头尾各 KEEP_BYTES。
function output() {
  let head: Buffer = Buffer.alloc(0);
  let tail: Buffer = Buffer.alloc(0);
  let dropped = 0;
  const push = (chunk: Buffer): void => {
    const room = Math.max(KEEP_BYTES - head.length, 0);
    head = Buffer.concat([head, chunk.subarray(0, room)]);
    tail = Buffer.concat([tail, chunk.subarray(room)]);
    dropped += Math.max(tail.length - KEEP_BYTES, 0);
    tail = tail.subarray(Math.max(tail.length - KEEP_BYTES, 0));
  };
  const raw = (): { text: string; truncated: boolean } => ({ text: Buffer.concat([head, tail]).toString("utf8"), truncated: dropped > 0 });
  const text = (status: string): string => {
    const body = elide(head, tail, dropped);
    return clip(`${body}${lineEnd(body)}[${status}]`);
  };
  return { push, text, raw };
}

// 超时或中止时结束工具定义的命令启动的进程，哪步失败都不管。只靠 taskkill /T 不够：bash fork 出的子进程再 exec
// msys 程序时（如 `sleep 30; true` 里的 sleep），中间的 Windows 进程会退出，父进程链断开；但它们还在 bash 的
// msys 进程组里。所以先杀 bash 和它的全部子孙（killClosure，起点是 bash；它的退出还没报上来，Node 就还攥着它的句柄，进程号此刻一定还是它的），再读 pgid 文件：
// bash 已经没了，读到的不会再变。先读再结束不行：bash 可能在这之间写下 pgid、启动命令，组员就没人找了。
// 然后对进程组成员再做一遍（killGroup）。不用 msys 的 kill -9：信号发给 exec 到一半的进程会卡 5 秒，其间别的组员照常运行。
// 仍会漏掉的进程见 kb-tools 的“结束进程”。bash 工具的任务走 jobs.ts 的 killJob。
async function killAll(exe: string, child: ChildProcess, pgidFile: string): Promise<void> {
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) await killClosure([String(child.pid)], Date.now());
  const pgid = (await readFile(pgidFile, "utf8").catch(() => "")).trim();
  if (!/^\d+$/.test(pgid)) return; // bash 没开始执行命令，也不会再开始了
  await killGroup(exe, pgid);
}

/** 命令的环境：服务的环境，加上进程 ID 和服务实际监听的管道名；去掉 MSYS_NO_PATHCONV。 */
export interface BashContext {
  process: string;
  pipe: string;
  /** 边跑边把输出推出去，只是预览、不进库（D88）。 */
  onData?: (chunk: Buffer) => void;
  /** 催的开关（D104）：已经或者以后被中止，等就最多再等 HURRY_MS 先返回。 */
  hurry?: AbortSignal;
}

/** bash、job_wait、job_stop 要的：任务文件在 `<home>\.tau\extras\shell\<进程 ID>.<createdAt>`，`n` 是这次副作用的编号，`jobs` 是进程记录里现有的任务（D117）。 */
export interface JobContext extends BashContext {
  home: string;
  createdAt: number;
  n: number;
  jobs: readonly Job[];
}

/** 三个任务工具的结果：`job` 是任务的事实，执行器原样交给 decide（D117）。 */
export type JobOutput = ToolResultContent & { job?: JobReport };

// MSYS_NO_PATHCONV 是 tau 脚本为 exec node 设的，会留在服务的环境里（kb-service 坑点）。命令要照常转换路径，所以去掉。
// Windows 的环境变量名不分大小写，所以按大写比较；TAU_PROCESS、TAU_PIPE 也先去掉再加，免得继承来的值留下。
const OWN_VARS = new Set(["MSYS_NO_PATHCONV", "TAU_PROCESS", "TAU_PIPE"]);
const commandEnv = (ctx: BashContext): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !OWN_VARS.has(k.toUpperCase()))),
  TAU_PROCESS: ctx.process,
  TAU_PIPE: ctx.pipe,
});

const NO_SHELL = "需要 Git for Windows：PATH 上找不到 git.exe，也就找不到它的 bin\\bash.exe。bash 和工具定义都运行不了，换什么命令都一样，不要再试；read、write、edit 照常能用。结束这一轮，告诉用户：装好 Git for Windows，再重启 tau 服务";
// 每隔这么久判定一次任务、推一次预览；命令结束的事件来了就立刻判定，不等它。
const POLL_MS = 100;
// 预览每次轮询最多读这么多：写得快的命令不能让一次推送占住事件循环，剩下的留给下一次。
const PUSH_MAX = 1024 * 1024;
// job_stop 等任务死透最多这么久。
const STOP_WAIT_MS = 10_000;
// 启动失败的文字：工作目录没了（被删、改名、拔掉的盘）是它自己的毛病，不是模型写错，说清楚；只在 spawn 失败以后才查。
const noStart = (workdir: string, why: string): string => existsSync(workdir) ? `无法启动 bash（工作目录 ${workdir}）：${why}` : `工作目录 ${bashPath(workdir)} 不存在了（被删了或改了名）。bash 和工具定义都运行不了，换什么命令都一样，不要再试；read、write、edit 带绝对路径照常能用。结束这一轮，告诉用户：恢复这个目录，或者给这个进程换工作目录。用户已经换了（self 的 pending 里有 workdir）时，先调用 handoff 换段，新目录才生效。`;

/** 文件从 `start` 起最多 `len` 字节；读不出是空。 */
function readAt(file: string, start: number, len: number): Buffer {
  const buf = Buffer.alloc(len);
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    return buf.subarray(0, readSync(fd, buf, 0, len, start));
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const sizeOf = (file: string): number => {
  try {
    return statSync(file).size;
  } catch {
    return 0; // 文件没了：当作没有输出
  }
};

/** 输出文件从字节 `from` 起读成文字：头尾各 KEEP_BYTES 放得下就是全部，放不下留头尾。`size` 是文件现在的字节数。 */
function view(log: string, from = 0): { body: string; size: number; cut: boolean } {
  const size = sizeOf(log);
  const len = Math.max(0, size - from);
  if (len <= 2 * KEEP_BYTES) return { body: readAt(log, from, len).toString("utf8"), size, cut: false };
  return { body: elide(readAt(log, from, KEEP_BYTES), readAt(log, size - KEEP_BYTES, KEEP_BYTES), len - 2 * KEEP_BYTES), size, cut: true };
}

/** 输出被截成头尾时跟在后面的一行。`what` 是被截的那一份：整份输出，或者这次新写出的。 */
const cutNote = (what: string, bytes: number, log: string): string => `${what} ${bytes} 字节，只显示了头尾。完整输出在 ${winPath(log)}，用 read 读（可带 offset 和 limit）。\n`;

/** 预览（D88）：从 `from` 起，每次调用把文件新增的部分交给 `onData`。`end` 是最后那次的上限：补到结果读到的位置为止，不多不少。 */
function preview(log: string, from: number, onData?: (chunk: Buffer) => void): (end?: number) => void {
  let offset = from;
  return (end = Infinity) => {
    if (!onData) return;
    for (let sent = 0; sent < PUSH_MAX; ) {
      const chunk = readAt(log, offset, Math.max(0, Math.min(65536, end - offset)));
      if (chunk.length === 0) return;
      offset += chunk.length;
      sent += chunk.length;
      onData(chunk);
    }
  };
}

/** 整个文件的末尾：最多 KEEP_BYTES 字节，从中间切开时丢掉开头半个字符，前面加一行说明。 */
function tailView(log: string): string {
  const size = sizeOf(log);
  if (size <= KEEP_BYTES) return readAt(log, 0, size).toString("utf8");
  const buf = readAt(log, size - KEEP_BYTES, KEEP_BYTES);
  let from = 0;
  while (from < buf.length && (buf[from]! & 0xc0) === 0x80) from++;
  return `…（前面 ${size - KEEP_BYTES} 字节没有显示，完整输出在 ${winPath(log)}）\n${buf.subarray(from).toString("utf8")}`;
}

type Waited =
  | { end: "ended"; state: Exclude<JobState, { state: "running" }> }
  | { end: "timeout" | "hurry" | "abort" }
  | { end: "error"; error: Error };

/**
 * 等任务 n 不再是“在跑”，直到：到时间（`timeout`）、被催（`hurry`：最多再等 HURRY_MS）、被中止（`abort`）、启动器出错（`error`）。
 * 定论只看 `probe`。手里有子进程时它的退出事件只当提醒，立刻判定一次；另有轮询兜底（启动器死了而命令还在跑时，退出事件也会来）。
 * 到时间时先判定一次再下结论：命令正好在这时跑完，算跑完。`tick` 每次轮询调一次（推预览）。
 */
function waitFor(dir: string, n: number, o: { seconds: number; signal: AbortSignal; hurry?: AbortSignal; child?: ChildProcess; tick?: () => void }): Promise<Waited> {
  return new Promise((resolve) => {
    let deadline = Date.now() + o.seconds * 1000;
    let hurried = false;
    let timer: NodeJS.Timeout;
    const end = (w: Waited): void => {
      clearTimeout(timer);
      clearInterval(poll);
      o.signal.removeEventListener("abort", onAbort);
      o.hurry?.removeEventListener("abort", onHurry);
      o.child?.off("exit", check);
      o.child?.off("error", onError);
      resolve(w);
    };
    const check = (): void => {
      const s = probe(dir, n);
      if (s.state !== "running") end({ end: "ended", state: s });
      else o.tick?.();
    };
    const expire = (): void => {
      const s = probe(dir, n);
      end(s.state === "running" ? { end: hurried ? "hurry" : "timeout" } : { end: "ended", state: s });
    };
    const onAbort = (): void => end({ end: "abort" });
    const onError = (error: Error): void => end({ end: "error", error });
    // 催：截止时间取原来的和现在加 HURRY_MS 里早的；原来的不晚于它就不动。
    const onHurry = (): void => {
      if (Date.now() + HURRY_MS >= deadline) return;
      clearTimeout(timer);
      deadline = Date.now() + HURRY_MS;
      hurried = true;
      timer = setTimeout(expire, HURRY_MS);
    };
    timer = setTimeout(expire, o.seconds * 1000);
    const poll = setInterval(check, POLL_MS);
    o.signal.addEventListener("abort", onAbort, { once: true });
    o.child?.once("exit", check);
    o.child?.once("error", onError);
    if (o.hurry?.aborted) onHurry();
    else o.hurry?.addEventListener("abort", onHurry, { once: true });
  });
}

/** `timeout` 不合法时的错误文字；合法返回 undefined。`zero` 说明 0 是什么意思。 */
function timeoutError(t: number | undefined, zero: string): string | undefined {
  if (t === undefined || (Number.isInteger(t) && t >= 0)) return undefined;
  return `timeout 必须是非负整数（秒）：${t}。${zero}；不写是 ${DEFAULT_SECONDS}；最长 ${MAX_SECONDS}。到时间命令也不会被结束。`;
}

const jobList = (jobs: readonly Job[]): string => (jobs.length === 0 ? "现在没有在跑的任务。" : `在跑的任务：${jobs.map((j) => j.n).join("、")}。`);
const noJob = (n: number, jobs: readonly Job[]): ToolResultContent => fail(`没有任务 ${n}。${jobList(jobs)}`);
const hasFiles = (dir: string, n: number): boolean => Object.values(jobFiles(dir, n)).some(existsSync);
const exitedText = (n: number, code: number, how: string): string => `[任务 ${n} ${how}，退出码 ${code}]`;

/**
 * bash 工具（D117）：命令一出生就是任务，写在 `<n>.log`、`<n>.lock`、`<n>.id`、`<n>.exit` 四个文件里（jobs.ts）。
 * 先等 `timeout` 秒：这么久里跑完了，结果就是输出和退出码；没跑完就放手，命令不被结束，任务记进进程记录，结束时通知。
 * 标准输出和标准错误从一开始就接到同一个文件，不走管道。任务文件跑完也不删，留给 7 天清理。
 */
export async function bash(args: { command: string; timeout?: number }, workdir: string, signal: AbortSignal, ctx: JobContext): Promise<JobOutput> {
  const bad = timeoutError(args.timeout, "不想等就写 0（先放手，结束时会通知你）");
  if (bad) return fail(bad);
  const seconds = Math.min(args.timeout ?? DEFAULT_SECONDS, MAX_SECONDS); // 超过 2^31 毫秒的定时器，Node 会改成 1 毫秒
  if (signal.aborted) return fail("已中止，命令没有运行");
  const exe = findShell();
  if (exe === null) return fail(NO_SHELL);
  if (ctx.jobs.length >= JOBS_MAX) return fail(`已经有 ${JOBS_MAX} 个任务在运行，这是上限。先用 job_wait 等其中一个结束，或者用 job_stop 结束不再需要的。${jobList(ctx.jobs)}`);
  const dir = jobDir(ctx.home, ctx.process, ctx.createdAt);
  const { n } = ctx;
  const { log } = jobFiles(dir, n);
  let child: ChildProcess;
  try {
    // 输出写进文件，不是终端，Python 会攒到退出才写；这个变量让它每次都写。别的程序没有通用的办法。
    child = startJob(dir, n, args.command, { shell: exe, cwd: workdir, env: { ...commandEnv(ctx), PYTHONUNBUFFERED: "1" } });
  } catch (e) {
    // startJob 自己的错误是普通 Error，说得已经够清楚；spawn 的错误（含命令里有 NUL）带 code。
    const code = (e as NodeJS.ErrnoException).code;
    return fail(typeof code === "string" ? noStart(workdir, (e as Error).message) : (e as Error).message);
  }
  const t0 = Date.now();
  const push = preview(log, 0, ctx.onData);
  const w = await waitFor(dir, n, { seconds, signal, ...(ctx.hurry ? { hurry: ctx.hurry } : {}), child, tick: push });
  if (w.end === "error") return fail(noStart(workdir, w.error.message));
  if (w.end === "abort") {
    await killJob(dir, n);
    const { body, size } = view(log);
    push(size);
    return fail(clip(`${body}${lineEnd(body)}[已中止，结束了命令启动的进程]`));
  }
  const { body, size, cut } = view(log);
  push(size); // 轮询以后写的那几行，补到结果读到的位置
  const note = cut ? cutNote("输出共", size, log) : "";
  if (w.end === "ended") {
    const job = { n, state: "ended" as const };
    if (w.state.state === "exited") return { content: textContent(clip(`${body}${lineEnd(body)}${note}[退出码 ${w.state.code}]`)), isError: w.state.code !== 0, job };
    return { ...fail(clip(`${body}${lineEnd(body)}${note}[命令${LOST_TEXT}]`)), job };
  }
  const text = `${body}${lineEnd(body)}${w.end === "hurry" ? HURRY_NOTE : ""}[任务 ${n} 还在运行] 已经等了 ${Math.round((Date.now() - t0) / 1000)} 秒。\n输出文件：${winPath(log)}\n结束时会通知你。要现在等它：job_wait，job 填 ${n}。要结束它：job_stop。`;
  return { content: textContent(clip(text)), isError: false, job: { n, state: "running", seen: size } };
}

/**
 * job_wait 工具（D117）：接着等一个任务，规则和 bash 的 `timeout` 一样（0 是只看一眼）。结果是 `seen` 之后新写出的输出，加退出码或“还在运行”。
 * 编号不在进程记录里时从磁盘回答：它早就结束、通知已经发过，或者根本没有。
 */
export async function jobWait(args: { job: number; timeout?: number }, signal: AbortSignal, ctx: JobContext): Promise<JobOutput> {
  const bad = timeoutError(args.timeout, "只看一眼就写 0");
  if (bad) return fail(bad);
  const seconds = Math.min(args.timeout ?? DEFAULT_SECONDS, MAX_SECONDS);
  if (signal.aborted) return fail("已中止，没有等");
  const dir = jobDir(ctx.home, ctx.process, ctx.createdAt);
  const n = args.job;
  const job = ctx.jobs.find((j) => j.n === n);
  if (job === undefined) return fromDisk(dir, n, ctx.jobs);
  const { log } = jobFiles(dir, n);
  const t0 = Date.now();
  const push = preview(log, job.seen, ctx.onData);
  const first = probe(dir, n);
  const w: Waited = first.state === "running" ? await waitFor(dir, n, { seconds, signal, ...(ctx.hurry ? { hurry: ctx.hurry } : {}), tick: push }) : { end: "ended", state: first };
  if (w.end === "abort" || w.end === "error") return fail("已中止，没有再等这个任务；它照常运行");
  const { body, size, cut } = view(log, job.seen);
  push(size);
  const note = cut ? cutNote("这次新写出的输出共", size - job.seen, log) : "";
  const head = `${body}${lineEnd(body)}${note}`;
  if (w.end !== "ended") return { content: textContent(clip(`${head}${w.end === "hurry" ? HURRY_NOTE : ""}[任务 ${n} 还在运行] 这次等了 ${Math.round((Date.now() - t0) / 1000)} 秒。结束时会通知你。`)), isError: false, job: { n, state: "running", seen: size } };
  const ended = (text: string, isError: boolean): JobOutput => ({ content: textContent(clip(`${head}${text}`)), isError, job: { n, state: "ended" } });
  if (w.state.state === "exited") return ended(exitedText(n, w.state.code, "已结束"), w.state.code !== 0);
  return job.stopping === true ? ended(`[任务 ${n} 已被结束]`, false) : ended(`[任务 ${n} ${LOST_TEXT}]`, true);
}

/**
 * 一个已经结束的任务的结果：输出（记录里有它就是 `seen` 之后新写出的，没有就是文件的末尾）加一句结论，带 `job: ended`。
 * 带 ended 是必须的：任务可能在模型调用期间结束、通知已经排进本轮；结果带上它，decide 才会把那条通知拿掉，免得同一个结果写两遍。
 * `killed`：是这次调用杀死的（没留下退出码就写“已被结束”）。
 */
function endedOutput(dir: string, n: number, job: Job | undefined, s: Exclude<JobState, { state: "running" }>, killed: boolean): JobOutput {
  const { log } = jobFiles(dir, n);
  let head: string;
  if (job === undefined) {
    const tail = tailView(log);
    head = `${tail}${lineEnd(tail)}`;
  } else {
    const { body, cut, size } = view(log, job.seen);
    head = `${body}${lineEnd(body)}${cut ? cutNote("这次新写出的输出共", size - job.seen, log) : ""}`;
  }
  const status = s.state === "exited" ? exitedText(n, s.code, "已结束") : killed ? `[任务 ${n} 已被结束]` : `[任务 ${n} ${LOST_TEXT}]`;
  return { content: textContent(clip(`${head}${status}`)), isError: s.state === "exited" ? s.code !== 0 : !killed, job: { n, state: "ended" } };
}

/** 进程记录里没有的编号：磁盘上有它的文件就回答它的结论和输出的末尾，没有就是没有这个任务。已经结束的带 `job: ended`；还在跑的不带。 */
function fromDisk(dir: string, n: number, jobs: readonly Job[]): JobOutput {
  if (!hasFiles(dir, n)) return noJob(n, jobs);
  const s = probe(dir, n);
  if (s.state !== "running") return endedOutput(dir, n, undefined, s, false);
  const tail = tailView(jobFiles(dir, n).log);
  return { content: textContent(clip(`${tail}${lineEnd(tail)}[任务 ${n} 还在运行]`)), isError: false };
}

/**
 * job_stop 工具（D117）：先判定。已经结束的不杀，按判定回答；在跑的结束掉，等它死透（最多 STOP_WAIT_MS）。
 * 结束了都带 `job: ended`；等不到它死，回错误，不带 `job`，任务留着。
 */
export async function jobStop(args: { job: number }, signal: AbortSignal, ctx: JobContext): Promise<JobOutput> {
  const dir = jobDir(ctx.home, ctx.process, ctx.createdAt);
  const n = args.job;
  const job = ctx.jobs.find((j) => j.n === n);
  if (job === undefined && !hasFiles(dir, n)) return noJob(n, ctx.jobs);
  let s = probe(dir, n);
  if (s.state !== "running") return endedOutput(dir, n, job, s, false);
  if (signal.aborted) return fail("已中止，没有结束这个任务");
  await killJob(dir, n);
  for (const t0 = Date.now(); (s = probe(dir, n)).state === "running" && !signal.aborted && Date.now() - t0 < STOP_WAIT_MS; ) await sleep(50);
  if (s.state === "running") return fail(signal.aborted ? `已中止，任务 ${n} 有没有结束不确定` : `没能结束任务 ${n}：等了 ${STOP_WAIT_MS / 1000} 秒它还在运行。过一会儿再试 job_stop；它结束时会通知你。`);
  return endedOutput(dir, n, job, s, true);
}

/** 一次命令的运行：`stdin` 有值时从标准输入给，写完就关；`split` 时另外单独收标准输出。 */
export interface CommandSpec {
  command: string;
  /** 已经查过：正数，不超过 600。 */
  seconds: number;
  stdin?: string;
  split?: boolean;
}

/** `result` 和 bash 工具的一样（合并的输出加状态行）。`stdout` 只在 `split` 且命令运行过时有：标准输出的原文，和它是否被截断。 */
export interface CommandRun {
  result: ToolResultContent;
  stdout?: { text: string; truncated: boolean };
}

/** 工具定义的运行（设计稿 5.5）：超时就结束进程树、中止、输出上限、环境变量。输出走管道，不写文件、不转后台；bash 工具是上面的 `bash`，只共享 `findShell`、`killAll`、`commandEnv`。 */
export async function runCommand(spec: CommandSpec, workdir: string, signal: AbortSignal, ctx: BashContext): Promise<CommandRun> {
  const { seconds } = spec;
  if (signal.aborted) return { result: fail("已中止，命令没有运行") };
  const exe = findShell();
  if (exe === null) return { result: fail(NO_SHELL) };
  const out = output();
  const stdoutOnly = output();
  const pgidFile = path.join(os.tmpdir(), `tau-bash-${randomUUID()}.pgid`);
  return new Promise((resolve) => {
    const env = { ...commandEnv(ctx), TAU_PGID: pgidFile, TAU_COMMAND: spec.command };
    const stdio: ["ignore" | "pipe", "pipe", "pipe"] = [spec.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"];
    const child = spawn(exe, ["-c", WRAPPER], { cwd: workdir, env, stdio, windowsHide: true }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
    // 命令不读标准输入就退出时，写入会报 EPIPE。没有错误监听器，Node 会把它当未捕获异常，服务就退出了。
    child.stdin?.on("error", () => {});
    if (spec.stdin !== undefined) child.stdin?.end(spec.stdin);
    let code: number | null = null;
    // 正在结束进程时，它完成后给出结束的原因。
    let killing: Promise<string> | undefined;
    const kill = (why: string): void => void (killing ??= killAll(exe, child, pgidFile).then(() => why));
    const onAbort = (): void => kill("已中止，结束了命令启动的进程");
    const timer = setTimeout(() => kill(`超时：${seconds} 秒后结束了命令启动的进程。同样的调用多半还会超时：缩小范围再试，或者告诉用户调大这个工具定义的 timeout`), seconds * 1000);
    signal.addEventListener("abort", onAbort, { once: true });
    const stopWatching = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    // 会被调用多次（error、close、排空计时器）；只认第一次的结果，当场记下（各次的 rm 谁先完不一定），其余步骤重复执行无害。
    let first: ToolResultContent | undefined;
    const finish = (r: ToolResultContent): void => {
      const result = (first ??= r);
      stopWatching();
      child.stdin?.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      void rm(pgidFile, { force: true }).catch(() => {}).then(() => resolve({ result, ...(spec.split ? { stdout: stdoutOnly.raw() } : {}) }));
    };
    const end = async (): Promise<void> => {
      const why = await killing;
      finish(why !== undefined ? fail(out.text(why)) : { content: textContent(out.text(`退出码 ${code ?? -1}`)), isError: code !== 0 });
    };
    child.stdout.on("data", (chunk: Buffer) => {
      out.push(chunk);
      if (spec.split) stdoutOnly.push(chunk);
      ctx.onData?.(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out.push(chunk);
      ctx.onData?.(chunk);
    });
    child.on("error", (e) => finish(fail(noStart(workdir, e.message))));
    child.on("exit", (c) => {
      code = c;
      stopWatching();
      setTimeout(end, DRAIN_MS).unref();
    });
    child.on("close", end);
  });
}
