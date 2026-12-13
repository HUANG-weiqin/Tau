// D117 第 1 步：任务的纯函数部分。`jobs`、`turn.notices`、`jobResult`、工具结果的 `job`，和别处认通知的地方。
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { NOTICE_LOG_MAX_BYTES, NOTICE_TAIL_MAX_BYTES, NOTICES_TAIL_BYTES, noticeText } from "../../src/kernel/notice.ts";
import { buildContext, HANDOFF_HEADER } from "../../src/kernel/context.ts";
import { briefBlock, briefLines } from "../../src/kernel/brief.ts";
import { decide, effectOf, fork, hurried, INTERRUPTED, interruptedJob, SKIPPED, stoppedJob } from "../../src/kernel/decide.ts";
import { handoffThreshold, JOB_COMMAND_MAX_BYTES, JOBS_MAX, MESSAGE_MAX_BYTES, STEPS_PER_TURN, utf8Bytes } from "../../src/kernel/derive.ts";
import { observe } from "../../src/kernel/observe.ts";
import { textContent } from "../../src/kernel/types.ts";
import type { Input, Job, Message, JobOutcome, JobReport, Notice, Process } from "../../src/kernel/types.ts";
import { userEntries } from "../../src/kernel/users.ts";
import { assistant, call, current, env, feed, letter, letterInput, modelInterrupted, preset, processLetter, reply, stopInput, textOf, toolDone, userInput, world } from "./helpers.ts";
import type { World } from "./helpers.ts";

const P = preset({ contextWindow: 100_000 });
const LOW = 1_000;

const bash = (id: string, command = "sleep 100") => call(id, "bash", { command });
const toolJob = (n: number, text: string, job?: JobReport, isError = false): Input => ({ kind: "toolResult", n, outcome: { status: "ok", content: { content: textContent(text), isError }, ...(job === undefined ? {} : { job }) } });
const running = (n: number, seen = 0): JobReport => ({ n, state: "running", seen });
const ended = (n: number): JobReport => ({ n, state: "ended" });
const exited = (job: number, code = 0, tail = "", log = `L${job}.log`, ms = 4_000): Input => ({ kind: "jobResult", job, log, outcome: { status: "exited", code, ms, tail } });
const jobsOf = (w: World): Job[] | undefined => w.p.jobs;
const turnOf = (w: World) => (w.p.phase.tag === "idle" ? undefined : w.p.phase.turn);
/** 消息上内核写的 tau（助手消息没有）。 */
const tauOf = (m: Message): object | undefined => (m.role === "assistant" ? undefined : m.tau);
/** 用户消息的 tau.jobs（通知）。 */
const noticeJobs = (m: Message) => (m.role === "user" ? m.tau?.jobs : undefined);
const lastTau = (w: World) => tauOf(current(w).at(-1)!);

/** 一轮开始，模型调用 bash，bash 放手：停在 awaitingModel，任务 n 在 `jobs` 里。返回 n。 */
function releaseJob(w: World, command = "sleep 100", id = "c1"): number {
  feed(w, userInput("跑一个慢命令"), env(500));
  reply(w, assistant({ usage: LOW, calls: [bash(id, command)] }), env(1_000));
  const n = w.p.lastEffect;
  feed(w, toolJob(n, "放手了", running(n, 5)), env(2_000));
  return n;
}

/** 放手以后这一轮正常结束，进程 idle。 */
function idleWithJob(w: World = world(P, env(0))): { w: World; n: number } {
  const n = releaseJob(w);
  reply(w, assistant({ usage: LOW, text: "等通知" }), env(3_000));
  assert.deepEqual(w.p.phase, { tag: "idle", ended: "done" });
  return { w, n };
}

/** 放手以后，模型又调用了一个工具（`job_wait`），进程在等它。 */
function waitingTool(w: World = world(P, env(0))): { w: World; n: number } {
  const n = releaseJob(w);
  reply(w, assistant({ usage: LOW, calls: [call("c2", "job_wait", { job: n })] }), env(3_000));
  assert.equal(w.p.phase.tag, "awaitingTool");
  return { w, n };
}

