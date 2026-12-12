// 设计稿第 4.4 节：启动、收命令、处理一条输入，以及同步待办副作用表。
import { test } from "node:test";
import assert from "node:assert/strict";
import { start } from "../../src/kernel/decide.ts";
import { userLetter } from "../../src/kernel/types.ts";
import type { PresetSnapshot, ToolCall } from "../../src/kernel/types.ts";
import { buildContext, RESULT_OMITTED } from "../../src/kernel/context.ts";
import { contextUsed, handoffRequestMax, handoffThreshold } from "../../src/kernel/derive.ts";
import { createExecutor } from "../../src/executor/executor.ts";
import { loadProcess, loadSegment, tx } from "../../src/store/db.ts";
import { runInStore } from "../../src/store/instore.ts";
import { handleNext, send, startProcess } from "../../src/store/inputs.ts";
import { countReads, effectRows, fakeMemory, gated, mailbox, PRESET, reply, say, scripted, settle, tempDb, toolCall, use } from "./fixtures.ts";
import { plain, res } from "../plain.ts";
import { assertStoreInvariants } from "./invariants.ts";
import { stripTau } from "../kernel/helpers.ts";

test("启动进程：写入 idle 的进程记录，第一条消息进信箱；ID 重复时什么都不写", (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  startProcess(db, memory, "p1", PRESET, "你好", 5);
  const p = loadProcess(db, "p1");
  assert.deepEqual(p?.phase, { tag: "idle" });
  assert.equal(p?.createdAt, 5);
  assert.deepEqual(mailbox(db), [{ id: "p1", input: userLetter("你好") }]);
  assert.throws(() => startProcess(db, memory, "p1", PRESET, "再来", 6));
  assert.equal(mailbox(db).length, 1);
  assertStoreInvariants(db);
});

test("启动进程时冻结记忆视图；预设没有 memory 时不读记忆库", (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  memory.set(PRESET.id, "name", { value: "tau", brief: "名字", now: 0 }, null);
  startProcess(db, memory, "p1", PRESET, "a", 0);
  assert.equal(loadProcess(db, "p1")?.segment.memoryView, memory.view(PRESET.id));
  memory.calls.length = 0;
  startProcess(db, memory, "p2", { ...PRESET, id: "tmp", tools: ["read"] }, "b", 0);
  assert.equal(loadProcess(db, "p2")?.segment.memoryView, "");
  assert.deepEqual(memory.calls, []);
});

test("收命令：进程不存在时报错，什么都不写", (t) => {
  const db = tempDb(t);
  assert.throws(() => send(db, "nope", { kind: "stop" }), /没有这个进程/);
  assert.deepEqual(mailbox(db), []);
});

test("信箱空时 handleNext 返回 null", (t) => {
  assert.equal(handleNext(tempDb(t), fakeMemory(), 0), null);
});

test("用户消息：进入 awaitingModel，插入 pending 行，删除这条输入", (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  startProcess(db, memory, "p1", PRESET, "你好", 0);
  const h = handleNext(db, memory, 1);
  assert.equal(h?.process.phase.tag, "awaitingModel");
  assert.equal(h?.abort, null);
  assert.deepEqual(effectRows(db), [{ id: "p1", n: 1, status: "pending" }]);
  assert.deepEqual(mailbox(db), []);
  assert.deepEqual(stripTau(loadSegment(db, h!.process)), [{ role: "user", content: "你好", timestamp: 1 }]);
  assertStoreInvariants(db);
});

test("库外工具：插入 pending 行", async (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  const exec = createExecutor(db, scripted([use(toolCall("c1", "read", { path: "a" }))]));
  startProcess(db, memory, "p1", PRESET, "读 a", 0);
  handleNext(db, memory, 0);
  await exec.startNext();
  assert.equal(handleNext(db, memory, 0)?.process.phase.tag, "awaitingTool");
  assert.deepEqual(effectRows(db), [{ id: "p1", n: 2, status: "pending" }]);
  assertStoreInvariants(db);
});

