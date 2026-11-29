// D113：快到换段阈值时，在段里写一条提醒。每段最多一条，从段算；用途是 handoff 时不写；换段时不带过去，简略视图和最终回复当它不存在。
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { buildContext, HANDOFF_HEADER, nearNote } from "../../src/kernel/context.ts";
import { finalReply, handoffThreshold, nearLine } from "../../src/kernel/derive.ts";
import type { Input, Message } from "../../src/kernel/types.ts";
import { assistant, call, codeText, current, feed, giveUp, letter, letterInput, preset, processLetter, reply, textOf, toolDone, userInput, userLetterWith, world } from "./helpers.ts";
import type { World } from "./helpers.ts";

const H = 20_000;
const LINE = 19_000;
const pr = () => preset({ handoff: H });
const isNear = (m: Message) => m.role === "user" && m.tau?.near === true;
const nears = (w: World) => current(w).filter(isNear);
const purpose = (w: World) => (w.p.phase.tag === "awaitingModel" ? w.p.phase.purpose : undefined);
const steps = (w: World) => (w.p.phase.tag === "idle" ? -1 : w.p.phase.turn.steps);

/** 一轮开头，一个带工具调用的回复（用量 u）和它的结果，停在安全点之后。 */
function toSafePoint(u: number, w = world(pr())): World {
  feed(w, userInput("开始"));
  reply(w, assistant({ usage: u, text: "做了一半", calls: [call("c0")] }));
  toolDone(w, "好");
  return w;
}

test("线是阈值的 95%", () => {
  assert.equal(handoffThreshold(pr()), H);
  assert.equal(nearLine(pr()), LINE);
});

test("1 用量低于提醒线：不写", () => {
  const w = toSafePoint(LINE - 1_000);
  assert.equal(nears(w).length, 0);
  assert.equal(purpose(w), "turn");
});

test("2 安全点过线：在工具结果之后写一条，用途 turn，步数不变", () => {
  const w = toSafePoint(LINE + 100);
  const seg = current(w);
  assert.equal(seg.length, 4);
  assert.equal(seg[2]!.role, "toolResult");
  const m = seg[3]!;
  assert.ok(isNear(m));
  assert.equal(typeof (m as { content: unknown }).content, "string");
  const text = textOf(m);
  const used = Number(/已用 (\d+) token/.exec(text)![1]);
  assert.ok(used >= LINE + 100);
  assert.ok(text.includes(`换段阈值 ${H} token`));
  assert.equal(text, nearNote(used, H));
  assert.ok(!text.includes(","));
  assert.deepEqual((m as { tau: unknown }).tau, { letters: [], near: true });
  assert.equal(purpose(w), "turn");
  assert.equal(steps(w), steps(toSafePoint(LINE - 1_000)));
});

test("3 同一段第二次过线：不再写", () => {
  const w = toSafePoint(LINE + 100);
  reply(w, assistant({ usage: LINE + 300, calls: [call("c1")] }));
  toolDone(w, "好");
  assert.equal(nears(w).length, 1);
});

describe("4 用途是 handoff 时不写", () => {
  test("到阈值", () => {
    const w = toSafePoint(H + 10);
    assert.equal(purpose(w), "handoff");
    assert.equal(nears(w).length, 0);
  });
  test("成功的 handoff 调用", () => {
    const w = world(pr());
    feed(w, userInput("开始"));
    reply(w, assistant({ usage: LINE + 100, calls: [call("h", "handoff", {})] }));
    toolDone(w, "好");
    assert.equal(purpose(w), "handoff");
    assert.equal(nears(w).length, 0);
  });
  test("换段信", () => {
    const w = world(pr());
    feed(w, userInput("开始"));
    reply(w, assistant({ usage: LINE + 100, text: "完成" }));
    feed(w, letterInput({ ...userLetterWith("换段"), handoff: true }));
    assert.equal(purpose(w), "handoff");
    assert.equal(nears(w).length, 0);
  });
});

test("5 在线和阈值之间，但写了提醒就到阈值：不写，用途仍是 turn", () => {
  const w = toSafePoint(H - 50);
  assert.equal(nears(w).length, 0);
  assert.equal(purpose(w), "turn");
});

test("6 空闲收信开新一轮时已过线：先是信，再是提醒", () => {
  const w = world(pr());
  feed(w, userInput("开始"));
  reply(w, assistant({ usage: LINE + 100, text: "完成" }));
  feed(w, userInput("再来"));
  const seg = current(w);
  assert.equal(textOf(seg.at(-2)!), "再来");
  assert.ok(isNear(seg.at(-1)!));
  assert.equal(purpose(w), "turn");
});

