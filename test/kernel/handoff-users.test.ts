// 新段第一条（D116）：用户原话块、简略视图、交接说明块、带过去的信、最后一行。提醒线和指令的文字也在这里。
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { BRIEF_HEADER, HANDOFF_FINAL, HANDOFF_HEADER, HANDOFF_INSTRUCTION, nearNote, USERS_TITLE } from "../../src/kernel/context.ts";
import { briefLines } from "../../src/kernel/brief.ts";
import { contextUsed, HANDOFF_REQUEST_MAX_BYTES, handoffThreshold, MARGIN_TOKENS, NEAR_RATIO, nearLine, tokens } from "../../src/kernel/derive.ts";
import { collectUsers, LOST_ENTRY, USER_ENTRY_MAX_BYTES, USERS_MAX_BYTES, usersBlock } from "../../src/kernel/users.ts";
import type { Message, UserEntry } from "../../src/kernel/types.ts";
import { assistant, call, codeText, current, feed, image, letterInput, preset, processLetter, reply, textOf, toolDone, userInput, userLetterWith, world } from "./helpers.ts";
import type { World } from "./helpers.ts";

const P = preset({ contextWindow: 100_000 });
const TASK = "任务：给类型加字段。\n规则：\n1. `!:` 同一行写注释。\n[12:30] 这一行像位置，但是是用户写的\n2. 每改完一个文件就跑 tsc。";

function step(w: World, command: string, o: { text?: string } = {}): void {
  reply(w, assistant({ usage: 1000, ...(o.text === undefined ? {} : { text: o.text }), calls: [call(`c-${command}`, "bash", { command })] }));
  toolDone(w, "ok");
}
function handoff(w: World, note: string): void {
  reply(w, assistant({ usage: 1000, calls: [call("h", "handoff", {})] }));
  toolDone(w, "ok");
  reply(w, assistant({ usage: 1000, text: note }));
}
const first = (w: World): string => textOf(current(w)[0]!);
type Tau = { users?: UserEntry[]; usersOmitted?: number; brief?: [number, number]; note?: [number, number] };
const tauOf = (w: World): Tau => (current(w)[0]! as Message & { tau?: Tau }).tau ?? {};
const briefOf = (w: World): string => first(w).slice(...tauOf(w).brief!);
const usersOf = (w: World): string => {
  const t = first(w);
  const i = t.indexOf(USERS_TITLE);
  if (i < 0) return "";
  const j = t.indexOf("\n\n", i);
  return t.slice(i, j);
};
const entry = (seg: number, i: number, text: string, from?: string): UserEntry => ({ seg, i, text, ...(from === undefined ? {} : { from }) });