describe("规则 1：放手", () => {
  test("bash 的结果带 running：记进 jobs，startedAt 取发出副作用的时刻，结果消息带 tau.job", () => {
    const w = world(P, env(0));
    const n = releaseJob(w, "sleep 100");
    assert.deepEqual(jobsOf(w), [{ n, command: "sleep 100", startedAt: 1_000, seen: 5 }]);
    const result = current(w).find((m) => m.role === "toolResult")!;
    assert.deepEqual(result.tau, { job: { n, state: "running", own: true } });
    assert.equal(w.p.phase.tag, "awaitingModel", "照旧走完工具结果的其余逻辑");
  });

  test("调用名写成 functions.bash:0 也认", () => {
    const w = world(P, env(0));
    feed(w, userInput("跑"), env(500));
    reply(w, assistant({ usage: LOW, calls: [call("c1", "functions.bash:0", { command: "ls" })] }), env(1_000));
    const n = w.p.lastEffect;
    feed(w, toolJob(n, "放手了", running(n)), env(2_000));
    assert.deepEqual(jobsOf(w), [{ n, command: "ls", startedAt: 1_000, seen: 0 }]);
  });

  test("命令按码点截到 JOB_COMMAND_MAX_BYTES 字节，截了加 …（也算在内）", () => {
    const w = world(P, env(0));
    releaseJob(w, "中".repeat(200));
    const command = jobsOf(w)![0]!.command;
    assert.equal(utf8Bytes(command), JOB_COMMAND_MAX_BYTES);
    assert.equal(command, "中".repeat(99) + "…");
    const w2 = world(P, env(0));
    releaseJob(w2, "x".repeat(JOB_COMMAND_MAX_BYTES));
    assert.equal(jobsOf(w2)![0]!.command, "x".repeat(JOB_COMMAND_MAX_BYTES), "刚好放得下：不截");
    const w3 = world(P, env(0));
    releaseJob(w3, "😀".repeat(100));
    assert.ok(utf8Bytes(jobsOf(w3)![0]!.command) <= JOB_COMMAND_MAX_BYTES);
    assert.ok(jobsOf(w3)![0]!.command.endsWith("…"));
  });

  test("命令参数转不成字符串：命令记空串；数字照 fixArgs 转成字符串", () => {
    const w = world(P, env(0));
    feed(w, userInput("跑"), env(500));
    reply(w, assistant({ usage: LOW, calls: [call("c1", "bash", { command: { a: 1 } as never })] }), env(1_000));
    const n = w.p.lastEffect;
    feed(w, toolJob(n, "放手了", running(n)), env(2_000));
    assert.equal(jobsOf(w)![0]!.command, "");
  });

  test("记下的命令和执行器跑的是同一条：cmd 当作 command，cwd 变成前面的 cd（fixArgs）", () => {
    const run = (args: Record<string, string | number>): string => {
      const w = world(P, env(0));
      feed(w, userInput("跑"), env(500));
      reply(w, assistant({ usage: LOW, calls: [call("c1", "bash", args)] }), env(1_000));
      const n = w.p.lastEffect;
      feed(w, toolJob(n, "放手了", running(n)), env(2_000));
      return jobsOf(w)![0]!.command;
    };
    assert.equal(run({ cmd: "sleep 9" }), "sleep 9");
    assert.equal(run({ script: "sleep 9" }), "sleep 9");
    assert.equal(run({ command: "ls", cwd: "sub" }), "cd -- 'sub' || exit\nls");
    // 参数不合格：这次调用不会启动命令，记空串
    assert.equal(run({ command: "ls", bogus: 1 }), "");
  });

  test("等 bash 时 stop：记下的命令也是修好的那条", () => {
    const w = world(P, env(0));
    feed(w, userInput("跑"), env(500));
    reply(w, assistant({ usage: LOW, calls: [call("c1", "bash", { cmd: "make", workdir: "d" })] }), env(1_000));
    feed(w, stopInput(), env(5_000));
    assert.equal(jobsOf(w)![0]!.command, "cd -- 'd' || exit\nmake");
  });

  test("n 已经在 jobs 里：只更新 seen，别的不动；结果消息带 tau.job", () => {
    const { w, n } = waitingTool();
    feed(w, toolJob(w.p.lastEffect, "新输出", running(n, 77)), env(4_000));
    assert.deepEqual(jobsOf(w), [{ n, command: "sleep 100", startedAt: 1_000, seen: 77 }]);
    assert.deepEqual(current(w).filter((m) => m.role === "toolResult").at(-1)!.tau, { job: { n, state: "running" } });
  });

  test("不认的情形：n 不是这次副作用的编号、调用不是 bash、n 不在 jobs 里的 job_wait", () => {
    // n 对不上
    const a = world(P, env(0));
    feed(a, userInput("跑"));
    reply(a, assistant({ usage: LOW, calls: [bash("c1")] }));
    feed(a, toolJob(a.p.lastEffect, "x", running(a.p.lastEffect + 5)));
    assert.equal(jobsOf(a), undefined);
    assert.ok(!("jobs" in a.p));
    assert.equal(current(a).find((m) => m.role === "toolResult")!.tau, undefined);
    // 调用不是 bash
    const b = world(P, env(0));
    feed(b, userInput("读"));
    reply(b, assistant({ usage: LOW, calls: [call("c1", "read")] }));
    feed(b, toolJob(b.p.lastEffect, "x", running(b.p.lastEffect)));
    assert.ok(!("jobs" in b.p));
    assert.equal(current(b).find((m) => m.role === "toolResult")!.tau, undefined);
    // 预设里没有 bash：名字叫 bash 也不认
    const c = world(preset({ tools: ["read"] }), env(0));
    feed(c, userInput("跑"));
    reply(c, assistant({ usage: LOW, calls: [bash("c1")] }));
    feed(c, toolJob(c.p.lastEffect, "x", running(c.p.lastEffect)));
    assert.ok(!("jobs" in c.p));
    // job_wait 带来不认识的任务
    const d = world(P, env(0));
    feed(d, userInput("等"));
    reply(d, assistant({ usage: LOW, calls: [call("c1", "job_wait", { job: 3 })] }));
    feed(d, toolJob(d.p.lastEffect, "x", running(3)));
    assert.ok(!("jobs" in d.p));
    assert.equal(current(d).find((m) => m.role === "toolResult")!.tau, undefined);
  });

  test("多个调用：只认第一个待执行的调用，后面的 bash 照旧排队", () => {
    const w = world(P, env(0));
    feed(w, userInput("跑"), env(500));
    reply(w, assistant({ usage: LOW, calls: [bash("c1", "a"), bash("c2", "b")] }), env(1_000));
    const n1 = w.p.lastEffect;
    feed(w, toolJob(n1, "放手了", running(n1)), env(2_000));
    assert.equal(w.p.phase.tag, "awaitingTool");
    const n2 = w.p.lastEffect;
    feed(w, toolJob(n2, "放手了", running(n2)), env(3_000));
    assert.deepEqual(jobsOf(w)!.map((j) => [j.n, j.command, j.startedAt]), [[n1, "a", 1_000], [n2, "b", 2_000]]);
  });
});

describe("规则 2：结束", () => {
  test("带 ended：从 jobs 拿掉（空了就删键），结果消息带 tau.job ended", () => {
    const { w, n } = waitingTool();
    feed(w, toolJob(w.p.lastEffect, "退出码 0", ended(n)), env(4_000));
    assert.ok(!("jobs" in w.p));
    assert.deepEqual(current(w).filter((m) => m.role === "toolResult").at(-1)!.tau, { job: { n, state: "ended" } });
  });

  test("jobs 里还有别的任务：只拿掉这一个", () => {
    const w = world(P, env(0));
    const a = releaseJob(w, "a", "c1");
    reply(w, assistant({ usage: LOW, calls: [bash("c2", "b")] }), env(3_000));
    const b = w.p.lastEffect;
    feed(w, toolJob(b, "放手了", running(b)), env(4_000));
    reply(w, assistant({ usage: LOW, calls: [call("c3", "job_wait", { job: a })] }), env(5_000));
    feed(w, toolJob(w.p.lastEffect, "结束了", ended(a)), env(6_000));
    assert.deepEqual(jobsOf(w)!.map((j) => j.n), [b]);
  });

  test("turn.notices 里同一个 n 的通知也拿掉：调用的结果先到，通知没有写进段", () => {
    const { w, n } = waitingTool();
    feed(w, exited(n, 0, "好"), env(3_500));
    assert.equal(turnOf(w)!.notices!.length, 1);
    feed(w, toolJob(w.p.lastEffect, "退出码 0", ended(n)), env(4_000));
    assert.ok(!("notices" in turnOf(w)!));
    assert.ok(!("jobs" in w.p));
    assert.ok(!current(w).some((m) => m.role === "user" && m.tau?.jobs !== undefined), "通知没有写进段");
    assert.deepEqual(current(w).filter((m) => m.role === "toolResult").at(-1)!.tau, { job: { n, state: "ended" } }, "n 在 turn.notices 里也写 tau.job");
  });

  test("两个顺序最后状态一致：jobResult 先到，和调用的结果先到", () => {
    const run = (jobFirst: boolean): World => {
      const { w, n } = waitingTool();
      const result = toolJob(w.p.lastEffect, "退出码 0", ended(n));
      if (jobFirst) {
        feed(w, exited(n), env(4_000));
        feed(w, result, env(4_000));
      } else {
        feed(w, result, env(4_000));
        feed(w, exited(n), env(4_000));
      }
      return w;
    };
    const a = run(true);
    const b = run(false);
    assert.deepEqual(a.p, b.p);
    assert.deepEqual(current(a), current(b), "整个段一样，tau 也一样");
    assert.ok(!("jobs" in a.p));
    assert.ok(!current(a).some((m) => m.role === "user" && m.tau?.jobs !== undefined), "任务只汇报一次：调用的结果已经带了它");
  });
});

