import assert from "node:assert/strict";
import { test } from "node:test";
import { continueLetter, goalLetter, GOAL_LETTER_TAIL, GOAL_PREFIX, KIND_ZH, RESUME_PREFIX } from "../../../extras/tools/goal_store.ts";
import { briefOf, BY_ZH, endKeys, goalCallView, goalKey, goalLetterText, GOAL_LETTER_TAIL as TAIL, GOAL_PREFIX as PREFIX, haltText, KINDS, parseResume, progressOf, reasonLayout, resumeText, RESUME_PREFIX as RPREFIX, stepsOfArgs, todoDiff, withGoalEnd } from "../../../extras/gui/web/lib/goal.js";
import type { GoalFile, GoalSummary } from "../../../extras/gui/web/lib/goal.js";
import { itemsOf, toItems } from "../../../extras/gui/web/lib/messages.js";

import { notifyText, trackResults } from "../../../extras/gui/web/lib/notify.js";
import { createGoalsData } from "../../../extras/gui/web/goalsdata.js";

type Msg = import("../../../extras/gui/web/lib/types.js").Message;

// ---- 消息的小工厂 ----
const letter = (text: string, ts = 1): Msg => ({ role: "user", content: text, timestamp: ts, tau: { letters: [{ from: { kind: "user" }, hops: 0, at: [0, text.length] }] } });
const asst = (content: unknown[], ts = 2, o: Record<string, unknown> = {}): Msg => ({ role: "assistant", content: content as never, timestamp: ts, ...o }) as Msg;
const call = (id: string, name: string, args: Record<string, unknown>) => ({ type: "toolCall", id, name, arguments: args });
const res = (id: string, name: string, isError = false, ts = 3): Msg => ({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: "ok" }], isError, timestamp: ts });
const say = (text: string, ts = 4) => asst([{ type: "text", text }], ts);
const todoArgs = (...s: [string, string][]) => ({ steps: s.map(([text, status]) => ({ text, status })) });

test("goal: 种类的词、前缀、固定的话和 goal_store 一致", () => {
  for (const k of Object.keys(KIND_ZH) as (keyof typeof KIND_ZH)[]) assert.equal(KINDS[k].word, KIND_ZH[k]);
  assert.equal(PREFIX, GOAL_PREFIX);
  assert.equal(RPREFIX, RESUME_PREFIX);
  assert.equal(TAIL, GOAL_LETTER_TAIL);
  assert.deepEqual(Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [k, v.by])), { done: "model", blocked: "model", stuck: "ui", error: "ui", stopped: "user", user: "user" });
  assert.equal(BY_ZH.ui, "界面按规则结束的");
});

test("goal: 每种结束目标条上的键", () => {
  const labels = (k: Parameters<typeof endKeys>[0]) => endKeys(k).map((x) => `${x.act}:${x.label}`);
  assert.deepEqual(labels("done"), ["resume:没做完", "collapse:收起"]);
  assert.deepEqual(labels("blocked"), ["reply:去回话", "collapse:收起"]);
  assert.deepEqual(labels("stuck"), ["resume:接着跑", "edit:改目标", "collapse:收起"]);
  assert.deepEqual(labels("error"), ["resume:接着跑", "collapse:收起"]);
  assert.deepEqual(labels("stopped"), ["resume:接着跑", "collapse:收起"]);
  assert.deepEqual(labels("user"), ["resume:接着跑", "collapse:收起"]);
});

test("goal: 认设目标的信——去掉前缀和末尾固定的一行；不是就 null", () => {
  assert.equal(goalLetterText(goalLetter("把测试跑绿\n再收尾")), "把测试跑绿\n再收尾");
  assert.equal(goalLetterText("【目标】只有前缀"), "只有前缀");
  assert.equal(goalLetterText("普通的信"), null);
  assert.equal(goalLetterText(" 【目标】前面有空格"), null);
});