test("7 安全点有排队的信：先是合并的信，再是提醒", () => {
  const w = world(pr());
  feed(w, userInput("开始"));
  reply(w, assistant({ usage: LINE + 100, calls: [call("c0")] }));
  feed(w, letterInput(letter("插话")));
  toolDone(w, "好");
  const seg = current(w);
  assert.equal(textOf(seg.at(-2)!), "插话");
  assert.ok(isNear(seg.at(-1)!));
});

/** 提醒留在段末：写完以后模型调用 error 重发用完，本轮出错结束。 */
function nearAtTail(first: Input = userInput("开始")): { w: World; out: ReturnType<typeof giveUp>["out"] } {
  const w = world(pr());
  feed(w, first);
  reply(w, assistant({ usage: LINE + 100, text: "做了一半", calls: [call("c0")] }));
  toolDone(w, "好");
  assert.ok(isNear(current(w).at(-1)!));
  const s = giveUp(w, () => assistant({ usage: 0, stopReason: "error", errorMessage: "挂了" }));
  assert.equal(w.p.phase.tag, "idle");
  assert.ok(isNear(current(w).at(-1)!));
  return { w, out: s.out };
}

describe("提醒留在段末", () => {
  test("8 之后来信让用量过阈值换段：提醒不带过去，信照常带，at 仍指向信的原文", () => {
    const { w } = nearAtTail();
    const body = `新信：${codeText(3_000)}`;
    feed(w, userInput(body));
    assert.equal(purpose(w), "handoff");
    reply(w, assistant({ usage: LINE + 200, text: "交接说明正文" }));
    assert.equal(w.p.segment.seq, 2);
    const first = current(w)[0]!;
    const text = textOf(first);
    assert.ok(text.startsWith(HANDOFF_HEADER + "交接说明正文"));
    assert.ok(!text.includes("上下文已用"));
    assert.ok(text.includes("新信："));
    const meta = (first as { tau: { letters: { at?: [number, number] }[] } }).tau.letters[0]!;
    assert.equal(text.slice(meta.at![0], meta.at![1]), body);
  });

  test("10 回信正文等于提醒之前最后一条助手消息的文字", () => {
    const { w, out } = nearAtTail(letterInput(processLetter("问题", { replyTo: "boss" })));
    assert.equal(out.length, 1);
    assert.equal(out[0]!.to, "boss");
    assert.deepEqual(out[0]!.letter.content, [{ type: "text", text: "做了一半" }]);
    assert.equal(finalReply(current(w)), "做了一半");
  });
});

test("9 简略视图里没有提醒的那一行：提醒在旧段中间", () => {
  const w = toSafePoint(LINE + 100);
  reply(w, assistant({ usage: LINE + 300, text: "又做了", calls: [call("c1")] }));
  toolDone(w, codeText(2_500));
  assert.equal(purpose(w), "handoff");
  assert.equal(nears(w).length, 1);
  reply(w, assistant({ usage: H + 100, text: "交接" }));
  assert.equal(w.p.segment.seq, 2);
  const first = current(w)[0]! as { tau: { brief?: [number, number] } };
  assert.ok(first.tau.brief !== undefined);
  const text = textOf(first as Message);
  assert.ok(text.includes("助手：又做了"));
  assert.ok(!text.includes("上下文已用"));
  assert.ok(!text.includes("用户：（"));
});

test("11 D92：提醒后模型调用 error 一次，重发成功：段里只有一条提醒", () => {
  const w = toSafePoint(LINE + 100);
  reply(w, assistant({ usage: 0, stopReason: "error", errorMessage: "断了" }));
  assert.equal(w.p.phase.tag, "awaitingModel");
  reply(w, assistant({ usage: LINE + 300, text: "完成" }));
  assert.equal(nears(w).length, 1);
});

test("12 buildContext：提醒在请求里，tau 被去掉", () => {
  const w = toSafePoint(LINE + 100);
  const msgs = buildContext(w.p, current(w)).messages;
  const last = msgs.at(-1)!;
  assert.equal(last.role, "user");
  assert.ok(typeof last.content === "string" && last.content.includes("上下文已用"));
  assert.ok(msgs.every((m) => !("tau" in m)));
});

test("13 reconfigure 调低 handoff 以后过新线：写提醒", () => {
  const w = world(preset({ handoff: 40_000 }));
  feed(w, userInput("开始"));
  reply(w, assistant({ usage: LINE + 100, calls: [call("c0")] }));
  toolDone(w, "好");
  assert.equal(nears(w).length, 0);
  feed(w, { kind: "reconfigure", preset: preset({ handoff: H }) });
  reply(w, assistant({ usage: LINE + 200, calls: [call("c1")] }));
  toolDone(w, "好");
  assert.equal(nears(w).length, 1);
  assert.equal(purpose(w), "turn");
});
