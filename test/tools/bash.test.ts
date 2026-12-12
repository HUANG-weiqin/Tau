import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { clip, JOBS_MAX, MESSAGE_MAX_BYTES, utf8Bytes } from "../../src/kernel/derive.ts";
import type { Job } from "../../src/kernel/types.ts";
import { bash, jobStop, jobWait } from "../../src/tools/bash.ts";
import type { JobContext } from "../../src/tools/bash.ts";
import { jobDir, jobFiles, killJob, probe } from "../../src/tools/jobs.ts";
import type { JobState } from "../../src/tools/jobs.ts";
import { plain } from "../plain.ts";

// bash、job_wait、job_stop 建在 jobs.ts 上（D117）。任务文件写在临时 home 里，不碰真的 ~/.tau。
// 收尾：按磁盘上的任务结束所有起过的命令；用到的长命令带随机标记，按命令行再扫一遍。
const CTX = { process: "p-test", pipe: String.raw`\\.\pipe\tau-bash-ctx-` + process.pid };
const CREATED = 1_700_000_000_000;
const KEEP = MESSAGE_MAX_BYTES / 2 - 768; // bash.ts 的 KEEP_BYTES：两段加说明行加执行器接的“注：”不超过 MESSAGE_MAX_BYTES
let dir = "";
let tmp = "";
let home = "";
let shellDir = "";
const started: { dir: string; n: number }[] = [];
const marks: string[] = [];
const newMark = (): string => {
  const m = `300.${Math.floor(1e8 + Math.random() * 9e8)}`;
  marks.push(m);
  return m;
};

// 结束孙进程的测试用的孙进程是 node 探针：连上这个命名管道，报上名字，然后一直运行，直到被结束或连接被关掉。
// 连上就是启动了；连接断开就是探针进程没了。两件事都是操作系统给的事件，不靠等几秒再看文件。
const PIPE = String.raw`\\.\pipe\tau-bash-test-` + process.pid;
const PROBE = `const s = require("net").connect(${JSON.stringify(PIPE)}, () => s.write(process.argv[2]));
s.on("close", () => process.exit());
s.on("error", () => {});
`;
const server = net.createServer((socket) => {
  socket.on("error", () => {});
  socket.once("data", (name) => {
    const p = probe_(String(name));
    p.socket = socket;
    p.start.resolve();
    socket.on("close", () => p.gone.resolve());
  });
});
type Probe = { socket?: net.Socket; start: PromiseWithResolvers<void>; gone: PromiseWithResolvers<void> };
const probes = new Map<string, Probe>();
function probe_(name: string): Probe {
  let p = probes.get(name);
  if (p === undefined) probes.set(name, (p = { start: Promise.withResolvers(), gone: Promise.withResolvers() }));
  return p;
}

before(async () => {
  // 从外面继承来的 TAU_ 变量会让环境断言不确定。
  for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith("TAU_")) delete process.env[k];
  home = await mkdtemp(path.join(os.tmpdir(), "tau-bash-home-"));
  process.env.USERPROFILE = process.env.HOME = home;
  shellDir = jobDir(home, CTX.process, CREATED);
  dir = await mkdtemp(path.join(os.tmpdir(), "tau-bash-"));
  // 别的测试文件在别的进程里同时运行 bash，也在系统临时目录里建删文件。工具定义的运行用自己的临时目录。
  tmp = await mkdtemp(path.join(os.tmpdir(), "tau-bash-tmp-"));
  process.env.TEMP = process.env.TMP = tmp;
  await writeFile(path.join(dir, "probe.cjs"), PROBE);
  await new Promise<void>((listening) => server.listen(PIPE, listening));
});

function pidsOf(mark: string): number[] {
  const script = `Get-CimInstance Win32_Process -Filter "CommandLine like '%${mark}%'" | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object { $_.ProcessId }`;
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true });
  return out.split(/\s+/).filter((s) => /^\d+$/.test(s)).map(Number);
}