test("goal: 认续跑信——编号、剩几步、下一步；没有清单的也认", () => {
  assert.deepEqual(parseResume(continueLetter(3, 5, "写 todo 工具")), { n: 3, left: 5, next: "写 todo 工具" });
  assert.deepEqual(parseResume(continueLetter(12, 0)), { n: 12, left: null, next: null });
  assert.equal(parseResume("目标续跑"), null);
  assert.equal(parseResume("普通"), null);
});

test("goal: todo 清单的差异——做完、开始做、新加；第一次是写下", () => {
  const a = [{ text: "读", status: "now" as const }, { text: "写", status: "todo" as const }];
  assert.deepEqual(todoDiff(null, a), { fresh: true, chips: [], removed: 0, done: 0, total: 2 });
  const b = [{ text: "读", status: "done" as const }, { text: "写", status: "now" as const }, { text: "测", status: "todo" as const }];
  assert.deepEqual(todoDiff(a, b), { fresh: false, chips: [{ k: "done", i: 0, text: "读" }, { k: "now", i: 1, text: "写" }, { k: "new", i: 2, text: "测" }], removed: 0, done: 1, total: 3 });
  assert.deepEqual(todoDiff(b, b).chips, []);
  assert.equal(todoDiff(b, [b[0]!]).removed, 2);
  assert.deepEqual(todoDiff([], a).fresh, true);
});

test("goal: todo 参数的别家写法——字符串步骤、别的状态词、整个是 JSON 字符串", () => {
  assert.deepEqual(stepsOfArgs({ steps: ["甲", { text: "乙", status: "in_progress" }, { text: "丙", status: "Completed", id: 1 }, 5] }), [{ text: "甲", status: "todo" }, { text: "乙", status: "now" }, { text: "丙", status: "done" }]);
  assert.deepEqual(stepsOfArgs({ steps: JSON.stringify([{ text: "甲", status: "done" }]) }), [{ text: "甲", status: "done" }]);
  assert.equal(stepsOfArgs({ steps: "不是 json" }), null);
  assert.equal(stepsOfArgs({}), null);
});

test("goal: 三个工具的视图——todo 只有成功的才更新上一次；goal_set、goal_end 的小牌", () => {
  const first = goalCallView("todo", todoArgs(["读", "now"], ["写", "todo"]), "ok", null);
  assert.equal(first.view?.kind === "todo" && first.view.label, "写下 2 步");
  const bad = goalCallView("todo", todoArgs(["读", "done"]), "error", first.last);
  assert.equal(bad.view?.failed, true);
  assert.equal(bad.last, first.last, "失败的不更新");
  const set = goalCallView("goal_set", { text: "做完" }, "ok", first.last);
  assert.deepEqual(set.view, { kind: "goalSet", failed: false, label: "设目标 · 写下 2 步", text: "做完", steps: 2 });
  assert.equal(goalCallView("goal_set", { text: "做完" }, "ok", null).view?.label, "设目标");
  assert.deepEqual(goalCallView("goal_end", { result: "done", reason: "好了" }, "ok", null).view, { kind: "goalEnd", failed: false, label: "结束目标：完成", result: "done", reason: "好了" });
  assert.equal(goalCallView("goal_end", { result: "blocked", reason: "x" }, "ok", null).view?.label, "结束目标：需要你");
  assert.equal(goalCallView("goal_end", { result: "done", reason: "x" }, "error", null).view?.failed, true);
  assert.equal(goalCallView("bash", { command: "ls" }, "ok", null).view, null);
});

