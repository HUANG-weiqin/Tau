// 目标续跑的判定（extras/gui/bridge/goal.ts 的纯函数，D123）：一轮结束怎么判，从 history 里认“这一轮”和“一封信”。
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRealLetter, judgeRound, RESTART_MODEL, RESTART_TOOL, turnActed, turnHead } from "../../../extras/gui/bridge/goal.ts";
import type { Msg, RoundInput } from "../../../extras/gui/bridge/goal.ts";
import { emptyGoal, RESUME_PREFIX } from "../../../extras/tools/goal_store.ts";
import type { Goal } from "../../../extras/tools/goal_store.ts";

const goal = (over: Partial<Goal> = {}): Goal => ({ ...emptyGoal(), text: "把测试跑通", by: "user", at: 1000, status: "run", ...over });
const input = (over: Partial<RoundInput> = {}): RoundInput => ({ goal: goal(), ended: "done", jobs: 0, children: 0, acted: false, now: 9000, ...over });
const steps = (...a: [string, "todo" | "now" | "done"][]) => a.map(([text, status]) => ({ text, status }));

describe("judgeRound", () => {
  test("没有目标、目标已结束、只有清单：不做", () => {
    assert.deepEqual(judgeRound(input({ goal: null })), { do: "none" });
    assert.deepEqual(judgeRound(input({ goal: goal({ status: "ended", end: { kind: "done", reason: "好", at: 1 } }) })), { do: "none" });
    assert.deepEqual(judgeRound(input({ goal: { ...emptyGoal(), steps: steps(["a", "todo"]) } })), { do: "none" });
  });

  test("有任务或在跑的子进程：正常结束不做；出错、被停止排在前面，照样结束", () => {
    assert.deepEqual(judgeRound(input({ jobs: 1 })), { do: "none" });
    assert.deepEqual(judgeRound(input({ children: 2 })), { do: "none" });
    assert.deepEqual(judgeRound(input({ jobs: 1, ended: "stopped" })), { do: "end", kind: "stopped", reason: "你停下了这一轮。", idleRuns: 0 });
    assert.deepEqual(judgeRound(input({ children: 1, ended: { error: "炸了" } })), { do: "end", kind: "error", reason: "炸了", idleRuns: 0 });
  });

  test("服务重启打断的一轮：当正常结束判（续跑），有任务或子进程时不做", () => {
    for (const reason of [RESTART_MODEL, RESTART_TOOL]) {
      assert.deepEqual(judgeRound(input({ ended: { error: reason }, acted: undefined })), { do: "needTurn" });
      assert.equal(judgeRound(input({ ended: { error: reason }, acted: true })).do, "resume");
      assert.deepEqual(judgeRound(input({ ended: { error: reason }, jobs: 1 })), { do: "none" });
    }
    assert.equal(judgeRound(input({ ended: { error: `${RESTART_MODEL}了`}, acted: true })).do, "end");
  });

  test("两句服务重启的文字和 src/kernel/decide.ts 里的一字不差", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "..", "..", "src", "kernel", "decide.ts"), "utf8");
    assert.ok(src.includes(`{ error: "${RESTART_MODEL}" }`));
    assert.ok(src.includes(`{ error: "${RESTART_TOOL}" }`));
  });

  test("出错：以出错结束，理由照抄；被停止：以被停止结束", () => {
    assert.deepEqual(judgeRound(input({ ended: { error: "529 过载" }, acted: undefined })), { do: "end", kind: "error", reason: "529 过载", idleRuns: 0 });
    assert.deepEqual(judgeRound(input({ ended: "stopped", acted: undefined })), { do: "end", kind: "stopped", reason: "你停下了这一轮。", idleRuns: 0 });
  });

  test("正常结束：还不知道有没有动作时先要 history", () => {
    assert.deepEqual(judgeRound(input({ acted: undefined })), { do: "needTurn" });
    assert.deepEqual(judgeRound(input({ acted: undefined, ended: "stepLimit" })), { do: "needTurn" });
  });

  test("有动作：idleRuns 清零，寄续跑信；步数用完当正常结束", () => {
    for (const ended of ["done", "stepLimit"]) {
      const v = judgeRound(input({ goal: goal({ idleRuns: 2 }), acted: true, ended }));
      assert.equal(v.do, "resume");
      if (v.do === "resume") {
        assert.equal(v.idleRuns, 0);
        assert.ok(v.letter.startsWith(`${RESUME_PREFIX} 01】`));
      }
    }
  });

  test("没动作：idleRuns 加 1；到 3 以卡住结束，理由写停在第几步", () => {
    const two = goal({ idleRuns: 1, steps: steps(["读代码", "done"], ["写测试", "now"], ["跑一遍", "todo"]) });
    const v1 = judgeRound(input({ goal: two }));
    assert.equal(v1.do, "resume");
    if (v1.do === "resume") {
      assert.equal(v1.idleRuns, 2);
      assert.match(v1.letter, /剩 2 步，下一步：写测试/);
    }
    const v2 = judgeRound(input({ goal: goal({ ...two, idleRuns: 2 }) }));
    assert.deepEqual(v2, { do: "end", kind: "stuck", reason: "连续 3 次续跑都没有动作。停在第 2 步：写测试", idleRuns: 3 });
  });

  test("卡住：没有 now 就是第一个 todo；没有清单不写第几步；清单做完也不写", () => {
    const stuck = (steps_: Goal["steps"]) => judgeRound(input({ goal: goal({ idleRuns: 2, steps: steps_ }) }));
    assert.deepEqual(stuck(steps(["a", "done"], ["b", "todo"])), { do: "end", kind: "stuck", reason: "连续 3 次续跑都没有动作。停在第 2 步：b", idleRuns: 3 });
    assert.deepEqual(stuck([]), { do: "end", kind: "stuck", reason: "连续 3 次续跑都没有动作。", idleRuns: 3 });
    assert.deepEqual(stuck(steps(["a", "done"])), { do: "end", kind: "stuck", reason: "连续 3 次续跑都没有动作。", idleRuns: 3 });
  });

  test("续跑信的次数是 resumes 的个数加 1；没有清单不写剩几步", () => {
    const v = judgeRound(input({ goal: goal({ resumes: [{ at: 1, idle: 1 }, { at: 2, idle: 0 }] }) }));
    assert.equal(v.do, "resume");
    if (v.do === "resume") {
      assert.ok(v.letter.startsWith(`${RESUME_PREFIX} 03】`));
      assert.ok(!v.letter.includes("剩"));
    }
  });
});

