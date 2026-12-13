// D103：换段时新段第一条带上旧段的简略视图。规格见 .knowledge/kb-kernel.md 的“旧段的简略视图”。
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { BRIEF_END, BRIEF_HEADER, CARRY_HEADER, HANDOFF_FINAL, HANDOFF_HEADER, LEGACY_HANDOFF_HEADER, USERS_TITLE } from "../../src/kernel/context.ts";
import { BRIEF_FIXED_BYTES, briefBlock, briefLines } from "../../src/kernel/brief.ts";
import { BYTES_PER_TOKEN, HANDOFF_REQUEST_MAX_BYTES, MESSAGE_MAX_BYTES, nearLine, newSegmentUsed, utf8Bytes } from "../../src/kernel/derive.ts";
import { fork } from "../../src/kernel/decide.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Letter, Message } from "../../src/kernel/types.ts";
import { assistant as baseAssistant, call, current, deepFreeze, env, feed, letter, letterInput, preset, reply, textOf, toolDone, userInput, world } from "./helpers.ts";
import type { World } from "./helpers.ts";

/** 这个文件里写了思考的助手消息，默认是明文来源（DeepSeek 一类：api openai-completions，签名是裸字段名）；加密来源的在 D115 的测试里单造。 */
const assistant = (s: Parameters<typeof baseAssistant>[0]): AssistantMessage => {
  const m = baseAssistant(s);
  return s.thinking === undefined ? m : ({ ...m, api: "openai-completions", content: m.content.map((c) => (c.type === "thinking" ? { ...c, thinkingSignature: "reasoning_content" } : c)) } as AssistantMessage);
};

const P = preset({ contextWindow: 100_000 });
const marked = (text: string): Letter => ({ ...letter(text), handoff: true });

/** 模型调 handoff 工具、写交接说明：换到下一段。 */
function handoff(w: World, note: string): void {
  reply(w, assistant({ usage: 1000, calls: [call("h", "handoff", {})] }));
  toolDone(w, "ok");
  reply(w, assistant({ usage: 1000, text: note }));
}

/** 一次 bash 调用和它的成功结果。 */
function bash(w: World, command: string, out = "ok"): void {
  reply(w, assistant({ usage: 1000, calls: [call("c", "bash", { command })] }));
  toolDone(w, out);
}

type FirstTau = { letters: { at?: [number, number] }[]; brief?: [number, number]; note?: [number, number] };
const firstOf = (w: World): { text: string; tau: FirstTau } => {
  const m = current(w)[0]!;
  return { text: textOf(m), tau: (m as unknown as { tau: FirstTau }).tau };
};

/** 第一条里的简略视图那一块的内容行（以 [ 开头）。 */
/** 第一条里两个块（用户原话块、简略视图）的字节数：它们不占第一条的上限（D116）。 */
const prefixBytes = (text: string, tau: FirstTau): number => utf8Bytes(text.slice(0, tau.note![0] - HANDOFF_HEADER.length));
const linesOf = (text: string): string[] => text.split("\n").filter((l) => l.startsWith("["));

describe("D103 简略视图：位置", () => {
  test("用户原话块之后、交接说明之前、CARRY_HEADER 之前，tau.brief 框住 BRIEF_HEADER 到 BRIEF_END；tau.note 框住说明正文", () => {
    const w = world(P);
    feed(w, userInput("做重构"));
    reply(w, assistant({ usage: 1000, text: "好" }));
    feed(w, letterInput(marked("稍后处理这个")));
    reply(w, assistant({ usage: 1000, text: "说明一" }));
    const { text, tau } = firstOf(w);
    assert.ok(text.startsWith(USERS_TITLE), "第一块是用户的原话");
    const [a, b] = tau.brief!;
    assert.equal(a, text.indexOf(BRIEF_HEADER));
    assert.ok(text.slice(a, b).startsWith(BRIEF_HEADER));
    assert.ok(text.slice(a, b).endsWith(BRIEF_END));
    assert.equal(text.slice(b, b + 2 + HANDOFF_HEADER.length), "\n\n" + HANDOFF_HEADER);
    assert.equal(text.slice(...tau.note!), "说明一");
    assert.equal(text.slice(tau.note![1], tau.note![1] + 2 + CARRY_HEADER.length), "\n\n" + CARRY_HEADER);
    assert.ok(text.endsWith("\n\n" + HANDOFF_FINAL));
    const at = tau.letters[0]!.at!;
    assert.equal(text.slice(at[0], at[1]), "稍后处理这个");
    assert.doesNotMatch(text.slice(a, b), /用户：|原文见上/);
    assert.ok(text.slice(0, a).includes("[1:0] 用户：做重构"));
    assert.ok(text.slice(a, b).includes("[1:1] 回复：好"));
  });

  test("没有带过去的信时，这一块在说明前面，tau 有 brief 和 note", () => {
    const w = world(P);
    feed(w, userInput("任务"));
    bash(w, "make");
    handoff(w, "说明");
    const { text, tau } = firstOf(w);
    assert.equal(text.slice(tau.brief![1]), "\n\n" + HANDOFF_HEADER + "说明\n\n" + HANDOFF_FINAL);
    assert.equal(text.slice(...tau.note!), "说明");
  });
});