test("goal: 消息变条目——设目标的信、todo 的工具条、模型设的目标、模型结束的目标", () => {
  const msgs: Msg[] = [
    letter(goalLetter("跑绿测试")),
    asst([call("a", "todo", todoArgs(["读", "now"], ["写", "todo"])), call("b", "goal_set", { text: "我的目标" })], 2),
    res("a", "todo"),
    res("b", "goal_set"),
    asst([call("c", "todo", todoArgs(["读", "done"], ["写", "now"]))], 5),
    res("c", "todo"),
    asst([call("d", "goal_end", { result: "done", reason: "好了" })], 7),
    res("d", "goal_end"),
  ];
  const items = itemsOf(msgs);
  assert.equal(items.length, 4, "设目标的信不再是用户的信");
  assert.deepEqual(items[0], { kind: "goalSet", seq: 0, ts: 1, text: "跑绿测试" });
  const a = items[1]!;
  assert.ok(a.kind === "assistant");
  assert.equal(a.calls[0]?.goal?.kind, "todo");
  assert.equal(a.calls[1]?.goal?.kind === "goalSet" && a.calls[1].goal.steps, 2);
  const c = items[2]!;
  assert.ok(c.kind === "assistant");
  const v = c.calls[0]?.goal;
  assert.ok(v?.kind === "todo");
  assert.deepEqual(v.chips.map((x) => `${x.k}${x.i}`), ["done0", "now1"]);
  const d = items[3]!;
  assert.ok(d.kind === "assistant");
  assert.equal(d.calls[0]?.goal?.label, "结束目标：完成");
  assert.equal(itemsOf(msgs), items, "按消息数组缓存");
});

test("goal: 一条消息合并了几封信，按 at 切开逐封认；别的信照旧是用户的信", () => {
  const a = goalLetter("目标甲");
  const b = "顺便问一句";
  const text = `${a}\n\n${b}`;
  const m: Msg = { role: "user", content: text, timestamp: 1, tau: { letters: [{ from: { kind: "user" }, hops: 0, at: [0, a.length] }, { from: { kind: "user" }, hops: 0, at: [a.length + 2, text.length] }] } };
  const items = toItems([m]);
  assert.deepEqual(items.map((x) => x.kind), ["user", "goalSet"]);
  const u = items[0]!;
  assert.ok(u.kind === "user");
  assert.deepEqual(u.letters.map((l) => l.text), [b]);
  // 别的进程寄来的、正文也是前缀的信，不认
  const other: Msg = { role: "user", content: "【目标续跑 01】目标没结束，接着做", timestamp: 1, tau: { letters: [{ from: { kind: "process", id: "p2", preset: "x" }, hops: 1, at: [0, 20] }] } };
  assert.equal(toItems([other])[0]?.kind, "user");
});

test("goal: 停在半路——正常结束、紧接着续跑；k/n 读本段的清单，没有就不写数", () => {
  const msgs: Msg[] = [
    letter(goalLetter("干活")),
    asst([call("a", "todo", todoArgs(["一", "done"], ["二", "now"], ["三", "todo"]))], 2),
    res("a", "todo"),
    say("先到这", 4),
    letter(continueLetter(1, 2, "二"), 5),
  ];
  const items = toItems(msgs);
  assert.deepEqual(items.map((x) => x.kind), ["goalSet", "assistant", "assistant", "halt", "resume"]);
  const halt = items[3]!;
  assert.ok(halt.kind === "halt");
  assert.deepEqual([halt.k, halt.n, halt.left], [1, 3, 2]);
  assert.equal(haltText(halt), "这一轮正常结束，目标停在 1/3，它没结束目标");
  const r = items[4]!;
  assert.ok(r.kind === "resume");
  assert.deepEqual([r.n, r.left, r.next, r.from, r.idle], [1, 2, "二", { k: 1, n: 3 }, false]);
  assert.equal(resumeText(r), "上一轮停在 1/3，目标没结束，剩 2 步");
  // 没有清单（换过段）：不写数
  const noList = toItems([say("先到这", 1), letter(continueLetter(1, 0), 2)]);
  const h = noList.find((x) => x.kind === "halt");
  assert.ok(h && h.kind === "halt");
  assert.equal(haltText(h), "这一轮正常结束，目标没结束");
  // 上一轮不是正常结束（停在工具调用上、出错）：不画
  assert.equal(toItems([asst([call("a", "bash", {})], 1), res("a", "bash", false, 2), letter(continueLetter(1, 0), 3)]).some((x) => x.kind === "halt"), false);
  assert.equal(toItems([asst([], 1, { stopReason: "error" }), letter(continueLetter(1, 0), 2)]).some((x) => x.kind === "halt"), false);
});