after(async () => {
  // 测试失败时可能留下没被结束的命令和探针：按任务结束，再按随机标记扫，最后关掉探针的连接让它们自己退出。
  for (const j of started) await killJob(j.dir, j.n).catch(() => {});
  for (const m of marks) {
    const pids = pidsOf(m);
    if (pids.length > 0) spawn("taskkill", ["/F", "/T", ...pids.flatMap((p) => ["/PID", String(p)])], { windowsHide: true, stdio: "ignore" });
  }
  for (const p of probes.values()) p.socket?.destroy();
  server.close();
  await sleep(500);
  // fork 或 exec 到一半被结束的 msys 进程可能还占着工作目录约 5 秒（kb-tools 坑点）。重试共等约 12 秒。
  await rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  await rm(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  await rm(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
});

let seq = 100;
/** 一次工具调用的环境：编号不重复，现有的任务由测试给。 */
function ctxOf(over: Partial<JobContext> = {}): JobContext {
  return { ...CTX, home, createdAt: CREATED, n: ++seq, jobs: [], ...over };
}
async function go(command: string, timeout?: number, signal: AbortSignal = new AbortController().signal, over: Partial<JobContext> = {}) {
  const ctx = ctxOf(over);
  started.push({ dir: jobDir(ctx.home, ctx.process, ctx.createdAt), n: ctx.n });
  const r = await bash({ command, timeout }, dir, signal, ctx);
  return { ...plain(r), job: r.job, ctx };
}
/** 只要文字和是否出错的调用。 */
const run = async (command: string, timeout?: number, signal?: AbortSignal) => {
  const { text, isError } = await go(command, timeout, signal);
  return { text, isError };
};
type Went_ = Awaited<ReturnType<typeof go>>;
/** bash 放手以后进程记录里的那条任务。 */
const recOf = (g: Went_, over: Partial<Job> = {}): Job => {
  assert.equal(g.job?.state, "running", g.text);
  return { n: g.ctx.n, command: "x", startedAt: Date.now(), seen: (g.job as { seen: number }).seen, ...over };
};
const filesOf = (n: number) => jobFiles(shellDir, n);
const logOf = (g: Went_): string => filesOf(g.ctx.n).log;
const waitOn = async (g: Went_, timeout?: number, signal: AbortSignal = new AbortController().signal, over: Partial<JobContext> = {}, rec: Partial<Job> = {}) => {
  const r = await jobWait({ job: g.ctx.n, timeout }, signal, ctxOf({ jobs: [recOf(g, rec)], ...over }));
  return { ...plain(r), job: r.job };
};
async function until<T>(what: string, fn: () => T | false | undefined | null, ms = 60_000): Promise<T> {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) {
    const v = fn();
    if (v) return v;
  }
  assert.fail(`等不到：${what}`);
}
const untilState = (g: Went_, state: JobState["state"]) => until(`任务 ${g.ctx.n} 变成 ${state}`, () => {
  const s = probe(shellDir, g.ctx.n);
  return s.state === state && s;
});

const exists = (name: string): boolean => existsSync(path.join(dir, name));
const pgidFiles = (): string[] => readdirSync(os.tmpdir()).filter((f) => /^tau-bash-.*\.pgid$/.test(f));

// bash 自己在等，探针又从不自己退出，所以超时或中止一定先到。
// 原生版：探针在 Windows 父进程链上。msys 版：sh 是 fork 后 exec 的 msys 程序，不在链上，探针是 sh 的子进程，
// 只有按进程组才找得到。
const nativeGrandchild = (name: string): string => `node probe.cjs ${name} & sleep 30`;
const msysGrandchild = (name: string): string => `sh -c 'node probe.cjs ${name}; true'; true`;

// 被结束的探针几毫秒内断开。没被结束的一直连着，这里等不到，测试按 describe 的 timeout 失败。
// 结束得慢（msys 的 ps 偶尔卡约 5 秒）不算错。
async function assertKilled(name: string): Promise<void> {
  assert.ok(probe_(name).socket, "孙进程应该已经启动过");
  await probe_(name).gone.promise;
}

// 探针连上才中止。这时 bash 已经启动完，在等它。不能按时间中止：bash 偶尔要卡约 5 秒才启动，
// 中止会正好落在它创建进程的时候，那一刻创建的进程可能结束不了（kb-tools 的“结束进程”）。
function abortOnStart(name: string): AbortSignal {
  const ac = new AbortController();
  void probe_(name).start.promise.then(() => ac.abort());
  return ac.signal;
}

describe("bash：跑完的命令", () => {
  test("echo 成功，退出码 0；四个任务文件都在，输出文件就是结果里的输出", async () => {
    const g = await go("echo hello");
    assert.deepEqual({ text: g.text, isError: g.isError, job: g.job }, { text: "hello\n[退出码 0]", isError: false, job: { n: g.ctx.n, state: "ended" } });
    const f = filesOf(g.ctx.n);
    assert.equal(readFileSync(f.log, "utf8"), "hello\n");
    assert.equal(readFileSync(f.exit, "utf8"), "0\n");
    assert.ok(existsSync(f.id) && existsSync(f.lock), "跑完也不删，留给 7 天清理");
    assert.deepEqual(pgidFiles(), [], "不再有 pgid 临时文件");
  });

  test("很快跑完：不等轮询的间隔", async () => {
    // 取几次里最快的，免得 msys 偶尔卡约 5 秒的启动算进去；上限很宽，只拦“每次都多等一整个轮询间隔再加一大截”。
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = Date.now();
      assert.equal((await go("true")).text, "[退出码 0]");
      times.push(Date.now() - t0);
    }
    assert.ok(Math.min(...times) < 1500, `用了 ${times.join("、")} 毫秒`);
  });

  test("命令里的 exit N 也走完收尾：退出码照旧", async () => {
    assert.deepEqual(await run("echo bye; exit 7"), { text: "bye\n[退出码 7]", isError: true });
  });

  // 超过 2^31 毫秒的定时器，Node 会改成 1 毫秒：不封顶的话，命令 sleep 3 一毫秒就放手了。
  test("超过 600 的 timeout 被压到上限：等到命令跑完，不会立刻放手", async () => {
    assert.deepEqual(await run("sleep 3; echo ok", 3_000_000), { text: "ok\n[退出码 0]", isError: false });
  });

  // spawn 对含 NUL 的命令同步抛错。bash 工具不抛，写成错误结果。
  test("命令含 NUL 字符：结果是错误，不抛出", async () => {
    const r = await run("echo a\u0000b");
    assert.equal(r.isError, true);
    assert.match(r.text, /^无法启动 bash（工作目录 .+）：/);
  });

  test("非零退出码是错误，并写出退出码", async () => {
    assert.deepEqual(await run("echo out; exit 3"), { text: "out\n[退出码 3]", isError: true });
  });

  test("多行命令和 set -e 照常工作", async () => {
    assert.deepEqual(await run("set -e\necho one\nfalse\necho two"), { text: "one\n[退出码 1]", isError: true });
  });

  test("反斜杠和引号原样交给 bash", async () => {
    const r = await run(String.raw`printf '%s\n' '\\server\share' "a\"b"`);
    assert.equal(r.text, String.raw`\\server\share` + '\na"b\n[退出码 0]');
  });

  test("命令的子进程看不到传命令用的环境变量，只看得到 TAU_PROCESS 和 TAU_PIPE", async () => {
    const r = await run("env | grep '^TAU_' | sort");
    assert.equal(r.text, `TAU_PIPE=${CTX.pipe}\nTAU_PROCESS=${CTX.process}\n[退出码 0]`);
  });

  test("服务从外面继承来的 TAU_PROCESS 和 TAU_PIPE 被换成这次的", async () => {
    process.env.TAU_PROCESS = "outer";
    process.env.TAU_PIPE = "outer-pipe";
    try {
      const r = await run('echo "$TAU_PROCESS $TAU_PIPE"');
      assert.equal(r.text, `${CTX.process} ${CTX.pipe}\n[退出码 0]`);
    } finally {
      delete process.env.TAU_PROCESS;
      delete process.env.TAU_PIPE;
    }
  });

  // node 是 Windows 程序：msys 默认把 /usr 这样的参数改成 Windows 路径；服务带着 MSYS_NO_PATHCONV 时，命令也应照常转换。
  test("服务的环境带 MSYS_NO_PATHCONV：命令看不到它，msys 路径照常转换", async () => {
    process.env.MSYS_NO_PATHCONV = "1";
    try {
      assert.equal((await run("env | grep '^MSYS_NO_PATHCONV' || echo none")).text, "none\n[退出码 0]");
      const r = await run(`node -p "process.argv[1]" /usr`);
      assert.match(r.text, /^[A-Za-z]:[\\/].*usr\n\[退出码 0\]$/);
    } finally {
      delete process.env.MSYS_NO_PATHCONV;
    }
  });

  test("命令看得到 PYTHONUNBUFFERED=1，它启动的程序看不到任务文件的变量", async () => {
    assert.equal((await run('echo "$PYTHONUNBUFFERED"; env | grep -c "^TAU_JOB"; true')).text, "1\n0\n[退出码 0]");
  });

  test("stderr 也收进输出", async () => {
    assert.equal((await run("echo oops >&2")).text, "oops\n[退出码 0]");
  });

  test("没有换行结尾的输出补一个换行", async () => {
    assert.equal((await run("printf abc")).text, "abc\n[退出码 0]");
  });

  test("在 workdir 里运行", async () => {
    await run("echo x > here.txt");
    assert.ok(exists("here.txt"));
  });

  test("timeout 是负数、NaN、小数时报参数错误，不运行", async () => {
    for (const t of [-1, Number.NaN, 1.5]) {
      const r = await run("echo x > badtimeout.txt", t);
      assert.equal(r.isError, true, String(t));
      assert.match(r.text, /^timeout 必须是非负整数/);
    }
    assert.equal(exists("badtimeout.txt"), false);
    assert.ok((await run("echo x", -1)).text.includes("不想等就写 0（先放手，结束时会通知你）；不写是 60；最长 600"));
  });

  test("工作目录不存在：说清不是命令的错，换什么命令都一样；不运行", async () => {
    const gone = path.join(dir, "gone");
    const ctx = ctxOf();
    const r = plain(await bash({ command: "echo x > made.txt" }, gone, new AbortController().signal, ctx));
    assert.equal(r.isError, true);
    assert.ok(r.text.startsWith(`工作目录 ${gone.replaceAll("\\", "/")} 不存在了（被删了或改了名）。`), r.text);
    assert.ok(r.text.includes("换什么命令都一样") && r.text.includes("handoff"), r.text);
    assert.equal(exists("made.txt"), false);
  });

  test("任务目录建不出来：说清是这台机器的问题，命令不运行", async () => {
    const file = path.join(dir, "not-a-dir");
    writeFileSync(file, "x");
    const r = plain(await bash({ command: "echo x > made2.txt" }, dir, new AbortController().signal, ctxOf({ home: file })));
    assert.equal(r.isError, true);
    assert.match(r.text, /^无法建任务文件 .+这是这台机器的问题/);
    assert.equal(exists("made2.txt"), false);
  });

  test("输出被截断时，加上执行器接的“注：”也不超过 MESSAGE_MAX_BYTES，省略的字节数不被再截一次", async () => {
    const r = await run(`head -c ${2 * KEEP + 5000} /dev/zero | tr '\\0' a`);
    const withNote = `${r.text}\n注：${"说明".repeat(100)}。`;
    assert.ok(Buffer.byteLength(withNote) <= MESSAGE_MAX_BYTES, String(Buffer.byteLength(withNote)));
    assert.equal(clip(withNote), withNote);
    assert.equal(r.text.match(/中间省略/g)?.length, 1);
  });

  test("巨量输出只留头尾，字节不超上限，省略数准确", async () => {
    const g = await go("echo HEAD-MARK; yes line | head -n 1000000; echo TAIL-MARK");
    const r = g;
    const total = 10 + 5 * 1000000 + 10; // 实际输出的字节数
    assert.equal(r.isError, false);
    assert.ok(utf8Bytes(r.text) <= MESSAGE_MAX_BYTES, `${utf8Bytes(r.text)} 字节`);
    assert.ok(r.text.startsWith("HEAD-MARK\nline\n"));
    assert.ok(r.text.includes("line\nTAIL-MARK\n输出共 "));
    assert.ok(r.text.endsWith("\n[退出码 0]"));
    const marker = /\n…（中间省略 (\d+) 字节）…\n/.exec(r.text);
    assert.ok(marker);
    const note = /输出共 (\d+) 字节，只显示了头尾。完整输出在 (.+?)，用 read 读（可带 offset 和 limit）。\n/.exec(r.text);
    assert.ok(note, "说明里有总字节数和完整输出的路径");
    const kept = utf8Bytes(r.text) - utf8Bytes(marker[0]) - utf8Bytes(note[0]) - utf8Bytes("[退出码 0]");
    assert.equal(Number(marker[1]) + kept, total);
    assert.equal(Number(note[1]), total);
    assert.equal(note[2], logOf(g));
    assert.equal(statSync(note[2]!).size, total, "完整输出的文件，内容是全部");
  });

  // 头尾各 KEEP 字节放得下就整个回；多一个字节就只回头尾加说明。文件两种情况都留着。
  test("输出刚好 2*KEEP_BYTES：整个回；多一个字节：头尾加路径", async () => {
    const exact = await run(`head -c ${2 * KEEP} /dev/zero | tr '\\0' a`);
    assert.deepEqual(exact, { text: `${"a".repeat(2 * KEEP)}\n[退出码 0]`, isError: false });
    const over = await go(`head -c ${2 * KEEP + 1} /dev/zero | tr '\\0' a`);
    const note = /完整输出在 (.+?)，用 read/.exec(over.text);
    assert.ok(note, over.text.slice(-300));
    assert.match(over.text, /\n…（中间省略 1 字节）…\n/);
    assert.equal(statSync(note[1]!).size, 2 * KEEP + 1);
  });

  // 正常退出时不结束后台进程：它继续运行，只是不再拖住调用。命令里的后台进程不继承锁（标准输入接 /dev/null），任务看的是锁。
  test("命令留下的后台进程不会让调用挂住，也不让任务一直“在跑”", async () => {
    const mark = newMark();
    const t0 = Date.now();
    const g = await go(`sleep ${mark} & echo started`);
    assert.ok(Date.now() - t0 < 15_000, `用了 ${Date.now() - t0} 毫秒`);
    assert.deepEqual({ text: g.text, isError: g.isError }, { text: "started\n[退出码 0]", isError: false });
    assert.equal(probe(shellDir, g.ctx.n).state, "exited");
  });

  test("没留下退出码（包装脚本被杀）：结果是错误，带已有的输出，带 job ended", async () => {
    const g = await go("echo partial; kill -9 $$", 30);
    assert.equal(g.isError, true);
    assert.match(g.text, /^partial\n\[命令没有留下退出码：/);
    assert.deepEqual(g.job, { n: g.ctx.n, state: "ended" });
  });
});

describe("bash：放手", () => {
  // 到时间不结束命令：命令继续跑完，任务照常有退出码。调用远早于命令结束就返回，说明没等它。
  // 不卡紧时间：bash 启动偶尔卡约 5 秒（kb-tools 坑点）。bash 启动卡住时，1 秒的超时会落在命令运行之前，没有 before。
  test("到时间放手：及时返回，不是错误；固定的文字；带 running 和 seen；命令照常跑完", async () => {
    const t0 = Date.now();
    const g = await go("echo before; sleep 4; echo after", 1);
    assert.ok(Date.now() - t0 < 3500, `用了 ${Date.now() - t0} 毫秒`);
    assert.equal(g.isError, false);
    const n = g.ctx.n;
    const log = logOf(g);
    assert.equal(log, path.join(shellDir, `${n}.log`), "文件在 <home>\\.tau\\extras\\shell\\<进程 ID>.<createdAt> 里，Windows 写法");
    const fixed = `[任务 ${n} 还在运行] 已经等了 1 秒。\n输出文件：${log}\n结束时会通知你。要现在等它：job_wait，job 填 ${n}。要结束它：job_stop。`;
    assert.equal(g.text, g.text.startsWith("before\n") ? `before\n${fixed}` : fixed);
    assert.deepEqual(g.job, { n, state: "running", seen: g.text.startsWith("before\n") ? 7 : 0 });
    assert.equal(probe(shellDir, n).state, "running", "命令还在跑");
    const done = await untilState(g, "exited");
    assert.equal(done.state === "exited" && done.code, 0);
    assert.match(readFileSync(log, "utf8"), /^(before\n)?after\n$/);
  });

  test("退出码不是 0 的放手命令：跑完 probe 是 exited，码对", async () => {
    const g = await go("echo bad; sleep 2; exit 5", 1);
    assert.equal(g.job?.state, "running", g.text);
    const done = await untilState(g, "exited");
    assert.equal(done.state === "exited" && done.code, 5);
  });

  test("timeout 0：启动以后立刻放手；命令照常跑完", async () => {
    const t0 = Date.now();
    const g = await go("echo zero > zero.txt; sleep 2", 0);
    assert.ok(Date.now() - t0 < 2500, `用了 ${Date.now() - t0} 毫秒`);
    assert.equal(g.isError, false);
    assert.match(g.text, /^(zero\n)?\[任务 \d+ 还在运行\] 已经等了 0 秒。\n/);
    assert.equal(g.job?.state, "running");
    await untilState(g, "exited");
    assert.equal(readFileSync(path.join(dir, "zero.txt"), "utf8"), "zero\n");
  });

  test("任务数到上限：被拒，命令没启动，说明里列出在跑的任务", async () => {
    const jobs: Job[] = Array.from({ length: JOBS_MAX }, (_, i) => ({ n: i + 1, command: "x", startedAt: 0, seen: 0 }));
    const ctx = ctxOf({ jobs });
    const r = plain(await bash({ command: "echo x > limit.txt" }, dir, new AbortController().signal, ctx));
    assert.equal(r.isError, true);
    assert.equal(r.text, `已经有 ${JOBS_MAX} 个任务在运行，这是上限。先用 job_wait 等其中一个结束，或者用 job_stop 结束不再需要的。在跑的任务：${jobs.map((j) => j.n).join("、")}。`);
    assert.equal(existsSync(filesOf(ctx.n).log), false, "没有建任务文件");
    assert.equal(exists("limit.txt"), false);
  });

  test("放手时已有的输出也只回头尾，路径在固定那段话里", async () => {
    const g = await go(`head -c ${2 * KEEP + 100} /dev/zero | tr '\\0' b; sleep 12`, 8); // 超时要盖过 bash 启动卡住的约 5 秒，输出才赶得上被截
    assert.equal(g.job?.state, "running", g.text.slice(-300));
    assert.match(g.text, /\n…（中间省略 \d+ 字节）…\n/);
    assert.ok(utf8Bytes(g.text) <= MESSAGE_MAX_BYTES);
    assert.equal((g.job as { seen: number }).seen, 2 * KEEP + 100, "seen 是文件的字节数，不是显示出来的字节数");
  });

  // 输出写进文件，不是终端：Python 不加 PYTHONUNBUFFERED 会攒到退出才写。放手时已有的输出不能是空的。
  test("PYTHONUNBUFFERED：边睡边打印的 python 脚本，放手时已有的输出不是空的", async (t) => {
    const probeRun = await go('python -c "print(1)"', 30);
    if (!/^1\r?\n\[退出码 0\]$/.test(probeRun.text)) return t.skip("这台机器上没有可用的 python");
    // 等 8 秒再放手：机器忙时 python 起来就要好几秒。
    const g = await go(`python -c "import time; print('early'); time.sleep(30)"`, 8);
    assert.equal(g.job?.state, "running", g.text);
    assert.ok(g.text.startsWith("early"), g.text);
  });

  test("放手以后中止：不结束命令", async () => {
    const ac = new AbortController();
    const g = await go(`node probe.cjs bg & sleep 4`, 1, ac.signal);
    assert.equal(g.job?.state, "running", g.text);
    ac.abort();
    await probe_("bg").start.promise;
    const state = await Promise.race([probe_("bg").gone.promise.then(() => "killed"), sleep(1500).then(() => "alive")]);
    assert.equal(state, "alive");
    probe_("bg").socket?.destroy();
    const done = await untilState(g, "exited");
    assert.equal(done.state === "exited" && done.code, 0, "sleep 跑完了，不是被杀");
  });

  // 放手的竞态：命令在 timeout 前后结束。每次必居其一：正常返回（没有 job，probe 是 exited），或者放手（job 是 running，之后 probe 变 exited）。
  // 命令的 sleep 取 0.40 到 0.97 秒，加上 bash 的启动和收尾，结束时刻跨过 1 秒的 timeout，两种结果都会出现。
  test("竞态：12 次命令在 timeout 前后结束，每次要么正常返回，要么放手而且之后跑完", { timeout: 180_000 }, async (t) => {
    let normal = 0;
    let released = 0;
    for (let i = 0; i < 12; i++) {
      const g = await go(`sleep 0.${40 + i * 5}; echo done${i}`, 1);
      if (g.job?.state === "ended") {
        assert.deepEqual({ text: g.text, isError: g.isError }, { text: `done${i}\n[退出码 0]`, isError: false });
        assert.equal(probe(shellDir, g.ctx.n).state, "exited");
        normal++;
      } else {
        assert.equal(g.job!.state, "running");
        assert.equal((await untilState(g, "exited")).state, "exited");
        assert.equal(readFileSync(logOf(g), "utf8"), `done${i}\n`);
        released++;
      }
    }
    t.diagnostic(`放手 ${released} 次，正常返回 ${normal} 次`);
  });
});

describe("bash：预览（D88）", () => {
  // 放手前最后再推一次：命令每 60 毫秒左右写一行，上一次轮询以后写的几行，要在放手那刻补上。
  test("放手前最后推一次：预览收到的，和结果里已有的输出一字不差", { timeout: 60_000 }, async () => {
    const command = `i=0; while [ $i -lt 40 ]; do echo line$i-${"x".repeat(60)}; sleep 0.05; i=$((i+1)); done`;
    const one = async (): Promise<void> => {
      const chunks: Buffer[] = [];
      const g = await go(command, 1, undefined, { onData: (c) => chunks.push(c) });
      const body = g.job?.state !== "running" ? g.text.slice(0, g.text.lastIndexOf("[退出码")) : g.text.slice(0, g.text.indexOf("[任务"));
      assert.equal(Buffer.concat(chunks).toString(), body);
      await untilState(g, "exited");
    };
    const settled = await Promise.allSettled([one(), one(), one(), one()]);
    for (const s of settled) if (s.status === "rejected") throw s.reason;
  });

  // 命令按路径重新打开输出文件（`> /dev/stderr`）会把它截短：预览已经推过的位置比文件还大，不能崩。
  test("预览推过以后输出文件被命令截短：正常退出和放手都不崩", { timeout: 60_000 }, async () => {
    const cmd = `echo ${"a".repeat(40)}; sleep 1; echo err > /dev/stderr`;
    const onData = (): void => {};
    const normal = await go(cmd, 30, undefined, { onData });
    assert.equal(normal.isError, false, normal.text);
    const bg = await go(`${cmd}; sleep 4`, 3, undefined, { onData });
    assert.equal(bg.job?.state, "running", bg.text);
    await untilState(bg, "exited");
  });

  // 一次轮询最多读 1 MiB：写得快的命令不能让一次推送占住事件循环。轮询和命令退出的回调可能落在同一轮事件循环里
  // （两次读，各不超过 1 MiB），所以在 setImmediate 之前交出去的字节数不超过 2 MiB。不限的话，最后那次会一口气推出剩下的十几 MiB。
  test("预览每次读最多 1 MiB", async () => {
    let burst = 0;
    let maxBurst = 0;
    let total = 0;
    let pending = false;
    const onData = (c: Buffer): void => {
      burst += c.length;
      total += c.length;
      maxBurst = Math.max(maxBurst, burst);
      if (!pending) {
        pending = true;
        setImmediate(() => {
          burst = 0;
          pending = false;
        });
      }
    };
    const g = await go(`head -c 20971520 /dev/zero | tr '\\0' a`, 60, undefined, { onData });
    assert.equal(g.isError, false);
    assert.ok(total > 0);
    assert.ok(maxBurst <= 2 * 1024 * 1024, `一口气推了 ${maxBurst} 字节`);
  });
});

// 非 UTF-8 的 LANG 下，msys 把环境变量里的非 ASCII 字符转走样：任务文件的路径含中文，身份写不进，命令不跑。
test("LANG 是 zh_CN.GBK、home 含中文：任务照样跑，输出文件和退出码在原路径", async () => {
  const cjk = await mkdtemp(path.join(os.tmpdir(), "tau-家-"));
  process.env.LANG = "zh_CN.GBK";
  try {
    const ctx = ctxOf({ home: cjk });
    started.push({ dir: jobDir(cjk, ctx.process, ctx.createdAt), n: ctx.n });
    const r = plain(await bash({ command: "echo gbk; sleep 2; echo 中文" }, dir, new AbortController().signal, ctx));
    assert.equal(r.text, "gbk\n中文\n[退出码 0]");
    const f = jobFiles(jobDir(cjk, ctx.process, ctx.createdAt), ctx.n);
    assert.ok(f.log.startsWith(cjk));
    assert.equal(readFileSync(f.log, "utf8"), "gbk\n中文\n");
    assert.equal(readFileSync(f.exit, "utf8"), "0\n");
  } finally {
    delete process.env.LANG;
    await rm(cjk, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

// 没被结束的探针一直连着，测试到 30 秒失败。
describe("bash：中止结束孙进程", { concurrency: 2, timeout: 30_000 }, () => {
  test("中止：原生孙进程", async () => {
    const r = await run(nativeGrandchild("an"), 60, abortOnStart("an"));
    assert.deepEqual(r, { text: "[已中止，结束了命令启动的进程]", isError: true });
    await assertKilled("an");
  });

  test("中止：msys 程序启动的孙进程", async () => {
    assert.match((await run(msysGrandchild("am"), 60, abortOnStart("am"))).text, /已中止/);
    await assertKilled("am");
  });
});

// bash 刚启动、还没写身份时就中止，它可能在结束进程的途中写下身份、启动 sh。killJob 要等身份写好再杀（锁还占着就等）。
// 中止时刻从 0 到 240 毫秒，盖住 bash 的启动期（约 0.1 秒）。漏掉的 sh 在之后一两百毫秒内启动探针，探针一直连着；没漏掉的探针要么没启动，要么已断开。
// 只测 msys 版：那一刻创建的原生进程本来就可能漏掉（D117 第 2 步量过）。
// 13 个中止时刻，每个结束一次；机器满载时结束一次要几秒。超时只防挂死。
test("启动途中中止：msys 程序启动的孙进程也被结束", { timeout: 300_000 }, async () => {
  const names: string[] = [];
  for (let ms = 0; ms <= 240; ms += 20) {
    names.push(`s${ms}`);
    await run(msysGrandchild(`s${ms}`), 60, AbortSignal.timeout(ms));
  }
  await sleep(1000);
  assert.deepEqual(names.filter((n) => probe_(n).socket?.destroyed === false), []);
});

test("调用前已中止时不运行", async () => {
  const r = await run("echo x > aborted.txt", undefined, AbortSignal.abort());
  assert.equal(r.isError, true);
  assert.equal(exists("aborted.txt"), false);
});

// 催（D104）：有信排队，等的 bash 最多再等 HURRY_MS 就放手。催是 ctx.hurry 的信号。
const NOTE = "有新的信在排队，没等满 timeout 就先返回了。\n";
const hurryGo = (command: string, timeout: number, hurry: AbortSignal, signal: AbortSignal = new AbortController().signal) => go(command, timeout, signal, { hurry });
const hurriedAt = (ms: number): AbortSignal => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), ms);
  return ac.signal;
};

describe("有信排队时催等的 bash", { timeout: 60_000 }, () => {
  test("等的时候被催：1 秒左右放手，多一行说明在固定的一段前面", async () => {
    const t0 = Date.now();
    const g = await hurryGo("echo out; sleep 5", 60, hurriedAt(300));
    assert.ok(Date.now() - t0 < 4000, `用了 ${Date.now() - t0} 毫秒`);
    assert.equal(g.isError, false);
    assert.equal(g.job?.state, "running");
    assert.match(g.text, new RegExp(`^(out\\n)?${NOTE}\\[任务 ${g.ctx.n} 还在运行\\] 已经等了 1 秒。\\n输出文件：`));
  });

  test("一开始就催过：快命令照常返回，没有说明", async () => {
    const g = await hurryGo("echo hi", 60, AbortSignal.abort());
    if (g.job?.state === "running") {
      // bash 启动卡住超过 1 秒：催的截止时间先到，放了手。
      assert.ok(g.text.includes(NOTE), g.text);
    } else {
      assert.deepEqual({ text: g.text, isError: g.isError }, { text: "hi\n[退出码 0]", isError: false });
    }
  });

  test("一开始就催过：慢命令约 1 秒放手", async () => {
    const t0 = Date.now();
    const g = await hurryGo("sleep 3", 60, AbortSignal.abort());
    assert.ok(Date.now() - t0 < 2500, `用了 ${Date.now() - t0} 毫秒`);
    assert.ok(g.text.startsWith(`${NOTE}[任务 `), g.text);
  });

  test("timeout 0：照旧立刻放手，没有说明", async () => {
    const g = await hurryGo("sleep 2", 0, AbortSignal.abort());
    assert.ok(g.text.includes("[任务 ") && !g.text.includes(NOTE), g.text);
  });

  test("原来的截止时间更早：不多说明", async () => {
    const g = await hurryGo("sleep 3", 1, hurriedAt(500));
    assert.ok(g.text.includes("[任务 ") && !g.text.includes(NOTE), g.text);
  });

  test("正在结束进程时被催：照旧是中止的结果", async () => {
    const ac = new AbortController();
    const hurry = new AbortController();
    void probe_("hf").start.promise.then(() => {
      ac.abort();
      hurry.abort();
    });
    const g = await hurryGo(nativeGrandchild("hf"), 60, hurry.signal, ac.signal);
    assert.deepEqual({ text: g.text, isError: g.isError }, { text: "[已中止，结束了命令启动的进程]", isError: true });
    await assertKilled("hf");
  });
});

describe("job_wait", { timeout: 120_000 }, () => {
  test("等到结束：只给 seen 之后新写出的输出，加退出码，带 ended", async () => {
    const g = await go("echo first; sleep 3; echo second; exit 4", 1);
    assert.equal(g.job?.state, "running", g.text);
    assert.ok(g.text.startsWith("first\n") || !g.text.includes("first"));
    const w = await waitOn(g, 60);
    // 放手时已经看过 first 就不再给；bash 启动卡住、放手时还没有输出，first 在这里给。
    assert.equal(w.text, `${g.text.startsWith("first\n") ? "" : "first\n"}second\n[任务 ${g.ctx.n} 已结束，退出码 4]`);
    assert.equal(w.isError, true);
    assert.deepEqual(w.job, { n: g.ctx.n, state: "ended" });
  });

  test("到时间还在跑：新输出加一行还在运行，running 和新的 seen", async () => {
    const g = await go("echo a; sleep 1; echo b; sleep 8; echo c", 0);
    const w = await waitOn(g, 3);
    assert.equal(w.isError, false);
    assert.match(w.text, new RegExp(`\\[任务 ${g.ctx.n} 还在运行\\] 这次等了 3 秒。结束时会通知你。$`));
    assert.equal(w.job?.state, "running");
    const seen = (w.job as { seen: number }).seen;
    assert.equal(seen, statSync(logOf(g)).size, "seen 是文件现在的大小");
    assert.ok(seen > 0);
    const again = await waitOn(g, 60, undefined, {}, { seen });
    assert.equal(again.text, `c\n[任务 ${g.ctx.n} 已结束，退出码 0]`, "从新的 seen 起只有 c");
  });

  test("timeout 0：只看一眼，不等", async () => {
    const g = await go("sleep 4", 0);
    const t0 = Date.now();
    const w = await waitOn(g, 0);
    assert.ok(Date.now() - t0 < 1500, `用了 ${Date.now() - t0} 毫秒`);
    assert.match(w.text, /^\[任务 \d+ 还在运行\] 这次等了 0 秒。/);
    assert.deepEqual(w.job, { n: g.ctx.n, state: "running", seen: 0 });
  });

  test("被催：1 秒左右先返回，前面多一行说明", async () => {
    const g = await go("sleep 5", 0);
    const t0 = Date.now();
    const w = await waitOn(g, 60, undefined, { hurry: hurriedAt(200) });
    assert.ok(Date.now() - t0 < 3500, `用了 ${Date.now() - t0} 毫秒`);
    assert.ok(w.text.startsWith(`${NOTE}[任务 ${g.ctx.n} 还在运行]`), w.text);
    assert.equal(w.job?.state, "running");
  });

  test("被中止：直接返回，不带 job，任务还在跑", async () => {
    const g = await go("node probe.cjs jw & sleep 30", 0);
    await probe_("jw").start.promise;
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const w = await waitOn(g, 60, ac.signal);
    assert.equal(w.isError, true);
    assert.equal(w.job, undefined);
    assert.equal(probe(shellDir, g.ctx.n).state, "running");
    const alive = await Promise.race([probe_("jw").gone.promise.then(() => "killed"), sleep(1000).then(() => "alive")]);
    assert.equal(alive, "alive");
    await killJob(shellDir, g.ctx.n);
    await assertKilled("jw");
  });

  test("结束得很快的任务：job_wait 立刻回答，不多等", async () => {
    const g = await go("sleep 1; exit 0", 0);
    const t0 = Date.now();
    const w = await waitOn(g, 60);
    assert.ok(Date.now() - t0 < 3500, `用了 ${Date.now() - t0} 毫秒`);
    assert.equal(w.text, `[任务 ${g.ctx.n} 已结束，退出码 0]`);
  });

  test("被要求结束的任务（stopping）死了：写“已被结束”，不是错误", async () => {
    const g = await go("sleep 30", 0);
    await killJob(shellDir, g.ctx.n);
    await untilState(g, "lost");
    const w = await waitOn(g, 5, undefined, {}, { stopping: true });
    assert.deepEqual({ text: w.text, isError: w.isError, job: w.job }, { text: `[任务 ${g.ctx.n} 已被结束]`, isError: false, job: { n: g.ctx.n, state: "ended" } });
  });

  test("没标 stopping 却没留下退出码：写没有留下退出码，是错误，带 ended", async () => {
    const g = await go("sleep 30", 0);
    await killJob(shellDir, g.ctx.n);
    await untilState(g, "lost");
    const w = await waitOn(g, 5);
    assert.equal(w.isError, true);
    assert.match(w.text, new RegExp(`^\\[任务 ${g.ctx.n} 没有留下退出码：`));
    assert.equal(w.job?.state, "ended");
  });

  // 任务可能在模型调用期间结束、通知已经排进本轮；这时模型调 job_wait，领取时 ctx.jobs 里没有它。结果必须带 ended，decide 才拿得掉那条通知。
  test("问一个已经结束、不在 jobs 里的编号：从磁盘回答退出码和输出的末尾，带 job ended", async () => {
    const g = await go("echo done-line; exit 2", 60);
    const raw = await jobWait({ job: g.ctx.n }, new AbortController().signal, ctxOf());
    assert.deepEqual(plain(raw), { text: `done-line\n[任务 ${g.ctx.n} 已结束，退出码 2]`, isError: true });
    assert.deepEqual(raw.job, { n: g.ctx.n, state: "ended" });
  });

  test("问一个不在 jobs 里、没留下退出码的编号：写统一的那句，带 job ended", async () => {
    const g = await go("sleep 30", 0);
    await killJob(shellDir, g.ctx.n);
    await untilState(g, "lost");
    const raw = await jobWait({ job: g.ctx.n }, new AbortController().signal, ctxOf());
    assert.deepEqual(plain(raw), { text: `[任务 ${g.ctx.n} 没有留下退出码：运行它的 shell 在命令结束前就没了（被结束，或者机器重启），结果不明]`, isError: true });
    assert.deepEqual(raw.job, { n: g.ctx.n, state: "ended" });
  });

  test("问一个不存在的编号：写没有任务，列出在跑的任务", async () => {
    const none = plain(await jobWait({ job: 987 }, new AbortController().signal, ctxOf()));
    assert.deepEqual(none, { text: "没有任务 987。现在没有在跑的任务。", isError: true });
    const some = plain(await jobWait({ job: 987 }, new AbortController().signal, ctxOf({ jobs: [{ n: 3, command: "a", startedAt: 0, seen: 0 }, { n: 5, command: "b", startedAt: 0, seen: 0 }] })));
    assert.equal(some.text, "没有任务 987。在跑的任务：3、5。");
  });

  test("别的进程的编号不会读到：任务目录按进程分", async () => {
    const g = await go("echo mine", 60);
    const r = plain(await jobWait({ job: g.ctx.n }, new AbortController().signal, ctxOf({ process: "p-other" })));
    assert.match(r.text, /^没有任务 /);
  });

  test("timeout 不合法：报参数错误，说明 0 是只看一眼", async () => {
    const r = plain(await jobWait({ job: 1, timeout: -1 }, new AbortController().signal, ctxOf()));
    assert.match(r.text, /^timeout 必须是非负整数（秒）：-1。只看一眼就写 0；不写是 60；最长 600。/);
  });
});

describe("job_stop", { timeout: 120_000 }, () => {
  test("结束在跑的任务：进程杀干净，回最后的输出和结论，带 ended", async () => {
    const g = await go("echo going; node probe.cjs js & sleep 30", 0);
    await probe_("js").start.promise;
    const r = await jobStop({ job: g.ctx.n }, new AbortController().signal, ctxOf({ jobs: [recOf(g)] }));
    const p = plain(r);
    assert.match(p.text, new RegExp(`^(going\\n)?\\[任务 ${g.ctx.n} 已被结束\\]$`));
    assert.equal(p.isError, false);
    assert.deepEqual(r.job, { n: g.ctx.n, state: "ended" });
    assert.notEqual(probe(shellDir, g.ctx.n).state, "running");
    await assertKilled("js");
  });

  test("已经结束的任务（在 jobs 里）：回退出码，带 ended", async () => {
    const g = await go("sleep 1; echo end; exit 3", 0);
    await untilState(g, "exited");
    const r = await jobStop({ job: g.ctx.n }, new AbortController().signal, ctxOf({ jobs: [recOf(g)] }));
    assert.equal(plain(r).text, `end\n[任务 ${g.ctx.n} 已结束，退出码 3]`);
    assert.deepEqual(r.job, { n: g.ctx.n, state: "ended" });
  });

  test("不在 jobs 里、已经结束的：回它的退出码，job 带 ended", async () => {
    const g = await go("echo x; exit 6", 60);
    const r = await jobStop({ job: g.ctx.n }, new AbortController().signal, ctxOf());
    assert.deepEqual(plain(r), { text: `x\n[任务 ${g.ctx.n} 已结束，退出码 6]`, isError: true });
    assert.deepEqual(r.job, { n: g.ctx.n, state: "ended" }, "带 ended：通知可能已经排进本轮，要靠它拿掉");
  });

  test("早就没留下退出码死掉的任务：先判定，不杀，写统一的那句（不写“已被结束”）；在 jobs 里和不在都一样", async () => {
    const g = await go("sleep 30", 0);
    await killJob(shellDir, g.ctx.n);
    await untilState(g, "lost");
    const lost = `[任务 ${g.ctx.n} 没有留下退出码：运行它的 shell 在命令结束前就没了（被结束，或者机器重启），结果不明]`;
    for (const jobs of [[], [recOf(g)]]) {
      const t0 = Date.now();
      const r = await jobStop({ job: g.ctx.n }, new AbortController().signal, ctxOf({ jobs }));
      assert.deepEqual(plain(r), { text: lost, isError: true });
      assert.deepEqual(r.job, { n: g.ctx.n, state: "ended" });
      assert.ok(Date.now() - t0 < 2000, `用了 ${Date.now() - t0} 毫秒`);
    }
  });

  test("不存在的任务：没有任务 N", async () => {
    const r = plain(await jobStop({ job: 654 }, new AbortController().signal, ctxOf({ jobs: [{ n: 9, command: "a", startedAt: 0, seen: 0 }] })));
    assert.deepEqual(r, { text: "没有任务 654。在跑的任务：9。", isError: true });
  });
});
