// D117 第 3 步：执行器看任务、汇报、结束，和崩溃窗口。假的 JobHost、假的 Actions，不碰磁盘。
import "../home.ts";
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createExecutor } from "../../src/executor/executor.ts";
import type { Actions, Executor, JobHost } from "../../src/executor/executor.ts";
import type { AssistantMessage, Input, Message, PresetSnapshot, Process } from "../../src/kernel/types.ts";
import type { JobState } from "../../src/tools/jobs.ts";
import { loadProcess, loadSegment, openDb, putMail } from "../../src/store/db.ts";
import { handleNext, send, startProcess } from "../../src/store/inputs.ts";
import { allMessages, effectRows, fakeMemory, gated, mailbox, PRESET, say, settle, tempDb, tempDir, toolCall, use } from "./fixtures.ts";
import { res } from "../plain.ts";
import { assertStoreInvariants } from "./invariants.ts";

const BASH: PresetSnapshot = { ...PRESET, tools: ["bash", "read"] };
const key = (p: { id: string }, n: number) => `${p.id}#${n}`;

/** 假的 JobHost：`states` 是此刻磁盘上的判定，没设就是在跑。 */
function fakeHost(hold = false) {
  const states = new Map<string, JobState>();
  const probes: string[] = [];
  const kills: string[] = [];
  let sweeps = 0;
  const releases: (() => void)[] = [];
  const host: JobHost = {
    probe(p, n) {
      probes.push(key(p, n));
      return states.get(key(p, n)) ?? { state: "running" };
    },
    kill(p, n) {
      kills.push(key(p, n));
      return hold ? new Promise<void>((done) => releases.push(done)) : Promise.resolve();
    },
    output: (p, n) => ({ log: `C:\\logs\\${p.id}\\${n}.log`, tail: `tail-${n}` }),
    sweep: () => void sweeps++,
  };
  return { host, states, probes, kills, releases, sweeps: () => sweeps };
}

/** 模型回复按脚本给；`bash` 回“放手”：结果带 `job.running`；别的工具回 ok。 */
function actions(replies: AssistantMessage[], ended: number[] = []): Actions {
  return {
    async callModel() {
      const r = replies.shift();
      if (!r) throw new Error("脚本里没有更多的模型回复");
      return r;
    },
    async runTool(job, call) {
      if (call.name === "bash") return { ...res("[任务还在运行]"), job: { n: job.effect.n, state: "running", seen: 0 } };
      const gone = ended.shift();
      return gone === undefined ? res("ok") : { ...res("ok"), job: { n: gone, state: "ended" } };
    },
  };
}

interface Rig {
  db: DatabaseSync;
  memory: ReturnType<typeof fakeMemory>;
  exec: Executor;
  h: ReturnType<typeof fakeHost>;
  wakes: () => number;
}

function rig(t: TestContext, replies: AssistantMessage[], ended: number[] = [], tickMs = 3_600_000, hold = false, retryMs?: number): Rig {
  const db = tempDb(t);
  const h = fakeHost(hold);
  let wakes = 0;
  const exec = createExecutor(db, actions(replies, ended), h.host, () => void wakes++, tickMs, retryMs);
  t.after(() => exec.stop());
  return { db, memory: fakeMemory(), exec, h, wakes: () => wakes };
}

/** 起进程 p1，让它放手一个任务（n = 2），回到 idle(done)。返回记录。 */
async function withJob(r: Rig, replies?: { text: string }): Promise<Process> {
  startProcess(r.db, r.memory, "p1", BASH, replies?.text ?? "跑一下", 0);
  await settle(r.db, r.memory, r.exec);
  const p = loadProcess(r.db, "p1")!;
  assert.deepEqual(p.jobs?.map((j) => j.n), [2]);
  return p;
}

const jobMessages = (db: DatabaseSync, id: string): Message[] => allMessages(db, id).filter((m) => m.role === "user" && m.tau?.jobs !== undefined);

test("1. 工具结果带 job.running：记录里有任务；watch 以后 probe 被调到", async (t) => {
  const r = rig(t, [use(toolCall("c1", "bash", { command: "sleep 99" })), say("放手了")]);
  const p = await withJob(r);
  assert.equal(p.jobs?.[0]?.command, "sleep 99");
  assert.deepEqual(r.h.probes, []);
  r.exec.watch(p);
  r.exec.tick();
  assert.deepEqual(r.h.probes, ["p1#2"]);
  assert.deepEqual(mailbox(r.db), []);
  assert.equal(r.wakes(), 0);
});