test("goal: 没有动作的续跑——连续几次、有动作就清零", () => {
  const msgs: Msg[] = [
    letter(goalLetter("干活"), 1),
    asst([call("a", "bash", {})], 2),
    res("a", "bash"),
    say("停", 4),
    letter(continueLetter(1, 0), 5), // 上一轮有动作
    say("没动作", 6),
    letter(continueLetter(2, 0), 7), // 上一轮没有动作 1
    say("还是没动作", 8),
    letter(continueLetter(3, 0), 9), // 2
    asst([call("b", "bash", {})], 10),
    res("b", "bash"),
    say("停", 12),
    letter(continueLetter(4, 0), 13), // 有动作，清零
  ];
  const rs = toItems(msgs).flatMap((x) => (x.kind === "resume" ? [x] : []));
  assert.deepEqual(rs.map((r) => [r.n, r.idle, r.idleRun]), [[1, false, 0], [2, true, 1], [3, true, 2], [4, false, 0]]);
  assert.equal(resumeText(rs[2]!), "没有动作的续跑 2/3");
});

test("goal: 摘要——进行中、各种结束、收起、没有目标", () => {
  const base: GoalSummary = { process: "p", text: "把测试跑绿", by: "user", at: 1, status: "run", cleared: false, stepsDone: 2, stepsTotal: 7, step: "写桥", stepN: 3, resumes: 3, idleRuns: 0 };
  assert.deepEqual(briefOf(base), { state: "run", kind: null, word: "进行中", by: "user", done: 2, total: 7, step: "写桥", stepN: 3, resumes: 3, idleRuns: 0, line: "目标 03 · 写桥" });
  assert.equal(briefOf({ ...base, stepN: undefined })?.line, "目标 · 写桥", "没有序号不写编号");
  assert.equal(briefOf({ ...base, step: null, stepN: null })?.line, "目标 · 把测试跑绿");
  const ended = briefOf({ ...base, status: "ended", end: { kind: "blocked", reason: "\n**要你定**：内核改不改\n第二行", at: 9 } });
  assert.equal(ended?.state, "ended");
  assert.equal(ended?.word, "需要你");
  assert.equal(ended?.line, "目标结束 · 需要你 · 要你定：内核改不改");
  assert.equal(briefOf({ ...base, cleared: true }), null);
  assert.equal(briefOf({ process: "p", cleared: false, stepsDone: 1, stepsTotal: 2, step: "x", resumes: 0, idleRuns: 0 }), null, "只有清单没有目标");
  assert.equal(briefOf(undefined), null);
  assert.deepEqual(progressOf([{ status: "done" }, { status: "todo" }]), { k: 1, n: 2 });
  assert.equal(progressOf(null), null);
});

test("goal: 理由的版式", () => {
  assert.deepEqual(reasonLayout("done", "7 步做完。\n- 甲\n2. 乙"), { whole: false, lead: "7 步做完。", rest: ["甲", "乙"] });
  assert.deepEqual(reasonLayout("blocked", "要你定\n哪个"), { whole: true, lead: "要你定\n哪个", rest: [] });
});

