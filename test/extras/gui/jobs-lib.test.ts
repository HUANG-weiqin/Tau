import assert from "node:assert/strict";
import { test } from "node:test";
import { firstPendingIndex, jobCounts, jobFailed, jobTable, noticeFailed, noticeTitle, outcomeLabel, projectJobs, runningRows, stateLabel } from "../../../extras/gui/web/lib/jobs.js";
import { appendTail, emptyWindow, errorLines, KEEP_MAX, lastLines, LINE_MAX, minimap, prependHead, searchLines, textLines, trimWindow, virtualRange, windowFacts, windowLines } from "../../../extras/gui/web/lib/joblog.js";

type Self = import("../../../extras/gui/web/lib/types.js").Self;
type Msg = import("../../../extras/gui/web/lib/types.js").Message;

function self(o: Partial<Self> = {}): Self {
  return { id: "p1", preset: "p", model: "m/x", phase: { tag: "idle" }, age: 1000, segment: 1, segmentAge: 500, context: { used: 1, window: 10 }, messages: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...o };
}
const asst = (calls: { id: string; name?: string; args?: Record<string, unknown> }[]): Msg => ({ role: "assistant", content: calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name ?? "bash", arguments: c.args ?? {} })), timestamp: 1 });
const result = (id: string, job?: { n: number; state: "running" | "ended"; own?: true }): Msg => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: "x" }], isError: false, timestamp: 2, ...(job ? { tau: { job } } : {}) });
const notice = (jobs: { n: number; command: string; outcome: string; code?: number; ms?: number }[]): Msg => ({ role: "user", content: "done", timestamp: 3, tau: { letters: [], jobs } });
const disk = (n: number, exit: number | null = null, size = 10, mtime = 5) => ({ n, size, mtime, exit });

test("任务表：三种在跑的状态各一条，等待中的要磁盘上有这个号", () => {
  const s = self({ phase: { tag: "awaitingTool", steps: 1, queued: 0, n: 9 }, jobs: [{ n: 7, command: "sleep 99", age: 5000 }, { n: 8, command: "npm t", age: 100, stopping: true }] });
  const rows = jobTable(s, [disk(9), disk(8), disk(7)], [asst([{ id: "c9", args: { command: "tail -f x" } }])]);
  assert.deepEqual(rows.map((r) => [r.n, r.state]), [[9, "waiting"], [8, "stopping"], [7, "released"]]);
  assert.equal(rows[0]?.command, "tail -f x");
  assert.equal(rows[0]?.age, null);
  assert.equal(rows[1]?.age, 100);
  assert.equal(rows[2]?.command, "sleep 99");
  assert.equal(rows[0]?.callId, "c9");
  assert.equal(rows[0]?.callSeq, 0);
  assert.deepEqual(runningRows(rows).map((r) => r.n), [9, 8, 7]);
  assert.deepEqual(jobCounts(rows), { running: 3, waiting: 1, released: 2, ended: 0, failed: 0 });
});

test("任务表：投影说在跑，磁盘上已有退出码，仍是在跑", () => {
  const rows = jobTable(self({ jobs: [{ n: 3, command: "a", age: 1 }] }), [disk(3, 0)], []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.state, "released");
  assert.equal(rows[0]?.outcome, null);
});

test("任务表：disk 是 null 时不出等待中", () => {
  const s = self({ phase: { tag: "awaitingTool", steps: 1, queued: 0, n: 4 } });
  assert.deepEqual(jobTable(s, null, [asst([{ id: "c" }])]), []);
});

test("任务表：等的不是 bash（磁盘上没有这个号）不出等待中", () => {
  const s = self({ phase: { tag: "awaitingTool", steps: 1, queued: 0, n: 4 } });
  assert.deepEqual(jobTable(s, [disk(2, 0)], [asst([{ id: "c", name: "read" }])]).map((r) => r.n), [2]);
});

