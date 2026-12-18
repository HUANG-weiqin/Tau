// todo、goal_set、goal_end（extras/tools/goal.ts，D123）：规则、兜底、结果文字，和挂进会话（真的测试服务、临时管道和临时家目录，不碰 ~/.tau）。
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { sqliteMemory } from "../../../src/memory/kv.ts";
import { serve } from "../../../src/server/serve.ts";
import type { Service } from "../../../src/server/serve.ts";
import { CATALOG } from "../../../extras/tools/catalog.ts";
import { talk } from "../../../extras/tools/client.ts";
import { takeNotes } from "../../../extras/tools/common.ts";
import { goalEnd, goalSet, todo } from "../../../extras/tools/goal.ts";
import { emptyGoal, goalJsonPath, goalMdPath, readGoal, updateGoal } from "../../../extras/tools/goal_store.ts";
import type { Goal } from "../../../extras/tools/goal_store.ts";

let dir = "";
let home = "";
let work = "";
let pipe = "";
let svc: Service;
let savedProfile: string | undefined;
let seq = 0;

before(async () => {
  for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith("TAU_")) delete process.env[k];
  dir = mkdtempSync(join(tmpdir(), "tau-goaltools-"));
  home = join(dir, "home");
  work = join(dir, "work");
  mkdirSync(join(home, ".tau", "presets"), { recursive: true });
  mkdirSync(join(home, ".tau", "tools"), { recursive: true });
  mkdirSync(work);
  savedProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = home;
  pipe = `\\\\.\\pipe\\tau-test-goaltools-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const faux = fauxProvider({ models: [{ id: "m", contextWindow: 200_000 }] });
  faux.setResponses(Array.from({ length: 200 }, () => () => fauxAssistantMessage(fauxText("好"))));
  const models = createModels();
  models.setProvider(faux.provider);
  const model = `${faux.getModel().provider}/m`;
  writeFileSync(join(work, "base.md"), "基础说明");
  writeFileSync(join(home, ".tau", "presets", "t.md"), `---\nworkdir: ${work}\nmodel: ${model}\ntools: bash\ncontext: ${join(work, "base.md")}\n---\n你是测试助手。\n`);
  svc = await serve({ pipe, dbPath: join(dir, "tau.db"), presetsDir: join(home, ".tau", "presets"), toolsDir: join(home, ".tau", "tools"), models, memory: sqliteMemory });
});

after(async () => {
  await svc.close();
  if (savedProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedProfile;
  rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
});

const newId = (): string => `t${process.pid}x${seq++}`;
const goal = (over: Partial<Goal> = {}): Goal => ({ ...emptyGoal(), text: "把测试跑通", by: "user", at: 1000, status: "run", ...over });
const NOW = 5000;

async function start(): Promise<string> {
  const id = newId();
  const ok = await talk(pipe, { op: "start", preset: "t", text: "你好", id }, (r) => {
    if (r.type === "error") throw new Error(r.message);
    return r.type === "final";
  });
  assert.ok(ok);
  return id;
}

async function ctx(id: string): Promise<string[]> {
  let out: any;
  await talk(pipe, { op: "inspect", process: id }, (r) => {
    if (r.type === "process") out = r.process;
    return r.type === "inspected";
  });
  return (out.next ?? out.preset).context ?? [];
}

/** 不连服务的进程 ID：目标文件照写，挂不上。 */
const DEAD = `\\\\.\\pipe\\tau-test-goaltools-dead-${process.pid}`;
const o = (proc: string, extra: { pipe?: string; now?: number } = {}) => ({ proc, pipe: extra.pipe ?? pipe, now: extra.now ?? NOW });
const st = (...a: [string, "todo" | "now" | "done"][]) => a.map(([text, status]) => ({ text, status }));

/** 调用必须被拒；返回错误文字。 */
async function refused(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    takeNotes();
    return (e as Error).message;
  }
  throw new Error("本该被拒");
}

describe("todo", () => {
  test("整份替换，回显清单和目标状态；没有目标写没有目标", async () => {
    const id = await start();
    const r1 = await todo({ steps: st(["读代码", "now"], ["改代码", "todo"]) }, o(id));
    assert.equal(r1, "清单已更新，共 2 步：\n1. [>] 读代码\n2. [ ] 改代码\n目标：没有目标。");
    const r2 = await todo({ steps: st(["读代码", "done"], ["改代码", "now"], ["跑测试", "todo"]) }, o(id));
    assert.equal(r2, "清单已更新，共 3 步：\n1. [x] 读代码\n2. [>] 改代码\n3. [ ] 跑测试\n目标：没有目标。");
    assert.deepEqual(readGoal(id)?.steps.map((s) => s.text), ["读代码", "改代码", "跑测试"]);
    assert.equal(await todo({ steps: st(["读代码", "done"], ["改代码", "now"], ["跑测试", "todo"]) }, o(id)), r2, "同样的情况一字不差");
    assert.equal(takeNotes(), "");
  });

  test("有目标时回显目标的状态", async () => {
    const id = newId();
    await updateGoal(id, () => goal());
    assert.match(await todo({ steps: st(["甲", "todo"]) }, o(id, { pipe: DEAD })), /\n目标：进行中。/);
    await updateGoal(id, (c) => ({ ...c!, status: "ended", end: { kind: "blocked", reason: "r", at: 1 } }));
    assert.match(await todo({ steps: st(["甲", "todo"]) }, o(id, { pipe: DEAD })), /\n目标：已结束（需要你）。/);
  });

  test("at：原来不是 done 现在是 done 记成现在；原来有 at 的不改；没 done 的没有 at", async () => {
    const id = newId();
    await todo({ steps: st(["甲", "now"], ["乙", "todo"]) }, o(id, { pipe: DEAD, now: 100 }));
    assert.deepEqual(readGoal(id)?.steps, [{ text: "甲", status: "now" }, { text: "乙", status: "todo" }]);
    await todo({ steps: st(["甲", "done"], ["乙", "now"]) }, o(id, { pipe: DEAD, now: 200 }));
    assert.deepEqual(readGoal(id)?.steps, [{ text: "甲", status: "done", at: 200 }, { text: "乙", status: "now" }]);
    await todo({ steps: st(["甲", "done"], ["乙", "done"], ["丙", "now"]) }, o(id, { pipe: DEAD, now: 300 }));
    assert.deepEqual(readGoal(id)?.steps, [{ text: "甲", status: "done", at: 200 }, { text: "乙", status: "done", at: 300 }, { text: "丙", status: "now" }]);
  });

  test("保留目标的其它字段：只换 steps", async () => {
    const id = newId();
    await updateGoal(id, () => goal({ resumes: [{ at: 1, idle: 0 }], idleRuns: 2, handled: 7 }));
    await todo({ steps: st(["甲", "todo"]) }, o(id, { pipe: DEAD }));
    const g = readGoal(id)!;
    assert.deepEqual([g.text, g.by, g.status, g.idleRuns, g.handled, g.resumes.length], ["把测试跑通", "user", "run", 2, 7, 1]);
  });

  test("超过 20 项、两项 now、空 text、81 字被拒，不动文件", async () => {
    const id = newId();
    await todo({ steps: st(["原来的", "todo"]) }, o(id, { pipe: DEAD }));
    const many = Array.from({ length: 21 }, (_, i) => ({ text: `步${i}`, status: "todo" }));
    assert.match(await refused(todo({ steps: many }, o(id))), /最多 20 步，你给了 21 步/);
    assert.match(await refused(todo({ steps: st(["甲", "now"], ["乙", "now"]) }, o(id))), /只能有一步 now.*第 1、2 步/);
    assert.match(await refused(todo({ steps: [{ text: "  ", status: "todo" }] }, o(id))), /第 1 步 text 是空的/);
    assert.match(await refused(todo({ steps: [{ text: "长".repeat(81), status: "todo" }] }, o(id))), /第 1 步 text 有 81 个字，最多 80/);
    await todo({ steps: [{ text: "长".repeat(80), status: "todo" }, ...Array.from({ length: 19 }, (_, i) => ({ text: `步${i}`, status: "todo" }))] }, o(id, { pipe: DEAD }));
    assert.equal(readGoal(id)?.steps.length, 20, "刚好 20 项、80 字都行");
    await todo({ steps: st(["原来的", "todo"]) }, o(id, { pipe: DEAD }));
    await refused(todo({ steps: many }, o(id)));
    assert.deepEqual(readGoal(id)?.steps, [{ text: "原来的", status: "todo" }]);
  });

  test("不认识的 status、缺 text、缺 steps：拒绝，错误里有能照抄的调用", async () => {
    const id = newId();
    const e1 = await refused(todo({ steps: [{ text: "甲", status: "doing" }] }, o(id)));
    assert.match(e1, /第 1 步 status 不对/);
    assert.ok(e1.includes('todo {"steps": [{"text": "读代码", "status": "done"}'));
    assert.match(await refused(todo({ steps: [{ status: "todo" }] }, o(id))), /第 1 步 text 是空的/);
    assert.match(await refused(todo({ steps: [{ text: 5, status: "todo" }] }, o(id))), /第 1 步 text 是空的/);
    assert.match(await refused(todo({ steps: [3] }, o(id))), /第 1 步要写成/);
    assert.match(await refused(todo({ steps: "做三件事" }, o(id))), /steps 要是数组，不是字符串/);
    assert.match(await refused(todo({}, o(id))), /todo 缺参数 steps/);
    assert.equal(readGoal(id), null);
  });

  test("兜底：字符串的步骤当作 todo，带注", async () => {
    const id = newId();
    const r = await todo({ steps: ["读代码", { text: "改代码", status: "now" }] }, o(id, { pipe: DEAD }));
    assert.match(r, /1\. \[ \] 读代码\n2\. \[>\] 改代码/);
    assert.equal(takeNotes(), "注：字符串的步骤当作 status 为 todo 的步骤。");
  });

  test("兜底：步骤里多出来的键（去重）丢掉，缺 status 当作 todo，各带注", async () => {
    const id = newId();
    const r = await todo({ steps: [{ text: "甲", status: "done", id: 1, activeForm: "做甲" }, { text: "乙", id: 2, priority: "high" }] }, o(id, { pipe: DEAD }));
    assert.match(r, /1\. \[x\] 甲\n2\. \[ \] 乙/);
    assert.equal(takeNotes(), "注：没写 status 的步骤当作 todo；步骤里的 id、activeForm、priority 忽略了。");
    assert.deepEqual(readGoal(id)?.steps.map((x) => Object.keys(x).sort()), [["at", "status", "text"], ["status", "text"]]);
  });

  test("兜底：别家的 status 词（大小写、空格、连字符不分），带注", async () => {
    const id = newId();
    const r = await todo({ steps: [{ text: "甲", status: "Completed" }, { text: "乙", status: "in_progress" }, { text: "丙", status: "Pending" }] }, o(id, { pipe: DEAD }));
    assert.match(r, /1\. \[x\] 甲\n2\. \[>\] 乙\n3\. \[ \] 丙/);
    assert.equal(takeNotes(), "注：status Completed 当作 done；status in_progress 当作 now；status Pending 当作 todo。");
    await todo({ steps: [{ text: "丁", status: " In Progress " }] }, o(id, { pipe: DEAD }));
    assert.equal(readGoal(id)?.steps[0]?.status, "now");
    assert.equal(takeNotes(), "注：status  In Progress  当作 now。");
  });

  test("兜底：steps 整个是 JSON 字符串，带注；解析不出数组的拒绝", async () => {
    const id = newId();
    const r = await todo({ steps: JSON.stringify(st(["甲", "done"], ["乙", "now"])) }, o(id, { pipe: DEAD }));
    assert.match(r, /1\. \[x\] 甲\n2\. \[>\] 乙/);
    assert.equal(takeNotes(), "注：steps 是字符串，按 JSON 数组解析了。");
    assert.match(await refused(todo({ steps: '{"text": "甲"}' }, o(id))), /steps 要是数组/);
  });

  test("多出来的参数被拒，文件不动", async () => {
    const id = newId();
    const e = await refused(todo({ steps: st(["甲", "todo"]), dry_run: true }, o(id)));
    assert.match(e, /todo 没有参数 dry_run/);
    assert.equal(existsSync(goalJsonPath(id)), false);
  });

  test("写出非空清单：md 挂进会话排第一；已在第一个再写不动；清空不报错", async () => {
    const id = await start();
    const md = goalMdPath(id);
    const base = join(work, "base.md");
    assert.deepEqual(await ctx(id), [base]);
    await todo({ steps: st(["甲", "now"]) }, o(id));
    assert.deepEqual(await ctx(id), [md, base]);
    const before = await ctx(id);
    await todo({ steps: st(["甲", "done"], ["乙", "now"]) }, o(id));
    assert.deepEqual(await ctx(id), before, "已在第一个：再写什么都不发");
    const cleared = await todo({ steps: [] }, o(id));
    assert.equal(cleared, "清单已清空。\n目标：没有目标。");
    assert.deepEqual(readGoal(id)?.steps, []);
    assert.ok(existsSync(md), "md 还在，会话里挂着它");
    assert.equal(await todo({ steps: [] }, o(id)), cleared);
  });

  test("连不上服务：文件照写，结果写明没挂进会话，不抛", async () => {
    const id = newId();
    const r = await todo({ steps: st(["甲", "now"]) }, o(id, { pipe: DEAD }));
    assert.match(r, /^清单已更新，共 1 步：\n1\. \[>\] 甲\n目标：没有目标。\n没挂进会话：连不上 tau 服务/);
    assert.equal(readGoal(id)?.steps[0]?.text, "甲");
    assert.match(readFileSync(goalMdPath(id), "utf8"), /甲/);
  });

  test("上次没挂上，服务恢复后再写一次就挂上了", async () => {
    const id = await start();
    const r1 = await todo({ steps: st(["甲", "now"]) }, o(id, { pipe: DEAD }));
    assert.match(r1, /没挂进会话/);
    assert.deepEqual(await ctx(id), [join(work, "base.md")]);
    const r2 = await todo({ steps: st(["甲", "done"]) }, o(id));
    assert.doesNotMatch(r2, /没挂进会话/);
    assert.deepEqual(await ctx(id), [goalMdPath(id), join(work, "base.md")]);
  });

  test("context 满 8 项：错误原样放进结果，文件照写", async () => {
    const id = await start();
    const eight = Array.from({ length: 8 }, (_, i) => join(work, `f${i}.md`));
    await talk(pipe, { op: "reconfigure", process: id, fields: { context: eight } }, (r) => r.type === "reconfigured" || r.type === "error");
    const r = await todo({ steps: st(["甲", "todo"]) }, o(id));
    assert.ok(r.endsWith("没挂进会话：上下文文件已经有 8 个，挂不上目标文件。先在“改这个会话”里去掉一个，再设目标。"), r);
    assert.equal(readGoal(id)?.steps[0]?.text, "甲");
  });
});

describe("goal_set", () => {
  test("设目标：by 是 model，进行中；回显目标，说明续跑和怎样结束；挂进会话", async () => {
    const id = await start();
    const r = await goalSet({ text: "把登录改好" }, o(id));
    assert.equal(r, "目标已设：把登录改好\n从现在起，你停下会被自动续跑，直到你用 goal_end 结束。\n做完了，或有只能由用户定的事，用 goal_end 写理由结束。\n这一段里你靠这条结果记住目标；换段以后它在系统提示词里。");
    const g = readGoal(id)!;
    assert.deepEqual([g.text, g.by, g.status, g.at, g.idleRuns, g.resumes.length], ["把登录改好", "model", "run", NOW, 0, 0]);
    assert.equal(g.end, undefined);
    assert.equal((await ctx(id))[0], goalMdPath(id));
  });

  test("挂上就生效（不进待换配置）时不说“靠这条结果记住”", async () => {
    const id = await start();
    const kid = newId();
    await talk(pipe, { op: "fork", process: id, before: 0, id: kid }, (r) => {
      if (r.type === "error") throw new Error(r.message);
      return r.type === "receipt";
    });
    const r = await goalSet({ text: "目标" }, o(kid));
    assert.equal(r, "目标已设：目标\n从现在起，你停下会被自动续跑，直到你用 goal_end 结束。\n做完了，或有只能由用户定的事，用 goal_end 写理由结束。");
  });

  test("用户设的、还在进行的目标：拒绝，说明改不了，指向 goal_end blocked；文件不变", async () => {
    const id = newId();
    await updateGoal(id, () => goal());
    const e = await refused(goalSet({ text: "换一个" }, o(id)));
    assert.match(e, /^改不了用户设的目标：它还在进行。/);
    assert.ok(e.includes('goal_end {"result": "blocked", "reason": "<要用户定什么>"}'));
    assert.equal(readGoal(id)?.text, "把测试跑通");
  });

  test("能换掉自己设的目标：清掉 end、cleared、resumes、idleRuns，保留 steps 和 handled", async () => {
    const id = newId();
    await updateGoal(id, () => goal({ by: "model", status: "ended", end: { kind: "stuck", reason: "r", at: 2 }, cleared: true, resumes: [{ at: 1, idle: 1 }], idleRuns: 3, handled: 9, steps: st(["甲", "done"]) }));
    await goalSet({ text: "新目标" }, o(id, { pipe: DEAD }));
    const g = readGoal(id)!;
    assert.deepEqual(g, { text: "新目标", by: "model", at: NOW, status: "run", steps: [{ text: "甲", status: "done" }], resumes: [], idleRuns: 0, handled: 9 });
    assert.equal("end" in g || "cleared" in g, false);
    await goalSet({ text: "再换一个" }, o(id, { pipe: DEAD }));
    assert.equal(readGoal(id)?.text, "再换一个", "自己设的、还在进行的也能换");
  });

  test("能换掉已结束的用户目标", async () => {
    const id = newId();
    await updateGoal(id, () => goal({ status: "ended", end: { kind: "blocked", reason: "要你选", at: 2 } }));
    await goalSet({ text: "我接着做" }, o(id, { pipe: DEAD }));
    const g = readGoal(id)!;
    assert.deepEqual([g.text, g.by, g.status, g.end], ["我接着做", "model", "run", undefined]);
  });

  test("text 空、601 字被拒；600 字行；多出来的参数被拒", async () => {
    const id = newId();
    assert.match(await refused(goalSet({ text: "  " }, o(id))), /text 是空的/);
    assert.match(await refused(goalSet({ text: "长".repeat(601) }, o(id))), /有 601 个字，最多 600/);
    assert.match(await refused(goalSet({ text: "好", steps: [] }, o(id))), /goal_set 没有参数 steps/);
    assert.match(await refused(goalSet({}, o(id))), /goal_set 缺参数 text/);
    assert.equal(readGoal(id), null);
    await goalSet({ text: "长".repeat(600) }, o(id, { pipe: DEAD }));
    assert.equal(readGoal(id)?.text?.length, 600);
  });

  test("连不上服务：文件照写，结果写明没挂上；context 满 8 项：错误放进结果", async () => {
    const id = newId();
    const r = await goalSet({ text: "目标" }, o(id, { pipe: DEAD }));
    assert.match(r, /\n没挂进会话：连不上 tau 服务/);
    assert.equal(readGoal(id)?.status, "run");
    const full = await start();
    const eight = Array.from({ length: 8 }, (_, i) => join(work, `f${i}.md`));
    await talk(pipe, { op: "reconfigure", process: full, fields: { context: eight } }, (x) => x.type === "reconfigured" || x.type === "error");
    const r2 = await goalSet({ text: "目标" }, o(full));
    assert.ok(r2.endsWith("没挂进会话：上下文文件已经有 8 个，挂不上目标文件。先在“改这个会话”里去掉一个，再设目标。"));
    assert.equal(readGoal(full)?.text, "目标");
  });

  test("保留清单：设目标前写的步骤还在", async () => {
    const id = newId();
    await todo({ steps: st(["甲", "now"]) }, o(id, { pipe: DEAD }));
    await goalSet({ text: "目标" }, o(id, { pipe: DEAD }));
    assert.deepEqual(readGoal(id)?.steps, [{ text: "甲", status: "now" }]);
  });
});

describe("goal_end", () => {
  const dead = (id: string) => o(id, { pipe: DEAD });

  test("done：结束，理由原样存；结果说明不再续跑", async () => {
    const id = newId();
    await updateGoal(id, () => goal({ steps: st(["甲", "done"]) }));
    const r = await goalEnd({ result: "done", reason: "  全做完了，测试都过。\n" }, dead(id));
    assert.equal(r, "目标已结束（完成）。不会再被续跑。");
    const g = readGoal(id)!;
    assert.equal(g.status, "ended");
    assert.deepEqual(g.end, { kind: "done", reason: "  全做完了，测试都过。\n", at: NOW });
    assert.match(readFileSync(goalMdPath(id), "utf8"), /已结束 · 完成/);
  });

  test("done 而清单还有没做完的：拒绝，列出这几步，目标不动", async () => {
    const id = newId();
    await updateGoal(id, () => goal({ steps: st(["甲", "done"], ["乙", "now"], ["丙", "todo"]) }));
    const e = await refused(goalEnd({ result: "done", reason: "完了" }, dead(id)));
    assert.equal(e, "清单里还有没做完的步骤：\n2. [>] 乙\n3. [ ] 丙\n先做完它们；或者用 todo 改清单（去掉不做的步骤，并在 reason 里写明为什么不做），再用 goal_end 结束。");
    assert.equal(readGoal(id)?.status, "run");
    await todo({ steps: st(["甲", "done"], ["乙", "done"], ["丙", "done"]) }, dead(id));
    await goalEnd({ result: "done", reason: "完了" }, dead(id));
    assert.equal(readGoal(id)?.end?.kind, "done");
  });

  test("blocked：清单没做完也能结束；结果多一句用户回信会接着跑", async () => {
    const id = newId();
    await updateGoal(id, () => goal({ steps: st(["甲", "now"]) }));
    const r = await goalEnd({ result: "blocked", reason: "要你定用哪个库" }, dead(id));
    assert.equal(r, "目标已结束（需要你）。不会再被续跑。\n用户回你的信时，目标会接着跑。");
    assert.deepEqual(readGoal(id)?.end, { kind: "blocked", reason: "要你定用哪个库", at: NOW });
  });

  test("没有目标、只有清单、目标已结束：拒绝", async () => {
    const none = newId();
    assert.equal(await refused(goalEnd({ result: "done", reason: "x" }, dead(none))), "没有进行中的目标，不用结束。需要目标时用 goal_set。");
    assert.equal(readGoal(none), null, "不留空文件");
    const only = newId();
    await updateGoal(only, () => ({ ...emptyGoal(), steps: st(["甲", "done"]) }));
    assert.match(await refused(goalEnd({ result: "done", reason: "x" }, dead(only))), /没有进行中的目标/);
    const ended = newId();
    await updateGoal(ended, () => goal({ status: "ended", end: { kind: "done", reason: "原来的", at: 2 } }));
    assert.match(await refused(goalEnd({ result: "blocked", reason: "x" }, dead(ended))), /没有进行中的目标/);
    assert.equal(readGoal(ended)?.end?.reason, "原来的");
  });

  test("reason 空、2001 字被拒；2000 字行；result 不对被拒", async () => {
    const id = newId();
    await updateGoal(id, () => goal());
    assert.match(await refused(goalEnd({ result: "done", reason: "" }, dead(id))), /reason 是空的：写做了什么、怎么验证的/);
    assert.match(await refused(goalEnd({ result: "blocked", reason: "   " }, dead(id))), /reason 是空的：写清楚要用户定什么/);
    assert.match(await refused(goalEnd({ result: "done", reason: "长".repeat(2001) }, dead(id))), /有 2001 个字，最多 2000/);
    const e = await refused(goalEnd({ result: "finished", reason: "x" }, dead(id)));
    assert.match(e, /result 只能是 done.*blocked/);
    assert.ok(e.includes('goal_end {"result": "blocked", "reason": "<要用户定什么>"}'));
    assert.match(await refused(goalEnd({ result: "done" }, dead(id))), /goal_end 缺参数 reason/);
    assert.equal(readGoal(id)?.status, "run");
    await goalEnd({ result: "blocked", reason: "长".repeat(2000) }, dead(id));
    assert.equal(readGoal(id)?.end?.reason.length, 2000);
  });

  test("多出来的参数被拒，目标不动", async () => {
    const id = newId();
    await updateGoal(id, () => goal());
    assert.match(await refused(goalEnd({ result: "done", reason: "x", force: true }, dead(id))), /goal_end 没有参数 force/);
    assert.equal(readGoal(id)?.status, "run");
  });

  test("结束后 goal_set 能重新设（自己的或已结束的）", async () => {
    const id = newId();
    await updateGoal(id, () => goal());
    await goalEnd({ result: "blocked", reason: "要你定" }, dead(id));
    await goalSet({ text: "接着做" }, dead(id));
    assert.deepEqual([readGoal(id)?.status, readGoal(id)?.by], ["run", "model"]);
  });
});

describe("工具定义", () => {
  test("三个工具在目录里，timeout 30，输出文字；描述各有要点", () => {
    for (const name of ["todo", "goal_set", "goal_end"]) {
      const e = CATALOG.find((c) => c.name === name)!;
      assert.ok(e, name);
      assert.deepEqual([e.timeout, e.output, e.script], [30, "text", `${name}.ts`]);
    }
    assert.match(CATALOG.find((c) => c.name === "todo")!.description, /整份替换/);
    assert.match(CATALOG.find((c) => c.name === "goal_set")!.description, /改不了用户设的目标/);
    assert.match(CATALOG.find((c) => c.name === "goal_end")!.description, /不要为了停下而结束目标/);
  });
});