test("goal: 结束卡按目标文件的结束时刻插进消息流；更早的段不插；不改传进来的数组", () => {
  const msgs: Msg[] = [letter("x", 100), say("a", 200), say("b", 300), say("c", 900)];
  const items = itemsOf(msgs);
  const g = (end: GoalFile["end"]): GoalFile => ({ text: "t", by: "model", at: 50, status: "ended", ...(end ? { end } : {}), steps: [{ text: "s", status: "done" }, { text: "u", status: "todo" }], resumes: [{ at: 1, idle: 0 }], idleRuns: 0 });
  const out = withGoalEnd(items, g({ kind: "stuck", reason: "停在第 2 步", at: 350 }), msgs);
  assert.deepEqual(out.map((x) => x.kind), ["user", "assistant", "assistant", "goalEnd", "assistant"]);
  const card = out[3];
  assert.equal(card.seq, 2.5);
  assert.deepEqual([card.endKind, card.by, card.done, card.total, card.resumes, card.ms], ["stuck", "ui", 1, 2, 1, 300]);
  assert.equal(items.length, 4);
  assert.equal(withGoalEnd(items, g({ kind: "done", reason: "x", at: 99 }), msgs).length, 4, "第一条消息之前结束的属于更早的段");
  assert.equal(withGoalEnd(items, { ...g(undefined), status: "run" }, msgs), items);
  assert.equal(withGoalEnd(items, null, msgs), items);
  assert.equal(withGoalEnd(items, g({ kind: "user", reason: "x", at: 5000 }), msgs).at(-1)?.kind, "goalEnd");
  // base：消息是段里的一截
  assert.equal(withGoalEnd(itemsOf(msgs.slice(1), 1), g({ kind: "done", reason: "x", at: 250 }), msgs.slice(1), 1).find((x) => x.kind === "goalEnd")?.seq, 1.5);
  // 带折叠条：按折叠条的起点比（这里锚点是第 1 条消息，序号 10，加 0.5）
  const folded = [{ kind: "fold", count: 5, from: 10, to: 14 }, { kind: "assistant", seq: 20 }];
  assert.deepEqual(withGoalEnd(folded, g({ kind: "done", reason: "x", at: 250 }), msgs, 9).map((x) => x.kind), ["fold", "goalEnd", "assistant"]);
});

// ---- 通知 ----

type P = { id: string; root: boolean; busy: boolean; goal?: Parameters<typeof trackResults>[1][number]["goal"] };
const run = { text: "t", by: "user" as const, status: "run" as const };
const ended = (kind: "done" | "error" | "blocked" | "stuck" = "done", at = 10, by: "user" | "model" = "user") => ({ text: "t", by, status: "ended" as const, end: { kind, reason: "理由一\n理由二\n理由三\n理由四", at } });
const o = (x: Partial<Parameters<typeof trackResults>[2]> = {}) => ({ focusedId: null, away: true, ready: true, settled: true, now: 0, ...x });
const step = (prev: ReturnType<typeof trackResults>["next"], procs: P[], x: Partial<Parameters<typeof trackResults>[2]> = {}) => trackResults(prev, procs, o(x));

test("notify: 目标进行中，一轮结束不算新结果", () => {
  let t = step(null, [{ id: "a", root: true, busy: true, goal: run }]);
  t = step(t.next, [{ id: "a", root: true, busy: false, goal: run }]);
  assert.deepEqual(t.ended, []);
  // 没有目标的照旧算
  let u = step(null, [{ id: "b", root: true, busy: true }]);
  u = step(u.next, [{ id: "b", root: true, busy: false }]);
  assert.deepEqual(u.ended, ["b"]);
});

test("notify: 目标结束通知一次——模型在一轮中间结束，这一轮结束不再算第二次", () => {
  let t = step(null, [{ id: "a", root: true, busy: true, goal: run }]);
  t = step(t.next, [{ id: "a", root: true, busy: true, goal: ended("done", 10, "model") }]);
  assert.deepEqual(t.ended, ["a"]);
  assert.deepEqual(t.goalEnded.map((g) => [g.id, g.kind]), [["a", "done"]]);
  t = step(t.next, [{ id: "a", root: true, busy: false, goal: ended("done", 10, "model") }]);
  assert.deepEqual(t.ended, []);
  assert.equal(t.next?.covered.size, 0);
  // 下一轮正常聊天，目标已结束：照旧算新结果
  t = step(t.next, [{ id: "a", root: true, busy: true, goal: ended("done", 10, "model") }]);
  t = step(t.next, [{ id: "a", root: true, busy: false, goal: ended("done", 10, "model") }]);
  assert.deepEqual(t.ended, ["a"]);
});

