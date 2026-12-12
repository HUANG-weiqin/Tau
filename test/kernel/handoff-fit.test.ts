// D118、D120：交接请求超过“窗口减余量减给说明留的 m”时只缩请求，段不变。算出的阈值下只有最后一步贴着最坏情况才到得了，开高了 handoff 更容易到。
// 输出上限对所有调用是一个式子：min(窗口的 1/8, max(m, 窗口 − 请求 − 余量))。
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildContext, HANDOFF_INSTRUCTION, HANDOFF_RETRY, IMAGE_OMITTED, RESULT_OMITTED } from "../../src/kernel/context.ts";
import { SKIPPED, start } from "../../src/kernel/decide.ts";
import { contextUsed, handoffRequestMax, handoffThreshold, MARGIN_TOKENS, MESSAGE_MAX_BYTES, messageBytes, outputMax, requestOutputMax, tokens } from "../../src/kernel/derive.ts";
import { textContent } from "../../src/kernel/types.ts";
import type { Message, PresetSnapshot, Process } from "../../src/kernel/types.ts";
import { assistant, call, codeText, current, deepFreeze, env, feed, image, preset, reply, stripTau, textOf, toolDone, userInput, world } from "./helpers.ts";
import type { World } from "./helpers.ts";

const W = 200_000;
/** 阈值开到九成。 */
const HIGH = preset({ contextWindow: W, handoff: 1_000_000 });
/** 超过字节上限的大结果。 */
const HUGE = codeText(2 * MESSAGE_MAX_BYTES);

function started(pr: PresetSnapshot = HIGH, first = "开始"): World {
  const w = world(pr);
  feed(w, userInput(first));
  return w;
}

/** 一步：回复用量 `usage`，带 `ids` 这些调用；结果依次是 `results`（比调用少时，剩下的由内核补“未执行”）。 */
function step(w: World, usage: number, ids: string[], ...results: string[]): void {
  reply(w, assistant({ usage, calls: ids.map((id) => call(id)) }));
  for (const r of results) toolDone(w, r);
}

/** 请求里的工具调用和结果一一对应，顺序相同。 */
function paired(messages: readonly Message[]): void {
  let waiting: string[] = [];
  for (const m of messages) {
    if (m.role === "toolResult") {
      assert.equal(m.toolCallId, waiting.shift(), "结果前面是它的调用");
      continue;
    }
    assert.deepEqual(waiting, [], "调用没有结果");
    if (m.role === "assistant") waiting = m.content.flatMap((c) => (c.type === "toolCall" ? [c.id] : []));
  }
  assert.deepEqual(waiting, [], "调用没有结果");
}

/** 进程在等交接说明时的请求。构造请求不改段，请求里配对合法，末尾是指令。 */
function request(w: World): Message[] {
  assert.equal(w.p.phase.tag === "awaitingModel" && w.p.phase.purpose, "handoff");
  const stored = structuredClone(current(w));
  const { messages } = buildContext(w.p, current(w));
  assert.deepEqual(current(w), stored, "段不变");
  paired(messages);
  assert.equal(messages.at(-1)?.content, HANDOFF_INSTRUCTION);
  return messages;
}

const fits = (p: Process, ms: readonly Message[]) => assert.ok(contextUsed(p, ms) <= handoffRequestMax(p.preset), `${contextUsed(p, ms)} 超过 ${handoffRequestMax(p.preset)}`);

test("交接请求的上限：窗口减余量，再减给交接说明留的 m（一次回复的上限和 8,192 里小的那个）", () => {
  assert.equal(handoffRequestMax(preset({ contextWindow: W })), W - MARGIN_TOKENS - 8_192);
  assert.equal(handoffRequestMax(preset({ contextWindow: 32_000 })), 32_000 - MARGIN_TOKENS - 4_000);
});

test("放得下：请求就是段加指令，一个字不改", () => {
  const w = started();
  step(w, 1_000, ["a0"], "好");
  step(w, handoffThreshold(HIGH), ["a1"], "好");
  assert.deepEqual(request(w).slice(0, -1), stripTau(current(w)));
});

test("末尾的结果太大：从后往前换成一行，换到放得下为止；“未执行”这种短结果不换", () => {
  const w = started();
  // 第一个结果之后 176k，不到 180k，跑第二个；之后 192k，第三个补“未执行”。
  step(w, 160_000, ["c1", "c2", "c3"], HUGE, HUGE);
  assert.ok(contextUsed(w.p, current(w)) > handoffRequestMax(w.p.preset));
  const ms = request(w);
  const results = ms.filter((m) => m.role === "toolResult");
  assert.equal(textOf(results[0]!), textOf(current(w)[2]!), "前面的结果不动");
  assert.deepEqual(results.slice(1).map(textOf), [RESULT_OMITTED, SKIPPED]);
  assert.equal(results[1]?.role === "toolResult" && results[1].isError, false, "只换正文");
  assert.equal(ms.length, current(w).length + 1);
  fits(w.p, ms);
});