test("库内工具：在同一个事务里执行，结果进信箱，不进副作用表", async (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  const exec = createExecutor(db, scripted([use(toolCall("c1", "memory_set", { key: "k", value: "v", brief: "摘要" })), say("好了")]));
  startProcess(db, memory, "p1", PRESET, "记住", 0);
  handleNext(db, memory, 0);
  await exec.startNext();
  handleNext(db, memory, 0);
  assert.deepEqual(effectRows(db), []);
  assert.deepEqual(mailbox(db), [{ id: "p1", input: { kind: "toolResult", n: 2, outcome: { status: "ok", content: res("已写入 k，版本 1。") } } }]);
  assert.deepEqual(memory.get(PRESET.id, "k"), { value: "v", brief: "摘要", updated: 0, version: 1 });
  assertStoreInvariants(db);
  await settle(db, memory, exec);
  assert.deepEqual(loadProcess(db, "p1")?.phase, { tag: "idle", ended: "done" });
  assert.deepEqual(memory.calls.filter((c) => c === "set"), ["set"]);
});

test("不认识的工具、预设里没有的工具：错误结果在事务里直接进信箱", async (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  const exec = createExecutor(db, scripted([use(toolCall("c1", "bash", { command: "ls" }), toolCall("c2", "nope")), say("好")]));
  startProcess(db, memory, "p1", PRESET, "跑", 0);
  handleNext(db, memory, 0);
  await exec.startNext();
  handleNext(db, memory, 0);
  assert.deepEqual(effectRows(db), []);
  const [first] = mailbox(db);
  assert.equal(first?.input.kind === "toolResult" && first.input.outcome.status === "ok" && first.input.outcome.content.isError, true);
  assertStoreInvariants(db);
  await settle(db, memory, exec);
  const results = loadSegment(db, loadProcess(db, "p1")!).filter((m) => m.role === "toolResult");
  const available = "read、memory_get、memory_set、memory_edit、memory_delete、self、handoff";
  const LIST_TAIL = "工具名要从这里照抄，一字不差。列表外的工具都调不通，不要再调用它。要结束这一轮或者提问，直接写回复，不调用工具。";
  assert.deepEqual(results.map((m) => [m.toolCallId, m.isError, m.content[0]?.type === "text" && m.content[0].text]), [
    ["c1", true, `工具 "bash" 不存在，或者预设里没有它。可用的工具：${available}。${LIST_TAIL}`],
    ["c2", true, `工具 "nope" 不存在，或者预设里没有它。可用的工具：${available}。${LIST_TAIL}`],
  ]);
});

test("停止：删掉 pending 行时不用中止；删掉 running 行时返回它的编号", (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  const exec = createExecutor(db, gated(() => say("好"), () => res("")));
  startProcess(db, memory, "p1", PRESET, "a", 0);
  handleNext(db, memory, 0);
  send(db, "p1", { kind: "stop" });
  assert.equal(handleNext(db, memory, 0)?.abort, null);
  assert.deepEqual(effectRows(db), []);
  assert.deepEqual(loadProcess(db, "p1")?.phase, { tag: "idle", ended: "stopped" });

  startProcess(db, memory, "p2", PRESET, "b", 0);
  handleNext(db, memory, 0);
  void exec.startNext();
  send(db, "p2", { kind: "stop" });
  assert.equal(handleNext(db, memory, 0)?.abort, 1);
  assert.deepEqual(effectRows(db), []);
  assertStoreInvariants(db);
});

test("运行中收到用户消息：在等的编号不变，副作用表不动", (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  const exec = createExecutor(db, gated(() => say("好"), () => res("")));
  startProcess(db, memory, "p1", PRESET, "a", 0);
  handleNext(db, memory, 0);
  void exec.startNext();
  send(db, "p1", userLetter("再说一句"));
  const h = handleNext(db, memory, 0);
  assert.equal(h?.abort, null);
  assert.deepEqual(h?.process.phase, { tag: "awaitingModel", purpose: "turn", turn: { steps: 1, queued: [userLetter("再说一句").letter], hops: 0, replyTo: [] } });
  assert.deepEqual(effectRows(db), [{ id: "p1", n: 1, status: "running" }]);
  assertStoreInvariants(db);
});