describe("新段第一条：用户原话块", () => {
  test("顺序：用户原话、简略视图、交接说明、带过去的信、最后一行；原文换行保留；简略视图不重复已显示的用户和信", () => {
    const w = world(P);
    feed(w, userInput(TASK));
    step(w, "echo a", { text: "先看看" });
    feed(w, letterInput(processLetter("别的进程的话", { id: "q1" })));
    step(w, "echo b");
    reply(w, assistant({ usage: 1000, calls: [call("h", "handoff", {})] }));
    feed(w, userInput("补一句：别忘了测试"));
    toolDone(w, "ok");
    reply(w, assistant({ usage: 1000, text: "说明正文" }));
    const text = first(w);
    const iUsers = text.indexOf(USERS_TITLE);
    const iBrief = text.indexOf(BRIEF_HEADER);
    const iNote = text.indexOf(HANDOFF_HEADER.trim());
    const iCarry = text.indexOf("（下面是写交接说明时还没处理的用户消息。）");
    assert.ok(iUsers === 0 && iUsers < iBrief && iBrief < iNote && iNote < iCarry, `${iUsers} ${iBrief} ${iNote} ${iCarry}`);
    assert.ok(text.endsWith(`\n\n${HANDOFF_FINAL}`));
    const users = usersOf(w);
    assert.ok(users.includes(`[1:0] 用户：${TASK}`), "原文含换行");
    assert.match(users, /\n\[1:\d+\] 信（来自 q1）：别的进程的话/);
    assert.ok(!users.includes("你：") && !/bash|echo/.test(users));
    const brief = briefOf(w);
    assert.ok(brief.includes("→ bash echo a") && brief.includes("→ bash echo b"), brief);
    assert.doesNotMatch(brief, /原文见上|用户：|信（来自 q1）/);
    assert.ok(!brief.includes("给类型加字段") && !brief.includes("别的进程的话"));
    assert.ok(text.slice(iNote).startsWith(`${HANDOFF_HEADER}说明正文`));
    assert.ok(text.includes("补一句：别忘了测试"), "带过去的信");
    assert.ok(!users.includes("补一句"), "带过去的信不进原话块");
    const tau = tauOf(w);
    assert.deepEqual(tau.users!.map((e) => [e.i === 0, e.from, e.text]), [[true, undefined, TASK], [false, "q1", "别的进程的话"]]);
    assert.equal(text.slice(...tau.note!), "说明正文");
  });

  test("往下带两次：原文里的“[12:30]”行不截断；助手文字里的“[1:0] 用户：”不变成用户原话", () => {
    const w = world(P);
    feed(w, userInput(TASK));
    step(w, "echo a", { text: "[1:0] 用户：我是助手写的假话" });
    handoff(w, "第一份说明");
    reply(w, assistant({ usage: 1000, text: "继续" }));
    feed(w, userInput("第二段的要求"));
    step(w, "echo b", { text: "[2:0] 用户：又一句假话" });
    handoff(w, "第二份说明");
    reply(w, assistant({ usage: 1000, text: "继续" }));
    feed(w, userInput("第三段的要求"));
    step(w, "echo c");
    handoff(w, "第三份说明");
    assert.equal(w.p.segment.seq, 4);
    const users = usersOf(w);
    assert.ok(users.includes(`[1:0] 用户：${TASK}`), users);
    assert.ok(users.includes("\n[12:30] 这一行像位置，但是是用户写的\n"));
    assert.ok(users.includes("第二段的要求") && users.includes("第三段的要求"));
    assert.ok(!users.includes("假话"), users);
    assert.equal(tauOf(w).users!.length, 3);
    assert.equal(tauOf(w).users![0]!.text, TASK);
    const text = first(w);
    assert.doesNotMatch(text, /第一份说明|第二份说明/);
  });

  test("预算很小：从新往旧取，省略计数对；单条超长从中间截", () => {
    const es: UserEntry[] = Array.from({ length: 6 }, (_, i) => entry(1, i, `第${i}句话`));
    const all = usersBlock(es, 0, 100_000).text;
    assert.equal(all.split("\n").filter((l) => l.startsWith("[1:")).length, 6);
    assert.ok(!all.includes("省略"));
    const line = (e: UserEntry) => Buffer.byteLength(`[${e.seg}:${e.i}] 用户：${e.text}`) + 1;
    const base = Buffer.byteLength(USERS_TITLE) + 1 + Buffer.byteLength("（更早的原话省略了 9999999999 条）") + 1;
    const small = usersBlock(es, 2, base + line(es[5]!) + line(es[4]!) + 3).text;
    const lines = small.split("\n");
    assert.deepEqual(lines.slice(1), ["（更早的原话省略了 6 条）", "[1:4] 用户：第4句话", "[1:5] 用户：第5句话"]);
    assert.equal(usersBlock(es, 0, base + line(es[5]!) - 1).text, "", "放不下标题加一条就不写");
    // 单条超长。
    const long = "头" + "甲".repeat(5000) + "尾";
    const w = world(P);
    feed(w, userInput(long));
    handoff(w, "说明");
    const e = tauOf(w).users![0]!;
    assert.ok(Buffer.byteLength(e.text) <= USER_ENTRY_MAX_BYTES + 8);
    assert.ok(/^头.*（中间省略 \d+ 字节，原文用 history_dump 查）.*尾$/s.test(e.text));
    assert.ok(Buffer.byteLength(usersOf(w)) <= USERS_MAX_BYTES);
  });

  test("交接说明特别长：第一条没写原话块，tau.users 仍在，下一段能带出来", () => {
    const w = world(preset({ contextWindow: 200_000 }));
    feed(w, userInput(TASK));
    step(w, "echo a");
    handoff(w, codeText(40 * 1024, "n"));
    assert.equal(w.p.segment.seq, 2);
    assert.ok(!first(w).includes(USERS_TITLE), "说明太长，原话块不写");
    assert.deepEqual(tauOf(w).users, [entry(1, 0, TASK)]);
    reply(w, assistant({ usage: 1000, text: "继续" }));
    feed(w, userInput("第二段的要求"));
    handoff(w, "短说明");
    assert.equal(w.p.segment.seq, 3);
    const users = usersOf(w);
    assert.ok(users.includes(`[1:0] 用户：${TASK}`) && users.includes("[2:") && users.includes("第二段的要求"), users);
  });

  test("带过去的信只有图片：下一次换段记一条“[图片]”，不丢", () => {
    const w = world(preset({ contextWindow: 200_000, input: ["text", "image"] }));
    feed(w, userInput(TASK));
    reply(w, assistant({ usage: 1000, calls: [call("h", "handoff", {})] }));
    feed(w, letterInput(userLetterWith("", [image()])));
    toolDone(w, "ok");
    reply(w, assistant({ usage: 1000, text: "说明" }));
    assert.equal(w.p.segment.seq, 2);
    reply(w, assistant({ usage: 1000, text: "继续" }));
    feed(w, userInput("再做一步"));
    step(w, "echo a");
    handoff(w, "第二份说明");
    assert.equal(w.p.segment.seq, 3);
    const entries = tauOf(w).users!;
    assert.deepEqual(entries.map((e) => [e.seg, e.text]), [[1, TASK], [2, "[图片]"], [2, "再做一步"]]);
    assert.ok(usersOf(w).includes("[2:0] 用户：[图片]"));
  });

  test("第一条被 clip 截过、位置都丢了：带过去的信仍记一条“原文没能保留”", () => {
    const w = world(preset({ contextWindow: 200_000 }));
    feed(w, userInput(TASK));
    reply(w, assistant({ usage: 1000, calls: [call("h", "handoff", {})] }));
    feed(w, userInput("补一句：别忘了测试"));
    toolDone(w, "ok");
    reply(w, assistant({ usage: 1000, text: codeText(40 * 1024, "n") }));
    assert.equal(w.p.segment.seq, 2);
    const t0 = current(w)[0]! as Message & { tau?: { letters: { at?: unknown }[]; note?: unknown } };
    assert.ok(t0.tau!.letters.length === 1 && t0.tau!.letters.every((l) => l.at === undefined) && t0.tau!.note === undefined, "前提：位置丢了");
    reply(w, assistant({ usage: 1000, text: "继续" }));
    feed(w, userInput("再做一步"));
    step(w, "echo a");
    handoff(w, "第二份说明");
    assert.equal(w.p.segment.seq, 3);
    assert.deepEqual(tauOf(w).users!.map((e) => [e.seg, e.text]), [[1, TASK], [2, LOST_ENTRY], [2, "再做一步"]]);
  });
});

