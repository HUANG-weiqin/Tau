// 目标的续跑循环（extras/gui/bridge/goal.ts 的 startGoalLoop，D123）：真的测试服务加按脚本回的假模型，临时管道和临时目录，不碰 ~/.tau。
// 另有一个假管道服务，用来精确控制推送：同一轮的重复通知、断线重连。
import { after, afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai";
import { sqliteMemory } from "../../../src/memory/kv.ts";
import { serve } from "../../../src/server/serve.ts";
import type { Service } from "../../../src/server/serve.ts";
import { startGoalLoop } from "../../../extras/gui/bridge/goal.ts";
import type { GoalLoop, GoalLoopOptions } from "../../../extras/gui/bridge/goal.ts";
import { ConnectError, talk } from "../../../extras/tools/client.ts";
import { emptyGoal, goalJsonPath, goalMdPath, readGoal, reportEnd, RESUME_PREFIX, updateGoal } from "../../../extras/tools/goal_store.ts";
import type { Goal } from "../../../extras/tools/goal_store.ts";

let dir = "";
let home = "";
let work = "";
let goals = "";
let pipe = "";
let svc: Service;
let savedProfile: string | undefined;
let seq = 0;

/** 每个进程的脚本：键是进程第一条用户消息的第一个词；每一轮取一项，用完回“好”。talk：只说话；act：调一个工具再说话；slow：等 1.5 秒再说话；err：出错；job：起一个 2 秒的后台任务；spawn：派一个子进程。 */
const plans = new Map<string, string[]>();
const memo = new Map<string, string>();

const textOf = (m: any): string => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((b: any) => (b.type === "text" ? b.text : "")).join(""));

const reply: FauxResponseFactory = async (context) => {
  const msgs = context.messages as any[];
  // 子进程的第一条消息前面有“来自进程”的头：按进程名认。
  const first = textOf(msgs.find((m) => m.role === "user"));
  const key = (/g\d+kid/.exec(first) ?? /g\d+/.exec(first))?.[0] ?? "";
  if (msgs.at(-1)?.role === "toolResult") return fauxAssistantMessage(fauxText("做完了"));
  // 同一个请求重发（出错重试）要得到同一个回答。
  const mk = `${key}:${msgs.length}`;
  let b = memo.get(mk);
  if (b === undefined) {
    b = plans.get(key)?.shift() ?? "talk";
    memo.set(mk, b);
  }
  const id = `c${seq++}`;
  switch (b) {
    case "act":
      return fauxAssistantMessage([fauxToolCall("self", {}, { id })], { stopReason: "toolUse" });
    case "job":
      return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 2", timeout: 0 }, { id })], { stopReason: "toolUse" });
    case "spawn":
      return fauxAssistantMessage([fauxToolCall("spawn", { preset: "t", text: `${key}kid 干活` }, { id })], { stopReason: "toolUse" });
    case "slow":
      await sleep(1500);
      return fauxAssistantMessage(fauxText("慢慢说完"));
    case "err":
      return fauxAssistantMessage(fauxText(""), { stopReason: "error", errorMessage: "模型炸了" });
    default:
      return fauxAssistantMessage(fauxText("好"));
  }
};