test("2. exited：信箱里一条 jobResult，wake 被调，处理后任务没了、段里有通知；再判定不重复汇报", async (t) => {
  const r = rig(t, [use(toolCall("c1", "bash", { command: "exit 3" })), say("放手了"), say("收到")]);
  const p = await withJob(r);
  r.exec.watch(p);
  r.h.states.set("p1#2", { state: "exited", code: 3, at: 5000 });
  r.exec.tick();
  assert.deepEqual(mailbox(r.db), [{ id: "p1", input: { kind: "jobResult", job: 2, log: "C:\\logs\\p1\\2.log", outcome: { status: "exited", code: 3, tail: "tail-2", ms: 5000 } } }]);
  assert.equal(r.wakes(), 1);
  r.exec.tick();
  r.exec.tick();
  assert.equal(mailbox(r.db).length, 1);
  assert.equal(r.wakes(), 1);
  assert.deepEqual(r.h.probes, ["p1#2"]); // 汇报过的不再判定
  await settle(r.db, r.memory, r.exec);
  const after = loadProcess(r.db, "p1")!;
  assert.equal(after.jobs, undefined);
  const notes = jobMessages(r.db, "p1");
  assert.equal(notes.length, 1);
  assert.match(JSON.stringify(notes[0]), /任务 2 结束：退出码 3/);
  assert.deepEqual(notes[0]?.role === "user" && notes[0].tau?.jobs, [{ n: 2, command: "exit 3", outcome: "exited", code: 3, ms: 5000 }]);
  r.exec.watch(after); // 记录里没有了：表里的条目删掉
  r.exec.tick();
  assert.equal(r.wakes(), 1);
  assert.equal(r.h.probes.length, 1);
  assertStoreInvariants(r.db);
});

test("3. lost 没标 stopping 报 lost；标了 stopping：kill 只调一次，lost 以后报 stopped", async (t) => {
  const a = rig(t, [use(toolCall("c1", "bash", { command: "x" })), say("放手了"), say("收到")]);
  const pa = await withJob(a);
  a.exec.watch(pa);
  a.h.states.set("p1#2", { state: "lost" });
  a.exec.tick();
  assert.deepEqual(mailbox(a.db).map((m) => m.input), [{ kind: "jobResult", job: 2, log: "C:\\logs\\p1\\2.log", outcome: { status: "lost" } }]);
  assert.deepEqual(a.h.kills, []);

  const b = rig(t, [use(toolCall("c1", "bash", { command: "x" })), say("放手了"), say("收到")]);
  const pb = await withJob(b);
  b.exec.watch(pb);
  assert.deepEqual(b.h.kills, []);
  send(b.db, "p1", { kind: "jobStop", job: 2 });
  const stopped = handleNext(b.db, b.memory, 0)!.process;
  assert.equal(stopped.jobs?.[0]?.stopping, true);
  b.exec.watch(stopped);
  b.exec.watch(stopped);
  assert.deepEqual(b.h.kills, ["p1#2"]);
  b.exec.tick();
  assert.deepEqual(mailbox(b.db), []); // 还在跑：不汇报
  b.h.states.set("p1#2", { state: "lost" });
  b.exec.tick();
  const [mail] = mailbox(b.db);
  assert.equal(mail?.input.kind === "jobResult" && mail.input.outcome.status, "stopped");
  assert.deepEqual(mail?.input.kind === "jobResult" && mail.input.outcome.status === "stopped" && mail.input.outcome.tail, "tail-2");
  assert.deepEqual(b.h.kills, ["p1#2"]);
});

/** 起进程 p1，让它的 bash 调用发出（effects 里 pending），不让它被领走。 */
function pendingBash(r: Rig): void {
  startProcess(r.db, r.memory, "p1", BASH, "跑", 0);
  handleNext(r.db, r.memory, 0);
  putMail(r.db, "p1", { kind: "modelResult", n: 1, outcome: { status: "ok", message: use(toolCall("c1", "bash", { command: "sleep 9" })) } });
  handleNext(r.db, r.memory, 0);
  assert.deepEqual(effectRows(r.db), [{ id: "p1", n: 2, status: "pending" }]);
}