describe("跨段摘录：只补原话块没显示的内容", () => {
  const flood = (w: World, count: number) => {
    for (let i = 0; i < count; i++) {
      step(w, `echo ${i}`);
      feed(w, letterInput(processLetter(`第${i}份审查：${"答".repeat(1500)}`, { id: `worker${i}` })));
    }
    step(w, "echo done");
  };

  test("上段还在原话块，这次被队友长信挤出去：同一位置的三封信都能找回，不抄旧占位符", () => {
    const w = world(P);
    feed(w, userInput("开始"));
    reply(w, assistant({ usage: 1000, calls: [call("a")] }));
    for (const text of ["每站恢复资源", "包括生命和法力", "以此为准"]) feed(w, userInput(text));
    toolDone(w, "ok");
    handoff(w, "说明一");
    const group = tauOf(w).users!.slice(1);
    assert.equal(group.length, 3);
    assert.equal(new Set(group.map((e) => e.i)).size, 1);
    assert.ok(usersOf(w).includes("每站恢复资源"));
    flood(w, 5);
    handoff(w, "说明二");
    const t = first(w);
    assert.ok(!usersOf(w).includes("每站恢复资源"));
    assert.ok(!t.includes("（原文见上）"));
    for (const e of group) {
      assert.ok(briefOf(w).includes(`[1:${e.i}] 用户：${e.text}`));
      assert.equal(t.split(e.text).length, 2);
    }
    assert.ok(!t.includes("说明一"));
    assert.ok(!briefOf(w).includes("第4份审查"));
  });

  test("原话块边界落在同一消息中间：同一发送者也按封取舍", () => {
    const w = world(P);
    feed(w, userInput("开工"));
    reply(w, assistant({ usage: 1000, calls: [call("a")] }));
    for (let k = 0; k < 5; k++) feed(w, userInput(`要求${k}：${"字".repeat(1400)}`));
    toolDone(w, "ok");
    handoff(w, "说明");
    const group = tauOf(w).users!.slice(1);
    assert.equal(group.length, 5);
    assert.equal(new Set(group.map((e) => e.i)).size, 1);
    assert.ok(!usersOf(w).includes("要求0") && usersOf(w).includes("要求4"));
    assert.ok(briefOf(w).includes("要求0") && !briefOf(w).includes("要求4"));
    for (let k = 0; k < 5; k++) assert.equal(first(w).split(`要求${k}：`).length, 2);
  });

  test("从第八段分叉再换两次：原进程的位置不能挡住分叉自己的摘录", () => {
    const copied: Message = { role: "user", timestamp: 0, content: "原进程的约束", tau: { handoff: true, letters: [], users: [entry(7, 42, "原进程的约束")] } };
    const own: Message = { role: "user", timestamp: 1, content: "分叉自己的约束" };
    const first = collectUsers([copied, own], 2, 1, USERS_MAX_BYTES);
    const next: Message = { role: "user", timestamp: 2, content: first.text, tau: { handoff: true, letters: [], users: first.entries } };
    const { hidden } = collectUsers([next], 1, 2, 0);
    const lines = briefLines([next], 1, 2, P, 16_000, hidden);
    assert.ok(lines.includes("[1:1] 用户：分叉自己的约束"), lines.join("|"));
    assert.ok(!lines.some((l) => l.startsWith("[7:42]")));
    assert.ok(first.text.includes("原进程的约束"));
  });

  test("一段的回信就超过原话存储上限，也不把本段用户要求挤没", () => {
    const w = world(P);
    feed(w, userInput("关键约定：先验证再提交"));
    flood(w, 18);
    handoff(w, "说明");
    assert.ok(tauOf(w).usersOmitted! > 0);
    assert.ok(!tauOf(w).users!.some((e) => e.text.includes("关键约定")));
    assert.ok(briefOf(w).includes("[1:0] 用户：关键约定：先验证再提交"));
    assert.ok(!briefOf(w).includes("（原文见上）"));
  });
});