before(async () => {
  for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith("TAU_")) delete process.env[k];
  dir = mkdtempSync(join(tmpdir(), "tau-goalloop-"));
  home = join(dir, "home");
  work = join(dir, "work");
  goals = join(dir, "bridge-home", "extras", "goal");
  mkdirSync(join(home, ".tau", "presets"), { recursive: true });
  mkdirSync(join(home, ".tau", "tools"), { recursive: true });
  mkdirSync(work);
  savedProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = home;
  pipe = `\\\\.\\pipe\\tau-test-goalloop-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const faux = fauxProvider({ models: [{ id: "m", contextWindow: 200_000 }] });
  faux.setResponses(Array.from({ length: 5000 }, () => reply));
  const models = createModels();
  models.setProvider(faux.provider);
  const model = `${faux.getModel().provider}/m`;
  writeFileSync(join(home, ".tau", "presets", "t.md"), `---\nworkdir: ${work}\nmodel: ${model}\ntools: bash, agents\n---\n你是测试助手。\n`);
  svc = await serve({ pipe, dbPath: join(dir, "tau.db"), presetsDir: join(home, ".tau", "presets"), toolsDir: join(home, ".tau", "tools"), models, memory: sqliteMemory });
});

after(async () => {
  await svc.close();
  if (savedProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedProfile;
  rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
});

// ---------- 帮手 ----------

const loops: GoalLoop[] = [];
function loop(over: Partial<GoalLoopOptions> = {}): GoalLoop {
  const l = startGoalLoop({ pipe, dir: goals, retryMinMs: 30, retryMaxMs: 200, lockRetryMs: 50, log: (m) => process.stderr.write(`[loop] ${m}\n`), ...over });
  loops.push(l);
  return l;
}
let tagN = 0;
const tag = (): string => `g${process.pid}${tagN++}`;
const goal = (over: Partial<Goal> = {}): Goal => ({ ...emptyGoal(), text: "把测试跑通", by: "user", at: 1000, status: "run", ...over });
const put = (id: string, g: Goal): Promise<unknown> => updateGoal(id, () => g, goals);
const read = (id: string): Goal | null => readGoal(id, goals);

async function waitFor<T>(what: string, f: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 15_000): Promise<NonNullable<T>> {
  const t0 = Date.now();
  for (;;) {
    const v = await f();
    if (v !== undefined && v !== null && v !== false) return v as NonNullable<T>;
    if (Date.now() - t0 > ms) throw new Error(`等不到：${what}`);
    await sleep(25);
  }
}

async function start(id: string, key: string): Promise<void> {
  const ok = await talk(pipe, { op: "start", preset: "t", text: `${key} 做点事`, id }, (r) => {
    if (r.type === "error") throw new Error(r.message);
    return r.type === "receipt";
  });
  assert.ok(ok);
}

async function ps(): Promise<any[]> {
  let out: any[] = [];
  await talk(pipe, { op: "ps" }, (r) => {
    if (r.type === "ps") out = r.processes.map((p: any) => p.self);
    return r.type === "ps";
  });
  return out;
}

const view = async (id: string): Promise<any> => (await ps()).find((p) => p.id === id);

/** 进程空闲、带结束原因。 */
const idle = async (id: string): Promise<any> => waitFor(`${id} 空闲`, async () => {
  const v = await view(id);
  return v?.phase.tag === "idle" && v.phase.ended !== undefined ? v : undefined;
});

async function history(id: string): Promise<any[]> {
  const out: any[] = [];
  await talk(pipe, { op: "history", process: id }, (r) => {
    if (r.type === "message") out.push(r.message);
    return r.type === "end";
  });
  return out;
}

const userTexts = async (id: string): Promise<string[]> => (await history(id)).filter((m) => m.role === "user").map(textOf);
const resumeLetters = async (id: string): Promise<string[]> => (await userTexts(id)).filter((t) => t.includes(RESUME_PREFIX));

async function send(id: string, text: string, from?: string): Promise<void> {
  await talk(pipe, { op: "send", process: id, text, ...(from === undefined ? {} : { from }) }, (r) => {
    if (r.type === "error") throw new Error(r.message);
    return r.type === "receipt";
  });
}

async function contextOf(id: string): Promise<string[]> {
  let out: any;
  await talk(pipe, { op: "inspect", process: id }, (r) => {
    if (r.type === "process") out = r.process;
    return r.type === "inspected";
  });
  return (out.next ?? out.preset).context ?? [];
}

async function sleepStop(): Promise<void> {
  for (const l of loops.splice(0)) await l.stop();
}
afterEach(sleepStop);

/** 起一个带目标的进程，再写目标文件。 */
async function begin(id: string, plan: string[], g?: Goal): Promise<void> {
  plans.set(id, plan);
  await start(id, id);
  if (g !== undefined) await put(id, g);
}

// ---------- 续跑和结束 ----------

describe("续跑循环", () => {
  test("正常结束、目标没结束：寄一封续跑信，记上 handled；同一轮结束不寄第二封", async () => {
    const id = tag();
    await begin(id, ["talk", "slow"], goal({ steps: [{ text: "写代码", status: "now" }, { text: "跑测试", status: "todo" }] }));
    const l = loop();
    // 第一轮结束到续跑信寄出去只有几毫秒，进程马上又在跑：不去抓这一刻，看目标文件。
    const g = await waitFor("handled 记上", () => (read(id)?.handled !== undefined ? read(id) : undefined));
    assert.equal(g.status, "run");
    assert.equal(g.resumes.length, 1);
    assert.equal(g.idleRuns, 1);
    const first = await resumeLetters(id);
    assert.equal(first.length, 1);
    assert.match(first[0]!, /^【目标续跑 01】目标没结束，剩 2 步，下一步：写代码。/);
    // 三轮没动作就卡住：续跑信一共两封，每一轮结束只寄一封。
    const end = await waitFor("卡住", () => (read(id)?.status === "ended" ? read(id) : undefined));
    assert.equal(end.end?.kind, "stuck");
    assert.equal((await resumeLetters(id)).length, 2);
    await l.stop();
  });

  test("同一轮结束的更新推两次：回执还没回时再推一次同样的，放回执：只寄一封（假管道）", async () => {
    const fake = await fakeService();
    try {
      const id = "p1";
      await put(id, goal());
      fake.setHistory(id, [{ role: "user", content: "做点事", timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: "好" }] }]);
      fake.processes = [{ id, phase: { tag: "idle", ended: "done" }, since: 100 }];
      fake.hold = true;
      const l = loop({ pipe: fake.pipe });
      await waitFor("send 到了服务，回执压着", () => fake.sent.length >= 1 || undefined);
      // 处理中又来同一轮的更新（两次）。
      fake.push({ id, phase: { tag: "idle", ended: "done" }, since: 100 });
      fake.push({ id, phase: { tag: "idle", ended: "done" }, since: 100 });
      await sleep(150);
      assert.equal(fake.sent.length, 1);
      assert.equal(read(id)?.handled, undefined);
      fake.hold = false;
      fake.release();
      await waitFor("handled 记上", () => (read(id)?.handled === 100 ? true : undefined));
      fake.push({ id, phase: { tag: "idle", ended: "done" }, since: 100 });
      await sleep(300);
      assert.equal(fake.sent.length, 1);
      assert.equal(fake.sent[0].process, id);
      assert.ok(String(fake.sent[0].text).startsWith(RESUME_PREFIX));
      await l.stop();
    } finally {
      await fake.close();
    }
  });

  test("寄信成功、记 handled 之前崩溃：重启以后再寄一封，进程照常往下做", async () => {
    const id = tag();
    await begin(id, ["talk", "act", "act", "act"], goal());
    const a: GoalLoop = loop({
      beforeRecord: async () => {
        void a.stop();
        throw new Error("崩了");
      },
      log: () => {},
    });
    await waitFor("第一封寄到", async () => ((await resumeLetters(id)).length >= 1 ? true : undefined));
    // 信到了，进程又做了一轮，handled 没记。
    const second = await waitFor("第二轮结束", async () => {
      const v = await idle(id);
      return v.since !== undefined && (await resumeLetters(id)).length >= 1 && (await history(id)).filter((m) => m.role === "assistant").length >= 3 ? v : undefined;
    });
    assert.equal(read(id)?.handled, undefined);
    assert.equal((await resumeLetters(id)).length, 1);
    const b = loop();
    await waitFor("再寄一封", async () => ((await resumeLetters(id)).length >= 2 ? true : undefined));
    const g = await waitFor("handled 记成新的一轮", () => (read(id)?.handled !== undefined ? read(id) : undefined));
    assert.ok((g.handled ?? 0) >= second.since);
    // 进程照常往下做：又多了助手消息。
    const n = (await history(id)).filter((m) => m.role === "assistant").length;
    await waitFor("又做了一轮", async () => ((await history(id)).filter((m) => m.role === "assistant").length > n ? true : undefined));
    await b.stop();
    await sleepStop();
    plans.delete(id);
  });

  test("连续 3 次续跑没有工具调用：以卡住结束，理由写停在第几步", async () => {
    const id = tag();
    await begin(id, ["talk", "talk", "talk"], goal({ steps: [{ text: "读代码", status: "done" }, { text: "改代码", status: "now" }] }));
    loop();
    const g = await waitFor("卡住", () => (read(id)?.status === "ended" ? read(id) : undefined));
    assert.equal(g.end?.kind, "stuck");
    assert.equal(g.end?.reason, "连续 3 次续跑都没有动作。停在第 2 步：改代码");
    assert.equal(g.idleRuns, 3);
    assert.equal((await resumeLetters(id)).length, 2);
    assert.ok(existsSync(goalMdPath(id, goals)));
    await sleepStop();
  });

  test("中间有一次调了工具：计数清零，不卡住", async () => {
    const id = tag();
    await begin(id, ["talk", "talk", "act", "talk", "talk"], goal());
    loop();
    // talk talk act talk talk talk：第 3 轮有动作，计数清零；没有它，第 3 轮就卡住了。
    const g = await waitFor("卡住", () => (read(id)?.status === "ended" ? read(id) : undefined));
    assert.equal(g.end?.kind, "stuck");
    assert.deepEqual(g.resumes.map((r) => r.idle), [1, 2, 0, 1, 2]);
    await sleepStop();
    plans.delete(id);
  });

  test("出错结束：目标以出错结束，理由照抄", async () => {
    const id = tag();
    await begin(id, ["err"], goal());
    loop();
    const g = await waitFor("出错结束", () => (read(id)?.status === "ended" ? read(id) : undefined));
    assert.equal(g.end?.kind, "error");
    assert.match(g.end?.reason ?? "", /模型炸了/);
    assert.equal((await resumeLetters(id)).length, 0);
    await sleepStop();
  });

  test("被停止：目标以被停止结束", async () => {
    const id = tag();
    await begin(id, ["slow"], goal());
    loop();
    await waitFor("在跑", async () => ((await view(id))?.phase.tag === "awaitingModel" ? true : undefined));
    await talk(pipe, { op: "stop", process: id }, (r) => r.type === "receipt");
    const g = await waitFor("被停止", () => (read(id)?.status === "ended" ? read(id) : undefined));
    assert.equal(g.end?.kind, "stopped");
    assert.equal(g.end?.reason, "你停下了这一轮。");
    await sleepStop();
  });

  test("还有任务：不续跑；任务的通知叫醒以后，那一轮结束再判", async () => {
    const id = tag();
    await begin(id, ["job", "talk"], goal());
    loop();
    const v = await waitFor("带任务空闲", async () => {
      const x = await idle(id);
      return x.jobs?.length > 0 ? x : undefined;
    });
    await sleep(400);
    assert.equal(read(id)?.handled, undefined);
    assert.equal((await resumeLetters(id)).length, 0);
    // 任务两秒后结束，通知叫醒它，那一轮说完话，这时才续跑。
    await waitFor("通知以后续跑", async () => ((await resumeLetters(id)).length >= 1 ? true : undefined));
    await waitFor("handled 记上", () => ((read(id)?.handled ?? 0) > v.since ? true : undefined));
    await sleepStop();
    plans.delete(id);
  });

  test("还有在跑的子进程：不续跑；子进程回信叫醒以后再判", async () => {
    const id = tag();
    plans.set(`${id}kid`, ["slow"]);
    await begin(id, ["spawn"], goal());
    loop();
    const kid = await waitFor("子进程", async () => (await ps()).find((p) => p.parent === id));
    await idle(id);
    assert.notEqual((await view(kid.id)).phase.tag, "idle");
    await sleep(300);
    assert.equal(read(id)?.handled, undefined);
    assert.equal((await resumeLetters(id)).length, 0);
    await waitFor("子进程回信以后续跑", async () => ((await resumeLetters(id)).length >= 1 ? true : undefined));
    await sleepStop();
    plans.delete(id);
    plans.delete(`${id}kid`);
  });
});

// ---------- 需要你以后接着跑 ----------

describe("blocked 以后接着跑", () => {
  const blocked = (): Goal => goal({ status: "ended", end: { kind: "blocked", reason: "要你定", at: Date.now(), reported: true } });

  test("来了一封信：目标接着跑，idleRuns 清零", async () => {
    const id = tag();
    plans.set(id, ["talk", "slow"]);
    await start(id, id);
    await idle(id);
    await put(id, { ...blocked(), idleRuns: 2 });
    loop();
    await sleep(100);
    await send(id, "我定了，用方案 B");
    const g = await waitFor("接着跑", () => (read(id)?.status === "run" ? read(id) : undefined));
    assert.equal(g.end, undefined);
    assert.equal(g.idleRuns, 0);
    await sleepStop();
  });

  test("来的是任务通知：不接着跑", async () => {
    const id = tag();
    plans.set(id, ["job", "talk"]);
    await start(id, id);
    await waitFor("带任务空闲", async () => ((await idle(id)).jobs?.length > 0 ? true : undefined));
    await put(id, blocked());
    loop();
    // 任务结束，通知叫醒它，那一轮说完话。
    await waitFor("通知开了一轮又结束", async () => {
      const h = await history(id);
      return h.some((m) => m.role === "user" && m.tau?.jobs !== undefined) && (await view(id))?.phase.tag === "idle" ? true : undefined;
    });
    await sleep(400);
    assert.equal(read(id)?.status, "ended");
    await sleepStop();
  });

  test("来的是续跑信：不接着跑", async () => {
    const id = tag();
    plans.set(id, ["talk"]);
    await start(id, id);
    await idle(id);
    await put(id, blocked());
    loop();
    await sleep(100);
    await send(id, "【目标续跑 09】目标没结束，接着做；做完了，或有只能由用户定的事，用 goal_end 写理由结束。");
    await waitFor("续跑信开的一轮结束", async () => ((await userTexts(id)).length >= 2 && (await view(id))?.phase.tag === "idle" ? true : undefined));
    await sleep(400);
    assert.equal(read(id)?.status, "ended");
    await sleepStop();
  });
});

// ---------- 告诉父进程 ----------

describe("告诉父进程", () => {
  async function family(): Promise<{ parent: string; kid: string }> {
    const parent = tag();
    plans.set(parent, ["spawn"]);
    plans.set(`${parent}kid`, ["slow"]);
    await start(parent, parent);
    const kid = await waitFor("子进程", async () => (await ps()).find((p) => p.parent === parent));
    return { parent, kid: kid.id };
  }
  const endLetters = async (id: string): Promise<any[]> => (await history(id)).filter((m) => m.role === "user" && textOf(m).includes("【目标结束"));

  test("桥自己结束目标（卡住）：父进程收到以子进程名义寄的信；reported 记上，不重复寄", async () => {
    const { parent, kid } = await family();
    plans.set(`${parent}kid`, ["talk"]);
    await put(kid, goal({ idleRuns: 2, steps: [{ text: "扫尾", status: "now" }] }));
    loop();
    const g = await waitFor("reported 记上", () => (read(kid)?.end?.reported === true ? read(kid) : undefined));
    assert.equal(g.end?.kind, "stuck");
    const letters = await waitFor("父进程收到", async () => {
      const l = await endLetters(parent);
      return l.length > 0 ? l : undefined;
    });
    const text = textOf(letters[0]);
    assert.match(text, new RegExp(`来自进程 ${kid}`));
    assert.ok(text.includes(`【目标结束 · 卡住】连续 3 次续跑都没有动作。停在第 1 步：扫尾`));
    // 父进程自己没有目标，收到信又说了一轮：不会再寄。
    await sleep(500);
    assert.equal((await endLetters(parent)).length, 1);
    await sleepStop();
    plans.delete(parent);
    plans.delete(`${parent}kid`);
  });

  test("模型调 goal_end 结束的：一轮结束时也寄；重启扫描不重复寄", async () => {
    const { parent, kid } = await family();
    // 模拟 goal_end：这一轮还在跑，目标文件已经写成完成。
    await put(kid, goal({ status: "ended", end: { kind: "done", reason: "全做完了", at: Date.now() } }));
    const l = loop();
    const letters = await waitFor("父进程收到", async () => {
      const x = await endLetters(parent);
      return x.length > 0 ? x : undefined;
    });
    assert.ok(textOf(letters[0]).includes("【目标结束 · 完成】全做完了"));
    await waitFor("reported 记上", () => (read(kid)?.end?.reported === true ? true : undefined));
    await l.stop();
    loop();
    await sleep(500);
    assert.equal((await endLetters(parent)).length, 1);
    await sleepStop();
    plans.delete(parent);
    plans.delete(`${parent}kid`);
  });

  test("启动扫描补告诉：结束了、没告诉过、桥当时没在", async () => {
    const { parent, kid } = await family();
    await idle(kid);
    await put(kid, goal({ status: "ended", end: { kind: "blocked", reason: "要你定方案", at: Date.now() } }));
    loop();
    await waitFor("父进程收到", async () => ((await endLetters(parent)).length > 0 ? true : undefined));
    assert.ok(textOf((await endLetters(parent))[0]).includes("【目标结束 · 需要你】要你定方案"));
    await waitFor("reported 记上", () => (read(kid)?.end?.reported === true ? true : undefined));
    await sleepStop();
    plans.delete(parent);
    plans.delete(`${parent}kid`);
  });

  test("父进程已被删：服务回 error，也记 reported，只发一次 send（假管道）", async () => {
    const fake = await fakeService();
    try {
      const id = "k1";
      fake.parent = "gone";
      fake.sendError = "没有这个进程：gone";
      fake.processes = [{ id, phase: { tag: "idle", ended: "done" }, since: 7, parent: "gone" }];
      await put(id, goal({ status: "ended", end: { kind: "done", reason: "好了", at: Date.now() } }));
      const l = loop({ pipe: fake.pipe });
      await waitFor("reported 记上", () => (read(id)?.end?.reported === true ? true : undefined));
      fake.push(fake.processes[0]);
      await l.stop();
      loop({ pipe: fake.pipe });
      await sleep(400);
      assert.equal(fake.sent.length, 1);
      assert.equal(fake.sent[0].from, id);
    } finally {
      await fake.close();
    }
  });

  test("连不上服务：reportEnd 抛 ConnectError，不记 reported", async () => {
    const id = tag();
    await put(id, goal({ status: "ended", end: { kind: "done", reason: "好", at: 1 } }));
    await assert.rejects(reportEnd(`\\\\.\\pipe\\tau-test-goalloop-dead2-${process.pid}`, id, goals), ConnectError);
    assert.equal(read(id)?.end?.reported, undefined);
  });

  test("没有父进程：直接记 reported，不寄信", async () => {
    const id = tag();
    plans.set(id, ["talk"]);
    await start(id, id);
    await idle(id);
    await put(id, goal({ status: "ended", end: { kind: "done", reason: "好了", at: Date.now() } }));
    loop();
    await waitFor("reported 记上", () => (read(id)?.end?.reported === true ? true : undefined));
    assert.equal((await userTexts(id)).filter((t) => t.includes("【目标结束")).length, 0);
    await sleepStop();
  });
});

// ---------- 进程被删、fork ----------

describe("启动扫描和新进程", () => {
  test("进程被删：超过 7 天没改的孤儿被删；新的孤儿不删；别的进程的不动", async () => {
    const live = tag();
    const oldGhost = tag();
    const newGhost = tag();
    plans.set(live, ["talk"]);
    await start(live, live);
    await idle(live);
    await put(live, goal({ status: "ended", end: { kind: "done", reason: "好", at: 1, reported: true } }));
    await put(oldGhost, goal());
    await put(newGhost, goal());
    const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
    utimesSync(goalJsonPath(oldGhost, goals), old, old);
    loop();
    await waitFor("删掉", () => (!existsSync(goalJsonPath(oldGhost, goals)) && !existsSync(goalMdPath(oldGhost, goals)) ? true : undefined));
    await sleep(300);
    assert.ok(existsSync(goalJsonPath(newGhost, goals)) && existsSync(goalMdPath(newGhost, goals)));
    assert.ok(existsSync(goalJsonPath(live, goals)));
  });

  test("fork 带来的别人的目标文件：运行中新出现的进程被拿掉；启动时就在的不动", async () => {
    const a = tag();
    // 预设的 context 里写着 a 自己的目标文件：从 a fork 出来的进程会带着它。
    await put(a, goal({ status: "ended", end: { kind: "done", reason: "好", at: 1, reported: true } }));
    const mdA = goalMdPath(a, goals);
    const base = readFileSync(join(home, ".tau", "presets", "t.md"), "utf8");
    writeFileSync(join(home, ".tau", "presets", `${a}.md`), base.replace("---\n你是", `context: ${mdA}\n---\n你是`));
    plans.set(a, ["talk"]);
    await talk(pipe, { op: "start", preset: a, text: `${a} 做点事`, id: a }, (r) => r.type === "receipt");
    await idle(a);
    const fork = async (id: string): Promise<void> => {
      await talk(pipe, { op: "fork", process: a, id }, (r) => {
        if (r.type === "error") throw new Error(r.message);
        return r.type === "receipt";
      });
    };
    const early = `${a}b`;
    await fork(early);
    assert.deepEqual(await contextOf(early), [mdA]);
    loop();
    await sleep(500);
    // 启动时就在的：不查。
    assert.deepEqual(await contextOf(early), [mdA]);
    const later = `${a}c`;
    await fork(later);
    await waitFor("拿掉", async () => ((await contextOf(later)).length === 0 ? true : undefined));
    // 自己的还在。
    assert.deepEqual(await contextOf(a), [mdA]);
  });
});

// ---------- 连接 ----------

describe("订阅的连接", () => {
  /** 现在进程里和管道、socket 有关的活跃资源个数。 */
  const handles = (): number => process.getActiveResourcesInfo().filter((n) => /Pipe|TCP|Socket/i.test(n)).length;

  test("stop() 以后没有残留连接，也没有残留的定时器", async () => {
    await sleep(500); // 前面的测试留下的连接先关干净
    const before_ = handles();
    const timers = process.getActiveResourcesInfo().filter((n) => n === "Timeout").length;
    const l = loop();
    await waitFor("循环开着订阅", () => handles() > before_ || undefined);
    await sleep(100);
    await l.stop();
    await waitFor("连接都关了", () => handles() === before_ || undefined);
    assert.equal(process.getActiveResourcesInfo().filter((n) => n === "Timeout").length, timers);
    await sleepStop();
  });

  test("服务不在：安静地退避重试，不抛、不刷日志；stop() 马上返回", async () => {
    const lines: string[] = [];
    const dead = `\\\\.\\pipe\\tau-test-goalloop-dead-${process.pid}`;
    const l = loop({ pipe: dead, log: (m) => lines.push(m) });
    await sleep(400);
    const t0 = Date.now();
    await l.stop();
    assert.ok(Date.now() - t0 < 1000);
    assert.deepEqual(lines, []);
    await sleepStop();
  });

  test("断线以后重连，再扫一遍（假管道）", async () => {
    const fake = await fakeService();
    try {
      const id = "p2";
      await put(id, goal());
      fake.processes = [{ id, phase: { tag: "running" }, since: 1 }];
      fake.processes = [{ id, phase: { tag: "awaitingModel" }, since: 1 }];
      const l = loop({ pipe: fake.pipe });
      await waitFor("第一次订阅", () => fake.watches >= 1 || undefined);
      // 断线期间，进程结束了一轮。
      fake.history.set(id, [{ role: "user", content: "做", timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: "好" }] }]);
      fake.processes = [{ id, phase: { tag: "idle", ended: "done" }, since: 50 }];
      fake.dropWatchers();
      await waitFor("重连", () => fake.watches >= 2 || undefined);
      await waitFor("补寄一封", () => fake.sent.length >= 1 || undefined);
      await waitFor("handled 记成 50", () => (read(id)?.handled === 50 ? true : undefined));
      await l.stop();
    } finally {
      await fake.close();
    }
  });
});

// ---------- 评审后加的反例 ----------

describe("父子进程、重连、锁（假管道）", () => {
  const idleDone = (id: string, since: number, extra: object = {}) => ({ id, phase: { tag: "idle", ended: "done" }, since, ...extra });
  const quietHistory = [{ role: "user", content: "做点事", timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: "好" }] }];

  async function withFake(f: (fake: Fake) => Promise<void>): Promise<void> {
    const fake = await fakeService();
    try {
      await f(fake);
    } finally {
      await fake.close();
    }
  }

  test("启动时子进程排在父进程后面：父进程不能因为数不到在跑的子进程而收到续跑信", async () => {
    await withFake(async (fake) => {
      await put("a1", goal());
      fake.setHistory("a1", quietHistory);
      fake.processes = [idleDone("a1", 5), { id: "b2", parent: "a1", phase: { tag: "awaitingModel" }, since: 6 }];
      loop({ pipe: fake.pipe });
      await waitFor("订阅上了", () => fake.watches >= 1 || undefined);
      await sleep(400);
      assert.equal(fake.sent.length, 0);
      assert.equal(read("a1")?.handled, undefined);
    });
  });

  test("被停止时子进程还在跑：目标以被停止结束", async () => {
    await withFake(async (fake) => {
      await put("a1", goal());
      fake.processes = [{ id: "a1", phase: { tag: "idle", ended: "stopped" }, since: 5 }, { id: "b2", parent: "a1", phase: { tag: "awaitingModel" }, since: 6 }];
      loop({ pipe: fake.pipe });
      const g = await waitFor("被停止", () => (read("a1")?.status === "ended" ? read("a1") : undefined));
      assert.equal(g.end?.kind, "stopped");
    });
  });

  test("出错时有任务：也以出错结束；服务重启打断的出错照常续跑", async () => {
    await withFake(async (fake) => {
      await put("e1", goal());
      await put("r1", goal());
      fake.setHistory("r1", quietHistory);
      fake.processes = [
        { id: "e1", phase: { tag: "idle", ended: { error: "炸了" } }, since: 5, jobs: [{ n: 1 }] },
        { id: "r1", phase: { tag: "idle", ended: { error: "服务重启，模型调用被中断" } }, since: 5 },
      ];
      loop({ pipe: fake.pipe });
      await waitFor("e1 以出错结束", () => (read("e1")?.end?.kind === "error" ? true : undefined));
      await waitFor("r1 续跑", () => fake.sent.some((x) => x.process === "r1") || undefined);
      assert.equal(read("r1")?.status, "run");
    });
  });

  test("子进程做完不回信：父进程那一轮因为子进程还在跑没处理，子进程变空闲时重判，寄续跑信", async () => {
    await withFake(async (fake) => {
      await put("a1", goal());
      fake.setHistory("a1", quietHistory);
      fake.processes = [idleDone("a1", 5), { id: "b2", parent: "a1", phase: { tag: "awaitingModel" }, since: 6 }];
      loop({ pipe: fake.pipe });
      await waitFor("订阅上了", () => fake.watches >= 1 || undefined);
      await sleep(200);
      assert.equal(fake.sent.length, 0);
      fake.push(idleDone("b2", 9, { parent: "a1" }));
      await waitFor("父进程收到续跑信", () => fake.sent.some((x) => x.process === "a1") || undefined);
      await waitFor("handled 记上", () => (read("a1")?.handled === 5 ? true : undefined));
    });
  });

  test("checkResume 读 history 失败：woke 不丢，下一次更新再试", async () => {
    await withFake(async (fake) => {
      const at = Date.now() - 5000;
      await put("a1", goal({ status: "ended", end: { kind: "blocked", reason: "要你定", at, reported: true } }));
      fake.processes = [idleDone("a1", 5)];
      fake.setHistory("a1", [{ role: "user", content: "做", timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: "好" }] }, { role: "user", content: "我定了", timestamp: Date.now(), tau: { letters: [{ from: { kind: "user" }, hops: 0, at: [0, 3] }] } }]);
      loop({ pipe: fake.pipe, log: () => {} });
      await waitFor("订阅上了", () => fake.watches >= 1 || undefined);
      fake.historyFail = 1;
      fake.push({ id: "a1", phase: { tag: "awaitingModel" }, since: 6 });
      await sleep(300);
      assert.equal(read("a1")?.status, "ended");
      fake.push({ id: "a1", phase: { tag: "awaitingModel" }, since: 6 });
      await waitFor("接着跑", () => (read("a1")?.status === "run" ? true : undefined));
    });
  });

  for (const [name, handoff, resumes] of [["新段第一条里带着用户的回信：接着跑", false, true], ["新段第一条里只有用户的换段信（handoff: true）：不接着跑", true, false]] as const) {
    test(name, async () => {
      await withFake(async (fake) => {
        await put("a1", goal({ status: "ended", end: { kind: "blocked", reason: "要你定", at: Date.now() - 5000, reported: true } }));
        const body = "# 交接说明\n……\n\n";
        const text = `${body}我定了`;
        fake.processes = [idleDone("a1", 5)];
        fake.setHistory("a1", [{ role: "user", content: text, timestamp: Date.now(), tau: { handoff: true, note: [0, 5], users: [], letters: [{ from: { kind: "user" }, hops: 0, at: [body.length, text.length], ...(handoff ? { handoff: true } : {}) }] } }]);
        loop({ pipe: fake.pipe });
        await waitFor("订阅上了", () => fake.watches >= 1 || undefined);
        fake.push({ id: "a1", phase: { tag: "awaitingModel" }, since: 6 });
        if (resumes) await waitFor("接着跑", () => (read("a1")?.status === "run" ? true : undefined));
        else {
          await sleep(400);
          assert.equal(read("a1")?.status, "ended");
        }
      });
    });
  }

  test("reportEnd：inspect 时服务先关了连接：抛错，不记 reported", async () => {
    await withFake(async (fake) => {
      await put("k1", goal({ status: "ended", end: { kind: "done", reason: "好", at: 1 } }));
      fake.dropInspect = true;
      await assert.rejects(reportEnd(fake.pipe, "k1", goals));
      assert.equal(read("k1")?.end?.reported, undefined);
    });
  });

  test("两个循环用同一个目录：只有一个寄信；第一个 stop() 以后第二个接手", async () => {
    await withFake(async (fake) => {
      await put("a1", goal());
      fake.setHistory("a1", quietHistory);
      fake.processes = [idleDone("a1", 5)];
      const first = loop({ pipe: fake.pipe });
      await waitFor("寄出一封", () => fake.sent.length >= 1 || undefined);
      const second = loop({ pipe: fake.pipe });
      await sleep(300);
      assert.equal(fake.sent.length, 1);
      assert.equal(fake.watches, 1);
      assert.ok(existsSync(join(goals, "loop.lock")));
      await first.stop();
      assert.equal(existsSync(join(goals, "loop.lock")), false);
      await waitFor("第二个接手订阅", () => fake.watches >= 2 || undefined);
      assert.ok(existsSync(join(goals, "loop.lock")));
      await second.stop();
      assert.equal(existsSync(join(goals, "loop.lock")), false);
    });
  });

  test("锁的持有者已经死了：删掉重建；读不出进程号也一样", async () => {
    await withFake(async (fake) => {
      mkdirSync(goals, { recursive: true });
      for (const content of ["99999999", "不是数字"]) {
        writeFileSync(join(goals, "loop.lock"), content);
        fake.watches = 0;
        const l = loop({ pipe: fake.pipe });
        await waitFor("订阅上了", () => fake.watches >= 1 || undefined);
        await l.stop();
      }
    });
  });
});

// ---------- 假管道服务 ----------

interface Fake {
  pipe: string;
  /** `ps` 回的、`watch` 开头推的快照。 */
  processes: any[];
  history: Map<string, any[]>;
  setHistory(id: string, msgs: any[]): void;
  sent: any[];
  /** 为真时 `send` 的回执先压住，`release()` 再放。 */
  hold: boolean;
  release(): void;
  /** 前 n 次 `history` 回 error。 */
  historyFail: number;
  /** 为真时 `inspect` 什么都不回就断开。 */
  dropInspect: boolean;
  parent?: string;
  sendError?: string;
  watches: number;
  push(self: any): void;
  dropWatchers(): void;
  close(): Promise<void>;
}

async function fakeService(): Promise<Fake> {
  const name = `\\\\.\\pipe\\tau-test-goalloop-fake-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const sockets = new Set<Socket>();
  const watchers = new Set<Socket>();
  const held: (() => void)[] = [];
  const f: Fake = {
    pipe: name,
    processes: [],
    history: new Map(),
    setHistory: (id, msgs) => void f.history.set(id, msgs),
    sent: [],
    hold: false,
    release: () => {
      for (const f2 of held.splice(0)) f2();
    },
    historyFail: 0,
    dropInspect: false,
    watches: 0,
    push: (self) => {
      for (const w of watchers) w.write(`${JSON.stringify({ type: "update", self })}\n`);
    },
    dropWatchers: () => {
      for (const w of watchers) w.destroy();
      watchers.clear();
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
  const server: Server = createServer((s) => {
    sockets.add(s);
    s.on("close", () => (sockets.delete(s), watchers.delete(s)));
    s.on("error", () => {});
    let buf = "";
    s.on("data", (c) => {
      buf += c.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      const w = (o: unknown): void => void s.write(`${JSON.stringify(o)}\n`);
      if (req.op === "ps") w({ type: "ps", processes: f.processes.map((self) => ({ self })) });
      else if (req.op === "watch") {
        f.watches++;
        watchers.add(s);
        for (const self of f.processes) w({ type: "update", self });
      } else if (req.op === "history" && f.historyFail > 0) {
        f.historyFail--;
        w({ type: "error", message: "读不出" });
      } else if (req.op === "history") {
        for (const [i, message] of (f.history.get(req.process) ?? []).entries()) w({ type: "message", segment: 1, seq: i, message });
        w({ type: "end", segment: 1, messages: (f.history.get(req.process) ?? []).length });
      } else if (req.op === "send") {
        f.sent.push(req);
        const answer = (): void => w(f.sendError === undefined ? { type: "receipt", process: req.process } : { type: "error", message: f.sendError });
        if (f.hold) held.push(answer);
        else answer();
      } else if (req.op === "inspect" && f.dropInspect) {
        s.destroy();
      } else if (req.op === "inspect") {
        w({ type: "process", process: { id: req.process, preset: {}, ...(f.parent === undefined ? {} : { parent: f.parent }) }, messages: 0, limits: {} });
        w({ type: "inspected", count: 1, now: 0 });
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(name, resolve);
  });
  return f;
}