const user = (text: string, extra: Partial<Msg> = {}): Msg => ({ role: "user", content: text, timestamp: 1, ...extra });
const asst = (call: boolean): Msg => ({ role: "assistant", content: call ? [{ type: "text", text: "x" }, { type: "toolCall", id: "c", name: "self", arguments: {} }] : [{ type: "text", text: "好" }] });
const result: Msg = { role: "toolResult", content: [{ type: "text", text: "r" }] };
const letter = (text: string, from: unknown = { kind: "user" }): Msg => user(text, { tau: { letters: [{ from, hops: 0, at: [0, text.length] }] } });

describe("从 history 认这一轮", () => {
  test("turnHead：空；上一轮正常结束；运行中并进来的信不算开头", () => {
    assert.deepEqual(turnHead([]), []);
    assert.deepEqual(turnHead([user("a"), asst(false)]), [0]);
    assert.deepEqual(turnHead([user("a"), asst(false), user("b"), asst(true), result, asst(false)]), [2]);
    assert.deepEqual(turnHead([user("a"), asst(false), user("b"), asst(true), result, user("c"), asst(false)]), [2]);
  });

  test("反例：上一轮被停止、出错或步数用完，下一封信前一条是工具结果，靠 tau.after 认开头", () => {
    for (const after of ["stopped", "stepLimit", { error: "炸" }]) {
      const msgs = [user("a"), asst(true), result, user("b", { tau: { after, letters: [] } }), asst(false)];
      assert.deepEqual(turnHead(msgs), [3]);
      assert.equal(turnActed(msgs), false);
    }
    // 没有 after 就认不出：这是内核写的记号，不是猜的。
    assert.deepEqual(turnHead([user("a"), asst(true), result, user("b"), asst(false)]), [0]);
  });

  test("反例：同一处先写通知再写信：两条都是开头，用 turnHead 的第一条往后算", () => {
    const notice = user("任务 1 结束", { tau: { jobs: [{ n: 1 }], letters: [] } });
    const msgs = [user("a"), asst(false), notice, letter("你好"), asst(false)];
    assert.deepEqual(turnHead(msgs), [2, 3]);
    assert.equal(turnActed([user("a"), asst(true), result, asst(false), notice, letter("你好"), asst(true), result, asst(false)]), true);
  });

  test("反例：安全点并进来的信后面跟 tau.near 提醒：都不是开头", () => {
    const near = user("快到阈值了", { tau: { near: true, letters: [] } });
    const msgs = [user("a"), asst(false), user("b"), asst(true), result, letter("中途来的信"), near, asst(false)];
    assert.deepEqual(turnHead(msgs), [2]);
    assert.equal(turnActed(msgs), true);
  });

  test("turnActed：只看这一轮；上一轮的调用不算", () => {
    assert.equal(turnActed([user("a"), asst(true), result, asst(false), user("b"), asst(false)]), false);
    assert.equal(turnActed([user("a"), asst(false), user("b"), asst(true), result, asst(false)]), true);
    assert.equal(turnActed([]), false);
  });
});