describe("规则 3：等待被打断", () => {
  test("等的是 bash：先记成任务，再以出错结束；补的结果是新的固定文字，tau 带 job", () => {
    const w = world(P, env(0));
    feed(w, userInput("跑"), env(500));
    reply(w, assistant({ usage: LOW, calls: [bash("c1", "make all"), call("c2", "read")] }), env(1_000));
    const n = w.p.lastEffect;
    feed(w, { kind: "toolResult", n, outcome: { status: "interrupted" } }, env(9_000));
    assert.deepEqual(w.p.phase, { tag: "idle", ended: { error: "服务重启，工具被中断" } });
    assert.deepEqual(jobsOf(w), [{ n, command: "make all", startedAt: 1_000, seen: 0 }]);
    const [first, second] = current(w).filter((m) => m.role === "toolResult");
    assert.equal(textOf(first!), interruptedJob(n));
    assert.equal(textOf(first!), `等待被打断：服务重启了。命令可能还在运行，它现在是任务 ${n}。查明结果以后会通知你。`);
    assert.deepEqual(first!.tau, { filled: "interrupted", job: { n, state: "running", own: true } });
    assert.equal(textOf(second!), SKIPPED);
    assert.deepEqual(second!.tau, { filled: "skipped" });
  });

  test("等的不是 bash：一切照旧", () => {
    const w = world(P, env(0));
    feed(w, userInput("读"));
    reply(w, assistant({ usage: LOW, calls: [call("c1", "read")] }));
    feed(w, { kind: "toolResult", n: w.p.lastEffect, outcome: { status: "interrupted" } });
    assert.ok(!("jobs" in w.p));
    const r = current(w).find((m) => m.role === "toolResult")!;
    assert.equal(textOf(r), INTERRUPTED);
    assert.deepEqual(r.tau, { filled: "interrupted" });
  });

  test("之后寄来这个任务的 jobResult：进程是出错结束的，通知只记进段", () => {
    const w = world(P, env(0));
    feed(w, userInput("跑"), env(500));
    reply(w, assistant({ usage: LOW, calls: [bash("c1")] }), env(1_000));
    const n = w.p.lastEffect;
    feed(w, { kind: "toolResult", n, outcome: { status: "interrupted" } }, env(2_000));
    const before = w.p.lastEffect;
    feed(w, exited(n, 3, "炸了"), env(60_000));
    assert.ok(!("jobs" in w.p));
    assert.equal(w.p.lastEffect, before);
    assert.deepEqual(w.p.phase, { tag: "idle", ended: { error: "服务重启，工具被中断" } });
    assert.deepEqual(lastTau(w), { letters: [], jobs: [{ n, command: "sleep 100", outcome: "exited", code: 3, ms: 4_000 }] });
  });
});

describe("规则 4：不在 jobs 里的 jobResult 丢弃", () => {
  test("三个阶段，进程记录和段都不变", () => {
    for (const make of [() => world(P, env(0)), () => idleWithJob().w, () => { const w = world(P, env(0)); feed(w, userInput("你好")); return w; }, () => { const w = world(P, env(0)); feed(w, userInput("你好")); reply(w, assistant({ usage: LOW, calls: [call("c1")] })); return w; }]) {
      const w = make();
      const seg = current(w);
      const r = decide(w.p, seg, exited(999), env(70_000));
      assert.equal(r.process, w.p);
      assert.deepEqual(r.append, []);
      assert.deepEqual(r.out, []);
    }
  });

  test("汇报过一次以后，再来一次被丢弃", () => {
    const { w, n } = idleWithJob();
    feed(w, exited(n), env(5_000));
    const seg = current(w);
    const p = w.p;
    const r = decide(p, seg, exited(n), env(6_000));
    assert.equal(r.process, p);
    assert.deepEqual(r.append, []);
  });
});

