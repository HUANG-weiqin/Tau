import assert from "node:assert/strict";
import { test } from "node:test";
import { GOAL_CHARS as OPS_CHARS } from "../../../extras/tools/goal_ops.ts";
import { barKeys, barMeta, barOf, blockedReason, briefOf, fracText, GOAL_CHARS, goalDock, letterFate, markOf, plateOf, resumeFact, resumeLine, stopTitle, stopToast } from "../../../extras/gui/web/lib/goal.js";
import type { GoalFile, GoalSummary } from "../../../extras/gui/web/lib/goal.js";
import { carryTab, PROC_TAB, tabMax } from "../../../extras/gui/web/lib/tabs.js";

const file = (o: Partial<GoalFile> = {}): GoalFile => ({ text: "把发布流程跑通", by: "user", at: 1000, status: "run", cleared: false, steps: [], resumes: [], idleRuns: 0, ...o }) as GoalFile;
const step = (text: string, status: "todo" | "now" | "done") => ({ text, status });

test("goal ui: 字数上限和工具一致", () => {
  assert.equal(GOAL_CHARS, OPS_CHARS);
});

test("goal ui: barOf 进行中、结束、收起、没有", () => {
  assert.equal(barOf(null), null);
  assert.equal(barOf(file({ cleared: true })), null);
  const run = barOf(file({ steps: [step("a", "done"), step("b", "now"), step("c", "todo")] }))!;
  assert.equal(run.state, "run");
  assert.deepEqual(run.cells, ["d", "n", ""]);
  assert.deepEqual(run.doing, { kind: "step", no: 2, text: "b" });
  assert.equal(run.done, 1);
  assert.deepEqual(run.keys.map((k) => k.act), ["edit", "end"]);
  assert.deepEqual(barOf(file())!.doing, { kind: "plan" });
  assert.deepEqual(barOf(file({ steps: [step("a", "done")] }))!.doing, { kind: "wrap" });
  assert.deepEqual(barOf(file({ steps: [step("a", "done"), step("b", "todo")] }))!.doing, { kind: "next", no: 2, text: "b" });
  const ended = barOf(file({ status: "ended", end: { kind: "blocked", reason: "要你选", at: 5000 } }))!;
  assert.equal(ended.state, "ended");
  assert.equal(ended.word, "需要你");
  assert.deepEqual(ended.keys.map((k) => k.act), ["reply", "collapse"]);
  assert.equal(ended.keys[0]!.pri, true);
});

test("goal ui: barMeta、fracText", () => {
  const f = { now: 1000 + 120000, clock: (t: number) => `c${t}`, span: (ms: number) => `${ms / 1000}s` };
  assert.equal(barMeta(barOf(file())!, f), "已跑 120s · 你 c1000 设的");
  assert.equal(barMeta(barOf(file({ status: "ended", end: { kind: "done", reason: "ok", at: 61000 } }))!, f), "c61000 结束 · 用时 60s");
  assert.equal(fracText(0, 0), "–");
  assert.equal(fracText(2, 5), "2/5");
});

const sum = (o: Partial<GoalSummary> = {}): GoalSummary => ({ text: "x", status: "run", by: "user", stepsDone: 2, stepsTotal: 5, step: "写测试", resumes: 3, idleRuns: 0, cleared: false, ...o }) as GoalSummary;

test("goal ui: 铭牌牌、进程栏小标、停止说明", () => {
  assert.equal(plateOf(briefOf(undefined)), null);
  assert.deepEqual(plateOf(briefOf(sum())), { text: "2/5", warn: false });
  assert.deepEqual(plateOf(briefOf(sum({ stepsTotal: 0, stepsDone: 0 }))), { text: "进行中", warn: false });
  const err = sum({ status: "ended", end: { kind: "error", reason: "炸了", at: 9 } });
  assert.deepEqual(plateOf(briefOf(err)), { text: "出错", warn: true });
  const m = markOf(briefOf(sum()))!;
  assert.equal(m.cls, "gm");
  assert.deepEqual(m.cells, ["d", "d", "n", "", ""]);
  assert.equal(m.text, "2/5");
  assert.deepEqual(markOf(briefOf(sum({ stepsTotal: 20 })))!.cells, []);
  assert.equal(markOf(briefOf(err))!.cls, "gm end k-error");
  assert.match(stopTitle(briefOf(sum())), /被停止/);
  assert.doesNotMatch(stopTitle(briefOf(undefined)), /被停止/);
  assert.match(stopToast(briefOf(sum())), /被停止/);
});

test("goal ui: 需要你的理由、写信框的两档", () => {
  const b = sum({ status: "ended", end: { kind: "blocked", reason: "选 A 还是 B？\n细节", at: 9 } });
  assert.equal(blockedReason(b), "选 A 还是 B？");
  assert.equal(blockedReason(sum()), null);
  assert.equal(goalDock(false).go, "设目标");
  assert.equal(goalDock(true).go, "换目标");
  assert.deepEqual(letterFate("idle", "原", null), { line: "原", placeholder: null });
  assert.notEqual(letterFate("idle", "原", briefOf(b)).placeholder, null);
  assert.equal(letterFate("err", "原", briefOf(b)).line, "原");
});

test("goal ui: barKeys 六种", () => {
  assert.deepEqual(barKeys("done").map((k) => k.act), ["resume", "collapse"]);
  assert.deepEqual(barKeys("stuck").map((k) => k.act), ["resume", "edit", "collapse"]);
  assert.equal(resumeLine(0), "上一轮有动作，接着做");
  assert.match(resumeLine(2), /第 2 次/);
});

test("tabs: 编号和跨种类带过去", () => {
  assert.deepEqual(PROC_TAB, { overview: 0, goal: 1, changes: 2, jobs: 3 });
  assert.equal(tabMax("process"), 3);
  assert.equal(tabMax("project"), 2);
  assert.equal(carryTab(PROC_TAB.jobs, "process", "project"), 2);
  assert.equal(carryTab(2, "project", "process"), PROC_TAB.jobs);
  assert.equal(carryTab(0, "process", "project"), 0);
  assert.equal(carryTab(2, "process", "process"), 2);
});

test("goal ui: 续跑行的“没有动作”以目标文件为准", () => {
  const item = { n: 2, ts: 10_000, idle: true, idleRun: 5 };
  const file = { resumes: [{ at: 5000, idle: 0 }, { at: 12_000, idle: 0 }] };
  assert.deepEqual(resumeFact(file, item), { ...item, idle: false, idleRun: 0 });
  assert.deepEqual(resumeFact({ resumes: [{ at: 1, idle: 0 }, { at: 11_000, idle: 2 }] }, item), { ...item, idle: true, idleRun: 2 });
  assert.equal(resumeFact(file, { ...item, n: 3 }), null, "没有这一条");
  assert.equal(resumeFact(file, { ...item, ts: 13_000 }), null, "记录早于信");
  assert.equal(resumeFact({ resumes: [{ at: 1, idle: 0 }, { at: 200_000, idle: 0 }] }, item), null, "隔太久");
  assert.equal(resumeFact(null, item), null);
});
