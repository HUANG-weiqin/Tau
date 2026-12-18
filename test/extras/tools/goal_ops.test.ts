// 用户这边的目标操作（extras/tools/goal_ops.ts，D123）：真的测试服务，家目录和目标目录都在临时目录，不碰 ~/.tau。
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai";
import { sqliteMemory } from "../../../src/memory/kv.ts";
import { serve } from "../../../src/server/serve.ts";
import type { Service } from "../../../src/server/serve.ts";
import { ConnectError, talk } from "../../../extras/tools/client.ts";
import { clearGoal, endGoalByUser, GOAL_CHARS, goalStateLine, GoalError, resumeGoal, setGoalByUser } from "../../../extras/tools/goal_ops.ts";
import { attachGoal, emptyGoal, goalJsonPath, goalMdPath, readGoal, RESUME_PREFIX, updateGoal } from "../../../extras/tools/goal_store.ts";
import type { Goal } from "../../../extras/tools/goal_store.ts";

let dir = "";
let home = "";
let work = "";
let goals = "";
let pipe = "";
let svc: Service;
let savedProfile: string | undefined;
let seq = 0;

/** 脚本：键是进程第一条用户消息里的名字；talk 只说话，slow 等 1.5 秒再说话，spawn 派一个子进程。 */
const plans = new Map<string, string>();
const textOf = (m: any): string => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((b: any) => (b.type === "text" ? b.text : "")).join(""));

const reply: FauxResponseFactory = async (context) => {
  const msgs = context.messages as any[];
  const first = textOf(msgs.find((m) => m.role === "user"));
  const key = (/o\d+kid/.exec(first) ?? /o\d+/.exec(first))?.[0] ?? "";
  if (msgs.at(-1)?.role === "toolResult") return fauxAssistantMessage(fauxText("做完了"));
  const lastIsFirst = msgs.at(-1) === msgs.find((m) => m.role === "user");
  const plan = lastIsFirst ? plans.get(key) : undefined;
  if (plan === "slow") {
    await sleep(1500);
    return fauxAssistantMessage(fauxText("慢慢说完"));
  }
  if (plan === "spawn") return fauxAssistantMessage([fauxToolCall("spawn", { preset: "t", text: `${key}kid 干活` }, { id: `c${seq++}` })], { stopReason: "toolUse" });
  return fauxAssistantMessage(fauxText("好"));
};