describe("规则 5：jobResult", () => {
  test("进程在等模型：加到 turn.notices 末尾，别的都不动", () => {
    const w = world(P, env(0));
    const a = releaseJob(w, "a", "c1");
    reply(w, assistant({ usage: LOW, calls: [bash("c2", "b")] }), env(3_000));
    const b = w.p.lastEffect;
    feed(w, toolJob(b, "放手了", running(b)), env(4_000));
    assert.equal(w.p.phase.tag, "awaitingModel");
    const before = w.p;
    const eff = effectOf(w.p, current(w));
    feed(w, exited(b, 1, "错"), env(9_000));
    feed(w, { kind: "jobResult", job: a, log: "A.log", outcome: { status: "lost" } }, env(9_500));
    assert.ok(!("jobs" in w.p));
    assert.equal(w.p.since, before.since);
    assert.equal(w.p.lastEffect, before.lastEffect);
    assert.deepEqual(effectOf(w.p, current(w)), eff);
    const notices: Notice[] = [
      { n: b, command: "b", log: `L${b}.log`, outcome: { status: "exited", code: 1, ms: 4_000, tail: "错" } },
      { n: a, command: "a", log: "A.log", outcome: { status: "lost" } },
    ];
    assert.deepEqual(turnOf(w)!.notices, notices);
  });

  test("进程在等工具：同样排队", () => {
    const { w, n } = waitingTool();
    const since = w.p.since;
    feed(w, exited(n, 0, "好"), env(8_000));
    assert.equal(w.p.phase.tag, "awaitingTool");
    assert.equal(w.p.since, since);
    assert.equal(turnOf(w)!.notices!.length, 1);
    assert.ok(!("jobs" in w.p));
  });

  test("idle、上一轮正常结束：通知写进段，开新一轮（没有 replyTo，hops 为 0）", () => {
    const { w, n } = idleWithJob();
    const lastEffect = w.p.lastEffect;
    feed(w, exited(n, 0, "全部通过"), env(50_000));
    assert.equal(w.p.phase.tag, "awaitingModel");
    assert.deepEqual(turnOf(w), { steps: 1, queued: [], hops: 0, replyTo: [] });
    assert.equal(w.p.lastEffect, lastEffect + 1);
    assert.equal(w.p.since, 50_000);
    assert.ok(!("jobs" in w.p));
    const m = current(w).at(-1)!;
    assert.equal(m.role, "user");
    assert.equal(textOf(m), noticeText({ n, command: "sleep 100", log: `L${n}.log`, outcome: { status: "exited", code: 0, ms: 4_000, tail: "全部通过" } }));
    assert.deepEqual(tauOf(m), { letters: [], jobs: [{ n, command: "sleep 100", outcome: "exited", code: 0, ms: 4_000 }] });
    assert.equal(typeof m.content, "string");
    assert.deepEqual(effectOf(w.p, current(w)), { kind: "callModel", n: lastEffect + 1, purpose: "turn" });
  });

  test("idle、进程还没跑过一轮（ended 缺省）：同样叫醒", () => {
    const w = world(P, env(0));
    w.p = { ...w.p, jobs: [{ n: 4, command: "x", startedAt: 0, seen: 0 }] };
    feed(w, exited(4), env(1_000));
    assert.equal(w.p.phase.tag, "awaitingModel");
    assert.equal(current(w).length, 1);
  });

  test("idle、被停止：通知写进段，阶段、since、lastEffect 都不动；下一封信照旧带上一轮的说明", () => {
    const w = world(P, env(0));
    const n = releaseJob(w);
    feed(w, stopInput(), env(4_000));
    assert.deepEqual(w.p.phase, { tag: "idle", ended: "stopped" });
    const { since, lastEffect } = w.p;
    feed(w, exited(n, 0, "好"), env(9_000));
    assert.deepEqual(w.p.phase, { tag: "idle", ended: "stopped" });
    assert.equal(w.p.since, since);
    assert.equal(w.p.lastEffect, lastEffect);
    assert.ok(!("jobs" in w.p));
    assert.equal(noticeJobs(current(w).at(-1)!)?.[0]?.n, n);
    feed(w, userInput("接着"), env(10_000));
    assert.ok(textOf(current(w).at(-1)!).startsWith("（上一轮被停止。"));
  });

  test("idle、出错结束：只记进段，不叫醒", () => {
    const w = world(P, env(0));
    feed(w, userInput("跑"), env(500));
    reply(w, assistant({ usage: LOW, calls: [bash("c1")] }), env(1_000));
    const n = w.p.lastEffect;
    feed(w, toolJob(n, "放手了", running(n)), env(2_000));
    feed(w, modelInterrupted(w.p.lastEffect), env(3_000));
    assert.equal(w.p.phase.tag, "idle");
    const phase = w.p.phase;
    feed(w, exited(n, 2), env(9_000));
    assert.deepEqual(w.p.phase, phase);
    assert.equal(noticeJobs(current(w).at(-1)!)?.[0]?.code, 2);
  });
});

/** 一轮停在步数用完的前一步：下一个工具结果到安全点时 `steps >= STEPS_PER_TURN`。 */
function nearStepLimit(): { w: World; n: number } {
  const w = world(P, env(0));
  const n = releaseJob(w);
  for (let i = 0; w.p.phase.tag !== "awaitingTool" || turnOf(w)!.steps < STEPS_PER_TURN; i++) {
    if (w.p.phase.tag === "awaitingModel") reply(w, assistant({ usage: LOW, calls: [call(`s${i}`, "read")] }), env(3_000));
    else toolDone(w, "好", env(3_000));
    assert.ok(i < 3 * STEPS_PER_TURN);
  }
  return { w, n };
}

describe("规则 6：安全点和 endTurn", () => {
  test("安全点：通知写在信前面，是单独的一条用户消息；turn.notices 删键；hurried 不因通知为真", () => {
    const { w, n } = waitingTool();
    feed(w, exited(n, 0, "好"), env(8_000));
    assert.equal(hurried(w.p), false, "通知不催");
    feed(w, letterInput(letter("插话")), env(8_100));
    assert.equal(hurried(w.p), true, "信照旧催");
    toolDone(w, "等到了", env(9_000));
    const seg = current(w);
    const [note, said] = seg.slice(-2);
    assert.deepEqual(tauOf(note!), { letters: [], jobs: [{ n, command: "sleep 100", outcome: "exited", code: 0, ms: 4_000 }] });
    assert.equal(textOf(said!), "插话");
    assert.equal(seg.at(-3)!.role, "toolResult");
    assert.equal(w.p.phase.tag, "awaitingModel");
    assert.ok(!("notices" in turnOf(w)!));
    assert.deepEqual(turnOf(w)!.queued, []);
    assert.equal(turnOf(w)!.steps, 3, "写入不计步");
  });

  test("安全点：只有通知没有信，写一条通知，照旧下一次调用模型", () => {
    const { w, n } = waitingTool();
    feed(w, exited(n), env(8_000));
    toolDone(w, "等到了", env(9_000));
    assert.equal(noticeJobs(current(w).at(-1)!)?.[0]?.n, n);
    assert.equal(w.p.phase.tag, "awaitingModel");
    assert.ok(!("notices" in turnOf(w)!));
  });

  test("安全点：多个通知并成一条，段之间空一行", () => {
    const w = world(P, env(0));
    const a = releaseJob(w, "a", "c1");
    reply(w, assistant({ usage: LOW, calls: [bash("c2", "b")] }), env(3_000));
    const b = w.p.lastEffect;
    feed(w, toolJob(b, "放手了", running(b)), env(4_000));
    reply(w, assistant({ usage: LOW, calls: [call("c3", "read")] }), env(5_000));
    feed(w, exited(a), env(6_000));
    feed(w, exited(b, 7), env(6_000));
    toolDone(w, "好", env(7_000));
    const m = current(w).at(-1)!;
    assert.deepEqual(tauOf(m), { letters: [], jobs: [{ n: a, command: "a", outcome: "exited", code: 0, ms: 4_000 }, { n: b, command: "b", outcome: "exited", code: 7, ms: 4_000 }] });
    assert.equal(textOf(m).split("\n\n").length, 2);
    assert.ok(textOf(m).startsWith(`（任务 ${a} 结束`));
  });

  test("endTurn：回信用的是通知之前的最终回复；通知接在回复后面；done 且有通知，开新一轮（没有信也开）", () => {
    const w = world(P, env(0));
    feed(w, letterInput(processLetter("帮我跑", { id: "boss", replyTo: "boss" })), env(100));
    reply(w, assistant({ usage: LOW, calls: [bash("c1")] }), env(1_000));
    const n = w.p.lastEffect;
    feed(w, toolJob(n, "放手了", running(n)), env(2_000));
    feed(w, exited(n, 0, "好"), env(2_500));
    assert.equal(turnOf(w)!.notices!.length, 1);
    const step = reply(w, assistant({ usage: LOW, text: "我的最终回复" }), env(3_000));
    assert.equal(step.out.length, 1);
    assert.equal(step.out[0]!.to, "boss");
    assert.equal(textOf({ role: "user", content: step.out[0]!.letter.content, timestamp: 0 }), "我的最终回复");
    const seg = current(w);
    assert.equal(seg.at(-2)!.role, "assistant");
    assert.equal(noticeJobs(seg.at(-1)!)?.[0]?.n, n);
    assert.equal(w.p.phase.tag, "awaitingModel");
    assert.deepEqual(turnOf(w), { steps: 1, queued: [], hops: 0, replyTo: [] });
  });

  test("endTurn：通知在信前面；新一轮只取自信", () => {
    const w = world(P, env(0));
    const n = releaseJob(w);
    feed(w, exited(n), env(2_500));
    feed(w, letterInput(processLetter("再来", { id: "x", replyTo: "x", hops: 3 })), env(2_600));
    reply(w, assistant({ usage: LOW, text: "好" }), env(3_000));
    const seg = current(w);
    assert.ok(noticeJobs(seg.at(-2)!) !== undefined);
    assert.ok(textOf(seg.at(-1)!).includes("再来"));
    assert.deepEqual(turnOf(w), { steps: 1, queued: [], hops: 3, replyTo: ["x"] });
  });

  test("endTurn：不是 done（被停止）时通知也写进段，进程 idle", () => {
    const { w, n } = waitingTool();
    feed(w, exited(n), env(8_000));
    feed(w, stopInput(), env(9_000));
    assert.deepEqual(w.p.phase, { tag: "idle", ended: "stopped" });
    const seg = current(w);
    assert.equal(seg.at(-2)!.role, "toolResult");
    assert.equal(noticeJobs(seg.at(-1)!)?.[0]?.n, n);
  });

  test("步数用完：安全点不写，通知留到 endTurn，进程停在 stepLimit，不叫醒", () => {
    const { w, n } = nearStepLimit();
    feed(w, exited(n, 0, "好"), env(8_000));
    assert.equal(turnOf(w)!.notices!.length, 1);
    const before = current(w).length;
    toolDone(w, "最后一步", env(9_000));
    assert.deepEqual(w.p.phase, { tag: "idle", ended: "stepLimit" });
    const seg = current(w);
    assert.equal(seg.length, before + 2);
    assert.equal(seg.at(-2)!.role, "toolResult");
    assert.equal(noticeJobs(seg.at(-1)!)?.[0]?.n, n);
  });

  test("hurried 只看排队的信：有通知没有信不催", () => {
    const { w, n } = waitingTool();
    feed(w, exited(n), env(8_000));
    assert.equal(turnOf(w)!.notices!.length, 1);
    assert.equal(w.p.phase.tag, "awaitingTool");
    assert.equal(hurried(w.p), false);
  });
});