describe("D103 简略视图：预算", () => {
  const carriedOverhead = utf8Bytes(`\n\n${CARRY_HEADER}\n\n`);
  /** 带过去的信：整条第一条的字节数是 total。 */
  function withCarried(total: number): World {
    const w = world(P);
    feed(w, userInput("你好"));
    reply(w, assistant({ usage: 1000, text: "好" }));
    const n = total - utf8Bytes(HANDOFF_HEADER + "说明") - carriedOverhead - utf8Bytes("\n\n" + HANDOFF_FINAL);
    feed(w, letterInput(marked("x".repeat(n))));
    reply(w, assistant({ usage: 1000, text: "说明" }));
    return w;
  }

  test("带过去的信很长：放得下时第一条不被截，at 能截出原文", () => {
    const w = withCarried(MESSAGE_MAX_BYTES - BRIEF_FIXED_BYTES - 400);
    const { text, tau } = firstOf(w);
    assert.ok(tau.brief, "有这一块");
    assert.ok(utf8Bytes(text) <= MESSAGE_MAX_BYTES + prefixBytes(text, tau));
    assert.ok(!text.includes("中间省略"));
    const at = tau.letters[0]!.at!;
    assert.equal(text.slice(at[0], at[1]), "x".repeat(at[1] - at[0]));
    assert.ok(at[1] - at[0] > 30_000);
  });

  test("第一条自己刚好放得下 32 KiB：块照写，不被截（块不占这 32 KiB）", () => {
    const w = withCarried(MESSAGE_MAX_BYTES - 5);
    const { text, tau } = firstOf(w);
    assert.ok(tau.brief && text.includes(BRIEF_HEADER), "room 只决定写不写，不限块的大小");
    assert.ok(!text.includes("中间省略"));
    const at = tau.letters[0]!.at!;
    assert.equal(text.slice(at[0], at[1]), "x".repeat(at[1] - at[0]));
  });

  test("第一条自己已经超过 32 KiB（room 为负）：两个块都不写，tau.users 仍在", () => {
    const w = withCarried(MESSAGE_MAX_BYTES + 200);
    const { text, tau } = firstOf(w);
    assert.equal(tau.brief, undefined);
    assert.ok(!text.includes(BRIEF_HEADER));
    assert.ok(!text.includes(USERS_TITLE));
    assert.ok((current(w)[0] as { tau: { users?: unknown[] } }).tau.users!.length > 0);
  });

  test("交接说明很长：第一条不被截", () => {
    const w = world(P);
    feed(w, userInput("你好"));
    const note = "说".repeat(8000); // 24000 字节
    reply(w, assistant({ usage: 1000, text: "好" }));
    feed(w, letterInput(marked("尾")));
    reply(w, assistant({ usage: 1000, text: note }));
    const { text, tau } = firstOf(w);
    assert.ok(utf8Bytes(text) <= MESSAGE_MAX_BYTES + prefixBytes(text, tau));
    assert.ok(!text.includes("中间省略"));
    const at = tau.letters[0]!.at!;
    assert.equal(text.slice(at[0], at[1]), "尾");
  });

  test("整块（含前面的空行）不超过新段离阈值剩下空间的一半", () => {
    const small = preset({ contextWindow: 50_000 });
    const w = world(small);
    const note = "说".repeat(5000);
    feed(w, userInput("任务"));
    for (let i = 0; i < 200; i++) {
      reply(w, assistant({ usage: 1000, calls: [call("c", "bash", { command: `make ${i}` })] }));
      toolDone(w, "报错".repeat(30), env(0), true);
    }
    handoff(w, note);
    const { text, tau } = firstOf(w);
    // 除了简略视图，第一条的其余部分（用户原话块、说明、最后一行）先算；简略视图取剩下空间的一半。
    const probe: Message = { role: "user", content: text.slice(0, tau.brief![0]) + text.slice(tau.brief![1] + 2), timestamp: 0 };
    const { used } = newSegmentUsed(w.p, "", probe);
    const half = Math.floor((nearLine(small) - used) / 2) * BYTES_PER_TOKEN;
    const block = text.slice(tau.brief![0], tau.brief![1]);
    const whole = utf8Bytes("\n\n" + block);
    assert.ok(half < 16 * 1024, "这一项是最小的");
    assert.ok(whole <= half, `${whole} <= ${half}`);
    assert.ok(whole > half - 400, "取得很满");
    assert.match(block, /放不下，省略了 \d+ 行/);
  });

  test("离阈值很近：放不下固定文字加一行，不写这一块，新段不会立刻再换段", () => {
    const small = preset({ contextWindow: 40_000 });
    const w = world(small);
    feed(w, userInput("任务"));
    for (let i = 0; i < 20; i++) bash(w, `echo ${i}`);
    const proc = w.p;
    const usedFor = (n: number) => newSegmentUsed(proc, "", { role: "user", content: HANDOFF_HEADER + "说".repeat(n) + "\n\n" + HANDOFF_FINAL, timestamp: 0 }).used;
    let n = 1;
    while (usedFor(n + 1) < nearLine(small) - 60) n++;
    const half = Math.floor((nearLine(small) - usedFor(n)) / 2) * BYTES_PER_TOKEN;
    assert.ok(half < BRIEF_FIXED_BYTES + 20, `半数 ${half} 放不下固定文字加一行`);
    handoff(w, "说".repeat(n));
    const { text, tau } = firstOf(w);
    assert.equal(tau.brief, undefined);
    assert.ok(!text.includes(BRIEF_HEADER));
    assert.equal(w.p.segment.seq, 2);
    assert.ok(w.p.phase.tag === "awaitingModel" && w.p.phase.purpose === "turn", "第一次 continueTurn 不换段");
  });
});