test("self：投影写成文字，带本地时间、时区和运行中的兄弟进程", async (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  const actions = gated((job) => (job.process.id === "p2" ? use(toolCall("c1", "self")) : say("好")), () => res(""));
  const exec = createExecutor(db, actions);
  startProcess(db, memory, "p1", PRESET, "a", 0);
  startProcess(db, memory, "p2", PRESET, "b", 60_000);
  handleNext(db, memory, 0);
  handleNext(db, memory, 0);
  const done = [exec.startNext(), exec.startNext()];
  actions.gates.find((g) => g.job.process.id === "p2")?.finish();
  await done[1 - actions.gates.findIndex((g) => g.job.process.id === "p1")];
  handleNext(db, memory, 3_725_000);
  const [result] = mailbox(db);
  assert.ok(result?.input.kind === "toolResult" && result.input.outcome.status === "ok");
  const text = plain(result.input.outcome.content).text;
  assert.match(text, new RegExp(`（${Intl.DateTimeFormat().resolvedOptions().timeZone}）`));
  assert.match(text, /进程：p2，预设 helper，记忆 helper，模型 faux\/model-1，已运行 1 小时 1 分/);
  assert.match(text, /阶段：等工具结果，本轮第 1 步/);
  assert.match(text, /工作段：第 1 段/);
  assert.match(text, /- p1：等模型回复，本轮第 1 步，排队消息 0 条，已运行 1 小时 2 分/);
});

test("handoff：在处理输入的事务里执行，结果不是错误；安全点并入排队的信，换段把它带到新段", async (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  const exec = createExecutor(db, scripted([use(toolCall("h1", "handoff")), say("交接说明"), say("好")]));
  startProcess(db, memory, "p1", PRESET, "开始", 0);
  handleNext(db, memory, 0);
  await exec.startNext(); // 模型回复：调用 handoff
  send(db, "p1", userLetter("插话"));
  // 处理模型回复的事务里就执行了 handoff：不经执行器，没有 effects 行，结果已经在信箱里。
  handleNext(db, memory, 1);
  assert.deepEqual(effectRows(db), []);
  const [result, ...rest] = mailbox(db);
  assert.ok(result?.input.kind === "letter", "信在前");
  const toolResult = rest[0]?.input;
  assert.ok(toolResult?.kind === "toolResult" && toolResult.outcome.status === "ok");
  assert.deepEqual(plain(toolResult.outcome.content), { text: "将在这批工具结果之后换段。", isError: false });
  handleNext(db, memory, 2); // 信：排队
  const h = handleNext(db, memory, 3); // 工具结果：安全点并入，换段
  assert.ok(h?.process.phase.tag === "awaitingModel" && h.process.phase.purpose === "handoff");
  assert.deepEqual(loadSegment(db, h.process).slice(-2).map((m) => m.role), ["toolResult", "user"]);
  assert.deepEqual(effectRows(db), [{ id: "p1", n: h.process.lastEffect, status: "pending" }]);
  assertStoreInvariants(db);
  await settle(db, memory, exec);
  const p = loadProcess(db, "p1");
  assert.equal(p?.segment.seq, 2);
  assert.deepEqual(p?.phase, { tag: "idle", ended: "done" });
  const first = loadSegment(db, p!)[0];
  assert.ok(first?.role === "user" && typeof first.content === "string" && first.content.includes("插话"));
  assertStoreInvariants(db);
});