describe("通知的文字", () => {
  const base = { n: 7, command: "make test", log: "C:/x/7.log" };
  const text = (outcome: JobOutcome) => noticeText({ ...base, outcome });

  test("exited：退出码、用时、命令、输出文件，tail 不空时接在后面", () => {
    assert.equal(text({ status: "exited", code: 1, ms: 47_000, tail: "" }), "（任务 7 结束：退出码 1，用时 47 秒）\n命令：make test\n输出文件：C:/x/7.log");
    assert.equal(text({ status: "exited", code: 0, ms: 192_000, tail: "a\nb" }), "（任务 7 结束：退出码 0，用时 3 分 12 秒）\n命令：make test\n输出文件：C:/x/7.log\na\nb");
  });

  test("stopped", () => {
    assert.equal(text({ status: "stopped", ms: 7_500_000, tail: "" }), "（任务 7 被结束，用时 2 小时 5 分）\n命令：make test\n输出文件：C:/x/7.log");
    assert.ok(text({ status: "stopped", ms: 0, tail: "尾" }).endsWith("\n尾"));
  });

  test("lost：没有用时，没有 tail", () => {
    assert.equal(text({ status: "lost" }), "（任务 7 没有留下退出码：运行它的 shell 在命令结束前就没了（被结束，或者机器重启），结果不明）\n命令：make test\n输出文件：C:/x/7.log");
  });

  test("时长：负数当 0，不足 1 秒是 0 秒，整分钟", () => {
    assert.ok(text({ status: "exited", code: 0, ms: -5_000, tail: "" }).includes("用时 0 秒"));
    assert.ok(text({ status: "exited", code: 0, ms: 999, tail: "" }).includes("用时 0 秒"));
    assert.ok(text({ status: "exited", code: 0, ms: 60_000, tail: "" }).includes("用时 1 分 0 秒"));
    assert.ok(text({ status: "exited", code: 0, ms: 3_600_000, tail: "" }).includes("用时 1 小时 0 分"));
  });

  test("进状态之前就截：log 截到 NOTICE_LOG_MAX_BYTES，tail 截到 NOTICE_TAIL_MAX_BYTES；turn.notices 里存的就是截过的", () => {
    const { w, n } = waitingTool();
    feed(w, exited(n, 0, "行\n".repeat(500_000), "路".repeat(5_000)), env(8_000));
    const stored = turnOf(w)!.notices![0]!;
    assert.ok(utf8Bytes(stored.log) <= NOTICE_LOG_MAX_BYTES);
    assert.ok(stored.log.endsWith("…"));
    assert.equal(stored.outcome.status, "exited");
    assert.ok(utf8Bytes((stored.outcome as { tail: string }).tail) <= NOTICE_TAIL_MAX_BYTES);
    assert.ok(utf8Bytes(JSON.stringify(w.p)) < 20_000, "进程记录没有被撑大");
    const lost = world(P, env(0));
    const m = releaseJob(lost);
    feed(lost, { kind: "jobResult", job: m, log: "x", outcome: { status: "lost" } }, env(3_000));
    assert.deepEqual(lost.p.phase.tag === "awaitingModel" ? lost.p.phase.turn.notices![0]!.outcome : null, { status: "lost" });
  });

  test("常量", () => {
    assert.equal(JOBS_MAX, 16);
    assert.equal(JOB_COMMAND_MAX_BYTES, 300);
  });
});