test("最后一条回复本身就太大：请求里连它的结果一起去掉，前面的照发", () => {
  const w = started();
  step(w, 1_000, ["a0"], "好");
  step(w, 195_000, ["a1"], "好");
  const ms = request(w);
  assert.deepEqual(ms.slice(0, -1), stripTau(current(w).slice(0, 3)));
  fits(w.p, ms);
});

test("去掉一轮还放不下就接着去掉前一轮；中间的用户消息留着", () => {
  const step = (id: string, usage: number): Message[] => [assistant({ usage, calls: [call(id)] }), result(id, textContent("好"))];
  const note: Message = { role: "user", content: "快到阈值了", timestamp: 0 };
  const seg = deepFreeze([user, ...step("a0", 1_000), ...step("a1", 192_000), note, ...step("a2", 195_000)]);
  const p = handingOff(HIGH);
  const ms = buildContext(p, seg).messages;
  paired(ms);
  assert.deepEqual(ms.slice(0, -1), [...seg.slice(0, 3), note]);
  fits(p, ms);
});

test("除了第一条全去掉；只剩第一条和指令还放不下时照发，第一条不改", () => {
  const big = codeText(2 * MESSAGE_MAX_BYTES, "u");
  const w = started(preset({ contextWindow: 30_000, handoff: 27_000 }), big);
  step(w, 28_000, ["a1"], "好");
  const ms = request(w);
  assert.deepEqual(ms.slice(0, -1), stripTau(current(w).slice(0, 1)));
  fits(w.p, ms);

  const tiny = started(preset({ contextWindow: 12_000, handoff: 10_000 }), big);
  const only = request(tiny);
  assert.deepEqual(only.slice(0, -1), stripTau(current(tiny)));
  assert.ok(contextUsed(tiny.p, only) > handoffRequestMax(tiny.p.preset));
});

/** 一个在等交接说明的进程，段手写。 */
function handingOff(pr: PresetSnapshot): Process {
  return { ...start("p", pr, env(0)), lastEffect: 1, phase: { tag: "awaitingModel", turn: { steps: 2, queued: [], hops: 0, replyTo: [] }, purpose: "handoff" } };
}

const result = (id: string, content: Extract<Message, { role: "toolResult" }>["content"]): Message => ({ role: "toolResult", toolCallId: id, toolName: "read", content, isError: false, timestamp: 0 });
const user: Message = { role: "user", content: "读", timestamp: 0 };

test("指令也算在内：刚好到上限不动，多 1 个 token 就缩", () => {
  const r = result("c1", textContent("y".repeat(2_000)));
  const after = tokens(messageBytes(r) + messageBytes({ role: "user", content: HANDOFF_INSTRUCTION, timestamp: 0 }));
  const p = handingOff(HIGH);
  const at = (over: number) => deepFreeze([user, assistant({ usage: handoffRequestMax(HIGH) - after + over, calls: [call("c1")] }), r]);
  assert.deepEqual(buildContext(p, at(0)).messages.slice(0, -1), at(0));
  assert.equal(textOf(buildContext(p, at(1)).messages[2]!), RESULT_OMITTED);
});

test("先按整段省旧图，再缩：缩掉后面的，不把已经省掉的旧图带回来", () => {
  const pr = preset({ contextWindow: W, handoff: 1_000_000, input: ["text", "image"] });
  const ids = Array.from({ length: 10 }, (_, i) => `i${i}`);
  // 10 张图省 4 张，剩 6 张 30k：160k + 30k 超过 187,712，换掉最后一个就够。
  const seg = deepFreeze([user, assistant({ usage: 160_000, calls: ids.map((id) => call(id)) }), ...ids.map((id) => result(id, [...textContent(id), image()]))]);
  const p = handingOff(pr);
  const ms = buildContext(p, seg).messages;
  const shown = ms.slice(2, -1).map((m) => (m.role === "toolResult" ? m.content.map((c) => (c.type === "image" ? "图" : c.text)).join("|") : ""));
  assert.deepEqual(shown, [...ids.slice(0, 4).map((id) => `${id}|${IMAGE_OMITTED}`), ...ids.slice(4, 9).map((id) => `${id}|图`), RESULT_OMITTED]);
  fits(p, ms);
});