describe("换段不是重放操作流水账", () => {
  test("只留最近几步操作和失败线索；成功回执、换段动作、纯读取不占行", () => {
    const w = world(P);
    feed(w, userInput("请检查"));
    reply(w, assistant({ usage: 1000, calls: [call("f", "bash", { command: "check" })] }));
    toolDone(w, "关键失败\n[退出码 1]", env(0), true);
    for (let i = 0; i < 50; i++) bash(w, `run-${i}`);
    for (const [name, args] of [["self", {}], ["Memory_Get", { key: "k" }], ["read", { path: "x" }]] as const) {
      reply(w, assistant({ usage: 1000, calls: [call("c", name, args)] }));
      toolDone(w, "无用回执");
    }
    handoff(w, "下一步");
    const { text, tau } = firstOf(w);
    const block = text.slice(...tau.brief!);
    assert.match(block, /✗ bash check：\[退出码 1\] 关键失败/);
    assert.doesNotMatch(block, /无用回执|self|Memory_Get|read x|handoff|原文见上/);
    assert.match(block, /run-49/);
    assert.ok(linesOf(block).length <= 4, `不拿流水账填满预算：${linesOf(block).length}`);
  });

  test("大量派工：进程编号和未显示的来信各留最近三个，不用回执挤掉结论", () => {
    const seg: Message[] = [];
    for (let k = 1; k <= 20; k++) {
      seg.push(assistant({ usage: 1, calls: [call("s", "spawn", { preset: "worker" })] }), toolRes("spawn", `已建进程 p${k}。它这一轮结束时会给你回信。`));
    }
    seg.push(user("多封回信"), assistant({ usage: 1, text: "还缺一个验证" }));
    const hidden = Array.from({ length: 20 }, (_, k) => ({ seg: 1, i: 40, text: `结果${k + 1}`, from: `p${k + 1}` }));
    const lines = briefLines(seg, seg.length, 1, P, 16_000, hidden);
    assert.deepEqual(lines.filter((l) => l.includes("已建进程")).map((l) => l.split("已建进程 ")[1]), ["p18", "p19", "p20"]);
    assert.deepEqual(lines.slice(3, 6), [18, 19, 20].map((k) => `[1:40] 信（来自 p${k}）：结果${k}`));
    assert.equal(lines.at(-1), "[1:41] 回复：还缺一个验证");
  });

  test("升级时不转抄旧段里的空指针、旧交接、旧命令；只从结构化条目补原话", () => {
    const brief = [BRIEF_HEADER, "[1:0] 用户：（原文见上）", "[1:1] 信（来自 a）：（原文见上）", "[1:2] → bash old", "[2:0] 交接说明：旧进度", BRIEF_END].join("\n");
    const first: Message = { role: "user", content: brief, timestamp: 0, tau: { letters: [], handoff: true, brief: [0, brief.length], note: [0, 0] } };
    const seg = [first, assistant({ usage: 1, text: "保留结论" })];
    const lines = briefLines(seg, seg.length, 3, P, 16_000);
    assert.deepEqual(lines, ["[3:1] 回复：保留结论"]);
  });
});