describe("别处认通知", () => {
  /** 一段：用户的话、bash 放手、任务通知（叫醒进程）、模型回复。 */
  function withNotice(): { w: World; n: number } {
    const { w, n } = idleWithJob();
    feed(w, exited(n, 0, "好"), env(5_000));
    reply(w, assistant({ usage: LOW, text: "收到通知" }), env(6_000));
    return { w, n };
  }

  test("用户原话块：带 tau.jobs 的用户消息不是人的话，不收", () => {
    const { w } = withNotice();
    const seg = current(w);
    const at = seg.findIndex((m) => m.role === "user" && m.tau?.jobs !== undefined);
    assert.ok(at > 0);
    const entries = userEntries(seg, seg.length, 1);
    assert.deepEqual(entries.map((e) => e.text), ["跑一个慢命令"]);
  });

  test("简略视图：通知只写括号那一行，不写“用户：”，也不进第一遍", () => {
    const { w, n } = withNotice();
    const seg = current(w);
    const at = seg.findIndex((m) => m.role === "user" && m.tau?.jobs !== undefined);
    const lines = briefLines(seg, seg.length, 1, P, 100_000, userEntries(seg, seg.length, 1));
    const mine = lines.filter((l) => l.startsWith(`[1:${at}] `));
    assert.deepEqual(mine, [`[1:${at}] （任务 ${n} 结束：退出码 0，用时 ${"4 秒"}）`]);
    assert.ok(!lines.some((l) => l.includes("用户：（任务")));
    // 预算只够第一遍的一半时，通知行排在后面被丢，人的话不受影响。
    const userLine = lines.find((l) => l.startsWith("[1:0] "))!;
    const block = briefBlock(lines, 2 * (utf8Bytes(userLine) + 1));
    assert.ok(block.includes(userLine), block);
    assert.ok(!block.includes("（任务"), block);
  });

  test("换段：段末的通知消息原样带到新段，文字不丢；jobs 不动", () => {
    const w = world(P, env(0));
    const n = releaseJob(w, "sleep 100", "c1");
    const other = w.p.lastEffect;
    reply(w, assistant({ usage: LOW, calls: [bash("c2", "make")] }), env(3_000));
    const m2 = w.p.lastEffect;
    feed(w, toolJob(m2, "放手了", running(m2)), env(3_500));
    reply(w, assistant({ usage: handoffThreshold(P), text: "先停在这" }), env(4_000));
    assert.deepEqual(w.p.phase, { tag: "idle", ended: "done" });
    assert.ok(other > 0);
    feed(w, exited(n, 0, "全过了"), env(70_000));
    assert.equal(w.p.phase.tag, "awaitingModel");
    assert.equal((w.p.phase as { purpose: string }).purpose, "handoff", "用量到阈值：下一次调用是交接调用");
    const noteText = textOf(current(w).at(-1)!);
    assert.ok(!JSON.stringify(buildContext(w.p, current(w)).messages).includes("全过了"), "段末的用户消息不进交接请求");
    reply(w, assistant({ usage: LOW, text: "交接说明" }), env(71_000));
    assert.equal(w.p.segment.seq, 2);
    const first = current(w)[0]!;
    assert.ok(textOf(first).includes(HANDOFF_HEADER + "交接说明"));
    assert.ok(textOf(first).includes(noteText), "通知的文字一字不差地带到了新段");
    assert.deepEqual(first.role === "user" && first.tau?.letters, []);
    assert.deepEqual(noticeJobs(first)?.map((j) => j.n), [n], "通知的 tau.jobs 跟着带到新段第一条");
    assert.deepEqual((first.role === "user" ? first.tau?.users : undefined)?.map((u) => u.text), ["跑一个慢命令"], "通知不进用户原话");
    assert.deepEqual(jobsOf(w)!.map((j) => j.n), [m2], "换段不动 jobs");
  });

  test("observe：self.jobs 取自记录，age 不为负；没有任务时没有这个键", () => {
    const { w, n } = idleWithJob();
    const v = observe(w.p, current(w), [], 11_000);
    assert.deepEqual(v.self.jobs, [{ n, command: "sleep 100", age: 10_000 }]);
    assert.ok(!("bgJobs" in v.self));
    assert.deepEqual(observe(w.p, current(w), [], 0).self.jobs, [{ n, command: "sleep 100", age: 0 }]);
    const none = world(P, env(0));
    assert.ok(!("jobs" in observe(none.p, current(none), [], 5).self));
  });

  test("fork：新进程没有 jobs（带 before 和不带都一样）", () => {
    const { w } = idleWithJob();
    assert.ok(w.p.jobs);
    const seg = current(w);
    const whole = fork("f1", w.p, seg, undefined, 99);
    assert.ok(!("jobs" in whole.process));
    const cut = fork("f2", w.p, seg, 0, 99);
    assert.ok(!("jobs" in cut.process));
    const to = fork("f3", w.p, seg, undefined, 99, { preset: P, memoryView: "" });
    assert.ok(!("jobs" in to.process));
  });

  test("fork 沿用源进程的 lastEffect：抄来的任务号都不大于它，新进程自己的编号都比它大", () => {
    const { w, n } = idleWithJob();
    const seg = current(w);
    const last = w.p.lastEffect;
    assert.ok(n <= last);
    const whole = fork("f1", w.p, seg, undefined, 99);
    assert.equal(whole.process.lastEffect, last);
    assert.equal(fork("f2", w.p, seg, 0, 99).process.lastEffect, last);
    assert.equal(fork("f3", w.p, seg, undefined, 99, { preset: P, memoryView: "" }).process.lastEffect, last);
    // 源进程的 lastEffect 是 7：新进程开第一轮，第一个副作用是 8。
    const src: Process = { ...w.p, lastEffect: 7 };
    const child = fork("f4", src, seg, undefined, 99);
    assert.equal(child.process.lastEffect, 7);
    const f: World = { p: child.process, segments: new Map([[1, child.messages]]) };
    feed(f, userInput("接着"), env(100));
    assert.equal(f.p.lastEffect, 8);
  });

  test("reconfigure 不动 jobs", () => {
    const { w } = idleWithJob();
    const jobs = w.p.jobs;
    feed(w, { kind: "reconfigure", preset: { ...P, thinking: "low" } }, { ...env(9_000), fresh: { memoryView: "" } });
    assert.deepEqual(w.p.jobs, jobs);
  });
});

test("Process 类型：jobs 空时没有这个键（不是空数组）", () => {
  const { w, n } = idleWithJob();
  feed(w, exited(n), env(5_000));
  const p: Process = w.p;
  assert.ok(!("jobs" in p));
});