test("任务表：结果的三种来历，通知最准", () => {
  const msgs = [notice([{ n: 5, command: "make", outcome: "stopped", ms: 3000 }, { n: 4, command: "ls", outcome: "exited", code: 2, ms: 125000 }])];
  const rows = jobTable(self(), [disk(5, 137), disk(4, 0), disk(3, 1), disk(2, null)], msgs);
  const by = Object.fromEntries(rows.map((r) => [r.n, r]));
  assert.deepEqual(by[5]?.outcome, { status: "stopped" });
  assert.equal(by[5]?.ms, 3000);
  assert.deepEqual(by[4]?.outcome, { status: "exited", code: 2 });
  assert.deepEqual(by[3]?.outcome, { status: "exited", code: 1 });
  assert.deepEqual(by[2]?.outcome, { status: "lost" });
  assert.equal(by[3]?.ms, null);
  assert.deepEqual(rows.map(jobFailed), [false, true, true, true]);
  assert.equal(jobCounts(rows).failed, 3);
});

test("任务表：只在消息里见过结束，别的不知道，结果是 null", () => {
  const msgs = [asst([{ id: "c1", args: { command: "x" } }]), result("c1", { n: 6, state: "ended", own: true })];
  const rows = jobTable(self(), [], msgs);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.state, "ended");
  assert.equal(rows[0]?.outcome, null);
  assert.equal(rows[0]?.hasFile, false);
  assert.equal(rows[0]?.size, null);
});

test("任务表：命令的三种来历", () => {
  const msgs = [asst([{ id: "c1", args: { command: "from call" } }, { id: "c2", args: { command: "other" } }]), result("c1", { n: 1, state: "ended", own: true }), result("c2", { n: 2, state: "ended", own: true }), notice([{ n: 2, command: "from notice", outcome: "exited", code: 0 }])];
  const rows = jobTable(self({ jobs: [{ n: 3, command: "from self", age: 1 }] }), [], msgs);
  const by = Object.fromEntries(rows.map((r) => [r.n, r.command]));
  assert.deepEqual(by, { 1: "from call", 2: "from notice", 3: "from self" });
  assert.equal(jobTable(self(), [disk(8, 0)], [])[0]?.command, null);
});

test("任务表：callSeq 找得到和找不到，预览的 seq 是绝对序号", () => {
  const msgs = [asst([{ id: "c1", args: { command: "x" } }]), result("c1", { n: 1, state: "running", own: true })];
  const found = jobTable(self(), [disk(1, 0)], msgs, 40)[0];
  assert.equal(found?.callSeq, 40);
  assert.equal(found?.callId, "c1");
  const lost = jobTable(self(), [disk(2, 0)], msgs, 40)[0];
  assert.equal(lost?.callSeq, null);
  assert.equal(lost?.callId, null);
});

test("任务表：job_wait 结束了任务，调用取启动它的那条", () => {
  const msgs = [asst([{ id: "a", args: { command: "go" } }]), result("a", { n: 1, state: "running", own: true }), asst([{ id: "w", name: "job_wait", args: { n: 1 } }]), result("w", { n: 1, state: "ended" })];
  const r = jobTable(self(), [disk(1, 0)], msgs)[0];
  assert.equal(r?.callId, "a");
  assert.equal(r?.command, "go");
  assert.equal(r?.callSeq, 0);
});

test("任务表：同一个号在通知和结果里都出现只出一行", () => {
  const msgs = [asst([{ id: "c", args: { command: "x" } }]), result("c", { n: 2, state: "ended", own: true }), notice([{ n: 2, command: "x", outcome: "exited", code: 0, ms: 10 }])];
  const rows = jobTable(self(), [disk(2, 0)], msgs);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.hasFile, true);
});

test("任务表：空输入", () => {
  assert.deepEqual(jobTable(null, null, []), []);
  assert.deepEqual(jobTable(self(), [], []), []);
  assert.deepEqual(jobCounts([]), { running: 0, waiting: 0, released: 0, ended: 0, failed: 0 });
  assert.deepEqual(projectJobs([null, self()]), []);
});