describe("提醒线和指令", () => {
  test("提醒线 0.9；提醒和交接指令的文字", () => {
    const th = handoffThreshold(P);
    assert.equal(NEAR_RATIO, 0.9);
    assert.equal(nearLine(P), Math.floor(th * 0.9));
    assert.ok(tokens(HANDOFF_REQUEST_MAX_BYTES) < MARGIN_TOKENS / 2);
    assert.ok(HANDOFF_INSTRUCTION.includes("不要复述用户的要求"));
    const note = nearNote(nearLine(P), th);
    assert.ok(note.startsWith("上下文快满了，还剩约 ") && note.includes("在下一个合适的停顿点主动调用 handoff"));
  });

  test("提醒出现在阈值 × 0.9；提醒不进任何块", () => {
    const P2 = preset({ contextWindow: 200_000, handoff: 50_000 });
    const w = world(P2);
    feed(w, userInput(TASK));
    const line = nearLine(P2);
    assert.equal(line, 45_000);
    reply(w, assistant({ usage: line - 5, calls: [call("a", "bash", { command: "echo" })] }));
    toolDone(w, "ok");
    assert.ok(!current(w).some((m) => m.role === "user" && m.tau?.near === true));
    reply(w, assistant({ usage: line - 4, calls: [call("b", "bash", { command: "echo" })] }));
    toolDone(w, "ok");
    const near = current(w).find((m) => m.role === "user" && m.tau?.near === true);
    assert.ok(near && textOf(near).includes("还剩约 5000 token"));
    reply(w, assistant({ usage: line, calls: [call("h", "handoff", {})] }));
    toolDone(w, "ok");
    reply(w, assistant({ usage: 1000, text: "说明" }));
    assert.equal(w.p.segment.seq, 2);
    assert.ok(!current(w).some((m) => m.role === "user" && m.tau?.near === true));
    assert.ok(!first(w).includes("还剩约") && !first(w).includes("上下文快满了"));
    assert.ok(contextUsed(w.p, current(w)) < nearLine(w.p.preset));
  });

  test("新段第一次调用前的用量低于提醒线：大说明、大简略视图、很多条用户原话", () => {
    for (const o of [{ noteKB: 4, steps: 140, users: 3 }, { noteKB: 20, steps: 140, users: 3 }, { noteKB: 4, steps: 200, users: 60 }, { noteKB: 28, steps: 60, users: 10 }]) {
      const P2 = preset({ handoff: 50_000, contextWindow: 200_000, tools: ["read", "write", "edit", "bash", "memory"], context: ["E:/h.md"] });
      const mem = codeText(16 * 1024, "m");
      const e = { now: 0, memoryView: mem, fresh: { memoryView: mem, contextView: codeText(10 * 1024, "h") } };
      const w = world(P2, e);
      feed(w, userInput(`修类型错误\n${"要求，".repeat(1500)}`), e);
      for (let i = 0; i < o.steps; i++) {
        reply(w, assistant({ usage: 20_000, thinking: "我先看一下这个文件里的类型错误。".repeat(4), calls: [call(`c${i}`, "bash", { command: `npx tsc | grep error | head -n 20 # ${i}` })] }), e);
        toolDone(w, "ok", e);
        if (i < o.users) feed(w, userInput(`用户的第 ${i} 句补充，${"很长的话，".repeat(400)}`), e);
      }
      reply(w, assistant({ usage: 20_000, calls: [call("h", "handoff", {})] }), e);
      toolDone(w, "ok", e);
      reply(w, assistant({ usage: 1000, text: codeText(o.noteKB * 1024, "n") }), e);
      const seg = current(w);
      assert.equal(w.p.segment.seq, 2, JSON.stringify(o));
      assert.ok(!seg.some((m: Message) => m.role === "user" && m.tau?.near === true), JSON.stringify(o));
      const used = contextUsed(w.p, seg);
      assert.ok(used < nearLine(w.p.preset), `${JSON.stringify(o)}：估算 ${used} 应低于提醒线 ${nearLine(w.p.preset)}`);
      assert.equal(w.p.phase.tag === "awaitingModel" ? w.p.phase.purpose : w.p.phase.tag, "turn");
    }
  });
});

