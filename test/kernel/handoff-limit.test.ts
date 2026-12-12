// 预设的 handoff：写了就用它当换段阈值；高过算出的值时最多到窗口的九成，还要给回复留地方；没写用算出的值（D51、D118）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixedTokens, handoffThreshold, startError } from "../../src/kernel/derive.ts";
import type { World } from "./helpers.ts";
import { assistant, call, current, env, feed, preset, reply, toolDone, userInput, world } from "./helpers.ts";

const W = 200_000;
const COMPUTED = 146_328;
const TOP = 180_000;

test("阈值：写了 handoff 就用它，高过算出的值也生效，有上限；没写是算出的值", () => {
  const at = (handoff?: number, contextWindow = W) => handoffThreshold(preset({ contextWindow, ...(handoff === undefined ? {} : { handoff }) }));
  assert.equal(at(), COMPUTED);
  assert.equal(at(20_000), 20_000);
  assert.equal(at(COMPUTED), COMPUTED);
  assert.equal(at(COMPUTED + 1), COMPUTED + 1);
  assert.equal(at(TOP), TOP);
  assert.equal(at(TOP + 1), TOP);
  assert.equal(at(10_000_000), TOP);
  assert.equal(at(10_000_000, 65_536), 65_536 - 4_096 - 8_192, "小窗口：上限是给回复留地方的那一项");
  assert.equal(at(57_600, 64_000), 51_904);
  assert.equal(at(18_000, 20_000), 13_404);
  assert.equal(at(10_000_000, 122_885), 110_596, "九成向下取整");
  // 小窗口：算出的阈值不大于 0。写了 handoff 照写的来（D118）。
  assert.equal(at(undefined, 20_000) <= 0, true);
  assert.equal(at(5_000, 20_000), 5_000);
});

test("启动检查用较低的阈值：低到放不下固定部分加记忆的上界就失败，报出的阈值是 handoff", () => {
  const base = preset({ contextWindow: W });
  assert.equal(startError(base), null);
  assert.equal(startError({ ...base, handoff: 100_000 }), null);
  const low = { ...base, handoff: fixedTokens(base) };
  const msg = startError(low) ?? "";
  assert.match(msg, new RegExp(`换段阈值 ${low.handoff} token$`));
  // 记忆的上界也要放得下：有 memory 工具时，刚够固定部分不够。
  const mem = preset({ contextWindow: W, handoff: fixedTokens(base) + 100 });
  assert.match(startError(mem) ?? "", /记忆的上界 [1-9]\d* token/);
  // 恰好放得下：固定部分加记忆的上界加 1。
  const m = /固定部分 (\d+) token，记忆的上界 (\d+) token/.exec(startError(mem) ?? "");
  assert.ok(m);
  assert.equal(startError({ ...mem, handoff: Number(m[1]) + Number(m[2]) + 1 }), null);
  assert.notEqual(startError({ ...mem, handoff: Number(m[1]) + Number(m[2]) }), null);
});

/** 一轮里模型回复用量 `used` 并调用一个工具，工具结果写完以后的世界。 */
function afterTool(pr: ReturnType<typeof preset>, used: number): World {
  const w = world(pr);
  feed(w, userInput("你好"));
  reply(w, assistant({ usage: used, calls: [call("c1")] }));
  toolDone(w, "好");
  return w;
}

test("带 handoff 的进程在较低的用量就换段；不带的同样的用量继续", () => {
  const plain = afterTool(preset({ contextWindow: W }), 20_000);
  assert.equal(plain.p.phase.tag, "awaitingModel");
  assert.equal(plain.p.phase.tag === "awaitingModel" && plain.p.phase.purpose, "turn");

  const low = afterTool(preset({ contextWindow: W, handoff: 20_000 }), 20_000);
  assert.equal(low.p.phase.tag === "awaitingModel" && low.p.phase.purpose, "handoff");

  // 工具结果的估算（几个 token）加上去还没到阈值，就不换。
  const under = afterTool(preset({ contextWindow: W, handoff: 20_100 }), 20_000);
  assert.equal(under.p.phase.tag === "awaitingModel" && under.p.phase.purpose, "turn");

  // 换段成功：新段，旧段留在库里的部分不归这里管；这里只看进了第 2 段。
  reply(low, assistant({ usage: 10, text: "交接说明" }));
  assert.equal(low.p.segment.seq, 2);
  assert.equal(current(low).length, 1);
});

test("高过算出的值的 handoff 在 decide 里生效：过了算出的值还接着干，到它才换段", () => {
  const purpose = (w: World) => w.p.phase.tag === "awaitingModel" && w.p.phase.purpose;
  assert.equal(purpose(afterTool(preset({ contextWindow: W }), 150_000)), "handoff");
  assert.equal(purpose(afterTool(preset({ contextWindow: W, handoff: 170_000 }), 150_000)), "turn");
  assert.equal(purpose(afterTool(preset({ contextWindow: W, handoff: 10_000_000 }), TOP - 100)), "turn");

  const top = afterTool(preset({ contextWindow: W, handoff: 10_000_000 }), TOP);
  assert.equal(purpose(top), "handoff");
  reply(top, assistant({ usage: 10, text: "交接说明" }));
  assert.equal(top.p.segment.seq, 2);
  assert.equal(purpose(top), "turn");
});

test("交接以后的检查也用较低的阈值：handoff 低到放不下固定部分，一份交接说明就报交接失败", () => {
  const base = preset({ contextWindow: W });
  const pr = { ...base, handoff: fixedTokens(base) + 1 };
  assert.equal(startError(pr) === null, false, "这样的预设本来过不了启动检查，这里只测纯函数层");
  const w = world(pr);
  feed(w, userInput("你好"), env(0));
  assert.equal(w.p.phase.tag === "awaitingModel" && w.p.phase.purpose, "handoff");
  reply(w, assistant({ usage: 1, text: "交接说明：目标、进展、下一步。" }));
  assert.equal(w.p.segment.seq, 1);
  const ended = w.p.phase.tag === "idle" ? w.p.phase.ended : undefined;
  assert.ok(typeof ended === "object" && ended.error.startsWith("交接失败：新段一开头就到阈值"), JSON.stringify(ended));
  assert.match(typeof ended === "object" ? ended.error : "", new RegExp(`/ ${pr.handoff} token）$`));
});