test("任务的标签、通知标题和项目任务页", () => {
  assert.equal(outcomeLabel({ status: "exited", code: 3 }), "退出码 3");
  assert.equal(outcomeLabel({ status: "stopped" }), "被结束");
  assert.equal(outcomeLabel({ status: "lost" }), "没留下退出码");
  assert.equal(outcomeLabel(null), "");
  assert.deepEqual(["waiting", "released", "stopping"].map((s) => stateLabel(s as "waiting")), ["等待中", "已放手", "结束中"]);
  assert.equal(noticeTitle({ n: 4, outcome: "exited", code: 1, ms: 128000 }), "任务 4 结束 · 退出码 1 · 用时 2 分 08 秒");
  assert.equal(noticeTitle({ n: 4, outcome: "stopped" }), "任务 4 结束 · 被结束");
  assert.equal(noticeTitle({ n: 4, outcome: "lost", ms: 3000 }), "任务 4 结束 · 没留下退出码 · 用时 3 秒");
  assert.deepEqual([{ outcome: "exited", code: 0 }, { outcome: "exited", code: 1 }, { outcome: "stopped" }, { outcome: "lost" }].map(noticeFailed), [false, true, false, true]);
  const a = self({ id: "a", jobs: [{ n: 1, command: "x", age: 9 }, { n: 2, command: "y", age: 3, stopping: true }] });
  assert.deepEqual(projectJobs([a, self({ id: "b" })]), [{ process: "a", n: 2, command: "y", age: 3, stopping: true }, { process: "a", n: 1, command: "x", age: 9, stopping: false }]);
});

// ---- 输出窗口 ----

const rd = (data: string, offset: number, next: number, size = 1000) => ({ data, offset, next, size });

test("输出窗口：接尾、接头、接不上", () => {
  const e = emptyWindow();
  const a = appendTail(e, rd("bbb", 3, 6));
  assert.equal(a.ok, true);
  const b = appendTail(a.window, rd("ccc", 6, 9));
  assert.equal(b.ok, true);
  const gap = appendTail(b.window, rd("zzz", 20, 23));
  assert.equal(gap.ok, false);
  assert.equal(gap.window, b.window);
  const h = prependHead(b.window, rd("aaa", 0, 3));
  assert.equal(h.ok, true);
  assert.equal(windowLines(h.window).lines[0], "aaabbbccc");
  assert.equal(prependHead(b.window, rd("x", 0, 2)).ok, false);
  assert.equal(b.window.chunks.length, 2, "不改入参");
  const f = windowFacts(h.window);
  assert.deepEqual([f.start, f.end, f.fromStart, f.atEnd, f.before, f.after], [0, 9, true, false, 0, 991]);
  const f2 = windowFacts(appendTail(h.window, rd("", 9, 9, 9)).window);
  assert.equal(f2.atEnd, true);
  assert.equal(windowFacts(emptyWindow()).size, null);
});

test("输出窗口：裁剪丢离锚点最远的一头，至少留一块", () => {
  let w = emptyWindow();
  for (let i = 0; i < 4; i++) w = appendTail(w, rd("x", i * 10, i * 10 + 10)).window;
  const keepHead = trimWindow(w, "head", 25);
  assert.deepEqual(keepHead.chunks.map((c) => c.offset), [0, 10]);
  const keepTail = trimWindow(w, "tail", 25);
  assert.deepEqual(keepTail.chunks.map((c) => c.offset), [20, 30]);
  assert.equal(trimWindow(w, "tail", 1).chunks.length, 1);
  assert.equal(trimWindow(w, "tail"), w, "没超上限原样返回");
  assert.ok(KEEP_MAX >= 2 * 1024 * 1024);
});