test("notify: 事件和一轮结束在同一次里到，只算一次", () => {
  let t = step(null, [{ id: "a", root: true, busy: true, goal: run }]);
  t = step(t.next, [{ id: "a", root: true, busy: false, goal: ended("blocked", 10, "model") }]);
  assert.deepEqual(t.ended, ["a"]);
  assert.equal(t.goalEnded.length, 1);
  assert.deepEqual(Object.keys(t.next?.pending ?? {}), []);
});

test("notify: 一轮结束时摘要还旧——先等重读，不当场判", () => {
  // 摘要旧，说进行中；其实模型刚结束：等读到以后算一次目标结束，不漏
  let t = step(null, [{ id: "a", root: true, busy: true, goal: run }]);
  t = step(t.next, [{ id: "a", root: true, busy: false, goal: run }], { settled: false, now: 100 });
  assert.deepEqual(t.ended, []);
  assert.deepEqual(Object.keys(t.next?.pending ?? {}), ["a"]);
  t = step(t.next, [{ id: "a", root: true, busy: false, goal: ended("done", 10, "model") }], { settled: true, now: 300 });
  assert.deepEqual(t.ended, ["a"]);
  assert.deepEqual(t.goalEnded.map((g) => g.kind), ["done"]);
  assert.deepEqual(t.next?.pending, {});
  // 摘要旧，说没有目标；其实刚设了目标：等读到，目标进行中，不误报
  let u = step(null, [{ id: "b", root: true, busy: true }]);
  u = step(u.next, [{ id: "b", root: true, busy: false }], { settled: false, now: 100 });
  assert.deepEqual(u.ended, []);
  u = step(u.next, [{ id: "b", root: true, busy: false, goal: run }], { settled: true, now: 200 });
  assert.deepEqual(u.ended, []);
  assert.deepEqual(u.next?.pending, {});
  // 读不到：等满 5 秒按手上的判
  let w = step(null, [{ id: "c", root: true, busy: true }]);
  w = step(w.next, [{ id: "c", root: true, busy: false }], { settled: false, now: 1000 });
  w = step(w.next, [{ id: "c", root: true, busy: false }], { settled: false, now: 5999 });
  assert.deepEqual(w.ended, []);
  w = step(w.next, [{ id: "c", root: true, busy: false }], { settled: false, now: 6000 });
  assert.deepEqual(w.ended, ["c"]);
});

test("notify: 桥结束的目标（卡住、出错、被停止）在一轮结束以后才到，算一次", () => {
  let t = step(null, [{ id: "a", root: true, busy: true, goal: run }]);
  t = step(t.next, [{ id: "a", root: true, busy: false, goal: run }]);
  assert.deepEqual(t.ended, []);
  t = step(t.next, [{ id: "a", root: true, busy: false, goal: ended("stuck", 20, "user") }]);
  assert.deepEqual(t.ended, ["a"]);
  assert.equal(t.goalEnded[0]?.kind, "stuck");
  t = step(t.next, [{ id: "a", root: true, busy: false, goal: ended("stuck", 20, "user") }]);
  assert.deepEqual(t.ended, []);
  // 接着跑又结束：时刻不同，算新的一次
  t = step(t.next, [{ id: "a", root: true, busy: false, goal: run }]);
  t = step(t.next, [{ id: "a", root: true, busy: false, goal: ended("stuck", 99, "user") }]);
  assert.deepEqual(t.ended, ["a"]);
});

