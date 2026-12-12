// 第 5 步验收：服务运行中被随机硬杀几次（taskkill /T /F，不跑任何退出处理）。
// 每次杀掉之后、重启之前，测试自己打开库，做启动恢复（createExecutor，不开始任何动作）：没有 running 行，不变量成立。
// 最后让一切静止：每个进程 idle，拿到回执的用户消息在全部工作段里恰好出现一次，信箱和副作用表为空。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { request } from "../../src/cli/main.ts";
import { createExecutor } from "../../src/executor/executor.ts";
import type { Actions } from "../../src/executor/executor.ts";
import { effectOf, interruptedJob } from "../../src/kernel/decide.ts";
import type { Reply, Request } from "../../src/protocol.ts";
import { loadProcess, loadProcesses, loadSegment, openDb } from "../../src/store/db.ts";
import { jobDir, killJob, probe } from "../../src/tools/jobs.ts";
import { allMessages, effectRows, mailbox, rng } from "../store/fixtures.ts";
import "../home.ts";
import { assertStoreInvariants } from "../store/invariants.ts";

const SEED = 20261115;
const KILLS = 5;
const PROCESSES = 3;
const CHILD = join(import.meta.dirname, "child.ts");
const CHILD_BASH = join(import.meta.dirname, "child-bash.ts");

interface Child {
  proc: ChildProcess;
  stderr: string[];
  exit: Promise<void>;
}

interface Proc {
  id: string;
  name: string;
  next: number;
  random: () => number;
}

/** 父进程发出的一条用户消息。`receipt`：服务回了回执，也就是它已经写进库。 */
interface Sent {
  process: string;
  text: string;
  receipt: boolean;
}

/** 恢复检查只做恢复：执行器一旦开始动作就是错的。 */
const refuse: Actions = {
  callModel() {
    throw new Error("恢复检查不应开始模型调用");
  },
  runTool() {
    throw new Error("恢复检查不应开始工具");
  },
};

// 子进程的临时目录：硬杀留下的 bash pgid 文件跟着测试目录一起删。
let childTemp = tmpdir();

function launch(args: string[], script = CHILD, env: NodeJS.ProcessEnv = {}): Child {
  const proc = spawn(process.execPath, [script, ...args], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true, env: { ...process.env, TEMP: childTemp, TMP: childTemp, ...env } });
  const stderr: string[] = [];
  proc.stderr?.setEncoding("utf8").on("data", (d: string) => stderr.push(d));
  return { proc, stderr, exit: new Promise((resolve) => proc.once("exit", () => resolve())) };
}

function alive(c: Child): boolean {
  return c.proc.exitCode === null && c.proc.signalCode === null;
}