describe("isRealLetter：看发送者", () => {
  const resume = `${RESUME_PREFIX} 01】目标没结束，接着做`;

  test("用户的信算；续跑信、任务通知、near、交接说明不算；旧消息没有 letters 当用户的信", () => {
    assert.equal(isRealLetter(letter("你好")), true);
    assert.equal(isRealLetter(letter(resume)), false);
    assert.equal(isRealLetter(user("x", { tau: { jobs: [{ n: 1 }], letters: [] } })), false);
    assert.equal(isRealLetter(user("x", { tau: { near: true, letters: [] } })), false);
    assert.equal(isRealLetter(user("x", { tau: { handoff: true, letters: [] } })), false);
    assert.equal(isRealLetter(user("x", { tau: { handoff: true } })), false);
    assert.equal(isRealLetter(asst(false)), false);
    assert.equal(isRealLetter(user("你好")), true);
    assert.equal(isRealLetter(user(resume)), false);
  });

  test("新段第一条：用户的回信正好赶上换段，按 at 切正文，前面的交接说明不影响；只有换段信不算", () => {
    const head = "# 交接说明\n……\n\n# 用户原话\n……\n\n";
    const text = `${head}我定了，用方案 B`;
    const at: [number, number] = [head.length, text.length];
    const first = (letters: unknown[]) => user(text, { tau: { handoff: true, letters, note: [0, 5], users: [] } as Msg["tau"] });
    assert.equal(isRealLetter(first([{ from: { kind: "user" }, hops: 0, at }])), true);
    assert.equal(isRealLetter(first([{ from: { kind: "user" }, hops: 0, at, handoff: true }])), false);
    // 换段信和回信一起到：回信算。
    assert.equal(isRealLetter(first([{ from: { kind: "user" }, hops: 0, at: [0, 3], handoff: true }, { from: { kind: "user" }, hops: 0, at }])), true);
    // 回信是续跑信：不算。
    const resume = `${head}${RESUME_PREFIX} 02】目标没结束，接着做`;
    assert.equal(isRealLetter(user(resume, { tau: { handoff: true, letters: [{ from: { kind: "user" }, hops: 0, at: [head.length, resume.length] }] } })), false);
  });

  test("别的进程和子进程的信不算；父进程的信算", () => {
    const proc = (id: string) => ({ kind: "process", id, preset: "t" });
    assert.equal(isRealLetter(letter("问你个事", proc("kid")), "dad"), false);
    assert.equal(isRealLetter(letter("问你个事", proc("dad")), "dad"), true);
    assert.equal(isRealLetter(letter("问你个事", proc("dad"))), false);
  });

  test("一条消息合并了几封信：按每封的 at 切正文，有一封算数就算", () => {
    const text = `${resume}\n\n（来自进程 kid，预设 t）\n汇报\n\n你好`;
    const a: [number, number] = [0, resume.length];
    const b: [number, number] = [text.indexOf("汇报"), text.indexOf("汇报") + 2];
    const c: [number, number] = [text.indexOf("你好"), text.length];
    const msg = (letters: unknown[]) => user(text, { tau: { letters } });
    const R = { kind: "user" };
    const K = { kind: "process", id: "kid", preset: "t" };
    assert.equal(isRealLetter(msg([{ from: R, at: a }, { from: K, at: b }])), false);
    assert.equal(isRealLetter(msg([{ from: R, at: a }, { from: K, at: b }, { from: R, at: c }])), true);
  });
});