test("notify: 页面刚打开时已结束的不通知；摘要读失败后才读到的旧结束也不通知", () => {
  let t = step(null, [{ id: "a", root: true, busy: false, goal: ended() }]);
  assert.deepEqual(t.ended, []);
  t = step(t.next, [{ id: "a", root: true, busy: false, goal: ended() }]);
  assert.deepEqual(t.ended, []);
  // 一开始没读到摘要（当没有），后来读到一个早就结束的：从没见过 run，不触发
  let u = step(null, [{ id: "b", root: true, busy: false }]);
  u = step(u.next, [{ id: "b", root: true, busy: false, goal: ended() }]);
  assert.deepEqual(u.ended, []);
  // 没读全不动
  assert.equal(step(null, [{ id: "a", root: true, busy: false }], { ready: false }).next, null);
});

test("notify: 子进程的目标，用户设的算，模型设的不算；子进程一轮结束不算", () => {
  let t = step(null, [{ id: "k", root: false, busy: true, goal: run }, { id: "m", root: false, busy: true, goal: { ...run, by: "model" } }]);
  t = step(t.next, [{ id: "k", root: false, busy: false, goal: ended("done", 5, "user") }, { id: "m", root: false, busy: false, goal: ended("done", 5, "model") }]);
  assert.deepEqual(t.ended, ["k"]);
});

test("notify: 新结果在用户看着的时候清掉，页面不在前台不清", () => {
  let t = step(null, [{ id: "a", root: true, busy: true, goal: run }]);
  t = step(t.next, [{ id: "a", root: true, busy: false, goal: ended() }], { focusedId: "a", away: true });
  assert.deepEqual([...t.next!.results], ["a"]);
  t = step(t.next, [{ id: "a", root: true, busy: false, goal: ended() }], { focusedId: "a", away: false });
  assert.deepEqual([...t.next!.results], []);
});

test("notify: 目标结束的通知——标题加种类，正文是理由的前三行", () => {
  assert.deepEqual(notifyText("甲", "正常结束", "最后一句", { kind: "blocked", reason: "\n理由一\n理由二\n\n理由三\n理由四" }), { title: "甲 · 目标结束 · 需要你", body: "理由一\n理由二\n理由三" });
  assert.deepEqual(notifyText("甲", "出错", "好了"), { title: "甲", body: "出错：好了" });
  assert.equal(goalKey({ text: "t", status: "ended", end: { kind: "done", reason: "", at: 7 } }), "ended:7");
  assert.equal(goalKey(undefined), "none");
});

// ---- goalsdata ----

function rig() {
  let t = 10_000;
  const timers: { fn: () => void; at: number }[] = [];
  const log: string[] = [];
  let list: GoalSummary[] = [];
  let fail = false;
  let goal: GoalFile | null = null;
  const changed = { n: 0 };
  const sum = (p: string, o: Partial<GoalSummary> = {}): GoalSummary => ({ process: p, text: "t", status: "run", cleared: false, stepsDone: 0, stepsTotal: 0, step: null, resumes: 0, idleRuns: 0, ...o });
  const d = createGoalsData({
    list: async () => {
      log.push("list");
      if (fail) throw new Error("x");
      return list;
    },
    get: async (p) => {
      log.push(`get ${p}`);
      if (fail) throw new Error("x");
      return goal;
    },
    changed: () => changed.n++,
    now: () => t,
    later: (fn, ms) => {
      const e = { fn, at: t + ms };
      timers.push(e);
      return () => {
        const i = timers.indexOf(e);
        if (i >= 0) timers.splice(i, 1);
      };
    },
  });
  return {
    d,
    log,
    changed,
    sum,
    timers,
    setList: (l: GoalSummary[]) => (list = l),
    setFail: (f: boolean) => (fail = f),
    setGoal: (g: GoalFile | null) => (goal = g),
    advance(ms: number) {
      t += ms;
      for (const e of [...timers]) if (e.at <= t) {
        timers.splice(timers.indexOf(e), 1);
        e.fn();
      }
    },
  };
}
const flush = () => new Promise<void>((r) => setImmediate(r));

