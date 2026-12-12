// D118：阈值开得比算出的值高时，交接请求可能放不进窗口。超过上限只缩请求，段不变；输出上限随请求缩小。
// 没开高时请求和输出上限照旧。
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildContext, HANDOFF_INSTRUCTION, IMAGE_OMITTED, RESULT_OMITTED } from "../../src/kernel/context.ts";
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

test("交接请求的上限：窗口减余量，再减一次回复的上限和 8,192 里小的那个", () => {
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
  const seg = deepFreeze([user, ...step("a0", 1_000), ...step("a1", 188_000), note, ...step("a2", 195_000)]);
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

test("请求的输出上限：开高了，或请求加一次回复超过窗口，才缩；最少 1", () => {
  const seg = (usage: number): Message[] => [user, assistant({ usage, text: "好" }), user];
  const p = handingOff(HIGH);
  assert.equal(requestOutputMax(p, seg(100_000)), outputMax(HIGH));
  assert.equal(requestOutputMax(p, seg(190_000)), W - contextUsed(p, seg(190_000)) - MARGIN_TOKENS);
  assert.equal(requestOutputMax(p, seg(199_000)), 1);
  for (const pr of [preset({ contextWindow: W }), preset({ contextWindow: W, handoff: 20_000 })]) {
    const q = handingOff(pr);
    const edge = W - outputMax(pr);
    const last = contextUsed(q, seg(edge)) - edge;
    assert.equal(requestOutputMax(q, seg(edge - last)), outputMax(pr), "正好装得下：不缩");
    assert.equal(requestOutputMax(q, seg(edge - last + 1)), outputMax(pr) - 1 - MARGIN_TOKENS, "多 1 个 token：缩");
  }
});

test("没开高阈值：和以前一样，回复接近写满、结果 32 KiB 时交接请求仍带整个结果", () => {
  const big = "y".repeat(MESSAGE_MAX_BYTES);
  const base = preset({ contextWindow: 64_000 });
  const t0 = handoffThreshold(base);
  for (const pr of [base, preset({ contextWindow: 64_000, handoff: t0 }), preset({ contextWindow: 64_000, handoff: t0 - 5_000 })]) {
    const w = started(pr);
    step(w, handoffThreshold(pr) - 1 + outputMax(pr) - 10, ["c1"], big);
    const ms = request(w);
    assert.deepEqual(ms.slice(0, -1), stripTau(current(w)));
    assert.equal(requestOutputMax(w.p, ms), outputMax(pr));
  }
  // 写的正好是能用的最高值以下、算出的值以上一点：这就开高了。
  const w = started(preset({ contextWindow: 64_000, handoff: t0 + 1 }));
  step(w, t0 + outputMax(base) - 10, ["c1"], big);
  assert.equal(textOf(request(w).at(-2)!), RESULT_OMITTED);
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

test("开高以后撤掉 handoff，而用量已经过了 T0：请求加一次回复超过窗口就照缩，输出上限也缩", () => {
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
  step(waiting, 175_000, ["c1"], HUGE);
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