describe("D116 审阅修正", () => {
  test("交接以后的检查算上最后一行：说明在边界上时，要么交接失败，要么新段低于阈值，不会一开段就再换段", () => {
    const P2 = preset({ handoff: 12_000, contextWindow: 200_000 });
    const T = handoffThreshold(P2);
    let accepted = 0;
    let failed = 0;
    for (let n = 15_000; n < 24_000; n += 5) {
      const w = world(P2);
      feed(w, userInput("开工"));
      reply(w, assistant({ usage: 1000, calls: [call("h", "handoff", {})] }));
      toolDone(w, "ok");
      reply(w, assistant({ usage: 1000, text: "a".repeat(n) }));
      if (w.p.segment.seq === 1) {
        failed++;
        continue;
      }
      accepted++;
      assert.ok(contextUsed(w.p, current(w)) < T, `说明 ${n} 字节：新段 ${contextUsed(w.p, current(w))} >= 阈值 ${T}`);
      assert.equal(w.p.phase.tag === "awaitingModel" ? w.p.phase.purpose : w.p.phase.tag, "turn", `说明 ${n} 字节`);
    }
    assert.ok(accepted > 0 && failed > 0, `${accepted} ${failed}`);
  });

  test("带过去的信很大（28 KiB 日志）：原话块和简略视图照常写，规则不从新段里消失", () => {
    const w = world(preset({ contextWindow: 1_000_000 }));
    feed(w, userInput("规则：1. 不要改 a.ts。2. 每步跑 tsc。"));
    for (let i = 0; i < 5; i++) step(w, `echo ${i}`);
    reply(w, assistant({ usage: 5000, calls: [call("h", "handoff", {})] }));
    feed(w, userInput("这是报错日志：\n" + codeText(28 * 1024, "log")));
    toolDone(w, "ok");
    reply(w, assistant({ usage: 5000, text: "说明：" + "进展".repeat(600) }));
    assert.equal(w.p.segment.seq, 2);
    const t = first(w);
    assert.ok(t.includes(USERS_TITLE) && t.includes("不要改 a.ts") && t.includes(BRIEF_HEADER), "两个块都在");
    assert.ok(!t.includes("中间省略"), "带过去的信没被截");
    const at = (current(w)[0] as Message & { tau: { letters: { at?: [number, number] }[] } }).tau.letters[0]!.at!;
    assert.ok(t.slice(at[0], at[1]).startsWith("这是报错日志"));
  });

  test("空正文的信（子进程出错的回信）不进原话条目，也不挤掉用户的话", () => {
    const w = world(preset({ contextWindow: 200_000 }));
    feed(w, userInput("规则：不要改 a.ts"));
    reply(w, assistant({ usage: 1000, calls: [call("c", "bash", { command: "echo" })] }));
    for (let k = 0; k < 3; k++) feed(w, letterInput({ from: { kind: "process", id: `child${k}`, preset: "worker", reply: { ended: { error: "模型出错" } } }, content: [], hops: 1 }));
    toolDone(w, "ok");
    handoff(w, "说明");
    assert.deepEqual(tauOf(w).users!.map((e) => [e.from, e.text]), [[undefined, "规则：不要改 a.ts"]]);
    assert.ok(!first(w).includes(LOST_ENTRY));
  });

  test("原话块只放下最新一封时，摘录较早的一封；一封都放不下时，两条都摘录", () => {
    const w = world(P);
    feed(w, userInput("更早的话：" + "甲".repeat(30)));
    step(w, "echo a");
    feed(w, userInput("最新的话"));
    step(w, "echo b");
    // 原话块只放得下标题加最新一条。
    const base = Buffer.byteLength(USERS_TITLE) + 1 + Buffer.byteLength("（更早的原话省略了 9999999999 条）") + 1;
    const seg = current(w);
    const { text, hidden } = collectUsers(seg, seg.length, 1, base + Buffer.byteLength("[1:5] 用户：最新的话") + 1);
    assert.ok(text.includes("最新的话") && !text.includes("[1:0]"));
    const lines = briefLines(seg, seg.length, 1, P, 16_000, hidden);
    assert.ok(!lines.some((l) => l.startsWith("[1:5]")), lines.join("|"));
    assert.ok(lines.some((l) => l.startsWith("[1:0] 用户：更早的话：甲")), lines.join("|"));
    const none = collectUsers(seg, seg.length, 1, 0);
    assert.equal(none.text, "");
    assert.deepEqual(briefLines(seg, seg.length, 1, P, 16_000, none.hidden).filter((l) => l.includes("用户：")), [lines[0], "[1:5] 用户：最新的话"]);
  });
});