test("输出窗口：控制序列被块边界切开也能去掉", () => {
  let w = appendTail(emptyWindow(), rd("ab\x1b[3", 0, 6)).window;
  w = appendTail(w, rd("1mred\x1b[0m cd\x1b]0;ti", 6, 22)).window;
  w = appendTail(w, rd("tle\x07ef\x1b7g\x08h\x00i", 22, 35)).window;
  assert.deepEqual(windowLines(w).lines, ["abred cdefghi"]);
  assert.deepEqual(textLines("ok\x1b[3").lines, ["ok"], "窗口末尾切开的半截序列也去掉");
  assert.deepEqual(textLines("a\tb").lines, ["a\tb"]);
});

test("输出窗口：ESC 加中间字节再加终止字节的序列整个去掉（tput sgr0 写的 ESC ( B）", () => {
  assert.deepEqual(textLines("a\x1b(Bb\x1b)0c\x1b#8d\x1b7e\x1b=f").lines, ["abcdef"]);
  assert.deepEqual(textLines("\x1b[m\x1b(Bdone").lines, ["done"]);
  assert.deepEqual(textLines("ok\x1b(").lines, ["ok"], "末尾切开的半截也去掉");
  assert.deepEqual(textLines("\x1b[1;31mred\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x07").lines, ["red link"], "CSI 和 OSC 照旧");
});

test("输出窗口：\\r\\n 被块边界切开", () => {
  let w = appendTail(emptyWindow(), rd("one\r", 0, 4)).window;
  w = appendTail(w, rd("\ntwo\r\n", 4, 10)).window;
  assert.deepEqual(windowLines(w).lines, ["one", "two"]);
});

test("输出窗口：进度条的 \\r 只留最后一次", () => {
  assert.deepEqual(textLines("a 10%\ra 50%\ra 100%\ndone\n").lines, ["a 100%", "done"]);
  assert.deepEqual(textLines("a 10%\ra 50%\r").lines, ["a 50%"]);
});

test("输出窗口：末尾半行算一行，以换行结尾不多空行", () => {
  assert.deepEqual(textLines("a\nb").lines, ["a", "b"]);
  assert.deepEqual(textLines("a\nb\n").lines, ["a", "b"]);
  assert.deepEqual(textLines("a\n\n").lines, ["a", ""]);
  assert.deepEqual(textLines("").lines, []);
});

test("输出窗口：超长行截断并记下被截的字数", () => {
  const r = textLines("x".repeat(LINE_MAX + 7) + "\nshort\n");
  assert.equal(r.lines[0]?.length, LINE_MAX);
  assert.deepEqual(r.more, [7, 0]);
  const emoji = textLines("😀".repeat(LINE_MAX + 1));
  assert.equal(Array.from(emoji.lines[0] ?? "").length, LINE_MAX);
  assert.deepEqual(emoji.more, [1]);
});

test("输出窗口：中文和 emoji 原样保留", () => {
  assert.deepEqual(textLines("编译完成 ✅ 😀\n").lines, ["编译完成 ✅ 😀"]);
});

test("取最后 n 行非空行", () => {
  assert.deepEqual(lastLines("a\n\n  \nb\r\nc\x1b[31m!\x1b[0m\n\n", 2), ["b", "c!"]);
  assert.deepEqual(lastLines("x\n", 5), ["x"]);
  assert.deepEqual(lastLines("x", 0), []);
  assert.deepEqual(lastLines("p 1\rp 2\n", 3), ["p 2"]);
});

test("搜索：一行多处、不分大小写、空查询", () => {
  const hits = searchLines(["Foo foo FOO", "bar", "xfoo"], "foo");
  assert.deepEqual(hits, [{ line: 0, start: 0, end: 3 }, { line: 0, start: 4, end: 7 }, { line: 0, start: 8, end: 11 }, { line: 2, start: 1, end: 4 }]);
  assert.deepEqual(searchLines(["a"], ""), []);
});

test("出错行", () => {
  const lines = ["ok", "Error: x", "npm ERR! code 1", "1 failed", "✖ bad", "Traceback (most recent call last)", "PANIC", "fine"];
  assert.deepEqual(errorLines(lines), [1, 2, 3, 4, 5, 6]);
});