/** 硬杀：taskkill /T /F 直接结束整棵进程树，子进程里什么代码都不会再跑。等它真的退出。 */
async function hardKill(c: Child): Promise<void> {
  assert.ok(alive(c), `服务自己退出了：\n${c.stderr.join("")}`);
  await new Promise((resolve) => spawn("taskkill", ["/PID", String(c.proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("close", resolve));
  await c.exit;
}

/** 发一条请求，收下全部回复，直到服务关闭连接（最终回复之后，或者服务被杀）。连不上时返回 null。 */
async function exchange(pipe: string, req: Request, onReceipt?: (id: string) => void): Promise<Reply[] | null> {
  const out: Reply[] = [];
  try {
    await request(pipe, req, (r) => {
      out.push(r);
      if (r.type === "receipt") onReceipt?.(r.process);
    });
  } catch {
    return null;
  }
  const error = out.find((r) => r.type === "error");
  if (error) throw new Error(`服务拒绝了 ${JSON.stringify(req)}：${JSON.stringify(error)}`);
  return out;
}

/** 等管道接受连接，并且服务能回答 ps。serve() 在回答任何请求之前已经做完启动恢复。 */
async function ready(c: Child, pipe: string): Promise<void> {
  for (const end = Date.now() + 10_000; ; await sleep(20)) {
    assert.ok(alive(c), `服务启动时退出了：\n${c.stderr.join("")}`);
    if ((await exchange(pipe, { op: "ps" }))?.[0]?.type === "ps") return;
    assert.ok(Date.now() < end, "服务 10 秒内没有开始回答请求");
  }
}

/** 服务已死：测试自己打开库，看崩溃点，再做启动恢复，检查恢复之后、执行器开始之前的状态。返回崩溃时在运行的副作用。 */
function checkRecovery(dbPath: string): { running: string[]; pending: number; mail: number } {
  const db = openDb(dbPath);
  try {
    assertStoreInvariants(db);
    const rows = effectRows(db);
    const running = rows
      .filter((r) => r.status === "running")
      .map((r) => {
        const p = loadProcess(db, r.id);
        const e = p && effectOf(p, loadSegment(db, p));
        return e?.kind === "runTool" ? e.call.name : "model";
      });
    createExecutor(db, refuse);
    const after = effectRows(db);
    assert.deepEqual(after.filter((r) => r.status === "running"), [], "恢复之后还有 running 行");
    assert.equal(after.length, rows.length - running.length, "恢复只删 running 行，pending 行不动");
    assertStoreInvariants(db);
    return { running, pending: after.length, mail: mailbox(db).length };
  } finally {
    db.close();
  }
}

test("服务运行中被随机硬杀 5 次：每次恢复后没有 running 行、不变量成立；最后全部静止，有回执的消息恰好出现一次", { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tau-kill-"));
  const work = join(dir, "work");
  const presets = join(dir, "presets");
  mkdirSync(work);
  mkdirSync(presets);
  childTemp = join(dir, "tmp");
  mkdirSync(childTemp);
  writeFileSync(join(work, "a.txt"), "hello\n");
  writeFileSync(join(presets, "k.md"), `---\nworkdir: ${work}\nmodel: faux/m\ntools: read, bash\n---\n你是测试助手。\n`);
  const pipe = `\\\\.\\pipe\\tau-test-kill-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const dbPath = join(dir, "tau.db");
  const kids: Child[] = [];
  t.after(() => {
    // 断言失败时也不留下服务：还活着的子进程连同它的进程树一起结束。
    for (const c of kids) if (alive(c)) spawnSync("taskkill", ["/PID", String(c.proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    // 硬杀那一刻正在 fork 或 exec 的 msys 进程会卡住约 5 秒，期间 work 删不掉，靠重试等它。
    // rmSync 在 Windows 上对这种占用重试，要 Node 24.21 起（kb-tools 的坑点）。
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const boot = async (): Promise<Child> => {
    const c = launch([pipe, dbPath, presets]);
    kids.push(c);
    await ready(c, pipe);
    return c;
  };

  const random = rng(SEED);
  const sent: Sent[] = [];
  const procs: Proc[] = [];
  const say = (p: Proc): Promise<Reply[] | null> => {
    const s: Sent = { process: p.id, text: `${p.name}-${p.next++}`, receipt: false };
    sent.push(s);
    return exchange(pipe, { op: "send", process: p.id, text: s.text }, () => (s.receipt = true));
  };
  /** 一直给进程发消息，每条等到最终回复或连接断开。有时在本轮运行中再发一条（排队到本轮结束），有时停止它。 */
  const drive = async (p: Proc, live: { up: boolean }, extra: Promise<unknown>[]): Promise<void> => {
    while (live.up) {
      const r = p.random();
      if (r < 0.25) extra.push(sleep(p.random() * 400).then(() => (live.up ? say(p) : null)));
      else if (r < 0.35) extra.push(sleep(p.random() * 800).then(() => (live.up ? exchange(pipe, { op: "stop", process: p.id }) : null)));
      if ((await say(p)) === null) return;
    }
  };

  const started = Date.now();
  let child = await boot();
  // 启动 3 个进程；拿到回执（进程 ID）之后才开始计时，所以每个 start 都有回执。
  let extra: Promise<unknown>[] = [];
  for (let i = 0; i < PROCESSES; i++) {
    const s: Sent = { process: "", text: `p${i}-0`, receipt: false };
    sent.push(s);
    const got = Promise.withResolvers<void>();
    const done = exchange(pipe, { op: "start", preset: "k", text: s.text }, (id) => {
      s.process = id;
      s.receipt = true;
      got.resolve();
    });
    extra.push(done.finally(() => got.resolve()));
    await got.promise;
    assert.ok(s.receipt, `start ${s.text} 没有回执`);
    procs.push({ id: s.process, name: `p${i}`, next: 1, random: rng(SEED + i + 1) });
  }

  const kills: { delay: number; running: string[]; pending: number; mail: number }[] = [];
  for (let k = 0; k < KILLS; k++) {
    const live = { up: true };
    const drivers = procs.map((p) => drive(p, live, extra));
    // 多数落在运行中；五分之一紧跟在重启之后，那时恢复刚做完，副作用刚开始。
    const delay = Math.round(random() < 0.2 ? random() * 50 : 100 + random() * 1400);
    await sleep(delay);
    live.up = false;
    await hardKill(child);
    await Promise.all(drivers);
    await Promise.all(extra);
    extra = [];
    kills.push({ delay, ...checkRecovery(dbPath) });
    child = await boot();
  }
  for (const [i, k] of kills.entries()) {
    t.diagnostic(`第 ${i + 1} 次：服务就绪 ${k.delay} 毫秒后发出 taskkill；崩溃点 running [${k.running.join(", ")}]，恢复后 pending ${k.pending} 行、信箱 ${k.mail} 条`);
  }
  assert.ok(kills.some((k) => k.running.length > 0), "没有一次杀在副作用运行中，这个测试什么也没证明");

  // 最后一次重启之后不再杀：每个进程再发一条消息，等它的最终回复。
  const finals = await Promise.all(procs.map((p) => say(p)));
  for (const f of finals) {
    const last = f?.at(-1);
    assert.ok(last?.type === "final" && last.ended === "done", `最后一条消息没有正常结束：${JSON.stringify(f)}`);
  }
  const ps = (await exchange(pipe, { op: "ps" }))?.[0];
  assert.ok(ps?.type === "ps");
  assert.deepEqual(ps.processes.map((v) => v.self.phase.tag), procs.map(() => "idle"));
  // 任务恰好汇报一次（D117）：等到没有任务在看（判定间隔 1 秒，被停止的任务还要先杀），才算静止。
  const quiet0 = Date.now();
  for (const end = Date.now() + 60_000; ; await sleep(100)) {
    const now = (await exchange(pipe, { op: "ps" }))?.[0];
    if (now?.type === "ps" && now.processes.every((v) => (v.self.jobs?.length ?? 0) === 0 && v.self.phase.tag === "idle")) break;
    assert.ok(Date.now() < end, "任务没有在 60 秒内汇报完：服务没有对账，或汇报卡住了");
  }
  t.diagnostic(`静止等待 ${Date.now() - quiet0} 毫秒`);
  await hardKill(child);

  const db = openDb(dbPath);
  try {
    assert.deepEqual(effectRows(db), []);
    assert.deepEqual(mailbox(db), []);
    const all = loadProcesses(db);
    assert.deepEqual(all.map((p) => p.id).sort(), procs.map((p) => p.id).sort());
    for (const p of all) assert.equal(p.phase.tag, "idle");
    assertStoreInvariants(db);
    // 被打断、被停止、被催放手的 bash 都记成了任务，任务号的集合要和通知里的完全相等，按进程分别比。
    for (const p of all) {
      assert.equal(p.jobs, undefined, `进程 ${p.id} 还有任务`);
      const msgs = allMessages(db, p.id);
      // 记成任务的两种来路：被打断、被停止的 bash（补的结果带 job），和被催放手的 bash（真结果带 job.state running；服务忙时 bash 起得慢，催一次就放手）。
      const made = msgs.flatMap((m) => (m.role === "toolResult" && m.tau?.job?.state === "running" ? [m.tau.job.n] : []));
      const told = msgs.flatMap((m) => (m.role === "user" && m.tau?.jobs !== undefined && m.tau.handoff !== true ? m.tau.jobs.map((j) => j.n) : []));
      assert.deepEqual([...new Set(told)].sort((a, b) => a - b), [...new Set(made)].sort((a, b) => a - b), `进程 ${p.id}：记下的任务和通知对不上`);
    }

    // 每条用户消息拆成发出时的原文：排队的几条在本轮结束时用空行连成一条。
    // 上一轮没有正常结束时，decide 在下一条消息前面加一段说明（kb-kernel 的常量）。它不是原文，先去掉。
    const NOTE = /^（(上一轮被停止|上一轮的步数用完了|上一轮出错，没有做完：)/;
    const seen = new Map<string, string[]>();
    let merged = 0;
    const noticed = new Set<string>();
    for (const p of all) {
      for (const m of allMessages(db, p.id)) {
        if (m.role !== "user") continue;
        if (m.tau?.jobs !== undefined && m.tau.handoff !== true) {
          // 内核写的任务通知（D117），和 tau.near 同一类：不是谁发的信。每个任务编号最多出现在一条通知里。
          for (const j of m.tau.jobs) {
            const key = `${p.id}#${j.n}`;
            assert.ok(!noticed.has(key), `任务 ${key} 出现在不止一条通知里`);
            noticed.add(key);
          }
          continue;
        }
        assert.equal(typeof m.content, "string");
        const texts = String(m.content).split("\n\n");
        if (NOTE.test(texts[0]!)) texts.shift();
        if (texts.length > 1) merged++;
        for (const text of texts) seen.set(text, [...(seen.get(text) ?? []), p.id]);
      }
    }
    const byText = new Map(sent.map((s) => [s.text, s]));
    for (const [text, where] of seen) {
      const s = byText.get(text);
      assert.ok(s, `工作段里有一条没发过的用户消息：${text}`);
      assert.deepEqual(where, [s.process], `${text} 应该在进程 ${s.process} 里恰好出现一次`);
    }
    const receipted = sent.filter((s) => s.receipt);
    assert.deepEqual(receipted.filter((s) => !seen.has(s.text)), [], "拿到回执的消息丢了");
    t.diagnostic(`发出 ${sent.length} 条消息，${receipted.length} 条有回执，工作段里 ${merged} 条用户消息是排队后合并的；总耗时 ${Date.now() - started} 毫秒`);
  } finally {
    db.close();
  }
});