test("请求的输出上限：窗口里剩下的和一次回复的上限取小的，但不小于给交接说明留的 m；对哪个预设都一样", () => {
  const seg = (usage: number): Message[] => [user, assistant({ usage, text: "好" }), user];
  for (const pr of [HIGH, preset({ contextWindow: W }), preset({ contextWindow: W, handoff: 20_000 })]) {
    const p = handingOff(pr);
    assert.equal(requestOutputMax(p, seg(100_000)), outputMax(pr));
    assert.equal(requestOutputMax(p, seg(175_000)), W - contextUsed(p, seg(175_000)) - MARGIN_TOKENS);
    for (const used of [190_000, 199_000]) assert.equal(requestOutputMax(p, seg(used)), 8_192);
  }
});

test("算出的阈值下只有最后一步贴着最坏情况才缩：离最坏比指令和补的结果远就整个发出；缩没缩说明都至少有 m", () => {
  const big = "y".repeat(MESSAGE_MAX_BYTES);
  for (const window of [64_000, 128_000, 272_000]) {
    const pr = preset({ contextWindow: window });
    const t0 = handoffThreshold(pr);
    const m = Math.min(outputMax(pr), 8_192);
    /** 最坏的一步是回复前用量 T − 1、回复写满、结果 32 KiB。`short` 是离它差多少 token。 */
    const sent = (p: PresetSnapshot, short: number) => {
      const w = started(p);
      step(w, handoffThreshold(p) - 1 + outputMax(p) - short, ["c1"], big);
      const ms = request(w);
      fits(w.p, ms);
      const cap = requestOutputMax(w.p, ms);
      assert.ok(cap >= m && contextUsed(w.p, ms) + cap <= window, `窗口 ${window}：${cap}`);
      return { whole: stripTau(current(w)), ms: ms.slice(0, -1) };
    };
    for (const p of [pr, preset({ contextWindow: window, handoff: t0 })]) {
      const far = sent(p, 500);
      assert.deepEqual(far.ms, far.whole, `窗口 ${window}`);
      assert.equal(textOf(sent(p, 10).ms.at(-1)!), RESULT_OMITTED, `窗口 ${window}`);
    }
    // 阈值调低以后，最坏情况离上限还远。
    const low = sent(preset({ contextWindow: window, handoff: t0 - 5_000 }), 10);
    assert.deepEqual(low.ms, low.whole, `窗口 ${window}`);
    // 平常的情形（刚过阈值）：说明拿到整整一次回复的上限。
    const usual = started(pr);
    step(usual, t0, ["c1"], "好");
    assert.equal(requestOutputMax(usual.p, request(usual)), outputMax(pr));
  }
});

test("开高的阈值总给回复留地方：没到阈值的轮次调用，输出上限不小于 min(窗口的 1/8, 8,192)", () => {
  for (const [window, handoff, top] of [
    [64_000, 57_600, 51_904],
    [20_000, 18_000, 13_404],
    [272_000, 244_800, 244_800],
  ] as const) {
    const pr = preset({ contextWindow: window, handoff });
    assert.equal(handoffThreshold(pr), top);
    const floor = Math.min(outputMax(pr), 8_192);
    const w = started(pr);
    reply(w, assistant({ usage: top - 100, text: "好的" }));
    feed(w, userInput("继续"));
    assert.equal(w.p.phase.tag === "awaitingModel" && w.p.phase.purpose, "turn");
    assert.ok(requestOutputMax(w.p, buildContext(w.p, current(w)).messages) >= floor, `窗口 ${window}`);
    // 阈值下最后一个 token。
    assert.ok(requestOutputMax(w.p, [user, assistant({ usage: top - 1, text: "好" })]) >= floor, `窗口 ${window}`);
  }
});

test("开高以后撤掉 handoff，而用量已经过了 T0：超过上限照缩，输出上限照样缩", () => {
  const base = preset({ contextWindow: W });
  const sent = (w: World) => {
    assert.ok(handoffThreshold(w.p.preset) < 180_000, "handoff 撤掉了");
    const ms = request(w);
    fits(w.p, ms);
    assert.ok(contextUsed(w.p, ms) + requestOutputMax(w.p, ms) <= W);
    return ms;
  };
  // 结果把用量顶到超过窗口，在等交接说明时撤掉。
  const waiting = started();
  step(waiting, 176_000, ["c1"], HUGE);
  feed(waiting, { kind: "reconfigure", preset: base });
  assert.equal(textOf(sent(waiting).at(-2)!), RESULT_OMITTED);
  // 一轮结束时用量过了 T0；撤掉以后下一条消息就换段。
  const idle = started();
  reply(idle, assistant({ usage: 175_000, text: "好的" }));
  feed(idle, { kind: "reconfigure", preset: base });
  feed(idle, userInput("继续"));
  const ms = sent(idle);
  assert.equal(requestOutputMax(idle.p, ms), W - contextUsed(idle.p, ms) - MARGIN_TOKENS);
});