test("记忆工具：读、写、冲突时带最新值、删除、参数错误", (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  const p = start("p1", PRESET, { now: 0, memoryView: "" });
  const run = (name: string, args: Parameters<typeof toolCall>[2]) => plain(runInStore(db, memory, p, [], toolCall("c", name, args), 0));
  assert.deepEqual(run("memory_get", { key: "k" }), { text: "键 k 不存在。", isError: false });
  assert.deepEqual(run("memory_set", { key: "k", value: "1", brief: "甲" }), { text: "已写入 k，版本 1。", isError: false });
  assert.deepEqual(run("memory_set", { key: "k", value: "2", brief: "乙" }), { text: "版本冲突，没有写入。现在的值是 k（版本 1，更新 1970-01-01）：\n摘要：甲\n1\n要覆盖，带 version=1 再写一次。", isError: true });
  assert.deepEqual(run("memory_set", { key: "k", value: "2", brief: "乙", version: 1 }), { text: "已写入 k，版本 2。", isError: false });
  assert.deepEqual(run("memory_get", { key: "k" }), { text: "k（版本 2，更新 1970-01-01）：\n摘要：乙\n2", isError: false });
  assert.equal(run("memory_delete", { key: "k", version: 1 }).isError, true);
  assert.deepEqual(run("memory_delete", { key: "k", version: 2 }), { text: "已删除 k。", isError: false });
  // 新键：version 0 和负数当没带（D86）；带正整数也当没带，照样新建，结果说明没看 version（D107）。删一个不存在的键的文字不变。
  const NOTE = "\n注：键 k 原来不存在，当新建写，没看 version。";
  assert.deepEqual(run("memory_set", { key: "k", value: "3", brief: "丙", version: 2 }), { text: "已写入 k，版本 3。" + NOTE, isError: false }, "新键带正整数：新建，带说明");
  assert.equal(run("memory_get", { key: "k" }).text, "k（版本 3，更新 1970-01-01）：\n摘要：丙\n3");
  assert.equal(run("memory_set", { key: "k", value: "8", brief: "己", version: 99 }).isError, true, "已有键带错的正整数：照旧冲突");
  assert.equal(run("memory_get", { key: "k" }).text, "k（版本 3，更新 1970-01-01）：\n摘要：丙\n3", "冲突没有覆盖");
  // 0 只代表“新键”：已有的键带 0 照样冲突，不覆盖。
  assert.deepEqual(run("memory_set", { key: "k", value: "9", brief: "戊", version: 0 }), { text: "版本冲突，没有写入。现在的值是 k（版本 3，更新 1970-01-01）：\n摘要：丙\n3\n要覆盖，带 version=3 再写一次。", isError: true });
  assert.deepEqual(run("memory_delete", { key: "k", version: 1 }), { text: "版本冲突，没有写入。现在的值是 k（版本 3，更新 1970-01-01）：\n摘要：丙\n3\n要删，带 version=3 再删一次。", isError: true });
  assert.deepEqual(run("memory_delete", { key: "k", version: 3 }), { text: "已删除 k。", isError: false });
  assert.deepEqual(run("memory_delete", { key: "k", version: 3 }), { text: "键 k 本来就不存在，不用删。", isError: false });
  assert.deepEqual(run("memory_set", { key: "k", value: "4", brief: "丁", version: -1 }), { text: "已写入 k，版本 4。", isError: false }, "新键带负数：同 0");
  assert.deepEqual(run("memory_delete", { key: "k", version: 4 }), { text: "已删除 k。", isError: false });
  // 读了以后键被删，再带着读到的版本写：重新建出来（D107 接受的代价）。
  assert.deepEqual(run("memory_set", { key: "k", value: "5", brief: "庚", version: 4 }), { text: "已写入 k，版本 5。" + NOTE, isError: false });
  assert.deepEqual(run("memory_delete", { key: "k", version: 5 }), { text: "已删除 k。", isError: false });
  assert.deepEqual(run("memory_set", { key: "k", value: "6", brief: "辛", version: 0 }), { text: "已写入 k，版本 6。", isError: false }, "新键带 0：没有说明");
  assert.deepEqual(run("memory_delete", { key: "k", version: 6 }), { text: "已删除 k。", isError: false });
  assert.equal(memory.get(PRESET.id, "k"), null);
  for (const [name, args, want] of [
    ["memory_get", {}, "缺少 key"],
    ["memory_set", { key: "k" }, "缺少 value"],
    ["memory_delete", { version: 1 }, "缺少 key"],
  ] as const) {
    assert.match(run(name, args).text, new RegExp(`^参数错误：${want}。`), name);
  }
});