test("4. 停止时命令还没启动：规则 3 记了任务，磁盘上什么都没有，汇报 stopped", async (t) => {
  const r = rig(t, []);
  pendingBash(r);
  send(r.db, "p1", { kind: "stop" });
  const p = handleNext(r.db, r.memory, 0)!.process;
  assert.deepEqual(p.jobs?.map((j) => [j.n, j.stopping]), [[2, true]]);
  assert.deepEqual(effectRows(r.db), []);
  r.exec.watch(p);
  assert.deepEqual(r.h.kills, ["p1#2"]); // 磁盘上没有它：真的 host 的 kill 什么都不杀
  r.h.states.set("p1#2", { state: "lost" });
  r.exec.tick();
  const [mail] = mailbox(r.db);
  assert.equal(mail?.input.kind === "jobResult" && mail.input.outcome.status, "stopped");
  handleNext(r.db, r.memory, 0);
  assert.equal(loadProcess(r.db, "p1")?.jobs, undefined);
  assert.equal(jobMessages(r.db, "p1").length, 1);
  assert.deepEqual(loadProcess(r.db, "p1")?.phase, { tag: "idle", ended: "stopped" }); // 不叫醒
});

test("5. 汇报的事务里编号已不在 jobs 里（带 ended 的结果先到）：不放进信箱", async (t) => {
  const r = rig(t, [use(toolCall("c1", "bash", { command: "x" })), say("放手了"), use(toolCall("c2", "read", { path: "a" })), say("看过了")], [2]);
  const p = await withJob(r);
  r.exec.watch(p); // 表里是旧记录
  send(r.db, "p1", { kind: "letter", letter: { from: { kind: "user" }, content: [{ type: "text", text: "再看看" }], hops: 0 } });
  await settle(r.db, r.memory, r.exec);
  assert.equal(loadProcess(r.db, "p1")?.jobs, undefined);
  r.h.states.set("p1#2", { state: "exited", code: 0, at: 1 });
  r.exec.tick();
  assert.deepEqual(mailbox(r.db), []);
  assert.equal(r.wakes(), 0);
  r.exec.tick();
  assert.deepEqual(r.h.probes, ["p1#2"]); // 已经从表里删了
});

test("6. 记录里没有了的任务：不再看，kill 没被调", async (t) => {
  const r = rig(t, [use(toolCall("c1", "bash", { command: "x" })), say("放手了")]);
  const p = await withJob(r);
  r.exec.watch(p);
  const { jobs: _, ...bare } = p;
  r.exec.watch(bare);
  r.h.states.set("p1#2", { state: "lost" });
  r.exec.tick();
  assert.deepEqual(r.h.probes, []);
  assert.deepEqual(r.h.kills, []);
  assert.deepEqual(mailbox(r.db), []);
});

/** 同一个库文件上的一次“服务生命”：打开库，建执行器。`crash` 关掉句柄，不收尾。 */
function life(path: string, dbs: DatabaseSync[], h: ReturnType<typeof fakeHost>, replies: AssistantMessage[], gate?: Actions) {
  const db = openDb(path);
  dbs.push(db);
  let wakes = 0;
  const exec = createExecutor(db, gate ?? actions(replies), h.host, () => void wakes++, 3_600_000);
  return { db, exec, wakes: () => wakes };
}