test("小地图：行数多就合并，少就一行一格", () => {
  const lines = ["a".repeat(60), "b", "c", "d".repeat(240), "e", "f"];
  const m = minimap(lines, 3, { errors: [4], hits: [{ line: 0 }] });
  assert.equal(m.length, 3);
  assert.deepEqual(m.map((x) => x.width), [0.5, 1, 1 / MAP]);
  assert.deepEqual(m.map((x) => x.error), [false, false, true]);
  assert.deepEqual(m.map((x) => x.hit), [true, false, false]);
  const few = minimap(["abc", "x".repeat(120)], 10, { errors: [1] });
  assert.equal(few.length, 2);
  assert.deepEqual(few.map((x) => x.width), [3 / MAP, 1]);
  assert.equal(few[1]?.error, true);
  assert.deepEqual(minimap([], 10), []);
  assert.deepEqual(minimap(["a"], 0), []);
});

test("虚拟滚动：在顶、在中间、在底、没有行", () => {
  const a = { viewport: 100, rowHeight: 10, total: 1000, overscan: 3 };
  assert.deepEqual(virtualRange({ ...a, scrollTop: 0 }), { start: 0, end: 13, padTop: 0, padBottom: 9870 });
  assert.deepEqual(virtualRange({ ...a, scrollTop: 5000 }), { start: 497, end: 513, padTop: 4970, padBottom: 4870 });
  assert.deepEqual(virtualRange({ ...a, scrollTop: 9900 }), { start: 987, end: 1000, padTop: 9870, padBottom: 0 });
  assert.deepEqual(virtualRange({ ...a, scrollTop: 99999 }), { start: 987, end: 1000, padTop: 9870, padBottom: 0 });
  assert.deepEqual(virtualRange({ ...a, total: 0, scrollTop: 0 }), { start: 0, end: 0, padTop: 0, padBottom: 0 });
  assert.deepEqual(virtualRange({ ...a, total: 4, scrollTop: 0 }), { start: 0, end: 4, padTop: 0, padBottom: 0 });
});

const MAP = 120;

// ---- 消息流里的命令条（callJob）----
import { callJob, canJump, fileGone, jobStarts } from "../../../extras/gui/web/lib/jobs.js";
import { toItems } from "../../../extras/gui/web/lib/messages.js";

/** 按 toItems 的结果取第 i 条助手消息里第 k 条调用，和 callJob 要的几样一起给。 */
function pick(msgs: Msg[], rows: ReturnType<typeof jobTable>, loaded: boolean, seq: number, k = 0) {
  const items = toItems(msgs);
  const it = items.find((x) => x.kind === "assistant" && x.seq === seq) as any;
  return callJob(it.calls[k], it.seq, rows, loaded, jobStarts(items));
}

test("命令条：等待中的那条认任务表里 waiting 的行，调用 id 和位置都要对上；没读到磁盘清单时不认", () => {
  const s = self({ phase: { tag: "awaitingTool", steps: 1, queued: 0, n: 9 } });
  const msgs = [asst([{ id: "c9", args: { command: "tail -f x" } }])];
  const rows = jobTable(s, [disk(9)], msgs);
  assert.deepEqual(pick(msgs, rows, true, 0)?.kind, "waiting");
  assert.equal(pick(msgs, rows, true, 0)?.n, 9);
  assert.equal(pick(msgs, [], false, 0), null, "清单没读到：照旧画");
  // 不是 bash 的调用没有任务文件，没有 waiting 的行。
  assert.equal(pick(msgs, jobTable(s, [], msgs), true, 0), null);
  // 另一条 id 不同的调用不是它。
  const two = [asst([{ id: "a" }, { id: "b" }])];
  const tworows = jobTable(s, [disk(9)], two);
  assert.equal(pick(two, tworows, true, 0)?.kind, "waiting", "还没结果的调用里，排最前的才是在等的");
  assert.equal(pick(two, tworows, true, 0, 1), null);
});