test("库内工具的参数先修正再检查：可选的 null 当没填、数字和布尔转字符串、JSON 不完整时直说", (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  const p = start("p1", PRESET, { now: 0, memoryView: "" });
  const run = (call: ToolCall) => plain(runInStore(db, memory, p, [], call, 0));
  // 必填是 null：直说要给出值，不会变成字符串 "null" 写进库。
  assert.deepEqual(run(toolCall("c", "memory_set", { key: "k", value: null, brief: "甲" })), { text: '参数错误：value 是 null，必填（空的写 ""）。memory_set 的参数：key（字符串，必填）、value（字符串，必填）、brief（字符串，必填）、version（整数，可选）。照这样调用：memory_set({"key": …, "value": …, "brief": …})', isError: true });
  assert.equal(memory.get(PRESET.id, "k"), null);
  // 可选的 null 当没填：memory_set 的 version。
  assert.deepEqual(run(toolCall("c", "memory_set", { key: "k", value: "v", brief: "甲", version: null })), { text: "已写入 k，版本 1。", isError: false });
  // 数字和布尔转成字符串，字符串转成整数：version "1" 是读到的版本。
  assert.deepEqual(run(toolCall("c", "memory_set", { key: "k", value: 2, brief: 3, version: "1" })), { text: "已写入 k，版本 2。", isError: false });
  assert.deepEqual(memory.get(PRESET.id, "k"), { value: "2", brief: "3", updated: 0, version: 2 });
  // 参数的 JSON 被截断时 arguments 是 {}，原因在 argumentsError 里：固定的一句，说清怎么写（D109），不带随内容变的位置。
  const broken = { type: "toolCall", id: "c", name: "memory_get", arguments: {}, argumentsError: 'Unexpected end of JSON input\n原文：{"key": "a' } as ToolCall;
  assert.deepEqual(run(broken), { text: '参数错误：参数不是一个合法的 JSON 对象。重发时写成一个对象：键和字符串都用双引号，字符串里的双引号写成 \\"，反斜杠写成 \\\\；不要把整个参数再包成字符串，不要加 ```，一次调用只放一个对象。memory_get 的参数：key（字符串，必填）。照这样调用：memory_get({"key": …})', isError: true });
  // 必填缺了时先指名缺哪个；多余的参数点名并带参数表（例如 memory_edit({ ..., replaceAll: true })）；没有参数的 handoff、self 丢掉多余的并注一句。
  assert.match(run(toolCall("c", "memory_set", { key: "a", brief: "甲" })).text, /^参数错误：缺少 value。memory_set 的参数：/);
  assert.deepEqual(run(toolCall("c", "handoff", { summary: "总结" })), { text: "将在这批工具结果之后换段。\n注：没用上参数 summary。", isError: false });
  assert.match(run(toolCall("c", "self", { extra: 1 })).text, /\n注：没用上参数 extra。$/);
  assert.match(run(toolCall("c", "memory_edit", { key: "k", old: "1", new: "2", version: 2, replaceAll: true })).text, /^参数错误：不认识参数 replaceAll。memory_edit 的参数：key（字符串，必填）、old（字符串，必填）、new（字符串，必填）、version（整数，必填）、brief（字符串，可选）。/);
  // self 列出进程记录里的任务（D117）：编号、命令（换行压成一行）、已跑多久，要结束的标出来。
  const jobs = [{ n: 7, command: "npm test", startedAt: 1_000, seen: 0 }, { n: 9, command: "echo a\nsleep 100", startedAt: 2_000, seen: 0, stopping: true as const }];
  const withJobs = runInStore(db, memory, { ...p, jobs }, [], toolCall("c", "self", {}), 6_000);
  assert.match(plain(withJobs).text, /还没收到结束通知的任务：\n- 任务 7：npm test（已运行 5 秒）\n- 任务 9：echo a ⏎ sleep 100（已运行 4 秒，要结束它）/);
  assert.ok(!plain(runInStore(db, memory, p, [], toolCall("c", "self", {}), 6_000)).text.includes("任务"));
});