// D117：bash 等到一半硬杀服务。服务死了，启动器跟着死（libuv 的作业对象），真正的 bash 脱离作业对象，还占着锁，命令照常跑。
// 重启以后：等待报“被中断”，命令成了任务，启动对账接着看它，跑完按退出码作为通知回来，恰好一次。
test("bash 等到一半硬杀服务：命令活过服务，重启以后成了任务，跑完作为通知回来，退出码对", { timeout: 180_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tau-kill-bash-"));
  const work = join(dir, "work");
  const presets = join(dir, "presets");
  mkdirSync(work);
  mkdirSync(presets);
  childTemp = join(dir, "tmp");
  mkdirSync(childTemp);
  writeFileSync(join(presets, "k.md"), `---\nworkdir: ${work}\nmodel: faux/m\ntools: bash\n---\n你是测试助手。\n`);
  const pipe = `\\\\.\\pipe\\tau-test-killbash-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const dbPath = join(dir, "tau.db");
  // sleep 的参数带随机的小数部分：既是合法的参数，又是命令行里的标记，收尾时按它找。
  const mark = `8.${Math.floor(1e8 + Math.random() * 9e8)}`;
  const command = `echo started > started.txt; sleep ${mark}; echo finished > finished.txt; exit 3`;
  const kids: Child[] = [];
  let jobs: { dir: string; n: number } | undefined;
  t.after(async () => {
    for (const c of kids) if (alive(c)) spawnSync("taskkill", ["/PID", String(c.proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    if (jobs) await killJob(jobs.dir, jobs.n).catch(() => {});
    const script = `Get-CimInstance Win32_Process -Filter "CommandLine like '%${mark}%'" | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object { $_.ProcessId }`;
    const pids = (spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true }).stdout ?? "").split(/\s+/).filter((s) => /^\d+$/.test(s));
    if (pids.length > 0) spawnSync("taskkill", ["/F", "/T", ...pids.flatMap((p) => ["/PID", p])], { stdio: "ignore", windowsHide: true });
    await sleep(500);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const boot = async (): Promise<Child> => {
    const c = launch([pipe, dbPath, presets], CHILD_BASH, { CHILD_COMMAND: command });
    kids.push(c);
    await ready(c, pipe);
    return c;
  };
  const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> => {
    for (const end = Date.now() + ms; !(await ok()); await sleep(50)) assert.ok(Date.now() < end, `等了 ${ms} 毫秒，仍然没有：${what}`);
  };
  const historyOf = async (id: string) => ((await exchange(pipe, { op: "history", process: id })) ?? []).flatMap((r) => (r.type === "message" ? [r.message] : []));

  const first = await boot();
  let id = "";
  const sent = exchange(pipe, { op: "start", preset: "k", text: "跑一个命令" }, (p) => (id = p));
  await until("命令开始执行", () => existsSync(join(work, "started.txt")), 30_000).catch(async (e: Error) => {
    throw new Error(`${e.message}\n服务的标准错误：${first.stderr.join("")}\n进程的消息：${JSON.stringify(id === "" ? [] : await historyOf(id))}`);
  });
  assert.ok(id);
  // 和部署时 extras/gui/restart.ps1 的 Stop-Process -Force 一样：只结束服务进程，不连带它的进程树。
  // （上面那条随机测试用 taskkill /T，连命令一起结束，那是另一回事：命令成了没留下退出码的任务。）
  assert.ok(alive(first));
  await new Promise((resolve) => spawn("taskkill", ["/PID", String(first.proc.pid), "/F"], { stdio: "ignore", windowsHide: true }).on("close", resolve));
  await first.exit;
  await sent;

  // 服务死了。命令的任务文件在 <home>\.tau\extras\shell\<进程 ID>.<createdAt>，锁还被真正的 bash 占着。
  const db = openDb(dbPath);
  const p = loadProcess(db, id)!;
  db.close();
  assert.equal(p.phase.tag, "awaitingTool");
  jobs = { dir: jobDir(homedir(), id, p.createdAt), n: p.lastEffect };
  assert.deepEqual(probe(jobs.dir, jobs.n), { state: "running" }, "服务被硬杀以后命令还活着，锁还占着");
  await sleep(1000);
  assert.deepEqual(probe(jobs.dir, jobs.n), { state: "running" }, "不是一闪而过：一秒以后还是在跑");
  assert.equal(existsSync(join(work, "finished.txt")), false);

  // 重启：恢复把等待报成“被中断”，命令成了任务 n，对账接着看它。
  await boot();
  const notice = async () => (await historyOf(id)).filter((m) => m.role === "user" && m.tau?.jobs !== undefined);
  await until("任务结束的通知", async () => (await notice()).length > 0);
  const msgs = await historyOf(id);
  const text = (m: (typeof msgs)[number]): string => (typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join(""));
  const result = msgs.find((m) => m.role === "toolResult")!;
  assert.equal(text(result), interruptedJob(jobs.n));
  const notes = await notice();
  assert.equal(notes.length, 1, "每个任务恰好汇报一次");
  assert.deepEqual(notes[0]!.role === "user" ? notes[0]!.tau?.jobs?.map(({ ms: _ms, command, ...j }) => (assert.match(command, /sleep 8\.\d+/), j)) : undefined, [{ n: jobs.n, outcome: "exited", code: 3 }]);
  assert.match(text(notes[0]!), new RegExp(`^（任务 ${jobs.n} 结束：退出码 3，`));
  assert.equal(existsSync(join(work, "finished.txt")), true, "命令是跑完的，不是被杀的");
  const inspected = (await exchange(pipe, { op: "inspect", process: id }))!.find((r) => r.type === "process");
  assert.equal(inspected?.type === "process" ? inspected.process.jobs : "没有 process 回复", undefined, "通知以后进程记录里没有任务");
  await sleep(1500);
  assert.equal((await notice()).length, 1, "之后也没有重复的通知");
});