describe("D103 简略视图：多段", () => {
  test("只有已显示的原话和换段动作，不写空块、不偏移交接说明", () => {
    const w = world(P);
    feed(w, userInput("任务"));
    handoff(w, "说明");
    const { text, tau } = firstOf(w);
    assert.equal(tau.brief, undefined);
    assert.ok(!text.includes(BRIEF_HEADER) && !text.includes(BRIEF_END));
    assert.equal(text.slice(...tau.note!), "说明");
  });

  test("连续换段：只带本段的最近操作，原话不重复，不滚存更早的工具和交接", () => {
    const w = world(P);
    feed(w, userInput("任务一"));
    for (let s = 1; s <= 3; s++) {
      for (let i = 0; i < 100; i++) bash(w, `echo s${s}-${i} ${"z".repeat(90)}`);
      handoff(w, `说明${s}`);
      const { text } = firstOf(w);
      assert.equal(text.split(BRIEF_HEADER).length, 2, "BRIEF_HEADER 只一个");
      assert.equal(text.split(BRIEF_END).length, 2);
      const lines = linesOf(text);
      assert.equal(new Set(lines).size, lines.length, "每行只出现一次");
      assert.doesNotMatch(text, /原文见上|交接说明：/);
      if (s < 3) reply(w, assistant({ usage: 1000, text: "好" })), feed(w, userInput(`再来${s}`));
    }
    const { text } = firstOf(w);
    assert.ok(text.includes("[1:0] 用户：任务一"));
    const tools = linesOf(text).filter((l) => l.includes(" bash echo "));
    assert.deepEqual(tools.map((l) => /echo (s\d+-\d+)/.exec(l)![1]), ["s3-97", "s3-98", "s3-99"]);
  });

  test("从带着这一块的段 fork，新进程的第 1 段换段时不带那些行", () => {
    const w = world(P);
    feed(w, userInput("任务"));
    bash(w, "echo SOURCE_MARK");
    handoff(w, "说明一");
    reply(w, assistant({ usage: 1000, text: "好" }));
    assert.ok(firstOf(w).text.includes("SOURCE_MARK"));
    const r = fork("f1", deepFreeze(w.p), current(w), undefined, 99);
    const f: World = { p: r.process, segments: new Map([[1, r.messages]]) };
    feed(f, userInput("接着做"));
    handoff(f, "说明二");
    const { text } = firstOf(f);
    assert.ok(!text.includes("SOURCE_MARK"));
    assert.ok(!text.includes("说明一"));
  });
});

describe("D103 简略视图：取法", () => {
  test("第一封信很早、后面大量工具调用时，仍有原话和最近的工具", () => {
    const w = world(P);
    feed(w, userInput("最早的任务"));
    for (let i = 0; i < 200; i++) bash(w, `echo ${i} ${"q".repeat(90)}`);
    handoff(w, "说明");
    const { text } = firstOf(w);
    assert.ok(text.includes("[1:0] 用户：最早的任务"));
    assert.ok(!text.includes("echo 0 "), "最早的工具行被挤掉");
    assert.ok(text.includes("echo 199 "));
  });

  test("工具调用 ID 全是空串：结果按位置配对", () => {
    const w = world(P);
    feed(w, userInput("任务"));
    reply(w, assistant({ usage: 1000, calls: [call("", "bash", { command: "echo A" }), call("", "read", { path: "b.ts" })] }));
    toolDone(w, "A");
    toolDone(w, "没有这个文件", env(0), true);
    handoff(w, "说明");
    const lines = linesOf(firstOf(w).text);
    assert.ok(lines.includes("[1:1] → bash echo A"), lines.join("\n"));
    assert.ok(!lines.some((l) => l.startsWith("[1:2]")), "成功的库外工具不出行");
    assert.ok(lines.includes("[1:3] ✗ read b.ts：没有这个文件"), lines.join("\n"));
  });

  test("失败的 bash：行里有退出码和它前面那一行", () => {
    const w = world(P);
    feed(w, userInput("任务"));
    bash(w, "make");
    reply(w, assistant({ usage: 1000, calls: [call("c", "bash", { command: "false" })] }));
    toolDone(w, "开头\n中间\n最后一行报错\n[退出码 1]", env(0), true);
    handoff(w, "说明");
    assert.ok(linesOf(firstOf(w).text).includes("[1:4] ✗ bash false：[退出码 1] 开头 … 最后一行报错"));
  });

  test("成功的 spawn 只带第一句，用来查新进程", () => {
    const w = world(P);
    feed(w, userInput("任务"));
    reply(w, assistant({ usage: 1000, calls: [call("c", "spawn", { preset: "worker", text: "去做" })] }));
    toolDone(w, "新进程 ab12cd。其余\n第二行");
    handoff(w, "说明");
    assert.ok(linesOf(firstOf(w).text).includes("[1:2] spawn worker → 新进程 ab12cd"));
  });

  test("末尾的“注：”行不进简略视图：退出码和最后一行还是对的（D109）", () => {
    const w = world(P);
    feed(w, userInput("任务"));
    reply(w, assistant({ usage: 1000, calls: [call("c", "bash", { command: "false", description: "x" })] }));
    toolDone(w, "开头\n最后一行报错\n[退出码 1]\n注：没用上参数 description。", env(0), true);
    handoff(w, "说明");
    assert.ok(linesOf(firstOf(w).text).includes("[1:2] ✗ bash false：[退出码 1] 开头 … 最后一行报错"));
  });

  test("库内工具写成别的写法：连同成功回执一起跳过（D109）", () => {
    const w = world(P);
    feed(w, userInput("任务"));
    reply(w, assistant({ usage: 1000, calls: [call("c", "Memory_Get", { key: "k" })] }));
    toolDone(w, "键 k 不存在。\n注：工具名 \"Memory_Get\" 当作 memory_get。");
    handoff(w, "说明");
    assert.doesNotMatch(firstOf(w).text, /Memory_Get|键 k 不存在/);
  });

  test("回归：最早的任务之后 80 次失败的 bash，任务仍在（失败行不进第一遍）", () => {
    const w = world(P);
    feed(w, userInput("最早的任务：把 X 模块重构成 Y"));
    for (let i = 0; i < 80; i++) {
      reply(w, assistant({ usage: 1000, calls: [call("c", "bash", { command: `make ${i} ${"m".repeat(90)}` })] }));
      toolDone(w, `${"a".repeat(100)}\n${"b".repeat(100)}\n[退出码 1]`, env(0), true);
    }
    handoff(w, "说明");
    const text = firstOf(w).text;
    assert.ok(text.includes("[1:0] 用户：最早的任务：把 X 模块重构成 Y"));
    assert.match(text, /放不下，省略了 \d+ 行/);
  });

  test("新行放不下时继续挑能放下的线索，按字节恰好够的行不丢", () => {
    const short = "[1:1] ✗ 验证失败";
    const lines = [short, `[1:2] 助手：${"🧭".repeat(30)}`];
    const cost = utf8Bytes(short) + 1;
    assert.deepEqual(linesOf(briefBlock(lines, cost)), [short]);
    assert.equal(briefBlock(lines, cost - 1), "");
  });

  test("回归：一行比一半预算大、不到两倍时，这一块不是空的（第二遍补上第一遍没放下的）", () => {
    const line = `[1:0] 用户：${"字".repeat(95)}`;
    assert.ok(utf8Bytes(line) > 280 && utf8Bytes(line) <= 300);
    const budget = utf8Bytes(line) + 1 + 100;
    assert.ok(budget < 2 * (utf8Bytes(line) + 1));
    const block = briefBlock([line], budget);
    assert.ok(block.includes(line));
  });
});