test("处理一条输入只读当前段：旧段不加载，查询走 (process_id, segment_seq)", async (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  const preset: PresetSnapshot = { ...PRESET, tools: ["read"], contextWindow: 32_000 };
  const exec = createExecutor(db, scripted([reply("toolUse", [toolCall("c1", "read", { path: "a" })], handoffThreshold(preset)), say("交接说明"), say("完成"), say("又完成")]));
  startProcess(db, memory, "p1", preset, "a", 0);
  await settle(db, memory, exec);
  const p = loadProcess(db, "p1")!;
  assert.equal(p.segment.seq, 2);
  const current = loadSegment(db, p).length;

  // 旧段塞进 1000 行坏数据：读到任何一行都会解析失败。
  const insert = db.prepare("INSERT INTO segment_messages (process_id, segment_seq, seq, message_json) VALUES ('p1', 1, ?, 'not json')");
  tx(db, () => {
    for (let i = 100; i < 1100; i++) insert.run(i);
  });
  send(db, "p1", userLetter("b"));
  const seen = countReads(db);
  handleNext(db, memory, 0);
  // 信箱 1 行 + 进程记录 1 行 + 当前段。
  assert.equal(seen.rows, 2 + current);
  const segmentSql = seen.sql.find((s) => s.includes("FROM segment_messages"));
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${segmentSql}`).all("p1", 2).map((r) => String(r.detail));
  assert.match(plan.join("\n"), /SEARCH segment_messages USING INDEX \S+ \(process_id=\? AND segment_seq=\?\)/);
});

test("handoff 开到九成：结果把用量顶过请求上限时，只缩交接请求，换段走完，库里旧段不变（D118）", async (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  const preset: PresetSnapshot = { ...PRESET, tools: ["read"], contextWindow: 200_000, handoff: 1_000_000 };
  const replies = [reply("toolUse", [toolCall("c1", "read", { path: "a" })], 175_000), say("交接说明"), say("完成")];
  const sent: { results: string; used: number; max: number }[] = [];
  const exec = createExecutor(db, {
    async callModel(job) {
      const { messages } = buildContext(job.process, job.segment);
      const results = messages.flatMap((m) => (m.role === "toolResult" ? m.content.map((c) => (c.type === "text" ? c.text : "")) : []));
      sent.push({ results: results.join(""), used: contextUsed(job.process, messages), max: handoffRequestMax(job.process.preset) });
      return replies.shift()!;
    },
    async runTool() {
      return res("数".repeat(20_000));
    },
  });
  startProcess(db, memory, "p1", preset, "读 a", 0);
  await settle(db, memory, exec);
  const p = loadProcess(db, "p1")!;
  assert.equal(p.segment.seq, 2);
  assert.deepEqual(p.phase, { tag: "idle", ended: "done" });
  assert.equal(sent.length, 3);
  assert.equal(sent[1]!.results, RESULT_OMITTED);
  assert.ok(sent[1]!.used <= sent[1]!.max, `${sent[1]!.used} 超过 ${sent[1]!.max}`);
  const old = loadSegment(db, { ...p, segment: { ...p.segment, seq: 1 } });
  assert.ok(old.some((m) => m.role === "toolResult" && m.content.some((c) => c.type === "text" && c.text.startsWith("数数"))), "旧段里的结果原样");
  assertStoreInvariants(db);
});

test("用户的信：信箱里是一个文本块、跳数 0、没有 replyTo；处理后段里的正文和 v1 的用户消息一样；新进程 usage 全是 0、没有 parent", (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  startProcess(db, memory, "p1", PRESET, "你好", 5);
  assert.deepEqual(mailbox(db)[0]?.input, { kind: "letter", letter: { from: { kind: "user" }, content: [{ type: "text", text: "你好" }], hops: 0 } });
  handleNext(db, memory, 7);
  const p = loadProcess(db, "p1")!;
  assert.deepEqual(p.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal("parent" in p, false);
  assert.deepEqual(stripTau(loadSegment(db, p)), [{ role: "user", content: "你好", timestamp: 7 }]);
  assert.deepEqual(p.phase.tag === "awaitingModel" && [p.phase.turn.hops, p.phase.turn.replyTo], [0, []]);
});

test("handleNext 带上这次追加的消息和起点：同一段接在后面，换段从 0 起，没有追加时是空；记录的 since 是处理的时刻", (t) => {
  const db = tempDb(t);
  const memory = fakeMemory();
  startProcess(db, memory, "p1", PRESET, "你好", 0);
  const first = handleNext(db, memory, 7);
  assert.deepEqual(first?.appended, { from: 0, messages: loadSegment(db, first!.process) });
  assert.equal(first?.process.since, 7);
  // 运行中到的信只排队：没有追加，since 不动。
  send(db, "p1", userLetter("排队"));
  const queued = handleNext(db, memory, 9);
  assert.deepEqual(queued?.appended, { from: 1, messages: [] });
  assert.equal(queued?.process.since, 7);
});