test("goalsdata: 摘要——update 节流 1 秒；重连立刻读；按进程 ID 存", async () => {
  const r = rig();
  r.setList([r.sum("a")]);
  r.d.refresh();
  await flush();
  assert.deepEqual(r.log, ["list"]);
  assert.equal(r.d.loaded(), true);
  assert.equal(r.d.settled(), true);
  assert.equal(r.d.summaries()["a"]?.process, "a");
  // 0.3 秒后来了 update：不立刻读，排到 1 秒
  r.advance(300);
  r.d.noteUpdate("z");
  r.d.noteUpdate("z");
  await flush();
  assert.equal(r.log.length, 1);
  assert.equal(r.d.settled(), false, "有 update 还没被读覆盖到");
  assert.equal(r.timers.length, 1);
  r.setList([r.sum("a", { stepsDone: 1 })]);
  r.advance(700);
  await flush();
  assert.equal(r.log.length, 2, "两个 update 合成一次读");
  assert.equal(r.d.summaries()["a"]?.stepsDone, 1);
  assert.equal(r.d.settled(), true);
  // 内容没变：对象不换
  const same = r.d.summaries();
  r.advance(2000);
  r.d.noteUpdate("z");
  await flush();
  assert.equal(r.d.summaries(), same);
  // 重连：立刻读，不等节流
  r.d.noteUpdate("z");
  r.d.refresh();
  await flush();
  assert.equal(r.log.filter((l) => l === "list").length, 4);
});

test("goalsdata: 读失败不清旧的，也不算摘要是新的；之后读成功再算", async () => {
  const r = rig();
  r.setList([r.sum("a")]);
  r.d.refresh();
  await flush();
  r.setFail(true);
  r.advance(2000);
  r.d.noteUpdate("a");
  await flush();
  assert.equal(r.d.summaries()["a"]?.process, "a");
  assert.equal(r.d.settled(), false);
  r.setFail(false);
  r.advance(2000);
  r.d.noteUpdate("a");
  await flush();
  assert.equal(r.d.settled(), true);
  // 第一次就失败：算读过了（不挡住别的通知），摘要是空的
  const f = rig();
  f.setFail(true);
  f.d.refresh();
  await flush();
  assert.equal(f.d.loaded(), true);
  assert.deepEqual(f.d.summaries(), {});
});

test("goalsdata: 聚焦进程的整份——换了聚焦就读；聚焦进程的 update 节流 1 秒；目标页开着每次轮询都读；失败不清旧的", async () => {
  const r = rig();
  const g: GoalFile = { text: "t", steps: [], resumes: [], idleRuns: 0 };
  r.setGoal(g);
  assert.equal(r.d.goal(), undefined);
  r.d.sync({ id: "a", pageOpen: false });
  await flush();
  assert.deepEqual(r.log, ["get a"]);
  assert.deepEqual(r.d.goal(), g);
  // 别的进程的 update 不读整份
  r.advance(1500);
  r.d.noteUpdate("b");
  await flush();
  assert.equal(r.log.includes("get b"), false);
  assert.equal(r.log.filter((l) => l === "get a").length, 1);
  // 聚焦进程的 update：读
  r.advance(1500);
  r.d.noteUpdate("a");
  await flush();
  assert.equal(r.log.filter((l) => l === "get a").length, 2);
  // 页没开，轮询不读；开了立刻读，之后每次 poll 都读
  r.d.poll();
  await flush();
  assert.equal(r.log.filter((l) => l === "get a").length, 2);
  r.d.sync({ id: "a", pageOpen: true });
  await flush();
  assert.equal(r.log.filter((l) => l === "get a").length, 3);
  r.d.poll();
  await flush();
  assert.equal(r.log.filter((l) => l === "get a").length, 4);
  // 失败不清旧的
  r.setFail(true);
  r.d.poll();
  await flush();
  assert.deepEqual(r.d.goal(), g);
  // 换了聚焦：旧的清掉；没有目标文件是 null
  r.setFail(false);
  r.setGoal(null);
  r.d.sync({ id: "b", pageOpen: false });
  assert.equal(r.d.goal(), undefined);
  await flush();
  assert.equal(r.d.goal(), null);
});