test("7a. 任务在 jobs 里、jobResult 提交之前崩溃：重建以后汇报一次", async (t) => {
  const dbs: DatabaseSync[] = [];
  const path = join(tempDir(t, dbs), "tau.db");
  const memory = fakeMemory();
  const h1 = fakeHost();
  const one = life(path, dbs, h1, [use(toolCall("c1", "bash", { command: "x" })), say("放手了"), say("收到")]);
  t.after(() => one.exec.stop());
  startProcess(one.db, memory, "p1", BASH, "跑", 0);
  await settle(one.db, memory, one.exec);
  one.exec.watch(loadProcess(one.db, "p1")!);
  h1.states.set("p1#2", { state: "exited", code: 0, at: 9 });
  h1.host.output = () => {
    throw new Error("崩溃");
  };
  assert.throws(() => one.exec.tick(), /崩溃/);
  assert.deepEqual(mailbox(one.db), []); // 事务回滚
  one.db.close();
  const h2 = fakeHost();
  h2.states.set("p1#2", { state: "exited", code: 0, at: 9 });
  const two = life(path, dbs, h2, [say("收到")]);
  t.after(() => two.exec.stop());
  two.exec.watch(loadProcess(two.db, "p1")!);
  two.exec.tick();
  two.exec.tick();
  assert.equal(mailbox(two.db).length, 1);
  await settle(two.db, memory, two.exec);
  assert.equal(jobMessages(two.db, "p1").length, 1);
  assert.equal(loadProcess(two.db, "p1")?.jobs, undefined);
  assertStoreInvariants(two.db);
});

test("7b. jobResult 提交之后、处理之前崩溃：重建以后信箱里的被处理，只有一条通知", async (t) => {
  const dbs: DatabaseSync[] = [];
  const path = join(tempDir(t, dbs), "tau.db");
  const memory = fakeMemory();
  const h1 = fakeHost();
  const one = life(path, dbs, h1, [use(toolCall("c1", "bash", { command: "x" })), say("放手了")]);
  t.after(() => one.exec.stop());
  startProcess(one.db, memory, "p1", BASH, "跑", 0);
  await settle(one.db, memory, one.exec);
  one.exec.watch(loadProcess(one.db, "p1")!);
  h1.states.set("p1#2", { state: "exited", code: 4, at: 9 });
  one.exec.tick();
  assert.equal(mailbox(one.db).length, 1);
  one.db.close();
  // 重建：任务还在 jobs 里（信还没处理），新的执行器再汇报一次；规则 4 丢弃第二条。
  const h2 = fakeHost();
  h2.states.set("p1#2", { state: "exited", code: 4, at: 9 });
  const two = life(path, dbs, h2, [say("收到")]);
  t.after(() => two.exec.stop());
  two.exec.watch(loadProcess(two.db, "p1")!);
  two.exec.tick();
  assert.equal(mailbox(two.db).length, 2);
  await settle(two.db, memory, two.exec);
  assert.equal(jobMessages(two.db, "p1").length, 1);
  assert.equal(loadProcess(two.db, "p1")?.jobs, undefined);
  assert.deepEqual(mailbox(two.db), []);
  assertStoreInvariants(two.db);
});

test("7c. 停止的输入还在信箱里时崩溃：running 行变 interrupted 排在 stop 后面，任务被记下、被汇报，恰好一条通知", async (t) => {
  const dbs: DatabaseSync[] = [];
  const path = join(tempDir(t, dbs), "tau.db");
  const memory = fakeMemory();
  const h1 = fakeHost();
  const stuck = gated(() => say("x"), () => res("不会完成"));
  const one = life(path, dbs, h1, [], stuck);
  t.after(() => one.exec.stop());
  startProcess(one.db, memory, "p1", BASH, "跑", 0);
  handleNext(one.db, memory, 0);
  putMail(one.db, "p1", { kind: "modelResult", n: 1, outcome: { status: "ok", message: use(toolCall("c1", "bash", { command: "x" })) } });
  handleNext(one.db, memory, 0);
  void one.exec.startNext();
  assert.deepEqual(effectRows(one.db), [{ id: "p1", n: 2, status: "running" }]);
  send(one.db, "p1", { kind: "stop" });
  one.db.close();
  const h2 = fakeHost();
  const two = life(path, dbs, h2, [say("不会用到")]);
  t.after(() => two.exec.stop());
  assert.deepEqual(mailbox(two.db).map((m) => m.input.kind === "toolResult" ? "interrupted" : m.input.kind), ["stop", "interrupted"]);
  handleNext(two.db, memory, 0);
  const p = loadProcess(two.db, "p1")!;
  assert.deepEqual(p.jobs?.map((j) => [j.n, j.stopping]), [[2, true]]);
  while (handleNext(two.db, memory, 0));
  two.exec.watch(loadProcess(two.db, "p1")!);
  assert.deepEqual(h2.kills, ["p1#2"]);
  h2.states.set("p1#2", { state: "lost" });
  two.exec.tick();
  two.exec.tick();
  await settle(two.db, memory, two.exec);
  assert.equal(jobMessages(two.db, "p1").length, 1);
  assert.equal(loadProcess(two.db, "p1")?.jobs, undefined);
  assert.deepEqual(loadProcess(two.db, "p1")?.phase, { tag: "idle", ended: "stopped" });
  assertStoreInvariants(two.db);
});