const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });
const toolRes = (name: string, text: string, isError = false): Message => ({ role: "toolResult", toolCallId: "c", toolName: name, content: [{ type: "text", text }], isError, timestamp: 0 });
const linesFor = (seg: Message[], budget = 16_000): string[] => briefLines(seg, seg.length, 1, P, budget);
const thinkPart = (line: string): string => /推理：(.*?)(?: 助手：| → |$)/.exec(line)![1]!;

describe("D114 简略视图：助手行", () => {
  test("带调用的消息：思考、助手、调用依次写在一行里", () => {
    const seg = [user("任务"), assistant({ usage: 1, thinking: "先看\n日志", text: "我来看", calls: [call("c", "bash", { command: "ls" })] }), toolRes("bash", "ok")];
    assert.deepEqual(linesFor(seg), ["[1:1] 推理：先看 日志 助手：我来看 → bash ls"]);
  });

  test("没有的部分不写；回复写“回复：”，不写思考；没有文字不出行；redacted 的思考不要", () => {
    const redacted = { ...assistant({ usage: 1, calls: [call("c", "bash", { command: "ls" })] }), content: [{ type: "thinking" as const, thinking: "秘密", redacted: true }, call("c", "bash", { command: "ls" })] };
    const seg = [user("任务"), redacted, toolRes("bash", "ok"), assistant({ usage: 1, thinking: "不该出现", text: "做完了" }), assistant({ usage: 1, thinking: "只有思考" })];
    assert.deepEqual(linesFor(seg), ["[1:1] → bash ls", "[1:3] 回复：做完了"]);
  });

  test("加密的思考：密文只在签名里，不进视图，也不占“最近的”名额", () => {
    // pi-ai 的存法：OpenAI Responses、Bedrock、Gemini 没有摘要时正文是空串，密文在 thinkingSignature；Anthropic 的 redacted_thinking 正文是占位文字，带 redacted。
    const secret = "gAAAAB" + "x".repeat(4000);
    const encrypted = (cmd: string) => ({ ...assistant({ usage: 1, calls: [call("c", "bash", { command: cmd })] }), content: [{ type: "thinking" as const, thinking: "", thinkingSignature: secret }, call("c", "bash", { command: cmd })] });
    const placeholder = { ...assistant({ usage: 1, calls: [call("c", "bash", { command: "pwd" })] }), content: [{ type: "thinking" as const, thinking: "[Reasoning redacted]", thinkingSignature: secret, redacted: true }, call("c", "bash", { command: "pwd" })] };
    const readable = assistant({ usage: 1, thinking: "读".repeat(300), calls: [call("c", "bash", { command: "ls" })] });
    const seg = [user("任务"), readable, toolRes("bash", "ok"), encrypted("make"), toolRes("bash", "ok"), placeholder, toolRes("bash", "ok"), encrypted("make test"), toolRes("bash", "ok")];
    const lines = linesFor(seg, 4000);
    assert.deepEqual(lines.slice(1), ["[1:3] → bash make", "[1:5] → bash pwd", "[1:7] → bash make test"]);
    assert.ok(!lines.some((l) => l.includes("gAAAAB") || l.includes("Reasoning redacted")));
    assert.ok(utf8Bytes(thinkPart(lines[0]!)) > 240, "可读的那条仍按“最近的”给 1 KiB");
  });

  test("回复按 LINE_MAX_BYTES 截，带调用的助手行不截", () => {
    const reply1 = linesFor([assistant({ usage: 1, text: "字".repeat(300) })])[0]!;
    assert.equal(utf8Bytes(reply1) <= 300, true);
    assert.ok(reply1.endsWith("…"));
    const long = linesFor([assistant({ usage: 1, thinking: "字".repeat(2000), calls: [call("c", "bash", { command: "ls" })] })])[0]!;
    assert.ok(utf8Bytes(long) > 300);
  });

  test("思考超长：取开头一半和结尾一半，中间 …；其余的 240 字节", () => {
    const seg = [assistant({ usage: 1, thinking: `${"头".repeat(200)}${"尾".repeat(200)}`, calls: [call("c", "bash", { command: "ls" })] })];
    const lines = linesFor(seg, 0); // 预算 0：没有“最近的”，都按 240
    const t = thinkPart(lines[0]!);
    assert.ok(utf8Bytes(t) <= 240 && utf8Bytes(t) > 220, `${utf8Bytes(t)}`);
    assert.match(t, /^头+ … 尾+$/);
  });

  test("最近的思考 1 KiB，更早的 240；累计上限随预算变", () => {
    const step = (i: number): Message[] => [assistant({ usage: 1, thinking: `第${i}步${"字".repeat(500)}`, calls: [call("c", "bash", { command: `echo ${i}` })] }), toolRes("bash", "ok")];
    const seg = [user("任务"), ...[1, 2, 3, 4, 5, 6].flatMap(step)];
    const sizes = (budget: number) => linesFor(seg, budget).filter((l) => l.includes("推理：")).map((l) => utf8Bytes(thinkPart(l)));
    const big = sizes(16_000); // 上限 min(4096, 4000)：三条放得下，第四条放不下
    assert.deepEqual(big.map((n) => n > 1000), [false, false, false, true, true, true]);
    assert.ok(big.every((n) => n <= 1024));
    assert.ok(big.slice(0, 3).every((n) => n <= 240));
    assert.equal(sizes(8_000).filter((n) => n > 1000).length, 1, "上限 2000：一条");
    assert.equal(sizes(4_000).filter((n) => n > 1000).length, 0, "上限 1000：第一条放不下，就停");
    assert.equal(sizes(100_000).filter((n) => n > 1000).length, 3, "上限 4096，按整行算：每条 1 KiB 多一点，四条放不下");
  });

  test("参数开头去掉 cd <目录> && （含带引号、带空格的目录）；最多 3 个调用，多的写 +N", () => {
    const run = (command: string) => linesFor([assistant({ usage: 1, calls: [call("c", "bash", { command })] })])[0]!;
    assert.equal(run("cd /e/x && make test"), "[1:0] → bash make test");
    assert.equal(run('cd "E:/my dir/x" && make test'), "[1:0] → bash make test");
    assert.equal(run("cd 'E:/my dir' && git status"), "[1:0] → bash git status");
    assert.equal(run("echo cd /x && y"), "[1:0] → bash echo cd /x && y");
    const five = assistant({ usage: 1, calls: [1, 2, 3, 4, 5].map((i) => call("c", "bash", { command: `cd /x && echo ${i}` })) });
    assert.equal(linesFor([five])[0], "[1:0] → bash echo 1; bash echo 2; bash echo 3; +2");
  });

  test("失败行的参数开头也去掉 cd <目录> && ", () => {
    const seg = [assistant({ usage: 1, calls: [call("c", "bash", { command: "cd /x && false" })] }), toolRes("bash", "坏了\n[退出码 1]", true)];
    assert.equal(linesFor(seg)[0], "[1:1] ✗ bash false：[退出码 1] 坏了");
  });

  test("D115 加密来源的思考不进简略视图：Anthropic 密文签名、没有签名、签名不是裸字段名、api 不对", () => {
    const enc = (over: Record<string, unknown>, sig?: string): Message => {
      const m = baseAssistant({ usage: 1, thinking: "不该出现的摘要", text: "旁白", calls: [call("c", "bash", { command: "ls" })] });
      return { ...m, ...over, content: m.content.map((c) => (c.type === "thinking" && sig !== undefined ? { ...c, thinkingSignature: sig } : c)) } as Message;
    };
    const cipher = "EqQBCkYIBRgC" + "x".repeat(400);
    const seg = [user("任务"), enc({ api: "anthropic-messages" }, cipher), toolRes("bash", "ok"), enc({}), toolRes("bash", "ok"), enc({ api: "openai-completions" }, '{"id":"r1"}'), toolRes("bash", "ok"), enc({ api: "openai-responses" }, "reasoning_content"), toolRes("bash", "ok"), enc({ api: "openai-completions" })];
    const lines = linesFor(seg);
    assert.equal(lines.length, 5, lines.join(" | "));
    assert.ok(lines.every((l) => !l.includes("思考") && l.includes("助手：旁白 → bash ls")), lines.join(" | "));
  });

  test("D115 明文来源的思考照写；同一条消息里两种来源的块只写明文的", () => {
    const m = baseAssistant({ usage: 1, calls: [call("c", "bash", { command: "ls" })] });
    const mixed = { ...m, api: "openai-completions", content: [{ type: "thinking", thinking: "明文想法", thinkingSignature: "reasoning" }, { type: "thinking", thinking: "密文摘要", thinkingSignature: "gAAA+/=" }, ...m.content] } as Message;
    assert.deepEqual(linesFor([mixed]), ["[1:0] 推理：明文想法 → bash ls"]);
  });

  test("D115：更早的思考、推理和工具行不转抄；D116 以前只取人的话", () => {
    const old = ["[1:1] 思考：先回顾 助手：上一轮说… → bash npm test", "[1:3] 思考：" + "字".repeat(80) + " → 看完… 助手：旁白 → bash ls", `[1:5] 推理：${"字".repeat(200)} → bash ls`, "[1:7] → bash ls", "[1:8] 用户：早期约束", "[1:9] 信（来自 a）：要求"];
    const text = [LEGACY_HANDOFF_HEADER + "说明", "", BRIEF_HEADER, "（放不下，省略了 2 行。）", ...old, BRIEF_END].join("\n");
    const a = text.indexOf(BRIEF_HEADER);
    const first: Message = { role: "user", content: text, timestamp: 0, tau: { letters: [], handoff: true, brief: [a, text.length] } };
    assert.deepEqual(briefLines([first], 1, 2, P, 16_000), ["[1:8] 用户：早期约束", "[1:9] 信（来自 a）：要求"]);
  });

  test("D115 明文思考只留到下一段，不继续转抄", () => {
    const w = world(P);
    feed(w, userInput("任务"));
    reply(w, assistant({ usage: 1000, thinking: "字".repeat(2000), calls: [call("c", "bash", { command: "echo A" })] }));
    toolDone(w, "ok");
    handoff(w, "说明一");
    assert.ok(linesOf(firstOf(w).text).some((l) => l.startsWith("[1:1] 推理：")));
    for (const n of ["二", "三"]) {
      reply(w, assistant({ usage: 1000, text: "好" }));
      feed(w, userInput("再来"));
      handoff(w, `说明${n}`);
    }
    assert.doesNotMatch(firstOf(w).text, /推理：/);
  });

  test("D115 isPlainThinking 收紧：签名只认 reasoning_content、reasoning；模型 ID 像 claude、anthropic、gemini 的当加密", () => {
    const line = (model: string, sig: string): string[] => {
      const m = baseAssistant({ usage: 1, thinking: "想法", calls: [call("c", "bash", { command: "ls" })] });
      return linesFor([{ ...m, api: "openai-completions", model, content: m.content.map((c) => (c.type === "thinking" ? { ...c, thinkingSignature: sig } : c)) } as Message]);
    };
    assert.deepEqual(line("deepseek-v4", "reasoning_content"), ["[1:0] 推理：想法 → bash ls"]);
    assert.deepEqual(line("glm-5", "reasoning"), ["[1:0] 推理：想法 → bash ls"]);
    for (const [model, sig] of [["deepseek-v4", "reasoning_text"], ["claude-sonnet-4.5", "reasoning_content"], ["anthropic/claude-x", "reasoning"], ["Gemini-3-pro", "reasoning_content"]] as const) {
      assert.deepEqual(line(model, sig), ["[1:0] → bash ls"], `${model} ${sig}`);
    }
  });

  test("三条并行命令只保留到下一段，不转抄长行", () => {
    const w = world(P);
    feed(w, userInput("任务"));
    const arg = (c: string) => call(c, "bash", { command: c.repeat(100) });
    reply(w, assistant({ usage: 1000, calls: [arg("a"), arg("b"), arg("c")] }));
    toolDone(w, "ok");
    toolDone(w, "ok");
    toolDone(w, "ok");
    handoff(w, "说明一");
    const first = linesOf(firstOf(w).text).find((l) => l.startsWith("[1:1] "))!;
    assert.ok(utf8Bytes(first) > 300, `${utf8Bytes(first)}`);
    reply(w, assistant({ usage: 1000, text: "好" }));
    feed(w, userInput("再来"));
    handoff(w, "说明二");
    assert.ok(!linesOf(firstOf(w).text).some((l) => l.startsWith("[1:1] ")));
  });
});