/** 重发的交接请求：末尾的指令后面带重发提示。 */
function retried(w: World): Message[] {
  assert.equal(w.p.phase.tag === "awaitingModel" && w.p.phase.turn.retry !== undefined, true);
  const stored = structuredClone(current(w));
  const { messages } = buildContext(w.p, current(w));
  assert.deepEqual(current(w), stored, "段不变");
  paired(messages);
  assert.equal(messages.at(-1)?.content, `${HANDOFF_INSTRUCTION}\n\n${HANDOFF_RETRY}`);
  assert.ok(contextUsed(w.p, messages) <= handoffRequestMax(w.p.preset, true) || messages.every((m) => m.role === "user"), "缩不动时只剩用户消息");
  return messages;
}

/** 思考吃光了输出：回复以 length 结束，没有文字。 */
const silent = assistant({ usage: 0, stopReason: "length", text: "" });

/** 思考占掉大半，只写出半截说明。 */
const cut = assistant({ usage: 0, stopReason: "length", text: "目标：" });

test("交接回复没写出说明（或第一次只写出半截）：重发按“窗口减余量减整个输出上限”缩请求，说明拿到整个输出上限", () => {
  assert.equal(handoffRequestMax(preset({ contextWindow: W }), true), W - MARGIN_TOKENS - 25_000);
  for (const [pr, bad] of [[preset({ contextWindow: W }), silent], [preset({ contextWindow: W }), cut], [HIGH, silent], [HIGH, cut]] as const) {
    const w = started(pr);
    step(w, 1_000, ["a0"], "好");
    // 第一次紧挨着上限：一个字不缩，输出只要到 m 出头。
    step(w, pr === HIGH ? 171_000 : handoffThreshold(pr) - 1 + outputMax(pr) - 500, ["a1"], "y".repeat(MESSAGE_MAX_BYTES));
    const first = request(w);
    assert.deepEqual(first.slice(0, -1), stripTau(current(w)));
    const cap = requestOutputMax(w.p, first);
    assert.ok(cap >= 8_192 && cap < 9_000, `${cap}`);
    reply(w, bad);
    const second = retried(w);
    assert.deepEqual(second.slice(0, -1), stripTau(current(w).slice(0, 3)), "末尾这一步去掉了，第一条还在");
    assert.equal(requestOutputMax(w.p, second), outputMax(pr));
    // 重发写出了说明：换段照常。
    reply(w, assistant({ usage: 10, text: "交接说明" }));
    assert.equal(w.p.segment.seq, 2);
  }
});

test("重发时换掉结果就够的，回复留着", () => {
  const w = started();
  step(w, 165_000, ["a1"], "y".repeat(MESSAGE_MAX_BYTES));
  assert.deepEqual(request(w).slice(0, -1), stripTau(current(w)));
  reply(w, silent);
  const ms = retried(w);
  assert.equal(textOf(ms.at(-2)!), RESULT_OMITTED);
  assert.equal(ms.length, current(w).length + 1);
  assert.equal(requestOutputMax(w.p, ms), outputMax(HIGH));
});

test("流出错的重发按第一次的上限：请求里的结果留着，提示照带", () => {
  const w = started();
  step(w, 165_000, ["a1"], "y".repeat(MESSAGE_MAX_BYTES));
  reply(w, assistant({ usage: 0, stopReason: "error", errorMessage: "overloaded" }));
  assert.equal(w.p.phase.tag === "awaitingModel" && w.p.phase.turn.retry?.kind, "error");
  const { messages } = buildContext(w.p, current(w));
  assert.deepEqual(messages.slice(0, -1), stripTau(current(w)));
  assert.equal(messages.at(-1)?.content, `${HANDOFF_INSTRUCTION}\n\n${HANDOFF_RETRY}`);
});

test("重发时第一条本身就超过上限：助手消息去完就停，第一条照发", () => {
  const big: Message = { role: "user", content: codeText(2 * MESSAGE_MAX_BYTES, "u"), timestamp: 0 };
  const seg = deepFreeze([big, assistant({ usage: 40_000, calls: [call("c1")] }), result("c1", textContent("好"))]);
  const p = handingOff(preset({ contextWindow: 30_000, handoff: 27_000 }));
  const again: Process = { ...p, phase: { ...p.phase, turn: { steps: 3, queued: [], hops: 0, replyTo: [], retry: { kind: "handoff", n: 1 } } } as Process["phase"] };
  const ms = buildContext(again, seg).messages;
  assert.deepEqual(ms.slice(0, -1), [big]);
  assert.ok(contextUsed(again, ms) > handoffRequestMax(again.preset, true));
});