test("命令条：放手的、放手后结束的、等到结束的、job_wait 的结果各一种样子", () => {
  const msgs = [
    asst([{ id: "b1", args: { command: "sleep 99" } }]), // 0
    result("b1", { n: 7, state: "running", own: true }), // 1
    asst([{ id: "w1", name: "job_wait", args: { n: 7 } }]), // 2
    result("w1", { n: 7, state: "running" }), // 3
    asst([{ id: "b2", args: { command: "make" } }]), // 4
    result("b2", { n: 8, state: "ended", own: true }), // 5
  ];
  const live = self({ jobs: [{ n: 7, command: "sleep 99", age: 5000 }] });
  const rows = jobTable(live, [disk(7), disk(8, 0)], msgs);
  assert.equal(pick(msgs, rows, true, 0)?.kind, "held");
  assert.equal(pick(msgs, rows, true, 2)?.kind, "tag", "job_wait 的结果：只多任务号小牌");
  assert.equal(pick(msgs, rows, true, 4)?.kind, "ended");
  // 7 结束了：投影里没有了。
  const done = jobTable(self(), [disk(7, 2), disk(8, 0)], msgs);
  assert.equal(pick(msgs, done, true, 0)?.kind, "heldEnded");
  assert.equal(pick(msgs, done, true, 0)?.row?.outcome?.status, "exited");
  // 结束的时候磁盘清单还没读到、也没有通知：查不到行，也是“放手后结束”，不是在跑。
  const none = jobTable(self(), null, [msgs[0]!, msgs[1]!]);
  assert.equal(pick([msgs[0]!, msgs[1]!], none, false, 0)?.kind, "heldEnded");
  assert.equal(pick([msgs[0]!, msgs[1]!], none, false, 0)?.row, null);
  // 停了的在 stopping：还算在跑。
  const stopping = jobTable(self({ jobs: [{ n: 7, command: "x", age: 1, stopping: true }] }), [disk(7)], msgs);
  assert.equal(pick(msgs, stopping, true, 0)?.kind, "held");
  // 普通结果没有 job：没有关系。
  const plain = [asst([{ id: "p" }]), result("p")];
  assert.equal(pick(plain, jobTable(self(), [], plain), true, 0), null);
});

test("命令条：只靠事实，不看工具名：改了工具名、结果文字，结论不变", () => {
  const msgs = [asst([{ id: "x", name: "随便什么", args: { cmd: "y" } }]), result("x", { n: 2, state: "ended", own: true })];
  const rows = jobTable(self(), [disk(2, 1)], msgs);
  assert.equal(pick(msgs, rows, true, 0)?.kind, "ended");
});

test("命令条：看输出键的可用，和通知卡的跳到调用", () => {
  assert.equal(fileGone(null, true), true);
  assert.equal(fileGone(null, false), false, "清单没读到：不下结论");
  const rows = jobTable(self(), [disk(3, 0)], [asst([{ id: "c" }]), result("c", { n: 3, state: "ended", own: true })]);
  assert.equal(fileGone(rows[0]!, true), false);
  const gone = jobTable(self(), [], [asst([{ id: "c" }]), result("c", { n: 3, state: "ended", own: true })]);
  assert.equal(fileGone(gone[0]!, true), true);
  assert.equal(fileGone(gone[0]!, false), false);
  assert.equal(canJump(rows[0]), true);
  assert.equal(canJump(null), false);
  assert.equal(canJump(undefined), false);
  // 只有通知、没有调用在已读的消息里：行在，但不知道调用。
  const byNotice = jobTable(self(), [disk(5, 0)], [notice([{ n: 5, command: "ls", outcome: "exited", code: 0, ms: 5 }])]);
  assert.equal(byNotice[0]?.callId, null);
  assert.equal(canJump(byNotice[0]), false);
});