describe("D114 简略视图：取法", () => {
  test("预算小时，最近的思考按整行算：前两遍填满以后，第三遍仍能留下最新的助手行", () => {
    for (const B of [3000, 4000, 5000]) {
      const seg: Message[] = [];
      for (let r = 0; r < 12; r++) {
        seg.push(user(`第${r}个问题 ${"问".repeat(40)}`));
        seg.push(assistant({ usage: 1, thinking: "想".repeat(Math.floor(B / 12) - 2), text: "我看看", calls: [1, 2, 3].map((i) => call(`c${i}`, "bash", { command: `cd /x && python tools/script_${i}.py --flag ${"a".repeat(60)}` })) }));
        for (const i of [1, 2, 3]) seg.push(toolRes("bash", "ok"));
        seg.push(assistant({ usage: 1, text: `第${r}轮结论 ${"答".repeat(80)}` }));
      }
      const block = briefBlock(briefLines(seg, seg.length, 2, P, B), B).split("\n");
      const newest = `[2:${seg.length - 5}] `;
      assert.ok(block.some((l) => l.startsWith(newest) && l.includes(" → bash ")), `budget ${B}：最新的助手行不在`);
    }
  });

  test("第二遍：预算紧时回复比工具行先留下", () => {
    const lines = ["[1:0] 用户：最早的任务"];
    for (let r = 0; r < 20; r++) {
      for (let k = 0; k < 3; k++) lines.push(`[1:${lines.length}] → bash ${"x".repeat(240)}`);
      lines.push(`[1:${lines.length}] 回复：第${r}轮结论`);
    }
    const block = briefBlock(lines, 3000);
    const got = block.split("\n");
    assert.equal(got.filter((l) => l.includes("回复：")).length, 20, "20 条回复都在");
    assert.ok(got.includes(lines[0]!));
    assert.ok(got.filter((l) => l.includes("→ bash")).length < 10, "工具行被挤掉了");
    assert.ok(utf8Bytes(block) <= 3000 + BRIEF_FIXED_BYTES);
    assert.match(block, /放不下，省略了 \d+ 行/);
  });

  test("后台任务的信：不写“用户：”，没有 log： 行，不进第一遍", () => {
    const w = world(P);
    feed(w, userInput("最早的人话"));
    reply(w, assistant({ usage: 1000, text: "好" }));
    for (let i = 0; i < 120; i++) {
      feed(w, letterInput(letter(`[后台任务 ab12c${i % 10}] 退出码 0\nlog：C:\\x\\y${i}.log\n结果 ${i} ${"数".repeat(40)}`)));
      reply(w, assistant({ usage: 1000, text: "知道了" }));
    }
    feed(w, userInput("收尾"));
    handoff(w, "说明");
    const { text } = firstOf(w);
    assert.ok(text.includes("[1:0] 用户：最早的人话"), "人话仍在");
    assert.match(text, /放不下，省略了 \d+ 行/);
    assert.ok(!text.includes("log："));
    assert.ok(!text.includes("用户：[后台任务"));
    assert.ok(/\[1:\d+\] \[后台任务 ab12c\d\] 退出码 0 结果 119 /.test(text), "最新的后台信在");
  });
});