before(async () => {
  for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith("TAU_")) delete process.env[k];
  dir = mkdtempSync(join(tmpdir(), "tau-goalops-"));
  home = join(dir, "home");
  work = join(dir, "work");
  goals = join(dir, "bridge-home", "extras", "goal");
  mkdirSync(join(home, ".tau", "presets"), { recursive: true });
  mkdirSync(join(home, ".tau", "tools"), { recursive: true });
  mkdirSync(work);
  savedProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = home;
  pipe = `\\\\.\\pipe\\tau-test-goalops-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const faux = fauxProvider({ models: [{ id: "m", contextWindow: 200_000 }] });
  faux.setResponses(Array.from({ length: 2000 }, () => reply));
  const models = createModels();
  models.setProvider(faux.provider);
  const model = `${faux.getModel().provider}/m`;
  writeFileSync(join(work, "base.md"), "基础说明");
  writeFileSync(join(home, ".tau", "presets", "t.md"), `---\nworkdir: ${work}\nmodel: ${model}\ntools: bash, agents\ncontext: ${join(work, "base.md")}\n---\n你是测试助手。\n`);
  svc = await serve({ pipe, dbPath: join(dir, "tau.db"), presetsDir: join(home, ".tau", "presets"), toolsDir: join(home, ".tau", "tools"), models, memory: sqliteMemory });
});

after(async () => {
  await svc.close();
  if (savedProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedProfile;
  rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
});

// ---------- 帮手 ----------

let tagN = 0;
const tag = (): string => `o${process.pid}${tagN++}`;
const goal = (over: Partial<Goal> = {}): Goal => ({ ...emptyGoal(), text: "把测试跑通", by: "user", at: 1000, status: "run", ...over });
const put = (id: string, g: Goal): Promise<unknown> => updateGoal(id, () => g, goals);
const read = (id: string): Goal | null => readGoal(id, goals);
const op = (pid: string, over: { now?: number } = {}) => ({ pipe, pid, dir: goals, ...over });

async function waitFor<T>(what: string, f: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 15_000): Promise<NonNullable<T>> {
  const t0 = Date.now();
  for (;;) {
    const v = await f();
    if (v !== undefined && v !== null && v !== false) return v as NonNullable<T>;
    if (Date.now() - t0 > ms) throw new Error(`等不到：${what}`);
    await sleep(25);
  }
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

const idle = async (id: string): Promise<any> => waitFor(`${id} 空闲`, async () => {
  const v = await view(id);
  return v?.phase.tag === "idle" && v.phase.ended !== undefined ? v : undefined;
});

/** 起一个进程，等它第一轮做完。 */
async function begin(plan = "talk"): Promise<string> {
  const id = tag();
  plans.set(id, plan);
  await talk(pipe, { op: "start", preset: "t", text: `${id} 做点事`, id }, (r) => {
    if (r.type === "error") throw new Error(r.message);
    return r.type === "receipt";
  });
  if (plan !== "slow") await idle(id);
  return id;
}

async function history(id: string): Promise<any[]> {
  const out: any[] = [];
  await talk(pipe, { op: "history", process: id }, (r) => {
    if (r.type === "message") out.push(r.message);
    return r.type === "end";
  });
  return out;
}

const userTexts = async (id: string): Promise<string[]> => (await history(id)).filter((m) => m.role === "user").map(textOf);

async function contextOf(id: string): Promise<string[]> {
  let out: any;
  await talk(pipe, { op: "inspect", process: id }, (r) => {
    if (r.type === "process") out = r.process;
    return r.type === "inspected";
  });
  return (out.next ?? out.preset).context ?? [];
}

async function rejectsWith(p: Promise<unknown>, kind: GoalError["kind"], re: RegExp): Promise<void> {
  await assert.rejects(p, (e: unknown) => e instanceof GoalError && e.kind === kind && re.test(e.message));
}

// ---------- 设目标 ----------

describe("setGoalByUser", () => {
  test("空闲时设：handled 记成现在的 since；进程收到设目标的信；md 挂在 context 第一个", async () => {
    const id = await begin();
    const since = (await view(id)).since as number;
    const r = await setGoalByUser(op(id, { now: 5000 }), "把测试跑通");
    assert.deepEqual(r, { pending: true }, "段里已有助手消息：进待换配置");
    const g = read(id)!;
    assert.equal(g.text, "把测试跑通");
    assert.equal(g.by, "user");
    assert.equal(g.at, 5000);
    assert.equal(g.status, "run");
    assert.equal(g.handled, since);
    assert.deepEqual((await contextOf(id)).slice(0, 2), [goalMdPath(id, goals), join(work, "base.md")]);
    await waitFor("设目标的信到了", async () => ((await userTexts(id)).some((t) => t.startsWith("【目标】把测试跑通\n我不在电脑前。")) ? true : undefined));
  });

  test("进程在跑时设：handled 不变", async () => {
    const id = await begin("slow");
    await waitFor("在跑", async () => ((await view(id)).phase.tag !== "idle" ? true : undefined));
    await put(id, goal({ handled: 42 }));
    await setGoalByUser(op(id), "新目标");
    assert.equal(read(id)?.handled, 42);
    assert.equal(read(id)?.text, "新目标");
  });

  test("换掉模型设的目标，也换掉进行中的用户目标；步骤留着，续跑记录、结束、收起都清掉", async () => {
    const id = await begin();
    const steps = [{ text: "读代码", status: "done" as const, at: 3 }, { text: "改代码", status: "now" as const }];
    await put(id, goal({ by: "model", text: "模型的目标", steps, resumes: [{ at: 1, idle: 0 }], idleRuns: 2, cleared: true }));
    await setGoalByUser(op(id), "用户的目标");
    let g = read(id)!;
    assert.equal(g.by, "user");
    assert.equal(g.text, "用户的目标");
    assert.deepEqual(g.steps, steps);
    assert.deepEqual(g.resumes, []);
    assert.equal(g.idleRuns, 0);
    assert.equal(g.cleared, undefined);

    await put(id, goal({ text: "进行中的用户目标", resumes: [{ at: 1, idle: 1 }], idleRuns: 1 }));
    await setGoalByUser(op(id), "又一个");
    g = read(id)!;
    assert.equal(g.text, "又一个");
    assert.deepEqual(g.resumes, []);

    await put(id, goal({ status: "ended", end: { kind: "stuck", reason: "卡了", at: 9 } }));
    await setGoalByUser(op(id), "重来");
    g = read(id)!;
    assert.equal(g.status, "run");
    assert.equal(g.end, undefined);
  });

  test("参数和进程不对：不写文件，不寄信", async () => {
    const id = await begin();
    const before = (await userTexts(id)).length;
    await rejectsWith(setGoalByUser(op(id), "  "), "bad", /目标是空的/);
    await rejectsWith(setGoalByUser(op(id), "长".repeat(GOAL_CHARS + 1)), "bad", /最多 600 个/);
    await setGoalByUser(op(id), "长".repeat(GOAL_CHARS)); // 正好 600 字可以
    const ghost = `${tag()}nope`;
    await rejectsWith(setGoalByUser(op(ghost), "目标"), "nope", /没有这个进程/);
    assert.equal(existsSync(goalJsonPath(ghost, goals)), false);
    assert.equal((await userTexts(id)).length, before + 1, "只有那封 600 字的");
  });

  test("挂不上（context 满 8 项）：文件照写，信照寄，把原因带回去", async () => {
    const id = await begin();
    const eight = Array.from({ length: 8 }, (_, i) => join(work, `f${i}.md`));
    await talk(pipe, { op: "reconfigure", process: id, fields: { context: eight } }, (r) => r.type === "reconfigured" || r.type === "error");
    const r = await setGoalByUser(op(id), "目标");
    assert.equal(r.pending, false);
    assert.match(r.warn ?? "", /^没挂进会话：上下文文件已经有 8 个/);
    assert.equal(read(id)?.text, "目标");
    await waitFor("信到了", async () => ((await userTexts(id)).some((t) => t.startsWith("【目标】目标")) ? true : undefined));
  });

  test("连不上服务：抛 ConnectError，不写文件", async () => {
    const ghost = tag();
    await assert.rejects(setGoalByUser({ pipe: `\\\\.\\pipe\\tau-test-none-${process.pid}`, pid: ghost, dir: goals }, "目标"), ConnectError);
    assert.equal(existsSync(goalJsonPath(ghost, goals)), false);
  });
});

// ---------- 结束 ----------

describe("endGoalByUser 和告诉父进程", () => {
  async function family(): Promise<{ parent: string; kid: string }> {
    const parent = tag();
    plans.set(parent, "spawn");
    await talk(pipe, { op: "start", preset: "t", text: `${parent} 做点事`, id: parent }, (r) => r.type === "receipt");
    const kid = await waitFor("子进程", async () => (await ps()).find((p) => p.parent === parent));
    await idle(kid.id);
    return { parent, kid: kid.id };
  }
  const endLetters = async (id: string): Promise<string[]> => (await userTexts(id)).filter((t) => t.includes("【目标结束"));

  test("结束：status ended，种类 user，理由原样；父进程收到信，reported 记上", async () => {
    const { parent, kid } = await family();
    await put(kid, goal());
    await endGoalByUser(op(kid, { now: 7000 }), "我不要了\n换个做法");
    const g = read(kid)!;
    assert.equal(g.status, "ended");
    assert.deepEqual({ ...g.end }, { kind: "user", reason: "我不要了\n换个做法", at: 7000, reported: true });
    const letters = await waitFor("父进程收到", async () => {
      const l = await endLetters(parent);
      return l.length > 0 ? l : undefined;
    });
    assert.ok(letters[0]!.includes("【目标结束 · 你结束的】我不要了\n换个做法"), letters[0]);
  });

  test("没写理由：用默认的一句；没有父进程也照常记 reported", async () => {
    const id = await begin();
    await put(id, goal());
    await endGoalByUser(op(id));
    assert.equal(read(id)?.end?.reason, "你结束了目标。");
    assert.equal(read(id)?.end?.reported, true);
  });

  test("不在进行：报状态错误，文件不变", async () => {
    const id = await begin();
    await rejectsWith(endGoalByUser(op(id)), "state", /没有目标/);
    await put(id, { ...emptyGoal(), steps: [{ text: "只有清单", status: "todo" }] });
    await rejectsWith(endGoalByUser(op(id)), "state", /没有目标/);
    await put(id, goal({ status: "ended", end: { kind: "done", reason: "好了", at: 9 } }));
    await rejectsWith(endGoalByUser(op(id)), "state", /已经结束（完成）/);
    assert.equal(read(id)?.end?.kind, "done");
    await rejectsWith(endGoalByUser(op(id), "长".repeat(2001)), "bad", /最多 2000 个/);
    await rejectsWith(endGoalByUser(op(`${tag()}nope`)), "nope", /没有这个进程/);
  });

  test("goalStateLine：进行中、已结束写种类和理由（理由压成一行）", () => {
    assert.equal(goalStateLine(null), null);
    assert.equal(goalStateLine({ ...emptyGoal() }), null);
    assert.equal(goalStateLine(goal()), "目标：进行中");
    assert.equal(goalStateLine(goal({ status: "ended", end: { kind: "blocked", reason: "要你\n选一个", at: 1 } })), "目标：已结束 · 需要你：要你 选一个");
  });
});

// ---------- 接着跑 ----------

describe("resumeGoal", () => {
  test("已结束的目标接着跑：状态回到进行中，handled 记成 since，寄续跑信，先寄后记 resumes", async () => {
    const id = await begin();
    const since = (await view(id)).since as number;
    await put(id, goal({
      status: "ended",
      end: { kind: "blocked", reason: "要你定", at: 9, reported: true },
      idleRuns: 2,
      resumes: [{ at: 1, idle: 0 }],
      steps: [{ text: "读代码", status: "done" }, { text: "改代码", status: "now" }, { text: "跑测试", status: "todo" }],
    }));
    const r = await resumeGoal(op(id, { now: 8000 }));
    assert.deepEqual(r, { pending: false, n: 2 });
    const g = read(id)!;
    assert.equal(g.status, "run");
    assert.equal(g.end, undefined);
    assert.equal(g.idleRuns, 0);
    assert.equal(g.handled, since);
    assert.deepEqual(g.resumes, [{ at: 1, idle: 0 }, { at: 8000, idle: 0 }]);
    const letter = await waitFor("续跑信到了", async () => (await userTexts(id)).find((t) => t.startsWith(RESUME_PREFIX)));
    assert.equal(letter, "【目标续跑 02】目标没结束，剩 2 步，下一步：改代码。接着做；做完了，或有只能由用户定的事，用 goal_end 写理由结束。");
  });

  test("没有清单：续跑信不写剩几步", async () => {
    const id = await begin();
    await put(id, goal({ status: "ended", end: { kind: "stuck", reason: "卡了", at: 9 } }));
    await resumeGoal(op(id));
    const letter = await waitFor("续跑信到了", async () => (await userTexts(id)).find((t) => t.startsWith(RESUME_PREFIX)));
    assert.equal(letter, "【目标续跑 01】目标没结束，接着做；做完了，或有只能由用户定的事，用 goal_end 写理由结束。");
  });

  test("收起过的目标接着跑：md 挂回会话", async () => {
    const id = await begin();
    await put(id, goal({ status: "ended", end: { kind: "done", reason: "好了", at: 9 }, cleared: true }));
    assert.equal((await contextOf(id)).includes(goalMdPath(id, goals)), false);
    const r = await resumeGoal(op(id));
    assert.equal(r.pending, true);
    assert.equal((await contextOf(id))[0], goalMdPath(id, goals));
    assert.equal(read(id)?.cleared, undefined);
  });

  test("没有目标、目标还在进行：报状态错误；进程不在：nope；寄信失败不记 resumes", async () => {
    const id = await begin();
    await rejectsWith(resumeGoal(op(id)), "state", /没有目标/);
    await put(id, goal());
    await rejectsWith(resumeGoal(op(id)), "state", /还在进行/);
    await rejectsWith(resumeGoal(op(`${tag()}nope`)), "nope", /没有这个进程/);
    assert.deepEqual(read(id)?.resumes, []);
    // 连不上服务：一个字也没写。
    await put(id, goal({ status: "ended", end: { kind: "done", reason: "好了", at: 9 } }));
    await assert.rejects(resumeGoal({ pipe: `\\\\.\\pipe\\tau-test-none-${process.pid}`, pid: id, dir: goals }), ConnectError);
    assert.equal(read(id)?.status, "ended");
  });
});

// ---------- 收起 ----------

describe("clearGoal", () => {
  test("收起：context 里没有 md，json 和 md 留着，记 cleared", async () => {
    const id = await begin();
    await put(id, goal({ status: "ended", end: { kind: "done", reason: "好了", at: 9 } }));
    await attachGoal(pipe, id, goalMdPath(id, goals));
    assert.equal((await contextOf(id))[0], goalMdPath(id, goals));
    const r = await clearGoal(op(id));
    assert.deepEqual(r, { pending: false }, "拿掉以后和现在的快照一样：待换配置没有了");
    assert.equal((await contextOf(id)).includes(goalMdPath(id, goals)), false);
    assert.equal(existsSync(goalJsonPath(id, goals)), true);
    assert.equal(existsSync(goalMdPath(id, goals)), true);
    assert.equal(read(id)?.cleared, true);
    // 再收一次：什么都不发，不报错。
    assert.deepEqual(await clearGoal(op(id)), { pending: false });
  });

  test("进行中的目标先要结束：报状态错误，md 还在 context 里；没有目标也报错", async () => {
    const id = await begin();
    await rejectsWith(clearGoal(op(id)), "state", /没有目标/);
    await put(id, goal());
    await attachGoal(pipe, id, goalMdPath(id, goals));
    await rejectsWith(clearGoal(op(id)), "state", /还在进行/);
    assert.equal((await contextOf(id))[0], goalMdPath(id, goals));
    assert.equal(read(id)?.cleared, undefined);
    await rejectsWith(clearGoal(op(`${tag()}nope`)), "nope", /没有这个进程/);
  });
});