test("第一个没有结果的调用：内核一次只跑它，后面的是排队中", () => {
  const c = (result: unknown) => ({ result });
  assert.equal(firstPendingIndex([c(null), c(null)]), 0);
  assert.equal(firstPendingIndex([c({}), c(null), c(null)]), 1);
  assert.equal(firstPendingIndex([c({}), c({})]), -1);
  assert.equal(firstPendingIndex([]), -1);
});

test("任务表：一条消息里两个 bash，在等的是第一个没有结果的，不是后面排队的", () => {
  const s = self({ phase: { tag: "awaitingTool", steps: 1, queued: 0, n: 5 } });
  const msgs = [asst([{ id: "a", args: { command: "one" } }, { id: "b", args: { command: "two" } }])];
  const rows = jobTable(s, [disk(5)], msgs);
  assert.equal(rows[0]?.callId, "a");
  assert.equal(rows[0]?.command, "one");
  const second = jobTable(s, [disk(5)], [asst([{ id: "a", args: { command: "one" } }, { id: "b", args: { command: "two" } }]), result("a")]);
  assert.equal(second[0]?.callId, "b", "第一条有了结果，轮到第二条");
});

test("启动者只认带 own 的结果：段里只有 job_wait 的结果时，任务行没有调用，job_wait 只是小牌", () => {
  const msgs = [asst([{ id: "w", name: "job_wait", args: { job: 4 } }]), result("w", { n: 4, state: "running" })];
  for (const base of [0, 40]) {
    const rows = jobTable(self({ jobs: [{ n: 4, command: "sleep 9", age: 1 }] }), [disk(4)], msgs, base);
    assert.equal(rows[0]?.callId, null);
    assert.equal(rows[0]?.callSeq, null);
    assert.equal(canJump(rows[0]), false);
    if (base === 0) assert.equal(pick(msgs, rows, true, 0)?.kind, "tag", "job_wait 永远只是小牌");
  }
  // 它接住了结束的结果，也一样。
  const ended = [asst([{ id: "w", name: "job_wait", args: { job: 4 } }]), result("w", { n: 4, state: "ended" })];
  assert.equal(jobTable(self(), [disk(4, 0)], ended)[0]?.callId, null);
  assert.equal(pick(ended, jobTable(self(), [disk(4, 0)], ended), true, 0)?.kind, "tag");
});

test("启动者只认带 own 的结果：bash 自己的结果带 own 就是启动者，后面的 job_wait 不抢", () => {
  const msgs = [
    asst([{ id: "w0", name: "job_wait", args: { job: 4 } }]), result("w0", { n: 4, state: "running" }),
    asst([{ id: "b", args: { command: "go" } }]), result("b", { n: 4, state: "running", own: true }),
  ];
  const rows = jobTable(self({ jobs: [{ n: 4, command: "go", age: 1 }] }), [disk(4)], msgs);
  assert.equal(rows[0]?.callId, "b");
  assert.equal(rows[0]?.callSeq, 2);
  assert.equal(pick(msgs, rows, true, 0)?.kind, "tag");
  assert.equal(pick(msgs, rows, true, 2)?.kind, "held");
});

test("刚跑完的 bash：消息里已有 ended 的结果、磁盘清单还没有退出码，结果是 null，不是 lost、不算失败", () => {
  const msgs = [asst([{ id: "c", args: { command: "ls" } }]), result("c", { n: 3, state: "ended", own: true })];
  const rows = jobTable(self(), [disk(3, null)], msgs);
  assert.equal(rows[0]?.outcome, null);
  assert.equal(jobFailed(rows[0]!), false);
  assert.equal(jobCounts(rows).failed, 0);
  // 没有 ended 的结果、磁盘上没有退出码，照旧是 lost。
  assert.deepEqual(jobTable(self(), [disk(3, null)], [])[0]?.outcome, { status: "lost" });
  // 磁盘清单读到退出码以后以它为准。
  assert.deepEqual(jobTable(self(), [disk(3, 2)], msgs)[0]?.outcome, { status: "exited", code: 2 });
});