describe("修正：停止和 endTurn", () => {
  /** 模型调用 bash，进程在等它。 */
  function waitingBash(command = "make all", extra: ReturnType<typeof call>[] = []): { w: World; n: number } {
    const w = world(P, env(0));
    feed(w, userInput("跑"), env(500));
    reply(w, assistant({ usage: LOW, calls: [bash("c1", command), ...extra] }), env(1_000));
    return { w, n: w.p.lastEffect };
  }

  test("等 bash 时 stop：记成任务并标 stopping，补的结果是 stoppedJob 的文字，idle(stopped)", () => {
    const { w, n } = waitingBash("make all", [call("c2", "read")]);
    feed(w, stopInput(), env(5_000));
    assert.deepEqual(w.p.phase, { tag: "idle", ended: "stopped" });
    assert.deepEqual(jobsOf(w), [{ n, command: "make all", startedAt: 1_000, seen: 0, stopping: true }]);
    const [first, second] = current(w).filter((m) => m.role === "toolResult");
    assert.equal(textOf(first!), stoppedJob(n));
    assert.equal(textOf(first!), `已停止。正在结束这条命令（任务 ${n}），结束以后会通知你。`);
    assert.deepEqual(first!.tau, { filled: "interrupted", job: { n, state: "running", own: true } });
    assert.equal(textOf(second!), SKIPPED);
  });

  test("等的不是 bash 时 stop：jobs 不变，文字仍是 INTERRUPTED", () => {
    const w = world(P, env(0));
    feed(w, userInput("读"));
    reply(w, assistant({ usage: LOW, calls: [call("c1", "read")] }));
    feed(w, stopInput());
    assert.ok(!("jobs" in w.p));
    const r = current(w).find((m) => m.role === "toolResult")!;
    assert.equal(textOf(r), INTERRUPTED);
    assert.deepEqual(r.tau, { filled: "interrupted" });
  });

  test("停止以后迟到的结果被丢弃；之后 jobResult 只记进段，不叫醒", () => {
    const { w, n } = waitingBash();
    feed(w, stopInput(), env(5_000));
    const before = w.p;
    const seg = current(w).length;
    feed(w, toolJob(n, "迟到", running(n, 9)), env(6_000));
    assert.deepEqual(w.p, before);
    assert.equal(current(w).length, seg);
    assert.equal(jobsOf(w)!.length, 1);
    feed(w, { kind: "jobResult", job: n, log: "L.log", outcome: { status: "stopped", ms: 1, tail: "" } }, env(7_000));
    assert.ok(!("jobs" in w.p));
    assert.deepEqual(w.p.phase, { tag: "idle", ended: "stopped" });
    assert.equal(noticeJobs(current(w).at(-1)!)?.[0]?.outcome, "stopped");
  });

  test("服务重启打断时 jobs 不带 stopping", () => {
    const { w, n } = waitingBash();
    feed(w, { kind: "toolResult", n, outcome: { status: "interrupted" } }, env(2_000));
    assert.deepEqual(jobsOf(w), [{ n, command: "make all", startedAt: 1_000, seen: 0 }]);
  });

  test("jobStop：在 jobs 里标上；已经标过不变；不在就丢弃；不写消息、不改阶段", () => {
    const { w, n } = idleWithJob();
    const seg = current(w);
    const since = w.p.since;
    const s1 = decide(w.p, seg, { kind: "jobStop", job: n }, env(9_000));
    assert.deepEqual(s1.process.jobs, [{ n, command: "sleep 100", startedAt: 1_000, seen: 5, stopping: true }]);
    assert.deepEqual(s1.append, []);
    assert.deepEqual(s1.out, []);
    assert.equal(s1.process.since, since);
    assert.deepEqual(s1.process.phase, w.p.phase);
    const s2 = decide(s1.process, seg, { kind: "jobStop", job: n }, env(9_500));
    assert.deepEqual(s2.process, s1.process);
    const s3 = decide(w.p, seg, { kind: "jobStop", job: 999 }, env(9_500));
    assert.equal(s3.process, w.p);
    // 运行中也一样
    const { w: w2, n: n2 } = waitingTool();
    feed(w2, { kind: "jobStop", job: n2 }, env(9_000));
    assert.equal(w2.p.phase.tag, "awaitingTool");
    assert.equal(jobsOf(w2)![0]!.stopping, true);
    assert.equal(observe(w2.p, current(w2), [], 10_000).self.jobs![0]!.stopping, true);
  });

  test("通知的 tail 只留最后 NOTICE_TAIL_MAX_BYTES 字节，切过从下一个换行起，开头加 …", () => {
    const base = { n: 7, command: "c", log: "L" };
    const tail = Array.from({ length: 3000 }, (_, i) => `第${i}行`).join("\n");
    const t = noticeText({ ...base, outcome: { status: "exited", code: 0, ms: 0, tail } });
    const shown = t.split("输出文件：L\n")[1]!;
    assert.ok(shown.startsWith("…\n第"));
    assert.ok(utf8Bytes(shown) <= NOTICE_TAIL_MAX_BYTES + 4);
    assert.ok(shown.endsWith("第2999行"));
    assert.ok(!shown.includes("第0行"));
    const short = noticeText({ ...base, outcome: { status: "stopped", ms: 0, tail: "尾" } });
    assert.ok(short.endsWith("\n尾"));
    const one = noticeText({ ...base, outcome: { status: "exited", code: 0, ms: 0, tail: "字".repeat(5000) } });
    assert.ok(utf8Bytes(one.split("输出文件：L\n")[1]!) <= NOTICE_TAIL_MAX_BYTES + 4);
  });
});