test("8. 定时器：看着任务时每个间隔判定一次，表空了就停；ready 清理", async (t) => {
  const r = rig(t, [use(toolCall("c1", "bash", { command: "x" })), say("放手了"), say("收到")], [], 15);
  const p = await withJob(r);
  r.exec.watch(p);
  await new Promise((done) => setTimeout(done, 200));
  assert.ok(r.h.probes.length >= 3, `定时器没有按间隔判定：${r.h.probes.length} 次`);
  r.h.states.set("p1#2", { state: "exited", code: 0, at: 1 });
  const deadline = Date.now() + 5000;
  while (mailbox(r.db).length === 0 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 10));
  assert.equal(mailbox(r.db).length, 1); // 定时器自己汇报
  assert.equal(r.wakes(), 1);
  await settle(r.db, r.memory, r.exec);
  r.exec.watch(loadProcess(r.db, "p1")!); // 表空了
  const seen = r.h.probes.length;
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(r.h.probes.length, seen, "表空了定时器还在判定");
  assert.equal(r.h.sweeps(), 0);
  r.exec.ready();
  assert.equal(r.h.sweeps(), 1);
});

test("8b. ready：先判定一轮，再清理（清理时已退出的任务的 jobResult 必须已在信箱里）", async (t) => {
  const r = rig(t, [use(toolCall("c1", "bash", { command: "x" })), say("放手了")]);
  const p = await withJob(r);
  r.exec.watch(p);
  r.h.states.set("p1#2", { state: "exited", code: 0, at: 1 });
  let seenAtSweep = -1;
  r.h.host.sweep = () => void (seenAtSweep = mailbox(r.db).length);
  r.exec.ready();
  assert.equal(seenAtSweep, 1);
});

test("8c. stop 以后：watch 不起定时器，probe 不被调，ready 不动", async (t) => {
  const r = rig(t, [use(toolCall("c1", "bash", { command: "x" })), say("放手了")], [], 10);
  const p = await withJob(r);
  r.exec.stop();
  r.exec.watch(p);
  await new Promise((done) => setTimeout(done, 80));
  r.exec.tick();
  r.exec.ready();
  assert.deepEqual(r.h.probes, []);
  assert.equal(r.h.sweeps(), 0);
});

test("9. 标着 stopping 的任务还在跑：间隔到了再结束一次；间隔没到、上一次没返回时不调", async (t) => {
  const r = rig(t, [use(toolCall("c1", "bash", { command: "x" })), say("放手了")], [], 3_600_000, true, 60);
  const p = await withJob(r);
  r.exec.watch(p);
  send(r.db, "p1", { kind: "jobStop", job: 2 });
  const stopped = handleNext(r.db, r.memory, 0)!.process;
  r.exec.watch(stopped);
  assert.deepEqual(r.h.kills, ["p1#2"]);
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
  r.exec.tick(); // 间隔没到
  assert.equal(r.h.kills.length, 1);
  await pause(90);
  r.exec.tick(); // 间隔到了，但上一次 kill 还没返回
  assert.equal(r.h.kills.length, 1);
  r.h.releases.splice(0).forEach((f) => f());
  await pause(0);
  r.exec.tick(); // 返回了，间隔也到了：再结束一次
  assert.equal(r.h.kills.length, 2);
  r.exec.tick(); // 刚试过，间隔又没到了
  assert.equal(r.h.kills.length, 2);
  r.h.releases.splice(0).forEach((f) => f());
  await pause(0);
  r.exec.watch(stopped); // watch 不重复调
  assert.equal(r.h.kills.length, 2);
  // 没标 stopping 的任务一直不会被结束
  const n = rig(t, [use(toolCall("c1", "bash", { command: "x" })), say("放手了")], [], 3_600_000, false, 0);
  n.exec.watch(await withJob(n));
  n.exec.tick();
  n.exec.tick();
  assert.deepEqual(n.h.kills, []);
});