test("HANDOFF_REQUEST_MAX_BYTES 是 618", () => {
  assert.equal(HANDOFF_REQUEST_MAX_BYTES, 618);
});

describe("D116 往下带：新旧两种第一条", () => {
  test("新格式：不抄旧说明和旧视图，后台任务的信照旧", () => {
    const users = [USERS_TITLE, "[1:0] 用户：原话一"].join("\n");
    const brief = [BRIEF_HEADER, "（放不下，省略了 1 行。）", "[1:0] 用户：（原文见上）", "[1:2] → bash ls", BRIEF_END].join("\n");
    const text = [users, "", brief, "", HANDOFF_HEADER + "新说明", "", HANDOFF_FINAL].join("\n");
    const a = text.indexOf(BRIEF_HEADER);
    const n = text.indexOf("新说明");
    const first: Message = { role: "user", content: text, timestamp: 0, tau: { letters: [], handoff: true, brief: [a, a + brief.length], note: [n, n + 3] } };
    const bg = "[后台任务 abc123] 退出码 0\nlog：x.txt";
    const seg = [first, user("二段的话"), user(bg)];
    assert.deepEqual(briefLines(seg, seg.length, 2, P, 16_000), ["[2:2] [后台任务 abc123] 退出码 0"]);
  });

  test("第一条被 clip 截过、note 和 brief 都丢了：不把原话块当说明", () => {
    const text = [USERS_TITLE, "[1:0] 用户：原话一"].join("\n");
    const first: Message = { role: "user", content: text, timestamp: 0, tau: { letters: [], handoff: true } };
    assert.deepEqual(briefLines([first], 1, 2, P, 16_000), []);
  });
});