describe("修正：输出只在模型马上读时附上；总量有上限；换段带 jobs", () => {
  const big = (k: number) => `输出${k}\n` + "字".repeat(1_600);

  /** 用户说一句话；模型连着放手 k 个 bash；返回各个任务号，进程停在 awaitingModel。 */
  function manyJobs(k: number, w = world(P, env(0))): { w: World; ns: number[] } {
    feed(w, userInput("请跑这些命令"), env(500));
    reply(w, assistant({ usage: LOW, calls: Array.from({ length: k }, (_, i) => bash(`b${i}`, `cmd${i}`)) }), env(1_000));
    const ns: number[] = [];
    for (let i = 0; i < k; i++) {
      const n = w.p.lastEffect;
      ns.push(n);
      feed(w, toolJob(n, "放手了", running(n)), env(2_000));
    }
    return { w, ns };
  }

  test("审阅者的反例：停下的进程收 8 条 5000 字节输出的通知，换段后用户原话块、简略视图还在，没有任何 tail", () => {
    const { w, ns } = manyJobs(8);
    feed(w, stopInput(), env(3_000));
    assert.deepEqual(w.p.phase, { tag: "idle", ended: "stopped" });
    for (const n of ns) feed(w, exited(n, 0, "T".repeat(5_000)), env(9_000));
    const notes = current(w).filter((m) => noticeJobs(m) !== undefined);
    assert.equal(notes.length, 8);
    for (const m of notes) {
      assert.ok(!textOf(m).includes("TTTT"), "停下的进程：不附输出");
      assert.ok(textOf(m).startsWith("（任务 "));
    }
    feed(w, letterInput({ ...letter("现在换段"), handoff: true }), env(10_000));
    assert.equal((w.p.phase as { purpose: string }).purpose, "handoff");
    reply(w, assistant({ usage: LOW, text: "交接说明" }), env(11_000));
    assert.equal(w.p.segment.seq, 2);
    const first = current(w)[0]!;
    const t = textOf(first);
    assert.ok(t.includes("【用户的原话】"), "用户原话块还在");
    assert.ok(t.includes("请跑这些命令"));
    assert.ok(t.includes("简略视图"), "简略视图还在");
    for (const n of ns) assert.ok(t.includes(`（任务 ${n} 结束：退出码 0`), `任务 ${n} 的括号行`);
    assert.ok(!t.includes("TTTT"));
    assert.deepEqual(first.role === "user" ? first.tau?.jobs?.map((j) => j.n) : null, ns, "tau.jobs 跟着带过来");
  });

  test("运行中 16 个通知并成一条：总输出不超过 NOTICES_TAIL_BYTES，括号行一个不少，没有撞 clip", () => {
    const { w, ns } = manyJobs(JOBS_MAX);
    reply(w, assistant({ usage: LOW, calls: [call("r", "read")] }), env(3_000));
    for (const n of ns) feed(w, exited(n, 0, big(n)), env(4_000));
    assert.equal(turnOf(w)!.notices!.length, JOBS_MAX);
    toolDone(w, "好", env(5_000));
    const m = current(w).at(-1)!;
    const t = textOf(m);
    assert.ok(!t.includes("中间省略"));
    for (const n of ns) assert.ok(t.includes(`（任务 ${n} 结束：退出码 0`));
    assert.ok(utf8Bytes(t) < MESSAGE_MAX_BYTES);
    const tails = t.split("\n\n").map((seg) => utf8Bytes(seg.split("\n").slice(3).join("\n")));
    assert.ok(tails.every((b) => b <= Math.floor(NOTICES_TAIL_BYTES / JOBS_MAX)), `${tails}`);
  });

  test("叫醒进程和 done 开新一轮时附输出；步数用完、被停止时不附", () => {
    const { w, n } = idleWithJob();
    feed(w, exited(n, 0, "TAIL"), env(5_000));
    assert.ok(textOf(current(w).at(-1)!).endsWith("TAIL"));
    const b = waitingTool();
    feed(b.w, exited(b.n, 0, "TAIL"), env(8_000));
    feed(b.w, stopInput(), env(9_000));
    assert.ok(!textOf(current(b.w).at(-1)!).includes("TAIL"));
    const c = nearStepLimit();
    feed(c.w, exited(c.n, 0, "TAIL"), env(8_000));
    toolDone(c.w, "最后", env(9_000));
    assert.deepEqual(c.w.p.phase, { tag: "idle", ended: "stepLimit" });
    assert.ok(!textOf(current(c.w).at(-1)!).includes("TAIL"));
    const d = waitingTool();
    feed(d.w, exited(d.n, 0, "TAIL"), env(8_000));
    toolDone(d.w, "好", env(9_000));
    assert.ok(textOf(current(d.w).at(-1)!).endsWith("TAIL"), "安全点继续这一轮：附");
  });

  test("tau.jobs 带 ms；lost 没有", () => {
    const { w, n } = idleWithJob();
    feed(w, exited(n, 0, "", "L", 123_000), env(5_000));
    assert.equal(noticeJobs(current(w).at(-1)!)![0]!.ms, 123_000);
    assert.ok(textOf(current(w).at(-1)!).includes("用时 2 分 3 秒"));
    const l = idleWithJob();
    feed(l.w, { kind: "jobResult", job: l.n, log: "x", outcome: { status: "lost" } }, env(5_000));
    assert.ok(!("ms" in noticeJobs(current(l.w).at(-1)!)![0]!));
  });
});

describe("D117 事实：任务号和命令", () => {
  test("规则 2：bash 等到结束，n 就是这次副作用的编号：结果带 tau.job ended，jobs 和 notices 不变", () => {
    const w = world(P, env(0));
    feed(w, userInput("跑"), env(500));
    reply(w, assistant({ usage: LOW, calls: [bash("c1", "ls")] }), env(1_000));
    const n = w.p.lastEffect;
    const before = w.p.jobs;
    feed(w, toolJob(n, "退出码 0", ended(n)), env(2_000));
    assert.deepEqual(current(w).find((m) => m.role === "toolResult")!.tau, { job: { n, state: "ended", own: true } });
    assert.equal(w.p.jobs, before);
    assert.ok(!("jobs" in w.p));
    assert.ok(!("notices" in turnOf(w)!));
  });

  test("规则 2：不是 bash 的调用，或者 n 不是这次的编号又不在 jobs 里：不写 tau.job", () => {
    const a = world(P, env(0));
    feed(a, userInput("读"));
    reply(a, assistant({ usage: LOW, calls: [call("c1", "read")] }));
    feed(a, toolJob(a.p.lastEffect, "x", ended(a.p.lastEffect)));
    assert.equal(current(a).find((m) => m.role === "toolResult")!.tau, undefined);
    const b = world(P, env(0));
    feed(b, userInput("等"));
    reply(b, assistant({ usage: LOW, calls: [call("c1", "job_wait", { job: 3 })] }));
    feed(b, toolJob(b.p.lastEffect, "早就汇报过", ended(3)));
    assert.equal(current(b).find((m) => m.role === "toolResult")!.tau, undefined);
    const c = world(P, env(0));
    feed(c, userInput("跑"));
    reply(c, assistant({ usage: LOW, calls: [bash("c1")] }));
    feed(c, toolJob(c.p.lastEffect, "x", ended(c.p.lastEffect + 5)));
    assert.equal(current(c).find((m) => m.role === "toolResult")!.tau, undefined);
  });

  test("通知的 tau.jobs 每项带命令；换段合并到新段第一条以后还在", () => {
    const { w, n } = idleWithJob();
    feed(w, exited(n, 0, "好"), env(5_000));
    assert.equal(noticeJobs(current(w).at(-1)!)![0]!.command, "sleep 100");
    const h = world(P, env(0));
    const m = releaseJob(h, "sleep 100", "c1");
    reply(h, assistant({ usage: handoffThreshold(P), text: "先停在这" }), env(4_000));
    feed(h, exited(m, 0, "全过了"), env(70_000));
    reply(h, assistant({ usage: LOW, text: "交接说明" }), env(71_000));
    const first = current(h)[0]!;
    assert.deepEqual(noticeJobs(first)?.map((j) => [j.n, j.command]), [[m, "sleep 100"]]);
  });
});
